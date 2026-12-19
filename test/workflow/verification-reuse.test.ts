import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { spawnProbe } from "../helpers/child-probe.ts";
import { readMemberTasksFromDisk } from "../../src/rack/member-tasks.js";
import { hireMembers, saveTeam } from "../../src/team/team.js";
import { computeWorktreeContentFingerprint } from "../../src/workflow/acceptance-runner.js";
import { renderDeliverableBody } from "../../src/workflow/deliverable.js";
import { StewardRuntime } from "../../src/workflow/runtime.js";
import { readTaskLedger } from "../../src/workflow/task-store.js";
import {
	findReusableVerificationPass,
	formatVerificationBlock,
	isRecognizedVerificationCommand,
	isTrustworthyVerificationCommand,
	type WorktreeVerificationEntry,
} from "../../src/workflow/verification.js";
import {
	readAllTaskVerifications,
	readTaskVerification,
	recordTaskVerification,
	verificationFileOf,
} from "../../src/workflow/verification-store.js";

const tmpDirs: string[] = [];
const runtimes: StewardRuntime[] = [];

afterEach(async () => {
	while (runtimes.length > 0) {
		const rt = runtimes.pop()!;
		try {
			await rt.stopAndWait();
		} catch {
			// Ignore teardown errors.
		}
	}
	for (const dir of tmpDirs.splice(0)) {
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {
			// Ignore cleanup errors.
		}
	}
});

function gitIn(dir: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
}

function freshGitRepo(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), `${prefix}-`));
	tmpDirs.push(dir);
	gitIn(dir, "init", "-b", "master");
	gitIn(dir, "config", "user.name", "Test User");
	gitIn(dir, "config", "user.email", "test@example.com");
	mkdirSync(join(dir, "src"), { recursive: true });
	writeFileSync(join(dir, "package.json"), '{"name":"demo","version":"1.0.0"}\n', "utf8");
	writeFileSync(join(dir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n", "utf8");
	writeFileSync(join(dir, "src/store.ts"), "export const version = 1;\n", "utf8");
	gitIn(dir, "add", ".");
	gitIn(dir, "commit", "-m", "init");
	return dir;
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

async function waitUntil(pred: () => boolean, timeoutMs = 8_000, label = "condition"): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (pred()) return;
		await new Promise((r) => setTimeout(r, 25));
	}
	throw new Error(`Timed out waiting for ${label}`);
}

