import { expect, it } from "vitest";
import type { RackProcess } from "../../src/rack/host.ts";
import type { StewardPaths } from "../../src/project/paths.ts";
import type { Department, Member, Team } from "../../src/team/types.ts";
import * as __load1 from "../../src/project/config.ts";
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
it("codename: role names are refused", () => {
	for (const bad of ["docs", "worker", "fixer", "Dev", "docs-bot", "tester2", "文档", "主管"]) {
		let threw = false;
		try {
			assertCodename(bad, "x");
		} catch (error) {
			threw = /role name/.test((error as Error).message);
		}
		expect(threw, `${bad} should be refused`).toBeTruthy();
	}
});

it("codename: human names pass + empty values fall back", () => {
	expect(assertCodename("阿岩", "w1"), "a Chinese name should pass").toBe("阿岩");
	expect(assertCodename("老陈", "w1"), "a Chinese name should pass").toBe("老陈");
	expect(assertCodename("Ada", "w1"), "an English name should pass").toBe("Ada");
	expect(assertCodename("", "w1"), "an empty value must fall back to name").toBe("w1");
	expect(assertCodename(undefined, "w2"), "undefined must fall back to name").toBe("w2");
});

// ---- batch hiring ----
it("batch hire: 3 members are persisted at once, codename stays independent of name", () => {
	const { paths, team } = freshProject("hire");
	const hired = hireMembers(team, paths, [
		{ name: "w1", codename: "阿岩", role: "worker", department: "repair" },
		{ name: "rev", codename: "小满", role: "reviewer", department: "repair" },
		{ name: "plan", codename: "老陈", role: "reviewer", department: "repair" },
	]);
	saveTeam(paths, team);
	const back = loadTeam(paths);
	expect(hired.length, `should hire 3, got ${hired.length}`).toBe(3);
	expect(Object.keys(back.members).length, "team.json should hold 3 members").toBe(3);
	expect(back.members.w1!.codename, "codename was not persisted").toBe("阿岩");
	expect(back.members.rev!.role, "role was not persisted").toBe("reviewer");
	expect(findCodename(back, "小满"), "codename lookup failed").toBe("rev");
	expect(back.departments.length, "the same department name must not create two departments").toBe(1);
});

it("batch hire: a duplicate codename keeps the whole batch off disk", () => {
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
	expect(/is taken by a1/.test(threw), `a codename clash should be reported, got: ${threw || "(no error)"}`).toBeTruthy();
	expect(Object.keys(team.members).length, "a failed batch must persist nobody").toBe(0);
});

it("batch hire: a codename still inside the suspension window counts as taken (same-name rehire excepted)", () => {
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
	expect(/held by suspended member w1/.test(threw), `a suspended member should block the same codename, got: ${threw || "(no error)"}`).toBeTruthy();
	expect(!team.members.w2, "w2 must not be persisted when refused").toBeTruthy();
	expect(Object.keys(team.members).length, "the roster should still be empty after the whole batch is refused").toBe(0);
// Same-name rehire is not a conflict: this slot naturally drops the stale recall entry and switches to a new generation.
	const rehired = hireMembers(team, paths, [{ name: "w1", codename: "阿岩", role: "worker", department: "d" }])[0];
	expect(rehired!.generation, `a same-name rehire should be generation 2, got ${rehired!.generation}`).toBe(2);
	expect(!team.recalls?.some((entry) => entry.name === "w1"), "a same-name rehire should drop the stale recall entry").toBeTruthy();
});

it("batch hire: the codename is reusable once the suspension window has expired", () => {
	const { paths, team } = freshProject("dupc-recall-expired");
	hireMembers(team, paths, [{ name: "w1", codename: "阿岩", role: "worker", department: "d" }]);
	const member = team.members.w1!;
	fireMembers(team, paths, ["w1"]);
	teamModule.addRecall(team, member, "fire", { now: Date.now() - 31 * 60 * 1000 });
	const hired = hireMembers(team, paths, [{ name: "w2", codename: "阿岩", role: "worker", department: "d" }]);
	expect(hired.length === 1 && team.members.w2!.codename === "阿岩", "an expired record must no longer block a new hire").toBeTruthy();
});

it("batch fire: 3 members are fired at once", () => {
	const { paths, team } = freshProject("fire");
	hireMembers(team, paths, [
		{ name: "a", codename: "甲", role: "worker", department: "d" },
		{ name: "b", codename: "乙", role: "worker", department: "d" },
		{ name: "c", codename: "丙", role: "worker", department: "d" },
	]);
	fireMembers(team, paths, ["a", "b", "c"]);
	expect(Object.keys(team.members).length, "everyone should be fired").toBe(0);
// The department stays but the manager seat is empty: dissolving is boss's explicit decision (/steward dept, later suspend),
// so firing someone must not delete the department as a side effect, which would turn "re-appointing a manager" into silently creating a new one.
	expect(team.departments.length, "the department should stay (waiting for a new manager or dissolution)").toBe(1);
	expect(team.departments[0]!.manager, "with everyone gone the manager seat should be vacant").toBe("");
	expect(team.departments[0]!.members.length, "the department member index should be emptied").toBe(0);
});

it("batch fire: one unknown name in the list leaves the whole batch untouched", () => {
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
	expect(threw, "it should throw").toBeTruthy();
	expect(Object.keys(team.members).length, "nobody should be fired on failure").toBe(2);
});

