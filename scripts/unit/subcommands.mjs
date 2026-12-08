import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	chmodSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import {
	tmpdir,
} from "node:os";
import {
	join,
} from "node:path";
import {
	StewardRuntime,
	assert,
	check,
	evaluateHire,
	hireMembers,
	load,
	loadTeam,
	root,
	runStewardCommand,
	runtimeModule,
	saveTeam,
	skip,
	stewardPaths,
} from "./lib/context.mjs";
import { isProcessAlive, isProcessGroupAlive } from "./lib/process-tree.mjs";

// ---------------------------------------------------------------- M7：批量解雇零副作用
await check("M7：fire 目标重复时零副作用（不去重就只删一个 + 报错）", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-m7-"));
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "阿一", role: "worker", department: "docs" }]);
	saveTeam(paths, team);
	const aborted = [];
	const runtime = new StewardRuntime({
		cwd: dir,
		confirm: async () => true,
		deliverToBoss: () => {},
		onChange: () => {},
	});
	runtime.pool.abort = async (name) => {
		aborted.push(name);
	};
	const dup = await runtime.fire(["w1", "w1"]);
	assert(dup.ok === true, `重复目标应当去重后成功，实际：${dup.message}`);
	assert(aborted.length === 1, `应当只 abort 一次，实际 ${aborted.length} 次`);
	assert(!loadTeam(paths).members["w1"], "w1 应当被删掉");
	// 产品上「解雇」= 暂离：消息说清停活、归档路径和 30 分钟召回窗口。
	assert(/已暂离/.test(dup.message), dup.message);
	assert(/归档/.test(dup.message), `要说清归档在哪：${dup.message}`);
	assert(/30 分钟内可以召回/.test(dup.message), `要给召回窗口：${dup.message}`);
	// 含未知名字时：整批不动，连 abort 都不发生。
	hireMembers(loadTeam(paths), paths, []); // 空批只是为了让文件存在
	const team2 = loadTeam(paths);
	hireMembers(team2, paths, [{ name: "w2", codename: "阿二", role: "worker", department: "docs" }]);
	saveTeam(paths, team2);
	aborted.length = 0;
	const bad = await runtime.fire(["w2", "nobody"]);
	assert(bad.ok === false, "含未知名字应当整批失败");
	assert(aborted.length === 0, `预检失败时不该 abort 任何人，实际 abort 了 ${aborted.length} 个`);
	assert(loadTeam(paths).members["w2"] !== undefined, "预检失败时 w2 必须还在");
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

// ───────────────────────── fire：未知开关必须当场拒绝 ─────────────────────────
// 旧码 `rest.filter((r) => !r.startsWith("--"))` 把任何开关静默吃掉：`fire --force w1`
// 会当成普通暂离直接执行，用户以为「强制离职」已经生效——最坏的是丢人丢得莫名其妙。
await check("M7c：/steward fire 未知开关当场拒绝且零副作用", async () => {
	const notes = [];
	const fired = [];
	const deps = {
		runtime: {
			fire: async (names) => {
				fired.push(names);
				return { ok: true, message: "fired" };
			},
		},
		ui: { enter() {}, attach() {}, exit() {}, refresh() {} },
		ctx: { cwd: root, ui: { notify: (text, level) => notes.push({ text, level }) } },
	};
	await runStewardCommand("fire --force w1", deps);
	assert(fired.length === 0, `未知开关必须在调 runtime.fire 之前拦下，实际调用了 ${JSON.stringify(fired)}`);
	assert(
		notes.length === 1 && notes[0].level === "warning" && notes[0].text.includes("--force") && notes[0].text.includes("用法"),
		`应提示不支持该开关并给出用法：${JSON.stringify(notes)}`,
	);
	// 正常路径不受影响：多目标照旧整批交给 runtime。
	await runStewardCommand("fire w1 w2", deps);
	assert(fired.length === 1 && fired[0].length === 2 && fired[0][0] === "w1" && fired[0][1] === "w2", `正常 fire 应原样传两个目标：${JSON.stringify(fired)}`);
});

// ───────────────────────── fire 失败回执的错误标记 ─────────────────────────
// 旧码 `fire({ names: ["不存在"] })` 只回 `details.ok=false`，工具层没有 isError：
// 模型与界面会把这次失败回执当成成功回执。这里直接钉工具入口（含成功态回归）。
await check("M7b：fire 失败回执带 isError，成功态不带", async () => {
	const { createFireTool } = await load("tools/boss/fire.js");
	let seen;
	const tool = createFireTool(() => ({
		async fire(names) {
			seen = names;
			return names.includes("nobody")
				? { ok: false, message: "unknown member: nobody" }
				: { ok: true, message: "已暂离 w1" };
		},
	}));
	const failed = await tool.execute("fire-fail", { names: ["nobody"] }, undefined, undefined, {});
	assert(seen.join() === "nobody", `fire 应把 names 原样交给 runtime，实际 ${seen}`);
	assert(failed.details.ok === false, "失败回执 details.ok 应为 false");
	assert(failed.isError === true, `失败回执必须带 isError（旧码为 ${failed.isError}）`);
	assert(failed.content[0].text === "unknown member: nobody", "失败文案不变");
	const okRes = await tool.execute("fire-ok", { names: ["w1"] }, undefined, undefined, {});
	assert(okRes.details.ok === true, "成功回执 details.ok 应为 true");
	assert(!okRes.isError, `成功回执不应带 isError，实际 ${okRes.isError}`);
	assert(okRes.content[0].text === "已暂离 w1", "成功文案不变");
});

// ───────────────────────── get_task 未命中的错误标记 ─────────────────────────
// 旧码传不存在/他人 taskId 只回「找不到任务：…」/「找不到你可以查看的未结单任务：…」，没有 isError：
// 模型会把失败当成功。两侧只读入口都必须在未命中时标失败态，命中与列表态保持成功。
await check("M7c：get_task 未命中带 isError，命中与列表态不带", async () => {
	const { createGetTaskTool } = await load("tools/boss/get-task.js");
	const { createMemberGetTaskTool } = await load("tools/member/get-task.js");
	// 前缀取生产端导出的同一常量，文案漂移时用例与工具同步失效，而不是静默漏判。
	const { TASK_NOT_FOUND_PREFIX } = await load("workflow/runtime-tasks.js");
	const { MEMBER_TASK_NOT_FOUND_PREFIX } = await load("rack/member-tasks.js");
	const bossMiss = `${TASK_NOT_FOUND_PREFIX}t-missing`;
	const memberMiss = `${MEMBER_TASK_NOT_FOUND_PREFIX}t-missing`;
	const boss = createGetTaskTool(() => ({
		getTaskText: (options = {}) =>
			options.taskId === "t-live" ? "[TASK t-live]\n状态：active" : bossMiss,
	}));
	const member = createMemberGetTaskTool((taskId) =>
		taskId === undefined
			? "[MY TASKS]\n暂时无未结单任务。"
			: taskId === "t-live"
				? "[TASK t-live]\n状态：queued"
				: memberMiss,
	);
	const bossMissing = await boss.execute("boss-miss", { taskId: "t-missing" }, undefined, undefined, {});
	assert(bossMissing.isError === true, `boss 未命中必须带 isError（旧码为 ${bossMissing.isError}）`);
	assert(bossMissing.details.ok === false, "boss 未命中 details.ok 应为 false");
	assert(bossMissing.content[0].text === bossMiss, "boss 失败文案不变");
	const bossHit = await boss.execute("boss-hit", { taskId: "t-live" }, undefined, undefined, {});
	assert(!bossHit.isError && bossHit.details.ok === true, `boss 命中应为成功，实际 isError=${bossHit.isError}`);
	const memberMissing = await member.execute("member-miss", { taskId: "t-missing" });
	assert(memberMissing.isError === true, `成员未命中必须带 isError（旧码为 ${memberMissing.isError}）`);
	assert(memberMissing.details.ok === false, "成员未命中 details.ok 应为 false");
	assert(memberMissing.content[0].text === memberMiss, "成员失败文案不变");
	const memberHit = await member.execute("member-hit", { taskId: "t-live" });
	assert(!memberHit.isError && memberHit.details.ok === true, `成员命中应为成功，实际 isError=${memberHit.isError}`);
	const memberList = await member.execute("member-list", {});
	assert(!memberList.isError, `不传 taskId 的列表态不应带 isError，实际 ${memberList.isError}`);
});

// ───────────────────────── M12：/steward 的子命令参数 ─────────────────────────
// 三条都是「解析 / 参数取错」的毛病，所以直接调 runStewardCommand（生产走同一份代码）。
const makeCmdDeps = (dir) => {
	const calls = { notify: [], title: [], attached: 0, hired: 0 };
	const deps = {
		runtime: {
			_members: ["w1"],
			members() {
				return this._members;
			},
			lines: () => [{ name: "w1", codename: "阿岩", role: "worker", department: "docs", state: "idle" }],
			costReport: () => [],
			focus: undefined,
			focusOn(name) {
				deps.focusSet = name;
				if (name === "重名") return { ok: false, message: "代号「重名」有 2 个人在用（w1、w2）：请用内部 name，例如 /steward switch w1" };
				return { ok: true, who: name ?? "boss" };
			},
			_focusSet: undefined,
			config: { bossDelivery: "steer" },
			paths: stewardPaths(dir),
			blockedByDraft: () => undefined,
			getTaskText: () => "当前没有活跃的执行计划。",
			setTask(task) {
				calls.title.push(task);
			},
			async hire() {
				calls.hired++;
				return { ok: true, message: "hired" };
			},
			async fire() {
				return { ok: true, message: "fired" };
			},
		},
		ui: {
			enter: () => {},
			attach() {
				calls.attached++;
			},
			exit: () => {},
			refresh: () => {},
		},
		ctx: {
			cwd: dir,
			ui: {
				notify(text) {
					calls.notify.push(text);
				},
				confirm: async () => true,
			},
		},
		resetAll: () => {},
	};
	return { deps, calls };
};

await check("M12：/steward attach 不动任务标题（也不再顺手清任务）", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-m12-"));
	const { deps, calls } = makeCmdDeps(dir);
	await runStewardCommand("attach", deps);
	assert(calls.attached === 1, `attach 应当挂上面板一次，实际 ${calls.attached}`);
	assert(calls.title.length === 0, `attach 不该改标题，实际写了 ${JSON.stringify(calls.title)}`);
	// 空的 /steward 仍然保留「清标题 + 挂面板」的老语义，这条不该被一起改掉。
	await runStewardCommand("", deps);
	assert(calls.title.length === 1 && calls.title[0] === undefined, `空的 /steward 应当清掉标题，实际 ${JSON.stringify(calls.title)}`);
	rmSync(dir, { recursive: true, force: true });
});

await check("M12：/steward delivery 用解析后的模式（不是原串第 2 个字符）", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-m12-"));
	const { deps, calls } = makeCmdDeps(dir);
	await runStewardCommand("delivery queue", deps);
	assert(deps.runtime.config.bossDelivery === "queue", `应当切成 queue，实际 ${deps.runtime.config.bossDelivery}`);
	const saved = JSON.parse(readFileSync(deps.runtime.paths.config, "utf8"));
	assert(saved.bossDelivery === "queue", `配置也该落盘成 queue，实际 ${JSON.stringify(saved)}`);
	// 非法参数：不写盘、只提示用法。
	await runStewardCommand("delivery 瞎写", deps);
	assert(deps.runtime.config.bossDelivery === "queue", `非法参数不该改配置，实际 ${deps.runtime.config.bossDelivery}`);
	assert(JSON.parse(readFileSync(deps.runtime.paths.config, "utf8")).bossDelivery === "queue", "非法参数也不该写盘");
	assert(calls.notify.some((t) => t.includes("不是合法模式") && t.includes("steer|queue")), `应当提示用法，实际：${calls.notify.join(" | ")}`);
	writeFileSync(deps.runtime.paths.config, "[]", "utf8");
	await runStewardCommand("delivery steer", deps);
	assert(readFileSync(deps.runtime.paths.config, "utf8") === "[]", "配置格式不合法时应保留原文件");
	assert(deps.runtime.config.bossDelivery === "queue", "写盘失败时应保留原回执方式");
	rmSync(dir, { recursive: true, force: true });
});

await check("M12：/steward switch 认代号；代号重名时报错而不是猜人", async () => {
	// 这条必须用真 runtime：代号解析发生在 runtime.focusOn 里，
	// 用假 runtime 只能测到「参数有没有传下去」，测不到「有没有认出来/猜错人」。
	const dir = mkdtempSync(join(tmpdir(), "steward-m12-"));
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	// 正常招聘会拦代号重复（这才是对的），所以这里直接写花名册，
	// 模拟「历史遗留 / 手工编辑」造成的重名 —— 命令层仍然不能猜人。
	hireMembers(team, paths, [{ name: "w1", codename: "阿岩", role: "worker", department: "docs" }]);
	const twin = { name: "w2", codename: "重名", role: "worker", department: "docs", hiredAt: "", sessionFile: "" };
	team.members["w2"] = { ...twin, department: "" };
	team.members["w3"] = { ...twin, name: "w3" };
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, confirm: async () => true, deliverToBoss: () => {}, onChange: () => {} });
	const { deps, calls } = makeCmdDeps(dir);
	deps.runtime = runtime;
	await runStewardCommand("switch 阿岩", deps);
	assert(runtime.focus === "w1", `代号「阿岩」应当切到 w1，实际 ${runtime.focus}`);
	assert(calls.notify.some((t) => t.includes("阿岩")), `应当提示切到了阿岩，实际：${calls.notify.join(" | ")}`);
	await runStewardCommand("switch 重名", deps);
	assert(runtime.focus === "w1", `重名时不该换人（更不该猜），实际 ${runtime.focus}`);
	assert(calls.notify.some((t) => t.includes("有 2 个人在用") && t.includes("switch w2")), `重名应当报错并指路，实际：${calls.notify.join(" | ")}`);
	// 内部 name 仍然可用。
	await runStewardCommand("switch w3", deps);
	assert(runtime.focus === "w3", `内部 name 应当仍可用，实际 ${runtime.focus}`);
	await runStewardCommand("switch", deps);
	assert(calls.notify.at(-1).includes("▸ 2. 重名(w3)"), "可切换列表按部门排列并高亮当前编号");
	await runStewardCommand("switch 3", deps);
	assert(runtime.focus === "w2", "编号 3 应指向分组后的第三位成员");
	await runStewardCommand("switch 1", deps);
	assert(runtime.focus === "w1", "纯数字参数按编号切换");
	team.members["1"] = { ...twin, name: "1", codename: "数字名字", department: "" };
	saveTeam(paths, team);
	await runStewardCommand("switch name:1", deps);
	assert(runtime.focus === "1", "旧名册的纯数字名字仍可显式切换");
	await runStewardCommand("switch 99", deps);
	assert(runtime.focus === "1" && calls.notify.at(-1).includes("没有编号 99"), "无效编号不应改动焦点");
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

// M14 自我验证：故意塞一个会抛错的异步用例，证明它会被计入 failed。
// 默认不跑（否则每次都红），显式开启才注册：PI_UNIT_SELF_FAIL=1 pnpm unit
// （用 checkSelfFail 这个名字注册，这样静态计数只数真实用例，不会被这条干扰。）
const checkSelfFail = check;
if (process.env.PI_UNIT_SELF_FAIL === "1") {
	await checkSelfFail("自我验证：异步用例抛错必须计入失败（M14）", async () => {
		await new Promise((resolve) => setTimeout(resolve, 5));
		throw new Error("这条是故意失败的自我验证（PI_UNIT_SELF_FAIL=1）");
	});
}

// ───────────────────── 审批：首批、扩编与硬上限 ─────────────────────
await check("文档口径：审批阈值的三要素与 README 描述一致", async () => {
	const { DEFAULT_CONFIG: config } = await load("team/types.js");
	const mk = (n) => {
		const team = { version: 1, createdAt: "", root: "/tmp", departments: [], members: {} };
		for (let i = 0; i < n; i++) {
			team.members[`m${i}`] = { name: `m${i}`, codename: `m${i}`, role: "worker", department: "d", hiredAt: "", sessionFile: "" };
		}
		return team;
	};
	const rows = [
		[0, 1, true],
		[0, 3, true],
		[3, 1, false],
		[3, 6, false],
		[8, 1, false],
		[9, 1, false],
		[9, 2, false],
		[9, 3, true],
		[10, 1, false],
		[10, 2, false],
		[10, 3, true],
		[11, 3, false],
		[11, 4, true],
		[7, 4, true],
		[config.maxTeamSize - 1, 5, false],
	];
	for (const [current, batch, expectApproval] of rows) {
		const v = evaluateHire(mk(current), config, batch);
		if (current + batch > config.maxTeamSize) {
			assert(!v.allowed, `${current}+${batch} 超硬上限应当硬拒`);
			continue;
		}
		assert(v.allowed, `${current}+${batch} 应当允许（只是可能要审批）: ${v.reason}`);
		assert(v.needsApproval === expectApproval, `${current}+${batch} 应符合 README 的审批口径，实际 ${v.reason}`);
		assert(!(v.smallQuota && v.needsApproval), `${current}+${batch}：小额度与需要审批不能同时为真`);
	}
	const readme = readFileSync(join(root, "README.md"), "utf8");
	assert(/首批[^\n]*审批/.test(readme), "README 要写明首批雇佣必须审批");
	assert(/没有时限|等多久|无时限/.test(readme), "README 要写明审批没有时限");
});

