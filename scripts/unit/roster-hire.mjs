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
	loadTeam,
	saveTeam,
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
await check("批次审批：已有团队招完少于 10 人，首批以外直接入册", () => {
	const team = { version: 1, createdAt: "", root: "/tmp", departments: [], members: {} };
	for (const name of ["a", "b", "c"]) {
		team.members[name] = { name, codename: name, role: "worker", department: "d", hiredAt: "", sessionFile: "" };
	}
	const strict = { ...DEFAULT_CONFIG, growthApprovalThreshold: 0, absoluteApprovalThreshold: 1 };
	assert(evaluateHire(team, strict, 6).smallQuota, "一次从 3 人招到 9 人也应免审批");
	assert(evaluateHire(team, DEFAULT_CONFIG, 7).needsApproval, "达到 10 人时按扩编阈值审批");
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
