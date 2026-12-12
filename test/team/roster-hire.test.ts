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

// ---- session filename uniqueness (ticket t-20261201120839-7f3c8c297501) ----
// The old flat layout `<name>.<generation>.jsonl` shares one namespace with member names: generation 2 of `a` and generation 1 of member `a.2`
// are the same string. Read the old file only when ownership is provable; otherwise yield to `sessions/<name>/<generation>.jsonl`,
// and always keep old files where they are (no migration, no rename, no delete).
it("session files: with a member `a.2` present, generation 2 of `a` must not read the shared legacy file", async () => {
	const { existsSync, readFileSync, writeFileSync } = await import("node:fs");
	const { join } = await import("node:path");
	const { paths, team } = freshProject("session-ns");
	const legacy = join(paths.sessions, "a.2.jsonl");
	hireMembers(team, paths, [{ name: "a", codename: "甲", role: "worker", department: "" }]);
	fireMembers(team, paths, ["a"]);
	const second = hireMembers(team, paths, [{ name: "a", codename: "甲", role: "worker", department: "" }])[0];
	expect(second!.generation, `the rehire generation should be 2, got ${second!.generation}`).toBe(2);
	expect(second!.sessionFile, `with only a and no legacy file on disk generation 2 keeps the flat path, got ${second!.sessionFile}`).toBe(legacy);
// After generation 2 of `a` has run, that old file is its session (the roster records this path too).
	writeFileSync(legacy, '{"type":"session","note":"a-gen2"}\n');
// Now add a legitimate member `a.2`: its natural generation-1 path is exactly that same file.
	const dotted = hireMembers(team, paths, [{ name: "a.2", codename: "点甲", role: "worker", department: "" }])[0];
	expect(dotted!.sessionFile, `a.2 must not take over a's old-generation file, got ${dotted!.sessionFile}`).not.toBe(legacy);
	saveTeam(paths, team);
	const disk = loadTeam(paths);
	expect(disk.members["a.2"]!.sessionFile, `after persisting, a.2 must not take over the legacy file either, got ${disk.members["a.2"]!.sessionFile}`).not.toBe(legacy);
	expect(disk.members.a!.sessionFile, `with the same-name member a.2 present, a must yield, got ${disk.members.a!.sessionFile}`).not.toBe(legacy);
	expect(disk.members.a!.sessionFile, "two members must not share one session file").not.toBe(disk.members["a.2"]!.sessionFile);
	expect(disk.members.a!.sessionFile.endsWith(join("a", "2.jsonl")), `generation 2 of a should use the split-directory layout, got ${disk.members.a!.sessionFile}`).toBeTruthy();
	expect(disk.members["a.2"]!.sessionFile.endsWith(join("a.2", "1.jsonl")), `a.2 should use the split-directory layout, got ${disk.members["a.2"]!.sessionFile}`).toBeTruthy();
	expect(existsSync(legacy) && readFileSync(legacy, "utf8").includes("a-gen2"), "the legacy file must stay in place: no migration, no deletion").toBeTruthy();
});

it("session files: hiring `a.2` first, generation 2 of `a` still must not take its file", async () => {
	const { existsSync } = await import("node:fs");
	const { join } = await import("node:path");
	const { paths, team } = freshProject("session-ns2");
	const dottedHired = hireMembers(team, paths, [{ name: "a.2", codename: "点甲", role: "worker", department: "" }])[0];
	expect(dottedHired!.sessionFile, `with only a.2, generation 1 keeps the flat path, got ${dottedHired!.sessionFile}`).toBe(join(paths.sessions, "a.2.jsonl"));
	hireMembers(team, paths, [{ name: "a", codename: "甲", role: "worker", department: "" }]);
	fireMembers(team, paths, ["a"]);
	const second = hireMembers(team, paths, [{ name: "a", codename: "甲", role: "worker", department: "" }])[0];
	expect(second!.generation, `the rehire generation should be 2, got ${second!.generation}`).toBe(2);
	expect(second!.sessionFile, `generation 2 of a must not take a.2's file, got ${second!.sessionFile}`).not.toBe(dottedHired!.sessionFile);
	expect(second!.sessionFile, "two members must not share one session file").not.toBe(team.members["a.2"]!.sessionFile);
	expect(second!.sessionFile.endsWith(join("a", "2.jsonl")), `generation 2 of a should use the split-directory layout, got ${second!.sessionFile}`).toBeTruthy();
	expect(!existsSync(second!.sessionFile), "the new path must not be mistaken for an existing file").toBeTruthy();
});

