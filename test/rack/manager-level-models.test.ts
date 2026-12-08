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

it("多级部长模型与思考强度：按部门深度独立配置，未配层级逐级继承直属上级（含上级单人覆盖）→ Boss，并兼容旧 roleModels.manager", () => {
	const boss = { model: "anthropic/claude-opus-4-6", thinkingLevel: "high" as const };
	const team = sampleHierarchyTeam();

	// 1) 全未配：L1 / L2 / L3 全部继承 Boss 模型与思考强度
	expect(resolveMemberModelConfig(team.members.l1!, {}, boss, team)).toEqual(boss);
	expect(resolveMemberModelConfig(team.members.l2!, {}, boss, team)).toEqual(boss);
	expect(resolveMemberModelConfig(team.members.l3!, {}, boss, team)).toEqual(boss);

	// 2) 仅配 L1（managerModels["1"] / managerThinking["1"]）：L2 与 L3 自动继承 L1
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

	// 3) L1 与 L2 分别单独配置：L2 用 L2，未配的 L3 自动继承直属上级 L2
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

	// 4) 直属上级存在单人 model/thinkingLevel 覆盖时，未配本级的下级部长优先继承直属上级实际模型
	const teamWithL1Override = sampleHierarchyTeam({ l1Model: "google/gemini-2.5-pro", l1Thinking: "medium" });
	expect(resolveMemberModelConfig(teamWithL1Override.members.l2!, cfgL1Only, boss, teamWithL1Override)).toEqual({
		model: "google/gemini-2.5-pro",
		thinkingLevel: "medium",
	});

	// 5) 向后兼容旧 roleModels.manager / roleThinking.manager 作为 L1 兜底，且不影响 worker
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

it("managerModels / managerThinking 三层合并清除与 runtime.updateConfig 热刷新", () => {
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
			{ name: "l1", codename: "一长", role: "manager", department: "eng" },
			{ name: "l2", codename: "二长", role: "worker", department: "eng" },
		]);
		createDepartment(team, paths, { name: "sub", manager: "l2", parent: "eng" });
		saveTeam(paths, team);

		// 项目层清除 L2 覆盖：用 null 哨兵盖掉全局层 L2，保留全局层 L1
		patchConfigFile(paths.projectConfig, { managerModels: { "2": null }, managerThinking: { "2": null } }, { clearWithNull: true });
		const merged = loadConfig(paths, globalCfg);
		expect(merged.language).toBe("zh");
		expect(merged.hireApprovalMinSize).toBe(12);
		expect(merged.managerModels).toEqual({ "1": "anthropic/claude-opus-4-6" });
		expect(merged.managerThinking).toEqual({ "1": "high" });

		// Runtime 热更新 managerModels.2 并通过 resolvedModelOf 验证即时生效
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
