import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { checkWorktreeToolCall } from "../../src/rack/worktree-guard.ts";
import { createDepartment } from "../../src/team/department.ts";
import { hireMembers, saveTeam } from "../../src/team/team.ts";
import { createCreateWfTool } from "../../src/tools/boss/create-wf.ts";
import { createUpdateWfTool } from "../../src/tools/boss/update-wf.ts";
import {
	findOutOfScopePaths,
	formatTaskBrief,
	matchesScopePattern,
	matchesWriteScope,
	mergeTaskBrief,
	parseTaskBrief,
	scopePatternsOverlap,
	type WriteScopeEntry,
} from "../../src/workflow/brief.ts";
import { readWorkflowLedger } from "../../src/workflow/graph-store.ts";
import { readTaskHistory } from "../../src/workflow/task-history.ts";
import { formatDeliverWorktreeDiffDetailed, inspectStepChangedFilesForWriteScope } from "../../src/workflow/worktree-show.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { freshTemplateRepo, trackRuntime, } from "../helpers/fixture.ts";

function fakeToolCtx(cwd: string): ExtensionToolContext {
	return { cwd } as unknown as ExtensionToolContext;
}

function gitIn(dir: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function freshGitRepo(tag: string): string {
	return freshTemplateRepo(tag, {
		branch: "master",
		files: {
			".gitignore": ".steward-tmp-owner.json\n",
			"app.ts": "export const version = 1;\n",
			"other.ts": "export const other = 1;\n",
		},
		userEmail: "test@example.com",
		userName: "Test",
		commitMessage: "initial commit",
	});
}

function setupRuntime(tag: string) {
	const dir = freshGitRepo(tag);
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: `sess-${tag}`,
		idleCoalesceMs: 0,
		deliverToBoss: () => true,
	});
	trackRuntime(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};
	return { dir, rt };
}

function contentText(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.map((c) => c.text ?? "").join("\n");
}