// ---- batch threshold ----
it("batch approval: an existing team hiring up to 10 members joins directly, and from 10 on approvals follow 30% rounded up", async () => {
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
	expect(evaluateHire(mk(3), strict, 6).smallQuota, "hiring 3 into 9 should still skip approval").toBeTruthy();
	expect(evaluateHire(mk(3), DEFAULT_CONFIG, 7).needsApproval, "hiring 7 from 3 (reaching 10 and ≥ ceil(3×30%)=1) should go through approval").toBeTruthy();
	expect(evaluateHire(mk(10), DEFAULT_CONFIG, 2).smallQuota, "hiring 2 at 10 (< ceil(10×30%)=3) should join without approval").toBeTruthy();
	expect(evaluateHire(mk(10), DEFAULT_CONFIG, 3).needsApproval, "hiring 3 at 10 (≥ ceil(10×30%)=3) should require approval").toBeTruthy();
	expect(evaluateHire(mk(11), DEFAULT_CONFIG, 3).smallQuota, "hiring 3 at 11 (< ceil(11×30%)=4) should join without approval").toBeTruthy();
	expect(evaluateHire(mk(11), DEFAULT_CONFIG, 4).needsApproval, "hiring 4 at 11 (≥ ceil(11×30%)=4) should require approval").toBeTruthy();

// Configurable hireApprovalMinSize: moving the approval start to 6 or 15 is judged by the new threshold
	const min6 = { ...DEFAULT_CONFIG, hireApprovalMinSize: 6 };
	expect(evaluateHire(mk(3), min6, 2).smallQuota, "with the threshold at 6, 3->5 (<6) still skips approval").toBe(true);
	expect(evaluateHire(mk(3), min6, 3).needsApproval, "with the threshold at 6, 3->6 (>=6 and batch=3 >= ceil(3*0.3)=1) should require approval").toBe(true);
	const min15 = { ...DEFAULT_CONFIG, hireApprovalMinSize: 15 };
	expect(evaluateHire(mk(10), min15, 4).smallQuota, "with the threshold at 15, 10->14 (<15) joins without approval").toBe(true);
	expect(evaluateHire(mk(10), min15, 5).needsApproval, "with the threshold at 15, 10->15 (>=15 and batch=5 >= ceil(10*0.3)=3) should require approval").toBe(true);

// ---- decimal exactness of the threshold judgement ----
// The old `toPrecision(12)` flattened 3.000000000001 into 3, undercounting the gate by one person.
	const tiny = 0.3000000000001;
	expect(approvalBatchThreshold(10, tiny), `10×0.3000000000001 should round up to 4, got ${approvalBatchThreshold(10, tiny)}`).toBe(4);
	expect(evaluateHire(mk(10), cfg(tiny), 3).needsApproval, `3 is below the threshold of 4 so it should skip approval, got: ${evaluateHire(mk(10), cfg(tiny), 3).reason}`).toBe(false);
	expect(evaluateHire(mk(10), cfg(tiny), 4).needsApproval, `4 reaches the threshold so it should require approval, got: ${evaluateHire(mk(10), cfg(tiny), 4).reason}`).toBe(true);
	expect(evaluateHire(mk(10), cfg(tiny), 4).reason.includes("approval threshold 4 people"), `the threshold wording should print 4: ${evaluateHire(mk(10), cfg(tiny), 4).reason}`).toBeTruthy();

// `11×0.36363636363636365 = 4.00000000000000015…`: 4/11 is strictly below that threshold, so the gate must be 5 people.
// Double division (`batch/current >= g`) rounds 4 up to a pass — this pins down that it must never fall back to float comparison.
	const longRatio = 0.36363636363636365;
	expect(approvalBatchThreshold(11, longRatio), `11×0.36363636363636365 should round up to 5, got ${approvalBatchThreshold(11, longRatio)}`).toBe(5);
	expect(evaluateHire(mk(11), cfg(longRatio), 4).needsApproval, `4 is below the threshold of 5 so it should skip approval, got: ${evaluateHire(mk(11), cfg(longRatio), 4).reason}`).toBe(false);
	expect(evaluateHire(mk(11), cfg(longRatio), 5).needsApproval, `5 reaches the threshold so it should require approval, got: ${evaluateHire(mk(11), cfg(longRatio), 5).reason}`).toBe(true);
	expect(evaluateHire(mk(11), cfg(longRatio), 5).reason.includes("approval threshold 5 people"), `the threshold wording should print 5: ${evaluateHire(mk(11), cfg(longRatio), 5).reason}`).toBeTruthy();

// Control case: ordinary percentages must not be broken by the exactness fix.
	expect(approvalBatchThreshold(25, 0.28), `25×28% should round up to 7, got ${approvalBatchThreshold(25, 0.28)}`).toBe(7);
	expect(evaluateHire(mk(25), cfg(0.28, 40), 6).needsApproval, `hiring 6 at 25 should skip approval, got: ${evaluateHire(mk(25), cfg(0.28, 40), 6).reason}`).toBe(false);
	expect(evaluateHire(mk(25), cfg(0.28, 40), 7).needsApproval, `hiring 7 at 25 should require approval, got: ${evaluateHire(mk(25), cfg(0.28, 40), 7).reason}`).toBe(true);

// Naive-ceil regression guard: `100×0.07` is `7.000000000000001` in double, and must not be pushed up to 8.
	expect(approvalBatchThreshold(100, 0.07), `100×7% should round up to 7 (naive ceil gives 8), got ${approvalBatchThreshold(100, 0.07)}`).toBe(7);
	expect(evaluateHire(mk(100), cfg(0.07, 200), 6).needsApproval, `hiring 6 at 100 should skip approval, got: ${evaluateHire(mk(100), cfg(0.07, 200), 6).reason}`).toBe(false);

// Zero tier: the gate runs as a minimum batch of 1, but `ceil(10×0%)=0 ≠ 1`, so that formula must not be printed.
	expect(approvalBatchThreshold(10, 0), `a 0 growth threshold should fall back to the minimum batch of 1, got ${approvalBatchThreshold(10, 0)}`).toBe(1);
	const zeroVerdict = evaluateHire(mk(10), cfg(0), 1);
	expect(zeroVerdict.needsApproval, `at tier 0, hiring 1 into 10 should require approval, got: ${zeroVerdict.reason}`).toBe(true);
	expect(zeroVerdict.reason.includes("approval threshold 1 person"), `the tier-0 wording should say it runs on the minimum batch of 1: ${zeroVerdict.reason}`).toBeTruthy();
	expect(!zeroVerdict.reason.includes("ceil(10×0%)"), `the tier-0 wording should not print the invalid formula ceil(10×0%): ${zeroVerdict.reason}`).toBeTruthy();

// Copy precision: the threshold percentage prints exactly from the configured decimal literal; the `Math.round` version turned 30.1% into 30%.
	const p301 = evaluateHire(mk(10), cfg(0.301), 4);
	expect(p301.reason.includes("30.1%"), `0.301 should print as 30.1%: ${p301.reason}`).toBeTruthy();
	const pTiny = evaluateHire(mk(10), cfg(tiny), 4);
	expect(pTiny.reason.includes("30.00000000001%"), `0.3000000000001 should print exactly as 30.00000000001%: ${pTiny.reason}`).toBeTruthy();
	const pPlain = evaluateHire(mk(10), cfg(0.3), 3);
	expect(pPlain.reason.includes("30%") && !pPlain.reason.includes("30.0%"), `0.3 should print as 30% not 30.0%: ${pPlain.reason}`).toBeTruthy();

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
		console.log(`      threshold sample c=${c} g=${g} b=${b} → thr=${approvalBatchThreshold(c, g)} · ${evaluateHire(mk(c), cfg(g, max), b).reason}`);
	}
});

