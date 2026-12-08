import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import {
	tmpdir,
} from "node:os";
import {
	join,
} from "node:path";
import {
	BOSS_PROMPT,
	ROLE_PROMPTS,
	STAFFING_EMPTY_PROMPT,
	StewardRuntime,
	assert,
	buildBossPrompt,
	buildTaskStaffingPrompt,
	check,
	freshProject,
	hireApproved,
	hireMembers,
	hostModule,
	load,
	loadTeam,
	rolePrompt,
	runStewardCommand,
	saveTeam,
	stewardPaths,
} from "./lib/context.mjs";

// ---------------------------------------------------------------- prompts：统一角色提示词与可选项目补充
await check("prompts：boss 内置提示词聚焦团队控制，可选自定义 boss.md 仅作补充追加且不覆盖内置规则", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-prompt-boss-"));
	const paths = stewardPaths(dir);
	const baseline = buildBossPrompt(paths);
	assert(baseline === BOSS_PROMPT, "无自定义 boss.md 时应直接返回统一内置 BOSS_PROMPT，不再额外拼默认性格段");
	assert(baseline.includes("create_task") && baseline.includes("update_task") && baseline.includes("`plan`"), "默认 boss 提示应包含核心控制原语");

	mkdirSync(paths.agents, { recursive: true });
	writeFileSync(join(paths.agents, "boss.md"), "说话像老船长，简短果断。", "utf8");
	const custom = buildBossPrompt(paths);
	assert(custom.startsWith(BOSS_PROMPT), "自定义 boss.md 不能覆盖掉内置提示词");
	assert(custom.includes("说话像老船长，简短果断。"), "自定义 boss.md 应作为补充生效");
	rmSync(dir, { recursive: true, force: true });
});

await check("prompts：成员使用统一角色提示词，仅在存在 agents/<role|name>.md 时追加补充且不重复", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-prompt-role-"));
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "阿岩", role: "worker", department: "core" },
	]);

	const def = rolePrompt(team, team.members["w1"], paths);
	const departmentLine = "你是「core」部门的成员。\n";
	assert(def.startsWith(departmentLine), "成员提示词第一行应写明所属部门");
	assert(def.includes("## 说话方式（硬要求）"), "应包含成员共用纪律");
	assert(def.includes(ROLE_PROMPTS.worker), "应包含统一的 worker 角色提示词");
	assert(!def.includes("## 角色补充") && !def.includes("## 成员补充"), "无自定义文件时不应拼空补充段落");

	mkdirSync(paths.agents, { recursive: true });
	writeFileSync(join(paths.agents, "worker.md"), "偏爱小步提交和先写断言。", "utf8");
	writeFileSync(join(paths.agents, "w1.md"), "擅长排查 TypeScript 类型与构建问题。", "utf8");

	const layered = rolePrompt(team, team.members["w1"], paths);
	assert(layered.startsWith(departmentLine), "自定义补充应排在部门身份之后");
	assert(layered.includes(ROLE_PROMPTS.worker), "自定义角色补充不应覆盖内置角色提示词");
	assert(layered.includes("偏爱小步提交和先写断言。"), "应追加角色补充文件 worker.md");
	assert(layered.includes("擅长排查 TypeScript 类型与构建问题。"), "应追加成员补充文件 w1.md");

	const sameName = rolePrompt(team, { ...team.members["w1"], name: "worker", codename: "阿铁" }, paths);
	const matches = sameName.match(/偏爱小步提交和先写断言。/g) ?? [];
	assert(matches.length === 1, `成员名与角色同名时不应重复拼同一文件，实际 ${matches.length} 次`);

	// 兼容旧/手工编辑的 team.json：成员名恰好与其他内置角色或 boss 同名（含大小写变体）时，不应把别的角色补充误当成员补充加载
	writeFileSync(join(paths.agents, "boss.md"), "这是 boss 补充，不应混入普通成员。", "utf8");
	writeFileSync(join(paths.agents, "reviewer.md"), "这是 reviewer 角色补充。", "utf8");
	const crossRole = rolePrompt(team, { ...team.members["w1"], name: "reviewer", codename: "阿审" }, paths);
	assert(!crossRole.includes("这是 reviewer 角色补充。") && !crossRole.includes("## 成员补充"), `worker 成员名撞 reviewer 时不应串读 reviewer.md：${crossRole}`);
	const crossBoss = rolePrompt(team, { ...team.members["w1"], name: "Boss", codename: "阿总" }, paths);
	assert(!crossBoss.includes("这是 boss 补充") && !crossBoss.includes("## 成员补充"), `成员名撞 boss（含大写）时不应串读 boss.md：${crossBoss}`);

	// 写入守卫与 hire 校验同样必须拒绝保留角色名及 Boss 大小写变体，防止覆写共享角色/boss 提示词
	const { validateHireMembers } = await load("team/team.js");
	const { writeMemberPersona } = await load("prompts/roles.js");
	for (const reserved of ["boss", "Boss", "reviewer", "Manager", "worker", "planner"]) {
		let hireRejected = false;
		try {
			validateHireMembers(team, paths, [{ name: reserved, codename: `测试${reserved}`, role: "worker" }]);
		} catch {
			hireRejected = true;
		}
		assert(hireRejected, `validateHireMembers 必须拒绝保留名 ${reserved}`);

		let writeRejected = false;
		try {
			writeMemberPersona(paths, reserved, "恶意覆盖");
		} catch {
			writeRejected = true;
		}
		assert(writeRejected, `writeMemberPersona 必须拒绝覆写保留文件 ${reserved}`);
	}
	assert(readFileSync(join(paths.agents, "boss.md"), "utf8").includes("这是 boss 补充"), "boss.md 不得被覆写");
	rmSync(dir, { recursive: true, force: true });
});

