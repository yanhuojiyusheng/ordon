
import { mkdtempSync, } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { BOSS_PROMPT } from "../../src/prompts/boss.ts";
import { ROLE_PROMPTS } from "../../src/prompts/roles.ts";
import { bossCreateWfParametersSchema, createWfToolDocs, memberCreateWfParametersSchema, wfNodeInputSchema } from "../../src/tools/wf-schema.ts";
import { ordonPaths } from "../../src/project/paths.ts";
import { departmentBy, moveInto, moveMemberToDirect } from "../../src/team/department.ts";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import {
	appendCapacityFooter,
	buildCapacityFooter,
	FooterDeltaTracker,
	planCapacityFooter,
	stripCapacityFooter,
	TAIL_LONG_TASK_MS,
	type CapacityTaskView,
} from "../../src/workflow/capacity.ts";
import { OrdonRuntime } from "../../src/workflow/runtime.ts";
import {
	PLAN_REMINDER_SKIP_TOOLS,
	PLAN_REMINDER_TURN_INTERVAL,
	PlanReminderTracker,
} from "../../src/workflow/task-plan.ts";
import { freshTemplateRepo, trackRuntime, trackTempDir } from "../helpers/fixture.ts";

function freshGitRepo(tag: string): string {
	return freshTemplateRepo(tag, { branch: "master", files: { ".gitignore": ".ordon-tmp-owner.json\n", "app.ts": "export const v = 1;\n" }, userName: "Test", userEmail: "test@example.com" });
}

it("Layer 1 roster rules: allows multiple standing explorers per department or boss direct tier across hire and dept moves", () => {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), "ordon-explorer-scale-")));
	const paths = ordonPaths(dir);
	const team = loadTeam(paths);

	// 1) Same batch hiring 2 standing explorers directly under boss succeeds
	hireMembers(team, paths, [
		{ name: "e1", codename: "Echo", role: "explorer", department: "" },
		{ name: "e2", codename: "Nova", role: "explorer", department: "" },
	]);
	expect(team.members.e1?.role).toBe("explorer");
	expect(team.members.e2?.role).toBe("explorer");

	// 2) Multiple standing explorers inside a department also succeed
	hireMembers(team, paths, [
		{ name: "lead", codename: "Lin", role: "manager", department: "dev" },
		{ name: "e3", codename: "Iris", role: "explorer", department: "dev" },
		{ name: "e4", codename: "Mina", role: "explorer", department: "dev" },
	]);
	saveTeam(paths, team);

	// 3) Moving a standing explorer into a department or direct tier that already holds explorers succeeds
	const devDept = departmentBy(team, "dev")!;
	moveInto(team, devDept, team.members.e1!);
	expect(team.members.e1?.department).toBe("dev");
	moveMemberToDirect(team, team.members.e3!);
	expect(team.members.e3?.department).toBe("");
});

it("Layer 1 hard guard: refuses dispatching a reviewer to an active unfrozen worktree before deliver, and allows once delivered", async () => {
	const dir = freshGitRepo("unfrozen-review-guard");
	const rt = new OrdonRuntime({
		cwd: dir,
		sessionId: "sess-unfrozen-review",
		idleCoalesceMs: 0,
		deliverToBoss: () => true,
	});
	trackRuntime(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};

	hireMembers(rt.team, rt.paths, [
		{ name: "w1", codename: "Ada", role: "worker", department: "" },
		{ name: "r1", codename: "Cora", role: "reviewer", department: "" },
	]);
	saveTeam(rt.paths, rt.team);

	let releaseWorker: (() => void) | undefined;
	rt.pool.runTask = async (member) => {
		if (member === "w1") {
			await new Promise<void>((resolve) => {
				releaseWorker = resolve;
			});
		}
		return { status: "done", text: "done" };
	};

	const writeTask = await rt.createTask("w1", "Implement parser fix", "boss", undefined, { isolate: true });
	// Wait briefly for the isolated worktree to be registered
	await new Promise((r) => setTimeout(r, 40));
	const wt = rt.worktreeOf(writeTask.taskId)!;
	expect(wt).toBeTruthy();

	// Attempting to dispatch reviewer to the live unfrozen worktree path or branch must be refused
	await expect(
		rt.createTask("r1", `Review changes in ${wt.path}`, "boss", undefined, { readOnly: true }),
	).rejects.toThrow(/has not called deliver yet/i);
	await expect(
		rt.createTask("r1", `Review branch ${wt.branch}`, "boss", undefined, { readOnly: true }),
	).rejects.toThrow(/has not called deliver yet/i);

	// Once w1 delivers (freezing the worktree into pending_review), dispatching reviewer succeeds
	const delivered = await rt.handleMemberRpc("w1", {
		kind: "deliver",
		requestId: "del-1",
		generation: 1,
		taskId: writeTask.taskId,
		fields: { summary: "Implemented parser fix." },
		body: "### Summary\nImplemented parser fix.",
		expectedVersion: 1,
	});
	expect(delivered.ok, delivered.text).toBe(true);

	const reviewTask = await rt.createTask("r1", `Review changes in ${wt.path}`, "boss", undefined, { readOnly: true });
	expect(reviewTask.taskId).toBeTruthy();
	releaseWorker?.();
});