it("session files: an orphaned legacy file nobody on the roster claims is never read back", async () => {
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
	expect(dotted!.sessionFile, `with an orphaned legacy file present a.2 should use the split-directory layout, got ${dotted!.sessionFile}`).toBe(join(paths.sessions, "a.2", "1.jsonl"));
	const fresh = memberSessionFile(paths, loadTeam(paths), "a.2", 1);
	expect(fresh, `recomputing should match the persisted value, got ${fresh}`).toBe(dotted!.sessionFile);
	expect(fresh, `the orphaned legacy file must never be claimed, got ${fresh}`).not.toBe(legacy);
	expect(!existsSync(fresh), `the new path should not exist yet, got ${fresh}`).toBeTruthy();
	expect(readFileSync(legacy, "utf8"), "an orphaned legacy file must stay in place with untouched content").toBe(sentinel);
});

it("session files: when the roster itself recorded the legacy path it is kept and read on (existing teams keep their history)", async () => {
	const { existsSync, readFileSync, writeFileSync } = await import("node:fs");
	const { join } = await import("node:path");
	const { memberSessionFile } = __load3;
	const { paths, team } = freshProject("session-ns5");
	const legacy = join(paths.sessions, "a.2.jsonl");
// Only `a` exists, and this old path is what it registered when it rehired itself into generation 2 (retired.a = 1).
	hireMembers(team, paths, [{ name: "a", codename: "甲", role: "worker", department: "" }]);
	fireMembers(team, paths, ["a"]);
	const second = hireMembers(team, paths, [{ name: "a", codename: "甲", role: "worker", department: "" }])[0];
	expect(second!.generation === 2 && team.retired?.a === 1, `generation and retired should be 2/1, got ${second!.generation}/${team.retired?.a}`).toBeTruthy();
	writeFileSync(legacy, '{"type":"session","note":"a-gen2"}\n');
	saveTeam(paths, team);
	const disk = loadTeam(paths);
	expect(disk.members.a!.sessionFile, `a recorded legacy path should be kept, got ${disk.members.a!.sessionFile}`).toBe(legacy);
	const reread = memberSessionFile(paths, disk, "a", 2, disk.members.a!.sessionFile);
	expect(reread, `a legacy path the roster recorded must still be read, got ${reread}`).toBe(legacy);
	expect(existsSync(legacy) && readFileSync(legacy, "utf8").includes("a-gen2"), "the legacy session file must still be readable").toBeTruthy();
	expect(!existsSync(join(paths.sessions, "a", "2.jsonl")), "an already bound legacy path must not get a split-directory file as well").toBeTruthy();
});

it("session files: with only a, generation 2 keeps reading the flat legacy file (existing teams keep their history)", async () => {
	const { existsSync } = await import("node:fs");
	const { join } = await import("node:path");
	const { paths, team } = freshProject("session-ns3");
	hireMembers(team, paths, [{ name: "a", codename: "甲", role: "worker", department: "" }]);
	fireMembers(team, paths, ["a"]);
	const second = hireMembers(team, paths, [{ name: "a", codename: "甲", role: "worker", department: "" }])[0];
	saveTeam(paths, team);
	const disk = loadTeam(paths);
	expect(disk.members.a!.sessionFile, "the path must not drift after persisting and reading back").toBe(second!.sessionFile);
	expect(disk.members.a!.sessionFile, `the flat legacy path should be kept, got ${disk.members.a!.sessionFile}`).toBe(join(paths.sessions, "a.2.jsonl"));
	expect(!existsSync(join(paths.sessions, "a", "2.jsonl")), "when ownership is provable no split-directory file should be created").toBeTruthy();
});

