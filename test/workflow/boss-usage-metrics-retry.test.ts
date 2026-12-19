import { mkdirSync, rmSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { type MemberUsage, ZERO_USAGE } from "../../src/team/types.ts";
import { readTaskMetrics } from "../../src/workflow/metrics.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { freshProject, trackRuntime } from "../helpers/fixture.ts";

function blockMetricsFile(filePath: string): void {
	rmSync(filePath, { recursive: true, force: true });
	mkdirSync(filePath, { recursive: true });
}

it("boss-root-metrics: failed append keeps pending and watermark so a later flush writes the full delta once", async () => {
	const { dir, paths } = freshProject("boss-root-metric-append-failure");
	let bossUsage: MemberUsage = { ...ZERO_USAGE };
	let bossCost = 0;
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "sess-boss-metric-failure",
		deliverToBoss: () => {},
		getBossUsage: () => ({ usage: { ...bossUsage }, cost: bossCost, model: "magpie/group/sol" }),
	});
	trackRuntime(rt);
	rt.start();
	rt.setBossState("running");

	const root = await rt.createTask("boss", "Full audit", "boss", undefined, { title: "Audit" });
	bossUsage = { input: 175_000, output: 10_000, cacheRead: 8_850_000, cacheWrite: 0, total: 9_035_000 };
	bossCost = 5.38;
	const fin = await rt.finishTask("boss", root.taskId, { outcome: "done", summary: "done" });
	expect(fin.ok, fin.message).toBe(true);

	blockMetricsFile(paths.metrics);
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	try {
		expect(rt.flushPendingBossMetrics()).toBe(false);
		expect(warn).toHaveBeenCalledTimes(1);
		// A second failed flush still attempts the same retained pending metric (watermark did not advance).
		expect(rt.flushPendingBossMetrics()).toBe(false);
		expect(warn).toHaveBeenCalledTimes(2);
	} finally {
		warn.mockRestore();
	}

	rmSync(paths.metrics, { recursive: true, force: true });
	expect(rt.flushPendingBossMetrics()).toBe(true);
	expect(rt.flushPendingBossMetrics()).toBe(false);

	const rows = readTaskMetrics(paths).filter((m) => m.taskId === root.taskId);
	expect(rows).toHaveLength(1);
	expect(rows[0]?.usage.total).toBe(9_035_000);
	expect(rows[0]?.cost).toBeCloseTo(5.38, 6);

	rt.stop();
	expect(readTaskMetrics(paths).filter((m) => m.taskId === root.taskId)).toHaveLength(1);
});

it("boss-root-metrics: undefined Boss usage keeps pending, warns, and writes once usage becomes available", async () => {
	const { dir, paths } = freshProject("boss-root-metric-usage-unavailable");
	let bossReady = false;
	let bossUsage: MemberUsage = { ...ZERO_USAGE };
	let bossCost = 0;
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "sess-boss-metric-unavailable",
		deliverToBoss: () => {},
		getBossUsage: () =>
			bossReady ? { usage: { ...bossUsage }, cost: bossCost, model: "magpie/group/sol" } : undefined,
	});
	trackRuntime(rt);
	rt.start();
	rt.setBossState("running");

	const root = await rt.createTask("boss", "Audit recovery", "boss", undefined, { title: "Recovery" });
	bossUsage = { input: 1_000, output: 200, cacheRead: 0, cacheWrite: 0, total: 1_200 };
	bossCost = 0.42;
	const fin = await rt.finishTask("boss", root.taskId, { outcome: "done", summary: "done" });
	expect(fin.ok, fin.message).toBe(true);

	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	try {
		expect(rt.flushPendingBossMetrics()).toBe(false);
		expect(warn).toHaveBeenCalledTimes(1);
		expect(rt.flushPendingBossMetrics()).toBe(false);
		expect(warn).toHaveBeenCalledTimes(2);
	} finally {
		warn.mockRestore();
	}

	bossReady = true;
	expect(rt.flushPendingBossMetrics()).toBe(true);
	expect(rt.flushPendingBossMetrics()).toBe(false);

	const rows = readTaskMetrics(paths).filter((m) => m.taskId === root.taskId);
	expect(rows).toHaveLength(1);
	expect(rows[0]?.usage.total).toBe(1_200);
	expect(rows[0]?.cost).toBeCloseTo(0.42, 6);
});

