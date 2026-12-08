import { execFileSync, spawn, spawnSync } from "node:child_process";
import { accessSync, chmodSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import {
	LiveContext,
	ROLE_TOOLS,
	StewardRuntime,
	assert,
	authorize,
	buildDir,
	check,
	ensureDirs,
	freshProject,
	handoverModule,
	hireMembers,
	hostModule,
	injectModule,
	load,
	loadTeam,
	root,
	waitForChildFile,
	saveTeam,
	skip,
	stewardPaths,
	createTeamDir,
	notesFile,
	taskBodyFile,
	taskBodyHint,
	writeBoard,
} from "./lib/context.mjs";

const { buildMemberState, visibleTeamMembersFor, MEMBER_TASK_MAX_CHARS, MEMBER_NOTES_MAX_CHARS, BOARD_MAX_CHARS } = injectModule;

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

/**
 * 排空待办：搭乘单（`insert` 只投一条触发消息的并行工单）现在会续跑成独立回合，
 * 而 `settlePending` 只等调用那一刻在跑的回合，新排上的回合要再等一轮，所以循环到 pending 清空。
 */
async function drainPending(runtime, rounds = 6, timeoutMs = 3000) {
	for (let i = 0; i < rounds && runtime.pending.size > 0; i += 1) await runtime.settlePending(timeoutMs);
	return runtime.pending.size;
}

/** 断言某次调用必须抛错，且报错文案命中给定正则（拒绝必须传到调用方，不能被 fire-and-forget 吞掉）。 */
async function assertRejects(fn, pattern, message) {
	let error;
	try {
		await fn();
	} catch (caught) {
		error = caught;
	}
	assert(error !== undefined, message ?? `应抛出 ${pattern.toString()}，实际没有抛错（拒绝被吞掉了）`);
	assert(pattern.test(error.message), `报错文案不符，期望 ${pattern.toString()}，实际 ${JSON.stringify(error.message)}`);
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

		// 4) 超长任务正文落盘到 .pi/steward/tasks/<taskId>.md；active 时在 [TASKS] 截断指路，pending_review 后自动折叠为单行摘要
		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		const hold = Promise.withResolvers();
		const entered = Promise.withResolvers();
		runtime.pool.runTask = async () => {
			entered.resolve();
			await hold.promise;
			return { status: "done", text: "ok" };
		};
		const huge = "超长任务说明。".repeat(Math.ceil((MEMBER_TASK_MAX_CHARS + 400) / 7));
		const res = await runtime.createTask("w1", huge);
		await entered.promise;
		const spilledPath = join(paths.root, "tasks", `${res.taskId}.md`);
		assert(existsSync(spilledPath) && readFileSync(spilledPath, "utf8") === huge, "超长任务应完整落盘到 tasks/<taskId>.md");
		const w1ActiveCtx = runtime.memberContextOf("w1").state;
		// 指路必须指向**本团队**状态目录的真实绝对路径：隔离 checkout 里相对项目根的
		// `.pi/steward/...` 读不到，命名团队下还会指到别的团队。
		const spilledHint = taskBodyFile(paths, res.taskId);
		assert(w1ActiveCtx.includes(`get_task({ taskId: "${res.taskId}" })`) && w1ActiveCtx.includes(`read ${spilledHint}`),
			`active 状态块应给出 get_task 与全文绝对路径 ${spilledHint}：${w1ActiveCtx}`);
		hold.resolve();
		await runtime.settlePending(2000);
		const w1ReviewCtx = runtime.memberContextOf("w1").state;
		const w1ReviewTasks = w1ReviewCtx.split("[TASKS")[1] ?? "";
		assert(w1ReviewTasks.includes(`Pending review [pending_review]: ${res.taskId}`) && !w1ReviewTasks.includes("超长任务说明。"),
			`pending_review 后 [TASKS] 应折叠为单行摘要不再重复灌正文：${w1ReviewCtx}`);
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

		// boss 修改 board 自动广播给全员状态块（不强推 reanchor，由成员侧 lazyScope 搭便车或下次派活同步），无需在 create_task 里重复传 board
		runtime.writeBoard("黑板 v2：优先修 R38");
		await new Promise((resolve) => setImmediate(resolve));
		assert(pushed.some((p) => p.member === "w1" && !p.reanchor && p.state.includes("黑板 v2：优先修 R38")), "修改黑板应以非强重锚方式同步给修复部成员");
		assert(pushed.some((p) => p.member === "m_rev" && !p.reanchor && p.state.includes("黑板 v2：优先修 R38")), "修改黑板应以非强重锚方式同步给审查部部长");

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

		// 角色工具集检查：全角色均有 talk 与 get_task，只有 manager 有 create_task / finish_task
		for (const role of ["worker", "reviewer", "planner", "manager"]) {
			assert(ROLE_TOOLS[role].includes("talk"), `${role} 应拥有 talk 工具`);
			assert(ROLE_TOOLS[role].includes("get_task"), `${role} 应拥有 get_task 工具`);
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
	const { createTalkTool: createBossTalkTool } = await load("tools/boss/talk.js");
	const { createTalkTool } = await load("tools/member/talk.js");
	const { createReportTool } = await load("tools/member/report.js");

	const mgrTalk = createTalkTool(1, "manager", "审查部", () => true);
	const directTalk = createTalkTool(1, "planner", "", () => true);
	const talkEmitted = [];
	const deptTalk = createTalkTool(1, "worker", "修复部", (ev) => { talkEmitted.push(ev); return true; });
	assert(mgrTalk.description.includes("直接子部门部长") && mgrTalk.description.includes("兄弟部长"), `部长 talk 描述应写明树形部门联系范围：${mgrTalk.description}`);
	assert(directTalk.description.includes("boss 直属成员") && directTalk.description.includes("一级部门现任部长"), `直属 talk 描述应写明权限：${directTalk.description}`);
	assert(deptTalk.description.includes("修复部") && deptTalk.description.includes("严禁直接 talk boss"), `部门成员 talk 描述应禁 talk boss：${deptTalk.description}`);

	// member talk 长度与可见字符护栏
	const emptyMemberTalk = await deptTalk.execute("mt1", { target: "m_fix", text: "\u200b\u200d" });
	assert(emptyMemberTalk.isError && talkEmitted.length === 0, "member talk 纯零宽字符必须拦截");
	const longMemberTalk = await deptTalk.execute("mt2", { target: "m_fix", text: "长".repeat(401) });
	assert(longMemberTalk.isError && talkEmitted.length === 0, "member talk 超过 400 字必须拦截");

	// 部门普通 worker 越级 report 校验
	const emitted = [];
	const workerReport = createReportTool(1, "worker", "修复部", (ev) => { emitted.push(ev); return true; });
	const refused1 = await workerReport.execute("c1", { text: "小问题", kind: "blocker", to: "boss" });
	assert(refused1.isError && emitted.length === 0, "普通 worker 不带 critical+reason 越级 report boss 必须被拒");
	const refused2 = await workerReport.execute("c2", { text: "严重问题", kind: "blocker", to: "boss", severity: "critical" });
	assert(refused2.isError && emitted.length === 0, "缺少 reason 时越级仍必须被拒");
	const okEsc = await workerReport.execute("c3", { text: "数据损坏风险", kind: "blocker", to: "boss", severity: "critical", reason: "部长失联且可能丢数据" });
	assert(!okEsc.isError && emitted.length === 1 && emitted[0].escalate === true && emitted[0].severity === "critical", "critical+reason 越级应放行");

	// runtime 投递：放行到 boss 并抄送本部门在岗部长 + boss talk 门禁/信号/错误分态
	const dir = mkdtempSync(join(tmpdir(), "steward-tm-esc-"));
	try {
		buildSampleTeam(dir);
		const bossMsgs = [];
		const memberMsgs = [];
		const vizEvents = [];
		const runtime = new StewardRuntime({
			cwd: dir,
			deliverToBoss: (text) => bossMsgs.push(text),
			onViz: (ev) => vizEvents.push(ev),
		});
		runtime.pool.insert = async (name, text) => { memberMsgs.push({ name, text }); return ""; };
		runtime.start();
		const handler = runtime.pool.eventHandlers[0];
		handler("w1", emitted[0]);
		await new Promise((resolve) => setImmediate(resolve));
		assert(bossMsgs.some((m) => m.includes("数据损坏风险") && m.includes("部长失联且可能丢数据")), `boss 应收到紧急越级上报：${JSON.stringify(bossMsgs)}`);
		assert(memberMsgs.some((m) => m.name === "m_fix" && m.text.includes("抄送") && m.text.includes("数据损坏风险")), `本部门部长应收到抄送：${JSON.stringify(memberMsgs)}`);

		// 部长侧 handleMemberReworkTask 桥接透传 taskId：传不存在的 taskId 应被拦截并回复给部长
		memberMsgs.length = 0;
		handler("m_fix", { kind: "rework_task", requestId: "req-m-rework", generation: 1, taskId: "t-missing-mgr", text: "补改一处" });
		await new Promise((resolve) => setImmediate(resolve));
		assert(memberMsgs.some((m) => m.name === "m_fix" && m.text.includes("t-missing-mgr")), `部长 rework_task 的不存在 taskId 应透传并拦截：${JSON.stringify(memberMsgs)}`);

		// boss talk：空团队首建期 blocked、自发自收 blocked、超长 blocked、取消信号 blocked、投递异常 error
		const emptyDir = mkdtempSync(join(tmpdir(), "steward-talk-empty-"));
		const emptyRt = new StewardRuntime({ cwd: emptyDir, deliverToBoss: () => {} });
		emptyRt.setTask("空团队首建期");
		const emptyBossTalk = createBossTalkTool(() => emptyRt);
		const draftBlocked = await emptyBossTalk.execute("bt1", { target: "w1", text: "提前开工" }, undefined, undefined, { cwd: emptyDir });
		emptyRt.stop();
		rmSync(emptyDir, { recursive: true, force: true });
		assert(
			draftBlocked.isError && draftBlocked.details?.status === "blocked" && draftBlocked.content[0].text.includes("团队还是空的"),
			`空团队首建期 talk 必须返回 status=blocked：${JSON.stringify(draftBlocked)}`,
		);

		const bossTalk = createBossTalkTool(() => runtime);
		const dummyCtx = { cwd: dir };

		const selfBlocked = await bossTalk.execute("bt2", { target: "boss", text: "自言自语" }, undefined, undefined, dummyCtx);
		assert(
			selfBlocked.isError && selfBlocked.details?.status === "blocked" && selfBlocked.content[0].text.includes("给自己"),
			`boss 自发自收必须返回 status=blocked：${JSON.stringify(selfBlocked)}`,
		);

		const overlongBlocked = await bossTalk.execute("bt3", { target: "w1", text: "超".repeat(401) }, undefined, undefined, dummyCtx);
		assert(
			overlongBlocked.isError && overlongBlocked.details?.status === "blocked" && overlongBlocked.content[0].text.includes("过长"),
			`超长 talk 必须返回 status=blocked：${JSON.stringify(overlongBlocked)}`,
		);

		const crossBlocked = await bossTalk.execute("bt-cross", { target: "w1", text: "绕过部长直接问" }, undefined, undefined, dummyCtx);
		assert(
			crossBlocked.isError && crossBlocked.details?.status === "blocked" && crossBlocked.content[0].text.includes("老周(m_fix)"),
			`有在任部长时 Boss 直接 talk 下级成员应被拦截并指路现任部长：${JSON.stringify(crossBlocked)}`,
		);

		const abortCtrl = new AbortController();
		runtime.pool.insert = () => new Promise(() => {});
		const pendingCall = bossTalk.execute("bt4", { target: "m_fix", text: "等取消" }, abortCtrl.signal, undefined, dummyCtx);
		abortCtrl.abort();
		const abortedRes = await pendingCall;
		assert(
			abortedRes.isError && abortedRes.details?.status === "blocked" && abortedRes.content[0].text.includes("已取消"),
			`取消信号中断应返回 status=blocked：${JSON.stringify(abortedRes)}`,
		);

		vizEvents.length = 0;
		runtime.pool.insert = async () => { throw new Error("rack pipe broken"); };
		const errRes = await bossTalk.execute("bt5", { target: "m_fix", text: "测投递报错" }, undefined, undefined, dummyCtx);
		assert(
			errRes.isError && errRes.details?.status === "error" && errRes.content[0].text.includes("rack pipe broken"),
			`底层投递异常必须返回 status=error 而非静默吞掉：${JSON.stringify(errRes)}`,
		);
		assert(vizEvents.length === 0, `投递失败不应发出虚假的 viz 气泡：${JSON.stringify(vizEvents)}`);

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
		const said = [];
		runtime.pool.insert = async (name, text) => {
			inserted.push({ name, text });
			return "";
		};
		runtime.pool.say = async (name, text) => {
			said.push({ name, text });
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

		// 5) 老陈先用 rework_task 打回修改（不结单、立刻唤醒老周）
		handler("m_rev", {
			kind: "rework_task",
			requestId: "rework-1",
			generation: 1,
			taskId: t2Id,
			text: "请补一条暗色模式切换断言",
		});
		await new Promise((resolve) => setTimeout(resolve, 20));
		assert(
			inserted.some((m) => m.name === "m_fix" && m.text.includes("[rework from 老陈]") && m.text.includes("暗色模式切换断言")),
			`老陈 rework_task 应立即送达老周：${JSON.stringify(inserted)}`,
		);
		assert(runtime.assignedTasksOf("m_fix").some((t) => t.taskId === t2Id && t.state === "active"), "rework_task 打回应保留任务并重激活为 active");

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
			said.some((m) => m.name === "m_fix" && m.text.includes(`任务 ${t2Id}`) && m.text.includes("验收结单")),
			`老周应收到静默结单通知（pool.say 不唤醒空跑）：${JSON.stringify(said)}`,
		);
		assert(
			!inserted.some((m) => m.name === "m_fix" && m.text.includes(`任务 ${t2Id}`) && m.text.includes("验收结单")),
			`done 结单通知不得通过 pool.insert 唤醒成员：${JSON.stringify(inserted)}`,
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

await check("task-model/redact：失败回合的 lastReportText 落盘前必须脱敏（幂等），真实原因保留", async () => {
	const { dir } = freshProject("tm-fail-redact");
	buildSampleTeam(dir);
	const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	const bearer = "ghp_abcdefghij1234567890";
	// 失败结局的 error 从宿主侧一路流向账本：这里直接把未脱敏报错喂给执行管道，验证落盘兜底。
	rt.pool.runTask = async () => ({ status: "failed", text: "", error: `上游 401: Authorization: Bearer ${bearer}` });
	rt.pool.insert = async () => "";
	try {
		const task = await rt.createTask("w1", "调上游失败");
		await rt.settlePending(3000);
		const { readTaskLedger } = await load("workflow/task-store.js");
		const row = readTaskLedger(stewardPaths(dir)).get(task.taskId);
		const last = row?.lastReportText ?? "";
		assert(last.includes("[REDACTED]"), `失败正文应留脱敏标记：${last}`);
		assert(!last.includes(bearer), `失败正文不得带原文凭据：${last}`);
		assert(last.includes("上游 401"), `真实错误原因必须保留：${last}`);
		assert(row?.state === "pending_review", `失败终局仍应进 pending_review：${row?.state}`);
	} finally {
		rt.stop();
	}
});

/**
 * 本机 Node 是否在**编译期**就关掉了 TypeScript 擦除（Debian/Ubuntu 仓库的 `/usr/bin/node` 即如此，
 * 强行 `--experimental-strip-types` 也只会抛 `ERR_NO_TYPESCRIPT`）。
 *
 * 只看构建期的 `node_use_amaro`，**不能**用 `process.features.typescript`：官方 Node 父进程带
 * `--no-experimental-strip-types` 时它是 `false`，但测试子进程显式加标志仍能直跑 `.ts`，按它判
 * 会把正常环境误报成跳过（静默假绿）。
 *
 * 返回 `undefined` 表示「没证据判成不支持」（照常跑断言），否则返回给用户看的跳过原因。
 * 构建字段缺失时退回一次最小子进程探针，且必须**两条同时成立**才算证据：探针非零退出 + Node
 * 自己的整行 `Error [ERR_NO_TYPESCRIPT]: Node.js is not compiled with TypeScript support`。
 * 只看 stderr 里有没有 `[ERR_NO_TYPESCRIPT]` 这个片段不行：成功子进程的启动提示、路径、或夹具
 * 自己的 `test harness: [ERR_NO_TYPESCRIPT] ignored` 都能把整条用例静默跳过（假绿）。
 */
function typeScriptStripUnsupported() {
	const amaro = process.config?.variables?.["node_use_amaro"];
	if (amaro === true) return undefined;
	if (amaro === false) return "编译期未启用 TypeScript 擦除（node_use_amaro=false）";
	const probe = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", "-e", "const answer: number = 1;"], {
		encoding: "utf8",
		timeout: 15_000,
	});
	// status 为 null（被信号打断/超时）说明不是「缺擦除能力」，不拿它当跳过理由。
	if (probe.status === null || probe.status === 0) return undefined;
	// 认 Node 的**完整报错行**：发行版 v22.22.1 实测为
	// `Error [ERR_NO_TYPESCRIPT]: Node.js is not compiled with TypeScript support`。
	if (!/^Error \[ERR_NO_TYPESCRIPT\]: Node\.js is not compiled with TypeScript support$/m.test(probe.stderr ?? "")) return undefined;
	return `构建字段 node_use_amaro 缺失，且子进程以 exit=${probe.status} 报 Error [ERR_NO_TYPESCRIPT]: Node.js is not compiled with TypeScript support`;
}

await check("task-model/rack-strip-types：src/rack/rack.ts 在 Node --experimental-strip-types 模式下能直接启动并应答 hello", async () => {
	// 发行版 Node 没有擦除能力：这不是回归，环境就直跑不了，正式计跳过而不是让整个域红。
	const unsupportedReason = typeScriptStripUnsupported();
	if (unsupportedReason) skip(`本机 Node ${process.version} ${unsupportedReason}，直跑源码 rack 必然失败`);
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

function initGitRepo(prefix) {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
	execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
	execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
	writeFileSync(join(dir, "README.md"), "init\n", "utf8");
	execFileSync("git", ["add", "-A"], { cwd: dir });
	execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
	return dir;
}

await check("task-model/bug1-cancel-abort：finish_task(cancelled) 立即中止后台回合、触发 Rack abort 并释放主目录写锁", async () => {
	// 1) 直测 RackPool.runTask：在 wait 期间 signal.abort() 必须立刻解开等待并调用 abort(name)。
	const dirPool = mkdtempSync(join(tmpdir(), "steward-bug1-pool-"));
	const pool = new hostModule.RackPool({ cwd: dirPool, rackSize: 2, sessionsDir: join(dirPool, "sessions") });
	try {
		const abortedMembers = [];
		pool.ensureMember = async () => ({ name: "rack-1", send: async () => ({}) });
		pool.abort = async (name) => { abortedMembers.push(name); };
		const ctrl = new AbortController();
		const running = pool.runTask("w1", "长时间任务", 60_000, ctrl.signal);
		await new Promise((resolve) => setTimeout(resolve, 15));
		ctrl.abort();
		const outcome = await running;
		assert(outcome.status === "failed" && outcome.error === "cancelled", `AbortSignal 应立刻以 cancelled 结束 runTask：${JSON.stringify(outcome)}`);
		assert(abortedMembers.includes("w1"), `runTask 中止时必须调用 pool.abort(w1)：${JSON.stringify(abortedMembers)}`);
	} finally {
		pool.shutdown();
		rmSync(dirPool, { recursive: true, force: true });
	}

	// 2) 端到端 runtime：取消主目录写任务后，成员回合立即结束，后续写者不再被主目录写锁卡住。
	const dir = initGitRepo("steward-bug1-rt-");
	try {
		buildSampleTeam(dir);
		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		const enteredW1 = Promise.withResolvers();
		const enteredW2 = Promise.withResolvers();
		const abortCalls = [];
		runtime.pool.abort = async (name) => { abortCalls.push(name); };
		runtime.pool.insert = async () => "";
		runtime.pool.say = async () => {};
		runtime.pool.runTask = async (name, _text, _timeout, signal) => {
			if (name === "w1") {
				enteredW1.resolve();
				await new Promise((resolve) => {
					if (signal?.aborted) resolve();
					else signal?.addEventListener("abort", resolve, { once: true });
				});
				return { status: "failed", text: "", error: "cancelled" };
			}
			enteredW2.resolve();
			return { status: "done", text: "w2 已完成" };
		};

		const t1 = await runtime.createTask("w1", "主目录长写任务");
		await enteredW1.promise;
		assert(runtime.tracker.get("w1")?.state === "running", "w1 应正在主目录运行");

		const cancelled = await runtime.finishTask("boss", t1.taskId, { outcome: "cancelled", summary: "取消不再需要" });
		assert(cancelled.ok, `finishTask(cancelled) 应成功：${JSON.stringify(cancelled)}`);
		assert(abortCalls.includes("w1"), "取消在跑任务必须显式调用 pool.abort(w1)");
		assert(runtime.tracker.get("w1")?.state === "idle", `取消返回时 w1 应已退出 running，实际 ${runtime.tracker.get("w1")?.state}`);

		// 主目录写锁已释放：此时给 w2 派主目录写任务必须立刻启动，不能卡死。
		await runtime.createTask("w2", "接棒写主目录");
		const w2Started = await Promise.race([
			enteredW2.promise.then(() => true),
			new Promise((resolve) => setTimeout(() => resolve(false), 1500)),
		]);
		assert(w2Started, "取消 w1 后主目录写锁必须释放，w2 应立即开工");
		await runtime.settlePending(2000);
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("task-model/bug2-worktree-rework：隔离任务被 talk 打回返工时重新切回原 worktree，绝不写进主目录", async () => {
	const dir = initGitRepo("steward-bug2-wt-");
	try {
		buildSampleTeam(dir);
		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		const observedDirs = [];
		const reworkDone = Promise.withResolvers();
		let round = 0;
		runtime.pool.runTask = async (name, prompt) => {
			round += 1;
			const memberDir = runtime.pool.memberDir(name);
			observedDirs.push({ round, memberDir, prompt });
			const targetDir = memberDir ?? dir;
			if (round === 1) {
				writeFileSync(join(targetDir, "round1.txt"), "v1\n", "utf8");
				return { status: "done", text: "首轮完成" };
			}
			writeFileSync(join(targetDir, "round2.txt"), "v2\n", "utf8");
			reworkDone.resolve();
			return { status: "done", text: "返工完成" };
		};

		// 首轮隔离执行
		const t1 = await runtime.createTask("w1", "隔离修改功能", undefined, undefined, { isolate: true });
		await runtime.settlePending(3000);
		const wt = runtime.worktreeOf(t1.taskId);
		assert(wt && observedDirs[0]?.memberDir === wt.path, `首轮应在 worktree 执行：${JSON.stringify(observedDirs)}`);
		assert(runtime.pool.memberDir("w1") === undefined, "首轮结束后应复位主目录以便 boss 检查");
		assert(existsSync(join(wt.path, "round1.txt")) && !existsSync(join(dir, "round1.txt")), "首轮改动只在 worktree");

		// 上级通过 rework_task 显式打回修改
		const talked = await runtime.reworkTask("boss", t1.taskId, "请补写 round2.txt");
		assert(talked.ok, `rework_task 打回应成功：${talked.message}`);
		await reworkDone.promise;
		await runtime.settlePending(3000);

		assert(observedDirs.length === 2 && observedDirs[1]?.memberDir === wt.path, `返工必须切回原 worktree 执行，实际：${JSON.stringify(observedDirs)}`);
		assert(existsSync(join(wt.path, "round2.txt")), "返工改动必须落在原 worktree 内");
		assert(!existsSync(join(dir, "round2.txt")), "返工改动绝不能写进主目录");
		assert(runtime.pool.memberDir("w1") === undefined, "返工结束后应再次释放 worktree 锁以便合并");

		const merged = runtime.mergeWorktree(t1.taskId);
		assert(merged.ok, `返工完成后应可正常合并 worktree：${merged.message}`);
		assert(existsSync(join(dir, "round1.txt")) && existsSync(join(dir, "round2.txt")), "合并后主目录应包含首轮与返工全部改动");
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("task-model/bug3-restart-pending-review：待验收任务持久落盘，重开同一会话后仍可 finish_task 结单", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-bug3-restart-"));
	try {
		buildSampleTeam(dir);
		const rt1 = new StewardRuntime({ cwd: dir, sessionId: "sess-bug3", deliverToBoss: () => {} });
		rt1.pool.runTask = async () => ({ status: "done", text: "结论：已修完等待验收" });
		const t1 = await rt1.createTask("w1", "修复接口边界");
		await rt1.settlePending(2000);
		assert(existsSync(t1.reportPath), "首轮完成应写出报告文件");
		assert(rt1.assignedTasksOf("w1")[0]?.state === "pending_review", "首轮完成应进入 pending_review");
		await rt1.stopAndWait();

		// 模拟重启同一会话：全新 StewardRuntime 实例。
		const rt2 = new StewardRuntime({ cwd: dir, sessionId: "sess-bug3", deliverToBoss: () => {} });
		rt2.pool.say = async () => {};
		rt2.pool.insert = async () => "";
		const restored = rt2.assignedTasksOf("w1");
		assert(restored.length === 1 && restored[0].taskId === t1.taskId && restored[0].state === "pending_review",
			`重启后应恢复 pending_review 任务：${JSON.stringify(restored)}`);
		assert(rt2.memberContextOf("w1").state.includes(t1.taskId), "重启后成员状态块仍应展示待验收任务");

		const fin = await rt2.finishTask("boss", t1.taskId, { outcome: "done", summary: "重启后验收通过" });
		assert(fin.ok, `重启后应可正常 finish_task 结单：${JSON.stringify(fin)}`);
		assert(rt2.assignedTasksOf("w1").length === 0, "结单后内存账本应清除该任务");
		await rt2.stopAndWait();

		// 再次重启：已结单任务不能复活。
		const rt3 = new StewardRuntime({ cwd: dir, sessionId: "sess-bug3", deliverToBoss: () => {} });
		assert(rt3.assignedTasksOf("w1").length === 0, "结单后再次重启不应复活已结单任务");
		rt3.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("task-model/bug4-concurrent-reviewer：忙碌审查员的第二条并行任务纳入 pending/wait/重载与兜底回执", async () => {
	const { readTasks } = await load("workflow/task-journal.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-bug4-conc-"));
	try {
		const { paths } = buildSampleTeam(dir);
		const bossMsgs = [];
		const holdR1 = Promise.withResolvers();
		const enteredR1 = Promise.withResolvers();
		const rt = new StewardRuntime({ cwd: dir, sessionId: "sess-bug4", deliverToBoss: (text) => bossMsgs.push(text) });
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		// 搭乘单（r1 忙碌时 insert 进来的 t2）没有自己的产出，现在会续跑成独立回合：
		// 第 0 轮是 t1 的回合，第 1 轮是 t2 自己的一轮，两轮正文必须不同才认得出归属。
		const roundTexts = ["结论：主任务 A 自己的正文", "结论：搭乘任务 B 续跑后的正文"];
		let rounds = 0;
		rt.pool.runTask = async () => {
			const index = rounds;
			rounds += 1;
			if (index === 0) enteredR1.resolve();
			await holdR1.promise;
			return { status: "done", text: roundTexts[Math.min(index, roundTexts.length - 1)] };
		};

		const t1 = await rt.createTask("r1", "审查模块 A");
		await enteredR1.promise;
		// r1 正忙时再派第二条任务 t2（走 concurrentNonWrite 分支）。
		const t2 = await rt.createTask("r1", "审查模块 B");

		// 1) wait(mode="all") 必须同时跟踪 t1 与 t2，不跳过第二条。
		const barrier = rt.armWaitBarrier("boss", { mode: "all", tasks: [t1.taskId, t2.taskId] });
		assert(barrier.armed && barrier.tracking.includes(t1.taskId) && barrier.tracking.includes(t2.taskId),
			`wait 屏障必须包含两条并行任务：${JSON.stringify(barrier)}`);

		// 2) reload 快照与磁盘 tasks.json 必须包含 t2。
		const reloadIds = rt.snapshotReloadTasks().map((item) => item.taskId);
		assert(reloadIds.includes(t1.taskId) && reloadIds.includes(t2.taskId), `reload 快照应包含两条任务：${JSON.stringify(reloadIds)}`);
		const storedIds = readTasks(paths).map((item) => item.taskId);
		assert(storedIds.includes(t1.taskId) && storedIds.includes(t2.taskId), `tasks.json 应持久化第二条并行任务：${JSON.stringify(storedIds)}`);

		// 3) 第三条搭乘单在回合内用 report(done) 交了自己的正文：`deliverReport` 会当场把它从
		//    concurrentTasks + pending 摘除 ⇒ 主回合尾部的搭乘循环根本扫不到它。
		//    S3「已 report 的搭乘单不再多跑一轮」因此不可达，产品不为它加分支（这里只留观测）。
		const t3 = await rt.createTask("r1", "审查模块 C");
		rt.start();
		rt.pool.eventHandlers[0]("r1", {
			kind: "report",
			generation: 1,
			taskId: t3.taskId,
			reportKind: "done",
			escalate: false,
			text: "结论：C 自己的交付正文",
		});
		assert(!rt.concurrentTasks.has(t3.taskId), "已 report(done) 的搭乘单必须当场摘出 concurrentTasks");
		assert(!rt.pending.has(t3.taskId), "已 report(done) 的搭乘单必须当场摘出 pending");

		// 4) 审查员未调 report(done) 自然结束回合时，t2 必须自己续跑一轮并生成**属于它自己**的报告。
		holdR1.resolve();
		assert((await drainPending(rt)) === 0, `续跑回合结束后不应再有待办：${JSON.stringify(rt.snapshotReloadTasks().map((i) => i.taskId))}`);
		assert(existsSync(t1.reportPath) && existsSync(t2.reportPath), "两条任务均应生成报告文件");
		const reportA = readFileSync(t1.reportPath, "utf8");
		const reportB = readFileSync(t2.reportPath, "utf8");
		assert(reportA.includes(roundTexts[0]), `A 的报告应含 A 自己那一轮的正文：${reportA.slice(0, 200)}`);
		assert(reportB.includes(roundTexts[1]), `B 的报告应含 B 续跑那一轮的正文：${reportB.slice(0, 200)}`);
		assert(!reportB.includes(roundTexts[0]), "搭乘单的报告不得复制主回合正文");
		assert(reportA !== reportB, "主单与搭乘单的报告正文不得逐字节相同");
		assert(rounds === 2, `搭乘单必须续跑一轮（runTask 共 2 次），实际 ${rounds}`);
		assert(
			rt.assignedTasksOf("r1").every((item) => item.state === "pending_review"),
			`两条任务均应进入 pending_review：${JSON.stringify(rt.assignedTasksOf("r1"))}`,
		);
		const allBossText = bossMsgs.join("\n");
		assert(allBossText.includes(t1.taskId) && allBossText.includes(t2.taskId), `boss 应收到包含两条任务的回执：${allBossText}`);
		assert(allBossText.includes(roundTexts[0]) && allBossText.includes(roundTexts[1]), `两条回执正文应各不相同：${allBossText}`);
		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("task-model/bug5-finish-before-turn-end：原回合结束前已验收结单时，事后普通回复不得覆写报告或补发重复回执", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-bug5-finish-"));
	try {
		buildSampleTeam(dir);
		const bossMsgs = [];
		const entered = Promise.withResolvers();
		const holdTurn = Promise.withResolvers();
		const rt = new StewardRuntime({ cwd: dir, sessionId: "sess-bug5", deliverToBoss: (text) => bossMsgs.push(text) });
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.runTask = async () => {
			entered.resolve();
			await holdTurn.promise;
			return { status: "done", text: "好的，已提交完毕，请查收" };
		};
		rt.start();
		const handler = rt.pool.eventHandlers[0];

		const t1 = await rt.createTask("w1", "修复主题切换闪烁");
		await entered.promise;

		// 1) 成员在回合内通过 report(done) 提交正式交付正文。
		handler("w1", {
			kind: "report",
			generation: 1,
			taskId: t1.taskId,
			reportKind: "done",
			escalate: false,
			text: "正式交付正文：已修复 palette 缓存失效问题并补齐单测",
		});
		await new Promise((resolve) => setImmediate(resolve));
		const msgCountBeforeFinish = bossMsgs.length;

		// 2) 上级在原回合尚未退出前就调用 finish_task(done) 验收结单。
		const fin = await rt.finishTask("boss", t1.taskId, { outcome: "done", summary: "验收通过，改动准确" });
		assert(fin.ok, `提前结单应成功：${JSON.stringify(fin)}`);

		// 3) 原回合随后自然结束，返回一句普通收尾语。
		holdTurn.resolve();
		await rt.settlePending(2000);

		const reportBody = readFileSync(t1.reportPath, "utf8");
		assert(
			reportBody.includes("正式交付正文：已修复 palette 缓存失效问题") && reportBody.includes("验收通过，改动准确"),
			`报告应保留正式交付正文与验收摘要：\n${reportBody}`,
		);
		assert(!reportBody.includes("好的，已提交完毕，请查收"), `原回合末尾普通回复不得覆写已验收报告：\n${reportBody}`);
		assert(bossMsgs.length === msgCountBeforeFinish, `已验收任务不得在原回合结束时补发重复回执：${JSON.stringify(bossMsgs.slice(msgCountBeforeFinish))}`);
		assert(rt.tracker.get("w1")?.state === "idle", `原回合结束后成员应回到 idle，实际 ${rt.tracker.get("w1")?.state}`);
		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("task-model/bug6-lock-conflict-mainwriter：prepareTaskWorkspace 账本更新抛错时自动回滚内存主目录写锁，不卡死后续写任务", async () => {
	const dir = initGitRepo("steward-bug6-lock-");
	try {
		const { paths } = buildSampleTeam(dir);
		const rt = new StewardRuntime({ cwd: dir, sessionId: "sess-bug6", deliverToBoss: () => {} });
		const enteredW2 = Promise.withResolvers();
		rt.pool.runTask = async (name) => {
			if (name === "w2") enteredW2.resolve();
			return { status: "done", text: `${name} done` };
		};

		// 派给 w1：acceptTask 刚写完 tasks.json 后，把 tasks.json 破坏成非法 JSON，
		// 让 prepareTaskWorkspace 在拿到 mainWriter 锁后调 updateTasks 时抛错。
		const t1 = await rt.createTask("w1", "首单主目录写任务");
		writeFileSync(paths.tasks, "{corrupt-json", "utf8");
		await rt.settlePending(2000);
		// 账本读坏 ⇒ 本次交付不结算：正式报告一个字节都不写（不能再让未结算的回合去覆写已有报告）；
		// 这条用例真正要守的是下面的 mainWriter 回滚。
		assert(!existsSync(t1.reportPath), "账本读坏时本轮不得写正式报告（未结算）");

		// 恢复 tasks.json，立刻派给 w2：如果 mainWriter 未回滚，w2 会永久卡死。
		writeFileSync(paths.tasks, JSON.stringify({ version: 1, tasks: [] }), "utf8");
		await rt.createTask("w2", "第二单主目录写任务");
		const w2Started = await Promise.race([
			enteredW2.promise.then(() => true),
			new Promise((resolve) => setTimeout(() => resolve(false), 1500)),
		]);
		assert(w2Started, "前单账本更新抛错后必须释放 mainWriter，后续主目录写任务不能卡死");
		await rt.settlePending(2000);
		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("task-model/bug7-stop-clears-tasks：/steward stop 清除已取消的 active/queued 任务并重锚 [TASKS]，同时保留已交卷的 pending_review", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-bug7-stop-"));
	try {
		buildSampleTeam(dir);
		const rt = new StewardRuntime({ cwd: dir, sessionId: "sess-bug7", deliverToBoss: () => {} });
		const pushed = [];
		const origSetContext = rt.pool.setContext.bind(rt.pool);
		rt.pool.setContext = async (name, ctx) => {
			pushed.push({ name, state: ctx?.state ?? "" });
			return origSetContext(name, ctx);
		};
		rt.pool.abort = async () => {};

		let blockNext = false;
		const entered = Promise.withResolvers();
		rt.pool.runTask = async (name, _text, _timeout, signal) => {
			if (!blockNext) return { status: "done", text: "已交卷待验收" };
			entered.resolve(name);
			await new Promise((resolve) => {
				if (signal?.aborted) resolve();
				else signal?.addEventListener("abort", resolve, { once: true });
			});
			return { status: "failed", text: "", error: "cancelled" };
		};

		// 1) w1 先完成一条任务 t0（进入 pending_review）。
		const t0 = await rt.createTask("w1", "已完工等待验收的任务");
		await rt.settlePending(2000);
		assert(rt.assignedTasksOf("w1")[0]?.state === "pending_review", "t0 应处于 pending_review");

		// 2) 再给 w1 派两条（t1 active + t2 queued），给 w2 派两条（只有 active + queued）。
		blockNext = true;
		const t1 = await rt.createTask("w1", "正在跑的任务");
		const t2 = await rt.createTask("w1", "排队中的任务");
		const t3 = await rt.createTask("w2", "w2 正在跑");
		const t4 = await rt.createTask("w2", "w2 排队中");
		await entered.promise;

		// 3) stop w1：应清除 t1/t2，保留 t0(pending_review)，并重锚 w1 的 [TASKS]。
		const stopW1 = await rt.stopWork("w1");
		assert(stopW1.ok, `stop w1 应成功：${stopW1.message}`);
		const w1Tasks = rt.assignedTasksOf("w1");
		assert(w1Tasks.length === 1 && w1Tasks[0].taskId === t0.taskId && w1Tasks[0].state === "pending_review",
			`stop w1 应只保留 pending_review 的 t0，清除 t1/t2：${JSON.stringify(w1Tasks)}`);
		const w1State = rt.memberContextOf("w1").state;
		assert(!w1State.includes(t1.taskId) && !w1State.includes(t2.taskId) && w1State.includes(t0.taskId),
			`w1 状态块 [TASKS] 不应残留已取消任务：\n${w1State}`);

		// 4) stop w2：无 pending_review，重锚后应恢复「暂时无任务，可保持空闲（idle）。」。
		const stopW2 = await rt.stopWork("w2");
		assert(stopW2.ok, `stop w2 应成功：${stopW2.message}`);
		assert(rt.assignedTasksOf("w2").length === 0, "w2 所有取消任务应清空");
		const w2State = rt.memberContextOf("w2").state;
		assert(!w2State.includes(t3.taskId) && !w2State.includes(t4.taskId) && w2State.includes("暂时无任务，可保持空闲（idle）。"),
			`w2 停止后状态块应恢复空闲提示：\n${w2State}`);
		assert(pushed.some((p) => p.name === "w2" && p.state.includes("暂时无任务，可保持空闲（idle）。")), "stop 应主动重锚并推送最新状态块给成员");
		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("task-model/p1-1-concurrent-sync-race：第一条审查在第二条推送上下文时结束，不得提前结算第二条或丢失触发", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-p1-1-"));
	try {
		buildSampleTeam(dir);
		const rt = new StewardRuntime({ cwd: dir, sessionId: "sess-p1-1", deliverToBoss: () => {} });
		const holdT1 = Promise.withResolvers();
		const enteredT1 = Promise.withResolvers();
		const ctxEnteredT2 = Promise.withResolvers();
		const releaseCtxT2 = Promise.withResolvers();
		const t2RunStarted = Promise.withResolvers();
		const runPrompts = [];
		const insertPrompts = [];

		const origSetContext = rt.pool.setContext.bind(rt.pool);
		let blockNextR1Ctx = false;
		rt.pool.setContext = async (name, ctx) => {
			if (name === "r1" && blockNextR1Ctx) {
				blockNextR1Ctx = false;
				ctxEnteredT2.resolve();
				await releaseCtxT2.promise;
			}
			return origSetContext(name, ctx);
		};
		rt.pool.insert = async (_name, text) => {
			insertPrompts.push(text);
			return "";
		};
		let runCount = 0;
		rt.pool.runTask = async (_name, prompt) => {
			runCount += 1;
			runPrompts.push(prompt);
			if (runCount === 1) {
				enteredT1.resolve();
				await holdT1.promise;
				return { status: "done", text: "第一条审查结论" };
			}
			t2RunStarted.resolve();
			return { status: "done", text: "第二条独立审查结论" };
		};

		const t1 = await rt.createTask("r1", "审查任务一");
		await enteredT1.promise;

		// 派第二条时卡在 syncMemberContext，并在此时让第一条结束。
		blockNextR1Ctx = true;
		const t2Promise = rt.createTask("r1", "审查任务二");
		await ctxEnteredT2.promise;
		holdT1.resolve();
		await new Promise((resolve) => setTimeout(resolve, 40));

		// 第一条已结束，但第二条尚未送达，绝不能被第一条误结算或写报告。
		const t1Rec = rt.assignedTasksOf("r1").find((r) => r.taskId === t1.taskId);
		const t2RecMid = rt.assignedTasksOf("r1").find((r) => r.taskId !== t1.taskId);
		assert(t1Rec?.state === "pending_review", `第一条应已待验收：${JSON.stringify(t1Rec)}`);
		assert(t2RecMid && t2RecMid.state === "active", `第二条尚未送达不应被标为待验收：${JSON.stringify(t2RecMid)}`);
		assert(!existsSync(t2RecMid.reportPath), "第二条尚未送达不应写出报告文件");

		// 放行上下文推送：第二条应自动走独立回合执行并写出自己的报告。
		releaseCtxT2.resolve();
		const t2 = await t2Promise;
		await t2RunStarted.promise;
		await rt.settlePending(2000);

		assert(runCount === 2, `第二条应实际启动独立回合，runCount=${runCount}`);
		assert(runPrompts[1]?.includes(t2.taskId), `第二条独立回合应带自身编号：${JSON.stringify(runPrompts)}`);
		assert(insertPrompts.length === 0, `第一条已结束时不应再往旧回合 insert：${JSON.stringify(insertPrompts)}`);
		const report2 = readFileSync(t2.reportPath, "utf8");
		assert(report2.includes("第二条独立审查结论") && !report2.includes("第一条审查结论"), `第二条报告应只包含自身结论：\n${report2}`);
		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("task-model/p1-2-multi-foreground-ledger：两个前台并发派活不互相覆盖 assigned-tasks.json，重启后可正常结单", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-p1-2-"));
	try {
		buildSampleTeam(dir);
		// 两个前台同时启动（启动时账本均为空）。
		const rtA = new StewardRuntime({ cwd: dir, sessionId: "sess-fg-a", deliverToBoss: () => {} });
		const rtB = new StewardRuntime({ cwd: dir, sessionId: "sess-fg-b", deliverToBoss: () => {} });
		rtA.pool.runTask = async () => ({ status: "done", text: "前台 A 完工" });
		rtB.pool.runTask = async () => ({ status: "done", text: "前台 B 完工" });

		// 前台 A 给 w1 派活并进入 pending_review。
		const tA = await rtA.createTask("w1", "前台 A 的任务");
		await rtA.settlePending(2000);
		assert(rtA.assignedTasksOf("w1").some((r) => r.taskId === tA.taskId && r.state === "pending_review"), "前台 A 的任务应待验收");

		// 前台 B（内存里没有 tA）给 w2 派活并完工：不得覆盖前台 A 的记录。
		const tB = await rtB.createTask("w2", "前台 B 的任务");
		await rtB.settlePending(2000);

		await rtA.stopAndWait();
		// 重开前台 A：仍能看到 tA 且可 finish_task 结单，同时不破坏前台 B 的 tB。
		const rtA2 = new StewardRuntime({ cwd: dir, sessionId: "sess-fg-a", deliverToBoss: () => {} });
		rtA2.pool.say = async () => {};
		rtA2.pool.insert = async () => "";
		const restoredA = rtA2.assignedTasksOf("w1");
		assert(restoredA.some((r) => r.taskId === tA.taskId && r.state === "pending_review"), `重开 A 后 tA 应仍在账本中：${JSON.stringify(restoredA)}`);
		const finA = await rtA2.finishTask("boss", tA.taskId, { outcome: "done", summary: "A 验收通过" });
		assert(finA.ok, `重开 A 后应可正常结单 tA：${JSON.stringify(finA)}`);

		// 前台 B 的 tB 必须完好无损。
		const remainB = rtB.assignedTasksOf("w2");
		assert(remainB.length === 1 && remainB[0].taskId === tB.taskId && remainB[0].state === "pending_review",
			`A 结单后不应覆盖 B 的待验收任务：${JSON.stringify(remainB)}`);
		await rtA2.stopAndWait();
		await rtB.stopAndWait();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("task-model/finish-race-claim：账本行已被另一前台删掉、报告尚未落盘时，本前台结单必须明确失败且不写历史/报告", async () => {
	// 复刻 boss 双 PID 探针里 A 的窗口：A 经真实入口派活后只有**本地在途**（pending），盘上账本行已被
	// B 删掉、而 B 的报告还没来得及落盘。此时 `record === undefined && !existsSync(reportPath)` 两条都成立，
	// 「报告文件在不在」根本不是可靠判据 —— 上一版正是在这里返回 ok=true，历史变成 [loser A, winner B]。
	// 窗口用「盘上状态复刻」而不是调度复刻：B 真实结单后把报告删掉，盘上就是那一刻的准确状态，
	// 不依赖进程间时序抖动，但前提条件与真实双进程窗口逐项相同。
	const dir = mkdtempSync(join(tmpdir(), "steward-finish-race-claim-"));
	try {
		const { paths } = buildSampleTeam(dir);
		const { readTaskLedger } = await load("workflow/task-store.js");
		const { readTaskHistory } = await load("workflow/task-history.js");
		const { reportFile } = await load("project/paths.js");
		const taskId = "t-race-claim";
		const reportPath = reportFile(paths, taskId);

		// A：成员回合挂在闸门上 → 只有本地在途，不结算成 pending_review。
		const holdA = Promise.withResolvers();
		const enteredA = Promise.withResolvers();
		const rtA = new StewardRuntime({ cwd: dir, sessionId: "sess-race-a", deliverToBoss: () => {} });
		rtA.pool.say = async () => {};
		rtA.pool.insert = async () => "";
		rtA.pool.runTask = async () => {
			enteredA.resolve();
			await holdA.promise;
			return { status: "done", text: "A 晚到的完工正文" };
		};
		// 不 await：回合挂在闸门上，A 就是「有本地在途、回合没结束」的那一侧。
		const runA = rtA.executeTask(taskId, "w1", "A 的在途单", reportPath);
		await enteredA.promise;
		assert(readTaskLedger(paths).has(taskId), "A 派活后账本应有一行");

		// B：另一个前台真实结单（删账本行 + 写报告 + 写历史）。
		const rtB = new StewardRuntime({ cwd: dir, sessionId: "sess-race-b", deliverToBoss: () => {} });
		rtB.pool.say = async () => {};
		rtB.pool.insert = async () => "";
		const win = await rtB.finishTask("boss", taskId, { outcome: "done", summary: "B winner" });
		assert(win.ok, `B 应先结单成功：${JSON.stringify(win)}`);
		assert(!readTaskLedger(paths).has(taskId), "B 结单后账本上不应再有该工单");

		// 窗口的另一半：B 的删账本与写报告之间 —— 报告此刻还不在盘上。
		rmSync(reportPath, { force: true });
		assert(!existsSync(reportPath), "夹具应复刻「B 尚未写报告」的窗口");

		const a = await rtA.finishTask("boss", taskId, { outcome: "done", summary: "A loser" });
		assert(a.ok === false, `账本行已被删掉时 A 必须明确失败，不能二次成功：${JSON.stringify(a)}`);
		assert(/已被另一个前台结单或取消/.test(a.message), `A 的失败文案应指明已被别人结单：${a.message}`);
		const rows = readTaskHistory(paths).filter((r) => r.taskId === taskId);
		assert(rows.length === 1 && rows[0].summary === "B winner", `历史必须恰一条且属 B：${JSON.stringify(rows.map((r) => r.summary))}`);
		assert(!existsSync(reportPath), "A 不得替 B 写报告：窗口内报告缺失也不能补一份 loser 报告");

		// 窗口的另一种切片：报告已由 B 落盘、账本行已删。此时 A 同样不能成功 —— 也不能靠「报告在不在」判抢功。
		writeFileSync(reportPath, "# 报告由 B 写出\n\nB winner\n", "utf8");
		const a2 = await rtA.finishTask("boss", taskId, { outcome: "done", summary: "A loser 2" });
		assert(a2.ok === false && /已被另一个前台结单或取消/.test(a2.message), `报告已在盘上时 A 也必须明确失败：${JSON.stringify(a2)}`);
		const rows2 = readTaskHistory(paths).filter((r) => r.taskId === taskId);
		assert(rows2.length === 1 && rows2[0].summary === "B winner", `A 的第二次尝试也不得写历史：${JSON.stringify(rows2.map((r) => r.summary))}`);

		holdA.resolve();
		await runA.catch(() => {});
		await rtA.settlePending(2000);
		await rtA.stopAndWait();
		await rtB.stopAndWait();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("task-model/p1-3-multi-worktree-rework-target：同一成员多个隔离任务时，按 talk 中的 taskId 精准激活并切进对应 worktree", async () => {
	const dir = initGitRepo("steward-p1-3-");
	try {
		buildSampleTeam(dir);
		const rt = new StewardRuntime({ cwd: dir, sessionId: "sess-p1-3", deliverToBoss: () => {} });
		const observed = [];
		let round = 0;
		rt.pool.runTask = async (name, prompt) => {
			round += 1;
			const memberDir = rt.pool.memberDir(name);
			observed.push({ round, memberDir, prompt });
			const targetDir = memberDir ?? dir;
			writeFileSync(join(targetDir, `round${round}.txt`), `r${round}\n`, "utf8");
			return { status: "done", text: `第 ${round} 轮完成` };
		};

		// 连续派两条隔离任务给同一个 w1，均进入 pending_review。
		const t1 = await rt.createTask("w1", "隔离任务 1", undefined, undefined, { isolate: true });
		await rt.settlePending(3000);
		const t2 = await rt.createTask("w1", "隔离任务 2", undefined, undefined, { isolate: true });
		await rt.settlePending(3000);
		const wt1 = rt.worktreeOf(t1.taskId);
		const wt2 = rt.worktreeOf(t2.taskId);
		assert(wt1 && wt2 && wt1.path !== wt2.path, "两条任务应各自拥有独立 worktree");

		// 1) 纯 talk（即使不带 taskId 或正文提及）绝不误触发返工，两条任务保持 pending_review。
		const talkInserts = [];
		rt.pool.insert = async (name, text) => {
			talkInserts.push({ name, text });
			return "";
		};
		const pureTalk = await rt.sendTalk("boss", "w1", "顺便问一句，刚才的边界测试覆盖了哪些分支？");
		assert(pureTalk.ok, `纯 talk 询问事实应成功：${JSON.stringify(pureTalk)}`);
		assert(talkInserts.length === 1 && observed.length === 2, "纯 talk 不得触发新的返工回合");
		assert(rt.assignedTasksOf("w1").every((r) => r.state === "pending_review"), "纯 talk 后两条待验收任务均应保持 pending_review");

		// 2) 通过 reworkTask 指定第二个任务编号：只重新激活 t2，并切进 wt2 执行。
		const rework = await rt.reworkTask("boss", t2.taskId, "请补写 round3.txt");
		assert(rework.ok, `指定 t2 编号的返工应成功：${JSON.stringify(rework)}`);
		assert(rt.assignedTasksOf("w1").find((r) => r.taskId === t1.taskId)?.state === "pending_review", "t1 不应被误激活");
		await rt.settlePending(3000);

		assert(observed.length === 3 && observed[2].memberDir === wt2.path, `返工必须切入 wt2，实际：${JSON.stringify(observed)}`);
		assert(existsSync(join(wt2.path, "round3.txt")), "返工改动必须落在 wt2");
		assert(!existsSync(join(wt1.path, "round3.txt")), "返工改动绝不能写进 wt1");
		assert(!existsSync(join(dir, "round3.txt")), "返工改动绝不能写进主目录");

		// 3) 校验 talk 错配 taskId 拦截、reworkTask 拦截不存在工单、以及显式返工 t1 切进 wt1。
		const wrongTarget = await rt.sendTalk("boss", "w2", "顺手问一下", t1.taskId);
		assert(!wrongTarget.ok && wrongTarget.message.includes("w1"), `显式 taskId 与 target 不符应拒绝：${JSON.stringify(wrongTarget)}`);
		const missingId = await rt.reworkTask("boss", "t-missing-999", "返工已不存在的工单");
		assert(!missingId.ok && missingId.message.includes("t-missing-999"), `不存在或已结单的 taskId 应拒绝：${JSON.stringify(missingId)}`);

		const explicitRework = await rt.reworkTask("boss", t1.taskId, "补写 round4.txt");
		assert(explicitRework.ok, `显式返工 t1 应成功：${JSON.stringify(explicitRework)}`);
		assert(rt.assignedTasksOf("w1").find((r) => r.taskId === t2.taskId)?.state === "pending_review", "显式返工 t1 时 t2 应保持 pending_review");
		await rt.settlePending(3000);
		assert(
			observed.length === 4 &&
				observed[3].memberDir === wt1.path &&
				observed[3].prompt.includes(t1.taskId) &&
				observed[3].prompt.includes("get_task"),
			`显式 taskId 返工必须切入 wt1，起跑提示须带 taskId 与 get_task 指引：${JSON.stringify(observed[3])}`,
		);
		assert(existsSync(join(wt1.path, "round4.txt")) && !existsSync(join(wt2.path, "round4.txt")), "显式返工改动必须只落在 wt1");
		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("task-model/p2-4-cancel-first-concurrent-reviewer：取消第一条并行审查后，第二条自动重排到独立回合执行完毕", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-p2-4-"));
	try {
		buildSampleTeam(dir);
		const bossMsgs = [];
		const rt = new StewardRuntime({ cwd: dir, sessionId: "sess-p2-4", deliverToBoss: (text) => bossMsgs.push(text) });
		const enteredT1 = Promise.withResolvers();
		const enteredT2 = Promise.withResolvers();
		rt.pool.abort = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};

		let runCount = 0;
		rt.pool.runTask = async (_name, _prompt, _timeout, signal) => {
			runCount += 1;
			if (runCount === 1) {
				enteredT1.resolve();
				await new Promise((resolve) => {
					if (signal?.aborted) resolve();
					else signal?.addEventListener("abort", resolve, { once: true });
				});
				return { status: "failed", text: "", error: "cancelled" };
			}
			enteredT2.resolve();
			return { status: "done", text: "结论：第二条审查独立完成" };
		};

		const t1 = await rt.createTask("r1", "并行审查 1");
		await enteredT1.promise;
		const t2 = await rt.createTask("r1", "并行审查 2");

		// 取消第一条：第二条不能滞留在 active 且无人执行。
		const cancelled = await rt.finishTask("boss", t1.taskId, { outcome: "cancelled", summary: "取消第一条" });
		assert(cancelled.ok, `取消第一条应成功：${JSON.stringify(cancelled)}`);

		const t2Started = await Promise.race([
			enteredT2.promise.then(() => true),
			new Promise((resolve) => setTimeout(() => resolve(false), 1500)),
		]);
		assert(t2Started, "取消第一条后，第二条并行任务必须自动切入独立回合继续执行");
		await rt.settlePending(2000);

		const t2Rec = rt.assignedTasksOf("r1").find((r) => r.taskId === t2.taskId);
		assert(t2Rec?.state === "pending_review", `第二条完成后应进入 pending_review：${JSON.stringify(t2Rec)}`);
		assert(existsSync(t2.reportPath) && readFileSync(t2.reportPath, "utf8").includes("第二条审查独立完成"), "第二条应写出独立报告");
		assert(bossMsgs.some((m) => m.includes(t2.taskId)), `boss 应收到第二条回执：${JSON.stringify(bossMsgs)}`);
		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("task-model/p2-5-rework-recovery-restart-and-reload：隔离返工中断后，重启与 /reload 均能恢复并继续在原 worktree 执行", async () => {
	// A) 持久化会话重启恢复
	const dirRestart = initGitRepo("steward-p2-5-restart-");
	try {
		buildSampleTeam(dirRestart);
		const rt1 = new StewardRuntime({ cwd: dirRestart, sessionId: "sess-p2-5", deliverToBoss: () => {} });
		const enteredRework = Promise.withResolvers();
		let round = 0;
		rt1.pool.runTask = async (name, _prompt, _timeout, signal) => {
			round += 1;
			const targetDir = rt1.pool.memberDir(name) ?? dirRestart;
			if (round === 1) {
				writeFileSync(join(targetDir, "r1.txt"), "v1\n", "utf8");
				return { status: "done", text: "首轮完成" };
			}
			enteredRework.resolve();
			await new Promise((resolve) => {
				if (signal?.aborted) resolve();
				else signal?.addEventListener("abort", resolve, { once: true });
			});
			return { status: "failed", text: "", error: "interrupted" };
		};

		const t1 = await rt1.createTask("w1", "隔离任务", undefined, undefined, { isolate: true });
		await rt1.settlePending(3000);
		const wt1 = rt1.worktreeOf(t1.taskId);
		assert(wt1 && existsSync(t1.reportPath), "首轮应建出 worktree 并写出报告");

		const talked = await rt1.reworkTask("boss", t1.taskId, "请补写 r2.txt");
		assert(talked.ok, `发起返工应成功：${talked.message}`);
		await enteredRework.promise;
		await rt1.stopAndWait();

		// 重开同一会话：必须识别到未完成返工并恢复到原 worktree。
		const rt2 = new StewardRuntime({ cwd: dirRestart, sessionId: "sess-p2-5", deliverToBoss: () => {} });
		const resumedDirs = [];
		rt2.pool.runTask = async (name, prompt) => {
			const memberDir = rt2.pool.memberDir(name);
			resumedDirs.push({ memberDir, prompt });
			writeFileSync(join(memberDir ?? dirRestart, "r2.txt"), "v2\n", "utf8");
			return { status: "done", text: "重启后返工完成" };
		};
		assert(rt2.hasPausedTasks(), "重启后 hasPausedTasks 应检测到中断的隔离返工");
		const resumedCount = rt2.resumeTasks();
		assert(resumedCount === 1, `重启后应恢复 1 条返工任务，实际 ${resumedCount}`);
		await rt2.settlePending(3000);

		assert(resumedDirs.length === 1 && resumedDirs[0].memberDir === wt1.path, `重启恢复的返工必须在原 worktree 执行：${JSON.stringify(resumedDirs)}`);
		assert(existsSync(join(wt1.path, "r2.txt")) && !existsSync(join(dirRestart, "r2.txt")), "返工改动应只落在 wt1");
		assert(rt2.assignedTasksOf("w1").find((r) => r.taskId === t1.taskId)?.state === "pending_review", "恢复完成后应回到 pending_review");
		assert(rt2.mergeWorktree(t1.taskId).ok, "恢复返工完成后应可正常合并 worktree");
		assert(existsSync(join(dirRestart, "r1.txt")) && existsSync(join(dirRestart, "r2.txt")), "合并后主目录应含首轮与返工改动");
		await rt2.stopAndWait();
	} finally {
		rmSync(dirRestart, { recursive: true, force: true });
	}

	// B) 一次性会话 /reload 快照恢复（无 sessionId）
	const dirReload = initGitRepo("steward-p2-5-reload-");
	try {
		buildSampleTeam(dirReload);
		const rt3 = new StewardRuntime({ cwd: dirReload, deliverToBoss: () => {} });
		const enteredRework = Promise.withResolvers();
		let round = 0;
		rt3.pool.runTask = async (name, _prompt, _timeout, signal) => {
			round += 1;
			const targetDir = rt3.pool.memberDir(name) ?? dirReload;
			if (round === 1) {
				writeFileSync(join(targetDir, "r1.txt"), "v1\n", "utf8");
				return { status: "done", text: "首轮完成" };
			}
			enteredRework.resolve();
			await new Promise((resolve) => {
				if (signal?.aborted) resolve();
				else signal?.addEventListener("abort", resolve, { once: true });
			});
			return { status: "failed", text: "", error: "reloading" };
		};

		const t2 = await rt3.createTask("w1", "隔离任务 reload", undefined, undefined, { isolate: true });
		await rt3.settlePending(3000);
		const wt2 = rt3.worktreeOf(t2.taskId);
		const talked = await rt3.reworkTask("boss", t2.taskId, "请补写 reload.txt");
		assert(talked.ok, `发起返工应成功：${talked.message}`);
		await enteredRework.promise;
		const snapshot = rt3.snapshotReloadTasks();
		assert(snapshot.some((item) => item.taskId === t2.taskId), `reload 快照应包含返工任务：${JSON.stringify(snapshot)}`);
		await rt3.stopAndWait();

		const rt4 = new StewardRuntime({ cwd: dirReload, deliverToBoss: () => {} });
		const reloadDirs = [];
		rt4.pool.runTask = async (name) => {
			const memberDir = rt4.pool.memberDir(name);
			reloadDirs.push(memberDir);
			writeFileSync(join(memberDir ?? dirReload, "reload.txt"), "ok\n", "utf8");
			return { status: "done", text: "reload 后返工完成" };
		};
		const reloadedCount = rt4.resumeTasks(snapshot);
		assert(reloadedCount === 1, `/reload 应恢复 1 条返工任务，实际 ${reloadedCount}`);
		await rt4.settlePending(3000);

		assert(reloadDirs.length === 1 && reloadDirs[0] === wt2.path, `/reload 恢复的返工必须在原 worktree 执行：${JSON.stringify(reloadDirs)}`);
		assert(existsSync(join(wt2.path, "reload.txt")) && !existsSync(join(dirReload, "reload.txt")), "/reload 返工改动应只落在原 worktree");
		await rt4.stopAndWait();
	} finally {
		rmSync(dirReload, { recursive: true, force: true });
	}
});

await check("task-model/compact-state-and-get-task：精简纯 [SECTION] 状态块、Current/Next 游标、finish_task 推进步骤与 get_task 拉全量", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-compact-state-"));
	try {
		buildSampleTeam(dir);
		const rt = new StewardRuntime({ cwd: dir, sessionId: "sess-compact", deliverToBoss: () => {} });
		rt.pool.runTask = async () => ({ status: "done", text: "完工提交验收" });
		rt.pool.say = async () => {};
		rt.pool.insert = async () => "";

		// 1) Boss 自建根任务 + 维护 Plan：状态块为纯 [SECTION]，[TEAM] 只留姓名+完整角色名，且更新 Plan 零重锚保缓存
		rt.setTask("完成状态块精简与游标改造");
		const rootTask = await rt.createTask("boss", "完成状态块精简与游标改造", undefined, undefined, {
			boundaries: ["永不 push", "不碰 node_modules/"],
			verify: "pnpm check",
		});
		const s1 = rt.stewardState();
		assert(s1, "应生成 boss 状态块");
		assert(!s1.state.includes("<objective>") && !s1.state.includes("</PLAN>") && !s1.state.includes("<board>"), `状态块不应含 XML 标签：\n${s1.state}`);
		assert(s1.state.includes(`[TASKS active=1]\nCurrent: ${rootTask.taskId}`) && s1.state.includes("完成状态块精简与游标改造"), `应包含自身根任务 [TASKS]：\n${s1.state}`);
		assert(s1.state.includes("- boundaries: 永不 push | 不碰 node_modules/"), "应保留紧凑边界");
		assert(s1.state.includes("老周(manager)") && !s1.state.includes("(m_fix)"), `TEAM 应只留姓名+完整角色名：\n${s1.state}`);

		// 2) Boss 调 updatePlan 更新 4 步三态清单：scope 不变（零重锚），但新生成的 state 快照包含树形结构供重锚时注入
		const pRes = rt.updatePlan("boss", {
			note: "分步推进",
			steps: [
				{ title: "实现游标", status: "done" },
				{ title: "补齐 get_task", status: "in_progress" },
				{ title: "精简 TEAM", status: "pending" },
				{ title: "全量单测", status: "pending" },
			],
		});
		assert(pRes.ok && pRes.message === "Plan updated", `updatePlan 应成功并返回零 Token 回执：${JSON.stringify(pRes)}`);
		const s2 = rt.stewardState();
		assert(s2.scope === s1.scope && s2.lazyScope === s1.lazyScope, "更新 Plan 绝不能改变 scope 或 lazyScope 触发重锚");
		assert(s2.state.includes("1/4 steps · 分步推进") && s2.state.includes("● 补齐 get_task"), `state 快照应携带树形结构：\n${s2.state}`);

		// 3) 派一条带选填契约的成员工单，成员同步 Plan 后完工进入 pending_review：boss 状态块保持缓存稳定（不重锚）
		const t1 = await rt.createTask("阿岩", "检查边界条件", undefined, undefined, { files: ["src/index.ts:12"], verify: "pnpm unit" });
		const wPlan = rt.updatePlan("w1", {
			note: "阅读边界",
			steps: [
				{ title: "扫描入口", status: "done" },
				{ title: "核对断言", status: "in_progress" },
			],
		});
		assert(wPlan.ok && wPlan.taskId === t1.taskId, `成员 updatePlan 应自动绑定单活跃工单：${JSON.stringify(wPlan)}`);
		const assignedWhileActive = rt.getTaskText();
		assert(assignedWhileActive.includes("1/2 · 核对断言"), `get_task() 应实时透视成员 k/N 进度与当前步：\n${assignedWhileActive}`);

		await rt.settlePending(2000);
		const s3 = rt.stewardState();
		assert(s3.scope === s2.scope, `成员工单进入 pending_review 不应击穿 boss 状态块缓存：\n${s3.state}`);

		// 4) get_task() 默认返回 assigned（全员实时状态 + 纯 goal 工单摘要），传 section="plan"/"all" 拉完整计划，传 taskId 查完整详情
		const defaultAssigned = rt.getTaskText();
		assert(defaultAssigned.includes("[TEAM STATUS]") && defaultAssigned.includes(`pending_review: ${t1.taskId}`),
			`get_task() 默认应返回全员实时状态与待验收工单：\n${defaultAssigned}`);
		assert(
			!defaultAssigned.includes("[ACTIVE PLANS") && defaultAssigned.includes('get_task({ section: "plan" })')
				&& defaultAssigned.includes("检查边界条件") && !defaultAssigned.includes("- files:") && !defaultAssigned.includes("- verify:"),
			`get_task() 默认不应刷出整份计划树，且列表摘要只保留纯 goal：\n${defaultAssigned}`,
		);
		const fullAll = rt.getTaskText({ section: "all" });
		assert(fullAll.includes("✓ 实现游标") && fullAll.includes("○ 全量单测") && fullAll.includes(t1.taskId),
			`get_task({ section: "all" }) 应返回完整步骤树与成员工单：\n${fullAll}`);
		const planOnly = rt.getTaskText({ section: "plan" });
		assert(planOnly.includes("✓ 实现游标") && !planOnly.includes("[ASSIGNED TASKS"), `get_task({ section: "plan" }) 应仅返回活跃计划树：\n${planOnly}`);
		const bossRootDetail = rt.getTaskText({ taskId: rootTask.taskId });
		assert(bossRootDetail.includes(`[TASK ${rootTask.taskId}]`) && bossRootDetail.includes("● 补齐 get_task"), `get_task(rootTaskId) 应返回根任务与步骤树：\n${bossRootDetail}`);
		const memberTaskDetail = rt.getTaskText({ taskId: t1.taskId });
		assert(
			memberTaskDetail.includes(`[TASK ${t1.taskId}]`) && memberTaskDetail.includes("检查边界条件")
				&& memberTaskDetail.includes("- files: src/index.ts:12") && memberTaskDetail.includes("- verify: pnpm unit"),
			`get_task(t1) 单条详情仍应保留完整契约字段：\n${memberTaskDetail}`,
		);

		// 4b) update_task：修订 pending_review 成员工单自动重激活回 active
		const updatedT1 = await rt.updateTask("boss", t1.taskId, { goal: "补充检查异常分支", verify: "pnpm check" });
		assert(updatedT1.ok && updatedT1.reactivated === true, `update_task 修改 pending_review 工单应自动重激活：${JSON.stringify(updatedT1)}`);
		await rt.settlePending(2000);
		assert(rt.getTaskText({ taskId: t1.taskId }).includes("补充检查异常分支"), "update_task 后详情应更新为新 goal");

		// 5) 姓名（codename）查找：writeNotes 与 fire 直接传中文姓名生效
		const notePath = rt.writeNotes("阿岩", "交接笔记内容");
		assert(notePath.endsWith("w1.md") && rt.readNotes("w1")?.includes("交接笔记内容"), `writeNotes 应支持传中文姓名：${notePath}`);
		const fired = await rt.fire(["阿青"]);
		assert(fired.ok && !rt.members().includes("w2"), `fire 应支持传中文姓名：${JSON.stringify(fired)}`);

		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("task-model/r2-1-cross-foreground-cancel：跨前台取消在跑工单应被拒；若被异端移除账本，原回合结算不得覆写报告或补发回执", async () => {
	// A) 双持久化前台（不同 sessionId）：A 在跑，B 尝试取消必须拒绝而非假报成功
	const dir1 = mkdtempSync(join(tmpdir(), "steward-r2-1a-"));
	try {
		buildSampleTeam(dir1);
		const holdA = Promise.withResolvers();
		const enteredA = Promise.withResolvers();
		const rtA = new StewardRuntime({ cwd: dir1, sessionId: "sess-r2-a", deliverToBoss: () => {} });
		const rtB = new StewardRuntime({ cwd: dir1, sessionId: "sess-r2-b", deliverToBoss: () => {} });
		rtA.pool.runTask = async () => {
			enteredA.resolve();
			await holdA.promise;
			return { status: "done", text: "A 正常完工" };
		};
		const t1 = await rtA.createTask("w1", "A 前台执行中的任务");
		await enteredA.promise;

		const cancelFromB = await rtB.finishTask("boss", t1.taskId, { outcome: "cancelled", summary: "B 尝试跨前台取消" });
		assert(!cancelFromB.ok && cancelFromB.message.includes("另一个在线前台会话"), `在线跨前台取消应被拒绝：${JSON.stringify(cancelFromB)}`);
		assert(rtA.assignedTasksOf("w1").some((r) => r.taskId === t1.taskId), "被拒后账本不应被破坏");

		holdA.resolve();
		await rtA.settlePending(2000);
		await rtA.stopAndWait();
		await rtB.stopAndWait();
	} finally {
		rmSync(dir1, { recursive: true, force: true });
	}

	// B) 一次性无 sessionId 双前台：B 已提前取消并写 failed 报告后，A 完工不得把报告覆写成 done 或补发回执
	const dir2 = mkdtempSync(join(tmpdir(), "steward-r2-1b-"));
	try {
		buildSampleTeam(dir2);
		const bossMsgsA = [];
		const holdA = Promise.withResolvers();
		const enteredA = Promise.withResolvers();
		const rtA = new StewardRuntime({ cwd: dir2, deliverToBoss: (text) => bossMsgsA.push(text) });
		const rtB = new StewardRuntime({ cwd: dir2, deliverToBoss: () => {} });
		rtB.pool.say = async () => {};
		rtB.pool.insert = async () => "";
		rtA.pool.runTask = async () => {
			enteredA.resolve();
			await holdA.promise;
			return { status: "done", text: "A 晚到的完工正文" };
		};
		const t2 = await rtA.createTask("w1", "一次性会话任务");
		await enteredA.promise;

		const cancelledByB = await rtB.finishTask("boss", t2.taskId, { outcome: "cancelled", summary: "B 已取消" });
		assert(cancelledByB.ok, `B 取消应成功：${JSON.stringify(cancelledByB)}`);
		const reportAfterCancel = readFileSync(t2.reportPath, "utf8");
		assert(reportAfterCancel.includes("- status: failed") && reportAfterCancel.includes("error: cancelled"), `取消报告应为 failed：\n${reportAfterCancel}`);

		// 放行 A 的原回合：不得把 failed 覆写成 done，也不得发回执给 boss。
		holdA.resolve();
		await rtA.settlePending(2000);
		const reportAfterA = readFileSync(t2.reportPath, "utf8");
		assert(reportAfterA.includes("- status: failed") && !reportAfterA.includes("A 晚到的完工正文"), `A 晚到结算不得覆写已取消报告：\n${reportAfterA}`);
		assert(bossMsgsA.length === 0, `A 不得为已取消工单补发完工回执：${JSON.stringify(bossMsgsA)}`);
		await rtA.stopAndWait();
		await rtB.stopAndWait();
	} finally {
		rmSync(dir2, { recursive: true, force: true });
	}
});

await check("task-model/r2-2-branch-switch-plan-immutability：推进 Plan 步骤后切回旧分支，PlanEntry 深拷贝不可变且准确回滚", async () => {
	const { SessionManager } = await import("@earendil-works/pi-coding-agent");
	const { writePlanEntry, readPlanEntry } = await load("extension/plan-entry.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-r2-2-"));
	try {
		buildSampleTeam(dir);
		const sm = SessionManager.inMemory(dir);
		const fakePi = { appendEntry: (customType, data) => sm.appendCustomEntry(customType, data) };
		const fakeCtx = { sessionManager: sm };

		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		const rootTask = await rt.createTask("boss", "分支回滚不可变性验证");
		rt.updatePlan("boss", {
			note: "阶段一",
			steps: [
				{ title: "步骤一", status: "in_progress" },
				{ title: "步骤二", status: "pending" },
			],
		});
		const snapV1 = rt.bossActivePlan().plan;
		writePlanEntry(fakePi, { taskId: rootTask.taskId, task: rt.currentTask, bossPlan: snapV1 });
		const leafBeforeDone = sm.getLeafId();
		assert(leafBeforeDone, "写入首版 Plan 后应有会话叶子节点");

		// 尝试原地篡改调用方引用，不得污染会话 entry 快照
		snapV1.steps[0].status = "done";

		// 推进到步骤二并写入新分支记录
		rt.updatePlan("boss", {
			note: "阶段二",
			steps: [
				{ title: "步骤一", status: "done" },
				{ title: "步骤二", status: "in_progress" },
			],
		});
		writePlanEntry(fakePi, { taskId: rootTask.taskId, task: rt.currentTask, bossPlan: rt.bossActivePlan()?.plan ?? null });
		assert(rt.bossActivePlan()?.plan.steps[1].status === "in_progress", "新分支游标应指向步骤二");

		// 切回完成前的旧分支并恢复
		sm.branch(leafBeforeDone);
		const restored = readPlanEntry(fakeCtx);
		assert(restored?.bossPlan, "切回旧分支应读回旧 Plan 快照");
		assert(restored.bossPlan.steps[0].status === "in_progress", `旧分支快照的 step-1 绝不能被原地改成 done：${JSON.stringify(restored.bossPlan.steps)}`);
		rt.restoreBossBranchPlan(restored);
		assert(rt.bossActivePlan()?.plan.steps[0].status === "in_progress" && rt.bossActivePlan()?.plan.note === "阶段一", "恢复后账本回到旧分支快照");
		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("task-model/r2-2-per-task-plan-isolation：并行多任务角色必须显式指定 taskId，且各工单 Plan 互不串扰", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-r2-2-multi-plan-"));
	try {
		buildSampleTeam(dir);
		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		rt.pool.runTask = () => new Promise(() => {});
		const tA = await rt.createTask("m_fix", "修复模块 A");
		const tB = await rt.createTask("m_fix", "修复模块 B");

		// m_fix 名下有两条活跃工单：省略 taskId 调用 updatePlan 必须拒绝并提示显式指定
		const ambiguous = rt.updatePlan("m_fix", {
			steps: [
				{ title: "拆解", status: "in_progress" },
				{ title: "汇总", status: "pending" },
			],
		});
		assert(!ambiguous.ok && ambiguous.message.includes(tA.taskId) && ambiguous.message.includes(tB.taskId), `多活跃任务省略 taskId 应拒绝：${JSON.stringify(ambiguous)}`);

		const planA = rt.updatePlan("m_fix", {
			taskId: tA.taskId,
			note: "A 计划",
			steps: [
				{ title: "A-1", status: "in_progress" },
				{ title: "A-2", status: "pending" },
			],
		});
		const planB = rt.updatePlan("m_fix", {
			taskId: tB.taskId,
			note: "B 计划",
			steps: [
				{ title: "B-1", status: "done" },
				{ title: "B-2", status: "in_progress" },
			],
		});
		assert(planA.ok && planB.ok, "显式指定 taskId 后两条任务各自维护独立 Plan");
		assert(rt.getTaskText({ taskId: tA.taskId }).includes("A-1") && !rt.getTaskText({ taskId: tA.taskId }).includes("B-1"), "两条工单的 Plan 互不覆盖");
		await rt.stopAndWait();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("task-model/r2-3-finish-task-lock-conflict：项目锁冲突时结单必须报错，不写验收报告，重启后仍为 pending_review", async () => {
	const { acquireProjectLock } = await load("project/lock.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-r2-3-"));
	try {
		const { paths } = buildSampleTeam(dir);
		const rt1 = new StewardRuntime({ cwd: dir, sessionId: "sess-r2-3", deliverToBoss: () => {} });
		rt1.pool.runTask = async () => ({ status: "done", text: "首轮初稿" });
		const t1 = await rt1.createTask("w1", "修复任务");
		await rt1.settlePending(2000);
		assert(rt1.assignedTasksOf("w1")[0]?.state === "pending_review", "t1 应进入 pending_review");

		// 占住项目状态锁，模拟跨进程 SQLite 锁冲突
		const releaseLock = acquireProjectLock(join(paths.locks, "state.sqlite"), "exclusive");
		try {
			const res = await rt1.finishTask("boss", t1.taskId, { outcome: "done", summary: "锁冲突时的验收结论" });
			assert(!res.ok && res.message.includes("无法写入任务账本"), `锁冲突时结单必须返回失败：${JSON.stringify(res)}`);
		} finally {
			releaseLock();
		}
		assert(rt1.assignedTasksOf("w1").some((r) => r.taskId === t1.taskId && r.state === "pending_review"), "失败后内存账本不应提前删除工单");
		assert(!readFileSync(t1.reportPath, "utf8").includes("锁冲突时的验收结论"), "锁冲突失败时不应把验收结论写入报告");
		await rt1.stopAndWait();

		// 锁释放后重启，仍可正常结单
		const rt2 = new StewardRuntime({ cwd: dir, sessionId: "sess-r2-3", deliverToBoss: () => {} });
		rt2.pool.say = async () => {};
		rt2.pool.insert = async () => "";
		const fin = await rt2.finishTask("boss", t1.taskId, { outcome: "done", summary: "锁释放后验收通过" });
		assert(fin.ok, `锁释放后结单应成功：${JSON.stringify(fin)}`);
		assert(rt2.assignedTasksOf("w1").length === 0, "成功结单后应移除工单");
		await rt2.stopAndWait();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("task-model/r2-4-normal-rework-recovery：普通（非隔离）工单返工中断后，重启与 /reload 均能恢复并更新报告", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-r2-4-"));
	try {
		buildSampleTeam(dir);
		const rt1 = new StewardRuntime({ cwd: dir, sessionId: "sess-r2-4", deliverToBoss: () => {} });
		const enteredRework = Promise.withResolvers();
		let round = 0;
		rt1.pool.runTask = async (_name, _prompt, _timeout, signal) => {
			round += 1;
			if (round === 1) return { status: "done", text: "普通任务初稿正文" };
			enteredRework.resolve();
			await new Promise((resolve) => {
				if (signal?.aborted) resolve();
				else signal?.addEventListener("abort", resolve, { once: true });
			});
			return { status: "failed", text: "", error: "interrupted" };
		};

		const t1 = await rt1.createTask("w1", "普通非隔离任务");
		await rt1.settlePending(2000);
		assert(readFileSync(t1.reportPath, "utf8").includes("普通任务初稿正文"), "首轮应写出初稿报告");

		const talked = await rt1.reworkTask("boss", t1.taskId, "请把初稿改成终稿");
		assert(talked.ok, `打回返工应成功：${talked.message}`);
		await enteredRework.promise;
		await rt1.stopAndWait();

		// 重开同一会话：必须能恢复普通工单返工并覆写终稿报告
		const rt2 = new StewardRuntime({ cwd: dir, sessionId: "sess-r2-4", deliverToBoss: () => {} });
		const prompts = [];
		rt2.pool.runTask = async (_name, prompt) => {
			prompts.push(prompt);
			return { status: "done", text: "普通任务返工终稿正文" };
		};
		assert(rt2.hasPausedTasks(), "重启后应检测到中断的普通工单返工");
		const resumed = rt2.resumeTasks();
		assert(resumed === 1, `重启应恢复 1 条普通返工任务，实际 ${resumed}`);
		await rt2.settlePending(2000);

		assert(
			prompts.length === 1 && prompts[0].includes("get_task") && !prompts[0].includes("请把初稿改成终稿"),
			`恢复返工起跑提示必须指向最新契约、不再重贴旧指令：${JSON.stringify(prompts)}`,
		);
		assert(
			rt2.assignedTasksOf("w1").find((r) => r.taskId === t1.taskId)?.lastReworkText?.includes("请把初稿改成终稿") === true ||
				readFileSync(t1.reportPath, "utf8").includes("终稿"),
			"原返工指令必须仍在账本（[TASKS]/get_task 可读）",
		);
		const reportFinal = readFileSync(t1.reportPath, "utf8");
		assert(reportFinal.includes("普通任务返工终稿正文"), `返工完成后报告应更新为终稿：\n${reportFinal}`);
		assert(rt2.assignedTasksOf("w1").find((r) => r.taskId === t1.taskId)?.state === "pending_review", "恢复完成后应回到 pending_review");
		await rt2.stopAndWait();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("task-model/r2-5-multi-nonwrite-rework-busy：非写成员忙时一次性打回多张待验收工单，全部重新入队、各自收到触发并回到 pending_review", async () => {
	const { readTasks } = await load("workflow/task-journal.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-r2-5-multi-"));
	try {
		const { paths } = buildSampleTeam(dir);
		const rt = new StewardRuntime({ cwd: dir, sessionId: "sess-r2-5-multi", deliverToBoss: () => {} });
		const inserts = [];
		let pendingAtInsert = null;
		let storedAtInsert = null;
		rt.pool.insert = async (_name, text) => {
			inserts.push(text);
			// 插入发生时（await 返回之前）就必须已经「每张返工工单都已进 pending 与快照」。
			pendingAtInsert = rt.snapshotReloadTasks().map((item) => item.taskId);
			storedAtInsert = readTasks(paths).map((item) => item.taskId);
			return "";
		};
		rt.pool.say = async () => {};
		rt.pool.abort = async () => {};
		let round = 0;
		const enteredRunning = Promise.withResolvers();
		const holdRunning = Promise.withResolvers();
		rt.pool.runTask = async (_name, _prompt, _timeout, signal) => {
			round += 1;
			if (round <= 2) return { status: "done", text: `第 ${round} 条审查初稿` };
			enteredRunning.resolve();
			await holdRunning.promise;
			if (signal?.aborted) return { status: "failed", text: "", error: "cancelled" };
			return { status: "done", text: "第三条审查完成" };
		};

		// r1 是 non-write（reviewer），先积两张 pending_review，再派第三条让成员保持忙碌。
		const t1 = await rt.createTask("r1", "审查模块 A");
		await rt.settlePending(3000);
		const t2 = await rt.createTask("r1", "审查模块 B");
		await rt.settlePending(3000);
		const statesBefore = rt.assignedTasksOf("r1").map((r) => `${r.taskId}:${r.state}`).sort();
		assert(t1.taskId !== t2.taskId, "两条任务应各有独立 taskId");
		assert(statesBefore.every((s) => s.endsWith(":pending_review")), `开局两条均应为 pending_review：${statesBefore}`);

		const t3 = await rt.createTask("r1", "审查模块 C");
		await enteredRunning.promise;

		// 逐单显式 reworkTask：两张 pending_review 分别打回。
		const rw1 = await rt.reworkTask("boss", t1.taskId, "第一份初稿请补充边界测试后重提");
		assert(rw1.ok, `打回返工 t1 应成功：${rw1.message}`);
		const rw2 = await rt.reworkTask("boss", t2.taskId, "第二份初稿请补充边界测试后重提");
		assert(rw2.ok, `打回返工 t2 应成功：${rw2.message}`);

		// 1) 每条被打回的工单都必须进入 pending、落盘 tasks.json，并各自收到一条触发消息。
		const reactivatedIds = [t1.taskId, t2.taskId];
		const inMemory = rt.snapshotReloadTasks().filter((item) => reactivatedIds.includes(item.taskId));
		assert(inMemory.length === 2, `两条被打回工单应全部在内存 pending：${JSON.stringify(rt.snapshotReloadTasks().map((i) => i.taskId))}`);
		for (const item of inMemory) {
			assert(item.reworkPrompt?.includes("补充边界测试"), `任务 ${item.taskId} 的 pending 应携带 reworkPrompt`);
			assert(Boolean(item.priorReportKey), `任务 ${item.taskId} 的 pending 应携带 priorReportKey 以覆写原报告`);
		}
		const storedAll = readTasks(paths).filter((item) => reactivatedIds.includes(item.taskId));
		assert(storedAll.length === 2, `磁盘 tasks.json 应持久化两条返工任务：${JSON.stringify(readTasks(paths).map((i) => i.taskId))}`);
		for (const item of storedAll) {
			assert(item.reworkPrompt?.includes("补充边界测试") && Boolean(item.priorReportKey), `tasks.json 条目 ${item.taskId} 应带 reworkPrompt 与 priorReportKey`);
		}
		assert(inserts.length === 2, `两条 rework_task 各插入一次，实际 ${inserts.length} 条：${JSON.stringify(inserts)}`);
		assert(inserts.every((text) => text.includes("补充边界测试")), `插入的触发消息应含打回内容：${JSON.stringify(inserts)}`);
		// 插入那一刻（早于任何异步唤醒完成）两条工单就必须已经持久化并可恢复。
		assert(
			pendingAtInsert !== null && reactivatedIds.every((id) => pendingAtInsert.includes(id)),
			`第二条插入发生时两条返工都必须已在内存 pending：${JSON.stringify(pendingAtInsert)}`,
		);
		assert(
			storedAtInsert !== null && reactivatedIds.every((id) => storedAtInsert.includes(id)),
			`第二条插入发生时两条返工都必须已落盘 tasks.json：${JSON.stringify(storedAtInsert)}`,
		);
		assert(t3.taskId !== t1.taskId && t3.taskId !== t2.taskId, "忙碌中的第三条任务不应被误打回");

		// 2) 忙碌回合结束后，两条返工都回到 pending_review，不留 active 孤儿。
		//    这两条是搭乘进来的：没有可归属的正式回复，回合结束后各续跑一轮，故要排空到底。
		holdRunning.resolve();
		assert((await drainPending(rt)) === 0, `返工续跑回合结束后不应再有待办：${JSON.stringify(rt.snapshotReloadTasks().map((i) => i.taskId))}`);
		const afterReview = rt.assignedTasksOf("r1");
		for (const id of [t1.taskId, t2.taskId, t3.taskId]) {
			const rec = afterReview.find((r) => r.taskId === id);
			assert(rec?.state === "pending_review", `任务 ${id} 完成后应回到 pending_review：${JSON.stringify(afterReview.map((r) => `${r.taskId}:${r.state}`))}`);
		}
		const leftover = rt.snapshotReloadTasks().map((item) => item.taskId);
		assert(!leftover.includes(t1.taskId) && !leftover.includes(t2.taskId), `返工完成后退回 pending 队列：${JSON.stringify(leftover)}`);
		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("task-model/r2-5-multi-nonwrite-rework-insert-fails：忙碌非写成员一次打回多张时插入触发失败，两条返工改走串行队列并全部执行完回到 pending_review", async () => {
	const { readTasks } = await load("workflow/task-journal.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-r2-5-insert-fail-"));
	try {
		const { paths } = buildSampleTeam(dir);
		const rt = new StewardRuntime({ cwd: dir, sessionId: "sess-r2-5-insert-fail", deliverToBoss: () => {} });
		const inserts = [];
		let pendingAtInsert = null;
		let storedAtInsert = null;
		rt.pool.insert = async (_name, text) => {
			inserts.push(text);
			pendingAtInsert = rt.snapshotReloadTasks().map((item) => item.taskId);
			storedAtInsert = readTasks(paths).map((item) => item.taskId);
			throw new Error("插入失败：成员会话已关闭");
		};
		rt.pool.say = async () => {};
		rt.pool.abort = async () => {};
		const reworks = [];
		let round = 0;
		const enteredRunning = Promise.withResolvers();
		const holdRunning = Promise.withResolvers();
		rt.pool.runTask = async (_name, _prompt, _timeout, signal) => {
			round += 1;
			if (round <= 2) return { status: "done", text: `第 ${round} 条审查初稿` };
			if (round === 3) {
				enteredRunning.resolve();
				await holdRunning.promise;
				if (signal?.aborted) return { status: "failed", text: "", error: "cancelled" };
				return { status: "done", text: "第三条审查完成" };
			}
			reworks.push(`返工回合 ${round}`);
			if (signal?.aborted) return { status: "failed", text: "", error: "cancelled" };
			return { status: "done", text: "已补齐边界测试" };
		};

		const t1 = await rt.createTask("r1", "审查模块 A");
		await rt.settlePending(3000);
		const t2 = await rt.createTask("r1", "审查模块 B");
		await rt.settlePending(3000);
		const t3 = await rt.createTask("r1", "审查模块 C");
		await enteredRunning.promise;

		const rw1 = await rt.reworkTask("boss", t1.taskId, "初稿 1 请补充边界测试后重提");
		assert(rw1.ok, `触发插入失败不应让 reworkTask t1 整体失败：${rw1.message}`);
		const rw2 = await rt.reworkTask("boss", t2.taskId, "初稿 2 请补充边界测试后重提");
		assert(rw2.ok, `触发插入失败不应让 reworkTask t2 整体失败：${rw2.message}`);
		assert(inserts.length === 2, `两条 rework_task 各尝试插入一次，实际 ${inserts.length} 条`);
		// 插入失败时，补位走的不是「跳过」：两条返工仍在 pending 与快照里，等串行队列执行。
		assert(
			pendingAtInsert !== null && [t1.taskId, t2.taskId].every((id) => pendingAtInsert.includes(id)),
			`插入失败后两条返工都应仍在内存 pending：${JSON.stringify(pendingAtInsert)}`,
		);
		assert(
			storedAtInsert !== null && [t1.taskId, t2.taskId].every((id) => storedAtInsert.includes(id)),
			`插入失败后两条返工都应仍在 tasks.json：${JSON.stringify(storedAtInsert)}`,
		);

		holdRunning.resolve();
		assert((await drainPending(rt)) === 0, `返工续跑回合结束后不应再有待办：${JSON.stringify(rt.snapshotReloadTasks().map((i) => i.taskId))}`);
		assert(reworks.length === 2, `两条返工都应被串行队列执行，实际 ${reworks.length} 条：${JSON.stringify(reworks)}`);
		const after = rt.assignedTasksOf("r1");
		for (const id of [t1.taskId, t2.taskId, t3.taskId]) {
			const rec = after.find((r) => r.taskId === id);
			assert(rec?.state === "pending_review", `任务 ${id} 完成后应回到 pending_review：${JSON.stringify(after.map((r) => `${r.taskId}:${r.state}`))}`);
		}
		const leftover = rt.snapshotReloadTasks().map((item) => item.taskId);
		assert(!leftover.includes(t1.taskId) && !leftover.includes(t2.taskId), `返工完成后退回 pending 队列：${JSON.stringify(leftover)}`);
		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("task-model/r2-5-multi-nonwrite-rework-cancel-during-insert：插入触发期间被取消的那条返工不挂并行、不再执行，其余照常执行完回到 pending_review", async () => {
	const { readTasks } = await load("workflow/task-journal.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-r2-5-cancel-insert-"));
	try {
		const { paths } = buildSampleTeam(dir);
		const rt = new StewardRuntime({ cwd: dir, sessionId: "sess-r2-5-cancel-insert", deliverToBoss: () => {} });
		const inserts = [];
		let cancelledId = "";
		rt.pool.insert = async (_name, text) => {
			inserts.push(text);
			// 模拟成员处理触发消息时上级取消掉其中一张返工。
			await rt.finishTask("boss", cancelledId, { outcome: "cancelled", summary: "插入期间取消" });
			return "";
		};
		rt.pool.say = async () => {};
		rt.pool.abort = async () => {};
		const reworks = [];
		let round = 0;
		const enteredRunning = Promise.withResolvers();
		const holdRunning = Promise.withResolvers();
		rt.pool.runTask = async (_name, _prompt, _timeout, signal) => {
			round += 1;
			if (round <= 2) return { status: "done", text: `第 ${round} 条审查初稿` };
			if (round === 3) {
				enteredRunning.resolve();
				await holdRunning.promise;
				if (signal?.aborted) return { status: "failed", text: "", error: "cancelled" };
				return { status: "done", text: "第三条审查完成" };
			}
			reworks.push(`返工回合 ${round}`);
			if (signal?.aborted) return { status: "failed", text: "", error: "cancelled" };
			return { status: "done", text: "已补齐边界测试" };
		};

		const t1 = await rt.createTask("r1", "审查模块 A");
		await rt.settlePending(3000);
		const t2 = await rt.createTask("r1", "审查模块 B");
		await rt.settlePending(3000);
		const t3 = await rt.createTask("r1", "审查模块 C");
		await enteredRunning.promise;

		cancelledId = t1.taskId;
		const rw1 = await rt.reworkTask("boss", t1.taskId, "初稿 1 请补充边界测试后重提");
		assert(!rw1.ok, `插入期间被取消的单条返工应显式失败：${JSON.stringify(rw1)}`);
		const rw2 = await rt.reworkTask("boss", t2.taskId, "初稿 2 请补充边界测试后重提");
		assert(rw2.ok, `未取消的返工 t2 应成功：${rw2.message}`);
		// finish_task 取消时也会给成员插入一条通知，所以只数打回触发那两条。
		assert(inserts.filter((text) => text.includes("补充边界测试")).length === 2, `两条返工应各插入一次，实际 ${JSON.stringify(inserts)}`);
		assert(!rt.snapshotReloadTasks().some((item) => item.taskId === cancelledId), `被取消的返工不应再留在 pending：${JSON.stringify(rt.snapshotReloadTasks().map((i) => i.taskId))}`);
		assert(!readTasks(paths).some((item) => item.taskId === cancelledId), `被取消的返工不应再留在 tasks.json：${JSON.stringify(readTasks(paths).map((i) => i.taskId))}`);

		holdRunning.resolve();
		assert((await drainPending(rt)) === 0, `返工续跑回合结束后不应再有待办：${JSON.stringify(rt.snapshotReloadTasks().map((i) => i.taskId))}`);
		// 未被取消的那条先搭载当前回合（插入成功即挂进 concurrentTasks，不另起并行回合）；
		// 但它没有可归属自己的正式回复，主回合结束后按 F8 口径续跑一轮，而不是复用主回合正文。
		assert(reworks.length === 1, `未被取消的返工应在主回合结束后续跑一轮，实际 ${reworks.length} 条：${JSON.stringify(reworks)}`);
		const after = rt.assignedTasksOf("r1");
		assert(!after.some((r) => r.taskId === cancelledId), `被取消的返工不应留在账本：${JSON.stringify(after.map((r) => r.taskId))}`);
		for (const id of [t2.taskId, t3.taskId]) {
			const rec = after.find((r) => r.taskId === id);
			assert(rec?.state === "pending_review", `任务 ${id} 完成后应回到 pending_review：${JSON.stringify(after.map((r) => `${r.taskId}:${r.state}`))}`);
		}
		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("task-model/r2-5-truncated-goal-get-task：草案生成前新任务目标超长被截断时，get_task() 应返回完整目标全文", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-r2-5-"));
	try {
		buildSampleTeam(dir);
		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		const tailMarker = "末尾关键要求：必须保留全部兼容接口并输出回滚脚本";
		const longGoal = `${"前置背景描述与上下文细节。".repeat(30)}${tailMarker}`;
		rt.setTask(longGoal);

		const state = rt.stewardState()?.state ?? "";
		assert(state.includes("完整目标：get_task()") && !state.includes(tailMarker), `超长目标应在 [GOAL] 截断并提示 get_task()：\n${state}`);
		const full = rt.getTaskText();
		assert(full.includes("[GOAL]") && full.includes(tailMarker), `草案尚未生成时 get_task() 必须返回完整目标：\n${full}`);
		const byGoalId = rt.getTaskText({ taskId: "goal" });
		assert(byGoalId.includes(tailMarker), `get_task({ taskId: "goal" }) 也应返回完整目标：\n${byGoalId}`);
		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("task-model/empty-body：空/纯空白正文不得建单或写笔记，非空正文原样落盘", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-empty-body-"));
	try {
		const { paths } = buildSampleTeam(dir);
		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.start();
		const ledgerCount = () => rt.assignedTasksOf("w1").length;
		const diskTaskIds = () => {
			if (!existsSync(paths.tasks)) return [];
			return JSON.parse(readFileSync(paths.tasks, "utf8")).tasks.map((t) => t.taskId);
		};

		// 1) boss 直派纯空白正文：必须可读拒绝，账本与 tasks.json 零新增。
		const before = ledgerCount();
		let rejected = "";
		try {
			await rt.createTask("w1", "   ");
		} catch (error) {
			rejected = error.message;
		}
		assert(rejected.includes("任务正文不能为空"), `空白正文应被可读拒绝，实际 ${JSON.stringify(rejected)}`);
		assert(ledgerCount() === before, `空白正文不得进账本，实际 ${before} -> ${ledgerCount()}`);
		assert(diskTaskIds().length === 0, `空白正文不得落盘，实际 ${JSON.stringify(diskTaskIds())}`);

		// 2) 聚焦成员的直聊入口走同一套校验。
		rt.focusOn("w1");
		let sayRejected = "";
		try {
			await rt.sayFocused("\t  \n");
		} catch (error) {
			sayRejected = error.message;
		}
		assert(sayRejected.includes("任务正文不能为空"), `sayFocused 空白正文应被拒，实际 ${JSON.stringify(sayRejected)}`);
		assert(ledgerCount() === before, `sayFocused 空白正文不得进账本，实际 ${before} -> ${ledgerCount()}`);
		assert(diskTaskIds().length === 0, `sayFocused 空白正文不得落盘，实际 ${JSON.stringify(diskTaskIds())}`);

		// 3) 纯空白笔记不写盘、不覆盖已有内容、不产生空文件。
		let noteRejected = "";
		try {
			rt.writeNotes("w1", "   ");
		} catch (error) {
			noteRejected = error.message;
		}
		assert(noteRejected.includes("笔记内容不能为空"), `空白笔记应被拒，实际 ${JSON.stringify(noteRejected)}`);
		const notePath = join(paths.notes, "w1.md");
		assert(!existsSync(notePath), `空白笔记不得产生文件：${notePath}`);
		rt.writeNotes("w1", "交接笔记：先看 src/index.ts");
		assert(readFileSync(notePath, "utf8") === "交接笔记：先看 src/index.ts", "正常笔记应原样落盘");
		try {
			rt.writeNotes("w1", "  \n \t ");
		} catch {
			// 已断言拒绝文案，这里只验证不覆盖。
		}
		assert(readFileSync(notePath, "utf8") === "交接笔记：先看 src/index.ts", `空白笔记不得覆盖已有内容，实际 ${JSON.stringify(readFileSync(notePath, "utf8"))}`);

		// 4) 对照组：首尾有空白但内容非空，照旧受理且落盘正文逐字节等于传入值。
		const body = "  改 A  边界测试  ";
		const task = await rt.createTask("w1", body);
		const stored = rt.assignedTasksOf("w1").find((t) => t.taskId === task.taskId);
		assert(task.taskId !== undefined && stored !== undefined, "非空正文应正常建单");
		assert(stored.text === body, `落盘正文必须原样保留（不做 trim），实际 ${JSON.stringify(stored?.text)}`);
		assert(diskTaskIds().includes(task.taskId), "非空正文应进任务账本");

		// 5) 空白正文 + 派活契约：契约不能把空白正文「救活」成工单。`formatTaskBrief()` 只要
		//    有一项契约字段就会拼出非空 payload，判空必须在拼接之前。boss 直派与成员委派两条
		//    入口都要拒绝，账本与 tasks.json 零新增；合法正文的契约仍要完整拼装。
		const beforeBrief = ledgerCount();
		const idsBefore = diskTaskIds();
		const blankBrief = {
			files: ["src/index.ts"],
			context: "已核实入口在 createTask",
			boundaries: "只改 src/workflow/runtime.ts",
			verify: "pnpm unit",
		};
		for (const blank of ["   ", "\t\n", " \n\t "]) {
			let briefRejected = "";
			try {
				await rt.createTask("w1", blank, undefined, undefined, blankBrief);
			} catch (error) {
				briefRejected = error.message;
			}
			assert(briefRejected.includes("任务正文不能为空"), `空白正文带契约必须被拒，实际 ${JSON.stringify(briefRejected)}于 ${JSON.stringify(blank)}`);
			assert(ledgerCount() === beforeBrief, `空白正文带契约不得进账本，实际 ${beforeBrief} -> ${ledgerCount()}`);
			assert(JSON.stringify(diskTaskIds()) === JSON.stringify(idsBefore), `空白正文带契约不得落盘，实际 ${JSON.stringify(diskTaskIds())}`);
		}

		// 5b) 成员委派入口（manager 的 delegate 事件）同样拒绝，且不建单、不回落账本。
		const delegateReplies = [];
		rt.pool.insert = async (_name, message) => {
			delegateReplies.push(String(message?.text ?? message ?? ""));
			return "";
		};
		await rt.handleDelegate({ name: "m_fix", generation: 1 }, { task: "  ", target: "w1", ...blankBrief });
		assert(ledgerCount() === beforeBrief, `委派空白正文不得进账本，实际 ${beforeBrief} -> ${ledgerCount()}`);
		assert(JSON.stringify(diskTaskIds()) === JSON.stringify(idsBefore), `委派空白正文不得落盘，实际 ${JSON.stringify(diskTaskIds())}`);
		assert(delegateReplies.some((text) => text.includes("任务正文不能为空")), `委派空白正文应回执可读错误，实际 ${JSON.stringify(delegateReplies)}`);

		// 5c) 对照组：合法正文 + 契约，契约必须完整拼装、正文原样保留。
		const briefTask = await rt.createTask("w1", "修 createTask 判空顺序", undefined, undefined, blankBrief);
		const briefStored = rt.assignedTasksOf("w1").find((t) => t.taskId === briefTask.taskId);
		assert(briefStored !== undefined, "合法正文带契约应正常建单");
		assert(briefStored.text.startsWith("修 createTask 判空顺序"), `正文应保留在最前，实际 ${JSON.stringify(briefStored.text.slice(0, 40))}`);
		for (const line of ["- files: src/index.ts", "- context: 已核实入口在 createTask", "- boundaries: 只改 src/workflow/runtime.ts", "- verify: pnpm unit"]) {
			assert(briefStored.text.includes(line), `契约缺少「${line}」：${briefStored.text}`);
		}

		// 6) 笔记上限与锁：单条超长要留住开头的署名；writeNotes 与成员笔记追加共用同一把路径锁。
		const { appendBoundedNote, MAX_NOTES_CHARS, notesLockName } = await load("workflow/report.js");
		const { ProjectBusyError, acquireProjectLock } = await load("project/lock.js");
		const heading = "—— 阿岩 · 2026-12-04T00:00:00.000Z";
		appendBoundedNote(notePath, `${heading}\n${"A".repeat(MAX_NOTES_CHARS + 500)}`, MAX_NOTES_CHARS, paths.locks);
		const clipped = readFileSync(notePath, "utf8");
		assert(clipped.length <= MAX_NOTES_CHARS, `笔记总长应受限，实际 ${clipped.length}`);
		assert(clipped.includes(heading), `超长笔记必须保留头部署名，实际开头 ${JSON.stringify(clipped.slice(0, 60))}`);
		assert(clipped.includes("本条笔记过长，中间已省略"), "超长笔记应显式标注中间省略");
		const release = acquireProjectLock(join(paths.locks, notesLockName(notePath)), "exclusive");
		try {
			let writeError;
			try {
				rt.writeNotes("w1", "boss 整份覆盖");
			} catch (error) {
				writeError = error;
			}
			assert(writeError instanceof ProjectBusyError, `锁被占时 writeNotes 应报 ProjectBusyError，实际 ${String(writeError)}`);
			let appendError;
			try {
				appendBoundedNote(notePath, "成员追加一条", MAX_NOTES_CHARS, paths.locks);
			} catch (error) {
				appendError = error;
			}
			assert(appendError instanceof ProjectBusyError, `锁被占时成员笔记追加应报 ProjectBusyError，实际 ${String(appendError)}`);
		} finally {
			release();
		}
		assert(readFileSync(notePath, "utf8") === clipped, "锁冲突期间两条路径都不得改写文件");
		rt.writeNotes("w1", "new body");
		assert(readFileSync(notePath, "utf8") === "new body", "writeNotes 应整份覆盖");
		appendBoundedNote(notePath, "追加", MAX_NOTES_CHARS, paths.locks);
		assert(readFileSync(notePath, "utf8").includes("追加"), "释放锁后追加应生效");
		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("task-model/r1-ghost-async-rollback：第二轮校验拒绝时 insert 必须把异常抛给调用方，且账本/正文/事件零新增", async () => {
	const { readTasks } = await load("workflow/task-journal.js");
	const { makeTaskId } = await load("workflow/report.js");
	const { reportFile } = await load("project/paths.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-r1-ghost-async-"));
	try {
		const { paths } = buildSampleTeam(dir);
		const ledger = () => (existsSync(paths.tasks) ? (JSON.parse(readFileSync(paths.tasks, "utf8")).tasks ?? []) : []);
		const worktrees = () => readdirSync(join(paths.root, "worktrees"));
		const writeJournal = (tasks) => writeFileSync(paths.tasks, `${JSON.stringify({ version: 1, tasks }, null, 2)}\n`, "utf8");

		const viz = [];
		const rt = new StewardRuntime({ cwd: dir, sessionId: "sess-r1-ghost-async", deliverToBoss: () => {}, onViz: (event) => viz.push(event) });
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.runTask = async () => ({ status: "done", text: "完成" });
		rt.start();

		// 先建出 worktrees/ 目录，后面「未新建 worktree」的断言才有意义。
		mkdirSync(join(paths.root, "worktrees"), { recursive: true });
		mkdtempSync(join(paths.root, "worktrees", "probe-"));
		const wtBefore = worktrees();

		// 前置：盘上留一条「暂停的当前任务」（不在本运行时 pending 里、代次与成员一致）。
		writeJournal([{ taskId: makeTaskId(), target: "w1", text: "改 A", generation: 1, sessionId: "sess-r1-ghost-async-old", createdAt: Date.now() }]);

		// 注入：第 1 次 hasPausedTask（insert 的预检）放行，第 2 次（registerTask 的校验）拒绝，
		// 复现「预检之后、写 tasks.json 之前被别的会话抢跑」。只换这一处实现，不改生产代码。
		const realHasPausedTask = rt.hasPausedTask.bind(rt);
		let asked = 0;
		rt.hasPausedTask = (target, tasks) => {
			asked += 1;
			return asked === 1 ? false : realHasPausedTask(target, tasks);
		};

		const ghostId = makeTaskId();
		const before = ledger().map((task) => task.taskId);
		const vizBefore = viz.filter((event) => event.kind === "message" && event.messageKind === "assign").length;
		// 硬断言：第二轮校验拒绝必须 reject 到调用方，绝不 return 成功形状。
		await assertRejects(() => rt.insert("w1", "改 B", { taskId: ghostId }), /还有暂停的任务/);
		assert(asked === 2, `注入应恰好被调用两次（预检 + 校验）：${asked}`);

		// (a) 账本零新增
		const after = ledger().map((task) => task.taskId);
		assert(after.length === before.length, `账本条数应不变：${before.length} -> ${after.length}`);
		assert(!after.includes(ghostId), `第二轮校验拒绝后账本必须零新增：${JSON.stringify(after)}`);
		// (b) 无 pending、无 tasks.json 快照
		assert(!rt.pending.has(ghostId), "被拒工单不得留在 pending 里");
		assert(!readTasks(paths).some((task) => task.taskId === ghostId), "被拒工单不得留在 tasks.json 里");
		// (c) 未新建 worktree
		assert(worktrees().length === wtBefore.length, `不得为被拒的工单新建 worktree：${JSON.stringify(wtBefore)} -> ${JSON.stringify(worktrees())}`);
		// (d) 超长正文文件不存在（被拒的正文不落盘）
		const longBody = `改 B 超长正文 ${"x".repeat(2000)}`;
		await assertRejects(() => rt.insert("w1", longBody, { taskId: ghostId }), /还有暂停的任务/);
		assert(!existsSync(join(paths.root, "tasks", `${ghostId}.md`)), `被拒派活不得留下正文文件：tasks/${ghostId}.md`);
		// (e) 没有 assign 型 viz 事件
		assert(
			viz.filter((event) => event.kind === "message" && event.messageKind === "assign" && event.taskId === ghostId).length === 0,
			`被拒派活不得发出 assign 事件：${JSON.stringify(viz.filter((event) => event.taskId === ghostId))}`,
		);
		assert(viz.filter((event) => event.kind === "message" && event.messageKind === "assign").length === vizBefore, "被拒派活不得新增任何 assign 事件");

		// (f) 清掉暂停任务后正常派活仍然成功（不是永久拒绝）
		writeJournal([]);
		rt.reload();
		const ok = await rt.insert("w1", "改 F", { taskId: makeTaskId() });
		await rt.settlePending(3000);
		assert(ledger().some((task) => task.taskId === ok.taskId), `恢复后正常派活必须入账：${ok.taskId}`);

		// (g) 保留语义：taskId 已在统一账本里（真在跑），再派 → 拒绝，但账本那条不能被删。
		const dup = makeTaskId();
		const dupCreatedAt = Date.now();
		writeFileSync(
			paths.tasks,
			`${JSON.stringify({
				version: 2,
				tasks: [
					...ledger(),
					{
						taskId: dup,
						target: "w2",
						assigner: "boss",
						assignerLabel: "boss",
						text: "改 D",
						state: "active",
						reportPath: reportFile(paths, dup),
						createdAt: dupCreatedAt,
						generation: 1,
						run: {
							sessionId: "sess-r1-ghost-async",
							sender: "boss",
							generation: 1,
							acceptedAt: dupCreatedAt,
						},
					},
				],
			}, null, 2)}\n`,
			"utf8",
		);
		rt.reload();
		await assertRejects(() => rt.insert("w1", "改 D", { taskId: dup }), new RegExp(`任务 ${dup} 已存在`));
		assert(ledger().filter((task) => task.taskId === dup).length === 1, `已进 tasks.json 的工单必须保留且不重复：${dup}`);
		assert(ledger().some((task) => task.taskId === ok.taskId), "回滚不得误删别的在跑工单");

		await rt.settlePending(3000);
		await rt.stopAndWait();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("task-model/r1-ghost-insert-async：成功派活必须异步立刻返回（insert 已 resolve 而任务仍在跑）", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-r1-ghost-async-ok-"));
	// 挂起回合的放行开关放到 try 外，finally 里才够得着（断言失败也必须放行，否则收尾 settlePending 会卡死）。
	const hold = Promise.withResolvers();
	try {
		buildSampleTeam(dir);
		const rt = new StewardRuntime({ cwd: dir, sessionId: "sess-r1-ghost-async-ok", deliverToBoss: () => {} });
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		// 显式进入信号：`Promise.withResolvers()` 没有 `settled` 字段，只能靠 entered 自报开工。
		const entered = Promise.withResolvers();
		rt.pool.runTask = async () => {
			entered.resolve();
			await hold.promise;
			return { status: "done", text: "跑完了" };
		};

		const task = await rt.insert("w1", "改 G", { taskId: "t-20261201000000-asyncok" });
		assert(rt.pending.has(task.taskId), `insert 已返回但任务应仍在跑：pending=${JSON.stringify([...rt.pending.keys()])}`);
		const startedInTime = await Promise.race([
			entered.promise.then(() => true),
			new Promise((resolve) => setTimeout(() => resolve(false), 1500)),
		]);
		assert(startedInTime, "任务应真正开始执行（insert 不得 await 整张工单）");
		// 断言通过后再放行挂起回合，否则 settlePending 会等到超时（finally 里还会再放一次，幂等）。
		hold.resolve();
		if (startedInTime) await rt.settlePending(3000);
		assert(rt.assignedTasksOf("w1").some((task) => task.state === "pending_review"), "跑完后应进入 pending_review");
		await rt.stopAndWait();
	} finally {
		// 任何断言失败都要先把 runTask 的挂起回合放行，否则收尾的 settlePending 会被卡死。
		hold.resolve();
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("task-model/r1-ghost-queue-order：排回合前账本写抛错时，登记必须撤回且不得动到该成员既有的队尾", async () => {
	const { readTasks } = await load("workflow/task-journal.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-r1-ghost-qorder-"));
	const hold = Promise.withResolvers();
	try {
		const { paths } = buildSampleTeam(dir);
		const ledgerIds = () =>
			existsSync(paths.tasks) ? (JSON.parse(readFileSync(paths.tasks, "utf8")).tasks ?? []).map((task) => task.taskId) : [];
		const rt = new StewardRuntime({ cwd: dir, sessionId: "sess-r1-ghost-qorder", deliverToBoss: () => {}, onViz: () => {} });
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		const entered = [];
		rt.pool.runTask = async (target) => {
			entered.push(target);
			await hold.promise;
			return { status: "done", text: "完成" };
		};
		rt.start();

		// 先挂一条真任务在跑：这样 `taskQueues` 里已经有该成员的链，能验证回滚不会把既有队尾一起摘掉。
		const keepId = "t-20261201000000-qorder-keep";
		const keep = await rt.insert("w1", "先跑着的任务", { taskId: keepId });
		await Promise.race([new Promise((resolve) => setTimeout(resolve, 800)), Promise.resolve()]);
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert(rt.taskQueues.has("w1"), "先跑的任务应已排进 taskQueues（否则后面对照没有意义）");
		const chainBefore = rt.taskQueues.get("w1");
		assert(rt.pending.has(keep.taskId), "先跑的任务应在 pending 里");

		// 第 1 次账本写入之后，注入失败只作用在下面那次幽灵派活上。
		const realMutate = rt.tasks.mutateAssignedTasks.bind(rt.tasks);
		let failNext = false;
		rt.tasks.mutateAssignedTasks = (mutate, options) => {
			if (failNext) {
				failNext = false;
				throw new Error("注入：账本写盘失败");
			}
			return realMutate(mutate, options);
		};
		const ghostId = "t-20261201000000-qorder";
		const ghostText = "幽灵任务。".repeat(Math.ceil((MEMBER_TASK_MAX_CHARS + 400) / 5));
		assert(ghostText.length > MEMBER_TASK_MAX_CHARS, "幽灵正文必须超过落盘阈值，才能验证正文文件也被清掉");
		const before = ledgerIds();
		failNext = true;
		await assertRejects(() => rt.insert("w1", ghostText, { taskId: ghostId }), /注入：账本写盘失败/, "账本写失败必须 reject 到调用方");

		// (a) 本次派活零残留：账本、pending、tasks.json 快照、超长正文
		assert(!ledgerIds().includes(ghostId), `账本不得留下这条：${JSON.stringify(ledgerIds())}`);
		assert(ledgerIds().length === before.length, `账本条数应回到原样：${before.length} -> ${ledgerIds().length}`);
		assert(!rt.pending.has(ghostId), "失败后不得留下已登记的 pending（幽灵）");
		assert(!rt.taskPromises.has(ghostId), "失败后不得留下回合 promise");
		assert(!readTasks(paths).some((task) => task.taskId === ghostId), "失败后不得留在 tasks.json");
		assert(!existsSync(join(paths.root, "tasks", `${ghostId}.md`)), "失败后不得留下超长正文文件");

		// (b) 任务未启动：pool.runTask 只跑过既有那条
		assert(entered.length === 1 && entered[0] === "w1", `幽灵任务绝不能进入执行：${JSON.stringify(entered)}`);

		// (c) 既有队尾不被误伤：队列链还是原来那条，既有任务仍在 pending 里
		assert(rt.taskQueues.get("w1") === chainBefore, "回滚不得摘掉该成员既有的队尾");
		assert(rt.pending.has(keep.taskId), "既有任务不得被回滚带走");

		// 修好注入后正常派活仍要成功（且不阻塞：insert 立即返回、pending 已登记）。
		rt.tasks.mutateAssignedTasks = realMutate;
		hold.resolve();
		await rt.settlePending(3000);
		const next = await rt.insert("w1", "改 N", { taskId: "t-20261201000000-qorder-ok" });
		assert(rt.pending.has(next.taskId), "恢复后派活必须真的登记上");
		await rt.settlePending(3000);
		await rt.stopAndWait();
	} finally {
		// 任何断言失败都要放行挂起回合，否则收尾会卡死。
		hold.resolve();
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("task-model/r1-ghost-assign-ledger-fail：账本首次写入失败时 insert 必须 reject，且不动既有队尾、不启动任务", async () => {
	const { readTasks } = await load("workflow/task-journal.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-r1-ghost-assignfail-"));
	const hold = Promise.withResolvers();
	try {
		const { paths } = buildSampleTeam(dir);
		const rt = new StewardRuntime({ cwd: dir, sessionId: "sess-r1-ghost-assignfail", deliverToBoss: () => {}, onViz: () => {} });
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		const entered = [];
		rt.pool.runTask = async (target) => {
			entered.push(target);
			await hold.promise;
			return { status: "done", text: "完成" };
		};
		rt.start();

		// 先挂一条真任务，让 taskQueues 里已存在该成员的链（用于验证「不误伤既有队尾」）。
		const keepId = "t-20261201000000-assignfail-keep";
		const keep = await rt.insert("w1", "先跑着的任务", { taskId: keepId });
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert(rt.taskQueues.has("w1"), "先跑的任务应已排进 taskQueues");
		const chainBefore = rt.taskQueues.get("w1");
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert(rt.pending.has(keep.taskId), "先跑的任务应在 pending 里");

		// 账本写入：①insert 自己那次（注入失败）②catch 里的撤回（放行）。
		const real = rt.tasks.mutateAssignedTasks.bind(rt.tasks);
		let calls = 0;
		rt.tasks.mutateAssignedTasks = (mutate, options) => {
			calls += 1;
			if (calls === 1) throw new Error("账本写失败（注入）");
			return real(mutate, options);
		};
		const ghostId = "t-20261201000000-assignfail";
		// 用超长正文触发 `tasks/<id>.md` 落盘，验证回滚把正文也清掉。
		const ghostText = "幽灵任务。".repeat(Math.ceil((MEMBER_TASK_MAX_CHARS + 400) / 5));
		assert(ghostText.length > MEMBER_TASK_MAX_CHARS, "幽灵正文必须超过落盘阈值");
		const enteredBefore = entered.length;
		const ledgerCountBefore = readTasks(paths).length;

		await assertRejects(() => rt.insert("w1", ghostText, { taskId: ghostId }), /账本写失败（注入）/);

		assert(readTasks(paths).length === ledgerCountBefore, `账本条数应不变：${ledgerCountBefore} -> ${readTasks(paths).length}`);

		assert(!rt.pending.has(ghostId), "失败后不得留下已登记的 pending（幽灵）");
		assert(!readTasks(paths).some((task) => task.taskId === ghostId), "失败后不得留在 tasks.json");
		assert(!existsSync(join(paths.root, "tasks", `${ghostId}.md`)), `失败后不得留下超长正文文件：tasks/${ghostId}.md`);
		assert(!rt.taskPromises.has(ghostId), "失败后不得留下回合 promise");
		assert(!rt.assignedTasks.has(ghostId), "内存账本也不许留下这条");
		// 任务未启动：pool.runTask 只在既有那条上跑过
		assert(entered.length === enteredBefore, `幽灵任务绝不能进入执行：${JSON.stringify(entered)}`);
		// 不误伤既有队尾
		assert(rt.taskQueues.get("w1") === chainBefore, "回滚不得摘掉该成员既有的队尾");
		assert(rt.pending.has(keep.taskId), "既有任务不得被回滚带走");

		// 修好注入后正常派活仍成功。
		rt.tasks.mutateAssignedTasks = real;
		hold.resolve();
		await rt.settlePending(3000);
		const next = await rt.insert("w1", "改 N", { taskId: "t-20261201000000-assignfail-ok" });
		assert(rt.pending.has(next.taskId), "恢复后派活必须真的登记上");
		await rt.settlePending(3000);
		await rt.stopAndWait();
	} finally {
		hold.resolve();
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("task-model/r1-ghost-queue-sync-throw：排回合同步抛错时 insert 必须 reject 原错，账本/正文/事件零残留且既有队尾完好", async () => {
	const { readTasks } = await load("workflow/task-journal.js");
	const { makeTaskId } = await load("workflow/report.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-r1-ghost-qsync-"));
	const hold = Promise.withResolvers();
	try {
		const { paths } = buildSampleTeam(dir);
		const ledgerIds = () =>
			existsSync(paths.tasks) ? (JSON.parse(readFileSync(paths.tasks, "utf8")).tasks ?? []).map((task) => task.taskId) : [];
		const viz = [];
		const rt = new StewardRuntime({ cwd: dir, sessionId: "sess-r1-ghost-qsync", deliverToBoss: () => {}, onViz: (event) => viz.push(event) });
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		const entered = [];
		rt.pool.runTask = async (target) => {
			entered.push(target);
			await hold.promise;
			return { status: "done", text: "完成" };
		};
		rt.start();

		// 先挂一条真任务在跑：让该成员的 taskQueues 里已有链，才能验证回滚不会摘掉既有队尾。
		const keepId = "t-20261201000000-qsync-keep";
		const keep = await rt.insert("w1", "先跑着的任务", { taskId: keepId });
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert(rt.taskQueues.has("w1"), "先跑的任务应已排进 taskQueues（否则后面对照没有意义）");
		const chainBefore = rt.taskQueues.get("w1");
		assert(rt.pending.has(keep.taskId), "先跑的任务应在 pending 里");
		const vizBefore = viz.filter((event) => event.kind === "message" && event.messageKind === "assign").length;

		// 边界：排回合这一步同步抛错（`queueTask` 是 insert 的 try 里最后一个副作用）。
		// 只让下一次调用抛，之后换回真实实现 —— 这样「之后可以派活」的断言才有意义。
		const realQueueTask = rt.tasks.queueTask.bind(rt.tasks);
		let failNext = false;
		rt.tasks.queueTask = (taskId, pending, reportPath) => {
			if (failNext) {
				failNext = false;
				throw new Error("注入：排回合同步失败");
			}
			return realQueueTask(taskId, pending, reportPath);
		};
		const ghostId = makeTaskId();
		const ghostText = "幽灵任务。".repeat(Math.ceil((MEMBER_TASK_MAX_CHARS + 400) / 5));
		assert(ghostText.length > MEMBER_TASK_MAX_CHARS, "幽灵正文必须超过落盘阈值，才能验证正文文件也被清掉");
		const before = ledgerIds();
		const enteredBefore = entered.length;
		failNext = true;
		await assertRejects(
			() => rt.createTask("w1", ghostText, undefined, undefined, undefined),
			/注入：排回合同步失败/,
			"排回合同步失败时 insert 必须把原始错误抛给调用方（不能被回滚吞掉）",
		);
		// 注入点必须真的被执行到（否则这条断言没有意义）：失败标志被消费掉了。
		assert(failNext === false, "注入点必须真的被执行到");

		// (a) 账本零新增：本次派活那一行必须撤回，条数回到原样
		assert(!ledgerIds().includes(ghostId), `账本那一行必须被撤回：${JSON.stringify(ledgerIds())}`);
		assert(ledgerIds().length === before.length, `账本条数应回到原样：${before.length} -> ${ledgerIds().length}`);
		assert(!rt.assignedTasks.has(ghostId), "内存账本也不许留下这条");
		// (b) 登记与队列不留半条单
		assert(!rt.pending.has(ghostId), "被回滚的工单不得留在 pending");
		assert(!rt.taskPromises.has(ghostId), "被回滚的工单不得留下回合 promise");
		assert(!readTasks(paths).some((task) => task.taskId === ghostId), "被回滚的工单不得留在 tasks.json");
		assert(!existsSync(join(paths.root, "tasks", `${ghostId}.md`)), `被回滚的派活不得留下正文文件：tasks/${ghostId}.md`);
		// (c) 事件必须一个都没发（发布已挪到 try 之外，这里根本走不到）
		assert(viz.filter((event) => event.taskId === ghostId).length === 0, `被回滚的派活不得留下该 taskId 的界面事件：${JSON.stringify(viz.filter((e) => e.taskId === ghostId))}`);
		assert(
			viz.filter((event) => event.kind === "message" && event.messageKind === "assign").length === vizBefore,
			"被回滚的派活不得新增任何 assign 事件",
		);
		// (d) 既有队尾不被误伤，幽灵任务绝不进入执行
		assert(rt.taskQueues.get("w1") === chainBefore, "回滚不得摘掉该成员既有的队尾");
		assert(entered.length === enteredBefore, `幽灵任务绝不能进入执行：${JSON.stringify(entered)}`);
		// (e) 之后的真实派活仍成功，且成功路径确实会发 assign 事件（事件没被挪丢）
		rt.tasks.queueTask = realQueueTask;
		hold.resolve();
		await rt.settlePending(3000);
		const next = await rt.createTask("w1", "改 N", undefined, undefined, undefined);
		assert(rt.pending.has(next.taskId), "恢复后派活必须真的登记上");
		assert(
			viz.some((event) => event.kind === "message" && event.messageKind === "assign" && event.taskId === next.taskId),
			`成功派活必须发出 assign 事件：${JSON.stringify(viz.filter((e) => e.taskId === next.taskId))}`,
		);
		await rt.settlePending(3000);
		await rt.stopAndWait();
	} finally {
		hold.resolve();
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("task-model/r1-ghost-viz-throw-after-queue：排回合成功后才发事件，界面观察者抛错不得回滚已入账已排队的工单", async () => {
	const { readTasks } = await load("workflow/task-journal.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-r1-ghost-vizq-"));
	const hold = Promise.withResolvers();
	try {
		const { paths } = buildSampleTeam(dir);
		const rt = new StewardRuntime({
			cwd: dir,
			sessionId: "sess-r1-ghost-vizq",
			deliverToBoss: () => {},
			// 真实隔离边界的观察者异常：emitViz 内部有 try/catch，界面异常绝不能污染主流程。
			onViz: () => {
				throw new Error("注入：真实界面观察者异常");
			},
		});
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		const entered = [];
		rt.pool.runTask = async (target) => {
			entered.push(target);
			hold.resolve();
			await hold.promise;
			return { status: "done", text: "完成" };
		};
		rt.start();

		const phantomId = "t-20261201000000-vizq";
		// 观察者抛错不影响派活：调用方拿到成功回执，账本入账，回合已排上。
		const task = await rt.createTask("w1", "改 Q", undefined, undefined, undefined);
		assert(rt.assignedTasks.has(task.taskId), `界面观察者抛错不得让派活失败（应为成功回执）：${JSON.stringify({ task, ledger: [...rt.assignedTasks.keys()] })}`);
		assert(rt.pending.has(task.taskId), "界面观察者抛错后工单必须仍在 pending 里跑");
		assert(rt.taskQueues.has("w1"), `回合必须真的排进 taskQueues：${JSON.stringify([...rt.taskQueues.keys()])}`);
		assert(!readTasks(paths).some((t) => t.taskId === phantomId), "不得混入幽灵任务");
		hold.resolve();
		await rt.settlePending(3000);
		assert(entered.length === 1 && entered[0] === "w1", `工单必须真的进入执行：${JSON.stringify(entered)}`);
		assert(rt.assignedTasksOf("w1").some((rec) => rec.taskId === task.taskId && rec.state === "pending_review"), "跑完后应进入 pending_review");
		await rt.stopAndWait();
	} finally {
		hold.resolve();
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("task-model/r1-ghost-rollback-throw：连回滚写盘都失败时，原始错误必须冒到调用方且内存不留半条单", async () => {
	const { readTasks } = await load("workflow/task-journal.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-r1-ghost-rbt-"));
	try {
		const { paths } = buildSampleTeam(dir);
		const rt = new StewardRuntime({ cwd: dir, sessionId: "sess-r1-ghost-rbt", deliverToBoss: () => {}, onViz: () => {} });
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		const entered = [];
		rt.pool.runTask = async (target) => {
			entered.push(target);
			return { status: "done", text: "完成" };
		};
		rt.start();
		// 触发点换成真实边界：排回合这一步同步抛错（事件发布已经挪到 try 之外，不再能触发回滚）。
		// 只让下一次调用抛，之后恢复真实实现 —— 这样「之后该成员还能正常派活」的断言才有意义。
		const realQueueTask = rt.tasks.queueTask.bind(rt.tasks);
		let failNext = false;
		rt.tasks.queueTask = (taskId, pending, reportPath) => {
			if (failNext) {
				failNext = false;
				throw new Error("注入：派活排回合失败");
			}
			return realQueueTask(taskId, pending, reportPath);
		};
		// 第 1 次（insert 自己那次账本写入）放行，第 2 次（catch 里的撤回）失败 → 走非严格兜底分支。
		const realMutate = rt.tasks.mutateAssignedTasks.bind(rt.tasks);
		let mutateCalls = 0;
		rt.tasks.mutateAssignedTasks = (mutate, options) => {
			mutateCalls += 1;
			if (mutateCalls === 2) throw new Error("注入：账本回滚写盘失败");
			return realMutate(mutate, options);
		};
		const ghostId = "t-20261201000000-rbthrow";
		failNext = true;
		// 原始错误必须是「派活排回合失败」，不能被回滚时抛出的「账本回滚写盘失败」盖住。
		await assertRejects(
			() => rt.insert("w1", "改 L", { taskId: ghostId }),
			/注入：派活排回合失败/,
			"连回滚都失败时，调用方必须看到原始错误",
		);
		// 三次：①insert 自己那次（成功）②catch 里的 strict 撤回（被注入打断）③strict 失败后的非严格兜底（成功）。
		assert(mutateCalls === 3, `应为「写账本 → strict 撤回 → 非严格兜底」三次：mutateCalls=${mutateCalls}`);
		// 非严格兜底至少把本进程内存态对齐
		assert(!rt.assignedTasks.has(ghostId), "回滚写盘失败后内存账本也不许留下这条");
		assert(!rt.pending.has(ghostId), "回滚写盘失败后不得留在 pending");
		assert(!rt.taskPromises.has(ghostId), "回滚写盘失败后不得留下回合 promise");
		assert(entered.length === 0, `回滚写盘失败后绝不能进入执行：${JSON.stringify(entered)}`);
		assert(!readTasks(paths).some((task) => task.taskId === ghostId), "回滚写盘失败后不得留在 tasks.json");
		assert(!existsSync(join(paths.root, "tasks", `${ghostId}.md`)), "回滚写盘失败后不得留下正文文件");
		// 之后该成员还能正常派活：回滚没有把成员或队列搞坏。
		rt.tasks.queueTask = realQueueTask;
		const after = await rt.insert("w1", "改 M", { taskId: "t-20261201000000-rbthrow-ok" });
		assert(rt.pending.has(after.taskId), "回滚失败后该成员必须仍能正常接活");
		await rt.settlePending(3000);
		await rt.stopAndWait();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("task-model/r1-ghost-twofront-race：两个前台同时给同一成员派活，不得在账本里留下没有 tasks.json 的幽灵", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-r1-ghost-twofront-"));
	try {
		const { paths } = buildSampleTeam(dir);
		const ledgerTexts = () =>
			existsSync(paths.tasks) ? (JSON.parse(readFileSync(paths.tasks, "utf8")).tasks ?? []).map((task) => task.text) : [];
		const journalTexts = () =>
			existsSync(paths.tasks)
				? (JSON.parse(readFileSync(paths.tasks, "utf8")).tasks ?? []).filter((task) => Boolean(task.run?.sessionId)).map((task) => task.text)
				: [];
		// 12 轮：两个会话在同一 tick 向同一成员派活，第二个必然撞上「登记时发现另一会话已写了同一条记录」
		// 或「成员还有暂停任务」的拒绝。旧实现里这条拒绝被 fire-and-forget 吞掉，账本里留下幽灵。
		let ghostRounds = 0;
		for (let round = 0; round < 12; round += 1) {
			const make = (sessionId) => {
				const rt = new StewardRuntime({ cwd: dir, sessionId, deliverToBoss: () => {} });
				rt.pool.insert = async () => "";
				rt.pool.say = async () => {};
				rt.pool.runTask = async () => {
					await new Promise((resolve) => setTimeout(resolve, 2000));
					return { status: "done", text: sessionId };
				};
				rt.start();
				return rt;
			};
			const rtA = make(`sess-twofront-a-${round}`);
			const rtB = make(`sess-twofront-b-${round}`);
			await Promise.allSettled([
				rtA.createTask("w1", `前台 A 的工单 ${round}`),
				rtB.createTask("w1", `前台 B 的工单 ${round}`),
			]);
			await new Promise((resolve) => setTimeout(resolve, 300));
			const ledger = ledgerTexts();
			const journal = journalTexts();
			if (ledger.some((text) => !journal.includes(text))) ghostRounds += 1;
			rtA.stop();
			rtB.stop();
		}
		assert(ghostRounds === 0, `两个前台并发派活不得留下账本幽灵：${ghostRounds}/12 轮出现 ghost`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("task-model/r1-ghost-zero-side-effects：被拒派活不得在磁盘上新增任何文件、也不得发 assign 事件", async () => {
	const { readTasks } = await load("workflow/task-journal.js");
	const { makeTaskId } = await load("workflow/report.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-r1-ghost-diskdiff-"));
	try {
		const { paths } = buildSampleTeam(dir);
		const { readdirSync: readDir, statSync } = await import("node:fs");
		const tree = (rootDir) => {
			const out = {};
			const walk = (current) => {
				for (const entry of readDir(current, { withFileTypes: true })) {
					const full = join(current, entry.name);
					if (entry.isDirectory()) walk(full);
					else {
						const body = readFileSync(full, "utf8").replace(/\d{13}/g, "<ts>");
						out[full.slice(rootDir.length)] = `${statSync(full).size}:${body.length}`;
					}
				}
			};
			walk(rootDir);
			return out;
		};

		const viz = [];
		const rt = new StewardRuntime({ cwd: dir, sessionId: "sess-r1-ghost-diskdiff", deliverToBoss: () => {}, onViz: (event) => viz.push(event) });
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.runTask = async () => {
			await new Promise((resolve) => setTimeout(resolve, 4000));
			return { status: "done", text: "x" };
		};
		rt.start();
		// 先跑一条长任务，让 w1 进入「有在途工单」的状态，再制造暂停任务。
		await rt.insert("w1", "A 的长跑");
		await new Promise((resolve) => setTimeout(resolve, 100));
		rt.stop();
		writeFileSync(
			paths.tasks,
			`${JSON.stringify({ version: 1, tasks: [{ taskId: makeTaskId(), target: "w1", text: "改 A", generation: 1, sessionId: "sess-r1-ghost-diskdiff-old", createdAt: Date.now() }] }, null, 2)}\n`,
			"utf8",
		);

		const rtB = new StewardRuntime({ cwd: dir, sessionId: "sess-r1-ghost-diskdiff-b", deliverToBoss: () => {}, onViz: (event) => viz.push(event) });
		rtB.pool.insert = async () => "";
		rtB.pool.say = async () => {};
		rtB.pool.runTask = async () => ({ status: "done", text: "ok" });
		rtB.start();
		// 起点快照放在新会话完全起来之后，只比较「被拒派活这一次」造成的磁盘差异。
		await new Promise((resolve) => setTimeout(resolve, 200));
		const before = tree(paths.root);
		const longBody = `被拒派活（长正文）${"z".repeat(9000)}`;
		const refusedId = "t-20261201000000-diskdiff";
		await assertRejects(() => rtB.insert("w1", longBody, { taskId: refusedId }), /还有暂停的任务/);
		await new Promise((resolve) => setTimeout(resolve, 800));

		const after = tree(paths.root);
		const added = Object.keys(after).filter((key) => !(key in before));
		const removed = Object.keys(before).filter((key) => !(key in after));
		const changed = Object.keys(after).filter((key) => key in before && before[key] !== after[key]);
		assert(added.length === 0, `被拒派活不得在 steward 目录下新增任何文件：${JSON.stringify(added)}`);
		assert(removed.length === 0, `被拒派活不得删掉既有文件：${JSON.stringify(removed)}`);
		assert(changed.length === 0, `被拒派活不得改动既有文件：${JSON.stringify(changed)}`);
		assert(!existsSync(join(paths.root, "tasks", `${refusedId}.md`)), `被拒派活不得留下正文文件：tasks/${refusedId}.md`);
		assert(!rtB.pending.has(refusedId), "被拒派活不得留在 pending");
		assert(!readTasks(paths).some((task) => task.taskId === refusedId), "被拒派活不得留在 tasks.json");
		assert(
			viz.filter((event) => event.kind === "message" && event.messageKind === "assign" && event.taskId === refusedId).length === 0,
			`被拒派活不得发出 assign 事件：${JSON.stringify(viz.filter((event) => event.taskId === refusedId))}`,
		);
		await rtB.stopAndWait();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("task-model/r1-ghost-ledger-disk-fails：账本真写不进盘（rename 失败）时 insert 必须 reject，不许返回成功形状", async () => {
	const { readTasks } = await load("workflow/task-journal.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-r1-ghost-diskfail-"));
	try {
		const { paths } = buildSampleTeam(dir);
		const rt = new StewardRuntime({ cwd: dir, sessionId: "sess-r1-ghost-diskfail", deliverToBoss: () => {}, onViz: () => {} });
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		const entered = [];
		rt.pool.runTask = async (target) => {
			entered.push(target);
			return { status: "done", text: "完成" };
		};
		rt.start();
		// 真实写盘失败：账本路径变成目录，writeJsonAtomic 的临时文件 rename 必失败（EISDIR/ENOTEMPTY/EEXIST），
		// 而 mutateAssignedTasks 默认会吞掉这种异常并保留内存态 —— 必须靠 strict 才能 reject 到调用方。
		const ledgerBackup = existsSync(paths.tasks) ? readFileSync(paths.tasks, "utf8") : undefined;
		rmSync(paths.tasks, { force: true });
		mkdirSync(paths.tasks, { recursive: true });
		const before = ledgerBackup === undefined ? [] : (JSON.parse(ledgerBackup).tasks ?? []).map((task) => task.taskId);
		const blockedId = "t-20261201000000-ledgerdisk";
		let outcome = "RESOLVED";
		try {
			await rt.insert("w1", "改 J", { taskId: blockedId });
		} catch {
			outcome = "REJECTED";
		}
		assert(outcome === "REJECTED", `账本写不进盘时 insert 必须 reject，实际 ${outcome}`);
		// 回滚后绝不能有「内存有、盘上无」的半条单，也绝不能真的跑起来。
		assert(!rt.pending.has(blockedId), "账本写失败后不得留在 pending");
		assert(!rt.taskPromises.has(blockedId), "账本写失败后不得留下回合 promise");
		assert(!rt.taskQueues.has("w1"), `账本写失败后不得把回合排进 taskQueues：${JSON.stringify([...rt.taskQueues.keys()])}`);
		assert(entered.length === 0, `账本写失败后绝不能进入执行：${JSON.stringify(entered)}`);
		assert(!existsSync(join(paths.root, "tasks", `${blockedId}.md`)), `账本写失败后不得留下正文文件：tasks/${blockedId}.md`);
		rmSync(paths.tasks, { recursive: true, force: true });
		if (ledgerBackup !== undefined) writeFileSync(paths.tasks, ledgerBackup, "utf8");
		assert(!readTasks(paths).some((task) => task.taskId === blockedId), "账本写失败后不得留在 tasks.json");
		assert(
			(ledgerBackup === undefined ? [] : (JSON.parse(readFileSync(paths.tasks, "utf8")).tasks ?? []).map((task) => task.taskId)).length === before.length,
			"账本条数应回到原样",
		);
		await rt.stopAndWait();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("task-model/r1-ghost-busy-context-reject：忙碌非写成员的上下文推送失败时，派活必须 reject 且账本/快照/正文/assign 零残留、既有队尾不变", async () => {
	const { readTasks } = await load("workflow/task-journal.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-r1-ghost-ctxreject-"));
	const hold = Promise.withResolvers();
	const entered = Promise.withResolvers();
	try {
		const { paths } = buildSampleTeam(dir);
		const ledgerRows = () =>
			existsSync(paths.tasks) ? (JSON.parse(readFileSync(paths.tasks, "utf8")).tasks ?? []) : [];
		const ids = (rows) => rows.map((row) => row.taskId).sort();
		const tasksDirOf = () => (existsSync(join(paths.root, "tasks")) ? readdirSync(join(paths.root, "tasks")) : []);
		const viz = [];
		const rt = new StewardRuntime({
			cwd: dir,
			sessionId: "sess-r1-ghost-ctxreject",
			deliverToBoss: () => {},
			onViz: (event) => viz.push(event),
		});
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.runTask = async () => {
			entered.resolve();
			await hold.promise;
			return { status: "done", text: "第一条审查结论" };
		};
		rt.start();

		// 前置：r1 是 reviewer（非写任务），先让它挂一条正在跑的工单 —— 再派活就走「忙碌非写成员」分支。
		const first = await rt.createTask("r1", "审查任务一");
		await entered.promise;
		assert(rt.taskQueues.has("r1"), `第一条应已排进 taskQueues：${JSON.stringify([...rt.taskQueues.keys()])}`);
		const chainBefore = rt.taskQueues.get("r1");
		const ledgerBefore = ids(ledgerRows());
		const journalBefore = ids(readTasks(paths));
		const tasksDirBefore = tasksDirOf();
		const pendingBefore = new Set(rt.pending.keys());
		const promisesBefore = new Set(rt.taskPromises.keys());

		// 注入：向忙碌的 r1 推送上下文时同步抛出（等价于真实 pool.setContext 被拒）。
		const realSetContext = rt.pool.setContext.bind(rt.pool);
		let rejectCtx = true;
		rt.pool.setContext = async (name, ctx) => {
			if (rejectCtx && name === "r1") throw new Error("注入：上下文推送失败");
			return realSetContext(name, ctx);
		};

		const ghostText = `审查任务二（上下文推送必失败）${"y".repeat(MEMBER_TASK_MAX_CHARS)}`;
		assert(ghostText.length > MEMBER_TASK_MAX_CHARS, "正文必须超过落盘阈值，才能验证正文文件也被清掉");
		// 真实入口：rt.createTask 走到忙碌非写分支并 await 上下文推送。
		await assertRejects(
			() => rt.createTask("r1", ghostText),
			/注入：上下文推送失败/,
			"忙碌成员上下文推送失败必须 reject 到调用方，不能被吞成成功回执",
		);
		rejectCtx = false;

		// (a) 本次派活零残留：账本、pending、tasks.json 快照、超长正文
		assert(JSON.stringify(ids(ledgerRows())) === JSON.stringify(ledgerBefore), `账本不得留下这条：${JSON.stringify(ids(ledgerRows()))}`);
		assert(ledgerRows().length === ledgerBefore.length, `账本条数应回到原样：${ledgerBefore.length} -> ${ledgerRows().length}`);
		const journalAfter = ids(readTasks(paths));
		assert(
			journalAfter.every((id) => journalBefore.includes(id)),
			`tasks.json 不得新增任何登记：${JSON.stringify(journalAfter)} 不在 ${JSON.stringify(journalBefore)}`,
		);
		const extraPending = [...rt.pending.keys()].filter((id) => !pendingBefore.has(id));
		assert(extraPending.length === 0, `pending 不得留下本次登记：${JSON.stringify(extraPending)}`);
		const extraPromises = [...rt.taskPromises.keys()].filter((id) => !promisesBefore.has(id));
		assert(extraPromises.length === 0, `不得留下本次回合 promise：${JSON.stringify(extraPromises)}`);
		const extraFiles = tasksDirOf().filter((file) => !tasksDirBefore.includes(file));
		assert(extraFiles.length === 0, `被拒派活不得留下正文文件：${JSON.stringify(extraFiles)}`);

		// (b) 拒绝路径一条 assign 都不许发（事件必须等真实交付/排队成功之后）
		assert(
			!viz.some((event) => event.kind === "message" && event.messageKind === "assign" && event.taskId !== first.taskId),
			`被拒派活不得发出 assign 事件：${JSON.stringify(viz.filter((event) => event.taskId !== first.taskId))}`,
		);
		assert(
			viz.filter((event) => event.kind === "message" && event.messageKind === "assign" && event.taskId === first.taskId).length === 1,
			"成功派活仍应发出自己的 assign 事件",
		);

		// (c) 既有队尾不被误伤：链还是原来那条，第一条仍在 pending 里并能正常结算
		assert(rt.taskQueues.get("r1") === chainBefore, "回滚不得摘掉该成员既有的队尾");
		assert(rt.pending.has(first.taskId), "既有任务不得被回滚带走");
		hold.resolve();
		await rt.settlePending(3000);
		assert(rt.assignedTasksOf("r1").some((rec) => rec.taskId === first.taskId && rec.state === "pending_review"), "第一条应正常结算为待验收");
		await rt.stopAndWait();
	} finally {
		hold.resolve();
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("task-model/r1-ghost-busy-queue-throw：忙碌非写分支上下文推送期间队尾已结束时，回退排队同步抛错必须 reject 原错且零残留", async () => {
	const { readTasks } = await load("workflow/task-journal.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-r1-ghost-busythrow-"));
	const hold = Promise.withResolvers();
	const entered = Promise.withResolvers();
	try {
		const { paths } = buildSampleTeam(dir);
		const ledgerRows = () =>
			existsSync(paths.tasks) ? (JSON.parse(readFileSync(paths.tasks, "utf8")).tasks ?? []).slice() : [];
		const ids = (rows) => rows.map((row) => row.taskId).sort();
		const tasksDirOf = () => (existsSync(join(paths.root, "tasks")) ? readdirSync(join(paths.root, "tasks")) : []);
		const viz = [];
		const rt = new StewardRuntime({
			cwd: dir,
			sessionId: "sess-r1-ghost-busythrow",
			deliverToBoss: () => {},
			onViz: (event) => viz.push(event),
		});
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.runTask = async () => {
			entered.resolve();
			await hold.promise;
			return { status: "done", text: "第一条审查结论" };
		};
		rt.start();

		const first = await rt.createTask("r1", "审查任务一");
		await entered.promise;
		assert(rt.taskQueues.has("r1"), `第一条应已排进 taskQueues：${JSON.stringify([...rt.taskQueues.keys()])}`);
		const ledgerBefore = ids(ledgerRows());
		const journalBefore = ids(readTasks(paths));
		const tasksDirBefore = tasksDirOf();
		const pendingBefore = new Set(rt.pending.keys());
		const promisesBefore = new Set(rt.taskPromises.keys());

		// 注入：上下文推送期间第一条正好结束（队尾链被自己摘掉），推送返回后必然走「回退独立排队」分支。
		const realSetContext = rt.pool.setContext.bind(rt.pool);
		let endFirstDuringCtx = true;
		rt.pool.setContext = async (name, ctx) => {
			if (endFirstDuringCtx && name === "r1" && rt.pending.size > 1) {
				endFirstDuringCtx = false;
				hold.resolve();
				await new Promise((resolve) => setTimeout(resolve, 120));
			}
			return realSetContext(name, ctx);
		};
		// 注入：回退排队同步抛出（真实场景是 queueTask 里的账本写/入队准备失败）。
		const realQueueTask = rt.tasks.queueTask.bind(rt.tasks);
		let throwQueue = true;
		rt.tasks.queueTask = (...args) => {
			if (throwQueue) {
				hold.resolve();
				throw new Error("注入：回退排队失败");
			}
			return realQueueTask(...args);
		};

		await assertRejects(
			() => rt.createTask("r1", "审查任务二"),
			/注入：回退排队失败/,
			"回退排队同步抛错必须 reject 原错到调用方",
		);
		throwQueue = false;

		// (a) 本次派活零残留：账本、pending、tasks.json 快照
		assert(JSON.stringify(ids(ledgerRows())) === JSON.stringify(ledgerBefore), `账本不得留下这条：${JSON.stringify(ids(ledgerRows()))}`);
		const journalAfter = ids(readTasks(paths));
		assert(
			journalAfter.every((id) => journalBefore.includes(id)),
			`tasks.json 不得新增任何登记：${JSON.stringify(journalAfter)} 不在 ${JSON.stringify(journalBefore)}`,
		);
		const extraPending = [...rt.pending.keys()].filter((id) => !pendingBefore.has(id));
		assert(extraPending.length === 0, `失败后不得留在 pending：${JSON.stringify(extraPending)}`);
		const extraPromises = [...rt.taskPromises.keys()].filter((id) => !promisesBefore.has(id));
		assert(extraPromises.length === 0, `失败后不得留下回合 promise：${JSON.stringify(extraPromises)}`);
		const extraFiles = tasksDirOf().filter((file) => !tasksDirBefore.includes(file));
		assert(extraFiles.length === 0, `失败后不得留下正文文件：${JSON.stringify(extraFiles)}`);

		// (b) 拒绝路径不许发 assign
		assert(
			!viz.some((event) => event.kind === "message" && event.messageKind === "assign" && event.taskId !== first.taskId),
			`被拒派活不得发出 assign 事件：${JSON.stringify(viz.filter((event) => event.taskId !== first.taskId))}`,
		);

		// (c) 既有任务不被回滚带走：第一条已正常结算为待验收、报告真的写出来了
		await rt.settlePending(3000);
		assert(rt.assignedTasksOf("r1").some((rec) => rec.taskId === first.taskId && rec.state === "pending_review"), "既有任务应正常结算为待验收");
		assert(existsSync(rt.assignedTasksOf("r1").find((rec) => rec.taskId === first.taskId).reportPath), "既有任务的报告必须真的写出");

		// 回滚后该成员仍能正常接活（回滚没有把队列/成员搞坏）
		rt.tasks.queueTask = realQueueTask;
		rt.pool.runTask = async () => ({ status: "done", text: "第三条审查结论" });
		const after = await rt.createTask("r1", "审查任务三");
		assert(rt.pending.has(after.taskId), "回滚失败后该成员必须仍能正常接活");
		await rt.settlePending(3000);
		await rt.stopAndWait();
	} finally {
		hold.resolve();
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("task-model/r1-ghost-busy-success-assign：忙碌非写分支真实交付成功后工单入账、加入并发集合并发出 assign 事件", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-r1-ghost-busyok-"));
	const hold = Promise.withResolvers();
	const entered = Promise.withResolvers();
	try {
		buildSampleTeam(dir);
		const viz = [];
		const rt = new StewardRuntime({
			cwd: dir,
			sessionId: "sess-r1-ghost-busyok",
			deliverToBoss: () => {},
			onViz: (event) => viz.push(event),
		});
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.runTask = async () => {
			entered.resolve();
			await hold.promise;
			return { status: "done", text: "第一条审查结论" };
		};
		rt.start();

		const first = await rt.createTask("r1", "审查任务一");
		await entered.promise;
		const second = await rt.createTask("r1", "审查任务二");
		const rec = rt.assignedTasksOf("r1").find((row) => row.taskId === second.taskId);
		assert(rec?.state === "active", `真实交付成功后应入账为 active：${JSON.stringify(rec)}`);
		assert(rt.concurrentTasks.has(second.taskId), "真实交付成功后应加入 concurrentTasks");
		assert(
			viz.some((event) => event.kind === "message" && event.messageKind === "assign" && event.taskId === second.taskId),
			`成功交付必须发出 assign 事件：${JSON.stringify(viz.filter((event) => event.taskId === second.taskId))}`,
		);
		assert(rt.pending.has(first.taskId), "第一条不受影响");
		hold.resolve();
		rt.stop();
	} finally {
		hold.resolve();
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("task-model/r1-ghost-busy-keep-settled：忙碌分支失败回滚不得抹掉别处已合法结算的记录", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-r1-ghost-keepsettled-"));
	const hold = Promise.withResolvers();
	const entered = Promise.withResolvers();
	try {
		const { paths } = buildSampleTeam(dir);
		const rt = new StewardRuntime({ cwd: dir, sessionId: "sess-r1-ghost-keepsettled", deliverToBoss: () => {}, onViz: () => {} });
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.runTask = async () => {
			entered.resolve();
			await hold.promise;
			return { status: "done", text: "第一条审查结论" };
		};
		rt.start();

		const first = await rt.createTask("r1", "审查任务一");
		await entered.promise;
		assert(rt.taskQueues.has("r1"), `第一条应已排进 taskQueues：${JSON.stringify([...rt.taskQueues.keys()])}`);

		// 注入：派活推上下文期间，别处把这条记录结算成 pending_review（等价于成员已合法交卷），
		// 随后上下文推送才失败 —— 回滚必须保留这条已被别人处理过的记录。
		const realSetContext = rt.pool.setContext.bind(rt.pool);
		let settledId = "";
		rt.pool.setContext = async (name, ctx) => {
			if (!settledId && name === "r1") {
				rt.tasks.mutateAssignedTasks((tasks, markDirty) => {
					for (const rec of tasks.values()) {
						if (rec.target === "r1" && rec.state === "active" && rec.taskId !== first.taskId) {
							rec.state = "pending_review";
							rec.reportedDone = true;
							settledId = rec.taskId;
							markDirty();
						}
					}
				});
				throw new Error("注入：上下文推送失败");
			}
			return realSetContext(name, ctx);
		};
		await assertRejects(() => rt.createTask("r1", "审查任务二"), /注入：上下文推送失败/, "上下文推送失败必须 reject");

		// 已被别处结算的记录必须原样留在账本里，不能被这次失败回滚抹掉。
		const kept = rt.assignedTasksOf("r1").find((rec) => rec.taskId === settledId);
		assert(kept !== undefined, `已结算记录不得被回滚删除：${JSON.stringify(rt.assignedTasksOf("r1"))}`);
		assert(kept.state === "pending_review" && kept.reportedDone === true, `已结算状态必须保留：${JSON.stringify(kept)}`);
		const onDisk = JSON.parse(readFileSync(paths.tasks, "utf8")).tasks ?? [];
		assert(onDisk.some((rec) => rec.taskId === settledId && rec.state === "pending_review"), `盘上账本也要保留该记录：${JSON.stringify(onDisk)}`);
		// 但本次派活的登记与回合必须撤干净。
		const extraPending = [...rt.pending.keys()].filter((id) => id !== first.taskId);
		assert(extraPending.length === 0, `本次登记仍须撤掉：${JSON.stringify(extraPending)}`);

		hold.resolve();
		await rt.settlePending(3000);
		assert(rt.assignedTasksOf("r1").some((rec) => rec.taskId === first.taskId && rec.state === "pending_review"), "既有任务应正常结算");
		await rt.stopAndWait();
	} finally {
		hold.resolve();
		rmSync(dir, { recursive: true, force: true });
	}
});

/**
 * 把统一账本 `tasks.json` 的原子写临时文件做成目录，让独占创建（`O_EXCL`）报真 `EEXIST`
 * （旧实现的 `writeFileSync` 报 `EISDIR`）。
 * （别用 chmod：`renameSync` 会绕过权限位。）
 */
function injectLedgerWriteFailure(paths) {
	const tmp = `${paths.tasks}.${process.pid}.tmp`;
	mkdirSync(tmp, { recursive: true });
	return () => rmSync(tmp, { recursive: true, force: true });
}

await check(
	"task-model/resume-ledger-fails：真写盘失败时恢复不得执行、不得删快照、计数如实为 0；修好故障后重试成功且每条只跑一次",
	async () => {
		const dir = mkdtempSync(join(tmpdir(), "steward-resume-ledger-"));
		const hold = Promise.withResolvers();
		try {
			const { paths } = buildSampleTeam(dir);
			const diskTasks = () => (existsSync(paths.tasks) ? JSON.parse(readFileSync(paths.tasks, "utf8")).tasks ?? [] : []);
			const diskIds = () => diskTasks().map((task) => task.taskId);
			const ledgerIds = () => diskTasks().map((task) => task.taskId);
			const reports = () => (existsSync(paths.reports) ? readdirSync(paths.reports) : []);

			let runs = 0;
			const first = new StewardRuntime({ cwd: dir, sessionId: "sess-resume-ledger", deliverToBoss: () => {} });
			first.pool.insert = async () => "";
			first.pool.say = async () => {};
			first.pool.runTask = async () => {
				runs += 1;
				await hold.promise;
				return { status: "done", text: "跑完" };
			};
			first.start();
			const idA = "t-20261201000000-resume-a";
			const idB = "t-20261201000000-resume-b";
			await first.insert("w1", "改 A", { taskId: idA });
			await first.insert("w1", "改 B", { taskId: idB });
			await new Promise((resolve) => setTimeout(resolve, 200));
			assert(diskIds().join(",") === [idA, idB].join(","), `前置：两条工单快照应已落盘，实际 ${JSON.stringify(diskIds())}`);
			const journalBefore = readFileSync(paths.tasks, "utf8");
			first.stop();
			hold.resolve();
			await new Promise((resolve) => setTimeout(resolve, 200));
			runs = 0;

			const warnings = [];
			const receipts = [];
			const second = new StewardRuntime({
				cwd: dir,
				sessionId: "sess-resume-ledger",
				deliverToBoss: (text) => receipts.push(text),
				onWarning: (message) => warnings.push(message),
			});
			second.pool.insert = async () => "";
			second.pool.say = async () => {};
			second.pool.runTask = async () => {
				runs += 1;
				return { status: "done", text: "恢复后跑完" };
			};
			second.start();

			const restoreFault = injectLedgerWriteFailure(paths);
			let resumed;
			try {
				resumed = second.resumeTasks();
			} finally {
				restoreFault();
			}
			await new Promise((resolve) => setTimeout(resolve, 800));

			// 契约 5：写盘失败不许计入成功。
			assert(resumed === 0, `账本写不进盘时恢复计数必须为 0，实际 ${resumed}（${JSON.stringify(warnings)}）`);
			assert(warnings.length === 2, `两条失败都应各报一次，实际 ${JSON.stringify(warnings)}`);
			assert(warnings.every((text) => text.includes("已保留任务快照供重试")), `告警文案要点明可重试：${JSON.stringify(warnings)}`);
			// 契约 1：一条都不许真的跑起来。
			assert(runs === 0, `账本写不进盘时不得执行任何一条，实际 runTask ${runs} 次`);
			// 契约 2：无回执、无报告。
			assert(receipts.length === 0, `失败恢复不得发回执，实际 ${receipts.length} 条`);
			assert(reports().length === 0, `失败恢复不得写报告，实际 ${JSON.stringify(reports())}`);
			// 契约 3：快照原样留着（逐字节，含 sessionId 等字段）。
			assert(readFileSync(paths.tasks, "utf8") === journalBefore, `失败恢复不得改动 tasks.json 快照：${readFileSync(paths.tasks, "utf8")}`);
			assert(diskIds().join(",") === [idA, idB].join(","), `快照两条都必须留着：${JSON.stringify(diskIds())}`);
			// 契约 4：不留已 abort、无人驱动的僵尸。
			assert(!second.pending.has(idA) && !second.pending.has(idB), `失败后不得留下僵尸 pending：${JSON.stringify([...second.pending.keys()])}`);
			assert(ledgerIds().join(",") === [idA, idB].join(","), `失败后统一账本原快照应保持原样：${JSON.stringify(ledgerIds())}`);

			// 契约 6：移除故障后同会话重试成功，且每条只跑一次。
			const retried = second.resumeTasks();
			assert(retried === 2, `修好故障后应恢复 2 条，实际 ${retried}`);
			await second.settlePending(5000);
			assert(runs === 2, `重试后每条只跑一次，实际 runTask ${runs} 次`);
			assert(second.assignedTasksOf("w1").length === 2, `重试后两条都应进账本：${JSON.stringify(second.assignedTasksOf("w1"))}`);
			assert(
				second.assignedTasksOf("w1").every((rec) => rec.state === "pending_review"),
				`重试后应全部回到 pending_review：${JSON.stringify(second.assignedTasksOf("w1").map((rec) => [rec.taskId, rec.state]))}`,
			);
			assert(reports().length === 2, `重试后应写出两份报告：${JSON.stringify(reports())}`);
			assert(ledgerIds().join(",") === [idA, idB].join(","), `重试后账本应如实记两条：${JSON.stringify(ledgerIds())}`);
			assert(second.resumeTasks() === 0, "已经恢复完的任务不得被重复拾起");
			await second.stopAndWait();
		} finally {
			hold.resolve();
			rmSync(dir, { recursive: true, force: true });
		}
	},
);

await check(
	"task-model/resume-partial-ledger-fails：部分工单写盘失败时计数与告警按条如实，失败那条仍可重试",
	async () => {
		const dir = mkdtempSync(join(tmpdir(), "steward-resume-partial-"));
		const hold = Promise.withResolvers();
		try {
			const { paths } = buildSampleTeam(dir);
			const diskTasks = () => (existsSync(paths.tasks) ? JSON.parse(readFileSync(paths.tasks, "utf8")).tasks ?? [] : []);
			const first = new StewardRuntime({ cwd: dir, sessionId: "sess-resume-partial", deliverToBoss: () => {} });
			first.pool.insert = async () => "";
			first.pool.say = async () => {};
			first.pool.runTask = async () => {
				await hold.promise;
				return { status: "done", text: "跑完" };
			};
			first.start();
			const idA = "t-20261201000000-partial-a";
			const idB = "t-20261201000000-partial-b";
			await first.insert("w1", "改 A", { taskId: idA });
			await first.insert("w1", "改 B", { taskId: idB });
			await new Promise((resolve) => setTimeout(resolve, 200));
			first.stop();
			hold.resolve();
			await new Promise((resolve) => setTimeout(resolve, 200));

			const warnings = [];
			const ran = [];
			const second = new StewardRuntime({
				cwd: dir,
				sessionId: "sess-resume-partial",
				deliverToBoss: () => {},
				onWarning: (message) => warnings.push(message),
			});
			second.pool.insert = async () => "";
			second.pool.say = async () => {};
			second.pool.runTask = async (_name, prompt) => {
				ran.push(String(prompt ?? ""));
				return { status: "done", text: "恢复后跑完" };
			};
			second.start();

			// 只让第二次账本写入失败：A 成功、B 失败。
			const realMutate = second.tasks.mutateAssignedTasks.bind(second.tasks);
			let calls = 0;
			second.tasks.mutateAssignedTasks = (mutate, options) => {
				calls += 1;
				if (calls === 2) throw new Error("注入：第 2 条账本写盘失败");
				return realMutate(mutate, options);
			};
			let resumed;
			try {
				resumed = second.resumeTasks();
			} finally {
				second.tasks.mutateAssignedTasks = realMutate;
			}
			await new Promise((resolve) => setTimeout(resolve, 800));

			assert(resumed === 1, `A 成功 B 失败时应计 1 条，实际 ${resumed}（${JSON.stringify(warnings)}）`);
			assert(
				warnings.length === 1 && warnings[0].includes(idB),
				`错误信息必须指到失败的那条 B：${JSON.stringify(warnings)}`,
			);
			assert(!ran.some((prompt) => prompt.includes("改 B")), `B 没开工，不能有它的回合：${JSON.stringify(ran)}`);
			// A 已正常跑完并结算，它自己的待验收工单已清掉 run 快照；这里校验 B 的待恢复 run 快照仍在而 A 的 run 快照已清。
			const activeRunIds = diskTasks().filter((task) => Boolean(task.run?.sessionId)).map((task) => task.taskId);
			assert(activeRunIds.join(",") === idB, `B 未开工，其快照必须原样留着：${JSON.stringify(activeRunIds)}`);

			// 移除故障后只补恢复 B 一条。
			const retried = second.resumeTasks();
			assert(retried === 1, `修好故障后只需恢复 B 一条，实际 ${retried}`);
			await second.settlePending(5000);
			assert(
				second.assignedTasksOf("w1").filter((rec) => rec.state === "pending_review").length === 2,
				`两条最终都应 pending_review：${JSON.stringify(second.assignedTasksOf("w1").map((rec) => [rec.taskId, rec.state]))}`,
			);
			await second.stopAndWait();
		} finally {
			hold.resolve();
			rmSync(dir, { recursive: true, force: true });
		}
	},
);

await check(
	"task-model/execute-task-ledger-fails：executeTask 账本写失败必须如实 reject 且零残留，移除故障后同一 taskId 可重试",
	async () => {
		const { reportFile } = await load("project/paths.js");
		const dir = mkdtempSync(join(tmpdir(), "steward-execute-ledger-"));
		try {
			const { paths } = buildSampleTeam(dir);
			const ledgerIds = () =>
				existsSync(paths.tasks) ? (JSON.parse(readFileSync(paths.tasks, "utf8")).tasks ?? []).map((task) => task.taskId) : [];
			const diskIds = () =>
				existsSync(paths.tasks) ? (JSON.parse(readFileSync(paths.tasks, "utf8")).tasks ?? []).map((task) => task.taskId) : [];
			const reports = () => (existsSync(paths.reports) ? readdirSync(paths.reports) : []);

			const ran = [];
			const receipts = [];
			const rt = new StewardRuntime({
				cwd: dir,
				sessionId: "sess-execute-ledger",
				deliverToBoss: (text) => receipts.push(text),
			});
			rt.pool.insert = async () => "";
			rt.pool.say = async () => {};
			rt.pool.runTask = async (_name, prompt) => {
				ran.push(String(prompt ?? ""));
				return { status: "done", text: "跑完" };
			};
			rt.start();
			const taskId = "t-20261201000000-execute-ledger";

			const restoreFault = injectLedgerWriteFailure(paths);
			try {
				await assertRejects(
					() => rt.executeTask(taskId, "w1", "改 E", reportFile(paths, taskId)),
					/EEXIST|EISDIR/,
					"账本写不进盘时 executeTask 必须 reject 真因",
				);
			} finally {
				restoreFault();
			}
			await new Promise((resolve) => setTimeout(resolve, 300));
			// 契约 7：一处都不许留。
			assert(!rt.pending.has(taskId), `失败后不得留下 pending：${JSON.stringify([...rt.pending.keys()])}`);
			assert(!rt.taskPromises.has(taskId) && !rt.taskQueues.has("w1"), "失败后不得留下回合或队列");
			assert(diskIds().join(",") === "", `失败后 tasks.json 不得留下该条：${JSON.stringify(diskIds())}`);
			assert(ledgerIds().join(",") === "", `失败后账本不得留下该条：${JSON.stringify(ledgerIds())}`);
			assert(reports().length === 0, `失败后不得写报告：${JSON.stringify(reports())}`);
			assert(ran.length === 0, `失败后不得执行：${JSON.stringify(ran)}`);
			assert(receipts.length === 0, `失败后不得发回执：${JSON.stringify(receipts)}`);
			// 撤回得干净，同一个 taskId 不能撞「任务已存在」。
			await rt.executeTask(taskId, "w1", "改 E", reportFile(paths, taskId));
			await rt.settlePending(5000);
			assert(ran.length === 1, `重试后应恰好执行一次：${JSON.stringify(ran)}`);
			assert(ledgerIds().join(",") === taskId, `重试后账本应如实记一条：${JSON.stringify(ledgerIds())}`);
			assert(reports().includes(`${taskId}.md`), `重试后应写出报告：${JSON.stringify(reports())}`);
			assert(
				rt.assignedTasksOf("w1").some((rec) => rec.taskId === taskId && rec.state === "pending_review"),
				`重试后应回到 pending_review：${JSON.stringify(rt.assignedTasksOf("w1").map((rec) => [rec.taskId, rec.state]))}`,
			);
			await rt.stopAndWait();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	},
);
await check(
	"task-model/settle-keeps-foreign-pending：结算只摘自己那次登记，别把正在等恢复的同 id 快照摘掉",
	async () => {
		const dir = mkdtempSync(join(tmpdir(), "steward-settle-foreign-"));
		try {
			const { paths } = buildSampleTeam(dir);
			const { ZERO_USAGE } = await load("team/types.js");
			const { reportFile } = await load("project/paths.js");
			const rt = new StewardRuntime({ cwd: dir, sessionId: "sess-settle-foreign", deliverToBoss: () => {} });
			rt.pool.insert = async () => "";
			rt.pool.say = async () => {};
			rt.start();
			const taskId = "t-20261201000000-settle-foreign";
			const member = rt.team.members.w1;
			// 结算入口真正的 pending：这条工单的登记没能落账本，任务快照还在盘上（等恢复）。
			const settled = rt.tasks.newPendingTask("w1", "改 F", undefined, undefined);
			// 内存里同 id 的这一份是另一路径（例如恢复路线）重新登记的，结算不许动它。
			const ownerless = { ...rt.tasks.newPendingTask("w1", "改 F", undefined, undefined) };
			rt.pending.set(taskId, ownerless);
			rt.tasks.settleTaskOutcome({
				taskId,
				pending: settled,
				reportPath: reportFile(paths, taskId),
				startedAt: Date.now() - 1000,
				memberRole: member.role,
				memberDepartment: member.department,
				memberModel: undefined,
				beforeUsage: { usage: ZERO_USAGE, cost: 0 },
				isolation: { isolation: false, reason: "" },
				beforeMainTree: undefined,
				outcome: { status: "failed", text: "", error: "账本没写成" },
				cleanupWarning: undefined,
				retries: 0,
			});
			assert(rt.pending.get(taskId) === ownerless, "结算把别人登记的那条 pending 摘掉了（恢复快照因此丢失）");
			// 反向：结算自己的那条必须真的被摘掉，否则同一 id 之后重试会撞「任务已存在」。
			rt.pending.set(taskId, settled);
			rt.tasks.settleTaskOutcome({
				taskId,
				pending: settled,
				reportPath: reportFile(paths, taskId),
				startedAt: Date.now() - 1000,
				memberRole: member.role,
				memberDepartment: member.department,
				memberModel: undefined,
				beforeUsage: { usage: ZERO_USAGE, cost: 0 },
				isolation: { isolation: false, reason: "" },
				beforeMainTree: undefined,
				outcome: { status: "failed", text: "", error: "账本没写成" },
				cleanupWarning: undefined,
				retries: 0,
			});
			assert(!rt.pending.has(taskId), "结算没摘掉自己那次登记，同一 id 重试会撞「任务已存在」");
			await rt.stopAndWait();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	},
);

await check("task-model/g-unit：失败工单进 pending_review 可返工，存量孤儿按「失败报告 + 无在途 + 无有效日志」判，且正常 pending_review 打回不受未结 pending 影响", async () => {
	const dir = initGitRepo("steward-g-unit-");
	const { reportFile } = await load("project/paths.js");
	const { readTasks, reportStatKey, updateTasks } = await load("workflow/task-journal.js");
	const { readReportDigest: digest } = await load("workflow/suspend.js");
	const unique = () => `t-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
	const writeFailedReport = (path, error) => {
		mkdirSync(join(path, ".."), { recursive: true });
		writeFileSync(path, `# 报告\n\n- status: failed\n- error: ${error}\n\n## Result\n\n(这一轮失败)\n`);
	};
	const seedOrphan = (rt, taskId, path, extra) => {
		rt.tasks.mutateAssignedTasks((tasks, markDirty) => {
			tasks.set(taskId, {
				taskId,
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "写点东西",
				state: "active",
				reportPath: path,
				createdAt: Date.now() - 5000,
				...(extra ?? {}),
			});
			markDirty();
		});
	};
	// 子场景之间必须清掉账本上一条，否则残留的 pending_review 会改变下一条 talk 的 scope 口径。
	const dropRecord = (rt, taskId) => {
		rt.tasks.mutateAssignedTasks((tasks, markDirty) => {
			tasks.delete(taskId);
			markDirty();
		});
	};
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w1", codename: "阿岩", role: "worker", department: "修复部" }]);
		saveTeam(paths, team);
		const rt = new StewardRuntime({ cwd: dir, sessionId: "sess-g-unit", deliverToBoss: () => {} });
		let runs = 0;
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.runTask = async () => {
			runs += 1;
			return { status: "done", text: "返工完成" };
		};
		rt.start();

		// 1｜有效 journal：另一前台登记的同 id 未结返工（priorReportKey 等于当前失败报告 stat）⇒ 不重派。
		{
			const taskId = unique();
			const path = reportFile(paths, taskId);
			writeFailedReport(path, "rack rack-1 exited (code=null, signal=SIGKILL)");
			seedOrphan(rt, taskId, path);
			const priorKey = reportStatKey(path);
			updateTasks(paths, (tasks) => [
				...tasks,
				{ sessionId: "other-fg", taskId, target: "w1", text: "写点东西", sender: "boss", generation: 1, acceptedAt: Date.now(), reworkPrompt: "[talk from boss]\n请返工", priorReportKey: priorKey },
			]);
			assert(digest(path).status === "failed", `夹具失败报告应可读为 failed：${JSON.stringify(digest(path))}`);
			assert(readTasks(paths).some((t) => t.taskId === taskId), "有效 journal 必须在 readTasks 里可见（否则判据不可达）");
			const before = runs;
			const talk = await rt.reworkTask("boss", taskId, "请返工");
			assert(talk.ok, `reworkTask 应返回 ok：${JSON.stringify(talk)}`);
			// 排程是异步的：必须等本可能在途的返工跑完，才能断言「真的没重派」。
			await rt.settlePending(2000);
			assert(runs === before, `有未结 journal 的同 id 孤儿不得重派，runs ${before}→${runs}`);
			const kept = rt.assignedTasksOf("w1").find((rec) => rec.taskId === taskId);
			assert(kept?.state === "active", `不重派时账本必须原样停 active，实际 ${kept?.state}`);
			updateTasks(paths, (tasks) => tasks.filter((t) => t.taskId !== taskId));
			dropRecord(rt, taskId);
		}

		// 2｜无效 journal：priorReportKey 与当前 stat 不等（返工已写过新报告）⇒ readTasks 不可见 ⇒ 按无 journal 判孤儿，允许重派。
		{
			const taskId = unique();
			const path = reportFile(paths, taskId);
			writeFailedReport(path, "rack rack-1 exited");
			seedOrphan(rt, taskId, path);
			updateTasks(paths, (tasks) => [
				...tasks,
				{ sessionId: "other-fg", taskId, target: "w1", text: "写点东西", sender: "boss", generation: 1, acceptedAt: Date.now(), reworkPrompt: "[talk from boss]\n请返工", priorReportKey: "0:0:0" },
			]);
			assert(!readTasks(paths).some((t) => t.taskId === taskId), "已结算的旧 journal 不得再算有效快照");
			const before = runs;
			const talk = await rt.reworkTask("boss", taskId, "请返工");
			assert(talk.ok, `reworkTask 应返回 ok：${JSON.stringify(talk)}`);
			await rt.settlePending(5000);
			assert(runs > before, `无有效 journal 的失败孤儿必须允许重派，runs ${before}→${runs}`);
			const rec = rt.assignedTasksOf("w1").find((r) => r.taskId === taskId);
			assert(rec?.state === "pending_review", `重派完工后应回 pending_review，实际 ${rec?.state}`);
			updateTasks(paths, (tasks) => tasks.filter((t) => t.taskId !== taskId));
			dropRecord(rt, taskId);
		}

		// 3｜失败终局：真失败（rack 报错）必须把账本推进 pending_review 并落 failed 报告。
		{
			const started = Promise.withResolvers();
			rt.pool.runTask = async () => {
				runs += 1;
				started.resolve();
				return { status: "failed", text: "", error: "rack rack-1 exited" };
			};
			const task = await rt.createTask("w1", "写点东西");
			await started.promise;
			await rt.settlePending(5000);
			const rec = rt.assignedTasksOf("w1").find((r) => r.taskId === task.taskId);
			assert(rec?.state === "pending_review", `失败终局必须推进 pending_review，实际 ${rec?.state}`);
			assert(digest(rec.reportPath).status === "failed", `失败报告必须落盘 failed：${JSON.stringify(digest(rec.reportPath))}`);
			dropRecord(rt, task.taskId);
		}

		// 3｜歧义保护：真 active（带隔离 worktree）与失败孤儿同在时，无 taskId 的 talk 必须要求指名，不得直接切到孤儿。
		{
			const started = Promise.withResolvers();
			const settle = Promise.withResolvers();
			rt.pool.runTask = async () => {
				runs += 1;
				started.resolve();
				return settle.promise;
			};
			const live = await rt.createTask("w1", "在隔离目录里改造模块", undefined, undefined, { isolate: true });
			await started.promise;
			// 歧义判据靠 scope 里「有隔离 worktree 的任务」撑起来：没 worktree 的 active 会让 scopeWts 为空，同一 case 也能过（假绿）。
			const liveWorktree = rt.worktreeOf(live.taskId);
			assert(
				liveWorktree !== undefined && existsSync(liveWorktree.path),
				`真 active 必须真带隔离 worktree（否则 scopeWts 为空，歧义保护走不到）：${JSON.stringify(liveWorktree)}`,
			);
			assert(
				rt.assignedTasksOf("w1").find((rec) => rec.taskId === live.taskId)?.state === "active",
				`真 active 必须仍在账本里且是 active（歧义不能靠孤儿撑起），实际 ${JSON.stringify(rt.assignedTasksOf("w1").map((r) => [r.taskId, r.state]))}`,
			);
			const orphanId = unique();
			const orphanPath = reportFile(paths, orphanId);
			writeFailedReport(orphanPath, "rack rack-1 exited");
			seedOrphan(rt, orphanId, orphanPath);
			const doomed = rt.assignedTasksOf("w1").find((rec) => rec.taskId === orphanId);
			assert(doomed?.state === "active", `孤儿夹具应停在 active：${JSON.stringify(doomed)}`);
			const talked = await rt.sendTalk("boss", "w1", "顺便问一下现在到哪步了");
			assert(talked.ok, `纯 talk 不应误触发孤儿重排：${JSON.stringify(talked)}`);
			const keptOrphan = rt.assignedTasksOf("w1").find((rec) => rec.taskId === orphanId);
			assert(keptOrphan?.state === "active", `纯 talk 不得把孤儿悄悄改成别的状态：${JSON.stringify(keptOrphan)}`);
			assert(!rt.pending.has(orphanId), "纯 talk 不得把孤儿偷偷入队");
			settle.resolve({ status: "done", text: "隔离任务完工" });
			await rt.settlePending(5000);
		}

		// 4｜原 pending_review 打回（同轮未结束先 report(done)）：账本必须回 active、reportedDone=false。
		{
			const started = Promise.withResolvers();
			const settle = Promise.withResolvers();
			rt.pool.runTask = async () => {
				runs += 1;
				started.resolve();
				return settle.promise;
			};
			const task = await rt.createTask("w1", "独立验证交付");
			await started.promise;
			rt.delivery.deliverReport(
				rt.team.members.w1,
				{ kind: "report", generation: 1, reportKind: "done", escalate: false, taskId: task.taskId, text: "明确已经正式交付的正文" },
			);
			const before = rt.assignedTasksOf("w1").find((r) => r.taskId === task.taskId);
			assert(before?.state === "pending_review" && before.reportedDone === true, `report(done) 后应为待验收：${JSON.stringify(before)}`);
			assert(rt.pending.has(task.taskId), "原轮未结束时 pending 里应仍有它");
			const talk = await rt.reworkTask("boss", task.taskId, "请返工");
			assert(talk.ok, `reworkTask 应返回 ok：${JSON.stringify(talk)}`);
			const after = rt.assignedTasksOf("w1").find((r) => r.taskId === task.taskId);
			assert(after?.state === "active" && after.reportedDone === false, `打回后必须回 active 且清 reportedDone，实际 ${JSON.stringify(after)}`);
			settle.resolve({ status: "done", text: "返工后的交付" });
		}

		await rt.settlePending(5000);
		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("结算/H：正式 report(done) 后同回合失败，不得覆盖交付正文（报告文件也要保留）", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-h-delivery-"));
	try {
		buildSampleTeam(dir);
		const entered = Promise.withResolvers();
		const holdTurn = Promise.withResolvers();
		const rt = new StewardRuntime({ cwd: dir, sessionId: "sess-h", deliverToBoss: () => {} });
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.runTask = async () => {
			entered.resolve();
			await holdTurn.promise;
			return { status: "failed", error: "temporary rack failure" };
		};
		rt.start();
		const handler = rt.pool.eventHandlers[0];
		const DELIVERY = "结论：已修好，见 lib/hooks.ts:347";

		// ---- 正向：report(done) 后同一回合失败 ----
		const t1 = await rt.createTask("w1", "修主题切换闪烁");
		await entered.promise;
		handler("w1", {
			kind: "report",
			generation: 1,
			taskId: t1.taskId,
			reportKind: "done",
			escalate: false,
			text: DELIVERY,
		});
		await new Promise((resolve) => setImmediate(resolve));
		const beforeFail = rt.assignedTasks.get(t1.taskId);
		assert(beforeFail?.lastReportText === DELIVERY, `交付正文应已落账：${JSON.stringify(beforeFail?.lastReportText)}`);
		assert(beforeFail?.reportedDone === true, "应记下已正式交卷");

		holdTurn.resolve();
		await rt.settlePending(3000);
		const afterFail = rt.assignedTasks.get(t1.taskId);
		assert(afterFail?.lastReportText === DELIVERY, `同回合失败不得覆盖交付正文，实际 ${JSON.stringify(afterFail?.lastReportText)}`);
		assert(afterFail?.reportedDone === true, "失败回合不得清掉已交卷标记");
		assert(afterFail?.state === "pending_review", `失败后应停在 pending_review 等验收，实际 ${afterFail?.state}`);

		// 消费面 1：状态块里回显的 [LAST REPORT] 也必须是交付正文。
		const taskText = rt.getTaskText({ taskId: t1.taskId });
		assert(taskText.includes(DELIVERY) && taskText.includes("[LAST REPORT]"), `状态块 [LAST REPORT] 应含交付正文：\n${taskText}`);

		// 消费面 2：交接簿里出现的正文，报告文件里也必须出现（不得出现「只在 handover.json 留了正文」）。
		const handoverTexts = [];
		const handoverPath = join(dir, ".pi", "steward", "handover.json");
		if (existsSync(handoverPath)) {
			const walk = (value) => {
				if (Array.isArray(value)) return value.forEach(walk);
				if (!value || typeof value !== "object") return;
				if (typeof value.text === "string" && value.text.includes(DELIVERY)) handoverTexts.push(value.text);
				for (const child of Object.values(value)) walk(child);
			};
			walk(JSON.parse(readFileSync(handoverPath, "utf8")));
		}

		// 自动报告（settleTaskOutcome 落的那份）：正文在 `## Result`、诊断在既有 `## Warnings`、status 仍是 failed。
		const autoBody = readFileSync(t1.reportPath, "utf8");
		assert(autoBody.includes("- status: failed"), `自动报告应标出失败：\n${autoBody}`);
		assert(autoBody.includes(DELIVERY), `自动报告应保留正式交付正文：\n${autoBody}`);
		assert(!autoBody.includes("> 本轮失败"), `诊断不得内联进正文段：\n${autoBody}`);
		assert(autoBody.includes("## Warnings") && autoBody.includes("error: temporary rack failure"), `失败诊断应挪进 ## Warnings：\n${autoBody}`);
		assert(handoverTexts.every((text) => autoBody.includes(text)), `交接簿里的正文报告文件里也必须有：${JSON.stringify(handoverTexts)}`);

		// 最终文件（finish_task 落的那份）同样要保留正文。
		const fin = await rt.finishTask("boss", t1.taskId, { outcome: "done", summary: "验收通过" });
		assert(fin.ok, `验收结单应成功：${JSON.stringify(fin)}`);
		const finalBody = readFileSync(t1.reportPath, "utf8");
		assert(finalBody.includes(DELIVERY), `最终报告应保留交付正文：\n${finalBody}`);
		assert(!finalBody.includes("error: temporary rack failure"), `最终报告不得把正文换成裸 error：\n${finalBody}`);
		assert(!finalBody.includes("## Warnings"), `正常验收（status=done）不该凭空多出 Warnings 段：\n${finalBody}`);

		// ---- 反向 1：纯失败（没 report(done)）仍走旧格式 ----
		const entered2 = Promise.withResolvers();
		const holdTurn2 = Promise.withResolvers();
		rt.pool.runTask = async () => {
			entered2.resolve();
			await holdTurn2.promise;
			return { status: "failed", error: "rack rack-1 exited (code=7, signal=null)" };
		};
		const t2 = await rt.createTask("w2", "跑一次冒烟");
		await entered2.promise;
		holdTurn2.resolve();
		await rt.settlePending(3000);
		const plain = rt.assignedTasks.get(t2.taskId);
		assert(plain?.lastReportText === "失败：rack rack-1 exited (code=7, signal=null)", `纯失败应写失败文案，实际 ${JSON.stringify(plain?.lastReportText)}`);
		assert(plain?.reportedDone !== true, "纯失败不应被记成已交卷");
		const plainBody = readFileSync(t2.reportPath, "utf8");
		assert(plainBody.includes("## Result\n\nerror: rack rack-1 exited (code=7, signal=null)"), `纯失败报告应保持旧 error 格式：\n${plainBody}`);
		assert(!plainBody.includes("## Warnings"), `纯失败报告不得新增 Warnings 段：\n${plainBody}`);

		// 不得回归的反例：纯失败工单被 finish_task(done) 收口后，报告仍走 `failed ? … : reply` 的旧形态，
		// `- status` 变 done、`## Result` 是成员正文（这里就是失败文案），不得凭空带出 `## Warnings`。
		const plainFin = await rt.finishTask("boss", t2.taskId, { outcome: "done", summary: "验收：这轮确实没产出" });
		assert(plainFin.ok, `纯失败工单也应能验收结单：${JSON.stringify(plainFin)}`);
		const plainFinalBody = readFileSync(t2.reportPath, "utf8");
		assert(plainFinalBody.includes("- status: done"), `结单后应标 done：\n${plainFinalBody}`);
		assert(plainFinalBody.includes("失败：rack rack-1 exited (code=7, signal=null)"), `结单报告应保留失败文案：\n${plainFinalBody}`);
		assert(!plainFinalBody.includes("## Warnings"), `没交过正式正文的工单结单时不得新增 Warnings：\n${plainFinalBody}`);

		// ---- 取消路径守门：不许把取消总结从原 `## Result` 路径挪走 ----
		const entered4 = Promise.withResolvers();
		const holdTurn4 = Promise.withResolvers();
		rt.pool.runTask = async (_name, _text, _timeout, signal) => {
			entered4.resolve();
			await Promise.race([
				holdTurn4.promise,
				new Promise((resolve) => {
					if (signal?.aborted) return resolve();
					signal?.addEventListener("abort", resolve, { once: true });
				}),
			]);
			return { status: "failed", error: "temporary rack failure" };
		};
		const t4 = await rt.createTask("w1", "改默认并发数");
		await entered4.promise;
		handler("w1", { kind: "report", generation: 1, taskId: t4.taskId, reportKind: "done", escalate: false, text: "取消前交付" });
		await new Promise((resolve) => setImmediate(resolve));
		const cancel = await rt.finishTask("boss", t4.taskId, { outcome: "cancelled" });
		assert(cancel.ok, `取消应成功：${JSON.stringify(cancel)}`);
		holdTurn4.resolve();
		await rt.settlePending(3000);
		const cancelBody = readFileSync(t4.reportPath, "utf8");
		// 取消口径已翻转（boss 08:09）：已确证正式交付的工单被取消，`## Result` 必须保留交付正文，
		// 诊断（`error: cancelled`）挪进既有 `## Warnings` 段 —— 取消不能把成员交的东西一起抹掉。
		const cancelResult = cancelBody.split("\n## Result\n\n")[1]?.split("\n\n##")[0]?.trim() ?? "";
		assert(cancelResult === "取消前交付", `取消报告的 ## Result 必须是正式交付正文：\n${cancelBody}`);
		assert(!cancelResult.includes("[验收结单"), `取消报告不得带验收结单尾注：\n${cancelBody}`);
		assert(cancelBody.includes("- status: failed"), `取消必须保留 failed 状态：\n${cancelBody}`);
		assert(cancelBody.includes("## Warnings\n\nerror: cancelled"), `取消原因必须在 ## Warnings 里可见：\n${cancelBody}`);

		// ---- 反向 2：report(done) 两次，以最后一次为准（F8 不回归）----
		const entered3 = Promise.withResolvers();
		const holdTurn3 = Promise.withResolvers();
		rt.pool.runTask = async () => {
			entered3.resolve();
			await holdTurn3.promise;
			return { status: "failed", error: "boom" };
		};
		const t3 = await rt.createTask("w1", "改配置默认值");
		await entered3.promise;
		handler("w1", { kind: "report", generation: 1, taskId: t3.taskId, reportKind: "done", escalate: false, text: "第一版交付" });
		await new Promise((resolve) => setImmediate(resolve));
		handler("w1", { kind: "report", generation: 1, taskId: t3.taskId, reportKind: "done", escalate: false, text: "第二版交付（覆盖第一版）" });
		await new Promise((resolve) => setImmediate(resolve));
		const rec3 = rt.assignedTasks.get(t3.taskId);
		assert(rec3?.lastReportText === "第二版交付（覆盖第一版）", `重复交卷应以最后一次为准，实际 ${JSON.stringify(rec3?.lastReportText)}`);
		holdTurn3.resolve();
		await rt.settlePending(3000);
		const after3 = rt.assignedTasks.get(t3.taskId);
		assert(after3?.lastReportText === "第二版交付（覆盖第一版）", `重复交卷后再失败仍应保留最后交付正文，实际 ${JSON.stringify(after3?.lastReportText)}`);
		const body3 = readFileSync(t3.reportPath, "utf8");
		assert(body3.includes("第二版交付（覆盖第一版）") && !body3.includes("第一版交付"), `报告只应保留最后交付正文：\n${body3}`);
		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});



await check("task-model/p1-abort-settle：report(done) 已交卷 → 回合被 abort → 恢复后只补报告、不整轮重跑（七节回归；/var/tmp 临时目录避开 /tmp inode 紧张）", async () => {
	const writableTmpRoot = () => {
		try {
			accessSync("/var/tmp", constants.W_OK);
			return "/var/tmp";
		} catch {
			return tmpdir();
		}
	};
	let dir = mkdtempSync(join(writableTmpRoot(), "steward-p1-settle-"));
	const pathsNow = () => stewardPaths(dir);
	const rawRows = () => {
		try {
			const data = JSON.parse(readFileSync(pathsNow().tasks, "utf8"));
			const tasks = data.tasks ?? [];
			return data.version === 2 ? tasks.filter((row) => Boolean(row.run?.sessionId)) : tasks;
		} catch {
			return [];
		}
	};
	const metricLines = (paths) => {
		try {
			return readFileSync(paths.metrics, "utf8").split("\n").filter((line) => line.trim().length > 0).length;
		} catch {
			return 0;
		}
	};
	const resultSection = (body) => {
		const start = body.indexOf("## Result");
		if (start < 0) return "";
		const rest = body.slice(start + "## Result".length);
		const next = rest.search(/\n## /);
		return (next < 0 ? rest : rest.slice(0, next)).trim();
	};
	const reportText = (task) => (existsSync(task.reportPath) && statSync(task.reportPath).isFile() ? readFileSync(task.reportPath, "utf8") : "");
	/**
	 * 等报告落盘：`runTask` 返回之前 `exit` 就已经 resolve，而 `settleDeliveredReport` 是回合收尾里
	 * 那个同步写盘函数 —— 只等 `exited()` 就断言会看运气（实测 3 跑 1 绿 2 红）。这里轮询文件，
	 * 不红判据不变：真写不出来照样超时后断言失败。
	 */
	const waitReport = async (task, timeoutMs = 2_000) => {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			if (existsSync(task.reportPath) && statSync(task.reportPath).isFile()) return true;
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		return existsSync(task.reportPath) && statSync(task.reportPath).isFile();
	};
	/** 等真实状态（不是「让出 N 次宏任务」）：超时即断言失败，判据不放宽。 */
	const waitFor = async (predicate, what, timeoutMs = 3_000) => {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			if (predicate()) return true;
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		assert(false, `等待超时（${timeoutMs}ms）：${what}`);
	};
	const DELIVERY = "结论：防抖改好了，见 lib/hooks.ts:347";
	/**
	 * 回合桩：`onRound` 决定这一轮怎么结束 —— 返回 `true` 表示「先交卷、再等自己这条工单被 abort」
	 * （正确的探测窗口，boss 的 gate 口径），返回 `false` 表示这一轮正常跑完。
	 * 粗时序（先 abort 后交卷）走的是 `settleTaskOutcome` 的正常结算，`pausedTasks:0` 假绿，所以必须 gate。
	 */
	const makeRuns = (onRound) => {
		const exits = [];
		const entered = [];
		let runs = 0;
		const runTask = async (_name, _text, _timeout, signal) => {
			runs += 1;
			const exit = Promise.withResolvers();
			const enter = Promise.withResolvers();
			exits.push(exit);
			entered.push(enter);
			const waitAbort = onRound ? Boolean(await onRound(runs, signal)) : true;
			enter.resolve(runs);
			if (waitAbort) {
				await new Promise((resolve) => {
					if (signal?.aborted) return resolve("aborted");
					signal?.addEventListener("abort", () => resolve("aborted"), { once: true });
				});
			}
			await new Promise((resolve) => setImmediate(resolve));
			exit.resolve(runs);
			return waitAbort ? { status: "failed", error: "cancelled" } : { status: "done", text: "正常跑完" };
		};
		return {
			runTask,
			runs: () => runs,
			enter: (round) =>
				entered.length >= round ? Promise.resolve() : entered[round - 1]?.promise ?? new Promise(() => {}),
			// 有界等待：变异体让工单提前结算时会永远等不到下一轮，5s 后给出可读的失败而不是挂住整条单测。
			waitEnter: async (round) => {
				const timeoutAt = Date.now() + 5_000;
				while (entered.length < round) {
					assert(Date.now() < timeoutAt, `回合 ${round} 在 5s 内没有开跑（runs=${runs}）`);
					await new Promise((resolve) => setTimeout(resolve, 10));
				}
			},
			exited: (round) => exits[round - 1].promise,
		};
	};
	const mkRuntime = (sessionId) => {
		const rt = new StewardRuntime({ cwd: dir, ...(sessionId ? { sessionId } : {}), deliverToBoss: () => {} });
		rt.inserts = [];
		rt.pool.insert = async (name, text) => {
			rt.inserts.push({ name, text });
			return "";
		};
		rt.pool.say = async () => {};
		rt.start();
		return rt;
	};
	/**
	 * 交卷：工单 id 从账本里现查，不依赖外部 `task` 变量 —— `createTask` 一返回首轮可能就已经开跑，
	 * 抓在轮次闭包里的 `task` 这时还是 `undefined`，交卷会被当成「不存在的工单」静默丢掉。
	 */
	const deliverDone = async (rt, text) => {
		// 同一 `dir` 的账本跨段累积：先认「此刻在跑的这条」，再退到最新一条，否则会交卷到前一段留下的工单上。
		// 注意 `pending` 的值是 `QueuedTask`（没有 `taskId` 字段），id 在 map 的键上。
		const liveId = [...rt.pending.entries()].find(([, task]) => task.target === "w1")?.[0];
		const recs = [...rt.assignedTasks.values()].filter((item) => item.target === "w1");
		const taskId = liveId ?? recs.sort((a, b) => b.createdAt - a.createdAt)[0]?.taskId;
		assert(taskId, "交卷前账本里必须有 w1 的工单");
		rt.pool.eventHandlers[0]("w1", { kind: "report", generation: 1, escalate: false, taskId, reportKind: "done", text });
		await new Promise((resolve) => setImmediate(resolve));
	};
	/**
	 * 每节换一个干净目录：账本、`tasks.json`、journal 行都是跨节共享的，
	 * 上一节留下的未结单/暂停行会让下一节的 `createTask` 直接被闸门拒掉（实测 run1 红在这里）。
	 */
	const freshDir = () => {
		dir = mkdtempSync(join(writableTmpRoot(), "steward-p1-settle-"));
		buildSampleTeam(dir);
	};
	const startedRuntimes = [];
	try {

		// ---- ① 主线：report(done) → pause abort → 只补报告、不重跑 ----
		{
			freshDir();
			const rt = mkRuntime("sess-p1");
			startedRuntimes.push(rt);
			let task;
			const run = makeRuns(async () => {
				await deliverDone(rt, DELIVERY);
				return true;
			});
			rt.pool.runTask = run.runTask;
			task = await rt.createTask("w1", "改 hooks 的防抖");
			await run.waitEnter(1);
			assert(rt.assignedTasks.get(task.taskId)?.reportedDone === true, "report(done) 后账本应记已交卷");
			const paused = await rt.pauseWork("P1 暂停");
			await run.exited(1);
			await waitReport(task);
			console.log(`[1 交卷+暂停] pausedTasks=${paused.pausedTasks} report=${existsSync(task.reportPath)}`);
			const result = resultSection(reportText(task));
			console.log(`[1 abort 收尾后] report=${existsSync(task.reportPath)} result=${JSON.stringify(result)} runs=${run.runs()}`);
			assert(run.runs() === 1, `已交卷 + abort 不得整轮重跑，实际 runTask ${run.runs()} 次`);
			assert(result.includes("结论：防抖改好了"), `## Result 必须是交付正文，实际 ${JSON.stringify(result)}`);
			assert(!result.includes("这一轮没有任何正文输出"), `不得把交付正文丢成空正文：${JSON.stringify(result)}`);
			assert(!result.includes("cancelled"), `abort 的运行状态不得写进 ## Result：${JSON.stringify(result)}`);
			assert(rt.assignedTasks.get(task.taskId)?.state === "pending_review", `账本应停在待验收：${JSON.stringify(rt.assignedTasks.get(task.taskId))}`);
			// 本版不再按 taskId 摘暂停快照：保留记录、靠既有 settled 谓词过滤任务，成员暂停身份不丢。
			// 方向反转：补写之后这条必须**原样留着**（taskId + 当时代次都对得上）。
			assert(
				rt.pausedTasks.some((entry) => entry.taskId === task.taskId && (entry.generation ?? 1) === 1),
				`补写报告后暂停记录必须原样保留（不许按 taskId 摘快照）：${JSON.stringify(rt.pausedTasks)}`,
			);
			assert(rawRows().filter((row) => row.taskId === task.taskId).length === 0, `本次执行完的 journal 行应删掉，实际 ${JSON.stringify(rawRows().map((r) => r.taskId))}`);
			assert(rt.tracker.get("w1")?.note === "已暂停（等待 resume 恢复）", `暂停 note 不得被覆盖：${JSON.stringify(rt.tracker.get("w1"))}`);
			const receipts = rt.inserts.filter((item) => item.text.includes("[reply from") && item.text.includes(task.taskId));
			assert(receipts.length === 0, `已发过的回执不得再发第二遍：${JSON.stringify(receipts)}`);
			rt.stop();
		}

		// ---- ② 报告保存失败：不删行、不剔快照，修好后恢复路径重跑并补写 ----
		{
			freshDir();
			const rt = mkRuntime("sess-p1b");
			startedRuntimes.push(rt);
			let task;
			const run = makeRuns(async () => {
				await deliverDone(rt, "结论：默认值改好了");
				return true;
			});
			rt.pool.runTask = run.runTask;
			task = await rt.createTask("w1", "改 config 的默认值");
			await run.waitEnter(1);
			// 报告路径上先放同名目录：rename 到已存在目录必 EISDIR。必须在 abort 之前放，晚一步就写成功了。
			mkdirSync(join(pathsNow().reports, `${task.taskId}.md`), { recursive: true });
			await rt.pauseWork("P1 暂停-写失败");
			await run.exited(1);
			const failed = rt.assignedTasks.get(task.taskId);
			console.log(`[2 写失败后] state=${failed?.state} rd=${failed?.reportedDone} journal=${rawRows().filter((r) => r.taskId === task.taskId).length} pausedTasks=${rt.pausedTasks.length}`);
			assert(failed?.reportedDone === true, `写失败后已交卷记录不得被抹掉：${JSON.stringify(failed)}`);
			assert(!existsSync(task.reportPath) || !statSync(task.reportPath).isFile(), `写失败不得留下半份报告：${task.reportPath}`);
			assert(rawRows().filter((row) => row.taskId === task.taskId).length === 1, `写失败后 journal 行不得被删：${JSON.stringify(rawRows().map((r) => r.taskId))}`);
			assert(rt.pausedTasks.some((item) => item.taskId === task.taskId), "写失败后暂停快照不得被剔（否则摘要虚报已恢复、且无处再跑）");
			// 修好写盘之后，恢复路径必须还能再跑一次并补写报告（失败不是静默吞工）。
			rmSync(join(pathsNow().reports, `${task.taskId}.md`), { recursive: true, force: true });
			console.log(`[2 故障排除后] path_exists=${existsSync(join(pathsNow().reports, `${task.taskId}.md`))}`);
			const retry = makeRuns(async () => {
				await deliverDone(rt, "结论：重跑后补写的默认值");
				return false; // 故障已排除，重跑这一轮正常跑完并结算（它必须能把报告写出去）
			});
			rt.pool.runTask = retry.runTask;
			const resumed = await rt.resumeWork();
			assert(resumed.resumedTasks === 1, `写失败后恢复必须把这 1 条重新跑起来，实际 ${JSON.stringify(resumed)}`);
			await retry.waitEnter(1);
			// 同一轮先被取消一次：`executeTaskBody` 的入口守卫就此退出，`armed` 作废 ——
			// 再恢复一次才会真正重跑一轮（攻击面：恢复路径不能把「已作废的回合」当成已结算）。
			await retry.exited(1);
			// 回合返回之后 `settleTaskOutcome` 才同步写盘：等到文件真的出现（并在 pending 清空后）再断言。
			await waitReport(task);
			for (let i = 0; i < 20 && rt.pending.size > 0; i += 1) await rt.settlePending(200);
			await rt.settlePending(3000);
			console.log(`[2 补写] report=${existsSync(task.reportPath)} result=${JSON.stringify(resultSection(reportText(task)))}`);
			assert(existsSync(task.reportPath), `重跑后必须补写报告：${task.reportPath}`);
			assert(resultSection(reportText(task)).includes("重跑后补写的默认值"), "补写的报告应是重跑那一轮的交卷正文");
			rt.stop();
		}

		// ---- ③ 同 ID 真返工：打回后 abort，不得替新一轮写报告、不得推成待验收 ----
		{
			freshDir();
			const rt = mkRuntime("sess-p1c");
			startedRuntimes.push(rt);
			const run = makeRuns(async (round) => {
				if (round > 1) return true; // 返工回合：不交卷，等 abort
				await deliverDone(rt, "结论：第一版交付");
				return false;
			});
			rt.pool.runTask = run.runTask;
			const task = await rt.createTask("w1", "写迁移脚本");
			await run.waitEnter(1);
			await run.exited(1);
			// 回合返回之后 `settleTaskOutcome` 还有异步尾巴（写报告、再推终态）：等它整体落定再打回，
			// 否则打回写入的 `active` 会被那一轮的尾巴按 `pending_review` 覆盖回去。
			await rt.settlePending(3000);
			assert(rt.assignedTasks.get(task.taskId)?.state === "pending_review", "首轮正常结算应进待验收");
			const talk = await rt.reworkTask("boss", task.taskId, "报告不完整");
			assert(talk.ok, `打回应成功：${JSON.stringify(talk)}`);
			const reworked = rt.assignedTasks.get(task.taskId);
			assert(reworked?.state === "active" && reworked.reportedDone === false, `打回后账本必须回 active 且清 reportedDone：${JSON.stringify(reworked)}`);
			await run.waitEnter(2);
			await rt.pauseWork("P1 暂停-返工");
			await run.exited(2);
			console.log(`[3 返工 abort 后] state=${rt.assignedTasks.get(task.taskId)?.state} rd=${rt.assignedTasks.get(task.taskId)?.reportedDone} runs=${run.runs()}`);
			assert(rt.assignedTasks.get(task.taskId)?.state === "active", `同 ID 真返工不得被推成待验收：${JSON.stringify(rt.assignedTasks.get(task.taskId))}`);
			const reworkRetry = makeRuns(async () => false);
			rt.pool.runTask = reworkRetry.runTask;
			const resumedRework = await rt.resumeWork();
			// 未交卷的返工被当成「已结算」写掉报告，恢复路径就再也排不上它 —— 这一条先把「排上了」钉住。
			assert(resumedRework.resumedTasks >= 1, `同 ID 真返工必须被重新排上（未交卷不得被当成已结算），实际 ${JSON.stringify(resumedRework)}`);
			await reworkRetry.waitEnter(1);
			await reworkRetry.exited(1);
			console.log(`[3 恢复后重跑] runs=${run.runs() + reworkRetry.runs()}`);
			assert(run.runs() + reworkRetry.runs() >= 3, `同 ID 真返工必须再重跑一轮，实际 runTask ${run.runs() + reworkRetry.runs()} 次`);
			rt.stop();
		}

		// ---- ④ 无 sessionId：报告照写，差异只在 tasks.json 有没有那一行 ----
		{
			freshDir();
			const rt = mkRuntime(undefined);
			startedRuntimes.push(rt);
			let task;
			const run = makeRuns(async () => {
				await deliverDone(rt, "结论：无会话也交付了");
				return true;
			});
			rt.pool.runTask = run.runTask;
			task = await rt.createTask("w1", "改临时脚本");
			await run.waitEnter(1);
			await rt.pauseWork("P1 暂停-无会话");
			await run.exited(1);
			console.log(`[4 无会话] report=${existsSync(task.reportPath)} tasksJson=${existsSync(pathsNow().tasks)} runs=${run.runs()}`);
			assert(existsSync(task.reportPath), `无 sessionId 也必须把报告写出来：${task.reportPath}`);
			assert(resultSection(reportText(task)).includes("无会话也交付了"), "无会话报告也要有交付正文");
			// 无会话时 `updateTasks` 分支整段跳过：该文件里不得出现这条工单的行（前面的用例可能已建过它）。
			assert(!rawRows().some((row) => row.taskId === task.taskId), `无 sessionId 时 tasks.json 不得写这条行：${JSON.stringify(rawRows().map((r) => r.taskId))}`);
			assert(run.runs() === 1, `无会话下已交卷 + abort 同样不得重跑，实际 ${run.runs()} 次`);
			rt.stop();
		}

		// ---- ⑤ 普通取消：同样只补落盘、不重跑 ----
		{
			freshDir();
			const rt = mkRuntime("sess-p1e");
			startedRuntimes.push(rt);
			let task;
			const run = makeRuns(async () => {
				await deliverDone(rt, "结论：取消前已交付");
				return true;
			});
			rt.pool.runTask = run.runTask;
			task = await rt.createTask("w1", "改 lint 规则");
			await run.waitEnter(1);
			rmSync(join(pathsNow().reports, `${task.taskId}.md`), { force: true });
			const cancelled = await rt.finishTask("boss", task.taskId, { outcome: "cancelled", summary: "派活人取消（已交卷）" });
			assert(cancelled.ok, `取消应成功：${JSON.stringify(cancelled)}`);
			await run.exited(1);
			console.log(`[5 取消后] state=${rt.assignedTasks.get(task.taskId)?.state} rd=${rt.assignedTasks.get(task.taskId)?.reportedDone} journal=${rawRows().filter((r) => r.taskId === task.taskId).length} pausedTasks=${rt.pausedTasks.length}`);
			assert(run.runs() === 1, `取消后不得再重跑一轮，实际 ${run.runs()} 次`);
			rt.stop();
		}

		// ---- ⑥ 未交卷 + abort：不得进新分支（负对照，照常留给恢复重跑） ----
		{
			freshDir();
			const rt = mkRuntime("sess-p1f");
			startedRuntimes.push(rt);
			const run = makeRuns(async () => true);
			rt.pool.runTask = run.runTask;
			const task = await rt.createTask("w1", "改 merge 策略");
			await run.waitEnter(1);
			// 直接对「未交卷」的工单走一遍补写入口：它必须原样返回 —— 不写报告、不动账本。
			// 这是 `rec.reportedDone !== true` 判据的独立红点（abort 路径上未交卷的记录也走同一个入口）。
			const livePending = rt.pending.get(task.taskId);
			assert(livePending, "未交卷的工单此刻应在 pending 里");
			rt.tasks.settleDeliveredReport({ taskId: task.taskId, pending: livePending, reportPath: task.reportPath, startedAt: livePending.started?.at ?? Date.now(), cleanupWarning: undefined });
			assert(!existsSync(task.reportPath), `未交卷的工单不得补写报告：${task.reportPath}`);
			assert(rt.assignedTasks.get(task.taskId)?.state === "active" && !rt.assignedTasks.get(task.taskId)?.reportedDone, `未交卷的工单账本必须原样：${JSON.stringify(rt.assignedTasks.get(task.taskId))}`);
			assert(rt.pending.has(task.taskId), "未交卷的工单不得被摘出 pending");
			await rt.pauseWork("P1 暂停-未交卷");
			await run.exited(1);
			const body = reportText(task);
			console.log(`[6 未交卷 abort] report=${existsSync(task.reportPath)} 含交付=${body.includes("结论：")} runs=${run.runs()}`);
			assert(!body.includes("结论："), "未交卷的工单不得凭空出现交付正文");
			assert(!existsSync(task.reportPath), `未交卷的工单不得补写报告：${task.reportPath}`);
			const plain = makeRuns(async () => false);
			rt.pool.runTask = plain.runTask;
			await rt.resumeWork();
			await plain.waitEnter(1);
			await plain.exited(1);
			assert(run.runs() + plain.runs() >= 2, `未交卷的工单必须重跑，实际 ${run.runs() + plain.runs()} 次`);
			rt.stop();
		}

		// ---- ⑦ reload / 关机窗口：已知边界（不补写报告、账本保留、重开后靠既有 resume 重做一轮） ----
		{
			const closingDir = mkdtempSync(join(writableTmpRoot(), "steward-p1-reload-"));
			const cp = stewardPaths(closingDir);
			ensureDirs(cp);
			const team = loadTeam(cp);
			hireMembers(team, cp, [
				{ name: "m_fix", codename: "老周", role: "manager", department: "修复部" },
				{ name: "w1", codename: "阿岩", role: "worker", department: "修复部" },
			]);
			saveTeam(cp, team);
			const rtA = new StewardRuntime({ cwd: closingDir, sessionId: "sess-p1k", deliverToBoss: () => {} });
			startedRuntimes.push(rtA);
			rtA.pool.insert = async () => "";
			rtA.pool.say = async () => {};
			let task;
			const runA = makeRuns(async () => {
				await deliverDone(rtA, DELIVERY);
				return true;
			});
			rtA.pool.runTask = runA.runTask;
			rtA.start();
			task = await rtA.createTask("w1", "改 hooks 防抖（关机窗口）");
			await runA.waitEnter(1);
			await rtA.stopAndWait();
			const cpRows = () => {
				try {
					const data = JSON.parse(readFileSync(stewardPaths(closingDir).tasks, "utf8"));
					const tasks = data.tasks ?? [];
					return data.version === 2 ? tasks.filter((row) => Boolean(row.run?.sessionId)) : tasks;
				} catch {
					return [];
				}
			};
			const cpReport = () =>
				existsSync(task.reportPath) && statSync(task.reportPath).isFile() ? readFileSync(task.reportPath, "utf8") : "";
			console.log(`[7 关机窗口] report=${cpReport().length > 0} journal=${JSON.stringify(cpRows().map((r) => r.taskId))} runs=${runA.runs()}`);
			assert(cpReport() === "", "关机窗口（closing）报告不补写：这是本单显式保留的已知边界");
			assert(cpRows().filter((row) => row.taskId === task.taskId).length === 1, `关机窗口必须保留 journal 行（重开后靠它恢复）：${JSON.stringify(cpRows())}`);
			// 重开：同 cwd + 同 sessionId，靠既有 resume 重做一轮 —— 「重跑必须发生」，不是 reload 已修。
			const rtB = new StewardRuntime({ cwd: closingDir, sessionId: "sess-p1k", deliverToBoss: () => {} });
			startedRuntimes.push(rtB);
			rtB.pool.insert = async () => "";
			rtB.pool.say = async () => {};
			let runsB = 0;
			rtB.pool.runTask = async () => {
				runsB += 1;
				await deliverDone(rtB, "结论：重开后第二轮交付");
				return { status: "done", text: "结论：重开后第二轮交付" };
			};
			rtB.start();
			const resumed = await rtB.resumeWork();
			await rtB.settlePending(3000);
			const bodyB = cpReport();
			const metrics = metricLines(stewardPaths(closingDir));
			console.log(`[7 重开] resumed=${JSON.stringify(resumed)} runsB=${runsB} report=${bodyB.length > 0} metrics=${metrics} result=${JSON.stringify(resultSection(bodyB))}`);
			assert(resumed.resumedTasks >= 1, `重开后必须把这条重做一轮（已知边界，不是修好）：${JSON.stringify(resumed)}`);
			assert(runsB >= 1, `重跑必须发生，实际 ${runsB} 次`);
			assert(resultSection(bodyB).includes("结论："), `报告被覆盖一次后内容仍必须是交付正文：${JSON.stringify(resultSection(bodyB))}`);
			// 关机那一轮整个 `settleTaskOutcome` 都没跑（`closing` 早退），不写报告也不写 metrics；
			// 所以重开后只有 1 条 metrics —— 这是「账本保留、重开重做一轮」这条边界的真实读数。
			assert(metrics === 1, `关机窗口的回合不写 metrics，重开那一轮写 1 条，实际 ${metrics}`);
			rmSync(closingDir, { recursive: true, force: true });
		}
		// ---- ⑧ 负对照：单次暂停（不叠加第二次暂停）→ 补写照常发生、暂停记录原样保留 ----
		{
			freshDir();
			const rt = mkRuntime("sess-p1n");
			startedRuntimes.push(rt);
			const run = makeRuns(async () => {
				await deliverDone(rt, "结论：单次暂停也是正规交付");
				return true;
			});
			rt.pool.runTask = run.runTask;
			const task = await rt.createTask("w1", "改 hooks 防抖（单次暂停）");
			await run.waitEnter(1);
			const live = rt.pending.get(task.taskId);
			assert(live, "暂停前这条工单应在 pending 里");
			const paused = await rt.pauseWork("P1 暂停-单次");
			assert(paused.pausedTasks === 1, `暂停必须保住这一条：${JSON.stringify(paused)}`);
			await run.exited(1);
			await waitReport(task);
			const resumed = await rt.resumeWork();
			console.log(`[8 单次暂停] resumed=${JSON.stringify(resumed)} pausedTasks=${rt.pausedTasks.length} hasPausedTask=${rt.hasPausedTask("w1")}`);
			// 本版不按 taskId 摘记录：`resume` 靠既有 settled 谓词过滤任务，成员暂停身份不丢。
			assert(rt.hasPausedTask("w1") === false, "报告已落盘后 hasPausedTask 必须转 false（既有落盘过滤起作用）");
			assert(run.runs() === 1, `单次暂停的 A 不得再重跑，实际 ${run.runs()} 次`);
			assert(rt.assignedTasks.get(task.taskId)?.state === "pending_review", `补写后应是待验收：${JSON.stringify(rt.assignedTasks.get(task.taskId))}`);
			rt.stop();
		}

		// ---- ⑨ 重复暂停：pause1(A 已交卷) → resume1 → pause2(B) → A 晚返 → resume2 ----
		// 之前那个 bug 的形态是「A 的晚到补写把 B 的快照按 taskId 摘掉」。本版不摘记录，所以这里应当自然绿；
		// 它守的是「暂停记录不得按 taskId 被别人连带清掉」这条回归，将来谁再引入按 taskId 摘除就会在这里红。
		// 真链路里 `pauseWork` 会等正在跑的回合收尾（`waitRunning`），没法在它返回前把尾巴挂住；
		// 所以「A 晚返」按入口直调复现 —— 把旧回合的那次补写调用放到 pause2 之后执行，等价且确定。
		{
			freshDir();
			const rt = mkRuntime("sess-p1q");
			startedRuntimes.push(rt);
			const run = makeRuns(async () => {
				await deliverDone(rt, DELIVERY);
				return true;
			});
			rt.pool.runTask = run.runTask;
			const taskA = await rt.createTask("w1", "改 hooks 防抖（重复暂停）");
			await run.waitEnter(1);
			const aPending = rt.pending.get(taskA.taskId);
			assert(aPending, "暂停前 A 应在 pending 里");
			const pause1 = await rt.pauseWork("P1 暂停一");
			assert(pause1.pausedTasks === 1, `第一次暂停必须保住 A：${JSON.stringify(pause1)}`);
			await run.exited(1);
			await waitReport(taskA);
			const resume1 = await rt.resumeWork();
			// B 换一个成员：同 target 的回合严格串行，A 的存在会挡住 B 开跑。
			const bRun = makeRuns(async () => true);
			rt.pool.runTask = bRun.runTask;
			void rt.createTask("w2", "改 lint 规则（重复暂停）");
			await waitFor(() => [...rt.pending.values()].some((item) => item.target === "w2"), "⑨ B 必须排进 pending");
			const taskBId = [...rt.pending.entries()].find(([, item]) => item.target === "w2")[0];
			const pause2 = await rt.pauseWork("P1 暂停二");
			const keptB = rt.pausedTasks.filter((item) => item.taskId === taskBId);
			console.log(`[9 pause2] paused=${JSON.stringify(pause2.pausedTasks)} pausedTasks=${JSON.stringify(rt.pausedTasks.map((item) => [item.taskId, item.target]))} B=${keptB.length}`);
			assert(keptB.length === 1, `第二次暂停必须保住 B 的快照：${JSON.stringify(rt.pausedTasks.map((item) => item.taskId))}`);
			// A 晚返：这次补写发生在「B 的暂停快照正在生效」的时刻。
			rt.tasks.settleDeliveredReport({
				taskId: taskA.taskId,
				pending: aPending,
				reportPath: taskA.reportPath,
				startedAt: aPending.started?.at ?? Date.now(),
				cleanupWarning: undefined,
			});
			const keptBAfter = rt.pausedTasks.filter((item) => item.taskId === taskBId);
			console.log(`[9 A 晚返后] pausedTasks=${JSON.stringify(rt.pausedTasks.map((item) => item.taskId))} B=${keptBAfter.length} aRuns=${run.runs()}`);
			assert(keptBAfter.length === 1, `A 的晚到补写不得摘掉 B 的暂停记录：${JSON.stringify(rt.pausedTasks.map((item) => item.taskId))}`);
			assert(keptBAfter[0]?.startedAt === keptB[0]?.startedAt, "B 的暂停记录必须原样（同一 startedAt）");
			// A 的条目在 pause1 收尾时已被 resume1 正常消费，pause2 的合并只取当轮快照与 carried 来源，
			// 所以这里不该再要求它出现在 pausedTasks 里（要求了就等于要求快照被「永久保留」）。
			assert(run.runs() === 1, `已交卷的 A 不得被重跑，实际 ${run.runs()} 次`);
			const resume2 = await rt.resumeWork();
			console.log(`[9 resume1] ${JSON.stringify(resume1)}\n[9 resume2] ${JSON.stringify(resume2)} aRunsAfter=${run.runs()}`);
			// A 已交卷且报告落盘 ⇒ `isTaskReportSettled` 把它过滤掉，绝不会再补一轮 A。
			assert(run.runs() === 1, `恢复不得让已交卷的 A 重跑，实际 ${run.runs()} 次`);
			rt.stop();
		}

		// ---- ⑩ 同 ID 已重新进入 pending ⇒ 入口守卫为假（旧回合的尾巴不得再补写） ----
		// 真链路里这一态不可达（`taskQueues` 同 target 串行）；这里守的是入口表达式的前提：
		// `pending.get(taskId)` 只要不是「本次那条」，补写分支就进不去。
		{
			freshDir();
			const rt = mkRuntime();
			startedRuntimes.push(rt);
			let runs = 0;
			rt.pool.runTask = async (_n, _t, _to, signal) => {
				runs += 1;
				await deliverDone(rt, DELIVERY);
				await new Promise((resolve) => {
					if (signal?.aborted) return resolve("aborted");
					signal?.addEventListener("abort", () => resolve("aborted"), { once: true });
				});
				return { status: "failed", error: "cancelled" };
			};
			const task = await rt.createTask("w1", "改 merge 策略（重入 pending）");
			await waitFor(() => runs >= 1, "⑩ 首轮必须开跑");
			const oldPending = rt.pending.get(task.taskId);
			assert(oldPending, "暂停前这条工单应在 pending 里");
			await rt.pauseWork("P1 暂停-重入");
			await waitReport(task);
			rmSync(task.reportPath, { force: true });
			rt.pool.runTask = async (_n, _t, _to, signal) => {
				runs += 1;
				await new Promise((resolve) => {
					if (signal?.aborted) return resolve("aborted");
					signal?.addEventListener("abort", () => resolve("aborted"), { once: true });
				});
				return { status: "failed", error: "cancelled" };
			};
			const resume = await rt.resumeWork();
			await waitFor(() => rt.pending.has(task.taskId), "⑩ 恢复必须把这条重新排上 pending");
			const newPending = rt.pending.get(task.taskId);
			const current = rt.pending.get(task.taskId);
			const guardOpen = current !== undefined && current !== oldPending ? false : true;
			console.log(`[10 重入 pending] resumed=${JSON.stringify(resume)} old=${Boolean(oldPending)} new=${Boolean(newPending)} 同一记录=${newPending === oldPending} 入口守卫条件=${guardOpen} runs=${runs}`);
			assert(newPending && newPending !== oldPending, "新一轮必须是另一条 pending 记录（否则本段没走到「同 ID 重入」这一态）");
			assert(guardOpen === false, "同 ID 已被另一条 pending 占用时入口守卫必须是假的（补写分支进不去）");
			assert(existsSync(task.reportPath) === false, `这一态下报告必须仍是缺的（等新一轮自己写）：${task.reportPath}`);
			rt.stop();
		}

		// ---- 真实交付路径上的 pausedTarget 闸（boss 点名、文静确认缺的那条）----
		// 走的不是 `sendTalk`/`createTask` 的全局暂停闸，而是 `deliverMemberDirect`（回执）与
		// `deliverReport`（上报）里那两处 `!pausedTarget(name)` 判据。
		{
			const gateDir = mkdtempSync(join(writableTmpRoot(), "steward-p1-gate-"));
			const gatePaths = stewardPaths(gateDir);
			ensureDirs(gatePaths);
			const gateTeam = loadTeam(gatePaths);
			hireMembers(gateTeam, gatePaths, [
				{ name: "m1", codename: "阿曼", role: "manager", department: "core" },
				{ name: "w1", codename: "阿万", role: "worker", department: "core" },
			]);
			saveTeam(gatePaths, gateTeam);
			const gateInserts = [];
			const gateHandovers = [];
			const gateRt = new StewardRuntime({ cwd: gateDir, deliverToBoss: () => {} });
			const rawQueue = gateRt.roster.queueHandover.bind(gateRt.roster);
			gateRt.roster.queueHandover = (department, item) => {
				gateHandovers.push({ department, kind: item?.kind, to: item?.to });
				return rawQueue(department, item);
			};
			gateRt.pool.insert = async (name, text) => {
				gateInserts.push({ name, text: String(text).slice(0, 40) });
				return "";
			};
			gateRt.pool.say = async () => {};
			gateRt.pool.runTask = async () => ({ status: "done", text: "" });
			gateRt.start();
			try {
				gateRt.tracker.begin("w1");
				await new Promise((resolve) => setTimeout(resolve, 20));
				const gatePause = await gateRt.pauseWork("证据用暂停");
				assert(gatePause.ok === true, `暂停应成功：${JSON.stringify(gatePause)}`);
				gateInserts.length = 0;
				gateHandovers.length = 0;
				gateRt.delivery.deliverReceipt("w1", "[from steward] 暂停期回执：请稍后继续", { from: "m1", department: "core" });
				await new Promise((resolve) => setTimeout(resolve, 40));
				console.log(`[E1 暂停态回执] pausedTarget(w1)=${gateRt.pausedTarget("w1")} state=${gateRt.tracker.get("w1")?.state} note=${JSON.stringify(gateRt.tracker.get("w1")?.note)} inserts=${JSON.stringify(gateInserts)} handovers=${JSON.stringify(gateHandovers)}`);
				assert(gateInserts.every((entry) => entry.name !== "w1"), `暂停中的成员不得被真实回执唤醒，实际 ${JSON.stringify(gateInserts)}`);
				assert(gateHandovers.some((entry) => entry.to === "w1"), `被挡的回执必须转交交接簿，实际 ${JSON.stringify(gateHandovers)}`);
			} finally {
				try {
					gateRt.stop();
				} catch {
					/* 已停过 */
				}
				rmSync(gateDir, { recursive: true, force: true });
			}
		}
		{
			// 未暂停对照：独立 runtime，证明闸门不是恒真。
			const liveDir = mkdtempSync(join(writableTmpRoot(), "steward-p1-gate-live-"));
			const livePaths = stewardPaths(liveDir);
			ensureDirs(livePaths);
			const liveTeam = loadTeam(livePaths);
			hireMembers(liveTeam, livePaths, [
				{ name: "m1", codename: "阿曼", role: "manager", department: "core" },
				{ name: "w1", codename: "阿万", role: "worker", department: "core" },
			]);
			saveTeam(livePaths, liveTeam);
			const liveInserts = [];
			const liveRt = new StewardRuntime({ cwd: liveDir, deliverToBoss: () => {} });
			liveRt.pool.insert = async (name, text) => {
				liveInserts.push({ name, text: String(text).slice(0, 40) });
				return "";
			};
			liveRt.pool.say = async () => {};
			liveRt.pool.runTask = async () => ({ status: "done", text: "" });
			liveRt.start();
			try {
				liveRt.tracker.begin("w1");
				await new Promise((resolve) => setTimeout(resolve, 20));
				liveRt.delivery.deliverReceipt("w1", "[from steward] 正常回执：跑起来", { from: "m1", department: "core" });
				await new Promise((resolve) => setTimeout(resolve, 40));
				console.log(`[E2 未暂停对照] pausedTarget(w1)=${liveRt.pausedTarget("w1")} state=${liveRt.tracker.get("w1")?.state} inserts=${JSON.stringify(liveInserts)}`);
				assert(liveInserts.some((entry) => entry.name === "w1"), `未暂停时回执必须直投（闸门不是恒真），实际 ${JSON.stringify(liveInserts)}`);
			} finally {
				try {
					liveRt.stop();
				} catch {
					/* 已停过 */
				}
				rmSync(liveDir, { recursive: true, force: true });
			}
		}
		{
			// 部长侧：暂停中的部长收到成员上报，必须转交接簿而不是被 insert。
			const mgrDir = mkdtempSync(join(writableTmpRoot(), "steward-p1-gate-mgr-"));
			const mgrPaths = stewardPaths(mgrDir);
			ensureDirs(mgrPaths);
			const mgrTeam = loadTeam(mgrPaths);
			hireMembers(mgrTeam, mgrPaths, [
				{ name: "m1", codename: "阿曼", role: "manager", department: "core" },
				{ name: "w1", codename: "阿万", role: "worker", department: "core" },
			]);
			saveTeam(mgrPaths, mgrTeam);
			const mgrInserts = [];
			const mgrHandovers = [];
			const mgrRt = new StewardRuntime({ cwd: mgrDir, deliverToBoss: () => {} });
			const rawMgrQueue = mgrRt.roster.queueHandover.bind(mgrRt.roster);
			mgrRt.roster.queueHandover = (department, item) => {
				mgrHandovers.push({ department, kind: item?.kind, to: item?.to });
				return rawMgrQueue(department, item);
			};
			mgrRt.pool.insert = async (name, text) => {
				mgrInserts.push({ name, text: String(text).slice(0, 40) });
				return "";
			};
			mgrRt.pool.say = async () => {};
			mgrRt.pool.runTask = async () => ({ status: "done", text: "" });
			mgrRt.start();
			try {
				mgrRt.tracker.begin("m1");
				await new Promise((resolve) => setTimeout(resolve, 20));
				const mgrPause = await mgrRt.pauseWork("部长暂停");
				assert(mgrPause.ok === true, `部长暂停应成功：${JSON.stringify(mgrPause)}`);
				mgrInserts.length = 0;
				mgrHandovers.length = 0;
				mgrRt.delivery.deliverReport(
					{ name: "w1", codename: "阿万", role: "worker", department: "core" },
					{ kind: "report", reportKind: "progress", text: "阶段进展：暂停期不该递给暂停中的部长", escalate: false },
				);
				await new Promise((resolve) => setTimeout(resolve, 40));
				console.log(`[E3 暂停态上报] pausedTarget(m1)=${mgrRt.pausedTarget("m1")} state=${mgrRt.tracker.get("m1")?.state} inserts=${JSON.stringify(mgrInserts)} handovers=${JSON.stringify(mgrHandovers)}`);
				assert(mgrInserts.every((entry) => entry.name !== "m1"), `暂停中的部长不得被上报唤醒，实际 ${JSON.stringify(mgrInserts)}`);
				assert(mgrHandovers.some((entry) => entry.to === "m1"), `被挡的上报必须转交交接簿，实际 ${JSON.stringify(mgrHandovers)}`);
			} finally {
				try {
					mgrRt.stop();
				} catch {
					/* 已停过 */
				}
				rmSync(mgrDir, { recursive: true, force: true });
			}
		}
	} finally {
		for (const rt of startedRuntimes) {
			try {
				rt.stop();
			} catch {
				/* 已停过 */
			}
		}
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("task-model/cancel-keeps-delivery：finishTask(cancelled) 不得抹掉已确认的正式交付正文", async () => {
	const writableTmpRoot = () => {
		try {
			accessSync("/var/tmp", constants.W_OK);
			return "/var/tmp";
		} catch {
			return tmpdir();
		}
	};
	const freshDir = () => mkdtempSync(join(writableTmpRoot(), "steward-cancel-delivery-"));
	const DELIVERY = "结论：正式交付正文，来源 report(done)";
	const resultSection = (md) => {
		const rest = md.split("\n## Result\n\n")[1];
		if (rest === undefined) return "";
		return rest.split("\n\n##")[0].trim();
	};
	const warningsSection = (md) => {
		const rest = md.split("\n## Warnings\n\n")[1];
		if (rest === undefined) return "";
		return rest.split("\n\n##")[0].trim();
	};
	const reportBody = (task) => (existsSync(task.reportPath) ? readFileSync(task.reportPath, "utf8") : "");
	const started = [];
	const mk = (dir) => {
		buildSampleTeam(dir);
		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		rt.pool.say = async () => {};
		rt.pool.insert = async () => "";
		rt.start();
		started.push(rt);
		return rt;
	};
	// 在回合里提交 report(done)：账本写下 reportedDone + lastReportText，正式交付就此确证。
	const deliverDone = (rt, task, text) =>
		new Promise((resolve) => {
			rt.pool.eventHandlers[0]("w1", { kind: "report", generation: 1, escalate: false, taskId: task.taskId, reportKind: "done", text });
			setImmediate(() => resolve());
		});

	try {
		// ---- ① 等待验收的取消：正式交付正文必须逐字留在 `## Result` ----
		{
			const dir = freshDir();
			const rt = mk(dir);
			const gate = { resolve: () => {} };
			const opened = new Promise((resolve) => {
				gate.resolve = resolve;
			});
			rt.pool.runTask = async () => {
				await opened;
				return { status: "done", text: "" };
			};
			const task = await rt.createTask("w1", "改 hooks 防抖");
			await deliverDone(rt, task, DELIVERY);
			gate.resolve();
			await rt.settlePending(2000);
			const rec = rt.assignedTasks.get(task.taskId);
			assert(rec?.reportedDone === true && rec.lastReportText === DELIVERY, `① 前置：账本应已确证正式交付：${JSON.stringify(rec)}`);
			assert(reportBody(task).includes(DELIVERY), "① 前置：正常结算的报告里应已有交付正文");
			const cancelled = await rt.finishTask("boss", task.taskId, { outcome: "cancelled", summary: "派活人取消" });
			assert(cancelled.ok, `① 取消应成功：${JSON.stringify(cancelled)}`);
			const body = reportBody(task);
			console.log(`[① 取消后 ## Result] ${JSON.stringify(resultSection(body))}`);
			console.log(`[① 取消后 status 行] ${body.split("\n").find((line) => line.startsWith("- status:"))}`);
			console.log(`[① 取消后 ## Warnings] ${JSON.stringify(warningsSection(body))}`);
			assert(resultSection(body) === DELIVERY, `① ## Result 必须逐字等于正式交付正文，实际 ${JSON.stringify(resultSection(body))}`);
			assert(!resultSection(body).includes("[验收结单"), "① ## Result 不得出现验收结单尾注");
			assert(body.includes("- status: failed"), "① 取消必须保留 failed 状态");
			assert(warningsSection(body).includes("error: cancelled"), `① 取消原因必须仍可见（## Warnings），实际 ${JSON.stringify(warningsSection(body))}`);
			rt.stop();
			rmSync(dir, { recursive: true, force: true });
		}

		// ---- ② 非正式取消：从没交过正文就不能拿验收/取消标记冒充正式结果 ----
		{
			const dir = freshDir();
			const rt = mk(dir);
			const gate = { resolve: () => {} };
			const opened = new Promise((resolve) => {
				gate.resolve = resolve;
			});
			rt.pool.runTask = async () => {
				await opened;
				return { status: "done", text: "" };
			};
			const task = await rt.createTask("w1", "改 merge 策略");
			gate.resolve();
			await rt.settlePending(2000);
			const rec = rt.assignedTasks.get(task.taskId);
			assert(!rec?.lastReportText, `② 前置：账本不得有正式交付正文：${JSON.stringify(rec)}`);
			// 让取消真的走到覆盖写：磁盘上没有旧报告时 `finishTask` 必须写一份，`## Result` 才可观测。
			rmSync(task.reportPath, { force: true });
			const cancelled = await rt.finishTask("boss", task.taskId, { outcome: "cancelled" });
			assert(cancelled.ok, `② 取消应成功：${JSON.stringify(cancelled)}`);
			const body = reportBody(task);
			console.log(`[② 非正式取消 ## Result] ${JSON.stringify(resultSection(body))}`);
			assert(resultSection(body) === "error: cancelled", `② 无正式交付时 ## Result 必须保持失败诊断，实际 ${JSON.stringify(resultSection(body))}`);
			assert(!resultSection(body).includes("[验收结单"), "② ## Result 不得出现验收结单尾注");
			assert(!resultSection(body).includes("任务已由上级取消"), "② 不得用取消文案冒充正文");
			rt.stop();
			rmSync(dir, { recursive: true, force: true });
		}

		// ---- ③ 已落盘兼容：报告已存在且正文正确，取消的覆盖写不得替换正文 ----
		{
			const dir = freshDir();
			const rt = mk(dir);
			let aborted = false;
			rt.pool.abort = async () => {
				aborted = true;
			};
			const entered = { resolve: () => {} };
			const opened = new Promise((resolve) => {
				entered.resolve = resolve;
			});
			rt.pool.runTask = async (_name, _text, _timeout, signal) => {
				entered.resolve();
				await new Promise((resolve) => {
					if (signal?.aborted) resolve();
					else signal?.addEventListener("abort", resolve, { once: true });
				});
				return { status: "failed", text: "", error: "cancelled" };
			};
			const task = await rt.createTask("w1", "改 lint 规则");
			await opened;
			await deliverDone(rt, task, DELIVERY);
			assert(rt.assignedTasks.get(task.taskId)?.reportedDone === true, "③ 前置：回合里应已提交正式交付");
			// 模拟「报告已落盘且正文正确」：磁盘上先有正文。
			mkdirSync(join(stewardPaths(dir).reports), { recursive: true });
			const seeded = ["# 预置报告", "", "## Result", "", DELIVERY, ""].join("\n");
			writeFileSync(task.reportPath, seeded, "utf8");
			const cancelled = await rt.finishTask("boss", task.taskId, { outcome: "cancelled", summary: "走人在取消" });
			assert(cancelled.ok, `③ 取消应成功：${JSON.stringify(cancelled)}`);
			assert(aborted, "③ 取消在跑任务必须 abort 该成员回合");
			await rt.settlePending(2000);
			const body = reportBody(task);
			console.log(`[③ 已落盘后 ## Result] ${JSON.stringify(resultSection(body))}`);
			console.log(`[③ 已落盘前后缀] ${JSON.stringify(body.slice(0, 40))}`);
			assert(resultSection(body) === DELIVERY, `③ 覆盖写不得替换正文，实际 ${JSON.stringify(resultSection(body))}`);
			assert(!resultSection(body).includes("[验收结单"), "③ ## Result 不得出现验收结单尾注");
			rt.stop();
			rmSync(dir, { recursive: true, force: true });
		}

		// ---- ④ 普通 done 验收不回归：正文 + `[验收结单 · …]` 尾注的原有形态 ----
		{
			const dir = freshDir();
			const rt = mk(dir);
			const gate = { resolve: () => {} };
			const opened = new Promise((resolve) => {
				gate.resolve = resolve;
			});
			rt.pool.runTask = async () => {
				await opened;
				return { status: "done", text: "" };
			};
			const task = await rt.createTask("w1", "改 prompts 常量");
			await deliverDone(rt, task, DELIVERY);
			gate.resolve();
			await rt.settlePending(2000);
			const accepted = await rt.finishTask("boss", task.taskId, { outcome: "done", summary: "验收通过" });
			assert(accepted.ok, `④ 验收应成功：${JSON.stringify(accepted)}`);
			const body = reportBody(task);
			const expected = `${DELIVERY}\n\n[验收结单 · boss] 验收通过`;
			console.log(`[④ done 验收 ## Result] ${JSON.stringify(resultSection(body))}`);
			assert(resultSection(body) === expected, `④ done 验收的 ## Result 必须与改前逐字相同，实际 ${JSON.stringify(resultSection(body))}`);
			assert(!body.includes("## Warnings"), "④ done 验收不得新增 ## Warnings 段");
			rt.stop();
			rmSync(dir, { recursive: true, force: true });
		}

		// ---- ⑤ 无正式交付的普通验收：兜底串不变 ----
		{
			const dir = freshDir();
			const rt = mk(dir);
			const gate = { resolve: () => {} };
			const opened = new Promise((resolve) => {
				gate.resolve = resolve;
			});
			rt.pool.runTask = async () => {
				await opened;
				return { status: "done", text: "" };
			};
			const task = await rt.createTask("w1", "改 changelog");
			gate.resolve();
			await rt.settlePending(2000);
			assert(!rt.assignedTasks.get(task.taskId)?.lastReportText, "⑤ 前置：账本不得有正式交付正文");
			// 磁盘上没有旧报告时 `finishTask` 才写兜底报告，兜底串才可观测。
			rmSync(task.reportPath, { force: true });
			const accepted = await rt.finishTask("boss", task.taskId, { outcome: "done" });
			assert(accepted.ok, `⑤ 验收应成功：${JSON.stringify(accepted)}`);
			const body = reportBody(task);
			console.log(`[⑤ 无正文验收 ## Result] ${JSON.stringify(resultSection(body))}`);
			assert(resultSection(body) === "任务已由上级验收结单。", `⑤ 兜底串必须逐字不变，实际 ${JSON.stringify(resultSection(body))}`);
			rt.stop();
			rmSync(dir, { recursive: true, force: true });
		}

		// ---- ⑥ 未交卷、但账本里留着失败文案的取消：`delivery` 只有「正式交付正文」才算，
		//       失败文案不是交付物，取消不该把 `失败：…` 抬成 `## Result` 冒充结果；诊断留在 `## Warnings`。 ----
		{
			const dir = freshDir();
			const rt = mk(dir);
			// 用真回合抛错造账本：`settleTaskOutcome` 的失败分支写 `lastReportText = "失败：boom"`，`reportedDone` 保持非 true。
			rt.pool.runTask = async () => ({ status: "failed", text: "", error: "boom" });
			const task = await rt.createTask("w1", "改 release 脚本");
			await rt.settlePending(2000);
			const rec = rt.assignedTasks.get(task.taskId);
			assert(rec?.lastReportText === "失败：boom" && rec.reportedDone !== true, `⑥ 前置：账本应是失败文案且未确认交付：${JSON.stringify(rec)}`);
			rmSync(task.reportPath, { force: true });
			const cancelled = await rt.finishTask("boss", task.taskId, { outcome: "cancelled" });
			assert(cancelled.ok, `⑥ 取消应成功：${JSON.stringify(cancelled)}`);
			const body = reportBody(task);
			console.log(`[⑥ 取消后 ## Result] ${JSON.stringify(resultSection(body))}`);
			console.log(`[⑥ ## Warnings] ${JSON.stringify(warningsSection(body))}`);
			console.log(`[⑥ status 行] ${body.split("\n").find((line) => line.startsWith("- status:"))}`);
			// 判据是「正式交付标志」而不是文案前缀：`reportedDone` 非 true 时失败文案不进 `## Result`，
			// 普通 failed 回合不许伪造正文；取消诊断走 `## Warnings`。
			assert(resultSection(body) === "error: cancelled", `⑥ 未正式交卷的失败文案不得冒充正文，## Result 应为失败诊断，实际 ${JSON.stringify(resultSection(body))}`);
			assert(!resultSection(body).includes("失败：boom"), "⑥ 取消不得把失败文案抬进 ## Result");
			assert(!warningsSection(body).includes("失败：boom"), `⑥ ## Warnings 也不该出现交付/失败正文：${JSON.stringify(warningsSection(body))}`);
			// 无 delivery 时 `renderReport` 走旧的 `error:` 单段形态：取消原因写在 `## Result` 里，`## Warnings` 不出现。
			assert(warningsSection(body) === "", `⑥ 未传 delivery 时不得新增 Warnings 段：${JSON.stringify(warningsSection(body))}`);
			rt.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	} finally {
		for (const rt of started) {
			try {
				rt.stop();
			} catch {
				/* 已停过 */
			}
		}
	}
});

await check("TaskStore：统一 tasks.json (v2) 合并迁移旧 assigned-tasks.json + v1 tasks.json 并清理旧文件", async () => {
	const { readTaskLedger, writeTaskLedger, TaskStore } = await load("workflow/task-store.js");
	const { readTasks } = await load("workflow/task-journal.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-taskstore-migrate-"));
	try {
		const { paths } = buildSampleTeam(dir);
		// 模拟旧版双账本：v1 tasks.json 存有 t-run 的在途快照，assigned-tasks.json 存有 t-run + 已结算待验收的 t-review。
		writeFileSync(
			paths.tasks,
			`${JSON.stringify({
				version: 1,
				tasks: [{
					taskId: "t-run",
					target: "w1",
					text: "正在跑的活",
					sessionId: "sess-legacy",
					sender: "boss",
					generation: 2,
					acceptedAt: 1000,
				}],
			}, null, 2)}\n`,
		);
		writeFileSync(
			paths.assignedTasks,
			`${JSON.stringify({
				version: 1,
				tasks: [
					{
						taskId: "t-run",
						target: "w1",
						assigner: "boss",
						assignerLabel: "boss",
						text: "正在跑的活",
						state: "active",
						reportPath: join(paths.reports, "t-run.md"),
						createdAt: 1000,
					},
					{
						taskId: "t-review",
						target: "w2",
						assigner: "m1",
						assignerLabel: "老周",
						assignerDepartment: "core",
						text: "已交卷待验收",
						state: "pending_review",
						reportedDone: true,
						lastReportText: "完成交付",
						reportPath: join(paths.reports, "t-review.md"),
						createdAt: 900,
					},
				],
			}, null, 2)}\n`,
		);

		const merged = readTaskLedger(paths);
		assert(merged.size === 2, `应合并出两条任务，实际 ${merged.size}`);
		assert(merged.get("t-run")?.run?.sessionId === "sess-legacy" && merged.get("t-run")?.generation === 2, "t-run 应合并旧 run 快照");
		assert(merged.get("t-review")?.state === "pending_review" && !merged.get("t-review")?.run, "t-review 不应无端产生 run 快照");
		const unfinished = readTasks(paths);
		assert(unfinished.length === 1 && unfinished[0].taskId === "t-run", `readTasks 应只返回未结算的在途快照：${JSON.stringify(unfinished)}`);

		// 原子写入 v2 并验证旧 assigned-tasks.json 被清理、之后即使有残留旧文件也不覆盖 v2 状态。
		writeTaskLedger(paths, merged);
		assert(!existsSync(paths.assignedTasks), "写入 v2 后应自动删除旧 assigned-tasks.json");
		const parsed = JSON.parse(readFileSync(paths.tasks, "utf8"));
		assert(parsed.version === 2 && parsed.tasks.length === 2, "磁盘应为 version=2 统一账本");

		const store = new TaskStore(paths);
		store.load();
		store.mutate((tasks, markDirty) => {
			const rec = tasks.get("t-review");
			if (rec) {
				rec.lastReportText = "新状态";
				markDirty();
			}
		});
		// 即使人工放回一份过时的旧 assigned-tasks.json，v2 统一账本也不允许被覆盖退回。
		writeFileSync(
			paths.assignedTasks,
			JSON.stringify({ version: 1, tasks: [{ taskId: "t-review", target: "w2", assigner: "m1", assignerLabel: "老周", text: "旧", state: "active", reportPath: "x", createdAt: 1 }] }),
		);
		const reloaded = readTaskLedger(paths);
		assert(reloaded.get("t-review")?.state === "pending_review" && reloaded.get("t-review")?.lastReportText === "新状态", "v2 tasks.json 真相源不得被过期旧文件覆盖");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("task-model/finish-wait-dequeue-metrics：前单在 wait 时 finish_task(done) 主动退场，排队新单正确进独立 worktree 并记全量指标（防 46ms/0-token 吞指标）", async () => {
	const { readTaskMetrics } = await load("workflow/metrics.js");
	const dir = initGitRepo("steward-finish-wait-metrics-");
	try {
		const { paths } = buildSampleTeam(dir);
		const rt = new StewardRuntime({ cwd: dir, sessionId: "sess-finish-wait-metrics", deliverToBoss: () => {} });
		let phase = "t1-initial";
		let abortCount = 0;
		const inserts = [];
		const says = [];
		const t2Prompts = [];
		const dirsByPhase = new Map();
		const reworkWaiting = Promise.withResolvers();
		const reworkHold = Promise.withResolvers();
		const t2Done = Promise.withResolvers();
		let currentUsage = { input: 10_000, output: 1_000, cacheRead: 20_000, cacheWrite: 0, total: 31_000 };
		let currentCost = 0.02;

		rt.pool.setContext = async () => {};
		rt.pool.setMemberDir = async (name, targetDir) => {
			dirsByPhase.set(`${phase}:${name}`, targetDir);
		};
		rt.pool.releaseMemberDir = async () => ({ confirmed: true });
		rt.pool.insert = async (name, text) => {
			inserts.push({ name, text });
			return "";
		};
		rt.pool.say = async (name, text) => {
			says.push({ name, text });
		};
		rt.pool.abort = async () => {
			abortCount += 1;
			reworkHold.resolve();
		};
		rt.usageOf = () => ({ usage: { ...currentUsage }, cost: currentCost });

		rt.pool.runTask = async (name, prompt, _timeout, signal) => {
			if (phase === "t1-initial") {
				currentUsage = { input: 30_000, output: 3_000, cacheRead: 50_000, cacheWrite: 0, total: 83_000 };
				currentCost = 0.05;
				return { status: "done", text: "t1 首轮完成" };
			}
			if (phase === "t1-rework") {
				// 模拟成员在被 talk 重开的 t1 回合末尾调用 wait，挂起在 waiting 态。
				rt.tracker.observe(name, { kind: "waiting" });
				reworkWaiting.resolve();
				await reworkHold.promise;
				if (signal?.aborted) return { status: "failed", text: "", error: "aborted" };
				return { status: "done", text: "t1 返工结束" };
			}
			// t2 正规出队运行：记录收到的派活提示词并累计真实 Token 与费用。
			t2Prompts.push(prompt);
			currentUsage = { input: 150_000, output: 12_000, cacheRead: 600_000, cacheWrite: 0, total: 762_000 };
			currentCost = 0.17;
			t2Done.resolve();
			return { status: "done", text: "t2 编码与验证完成" };
		};

		// 1) t1 首轮在隔离 worktree 完成进入 pending_review。
		const t1 = await rt.createTask("w1", "修复 TUI 视图", undefined, undefined, { isolate: true });
		await rt.settlePending(3000);
		assert(rt.assignedTasksOf("w1").find((r) => r.taskId === t1.taskId)?.state === "pending_review", "t1 应进入 pending_review");

		// 2) Boss 带单号 talk 重开 t1，w1 进入 waiting 挂起；10 秒内 Boss 派新单 t2（进入排队）。
		phase = "t1-rework";
		const talkRes = await rt.reworkTask("boss", t1.taskId, "导出补丁路径");
		assert(talkRes.ok, `reworkTask 重开 t1 应成功：${JSON.stringify(talkRes)}`);
		await reworkWaiting.promise;
		assert(rt.tracker.get("w1")?.state === "waiting" && rt.tracker.get("w1")?.taskId === t1.taskId, "w1 应挂起在 t1 的 waiting 态");

		const t2 = await rt.createTask("w1", "修复 host.ts spawn 失败", undefined, undefined, { isolate: true });
		assert(rt.assignedTasksOf("w1").find((r) => r.taskId === t2.taskId)?.state === "queued", "t2 应先排在 t1 后面");

		// 3) Boss 调 finish_task(t1, done)：必须主动结束 t1 挂起的 wait，绝不用 pool.insert 唤醒僵尸回合；
		//    t2 随即正规出队切进自己的独立 worktree 并完整记录真实 Token/Cost/worktree=true 指标。
		phase = "t2-run";
		const fin1 = await rt.finishTask("boss", t1.taskId, { outcome: "done", summary: "t1 补丁已验收" });
		assert(fin1.ok, `finishTask(t1, done) 应成功：${JSON.stringify(fin1)}`);
		assert(abortCount === 1, `应主动 abort 释放 t1 挂起的 wait，实际 abortCount=${abortCount}`);
		assert(
			!inserts.some((m) => m.name === "w1" && m.text.includes(t1.taskId)),
			`不得用 pool.insert 唤醒刚结单的僵尸回合去提前干排队单：${JSON.stringify(inserts)}`,
		);
		assert(
			says.some((m) => m.name === "w1" && m.text.includes(t1.taskId)),
			`结单通知应通过 pool.say 静默写入历史：${JSON.stringify(says)}`,
		);

		await t2Done.promise;
		await rt.settlePending(3000);
		assert(
			t2Prompts.length === 1 && t2Prompts[0].includes(t2.taskId),
			`t2 应由正规 executeTaskBody 恰好启动 1 次并携带自身 taskId：${JSON.stringify(t2Prompts)}`,
		);
		assert(dirsByPhase.get("t2-run:w1")?.includes(t2.taskId), `t2 必须切进自己的独立 worktree，实际 ${dirsByPhase.get("t2-run:w1")}`);
		const t2Metrics = readTaskMetrics(paths).filter((m) => m.taskId === t2.taskId);
		assert(t2Metrics.length === 1, `t2 应恰好落盘 1 条指标，实际 ${JSON.stringify(t2Metrics)}`);
		assert(
			t2Metrics[0].status === "done" &&
				t2Metrics[0].worktree === true &&
				t2Metrics[0].usage.total === 679_000 &&
				Math.abs(t2Metrics[0].cost - 0.12) < 1e-6,
			`t2 必须完整记录真实 Token/Cost/worktree 指标而非 0-token 假指标：${JSON.stringify(t2Metrics[0])}`,
		);

		// 4) 兜底防线：若某条排队中的非返工新单 t3 在出队前已被成员提前 report(done)，出队时绝不再空转或写入 0-token 假指标。
		const holdBlock = Promise.withResolvers();
		const blockEntered = Promise.withResolvers();
		let t3Ran = false;
		let part4Runs = 0;
		rt.pool.runTask = async () => {
			part4Runs += 1;
			if (part4Runs === 1) {
				blockEntered.resolve();
				await holdBlock.promise;
				return { status: "done", text: "占位完成" };
			}
			t3Ran = true;
			return { status: "done", text: "不该跑" };
		};
		rt.start();
		const handler = rt.pool.eventHandlers[0];
		await rt.createTask("w1", "占位单");
		await blockEntered.promise;
		const t3 = await rt.createTask("w1", "被提前交卷的排队单");
		handler("w1", {
			kind: "report",
			generation: 1,
			taskId: t3.taskId,
			reportKind: "done",
			escalate: false,
			text: "提前交卷内容",
		});
		await new Promise((resolve) => setImmediate(resolve));
		holdBlock.resolve();
		await rt.settlePending(3000);
		assert(!t3Ran, "出队前已被 report(done) 的排队新单不得再次调 pool.runTask 空转");
		assert(
			readTaskMetrics(paths).filter((m) => m.taskId === t3.taskId).length === 0,
			"兜底早退不得向 metrics.jsonl 写入 0-token 假指标",
		);
		assert(existsSync(t3.reportPath) && readFileSync(t3.reportPath, "utf8").includes("提前交卷内容"), "兜底早退应确保正式报告已落盘");
		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("task-model/concurrent-nonwrite-metrics-conservation：非写角色并行挂多单（先后 report 或主单提前结单）双侧均记真实增量且总和守恒", async () => {
	const { ZERO_USAGE } = await load("team/types.js");
	const { readTaskMetrics } = await load("workflow/metrics.js");
	// A) B 先于 A 调用 report(done) 被从 pending 摘除，再由上级分别 finish_task：B 不得记 0，A+B 总量守恒。
	const dir1 = mkdtempSync(join(tmpdir(), "steward-concurrent-metrics-1-"));
	try {
		const { paths } = buildSampleTeam(dir1);
		const rt = new StewardRuntime({ cwd: dir1, sessionId: "sess-cm-1", deliverToBoss: () => {} });
		let usage = { input: 1000, output: 200, cacheRead: 3000, cacheWrite: 0, total: 4200 };
		let cost = 0.01;
		const enteredA = Promise.withResolvers();
		const allowFinishA = Promise.withResolvers();
		rt.pool.setContext = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.usageOf = () => ({ usage: { ...usage }, cost });
		rt.pool.runTask = async () => {
			// A 单独跑阶段：+100_000
			usage = { input: 20_000, output: 5_000, cacheRead: 79_200, cacheWrite: 0, total: 104_200 };
			cost = 0.11;
			enteredA.resolve();
			await allowFinishA.promise;
			// A 结回前（仅 A 仍在 active）：在累计 304_200 基础上再增 +40_000 → 344_200
			usage = { input: 68_000, output: 17_000, cacheRead: 259_200, cacheWrite: 0, total: 344_200 };
			cost = 0.39;
			return { status: "done", text: "A 完工" };
		};
		rt.start();
		const emit = rt.pool.eventHandlers[0];

		const tA = await rt.createTask("m_fix", "主单 A");
		await enteredA.promise;
		// B 并行加入时，前 100_000 独占归 A；随后两人共跑增加 200_000。
		const tB = await rt.createTask("m_fix", "并发单 B");
		usage = { input: 60_000, output: 15_000, cacheRead: 229_200, cacheWrite: 0, total: 304_200 };
		cost = 0.35;
		emit("m_fix", { kind: "report", generation: 1, taskId: tB.taskId, reportKind: "done", escalate: false, text: "B 交卷" });
		await new Promise((r) => setImmediate(r));

		allowFinishA.resolve();
		await rt.settlePending(3000);
		await rt.finishTask("boss", tB.taskId, { outcome: "done", summary: "B 验收" });
		await rt.finishTask("boss", tA.taskId, { outcome: "done", summary: "A 验收" });

		const rows = readTaskMetrics(paths);
		const mA = rows.find((r) => r.taskId === tA.taskId);
		const mB = rows.find((r) => r.taskId === tB.taskId);
		assert(mA && mB, `A 与 B 都应落盘指标：${JSON.stringify(rows)}`);
		assert(mB.usage.total === 100_000 && Math.abs(mB.cost - 0.12) < 1e-6, `B 应分得并发阶段半额 100k：${JSON.stringify(mB)}`);
		assert(mA.usage.total === 240_000 && Math.abs(mA.cost - 0.26) < 1e-6, `A 应得独占+半额+尾段 240k：${JSON.stringify(mA)}`);
		assert(mA.usage.total + mB.usage.total === 340_000, "A + B 总用量必须精确守恒");
		rt.stop();
	} finally {
		rmSync(dir1, { recursive: true, force: true });
	}

	// B) 主单 A 被提前 finish_task 结单后，B 仍在原共享回合内续跑消耗（类似林修 a657+aeda），后续消耗必须 100% 归入 B。
	const dir2 = mkdtempSync(join(tmpdir(), "steward-concurrent-metrics-2-"));
	try {
		const { paths } = buildSampleTeam(dir2);
		const rt = new StewardRuntime({ cwd: dir2, sessionId: "sess-cm-2", deliverToBoss: () => {} });
		let usage = { ...ZERO_USAGE };
		let cost = 0;
		const enteredA = Promise.withResolvers();
		const allowFinishBAfterA = Promise.withResolvers();
		rt.pool.setContext = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.usageOf = () => ({ usage: { ...usage }, cost });
		rt.pool.runTask = async () => {
			usage = { input: 10_000, output: 2_000, cacheRead: 38_000, cacheWrite: 0, total: 50_000 };
			cost = 0.05;
			enteredA.resolve();
			await allowFinishBAfterA.promise;
			// A 已提前 finish_task，此时只剩 B 在 active：+180_000 必须全部归 B！
			usage = { input: 50_000, output: 10_000, cacheRead: 270_000, cacheWrite: 0, total: 330_000 };
			cost = 0.33;
			return { status: "done", text: "回合收尾" };
		};
		rt.start();
		const emit = rt.pool.eventHandlers[0];

		const tA = await rt.createTask("m_fix", "主单 A");
		await enteredA.promise;
		const tB = await rt.createTask("m_fix", "并发单 B");
		// 重叠期新增 100_000 -> A/B 各 50_000（此时 A 累计 100_000，B 累计 50_000）
		usage = { input: 30_000, output: 6_000, cacheRead: 114_000, cacheWrite: 0, total: 150_000 };
		cost = 0.15;
		await rt.finishTask("boss", tA.taskId, { outcome: "done", summary: "A 先结单" });

		allowFinishBAfterA.resolve();
		await new Promise((r) => setTimeout(r, 30));
		emit("m_fix", { kind: "report", generation: 1, taskId: tB.taskId, reportKind: "done", escalate: false, text: "B 完成" });
		await rt.settlePending(3000);
		await rt.finishTask("boss", tB.taskId, { outcome: "done", summary: "B 验收" });

		const rows = readTaskMetrics(paths);
		const mA = rows.find((r) => r.taskId === tA.taskId);
		const mB = rows.find((r) => r.taskId === tB.taskId);
		assert(mA && mB, `A 与 B 都应落盘：${JSON.stringify(rows)}`);
		assert(mA.usage.total === 100_000, `A 应记 100k：${JSON.stringify(mA)}`);
		assert(mB.usage.total === 230_000, `B 应得重叠 50k + A 结单后独占 180k = 230k：${JSON.stringify(mB)}`);
		assert(mA.usage.total + mB.usage.total === 330_000, "总消耗 330k 必须一 token 不差");
		rt.stop();
	} finally {
		rmSync(dir2, { recursive: true, force: true });
	}
});

await check("task-model/worker-queued-early-finish-and-report-metrics：写者带排队单提前 finish_task 强制退场，未退场时偷跑交卷也能捕获真实用量（修陈砚 5761 归零）", async () => {
	const { ZERO_USAGE } = await load("team/types.js");
	const { readTaskMetrics } = await load("workflow/metrics.js");
	// 场景 1：worker 已 report(done) t1 并处在 running，t2 正在排队时上级 finish_task(t1, done) → 立即 abort 释放旧回合，t2 正规跑并记账。
	const dir1 = initGitRepo("steward-worker-finish-running-");
	try {
		const { paths } = buildSampleTeam(dir1);
		const rt = new StewardRuntime({ cwd: dir1, sessionId: "sess-wf-1", deliverToBoss: () => {} });
		let usage = { ...ZERO_USAGE };
		let cost = 0;
		let abortCalls = 0;
		const t1Hold = Promise.withResolvers();
		const t1Entered = Promise.withResolvers();
		const t2Ran = Promise.withResolvers();
		let runs = 0;
		rt.pool.setContext = async () => {};
		rt.pool.setMemberDir = async () => {};
		rt.pool.releaseMemberDir = async () => ({ confirmed: true });
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.abort = async () => {
			abortCalls += 1;
			t1Hold.resolve();
		};
		rt.usageOf = () => ({ usage: { ...usage }, cost });
		rt.pool.runTask = async (name, _prompt, _timeout, signal) => {
			runs += 1;
			if (runs === 1) {
				rt.tracker.observe(name, { kind: "tool_start", tool: "bash" });
				usage = { input: 20_000, output: 3_000, cacheRead: 77_000, cacheWrite: 0, total: 100_000 };
				cost = 0.08;
				t1Entered.resolve();
				await t1Hold.promise;
				if (signal?.aborted) return { status: "failed", text: "", error: "aborted" };
				return { status: "done", text: "t1 结束" };
			}
			usage = { input: 60_000, output: 8_000, cacheRead: 232_000, cacheWrite: 0, total: 300_000 };
			cost = 0.22;
			t2Ran.resolve();
			return { status: "done", text: "t2 独立完成" };
		};
		rt.start();
		const emit = rt.pool.eventHandlers[0];

		const t1 = await rt.createTask("w1", "首单 4799", undefined, undefined, { isolate: true });
		await t1Entered.promise;
		emit("w1", { kind: "report", generation: 1, taskId: t1.taskId, reportKind: "done", escalate: false, text: "4799 交付" });
		await new Promise((r) => setImmediate(r));
		const t2 = await rt.createTask("w1", "排队单 5761", undefined, undefined, { isolate: true });

		// w1 此时仍为 running（非 waiting），finish_task(t1, done) 仍须立即退场以放出排队单 t2。
		assert(rt.tracker.get("w1")?.state === "running", "前置：w1 应处于 running 状态");
		const fin1 = await rt.finishTask("boss", t1.taskId, { outcome: "done", summary: "4799 验收" });
		assert(fin1.ok && abortCalls === 1, `写者已 report(done) 且有排队单时 finish_task 应中止旧回合：abortCalls=${abortCalls}`);
		await t2Ran.promise;
		await rt.settlePending(3000);

		const m1 = readTaskMetrics(paths).find((m) => m.taskId === t1.taskId);
		const m2 = readTaskMetrics(paths).find((m) => m.taskId === t2.taskId);
		assert(m1?.usage.total === 100_000 && m2?.usage.total === 200_000, `t1(100k) 与 t2(200k) 均应精确记账：m1=${JSON.stringify(m1)} m2=${JSON.stringify(m2)}`);
		rt.stop();
	} finally {
		rmSync(dir1, { recursive: true, force: true });
	}

	// 场景 2：成员在 t1 report(done) 后、退出前直接跑完了排队的 t2 并调用 report(done, t2)，
	//         t2 出队走早退分支时仍须把真实 500k 增量记进 metrics.jsonl（不再写 0）。
	const dir2 = mkdtempSync(join(tmpdir(), "steward-worker-steal-queue-"));
	try {
		const { paths } = buildSampleTeam(dir2);
		const rt = new StewardRuntime({ cwd: dir2, sessionId: "sess-wf-2", deliverToBoss: () => {} });
		let usage = { ...ZERO_USAGE };
		let cost = 0;
		const t1Entered = Promise.withResolvers();
		const allowT1Exit = Promise.withResolvers();
		let runs = 0;
		rt.pool.setContext = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.usageOf = () => ({ usage: { ...usage }, cost });
		rt.pool.runTask = async () => {
			runs += 1;
			await t1Entered.promise;
			await allowT1Exit.promise;
			return { status: "done", text: "t1 回合彻底结束" };
		};
		rt.start();
		const emit = rt.pool.eventHandlers[0];

		const t1 = await rt.createTask("w1", "首单 4799");
		t1Entered.resolve();
		await new Promise((r) => setTimeout(r, 20));
		const t2 = await rt.createTask("w1", "排队单 5761");

		usage = { input: 40_000, output: 5_000, cacheRead: 155_000, cacheWrite: 0, total: 200_000 };
		cost = 0.1;
		emit("w1", { kind: "report", generation: 1, taskId: t1.taskId, reportKind: "done", escalate: false, text: "4799 交付" });
		await new Promise((r) => setImmediate(r));

		// 此时还在 t1 回合里：成员在 t1 交卷后多耗 500k 把 t2 做完并交卷。
		usage = { input: 140_000, output: 15_000, cacheRead: 545_000, cacheWrite: 0, total: 700_000 };
		cost = 0.45;
		emit("w1", { kind: "report", generation: 1, taskId: t2.taskId, reportKind: "done", escalate: false, text: "5761 提前交付" });
		await new Promise((r) => setImmediate(r));

		allowT1Exit.resolve();
		await rt.settlePending(3000);
		await rt.finishTask("boss", t2.taskId, { outcome: "done", summary: "5761 验收" });

		assert(runs === 1, `已提前交卷的排队单 t2 出队时不得再重跑：runs=${runs}`);
		const m1 = readTaskMetrics(paths).find((m) => m.taskId === t1.taskId);
		const m2Rows = readTaskMetrics(paths).filter((m) => m.taskId === t2.taskId);
		assert(m1?.usage.total === 200_000, `t1 应记 200k：${JSON.stringify(m1)}`);
		assert(
			m2Rows.length === 1 && m2Rows[0].usage.total === 500_000 && Math.abs(m2Rows[0].cost - 0.35) < 1e-6,
			`t2 应恰好落盘 1 条并捕获 500k 真实用量（非 0）：${JSON.stringify(m2Rows)}`,
		);
		rt.stop();
	} finally {
		rmSync(dir2, { recursive: true, force: true });
	}
});

await check("task-model/rework-early-finish-metrics：首轮已记 metricStatus=done，经 talk 打回返工并提前 finish_task(done) 时第二轮增量不丢", async () => {
	const { ZERO_USAGE } = await load("team/types.js");
	const { readTaskMetrics } = await load("workflow/metrics.js");
	const { summarizeTaskMetrics } = await load("workflow/metrics.js");
	const dir = initGitRepo("steward-rework-early-metrics-");
	try {
		const { paths } = buildSampleTeam(dir);
		const rt = new StewardRuntime({ cwd: dir, sessionId: "sess-rework-metrics", deliverToBoss: () => {} });
		let usage = { ...ZERO_USAGE };
		let cost = 0;
		let phase = "r1";
		const r2Waiting = Promise.withResolvers();
		const r2Release = Promise.withResolvers();
		rt.pool.setContext = async () => {};
		rt.pool.setMemberDir = async () => {};
		rt.pool.releaseMemberDir = async () => ({ confirmed: true });
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.abort = async () => r2Release.resolve();
		rt.usageOf = () => ({ usage: { ...usage }, cost });
		rt.pool.runTask = async (name, _prompt, _timeout, signal) => {
			if (phase === "r1") {
				usage = { input: 10_000, output: 1_000, cacheRead: 39_000, cacheWrite: 0, total: 50_000 };
				cost = 0.04;
				return { status: "done", text: "首轮完成" };
			}
			usage = { input: 90_000, output: 9_000, cacheRead: 351_000, cacheWrite: 0, total: 450_000 };
			cost = 0.34;
			rt.tracker.observe(name, { kind: "waiting" });
			r2Waiting.resolve();
			await r2Release.promise;
			if (signal?.aborted) return { status: "failed", text: "", error: "aborted" };
			return { status: "done", text: "返工完成" };
		};
		rt.start();

		const t1 = await rt.createTask("w1", "返工指标测试");
		await rt.settlePending(3000);
		phase = "r2";
		const talked = await rt.reworkTask("boss", t1.taskId, "再补两条边界检验");
		assert(talked.ok, `reworkTask 重开应成功：${JSON.stringify(talked)}`);
		await r2Waiting.promise;

		const fin = await rt.finishTask("boss", t1.taskId, { outcome: "done", summary: "返工验收通过" });
		assert(fin.ok, `返工提前 finish_task 应成功：${JSON.stringify(fin)}`);

		const rows = readTaskMetrics(paths).filter((m) => m.taskId === t1.taskId);
		const sum = summarizeTaskMetrics(rows);
		assert(
			rows.length === 2 && rows[0].usage.total === 50_000 && rows[1].usage.total === 400_000,
			`两轮应分别记 50k 与 400k：${JSON.stringify(rows)}`,
		);
		assert(sum.byRole[0].usage.total === 450_000, `聚合总计应为 450k：${JSON.stringify(sum)}`);
		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("task-model/state-paths：命名团队的黑板/笔记/超长正文指路都指向本团队真实文件，默认与旧账本兼容", async () => {
	const { readMemberTasksFromDisk } = await load("rack/member-tasks.js");
	const { readTaskLedger, writeTaskLedger } = await load("workflow/task-store.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-tm-statepaths-"));
	try {
		const { paths } = buildSampleTeam(dir);
		// 命名团队：必须能用真实团队路径造出可读文件（而不是默认团队的 `.pi/steward/`）。
		const namedPaths = createTeamDir(dir, "alpha");
		ensureDirs(namedPaths);
		const namedTeam = loadTeam(namedPaths);
		hireMembers(namedTeam, namedPaths, [
			{ name: "m_fix", codename: "老周", role: "manager", department: "修复部" },
			{ name: "w1", codename: "阿岩", role: "worker", department: "修复部" },
		]);
		saveTeam(namedPaths, namedTeam);
		const longText = (max, unit) => unit.repeat(Math.ceil((max + 400) / unit.length));
		const board = longText(BOARD_MAX_CHARS, "命名团队黑板行。");
		const notes = longText(MEMBER_NOTES_MAX_CHARS, "命名团队交接笔记。");
		writeBoard(namedPaths, board);
		writeFileSync(notesFile(namedPaths, "w1"), notes, "utf8");
		const longGoal = "命名团队超长工单正文。".repeat(Math.ceil((MEMBER_TASK_MAX_CHARS + 400) / 11));
		const bodyPath = taskBodyFile(namedPaths, "t-named-long");
		mkdirSync(join(namedPaths.root, "tasks"), { recursive: true });
		writeFileSync(bodyPath, longGoal, "utf8");

		const team = loadTeam(namedPaths);
		const entry = (taskId, text, taskFile) => ({
			taskId,
			assigner: "boss",
			assignerLabel: "boss",
			state: "active",
			text,
			...(taskFile ? { taskFile } : {}),
		});

		// 1) 三处截断指路：给出的是本团队真实绝对路径，且照提示 read 得到完整内容。
		const named = buildMemberState({
			member: team.members.w1,
			team,
			statuses: [],
			paths: namedPaths,
			board,
			notes,
			tasks: [entry("t-named-long", longGoal, bodyPath)],
		}).state;
		const hints = [notesFile(namedPaths, "w1"), namedPaths.board, bodyPath];
		for (const hint of hints) assert(named.includes(`read ${hint}`), `命名团队指路应指向 ${hint}：${named.slice(0, 400)}`);
		assert(!named.includes("read .pi/steward/board.md") && !named.includes("read .pi/steward/notes/w1.md"),
			"命名团队不应再给默认团队的相对路径");
		assert(existsSync(namedPaths.board) && readFileSync(namedPaths.board, "utf8") === board, "黑板指路文件应可读且是完整内容");
		assert(readFileSync(notesFile(namedPaths, "w1"), "utf8") === notes, "笔记指路文件应可读且是完整内容");
		assert(readFileSync(bodyPath, "utf8") === longGoal, "正文指路文件应可读且是完整内容");

		// 2) 默认团队：路径统一落在 `.pi/steward/teams/default/`（绝对路径前缀正确、内容可读）。
		ensureDirs(paths);
		writeBoard(paths, board);
		writeFileSync(notesFile(paths, "w1"), notes, "utf8");
		const defBody = taskBodyFile(paths, "t-def-long");
		mkdirSync(join(paths.root, "tasks"), { recursive: true });
		writeFileSync(defBody, longGoal, "utf8");
		assert(defBody.startsWith(paths.root) && defBody.includes(".pi/steward/teams/default/tasks/"), `默认团队正文路径应在 .pi/steward/teams/default/tasks 下：${defBody}`);
		const defState = buildMemberState({
			member: team.members.w1,
			team,
			statuses: [],
			paths,
			board,
			notes,
			tasks: [entry("t-def-long", longGoal, defBody)],
		}).state;
		for (const hint of [notesFile(paths, "w1"), paths.board, defBody]) {
			assert(defState.includes(`read ${hint}`), `默认团队指路应指向 ${hint}`);
			assert(existsSync(hint), `默认团队指路文件应存在：${hint}`);
		}

		// 2b) 隔离 checkout：指路必须是绝对路径，换个 cwd 也能打开（相对路径在 worktree 里会指错地方）。
		for (const hint of [notesFile(namedPaths, "w1"), namedPaths.board, bodyPath]) {
			assert(isAbsolute(hint), `指路必须是绝对路径才能在隔离 checkout 打开：${hint}`);
		}
		// 不用 process.chdir 验证：单测是多域名进程池，worker 的 cwd 一旦悬空（临时目录随后被删）
		// 会把后续跨进程域一起带红；绝对路径本身即保证任何 cwd 下都能打开。

		// 3) 账本里遗留的默认团队相对路径 + 本团队正文缺失：不得回退到默认团队的同 ID 正文，
		//    只保留 get_task 指路。旧三处写盘一直用本团队 paths.root，旧相对值本身就是指路 bug，
		//    靠它「救」会把 read 引到另一个团队的同序号正文（跨队串正文比不给指路更危险）。
		const legacyDir = join(dir, ".pi", "steward", "tasks");
		mkdirSync(legacyDir, { recursive: true });
		const legacyAbs = join(legacyDir, "t-legacy.md");
		writeFileSync(legacyAbs, longGoal, "utf8");
		// 默认团队同 ID 正文真实存在（正是旧回退会命中的那个文件），用来挡住跨队串正文回归。
		const defaultSameId = taskBodyFile(paths, "t-legacy");
		mkdirSync(join(paths.root, "tasks"), { recursive: true });
		writeFileSync(defaultSameId, longGoal, "utf8");
		rmSync(join(namedPaths.root, "tasks", "t-legacy.md"), { force: true });
		assert(taskBodyHint(namedPaths, "t-legacy") === undefined, "本团队正文缺失时不得派生指路路径");
		const legacyState = buildMemberState({
			member: team.members.w1,
			team,
			statuses: [],
			paths: namedPaths,
			tasks: [entry("t-legacy", longGoal, ".pi/steward/tasks/t-legacy.md")],
		}).state;
		assert(legacyState.includes('get_task({ taskId: "t-legacy" })'), `缺正文仍应给 get_task 指路：${legacyState.slice(0, 300)}`);
		assert(!legacyState.includes(`read ${legacyAbs}`) && !legacyState.includes(`read ${defaultSameId}`),
			`缺正文时不得给任何 read 指路（尤其不能指向默认团队同 ID 正文）：${legacyState.slice(0, 300)}`);
		assert(!legacyState.includes("read .pi/steward/tasks/t-legacy.md"), "不得把账本里的旧相对路径原样抛给用户");

		// 4) 派活 + 更新落盘也按团队派生：命名团队里长正文写在本团队目录，短工单不留任何 taskFile 文件。
		const rt = new StewardRuntime({ cwd: dir, teamName: "alpha", deliverToBoss: () => {} });
		rt.pool.runTask = async () => ({ status: "done", text: "ok" });
		const long = "命名团队派活长正文。".repeat(Math.ceil((MEMBER_TASK_MAX_CHARS + 400) / 10));
		const created = await rt.createTask("w1", long);
		const writePath = taskBodyFile(rt.paths, created.taskId);
		assert(existsSync(writePath) && readFileSync(writePath, "utf8") === long, `命名团队派活正文应落在 ${writePath}`);
		const rec = rt.assignedTasksOf("w1").find((item) => item.taskId === created.taskId);
		assert(rec?.taskFile === writePath, `账本应记绝对路径，实际 ${rec?.taskFile}`);
		const shortRes = await rt.createTask("w1", "短工单");
		const shortPath = taskBodyFile(namedPaths, shortRes.taskId);
		assert(!existsSync(shortPath), "短工单不应落盘正文文件");
		assert(!rt.assignedTasksOf("w1").find((item) => item.taskId === shortRes.taskId)?.taskFile, "短工单账本不应有 taskFile");
		const beforeUpdateIno = statSync(writePath).ino;
		const updated = await rt.updateTask("boss", created.taskId, { goal: `${long}补一句` });
		assert(updated.ok, `update_task 应成功：${JSON.stringify(updated)}`);
		assert(readFileSync(writePath, "utf8").includes("补一句"), "更新后长正文应写回同一团队目录");
		assert(statSync(writePath).ino !== beforeUpdateIno, "更新正文必须原子替换（换 inode），不能原地半写");
		assert(!existsSync(`${writePath}.${process.pid}.tmp`), "更新成功后不得残留临时文件");
		const updatedRec = rt.assignedTasksOf("w1").find((item) => item.taskId === created.taskId);
		assert(updatedRec?.taskFile === writePath, `更新长正文后账本应仍是本团队绝对路径，实际 ${updatedRec?.taskFile}`);
		assert(isAbsolute(updatedRec.taskFile), `账本正文路径必须是绝对路径：${updatedRec.taskFile}`);

		// 注入 rename 失败：旧正文逐字节不变，修改返回失败，且可重试；不能账本成功而文件还是旧文。
		const atomicBody = readFileSync(writePath, "utf8");
		const fsDefault = (await import("node:fs")).default;
		const { syncBuiltinESMExports } = await import("node:module");
		const originalRename = fsDefault.renameSync;
		let injected = false;
		fsDefault.renameSync = (from, to) => {
			if (String(to) === writePath) {
				injected = true;
				throw new Error("injected taskFile rename failure");
			}
			return originalRename(from, to);
		};
		syncBuiltinESMExports();
		let failed;
		try {
			failed = await rt.updateTask("boss", created.taskId, { goal: `${long}失败注入` });
		} finally {
			fsDefault.renameSync = originalRename;
			syncBuiltinESMExports();
		}
		assert(injected && failed.ok === false, `taskFile 原子替换失败必须让 update_task 失败：${JSON.stringify(failed)}`);
		assert(readFileSync(writePath, "utf8") === atomicBody, "原子替换失败必须保留旧正文逐字节不变");
		assert(!existsSync(`${writePath}.${process.pid}.tmp`), "原子替换失败后不得残留临时文件");
		const retried = await rt.updateTask("boss", created.taskId, { goal: `${long}重试成功` });
		assert(retried.ok && readFileSync(writePath, "utf8").includes("重试成功"), "故障恢复后更新应可重试");

		// 账本提交失败：正文与账本必须一起留在旧版本，回执不得成功；补偿仍在同一把锁内。
		const breakLedger = () => {
			const tmp = `${rt.paths.tasks}.${process.pid}.tmp`;
			rmSync(tmp, { recursive: true, force: true });
			mkdirSync(tmp, { recursive: true });
			return () => rmSync(tmp, { recursive: true, force: true });
		};
		const oldBody = readFileSync(writePath, "utf8");
		const oldText = rt.assignedTasksOf("w1").find((item) => item.taskId === created.taskId)?.text;
		const repairLong = breakLedger();
		const failedLong = await rt.updateTask("boss", created.taskId, { goal: `${long}账本失败长` });
		repairLong();
		assert(failedLong.ok === false, `账本写失败必须让 update_task 失败：${JSON.stringify(failedLong)}`);
		assert(readFileSync(writePath, "utf8") === oldBody, "长→长账本失败必须恢复旧正文逐字节不变");
		assert(rt.assignedTasksOf("w1").find((item) => item.taskId === created.taskId)?.text === oldText, "长→长账本失败必须保留旧账本正文");
		assert(!existsSync(`${writePath}.${process.pid}.tmp`), "长→长账本失败后不得残留正文临时文件");

		// 长→短：账本失败时旧账本仍引用旧正文，文件不能被提前 unlink；成功后旧文件清理。
		const repairShort = breakLedger();
		const failedShort = await rt.updateTask("boss", created.taskId, { goal: "短契约" });
		repairShort();
		assert(failedShort.ok === false, `长→短账本写失败必须失败：${JSON.stringify(failedShort)}`);
		assert(readFileSync(writePath, "utf8") === oldBody, "长→短账本失败必须保留旧正文文件");
		assert(rt.assignedTasksOf("w1").find((item) => item.taskId === created.taskId)?.taskFile === writePath, "长→短账本失败时旧账本必须仍指向旧正文");
		const shortOk = await rt.updateTask("boss", created.taskId, { goal: "短契约" });
		assert(shortOk.ok, `长→短成功路径应通过：${JSON.stringify(shortOk)}`);
		assert(!rt.assignedTasksOf("w1").find((item) => item.taskId === created.taskId)?.taskFile, "长→短成功后账本应删除 taskFile");
		assert(!existsSync(writePath), "长→短成功后旧正文文件应清理");

		// 原本无外置正文 → 长：账本失败不得留下偷跑的正文，成功后才可见。
		const plain = await rt.createTask("w1", "短任务");
		const plainPath = taskBodyFile(rt.paths, plain.taskId);
		assert(!existsSync(plainPath), "前置：短任务不应有外置正文");
		const repairPlain = breakLedger();
		const failedPlainLong = await rt.updateTask("boss", plain.taskId, { goal: `${long}无正文账本失败` });
		repairPlain();
		assert(failedPlainLong.ok === false, `无正文→长账本写失败必须失败：${JSON.stringify(failedPlainLong)}`);
		assert(!existsSync(plainPath), "无正文→长账本失败不得留下新正文");
		assert(rt.assignedTasksOf("w1").find((item) => item.taskId === plain.taskId)?.text === "短任务", "无正文→长账本失败必须保留短账本正文");
		const plainLongOk = await rt.updateTask("boss", plain.taskId, { goal: `${long}无正文成功` });
		assert(plainLongOk.ok && existsSync(plainPath), "无正文→长账本成功后正文应可见");

		// 账本是权威：正文文件被留成旧/错版本时，read 指路回退 get_task，不让成员按错文件取契约。
		const ledgerContract = rt.assignedTasksOf("w1").find((item) => item.taskId === plain.taskId)?.text;
		writeFileSync(plainPath, "过期正文\n", "utf8");
		assert(taskBodyHint(rt.paths, plain.taskId, ledgerContract) === undefined, "正文与账本不一致时必须撤销 read 指路");

		// 直属父任务指路：前台与 rack 共用同一契约——本团队派生路径且正文与账本一致；
		// 旧账本里跨团队的 taskFile 值一律不信。
		const parent = await rt.createTask("w1", long, undefined, undefined, { title: "父任务指路" });
		await rt.createTask("m_fix", "子任务", undefined, undefined, {
			title: "子任务",
			parentTaskId: parent.taskId,
		});
		const parentPath = taskBodyFile(rt.paths, parent.taskId);
		const parentText = rt.assignedTasksOf("w1").find((item) => item.taskId === parent.taskId)?.text;
		assert(existsSync(parentPath) && readFileSync(parentPath, "utf8") === parentText, "前置：父任务长正文应存在且与账本一致");
		const parentState = rt.memberContextOf("m_fix", false)?.state ?? "";
		assert(parentState.includes(`read ${parentPath}`), `前台父任务指路应指向本团队正文：${parentState.slice(0, 500)}`);
		const rackParent = readMemberTasksFromDisk(rt.paths.root, "m_fix", "manager", parent.taskId);
		assert(rackParent.includes(`任务文件：${parentPath}`), `rack 父任务指路应指向本团队正文：${rackParent.slice(0, 500)}`);

		// 把账本 taskFile 改成默认团队的同 ID 正文（内容故意正确），再让本团队正文错配；
		// 前台与 rack 都必须忽略旧值、且不提示错配文件。
		const wrongParentPath = taskBodyFile(paths, parent.taskId);
		mkdirSync(join(paths.root, "tasks"), { recursive: true });
		writeFileSync(wrongParentPath, parentText, "utf8");
		const parentLedger = readTaskLedger(rt.paths);
		const parentRow = parentLedger.get(parent.taskId);
		if (parentRow) parentRow.taskFile = wrongParentPath;
		writeTaskLedger(rt.paths, parentLedger);
		rt.tasks.reloadAssignedTasks(true);
		writeFileSync(parentPath, "过期父正文\n", "utf8");
		const mismatchState = rt.memberContextOf("m_fix", false)?.state ?? "";
		assert(!mismatchState.includes(`read ${parentPath}`) && !mismatchState.includes(`read ${wrongParentPath}`),
			`前台父正文错配时不得给任何 read 指路：${mismatchState.slice(0, 500)}`);
		const mismatchRack = readMemberTasksFromDisk(rt.paths.root, "m_fix", "manager", parent.taskId);
		assert(!mismatchRack.includes("任务文件："), `rack 父正文错配时不得给任务文件指路：${mismatchRack.slice(0, 500)}`);

		// 恢复正常正文后，两端都只认本团队派生路径，不认账本里默认团队的旧 taskFile。
		writeFileSync(parentPath, parentText, "utf8");
		const restoredState = rt.memberContextOf("m_fix", false)?.state ?? "";
		assert(restoredState.includes(`read ${parentPath}`) && !restoredState.includes(`read ${wrongParentPath}`),
			`恢复后前台应指回本团队正文：${restoredState.slice(0, 500)}`);
		const restoredRack = readMemberTasksFromDisk(rt.paths.root, "m_fix", "manager", parent.taskId);
		assert(restoredRack.includes(`任务文件：${parentPath}`) && !restoredRack.includes(wrongParentPath),
			`恢复后 rack 应指回本团队正文：${restoredRack.slice(0, 500)}`);

		// 5) 旧 `.steward/teams/default/` 布局：路径由 projectStewardRoot 决定，指路必须跟着旧目录走。
		const legacyRoot = mkdtempSync(join(tmpdir(), "steward-tm-legacyroot-"));
		try {
			mkdirSync(join(legacyRoot, ".steward/teams/default"), { recursive: true });
			writeFileSync(join(legacyRoot, ".steward/teams/default/team.json"), JSON.stringify({ version: 1, members: {} }), "utf8");
			const legacyPaths = stewardPaths(legacyRoot, "default");
			assert(legacyPaths.root === join(legacyRoot, ".steward/teams/default"), `旧布局应继续落在 .steward/teams/default：${legacyPaths.root}`);
			assert(legacyPaths.board === join(legacyRoot, ".steward/teams/default", "board.md"), `旧布局黑板路径应在 .steward/teams/default 下：${legacyPaths.board}`);
			const legacyHint = buildMemberState({
				member: team.members.w1,
				team,
				statuses: [],
				paths: legacyPaths,
				board,
				tasks: [],
			}).state;
			assert(legacyHint.includes(`read ${legacyPaths.board}`) && !legacyHint.includes("read .pi/steward/board.md"),
				`旧 .steward 布局应给旧目录真实路径：${legacyHint.slice(0, 200)}`);
		} finally {
			rmSync(legacyRoot, { recursive: true, force: true });
		}
		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("task-model/task-tree-and-title：三级任务树自动继承、显式 parentTaskId 校验、≤20 字 title 与历史/指标持久化", async () => {
	const { normalizeTaskTitle, deriveTaskTitle } = await load("workflow/brief.js");
	const { readTaskHistory } = await load("workflow/task-history.js");
	const { readTaskMetrics } = await load("workflow/metrics.js");
	const { readTaskLedger } = await load("workflow/task-store.js");

	assert(normalizeTaskTitle("  重构缓存模块  ") === "重构缓存模块", "title 应去除首尾空白");
	const clampedTitle = normalizeTaskTitle("一二三四五六七八九十一二三四五六七八九十超长");
	assert([...clampedTitle].length === 20 && clampedTitle.endsWith("…"), "超长 title 应按码点截断至 20 字并以省略号标记，不能静默腰斩");
	assert(deriveTaskTitle(undefined, "修好登录态刷新边界问题并补充完整集成回归测试").length <= 20, "缺省 title 应从 goal 自动派生 ≤20 字");

	const dir = mkdtempSync(join(tmpdir(), "steward-task-tree-"));
	try {
		const { paths } = buildSampleTeam(dir);
		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
		rt.pool.runTask = async () => ({ status: "done", text: "交付完成" });
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.setContext = async () => {};
		try {
			// 1) boss 建根任务（带 title）
			const root = await rt.createTask("boss", "完成缓存架构整体升级并验收", undefined, undefined, {
				title: "缓存架构整体升级",
			});
			assert(root.title === "缓存架构整体升级" && root.rootTaskId === root.taskId && !root.parentTaskId, `根任务树元数据错误：${JSON.stringify(root)}`);

			// 2) boss 派一级任务给 m_fix（省略 parentTaskId，自动挂到 boss 当前根任务）
			const l1 = await rt.createTask("m_fix", "统筹缓存层拆分与压测", "boss", undefined, {
				title: "缓存层拆分统筹",
			});
			assert(l1.parentTaskId === root.taskId && l1.rootTaskId === root.taskId, `一级任务应自动继承根任务：${JSON.stringify(l1)}`);

			// 3) m_fix 派二级子任务给 w1（省略 parentTaskId，自动挂到 m_fix 当前激活任务）
			const l2 = await rt.createTask("w1", "实现分段锁淘汰策略并补单测", "m_fix", undefined, {
				title: "实现分段锁淘汰策略并补齐全部并发单测回归用例验证",
			});
			assert([...l2.title].length === 20, `超长 title 应自动裁剪到 20 字，实际：${l2.title}`);
			assert(l2.parentTaskId === l1.taskId && l2.rootTaskId === root.taskId, `二级子任务应继承 l1 为父、root 为根：${JSON.stringify(l2)}`);

			// 4) 账本与 inFlightTasks 同步携带 title / parentTaskId / rootTaskId
			const ledger = readTaskLedger(paths);
			assert(ledger.get(l2.taskId)?.parentTaskId === l1.taskId && ledger.get(l2.taskId)?.rootTaskId === root.taskId, "tasks.json 应持久化父子与根任务 ID");
			const inflight = rt.inFlightTasks();
			const l2Flight = inflight.find((t) => t.taskId === l2.taskId);
			assert(l2Flight?.parentTaskId === l1.taskId && l2Flight?.rootTaskId === root.taskId && l2Flight?.title === l2.title, `inFlightTasks 应含完整树元数据：${JSON.stringify(l2Flight)}`);

			// 5) update_task 支持局部修改 title
			const upd = await rt.updateTask("m_fix", l2.taskId, { title: "分段锁淘汰与单测" });
			assert(upd.ok && readTaskLedger(paths).get(l2.taskId)?.title === "分段锁淘汰与单测", `update_task 应更新 title：${JSON.stringify(upd)}`);

			// 6) 非法跨人挂接父任务被拒绝
			let crossErr = "";
			try {
				await rt.createTask("w1", "越权挂接测试", "m_fix", undefined, { parentTaskId: root.taskId });
			} catch (err) {
				crossErr = err.message;
			}
			assert(crossErr.includes("不属于你名下"), `主管不得把子任务挂在非本人名下的父任务下：${crossErr}`);

			// 7) 结单后 history 与 metrics 均保留 title / parentTaskId / rootTaskId
			await rt.settlePending(3000);
			const fin = await rt.finishTask("m_fix", l2.taskId, { outcome: "done", summary: "分段锁已落地" });
			assert(fin.ok, `结单应成功：${fin.message}`);
			const hist = readTaskHistory(paths).find((h) => h.taskId === l2.taskId);
			assert(
				hist?.title === "分段锁淘汰与单测" && hist?.parentTaskId === l1.taskId && hist?.rootTaskId === root.taskId,
				`task-history.jsonl 应保留 title 与父/根任务 ID：${JSON.stringify(hist)}`,
			);
			const metric = readTaskMetrics(paths).find((m) => m.taskId === l2.taskId);
			assert(
				metric?.parentTaskId === l1.taskId && metric?.rootTaskId === root.taskId,
				`metrics.jsonl 应保留父/根任务 ID：${JSON.stringify(metric)}`,
			);
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("task-model/parent-default-ambiguity：多活跃父单必须显式指定，排队候选同样拒绝歧义且失败无副作用", async () => {
	const { readTaskLedger } = await load("workflow/task-store.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-parent-ambiguity-"));
	try {
		const { paths } = buildSampleTeam(dir);
		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
		// 让父单保持 active，避免 runTask 立刻完成把第一条父单推进 pending_review。
		rt.pool.runTask = async () => new Promise(() => {});
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.setContext = async () => {};
		try {
			// 1) boss 入口：两条活跃根单并存时，省略 parentTaskId 必须拒绝而不是静默挂到最新一条。
			const rootA = await rt.createTask("boss", "根目标 A");
			const rootB = await rt.createTask("boss", "根目标 B");
			const ledgerBeforeBoss = [...readTaskLedger(paths).keys()].sort().join("|");
			const pendingBeforeBoss = rt.pending.size;
			const worktreesBeforeBoss = rt.worktreeList().length;
			let bossErr = "";
			try {
				await rt.createTask("w1", "歧义子单", "boss");
			} catch (error) {
				bossErr = error.message;
			}
			assert(/多个活跃父任务/.test(bossErr), `boss 多活跃根单应拒绝歧义，实际：${JSON.stringify(bossErr)}`);
			assert(bossErr.includes(rootA.taskId) && bossErr.includes(rootB.taskId), `歧义报错应列出两个候选：${bossErr}`);
			assert([...readTaskLedger(paths).keys()].sort().join("|") === ledgerBeforeBoss, "歧义拒绝不得写任务账本");
			assert(rt.pending.size === pendingBeforeBoss, "歧义拒绝不得留下 pending 回合");
			assert(rt.worktreeList().length === worktreesBeforeBoss, "歧义拒绝不得分配 worktree");

			// 2) manager 入口：名下两条活跃父单并存时同样拒绝；显式指定后父链与下游结单门禁仍按指定父单生效。
			const root = await rt.createTask("boss", "根目标 C");
			const parentA = await rt.createTask("m_fix", "父单 A", "boss", undefined, { parentTaskId: root.taskId });
			const parentB = await rt.createTask("m_fix", "父单 B", "boss", undefined, { parentTaskId: root.taskId });
			const managerLedger = readTaskLedger(paths);
			assert(
				parentA.parentTaskId === root.taskId && parentB.parentTaskId === root.taskId &&
					managerLedger.get(parentA.taskId)?.state === "active" && managerLedger.get(parentB.taskId)?.state === "active",
				`应稳定构造两条活跃 manager 父单：${JSON.stringify({ parentA, parentB, stateA: managerLedger.get(parentA.taskId)?.state, stateB: managerLedger.get(parentB.taskId)?.state })}`,
			);
			const ledgerBeforeManager = [...readTaskLedger(paths).keys()].sort().join("|");
			const pendingBeforeManager = rt.pending.size;
			const worktreesBeforeManager = rt.worktreeList().length;
			let managerErr = "";
			try {
				await rt.createTask("w1", "歧义子单", "m_fix");
			} catch (error) {
				managerErr = error.message;
			}
			assert(/多个活跃父任务/.test(managerErr), `manager 多活跃父单应拒绝歧义，实际：${JSON.stringify(managerErr)}`);
			assert(managerErr.includes(parentA.taskId) && managerErr.includes(parentB.taskId), `歧义报错应列出两个候选：${managerErr}`);
			assert([...readTaskLedger(paths).keys()].sort().join("|") === ledgerBeforeManager && rt.pending.size === pendingBeforeManager, "manager 歧义拒绝不得写账本或 pending");
			assert(rt.worktreeList().length === worktreesBeforeManager, "manager 歧义拒绝不得分配 worktree");

			const child = await rt.createTask("w1", "显式挂到父单 A", "m_fix", undefined, { parentTaskId: parentA.taskId });
			assert(child.parentTaskId === parentA.taskId && child.rootTaskId === root.taskId, `显式父链应保持：${JSON.stringify(child)}`);
			const blockedFinish = await rt.finishTask("boss", parentA.taskId, { outcome: "done" });
			assert(!blockedFinish.ok && blockedFinish.message.includes(child.taskId), `指定父单仍须被未结子单卡住结单：${blockedFinish.message}`);

			// 3) resolver 语义：活跃优先于排队；唯一候选自动挂载；无活跃时唯一排队回退；多个排队同样拒绝。
			const row = (taskId, state, createdAt, target = "m_fix") => ({ taskId, target, state, createdAt, rootTaskId: taskId });
			const lineage = (tasks, explicitParentId) => rt.tasks.resolveTaskLineage("child", "m_fix", false, explicitParentId, tasks);
			assert(lineage(new Map()).rootTaskId === "child", "无候选时应把自身作为根单");
			assert(lineage(new Map([["q1", row("q1", "queued", 1)]])).parentTaskId === "q1", "唯一排队父单应自动回退挂载");
			assert(lineage(new Map([["a1", row("a1", "active", 1)], ["q1", row("q1", "queued", 2)]])).parentTaskId === "a1", "活跃父单应优先于更新的排队父单");
			assert(lineage(new Map([["a1", row("a1", "active", 1)], ["a2", row("a2", "active", 2)]]), "a1").parentTaskId === "a1", "显式指定应越过活跃歧义按旧父链挂接");
			await assertRejects(
				async () => lineage(new Map([["a1", row("a1", "active", 1)], ["a2", row("a2", "active", 2)]])),
				/多个活跃父任务/,
				"两个活跃候选不得静默选最新（含旧父链模式）",
			);
			await assertRejects(
				async () => lineage(new Map([["q1", row("q1", "queued", 1)], ["q2", row("q2", "queued", 2)]])),
				/多个排队父任务/,
				"没有活跃父单时多个排队候选也不得静默选最新",
			);
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("task-model/member-parent-visibility：成员注入块先己后父只露 1 层标题，get_task 仅可查直属父任务且禁越级/跨兄弟", async () => {
	const { readMemberTasksFromDisk } = await load("rack/member-tasks.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-parent-vis-"));
	try {
		const { paths } = buildSampleTeam(dir);
		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
		rt.pool.runTask = async () => new Promise(() => {});
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.setContext = async () => {};
		try {
			const root = await rt.createTask("boss", "顶层战略目标：重构全仓缓存与存储引擎", undefined, undefined, {
				title: "重构全仓缓存引擎",
			});
			const l1 = await rt.createTask("m_fix", "统筹修复部完成缓存淘汰算法与单测验证", "boss", undefined, {
				title: "缓存淘汰算法统筹",
			});
			const l2 = await rt.createTask("w1", "实现分段锁 LRU 淘汰与并发测试", "m_fix", undefined, {
				title: "实现分段锁LRU淘汰",
			});
			const sibling = await rt.createTask("w2", "编写缓存监控指标采集逻辑", "m_fix", undefined, {
				title: "编写缓存监控指标",
			});

			// 1) 成员注入块：先展示自己的任务正文，再在下方附 1 行直属上级任务标题；不暴露祖父或兄弟任务
			const w1Block = rt.memberContextOf("w1", false)?.state ?? "";
			const ownIdx = w1Block.indexOf("实现分段锁 LRU 淘汰与并发测试");
			const parentIdx = w1Block.indexOf(`上级任务: ${l1.taskId} · 缓存淘汰算法统筹`);
			assert(ownIdx > 0 && parentIdx > ownIdx, `成员块应先展示自己的任务再展示上级任务标题：\n${w1Block}`);
			assert(!w1Block.includes(root.taskId) && !w1Block.includes("顶层战略目标"), `成员块不得泄露祖父根任务：\n${w1Block}`);
			assert(!w1Block.includes(sibling.taskId) && !w1Block.includes("缓存监控指标"), `成员块不得泄露兄弟任务：\n${w1Block}`);

			// 2) 成员 get_task：列表带 parent=，按 taskId 可读自身与直属父任务（含完整正文），拒读祖父与兄弟任务
			const overview = readMemberTasksFromDisk(paths.root, "w1", "worker");
			assert(overview.includes(`parent=${l1.taskId}`) && overview.includes("实现分段锁LRU淘汰"), `成员 get_task 列表应含 parent 与 title：\n${overview}`);

			const ownDetail = readMemberTasksFromDisk(paths.root, "w1", "worker", l2.taskId);
			assert(ownDetail.includes("标题：实现分段锁LRU淘汰") && ownDetail.includes(`上级任务：${l1.taskId} · 缓存淘汰算法统筹`), `自身详情应带标题与上级任务：\n${ownDetail}`);

			const parentDetail = readMemberTasksFromDisk(paths.root, "w1", "worker", l1.taskId);
			assert(
				parentDetail.includes(`[PARENT TASK ${l1.taskId}]`) && parentDetail.includes("统筹修复部完成缓存淘汰算法与单测验证"),
				`成员按 taskId 应可只读查看直属父任务全文：\n${parentDetail}`,
			);

			const grandParentRefused = readMemberTasksFromDisk(paths.root, "w1", "worker", root.taskId);
			assert(grandParentRefused.includes("找不到你可以查看"), `成员不得越级读取祖父任务：${grandParentRefused}`);

			const siblingRefused = readMemberTasksFromDisk(paths.root, "w1", "worker", sibling.taskId);
			assert(siblingRefused.includes("找不到你可以查看"), `成员不得读取兄弟子任务：${siblingRefused}`);

			// 3) 名下仍有未结子单时，父任务不能直接结为 done；若父任务取消进入 task-history.jsonl，仍在途的子任务执行人依然能查到直属父任务
			const blockedDone = await rt.finishTask("boss", l1.taskId, { outcome: "done", summary: "统筹阶段已收口" });
			assert(!blockedDone.ok && blockedDone.message.includes(l2.taskId), `有未结子单时父任务不得直接结为 done：${blockedDone.message}`);
			const cancelledParent = await rt.finishTask("boss", l1.taskId, { outcome: "cancelled", summary: "统筹阶段已收口" });
			assert(cancelledParent.ok, `取消父任务应成功：${cancelledParent.message}`);
			const closedParentDetail = readMemberTasksFromDisk(paths.root, "w1", "worker", l1.taskId);
			assert(
				closedParentDetail.includes(`[PARENT TASK ${l1.taskId}]`) && closedParentDetail.includes("已结单 cancelled") && closedParentDetail.includes("统筹阶段已收口"),
				`父任务结单后成员仍应可查阅直属父任务历史：\n${closedParentDetail}`,
			);
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("task-model/rework-task-decoupled：talk 纯净化绝不误激活单条 pending_review，rework_task 显式打回并重挂 worktree", async () => {
	const { createReworkTaskTool } = await load("tools/boss/rework-task.js");
	const { createMemberReworkTaskTool } = await load("tools/member/rework-task.js");
	const { authorize } = await load("team/authz.js");

	const dir = initGitRepo("steward-rework-decoupled-");
	try {
		buildSampleTeam(dir);
		const rt = new StewardRuntime({ cwd: dir, sessionId: "sess-rework-decoupled", deliverToBoss: () => {} });
		const inserts = [];
		let runs = 0;
		const observedDirs = [];
		rt.pool.insert = async (name, text) => {
			inserts.push({ name, text });
			return "";
		};
		rt.pool.say = async () => {};
		rt.pool.runTask = async (name, prompt) => {
			runs += 1;
			observedDirs.push({ runs, dir: rt.pool.memberDir(name), prompt });
			return { status: "done", text: `第 ${runs} 轮完成` };
		};

		// 权限校验：仅 boss 与原派活部长可 rework_task
		assert(authorize(rt.team, { from: "boss", action: "rework_task", assigner: "m_fix" }).ok, "boss 应可 rework_task");
		assert(authorize(rt.team, { from: "m_fix", action: "rework_task", assigner: "m_fix" }).ok, "原派活部长应可 rework_task");
		assert(!authorize(rt.team, { from: "m_rev", action: "rework_task", assigner: "m_fix" }).ok, "非派活部长不得 rework_task");
		assert(!authorize(rt.team, { from: "w1", action: "rework_task", assigner: "w1" }).ok, "普通成员不得 rework_task");

		const bossRoot = await rt.createTask("boss", "顶层根任务");
		const t1 = await rt.createTask("w1", "修复边界分支", undefined, undefined, { isolate: true });
		await rt.settlePending(3000);
		const wt = rt.worktreeOf(t1.taskId);
		assert(wt && rt.assignedTasksOf("w1")[0]?.state === "pending_review", "前置：隔离单应进入 pending_review");

		// 1) 验收前用 talk 询问事实（无论是否传 taskId）：绝不能把 pending_review 翻成 active，也不重跑、不切 worktree。
		const ask1 = await rt.sendTalk("boss", "w1", "你改动的边界条件具体在哪一行？");
		const ask2 = await rt.sendTalk("boss", "w1", "顺便确认下缓存失效分支测过没？", t1.taskId);
		assert(ask1.ok && ask2.ok, `纯 talk 应均成功：${JSON.stringify([ask1, ask2])}`);
		assert(runs === 1, `纯 talk 不得触发返工重跑，实际 runs=${runs}`);
		assert(rt.assignedTasksOf("w1")[0]?.state === "pending_review", "纯 talk 后工单必须保持 pending_review");
		assert(rt.pool.memberDir("w1") === undefined, "纯 talk 不得重挂隔离 worktree");
		assert(inserts.length === 2 && inserts[1].text.includes(`(task ${t1.taskId})`), "带 taskId 的纯 talk 仅作上下文标注");

		// 2) Boss 工具与 Member 工具校验：拒绝 boss 根任务，正常任务显式打回并切回原 worktree。
		const bossTool = createReworkTaskTool(() => rt);
		assert(bossTool.exposure === "model-only", "boss rework_task 须声明 model-only");
		const rootRefused = await bossTool.execute("rw-root", { taskId: bossRoot.taskId, text: "重做" }, undefined, undefined, { cwd: dir });
		assert(rootRefused.isError && rootRefused.content[0].text.includes("根任务"), `不得对 boss 根任务调 rework_task：${JSON.stringify(rootRefused)}`);

		const rwRes = await bossTool.execute("rw-1", { taskId: t1.taskId, text: "补齐空数组边界单测" }, undefined, undefined, { cwd: dir });
		assert(!rwRes.isError && rwRes.details?.status === "reworked", `rework_task 应成功打回：${JSON.stringify(rwRes)}`);
		await rt.settlePending(3000);
		assert(runs === 2 && observedDirs[1]?.dir === wt.path, `rework_task 必须切回原 worktree 执行：${JSON.stringify(observedDirs)}`);
		assert(
			observedDirs[1]?.prompt.includes("get_task") && !observedDirs[1]?.prompt.includes("补齐空数组边界单测"),
			`起跑提示必须指向最新契约、不重贴旧返工正文：${observedDirs[1]?.prompt}`,
		);

		// 3) Manager 侧工具发出 rework_task 事件帧
		const emitted = [];
		const mgrTool = createMemberReworkTaskTool(1, (ev) => { emitted.push(ev); return true; });
		assert(mgrTool.exposure === "model-only", "member rework_task 须声明 model-only");
		const mgrRes = await mgrTool.execute("rw-m1", { taskId: t1.taskId, text: "补齐日志断言" });
		assert(!mgrRes.isError && emitted.length === 1 && emitted[0].kind === "rework_task" && emitted[0].taskId === t1.taskId, `部长工具应发出 rework_task 帧：${JSON.stringify(emitted)}`);

		await rt.stopAndWait();
		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("task-model/contracts-symmetry：note 统一默认追加、wait 双侧描述准确、boss plan 支持多根任务 taskId", async () => {
	const { createNoteTool: createBossNoteTool } = await load("tools/boss/note.js");
	const { createNoteTool: createMemberNoteTool } = await load("tools/member/note.js");
	const { createWaitTool } = await load("tools/wait.js");
	const { createPlanTool: createBossPlanTool } = await load("tools/boss/plan.js");

	// 1) wait 工具参数描述：Boss 侧不能谎称 tasks「仅 manager 生效」
	const bossWait = createWaitTool("boss", () => undefined);
	const memberWait = createWaitTool("member", () => undefined);
	const bossTasksDesc = bossWait.parameters.properties.tasks.description ?? "";
	const memberTasksDesc = memberWait.parameters.properties.tasks.description ?? "";
	assert(!bossTasksDesc.includes("仅 manager 生效") && bossTasksDesc.includes('mode="all"'), `boss wait tasks 描述应准确：${bossTasksDesc}`);
	assert(memberTasksDesc.includes("仅 manager 生效") && memberTasksDesc.includes('mode="all"'), `member wait tasks 描述应准确：${memberTasksDesc}`);

	// 2) note 工具双侧核心参数统一为 target/text，Boss 默认 append 不覆写、传 replace 才整份覆写
	const dir = mkdtempSync(join(tmpdir(), "steward-contracts-sym-"));
	try {
		buildSampleTeam(dir);
		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		rt.pool.setContext = async () => {};
		const bossNote = createBossNoteTool(() => rt);
		const memberNote = createMemberNoteTool(1, () => true);
		assert("target" in bossNote.parameters.properties && "text" in bossNote.parameters.properties && "mode" in bossNote.parameters.properties, "boss note 参数应为 target/text/mode");
		assert("target" in memberNote.parameters.properties && "text" in memberNote.parameters.properties, "member note 参数应为 target/text");

		const ctx = { cwd: dir };
		const n1 = await bossNote.execute("n1", { target: "w1", text: "第一条交接背景" }, undefined, undefined, ctx);
		const n2 = await bossNote.execute("n2", { target: "w1", text: "第二条补充风险" }, undefined, undefined, ctx);
		assert(!n1.isError && !n2.isError, `boss note 默认追加应成功：${JSON.stringify([n1, n2])}`);
		const appended = rt.readNotes("w1") ?? "";
		assert(appended.includes("第一条交接背景") && appended.includes("第二条补充风险") && appended.includes("—— boss"), `boss note 默认应带署名追加而不覆写：\n${appended}`);

		const n3 = await bossNote.execute("n3", { target: "w1", text: "全新覆写正文", mode: "replace" }, undefined, undefined, ctx);
		assert(!n3.isError, `boss note replace 应成功：${JSON.stringify(n3)}`);
		assert(rt.readNotes("w1") === "全新覆写正文", `mode=replace 应整份覆写：${rt.readNotes("w1")}`);

		// 3) boss plan 支持显式 taskId 为多根任务分别维护 plan
		const bossPlan = createBossPlanTool(() => rt);
		assert("taskId" in bossPlan.parameters.properties, "boss plan 参数必须包含 taskId");
		const r1 = await rt.createTask("boss", "根任务 A");
		const r2 = await rt.createTask("boss", "根任务 B");
		const p1 = await bossPlan.execute(
			"p1",
			{
				taskId: r1.taskId,
				steps: [
					{ title: "完成 A 的第一步", status: "in_progress" },
					{ title: "完成 A 的第二步", status: "pending" },
				],
			},
			undefined,
			undefined,
			ctx,
		);
		const p2 = await bossPlan.execute(
			"p2",
			{
				taskId: r2.taskId,
				steps: [
					{ title: "完成 B 的第一步", status: "done" },
					{ title: "完成 B 的第二步", status: "in_progress" },
				],
			},
			undefined,
			undefined,
			ctx,
		);
		assert(!p1.isError && p1.details?.taskId === r1.taskId, `r1 plan 应绑定到 r1：${JSON.stringify(p1)}`);
		assert(!p2.isError && p2.details?.taskId === r2.taskId, `r2 plan 应绑定到 r2：${JSON.stringify(p2)}`);
		assert(rt.assignedTasks.get(r1.taskId)?.plan?.steps[0]?.title === "完成 A 的第一步", "r1 的 plan 不应被 r2 覆盖");
		assert(rt.assignedTasks.get(r2.taskId)?.plan?.steps[1]?.title === "完成 B 的第二步", "r2 应独立持有自己的 plan");

		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("task-model/two-phase-finish：finishTask 先中止回合再删活账本（await 期间零蒸发、防重入），settleTaskOutcome 单锁原子落报告与 metricStatus", async () => {
	const { readTaskLedger } = await load("workflow/task-store.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-two-phase-finish-"));
	try {
		const { paths } = buildSampleTeam(dir);
		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
		rt.pool.say = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.setContext = async () => {};
		const started = Promise.withResolvers();
		const allowAbortDone = Promise.withResolvers();
		let sawLiveRowDuringAbort = false;
		let reentryRefused = false;
		rt.pool.runTask = async (_name, _text, _opts, signal) => {
			started.resolve();
			await new Promise((resolve) => {
				if (signal?.aborted) resolve();
				else signal?.addEventListener("abort", resolve, { once: true });
			});
			await allowAbortDone.promise;
			return { status: "failed", text: "", error: "aborted" };
		};
		rt.pool.abort = async () => {};
		try {
			const created = await rt.createTask("w1", "两阶段取消防蒸发验证", "boss");
			await started.promise;

			// 发起 cancelled 结单：阶段 1 正在 await taskPromise 期间，tasks.json 必须仍保留活行，且同进程重入被拦
			const finishing = rt.finishTask("boss", created.taskId, { outcome: "cancelled", summary: "中断测试" });
			await new Promise((resolve) => setTimeout(resolve, 20));
			sawLiveRowDuringAbort = readTaskLedger(paths).has(created.taskId);
			const dup = await rt.finishTask("boss", created.taskId, { outcome: "cancelled" });
			reentryRefused = !dup.ok && dup.message.includes("正在结单中");
			allowAbortDone.resolve();

			const done = await finishing;
			assert(sawLiveRowDuringAbort, "阶段 1 await abort 期间，tasks.json 活行必须仍在（零蒸发窗口）");
			assert(reentryRefused, "同进程并发二次 finishTask 应被防重入集合拦截");
			assert(done.ok, `两阶段取消应成功：${done.message}`);
			assert(!readTaskLedger(paths).has(created.taskId), "阶段 2 提交后活行应从 tasks.json 移除");
			assert(existsSync(created.reportPath), "阶段 2 同锁内应已落盘终版报告");

			// 验证 settleTaskOutcome 单锁内同时写入 metricStatus 与报告文件
			rt.pool.runTask = async () => ({ status: "done", text: "结论：单锁原子结算完成" });
			const t2 = await rt.createTask("w1", "单锁结算验证", "boss");
			await rt.settlePending(3000);
			const settledRow = readTaskLedger(paths).get(t2.taskId);
			assert(settledRow?.state === "pending_review" && settledRow?.metricStatus === "done", `应单锁一次写入 pending_review 与 metricStatus=done：${JSON.stringify(settledRow)}`);
			assert(existsSync(t2.reportPath) && readFileSync(t2.reportPath, "utf8").includes("单锁原子结算完成"), "报告应在同锁内落盘");
		} finally {
			allowAbortDone.resolve();
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("task-model/ancestry-guard：超窗/压缩后/账本读失败恢复三类场景下顶层单结单都必须被拦住", async () => {
	const { appendTaskHistory, readTaskHistory, readTaskHistoryAll } = await load("workflow/task-history.js");
	const makeTree = async (dir) => {
		const { paths } = buildSampleTeam(dir);
		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
		rt.pool.runTask = async () => ({ status: "done", text: "结论：子单交付完成" });
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.setContext = async () => {};
		// boss 根 R ← m_rev 顶层单 M1 ← m_fix 中间单 M2（结单进历史）← 活跃孙单 C
		const root = await rt.createTask("boss", "根任务：守卫验证");
		const m1 = await rt.createTask("m_rev", "顶层单：审查部收口", "boss");
		const m2 = await rt.createTask("m_fix", "中间单：修复部实现", "m_rev");
		await rt.settlePending(3000);
		const m2Fin = await rt.finishTask("m_rev", m2.taskId, { outcome: "done", summary: "中间单已完成" });
		assert(m2Fin.ok, `中间单应能正常结单：${m2Fin.message}`);
		const c = await rt.createTask("w1", "孙单：回归复测", "m_fix", undefined, { parentTaskId: m2.taskId });
		await rt.settlePending(3000);
		return { rt, paths, root, m1, m2, c };
	};
	const filler = (paths, from, to) => {
		const now = Date.now();
		for (let i = from; i < to; i += 1) {
			appendTaskHistory(paths, {
				version: 1,
				taskId: `fill-${i}`,
				assigner: "boss",
				assignerLabel: "boss",
				target: "w2",
				targetLabel: "阿青",
				department: "修复部",
				text: "历史填充记录",
				outcome: "done",
				createdAt: now,
				finishedAt: now,
				durationMs: 0,
				closedBy: "boss",
				closedByLabel: "boss",
			});
		}
	};
	const assertBlocked = async (rt, m1, c, scene) => {
		const fin = await rt.finishTask("boss", m1.taskId, { outcome: "done", summary: "顶层单收口" });
		assert(!fin.ok && fin.message.includes("未结子工单"), `${scene}：孙单仍在途时顶层单必须被拦住：${JSON.stringify(fin)}`);
		assert(rt.assignedTasks.has(c.taskId), `${scene}：拦结单后孙单必须仍在活账本里`);
	};
	// 场景 1：历史 520 条（未达 600 压缩阈值），中间父单被挤出最近 500 条读取窗口
	const d1 = mkdtempSync(join(tmpdir(), "steward-guard-window-"));
	try {
		const { rt, paths, m1, m2, c } = await makeTree(d1);
		try {
			filler(paths, 0, 520);
			assert(!readTaskHistory(paths, 500).some((h) => h.taskId === m2.taskId), "构造前提：中间单在最近 500 条窗口之外");
			assert(!readTaskHistory(paths).some((h) => h.taskId === m2.taskId), "构造前提：展示窗口（最近 200 条）也看不到中间单");
			await assertBlocked(rt, m1, c, "超窗场景");
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(d1, { recursive: true, force: true });
	}
	// 场景 2：追加越过 600 行触发落盘压缩，仍被活跃父链引用的中间父单必须活下来
	const d2 = mkdtempSync(join(tmpdir(), "steward-guard-compact-"));
	try {
		const { rt, paths, m1, m2, c } = await makeTree(d2);
		try {
			filler(paths, 0, 601);
			assert(!readTaskHistoryAll(paths).some((h) => h.taskId === "fill-0"), "压缩后窗口外普通历史应被裁掉");
			assert(readTaskHistoryAll(paths).some((h) => h.taskId === m2.taskId), "压缩后中间父单必须留在盘上");
			await assertBlocked(rt, m1, c, "压缩后场景");
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(d2, { recursive: true, force: true });
	}
	// 场景 3：账本短时不可读时不得压缩（否则父单被裁 + 恢复后拦不住）；恢复后下一轮压缩仍保留父单
	const d3 = mkdtempSync(join(tmpdir(), "steward-guard-ledger-"));
	try {
		const { rt, paths, m1, m2, c } = await makeTree(d3);
		try {
			const original = readFileSync(paths.tasks, "utf8");
			writeFileSync(paths.tasks, "{ 无法读取", "utf8");
			filler(paths, 0, 600);
			assert(readTaskHistoryAll(paths).some((h) => h.taskId === m2.taskId), "账本不可读期间中间父单不得被裁掉");
			assert(readTaskHistoryAll(paths).some((h) => h.taskId === "fill-0"), "账本不可读期间必须保守跳过裁剪");
			writeFileSync(paths.tasks, original, "utf8");
			filler(paths, 600, 601);
			assert(!readTaskHistoryAll(paths).some((h) => h.taskId === "fill-0"), "账本恢复后应恢复压缩");
			assert(readTaskHistoryAll(paths).some((h) => h.taskId === m2.taskId), "账本恢复后压缩仍须保留中间父单");
			await assertBlocked(rt, m1, c, "读失败恢复场景");
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(d3, { recursive: true, force: true });
	}
});

await check(
	"task-model/ancestry-guard-readfail：历史读失败不得放行结单、rootTaskId 短路不再限定 boss 根单",
	async () => {
		const buildTree = async (prefix) => {
			const dir = mkdtempSync(join(tmpdir(), prefix));
			const { paths } = buildSampleTeam(dir);
			const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
			rt.pool.runTask = async () => ({ status: "done", text: "结论：子单交付完成" });
			rt.pool.insert = async () => "";
			rt.pool.say = async () => {};
			rt.pool.setContext = async () => {};
			return { dir, paths, rt };
		};
		// 场景 1：父链只在历史里，历史文件被目录占位（EISDIR）⇒ 结单必须失败而不是 ok:true
		const a = await buildTree("steward-readfail-eisdir-");
		try {
			await a.rt.createTask("boss", "根任务：读失败守卫");
			const m1 = await a.rt.createTask("m_rev", "顶层单：审查部收口", "boss");
			const m2 = await a.rt.createTask("m_fix", "中间单：修复部实现", "m_rev");
			await a.rt.settlePending(3000);
			const m2Fin = await a.rt.finishTask("m_rev", m2.taskId, { outcome: "done", summary: "中间单已完成" });
			assert(m2Fin.ok, `中间单应能正常结单：${m2Fin.message}`);
			const c = await a.rt.createTask("w1", "孙单：回归复测", "m_fix", undefined, { parentTaskId: m2.taskId });
			await a.rt.settlePending(3000);
			rmSync(a.paths.taskHistory, { force: true });
			mkdirSync(a.paths.taskHistory, { recursive: true });
			writeFileSync(join(a.paths.taskHistory, "sentinel"), "x");
			const fin = await a.rt.finishTask("boss", m1.taskId, { outcome: "done", summary: "顶层单收口" });
			assert(!fin.ok, `历史读失败时结单必须被拒绝：${JSON.stringify(fin)}`);
			assert(String(fin.message).includes("任务历史"), `读失败回执必须点明历史读取问题：${fin.message}`);
			assert(a.rt.assignedTasks.has(c.taskId), "读失败被拦后孙单必须仍在活账本里（不得误判结清）");
		} finally {
			a.rt.stop();
			rmSync(a.dir, { recursive: true, force: true });
		}
		// 场景 2：非 boss 根的成员单，孙单只带 rootTaskId（旧账本无 parentTaskId）也必须拦住
		const b = await buildTree("steward-rootid-member-");
		try {
			const t = await b.rt.createTask("w1", "成员根单", "boss");
			const y = await b.rt.createTask("w1", "成员孙单", "m_fix");
			await b.rt.settlePending(3000);
			const ledger = JSON.parse(readFileSync(b.paths.tasks, "utf8"));
			const row = ledger.tasks.find((item) => item.taskId === y.taskId);
			assert(row, "夹具记账里应能找到成员孙单");
			delete row.parentTaskId;
			row.rootTaskId = t.taskId;
			writeFileSync(b.paths.tasks, JSON.stringify(ledger), "utf8");
			const fin = await b.rt.finishTask("boss", t.taskId, { outcome: "done", summary: "成员根单收口" });
			assert(!fin.ok, `带 rootTaskId 的在途孙单必须拦住成员根单结单：${JSON.stringify(fin)}`);
			assert(b.rt.assignedTasks.has(y.taskId), "拦结单后孙单必须仍在活账本里");
		} finally {
			b.rt.stop();
			rmSync(b.dir, { recursive: true, force: true });
		}
	},
);

await check(
	"task-model/task-lineage-history-all：>200 条历史时显式挂旧父单成功、root 沿历史链推导、跨人父单仍被拒",
	async () => {
		const { appendTaskHistory, readTaskHistory } = await load("workflow/task-history.js");
		const { readTaskLedger } = await load("workflow/task-store.js");
		const dir = mkdtempSync(join(tmpdir(), "steward-lineage-all-"));
		try {
			const { paths } = buildSampleTeam(dir);
			const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
			rt.pool.runTask = async () => ({ status: "done", text: "交付完成" });
			rt.pool.insert = async () => "";
			rt.pool.say = async () => {};
			rt.pool.setContext = async () => {};
			const hist = (taskId, target, parentTaskId, rootTaskId, finishedAt) => ({
				version: 1,
				taskId,
				assigner: "boss",
				assignerLabel: "boss",
				target,
				targetLabel: target,
				department: "修复部",
				text: "历史正文",
				outcome: "done",
				createdAt: finishedAt - 1_000,
				finishedAt,
				durationMs: 1_000,
				closedBy: "boss",
				closedByLabel: "boss",
				...(parentTaskId ? { parentTaskId } : {}),
				...(rootTaskId ? { rootTaskId } : {}),
			});
			const base = 1_767_000_000_000;
			// 旧父链：根 ← 中间父单（只带 parentTaskId、不带 rootTaskId，root 必须靠沿历史链走到根）。
			appendTaskHistory(paths, hist("t-hist-root", "boss", undefined, undefined, base));
			appendTaskHistory(paths, hist("t-lineage-old-parent", "m_fix", "t-hist-root", undefined, base + 1));
			// 201 条更新的无关历史：把上面两条挤出 readTaskHistory 的默认 200 条窗口。
			for (let i = 0; i < 201; i += 1) {
				appendTaskHistory(paths, hist(`t-lineage-filler-${i}`, "boss", undefined, undefined, base + 10 + i));
			}
			// 默认窗口里放一条别人名下的历史父单：归属校验不得因为读全量而放宽。
			appendTaskHistory(paths, hist("t-lineage-foreign", "w2", "t-hist-root", "t-hist-root", base + 500));
			assert(
				readTaskHistory(paths).every((h) => h.taskId !== "t-lineage-old-parent"),
				"前置：旧父单必须落在 readTaskHistory 默认 200 条窗口之外",
			);
			assert(
				readTaskHistory(paths).some((h) => h.taskId === "t-lineage-foreign"),
				"前置：跨人父单必须仍在默认窗口内",
			);
			try {
				// 正常入口：m_fix 在 >200 条历史之后显式挂旧父单，root 应沿历史链推导到根。
				const child = await rt.createTask("w1", "沿历史父链补齐回归", "m_fix", undefined, {
					parentTaskId: "t-lineage-old-parent",
				});
				assert(
					child.parentTaskId === "t-lineage-old-parent" && child.rootTaskId === "t-hist-root",
					`显式旧父单必须挂上且 root 推导到根：${JSON.stringify(child)}`,
				);
				assert(
					readTaskLedger(paths).get(child.taskId)?.rootTaskId === "t-hist-root",
					`账本必须持久化推导出的 rootTaskId：${JSON.stringify(readTaskLedger(paths).get(child.taskId))}`,
				);
				// 归属校验保留：挂在别人名下的历史父单仍然被拒（不得为了读到就放宽）。
				let crossErr = "";
				try {
					await rt.createTask("w1", "跨人挂接历史父单", "m_fix", undefined, { parentTaskId: "t-lineage-foreign" });
				} catch (err) {
					crossErr = err.message;
				}
				assert(crossErr.includes("不属于你名下"), `跨人父单仍必须被拒：${crossErr}`);
			} finally {
				await rt.stopAndWait();
				rt.stop();
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	},
);

await check("report(kind=done) 自动绑定单活跃 taskId：单 active 自动补齐进 pending_review，0 条或多条并行未结单明确拒绝", async () => {
	const { createMemberTools } = await load("tools/member/index.js");
	const emitted = [];
	let openTasks = [];
	const [reportTool] = createMemberTools(
		["report"],
		1,
		"worker",
		"修复部",
		(ev) => {
			emitted.push(ev);
			return true;
		},
		() => {},
		undefined,
		() => openTasks,
	);

	// 1) 0 条未结单任务时省略 taskId 交卷 done 必须拒绝，不发出无主的 done 事件；progress/blocker 仍可无 taskId 发送
	const zeroDone = await reportTool.execute("r-zero", { kind: "done", text: "没有工单却交卷" });
	assert(zeroDone.isError === true && emitted.length === 0, `0 条未结单任务省略 taskId 的 done 应拒绝：${JSON.stringify(zeroDone)}`);
	const zeroProgress = await reportTool.execute("r-prog", { kind: "progress", text: "普通询问的进展说明" });
	assert(!zeroProgress.isError && emitted.length === 1 && emitted[0].taskId === undefined, "progress 无 taskId 不受影响");

	// 2) 恰好 1 条 active 工单（即使另有 1 条 queued 排队单）时省略 taskId 自动补全该 active taskId
	openTasks = [
		{ taskId: "t-sole-active", state: "active" },
		{ taskId: "t-queued-next", state: "queued" },
	];
	const autoBound = await reportTool.execute("r-auto", { kind: "done", text: "结论：已完成修复并通过验证" });
	assert(
		!autoBound.isError &&
			autoBound.details?.taskId === "t-sole-active" &&
			emitted.at(-1)?.taskId === "t-sole-active",
		`单 active 工单省略 taskId 时必须自动绑定 t-sole-active：${JSON.stringify({ autoBound, last: emitted.at(-1) })}`,
	);

	// 3) 同时有 >=2 条并行 active 工单时省略 taskId 必须拒绝并列出候选编号
	openTasks = [
		{ taskId: "t-par-1", state: "active" },
		{ taskId: "t-par-2", state: "active" },
	];
	const prevCount = emitted.length;
	const multiDone = await reportTool.execute("r-multi", { kind: "done", text: "并行交卷漏传 taskId" });
	const multiText = multiDone.content?.[0]?.text ?? "";
	assert(
		multiDone.isError === true &&
			emitted.length === prevCount &&
			multiText.includes("t-par-1") &&
			multiText.includes("t-par-2"),
		`多条并行 active 工单省略 taskId 应拒绝并列出候选：${JSON.stringify(multiDone)}`,
	);
});

await check("rework_task 扩容至 1200 字并持久化 [最新返工要求] 至状态块与 get_task，且 talk 对 pending_review 下属附加 rework_task 提醒", async () => {
	const { REWORK_MAX_CHARS, TALK_MAX_CHARS, validateReworkText } = await load("rack/rack-protocol.js");
	const { createReworkTaskTool } = await load("tools/boss/rework-task.js");
	const { createMemberReworkTaskTool } = await load("tools/member/rework-task.js");
	const { readMemberTasksFromDisk } = await load("rack/member-tasks.js");

	assert(REWORK_MAX_CHARS === 1200 && TALK_MAX_CHARS === 400, `REWORK_MAX_CHARS 应为 1200、TALK_MAX_CHARS 保持 400：${REWORK_MAX_CHARS}/${TALK_MAX_CHARS}`);
	const midText = `请修复空数组与并发锁边界：${"详".repeat(650)}`;
	assert(validateReworkText(midText).ok === true, "600+ 字返工要求必须放行");
	assert(validateReworkText("超".repeat(1201)).ok === false, "超过 1200 字返工要求必须拦截");

	const dir = initGitRepo("steward-rework-persist-");
	try {
		buildSampleTeam(dir);
		const rt = new StewardRuntime({ cwd: dir, sessionId: "sess-rework-persist", deliverToBoss: () => {} });
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.setContext = async () => {};
		rt.pool.runTask = async () => ({ status: "done", text: "首轮交卷完成" });
		try {
			const t1 = await rt.createTask("w1", "实现缓存层修复", undefined, undefined, { isolate: true });
			await rt.settlePending(3000);
			assert(rt.assignedTasksOf("w1")[0]?.state === "pending_review", "前置：工单已进 pending_review");

			// 1) 上级向仅持有 pending_review 工单的下属发 talk（无论带不带 taskId）：不阻断事实询问，但醒目提醒改代码须调 rework_task
			const talkNoId = await rt.sendTalk("boss", "w1", "确认一下你是否覆盖了空指针分支？");
			assert(
				talkNoId.ok && talkNoId.message.includes("rework_task") && talkNoId.message.includes(t1.taskId),
				`上级向 pending_review 下属发 talk 必须附带 rework_task 提醒：${talkNoId.message}`,
			);

			// 2) Boss / Member 工具均放行 >400 字且 <=1200 字返工指令，并将 lastReworkText 持久化进账本、[TASKS] Current 与双侧 get_task
			const emitted = [];
			const mgrRework = createMemberReworkTaskTool(1, (ev) => { emitted.push(ev); return true; });
			const mgrOk = await mgrRework.execute("m-rw", { taskId: t1.taskId, text: midText });
			assert(!mgrOk.isError && emitted.length === 1, `部长 rework_task 应放行 650+ 字指令：${JSON.stringify(mgrOk)}`);

			const bossRework = createReworkTaskTool(() => rt);
			const rwRes = await bossRework.execute("b-rw", { taskId: t1.taskId, text: midText }, undefined, undefined, { cwd: dir });
			assert(!rwRes.isError && rwRes.details?.status === "reworked", `Boss rework_task 应成功接受 650+ 字指令：${JSON.stringify(rwRes)}`);

			const stored = rt.assignedTasksOf("w1").find((r) => r.taskId === t1.taskId);
			assert(stored?.lastReworkText === midText, `tasks.json 必须持久化 lastReworkText：${JSON.stringify(stored)}`);

			const memberCtx = rt.memberContextOf("w1");
			assert(
				memberCtx?.state.includes("[最新返工要求]") && memberCtx.state.includes("请修复空数组与并发锁边界"),
				`成员状态块 [TASKS] Current 必须持久化注入 [最新返工要求] 防压缩失忆：${memberCtx?.state}`,
			);
			const bossTaskView = rt.getTaskText({ taskId: t1.taskId });
			const memberDiskView = readMemberTasksFromDisk(rt.paths.root, "w1", "worker", t1.taskId);
			assert(bossTaskView.includes("[最新返工要求]") && memberDiskView.includes("[最新返工要求]"), "双侧 get_task 详情均应展示 [最新返工要求]");

			await rt.settlePending(3000);
			await rt.stopAndWait();
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("update_task 推送无确认/insert 永不完成：及时回已保存与尽力而为，唤醒指向账本，恢复后下一轮可读", async () => {
	const { createUpdateTaskTool } = await load("tools/boss/update-task.js");
	const { createMemberUpdateTaskTool } = await load("tools/member/update-task.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-update-delivery-"));
	try {
		buildSampleTeam(dir);
		const rt = new StewardRuntime({ cwd: dir, sessionId: "sess-update-delivery", deliverToBoss: () => {} });
		const originalSync = rt.syncMemberContext;
		// 合成一个 active 成员工单：insert 先置空，避免真的起回合。
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		const task = await rt.createTask("阿岩", "初始契约", "m_fix");
		assert(typeof task.taskId === "string", `应建立成员工单：${JSON.stringify(task)}`);

		// 1) 正常成员入口：状态块推送永不回执，活动回合 insert 也永不完成；不得等 30s / 完整空闲回合。
		rt.syncMemberContext = () => new Promise(() => {});
		rt.pool.insert = () => new Promise(() => {});
		const emitted = [];
		const memberTool = createMemberUpdateTaskTool(
			1,
			(event) => {
				emitted.push(event);
				return true;
			},
			(request) => rt.handleMemberRpc("m_fix", request),
		);
		const started = Date.now();
		const memberRes = await memberTool.execute("u-hang", { taskId: task.taskId, goal: "推送未确认后的目标" });
		const elapsed = Date.now() - started;
		assert(elapsed < 2000, `推送无确认+insert 永不完成时也必须及时返回，实际 ${elapsed}ms`);
		const memberText = memberRes.content.map((item) => (item.type === "text" ? item.text : "")).join("\n");
		assert(
			!memberRes.isError && memberRes.details?.status === "completed"
				&& memberText.includes("契约已保存到任务账本")
				&& memberText.includes("尽力而为")
				&& memberText.includes(`get_task({ taskId: "${task.taskId}" })`)
				&& memberText.includes("无需重复调用 update_task"),
			`成员入口应返回已保存但同步未确认：${JSON.stringify(memberRes)}`,
		);
		assert(emitted.length === 0, `走同步 RPC 时不得回退单向事件：${JSON.stringify(emitted)}`);
		assert(rt.getTaskText({ taskId: task.taskId }).includes("推送未确认后的目标"), "账本正文必须已更新");

		// 2) boss 入口同样不被挂起的 insert 拖住。
		const bossTool = createUpdateTaskTool(() => rt);
		const bossStarted = Date.now();
		const bossRes = await bossTool.execute("u-boss-hang", { taskId: task.taskId, goal: "boss 入口未确认后的目标" }, undefined, undefined, { cwd: dir });
		assert(Date.now() - bossStarted < 2000, "boss 入口也不得等待永不完成的 insert");
		const bossText = bossRes.content.map((item) => (item.type === "text" ? item.text : "")).join("\n");
		assert(
			!bossRes.isError && bossRes.details?.status === "updated" && bossRes.details?.state === "active" && bossText.includes("尽力而为") && bossText.includes("无需重复调用 update_task"),
			`boss 入口应返回尽力而为回执并透出真实 state：${bossText}`,
		);
		assert(rt.getTaskText({ taskId: task.taskId }).includes("boss 入口未确认后的目标"), "账本正文必须已更新");

		// 3) 恢复：不再挂起后，下一次同步能重建出账本里的最新契约。
		rt.syncMemberContext = originalSync;
		rt.pool.insert = async () => "";
		await rt.syncMemberContext("w1", true);
		assert(rt.memberContextOf("w1").state.includes("boss 入口未确认后的目标"), "恢复后下一轮拉取应读到最新契约");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("pending_review 成员 update_task：返工拒绝/永不返回/正常及时均以已保存契约返回 updated，未确认不得硬判或诱导重试", async () => {
	const { createMemberUpdateTaskTool } = await load("tools/member/update-task.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-update-pending-"));
	try {
		buildSampleTeam(dir);
		const rt = new StewardRuntime({ cwd: dir, sessionId: "sess-update-pending", deliverToBoss: () => {} });
		// 合成 pending_review：首轮正常交卷，后续不改口。
		rt.pool.runTask = async () => ({ status: "done", text: "首轮完成，等待验收" });
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.setContext = async () => {};
		rt.syncMemberContext = async () => {};
		const task = await rt.createTask("w1", "待验收的初始契约", "m_fix");
		await rt.settlePending(2000);
		const pendingRec = rt.assignedTasksOf("w1").find((r) => r.taskId === task.taskId);
		assert(pendingRec?.state === "pending_review", `前置：任务应进入 pending_review：${JSON.stringify(pendingRec)}`);

		const originalRework = rt.tasks.reworkTask;
		const runMemberUpdate = async (suffix) => {
			const tool = createMemberUpdateTaskTool(1, () => true, (request) => rt.handleMemberRpc("m_fix", request));
			const started = Date.now();
			const res = await tool.execute(`u-${suffix}`, { taskId: task.taskId, goal: `${suffix} 后的新契约` });
			return { res, elapsed: Date.now() - started };
		};
		const recOf = () => rt.assignedTasksOf("w1").find((r) => r.taskId === task.taskId);
		const textOf = (res) => res.content.map((item) => (item.type === "text" ? item.text : "")).join("\n");

		// 1) reworkTask 抛错（契约/返工状态已落盘后才异常）：不得让 RPC 把整个更新报失败。
		rt.tasks.reworkTask = async () => {
			rt.tasks.mutateAssignedTasks((tasks, markDirty) => {
				const rec = tasks.get(task.taskId);
				if (rec) {
					rec.state = "active";
					rec.lastReworkText = "测试异常：同步抛错";
					markDirty();
				}
			});
			throw new Error("测试异常：同步抛错");
		};
		const thrown = await runMemberUpdate("异常拒绝");
		assert(
			!thrown.res.isError && thrown.res.details?.status === "completed" && thrown.res.details?.reactivated === undefined
				&& textOf(thrown.res).includes("契约已保存，返工结果未确认")
				&& textOf(thrown.res).includes(`get_task({ taskId: "${task.taskId}" })`)
				&& !textOf(thrown.res).includes("返工已确认")
				&& !textOf(thrown.res).includes("重试"),
			`返工抛错应返回 updated 且只报未确认：${JSON.stringify(thrown.res)}`,
		);
		assert(recOf()?.state === "active", "返工抛错后账本已落盘的状态不应被回滚");
		assert(rt.getTaskText({ taskId: task.taskId }).includes("异常拒绝 后的新契约"), "返工抛错时账本正文必须已更新");
		// 为后续场景恢复待验收前置（抛错模拟本身已经落盘 active）。
		rt.tasks.mutateAssignedTasks((tasks, markDirty) => {
			const rec = tasks.get(task.taskId);
			if (rec) {
				rec.state = "pending_review";
				rec.lastReworkText = undefined;
				markDirty();
			}
		});

		// 1b) 明确拒绝（及时返回 ok:false）：账本仍 pending_review，契约已保存；不得报成更新失败。
		rt.tasks.reworkTask = async () => ({ ok: false, status: "blocked", message: "测试拒绝：归属已改派" });
		const rejected = await runMemberUpdate("明确拒绝");
		assert(
			!rejected.res.isError && rejected.res.details?.status === "completed" && rejected.res.details?.reactivated === undefined
				&& textOf(rejected.res).includes("契约已保存到任务账本") && textOf(rejected.res).includes("返工未激活") && textOf(rejected.res).includes("测试拒绝：归属已改派")
				&& !textOf(rejected.res).includes("返工结果未确认"),
			`明确拒绝应返回 updated 且保留原因：${JSON.stringify(rejected.res)}`,
		);
		assert(recOf()?.state === "pending_review", "明确拒绝后账本仍应 pending_review");
		assert(rt.getTaskText({ taskId: task.taskId }).includes("明确拒绝 后的新契约"), "明确拒绝时账本正文必须已更新");

		// 2) reworkTask 永不返回：边界只短等，不耗尽 RPC；不得硬判成功/失败，也不得诱导重试。
		rt.tasks.reworkTask = () => new Promise(() => {});
		const hung = await runMemberUpdate("未确认");
		assert(hung.elapsed < 2500, `reworkTask 永不返回时必须短等返回，实际 ${hung.elapsed}ms`);
		assert(
			!hung.res.isError && hung.res.details?.status === "completed"
				&& textOf(hung.res).includes("契约已保存，返工结果未确认")
				&& textOf(hung.res).includes(`get_task({ taskId: "${task.taskId}" })`)
				&& textOf(hung.res).includes("勿重复触发 rework_task")
				&& !textOf(hung.res).includes("重试")
				&& !textOf(hung.res).includes("返工已确认"),
			`未确认返工应返回 updated 且不诱导重试：${JSON.stringify(hung.res)}`,
		);
		assert(recOf()?.state === "pending_review", "未确认时不得擅自改账本状态");
		assert(rt.getTaskText({ taskId: task.taskId }).includes("未确认 后的新契约"), "未确认时账本正文必须已更新");

		// 3) 正常及时：真实 reworkTask 成功，回报真实状态与已确认。
		rt.tasks.reworkTask = originalRework;
		rt.pool.runTask = () => new Promise(() => {});
		const timely = await runMemberUpdate("已确认");
		const confirmedRec = recOf();
		assert(
			!timely.res.isError && timely.res.details?.status === "completed" && timely.res.details?.reactivated === true
				&& (confirmedRec?.state === "active" || confirmedRec?.state === "queued")
				&& textOf(timely.res).includes("返工已确认")
				&& textOf(timely.res).includes(confirmedRec?.state === "queued" ? "已重新排队为 queued" : "已重激活为 active"),
			`正常及时返工应返回真实 active/queued 与已确认：${JSON.stringify({ res: timely.res, state: confirmedRec?.state })}`,
		);
		assert(rt.getTaskText({ taskId: task.taskId }).includes("已确认 后的新契约"), "正常返工时账本正文必须已更新");
		// 3b) 确认态为 queued（成员还有回合在跑，返工接在队尾）：回执必须带「已重新排队…自动切回」后缀，不能只报状态值；active 态不得误带该后缀。
		assert(!textOf(timely.res).includes("自动切回"), `active 起跑回执不得带排队后缀：${textOf(timely.res)}`);
		const queuedReentry = await (async () => {
			// 重新造待验收前置，再合成 queued 终态：只有 pending_review 入口才会走返工观察分支。
			rt.tasks.mutateAssignedTasks((tasks, markDirty) => {
				const rec = tasks.get(task.taskId);
				if (rec) {
					rec.state = "pending_review";
					rec.lastReworkText = undefined;
					markDirty();
				}
			});
			rt.tasks.reworkTask = async () => {
				// 只合成账本终态：返工已落盘为 queued，后续 reload 才能读到。
				rt.tasks.mutateAssignedTasks((tasks, markDirty) => {
					const rec = tasks.get(task.taskId);
					if (rec) {
							rec.state = "queued";
							rec.lastReworkText = "排队返工：修复死锁";
							markDirty();
						}
				});
				return { ok: true, taskId: task.taskId, target: "w1", codename: "阿砚", message: "排队返工已落账" };
			};
			return runMemberUpdate("排队");
		})();
		assert(
			!queuedReentry.res.isError && queuedReentry.res.details?.status === "completed" && queuedReentry.res.details?.reactivated === true
				&& queuedReentry.res.details?.state === "queued"
				&& recOf()?.state === "queued"
				&& textOf(queuedReentry.res).includes("状态：已重新排队为 queued，等待该成员当前任务结束后自动切回工作树执行")
				&& textOf(queuedReentry.res).includes("返工已确认"),
			`queued 确认回执必须带自动切回后缀：${JSON.stringify({ res: queuedReentry.res, state: recOf()?.state })}`,
		);

		// 4) 返工已落盘、但账本重读失败：回执必须显式标记 stateReloadFailed，不能只留一个缺席的 state 让人误读成「状态正常」。
		rt.tasks.mutateAssignedTasks((tasks, markDirty) => {
			const rec = tasks.get(task.taskId);
			if (rec) {
				rec.state = "pending_review";
				rec.lastReworkText = undefined;
				markDirty();
			}
		});
		const originalReload = rt.tasks.reloadAssignedTasks.bind(rt.tasks);
		rt.tasks.reworkTask = async () => ({ ok: true, taskId: task.taskId, target: "w1", codename: "阿岩", message: "返工已落账" });
		let reloadCalls = 0;
		rt.tasks.reloadAssignedTasks = () => {
			// 直调 updateTask 的入口链会先来两次「成功」重读（host.reload + 入口 reload），只让返工后的终态重读失败。
			if (reloadCalls++ < 2) {
				originalReload();
				return;
			}
			throw new Error("测试重读失败：账本暂时不可读");
		};
		try {
			const reloadFailed = await rt.updateTask("m_fix", task.taskId, { goal: "重读失败 后的新契约" });
			assert(
				reloadFailed.ok && reloadFailed.stateReloadFailed === true && reloadFailed.state === undefined
					&& reloadFailed.message.includes("账本重读失败")
					&& reloadFailed.message.includes("当前状态未知")
					&& !reloadFailed.message.includes("返工已确认"),
				`重读失败必须与正常未确认可区分：${JSON.stringify(reloadFailed)}`,
			);
		} finally {
			rt.tasks.reloadAssignedTasks = originalReload;
		}
		assert(rt.getTaskText({ taskId: task.taskId }).includes("重读失败 后的新契约"), "重读失败时账本正文仍必须已更新");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("成员管理工具同步 RPC：当轮返回真实 taskId/看板/diff/报错且零 [from steward] 唤醒，worktree init 与超阈值 hire 不死锁", async () => {
	const { createMemberTools } = await load("tools/member/index.js");
	const { toolsForRole } = await load("rack/rack-protocol.js");

	const dir = initGitRepo("steward-member-sync-rpc-");
	try {
		buildSampleTeam(dir);
		let resolveDialog;
		const rt = new StewardRuntime({
			cwd: dir,
			sessionId: "sess-member-sync-rpc",
			deliverToBoss: () => {},
			requestHireApproval: () =>
				new Promise((resolve) => {
					resolveDialog = resolve;
				}),
		});
		const stewardWakeups = [];
		rt.pool.insert = async (name, text) => {
			if (text.startsWith("[from steward]")) stewardWakeups.push({ name, text });
			return "";
		};
		rt.pool.say = async () => {};
		rt.pool.abort = async () => {};
		rt.pool.setContext = async () => {};
		rt.pool.setMemberDir = async () => {};
		rt.pool.runTask = async () => ({ status: "done", text: "执行完毕" });
		try {
			const emittedFallback = [];
			const toolList = createMemberTools(
				toolsForRole("manager"),
				1,
				"manager",
				"修复部",
				(ev) => {
					emittedFallback.push(ev);
					return true;
				},
				() => {},
				undefined,
				() => [],
				"",
				(req) => rt.handleMemberRpc("m_fix", req),
			);
			const toolByName = new Map(toolList.map((t) => [t.name, t]));

			// 1) board 写与读在当轮 tool_result 直接拿到真实看板正文，不落旧单向事件、不发 [from steward] 唤醒
			const bWrite = await toolByName.get("board").execute("rpc-b1", { content: "# 修复部公约\n保持最小改动" });
			assert(!bWrite.isError && bWrite.details?.status === "completed", `board 写入应同步完成：${JSON.stringify(bWrite)}`);
			const bRead = await toolByName.get("board").execute("rpc-b2", {});
			assert(
				!bRead.isError && bRead.content[0].text.includes("保持最小改动"),
				`board 读取应当轮直接返回看板内容：${JSON.stringify(bRead)}`,
			);

			// 2) worktree init 在运行中回合内同步建好部门分支并返回路径，不因等待自身 waitForIdle 死锁
			const wtInit = await toolByName.get("worktree").execute("rpc-wt1", { action: "init" });
			assert(
				!wtInit.isError && wtInit.details?.status === "completed" && typeof wtInit.details?.branch === "string",
				`worktree init 应同步返回新建部门主分支信息：${JSON.stringify(wtInit)}`,
			);

			// 3) 免审 hire 当轮毫秒级同步入册，紧接同轮 create_task 即可派活并直接拿到真实 taskId
			const hireRes = await toolByName.get("hire").execute("rpc-h1", {
				members: [{ name: "r_sync", codename: "阿核", role: "reviewer" }],
			});
			assert(!hireRes.isError && hireRes.details?.status === "completed" && rt.team.members.r_sync, `免审 hire 应当轮入册：${JSON.stringify(hireRes)}`);

			const noteRes = await toolByName.get("note").execute("rpc-n1", { target: "r_sync", text: "关注锁边界" });
			assert(!noteRes.isError && noteRes.details?.status === "completed", `note 应同步落盘：${JSON.stringify(noteRes)}`);

			const createRes = await toolByName.get("create_task").execute("rpc-c1", {
				target: "r_sync",
				goal: "核查状态锁边界",
			});
			const createdTaskId = createRes.details?.taskId;
			assert(
				!createRes.isError && typeof createdTaskId === "string" && createdTaskId.startsWith("t-"),
				`create_task 必须在当轮 tool_result 同步返回真实 taskId：${JSON.stringify(createRes)}`,
			);
			await rt.settlePending(3000);

			// 4) 越权操作当轮直接返回 isError: true；合法 update_task / rework_task / finish_task / fire 全程零 [from steward] 唤醒
			const badCreate = await toolByName.get("create_task").execute("rpc-c-bad", { target: "boss", goal: "反向派单" });
			assert(badCreate.isError === true && badCreate.content[0].text.includes("拒绝"), `越权派单应当轮直接报错：${JSON.stringify(badCreate)}`);

			const updRes = await toolByName.get("update_task").execute("rpc-u1", { taskId: createdTaskId, verify: "补充锁检查" });
			assert(!updRes.isError && updRes.details?.status === "completed", `update_task 应同步返回：${JSON.stringify(updRes)}`);
			await rt.settlePending(3000);

			const finishRes = await toolByName.get("finish_task").execute("rpc-f1", { taskId: createdTaskId });
			assert(!finishRes.isError && finishRes.details?.status === "completed", `finish_task 应同步结单：${JSON.stringify(finishRes)}`);

			const fireRes = await toolByName.get("fire").execute("rpc-fire1", { names: ["r_sync"] });
			assert(!fireRes.isError && !rt.team.members.r_sync, `fire 应同步暂离成员：${JSON.stringify(fireRes)}`);
			assert(emittedFallback.length === 0, `注入 callHost 时不得再走旧单向 emit：${emittedFallback.length}`);
			assert(stewardWakeups.length === 0, `同步 RPC 不得向部长会话注入冗余 [from steward] 唤醒：${JSON.stringify(stewardWakeups)}`);

			// 5) 满 10 人且单批 >=30% 触发人工审批的 hire：立即返回 status="pending" 不卡死工具调用，用户拍板后再异步通知部长
			// buildSampleTeam 已有 7 人：先免审补 2 人至 9 人（<10 人免审），再单批招 3 人（9+3=12>=10 且 3>=ceil(9*0.3)=3）触发人工审批
			await rt.hire([
				{ name: "extra1", codename: "甲一", role: "worker", department: "修复部" },
				{ name: "extra2", codename: "甲二", role: "worker", department: "修复部" },
			]);
			assert(Object.keys(rt.team.members).length === 9, `前置：团队已达 9 人（实际 ${Object.keys(rt.team.members).length}）`);
			const bigHire = await toolByName.get("hire").execute("rpc-h-big", {
				members: [
					{ name: "b1", codename: "乙一", role: "worker" },
					{ name: "b2", codename: "乙二", role: "worker" },
					{ name: "b3", codename: "乙三", role: "worker" },
				],
			});
			assert(
				!bigHire.isError && bigHire.details?.status === "pending" && typeof resolveDialog === "function",
				`超阈值 hire 应立即返回 pending 而不阻塞等待弹窗：${JSON.stringify(bigHire)}`,
			);
			resolveDialog(true);
			for (let i = 0; i < 30 && !rt.team.members.b1; i += 1) {
				await new Promise((r) => setTimeout(r, 10));
			}
			assert(
				Boolean(rt.team.members.b1) && stewardWakeups.some((w) => w.name === "m_fix" && w.text.includes("乙一")),
				`用户批准后应完成入册并向申请部长投递拍板通知：${JSON.stringify(stewardWakeups)}`,
			);

			await rt.stopAndWait();
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("task-model/notes-unreadable：交接笔记不可读不得阻断派活与状态块，修复文件后下一次刷新恢复笔记", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-notes-unreadable-"));
	try {
		buildSampleTeam(dir);
		const paths = stewardPaths(dir);
		const runtime = new StewardRuntime({ cwd: dir, sessionId: "sess-notes-unreadable", deliverToBoss: () => {} });
		const started = Promise.withResolvers();
		const hold = Promise.withResolvers();
		runtime.pool.runTask = async () => {
			started.resolve();
			await hold.promise;
			return { status: "done", text: "笔记坏了也照常完成" };
		};
		// 存在但读不出来的笔记（这里用目录占位模拟权限/损坏的读盘失败）：existsSync 为真、readFileSync 必抛。
		const notePath = notesFile(paths, "w1");
		mkdirSync(notePath, { recursive: true });
		try {
			const task = await runtime.createTask("w1", "笔记不可读也必须照常接活");
			const ran = await Promise.race([
				started.promise.then(() => true),
				new Promise((resolve) => setTimeout(() => resolve(false), 500)),
			]);
			assert(ran, `可选交接笔记读盘失败不得阻断正常派活：runTask 未被触发（task=${task.taskId}）`);
			const ctx = runtime.memberContextOf("w1");
			assert(ctx.state.includes(task.taskId) && ctx.state.includes("笔记不可读也必须照常接活"), "状态块 [TASKS] 必须照常生成");
			assert(!ctx.state.includes("[NOTES]"), `笔记读失败时不应伪造笔记段：${ctx.state.slice(0, 200)}`);

			hold.resolve();
			await runtime.settlePending(3000);
			const settled = runtime.snapshotReloadTasks().find((item) => item.taskId === task.taskId);
			assert(!settled, `任务应正常结算退出 pending，而不是卡成失败：${JSON.stringify(settled)}`);

			// 修好文件后，下一次刷新必须能恢复笔记（可选失败只影响本次读，不留粘滞状态）。
			rmSync(notePath, { recursive: true, force: true });
			writeFileSync(notePath, "恢复的交接笔记：继续按原计划", "utf8");
			await runtime.syncMemberContext("w1", true);
			const recovered = runtime.memberContextOf("w1");
			assert(recovered.state.includes("[NOTES]") && recovered.state.includes("恢复的交接笔记"), "笔记修好后刷新应恢复 [NOTES] 段");
		} finally {
			hold.resolve();
			await runtime.settlePending(1000).catch(() => {});
			runtime.stopAndWait?.();
			runtime.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("task-model/report-task-id：显式无效或他人工单编号不得被误接收", async () => {
	const { createReportTool } = await load("tools/member/report.js");
	const emitted = [];
	const own = () => [{ taskId: "t-own-1", state: "active" }];
	const tool = createReportTool(1, "worker", "修复部", (ev) => { emitted.push(ev); return true; }, undefined, own);
	const replyOf = (result) => result.content?.map((c) => c.text ?? "").join("") ?? "";

	// 正常入口旧码红证：显式他人工单编号曾被当成本单交卷投递（回执「已提交任务 t-other-9 验收报告」）。
	const foreign = await tool.execute("r1", { text: "交卷", kind: "done", taskId: "t-other-9" });
	assert(foreign.isError && emitted.length === 0, `他人工单编号必须拒绝且不投递：${JSON.stringify(foreign)}`);
	assert(replyOf(foreign).includes("t-other-9") && replyOf(foreign).includes("t-own-1"), `拒绝反馈须点明错误编号与可汇报工单：${replyOf(foreign)}`);

	const missing = await tool.execute("r2", { text: "交卷", kind: "done", taskId: "t-missing" });
	assert(missing.isError && emitted.length === 0, `不存在编号必须拒绝：${JSON.stringify(missing)}`);

	const badProgress = await tool.execute("r3", { text: "进展", kind: "progress", taskId: "t-other-9" });
	assert(badProgress.isError && emitted.length === 0, `progress 同样不得借用他人编号投递：${JSON.stringify(badProgress)}`);

	const good = await tool.execute("r4", { text: "交卷", kind: "done", taskId: "t-own-1" });
	assert(!good.isError && emitted.length === 1 && emitted[0].taskId === "t-own-1", `本人未结单编号必须照常受理：${JSON.stringify(good)}`);

	const auto = await tool.execute("r5", { text: "交卷", kind: "done" });
	assert(!auto.isError && emitted.length === 2 && emitted[1].taskId === "t-own-1", `未指定且唯一活跃单仍自动绑定：${JSON.stringify(auto)}`);
});
/**
 * 真池覆盖的模型桩：本地 openai-completions 端点 + 隔离的 agentDir（models.json/settings.json）。
 * 不读真实 auth.json、也不看环境里有哪些 *_API_KEY：成员 rack 子进程只认这个临时目录，
 * 因此离线或仅有无关凭据的环境不会再假红，且不引入任何外部服务依赖。
 */
async function withStubModelAgentDir(fn, inject = {}) {
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	let agentDir;
	let server;
	let envApplied = false;
	const requests = [];
	try {
		agentDir = mkdtempSync(join(inject.agentDirParent ?? tmpdir(), "steward-stub-agent-"));
		server = createServer((req, res) => {
			// 只记次数（不读请求体，更不回显任何凭据），让真 rack 的投递闭环即可。
			requests.push(req.url ?? "");
			const frame = (delta, finish) =>
				`data: ${JSON.stringify({
					id: "rpc-dedupe-stub",
					object: "chat.completion.chunk",
					model: "rpc-dedupe-stub",
					choices: [{ index: 0, delta, finish_reason: finish }],
				})}\n\n`;
			res.writeHead(200, { "Content-Type": "text/event-stream" });
			res.end(frame({ role: "assistant", content: "桩已收到" }, null) + frame({}, "stop") + "data: [DONE]\n\n");
		});
		await new Promise((resolve, reject) => {
			// 监听失败要保留原始错误并让 finally 清理目录；成功后立即摘掉这个一次性监听，
			// 不把它变成 server 上常驻的 error 处理器。
			const onListenError = (error) => {
				server.off("error", onListenError);
				reject(error);
			};
			server.once("error", onListenError);
			server.listen(inject.listenPort ?? 0, "127.0.0.1", () => {
				server.off("error", onListenError);
				resolve();
			});
		});
		// 可确定的写失败注入（仅测试传入）：在对应写之前抛，验证两处失败都走同一清理路径。
		if (inject.failWrite === "models") throw new Error("injected stub write failure: models");
		writeFileSync(
			join(agentDir, "models.json"),
			JSON.stringify({
				providers: {
					stub: {
						baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
						api: "openai-completions",
						apiKey: "test",
						models: [{ id: "rpc-dedupe-stub" }],
					},
				},
			}),
		);
		if (inject.failWrite === "settings") throw new Error("injected stub write failure: settings");
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "stub", defaultModel: "rpc-dedupe-stub" }));
		process.env.PI_CODING_AGENT_DIR = agentDir;
		envApplied = true;
		return await fn(agentDir, requests);
	} finally {
		if (envApplied) {
			if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		}
		if (server) {
			server.closeAllConnections?.();
			// listen 失败时 server 还没打开，close 的回调会带 ERR_SERVER_NOT_RUNNING；
			// 用回调形式等它走完，绝不让清理本身抛出而盖住原始失败。
			await new Promise((resolve) => server.close(() => resolve()));
		}
		if (agentDir) rmSync(agentDir, { recursive: true, force: true });
	}
}

// 资源取得失败也必须退出干净：监听失败、models/settings 两处写失败都要保留原错、
// 关掉已经打开的 server、删掉临时目录并还原环境；这里用可确定的注入覆盖三条路径。
await check("task-model/模型桩资源失败：listen 与两处写入失败均退出、无残留、环境还原", async () => {
	const saved = process.env.PI_CODING_AGENT_DIR;
	// 本用例独占父目录：只检查自己创建的临时目录，异进程并行的同名前缀不会造成假红/掩盖泄漏。
	const parentDir = mkdtempSync(join(tmpdir(), "steward-stub-resource-"));
	const blocker = createServer(() => {});
	await new Promise((resolve) => blocker.listen(0, "127.0.0.1", resolve));
	const occupiedPort = blocker.address().port;
	const failureOf = async (inject) => {
		try {
			await withStubModelAgentDir(async () => {}, { agentDirParent: parentDir, ...inject });
			return null;
		} catch (error) {
			return error;
		}
	};
	try {
		const listenError = await failureOf({ listenPort: occupiedPort });
		const modelsError = await failureOf({ failWrite: "models" });
		const settingsError = await failureOf({ failWrite: "settings" });
		assert(listenError?.code === "EADDRINUSE", `监听失败必须保留原错：${listenError?.message}`);
		assert(modelsError?.message.includes("injected stub write failure: models"), `models.json 写失败必须保留原错：${modelsError?.message}`);
		assert(
			settingsError?.message.includes("injected stub write failure: settings"),
			`settings.json 写失败必须保留原错：${settingsError?.message}`,
		);
	} finally {
		await new Promise((resolve) => blocker.close(resolve));
	}
	assert(readdirSync(parentDir).length === 0, `失败路径不得在独占父目录里残留临时 agentDir：${readdirSync(parentDir).join(",")}`);
	assert(process.env.PI_CODING_AGENT_DIR === saved, `失败路径必须还原 PI_CODING_AGENT_DIR：${process.env.PI_CODING_AGENT_DIR}`);
	rmSync(parentDir, { recursive: true, force: true });
});

// 超时重试重复投递：rack 成员 RPC 的同一操作在重投后只能落盘/投递一次。三层共用同一入口
// `handleMemberRpc`：同 requestId 回放已完成回执；换号但同形的重试并到仍在执行的第一次；
// 第一次完成后再来的同形调用是真新请求，必须照常执行。
await check("task-model/rpc-dedupe：重投不重复落盘/投递（假池，不依赖模型凭据）", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-rpc-dedupe-"));
	const gate = Promise.withResolvers();
	let gateOpen = false;
	let runtime;
	try {
		buildSampleTeam(dir);
		runtime = new StewardRuntime({ cwd: dir, sessionId: "rpc-dedupe", deliverToBoss: () => {} });
		const inserted = [];
		// 只验证 RPC 去重层：用假 insert 卡住投递即可，不 spawn 真成员会话。
		// 旧码把真池塞进这个顶层块，无模型凭据时整域中止且不打印汇总。
		runtime.pool.insert = (...args) => {
			inserted.push(args);
			return gateOpen ? Promise.resolve("") : gate.promise.then(() => "");
		};
		const notePath = notesFile(runtime.paths, "w1");
		const flush = async () => {
			for (let i = 0; i < 8; i += 1) await Promise.resolve();
		};

		// A) 同 requestId 的重复 note：第二次必须回放第一次回执，笔记只追加一次（不重复落盘）。
		const notePayload = { kind: "note", requestId: "note-dup-1", target: "w1", text: "同号重复笔记只能落一次" };
		const noteFirst = await runtime.handleMemberRpc("m_fix", notePayload);
		assert(noteFirst.ok, `首条 note 应成功：${noteFirst.text}`);
		const noteSecond = await runtime.handleMemberRpc("m_fix", { ...notePayload });
		assert(noteSecond.ok && noteSecond.text === noteFirst.text, `同 requestId 应回放首条回执：${noteSecond.text}`);
		const noteBody = readFileSync(notePath, "utf8");
		assert(noteBody.split("同号重复笔记只能落一次").length - 1 === 1, `同 requestId 重投不得重复落盘：${noteBody}`);

		// B) 换号同形 talk：第一次仍挂在投递闸门上时第二路到达，两路都必须拿到同一份成功回执，成员只收到一次。
		const talkPayload = { kind: "talk", target: "w1", text: "换号重试只投递一次" };
		const talkFirst = runtime.handleMemberRpc("m_fix", { ...talkPayload, requestId: "talk-1" });
		await flush();
		const talkSecond = runtime.handleMemberRpc("m_fix", { ...talkPayload, requestId: "talk-2" });
		await flush();
		assert(inserted.length === 1, `在途同形重试不得提前重复投递：${inserted.length}`);
		gateOpen = true;
		gate.resolve();
		const [first, second] = await Promise.all([talkFirst, talkSecond]);
		assert(first.ok && second.ok, `两路都应以成功回执放行：${first.text} / ${second.text}`);
		assert(second.text === first.text, `在途合并应回放同一回执：${first.text} / ${second.text}`);
		assert(inserted.length === 1, `同形在途重试只能投递一次：${inserted.length}`);

		// C) 第一次完成之后再来的同形请求是真新请求：必须照常执行，不能被缓存吞掉。
		const talkThird = await runtime.handleMemberRpc("m_fix", { ...talkPayload, requestId: "talk-3" });
		assert(talkThird.ok, `完成后同形新请求应正常执行：${talkThird.text}`);
		assert(inserted.length === 2, `完成后同形新请求必须再次投递：${inserted.length}`);
		assert(String(inserted[1][1]).includes("换号重试只投递一次"), `第二次投递应带原始文本：${String(inserted[1][1])}`);

		// D) 不同代次/失效成员仍走原有校验，不能被去重缓存绕过。
		const liveGen = runtime.reload().members.m_fix.generation ?? 1;
		const stale = await runtime.handleMemberRpc("m_fix", { ...notePayload, generation: liveGen + 99 });
		assert(!stale.ok && stale.text.includes("代次"), `代次不符必须拒绝：${stale.text}`);
	} finally {
		gateOpen = true;
		gate.resolve();
		await runtime?.stopAndWait?.();
		runtime?.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

// 真池覆盖：成员 rack 走本地模型桩（隔离 agentDir），不依赖本机真实凭据，也不因无关 *_API_KEY 假红。
await check("task-model/rpc-dedupe-real-pool：真池上换号重试只投递一次（本地模型桩）", async () => {
	await withStubModelAgentDir(async (_agentDir, requests) => {
		const dir = mkdtempSync(join(tmpdir(), "steward-rpc-dedupe-real-"));
		const gate = Promise.withResolvers();
		let gateOpen = false;
		let runtime;
		try {
			buildSampleTeam(dir);
			runtime = new StewardRuntime({ cwd: dir, sessionId: "rpc-dedupe-real", deliverToBoss: () => {} });
			const inserted = [];
			const realInsert = runtime.pool.insert.bind(runtime.pool);
			runtime.pool.insert = (...args) => {
				inserted.push(args);
				return gateOpen ? realInsert(...args) : gate.promise.then(() => realInsert(...args));
			};
			const flush = async () => {
				for (let i = 0; i < 8; i += 1) await Promise.resolve();
			};

			const talkPayload = { kind: "talk", target: "w1", text: "换号重试只投递一次" };
			const talkFirst = runtime.handleMemberRpc("m_fix", { ...talkPayload, requestId: "talk-1" });
			await flush();
			const talkSecond = runtime.handleMemberRpc("m_fix", { ...talkPayload, requestId: "talk-2" });
			await flush();
			assert(inserted.length === 1, `在途同形重试不得提前重复投递：${inserted.length}`);
			gateOpen = true;
			gate.resolve();
			const [first, second] = await Promise.all([talkFirst, talkSecond]);
			assert(first.ok && second.ok, `真池两路都应以成功回执放行：${first.text} / ${second.text}`);
			assert(second.text === first.text, `真池在途合并应回放同一回执：${first.text} / ${second.text}`);
			assert(inserted.length === 1, `真池同形在途重试只能投递一次：${inserted.length}`);

			const talkThird = await runtime.handleMemberRpc("m_fix", { ...talkPayload, requestId: "talk-3" });
			assert(talkThird.ok, `真池完成后同形新请求应正常执行：${talkThird.text}`);
			assert(inserted.length === 2, `真池完成后同形新请求必须再次投递：${inserted.length}`);
			assert(String(inserted[1][1]).includes("换号重试只投递一次"), `真池第二次投递应带原始文本：${String(inserted[1][1])}`);
			// 桩必须真收到模型请求，才证明覆盖走的是完整 rack 会话，而不是被内层短路。
			// insert 只保证消息进了 rack 队列，模型回合异步启动，因此有界等一小会再断言。
			const waitStartedAt = Date.now();
			while (requests.length === 0 && Date.now() - waitStartedAt < 15_000) {
				await new Promise((resolve) => setTimeout(resolve, 20));
			}
			assert(requests.length > 0, `本地模型桩必须收到真实模型请求：${requests.length}`);
		} finally {
			gateOpen = true;
			gate.resolve();
			await runtime?.stopAndWait?.();
			runtime?.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

await check("task-model/delegate-empty-hire：空 hire 数组不得静默退回建单", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-empty-hire-"));
	try {
		buildSampleTeam(dir);
		const rt = new StewardRuntime({ cwd: dir, sessionId: "sess-empty-hire", deliverToBoss: () => {} });
		const replies = [];
		rt.pool.insert = async (_name, message) => {
			replies.push(String(message?.text ?? message ?? ""));
			return "";
		};
		const before = rt.assignedTasksOf("w1").length;

		// 旧码红证：hire 空数组 + target + task 沿 `event.hire?.length` 判空落到建单分支，静默建单。
		const rpcReply = await rt.handleMemberRpc("m_fix", {
			kind: "delegate",
			requestId: "hire-empty-rpc",
			generation: 1,
			hire: [],
			target: "w1",
			task: "顺带修一处",
		});
		assert(!rpcReply.ok && rpcReply.text.includes("hire"), `空 hire 的成员 RPC 必须拒绝并点明 hire：${JSON.stringify(rpcReply)}`);
		assert(rt.assignedTasksOf("w1").length === before, `空 hire 不得静默建单：${before} -> ${rt.assignedTasksOf("w1").length}`);

		await rt.handleDelegate({ name: "m_fix", generation: 1 }, {
			kind: "delegate",
			requestId: "hire-empty-event",
			hire: [],
			target: "w1",
			task: "顺带修一处",
		});
		assert(rt.assignedTasksOf("w1").length === before, `单向 delegate 空 hire 同样不得建单：${before} -> ${rt.assignedTasksOf("w1").length}`);
		assert(replies.some((text) => text.includes("hire")), `单向 delegate 空 hire 应回可读拒绝：${JSON.stringify(replies)}`);
		await rt.stopAndWait();
		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("task-model/project-lock-unwritable：锁目录不可写时报可读错误", async () => {
	const { ProjectBusyError, acquireProjectLock } = await load("project/lock.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-lock-ro-"));
	try {
		// a) 目录已存在但不可写：DatabaseSync 打开失败（旧码抛原始 SQLite 文本）。
		const locks = join(dir, "locks");
		mkdirSync(locks, { recursive: true });
		chmodSync(locks, 0o555);
		let sqliteError;
		try {
			acquireProjectLock(join(locks, "state.sqlite"), "exclusive");
		} catch (error) {
			sqliteError = error;
		} finally {
			chmodSync(locks, 0o755);
		}
		assert(sqliteError instanceof Error, "不可写锁目录必须抛错而不是静默放行");
		assert(!sqliteError.message.includes("unable to open database file"), `不得向用户抛原始 SQLite 文本：${sqliteError.message}`);
		assert(sqliteError.message.includes("锁文件") && sqliteError.message.includes("权限"), `应说明锁目录不可写或无权限：${sqliteError.message}`);
		assert(!(sqliteError instanceof ProjectBusyError), `权限问题不得误报为进程占用：${sqliteError.message}`);

		// b) 目录都建不出来（父目录不可写）：mkdirSync 的 EACCES 同样必须转可读错误。
		const readonlyParent = join(dir, "readonly-parent");
		mkdirSync(readonlyParent, { recursive: true });
		chmodSync(readonlyParent, 0o555);
		let mkdirError;
		try {
			acquireProjectLock(join(readonlyParent, "locks", "state.sqlite"), "exclusive");
		} catch (error) {
			mkdirError = error;
		} finally {
			chmodSync(readonlyParent, 0o755);
		}
		assert(mkdirError instanceof Error, "无法创建锁目录时必须抛错");
		assert(mkdirError.message.includes("锁文件") && mkdirError.message.includes("权限"), `mkdir 失败同样应给可读错误：${mkdirError.message}`);
		assert(!mkdirError.message.includes("unable to open database file"), `mkdir 失败不得混入 SQLite 文本：${mkdirError.message}`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// 缺陷③：卡死提醒的「可投递性（部长在岗）」检查必须先于 emit，且 insert 抛错不得再往交接簿
// 补一份同文（`insert` 已落地却抛错时，旧实现 `.catch(() => queueHandover(...))` 会让同一条回执
// 在补任/重启回放时被投第二次）。
await check("task-model/f7-stuck-route：卡死提醒先投递后 emit，insert 落地后抛错不再补落交接（重启不二次投递）", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-tm-stuck-route-"));
	try {
		const { paths } = buildSampleTeam(dir);
		const vizEvents = [];
		const warnings = [];
		const landed = [];
		const runtime = new StewardRuntime({
			cwd: dir,
			sessionId: "stuck-route",
			deliverToBoss: () => {},
			onViz: (ev) => vizEvents.push({ summary: ev.summary, landedAtEmit: landed.length }),
			onWarning: (msg) => warnings.push(msg),
		});
		runtime.pool.insert = async () => "";
		runtime.start();
		const task = await runtime.createTask("w1", "修一处缓存，卡住要告警", "m_fix");
		// 模拟「会话已落地但管道先断」：insert 先记录再抛错 —— 这正是旧实现重复投递的前提。
		runtime.pool.insert = async (name, text) => {
			landed.push({ name, text });
			throw new Error("rack pipe broken after land");
		};
		runtime.tracker.begin("w1", task.taskId);
		const stuck = runtime.tracker.tick(Date.now() + 10_000_000);
		assert(stuck.length === 1 && stuck[0]?.name === "w1", `应判 w1 卡死：${JSON.stringify(stuck)}`);
		for (let i = 0; i < 8; i += 1) await Promise.resolve();

		const stuckViz = vizEvents.filter((ev) => String(ev.summary).includes("可能卡住了"));
		const handover = handoverModule.readHandover(paths, "修复部");
		assert(stuckViz.length === 1, `卡死告警应只 emit 一次：${JSON.stringify(stuckViz)}`);
		assert(
			stuckViz[0].landedAtEmit === 1,
			`emit 必须发生在投递之后（旧码先 emit 再投递，此时本地落地数=0；同期交接簿已多 ${handover.length} 条同文）：${stuckViz[0].landedAtEmit}`,
		);
		assert(landed.length === 1 && landed[0].name === "m_fix", `告警应投给在岗部长一次：${JSON.stringify(landed)}`);
		assert(
			warnings.some((m) => m.includes("未确认送达 m_fix") && m.includes(task.taskId)),
			`投递抛错必须留一条指名收件人与工单的可诊断告警：${JSON.stringify(warnings)}`,
		);
		assert(
			handover.length === 0,
			`insert 抛错不得再补落一条同文交接（旧码在此会多 1 条，重启即二次投递）：${JSON.stringify(handover)}`,
		);
		runtime.stopAndWait?.();
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

/**
 * 建一个「report(done) 已登记、回合还没收尾」的现场：runTask 卡在闸门上，成员交卷后
 * 记账桶在 `reported` 里，而 `settleDeliveredReport` 永远不会先跑（只有放闸才会跑，
 * 且那时账本已被停活清掉、只能早退）。用来钉死 fire/stop 不得把这一轮用量静默丢掉。
 */
async function makeReportedDoneHold(tag) {
	const dir = mkdtempSync(join(tmpdir(), `steward-${tag}-`));
	const { paths } = buildSampleTeam(dir);
	const rt = new StewardRuntime({ cwd: dir, sessionId: `sess-${tag}`, deliverToBoss: () => {}, onWarning: () => {} });
	const entered = Promise.withResolvers();
	const release = Promise.withResolvers();
	let usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
	let cost = 0;
	rt.pool.abort = async () => {};
	rt.pool.setContext = async () => {};
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => ({ confirmed: true });
	rt.pool.insert = async () => "";
	rt.pool.say = async () => {};
	rt.usageOf = () => ({ usage: { ...usage }, cost });
	rt.pool.runTask = async () => {
		// 本轮真实用量：只有交卷后才可能有增量，停活前的桶里必须已经记着它。
		usage = { input: 900, output: 300, cacheRead: 2100, cacheWrite: 0, total: 3300 };
		cost = 0.042;
		entered.resolve();
		await release.promise;
		return { status: "failed", text: "", error: "cancelled" };
	};
	const task = await rt.createTask("w1", "完工后不结单就被停活的工单");
	await entered.promise;
	rt.delivery.deliverReport(loadTeam(paths).members.w1, {
		kind: "report",
		generation: 1,
		reportKind: "done",
		taskId: task.taskId,
		text: "已完工，等待验收",
	});
	assert(rt.assignedTasks.get(task.taskId)?.reportedDone === true, "前置：report(done) 必须已登记到账本");
	return {
		dir,
		paths,
		rt,
		taskId: task.taskId,
		async dispose() {
			release.resolve();
			await rt.settlePending(500).catch(() => {});
			rt.stop();
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

function assertDoneMetric(runtime, taskId, label) {
	const metrics = runtime.taskMetrics();
	const metric = metrics.find((rec) => rec.taskId === taskId);
	assert(metric, `${label}：report(done) 已登记的那一轮用量不得因停活丢 metrics（${JSON.stringify(metrics)}）`);
	assert(metric.status === "done", `${label}：已交卷轮必须按 done 落指标，实际 ${metric.status}`);
	assert(metric.usage.total === 3300 && Math.abs(metric.cost - 0.042) < 1e-9, `${label}：用量与费用必须原样记入，实际 ${JSON.stringify(metric)}`);
}

await check("task-model/stop-keeps-reported-usage：report(done) 登记后未结单就被 stop，该轮用量必须落 metrics", async () => {
	const { rt, taskId, dispose } = await makeReportedDoneHold("stop-reported-usage");
	try {
		const stop = await rt.stopWork("w1");
		assert(stop.ok, `stop 应成功：${stop.message}`);
		assert(!rt.assignedTasks.has(taskId), "前置：stop 必须清掉这条已登记但未结单的工单");
		assertDoneMetric(rt, taskId, "stop");
		} finally {
		await dispose();
	}
});

await check("task-model/fire-keeps-reported-usage：report(done) 登记后未结单就被 fire，该轮用量必须落 metrics", async () => {
	const { rt, taskId, dispose } = await makeReportedDoneHold("fire-reported-usage");
	try {
		const fired = await rt.fire(["w1"], "boss");
		assert(fired.ok, `fire 应成功：${fired.message}`);
		assert(!rt.assignedTasks.has(taskId), "前置：fire 必须清掉这条已登记但未结单的工单");
		assertDoneMetric(rt, taskId, "fire");
	} finally {
		await dispose();
	}
});

await check("journal：两个前台进程并发 updateTasks 追加不同工单，一条都不能丢（读改写都在同一把锁内）", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-journal-concurrent-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const children = ["a", "b"].map((prefix) =>
		spawn(process.execPath, [
			"--input-type=module",
			"-e",
			`
		const [journalModule, pathsModule, cwd, prefix, count] = process.argv.slice(1);
		const { updateTasks } = await import(journalModule);
		const { stewardPaths } = await import(pathsModule);
		const paths = stewardPaths(cwd);
		for (let i = 0; i < Number(count); i += 1) {
			updateTasks(paths, (tasks) => [...tasks, {
					taskId: prefix + "-" + i,
				target: "w1",
				text: prefix + " " + i,
				sessionId: "sess-" + prefix,
				sender: "阿岩",
				generation: 1,
				acceptedAt: 1000 + i,
			}]);
		}
		`,
			pathToFileURL(join(buildDir, "workflow/task-journal.js")).href,
			pathToFileURL(join(buildDir, "project/paths.js")).href,
			dir,
			prefix,
			"8",
		], { stdio: ["ignore", "ignore", "inherit"] },
		),
	);
	try {
		const exits = children.map((child) => new Promise((resolve) => child.once("exit", (code) => resolve(code))));
		const codes = await Promise.all(exits);
		assert(codes.every((code) => code === 0), `并发追加子进程必须全部成功：${JSON.stringify(codes)}`);
		const { readTaskLedger } = await load("workflow/task-store.js");
		const ledger = readTaskLedger(paths);
		const ids = new Set([...ledger.keys()]);
		const expected = ["a", "b"].flatMap((prefix) => Array.from({ length: 8 }, (_, i) => `${prefix}-${i}`));
		const missing = expected.filter((id) => !ids.has(id));
		assert(missing.length === 0, `并发读改写丢了 ${missing.length} 条工单（旧快照覆盖写）：${JSON.stringify(missing)}`);
		assert(ledger.size === expected.length, `账本条数应为 ${expected.length}，实际 ${ledger.size}`);
		assert(!readdirSync(dirname(paths.tasks)).some((name) => name.endsWith(".tmp")), "成功落盘不得残留半写 tmp");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("journal：落盘 rename 前被 SIGKILL，账本保持上一版可读、锁不粘死、重放幂等", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-journal-crash-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const { updateTasks } = await load("workflow/task-journal.js");
	const { readTaskLedger } = await load("workflow/task-store.js");
	try {
		updateTasks(paths, (tasks) => [...tasks, {
			...{
				taskId: "pre-1",
				target: "w1",
				text: "pre",
				sessionId: "sess-pre",
				sender: "阿岩",
				generation: 1,
				acceptedAt: 1000,
			},
		}]);
		const before = readFileSync(paths.tasks, "utf8");
		const ready = join(dir, "crash-ready");
		const release = join(dir, "crash-release");
		const child = spawn(process.execPath, [
			"--input-type=module",
			"-e",
			`
		import fs from "node:fs";
		import { basename } from "node:path";
		import { syncBuiltinESMExports } from "node:module";
		const [journalModule, pathsModule, cwd, ready, release] = process.argv.slice(1);
		let armed = true;
		const rename = fs.renameSync;
		fs.renameSync = (source, target) => {
			if (armed && basename(target) === "tasks.json") {
				armed = false;
				fs.writeFileSync(ready, "ready");
				const pause = new Int32Array(new SharedArrayBuffer(4));
				const deadline = Date.now() + 15_000;
				while (!fs.existsSync(release) && Date.now() < deadline) Atomics.wait(pause, 0, 0, 10);
				if (!fs.existsSync(release)) throw new Error("crash 探针等待超时");
			}
			rename(source, target);
		};
		syncBuiltinESMExports();
		const { updateTasks } = await import(journalModule);
		const { stewardPaths } = await import(pathsModule);
		updateTasks(stewardPaths(cwd), (tasks) => [...tasks, {
			taskId: "crash-row",
			target: "w1",
			text: "crash",
			sessionId: "sess-crash",
			sender: "阿岩",
			generation: 1,
			acceptedAt: 1001,
		}]);
		`,
			pathToFileURL(join(buildDir, "workflow/task-journal.js")).href,
			pathToFileURL(join(buildDir, "project/paths.js")).href,
			dir,
			ready,
			release,
		], { stdio: ["ignore", "ignore", "inherit"] });
		const exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve(signal ?? code)));
		await waitForChildFile(ready, child);
		// 在 rename 落地前杀掉进程：模拟崩溃在「已写 tmp、未发布」这一刻。
		child.kill("SIGKILL");
		assert(await exited === "SIGKILL", "崩溃探针应被 SIGKILL 终止");
		assert(readFileSync(paths.tasks, "utf8") === before, "崩溃不得改变已提交的账本字节");
		const ledger = readTaskLedger(paths);
		assert(ledger.has("pre-1") && ledger.size === 1, `崩溃后账本应保持上一版可读（pre-1 单条），实际 ${[...ledger.keys()]}`);
		assert(!ledger.has("crash-row"), "未发布的写入不得出现在账本里");
		// 崩溃后锁必须已释放（sqlite 句柄随进程退出关闭），且回放同一份快照幂等。
		const replay = () => updateTasks(paths, (tasks) => tasks.map((task) => ({ ...task })));
		replay();
		const once = readFileSync(paths.tasks, "utf8");
		replay();
		assert(readFileSync(paths.tasks, "utf8") === once, "journal 重放必须幂等（两次回放字节一致）");
		assert(readTaskLedger(paths).size === 1, "重放不得凭空长出工单");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("journal：updateTasks 透传 legacyUnverified（无凭据孤儿不盖章、旧包不删，与 TaskStore 同口径）", async () => {
	const { readTaskLedgerState } = await load("workflow/task-store.js");
	const { updateTasks } = await load("workflow/task-journal.js");
	const { TaskStore } = await load("workflow/task-store.js");
	// 混合旧包 fixture：v2 账本已存在（哪怕只有一条）+ 旧包里的孤儿行（没在 v2、结单历史也认不出）。
	// 这种行的迁移证据只能靠“不是无凭据”来证明，任何一次写盘都不许把它当已迁移。
	const makeFixture = (label) => {
		const dir = mkdtempSync(join(tmpdir(), `steward-journal-unverified-${label}-`));
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		writeFileSync(paths.tasks, `${JSON.stringify({
			version: 2,
			tasks: [{ taskId: "live-1", target: "w1", text: "live", state: "active", assigner: "boss", createdAt: 1000 }],
		}, null, 2)}\n`);
		writeFileSync(paths.assignedTasks, `${JSON.stringify({
			version: 1,
			tasks: [{ taskId: "orphan-1", target: "w1", text: "orphan" }],
		}, null, 2)}\n`);
		return { dir, paths };
	};
	const readHeader = (paths) => JSON.parse(readFileSync(paths.tasks, "utf8"));
	const assertUnproven = (paths, label) => {
		const header = readHeader(paths);
		assert(
			(header.legacyUnverified ?? []).includes("orphan-1"),
			`${label}：无凭据孤儿必须持久在 legacyUnverified（旧实现会变形）：${JSON.stringify({ legacyMigrated: header.legacyMigrated, legacyUnverified: header.legacyUnverified })}`,
		);
		assert(
			!(header.legacyMigrated ?? []).includes("orphan-1"),
			`${label}：无凭据孤儿不得被盖章 legacyMigrated（盖章后下次写盘会删旧包、丢修复依据）`,
		);
		assert(existsSync(paths.assignedTasks), `${label}：旧包必须保留（至少为了孤儿行）`);
	};
	const journalFixture = makeFixture("journal");
	try {
			const baseline = readTaskLedgerState(journalFixture.paths);
			assert(baseline.legacyUnverified.includes("orphan-1"), "前置：本次读应把 orphan-1 判为无凭据孤儿");
			updateTasks(journalFixture.paths, (tasks) => tasks.map((task) => ({ ...task })));
			assertUnproven(journalFixture.paths, "journal updateTasks");
			const reread = readTaskLedgerState(journalFixture.paths);
			assert(reread.legacyUnverified.includes("orphan-1"), "journal updateTasks：重读仍是无凭据孤儿");
			assert(reread.tasks.has("orphan-1") && reread.tasks.has("live-1"), "journal updateTasks：孤儿仍可见、活行不丢");
		} finally {
			rmSync(journalFixture.dir, { recursive: true, force: true });
		}
		// 同 fixture 走 TaskStore（小奚侧已传 legacyUnverified）：两路必须给出同一份头/同一条旧包去留。
		const storeFixture = makeFixture("store");
		try {
			const store = new TaskStore(storeFixture.paths);
			const added = store.mutate((tasks) => {
				tasks.set("extra-1", { taskId: "extra-1", target: "w1", text: "extra", state: "active", assigner: "boss", createdAt: 1001 });
			}, { retry: { attempts: 0, intervalMs: 0 } });
			assert(added.applied, `前置：TaskStore 写盘应成功：${added.reason ?? ""}`);
			assertUnproven(storeFixture.paths, "TaskStore");
		} finally {
			rmSync(storeFixture.dir, { recursive: true, force: true });
		}
});

await check("lock：全仓 withStateLock 调用点不传 async 回调（跨 await 持锁）", async () => {
	const offenders = [];
	for (const file of readdirSync(join(root, "src"), { recursive: true })) {
		if (!String(file).endsWith(".ts")) continue;
		const text = readFileSync(join(root, "src", String(file)), "utf8");
		// 只认「锁调用后紧跟的实参里出现 async」：正常回调 `() => {...}`、带 await 的同步块都不会命中。
		const pattern = /with(?:StateLock|PathLock|FileLock)\([^;]{0,200}?async\s*(?:\(|function|\w+\s*=>)/g;
		for (const match of text.matchAll(pattern)) {
			offenders.push(`${file}: ${match[0].split("\n")[0].trim().slice(0, 80)}`);
		}
	}
	assert(offenders.length === 0, `锁回调不得是 async（finally 会在首个 await 处提前解锁）：${JSON.stringify(offenders)}`);
});

await check("report：笔记原子写 rename 失败只清理本次 tmp，旧笔记与原始错误都保留", async () => {
	const { writeNoteFile } = await load("workflow/report.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-note-atomic-tmp-"));
	try {
		const file = notesFile(stewardPaths(dir), "w1");
		writeNoteFile(file, "旧笔记");
		// 目标换成目录：rename 文件→目录必失败，故障可重复。
		rmSync(file);
		mkdirSync(file, { recursive: true });
		let failed;
		try {
			writeNoteFile(file, "新笔记");
		} catch (error) {
			failed = error;
		}
		assert(failed, "目标被目录占住时写笔记必须失败（旧码 rename 抛错但留下 tmp）");
		assert(statSync(file).isDirectory(), "写失败不得动旧目标");
		assert(
			!readdirSync(join(stewardPaths(dir).notes)).some((name) => name.endsWith(".tmp")),
			`rename 失败不得残留 tmp：${JSON.stringify(readdirSync(join(stewardPaths(dir).notes)))}`,
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("task-model/claim：跨进程 worktreeClaim 以 owner pid 判活——活进程保留、死进程与旧记录可清", async () => {
	const { readTaskLedger } = await load("workflow/task-store.js");
	const { dir, paths } = freshProject("claim-liveness");
	const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	// 死进程：能打印 pid 后正常退出，pid 已释放（ESRCH）。
	const dead = spawnSync(process.execPath, ["-e", "console.log(process.pid)"], { encoding: "utf8" });
	const deadPid = Number(String(dead.stdout).trim());
	assert(Number.isInteger(deadPid) && deadPid > 0, `应取到已退出子进程的 pid：${JSON.stringify(dead.stdout)}`);
	// 活进程：父进程持有 stdin 管道不放，子进程 `process.stdin.resume()` 就一直活着（不靠墙钟，慢机器也不到点退出）。
	const alive = spawn(process.execPath, ["-e", "process.stdin.resume();"], { stdio: ["pipe", "ignore", "ignore"] });
	try {
		assert(Number.isInteger(alive.pid) && alive.pid > 0, "应取到活子进程 pid");
		rt.tasks.mutateAssignedTasks((tasks, markDirty) => {
			const base = { target: "w1", assigner: "m_fix", text: "claim fixture", state: "active" };
			const claim = (path, ownerPid) => ({ path, createdAt: Date.now(), ...(ownerPid ? { ownerPid } : {}) });
			tasks.set("t-claim-dead", { ...base, taskId: "t-claim-dead", worktreeClaim: claim("/claim/dead", deadPid) });
			tasks.set("t-claim-alive", { ...base, taskId: "t-claim-alive", worktreeClaim: claim("/claim/alive", alive.pid) });
			tasks.set("t-claim-legacy", { ...base, taskId: "t-claim-legacy", worktreeClaim: claim("/claim/legacy") });
			tasks.set("t-claim-self", { ...base, taskId: "t-claim-self", worktreeClaim: claim("/claim/self", process.pid) });
			markDirty();
			return true;
		});

		rt.resumeTasks();

		const ledger = readTaskLedger(paths);
		assert(!ledger.get("t-claim-dead")?.worktreeClaim, `拥有者已退出的 claim 必须被清理：${JSON.stringify(ledger.get("t-claim-dead"))}`);
		assert(ledger.get("t-claim-alive")?.worktreeClaim?.path === "/claim/alive", `活进程的 claim 严禁误清：${JSON.stringify(ledger.get("t-claim-alive"))}`);
		assert(!ledger.get("t-claim-legacy")?.worktreeClaim, `无 owner 字段的旧记录按旧语义清理：${JSON.stringify(ledger.get("t-claim-legacy"))}`);
		assert(ledger.get("t-claim-self")?.worktreeClaim?.path === "/claim/self", `本进程自己的 claim 必须保留：${JSON.stringify(ledger.get("t-claim-self"))}`);
		assert(ledger.get("t-claim-dead")?.state === "active" && ledger.get("t-claim-alive")?.state === "active", "清理只动 claim，不得改任务状态");
		// 兼容：`ownerPid` 必须随账本落盘往返（读盘对未知字段原样透传，不另改读写通路）。
		const raw = readFileSync(paths.tasks, "utf8");
		assert(JSON.parse(raw).tasks.some((t) => t.taskId === "t-claim-alive" && t.worktreeClaim?.ownerPid === alive.pid), `ownerPid 应原样落盘：${raw.slice(0, 200)}`);
		const rtAgain = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		rtAgain.resumeTasks();
		assert(
			readTaskLedger(paths).get("t-claim-alive")?.worktreeClaim?.ownerPid === alive.pid,
			"重新起进程再扫一轮，活进程的 claim 仍必须留着",
		);
		// 死进程的目录被释放后必须能重新认领（新登记带新 owner pid，不再被下一轮恢复清理误删）。
		rtAgain.tasks.mutateAssignedTasks((tasks, markDirty) => {
			const rec = tasks.get("t-claim-dead");
			assert(rec !== undefined, "清理只该删 claim，不得删任务行");
			rec.worktreeClaim = { path: "/claim/dead", createdAt: Date.now(), ownerPid: process.pid };
			markDirty();
			return true;
		});
		rtAgain.resumeTasks();
		assert(readTaskLedger(paths).get("t-claim-dead")?.worktreeClaim?.path === "/claim/dead", "释放后的目录必须可被重新认领且不被清掉");
	} finally {
		alive.stdin?.destroy();
		alive.kill("SIGKILL");
	}
});

await check("task-model/claim-instance：同进程多实例按 ownerInstanceId 判活——停机主动释放，失活实例可清，活实例保留", async () => {
	const { readTaskLedger } = await load("workflow/task-store.js");
	const { dir, paths } = freshProject("claim-instance-liveness");
	const rt1 = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	const rt2 = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	try {
		rt1.tasks.mutateAssignedTasks((tasks, markDirty) => {
			tasks.set("t-claim-rt1", {
				taskId: "t-claim-rt1",
				target: "w1",
				assigner: "boss",
				text: "同进程实例认领",
				state: "active",
				worktreeClaim: {
					path: "/claim/rt1",
					createdAt: Date.now(),
					ownerPid: process.pid,
					ownerInstanceId: rt1.instanceId,
				},
			});
			tasks.set("t-claim-dead-inst", {
				taskId: "t-claim-dead-inst",
				target: "w1",
				assigner: "boss",
				text: "已注销实例残留认领",
				state: "active",
				worktreeClaim: {
					path: "/claim/dead-inst",
					createdAt: Date.now(),
					ownerPid: process.pid,
					ownerInstanceId: "stopped-instance-id",
				},
			});
			markDirty();
			return true;
		});

		// rt1 仍在运行时，rt2 的恢复不得误清 rt1 的认领，但必须清掉已注销实例的残留认领。
		rt2.resumeTasks();
		const during = readTaskLedger(paths);
		assert(
			during.get("t-claim-rt1")?.worktreeClaim?.ownerInstanceId === rt1.instanceId,
			`同进程活实例的认领必须保留：${JSON.stringify(during.get("t-claim-rt1"))}`,
		);
		assert(
			!during.get("t-claim-dead-inst")?.worktreeClaim,
			`同进程已停机实例的残留认领必须清理：${JSON.stringify(during.get("t-claim-dead-inst"))}`,
		);

		// rt1 非暂停停机后，必须主动释放自己无 run 的认领。
		rt1.stop();
		const afterStop = readTaskLedger(paths);
		assert(
			!afterStop.get("t-claim-rt1")?.worktreeClaim,
			`实例非暂停停机时必须主动释放本实例 worktreeClaim：${JSON.stringify(afterStop.get("t-claim-rt1"))}`,
		);

		// 并发落败/join 失败调用 releaseAbandonedPending 时，若同实例仍有活 pending 占着该 taskId，不得误清其 worktreeClaim。
		rt2.tasks.mutateAssignedTasks((tasks, markDirty) => {
			tasks.set("t-claim-rt2-live", {
				taskId: "t-claim-rt2-live",
				target: "w1",
				assigner: "boss",
				text: "活回合认领",
				state: "active",
				worktreeClaim: {
					path: "/claim/rt2-live",
					createdAt: Date.now(),
					ownerPid: process.pid,
					ownerInstanceId: rt2.instanceId,
				},
			});
			markDirty();
			return true;
		});
		const livePending = { target: "w1", assigner: "boss", text: "live", cancellation: new AbortController() };
		const loserPending = { target: "w1", assigner: "boss", text: "loser", cancellation: new AbortController() };
		rt2.pending.set("t-claim-rt2-live", livePending);
		rt2.tasks.releaseAbandonedPending("t-claim-rt2-live", {
			pending: loserPending,
			merge: false,
			wt: { path: "/claim/rt2-live", createdAt: Date.now() },
		});
		assert(
			readTaskLedger(paths).get("t-claim-rt2-live")?.worktreeClaim?.ownerInstanceId === rt2.instanceId,
			"并发落败或 join 失败的 releaseAbandonedPending 不得误清同实例另一条活 pending 的 worktreeClaim",
		);
		rt2.pending.delete("t-claim-rt2-live");
	} finally {
		await rt1.stopAndWait();
		rt1.stop();
		await rt2.stopAndWait();
		rt2.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("task-model/idle-isolated-branch：空闲成员首次隔离任务也必须持久化 worktreeBranch 并在开跑前刷新状态块", async () => {
	const { readTaskLedger } = await load("workflow/task-store.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-idle-isolated-branch-"));
	try {
		buildSampleTeam(dir);
		const rt = new StewardRuntime({ cwd: dir, sessionId: "sess-idle-wt", deliverToBoss: () => {} });
		const seenContexts = [];
		let branchAtRunTime;
		let contextsBeforeRun = [];
		rt.pool.say = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.setMemberDir = async () => {};
		rt.pool.setContext = async (name, ctx) => {
			if (name === "w1" && ctx?.state) seenContexts.push(ctx.state);
		};
		rt.worktrees.isolationVerdict = () => ({ isolation: true, repo: dir, reason: "" });
		rt.worktrees.isolateFor = (taskId) => ({
			isolation: true,
			record: {
				taskId,
				path: join(dir, ".fake-wt"),
				branch: `steward/${taskId}`,
				base: "main",
				createdAt: Date.now(),
			},
			lockFile: join(dir, ".fake-wt.lock"),
		});
		rt.pool.runTask = async () => {
			const ledger = readTaskLedger(rt.paths);
			branchAtRunTime = [...ledger.values()][0]?.worktreeBranch;
			contextsBeforeRun = [...seenContexts];
			return { status: "done", text: "ok" };
		};
		try {
			const created = await rt.createTask("w1", "空闲成员隔离写任务", undefined, undefined, { isolate: true });
			await rt.settlePending(5_000);
			assert(
				branchAtRunTime === `steward/${created.taskId}`,
				`空闲成员首次隔离任务在开跑前必须已落盘 worktreeBranch：实际 ${JSON.stringify(branchAtRunTime)}`,
			);
			const savedBranch = readTaskLedger(rt.paths).get(created.taskId)?.worktreeBranch;
			assert(savedBranch === `steward/${created.taskId}`, `落盘账本应保留 worktreeBranch：${JSON.stringify(savedBranch)}`);
			const lastBeforeRun = contextsBeforeRun.at(-1) ?? "";
			assert(
				lastBeforeRun.includes(`steward/${created.taskId}`) && lastBeforeRun.includes("tasks=1"),
				`开跑前最后一次推送的状态块必须已包含最新 worktree 分支与 active 态：${JSON.stringify(contextsBeforeRun)}`,
			);
		} finally {
			await rt.stopAndWait();
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("task-model/pause-resume-parallel-metrics：非写角色 4 条并行复审单跨 pause/resume 与重启后用量守恒、全员非零且不重跑已交卷单", async () => {
	const { readTaskMetrics } = await load("workflow/metrics.js");
	const makeUsage = (total) => ({
		input: Math.floor(total * 0.2),
		output: Math.floor(total * 0.1),
		cacheRead: total - Math.floor(total * 0.2) - Math.floor(total * 0.1),
		cacheWrite: 0,
		total,
	});
	const setupReviewerProject = (prefix) => {
		const { dir, paths } = freshProject(prefix);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "alan", codename: "阿岚", role: "reviewer", department: "" }]);
		saveTeam(paths, team);
		return { dir, paths };
	};

	// 场景 1：同进程内 4 条并行复审单在 pause 前产生 100k 用量，resume 后再产生 300k 并在恢复回合内全部 report(done) + finish_task。
	{
		const { dir, paths } = setupReviewerProject("pause-resume-4-same-proc");
		const rt = new StewardRuntime({ cwd: dir, sessionId: "sess-pr-4-same", deliverToBoss: () => {} });
		let runCalls = 0;
		const t1Entered = Promise.withResolvers();
		const holdFirst = Promise.withResolvers();
		const resumedEntered = Promise.withResolvers();
		const allowResumedExit = Promise.withResolvers();
		rt.pool.setContext = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.abort = async () => {
			holdFirst.resolve();
		};
		rt.pool.runTask = async (_name, _prompt, _timeout, signal) => {
			runCalls += 1;
			if (runCalls === 1) {
				t1Entered.resolve();
				await holdFirst.promise;
				if (signal?.aborted) return { status: "failed", text: "", error: "aborted" };
				return { status: "done", text: "first" };
			}
			resumedEntered.resolve();
			await allowResumedExit.promise;
			return { status: "done", text: "resumed turn done" };
		};
		rt.start();
		const emit = rt.pool.eventHandlers[0];
		try {
			const t1 = await rt.createTask("alan", "复审单 fe9ec8");
			await t1Entered.promise;
			const t2 = await rt.createTask("alan", "复审单 76a2fe");
			const t3 = await rt.createTask("alan", "复审单 d8c059");
			const t4 = await rt.createTask("alan", "复审单 f329a1");
			const ids = [t1.taskId, t2.taskId, t3.taskId, t4.taskId];

			// 暂停前 4 条同时活跃，消耗 100k / $0.20。
			emit("alan", { kind: "usage", generation: 1, usage: makeUsage(100_000), cost: 0.2 });

			const paused = await rt.pauseWork("临时暂停");
			assert(paused.ok && paused.pausedTasks === 4, `应暂停全部 4 条复审单：${JSON.stringify(paused)}`);

			const resumed = await rt.resumeWork();
			assert(resumed.ok && resumed.resumedTasks === 4, `应恢复全部 4 条复审单：${JSON.stringify(resumed)}`);
			await resumedEntered.promise;

			// 恢复后在队首回合内累计消耗到 400k / $0.80（新增 300k / $0.60），4 条陆续交卷。
			emit("alan", { kind: "usage", generation: 1, usage: makeUsage(400_000), cost: 0.8 });
			for (const id of ids) {
				emit("alan", { kind: "report", generation: 1, taskId: id, reportKind: "done", escalate: false, text: `复审完成 ${id}` });
				await new Promise((r) => setImmediate(r));
			}
			allowResumedExit.resolve();
			await rt.settlePending(5_000);

			for (const id of ids) {
				const fin = await rt.finishTask("boss", id, { outcome: "done", summary: "验收通过" });
				assert(fin.ok, `结单应成功：${id} -> ${JSON.stringify(fin)}`);
			}

			assert(runCalls === 2, `已提前交卷的队尾恢复单不得再次触发 LLM 重跑：runCalls=${runCalls}`);
			const metrics = readTaskMetrics(paths).filter((m) => ids.includes(m.taskId));
			assert(metrics.length === 4, `4 条复审单应各写恰 1 条指标记录：${JSON.stringify(metrics)}`);
			for (const id of ids) {
				const rec = metrics.find((m) => m.taskId === id);
				assert(rec && rec.usage.total > 0 && rec.cost > 0, `任务 ${id} 不得出现 0 用量/0 费用：${JSON.stringify(rec)}`);
			}
			const totalTokens = metrics.reduce((acc, m) => acc + m.usage.total, 0);
			const totalCost = metrics.reduce((acc, m) => acc + m.cost, 0);
			assert(totalTokens === 400_000, `4 条复审单总 token 应守恒等于 400000，实际 ${totalTokens}`);
			assert(Math.abs(totalCost - 0.8) < 1e-6, `4 条复审单总费用应守恒等于 0.8，实际 ${totalCost}`);
		} finally {
			holdFirst.resolve();
			allowResumedExit.resolve();
			await rt.stopAndWait();
			rt.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	}

	// 场景 2：pause 期间发生 /reload 或重启（新 StewardRuntime 实例）——pause.json 必须无损恢复暂停前分摊桶并继续分摊恢复后消耗。
	{
		const { dir, paths } = setupReviewerProject("pause-resume-4-reload");
		const rt1 = new StewardRuntime({ cwd: dir, sessionId: "sess-pr-4-reload", deliverToBoss: () => {} });
		const t1Entered = Promise.withResolvers();
		const holdFirst = Promise.withResolvers();
		rt1.pool.setContext = async () => {};
		rt1.pool.insert = async () => "";
		rt1.pool.say = async () => {};
		rt1.pool.abort = async () => {
			holdFirst.resolve();
		};
		rt1.pool.runTask = async (_name, _prompt, _timeout, signal) => {
			t1Entered.resolve();
			await holdFirst.promise;
			if (signal?.aborted) return { status: "failed", text: "", error: "aborted" };
			return { status: "done", text: "first" };
		};
		rt1.start();
		const emit1 = rt1.pool.eventHandlers[0];
		let ids = [];
		try {
			const t1 = await rt1.createTask("alan", "跨重载复审 1");
			await t1Entered.promise;
			const t2 = await rt1.createTask("alan", "跨重载复审 2");
			const t3 = await rt1.createTask("alan", "跨重载复审 3");
			const t4 = await rt1.createTask("alan", "跨重载复审 4");
			ids = [t1.taskId, t2.taskId, t3.taskId, t4.taskId];
			emit1("alan", { kind: "usage", generation: 1, usage: makeUsage(200_000), cost: 0.4 });
			const paused = await rt1.pauseWork("重启前暂停");
			assert(paused.ok && paused.pausedTasks === 4, `重启前应暂停 4 条任务：${JSON.stringify(paused)}`);
		} finally {
			holdFirst.resolve();
			await rt1.stopAndWait();
			rt1.stop();
		}

		// 重建全新 Runtime 模拟 /reload 或重启。
		const rt2 = new StewardRuntime({ cwd: dir, sessionId: "sess-pr-4-reload", deliverToBoss: () => {} });
		const resumedEntered = Promise.withResolvers();
		const allowResumedExit = Promise.withResolvers();
		rt2.pool.setContext = async () => {};
		rt2.pool.insert = async () => "";
		rt2.pool.say = async () => {};
		rt2.pool.runTask = async () => {
			resumedEntered.resolve();
			await allowResumedExit.promise;
			return { status: "done", text: "reloaded resume done" };
		};
		rt2.start();
		const emit2 = rt2.pool.eventHandlers[0];
		try {
			const resumed = await rt2.resumeWork();
			assert(resumed.ok && resumed.resumedTasks === 4, `重启后应恢复 4 条任务：${JSON.stringify(resumed)}`);
			await resumedEntered.promise;
			// 重启后新增 200k / $0.40（累计 400k / $0.80）。
			emit2("alan", { kind: "usage", generation: 1, usage: makeUsage(400_000), cost: 0.8 });
			for (const id of ids) {
				emit2("alan", { kind: "report", generation: 1, taskId: id, reportKind: "done", escalate: false, text: `跨重载复审完成 ${id}` });
				await new Promise((r) => setImmediate(r));
			}
			allowResumedExit.resolve();
			await rt2.settlePending(5_000);
			for (const id of ids) {
				const fin = await rt2.finishTask("boss", id, { outcome: "done", summary: "验收通过" });
				assert(fin.ok, `重启后结单应成功：${id}`);
			}
			const metrics = readTaskMetrics(paths).filter((m) => ids.includes(m.taskId));
			assert(metrics.length === 4, `重启恢复后 4 条复审单应各写恰 1 条指标：${JSON.stringify(metrics)}`);
			for (const id of ids) {
				const rec = metrics.find((m) => m.taskId === id);
				assert(rec && rec.usage.total === 100_000 && Math.abs(rec.cost - 0.2) < 1e-6, `任务 ${id} 应保留暂停前+恢复后完整分摊（100k / 0.2）：${JSON.stringify(rec)}`);
			}
		} finally {
			allowResumedExit.resolve();
			await rt2.stopAndWait();
			rt2.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	}

	// 场景 3：全新进程无 pause.json，账本已有 4 条 active 复审单；此时单条新派/重激活任务启动或仅靠 usage 事件唤醒，
	//         4 条兄弟复审单同样必须进入分摊集，不得被单条重激活任务独吞而全记 0。
	{
		const { dir, paths } = setupReviewerProject("pause-resume-4-sibling-reactivate");
		const rt = new StewardRuntime({ cwd: dir, sessionId: "sess-pr-4-sibling", deliverToBoss: () => {} });
		const ids = ["t-rev-fe9ec8", "t-rev-76a2fe", "t-rev-d8c059", "t-rev-f329a1"];
		const runEntered = Promise.withResolvers();
		const allowExit = Promise.withResolvers();
		rt.pool.setContext = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.runTask = async () => {
			runEntered.resolve();
			await allowExit.promise;
			return { status: "done", text: "done" };
		};
		rt.start();
		const emit = rt.pool.eventHandlers[0];
		try {
			rt.tasks.mutateAssignedTasks((tasks, markDirty) => {
				for (const id of ids) {
					tasks.set(id, {
						taskId: id,
						target: "alan",
						assigner: "boss",
						assignerLabel: "boss",
						text: `存量活跃复审 ${id}`,
						state: "active",
						reportPath: join(paths.reports, `${id}.md`),
						createdAt: Date.now() - 600_000,
						generation: 1,
					});
				}
				markDirty();
			});
			// 第 5 条新派任务进入 executeTaskBody：必须同时把 4 条存量 active 复审单纳入分摊集。
			const t5 = await rt.createTask("alan", "第 5 条触发任务");
			await runEntered.promise;
			emit("alan", { kind: "usage", generation: 1, usage: makeUsage(500_000), cost: 1.0 });
			for (const id of ids) {
				emit("alan", { kind: "report", generation: 1, taskId: id, reportKind: "done", escalate: false, text: `复审结论 ${id}` });
				await new Promise((r) => setImmediate(r));
			}
			allowExit.resolve();
			await rt.settlePending(5_000);
			for (const id of [...ids, t5.taskId]) {
				const fin = await rt.finishTask("boss", id, { outcome: "done", summary: "验收" });
				assert(fin.ok, `结单应成功：${id}`);
			}
			const metrics = readTaskMetrics(paths);
			for (const id of ids) {
				const rec = metrics.find((m) => m.taskId === id);
				assert(rec && rec.usage.total === 100_000 && Math.abs(rec.cost - 0.2) < 1e-6, `存量活跃复审单 ${id} 不得被单条重激活任务独吞而记 0：${JSON.stringify(rec)}`);
			}
			const m5 = metrics.find((m) => m.taskId === t5.taskId);
			assert(m5 && m5.usage.total === 100_000, `第 5 条任务应拿到自身 1/5 份额：${JSON.stringify(m5)}`);
		} finally {
			allowExit.resolve();
			await rt.stopAndWait();
			rt.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

await check("task-model/batch-finish-task：Boss 与部长 finish_task 支持 taskIds 一次批量结单（子单先于父/根单、部分失败逐项回报、RPC 与状态格式化）", async () => {
	const { createFinishTaskTool } = await load("tools/boss/finish-task.js");
	const { createMemberFinishTaskTool } = await load("tools/member/finish-task.js");
	const { describeTool } = await load("workflow/status.js");
	const { dir, paths } = freshProject("batch-finish-task");
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "m1", codename: "阿诚", role: "manager", department: "研发部" },
		{ name: "w1", codename: "阿宁", role: "worker", department: "研发部" },
		{ name: "w2", codename: "阿澄", role: "worker", department: "研发部" },
	]);
	team.departments = [{ name: "研发部", manager: "m1", members: ["m1", "w1", "w2"] }];
	saveTeam(paths, team);

	const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	rt.start();
	rt.pool.setContext = async () => {};
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	try {
		const now = Date.now();
		// 1) Boss 一次批量结单：故意把根任务 t-root 排在最前且重复传 t-sub1，应自动拓扑排序先结子单再结根单
		rt.tasks.mutateAssignedTasks((tasks, markDirty) => {
			tasks.set("t-root", {
				taskId: "t-root",
				target: "boss",
				assigner: "boss",
				assignerLabel: "boss",
				text: "总目标根任务",
				state: "active",
				reportPath: `${paths.reports}/t-root.md`,
				createdAt: now,
			});
			tasks.set("t-sub1", {
				taskId: "t-sub1",
				target: "m1",
				assigner: "boss",
				assignerLabel: "boss",
				parentTaskId: "t-root",
				rootTaskId: "t-root",
				text: "子任务 1",
				state: "pending_review",
				reportedDone: true,
				reportPath: `${paths.reports}/t-sub1.md`,
				createdAt: now,
				generation: 1,
			});
			tasks.set("t-sub2", {
				taskId: "t-sub2",
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				parentTaskId: "t-root",
				rootTaskId: "t-root",
				text: "子任务 2",
				state: "pending_review",
				reportedDone: true,
				reportPath: `${paths.reports}/t-sub2.md`,
				createdAt: now,
				generation: 1,
			});
			markDirty();
		}, { strict: true });

		const clearedPlans = [];
		const bossTool = createFinishTaskTool(() => rt, (entry) => clearedPlans.push(entry));
		const batchRes = await bossTool.execute(
			"call-batch-1",
			{ taskIds: ["t-root", "t-sub1", "t-sub2", "t-sub1"] },
			undefined,
			undefined,
			{},
		);
		assert(!batchRes.isError, `乱序传入 [根单, 子单1, 子单2] 应一次批量结清：${batchRes.content[0]?.text}`);
		assert(batchRes.details?.status === "batch" && batchRes.details.succeeded === 3 && batchRes.details.failed === 0, `回执明细应记 3 成功 0 失败：${JSON.stringify(batchRes.details)}`);
		assert(rt.assignedTasks.size === 0, `批量结单后账本应清空，实际剩余：${[...rt.assignedTasks.keys()].join(",")}`);
		assert(clearedPlans.some((entry) => entry.taskId === "t-root" && entry.bossPlan === null), `批量结清含根单时应写入 bossPlan=null 快照：${JSON.stringify(clearedPlans)}`);

		// 2) 部分失败不阻断：1 条待验收成功 + 1 条尚有未结子单的父任务拒 done + 1 条不存在
		rt.tasks.mutateAssignedTasks((tasks, markDirty) => {
			tasks.set("t-ok", {
				taskId: "t-ok",
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "可结单",
				state: "pending_review",
				reportedDone: true,
				reportPath: `${paths.reports}/t-ok.md`,
				createdAt: now,
				generation: 1,
			});
			tasks.set("t-parent-blocked", {
				taskId: "t-parent-blocked",
				target: "m1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "还有未结子单的父任务",
				state: "pending_review",
				reportedDone: true,
				reportPath: `${paths.reports}/t-parent-blocked.md`,
				createdAt: now,
				generation: 1,
			});
			tasks.set("t-open-child", {
				taskId: "t-open-child",
				target: "w2",
				assigner: "m1",
				assignerLabel: "阿诚",
				assignerDepartment: "研发部",
				parentTaskId: "t-parent-blocked",
				text: "未在本次批次里的在途子单",
				state: "active",
				reportPath: `${paths.reports}/t-open-child.md`,
				createdAt: now,
				generation: 1,
			});
			markDirty();
		}, { strict: true });
		const partialRes = await bossTool.execute(
			"call-batch-2",
			{ taskIds: ["t-ok", "t-parent-blocked", "t-ghost"] },
			undefined,
			undefined,
			{},
		);
		assert(partialRes.isError === true, `部分失败应标 isError=true 提醒模型：${JSON.stringify(partialRes)}`);
		assert(partialRes.details?.status === "batch" && partialRes.details.succeeded === 1 && partialRes.details.failed === 2, `应精确统计 1 成功 2 失败：${JSON.stringify(partialRes.details)}`);
		assert(!rt.assignedTasks.has("t-ok") && rt.assignedTasks.has("t-parent-blocked"), "成功的 t-ok 应已移除，失败的 t-parent-blocked 应保留");

		// 3) 部长侧 finish_task 经 member_rpc 一次批量结清多条下属工单
		rt.tasks.mutateAssignedTasks((tasks, markDirty) => {
			tasks.set("t-m1", {
				taskId: "t-m1",
				target: "w1",
				assigner: "m1",
				assignerLabel: "阿诚",
				assignerDepartment: "研发部",
				assignerGeneration: 1,
				text: "研发任务 A",
				state: "pending_review",
				reportedDone: true,
				reportPath: `${paths.reports}/t-m1.md`,
				createdAt: now,
				generation: 1,
			});
			tasks.set("t-m2", {
				taskId: "t-m2",
				target: "w2",
				assigner: "m1",
				assignerLabel: "阿诚",
				assignerDepartment: "研发部",
				assignerGeneration: 1,
				text: "研发任务 B",
				state: "pending_review",
				reportedDone: true,
				reportPath: `${paths.reports}/t-m2.md`,
				createdAt: now,
				generation: 1,
			});
			markDirty();
		}, { strict: true });

		const memberTool = createMemberFinishTaskTool(
			1,
			() => true,
			async (event) => rt.delivery.handleMemberRpc({ name: "m1", generation: 1 }, event),
		);
		const emptyRefusal = await memberTool.execute("m-empty", {});
		assert(emptyRefusal.isError === true, "空 taskId/taskIds 应拒绝");

		const mgrBatch = await memberTool.execute("m-batch", { taskIds: ["t-m1", "t-m2"] });
		assert(!mgrBatch.isError, `部长经 member_rpc 批量结单应成功：${mgrBatch.content[0]?.text}`);
		assert(!rt.assignedTasks.has("t-m1") && !rt.assignedTasks.has("t-m2"), "部长批量结单后两条下属工单均应移除");

		// 4) 状态格式化兼容 taskIds
		const detail = describeTool("finish_task", { taskIds: ["t-m1", "t-m2"], outcome: "done" });
		assert(detail === "finish_task t-m1、t-m2 结单", `describeTool 应展示批量任务号：${detail}`);
	} finally {
		await rt.stopAndWait();
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});
