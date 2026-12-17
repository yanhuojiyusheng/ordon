import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { legacyLogFile, type StewardPaths } from "../../src/project/paths.ts";
import {
	profileKey,
	profileStorageOf,
	readMemberProfiles,
	readMemberProfilesFromRoot,
} from "../../src/workflow/member-profile.ts";
import { appendTaskHistory } from "../../src/workflow/task-history.ts";
import { freshProject } from "../helpers/fixture.ts";

function appendDoneHistory(paths: StewardPaths, taskId: string, target: string, durationMs = 70_000): void {
	appendTaskHistory(paths, {
		version: 1,
		taskId,
		assigner: "boss",
		assignerLabel: "boss",
		target,
		targetLabel: target,
		targetGeneration: 1,
		department: "",
		title: `Task ${taskId}`,
		text: "Backfill task",
		outcome: "done",
		createdAt: 1_000,
		finishedAt: 100_000,
		durationMs,
		closedBy: "boss",
		closedByLabel: "boss",
		reworkCount: 0,
	});
}

function metricRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		version: 1,
		taskId: "t-dupe",
		member: "yan",
		codename: "Yan",
		role: "worker",
		department: "",
		status: "done",
		startedAt: 1_000,
		finishedAt: 11_000,
		durationMs: 10_000,
		usage: { input: 400, output: 100, cacheRead: 0, cacheWrite: 0, total: 500 },
		cost: 0.01,
		worktree: false,
		retries: 0,
		...overrides,
	};
}

describe("member profile cold-start metrics backfill", () => {
	it("dedupes the same round present in legacy and current metrics.jsonl while summing distinct rework rounds once", () => {
		const { paths } = freshProject("profile-backfill-dual-metrics");
		appendDoneHistory(paths, "t-dupe", "yan");

		const round1 = metricRow();
		const round2 = metricRow({
			startedAt: 20_000,
			finishedAt: 35_000,
			durationMs: 15_000,
			usage: { input: 500, output: 200, cacheRead: 0, cacheWrite: 0, total: 700 },
			round: 2,
			rework: true,
		});
		const legacy = legacyLogFile(paths, "metrics.jsonl");
		writeFileSync(legacy, `${JSON.stringify(round1)}\n`, "utf8");
		writeFileSync(paths.metrics, `${JSON.stringify(round1)}\n${JSON.stringify(round2)}\n`, "utf8");

		const storage = profileStorageOf(paths);
		const store = readMemberProfiles(storage.profilesPath, storage.historyPaths, { metricsPaths: storage.metricsPaths });
		const yan = store.profiles[profileKey("yan", 1)]!;
		expect(yan.durationSamples).toEqual([25_000]);
		expect(yan.tokenSamples).toEqual([1_200]);
		expect(yan.recentTasks[0]).toMatchObject({ taskId: "t-dupe", durationMs: 25_000, tokens: 1_200 });
	});

	it("includes tasks whose metrics were folded only into logs/metrics-rollup.json", () => {
		const { paths } = freshProject("profile-backfill-rollup-only");
		appendDoneHistory(paths, "t-fold", "yan", 70_000);
		writeFileSync(
			join(paths.logs, "metrics-rollup.json"),
			`${JSON.stringify({
				version: 1,
				tasks: [
					{
						taskId: "t-fold",
						member: "yan",
						codename: "Yan",
						role: "worker",
						department: "",
						status: "done",
						startedAt: 1_000,
						finishedAt: 60_000,
						durationMs: 42_000,
						usage: { input: 3_000, output: 1_200, cacheRead: 0, cacheWrite: 0, total: 4_200 },
						cost: 0.04,
						retries: 0,
						rows: 2,
						reworkRounds: 1,
						intervals: [
							[1_000, 21_000],
							[40_000, 60_000],
						],
					},
				],
			})}\n`,
			"utf8",
		);

		const store = readMemberProfilesFromRoot(paths.root);
		const yan = store.profiles[profileKey("yan", 1)]!;
		expect(yan.durationSamples).toEqual([42_000]);
		expect(yan.tokenSamples).toEqual([4_200]);
		expect(yan.recentTasks[0]).toMatchObject({ taskId: "t-fold", durationMs: 42_000, tokens: 4_200 });
	});
});
