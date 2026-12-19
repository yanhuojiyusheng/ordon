import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { createDepartment } from "../../src/team/department.ts";
import { hireMembers, saveTeam } from "../../src/team/team.ts";
import { createCreateTaskTool } from "../../src/tools/boss/create-task.ts";
import { createFinishTaskTool } from "../../src/tools/boss/finish-task.ts";
import { createGetTaskTool } from "../../src/tools/boss/get-task.ts";
import {
	extractFollowUpReportExcerpt,
	mergeDismissedFindings,
	normalizeDismissedFindingsStrict,
	normalizeFindingRef,
} from "../../src/workflow/brief.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import {
	appendTaskHistory,
	readTaskHistoryAll,
	type TaskHistoryRecord,
} from "../../src/workflow/task-history.ts";
import { trackRuntime, trackTempDir } from "../helpers/fixture.ts";

function gitIn(dir: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function freshGitRepo(tag: string): string {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), `steward-${tag}-`)));
	gitIn(dir, "init", "-b", "master");
	gitIn(dir, "config", "user.email", "test@example.com");
	gitIn(dir, "config", "user.name", "Test");
	writeFileSync(join(dir, ".gitignore"), ".steward-tmp-owner.json\n", "utf8");
	mkdirSync(join(dir, "src", "workflow"), { recursive: true });
	writeFileSync(join(dir, "src", "workflow", "profile.ts"), "export const ok = true;\n", "utf8");
	writeFileSync(join(dir, "src", "workflow", "cli.ts"), "export const cli = true;\n", "utf8");
	gitIn(dir, "add", ".");
	gitIn(dir, "commit", "-m", "init repo");
	return dir;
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
	rt.pool.setMemberTaskReadOnly = async () => {};
	rt.pool.setMemberWriteScope = async () => {};
	return { dir, rt };
}

function fakeToolCtx(cwd: string): ExtensionToolContext {
	return { cwd } as unknown as ExtensionToolContext;
}

function contentText(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.map((c) => c.text ?? "").join("\n");
}

describe("followUpOf helpers and dismissed findings normalization", () => {
	it("extracts bounded Summary/Problem/Verification/Risks excerpts while stripping header and Plan", () => {
		const doc = [
			"# Deliverable: t-rev-1 (v1)",
			"",
			"- Task: t-rev-1 (Review profile)",
			"- Version: v1",
			"",
			"## Plan",
			"",
			"- [x] Step 1",
			"",
			"## Summary",
			"",
			"Found 3 issues in profile storage and CLI reset.",
			"",
			"## Problem",
			"",
			"#1 Corrupt JSON crashes readStore. #2 CLI reset swallows error.",
			"",
			"## Verification",
			"",
			"Repro: echo '{bad' > member-profiles.json && pnpm vitest run test/profile.test.ts",
		].join("\n");

		const excerpt = extractFollowUpReportExcerpt(doc, 1_200);
		expect(excerpt).toContain("Summary: Found 3 issues");
		expect(excerpt).toContain("Problem: #1 Corrupt JSON");
		expect(excerpt).toContain("Verification: Repro:");
		expect(excerpt).not.toContain("## Plan");
		expect(excerpt).not.toContain("Step 1");
		expect(excerpt).not.toContain("# Deliverable:");

		const shortExcerpt = extractFollowUpReportExcerpt(doc, 60);
		expect(shortExcerpt.length).toBeLessThanOrEqual(60);
		expect(shortExcerpt.endsWith("…")).toBe(true);
	});

	it("validates, deduplicates, and merges dismissedFindings cleanly", () => {
		expect(normalizeFindingRef("  #1  auth ")).toBe("#1 auth");
		expect(() => normalizeDismissedFindingsStrict("bad")).toThrow(/array/i);
		expect(() => normalizeDismissedFindingsStrict([{ ref: "", reason: "why" }])).toThrow(/ref/i);
		expect(() => normalizeDismissedFindingsStrict([{ ref: "#1", reason: "   " }])).toThrow(/reason/i);

		const list = normalizeDismissedFindingsStrict([
			{ ref: "#3", reason: "Intentional fallback" },
			{ ref: "#3", reason: "Duplicate ignored" },
		]);
		expect(list).toHaveLength(1);
		expect(list![0]!.reason).toBe("Intentional fallback");

		const merged = mergeDismissedFindings(list, [
			{ ref: "#3", reason: "Updated reason" },
			{ ref: "#4", reason: "Out of scope" },
		]);
		expect(merged).toHaveLength(2);
		expect(merged!.find((d) => d.ref === "#3")?.reason).toBe("Updated reason");
		expect(merged!.find((d) => d.ref === "#4")?.reason).toBe("Out of scope");
	});

	it("keeps a newly merged finding when the bounded list is already full", () => {
		const existing = Array.from({ length: 32 }, (_, index) => ({
			ref: `#${index + 1}`,
			reason: `old finding ${index + 1}`,
			at: index + 1,
		}));
		const merged = mergeDismissedFindings(existing, [{ ref: "#33", reason: "new finding", at: 33 }]);
		expect(merged).toHaveLength(32);
		expect(merged!.map((entry) => entry.ref)).toContain("#33");
		expect(merged!.map((entry) => entry.ref)).not.toContain("#1");
		expect(merged!.at(-1)?.ref).toBe("#33");

		const overwritten = mergeDismissedFindings(existing, [{ ref: "#16", reason: "updated finding", at: 16 }]);
		expect(overwritten).toHaveLength(32);
		expect(overwritten!.find((entry) => entry.ref === "#16")?.reason).toBe("updated finding");

		const shuffled = existing.map((entry, index) => (index === 0 ? { ...entry, at: 100 } : entry));
		const evictedByAt = mergeDismissedFindings(shuffled, [{ ref: "#33", reason: "new finding", at: 200 }]);
		expect(evictedByAt!.map((entry) => entry.ref)).not.toContain("#2");

		const oversizedIncoming = Array.from({ length: 40 }, (_, index) => ({
			ref: `#in-${index + 1}`,
			reason: `incoming ${index + 1}`,
			at: index + 1,
		}));
		const bounded = mergeDismissedFindings(existing, oversizedIncoming);
		expect(bounded).toHaveLength(32);
		expect(bounded!.map((entry) => entry.ref)).not.toContain("#in-1");
		expect(bounded!.map((entry) => entry.ref)).toContain("#in-40");
	});
});