await check("/steward worktree prune 安全清理汇总 + R-01 clear --force 失败复位 + R-02 停机失败仍落盘 handoff", async () => {
	const called = [];
	const notes = [];
	await runStewardCommand("worktree prune", {
		runtime: {
			members: () => [],
			lines: () => [],
			costReport: () => [],
			focus: undefined,
			focusOn: () => ({ ok: true, who: "boss" }),
			config: { bossDelivery: "auto" },
			paths: stewardPaths(root),
			blockedByDraft: () => undefined,
			getTaskText: () => "当前没有活跃的执行计划。",
			setTask: () => {},
			hire: async () => ({ ok: true, message: "" }),
			fire: async () => ({ ok: true, message: "" }),
			worktreeList: () => [],
			inspectWorktree: () => ({ ok: false, message: "" }),
			mergeWorktree: () => ({ ok: false, message: "" }),
			discardWorktree: () => ({ ok: false, message: "" }),
			discardAllWorktrees: () => ({ ok: true, dropped: 0, failed: [], message: "" }),
			pruneWorktrees: (opts) => {
				called.push(opts);
				return { ok: true, prunedIds: ["t-1"], prunedBranches: [], kept: [], failed: [], message: "已清理 1 项无效 worktree（t-1）" };
			},
		},
		ui: { enter() {}, attach() {}, exit() {}, refresh() {} },
		ctx: { cwd: root, ui: { notify: (text, level) => notes.push({ text, level }), confirm: async () => true } },
		resetAll: () => {},
		reviewPendingHire: async () => {},
	});
	assert(called.length === 1 && called[0]?.pruneOrphanBranches === true, `应传 pruneOrphanBranches: true：${JSON.stringify(called)}`);
	assert(notes.some((n) => n.text.includes("已清理 1 项无效 worktree") && n.level === "info"), `应通知清理结果：${JSON.stringify(notes)}`);

	// R-01：stopAndWait() 已把 RackPool 标成 closed，丢弃隔离目录失败直接 return 也必须 resetAll，
	// 否则 runtime 留在已关闭的池上，之后任何 /steward 命令都抛 rack pool is closed。
	const clearDir = mkdtempSync(join(tmpdir(), "steward-clear-force-"));
	const clearPaths = stewardPaths(clearDir);
	mkdirSync(join(clearPaths.root, "worktrees", "t-1"), { recursive: true });
	const clearNotes = [];
	let resets = 0;
	let stops = 0;
	try {
		await runStewardCommand("team clear --force", {
			runtime: {
				members: () => [],
				lines: () => [],
				costReport: () => [],
				focus: undefined,
				focusOn: () => ({ ok: true, who: "boss" }),
				config: { bossDelivery: "auto" },
				paths: clearPaths,
				blockedByDraft: () => undefined,
				getTaskText: () => "当前没有活跃的执行计划。",
				setTask: () => {},
				hire: async () => ({ ok: true, message: "" }),
				fire: async () => ({ ok: true, message: "" }),
				worktreeList: () => [],
				inspectWorktree: () => ({ ok: false, message: "" }),
				mergeWorktree: () => ({ ok: false, message: "" }),
				discardWorktree: () => ({ ok: false, message: "" }),
				discardAllWorktrees: () => ({ ok: false, dropped: 0, failed: ["t-1"], message: "隔离目录被占用" }),
				stopAndWait: async () => {
					stops += 1;
				},
			},
			ui: { enter() {}, attach() {}, exit() {}, refresh() {} },
			ctx: { cwd: clearDir, ui: { notify: (text, level) => clearNotes.push({ text, level }), confirm: async () => true } },
			resetAll: () => {
				resets += 1;
			},
			reviewPendingHire: async () => {},
		});
		assert(stops === 1, `应先 stopAndWait 一次：${stops}`);
		assert(clearNotes.some((n) => n.text.includes("清理失败") && n.level === "error"), `丢弃失败应提示错误：${JSON.stringify(clearNotes)}`);
		assert(resets === 1, `stopAndWait 之后丢弃失败也必须 resetAll，实际 ${resets} 次（runtime 会留在已关闭的 rack 池上）`);
	} finally {
		rmSync(clearDir, { recursive: true, force: true });
	}

	// R-02：rack 4s 未确认退出时 stopAndWait() 会 reject，handoff 必须已经先落盘，
	// 否则 reload 会丢掉在途任务快照、暂停计划与 boss 待投缓冲。
	const { default: install } = await load("extension/steward.js");
	const { StewardRuntime } = runtimeModule;
	const handoffDir = mkdtempSync(join(tmpdir(), "steward-r02-handoff-"));
	const handlers = new Map();
	const branch = [];
	install({
		on: (name, fn) => handlers.set(name, fn),
		registerCommand: (name, def) => handlers.set(`cmd:${name}`, def.handler),
		registerTool: (def) => handlers.set(`tool:${def.name}`, def),
		appendEntry: (customType, data) => branch.push({ type: "custom", customType, data }),
		sendMessage: () => {},
		sendUserMessage: () => {},
	});
	const handoffCtx = {
		cwd: handoffDir,
		hasUI: false,
		ui: {
			confirm: async () => true,
			notify: () => {},
			input: async () => undefined,
			setStatus: () => {},
			setWidget: () => {},
			setFooter: () => {},
			setEditorComponent: () => {},
			theme: { fg: (_c, t) => t, bold: (t) => t },
		},
		sessionManager: { getBranch: () => branch, getSessionId: () => "sess-r02", getEntries: () => branch },
	};
	const originalStop = StewardRuntime.prototype.stopAndWait;
	StewardRuntime.prototype.stopAndWait = async () => {
		throw new Error("rack rack-1 未确认退出");
	};
	try {
		await handlers.get("session_start")({ type: "session_start", reason: "startup" }, handoffCtx);
		await handlers.get("cmd:steward")("status", handoffCtx);
		delete globalThis.__piStewardReload;
		await handlers.get("session_shutdown")({ type: "session_shutdown", reason: "reload" }, handoffCtx);
		const handoff = globalThis.__piStewardReload;
		assert(handoff?.sessionId === "sess-r02", `停机 reject 后仍必须落盘 handoff：${JSON.stringify(handoff)}`);
		assert(handoff.cwd === handoffDir && Array.isArray(handoff.tasks), "handoff 应带上 cwd 与在途任务快照");

		// R-02b：session_start 的 detach 分支同理——另一会话残留的 runtime 停机 reject 时，
		// 不能因此跳过命中 handoff 的消费与回灌（在途任务快照与 boss 缓冲必须还在）。
		const otherDir = mkdtempSync(join(tmpdir(), "steward-r02-other-"));
		try {
			const otherCtx = {
				...handoffCtx,
				cwd: otherDir,
				sessionManager: { getBranch: () => branch, getSessionId: () => "sess-other", getEntries: () => branch },
			};
			await handlers.get("session_start")({ type: "session_start", reason: "startup" }, otherCtx);
			assert(
				globalThis.__piStewardReload?.sessionId === "sess-r02",
				"另一会话的 startup 不得吞掉不属于它的 handoff",
			);
			await handlers.get("session_start")({ type: "session_start", reason: "reload" }, handoffCtx);
			assert(
				globalThis.__piStewardReload === undefined,
				"session_start 停机 reject 时必须仍消费 handoff 并完成回灌（不能吞在 catch 里）",
			);
		} finally {
			rmSync(otherDir, { recursive: true, force: true });
		}
	} finally {
		StewardRuntime.prototype.stopAndWait = originalStop;
		delete globalThis.__piStewardReload;
		rmSync(handoffDir, { recursive: true, force: true });
	}
});

await check("/steward worktree drop 的 --force 前置或后置解析成同一任务，批量与无编号路径保持", async () => {
	const makeDeps = () => {
		const dropped = [];
		const discardedAll = [];
		const confirms = [];
		const notes = [];
		const deps = {
			runtime: {
				members: () => [],
				lines: () => [],
				costReport: () => [],
				focus: undefined,
				focusOn: () => ({ ok: true, who: "boss" }),
				config: { bossDelivery: "auto" },
				paths: stewardPaths(root),
				blockedByDraft: () => undefined,
				getTaskText: () => "当前没有活跃的执行计划。",
				setTask: () => {},
				hire: async () => ({ ok: true, message: "" }),
				fire: async () => ({ ok: true, message: "" }),
				worktreeList: () => [{ taskId: "t-batch", branch: "steward/t-batch", base: "main", path: "/tmp/t-batch" }],
				inspectWorktree: () => ({ ok: false, message: "" }),
				mergeWorktree: () => ({ ok: false, message: "" }),
				discardWorktree: (taskId, opts) => {
					dropped.push({ taskId, opts });
					return { ok: true, message: `已丢弃 ${taskId}` };
				},
				discardAllWorktrees: () => {
					discardedAll.push(true);
					return { ok: true, dropped: 1, droppedIds: ["t-batch"], failed: [], message: "已批量丢弃" };
				},
			},
			ui: { enter() {}, attach() {}, exit() {}, refresh() {} },
			ctx: {
				cwd: root,
				ui: {
					notify: (text, level) => notes.push({ text, level }),
					confirm: async (title, body) => {
						confirms.push({ title, body });
						return true;
					},
				},
			},
			currentTeam: () => "default",
			setTask: () => {},
			resetAll: () => {},
			reviewPendingHire: async () => {},
		};
		return { deps, dropped, discardedAll, confirms, notes };
	};

	for (const c of [
		{ cmd: "worktree drop --force t-synth1", id: "t-synth1", force: true },
		{ cmd: "worktree drop t-synth2 --force", id: "t-synth2", force: true },
		{ cmd: "worktree drop t-synth3", id: "t-synth3", force: false },
	]) {
		const { deps, dropped, confirms } = makeDeps();
		await runStewardCommand(c.cmd, deps);
		assert(
			dropped.length === 1 && dropped[0].taskId === c.id && dropped[0].opts.force === c.force,
			`${c.cmd} 应只丢弃任务 ${c.id}（force=${c.force}）：${JSON.stringify(dropped)}`,
		);
		assert(confirms.length === 1 && confirms[0].body.includes(c.id), `${c.cmd} 确认文案应指向真实任务编号：${JSON.stringify(confirms)}`);
	}

	// 破坏性命令只接受一个目标：多目标、未知开关、--all 混目标都必须零副作用并回用法。
	for (const cmd of [
		"worktree drop t-synth4 t-synth5",
		"worktree drop --force t-synth4 t-synth5",
		"worktree drop t-synth4 --bogus",
		"worktree drop --bogus t-synth4",
		"worktree drop --all t-synth4",
		"worktree drop t-synth4 --all",
	]) {
		const invalid = makeDeps();
		await runStewardCommand(cmd, invalid.deps);
		assert(
			invalid.dropped.length === 0 && invalid.discardedAll.length === 0 && invalid.confirms.length === 0,
			`${cmd} 不得产生任何丢弃/确认动作：${JSON.stringify({ dropped: invalid.dropped, all: invalid.discardedAll, confirms: invalid.confirms })}`,
		);
		assert(invalid.notes.some((n) => n.text.includes("用法")), `${cmd} 应明确回用法：${JSON.stringify(invalid.notes)}`);
	}

	// 批量入口保持：drop --all 与旧别名 drop all 都走全量确认与批量丢弃，不误入单任务分支。
	for (const cmd of ["worktree drop --all", "worktree drop all"]) {
		const batch = makeDeps();
		await runStewardCommand(cmd, batch.deps);
		assert(batch.dropped.length === 0 && batch.discardedAll.length === 1, `${cmd} 应走批量丢弃：${JSON.stringify({ dropped: batch.dropped, all: batch.discardedAll })}`);
		assert(batch.confirms.length === 1 && batch.confirms[0].body.includes("全部"), `${cmd} 应保留批量确认门槛：${JSON.stringify(batch.confirms)}`);
	}

	// 无编号：不确认、不丢弃，只回用法。
	const missing = makeDeps();
	await runStewardCommand("worktree drop --force", missing.deps);
	assert(
		missing.dropped.length === 0 && missing.discardedAll.length === 0 && missing.confirms.length === 0,
		`无编号的 drop 不得产生任何丢弃动作：${JSON.stringify({ dropped: missing.dropped, all: missing.discardedAll, confirms: missing.confirms })}`,
	);
	assert(missing.notes.some((n) => n.text.includes("用法")), `无编号的 drop 应回用法：${JSON.stringify(missing.notes)}`);
});

await check("unit runner：支持按功能域筛选并准确对账条数，未知域直接失败", async () => {
	const { execFileSync } = await import("node:child_process");
	const { buildDir } = await import("./lib/context.mjs");
	const compactEnv = { ...process.env, STEWARD_UNIT_BUILD: buildDir };
	delete compactEnv.PI_UNIT_VERBOSE;
	const filtered = execFileSync(process.execPath, [join(root, "scripts/unit.mjs"), "--skip-build", "fire-identity"], {
		cwd: root,
		env: compactEnv,
		encoding: "utf8",
	});
	assert(filtered.includes("6 项全部通过"), `单域过滤 fire-identity 应只跑 6 条并对账通过：${filtered}`);
	assert(!filtered.includes("PASS  "), `默认精简模式不应打印逐条 PASS 行：${filtered}`);
	const verbose = execFileSync(process.execPath, [join(root, "scripts/unit.mjs"), "--skip-build", "--verbose", "fire-identity"], {
		cwd: root,
		env: compactEnv,
		encoding: "utf8",
	});
	assert(verbose.includes("PASS  ") && verbose.includes("6 项全部通过"), `--verbose 应展开逐条 PASS 行并对账通过：${verbose}`);
	const shortVerbose = execFileSync(process.execPath, [join(root, "scripts/unit.mjs"), "--skip-build", "--", "-v", "fire-identity"], {
		cwd: root,
		env: compactEnv,
		encoding: "utf8",
	});
	assert(shortVerbose.includes("PASS  ") && shortVerbose.includes("6 项全部通过"), `-- -v 应跳过 pnpm 透传分隔符并展开逐条 PASS 行：${shortVerbose}`);
	let unknownFailed = false;
	try {
		execFileSync(process.execPath, [join(root, "scripts/unit.mjs"), "--skip-build", "no-such-suite"], {
			cwd: root,
			env: compactEnv,
			encoding: "utf8",
			stdio: "pipe",
		});
	} catch (error) {
		unknownFailed = (error.status ?? 0) !== 0 && String(error.stderr ?? "").includes("未知测试域");
	}
	assert(unknownFailed, "传入未知测试域必须非零退出并提示可用列表");
});