it("verification classifiers: accepts clean verification commands and rejects exit-code spoofing or env bypasses", () => {
	expect(isTrustworthyVerificationCommand("pnpm exec tsc --noEmit")).toBe(true);
	expect(isTrustworthyVerificationCommand("pnpm vitest run test/workflow/acceptance-pipeline.test.ts")).toBe(true);
	expect(isTrustworthyVerificationCommand("cargo clippy --all-targets")).toBe(true);

	// Tampering / compound shell tricks must be rejected
	expect(isTrustworthyVerificationCommand("pnpm exec tsc --noEmit || true")).toBe(false);
	expect(isTrustworthyVerificationCommand("pnpm test; true")).toBe(false);
	expect(isTrustworthyVerificationCommand("pnpm test && echo ok")).toBe(false);
	expect(isTrustworthyVerificationCommand("SKIP_TESTS=1 pnpm test")).toBe(false);
	expect(isTrustworthyVerificationCommand("NODE_OPTIONS=--inspect pnpm test")).toBe(false);
	expect(isTrustworthyVerificationCommand("git push origin master")).toBe(false);
	expect(isTrustworthyVerificationCommand("pnpm test > /dev/null")).toBe(false);

	// Pipes and background operators make the shell return the last pipeline/builtin status, not the verification exit code.
	for (const cmd of [
		"pnpm test | tail -20",
		"pnpm test | cat",
		"pnpm exec tsc --noEmit 2>&1 | tee log.txt",
		"pnpm vitest run test/a.test.ts | head -5",
		"pnpm test &",
		"pnpm test & echo done",
	]) {
		expect(isTrustworthyVerificationCommand(cmd), `pipe/background must be rejected: ${cmd}`).toBe(false);
	}
	// Plain fd duplication is not a pipe/background operator and stays trusted.
	expect(isTrustworthyVerificationCommand("pnpm test 2>&1")).toBe(true);

	// Recognized commands (even without explicit acceptance.checks) vs arbitrary commands
	expect(isRecognizedVerificationCommand("pnpm exec tsc --noEmit")).toBe(true);
	expect(isRecognizedVerificationCommand("biome lint src")).toBe(true);
	expect(isRecognizedVerificationCommand("pytest -q")).toBe(true);
	expect(isRecognizedVerificationCommand("go test ./...")).toBe(true);
	expect(isRecognizedVerificationCommand("node scripts/check-docs.mjs")).toBe(true);
	expect(isRecognizedVerificationCommand("cat README.md")).toBe(false);
	expect(isRecognizedVerificationCommand("node scripts/custom-verify.mjs", ["node scripts/custom-verify.mjs"])).toBe(true);

	const now = 2_000_000;
	const entries = [
		{
			command: "pnpm exec tsc --noEmit",
			normalizedCommand: "pnpm exec tsc --noEmit",
			relCwd: ".",
			fingerprint: "fp-aaa",
			ok: true,
			exitCode: 0,
			durationMs: 900,
			source: "worker" as const,
			actor: "hai",
			summary: [{ name: "TypeScript", status: "PASS" }],
			at: now - 42_000,
		},
	];
	expect(findReusableVerificationPass(entries, "  pnpm  exec   tsc --noEmit ", "fp-aaa")?.actor).toBe("hai");
	expect(findReusableVerificationPass(entries, "pnpm exec tsc --noEmit", "fp-bbb")).toBeUndefined();
	const untrustedEntries = [
		{ ...entries[0]!, command: "pnpm test | tail -20", normalizedCommand: "pnpm test | tail -20" },
		{ ...entries[0]!, command: "pnpm test &", normalizedCommand: "pnpm test &" },
	];
	expect(findReusableVerificationPass(untrustedEntries, "pnpm test | tail -20", "fp-aaa")).toBeUndefined();
	expect(findReusableVerificationPass(untrustedEntries, "pnpm test &", "fp-aaa")).toBeUndefined();
	expect(findReusableVerificationPass(entries, "pnpm test | tail -20", "fp-aaa")).toBeUndefined();

	const freshBlock = formatVerificationBlock({ entries, liveFingerprint: "fp-aaa", now });
	expect(freshBlock).toContain("[Verification]");
	expect(freshBlock).toContain("Content fingerprint: fp-aaa");
	expect(freshBlock).toContain("TypeScript");
	expect(freshBlock).toContain("PASS · 42s ago, worker:hai");

	const staleBlock = formatVerificationBlock({ entries, liveFingerprint: "fp-bbb", now });
	expect(staleBlock).toContain("STALE (worktree changed");
});