it("batch approval: even hiring 3 into an empty team requires approval (the initial team needs the user's nod)", () => {
	const team: Team = { version: 1, createdAt: "", root: "/tmp", departments: [], members: {} };
	const verdict = evaluateHire(team, DEFAULT_CONFIG, 3);
	expect(verdict.allowed, `the first batch on an empty team should be allowed (it just needs approval): ${verdict.reason}`).toBeTruthy();
	expect(verdict.needsApproval, `the initial team must raise a prompt for the user to agree: ${verdict.reason}`).toBeTruthy();
	expect(!verdict.smallQuota, "the initial team is not a small quota and must not self-approve on timeout").toBeTruthy();
});

it("batch approval: a batch over the hard cap is refused entirely", () => {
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
	expect(!verdict.allowed, "over the cap it should be refused outright").toBeTruthy();
});

it("model tiers: config parses roleModels/roleThinking, and resolveConfiguredModel supports suffixes, credential checks and fallback warnings", async () => {
	
	const { pickConfig } = __load1;
	const { resolveConfiguredModel, resolveMemberModelConfig } = __load2;

	const cfg = pickConfig(
		{
			roleModels: { worker: "openai/gpt-5-mini:low", reviewer: "anthropic/claude-opus-4-5", boss: "ignored", manager: "   " },
			roleThinking: { worker: "low", manager: "high", reviewer: "invalid-level" },
		},
		"config.json",
	);
	expect(cfg.roleModels?.worker === "openai/gpt-5-mini:low" && cfg.roleModels?.reviewer === "anthropic/claude-opus-4-5", `valid roleModels should be kept: ${JSON.stringify(cfg.roleModels)}`).toBeTruthy();
	expect(!cfg.roleModels?.manager && !("boss" in (cfg.roleModels ?? {})), "blank entries and the boss role should be ignored").toBeTruthy();
	expect(cfg.roleThinking?.worker === "low" && cfg.roleThinking?.manager === "high" && !cfg.roleThinking?.reviewer, `invalid thinkingLevel should be dropped: ${JSON.stringify(cfg.roleThinking)}`).toBeTruthy();

	const overridden = resolveMemberModelConfig({ role: "worker", model: "openai/gpt-5.4", thinkingLevel: "high" }, cfg);
	expect(overridden.model === "openai/gpt-5.4" && overridden.thinkingLevel === "high", "a per-member config should override the role default").toBeTruthy();
	const inherited = resolveMemberModelConfig({ role: "worker" }, cfg);
	expect(inherited.model === "openai/gpt-5-mini:low" && inherited.thinkingLevel === "low", "when unset it should inherit the role default").toBeTruthy();

	const catalog = [
		{ provider: "openai", id: "gpt-5-mini" },
		{ provider: "openrouter", id: "qwen/qwen3-coder:exacto" },
		{ provider: "magpie", id: "group/general" },
		{ provider: "anthropic", id: "claude-opus-4-5" },
	];
	const auth = (provider: string) => provider === "openai" || provider === "openrouter" || provider === "magpie";

	const withSuffix = resolveConfiguredModel("openai/gpt-5-mini:low", undefined, catalog, auth);
	expect(withSuffix.model?.id === "gpt-5-mini" && withSuffix.thinkingLevel === "low" && !withSuffix.warning, `the :low suffix should be split off: ${JSON.stringify(withSuffix)}`).toBeTruthy();

	const explicitWins = resolveConfiguredModel("openai/gpt-5-mini:low", "high", catalog, auth);
	expect(explicitWins.thinkingLevel, "an explicit thinkingLevel should override the string suffix").toBe("high");

	const colonModel = resolveConfiguredModel("openrouter/qwen/qwen3-coder:exacto", undefined, catalog, auth);
	expect(colonModel.model?.id === "qwen/qwen3-coder:exacto" && !colonModel.warning, "a model id containing a colon must not be mis-split").toBeTruthy();

	const slashWithProvider = resolveConfiguredModel("magpie/group/general", undefined, catalog, auth);
	expect(slashWithProvider.model?.provider === "magpie" && slashWithProvider.model?.id === "group/general" && !slashWithProvider.warning, "a provider/slash model id should match exactly").toBeTruthy();

	const bareSlashModel = resolveConfiguredModel("group/general:high", undefined, catalog, auth);
	expect(bareSlashModel.model?.provider === "magpie" && bareSlashModel.model?.id === "group/general" && bareSlashModel.thinkingLevel === "high" && !bareSlashModel.warning, `a slash model id without a provider should also fall back and keep the suffix: ${JSON.stringify(bareSlashModel)}`).toBeTruthy();

	const noAuth = resolveConfiguredModel("anthropic/claude-opus-4-5", "high", catalog, auth);
	expect(!noAuth.model && noAuth.thinkingLevel === "high" && /no provider credentials/.test(noAuth.warning ?? ""), `missing credentials should fall back to the default and warn: ${JSON.stringify(noAuth)}`).toBeTruthy();
// Legacy-compat surface: with an explicit lang="zh" the warning copy is byte-identical to the pre-migration Chinese.
	const noAuthZh = resolveConfiguredModel("anthropic/claude-opus-4-5", "high", catalog, auth, "zh");
	expect(
		!noAuthZh.model &&
			noAuthZh.warning === "模型配置回退：模型「anthropic/claude-opus-4-5」缺少 provider 凭证，已改用 Pi 默认模型。",
		`with lang=zh the legacy Chinese warning should be preserved verbatim: ${JSON.stringify(noAuthZh)}`,
	).toBeTruthy();

	const missing = resolveConfiguredModel("unknown/foo-bar:minimal", undefined, catalog, auth);
	expect(!missing.model && missing.thinkingLevel === "minimal" && /not found/.test(missing.warning ?? ""), `a miss should fall back to the default and warn: ${JSON.stringify(missing)}`).toBeTruthy();
	const missingZh = resolveConfiguredModel("unknown/foo-bar:minimal", undefined, catalog, auth, "zh");
	expect(
		missingZh.warning === "模型配置回退：未找到模型「unknown/foo-bar:minimal」，已改用 Pi 默认模型。",
		`with lang=zh the legacy Chinese warning should be preserved verbatim: ${JSON.stringify(missingZh)}`,
	).toBeTruthy();
});