describe("writeScope glob engine and brief contract", () => {
	it("matches exact files, directory prefixes, and glob wildcards accurately", () => {
		expect(matchesScopePattern("src/team/approval.ts", "src/team/approval.ts")).toBe(true);
		expect(matchesScopePattern("./src/team/approval.ts", "src/team/approval.ts:42-80")).toBe(true);
		expect(matchesScopePattern("src/team/approval.ts", "src/team/")).toBe(true);
		expect(matchesScopePattern("src/team/nested/sub.ts", "src/team")).toBe(true);
		expect(matchesScopePattern("src/team2/approval.ts", "src/team/")).toBe(false);

		expect(matchesScopePattern("test/team/approval-edge.test.ts", "test/team/approval*.test.ts")).toBe(true);
		expect(matchesScopePattern("test/team/approval.test.ts", "test/team/approval*.test.ts")).toBe(true);
		expect(matchesScopePattern("test/team/nested/approval.test.ts", "test/team/approval*.test.ts")).toBe(false);
		expect(matchesScopePattern("test/team/nested/approval.test.ts", "test/team/**/approval*.test.ts")).toBe(true);
		expect(matchesScopePattern("test/team/a1.test.ts", "test/team/a[0-9].test.ts")).toBe(true);
		expect(matchesScopePattern("test/team/ax.test.ts", "test/team/a[0-9].test.ts")).toBe(false);
		expect(matchesScopePattern("test/team/ax.test.ts", "test/team/a[!0-9].test.ts")).toBe(true);
		expect(matchesScopePattern("src/a/b.ts", "src/?/?.ts")).toBe(true);
		expect(matchesScopePattern("src/ab/b.ts", "src/?/?.ts")).toBe(false);

		expect(matchesWriteScope("src/team/approval.ts", ["src/team/approval.ts", "test/team/approval*.test.ts"])).toBe(true);
		expect(matchesWriteScope("src/team/other.ts", ["src/team/approval.ts", "test/team/approval*.test.ts"])).toBe(false);
		expect(findOutOfScopePaths(["src/team/approval.ts", "src/team/other.ts", ".pi/steward/tmp/note.md"], ["src/team/approval.ts"])).toEqual([
			"src/team/other.ts",
		]);
	});

	it("treats actual file paths literally so backslashes and :line/#L suffixes cannot bypass writeScope", () => {
		expect(matchesWriteScope("src/a\\b.ts", ["src/a/*"])).toBe(false);
		expect(matchesWriteScope("src/foo.ts:12", ["src/foo.ts"])).toBe(false);
		expect(matchesWriteScope("src/foo.ts#L10", ["src/foo.ts"])).toBe(false);
		expect(findOutOfScopePaths(["src/a\\b.ts", "src/foo.ts:12", "src/foo.ts#L10", "./src/foo.ts"], ["src/foo.ts"])).toEqual([
			"src/a\\b.ts",
			"src/foo.ts:12",
			"src/foo.ts#L10",
		]);
		// Declared patterns still normalize Windows separators and :line/#L suffixes.
		expect(matchesWriteScope("src/a/b.ts", ["src\\a\\b.ts"])).toBe(true);
		expect(matchesScopePattern("src/team/approval.ts", "src/team/approval.ts:42-80")).toBe(true);
		expect(matchesScopePattern("src/team/approval.ts", "src/team/approval.ts#L42")).toBe(true);
	});

	it("computes glob-vs-glob and path-vs-glob overlaps without false positives", () => {
		expect(scopePatternsOverlap("src/team/approval.ts", "src/team/approval.ts")).toBe(true);
		expect(scopePatternsOverlap("src/team/approval.ts", "src/team/*.ts")).toBe(true);
		// Bare strings are auto entries: matchesScopePattern treats them as both an exact file and a directory prefix,
		// so a file-like name still overlaps globs that can match a descendant path (e.g. `src/team/approval.ts/x.md`).
		expect(scopePatternsOverlap("src/team/approval.ts", "**/*.md")).toBe(true);
		expect(scopePatternsOverlap("src/team/a.ts", "src/team/b.ts")).toBe(false);
		expect(scopePatternsOverlap("test/team/approval*.test.ts", "test/team/*-edge.test.ts")).toBe(true);
		expect(scopePatternsOverlap("test/team/approval*.test.ts", "test/team/*.md")).toBe(false);
		expect(scopePatternsOverlap("src/team/", "src/team/approval.ts")).toBe(true);
		expect(scopePatternsOverlap("src/team/", "src/team/**/sub/*.ts")).toBe(true);
		expect(scopePatternsOverlap("src/team/", "src/team2/approval.ts")).toBe(false);
		expect(scopePatternsOverlap("src/workflow/*.ts", "test/workflow/*.ts")).toBe(false);
		expect(scopePatternsOverlap("**/*.test.ts", "test/team/approval*.test.ts")).toBe(true);
	});

	it("warns on hidden/dotted directory scopes and auto entries while keeping explicit files file-only", () => {
		const expectBothWays = (a: WriteScopeEntry, b: WriteScopeEntry, expected: boolean): void => {
			expect(scopePatternsOverlap(a, b), `${a} <-> ${b}`).toBe(expected);
			expect(scopePatternsOverlap(b, a), `${b} <-> ${a}`).toBe(expected);
		};

		// Hidden and dotted directory scopes overlap both scoped and broad globs, including explicit trailing slashes.
		expectBothWays(".github", ".github/*.yml", true);
		expectBothWays(".github", ".github/**/*.yml", true);
		expectBothWays(".github", "**/*.yml", true);
		expectBothWays(".github/", ".github/workflows/ci.yml", true);
		expectBothWays(".github/", ".github/**/*.yml", true);
		expectBothWays("docs/v1.2", "docs/v1.2/*.ts", true);
		expectBothWays("docs/v1.2", "docs/v1.2/**/foo.ts", true);
		expectBothWays("docs/v1.2", "**/*.ts", true);
		expectBothWays("docs/v1.2/", "docs/v1.2/guide.md", true);
		expectBothWays("docs/v1.2/", "docs/v1.2/**/*.md", true);

		// Bare strings are auto entries (file-or-directory semantics in matchesScopePattern), so even file-like names
		// contribute a `/**` variant and overlap broad globs that can match a descendant path.
		expectBothWays("src/team/approval.ts", "**/*.md", true);
		expectBothWays("src/team/approval.ts", "test/**", false);
		expectBothWays("src/team/approval.ts", "**/*.test.ts", true);
		expectBothWays(".env.local", "**/*.md", true);

		// Explicit `{ file }` entries keep file-only semantics and must not gain a directory prefix.
		expectBothWays({ file: "src/team/approval.ts" }, "**/*.md", false);
		expectBothWays({ file: ".env.local" }, "**/*.md", false);
	});

	it("round-trips writeScope through formatTaskBrief, parseTaskBrief, and mergeTaskBrief", () => {
		const formatted = formatTaskBrief("Fix approval race", {
			files: ["src/team/approval.ts:10-40"],
			writeScope: ["src/team/approval.ts", "test/team/approval*.test.ts"],
			verify: "pnpm unit test/team/approval.test.ts",
		});
		expect(formatted).toContain("- files: src/team/approval.ts:10-40");
		expect(formatted).toContain("- writeScope: src/team/approval.ts, test/team/approval*.test.ts");

		const parsed = parseTaskBrief(formatted);
		expect(parsed.goal).toBe("Fix approval race");
		expect(parsed.brief.files).toEqual(["src/team/approval.ts:10-40"]);
		expect(parsed.brief.writeScope).toEqual(["src/team/approval.ts", "test/team/approval*.test.ts"]);

		const expanded = mergeTaskBrief(formatted, { writeScope: ["src/team/approval.ts", "src/team/team.ts"] });
		expect(expanded.writeScope).toEqual(["src/team/approval.ts", "src/team/team.ts"]);
		expect(expanded.files).toEqual(["src/team/approval.ts:10-40"]);

		const cleared = mergeTaskBrief(expanded.text, { writeScope: [] }, expanded.brief);
		expect(cleared.writeScope).toEqual([]);
		expect(cleared.text).not.toContain("- writeScope:");
	});
});

