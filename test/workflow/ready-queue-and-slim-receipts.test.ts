import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { MEMBER_TASK_LEDGER_UNREADABLE_PREFIX, readMemberTasksFromDisk } from "../../src/rack/member-tasks.ts";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { createGetWfTool } from "../../src/tools/boss/get-wf.ts";
import { createMemberGetWfTool } from "../../src/tools/member/get-wf.ts";
import {
	appendCapacityFooter,
	buildCapacityFooter,
	FooterDeltaTracker,
	formatReadyQueue,
	READY_FOOTER_MAX_ROWS,
	stripCapacityFooter,
	TAIL_LONG_TASK_MS,
	type CapacityTaskView,
} from "../../src/workflow/capacity.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { readTaskLedger } from "../../src/workflow/task-store.ts";
import { fastWorktreeConflictMarker } from "../../src/workflow/worktree.ts";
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
	writeFileSync(join(dir, "app.ts"), "export const v = 1;\n", "utf8");
	gitIn(dir, "add", ".gitignore", "app.ts");
	gitIn(dir, "commit", "-m", "init");
	return dir;
}

function resolveWorktreeGitDir(wtPath: string): string {
	const content = readFileSync(join(wtPath, ".git"), "utf8");
	const raw = /^gitdir:\s*(.+)$/im.exec(content)?.[1]?.trim();
	if (!raw) throw new Error(`missing gitdir in ${wtPath}/.git`);
	return isAbsolute(raw) ? raw : resolve(wtPath, raw);
}