it("boss-root-metrics: failed direct write keeps pending and flushes it before the next root task", async () => {
	const { dir, paths } = freshProject("boss-root-metric-direct-failure");
	let bossUsage: MemberUsage = { ...ZERO_USAGE };
	let bossCost = 0;
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "sess-boss-metric-direct",
		deliverToBoss: () => {},
		getBossUsage: () => ({ usage: { ...bossUsage }, cost: bossCost, model: "magpie/group/sol" }),
	});
	trackRuntime(rt);
	rt.start();

	const root1 = await rt.createTask("boss", "First audit", "boss", undefined, { title: "First" });
	bossUsage = { input: 500, output: 100, cacheRead: 0, cacheWrite: 0, total: 600 };
	bossCost = 0.12;
	blockMetricsFile(paths.metrics);
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	try {
		const fin1 = await rt.finishTask("boss", root1.taskId, { outcome: "done", summary: "done" });
		expect(fin1.ok, fin1.message).toBe(true);
		expect(warn).toHaveBeenCalledTimes(1);
	} finally {
		warn.mockRestore();
	}
	rmSync(paths.metrics, { recursive: true, force: true });

	const root2 = await rt.createTask("boss", "Second audit", "boss", undefined, { title: "Second" });
	bossUsage = { input: 2_000, output: 400, cacheRead: 0, cacheWrite: 0, total: 2_400 };
	bossCost = 0.48;
	const fin2 = await rt.finishTask("boss", root2.taskId, { outcome: "done", summary: "done" });
	expect(fin2.ok, fin2.message).toBe(true);

	const rows = readTaskMetrics(paths);
	const row1 = rows.filter((m) => m.taskId === root1.taskId);
	expect(row1).toHaveLength(1);
	// The failed direct write was kept pending and flushed when the next root task was created.
	expect(row1[0]?.usage.total).toBe(600);
	expect(row1[0]?.cost).toBeCloseTo(0.12, 6);
	const row2 = rows.filter((m) => m.taskId === root2.taskId);
	expect(row2).toHaveLength(1);
	// The watermark advanced with the pending flush, so root2 only bills its own delta.
	expect(row2[0]?.usage.total).toBe(1_800);
	expect(row2[0]?.cost).toBeCloseTo(0.36, 6);
});

it("boss-root-metrics: explicit no-delta clears pending without warning or duplicate write", async () => {
	const { dir, paths } = freshProject("boss-root-metric-no-delta");
	let bossUsage: MemberUsage = { ...ZERO_USAGE };
	let bossCost = 0;
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "sess-boss-metric-no-delta",
		deliverToBoss: () => {},
		getBossUsage: () => ({ usage: { ...bossUsage }, cost: bossCost, model: "magpie/group/sol" }),
	});
	trackRuntime(rt);
	rt.start();
	rt.setBossState("running");

	const root = await rt.createTask("boss", "No usage audit", "boss", undefined, { title: "No usage" });
	const fin = await rt.finishTask("boss", root.taskId, { outcome: "done", summary: "done" });
	expect(fin.ok, fin.message).toBe(true);

	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	try {
		expect(rt.flushPendingBossMetrics()).toBe(false);
		expect(warn).not.toHaveBeenCalled();
	} finally {
		warn.mockRestore();
	}

	// Pending was consumed by the explicit no-delta decision, so later usage is not retroactively billed to it.
	bossUsage = { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, total: 120 };
	bossCost = 0.05;
	expect(rt.flushPendingBossMetrics()).toBe(false);
	expect(readTaskMetrics(paths).filter((m) => m.taskId === root.taskId)).toHaveLength(0);
});

