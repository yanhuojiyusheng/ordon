import { expect, it } from "vitest";
import * as __load8 from "../../src/extension/commands.js";
import * as __load6 from "../../src/extension/ordon.js";
import * as __loadConfig from "../../src/project/config.js";
import * as __load11 from "../../src/project/paths.js";
import * as __load13 from "../../src/project/tmp-cleanup.js";
import * as __load10 from "../../src/team/team.js";
import * as __load12 from "../../src/tui/settings.js";
import * as runtimeModule from "../../src/workflow/runtime.js";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CommandDeps } from "./helpers/make-command-deps.js";


it("command: /ordon dept supports --parent sub-departments, move, and the full multi-level tree view (including renderRoster indentation)", async () => {
	const { handleDeptCommand, renderRoster } = __load8;
	const calls: Array<{ op: string; name?: string; manager?: string; opts?: { parent?: string }; department?: string; members?: string[] }> = [];
	const notices: Array<{ msg: string; level?: string }> = [];
	const deps = {
		ctx: {
			ui: {
				notify: (msg: string, level?: string) => notices.push({ msg, level }),
				confirm: async () => true,
			},
		},
		runtime: {
			// Fixture pins zh explicitly: the Chinese tree rendering this case asserts is a verbatim regression (the en default is covered separately).
			config: { bossDelivery: "auto", language: "zh" },
			createDepartment: async (name: string, manager: string, opts?: { parent?: string }) => {
				calls.push({ op: "create", name, manager, opts });
				return { ok: true, message: `created ${name} parent=${opts?.parent ?? ""}` };
			},
			moveMembers: async (department: string, members: string[]) => {
				calls.push({ op: "move", department, members });
				return { ok: true, message: `moved ${members.join(",")}` };
			},
			appointManager: async (department: string, manager: string) => {
				calls.push({ op: "lead", department, manager });
				return { ok: true, message: "ok" };
			},
			departmentLines: () => [
				{ name: "eng", depth: 1, manager: "Ivy", members: ["Ivy(l1a)"], vacancy: false },
				{ name: "cache", parent: "eng", depth: 2, manager: "Kai", members: ["Kai(l2a)", "Alex(w1)"], vacancy: false },
			],
			directMembers: () => ["d0"],
			codenameOf: (n: string) => (({ d0: "Dana" }) as Record<string, string>)[n] ?? n,
		},
	};

	// 1) The full `/ordon dept` tree listing
	await handleDeptCommand([], deps as unknown as CommandDeps);
	const listOut = notices.at(-1)?.msg ?? "";
	expect(listOut.includes("「eng」· 部长 Ivy") && listOut.includes("  └─ 「cache」（隶属 eng）· 部长 Kai") && listOut.includes("boss 直属 · Dana(d0)"), `the dept listing must render the multi-level tree with indentation:\n${listOut}`).toBeTruthy();

	// 2) /ordon dept new cache l2a --parent "AI Infra"
	await handleDeptCommand(["new", "cache", "l2a", "--parent", '"AI', 'Infra"'], deps as unknown as CommandDeps);
	expect(calls.at(-1)?.op === "create" && calls.at(-1)?.name === "cache" && calls.at(-1)?.manager === "l2a" && calls.at(-1)?.opts?.parent === "AI Infra", `dept new --parent must parse a quoted parent department containing spaces: ${JSON.stringify(calls.at(-1))}`).toBeTruthy();

	// 3) /ordon dept move cache w1 w2
	await handleDeptCommand(["move", "cache", "w1", "w2"], deps as unknown as CommandDeps);
	expect(calls.at(-1)?.op === "move" && calls.at(-1)?.department === "cache" && calls.at(-1)?.members?.join(",") === "w1,w2", `dept move must parse the target department and member list: ${JSON.stringify(calls.at(-1))}`).toBeTruthy();

	// 4) renderRoster indents the tree and keeps the same order
	const rows = [
		{ name: "w1", codename: "Alex", role: "worker", department: "cache", state: "idle" },
		{ name: "l1a", codename: "Ivy", role: "manager", department: "eng", state: "running" },
		{ name: "d0", codename: "Dana", role: "worker", department: "", state: "idle" },
	];
	const rendered = renderRoster(rows, "w1", deps.runtime.departmentLines(), "zh").join("\n");
	expect(rendered.indexOf("boss 直属") < rendered.indexOf("「eng」部门") &&
		rendered.indexOf("「eng」部门") < rendered.indexOf("  └─ 「cache」部门（隶属 eng）") &&
		rendered.includes("  ▸ 3. Alex(w1)"), `renderRoster must indent by the full tree order and keep continuous numbering:\n${rendered}`).toBeTruthy();
});