describe("writeScope rack tool guard (A2)", () => {
	it("blocks write/edit outside declared writeScope while allowing matching files, globs, and .pi/steward/tmp/", () => {
		const repoDir = freshGitRepo("ws-guard");
		const scope = ["src/team/approval.ts", "test/team/approval*.test.ts"];

		const okExact = checkWorktreeToolCall(
			{ toolName: "edit", input: { path: "src/team/approval.ts" } },
			repoDir,
			{ repoRoot: repoDir, writeScope: scope },
		);
		expect(okExact).toBeUndefined();

		const okGlob = checkWorktreeToolCall(
			{ toolName: "write", input: { path: "test/team/approval-recovery.test.ts" } },
			repoDir,
			{ repoRoot: repoDir, writeScope: scope },
		);
		expect(okGlob).toBeUndefined();

		const okTmp = checkWorktreeToolCall(
			{ toolName: "write", input: { path: ".pi/steward/tmp/scratch-note.md" } },
			repoDir,
			{ repoRoot: repoDir, writeScope: scope },
		);
		expect(okTmp).toBeUndefined();

		const blocked = checkWorktreeToolCall(
			{ toolName: "edit", input: { path: "src/workflow/runtime.ts" } },
			repoDir,
			{ repoRoot: repoDir, writeScope: scope },
		);
		expect(blocked?.block).toBe(true);
		expect(blocked?.reason).toContain("src/workflow/runtime.ts");
		expect(blocked?.reason).toContain('report({ kind: "blocker"');
		expect(blocked?.reason).toContain("update_wf");
		expect(blocked?.reason, "writeScope hint must not reference removed tools").not.toMatch(/\b(?:create_task|finish_task|update_task)\b/);
	});
});

