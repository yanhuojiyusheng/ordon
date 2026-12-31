import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ordonPaths } from "../../src/project/paths.ts";
import { readMemberTasksFromDisk, resetDiskMemberWfChangesBaseline } from "../../src/rack/member-tasks.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { createGetWfTool } from "../../src/tools/boss/get-wf.ts";
import type { GraphWorkflowRecord } from "../../src/workflow/graph-model.ts";
import { mutateWorkflowLedger } from "../../src/workflow/graph-store.ts";
import { OrdonRuntime } from "../../src/workflow/runtime.ts";
import { TaskStore } from "../../src/workflow/task-store.ts";
import type { GetWfChangesJsonSnapshot } from "../../src/workflow/wf-changes.ts";
import { buildWfChangesJsonPayload, summarizeDecisionChanges } from "../../src/workflow/wf-changes.ts";
import { applyJsonMaxCharsBudget, applyWfChangesJsonMaxCharsBudget } from "../../src/workflow/wf-query-core.ts";
import type { GetWfJsonSnapshot } from "../../src/workflow/wf-snapshot.ts";
import * as wt from "../../src/workflow/worktree.ts";
import { contentText, freshRepo, TOOL_CTX, trackRuntime } from "./_worktree-fixture.ts";

function setupTeamRuntime(dir: string) {
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "Alice", role: "worker", department: "" },
		{ name: "w2", codename: "Bob", role: "worker", department: "" },
		{ name: "m1", codename: "Lead", role: "manager", department: "eng" },
		{ name: "w3", codename: "Carol", role: "worker", department: "eng" },
	]);
	saveTeam(paths, team);
	const runtime = new OrdonRuntime({ cwd: dir, deliverToBoss: () => true });
	trackRuntime(runtime);
	return { runtime, paths };
}

function makeWf(
	overrides: Partial<GraphWorkflowRecord> & Pick<GraphWorkflowRecord, "id" | "owner" | "ownerDepartment">,
): GraphWorkflowRecord {
	const now = Date.now();
	const workState = overrides.status === "awaiting_settlement" ? "done" : "running";
	return {
		version: 3,
		round: 1,
		reworkCount: 0,
		contributors: [],
		entryNodes: ["work"],
		outputNodes: ["work"],
		isSingleShortcut: true,
		status: "running",
		nodes: {
			work: {
				id: "work",
				kind: "agent",
				target: "w1",
				assignedMember: "w1",
				pipe: "summary",
				state: workState,
				activations: 1,
				updatedAt: now,
			},
		},
		nodeOrder: ["work"],
		edges: [],
		edgeStates: {},
		edgeSeq: 0,
		activitySeq: 1,
		createdAt: now - 10_000,
		roundStartedAt: now - 10_000,
		updatedAt: now,
		...overrides,
	};
}