it("model tiers: hire persists a per-member model/thinkingLevel and refuses an invalid thinkingLevel", () => {
	const { paths, team } = freshProject("hire-model");
	const hired = hireMembers(team, paths, [
		{ name: "w1", codename: "阿岩", role: "worker", department: "core", model: "openai/gpt-5-mini", thinkingLevel: "low" },
	]);
	saveTeam(paths, team);
	expect(hired[0]?.model === "openai/gpt-5-mini" && hired[0]?.thinkingLevel === "low", "a hired member should store model and thinkingLevel").toBeTruthy();
	const reloaded = loadTeam(paths);
	expect(reloaded.members.w1?.model === "openai/gpt-5-mini" && reloaded.members.w1?.thinkingLevel === "low", "model and thinkingLevel should survive a reload from disk").toBeTruthy();

	let threw = "";
	try {
// Deliberately inject an illegal thinkingLevel: route around the type first, and the whole batch must be rejected at runtime.
		hireMembers(reloaded, paths, [
			{ name: "w2", codename: "小满", role: "worker", department: "core", thinkingLevel: "turbo" },
		] as unknown as Parameters<typeof hireMembers>[2]);
	} catch (error) {
		threw = (error as Error).message;
	}
	expect(/thinkingLevel/.test(threw), `an invalid thinkingLevel should refuse the whole batch: ${threw}`).toBeTruthy();
});

it("config merge: ~/.pi/steward/config.json and the project config.json merge per field and per role, and the project can clear a global override", async () => {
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
		roleModels: { worker: "openai/gpt-5-mini", reviewer: "anthropic/claude-opus-4-5", manager: "openai/o3" },
		roleThinking: { worker: "low", reviewer: "high" },
	}));

// 1. With only a global config, the global config takes effect.
	const onlyGlobal = loadConfig(paths, globalFile);
	expect(onlyGlobal.rackSize === 8 && onlyGlobal.bossDelivery === "queue", `global scalar config should be inherited: ${JSON.stringify(onlyGlobal)}`).toBeTruthy();
	expect(onlyGlobal.roleModels?.worker === "openai/gpt-5-mini" && onlyGlobal.roleModels?.reviewer === "anthropic/claude-opus-4-5", "global roleModels should be inherited").toBeTruthy();

// 2. A project config overrides same-named scalars and single roles, keeps global roles it does not override, and "" / null clear a global role override.
	mkdirSync(paths.root, { recursive: true });
	writeFileSync(paths.config, JSON.stringify({
		bossDelivery: "auto",
		roleModels: { worker: "openai/gpt-5.4", manager: "" },
		roleThinking: { reviewer: null, manager: "medium" },
	}));
	const merged = loadConfig(paths, globalFile);
	expect(merged.rackSize, "a scalar the project does not write should keep the global value").toBe(8);
	expect(merged.bossDelivery, "the project scalar should override the global value").toBe("auto");
	expect(merged.roleModels?.worker, "the project role model should override the global value").toBe("openai/gpt-5.4");
	expect(merged.roleModels?.reviewer, "an unwritten role should keep the global value").toBe("anthropic/claude-opus-4-5");
	expect(!merged.roleModels?.manager, "an empty string in the project should clear the global override for that role").toBeTruthy();
	expect(merged.roleThinking?.worker === "low" && merged.roleThinking?.manager === "medium" && !merged.roleThinking?.reviewer, `roleThinking merge and null clearing produced a wrong result: ${JSON.stringify(merged.roleThinking)}`).toBeTruthy();

