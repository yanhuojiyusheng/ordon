import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { checkWorktreeToolCall } from "../../src/rack/worktree-guard.ts";
import { createDepartment } from "../../src/team/department.ts";
import { hireMembers, saveTeam } from "../../src/team/team.ts";
import type { Member, Team } from "../../src/team/types.ts";
import { createCreateWfTool } from "../../src/tools/boss/create-wf.ts";
import { createUpdateWfTool } from "../../src/tools/boss/update-wf.ts";
import { findOutOfScopePaths, findWriteScopeOverlaps, formatTaskBrief, formatWriteScopeEntry, matchesScopePattern, matchesWriteScope, mergeTaskBrief, normalizeWriteScopeList, normalizeWriteScopeStrict, parseTaskBrief, scopePatternsOverlap, type WriteScopeEntry } from "../../src/workflow/brief.ts";
import { readWorkflowLedger } from "../../src/workflow/graph-store.ts";
import type { AssignedTaskRecord, RuntimeHost } from "../../src/workflow/runtime-types.ts";
import { OrdonRuntime } from "../../src/workflow/runtime.ts";
import { readTaskHistory } from "../../src/workflow/task-history.ts";
import { collectWriteScopeOverlapWarningsForHost } from "../../src/workflow/tasks/dispatch.ts";
import { formatDeliverWorktreeDiffDetailed, inspectStepChangedFilesForWriteScope } from "../../src/workflow/worktree-show.ts";
import { freshTemplateRepo, trackRuntime, trackTempDir } from "../helpers/fixture.ts";

