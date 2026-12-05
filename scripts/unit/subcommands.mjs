import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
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
	stewardPaths,
} from "./lib/context.mjs";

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
		await runStewardCommand("clear --force", {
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

await check("unit runner：支持按功能域筛选并准确对账条数，未知域直接失败", async () => {
	const { execFileSync } = await import("node:child_process");
	const { buildDir } = await import("./lib/context.mjs");
	const compactEnv = { ...process.env, STEWARD_UNIT_BUILD: buildDir };
	delete compactEnv.PI_UNIT_VERBOSE;
	const filtered = execFileSync(process.execPath, [join(root, "scripts/unit.mjs"), "--skip-build", "authz"], {
		cwd: root,
		env: compactEnv,
		encoding: "utf8",
	});
	assert(filtered.includes("6 项全部通过"), `单域过滤 authz 应只跑 6 条并对账通过：${filtered}`);
	assert(!filtered.includes("PASS  "), `默认精简模式不应打印逐条 PASS 行：${filtered}`);
	const verbose = execFileSync(process.execPath, [join(root, "scripts/unit.mjs"), "--skip-build", "--verbose", "authz"], {
		cwd: root,
		env: compactEnv,
		encoding: "utf8",
	});
	assert(verbose.includes("PASS  ") && verbose.includes("6 项全部通过"), `--verbose 应展开逐条 PASS 行并对账通过：${verbose}`);
	const shortVerbose = execFileSync(process.execPath, [join(root, "scripts/unit.mjs"), "--skip-build", "--", "-v", "authz"], {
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

await check("unit runner：单条 check 超时立即标红、吐出缓冲日志、清掉派生子进程并快速退出（防 900s 死锁）", async () => {
	const { spawnSync } = await import("node:child_process");
	const { pathToFileURL } = await import("node:url");
	const { buildDir } = await import("./lib/context.mjs");
	const dir = mkdtempSync(join(tmpdir(), "steward-unit-timeout-"));
	const pidFile = join(dir, "sleeper.pid");
	const contextUrl = pathToFileURL(join(root, "scripts/unit/lib/context.mjs")).href;
	const script = `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const { check: runCheck } = await import(${JSON.stringify(contextUrl)});
await runCheck("模拟死锁用例", async () => {
	console.log("死锁前诊断输出");
	const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "inherit" });
	writeFileSync(${JSON.stringify(pidFile)}, String(sleeper.pid));
	while (true) await new Promise((resolve) => setTimeout(resolve, 20));
});
console.log("不应继续执行到后续用例");
`;
	try {
		const env = { ...process.env, STEWARD_UNIT_BUILD: buildDir, PI_UNIT_CHECK_TIMEOUT_MS: "250" };
		delete env.PI_UNIT_VERBOSE;
		const t0 = Date.now();
		const res = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
			cwd: root,
			env,
			encoding: "utf8",
			timeout: 10_000,
		});
		const elapsed = Date.now() - t0;
		const out = `${res.stdout ?? ""}${res.stderr ?? ""}`;
		assert(res.status === 1 && !res.error, `单条超时应以退出码 1 快速退出：status=${res.status} err=${res.error?.message} out=${out}`);
		assert(elapsed < 5_000, `250ms 超时用例不应长时间挂起，实际 ${elapsed}ms`);
		assert(out.includes("死锁前诊断输出"), `精简模式下超时也必须吐出已缓冲日志：${out}`);
		assert(out.includes("FAIL  模拟死锁用例:") && out.includes("用例超时"), `应明确标红并点名超时用例：${out}`);
		assert(out.includes("因单条用例超时提前终止") && !out.includes("不应继续执行到后续用例"), `超时后应立即终止 runner：${out}`);
		if (process.platform === "linux" && existsSync(pidFile)) {
			const sleeperPid = Number(readFileSync(pidFile, "utf8").trim());
			if (Number.isFinite(sleeperPid) && sleeperPid > 0) {
				// SIGKILL 后若容器内 pid 1 未及时回收孤儿，进程会停在僵尸态（stat 首字段 Z，对 kill(pid, 0) 仍返回 0）。
				const isGoneOrZombie = () => {
					try {
						process.kill(sleeperPid, 0);
					} catch {
						return true;
					}
					try {
						const stat = readFileSync(`/proc/${sleeperPid}/stat`, "utf8");
						const state = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0];
						return state === "Z" || state === "X";
					} catch {
						return true;
					}
				};
				let terminated = isGoneOrZombie();
				const deadline = Date.now() + 1_500;
				while (!terminated && Date.now() < deadline) {
					await new Promise((resolve) => setTimeout(resolve, 20));
					terminated = isGoneOrZombie();
				}
				assert(terminated, `超时退出前应终止派生的子进程 sleeper(${sleeperPid})`);
			}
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
		[join(root, "scripts/unit.mjs"), "--skip-build", "-j", "2", "authz", "department"],
		{ cwd: root, env: baseEnv, encoding: "utf8" },
	);
	assert(parallelCompact.includes("2 个域 · 19 项全部通过"), `并行两域应对账通过：${parallelCompact}`);
	assert(!parallelCompact.includes("PASS  "), `并行默认精简模式不应输出 PASS 明细：${parallelCompact}`);

	const parallelVerbose = execFileSync(
		process.execPath,
		[join(root, "scripts/unit.mjs"), "--skip-build", "--verbose", "--jobs=2", "department", "authz"],
		{ cwd: root, env: baseEnv, encoding: "utf8" },
	);
	assert(parallelVerbose.includes("2 个域 · 19 项全部通过"), `并行 verbose 应对账通过：${parallelVerbose}`);
	const passLines = parallelVerbose.split("\n").filter((line) => line.startsWith("PASS  "));
	assert(passLines.length === 19, `并行 verbose 应完整打印 19 条 PASS，实际 ${passLines.length}`);
	// suites 清单中 authz 排在 department 之前，即便命令行倒序传入且并发执行，输出仍按原清单顺序聚合。
	const authzIdx = parallelVerbose.indexOf("H2：主管不能解雇别的部门的人");
	const deptIdx = parallelVerbose.indexOf("部门：");
	assert(authzIdx >= 0 && deptIdx > authzIdx, `并行输出应按清单确定性排序（authz=${authzIdx}, dept=${deptIdx}）`);

	const serialOut = execFileSync(
		process.execPath,
		[join(root, "scripts/unit.mjs"), "--skip-build", "--serial", "authz", "department"],
		{ cwd: root, env: baseEnv, encoding: "utf8" },
	);
	assert(serialOut.includes("2 个域 · 19 项全部通过"), `--serial 应对账通过：${serialOut}`);

	const badJobs = spawnSync(process.execPath, [join(root, "scripts/unit.mjs"), "--skip-build", "-j", "0", "authz"], {
		cwd: root,
		env: baseEnv,
		encoding: "utf8",
	});
	assert(badJobs.status !== 0 && `${badJobs.stderr ?? ""}`.includes("参数错误"), `非法 -j 0 应非零退出并提示参数错误：${badJobs.stderr}`);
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

		// 6) 真实 CLI 端到端热缓存复用：以当前 buildDir 预置同指纹缓存目录，不传 --skip-build 直接跑 authz 零 tsc 命中。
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
		const cliOut = execFileSync(process.execPath, [join(root, "scripts/unit.mjs"), "authz"], {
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
