import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DefaultResourceLoader } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { collectAvailableSkills } from "../../src/extension/commands.js";
import { loadConfig, mergeRawConfigs, patchConfigFile, type ConfigPatch, type ConfigScope } from "../../src/project/config.js";
import { stewardPaths } from "../../src/project/paths.js";
import {
	ALL_LOADED_SKILLS_WILDCARD,
	filterMemberSkills,
	resolveMemberSkillsConfig,
	type ModelResolutionTeamLike,
} from "../../src/rack/model-spec.js";
import { DEFAULT_CONFIG, type StewardConfig } from "../../src/team/types.js";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.js";
import {
	formatSettingsSummary,
	parseSettingCliAssignment,
	StewardSettingsComponent,
	type AvailableSkillOption,
	type StewardSettingsBridge,
} from "../../src/tui/settings.js";
import { StewardRuntime } from "../../src/workflow/runtime.js";

const tempDirs: string[] = [];
function mkTemp(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writeSkillFile(rootDir: string, name: string, description: string): string {
	const skillDir = join(rootDir, name);
	mkdirSync(skillDir, { recursive: true });
	const file = join(skillDir, "SKILL.md");
	writeFileSync(file, `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`, "utf8");
	return file;
}

describe("member skill isolation and per-tier resolution", () => {
	const team: ModelResolutionTeamLike = {
		departments: [
			{ name: "eng", manager: "m1" },
			{ name: "reliability", manager: "m2", parent: "eng" },
		],
		members: {
			m1: { name: "m1", role: "manager", department: "eng" },
			m2: { name: "m2", role: "manager", department: "reliability" },
			w1: { name: "w1", role: "worker", department: "reliability" },
			r1: { name: "r1", role: "reviewer", department: "eng" },
			e1: { name: "e1", role: "explorer", department: "" },
		},
	};

	it("defaults to all skills disabled for every role and manager level", () => {
		expect(resolveMemberSkillsConfig({ role: "manager", department: "eng" }, {}, team)).toEqual([]);
		expect(resolveMemberSkillsConfig({ role: "manager", department: "reliability" }, {}, team)).toEqual([]);
		expect(resolveMemberSkillsConfig({ role: "worker", department: "reliability" }, {}, team)).toEqual([]);
		expect(resolveMemberSkillsConfig({ role: "reviewer", department: "eng" }, {}, team)).toEqual([]);
		expect(resolveMemberSkillsConfig({ role: "explorer", department: "" }, {}, team)).toEqual([]);

		const loaded = [{ name: "pi-subagents" }, { name: "using-superpowers" }, { name: "ponytail" }];
		expect(filterMemberSkills(loaded, [])).toEqual([]);
	});

	it("resolves per-level manager inheritance, explicit empty-list override, legacy roleSkills.manager, and wildcard", () => {
		const cfg = {
			managerSkills: { "1": ["systematic-debugging", "ponytail"] },
			roleSkills: { worker: ["test-driven-development"], reviewer: [ALL_LOADED_SKILLS_WILDCARD] },
		};
		expect(resolveMemberSkillsConfig({ role: "manager", department: "eng" }, cfg, team)).toEqual([
			"systematic-debugging",
			"ponytail",
		]);
		expect(resolveMemberSkillsConfig({ role: "manager", department: "reliability" }, cfg, team)).toEqual([
			"systematic-debugging",
			"ponytail",
		]);
		expect(resolveMemberSkillsConfig({ role: "worker", department: "reliability" }, cfg, team)).toEqual([
			"test-driven-development",
		]);
		expect(resolveMemberSkillsConfig({ role: "reviewer", department: "eng" }, cfg, team)).toEqual(["*"]);
		expect(resolveMemberSkillsConfig({ role: "explorer", department: "" }, cfg, team)).toEqual([]);

		// L2 explicitly disables all skills even though L1 enabled two.
		const overrideOff = {
			managerSkills: { "1": ["systematic-debugging"], "2": [] },
		};
		expect(resolveMemberSkillsConfig({ role: "manager", department: "eng" }, overrideOff, team)).toEqual([
			"systematic-debugging",
		]);
		expect(resolveMemberSkillsConfig({ role: "manager", department: "reliability" }, overrideOff, team)).toEqual([]);

		// Legacy roleSkills.manager acts as L1 fallback when managerSkills["1"] is unset.
		const legacy = { roleSkills: { manager: ["ponytail"] } };
		expect(resolveMemberSkillsConfig({ role: "manager", department: "eng" }, legacy, team)).toEqual(["ponytail"]);
		expect(resolveMemberSkillsConfig({ role: "manager", department: "reliability" }, legacy, team)).toEqual(["ponytail"]);

		const loaded = [{ name: "pi-subagents" }, { name: "ponytail" }, { name: "systematic-debugging" }];
		expect(filterMemberSkills(loaded, ["ponytail"]).map((s) => s.name)).toEqual(["ponytail"]);
		expect(filterMemberSkills(loaded, ["*"]).map((s) => s.name)).toEqual([
			"pi-subagents",
			"ponytail",
			"systematic-debugging",
		]);
	});

	it("merges roleSkills and managerSkills across global → project → team config layers", () => {
		const dir = mkTemp("steward-skills-cfg-");
		const globalCfg = join(dir, "global-config.json");
		const projectDir = join(dir, "repo");
		mkdirSync(projectDir, { recursive: true });
		const paths = stewardPaths(projectDir, "alpha");

		patchConfigFile(globalCfg, {
			roleSkills: { worker: ["ponytail", "systematic-debugging"], reviewer: ["verification-before-completion"] },
			managerSkills: { "1": ["ponytail"] },
		});
		patchConfigFile(
			paths.projectConfig,
			{
				roleSkills: { worker: null },
				managerSkills: { "2": [] },
			},
			{ clearWithNull: true },
		);
		patchConfigFile(
			paths.config,
			{
				roleSkills: { explorer: ["systematic-debugging"] },
			},
			{ clearWithNull: true },
		);

		const merged = loadConfig(paths, globalCfg);
		expect(merged.roleSkills?.worker).toBeUndefined();
		expect(merged.roleSkills?.reviewer).toEqual(["verification-before-completion"]);
		expect(merged.roleSkills?.explorer).toEqual(["systematic-debugging"]);
		expect(merged.managerSkills?.["1"]).toEqual(["ponytail"]);
		expect(merged.managerSkills?.["2"]).toEqual([]);

		// Illegal types in an upper layer do not clobber valid lower-layer skill lists.
		const rawMerged = mergeRawConfigs(
			{ roleSkills: { worker: ["ponytail"] }, managerSkills: { "1": ["ponytail"] } },
			{ roleSkills: { worker: "not-an-array" }, managerSkills: { "1": [123] } },
		);
		expect((rawMerged?.roleSkills as Record<string, unknown>)?.worker).toEqual(["ponytail"]);
		expect((rawMerged?.managerSkills as Record<string, unknown>)?.["1"]).toEqual(["ponytail"]);
	});

	it("real DefaultResourceLoader blocks initial and extension-discovered skills when disabled, and exposes only allowlisted ones", async () => {
		const dir = mkTemp("steward-loader-skills-");
		const cwd = join(dir, "repo");
		const agentDir = join(dir, "agent");
		const extSkillsDir = join(dir, "ext-skills");
		mkdirSync(join(cwd, ".pi", "skills"), { recursive: true });
		mkdirSync(join(agentDir, "skills"), { recursive: true });
		mkdirSync(extSkillsDir, { recursive: true });

		writeSkillFile(join(cwd, ".pi", "skills"), "repo-guide", "Repo-specific guide");
		writeSkillFile(join(agentDir, "skills"), "ponytail", "Lazy dev skill");
		writeSkillFile(join(agentDir, "skills"), "using-superpowers", "Conflicting global workflow");
		const extSubagentsSkill = writeSkillFile(extSkillsDir, "pi-subagents", "Subagent delegation skill");

		// 1. Default (`[]`): blocks both initial skills and extension `extendResources` skills.
		const blockedLoader = new DefaultResourceLoader({
			cwd,
			agentDir,
			noExtensions: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
			noSkills: true,
			skillsOverride: (result) => ({
				skills: filterMemberSkills(result.skills, []),
				diagnostics: [],
			}),
		});
		await blockedLoader.reload();
		expect(blockedLoader.getSkills().skills).toEqual([]);
		blockedLoader.extendResources({
			skillPaths: [{ path: extSubagentsSkill, metadata: { source: "npm:pi-subagents", scope: "user", origin: "package" } }],
		});
		expect(blockedLoader.getSkills().skills).toEqual([]);

		// 2. Explicit allowlist (`["ponytail", "repo-guide"]`): keeps only those two, drops `using-superpowers` and `pi-subagents`.
		const allowed = ["ponytail", "repo-guide"];
		const selectiveLoader = new DefaultResourceLoader({
			cwd,
			agentDir,
			noExtensions: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
			skillsOverride: (result) => ({
				skills: filterMemberSkills(result.skills, allowed),
				diagnostics: result.diagnostics,
			}),
		});
		await selectiveLoader.reload();
		selectiveLoader.extendResources({
			skillPaths: [{ path: extSubagentsSkill, metadata: { source: "npm:pi-subagents", scope: "user", origin: "package" } }],
		});
		expect(selectiveLoader.getSkills().skills.map((s) => s.name).sort()).toEqual(["ponytail", "repo-guide"]);
	});
});

describe("settings skill discovery, CLI parsing, and TUI multi-select", () => {
	it("collectAvailableSkills extracts only Pi-loaded skill commands with source labels", () => {
		const skills = collectAvailableSkills([
			{ name: "steward", description: "Steward cmd", source: "extension" },
			{ name: "review", description: "Prompt template", source: "prompt" },
			{
				name: "skill:pi-subagents",
				description: "Delegate to subagents",
				source: "skill",
				sourceInfo: { scope: "user", origin: "package", source: "npm:pi-subagents" },
			},
			{
				name: "skill:ponytail",
				description: "Smallest change",
				source: "skill",
				sourceInfo: { scope: "user", origin: "top-level", source: "local" },
			},
			{
				name: "skill:repo-migrations",
				description: "Repo DB migrations",
				source: "skill",
				sourceInfo: { scope: "project", origin: "top-level", source: "local" },
			},
			{ name: "skill:ponytail", description: "Duplicate", source: "skill" },
		]);
		expect(skills).toEqual([
			{ name: "pi-subagents", description: "Delegate to subagents", source: "npm:pi-subagents" },
			{ name: "ponytail", description: "Smallest change", source: "user" },
			{ name: "repo-migrations", description: "Repo DB migrations", source: "project" },
		]);
	});

	it("parses roleSkills and managerSkills CLI assignments and includes them in plain summary", () => {
		const workerList = parseSettingCliAssignment("roleSkills.worker", "systematic-debugging, ponytail", "en");
		expect(workerList.ok).toBe(true);
		if (workerList.ok) expect(workerList.patch).toEqual({ roleSkills: { worker: ["systematic-debugging", "ponytail"] } });

		const workerNone = parseSettingCliAssignment("roleSkills.worker", "none", "en");
		expect(workerNone.ok).toBe(true);
		if (workerNone.ok) expect(workerNone.patch).toEqual({ roleSkills: { worker: null } });

		const workerAll = parseSettingCliAssignment("roleSkills.worker", "all", "en");
		expect(workerAll.ok).toBe(true);
		if (workerAll.ok) expect(workerAll.patch).toEqual({ roleSkills: { worker: ["*"] } });

		const l1Clear = parseSettingCliAssignment("managerSkills.1", "none", "en");
		expect(l1Clear.ok).toBe(true);
		if (l1Clear.ok) expect(l1Clear.patch).toEqual({ managerSkills: { "1": null }, roleSkills: { manager: null } });

		const l2Off = parseSettingCliAssignment("managerSkills.2", "none", "en");
		expect(l2Off.ok).toBe(true);
		if (l2Off.ok) expect(l2Off.patch).toEqual({ managerSkills: { "2": [] } });

		const l2Inherit = parseSettingCliAssignment("managerSkills.2", "inherit", "en");
		expect(l2Inherit.ok).toBe(true);
		if (l2Inherit.ok) expect(l2Inherit.patch).toEqual({ managerSkills: { "2": null } });

		expect(parseSettingCliAssignment("managerSkills.0", "ponytail", "en").ok).toBe(false);
		expect(parseSettingCliAssignment("roleSkills.boss", "ponytail", "en").ok).toBe(false);

		const summaryDefault = formatSettingsSummary(DEFAULT_CONFIG, "/tmp/config.json");
		expect(summaryDefault).toContain("roleSkills / managerSkills");
		expect(summaryDefault).toContain("All disabled (default)");

		const summaryConfigured = formatSettingsSummary(
			{ ...DEFAULT_CONFIG, managerSkills: { "1": ["ponytail"] }, roleSkills: { worker: ["ponytail", "tdd"] } },
			"/tmp/config.json",
		);
		expect(summaryConfigured).toContain("L1=ponytail, worker=2");
	});

	it("interactive TUI Role & Manager Skills submenu supports per-tier multi-select, enable-all, disable-all, and L2 inherit", () => {
		const loadedSkills: AvailableSkillOption[] = [
			{ name: "pi-subagents", description: "Delegate to subagents", source: "npm:pi-subagents" },
			{ name: "ponytail", description: "Smallest change", source: "user" },
			{ name: "systematic-debugging", description: "Root-cause debugging", source: "user" },
		];
		let cfg: StewardConfig = { ...DEFAULT_CONFIG, maxDepartmentDepth: 2 };
		const patches: ConfigPatch[] = [];

		const applyLocalPatch = (patch: ConfigPatch): void => {
			patches.push(patch);
			if (patch.roleSkills) {
				const next = { ...(cfg.roleSkills ?? {}) };
				for (const [k, v] of Object.entries(patch.roleSkills)) {
					if (v === null) delete next[k as keyof typeof next];
					else if (Array.isArray(v)) next[k as keyof typeof next] = [...v];
				}
				cfg = { ...cfg, roleSkills: Object.keys(next).length ? next : undefined };
			}
			if (patch.managerSkills) {
				const next = { ...(cfg.managerSkills ?? {}) };
				for (const [k, v] of Object.entries(patch.managerSkills)) {
					if (v === null) delete next[k];
					else if (Array.isArray(v)) next[k] = [...v];
				}
				cfg = { ...cfg, managerSkills: Object.keys(next).length ? next : undefined };
			}
		};

		const bridge: StewardSettingsBridge = {
			getConfig: () => cfg,
			getAvailableScopes: () => ["project", "global"] as const,
			getInitialScope: () => "project",
			describeScope: (s: ConfigScope) => s,
			getAvailableModels: () => [],
			getAvailableSkills: () => loadedSkills,
			applyPatch: (patch) => {
				applyLocalPatch(patch);
				return { ok: true, message: "Saved", config: cfg };
			},
		};

		const ui = new StewardSettingsComponent(bridge, undefined, () => {});
		// Filter directly to "Role & Manager Skills"
		for (const ch of "skills") ui.handleInput(ch);
		expect(ui.render(100).join("\n")).toContain("Role & Manager Skills");
		expect(ui.render(100).join("\n")).toContain("All disabled (default)");

		// Enter RoleSkillsSubmenu (shows Manager L1, Manager L2, Worker, Reviewer, Explorer)
		ui.handleInput("\r");
		const tierLines = ui.render(100).join("\n");
		expect(tierLines).toContain("Manager L1");
		expect(tierLines).toContain("Manager L2");
		expect(tierLines).toContain("Worker");

		// Open Manager L1 (index 0) → SkillMultiSelectSubmenu
		ui.handleInput("\r");
		const l1View = ui.render(100).join("\n");
		expect(l1View).toContain("Disable all skills");
		expect(l1View).toContain("Enable all loaded (3)");
		expect(l1View).toContain("[ ] pi-subagents");
		expect(l1View).toContain("[ ] ponytail");

		// Move down to "Enable all loaded (3)" (index 1) and activate
		ui.handleInput("\x1b[B");
		ui.handleInput("\r");
		expect(cfg.managerSkills?.["1"]).toEqual(["pi-subagents", "ponytail", "systematic-debugging"]);

		// Move down 1 to "pi-subagents" (index 2) and uncheck it with Space
		ui.handleInput("\x1b[B");
		ui.handleInput(" ");
		expect(cfg.managerSkills?.["1"]).toEqual(["ponytail", "systematic-debugging"]);
		expect(ui.render(100).join("\n")).toContain("[ ] pi-subagents");
		expect(ui.render(100).join("\n")).toContain("[✓] ponytail");

		// Esc back to RoleSkillsSubmenu, move to Manager L2 (index 1), open it
		ui.handleInput("\x1b");
		expect(ui.render(100).join("\n")).toContain("ponytail, systematic-debugging");
		ui.handleInput("\x1b[B");
		ui.handleInput("\r");
		const l2InheritedView = ui.render(100).join("\n");
		// L2 starts inheriting L1's two skills
		expect(l2InheritedView).toContain("Follow L1");
		expect(l2InheritedView).toContain("[✓] ponytail");

		// Move to "Disable all skills" (index 1, right below "Follow L1") and activate → explicit `[]` override
		ui.handleInput("\x1b[B");
		ui.handleInput("\r");
		expect(cfg.managerSkills?.["2"]).toEqual([]);

		// Move back up to "Follow L1" (index 0) and activate → clears override (`null`)
		ui.handleInput("\x1b[A");
		ui.handleInput("\r");
		expect(cfg.managerSkills?.["2"]).toBeUndefined();
		expect(patches.length).toBeGreaterThanOrEqual(4);
	});

	it("StewardRuntime.updateConfig hot-updates member skill bindings without disrupting unaffected roles", async () => {
		const dir = mkTemp("steward-skills-runtime-");
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "w1", role: "worker", department: "" },
			{ name: "r1", role: "reviewer", department: "" },
		]);
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => true });
		try {
			rt.start();
			const res = rt.updateConfig(
				{ roleSkills: { worker: ["ponytail"] } },
				{ scope: "project", globalConfigPath: "" },
			);
			expect(res.config.roleSkills).toEqual({ worker: ["ponytail"] });
			expect(res.dirtyMembers).toBe(2);
			// Verify RackPool holds the resolved skills per member (`w1` gets ["ponytail"], `r1` keeps []).
			const poolInternals = rt.pool as unknown as {
				memberRole: Map<string, { skills?: string[] }>;
				rolesToRefresh: Set<string>;
			};
			expect(poolInternals.memberRole.get("w1")?.skills).toEqual(["ponytail"]);
			expect(poolInternals.memberRole.get("r1")?.skills).toEqual([]);
			expect(poolInternals.rolesToRefresh.has("w1")).toBe(true);
			expect(poolInternals.rolesToRefresh.has("r1")).toBe(false);
		} finally {
			await rt.stopAndWait();
		}
	});
});