// 3. Follow boss's default-model priority: single member > merged role config > boss's current model.
	const bossDefault = { model: "anthropic/claude-sonnet-4-5", thinkingLevel: "high" as const };
	const followBoss = resolveMemberModelConfig({ role: "reviewer" }, { ...merged, roleModels: { worker: "openai/gpt-5.4" } }, bossDefault);
	expect(followBoss.model === "anthropic/claude-sonnet-4-5" && followBoss.thinkingLevel === "high", `a member without a role model should follow boss: ${JSON.stringify(followBoss)}`).toBeTruthy();
	const keepRole = resolveMemberModelConfig({ role: "worker" }, merged, bossDefault);
	expect(keepRole.model === "openai/gpt-5.4" && keepRole.thinkingLevel === "low", `a member with a role model should not be overridden by boss: ${JSON.stringify(keepRole)}`).toBeTruthy();
	const roleModelOnly = resolveMemberModelConfig({ role: "reviewer" }, merged, bossDefault);
	expect(roleModelOnly.model === "anthropic/claude-opus-4-5" && roleModelOnly.thinkingLevel === undefined, `with only a role model set, boss thinking strength must not be forced: ${JSON.stringify(roleModelOnly)}`).toBeTruthy();
});

it("config merge: an invalid project role value falls back to the upper valid value, while empty string/null still clears", async () => {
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
	expect(inherited.roleModels?.worker, `an invalid roleModels entry should fall back to the user value: ${JSON.stringify(inherited.roleModels)}`).toBe("provider/worker");
	expect(inherited.roleThinking?.worker, `an invalid roleThinking entry should fall back to the user value: ${JSON.stringify(inherited.roleThinking)}`).toBe("medium");
	expect(inherited.roleModels?.reviewer === "provider/reviewer" && inherited.roleThinking?.reviewer === "high", "roles the project does not write should keep inheriting from the user layer").toBeTruthy();
	expect(!inherited.roleModels?.manager && !inherited.roleThinking?.manager, "a role written in neither layer should stay missing").toBeTruthy();

// "" / null still mean an explicit clear; the fallback logic must not rescue them as invalid values.
	writeFileSync(paths.config, JSON.stringify({
		roleModels: { worker: "" },
		roleThinking: { worker: null },
	}));
	const cleared = loadConfig(paths, globalFile);
	expect(!cleared.roleModels?.worker && !cleared.roleThinking?.worker, `empty string/null should clear the role override: ${JSON.stringify(cleared)}`).toBeTruthy();
	expect(cleared.roleModels?.reviewer === "provider/reviewer" && cleared.roleThinking?.reviewer === "high", "clearing one role should not affect the others").toBeTruthy();
});

// ---- per-member directory & session filename uniqueness ----
// Generation 1 lives at `members/<name>/session.jsonl`, generation 2+ lives at `members/<name>-g<generation>/session.jsonl`.
// If a literal member named `<name>-g2` collides with generation 2 of `<name>`, disambiguate to `members/<name>--g2/session.jsonl`
// so two identities can never share a directory or overwrite each other's history.
it("session files: with a member `a-g2` present, generation 2 of `a` disambiguates instead of colliding with `members/a-g2/`", async () => {
	const { existsSync, mkdirSync, readFileSync, writeFileSync } = await import("node:fs");
	const { dirname, join } = await import("node:path");
	const { paths, team } = freshProject("session-ns");
	const gen2Path = join(paths.members, "worker-a-g2", "session.jsonl");
	hireMembers(team, paths, [{ name: "a", codename: "a", role: "worker", department: "" }]);
	fireMembers(team, paths, ["a"]);
	const second = hireMembers(team, paths, [{ name: "a", codename: "a", role: "worker", department: "" }])[0];
	expect(second!.generation, `the rehire generation should be 2, got ${second!.generation}`).toBe(2);
	expect(second!.sessionFile, `generation 2 of a uses members/worker-a-g2/session.jsonl, got ${second!.sessionFile}`).toBe(gen2Path);
	mkdirSync(dirname(gen2Path), { recursive: true });
	writeFileSync(gen2Path, '{"type":"session","note":"a-gen2"}\n');
	// Now hire a literal member `a-g2` whose default folder would collide with `members/worker-a-g2/`: it must disambiguate instead of sharing `members/worker-a-g2/session.jsonl`.
	const literal = hireMembers(team, paths, [{ name: "a-g2", codename: "a-g2", role: "worker", department: "" }])[0];
	expect(literal!.sessionFile, `a-g2 must not take over a's generation-2 file, got ${literal!.sessionFile}`).not.toBe(gen2Path);
	saveTeam(paths, team);
	const disk = loadTeam(paths);
	expect(disk.members["a-g2"]!.sessionFile, `after persisting, a-g2 must stay isolated, got ${disk.members["a-g2"]!.sessionFile}`).not.toBe(gen2Path);
	expect(disk.members.a!.sessionFile, "two members must not share one session file").not.toBe(disk.members["a-g2"]!.sessionFile);
	expect(existsSync(gen2Path) && readFileSync(gen2Path, "utf8").includes("a-gen2"), "existing generation-2 history must stay untouched").toBeTruthy();
});

