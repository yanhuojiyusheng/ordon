import { expect, it } from "vitest";
import type { RackProcess } from "../../src/rack/host.ts";
import type { StewardPaths } from "../../src/project/paths.ts";
import type { Department, Member, Team } from "../../src/team/types.ts";
import * as __load1 from "../../src/project/config.ts";
import * as __load3 from "../../src/project/paths.ts";
import * as hostModule from "../../src/rack/host.ts";
import * as __load2 from "../../src/rack/model-spec.ts";
import * as __load4 from "../../src/rack/rack-protocol.ts";
import * as __load0 from "../../src/team/hire.ts";
import { evaluateHire } from "../../src/team/hire.ts";
import * as teamModule from "../../src/team/team.ts";
import { assertCodename, findCodename, fireMembers, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { DEFAULT_CONFIG } from "../../src/team/types.ts";
import * as runtimeModule from "../../src/workflow/runtime.ts";
import { freshProject } from "../helpers/fixture.ts";

// ---- codename validation ----
it("codename：岗位名被拒", () => {
	for (const bad of ["docs", "worker", "fixer", "Dev", "docs-bot", "tester2", "文档", "主管"]) {
		let threw = false;
		try {
			assertCodename(bad, "x");
		} catch (error) {
			threw = /role name/.test((error as Error).message);
		}
		expect(threw, `${bad} 应该被拒`).toBeTruthy();
	}
});

it("codename：人名放行 + 空值回落", () => {
	expect(assertCodename("阿岩", "w1"), "中文名应放行").toBe("阿岩");
	expect(assertCodename("老陈", "w1"), "中文名应放行").toBe("老陈");
	expect(assertCodename("Ada", "w1"), "英文名应放行").toBe("Ada");
	expect(assertCodename("", "w1"), "空值要回落到 name").toBe("w1");
	expect(assertCodename(undefined, "w2"), "undefined 要回落到 name").toBe("w2");
});

// ---- batch hiring ----
it("批量雇佣：3 人一次落盘，codename 独立于 name", () => {
	const { paths, team } = freshProject("hire");
	const hired = hireMembers(team, paths, [
		{ name: "w1", codename: "阿岩", role: "worker", department: "修复" },
		{ name: "rev", codename: "小满", role: "reviewer", department: "修复" },
		{ name: "plan", codename: "老陈", role: "planner", department: "修复" },
	]);
	saveTeam(paths, team);
	const back = loadTeam(paths);
	expect(hired.length, `应招到 3 人，实际 ${hired.length}`).toBe(3);
	expect(Object.keys(back.members).length, "team.json 应有 3 人").toBe(3);
	expect(back.members.w1!.codename, "codename 没落盘").toBe("阿岩");
	expect(back.members.rev!.role, "role 没落盘").toBe("reviewer");
	expect(findCodename(back, "小满"), "codename 反查失败").toBe("rev");
	expect(back.departments.length, "同一个部门名不该建两个部门").toBe(1);
});

it("批量雇佣：重名 codename 整批不落盘", () => {
	const { paths, team } = freshProject("dupc");
	let threw = "";
	try {
		hireMembers(team, paths, [
			{ name: "a1", codename: "阿岩", role: "worker", department: "d" },
			{ name: "a2", codename: "阿岩", role: "worker", department: "d" },
		]);
	} catch (error) {
		threw = (error as Error).message;
	}
	expect(/is taken by a1/.test(threw), `应报 codename 冲突，实际: ${threw || "(无异常)"}`).toBeTruthy();
	expect(Object.keys(team.members).length, "整批失败时不该有人落盘").toBe(0);
});

it("批量雇佣：暂离窗口内的同代号也算占用（同名重招除外）", () => {
	const { paths, team } = freshProject("dupc-recall");
	hireMembers(team, paths, [{ name: "w1", codename: "阿岩", role: "worker", department: "d" }]);
	const member = team.members.w1!;
	fireMembers(team, paths, ["w1"]);
	teamModule.addRecall(team, member, "fire");
	let threw = "";
	try {
		hireMembers(team, paths, [{ name: "w2", codename: "阿岩", role: "worker", department: "d" }]);
	} catch (error) {
		threw = (error as Error).message;
	}
	expect(/held by suspended member w1/.test(threw), `同代号暂离者应拦住新招，实际: ${threw || "(无异常)"}`).toBeTruthy();
	expect(!team.members.w2, "被拒时 w2 不该落盘").toBeTruthy();
	expect(Object.keys(team.members).length, "整批拒掉后花名册仍为空").toBe(0);
// Same-name rehire is not a conflict: this slot naturally drops the stale recall entry and switches to a new generation.
	const rehired = hireMembers(team, paths, [{ name: "w1", codename: "阿岩", role: "worker", department: "d" }])[0];
	expect(rehired!.generation, `同名重招应为第 2 代，实际 ${rehired!.generation}`).toBe(2);
	expect(!team.recalls?.some((entry) => entry.name === "w1"), "同名重招后旧召回条目应被摘掉").toBeTruthy();
});

it("批量雇佣：暂离窗口逾期后同代号可再次使用", () => {
	const { paths, team } = freshProject("dupc-recall-expired");
	hireMembers(team, paths, [{ name: "w1", codename: "阿岩", role: "worker", department: "d" }]);
	const member = team.members.w1!;
	fireMembers(team, paths, ["w1"]);
	teamModule.addRecall(team, member, "fire", { now: Date.now() - 31 * 60 * 1000 });
	const hired = hireMembers(team, paths, [{ name: "w2", codename: "阿岩", role: "worker", department: "d" }]);
	expect(hired.length === 1 && team.members.w2!.codename === "阿岩", "过期记录不应再挡新招").toBeTruthy();
});

it("批量解雇：3 人一次开掉", () => {
	const { paths, team } = freshProject("fire");
	hireMembers(team, paths, [
		{ name: "a", codename: "甲", role: "worker", department: "d" },
		{ name: "b", codename: "乙", role: "worker", department: "d" },
		{ name: "c", codename: "丙", role: "worker", department: "d" },
	]);
	fireMembers(team, paths, ["a", "b", "c"]);
	expect(Object.keys(team.members).length, "应全部开除").toBe(0);
// The department stays but the manager seat is empty: dissolving is boss's explicit decision (/steward dept, later suspend),
// so firing someone must not delete the department as a side effect, which would turn "re-appointing a manager" into silently creating a new one.
	expect(team.departments.length, "部门应保留（等补任或解散）").toBe(1);
	expect(team.departments[0]!.manager, "人都走了，部长应为空缺").toBe("");
	expect(team.departments[0]!.members.length, "部门成员索引应清空").toBe(0);
});

it("批量解雇：名单里有不存在的名字就整批不动", () => {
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
	expect(threw, "应抛错").toBeTruthy();
	expect(Object.keys(team.members).length, "失败时不该开除任何人").toBe(2);
});

// ---- batch threshold ----
it("批次审批：已有团队招完少于 10 人直接入册，满 10 人后按 30% 向上取整审批", async () => {
	const { approvalBatchThreshold } = __load0;
	const mk = (n: number): Team => {
		const team: Team = { version: 1, createdAt: "", root: "/tmp", departments: [], members: {} };
		for (let i = 0; i < n; i++) {
			const name = `m${i}`;
			team.members[name] = {
				name,
				codename: name,
				role: "worker",
				department: "d",
				hiredAt: "",
				sessionFile: "",
				generation: 1,
			};
		}
		return team;
	};
// The threshold and the hard cap come together: with c=25 a batch of 7 hits 32 people, so maxTeamSize must be raised or the hard-reject branch trips first.
	const cfg = (growthApprovalThreshold: number, maxTeamSize: number = DEFAULT_CONFIG.maxTeamSize) => ({ ...DEFAULT_CONFIG, growthApprovalThreshold, maxTeamSize });
	const strict = { ...DEFAULT_CONFIG, growthApprovalThreshold: 0, absoluteApprovalThreshold: 1 };
	expect(evaluateHire(mk(3), strict, 6).smallQuota, "一次从 3 人招到 9 人也应免审批").toBeTruthy();
	expect(evaluateHire(mk(3), DEFAULT_CONFIG, 7).needsApproval, "3 人一次招 7 人（满 10 人且 ≥ ceil(3×30%)=1）应走审批").toBeTruthy();
	expect(evaluateHire(mk(10), DEFAULT_CONFIG, 2).smallQuota, "10 人时一次招 2 人（< ceil(10×30%)=3）应直接免审入册").toBeTruthy();
	expect(evaluateHire(mk(10), DEFAULT_CONFIG, 3).needsApproval, "10 人时一次招 3 人（≥ ceil(10×30%)=3）应触发审批").toBeTruthy();
	expect(evaluateHire(mk(11), DEFAULT_CONFIG, 3).smallQuota, "11 人时一次招 3 人（< ceil(11×30%)=4）应直接免审入册").toBeTruthy();
	expect(evaluateHire(mk(11), DEFAULT_CONFIG, 4).needsApproval, "11 人时一次招 4 人（≥ ceil(11×30%)=4）应触发审批").toBeTruthy();

// Configurable hireApprovalMinSize: moving the approval start to 6 or 15 is judged by the new threshold
	const min6 = { ...DEFAULT_CONFIG, hireApprovalMinSize: 6 };
	expect(evaluateHire(mk(3), min6, 2).smallQuota, "阈值设为 6 时，3->5 (<6) 仍免审").toBe(true);
	expect(evaluateHire(mk(3), min6, 3).needsApproval, "阈值设为 6 时，3->6 (>=6 且 batch=3 >= ceil(3*0.3)=1) 应触发审批").toBe(true);
	const min15 = { ...DEFAULT_CONFIG, hireApprovalMinSize: 15 };
	expect(evaluateHire(mk(10), min15, 4).smallQuota, "阈值设为 15 时，10->14 (<15) 免审直接入册").toBe(true);
	expect(evaluateHire(mk(10), min15, 5).needsApproval, "阈值设为 15 时，10->15 (>=15 且 batch=5 >= ceil(10*0.3)=3) 应触发审批").toBe(true);

// ---- decimal exactness of the threshold judgement ----
// The old `toPrecision(12)` flattened 3.000000000001 into 3, undercounting the gate by one person.
	const tiny = 0.3000000000001;
	expect(approvalBatchThreshold(10, tiny), `10×0.3000000000001 应向上取整为 4，实际 ${approvalBatchThreshold(10, tiny)}`).toBe(4);
	expect(evaluateHire(mk(10), cfg(tiny), 3).needsApproval, `3 人 < 4 人门槛应免审，实际：${evaluateHire(mk(10), cfg(tiny), 3).reason}`).toBe(false);
	expect(evaluateHire(mk(10), cfg(tiny), 4).needsApproval, `4 人已达门槛应审批，实际：${evaluateHire(mk(10), cfg(tiny), 4).reason}`).toBe(true);
	expect(evaluateHire(mk(10), cfg(tiny), 4).reason.includes("approval threshold 4 people"), `门槛文案应印 4：${evaluateHire(mk(10), cfg(tiny), 4).reason}`).toBeTruthy();

// `11×0.36363636363636365 = 4.00000000000000015…`: 4/11 is strictly below that threshold, so the gate must be 5 people.
// Double division (`batch/current >= g`) rounds 4 up to a pass — this pins down that it must never fall back to float comparison.
	const longRatio = 0.36363636363636365;
	expect(approvalBatchThreshold(11, longRatio), `11×0.36363636363636365 应向上取整为 5，实际 ${approvalBatchThreshold(11, longRatio)}`).toBe(5);
	expect(evaluateHire(mk(11), cfg(longRatio), 4).needsApproval, `4 人 < 5 人门槛应免审，实际：${evaluateHire(mk(11), cfg(longRatio), 4).reason}`).toBe(false);
	expect(evaluateHire(mk(11), cfg(longRatio), 5).needsApproval, `5 人已达门槛应审批，实际：${evaluateHire(mk(11), cfg(longRatio), 5).reason}`).toBe(true);
	expect(evaluateHire(mk(11), cfg(longRatio), 5).reason.includes("approval threshold 5 people"), `门槛文案应印 5：${evaluateHire(mk(11), cfg(longRatio), 5).reason}`).toBeTruthy();

// Control case: ordinary percentages must not be broken by the exactness fix.
	expect(approvalBatchThreshold(25, 0.28), `25×28% 应向上取整为 7，实际 ${approvalBatchThreshold(25, 0.28)}`).toBe(7);
	expect(evaluateHire(mk(25), cfg(0.28, 40), 6).needsApproval, `25 人招 6 人应免审，实际：${evaluateHire(mk(25), cfg(0.28, 40), 6).reason}`).toBe(false);
	expect(evaluateHire(mk(25), cfg(0.28, 40), 7).needsApproval, `25 人招 7 人应审批，实际：${evaluateHire(mk(25), cfg(0.28, 40), 7).reason}`).toBe(true);

// Naive-ceil regression guard: `100×0.07` is `7.000000000000001` in double, and must not be pushed up to 8.
	expect(approvalBatchThreshold(100, 0.07), `100×7% 应向上取整为 7（朴素 ceil 会得 8），实际 ${approvalBatchThreshold(100, 0.07)}`).toBe(7);
	expect(evaluateHire(mk(100), cfg(0.07, 200), 6).needsApproval, `100 人招 6 人应免审，实际：${evaluateHire(mk(100), cfg(0.07, 200), 6).reason}`).toBe(false);

// Zero tier: the gate runs as a minimum batch of 1, but `ceil(10×0%)=0 ≠ 1`, so that formula must not be printed.
	expect(approvalBatchThreshold(10, 0), `增幅阈值 0 应回落最小批次 1，实际 ${approvalBatchThreshold(10, 0)}`).toBe(1);
	const zeroVerdict = evaluateHire(mk(10), cfg(0), 1);
	expect(zeroVerdict.needsApproval, `0 档 10 人招 1 人应审批，实际：${zeroVerdict.reason}`).toBe(true);
	expect(zeroVerdict.reason.includes("approval threshold 1 person"), `0 档文案应说明按最小批次 1 执行：${zeroVerdict.reason}`).toBeTruthy();
	expect(!zeroVerdict.reason.includes("ceil(10×0%)"), `0 档文案不该印不成立的算式 ceil(10×0%)：${zeroVerdict.reason}`).toBeTruthy();

// Copy precision: the threshold percentage prints exactly from the configured decimal literal; the `Math.round` version turned 30.1% into 30%.
	const p301 = evaluateHire(mk(10), cfg(0.301), 4);
	expect(p301.reason.includes("30.1%"), `0.301 应印 30.1%：${p301.reason}`).toBeTruthy();
	const pTiny = evaluateHire(mk(10), cfg(tiny), 4);
	expect(pTiny.reason.includes("30.00000000001%"), `0.3000000000001 应精确印 30.00000000001%：${pTiny.reason}`).toBeTruthy();
	const pPlain = evaluateHire(mk(10), cfg(0.3), 3);
	expect(pPlain.reason.includes("30%") && !pPlain.reason.includes("30.0%"), `0.3 应印 30% 而不是 30.0%：${pPlain.reason}`).toBeTruthy();

// The exact `reason` text the delivery requires: it lands in the output when running `node scripts/unit.mjs` too.
	const thresholdSamples: Array<[number, number, number, number]> = [
		[10, tiny, 3, 30],
		[10, tiny, 4, 30],
		[11, longRatio, 4, 30],
		[11, longRatio, 5, 30],
		[10, 0.301, 4, 30],
		[10, 0, 1, 30],
		[25, 0.28, 7, 40],
		[100, 0.07, 7, 200],
	];
	for (const [c, g, b, max] of thresholdSamples) {
		console.log(`      阈值样例 c=${c} g=${g} b=${b} → thr=${approvalBatchThreshold(c, g)} · ${evaluateHire(mk(c), cfg(g, max), b).reason}`);
	}
});

it("批次审批：空团队招 3 人也必须审批（初始团队要用户点头）", () => {
	const team: Team = { version: 1, createdAt: "", root: "/tmp", departments: [], members: {} };
	const verdict = evaluateHire(team, DEFAULT_CONFIG, 3);
	expect(verdict.allowed, `空团队首批应允许（只是要审批）: ${verdict.reason}`).toBeTruthy();
	expect(verdict.needsApproval, `初始团队必须弹框让用户同意: ${verdict.reason}`).toBeTruthy();
	expect(!verdict.smallQuota, "初始团队不属于小额度，超时不能自批").toBeTruthy();
});

it("批次审批：整批超硬上限就整批拒", () => {
	const team: Team = { version: 1, createdAt: "", root: "/tmp", departments: [], members: {} };
	for (let i = 0; i < DEFAULT_CONFIG.maxTeamSize - 1; i++) {
		team.members[`m${i}`] = {
			name: `m${i}`,
			codename: `m${i}`,
			role: "worker",
			department: "d",
			hiredAt: "",
			sessionFile: "",
			generation: 1,
		};
	}
	const verdict = evaluateHire(team, DEFAULT_CONFIG, 5);
	expect(!verdict.allowed, "超上限应硬拒").toBeTruthy();
});

it("模型分层：config 解析 roleModels/roleThinking，resolveConfiguredModel 支持后缀、凭证检查与降级告警", async () => {
	
	const { pickConfig } = __load1;
	const { resolveConfiguredModel, resolveMemberModelConfig } = __load2;

	const cfg = pickConfig(
		{
			roleModels: { worker: "openai/gpt-5-mini:low", reviewer: "anthropic/claude-opus-4-5", boss: "ignored", planner: "   " },
			roleThinking: { worker: "low", planner: "high", reviewer: "invalid-level" },
		},
		"config.json",
	);
	expect(cfg.roleModels?.worker === "openai/gpt-5-mini:low" && cfg.roleModels?.reviewer === "anthropic/claude-opus-4-5", `应保留有效 roleModels：${JSON.stringify(cfg.roleModels)}`).toBeTruthy();
	expect(!cfg.roleModels?.planner && !("boss" in (cfg.roleModels ?? {})), "空白项和 boss 角色应被忽略").toBeTruthy();
	expect(cfg.roleThinking?.worker === "low" && cfg.roleThinking?.planner === "high" && !cfg.roleThinking?.reviewer, `无效 thinkingLevel 应回退忽略：${JSON.stringify(cfg.roleThinking)}`).toBeTruthy();

	const overridden = resolveMemberModelConfig({ role: "worker", model: "openai/gpt-5.4", thinkingLevel: "high" }, cfg);
	expect(overridden.model === "openai/gpt-5.4" && overridden.thinkingLevel === "high", "单人配置应覆盖角色默认").toBeTruthy();
	const inherited = resolveMemberModelConfig({ role: "worker" }, cfg);
	expect(inherited.model === "openai/gpt-5-mini:low" && inherited.thinkingLevel === "low", "缺省时应继承角色默认").toBeTruthy();

	const catalog = [
		{ provider: "openai", id: "gpt-5-mini" },
		{ provider: "openrouter", id: "qwen/qwen3-coder:exacto" },
		{ provider: "magpie", id: "group/general" },
		{ provider: "anthropic", id: "claude-opus-4-5" },
	];
	const auth = (provider: string) => provider === "openai" || provider === "openrouter" || provider === "magpie";

	const withSuffix = resolveConfiguredModel("openai/gpt-5-mini:low", undefined, catalog, auth);
	expect(withSuffix.model?.id === "gpt-5-mini" && withSuffix.thinkingLevel === "low" && !withSuffix.warning, `应拆分 :low 后缀：${JSON.stringify(withSuffix)}`).toBeTruthy();

	const explicitWins = resolveConfiguredModel("openai/gpt-5-mini:low", "high", catalog, auth);
	expect(explicitWins.thinkingLevel, "显式 thinkingLevel 应覆盖字符串后缀").toBe("high");

	const colonModel = resolveConfiguredModel("openrouter/qwen/qwen3-coder:exacto", undefined, catalog, auth);
	expect(colonModel.model?.id === "qwen/qwen3-coder:exacto" && !colonModel.warning, "带冒号的模型 id 不应被误拆").toBeTruthy();

	const slashWithProvider = resolveConfiguredModel("magpie/group/general", undefined, catalog, auth);
	expect(slashWithProvider.model?.provider === "magpie" && slashWithProvider.model?.id === "group/general" && !slashWithProvider.warning, "provider/斜杠模型 id 应精确命中").toBeTruthy();

	const bareSlashModel = resolveConfiguredModel("group/general:high", undefined, catalog, auth);
	expect(bareSlashModel.model?.provider === "magpie" && bareSlashModel.model?.id === "group/general" && bareSlashModel.thinkingLevel === "high" && !bareSlashModel.warning, `未写 provider 的斜杠模型 id 也应回退命中并保留后缀：${JSON.stringify(bareSlashModel)}`).toBeTruthy();

	const noAuth = resolveConfiguredModel("anthropic/claude-opus-4-5", "high", catalog, auth);
	expect(!noAuth.model && noAuth.thinkingLevel === "high" && /no provider credentials/.test(noAuth.warning ?? ""), `无凭证应回退默认并告警：${JSON.stringify(noAuth)}`).toBeTruthy();
// Legacy-compat surface: with an explicit lang="zh" the warning copy is byte-identical to the pre-migration Chinese.
	const noAuthZh = resolveConfiguredModel("anthropic/claude-opus-4-5", "high", catalog, auth, "zh");
	expect(
		!noAuthZh.model &&
			noAuthZh.warning === "模型配置回退：模型「anthropic/claude-opus-4-5」缺少 provider 凭证，已改用 Pi 默认模型。",
		`lang=zh 时应逐字保留旧中文告警：${JSON.stringify(noAuthZh)}`,
	).toBeTruthy();

	const missing = resolveConfiguredModel("unknown/foo-bar:minimal", undefined, catalog, auth);
	expect(!missing.model && missing.thinkingLevel === "minimal" && /not found/.test(missing.warning ?? ""), `未命中应回退默认并告警：${JSON.stringify(missing)}`).toBeTruthy();
	const missingZh = resolveConfiguredModel("unknown/foo-bar:minimal", undefined, catalog, auth, "zh");
	expect(
		missingZh.warning === "模型配置回退：未找到模型「unknown/foo-bar:minimal」，已改用 Pi 默认模型。",
		`lang=zh 时应逐字保留旧中文告警：${JSON.stringify(missingZh)}`,
	).toBeTruthy();
});

it("模型分层：hire 支持单人 model/thinkingLevel 持久化并拒绝非法 thinkingLevel", () => {
	const { paths, team } = freshProject("hire-model");
	const hired = hireMembers(team, paths, [
		{ name: "w1", codename: "阿岩", role: "worker", department: "core", model: "openai/gpt-5-mini", thinkingLevel: "low" },
	]);
	saveTeam(paths, team);
	expect(hired[0]?.model === "openai/gpt-5-mini" && hired[0]?.thinkingLevel === "low", "入册成员应保存 model 与 thinkingLevel").toBeTruthy();
	const reloaded = loadTeam(paths);
	expect(reloaded.members.w1?.model === "openai/gpt-5-mini" && reloaded.members.w1?.thinkingLevel === "low", "落盘重读后应保留 model 与 thinkingLevel").toBeTruthy();

	let threw = "";
	try {
// Deliberately inject an illegal thinkingLevel: route around the type first, and the whole batch must be rejected at runtime.
		hireMembers(reloaded, paths, [
			{ name: "w2", codename: "小满", role: "worker", department: "core", thinkingLevel: "turbo" },
		] as unknown as Parameters<typeof hireMembers>[2]);
	} catch (error) {
		threw = (error as Error).message;
	}
	expect(/thinkingLevel/.test(threw), `非法 thinkingLevel 应整批拒绝：${threw}`).toBeTruthy();
});

it("配置合并：~/.pi/steward/config.json 与项目 config.json 按字段和角色合并，支持项目清除全局覆盖", async () => {
	const { mkdirSync, writeFileSync } = await import("node:fs");
	const { dirname, join } = await import("node:path");
	
	const { loadConfig } = __load1;
	const { resolveMemberModelConfig } = __load2;
	const { dir, paths } = freshProject("global-config-merge");

	const globalFile = join(dir, "fake-home", ".pi", "steward", "config.json");
	mkdirSync(dirname(globalFile), { recursive: true });
	writeFileSync(globalFile, JSON.stringify({
		rackSize: 8,
		bossDelivery: "queue",
		roleModels: { worker: "openai/gpt-5-mini", reviewer: "anthropic/claude-opus-4-5", planner: "openai/o3" },
		roleThinking: { worker: "low", reviewer: "high" },
	}));

// 1. With only a global config, the global config takes effect.
	const onlyGlobal = loadConfig(paths, globalFile);
	expect(onlyGlobal.rackSize === 8 && onlyGlobal.bossDelivery === "queue", `应继承全局标量配置：${JSON.stringify(onlyGlobal)}`).toBeTruthy();
	expect(onlyGlobal.roleModels?.worker === "openai/gpt-5-mini" && onlyGlobal.roleModels?.reviewer === "anthropic/claude-opus-4-5", "应继承全局 roleModels").toBeTruthy();

// 2. A project config overrides same-named scalars and single roles, keeps global roles it does not override, and "" / null clear a global role override.
	mkdirSync(paths.root, { recursive: true });
	writeFileSync(paths.config, JSON.stringify({
		bossDelivery: "auto",
		roleModels: { worker: "openai/gpt-5.4", planner: "" },
		roleThinking: { reviewer: null, manager: "medium" },
	}));
	const merged = loadConfig(paths, globalFile);
	expect(merged.rackSize, "项目未写的标量应保留全局值").toBe(8);
	expect(merged.bossDelivery, "项目标量应覆盖全局值").toBe("auto");
	expect(merged.roleModels?.worker, "项目角色模型应覆盖全局值").toBe("openai/gpt-5.4");
	expect(merged.roleModels?.reviewer, "项目未写的角色应保留全局值").toBe("anthropic/claude-opus-4-5");
	expect(!merged.roleModels?.planner, "项目写空串应清除全局对应角色覆盖").toBeTruthy();
	expect(merged.roleThinking?.worker === "low" && merged.roleThinking?.manager === "medium" && !merged.roleThinking?.reviewer, `roleThinking 合并与 null 清除结果不对：${JSON.stringify(merged.roleThinking)}`).toBeTruthy();

// 3. Follow boss's default-model priority: single member > merged role config > boss's current model.
	const bossDefault = { model: "anthropic/claude-sonnet-4-5", thinkingLevel: "high" as const };
	const followBoss = resolveMemberModelConfig({ role: "planner" }, merged, bossDefault);
	expect(followBoss.model === "anthropic/claude-sonnet-4-5" && followBoss.thinkingLevel === "high", `未配角色模型的成员应跟随 boss：${JSON.stringify(followBoss)}`).toBeTruthy();
	const keepRole = resolveMemberModelConfig({ role: "worker" }, merged, bossDefault);
	expect(keepRole.model === "openai/gpt-5.4" && keepRole.thinkingLevel === "low", `已配角色模型的成员不应被 boss 覆盖：${JSON.stringify(keepRole)}`).toBeTruthy();
	const roleModelOnly = resolveMemberModelConfig({ role: "reviewer" }, merged, bossDefault);
	expect(roleModelOnly.model === "anthropic/claude-opus-4-5" && roleModelOnly.thinkingLevel === undefined, `仅配角色模型时不强行套用 boss 思考强度：${JSON.stringify(roleModelOnly)}`).toBeTruthy();
});

it("配置合并：项目层非法角色值回退上级有效值，空串/null 仍清除", async () => {
	const { mkdirSync, writeFileSync } = await import("node:fs");
	const { dirname, join } = await import("node:path");
	
	const { loadConfig } = __load1;
	const { dir, paths } = freshProject("invalid-role-merge");

	const globalFile = join(dir, "fake-home", ".pi", "steward", "config.json");
	mkdirSync(dirname(globalFile), { recursive: true });
	writeFileSync(globalFile, JSON.stringify({
		roleModels: { worker: "provider/worker", reviewer: "provider/reviewer" },
		roleThinking: { worker: "medium", reviewer: "high" },
	}));

// The project layer writes illegal types and thinking levels: the two valid values from the user layer must not be wiped.
	mkdirSync(paths.root, { recursive: true });
	writeFileSync(paths.config, JSON.stringify({
		roleModels: { worker: false },
		roleThinking: { worker: "medum" },
	}));
	const inherited = loadConfig(paths, globalFile);
	expect(inherited.roleModels?.worker, `非法 roleModels 应回退用户层有效值：${JSON.stringify(inherited.roleModels)}`).toBe("provider/worker");
	expect(inherited.roleThinking?.worker, `非法 roleThinking 应回退用户层有效值：${JSON.stringify(inherited.roleThinking)}`).toBe("medium");
	expect(inherited.roleModels?.reviewer === "provider/reviewer" && inherited.roleThinking?.reviewer === "high", "项目未写的角色应继续继承用户层").toBeTruthy();
	expect(!inherited.roleModels?.manager && !inherited.roleThinking?.manager, "两层都没写的角色应保持缺失").toBeTruthy();

// "" / null still mean an explicit clear; the fallback logic must not rescue them as invalid values.
	writeFileSync(paths.config, JSON.stringify({
		roleModels: { worker: "" },
		roleThinking: { worker: null },
	}));
	const cleared = loadConfig(paths, globalFile);
	expect(!cleared.roleModels?.worker && !cleared.roleThinking?.worker, `空串/null 应清除角色覆盖：${JSON.stringify(cleared)}`).toBeTruthy();
	expect(cleared.roleModels?.reviewer === "provider/reviewer" && cleared.roleThinking?.reviewer === "high", "清除单个角色不应影响其它角色").toBeTruthy();
});

// ---- session filename uniqueness (ticket t-20261201120839-7f3c8c297501) ----
// The old flat layout `<name>.<generation>.jsonl` shares one namespace with member names: generation 2 of `a` and generation 1 of member `a.2`
// are the same string. Read the old file only when ownership is provable; otherwise yield to `sessions/<name>/<generation>.jsonl`,
// and always keep old files where they are (no migration, no rename, no delete).
it("会话文件：存在成员 `a.2` 时，`a` 的第 2 代不得读共用的旧文件", async () => {
	const { existsSync, readFileSync, writeFileSync } = await import("node:fs");
	const { join } = await import("node:path");
	const { paths, team } = freshProject("session-ns");
	const legacy = join(paths.sessions, "a.2.jsonl");
	hireMembers(team, paths, [{ name: "a", codename: "甲", role: "worker", department: "" }]);
	fireMembers(team, paths, ["a"]);
	const second = hireMembers(team, paths, [{ name: "a", codename: "甲", role: "worker", department: "" }])[0];
	expect(second!.generation, `重招代次应为 2，实际 ${second!.generation}`).toBe(2);
	expect(second!.sessionFile, `只有 a 且盘上无旧文件时第 2 代沿用旧扁平路径，实际 ${second!.sessionFile}`).toBe(legacy);
// After generation 2 of `a` has run, that old file is its session (the roster records this path too).
	writeFileSync(legacy, '{"type":"session","note":"a-gen2"}\n');
// Now add a legitimate member `a.2`: its natural generation-1 path is exactly that same file.
	const dotted = hireMembers(team, paths, [{ name: "a.2", codename: "点甲", role: "worker", department: "" }])[0];
	expect(dotted!.sessionFile, `a.2 不能占用 a 旧代的文件，实际 ${dotted!.sessionFile}`).not.toBe(legacy);
	saveTeam(paths, team);
	const disk = loadTeam(paths);
	expect(disk.members["a.2"]!.sessionFile, `落盘后 a.2 也不能占用旧文件，实际 ${disk.members["a.2"]!.sessionFile}`).not.toBe(legacy);
	expect(disk.members.a!.sessionFile, `存在同名成员 a.2 后 a 必须让位，实际 ${disk.members.a!.sessionFile}`).not.toBe(legacy);
	expect(disk.members.a!.sessionFile, "两个成员不能共用一个 session 文件").not.toBe(disk.members["a.2"]!.sessionFile);
	expect(disk.members.a!.sessionFile.endsWith(join("a", "2.jsonl")), `a 的第 2 代应进分目录布局，实际 ${disk.members.a!.sessionFile}`).toBeTruthy();
	expect(disk.members["a.2"]!.sessionFile.endsWith(join("a.2", "1.jsonl")), `a.2 应进分目录布局，实际 ${disk.members["a.2"]!.sessionFile}`).toBeTruthy();
	expect(existsSync(legacy) && readFileSync(legacy, "utf8").includes("a-gen2"), "旧文件必须原处保留，不迁移不删除").toBeTruthy();
});

it("会话文件：先招 `a.2`，`a` 重招到第 2 代也不抢它的文件", async () => {
	const { existsSync } = await import("node:fs");
	const { join } = await import("node:path");
	const { paths, team } = freshProject("session-ns2");
	const dottedHired = hireMembers(team, paths, [{ name: "a.2", codename: "点甲", role: "worker", department: "" }])[0];
	expect(dottedHired!.sessionFile, `只有 a.2 时第 1 代沿用旧扁平路径，实际 ${dottedHired!.sessionFile}`).toBe(join(paths.sessions, "a.2.jsonl"));
	hireMembers(team, paths, [{ name: "a", codename: "甲", role: "worker", department: "" }]);
	fireMembers(team, paths, ["a"]);
	const second = hireMembers(team, paths, [{ name: "a", codename: "甲", role: "worker", department: "" }])[0];
	expect(second!.generation, `重招代次应为 2，实际 ${second!.generation}`).toBe(2);
	expect(second!.sessionFile, `a 的第 2 代不能占 a.2 的文件，实际 ${second!.sessionFile}`).not.toBe(dottedHired!.sessionFile);
	expect(second!.sessionFile, "两个成员不能共用一个 session 文件").not.toBe(team.members["a.2"]!.sessionFile);
	expect(second!.sessionFile.endsWith(join("a", "2.jsonl")), `a 的第 2 代应进分目录布局，实际 ${second!.sessionFile}`).toBeTruthy();
	expect(!existsSync(second!.sessionFile), "新路径不该被误当成已存在的文件").toBeTruthy();
});

it("会话文件：孤立旧文件（花名册里没人登记它）一律不回读", async () => {
	const { existsSync, readFileSync, writeFileSync } = await import("node:fs");
	const { join } = await import("node:path");
	const { memberSessionFile } = __load3;
	const { paths, team } = freshProject("session-ns4");
// An old flat file sits on disk but no roster entry ever recorded it (e.g. leftovers copied in by hand).
	const legacy = join(paths.sessions, "a.2.jsonl");
	const sentinel = '{"type":"session","note":"orphan-disk-file"}\n';
	writeFileSync(legacy, sentinel);
	hireMembers(team, paths, [{ name: "a.2", codename: "点甲", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const dotted = loadTeam(paths).members["a.2"];
	expect(dotted!.sessionFile, `孤立旧文件存在时 a.2 应进分目录布局，实际 ${dotted!.sessionFile}`).toBe(join(paths.sessions, "a.2", "1.jsonl"));
	const fresh = memberSessionFile(paths, loadTeam(paths), "a.2", 1);
	expect(fresh, `重算应与落盘一致，实际 ${fresh}`).toBe(dotted!.sessionFile);
	expect(fresh, `孤立旧文件绝不能被认领，实际 ${fresh}`).not.toBe(legacy);
	expect(!existsSync(fresh), `新路径此时还不该存在，实际 ${fresh}`).toBeTruthy();
	expect(readFileSync(legacy, "utf8"), "孤立旧文件必须原处保留、内容不被改写").toBe(sentinel);
});

it("会话文件：花名册自己登记过旧路径时仍沿用并续读（既有团队不丢历史）", async () => {
	const { existsSync, readFileSync, writeFileSync } = await import("node:fs");
	const { join } = await import("node:path");
	const { memberSessionFile } = __load3;
	const { paths, team } = freshProject("session-ns5");
	const legacy = join(paths.sessions, "a.2.jsonl");
// Only `a` exists, and this old path is what it registered when it rehired itself into generation 2 (retired.a = 1).
	hireMembers(team, paths, [{ name: "a", codename: "甲", role: "worker", department: "" }]);
	fireMembers(team, paths, ["a"]);
	const second = hireMembers(team, paths, [{ name: "a", codename: "甲", role: "worker", department: "" }])[0];
	expect(second!.generation === 2 && team.retired?.a === 1, `代次与 retired 应为 2/1，实际 ${second!.generation}/${team.retired?.a}`).toBeTruthy();
	writeFileSync(legacy, '{"type":"session","note":"a-gen2"}\n');
	saveTeam(paths, team);
	const disk = loadTeam(paths);
	expect(disk.members.a!.sessionFile, `已登记过旧路径就该沿用，实际 ${disk.members.a!.sessionFile}`).toBe(legacy);
	const reread = memberSessionFile(paths, disk, "a", 2, disk.members.a!.sessionFile);
	expect(reread, `花名册登记过的旧路径必须继续读，实际 ${reread}`).toBe(legacy);
	expect(existsSync(legacy) && readFileSync(legacy, "utf8").includes("a-gen2"), "旧会话文件必须仍可读到").toBeTruthy();
	expect(!existsSync(join(paths.sessions, "a", "2.jsonl")), "已绑定的旧路径不该再另建分目录文件").toBeTruthy();
});

it("会话文件：只有 a 时第 2 代继续读旧扁平文件（既有团队不丢历史）", async () => {
	const { existsSync } = await import("node:fs");
	const { join } = await import("node:path");
	const { paths, team } = freshProject("session-ns3");
	hireMembers(team, paths, [{ name: "a", codename: "甲", role: "worker", department: "" }]);
	fireMembers(team, paths, ["a"]);
	const second = hireMembers(team, paths, [{ name: "a", codename: "甲", role: "worker", department: "" }])[0];
	saveTeam(paths, team);
	const disk = loadTeam(paths);
	expect(disk.members.a!.sessionFile, "落盘再读回路径不应漂移").toBe(second!.sessionFile);
	expect(disk.members.a!.sessionFile, `应沿用旧扁平路径，实际 ${disk.members.a!.sessionFile}`).toBe(join(paths.sessions, "a.2.jsonl"));
	expect(!existsSync(join(paths.sessions, "a", "2.jsonl")), "归属可证明时不该另建分目录文件").toBeTruthy();
});

// ---- ledger lookup under the per-member directory layout (ticket t-20261201141501-1fd853a31322) ----
// The member side's `get_task` reads `.pi/steward/assigned-tasks.json` via the `stewardRoot` in the spawn frame.
// The foreground must deliver it explicitly; if it is missing, the fallback may only derive it from the shape of the sessionFile layout (no reading contents, no guessing levels):
// flat `sessions/<name>.jsonl` / `sessions/<name>.<generation>.jsonl` needs two levels up to reach `.pi/steward`,
// the per-member `sessions/<name>/<generation>.jsonl` needs three, or it resolves to `.pi/steward/sessions`.
it("会话文件：分目录布局下成员仍能定位到真实账本（stewardRoot 下发 + 回退按布局推导）", async () => {
	const { existsSync, writeFileSync } = await import("node:fs");
	const { join } = await import("node:path");
	const { resolveStewardRoot } = __load4;
	const { RackPool } = hostModule;
	const { dir, paths, team } = freshProject("session-ns6");
// Build the per-member layout: member `a.2` exists first, so rehiring `a` into generation 2 must yield to sessions/a/2.jsonl.
	hireMembers(team, paths, [{ name: "a.2", codename: "点甲", role: "worker", department: "" }]);
	hireMembers(team, paths, [{ name: "a", codename: "甲", role: "worker", department: "" }]);
	fireMembers(team, paths, ["a"]);
	const second = hireMembers(team, paths, [{ name: "a", codename: "甲", role: "worker", department: "" }])[0];
	saveTeam(paths, team);
	const memberFile = loadTeam(paths).members.a!.sessionFile;
	expect(second!.generation, `重招代次应为 2，实际 ${second!.generation}`).toBe(2);
	expect(memberFile.endsWith(join("a", "2.jsonl")), `a 的第 2 代应进分目录布局，实际 ${memberFile}`).toBeTruthy();
// 1) Without stewardRoot from the foreground, the fallback must derive the real .pi/steward from the layout shape.
	const derived = resolveStewardRoot({ sessionFile: memberFile, cwd: dir });
	expect(derived, `分目录布局回退推导应为 ${paths.root}，实际 ${derived}`).toBe(paths.root);
	expect(join(derived, "assigned-tasks.json"), `推导出的账本路径应指向真实账本，实际 ${join(derived, "assigned-tasks.json")}`).toBe(paths.assignedTasks);
// 2) Flat layouts (generation 1, and generation 2 keeping the old naming) still resolve to the same directory — no regression.
	expect(resolveStewardRoot({ sessionFile: join(paths.sessions, "a.jsonl"), cwd: dir }), "扁平第 1 代回退推导错").toBe(paths.root);
	expect(resolveStewardRoot({ sessionFile: join(paths.sessions, "a.2.jsonl"), cwd: dir }), "扁平第 2 代回退推导错").toBe(paths.root);
// 3) An explicitly delivered stewardRoot wins, and is really sent to the member side in the spawn frame.
	expect(resolveStewardRoot({ stewardRoot: paths.root, sessionFile: memberFile, cwd: dir }), "显式 stewardRoot 应优先").toBe(paths.root);
	const pool = new RackPool({ cwd: dir, rackSize: 1, sessionsDir: paths.sessions, stewardRoot: paths.root });
	try {
		pool.bindRole("a", "worker", "你是工人", {
			codename: "甲",
			up: "boss",
			generation: 2,
		} as unknown as Parameters<typeof pool.bindRole>[3]);
		pool.bindSession("a", memberFile);
// `rackFor` / `spawned` are private fields of RackPool/RackProcess: assert structurally rather than widening production visibility.
		const rack = (pool as unknown as { rackFor(name: string): RackProcess }).rackFor("a");
		const frames: Array<Record<string, unknown>> = [];
		rack.send = (cmd) => {
			frames.push(cmd);
			return Promise.resolve({ ok: true });
		};
// Fake "already spawned" to avoid starting a real child process; only the frame contents matter here.
		(rack as unknown as { spawned: Set<string> }).spawned.add("a");
		rack.rememberSession("a", memberFile);
		await rack.setDir("a", undefined);
		const frame = frames.at(-1)!;
		expect(frame.type === "cwd" && frame.name === "a", `应发出成员 a 的帧：${JSON.stringify(frames)}`).toBeTruthy();
		expect(frame.sessionFile, `帧里要带分目录 sessionFile，实际 ${frame.sessionFile}`).toBe(memberFile);
		expect(frame.stewardRoot, `帧里必须下发 stewardRoot=${paths.root}，实际 ${frame.stewardRoot}`).toBe(paths.root);
		expect(existsSync(paths.root), "账本目录应真实存在").toBeTruthy();
// 4) The real ledger lives in the derived directory: after writing one record, both paths must hit the same file.
	writeFileSync(paths.assignedTasks, `${JSON.stringify({ version: 1, tasks: [{ taskId: "t-probe", target: "a", state: "active", text: "分目录账本探针" }] })}\n`);
	expect(existsSync(join(derived, "assigned-tasks.json")), `推导出的账本必须存在，实际 ${join(derived, "assigned-tasks.json")}`).toBeTruthy();
	expect(join(derived, "assigned-tasks.json"), "推导出的账本路径必须与真实账本一致").toBe(paths.assignedTasks);
	} finally {
		pool.shutdown();
	}
});

// ---- session-path ownership after a recall (ticket t-20261201173852-7db024992f94) ----
// `restoreMember()` inherits the sessionFile from the fire moment (old flat layout) verbatim, while a restart goes through
// `loadTeam()` → `normalizeSessionFiles()`, which recomputes ownership from the current roster. The recall round must recompute once with that same rule,
// otherwise history written in the restore round lands in the old flat file while the restart points at the per-member directory (the two rounds read and write different places).
// This only verifies "current-round binding == binding after restart"; it does not move old files and does not guess ownership from content.
const recallMember = (
	name: string,
	codename: string,
	generation: number,
	sessionFile: string,
	department = "",
): Member => ({
	name,
	codename,
	role: "worker",
	department,
	hiredAt: "2026-12-01T00:00:00.000Z",
	generation,
	sessionFile,
});
const seedRecallTeam = async (
	paths: StewardPaths,
	dir: string,
	recalls: Array<Record<string, unknown>>,
	members: Record<string, Member> = {},
	departments: Department[] = [],
) => {
	const { writeFileSync } = await import("node:fs");
	writeFileSync(paths.team, JSON.stringify({ version: 1, root: dir, revision: 1, members, departments, recalls }, null, 2));
};

it("会话文件：旧扁平归属冲突时，召回当轮绑定与重启后一致且不落在冲突文件上", async () => {
	const { existsSync, readFileSync, writeFileSync } = await import("node:fs");
	const { join } = await import("node:path");
	const { StewardRuntime } = runtimeModule;
	const { dir, paths } = freshProject("session-recall");
	const clash = join(paths.sessions, "a.2.jsonl");
	const sentinel = '{"type":"session","note":"ONLY-A-GEN2-HISTORY"}\n';
	writeFileSync(clash, sentinel);
	const now = Date.now();
// Legacy data: the recall entry records generation 2 of a at the old flat sessions/a.2.jsonl, while the roster already has member
// a.2 (whose natural generation-1 path is that very same file) → ownership is no longer provable, so the recall round must yield to the per-member layout.
	await seedRecallTeam(paths, dir, [
		{ name: "a", member: recallMember("a", "甲", 2, clash), firedAt: now, deadline: now + 30 * 60 * 1000, reason: "fire" },
	], { "a.2": recallMember("a.2", "点甲", 1, clash) });
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	try {
		const recalled = await runtime.recall("a");
		expect(recalled.ok, `召回应成功：${recalled.message}`).toBeTruthy();
		const bind = runtime.pool.sessionOf("a")!;
		const restart = loadTeam(paths).members.a?.sessionFile;
		expect(bind, `召回当轮绑定必须与重启后一致：${bind} vs ${restart}`).toBe(restart);
		expect(bind, `归属不可证明就不能绑到冲突文件，实际 ${bind}`).not.toBe(clash);
		expect(bind.endsWith(join("a", "2.jsonl")), `a 的第 2 代应进分目录布局，实际 ${bind}`).toBeTruthy();
		expect(loadTeam(paths).members["a.2"]!.sessionFile, `a.2 应独占分目录路径，实际 ${loadTeam(paths).members["a.2"]!.sessionFile}`).toBe(join(paths.sessions, "a.2", "1.jsonl"));
		expect(readFileSync(clash, "utf8"), "召回不得改写旧扁平文件").toBe(sentinel);
		expect(existsSync(clash), "旧文件必须原处保留，不迁移不删除").toBeTruthy();
	} finally {
		runtime.stop();
	}
});

it("会话文件：无冲突时召回后仍用旧扁平路径，并读得到召回前写的历史", async () => {
	const { existsSync, readFileSync, writeFileSync } = await import("node:fs");
	const { join } = await import("node:path");
	const { StewardRuntime } = runtimeModule;
	const { dir, paths } = freshProject("session-recall-keep");
	const legacy = join(paths.sessions, "a.jsonl");
	const sentinel = '{"type":"session","note":"BEFORE-FIRE"}\n';
	writeFileSync(legacy, sentinel);
	await seedRecallTeam(paths, dir, [], { a: recallMember("a", "甲", 1, legacy) });
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	try {
		runtime.start();
		const fired = await runtime.fire(["a"]);
		expect(fired.ok, `fire 应成功：${fired.message}`).toBeTruthy();
		const recalled = await runtime.recall("a");
		expect(recalled.ok, `召回应成功：${recalled.message}`).toBeTruthy();
		const bind = runtime.pool.sessionOf("a")!;
		expect(bind, `无冲突时召回后仍用旧扁平路径，实际 ${bind}`).toBe(legacy);
		expect(bind, `落盘路径应与绑定一致，实际 ${loadTeam(paths).members.a!.sessionFile}`).toBe(loadTeam(paths).members.a!.sessionFile);
		expect(readFileSync(legacy, "utf8"), "旧会话文件必须逐字节原样保留").toBe(sentinel);
		expect(!existsSync(join(paths.sessions, "a", "1.jsonl")), "归属可证明时不该另建分目录文件").toBeTruthy();
	} finally {
		runtime.stop();
	}
});

it("会话文件：召回不搬迁、不按文件内容猜归属（冲突文件原处保留）", async () => {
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
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	try {
		const recalled = await runtime.recall("a");
		expect(recalled.ok, `召回应成功：${recalled.message}`).toBeTruthy();
		expect(existsSync(clash) && readFileSync(clash, "utf8") === sentinel, "旧扁平文件必须原处保留、内容不被改写").toBeTruthy();
		const bind = runtime.pool.sessionOf("a")!;
		expect(bind, `冲突文件不能被任一成员占用，实际 ${bind}`).not.toBe(clash);
		expect(!existsSync(bind) || readFileSync(bind, "utf8") === "", `新分目录文件不该带着别人的历史，实际 ${bind}`).toBeTruthy();
	} finally {
		runtime.stop();
	}
});

it("会话文件：部门召回整批恢复后每个成员的绑定与重启后一致", async () => {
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
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	try {
		const recalled = await runtime.recall("ops", { department: true });
		expect(recalled.ok, `部门召回应成功：${recalled.message}`).toBeTruthy();
		const disk = loadTeam(paths);
		for (const name of ["b", "b.2"]) {
			const bind = runtime.pool.sessionOf(name)!;
			expect(bind, `${name} 的当轮绑定必须与重启后一致：${bind} vs ${disk.members[name]!.sessionFile}`).toBe(disk.members[name]!.sessionFile);
			expect(bind, `${name} 不能绑到冲突文件，实际 ${bind}`).not.toBe(clash);
		}
		expect(runtime.pool.sessionOf("b"), "同批两个成员不能共用一个 session 文件").not.toBe(runtime.pool.sessionOf("b.2"));
	} finally {
		runtime.stop();
	}
});

it("会话文件：分目录路径 sessions/a/2.jsonl 不误判为占用数字成员 2 的扁平路径，且成员名 sessions 回退推导正确", async () => {
	const { writeFileSync } = await import("node:fs");
	const { join } = await import("node:path");
	const { resolveStewardRoot } = __load4;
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
	expect(loaded.members["2"]!.sessionFile, `成员 2 不应被 sessions/a/2.jsonl 误伤，实际 ${loaded.members["2"]!.sessionFile}`).toBe(numFlat);
	expect(loaded.members.a!.sessionFile, `成员 a 保持分目录路径，实际 ${loaded.members.a!.sessionFile}`).toBe(aCanonical);
	expect(resolveStewardRoot({ sessionFile: join(paths.sessions, "sessions", "1.jsonl"), cwd: dir }), "成员名恰好为 sessions 时分目录回退仍应指回 stewardRoot").toBe(paths.root);
});

it("hire reason：英文与 zh 原文并出，审批弹窗按语种取；英文句内不留中文逗号", async () => {
	const cjk = /[\u4e00-\u9fff]/;
	const mk = (n: number): Team => {
		const team: Team = { version: 1, createdAt: "", root: "/tmp", departments: [], members: {} };
		for (let i = 0; i < n; i++) {
			const name = `m${i}`;
			team.members[name] = { name, codename: name, role: "worker", department: "d", hiredAt: "", sessionFile: "", generation: 1 };
		}
		return team;
	};
	const verdict = evaluateHire(mk(11), DEFAULT_CONFIG, 4);
	expect(verdict.needsApproval, `11 人招 4 人应审批：${verdict.reason}`).toBe(true);
	expect(cjk.test(verdict.reason), `英文 reason 不得含中文：${verdict.reason}`).toBe(false);
	expect(/，/.test(verdict.reason), `英文 reason 不得留中文逗号：${verdict.reason}`).toBe(false);
	expect(verdict.reason.includes("approval threshold 4 people"), `英文 reason 应写审批门槛：${verdict.reason}`).toBe(true);
	expect(verdict.reasonZh.includes("审批门槛 4 人"), `zh 原文应写审批门槛：${verdict.reasonZh}`).toBe(true);
	expect(verdict.reasonZh.includes("审批门槛 4 人（增幅 30%）"), `zh 原文应保留 e594474 的阈值文案：${verdict.reasonZh}`).toBe(true);
	const smallGrowth = evaluateHire(mk(11), DEFAULT_CONFIG, 2);
	expect(smallGrowth.needsApproval, `11 人招 2 人应免审：${smallGrowth.reason}`).toBe(false);
	expect(/，/.test(smallGrowth.reason), `英文 small growth 不得留中文逗号：${smallGrowth.reason}`).toBe(false);
	expect(smallGrowth.reasonZh.includes("，") && smallGrowth.reasonZh.includes("审批门槛 4 人（增幅 30%）"), `zh small growth 应逐字保留 e594474 中文逗号与阈值：${smallGrowth.reasonZh}`).toBe(true);
	const zero = evaluateHire(mk(10), { ...DEFAULT_CONFIG, growthApprovalThreshold: 0 }, 1);
	expect(zero.reasonZh, `0 档 zh 原文应逐字保留：${zero.reasonZh}`).toBe("batch 1: 审批门槛 1 人（增幅阈值 0%，按最小批次 1 执行）, +10%");

// Approval-popup consumer side: the same request takes reasonZh for zh and reason for en (breaking either branch goes red).
	const { hireApprovalDialog } = await import("../../src/tui/dialog.ts");
	const request = {
		id: "hire-reason-lang",
		kind: "hire" as const,
		status: "pending" as const,
		requestedAt: 0,
		first: false,
		reason: verdict.reason,
		reasonZh: verdict.reasonZh,
		members: [{ name: "w1", role: "worker" as const, department: "" }],
	};
	const titles: string[] = [];
	const ctx = { hasUI: true, ui: { select: async (title: string) => { titles.push(title); return undefined; } } } as unknown as Parameters<typeof hireApprovalDialog>[0];
	await hireApprovalDialog(ctx, request, new AbortController().signal, "zh");
	await hireApprovalDialog(ctx, request, new AbortController().signal, "en");
	expect(titles[0]?.includes(verdict.reasonZh), `zh 弹窗应取 reasonZh：${titles[0]}`).toBe(true);
	expect(titles[1]?.includes(verdict.reason), `en 弹窗应取 reason：${titles[1]}`).toBe(true);
	expect(titles[0]?.includes(verdict.reason), `zh 弹窗不得把英文 reason 也渲一遍：${titles[0]}`).toBe(false);
});