it("Layer 2 dynamic [Hint] & Layer 3 slim prompts: surfaces idle reviewers for delivered worktrees, respects direct-chain isolation, round-trips stripCapacityFooter, and keeps prompts under tightened budgets", () => {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), "ordon-layer2-hint-")));
	const paths = ordonPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "Ada", role: "worker", department: "" },
		{ name: "r1", codename: "Cora", role: "reviewer", department: "" },
		{ name: "qa-lead", codename: "Kai", role: "manager", department: "qa" },
		{ name: "qa-rev", codename: "Nora", role: "reviewer", department: "qa" },
	]);
	saveTeam(paths, team);

	const now = 4_000_000;
	const deliveredWorktreeTask: CapacityTaskView = {
		taskId: "t-wt-1",
		target: "w1",
		assigner: "boss",
		state: "pending_review",
		title: "fix parser",
		reportedDone: true,
		deliverableVersion: 1,
		hasWorktree: true,
		deliverableDiffStat: { files: 1, added: 10, deleted: 2 },
		createdAt: now - 5_000,
	};

	// 1) Pure objective [Capacity] + [READY] footer (zero soft `[Hint]` coaching) and round-trips stripCapacityFooter
	const withDirectReviewer = buildCapacityFooter({
		owner: "boss",
		team,
		tasks: [deliveredWorktreeTask],
		now,
	});
	expect(withDirectReviewer).toContain("[Capacity]");
	expect(withDirectReviewer).toContain("ACCEPT (1)");
	expect(withDirectReviewer).not.toContain("[Hint]");
	expect(withDirectReviewer).not.toContain("[Org Hint]");
	const wrapped = appendCapacityFooter("Delivery body", { owner: "boss", team, tasks: [deliveredWorktreeTask], now });
	expect(stripCapacityFooter(wrapped)).toBe("Delivery body");
	expect(appendCapacityFooter(wrapped, { owner: "boss", team, tasks: [deliveredWorktreeTask], now })).toBe(wrapped);

	// 2) Child department summary never leaks leaf `qa-rev` into Boss's footer
	const deptFooter = buildCapacityFooter({
		owner: "boss",
		team,
		tasks: [
			deliveredWorktreeTask,
			{ taskId: "t-r1-busy", target: "r1", assigner: "boss", state: "active", createdAt: now - 1_000 },
		],
		now,
	});
	expect(deptFooter).toContain("qa[");
	expect(deptFooter).not.toContain("qa-rev");
	expect(deptFooter).not.toContain("[Hint]");

	// 3) `[Tail-alert]` fires objectively without any soft `[Hint]`
	const withTailAlert = buildCapacityFooter({
		owner: "boss",
		team,
		tasks: [{ ...deliveredWorktreeTask, reworkCount: 1, createdAt: now - TAIL_LONG_TASK_MS - 1_000 }],
		now,
	});
	expect(withTailAlert).toContain("[Tail-alert]");
	expect(withTailAlert).not.toContain("[Hint]");

	// 4) Layer 3 slim microkernel prompt budgets stay tight and domain-agnostic (zero hardcoded workflow scripts)
	const bossMd = BOSS_PROMPT;
	const managerMd = ROLE_PROMPTS.manager;
	const workerMd = ROLE_PROMPTS.worker;
	const reviewerMd = ROLE_PROMPTS.reviewer;
	const explorerMd = ROLE_PROMPTS.explorer;
	expect(bossMd.length).toBeLessThanOrEqual(4500);
	expect(managerMd.length).toBeLessThanOrEqual(4500);
	expect(workerMd.length).toBeLessThanOrEqual(2500);
	expect(reviewerMd.length).toBeLessThanOrEqual(2500);
	expect(explorerMd.length).toBeLessThanOrEqual(2300);
	for (const md of [bossMd, managerMd, workerMd, reviewerMd, explorerMd]) {
		expect(md).not.toContain("Land-and-Split");
		expect(md).not.toMatch(/\bP0\/P1\b/);
	}
	for (const md of [bossMd, managerMd]) {
		expect(md).toContain("bg_task");
		expect(md).toContain("writeScope");
		expect(md).toContain("create_wf");
		expect(md).toContain("finish_wf");
		expect(md).toContain("auto-resets");
		expect(md).toContain("independent: true");
		expect(md).toContain("{ run }");
		expect(md).toContain("{ nodes, edges }");
		expect(md).toContain("hand off automatically on a shared `wt/<wfId>`");
		expect(md).toContain("Checks & rework loops");
		expect(md).toContain("Composite steps");
		expect(md).toContain("Adapt mid-flight");
		expect(md).toContain("context-aware");
		expect(md).toContain("zero-bias");
		expect(md).not.toContain("rework_task");
	}

	// Graph-first schema weight: full Agent step descriptions live inside `nodes[id]` (`wfNodeInputSchema`),
	// while top-level shortcut parameters lead with `nodes`/`edges` and keep non-target shortcut fields bare.
	const nodeProps = wfNodeInputSchema.properties as Record<string, { description?: string }>;
	expect(nodeProps.target?.description).toBeTruthy();
	expect(nodeProps.target?.description).toContain("composite node");
	expect(nodeProps.target?.description).toContain("internal sub-workflows");
	for (const scope of ["boss", "member"] as const) {
		const docs = createWfToolDocs(scope);
		const d = docs.description;
		expect(d.length, `${scope} create_wf description must stay well under the 1,024-char provider cap`).toBeLessThanOrEqual(600);
		expect(d).not.toContain("Patterns:");
		expect(d).not.toContain("Building blocks:");
		const iGraph = d.indexOf("{ nodes, edges? }");
		const iRework = d.indexOf("rework a returned/blocked wfId");
		const iShortcut = d.indexOf("1-node shortcut");
		expect(iGraph).toBeGreaterThan(-1);
		expect(iRework).toBeGreaterThan(iGraph);
		expect(iShortcut).toBeGreaterThan(iRework);
		expect(d).not.toContain("fromWfId");
		expect(d).toContain("composite department");
		expect(d).toContain("amend mid-flight via update_wf");
	}
	expect(nodeProps.goal?.description).toBeTruthy();
	expect(nodeProps.writeScope?.description).toBeTruthy();
	expect(nodeProps.refs?.description).toBeTruthy();
	for (const schema of [bossCreateWfParametersSchema, memberCreateWfParametersSchema]) {
		const keys = Object.keys(schema.properties);
		expect(keys.slice(0, 2)).toEqual(["nodes", "edges"]);
		expect(keys).not.toContain("fromWfId");
		expect(keys).not.toContain("presets");
		expect(keys).not.toContain("output");
		expect(keys).not.toContain("includeDeptChanges");
		expect(keys).not.toContain("overrideManager");
		expect(keys).not.toContain("isolate");
		expect(keys).not.toContain("contextMode");
		const props = schema.properties as Record<string, { description?: string }>;
		expect(props.target?.description).toContain("[single]");
		expect(props.title?.description).toBeTruthy();
		expect(props.goal?.description).toBeTruthy();
		expect(props.context?.description).toBeTruthy();
		expect(props.writeScope?.description).toBeUndefined();
	}
});

