import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { loadConfig, patchConfigFile } from "../../src/project/config.js";
import { stewardPaths } from "../../src/project/paths.js";
import { resolveMemberModelConfig, type ModelResolutionTeamLike } from "../../src/rack/model-spec.js";
import { createDepartment } from "../../src/team/department.js";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.js";
import { StewardRuntime } from "../../src/workflow/runtime.js";

function sampleHierarchyTeam(overrides?: { l1Model?: string; l1Thinking?: "high" | "medium"; l2Model?: string }): ModelResolutionTeamLike {
	return {
		departments: [
			{ name: "platform", manager: "l1" },
			{ name: "storage", manager: "l2", parent: "platform" },
			{ name: "wal", manager: "l3", parent: "storage" },
		],
		members: {
			l1: {
				name: "l1",
				role: "manager",
				department: "platform",
				...(overrides?.l1Model ? { model: overrides.l1Model } : {}),
				...(overrides?.l1Thinking ? { thinkingLevel: overrides.l1Thinking } : {}),
			},
			l2: {
				name: "l2",
				role: "manager",
				department: "storage",
				...(overrides?.l2Model ? { model: overrides.l2Model } : {}),
			},
			l3: {
				name: "l3",
				role: "manager",
				department: "wal",
			},
			w1: {
				name: "w1",
				role: "worker",
				department: "storage",
			},
		},
	};
}

it("multi-level manager models and thinking levels: configured independently per department depth, unconfigured levels inherit the direct supervisor step by step (including a single-member override upstream) up to Boss, and the legacy roleModels.manager stays compatible", () => {
	const boss = { model: "anthropic/claude-opus-4-6", thinkingLevel: "high" as const };
	const team = sampleHierarchyTeam();

	// 1) Nothing configured: L1 / L2 / L3 all inherit the Boss model and thinking level
	expect(resolveMemberModelConfig(team.members.l1!, {}, boss, team)).toEqual(boss);
	expect(resolveMemberModelConfig(team.members.l2!, {}, boss, team)).toEqual(boss);
	expect(resolveMemberModelConfig(team.members.l3!, {}, boss, team)).toEqual(boss);

	// 2) Only L1 configured (managerModels["1"] / managerThinking["1"]): L2 and L3 inherit L1 automatically
	const cfgL1Only = {
		managerModels: { "1": "anthropic/claude-sonnet-4-6" },
		managerThinking: { "1": "medium" as const },
	};
	expect(resolveMemberModelConfig(team.members.l1!, cfgL1Only, boss, team)).toEqual({
		model: "anthropic/claude-sonnet-4-6",
		thinkingLevel: "medium",
	});
	expect(resolveMemberModelConfig(team.members.l2!, cfgL1Only, boss, team)).toEqual({
		model: "anthropic/claude-sonnet-4-6",
		thinkingLevel: "medium",
	});
	expect(resolveMemberModelConfig(team.members.l3!, cfgL1Only, boss, team)).toEqual({
		model: "anthropic/claude-sonnet-4-6",
		thinkingLevel: "medium",
	});

	// 3) L1 and L2 configured separately: L2 uses L2, and the unconfigured L3 inherits its direct supervisor L2
	const cfgL1L2 = {
		managerModels: { "1": "anthropic/claude-opus-4-6", "2": "openai/gpt-5.3-codex" },
		managerThinking: { "1": "high" as const, "2": "low" as const },
	};
	expect(resolveMemberModelConfig(team.members.l1!, cfgL1L2, boss, team)).toEqual({
		model: "anthropic/claude-opus-4-6",
		thinkingLevel: "high",
	});
	expect(resolveMemberModelConfig(team.members.l2!, cfgL1L2, boss, team)).toEqual({
		model: "openai/gpt-5.3-codex",
		thinkingLevel: "low",
	});
	expect(resolveMemberModelConfig(team.members.l3!, cfgL1L2, boss, team)).toEqual({
		model: "openai/gpt-5.3-codex",
		thinkingLevel: "low",
	});

	// 4) When the direct supervisor has a single-member model/thinkingLevel override, an unconfigured lower-level manager inherits the supervisor's effective model first
	const teamWithL1Override = sampleHierarchyTeam({ l1Model: "google/gemini-2.5-pro", l1Thinking: "medium" });
	expect(resolveMemberModelConfig(teamWithL1Override.members.l2!, cfgL1Only, boss, teamWithL1Override)).toEqual({
		model: "google/gemini-2.5-pro",
		thinkingLevel: "medium",
	});

	// 5) Backward compatible with the old roleModels.manager / roleThinking.manager as the L1 fallback, without affecting workers
	const legacyCfg = {
		roleModels: { manager: "openai/gpt-5", worker: "openai/gpt-5-mini" },
		roleThinking: { manager: "low" as const },
	};
	expect(resolveMemberModelConfig(team.members.l1!, legacyCfg, boss, team)).toEqual({
		model: "openai/gpt-5",
		thinkingLevel: "low",
	});
	expect(resolveMemberModelConfig(team.members.l2!, legacyCfg, boss, team)).toEqual({
		model: "openai/gpt-5",
		thinkingLevel: "low",
	});
	expect(resolveMemberModelConfig(team.members.w1!, legacyCfg, boss, team)).toEqual({
		model: "openai/gpt-5-mini",
	});
});