describe("write-scope", () => {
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
				".gitignore": ".ordon-tmp-owner.json\n",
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
		const rt = new OrdonRuntime({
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
			expect(findOutOfScopePaths(["src/team/approval.ts", "src/team/other.ts", ".pi/ordon/tmp/note.md"], ["src/team/approval.ts"])).toEqual([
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
		it("blocks write/edit outside declared writeScope while allowing matching files, globs, and .pi/ordon/tmp/", () => {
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
				{ toolName: "write", input: { path: ".pi/ordon/tmp/scratch-note.md" } },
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
				// Simulate shell-based out-of-scope edit to `other.ts` alongside in-scope `app.ts`, plus an allowed `.pi/ordon/tmp/` note.
				writeFileSync(join(wtDir, "app.ts"), "export const version = 2;\n", "utf8");
				writeFileSync(join(wtDir, "other.ts"), "export const other = 99;\n", "utf8");
				mkdirSync(join(wtDir, ".pi", "ordon", "tmp"), { recursive: true });
				writeFileSync(join(wtDir, ".pi", "ordon", "tmp", "notes.md"), "scratch\n", "utf8");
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

	it("inspectStepChangedFilesForWriteScope ignores cleanly auto-merged both-sides files during MERGE_HEAD but still attributes manual resolutions and staged edits", () => {
		const dir = freshGitRepo("wt-merge-head-clean-auto");
		const sharedLines = Array.from({ length: 30 }, (_, i) => `export const line${i + 1} = ${i + 1};`).join("\n");
		const withShared = (edits: Record<string, string>) => {
			let text = `${sharedLines}\n`;
			for (const [from, to] of Object.entries(edits)) text = text.replace(from, to);
			return text;
		};
		const sharedBeforeStep = withShared({ "export const line2 = 2;": "export const line2 = 200;" });
		writeFileSync(join(dir, "shared.ts"), `${sharedLines}\n`, "utf8");
		gitIn(dir, "add", "-A");
		gitIn(dir, "commit", "-m", "seed shared.ts");

		// Upstream forks before the branch's earlier commit: it edits a non-adjacent shared.ts line and conflicts on other.ts.
		gitIn(dir, "checkout", "-b", "upstream");
		writeFileSync(join(dir, "shared.ts"), withShared({ "export const line25 = 25;": "export const line25 = 2500;" }), "utf8");
		writeFileSync(join(dir, "other.ts"), "export const other = 'upstream';\n", "utf8");
		gitIn(dir, "add", "-A");
		gitIn(dir, "commit", "-m", "upstream changes");

		// Back on the branch: an earlier commit (at/before this step's baseRef) also edited shared.ts on a non-adjacent line and other.ts conflictingly.
		gitIn(dir, "checkout", "master");
		writeFileSync(join(dir, "shared.ts"), sharedBeforeStep, "utf8");
		writeFileSync(join(dir, "other.ts"), "export const other = 'branch';\n", "utf8");
		gitIn(dir, "add", "-A");
		gitIn(dir, "commit", "-m", "earlier shared edit before step base");
		const stepBase = gitIn(dir, "rev-parse", "HEAD");

		// Sync merge pauses on other.ts while shared.ts auto-merges cleanly across both non-adjacent edits.
		try {
			gitIn(dir, "merge", "--no-commit", "upstream");
		} catch {
			// Expected merge conflict on other.ts.
		}

		const autoMerged = inspectStepChangedFilesForWriteScope(dir, stepBase);
		expect(autoMerged.ok).toBe(true);
		if (autoMerged.ok) {
			expect(autoMerged.files, "conflicting file must be attributed").toContain("other.ts");
			expect(autoMerged.files, "cleanly auto-merged both-sides file from before baseRef must not be blamed").not.toContain("shared.ts");
		}

		// Manually resolving the conflicting file (`git add`) must still be attributed.
		writeFileSync(join(dir, "other.ts"), "export const other = 'resolved';\n", "utf8");
		gitIn(dir, "add", "other.ts");
		const resolved = inspectStepChangedFilesForWriteScope(dir, stepBase);
		expect(resolved.ok).toBe(true);
		if (resolved.ok) {
			expect(resolved.files, "manually resolved conflict must still be attributed").toContain("other.ts");
			expect(resolved.files, "cleanly auto-merged file must stay unblamed after conflict resolution").not.toContain("shared.ts");
		}

		// Manually editing a cleanly auto-merged file and staging it must still be attributed.
		writeFileSync(join(dir, "shared.ts"), sharedBeforeStep, "utf8");
		gitIn(dir, "add", "shared.ts");
		const manualStaged = inspectStepChangedFilesForWriteScope(dir, stepBase);
		expect(manualStaged.ok).toBe(true);
		if (manualStaged.ok) {
			expect(manualStaged.files, "manual staged edit to a cleanly auto-merged file must be attributed").toContain("shared.ts");
		}
	});

	it("inspectStepChangedFilesForWriteScope excludes upstream baseline fast-forwards and completed sync merges while catching worker edits", () => {
		const dir = freshGitRepo("wt-upstream-fastforward-and-sync");
		const oldBase = gitIn(dir, "rev-parse", "HEAD");

		// Simulate upstream `master` advancing with out-of-scope files (`AGENTS.md`, `hermes-plugin/init.py`).
		mkdirSync(join(dir, "hermes-plugin"), { recursive: true });
		writeFileSync(join(dir, "AGENTS.md"), "# Upstream Agents\n", "utf8");
		writeFileSync(join(dir, "hermes-plugin", "init.py"), "x = 1\n", "utf8");
		gitIn(dir, "add", "-A");
		gitIn(dir, "commit", "-m", "upstream master advance");

		// Case 1: Worker ports onto the fast-forwarded upstream `master` commit and edits only `src.ts` (while `baseRef` is still `oldBase`).
		gitIn(dir, "checkout", "-b", "wt-ported");
		writeFileSync(join(dir, "src.ts"), "export const ported = true;\n", "utf8");
		gitIn(dir, "add", "src.ts");
		gitIn(dir, "commit", "-m", "worker port on new master");

		const portedCheck = inspectStepChangedFilesForWriteScope(dir, oldBase, { upstreamBaseBranch: "master" });
		expect(portedCheck).toEqual({ ok: true, files: ["src.ts"] });

		// Case 2: Multi-round branch forked at `oldBase`, made a prior round commit, then synced `master` cleanly and added a Round-2 edit.
		gitIn(dir, "checkout", "-b", "wt-synced", oldBase);
		writeFileSync(join(dir, "round1.ts"), "export const r1 = 1;\n", "utf8");
		gitIn(dir, "add", "round1.ts");
		gitIn(dir, "commit", "-m", "round 1 commit");
		const round2Start = gitIn(dir, "rev-parse", "HEAD");

		gitIn(dir, "merge", "--no-ff", "-m", "sync upstream master", "master");
		writeFileSync(join(dir, "src.ts"), "export const r2 = 2;\n", "utf8");
		gitIn(dir, "add", "src.ts");
		gitIn(dir, "commit", "-m", "round 2 fix");

		const syncedCheck = inspectStepChangedFilesForWriteScope(dir, round2Start, { upstreamBaseBranch: "master" });
		expect(syncedCheck).toEqual({ ok: true, files: ["src.ts"] });

		// Security check: if the worker actually touches `AGENTS.md` on top of the sync, it MUST still be caught!
		writeFileSync(join(dir, "AGENTS.md"), "# Worker Tampered\n", "utf8");
		const tamperedCheck = inspectStepChangedFilesForWriteScope(dir, round2Start, { upstreamBaseBranch: "master" });
		expect(tamperedCheck).toEqual({ ok: true, files: ["AGENTS.md", "src.ts"] });
	});
});

describe("write-scope-overlap", () => {
	const CANDIDATE_CHARS = [
		"/",
		"!",
		"0",
		"5",
		"9",
		"A",
		"Z",
		"a",
		"b",
		"x",
		"z",
		"α",
		"β",
		"γ",
		"ω",
		"Α",
		"Ω",
		"é",
	];

	function hasWitnessPath(a: string, b: string): boolean {
		return CANDIDATE_CHARS.some((ch) => {
			const path = `src/${ch}.ts`;
			return matchesScopePattern(path, a) && matchesScopePattern(path, b);
		});
	}

	describe("scopePatternsOverlap: Unicode and negated character classes", () => {
		it("detects overlap between Unicode range classes", () => {
			expect(scopePatternsOverlap("src/[α-ω].ts", "src/[β-δ].ts")).toBe(true);
			expect(scopePatternsOverlap("src/[β-δ].ts", "src/[α-ω].ts")).toBe(true);
			expect(scopePatternsOverlap("src/[α-ω].ts", "src/[ω].ts")).toBe(true);
			expect(scopePatternsOverlap("src/[α-ω].ts", "src/[Α-Ω].ts")).toBe(false);
			expect(scopePatternsOverlap("src/[α-ω].ts", "src/[a-z].ts")).toBe(false);
		});

		it("does not treat excluded negated-class chars as shared matches", () => {
			expect(scopePatternsOverlap("src/[!a].ts", "src/[a].ts")).toBe(false);
			expect(scopePatternsOverlap("src/[a].ts", "src/[!a].ts")).toBe(false);
			expect(scopePatternsOverlap("src/[^a].ts", "src/[a].ts")).toBe(false);
			expect(scopePatternsOverlap("src/[!a].ts", "src/[b].ts")).toBe(true);
			expect(scopePatternsOverlap("src/[!a].ts", "src/[!b].ts")).toBe(true);
			expect(scopePatternsOverlap("src/[!α-ω].ts", "src/[β].ts")).toBe(false);
			expect(scopePatternsOverlap("src/[!α-ω].ts", "src/[a].ts")).toBe(true);
			expect(scopePatternsOverlap("src/[!α-ω].ts", "src/[Α-Ω].ts")).toBe(true);
			expect(scopePatternsOverlap("src/a.ts", "src/[!a].ts")).toBe(false);
			expect(scopePatternsOverlap("src/b.ts", "src/[!a].ts")).toBe(true);
		});

		it("agrees with matchesScopePattern on concrete witness paths", () => {
			const cases: Array<[string, string, boolean]> = [
				["src/[α-ω].ts", "src/[β-δ].ts", true],
				["src/[α-ω].ts", "src/[Α-Ω].ts", false],
				["src/[!a].ts", "src/[a].ts", false],
				["src/[!a].ts", "src/[b].ts", true],
				["src/[!α-ω].ts", "src/[β-δ].ts", false],
				["src/[!α-ω].ts", "src/[Α-Ω].ts", true],
				["src/?.ts", "src/[!a].ts", true],
				["src/a.ts", "src/[!a].ts", false],
				["src/b.ts", "src/[!a].ts", true],
			];
			for (const [a, b, expected] of cases) {
				expect(hasWitnessPath(a, b), `${a} <-> ${b} witness`).toBe(expected);
				expect(scopePatternsOverlap(a, b), `${a} <-> ${b} overlap`).toBe(expected);
				expect(scopePatternsOverlap(b, a), `${b} <-> ${a} overlap`).toBe(expected);
			}
		});
	});
});

describe("write-scope-overlap-directory", () => {
	function expectBothWays(a: WriteScopeEntry, b: WriteScopeEntry, expected: boolean): void {
		expect(scopePatternsOverlap(a, b), `${JSON.stringify(a)} <-> ${JSON.stringify(b)}`).toBe(expected);
		expect(scopePatternsOverlap(b, a), `${JSON.stringify(b)} <-> ${JSON.stringify(a)}`).toBe(expected);
	}

	describe("scopePatternsOverlap: auto entries with file-like final segments", () => {
		it("treats a bare literal path as both file and directory, matching matchesScopePattern", () => {
			const witness = "docs/release.beta/index.md";
			expect(matchesScopePattern(witness, "docs/release.beta")).toBe(true);
			expect(matchesScopePattern(witness, "docs/**/index.md")).toBe(true);
			expectBothWays("docs/release.beta", "docs/**/index.md", true);
		});

		it("detects dotted directory names such as example.com against globs under them", () => {
			expect(matchesScopePattern("docs/example.com/readme.md", "docs/example.com")).toBe(true);
			expectBothWays("docs/example.com", "docs/example.com/*.md", true);
			expectBothWays("docs/example.com", "docs/**/readme.md", true);
		});

		it("keeps explicit file entries file-only and explicit dir entries directory-wide", () => {
			expectBothWays({ file: "docs/release.beta" }, "docs/**/index.md", false);
			expectBothWays({ dir: "docs/release.beta" }, "docs/**/index.md", true);
			expectBothWays({ file: "docs/release.beta" }, { file: "docs/release.beta/index.md" }, false);
			expectBothWays({ file: "docs/release.beta" }, { file: "docs/release.beta" }, true);
			expectBothWays({ dir: "docs/release.beta" }, "docs/release.beta/index.md", true);
		});

		it("does not report overlaps for file-vs-file or sibling paths", () => {
			expectBothWays("src/team/a.ts", "src/team/b.ts", false);
			expectBothWays("docs/release.beta", "docs/release.other/index.md", false);
			expectBothWays("docs/release.beta", "docs/release.beta2/index.md", false);
			expectBothWays("docs/release.beta/index.md", "docs/release.beta/other.md", false);
			expectBothWays("docs/release.beta", "docs/release.beta/**", true);
			expectBothWays("docs/release.beta", "docs/**/other.md", true);
			expect(scopePatternsOverlap("docs/release.beta", "test/**/*.md")).toBe(false);
		});

		it("findWriteScopeOverlaps reports the auto literal vs glob conflict in both directions", () => {
			const active = [
				{
					taskId: "t-active",
					target: "w1",
					codename: "Ada",
					state: "active",
					writeScope: ["docs/**/index.md"],
				},
			];
			const overlaps = findWriteScopeOverlaps(["docs/release.beta"], active, "w2");
			expect(overlaps).toHaveLength(1);
			expect(overlaps[0]!.severity).toBe("conflict");
			expect(overlaps[0]!.hits[0]!.incomingPattern).toBe("docs/release.beta");
			expect(overlaps[0]!.hits[0]!.otherPath).toBe("docs/**/index.md");

			const reverse = findWriteScopeOverlaps(
				["docs/**/index.md"],
				[{ ...active[0]!, writeScope: ["docs/release.beta"] }],
				"w2",
			);
			expect(reverse).toHaveLength(1);
			expect(reverse[0]!.severity).toBe("conflict");
			expect(reverse[0]!.hits[0]!.incomingPattern).toBe("docs/**/index.md");
			expect(reverse[0]!.hits[0]!.otherPath).toBe("docs/release.beta");
		});

		it("classifies shared directory scopes and directory-vs-touched sibling files as directory_overlap instead of hard conflict", () => {
			const active = [
				{
					taskId: "t-dir",
					target: "w1",
					codename: "Ada",
					state: "active",
					writeScope: ["test/workflow/"],
					touchedFiles: ["test/workflow/foo.test.ts", "test/workflow/bar.test.ts"],
				},
			];
			const dirOnly = findWriteScopeOverlaps(["test/workflow/"], active, "w2");
			expect(dirOnly).toHaveLength(1);
			expect(dirOnly[0]!.severity).toBe("directory_overlap");
			expect(dirOnly[0]!.hits.every((h) => h.relation === "directory_overlap")).toBe(true);

			// Mixing an exact touched file with a shared directory keeps overall severity as hard `conflict`.
			const mixed = findWriteScopeOverlaps(["test/workflow/foo.test.ts", "test/workflow/"], active, "w2");
			expect(mixed).toHaveLength(1);
			expect(mixed[0]!.severity).toBe("conflict");
			expect(mixed[0]!.hits.some((h) => h.relation === "conflict" && h.otherPath === "test/workflow/foo.test.ts")).toBe(
				true,
			);
			expect(mixed[0]!.hits.some((h) => h.relation === "directory_overlap")).toBe(true);
		});

		it("folds directory-only warnings into one compact line per directory in dispatch overlap formatting", () => {
			const makeMember = (name: string, codename: string): Member => ({
				name,
				codename,
				role: "worker",
				department: "",
				hiredAt: "2026-01-01T00:00:00.000Z",
				sessionFile: `/tmp/${name}.jsonl`,
				generation: 1,
			});
			const team: Team = {
				version: 1,
				createdAt: "2026-01-01T00:00:00.000Z",
				root: "/tmp/repo",
				departments: [],
				members: {
					w1: makeMember("w1", "Ada"),
					w2: makeMember("w2", "Lin"),
					w3: makeMember("w3", "Kai"),
				},
			};
			const tasks = new Map<string, AssignedTaskRecord>([
				[
					"t-1",
					{
						taskId: "t-1",
						target: "w1",
						assigner: "boss",
						assignerLabel: "Boss",
						text: "add foo test",
						state: "pending_review",
						reportPath: "/tmp/t-1.md",
						createdAt: 1,
						brief: { writeScope: ["test/workflow/"] },
						deliverableTouchedFiles: ["test/workflow/foo.test.ts", "test/workflow/bar.test.ts"],
					},
				],
				[
					"t-2",
					{
						taskId: "t-2",
						target: "w2",
						assigner: "boss",
						assignerLabel: "Boss",
						text: "add baz test",
						state: "active",
						reportPath: "/tmp/t-2.md",
						createdAt: 2,
						brief: { writeScope: ["test/workflow/"] },
					},
				],
			]);
			const host = {
				team,
				assignedTasks: tasks,
				pending: new Map(),
				isWriteTask: () => true,
				codenameOf: (id: string) => team.members[id]?.codename ?? id,
				worktreeOf: (taskId: string) => (taskId === "t-1" ? { taskId, path: "/tmp/wt-1", branch: "ordon/t-1" } : undefined),
			} as unknown as RuntimeHost;

			const { warnings, parallelNotes } = collectWriteScopeOverlapWarningsForHost(host, "boss", "w3", ["test/workflow/"]);
			expect(parallelNotes).toEqual([]);
			expect(warnings).toHaveLength(1);
			expect(warnings[0]).toContain("shared dir test/workflow/");
			expect(warnings[0]).toContain("+2 sibling files in test/workflow/");
			expect(warnings[0]).not.toContain("foo.test.ts");
			expect(warnings[0]).not.toContain("bar.test.ts");
		});
	});
});

describe("write-scope-structured", () => {
	function fakeToolCtx(cwd: string): ExtensionToolContext {
		return { cwd } as unknown as ExtensionToolContext;
	}

	function freshGitRepo(tag: string): string {
		return freshTemplateRepo(tag, {
			branch: "master",
			files: {
				".gitignore": ".ordon-tmp-owner.json\n",
				".github/workflows/ci.yml": "name: CI\n",
				"runtime-tasks.ts": "export const a = 1;\nexport const b = 2;\n",
				"other.ts": "export const other = 1;\n",
			},
			userEmail: "test@example.com",
			userName: "Test",
			commitMessage: "initial commit",
		});
	}

	function setupRuntime(tag: string) {
		const dir = freshGitRepo(tag);
		const rt = new OrdonRuntime({
			cwd: dir,
			sessionId: `sess-${tag}`,
			deliverToBoss: () => {},
		});
		trackRuntime(rt);
		rt.pool.setMemberTaskReadOnly = async () => {};
		rt.pool.setMemberWriteScope = async () => {};
		return { dir, rt };
	}

	describe("structured writeScope: explicit file/dir disambiguation and validation", () => {
		it("distinguishes explicit { file } from { dir } even for dotted dirs and extensionless files", () => {
			expect(matchesScopePattern(".gitignore", { file: ".gitignore" })).toBe(true);
			expect(matchesScopePattern(".gitignore/nested", { file: ".gitignore" })).toBe(false);
			expect(matchesScopePattern("Makefile", { file: "Makefile" })).toBe(true);
			expect(matchesScopePattern("Makefile/sub", { file: "Makefile" })).toBe(false);

			expect(matchesScopePattern(".github/workflows/ci.yml", { dir: ".github" })).toBe(true);
			expect(matchesScopePattern("conf.d/app.conf", { dir: "conf.d" })).toBe(true);
			expect(matchesScopePattern("conf.d-other/app.conf", { dir: "conf.d" })).toBe(false);

			expect(scopePatternsOverlap({ file: ".gitignore" }, { file: ".gitignore/nested" })).toBe(false);
			expect(scopePatternsOverlap({ file: ".gitignore" }, ".gitignore")).toBe(true);
			expect(scopePatternsOverlap({ dir: ".github" }, ".github/workflows/ci.yml")).toBe(true);
			expect(scopePatternsOverlap({ dir: "conf.d" }, "conf.d/a.yaml")).toBe(true);
			expect(scopePatternsOverlap({ dir: "conf.d" }, "conf.d-extra/a.yaml")).toBe(false);

			const scope: WriteScopeEntry[] = [
				{ file: ".gitignore" },
				{ dir: ".github" },
				{ path: "src/workflow/runtime-tasks.ts", symbols: ["resetMemberProfiles"] },
			];
			expect(matchesWriteScope(".gitignore", scope)).toBe(true);
			expect(matchesWriteScope(".github/workflows/ci.yml", scope)).toBe(true);
			expect(matchesWriteScope("src/workflow/runtime-tasks.ts", scope)).toBe(true);
			expect(findOutOfScopePaths([".gitignore", ".github/workflows/ci.yml", ".gitignore/sub", "src/other.ts"], scope)).toEqual([
				".gitignore/sub",
				"src/other.ts",
			]);
		});

		it("validates structured entries strictly and merges duplicate file symbols cleanly", () => {
			expect(() => normalizeWriteScopeStrict([{}])).toThrow(/exactly one of file, dir, or path/i);
			expect(() => normalizeWriteScopeStrict([{ file: "a.ts", dir: "src" }])).toThrow(/cannot combine file, dir, and path/i);
			expect(() => normalizeWriteScopeStrict([{ dir: ".github", symbols: ["foo"] }])).toThrow(/symbols cannot be combined with dir/i);
			expect(() => normalizeWriteScopeStrict([{ path: "src/*.ts", symbols: ["foo"] }])).toThrow(/symbols cannot be combined with a glob/i);
			expect(() => normalizeWriteScopeStrict([{ file: "src/*.ts" }])).toThrow(/file cannot contain glob/i);
			expect(() => normalizeWriteScopeStrict([{ path: "src/a.ts", symbols: [""] }])).toThrow(/non-empty strings/i);

			const mergedSymbols = normalizeWriteScopeStrict([
				{ path: "src/a.ts", symbols: ["foo"] },
				{ path: "src/a.ts", symbols: ["bar", "foo"] },
			]);
			expect(mergedSymbols).toEqual([{ path: "src/a.ts", symbols: ["foo", "bar"] }]);

			const wholeSubsumesSymbols = normalizeWriteScopeList([
				{ path: "src/a.ts", symbols: ["foo"] },
				"src/a.ts",
			]);
			expect(wholeSubsumesSymbols).toEqual(["src/a.ts"]);
		});

		it("round-trips structured writeScope entries through formatTaskBrief and parseTaskBrief", () => {
			const scope: WriteScopeEntry[] = [
				{ dir: ".github" },
				{ file: ".gitignore" },
				{ path: "src/workflow/runtime-tasks.ts", symbols: ["TaskController.resetMemberProfiles", "reworkTask"] },
			];
			const formatted = formatTaskBrief("Update CI and profile reset", { writeScope: scope });
			expect(formatted).toContain(
				"- writeScope: dir:.github, file:.gitignore, src/workflow/runtime-tasks.ts [symbols: TaskController.resetMemberProfiles, reworkTask]",
			);
			const parsed = parseTaskBrief(formatted);
			expect(parsed.brief.writeScope).toEqual([
				{ dir: ".github" },
				{ file: ".gitignore" },
				{ path: "src/workflow/runtime-tasks.ts", symbols: ["TaskController.resetMemberProfiles", "reworkTask"] },
			]);
		});

		it("enforces structured file/dir/path boundaries in checkWorktreeToolCall", () => {
			const repoDir = trackTempDir(mkdtempSync(join(tmpdir(), "ordon-ws-struct-guard-")));
			const scope: WriteScopeEntry[] = [
				{ file: ".gitignore" },
				{ dir: ".github" },
				{ path: "src/workflow/runtime-tasks.ts", symbols: ["resetMemberProfiles"] },
			];

			expect(
				checkWorktreeToolCall({ toolName: "edit", input: { path: ".gitignore" } }, repoDir, { repoRoot: repoDir, writeScope: scope }),
			).toBeUndefined();
			expect(
				checkWorktreeToolCall({ toolName: "write", input: { path: ".github/workflows/release.yml" } }, repoDir, { repoRoot: repoDir, writeScope: scope }),
			).toBeUndefined();
			expect(
				checkWorktreeToolCall({ toolName: "edit", input: { path: "src/workflow/runtime-tasks.ts" } }, repoDir, { repoRoot: repoDir, writeScope: scope }),
			).toBeUndefined();

			const blockedDotSub = checkWorktreeToolCall({ toolName: "write", input: { path: ".gitignore/sub" } }, repoDir, { repoRoot: repoDir, writeScope: scope });
			expect(blockedDotSub?.block).toBe(true);
			expect(blockedDotSub?.reason).toContain("file:.gitignore");
			expect(blockedDotSub?.reason).toContain("dir:.github");
			expect(blockedDotSub?.reason).toContain(formatWriteScopeEntry(scope[2]!));
		});
	});

	describe("structured writeScope: symbol-aware overlap classification", () => {
		it("classifies disjoint symbols on the same file as disjoint_symbols and colliding/qualified symbols as conflict", () => {
			const active = [
				{
					taskId: "t-1",
					target: "w1",
					codename: "Bai",
					state: "active" as const,
					writeScope: [{ path: "src/workflow/runtime-tasks.ts", symbols: ["TaskController.reworkTask"] }],
				},
				{
					taskId: "t-2",
					target: "w2",
					codename: "Yan",
					state: "active" as const,
					writeScope: [{ path: "src/workflow/runtime-tasks.ts", symbols: ["TaskController.finishTaskLocked"] }],
				},
			];

			const disjoint = findWriteScopeOverlaps(
				[{ path: "src/workflow/runtime-tasks.ts", symbols: ["resetMemberProfiles"] }],
				active,
				"w3",
			);
			expect(disjoint).toHaveLength(2);
			expect(disjoint.every((o) => o.severity === "disjoint_symbols")).toBe(true);
			expect(disjoint[0]!.hits[0]!.relation).toBe("disjoint_symbols");

			const colliding = findWriteScopeOverlaps(
				[{ path: "src/workflow/runtime-tasks.ts", symbols: ["finishTaskLocked"] }],
				active,
				"w3",
			);
			const hitT1 = colliding.find((o) => o.taskId === "t-1");
			const hitT2 = colliding.find((o) => o.taskId === "t-2");
			expect(hitT1?.severity).toBe("disjoint_symbols");
			expect(hitT2?.severity).toBe("conflict");
			expect(hitT2?.hits[0]?.sharedSymbols).toEqual(["finishTaskLocked"]);

			// Whole-file edit vs symbol-scoped edit remains a conflict.
			const wholeFile = findWriteScopeOverlaps(["src/workflow/runtime-tasks.ts"], active, "w3");
			expect(wholeFile.every((o) => o.severity === "conflict")).toBe(true);
		});
	});

	describe("structured writeScope: runtime E2E with Boss tools and deliver gate", () => {
		it("downgrades disjoint symbols to [Same-file parallel (disjoint symbols)] while keeping [Potential write overlap] on symbol collision", async () => {
			const { dir, rt } = setupRuntime("ws-symbols-e2e");
			hireMembers(rt.team, rt.paths, [
				{ name: "w1", codename: "Bai", role: "worker", department: "" },
				{ name: "w2", codename: "Yan", role: "worker", department: "" },
				{ name: "w3", codename: "Hai", role: "worker", department: "" },
			]);
			saveTeam(rt.paths, rt.team);

			let release!: () => void;
			const hold = new Promise<void>((resolve) => {
				release = resolve;
			});
			rt.pool.runTask = async () => {
				await hold;
				return { status: "done", text: "done" };
			};

			const createTool = createCreateWfTool(() => rt);
			const updateTool = createUpdateWfTool(() => rt);
			const ctx = fakeToolCtx(dir);

			try {
				const res1 = await createTool.execute(
					"c1",
					{
						target: "w1",
						goal: "Refactor rework plan",
						writeScope: ["runtime-tasks.ts#TaskController.reworkTask"],
					},
					undefined,
					undefined,
					ctx,
				);
				expect(res1.isError).toBeFalsy();

				// w2 edits a disjoint symbol in the same file -> NO [Potential write overlap], DOES emit [Same-file parallel (disjoint symbols)]!
				const res2 = await createTool.execute(
					"c2",
					{
						target: "w2",
						goal: "Add profile reset",
						writeScope: ["runtime-tasks.ts#resetMemberProfiles"],
					},
					undefined,
					undefined,
					ctx,
				);
				expect(res2.isError).toBeFalsy();
				const text2 = (res2.content[0] as { text: string }).text;
				expect(text2).not.toContain("[Potential write overlap]");
				expect(text2).toContain("[Same-file parallel (disjoint symbols)]");
				expect(text2).toContain("TaskController.reworkTask");
				expect(text2).toContain("resetMemberProfiles");

				// w3 edits a colliding suffix symbol ("reworkTask" matches "TaskController.reworkTask") -> emits [Potential write overlap] naming symbol!
				const res3 = await createTool.execute(
					"c3",
					{
						target: "w3",
						goal: "Fix rework edge case",
						writeScope: ["runtime-tasks.ts#reworkTask"],
					},
					undefined,
					undefined,
					ctx,
				);
				expect(res3.isError).toBeFalsy();
				const text3 = (res3.content[0] as { text: string }).text;
				expect(text3).toContain("[Potential write overlap]");
				expect(text3).toContain("[symbol: reworkTask]");
				expect(text3).toContain("[Same-file parallel (disjoint symbols)]");

				// update_wf on w2 moving to a colliding symbol triggers [Potential write overlap].
				const wf2Id = (res2.details as { wfId: string }).wfId;
				const upd = await updateTool.execute(
					"u1",
					{
						wfId: wf2Id,
						writeScope: ["runtime-tasks.ts#reworkTask"],
					},
					undefined,
					undefined,
					ctx,
				);
				expect(upd.isError).toBeFalsy();
				const updText = (upd.content[0] as { text: string }).text;
				expect(updText).toContain("[Potential write overlap]");
				expect(updText).toContain("[symbol: reworkTask]");

				// readOnly: true with writeScope shorthand is rejected.
				const roErr = await createTool.execute(
					"c-ro",
					{
						target: "w1",
						goal: "Analyze",
						readOnly: true,
						writeScope: ["file:.gitignore"],
					},
					undefined,
					undefined,
					ctx,
				);
				expect(roErr.isError).toBe(true);
				expect((roErr.content[0] as { text: string }).text).toMatch(/read-only.*writeScope/i);
			} finally {
				release();
				await rt.settlePending(5_000);
			}
		});

		it("formats structured file/dir entries cleanly on deliver out-of-scope refusal", async () => {
			const { dir, rt } = setupRuntime("ws-struct-deliver");
			hireMembers(rt.team, rt.paths, [{ name: "w1", codename: "Ada", role: "worker", department: "" }]);
			saveTeam(rt.paths, rt.team);

			const boundDirs = new Map<string, string>();
			rt.pool.setMemberDir = async (member, cwd) => {
				if (cwd) boundDirs.set(member, cwd);
			};
			let release!: () => void;
			const hold = new Promise<void>((resolve) => {
				release = resolve;
			});
			let wtReadyResolve!: () => void;
			const wtReady = new Promise<void>((resolve) => {
				wtReadyResolve = resolve;
			});
			rt.pool.runTask = async (member) => {
				const wtDir = boundDirs.get(member) ?? dir;
				writeFileSync(join(wtDir, ".github", "workflows", "ci.yml"), "name: CI v2\n", "utf8");
				writeFileSync(join(wtDir, "other.ts"), "export const other = 2;\n", "utf8");
				wtReadyResolve();
				await hold;
				return { status: "done", text: "done" };
			};

			try {
				const created = await rt.createTask("w1", "Update CI workflow", "boss", undefined, {
					isolate: true,
					writeScope: [{ dir: ".github" }, { file: ".gitignore" }],
				});
				await wtReady;

				const refused = await rt.handleMemberRpc("w1", {
					kind: "deliver",
					requestId: "req-struct-refuse",
					generation: 1,
					taskId: created.taskId,
					fields: { summary: "Updated CI and other", changes: ".github/workflows/ci.yml, other.ts" },
					body: "Updated CI and other",
				});
				expect(refused.ok).toBe(false);
				expect(refused.text).toContain("dir:.github, file:.gitignore");
				expect(refused.text).toContain("other.ts");
				expect(refused.text).not.toContain("[object Object]");
			} finally {
				release();
				await rt.settlePending(5_000);
			}
		});
	});
});

describe("write-scope-tmp-root-anchor", () => {
	describe("writeScope ordon tmp allowlist is anchored to the repository root", () => {
		it("allows rooted tmp and team tmp paths", () => {
			for (const path of [
				".pi/ordon/tmp/note.md",
				".pi/ordon/tmp/nested/note.md",
				".pi/ordon/teams/fix/tmp/note.md",
				".ordon/tmp/note.md",
				".ordon/teams/fix/tmp/note.md",
			]) {
				expect(matchesWriteScope(path, []), path).toBe(true);
			}
			expect(matchesWriteScope(".pi/ordon/patches/fix.patch", [])).toBe(false);
			expect(matchesWriteScope(".pi/ordon/tmpx/note.md", [])).toBe(false);
		});

		it("rejects nested source-tree look-alike tmp paths unless explicitly in writeScope", () => {
			for (const path of [
				"src/x/.pi/ordon/tmp/note.md",
				"src/x/.pi/ordon/teams/fix/tmp/note.md",
				"pkg/src/.ordon/tmp/note.md",
			]) {
				expect(matchesWriteScope(path, []), path).toBe(false);
				expect(matchesWriteScope(path, ["README.md"]), path).toBe(false);
			}
			expect(matchesWriteScope("src/x/.pi/ordon/tmp/note.md", ["src/**"])).toBe(true);

			expect(
				findOutOfScopePaths(
					[
						"src/ok.ts",
						".pi/ordon/tmp/note.md",
						".pi/ordon/teams/fix/tmp/team-note.md",
						"src/x/.pi/ordon/tmp/fake.md",
					],
					["src/ok.ts"],
				),
			).toEqual(["src/x/.pi/ordon/tmp/fake.md"]);
		});

		it("keeps nested look-alike touched files in overlap detection while filtering rooted tmp files", () => {
			const overlaps = findWriteScopeOverlaps(
				["**/*.md"],
				[
					{
						taskId: "t-other",
						target: "worker-a",
						codename: "A",
						state: "running",
						writeScope: [],
						touchedFiles: [
							".pi/ordon/tmp/note.md",
							".pi/ordon/teams/fix/tmp/team-note.md",
							"src/x/.pi/ordon/tmp/fake.md",
						],
					},
				],
				"worker-b",
			);
			expect(overlaps).toHaveLength(1);
			expect(overlaps[0]!.hits.map((hit) => [hit.source, hit.otherPath])).toEqual([
				["touched", "src/x/.pi/ordon/tmp/fake.md"],
			]);
		});
	});
});