it("session files: hiring `a-g2` first, generation 2 of `a` disambiguates instead of taking its folder", async () => {
	const { existsSync } = await import("node:fs");
	const { join } = await import("node:path");
	const { paths, team } = freshProject("session-ns2");
	const literalHired = hireMembers(team, paths, [{ name: "a-g2", codename: "a-g2", role: "worker", department: "" }])[0];
	expect(literalHired!.sessionFile, `a-g2 gets members/worker-a-g2/session.jsonl, got ${literalHired!.sessionFile}`).toBe(join(paths.members, "worker-a-g2", "session.jsonl"));
	hireMembers(team, paths, [{ name: "a", codename: "a", role: "worker", department: "" }]);
	fireMembers(team, paths, ["a"]);
	const second = hireMembers(team, paths, [{ name: "a", codename: "a", role: "worker", department: "" }])[0];
	expect(second!.generation, `the rehire generation should be 2, got ${second!.generation}`).toBe(2);
	expect(second!.sessionFile, `generation 2 of a must not take a-g2's file, got ${second!.sessionFile}`).not.toBe(literalHired!.sessionFile);
	expect(second!.sessionFile.endsWith(join("worker-a--g2", "session.jsonl")), `generation 2 of a should disambiguate to worker-a--g2, got ${second!.sessionFile}`).toBeTruthy();
	expect(!existsSync(second!.sessionFile), "the new path must not be mistaken for an existing file").toBeTruthy();
});

it("session files: generation 2 of a standalone member gets its own suffixed folder members/<role>-<codename>-<name>-g2/session.jsonl", async () => {
	const { join } = await import("node:path");
	const { paths, team } = freshProject("session-ns3");
	const first = hireMembers(team, paths, [{ name: "a", codename: "甲", role: "worker", department: "" }])[0];
	expect(first!.sessionFile).toBe(join(paths.members, "worker-甲-a", "session.jsonl"));
	fireMembers(team, paths, ["a"]);
	const second = hireMembers(team, paths, [{ name: "a", codename: "甲", role: "worker", department: "" }])[0];
	saveTeam(paths, team);
	const disk = loadTeam(paths);
	expect(disk.members.a!.sessionFile, "the path must not drift after persisting and reading back").toBe(second!.sessionFile);
	expect(disk.members.a!.sessionFile, `generation 2 should use members/worker-甲-a-g2/session.jsonl, got ${disk.members.a!.sessionFile}`).toBe(join(paths.members, "worker-甲-a-g2", "session.jsonl"));
});

// ---- ledger lookup under the per-member directory layout ----
it("session files: under the per-member directory layout members can still locate the real ledger (stewardRoot sent down + layout-derived fallback)", async () => {
	const { existsSync, writeFileSync } = await import("node:fs");
	const { join } = await import("node:path");
	const { resolveStewardRoot } = __load4;
	const { RackPool } = hostModule;
	const { dir, paths, team } = freshProject("session-ns6");
	hireMembers(team, paths, [{ name: "a", codename: "甲", role: "worker", department: "" }]);
	fireMembers(team, paths, ["a"]);
	const second = hireMembers(team, paths, [{ name: "a", codename: "甲", role: "worker", department: "" }])[0];
	saveTeam(paths, team);
	const memberFile = loadTeam(paths).members.a!.sessionFile;
	expect(second!.generation, `the rehire generation should be 2, got ${second!.generation}`).toBe(2);
	expect(memberFile, `generation 2 of a should live at members/worker-甲-a-g2/session.jsonl, got ${memberFile}`).toBe(join(paths.members, "worker-甲-a-g2", "session.jsonl"));
	// 1) Without stewardRoot from the foreground, the fallback must derive the real .pi/steward/teams/<team> from the layout shape.
	const derived = resolveStewardRoot({ sessionFile: memberFile, cwd: dir });
	expect(derived, `the per-member fallback should derive ${paths.root}, got ${derived}`).toBe(paths.root);
	expect(join(derived, "assigned-tasks.json"), `the derived ledger path should point at the real ledger, got ${join(derived, "assigned-tasks.json")}`).toBe(paths.assignedTasks);
	expect(resolveStewardRoot({ sessionFile: join(paths.members, "a", "session.jsonl"), cwd: dir }), "gen-1 per-member fallback derivation is wrong").toBe(paths.root);
	// 2) An explicitly delivered stewardRoot wins, and is really sent to the member side in the spawn frame.
	expect(resolveStewardRoot({ stewardRoot: paths.root, sessionFile: memberFile, cwd: dir }), "an explicit stewardRoot should win").toBe(paths.root);
	const pool = new RackPool({ cwd: dir, rackSize: 1, sessionsDir: paths.members, stewardRoot: paths.root });
	try {
		pool.bindRole("a", "worker", "You are a worker", {
			codename: "甲",
			up: "boss",
			generation: 2,
		} as unknown as Parameters<typeof pool.bindRole>[3]);
		pool.bindSession("a", memberFile);
		const rack = (pool as unknown as { rackFor(name: string): RackProcess }).rackFor("a");
		const frames: Array<Record<string, unknown>> = [];
		rack.send = (cmd) => {
			frames.push(cmd);
			return Promise.resolve({ ok: true });
		};
		(rack as unknown as { spawned: Set<string> }).spawned.add("a");
		rack.rememberSession("a", memberFile);
		await rack.setDir("a", undefined);
		const frame = frames.at(-1)!;
		expect(frame.type === "cwd" && frame.name === "a", `a frame for member a should be emitted: ${JSON.stringify(frames)}`).toBeTruthy();
		expect(frame.sessionFile, `the frame should carry the per-member sessionFile, got ${frame.sessionFile}`).toBe(memberFile);
		expect(frame.stewardRoot, `the frame must send stewardRoot=${paths.root}, got ${frame.stewardRoot}`).toBe(paths.root);
		expect(existsSync(paths.root), "the ledger directory should really exist").toBeTruthy();
		writeFileSync(paths.assignedTasks, `${JSON.stringify({ version: 1, tasks: [{ taskId: "t-probe", target: "a", state: "active", text: "per-member ledger probe" }] })}\n`);
		expect(existsSync(join(derived, "assigned-tasks.json")), `the derived ledger must exist, got ${join(derived, "assigned-tasks.json")}`).toBeTruthy();
		expect(join(derived, "assigned-tasks.json"), "the derived ledger path must match the real ledger").toBe(paths.assignedTasks);
	} finally {
		pool.shutdown();
	}
});