await check("专属命令帮助：/steward -h 与全部子命令 -h/--help 输出用法且无副作用，不误拦含 -h 的任务正文", async () => {
	const { execFileSync } = await import("node:child_process");
	const { load } = await import("./lib/context.mjs");
	const { SUBCOMMAND_LIST } = await load("extension/command-help.js");
	const { parseStewardCommand, runStewardCommand } = await load("extension/steward.js");

	// 1) SUBCOMMANDS 与帮助清单完全一致，杜绝漏写帮助。
	const stewardSrc = readFileSync(join(root, "src/extension/steward.ts"), "utf8");
	const block = /const SUBCOMMANDS = new Set\(\[([\s\S]*?)\]\);/.exec(stewardSrc)?.[1] ?? "";
	const registeredSubs = [...block.matchAll(/"([a-z]+)"/g)].map((m) => m[1]);
	assert(
		registeredSubs.length === SUBCOMMAND_LIST.length && registeredSubs.every((s) => SUBCOMMAND_LIST.includes(s)),
		`SUBCOMMANDS 与 command-help.ts 清单必须一致：registered=${registeredSubs.join(",")} help=${SUBCOMMAND_LIST.join(",")}`,
	);

	// 2) 构造带副作用探针的 deps：所有 -h/--help 调用都绝不能触发真实执行。
	const dir = mkdtempSync(join(tmpdir(), "steward-help-test-"));
	let sideEffects = 0;
	const notices = [];
	const deps = {
		runtime: {
			members: () => [],
			lines: () => [],
			costReport: () => [],
			focus: undefined,
			focusOn: () => { sideEffects++; return { ok: true, who: "boss" }; },
			config: { bossDelivery: "auto" },
			paths: { config: join(dir, "config.json"), plan: join(dir, "plan.md"), planDraft: join(dir, "plan.draft.md"), root: dir, teamName: "default" },
			blockedByDraft: () => undefined,
			hireBlock: () => undefined,
			setTask: () => { sideEffects++; },
			hire: async () => { sideEffects++; return { ok: true, message: "" }; },
			fire: async () => { sideEffects++; return { ok: true, message: "" }; },
			stopWork: async () => { sideEffects++; return { ok: true, message: "" }; },
			pauseWork: async () => { sideEffects++; return { ok: true, pausedTasks: 0, pausedMembers: [], message: "" }; },
			resumeWork: async () => { sideEffects++; return { ok: true, resumedTasks: 0, resumedMembers: [], message: "" }; },
			compactWork: async () => { sideEffects++; return { ok: true, message: "" }; },
			pendingApproval: () => undefined,
			createDepartment: async () => { sideEffects++; return { ok: true, message: "" }; },
			appointManager: async () => { sideEffects++; return { ok: true, message: "" }; },
			departmentLines: () => [],
			suspendDepartment: async () => { sideEffects++; return { ok: true, message: "" }; },
			recall: async () => { sideEffects++; return { ok: true, message: "" }; },
			recalls: () => [],
			directMembers: () => [],
			codenameOf: (n) => n,
			stopAndWait: async () => { sideEffects++; },
			worktreeList: () => [],
			inspectWorktree: () => { sideEffects++; return { ok: true, message: "" }; },
			mergeWorktree: () => { sideEffects++; return { ok: true, message: "" }; },
			discardWorktree: () => { sideEffects++; return { ok: true, message: "" }; },
			discardAllWorktrees: () => { sideEffects++; return { ok: true, dropped: 0, droppedIds: [], failed: [], message: "" }; },
		},
		ui: {
			enter: () => { sideEffects++; },
			attach: () => { sideEffects++; },
			exit: () => { sideEffects++; },
			refresh: () => { sideEffects++; },
		},
		ctx: {
			cwd: dir,
			ui: {
				notify: (text, level) => notices.push({ text, level }),
				confirm: async () => { sideEffects++; return true; },
			},
		},
		resetAll: () => { sideEffects++; },
		reviewPendingHire: async () => { sideEffects++; },
		openView: () => { sideEffects++; return true; },
		openCost: () => { sideEffects++; return true; },
	};

	try {
		// 根命令总览：-h / --help / help
		for (const input of ["-h", "--help", "help"]) {
			notices.length = 0;
			await runStewardCommand(input, deps);
			assert(
				notices.length === 1 && notices[0].level === "info" && notices[0].text.includes("pi-steward 专属命令总览") && notices[0].text.includes("/steward team"),
				`/steward ${input} 应输出完整总览帮助：${JSON.stringify(notices)}`,
			);
		}

		// 每个注册子命令都支持 -h 与 --help，且不产生任何副作用。
		for (const sub of registeredSubs) {
			for (const flag of ["-h", "--help"]) {
				notices.length = 0;
				await runStewardCommand(`${sub} ${flag}`, deps);
				assert(
					notices.length === 1 && notices[0].level === "info" && notices[0].text.includes(`/steward ${sub}`) && notices[0].text.includes("用法："),
					`/steward ${sub} ${flag} 应输出该命令详细用法：${JSON.stringify(notices)}`,
				);
			}
		}

		// 多级子命令后跟 -h（如 team create -h、worktree drop -h）与 help <subcommand>
		for (const input of ["team create -h", "worktree drop --help", "help hire", "-h clear"]) {
			notices.length = 0;
			await runStewardCommand(input, deps);
			assert(notices.length === 1 && notices[0].level === "info" && notices[0].text.includes("用法："), `/steward ${input} 应展示对应帮助`);
		}
		assert(sideEffects === 0, `所有 -h / --help / help 调用都不应触发任何副作用，实际触发 ${sideEffects} 次`);

		// 自然语言任务里包含 -h 时不得误判为查帮助。
		const bareTask = parseStewardCommand("给脚本加上 -h 参数");
		assert(bareTask.sub === "" && bareTask.task === "给脚本加上 -h 参数", "自然语言任务含 -h 仍应作为任务交给 boss");
		notices.length = 0;
		await runStewardCommand("start 给脚本加上 -h 参数", deps);
		assert(sideEffects > 0 && notices.length === 0, "start 后跟含 -h 的任务正文不应被误拦截为帮助");

		// CLI 专属脚本 unit.mjs / check-docs.mjs 均支持 -h。
		const unitHelp = execFileSync(process.execPath, [join(root, "scripts/unit.mjs"), "-h"], { cwd: root, encoding: "utf8" });
		assert(
			unitHelp.includes("用法:") && unitHelp.includes("--verbose") && unitHelp.includes("PI_UNIT_CHECK_TIMEOUT_MS"),
			`unit.mjs -h 应输出用法与超时环境变量说明：${unitHelp}`,
		);
		const docsHelp = execFileSync(process.execPath, [join(root, "scripts/check-docs.mjs"), "-h"], { cwd: root, encoding: "utf8" });
		assert(docsHelp.includes("用法:") && docsHelp.includes("--verbose"), `check-docs.mjs -h 应输出用法：${docsHelp}`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("view：打开失败必须有可见回执（有通知能力走 notify、无 UI 走 stderr），成功不多提示", async () => {
	const notes = [];
	const base = {
		runtime: { members: () => [] },
		ui: { enter() {}, attach() {}, exit() {}, refresh() {} },
		resetAll() {},
		reviewPendingHire: async () => {},
	};
	const runView = async (hasUI, openView) => {
		notes.length = 0;
		await runStewardCommand("view", {
			...base,
			ctx: { cwd: tmpdir(), hasUI, ui: { notify: (text, level) => notes.push({ text, level }), confirm: async () => true } },
			openView,
		});
		return notes;
	};

	const okNotes = await runView(true, () => true);
	assert(okNotes.length === 0, `成功打开视图不应有任何额外提示：${JSON.stringify(okNotes)}`);

	const rpcNotes = await runView(true, () => false);
	assert(
		rpcNotes.length === 1 && rpcNotes[0].level === "warning" && rpcNotes[0].text.includes("可视化视图需要交互终端"),
		`有通知能力但宿主拒绝打开时，命令必须给出 warning 回执：${JSON.stringify(rpcNotes)}`,
	);

	const stderr = [];
	const originalWrite = process.stderr.write;
	process.stderr.write = (chunk) => {
		stderr.push(String(chunk));
		return true;
	};
	try {
		const noUiNotes = await runView(false, () => false);
		assert(noUiNotes.length === 1, `无 UI 时 notify 仍应被调用一次（真实宿主为 no-op）：${JSON.stringify(noUiNotes)}`);
	} finally {
		process.stderr.write = originalWrite;
	}
	assert(stderr.join("").includes("可视化视图需要交互终端"), `print/无 UI 模式下必须把失败写到 stderr：${JSON.stringify(stderr)}`);

	// plan 的原有提示边界：视图拒绝时保留一条 warning + 文本回退（共 2 条，不重复）。
	notes.length = 0;
	await runStewardCommand("plan", {
		...base,
		runtime: { ...base.runtime, getTaskText: () => "任务计划正文" },
		ctx: { cwd: tmpdir(), hasUI: true, ui: { notify: (text, level) => notes.push({ text, level }), confirm: async () => true } },
		openView: () => false,
	});
	assert(
		notes.length === 2 && notes[0].level === "warning" && notes[0].text.includes("可视化视图需要交互终端") && notes[1].level === "info" && notes[1].text.includes("任务计划正文"),
		`plan 打开失败应保留一条 warning 并回退计划正文：${JSON.stringify(notes)}`,
	);
});

// 复现「模块加载吃掉 5s+ 仍须通过」：`STEWARD_UNIT_TEST_CHILD_START_DELAY_MS=6500 node scripts/unit.mjs subcommands`。
// 复现「无子进程枚举能力的平台（win32）」：`STEWARD_UNIT_TEST_CHILD_ENUM=none node scripts/unit.mjs subcommands`。
// 复现「调度慢」：`STEWARD_UNIT_TEST_CHILD_FN_DELAY_MS=2000 node scripts/unit.mjs subcommands`
// （让看门狗 timer 比注册值晚一大截才拿到事件循环，旧版 `watchdog.ms < 2000` 会在这种情况下假红）。
// 这三个注入变量只影响本用例 spawn 出来的那个被测子进程，其它用例与生产逻辑不动。
const WATCHDOG_TIMEOUT_MS = 250;

await check("unit runner：单条 check 超时立即标红、吐出缓冲日志、清掉派生子进程并快速退出（防 900s 死锁）", async () => {
	const { spawnSync } = await import("node:child_process");
	const { pathToFileURL } = await import("node:url");
	const { buildDir, childEnumMode } = await import("./lib/context.mjs");
	// 枚举能力由平台决定，但可用 `STEWARD_UNIT_TEST_CHILD_ENUM` 强制注入：
	// 无枚举能力的平台（win32）在本机跑不到，不注入就永远验不了它不会假红。
	const enumMode = childEnumMode();
	const canEnumerate = enumMode !== "none";
	const dir = mkdtempSync(join(tmpdir(), "steward-unit-timeout-"));
	const pidFile = join(dir, "sleeper.pid");
	// 断言证据：被测子进程落盘「用例体是否真进过」与「超时后是否继续往下执行」。
	// 超时是否按注册值触发，只靠真实报错文本里的毫秒数验证，不再由夹具自产自验一个数值。
	const evidenceFile = join(dir, "watchdog.json");
	const contextUrl = pathToFileURL(join(root, "scripts/unit/lib/context.mjs")).href;
	const startDelayMs = Math.max(0, Number(process.env.STEWARD_UNIT_TEST_CHILD_START_DELAY_MS ?? 0) || 0);
	// 模拟「调度的恶意延迟」：在用例体里同步占住事件循环，看门狗 timer 只能晚于注册值才拿到事件循环。
	const fnDelayMs = Math.max(0, Number(process.env.STEWARD_UNIT_TEST_CHILD_FN_DELAY_MS ?? 0) || 0);
	const script = `
import { spawn } from "node:child_process";
import { writeFileSync, existsSync } from "node:fs";
const startDelayMs = ${startDelayMs};
// 模拟「模块加载比 5s 还慢」：延时放在 import 之前，属于看门狗之外的启动开销。
if (startDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, startDelayMs));
const { check: runCheck } = await import(${JSON.stringify(contextUrl)});
const canEnumerate = ${canEnumerate};
const fnDelayMs = ${fnDelayMs};
let bodyEntered = false;
process.on("exit", () => {
	try {
		writeFileSync(
			${JSON.stringify(evidenceFile)},
			JSON.stringify({ bodyEntered, reachedAfter: false }),
		);
	} catch {}
});
await runCheck("模拟死锁用例", async () => {
	bodyEntered = true;
	console.log("死锁前诊断输出");
	// 调度慢的等效场景：同步阻塞让 timer 迟到（墙钟上已远超 250ms），看门狗照样得按注册值报超时。
	if (fnDelayMs > 0) {
		const until = Date.now() + fnDelayMs;
		while (Date.now() < until) {}
	}
	// 只在本平台真能枚举子进程时才起 60s sleeper：无枚举能力时起了也没人能清理，
	// 它用 stdio:"inherit" 持住输出管道会让父进程一直等 EOF（60s 假死）。
	if (canEnumerate) {
		const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "inherit" });
		writeFileSync(${JSON.stringify(pidFile)}, String(sleeper.pid));
	}
	// 死循环：本用例唯一的正常退出路径只能是看门狗（这也是“超时”的因果证据）。
	while (true) await new Promise((resolve) => setTimeout(resolve, 20));
}, { timeoutMs: ${WATCHDOG_TIMEOUT_MS} });
writeFileSync(${JSON.stringify(evidenceFile)}, JSON.stringify({ bodyEntered, reachedAfter: true }));
console.log("不应继续执行到后续用例");
`;
	try {
		const env = { ...process.env, STEWARD_UNIT_BUILD: buildDir };
		delete env.PI_UNIT_VERBOSE;
		delete env.PI_UNIT_CHECK_TIMEOUT_MS;
		// 外部硬边界：只为避免用例真挂死（中途包含 node 启动、人工拖慢与故意占住事件循环的时长），不属于被测断言。
		const hardLimitMs = 10_000 + startDelayMs + fnDelayMs;
		const res = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
			cwd: root,
			env,
			encoding: "utf8",
			timeout: hardLimitMs,
		});
		const out = `${res.stdout ?? ""}${res.stderr ?? ""}`;
		assert(
			res.status === 1 && !res.error,
			`单条超时应以退出码 1 快速退出（外部硬边界 ${hardLimitMs}ms）：status=${res.status} err=${res.error?.message} out=${out}`,
		);
		assert(out.includes("死锁前诊断输出"), `精简模式下超时也必须吐出已缓冲日志：${out}`);
		assert(out.includes("FAIL  模拟死锁用例:") && out.includes("用例超时"), `应明确标红并点名超时用例：${out}`);
		assert(out.includes("因单条用例超时提前终止") && !out.includes("不应继续执行到后续用例"), `超时后应立即终止 runner：${out}`);
		// 注册值证据：超时消息里的时长就是生产代码实际注册的 `timeoutMs`（经 formatTimeoutDuration 格式化），
		// 换成墙钟窗口只能验“差不多快到 250ms”，验不了“按注册值触发”。
		assert(out.includes(`用例超时（> ${WATCHDOG_TIMEOUT_MS}ms`), `超时消息应点名 ${WATCHDOG_TIMEOUT_MS}ms 这一注册值：${out}`);
		assert(existsSync(evidenceFile), `用例体未落盘证据，无法判定它是否真进过死循环：${out}`);
		const evidence = JSON.parse(readFileSync(evidenceFile, "utf8"));
		assert(evidence.bodyEntered === true, "用例体必须真进入过死循环，否则超时不是被看门狗掐断的");
		assert(evidence.reachedAfter === false, `超时后不得继续执行后续语句（进程应被 process.exit 提前终止）`);
		if (canEnumerate) {
			// 派生子进程 sleeper 用 stdio:"inherit" 持有本进程的输出管道，必须被看门狗清理，否则外层 `| tail` 会一直等 EOF。
			// pid 文件缺一不可：读不到就无法证明清理发生过，直接判红而不是跳过。
			assert(existsSync(pidFile), `sleeper 未写出 pid 文件，无法验证子进程清理：${out}`);
			const pidRaw = readFileSync(pidFile, "utf8");
			const sleeperPid = Number(pidRaw.trim());
			assert(Number.isInteger(sleeperPid) && sleeperPid > 0, `pid 文件内容应为正整数 pid，实际 ${JSON.stringify(pidRaw)}`);
			// SIGKILL 后若容器内 pid 1 未及时回收孤儿，进程会停在僵尸态（stat 首字段 Z，对 kill(pid, 0) 仍返回 0）；
			// 非 Linux 没有 /proc，只靠 signal 0 探活（孤儿被 init 立即回收，无需僵尸特判）。
			const isGoneOrZombie = () => {
				try {
					process.kill(sleeperPid, 0);
				} catch (error) {
					return error?.code !== "EPERM";
				}
				if (enumMode !== "proc") return false;
				try {
					const stat = readFileSync(`/proc/${sleeperPid}/stat`, "utf8");
					const state = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0];
					return state === "Z" || state === "X";
				} catch {
					return true;
				}
			};
			let terminated = isGoneOrZombie();
			// 这是「等内核完成回收」的有界轮询，不是延迟阈值断言：只要最终被回收就算通过。
			const reapedDeadline = Date.now() + 5_000;
			while (!terminated && Date.now() < reapedDeadline) {
				await new Promise((resolve) => setTimeout(resolve, 20));
				terminated = isGoneOrZombie();
			}
			assert(terminated, `超时退出前应终止派生的子进程 sleeper(${sleeperPid})`);
		} else {
			// 无枚举能力：按平台约束根本不启用 sleeper，也就不能硬断言“它已退出”（必误红）。
			assert(!existsSync(pidFile), `无子进程枚举能力（${enumMode}）时不得启动无人清理的 60s sleeper：${out}`);
		}
	} finally {
		if (existsSync(pidFile)) {
			const sleeperPid = Number(readFileSync(pidFile, "utf8").trim());
			if (Number.isFinite(sleeperPid) && sleeperPid > 0) {
				try {
					process.kill(sleeperPid, "SIGKILL");
				} catch {}
			}
		}
		rmSync(dir, { recursive: true, force: true });
	}
});

// 旧实现只枚举 ppid === 本进程的直接子进程：夹具用 `sh -c "… &"` 再派生一层时，中间层被
// SIGKILL 后孙进程被 init 收养，之后再也没有 pid 可杀，跑完单测仍驻留。这条用例把孙进程
// pid 落盘，等 runner 超时退出后按有界轮询确认它真的被收掉。
await check("unit runner：单条 check 超时也会收掉 sh 后台拉起的孙进程", async () => {
	if (process.platform === "win32") {
		skip("Windows 无 /proc、ps 父子枚举与 POSIX 后台作业语义，收树按 POSIX 校验");
		return;
	}
	const { spawnSync } = await import("node:child_process");
	const { pathToFileURL } = await import("node:url");
	const { buildDir, childEnumMode } = await import("./lib/context.mjs");
	if (childEnumMode() === "none") {
		skip("无子进程枚举能力时收树路径不启用，孙进程无从定位");
		return;
	}
	const dir = mkdtempSync(join(tmpdir(), "steward-unit-grandchild-"));
	const pidFile = join(dir, "grandchild.pid");
	const contextUrl = pathToFileURL(join(root, "scripts/unit/lib/context.mjs")).href;
	const script = `
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
const { check: runCheck } = await import(${JSON.stringify(contextUrl)});
await runCheck("模拟后台孙进程死锁", async () => {
	// 孙进程（sleep）的父进程是 sh，不是 runner：只有按父子关系图收整棵树才够得着它。
	spawn("sh", ["-c", \`sleep 60 & echo $! > ${"$"}{${JSON.stringify(pidFile)}}; wait\`], { stdio: "inherit" });
	while (true) await new Promise((resolve) => setTimeout(resolve, 20));
}, { timeoutMs: ${WATCHDOG_TIMEOUT_MS} });
`;
	let text = "";
	try {
		const env = { ...process.env, STEWARD_UNIT_BUILD: buildDir };
		delete env.PI_UNIT_VERBOSE;
		delete env.PI_UNIT_CHECK_TIMEOUT_MS;
		const res = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
			cwd: root,
			env,
			encoding: "utf8",
			timeout: 10_000,
		});
		text = `${res.stdout ?? ""}${res.stderr ?? ""}`;
		assert(res.status === 1 && !res.error, `超时应以退出码 1 结束：status=${res.status} err=${res.error?.message} out=${text}`);
		assert(text.includes("因单条用例超时提前终止"), `必须走超时收口路径：${text}`);
		assert(await waitForFile(pidFile, 5_000), `孙进程 pid 未落盘，无法验证回收：${text}`);
		const grandchildPid = Number(readFileSync(pidFile, "utf8").trim());
		assert(Number.isInteger(grandchildPid) && grandchildPid > 0, `pid 文件应为正整数，实际 ${JSON.stringify(readFileSync(pidFile, "utf8"))}`);
		const goneOrZombie = () => {
			if (!pidAlive(grandchildPid)) return true;
			try {
				const stat = readFileSync(`/proc/${grandchildPid}/stat`, "utf8");
				const state = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0];
				return state === "Z" || state === "X";
			} catch {
				return true;
			}
		};
		const deadline = Date.now() + 5_000;
		while (!goneOrZombie() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
		assert(goneOrZombie(), `超时收口应连孙进程(${grandchildPid})一起收掉，不得留孤儿`);
	} finally {
		try {
			const pid = Number(readFileSync(pidFile, "utf8").trim());
			if (Number.isInteger(pid) && pid > 0) process.kill(pid, "SIGKILL");
		} catch {
			// 已经收掉或未写出 pid 文件。
		}
		rmSync(dir, { recursive: true, force: true });
	}
});

