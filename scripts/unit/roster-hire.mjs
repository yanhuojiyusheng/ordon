import {
	DEFAULT_CONFIG,
	assert,
	assertCodename,
	check,
	evaluateHire,
	findCodename,
	fireMembers,
	freshProject,
	hireMembers,
	hostModule,
	load,
	loadTeam,
	runtimeModule,
	saveTeam,
	StewardRuntime,
	teamModule,
} from "./lib/context.mjs";

// ---- codename 校验 ----
await check("codename：岗位名被拒", () => {
	for (const bad of ["docs", "worker", "fixer", "Dev", "docs-bot", "tester2", "文档", "主管"]) {
		let threw = false;
		try {
			assertCodename(bad, "x");
		} catch (error) {
			threw = /岗位名/.test(error.message);
		}
		assert(threw, `${bad} 应该被拒`);
	}
});

await check("codename：人名放行 + 空值回落", () => {
	assert(assertCodename("阿岩", "w1") === "阿岩", "中文名应放行");
	assert(assertCodename("老陈", "w1") === "老陈", "中文名应放行");
	assert(assertCodename("Ada", "w1") === "Ada", "英文名应放行");
	assert(assertCodename("", "w1") === "w1", "空值要回落到 name");
	assert(assertCodename(undefined, "w2") === "w2", "undefined 要回落到 name");
});

// ---- 批量雇佣 ----
await check("批量雇佣：3 人一次落盘，codename 独立于 name", () => {
	const { paths, team } = freshProject("hire");
	const hired = hireMembers(team, paths, [
		{ name: "w1", codename: "阿岩", role: "worker", department: "修复" },
		{ name: "rev", codename: "小满", role: "reviewer", department: "修复" },
		{ name: "plan", codename: "老陈", role: "planner", department: "修复" },
	]);
	saveTeam(paths, team);
	const back = loadTeam(paths);
	assert(hired.length === 3, `应招到 3 人，实际 ${hired.length}`);
	assert(Object.keys(back.members).length === 3, "team.json 应有 3 人");
	assert(back.members.w1.codename === "阿岩", "codename 没落盘");
	assert(back.members.rev.role === "reviewer", "role 没落盘");
	assert(findCodename(back, "小满") === "rev", "codename 反查失败");
	assert(back.departments.length === 1, "同一个部门名不该建两个部门");
});

await check("批量雇佣：重名 codename 整批不落盘", () => {
	const { paths, team } = freshProject("dupc");
	let threw = "";
	try {
		hireMembers(team, paths, [
			{ name: "a1", codename: "阿岩", role: "worker", department: "d" },
			{ name: "a2", codename: "阿岩", role: "worker", department: "d" },
		]);
	} catch (error) {
		threw = error.message;
	}
	assert(/已被 a1 占用/.test(threw), `应报 codename 冲突，实际: ${threw || "(无异常)"}`);
	assert(Object.keys(team.members).length === 0, "整批失败时不该有人落盘");
});

await check("批量雇佣：暂离窗口内的同代号也算占用（同名重招除外）", () => {
	const { paths, team } = freshProject("dupc-recall");
	hireMembers(team, paths, [{ name: "w1", codename: "阿岩", role: "worker", department: "d" }]);
	const member = team.members.w1;
	fireMembers(team, paths, ["w1"]);
	teamModule.addRecall(team, member, "fire");
	let threw = "";
	try {
		hireMembers(team, paths, [{ name: "w2", codename: "阿岩", role: "worker", department: "d" }]);
	} catch (error) {
		threw = error.message;
	}
	assert(/暂离成员 w1/.test(threw), `同代号暂离者应拦住新招，实际: ${threw || "(无异常)"}`);
	assert(!team.members.w2, "被拒时 w2 不该落盘");
	assert(Object.keys(team.members).length === 0, "整批拒掉后花名册仍为空");
	// 同名重招不属于冲突：这个槽位本来就会摘掉旧召回条目、换新代次。
	const rehired = hireMembers(team, paths, [{ name: "w1", codename: "阿岩", role: "worker", department: "d" }])[0];
	assert(rehired.generation === 2, `同名重招应为第 2 代，实际 ${rehired.generation}`);
	assert(!team.recalls?.some((entry) => entry.name === "w1"), "同名重招后旧召回条目应被摘掉");
});

await check("批量雇佣：暂离窗口逾期后同代号可再次使用", () => {
	const { paths, team } = freshProject("dupc-recall-expired");
	hireMembers(team, paths, [{ name: "w1", codename: "阿岩", role: "worker", department: "d" }]);
	const member = team.members.w1;
	fireMembers(team, paths, ["w1"]);
	teamModule.addRecall(team, member, "fire", { now: Date.now() - 31 * 60 * 1000 });
	const hired = hireMembers(team, paths, [{ name: "w2", codename: "阿岩", role: "worker", department: "d" }]);
	assert(hired.length === 1 && team.members.w2.codename === "阿岩", "过期记录不应再挡新招");
});

await check("批量解雇：3 人一次开掉", () => {
	const { paths, team } = freshProject("fire");
	hireMembers(team, paths, [
		{ name: "a", codename: "甲", role: "worker", department: "d" },
		{ name: "b", codename: "乙", role: "worker", department: "d" },
		{ name: "c", codename: "丙", role: "worker", department: "d" },
	]);
	fireMembers(team, paths, ["a", "b", "c"]);
	assert(Object.keys(team.members).length === 0, "应全部开除");
	// 部门留着但部长空缺：解散是 boss 的显式决定（/steward dept、后续 suspend），
	// 一次 fire 顺手把部门删掉会让「补任部长」变成无声建新部。
	assert(team.departments.length === 1, "部门应保留（等补任或解散）");
	assert(team.departments[0].manager === "", "人都走了，部长应为空缺");
	assert(team.departments[0].members.length === 0, "部门成员索引应清空");
});

await check("批量解雇：名单里有不存在的名字就整批不动", () => {
	const { paths, team } = freshProject("fire2");
	hireMembers(team, paths, [
		{ name: "a", codename: "甲", role: "worker", department: "d" },
		{ name: "b", codename: "乙", role: "worker", department: "d" },
	]);
	let threw = false;
	try {
		fireMembers(team, paths, ["a", "ghost"]);
	} catch {
		threw = true;
	}
	assert(threw, "应抛错");
	assert(Object.keys(team.members).length === 2, "失败时不该开除任何人");
});

// ---- 批次阈值 ----
await check("批次审批：已有团队招完少于 10 人直接入册，满 10 人后按 30% 向上取整审批", async () => {
	const { approvalBatchThreshold } = await load("team/hire.js");
	const mk = (n) => {
		const team = { version: 1, createdAt: "", root: "/tmp", departments: [], members: {} };
		for (let i = 0; i < n; i++) {
			const name = `m${i}`;
			team.members[name] = { name, codename: name, role: "worker", department: "d", hiredAt: "", sessionFile: "" };
		}
		return team;
	};
	// 阈值配置与硬上限一起给：c=25 时 7 人整批会到 32 人，必须把 maxTeamSize 放宽，否则先撞硬拒分支。
	const cfg = (growthApprovalThreshold, maxTeamSize = DEFAULT_CONFIG.maxTeamSize) => ({ ...DEFAULT_CONFIG, growthApprovalThreshold, maxTeamSize });
	const strict = { ...DEFAULT_CONFIG, growthApprovalThreshold: 0, absoluteApprovalThreshold: 1 };
	assert(evaluateHire(mk(3), strict, 6).smallQuota, "一次从 3 人招到 9 人也应免审批");
	assert(evaluateHire(mk(3), DEFAULT_CONFIG, 7).needsApproval, "3 人一次招 7 人（满 10 人且 ≥ ceil(3×30%)=1）应走审批");
	assert(evaluateHire(mk(10), DEFAULT_CONFIG, 2).smallQuota, "10 人时一次招 2 人（< ceil(10×30%)=3）应直接免审入册");
	assert(evaluateHire(mk(10), DEFAULT_CONFIG, 3).needsApproval, "10 人时一次招 3 人（≥ ceil(10×30%)=3）应触发审批");
	assert(evaluateHire(mk(11), DEFAULT_CONFIG, 3).smallQuota, "11 人时一次招 3 人（< ceil(11×30%)=4）应直接免审入册");
	assert(evaluateHire(mk(11), DEFAULT_CONFIG, 4).needsApproval, "11 人时一次招 4 人（≥ ceil(11×30%)=4）应触发审批");

	// ---- 阈值判定的十进制精确性 ----
	// 旧实现 `toPrecision(12)` 把 3.000000000001 抹成 3，门槛少算 1 人。
	const tiny = 0.3000000000001;
	assert(approvalBatchThreshold(10, tiny) === 4, `10×0.3000000000001 应向上取整为 4，实际 ${approvalBatchThreshold(10, tiny)}`);
	assert(evaluateHire(mk(10), cfg(tiny), 3).needsApproval === false, `3 人 < 4 人门槛应免审，实际：${evaluateHire(mk(10), cfg(tiny), 3).reason}`);
	assert(evaluateHire(mk(10), cfg(tiny), 4).needsApproval === true, `4 人已达门槛应审批，实际：${evaluateHire(mk(10), cfg(tiny), 4).reason}`);
	assert(evaluateHire(mk(10), cfg(tiny), 4).reason.includes("审批门槛 4 人"), `门槛文案应印 4：${evaluateHire(mk(10), cfg(tiny), 4).reason}`);

	// `11×0.36363636363636365 = 4.00000000000000015…`：4/11 严格小于该阈值，门槛必须是 5 人。
	// 用 double 除法（`batch/current >= g`）会因舍入把 4 判成达标 —— 这里钉死不许退回浮点比较。
	const longRatio = 0.36363636363636365;
	assert(approvalBatchThreshold(11, longRatio) === 5, `11×0.36363636363636365 应向上取整为 5，实际 ${approvalBatchThreshold(11, longRatio)}`);
	assert(evaluateHire(mk(11), cfg(longRatio), 4).needsApproval === false, `4 人 < 5 人门槛应免审，实际：${evaluateHire(mk(11), cfg(longRatio), 4).reason}`);
	assert(evaluateHire(mk(11), cfg(longRatio), 5).needsApproval === true, `5 人已达门槛应审批，实际：${evaluateHire(mk(11), cfg(longRatio), 5).reason}`);
	assert(evaluateHire(mk(11), cfg(longRatio), 5).reason.includes("审批门槛 5 人"), `门槛文案应印 5：${evaluateHire(mk(11), cfg(longRatio), 5).reason}`);

	// 反向对照：普通百分比不能被精确化改坏。
	assert(approvalBatchThreshold(25, 0.28) === 7, `25×28% 应向上取整为 7，实际 ${approvalBatchThreshold(25, 0.28)}`);
	assert(evaluateHire(mk(25), cfg(0.28, 40), 6).needsApproval === false, `25 人招 6 人应免审，实际：${evaluateHire(mk(25), cfg(0.28, 40), 6).reason}`);
	assert(evaluateHire(mk(25), cfg(0.28, 40), 7).needsApproval === true, `25 人招 7 人应审批，实际：${evaluateHire(mk(25), cfg(0.28, 40), 7).reason}`);

	// 朴素 ceil 回归防线：`100×0.07` 在 double 里是 `7.000000000000001`，不能被顶成 8。
	assert(approvalBatchThreshold(100, 0.07) === 7, `100×7% 应向上取整为 7（朴素 ceil 会得 8），实际 ${approvalBatchThreshold(100, 0.07)}`);
	assert(evaluateHire(mk(100), cfg(0.07, 200), 6).needsApproval === false, `100 人招 6 人应免审，实际：${evaluateHire(mk(100), cfg(0.07, 200), 6).reason}`);

	// 0 档：门槛按最小批次 1 执行，但 `ceil(10×0%)=0 ≠ 1`，文案不能印那条例式。
	assert(approvalBatchThreshold(10, 0) === 1, `增幅阈值 0 应回落最小批次 1，实际 ${approvalBatchThreshold(10, 0)}`);
	const zeroVerdict = evaluateHire(mk(10), cfg(0), 1);
	assert(zeroVerdict.needsApproval === true, `0 档 10 人招 1 人应审批，实际：${zeroVerdict.reason}`);
	assert(zeroVerdict.reason.includes("审批门槛 1 人"), `0 档文案应说明按最小批次 1 执行：${zeroVerdict.reason}`);
	assert(!zeroVerdict.reason.includes("ceil(10×0%)"), `0 档文案不该印不成立的算式 ceil(10×0%)：${zeroVerdict.reason}`);

	// 文案精度：阈值百分比按配置十进制字面量精确打印，`Math.round` 那版会把 30.1% 印成 30%。
	const p301 = evaluateHire(mk(10), cfg(0.301), 4);
	assert(p301.reason.includes("30.1%"), `0.301 应印 30.1%：${p301.reason}`);
	const pTiny = evaluateHire(mk(10), cfg(tiny), 4);
	assert(pTiny.reason.includes("30.00000000001%"), `0.3000000000001 应精确印 30.00000000001%：${pTiny.reason}`);
	const pPlain = evaluateHire(mk(10), cfg(0.3), 3);
	assert(pPlain.reason.includes("30%") && !pPlain.reason.includes("30.0%"), `0.3 应印 30% 而不是 30.0%：${pPlain.reason}`);

	// 交卷要求的 reason 原文：跑 `node scripts/unit.mjs` 时一并落进输出。
	for (const [c, g, b, max] of [
		[10, tiny, 3, 30],
		[10, tiny, 4, 30],
		[11, longRatio, 4, 30],
		[11, longRatio, 5, 30],
		[10, 0.301, 4, 30],
		[10, 0, 1, 30],
		[25, 0.28, 7, 40],
		[100, 0.07, 7, 200],
	]) {
		console.log(`      阈值样例 c=${c} g=${g} b=${b} → thr=${approvalBatchThreshold(c, g)} · ${evaluateHire(mk(c), cfg(g, max), b).reason}`);
	}
});

