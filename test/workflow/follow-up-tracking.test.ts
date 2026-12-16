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
				title: "Audit member profile",
				readOnly: true,
				files: ["src/workflow/profile.ts", "src/workflow/cli.ts"],
				goal: "Audit member profile storage and CLI reset",
			},
			undefined,
			undefined,
			ctx,
		);
		expect(revRes.isError).toBeFalsy();
		const revTaskId = (revRes.details as { taskId: string }).taskId;

		// Reject followUpOf while source is still active!
		const earlyFollow = await createTool.execute(
			"c-early",
			{
				target: "hai",
				followUpOf: revTaskId,
				goal: "Too early",
			},
			undefined,
			undefined,
			ctx,
		);
		expect(earlyFollow.isError).toBe(true);
		expect(contentText(earlyFollow)).toMatch(/still active/i);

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

		const batchRes = await createTool.execute(
			"c-batch-fix",
			{
				tasks: [
					{
						target: "hai",
						title: "Fix storage bug",
						followUpOf: revTaskId,
						findingRef: "#1",
						closeSource: true,
						isolate: true,
						goal: "Fix finding #1: handle corrupt member-profiles.json",
					},
					{
						target: "yan",
						title: "Fix CLI reset error",
						followUpOf: revTaskId,
						findingRef: "#2",
						closeSource: true,
						isolate: true,
						goal: "Fix finding #2: surface friendly CLI reset error",
					},
				],
			},
			undefined,
			undefined,
			ctx,
		);
		expect(batchRes.isError, contentText(batchRes)).toBeFalsy();
		const batchText = contentText(batchRes);
		expect(batchText).toContain(`followUpOf=${revTaskId} #1, source closed`);
		expect(batchText).toContain(`followUpOf=${revTaskId} #2`);

		const batchDetails = batchRes.details as { taskIds: string[] };
		const [fix1Id, fix2Id] = batchDetails.taskIds;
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

		const createTool = createCreateTaskTool(() => rt);
		const ctx = fakeToolCtx(dir);

		// Invalid parameter combos rejected cleanly.
		const badRef = await createTool.execute(
			"g-1",
			{ target: "directw", goal: "No followUpOf", findingRef: "#1" },
			undefined,
			undefined,
			ctx,
		);
		expect(badRef.isError).toBe(true);
		expect(contentText(badRef)).toMatch(/findingRef requires followUpOf/i);

		const badClose = await createTool.execute(
			"g-2",
			{ target: "directw", goal: "No followUpOf", closeSource: true },
			undefined,
			undefined,
			ctx,
		);
		expect(badClose.isError).toBe(true);
		expect(contentText(badClose)).toMatch(/closeSource.*requires followUpOf/i);

		const badBoss = await createTool.execute(
			"g-3",
			{ target: "boss", goal: "Root", followUpOf: "t-any" },
			undefined,
			undefined,
			ctx,
		);
		expect(badBoss.isError).toBe(true);
		expect(contentText(badBoss)).toMatch(/boss root task/i);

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
});