it("[READY] renderer: separates BLOCKED vs ACCEPT deterministically, caps outbound rows at 8, redacts secrets, and round-trips stripCapacityFooter", () => {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), "steward-ready-unit-")));
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "bai", codename: "Bai", role: "worker", department: "" },
		{ name: "yan", codename: "Yan", role: "worker", department: "" },
		{ name: "mu", codename: "Mu", role: "worker", department: "" },
		{ name: "rev", codename: "Rev", role: "reviewer", department: "" },
	]);
	saveTeam(paths, team);

	const now = 5_000_000;
	const tasks: CapacityTaskView[] = [
		// ACCEPT with diff stat + verification (and a secret token that must be redacted!)
		{
			taskId: "t-021",
			target: "bai",
			assigner: "boss",
			state: "pending_review",
			title: "approval recovery",
			reportedDone: true,
			deliverableVersion: 1,
			hasWorktree: true,
			deliverableDiffStat: { files: 2, added: 44, deleted: 7 },
			deliverableVerifySummary: "17 tests passed with ghp_1234567890abcdef1234567890abcdef1234",
			createdAt: now - 10_000,
		},
		// ACCEPT reviewer with fallback snippet skipping markdown heading
		{
			taskId: "t-022",
			target: "rev",
			assigner: "boss",
			state: "pending_review",
			title: "audit board check",
			reportedDone: true,
			deliverableVersion: 2,
			lastReportText: "### Summary\nAccepted: all edge cases covered.\n### Risks\nNone",
			createdAt: now - 20_000,
		},
		// BLOCKED #0 (highest priority): pending_review WITH git conflict must land in BLOCKED, NOT ACCEPT!
		{
			taskId: "t-023",
			target: "mu",
			assigner: "boss",
			state: "pending_review",
			title: "conflicting edits",
			reportedDone: true,
			deliverableVersion: 1,
			hasWorktree: true,
			worktreeConflict: "MERGE_HEAD",
			createdAt: now - 5_000,
		},
		// BLOCKED #1: failed pending_review turn (must land in BLOCKED, NOT ACCEPT, and must NOT trigger Trigger A merge alert!)
		{
			taskId: "t-024",
			target: "yan",
			assigner: "boss",
			state: "pending_review",
			title: "failed build run",
			reportedDone: false,
			metricStatus: "failed",
			lastReportText: "Failed: no settle (idle 900s)",
			reworkCount: 1,
			createdAt: now - TAIL_LONG_TASK_MS - 60_000,
		},
		// BLOCKED #2: active task with unresolved blocker report
		{
			taskId: "t-025",
			target: "yan",
			assigner: "boss",
			state: "active",
			title: "schema decision",
			lastBlockerText: "Need confirmation on API key ghp_1234567890abcdef1234567890abcdef1234",
			createdAt: now - 3_000,
		},
		// BLOCKED #3: active task whose member is stuck/stalled
		{
			taskId: "t-026",
			target: "mu",
			assigner: "boss",
			state: "active",
			title: "long migration",
			stalledNote: "no tokens for 10m",
			createdAt: now - 4_000,
		},
	];

	const footer = buildCapacityFooter({ owner: "boss", team, tasks, now });
	// Line 1 is always `[Capacity]` so Pi Follow-up preview stays readable
	const trimmed = footer.replace(/^\n+/, "");
	expect(trimmed.startsWith("[Capacity] ")).toBe(true);
	expect(footer).toContain("\n[READY]\nBLOCKED (4)\n");
	expect(footer).toContain("\nACCEPT (2)\n");
	// Priority order inside BLOCKED: conflict -> failed -> blocker -> stalled
	const idxConflict = footer.indexOf("t-023  mu  conflicting edits  git conflict (MERGE_HEAD)");
	const idxFailed = footer.indexOf("t-024  yan  failed build run  Failed: no settle (idle 900s)");
	const idxBlocker = footer.indexOf("t-025  yan  schema decision  blocker:");
	const idxStalled = footer.indexOf("t-026  mu  long migration  stalled: no tokens for 10m");
	expect(idxConflict).toBeGreaterThan(-1);
	expect(idxFailed).toBeGreaterThan(idxConflict);
	expect(idxBlocker).toBeGreaterThan(idxFailed);
	expect(idxStalled).toBeGreaterThan(idxBlocker);

	// ACCEPT rows in outbound footer: oldest first (`t-022` before `t-021`), showing diff stat, [review], and redacted verification
	// (without echoing raw `lastReportText` that already appears right above in the receipt body)
	expect(footer).toContain("t-022  rev  audit board check  v2  [review]");
	expect(footer).not.toContain("Accepted: all edge cases covered.");
	expect(footer).toContain("t-021  bai  approval recovery  v1  wt:+44/-7  17 tests passed");
	expect(footer).not.toContain("ghp_1234567890abcdef1234567890abcdef1234");
	// Standalone `formatReadyQueue` (`get_task({ section: "ready" })`) includes the fallback summary snippet since no receipt body is above it
	const standaloneReady = formatReadyQueue({ owner: "boss", team, tasks, now });
	expect(standaloneReady).toContain("t-022  rev  audit board check  v2  [review]  Accepted: all edge cases covered.");
	// Conflicted/failed tasks must appear ONLY in BLOCKED (once each)
	expect((footer.match(/t-023/g) ?? []).length).toBeLessThanOrEqual(2); // at most once in awaiting_acceptance + once in BLOCKED
	const readyOnly = footer.slice(footer.indexOf("[READY]"));
	expect((readyOnly.match(/t-023/g) ?? []).length).toBe(1);
	expect((readyOnly.match(/t-024/g) ?? []).length).toBe(1);
	// Failed pending_review (`t-024`) must NOT fire Trigger A ("merge & settle now")
	expect(footer).not.toContain("[Tail-alert] t-024 awaits your acceptance");

	// Round-trip stripCapacityFooter & appendCapacityFooter idempotency (with body and standalone)
	const withBody = appendCapacityFooter("Body line 1\nBody line 2", { owner: "boss", team, tasks, now });
	expect(stripCapacityFooter(withBody)).toBe("Body line 1\nBody line 2");
	expect(appendCapacityFooter(withBody, { owner: "boss", team, tasks, now })).toBe(withBody);
	const standalone = appendCapacityFooter("", { owner: "boss", team, tasks, now });
	expect(standalone.startsWith("[Capacity] ")).toBe(true);
	expect(stripCapacityFooter(standalone)).toBe("");

	// Calm period (only normal active task, no blocker/accept) emits zero `[READY]` block
	const calmFooter = buildCapacityFooter({
		owner: "boss",
		team,
		tasks: [{ taskId: "t-calm", target: "bai", assigner: "boss", state: "active", createdAt: now - 1_000 }],
		now,
	});
	expect(calmFooter).toContain("[Capacity]");
	expect(calmFooter).not.toContain("[READY]");

	// Outbound row cap (READY_FOOTER_MAX_ROWS = 8) vs uncapped formatReadyQueue
	const manyTasks: CapacityTaskView[] = [
		{
			taskId: "t-blk-1",
			target: "mu",
			assigner: "boss",
			state: "active",
			title: "urgent blocker",
			lastBlockerText: "blocked on db",
			createdAt: now - 100,
		},
		...Array.from({ length: 10 }, (_, idx) => ({
			taskId: `t-acc-${idx + 1}`,
			target: "bai",
			assigner: "boss",
			state: "pending_review" as const,
			title: `item ${idx + 1}`,
			reportedDone: true,
			deliverableVersion: 1,
			createdAt: now - (20 - idx) * 1_000,
		})),
	];
	const legacyToolNames = /\b(?:get_task|finish_task|create_task|update_task|rework_task|dispatch_task)\b/;
	const cappedFooter = buildCapacityFooter({ owner: "boss", team, tasks: manyTasks, now });
	expect(cappedFooter).toContain("t-blk-1");
	expect(cappedFooter).toContain(`… +${11 - READY_FOOTER_MAX_ROWS} more (call get_wf({ section: "ready" }))`);
	expect(cappedFooter).not.toMatch(legacyToolNames);
	expect(cappedFooter).not.toContain("t-acc-10");

	// Omitted waiting-dependency rows point to get_wf too.
	const waitingTasks: CapacityTaskView[] = Array.from({ length: READY_FOOTER_MAX_ROWS + 1 }, (_, idx) => ({
		taskId: `t-wait-${idx + 1}`,
		target: "bai",
		assigner: "boss",
		state: "active",
		waitingDependency: true,
		dependsOn: [{ taskId: "t-upstream", condition: "merged" }],
		createdAt: now - (20 - idx) * 1_000,
	}));
	const waitingFooter = buildCapacityFooter({ owner: "boss", team, tasks: waitingTasks, now });
	expect(waitingFooter).toContain('… +1 more (call get_wf({ section: "ready" }))');
	expect(waitingFooter).not.toMatch(legacyToolNames);

	// Capped [READY Δ] changes point to get_wf as well.
	const deltaTracker = new FooterDeltaTracker();
	buildCapacityFooter({ owner: "boss", team, tasks: [], now, deltaTracker });
	const deltaTasks: CapacityTaskView[] = Array.from({ length: READY_FOOTER_MAX_ROWS + 1 }, (_, idx) => ({
		taskId: `t-delta-${idx + 1}`,
		target: "bai",
		assigner: "boss",
		state: "pending_review",
		title: `delta ${idx + 1}`,
		reportedDone: true,
		deliverableVersion: 1,
		createdAt: now - (20 - idx) * 1_000,
	}));
	const deltaFooter = buildCapacityFooter({ owner: "boss", team, tasks: deltaTasks, now: now + 1, deltaTracker });
	expect(deltaFooter).toContain("[READY Δ]");
	expect(deltaFooter).toContain('… +1 more (call get_wf({ section: "ready" }))');
	expect(deltaFooter).not.toMatch(legacyToolNames);

	const uncapped = formatReadyQueue({ owner: "boss", team, tasks: manyTasks, now });
	expect(uncapped).toContain("t-blk-1");
	expect(uncapped).toContain("t-acc-10");
	expect(uncapped).not.toContain("… +");
	expect(uncapped).toContain("[Capacity]");
});