// 收口①：非法枚举值只该“跳过清理”，绝不能把异常抛回调用者——收尾路径上的异常会盖掉
// `cleanupCreatedTempDirs()` 与 `process.exit(1)`（旧版表现：缺“提前终止”行，且对外吐出栈帧）。
await check("unit runner：非法 STEWARD_UNIT_TEST_CHILD_ENUM 时超时退出仍清理临时目录并 exit(1)", async () => {
	const { spawnSync } = await import("node:child_process");
	const { pathToFileURL } = await import("node:url");
	const { buildDir } = await import("./lib/context.mjs");
	const dir = mkdtempSync(join(tmpdir(), "steward-unit-bogus-enum-"));
	const tmpDirFile = join(dir, "tmpdir.txt");
	const contextUrl = pathToFileURL(join(root, "scripts/unit/lib/context.mjs")).href;
	const script = `
import { writeFileSync } from "node:fs";
const { check: runCheck, freshProject } = await import(${JSON.stringify(contextUrl)});
// 交给 runner 托管一个临时目录：只有 cleanupCreatedTempDirs 真跑过，它才会消失。
writeFileSync(${JSON.stringify(tmpDirFile)}, freshProject("bogus-enum").dir);
await runCheck("模拟死锁用例", async () => {
	console.log("死锁前诊断输出");
	while (true) await new Promise((resolve) => setTimeout(resolve, 20));
}, { timeoutMs: ${WATCHDOG_TIMEOUT_MS} });
`;
	try {
		const env = { ...process.env, STEWARD_UNIT_BUILD: buildDir, STEWARD_UNIT_TEST_CHILD_ENUM: "bogus" };
		delete env.PI_UNIT_VERBOSE;
		delete env.PI_UNIT_CHECK_TIMEOUT_MS;
		delete env.PI_UNIT_KEEP_TMP;
		const res = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
			cwd: root,
			env,
			encoding: "utf8",
			timeout: 10_000,
		});
		const out = `${res.stdout ?? ""}${res.stderr ?? ""}`;
		assert(
			res.status === 1 && !res.error,
			`非法枚举值也必须以退出码 1 收尾：status=${res.status} err=${res.error?.message} out=${out}`,
		);
		assert(out.includes("因单条用例超时提前终止"), `收尾路径不得被异常跳过：${out}`);
		assert(!out.includes("killDirectChildren"), `枚举失败不得把异常抛回调用者（输出里出现了对外栈帧）：${out}`);
		const tmpDir = readFileSync(tmpDirFile, "utf8").trim();
		assert(!existsSync(tmpDir), `超时退出前应清理用例托管的临时目录：${tmpDir} 仍存在`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// 收口②：`ps` 是外部命令，可能被负载/权限/PATH 拖得永不返回。没有自身预算时，
// 超时退出路径会被它拖住，外层只剩硬边界（旧版表现：status=null + ETIMEDOUT）。
// 假 `ps` 靠 POSIX shell 脚本 + `chmod` 模拟挂起；无 POSIX shell 的平台（win32）无法构造该现场，显式跳过。
await check("unit runner：子进程枚举的 ps 挂起时不拖死超时退出（有界预算）", async () => {
	if (process.platform === "win32") skip("win32 没有 POSIX shell，造不出会挂起的假 ps");
	const { spawnSync } = await import("node:child_process");
	const { pathToFileURL } = await import("node:url");
	const { buildDir } = await import("./lib/context.mjs");
	const dir = mkdtempSync(join(tmpdir(), "steward-unit-ps-hang-"));
	const usedFile = join(dir, "ps-used.txt");
	// 标记文件路径经环境变量传入、脚本内用双引号安全引用：TMPDIR 里带字面 `$`、空格或反引号也不会写歪。
	const fakeBin = join(dir, "bin");
	mkdirSync(fakeBin, { recursive: true });
	// 挂起时长 15s：远超外层 12s 硬边界（足以证明“没有自身预算就会被拖死”），
	// 但自身必定结束，因此故意去掉 ps timeout 的负控跑完后不会留下长寿命 sleep 孤儿。
	const fakePs = join(fakeBin, "ps");
	writeFileSync(fakePs, "#!/bin/sh\necho used > \"$STEWARD_FAKE_PS_MARKER\"\nexec sleep 15\n", "utf8");
	chmodSync(fakePs, 0o755);
	const contextUrl = pathToFileURL(join(root, "scripts/unit/lib/context.mjs")).href;
	const script = `
const { check: runCheck } = await import(${JSON.stringify(contextUrl)});
await runCheck("模拟死锁用例", async () => {
	console.log("死锁前诊断输出");
	while (true) await new Promise((resolve) => setTimeout(resolve, 20));
}, { timeoutMs: ${WATCHDOG_TIMEOUT_MS} });
`;
	// 外层硬边界比 ps 自身预算宽裕：挂起的 ps 若有界被杀，这条路径只多花它那点预算。
	const hardLimitMs = 12_000;
	try {
		const env = {
			...process.env,
			PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
			STEWARD_UNIT_BUILD: buildDir,
			STEWARD_UNIT_TEST_CHILD_ENUM: "ps",
			PI_UNIT_PS_TIMEOUT_MS: "400",
			// 路径只在这里出现一次：由假 ps 自己展开变量，避免拼接时被再解释。
			STEWARD_FAKE_PS_MARKER: usedFile,
		};
		delete env.PI_UNIT_VERBOSE;
		delete env.PI_UNIT_CHECK_TIMEOUT_MS;
		const res = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
			cwd: root,
			env,
			encoding: "utf8",
			timeout: hardLimitMs,
		});
		const out = `${res.stdout ?? ""}${res.stderr ?? ""}`;
		assert(
			res.status === 1 && !res.error,
			`ps 挂起时仍须在自身预算内以退出码 1 收尾（不得拖到外层硬边界 ${hardLimitMs}ms）：status=${res.status} err=${res.error?.message} out=${out}`,
		);
		assert(out.includes("因单条用例超时提前终止"), `ps 挂起不得跳过收尾：${out}`);
		assert(out.includes(`用例超时（> ${WATCHDOG_TIMEOUT_MS}ms`), `退出码变了也不得改报错文本：${out}`);
		// 证明本次真走了 ps 分支（而不是枚举方式被悄悄跳过）。
		assert(existsSync(usedFile), `假 ps 未被调用，未覆盖 ps 分支：${out}`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// 收尾③：`ps` 只输出文本，pid 必须自己校验。`process.kill(0)` 打整进程组、`process.kill(-1)` 打全部可杀进程，
// 小数、超出安全整数范围的文本也根本不是可寻址 pid——这些值一旦外传就是灾难。
// 本用例不起真实 sleeper、不发任何真实信号：子进程内把 `process.kill` 换成纯记录器（一律不转交），
// 用固定在假 ps 输出里的正 PID 验证「解析出的目标」与「信号参数」，因此与内核回收时序（含 subreaper 延迟回收）无关。
const STATIC_CHILD_PID = 424242;

await check("unit runner：ps 输出的 0/-1/越界 pid 不得传给 process.kill（只杀正的安全整数）", async () => {
	if (process.platform === "win32") skip("win32 没有 POSIX shell 与 ps，造不出该分支");
	const { spawnSync } = await import("node:child_process");
	const { pathToFileURL } = await import("node:url");
	const { buildDir } = await import("./lib/context.mjs");
	const dir = mkdtempSync(join(tmpdir(), "steward-unit-ps-pid-"));
	const killLog = join(dir, "kill.log");
	const psOut = join(dir, "ps-out.txt");
	const usedFile = join(dir, "ps-used.txt");
	const fakeBin = join(dir, "bin");
	mkdirSync(fakeBin, { recursive: true });
	const fakePs = join(fakeBin, "ps");
	writeFileSync(fakePs, "#!/bin/sh\necho used > \"$STEWARD_FAKE_PS_MARKER\"\ncat \"$STEWARD_FAKE_PS_OUT\"\n", "utf8");
	chmodSync(fakePs, 0o755);
	const contextUrl = pathToFileURL(join(root, "scripts/unit/lib/context.mjs")).href;
	const script = `
import { appendFileSync, writeFileSync } from "node:fs";
const killLog = ${JSON.stringify(killLog)};
const psOut = ${JSON.stringify(psOut)};
// 纯记录器：把全部入参落盘，但绝不转交真实 kill——危险值（0/-1/越界）只记录、永不执行。
process.kill = (pid, signal) => {
	try {
		appendFileSync(killLog, JSON.stringify({ pid, signal }) + "\\n");
	} catch {}
	return true;
};
const { check: runCheck } = await import(${JSON.stringify(contextUrl)});
await runCheck("模拟死锁用例", async () => {
	console.log("死锁前诊断输出");
	// 假 ps 的输出：前五行都是绝不能被接受的 pid（整组播/越界/非整数），最后一行是固定的正 PID。
	writeFileSync(psOut, [
		"0 " + process.pid,
		"-1 " + process.pid,
		"9007199254740993 " + process.pid,
		"12345678901234567890 " + process.pid,
		"3.5 " + process.pid,
		"${STATIC_CHILD_PID} " + process.pid,
	].join("\\n") + "\\n");
	while (true) await new Promise((resolve) => setTimeout(resolve, 20));
}, { timeoutMs: ${WATCHDOG_TIMEOUT_MS} });
`;
	const hardLimitMs = 10_000;
	try {
		const env = {
			...process.env,
			PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
			STEWARD_UNIT_BUILD: buildDir,
			STEWARD_UNIT_TEST_CHILD_ENUM: "ps",
			STEWARD_FAKE_PS_MARKER: usedFile,
			STEWARD_FAKE_PS_OUT: psOut,
		};
		delete env.PI_UNIT_VERBOSE;
		delete env.PI_UNIT_CHECK_TIMEOUT_MS;
		const res = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
			cwd: root,
			env,
			encoding: "utf8",
			timeout: hardLimitMs,
		});
		const out = `${res.stdout ?? ""}${res.stderr ?? ""}`;
		assert(res.status === 1 && !res.error, `超时仍须以退出码 1 收尾：status=${res.status} err=${res.error?.message} out=${out}`);
		assert(out.includes("因单条用例超时提前终止"), `收尾路径不得被跳过：${out}`);
		// 假 ps 真被调用过，且它吐出的危险行确实存在：否则“没传给 kill”是空断言。
		assert(existsSync(usedFile), `假 ps 未被调用，未覆盖 ps 分支：${out}`);
		const psLines = readFileSync(psOut, "utf8").trim().split("\n");
		assert(psLines.length === 6, `假 ps 输出应有 6 行（5 条危险 pid + 1 条固定正 PID），实际 ${psLines.length} 行`);
		assert(existsSync(killLog), `一次 kill 都没记录，无法证明收尾路径走到了清理：${out}`);
		const kills = readFileSync(killLog, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
		const badPids = kills.filter((k) => !(Number.isSafeInteger(k.pid) && k.pid > 0)).map((k) => k.pid);
		assert(
			badPids.length === 0,
			`ps 输出的非法 pid 被传给了 process.kill（0=整进程组、-1=全部可杀）：${JSON.stringify(badPids)}`,
		);
		// 正向断言：解析出的目标就是假 ps 里那条固定正 PID，且信号固定为 SIGKILL。
		assert(kills.length > 0, `固定正 PID 应被传入 process.kill，实际一次都没有：${out}`);
		assert(
			kills.every((k) => k.pid === STATIC_CHILD_PID),
			`只允许把固定正 PID ${STATIC_CHILD_PID} 传给 kill，实际 ${JSON.stringify(kills.map((k) => k.pid))}`,
		);
		assert(
			kills.every((k) => k.signal === "SIGKILL"),
			`清理用的信号必须是 SIGKILL，实际 ${JSON.stringify(kills.map((k) => k.signal))}`,
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("unit runner：多域并行（-j 2）与 --serial 按原清单顺序输出、准确对账并校验参数", async () => {
	const { execFileSync, spawnSync } = await import("node:child_process");
	const { buildDir } = await import("./lib/context.mjs");
	const baseEnv = { ...process.env, STEWARD_UNIT_BUILD: buildDir };
	delete baseEnv.PI_UNIT_VERBOSE;
	delete baseEnv.PI_UNIT_JOBS;

	const helpOut = execFileSync(process.execPath, [join(root, "scripts/unit.mjs"), "-h"], { cwd: root, encoding: "utf8" });
	for (const token of ["--jobs", "--serial", "--no-cache", "PI_UNIT_JOBS", "PI_UNIT_NO_CACHE"]) {
		assert(helpOut.includes(token), `unit.mjs -h 应包含 ${token} 说明：${helpOut}`);
	}

	const parallelCompact = execFileSync(
		process.execPath,
		[join(root, "scripts/unit.mjs"), "--skip-build", "-j", "2", "process-tree", "fire-identity"],
		{ cwd: root, env: baseEnv, encoding: "utf8" },
	);
	const compactMatch = /2 个域 · (\d+) 项全部通过/.exec(parallelCompact);
	const expectedTotal = Number(compactMatch?.[1] ?? 0);
	assert(expectedTotal >= 8, `并行两域应对账通过：${parallelCompact}`);
	assert(!parallelCompact.includes("PASS  "), `并行默认精简模式不应输出 PASS 明细：${parallelCompact}`);

	const parallelVerbose = execFileSync(
		process.execPath,
		[join(root, "scripts/unit.mjs"), "--skip-build", "--verbose", "--jobs=2", "process-tree", "fire-identity"],
		{ cwd: root, env: baseEnv, encoding: "utf8" },
	);
	assert(parallelVerbose.includes(`2 个域 · ${expectedTotal} 项全部通过`), `并行 verbose 应对账通过：${parallelVerbose}`);
	const passLines = parallelVerbose.split("\n").filter((line) => line.startsWith("PASS  "));
	assert(passLines.length === expectedTotal, `并行 verbose 应完整打印 ${expectedTotal} 条 PASS，实际 ${passLines.length}`);
	// suites 清单中 fire-identity 排在 process-tree 之前，即便命令行倒序传入且并发执行，输出仍按原清单顺序聚合。
	const fireIdx = parallelVerbose.indexOf("FIRE 身份①：");
	const procIdx = parallelVerbose.indexOf("process-tree helper：");
	assert(fireIdx >= 0 && procIdx > fireIdx, `并行输出应按清单确定性排序（fire-identity=${fireIdx}, process-tree=${procIdx}）`);

	const serialOut = execFileSync(
		process.execPath,
		[join(root, "scripts/unit.mjs"), "--skip-build", "--serial", "process-tree", "fire-identity"],
		{ cwd: root, env: baseEnv, encoding: "utf8" },
	);
	assert(serialOut.includes(`2 个域 · ${expectedTotal} 项全部通过`), `--serial 应对账通过：${serialOut}`);

	const badJobs = spawnSync(process.execPath, [join(root, "scripts/unit.mjs"), "--skip-build", "-j", "0", "fire-identity"], {
		cwd: root,
		env: baseEnv,
		encoding: "utf8",
	});
	assert(badJobs.status !== 0 && `${badJobs.stderr ?? ""}`.includes("参数错误"), `非法 -j 0 应非零退出并提示参数错误：${badJobs.stderr}`);
});

// 条数对账的收口诊断必须"慢管道也能写完"：`console.log` 会被 check() 换走、`writeSync` 在非阻塞 fd 上会
// 抛 EAGAIN，两者都不保证诊断到达读者。夹具用两条同构域分别演"大日志 + 慢读者"与"读端提前关闭"。
const REG = "await check(";

/** 一条"注册即计数"的用例：直接行首 `await check(`，静态正则能数到。 */
const FLUSH_REG = `${REG}"夹具：正常通过", async () => {});`;

/** 两条"经 run() 间接调用 check"的用例：静态正则数不到，于是收口必然走条数对账分支。 */
const FLUSH_RUN = 'const run = (name) => check(name, async () => {});';

/** 造"照抄 scripts/"的最小工程副本，并注入两个域（都要登记进副本域清单）。 */
async function buildPipeSandbox(domains) {
	const { cpSync, mkdtempSync, symlinkSync, writeFileSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const { resolveNodeModulesDir } = await import("./lib/build-cache.mjs");
	const sandbox = mkdtempSync(join(tmpdir(), "steward-unit-pipe-"));
	const proj = join(sandbox, "proj");
	cpSync(join(root, "scripts"), join(proj, "scripts"), { recursive: true });
	cpSync(join(root, "package.json"), join(proj, "package.json"));
	// 只读软链复用本仓依赖树：不复制、不装包。
	symlinkSync(resolveNodeModulesDir(root), join(proj, "node_modules"), "dir");
	let extra = "";
	for (const [domain, source] of Object.entries(domains)) {
		writeFileSync(join(proj, "scripts", "unit", domain), source, "utf8");
		extra += `\t"${domain}",\n`;
	}
	const runnerPath = join(proj, "scripts", "unit.mjs");
	const runnerSrc = readFileSync(runnerPath, "utf8");
	const anchor = '\t"process-tree.mjs",\n];';
	assert(runnerSrc.includes(anchor), "域清单锚点变了，注入域无法登记");
	writeFileSync(runnerPath, runnerSrc.replace(anchor, `\t"process-tree.mjs",\n${extra}];`), "utf8");
	return { sandbox, proj };
}

/**
 * 用指定读法跑一次被测 runner，返回退出码/耗时/已收字节与诊断是否到达。
 * - slow：开始 2.5s 完全不读（把 64KB 内核管道塞满），之后正常读——收口写诊断时管道必然是满的；
 * - closed：读端立刻关闭（等价 `| head -n1`，写方会吃 EPIPE）；
 * - stuck：始终不读，验"有界"。
 */
async function runPipeCli(proj, domain, mode, buildDir) {
	const { spawn } = await import("node:child_process");
	const { join } = await import("node:path");
	const startedAt = Date.now();
	const child = spawn(process.execPath, [join(proj, "scripts", "unit.mjs"), "--skip-build", "--serial", domain], {
		cwd: proj,
		env: {
			...process.env,
			STEWARD_UNIT_BUILD: buildDir,
			PI_UNIT_VERBOSE: "",
			...(mode === "stuck" ? { PI_UNIT_FLUSH_GRACE_MS: "400" } : {}),
		},
		stdio: ["ignore", "pipe", "pipe"],
	});
	let out = "";
	let err = "";
	child.stdout.pause();
	child.stdout.on("data", (chunk) => {
		out += chunk;
	});
	child.stderr.on("data", (chunk) => {
		err += chunk;
	});
	if (mode === "slow") setTimeout(() => child.stdout.resume(), 600);
	if (mode === "closed") child.stdout.destroy();
	// stuck：始终不读也不关管道——验的正是"读者完全不消费时进程仍有界收尾"。
	const result = await new Promise((resolve) => {
		child.on("close", (code, signal) => {
			child.stdout.resume();
			resolve({ code, signal, ms: Date.now() - startedAt, out, err });
		});
		child.on("error", (error) => resolve({ code: null, signal: null, ms: Date.now() - startedAt, out, err, error }));
	});
	return result;
}

await check("unit runner：条数对账诊断在慢管道/读端提前关闭下仍写完再退出且保持有界", async () => {
	const { rmSync } = await import("node:fs");
	const { buildDir } = await import("./lib/context.mjs");
	// 域 A：先灌 ~480KB 日志填满管道，再加两条经由 run() 间接注册、静态正则数不到的用例 → 收口必走条数对账分支。
	const flood = [
		'import { check } from "./lib/context.mjs";',
		FLUSH_RUN,
		FLUSH_REG.trimEnd(),
		'await check("夹具：灌满管道", async () => {',
		'\tconst line = "y".repeat(400) + "\\n";',
		"\t// 每 8 块让出事件循环一次：libuv 才有机会把字节真推进内核管道（纯同步循环全堵在用户态，塞不满）。",
		"\tfor (let i = 0; i < 1200; i += 1) {",
		"\t\tprocess.stdout.write(line);",
		"\t\tif (i % 8 === 7) await new Promise((resolve) => setImmediate(resolve));",
		"\t}",
		"});",
		'await run("夹具：第二条");',
		'await run("夹具：第三条");',
		"",
	].join("\n");
	// 域 B：不灌日志，只验"读端早早关掉后退出码仍正确、也不再冒未捕获 EPIPE"。
	const early = [
		'import { check } from "./lib/context.mjs";',
		FLUSH_RUN,
		FLUSH_REG.trimEnd(),
		'await run("夹具：未结算第二条");',
		'await run("夹具：未结算第三条");',
		"",
	].join("\n");
	const box = await buildPipeSandbox({ "zz-pipe-flood.mjs": flood, "zz-pipe-early.mjs": early });
	try {
		const slow = await runPipeCli(box.proj, "zz-pipe-flood", "slow", buildDir);
		assert(slow.code === 1 && slow.signal === null, `慢读者下仍应以退出码 1 退出：code=${slow.code} signal=${slow.signal} ms=${slow.ms}`);
		assert(slow.out.includes("条数对不上"), `慢读者下诊断不得被 EAGAIN/exit 截断：已收 ${slow.out.length} 字节`);
		assert(slow.out.includes("实际跑了 4 条") && slow.out.includes("差 2"), `诊断内容要准确：${slow.out.slice(-120)}`);
		assert(slow.ms < 20_000, `不该被慢读者拖成假死：${slow.ms}ms`);

		const closed = await runPipeCli(box.proj, "zz-pipe-early", "closed", buildDir);
		assert(closed.code === 1, `读端提前关闭时退出码仍须为 1：code=${closed.code} signal=${closed.signal} ms=${closed.ms}`);
		assert(!closed.err.includes("EPIPE") && !closed.err.includes("Unhandled 'error' event"), `读端关闭不得冒未捕获 EPIPE 崩栈：${closed.err.slice(-200)}`);
		assert(closed.ms < 20_000, `读端关闭后应及时退出：${closed.ms}ms`);

		const stuck = await runPipeCli(box.proj, "zz-pipe-early", "stuck", buildDir);
		assert(stuck.code === 1 && stuck.signal === null, `读者始终不消费时仍须有界退出且码为 1：code=${stuck.code} signal=${stuck.signal} ms=${stuck.ms}`);
		assert(stuck.ms < 30_000, `读者卡死不得无限拖住进程：${stuck.ms}ms`);
	} finally {
		rmSync(box.sandbox, { recursive: true, force: true });
	}
});

await check("unit runner：源码指纹构建缓存可跨运行零编译复用、改源失效、并发不踩踏且 --no-cache 不落缓存", async () => {
	const { execFileSync } = await import("node:child_process");
	const { cpSync, mkdirSync, readdirSync, statSync, symlinkSync, utimesSync } = await import("node:fs");
	const { buildDir } = await import("./lib/context.mjs");
	const {
		CACHE_PREFIX,
		CACHE_READY_MARKER,
		computeBuildFingerprint,
		ensureNodeModulesLink,
		pruneOldBuildCaches,
		resolveNodeModulesDir,
		resolveUnitBuild,
	} = await import("./lib/build-cache.mjs");
	const workRoot = mkdtempSync(join(tmpdir(), "steward-unit-cache-test-"));
	const fakeProject = join(workRoot, "proj");
	const fakeModules = join(workRoot, "fake_modules");
	const cacheRoot = join(workRoot, "cache");
	const cliCacheRoot = join(workRoot, "cli-cache");
	mkdirSync(join(fakeProject, "src"), { recursive: true });
	mkdirSync(fakeModules, { recursive: true });
	mkdirSync(cacheRoot, { recursive: true });
	mkdirSync(cliCacheRoot, { recursive: true });
	writeFileSync(join(fakeProject, "tsconfig.json"), '{"include":["src/**/*.ts"]}\n', "utf8");
	writeFileSync(join(fakeProject, "src", "index.ts"), "export const v = 1;\n", "utf8");

	let compileCount = 0;
	const fakeCompile = (targetDir, _proj, modulesDir) => {
		compileCount += 1;
		writeFileSync(join(targetDir, "index.js"), `export const build = ${compileCount};\n`, "utf8");
		ensureNodeModulesLink(targetDir, modulesDir);
	};
	const fakeMark = async (targetDir) => {
		writeFileSync(join(targetDir, ".steward-tmp-owner.json"), '{"version":1,"tool":"pi-steward"}\n', "utf8");
	};

	try {
		// 1) 冷构建 → 原子发布缓存；二次同源码零编译命中。
		const first = await resolveUnitBuild({
			root: fakeProject,
			nodeModulesDir: fakeModules,
			cacheBaseDir: cacheRoot,
			compile: fakeCompile,
			markTempDir: fakeMark,
		});
		assert(!first.cacheHit && !first.ephemeral && compileCount === 1, `首次应冷构建一次：${JSON.stringify(first)} count=${compileCount}`);
		assert(existsSync(join(first.buildDir, CACHE_READY_MARKER)), "缓存目录必须含就绪标记");
		assert(existsSync(join(first.buildDir, ".steward-tmp-owner.json")), "缓存目录必须含托管归属标记");

		const second = await resolveUnitBuild({
			root: fakeProject,
			nodeModulesDir: fakeModules,
			cacheBaseDir: cacheRoot,
			compile: fakeCompile,
			markTempDir: fakeMark,
		});
		assert(second.cacheHit && second.buildDir === first.buildDir && compileCount === 1, `同源码二次运行必须零编译命中缓存：${JSON.stringify(second)} count=${compileCount}`);

		// 2) 改动 src/ 内容后指纹立即变化并触发重编，不误复用旧产物。
		writeFileSync(join(fakeProject, "src", "index.ts"), "export const v = 2;\n", "utf8");
		const third = await resolveUnitBuild({
			root: fakeProject,
			nodeModulesDir: fakeModules,
			cacheBaseDir: cacheRoot,
			compile: fakeCompile,
			markTempDir: fakeMark,
		});
		assert(!third.cacheHit && third.buildDir !== first.buildDir && compileCount === 2, `改动源码必须切新指纹并重编：${JSON.stringify(third)} count=${compileCount}`);

		// 3) 并发发布竞态（onBeforePublish 模拟另一进程先一步落地 cacheDir）：安全复用胜者并清掉自己的暂存目录。
		writeFileSync(join(fakeProject, "src", "index.ts"), "export const v = 3;\n", "utf8");
		let stageSeen = "";
		const raced = await resolveUnitBuild({
			root: fakeProject,
			nodeModulesDir: fakeModules,
			cacheBaseDir: cacheRoot,
			compile: fakeCompile,
			markTempDir: fakeMark,
			onBeforePublish: ({ stageDir, cacheDir, fingerprint }) => {
				stageSeen = stageDir;
				mkdirSync(cacheDir, { recursive: true });
				writeFileSync(join(cacheDir, "index.js"), "export const winner = true;\n", "utf8");
				ensureNodeModulesLink(cacheDir, fakeModules);
				writeFileSync(join(cacheDir, CACHE_READY_MARKER), JSON.stringify({ version: 1, fingerprint }), "utf8");
			},
		});
		assert(raced.cacheHit && !raced.ephemeral && !existsSync(stageSeen), `并发发布竞态应安全复用胜者并清掉暂存目录：${JSON.stringify(raced)}`);
		assert(readFileSync(join(raced.buildDir, "index.js"), "utf8").includes("winner"), "并发竞态应保留胜者缓存内容");

		// 4) --no-cache：走临时目录、不污染缓存根。
		const noCacheRoot = join(workRoot, "no-cache");
		mkdirSync(noCacheRoot, { recursive: true });
		const uncached = await resolveUnitBuild({
			root: fakeProject,
			nodeModulesDir: fakeModules,
			noCache: true,
			cacheBaseDir: noCacheRoot,
			compile: fakeCompile,
			markTempDir: fakeMark,
		});
		try {
			assert(uncached.ephemeral && !uncached.cacheHit && readdirSync(noCacheRoot).length === 0, `--no-cache 应走临时目录且不写缓存根：${JSON.stringify(uncached)}`);
		} finally {
			rmSync(uncached.buildDir, { recursive: true, force: true });
		}

		// 5) 缓存淘汰：保留最近 N 个及活跃/未超龄条目，清理超龄陈旧缓存。
		const oldTime = new Date(Date.now() - 20 * 60 * 1000);
		utimesSync(first.buildDir, oldTime, oldTime);
		const pruned = pruneOldBuildCaches(cacheRoot, third.buildDir, { keepRecent: 1, minAgeMs: 10 * 60 * 1000 });
		assert(pruned.includes(first.buildDir) && !existsSync(first.buildDir) && existsSync(third.buildDir), `应清理超龄旧缓存并保留活跃缓存：${JSON.stringify(pruned)}`);

		// 6) 真实 CLI 端到端热缓存复用：以当前 buildDir 预置同指纹缓存目录，不传 --skip-build 直接跑 fire-identity 零 tsc 命中。
		const realModules = resolveNodeModulesDir(root);
		const realFp = computeBuildFingerprint(root, realModules);
		const prebuiltCache = join(cliCacheRoot, `${CACHE_PREFIX}${realFp}`);
		mkdirSync(prebuiltCache, { recursive: true });
		for (const entry of readdirSync(buildDir)) {
			if (entry === "node_modules") continue;
			cpSync(join(buildDir, entry), join(prebuiltCache, entry), { recursive: true });
		}
		symlinkSync(realModules, join(prebuiltCache, "node_modules"), "dir");
		writeFileSync(join(prebuiltCache, CACHE_READY_MARKER), JSON.stringify({ version: 1, fingerprint: realFp }), "utf8");
		const indexBefore = statSync(join(prebuiltCache, "index.js"));
		const probeFile = join(prebuiltCache, ".cache-reuse-probe");
		writeFileSync(probeFile, "ok", "utf8");

		const cliEnv = { ...process.env, PI_UNIT_CACHE_DIR: cliCacheRoot, PI_STEWARD_DISABLE_TMP_CLEANUP: "1" };
		delete cliEnv.STEWARD_UNIT_BUILD;
		delete cliEnv.PI_UNIT_VERBOSE;
		delete cliEnv.PI_UNIT_NO_CACHE;
		const cliOut = execFileSync(process.execPath, [join(root, "scripts/unit.mjs"), "fire-identity"], {
			cwd: root,
			env: cliEnv,
			encoding: "utf8",
		});
		assert(cliOut.includes("1 个域 · 6 项全部通过"), `真实 CLI 命中缓存应直接通过：${cliOut}`);
		const indexAfter = statSync(join(prebuiltCache, "index.js"));
		assert(indexAfter.ino === indexBefore.ino && indexAfter.mtimeMs === indexBefore.mtimeMs && existsSync(probeFile), "真实 CLI 命中缓存不得重新编译覆盖 index.js");
	} finally {
		rmSync(workRoot, { recursive: true, force: true });
	}
});

// 假绿：`check()` 被调用却永远不结算（典型是忘了 await）——那条用例走不到 state.passed++，
// 静态条数与实计数刚好相等，旧 runner 判成「全部通过」并 exit 0。三条入口都得判红并点名。
//
// 夹具要真走进进程池，又不能让自己撞上「条数对不上」：
//  1. 本仓这行及以下所有夹具源码都只是字符串，注册语句不能出现在本文件的行首——
//     静态条数正则 `^\s*await check\(` 是逐行扫整份源码的，夹具若写成行首 await 会把自己算进
//     注册条数（差 -N），抢先判红，把「未结算」这条判据整个盖住。所以统一用 `CHECK_REG` 常量拼注册行。
//  2. 副本里 scripts/unit/ 与 suites 清单必须严格一致：新增域要同时登记进副本的域清单。
//  3. 池入口必须选两个域：selectedSuites 只有 1 个时协调器走进程内 import，压根不进 worker 池。
const CHECK_REG = "await check(";
const UNSETTLED_POOL_DOMAIN = "zz-unsettled-pool";

/** 拼一条夹具注册语句（行首是 CHECK_REG，写进副本后就是行首 `await check(`，按原契约计数）。 */
const fixtureCheck = (name, body) => `${CHECK_REG}"${name}", () => {\n${body}\n});\n`;

/** 拼一条「1s 后抛错、不 await」的夹具用例：行首是 void，既不计入注册条数，又已启动。 */
const fixtureVoid = (name) => `void check("${name}", async () => {\n\tawait new Promise((resolve) => setTimeout(resolve, 1000));\n\tthrow new Error("${name}：这条不该被判绿");\n});\n`;

/** 造「照抄 scripts/」的最小工程副本，把这些域的内容换掉，新增域同时登记进副本的域清单。 */
async function buildUnsettledSandbox(injections) {
	const { cpSync, mkdtempSync, symlinkSync, writeFileSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const { resolveNodeModulesDir } = await import("./lib/build-cache.mjs");
	const sandbox = mkdtempSync(join(tmpdir(), "steward-unit-unsettled-"));
	const proj = join(sandbox, "proj");
	cpSync(join(root, "scripts"), join(proj, "scripts"), { recursive: true });
	cpSync(join(root, "package.json"), join(proj, "package.json"));
	// 复用本仓 node_modules（只读软链）：不复制依赖树、不装包。
	symlinkSync(resolveNodeModulesDir(root), join(proj, "node_modules"), "dir");
	let extraDomains = "";
	for (const [domain, source] of Object.entries(injections)) {
		writeFileSync(join(proj, "scripts", "unit", domain), source, "utf8");
		// fault.mjs 已迁入 Vitest 并从副本域清单移除，注入的每个域都必须登记。
		extraDomains += `\t"${domain}",\n`;
	}
	if (extraDomains) {
		const runnerPath = join(proj, "scripts", "unit.mjs");
		const runnerSrc = readFileSync(runnerPath, "utf8");
		const anchor = '\t"process-tree.mjs",\n];';
		assert(runnerSrc.includes(anchor), "域清单锚点变了，新增域无法登记");
		writeFileSync(runnerPath, runnerSrc.replace(anchor, `\t"process-tree.mjs",\n${extraDomains}];`), "utf8");
	}
	return { sandbox, proj };
}

/** 在副本工程里跑一次真 CLI（单域/串行/真进程池），返回退出码与合并输出。 */
async function runUnsettledCli(proj, args, buildDir) {
	const { spawnSync } = await import("node:child_process");
	const { join } = await import("node:path");
	const env = { ...process.env, STEWARD_UNIT_BUILD: buildDir };
	delete env.PI_UNIT_VERBOSE;
	delete env.PI_UNIT_JOBS;
	const res = spawnSync(process.execPath, [join(proj, "scripts", "unit.mjs"), "--skip-build", ...args], {
		cwd: proj,
		env,
		encoding: "utf8",
		timeout: 120_000,
		killSignal: "SIGKILL",
	});
	return { status: res.status, signal: res.signal, out: `${res.stdout ?? ""}${res.stderr ?? ""}` };
}

await check("unit runner：已启动但未完成的用例不会被算成全量通过（单域/串行/并行池三条入口）", async () => {
	const { rmSync } = await import("node:fs");
	const { buildDir } = await import("./lib/context.mjs");
	const header = 'import { assert, check } from "./lib/context.mjs";\n';
	// 基准：两条正常 await，失败那条照原契约报 FAIL 并 exit 1。
	const normalFixture = `${header}${fixtureCheck("夹具：正常通过", '\tassert(true, "夹具：正常通过");')}\n${fixtureCheck("夹具：正常失败", '\tassert(false, "夹具：正常失败（按 await 基准应当报错）");')}`;
	// 假绿：一条正常 await 通过 + 一条 1s 后抛错却写成 void（不结算）。
	// 静态注册只数到 1 条，实际记账也是 1 条，旧 runner 因此判成「全部通过」。
	const fakeGreenFixture = `${header}${fixtureCheck("夹具：正常通过", '\tassert(true, "夹具：正常通过");')}\n${fixtureVoid("夹具：未结算")}`;
	// 池入口的第二个域：把 selectedSuites 撑到 2，逼协调器真起 worker 池。
	const poolFixture = `${header}${fixtureCheck("夹具：池域通过", '\tassert(true, "夹具：池域通过");')}`;
	// 同名两条一起不结算：收口计数必须按 id 算成 2，不能被名字去重抹成 1。
	const dupFixture = `${header}${fixtureCheck("夹具：正常通过", '\tassert(true, "夹具：正常通过");')}\n${fixtureVoid("夹具：未结算（同名）")}${fixtureVoid("夹具：未结算（同名）")}`;
	const base = await buildUnsettledSandbox({ "fault.mjs": normalFixture });
	const fakeGreen = await buildUnsettledSandbox({ "fault.mjs": fakeGreenFixture, [`${UNSETTLED_POOL_DOMAIN}.mjs`]: poolFixture });
	const dupSame = await buildUnsettledSandbox({ "fault.mjs": dupFixture });
	// 跨域同名：两个域各一条同名未结算，池里必须仍报 2 条。
	const dupPool = await buildUnsettledSandbox({
		"fault.mjs": `${header}${fixtureCheck("夹具：正常通过", '\tassert(true, "夹具：正常通过");')}\n${fixtureVoid("夹具：未结算（跨域同名）")}`,
		[`${UNSETTLED_POOL_DOMAIN}.mjs`]: `${header}${fixtureCheck("夹具：池域通过", '\tassert(true, "夹具：池域通过");')}\n${fixtureVoid("夹具：未结算（跨域同名）")}`,
	});
	try {
		// 基准：正常 await 的失败照原契约判红，且新对账不得误报「未结算」。
		const baseline = await runUnsettledCli(base.proj, ["--serial", "fault"], buildDir);
		assert(baseline.status === 1, `正常 await 的失败仍应以 1 退出：status=${baseline.status} signal=${baseline.signal} out=${baseline.out}`);
		assert(baseline.out.includes("FAIL  夹具：正常失败"), `正常失败应按原契约点名：${baseline.out}`);
		assert(!baseline.out.includes("已启动但未结算"), `没有未结算用例时不得误报未结算：${baseline.out}`);
		// 假绿：同一条夹具换成 void check，三条入口都必须判红并点名，且不得靠「条数对不上」蒙对。
		for (const [label, args] of [
			["单域", ["fault"]],
			["串行", ["--serial", "fault"]],
			["并行池", ["-j", "2", "fault", UNSETTLED_POOL_DOMAIN]],
		]) {
			const res = await runUnsettledCli(fakeGreen.proj, args, buildDir);
			assert(
				res.signal === null && res.status === 1,
				`${label}：已启动但未结算必须以 1 退出而不是被外层超时杀掉：status=${res.status} signal=${res.signal} out=${res.out}`,
			);
			assert(res.out.includes("已启动但未结算"), `${label}：必须给出未结算的可见诊断：${res.out}`);
			assert(res.out.includes("夹具：未结算"), `${label}：诊断要点名到底哪条没结算：${res.out}`);
			assert(!res.out.includes("全部通过"), `${label}：未结算不得被算成「全部通过」：${res.out}`);
			assert(!res.out.includes("条数对不上"), `${label}：判红只能来自未结算对账，不能靠静态条数差蒙对：${res.out}`);
			assert(res.out.includes("1 项未结算"), `${label}：单条未结算应准确计成 1 项：${res.out}`);
			// 池入口必须真起 worker 池：selectedSuites 只有 1 个时协调器走进程内 import，不进池。
			if (label === "并行池") assert(res.out.includes("2 个域"), `${label}：必须选两个域真走进进程池：${res.out}`);
		}
		// 同域同名两条：按名字做集合会退化成 1，按 id 判差才是 2。
		const same = await runUnsettledCli(dupSame.proj, ["--serial", "fault"], buildDir);
		assert(same.signal === null && same.status === 1, `同域同名：必须以 1 退出：status=${same.status} signal=${same.signal} out=${same.out}`);
		assert(same.out.includes("2 项未结算"), `同域同名两条未结算必须计成 2 项而不是被名字去重：${same.out}`);
		assert(
			same.out.split("夹具：未结算（同名）").length - 1 === 2,
			`同域同名两条应各占一行诊断：${same.out}`,
		);
		// 跨域同名两条（并行池）：worker 各自的 id 序列会撞号，合并键必须带上域。
		const cross = await runUnsettledCli(dupPool.proj, ["-j", "2", "fault", UNSETTLED_POOL_DOMAIN], buildDir);
		assert(cross.signal === null && cross.status === 1, `跨域同名：必须以 1 退出：status=${cross.status} signal=${cross.signal} out=${cross.out}`);
		assert(cross.out.includes("2 项未结算"), `跨域同名两条未结算必须计成 2 项：${cross.out}`);
		assert(
			cross.out.split("夹具：未结算（跨域同名）").length - 1 === 2,
			`跨域同名两条应各占一行诊断：${cross.out}`,
		);
	} finally {
		for (const box of [base, fakeGreen, dupSame, dupPool]) rmSync(box.sandbox, { recursive: true, force: true });
	}
});

await check("unit runner：异常/中断路径准确汇总已结算计数，区分完整/已开始未结束/未开始，正常路径不重复", async () => {
	const { rmSync, mkdtempSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join: joinPath } = await import("node:path");
	const { buildDir } = await import("./lib/context.mjs");
	const header = 'import { check, skip } from "./lib/context.mjs";\n';
	const passFixture = `${header}${fixtureCheck("夹具：崩溃前通过", "\t// 正常结算")}`;
	const crashFixture = 'throw new Error("夹具：域内异常（顶层）");\n';
	// 域内先结算 PASS×2 + SKIP×1 再抛错：这些计数必须进异常汇总（旧码只累计已完成域，全丢）。
	const partialCrashFixture = `${header}${fixtureCheck("夹具：崩溃前通过1", "\t// 正常结算")}\n${fixtureCheck("夹具：崩溃前通过2", "\t// 正常结算")}\n${fixtureCheck("夹具：崩溃前跳过", '\tskip("夹具：跳过");')}\nthrow new Error("夹具：结算后域内异常");\n`;
	// 信号夹具：结算 1 条 PASS 后落里程碑文件再长睡。里程碑落在磁盘上，串行/并行池外都能观测，
	// 不依赖被协调器缓冲的子进程 stdout 决定 SIGINT 时机。
	const signalFixture = (marker) => `import { check } from "./lib/context.mjs";\nimport { writeFileSync } from "node:fs";\nimport { join } from "node:path";\n${fixtureCheck(`夹具：${marker} 通过`, "\t// 正常结算")}\nwriteFileSync(join(process.env.FIXTURE_MILESTONE_DIR, "${marker}"), "ok");\nawait new Promise((resolve) => setTimeout(resolve, 5000));\n`;
	// 并发异常夹具：先结算 PASS×2 + SKIP×1，等另一个域落里程碑（证明它已有 1 条 PASS 且在跑）再顶层抛错。
	const abortFixture = `import { check, skip } from "./lib/context.mjs";\nimport { existsSync } from "node:fs";\nimport { join } from "node:path";\n${fixtureCheck("夹具：并发异常前通过1", "\t// 正常结算")}\n${fixtureCheck("夹具：并发异常前通过2", "\t// 正常结算")}\n${fixtureCheck("夹具：并发异常前跳过", '\tskip("夹具：跳过");')}\nwhile (!existsSync(join(process.env.FIXTURE_MILESTONE_DIR, "A"))) await new Promise((resolve) => setTimeout(resolve, 10));\nthrow new Error("夹具：并发域内异常（顶层）");\n`;
	const box = await buildUnsettledSandbox({
		"fault.mjs": passFixture,
		"zz-crash.mjs": crashFixture,
		"zz-partial.mjs": partialCrashFixture,
		"zz-abort.mjs": abortFixture,
		"zz-slow-a.mjs": signalFixture("A"),
		"zz-slow-b.mjs": signalFixture("B"),
	});
	const milestoneDir = mkdtempSync(joinPath(tmpdir(), "steward-unit-milestone-"));
	// 并发异常夹具需要独立里程碑，否则 A 标记会提前满足后续 SIGINT 用例，把信号打在启动前。
	const abortMilestoneDir = mkdtempSync(joinPath(tmpdir(), "steward-unit-abort-milestone-"));
	try {
		// 串行域顶层抛错（该域未结算过用例）：已跑完 1、开始未结束 1、未跑 0。
		const serial = await runUnsettledCli(box.proj, ["--serial", "fault", "zz-crash"], buildDir);
		assert(serial.status === 1, `域内异常应以 1 退出：${serial.out}`);
		assert(serial.out.includes("FAIL  测试运行域异常"), `异常收口应点名域异常：${serial.out}`);
		assert(
			serial.out.includes("已跑完 1 个域（fault.mjs）") && serial.out.includes("开始未结束 1 个域（zz-crash.mjs）") && serial.out.includes("未跑 0 个域"),
			`应区分完整结束/已开始未结束/未开始：${serial.out}`,
		);
		assert(serial.out.includes("unit: 中断"), `应打印中断状态：${serial.out}`);
		assert(serial.out.split("unit: 中断").length - 1 === 1, `正常/异常汇总不得重复：${serial.out}`);

		// 串行：抛错域内已结算的 PASS/SKIP 必须计上（旧码这里是 已通过 1 / 跳过 0）。
		const serialPartial = await runUnsettledCli(box.proj, ["--serial", "fault", "zz-partial"], buildDir);
		assert(serialPartial.status === 1, `串行域内异常应以 1 退出：${serialPartial.out}`);
		assert(serialPartial.out.includes("开始未结束 1 个域（zz-partial.mjs）"), `应把抛错域归为已开始未结束：${serialPartial.out}`);
		assert(
			serialPartial.out.includes("已通过 3，失败 0，跳过 1，未跑 0 个域"),
			`串行异常要计上域内已结算的 PASS/SKIP：${serialPartial.out}`,
		);
		assert(serialPartial.out.split("unit: 中断").length - 1 === 1, `串行异常汇总不得重复：${serialPartial.out}`);

		// 并行池 worker 异常退出：另一域已在跑且有结算时，先取快照再清进程；抛出域的原始堆栈必须可见。
		process.env.FIXTURE_MILESTONE_DIR = abortMilestoneDir;
		const parallel = await runUnsettledCli(box.proj, ["-j", "2", "zz-abort", "zz-slow-a"], buildDir);
		delete process.env.FIXTURE_MILESTONE_DIR;
		assert(parallel.status === 1, `worker 异常应以 1 退出：${parallel.out}`);
		assert(
			parallel.out.includes("已通过 3，失败 0，跳过 1，未跑 0 个域"),
			`worker 异常要计上两域已结算的 PASS/SKIP（快照 2+1+1）：${parallel.out}`,
		);
		assert(
			parallel.out.includes("开始未结束 2 个域（zz-abort.mjs、zz-slow-a.mjs）"),
			`并发的两个域都应归为已开始未结束：${parallel.out}`,
		);
		assert(parallel.out.includes("夹具：并发域内异常（顶层）"), `不能丢抛出域的原始顶层堆栈：${parallel.out}`);
		assert(parallel.out.includes("unit: 中断"), `worker abort 应汇总中断：${parallel.out}`);
		assert(parallel.out.split("unit: 中断").length - 1 === 1, `worker abort 汇总不得重复：${parallel.out}`);

		// 信号中断必须保留 SIGINT 的 130 退出码，且串行/并行都要保留信号到达前已结算的 PASS。
		if (process.platform !== "win32") {
			const serialSignal = await runSignalCli(box.proj, ["--serial", "zz-slow-a"], buildDir, milestoneDir, ["A"]);
			assert(serialSignal.code === 130, `SIGINT 应以 130 退出：code=${serialSignal.code} signal=${serialSignal.signal} out=${serialSignal.out}`);
			assert(serialSignal.out.includes("unit: 中断（收到 SIGINT）"), `SIGINT 应打印中断汇总：${serialSignal.out}`);
			assert(
				serialSignal.out.includes("开始未结束 1 个域（zz-slow-a.mjs）") && serialSignal.out.includes("已通过 1，失败 0，跳过 0，未跑 0 个域"),
				`串行中断要计上信号前已结算的 PASS：${serialSignal.out}`,
			);
			assert(serialSignal.out.split("unit: 中断").length - 1 === 1, `SIGINT 汇总不得重复：${serialSignal.out}`);

			const parallelSignal = await runSignalCli(box.proj, ["-j", "2", "zz-slow-a", "zz-slow-b"], buildDir, milestoneDir, ["A", "B"]);
			assert(parallelSignal.code === 130, `并行池 SIGINT 应以 130 退出：code=${parallelSignal.code} signal=${parallelSignal.signal} out=${parallelSignal.out}`);
			assert(parallelSignal.out.includes("unit: 中断（收到 SIGINT）"), `并行池 SIGINT 应打印中断汇总：${parallelSignal.out}`);
			assert(
				parallelSignal.out.includes("已通过 2，失败 0，跳过 0，未跑 0 个域") && parallelSignal.out.includes("开始未结束 2 个域"),
				`并行池中断要按 worker 快照计上两域各 1 条 PASS：${parallelSignal.out}`,
			);
			assert(parallelSignal.out.split("unit: 中断").length - 1 === 1, `并行池 SIGINT 汇总不得重复：${parallelSignal.out}`);
		}
	} finally {
		rmSync(box.sandbox, { recursive: true, force: true });
		rmSync(milestoneDir, { recursive: true, force: true });
		rmSync(abortMilestoneDir, { recursive: true, force: true });
	}
});

// worker 池里的用例自己 spawn 的子进程，父进程是 worker 而不是 runner。旧 `killAllWorkers`
// 只 SIGKILL worker：孙进程立刻被 init 收养，既没人认领也没 pid 可杀，还继承着 worker 的
// stdout/stderr 管道。信号收口必须先按父子关系图收掉 worker 的后代，再杀 worker 本身。
await check("unit runner：中断收口连 worker 里派生的孙进程一起收掉", async () => {
	if (process.platform === "win32") {
		skip("Windows 无 /proc、ps 父子枚举，按 POSIX 校验");
		return;
	}
	const { readFileSync, rmSync, mkdtempSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join: joinPath } = await import("node:path");
	const { buildDir, childEnumMode } = await import("./lib/context.mjs");
	if (childEnumMode() === "none") {
		skip("无子进程枚举能力时收树路径不启用");
		return;
	}
	const spawnFixture = `import { spawn } from "node:child_process";\nimport { writeFileSync } from "node:fs";\nimport { join } from "node:path";\nimport { check } from "./lib/context.mjs";\nawait check("夹具：worker 内派生孙进程", async () => {\n\tconst child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "inherit" });\n\twriteFileSync(join(process.env.FIXTURE_MILESTONE_DIR, "spawn.pid"), String(child.pid));\n\tawait new Promise((resolve) => setTimeout(resolve, 5000));\n});\n`;
	const quickFixture = `import { check } from "./lib/context.mjs";\nawait check("夹具：陪跑的快速域", async () => {});\n`;
	const box = await buildUnsettledSandbox({ "zz-spawn.mjs": spawnFixture, "zz-quick.mjs": quickFixture });
	const milestoneDir = mkdtempSync(joinPath(tmpdir(), "steward-unit-spawn-milestone-"));
	let grandchildPid = 0;
	try {
		const res = await runSignalCli(box.proj, ["-j", "2", "zz-spawn", "zz-quick"], buildDir, milestoneDir, ["spawn.pid"]);
		assert(res.code === 130, `并行池 SIGINT 应以 130 退出：code=${res.code} signal=${res.signal} out=${res.out}`);
		assert(res.out.includes("unit: 中断（收到 SIGINT）"), `应打印中断汇总：${res.out}`);
		grandchildPid = Number(readFileSync(joinPath(milestoneDir, "spawn.pid"), "utf8").trim());
		assert(Number.isInteger(grandchildPid) && grandchildPid > 0, `孙进程 pid 应为正整数：${grandchildPid}`);
		const goneOrZombie = () => {
			if (!pidAlive(grandchildPid)) return true;
			try {
				const stat = readFileSync(`/proc/${grandchildPid}/stat`, "utf8");
				const state = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0];
				return state === "Z" || state === "X";
			} catch {
				return true;
			}
		};
		const deadline = Date.now() + 5_000;
		while (!goneOrZombie() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
		assert(goneOrZombie(), `中断收口应连 worker 派生的孙进程(${grandchildPid})一起收掉`);
	} finally {
		if (grandchildPid > 0) {
			try {
				process.kill(grandchildPid, "SIGKILL");
			} catch {
				// 已经收掉。
			}
		}
		rmSync(box.sandbox, { recursive: true, force: true });
		rmSync(milestoneDir, { recursive: true, force: true });
	}
});

async function runSignalCli(proj, args, buildDir, milestoneDir, markers) {
	const { spawn } = await import("node:child_process");
	const { existsSync } = await import("node:fs");
	const { join } = await import("node:path");
	const child = spawn(process.execPath, [join(proj, "scripts", "unit.mjs"), "--skip-build", ...args], {
		cwd: proj,
		env: {
			...process.env,
			STEWARD_UNIT_BUILD: buildDir,
			PI_UNIT_VERBOSE: "",
			FIXTURE_MILESTONE_DIR: milestoneDir,
		},
		stdio: ["ignore", "pipe", "pipe"],
	});
	let out = "";
	child.stdout.on("data", (chunk) => { out += chunk; });
	child.stderr.on("data", (chunk) => { out += chunk; });
	// 里程碑文件全部出现后才发 SIGINT，避免负载抖动下把信号打在用例结算之前。
	const deadline = Date.now() + 10_000;
	const poll = setInterval(() => {
		if (markers.every((marker) => existsSync(join(milestoneDir, marker)) || Date.now() >= deadline)) {
			clearInterval(poll);
			child.kill("SIGINT");
		}
	}, 20);
	const killer = setTimeout(() => child.kill("SIGKILL"), 20_000);
	return await new Promise((resolve) => {
		child.on("close", (code, signal) => {
			clearInterval(poll);
			clearTimeout(killer);
			resolve({ code, signal, out });
		});
		child.on("error", (error) => {
			clearInterval(poll);
			clearTimeout(killer);
			resolve({ code: null, signal: null, out: `${out}${error.message}` });
		});
	});
}

function groupAlive(pid) {
	return isProcessGroupAlive(pid);
}

async function runColdBuildInterrupt(signal, code, options = {}) {
	const { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } = await import("node:fs");
	const { spawn } = await import("node:child_process");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const { root } = await import("./lib/context.mjs");
	const cacheBase = options.cacheBase ?? mkdtempSync(join(tmpdir(), "steward-unit-cold-"));
	const gate = join(cacheBase, "gate");
	const readyFile = `${gate}.ready`;
	const domain = options.domain ?? "fire-identity";
	const child = spawn(process.execPath, [join(root, "scripts", "unit.mjs"), "--serial", ...(options.args ?? []), domain], {
		cwd: root,
		env: {
			...process.env,
			STEWARD_UNIT_BUILD: "",
			PI_UNIT_CACHE_DIR: cacheBase,
			PI_UNIT_COMPILE_GATE: gate,
			PI_UNIT_VERBOSE: "",
			// 夹具自己的就绪/信号预算是 15s+20s，远大于包装进程默认 2.5s 的握手超时：
			// 机器一抖，父端还停在「ready 之后、信号之前」，包装进程就先握手超时自愈退出，
			// 于是把「构建期中断」测成「构建失败」，误报成夹具竞态。这里把该夹具的握手预算
			// 显式抬到全夹具预算之上（生产默认值 2500ms 不变，自清理语义仍由专门用例守着）。
			PI_UNIT_GATE_TIMEOUT_MS: "60000",
			...(options.env ?? {}),
		},
		stdio: ["ignore", "pipe", "pipe"],
	});
	let out = "";
	child.stdout.on("data", (chunk) => {
		out += chunk;
	});
	child.stderr.on("data", (chunk) => {
		out += chunk;
	});
	// 先监听退出，等待就绪期间提前退出也能拿到完整输出。
	const settled = new Promise((resolve) => {
		child.on("close", (exitCode, exitSignal) => resolve({ exitCode, exitSignal }));
		child.on("error", (error) => resolve({ exitCode: null, exitSignal: null, error }));
	});
	// 冷构建等包装进程落 ready。复用外部快照时没有包装进程，改等用例输出。
	let wrapperPid = 0;
	const deadline = Date.now() + (options.gateWaitMs ?? 15_000);
	const milestone = () => (options.waitForOut ? out.includes(options.waitForOut) : existsSync(readyFile));
	while (!milestone() && Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	if (existsSync(readyFile)) wrapperPid = Number(readFileSync(readyFile, "utf8").trim());
	// 包装进程若已先退（典型是握手超时自愈），就不要再假装「被信号打断」：不 kill，直接等同一结算，
	// 由用例断言它不该早退，并保留完整输出作为真错因。
	const exitedEarly = child.exitCode !== null || child.signalCode !== null;
	const wrapperGroupBefore = !exitedEarly && groupAlive(wrapperPid);
	if (!exitedEarly) child.kill(signal);
	const killer = setTimeout(() => child.kill("SIGKILL"), 20_000);
	const result = await settled;
	clearTimeout(killer);
	const leftovers = readdirSync(cacheBase).filter((name) => name.startsWith("steward-unit-build-"));
	await new Promise((resolve) => setTimeout(resolve, 300));
	const wrapperGroupAfter = groupAlive(wrapperPid);
	const wrapperAlive = isProcessAlive(wrapperPid);
	rmSync(cacheBase, { recursive: true, force: true });
	return { ...result, out, wrapperPid, wrapperGroupBefore, wrapperGroupAfter, wrapperAlive, leftovers, code, exitedEarly };
}

await check("unit runner：冷构建期收到 SIGINT/SIGTERM 也走中断汇总，并清掉编译子进程与临时现场", async () => {
	if (process.platform === "win32") {
		skip("Windows 的进程组与信号语义不同，冷构建中断按 POSIX 校验");
		return;
	}
	for (const [signal, expectedCode] of [
		["SIGINT", 130],
		["SIGTERM", 143],
	]) {
		const res = await runColdBuildInterrupt(signal, expectedCode);
		assert(res.wrapperPid > 0, `${signal}：应先命中冷构建闸门（READY 文件）才发信号：out=${res.out}`);
		assert(
			res.exitCode === expectedCode,
			`${signal}：应以 ${expectedCode} 退出：code=${res.exitCode} signal=${res.exitSignal} out=${res.out}`,
		);
		assert(
			res.out.includes(`unit: 中断（收到 ${signal}）`),
			`${signal}：冷构建期也必须打印中断汇总：out=${res.out}`,
		);
		assert(
			res.out.includes("已跑完 0 个域") && res.out.includes("未跑 1 个域"),
			`${signal}：冷构建期尚未启动任何域，汇总要按已跑完 0/未跑 1 分类：out=${res.out}`,
		);
		assert(
			res.out.includes("已通过 0，失败 0，跳过 0，未跑 1 个域"),
			`${signal}：未结算任何用例前计数应为 0：out=${res.out}`,
		);
		assert(
			!res.exitedEarly,
			`${signal}：包装进程不得在收到信号前退出（真实原因多半是握手超时，此时不是「构建期中断」）：out=${res.out}`,
		);
		assert(res.wrapperGroupBefore, `${signal}：detached 拉起的编译子进程必须就是进程组长（pid=${res.wrapperPid}）：out=${res.out}`);
		assert(!res.wrapperAlive, `${signal}：编译包装子进程必须被组杀回收（pid=${res.wrapperPid}）：out=${res.out}`);
		assert(!res.wrapperGroupAfter, `${signal}：整个编译进程组都必须收净（pid=${res.wrapperPid}）：out=${res.out}`);
		assert(
			res.leftovers.length === 0,
			`${signal}：本次独占的临时编译目录必须清掉，实际残留 ${res.leftovers.join(", ")}`,
		);
		assert(
			!res.out.includes("闸门握手超时"),
			`${signal}：夹具预算必须盖过包装进程握手预算，不得把「构建期中断」误判成「构建失败」：out=${res.out}`,
		);
		assert(
			!res.out.includes("中断收口未完全回收"),
			`${signal}：正常组杀可能短暂误报，但有界退避轮询后不得再出现在汇总里：out=${res.out}`,
		);
	}
});

await check("unit runner：--no-cache 冷编译期中断同样无回收误报，现场收净", async () => {
	if (process.platform === "win32") {
		skip("Windows 的进程组与信号语义不同，冷构建中断按 POSIX 校验");
		return;
	}
	for (const signal of ["SIGINT", "SIGTERM"]) {
		const res = await runColdBuildInterrupt(signal, signal === "SIGINT" ? 130 : 143, { args: ["--no-cache"] });
		assert(res.wrapperPid > 0, `${signal}/--no-cache：应先命中闸门才发信号：out=${res.out}`);
		assert(res.exitCode === (signal === "SIGINT" ? 130 : 143), `${signal}/--no-cache：退出码不符：${res.exitCode}`);
		assert(res.out.includes("unit: 中断（收到 " + signal + "）"), `${signal}/--no-cache：必须打印中断汇总：out=${res.out}`);
		assert(!res.out.includes("中断收口未完全回收"), `${signal}/--no-cache：不得出现回收误报：out=${res.out}`);
		assert(!res.wrapperGroupAfter && !res.wrapperAlive, `${signal}/--no-cache：编译进程与进程组必须收净`);
		assert(res.leftovers.length === 0, `${signal}/--no-cache：独占临时目录必须清掉，残留 ${res.leftovers.join(", ")}`);
	}
});

await check("unit runner：缓存目录自身位于 node_modules 下时，仍按归属清掉独占的临时编译目录", async () => {
	if (process.platform === "win32") {
		skip("Windows 的进程组与信号语义不同，冷构建中断按 POSIX 校验");
		return;
	}
	const { mkdirSync, mkdtempSync, rmSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const parent = mkdtempSync(join(tmpdir(), "steward-node-modules-parent-"));
	// 反证：路径里带 node_modules 不能被当成「共享缓存」放过，归属必须来自显式独占标记。
	const cacheBase = join(parent, "node_modules", "cache");
	mkdirSync(cacheBase, { recursive: true });
	try {
		const res = await runColdBuildInterrupt("SIGINT", 130, { cacheBase });
		assert(res.exitCode === 130, `缓存目录在 node_modules 下也应以 130 退出：code=${res.exitCode} out=${res.out}`);
		assert(res.out.includes("unit: 中断（收到 SIGINT）"), `必须打印中断汇总：out=${res.out}`);
		assert(res.leftovers.length === 0, `独占的临时编译目录必须清掉，实际残留 ${res.leftovers.join(", ")}`);
		assert(!res.wrapperGroupAfter, "编译进程组必须收净");
		assert(!res.out.includes("中断收口未完全回收"), `本路径不应出现回收告警：out=${res.out}`);
	} finally {
		rmSync(parent, { recursive: true, force: true });
	}
});

// --skip-build 的旧实现落到写死的 /tmp/steward-unit（内容寻址缓存改造后永远是空目录），
// 于是对着不存在的目录 symlinkSync，把人一大段裸 ENOENT 栈糊到终端。正确语义只有一条：
// 按源码指纹复用已有构建缓存；找不到就给可执行的操作指引。
await check("unit runner：--skip-build 复用指纹缓存，无缓存时给操作指引而不是裸 ENOENT", async () => {
	const { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const { CACHE_PREFIX, CACHE_READY_MARKER, computeBuildFingerprint, resolveNodeModulesDir, resolveUnitBuild } = await import(
		"./lib/build-cache.mjs"
	);
	const nodeModulesDir = resolveNodeModulesDir(root);
	const cacheRoot = mkdtempSync(join(tmpdir(), "steward-unit-skipbuild-"));
	const fingerprint = computeBuildFingerprint(root, nodeModulesDir);
	try {
		let message = "";
		try {
			await resolveUnitBuild({ root, nodeModulesDir, skipBuild: true, cacheBaseDir: cacheRoot });
		} catch (error) {
			message = error.message;
		}
		assert(message.includes("未找到可复用的构建产物"), `无缓存时要点明找不到构建产物：${message}`);
		assert(message.includes("STEWARD_UNIT_BUILD") && message.includes("--skip-build"), `错误信息要给操作指引：${message}`);
		assert(readdirSync(cacheRoot).length === 0, `--skip-build 无缓存时不得凭空造目录：${readdirSync(cacheRoot)}`);

		const cacheDir = join(cacheRoot, `${CACHE_PREFIX}${fingerprint}`);
		mkdirSync(cacheDir, { recursive: true });
		writeFileSync(join(cacheDir, "index.js"), "export {};\n", "utf8");
		writeFileSync(join(cacheDir, CACHE_READY_MARKER), JSON.stringify({ version: 1, fingerprint }), "utf8");
		symlinkSync(nodeModulesDir, join(cacheDir, "node_modules"), "dir");
		const reused = await resolveUnitBuild({
			root,
			nodeModulesDir,
			skipBuild: true,
			cacheBaseDir: cacheRoot,
			compile: () => {
				throw new Error("--skip-build 命中缓存后不得再编译");
			},
		});
		assert(reused.buildDir === cacheDir && reused.cacheHit && !reused.ephemeral, `应复用指纹命中的缓存目录：${JSON.stringify(reused)}`);
		assert(existsSync(join(cacheDir, "index.js")), "复用缓存不得删除已有产物");
	} finally {
		rmSync(cacheRoot, { recursive: true, force: true });
	}
});

await check("unit runner：外部 STEWARD_UNIT_BUILD 既有快照在中途中断时绝不删除", async () => {
	if (process.platform === "win32") {
		skip("Windows 的进程组与信号语义不同，冷构建中断按 POSIX 校验");
		return;
	}
	const { cpSync, existsSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const { buildDir } = await import("./lib/context.mjs");
	const { resolveNodeModulesDir } = await import("./lib/build-cache.mjs");
	const external = mkdtempSync(join(tmpdir(), "steward-unit-external-"));
	// 真快照：复用外部构建目录要求目录本身可复用（含 index.js），否则 runner 会明确报错而不是空跑。
	// node_modules 用链接指向工作区依赖（像标准缓存目录一样），其余产物整份拷过去。
	for (const entry of readdirSync(buildDir)) {
		if (entry === "node_modules") continue;
		cpSync(join(buildDir, entry), join(external, entry), { recursive: true });
	}
	symlinkSync(resolveNodeModulesDir(root), join(external, "node_modules"), "dir");
	writeFileSync(join(external, "keep.txt"), "keep", "utf8");
	try {
		// 外部快照只复用不重编，第 1 秒就已在跑用例：闸门不会出现，等待上限压到 500ms。
		// 外部快照复用不编译，用 verbose 第一条 PASS 当「已在跑用例」的里程碑再发信号。
		const res = await runColdBuildInterrupt("SIGINT", 130, {
			env: { STEWARD_UNIT_BUILD: external, PI_UNIT_VERBOSE: "1" },
			args: ["--verbose"],
			domain: "fire-identity",
			waitForOut: "PASS  ",
			gateWaitMs: 10_000,
		});
		assert(res.exitCode === 130, `外部构建目录被中断时也应以 130 退出：code=${res.exitCode} out=${res.out}`);
		assert(res.out.includes("unit: 中断（收到 SIGINT）"), `必须打印中断汇总：out=${res.out}`);
		assert(existsSync(join(external, "keep.txt")), `外部构建快照必须原样保留（归属不属于本次进程）：out=${res.out}`);
		assert(existsSync(join(external, "index.js")), `外部构建快照的编译产物不得被删：out=${res.out}`);
		assert(!res.wrapperGroupAfter, "编译进程组必须收净");
	} finally {
		rmSync(external, { recursive: true, force: true });
	}
});

// 串行路径没有 worker：域直接在 runner 里 import，用例 spawn 的子进程挂在 runner 名下。
// 旧实现只收 worker 池（串行时是 no-op），runner 退出后 sh 与 sleep 被 init 收养、继续持住管道。
await check("unit runner：串行入口收到 SIGINT/SIGTERM 也收掉 runner 自己派生的后代，且不误伤无关进程", async () => {
	if (process.platform === "win32") {
		skip("Windows 的进程树与信号语义不同，串行中断按 POSIX 校验");
		return;
	}
	const { childEnumMode } = await import("./lib/process-tree.mjs");
	if (childEnumMode() === "none") {
		skip("无子进程枚举能力时收树路径不启用，无法验证后代回收");
		return;
	}
	for (const [args, signal, expectedCode] of [
		[["--serial"], "SIGINT", 130],
		[["-j", "1"], "SIGTERM", 143],
	]) {
		const res = await runSerialInterrupt(signal, args);
		const label = `${args.join(" ")} + ${signal}`;
		assert(!res.exitCodeEarly, `${label}：runner 不得在信号前退出：out=${res.out}`);
		assert(
			res.exitCode === expectedCode,
			`${label}：应以 ${expectedCode} 退出（signal=${res.exitSignal}）：out=${res.out}`,
		);
		assert(res.out.includes(`unit: 中断（收到 ${signal}）`), `${label}：必须打印中断汇总：out=${res.out}`);
		assert(
			res.out.includes("开始未结束 1 个域（process-tree.mjs）") && res.out.includes("未跑 0 个域"),
			`${label}：合成域已开始未结束、没有其它域，汇总要如实分类：out=${res.out}`,
		);
		assert(!res.out.includes("中断收口未完全回收"), `${label}：收口后不得残留 WARN：out=${res.out}`);
		assert(res.grandchildGone, `${label}：sh 后台拉起的孙进程(${res.grandchildPid})必须被收掉，不得被 init 收养`);
		assert(res.shellGone, `${label}：中间层 sh(${res.shellPid})必须被收掉，否则后代失去可追踪的父链`);
		assert(res.bystanderAlive, `${label}：与 runner 无关的旁观进程必须仍存活（收口不得误杀进程树之外的东西）`);
	}
});

/**
 * 串行真实入口的中断夹具：`--serial` / `-j 1` 时域在 runner 进程内 import，用例的子进程直接挂在 runner 名下。
 * 合成域 `scripts/unit/process-tree.mjs` 在 `PI_UNIT_SIGNAL_FIXTURE_DIR` 下派生 sh 后台 sleep 并永久挂住，
 * 落盘 `shell.pid` / `grandchild.pid` / `started` 作为显式握手；握手齐了才发信号，不按时间猜窗口。
 * 另起一个与本进程（进而与 runner）都无父子关系的旁观进程，证明收口只收 runner 自己那棵树。
 */
async function runSerialInterrupt(signal, args) {
	const { spawn } = await import("node:child_process");
	const { mkdirSync, mkdtempSync, readFileSync, rmSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const { buildDir, root } = await import("./lib/context.mjs");
	const dir = mkdtempSync(join(tmpdir(), "steward-unit-serial-"));
	const fixture = join(dir, "fixture");
	mkdirSync(fixture, { recursive: true });
	const bystander = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
	const child = spawn(process.execPath, [join(root, "scripts", "unit.mjs"), ...args, "process-tree"], {
		cwd: root,
		env: { ...process.env, STEWARD_UNIT_BUILD: buildDir, PI_UNIT_SIGNAL_FIXTURE_DIR: fixture, PI_UNIT_VERBOSE: "" },
		stdio: ["ignore", "pipe", "pipe"],
	});
	let out = "";
	child.stdout.on("data", (chunk) => {
		out += chunk;
	});
	child.stderr.on("data", (chunk) => {
		out += chunk;
	});
	let shellPid = 0;
	let grandchildPid = 0;
	let handedOff = false;
	try {
		const ready = await Promise.all([
			waitForFile(join(fixture, "shell.pid"), 15_000),
			waitForFile(join(fixture, "grandchild.pid"), 15_000),
			waitForFile(join(fixture, "started"), 15_000),
		]);
		handedOff = ready.every(Boolean);
		assert(handedOff, `合成域未完成握手（shell/grandchild/started），无法确定信号打在「后代已派生」这一刻：out=${out}`);
		shellPid = Number(readFileSync(join(fixture, "shell.pid"), "utf8").trim());
		grandchildPid = Number(readFileSync(join(fixture, "grandchild.pid"), "utf8").trim());
		assert(Number.isSafeInteger(shellPid) && shellPid > 0, `shell.pid 应为正整数：${shellPid}`);
		assert(Number.isSafeInteger(grandchildPid) && grandchildPid > 0, `grandchild.pid 应为正整数：${grandchildPid}`);
		const exitedEarly = child.exitCode !== null || child.signalCode !== null;
		if (!exitedEarly) child.kill(signal);
		const killer = setTimeout(() => child.kill("SIGKILL"), 20_000);
		const result = await new Promise((resolve) => {
			child.on("close", (exitCode, exitSignal) => resolve({ exitCode, exitSignal }));
			child.on("error", (error) => resolve({ exitCode: null, exitSignal: null, error }));
		});
		clearTimeout(killer);
		const goneOrZombie = (pid) => {
			if (!pidAlive(pid)) return true;
			if (process.platform !== "linux") return false;
			try {
				const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
				const state = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0];
				return state === "Z" || state === "X";
			} catch {
				return true;
			}
		};
		const deadline = Date.now() + 5_000;
		while ((!goneOrZombie(shellPid) || !goneOrZombie(grandchildPid)) && Date.now() < deadline) {
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		return {
			...result,
			out,
			shellPid,
			grandchildPid,
			shellGone: goneOrZombie(shellPid),
			grandchildGone: goneOrZombie(grandchildPid),
			bystanderAlive: pidAlive(bystander.pid),
			exitCodeEarly: exitedEarly,
			args,
		};
	} finally {
		// 握手失败时合成域还在永久挂住：必须把 runner 一起杀掉，否则失败用例会留下一个挂死的进程。
		if (child.exitCode === null && child.signalCode === null) {
			try {
				child.kill("SIGKILL");
			} catch {
				// 已退出。
			}
		}
		try {
			bystander.kill("SIGKILL");
		} catch {
			// 已退出。
		}
		for (const pid of [shellPid, grandchildPid]) {
			if (pid > 0) {
				try {
					process.kill(pid, "SIGKILL");
				} catch {
					// 已收掉。
				}
			}
		}
		rmSync(dir, { recursive: true, force: true });
	}
}

async function spawnUnitWithGate(options = {}) {
	const { mkdtempSync } = await import("node:fs");
	const { spawn } = await import("node:child_process");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const { root } = await import("./lib/context.mjs");
	const cacheBase = mkdtempSync(join(tmpdir(), "steward-unit-gate-"));
	const gate = join(cacheBase, "gate");
	const child = spawn(process.execPath, [join(root, "scripts", "unit.mjs"), "--serial", ...(options.args ?? []), "fire-identity"], {
		cwd: root,
		env: {
			...process.env,
			STEWARD_UNIT_BUILD: "",
			PI_UNIT_CACHE_DIR: cacheBase,
			PI_UNIT_COMPILE_GATE: gate,
			PI_UNIT_VERBOSE: "",
			...(options.env ?? {}),
		},
		stdio: ["ignore", "pipe", "pipe"],
	});
	let out = "";
	child.stdout.on("data", (chunk) => {
		out += chunk;
	});
	child.stderr.on("data", (chunk) => {
		out += chunk;
	});
	const closed = new Promise((resolve) => {
		child.on("close", (code, signal) => resolve({ code, signal }));
		child.on("error", (error) => resolve({ code: null, signal: null, error }));
	});
	return { child, closed, gate, cacheBase, out: () => out };
}

async function waitForFile(file, timeoutMs) {
	const { existsSync } = await import("node:fs");
	const deadline = Date.now() + timeoutMs;
	while (!existsSync(file) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
	return existsSync(file);
}

function pidAlive(pid) {
	return isProcessAlive(pid);
}

await check("unit runner：闸门被弃置（runner 被硬杀）时包装进程随父自愈退出，不留孤儿", async () => {
	if (process.platform === "win32") {
		skip("Windows 的进程组与信号语义不同，闸门自愈按 POSIX 校验");
		return;
	}
	const { readFileSync, rmSync } = await import("node:fs");
	const g = await spawnUnitWithGate();
	try {
		assert(await waitForFile(`${g.gate}.ready`, 15_000), `应先落 ready 文件：out=${g.out()}`);
		const wrapperPid = Number(readFileSync(`${g.gate}.ready`, "utf8").trim());
		assert(pidAlive(wrapperPid), `包装进程应在等握手（pid=${wrapperPid}）`);
		// 模拟 runner 被硬杀：SIGKILL 给不了清理机会，包装进程必须靠父死检测自愈。
		g.child.kill("SIGKILL");
		await g.closed;
		const deadline = Date.now() + 4_000;
		while (pidAlive(wrapperPid) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
		assert(!pidAlive(wrapperPid), `包装进程应在父进程死后自愈退出（pid=${wrapperPid}）`);
		assert(!groupAlive(wrapperPid), `包装进程组必须收净（pid=${wrapperPid}）`);
	} finally {
		rmSync(g.cacheBase, { recursive: true, force: true });
	}
});

await check("unit runner：闸门迟迟收不到 go 时按握手超时自愈，空产物不会被当成编译成功", async () => {
	if (process.platform === "win32") {
		skip("Windows 的进程组与信号语义不同，闸门自愈按 POSIX 校验");
		return;
	}
	const { rmSync } = await import("node:fs");
	const g = await spawnUnitWithGate({ env: { PI_UNIT_GATE_TIMEOUT_MS: "600" } });
	try {
		assert(await waitForFile(`${g.gate}.ready`, 15_000), `应先落 ready 文件：out=${g.out()}`);
		// 故意不写 go：等握手超时发生，runner 必须明确失败而不是发布空产物。
		const { code } = await g.closed;
		assert(code !== 0, `握手超时必须让构建失败而不是继续：code=${code} out=${g.out()}`);
		assert(g.out().includes("闸门握手超时"), `应打印握手超时诊断：out=${g.out()}`);
		assert(!g.out().includes("项全部通过"), `握手超时不得进入用例执行：out=${g.out()}`);
	} finally {
		rmSync(g.cacheBase, { recursive: true, force: true });
	}
});

await check("unit runner：闸门正常握手的冷编译不受自愈影响", async () => {
	if (process.platform === "win32") {
		skip("Windows 的进程组与信号语义不同，闸门自愈按 POSIX 校验");
		return;
	}
	const { rmSync, writeFileSync } = await import("node:fs");
	const g = await spawnUnitWithGate({ env: { PI_UNIT_GATE_TIMEOUT_MS: "600" } });
	try {
		assert(await waitForFile(`${g.gate}.ready`, 15_000), `应先落 ready 文件：out=${g.out()}`);
		writeFileSync(`${g.gate}.go`, "", "utf8");
		const { code } = await g.closed;
		assert(code === 0, `正常握手必须完整编译并跑完：code=${code} out=${g.out()}`);
		assert(g.out().includes("项全部通过"), `应正常结算用例：out=${g.out()}`);
		assert(!g.out().includes("闸门握手超时"), `正常握手不应自愈退出：out=${g.out()}`);
	} finally {
		rmSync(g.cacheBase, { recursive: true, force: true });
	}
});

await check("unit runner：人造真残留（信号投递失败）仍报 WARN，不被退避轮询吞掉", async () => {
	if (process.platform === "win32") {
		skip("Windows 的进程组与信号语义不同，残留告警按 POSIX 校验");
		return;
	}
	const { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const { root } = await import("./lib/context.mjs");
	const { compileIntoDir, abortInflightBuild } = await import("./lib/build-cache.mjs");
	const sandbox = mkdtempSync(join(tmpdir(), "steward-residual-"));
	const modules = join(sandbox, "node_modules");
	mkdirSync(join(modules, ".bin"), { recursive: true });
	writeFileSync(join(modules, ".bin", "tsc"), "#!/bin/sh\nexec sleep 30\n", "utf8");
	chmodSync(join(modules, ".bin", "tsc"), 0o755);
	const targetDir = join(sandbox, "build");
	mkdirSync(targetDir, { recursive: true });
	const build = compileIntoDir(targetDir, root, modules).catch((error) => error);
	let pid = 0;
	const originalKill = process.kill;
	try {
		await new Promise((resolve) => setTimeout(resolve, 200));
		// 模拟信号投递失败（EPERM 一类）：组杀与单进程杀都打不进去，child 不会退出。
		process.kill = (target, signal) => {
			if (signal === "SIGKILL" || signal === 0) {
				const error = new Error("EPERM: simulated");
				error.code = "EPERM";
				throw error;
			}
			return originalKill.call(process, target, signal);
		};
		const warnings = await abortInflightBuild();
		assert(
			warnings.some((line) => line.includes("编译子进程未能确认回收")),
			`真残留必须报警：warnings=${JSON.stringify(warnings)}`,
		);
		pid = Number((warnings.join(" ").match(/pid=(\d+)/) ?? [])[1]);
	} finally {
		process.kill = originalKill;
		if (pid > 0) {
			try {
				process.kill(-pid, "SIGKILL");
			} catch {
				// 已退出
			}
		}
		await build;
		rmSync(sandbox, { recursive: true, force: true });
	}
});

await check("命令：/steward dept 支持 --parent 建子部门、move 调人与完整多级树形展示（含 renderRoster 缩进）", async () => {
	const { handleDeptCommand, renderRoster } = await load("extension/commands.js");
	const calls = [];
	const notices = [];
	const deps = {
		ctx: {
			ui: {
				notify: (msg, level) => notices.push({ msg, level }),
				confirm: async () => true,
			},
		},
		runtime: {
			createDepartment: async (name, manager, opts) => {
				calls.push({ op: "create", name, manager, opts });
				return { ok: true, message: `created ${name} parent=${opts?.parent ?? ""}` };
			},
			moveMembers: async (department, members) => {
				calls.push({ op: "move", department, members });
				return { ok: true, message: `moved ${members.join(",")}` };
			},
			appointManager: async (department, manager) => {
				calls.push({ op: "lead", department, manager });
				return { ok: true, message: "ok" };
			},
			departmentLines: () => [
				{ name: "eng", depth: 1, manager: "林舟", members: ["林舟(l1a)"], vacancy: false },
				{ name: "cache", parent: "eng", depth: 2, manager: "陈屿", members: ["陈屿(l2a)", "阿岩(w1)"], vacancy: false },
			],
			directMembers: () => ["d0"],
			codenameOf: (n) => ({ d0: "小直" }[n] ?? n),
		},
	};

	// 1) /steward dept 完整树形列表
	await handleDeptCommand([], deps);
	const listOut = notices.at(-1)?.msg ?? "";
	assert(
		listOut.includes("「eng」· 部长 林舟") && listOut.includes("  └─ 「cache」（隶属 eng）· 部长 陈屿") && listOut.includes("boss 直属 · 小直(d0)"),
		`dept 列表应按多级树形缩进展示：\n${listOut}`,
	);

	// 2) /steward dept new cache l2a --parent "AI Infra"
	await handleDeptCommand(["new", "cache", "l2a", "--parent", '"AI', 'Infra"'], deps);
	assert(
		calls.at(-1)?.op === "create" && calls.at(-1)?.name === "cache" && calls.at(-1)?.manager === "l2a" && calls.at(-1)?.opts?.parent === "AI Infra",
		`dept new --parent 应解析带空格引号父部门：${JSON.stringify(calls.at(-1))}`,
	);

	// 3) /steward dept move cache w1 w2
	await handleDeptCommand(["move", "cache", "w1", "w2"], deps);
	assert(
		calls.at(-1)?.op === "move" && calls.at(-1)?.department === "cache" && calls.at(-1)?.members?.join(",") === "w1,w2",
		`dept move 应解析目标部门与成员列表：${JSON.stringify(calls.at(-1))}`,
	);

	// 4) renderRoster 树形缩进并保持顺序一致
	const rows = [
		{ name: "w1", codename: "阿岩", role: "worker", department: "cache", state: "idle" },
		{ name: "l1a", codename: "林舟", role: "manager", department: "eng", state: "running" },
		{ name: "d0", codename: "小直", role: "worker", department: "", state: "idle" },
	];
	const rendered = renderRoster(rows, "w1", deps.runtime.departmentLines()).join("\n");
	assert(
		rendered.indexOf("boss 直属") < rendered.indexOf("「eng」部门") &&
		rendered.indexOf("「eng」部门") < rendered.indexOf("  └─ 「cache」部门（隶属 eng）") &&
		rendered.includes("  ▸ 3. 阿岩(w1)"),
		`renderRoster 应按完整树序缩进并保留连续编号：\n${rendered}`,
	);
});

// ───────── M13：非交互（print/JSON）纯文本报表输出 ─────────
// Pi 在 print（`-p`）与 JSON 模式下 `hasUI === false`，`ui.notify` 是 no-op（真实宿主的 noOpUIContext），
// 报表正文必须走 stderr；stdout 只归宿主事件流。TUI/RPC 仍只走 notify，不写 stderr。
await check("M13：plan/cost 在无 UI 环境写 stderr，TUI/RPC 只 notify，stdout 零污染", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-m13-"));
	const { deps } = makeCmdDeps(dir);
	deps.runtime.costReport = () => [
		{ who: "阿岩", tokens: 1200, cost: 0.25, usage: { input: 600, output: 600, cacheRead: 0, cacheWrite: 0, total: 1200 } },
	];
	const stderr = [];
	const stdout = [];
	const exits = [];
	const notify = [];
	const original = { err: process.stderr.write, out: process.stdout.write, exit: process.exit, notify: deps.ctx.ui.notify };
	process.stderr.write = (chunk) => { stderr.push(String(chunk)); return true; };
	process.stdout.write = (chunk) => { stdout.push(String(chunk)); return true; };
	process.exit = (code) => { exits.push(code); throw new Error(`报表命令不应直接退出进程（code=${code}）`); };
	try {
		// print / JSON：真宿主 noOpUI + hasUI=false，notify 收不到东西
		deps.ctx.hasUI = false;
		deps.ctx.ui.notify = () => {};
		await runStewardCommand("plan", deps);
		await runStewardCommand("plan --plain", deps);
		await runStewardCommand("cost", deps);
		await runStewardCommand("cost --plain", deps);
		await runStewardCommand("cost detail --plain", deps);
		await runStewardCommand("cost goals", deps);
		assert(
			stderr.join("").includes("当前没有活跃的执行计划。") && stderr.join("").includes("阿岩"),
			`无 UI 时 plan/cost 必须把正文写 stderr：${stderr.join("")}`,
		);
		assert(stderr.join("").includes("暂无可按目标树统计的任务记录"), `cost goals 也要写 stderr：${stderr.join("")}`);
		assert(stdout.length === 0, `print/JSON 下扩展不得写 stdout（会污染事件流）：${stdout.join("")}`);

		// TUI / RPC：hasUI=true，只走 notify，碰都不碰 stderr
		const stderrBefore = stderr.length;
		deps.ctx.hasUI = true;
		deps.ctx.ui.notify = (text) => notify.push(text);
		await runStewardCommand("plan", deps);
		await runStewardCommand("cost --plain", deps);
		assert(notify.length === 2 && notify[0].includes("执行计划") && notify[1].includes("阿岩"), `TUI/RPC 必须保留 notify：${JSON.stringify(notify)}`);
		assert(stderr.length === stderrBefore, `TUI/RPC 不得额外写 stderr：${stderr.slice(stderrBefore).join("")}`);
	} finally {
		process.stderr.write = original.err;
		process.stdout.write = original.out;
		process.exit = original.exit;
		deps.ctx.ui.notify = original.notify;
	}
	assert(exits.length === 0, `报表命令不应调用 process.exit：${JSON.stringify(exits)}`);
	rmSync(dir, { recursive: true, force: true });
});

await check("命令：worktree merge 显式区分 -m 提交说明与 taskId", async () => {
	const { parseWorktreeMergeArgs } = await load("extension/commands.js");
	// 旧码 `-m` 一路吞到下一个旗标：`-m msg t-xxx` 的 taskId 被吞进提交说明，合并目标丢失。
	const before = parseWorktreeMergeArgs(["-m", "msg", "t-123"]);
	assert(before.taskId === "t-123", `-m 后面的任务编号必须归位 taskId，实际 ${JSON.stringify(before)}`);
	assert(before.message === "msg", `-m 只吃紧跟的一个词，实际 ${JSON.stringify(before)}`);
	const quoted = parseWorktreeMergeArgs(["-m", '"fix lock"', "t-123"]);
	assert(quoted.taskId === "t-123" && quoted.message === "fix lock", `引号多词消息后仍要认出 taskId：${JSON.stringify(quoted)}`);
	const reordered = parseWorktreeMergeArgs(["t-123", "--no-ff", "-m", '"fix(lock): 修复锁重入"']);
	assert(reordered.taskId === "t-123" && reordered.strategy === "no-ff" && reordered.message === "fix(lock): 修复锁重入", `taskId 在前/引号消息应保持解析：${JSON.stringify(reordered)}`);
	const missingMsg = parseWorktreeMergeArgs(["-m", "--squash", "t-123"]);
	assert(missingMsg.error?.includes("需要提供提交说明"), `-m 紧邻旗标应报缺消息：${JSON.stringify(missingMsg)}`);
	const extra = parseWorktreeMergeArgs(["-m", "msg", "t-123", "extra"]);
	assert(extra.error?.includes("只能处理一个任务编号"), `多余裸词不能静默丢弃：${JSON.stringify(extra)}`);
	const unclosed = parseWorktreeMergeArgs(["-m", '"fix', "--squash", "t-123"]);
	assert(unclosed.error?.includes("引号未闭合"), `未闭合引号不能被当成消息吞掉旗标：${JSON.stringify(unclosed)}`);

	// 端到端：`merge -m msg t-xxx` 必须进入确认并把 taskId 传给 settle，而不是只回用法。
	const notices = [];
	const confirms = [];
	const settles = [];
	const deps = {
		ctx: {
			cwd: root,
			ui: {
				notify: (msg, level) => notices.push({ msg, level }),
				confirm: async (title, body) => {
					confirms.push({ title, body });
					return true;
				},
			},
		},
		runtime: {
			worktreeList: () => [{ taskId: "t-123", branch: "steward/t-123", base: "main", path: join(tmpdir(), "wt-123"), root }],
			settleWorktree: async (taskId, action, options) => {
				settles.push({ taskId, action, options });
				return { ok: true, message: "ok" };
			},
		},
	};
	await runStewardCommand('worktree merge -m "fix lock" t-123', deps);
	assert(confirms.length === 1 && settles.length === 1, `-m 在前仍应进入确认与合并：${JSON.stringify({ notices, confirms, settles })}`);
	assert(settles[0].taskId === "t-123" && settles[0].options?.message === "fix lock", `taskId 与消息都要传到运行时：${JSON.stringify(settles[0])}`);
});

await check("命令：worktree merge 双策略旗标冲突给出可读拒绝而不是静默选择", async () => {
	const { parseWorktreeMergeArgs } = await load("extension/commands.js");
	// 旧码后写的静默胜出（用户以为拿到三路合并，实际可能被压成单条），新码整条拒绝。
	for (const order of [["--squash", "--no-ff"], ["--no-ff", "--squash"]]) {
		const conflict = parseWorktreeMergeArgs(["t-123", ...order]);
		assert(conflict.error?.includes("二选一") && !conflict.strategy, `${order.join("/")} 应拒绝：${JSON.stringify(conflict)}`);
	}
	const notices = [];
	const confirms = [];
	const settles = [];
	const deps = {
		ctx: {
			cwd: root,
			ui: {
				notify: (msg, level) => notices.push({ msg, level }),
				confirm: async (title, body) => {
					confirms.push({ title, body });
					return true;
				},
			},
		},
		runtime: {
			worktreeList: () => [{ taskId: "t-123", branch: "steward/t-123", base: "main", path: join(tmpdir(), "wt-123"), root }],
			settleWorktree: async (taskId, action, options) => {
				settles.push({ taskId, action, options });
				return { ok: true, message: "ok" };
			},
		},
	};
	await runStewardCommand("worktree merge t-123 --squash --no-ff", deps);
	assert(confirms.length === 0 && settles.length === 0, `双旗标冲突不得弹确认或合并：${JSON.stringify({ confirms, settles })}`);
	assert(notices.at(-1)?.level === "warning" && notices.at(-1)?.msg.includes("二选一"), `双旗标应给可读拒绝：${JSON.stringify(notices.at(-1))}`);
});

await check("命令：worktree merge 不把界面 focus 当发起人身份（CLI 无自合并豁免）", async () => {
	for (const focus of ["m1", "w1", undefined]) {
		const notices = [];
		const settles = [];
		const deps = {
			ctx: {
				cwd: root,
				ui: {
					notify: (msg, level) => notices.push({ msg, level }),
					confirm: async () => true,
				},
			},
			runtime: {
				focus,
				worktreeList: () => [{ taskId: "t-123", branch: "steward/t-123", base: "main", path: join(tmpdir(), "wt-123"), root }],
				settleWorktree: async (taskId, action, options) => {
					settles.push({ taskId, action, options });
					return { ok: true, message: "ok" };
				},
			},
		};
		await runStewardCommand("worktree merge t-123", deps);
		assert(settles.length === 1 && settles[0].action === "merge", `focus=${focus} 时 merge 应正常进入运行时：${JSON.stringify(settles)}`);
		assert(
			settles[0].options?.requester === undefined,
			`CLI 不得把界面 focus 当 requester（否则任意成员可借焦点冒充驻留部长）：focus=${focus} → ${JSON.stringify(settles[0].options)}`,
		);
	}
});

await check("命令：worktree merge 对嵌套部门目标拒绝 --squash，并让确认文案区分根/嵌套默认策略", async () => {
	const notices = [];
	const confirms = [];
	const settles = [];
	// 旧记录可能把 parentPath 写成根目录的别名（重复分隔符 / 软链接）：必须与实际 merge 同源按 canonical 目标判定为根，
	// 不得因 parentPath 非空就误当嵌套部门而拒绝合法的 --squash。
	const aliasDir = mkdtempSync(join(tmpdir(), "st-root-alias-"));
	const aliasPath = join(aliasDir, "repo");
	symlinkSync(root, aliasPath);
	const records = [
		{ taskId: "t-sub", branch: "steward/t-sub", base: "steward/dept", path: join(tmpdir(), "wt-sub"), root, parentPath: join(tmpdir(), "dept") },
		{ taskId: "t-root", branch: "steward/t-root", base: "main", path: join(tmpdir(), "wt-root"), root },
		{ taskId: "t-root-alias", branch: "steward/t-root-alias", base: "main", path: join(tmpdir(), "wt-root-alias"), root, parentPath: `${root}//` },
		{ taskId: "t-root-symlink", branch: "steward/t-root-symlink", base: "main", path: join(tmpdir(), "wt-root-symlink"), root, parentPath: aliasPath },
	];
	const deps = {
		ctx: {
			cwd: root,
			ui: {
				notify: (msg, level) => notices.push({ msg, level }),
				confirm: async (title, body) => {
					confirms.push({ title, body });
					return true;
				},
			},
		},
		runtime: {
			worktreeList: () => records,
			settleWorktree: async (taskId, action, options) => {
				settles.push({ taskId, action, options });
				return { ok: true, message: "ok" };
			},
			mergeWorktree: () => ({ ok: true, message: "ok" }),
		},
	};

	// 1) 嵌套部门目标 + 显式 --squash：必须在确认与任何合并动作之前就清楚拒绝。
	await runStewardCommand("worktree merge t-sub --squash", deps);
	assert(confirms.length === 0 && settles.length === 0, `嵌套 squash 不应弹确认或进入合并：${JSON.stringify({ confirms, settles })}`);
	assert(
		notices.at(-1)?.level === "warning" && notices.at(-1)?.msg.includes("no-ff") && notices.at(-1)?.msg.includes("未改动"),
		`嵌套 squash 应给出清楚反馈并说明现场未改动：${JSON.stringify(notices.at(-1))}`,
	);

	// 2) 嵌套目标默认按三路 no-ff，确认文案不得再写成「默认 squash」。
	await runStewardCommand("worktree merge t-sub", deps);
	assert(confirms.length === 1 && settles.length === 1, `嵌套默认合并应正常进入确认与合并：${JSON.stringify({ confirms, settles })}`);
	assert(
		confirms[0].body.includes("--no-ff") && !confirms[0].body.includes("默认 squash"),
		`嵌套默认确认文案应写明 no-ff 而非 squash：${confirms[0].body}`,
	);
	assert(settles[0].options?.strategy === undefined && settles[0].options?.force === false, `未显式传策略时不应臆造 strategy：${JSON.stringify(settles[0].options)}`);

	// 3) 根主分支默认仍为 squash 线性单提交。
	await runStewardCommand("worktree merge t-root", deps);
	assert(confirms.length === 2 && settles.length === 2, "根默认合并应正常进入确认与合并");
	assert(confirms[1].body.includes("默认 squash"), `根默认确认文案应保留 squash：${confirms[1].body}`);

	// 4) 根目标显式 --squash 仍然允许并标注为显式压缩。
	await runStewardCommand("worktree merge t-root --squash", deps);
	assert(confirms.length === 3 && settles.length === 3, "根显式 squash 应正常进入确认与合并");
	assert(confirms[2].body.includes("--squash"), `根显式 squash 确认文案应标注用户选择：${confirms[2].body}`);
	assert(settles[2].options?.strategy === "squash", `根显式 squash 应把 strategy 传到运行时：${JSON.stringify(settles[2].options)}`);

	// 5) 旧记录 parentPath 为根别名（重复分隔符）：仍是根目标，--squash 必须放行。
	await runStewardCommand("worktree merge t-root-alias --squash", deps);
	assert(confirms.length === 4 && settles.length === 4, `根别名 --squash 应正常进入确认与合并：${JSON.stringify({ confirms, settles })}`);
	assert(confirms[3].body.includes("--squash"), `根别名确认文案应标注显式压缩：${confirms[3].body}`);
	assert(settles[3].options?.strategy === "squash", `根别名 --squash 应传 strategy 且不按嵌套拒绝：${JSON.stringify(settles[3].options)}`);

	// 6) 旧记录 parentPath 为软链接指向根：canonical 后同源，同样必须放行。
	await runStewardCommand("worktree merge t-root-symlink --squash", deps);
	assert(confirms.length === 5 && settles.length === 5, `软链接根别名 --squash 应正常进入确认与合并：${JSON.stringify({ confirms, settles })}`);
	assert(settles[4].options?.strategy === "squash", `软链接根别名 --squash 应传 strategy：${JSON.stringify(settles[4].options)}`);
	rmSync(aliasDir, { recursive: true, force: true });
});

await check("/steward settings：支持运行时原地热生效、CLI 快速读写、三层清除与 Pi 风格交互组件按键切换", async () => {
	const { load } = await import("./lib/context.mjs");
	const { StewardRuntime } = await load("workflow/runtime.js");
	const { ensureDirs, hireMembers, loadTeam, saveTeam } = await load("team/team.js");
	const { stewardPaths } = await load("project/paths.js");
	const { parseStewardCommand, resolveCommandHelp, runStewardCommand } = await load("extension/steward.js");
	const { StewardSettingsComponent } = await load("tui/settings.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-settings-hot-"));
	const globalDir = join(dir, "fake-global");
	mkdirSync(globalDir, { recursive: true });
	const globalCfg = join(globalDir, "config.json");
	writeFileSync(globalCfg, JSON.stringify({
		memberCompaction: { bili: true, triggerRatio: 0.7, maxTokens: 160_000 },
		roleModels: { worker: "openai/gpt-5-mini" },
	}));

	try {
		assert(parseStewardCommand("settings").sub === "settings", "settings 应识别为子命令");
		assert(parseStewardCommand("setting").sub === "setting", "setting 别名应识别为子命令");
		assert(resolveCommandHelp("settings -h")?.text.includes("/steward settings"), "settings -h 应返回帮助");
		assert(resolveCommandHelp("setting -h")?.text.includes("/steward setting"), "setting -h 应返回帮助");

		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w1", codename: "阿岩", role: "worker", department: "" }]);
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
		const origConfigRef = rt.config;
		const poolUpdates = [];
		const dirtyMarked = [];
		const origUpdatePool = rt.pool.updateRuntimeSettings.bind(rt.pool);
		rt.pool.updateRuntimeSettings = (next) => {
			poolUpdates.push(next);
			origUpdatePool(next);
		};
		const origMarkDirty = rt.pool.markRoleDirty.bind(rt.pool);
		rt.pool.markRoleDirty = (name, distill) => {
			dirtyMarked.push(name);
			origMarkDirty(name, distill);
		};
		rt.pool.setContext = async () => {};

		try {
			// 1) runtime.updateConfig 原地热更新：保留 config 对象引用、写盘、同步池与标脏在岗成员
			const r1 = rt.updateConfig(
				{ memberCompaction: { bili: false, triggerRatio: 0.65, maxTokens: null }, stallTimeoutMs: 180_000 },
				{ scope: "project", globalConfigPath: globalCfg },
			);
			assert(rt.config === origConfigRef, "updateConfig 必须原地更新 config 对象以保持 StatusTracker 引用一致");
			assert(
				rt.config.memberCompaction.bili === false &&
				rt.config.memberCompaction.triggerRatio === 0.65 &&
				rt.config.memberCompaction.maxTokens === undefined &&
				rt.config.stallTimeoutMs === 180_000,
				`热更新后内存配置应立即可见并清除全局 maxTokens：${JSON.stringify(rt.config)}`,
			);
			assert(r1.dirtyMembers === 1 && dirtyMarked.includes("w1"), `压缩配置变更应标脏在岗成员：${JSON.stringify({ r1, dirtyMarked })}`);
			assert(poolUpdates.at(-1)?.memberCompaction?.bili === false, "RackPool 应实时同步最新 memberCompaction");
			const diskCfg = JSON.parse(readFileSync(paths.projectConfig, "utf8"));
			assert(diskCfg.memberCompaction.bili === false && diskCfg.memberCompaction.maxTokens === null, `项目 config.json 应落盘 null 哨兵清除全局值：${JSON.stringify(diskCfg)}`);

			// 2) 通过 runStewardCommand 执行 `/steward setting set ...` 与 `--plain`
			const notices = [];
			const configEvents = [];
			const deps = {
				runtime: rt,
				ui: { enter() {}, attach() {}, exit() {}, refresh() {} },
				ctx: {
					cwd: dir,
					hasUI: true,
					ui: {
						notify(msg, level) { notices.push({ msg, level }); },
						confirm: async () => true,
					},
				},
				resetAll() {},
				reviewPendingHire: async () => {},
				onConfigUpdated: (info) => configEvents.push(info),
			};

			await runStewardCommand("setting set codemode false", deps);
			assert(rt.config.codemode === false, "CLI 修改 codemode 应立即热生效");
			assert(configEvents.at(-1)?.codemodeChanged === true, "codemode 变更必须通知宿主热切换 Boss 工具集");

			await runStewardCommand("settings set cloneInlineTokenLimit 80k", deps);
			assert(rt.config.cloneInlineTokenLimit === 80_000, `cloneInlineTokenLimit 应解析 80k：${rt.config.cloneInlineTokenLimit}`);

			await runStewardCommand("settings set roleModels.worker anthropic/claude-sonnet-4-5", deps);
			assert(rt.config.roleModels?.worker === "anthropic/claude-sonnet-4-5", "roleModels.worker 应热更新");

			await runStewardCommand("settings set roleModels.worker clear", deps);
			assert(rt.config.roleModels?.worker === undefined, "roleModels.worker clear 应清除覆盖");

			await runStewardCommand("settings set roleThinking.reviewer high", deps);
			assert(rt.config.roleThinking?.reviewer === "high", "roleThinking.reviewer 应热更新");

			await runStewardCommand("settings set unknownKey foo", deps);
			assert(notices.at(-1)?.level === "warning" && notices.at(-1)?.msg.includes("未知配置项"), "非法键名应温和告警");

			await runStewardCommand("settings --plain", deps);
			assert(notices.at(-1)?.msg.includes("memberCompaction.bili") && notices.at(-1)?.msg.includes("cloneInlineTokenLimit"), "plain 摘要应列出关键配置项");

			// 3) 交互式 StewardSettingsComponent：渲染、↓ 移动、Enter 实时热切换与 Esc 关闭
			let closed = false;
			const comp = new StewardSettingsComponent(
				{
					getConfig: () => rt.config,
					getAvailableScopes: () => ["project", "global"],
					getInitialScope: () => "project",
					describeScope: (s) => s,
					getAvailableModels: () => [{ provider: "openai", id: "gpt-5-mini" }],
					applyPatch: (patch, scope) => {
						const res = rt.updateConfig(patch, { scope });
						return { ok: true, message: `热生效(${res.scope})`, config: rt.config };
					},
				},
				undefined,
				() => { closed = true; },
			);
			const initialScreen = comp.render(100).join("\n");
			assert(
				initialScreen.includes("Steward 设置") &&
				initialScreen.includes("员工启用 Bili 扩展") &&
				initialScreen.includes("员工原生压缩触发比例"),
				`设置面板应渲染核心选项：${initialScreen}`,
			);
			// 第 0 项是 scope，按 ↓ 移到第 1 项「员工启用 Bili 扩展」（当前 false），按 Enter 切回 true
			comp.handleInput("\x1b[B");
			comp.handleInput("\r");
			assert(rt.config.memberCompaction.bili === true, "交互面板 Enter 切换 bili 应立刻热生效");
			assert(comp.render(100).join("\n").includes("✓ 热生效(project)"), "底部状态行应展示热生效反馈");
			// 按 Esc 关闭面板
			comp.handleInput("\x1b");
			assert(closed === true, "Esc 应触发关闭回调");
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("/steward clear（纯 tmp 清理）与 /steward team clear（清空团队）职责分离 + 后台 TTL/体积清扫", async () => {
	const { load } = await import("./lib/context.mjs");
	const { createTeamDir, projectTmpDir, stewardPaths } = await load("project/paths.js");
	const { clearProjectTmpDir, sweepProjectTmpDir } = await load("project/tmp-cleanup.js");
	const { ensureDirs } = await load("team/team.js");
	const { runStewardCommand } = await load("extension/steward.js");
	const { readdirSync, symlinkSync, utimesSync } = await import("node:fs");
	const dir = mkdtempSync(join(tmpdir(), "steward-tmp-clear-split-"));

	try {
		const defPaths = stewardPaths(dir, "default");
		ensureDirs(defPaths);
		assert(existsSync(defPaths.tmp) && defPaths.tmp === projectTmpDir(dir), `ensureDirs 应自动创建项目 tmp 目录：${defPaths.tmp}`);

		// 1) 后台清扫：TTL 过期删旧、活跃嵌套文件保护、超体积按最旧淘汰且保护 1h 内活跃条目、不跟外部符号链接
		const outside = join(dir, "outside-secret.txt");
		writeFileSync(outside, "KEEP_OUTSIDE", "utf8");
		const now = 2_000_000_000_000;
		const hour = 60 * 60 * 1000;

		const expiredDir = join(defPaths.tmp, "old-25h");
		mkdirSync(expiredDir, { recursive: true });
		writeFileSync(join(expiredDir, "a.log"), "expired-log");
		utimesSync(join(expiredDir, "a.log"), (now - 25 * hour) / 1000, (now - 25 * hour) / 1000);
		utimesSync(expiredDir, (now - 25 * hour) / 1000, (now - 25 * hour) / 1000);

		const nestedFreshDir = join(defPaths.tmp, "dir-old-child-fresh");
		mkdirSync(nestedFreshDir, { recursive: true });
		writeFileSync(join(nestedFreshDir, "live.log"), "x".repeat(500));
		utimesSync(nestedFreshDir, (now - 30 * hour) / 1000, (now - 30 * hour) / 1000);
		utimesSync(join(nestedFreshDir, "live.log"), (now - 10 * 60 * 1000) / 1000, (now - 10 * 60 * 1000) / 1000);

		const olderBig = join(defPaths.tmp, "mid-5h-big.log");
		writeFileSync(olderBig, "b".repeat(800));
		utimesSync(olderBig, (now - 5 * hour) / 1000, (now - 5 * hour) / 1000);

		const linkEntry = join(defPaths.tmp, "ext-link");
		symlinkSync(outside, linkEntry);
		const swept = sweepProjectTmpDir(defPaths.tmp, {
			now,
			maxAgeMs: 24 * hour,
			maxBytes: 600,
			activeProtectMs: hour,
		});
		assert(!existsSync(expiredDir), "超过 24h 的旧临时目录必须被 TTL 清扫");
		assert(!existsSync(olderBig), "超 600B 体积上限且超过 1h 保护窗的旧大文件应被淘汰");
		assert(existsSync(nestedFreshDir), "内部有 10 分钟前活跃文件的目录绝不可被误删");
		assert(swept.removed.length >= 2 && swept.freedBytes >= 800, `清扫统计应准确：${JSON.stringify(swept)}`);

		// 2) `/steward clear` 仅清空 `.pi/steward/tmp/`，绝不动团队数据；传 `--force` 给出迁移提示
		writeFileSync(defPaths.team, JSON.stringify({ members: { w1: { name: "w1", role: "worker" } } }));
		const alphaPaths = createTeamDir(dir, "alpha");
		ensureDirs(alphaPaths);
		writeFileSync(alphaPaths.team, JSON.stringify({ members: { a1: { name: "a1", role: "worker" } } }));
		const notes = [];
		let resetCalls = 0;
		const deps = {
			runtime: {
				members: () => ["w1"],
				lines: () => [],
				costReport: () => [],
				focus: undefined,
				focusOn: () => ({ ok: true, who: "boss" }),
				config: { bossDelivery: "auto" },
				paths: defPaths,
				blockedByDraft: () => undefined,
				hireBlock: () => undefined,
				setTask: () => {},
				hire: async () => ({ ok: true, message: "" }),
				fire: async () => ({ ok: true, message: "" }),
				stopWork: async () => ({ ok: true, message: "" }),
				pendingApproval: () => undefined,
				createDepartment: async () => ({ ok: true, message: "" }),
				appointManager: async () => ({ ok: true, message: "" }),
				departmentLines: () => [],
				suspendDepartment: async () => ({ ok: true, message: "" }),
				recall: async () => ({ ok: true, message: "" }),
				recalls: () => [],
				directMembers: () => [],
				codenameOf: (n) => n,
				stopAndWait: async () => {},
				worktreeList: () => [],
				inspectWorktree: () => ({ ok: true, message: "" }),
				mergeWorktree: () => ({ ok: true, message: "" }),
				discardWorktree: () => ({ ok: true, message: "" }),
				discardAllWorktrees: () => ({ ok: true, dropped: 0, droppedIds: [], failed: [], message: "" }),
			},
			ui: { enter() {}, attach() {}, exit() {}, refresh() {} },
			ctx: {
				cwd: dir,
				ui: {
					notify: (text, level) => notes.push({ text, level }),
					confirm: async () => true,
				},
			},
			resetAll: () => { resetCalls += 1; },
			reviewPendingHire: async () => {},
			currentTeam: () => "default",
		};

		await runStewardCommand("clear --force", deps);
		assert(notes.at(-1)?.level === "warning" && notes.at(-1)?.text.includes("/steward team clear"), `clear --force 应指引改用 team clear：${JSON.stringify(notes.at(-1))}`);
		assert(existsSync(defPaths.team) && resetCalls === 0, "clear --force 不得触碰团队数据");

		await runStewardCommand("clear", deps);
		assert(existsSync(defPaths.tmp) && readdirSync(defPaths.tmp).length === 0, "/steward clear 应清空 tmp 内全部条目并保留空 tmp 目录");
		assert(readFileSync(outside, "utf8") === "KEEP_OUTSIDE", "清理 tmp 里的符号链接绝不得删掉外部目标文件");
		assert(existsSync(defPaths.team) && existsSync(alphaPaths.team) && resetCalls === 0, "/steward clear 绝不能触碰任何团队花名册或触发 resetAll");

		// 二次 clear 返回空提示
		await runStewardCommand("clear", deps);
		assert(notes.at(-1)?.text.includes("已是空的"), `空目录 clear 应友好提示：${notes.at(-1)?.text}`);

		// 3) `/steward team clear alpha` 清空非当前团队（不停止当前团队、不触发 resetAll）
		await runStewardCommand("team clear alpha", deps);
		assert(existsSync(alphaPaths.root) && !existsSync(alphaPaths.team), "team clear alpha 应清空 alpha 数据并保留空目录");
		assert(existsSync(defPaths.team) && resetCalls === 0, "清空非当前团队不应影响当前团队或触发 resetAll");

		// 4) `/steward team clear` 清空当前团队（触发 resetAll，保留 tmp 目录本身）
		await runStewardCommand("team clear", deps);
		assert(!existsSync(defPaths.team) && resetCalls === 1, "team clear 应清空当前默认团队并复位");
		assert(existsSync(defPaths.tmp), "team clear 不应破坏项目 tmp 目录");
		void clearProjectTmpDir;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