it("/ordon settings: in-place hot apply at runtime, quick CLI read/write, three-tier clearing, and Pi-style interactive key switching", async () => {
	
	const { OrdonRuntime } = runtimeModule;
	const { ensureDirs, hireMembers, loadTeam, saveTeam } = __load10;
	const { ordonPaths } = __load11;
	const { parseOrdonCommand, resolveCommandHelp, runOrdonCommand } = __load6;
	const { OrdonSettingsComponent } = __load12;
	const dir = mkdtempSync(join(tmpdir(), "ordon-settings-hot-"));
	const globalDir = join(dir, "fake-global");
	mkdirSync(globalDir, { recursive: true });
	const globalCfg = join(globalDir, "config.json");
	writeFileSync(globalCfg, JSON.stringify({
		memberCompaction: { bili: true, triggerRatio: 0.7, maxTokens: 160_000 },
		roleModels: { worker: "openai/gpt-5-mini" },
	}));

	try {
		expect(parseOrdonCommand("settings").sub, "settings must be recognised as a subcommand").toBe("settings");
		expect(parseOrdonCommand("setting").sub, "the setting alias must be recognised as a subcommand").toBe("setting");
		expect(resolveCommandHelp("settings -h")?.text.includes("/ordon settings"), "settings -h must return help").toBeTruthy();
		expect(resolveCommandHelp("setting -h")?.text.includes("/ordon setting"), "setting -h must return help").toBeTruthy();

		const paths = ordonPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w1", codename: "Alex", role: "worker", department: "" }]);
		saveTeam(paths, team);

		const rt = new OrdonRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
		const origConfigRef = rt.config;
		const poolUpdates: Array<{ memberCompaction?: { bili?: boolean } }> = [];
		const dirtyMarked: string[] = [];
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
			// 1) runtime.updateConfig hot-updates in place: keeps the config object reference, writes to disk, syncs the pool and marks on-roster members dirty
			const r1 = rt.updateConfig(
				{ memberCompaction: { bili: false, triggerRatio: 0.65, maxTokens: null }, stallTimeoutMs: 180_000 },
				{ scope: "project", globalConfigPath: globalCfg },
			);
			expect(rt.config, "updateConfig must mutate the config object in place so StatusTracker references stay consistent").toBe(origConfigRef);
			expect(rt.config.memberCompaction.bili === false &&
				rt.config.memberCompaction.triggerRatio === 0.65 &&
				rt.config.memberCompaction.maxTokens === undefined &&
				rt.config.stallTimeoutMs === 180_000, `the in-memory config must be visible immediately and clear global maxTokens: ${JSON.stringify(rt.config)}`).toBeTruthy();
			expect(r1.dirtyMembers === 1 && dirtyMarked.includes("w1"), `a compaction config change must mark on-roster members dirty: ${JSON.stringify({ r1, dirtyMarked })}`).toBeTruthy();
			expect(poolUpdates.at(-1)?.memberCompaction?.bili, "RackPool must sync the latest memberCompaction immediately").toBe(false);
			const diskCfg = JSON.parse(readFileSync(paths.projectConfig, "utf8"));
			expect(diskCfg.memberCompaction.bili === false && diskCfg.memberCompaction.maxTokens === null, `project config.json must persist the null sentinel that clears the global value: ${JSON.stringify(diskCfg)}`).toBeTruthy();

			// 2) Run `/ordon setting set ...` and `--plain` through runOrdonCommand
			const notices: Array<{ msg: string; level?: string }> = [];
			const configEvents: Array<{ codemodeChanged?: boolean }> = [];
			const deps = {
				runtime: rt,
				ui: { enter() {}, attach() {}, exit() {}, refresh() {} },
				ctx: {
					cwd: dir,
					hasUI: true,
					ui: {
						notify(msg: string, level?: string) { notices.push({ msg, level }); },
						confirm: async () => true,
					},
				},
				resetAll() {},
				reviewPendingHire: async () => {},
				onConfigUpdated: (info: { codemodeChanged?: boolean }) => configEvents.push(info),
			};

			await runOrdonCommand("setting set codemode false", deps as unknown as CommandDeps);
			expect(rt.config.codemode, "a CLI codemode change must take effect immediately").toBe(false);
			expect(configEvents.at(-1)?.codemodeChanged, "a codemode change must notify the host to hot-swap the Boss toolset").toBe(true);

			await runOrdonCommand("settings set cloneInlineTokenLimit 80k", deps as unknown as CommandDeps);
			expect(rt.config.cloneInlineTokenLimit, `cloneInlineTokenLimit must parse 80k: ${rt.config.cloneInlineTokenLimit}`).toBe(80_000);

			await runOrdonCommand("settings set roleModels.worker anthropic/claude-sonnet-4-5", deps as unknown as CommandDeps);
			expect(rt.config.roleModels?.worker, "roleModels.worker must hot-update").toBe("anthropic/claude-sonnet-4-5");

			await runOrdonCommand("settings set roleModels.worker clear", deps as unknown as CommandDeps);
			expect(rt.config.roleModels?.worker, "roleModels.worker clear must remove the override").toBe(undefined);

			await runOrdonCommand("settings set roleThinking.reviewer high", deps as unknown as CommandDeps);
			expect(rt.config.roleThinking?.reviewer, "roleThinking.reviewer must hot-update").toBe("high");

			await runOrdonCommand("settings set maxTeamSize 15", deps as unknown as CommandDeps);
			expect(rt.config.maxTeamSize, "maxTeamSize must hot-update to 15").toBe(15);

			await runOrdonCommand("settings set directSpanRemindThreshold 9", deps as unknown as CommandDeps);
			expect(rt.config.directSpanRemindThreshold, "directSpanRemindThreshold must hot-update to 9").toBe(9);

			await runOrdonCommand("settings set directSpanRemindThreshold off", deps as unknown as CommandDeps);
			expect(rt.config.directSpanRemindThreshold, "directSpanRemindThreshold off must become 0").toBe(0);

			await runOrdonCommand("settings set directSpanRemindThreshold 7", deps as unknown as CommandDeps);
			expect(rt.config.directSpanRemindThreshold, "directSpanRemindThreshold must return to 7").toBe(7);

			await runOrdonCommand("settings set managerModels.1 anthropic/claude-opus-4-6", deps as unknown as CommandDeps);
			await runOrdonCommand("settings set managerModels.2 openai/gpt-5.3-codex", deps as unknown as CommandDeps);
			await runOrdonCommand("settings set managerThinking.2 medium", deps as unknown as CommandDeps);
			expect(rt.config.managerModels?.["1"]).toBe("anthropic/claude-opus-4-6");
			expect(rt.config.managerModels?.["2"]).toBe("openai/gpt-5.3-codex");
			expect(rt.config.managerThinking?.["2"]).toBe("medium");

			await runOrdonCommand("settings set managerModels.2 clear", deps as unknown as CommandDeps);
			expect(rt.config.managerModels?.["2"], "managerModels.2 clear must remove the level-2 manager override").toBe(undefined);

			await runOrdonCommand("settings set unknownKey foo", deps as unknown as CommandDeps);
			expect(
				notices.at(-1)?.level === "warning" && notices.at(-1)?.msg.includes("Unknown setting"),
				`an invalid key must warn in English under the default English mode: ${notices.at(-1)?.msg}`,
			).toBeTruthy();

			await runOrdonCommand("settings --plain", deps as unknown as CommandDeps);
			expect(
				notices.at(-1)?.msg.includes("Ordon Active Settings") &&
					notices.at(-1)?.msg.includes("maxTeamSize") &&
					notices.at(-1)?.msg.includes("directSpanRemindThreshold") &&
					notices.at(-1)?.msg.includes("memberCompaction.bili") &&
					notices.at(-1)?.msg.includes("cloneInlineTokenLimit"),
				`the default English plain summary must list the key settings: ${notices.at(-1)?.msg}`,
			).toBeTruthy();

			// 3) The interactive OrdonSettingsComponent: English by default, keeping all Chinese copy after the switch, left/right stepping, Enter numeric input and the tiered manager submenu
			let closed = false;
			const comp = new OrdonSettingsComponent(
				{
					getConfig: () => rt.config,
					getAvailableScopes: () => ["project", "team", "global"],
					getInitialScope: () => "project",
					describeScope: (s: string) => s,
					getAvailableModels: () => [
						{ provider: "openai", id: "gpt-5-mini" },
						{ provider: "anthropic", id: "claude-opus-4-6" },
					],
					applyPatch: (patch: Record<string, unknown>, scope: "team" | "project" | "global") => {
						const res = rt.updateConfig(patch, { scope });
						return { ok: true, message: `applied(${res.scope})`, config: rt.config };
					},
				},
				undefined,
				() => { closed = true; },
			);
			const initialScreen = comp.render(100).join("\n");
			expect(
				initialScreen.includes("Ordon Settings") &&
					initialScreen.includes("Project Language") &&
					initialScreen.includes("Member Bili Extension") &&
					initialScreen.includes("Member Compaction Trigger Ratio (%)"),
				`the default settings panel must be English: ${initialScreen}`,
			).toBeTruthy();

			// Item 0 is scope; down to item 1 `language` (currently en) and right switches to zh: the panel re-renders with the preserved Chinese copy
			comp.handleInput("\x1b[B");
			comp.handleInput("\x1b[C");
			expect(rt.config.language, "language must hot-switch to zh").toBe("zh");
			const zhScreen = comp.render(100).join("\n");
			expect(
				zhScreen.includes("Ordon 设置") &&
					zhScreen.includes("项目主体语言") &&
					zhScreen.includes("员工启用 Bili 扩展") &&
					zhScreen.includes("员工原生压缩触发比例"),
				`after switching to zh the Chinese copy must render completely: ${zhScreen}`,
			).toBeTruthy();

			// Down again to item 2, the "member Bili extension" toggle (currently false); Enter switches it back to true
			comp.handleInput("\x1b[B");
			comp.handleInput("\r");
			expect(rt.config.memberCompaction.bili, "Enter in the interactive panel toggles bili immediately").toBe(true);
			expect(comp.render(100).join("\n").includes("✓ applied(project)"), "the bottom status line must show the hot-apply feedback").toBeTruthy();

			// Navigate straight down to maxTeamSize (index 2 -> index 13, eleven down presses)
			for (let i = 0; i < 11; i += 1) comp.handleInput("\x1b[B");
			expect(comp.render(100).join("\n").includes("团队人数硬上限"), "the cursor must land on the maxTeamSize item").toBeTruthy();
			// Right steps +5 (15 -> 20), left steps -5 (20 -> 15)
			comp.handleInput("\x1b[C");
			expect(rt.config.maxTeamSize, "the right arrow must step +5").toBe(20);
			comp.handleInput("\x1b[D");
			expect(rt.config.maxTeamSize, "the left arrow must step -5").toBe(15);

			// Enter opens the numeric input: letters and symbols must be filtered out silently, only digits 0-9 are accepted
			comp.handleInput("\r");
			const numScreen = comp.render(100).join("\n");
			expect(numScreen.includes("仅限输入数字 0–9"), `Enter must open a digits-only input box: ${numScreen}`).toBeTruthy();
			comp.handleInput("\x15"); // Ctrl+U clears the current "15"
			comp.handleInput("a");
			comp.handleInput("-");
			comp.handleInput("2");
			comp.handleInput("x");
			comp.handleInput("4");
			comp.handleInput(".");
			comp.handleInput("\r");
			expect(rt.config.maxTeamSize, "digits-only input must filter non-digit characters and submit 24").toBe(24);

			// Two rows further down to the department-direct-report reminder count (index 13 -> index 15), then exercise left/right stepping
			comp.handleInput("\x1b[B");
			comp.handleInput("\x1b[B");
			expect(comp.render(100).join("\n").includes("划分部门直属提醒人数"), "the cursor must land on the department direct-report reminder item").toBeTruthy();
			comp.handleInput("\x1b[C");
			expect(rt.config.directSpanRemindThreshold, "the right arrow must step +1 (7 -> 8)").toBe(8);
			comp.handleInput("\x1b[D");
			expect(rt.config.directSpanRemindThreshold, "the left arrow must step -1 (8 -> 7)").toBe(7);

			// Up to the role and tiered-manager model (index 15 -> index 10, five up presses), Enter opens the multi-tier manager submenu
			for (let i = 0; i < 5; i += 1) comp.handleInput("\x1b[A");
			comp.handleInput("\r");
			const roleSubScreen = comp.render(100).join("\n");
			expect(
				roleSubScreen.includes("一级部长 (L1)") && roleSubScreen.includes("2 级部长 (L2)") && roleSubScreen.includes("继承 L1 部长"),
				`the multi-tier manager submenu must show L1 / L2 managers and the inheritance hint: ${roleSubScreen}`,
			).toBeTruthy();
			comp.handleInput("\x1b"); // Leave the submenu

			// Esc closes the panel
			comp.handleInput("\x1b");
			expect(closed, "Esc must trigger the close callback").toBe(true);
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});


it("/ordon settings: default team defaults to project layer (inherited by new teams), preserves explicit team overrides, and surfaces shadowed lower-layer writes", async () => {
	const { OrdonRuntime } = runtimeModule;
	const { ordonPaths } = __load11;
	const { runOrdonCommand } = __load6;
	const dir = mkdtempSync(join(tmpdir(), "ordon-settings-default-team-"));
	try {
		const paths = ordonPaths(dir);
		mkdirSync(join(dir, ".pi/ordon/teams/default"), { recursive: true });
		writeFileSync(
			paths.config,
			JSON.stringify(
				{
					bossDelivery: "steer",
					maxTeamSize: 12,
					managerModels: { "1": "team/model" },
					managerThinking: { "1": "high" },
					managerSkills: { "1": ["team-skill"] },
				},
				null,
				2,
			),
		);
		const rt = new OrdonRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
		rt.pool.setContext = async () => {};
		const notices: Array<{ msg: string; level?: string }> = [];
		const deps = {
			runtime: rt,
			ui: { enter() {}, attach() {}, exit() {}, refresh() {} },
			ctx: { cwd: dir, hasUI: true, ui: { notify(msg: string, level?: string) { notices.push({ msg, level }); }, confirm: async () => true } },
			resetAll() {},
			reviewPendingHire: async () => {},
		} as unknown as CommandDeps;
		try {
			// 1) An existing explicit team override stays effective and is not silently discarded or rewritten.
			expect(rt.config.bossDelivery, "seeded team override must stay effective").toBe("steer");
			expect(rt.config.maxTeamSize, "seeded team value must stay effective").toBe(12);
			// 2) Explicit --team writes update the team layer without clobbering sibling team overrides.
			await runOrdonCommand("settings set bossDelivery queue --team", deps);
			expect(rt.config.bossDelivery, "explicit --team write must take effect over the team layer").toBe("queue");
			const teamCfg = JSON.parse(readFileSync(paths.config, "utf8"));
			expect(teamCfg.bossDelivery, "explicit --team write lands in the team config").toBe("queue");
			expect(teamCfg.maxTeamSize, "writing one team key must preserve other explicit team values").toBe(12);
			expect(teamCfg.managerModels, "writing one team key must preserve manager model overrides").toEqual({ "1": "team/model" });
			expect(teamCfg.managerThinking, "writing one team key must preserve manager thinking overrides").toEqual({ "1": "high" });
			expect(teamCfg.managerSkills, "writing one team key must preserve manager skill overrides").toEqual({ "1": ["team-skill"] });
			expect(existsSync(paths.projectConfig), "explicit --team write must not create a project config").toBe(false);
			expect(notices.at(-1)?.msg, "receipt names the team layer").toContain("Saved & hot-applied (Team)");
			// 3) /ordon delivery writes the same team layer without clobbering sibling team keys.
			await runOrdonCommand("delivery steer", deps);
			expect(rt.config.bossDelivery).toBe("steer");
			const afterDelivery = JSON.parse(readFileSync(paths.config, "utf8"));
			expect(afterDelivery.bossDelivery).toBe("steer");
			expect(afterDelivery.maxTeamSize, "/ordon delivery must preserve explicit team keys").toBe(12);
			// 4) Default-team writes default to the project layer; when shadowed by an explicit team override, the receipt
			//    reports the effective value and source instead of claiming hot-applied.
			await runOrdonCommand("settings set bossDelivery auto", deps);
			expect(JSON.parse(readFileSync(paths.projectConfig, "utf8")).bossDelivery, "default-team write persists to project config").toBe("auto");
			expect(rt.config.bossDelivery, "team override remains effective").toBe("steer");
			const shadowReceipt = notices.at(-1)?.msg ?? "";
			expect(shadowReceipt).toContain("Saved to Project");
			expect(shadowReceipt, "shadowed receipt names the effective value and source layer").toContain("Overridden by Team layer: bossDelivery = steer");
			expect(shadowReceipt, "shadowed receipt must not claim hot-applied").not.toContain("hot-applied");
			// 5) The default scope view (project) also shows the effective value and source layer for shadowed keys.
			await runOrdonCommand("settings --plain", deps);
			const scopeView = notices.at(-1)?.msg ?? "";
			expect(scopeView).toContain(paths.projectConfig);
			expect(scopeView, "default project scope view reports the team override and effective value").toContain("Overridden by Team layer: bossDelivery = steer");
			// 5b) Manager-level model/thinking/skills overrides are compared and surfaced too, not just role-level keys.
			await runOrdonCommand("settings set managerModels.1 project/model --project", deps);
			const managerModelReceipt = notices.at(-1)?.msg ?? "";
			expect(managerModelReceipt).toContain("Saved to Project");
			expect(managerModelReceipt, "shadowed managerModels receipt shows effective team value").toContain(
				"Overridden by Team layer: managerModels.1 = team/model",
			);
			expect(managerModelReceipt, "shadowed managerModels write must not claim hot-applied").not.toContain("hot-applied");
			await runOrdonCommand("settings set managerThinking.1 low --project", deps);
			const managerThinkingReceipt = notices.at(-1)?.msg ?? "";
			expect(managerThinkingReceipt, "shadowed managerThinking receipt shows effective team value").toContain(
				"Overridden by Team layer: managerThinking.1 = high",
			);
			expect(managerThinkingReceipt, "shadowed managerThinking write must not claim hot-applied").not.toContain("hot-applied");
			await runOrdonCommand("settings set managerSkills.1 project-skill --project", deps);
			const managerSkillsReceipt = notices.at(-1)?.msg ?? "";
			expect(managerSkillsReceipt, "shadowed managerSkills receipt shows effective team value").toContain(
				"Overridden by Team layer: managerSkills.1 = team-skill",
			);
			expect(managerSkillsReceipt, "shadowed managerSkills write must not claim hot-applied").not.toContain("hot-applied");
			await runOrdonCommand("settings --plain --project", deps);
			const managerScopeView = notices.at(-1)?.msg ?? "";
			expect(managerScopeView, "project scope view surfaces managerModels team override").toContain(
				'managerModels = {"1":"team/model"}',
			);
			expect(managerScopeView, "project scope view surfaces managerThinking team override").toContain(
				'managerThinking = {"1":"high"}',
			);
			expect(managerScopeView, "project scope view surfaces managerSkills team override").toContain(
				'managerSkills = {"1":["team-skill"]}',
			);
			// 6) An unshadowed default-team write lands in project config, hot-applies, AND is inherited by new teams.
			await runOrdonCommand("settings set maxDepartmentDepth 4", deps);
			expect(rt.config.maxDepartmentDepth).toBe(4);
			expect(notices.at(-1)?.msg, "unshadowed default-team write is hot-applied to Project").toContain("Saved & hot-applied (Project)");
			const newTeamPaths = ordonPaths(dir, "sprint-inherited");
			const seeded = __loadConfig.resolveNewTeamSeedConfig(newTeamPaths, join(dir, "missing-global.json"));
			expect(seeded.config.maxDepartmentDepth, "new teams must inherit default-team project settings").toBe(4);
			// 7) Global writes shadowed by team/project report their effective source too.
			const globalFile = join(dir, "global-config.json");
			writeFileSync(globalFile, JSON.stringify({ bossDelivery: "auto", rackSize: 3 }, null, 2));
			const projectRaw = JSON.parse(readFileSync(paths.projectConfig, "utf8"));
			writeFileSync(paths.projectConfig, JSON.stringify({ ...projectRaw, rackSize: 5 }, null, 2));
			const globalShadowed = __loadConfig.findShadowedConfigKeys(paths, "global", ["bossDelivery", "rackSize"], globalFile);
			expect(globalShadowed.find((item) => item.key === "bossDelivery")?.source, "team wins when it overrides global").toBe("team");
			expect(globalShadowed.find((item) => item.key === "bossDelivery")?.effectiveValue).toBe("steer");
			expect(globalShadowed.find((item) => item.key === "rackSize")?.source, "project wins over global for keys the team does not set").toBe("project");
			expect(globalShadowed.find((item) => item.key === "rackSize")?.effectiveValue).toBe(5);
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});


it("/ordon clear (tmp cleanup only) and /ordon team clear (wipes a team) stay separated, plus the background TTL/size sweep", async () => {
	
	const { createTeamDir, projectTmpDir, ordonPaths } = __load11;
	const { clearProjectTmpDir, sweepProjectTmpDir } = __load13;
	const { ensureDirs } = __load10;
	const { runOrdonCommand } = __load6;
	const { readdirSync, symlinkSync, utimesSync } = await import("node:fs");
	const dir = mkdtempSync(join(tmpdir(), "ordon-tmp-clear-split-"));

	try {
		const defPaths = ordonPaths(dir, "default");
		ensureDirs(defPaths);
		expect(existsSync(defPaths.tmp) && defPaths.tmp === projectTmpDir(dir), `ensureDirs must create the project tmp directory automatically: ${defPaths.tmp}`).toBeTruthy();

		// 1) Background sweep: TTL expiry deletes old files, active nested files are protected, an oversized dir evicts oldest while keeping entries active within 1h, and external symlinks are not followed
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
		expect(!existsSync(expiredDir), "a temp directory older than 24h must be TTL-swept").toBeTruthy();
		expect(!existsSync(olderBig), "an old large file over the 600B cap and past the 1h protection window must be evicted").toBeTruthy();
		expect(existsSync(nestedFreshDir), "a directory with a file active 10 minutes ago must never be removed").toBeTruthy();
		expect(swept.removed.length >= 2 && swept.freedBytes >= 800, `the sweep statistics must be accurate: ${JSON.stringify(swept)}`).toBeTruthy();

		// 2) `/ordon clear` empties `.pi/ordon/tmp/` only and never touches team data; `--force` gives a migration hint
		writeFileSync(defPaths.team, JSON.stringify({ members: { w1: { name: "w1", role: "worker" } } }));
		const alphaPaths = createTeamDir(dir, "alpha");
		ensureDirs(alphaPaths);
		writeFileSync(alphaPaths.team, JSON.stringify({ members: { a1: { name: "a1", role: "worker" } } }));
		const notes: Array<{ text: string; level?: string }> = [];
		let resetCalls = 0;
		const deps = {
			runtime: {
				members: () => ["w1"],
				lines: () => [],
				costReport: () => [],
				focus: undefined,
				focusOn: () => ({ ok: true, who: "boss" }),
				config: { bossDelivery: "auto", language: "zh" },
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
				codenameOf: (n: string) => n,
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
					notify: (text: string, level?: string) => notes.push({ text, level }),
					confirm: async () => true,
				},
			},
			resetAll: () => { resetCalls += 1; },
			reviewPendingHire: async () => {},
			currentTeam: () => "default",
		};

		await runOrdonCommand("clear --force", deps as unknown as CommandDeps);
		expect(notes.at(-1)?.level === "warning" && notes.at(-1)?.text.includes("/ordon team clear"), `clear --force must point at team clear instead: ${JSON.stringify(notes.at(-1))}`).toBeTruthy();
		expect(existsSync(defPaths.team) && resetCalls === 0, "clear --force must not touch team data").toBeTruthy();

		await runOrdonCommand("clear", deps as unknown as CommandDeps);
		expect(existsSync(defPaths.tmp) && readdirSync(defPaths.tmp).length === 0, "/ordon clear must empty every tmp entry and keep the empty tmp directory").toBeTruthy();
		expect(readFileSync(outside, "utf8"), "clearing a symlink inside tmp must never delete the external target file").toBe("KEEP_OUTSIDE");
		expect(existsSync(defPaths.team) && existsSync(alphaPaths.team) && resetCalls === 0, "/ordon clear must never touch any team roster or trigger resetAll").toBeTruthy();

		// A second clear reports nothing to clear
		await runOrdonCommand("clear", deps as unknown as CommandDeps);
		expect(notes.at(-1)?.text.includes("已是空的"), `clear on an empty directory must give a friendly notice: ${notes.at(-1)?.text}`).toBeTruthy();

		// 3) `/ordon team clear alpha` empties a non-current team (without stopping the current team or triggering resetAll)
		await runOrdonCommand("team clear alpha", deps as unknown as CommandDeps);
		expect(existsSync(alphaPaths.root) && !existsSync(alphaPaths.team), "team clear alpha must wipe alpha data and keep the empty directory").toBeTruthy();
		expect(existsSync(defPaths.team) && resetCalls === 0, "wiping a non-current team must not affect the current team or trigger resetAll").toBeTruthy();

		// 4) `/ordon team clear` empties the current team (triggering resetAll, keeping the tmp directory itself)
		await runOrdonCommand("team clear", deps as unknown as CommandDeps);
		expect(!existsSync(defPaths.team) && resetCalls === 1, "team clear must wipe the current default team and reset").toBeTruthy();
		expect(existsSync(defPaths.tmp), "team clear must not destroy the project tmp directory").toBeTruthy();
		void clearProjectTmpDir;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("/ordon clear empties both legacy .ordon/tmp and sandbox .pi/ordon/tmp, while new projects never touch .ordon", () => {
	const { handleClearCommand } = __load8;
	const { projectTmpDirs } = __load11;
	const notes: string[] = [];
	const clearDeps = (cwd: string) =>
		({
			ctx: { cwd, ui: { notify: (text: string) => notes.push(text) } },
			runtime: { config: { language: "en" } },
		}) as unknown as CommandDeps;

	const legacy = mkdtempSync(join(tmpdir(), "ordon-clear-legacy-tmp-"));
	try {
		mkdirSync(join(legacy, ".ordon", "teams", "default"), { recursive: true });
		const legacyTmp = join(legacy, ".ordon", "tmp");
		const sandboxTmp = join(legacy, ".pi", "ordon", "tmp");
		expect(projectTmpDirs(legacy)).toEqual([legacyTmp, sandboxTmp]);
		for (const args of [["--tmp"], ["--all"]]) {
			mkdirSync(legacyTmp, { recursive: true });
			mkdirSync(sandboxTmp, { recursive: true });
			writeFileSync(join(legacyTmp, "legacy.log"), "legacy");
			writeFileSync(join(sandboxTmp, "sandbox.log"), "sandbox");
			writeFileSync(join(legacy, ".ordon", "teams", "default", "team.json"), "{}");

			handleClearCommand(args, clearDeps(legacy));
			expect(!existsSync(join(legacyTmp, "legacy.log")), `${args.join(" ")} must still clean legacy .ordon/tmp`).toBe(true);
			expect(!existsSync(join(sandboxTmp, "sandbox.log")), `${args.join(" ")} must also clean .pi/ordon/tmp`).toBe(true);
			expect(existsSync(join(legacy, ".ordon", "teams", "default", "team.json")), "clearing tmp must never touch legacy team data").toBe(true);
		}
		notes.length = 0;
		handleClearCommand(["--tmp"], clearDeps(legacy));
		expect(notes.at(-1)?.includes("already empty"), `an empty legacy pair must report empty: ${notes.at(-1)}`).toBe(true);
		notes.length = 0;
		handleClearCommand(["--bogus"], clearDeps(legacy));
		const legacyHint = notes.at(-1) ?? "";
		expect(
			legacyHint.includes(legacyTmp) && legacyHint.includes(sandboxTmp),
			`the invalid-arg hint must name both legacy tmp directories instead of only .pi/ordon/tmp: ${legacyHint}`,
		).toBe(true);
	} finally {
		rmSync(legacy, { recursive: true, force: true });
	}

	const fresh = mkdtempSync(join(tmpdir(), "ordon-clear-new-tmp-"));
	try {
		mkdirSync(join(fresh, ".pi", "ordon", "teams", "default"), { recursive: true });
		const freshTmp = join(fresh, ".pi", "ordon", "tmp");
		const legacyDecoy = join(fresh, ".ordon", "tmp");
		mkdirSync(freshTmp, { recursive: true });
		mkdirSync(legacyDecoy, { recursive: true });
		writeFileSync(join(freshTmp, "live.log"), "live");
		writeFileSync(join(legacyDecoy, "keep.log"), "keep");
		expect(projectTmpDirs(fresh)).toEqual([freshTmp]);

		handleClearCommand(["--all"], clearDeps(fresh));
		expect(!existsSync(join(freshTmp, "live.log")), "new projects must clear their .pi/ordon/tmp").toBe(true);
		expect(existsSync(join(legacyDecoy, "keep.log")), "new projects must never touch .ordon/tmp").toBe(true);
		notes.length = 0;
		handleClearCommand(["--bogus"], clearDeps(fresh));
		const freshHint = notes.at(-1) ?? "";
		expect(freshHint.includes(freshTmp), `the new-project hint must name .pi/ordon/tmp: ${freshHint}`).toBe(true);
		expect(!freshHint.includes(legacyDecoy), `the new-project hint must not mention an unused .ordon/tmp: ${freshHint}`).toBe(true);
	} finally {
		rmSync(fresh, { recursive: true, force: true });
	}
});

it("/ordon team clear treats a team literally named force as the target name, not the --force flag", async () => {
	const { createTeamDir, ordonPaths } = __load11;
	const { ensureDirs } = __load10;
	const { runOrdonCommand } = __load6;
	const dir = mkdtempSync(join(tmpdir(), "ordon-team-clear-force-"));
	try {
		const defPaths = ordonPaths(dir, "default");
		ensureDirs(defPaths);
		writeFileSync(defPaths.team, JSON.stringify({ members: { w1: { name: "w1", role: "worker" } } }));
		const forcePaths = createTeamDir(dir, "force");
		ensureDirs(forcePaths);
		writeFileSync(forcePaths.team, JSON.stringify({ members: { f1: { name: "f1", role: "worker" } } }));
		const notes: Array<{ text: string; level?: string }> = [];
		let resetCalls = 0;
		const deps = {
			runtime: {
				config: { bossDelivery: "auto", language: "en" },
				paths: defPaths,
				stopAndWait: async () => {},
				worktreeList: () => [],
				discardAllWorktrees: () => ({ ok: true, dropped: 0, droppedIds: [], failed: [], message: "" }),
			},
			ui: { enter() {}, attach() {}, exit() {}, refresh() {} },
			ctx: {
				cwd: dir,
				ui: {
					notify: (text: string, level?: string) => notes.push({ text, level }),
					confirm: async () => true,
				},
			},
			resetAll: () => { resetCalls += 1; },
			reviewPendingHire: async () => {},
			currentTeam: () => "default",
		};

		// The bare word `force` is a legal team name: it must wipe that team and leave the current team alone.
		await runOrdonCommand("team clear force", deps as unknown as CommandDeps);
		expect(!existsSync(forcePaths.team), `team clear force must wipe the force team: ${notes.at(-1)?.text}`).toBeTruthy();
		expect(existsSync(defPaths.team) && resetCalls === 0, `team clear force must not touch the current default team: ${notes.at(-1)?.text}`).toBeTruthy();
		expect(notes.at(-1)?.text.includes("force"), `the receipt must name the force team: ${notes.at(-1)?.text}`).toBeTruthy();

		// `--force` / `-f` still act as the flag (here combined with the same team name).
		ensureDirs(forcePaths);
		writeFileSync(forcePaths.team, JSON.stringify({ members: { f1: { name: "f1", role: "worker" } } }));
		await runOrdonCommand("team clear force --force", deps as unknown as CommandDeps);
		expect(!existsSync(forcePaths.team) && existsSync(defPaths.team) && resetCalls === 0, `team clear force --force must still target the force team: ${notes.at(-1)?.text}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});


it("/ordon dept and recall only signal external state changes when a mutation succeeds", async () => {
	const { runOrdonCommand } = __load6;
	const notices: Array<{ text: string; level?: string }> = [];
	let reanchors = 0;
	let failOps = false;
	let confirmOk = true;
	const reply = () => ({ ok: !failOps, message: failOps ? "refused" : "ok" });
	const deps = {
		runtime: {
			config: { bossDelivery: "auto", language: "en" },
			departmentLines: () => [{ name: "eng", depth: 1, manager: "l1", members: ["w1"], vacancy: false }],
			directMembers: () => ["d0"],
			codenameOf: (n: string) => n,
			moveMembers: async () => reply(),
			suspendDepartment: async () => reply(),
			createDepartment: async () => reply(),
			appointManager: async () => reply(),
			recall: async () => reply(),
			recalls: () => [],
		},
		ui: { enter() {}, attach() {}, exit() {}, refresh() {} },
		ctx: {
			cwd: process.cwd(),
			ui: {
				notify: (text: string, level?: string) => notices.push({ text, level }),
				confirm: async () => confirmOk,
			},
		},
		resetAll: () => {},
		reviewPendingHire: async () => {},
		onExternalStateChange: () => { reanchors += 1; },
	};
	const run = async (input: string): Promise<number> => {
		reanchors = 0;
		await runOrdonCommand(input, deps as unknown as CommandDeps);
		return reanchors;
	};

	// Read-only listings, usage errors, unknown subcommands and a cancelled confirm rewrite no state: they must not re-anchor.
	expect(await run("dept") === 0, "the dept listing is read-only and must not re-anchor").toBeTruthy();
	expect(await run("dept bogus") === 0, "an unknown dept subcommand must not re-anchor").toBeTruthy();
	expect(await run("dept move") === 0, "a dept usage error must not re-anchor").toBeTruthy();
	expect(await run("recall") === 0, "the recall listing is read-only and must not re-anchor").toBeTruthy();
	expect(await run("recall --dept") === 0, "a recall usage error must not re-anchor").toBeTruthy();
	confirmOk = false;
	expect(await run("dept suspend eng") === 0, "a cancelled suspend must not re-anchor").toBeTruthy();
	confirmOk = true;

	// Failed mutations must not re-anchor either.
	failOps = true;
	for (const input of ["dept move eng w1", "dept new eng l2", "dept lead eng l2", "dept suspend eng", "recall w1", "recall --dept eng"]) {
		expect(await run(input) === 0, `failed mutation "${input}" must not re-anchor`).toBeTruthy();
	}
	failOps = false;

	// Successful mutations signal exactly once.
	for (const input of ["dept move eng w1", "dept new eng l2", "dept lead eng l2", "dept suspend eng", "recall w1", "recall --dept eng"]) {
		expect(await run(input) === 1, `successful mutation "${input}" must re-anchor exactly once`).toBeTruthy();
	}
});


it("/ordon dept / recall echo wiring: zh echoes the backend messageZh verbatim, en echo has zero CJK", async () => {
	const { handleDeptCommand, handleRecallCommand } = __load8;
	// The backend receipt carries both an en `message` and a zh `messageZh` (same convention as the workflow layer); the command layer picks by UI language.
	const backend = {
		move: { en: "Moved w1 to eng.", zh: "已将 w1 调至 eng。" },
		suspend: { en: "Sent department \"ops\" on temporary leave", zh: "已将部门「ops」整批暂离" },
		create: { en: "Created department \"eng\" under l1", zh: "已建部门「eng」，部长 l1" },
		lead: { en: "Manager of \"eng\" is now l2", zh: "「eng」的部长已换成 l2" },
		recallDept: { en: "Recalled department \"eng\"", zh: "已整部门召回「eng」" },
		recallMember: { en: "Recalled w1", zh: "已召回 w1" },
	} as const;
	const makeDeps = (language: "en" | "zh") => {
		const notes: Array<{ msg: string; level?: string }> = [];
		const reply = (key: keyof typeof backend) => {
			const row = backend[key];
			return { ok: true, message: row.en, messageZh: row.zh };
		};
		const deps = {
			ctx: { ui: { notify: (msg: string, level?: string) => notes.push({ msg, level }), confirm: async () => true } },
			runtime: {
				config: { bossDelivery: "auto", language },
				moveMembers: async () => reply("move"),
				suspendDepartment: async () => reply("suspend"),
				createDepartment: async () => reply("create"),
				appointManager: async () => reply("lead"),
				recall: async (_target: string, opts?: { department?: boolean }) => reply(opts?.department ? "recallDept" : "recallMember"),
				recalls: () => [],
			},
		};
		return { deps: deps as unknown as CommandDeps, notes };
	};
	const cases: Array<{ key: keyof typeof backend; run: (deps: CommandDeps) => Promise<void> }> = [
		{ key: "move", run: (d) => handleDeptCommand(["move", "eng", "w1"], d) },
		{ key: "suspend", run: (d) => handleDeptCommand(["suspend", "ops"], d) },
		{ key: "create", run: (d) => handleDeptCommand(["new", "eng", "l1"], d) },
		{ key: "lead", run: (d) => handleDeptCommand(["lead", "eng", "l2"], d) },
		{ key: "recallDept", run: (d) => handleRecallCommand(["--dept", "eng"], "", d) },
		{ key: "recallMember", run: (d) => handleRecallCommand([], "w1", d) },
	];
	const cjk = /[\u4e00-\u9fff]/;
	for (const language of ["zh", "en"] as const) {
		for (const item of cases) {
			const { deps, notes } = makeDeps(language);
			await item.run(deps);
			const out = notes.at(-1)?.msg ?? "";
			const expected = backend[item.key];
			if (language === "zh") {
				expect(out === expected.zh, `the zh echo of ${item.key} must be the raw backend messageZh (not the en message): ${out}`).toBeTruthy();
			} else {
				expect(out === expected.en && !cjk.test(out), `the en echo of ${item.key} must use message and contain zero CJK: ${out}`).toBeTruthy();
			}
		}
	}
});

it("dept: quoted space-bearing member codenames work and ambiguous unquoted spans are refused before mutation", async () => {
	const { handleDeptCommand } = __load8;
	const calls: Array<{ op: string; name?: string; manager?: string; department?: string; members?: string[] }> = [];
	const notices: Array<{ msg: string; level?: string }> = [];
	const rows = [
		{ name: "w1", codename: "Ada Lovelace", role: "worker", department: "", state: "idle" },
		{ name: "Ada", codename: "Bob", role: "worker", department: "", state: "idle" },
		{ name: "Lovelace", codename: "Cy", role: "worker", department: "", state: "idle" },
		{ name: "w2", codename: "Sam", role: "worker", department: "", state: "idle" },
	];
	const deps = {
		ctx: {
			ui: {
				notify: (msg: string, level?: string) => notices.push({ msg, level }),
				confirm: async () => true,
			},
		},
		runtime: {
			config: { bossDelivery: "auto", language: "en" as "en" | "zh" },
			lines: () => rows,
			createDepartment: async (name: string, manager: string) => {
				calls.push({ op: "create", name, manager });
				return { ok: true, message: "created" };
			},
			moveMembers: async (department: string, members: string[]) => {
				calls.push({ op: "move", department, members });
				return { ok: true, message: "moved" };
			},
			appointManager: async (department: string, manager: string) => {
				calls.push({ op: "lead", department, manager });
				return { ok: true, message: "ok" };
			},
		},
	};

	await handleDeptCommand(["move", "cache", '"Ada', 'Lovelace"', "w2"], deps as unknown as CommandDeps);
	expect(
		calls.at(-1)?.op === "move" && calls.at(-1)?.members?.join("|") === "w1|w2",
		`quoted space-bearing codename + another member must resolve and move together: ${JSON.stringify(calls.at(-1))}`,
	).toBeTruthy();

	await handleDeptCommand(["new", "cache", '"Ada', 'Lovelace"'], deps as unknown as CommandDeps);
	expect(
		calls.at(-1)?.op === "create" && calls.at(-1)?.manager === "w1",
		`dept new must accept a quoted space-bearing codename and resolve it as manager: ${JSON.stringify(calls.at(-1))}`,
	).toBeTruthy();

	await handleDeptCommand(["lead", "cache", '"Ada', 'Lovelace"'], deps as unknown as CommandDeps);
	expect(
		calls.at(-1)?.op === "lead" && calls.at(-1)?.manager === "w1",
		`dept lead must accept a quoted space-bearing codename and resolve it as manager: ${JSON.stringify(calls.at(-1))}`,
	).toBeTruthy();

	const before = calls.length;
	notices.length = 0;
	await handleDeptCommand(["move", "cache", "Ada", "Lovelace"], deps as unknown as CommandDeps);
	expect(calls.length, "an ambiguous unquoted dept move must not reach runtime.moveMembers").toBe(before);
	const moveWarning = notices.at(-1)?.msg ?? "";
	expect(
		notices.at(-1)?.level === "warning" && moveWarning.includes("Ada Lovelace") && moveWarning.includes("w1") && moveWarning.includes("Quote"),
		`ambiguous move must refuse with candidate, internal id and quoting hint: ${JSON.stringify(notices)}`,
	).toBeTruthy();

	notices.length = 0;
	await handleDeptCommand(["new", "cache", "Ada", "Lovelace"], deps as unknown as CommandDeps);
	expect(calls.length, "an ambiguous unquoted dept new must not reach runtime.createDepartment").toBe(before);
	expect(
		notices.at(-1)?.level === "warning" && (notices.at(-1)?.msg ?? "").includes("Ada Lovelace") && (notices.at(-1)?.msg ?? "").includes("w1"),
		`ambiguous dept new must refuse with candidate and internal id: ${JSON.stringify(notices)}`,
	).toBeTruthy();

	notices.length = 0;
	await handleDeptCommand(["move", "cache", "w1", "w2"], deps as unknown as CommandDeps);
	expect(
		calls.at(-1)?.op === "move" && calls.at(-1)?.members?.join(",") === "w1,w2",
		`unambiguous multi-member move must stay unchanged: ${JSON.stringify(calls.at(-1))}`,
	).toBeTruthy();

	notices.length = 0;
	const beforeUnclosed = calls.length;
	await handleDeptCommand(["move", "cache", '"Ada', "Lovelace"], deps as unknown as CommandDeps);
	expect(calls.length, "an unclosed quote must not reach runtime.moveMembers").toBe(beforeUnclosed);
	expect(notices.at(-1)?.level === "warning", `an unclosed quote must warn: ${JSON.stringify(notices)}`).toBeTruthy();

	deps.runtime.config.language = "zh";
	notices.length = 0;
	await handleDeptCommand(["move", "cache", "Ada", "Lovelace"], deps as unknown as CommandDeps);
	expect(
		notices.at(-1)?.level === "warning" && (notices.at(-1)?.msg ?? "").includes("Ada Lovelace") && (notices.at(-1)?.msg ?? "").includes("w1") && notices.at(-1)?.msg !== moveWarning,
		`the zh ambiguity refusal must follow the configured language: ${JSON.stringify(notices)}`,
	).toBeTruthy();
});

it("/ordon clear --cache and --all clean .pi/ordon/sandbox-cache/ selectively, and /ordon team clear reclaims only that team's sandbox cache", async () => {
	const { createTeamDir, projectSandboxCacheDir, ordonPaths } = __load11;
	const { ensureDirs } = __load10;
	const { runOrdonCommand } = __load6;
	const { readdirSync, symlinkSync } = await import("node:fs");
	const dir = mkdtempSync(join(tmpdir(), "ordon-clear-cache-"));
	const outside = join(dir, "outside-cache-secret.txt");
	writeFileSync(outside, "KEEP_OUTSIDE_CACHE", "utf8");

	try {
		const defPaths = ordonPaths(dir, "default");
		ensureDirs(defPaths);
		writeFileSync(defPaths.team, JSON.stringify({ members: { w1: { name: "w1", role: "worker" } } }));
		const alphaPaths = createTeamDir(dir, "alpha");
		ensureDirs(alphaPaths);
		writeFileSync(alphaPaths.team, JSON.stringify({ members: { w1: { name: "w1", role: "worker" } } }));

		const cacheRoot = projectSandboxCacheDir(dir);
		mkdirSync(join(cacheRoot, "default", "w1", "go-build"), { recursive: true });
		writeFileSync(join(cacheRoot, "default", "w1", "go-build", "a.obj"), "x".repeat(4096));
		mkdirSync(join(cacheRoot, "alpha", "w1", "cargo-target"), { recursive: true });
		writeFileSync(join(cacheRoot, "alpha", "w1", "cargo-target", "b.rlib"), "y".repeat(4096));
		symlinkSync(outside, join(cacheRoot, "ext-link"));
		writeFileSync(join(defPaths.tmp, "scratch.log"), "tmp-data");

		const notes: Array<{ text: string; level?: string }> = [];
		const deps = {
			runtime: {
				members: () => ["w1"],
				lines: () => [],
				costReport: () => [],
				focus: undefined,
				focusOn: () => ({ ok: true, who: "boss" }),
				config: { bossDelivery: "auto", language: "en" },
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
				codenameOf: (n: string) => n,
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
					notify: (text: string, level?: string) => notes.push({ text, level }),
					confirm: async () => true,
				},
			},
			resetAll: () => {},
			reviewPendingHire: async () => {},
			currentTeam: () => "default",
		};

		// 1) Bare `/ordon clear` cleans only `tmp/` and preserves warm `sandbox-cache/`.
		await runOrdonCommand("clear", deps as unknown as CommandDeps);
		expect(readdirSync(defPaths.tmp).length).toBe(0);
		expect(existsSync(join(cacheRoot, "default", "w1", "go-build", "a.obj"))).toBe(true);
		expect(existsSync(join(cacheRoot, "alpha", "w1", "cargo-target", "b.rlib"))).toBe(true);

		// 2) `/ordon team clear alpha` reclaims `sandbox-cache/alpha` automatically while keeping `sandbox-cache/default`.
		await runOrdonCommand("team clear alpha", deps as unknown as CommandDeps);
		expect(existsSync(join(cacheRoot, "alpha"))).toBe(false);
		expect(existsSync(join(cacheRoot, "default", "w1", "go-build", "a.obj"))).toBe(true);

		// 3) `/ordon clear --cache` clears `sandbox-cache/` without touching `tmp/` or following symlinks.
		writeFileSync(join(defPaths.tmp, "keep-tmp.log"), "stay");
		await runOrdonCommand("clear --cache", deps as unknown as CommandDeps);
		expect(readdirSync(cacheRoot).length).toBe(0);
		expect(notes.at(-1)?.text).toContain("Cleaned sandbox cache");
		expect(existsSync(join(defPaths.tmp, "keep-tmp.log"))).toBe(true);
		expect(readFileSync(outside, "utf8")).toBe("KEEP_OUTSIDE_CACHE");
		expect(existsSync(defPaths.team)).toBe(true);

		// Repeat `--cache` when empty gives friendly empty message.
		await runOrdonCommand("clear --cache", deps as unknown as CommandDeps);
		expect(notes.at(-1)?.text).toContain("is already empty");

		// 4) `/ordon clear --all` cleans both `tmp/` and `sandbox-cache/` in one command.
		mkdirSync(join(cacheRoot, "default", "boss"), { recursive: true });
		writeFileSync(join(cacheRoot, "default", "boss", "c.bin"), "z".repeat(2048));
		await runOrdonCommand("clear --all", deps as unknown as CommandDeps);
		expect(readdirSync(defPaths.tmp).length).toBe(0);
		expect(readdirSync(cacheRoot).length).toBe(0);
		expect(notes.at(-1)?.text).toContain("Cleaned temp");
		expect(notes.at(-1)?.text).toContain("sandbox cache");
		await new Promise((r) => setTimeout(r, 40));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