describe("get_wf({ section: 'changes' }) incremental queries", () => {
	it("initializes baseline on first changes call, reports No changes when idle, and does not swallow unseen changes via ready/single reads", async () => {
		const dir = freshRepo("get-wf-changes-boss-text");
		const { runtime } = setupTeamRuntime(dir);
		const bossGetWf = createGetWfTool(() => runtime);

		mutateWorkflowLedger(runtime.paths, (ledger, markDirty) => {
			ledger.workflows["wf-steady"] = makeWf({ id: "wf-steady", owner: "boss", ownerDepartment: "", name: "Steady work" });
			ledger.workflows["wf-active"] = makeWf({ id: "wf-active", owner: "boss", ownerDepartment: "", name: "Active work" });
			markDirty();
		});

		// 1) First call with no baseline -> initializes baseline & returns compact overview.
		const first = await bossGetWf.execute("g1", { section: "changes" }, undefined, undefined, TOOL_CTX);
		expect(first.isError).toBeFalsy();
		const firstText = contentText(first);
		expect(firstText).toContain("[CHANGES] Baseline initialized");
		expect(firstText).toContain("wf-steady");
		expect(firstText).toContain("wf-active");

		// 2) Immediate second call -> zero changes (clock ticking must not cause fake diffs).
		await new Promise((r) => setTimeout(r, 15));
		const noop = await bossGetWf.execute("g2", { section: "changes" }, undefined, undefined, TOOL_CTX);
		expect(contentText(noop)).toBe("[CHANGES] No changes since last check.");

		// 3) State changes: wf-active transitions to blocked; meanwhile Boss reads ready & single wfId.
		mutateWorkflowLedger(runtime.paths, (ledger, markDirty) => {
			const wf = ledger.workflows["wf-active"]!;
			wf.status = "blocked";
			wf.nodes.work!.state = "blocked";
			wf.nodes.work!.blockReason = "gate failed";
			markDirty();
		});
		// Sub-views (ready / wfId) must NOT consume the changes baseline!
		await bossGetWf.execute("g3", { section: "ready" }, undefined, undefined, TOOL_CTX);
		await bossGetWf.execute("g4", { wfId: "wf-active" }, undefined, undefined, TOOL_CTX);

		// 4) Next changes call still observes wf-active's transition, and omits untouched wf-steady!
		const delta = await bossGetWf.execute("g5", { section: "changes" }, undefined, undefined, TOOL_CTX);
		const deltaText = contentText(delta);
		expect(deltaText).toContain("[CHANGES]");
		expect(deltaText).toContain("wf-active");
		expect(deltaText).toContain("running → blocked");
		expect(deltaText).toContain("gate failed");
		expect(deltaText).not.toContain("wf-steady");

		// 5) Calling assigned refreshes the baseline so subsequent changes is empty again.
		mutateWorkflowLedger(runtime.paths, (ledger, markDirty) => {
			ledger.workflows["wf-new"] = makeWf({ id: "wf-new", owner: "boss", ownerDepartment: "", name: "Brand new" });
			markDirty();
		});
		await bossGetWf.execute("g6", { section: "assigned" }, undefined, undefined, TOOL_CTX);
		const afterAssigned = await bossGetWf.execute("g7", { section: "changes" }, undefined, undefined, TOOL_CTX);
		expect(contentText(afterAssigned)).toBe("[CHANGES] No changes since last check.");
	});

	it("tracks workflow transitions, archived outcomes (completed/cancelled), member allocation changes, JSON format, and compaction reset", async () => {
		const dir = freshRepo("get-wf-changes-boss-json");
		const { runtime } = setupTeamRuntime(dir);
		const bossGetWf = createGetWfTool(() => runtime);

		const wtDone = wt.createWorktree({ root: dir, taskId: "wf-done", assigner: "boss" });
		writeFileSync(join(wtDone.path, "done.txt"), "done\n", "utf8");
		const wtCancel = wt.createWorktree({ root: dir, taskId: "wf-cancel", assigner: "boss" });
		writeFileSync(join(wtCancel.path, "cancel.txt"), "cancel\n", "utf8");

		mutateWorkflowLedger(runtime.paths, (ledger, markDirty) => {
			ledger.workflows["wf-done"] = makeWf({
				id: "wf-done",
				owner: "boss",
				ownerDepartment: "",
				worktreeId: "wf-done",
				status: "awaiting_settlement",
				contributors: ["w1"],
			});
			ledger.workflows["wf-cancel"] = makeWf({
				id: "wf-cancel",
				owner: "boss",
				ownerDepartment: "",
				worktreeId: "wf-cancel",
				status: "awaiting_settlement",
				contributors: ["w2"],
			});
			ledger.workflows["wf-move"] = makeWf({
				id: "wf-move",
				owner: "boss",
				ownerDepartment: "",
				status: "running",
			});
			markDirty();
		});

		// First JSON changes call returns baselineReset: true + full snapshot.
		const initRes = await bossGetWf.execute("j1", { section: "changes", format: "json" }, undefined, undefined, TOOL_CTX);
		const initJson = JSON.parse(contentText(initRes)) as GetWfChangesJsonSnapshot;
		expect(initJson.baselineReset).toBe(true);
		expect(initJson.hasChanges).toBe(false);
		expect(initJson.snapshot?.workflows?.length).toBe(3);

		// Settle wf-done (completed), cancel wf-cancel (cancelled), advance wf-move to awaiting_settlement, assign a task to w1.
		const finished = await runtime.finishWf("boss", {
			items: [
				{ wfId: "wf-done", outcome: "done", merge: true },
				{ wfId: "wf-cancel", outcome: "cancelled", summary: "dropped" },
			],
		});
		expect(finished.ok, finished.message).toBe(true);
		mutateWorkflowLedger(runtime.paths, (ledger, markDirty) => {
			const wf = ledger.workflows["wf-move"]!;
			wf.status = "awaiting_settlement";
			wf.nodes.work!.state = "done";
			markDirty();
		});
		const store = new TaskStore(runtime.paths);
		store.mutate((tasks, markDirty) => {
			tasks.set("t-direct-1", {
				taskId: "t-direct-1",
				target: "w1",
				generation: 1,
				assigner: "boss",
				assignerLabel: "boss",
				reportPath: join(runtime.paths.members, "w1", "t-direct-1.md"),
				state: "active",
				text: "Direct task for Alice",
				createdAt: Date.now(),
			});
			markDirty();
		});

		// Second JSON changes call reports exact diff + archived outcomes + member allocation shift!
		const diffRes = await bossGetWf.execute("j2", { section: "changes", format: "json" }, undefined, undefined, TOOL_CTX);
		const diffJson = JSON.parse(contentText(diffRes)) as GetWfChangesJsonSnapshot;
		expect(diffJson.baselineReset).toBe(false);
		expect(diffJson.hasChanges).toBe(true);
		expect(diffJson.changed?.workflows.map((w) => w.id)).toEqual(["wf-move"]);
		expect(diffJson.changed?.workflows[0]?.changes).toContain("running → awaiting_settlement");
		expect(diffJson.removed?.workflows).toEqual([
			{ id: "wf-cancel", previousStatus: "awaiting_settlement", archivedStatus: "cancelled" },
			{ id: "wf-done", previousStatus: "awaiting_settlement", archivedStatus: "completed" },
		]);
		expect(diffJson.changed?.members.some((m) => m.id === "w1")).toBe(true);

		// Third call with no changes -> hasChanges: false.
		const emptyRes = await bossGetWf.execute("j3", { section: "changes", format: "json" }, undefined, undefined, TOOL_CTX);
		const emptyJson = JSON.parse(contentText(emptyRes)) as GetWfChangesJsonSnapshot;
		expect(emptyJson.baselineReset).toBe(false);
		expect(emptyJson.hasChanges).toBe(false);

		// Compaction reset (`resetFooterDelta("boss")`) resets the baseline cleanly.
		runtime.resetFooterDelta("boss");
		const afterCompactRes = await bossGetWf.execute("j4", { section: "changes", format: "json" }, undefined, undefined, TOOL_CTX);
		const afterCompact = JSON.parse(contentText(afterCompactRes)) as GetWfChangesJsonSnapshot;
		expect(afterCompact.baselineReset).toBe(true);
		expect(afterCompact.snapshot).toBeDefined();
	});

	it("budgets JSON changes payloads (baseline reset and incremental) within maxChars at the 400 minimum", async () => {
		const dir = freshRepo("get-wf-changes-json-maxchars");
		const { runtime, paths } = setupTeamRuntime(dir);
		resetDiskMemberWfChangesBaseline();
		const bossGetWf = createGetWfTool(() => runtime);

		mutateWorkflowLedger(paths, (ledger, markDirty) => {
			for (let i = 1; i <= 20; i++) {
				ledger.workflows[`wf-base-${i}`] = makeWf({
					id: `wf-base-${i}`,
					name: `Baseline workflow ${i}`,
					owner: "boss",
					ownerDepartment: "",
				});
				ledger.workflows[`wf-eng-${i}`] = makeWf({
					id: `wf-eng-${i}`,
					name: `Eng workflow ${i}`,
					owner: "m1",
					ownerDepartment: "eng",
					nodes: {
						work: {
							id: "work",
							kind: "agent",
							target: "w3",
							assignedMember: "w3",
							pipe: "summary",
							state: "running",
							activations: 1,
							updatedAt: Date.now(),
						},
					},
				});
			}
			markDirty();
		});

		// Baseline reset payload embeds the full overview snapshot; at the 400-char schema minimum it must still
		// fit the budget, stay valid JSON, and carry explicit truncation markers.
		const initRes = await bossGetWf.execute(
			"mc1",
			{ section: "changes", format: "json", maxChars: 400 },
			undefined,
			undefined,
			TOOL_CTX,
		);
		const initRaw = contentText(initRes);
		expect(initRaw.length).toBeLessThanOrEqual(400);
		const initJson = JSON.parse(initRaw) as GetWfChangesJsonSnapshot;
		expect(initJson.schemaVersion).toBe(1);
		expect(initJson.section).toBe("changes");
		expect(initJson.scope).toBeDefined();
		expect(typeof initJson.generatedAt).toBe("number");
		expect(initJson.baselineReset).toBe(true);
		expect(initJson.hasChanges).toBe(false);
		expect(initJson.truncated).toBe(true);
		expect(initJson.omitted?.length).toBeGreaterThan(0);

		// Truncating the output must not damage the untruncated baseline: an idle follow-up reports no changes.
		const idleRes = await bossGetWf.execute("mc2", { section: "changes", format: "json" }, undefined, undefined, TOOL_CTX);
		const idleJson = JSON.parse(contentText(idleRes)) as GetWfChangesJsonSnapshot;
		expect(idleJson.baselineReset).toBe(false);
		expect(idleJson.hasChanges).toBe(false);

		// Large incremental diff: 20 added workflows + 20 changed workflows.
		mutateWorkflowLedger(paths, (ledger, markDirty) => {
			for (let i = 1; i <= 20; i++) {
				ledger.workflows[`wf-base-${i}`]!.status = "awaiting_settlement";
				ledger.workflows[`wf-base-${i}`]!.nodes.work!.state = "done";
				ledger.workflows[`wf-new-${i}`] = makeWf({
					id: `wf-new-${i}`,
					name: `New workflow ${i}`,
					owner: "boss",
					ownerDepartment: "",
				});
			}
			markDirty();
		});
		const diffRes = await bossGetWf.execute(
			"mc3",
			{ section: "changes", format: "json", maxChars: 400 },
			undefined,
			undefined,
			TOOL_CTX,
		);
		const diffRaw = contentText(diffRes);
		expect(diffRaw.length).toBeLessThanOrEqual(400);
		const diffJson = JSON.parse(diffRaw) as GetWfChangesJsonSnapshot;
		expect(diffJson.schemaVersion).toBe(1);
		expect(diffJson.section).toBe("changes");
		expect(diffJson.scope).toBeDefined();
		expect(typeof diffJson.generatedAt).toBe("number");
		expect(diffJson.baselineReset).toBe(false);
		expect(diffJson.hasChanges).toBe(true);
		expect(diffJson.truncated).toBe(true);
		expect(diffJson.omitted?.length).toBeGreaterThan(0);
		if (diffJson.changed) {
			for (const key of ["workflows", "members", "tasks", "departments", "pools"] as const) {
				expect(Array.isArray(diffJson.changed[key])).toBe(true);
			}
			for (const entry of [
				...diffJson.changed.workflows,
				...diffJson.changed.members,
				...diffJson.changed.tasks,
				...diffJson.changed.departments,
				...diffJson.changed.pools,
			]) {
				expect(typeof entry.id).toBe("string");
				expect(Array.isArray(entry.changes)).toBe(true);
				if (entry.current === undefined) expect(diffJson.omitted).toContain("changeStates");
			}
		}
		if (diffJson.removed) {
			for (const key of ["workflows", "members", "tasks", "departments", "pools"] as const) {
				expect(Array.isArray(diffJson.removed[key])).toBe(true);
			}
		}

		// Mid-size budget: stripping the duplicated per-entry `current` state keeps the semantic entries and marks
		// `changeStates` while preserving the required envelope fields.
		runtime.resetFooterDelta("boss");
		const midBase = await bossGetWf.execute("mc4", { section: "changes", format: "json" }, undefined, undefined, TOOL_CTX);
		expect((JSON.parse(contentText(midBase)) as GetWfChangesJsonSnapshot).baselineReset).toBe(true);
		mutateWorkflowLedger(paths, (ledger, markDirty) => {
			for (let i = 1; i <= 6; i++) {
				ledger.workflows[`wf-mid-${i}`] = makeWf({
					id: `wf-mid-${i}`,
					name: `Mid workflow ${i}`,
					owner: "boss",
					ownerDepartment: "",
				});
			}
			markDirty();
		});
		const midRes = await bossGetWf.execute(
			"mc5",
			{ section: "changes", format: "json", maxChars: 1200 },
			undefined,
			undefined,
			TOOL_CTX,
		);
		const midRaw = contentText(midRes);
		expect(midRaw.length).toBeLessThanOrEqual(1200);
		const midJson = JSON.parse(midRaw) as GetWfChangesJsonSnapshot;
		expect(midJson.schemaVersion).toBe(1);
		expect(midJson.section).toBe("changes");
		expect(midJson.scope).toBeDefined();
		expect(typeof midJson.generatedAt).toBe("number");
		expect(midJson.truncated).toBe(true);
		expect(midJson.omitted).toContain("changeStates");
		const keptMid = midJson.changed?.workflows ?? [];
		expect(keptMid.length).toBeGreaterThan(0);
		for (const entry of keptMid) {
			expect(typeof entry.id).toBe("string");
			expect(entry.kind).toBe("added");
			expect(Array.isArray(entry.changes)).toBe(true);
			expect(entry.current).toBeUndefined();
		}

		// Rack path shares the same budget enforcement.
		const rackInitRaw = readMemberTasksFromDisk(
			paths.root,
			"m1",
			"manager",
			undefined,
			1,
			"changes",
			undefined,
			undefined,
			"json",
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			400,
		);
		expect(rackInitRaw.length).toBeLessThanOrEqual(400);
		const rackInit = JSON.parse(rackInitRaw) as GetWfChangesJsonSnapshot;
		expect(rackInit.baselineReset).toBe(true);
		expect(rackInit.truncated).toBe(true);
	});

	it("supports Rack-side manager incremental get_wf({ section: 'changes' }) scoped to own department with compaction reset", () => {
		const dir = freshRepo("get-wf-changes-manager-rack");
		const { runtime, paths } = setupTeamRuntime(dir);
		resetDiskMemberWfChangesBaseline();

		mutateWorkflowLedger(paths, (ledger, markDirty) => {
			// Boss workflow outside eng scope
			ledger.workflows["wf-boss-only"] = makeWf({ id: "wf-boss-only", owner: "boss", ownerDepartment: "" });
			// Manager m1's department workflow
			ledger.workflows["wf-eng-1"] = makeWf({
				id: "wf-eng-1",
				owner: "m1",
				ownerDepartment: "eng",
				nodes: {
					work: {
						id: "work",
						kind: "agent",
						target: "w3",
						assignedMember: "w3",
						pipe: "summary",
						state: "running",
						activations: 1,
						updatedAt: Date.now(),
					},
				},
			});
			markDirty();
		});

		// 1) Initial changes call for manager m1 establishes baseline (and hides Boss's wf-boss-only).
		const initText = readMemberTasksFromDisk(paths.root, "m1", "manager", undefined, 1, "changes");
		expect(initText).toContain("[CHANGES] Baseline initialized");
		expect(initText).toContain("wf-eng-1");
		expect(initText).not.toContain("wf-boss-only");

		// 2) No changes -> compact 1-liner.
		const noopText = readMemberTasksFromDisk(paths.root, "m1", "manager", undefined, 1, "changes");
		expect(noopText).toBe("[CHANGES] No changes since last check.");

		// 3) Boss's workflow changes (invisible to m1), while eng's wf-eng-1 advances to awaiting_settlement.
		mutateWorkflowLedger(paths, (ledger, markDirty) => {
			ledger.workflows["wf-boss-only"]!.status = "awaiting_settlement";
			ledger.workflows["wf-eng-1"]!.status = "awaiting_settlement";
			ledger.workflows["wf-eng-1"]!.nodes.work!.state = "done";
			markDirty();
		});
		const deltaText = readMemberTasksFromDisk(paths.root, "m1", "manager", undefined, 1, "changes");
		expect(deltaText).toContain("wf-eng-1");
		expect(deltaText).toContain("running → awaiting_settlement");
		expect(deltaText).not.toContain("wf-boss-only");

		// 4) Rack compaction reset clears m1's baseline cleanly.
		resetDiskMemberWfChangesBaseline(undefined, "m1");
		const afterResetJson = JSON.parse(
			readMemberTasksFromDisk(paths.root, "m1", "manager", undefined, 1, "changes", undefined, undefined, "json"),
		) as GetWfChangesJsonSnapshot;
		expect(afterResetJson.baselineReset).toBe(true);
		expect(afterResetJson.snapshot?.workflows?.map((w) => w.id)).toEqual(["wf-eng-1"]);

		// Keep runtime referenced so cleanup hook tracks it.
		expect(runtime.paths.root).toBe(paths.root);
	});

	it("evicts WfChangesTracker baselines when members leave and uses WeakSet + orphanedLocks cleanup in WorktreeCoordinator", async () => {
		const dir = freshRepo("get-wf-changes-leak-cleanup");
		const { runtime } = setupTeamRuntime(dir);
		runtime.pool.say = async () => {};
		runtime.pool.insert = async () => "";
		runtime.pool.setMemberDir = async () => {};
		runtime.pool.releaseMemberDir = async () => {};
		runtime.pool.abort = async () => {};

		// Seed a Host-side WfChangesTracker baseline for w1, then fire w1 -> baseline must be evicted!
		runtime.getWfText("w1", { section: "changes" });
		const tracker = (runtime as unknown as { wfChangesTracker: { get(k: string): unknown } }).wfChangesTracker;
		expect(tracker.get("w1")).toBeDefined();
		const fired = await runtime.fire(["w1"], "done with role");
		expect(fired.ok, fired.message).toBe(true);
		expect(tracker.get("w1")).toBeUndefined();

		// WorktreeCoordinator.releasedLocks is a WeakSet (not a growing Set) and releaseOnce removes from orphanedLocks.
		const wtCoord = (
			runtime as unknown as {
				worktrees: {
					releasedLocks: unknown;
					orphanedLocks: Set<() => void>;
					releaseOnce: (b: { release: () => void }) => void;
				};
			}
		).worktrees;
		expect(wtCoord.releasedLocks).toBeInstanceOf(WeakSet);
		let calls = 0;
		const fn = () => {
			calls += 1;
		};
		wtCoord.orphanedLocks.add(fn);
		wtCoord.releaseOnce({ release: fn });
		wtCoord.releaseOnce({ release: fn });
		expect(calls).toBe(1);
		expect(wtCoord.orphanedLocks.has(fn)).toBe(false);
	});
});