it("runtime E2E: caches diff stat & redacted verification on deliver, tracks/clears blocker & conflict, slims receipt hint, and powers Boss get_task(section='ready')", async () => {
	const bossPayloads: string[] = [];
	const dir = freshGitRepo("ready-runtime-e2e");
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "sess-ready-e2e",
		idleCoalesceMs: 0,
		deliverToBoss: (text) => {
			bossPayloads.push(text);
			return true;
		},
	});
	trackRuntime(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.releaseMemberDir = async () => {};

	hireMembers(rt.team, rt.paths, [
		{ name: "bai", codename: "Bai", role: "worker", department: "" },
		{ name: "yan", codename: "Yan", role: "worker", department: "" },
		{ name: "rev", codename: "Rev", role: "reviewer", department: "" },
	]);
	saveTeam(rt.paths, rt.team);

	const boundDirs = new Map<string, string>();
	rt.pool.setMemberDir = async (member, cwd) => {
		if (cwd) boundDirs.set(member, cwd);
	};
	let releaseYan: (() => void) | undefined;
	rt.pool.runTask = async (member) => {
		const wtDir = boundDirs.get(member) ?? dir;
		if (member === "bai") {
			writeFileSync(join(wtDir, "app.ts"), "export const v = 2;\nexport const extra = 1;\n", "utf8");
		} else if (member === "yan") {
			await new Promise<void>((resolveRun) => {
				releaseYan = resolveRun;
			});
		}
		return { status: "done", text: "done" };
	};

	const wtTask = await rt.createTask("bai", "Fix parser edge case", "boss", undefined, {
		isolate: true,
		title: "parser fix",
	});
	const roTask = await rt.createTask("rev", "Review parser fix", "boss", undefined, {
		readOnly: true,
		title: "parser review",
	});
	// Wait for bai + rev to finish their mock turns while leaving yan actively running
	await rt.settlePending(5_000);
	const activeTask = await rt.createTask("yan", "Build settings panel", "boss", undefined, {
		title: "settings panel",
	});
	// Give yan's task a tick to enter runTask
	await new Promise((r) => setTimeout(r, 30));

	// 1) Blocker report persists redacted `lastBlockerText` on ledger and enters BLOCKED
	const loadedBefore = loadTeam(rt.paths);
	(
		rt as unknown as {
			delivery: {
				deliverReport: (m: (typeof loadedBefore.members)["yan"], e: Record<string, unknown>) => void;
			};
		}
	).delivery.deliverReport(loadedBefore.members.yan!, {
		kind: "report",
		generation: 1,
		reportKind: "blocker",
		escalate: false,
		taskId: activeTask.taskId,
		text: "Blocked on token ghp_1234567890abcdef1234567890abcdef1234 in config",
	});
	const ledgerAfterBlocker = readTaskLedger(rt.paths);
	const yanRow = ledgerAfterBlocker.get(activeTask.taskId)!;
	expect(yanRow.lastBlockerText).toContain("Blocked on token");
	expect(yanRow.lastBlockerText).not.toContain("ghp_1234567890abcdef1234567890abcdef1234");
	expect(yanRow.lastBlockerAt).toBeGreaterThan(0);
	// Blocker receipt delivers redacted text directly (without self-echoing the same task in `[READY Δ]`), and `get_task({ section: "ready" })` surfaces BLOCKED
	const blockerReceipt = bossPayloads.at(-1) ?? "";
	expect(blockerReceipt).toContain("Blocked on token");
	expect(blockerReceipt).not.toContain("ghp_1234567890abcdef1234567890abcdef1234");
	const readyAfterBlocker = rt.getTaskText({ section: "ready" });
	expect(readyAfterBlocker).toContain("BLOCKED (1)");
	expect(readyAfterBlocker).toContain(`${activeTask.taskId}  yan  settings panel  blocker: Blocked on token`);
	expect(readyAfterBlocker).not.toContain("ghp_1234567890abcdef1234567890abcdef1234");

	// 2) Deliver on isolated worktree caches diff stat + redacted verification summary & emits slim `[next]` hint + incremental `[READY Δ]`
	bossPayloads.length = 0;
	const delWt = await rt.handleMemberRpc("bai", {
		kind: "deliver",
		requestId: "del-wt",
		generation: 1,
		taskId: wtTask.taskId,
		fields: {
			summary: "Fixed parser edge case cleanly.",
			verification: "pnpm test parser -> 12/12 passed (token ghp_1234567890abcdef1234567890abcdef1234)",
		},
		body: "### Summary\nFixed parser edge case cleanly.\n\n### Verification\npnpm test parser -> 12/12 passed",
		expectedVersion: 1,
	});
	expect(delWt.ok, delWt.text).toBe(true);
	const wtReceipt = bossPayloads.at(-1) ?? "";
	expect(wtReceipt).toContain(`\n[next] finish_wf({ wfId: "${wtTask.taskId}", merge: true }) | create_wf({ wfId: "${wtTask.taskId}", ... })`);
	expect(wtReceipt).not.toContain("The other side has submitted for acceptance");
	expect(wtReceipt).toContain("[git diff");
	// Delivered task itself is NOT self-echoed in `[READY Δ]`, and unchanged blocker from wake #1 is NOT repeated verbatim
	expect(wtReceipt).not.toContain(`+ ACCEPT  ${wtTask.taskId}`);
	expect(wtReceipt).not.toContain(`${activeTask.taskId}  yan  settings panel  blocker: Blocked on token`);
	expect(wtReceipt).not.toContain("ghp_1234567890abcdef1234567890abcdef1234");

	const ledgerAfterDeliver = readTaskLedger(rt.paths);
	const baiRow = ledgerAfterDeliver.get(wtTask.taskId)!;
	expect(baiRow.deliverableDiffStat).toEqual({
		files: 1,
		added: 2,
		deleted: 1,
		byCategory: [{ category: "source", files: 1, added: 2, deleted: 1 }],
	});
	expect(baiRow.deliverableVerifySummary).toContain("pnpm test parser -> 12/12 passed");
	expect(baiRow.deliverableVerifySummary).not.toContain("ghp_1234567890abcdef1234567890abcdef1234");

	// 3) Deliver on read-only reviewer emits slim `[next]` hint without `merge: true`
	const delRo = await rt.handleMemberRpc("rev", {
		kind: "deliver",
		requestId: "del-ro",
		generation: 1,
		taskId: roTask.taskId,
		fields: { summary: "Looks solid." },
		body: "### Summary\nLooks solid.",
		expectedVersion: 1,
	});
	expect(delRo.ok, delRo.text).toBe(true);
	const roReceipt = bossPayloads.at(-1) ?? "";
	expect(roReceipt).toContain(`\n[next] finish_wf({ wfId: "${roTask.taskId}" }) | create_wf({ wfId: "${roTask.taskId}", ... })`);
	expect(roReceipt).not.toContain(`finish_wf({ wfId: "${roTask.taskId}", merge: true })`);

	// 4) Boss `get_wf({ section: "ready" })` tool returns uncapped `[READY]` + `[Capacity]`
	const getWfTool = createGetWfTool(() => rt);
	const readyRes = await getWfTool.execute("tc-1", { section: "ready" }, undefined, undefined, {} as never);
	const readyText = (readyRes.content[0] as { text: string }).text;
	expect(readyRes.details).toMatchObject({ ok: true, section: "ready" });
	expect(readyText).toContain("[READY]");
	expect(readyText).toContain("BLOCKED (1)");
	expect(readyText).toContain("ACCEPT (2)");
	expect(readyText).toContain(`${wtTask.taskId}  bai  parser fix  v1  wt:+2/-1`);
	expect(readyText).toContain(`${roTask.taskId}  rev  parser review  v1  [review]  Looks solid.`);
	expect(readyText).toContain("[Capacity]");

	// 5) Superior `talk` clears unresolved `lastBlockerText`
	const talkRes = await rt.sendTalk("boss", "yan", "Use env var instead.", activeTask.taskId);
	expect(talkRes.ok, talkRes.message).toBe(true);
	const yanRowCleared = readTaskLedger(rt.paths).get(activeTask.taskId)!;
	expect(yanRowCleared.lastBlockerText).toBeUndefined();
	expect(rt.getTaskText({ section: "ready" })).not.toContain("blocker:");

	// 6) Live worktree conflict (`MERGE_HEAD`) moves `wtTask` into BLOCKED via zero-subprocess `fastWorktreeConflictMarker`
	const wtRec = rt.worktreeOf(wtTask.taskId)!;
	const wtGitDir = resolveWorktreeGitDir(wtRec.path);
	writeFileSync(join(wtGitDir, "MERGE_HEAD"), "0123456789abcdef0123456789abcdef01234567\n", "utf8");
	expect(fastWorktreeConflictMarker(wtRec.path)).toBe("MERGE_HEAD");
	const conflictReady = rt.getTaskText({ section: "ready" });
	expect(conflictReady).toContain(`${wtTask.taskId}  bai  parser fix  git conflict (MERGE_HEAD)`);
	expect(conflictReady).toContain("ACCEPT (1)");

	// 7) Corrupt ledger fails closed on Boss `get_wf({ section: "ready" })`
	writeFileSync(rt.paths.tasks, "{not-json", "utf8");
	const corruptRes = await getWfTool.execute("tc-2", { section: "ready" }, undefined, undefined, {} as never);
	expect((corruptRes as { isError?: boolean }).isError).toBe(true);
	releaseYan?.();
});