// ---- session-path ownership after a recall ----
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

it("session files: on a recall directory clash the binding of the recall round matches the one after restart and never lands on the clashing file", async () => {
	const { existsSync, mkdirSync, readFileSync, writeFileSync } = await import("node:fs");
	const { dirname, join } = await import("node:path");
	const { StewardRuntime } = runtimeModule;
	const { dir, paths } = freshProject("session-recall");
	const clash = join(paths.members, "a-g2", "session.jsonl");
	const sentinel = '{"type":"session","note":"ONLY-A-GEN2-HISTORY"}\n';
	mkdirSync(dirname(clash), { recursive: true });
	writeFileSync(clash, sentinel);
	const now = Date.now();
	await seedRecallTeam(paths, dir, [
		{ name: "a", member: recallMember("a", "a", 2, clash), firedAt: now, deadline: now + 30 * 60 * 1000, reason: "fire" },
	], { "a-g2": recallMember("a-g2", "a-g2", 1, clash) });
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	try {
		const recalled = await runtime.recall("a");
		expect(recalled.ok, `the recall should succeed: ${recalled.message}`).toBeTruthy();
		const bind = runtime.pool.sessionOf("a")!;
		const restart = loadTeam(paths).members.a?.sessionFile;
		expect(bind, `the recall-round binding must match the one after restart: ${bind} vs ${restart}`).toBe(restart);
		expect(bind, `on a clash it must not bind to the clashing file, got ${bind}`).not.toBe(clash);
		expect(bind.endsWith(join("a--g2", "session.jsonl")), `generation 2 of a should disambiguate to a--g2, got ${bind}`).toBeTruthy();
		expect(readFileSync(clash, "utf8"), "a recall must not rewrite the clashing file").toBe(sentinel);
		expect(existsSync(clash), "the clashing file must stay untouched").toBeTruthy();
	} finally {
		runtime.stop();
	}
});

it("session files: without a clash the recall returns to the original per-member folder and preserves history", async () => {
	const { mkdirSync, readFileSync, writeFileSync } = await import("node:fs");
	const { dirname, join } = await import("node:path");
	const { StewardRuntime } = runtimeModule;
	const { dir, paths } = freshProject("session-recall-keep");
	const orig = join(paths.members, "a", "session.jsonl");
	const sentinel = '{"type":"session","note":"BEFORE-FIRE"}\n';
	mkdirSync(dirname(orig), { recursive: true });
	writeFileSync(orig, sentinel);
	await seedRecallTeam(paths, dir, [], { a: recallMember("a", "甲", 1, orig) });
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	try {
		runtime.start();
		const fired = await runtime.fire(["a"]);
		expect(fired.ok, `fire should succeed: ${fired.message}`).toBeTruthy();
		const recalled = await runtime.recall("a");
		expect(recalled.ok, `the recall should succeed: ${recalled.message}`).toBeTruthy();
		const bind = runtime.pool.sessionOf("a")!;
		expect(bind, `without a clash the recall returns to the original path, got ${bind}`).toBe(orig);
		expect(bind, `the persisted path should match the binding, got ${loadTeam(paths).members.a!.sessionFile}`).toBe(loadTeam(paths).members.a!.sessionFile);
		expect(readFileSync(orig, "utf8"), "the session file must be preserved byte for byte").toBe(sentinel);
	} finally {
		runtime.stop();
	}
});

it("session files: after a whole-department recall batch restore, every member's binding matches the one after restart", async () => {
	const { mkdirSync, writeFileSync } = await import("node:fs");
	const { dirname, join } = await import("node:path");
	const { StewardRuntime } = runtimeModule;
	const { dir, paths } = freshProject("session-recall-dept");
	const clash = join(paths.members, "b-g2", "session.jsonl");
	mkdirSync(dirname(clash), { recursive: true });
	writeFileSync(clash, '{"type":"session","note":"ONLY-B-GEN2-HISTORY"}\n');
	const now = Date.now();
	await seedRecallTeam(paths, dir, [
		{ name: "b", member: recallMember("b", "乙", 2, clash, "ops"), firedAt: now, deadline: now + 30 * 60 * 1000, reason: "suspend" },
		{ name: "b-g2", member: recallMember("b-g2", "点乙", 1, clash, "ops"), firedAt: now, deadline: now + 30 * 60 * 1000, reason: "suspend" },
	], {}, [{ name: "ops", manager: "", members: [] }]);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	try {
		const recalled = await runtime.recall("ops", { department: true });
		expect(recalled.ok, `the department recall should succeed: ${recalled.message}`).toBeTruthy();
		const disk = loadTeam(paths);
		for (const name of ["b", "b-g2"]) {
			const bind = runtime.pool.sessionOf(name)!;
			expect(bind, `${name}'s binding for this round must match the one after restart: ${bind} vs ${disk.members[name]!.sessionFile}`).toBe(disk.members[name]!.sessionFile);
		}
		expect(runtime.pool.sessionOf("b"), "two members of the same batch must not share one session file").not.toBe(runtime.pool.sessionOf("b-g2"));
	} finally {
		runtime.stop();
	}
});

it("session files: a member literally named `members` derives stewardRoot correctly", async () => {
	const { join } = await import("node:path");
	const { resolveStewardRoot } = __load4;
	const { dir, paths } = freshProject("session-members-name");
	expect(
		resolveStewardRoot({ sessionFile: join(paths.members, "members", "session.jsonl"), cwd: dir }),
		"with a member named exactly `members` the fallback should still point back to stewardRoot",
	).toBe(paths.root);
});