it("verification block: declared checks match ledger runs by normalized command across relCwd and split shell-operator steps", () => {
	const now = 3_000_000;
	const fp = "fp-live";
	const mkEntry = (command: string, overrides: Partial<WorktreeVerificationEntry> = {}): WorktreeVerificationEntry => ({
		command,
		normalizedCommand: command,
		relCwd: ".",
		fingerprint: fp,
		ok: true,
		exitCode: 0,
		durationMs: 120,
		source: "worker",
		at: now - 1_000,
		...overrides,
	});
	const tscCmd = "pnpm exec tsc --noEmit";
	const lintCmd = "pnpm lint";
	const compound = `${tscCmd} && ${lintCmd}`;

	// 1) relCwd: a declared check matches a run recorded from a subdirectory (no spurious NOT RUN, no duplicate row).
	const subEntry = mkEntry(tscCmd, { relCwd: "packages/app" });
	const subBlock = formatVerificationBlock({
		entries: [subEntry],
		liveFingerprint: fp,
		requiredChecks: [tscCmd],
		now,
	});
	expect(subBlock).toContain("PASS");
	expect(subBlock).not.toContain("NOT RUN");
	expect(subBlock.match(/pnpm exec tsc --noEmit/g)).toHaveLength(1);

	// 2) Fresh subdir run wins over a stale root run; the stale duplicate is not surfaced.
	const staleRoot = mkEntry(tscCmd, { fingerprint: "fp-old", at: now - 5_000 });
	const preferFresh = formatVerificationBlock({
		entries: [staleRoot, subEntry],
		liveFingerprint: fp,
		requiredChecks: [tscCmd],
		now,
	});
	expect(preferFresh).toContain("PASS");
	expect(preferFresh).not.toContain("STALE");
	expect(preferFresh).not.toContain("NOT RUN");

	// 3) Compound declared check whose steps were each recorded as a trusted run → one aggregate PASS row.
	const lintEntry = mkEntry(lintCmd, { at: now - 500 });
	const compoundPass = formatVerificationBlock({
		entries: [mkEntry(tscCmd), lintEntry],
		liveFingerprint: fp,
		requiredChecks: [compound],
		now,
	});
	expect(compoundPass).toContain(compound);
	expect(compoundPass).toContain("PASS");
	expect(compoundPass).not.toContain("NOT RUN");
	// Steps are consumed by the declared check and must not reappear as extra rows.
	expect(compoundPass.match(/pnpm lint/g)).toHaveLength(1);

	// 4) Partially recorded compound check: recorded step shows PASS, missing step stays visible as NOT RUN.
	const compoundPartial = formatVerificationBlock({
		entries: [mkEntry(tscCmd)],
		liveFingerprint: fp,
		requiredChecks: [compound],
		now,
	});
	expect(compoundPartial).toContain("PASS");
	expect(compoundPartial).toContain("NOT RUN");

	// 5) A failing step is never aggregated into PASS.
	const compoundFail = formatVerificationBlock({
		entries: [mkEntry(tscCmd), mkEntry(lintCmd, { ok: false, exitCode: 1 })],
		liveFingerprint: fp,
		requiredChecks: [compound],
		now,
	});
	expect(compoundFail).toContain("FAIL (exit 1)");
	expect(compoundFail).not.toContain("NOT RUN");

	// 6) validOnly: missing steps are omitted instead of NOT RUN (reviewer-context contract).
	const compoundValidOnly = formatVerificationBlock({
		entries: [mkEntry(tscCmd)],
		liveFingerprint: fp,
		requiredChecks: [compound],
		validOnly: true,
		now,
	});
	expect(compoundValidOnly).toContain("PASS");
	expect(compoundValidOnly).not.toContain("NOT RUN");

	// 7) Nothing recorded: a single NOT RUN row for the whole declared check (unchanged behavior).
	const noneRun = formatVerificationBlock({
		entries: [mkEntry("pnpm unit")],
		liveFingerprint: fp,
		requiredChecks: [compound],
		now,
	});
	expect(noneRun).toContain("NOT RUN");
	expect(noneRun.match(/NOT RUN/g)).toHaveLength(1);

	// 8) Acceptance gating unchanged: cache reuse still requires the exact relCwd binding.
	expect(findReusableVerificationPass([subEntry], tscCmd, fp)).toBeUndefined();
	expect(findReusableVerificationPass([mkEntry(tscCmd)], tscCmd, fp)?.relCwd).toBe(".");

	// 9) Store round-trip: a subdir run recorded through the ledger satisfies the declared check.
	const root = mkdtempSync(join(tmpdir(), "verify-relcwd-"));
	tmpDirs.push(root);
	recordTaskVerification({ root }, "t-relcwd-declared", {
		command: tscCmd,
		relCwd: "packages/app",
		fingerprint: fp,
		ok: true,
		exitCode: 0,
		durationMs: 300,
		source: "worker",
		at: now - 200,
	});
	const ledger = readTaskVerification({ root }, "t-relcwd-declared");
	expect(ledger.entries[0]?.relCwd).toBe("packages/app");
	const storeBlock = formatVerificationBlock({
		entries: ledger.entries,
		liveFingerprint: fp,
		requiredChecks: [tscCmd],
		now,
	});
	expect(storeBlock).toContain("PASS");
	expect(storeBlock).not.toContain("NOT RUN");

	// 10) Quoted shell operators inside a declared compound check (e.g. `vitest run -t "foo|bar" && pnpm typecheck`)
	// are not shredded into broken step fragments while the unquoted `&&` still splits the steps cleanly.
	const quotedStep = 'pnpm vitest run -t "foo|bar"';
	const quotedCompoundBlock = formatVerificationBlock({
		entries: [mkEntry(tscCmd)],
		liveFingerprint: fp,
		requiredChecks: [`${quotedStep} && ${tscCmd}`],
		now,
	});
	expect(quotedCompoundBlock).toContain(quotedStep);
	expect(quotedCompoundBlock).toContain("PASS");
	expect(quotedCompoundBlock.match(/NOT RUN/g)).toHaveLength(1);
});

