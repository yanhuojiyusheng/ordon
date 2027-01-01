import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { projectOrdonRoot, projectSandboxCacheDir } from "../../src/project/paths.js";
import { clearProjectSandboxCacheDir } from "../../src/project/tmp-cleanup.js";
import { guardReadOnlyTaskBashCall } from "../../src/rack/worktree-guard.js";
import { teamNameFromOrdonRoot } from "../../src/rack/member-cwd.js";
import {
	ephemeralNodeModulesMounts,
	hostCredentialMaskMounts,
	reclaimMemberSandboxCache,
	reclaimTeamSandboxCache,
	resolveSafeOrdonCacheDir,
	resolveSafeOrdonTmpDir,
	sandboxAvailable,
	sandboxCommand,
	ordonTmpMount,
	worktreeSandboxCommand,
} from "../../src/workflow/readonly.js";

it("ephemeralNodeModulesMounts: the overlay covers the cwd and the worktree node_modules referenced by the command; without an overlay only existing cache subdirectories are tmpfs-mounted", () => {
	const root = mkdtempSync(join(tmpdir(), "ordon-ro-nm-"));
	try {
		const nm = join(root, "node_modules");
		const viteTemp = join(nm, ".vite-temp");
		mkdirSync(viteTemp, { recursive: true });
		// Symlinked cache directories must be ignored and must never get a --tmpfs mount
		const outside = join(root, "outside");
		mkdirSync(outside, { recursive: true });
		symlinkSync(outside, join(nm, ".cache"));

		// A freshly created worktree has only node_modules, no .vite-temp
		const wt = join(root, ".pi", "ordon", "teams", "default", "worktrees", "t-demo");
		const wtNm = join(wt, "node_modules");
		mkdirSync(wtNm, { recursive: true });
		// ephemeralNodeModulesMounts always canonicalizes mount paths (e.g. /var -> /private/var on macOS).
		const realNm = realpathSync(nm);
		const realWtNm = realpathSync(wtNm);
		const realViteTemp = realpathSync(viteTemp);

		// 1) --tmp-overlay mode: covers both cwd and the node_modules referenced by `cd <worktree>`
		const overlayArgs = ephemeralNodeModulesMounts(root, `cd ${wt} && pnpm unit`, {
			tmpfsCoversTmp: false,
			useTmpOverlay: true,
		});
		expect(overlayArgs).toEqual([
			"--overlay-src", realNm, "--tmp-overlay", realNm,
			"--overlay-src", realWtNm, "--tmp-overlay", realWtNm,
		]);

		// 2) Degraded --tmpfs mode: mount tmpfs only onto the existing real directory `.vite-temp`, skipping the `.cache` symlink and the absent `.vite`/worktree `.vite-temp`
		const tmpfsArgs = ephemeralNodeModulesMounts(root, `cd ${wt} && pnpm unit`, {
			tmpfsCoversTmp: false,
			useTmpOverlay: false,
		});
		expect(tmpfsArgs).toEqual(["--tmpfs", realViteTemp]);

		// 3) When `--tmpfs /tmp` is active, skip node_modules living under `/tmp` so the mount target is not shadowed
		const skippedInTmp = ephemeralNodeModulesMounts(root, "pnpm unit", {
			tmpfsCoversTmp: true,
			useTmpOverlay: true,
		});
		expect(skippedInTmp).toEqual([]);

		// 4) Real node_modules directories inside writable `.pi/ordon/tmp/` must be skipped so in-command `rm -rf .pi/ordon/tmp/<dir>`
		// never fails with EBUSY on a live overlay mountpoint; symlinks pointing back to read-only repo `node_modules` still get overlaid.
		const ordonTmp = join(root, ".pi", "ordon", "tmp");
		const scratchReal = join(ordonTmp, "probe-real");
		const scratchRealNm = join(scratchReal, "node_modules");
		mkdirSync(scratchRealNm, { recursive: true });
		const realScratchRealNm = realpathSync(scratchRealNm);
		const scratchLink = join(ordonTmp, "probe-link");
		mkdirSync(scratchLink, { recursive: true });
		symlinkSync(nm, join(scratchLink, "node_modules"));

		const withWritableTmp = ephemeralNodeModulesMounts(
			root,
			`cd ${scratchReal} && rm -rf ${scratchReal} && cd ${scratchLink}`,
			{
				tmpfsCoversTmp: false,
				useTmpOverlay: true,
				writableRoots: [ordonTmp],
			},
		);
		expect(withWritableTmp).toEqual(["--overlay-src", realNm, "--tmp-overlay", realNm]);
		expect(withWritableTmp).not.toContain(realScratchRealNm);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it("inside the read-only bwrap sandbox: a scratch dir in .pi/ordon/tmp with real node_modules can be deleted with rm -rf in the same command without EBUSY", (ctx) => {
	const root = mkdtempSync(join(tmpdir(), "ordon-ro-bwrap-tmp-rm-"));
	try {
		if (!sandboxAvailable(root)) {
			ctx.skip("Linux bwrap userns is unavailable in this environment, skipping the live sandbox check");
		}
		const scratch = join(root, ".pi", "ordon", "tmp", "probe-ebusy");
		mkdirSync(join(scratch, "node_modules", ".vite-temp"), { recursive: true });
		writeFileSync(join(scratch, "node_modules", ".vite-temp", "probe.mjs"), "export default 1;\n");

		const cmd = `test -d ${scratch}/node_modules && rm -rf ${scratch}`;
		const argv = sandboxCommand(cmd, root, { projectRoot: root });
		expect(argv, "a bwrap command must be produced").toBeTruthy();
		expect(argv).not.toContain(join(scratch, "node_modules"));
		execFileSync(argv![0]!, argv!.slice(1), { cwd: root, stdio: "pipe" });
		expect(existsSync(scratch), "rm -rf on a .pi/ordon/tmp/<dir> holding node_modules must succeed without EBUSY").toBe(false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it("inside the read-only bwrap sandbox: temporary writes to node_modules/.vite-temp are allowed (never persisted) while repo source writes stay hard-blocked", (ctx) => {
	const root = mkdtempSync(join(tmpdir(), "ordon-ro-bwrap-vite-"));
	try {
		if (!sandboxAvailable(root)) {
			ctx.skip("Linux bwrap userns is unavailable in this environment, skipping the live sandbox check");
		}
		const nm = join(root, "node_modules");
		mkdirSync(join(nm, ".vite-temp"), { recursive: true });
		writeFileSync(join(root, "src.ts"), "export const a = 1;\n");

		// 1) Inside the read-only sandbox simulate Vitest writing node_modules/.vite-temp/config.mjs: it must succeed with zero host writes afterwards
		const probeFile = join(nm, ".vite-temp", "vitest.config.ts.timestamp-test.mjs");
		const writeTempCmd = "printf 'export default {}' > node_modules/.vite-temp/vitest.config.ts.timestamp-test.mjs && test -f node_modules/.vite-temp/vitest.config.ts.timestamp-test.mjs";
		const argv1 = sandboxCommand(writeTempCmd, root);
		expect(argv1, "a bwrap command must be produced").toBeTruthy();
		execFileSync(argv1![0]!, argv1!.slice(1), { cwd: root, stdio: "pipe" });
		expect(existsSync(probeFile), "writes to node_modules/.vite-temp inside the sandbox must exist only in the memory layer and never touch disk").toBe(false);

		// 2) The repository source tree stays read-only: any write must fail with EROFS / Read-only
		const argv2 = sandboxCommand("echo bad > src.ts", root);
		expect(argv2).toBeTruthy();
		let failed = false;
		let output = "";
		try {
			execFileSync(argv2![0]!, argv2!.slice(1), { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
		} catch (error) {
			failed = true;
			const err = error as { stdout?: string; stderr?: string };
			output = `${err.stdout ?? ""}${err.stderr ?? ""}`;
		}
		expect(failed, "rewriting repo source inside the sandbox must still fail").toBe(true);
		expect(/read-only/i.test(output), `a read-only filesystem error must be reported: ${output}`).toBe(true);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it("ordonTmpMount: safely creates and bind-mounts .pi/ordon/tmp while refusing symlinks and root /", () => {
	const root = mkdtempSync(join(tmpdir(), "ordon-ro-tmp-mount-"));
	try {
		// 1) Normal project root: creates real .pi/ordon/tmp and returns --bind pair
		const safeDir = resolveSafeOrdonTmpDir(root);
		const expected = join(realpathSync(root), ".pi", "ordon", "tmp");
		expect(safeDir).toBe(expected);
		expect(existsSync(expected)).toBe(true);
		expect(ordonTmpMount(root, { tmpfsCoversTmp: false })).toEqual(["--bind", expected, expected]);

		// 2) Refuses `/` and non-existent directories
		expect(resolveSafeOrdonTmpDir("/")).toBeUndefined();
		expect(resolveSafeOrdonTmpDir(join(root, "does-not-exist"))).toBeUndefined();

		// 3) Refuses symlinked `.pi/ordon/tmp` (prevents symlink escape via --bind)
		const symRoot = mkdtempSync(join(tmpdir(), "ordon-ro-tmp-sym-"));
		try {
			const outside = join(symRoot, "outside");
			mkdirSync(outside, { recursive: true });
			mkdirSync(join(symRoot, ".pi", "ordon"), { recursive: true });
			symlinkSync(outside, join(symRoot, ".pi", "ordon", "tmp"));
			expect(resolveSafeOrdonTmpDir(symRoot)).toBeUndefined();
			expect(ordonTmpMount(symRoot, { tmpfsCoversTmp: false })).toEqual([]);
		} finally {
			rmSync(symRoot, { recursive: true, force: true });
		}

		// 4) guardReadOnlyTaskBashCall forwards repoRoot so bwrap args bind-mount .pi/ordon/tmp
		const record = { toolName: "bash", input: { command: "echo hi > .pi/ordon/tmp/out.txt" } };
		const blocked = guardReadOnlyTaskBashCall(record, root, {
			enableReadonlySandbox: true,
			sandboxAvailable: () => true,
			repoRoot: root,
		});
		if (process.platform === "linux" && sandboxCommand("true", root)) {
			expect(blocked).toBeUndefined();
			expect(record.input.command).toContain("--bind");
			expect(record.input.command).toContain(expected);
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it("read-only bwrap sandbox: .pi/ordon/tmp is writable/deletable across calls while repo & .pi/ordon state stay EROFS", (ctx) => {
	const root = mkdtempSync(join(tmpdir(), "ordon-ro-bwrap-tmp-"));
	try {
		if (!sandboxAvailable(root)) {
			ctx.skip("Linux bwrap userns unavailable in this environment");
		}
		writeFileSync(join(root, "src.ts"), "export const v = 1;\n");
		mkdirSync(join(root, ".pi", "ordon"), { recursive: true });
		writeFileSync(join(root, ".pi", "ordon", "config.json"), "{}\n");

		// 1) Call 1 writes into .pi/ordon/tmp/probe.txt inside read-only bwrap
		const argvWrite = sandboxCommand("printf 'hello-probe' > .pi/ordon/tmp/probe.txt", root, { projectRoot: root });
		expect(argvWrite).toBeTruthy();
		execFileSync(argvWrite![0]!, argvWrite!.slice(1), { cwd: root, stdio: "pipe" });
		const probePath = join(root, ".pi", "ordon", "tmp", "probe.txt");
		expect(existsSync(probePath)).toBe(true);
		expect(readFileSync(probePath, "utf8")).toBe("hello-probe");

		// 2) Call 2 reads it back across bash invocations and removes it cleanly
		const argvReadDel = sandboxCommand("cat .pi/ordon/tmp/probe.txt && rm .pi/ordon/tmp/probe.txt", root, { projectRoot: root });
		expect(argvReadDel).toBeTruthy();
		const readOut = execFileSync(argvReadDel![0]!, argvReadDel!.slice(1), { cwd: root, encoding: "utf8" });
		expect(readOut).toBe("hello-probe");
		expect(existsSync(probePath)).toBe(false);

		// 3) Writing to sibling .pi/ordon/config.json or repo src.ts is still blocked with EROFS
		for (const cmd of [
			"echo bad > .pi/ordon/config.json",
			"echo bad > src.ts",
			"ln -s ../../src.ts .pi/ordon/tmp/escape && echo bad > .pi/ordon/tmp/escape",
		]) {
			const argv = sandboxCommand(cmd, root, { projectRoot: root });
			expect(argv).toBeTruthy();
			let failed = false;
			let errOut = "";
			try {
				execFileSync(argv![0]!, argv!.slice(1), { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
			} catch (error) {
				failed = true;
				const err = error as { stdout?: string; stderr?: string };
				errOut = `${err.stdout ?? ""}${err.stderr ?? ""}`;
			}
			expect(failed, `expected EROFS for: ${cmd}`).toBe(true);
			expect(/read-only/i.test(errOut), `expected Read-only error for ${cmd}, got: ${errOut}`).toBe(true);
		}
		expect(readFileSync(join(root, "src.ts"), "utf8")).toBe("export const v = 1;\n");
		expect(readFileSync(join(root, ".pi", "ordon", "config.json"), "utf8")).toBe("{}\n");

		// 4) Inside an isolated worktree (cwd !== projectRoot), `$ORDON_TMP_DIR` points to the mounted writable project tmp dir.
		const wtDir = join(root, ".pi", "ordon", "teams", "default", "worktrees", "wf-bwrap");
		mkdirSync(wtDir, { recursive: true });
		const argvWt = sandboxCommand('printf "wt-ok" > "$ORDON_TMP_DIR/wt-probe.txt" && cat "$ORDON_TMP_DIR/wt-probe.txt"', wtDir, {
			projectRoot: root,
		});
		expect(argvWt).toBeTruthy();
		expect(argvWt).toContain("--setenv");
		expect(argvWt).toContain("ORDON_TMP_DIR");
		const wtOut = execFileSync(argvWt![0]!, argvWt!.slice(1), { cwd: wtDir, encoding: "utf8" });
		expect(wtOut).toBe("wt-ok");
		expect(readFileSync(join(root, ".pi", "ordon", "tmp", "wt-probe.txt"), "utf8")).toBe("wt-ok");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it("bwrap hardening: adds --unshare-pid/--unshare-ipc, masks host credentials, and keeps /tmp writable when cwd is under /tmp", () => {
	const fakeHome = mkdtempSync(join(tmpdir(), "ordon-cred-home-"));
	const fakeAgent = mkdtempSync(join(tmpdir(), "ordon-cred-agent-"));
	const repo = mkdtempSync(join(tmpdir(), "ordon-tmp-repo-"));
	const wt = join(repo, ".pi", "ordon", "teams", "default", "worktrees", "wf-1");
	try {
		mkdirSync(join(fakeHome, ".ssh"), { recursive: true });
		mkdirSync(join(fakeHome, ".aws"), { recursive: true });
		mkdirSync(join(fakeHome, ".pi", "agent"), { recursive: true });
		writeFileSync(join(fakeHome, ".pi", "agent", "auth.json"), '{"token":"secret"}\n', "utf8");
		writeFileSync(join(fakeHome, ".npmrc"), "//registry.npmjs.org/:_authToken=npm_secret\n", "utf8");
		writeFileSync(join(fakeAgent, "auth.json"), '{"apiKey":"secret2"}\n', "utf8");
		mkdirSync(wt, { recursive: true });

		const masks = hostCredentialMaskMounts({ homeDir: fakeHome, agentDir: fakeAgent });
		const hasPair = (arr: string[], flag: string, target: string) =>
			arr.some((v, i) => v === flag && arr[i + 1] === target);
		const hasRoNull = (arr: string[], target: string) =>
			arr.some((v, i) => v === "--ro-bind" && arr[i + 1] === "/dev/null" && arr[i + 2] === target);

		expect(hasPair(masks, "--tmpfs", join(fakeHome, ".ssh"))).toBe(true);
		expect(hasPair(masks, "--tmpfs", join(fakeHome, ".aws"))).toBe(true);
		// Non-existent dirs like .kube must not be mounted
		expect(hasPair(masks, "--tmpfs", join(fakeHome, ".kube"))).toBe(false);
		expect(hasRoNull(masks, join(fakeHome, ".pi", "agent", "auth.json"))).toBe(true);
		expect(hasRoNull(masks, join(fakeHome, ".npmrc"))).toBe(true);
		expect(hasRoNull(masks, join(fakeAgent, "auth.json"))).toBe(true);

		// protectDirs prevents masking the user's own target directory if they explicitly run inside it
		const protectedMasks = hostCredentialMaskMounts({ homeDir: fakeHome, protectDirs: [join(fakeHome, ".ssh")] });
		expect(hasPair(protectedMasks, "--tmpfs", join(fakeHome, ".ssh"))).toBe(false);
		expect(hasPair(protectedMasks, "--tmpfs", join(fakeHome, ".aws"))).toBe(true);

		if (process.platform === "linux") {
			const roArgv = sandboxCommand("true", wt, { projectRoot: repo, homeDir: fakeHome, agentDir: fakeAgent });
			if (roArgv) {
				expect(roArgv).toContain("--unshare-pid");
				expect(roArgv).toContain("--unshare-ipc");
				const tmpfsIdx = roArgv.findIndex((v, i) => v === "--tmpfs" && roArgv[i + 1] === "/tmp");
				const realRepo = realpathSync(repo);
				const roBindRepoIdx = roArgv.findIndex((v, i) => v === "--ro-bind" && roArgv[i + 1] === realRepo && roArgv[i + 2] === realRepo);
				const ordonTmp = join(realRepo, ".pi", "ordon", "tmp");
				const bindOrdonTmpIdx = roArgv.findIndex((v, i) => v === "--bind" && roArgv[i + 1] === ordonTmp && roArgv[i + 2] === ordonTmp);
				expect(tmpfsIdx).toBeGreaterThan(-1);
				expect(roBindRepoIdx).toBeGreaterThan(tmpfsIdx);
				expect(bindOrdonTmpIdx).toBeGreaterThan(roBindRepoIdx);
				expect(hasPair(roArgv, "--tmpfs", join(fakeHome, ".ssh"))).toBe(true);
				expect(hasRoNull(roArgv, join(fakeHome, ".pi", "agent", "auth.json"))).toBe(true);
				expect(
					roArgv.some((v, i) => v === "--setenv" && roArgv[i + 1] === "npm_config_userconfig" && roArgv[i + 2] === "/dev/null"),
					"sandbox must point npm_config_userconfig at /dev/null to avoid unreadable ~/.npmrc warnings",
				).toBe(true);
			}

			const wtArgv = worktreeSandboxCommand("true", wt, { projectRoot: repo, homeDir: fakeHome, agentDir: fakeAgent });
			if (wtArgv) {
				expect(wtArgv).toContain("--unshare-pid");
				expect(
					wtArgv.some((v, i) => v === "--setenv" && wtArgv[i + 1] === "npm_config_userconfig" && wtArgv[i + 2] === "/dev/null"),
					"worktree sandbox must point npm_config_userconfig at /dev/null to avoid unreadable ~/.npmrc warnings",
				).toBe(true);
				expect(wtArgv).toContain("--unshare-ipc");
				const tmpfsIdx = wtArgv.findIndex((v, i) => v === "--tmpfs" && wtArgv[i + 1] === "/tmp");
				const realWt = realpathSync(wt);
				const bindWtIdx = wtArgv.findIndex((v, i) => v === "--bind" && wtArgv[i + 1] === realWt && wtArgv[i + 2] === realWt);
				expect(tmpfsIdx).toBeGreaterThan(-1);
				expect(bindWtIdx).toBeGreaterThan(tmpfsIdx);
				expect(wtArgv).toContain("XDG_CACHE_HOME");
				expect(hasPair(wtArgv, "--tmpfs", join(fakeHome, ".ssh"))).toBe(true);
				expect(hasRoNull(wtArgv, join(fakeHome, ".pi", "agent", "auth.json"))).toBe(true);
			}
		}
	} finally {
		rmSync(fakeHome, { recursive: true, force: true });
		rmSync(fakeAgent, { recursive: true, force: true });
		rmSync(repo, { recursive: true, force: true });
	}
});

it("sandboxCommand & worktreeSandboxCommand wire isolated per-member sandbox-cache dirs outside .pi/ordon/tmp and pin TMPDIR=/tmp", () => {
	const repo = mkdtempSync(join(tmpdir(), "ordon-bwrap-cache-"));
	const wt = join(repo, "wt");
	mkdirSync(wt, { recursive: true });
	try {
		const cacheDir = resolveSafeOrdonCacheDir(repo, "worker-1");
		const realRepo = realpathSync(repo);
		const cacheRoot = join(realRepo, ".pi", "ordon", "sandbox-cache");
		expect(cacheDir).toBe(join(cacheRoot, "worker-1"));
		expect(existsSync(cacheDir!)).toBe(true);
		// Must NOT live under globally writable `.pi/ordon/tmp/`.
		expect(cacheDir!.includes("/.pi/ordon/tmp/")).toBe(false);

		// Path traversal characters in cacheKey are sanitized so cache never escapes `.pi/ordon/sandbox-cache/`.
		const escaped = resolveSafeOrdonCacheDir(repo, "../../escape/name");
		expect(escaped?.startsWith(`${cacheRoot}/`)).toBe(true);

		// Symlinked cache entry fails closed.
		const outside = mkdtempSync(join(tmpdir(), "ordon-bwrap-cache-out-"));
		try {
			symlinkSync(outside, join(cacheRoot, "poisoned"));
			expect(resolveSafeOrdonCacheDir(repo, "poisoned")).toBeUndefined();
		} finally {
			rmSync(outside, { recursive: true, force: true });
		}

		const envVal = (argv: string[], key: string): string | undefined => {
			for (let i = 0; i < argv.length - 2; i += 1) {
				if (argv[i] === "--setenv" && argv[i + 1] === key) return argv[i + 2];
			}
			return undefined;
		};
		const hasBind = (argv: string[], dir: string): boolean =>
			argv.some((v, i) => v === "--bind" && argv[i + 1] === dir && argv[i + 2] === dir);

		if (process.platform === "linux") {
			const roArgv = sandboxCommand("true", wt, { projectRoot: repo, cacheKey: "reviewer-a" });
			if (roArgv) {
				const base = join(cacheRoot, "reviewer-a");
				expect(hasBind(roArgv, base)).toBe(true);
				expect(hasBind(roArgv, cacheRoot)).toBe(false);
				expect(hasBind(roArgv, join(cacheRoot, "boss"))).toBe(false);
				expect(envVal(roArgv, "TMPDIR")).toBe("/tmp");
				expect(envVal(roArgv, "XDG_CACHE_HOME")).toBe(`${base}/xdg`);
				expect(envVal(roArgv, "GOCACHE")).toBe(`${base}/go-build`);
				expect(envVal(roArgv, "CARGO_TARGET_DIR")).toBe(`${base}/cargo-target`);
				expect(envVal(roArgv, "MYPY_CACHE_DIR")).toBe(`${base}/mypy`);
				expect(envVal(roArgv, "RUFF_CACHE_DIR")).toBe(`${base}/ruff`);
				expect(envVal(roArgv, "UV_CACHE_DIR")).toBe(`${base}/uv`);
				expect(envVal(roArgv, "PIP_CACHE_DIR")).toBe(`${base}/pip`);
				expect(envVal(roArgv, "GRADLE_USER_HOME")).toBe(`${base}/gradle`);
				expect(envVal(roArgv, "npm_config_cache")).toBe(`${base}/npm`);
			}

			const wtArgv = worktreeSandboxCommand("true", wt, { projectRoot: repo, cacheKey: "worker-b" });
			if (wtArgv) {
				const base = join(cacheRoot, "worker-b");
				expect(hasBind(wtArgv, base)).toBe(true);
				expect(hasBind(wtArgv, cacheRoot)).toBe(false);
				expect(hasBind(wtArgv, join(cacheRoot, "reviewer-a"))).toBe(false);
				expect(envVal(wtArgv, "TMPDIR")).toBe("/tmp");
				expect(envVal(wtArgv, "XDG_CACHE_HOME")).toBe(`${base}/xdg`);
				expect(envVal(wtArgv, "GOCACHE")).toBe(`${base}/go-build`);
				expect(envVal(wtArgv, "UV_CACHE_DIR")).toBe(`${base}/uv`);
				expect(envVal(wtArgv, "MYPY_CACHE_DIR")).toBe(`${base}/mypy`);
				expect(envVal(wtArgv, "GRADLE_USER_HOME")).toBe(`${base}/gradle`);
				// Writable worktrees keep default local `target/` layout (CARGO_TARGET_DIR only forced in read-only sandbox).
				expect(envVal(wtArgv, "CARGO_TARGET_DIR")).toBeUndefined();
			}

			// Live bwrap isolation & TMPDIR check: member A persists its own cache, gets EROFS writing member B's cache,
			// and succeeds even when host TMPDIR points at a non-existent `/tmp/<subdir>` shadowed by `--tmpfs /tmp`.
			if (sandboxAvailable(wt)) {
				const siblingCache = resolveSafeOrdonCacheDir(repo, "boss")!;
				const writeArgv = worktreeSandboxCommand('mkdir -p "$GOCACHE" && echo cached-go > "$GOCACHE/stamp" && mktemp "$TMPDIR/ordon-tmp-XXXXXX"', wt, {
					projectRoot: repo,
					cacheKey: "worker-persist",
				})!;
				execFileSync(writeArgv[0]!, writeArgv.slice(1), {
					stdio: "pipe",
					env: { ...process.env, TMPDIR: "/tmp/nonexistent-host-tmpdir-sub" },
				});
				const readArgv = worktreeSandboxCommand('cat "$GOCACHE/stamp"', wt, {
					projectRoot: repo,
					cacheKey: "worker-persist",
				})!;
				const out = execFileSync(readArgv[0]!, readArgv.slice(1), { encoding: "utf8" }).trim();
				expect(out).toBe("cached-go");

				const poisonArgv = sandboxCommand(`echo pwn > "${siblingCache}/poison.txt"`, wt, {
					projectRoot: repo,
					cacheKey: "worker-persist",
				})!;
				let poisonFailed = false;
				try {
					execFileSync(poisonArgv[0]!, poisonArgv.slice(1), { stdio: "pipe" });
				} catch {
					poisonFailed = true;
				}
				expect(poisonFailed, "member must not write into sibling/boss sandbox-cache").toBe(true);
				expect(existsSync(join(siblingCache, "poison.txt"))).toBe(false);
			}
		}
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

it("team-scopes sandbox-cache/<team>/<member>, extracts teamNameFromOrdonRoot, and reclaims departed member/team caches safely without cross-team collisions", async () => {
	expect(teamNameFromOrdonRoot("/repo/.pi/ordon/teams/default")).toBe("default");
	expect(teamNameFromOrdonRoot("/repo/.pi/ordon/teams/perf")).toBe("perf");
	expect(teamNameFromOrdonRoot("/repo/.ordon/teams/alpha")).toBe("alpha");
	expect(teamNameFromOrdonRoot("/repo/.pi/ordon")).toBe("default");
	expect(teamNameFromOrdonRoot("/some/other/dir")).toBeUndefined();

	const repo = mkdtempSync(join(tmpdir(), "ordon-bwrap-team-cache-"));
	const wt = join(repo, "wt");
	mkdirSync(wt, { recursive: true });
	const outside = mkdtempSync(join(tmpdir(), "ordon-bwrap-team-cache-out-"));
	writeFileSync(join(outside, "keep.txt"), "DO_NOT_DELETE", "utf8");
	try {
		const realRepo = realpathSync(repo);
		const cacheRoot = join(realRepo, ".pi", "ordon", "sandbox-cache");

		// Same member name `w1` across two teams gets distinct directories.
		const defW1 = resolveSafeOrdonCacheDir(repo, "w1", "default")!;
		const perfW1 = resolveSafeOrdonCacheDir(repo, "w1", "perf")!;
		const perfW2 = resolveSafeOrdonCacheDir(repo, "w2", "perf")!;
		expect(defW1).toBe(join(cacheRoot, "default", "w1"));
		expect(perfW1).toBe(join(cacheRoot, "perf", "w1"));
		writeFileSync(join(defW1, "stamp"), "default-w1");
		writeFileSync(join(perfW1, "stamp"), "perf-w1");
		writeFileSync(join(perfW2, "stamp"), "perf-w2");

		if (process.platform === "linux") {
			const roArgv = sandboxCommand("true", wt, { projectRoot: repo, cacheKey: "w1", teamName: "perf" });
			if (roArgv) {
				expect(roArgv.some((v, i) => v === "--bind" && roArgv[i + 1] === perfW1 && roArgv[i + 2] === perfW1)).toBe(true);
				expect(roArgv.some((v, i) => v === "--bind" && roArgv[i + 1] === defW1)).toBe(false);
			}
			const wtArgv = worktreeSandboxCommand("true", wt, { projectRoot: repo, cacheKey: "w1", teamName: "default" });
			if (wtArgv) {
				expect(wtArgv.some((v, i) => v === "--bind" && wtArgv[i + 1] === defW1 && wtArgv[i + 2] === defW1)).toBe(true);
				expect(wtArgv.some((v, i) => v === "--bind" && wtArgv[i + 1] === perfW1)).toBe(false);
			}
		}

		// Reclaiming perf's `w1` immediately detaches `perf/w1` without touching `default/w1` or `perf/w2`.
		expect(reclaimMemberSandboxCache(repo, "w1", "perf")).toBe(true);
		expect(existsSync(perfW1)).toBe(false);
		expect(readFileSync(join(defW1, "stamp"), "utf8")).toBe("default-w1");
		expect(readFileSync(join(perfW2, "stamp"), "utf8")).toBe("perf-w2");
		// Calling reclaim again on an already-removed leaf is a safe no-op.
		expect(reclaimMemberSandboxCache(repo, "w1", "perf")).toBe(false);

		// Symlinked leaf under sandbox-cache is unlinked without touching external target; symlinked parent fails closed.
		const linkLeaf = join(cacheRoot, "perf", "sym-member");
		symlinkSync(outside, linkLeaf);
		expect(reclaimMemberSandboxCache(repo, "sym-member", "perf")).toBe(true);
		expect(existsSync(linkLeaf)).toBe(false);
		expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("DO_NOT_DELETE");

		const symTeam = join(cacheRoot, "evil-team");
		symlinkSync(outside, symTeam);
		expect(reclaimMemberSandboxCache(repo, "keep.txt", "evil-team")).toBe(false);
		expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("DO_NOT_DELETE");

		// Reclaiming team `perf` removes `perf/` (including `w2`) without touching `default/w1`.
		expect(reclaimTeamSandboxCache(repo, "perf")).toBe(true);
		expect(existsSync(join(cacheRoot, "perf"))).toBe(false);
		expect(readFileSync(join(defW1, "stamp"), "utf8")).toBe("default-w1");

		// Allow background async rm to finish cleanly before temp-dir teardown.
		await new Promise((r) => setTimeout(r, 40));
	} finally {
		rmSync(outside, { recursive: true, force: true });
		rmSync(repo, { recursive: true, force: true });
	}
});

it("legacy .ordon projects resolve and clear the real .pi/ordon/sandbox-cache written by the sandbox", async () => {
	const legacyProject = mkdtempSync(join(tmpdir(), "ordon-legacy-sandbox-cache-"));
	try {
		// Precondition: a legacy project (.ordon/teams exists, .pi/ordon has no project-level state) keeps
		// reading its legacy state from .ordon, so projectOrdonRoot points there.
		mkdirSync(join(legacyProject, ".ordon", "teams", "default"), { recursive: true });
		expect(projectOrdonRoot(legacyProject)).toBe(join(legacyProject, ".ordon"));

		// The sandbox writer always targets <root>/.pi/ordon/sandbox-cache; the clear path must match it.
		const leaf = resolveSafeOrdonCacheDir(legacyProject, "worker-1", "default")!;
		expect(leaf).toBe(join(realpathSync(legacyProject), ".pi", "ordon", "sandbox-cache", "default", "worker-1"));
		writeFileSync(join(leaf, "stamp"), "legacy");
		expect(projectSandboxCacheDir(legacyProject)).toBe(join(legacyProject, ".pi", "ordon", "sandbox-cache"));

		const result = clearProjectSandboxCacheDir(projectSandboxCacheDir(legacyProject));
		expect(result.removed.length, "clear --cache must remove the real cache entries").toBeGreaterThan(0);
		expect(existsSync(leaf)).toBe(false);
	} finally {
		rmSync(legacyProject, { recursive: true, force: true });
	}
});