it("manager get_task(section='ready'): reads BLOCKED (conflict/failed/blocker/stuck) + ACCEPT locally from disk with direct-chain isolation", () => {
	const dir = freshGitRepo("manager-ready-disk");
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "lead", codename: "Lin", role: "manager", department: "dev" },
		{ name: "w1", codename: "Ada", role: "worker", department: "dev" },
		{ name: "w2", codename: "Max", role: "worker", department: "dev" },
		{ name: "r1", codename: "Cora", role: "reviewer", department: "dev" },
		{ name: "qa-lead", codename: "Kai", role: "manager", department: "qa" },
		{ name: "qa1", codename: "Nora", role: "worker", department: "qa" },
	]);
	saveTeam(paths, team);

	// Set up a synthetic conflicted worktree in worktree-index for `t-conf`
	const fakeWt = join(paths.root, "fake-wt");
	const fakeGitDir = join(dir, "fake-gitdir");
	mkdirSync(fakeWt, { recursive: true });
	mkdirSync(fakeGitDir, { recursive: true });
	writeFileSync(join(fakeWt, ".git"), `gitdir: ${fakeGitDir}\n`, "utf8");
	writeFileSync(join(fakeGitDir, "REBASE_HEAD"), "abc\n", "utf8");
	mkdirSync(join(fakeGitDir, "rebase-merge"), { recursive: true });
	mkdirSync(join(paths.root, "worktree-index"), { recursive: true });
	writeFileSync(
		join(paths.root, "worktree-index", "t-conf.json"),
		JSON.stringify({ taskId: "t-conf", path: fakeWt, kind: "task" }),
		"utf8",
	);

	// Mark `w2` stuck in its on-disk status.json
	const w2Dir = dirname(resolve(paths.root, team.members.w2!.sessionFile!));
	mkdirSync(w2Dir, { recursive: true });
	writeFileSync(
		join(w2Dir, "status.json"),
		JSON.stringify({ name: "w2", state: "stuck", taskId: "t-stuck", note: "no progress 12m" }),
		"utf8",
	);

	// Write tasks.json covering all buckets + an out-of-scope QA task that must never leak to `lead`
	writeFileSync(
		paths.tasks,
		JSON.stringify({
			version: 2,
			tasks: [
				{
					taskId: "t-acc",
					target: "w1",
					assigner: "lead",
					assignerLabel: "Lead",
					assignerDepartment: "dev",
					title: "auth guard",
					text: "Fix auth guard",
					state: "pending_review",
					reportedDone: true,
					deliverableVersion: 2,
					deliverableDiffStat: { files: 1, added: 18, deleted: 4 },
					deliverableVerifySummary: "9/9 unit tests green",
					reportPath: "/tmp/r1.md",
					createdAt: 1000,
				},
				{
					taskId: "t-rev",
					target: "r1",
					assigner: "lead",
					assignerLabel: "Lead",
					assignerDepartment: "dev",
					title: "diff audit",
					text: "Audit auth guard",
					state: "pending_review",
					reportedDone: true,
					deliverableVersion: 1,
					lastReportText: "### Summary\nClean patch, no P0/P1.",
					reportPath: "/tmp/r2.md",
					createdAt: 1500,
				},
				{
					taskId: "t-conf",
					target: "w1",
					assigner: "lead",
					assignerLabel: "Lead",
					assignerDepartment: "dev",
					title: "rebase branch",
					text: "Rebase onto dept",
					state: "pending_review",
					reportedDone: true,
					deliverableVersion: 1,
					reportPath: "/tmp/r3.md",
					createdAt: 2000,
				},
				{
					taskId: "t-blk",
					target: "w1",
					assigner: "lead",
					assignerLabel: "Lead",
					assignerDepartment: "dev",
					title: "mig script",
					text: "Write migration",
					state: "active",
					lastBlockerText: "Waiting on schema lock",
					reportPath: "/tmp/r4.md",
					createdAt: 2500,
				},
				{
					taskId: "t-stuck",
					target: "w2",
					assigner: "lead",
					assignerLabel: "Lead",
					assignerDepartment: "dev",
					title: "perf bench",
					text: "Run bench",
					state: "active",
					reportPath: "/tmp/r5.md",
					createdAt: 3000,
				},
				{
					taskId: "t-other-dept",
					target: "qa1",
					assigner: "qa-lead",
					assignerLabel: "QALead",
					assignerDepartment: "qa",
					title: "secret qa task",
					text: "QA only",
					state: "pending_review",
					reportedDone: true,
					reportPath: "/tmp/r6.md",
					createdAt: 500,
				},
			],
		}),
		"utf8",
	);

	const leadReady = readMemberTasksFromDisk(paths.root, "lead", "manager", undefined, 1, "ready");
	expect(leadReady).toContain("[READY]");
	expect(leadReady).toContain("BLOCKED (3)");
	expect(leadReady).toContain("t-conf  w1  rebase branch  git conflict (rebase-merge)");
	expect(leadReady).toContain("t-blk  w1  mig script  blocker: Waiting on schema lock");
	expect(leadReady).toContain("t-stuck  w2  perf bench  stalled: no progress 12m");
	expect(leadReady).toContain("ACCEPT (2)");
	expect(leadReady).toContain("t-acc  w1  auth guard  v2  wt:+18/-4  9/9 unit tests green");
	expect(leadReady).toContain("t-rev  r1  diff audit  v1  [review]  Clean patch, no P0/P1.");
	expect(leadReady, "direct-chain isolation: other department tasks must not leak").not.toContain("t-other-dept");

	// Leaf worker gets empty `[READY]`
	const workerReady = readMemberTasksFromDisk(paths.root, "w1", "worker", undefined, 1, "ready");
	expect(workerReady).toBe("[READY]\n(no tasks awaiting acceptance or blocked)");

	// Member get_wf tool forwards `section: "ready"` and sets `isError` on corrupt ledger
	const tool = createMemberGetWfTool((wfId, section) =>
		readMemberTasksFromDisk(paths.root, "lead", "manager", wfId, 1, section),
	);
	return tool.execute("m-1", { section: "ready" }, undefined, undefined, {} as never).then(async (res) => {
		expect(res.details).toMatchObject({ ok: true, section: "ready" });
		expect((res.content[0] as { text: string }).text).toContain("ACCEPT (2)");

		writeFileSync(paths.tasks, "{corrupt", "utf8");
		const bad = await tool.execute("m-2", { section: "ready" }, undefined, undefined, {} as never);
		expect((bad as { isError?: boolean }).isError).toBe(true);
		expect((bad.content[0] as { text: string }).text).toContain(MEMBER_TASK_LEDGER_UNREADABLE_PREFIX);
	});
});