it("boss-root-metrics: failed direct non-running write keeps pending and stop retries it", async () => {
	const { dir, paths } = freshProject("boss-root-metric-direct-nonrunning-failure");
	let bossUsage: MemberUsage = { ...ZERO_USAGE };
	let bossCost = 0;
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "sess-boss-metric-direct-nonrunning",
		deliverToBoss: () => {},
		getBossUsage: () => ({ usage: { ...bossUsage }, cost: bossCost, model: "magpie/group/sol" }),
	});
	trackRuntime(rt);
	rt.start();

	const root = await rt.createTask("boss", "Direct audit", "boss", undefined, { title: "Direct" });
	bossUsage = { input: 700, output: 200, cacheRead: 0, cacheWrite: 0, total: 900 };
	bossCost = 0.25;
	blockMetricsFile(paths.metrics);
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	try {
		const fin = await rt.finishTask("boss", root.taskId, { outcome: "done", summary: "done" });
		expect(fin.ok, fin.message).toBe(true);
		expect(warn).toHaveBeenCalledTimes(1);
	} finally {
		warn.mockRestore();
	}
	// Still pending: the direct-write failure was retained instead of dropped.
	expect(rt.flushPendingBossMetrics()).toBe(false);

	rmSync(paths.metrics, { recursive: true, force: true });
	rt.stop();
	const rows = readTaskMetrics(paths).filter((m) => m.taskId === root.taskId);
	expect(rows).toHaveLength(1);
	expect(rows[0]?.usage.total).toBe(900);
	expect(rows[0]?.cost).toBeCloseTo(0.25, 6);
});

it("boss-root-metrics: repeated direct failures keep the earlier pending metric instead of overwriting it", async () => {
	const { dir, paths } = freshProject("boss-root-metric-direct-keep-earlier");
	let bossUsage: MemberUsage = { ...ZERO_USAGE };
	let bossCost = 0;
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "sess-boss-metric-direct-keep-earlier",
		deliverToBoss: () => {},
		getBossUsage: () => ({ usage: { ...bossUsage }, cost: bossCost, model: "magpie/group/sol" }),
	});
	trackRuntime(rt);
	rt.start();

	const root1 = await rt.createTask("boss", "First direct audit", "boss", undefined, { title: "First" });
	bossUsage = { input: 500, output: 100, cacheRead: 0, cacheWrite: 0, total: 600 };
	bossCost = 0.12;
	blockMetricsFile(paths.metrics);
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	try {
		const fin1 = await rt.finishTask("boss", root1.taskId, { outcome: "done", summary: "done" });
		expect(fin1.ok, fin1.message).toBe(true);
		const root2 = await rt.createTask("boss", "Second direct audit", "boss", undefined, { title: "Second" });
		bossUsage = { input: 2_000, output: 400, cacheRead: 0, cacheWrite: 0, total: 2_400 };
		bossCost = 0.48;
		const fin2 = await rt.finishTask("boss", root2.taskId, { outcome: "done", summary: "done" });
		expect(fin2.ok, fin2.message).toBe(true);
	} finally {
		warn.mockRestore();
	}

	rmSync(paths.metrics, { recursive: true, force: true });
	rt.stop();
	const rows = readTaskMetrics(paths);
	expect(rows.filter((m) => m.taskId === root1.taskId)).toHaveLength(1);
	expect(rows.filter((m) => m.taskId !== root1.taskId)).toHaveLength(0);
	expect(rows[0]?.usage.total).toBe(2_400);
	expect(rows[0]?.cost).toBeCloseTo(0.48, 6);
});

