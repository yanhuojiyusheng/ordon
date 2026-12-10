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


it("task-model/state：成员 [STEWARD ACTIVE] 按角色可见性隔离，空任务显式提示 idle，超长任务落盘", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-tm-state-"));
	try {
		const { paths, team } = buildSampleTeam(dir);
		writeBoard(paths, "共享黑板：只改主题切换缓存，不改公共 API");

		// 1) Ordinary department member: sees boss + its own department, not other departments, not [PLAN]
		const w1Vis = visibleTeamMembersFor(team.members.w1!, team);
		const w1Team = [...w1Vis.peers, ...w1Vis.otherManagers].map((m) => m.name).sort();
		expect(w1Team.join(","), `修复部成员可见团队错了：${w1Team.join(",")}`).toBe("m_fix,w1,w2");
		const w1Idle = buildMemberState({
			member: team.members.w1!,
			team,
			statuses: [],
			board: "共享黑板：只改主题切换缓存",
			tasks: [],
			bossState: "waiting",
		});
		expect(w1Idle.state.includes("[BOARD]") && w1Idle.state.includes("只改主题切换缓存"), "状态块应包含最新 [BOARD]").toBeTruthy();
		expect(!w1Idle.state.includes("[PLAN]"), "非 boss 成员状态块不应包含 [PLAN]").toBeTruthy();
		expect(w1Idle.state.includes("boss") && w1Idle.state.includes("老周") && w1Idle.state.includes("阿青"), "修复部成员应看见 boss、本部长与本部门同事").toBeTruthy();
		expect(!w1Idle.state.includes("老陈") && !w1Idle.state.includes("林清") && !w1Idle.state.includes("知微"), `普通部门成员不应看见外部门或直属成员：${w1Idle.state}`).toBeTruthy();
		expect(w1Idle.state.includes("No tasks for now; you may stay idle."), `空任务应显式写明可 idle：${w1Idle.state}`).toBeTruthy();

		// 2) Department manager: sees boss + its department + every other department's sitting manager (not other departments' ordinary members, not its own direct reports)
		const mFixVis = visibleTeamMembersFor(team.members.m_fix!, team);
		const mFixTeam = [...mFixVis.peers, ...mFixVis.otherManagers].map((m) => m.name).sort();
		expect(mFixTeam.join(","), `修复部部长可见团队错了：${mFixTeam.join(",")}`).toBe("m_fix,m_rev,w1,w2");
		const mFixState = buildMemberState({
			member: team.members.m_fix!,
			team,
			statuses: [],
			tasks: [],
			bossState: "idle",
		});
		expect(mFixState.state.includes("老陈") && !mFixState.state.includes("林清"), "部长应可见其他部长但不可见外部门普通成员").toBeTruthy();

		// 3) Member reporting to boss directly: sees boss + other direct colleagues + every department's sitting manager (no department ordinary members)
		const d1Vis = visibleTeamMembersFor(team.members.d1!, team);
		const d1Team = [...d1Vis.peers, ...d1Vis.otherManagers].map((m) => m.name).sort();
		expect(d1Team.join(","), `直属成员可见团队错了：${d1Team.join(",")}`).toBe("d1,d2,m_fix,m_rev");
		const d1State = buildMemberState({
			member: team.members.d1!,
			team,
			statuses: [],
			tasks: [],
			bossState: "running",
		});
		expect(d1State.state.includes("老陈") && d1State.state.includes("老周") && d1State.state.includes("苏明"), "直属成员应看见各部长与直属同事").toBeTruthy();
		expect(!d1State.state.includes("阿岩") && !d1State.state.includes("林清"), "直属成员不应看见部门内普通成员").toBeTruthy();

		// 4) An over-long task body is persisted to .pi/steward/tasks/<taskId>.md; while active [TASKS] truncates and points there, and after pending_review it collapses to a one-line summary
		const runtime: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, deliverToBoss: () => {} }));
		const hold = deferred<void>();
		const entered = deferred<void>();
		runtime.pool.runTask = async () => {
			entered.resolve();
			await hold.promise;
			return { status: "done", text: "ok" };
		};
		const huge = "超长任务说明。".repeat(Math.ceil((MEMBER_TASK_MAX_CHARS + 400) / 7));
		const res = await runtime.createTask("w1", huge);
		await entered.promise;
		const spilledPath = join(paths.root, "tasks", `${res.taskId}.md`);
		expect(existsSync(spilledPath) && readFileSync(spilledPath, "utf8") === huge, "超长任务应完整落盘到 tasks/<taskId>.md").toBeTruthy();
		const w1ActiveCtx = runtime.memberContextOf("w1")!.state;
		// The pointer must be the real absolute path of **this team's** state dir: a project-root-relative
		// `.pi/steward/...` is unreadable inside an isolated checkout and, under a named team, would point at another team.
		const spilledHint = taskBodyFile(paths, res.taskId);
		expect(w1ActiveCtx.includes(`get_task({ taskId: "${res.taskId}" })`) && w1ActiveCtx.includes(`read ${spilledHint}`), `active 状态块应给出 get_task 与全文绝对路径 ${spilledHint}：${w1ActiveCtx}`).toBeTruthy();
		hold.resolve();
		await runtime.settlePending(2000);
		const w1ReviewCtx = runtime.memberContextOf("w1")!.state;
		const w1ReviewTasks = w1ReviewCtx.split("[TASKS")[1] ?? "";
		expect(w1ReviewTasks.includes(`Pending review [pending_review]: ${res.taskId}`) && !w1ReviewTasks.includes("超长任务说明。"), `pending_review 后 [TASKS] 应折叠为单行摘要不再重复灌正文：${w1ReviewCtx}`).toBeTruthy();
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/reanchor：状态块单块重锚、run 内冻结保缓存、写黑板同步全员", async () => {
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
		runtime.pool.runTask = async () => ({ status: "done", text: "已完成" });
		runtime.pool.insert = async () => "";

		// LiveContext single-block re-anchor: initial anchor -> frozen during the run -> reanchor deletes the old block and inserts a new one
		const live = new LiveContext();
		type ChatMsg = { role: "user" | "assistant"; content: string };
		const blockOf = (m: ChatMsg | LiveMessage): string | undefined => (m as { customType?: string }).customType;
		const msg = (role: ChatMsg["role"], text: string): ChatMsg => ({ role, content: text });
		const m1 = [msg("user", "[from boss]\nNew task t-1 (details in the latest [TASKS] state block below)")];
		const out1 = live.apply("w1", m1, { state: "[STEWARD ACTIVE]\n[TASKS]\n- t-1", scope: "s1", reanchor: true });
		expect(out1.filter((m) => blockOf(m) === "steward-context").length, "上下文中只准存在 1 个状态块").toBe(1);
		expect(blockOf(out1.at(-1)!), "首次应锚定在最新消息尾部").toBe("steward-context");

		// No reanchor during tool calls in the same turn: the old position stays frozen, nothing appended at the tail, so the prompt cache hits
		const m2 = [...m1, msg("assistant", "reading"), msg("user", "next tool")];
		const out2 = live.apply("w1", m2, { state: "[STEWARD ACTIVE]\n[TASKS]\n- t-1", scope: "s1", reanchor: false });
		expect(out2.filter((m) => blockOf(m) === "steward-context").length, "冻结期间仍保持单块").toBe(1);
		expect(blockOf(out2[1]!) === "steward-context" && blockOf(out2.at(-1)!) !== "steward-context", "同轮冻结应留在原锚点不追尾").toBeTruthy();

		// A new task arrives with reanchor=true: delete the old block and insert a new one at the latest position
		const m3 = [...m2, msg("user", "[from boss]\nNew task t-2 (details in the latest [TASKS] state block below)")];
		const out3 = live.apply("w1", m3, { state: "[STEWARD ACTIVE]\n[TASKS]\n- t-1\n- t-2", scope: "s2", reanchor: true });
		expect(out3.filter((m) => blockOf(m) === "steward-context").length, "重锚后旧块必须被删除，只留 1 个最新块").toBe(1);
		expect(blockOf(out3.at(-1)!) === "steward-context" && (out3.at(-1) as LiveMessage).content.includes("t-2"), "新块必须落在最新尾部").toBeTruthy();

		// A boss root-board edit syncs automatically to Boss-direct members and sitting L1 managers (not ordinary department workers); a department-board edit syncs to that department's staff.
		runtime.writeBoard("黑板 v2：优先修 R38");
		await new Promise((resolve) => setImmediate(resolve));
		expect(pushed.some((p) => p.member === "m_fix" && !p.reanchor && p.state.includes("黑板 v2：优先修 R38")), "修改根黑板应以非强重锚方式同步给修复部部长").toBeTruthy();
		expect(pushed.some((p) => p.member === "m_rev" && !p.reanchor && p.state.includes("黑板 v2：优先修 R38")), "修改根黑板应以非强重锚方式同步给审查部部长").toBeTruthy();
		expect(!pushed.some((p) => p.member === "w1"), "修改根黑板不应直推给部门普通成员 w1").toBeTruthy();
		runtime.writeDepartmentBoard("修复部", "修复部黑板：优先修 R38");
		await new Promise((resolve) => setImmediate(resolve));
		expect(pushed.some((p) => p.member === "w1" && !p.reanchor && p.state.includes("修复部黑板：优先修 R38")), "修改本部门黑板应以非强重锚方式同步给修复部成员 w1").toBeTruthy();

		// After dispatch, finish_task removes the task and re-anchors to the idle hint
		const t = await runtime.createTask("w1", "修复 R38 palette 缓存");
		await runtime.settlePending(2000);
		expect(runtime.memberContextOf("w1")!.state.includes(t.taskId), "派活后任务应在 w1 状态块中").toBeTruthy();
		const fin = await runtime.finishTask("boss", t.taskId, { outcome: "done", summary: "已验收" });
		expect(fin.ok, `boss 结单应成功：${fin.message}`).toBeTruthy();
		const afterFinish = runtime.memberContextOf("w1")!.state;
		const tasksSection = afterFinish.split("[TASKS]")[1] ?? "";
		expect(afterFinish.includes("tasks=0") && !tasksSection.includes(t.taskId) && tasksSection.includes("No tasks for now; you may stay idle."), `结单后应从 [TASKS] 删除该任务并恢复 idle 提示：${afterFinish}`).toBeTruthy();
		expect(existsSync(join(paths.reports, `${t.taskId}.md`)), "finish_task 应确保报告已落盘").toBeTruthy();
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/authz：create_task / finish_task / talk 完整权限矩阵（含直属 boss 成员约束）", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-tm-authz-"));
	try {
		const { team } = buildSampleTeam(dir);

		// Role tool-set check: every role has talk and get_task, only manager has create_task / finish_task
		for (const role of ["worker", "reviewer", "planner", "manager"] as const) {
			expect(ROLE_TOOLS[role].includes("talk"), `${role} 应拥有 talk 工具`).toBeTruthy();
			expect(ROLE_TOOLS[role].includes("get_task"), `${role} 应拥有 get_task 工具`).toBeTruthy();
		}
		expect(ROLE_TOOLS.manager.includes("create_task") && ROLE_TOOLS.manager.includes("finish_task"), "manager 应有 create_task 和 finish_task").toBeTruthy();
		for (const role of ["worker", "reviewer", "planner"] as const) {
			expect(!ROLE_TOOLS[role].includes("create_task") && !ROLE_TOOLS[role].includes("finish_task"), `${role} 不应拥有 create_task / finish_task`).toBeTruthy();
		}

		// talk permission: boss -> everyone
		expect(authorize(team, { from: "boss", action: "talk", target: "w1" }).ok, "boss 可 talk 任意成员").toBeTruthy();
		expect(authorize(team, { from: "boss", action: "talk", target: "d1" }).ok, "boss 可 talk 直属成员").toBeTruthy();

		// talk permission: manager -> boss + its department + other managers; other departments' ordinary members and its own direct reports are forbidden
		expect(authorize(team, { from: "m_rev", action: "talk", target: "boss" }).ok, "部长可 talk boss").toBeTruthy();
		expect(authorize(team, { from: "m_rev", action: "talk", target: "r1" }).ok, "部长可 talk 本部门成员").toBeTruthy();
		expect(authorize(team, { from: "m_rev", action: "talk", target: "m_fix" }).ok, "部长可 talk 其他部门部长").toBeTruthy();
		expect(!authorize(team, { from: "m_rev", action: "talk", target: "w1" }).ok, "部长禁止 talk 外部门普通成员").toBeTruthy();

		// talk permission: a member reporting to boss directly -> boss + every department's sitting manager + other direct colleagues; department ordinary members are forbidden
		expect(authorize(team, { from: "d1", action: "talk", target: "boss" }).ok, "直属成员可 talk boss").toBeTruthy();
		expect(authorize(team, { from: "d1", action: "talk", target: "m_rev" }).ok, "直属成员可 talk 审查部部长").toBeTruthy();
		expect(authorize(team, { from: "d1", action: "talk", target: "m_fix" }).ok, "直属成员可 talk 修复部部长").toBeTruthy();
		expect(authorize(team, { from: "d1", action: "talk", target: "d2" }).ok, "直属成员可 talk 其他直属同事").toBeTruthy();
		expect(!authorize(team, { from: "d1", action: "talk", target: "w1" }).ok, "直属成员禁止直接 talk 部门普通成员").toBeTruthy();

		// talk permission: department ordinary member -> department colleagues + department manager; talking to boss and other departments is strictly forbidden
		expect(authorize(team, { from: "w1", action: "talk", target: "w2" }).ok, "部门成员可 talk 本部门同事").toBeTruthy();
		expect(authorize(team, { from: "w1", action: "talk", target: "m_fix" }).ok, "部门成员可 talk 本部门部长").toBeTruthy();
		expect(!authorize(team, { from: "w1", action: "talk", target: "boss" }).ok, "部门成员严禁 talk boss").toBeTruthy();
		expect(!authorize(team, { from: "r1", action: "talk", target: "boss" }).ok, "部门内 reviewer 也严禁 talk boss（越级走 report）").toBeTruthy();
		expect(!authorize(team, { from: "w1", action: "talk", target: "m_rev" }).ok, "部门成员禁止 talk 外部门部长").toBeTruthy();
		expect(!authorize(team, { from: "w1", action: "talk", target: "r1" }).ok, "部门成员禁止 talk 外部门普通成员").toBeTruthy();

		// create_task permission: boss -> everyone; manager -> its department + other sitting managers; direct reports and ordinary members are always refused
		expect(authorize(team, { from: "boss", action: "create_task", target: "m_rev" }).ok, "boss 可给部长 create_task").toBeTruthy();
		expect(authorize(team, { from: "m_rev", action: "create_task", target: "r1" }).ok, "部长可给本部门 create_task").toBeTruthy();
		expect(authorize(team, { from: "m_rev", action: "create_task", target: "m_fix" }).ok, "部长可给其他部门现任部长 create_task").toBeTruthy();
		expect(!authorize(team, { from: "m_rev", action: "create_task", target: "boss" }).ok, "部长不可给 boss create_task").toBeTruthy();
		expect(!authorize(team, { from: "m_rev", action: "create_task", target: "w1" }).ok, "部长不可跨部直接给外部门普通成员 create_task").toBeTruthy();
		expect(!authorize(team, { from: "d1", action: "create_task", target: "m_fix" }).ok, "直属成员暂时无 create_task 权限").toBeTruthy();
		expect(!authorize(team, { from: "w1", action: "create_task", target: "w2" }).ok, "普通成员无 create_task 权限").toBeTruthy();

		// finish_task permission: boss or the dispatcher may settle, everyone else is refused
		expect(authorize(team, { from: "boss", action: "finish_task", assigner: "m_rev" }).ok, "boss 可结单任意任务").toBeTruthy();
		expect(authorize(team, { from: "m_rev", action: "finish_task", assigner: "m_rev" }).ok, "派活部长可结单自己派出的任务").toBeTruthy();
		expect(!authorize(team, { from: "m_fix", action: "finish_task", assigner: "m_rev" }).ok, "非派活部长不可结单他人派出的任务").toBeTruthy();
		expect(!authorize(team, { from: "d1", action: "finish_task", assigner: "d1" }).ok, "直属非部长成员无 finish_task 权限").toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/tool-docs：角色差异化 talk/report 描述与 worker 极端严重越级抄送部长", async () => {
	const { createTalkTool: createBossTalkTool } = __load0;
	const { createTalkTool } = __load1;
	const { createReportTool } = __load2;

	const mgrTalk = createTalkTool(1, "manager", "审查部", () => true);
	const directTalk = createTalkTool(1, "planner", "", () => true);
	const talkEmitted: RackEvent[] = [];
	const deptTalk = createTalkTool(1, "worker", "修复部", (ev: RackEvent) => { talkEmitted.push(ev); return true; });
	expect(/direct sub-department managers|直接子部门部长/.test(mgrTalk.description) && /sibling managers|兄弟部长/.test(mgrTalk.description), `部长 talk 描述应写明树形部门联系范围：${mgrTalk.description}`).toBeTruthy();
	expect(/boss-direct members|boss 直属成员/.test(directTalk.description) && /sitting manager of a top-level department|一级部门现任部长/.test(directTalk.description), `直属 talk 描述应写明权限：${directTalk.description}`).toBeTruthy();
	expect(deptTalk.description.includes("修复部") && /must never talk to boss directly|严禁直接 talk boss/.test(deptTalk.description), `部门成员 talk 描述应禁 talk boss：${deptTalk.description}`).toBeTruthy();

	// member talk length and visible-character guard rails
	const emptyMemberTalk = await callTool(deptTalk, "mt1", { target: "m_fix", text: "\u200b\u200d" });
	expect(emptyMemberTalk.isError && talkEmitted.length === 0, "member talk 纯零宽字符必须拦截").toBeTruthy();
	const longMemberTalk = await callTool(deptTalk, "mt2", { target: "m_fix", text: "长".repeat(401) });
	expect(longMemberTalk.isError && talkEmitted.length === 0, "member talk 超过 400 字必须拦截").toBeTruthy();

	// Escalated report validation for a department ordinary worker
	const emitted: ReportEvent[] = [];
	const workerReport = createReportTool(1, "worker", "修复部", (ev: RackEvent) => { emitted.push(ev as ReportEvent); return true; });
	const refused1 = await callTool(workerReport, "c1", { text: "小问题", kind: "blocker", to: "boss" });
	expect(refused1.isError && emitted.length === 0, "普通 worker 不带 critical+reason 越级 report boss 必须被拒").toBeTruthy();
	const refused2 = await callTool(workerReport, "c2", { text: "严重问题", kind: "blocker", to: "boss", severity: "critical" });
	expect(refused2.isError && emitted.length === 0, "缺少 reason 时越级仍必须被拒").toBeTruthy();
	const okEsc = await callTool(workerReport, "c3", { text: "数据损坏风险", kind: "blocker", to: "boss", severity: "critical", reason: "部长失联且可能丢数据" });
	expect(!okEsc.isError && emitted.length === 1 && emitted[0]!.escalate === true && emitted[0]!.severity === "critical", "critical+reason 越级应放行").toBeTruthy();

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
		expect(bossMsgs.some((m) => m.includes("数据损坏风险") && m.includes("部长失联且可能丢数据")), `boss 应收到紧急越级上报：${JSON.stringify(bossMsgs)}`).toBeTruthy();
		expect(memberMsgs.some((m) => m.name === "m_fix" && m.text.includes("[cc") && m.text.includes("数据损坏风险")), `本部门部长应收到抄送：${JSON.stringify(memberMsgs)}`).toBeTruthy();

		// The manager-side handleMemberReworkTask bridge passes taskId through: a non-existent taskId must be intercepted and answered to the manager
		memberMsgs.length = 0;
		handler("m_fix", { kind: "rework_task", requestId: "req-m-rework", generation: 1, taskId: "t-missing-mgr", text: "补改一处" });
		await new Promise((resolve) => setImmediate(resolve));
		expect(memberMsgs.some((m) => m.name === "m_fix" && m.text.includes("t-missing-mgr")), `部长 rework_task 的不存在 taskId 应透传并拦截：${JSON.stringify(memberMsgs)}`).toBeTruthy();

		// boss talk: blocked during the empty-team bootstrap, blocked for self-send, blocked when too long, blocked for a cancel signal, error on a delivery exception
		const emptyDir = mkdtempSync(join(tmpdir(), "steward-talk-empty-"));
		const emptyRt: TestRuntime = rtOf(new StewardRuntime({ cwd: emptyDir, deliverToBoss: () => {} }));
		emptyRt.setTask("空团队首建期");
		const emptyBossTalk = createBossTalkTool(() => emptyRt as unknown as StewardRuntime);
		const draftBlocked = await callTool(emptyBossTalk, "bt1", { target: "w1", text: "提前开工" });
		emptyRt.stop();
		rmSync(emptyDir, { recursive: true, force: true });
		expect(draftBlocked.isError && draftBlocked.details?.status === "blocked" && textOf(draftBlocked).includes("The team is still empty"), `空团队首建期 talk 必须返回 status=blocked：${JSON.stringify(draftBlocked)}`).toBeTruthy();

		const bossTalk = createBossTalkTool(() => runtime as unknown as StewardRuntime);

		const selfBlocked = await callTool(bossTalk, "bt2", { target: "boss", text: "自言自语" });
		expect(selfBlocked.isError && selfBlocked.details?.status === "blocked" && textOf(selfBlocked).includes("to yourself"), `boss 自发自收必须返回 status=blocked：${JSON.stringify(selfBlocked)}`).toBeTruthy();

		const overlongBlocked = await callTool(bossTalk, "bt3", { target: "w1", text: "超".repeat(401) });
		expect(overlongBlocked.isError && overlongBlocked.details?.status === "blocked" && textOf(overlongBlocked).includes("too long"), `超长 talk 必须返回 status=blocked：${JSON.stringify(overlongBlocked)}`).toBeTruthy();

		const crossBlocked = await callTool(bossTalk, "bt-cross", { target: "w1", text: "绕过部长直接问" });
		expect(crossBlocked.isError && crossBlocked.details?.status === "blocked" && textOf(crossBlocked).includes("老周(m_fix)"), `有在任部长时 Boss 直接 talk 下级成员应被拦截并指路现任部长：${JSON.stringify(crossBlocked)}`).toBeTruthy();

		const abortCtrl = new AbortController();
		runtime.pool.insert = () => new Promise(() => {});
		const pendingCall = callTool(bossTalk, "bt4", { target: "m_fix", text: "等取消" }, { signal: abortCtrl.signal });
		abortCtrl.abort();
		const abortedRes = await pendingCall;
		expect(abortedRes.isError && abortedRes.details?.status === "blocked" && textOf(abortedRes).includes("was cancelled"), `取消信号中断应返回 status=blocked：${JSON.stringify(abortedRes)}`).toBeTruthy();

		vizEvents.length = 0;
		runtime.pool.insert = async () => { throw new Error("rack pipe broken"); };
		const errRes = await callTool(bossTalk, "bt5", { target: "m_fix", text: "测投递报错" });
		expect(errRes.isError && errRes.details?.status === "error" && textOf(errRes).includes("rack pipe broken"), `底层投递异常必须返回 status=error 而非静默吞掉：${JSON.stringify(errRes)}`).toBeTruthy();
		expect(vizEvents.length, `投递失败不应发出虚假的 viz 气泡：${JSON.stringify(vizEvents)}`).toBe(0);

		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/lifecycle：审查部↔修复部跨部协作、并行激活防 AB-BA 死锁与 report(done)→finish_task 闭环", async () => {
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
			return { status: "done", text: "回合结束" };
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
		const t1 = await runtime.createTask("m_rev", "审查主题切换问题并协调修复");
		await new Promise((resolve) => setImmediate(resolve));

		// 2) Lao Chen cross-department create_task for the fix department manager Lao Zhou (R38)
		handler("m_rev", {
			kind: "delegate",
			requestId: "create_task-1",
			generation: 1,
			target: "m_fix",
			task: "修复 R38 palette 缓存不重建",
		});
		await new Promise((resolve) => setTimeout(resolve, 20));
		const fixTasks = runtime.assignedTasksOf("m_fix");
		expect(fixTasks.length === 1 && fixTasks[0]!.assigner === "m_rev", `修复部部长应收到老陈派出的任务：${JSON.stringify(fixTasks)}`).toBeTruthy();
		const t2Id = fixTasks[0]!.taskId;

		// 3) AB-BA deadlock prevention: with Lao Zhou also running, Lao Zhou create_tasks back to the running Lao Chen
		// Non-writing roles activate in parallel, never wedged on the serial taskQueues!
		handler("m_fix", {
			kind: "delegate",
			requestId: "create_task-2",
			generation: 1,
			target: "m_rev",
			task: "请复测 R38 边界用例",
		});
		await new Promise((resolve) => setTimeout(resolve, 20));
		const revTasks = runtime.assignedTasksOf("m_rev");
		expect(revTasks.length, `审查部部长作为非写角色应同时激活两条任务而非阻塞排队，实际：${revTasks.length}`).toBe(2);
		expect(inserted.some((m) => m.name === "m_rev" && m.text.includes(`New task ${revTasks[1]!.taskId}`)), `并行新任务应立刻通过 insert 唤醒老陈：${JSON.stringify(inserted)}`).toBeTruthy();

		// 4) Lao Zhou submits for review via report(kind="done", taskId=t2Id): routed precisely to Lao Chen (never escalated to boss!)
		handler("m_fix", {
			kind: "report",
			generation: 1,
			taskId: t2Id,
			reportKind: "done",
			escalate: false,
			text: "结论：已修好 palette 缓存\n验证：pnpm unit 通过",
		});
		await new Promise((resolve) => setImmediate(resolve));
		expect(bossMsgs.length, `老陈派出的任务交卷不应直接打扰 boss：${JSON.stringify(bossMsgs)}`).toBe(0);
		expect(inserted.some((m) => m.name === "m_rev" && m.text.includes(`[report/done from 老周] (task ${t2Id})`) && m.text.includes(`finish_task({ taskId: "${t2Id}" })`)), `老陈应收到带 finish_task 提示的交卷报告：${JSON.stringify(inserted)}`).toBeTruthy();
		expect(runtime.memberContextOf("m_fix")!.state.includes("pending_review"), "交卷后老周状态块该任务应标为 pending_review").toBeTruthy();

		// 5) Lao Chen first sends it back with rework_task (no settle, wakes Lao Zhou at once)
		handler("m_rev", {
			kind: "rework_task",
			requestId: "rework-1",
			generation: 1,
			taskId: t2Id,
			text: "请补一条暗色模式切换断言",
		});
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(inserted.some((m) => m.name === "m_fix" && m.text.includes("[rework from 老陈]") && m.text.includes("暗色模式切换断言")), `老陈 rework_task 应立即送达老周：${JSON.stringify(inserted)}`).toBeTruthy();
		expect(runtime.assignedTasksOf("m_fix").some((t) => t.taskId === t2Id && t.state === "active"), "rework_task 打回应保留任务并重激活为 active").toBeTruthy();

		// 6) Lao Chen confirms it and calls finish_task t2Id -> removed from Lao Zhou's state block and re-anchored to idle
		handler("m_rev", {
			kind: "finish_task",
			requestId: "finish_task-1",
			generation: 1,
			taskId: t2Id,
			outcome: "done",
			summary: "R38 修复已验收通过",
		});
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(runtime.assignedTasksOf("m_fix").length, "finish_task 后老周的该任务应已移除").toBe(0);
		expect(runtime.memberContextOf("m_fix")!.state.includes("No tasks for now; you may stay idle."), `老周结单后状态块应切回 idle：${runtime.memberContextOf("m_fix")!.state}`).toBeTruthy();
		expect(said.some((m) => m.name === "m_fix" && m.text.includes(`Task ${t2Id}`) && m.text.includes("was settled by")), `老周应收到静默结单通知（pool.say 不唤醒空跑）：${JSON.stringify(said)}`).toBeTruthy();
		expect(!inserted.some((m) => m.name === "m_fix" && m.text.includes(`Task ${t2Id}`) && m.text.includes("was settled by")), `done 结单通知不得通过 pool.insert 唤醒成员：${JSON.stringify(inserted)}`).toBeTruthy();

		// Clean up the in-flight mock task
		expect(t1.taskId, "t1 有效").toBeTruthy();
		holdRev.resolve();
		holdFix.resolve();
		await runtime.settlePending(2000);
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/fallback：成员未调 report(done) 结束回合时自动兜底转派活人并提醒 finish_task", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-tm-fallback-"));
	try {
		buildSampleTeam(dir);
		const bossMsgs: string[] = [];
		const runtime: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, deliverToBoss: (text) => { bossMsgs.push(text); } }));
		runtime.pool.runTask = async () => ({ status: "done", text: "结论：我改好了但忘了调 report" });
		runtime.pool.insert = async () => "";

		const task = await runtime.createTask("w1", "修复一个小错字");
		await runtime.settlePending(2000);
		expect(bossMsgs.some((m) => m.includes(task.taskId) && m.includes("is not settled yet") && m.includes(`finish_task({ taskId: "${task.taskId}" })`)), `兜底回执应提示 boss 调用 finish_task：${JSON.stringify(bossMsgs)}`).toBeTruthy();
		const activeTasks = runtime.assignedTasksOf("w1");
		expect(activeTasks.length === 1 && activeTasks[0]!.state === "pending_review", "兜底后任务应进入 pending_review 等待上级结单").toBeTruthy();
		const fin = await runtime.finishTask("boss", task.taskId, { outcome: "done" });
		expect(fin.ok && runtime.assignedTasksOf("w1").length === 0, "boss 调 finish_task 后应清除任务").toBeTruthy();
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/redact：失败回合的 lastReportText 落盘前必须脱敏（幂等），真实原因保留", async () => {
	const { dir } = freshProject("tm-fail-redact");
	buildSampleTeam(dir);
	const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, deliverToBoss: () => {} }));
	const bearer = "ghp_abcdefghij1234567890";
	// A failing outcome's error flows from the host into the ledger: feed an unmasked error straight into the execution pipeline to verify the on-disk fallback.
	rt.pool.runTask = async () => ({ status: "failed", text: "", error: `上游 401: Authorization: Bearer ${bearer}` });
	rt.pool.insert = async () => "";
	try {
		const task = await rt.createTask("w1", "调上游失败");
		await rt.settlePending(3000);
		const { readTaskLedger } = __load3;
		const row = readTaskLedger(stewardPaths(dir)).get(task.taskId);
		const last = row?.lastReportText ?? "";
		expect(last.includes("[REDACTED]"), `失败正文应留脱敏标记：${last}`).toBeTruthy();
		expect(!last.includes(bearer), `失败正文不得带原文凭据：${last}`).toBeTruthy();
		expect(last.includes("上游 401"), `真实错误原因必须保留：${last}`).toBeTruthy();
		expect(row?.state, `失败终局仍应进 pending_review：${row?.state}`).toBe("pending_review");
	} finally {
		rt.stop();
	}
});