it("verification cache: drops legacy pipe/background entries and refuses to record untrusted commands", () => {
	const root = mkdtempSync(join(tmpdir(), "verify-untrusted-"));
	tmpDirs.push(root);
	const taskId = "t-legacy-untrusted";
	mkdirSync(join(root, "verification"), { recursive: true });
	const legacy = {
		version: 1,
		taskId,
		entries: [
			{
				command: "pnpm exec tsc --noEmit",
				normalizedCommand: "pnpm exec tsc --noEmit",
				relCwd: ".",
				fingerprint: "fp-aaa",
				ok: true,
				exitCode: 0,
				durationMs: 100,
				source: "worker",
				at: 1000,
			},
			{
				command: "pnpm test | tail -20",
				normalizedCommand: "pnpm test | tail -20",
				relCwd: ".",
				fingerprint: "fp-aaa",
				ok: true,
				exitCode: 0,
				durationMs: 100,
				source: "worker",
				at: 2000,
			},
			{
				command: "pnpm test &",
				normalizedCommand: "pnpm test &",
				relCwd: ".",
				fingerprint: "fp-aaa",
				ok: true,
				exitCode: 0,
				durationMs: 100,
				source: "worker",
				at: 3000,
			},
		],
	};
	writeFileSync(verificationFileOf(root, taskId), JSON.stringify(legacy), "utf8");

	const ledger = readTaskVerification({ root }, taskId);
	expect(ledger.entries.map((e) => e.command)).toEqual(["pnpm exec tsc --noEmit"]);
	expect(findReusableVerificationPass(ledger.entries, "pnpm test | tail -20", "fp-aaa")).toBeUndefined();
	expect(findReusableVerificationPass(ledger.entries, "pnpm test &", "fp-aaa")).toBeUndefined();
	expect(readAllTaskVerifications({ root })[0]?.entries.map((e) => e.command)).toEqual(["pnpm exec tsc --noEmit"]);

	// Recording an untrusted command is a no-op for the reusable cache.
	const afterUntrusted = recordTaskVerification({ root }, taskId, {
		command: "pnpm test | tail -20",
		relCwd: ".",
		fingerprint: "fp-aaa",
		ok: true,
		exitCode: 0,
		durationMs: 100,
		source: "worker",
		at: 4000,
	});
	expect(afterUntrusted.entries.map((e) => e.command)).toEqual(["pnpm exec tsc --noEmit"]);

	// A later trusted record rewrites the ledger without the legacy untrusted entries; normal commands still cache.
	const afterTrusted = recordTaskVerification({ root }, taskId, {
		command: "pnpm vitest run test/a.test.ts",
		relCwd: ".",
		fingerprint: "fp-bbb",
		ok: true,
		exitCode: 0,
		durationMs: 250,
		source: "worker",
		at: 5000,
	});
	expect(afterTrusted.entries.map((e) => e.command).sort()).toEqual(["pnpm exec tsc --noEmit", "pnpm vitest run test/a.test.ts"]);
	const raw = JSON.parse(readFileSync(verificationFileOf(root, taskId), "utf8")) as { entries: Array<{ command: string }> };
	expect(raw.entries.map((e) => e.command).sort()).toEqual(["pnpm exec tsc --noEmit", "pnpm vitest run test/a.test.ts"]);
});

