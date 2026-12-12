import { expect, it, } from "vitest";
import { buildSampleTeam, callTool, deferred, rtOf, textOf, type TestRuntime } from "./_task-model-fixture.ts";
import { freshProject } from "../helpers/fixture.ts";
import { LiveContext, type LiveMessage } from "../../src/extension/retention.ts";
import { stewardPaths, taskBodyFile, } from "../../src/project/paths.ts";
import { ROLE_TOOLS, type RackEvent } from "../../src/rack/rack-protocol.ts";
import type { ReportEvent } from "../../src/workflow/runtime-types.ts";
import { authorize } from "../../src/team/authz.ts";
import { writeBoard } from "../../src/team/team.ts";
import * as __load0 from "../../src/tools/boss/talk.ts";
import * as __load2 from "../../src/tools/member/report.ts";
import * as __load1 from "../../src/tools/member/talk.ts";
import * as injectModule from "../../src/workflow/inject.ts";

const { buildMemberState, visibleTeamMembersFor, MEMBER_TASK_MAX_CHARS } = injectModule;
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import * as __load3 from "../../src/workflow/task-store.ts";

import { existsSync, mkdtempSync, readFileSync, rmSync, } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";


it("task-model/state: member [STEWARD ACTIVE] blocks are isolated by role visibility, empty tasks say idle explicitly, and overlong tasks spill to disk", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-tm-state-"));
	try {
		const { paths, team } = buildSampleTeam(dir);
		writeBoard(paths, "shared board: only touch the theme-toggle cache, never public APIs");

		// 1) Ordinary department member: sees boss + its own department, not other departments, not [PLAN]
		const w1Vis = visibleTeamMembersFor(team.members.w1!, team);
		const w1Team = [...w1Vis.peers, ...w1Vis.otherManagers].map((m) => m.name).sort();
		expect(w1Team.join(","), `the fix members\' visible team is wrong: ${w1Team.join(",")}`).toBe("m_fix,w1,w2");
		const w1Idle = buildMemberState({
			member: team.members.w1!,
			team,
			statuses: [],
			board: "shared board: only touch the theme-toggle cache",
			tasks: [],
			bossState: "waiting",
		});
		expect(w1Idle.state.includes("[BOARD]") && w1Idle.state.includes("only touch the theme-toggle cache"), "the state block should include the latest [BOARD]").toBeTruthy();
		expect(!w1Idle.state.includes("[PLAN]"), "non-boss member state blocks must not include [PLAN]").toBeTruthy();
		expect(w1Idle.state.includes("boss") && w1Idle.state.includes("Wade") && w1Idle.state.includes("Quinn"), "fix members should see boss, their manager and same-department peers").toBeTruthy();
		expect(!w1Idle.state.includes("Reed") && !w1Idle.state.includes("Lena") && !w1Idle.state.includes("Dee"), `ordinary department members must not see other departments or boss-direct members: ${w1Idle.state}`).toBeTruthy();
		expect(w1Idle.state.includes("No tasks for now; you may stay idle."), `empty tasks should explicitly state idling is allowed: ${w1Idle.state}`).toBeTruthy();

		// 2) Department manager: sees boss + its department + every other department's sitting manager (not other departments' ordinary members, not its own direct reports)
		const mFixVis = visibleTeamMembersFor(team.members.m_fix!, team);
		const mFixTeam = [...mFixVis.peers, ...mFixVis.otherManagers].map((m) => m.name).sort();
		expect(mFixTeam.join(","), `the fix manager\'s visible team is wrong: ${mFixTeam.join(",")}`).toBe("m_fix,m_rev,w1,w2");
		const mFixState = buildMemberState({
			member: team.members.m_fix!,
			team,
			statuses: [],
			tasks: [],
			bossState: "idle",
		});
		expect(mFixState.state.includes("Reed") && !mFixState.state.includes("Lena"), "a manager should see other managers but not other departments\' ordinary members").toBeTruthy();

		// 3) Member reporting to boss directly: sees boss + other direct colleagues + every department's sitting manager (no department ordinary members)
		const d1Vis = visibleTeamMembersFor(team.members.d1!, team);
		const d1Team = [...d1Vis.peers, ...d1Vis.otherManagers].map((m) => m.name).sort();
		expect(d1Team.join(","), `the boss-direct member\'s visible team is wrong: ${d1Team.join(",")}`).toBe("d1,d2,m_fix,m_rev");
		const d1State = buildMemberState({
			member: team.members.d1!,
			team,
			statuses: [],
			tasks: [],
			bossState: "running",
		});
		expect(d1State.state.includes("Reed") && d1State.state.includes("Wade") && d1State.state.includes("Sam"), "boss-direct members should see all managers and boss-direct peers").toBeTruthy();
		expect(!d1State.state.includes("Ash") && !d1State.state.includes("Lena"), "boss-direct members must not see department ordinary members").toBeTruthy();

		// 4) An over-long task body is persisted to .pi/steward/tasks/<taskId>.md; while active [TASKS] truncates and points there, and after pending_review it collapses to a one-line summary
		const runtime: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, deliverToBoss: () => {} }));
		const hold = deferred<void>();
		const entered = deferred<void>();
		runtime.pool.runTask = async () => {
			entered.resolve();
			await hold.promise;
			return { status: "done", text: "ok" };
		};
		const huge = "an overlong task description. ".repeat(Math.ceil((MEMBER_TASK_MAX_CHARS + 400) / 28));
		const res = await runtime.createTask("w1", huge);
		await entered.promise;
		const spilledPath = join(paths.root, "tasks", `${res.taskId}.md`);
		expect(existsSync(spilledPath) && readFileSync(spilledPath, "utf8") === huge, "an overlong task should spill completely to tasks/<taskId>.md").toBeTruthy();
		const w1ActiveCtx = runtime.memberContextOf("w1")!.state;
		// The pointer must be the real absolute path of **this team's** state dir: a project-root-relative
		// `.pi/steward/...` is unreadable inside an isolated checkout and, under a named team, would point at another team.
		const spilledHint = taskBodyFile(paths, res.taskId);
		expect(w1ActiveCtx.includes(`get_task({ taskId: "${res.taskId}" })`) && w1ActiveCtx.includes(`read ${spilledHint}`), `the active state block should give get_task plus the absolute full-text path ${spilledHint}: ${w1ActiveCtx}`).toBeTruthy();
		hold.resolve();
		await runtime.settlePending(2000);
		const w1ReviewCtx = runtime.memberContextOf("w1")!.state;
		const w1ReviewTasks = w1ReviewCtx.split("[TASKS")[1] ?? "";
		expect(w1ReviewTasks.includes(`Pending review [pending_review]: ${res.taskId}`) && !w1ReviewTasks.includes("an overlong task description."), `after pending_review [TASKS] should collapse to a one-line summary instead of repeating the body: ${w1ReviewCtx}`).toBeTruthy();
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/reanchor: the state block re-anchors as a single block, freezes within a run to preserve the cache, and board writes sync the whole team", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-tm-reanchor-"));
	try {
		const { paths } = buildSampleTeam(dir);
		const pushed: Array<{ member: string; state: string; reanchor: boolean }> = [];
		const runtime: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, deliverToBoss: () => {} }));
		const origSetContext = runtime.pool.setContext.bind(runtime.pool);
		runtime.pool.setContext = async (member, ctx) => {
			pushed.push({ member, state: ctx?.state ?? "", reanchor: Boolean(ctx?.reanchor) });
			return origSetContext(member, ctx);
		};
		runtime.pool.runTask = async () => ({ status: "done", text: "done" });
		runtime.pool.insert = async () => "";

		// LiveContext single-block re-anchor: initial anchor -> frozen during the run -> reanchor deletes the old block and inserts a new one
		const live = new LiveContext();
		type ChatMsg = { role: "user" | "assistant"; content: string };
		const blockOf = (m: ChatMsg | LiveMessage): string | undefined => (m as { customType?: string }).customType;
		const msg = (role: ChatMsg["role"], text: string): ChatMsg => ({ role, content: text });
		const m1 = [msg("user", "[from boss]\nNew task t-1 (details in the latest [TASKS] state block below)")];
		const out1 = live.apply("w1", m1, { state: "[STEWARD ACTIVE]\n[TASKS]\n- t-1", scope: "s1", reanchor: true });
		expect(out1.filter((m) => blockOf(m) === "steward-context").length, "exactly 1 state block is allowed in the context").toBe(1);
		expect(blockOf(out1.at(-1)!), "the first anchor should sit at the tail of the latest message").toBe("steward-context");

		// No reanchor during tool calls in the same turn: the old position stays frozen, nothing appended at the tail, so the prompt cache hits
		const m2 = [...m1, msg("assistant", "reading"), msg("user", "next tool")];
		const out2 = live.apply("w1", m2, { state: "[STEWARD ACTIVE]\n[TASKS]\n- t-1", scope: "s1", reanchor: false });
		expect(out2.filter((m) => blockOf(m) === "steward-context").length, "it stays a single block while frozen").toBe(1);
		expect(blockOf(out2[1]!) === "steward-context" && blockOf(out2.at(-1)!) !== "steward-context", "freezing within a turn should stay at the original anchor, not chase the tail").toBeTruthy();

		// A new task arrives with reanchor=true: delete the old block and insert a new one at the latest position
		const m3 = [...m2, msg("user", "[from boss]\nNew task t-2 (details in the latest [TASKS] state block below)")];
		const out3 = live.apply("w1", m3, { state: "[STEWARD ACTIVE]\n[TASKS]\n- t-1\n- t-2", scope: "s2", reanchor: true });
		expect(out3.filter((m) => blockOf(m) === "steward-context").length, "re-anchoring must delete the old block, leaving only 1 current block").toBe(1);
		expect(blockOf(out3.at(-1)!) === "steward-context" && (out3.at(-1) as LiveMessage).content.includes("t-2"), "the new block must land at the latest tail").toBeTruthy();

		// A boss root-board edit syncs automatically to Boss-direct members and sitting L1 managers (not ordinary department workers); a department-board edit syncs to that department's staff.
		runtime.writeBoard("board v2: fix R38 first");
		await new Promise((resolve) => setImmediate(resolve));
		expect(pushed.some((p) => p.member === "m_fix" && !p.reanchor && p.state.includes("board v2: fix R38 first")), "a root board write should sync to the fix manager without a forced re-anchor").toBeTruthy();
		expect(pushed.some((p) => p.member === "m_rev" && !p.reanchor && p.state.includes("board v2: fix R38 first")), "a root board write should sync to the review manager without a forced re-anchor").toBeTruthy();
		expect(!pushed.some((p) => p.member === "w1"), "a root board write must not push straight to department member w1").toBeTruthy();
		runtime.writeDepartmentBoard("fix", "fix board: fix R38 first");
		await new Promise((resolve) => setImmediate(resolve));
		expect(pushed.some((p) => p.member === "w1" && !p.reanchor && p.state.includes("fix board: fix R38 first")), "a department board write should sync to fix member w1 without a forced re-anchor").toBeTruthy();

		// After dispatch, finish_task removes the task and re-anchors to the idle hint
		const t = await runtime.createTask("w1", "fix the R38 palette cache");
		await runtime.settlePending(2000);
		expect(runtime.memberContextOf("w1")!.state.includes(t.taskId), "the dispatched task should appear in w1\'s state block").toBeTruthy();
		const fin = await runtime.finishTask("boss", t.taskId, { outcome: "done", summary: "accepted" });
		expect(fin.ok, `the boss close should succeed: ${fin.message}`).toBeTruthy();
		const afterFinish = runtime.memberContextOf("w1")!.state;
		const tasksSection = afterFinish.split("[TASKS]")[1] ?? "";
		expect(afterFinish.includes("tasks=0") && !tasksSection.includes(t.taskId) && tasksSection.includes("No tasks for now; you may stay idle."), `after closing, the task must be removed from [TASKS] and the idle hint restored: ${afterFinish}`).toBeTruthy();
		expect(existsSync(join(paths.reports, `${t.taskId}.md`)), "finish_task should ensure the report has landed").toBeTruthy();
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/authz: the full create_task / finish_task / talk permission matrix (including boss-direct member constraints)", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-tm-authz-"));
	try {
		const { team } = buildSampleTeam(dir);

		// Role tool-set check: every role has talk and get_task, only manager has create_task / finish_task
		for (const role of ["worker", "reviewer", "manager"] as const) {
			expect(ROLE_TOOLS[role].includes("talk"), `${role} should have the talk tool`).toBeTruthy();
			expect(ROLE_TOOLS[role].includes("get_task"), `${role} should have the get_task tool`).toBeTruthy();
		}
		expect(ROLE_TOOLS.manager.includes("create_task") && ROLE_TOOLS.manager.includes("finish_task"), "a manager should have create_task and finish_task").toBeTruthy();
		for (const role of ["worker", "reviewer"] as const) {
			expect(!ROLE_TOOLS[role].includes("create_task") && !ROLE_TOOLS[role].includes("finish_task"), `${role} must not have create_task / finish_task`).toBeTruthy();
		}

		// talk permission: boss -> everyone
		expect(authorize(team, { from: "boss", action: "talk", target: "w1" }).ok, "the boss may talk to any member").toBeTruthy();
		expect(authorize(team, { from: "boss", action: "talk", target: "d1" }).ok, "the boss may talk to boss-direct members").toBeTruthy();

		// talk permission: manager -> boss + its department + other managers; other departments' ordinary members and its own direct reports are forbidden
		expect(authorize(team, { from: "m_rev", action: "talk", target: "boss" }).ok, "a manager may talk to the boss").toBeTruthy();
		expect(authorize(team, { from: "m_rev", action: "talk", target: "r1" }).ok, "a manager may talk to its own department members").toBeTruthy();
		expect(authorize(team, { from: "m_rev", action: "talk", target: "m_fix" }).ok, "a manager may talk to managers of other departments").toBeTruthy();
		expect(!authorize(team, { from: "m_rev", action: "talk", target: "w1" }).ok, "a manager must not talk to ordinary members of other departments").toBeTruthy();

		// talk permission: a member reporting to boss directly -> boss + every department's sitting manager + other direct colleagues; department ordinary members are forbidden
		expect(authorize(team, { from: "d1", action: "talk", target: "boss" }).ok, "a boss-direct member may talk to the boss").toBeTruthy();
		expect(authorize(team, { from: "d1", action: "talk", target: "m_rev" }).ok, "a boss-direct member may talk to the review manager").toBeTruthy();
		expect(authorize(team, { from: "d1", action: "talk", target: "m_fix" }).ok, "a boss-direct member may talk to the fix manager").toBeTruthy();
		expect(authorize(team, { from: "d1", action: "talk", target: "d2" }).ok, "a boss-direct member may talk to other boss-direct peers").toBeTruthy();
		expect(!authorize(team, { from: "d1", action: "talk", target: "w1" }).ok, "boss-direct members must not talk directly to department ordinary members").toBeTruthy();

		// talk permission: department ordinary member -> department colleagues + department manager; talking to boss and other departments is strictly forbidden
		expect(authorize(team, { from: "w1", action: "talk", target: "w2" }).ok, "a department member may talk to same-department peers").toBeTruthy();
		expect(authorize(team, { from: "w1", action: "talk", target: "m_fix" }).ok, "a department member may talk to its manager").toBeTruthy();
		expect(!authorize(team, { from: "w1", action: "talk", target: "boss" }).ok, "department members are forbidden to talk to the boss").toBeTruthy();
		expect(!authorize(team, { from: "r1", action: "talk", target: "boss" }).ok, "a reviewer inside a department is also forbidden to talk to the boss (escalation goes through report)").toBeTruthy();
		expect(!authorize(team, { from: "w1", action: "talk", target: "m_rev" }).ok, "department members must not talk to other departments\' managers").toBeTruthy();
		expect(!authorize(team, { from: "w1", action: "talk", target: "r1" }).ok, "department members must not talk to ordinary members of other departments").toBeTruthy();

		// create_task permission: boss -> everyone; manager -> its department + other sitting managers; direct reports and ordinary members are always refused
		expect(authorize(team, { from: "boss", action: "create_task", target: "m_rev" }).ok, "the boss may create_task for a manager").toBeTruthy();
		expect(authorize(team, { from: "m_rev", action: "create_task", target: "r1" }).ok, "a manager may create_task within its own department").toBeTruthy();
		expect(authorize(team, { from: "m_rev", action: "create_task", target: "m_fix" }).ok, "a manager may create_task for a sitting manager of another department").toBeTruthy();
		expect(!authorize(team, { from: "m_rev", action: "create_task", target: "boss" }).ok, "a manager must not create_task for the boss").toBeTruthy();
		expect(!authorize(team, { from: "m_rev", action: "create_task", target: "w1" }).ok, "a manager must not create_task straight to an ordinary member across departments").toBeTruthy();
		expect(!authorize(team, { from: "d1", action: "create_task", target: "m_fix" }).ok, "boss-direct members currently have no create_task permission").toBeTruthy();
		expect(!authorize(team, { from: "w1", action: "create_task", target: "w2" }).ok, "ordinary members have no create_task permission").toBeTruthy();

		// finish_task permission: boss or the dispatcher may settle, everyone else is refused
		expect(authorize(team, { from: "boss", action: "finish_task", assigner: "m_rev" }).ok, "the boss may close any task").toBeTruthy();
		expect(authorize(team, { from: "m_rev", action: "finish_task", assigner: "m_rev" }).ok, "the assigning manager may close tasks it dispatched").toBeTruthy();
		expect(!authorize(team, { from: "m_fix", action: "finish_task", assigner: "m_rev" }).ok, "a non-assigning manager must not close tasks dispatched by others").toBeTruthy();
		expect(!authorize(team, { from: "d1", action: "finish_task", assigner: "d1" }).ok, "non-manager boss-direct members have no finish_task permission").toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/tool-docs: role-specific talk/report descriptions and a worker\'s extreme-severity escalation cc\'ing its manager", async () => {
	const { createTalkTool: createBossTalkTool } = __load0;
	const { createTalkTool } = __load1;
	const { createReportTool } = __load2;

	const mgrTalk = createTalkTool(1, "manager", "review", () => true);
	const directTalk = createTalkTool(1, "reviewer", "", () => true);
	const talkEmitted: RackEvent[] = [];
	const deptTalk = createTalkTool(1, "worker", "fix", (ev: RackEvent) => { talkEmitted.push(ev); return true; });
	expect(/direct sub-department managers/.test(mgrTalk.description) && /sibling managers/.test(mgrTalk.description), `a manager\'s talk description should state the tree-shaped department contact scope: ${mgrTalk.description}`).toBeTruthy();
	expect(/boss-direct members/.test(directTalk.description) && /sitting manager of a top-level department/.test(directTalk.description), `a boss-direct talk description should state the permissions: ${directTalk.description}`).toBeTruthy();
	expect(deptTalk.description.includes("fix") && /must never talk to boss directly/.test(deptTalk.description), `a department member\'s talk description should forbid talking to the boss: ${deptTalk.description}`).toBeTruthy();

	// member talk length and visible-character guard rails
	const emptyMemberTalk = await callTool(deptTalk, "mt1", { target: "m_fix", text: "\u200b\u200d" });
	expect(emptyMemberTalk.isError && talkEmitted.length === 0, "member talk with pure zero-width characters must be blocked").toBeTruthy();
	const longMemberTalk = await callTool(deptTalk, "mt2", { target: "m_fix", text: "y".repeat(401) });
	expect(longMemberTalk.isError && talkEmitted.length === 0, "member talk over 400 chars must be blocked").toBeTruthy();

	// Escalated report validation for a department ordinary worker
	const emitted: ReportEvent[] = [];
	const workerReport = createReportTool(1, "worker", "fix", (ev: RackEvent) => { emitted.push(ev as ReportEvent); return true; });
	const refused1 = await callTool(workerReport, "c1", { text: "minor issue", kind: "blocker", to: "boss" });
	expect(refused1.isError && emitted.length === 0, "an ordinary worker escalating to the boss without critical+reason must be rejected").toBeTruthy();
	const refused2 = await callTool(workerReport, "c2", { text: "severe issue", kind: "blocker", to: "boss", severity: "critical" });
	expect(refused2.isError && emitted.length === 0, "escalation without a reason must still be rejected").toBeTruthy();
	const okEsc = await callTool(workerReport, "c3", { text: "data-corruption risk", kind: "blocker", to: "boss", severity: "critical", reason: "manager unreachable and data may be lost" });
	expect(!okEsc.isError && emitted.length === 1 && emitted[0]!.escalate === true && emitted[0]!.severity === "critical", "critical+reason escalation should be allowed").toBeTruthy();

	// Runtime delivery: allowed to boss with a copy to the on-duty department manager + boss talk gate/signal/error states
	const dir = mkdtempSync(join(tmpdir(), "steward-tm-esc-"));
	try {
		buildSampleTeam(dir);
		const bossMsgs: string[] = [];
		const memberMsgs: Array<{ name: string; text: string }> = [];
		const vizEvents: unknown[] = [];
		const runtime: TestRuntime = rtOf(new StewardRuntime({
			cwd: dir,
			deliverToBoss: (text) => { bossMsgs.push(text); },
			onViz: (ev) => vizEvents.push(ev),
		}));
		runtime.pool.insert = async (name, text) => { memberMsgs.push({ name, text }); return ""; };
		runtime.start();
		const handler = runtime.pool.eventHandlers[0]!;
		handler("w1", emitted[0]!);
		await new Promise((resolve) => setImmediate(resolve));
		expect(bossMsgs.some((m) => m.includes("data-corruption risk") && m.includes("manager unreachable and data may be lost")), `the boss should receive the critical escalation: ${JSON.stringify(bossMsgs)}`).toBeTruthy();
		expect(memberMsgs.some((m) => m.name === "m_fix" && m.text.includes("[cc") && m.text.includes("data-corruption risk")), `the department manager should receive the cc: ${JSON.stringify(memberMsgs)}`).toBeTruthy();

		// The manager-side handleMemberReworkTask bridge passes taskId through: a non-existent taskId must be intercepted and answered to the manager
		memberMsgs.length = 0;
		handler("m_fix", { kind: "rework_task", requestId: "req-m-rework", generation: 1, taskId: "t-missing-mgr", text: "one more fix" });
		await new Promise((resolve) => setImmediate(resolve));
		expect(memberMsgs.some((m) => m.name === "m_fix" && m.text.includes("t-missing-mgr")), `a manager rework_task with a nonexistent taskId should pass through and be blocked: ${JSON.stringify(memberMsgs)}`).toBeTruthy();

		// boss talk: blocked during the empty-team bootstrap, blocked for self-send, blocked when too long, blocked for a cancel signal, error on a delivery exception
		const emptyDir = mkdtempSync(join(tmpdir(), "steward-talk-empty-"));
		const emptyRt: TestRuntime = rtOf(new StewardRuntime({ cwd: emptyDir, deliverToBoss: () => {} }));
		emptyRt.setTask("empty-team bootstrap window");
		const emptyBossTalk = createBossTalkTool(() => emptyRt as unknown as StewardRuntime);
		const draftBlocked = await callTool(emptyBossTalk, "bt1", { target: "w1", text: "start early" });
		emptyRt.stop();
		rmSync(emptyDir, { recursive: true, force: true });
		expect(draftBlocked.isError && draftBlocked.details?.status === "blocked" && textOf(draftBlocked).includes("The team is still empty"), `talk during the empty-team bootstrap window must return status=blocked: ${JSON.stringify(draftBlocked)}`).toBeTruthy();

		const bossTalk = createBossTalkTool(() => runtime as unknown as StewardRuntime);

		const selfBlocked = await callTool(bossTalk, "bt2", { target: "boss", text: "talking to myself" });
		expect(selfBlocked.isError && selfBlocked.details?.status === "blocked" && textOf(selfBlocked).includes("to yourself"), `the boss talking to itself must return status=blocked: ${JSON.stringify(selfBlocked)}`).toBeTruthy();

		const overlongBlocked = await callTool(bossTalk, "bt3", { target: "w1", text: "z".repeat(401) });
		expect(overlongBlocked.isError && overlongBlocked.details?.status === "blocked" && textOf(overlongBlocked).includes("too long"), `overlong talk must return status=blocked: ${JSON.stringify(overlongBlocked)}`).toBeTruthy();

		const crossBlocked = await callTool(bossTalk, "bt-cross", { target: "w1", text: "ask directly, bypassing the manager" });
		expect(crossBlocked.isError && crossBlocked.details?.status === "blocked" && textOf(crossBlocked).includes("Wade(m_fix)"), `with a sitting manager, boss talk to a subordinate should be blocked and point at the sitting manager: ${JSON.stringify(crossBlocked)}`).toBeTruthy();

		const abortCtrl = new AbortController();
		runtime.pool.insert = () => new Promise(() => {});
		const pendingCall = callTool(bossTalk, "bt4", { target: "m_fix", text: "wait for cancel" }, { signal: abortCtrl.signal });
		abortCtrl.abort();
		const abortedRes = await pendingCall;
		expect(abortedRes.isError && abortedRes.details?.status === "blocked" && textOf(abortedRes).includes("was cancelled"), `a cancel-signal abort should return status=blocked: ${JSON.stringify(abortedRes)}`).toBeTruthy();

		vizEvents.length = 0;
		runtime.pool.insert = async () => { throw new Error("rack pipe broken"); };
		const errRes = await callTool(bossTalk, "bt5", { target: "m_fix", text: "test a delivery error" });
		expect(errRes.isError && errRes.details?.status === "error" && textOf(errRes).includes("rack pipe broken"), `a low-level delivery error must return status=error instead of being swallowed: ${JSON.stringify(errRes)}`).toBeTruthy();
		expect(vizEvents.length, `a failed delivery must not emit a fake viz bubble: ${JSON.stringify(vizEvents)}`).toBe(0);

		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/lifecycle: cross-department review↔fix collaboration, parallel activation guarding against AB-BA deadlock, and the report(done)→finish_task loop", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-tm-abba-"));
	try {
		buildSampleTeam(dir);
		const bossMsgs: string[] = [];
		const inserted: Array<{ name: string; text: string }> = [];
		const holdRev = deferred<void>();
		const holdFix = deferred<void>();
		const runtime: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, deliverToBoss: (text) => { bossMsgs.push(text); } }));
		runtime.pool.runTask = async (name) => {
			if (name === "m_rev") await holdRev.promise;
			if (name === "m_fix") await holdFix.promise;
			return { status: "done", text: "turn ended" };
		};
		// Aborting a turn really ends it: the settlement waits for the aborted round to settle its usage, so the mock must resolve its gate on abort.
		runtime.pool.abort = async (name: string) => {
			if (name === "m_fix") holdFix.resolve();
			else holdRev.resolve();
		};
		const said: Array<{ name: string; text: string }> = [];
		runtime.pool.insert = async (name, text) => {
			inserted.push({ name, text });
			return "";
		};
		runtime.pool.say = async (name, text) => {
			said.push({ name, text });
		};
		runtime.start();
		const handler = runtime.pool.eventHandlers[0]!;

		// 1) boss creates task t1 for the review department manager Lao Chen (Lao Chen goes into running/wait, occupying the head-of-queue slot)
		const t1 = await runtime.createTask("m_rev", "review the theme-toggle issue and coordinate the fix");
		await new Promise((resolve) => setImmediate(resolve));

		// 2) Lao Chen cross-department create_task for the fix department manager Lao Zhou (R38)
		handler("m_rev", {
			kind: "delegate",
			requestId: "create_task-1",
			generation: 1,
			target: "m_fix",
			task: "fix the R38 palette cache not rebuilding",
		});
		await new Promise((resolve) => setTimeout(resolve, 20));
		const fixTasks = runtime.assignedTasksOf("m_fix");
		expect(fixTasks.length === 1 && fixTasks[0]!.assigner === "m_rev", `the fix manager should receive the task dispatched by Reed: ${JSON.stringify(fixTasks)}`).toBeTruthy();
		const t2Id = fixTasks[0]!.taskId;

		// 3) AB-BA deadlock prevention: with Lao Zhou also running, Lao Zhou create_tasks back to the running Lao Chen
		// Non-writing roles activate in parallel, never wedged on the serial taskQueues!
		handler("m_fix", {
			kind: "delegate",
			requestId: "create_task-2",
			generation: 1,
			target: "m_rev",
			task: "retest the R38 boundary cases",
		});
		await new Promise((resolve) => setTimeout(resolve, 20));
		const revTasks = runtime.assignedTasksOf("m_rev");
		expect(revTasks.length, `the review manager, a non-writing role, should activate both tasks at once instead of queueing, actual: ${revTasks.length}`).toBe(2);
		expect(inserted.some((m) => m.name === "m_rev" && m.text.includes(`New task ${revTasks[1]!.taskId}`)), `a parallel new task should wake Reed immediately via insert: ${JSON.stringify(inserted)}`).toBeTruthy();

		// 4) Lao Zhou submits for review via report(kind="done", taskId=t2Id): routed precisely to Lao Chen (never escalated to boss!)
		handler("m_fix", {
			kind: "report",
			generation: 1,
			taskId: t2Id,
			reportKind: "done",
			escalate: false,
			text: "Conclusion: palette cache fixed\nVerification: pnpm unit passes",
		});
		await new Promise((resolve) => setImmediate(resolve));
		expect(bossMsgs.length, `a submission on a task Reed dispatched must not disturb the boss directly: ${JSON.stringify(bossMsgs)}`).toBe(0);
		expect(inserted.some((m) => m.name === "m_rev" && m.text.includes(`[report/done from Wade] (task ${t2Id})`) && m.text.includes(`finish_task({ taskId: "${t2Id}" })`)), `Reed should receive the submission report with a finish_task hint: ${JSON.stringify(inserted)}`).toBeTruthy();
		expect(runtime.memberContextOf("m_fix")!.state.includes("pending_review"), "after submission Wade\'s state block should mark that task pending_review").toBeTruthy();

		// 5) Lao Chen first sends it back with rework_task (no settle, wakes Lao Zhou at once)
		handler("m_rev", {
			kind: "rework_task",
			requestId: "rework-1",
			generation: 1,
			taskId: t2Id,
			text: "add a dark-mode toggle assertion",
		});
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(inserted.some((m) => m.name === "m_fix" && m.text.includes("[rework from Reed]") && m.text.includes("dark-mode toggle assertion")), `Reed\'s rework_task should reach Wade immediately: ${JSON.stringify(inserted)}`).toBeTruthy();
		expect(runtime.assignedTasksOf("m_fix").some((t) => t.taskId === t2Id && t.state === "active"), "a rework_task rejection should keep the task and reactivate it as active").toBeTruthy();

		// 6) Lao Chen confirms it and calls finish_task t2Id -> removed from Lao Zhou's state block and re-anchored to idle
		handler("m_rev", {
			kind: "finish_task",
			requestId: "finish_task-1",
			generation: 1,
			taskId: t2Id,
			outcome: "done",
			summary: "R38 fix accepted",
		});
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(runtime.assignedTasksOf("m_fix").length, "after finish_task, Wade\'s ticket should be removed").toBe(0);
		expect(runtime.memberContextOf("m_fix")!.state.includes("No tasks for now; you may stay idle."), `after Wade closes, the state block should fall back to idle: ${runtime.memberContextOf("m_fix")!.state}`).toBeTruthy();
		expect(said.some((m) => m.name === "m_fix" && m.text.includes(`Task ${t2Id}`) && m.text.includes("was settled by")), `Wade should receive a silent closure notice (pool.say without waking an idle turn): ${JSON.stringify(said)}`).toBeTruthy();
		expect(!inserted.some((m) => m.name === "m_fix" && m.text.includes(`Task ${t2Id}`) && m.text.includes("was settled by")), `a done closure notice must not wake members via pool.insert: ${JSON.stringify(inserted)}`).toBeTruthy();

		// Clean up the in-flight mock task
		expect(t1.taskId, "t1 is valid").toBeTruthy();
		holdRev.resolve();
		holdFix.resolve();
		await runtime.settlePending(2000);
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/fallback: when a member ends its turn without report(done), the fallback forwards to the assigner and reminds about finish_task", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-tm-fallback-"));
	try {
		buildSampleTeam(dir);
		const bossMsgs: string[] = [];
		const runtime: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, deliverToBoss: (text) => { bossMsgs.push(text); } }));
		runtime.pool.runTask = async () => ({ status: "done", text: "Conclusion: I fixed it but forgot to call report" });
		runtime.pool.insert = async () => "";

		const task = await runtime.createTask("w1", "fix a small typo");
		await runtime.settlePending(2000);
		expect(bossMsgs.some((m) => m.includes(task.taskId) && m.includes("is not settled yet") && m.includes(`finish_task({ taskId: "${task.taskId}" })`)), `the fallback receipt should prompt the boss to call finish_task: ${JSON.stringify(bossMsgs)}`).toBeTruthy();
		const activeTasks = runtime.assignedTasksOf("w1");
		expect(activeTasks.length === 1 && activeTasks[0]!.state === "pending_review", "after the fallback the task should enter pending_review awaiting its superior").toBeTruthy();
		const fin = await runtime.finishTask("boss", task.taskId, { outcome: "done" });
		expect(fin.ok && runtime.assignedTasksOf("w1").length === 0, "the task should be cleared after the boss calls finish_task").toBeTruthy();
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/redact: a failed turn\'s lastReportText must be redacted before persisting (idempotently) while the real reason is kept", async () => {
	const { dir } = freshProject("tm-fail-redact");
	buildSampleTeam(dir);
	const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, deliverToBoss: () => {} }));
	const bearer = "ghp_abcdefghij1234567890";
	// A failing outcome's error flows from the host into the ledger: feed an unmasked error straight into the execution pipeline to verify the on-disk fallback.
	rt.pool.runTask = async () => ({ status: "failed", text: "", error: `upstream 401: Authorization: Bearer ${bearer}` });
	rt.pool.insert = async () => "";
	try {
		const task = await rt.createTask("w1", "upstream call failed");
		await rt.settlePending(3000);
		const { readTaskLedger } = __load3;
		const row = readTaskLedger(stewardPaths(dir)).get(task.taskId);
		const last = row?.lastReportText ?? "";
		expect(last.includes("[REDACTED]"), `the failure body should keep the redaction marker: ${last}`).toBeTruthy();
		expect(!last.includes(bearer), `the failure body must not carry the raw credential: ${last}`).toBeTruthy();
		expect(last.includes("upstream 401"), `the real error reason must be kept: ${last}`).toBeTruthy();
		expect(row?.state, `a failed terminal state should still enter pending_review: ${row?.state}`).toBe("pending_review");
	} finally {
		rt.stop();
	}
});