it("managerModels / managerThinking three-layer merge clearing and runtime.updateConfig hot reload", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-mgr-models-"));
	const globalDir = join(dir, "fake-global");
	mkdirSync(globalDir, { recursive: true });
	const globalCfg = join(globalDir, "config.json");
	writeFileSync(
		globalCfg,
		JSON.stringify({
			language: "zh",
			hireApprovalMinSize: 12,
			managerModels: { "1": "anthropic/claude-opus-4-6", "2": "openai/gpt-5.3-codex" },
			managerThinking: { "1": "high", "2": "medium" },
		}),
	);

	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "l1", codename: "Mgr One", role: "manager", department: "eng" },
			{ name: "l2", codename: "Mgr Two", role: "worker", department: "eng" },
		]);
		createDepartment(team, paths, { name: "sub", manager: "l2", parent: "eng" });
		saveTeam(paths, team);

		// The project layer clears the L2 override: a null sentinel masks the global L2 while the global L1 is kept
		patchConfigFile(paths.projectConfig, { managerModels: { "2": null }, managerThinking: { "2": null } }, { clearWithNull: true });
		const merged = loadConfig(paths, globalCfg);
		expect(merged.language).toBe("zh");
		expect(merged.hireApprovalMinSize).toBe(12);
		expect(merged.managerModels).toEqual({ "1": "anthropic/claude-opus-4-6" });
		expect(merged.managerThinking).toEqual({ "1": "high" });

		// Runtime hot-updates managerModels.2 and verifies it takes effect immediately through resolvedModelOf
		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		rt.pool.setContext = async () => {};
		try {
			rt.setDefaultModel({ model: "anthropic/claude-opus-4-6", thinkingLevel: "high" });
			rt.updateConfig({ managerModels: { "1": "anthropic/claude-sonnet-4-6" } }, { scope: "project", globalConfigPath: "" });
			expect(rt.resolvedModelOf(rt.team.members.l1!).model).toBe("anthropic/claude-sonnet-4-6");
			expect(rt.resolvedModelOf(rt.team.members.l2!).model).toBe("anthropic/claude-sonnet-4-6");

			rt.updateConfig({ managerModels: { "2": "openai/gpt-5-mini" } }, { scope: "project", globalConfigPath: "" });
			expect(rt.resolvedModelOf(rt.team.members.l1!).model).toBe("anthropic/claude-sonnet-4-6");
			expect(rt.resolvedModelOf(rt.team.members.l2!).model).toBe("openai/gpt-5-mini");
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
