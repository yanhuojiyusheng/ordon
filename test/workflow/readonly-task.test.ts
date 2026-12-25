import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
	checkWorktreeToolCall,
	guardReadOnlyRoleBashCall,
	guardReadOnlyTaskBashCall,
	isReadOnlyTaskAllowedWritePath,
	MANAGER_ROOT_BASH_BLOCK_REASON,
	READONLY_ROLE_BASH_BLOCK_REASON,
	READONLY_TASK_BASH_BLOCK_REASON,
	READONLY_TASK_WRITE_BLOCK_REASON,
	WORKTREE_DEP_INSTALL_BLOCK_REASON,
} from "../../src/rack/worktree-guard.js";
import { createMemberCreateWfTool } from "../../src/tools/member/create-wf.js";
import { isReadOnlyCommand, sandboxAvailable } from "../../src/workflow/readonly.js";
import { StewardRuntime } from "../../src/workflow/runtime.js";
import { readTaskLedger } from "../../src/workflow/task-store.js";
import { git } from "../../src/workflow/worktree.js";
import { hireApproved } from "../helpers/team-factory.js";
import { freshRepo, TOOL_CTX } from "./_worktree-fixture.js";

it("read-only analysis task tool guard: only .pi/steward/tmp/** is allowed, while repo source, team ledgers and symlink escapes are hard-blocked with a clear message", () => {
	const dir = freshRepo("readonly-task-guard");
	try {
		const tmpDir = join(dir, ".pi", "steward", "tmp");
		mkdirSync(tmpDir, { recursive: true });
		mkdirSync(join(dir, "src"), { recursive: true });
		writeFileSync(join(dir, "src", "app.ts"), "export const x = 1;\n");

		expect(isReadOnlyTaskAllowedWritePath(".pi/steward/tmp/design.md", dir, dir)).toBe(true);
		expect(isReadOnlyTaskAllowedWritePath(join(tmpDir, "sub", "plan.md"), dir, dir)).toBe(true);
		expect(isReadOnlyTaskAllowedWritePath("src/app.ts", dir, dir)).toBe(false);
		expect(isReadOnlyTaskAllowedWritePath(".pi/steward/teams/default/board.md", dir, dir)).toBe(false);
		expect(isReadOnlyTaskAllowedWritePath("/tmp/outside.txt", dir, dir)).toBe(false);

		// Allow a design draft to land in .pi/steward/tmp/
		expect(
			checkWorktreeToolCall(
				{ toolName: "write", input: { path: ".pi/steward/tmp/design.md", content: "# plan" } },
				dir,
				{ repoRoot: dir, role: "worker", readOnlyTask: true },
			),
		).toBeUndefined();

		// Inside an isolated worktree (cwd !== repoRoot), relative `.pi/steward/tmp/*` auto-remaps onto `<repoRoot>/.pi/steward/tmp/*`.
		const wtDir = join(dir, ".pi", "steward", "teams", "default", "worktrees", "wf-ro-tmp");
		mkdirSync(wtDir, { recursive: true });
		const wtWriteRec = { toolName: "write", input: { path: ".pi/steward/tmp/r1-notes.md", content: "# notes" } };
		expect(
			checkWorktreeToolCall(wtWriteRec, wtDir, { isolated: true, repoRoot: dir, role: "reviewer", readOnlyTask: true }),
		).toBeUndefined();
		expect(wtWriteRec.input.path).toBe(join(realpathSync(dir), ".pi", "steward", "tmp", "r1-notes.md"));

		// Path traversal via `.pi/steward/tmp/../src/app.ts` inside an isolated worktree must remain blocked.
		const wtTraversal = { toolName: "write", input: { path: ".pi/steward/tmp/../../src/app.ts", content: "bad" } };
		expect(
			checkWorktreeToolCall(wtTraversal, wtDir, { isolated: true, repoRoot: dir, role: "reviewer", readOnlyTask: true })?.block,
		).toBe(true);

		// Block writes / edits to repo sources and give an explicit read-only-task hint
		const writeBlocked = checkWorktreeToolCall(
			{ toolName: "write", input: { path: "src/app.ts", content: "bad" } },
			dir,
			{ repoRoot: dir, role: "worker", readOnlyTask: true },
		);
		expect(writeBlocked?.block).toBe(true);
		expect(writeBlocked?.reason).toBe(READONLY_TASK_WRITE_BLOCK_REASON);
		expect(writeBlocked?.reason).toContain("read-only analysis ticket");

		const editBlocked = checkWorktreeToolCall(
			{ toolName: "edit", input: { path: "README.md", oldText: "a", newText: "b" } },
			dir,
			{ repoRoot: dir, role: "worker", readOnlyTask: true },
		);
		expect(editBlocked?.block).toBe(true);
		expect(editBlocked?.reason).toContain("read-only analysis ticket");

		// Symlink escape: .pi/steward/tmp/escape.ts -> src/app.ts must be hard-blocked after realpath resolution
		if (process.platform !== "win32") {
			const linkPath = join(tmpDir, "escape.ts");
			symlinkSync(join(dir, "src", "app.ts"), linkPath);
			const symBlocked = checkWorktreeToolCall(
				{ toolName: "write", input: { path: linkPath, content: "escape" } },
				dir,
				{ repoRoot: dir, role: "worker", readOnlyTask: true },
			);
			expect(symBlocked?.block).toBe(true);
			expect(symBlocked?.reason).toContain("read-only analysis ticket");
		}

		// Once readOnlyTask is turned off (the next write task), normal write allowance is restored
		expect(
			checkWorktreeToolCall(
				{ toolName: "write", input: { path: "src/app.ts", content: "ok" } },
				dir,
				{ repoRoot: dir, role: "worker", readOnlyTask: false },
			),
		).toBeUndefined();

		// bash fallback path (relies on isReadOnlyCommand when bwrap is absent) plus a check of the hint copy
		expect(isReadOnlyCommand("git status && rg readOnly src/")).toBe(true);
		expect(isReadOnlyCommand("echo bad > src/app.ts")).toBe(false);
		expect(isReadOnlyCommand("rm -rf src/app.ts")).toBe(false);
		expect(READONLY_TASK_BASH_BLOCK_REASON).toContain("read-only analysis ticket");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("a sub-department manager dispatching a readOnly: true analysis task: no lazy department/task worktree, real parallelism across workers, the read-only guard toggles dynamically, and sharing with isolate is rejected", async () => {
	const dir = freshRepo("dept-readonly-task");
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	try {
		await hireApproved(runtime, [
			{ name: "ning", codename: "Nina", role: "manager", department: "Big Domain Squad" },
			{ name: "w1", codename: "Ace", role: "worker", department: "Big Domain Squad" },
			{ name: "w2", codename: "Bea", role: "worker", department: "Big Domain Squad" },
		]);

		// Verify the member tool create_wf passes the readOnly: true event payload through correctly
		const emittedEvents: unknown[] = [];
		const memberCreateWf = createMemberCreateWfTool(1, (ev) => {
			emittedEvents.push(ev);
			return true;
		});
		await memberCreateWf.execute(
			"call-ro-1",
			{ target: "w1", goal: "read-only research", readOnly: true },
			undefined,
			undefined,
			TOOL_CTX,
		);
		expect(emittedEvents[0]).toMatchObject({ kind: "create_wf", target: "w1", readOnly: true });

		// Mutual exclusion: passing readOnly: true together with isolate: true must be rejected
		await expect(
			runtime.createTask("w1", "conflict test", "ning", undefined, { readOnly: true, isolate: true }),
		).rejects.toThrow("cannot set both readOnly: true and isolate: true");

		// Intercept pool.runTask and setMemberTaskReadOnly to verify concurrent execution and the dynamic switch timing
		const toggles: Array<{ member: string; readOnly: boolean }> = [];
		const prompts: Array<{ member: string; text: string }> = [];
		const gates = new Map<string, () => void>();
		const started: string[] = [];
		let bothStartedResolve: (() => void) | undefined;
		const bothStarted = new Promise<void>((resolve) => {
			bothStartedResolve = resolve;
		});

		const pool = runtime.pool as unknown as {
			setMemberTaskReadOnly: (member: string, readOnly: boolean) => Promise<void>;
			runTask: (member: string, text: string) => Promise<{ status: "done"; text: string }>;
			setContext: () => Promise<void>;
		};
		pool.setContext = async () => {};
		pool.setMemberTaskReadOnly = async (member: string, readOnly: boolean) => {
			toggles.push({ member, readOnly });
		};
		pool.runTask = async (member: string, text: string) => {
			prompts.push({ member, text });
			started.push(member);
			if (started.length === 2) bothStartedResolve?.();
			await new Promise<void>((resolve) => {
				gates.set(member, resolve);
			});
			return { status: "done", text: `${member} analysis complete` };
		};

		const t1 = await runtime.createTask("w1", "research the task-model split", "ning", undefined, { readOnly: true });
		const t2 = await runtime.createTask("w2", "research the worktree split", "ning", undefined, { readOnly: true });

		// Two workers of the same department start concurrently (the main write lock is not held)
		await bothStarted;
		expect(started.sort()).toEqual(["w1", "w2"]);
		// Zero worktrees, zero temporary branch creation
		expect(runtime.worktreeList()).toEqual([]);
		const stewardBranches = git(dir, ["for-each-ref", "--format=%(refname:short)", "refs/heads/steward/"]).stdout.trim();
		expect(stewardBranches).toBe("");
		// The ledger persisted readOnly: true and the prompt carries the read-only notice
		const ledger = readTaskLedger(runtime.paths);
		expect(ledger.get(t1.taskId)?.readOnly).toBe(true);
		expect(ledger.get(t2.taskId)?.readOnly).toBe(true);
		expect(prompts.every((p) => p.text.includes("[Read-only analysis task]"))).toBe(true);
		// Before starting, both members got the task-level read-only guard switched on
		expect(toggles).toContainEqual({ member: "w1", readOnly: true });
		expect(toggles).toContainEqual({ member: "w2", readOnly: true });

		// Release both orders to finish
		gates.get("w1")?.();
		gates.get("w2")?.();
		await runtime.settlePending();

		// After finishing, the read-only guard is restored to false automatically so later normal write tasks stay clean
		expect(toggles).toContainEqual({ member: "w1", readOnly: false });
		expect(toggles).toContainEqual({ member: "w2", readOnly: false });
		expect(runtime.worktreeList()).toEqual([]);
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("when the department already has a main-branch worktree, readOnly: true reuses the department directory read-only without a child worktree and releases the shared binding afterwards", async () => {
	const dir = freshRepo("dept-existing-wt-readonly");
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	try {
		await hireApproved(runtime, [
			{ name: "ning", codename: "Nina", role: "manager", department: "Big Domain Squad" },
			{ name: "w1", codename: "Ace", role: "worker", department: "Big Domain Squad" },
		]);

		const boundDirs: Array<{ member: string; dir: string | undefined }> = [];
		const releasedDirs: Array<{ member: string; expectedDir: string }> = [];
		const pool = runtime.pool as unknown as {
			setMemberDir: (member: string, nextDir: string | undefined) => Promise<void>;
			releaseMemberDir: (member: string, expectedDir: string) => Promise<{ confirmed: boolean }>;
			setMemberTaskReadOnly: (member: string, readOnly: boolean) => Promise<void>;
			runTask: () => Promise<{ status: "done"; text: string }>;
			setContext: () => Promise<void>;
			memberDir: (member: string) => string;
		};
		let curDir = dir;
		pool.setContext = async () => {};
		pool.setMemberDir = async (member: string, nextDir: string | undefined) => {
			curDir = nextDir ?? dir;
			boundDirs.push({ member, dir: nextDir });
		};
		pool.releaseMemberDir = async (member: string, expectedDir: string) => {
			if (curDir === expectedDir) curDir = dir;
			releasedDirs.push({ member, expectedDir });
			return { confirmed: true };
		};
		pool.memberDir = () => curDir;
		pool.setMemberTaskReadOnly = async () => {};
		pool.runTask = async () => ({ status: "done", text: "read-only verification complete" });

		// Create the department main-branch worktree explicitly first
		const initRes = await runtime.ensureDepartmentWorktree("Big Domain Squad", { owner: "ning", assigner: "boss" });
		expect(initRes.ok, initRes.message).toBe(true);
		if (!initRes.ok) throw new Error(initRes.message);
		const deptWt = initRes.record;
		expect(runtime.worktreeList().length).toBe(1);

		await runtime.createTask("w1", "read-only review of the department branch code", "ning", undefined, { readOnly: true });
		await runtime.settlePending();

		// Still only the one department worktree — no extra task worktree was created
		expect(runtime.worktreeList().length).toBe(1);
		// During execution it binds to the department main-branch directory, and the shared binding is released automatically afterwards
		expect(boundDirs.some((entry) => entry.member === "w1" && entry.dir === deptWt.path)).toBe(true);
		expect(releasedDirs).toContainEqual({ member: "w1", expectedDir: deptWt.path });
		expect(curDir).toBe(dir);
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("shell guard for read-only analysis tasks: judge the raw command before injecting the pnpm env prefix, and no longer skip rewriting inside an isolated worktree", () => {
	const prefix = "export pnpm_config_verify_deps_before_run=false\n";

	// Degraded path (no bwrap): read-only commands pass and get the prefix — the old implementation returned early, so the prefix never appeared
	const allowed = { toolName: "bash", input: { command: "git status" } };
	expect(guardReadOnlyTaskBashCall(allowed, "/repo", { isolated: true, sandboxAvailable: () => false })).toBeUndefined();
	expect(allowed.input?.command).toBe(`${prefix}git status`);
	// Ordering evidence: injecting before the allowlist check would block all read-only research, since `export ...` is not a read-only command
	expect(isReadOnlyCommand(`${prefix}git status`)).toBe(false);

	// Write commands are still hard-blocked, and the original command is not rewritten
	const blocked = { toolName: "bash", input: { command: "echo bad > src/app.ts" } };
	expect(guardReadOnlyTaskBashCall(blocked, "/repo", { isolated: true, sandboxAvailable: () => false })?.reason).toBe(
		READONLY_TASK_BASH_BLOCK_REASON,
	);
	expect(blocked.input?.command).toBe("echo bad > src/app.ts");

	// Non-isolated directory + a command outside the steward worktrees: no injection, no rewrite
	const plain = { toolName: "bash", input: { command: "rg readOnly src/" } };
	expect(guardReadOnlyTaskBashCall(plain, "/repo", { isolated: false, sandboxAvailable: () => false })).toBeUndefined();
	expect(plain.input?.command).toBe("rg readOnly src/");

	// powershell follows the same ordering, only the prefix becomes the $env: form
	const pwsh = { toolName: "powershell", input: { command: "git status" } };
	expect(guardReadOnlyTaskBashCall(pwsh, "/repo", { isolated: true })).toBeUndefined();
	expect(pwsh.input?.command).toBe("$env:pnpm_config_verify_deps_before_run = 'false'\ngit status");

	// Empty command: neither blocked nor injected
	expect(guardReadOnlyTaskBashCall({ toolName: "bash", input: {} }, "/repo", { isolated: true })).toBeUndefined();
});

it("degraded allowlist (no bwrap) blocks tsc and package-script options that still write files, while plain read-only checks keep passing", () => {
	// The guard now judges the command against the real cwd (so package-manager directory options are contained), and
	// `tsc --noEmit` is only a pure check when a non-composite, non-incremental tsconfig sits in that cwd.
	const repo = freshRepo("readonly-allowlist");
	writeFileSync(join(repo, "tsconfig.json"), '{"compilerOptions":{"noEmit":true}}\n', "utf8");
	const guarded = (command: string): string | undefined =>
		guardReadOnlyTaskBashCall({ toolName: "bash", input: { command } }, repo, {
			isolated: true,
			sandboxAvailable: () => false,
		})?.reason;

	// Reviewer-verified bypasses: both really write files, so the allowlist tier must refuse them before spawning.
	expect(guarded("tsc --noEmit false --outDir dist -p tsconfig.json")).toBe(READONLY_TASK_BASH_BLOCK_REASON);
	expect(guarded("pnpm unit --reporter=junit --outputFile=x.xml")).toBe(READONLY_TASK_BASH_BLOCK_REASON);

	// Equivalent spellings of "emit anyway": explicit boolean values, emit/build-info/trace switches, build/watch/init modes.
	const blocked = [
		"tsc --noEmit false -p tsconfig.json",
		"tsc -p tsconfig.json --noEmit 0",
		"tsc --noEmit=FALSE -p tsconfig.json",
		"tsc --noEmit --outDir dist -p tsconfig.json",
		"tsc --noEmit --outFile bundle.js -p tsconfig.json",
		"tsc --noEmit --declarationDir types -p tsconfig.json",
		"tsc --noEmit --incremental -p tsconfig.json",
		"tsc --noEmit --tsBuildInfoFile .tsbuildinfo -p tsconfig.json",
		"tsc --noEmit --generateTrace trace -p tsconfig.json",
		"tsc --build tsconfig.json",
		"tsc -b tsconfig.json",
		"tsc --watch -p tsconfig.json",
		"tsc --init",
		// Package-script flags that write reports/coverage or load executable config files.
		"pnpm unit --reporter=junit",
		"pnpm test --reporter junit --outputFile=x.xml",
		"pnpm unit --reporters=json",
		"pnpm test --output-file report.txt",
		"pnpm test --outputDirectory out",
		"pnpm test --coverage",
		"pnpm unit --coverage.reporters=json",
		// Biome `--suppress` rewrites files in place (reviewer-verified bypass), and cache flags persist their cache files.
		"pnpm lint --suppress --only=style",
		"pnpm lint --suppress",
		"pnpm test --cache",
		"pnpm unit --cacheDir .cache",
		"pnpm test --config ./vitest.config.ts",
		"pnpm lint --config eslint.config.ts",
		// Reporters still write or execute code unless they are the built-in `verbose`; any config loader but `native` bundles/executes.
		"pnpm unit --reporter=./custom-reporter.js",
		"pnpm unit --reporter verbose --outputFile=x.xml",
		"pnpm unit --configLoader bundle",
		"pnpm unit --configLoader=./loader.js",
		// `pnpm <script>` forwards its arguments to the script (`typecheck` is `tsc --noEmit && tsc -p tsconfig.test.json --noEmit`),
		// so the same tsc emission switches reach `tsc` through the package manager (reviewer-verified emit/tsbuildinfo writes).
		"pnpm typecheck --noEmit false",
		"pnpm typecheck --noEmit=false",
		"pnpm typecheck --noEmit 0",
		"pnpm typecheck --incremental",
		"pnpm typecheck --tsBuildInfoFile .tsbuildinfo",
		"pnpm typecheck --outDir dist",
		"pnpm typecheck --emitDeclarationOnly",
		"pnpm run typecheck --noEmit false --outDir dist",
		"pnpm check --noEmit false",
	];
	for (const command of blocked) expect(guarded(command), `must be blocked: ${command}`).toBe(READONLY_TASK_BASH_BLOCK_REASON);

	// Safe read-only research must keep passing: a bare --noEmit check, plain script runs and npm's read-only queries.
	const allowed = [
		"tsc --noEmit",
		"tsc --noEmit -p tsconfig.json",
		"tsc --noEmit --pretty false src/a.ts",
		"pnpm unit",
		"pnpm test",
		"pnpm lint",
		"pnpm run check:docs",
		"pnpm list --outdated",
		"pnpm lint --only=style",
		"pnpm test --no-cache",
		"pnpm typecheck",
		"pnpm typecheck --noEmit",
		"pnpm typecheck --pretty false",
		"pnpm unit --reporter=verbose",
		"pnpm unit --reporter verbose",
		"pnpm unit --configLoader native",
		"pnpm unit --configLoader=native",
		"pnpm unit --reporter=verbose --configLoader native",
		"git status",
	];
	for (const command of allowed) expect(guarded(command), `must pass: ${command}`).toBeUndefined();
});

it("with bwrap the read-only task command runs in the kernel read-only sandbox and the sandbox command still carries the pnpm env prefix", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-readonly-sandbox-"));
	try {
		// When no usable bwrap exists on this machine (or the container forbids user namespaces), the degraded path is covered by the previous case
		if (!sandboxAvailable(dir)) return;
		const record = { toolName: "bash", input: { command: "python3 -c 'print(1)'" } };
		// python3 is not on the read-only allowlist, so it passing proves the sandbox path was taken
		expect(isReadOnlyCommand("python3 -c 'print(1)'")).toBe(false);
		expect(guardReadOnlyTaskBashCall(record, dir, { isolated: true })).toBeUndefined();
		const rewritten = String(record.input?.command);
		expect(rewritten.startsWith("export pnpm_config_verify_deps_before_run=false\n")).toBe(true);
		expect(rewritten).toContain("--ro-bind");
		expect(rewritten).toContain("python3 -c");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("role-level read-only bash guard falls back to static allowlist when bwrap is unavailable or disabled (never fails open)", () => {
	const prefix = "export pnpm_config_verify_deps_before_run=false\n";
	for (const role of ["reviewer", "explorer", "manager"] as const) {
		const expectedReason = role === "manager" ? MANAGER_ROOT_BASH_BLOCK_REASON : READONLY_ROLE_BASH_BLOCK_REASON;
		for (const mode of [
			{ label: "no-bwrap", opts: { sandboxAvailable: () => false, enableReadonlySandbox: true } },
			{ label: "sandbox-disabled", opts: { sandboxAvailable: () => true, enableReadonlySandbox: false } },
		]) {
			// Mutating shell commands must be hard-blocked and left un-rewritten.
			for (const cmd of [
				"echo bad > src/app.ts",
				"rm -rf src/app.ts",
				"sed -i 's/a/b/' src/app.ts",
				"git commit -m 'sneaky'",
				"tsc --noEmit false --outDir dist",
				"pnpm lint --suppress",
			]) {
				const rec = { toolName: "bash", input: { command: cmd } };
				const res = guardReadOnlyRoleBashCall(rec, "/repo", { role, ...mode.opts });
				expect(res?.block, `${role} (${mode.label}) must block: ${cmd}`).toBe(true);
				expect(res?.reason, `${role} (${mode.label}) reason for: ${cmd}`).toBe(expectedReason);
				expect(rec.input.command, "blocked command must not be rewritten").toBe(cmd);
			}

			// Mutating powershell commands are blocked too (no bwrap on Windows).
			const pwshMutate = { toolName: "powershell", input: { command: "rm -rf src" } };
			expect(guardReadOnlyRoleBashCall(pwshMutate, "/repo", { role, ...mode.opts })?.reason).toBe(expectedReason);

			// Read-only commands pass, and targeting a steward worktree injects pnpm env AFTER allowlist check.
			const worktreeInspect = {
				toolName: "bash",
				input: { command: "git -C /repo/.pi/steward/teams/default/worktrees/t-1 diff" },
			};
			expect(
				guardReadOnlyRoleBashCall(worktreeInspect, "/repo", { role, ...mode.opts }),
				`${role} (${mode.label}) must allow read-only worktree inspection`,
			).toBeUndefined();
			expect(worktreeInspect.input.command).toBe(`${prefix}git -C /repo/.pi/steward/teams/default/worktrees/t-1 diff`);

			const plainRead = { toolName: "bash", input: { command: "pnpm typecheck" } };
			expect(guardReadOnlyRoleBashCall(plainRead, "/repo", { role, ...mode.opts })).toBeUndefined();
			expect(plainRead.input.command).toBe("pnpm typecheck");
		}
	}

	// When bwrap IS available and enabled, reviewer/explorer commands still take the kernel sandbox path.
	const dir = mkdtempSync(join(tmpdir(), "steward-role-sandbox-"));
	try {
		if (!sandboxAvailable(dir)) return;
		const rec = { toolName: "bash", input: { command: "python3 -c 'print(42)'" } };
		expect(guardReadOnlyRoleBashCall(rec, dir, { role: "reviewer", enableReadonlySandbox: true })).toBeUndefined();
		expect(String(rec.input.command)).toContain("--ro-bind");
		expect(String(rec.input.command)).toContain("python3 -c");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("guard block reasons stay project-agnostic (no repo-specific pnpm scripts) and distinguish deliver vs blocker report", () => {
	for (const [label, reason] of [
		["WORKTREE_DEP_INSTALL_BLOCK_REASON", WORKTREE_DEP_INSTALL_BLOCK_REASON],
		["READONLY_ROLE_BASH_BLOCK_REASON", READONLY_ROLE_BASH_BLOCK_REASON],
	] as const) {
		expect(reason, `${label} must not hardcode pi-steward's own pnpm scripts`).not.toMatch(
			/pnpm\s+(?:check|unit|typecheck|lint)\b/i,
		);
	}
	expect(READONLY_ROLE_BASH_BLOCK_REASON).not.toContain("report or deliver");
	expect(READONLY_ROLE_BASH_BLOCK_REASON).toContain("deliver your findings");
	expect(WORKTREE_DEP_INSTALL_BLOCK_REASON).toContain('report({ kind: "blocker"');
});