await check("批次审批：空团队招 3 人也必须审批（初始团队要用户点头）", () => {
	const team = { version: 1, createdAt: "", root: "/tmp", departments: [], members: {} };
	const verdict = evaluateHire(team, DEFAULT_CONFIG, 3);
	assert(verdict.allowed, `空团队首批应允许（只是要审批）: ${verdict.reason}`);
	assert(verdict.needsApproval, `初始团队必须弹框让用户同意: ${verdict.reason}`);
	assert(!verdict.smallQuota, "初始团队不属于小额度，超时不能自批");
});

await check("批次审批：整批超硬上限就整批拒", () => {
	const team = { version: 1, createdAt: "", root: "/tmp", departments: [], members: {} };
	for (let i = 0; i < DEFAULT_CONFIG.maxTeamSize - 1; i++) {
		team.members[`m${i}`] = { name: `m${i}`, codename: `m${i}`, role: "worker", department: "d", hiredAt: "", sessionFile: "" };
	}
	const verdict = evaluateHire(team, DEFAULT_CONFIG, 5);
	assert(!verdict.allowed, "超上限应硬拒");
});

await check("模型分层：config 解析 roleModels/roleThinking，resolveConfiguredModel 支持后缀、凭证检查与降级告警", async () => {
	const { load } = await import("./lib/context.mjs");
	const { pickConfig } = await load("project/config.js");
	const { resolveConfiguredModel, resolveMemberModelConfig } = await load("rack/model-spec.js");

	const cfg = pickConfig(
		{
			roleModels: { worker: "openai/gpt-5-mini:low", reviewer: "anthropic/claude-opus-4-5", boss: "ignored", planner: "   " },
			roleThinking: { worker: "low", planner: "high", reviewer: "invalid-level" },
		},
		"config.json",
	);
	assert(cfg.roleModels?.worker === "openai/gpt-5-mini:low" && cfg.roleModels?.reviewer === "anthropic/claude-opus-4-5", `应保留有效 roleModels：${JSON.stringify(cfg.roleModels)}`);
	assert(!cfg.roleModels?.planner && !("boss" in (cfg.roleModels ?? {})), "空白项和 boss 角色应被忽略");
	assert(cfg.roleThinking?.worker === "low" && cfg.roleThinking?.planner === "high" && !cfg.roleThinking?.reviewer, `无效 thinkingLevel 应回退忽略：${JSON.stringify(cfg.roleThinking)}`);

	const overridden = resolveMemberModelConfig({ role: "worker", model: "openai/gpt-5.4", thinkingLevel: "high" }, cfg);
	assert(overridden.model === "openai/gpt-5.4" && overridden.thinkingLevel === "high", "单人配置应覆盖角色默认");
	const inherited = resolveMemberModelConfig({ role: "worker" }, cfg);
	assert(inherited.model === "openai/gpt-5-mini:low" && inherited.thinkingLevel === "low", "缺省时应继承角色默认");

	const catalog = [
		{ provider: "openai", id: "gpt-5-mini" },
		{ provider: "openrouter", id: "qwen/qwen3-coder:exacto" },
		{ provider: "magpie", id: "group/general" },
		{ provider: "anthropic", id: "claude-opus-4-5" },
	];
	const auth = (provider) => provider === "openai" || provider === "openrouter" || provider === "magpie";

	const withSuffix = resolveConfiguredModel("openai/gpt-5-mini:low", undefined, catalog, auth);
	assert(withSuffix.model?.id === "gpt-5-mini" && withSuffix.thinkingLevel === "low" && !withSuffix.warning, `应拆分 :low 后缀：${JSON.stringify(withSuffix)}`);

	const explicitWins = resolveConfiguredModel("openai/gpt-5-mini:low", "high", catalog, auth);
	assert(explicitWins.thinkingLevel === "high", "显式 thinkingLevel 应覆盖字符串后缀");

	const colonModel = resolveConfiguredModel("openrouter/qwen/qwen3-coder:exacto", undefined, catalog, auth);
	assert(colonModel.model?.id === "qwen/qwen3-coder:exacto" && !colonModel.warning, "带冒号的模型 id 不应被误拆");

	const slashWithProvider = resolveConfiguredModel("magpie/group/general", undefined, catalog, auth);
	assert(slashWithProvider.model?.provider === "magpie" && slashWithProvider.model?.id === "group/general" && !slashWithProvider.warning, "provider/斜杠模型 id 应精确命中");

	const bareSlashModel = resolveConfiguredModel("group/general:high", undefined, catalog, auth);
	assert(
		bareSlashModel.model?.provider === "magpie" && bareSlashModel.model?.id === "group/general" && bareSlashModel.thinkingLevel === "high" && !bareSlashModel.warning,
		`未写 provider 的斜杠模型 id 也应回退命中并保留后缀：${JSON.stringify(bareSlashModel)}`,
	);

	const noAuth = resolveConfiguredModel("anthropic/claude-opus-4-5", "high", catalog, auth);
	assert(!noAuth.model && noAuth.thinkingLevel === "high" && /缺少 provider 凭证/.test(noAuth.warning ?? ""), `无凭证应回退默认并告警：${JSON.stringify(noAuth)}`);

	const missing = resolveConfiguredModel("unknown/foo-bar:minimal", undefined, catalog, auth);
	assert(!missing.model && missing.thinkingLevel === "minimal" && /未找到模型/.test(missing.warning ?? ""), `未命中应回退默认并告警：${JSON.stringify(missing)}`);
});

await check("模型分层：hire 支持单人 model/thinkingLevel 持久化并拒绝非法 thinkingLevel", () => {
	const { paths, team } = freshProject("hire-model");
	const hired = hireMembers(team, paths, [
		{ name: "w1", codename: "阿岩", role: "worker", department: "core", model: "openai/gpt-5-mini", thinkingLevel: "low" },
	]);
	saveTeam(paths, team);
	assert(hired[0]?.model === "openai/gpt-5-mini" && hired[0]?.thinkingLevel === "low", "入册成员应保存 model 与 thinkingLevel");
	const reloaded = loadTeam(paths);
	assert(reloaded.members.w1?.model === "openai/gpt-5-mini" && reloaded.members.w1?.thinkingLevel === "low", "落盘重读后应保留 model 与 thinkingLevel");

	let threw = "";
	try {
		hireMembers(reloaded, paths, [
			{ name: "w2", codename: "小满", role: "worker", department: "core", thinkingLevel: "turbo" },
		]);
	} catch (error) {
		threw = error.message;
	}
	assert(/thinkingLevel/.test(threw), `非法 thinkingLevel 应整批拒绝：${threw}`);
});

await check("配置合并：~/.pi/steward/config.json 与项目 config.json 按字段和角色合并，支持项目清除全局覆盖", async () => {
	const { mkdirSync, writeFileSync } = await import("node:fs");
	const { dirname, join } = await import("node:path");
	const { load } = await import("./lib/context.mjs");
	const { loadConfig } = await load("project/config.js");
	const { resolveMemberModelConfig } = await load("rack/model-spec.js");
	const { dir, paths } = freshProject("global-config-merge");

	const globalFile = join(dir, "fake-home", ".pi", "steward", "config.json");
	mkdirSync(dirname(globalFile), { recursive: true });
	writeFileSync(globalFile, JSON.stringify({
		rackSize: 8,
		bossDelivery: "queue",
		roleModels: { worker: "openai/gpt-5-mini", reviewer: "anthropic/claude-opus-4-5", planner: "openai/o3" },
		roleThinking: { worker: "low", reviewer: "high" },
	}));

	// 1. 仅有全局配置时，全局配置生效。
	const onlyGlobal = loadConfig(paths, globalFile);
	assert(onlyGlobal.rackSize === 8 && onlyGlobal.bossDelivery === "queue", `应继承全局标量配置：${JSON.stringify(onlyGlobal)}`);
	assert(onlyGlobal.roleModels?.worker === "openai/gpt-5-mini" && onlyGlobal.roleModels?.reviewer === "anthropic/claude-opus-4-5", "应继承全局 roleModels");

	// 2. 项目配置覆盖同名标量与单个角色，保留未覆盖的全局角色，且 "" / null 可清除全局角色覆盖。
	mkdirSync(paths.root, { recursive: true });
	writeFileSync(paths.config, JSON.stringify({
		bossDelivery: "auto",
		roleModels: { worker: "openai/gpt-5.4", planner: "" },
		roleThinking: { reviewer: null, manager: "medium" },
	}));
	const merged = loadConfig(paths, globalFile);
	assert(merged.rackSize === 8, "项目未写的标量应保留全局值");
	assert(merged.bossDelivery === "auto", "项目标量应覆盖全局值");
	assert(merged.roleModels?.worker === "openai/gpt-5.4", "项目角色模型应覆盖全局值");
	assert(merged.roleModels?.reviewer === "anthropic/claude-opus-4-5", "项目未写的角色应保留全局值");
	assert(!merged.roleModels?.planner, "项目写空串应清除全局对应角色覆盖");
	assert(merged.roleThinking?.worker === "low" && merged.roleThinking?.manager === "medium" && !merged.roleThinking?.reviewer, `roleThinking 合并与 null 清除结果不对：${JSON.stringify(merged.roleThinking)}`);

	// 3. 跟随 boss 默认模型优先级：单人 > 合并后角色配置 > boss 当前模型。
	const bossDefault = { model: "anthropic/claude-sonnet-4-5", thinkingLevel: "high" };
	const followBoss = resolveMemberModelConfig({ role: "planner" }, merged, bossDefault);
	assert(followBoss.model === "anthropic/claude-sonnet-4-5" && followBoss.thinkingLevel === "high", `未配角色模型的成员应跟随 boss：${JSON.stringify(followBoss)}`);
	const keepRole = resolveMemberModelConfig({ role: "worker" }, merged, bossDefault);
	assert(keepRole.model === "openai/gpt-5.4" && keepRole.thinkingLevel === "low", `已配角色模型的成员不应被 boss 覆盖：${JSON.stringify(keepRole)}`);
	const roleModelOnly = resolveMemberModelConfig({ role: "reviewer" }, merged, bossDefault);
	assert(roleModelOnly.model === "anthropic/claude-opus-4-5" && roleModelOnly.thinkingLevel === undefined, `仅配角色模型时不强行套用 boss 思考强度：${JSON.stringify(roleModelOnly)}`);
});

await check("配置合并：项目层非法角色值回退上级有效值，空串/null 仍清除", async () => {
	const { mkdirSync, writeFileSync } = await import("node:fs");
	const { dirname, join } = await import("node:path");
	const { load } = await import("./lib/context.mjs");
	const { loadConfig } = await load("project/config.js");
	const { dir, paths } = freshProject("invalid-role-merge");

	const globalFile = join(dir, "fake-home", ".pi", "steward", "config.json");
	mkdirSync(dirname(globalFile), { recursive: true });
	writeFileSync(globalFile, JSON.stringify({
		roleModels: { worker: "provider/worker", reviewer: "provider/reviewer" },
		roleThinking: { worker: "medium", reviewer: "high" },
	}));

	// 项目层写非法类型与非法思考强度：不能把用户层两个有效值抹掉。
	mkdirSync(paths.root, { recursive: true });
	writeFileSync(paths.config, JSON.stringify({
		roleModels: { worker: false },
		roleThinking: { worker: "medum" },
	}));
	const inherited = loadConfig(paths, globalFile);
	assert(inherited.roleModels?.worker === "provider/worker", `非法 roleModels 应回退用户层有效值：${JSON.stringify(inherited.roleModels)}`);
	assert(inherited.roleThinking?.worker === "medium", `非法 roleThinking 应回退用户层有效值：${JSON.stringify(inherited.roleThinking)}`);
	assert(inherited.roleModels?.reviewer === "provider/reviewer" && inherited.roleThinking?.reviewer === "high", "项目未写的角色应继续继承用户层");
	assert(!inherited.roleModels?.manager && !inherited.roleThinking?.manager, "两层都没写的角色应保持缺失");

	// 空串 / null 仍是显式清除，不能被回退逻辑当成非法值救回来。
	writeFileSync(paths.config, JSON.stringify({
		roleModels: { worker: "" },
		roleThinking: { worker: null },
	}));
	const cleared = loadConfig(paths, globalFile);
	assert(!cleared.roleModels?.worker && !cleared.roleThinking?.worker, `空串/null 应清除角色覆盖：${JSON.stringify(cleared)}`);
	assert(cleared.roleModels?.reviewer === "provider/reviewer" && cleared.roleThinking?.reviewer === "high", "清除单个角色不应影响其它角色");
});