it("verification-store: serializes cross-process read-modify-write and preserves the other process entry", async () => {
	const root = mkdtempSync(join(tmpdir(), "verify-race-"));
	const locks = join(root, "locks");
	tmpDirs.push(root);
	const taskId = "t-race";
	const signal = join(root, "held.signal");
	const probe = spawnProbe(fileURLToPath(new URL("./_verification-probes/verification-race.probe.ts", import.meta.url)), {
		args: [root, taskId, signal, "300", locks],
	});
	const deadline = Date.now() + 5_000;
	while (!existsSync(signal)) {
		if (Date.now() > deadline) throw new Error(`probe did not acquire the verification lock: ${probe.stderr()}`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	const recorded = recordTaskVerification({ root, locks }, taskId, {
		command: "pnpm vitest run test/parent.test.ts",
		relCwd: ".",
		fingerprint: "fp-parent",
		ok: true,
		exitCode: 0,
		durationMs: 222,
		source: "worker",
		at: 2000,
	});
	const result = await probe.done;
	expect(result.code, `probe must exit cleanly: ${probe.stderr()}`).toBe(0);
	expect(recorded.entries.map((e) => e.command).sort()).toEqual([
		"pnpm vitest run test/child.test.ts",
		"pnpm vitest run test/parent.test.ts",
	]);
	const persisted = readTaskVerification({ root }, taskId);
	expect(persisted.entries.map((e) => e.command).sort()).toEqual([
		"pnpm vitest run test/child.test.ts",
		"pnpm vitest run test/parent.test.ts",
	]);
	// Lock file stays under `paths.locks` rather than polluting `verification/` with per-task `.lock` files.
	expect(readdirSync(join(root, "verification"))).toEqual([`${taskId}.json`]);
	expect(existsSync(join(locks, "verification.sqlite"))).toBe(true);
});

it("verification-store: keeps existing entries and folds duplicate recordings into repeat counters", () => {
	const root = mkdtempSync(join(tmpdir(), "verify-preserve-"));
	tmpDirs.push(root);
	const taskId = "t-preserve";
	const base = { relCwd: ".", fingerprint: "fp-same", ok: true, exitCode: 0, source: "worker" as const };
	recordTaskVerification({ root }, taskId, { ...base, command: "pnpm exec tsc --noEmit", durationMs: 1000, at: 1000 });
	recordTaskVerification({ root }, taskId, { ...base, command: "pnpm vitest run test/a.test.ts", durationMs: 2000, at: 2000 });
	const afterBoth = readTaskVerification({ root }, taskId);
	expect(afterBoth.entries.map((e) => e.command).sort()).toEqual(["pnpm exec tsc --noEmit", "pnpm vitest run test/a.test.ts"]);

	recordTaskVerification({ root }, taskId, { ...base, command: "pnpm exec tsc --noEmit", durationMs: 1500, at: 3000 });
	const afterRepeat = readTaskVerification({ root }, taskId);
	expect(afterRepeat.entries).toHaveLength(2);
	const repeated = afterRepeat.entries.find((e) => e.command === "pnpm exec tsc --noEmit");
	expect(repeated?.durationMs).toBe(1000);
	expect(repeated?.repeatCount).toBe(1);
	expect(repeated?.repeatDurationMs).toBe(1500);
	expect(afterRepeat.entries.find((e) => e.command === "pnpm vitest run test/a.test.ts")?.durationMs).toBe(2000);
});

it("worktree content fingerprint changes on unstaged, staged, untracked, lockfile, and HEAD mutations", () => {
	const dir = freshGitRepo("verify-fp");
	const fp0 = computeWorktreeContentFingerprint(dir);
	expect(fp0).toBeTruthy();
	expect(computeWorktreeContentFingerprint(dir)).toBe(fp0);

	// 1) Unstaged modification
	writeFileSync(join(dir, "src/store.ts"), "export const version = 2;\n", "utf8");
	const fpUnstaged = computeWorktreeContentFingerprint(dir);
	expect(fpUnstaged).not.toBe(fp0);

	// 2) Staging the modification changes staged vs unstaged split
	gitIn(dir, "add", "src/store.ts");
	const fpStaged = computeWorktreeContentFingerprint(dir);
	expect(fpStaged).not.toBe(fpUnstaged);

	// 3) Untracked new file + content change
	writeFileSync(join(dir, "src/new-helper.ts"), "export const a = 1;\n", "utf8");
	const fpUntracked1 = computeWorktreeContentFingerprint(dir);
	expect(fpUntracked1).not.toBe(fpStaged);
	writeFileSync(join(dir, "src/new-helper.ts"), "export const a = 2;\n", "utf8");
	const fpUntracked2 = computeWorktreeContentFingerprint(dir);
	expect(fpUntracked2).not.toBe(fpUntracked1);

	// 4) Lockfile change
	writeFileSync(join(dir, "pnpm-lock.yaml"), "lockfileVersion: '9.1'\n", "utf8");
	const fpLock = computeWorktreeContentFingerprint(dir);
	expect(fpLock).not.toBe(fpUntracked2);

	// 5) Committing advances HEAD
	gitIn(dir, "add", ".");
	gitIn(dir, "commit", "-m", "feat: update");
	const fpHead = computeWorktreeContentFingerprint(dir);
	expect(fpHead).not.toBe(fpLock);
});

it("E2E Option A reuse & invalidation: Worker bash pass skips redundant host acceptance run, surfaces in worktree show/reviewOf/get_task, and invalidates on edit", async () => {
	const dir = freshGitRepo("verify-e2e-reuse");
	const bossMessages: string[] = [];
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "boss-verify-e2e",
		idleCoalesceMs: 0,
		deliverToBoss: (text) => {
			bossMessages.push(text);
			return true;
		},
	});
	runtimes.push(rt);

	hireMembers(rt.team, rt.paths, [
		{ name: "hai", codename: "Hai", role: "worker", department: "" },
		{ name: "yu", codename: "Yu", role: "reviewer", department: "" },
	]);
	saveTeam(rt.paths, rt.team);
	rt.reload();

	const gates = new Map<string, ReturnType<typeof deferred<{ status: "done" | "failed"; text: string }>>>();
	const boundDirs = new Map<string, string>();
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.releaseMemberDir = async () => {};
	rt.pool.setMemberDir = async (name, cwd) => {
		if (cwd) boundDirs.set(name, cwd);
	};
	rt.pool.runTask = async (name) => {
		const g = deferred<{ status: "done" | "failed"; text: string }>();
		gates.set(name, g);
		return await g.promise;
	};
	rt.start();

	// Write a tiny check script outside the repo that counts how many times host actually executes it
	const counterFile = join(dir, ".pi/steward/host-run-count.txt");
	const checkScript = join(dir, ".pi/steward/run-check.mjs");
	writeFileSync(counterFile, "", "utf8");
	writeFileSync(
		checkScript,
		`import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(counterFile)}, "x");\nconsole.log("Tests  12 passed (12)");\n`,
		"utf8",
	);
	const checkCmd = `node ${checkScript}`;

	const task = await rt.createTask("hai", "Update store version", undefined, undefined, {
		isolate: true,
		acceptance: {
			checks: [checkCmd],
			review: "required",
		},
	});
	await waitUntil(() => gates.has("hai"), 5_000, "hai start");
	const wtDir = boundDirs.get("hai")!;
	writeFileSync(join(wtDir, "src/store.ts"), "export const version = 2;\n", "utf8");

	// Simulate Worker running the exact check command via bash (observed by rack -> host)
	const observe = (
		rt as unknown as {
			observeMemberVerification: (
				member: string,
				active: (typeof rt.team.members)[string],
				event: { command: string; cwd: string; ok: boolean; durationMs: number; outputTail?: string },
			) => void;
		}
	).observeMemberVerification.bind(rt);
	observe("hai", rt.team.members.hai!, {
		command: checkCmd,
		cwd: wtDir,
		ok: true,
		durationMs: 420,
		outputTail: "Tests  12 passed (12)\n",
	});

	// Worker delivers WITHOUT touching any file afterwards -> host acceptance MUST reuse cached pass (0 host runs!)
	const delFields = { summary: "Updated version to 2" };
	const delRes = await rt.handleMemberRpc("hai", {
		kind: "deliver",
		requestId: "del-reuse-1",
		generation: 1,
		taskId: task.taskId,
		fields: delFields,
		body: renderDeliverableBody(delFields),
	});
	expect(delRes.ok).toBe(true);
	gates.get("hai")!.resolve({ status: "done", text: "done" });

	// Wait for auto-dispatched reviewer `yu` (acceptance check skipped host execution completely!)
	await waitUntil(() => gates.has("yu"), 8_000, "yu review start");
	expect(readFileSync(counterFile, "utf8")).toBe("");

	// `worktree show`, `get_task` (Boss + Member), and reviewer's `reviewOf` contract all surface `[Verification]`
	const wtShow = rt.inspectWorktree(task.taskId, { detail: "summary" });
	expect(wtShow.ok).toBe(true);
	expect(wtShow.message).toContain("[Verification]");
	expect(wtShow.message).toContain("Content fingerprint:");
	expect(wtShow.message).toContain("Vitest");
	expect(wtShow.message).toContain("worker:hai");

	const bossTaskView = rt.getTaskText({ taskId: task.taskId });
	expect(bossTaskView).toContain("[Verification]");
	expect(bossTaskView).toContain("worker:hai");

	const memberTaskView = readMemberTasksFromDisk(rt.paths.root, "hai", "worker", task.taskId);
	expect(memberTaskView).toContain("[Verification]");

	const reviewTaskId = readTaskLedger(rt.paths).get(task.taskId)?.acceptanceState?.reviewTaskId;
	expect(reviewTaskId).toBeTruthy();
	const reviewBody = readTaskLedger(rt.paths).get(reviewTaskId!)?.text ?? "";
	expect(reviewBody).toContain("[Verification]");
	expect(reviewBody).toContain("Vitest");

	// Reviewer approves -> `[ACCEPT]` card clearly notes `(cached · worker)`!
	const revFields = { summary: "Accepted: clean change." };
	await rt.handleMemberRpc("yu", {
		kind: "deliver",
		requestId: "del-yu-reuse",
		generation: 1,
		taskId: reviewTaskId!,
		fields: revFields,
		body: renderDeliverableBody(revFields),
	});
	gates.get("yu")!.resolve({ status: "done", text: "ok" });

	await waitUntil(() => bossMessages.some((m) => m.includes("[ACCEPT]")), 5_000, "[ACCEPT] cached card");
	const acceptMsg = bossMessages.find((m) => m.includes("[ACCEPT]"))!;
	expect(acceptMsg).toContain("12/12 (cached · worker)");

	// Now rework and modify a file WITHOUT re-running bash -> fingerprint changes -> cache INVALIDATES and host MUST run check freshly!
	gates.delete("hai");
	gates.delete("yu");
	const rw = await rt.reworkTask("boss", task.taskId, "Bump to version 3");
	expect(rw.ok, rw.message).toBe(true);
	await waitUntil(() => gates.has("hai"), 5_000, "hai v2");
	writeFileSync(join(wtDir, "src/store.ts"), "export const version = 3;\n", "utf8");

	// Before delivering, `worktree show` already flags the old pass as STALE!
	const staleShow = rt.inspectWorktree(task.taskId, { detail: "summary" });
	expect(staleShow.message).toContain("STALE (worktree changed");

	const del2Fields = { summary: "Updated to 3", reworkResponse: "Bumped version to 3" };
	const del2 = await rt.handleMemberRpc("hai", {
		kind: "deliver",
		requestId: "del-reuse-2",
		generation: 1,
		taskId: task.taskId,
		expectedVersion: 2,
		fields: del2Fields,
		body: renderDeliverableBody(del2Fields),
	});
	expect(del2.ok, del2.text).toBe(true);
	gates.get("hai")!.resolve({ status: "done", text: "v2" });

	await waitUntil(() => gates.has("yu"), 8_000, "yu review v2");
	// Host ran the check freshly ONCE because the worktree fingerprint changed!
	expect(readFileSync(counterFile, "utf8")).toBe("x");
	expect(readTaskVerification(rt.paths, task.taskId).entries.some((e) => e.source === "host" && e.ok)).toBe(true);

	// Settle and verify per-task verification cache file is cleaned up on finish_task
	const rev2Id = readTaskLedger(rt.paths).get(task.taskId)!.acceptanceState!.reviewTaskId!;
	await rt.handleMemberRpc("yu", {
		kind: "deliver",
		requestId: "del-yu-reuse-2",
		generation: 1,
		taskId: rev2Id,
		fields: { summary: "Accepted v2" },
		body: renderDeliverableBody({ summary: "Accepted v2" }),
	});
	gates.get("yu")!.resolve({ status: "done", text: "ok2" });
	await new Promise((r) => setTimeout(r, 50));

	const fin = await rt.finishTask("boss", task.taskId, { outcome: "done", merge: true });
	expect(fin.ok, fin.message).toBe(true);
	expect(existsSync(verificationFileOf(rt.paths.root, task.taskId))).toBe(false);
});

