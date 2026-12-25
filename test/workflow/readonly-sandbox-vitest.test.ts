import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { guardReadOnlyTaskBashCall } from "../../src/rack/worktree-guard.js";
import {
	ephemeralNodeModulesMounts,
	resolveSafeStewardTmpDir,
	sandboxAvailable,
	sandboxCommand,
	stewardTmpMount,
} from "../../src/workflow/readonly.js";

it("ephemeralNodeModulesMounts: the overlay covers the cwd and the worktree node_modules referenced by the command; without an overlay only existing cache subdirectories are tmpfs-mounted", () => {
	const root = mkdtempSync(join(tmpdir(), "steward-ro-nm-"));
	try {
		const nm = join(root, "node_modules");
		const viteTemp = join(nm, ".vite-temp");
		mkdirSync(viteTemp, { recursive: true });
		// Symlinked cache directories must be ignored and must never get a --tmpfs mount
		const outside = join(root, "outside");
		mkdirSync(outside, { recursive: true });
		symlinkSync(outside, join(nm, ".cache"));

		// A freshly created worktree has only node_modules, no .vite-temp
		const wt = join(root, ".pi", "steward", "teams", "default", "worktrees", "t-demo");
		const wtNm = join(wt, "node_modules");
		mkdirSync(wtNm, { recursive: true });

		// 1) --tmp-overlay mode: covers both cwd and the node_modules referenced by `cd <worktree>`
		const overlayArgs = ephemeralNodeModulesMounts(root, `cd ${wt} && pnpm unit`, {
			tmpfsCoversTmp: false,
			useTmpOverlay: true,
		});
		expect(overlayArgs).toEqual([
			"--overlay-src", nm, "--tmp-overlay", nm,
			"--overlay-src", wtNm, "--tmp-overlay", wtNm,
		]);

		// 2) Degraded --tmpfs mode: mount tmpfs only onto the existing real directory `.vite-temp`, skipping the `.cache` symlink and the absent `.vite`/worktree `.vite-temp`
		const tmpfsArgs = ephemeralNodeModulesMounts(root, `cd ${wt} && pnpm unit`, {
			tmpfsCoversTmp: false,
			useTmpOverlay: false,
		});
		expect(tmpfsArgs).toEqual(["--tmpfs", viteTemp]);

		// 3) When `--tmpfs /tmp` is active, skip node_modules living under `/tmp` so the mount target is not shadowed
		const skippedInTmp = ephemeralNodeModulesMounts(root, "pnpm unit", {
			tmpfsCoversTmp: true,
			useTmpOverlay: true,
		});
		expect(skippedInTmp).toEqual([]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it("inside the read-only bwrap sandbox: temporary writes to node_modules/.vite-temp are allowed (never persisted) while repo source writes stay hard-blocked", (ctx) => {
	const root = mkdtempSync(join(tmpdir(), "steward-ro-bwrap-vite-"));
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

it("stewardTmpMount: safely creates and bind-mounts .pi/steward/tmp while refusing symlinks and root /", () => {
	const root = mkdtempSync(join(tmpdir(), "steward-ro-tmp-mount-"));
	try {
		// 1) Normal project root: creates real .pi/steward/tmp and returns --bind pair
		const safeDir = resolveSafeStewardTmpDir(root);
		const expected = join(realpathSync(root), ".pi", "steward", "tmp");
		expect(safeDir).toBe(expected);
		expect(existsSync(expected)).toBe(true);
		expect(stewardTmpMount(root, { tmpfsCoversTmp: false })).toEqual(["--bind", expected, expected]);

		// 2) Refuses `/` and non-existent directories
		expect(resolveSafeStewardTmpDir("/")).toBeUndefined();
		expect(resolveSafeStewardTmpDir(join(root, "does-not-exist"))).toBeUndefined();

		// 3) Refuses symlinked `.pi/steward/tmp` (prevents symlink escape via --bind)
		const symRoot = mkdtempSync(join(tmpdir(), "steward-ro-tmp-sym-"));
		try {
			const outside = join(symRoot, "outside");
			mkdirSync(outside, { recursive: true });
			mkdirSync(join(symRoot, ".pi", "steward"), { recursive: true });
			symlinkSync(outside, join(symRoot, ".pi", "steward", "tmp"));
			expect(resolveSafeStewardTmpDir(symRoot)).toBeUndefined();
			expect(stewardTmpMount(symRoot, { tmpfsCoversTmp: false })).toEqual([]);
		} finally {
			rmSync(symRoot, { recursive: true, force: true });
		}

		// 4) guardReadOnlyTaskBashCall forwards repoRoot so bwrap args bind-mount .pi/steward/tmp
		const record = { toolName: "bash", input: { command: "echo hi > .pi/steward/tmp/out.txt" } };
		const blocked = guardReadOnlyTaskBashCall(record, root, {
			enableReadonlySandbox: true,
			sandboxAvailable: () => true,
			repoRoot: root,
		});
		expect(blocked).toBeUndefined();
		if (process.platform === "linux" && sandboxCommand("true", root)) {
			expect(record.input.command).toContain("--bind");
			expect(record.input.command).toContain(expected);
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it("read-only bwrap sandbox: .pi/steward/tmp is writable/deletable across calls while repo & .pi/steward state stay EROFS", (ctx) => {
	const root = mkdtempSync(join(tmpdir(), "steward-ro-bwrap-tmp-"));
	try {
		if (!sandboxAvailable(root)) {
			ctx.skip("Linux bwrap userns unavailable in this environment");
		}
		writeFileSync(join(root, "src.ts"), "export const v = 1;\n");
		mkdirSync(join(root, ".pi", "steward"), { recursive: true });
		writeFileSync(join(root, ".pi", "steward", "config.json"), "{}\n");

		// 1) Call 1 writes into .pi/steward/tmp/probe.txt inside read-only bwrap
		const argvWrite = sandboxCommand("printf 'hello-probe' > .pi/steward/tmp/probe.txt", root, { projectRoot: root });
		expect(argvWrite).toBeTruthy();
		execFileSync(argvWrite![0]!, argvWrite!.slice(1), { cwd: root, stdio: "pipe" });
		const probePath = join(root, ".pi", "steward", "tmp", "probe.txt");
		expect(existsSync(probePath)).toBe(true);
		expect(readFileSync(probePath, "utf8")).toBe("hello-probe");

		// 2) Call 2 reads it back across bash invocations and removes it cleanly
		const argvReadDel = sandboxCommand("cat .pi/steward/tmp/probe.txt && rm .pi/steward/tmp/probe.txt", root, { projectRoot: root });
		expect(argvReadDel).toBeTruthy();
		const readOut = execFileSync(argvReadDel![0]!, argvReadDel!.slice(1), { cwd: root, encoding: "utf8" });
		expect(readOut).toBe("hello-probe");
		expect(existsSync(probePath)).toBe(false);

		// 3) Writing to sibling .pi/steward/config.json or repo src.ts is still blocked with EROFS
		for (const cmd of [
			"echo bad > .pi/steward/config.json",
			"echo bad > src.ts",
			"ln -s ../../src.ts .pi/steward/tmp/escape && echo bad > .pi/steward/tmp/escape",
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
		expect(readFileSync(join(root, ".pi", "steward", "config.json"), "utf8")).toBe("{}\n");

		// 4) Inside an isolated worktree (cwd !== projectRoot), `$STEWARD_TMP_DIR` points to the mounted writable project tmp dir.
		const wtDir = join(root, ".pi", "steward", "teams", "default", "worktrees", "wf-bwrap");
		mkdirSync(wtDir, { recursive: true });
		const argvWt = sandboxCommand('printf "wt-ok" > "$STEWARD_TMP_DIR/wt-probe.txt" && cat "$STEWARD_TMP_DIR/wt-probe.txt"', wtDir, {
			projectRoot: root,
		});
		expect(argvWt).toBeTruthy();
		expect(argvWt).toContain("--setenv");
		expect(argvWt).toContain("STEWARD_TMP_DIR");
		const wtOut = execFileSync(argvWt![0]!, argvWt!.slice(1), { cwd: wtDir, encoding: "utf8" });
		expect(wtOut).toBe("wt-ok");
		expect(readFileSync(join(root, ".pi", "steward", "tmp", "wt-probe.txt"), "utf8")).toBe("wt-ok");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