// ---- 会话文件名唯一性（工单 t-20261201120839-7f3c8c297501） ----
// 旧扁平布局 `<name>.<代次>.jsonl` 与成员名共用命名空间：`a` 的第 2 代和成员 `a.2` 的第 1 代
// 是同一个字符串。归属可证明才读旧文件，证不了就让位到 `sessions/<name>/<代次>.jsonl`；
// 旧文件一律原处保留（不迁移、不改名、不删除）。
await check("会话文件：存在成员 `a.2` 时，`a` 的第 2 代不得读共用的旧文件", async () => {
	const { existsSync, readFileSync, writeFileSync } = await import("node:fs");
	const { join } = await import("node:path");
	const { paths, team } = freshProject("session-ns");
	const legacy = join(paths.sessions, "a.2.jsonl");
	hireMembers(team, paths, [{ name: "a", codename: "甲", role: "worker", department: "" }]);
	fireMembers(team, paths, ["a"]);
	const second = hireMembers(team, paths, [{ name: "a", codename: "甲", role: "worker", department: "" }])[0];
	assert(second.generation === 2, `重招代次应为 2，实际 ${second.generation}`);
	assert(second.sessionFile === legacy, `只有 a 且盘上无旧文件时第 2 代沿用旧扁平路径，实际 ${second.sessionFile}`);
	// `a` 的第 2 代跑过之后，这条旧文件就是它的会话（花名册里也登记着这路径）。
	writeFileSync(legacy, '{"type":"session","note":"a-gen2"}\n');
	// 再写一个合法成员 `a.2`：它的自然第 1 代路径正好也是这一条。
	const dotted = hireMembers(team, paths, [{ name: "a.2", codename: "点甲", role: "worker", department: "" }])[0];
	assert(dotted.sessionFile !== legacy, `a.2 不能占用 a 旧代的文件，实际 ${dotted.sessionFile}`);
	saveTeam(paths, team);
	const disk = loadTeam(paths);
	assert(disk.members["a.2"].sessionFile !== legacy, `落盘后 a.2 也不能占用旧文件，实际 ${disk.members["a.2"].sessionFile}`);
	assert(disk.members.a.sessionFile !== legacy, `存在同名成员 a.2 后 a 必须让位，实际 ${disk.members.a.sessionFile}`);
	assert(disk.members.a.sessionFile !== disk.members["a.2"].sessionFile, "两个成员不能共用一个 session 文件");
	assert(disk.members.a.sessionFile.endsWith(join("a", "2.jsonl")), `a 的第 2 代应进分目录布局，实际 ${disk.members.a.sessionFile}`);
	assert(disk.members["a.2"].sessionFile.endsWith(join("a.2", "1.jsonl")), `a.2 应进分目录布局，实际 ${disk.members["a.2"].sessionFile}`);
	assert(existsSync(legacy) && readFileSync(legacy, "utf8").includes("a-gen2"), "旧文件必须原处保留，不迁移不删除");
});

await check("会话文件：先招 `a.2`，`a` 重招到第 2 代也不抢它的文件", async () => {
	const { existsSync } = await import("node:fs");
	const { join } = await import("node:path");
	const { paths, team } = freshProject("session-ns2");
	const dottedHired = hireMembers(team, paths, [{ name: "a.2", codename: "点甲", role: "worker", department: "" }])[0];
	assert(dottedHired.sessionFile === join(paths.sessions, "a.2.jsonl"), `只有 a.2 时第 1 代沿用旧扁平路径，实际 ${dottedHired.sessionFile}`);
	hireMembers(team, paths, [{ name: "a", codename: "甲", role: "worker", department: "" }]);
	fireMembers(team, paths, ["a"]);
	const second = hireMembers(team, paths, [{ name: "a", codename: "甲", role: "worker", department: "" }])[0];
	assert(second.generation === 2, `重招代次应为 2，实际 ${second.generation}`);
	assert(second.sessionFile !== dottedHired.sessionFile, `a 的第 2 代不能占 a.2 的文件，实际 ${second.sessionFile}`);
	assert(second.sessionFile !== team.members["a.2"].sessionFile, "两个成员不能共用一个 session 文件");
	assert(second.sessionFile.endsWith(join("a", "2.jsonl")), `a 的第 2 代应进分目录布局，实际 ${second.sessionFile}`);
	assert(!existsSync(second.sessionFile), "新路径不该被误当成已存在的文件");
});