describe("writeScope runtime enforcement, overlap detection, and deliver gate", () => {
	it("rejects readOnly: true combined with writeScope on create_task and update_task", async () => {
		const { rt } = setupRuntime("ws-readonly-reject");
		hireMembers(rt.team, rt.paths, [{ name: "w1", codename: "Ada", role: "worker", department: "" }]);
		saveTeam(rt.paths, rt.team);
		rt.pool.runTask = async () => ({ status: "done", text: "ok" });

		await expect(
			rt.createTask("w1", "Analyze only", "boss", undefined, { readOnly: true, writeScope: ["app.ts"] }),
		).rejects.toThrow(/readOnly.*writeScope/i);

		const roTask = await rt.createTask("w1", "Analyze only", "boss", undefined, { readOnly: true });
		await rt.settlePending(5_000);

		const upd = await rt.updateTask("boss", roTask.taskId, { writeScope: ["app.ts"] });
		expect(upd.ok).toBe(false);
		expect(upd.message).toMatch(/readOnly/i);
	});

	it("warns on unmerged pending_review worktrees via deliverableTouchedFiles, clears once merged, and masks cross-department subordinates", async () => {
		const { dir, rt } = setupRuntime("ws-overlap-repo");
		hireMembers(rt.team, rt.paths, [
			{ name: "w1", codename: "Aria", role: "worker", department: "" },
			{ name: "w2", codename: "Bram", role: "worker", department: "" },
			{ name: "lead", codename: "Lead", role: "manager", department: "" },
			{ name: "subw", codename: "SecretSub", role: "worker", department: "" },
		]);
		createDepartment(rt.team, rt.paths, { name: "eng", manager: "lead" });
		rt.team.members.subw!.department = "eng";
		saveTeam(rt.paths, rt.team);

		const boundDirs = new Map<string, string>();
		rt.pool.setMemberDir = async (member, cwd) => {
			if (cwd) boundDirs.set(member, cwd);
		};
		let releaseSubw!: () => void;
		const subwHold = new Promise<void>((resolve) => {
			releaseSubw = resolve;
		});
		rt.pool.runTask = async (member) => {
			if (member === "w1") {
				const wtDir = boundDirs.get(member) ?? dir;
				// Even without an explicit writeScope on w1, delivering captures `other.ts` into deliverableTouchedFiles.
				writeFileSync(join(wtDir, "other.ts"), "export const other = 2;\n", "utf8");
				return { status: "done", text: "done" };
			}
			if (member === "subw") {
				await subwHold;
				return { status: "done", text: "done" };
			}
			return { status: "done", text: "done" };
		};

		try {
			// 1) w1 finishes isolated worktree and delivers -> pending_review with unmerged worktree touching `other.ts`.
			const t1 = await rt.createTask("w1", "Edit other.ts", "boss", undefined, { isolate: true });
			await rt.settlePending(5_000);
			const del1 = await rt.handleMemberRpc("w1", {
				kind: "deliver",
				requestId: "req-del-1",
				generation: 1,
				taskId: t1.taskId,
				fields: { summary: "Updated other.ts", changes: "other.ts" },
				body: "## Summary\n\nUpdated other.ts",
				expectedVersion: 1,
			});
			expect(del1.ok).toBe(true);
			expect(rt.assignedTasks.get(t1.taskId)?.deliverableTouchedFiles).toContain("other.ts");

			// 2) Boss dispatches w2 with writeScope ["other.ts"] -> warns about unmerged pending_review worktree t1!
			const createTool = createCreateWfTool(() => rt);
			const resOverlap = await createTool.execute(
				"c-1",
				{ target: "w2", goal: "Touch other.ts too", writeScope: ["other.ts"] },
				undefined,
				undefined,
				fakeToolCtx(dir),
			);
			expect(resOverlap.isError).toBeFalsy();
			expect(contentText(resOverlap)).toContain("[Potential write overlap]");
			expect(contentText(resOverlap)).toContain(t1.taskId);
			expect(contentText(resOverlap)).toContain("pending_review, unmerged worktree");
			expect(contentText(resOverlap)).toContain("other.ts");
			await rt.settlePending(5_000);

			// Clean up w2 wf and merge t1 -> unmerged worktree disappears.
			const w2WfId = (resOverlap.details as { wfId?: string }).wfId!;
			await rt.finishWf("boss", { wfId: w2WfId, outcome: "cancelled" });
			const merged = await rt.finishTask("boss", t1.taskId, { outcome: "done", merge: true });
			expect(merged.ok).toBe(true);

			// 3) After merge, dispatching w2 on `other.ts` has zero overlap warnings.
			const afterMerge = await rt.createTask("w2", "Clean follow-up on other.ts", "boss", undefined, {
				writeScope: ["other.ts"],
				isolate: true,
			});
			expect(afterMerge.warnings ?? []).toEqual([]);
			await rt.settlePending(5_000);
			await rt.finishTask("boss", afterMerge.taskId, { outcome: "cancelled" });

			// 4) Cross-department masking: lead dispatches subw (inside sitting-manager dept "eng") on `app.ts`.
			const engTask = await rt.createTask("subw", "Modify app.ts inside eng", "lead", undefined, {
				writeScope: ["app.ts"],
				isolate: true,
			});
			expect(engTask.warnings ?? []).toEqual([]);

			// Boss dispatches direct worker w2 on `app.ts` -> warns with `dept "eng"`, NEVER leaking `SecretSub`/`subw`!
			const crossDept = await rt.createTask("w2", "Also edit app.ts", "boss", undefined, {
				writeScope: ["app.ts"],
				isolate: true,
			});
			expect(crossDept.warnings?.length).toBe(1);
			expect(crossDept.warnings?.[0]).toContain('dept "eng"');
			expect(crossDept.warnings?.[0]).not.toContain("SecretSub");
			expect(crossDept.warnings?.[0]).not.toContain("subw");
			await rt.settlePending(5_000);
		} finally {
			releaseSubw();
			await rt.settlePending(5_000);
		}
	});

	it("refuses deliver fail-closed on out-of-scope worktree edits, then allows live update_task expansion and successful deliver", async () => {
		const { dir, rt } = setupRuntime("ws-deliver-gate");
		hireMembers(rt.team, rt.paths, [{ name: "w1", codename: "Ada", role: "worker", department: "" }]);
		saveTeam(rt.paths, rt.team);

		const boundDirs = new Map<string, string>();
		const pushedScopes: Array<{ member: string; scope: readonly WriteScopeEntry[] | undefined }> = [];
		rt.pool.setMemberDir = async (member, cwd) => {
			if (cwd) boundDirs.set(member, cwd);
		};
		rt.pool.setMemberWriteScope = async (member, writeScope) => {
			pushedScopes.push({ member, scope: writeScope ? [...writeScope] : undefined });
		};

		let releaseRun!: () => void;
		const runHold = new Promise<void>((resolve) => {
			releaseRun = resolve;
		});
		let wtPathReady!: () => void;
		const wtReady = new Promise<void>((resolve) => {
			wtPathReady = resolve;
		});

		rt.pool.runTask = async (member) => {
			const wtDir = boundDirs.get(member) ?? dir;
			// Simulate shell-based out-of-scope edit to `other.ts` alongside in-scope `app.ts`, plus an allowed `.pi/steward/tmp/` note.
			writeFileSync(join(wtDir, "app.ts"), "export const version = 2;\n", "utf8");
			writeFileSync(join(wtDir, "other.ts"), "export const other = 99;\n", "utf8");
			mkdirSync(join(wtDir, ".pi", "steward", "tmp"), { recursive: true });
			writeFileSync(join(wtDir, ".pi", "steward", "tmp", "notes.md"), "scratch\n", "utf8");
			wtPathReady();
			await runHold;
			return { status: "done", text: "done" };
		};

		try {
			const wfRes = await rt.createWf("boss", {
				target: "w1",
				goal: "Update only app.ts",
				writeScope: ["app.ts"],
			});
			expect(wfRes.ok, wfRes.message).toBe(true);
			const wfId = wfRes.wfId!;
			const stepTaskId = readWorkflowLedger(rt.paths).workflows[wfId]!.nodes.step!.taskId!;
			await wtReady;

			// Pool received initial writeScope on task launch.
			expect(pushedScopes.some((p) => p.member === "w1" && p.scope?.join(",") === "app.ts")).toBe(true);

			// Attempt deliver while `other.ts` is modified outside `writeScope: ["app.ts"]` -> refused fail-closed!
			const refused = await rt.handleMemberRpc("w1", {
				kind: "deliver",
				requestId: "req-out-of-scope",
				generation: 1,
				taskId: stepTaskId,
				fields: { summary: "Updated app and other", changes: "app.ts, other.ts" },
				body: "## Summary\n\nUpdated app and other",
				expectedVersion: 1,
			});
			expect(refused.ok).toBe(false);
			expect(refused.text).toContain("other.ts");
			expect(refused.text).toContain("writeScope");
			// Ledger must remain active and unversioned (fail-closed).
			expect(rt.assignedTasks.get(stepTaskId)?.state).toBe("active");
			expect(rt.assignedTasks.get(stepTaskId)?.deliverableVersion).toBeUndefined();

			// Boss expands writeScope live via update_wf tool -> pushes updated scope to rack immediately!
			const updateTool = createUpdateWfTool(() => rt);
			const updRes = await updateTool.execute(
				"u-1",
				{ wfId, writeScope: ["app.ts", "other.ts"] },
				undefined,
				undefined,
				fakeToolCtx(dir),
			);
			expect(updRes.isError).toBeFalsy();
			expect(pushedScopes.at(-1)).toEqual({ member: "w1", scope: ["app.ts", "other.ts"] });

			// Now deliver succeeds cleanly, workflow advances to awaiting_settlement, and step history records v1!
			const accepted = await rt.handleMemberRpc("w1", {
				kind: "deliver",
				requestId: "req-in-scope",
				generation: 1,
				taskId: stepTaskId,
				fields: { summary: "Updated app and other after scope expansion", changes: "app.ts, other.ts" },
				body: "## Summary\n\nUpdated app and other after scope expansion",
				expectedVersion: 1,
			});
			expect(accepted.ok, accepted.text).toBe(true);
			expect(readWorkflowLedger(rt.paths).workflows[wfId]?.status).toBe("awaiting_settlement");
			releaseRun();
			await rt.settlePending(5_000);
			const hist = readTaskHistory(rt.paths).find((h) => h.taskId === stepTaskId);
			expect(hist?.deliverableVersion).toBe(1);
			expect(hist?.touchedFiles?.sort()).toEqual(["app.ts", "other.ts"]);
		} finally {
			releaseRun();
			await rt.settlePending(5_000);
		}
	});

	it("forwards writeScope through manager RPC create_wf (batch) and update_wf with overlap warnings", async () => {
		const { rt } = setupRuntime("ws-manager-rpc");
		hireMembers(rt.team, rt.paths, [
			{ name: "lead", codename: "Lead", role: "manager", department: "" },
			{ name: "w1", codename: "Ada", role: "worker", department: "" },
			{ name: "w2", codename: "Ben", role: "worker", department: "" },
		]);
		createDepartment(rt.team, rt.paths, { name: "eng", manager: "lead" });
		rt.team.members.w1!.department = "eng";
		rt.team.members.w2!.department = "eng";
		saveTeam(rt.paths, rt.team);

		let releaseWorkers!: () => void;
		const hold = new Promise<void>((resolve) => {
			releaseWorkers = resolve;
		});
		rt.pool.runTask = async (member) => {
			if (member === "w1" || member === "w2") {
				await hold;
			}
			return { status: "done", text: "ok" };
		};

		try {
			const batchReply = await rt.handleMemberRpc("lead", {
				kind: "create_wf",
				requestId: "req-batch-ws",
				generation: 1,
				nodes: {
					a: {
						target: "w1",
						goal: "Edit approval logic",
						writeScope: ["src/team/approval.ts", "test/team/approval*.test.ts"],
					},
					b: {
						target: "w2",
						goal: "Edit approval edge tests",
						writeScope: ["test/team/approval-edge.test.ts"],
					},
				},
			});
			expect(batchReply.ok, batchReply.text).toBe(true);
			expect(batchReply.text).toContain("Potential write overlap");
			expect(batchReply.text).toContain("test/team/approval-edge.test.ts <-> test/team/approval*.test.ts");

			const wfIds = (batchReply.details as { wfIds?: string[] }).wfIds ?? [];
			expect(wfIds.length).toBe(2);
			const w2WfId = wfIds[1]!;

			// Manager expands w2's writeScope via update_wf RPC to overlap w1's `src/team/approval.ts` -> returns overlap warning!
			const updReply = await rt.handleMemberRpc("lead", {
				kind: "update_wf",
				requestId: "req-upd-ws",
				generation: 1,
				wfId: w2WfId,
				writeScope: ["src/team/approval.ts"],
			});
			expect(updReply.ok, updReply.text).toBe(true);
			expect(updReply.text).toContain("[Potential write overlap]");
			expect(updReply.text).toContain("src/team/approval.ts");
		} finally {
			releaseWorkers();
			await rt.settlePending(5_000);
		}
	});
});

