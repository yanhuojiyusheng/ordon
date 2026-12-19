import { expect, it } from "vitest";
import type { Team } from "../../src/team/types.js";
import { buildViewSnapshot, buildWaitingTreeRows, type SnapshotSource, ViewFeed } from "../../src/tui/view/index.js";
import { dev, makeSnapshotSource } from "./_view-helpers.js";

it("view/waiting-tree-shared-dag: a 12-layer diamond shared wait DAG expands linearly instead of exponentially", () => {
	const layers = 12;
	const layerIds = Array.from({ length: layers }, (_, layer) => [`l${layer}a`, `l${layer}b`]);
	const allIds = layerIds.flat();
	const members: Record<string, unknown> = {};
	const statuses = new Map<string, unknown>();
	const waitingTargets = new Map<string, string[]>();
	for (let layer = 0; layer < layers; layer++) {
		for (const id of layerIds[layer]!) {
			members[id] = {
				name: id,
				codename: id.toUpperCase(),
				role: "worker",
				department: "eng",
				hiredAt: "",
				sessionFile: "",
				generation: 1,
				cost: 0,
			};
			statuses.set(id, { name: id, state: "waiting", lastEventAt: 10_000, waitStartedAt: 9_000 });
			if (layer < layers - 1) waitingTargets.set(id, [...layerIds[layer + 1]!]);
		}
	}
	const team = dev<Team>({
		version: 1,
		createdAt: "",
		root: "/tmp/waiting-tree-dag",
		departments: [{ name: "eng", manager: "l0a", members: allIds }],
		members,
	});
	const source = dev<SnapshotSource>({
		...makeSnapshotSource(team, { statuses }),
		waitingTargets: () => waitingTargets,
	});
	const snap = buildViewSnapshot(source, new ViewFeed(), { inMode: true, bossCost: 0, bossTokens: 0, now: 10_500 });
	const edgeCount = [...waitingTargets.values()].reduce((total, targets) => total + targets.length, 0);

	const started = performance.now();
	const rows = buildWaitingTreeRows(snap);
	const elapsed = performance.now() - started;

	expect(rows.length, `shared DAG rows must stay linear: ${rows.length} rows for ${allIds.length} nodes / ${edgeCount} edges`).toBeLessThanOrEqual(
		allIds.length + edgeCount,
	);
	expect(new Set(rows.map((row) => row.nodeId)).size).toBe(allIds.length);
	expect(rows.some((row) => row.nodeId === "l11a")).toBe(true);
	expect(rows.some((row) => row.nodeId === "l11b")).toBe(true);
	expect(elapsed, `shared DAG expansion took ${elapsed}ms`).toBeLessThan(50);
});

it("view/waiting-tree-cycle: cyclic waits are still reported as a warning row", () => {
	const ids = ["a", "b"];
	const members: Record<string, unknown> = {};
	const statuses = new Map<string, unknown>();
	for (const id of ids) {
		members[id] = { name: id, codename: id.toUpperCase(), role: "worker", department: "", hiredAt: "", sessionFile: "", generation: 1, cost: 0 };
		statuses.set(id, { name: id, state: "waiting", lastEventAt: 10_000, waitStartedAt: 9_000 });
	}
	const team = dev<Team>({ version: 1, createdAt: "", root: "/tmp/waiting-tree-cycle", departments: [], members });
	const source = dev<SnapshotSource>({
		...makeSnapshotSource(team, { statuses }),
		waitingTargets: () => new Map([["a", ["b"]], ["b", ["a"]]]),
	});
	const snap = buildViewSnapshot(source, new ViewFeed(), { inMode: true, bossCost: 0, bossTokens: 0, now: 10_500 });
	const rows = buildWaitingTreeRows(snap);
	const cycleRow = rows.find((row) => row.statusNote.includes("cyclic wait"));
	expect(cycleRow?.nodeId).toBe("a");
	expect(cycleRow?.isWarning).toBe(true);
});