it("E2E Option 2: tasks without acceptance.checks automatically capture recognized checks for worktree show and manual reviewOf", async () => {
	const dir = freshGitRepo("verify-e2e-auto");
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "boss-verify-auto",
		idleCoalesceMs: 0,
		deliverToBoss: () => true,
	});
	runtimes.push(rt);

	hireMembers(rt.team, rt.paths, [
		{ name: "hai", codename: "Hai", role: "worker", department: "" },
		{ name: "yu", codename: "Yu", role: "reviewer", department: "" },
	]);
	saveTeam(rt.paths, rt.team);
	rt.reload();

	const gates = new Map<string, ReturnType<typeof deferred<{ status: "done" | "failed"; text: string }>>>();
	const boundDirs = new Map<string, string>();
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.releaseMemberDir = async () => {};
	rt.pool.setMemberDir = async (name, cwd) => {
		if (cwd) boundDirs.set(name, cwd);
	};
	rt.pool.runTask = async (name) => {
		const g = deferred<{ status: "done" | "failed"; text: string }>();
		gates.set(name, g);
		return await g.promise;
	};
	rt.start();

	const task = await rt.createTask("hai", "Small fix without acceptance.checks", undefined, undefined, {
		isolate: true,
	});
	await waitUntil(() => gates.has("hai"), 5_000, "hai start");
	const wtDir = boundDirs.get("hai")!;
	writeFileSync(join(wtDir, "src/store.ts"), "export const version = 9;\n", "utf8");

	const observe = (
		rt as unknown as {
			observeMemberVerification: (
				member: string,
				active: (typeof rt.team.members)[string],
				event: { command: string; cwd: string; ok: boolean; durationMs: number; outputTail?: string },
			) => void;
		}
	).observeMemberVerification.bind(rt);
	observe("hai", rt.team.members.hai!, {
		command: "pnpm exec tsc --noEmit",
		cwd: wtDir,
		ok: true,
		durationMs: 1_200,
		outputTail: "",
	});

	const delRes = await rt.handleMemberRpc("hai", {
		kind: "deliver",
		requestId: "del-auto-1",
		generation: 1,
		taskId: task.taskId,
		fields: { summary: "Updated to 9" },
		body: renderDeliverableBody({ summary: "Updated to 9" }),
	});
	expect(delRes.ok).toBe(true);
	gates.get("hai")!.resolve({ status: "done", text: "done" });

	const show = rt.inspectWorktree(task.taskId, { detail: "summary" });
	expect(show.message).toContain("[Verification]");
	expect(show.message).toContain("TypeScript");
	expect(show.message).toContain("PASS");

	// Manual `create_task({ reviewOf })` automatically injects the valid `[Verification]` block!
	const rev = await rt.createTask("yu", "", undefined, undefined, { reviewOf: task.taskId });
	const revBody = readTaskLedger(rt.paths).get(rev.taskId)?.text ?? "";
	expect(revBody).toContain("[Verification]");
	expect(revBody).toContain("TypeScript");
	expect(revBody).toContain("worker:hai");
});