it.runIf(process.platform !== "win32")("worktree-show touchedFiles keeps literal backslashes in real POSIX filenames", () => {
	const dir = freshGitRepo("wt-literal-backslash");
	const baseCommit = gitIn(dir, "rev-parse", "HEAD");
	gitIn(dir, "branch", "base", baseCommit);
	mkdirSync(join(dir, "src"), { recursive: true });
	writeFileSync(join(dir, "src", "a\\b.ts"), "export const v = 1;\n", "utf8");
	gitIn(dir, "add", "-A");
	gitIn(dir, "commit", "-m", "add backslash file");
	writeFileSync(join(dir, "src", "c\\d.ts"), "export const v = 2;\n", "utf8");

	const diff = formatDeliverWorktreeDiffDetailed({
		taskId: "t-wt-literal",
		root: dir,
		branch: "master",
		base: "base",
		baseCommit,
		path: dir,
		owner: "tester",
		createdAt: Date.now(),
	});
	expect(diff?.touchedFiles).toEqual(expect.arrayContaining(["src/a\\b.ts", "src/c\\d.ts"]));
	expect(diff?.touchedFiles).not.toContain("src/a/b.ts");
	expect(diff?.touchedFiles).not.toContain("src/c/d.ts");
});

it("inspectStepChangedFilesForWriteScope catches staged out-of-scope edits and prior baseRef..HEAD commits during MERGE_HEAD and fails closed on git errors", () => {
	const dir = freshGitRepo("wt-merge-head-ws");
	writeFileSync(join(dir, "upstream-only.ts"), "export const u = 1;\n", "utf8");
	writeFileSync(join(dir, "conflict.ts"), "export const c = 1;\n", "utf8");
	writeFileSync(join(dir, "sneaky-staged.ts"), "export const s = 1;\n", "utf8");
	writeFileSync(join(dir, "sneaky-committed.ts"), "export const p = 1;\n", "utf8");
	gitIn(dir, "add", "-A");
	gitIn(dir, "commit", "-m", "seed files");
	const startCommit = gitIn(dir, "rev-parse", "HEAD");

	// Create upstream branch modifying `upstream-only.ts` cleanly and `conflict.ts` conflictingly.
	gitIn(dir, "checkout", "-b", "upstream");
	writeFileSync(join(dir, "upstream-only.ts"), "export const u = 2;\n", "utf8");
	writeFileSync(join(dir, "conflict.ts"), "export const c = 'upstream';\n", "utf8");
	gitIn(dir, "add", "-A");
	gitIn(dir, "commit", "-m", "upstream changes");

	// Back on worktree branch: commit an out-of-scope edit to `sneaky-committed.ts` plus conflicting edit to `conflict.ts`.
	gitIn(dir, "checkout", "master");
	writeFileSync(join(dir, "sneaky-committed.ts"), "export const p = 99;\n", "utf8");
	writeFileSync(join(dir, "conflict.ts"), "export const c = 'branch';\n", "utf8");
	gitIn(dir, "add", "-A");
	gitIn(dir, "commit", "-m", "branch step commit");

	// Start a sync merge that pauses on conflict (`MERGE_HEAD` active; `upstream-only.ts` cleanly auto-merged in index).
	try {
		gitIn(dir, "merge", "--no-commit", "upstream");
	} catch {
		// Expected merge conflict on conflict.ts.
	}

	// Member edits out-of-scope `sneaky-staged.ts` and runs `git add` during MERGE_HEAD!
	writeFileSync(join(dir, "sneaky-staged.ts"), "export const s = 999;\n", "utf8");
	gitIn(dir, "add", "sneaky-staged.ts");

	const checked = inspectStepChangedFilesForWriteScope(dir, startCommit);
	expect(checked.ok).toBe(true);
	if (checked.ok) {
		expect(checked.files).toContain("conflict.ts");
		expect(checked.files, "staged out-of-scope edit during MERGE_HEAD must be caught").toContain("sneaky-staged.ts");
		expect(checked.files, "pre-sync baseRef..HEAD commit must be caught during MERGE_HEAD").toContain("sneaky-committed.ts");
		expect(checked.files, "cleanly auto-merged upstream-only file must not be blamed").not.toContain("upstream-only.ts");
	}

	// Invalid baseRef / broken git probe must fail closed (`ok: false`), never return `{ ok: true, files: [] }`.
	const broken = inspectStepChangedFilesForWriteScope(dir, "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef");
	expect(broken.ok, "invalid baseRef must fail closed instead of returning empty changed files").toBe(false);
});