// ---- ledger lookup under the per-member directory layout (ticket t-20261201141501-1fd853a31322) ----
// The member side's `get_task` reads `.pi/steward/assigned-tasks.json` via the `stewardRoot` in the spawn frame.
// The foreground must deliver it explicitly; if it is missing, the fallback may only derive it from the shape of the sessionFile layout (no reading contents, no guessing levels):
// flat `sessions/<name>.jsonl` / `sessions/<name>.<generation>.jsonl` needs two levels up to reach `.pi/steward`,
// the per-member `sessions/<name>/<generation>.jsonl` needs three, or it resolves to `.pi/steward/sessions`.
it("session files: under the split-directory layout members can still locate the real ledger (stewardRoot sent down + layout-derived fallback)", async () => {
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
	expect(second!.generation, `the rehire generation should be 2, got ${second!.generation}`).toBe(2);
	expect(memberFile.endsWith(join("a", "2.jsonl")), `generation 2 of a should use the split-directory layout, got ${memberFile}`).toBeTruthy();
// 1) Without stewardRoot from the foreground, the fallback must derive the real .pi/steward from the layout shape.
	const derived = resolveStewardRoot({ sessionFile: memberFile, cwd: dir });
	expect(derived, `the split-directory fallback should derive ${paths.root}, got ${derived}`).toBe(paths.root);
	expect(join(derived, "assigned-tasks.json"), `the derived ledger path should point at the real ledger, got ${join(derived, "assigned-tasks.json")}`).toBe(paths.assignedTasks);
// 2) Flat layouts (generation 1, and generation 2 keeping the old naming) still resolve to the same directory — no regression.
	expect(resolveStewardRoot({ sessionFile: join(paths.sessions, "a.jsonl"), cwd: dir }), "the flat generation-1 fallback derivation is wrong").toBe(paths.root);
	expect(resolveStewardRoot({ sessionFile: join(paths.sessions, "a.2.jsonl"), cwd: dir }), "the flat generation-2 fallback derivation is wrong").toBe(paths.root);
// 3) An explicitly delivered stewardRoot wins, and is really sent to the member side in the spawn frame.
	expect(resolveStewardRoot({ stewardRoot: paths.root, sessionFile: memberFile, cwd: dir }), "an explicit stewardRoot should win").toBe(paths.root);
	const pool = new RackPool({ cwd: dir, rackSize: 1, sessionsDir: paths.sessions, stewardRoot: paths.root });
	try {
		pool.bindRole("a", "worker", "You are a worker", {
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
		expect(frame.type === "cwd" && frame.name === "a", `a frame for member a should be emitted: ${JSON.stringify(frames)}`).toBeTruthy();
		expect(frame.sessionFile, `the frame should carry the split-directory sessionFile, got ${frame.sessionFile}`).toBe(memberFile);
		expect(frame.stewardRoot, `the frame must send stewardRoot=${paths.root}, got ${frame.stewardRoot}`).toBe(paths.root);
		expect(existsSync(paths.root), "the ledger directory should really exist").toBeTruthy();
// 4) The real ledger lives in the derived directory: after writing one record, both paths must hit the same file.
	writeFileSync(paths.assignedTasks, `${JSON.stringify({ version: 1, tasks: [{ taskId: "t-probe", target: "a", state: "active", text: "split-directory ledger probe" }] })}\n`);
	expect(existsSync(join(derived, "assigned-tasks.json")), `the derived ledger must exist, got ${join(derived, "assigned-tasks.json")}`).toBeTruthy();
	expect(join(derived, "assigned-tasks.json"), "the derived ledger path must match the real ledger").toBe(paths.assignedTasks);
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

it("session files: on a legacy flat-ownership clash the binding of the recall round matches the one after restart and never lands on the clashing file", async () => {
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
		expect(recalled.ok, `the recall should succeed: ${recalled.message}`).toBeTruthy();
		const bind = runtime.pool.sessionOf("a")!;
		const restart = loadTeam(paths).members.a?.sessionFile;
		expect(bind, `the recall-round binding must match the one after restart: ${bind} vs ${restart}`).toBe(restart);
		expect(bind, `when ownership is unprovable it must not bind to the clashing file, got ${bind}`).not.toBe(clash);
		expect(bind.endsWith(join("a", "2.jsonl")), `generation 2 of a should use the split-directory layout, got ${bind}`).toBeTruthy();
		expect(loadTeam(paths).members["a.2"]!.sessionFile, `a.2 should get the split-directory path exclusively, got ${loadTeam(paths).members["a.2"]!.sessionFile}`).toBe(join(paths.sessions, "a.2", "1.jsonl"));
		expect(readFileSync(clash, "utf8"), "a recall must not rewrite the legacy flat file").toBe(sentinel);
		expect(existsSync(clash), "the legacy file must stay in place: no migration, no deletion").toBeTruthy();
	} finally {
		runtime.stop();
	}
});

it("session files: without a clash the recall keeps the legacy flat path and can read the history written before it", async () => {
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
		expect(fired.ok, `fire should succeed: ${fired.message}`).toBeTruthy();
		const recalled = await runtime.recall("a");
		expect(recalled.ok, `the recall should succeed: ${recalled.message}`).toBeTruthy();
		const bind = runtime.pool.sessionOf("a")!;
		expect(bind, `without a clash the recall keeps the legacy flat path, got ${bind}`).toBe(legacy);
		expect(bind, `the persisted path should match the binding, got ${loadTeam(paths).members.a!.sessionFile}`).toBe(loadTeam(paths).members.a!.sessionFile);
		expect(readFileSync(legacy, "utf8"), "the legacy session file must be preserved byte for byte").toBe(sentinel);
		expect(!existsSync(join(paths.sessions, "a", "1.jsonl")), "when ownership is provable no split-directory file should be created").toBeTruthy();
	} finally {
		runtime.stop();
	}
});

it("session files: a recall neither moves files nor guesses ownership from file contents (the clashing file stays in place)", async () => {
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
		expect(recalled.ok, `the recall should succeed: ${recalled.message}`).toBeTruthy();
		expect(existsSync(clash) && readFileSync(clash, "utf8") === sentinel, "the legacy flat file must stay in place with untouched content").toBeTruthy();
		const bind = runtime.pool.sessionOf("a")!;
		expect(bind, `the clashing file must not be claimed by any member, got ${bind}`).not.toBe(clash);
		expect(!existsSync(bind) || readFileSync(bind, "utf8") === "", `a new split-directory file must not carry someone else's history, got ${bind}`).toBeTruthy();
	} finally {
		runtime.stop();
	}
});

it("session files: after a whole-department recall batch restore, every member's binding matches the one after restart", async () => {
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
		expect(recalled.ok, `the department recall should succeed: ${recalled.message}`).toBeTruthy();
		const disk = loadTeam(paths);
		for (const name of ["b", "b.2"]) {
			const bind = runtime.pool.sessionOf(name)!;
			expect(bind, `${name}'s binding for this round must match the one after restart: ${bind} vs ${disk.members[name]!.sessionFile}`).toBe(disk.members[name]!.sessionFile);
			expect(bind, `${name} must not bind to the clashing file, got ${bind}`).not.toBe(clash);
		}
		expect(runtime.pool.sessionOf("b"), "two members of the same batch must not share one session file").not.toBe(runtime.pool.sessionOf("b.2"));
	} finally {
		runtime.stop();
	}
});

it("session files: the split-directory path sessions/a/2.jsonl is not mistaken for a flat path owned by the numeric member 2, and a member literally named sessions derives correctly", async () => {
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
	expect(loaded.members["2"]!.sessionFile, `member 2 must not be hit by sessions/a/2.jsonl, got ${loaded.members["2"]!.sessionFile}`).toBe(numFlat);
	expect(loaded.members.a!.sessionFile, `member a keeps the split-directory path, got ${loaded.members.a!.sessionFile}`).toBe(aCanonical);
	expect(resolveStewardRoot({ sessionFile: join(paths.sessions, "sessions", "1.jsonl"), cwd: dir }), "with a member named exactly sessions the split-directory fallback should still point back to stewardRoot").toBe(paths.root);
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

it("session files: an out-of-root recorded path falls back to canonical with a visible warning, while a legacy path still loads", async () => {
	const { readFileSync, writeFileSync } = await import("node:fs");
	const { join } = await import("node:path");
	const { paths, team } = freshProject("session-containment");
	hireMembers(team, paths, [{ name: "w1", codename: "阿岩", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const persisted = JSON.parse(readFileSync(paths.team, "utf8")) as Team;
	const canonical = join(paths.sessions, "w1", "1.jsonl");
	for (const escaped of ["/tmp/evil-session.jsonl", "sessions/../../evil-session.jsonl"]) {
		persisted.members.w1!.sessionFile = escaped;
		writeFileSync(paths.team, JSON.stringify(persisted));
		const warnings: string[] = [];
		const loaded = loadTeam(paths, warnings);
		expect(loaded.members.w1!.sessionFile, `${escaped} must not be trusted`).toBe(canonical);
		expect(warnings.join("\n"), "the containment fallback must be observable").toContain("escapes the sessions root");
	}
	// Migration compatibility: a legacy path the roster recorded inside sessions/ is still accepted as-is.
	persisted.members.w1!.sessionFile = "sessions/w1.jsonl";
	writeFileSync(paths.team, JSON.stringify(persisted));
	const legacy = loadTeam(paths);
	expect(legacy.members.w1!.sessionFile, "a legacy in-root relative path must still load, now anchored at the team root").toBe(join(paths.sessions, "w1.jsonl"));
});