await check("会话文件：孤立旧文件（花名册里没人登记它）一律不回读", async () => {
	const { existsSync, readFileSync, writeFileSync } = await import("node:fs");
	const { join } = await import("node:path");
	const { memberSessionFile } = await load("project/paths.js");
	const { paths, team } = freshProject("session-ns4");
	// 盘上躺着一个旧扁平文件，但花名册里没有任何成员记录过它（比如手工拷进来的残留）。
	const legacy = join(paths.sessions, "a.2.jsonl");
	const sentinel = '{"type":"session","note":"orphan-disk-file"}\n';
	writeFileSync(legacy, sentinel);
	hireMembers(team, paths, [{ name: "a.2", codename: "点甲", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const dotted = loadTeam(paths).members["a.2"];
	assert(dotted.sessionFile === join(paths.sessions, "a.2", "1.jsonl"), `孤立旧文件存在时 a.2 应进分目录布局，实际 ${dotted.sessionFile}`);
	const fresh = memberSessionFile(paths, loadTeam(paths), "a.2", 1);
	assert(fresh === dotted.sessionFile, `重算应与落盘一致，实际 ${fresh}`);
	assert(fresh !== legacy, `孤立旧文件绝不能被认领，实际 ${fresh}`);
	assert(!existsSync(fresh), `新路径此时还不该存在，实际 ${fresh}`);
	assert(readFileSync(legacy, "utf8") === sentinel, "孤立旧文件必须原处保留、内容不被改写");
});

await check("会话文件：花名册自己登记过旧路径时仍沿用并续读（既有团队不丢历史）", async () => {
	const { existsSync, readFileSync, writeFileSync } = await import("node:fs");
	const { join } = await import("node:path");
	const { memberSessionFile } = await load("project/paths.js");
	const { paths, team } = freshProject("session-ns5");
	const legacy = join(paths.sessions, "a.2.jsonl");
	// 只有 `a`，且它是自己重招到第 2 代时登记的这条旧路径（retired.a = 1）。
	hireMembers(team, paths, [{ name: "a", codename: "甲", role: "worker", department: "" }]);
	fireMembers(team, paths, ["a"]);
	const second = hireMembers(team, paths, [{ name: "a", codename: "甲", role: "worker", department: "" }])[0];
	assert(second.generation === 2 && team.retired?.a === 1, `代次与 retired 应为 2/1，实际 ${second.generation}/${team.retired?.a}`);
	writeFileSync(legacy, '{"type":"session","note":"a-gen2"}\n');
	saveTeam(paths, team);
	const disk = loadTeam(paths);
	assert(disk.members.a.sessionFile === legacy, `已登记过旧路径就该沿用，实际 ${disk.members.a.sessionFile}`);
	const reread = memberSessionFile(paths, disk, "a", 2, disk.members.a.sessionFile);
	assert(reread === legacy, `花名册登记过的旧路径必须继续读，实际 ${reread}`);
	assert(existsSync(legacy) && readFileSync(legacy, "utf8").includes("a-gen2"), "旧会话文件必须仍可读到");
	assert(!existsSync(join(paths.sessions, "a", "2.jsonl")), "已绑定的旧路径不该再另建分目录文件");
});

await check("会话文件：只有 a 时第 2 代继续读旧扁平文件（既有团队不丢历史）", async () => {
	const { existsSync } = await import("node:fs");
	const { join } = await import("node:path");
	const { paths, team } = freshProject("session-ns3");
	hireMembers(team, paths, [{ name: "a", codename: "甲", role: "worker", department: "" }]);
	fireMembers(team, paths, ["a"]);
	const second = hireMembers(team, paths, [{ name: "a", codename: "甲", role: "worker", department: "" }])[0];
	saveTeam(paths, team);
	const disk = loadTeam(paths);
	assert(disk.members.a.sessionFile === second.sessionFile, "落盘再读回路径不应漂移");
	assert(disk.members.a.sessionFile === join(paths.sessions, "a.2.jsonl"), `应沿用旧扁平路径，实际 ${disk.members.a.sessionFile}`);
	assert(!existsSync(join(paths.sessions, "a", "2.jsonl")), "归属可证明时不该另建分目录文件");
});

// ---- 分目录布局下的账本定位（工单 t-20261201141501-1fd853a31322） ----
// 成员侧 `get_task` 靠 spawn 帧里的 `stewardRoot` 读 `.pi/steward/assigned-tasks.json`。
// 前台必须显式下发；万一没下发，回退只能按 sessionFile 的布局形状推导（不读文件内容、不猜层级）：
// 扁平 `sessions/<name>.jsonl` / `sessions/<name>.<代次>.jsonl` 上两层就是 `.pi/steward`，
// 分目录 `sessions/<name>/<代次>.jsonl` 必须上三层，否则会错读成 `.pi/steward/sessions`。
await check("会话文件：分目录布局下成员仍能定位到真实账本（stewardRoot 下发 + 回退按布局推导）", async () => {
	const { existsSync, writeFileSync } = await import("node:fs");
	const { join } = await import("node:path");
	const { resolveStewardRoot } = await load("rack/rack-protocol.js");
	const { RackPool } = hostModule;
	const { dir, paths, team } = freshProject("session-ns6");
	// 构造分目录布局：先有成员 `a.2`，`a` 重招到第 2 代就只能让位到 sessions/a/2.jsonl。
	hireMembers(team, paths, [{ name: "a.2", codename: "点甲", role: "worker", department: "" }]);
	hireMembers(team, paths, [{ name: "a", codename: "甲", role: "worker", department: "" }]);
	fireMembers(team, paths, ["a"]);
	const second = hireMembers(team, paths, [{ name: "a", codename: "甲", role: "worker", department: "" }])[0];
	saveTeam(paths, team);
	const memberFile = loadTeam(paths).members.a.sessionFile;
	assert(second.generation === 2, `重招代次应为 2，实际 ${second.generation}`);
	assert(memberFile.endsWith(join("a", "2.jsonl")), `a 的第 2 代应进分目录布局，实际 ${memberFile}`);
	// 1) 前台不下发 stewardRoot 时，回退必须按布局形状推导到真实的 .pi/steward。
	const derived = resolveStewardRoot({ sessionFile: memberFile, cwd: dir });
	assert(derived === paths.root, `分目录布局回退推导应为 ${paths.root}，实际 ${derived}`);
	assert(join(derived, "assigned-tasks.json") === paths.assignedTasks, `推导出的账本路径应指向真实账本，实际 ${join(derived, "assigned-tasks.json")}`);
	// 2) 扁平布局（第 1 代 / 第 2 代沿用旧命名）仍推导到同一目录，不回归。
	assert(resolveStewardRoot({ sessionFile: join(paths.sessions, "a.jsonl"), cwd: dir }) === paths.root, "扁平第 1 代回退推导错");
	assert(resolveStewardRoot({ sessionFile: join(paths.sessions, "a.2.jsonl"), cwd: dir }) === paths.root, "扁平第 2 代回退推导错");
	// 3) 显式下发的 stewardRoot 优先，且真的随 spawn 帧发给成员侧。
	assert(resolveStewardRoot({ stewardRoot: paths.root, sessionFile: memberFile, cwd: dir }) === paths.root, "显式 stewardRoot 应优先");
	const pool = new RackPool({ cwd: dir, rackSize: 1, sessionsDir: paths.sessions, stewardRoot: paths.root });
	try {
		pool.bindRole("a", "worker", "你是工人", { codename: "甲", up: "boss", generation: 2 });
		pool.bindSession("a", memberFile);
		const rack = pool.rackFor("a");
		const frames = [];
		rack.send = (cmd) => {
			frames.push(cmd);
			return Promise.resolve({ ok: true });
		};
		// 伪造「已 spawn」以防真实拉起子进程，只为看帧内容。
		rack.spawned.add("a");
		rack.rememberSession("a", memberFile);
		await rack.setDir("a", undefined);
		const frame = frames.at(-1);
		assert(frame?.type === "cwd" && frame.name === "a", `应发出成员 a 的帧：${JSON.stringify(frames)}`);
		assert(frame.sessionFile === memberFile, `帧里要带分目录 sessionFile，实际 ${frame.sessionFile}`);
		assert(frame.stewardRoot === paths.root, `帧里必须下发 stewardRoot=${paths.root}，实际 ${frame.stewardRoot}`);
		assert(existsSync(paths.root), "账本目录应真实存在");
	// 4) 真实账本就在推导出的目录里：写一条记录后，两条路径必须命中同一个文件。
	writeFileSync(paths.assignedTasks, `${JSON.stringify({ version: 1, tasks: [{ taskId: "t-probe", target: "a", state: "active", text: "分目录账本探针" }] })}\n`);
	assert(existsSync(join(derived, "assigned-tasks.json")), `推导出的账本必须存在，实际 ${join(derived, "assigned-tasks.json")}`);
	assert(join(derived, "assigned-tasks.json") === paths.assignedTasks, "推导出的账本路径必须与真实账本一致");
	} finally {
		pool.shutdown();
	}
});

// ---- 召回后的会话路径归属（工单 t-20261201173852-7db024992f94） ----
// `restoreMember()` 原样继承召回条目里 fire 那一刻的 sessionFile（旧扁平布局），而重启走
// `loadTeam()` → `normalizeSessionFiles()` 按现在的花名册重算归属。召回当轮必须先按同一判定
// 重算一次，否则恢复当轮写的历史落在旧扁平文件、重启后却指向分目录（两轮读写断开）。
// 这里只验证「当轮绑定 == 重启后绑定」，不搬旧文件、不按内容猜归属。
const recallMember = (name, codename, generation, sessionFile, department = "") => ({
	name,
	codename,
	role: "worker",
	department,
	persona: "",
	createdAt: "2026-12-01T00:00:00.000Z",
	generation,
	sessionFile,
});
const seedRecallTeam = async (paths, dir, recalls, members = {}, departments = []) => {
	const { writeFileSync } = await import("node:fs");
	writeFileSync(paths.team, JSON.stringify({ version: 1, root: dir, revision: 1, members, departments, recalls }, null, 2));
};

await check("会话文件：旧扁平归属冲突时，召回当轮绑定与重启后一致且不落在冲突文件上", async () => {
	const { existsSync, readFileSync, writeFileSync } = await import("node:fs");
	const { join } = await import("node:path");
	const { StewardRuntime } = runtimeModule;
	const { dir, paths } = freshProject("session-recall");
	const clash = join(paths.sessions, "a.2.jsonl");
	const sentinel = '{"type":"session","note":"ONLY-A-GEN2-HISTORY"}\n';
	writeFileSync(clash, sentinel);
	const now = Date.now();
	// 历史数据：暂离记录里 a 的第 2 代登记着旧扁平 sessions/a.2.jsonl，同时花名册上已有成员
	// a.2（它的自然第 1 代路径正是同一条）→ 归属已不可证明，召回当轮必须让位到分目录布局。
	await seedRecallTeam(paths, dir, [
		{ name: "a", member: recallMember("a", "甲", 2, clash), firedAt: now, deadline: now + 30 * 60 * 1000, reason: "fire" },
	], { "a.2": recallMember("a.2", "点甲", 1, clash) });
	const runtime = new StewardRuntime({ cwd: dir, confirm: async () => true, deliverToBoss: () => {}, onChange: () => {} });
	try {
		const recalled = await runtime.recall("a");
		assert(recalled.ok, `召回应成功：${recalled.message}`);
		const bind = runtime.pool.sessionOf("a");
		const restart = loadTeam(paths).members.a?.sessionFile;
		assert(bind === restart, `召回当轮绑定必须与重启后一致：${bind} vs ${restart}`);
		assert(bind !== clash, `归属不可证明就不能绑到冲突文件，实际 ${bind}`);
		assert(bind.endsWith(join("a", "2.jsonl")), `a 的第 2 代应进分目录布局，实际 ${bind}`);
		assert(loadTeam(paths).members["a.2"].sessionFile === join(paths.sessions, "a.2", "1.jsonl"), `a.2 应独占分目录路径，实际 ${loadTeam(paths).members["a.2"].sessionFile}`);
		assert(readFileSync(clash, "utf8") === sentinel, "召回不得改写旧扁平文件");
		assert(existsSync(clash), "旧文件必须原处保留，不迁移不删除");
	} finally {
		runtime.stop();
	}
});

await check("会话文件：无冲突时召回后仍用旧扁平路径，并读得到召回前写的历史", async () => {
	const { existsSync, readFileSync, writeFileSync } = await import("node:fs");
	const { join } = await import("node:path");
	const { StewardRuntime } = runtimeModule;
	const { dir, paths } = freshProject("session-recall-keep");
	const legacy = join(paths.sessions, "a.jsonl");
	const sentinel = '{"type":"session","note":"BEFORE-FIRE"}\n';
	writeFileSync(legacy, sentinel);
	await seedRecallTeam(paths, dir, undefined, { a: recallMember("a", "甲", 1, legacy) });
	const runtime = new StewardRuntime({ cwd: dir, confirm: async () => true, deliverToBoss: () => {}, onChange: () => {} });
	try {
		runtime.start();
		const fired = await runtime.fire(["a"]);
		assert(fired.ok, `fire 应成功：${fired.message}`);
		const recalled = await runtime.recall("a");
		assert(recalled.ok, `召回应成功：${recalled.message}`);
		const bind = runtime.pool.sessionOf("a");
		assert(bind === legacy, `无冲突时召回后仍用旧扁平路径，实际 ${bind}`);
		assert(bind === loadTeam(paths).members.a.sessionFile, `落盘路径应与绑定一致，实际 ${loadTeam(paths).members.a.sessionFile}`);
		assert(readFileSync(legacy, "utf8") === sentinel, "旧会话文件必须逐字节原样保留");
		assert(!existsSync(join(paths.sessions, "a", "1.jsonl")), "归属可证明时不该另建分目录文件");
	} finally {
		runtime.stop();
	}
});

await check("会话文件：召回不搬迁、不按文件内容猜归属（冲突文件原处保留）", async () => {
	const { existsSync, readFileSync, writeFileSync } = await import("node:fs");
	const { join } = await import("node:path");
	const { StewardRuntime } = runtimeModule;
	const { dir, paths } = freshProject("session-recall-nomove");
	const clash = join(paths.sessions, "a.2.jsonl");
	const sentinel = '{"type":"session","note":"A2-OWN-BYTES"}\n';
	writeFileSync(clash, sentinel);
	const now = Date.now();
	await seedRecallTeam(paths, dir, [
		{ name: "a", member: recallMember("a", "甲", 2, clash), firedAt: now, deadline: now + 30 * 60 * 1000, reason: "fire" },
	], { "a.2": recallMember("a.2", "点甲", 1, clash) });
	const runtime = new StewardRuntime({ cwd: dir, confirm: async () => true, deliverToBoss: () => {}, onChange: () => {} });
	try {
		const recalled = await runtime.recall("a");
		assert(recalled.ok, `召回应成功：${recalled.message}`);
		assert(existsSync(clash) && readFileSync(clash, "utf8") === sentinel, "旧扁平文件必须原处保留、内容不被改写");
		const bind = runtime.pool.sessionOf("a");
		assert(bind !== clash, `冲突文件不能被任一成员占用，实际 ${bind}`);
		assert(!existsSync(bind) || readFileSync(bind, "utf8") === "", `新分目录文件不该带着别人的历史，实际 ${bind}`);
	} finally {
		runtime.stop();
	}
});

await check("会话文件：部门召回整批恢复后每个成员的绑定与重启后一致", async () => {
	const { writeFileSync } = await import("node:fs");
	const { join } = await import("node:path");
	const { StewardRuntime } = runtimeModule;
	const { dir, paths } = freshProject("session-recall-dept");
	const clash = join(paths.sessions, "b.2.jsonl");
	writeFileSync(clash, '{"type":"session","note":"ONLY-B-GEN2-HISTORY"}\n');
	const now = Date.now();
	await seedRecallTeam(paths, dir, [
		{ name: "b", member: recallMember("b", "乙", 2, clash, "ops"), firedAt: now, deadline: now + 30 * 60 * 1000, reason: "suspend" },
		{ name: "b.2", member: recallMember("b.2", "点乙", 1, clash, "ops"), firedAt: now, deadline: now + 30 * 60 * 1000, reason: "suspend" },
	], {}, [{ name: "ops", manager: "", members: [] }]);
	const runtime = new StewardRuntime({ cwd: dir, confirm: async () => true, deliverToBoss: () => {}, onChange: () => {} });
	try {
		const recalled = await runtime.recall("ops", { department: true });
		assert(recalled.ok, `部门召回应成功：${recalled.message}`);
		const disk = loadTeam(paths);
		for (const name of ["b", "b.2"]) {
			const bind = runtime.pool.sessionOf(name);
			assert(bind === disk.members[name].sessionFile, `${name} 的当轮绑定必须与重启后一致：${bind} vs ${disk.members[name].sessionFile}`);
			assert(bind !== clash, `${name} 不能绑到冲突文件，实际 ${bind}`);
		}
		assert(runtime.pool.sessionOf("b") !== runtime.pool.sessionOf("b.2"), "同批两个成员不能共用一个 session 文件");
	} finally {
		runtime.stop();
	}
});

await check("会话文件：分目录路径 sessions/a/2.jsonl 不误判为占用数字成员 2 的扁平路径，且成员名 sessions 回退推导正确", async () => {
	const { writeFileSync } = await import("node:fs");
	const { join } = await import("node:path");
	const { resolveStewardRoot } = await load("rack/rack-protocol.js");
	const { dir, paths } = freshProject("session-numeric-name");
	const numFlat = join(paths.sessions, "2.jsonl");
	const aCanonical = join(paths.sessions, "a", "2.jsonl");
	writeFileSync(numFlat, '{"type":"session","note":"MEMBER-2-HISTORY"}\n');
	await seedRecallTeam(paths, dir, [], {
		2: recallMember("2", "二号", 1, numFlat),
		a: recallMember("a", "甲", 2, aCanonical),
		"a.2": recallMember("a.2", "点甲", 1, join(paths.sessions, "a.2", "1.jsonl")),
	});
	const loaded = loadTeam(paths);
	assert(loaded.members["2"].sessionFile === numFlat, `成员 2 不应被 sessions/a/2.jsonl 误伤，实际 ${loaded.members["2"].sessionFile}`);
	assert(loaded.members.a.sessionFile === aCanonical, `成员 a 保持分目录路径，实际 ${loaded.members.a.sessionFile}`);
	assert(
		resolveStewardRoot({ sessionFile: join(paths.sessions, "sessions", "1.jsonl"), cwd: dir }) === paths.root,
		"成员名恰好为 sessions 时分目录回退仍应指回 stewardRoot",
	);
});



// ---- 全局配置损坏时的宿主降级（工单 t-20261202141107-bdd4d0015922） ----
// 全局配置是用户级文件，坏了不该让整个扩展起不来；项目配置坏了必须照旧抛。
const withPatchedReads = async (hook, body) => {
	const fsDefault = (await import("node:fs")).default;
	const { syncBuiltinESMExports } = await import("node:module");
	const original = fsDefault.readFileSync;
	fsDefault.readFileSync = (...args) => {
		const verdict = hook(...args);
		return verdict === undefined ? original(...args) : verdict;
	};
	syncBuiltinESMExports();
	try {
		return await body();
	} finally {
		fsDefault.readFileSync = original;
		syncBuiltinESMExports();
	}
};

await check("配置降级：全局配置坏了仍能启动、只报一次，按项目配置取值", async () => {
	const fsDefault = (await import("node:fs")).default;
	const { join, resolve } = await import("node:path");
	const { loadConfigForHost } = await load("project/config.js");
	const { saveApproval } = await load("team/approval.js");
	const { dir, paths, team } = freshProject("global-fallback");

	const badGlobal = join(dir, "global-bad-json.json");
	fsDefault.writeFileSync(badGlobal, '{ "rackSize": 4, }');
	const badIo = join(dir, "global-bad-io");
	fsDefault.mkdirSync(badIo);
	const badShape = join(dir, "global-bad-shape.json");
	fsDefault.writeFileSync(badShape, "[]");
	fsDefault.writeFileSync(paths.config, JSON.stringify({ rackSize: 3, bossDelivery: "steer" }));

	// 1. kind 分类：语法错 → json、读不了 → io、不是对象 → shape，path 都指回坏文件。
	const statBefore = fsDefault.statSync(badGlobal);
	const bytesBefore = fsDefault.readFileSync(badGlobal, "utf8");
	let globalReads = 0;
	const fallback = await withPatchedReads(
		(path) => {
			if (resolve(path) === resolve(badGlobal)) globalReads += 1;
			return undefined;
		},
		() => loadConfigForHost(paths, badGlobal),
	);
	assert(fallback.config.rackSize === 3, `降级后应取项目值：${fallback.config.rackSize}`);
	assert(fallback.globalError?.kind === "json", `kind 应为 json：${JSON.stringify(fallback.globalError)}`);
	assert(resolve(fallback.globalError.path) === resolve(badGlobal), `notice.path 应是坏路径：${fallback.globalError.path}`);
	assert(/invalid JSON in config/.test(fallback.globalError.message), `notice.message 应保留原文（路径已单独给出，去重）：${fallback.globalError.message}`);
	assert(!fallback.globalError.message.includes(badGlobal), `message 不该再拼一遍路径：${fallback.globalError.message}`);
	// 降级时第二次读必须走 `""`（显式无全局），不许再读一遍坏文件。
	assert(globalReads === 1, `同一启动只许读一次全局配置：globalReads=${globalReads}`);
	assert(
		fsDefault.statSync(badGlobal).size === statBefore.size &&
			fsDefault.statSync(badGlobal).mtimeMs === statBefore.mtimeMs &&
			fsDefault.readFileSync(badGlobal, "utf8") === bytesBefore,
		"降级不得改写坏掉的全局配置文件",
	);
	for (const [globalPath, kind] of [
		[badIo, "io"],
		[badShape, "shape"],
	]) {
		const result = loadConfigForHost(paths, globalPath);
		assert(result.globalError?.kind === kind, `${globalPath} 的 kind 应为 ${kind}：${JSON.stringify(result.globalError)}`);
		assert(result.config.rackSize === 3, `降级后仍应取项目值：${result.config.rackSize}`);
	}

	// 2. 有旧的首批申请、但花名册已经有成员时，启动需要重新判定该申请。
	hireMembers(team, paths, [{ name: "existing", role: "worker", department: "" }]);
	saveTeam(paths, team);
	saveApproval(paths, {
		version: 1,
		id: "stale-first-batch",
		kind: "hire",
		status: "pending",
		requestedAt: Date.now(),
		reason: "first batch",
		first: true,
		members: [{ name: "proposed", role: "worker", department: "" }],
	});
	globalReads = 0;
	const runtime = await withPatchedReads(
		(path) => {
			if (resolve(path) === resolve(badGlobal)) globalReads += 1;
			return undefined;
		},
		async () => {
			const previous = process.env.PI_STEWARD_GLOBAL_CONFIG;
			process.env.PI_STEWARD_GLOBAL_CONFIG = badGlobal;
			try {
				return new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
			} finally {
				if (previous === undefined) delete process.env.PI_STEWARD_GLOBAL_CONFIG;
				else process.env.PI_STEWARD_GLOBAL_CONFIG = previous;
			}
		},
	);
	assert(runtime.config.rackSize === 3, `runtime 应能起来并取项目值：${runtime.config.rackSize}`);
	assert(runtime.configNotice?.kind === "json" && resolve(runtime.configNotice.path) === resolve(badGlobal), `runtime 应留下 notice：${JSON.stringify(runtime.configNotice)}`);
	assert(runtime.approval?.status === "pending" && runtime.approval.first === false, "启动应按当前名册重判待批申请为扩编");
	runtime.stop();
	assert(globalReads === 1, `runtime 构造也只许读一次全局配置（默认参数不许重读）：globalReads=${globalReads}`);

	// 3. 坏全局 + 无项目：降级后走默认值，扩展照样能被构造出来。
	const bare = freshProject("global-fallback-bare");
	// freshProject 只建目录，这里再删掉项目配置，模拟「用户没写过项目配置」。
	fsDefault.rmSync(bare.paths.config, { force: true });
	globalReads = 0;
	const bareRuntime = await withPatchedReads(
		(path) => {
			if (resolve(path) === resolve(badGlobal)) globalReads += 1;
			return undefined;
		},
		async () => {
			const previous = process.env.PI_STEWARD_GLOBAL_CONFIG;
			process.env.PI_STEWARD_GLOBAL_CONFIG = badGlobal;
			try {
				return new StewardRuntime({ cwd: bare.dir, deliverToBoss: () => {} });
			} finally {
				if (previous === undefined) delete process.env.PI_STEWARD_GLOBAL_CONFIG;
				else process.env.PI_STEWARD_GLOBAL_CONFIG = previous;
			}
		},
	);
	assert(bareRuntime.config.rackSize === DEFAULT_CONFIG.rackSize, `无项目配置时应回落到默认：${bareRuntime.config.rackSize}`);
	assert(bareRuntime.configNotice !== undefined, "无项目配置时仍要给出全局配置的 notice");
	bareRuntime.stop();
});

await check("配置降级：项目级错误必须原样抛出、不得降级吞掉", async () => {
	const fsDefault = (await import("node:fs")).default;
	const { join, resolve } = await import("node:path");
	const { loadConfigForHost, ConfigError } = await load("project/config.js");
	const { dir, paths } = freshProject("global-fallback-project");

	const goodGlobal = join(dir, "global-good.json");
	fsDefault.writeFileSync(goodGlobal, JSON.stringify({ rackSize: 5 }));
	const thrownOf = (fn) => {
		try {
			fn();
			return undefined;
		} catch (error) {
			return error;
		}
	};

	// 1. 全局好 + 项目坏：抛，且 path 指向项目配置（不许被全局的错遮蔽，也不许降级）。
	fsDefault.writeFileSync(paths.config, "{ bad project json }");
	const projectThrown = thrownOf(() => loadConfigForHost(paths, goodGlobal));
	assert(
		projectThrown instanceof ConfigError && resolve(projectThrown.path) === resolve(paths.config),
		`项目坏必须原样抛且 path 指向项目：${projectThrown?.path}`,
	);

	// 2. 两者都坏：降级后重读项目仍然崩，所以报的必须是项目的错。
	const badGlobal = join(dir, "global-bad-json.json");
	fsDefault.writeFileSync(badGlobal, '{ "rackSize": 4, }');
	const bothThrown = thrownOf(() => loadConfigForHost(paths, badGlobal));
	assert(bothThrown instanceof ConfigError && resolve(bothThrown.path) === resolve(paths.config), `两者都坏时必须报项目的错：${bothThrown?.path}`);

	// 3. 项目文件瞬时读失败（一次性 EACCES）：同样是项目级问题，必须原样抛，不许当成全局问题降级。
	fsDefault.writeFileSync(paths.config, JSON.stringify({ rackSize: 5 }));
	let projectReads = 0;
	const transient = await withPatchedReads(
		(path) => {
			if (resolve(path) !== resolve(paths.config)) return undefined;
			projectReads += 1;
			if (projectReads > 1) return undefined;
			const error = new Error(`EACCES: permission denied, open '${path}'`);
			Object.assign(error, { code: "EACCES" });
			throw error;
		},
		() => thrownOf(() => loadConfigForHost(paths, goodGlobal)),
	);
	assert(
		transient instanceof ConfigError && resolve(transient.path) === resolve(paths.config),
		`项目瞬时读失败必须原样抛、不得降级吞掉：${transient?.name}:${transient?.message}`,
	);
	assert(projectReads === 1, `不得因降级而重读项目文件：projectReads=${projectReads}`);
});

const { rmSync } = await import("node:fs");

// hire 的「新部长就地补任空缺部门」：applyHire 会改现有成员的 up，publishHireResult 必须一并刷新。
const hireBindingProbe = (rt, sink) => {
	const originalBindRole = rt.pool.bindRole.bind(rt.pool);
	rt.pool.bindRole = (name, role, prompt, identity) => {
		sink.push({ name, up: identity?.up, parentDepartment: identity?.parentDepartment });
		originalBindRole(name, role, prompt, identity);
	};
	rt.pool.rebindRole = async () => {};
	rt.pool.say = async () => {};
	rt.pool.setContext = async () => {};
};

const vacantHireFixture = async (tag) => {
	const { dir, paths, team } = freshProject(tag);
	hireMembers(team, paths, [
		{ name: "w1", codename: "留守一", role: "worker", department: "d" },
		{ name: "w2", codename: "空缺处成员", role: "worker", department: "c" },
	]);
	team.departments = [
		{ name: "d", manager: "", members: ["w1"] },
		{ name: "c", parent: "d", manager: "", members: ["w2"] },
	];
	saveTeam(paths, team);
	return { dir, paths };
};

await check("hire：免审入册的新部长补任空缺部门后，留守成员与空缺子部门成员绑定跟随", async () => {
	const { StewardRuntime } = runtimeModule;
	const { dir } = await vacantHireFixture("hire-bind-auto");
	const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	const bound = [];
	hireBindingProbe(rt, bound);
	const latest = (name) => bound.filter((entry) => entry.name === name).at(-1);
	try {
		const result = await rt.hire([{ name: "m1", codename: "新部长", role: "manager", department: "d" }]);
		assert(result.ok && result.status === "admitted", `免审应直接入册：${result.message}`);
		assert(latest("w1")?.up === "m1", `新部长补任后 w1 的上级绑定应为 m1，实际 ${JSON.stringify(latest("w1"))}`);
		assert(latest("w2")?.up === "m1", `新部长补任后空缺子部门 w2 的上级绑定应为 m1，实际 ${JSON.stringify(latest("w2"))}`);
	} finally {
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("hire：审批入册的新部长补任空缺部门后，同样刷新留守成员与空缺子部门成员", async () => {
	const { StewardRuntime } = runtimeModule;
	const { dir, paths } = await vacantHireFixture("hire-bind-approval");
	const { writeFileSync } = await import("node:fs");
	const { join } = await import("node:path");
	// 10 人及以上才受增幅阈值管辖；补 8 名直属工人把门槛做进审批档，再由 growthApprovalThreshold=0 强制审批。
	const disk = loadTeam(paths);
	hireMembers(disk, paths, Array.from({ length: 8 }, (_, i) => ({ name: `f${i}`, codename: `填充${i}`, role: "worker", department: "" })));
	saveTeam(paths, disk);
	writeFileSync(join(dir, ".pi/steward/config.json"), JSON.stringify({ growthApprovalThreshold: 0 }));
	const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	const bound = [];
	hireBindingProbe(rt, bound);
	const latest = (name) => bound.filter((entry) => entry.name === name).at(-1);
	try {
		const result = await rt.hire([{ name: "m1", codename: "新部长", role: "manager", department: "d" }]);
		assert(!result.ok && result.status === "pending", `审批档应进入待批：${result.message}`);
		const approved = await rt.approveHire(result.requestId);
		assert(approved.ok && approved.status === "admitted", `批准后应入册：${approved.message}`);
		assert(latest("w1")?.up === "m1", `审批入册后 w1 的上级绑定应为 m1，实际 ${JSON.stringify(latest("w1"))}`);
		assert(latest("w2")?.up === "m1", `审批入册后空缺子部门 w2 的上级绑定应为 m1，实际 ${JSON.stringify(latest("w2"))}`);
	} finally {
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("clone-seed：严格剔除用户消息、思考、注入块与特殊/bili 工具，保留去重只读结果、失效脏读与近期结论，超 50k 生成待压缩标记", async () => {
	const {
		buildCompactedCloneSeed,
		CLONE_PENDING_COMPACT_TYPE,
		CLONE_SEED_TYPE,
		extractCloneKnowledge,
		finalizeCloneSeedSessionFile,
		parseSessionJsonlEntries,
		readPendingCloneCompaction,
		writeCloneSeedSessionFile,
	} = await load("workflow/clone-seed.js");
	const { join } = await import("node:path");
	const { dir } = freshProject("clone-seed-extract");

	const rawEntries = [
		{ type: "session", version: 3, id: "sess-boss", timestamp: "2026-12-07T00:00:00Z", cwd: dir },
		// 死分支（/tree 切走前的废弃读取，不应被继承）
		{
			type: "message",
			id: "dead-1",
			parentId: null,
			message: {
				role: "assistant",
				content: [{ type: "toolCall", id: "c-dead", name: "read", arguments: { path: "src/dead-branch.ts" } }],
			},
		},
		{
			type: "message",
			id: "dead-2",
			parentId: "dead-1",
			message: { role: "toolResult", toolCallId: "c-dead", content: [{ type: "text", text: "DEAD_BRANCH_CONTENT" }], isError: false },
		},
		// 活跃分支开始：包含用户消息、各类注入块、特殊工具、bili 工具、thinking、重复读与脏读
		{
			type: "message",
			id: "e1",
			parentId: null,
			message: { role: "user", content: "SECRET_USER_PROMPT 请帮我重构成模块 B" },
		},
		{
			type: "custom_message",
			id: "e2",
			parentId: "e1",
			customType: "steward-context",
			content: "[STEWARD ACTIVE]\n[TEAM]\nSECRET_INJECTED_TEAM\n[/STEWARD ACTIVE]",
			display: false,
		},
		{
			type: "custom_message",
			id: "e3",
			parentId: "e2",
			customType: "steward-staffing",
			content: "SECRET_STAFFING_GUIDE",
			display: false,
		},
		{
			type: "custom",
			id: "e4",
			parentId: "e3",
			customType: "steward-plan",
			data: { task: "SECRET_BOSS_PLAN" },
		},
		{
			type: "message",
			id: "e5",
			parentId: "e4",
			message: {
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "SECRET_THINKING_MONOLOGUE" },
					{ type: "toolCall", id: "c-hire", name: "hire", arguments: { members: [{ name: "x" }] } },
					{ type: "toolCall", id: "c-bili", name: "compress", arguments: { range: "1-10" } },
					{ type: "toolCall", id: "c-bash", name: "bash", arguments: { command: "echo SECRET_BASH" } },
					{ type: "toolCall", id: "c-read-old", name: "read", arguments: { path: "src/core.ts", offset: 1, limit: 20 } },
					{ type: "toolCall", id: "c-read-dirty", name: "read", arguments: { path: "src/mutated.ts" } },
				],
			},
		},
		{
			type: "message",
			id: "e6",
			parentId: "e5",
			message: { role: "toolResult", toolCallId: "c-hire", content: [{ type: "text", text: "SECRET_HIRE_RESULT" }], isError: false },
		},
		{
			type: "message",
			id: "e7",
			parentId: "e6",
			message: { role: "toolResult", toolCallId: "c-bili", content: [{ type: "text", text: "📦 [ACP] block #99 SECRET_BILI" }], isError: false },
		},
		{
			type: "message",
			id: "e8",
			parentId: "e7",
			message: { role: "toolResult", toolCallId: "c-bash", content: [{ type: "text", text: "SECRET_BASH_OUTPUT" }], isError: false },
		},
		{
			type: "message",
			id: "e9",
			parentId: "e8",
			message: { role: "toolResult", toolCallId: "c-read-old", content: [{ type: "text", text: "OLD_PARTIAL_CORE" }], isError: false },
		},
		{
			type: "message",
			id: "e10",
			parentId: "e9",
			message: { role: "toolResult", toolCallId: "c-read-dirty", content: [{ type: "text", text: "STALE_MUTATED_CONTENT" }], isError: false },
		},
		// 后续：修改 src/mutated.ts（应作废旧读）、整文件重读 src/core.ts（应覆盖旧分段读）、grep 成功、输出带注入残留的近期结论
		{
			type: "message",
			id: "e11",
			parentId: "e10",
			message: {
				role: "assistant",
				content: [
					{ type: "toolCall", id: "c-edit", name: "edit", arguments: { path: "src/mutated.ts", oldText: "a", newText: "b" } },
					{ type: "toolCall", id: "c-read-full", name: "read", arguments: { path: "src/core.ts" } },
					{ type: "toolCall", id: "c-grep", name: "grep", arguments: { pattern: "SteerBatcher", path: "src" } },
				],
			},
		},
		{
			type: "message",
			id: "e12",
			parentId: "e11",
			message: { role: "toolResult", toolCallId: "c-edit", content: [{ type: "text", text: "edited ok" }], isError: false },
		},
		{
			type: "message",
			id: "e13",
			parentId: "e12",
			message: { role: "toolResult", toolCallId: "c-read-full", content: [{ type: "text", text: "FULL_LATEST_CORE_CODE" }], isError: false },
		},
		{
			type: "message",
			id: "e14",
			parentId: "e13",
			message: { role: "toolResult", toolCallId: "c-grep", content: [{ type: "text", text: "src/workflow/followup-batch.ts:98" }], isError: false },
		},
		{
			type: "message",
			id: "e15",
			parentId: "e14",
			message: {
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "MORE_SECRET_THINKING" },
					{
						type: "text",
						text: "[STEWARD ACTIVE]\nSHOULD_BE_SCRUBBED\n[/STEWARD ACTIVE]\n<system-reminder>DROP_ME</system-reminder>\n📦 [ACP] folded #3\n核心结论：SteerBatcher 与 pendingSteers 负责在 turn_end 边界合并注入。",
					},
				],
			},
		},
	];

	const meta = {
		sourceName: "boss",
		sourceCodename: "boss",
		sourceRole: "boss",
		targetName: "rev1",
		targetCodename: "阿审",
		targetRole: "reviewer",
	};
	const knowledge = extractCloneKnowledge(rawEntries, meta);
	assert(!knowledge.empty && !knowledge.needsCompaction, `正常体量应直接内联继承：${JSON.stringify(knowledge)}`);
	assert(knowledge.readCount === 2, `去重并作废脏读后应剩 2 条只读结果（full core + grep），实际 ${knowledge.readCount}`);
	assert(knowledge.conclusionCount === 1, `应保留 1 条近期结论，实际 ${knowledge.conclusionCount}`);
	assert(knowledge.mutatedPaths.includes("src/mutated.ts"), `应标记已修改路径：${JSON.stringify(knowledge.mutatedPaths)}`);

	for (const forbidden of [
		"DEAD_BRANCH_CONTENT",
		"SECRET_USER_PROMPT",
		"SECRET_INJECTED_TEAM",
		"SECRET_STAFFING_GUIDE",
		"SECRET_BOSS_PLAN",
		"SECRET_THINKING_MONOLOGUE",
		"MORE_SECRET_THINKING",
		"SECRET_HIRE_RESULT",
		"SECRET_BILI",
		"SECRET_BASH_OUTPUT",
		"OLD_PARTIAL_CORE",
		"STALE_MUTATED_CONTENT",
		"SHOULD_BE_SCRUBBED",
		"DROP_ME",
		"folded #3",
	]) {
		assert(!knowledge.seedText.includes(forbidden), `种子正文中绝不能泄漏「${forbidden}」：${knowledge.seedText}`);
	}
	assert(
		knowledge.seedText.includes("FULL_LATEST_CORE_CODE") &&
		knowledge.seedText.includes("src/workflow/followup-batch.ts:98") &&
		knowledge.seedText.includes("核心结论：SteerBatcher 与 pendingSteers 负责在 turn_end 边界合并注入") &&
		knowledge.seedText.includes("【独立审查要求】"),
		`种子正文缺少预期保留内容或 reviewer 独立审查声明：${knowledge.seedText}`,
	);

	// 验证超过 inlineTokenLimit 时触发待压缩标记与最终定稿重写。
	const bigEntries = [
		{
			type: "message",
			id: "b1",
			parentId: null,
			message: {
				role: "assistant",
				content: [
					{ type: "toolCall", id: "r1", name: "read", arguments: { path: "src/older.ts" } },
					{ type: "toolCall", id: "r2", name: "read", arguments: { path: "src/newer.ts" } },
				],
			},
		},
		{
			type: "message",
			id: "b2",
			parentId: "b1",
			message: { role: "toolResult", toolCallId: "r1", content: [{ type: "text", text: "O".repeat(20_000) }], isError: false },
		},
		{
			type: "message",
			id: "b3",
			parentId: "b2",
			message: { role: "toolResult", toolCallId: "r2", content: [{ type: "text", text: "N".repeat(20_000) }], isError: false },
		},
	];
	const big = extractCloneKnowledge(bigEntries, { ...meta, targetRole: "worker", cloneFocus: "聚焦 newer.ts" }, {
		inlineTokenLimit: 4_000,
		summaryInputTokenCap: 7_000,
	});
	assert(big.needsCompaction === true && Boolean(big.compactionInputText), "超上限时应标记 needsCompaction 并提供压缩输入");
	assert(big.overflowPaths.includes("read src/older.ts"), `50k 兜底种子应优先保留 newer 并折叠 older：${JSON.stringify(big.overflowPaths)}`);
	assert(big.compactionOverflowPaths.includes("read src/older.ts"), `超 120k 入参封顶时也应折叠更早路径：${JSON.stringify(big.compactionOverflowPaths)}`);

	const targetFile = join(dir, "clone-big.jsonl");
	writeCloneSeedSessionFile(targetFile, dir, undefined, big, { ...meta, targetRole: "worker", cloneFocus: "聚焦 newer.ts" });
	const pending = readPendingCloneCompaction(targetFile);
	assert(pending && pending.meta.cloneFocus === "聚焦 newer.ts", `写入后应能读出待压缩标记：${JSON.stringify(pending)}`);

	const compactedSeed = buildCompactedCloneSeed("压缩后摘要：聚焦 newer.ts 的核心接口。", pending.meta, pending.overflowPaths);
	finalizeCloneSeedSessionFile(targetFile, dir, compactedSeed, pending.meta, { compacted: true, estimatedTokens: pending.estimatedTokens });
	assert(readPendingCloneCompaction(targetFile) === undefined, "压缩定稿后待压缩标记必须清除");
	const finalEntries = parseSessionJsonlEntries(targetFile);
	assert(
		finalEntries.length === 2 &&
		finalEntries[0].type === "session" &&
		finalEntries[1].type === "custom_message" &&
		finalEntries[1].customType === CLONE_SEED_TYPE &&
		finalEntries[1].details?.compacted === true &&
		finalEntries[1].content.includes("压缩后摘要：聚焦 newer.ts 的核心接口") &&
		!finalEntries.some((e) => e.type === "custom" && e.customType === CLONE_PENDING_COMPACT_TYPE) &&
		!finalEntries.some((e) => e.type === "message" && e.message?.role === "assistant"),
		`定稿 JSONL 必须为干净 2 行且零 assistant usage：${JSON.stringify(finalEntries)}`,
	);
	rmSync(dir, { recursive: true, force: true });
});

await check("hire(cloneFrom)：支持 boss/成员/链式克隆、部长权限边界、审批落盘与源离岗降级", async () => {
	const { writeFileSync } = await import("node:fs");
	const { join } = await import("node:path");
	const { StewardRuntime } = runtimeModule;
	const { CLONE_SEED_TYPE, parseSessionJsonlEntries } = await load("workflow/clone-seed.js");
	const { loadApproval } = await load("team/approval.js");
	const { hireApprovalDialog } = await load("tui/dialog.js");
	const { dir, paths } = freshProject("hire-clone-e2e");

	const bossEntries = [
		{ type: "message", id: "u1", parentId: null, message: { role: "user", content: "BOSS_PRIVATE_USER_CHAT" } },
		{
			type: "message",
			id: "a1",
			parentId: "u1",
			message: {
				role: "assistant",
				content: [
					{ type: "toolCall", id: "t-read", name: "read", arguments: { path: "src/app.ts" } },
					{ type: "toolCall", id: "t-hire", name: "hire", arguments: { members: [{ name: "x" }] } },
				],
			},
		},
		{
			type: "message",
			id: "r1",
			parentId: "a1",
			message: { role: "toolResult", toolCallId: "t-read", content: [{ type: "text", text: "export const APP = 42;" }], isError: false },
		},
		{
			type: "message",
			id: "r2",
			parentId: "r1",
			message: { role: "toolResult", toolCallId: "t-hire", content: [{ type: "text", text: "BOSS_HIRE_ONLY" }], isError: false },
		},
		{
			type: "message",
			id: "a2",
			parentId: "r2",
			message: { role: "assistant", content: [{ type: "text", text: "调研结论：src/app.ts 是应用主入口，导出 APP 常量。" }] },
		},
	];

	// 先预置 1 名成员，跳过首批审批方便测试免审路径。
	const seedTeam = loadTeam(paths);
	hireMembers(seedTeam, paths, [
		{ name: "m1", codename: "阿管", role: "manager", department: "研发部" },
		{ name: "other", codename: "阿外", role: "worker", department: "质量部" },
	]);
	saveTeam(paths, seedTeam);

	const rt = new StewardRuntime({
		cwd: dir,
		deliverToBoss: () => {},
		onChange: () => {},
		getBossSessionEntries: () => bossEntries,
		getBossSessionFile: () => join(dir, "boss-session.jsonl"),
	});
	rt.pool.rebindRole = async () => {};
	rt.pool.say = async () => true;
	rt.pool.setContext = async () => {};
	try {
		// 1) Boss 从自身克隆为 worker（角色转换 + 剔除用户消息与 hire 工具历史）
		const fromBoss = await rt.hire([
			{ name: "w1", codename: "阿一", role: "worker", department: "研发部", cloneFrom: "boss" },
		]);
		assert(fromBoss.ok && fromBoss.status === "admitted" && fromBoss.message.includes("克隆继承"),
			`boss 克隆为 worker 应成功并写入种子：${fromBoss.message}`);
		const w1Entries = parseSessionJsonlEntries(fromBoss.members[0].sessionFile);
		assert(
			w1Entries.length === 2 &&
			w1Entries[1].customType === CLONE_SEED_TYPE &&
			w1Entries[1].content.includes("export const APP = 42;") &&
			w1Entries[1].content.includes("调研结论：src/app.ts 是应用主入口") &&
			!w1Entries[1].content.includes("BOSS_PRIVATE_USER_CHAT") &&
			!w1Entries[1].content.includes("BOSS_HIRE_ONLY"),
			`w1 克隆种子应干净剔除用户消息与 boss 专属工具：${JSON.stringify(w1Entries)}`,
		);

		// 2) 链式克隆：部长 m1 从本部门成员 w1 克隆 w2（应继承 w1 的种子知识）
		const chain = await rt.hire(
			[{ name: "w2", codename: "阿二", role: "worker", department: "研发部", cloneFrom: "阿一" }],
			{ name: "m1", generation: 1, department: "研发部" },
		);
		assert(chain.ok && chain.status === "admitted", `部长克隆本部门成员应成功：${chain.message}`);
		const w2Entries = parseSessionJsonlEntries(chain.members[0].sessionFile);
		assert(
			w2Entries.length === 2 && w2Entries[1].content.includes("export const APP = 42;"),
			`链式克隆应保留上游只读知识：${JSON.stringify(w2Entries)}`,
		);

		// 3) 部长越权克隆 boss 或兄弟部门成员必须被拒
		const badBoss = await rt.hire(
			[{ name: "w3", codename: "阿三", role: "worker", department: "研发部", cloneFrom: "boss" }],
			{ name: "m1", generation: 1, department: "研发部" },
		);
		assert(!badBoss.ok && badBoss.message.includes("不能克隆 boss"), `部长克隆 boss 必须被拒：${badBoss.message}`);
		const badSibling = await rt.hire(
			[{ name: "w4", codename: "阿四", role: "worker", department: "研发部", cloneFrom: "other" }],
			{ name: "m1", generation: 1, department: "研发部" },
		);
		assert(!badSibling.ok && badSibling.message.includes("不在「研发部」管辖范围内"), `部长跨部门克隆必须被拒：${badSibling.message}`);

		// 4) 克隆空白源成员不报错，按全新会话创建并附提示
		const fromEmpty = await rt.hire([
			{ name: "w5", codename: "阿五", role: "worker", department: "质量部", cloneFrom: "other" },
		]);
		assert(fromEmpty.ok && fromEmpty.message.includes("暂无可继承的只读调研记录"), `空白源应友好提示按新会话创建：${fromEmpty.message}`);

		// 5) 审批流持久化 cloneFrom + 弹窗展示 + 待批期间源离岗优雅降级
		const disk = loadTeam(paths);
		hireMembers(disk, paths, Array.from({ length: 6 }, (_, i) => ({ name: `pad${i}`, codename: `补${i}`, role: "worker", department: "" })));
		saveTeam(paths, disk);
		writeFileSync(join(dir, ".pi/steward/config.json"), JSON.stringify({ growthApprovalThreshold: 0 }));
		rt.config.growthApprovalThreshold = 0;
		const pendingHire = await rt.hire([
			{ name: "w6", codename: "阿六", role: "worker", department: "研发部", cloneFrom: "w1", cloneFocus: "聚焦 APP 入口" },
		]);
		assert(!pendingHire.ok && pendingHire.status === "pending", `超阈值克隆应进入审批：${pendingHire.message}`);
		const savedReq = loadApproval(paths);
		assert(
			savedReq?.members[0]?.cloneFrom === "w1" && savedReq?.members[0]?.cloneFocus === "聚焦 APP 入口",
			`approval.json 必须持久化 cloneFrom/cloneFocus：${JSON.stringify(savedReq)}`,
		);
		let dialogTitle = "";
		await hireApprovalDialog(
			{
				hasUI: true,
				ui: {
					select: async (title) => {
						dialogTitle = title;
						return undefined;
					},
				},
			},
			savedReq,
			new AbortController().signal,
		);
		assert(dialogTitle.includes("克隆自 w1"), `审批弹窗应展示克隆来源：${dialogTitle}`);

		// 模拟待批期间源成员 w1 离岗，审批通过后降级空白会话不阻塞入册。
		await rt.fire(["w1"]);
		const approved = await rt.approveHire(pendingHire.requestId);
		assert(approved.ok && approved.status === "admitted" && approved.message.includes("已离岗，已按全新空白会话创建"),
			`源成员离岗后审批通过应降级为空白会话：${approved.message}`);
	} finally {
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("clone-seed：会话文件 rename 失败只清理本次 tmp，旧文件与原始错误都保留", async () => {
	const { join } = await import("node:path");
	const { mkdirSync, readdirSync, rmSync, statSync } = await import("node:fs");
	const { writeCloneSeedSessionFile } = await load("workflow/clone-seed.js");
	const { dir } = freshProject("clone-seed-atomic-tmp");
	const knowledge = { empty: false, seedText: "克隆种子正文", readCount: 2, conclusionCount: 1, estimatedTokens: 8 };
	const meta = { sourceName: "w1", sourceRole: "worker", targetRole: "worker" };
	try {
		const file = join(dir, "clone-seed.jsonl");
		writeCloneSeedSessionFile(file, dir, undefined, knowledge, meta);
		// 目标换成目录：rename 文件→目录必失败，故障可重复。
		rmSync(file);
		mkdirSync(file, { recursive: true });
		let failed;
		try {
			writeCloneSeedSessionFile(file, dir, undefined, knowledge, meta);
		} catch (error) {
			failed = error;
		}
		assert(failed, "目标被目录占住时写会话文件必须失败（旧码 rename 抛错但留下 tmp）");
		assert(statSync(file).isDirectory(), "写失败不得动旧目标");
		assert(
			!readdirSync(dir).some((name) => name.endsWith(".tmp")),
			`rename 失败不得残留 tmp：${JSON.stringify(readdirSync(dir))}`,
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("cloneInlineTokenLimit：默认 50000、支持 config.json 配置与非法值回退", async () => {
	const { writeFileSync } = await import("node:fs");
	const { join } = await import("node:path");
	const { loadConfig } = await load("project/config.js");
	const { DEFAULT_CONFIG } = await load("team/types.js");
	const { dir, paths } = freshProject("clone-inline-limit-config");
	try {
		assert(DEFAULT_CONFIG.cloneInlineTokenLimit === 50_000, `默认阈值应为 50000，实际 ${DEFAULT_CONFIG.cloneInlineTokenLimit}`);
		assert(loadConfig(paths).cloneInlineTokenLimit === 50_000, "未配置时应沿用默认 50000");

		writeFileSync(paths.config, JSON.stringify({ cloneInlineTokenLimit: 12_000 }));
		assert(loadConfig(paths).cloneInlineTokenLimit === 12_000, `合法配置应生效：${loadConfig(paths).cloneInlineTokenLimit}`);

		writeFileSync(paths.config, JSON.stringify({ cloneInlineTokenLimit: 500 }));
		assert(loadConfig(paths).cloneInlineTokenLimit === 50_000, "低于最小下限 1000 应回退默认 50000");

		writeFileSync(paths.config, JSON.stringify({ cloneInlineTokenLimit: "bad" }));
		assert(loadConfig(paths).cloneInlineTokenLimit === 50_000, "非数字配置应回退默认 50000");
		void join;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("role-switch 蒸馏：新根分支彻底剔除旧对话/工具/思考，同时 100% 保留历史计费且支持超阈值压缩与零知识重置", async () => {
	const { writeFileSync } = await import("node:fs");
	const { join } = await import("node:path");
	const { SessionManager } = await import("@earendil-works/pi-coding-agent");
	const {
		CLONE_SEED_TYPE,
		ROLE_RESET_TYPE,
		buildCompactedCloneSeed,
		distillRoleSwitchSessionFile,
		finalizeCloneSeedSessionFile,
		parseSessionJsonlEntries,
		readPendingCloneCompaction,
	} = await load("workflow/clone-seed.js");
	const { dir } = freshProject("role-switch-distill");

	const sumUsage = (entries) => {
		let input = 0;
		let output = 0;
		let cacheRead = 0;
		let cost = 0;
		for (const e of entries) {
			if (e?.type === "message" && e.message?.role === "assistant" && e.message.usage) {
				input += Number(e.message.usage.input ?? 0);
				output += Number(e.message.usage.output ?? 0);
				cacheRead += Number(e.message.usage.cacheRead ?? 0);
				cost += Number(e.message.usage.cost?.total ?? 0);
			}
		}
		return { input, output, cacheRead, cost };
	};

	try {
		// 1) 含对话 + 只读调研 + bash/edit + 计费条目的会话：蒸馏后上下文只剩 1 条干净种子，历史计费 100% 保留
		const file1 = join(dir, "w1.jsonl");
		const header = { type: "session", version: 3, id: "sess-w1", timestamp: "2026-12-08T00:00:00.000Z", cwd: dir };
		const entries1 = [
			header,
			{
				type: "message",
				id: "u1",
				parentId: null,
				timestamp: "2026-12-08T00:00:01.000Z",
				message: { role: "user", content: "[from boss] SECRET_OLD_USER_PROMPT\n[STEWARD ACTIVE]\nold injected block", timestamp: 1 },
			},
			{
				type: "message",
				id: "a1",
				parentId: "u1",
				timestamp: "2026-12-08T00:00:02.000Z",
				message: {
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "PRIVATE_THINKING_SHOULD_VANISH" },
						{ type: "toolCall", id: "tc-read", name: "read", arguments: { path: "src/core.ts" } },
						{ type: "toolCall", id: "tc-bash", name: "bash", arguments: { command: "rm -rf /tmp/x" } },
					],
					usage: { input: 1200, output: 300, cacheRead: 8000, cacheWrite: 0, totalTokens: 9500, cost: { input: 0.01, output: 0.02, cacheRead: 0.005, cacheWrite: 0, total: 0.035 } },
					timestamp: 2,
				},
			},
			{
				type: "message",
				id: "tr1",
				parentId: "a1",
				timestamp: "2026-12-08T00:00:03.000Z",
				message: { role: "toolResult", toolCallId: "tc-read", toolName: "read", content: [{ type: "text", text: "export function coreInit() { return 42; }" }], isError: false, timestamp: 3 },
			},
			{
				type: "message",
				id: "tr2",
				parentId: "tr1",
				timestamp: "2026-12-08T00:00:04.000Z",
				message: { role: "toolResult", toolCallId: "tc-bash", toolName: "bash", content: [{ type: "text", text: "BASH_OUTPUT_MUST_NOT_LEAK" }], isError: false, timestamp: 4 },
			},
			{
				type: "message",
				id: "a2",
				parentId: "tr2",
				timestamp: "2026-12-08T00:00:05.000Z",
				message: {
					role: "assistant",
					content: [{ type: "text", text: "架构结论：src/core.ts 负责核心初始化并返回 42。" }],
					usage: { input: 500, output: 150, cacheRead: 9000, cacheWrite: 0, totalTokens: 9650, cost: { input: 0.004, output: 0.01, cacheRead: 0.006, cacheWrite: 0, total: 0.02 } },
					timestamp: 5,
				},
			},
		];
		writeFileSync(file1, `${entries1.map((e) => JSON.stringify(e)).join("\n")}\n`);
		const beforeBilling1 = sumUsage(parseSessionJsonlEntries(file1));

		const k1 = distillRoleSwitchSessionFile(file1, {
			sourceName: "w1",
			sourceCodename: "阿岩",
			sourceRole: "worker",
			targetName: "w1",
			targetCodename: "阿岩",
			targetRole: "manager",
		});
		assert(k1 && !k1.empty && !k1.needsCompaction, `普通量级角色切换应产出直通种子：${JSON.stringify(k1)}`);

		const mgr1 = SessionManager.open(file1, dir, dir);
		const ctx1 = mgr1.buildSessionContext();
		assert(ctx1.messages.length === 1, `活跃分支应仅含 1 条蒸馏种子消息，实际 ${ctx1.messages.length} 条`);
		const seedMsg = ctx1.messages[0];
		const seedText = typeof seedMsg.content === "string" ? seedMsg.content : JSON.stringify(seedMsg.content);
		assert(
			seedMsg.role === "custom" &&
			seedMsg.customType === CLONE_SEED_TYPE &&
			seedText.includes("角色切换认知快照") &&
			seedText.includes("coreInit") &&
			seedText.includes("src/core.ts 负责核心初始化") &&
			!seedText.includes("SECRET_OLD_USER_PROMPT") &&
			!seedText.includes("PRIVATE_THINKING_SHOULD_VANISH") &&
			!seedText.includes("BASH_OUTPUT_MUST_NOT_LEAK") &&
			!seedText.includes("[STEWARD ACTIVE]"),
			`蒸馏种子内容不合规：${seedText}`,
		);
		const afterBilling1 = sumUsage(mgr1.getEntries());
		assert(
			afterBilling1.input === beforeBilling1.input &&
			afterBilling1.output === beforeBilling1.output &&
			afterBilling1.cacheRead === beforeBilling1.cacheRead &&
			Math.abs(afterBilling1.cost - beforeBilling1.cost) < 1e-9,
			`历史计费必须 100% 保留：before=${JSON.stringify(beforeBilling1)} after=${JSON.stringify(afterBilling1)}`,
		);

		// 1b) 链式二次切换（manager -> worker）：必须沿用上次蒸馏种子内的核心认知，不被头部文本误伤截断，且历史计费仍 100% 保留
		const k1b = distillRoleSwitchSessionFile(file1, {
			sourceName: "w1",
			sourceCodename: "阿岩",
			sourceRole: "manager",
			targetName: "w1",
			targetCodename: "阿岩",
			targetRole: "worker",
		});
		assert(k1b && !k1b.empty, "链式二次角色切换不应丢失既有蒸馏认知");
		const mgr1b = SessionManager.open(file1, dir, dir);
		const ctx1b = mgr1b.buildSessionContext();
		assert(
			ctx1b.messages.length === 1 &&
			String(ctx1b.messages[0].content).includes("coreInit") &&
			String(ctx1b.messages[0].content).includes("manager → worker"),
			`链式二次切换应保留上游核心认知：${String(ctx1b.messages[0]?.content)}`,
		);
		const afterBilling1b = sumUsage(mgr1b.getEntries());
		assert(
			afterBilling1b.input === beforeBilling1.input &&
			Math.abs(afterBilling1b.cost - beforeBilling1.cost) < 1e-9,
			"链式二次切换后历史计费仍须 100% 保留",
		);

		// 2) 零只读调研/结论的纯闲聊会话：蒸馏后活跃上下文彻底清空（0 条消息），历史计费依然 100% 保留
		const file2 = join(dir, "w2.jsonl");
		const entries2 = [
			{ type: "session", version: 3, id: "sess-w2", timestamp: "2026-12-08T00:00:00.000Z", cwd: dir },
			{ type: "message", id: "u1", parentId: null, timestamp: "2026-12-08T00:00:01.000Z", message: { role: "user", content: "随便聊聊", timestamp: 1 } },
			{
				type: "message",
				id: "a1",
				parentId: "u1",
				timestamp: "2026-12-08T00:00:02.000Z",
				message: {
					role: "assistant",
					content: [{ type: "text", text: "好的" }],
					usage: { input: 200, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 250, cost: { input: 0.002, output: 0.003, cacheRead: 0, cacheWrite: 0, total: 0.005 } },
					timestamp: 2,
				},
			},
		];
		writeFileSync(file2, `${entries2.map((e) => JSON.stringify(e)).join("\n")}\n`);
		const k2 = distillRoleSwitchSessionFile(file2, {
			sourceName: "w2",
			sourceCodename: "阿二",
			sourceRole: "worker",
			targetName: "w2",
			targetCodename: "阿二",
			targetRole: "manager",
		});
		assert(k2 && k2.empty, "无有效只读调研/结论时应返回 empty");
		const raw2 = parseSessionJsonlEntries(file2);
		assert(raw2.at(-1)?.customType === ROLE_RESET_TYPE && raw2.at(-1)?.parentId === null, "零知识重置应追加 parentId:null 的 role-reset 条目");
		const mgr2 = SessionManager.open(file2, dir, dir);
		assert(mgr2.buildSessionContext().messages.length === 0, `零知识重置后活跃分支应为 0 条消息，实际 ${mgr2.buildSessionContext().messages.length}`);
		const billing2 = sumUsage(mgr2.getEntries());
		assert(billing2.input === 200 && billing2.output === 50 && Math.abs(billing2.cost - 0.005) < 1e-9, `零知识重置必须保留历史计费：${JSON.stringify(billing2)}`);

		// 3) 超自定义阈值：生成 preserveHistory=true 的 pending 标记，定稿后只追加新根、不丢计费、清除 pending
		const file3 = join(dir, "w3.jsonl");
		const bigBody = "export const BIG = '" + "x".repeat(6000) + "';";
		const entries3 = [
			{ type: "session", version: 3, id: "sess-w3", timestamp: "2026-12-08T00:00:00.000Z", cwd: dir },
			{ type: "message", id: "u1", parentId: null, timestamp: "2026-12-08T00:00:01.000Z", message: { role: "user", content: "读大文件", timestamp: 1 } },
			{
				type: "message",
				id: "a1",
				parentId: "u1",
				timestamp: "2026-12-08T00:00:02.000Z",
				message: {
					role: "assistant",
					content: [{ type: "toolCall", id: "tc-big", name: "read", arguments: { path: "src/big.ts" } }],
					usage: { input: 3000, output: 100, cacheRead: 1000, cacheWrite: 0, totalTokens: 4100, cost: { input: 0.03, output: 0.01, cacheRead: 0.001, cacheWrite: 0, total: 0.041 } },
					timestamp: 2,
				},
			},
			{
				type: "message",
				id: "tr1",
				parentId: "a1",
				timestamp: "2026-12-08T00:00:03.000Z",
				message: { role: "toolResult", toolCallId: "tc-big", toolName: "read", content: [{ type: "text", text: bigBody }], isError: false, timestamp: 3 },
			},
		];
		writeFileSync(file3, `${entries3.map((e) => JSON.stringify(e)).join("\n")}\n`);
		const k3 = distillRoleSwitchSessionFile(
			file3,
			{ sourceName: "w3", sourceCodename: "阿三", sourceRole: "manager", targetName: "w3", targetCodename: "阿三", targetRole: "worker" },
			{ inlineTokenLimit: 1_000 },
		);
		assert(k3 && k3.needsCompaction, "超过自定义阈值 1000 应触发 needsCompaction");
		const pending = readPendingCloneCompaction(file3);
		assert(
			pending && pending.preserveHistory === true && pending.meta.mode === "role_switch",
			`旧分支含历史消息时，新根分支上的待压缩标记必须可被读出：${JSON.stringify(pending)}`,
		);
		const compactedSeed = buildCompactedCloneSeed("压缩结论：src/big.ts 定义了 BIG 常量。", pending.meta, pending.overflowPaths);
		finalizeCloneSeedSessionFile(file3, dir, compactedSeed, pending.meta, {
			compacted: true,
			estimatedTokens: pending.estimatedTokens,
			preserveHistory: pending.preserveHistory,
		});
		assert(readPendingCloneCompaction(file3) === undefined, "定稿后 pending 标记应从新活跃分支消失");
		const mgr3 = SessionManager.open(file3, dir, dir);
		const ctx3 = mgr3.buildSessionContext();
		assert(ctx3.messages.length === 1 && String(ctx3.messages[0].content).includes("压缩结论：src/big.ts"), "定稿后活跃分支应仅含压缩后种子");
		const billing3 = sumUsage(mgr3.getEntries());
		assert(billing3.input === 3000 && Math.abs(billing3.cost - 0.041) < 1e-9, `定稿压缩后历史计费仍须 100% 保留：${JSON.stringify(billing3)}`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("组织变更跨角色蒸馏：建部升任与换帅降级均蒸馏原会话，同角色调动不蒸馏，运行中延后挂 pendingRoleDistill", async () => {
	const { writeFileSync } = await import("node:fs");
	const { SessionManager } = await import("@earendil-works/pi-coding-agent");
	const { StewardRuntime } = runtimeModule;
	const { CLONE_SEED_TYPE } = await load("workflow/clone-seed.js");
	const { dir, paths } = freshProject("dept-role-switch-distill");

	const writeMemberHistory = (sessionFile, idPrefix, oldUserText, readPath, readBody, costTotal) => {
		const lines = [
			{ type: "session", version: 3, id: `sess-${idPrefix}`, timestamp: "2026-12-08T00:00:00.000Z", cwd: dir },
			{ type: "message", id: "u1", parentId: null, timestamp: "2026-12-08T00:00:01.000Z", message: { role: "user", content: oldUserText, timestamp: 1 } },
			{
				type: "message",
				id: "a1",
				parentId: "u1",
				timestamp: "2026-12-08T00:00:02.000Z",
				message: {
					role: "assistant",
					content: [{ type: "toolCall", id: "tc-1", name: "read", arguments: { path: readPath } }],
					usage: { input: 1000, output: 200, cacheRead: 500, cacheWrite: 0, totalTokens: 1700, cost: { input: costTotal, output: 0, cacheRead: 0, cacheWrite: 0, total: costTotal } },
					timestamp: 2,
				},
			},
			{
				type: "message",
				id: "tr1",
				parentId: "a1",
				timestamp: "2026-12-08T00:00:03.000Z",
				message: { role: "toolResult", toolCallId: "tc-1", toolName: "read", content: [{ type: "text", text: readBody }], isError: false, timestamp: 3 },
			},
		];
		writeFileSync(sessionFile, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
	};

	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "林舟", role: "worker", department: "" },
		{ name: "w2", codename: "阿岩", role: "worker", department: "" },
		{ name: "w3", codename: "陈屿", role: "worker", department: "" },
	]);
	saveTeam(paths, team);
	writeMemberHistory(team.members.w1.sessionFile, "w1", "OLD_W1_CHAT", "src/w1.ts", "export const W1 = 1;", 0.05);
	writeMemberHistory(team.members.w2.sessionFile, "w2", "OLD_W2_CHAT", "src/w2.ts", "export const W2 = 2;", 0.06);
	writeMemberHistory(team.members.w3.sessionFile, "w3", "OLD_W3_CHAT", "src/w3.ts", "export const W3 = 3;", 0.07);

	const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	const rebindCalls = [];
	const dirtyCalls = [];
	rt.pool.rebindRole = async (name, distill) => {
		rebindCalls.push({ name, distill });
		return false;
	};
	const origMarkDirty = rt.pool.markRoleDirty.bind(rt.pool);
	rt.pool.markRoleDirty = (name, distill) => {
		dirtyCalls.push({ name, distill });
		origMarkDirty(name, distill);
	};
	rt.pool.say = async () => true;
	rt.pool.setContext = async () => {};
	try {
		// 1) 建部：w1(worker -> manager) 应蒸馏；同批调入的 w2(worker -> worker) 不蒸馏
		const created = await rt.createDepartment("研发部", "w1", { members: ["w2"] });
		assert(created.ok, `建部应成功：${created.message}`);
		const w1Call = rebindCalls.find((c) => c.name === "w1");
		const w2Call = rebindCalls.find((c) => c.name === "w2");
		assert(w1Call?.distill?.fromRole === "worker" && w1Call?.distill?.toRole === "manager", `w1 应带跨角色蒸馏参数：${JSON.stringify(w1Call)}`);
		assert(w2Call && w2Call.distill === undefined, `同角色调动的 w2 不应触发蒸馏：${JSON.stringify(w2Call)}`);

		const w1Mgr = SessionManager.open(team.members.w1.sessionFile, dir, dir);
		assert(
			w1Mgr.buildSessionContext().messages.length === 1 &&
			w1Mgr.buildSessionContext().messages[0].customType === CLONE_SEED_TYPE &&
			String(w1Mgr.buildSessionContext().messages[0].content).includes("export const W1 = 1;") &&
			!String(w1Mgr.buildSessionContext().messages[0].content).includes("OLD_W1_CHAT"),
			"w1 升任部长后活跃上下文应已蒸馏为干净种子",
		);
		assert(
			w1Mgr.getEntries().some((e) => e.type === "message" && e.message?.usage?.cost?.total === 0.05),
			"w1 升任部长后历史计费条目必须完整保留",
		);
		const w2Mgr = SessionManager.open(team.members.w2.sessionFile, dir, dir);
		assert(w2Mgr.buildSessionContext().messages.length === 3, `同角色 w2 不应被清空对话，实际 ${w2Mgr.buildSessionContext().messages.length}`);

		// 2) 换帅：假设 w3 正在 running，w1(manager -> worker) 空闲
		// w1 应立刻蒸馏（manager -> worker）；running 中的 w3 不打断回合，而是经 markRoleDirty 登记待蒸馏
		rt.tracker.observe("w3", { kind: "agent_start" });
		const appointed = await rt.appointManager("研发部", "w3");
		assert(appointed.ok, `换帅应成功：${appointed.message}`);
		const w1Demote = rebindCalls.filter((c) => c.name === "w1").at(-1);
		assert(w1Demote?.distill?.fromRole === "manager" && w1Demote?.distill?.toRole === "worker", `卸任部长 w1 应触发 manager->worker 蒸馏：${JSON.stringify(w1Demote)}`);
		const w3Dirty = dirtyCalls.find((c) => c.name === "w3");
		assert(w3Dirty?.distill?.fromRole === "worker" && w3Dirty?.distill?.toRole === "manager", `运行中成员 w3 应通过 markRoleDirty 延迟蒸馏：${JSON.stringify(w3Dirty)}`);
		// w3 运行中尚未切分支，原会话保持原样不打断
		const w3Mgr = SessionManager.open(team.members.w3.sessionFile, dir, dir);
		assert(w3Mgr.buildSessionContext().messages.length === 3, "运行中成员不应在回合中途改写会话文件");
	} finally {
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("memberCompaction：默认开启 bili 与 70% 原生压缩上限，支持三层合并、关闭 bili、绝对上限与 Pi shouldCompact 联动", async () => {
	const { mkdirSync, writeFileSync } = await import("node:fs");
	const { join } = await import("node:path");
	const { loadConfig, loadConfigForHost, pickConfig } = await load("project/config.js");
	const { DEFAULT_CONFIG } = await load("team/types.js");
	const {
		computeCompactionReserveTokens,
		isBiliExtension,
		normalizeMemberCompaction,
	} = await load("rack/rack-protocol.js");
	const { shouldCompact } = await import("@earendil-works/pi-coding-agent");
	const { dir, paths } = freshProject("member-compaction-config");
	const globalDir = join(dir, "fake-global-steward");
	mkdirSync(globalDir, { recursive: true });
	const globalConfigFile = join(globalDir, "config.json");

	try {
		// 1) 默认值检查
		assert(
			DEFAULT_CONFIG.memberCompaction.bili === true &&
			DEFAULT_CONFIG.memberCompaction.triggerRatio === 0.7 &&
			DEFAULT_CONFIG.memberCompaction.maxTokens === undefined,
			`默认 memberCompaction 应为 { bili: true, triggerRatio: 0.7 }：${JSON.stringify(DEFAULT_CONFIG.memberCompaction)}`,
		);
		const defLoaded = loadConfig(paths);
		assert(defLoaded.memberCompaction.bili === true && defLoaded.memberCompaction.triggerRatio === 0.7, "未配置时应沿用默认值");

		// 2) 全局 + 项目深度合并 & 非法值回退 & null/0 清除 maxTokens
		writeFileSync(globalConfigFile, JSON.stringify({
			memberCompaction: { bili: false, triggerRatio: 0.65, maxTokens: 140_000 },
		}));
		writeFileSync(paths.config, JSON.stringify({
			memberCompaction: { triggerRatio: 0.8, maxTokens: 0 },
		}));
		const merged = loadConfigForHost(paths, globalConfigFile).config;
		assert(
			merged.memberCompaction.bili === false &&
			merged.memberCompaction.triggerRatio === 0.8 &&
			merged.memberCompaction.maxTokens === undefined,
			`合并结果应保留全局 bili=false、采用项目 triggerRatio=0.8 并清除 maxTokens：${JSON.stringify(merged.memberCompaction)}`,
		);

		// 校验 loadConfigForHost 对项目层非法值的容错（不覆盖上一层有效值）
		writeFileSync(paths.config, JSON.stringify({
			memberCompaction: { bili: "nope", triggerRatio: 1.5, maxTokens: 500 },
		}));
		const loadedHost = loadConfigForHost(paths, globalConfigFile);
		assert(
			loadedHost.config.memberCompaction.bili === false &&
			loadedHost.config.memberCompaction.triggerRatio === 0.65 &&
			loadedHost.config.memberCompaction.maxTokens === 140_000,
			`非法覆盖不得破坏全局有效配置：${JSON.stringify(loadedHost.config.memberCompaction)}`,
		);

		// triggerRatio=0 显式关闭比例上限
		const disabled = pickConfig({ memberCompaction: { triggerRatio: 0 } }, paths.config);
		assert(disabled.memberCompaction.triggerRatio === 0, "triggerRatio=0 应合法关闭比例上限");
		assert(normalizeMemberCompaction(undefined).triggerRatio === 0.7 && normalizeMemberCompaction(undefined).bili === true, "协议层默认归一化应一致");

		// 3) computeCompactionReserveTokens 与 Pi 原生 shouldCompact 精确对齐
		// 200k 窗口 + 70% → 触发点 140k → reserveTokens = 60k
		const r200 = computeCompactionReserveTokens(200_000, 16_384, 20_000, { triggerRatio: 0.7 });
		assert(r200 === 60_000, `200k 窗口 70% 应换算 reserveTokens=60000，实际 ${r200}`);
		assert(!shouldCompact(140_000, 200_000, { enabled: true, reserveTokens: r200, keepRecentTokens: 20_000 }), "140k 临界点尚不触发");
		assert(shouldCompact(140_001, 200_000, { enabled: true, reserveTokens: r200, keepRecentTokens: 20_000 }), "超过 140k 应立刻触发 Pi 原生压缩");

		// 1M 窗口 + 70% + maxTokens=140k → 取更紧的 140k 上限（reserveTokens = 860k）
		const r1mCap = computeCompactionReserveTokens(1_000_000, 16_384, 20_000, { triggerRatio: 0.7, maxTokens: 140_000 });
		assert(r1mCap === 860_000, `1M 窗口叠加 maxTokens=140k 应换算 reserveTokens=860000，实际 ${r1mCap}`);
		assert(shouldCompact(140_001, 1_000_000, { enabled: true, reserveTokens: r1mCap, keepRecentTokens: 20_000 }), "1M 窗口超 maxTokens 应触发压缩");

		// 用户在 Pi settings.json 已配得更紧（如 reserveTokens=80k → 120k 触发）时，不得放松
		const rTight = computeCompactionReserveTokens(200_000, 80_000, 20_000, { triggerRatio: 0.7 });
		assert(rTight === 80_000, `不得放松用户更紧的 Pi reserveTokens，实际 ${rTight}`);

		// triggerRatio=0 且无 maxTokens 时完全沿用 Pi 原 reserveTokens
		const rOff = computeCompactionReserveTokens(200_000, 16_384, 20_000, { triggerRatio: 0 });
		assert(rOff === 16_384, `关闭比例上限时应原样返回 baseReserveTokens，实际 ${rOff}`);

		// 极小 maxTokens 低于 keepRecentTokens + 4000 时安全托底，防止压缩死循环
		const rFloor = computeCompactionReserveTokens(200_000, 16_384, 20_000, { triggerRatio: 0.7, maxTokens: 10_000 });
		assert(rFloor === 176_000, `应按 keepRecentTokens+4000=24000 托底防死循环（reserve=176000），实际 ${rFloor}`);

		// 4) isBiliExtension 识别（路径匹配、特征工具匹配、普通扩展不误伤）
		assert(isBiliExtension({ resolvedPath: "/home/u/.pi/agent/extensions/billion-context/index.ts" }), "标准目录名应命中 bili");
		assert(isBiliExtension({ resolvedPath: "/custom/my-ctx.js", tools: new Map([["compress", {}], ["search_context", {}]]) }), "特征工具组合应命中 bili");
		assert(isBiliExtension({ resolvedPath: "/custom/acp.js", tools: new Map([["acp_status", {}]]) }), "acp_status 应命中 bili");
		assert(!isBiliExtension({ resolvedPath: "/home/u/.pi/agent/extensions/other/index.ts", tools: new Map([["read", {}]]) }), "普通扩展不得误判为 bili");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