describe("wf changes JSON maxChars budget (baseline snapshot & departments tags)", () => {
	const scope = { actor: "boss", role: "boss", department: "" };
	const baseWf = {
		id: "wf-0",
		name: "Workflow 0",
		status: "running",
		round: 1,
		reworkCount: 0,
		owner: "boss",
		ownerDepartment: "",
		hasWorktree: false,
		contributors: [],
		createdAt: 1,
		updatedAt: 1,
		idleMs: 0,
		entryNodes: [],
		outputNodes: [],
		nodes: [],
	};
	const minimalSnapshot = (): GetWfJsonSnapshot =>
		({
			schemaVersion: 1,
			scope,
			section: "assigned",
			generatedAt: 1700000000000,
			workflows: [baseWf],
			members: [],
			tasks: [],
			departments: [],
			pools: [],
		}) as unknown as GetWfJsonSnapshot;

	it("keeps the embedded baseline snapshot whenever any degraded candidate fits maxChars", () => {
		const fullSnapshot = minimalSnapshot();
		const payload = buildWfChangesJsonPayload({
			scope,
			now: 1700000000000,
			baselineReset: true,
			fullSnapshot,
		});
		const rawLen = JSON.stringify(payload).length;
		const emitWithNested = (nested: GetWfJsonSnapshot): string => {
			const tags = nested.truncated
				? (nested.omitted ?? []).length > 0
					? (nested.omitted ?? []).map((tag) => `snapshot.${tag}`)
					: ["snapshot"]
				: [];
			return JSON.stringify({ ...payload, snapshot: nested, truncated: true, omitted: tags });
		};
		// bestFit[b] = shortest achievable payload carrying the snapshot with nested budget <= b.
		const bestFit: number[] = [Number.POSITIVE_INFINITY];
		for (let budget = 1; budget <= rawLen; budget += 1) {
			const nested = JSON.parse(applyJsonMaxCharsBudget(fullSnapshot, budget)) as GetWfJsonSnapshot;
			bestFit.push(Math.min(bestFit[budget - 1]!, emitWithNested(nested).length));
		}
		let minSnapshotBudget = -1;
		for (let maxChars = rawLen - 1; maxChars >= 400; maxChars -= 1) {
			const out = applyWfChangesJsonMaxCharsBudget(payload, maxChars);
			expect(out.length).toBeLessThanOrEqual(maxChars);
			const parsed = JSON.parse(out) as GetWfChangesJsonSnapshot;
			const candidateFits = bestFit[Math.min(maxChars, rawLen)]! <= maxChars;
			if (parsed.snapshot) {
				minSnapshotBudget = maxChars;
				expect(parsed.truncated).toBe(true);
				expect(parsed.omitted?.some((tag) => tag === "snapshot" || tag.startsWith("snapshot."))).toBe(true);
			} else {
				expect(candidateFits, `maxChars=${maxChars} dropped snapshot although a candidate fits`).toBe(false);
			}
		}
		// The exact fitting degraded candidate right at its own length must be retained (the old overhead
		// overestimate dropped it and returned a snapshot-less payload instead).
		expect(minSnapshotBudget).toBeGreaterThan(0);
		expect(bestFit[Math.min(minSnapshotBudget, rawLen)]).toBeLessThanOrEqual(minSnapshotBudget);
		expect(bestFit[Math.min(minSnapshotBudget - 1, rawLen)]).toBeGreaterThan(minSnapshotBudget - 1);
	});

	it("tags departments as omitted only when stage-5 filtering actually drops a department", () => {
		const dept = (name: string, readyOutputs: number) => ({
			name,
			parent: "",
			temporary: false,
			totalStaff: 1,
			activeStaff: 0,
			availableStaff: 1,
			queuedPoolTasks: 0,
			readyOutputs,
			readyUnitIds: [],
		});
		const task = (i: number) => ({
			taskId: `t-${i}`,
			target: "w1",
			state: "pending_review" as const,
			lastBlockerText: "x".repeat(40),
		});
		const snapshotWith = (departments: unknown[]): GetWfJsonSnapshot =>
			({
				schemaVersion: 1,
				scope,
				section: "assigned",
				generatedAt: 1700000000000,
				tasks: [task(1), task(2), task(3)],
				departments,
			}) as unknown as GetWfJsonSnapshot;

		// Nothing filtered from `departments` -> no misleading `departments` omission tag.
		const keptAll = snapshotWith([dept("eng", 1)]);
		const expectedKept = JSON.stringify({ ...keptAll, tasks: undefined, truncated: true, omitted: ["tasks"] });
		const outKept = applyJsonMaxCharsBudget(keptAll, expectedKept.length);
		expect(outKept).toBe(expectedKept);
		expect((JSON.parse(outKept) as GetWfJsonSnapshot).omitted).toEqual(["tasks"]);

		// One department actually filtered out -> `departments` is tagged.
		const droppedOne = snapshotWith([dept("eng", 1), dept("qa", 0)]);
		const expectedDropped = JSON.stringify({
			...droppedOne,
			departments: [dept("eng", 1)],
			tasks: undefined,
			truncated: true,
			omitted: ["tasks", "departments"],
		});
		const outDropped = applyJsonMaxCharsBudget(droppedOne, expectedDropped.length);
		expect(outDropped).toBe(expectedDropped);
	});
});