describe("followUpOf read-only review to batch fix conversion and tracking tree E2E", () => {
	it("inherits report, files, and findings excerpt in batch followUpOf with closeSource, tracks open/merged/dismissed findings", async () => {
		const { dir, rt } = setupRuntime("followup-batch-e2e");
		hireMembers(rt.team, rt.paths, [
			{ name: "hai", codename: "Hai", role: "worker", department: "" },
			{ name: "yan", codename: "Yan", role: "worker", department: "" },
		]);
		saveTeam(rt.paths, rt.team);

		const boundDirs = new Map<string, string>();
		rt.pool.setMemberDir = async (member, cwd) => {
			if (cwd) boundDirs.set(member, cwd);
		};

		let releaseTurn!: () => void;
		let turnStarted!: Promise<void>;
		const armHeldTurn = (onRun?: (member: string, wtDir: string) => void) => {
			let markStarted!: () => void;
			turnStarted = new Promise<void>((resolve) => {
				markStarted = resolve;
			});
			const hold = new Promise<void>((resolve) => {
				releaseTurn = resolve;
			});
			rt.pool.runTask = async (member) => {
				onRun?.(member, boundDirs.get(member) ?? dir);
				markStarted();
				await hold;
				return { status: "done", text: "done" };
			};
		};

		const createTool = createCreateTaskTool(() => rt);
		const finishTool = createFinishTaskTool(() => rt);
		const getTool = createGetTaskTool(() => rt);
		const ctx = fakeToolCtx(dir);

		// 1) Dispatch readOnly review task to hai.
		armHeldTurn();
		const revRes = await createTool.execute(
			"c-rev",
			{
				target: "hai",
				readOnly: true,
				files: ["src/workflow/profile.ts", "src/workflow/cli.ts"],
				goal: "Audit member profile storage and CLI reset",
				options: { title: "Audit member profile" },
			},
			undefined,
			undefined,
			ctx,
		);
		expect(revRes.isError).toBeFalsy();
		const revTaskId = (revRes.details as { taskId: string }).taskId;

		// Reject followUpOf while source is still active!
		await expect(
			rt.createTask("hai", "Too early", undefined, undefined, { followUpOf: revTaskId }),
		).rejects.toThrow(/still active/i);

		// hai delivers structured review findings (#1, #2, #3).
		await turnStarted;
		const delRev = await rt.handleMemberRpc("hai", {
			kind: "deliver",
			requestId: "del-rev-1",
			generation: 1,
			taskId: revTaskId,
			fields: {
				summary: "Found 3 issues: #1 corrupt storage, #2 CLI reset crash, #3 legacy fallback",
				problem: "#1 parseStore throws unhandled on invalid JSON; #2 CLI swallows error; #3 legacy fallback uses flat path",
				verification: "Repro: corrupt member-profiles.json and run /steward profile reset",
			},
			body: "full body",
			expectedVersion: 1,
		});
		expect(delRev.ok, delRev.text).toBe(true);
		releaseTurn();
		await rt.settlePending(5_000);

		// 2) Boss converts review into 2 isolated fix tasks in one batch with closeSource: true!
		let startedFixes = 0;
		let markBothFixesStarted!: () => void;
		const bothFixesStarted = new Promise<void>((resolve) => {
			markBothFixesStarted = resolve;
		});
		const holdFixes = new Promise<void>((resolve) => {
			releaseTurn = resolve;
		});
		rt.pool.runTask = async (member) => {
			const wtDir = boundDirs.get(member) ?? dir;
			if (member === "hai") {
				writeFileSync(join(wtDir, "src", "workflow", "profile.ts"), "export const ok = true;\nexport const fixed1 = 1;\n", "utf8");
			} else if (member === "yan") {
				writeFileSync(join(wtDir, "src", "workflow", "cli.ts"), "export const cli = true;\nexport const fixed2 = 2;\n", "utf8");
			}
			startedFixes += 1;
			if (startedFixes >= 2) markBothFixesStarted();
			await holdFixes;
			return { status: "done", text: "done" };
		};

		const fix1Res = await rt.createTask("hai", "Fix finding #1: handle corrupt member-profiles.json", undefined, undefined, {
			title: "Fix storage bug",
			followUpOf: revTaskId,
			findingRef: "#1",
			isolate: true,
			acceptance: { review: "optional" },
		});
		const fix2Res = await rt.createTask("yan", "Fix finding #2: surface friendly CLI reset error", undefined, undefined, {
			title: "Fix CLI reset error",
			followUpOf: revTaskId,
			findingRef: "#2",
			closeSource: true,
			isolate: true,
			acceptance: { review: "optional" },
		});
		expect(fix2Res.sourceClosed).toBe(true);
		const fix1Id = fix1Res.taskId;
		const fix2Id = fix2Res.taskId;
		expect(fix1Id).toBeTruthy();
		expect(fix2Id).toBeTruthy();

		// Source readOnly review task was automatically closed!
		expect(rt.assignedTasks.get(revTaskId)).toBeUndefined();

		// Both fix tasks inherited report pointer, relevant files, and bounded findings/repro context!
		const fix1Rec = rt.assignedTasks.get(fix1Id!)!;
		const fix2Rec = rt.assignedTasks.get(fix2Id!)!;
		expect(fix1Rec.followUpOf).toBe(revTaskId);
		expect(fix1Rec.findingRef).toBe("#1");
		expect(fix1Rec.brief?.files?.some((f) => f.includes(`${revTaskId}.v1.md`))).toBe(true);
		expect(fix1Rec.brief?.files).toContain("src/workflow/profile.ts");
		expect(fix1Rec.brief?.files).toContain("src/workflow/cli.ts");
		expect(fix1Rec.text).toContain(`[Follow-up of ${revTaskId} (#1)]`);
		expect(fix1Rec.text).toContain("Repro: corrupt member-profiles.json");
		expect(fix2Rec.followUpOf).toBe(revTaskId);
		expect(fix2Rec.findingRef).toBe("#2");
		expect(fix2Rec.text).toContain(`[Follow-up of ${revTaskId} (#2)]`);

		// Both fix tasks deliver; fix1 gets merged+done, fix2 stays pending_review.
		await bothFixesStarted;
		const del1 = await rt.handleMemberRpc("hai", {
			kind: "deliver",
			requestId: "del-fix-1",
			generation: 1,
			taskId: fix1Id!,
			fields: { summary: "Fixed #1" },
			body: "## Summary\n\nFixed #1",
			expectedVersion: 1,
		});
		expect(del1.ok, del1.text).toBe(true);
		const del2 = await rt.handleMemberRpc("yan", {
			kind: "deliver",
			requestId: "del-fix-2",
			generation: 1,
			taskId: fix2Id!,
			fields: { summary: "Fixed #2" },
			body: "## Summary\n\nFixed #2",
			expectedVersion: 1,
		});
		expect(del2.ok, del2.text).toBe(true);
		releaseTurn();
		await rt.settlePending(5_000);

		const fin1 = await finishTool.execute(
			"f-fix-1",
			{ taskId: fix1Id!, outcome: "done", merge: true },
			undefined,
			undefined,
			ctx,
		);
		expect(fin1.isError, contentText(fin1)).toBeFalsy();

		// 3) Record dismissed finding #3 onto the already-closed review task (with M13 secret redaction)!
		const dismissRes = await finishTool.execute(
			"f-dismiss",
			{
				taskId: revTaskId,
				dismissedFindings: [
					{ ref: "#3", reason: "Intentional fallback for legacy path (token ghp_1234567890abcdef1234567890abcdef1234)" },
				],
			},
			undefined,
			undefined,
			ctx,
		);
		expect(dismissRes.isError, contentText(dismissRes)).toBeFalsy();
		expect(contentText(dismissRes)).toContain("Recorded 1 dismissed finding(s)");

		// 4) get_task on closed review task renders full [FOLLOW-UP TRACKING] tree!
		const revDetail = await getTool.execute("g-rev", { taskId: revTaskId }, undefined, undefined, ctx);
		expect(revDetail.isError, contentText(revDetail)).toBeFalsy();
		const revText = contentText(revDetail);
		expect(revText).toContain("Status: closed (done)");
		expect(revText).toContain("[FOLLOW-UP TRACKING]");
		expect(revText).toContain(`#1 -> ${fix1Id} (Hai) (Fix storage bug) · done · verified ✓ · merged`);
		expect(revText).toContain(`#2 -> ${fix2Id} (Yan) (Fix CLI reset error) · pending_review`);
		expect(revText).toContain("#3 -> dismissed — Intentional fallback for legacy path");
		expect(revText).not.toContain("ghp_1234567890abcdef1234567890abcdef1234");

		// 5) get_task on fix2 shows bidirectional linkage!
		const fix2Detail = await getTool.execute("g-fix2", { taskId: fix2Id! }, undefined, undefined, ctx);
		expect(fix2Detail.isError).toBeFalsy();
		expect(contentText(fix2Detail)).toContain(`Follow-up of: ${revTaskId} (#2)`);
	});

	it("enforces followUpOf parameter guards, keeps unmerged worktree source open, and enforces manager scope", async () => {
		const { dir, rt } = setupRuntime("followup-guards");
		hireMembers(rt.team, rt.paths, [
			{ name: "lead", codename: "Lead", role: "manager", department: "" },
			{ name: "subw", codename: "SubW", role: "worker", department: "" },
			{ name: "directw", codename: "DirectW", role: "worker", department: "" },
		]);
		createDepartment(rt.team, rt.paths, { name: "eng", manager: "lead" });
		rt.team.members.subw!.department = "eng";
		saveTeam(rt.paths, rt.team);

		// Invalid parameter combos rejected cleanly.
		await expect(
			rt.createTask("directw", "No followUpOf", undefined, undefined, { findingRef: "#1" }),
		).rejects.toThrow(/findingRef requires followUpOf/i);

		await expect(
			rt.createTask("directw", "No followUpOf", undefined, undefined, { closeSource: true }),
		).rejects.toThrow(/closeSource: true requires followUpOf/i);

		await expect(
			rt.createTask("boss", "Root", undefined, undefined, { followUpOf: "t-any" }),
		).rejects.toThrow(/boss root task/i);

		// Isolated write source task with unmerged worktree is NOT auto-closed by closeSource: true.
		const boundDirs = new Map<string, string>();
		rt.pool.setMemberDir = async (member, cwd) => {
			if (cwd) boundDirs.set(member, cwd);
		};
		let releaseTurn!: () => void;
		let markWtStarted!: () => void;
		const wtStarted = new Promise<void>((resolve) => {
			markWtStarted = resolve;
		});
		const hold = new Promise<void>((resolve) => {
			releaseTurn = resolve;
		});
		rt.pool.runTask = async (member) => {
			const wtDir = boundDirs.get(member) ?? dir;
			if (member === "directw") {
				writeFileSync(join(wtDir, "src", "workflow", "profile.ts"), "export const ok = false;\n", "utf8");
			}
			markWtStarted();
			await hold;
			return { status: "done", text: "done" };
		};
		const wtSrc = await rt.createTask("directw", "Isolated change", "boss", undefined, { isolate: true });
		await wtStarted;
		const delWt = await rt.handleMemberRpc("directw", {
			kind: "deliver",
			requestId: "del-wt-src",
			generation: 1,
			taskId: wtSrc.taskId,
			fields: { summary: "Changed profile.ts" },
			body: "## Summary\n\nChanged profile.ts",
			expectedVersion: 1,
		});
		expect(delWt.ok, delWt.text).toBe(true);
		releaseTurn();
		await rt.settlePending(5_000);

		// Follow-up with closeSource: true must leave the unmerged isolated worktree task open!
		rt.pool.runTask = async () => ({ status: "done", text: "done" });
		const followWt = await rt.createTask("directw", "Follow up", "boss", undefined, {
			followUpOf: wtSrc.taskId,
			closeSource: true,
			readOnly: true,
		});
		expect(followWt.sourceClosed).toBeUndefined();
		expect(rt.assignedTasks.get(wtSrc.taskId)?.state).toBe("pending_review");

		// Manager outside scope cannot followUpOf Boss's directw task!
		const mgrDenied = await rt.handleMemberRpc("lead", {
			kind: "delegate",
			requestId: "mgr-fu-denied",
			generation: 1,
			target: "subw",
			task: "Steal boss review",
			goal: "Steal boss review",
			followUpOf: wtSrc.taskId,
		});
		expect(mgrDenied.ok).toBe(false);
		expect(mgrDenied.text).toMatch(/outside your management scope/i);
	});

	it("keeps history assignerDepartment separate from target department for followUpOf and dismissed findings", async () => {
		const { rt } = setupRuntime("history-ownership");
		hireMembers(rt.team, rt.paths, [
			{ name: "lead", codename: "Lead", role: "manager", department: "" },
			{ name: "sublead", codename: "SubLead", role: "worker", department: "" },
			{ name: "subw", codename: "SubW", role: "worker", department: "" },
			{ name: "subw2", codename: "SubW2", role: "worker", department: "" },
		]);
		createDepartment(rt.team, rt.paths, { name: "eng", manager: "lead" });
		createDepartment(rt.team, rt.paths, { name: "sub", manager: "sublead", parent: "eng" });
		rt.team.members.subw!.department = "sub";
		rt.team.members.subw2!.department = "sub";
		// Vacant sub-department: lead is its acting superior, so target department "sub" would authorize lead.
		rt.team.departments.find((d) => d.name === "sub")!.manager = "";
		saveTeam(rt.paths, rt.team);

		const base: TaskHistoryRecord = {
			version: 1,
			taskId: "t-hist-base",
			assigner: "boss",
			assignerLabel: "Boss",
			target: "subw",
			targetLabel: "SubW",
			department: "sub",
			text: "History task",
			outcome: "done",
			createdAt: 1000,
			finishedAt: 2000,
			durationMs: 1000,
			closedBy: "boss",
			closedByLabel: "Boss",
		};
		appendTaskHistory(rt.paths, {
			...base,
			taskId: "t-hist-legacy-boss",
			assigner: "boss",
			assignerLabel: "Boss",
			department: "sub",
		});
		appendTaskHistory(rt.paths, {
			...base,
			taskId: "t-hist-saved-eng",
			assigner: "departed",
			assignerLabel: "Departed",
			assignerDepartment: "eng",
			department: "sub",
		});
		appendTaskHistory(rt.paths, {
			...base,
			taskId: "t-hist-other-assigner-dept",
			assigner: "boss",
			assignerLabel: "Boss",
			assignerDepartment: "quality",
			department: "sub",
		});
		appendTaskHistory(rt.paths, {
			...base,
			taskId: "t-hist-legacy-lead",
			assigner: "lead",
			assignerLabel: "Lead",
			department: "sub",
		});
		appendTaskHistory(rt.paths, {
			...base,
			taskId: "t-hist-saved-vacant",
			assigner: "boss",
			assignerLabel: "Boss",
			assignerDepartment: "sub",
			department: "eng",
		});

		const rows = new Map(readTaskHistoryAll(rt.paths).map((h) => [h.taskId, h]));
		expect(rows.get("t-hist-saved-eng")?.department).toBe("sub");
		expect(rows.get("t-hist-saved-eng")?.assignerDepartment).toBe("eng");
		expect(rows.get("t-hist-legacy-boss")?.department).toBe("sub");
		expect(rows.get("t-hist-legacy-boss")?.assignerDepartment).toBeUndefined();

		rt.pool.runTask = async () => ({ status: "done", text: "done" });
		const delegateFollowUp = (requestId: string, followUpOf: string) =>
			rt.handleMemberRpc("lead", {
				kind: "delegate",
				requestId,
				generation: 1,
				target: "subw",
				task: "Historical follow-up",
				goal: "Historical follow-up",
				followUpOf,
			});

		// Legacy history without assignerDepartment must not authorize via the target department.
		const legacyDenied = await delegateFollowUp("hist-fu-legacy", "t-hist-legacy-boss");
		expect(legacyDenied.ok).toBe(false);
		expect(legacyDenied.text).toMatch(/outside your management scope/i);
		// Explicit assignerDepartment outside lead scope is still denied even though target department is "sub".
		const otherDenied = await delegateFollowUp("hist-fu-other", "t-hist-other-assigner-dept");
		expect(otherDenied.ok).toBe(false);
		expect(otherDenied.text).toMatch(/outside your management scope/i);

		// Saved assignerDepartment drives same-department scope, while legacy assigner match keeps compatibility.
		const savedAllowed = await delegateFollowUp("hist-fu-saved", "t-hist-saved-eng");
		expect(savedAllowed.ok, savedAllowed.text).toBe(true);
		await rt.settlePending(5_000);
		const legacyLeadAllowed = await delegateFollowUp("hist-fu-legacy-lead", "t-hist-legacy-lead");
		expect(legacyLeadAllowed.ok, legacyLeadAllowed.text).toBe(true);
		await rt.settlePending(5_000);

		const delegateDependency = (requestId: string, taskId: string) =>
			rt.handleMemberRpc("lead", {
				kind: "delegate",
				requestId,
				generation: 1,
				target: "subw2",
				task: "Historical dependency",
				goal: "Historical dependency",
				dependsOn: [{ taskId, condition: "accepted" }],
			});
		const depLegacyDenied = await delegateDependency("hist-dep-legacy", "t-hist-legacy-boss");
		expect(depLegacyDenied.ok).toBe(false);
		expect(depLegacyDenied.text).toMatch(/outside your management scope/i);
		const depOtherDenied = await delegateDependency("hist-dep-other", "t-hist-other-assigner-dept");
		expect(depOtherDenied.ok).toBe(false);
		expect(depOtherDenied.text).toMatch(/outside your management scope/i);
		const depSavedAllowed = await delegateDependency("hist-dep-saved", "t-hist-saved-eng");
		expect(depSavedAllowed.ok, depSavedAllowed.text).toBe(true);
		await rt.settlePending(5_000);

		const dismiss = (taskId: string) =>
			rt.finishTask("lead", taskId, {
				dismissedFindings: [{ ref: "#1", reason: "Noted in history" }],
			});

		// Legacy target department "sub" must not grant lead acting-superior authority for boss's task.
		const legacyDismiss = await dismiss("t-hist-legacy-boss");
		expect(legacyDismiss.ok).toBe(false);
		// Legacy assigner match still works for the original manager.
		const leadDismiss = await dismiss("t-hist-legacy-lead");
		expect(leadDismiss.ok, leadDismiss.message).toBe(true);
		// Saved assignerDepartment "sub" (vacant, led by acting superior lead) grants authorization;
		// target department "eng" is not conflated with it.
		const savedDismiss = await dismiss("t-hist-saved-vacant");
		expect(savedDismiss.ok, savedDismiss.message).toBe(true);
		const updated = new Map(readTaskHistoryAll(rt.paths).map((h) => [h.taskId, h]));
		expect(updated.get("t-hist-saved-vacant")?.department).toBe("eng");
		expect(updated.get("t-hist-saved-vacant")?.assignerDepartment).toBe("sub");
		expect(updated.get("t-hist-saved-vacant")?.dismissedFindings?.length).toBe(1);
	});
});