it("[READY] ownership: acting boss/manager inherit vacant-department tasks while non-acting dispatchers do not", () => {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), "steward-ready-acting-")));
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "dev-lead", codename: "Ada", role: "manager", department: "dev" },
		{ name: "ops-lead", codename: "Max", role: "manager", department: "ops" },
		{ name: "dev-w", codename: "Chen", role: "worker", department: "dev" },
		{ name: "sub-w", codename: "Rose", role: "worker", department: "dev-sub" },
		{ name: "legacy-w", codename: "Liam", role: "worker", department: "legacy" },
		{ name: "ops-w", codename: "Mia", role: "worker", department: "ops" },
	]);
	team.departments = [
		{ name: "dev", manager: "dev-lead", members: ["dev-lead", "dev-w"] },
		{ name: "dev-sub", parent: "dev", manager: "", members: ["sub-w"] },
		{ name: "legacy", manager: "", members: ["legacy-w"] },
		{ name: "ops", manager: "ops-lead", members: ["ops-lead", "ops-w"] },
	];
	saveTeam(paths, team);

	const now = 9_000_000;
	const tasks: CapacityTaskView[] = [
		// Vacant top-level department: boss is the acting superior.
		{
			taskId: "t-vacant-top",
			target: "legacy-w",
			assigner: "old-lead",
			assignerDepartment: "legacy",
			state: "pending_review",
			reportedDone: true,
			deliverableVersion: 1,
			createdAt: now - 5_000,
		},
		// Vacant top-level blocked task: also surfaces in boss BLOCKED.
		{
			taskId: "t-vacant-top-blk",
			target: "legacy-w",
			assigner: "old-lead",
			assignerDepartment: "legacy",
			state: "active",
			lastBlockerText: "needs approval",
			createdAt: now - 5_500,
		},
		// Vacant sub-department under dev: dev-lead acts down.
		{
			taskId: "t-vacant-sub",
			target: "sub-w",
			assigner: "old-sub-lead",
			assignerDepartment: "dev-sub",
			state: "active",
			lastBlockerText: "waiting on schema",
			createdAt: now - 6_000,
		},
		// Sitting dev department with a legacy predecessor assigner: dev-lead owns it, boss does not.
		{
			taskId: "t-owned-dev",
			target: "dev-w",
			assigner: "old-dev-lead",
			assignerDepartment: "dev",
			state: "pending_review",
			reportedDone: true,
			deliverableVersion: 1,
			createdAt: now - 7_000,
		},
		// Sitting ops department: neither boss nor dev-lead may inherit it.
		{
			taskId: "t-ops",
			target: "ops-w",
			assigner: "ops-lead",
			assignerDepartment: "ops",
			state: "pending_review",
			reportedDone: true,
			deliverableVersion: 1,
			createdAt: now - 8_000,
		},
	];

	const bossReady = formatReadyQueue({ owner: "boss", team, tasks, now });
	expect(bossReady).toContain("ACCEPT (1)");
	expect(bossReady).toContain("BLOCKED (1)");
	expect(bossReady).toContain("t-vacant-top");
	expect(bossReady).toContain("t-vacant-top-blk");
	expect(bossReady).not.toContain("t-vacant-sub");
	expect(bossReady).not.toContain("t-owned-dev");
	expect(bossReady).not.toContain("t-ops");

	const devReady = formatReadyQueue({ owner: "dev-lead", team, tasks, now });
	expect(devReady).toContain("t-vacant-sub");
	expect(devReady).toContain("t-owned-dev");
	expect(devReady).not.toContain("t-vacant-top");
	expect(devReady).not.toContain("t-vacant-top-blk");
	expect(devReady).not.toContain("t-ops");

	const opsReady = formatReadyQueue({ owner: "ops-lead", team, tasks, now });
	expect(opsReady).toContain("t-ops");
	expect(opsReady).not.toContain("t-vacant-top");
	expect(opsReady).not.toContain("t-vacant-top-blk");
	expect(opsReady).not.toContain("t-vacant-sub");
	expect(opsReady).not.toContain("t-owned-dev");
});