it("Layer 2 objective dashboard: emits factual [READY]/[Capacity] with zero [Next] workflow coaching, plus one-shot missing-plan reminders", () => {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), "ordon-layer2-next-")));
	const paths = ordonPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "Ada", role: "worker", department: "" },
		{ name: "w2", codename: "Bo", role: "worker", department: "" },
	]);
	saveTeam(paths, team);

	const now = 5_000_000;
	const delta = new FooterDeltaTracker();

	// 1) BLOCKED item -> surfaces factual BLOCKED row without prescriptive [Next] coaching, edge-deduped on repeat
	const blockedTask: CapacityTaskView = {
		taskId: "t-blk-1",
		target: "w1",
		assigner: "boss",
		state: "active",
		lastBlockerText: "writeScope blocks editing src/other.ts",
		createdAt: now - 3_000,
	};
	const blk1 = planCapacityFooter({ owner: "boss", team, tasks: [blockedTask], now, deltaTracker: delta });
	blk1.commit();
	expect(blk1.footer).toContain("BLOCKED (1)");
	expect(blk1.footer).toContain("t-blk-1");
	expect(blk1.footer).not.toContain("[Next]");
	expect(blk1.footer).not.toContain("Land-and-Split");
	expect(stripCapacityFooter(`Body${blk1.footer}`)).toBe("Body");

	const blkRepeat = planCapacityFooter({ owner: "boss", team, tasks: [blockedTask], now: now + 1_000, deltaTracker: delta });
	blkRepeat.commit();
	expect(blkRepeat.footer).toBe("");

	// 2) ACCEPT with idle worker -> factual ACCEPT row only, zero prescriptive Land-and-Split coaching
	const acceptTask: CapacityTaskView = {
		taskId: "t-acc-1",
		target: "w1",
		assigner: "boss",
		state: "pending_review",
		reportedDone: true,
		deliverableVersion: 1,
		hasWorktree: true,
		createdAt: now - 4_000,
	};
	const acc1 = planCapacityFooter({ owner: "boss", team, tasks: [acceptTask], now: now + 2_000, deltaTracker: delta });
	acc1.commit();
	expect(acc1.footer).toContain("+ ACCEPT  t-acc-1");
	expect(acc1.footer).not.toContain("[Next]");
	expect(acc1.footer).not.toContain("Land-and-Split");

	// 3) PlanReminderTracker still emits one-shot missing-plan reminder once >=3 subtasks exist under a planless root
	const tracker = new PlanReminderTracker();
	const ctEvent = { toolName: "create_wf", isError: false, content: [{ type: "text", text: "Created task" }] };
	expect(
		tracker.maybeBuildMissingPlanReminder(ctEvent, () => ({ rootTaskId: "t-root-1", hasPlan: false, subtaskCount: 2 })),
	).toBeUndefined();
	const firstPlanHint = tracker.maybeBuildMissingPlanReminder(ctEvent, () => ({
		rootTaskId: "t-root-1",
		hasPlan: false,
		subtaskCount: 3,
	}));
	expect(firstPlanHint).toContain("[Plan hint]");
	expect(firstPlanHint).toContain("t-root-1");
	tracker.onTurnEnd();
	tracker.onTurnStart();
	// Same root is reminded at most once.
	expect(
		tracker.maybeBuildMissingPlanReminder(ctEvent, () => ({ rootTaskId: "t-root-1", hasPlan: false, subtaskCount: 4 })),
	).toBeUndefined();

	// 4) `finish_wf` results are exempt from stale-plan reminders (unlike the removed `finish_task` name)
	expect(PLAN_REMINDER_SKIP_TOOLS.has("finish_wf")).toBe(true);
	expect(PLAN_REMINDER_SKIP_TOOLS.has("finish_task")).toBe(false);
	const skipTracker = new PlanReminderTracker();
	for (let turn = 0; turn < PLAN_REMINDER_TURN_INTERVAL; turn += 1) {
		skipTracker.onTurnStart();
		skipTracker.onTurnEnd();
	}
	skipTracker.onTurnStart();
	expect(
		skipTracker.maybeBuildReminder(
			{ toolName: "finish_wf", isError: false, content: [{ type: "text", text: "Closed workflow" }] },
			() => ({
				taskId: "t-root-1",
				multiTask: false,
				plan: { steps: [{ title: "Step 1", status: "in_progress" }], updatedAt: 1, revision: 1 },
			}),
		),
	).toBeUndefined();
});