it("hire reason: English and the zh original come out together, the approval dialog picks by language; no Chinese comma inside the English sentence", async () => {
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
	expect(verdict.needsApproval, `hiring 4 at 11 should require approval: ${verdict.reason}`).toBe(true);
	expect(cjk.test(verdict.reason), `the English reason must not contain Chinese: ${verdict.reason}`).toBe(false);
	expect(/，/.test(verdict.reason), `the English reason must not keep a Chinese comma: ${verdict.reason}`).toBe(false);
	expect(verdict.reason.includes("approval threshold 4 people"), `the English reason should state the approval threshold: ${verdict.reason}`).toBe(true);
	expect(verdict.reasonZh.includes("审批门槛 4 人"), `the zh original should state the approval threshold: ${verdict.reasonZh}`).toBe(true);
	expect(verdict.reasonZh.includes("审批门槛 4 人（增幅 30%）"), `the zh original should keep the e594474 threshold wording: ${verdict.reasonZh}`).toBe(true);
	const smallGrowth = evaluateHire(mk(11), DEFAULT_CONFIG, 2);
	expect(smallGrowth.needsApproval, `hiring 2 at 11 should skip approval: ${smallGrowth.reason}`).toBe(false);
	expect(/，/.test(smallGrowth.reason), `the English small-growth reason must not keep a Chinese comma: ${smallGrowth.reason}`).toBe(false);
	expect(smallGrowth.reasonZh.includes("小幅增长") && smallGrowth.reasonZh.includes("（本批 2 人 < 4，审批门槛 4 人（增幅 30%）") && smallGrowth.reasonZh.includes("），+18%"), `the zh small-growth reason should keep the threshold wording and Chinese punctuation: ${smallGrowth.reasonZh}`).toBe(true);
	const zero = evaluateHire(mk(10), { ...DEFAULT_CONFIG, growthApprovalThreshold: 0 }, 1);
	expect(zero.reasonZh, `the tier-0 zh original should be preserved verbatim: ${zero.reasonZh}`).toBe("本批 1 人：审批门槛 1 人（增幅阈值 0%，按最小批次 1 执行），+10%");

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
	expect(titles[0]?.includes(verdict.reasonZh), `the zh dialog should take reasonZh: ${titles[0]}`).toBe(true);
	expect(titles[1]?.includes(verdict.reason), `the en dialog should take reason: ${titles[1]}`).toBe(true);
	expect(titles[0]?.includes(verdict.reason), `the zh dialog must not render the English reason too: ${titles[0]}`).toBe(false);
});

it("hire reason: every branch's zh original is real Chinese, never the English sentence copied over", () => {
	const mk = (n: number): Team => {
		const team: Team = { version: 1, createdAt: "", root: "/tmp", departments: [], members: {} };
		for (let i = 0; i < n; i++) {
			const name = `m${i}`;
			team.members[name] = { name, codename: name, role: "worker", department: "d", hiredAt: "", sessionFile: "", generation: 1 };
		}
		return team;
	};
	// One scenario per verdict branch, with the exact Chinese phrase each branch must carry.
	const scenarios = [
		{ verdict: evaluateHire(mk(2), { ...DEFAULT_CONFIG, maxTeamSize: 2 }, 1), phrase: "已达团队人数硬上限" },
		{ verdict: evaluateHire(mk(0), DEFAULT_CONFIG, 3), phrase: "团队为空，属首次招聘" },
		{ verdict: evaluateHire(mk(3), DEFAULT_CONFIG, 2), phrase: "小团队" },
		{ verdict: evaluateHire(mk(11), DEFAULT_CONFIG, 2), phrase: "小幅增长" },
		{ verdict: evaluateHire(mk(11), DEFAULT_CONFIG, 4), phrase: "审批门槛 4 人（增幅 30%）" },
	];
	for (const { verdict, phrase } of scenarios) {
		expect(verdict.reasonZh.includes(phrase), `zh original missing "${phrase}": ${verdict.reasonZh}`).toBe(true);
		// The English branch words leaking into reasonZh is exactly the reported bug; keep it pinned for every branch.
		expect(/hard cap|first hire|small team|small growth|batch/i.test(verdict.reasonZh), `zh original still contains an English branch phrase: ${verdict.reasonZh}`).toBe(false);
		expect(/[\u4e00-\u9fff]/.test(verdict.reasonZh), `zh original must contain Chinese: ${verdict.reasonZh}`).toBe(true);
		expect(verdict.reasonZh === verdict.reason, `zh original must differ from the English reason: ${verdict.reasonZh}`).toBe(false);
	}
});

it("session files: an out-of-root recorded path falls back to canonical with a visible warning, while a valid in-root relative path still loads", async () => {
	const { readFileSync, writeFileSync } = await import("node:fs");
	const { join } = await import("node:path");
	const { paths, team } = freshProject("session-containment");
	hireMembers(team, paths, [{ name: "w1", codename: "阿岩", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const persisted = JSON.parse(readFileSync(paths.team, "utf8")) as Team;
	const canonical = join(paths.members, "worker-阿岩-w1", "session.jsonl");
	for (const escaped of ["/tmp/evil-session.jsonl", "members/../../evil-session.jsonl"]) {
		persisted.members.w1!.sessionFile = escaped;
		writeFileSync(paths.team, JSON.stringify(persisted));
		const warnings: string[] = [];
		const loaded = loadTeam(paths, warnings);
		expect(loaded.members.w1!.sessionFile, `${escaped} must not be trusted`).toBe(canonical);
		expect(warnings.join("\n"), "the containment fallback must be observable").toContain("escapes the members root");
	}
	persisted.members.w1!.sessionFile = "members/w1/session.jsonl";
	writeFileSync(paths.team, JSON.stringify(persisted));
	const loadedRel = loadTeam(paths);
	expect(loadedRel.members.w1!.sessionFile, "an in-root relative path must still load, now anchored at the team root").toBe(
		join(paths.members, "w1", "session.jsonl"),
	);
});