describe("summarizeDecisionChanges verification completion deltas", () => {
	const snap = (verifications: Record<string, string>) => ({
		workflows: {},
		members: {},
		tasks: {},
		departments: {},
		pools: {},
		verifications,
	});

	it("counts queued -> passed/failed/timed_out once each and keeps the completed line", () => {
		const summary = summarizeDecisionChanges(
			snap({ "bg-1": "queued", "bg-2": "queued", "bg-3": "queued" }),
			snap({ "bg-1": "passed", "bg-2": "failed", "bg-3": "timed_out" }),
		);
		expect(summary?.verificationsCompleted).toBe(3);
		expect(summary?.lines).toContain("+ 3 verifications completed");
	});

	it("keeps counting running -> terminal and absent -> terminal transitions", () => {
		const summary = summarizeDecisionChanges(
			snap({ "bg-1": "running" }),
			snap({ "bg-1": "passed", "bg-2": "failed" }),
		);
		expect(summary?.verificationsCompleted).toBe(2);
		expect(summary?.lines).toContain("+ 2 verifications completed");
	});

	it("does not count cancellations or repeat already-terminal verifications", () => {
		const summary = summarizeDecisionChanges(
			snap({
				"bg-1": "queued",
				"bg-2": "running",
				"bg-3": "passed",
				"bg-4": "failed",
				"bg-5": "cancelled",
			}),
			snap({
				"bg-1": "cancelled",
				"bg-2": "cancelled",
				"bg-3": "passed",
				"bg-4": "timed_out",
				"bg-5": "passed",
			}),
		);
		expect(summary).toBeUndefined();

		const cancelledOnly = summarizeDecisionChanges(
			snap({ "bg-1": "queued", "bg-2": "running" }),
			snap({ "bg-1": "cancelled", "bg-2": "cancelled" }),
		);
		expect(cancelledOnly).toBeUndefined();
	});
});
