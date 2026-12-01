import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	LiveContext,
	ROLE_TOOLS,
	StewardRuntime,
	assert,
	authorize,
	check,
	hireMembers,
	injectModule,
	load,
	loadTeam,
	root,
	saveTeam,
	stewardPaths,
	writeBoard,
} from "./lib/context.mjs";

const { buildMemberState, visibleTeamMembersFor, MEMBER_TASK_MAX_CHARS } = injectModule;

function buildSampleTeam(dir) {
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "m_rev", codename: "老陈", role: "manager", department: "审查部" },
		{ name: "r1", codename: "林清", role: "reviewer", department: "审查部" },
		{ name: "m_fix", codename: "老周", role: "manager", department: "修复部" },
		{ name: "w1", codename: "阿岩", role: "worker", department: "修复部" },
		{ name: "w2", codename: "阿青", role: "worker", department: "修复部" },
		{ name: "d1", codename: "知微", role: "planner", department: "" },
		{ name: "d2", codename: "苏明", role: "worker", department: "" },
	]);
	saveTeam(paths, team);
	return { paths, team };
}

await check("task-model/state：成员 [STEWARD ACTIVE] 按角色可见性隔离，空任务显式提示 idle，超长任务落盘", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-tm-state-"));
	try {
		const { paths, team } = buildSampleTeam(dir);
		writeBoard(paths, "共享黑板：只改主题切换缓存，不改公共 API");

		// 1) 部门普通成员：只见 boss + 本部门，不见外部门与 [PLAN]
		const w1Vis = visibleTeamMembersFor(team.members.w1, team);
		const w1Team = [...w1Vis.peers, ...w1Vis.otherManagers].map((m) => m.name).sort();
		assert(w1Team.join(",") === "m_fix,w1,w2", `修复部成员可见团队错了：${w1Team.join(",")}`);
		const w1Idle = buildMemberState({
			member: team.members.w1,
			team,
			statuses: [],
			board: "共享黑板：只改主题切换缓存",
			tasks: [],
			bossState: "waiting",
		});
		assert(w1Idle.state.includes("[BOARD]") && w1Idle.state.includes("只改主题切换缓存"), "状态块应包含最新 [BOARD]");
		assert(!w1Idle.state.includes("[PLAN]"), "非 boss 成员状态块不应包含 [PLAN]");
		assert(w1Idle.state.includes("boss") && w1Idle.state.includes("老周") && w1Idle.state.includes("阿青"), "修复部成员应看见 boss、本部长与本部门同事");
		assert(!w1Idle.state.includes("老陈") && !w1Idle.state.includes("林清") && !w1Idle.state.includes("知微"), `普通部门成员不应看见外部门或直属成员：${w1Idle.state}`);
		assert(w1Idle.state.includes("暂时无任务，可保持空闲（idle）。"), `空任务应显式写明可 idle：${w1Idle.state}`);

		// 2) 部门部长：见 boss + 本部门 + 其他所有部门现任部长（不含外部门普通成员与直属普通成员）
		const mFixVis = visibleTeamMembersFor(team.members.m_fix, team);
		const mFixTeam = [...mFixVis.peers, ...mFixVis.otherManagers].map((m) => m.name).sort();
		assert(mFixTeam.join(",") === "m_fix,m_rev,w1,w2", `修复部部长可见团队错了：${mFixTeam.join(",")}`);
		const mFixState = buildMemberState({
			member: team.members.m_fix,
			team,
			statuses: [],
			tasks: [],
			bossState: "idle",
		});
		assert(mFixState.state.includes("老陈") && !mFixState.state.includes("林清"), "部长应可见其他部长但不可见外部门普通成员");

		// 3) 直属 boss 成员：见 boss + 其他直属同事 + 所有部门现任部长（不含各部门普通成员）
		const d1Vis = visibleTeamMembersFor(team.members.d1, team);
		const d1Team = [...d1Vis.peers, ...d1Vis.otherManagers].map((m) => m.name).sort();
		assert(d1Team.join(",") === "d1,d2,m_fix,m_rev", `直属成员可见团队错了：${d1Team.join(",")}`);
		const d1State = buildMemberState({
			member: team.members.d1,
			team,
			statuses: [],
			tasks: [],
			bossState: "running",
		});
		assert(d1State.state.includes("老陈") && d1State.state.includes("老周") && d1State.state.includes("苏明"), "直属成员应看见各部长与直属同事");
		assert(!d1State.state.includes("阿岩") && !d1State.state.includes("林清"), "直属成员不应看见部门内普通成员");

		// 4) 超长任务正文落盘到 .pi/steward/tasks/<taskId>.md 并在 [TASKS] 截断指路
		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		runtime.pool.runTask = async () => ({ status: "done", text: "ok" });
		const huge = "超长任务说明。".repeat(Math.ceil((MEMBER_TASK_MAX_CHARS + 400) / 7));
		const res = await runtime.createTask("w1", huge);
		await runtime.settlePending(2000);
		const spilledPath = join(paths.root, "tasks", `${res.taskId}.md`);
		assert(existsSync(spilledPath) && readFileSync(spilledPath, "utf8") === huge, "超长任务应完整落盘到 tasks/<taskId>.md");
		const w1Ctx = runtime.memberContextOf("w1").state;
		assert(w1Ctx.includes(`.pi/steward/tasks/${res.taskId}.md`), `状态块应给出超长任务全文路径：${w1Ctx}`);
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("task-model/reanchor：状态块单块重锚、run 内冻结保缓存、写黑板同步全员", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-tm-reanchor-"));
	try {
		const { paths } = buildSampleTeam(dir);
		const pushed = [];
		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		const origSetContext = runtime.pool.setContext.bind(runtime.pool);
		runtime.pool.setContext = async (member, ctx) => {
			pushed.push({ member, state: ctx.state, reanchor: Boolean(ctx.reanchor) });
			return origSetContext(member, ctx);
		};
		runtime.pool.runTask = async () => ({ status: "done", text: "已完成" });
		runtime.pool.insert = async () => "";

		// LiveContext 单块重锚验证：初始锚定 → run 内冻结 → reanchor 删老插新
		const live = new LiveContext();
		const msg = (role, text) => ({ role, content: text });
		const m1 = [msg("user", "[from boss]\n新增任务 t-1（详情见下方最新状态块 [TASKS]）")];
		const out1 = live.apply("w1", m1, { state: "[STEWARD ACTIVE]\n[TASKS]\n- t-1", scope: "s1", reanchor: true });
		assert(out1.filter((m) => m.customType === "steward-context").length === 1, "上下文中只准存在 1 个状态块");
		assert(out1.at(-1)?.customType === "steward-context", "首次应锚定在最新消息尾部");

		// 同一轮工具调用期间不传 reanchor：旧位置冻结，不追尾，命中 prompt cache
		const m2 = [...m1, msg("assistant", "reading"), msg("user", "next tool")];
		const out2 = live.apply("w1", m2, { state: "[STEWARD ACTIVE]\n[TASKS]\n- t-1", scope: "s1", reanchor: false });
		assert(out2.filter((m) => m.customType === "steward-context").length === 1, "冻结期间仍保持单块");
		assert(out2[1]?.customType === "steward-context" && out2.at(-1)?.customType !== "steward-context", "同轮冻结应留在原锚点不追尾");

		// 新任务到达 reanchor=true：删老块并在最新位置插入新块
		const m3 = [...m2, msg("user", "[from boss]\n新增任务 t-2（详情见下方最新状态块 [TASKS]）")];
		const out3 = live.apply("w1", m3, { state: "[STEWARD ACTIVE]\n[TASKS]\n- t-1\n- t-2", scope: "s2", reanchor: true });
		assert(out3.filter((m) => m.customType === "steward-context").length === 1, "重锚后旧块必须被删除，只留 1 个最新块");
		assert(out3.at(-1)?.customType === "steward-context" && out3.at(-1).content.includes("t-2"), "新块必须落在最新尾部");

		// boss 修改 board 自动广播给全员状态块，无需在 create_task 里重复传 board
		runtime.writeBoard("黑板 v2：优先修 R38");
		await new Promise((resolve) => setImmediate(resolve));
		assert(pushed.some((p) => p.member === "w1" && p.state.includes("黑板 v2：优先修 R38")), "修改黑板应自动同步给修复部成员");
		assert(pushed.some((p) => p.member === "m_rev" && p.state.includes("黑板 v2：优先修 R38")), "修改黑板应自动同步给审查部部长");

		// 派活后 finish_task 移除任务并重锚为 idle 提示
		const t = await runtime.createTask("w1", "修复 R38 palette 缓存");
		await runtime.settlePending(2000);
		assert(runtime.memberContextOf("w1").state.includes(t.taskId), "派活后任务应在 w1 状态块中");
		const fin = await runtime.finishTask("boss", t.taskId, "done", "已验收");
		assert(fin.ok, `boss 结单应成功：${fin.message}`);
		const afterFinish = runtime.memberContextOf("w1").state;
		const tasksSection = afterFinish.split("[TASKS]")[1] ?? "";
		assert(
			afterFinish.includes("tasks=0") && !tasksSection.includes(t.taskId) && tasksSection.includes("暂时无任务，可保持空闲（idle）。"),
			`结单后应从 [TASKS] 删除该任务并恢复 idle 提示：${afterFinish}`,
		);
		assert(existsSync(join(paths.reports, `${t.taskId}.md`)), "finish_task 应确保报告已落盘");
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("task-model/authz：create_task / finish_task / talk 完整权限矩阵（含直属 boss 成员约束）", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-tm-authz-"));
	try {
		const { team } = buildSampleTeam(dir);

		// 角色工具集检查：全角色均有 talk，只有 manager 有 create_task / finish_task
		for (const role of ["worker", "reviewer", "planner", "manager"]) {
			assert(ROLE_TOOLS[role].includes("talk"), `${role} 应拥有 talk 工具`);
		}
		assert(ROLE_TOOLS.manager.includes("create_task") && ROLE_TOOLS.manager.includes("finish_task"), "manager 应有 create_task 和 finish_task");
		for (const role of ["worker", "reviewer", "planner"]) {
			assert(!ROLE_TOOLS[role].includes("create_task") && !ROLE_TOOLS[role].includes("finish_task"), `${role} 不应拥有 create_task / finish_task`);
		}

		// talk 权限：boss → 全员
		assert(authorize(team, { from: "boss", action: "talk", target: "w1" }).ok, "boss 可 talk 任意成员");
		assert(authorize(team, { from: "boss", action: "talk", target: "d1" }).ok, "boss 可 talk 直属成员");

		// talk 权限：部长 → boss + 本部门 + 其他部长；禁止外部门普通成员与直属普通成员
		assert(authorize(team, { from: "m_rev", action: "talk", target: "boss" }).ok, "部长可 talk boss");
		assert(authorize(team, { from: "m_rev", action: "talk", target: "r1" }).ok, "部长可 talk 本部门成员");
		assert(authorize(team, { from: "m_rev", action: "talk", target: "m_fix" }).ok, "部长可 talk 其他部门部长");
		assert(!authorize(team, { from: "m_rev", action: "talk", target: "w1" }).ok, "部长禁止 talk 外部门普通成员");

		// talk 权限：直属 boss 成员 → boss + 所有部门现任部长 + 其他直属同事；禁止部门普通成员
		assert(authorize(team, { from: "d1", action: "talk", target: "boss" }).ok, "直属成员可 talk boss");
		assert(authorize(team, { from: "d1", action: "talk", target: "m_rev" }).ok, "直属成员可 talk 审查部部长");
		assert(authorize(team, { from: "d1", action: "talk", target: "m_fix" }).ok, "直属成员可 talk 修复部部长");
		assert(authorize(team, { from: "d1", action: "talk", target: "d2" }).ok, "直属成员可 talk 其他直属同事");
		assert(!authorize(team, { from: "d1", action: "talk", target: "w1" }).ok, "直属成员禁止直接 talk 部门普通成员");

		// talk 权限：部门普通成员 → 本部门同事 + 本部门部长；严禁 talk boss 与外部门
		assert(authorize(team, { from: "w1", action: "talk", target: "w2" }).ok, "部门成员可 talk 本部门同事");
		assert(authorize(team, { from: "w1", action: "talk", target: "m_fix" }).ok, "部门成员可 talk 本部门部长");
		assert(!authorize(team, { from: "w1", action: "talk", target: "boss" }).ok, "部门成员严禁 talk boss");
		assert(!authorize(team, { from: "r1", action: "talk", target: "boss" }).ok, "部门内 reviewer 也严禁 talk boss（越级走 report）");
		assert(!authorize(team, { from: "w1", action: "talk", target: "m_rev" }).ok, "部门成员禁止 talk 外部门部长");
		assert(!authorize(team, { from: "w1", action: "talk", target: "r1" }).ok, "部门成员禁止 talk 外部门普通成员");

		// create_task 权限：boss → 全员；部长 → 本部门 + 其他现任部长；直属与普通成员一律拒绝
		assert(authorize(team, { from: "boss", action: "create_task", target: "m_rev" }).ok, "boss 可给部长 create_task");
		assert(authorize(team, { from: "m_rev", action: "create_task", target: "r1" }).ok, "部长可给本部门 create_task");
		assert(authorize(team, { from: "m_rev", action: "create_task", target: "m_fix" }).ok, "部长可给其他部门现任部长 create_task");
		assert(!authorize(team, { from: "m_rev", action: "create_task", target: "boss" }).ok, "部长不可给 boss create_task");
		assert(!authorize(team, { from: "m_rev", action: "create_task", target: "w1" }).ok, "部长不可跨部直接给外部门普通成员 create_task");
		assert(!authorize(team, { from: "d1", action: "create_task", target: "m_fix" }).ok, "直属成员暂时无 create_task 权限");
		assert(!authorize(team, { from: "w1", action: "create_task", target: "w2" }).ok, "普通成员无 create_task 权限");

		// finish_task 权限：boss 或派活本人可结单，其余拒绝
		assert(authorize(team, { from: "boss", action: "finish_task", assigner: "m_rev" }).ok, "boss 可结单任意任务");
		assert(authorize(team, { from: "m_rev", action: "finish_task", assigner: "m_rev" }).ok, "派活部长可结单自己派出的任务");
		assert(!authorize(team, { from: "m_fix", action: "finish_task", assigner: "m_rev" }).ok, "非派活部长不可结单他人派出的任务");
		assert(!authorize(team, { from: "d1", action: "finish_task", assigner: "d1" }).ok, "直属非部长成员无 finish_task 权限");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("task-model/tool-docs：角色差异化 talk/report 描述与 worker 极端严重越级抄送部长", async () => {
	const { createTalkTool } = await load("tools/member/talk.js");
	const { createReportTool } = await load("tools/member/report.js");

	const mgrTalk = createTalkTool(1, "manager", "审查部", () => true);
	const directTalk = createTalkTool(1, "planner", "", () => true);
	const deptTalk = createTalkTool(1, "worker", "修复部", () => true);
	assert(mgrTalk.description.includes("其他部门的现任部长"), `部长 talk 描述应写明可联系其他部长：${mgrTalk.description}`);
	assert(directTalk.description.includes("boss 直属成员") && directTalk.description.includes("所有部门的现任部长"), `直属 talk 描述应写明权限：${directTalk.description}`);
	assert(deptTalk.description.includes("修复部") && deptTalk.description.includes("严禁直接 talk boss"), `部门成员 talk 描述应禁 talk boss：${deptTalk.description}`);

	// 部门普通 worker 越级 report 校验
	const emitted = [];
	const workerReport = createReportTool(1, "worker", "修复部", (ev) => { emitted.push(ev); return true; });
	const refused1 = await workerReport.execute("c1", { text: "小问题", to: "boss" });
	assert(refused1.isError && emitted.length === 0, "普通 worker 不带 critical+reason 越级 report boss 必须被拒");
	const refused2 = await workerReport.execute("c2", { text: "严重问题", to: "boss", severity: "critical" });
	assert(refused2.isError && emitted.length === 0, "缺少 reason 时越级仍必须被拒");
	const okEsc = await workerReport.execute("c3", { text: "数据损坏风险", to: "boss", severity: "critical", reason: "部长失联且可能丢数据" });
	assert(!okEsc.isError && emitted.length === 1 && emitted[0].escalate === true && emitted[0].severity === "critical", "critical+reason 越级应放行");

	// runtime 投递：放行到 boss 并抄送本部门在岗部长
	const dir = mkdtempSync(join(tmpdir(), "steward-tm-esc-"));
	try {
		buildSampleTeam(dir);
		const bossMsgs = [];
		const memberMsgs = [];
		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: (text) => bossMsgs.push(text) });
		runtime.pool.insert = async (name, text) => { memberMsgs.push({ name, text }); return ""; };
		runtime.start();
		const handler = runtime.pool.eventHandlers[0];
		handler("w1", emitted[0]);
		await new Promise((resolve) => setImmediate(resolve));
		assert(bossMsgs.some((m) => m.includes("数据损坏风险") && m.includes("部长失联且可能丢数据")), `boss 应收到紧急越级上报：${JSON.stringify(bossMsgs)}`);
		assert(memberMsgs.some((m) => m.name === "m_fix" && m.text.includes("抄送") && m.text.includes("数据损坏风险")), `本部门部长应收到抄送：${JSON.stringify(memberMsgs)}`);
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("task-model/lifecycle：审查部↔修复部跨部协作、并行激活防 AB-BA 死锁与 report(done)→finish_task 闭环", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-tm-abba-"));
	try {
		buildSampleTeam(dir);
		const bossMsgs = [];
		const inserted = [];
		const holdRev = Promise.withResolvers();
		const holdFix = Promise.withResolvers();
		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: (text) => bossMsgs.push(text) });
		runtime.pool.runTask = async (name) => {
			if (name === "m_rev") await holdRev.promise;
			if (name === "m_fix") await holdFix.promise;
			return { status: "done", text: "回合结束" };
		};
		runtime.pool.insert = async (name, text) => {
			inserted.push({ name, text });
			return "";
		};
		runtime.start();
		const handler = runtime.pool.eventHandlers[0];

		// 1) boss 给审查部部长老陈建任务 t1（老陈进入 running/wait 状态，占住首单执行）
		const t1 = await runtime.createTask("m_rev", "审查主题切换问题并协调修复");
		await new Promise((resolve) => setImmediate(resolve));

		// 2) 老陈跨部门给修复部部长老周 create_task (R38)
		handler("m_rev", {
			kind: "delegate",
			requestId: "create_task-1",
			generation: 1,
			target: "m_fix",
			task: "修复 R38 palette 缓存不重建",
		});
		await new Promise((resolve) => setTimeout(resolve, 20));
		const fixTasks = runtime.assignedTasksOf("m_fix");
		assert(fixTasks.length === 1 && fixTasks[0].assigner === "m_rev", `修复部部长应收到老陈派出的任务：${JSON.stringify(fixTasks)}`);
		const t2Id = fixTasks[0].taskId;

		// 3) AB-BA 防死锁：老周也在 running 时，老周再反向给正在 running 的老陈 create_task
		// 非写角色并行激活，绝不堵死在串行 taskQueues 上！
		handler("m_fix", {
			kind: "delegate",
			requestId: "create_task-2",
			generation: 1,
			target: "m_rev",
			task: "请复测 R38 边界用例",
		});
		await new Promise((resolve) => setTimeout(resolve, 20));
		const revTasks = runtime.assignedTasksOf("m_rev");
		assert(revTasks.length === 2, `审查部部长作为非写角色应同时激活两条任务而非阻塞排队，实际：${revTasks.length}`);
		assert(
			inserted.some((m) => m.name === "m_rev" && m.text.includes(`新增任务 ${revTasks[1].taskId}`)),
			`并行新任务应立刻通过 insert 唤醒老陈：${JSON.stringify(inserted)}`,
		);

		// 4) 老周通过 report(kind="done", taskId=t2Id) 提交验收：精准路由给老陈（不越级进 boss！）
		handler("m_fix", {
			kind: "report",
			generation: 1,
			taskId: t2Id,
			reportKind: "done",
			escalate: false,
			text: "结论：已修好 palette 缓存\n验证：pnpm unit 通过",
		});
		await new Promise((resolve) => setImmediate(resolve));
		assert(bossMsgs.length === 0, `老陈派出的任务交卷不应直接打扰 boss：${JSON.stringify(bossMsgs)}`);
		assert(
			inserted.some((m) => m.name === "m_rev" && m.text.includes(`[report/done from 老周] (task ${t2Id})`) && m.text.includes(`finish_task({ taskId: "${t2Id}" })`)),
			`老陈应收到带 finish_task 提示的交卷报告：${JSON.stringify(inserted)}`,
		);
		assert(runtime.memberContextOf("m_fix").state.includes("pending_review"), "交卷后老周状态块该任务应标为 pending_review");

		// 5) 老陈先用 talk 打回修改（不结单、立刻唤醒老周）
		handler("m_rev", {
			kind: "talk",
			requestId: "talk-1",
			generation: 1,
			target: "m_fix",
			text: "请补一条暗色模式切换断言",
		});
		await new Promise((resolve) => setTimeout(resolve, 20));
		assert(
			inserted.some((m) => m.name === "m_fix" && m.text.includes("[talk from 老陈]") && m.text.includes("暗色模式切换断言")),
			`老陈 talk 应立即送达老周：${JSON.stringify(inserted)}`,
		);
		assert(runtime.assignedTasksOf("m_fix").some((t) => t.taskId === t2Id), "talk 打回不应删除任务");

		// 6) 老陈确认无误，调用 finish_task 结单 t2Id → 从老周状态块删除并重锚为 idle
		handler("m_rev", {
			kind: "finish_task",
			requestId: "finish_task-1",
			generation: 1,
			taskId: t2Id,
			outcome: "done",
			summary: "R38 修复已验收通过",
		});
		await new Promise((resolve) => setTimeout(resolve, 20));
		assert(runtime.assignedTasksOf("m_fix").length === 0, "finish_task 后老周的该任务应已移除");
		assert(
			runtime.memberContextOf("m_fix").state.includes("暂时无任务，可保持空闲（idle）。"),
			`老周结单后状态块应切回 idle：${runtime.memberContextOf("m_fix").state}`,
		);
		assert(
			inserted.some((m) => m.name === "m_fix" && m.text.includes(`任务 ${t2Id}`) && m.text.includes("验收结单")),
			`老周应收到结单通知：${JSON.stringify(inserted)}`,
		);

		// 清理在途 mock 任务
		assert(t1.taskId, "t1 有效");
		holdRev.resolve();
		holdFix.resolve();
		await runtime.settlePending(2000);
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("task-model/fallback：成员未调 report(done) 结束回合时自动兜底转派活人并提醒 finish_task", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-tm-fallback-"));
	try {
		buildSampleTeam(dir);
		const bossMsgs = [];
		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: (text) => bossMsgs.push(text) });
		runtime.pool.runTask = async () => ({ status: "done", text: "结论：我改好了但忘了调 report" });
		runtime.pool.insert = async () => "";

		const task = await runtime.createTask("w1", "修复一个小错字");
		await runtime.settlePending(2000);
		assert(
			bossMsgs.some((m) => m.includes(task.taskId) && m.includes("尚未结单") && m.includes(`finish_task({ taskId: "${task.taskId}" })`)),
			`兜底回执应提示 boss 调用 finish_task：${JSON.stringify(bossMsgs)}`,
		);
		const activeTasks = runtime.assignedTasksOf("w1");
		assert(activeTasks.length === 1 && activeTasks[0].state === "pending_review", "兜底后任务应进入 pending_review 等待上级结单");
		const fin = await runtime.finishTask("boss", task.taskId, "done");
		assert(fin.ok && runtime.assignedTasksOf("w1").length === 0, "boss 调 finish_task 后应清除任务");
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("task-model/rack-strip-types：src/rack/rack.ts 在 Node --experimental-strip-types 模式下能直接启动并应答 hello", async () => {
	const child = spawn(
		process.execPath,
		["--experimental-strip-types", "--no-warnings", join(root, "src/rack/rack.ts")],
		{ cwd: root, stdio: ["pipe", "pipe", "pipe"] },
	);
	let stderr = "";
	child.stderr.setEncoding("utf8");
	child.stderr.on("data", (chunk) => { stderr += chunk; });
	try {
		const reply = await new Promise((resolve, reject) => {
			let buf = "";
			const timer = setTimeout(() => reject(new Error(`rack hello timeout; stderr=${stderr}`)), 10_000);
			child.stdout.setEncoding("utf8");
			child.stdout.on("data", (chunk) => {
				buf += chunk;
				const idx = buf.indexOf("\n");
				if (idx >= 0) {
					clearTimeout(timer);
					try { resolve(JSON.parse(buf.slice(0, idx))); } catch (err) { reject(err); }
				}
			});
			child.once("exit", (code, signal) => {
				clearTimeout(timer);
				reject(new Error(`rack exited early (code=${code}, signal=${signal}); stderr=${stderr}`));
			});
			child.stdin.write(`${JSON.stringify({ id: "h1", type: "hello" })}\n`);
		});
		assert(reply.ok === true && typeof reply.data?.pid === "number", `rack hello 应返回有效 pid：${JSON.stringify(reply)}`);
	} finally {
		child.kill("SIGTERM");
	}
});