it("boss-root-metrics: running branch keeps an earlier pending metric instead of overwriting it", async () => {
	const { dir, paths } = freshProject("boss-root-metric-running-keep-earlier");
	let bossUsage: MemberUsage = { ...ZERO_USAGE };
	let bossCost = 0;
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "sess-boss-metric-running-keep-earlier",
		deliverToBoss: () => {},
		getBossUsage: () => ({ usage: { ...bossUsage }, cost: bossCost, model: "magpie/group/sol" }),
	});
	trackRuntime(rt);
	rt.start();
	rt.setBossState("running");

	const root1 = await rt.createTask("boss", "First running audit", "boss", undefined, { title: "First" });
	bossUsage = { input: 500, output: 100, cacheRead: 0, cacheWrite: 0, total: 600 };
	bossCost = 0.12;
	const fin1 = await rt.finishTask("boss", root1.taskId, { outcome: "done", summary: "done" });
	expect(fin1.ok, fin1.message).toBe(true);

	blockMetricsFile(paths.metrics);
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	try {
		expect(rt.flushPendingBossMetrics()).toBe(false);
		const root2 = await rt.createTask("boss", "Second running audit", "boss", undefined, { title: "Second" });
		bossUsage = { input: 2_000, output: 400, cacheRead: 0, cacheWrite: 0, total: 2_400 };
		bossCost = 0.48;
		const fin2 = await rt.finishTask("boss", root2.taskId, { outcome: "done", summary: "done" });
		expect(fin2.ok, fin2.message).toBe(true);
	} finally {
		warn.mockRestore();
	}

	rmSync(paths.metrics, { recursive: true, force: true });
	expect(rt.flushPendingBossMetrics()).toBe(true);
	const rows = readTaskMetrics(paths);
	const row1 = rows.filter((m) => m.taskId === root1.taskId);
	expect(row1).toHaveLength(1);
	// The first pending task kept ownership and the unadvanced watermark billed the cumulative delta to it.
	expect(row1[0]?.usage.total).toBe(2_400);
	expect(row1[0]?.cost).toBeCloseTo(0.48, 6);
	expect(rows.filter((m) => m.taskId !== root1.taskId)).toHaveLength(0);
	rt.stop();
});

it("boss-root-metrics: failed pending flush in non-running state does not let the next root task steal attribution", async () => {
	const { dir, paths } = freshProject("boss-root-metric-no-steal");
	let bossUsage: MemberUsage = { ...ZERO_USAGE };
	let bossCost = 0;
	let usageCalls = 0;
	let failNextUsageCalls = 0;
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "sess-boss-metric-no-steal",
		deliverToBoss: () => {},
		getBossUsage: () => {
			usageCalls += 1;
			if (failNextUsageCalls > 0) {
				failNextUsageCalls -= 1;
				return undefined;
			}
			return { usage: { ...bossUsage }, cost: bossCost, model: "magpie/group/sol" };
		},
	});
	trackRuntime(rt);
	rt.start();

	const root1 = await rt.createTask("boss", "First audit", "boss", undefined, { title: "First" });
	bossUsage = { input: 500, output: 100, cacheRead: 0, cacheWrite: 0, total: 600 };
	bossCost = 0.12;
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	try {
		// Fail root1's direct write, root2's createTask flush, and root2's finishTask flush (3 calls total).
		// If recordBossRootMetric attempted a second write for root2 on call #4, root2 would steal root1's delta.
		failNextUsageCalls = 3;
		const fin1 = await rt.finishTask("boss", root1.taskId, { outcome: "done", summary: "done" });
		expect(fin1.ok, fin1.message).toBe(true);
		const root2 = await rt.createTask("boss", "Second audit", "boss", undefined, { title: "Second" });
		bossUsage = { input: 1_500, output: 300, cacheRead: 0, cacheWrite: 0, total: 1_800 };
		bossCost = 0.36;
		const fin2 = await rt.finishTask("boss", root2.taskId, { outcome: "done", summary: "done" });
		expect(fin2.ok, fin2.message).toBe(true);
		expect(usageCalls).toBe(3);
	} finally {
		warn.mockRestore();
	}

	expect(rt.flushPendingBossMetrics()).toBe(true);
	const rows = readTaskMetrics(paths);
	expect(rows).toHaveLength(1);
	expect(rows[0]?.taskId).toBe(root1.taskId);
	expect(rows[0]?.usage.total).toBe(1_800);
	rt.stop();
});