await check("prompts：全角色与 boss 模板无残留占位符，关键交付标题与回执摘要规则对齐", async () => {
	const { summarizeReceipt } = await load("workflow/report.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-prompt-all-"));
	try {
		const paths = stewardPaths(dir);
		const boss = buildBossPrompt(paths);
		assert(!/\{\{[^}]+\}\}/.test(boss), "boss 提示词不应包含未展开占位符");
		for (const keyword of ["create_task", "update_task", "`plan`", "isolate: true", 'mode: "any"', 'mode: "all"', "worktree", "rework_task", "finish_task"]) {
			assert(boss.includes(keyword), `boss 控制提示词应包含关键协作约定：${keyword}`);
		}

		// 空团队与已有团队的按需建制指引无残留占位符且含关键建制规范
		const emptyTeam = loadTeam(paths);
		const emptyStaffing = buildTaskStaffingPrompt(emptyTeam);
		assert(emptyStaffing === STAFFING_EMPTY_PROMPT && !/\{\{[^}]+\}\}/.test(emptyStaffing), "空团队建制指引不应有未展开占位符");
		for (const keyword of ["简单任务", "中等任务", "高难任务", "常驻部门", 'dept({ action: "create"', "hire"]) {
			assert(emptyStaffing.includes(keyword), `空团队招募指引应包含：${keyword}`);
		}

		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "阿管", role: "manager", department: "core" },
			{ name: "w1", codename: "阿岩", role: "worker", department: "core" },
			{ name: "r1", codename: "林清", role: "reviewer", department: "core" },
			{ name: "p1", codename: "知微", role: "planner", department: "core" },
		]);
		const existingStaffing = buildTaskStaffingPrompt(team);
		assert(!/\{\{[^}]+\}\}/.test(existingStaffing), "已有团队建制评估指引不应有未展开占位符");
		assert(existingStaffing.includes("已有 4 名成员") && existingStaffing.includes("优先复用空闲成员"), `已有团队建制指引应含现状与复用评估：${existingStaffing}`);
		for (const name of ["m1", "w1", "r1", "p1"]) {
			const prompt = rolePrompt(team, team.members[name], paths);
			assert(!/\{\{[^}]+\}\}/.test(prompt), `${name} 提示词不应包含未展开占位符`);
			assert(prompt.includes("[STEWARD ACTIVE]"), `${name} 提示词应说明动态状态块 [STEWARD ACTIVE] 语义`);
			assert(prompt.includes('kind: "progress"'), `${name} 提示词应强调阶段性发现或进展主动上报`);
			assert(prompt.includes('kind: "done"'), `${name} 提示词应说明交卷验收流程`);
			assert(prompt.includes("固定交付模板") || prompt.includes("固定向上汇总模板"), `${name} 提示词应给出明确交付模板`);
			// 验证模板里声明的要点头能被 summarizeReceipt 精准抽取。
			const headers = [...prompt.matchAll(/`(结论|改动|改动文件|验证|风险|阻塞|下一步|未决假设)：`/g)].map((m) => m[1]);
			assert(headers.length >= 3, `${name} 模板应包含至少 3 个结构化要点头，实际：${headers.join("、")}`);
			const sample = [
				...headers.map((h) => `${h}：示例内容-${h}`),
				...Array.from({ length: 30 }, (_, i) => `细节过程行 ${i}：${"a".repeat(25)}`),
			].join("\n");
			const summary = summarizeReceipt(sample, undefined, `t-${name}`, `t-${name}.md`, 300);
			for (const h of headers.slice(0, 3)) {
				assert(summary.includes(`示例内容-${h}`), `${name} 模板要点头「${h}：」应被 summarizeReceipt 精准抽取：${summary}`);
			}
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("prompts：hire 传入 persona 会落盘到 agents/<name>.md 并写入成员 prompt；落盘原子、读取故障回退默认", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-prompt-hire-"));
	const runtime = new StewardRuntime({
		cwd: dir,
		confirm: async () => true,
		deliverToBoss: () => {},
		onChange: () => {},
	});
	const bound = [];
	const origBindRole = runtime.pool.bindRole.bind(runtime.pool);
	runtime.pool.bindRole = (name, role, prompt, identity) => {
		bound.push({ name, role, prompt });
		origBindRole(name, role, prompt, identity);
	};
	const res = await hireApproved(runtime, [
		{ name: "r1", codename: "林清", role: "reviewer", department: "review", persona: "专盯并发竞态和错误处理遗漏。" },
	]);
	assert(res.ok, `hire 应该成功：${res.message}`);
	const file = join(runtime.paths.agents, "r1.md");
	assert(existsSync(file), "persona 应落盘到 .pi/steward/agents/r1.md");
	assert(readFileSync(file, "utf8").trim() === "专盯并发竞态和错误处理遗漏。", "落盘内容应与传入 persona 一致");
	const entry = bound.find((b) => b.name === "r1");
	assert(entry && entry.prompt.includes("专盯并发竞态和错误处理遗漏。"), "bindRole 传入的 prompt 应带上成员人设");

	// 原子写：rename 换目录项，旧 inode 在替换前仍被占用，写后 inode 必然变化；
	// 直接 writeFileSync 会原地截断同一 inode，这条断言在修复前会红。
	const { writeMemberPersona } = await load("prompts/roles.js");
	const inoBefore = statSync(file).ino;
	writeMemberPersona(runtime.paths, "r1", "改后的人设");
	assert(readFileSync(file, "utf8") === "改后的人设\n", "原子替换后应读到完整新人设");
	assert(statSync(file).ino !== inoBefore, "成员人设应通过 tmp+rename 换新 inode，而非原地覆盖");
	// 新 inode 默认按 umask 取 0o644：用户收紧到 0o600 的人设不能被覆盖时悄悄放宽（R-15）。
	chmodSync(file, 0o600);
	writeMemberPersona(runtime.paths, "r1", "再改一次的人设");
	assert(readFileSync(file, "utf8") === "再改一次的人设\n", "收紧权限后人设仍应能写回");
	assert((statSync(file).mode & 0o777) === 0o600, `已存在的 0o600 人设写入后必须仍为 0o600，实际 ${(statSync(file).mode & 0o777).toString(8)}`);

	// 补充文件变成目录/读取失败时必须优雅忽略并回退内置提示词，不能把每轮的提示词拼装整体打断。
	const unreadableTeam = loadTeam(runtime.paths);
	rmSync(file);
	mkdirSync(file);
	mkdirSync(join(runtime.paths.agents, "reviewer.md"));
	mkdirSync(join(runtime.paths.agents, "boss.md"));
	assert(buildBossPrompt(runtime.paths) === BOSS_PROMPT, "boss.md 读取失败时应回退内置 boss 提示词");
	const fallback = rolePrompt(unreadableTeam, unreadableTeam.members["r1"], runtime.paths);
	assert(fallback.includes(ROLE_PROMPTS.reviewer) && !fallback.includes("## 角色补充"), "角色/成员补充文件读取失败时应回退内置角色提示词");
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

await check("请求归属：同请求号的结论分别回到各自发起人", async () => {
	const { dir, paths, team } = freshProject("request-owner");
	hireMembers(team, paths, [
		{ name: "m1", role: "manager", department: "one" },
		{ name: "m2", role: "manager", department: "two" },
	]);
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	const replies = [];
	runtime.pool.insert = async (name, text) => { replies.push({ name, text }); return ""; };
	runtime.createTask = async (_target, _task, assigner) => ({ ok: true, taskId: `${assigner}-task` });
	try {
		runtime.start();
		const handler = runtime.pool.eventHandlers[0];
		handler("m1", { kind: "delegate", requestId: "same-id", target: "m2", task: "第一项", generation: 1 });
		handler("m2", { kind: "delegate", requestId: "same-id", target: "m1", task: "第二项", generation: 1 });
		await new Promise((resolve) => setImmediate(resolve));
		assert(replies.length === 2, "每个请求应收到一次结论");
		assert(replies.some(({ name, text }) => name === "m1" && text.includes("task m1-task")), "m1 应收到自己的结论");
		assert(replies.some(({ name, text }) => name === "m2" && text.includes("task m2-task")), "m2 应收到自己的结论");
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("暂离：晚到的任务结算不写报告也不回执", async () => {
	const { dir, paths, team } = freshProject("late-receipt");
	hireMembers(team, paths, [{ name: "w1", role: "worker" }]);
	saveTeam(paths, team);
	const receipts = [];
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: (text) => receipts.push(text) });
	const running = Promise.withResolvers();
	const settled = Promise.withResolvers();
	runtime.pool.runTask = async () => { running.resolve(); return settled.promise; };
	runtime.pool.abort = async () => {
		settled.resolve({ status: "done", text: "旧结果" });
		await new Promise((resolve) => setImmediate(resolve));
	};
	try {
		const task = await runtime.talk("w1", "一单任务");
		await running.promise;
		assert((await runtime.fire(["w1"])).ok, "暂离应完成");
		assert(!existsSync(task.reportPath) && receipts.length === 0, "叫停后晚到的答复不应落盘或投递");
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("停止：按成员或全员取消在跑和排队的任务，保留会话", async () => {
	const { dir, paths, team } = freshProject("stop-members");
	hireMembers(team, paths, [{ name: "w1", codename: "阿岩" }, { name: "w2", codename: "小满" }]);
	saveTeam(paths, team);
	const stripTiming = (t) => ({
		...t,
		revision: undefined,
		members: Object.fromEntries(
			Object.entries(t.members).map(([k, v]) => [k, { ...v, totalActiveMs: undefined }]),
		),
	});
	const roster = JSON.stringify(stripTiming(loadTeam(paths)));
	const receipts = [];
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: (text) => receipts.push(text) });
	const aborts = [];
	const running = new Map();
	const notices = [];
	let newTask = false;
	runtime.pool.abort = async (name) => { aborts.push(name); };
	runtime.pool.runTask = async (name, _text, _timeout, signal) => {
		if (newTask) return { status: "done", text: "重新接活成功" };
		running.set(name, signal);
		return new Promise((resolve) => {
			signal.addEventListener("abort", () => resolve({ status: "done", text: "迟到的答复" }), { once: true });
		});
	};
	const command = (args) => runStewardCommand(args, {
		runtime, ui: { enter() {}, refresh() {} },
		ctx: { cwd: dir, ui: { notify: (text, level) => notices.push({ text, level }) } },
	});
	try {
		runtime.start();
		runtime.focusOn("w1");
		const session = runtime.pool.sessionOf("w1");
		const stopped = await runtime.talk("w1", "在跑的活");
		const queued = await runtime.talk("w1", "排队的活");
		const other = await runtime.talk("w2", "另外一人正在跑");
		await new Promise((resolve) => setImmediate(resolve));
		await command("stop 阿岩");
		assert(aborts.join(",") === "w1" && running.get("w1")?.aborted, "按代号应只停止对应成员");
		assert(!running.get("w2")?.aborted && runtime.focus === "w1", "其他成员和当前焦点保持原样");
		assert(runtime.tracker.get("w1")?.state === "idle", "停止后应回到 idle");
		await command("stop all");
		assert(running.get("w2")?.aborted && runtime.tracker.get("w2")?.state === "idle", "stop all 应停止剩余任务");
		assert((await runtime.settlePending(1000)).abandoned.length === 0, "排队的任务应取消");
		assert([stopped, queued, other].every((task) => !existsSync(task.reportPath)) && receipts.length === 0, "取消的任务不能发迟到回执");
		assert(notices.every(({ level }) => level === "info"), "成功停止应给出确认");
		assert(JSON.stringify(stripTiming(loadTeam(paths))) === roster && runtime.pool.sessionOf("w1") === session, "花名册和会话必须保留");
		newTask = true;
		const next = await runtime.talk("w1", "再接一单");
		await runtime.settlePending(1000);
		assert(readFileSync(next.reportPath, "utf8").includes("重新接活成功"), "停止的成员应能再次接活");

		const pool = new hostModule.RackPool({ cwd: dir, rackSize: 1 });
		const connecting = Promise.withResolvers();
		let sent = false;
		pool.ensureMember = async () => {
			await connecting.promise;
			return { send: async () => { sent = true; return {}; } };
		};
		const followUp = pool.insert("w1", "等待连接的通知").catch((error) => error);
		await pool.abort("w1");
		connecting.resolve();
		assert((await followUp) instanceof Error && !sent, "停止应取消等待连接后才发出的通知");
		await pool.insert("w1", "停活之后收到的新通知");
		assert(sent, "新通知应能正常发出");
		await pool.shutdownAndWait();
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("prompts：/steward 下发任务时按花名册单次隐藏注入建制指引（空团队招募 / 已有团队评估 / 回执不误消费）", async () => {
	const { default: install } = await load("extension/steward.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-staffing-hook-"));
	const paths = stewardPaths(dir);
	const handlers = new Map();
	const commands = new Map();
	const sentUser = [];
	const pi = {
		on: (name, fn) => handlers.set(name, fn),
		registerCommand: (name, def) => commands.set(name, def),
		registerTool: () => {},
		appendEntry: () => {},
		sendMessage: () => {},
		sendUserMessage: (text) => sentUser.push(text),
		setActiveTools: () => {},
		getActiveTools: () => [],
	};
	install(pi);
	const ctx = {
		cwd: dir,
		hasUI: false,
		ui: {
			notify: () => {},
			setStatus: () => {},
			setWidget: () => {},
			setFooter: () => {},
			setEditorComponent: () => {},
			setTitle: () => {},
		},
		sessionManager: {
			getSessionId: () => "sess-staffing",
			getEntries: () => [],
			getBranch: () => [],
		},
	};
	try {
		await handlers.get("session_start")({ reason: "startup" }, ctx);
		const beforeStart = handlers.get("before_agent_start");

		// 1) /steward start 无任务：不触发建制指引
		await commands.get("steward").handler("start", ctx);
		const idleEv = { messageType: "user", prompt: "[from user]\n随便聊聊", systemPromptOptions: { sections: {} } };
		const idleRes = await beforeStart(idleEv, ctx);
		assert(!idleRes?.message, `无任务的 /steward start 不应注入建制指引：${JSON.stringify(idleRes)}`);
		assert(idleEv.systemPromptOptions.sections["steward-boss"] === BOSS_PROMPT, "系统提示词 section 应仅注入控制提示词");

		// 2) 空团队 + /steward <任务>：用户消息保持干净，before_agent_start 单次注入空团队招募指引
		sentUser.length = 0;
		await commands.get("steward").handler("修一个复杂竞态", ctx);
		assert(sentUser.at(-1) === "[from user]\n修一个复杂竞态", `用户消息气泡不应混入建制指引：${sentUser.at(-1)}`);

		// 中途收到成员回执（非 [from user]）不得误消费 pendingTaskStaffing
		const receiptEv = { messageType: "user", prompt: "[reply from 阿岩]\n已完成", systemPromptOptions: { sections: {} } };
		const receiptRes = await beforeStart(receiptEv, ctx);
		assert(!receiptRes?.message, "成员回执不得误消费或收到建制指引");

		const turn1Ev = { messageType: "user", prompt: "[from user]\n修一个复杂竞态", systemPromptOptions: { sections: {} } };
		const turn1Res = await beforeStart(turn1Ev, ctx);
		assert(
			turn1Res?.message?.customType === "steward-staffing" &&
				turn1Res.message.display === false &&
				turn1Res.message.content.includes("当前花名册为空") &&
				turn1Res.message.content.includes("简单任务") &&
				turn1Res.message.content.includes("高难任务"),
			`空团队首轮应隐藏注入三档招募指引：${JSON.stringify(turn1Res)}`,
		);
		assert(turn1Res.systemPrompt === undefined, "不应强制覆盖 systemPrompt 以保住前缀缓存");

		// 下一轮不再重复注入（one-shot）
		const turn2Res = await beforeStart(
			{ messageType: "user", prompt: "[from user]\n补充一句", systemPromptOptions: { sections: {} } },
			ctx,
		);
		assert(!turn2Res?.message, "建制指引应仅在下发任务的当轮单次注入，后续轮次不重复");

		// 3) 已有团队 + /steward <新任务>：切换为已有团队编制评估指引（含当前人数与部门摘要）
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "阿管", role: "manager", department: "研发部" },
			{ name: "w1", codename: "阿岩", role: "worker", department: "研发部" },
		]);
		team.departments = [{ name: "研发部", manager: "m1", members: ["m1", "w1"] }];
		saveTeam(paths, team);

		await commands.get("steward").handler("新增导出功能", ctx);
		const existingRes = await beforeStart(
			{ messageType: "user", prompt: "[from user]\n新增导出功能", systemPromptOptions: { sections: {} } },
			ctx,
		);
		assert(
			existingRes?.message?.customType === "steward-staffing" &&
				existingRes.message.display === false &&
				existingRes.message.content.includes("已有 2 名成员") &&
				existingRes.message.content.includes("研发部") &&
				existingRes.message.content.includes("优先复用空闲成员"),
			`已有团队下发新任务应注入编制评估指引：${JSON.stringify(existingRes)}`,
		);

		await handlers.get("session_shutdown")({ reason: "exit" }, ctx);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("状态块：段落标记缩进统一识别 Unicode 空白与既有零宽集合，普通正文、断行与字符逐字保持", async () => {
	const { sanitizeSectionPayload } = await load("workflow/inject.js");
	// 行首非可见空白后的段落标记一律缩进两格；既有零宽字符必须原样保留，不做清洗。
	const invisibleHeads = [" ", "\t", "\u00a0", "\u3000", "\ufeff", "\u200b", "\u200c", "\u200d", "\u2060"];
	for (const ch of invisibleHeads) {
		const input = `${ch}[body]\n${ch}</note>\n普通正文`;
		assert(
			sanitizeSectionPayload(input) === `  ${ch}[body]\n  ${ch}</note>\n普通正文`,
			`行首 ${JSON.stringify(ch)} 后的段落标记应统一缩进两格且字符逐字保留：${JSON.stringify(sanitizeSectionPayload(input))}`,
		);
	}

	const mixed = "第一段\r\n第二段\n  [body]\n\t</note>\n第三段 \u200b 正文";
	assert(
		sanitizeSectionPayload(mixed) === "第一段\n第二段\n    [body]\n  \t</note>\n第三段 \u200b 正文",
		`CRLF 归一、既有缩进保留与断行行为应稳定：${JSON.stringify(sanitizeSectionPayload(mixed))}`,
	);
	const inline = "保留行内 [inline] 与 </x> 标记，不因缩进而破坏正文";
	assert(sanitizeSectionPayload(inline) === inline, `行内标记不得被缩进：${JSON.stringify(sanitizeSectionPayload(inline))}`);
	const zeroWidthBody = "夹杂\u200b零宽的普通正文";
	assert(sanitizeSectionPayload(zeroWidthBody) === zeroWidthBody, "正文中的零宽字符必须逐字节保留");
});

await check("Persona：rename 失败只清本次独占的 tmp，占位目标与临时哨兵都原样保留", async () => {
	const { join } = await import("node:path");
	const { tmpdir } = await import("node:os");
	const { stewardPaths } = await load("project/paths.js");
	const { writeMemberPersona } = await load("prompts/roles.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-persona-atomic-"));
	try {
		const paths = stewardPaths(dir);
		mkdirSync(paths.agents, { recursive: true });
		const file = join(paths.agents, "w1.md");
		// 目标换成目录：rename 文件→目录必失败，故障可重复。
		mkdirSync(file, { recursive: true });
		writeFileSync(join(file, "keep.txt"), "占位目录里的旧内容");
		const sentinel = `${file}.${process.pid}.tmp`;
		writeFileSync(sentinel, "预存哨兵");
		let failed;
		try {
			writeMemberPersona(paths, "w1", "新人设");
		} catch (error) {
			failed = error;
		}
		assert(failed, "目标被目录占住时人设写入必须失败");
		assert(statSync(file).isDirectory(), "写失败不得动旧目标");
		assert(readFileSync(join(file, "keep.txt"), "utf8") === "占位目录里的旧内容", "旧目标内容必须原样保留");
		assert(readFileSync(sentinel, "utf8") === "预存哨兵", "预存同名 tmp 不是本次创建，必须原样保留");
		assert(
			readdirSync(paths.agents).every((name) => name === "w1.md" || name === `w1.md.${process.pid}.tmp`),
			`rename 失败不得残留本次 tmp：${JSON.stringify(readdirSync(paths.agents))}`,
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("回执摘要：失败回执与长答复都把「详见」后缀算进 600 上限，主文本与后缀仍可读", async () => {
	const { summarizeReceipt } = await load("workflow/report.js");
	const reportFileName = "t-report-limit.md";
	const error = `E${"x".repeat(620)}`;
	const failure = summarizeReceipt("", error, "t-error-limit", reportFileName, 600);
	assert(failure.length <= 600, `失败回执不得超过 600，实际 ${failure.length}`);
	assert(failure.includes("详见") && failure.includes(reportFileName), `失败回执必须保留详见后缀：${failure}`);
	assert(failure.startsWith(`[task t-error-limit failed] E`), `失败回执必须保留主文本开头：${failure}`);

	const longReply = `结论：${"正文".repeat(305)}`;
	const long = summarizeReceipt(longReply, undefined, "t-long-limit", reportFileName, 600);
	assert(long.length <= 600, `长答复回执不得超过 600，实际 ${long.length}`);
	assert(long.includes("已摘要") && long.includes(reportFileName), `长答复回执必须保留详见后缀：${long}`);
	assert(long.startsWith("结论：正文"), `长答复回执必须保留主文本开头：${long}`);
});

await check("M13：`--password/--api-key` 这类空格取值的命令行参数也要脱敏，不得原样进超时诊断", () => {
	// 超时诊断（toolSummary）最终会写进报告与回执：M13 只认 `KEY=value` 赋值式，
	// 空格传值的长选项（`deploy --password <明文>`）会整串原样落盘。
	const command = "deploy --password hunter2plain --api-key AKIA1234567890 --region cn-north-1";
	const summary = hostModule.describeToolForTimeout("bash", { command }).toolSummary;
	assert(!summary.includes("hunter2plain"), `超时摘要不得含 --password 的明文：${summary}`);
	assert(!summary.includes("AKIA1234567890"), `超时摘要不得含 --api-key 的明文：${summary}`);
	assert(summary.includes("deploy") && summary.includes("--password"), `参数名与命令头要保留可读性：${summary}`);

	const redacted = hostModule.redactCommandSecrets(command);
	assert(!redacted.includes("hunter2plain") && !redacted.includes("AKIA1234567890"), `redactCommandSecrets 应遮蔽空格取值：${redacted}`);
	assert(redacted.includes("--region cn-north-1"), `非敏感选项不该被误伤：${redacted}`);
});

await check("M13：相邻 flag 不得被前一个无值敏感选项吞掉，值型空格/等号/引号与幂等一并对齐", () => {
	// `--no-auth --api-key <值>`：`--no-auth` 自身带 AUTH 关键词但没有值，合成一条正则时它会把
	// `--api-key` 当成自己的值吞掉，真正的密钥反而原样留在摘要里。
	const secret = "AKIAZXCVBNM12345678";
	const command = `deploy --no-auth --api-key ${secret} --region cn-north-1`;
	const redacted = hostModule.redactCommandSecrets(command);
	assert(!redacted.includes(secret), `相邻 flag 之后的 --api-key 值必须脱敏：${redacted}`);
	assert(redacted.includes("--no-auth"), `无值的敏感选项名本身原样保留：${redacted}`);
	assert(redacted.includes("--region cn-north-1"), `非敏感选项不该被误伤：${redacted}`);
	const summary = hostModule.describeToolForTimeout("bash", { command }).toolSummary;
	assert(!summary.includes(secret), `超时摘要同样不得含相邻 flag 后的明文：${summary}`);
	// 值型：等号 / 双引号 / 单引号 都要盖，且不得二次变形（幂等）。
	const eq = hostModule.redactCommandSecrets(`--password=${secret}`);
	const quoted = hostModule.redactCommandSecrets(`--token "${secret}"`);
	const single = hostModule.redactCommandSecrets(`--secret-key '${secret}'`);
	assert(!eq.includes(secret) && !quoted.includes(secret) && !single.includes(secret), `等号/引号形取值都要脱敏：${eq} | ${quoted} | ${single}`);
	for (const once of [eq, quoted, single, redacted]) {
		assert(hostModule.redactCommandSecrets(once) === once, `二次脱敏必须幂等：${once}`);
	}
	// 无值尾部 flag 与普通散文不误伤。
	assert(hostModule.redactCommandSecrets("deploy --api-key") === "deploy --api-key", "没有取值的敏感选项保持原样");
	assert(hostModule.redactCommandSecrets("token 说明见文档") === "token 说明见文档", "散文里的 token 不是命令行参数");
	// 多行日志：无值敏感选项后的换行不得跨行吞掉下一行报错头；同行 Tab 分隔值仍须脱敏。
	const multiline = "deploy --no-auth\nError: connection refused\nNext: retry";
	assert(hostModule.redactCommandSecrets(multiline) === multiline, `换行不得被 --no-auth 跨行吞并：${hostModule.redactCommandSecrets(multiline)}`);
	const tabSecret = hostModule.redactCommandSecrets(`deploy --api-key\t${secret}`);
	assert(!tabSecret.includes(secret), `同行 Tab 分隔的敏感参数值仍应脱敏：${tabSecret}`);
});

await check("M13：任务失败结算的回执、tracker 与 timeline.jsonl 一律脱敏，不得泄露命令行密钥", async () => {
	const { summarizeReceipt } = await load("workflow/report.js");
	const secret = "sk-stewardleaktest987654321";
	const rawErr = `curl --token ${secret} --password=plainpass99 failed`;
	const summary = summarizeReceipt("", rawErr, "t-m13-receipt", "t-m13-receipt.md");
	assert(!summary.includes(secret) && !summary.includes("plainpass99"), `summarizeReceipt 不得泄露失败原因中的密钥：${summary}`);

	const { dir, paths } = freshProject("m13-settle-viz");
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "乙一", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const receipts = [];
	const vizEvents = [];
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "sess-m13-settle",
		deliverToBoss: (text) => receipts.push(text),
		onViz: (event) => vizEvents.push(event),
	});
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setContext = async () => {};
	rt.pool.runTask = async () => ({ status: "failed", text: "", error: rawErr });
	try {
		const created = await rt.createTask("w1", "触发失败脱敏测试");
		await rt.settlePending(5_000);
		assert(receipts.length > 0, "应向 boss 投递失败回执");
		const joinedReceipts = receipts.join("\n");
		assert(
			!joinedReceipts.includes(secret) && !joinedReceipts.includes("plainpass99"),
			`失败回执不得泄露密钥：${joinedReceipts}`,
		);
		const receiptViz = vizEvents.filter((event) => event.kind === "message" && event.messageKind === "receipt" && event.taskId === created.taskId);
		assert(receiptViz.length > 0, `onViz 应收到本次失败回执事件（将写入 timeline.jsonl）：${JSON.stringify(vizEvents)}`);
		const serializedViz = JSON.stringify(receiptViz);
		assert(
			!serializedViz.includes(secret) && !serializedViz.includes("plainpass99"),
			`timeline.jsonl 落盘事件不得泄露未脱敏密钥：${serializedViz}`,
		);
		const statusNote = rt.tracker.get("w1")?.note ?? "";
		assert(
			!statusNote.includes(secret) && !statusNote.includes("plainpass99"),
			`tracker 状态备注不得泄露密钥：${statusNote}`,
		);
	} finally {
		await rt.stopAndWait();
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});
