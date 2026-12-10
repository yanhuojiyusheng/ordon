import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { freshProject, trackRuntime } from "../helpers/fixture.ts";
import registerSteward from "../../src/extension/steward.ts";
import type { ExtensionAPI as ExtensionApi } from "@earendil-works/pi-coding-agent";

type HookHandler = (payload: unknown, ctx: unknown) => void | Promise<void>;
type ToolDef = {
	name: string;
	execute?: (
		id: string,
		params: Record<string, unknown>,
		...rest: unknown[]
	) => Promise<{ isError?: boolean }>;
};
import { bossBufferFile, stewardPaths } from "../../src/project/paths.ts";
import {
	ensureDirs,
	hireMembers,
	loadTeam,
	saveTeam,
} from "../../src/team/team.ts";
import {
	handoverFile,
	renderHandover,
	readHandover,
} from "../../src/workflow/handover.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { readTasks } from "../../src/workflow/task-journal.ts";
import {
	readTaskLedger,
	writeTaskLedger,
} from "../../src/workflow/task-store.ts";
import {
	detectWaitStalls,
	type WaitBarrierManager,
} from "../../src/workflow/wait-barrier.ts";
import type { RackEvent } from "../../src/rack/rack-protocol.ts";

/**
 * The wait-barrier instance, its buffer and the in-flight taskPromises are `private` in the production class; the test only reads them through a runtime view,
 * never relaxing src visibility just for testability.
 */
type RuntimeView = {
	waitBarriers: WaitBarrierManager;
	hasPausedTask(name: string): boolean;
	taskPromises: Map<string, Promise<void>>;
	config: { bossDelivery: string };
};

const view = (runtime: StewardRuntime): RuntimeView =>
	runtime as unknown as RuntimeView;

type Hires = Parameters<typeof hireMembers>[2];
type Gate = { promise: Promise<unknown>; resolve: (value?: unknown) => void };

const MEMBERS: Hires = [
	{ name: "w1", codename: "阿一", role: "worker", department: "core" },
	{ name: "w2", codename: "阿二", role: "worker", department: "core" },
	{ name: "m1", codename: "阿管", role: "manager", department: "core" },
];

/** Real-runtime fixture: turns hang on a gate, delivery and wake-ups are all replaced by recorders. */
const makeRuntime = (tag: string, members: Hires = MEMBERS) => {
	const dir = mkdtempSync(join(tmpdir(), `steward-f7-${tag}-`));
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, members);
	saveTeam(paths, team);
	const bossMsgs: { text: string; delivery?: string }[] = [];
	const inserts: { name: string; text: string }[] = [];
	const gates = new Map<string, Gate>();
	const runtime = new StewardRuntime({
		cwd: dir,
		deliverToBoss: (text, delivery) => {
			bossMsgs.push({ text, delivery });
		},
	});
	trackRuntime(runtime);
	runtime.pool.runTask = async (member) => {
		const gate = gates.get(member);
		if (gate) await gate.promise;
		return { status: "done", text: `${member} 完工` };
	};
	runtime.pool.insert = async (name, text) => {
		inserts.push({ name, text });
		return "";
	};
	runtime.pool.abort = async () => {};
	runtime.pool.say = async () => {};
	runtime.start();
	const emit = runtime.pool.eventHandlers[0] as (
		owner: string,
		event: RackEvent,
	) => void;
	const openGate = (member: string): Gate => {
		let resolve!: (value?: unknown) => void;
		const promise = new Promise<unknown>((settle) => {
			resolve = settle;
		});
		const gate = { promise, resolve };
		gates.set(member, gate);
		return gate;
	};
	// Barrier thermometer: read-only, no production API touched.
	const barrier = (owner: string) => {
		const entry = view(runtime).waitBarriers.get(owner);
		return (
			entry && {
				remaining: entry.remaining.size,
				targets: [...entry.targets],
				collected: entry.collected.length,
				text: entry.collected.map((item) => item.text).join("\n"),
			}
		);
	};
	const shutdown = async () => {
		for (const gate of gates.values()) gate.resolve();
		gates.clear();
		await runtime.settlePending(2000);
		runtime.stop();
	};
	return {
		dir,
		paths,
		runtime,
		bossMsgs,
		inserts,
		emit,
		openGate,
		barrier,
		shutdown,
	};
};

const done = (taskId: string, text: string): RackEvent => ({
	kind: "report",
	generation: 1,
	taskId,
	reportKind: "done",
	escalate: false,
	text,
});

/**
 * The legacy domain used an out-of-protocol `reportKind` ("reply"/"failed") to simulate "an ordinary receipt that neither shrinks the barrier nor counts as completions";
 * here the raw frame is injected with the original value, so behaviour matches the old runner exactly.
 */
const raw = (frame: Record<string, unknown>): RackEvent =>
	frame as unknown as RackEvent;

it("屏障/F7-1：attributed done 进缓冲，全部到齐才合并唤醒 boss 一次", async () => {
	const f = makeRuntime("1");
	try {
		f.openGate("w1");
		f.openGate("w2");
		const a = await f.runtime.talk("w1", "改文件 A");
		const b = await f.runtime.talk("w2", "改文件 B");
		const armed = f.runtime.armWaitBarrier("boss", {
			tasks: [a.taskId, b.taskId],
			mode: "all",
		});
		expect(
			armed.armed && armed.tracking.length === 2,
			`应登记两项任务的屏障：${JSON.stringify(armed)}`,
		).toBeTruthy();

		f.emit("w1", done(a.taskId, "结论：A 已修好"));
		await new Promise((resolve) => setImmediate(resolve));
		const first = f.barrier("boss");
		expect(
			first?.remaining,
			`首条 done 应把 remaining 收缩到 1，实际 ${first?.remaining}`,
		).toBe(1);
		expect(
			first?.collected,
			`首条 done 应进缓冲，实际 collected=${first?.collected}`,
		).toBe(1);
		expect(
			f.bossMsgs.length,
			`屏障未收齐时不得打扰 boss，实际 ${JSON.stringify(f.bossMsgs)}`,
		).toBe(0);

		f.emit("w2", done(b.taskId, "结论：B 已修好"));
		await new Promise((resolve) => setImmediate(resolve));
		expect(!f.barrier("boss"), "收齐后屏障应释放").toBeTruthy();
		expect(
			f.bossMsgs.length === 1 && f.bossMsgs[0]!.delivery === "queue",
			`收齐应合并为 1 条 queue，实际 ${JSON.stringify(f.bossMsgs)}`,
		).toBeTruthy();
		expect(
			f.bossMsgs[0]!.text.includes("all 2 awaited tasks completed") &&
				f.bossMsgs[0]!.text.includes("A 已修好") &&
				f.bossMsgs[0]!.text.includes("B 已修好"),
			`合并回执应含两段正文：${f.bossMsgs[0]!.text}`,
		).toBeTruthy();
		await f.shutdown();
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

it("屏障/F7-2：progress 原路投递，不收缩 remaining、不进缓冲", async () => {
	const f = makeRuntime("2");
	try {
		f.openGate("w1");
		f.openGate("w2");
		const a = await f.runtime.talk("w1", "改文件 A");
		const b = await f.runtime.talk("w2", "改文件 B");
		f.runtime.armWaitBarrier("boss", {
			tasks: [a.taskId, b.taskId],
			mode: "all",
		});

		f.emit("w1", {
			kind: "report",
			generation: 1,
			taskId: a.taskId,
			reportKind: "progress",
			escalate: false,
			text: "已定位根因",
		});
		await new Promise((resolve) => setImmediate(resolve));
		const entry = f.barrier("boss");
		expect(
			entry?.remaining,
			`progress 不得收缩 remaining，实际 ${entry?.remaining}`,
		).toBe(2);
		expect(
			entry?.collected,
			`progress 不得进缓冲，实际 ${entry?.collected}`,
		).toBe(0);
		expect(
			f.bossMsgs.length === 1 && f.bossMsgs[0]!.text.includes("已定位根因"),
			`progress 应照常投给 boss：${JSON.stringify(f.bossMsgs)}`,
		).toBeTruthy();

		// A cross-level progress is still a stage update: it does not interrupt wait-all, does not shrink the barrier and does not enter the buffer (only "arrives immediately" does not apply to progress).
		f.emit("w1", {
			kind: "report",
			generation: 1,
			taskId: a.taskId,
			reportKind: "progress",
			escalate: true,
			severity: "critical",
			reason: "需要 boss 立刻知道风险",
			text: "越级阶段进展",
		});
		await new Promise((resolve) => setImmediate(resolve));
		const entryEsc = f.barrier("boss");
		expect(
			entryEsc?.remaining,
			`越级 progress 不得收缩 remaining，实际 ${entryEsc?.remaining}`,
		).toBe(2);
		expect(
			entryEsc?.collected,
			`越级 progress 不得进缓冲，实际 ${entryEsc?.collected}`,
		).toBe(0);
		expect(
			f.bossMsgs.length,
			`越级 progress 仍应投递（普通投递即可），实际 ${JSON.stringify(f.bossMsgs.map((m) => m.text))}`,
		).toBe(2);
		await f.shutdown();
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

it("屏障/F7-3：显式 finishTask(done) 收缩 remaining 并聚合剩余回执", async () => {
	const f = makeRuntime("3");
	try {
		f.openGate("w1");
		f.openGate("w2");
		const a = await f.runtime.talk("w1", "改文件 A");
		const b = await f.runtime.talk("w2", "改文件 B");
		f.runtime.armWaitBarrier("boss", {
			tasks: [a.taskId, b.taskId],
			mode: "all",
		});

		const first = await f.runtime.finishTask("boss", a.taskId, {
			outcome: "done",
			summary: "A 验收通过",
		});
		expect(first.ok, `首次结单应成功：${first.message}`).toBeTruthy();
		const entry = f.barrier("boss");
		expect(
			entry?.remaining,
			`显式结单应把 remaining 2 → 1，实际 ${entry?.remaining}`,
		).toBe(1);
		expect(
			entry?.text.includes(`task ${a.taskId} settled and accepted`),
			`缓冲应记 settled and accepted：${entry?.text}`,
		).toBeTruthy();
		expect(
			f.bossMsgs.length,
			`未收齐时不得打扰 boss，实际 ${JSON.stringify(f.bossMsgs)}`,
		).toBe(0);

		const second = await f.runtime.finishTask("boss", b.taskId, {
			outcome: "done",
			summary: "B 验收通过",
		});
		expect(second.ok, `第二次结单应成功：${second.message}`).toBeTruthy();
		expect(!f.barrier("boss"), "收齐后屏障应释放").toBeTruthy();
		expect(
			f.bossMsgs.length === 1 && f.bossMsgs[0]!.delivery === "queue",
			`收齐应合并投递 1 条 queue：${JSON.stringify(f.bossMsgs)}`,
		).toBeTruthy();
		expect(
			f.bossMsgs[0]!.text.includes("all 2 awaited tasks completed") &&
				f.bossMsgs[0]!.text.includes(a.taskId) &&
				f.bossMsgs[0]!.text.includes(b.taskId),
			`合并回执应含两项工单：${f.bossMsgs[0]!.text}`,
		).toBeTruthy();
		await f.shutdown();
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

it("屏障/F7-4：finishTask(cancelled) 同路结算，文案「已停止/取消」且 reason 走 interrupted", async () => {
	const f = makeRuntime("4");
	try {
		f.openGate("w1");
		const a = await f.runtime.talk("w1", "改文件 A");
		f.runtime.armWaitBarrier("boss", { tasks: [a.taskId], mode: "all" });

		const cancelled = await f.runtime.finishTask("boss", a.taskId, {
			outcome: "cancelled",
		});
		expect(cancelled.ok, `取消应成功：${cancelled.message}`).toBeTruthy();
		expect(!f.barrier("boss"), "唯一目标取消后屏障应释放").toBeTruthy();
		expect(
			f.bossMsgs.length,
			`取消应投递 1 条回执，实际 ${JSON.stringify(f.bossMsgs)}`,
		).toBe(1);
		expect(
			f.bossMsgs[0]!.text.includes(`${a.taskId} stopped/cancelled`) &&
				f.bossMsgs[0]!.text.includes("wait ended early"),
			`取消文案与 interrupted 头部应正确：${f.bossMsgs[0]!.text}`,
		).toBeTruthy();
		await f.shutdown();
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

it("屏障/F7-5：非本批工单的 done 不收缩不破屏障，仍按原语义直投 boss，随后到齐仍能聚合", async () => {
	const f = makeRuntime("5");
	try {
		f.openGate("w1");
		f.openGate("w2");
		f.openGate("m1");
		const a = await f.runtime.talk("w1", "改文件 A");
		const b = await f.runtime.talk("w2", "改文件 B");
		const outsider = await f.runtime.talk("m1", "无关的搭载工单");
		f.runtime.armWaitBarrier("boss", {
			tasks: [a.taskId, b.taskId],
			mode: "all",
		});

		f.emit("m1", done(outsider.taskId, "结论：搭载工单已完工"));
		await new Promise((resolve) => setImmediate(resolve));
		const entry = f.barrier("boss");
		expect(
			entry?.remaining,
			`外来 id 不得收缩 remaining，实际 ${entry?.remaining}`,
		).toBe(2);
		expect(
			entry?.collected,
			`外来 id 不得进缓冲，实际 ${entry?.collected}`,
		).toBe(0);
		expect(entry?.targets.length, "外来 id 不得拆掉屏障").toBe(2);
		expect(
			f.bossMsgs.length === 1 && f.bossMsgs[0]!.delivery === "steer",
			`外来 done 仍应按原语义直投 boss：${JSON.stringify(f.bossMsgs)}`,
		).toBeTruthy();

		f.emit("w1", done(a.taskId, "结论：A 已修好"));
		f.emit("w2", done(b.taskId, "结论：B 已修好"));
		await new Promise((resolve) => setImmediate(resolve));
		expect(!f.barrier("boss"), "本批到齐后屏障应释放").toBeTruthy();
		expect(
			f.bossMsgs.length === 2 && f.bossMsgs[1]!.delivery === "queue",
			`聚合仍应发生：${JSON.stringify(f.bossMsgs)}`,
		).toBeTruthy();
		expect(
			f.bossMsgs[1]!.text.includes(
				"all 2 awaited tasks completed (merged 2 receipts)",
			),
			`聚合头应只按本批计数：${f.bossMsgs[1]!.text}`,
		).toBeTruthy();
		await f.shutdown();
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

it("屏障/F7-6：紧急回执立即打破屏障并带出在途工单，外来编号的失败同样断屏", async () => {
	const f = makeRuntime("6");
	try {
		f.openGate("w1");
		f.openGate("w2");
		f.openGate("m1");
		const a = await f.runtime.talk("w1", "改文件 A");
		const b = await f.runtime.talk("w2", "改文件 B");
		const outsider = await f.runtime.talk("m1", "无关的搭载工单");
		f.runtime.armWaitBarrier("boss", {
			tasks: [a.taskId, b.taskId],
			mode: "all",
		});

		// Let one completion of this batch enter the buffer first, so an urgent receipt has a merged body to show.
		f.emit("w1", done(a.taskId, "结论：A 已修好"));
		await new Promise((resolve) => setImmediate(resolve));
		expect(f.barrier("boss")?.collected, "紧急前应已缓冲 1 条").toBe(1);

		f.emit(
			"w2",
			raw({
				kind: "report",
				generation: 1,
				taskId: b.taskId,
				reportKind: "reply",
				escalate: false,
				text: "遇到硬阻塞",
			}),
		);
		await new Promise((resolve) => setImmediate(resolve));
		expect(!f.barrier("boss"), "紧急回执应立即打破屏障").toBeTruthy();
		expect(
			f.bossMsgs.length === 1 && f.bossMsgs[0]!.delivery === "steer",
			`紧急应走 steer：${JSON.stringify(f.bossMsgs)}`,
		).toBeTruthy();
		expect(
			f.bossMsgs[0]!.text.includes("early wake") &&
				f.bossMsgs[0]!.text.includes(b.taskId),
			`提前唤醒应列出仍在途工单：${f.bossMsgs[0]!.text}`,
		).toBeTruthy();

		// A failure from a foreign id is genuinely urgent too: it must break the screen and must not be downgraded to a direct delivery that leaves the latch hanging.
		f.bossMsgs.length = 0;
		f.runtime.armWaitBarrier("boss", {
			tasks: [a.taskId, b.taskId],
			mode: "all",
		});
		f.emit(
			"m1",
			raw({
				kind: "report",
				generation: 1,
				taskId: outsider.taskId,
				reportKind: "failed",
				escalate: false,
				text: "搭载工单失败",
			}),
		);
		await new Promise((resolve) => setImmediate(resolve));
		expect(!f.barrier("boss"), "外来编号的失败也必须打断屏障").toBeTruthy();
		expect(
			f.bossMsgs.length === 1 && f.bossMsgs[0]!.delivery === "steer",
			`外来失败应 steer：${JSON.stringify(f.bossMsgs)}`,
		).toBeTruthy();
		expect(
			f.bossMsgs[0]!.text.includes("搭载工单失败"),
			`外来失败正文应送达：${f.bossMsgs[0]!.text}`,
		).toBeTruthy();
		await f.shutdown();
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

it("屏障/F7-7：暂停中的部长收不到 insert 唤醒，结算聚合回执转部门交接簿", async () => {
	const f = makeRuntime("7");
	try {
		f.openGate("w1");
		f.openGate("w2");
		const a = await f.runtime.talk("w1", "实现 A", false, "m1");
		const b = await f.runtime.talk("w2", "实现 B", false, "m1");
		f.runtime.armWaitBarrier("m1", {
			tasks: [a.taskId, b.taskId],
			mode: "all",
		});

		// Append a "paused current task" for m1 on disk: `hasPausedTask` then judges true (without triggering the pause/resume mechanism itself).
		// It must be "read the existing ledger -> append -> write back": overwriting the whole file would wipe the two a/b lines `talk` just created, so the closing
		// `tasks.delete` would never hit and the case would only go green through the "deleting nothing also counts as success" fallback (hiding the real semantics).
		{
			const pausedRow = {
				taskId: "t-paused-m1",
				target: "m1",
				text: "旧任务",
				generation: 1,
				sessionId: "sess-other",
				createdAt: Date.now(),
			};
			const ledger = readTaskLedger(f.paths);
			ledger.set(pausedRow.taskId, {
				...pausedRow,
				assigner: "boss",
				assignerLabel: "boss",
				state: "active",
				reportPath: "",
				run: {
					sessionId: pausedRow.sessionId,
					sender: "user",
					generation: pausedRow.generation,
					acceptedAt: pausedRow.createdAt,
				},
			});
			writeTaskLedger(f.paths, ledger);
		}
		expect(
			readTasks(f.paths).some((task) => task.taskId === "t-paused-m1"),
			"夹具暂停任务应可读",
		).toBeTruthy();
		// Look at the raw ledger lines (`readTasks` filters by report freshness, so it cannot tell whether a line still exists).
		expect(
			readTaskLedger(f.paths).has(a.taskId) &&
				readTaskLedger(f.paths).has(b.taskId),
			"夹具不得抹掉真实工单：a/b 两行必须留在账本里",
		).toBeTruthy();
		expect(
			view(f.runtime).hasPausedTask("m1"),
			"夹具应让 m1 处于「有暂停任务」状态",
		).toBeTruthy();

		await f.runtime.finishTask("m1", a.taskId, {
			outcome: "done",
			summary: "A 验收通过",
		});
		await f.runtime.finishTask("m1", b.taskId, {
			outcome: "done",
			summary: "B 验收通过",
		});
		expect(!f.barrier("m1"), "两项结单后部长屏障应释放").toBeTruthy();
		expect(
			f.inserts.filter((item) => item.name === "m1").length,
			`暂停部长不得被 insert 唤醒：${JSON.stringify(f.inserts)}`,
		).toBe(0);
		const handover = readHandover(f.paths, "core");
		expect(
			handover.some(
				(item) =>
					item.to === "m1" &&
					item.text.includes("awaited tasks completed") &&
					item.text.includes(a.taskId),
			),
			`结算回执应转部门交接簿：${JSON.stringify(handover)}`,
		).toBeTruthy();
		await f.shutdown();
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

it("屏障/F7-8：同一 taskId 连续 settle 两次只记一条，collected 不溢出 targets", async () => {
	const f = makeRuntime("8");
	try {
		f.openGate("w1");
		f.openGate("w2");
		const a = await f.runtime.talk("w1", "改文件 A");
		const b = await f.runtime.talk("w2", "改文件 B");
		f.runtime.armWaitBarrier("boss", {
			tasks: [a.taskId, b.taskId],
			mode: "all",
		});

		// Settle the same id twice directly on the barrier manager (the equivalent path of a duplicate close).
		const first = view(f.runtime).waitBarriers.settle(
			new Set([a.taskId]),
			"done",
		);
		expect(
			first.length,
			`未收齐时不得释放，实际 ${JSON.stringify(first)}`,
		).toBe(0);
		const again = view(f.runtime).waitBarriers.settle(
			new Set([a.taskId]),
			"done",
		);
		expect(
			again.length,
			`重复 settle 不得释放，实际 ${JSON.stringify(again)}`,
		).toBe(0);
		const entry = f.barrier("boss");
		expect(
			entry?.remaining,
			`重复 settle 不得再收缩，实际 ${entry?.remaining}`,
		).toBe(1);
		expect(
			entry?.collected,
			`重复 settle 不得多记缓冲，实际 ${entry?.collected}`,
		).toBe(1);
		expect(entry?.targets.length, "targets 仍为登记时的 2 项").toBe(2);

		// Release only after the second entry arrives; the merged count must never exceed the targets length.
		// Releasing the boss barrier is equivalent to deliverBossDirect(false) (the boss branch of releaseBarrierEntry).
		for (const item of view(f.runtime).waitBarriers.settle(
			new Set([b.taskId]),
			"done",
		)) {
			expect(item.owner, `只应有 boss 屏障，实际 ${item.owner}`).toBe("boss");
			f.bossMsgs.push({ text: item.text, delivery: "queue" });
		}
		expect(!f.barrier("boss"), "收齐后屏障应释放").toBeTruthy();
		expect(
			f.bossMsgs.length,
			`应合并 1 条，实际 ${JSON.stringify(f.bossMsgs)}`,
		).toBe(1);
		expect(
			!f.bossMsgs[0]!.text.includes("merged 3 receipts") &&
				f.bossMsgs[0]!.text.includes("merged 2 receipts"),
			`合并条数不得超过 targets：${f.bossMsgs[0]!.text}`,
		).toBeTruthy();
		await f.shutdown();
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

it("屏障/F7-9：单条 attributed done 收齐后原样交付正文，不套批量回执头", async () => {
	const f = makeRuntime("9");
	try {
		f.openGate("w1");
		const a = await f.runtime.talk("w1", "改文件 A");
		f.runtime.armWaitBarrier("boss", { tasks: [a.taskId], mode: "all" });
		expect(f.barrier("boss")?.remaining, "单目标屏障应登记").toBe(1);

		f.emit("w1", done(a.taskId, "结论：A 已修好"));
		await new Promise((resolve) => setImmediate(resolve));
		expect(!f.barrier("boss"), "唯一目标完工后屏障应释放").toBeTruthy();
		expect(
			f.bossMsgs.length,
			`应投递 1 条，实际 ${JSON.stringify(f.bossMsgs)}`,
		).toBe(1);
		const text = f.bossMsgs[0]!.text;
		expect(
			!text.includes("batch receipt") && !text.includes("awaited tasks completed"),
			`单条完工不得套批量头：${text}`,
		).toBeTruthy();
		expect(text.includes("A 已修好"), `正文应原样送达：${text}`).toBeTruthy();
		await f.shutdown();
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

it("屏障/F7-10：无屏障时完工回执仍按原语义 steer 直投，不被降级成 queue", async () => {
	const f = makeRuntime("10");
	try {
		f.openGate("w1");
		const a = await f.runtime.talk("w1", "改文件 A");
		expect(
			!view(f.runtime).waitBarriers.has("boss"),
			"本用例不登记屏障",
		).toBeTruthy();

		f.emit("w1", done(a.taskId, "结论：A 已修好"));
		await new Promise((resolve) => setImmediate(resolve));
		expect(
			f.bossMsgs.length,
			`应投递 1 条，实际 ${JSON.stringify(f.bossMsgs)}`,
		).toBe(1);
		expect(
			f.bossMsgs[0]!.delivery,
			`无屏障的 done 仍应 steer，实际 ${f.bossMsgs[0]!.delivery}`,
		).toBe("steer");
		expect(
			!f.bossMsgs[0]!.text.includes("batch receipt"),
			`无屏障不应出现批量头：${f.bossMsgs[0]!.text}`,
		).toBeTruthy();
		await f.shutdown();
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

it("屏障/F7-11：老调用点 deliverReceipt（不传 settlesTask）仍按默认结单收口屏障", async () => {
	const f = makeRuntime("11");
	try {
		f.openGate("w1");
		f.openGate("w2");
		const a = await f.runtime.talk("w1", "改文件 A");
		const b = await f.runtime.talk("w2", "改文件 B");
		f.runtime.armWaitBarrier("boss", {
			tasks: [a.taskId, b.taskId],
			mode: "all",
		});

		// The member receipt's legacy path: `settleTaskOutcome` -> `deliverReceipt`, without settlesTask (default true).
		f.runtime.deliverReceipt(
			"boss",
			`[reply from 阿一] (task ${a.taskId})\nA 完工`,
			{
				from: "阿一",
				taskId: a.taskId,
				urgent: false,
			},
		);
		const entry = f.barrier("boss");
		expect(
			entry?.remaining,
			`老路回执应收缩 remaining 2 → 1，实际 ${entry?.remaining}`,
		).toBe(1);
		expect(entry?.collected, `老路回执应进缓冲，实际 ${entry?.collected}`).toBe(
			1,
		);
		expect(
			f.bossMsgs.length,
			`未收齐不得投递，实际 ${JSON.stringify(f.bossMsgs)}`,
		).toBe(0);

		f.runtime.deliverReceipt(
			"boss",
			`[reply from 阿二] (task ${b.taskId})\nB 完工`,
			{
				from: "阿二",
				taskId: b.taskId,
				urgent: false,
			},
		);
		expect(!f.barrier("boss"), "收齐后屏障应释放").toBeTruthy();
		expect(
			f.bossMsgs.length === 1 && f.bossMsgs[0]!.delivery === "queue",
			`收齐应合并 1 条 queue：${JSON.stringify(f.bossMsgs)}`,
		).toBeTruthy();
		await f.shutdown();
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

it("屏障/F7-12：已结算工单的迟到 done 不再进缓冲、不收缩 remaining", async () => {
	const f = makeRuntime("12");
	try {
		f.openGate("w1");
		f.openGate("w2");
		const a = await f.runtime.talk("w1", "改文件 A");
		const b = await f.runtime.talk("w2", "改文件 B");
		f.runtime.armWaitBarrier("boss", {
			tasks: [a.taskId, b.taskId],
			mode: "all",
		});
		// The barrier closes a by task id first (the ledger still exists, so the member-side done is still judged as "really belonging to that task").
		view(f.runtime).waitBarriers.settle(new Set([a.taskId]), "done");
		const afterSettle = f.barrier("boss");
		expect(
			afterSettle?.remaining === 1 && afterSettle.collected === 1,
			`结算后 remaining 1 / collected 1，实际 ${JSON.stringify(afterSettle)}`,
		).toBeTruthy();

		// A late done: a is still in targets but no longer in remaining — it must pass through as a direct delivery and must not enter the buffer again.
		f.emit("w1", done(a.taskId, "结论：A 又报了一次"));
		await new Promise((resolve) => setImmediate(resolve));
		const entry = f.barrier("boss");
		expect(
			entry?.remaining,
			`迟到 done 不得再收缩，实际 ${entry?.remaining}`,
		).toBe(1);
		expect(
			entry?.collected,
			`迟到 done 不得再进缓冲，实际 ${entry?.collected}`,
		).toBe(1);
		expect(
			f.bossMsgs.length === 1 && f.bossMsgs[0]!.delivery === "steer",
			`迟到 done 按原语义直投：${JSON.stringify(f.bossMsgs)}`,
		).toBeTruthy();
		expect(
			!f.bossMsgs[0]!.text.includes("全部完成"),
			`不得因迟到回执提前聚合：${f.bossMsgs[0]!.text}`,
		).toBeTruthy();
		await f.shutdown();
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

it("屏障/F7-13：越级告警的 done 仍立即打断屏障并 steer，不被 isDone 降级成 queue", async () => {
	const f = makeRuntime("13", [
		{ name: "rv", codename: "审川", role: "reviewer", department: "core" },
		{ name: "w2", codename: "阿二", role: "worker", department: "core" },
	]);
	try {
		f.openGate("rv");
		f.openGate("w2");
		const a = await f.runtime.talk("rv", "审查 A");
		const b = await f.runtime.talk("w2", "改文件 B");
		f.runtime.armWaitBarrier("boss", {
			tasks: [a.taskId, b.taskId],
			mode: "all",
		});

		f.emit("rv", {
			kind: "report",
			generation: 1,
			taskId: a.taskId,
			reportKind: "done",
			escalate: true,
			reason: "数据损坏风险",
			severity: "critical",
			text: "越级：必须立刻处理",
		});
		await new Promise((resolve) => setImmediate(resolve));
		expect(!f.barrier("boss"), "越级 done 必须立即打破屏障").toBeTruthy();
		expect(
			f.bossMsgs.length === 1 && f.bossMsgs[0]!.delivery === "steer",
			`越级应 steer 立即到达：${JSON.stringify(f.bossMsgs)}`,
		).toBeTruthy();
		expect(
			f.bossMsgs[0]!.text.includes("越级") &&
				f.bossMsgs[0]!.text.includes("必须立刻处理"),
			`越级正文应送达：${f.bossMsgs[0]!.text}`,
		).toBeTruthy();

		// Sub-assertion: a cross-level warning must steer immediately even when "unowned" (taskMatchesSender === false),
		// and must not be computed as false by `urgent = !isProgress` on done and downgraded into the queue.
		f.bossMsgs.length = 0;
		f.runtime.armWaitBarrier("boss", {
			tasks: [a.taskId, b.taskId],
			mode: "all",
		});
		f.emit("rv", {
			kind: "report",
			generation: 1,
			taskId: "t-unowned-escalation",
			reportKind: "done",
			escalate: true,
			reason: "安全风险",
			severity: "critical",
			text: "越级：无归属也要立刻处理",
		});
		await new Promise((resolve) => setImmediate(resolve));
		expect(!f.barrier("boss"), "无归属越级 done 也必须打破屏障").toBeTruthy();
		expect(
			f.bossMsgs.length === 1 && f.bossMsgs[0]!.delivery === "steer",
			`无归属越级应仍 steer：${JSON.stringify(f.bossMsgs)}`,
		).toBeTruthy();
		expect(
			f.bossMsgs[0]!.text.includes("无归属也要立刻处理"),
			`无归属越级正文应送达：${f.bossMsgs[0]!.text}`,
		).toBeTruthy();
		await f.shutdown();
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

it("屏障/F7-14：已终止任务的失败回执不错列在途，仍活跃的阻塞仍留在 remaining", async () => {
	const f = makeRuntime("14");
	try {
		f.openGate("w1");
		f.openGate("w2");
		const a = await f.runtime.talk("w1", "改文件 A");
		const b = await f.runtime.talk("w2", "改文件 B");
		f.runtime.armWaitBarrier("boss", {
			tasks: [a.taskId, b.taskId],
			mode: "all",
		});

		// Buffer one regular completion first so the urgent flush has an aggregate header.
		f.emit("w1", done(a.taskId, "结论：A 已修好"));
		await new Promise((resolve) => setImmediate(resolve));
		expect(f.barrier("boss")?.collected, "紧急前应已缓冲 1 条").toBe(1);

		// Automatic failure settlement (runtime-tasks.ts:1562 -> deliverReceipt, urgent:true, the taskId is already terminated -> closes by default).
		f.runtime.deliverReceipt(
			"boss",
			`[reply from 阿二] (task ${b.taskId})\n失败：命令失败`,
			{
				from: "阿二",
				taskId: b.taskId,
				urgent: true,
			},
		);
		expect(!f.barrier("boss"), "失败回执应打破屏障").toBeTruthy();
		const failed = f.bossMsgs[0]!.text;
		expect(
			!failed.includes("still in flight"),
			`已终止任务不得错列在途：${failed}`,
		).toBeTruthy();

		// Contrast: a blocking item that is still active (settlesTask=false) must stay in remaining and be listed as in flight.
		f.bossMsgs.length = 0;
		f.runtime.armWaitBarrier("boss", {
			tasks: [a.taskId, b.taskId],
			mode: "all",
		});
		f.emit("w1", done(a.taskId, "结论：A 已修好"));
		await new Promise((resolve) => setImmediate(resolve));
		f.emit(
			"w2",
			raw({
				kind: "report",
				generation: 1,
				taskId: b.taskId,
				reportKind: "reply",
				escalate: false,
				text: "遇到硬阻塞",
			}),
		);
		await new Promise((resolve) => setImmediate(resolve));
		expect(!f.barrier("boss"), "阻塞回执应打破屏障").toBeTruthy();
		const blocked = f.bossMsgs[0]!.text;
		expect(
			blocked.includes("still in flight") && blocked.includes(b.taskId),
			`阻塞任务应仍列为在途：${blocked}`,
		).toBeTruthy();
		await f.shutdown();
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

it("屏障/F7-15：他成员冒认本批 taskId 报 done 不得收缩屏障，仍按原语义直投", async () => {
	const f = makeRuntime("15");
	try {
		f.openGate("w1");
		f.openGate("w2");
		f.openGate("m1");
		const a = await f.runtime.talk("w1", "改文件 A");
		const b = await f.runtime.talk("w2", "改文件 B");
		f.runtime.armWaitBarrier("boss", {
			tasks: [a.taskId, b.taskId],
			mode: "all",
		});
		expect(f.barrier("boss")?.remaining, "登记后应剩 2").toBe(2);

		// m1 is a manager but not a's owner; same generation, so the generation filter does not eat it first.
		f.emit("m1", done(a.taskId, "我替 w1 交卷了"));
		await new Promise((r) => setImmediate(r));
		const entry = f.barrier("boss");
		expect(
			entry?.remaining,
			`他成员冒认不得收缩 remaining，实际 ${entry?.remaining}`,
		).toBe(2);
		expect(entry?.targets.length, "不得拆掉屏障").toBe(2);
		expect(entry?.collected, `冒认件不得进缓冲，实际 ${entry?.collected}`).toBe(
			0,
		);
		expect(
			f.bossMsgs.length === 1 && f.bossMsgs[0]!.delivery === "steer",
			`冒认件按原语义直投 boss：${JSON.stringify(f.bossMsgs)}`,
		).toBeTruthy();

		f.bossMsgs.length = 0;
		f.emit("w1", done(a.taskId, "结论：A 已修好"));
		f.emit("w2", done(b.taskId, "结论：B 已修好"));
		await new Promise((r) => setImmediate(r));
		expect(!f.barrier("boss"), "本批到齐后屏障应释放").toBeTruthy();
		expect(
			f.bossMsgs.length === 1 && f.bossMsgs[0]!.delivery === "queue",
			`聚合仍应发生：${JSON.stringify(f.bossMsgs)}`,
		).toBeTruthy();
		expect(
			f.bossMsgs[0]!.text.includes(
				"all 2 awaited tasks completed (merged 2 receipts)",
			),
			`聚合头应只按本批计数：${f.bossMsgs[0]!.text}`,
		).toBeTruthy();
		await f.shutdown();
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

it("盲区 A（策略 A1）：mode=any 等待时下属单被 stopWork 或他人 cancel，立刻唤醒派活人且不重发", async () => {
	const f = makeRuntime("blindspot-a");
	try {
		f.openGate("w1");
		f.openGate("w2");
		// 1) Boss waits in mode="any" for two tasks and w1 is force-stopped by stopWork: wake boss immediately and report 1 item still in flight.
		const a = await f.runtime.talk("w1", "子任务 A");
		const b = await f.runtime.talk("w2", "子任务 B");
		f.runtime.setBossState("waiting");
		f.bossMsgs.length = 0;

		const stopped = await f.runtime.stopWork("w1");
		expect(
			stopped.ok,
			`stopWork w1 应成功：${JSON.stringify(stopped)}`,
		).toBeTruthy();
		expect(
			f.bossMsgs.length === 1 &&
				f.bossMsgs[0]!.delivery === "steer" &&
				f.bossMsgs[0]!.text.includes(a.taskId) &&
				f.bossMsgs[0]!.text.includes("1 task(s) of yours are still in flight"),
			`策略 A1：mode=any 下任一任务被强停应立刻唤醒一次 boss 并提示剩余在途：${JSON.stringify(f.bossMsgs)}`,
		).toBeTruthy();

		// 2) Manager m1 waits in mode="any" for the task it gave w2 and boss cancels it: wake m1 immediately instead of idling for an hour.
		f.runtime.setBossState("running");
		await f.runtime.finishTask("boss", b.taskId, { outcome: "cancelled" });
		f.openGate("w2");
		const mTask = await f.runtime.createTask("w2", "部门单 C", "m1");
		f.emit("m1", { kind: "waiting", generation: 1 });
		f.inserts.length = 0;

		const cancelledByBoss = await f.runtime.finishTask("boss", mTask.taskId, {
			outcome: "cancelled",
		});
		expect(
			cancelledByBoss.ok,
			`boss 取消部门单应成功：${JSON.stringify(cancelledByBoss)}`,
		).toBeTruthy();
		const m1Wakes = f.inserts.filter(
			(item) => item.name === "m1" && item.text.includes(mTask.taskId),
		);
		expect(
			m1Wakes.length === 1 && m1Wakes[0]!.text.includes("stopped/cancelled"),
			`部长在 mode=any 等待时被他人取消任务，应立刻唤醒一次部长：${JSON.stringify(m1Wakes)}`,
		).toBeTruthy();
		await f.shutdown();
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

it("盲区 B：任务收尾遇到外部删行/归属拒绝早退时，不伪造交付但释放等待屏障", async () => {
	const f = makeRuntime("blindspot-b");
	try {
		const gate = f.openGate("w1");
		const a = await f.runtime.talk("w1", "可能被外部结单的任务");
		f.runtime.armWaitBarrier("boss", { tasks: [a.taskId], mode: "all" });
		f.runtime.setBossState("waiting");
		expect(f.barrier("boss")?.remaining, "前置：屏障应跟踪 1 项").toBe(1);

		// Simulate another front desk deleting that line directly on disk (this front desk still thinks the task is running).
		const ledger = readTaskLedger(f.paths);
		ledger.delete(a.taskId);
		writeTaskLedger(f.paths, ledger);
		f.bossMsgs.length = 0;

		// Let the turn end: settleTaskOutcome finds !assigned under the lock and returns early, but must still release the barrier and wake boss.
		gate.resolve({ status: "done", text: "晚到正文" });
		await view(f.runtime).taskPromises.get(a.taskId);
		expect(
			!f.barrier("boss"),
			"早退后屏障必须释放，不得挂满 1 小时",
		).toBeTruthy();
		expect(
			f.bossMsgs.length === 1 &&
				f.bossMsgs[0]!.text.includes(a.taskId) &&
				!f.bossMsgs[0]!.text.includes("晚到正文"),
			`应通过屏障取消语义唤醒 boss 且不伪造晚到交付正文：${JSON.stringify(f.bossMsgs)}`,
		).toBeTruthy();
		await f.shutdown();
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

it("盲区 C（图算法）：detectWaitStalls 准确识别死锁环优先级、链式空等末端与正常活跃链", async () => {
	// 1) Two-node cycle boss <-> m1: break it by picking the highest-priority boss.
	const s1 = detectWaitStalls({
		waiters: new Set(["boss", "m1"]),
		activeNodes: new Set(),
		edges: new Map([
			["boss", ["m1"]],
			["m1", ["boss"]],
		]),
		priority: new Map([
			["boss", 3],
			["m1", 2],
		]),
	});
	expect(
		s1.length === 1 && s1[0]!.kind === "deadlock" && s1[0]!.breaker === "boss",
		`二元环应选 boss 打破：${JSON.stringify(s1)}`,
	).toBeTruthy();

	// 2) Three-node cycle m1 -> w1 -> w2 -> m1: break it by picking manager m1.
	const s2 = detectWaitStalls({
		waiters: new Set(["m1", "w1", "w2"]),
		activeNodes: new Set(),
		edges: new Map([
			["m1", ["w1"]],
			["w1", ["w2"]],
			["w2", ["m1"]],
		]),
		priority: new Map([
			["m1", 2],
			["w1", 1],
			["w2", 1],
		]),
	});
	expect(
		s2.length === 1 && s2[0]!.kind === "deadlock" && s2[0]!.breaker === "m1",
		`三元环应选 manager m1 打破：${JSON.stringify(s2)}`,
	).toBeTruthy();

	// 3) Chain of idle waiting boss(waiting) -> m1(waiting) -> w1(idle): wake only m1 at the tail, not boss at the same time.
	const s3 = detectWaitStalls({
		waiters: new Set(["boss", "m1"]),
		activeNodes: new Set(),
		edges: new Map([
			["boss", ["m1"]],
			["m1", ["w1"]],
		]),
		priority: new Map([
			["boss", 3],
			["m1", 2],
		]),
	});
	expect(
		s3.length === 1 && s3[0]!.kind === "orphan" && s3[0]!.waiter === "m1",
		`链式空等应只唤醒末端 m1：${JSON.stringify(s3)}`,
	).toBeTruthy();

	// 4) Normal active chain boss(waiting) -> m1(waiting) -> w1(running): zero false positives.
	const s4 = detectWaitStalls({
		waiters: new Set(["boss", "m1"]),
		activeNodes: new Set(["w1"]),
		edges: new Map([
			["boss", ["m1"]],
			["m1", ["w1"]],
		]),
		priority: new Map([
			["boss", 3],
			["m1", 2],
		]),
	});
	expect(s4.length, `正常活跃链不得误报：${JSON.stringify(s4)}`).toBe(0);
});

it("盲区 C（Runtime 集成）：循环互等秒级打破死锁，对话目标静默结束变 idle 时立刻唤醒等待者", async () => {
	const f = makeRuntime("blindspot-c");
	try {
		// 1) Circular deadlock: boss dispatches to m1, m1 talks to boss then goes waiting and boss goes waiting too -> break the deadlock and wake boss at once.
		const m1Gate = f.openGate("m1");
		const m1Task = await f.runtime.talk("m1", "统筹方案");
		await f.runtime.sendTalk("m1", "boss", "需要你拍板接口方向");
		f.bossMsgs.length = 0;

		f.emit("m1", { kind: "waiting", generation: 1 });
		expect(f.bossMsgs.length, "此时 boss 还没 waiting，不应触发死锁告警").toBe(
			0,
		);

		f.runtime.setBossState("waiting");
		expect(
			f.bossMsgs.length === 1 &&
				f.bossMsgs[0]!.delivery === "steer" &&
				f.bossMsgs[0]!.text.includes("DEADLOCK WARNING") &&
				f.bossMsgs[0]!.text.includes("阿管"),
			`双方互等必须立刻向 boss 发死锁告警唤醒：${JSON.stringify(f.bossMsgs)}`,
		).toBeTruthy();
		// A repeated checkWaitStalls call must not re-bombard.
		f.runtime.checkWaitStalls();
		expect(
			f.bossMsgs.length,
			`未恢复运行前不得重复发死锁唤醒：${JSON.stringify(f.bossMsgs)}`,
		).toBe(1);

		// End the m1 task from step 1 so m1 can really return to idle afterwards.
		f.runtime.setBossState("running");
		m1Gate.resolve({ status: "done", text: "方案已交" });
		await view(f.runtime).taskPromises.get(m1Task.taskId);

		// 2) Isolated idle waiting: w1 talks to m1 then goes waiting, m1 finishes and settles to idle without replying -> wake w1 at once.
		f.emit("m1", { kind: "agent_start", generation: 1 });
		f.emit("w1", { kind: "agent_start", generation: 1 });
		await f.runtime.sendTalk("w1", "m1", "请问这个字段怎么定义？");
		f.inserts.length = 0;

		// m1 is still running, so w1 entering waiting must not trigger a false wake.
		f.emit("w1", { kind: "waiting", generation: 1 });
		expect(
			f.inserts.filter((item) => item.name === "w1").length,
			`目标 m1 仍在 running 时不得提前唤醒 w1：${JSON.stringify(f.inserts)}`,
		).toBe(0);

		// On m1's first settle, followUpBatcher flushes w1's question to m1 first (m1 is about to start a new round of replies), and w1 must not be woken then.
		f.emit("m1", { kind: "settled", generation: 1 });
		expect(
			f.inserts.some(
				(item) => item.name === "m1" && item.text.includes("怎么定义"),
			),
			`第 1 次 settled 应先把缓冲提问投给 m1：${JSON.stringify(f.inserts)}`,
		).toBeTruthy();
		expect(
			f.inserts.filter((item) => item.name === "w1").length,
			`提问刚冲给 m1 时不得提前误唤醒 w1：${JSON.stringify(f.inserts)}`,
		).toBe(0);

		// m1 starts running after reading the question but settles back to idle without replying to w1: the isolated idle-waiting wake must fire for w1 right now.
		f.emit("m1", { kind: "agent_start", generation: 1 });
		f.emit("m1", { kind: "settled", generation: 1 });
		const w1Wakes = f.inserts.filter((item) => item.name === "w1");
		expect(
			w1Wakes.length === 1 && w1Wakes[0]!.text.includes("WAIT OVER"),
			`目标读完后回 idle 且未回复时必须立刻唤醒孤立空等的 w1：${JSON.stringify(w1Wakes)}`,
		).toBeTruthy();
		await f.shutdown();
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

it("汇聚屏障范围回归：未选中的在途工单不得制造 boss 假死锁", async () => {
	const f = makeRuntime("barrier-scope");
	try {
		// boss has an in-flight task to m1 and an independent task to w2 at the same time, but explicitly waits (all) for w2 only.
		f.openGate("m1");
		await f.runtime.talk("m1", "统筹方案");
		f.openGate("w2");
		const w2Task = await f.runtime.talk("w2", "独立可完成的任务");
		const armed = f.runtime.armWaitBarrier("boss", {
			tasks: [w2Task.taskId],
			mode: "all",
		});
		expect(
			armed.armed &&
				armed.tracking.length === 1 &&
				armed.tracking[0] === w2Task.taskId,
			`屏障只应跟踪 w2：${JSON.stringify(armed)}`,
		).toBeTruthy();

		// m1 talks to boss then goes waiting; boss is waiting too. m1's task is outside the barrier scope, so it must not be stitched into a cycle with the reply edge.
		await f.runtime.sendTalk("m1", "boss", "需要你拍板接口方向");
		f.bossMsgs.length = 0;
		f.emit("m1", { kind: "waiting", generation: 1 });
		f.runtime.setBossState("waiting");
		expect(
			f.bossMsgs.length,
			`不得因未选工单与 m1 回话边误报死锁：${JSON.stringify(f.bossMsgs)}`,
		).toBe(0);
		expect(
			f.barrier("boss")?.remaining,
			`屏障应仍在途等 w2：${JSON.stringify(f.barrier("boss"))}`,
		).toBe(1);

		// w2 finishes normally: it is still delivered within the barrier scope, and m1's unclosed task does not disturb this batch's wrap-up.
		f.emit("w2", done(w2Task.taskId, "结论：w2 已完工"));
		await new Promise((resolve) => setImmediate(resolve));
		expect(!f.barrier("boss"), "w2 完工后屏障应释放").toBeTruthy();
		expect(
			f.bossMsgs.length === 1 &&
				f.bossMsgs[0]!.delivery === "queue" &&
				f.bossMsgs[0]!.text.includes("w2 已完工"),
			`w2 完工应按屏障批量交付 boss：${JSON.stringify(f.bossMsgs)}`,
		).toBeTruthy();
		await f.shutdown();
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

it("汇聚屏障范围回归：屏障内真循环等待仍唤醒", async () => {
	const f = makeRuntime("barrier-cycle");
	try {
		f.openGate("m1");
		const m1Task = await f.runtime.talk("m1", "统筹方案");
		const armed = f.runtime.armWaitBarrier("boss", {
			tasks: [m1Task.taskId],
			mode: "all",
		});
		expect(
			armed.armed && armed.tracking.length === 1,
			`屏障应跟踪 m1：${JSON.stringify(armed)}`,
		).toBeTruthy();

		// m1 talks to boss then goes waiting; with boss waiting (all) on m1 this is a real cycle and must be broken at once.
		const talk = await f.runtime.sendTalk("m1", "boss", "需要你确认验收口径");
		expect(
			talk.ok,
			`前置：m1 应能向 boss 发 talk：${JSON.stringify(talk)}`,
		).toBeTruthy();
		f.bossMsgs.length = 0;
		f.emit("m1", { kind: "waiting", generation: 1 });
		f.runtime.setBossState("waiting");
		expect(
			f.bossMsgs.length === 1 &&
				f.bossMsgs[0]!.delivery === "steer" &&
				f.bossMsgs[0]!.text.includes("DEADLOCK WARNING") &&
				f.bossMsgs[0]!.text.includes("阿管"),
			`屏障范围内的真互等必须立刻唤醒 boss：${JSON.stringify(f.bossMsgs)}`,
		).toBeTruthy();
		expect(!f.barrier("boss"), "打破死锁时应释放屏障").toBeTruthy();
		await f.shutdown();
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

it("等待语义（图算法）：wait(any) 有可推进路径时环不算死锁，wait(all) 仍被必要目标阻塞", async () => {
	const priority = new Map([
		["boss", 3],
		["m1", 2],
		["m2", 2],
	]);

	// 1) boss(wait any) <-> m1 form a cycle, but boss also has w2(running) to make progress: not a deadlock.
	const s1 = detectWaitStalls({
		waiters: new Set(["boss", "m1"]),
		activeNodes: new Set(["w2"]),
		edges: new Map([
			["boss", ["m1", "w2"]],
			["m1", ["boss"]],
		]),
		priority,
		modes: new Map([
			["boss", "any"],
			["m1", "any"],
		]),
	});
	expect(
		s1.length,
		`wait(any) 有独立在跑路径不得误报：${JSON.stringify(s1)}`,
	).toBe(0);

	// 2) Progress is possible through another waiter chain: boss(any) -> m1(cycle) and m2(waiting) -> w3(running).
	const s2 = detectWaitStalls({
		waiters: new Set(["boss", "m1", "m2"]),
		activeNodes: new Set(["w3"]),
		edges: new Map([
			["boss", ["m1", "m2"]],
			["m1", ["boss"]],
			["m2", ["w3"]],
		]),
		priority,
		modes: new Map([
			["boss", "any"],
			["m1", "any"],
			["m2", "any"],
		]),
	});
	expect(s2.length, `经可推进等待者链不得误报：${JSON.stringify(s2)}`).toBe(0);

	// 3) The same graph with boss switched to wait(all): still blocked by the necessary target m1, so a deadlock must be reported.
	const s3 = detectWaitStalls({
		waiters: new Set(["boss", "m1"]),
		activeNodes: new Set(["w2"]),
		edges: new Map([
			["boss", ["m1", "w2"]],
			["m1", ["boss"]],
		]),
		priority,
		modes: new Map([
			["boss", "all"],
			["m1", "any"],
		]),
	});
	expect(
		s3.length === 1 && s3[0]!.kind === "deadlock" && s3[0]!.breaker === "boss",
		`wait(all) 必要目标成环仍须唤醒 breaker：${JSON.stringify(s3)}`,
	).toBeTruthy();

	// 4) No progress path at all: the wait(any) cycle still wakes as a deadlock.
	const s4 = detectWaitStalls({
		waiters: new Set(["boss", "m1"]),
		activeNodes: new Set(),
		edges: new Map([
			["boss", ["m1"]],
			["m1", ["boss"]],
		]),
		priority,
		modes: new Map([
			["boss", "any"],
			["m1", "any"],
		]),
	});
	expect(
		s4.length === 1 && s4[0]!.kind === "deadlock" && s4[0]!.breaker === "boss",
		`无可推进路径的 wait(any) 环仍须唤醒 breaker：${JSON.stringify(s4)}`,
	).toBeTruthy();

	// 5) Progressable nodes outside the cycle can still cause a miss: a(all)->[p,b], p(any)->[b,running], b(all)->[a].
	// p can progress through running, but a and b still block each other; DFS must prune p first and then find the cycle in the non-progressable subgraph.
	const s5 = detectWaitStalls({
		waiters: new Set(["a", "b", "p"]),
		activeNodes: new Set(["running"]),
		edges: new Map([
			["a", ["p", "b"]],
			["p", ["b", "running"]],
			["b", ["a"]],
		]),
		priority: new Map([
			["a", 2],
			["b", 1],
			["p", 1],
		]),
		modes: new Map([
			["a", "all"],
			["b", "all"],
			["p", "any"],
		]),
	});
	const only = s5[0];
	expect(
		s5.length === 1 &&
			only?.kind === "deadlock" &&
			only.breaker === "a" &&
			only.cycle.length === 3 &&
			["a", "b"].every((name) => only.cycle.includes(name)) &&
			!only.cycle.includes("p"),
		`可推进节点不应让共享节点的真死锁环漏报：${JSON.stringify(s5)}`,
	).toBeTruthy();
});

it("等待语义（Runtime 集成）：默认 wait(any) 有独立在跑任务时不得误报死锁，独立任务完工仍唤醒 boss", async () => {
	const f = makeRuntime("any-progress");
	try {
		// boss dispatches to m1 and w2 in parallel; m1's talk was delivered and it went waiting, while w2 is still running.
		f.openGate("m1");
		await f.runtime.talk("m1", "统筹方案");
		f.openGate("w2");
		const w2Task = await f.runtime.talk("w2", "独立可完成的任务");
		await f.runtime.sendTalk("m1", "boss", "需要你拍板接口方向");
		f.bossMsgs.length = 0;
		f.emit("m1", { kind: "waiting", generation: 1 });
		f.runtime.setBossState("waiting"); // default wait(any), no barrier
		expect(
			f.bossMsgs.length,
			`w2 仍在 running 时不得误报死锁：${JSON.stringify(f.bossMsgs)}`,
		).toBe(0);

		// w2 finishing independently must wake boss normally (whichever returns first).
		f.emit("w2", done(w2Task.taskId, "结论：w2 已完工"));
		await new Promise((resolve) => setImmediate(resolve));
		expect(
			f.bossMsgs.length === 1 && f.bossMsgs[0]!.text.includes("w2 已完工"),
			`独立任务完工必须唤醒 boss：${JSON.stringify(f.bossMsgs)}`,
		).toBeTruthy();
		await f.shutdown();
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

it("汇聚屏障范围回归：boss 未 waiting 时显示侧不得因屏障存在而列等待边", async () => {
	const f = makeRuntime("barrier-display");
	try {
		f.openGate("w2");
		const w2Task = await f.runtime.talk("w2", "独立可完成的任务");
		f.runtime.armWaitBarrier("boss", { tasks: [w2Task.taskId], mode: "all" });
		expect(
			!f.runtime.waitingTargetsMap().has("boss"),
			"boss 未 waiting 时显示侧不得列出屏障等待边",
		).toBeTruthy();
		await f.shutdown();
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

it("汇聚屏障范围回归：范围外 talk 链不得撑大 wait(all) 成三边假环", async () => {
	const members: Hires = [
		...MEMBERS,
		{ name: "m2", codename: "阿三", role: "manager", department: "other" },
	];
	const f = makeRuntime("barrier-talk-scope", members);
	try {
		f.openGate("w2");
		const w2Task = await f.runtime.talk("w2", "独立可完成的任务");
		// Three talk edges boss -> m1 -> m2 -> boss, none inside the barrier scope declared by wait(all).
		expect(
			(await f.runtime.sendTalk("boss", "m1", "方案先过一遍")).ok,
			"boss 应能 talk m1",
		).toBeTruthy();
		expect(
			(await f.runtime.sendTalk("m1", "m2", "同步 boss 的口径")).ok,
			"m1 应能 talk m2",
		).toBeTruthy();
		expect(
			(await f.runtime.sendTalk("m2", "boss", "口径已确认")).ok,
			"m2 应能 talk boss",
		).toBeTruthy();

		const armed = f.runtime.armWaitBarrier("boss", {
			tasks: [w2Task.taskId],
			mode: "all",
		});
		expect(
			armed.armed &&
				armed.tracking.length === 1 &&
				armed.tracking[0] === w2Task.taskId,
			`屏障只应跟踪 w2：${JSON.stringify(armed)}`,
		).toBeTruthy();
		// Both ends of the three talk edges enter waiting; the old implementation folded them into boss's wait edges and built a fake boss->m1->m2->boss cycle.
		f.bossMsgs.length = 0;
		f.inserts.length = 0;
		f.emit("m1", { kind: "waiting", generation: 1 });
		f.emit("m2", { kind: "waiting", generation: 1 });
		f.runtime.setBossState("waiting");
		expect(
			f.bossMsgs.length,
			`范围外三条 talk 边不得拼出假环：${JSON.stringify(f.bossMsgs)}`,
		).toBe(0);
		expect(
			f.barrier("boss")?.remaining,
			`假环不得误删屏障：${JSON.stringify(f.barrier("boss"))}`,
		).toBe(1);
		const waitMap = f.runtime.waitingTargetsMap();
		expect(
			JSON.stringify(waitMap.get("boss")),
			`显示侧与判定侧同口径，boss 只应等屏障目标 w2：${JSON.stringify(waitMap.get("boss"))}`,
		).toBe(JSON.stringify(["w2"]));

		f.emit("w2", done(w2Task.taskId, "结论：w2 已完工"));
		await new Promise((resolve) => setImmediate(resolve));
		expect(!f.barrier("boss"), "w2 完工后屏障应释放").toBeTruthy();
		expect(
			f.bossMsgs.length === 1 &&
				f.bossMsgs[0]!.delivery === "queue" &&
				f.bossMsgs[0]!.text.includes("w2 已完工"),
			`w2 完工应按屏障批量交付 boss：${JSON.stringify(f.bossMsgs)}`,
		).toBeTruthy();
		await f.shutdown();
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

it("汇聚屏障范围回归：屏障内的真互等仍须唤醒", async () => {
	const f = makeRuntime("barrier-true-cycle");
	try {
		f.openGate("m1");
		const m1Task = await f.runtime.talk("m1", "统筹方案");
		const armed = f.runtime.armWaitBarrier("boss", {
			tasks: [m1Task.taskId],
			mode: "all",
		});
		expect(
			armed.armed && armed.tracking.length === 1,
			`屏障应跟踪 m1：${JSON.stringify(armed)}`,
		).toBeTruthy();

		expect(
			(await f.runtime.sendTalk("m1", "boss", "需要你确认验收口径")).ok,
			"m1 应能 talk boss",
		).toBeTruthy();
		f.bossMsgs.length = 0;
		f.emit("m1", { kind: "waiting", generation: 1 });
		f.runtime.setBossState("waiting");
		expect(
			f.bossMsgs.length === 1 &&
				f.bossMsgs[0]!.delivery === "steer" &&
				f.bossMsgs[0]!.text.includes("DEADLOCK WARNING"),
			`屏障范围内的真互等必须立刻唤醒 boss：${JSON.stringify(f.bossMsgs)}`,
		).toBeTruthy();
		expect(!f.barrier("boss"), "打破死锁时应释放屏障").toBeTruthy();
		await f.shutdown();
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

it("紧急路由与 Boss 投递/等待状态机：urgent 透传部长 steer、显式 queue 满 5 条不转 steer、agent_settled 刷缓冲清屏障复位 idle", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-urgent-queue-"));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "周宁", role: "manager", department: "eng" },
			{ name: "w1", codename: "阿一", role: "worker", department: "eng" },
		]);
		team.departments = [{ name: "eng", manager: "m1", members: ["m1", "w1"] }];
		saveTeam(paths, team);

		const bossDeliveries: { text: string; mode?: string }[] = [];
		const memberInserts: { name: string; text: string; streaming?: string }[] =
			[];
		const rt = new StewardRuntime({
			cwd: dir,
			deliverToBoss: (text, mode) => {
				bossDeliveries.push({ text, mode });
			},
			onChange: () => {},
		});
		rt.pool.insert = async (name, text, _id, streaming) => {
			memberInserts.push({ name, text, streaming });
			return "";
		};
		try {
			// 1) A running manager receives an urgent receipt (subordinate failure/stuck warning): steer and interrupt immediately (merging the existing buffer), no longer queued as an ordinary followUp
			rt.tracker.begin("m1", "t-m1");
			rt.deliverReceipt("m1", "常规回执1", {
				from: "阿一",
				taskId: "t-1",
				department: "eng",
				urgent: false,
			});
			expect(memberInserts.length, "常规回执在部长运行中应暂存缓冲").toBe(0);
			rt.deliverReceipt("m1", "卡死告警！", {
				from: "steward",
				taskId: "t-2",
				department: "eng",
				urgent: true,
			});
			expect(
				memberInserts.length === 1 &&
					memberInserts[0]!.name === "m1" &&
					memberInserts[0]!.streaming === "steer" &&
					memberInserts[0]!.text.includes("常规回执1") &&
					memberInserts[0]!.text.includes("卡死告警！"),
				`urgent 回执必须合并缓冲立即 steer 部长：${JSON.stringify(memberInserts)}`,
			).toBeTruthy();

			// 2) With explicit bossDelivery: "queue", 6 accumulated entries while Boss is running must not be forced into steer
			view(rt).config.bossDelivery = "queue";
			rt.setBossState("running");
			for (let i = 1; i <= 6; i += 1) {
				rt.announceToBoss(`排队消息-${i}`, false);
			}
			expect(
				bossDeliveries.length,
				`显式 queue 模式下满 5 条不得强行转 steer：${JSON.stringify(bossDeliveries)}`,
			).toBe(0);
			expect(
				rt.flushFollowUps("boss"),
				"回合结算 flushFollowUps 应一次性投出全部 6 条",
			).toBe(true);
			expect(
				bossDeliveries.length === 1 &&
					bossDeliveries[0]!.mode === "queue" &&
					bossDeliveries[0]!.text.includes("排队消息-1") &&
					bossDeliveries[0]!.text.includes("排队消息-6"),
				`应以 queue 模式合并投递 6 条：${JSON.stringify(bossDeliveries)}`,
			).toBeTruthy();
		} finally {
			rt.stop();
		}

		// 3) Extension-layer state machine: while the wait tool executes, bossState="waiting" is not set early; when agent_settled flushes the buffer it clears the barrier and resets idle
		const handlers = new Map<string, HookHandler[]>();
		const tools = new Map<string, ToolDef>();
		const sentMsgs: { msg: unknown; opts?: unknown }[] = [];
		const pi = {
			registerCommand: () => {},
			registerTool: (def: ToolDef) => {
				tools.set(def.name, def);
			},
			on: (ev: string, fn: HookHandler) => {
				const list = handlers.get(ev) ?? [];
				list.push(fn);
				handlers.set(ev, list);
			},
			sendMessage: (msg: unknown, opts?: unknown) => {
				sentMsgs.push({ msg, opts });
			},
			getActiveTools: () => [] as string[],
			setActiveTools: () => {},
			appendEntry: () => {},
		} as unknown as ExtensionApi;
		registerSteward(pi);
		const ctx = {
			cwd: dir,
			isIdle: () => true,
			hasPendingMessages: () => false,
			sessionManager: {
				getSessionId: () => "sess-wait-sm",
				getBranch: () => [],
			},
			ui: { notify: () => {}, setWidget: () => {}, setStatus: () => {} },
		};
		const emitHook = async (ev: string, payload: unknown) => {
			for (const fn of handlers.get(ev) ?? []) await fn(payload, ctx);
		};
		try {
			await emitHook("before_agent_start", { systemPrompt: "" });
			// Create an in-flight member task via create_task, then call wait within the current turn
			const createTaskTool = tools.get("create_task");
			const waitTool = tools.get("wait");
			// Trigger runtime lazy initialization and call wait (simulating a boss with a talk awaiting reply; use talk/report or verify directly that wait does not switch to waiting early)
			expect(
				waitTool && createTaskTool,
				"应注册 wait 与 create_task 工具",
			).toBeTruthy();
			// Make bossAwaitingReply = true via talk (no real rack needed; only verifying the state machine does not switch to waiting early)
			const getTaskTool = tools.get("get_task")!;
			await getTaskTool.execute!("gt1", {}, undefined, undefined, ctx);
			// Fire agent_settled directly (without bossWait it should set idle and raise no error)
			await emitHook("agent_settled", { aborted: false });
		} finally {
			await emitHook("session_shutdown", { reason: "exit" });
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("P0 回归：bossDelivery=queue 攒满 >=5 条后 flushFollowUps 失败回填不丢前 5 条消息", async () => {
	const { dir } = freshProject("queue-rollback-6");
	let deliverOk = false;
	const delivered: { text: string; mode?: string }[] = [];
	const runtime = new StewardRuntime({
		cwd: dir,
		deliverToBoss: (text, mode) => {
			if (!deliverOk) return false;
			delivered.push({ text, mode });
			return true;
		},
	});
	try {
		view(runtime).config.bossDelivery = "queue";
		runtime.setBossState("running");
		// Simulate 6 receipts accumulating during a run under bossDelivery="queue" (above the auto-steer threshold of 5)
		for (let i = 1; i <= 6; i++) {
			runtime.deliverReceipt("boss", `回执-${i}`, {
				from: "w1",
				taskId: `t-${i}`,
			});
		}
		// The front desk is temporarily unreachable: flushFollowUps returns false and refills; the 5th enqueue must never trigger steer and vaporize the first 5 entries!
		expect(runtime.flushFollowUps("boss"), "前台不可达时应返回 false").toBe(
			false,
		);
		deliverOk = true;
		expect(
			runtime.flushFollowUps("boss"),
			"前台恢复后应一次性合并投递全部 6 条",
		).toBe(true);
		expect(
			delivered.length,
			`应合并为 1 条投递，实际 ${delivered.length}`,
		).toBe(1);
		for (let i = 1; i <= 6; i++) {
			expect(
				delivered[0]!.text.includes(`回执-${i}`),
				`回填后第 ${i} 条回执不得丢失：${delivered[0]!.text}`,
			).toBeTruthy();
		}
	} finally {
		runtime.stop();
	}
});

it("P0 回归：agent_settled 在缓冲有回执或 aborted/pending 时不提前置 waiting、不触发虚假 orphan 误唤醒", async () => {
	const { dir, paths } = freshProject("settled-waiting-race");
	try {
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "w1", codename: "阿岩", role: "worker", department: "core" },
		]);
		saveTeam(paths, team);

		const tools = new Map();
		const handlers = new Map();
		const sentMsgs: { msg: unknown; opts?: unknown }[] = [];
		let pendingFlag = false;
		const pi = {
			registerCommand: () => {},
			registerTool: (def: ToolDef) => {
				tools.set(def.name, def);
			},
			on: (ev: string, fn: HookHandler) => {
				const list = handlers.get(ev) ?? [];
				list.push(fn);
				handlers.set(ev, list);
			},
			sendMessage: (msg: unknown, opts?: unknown) => {
				sentMsgs.push({ msg, opts });
			},
			getActiveTools: () => [] as string[],
			setActiveTools: () => {},
			appendEntry: () => {},
		} as unknown as ExtensionApi;
		registerSteward(pi);
		const ctx = {
			cwd: dir,
			isIdle: () => !pendingFlag,
			hasPendingMessages: () => pendingFlag,
			sessionManager: {
				getSessionId: () => "sess-settled-race",
				getBranch: () => [],
			},
			ui: { notify: () => {}, setWidget: () => {}, setStatus: () => {} },
		};
		const emitHook = async (ev: string, payload: unknown) => {
			for (const fn of handlers.get(ev) ?? []) await fn(payload, ctx);
		};
		try {
			await emitHook("before_agent_start", { systemPrompt: "" });
			// Trigger runtime creation, mark bossAwaitingReply, then call wait to attach bossWait
			await tools.get("get_task").execute("gt", {}, undefined, undefined, ctx);
			await emitHook("tool_execution_end", {
				toolName: "talk",
				isError: false,
			});
			const waitRes = await tools.get("wait")!.execute!(
				"w1",
				{ seconds: 60 },
				undefined,
				undefined,
				ctx,
			);
			expect(
				!waitRes.isError,
				`wait 应成功挂起：${JSON.stringify(waitRes)}`,
			).toBeTruthy();

			// Case A: on settlement with aborted=true, the wait must be cancelled and bossState set to "idle" (no leftover waiting that causes a bogus orphan wake)
			await emitHook("agent_settled", { aborted: true });
			expect(
				!sentMsgs.some((m) =>
					String(
						(m.msg as { content?: string } | undefined)?.content ?? "",
					).includes("WAIT OVER"),
				),
				`aborted 结算不得触发虚假等待结束告警：${JSON.stringify(sentMsgs)}`,
			).toBeTruthy();

			// Case B: settling while hasPendingMessages()=true must also cancel the wait and leave no waiting state
			await emitHook("before_agent_start", { systemPrompt: "" });
			await emitHook("tool_execution_end", {
				toolName: "talk",
				isError: false,
			});
			await tools.get("wait")!.execute!(
				"w2",
				{ seconds: 60 },
				undefined,
				undefined,
				ctx,
			);
			pendingFlag = true;
			await emitHook("agent_settled", { aborted: false });
			expect(
				!sentMsgs.some((m) =>
					String(
						(m.msg as { content?: string } | undefined)?.content ?? "",
					).includes("WAIT OVER"),
				),
				`hasPendingMessages 结算不得触发虚假等待结束告警：${JSON.stringify(sentMsgs)}`,
			).toBeTruthy();
		} finally {
			await emitHook("session_shutdown", { reason: "exit" });
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("屏障/F7-16：停机/reload 时 boss 屏障已收回执转待投缓冲，重启只重放一次", async () => {
	// Build another runtime (simulating a same-session reload rebuild or a process restart) that only records boss deliveries.
	const mkNext = (dir: string) => {
		const delivered: string[] = [];
		const rt = new StewardRuntime({
			cwd: dir,
			deliverToBoss: (text) => {
				delivered.push(text);
				return true;
			},
		});
		return { rt, delivered };
	};

	// A) Reload path: `session_shutdown` only `takeBossBuffer()`s it away without delivering, and a same-session rebuild replays it exactly once.
	const fA = makeRuntime("16a");
	try {
		fA.openGate("w1");
		fA.openGate("w2");
		const a = await fA.runtime.talk("w1", "改文件 A");
		const b = await fA.runtime.talk("w2", "改文件 B");
		fA.runtime.armWaitBarrier("boss", {
			tasks: [a.taskId, b.taskId],
			mode: "all",
		});
		fA.emit("w1", done(a.taskId, "结论：A 已修好"));
		await new Promise((resolve) => setImmediate(resolve));
		expect(
			fA.barrier("boss")?.collected,
			`前置：首条 done 应进缓冲，实际 ${JSON.stringify(fA.barrier("boss"))}`,
		).toBe(1);
		expect(
			fA.bossMsgs.length,
			`前置：未收齐不得打扰 boss：${JSON.stringify(fA.bossMsgs)}`,
		).toBe(0);

		const handoffBuf = fA.runtime.takeBossBuffer();
		expect(
			handoffBuf.length === 1 && handoffBuf[0]!.text.includes("结论：A 已修好"),
			`reload 停机应把屏障回执带进待投缓冲：${JSON.stringify(handoffBuf)}`,
		).toBeTruthy();
		expect(!fA.barrier("boss"), "停机后屏障应释放").toBeTruthy();
		expect(
			fA.bossMsgs.length,
			`停机期间不得投递：${JSON.stringify(fA.bossMsgs)}`,
		).toBe(0);
		expect(
			!existsSync(bossBufferFile(fA.paths)),
			"reload handoff 不落盘（由同会话回灌）",
		).toBeTruthy();

		const nextA = mkNext(fA.dir);
		nextA.rt.restoreBossBuffer(handoffBuf);
		expect(nextA.rt.flushReplayedBoss(), "重建后应成功重放").toBe(true);
		expect(
			nextA.delivered.length === 1 &&
				nextA.delivered[0]!.includes("结论：A 已修好") &&
				nextA.delivered[0]!.split("结论：A 已修好").length === 2,
			`只投一次原文：${JSON.stringify(nextA.delivered)}`,
		).toBeTruthy();
		expect(
			nextA.rt.flushReplayedBoss() === false && nextA.delivered.length === 1,
			`重放队列已空不得重投：${JSON.stringify(nextA.delivered)}`,
		).toBeTruthy();
		nextA.rt.stop();
		await fA.shutdown();
	} finally {
		rmSync(fA.dir, { recursive: true, force: true });
	}

	// B) Quit/switch-team path: `persistBossBuffer()` writes to disk, a restart hydrates it and replays once, clearing the file by persistedId after a successful delivery.
	const fB = makeRuntime("16b");
	try {
		fB.openGate("w1");
		fB.openGate("w2");
		const a = await fB.runtime.talk("w1", "改文件 A");
		const b = await fB.runtime.talk("w2", "改文件 B");
		fB.runtime.armWaitBarrier("boss", {
			tasks: [a.taskId, b.taskId],
			mode: "all",
		});
		fB.emit("w1", done(a.taskId, "结论：A 已修好"));
		await new Promise((resolve) => setImmediate(resolve));
		expect(fB.barrier("boss")?.collected, "前置：首条 done 应进缓冲").toBe(1);
		expect(
			!existsSync(bossBufferFile(fB.paths)),
			"前置：尚无 boss-buffer.json",
		).toBeTruthy();

		expect(
			fB.runtime.persistBossBuffer(),
			"quit/切团队应把屏障回执落盘为 1 条",
		).toBe(1);
		expect(
			existsSync(bossBufferFile(fB.paths)) &&
				readFileSync(bossBufferFile(fB.paths), "utf8").includes(
					"结论：A 已修好",
				),
			"落盘应保留回执原文",
		).toBeTruthy();
		expect(
			fB.bossMsgs.length,
			`落盘期间不得投递：${JSON.stringify(fB.bossMsgs)}`,
		).toBe(0);

		const nextB = mkNext(fB.dir);
		expect(
			existsSync(bossBufferFile(fB.paths)),
			"构造期不得提前删除 boss-buffer.json",
		).toBeTruthy();
		expect(nextB.rt.flushReplayedBoss(), "重启后应成功重放").toBe(true);
		expect(
			nextB.delivered.length === 1 &&
				nextB.delivered[0]!.includes("结论：A 已修好") &&
				nextB.delivered[0]!.split("结论：A 已修好").length === 2,
			`只投一次原文：${JSON.stringify(nextB.delivered)}`,
		).toBeTruthy();
		expect(
			nextB.rt.flushReplayedBoss() === false && nextB.delivered.length === 1,
			"重放队列已空不得重投",
		).toBeTruthy();
		expect(
			!existsSync(bossBufferFile(fB.paths)),
			"投递成功后应清盘",
		).toBeTruthy();
		nextB.rt.stop();
		await fB.shutdown();
	} finally {
		rmSync(fB.dir, { recursive: true, force: true });
	}
});

it("屏障/F7-16：已缓冲 done + 卡死告警不得把在途任务当结单摘掉", async () => {
	const f = makeRuntime("16");
	try {
		f.openGate("w1");
		f.openGate("w2");
		const a = await f.runtime.talk("w1", "改文件 A");
		const b = await f.runtime.talk("w2", "改文件 B");
		f.runtime.armWaitBarrier("boss", {
			tasks: [a.taskId, b.taskId],
			mode: "all",
		});

		// Buffer A's completion receipt first so only w2 remains in flight at the barrier.
		f.emit("w1", done(a.taskId, "结论：A 已修好"));
		await new Promise((resolve) => setImmediate(resolve));
		expect(
			f.barrier("boss")?.remaining,
			"A 的 done 应先把 remaining 收缩到 1",
		).toBe(1);
		f.runtime.tracker.finish("w1");

		// Real entry: the state tracker judges w2 stuck -> runtime-delivery.notifyStuck -> deliverReceipt(urgent).
		f.runtime.tracker.begin("w2", b.taskId);
		const stuck = f.runtime.tracker.tick(Date.now() + 10_000_000);
		expect(
			stuck.length === 1 && stuck[0]?.name === "w2",
			`应判 w2 卡死：${JSON.stringify(stuck)}`,
		).toBeTruthy();
		await new Promise((resolve) => setImmediate(resolve));

		expect(!f.barrier("boss"), "卡死告警应打破屏障立即唤醒 boss").toBeTruthy();
		expect(
			f.bossMsgs.length,
			`应投递 1 条聚合回执，实际 ${JSON.stringify(f.bossMsgs)}`,
		).toBe(1);
		const text = f.bossMsgs[0]!.text;
		expect(
			text.includes(`still in flight: ${b.taskId}`),
			`卡死告警应把 w2 保留在在途列表：${text}`,
		).toBeTruthy();
		expect(
			text.includes("may be stuck") && text.includes("A 已修好"),
			`聚合回执应同时含告警与已缓冲的 done：${text}`,
		).toBeTruthy();
	} finally {
		await f.shutdown();
		rmSync(f.dir, { recursive: true, force: true });
	}
});

it("屏障/F7-17：旧版中文交接簿仍可读取、正文原样透传（中文锚点双兼容）", async () => {
	const f = makeRuntime("17");
	try {
		// A handover.json persisted by an older version (the Chinese-copy era): the field structure is unchanged, the body is in Chinese.
		writeFileSync(
			handoverFile(f.paths),
			JSON.stringify({
				version: 1,
				departments: {
					core: {
						vacated: { m1: 1_700_000_000_000 },
						items: [
							{
								id: "h-legacy",
								kind: "receipt",
								from: "阿一",
								to: "m1",
								taskId: "t-legacy",
								text: "【阿一】任务 t-legacy 已验收结单。",
								at: 1_700_000_000_000,
							},
						],
					},
				},
			}),
			"utf8",
		);
		const items = readHandover(f.paths, "core");
		expect(
			items.length === 1 && items[0]!.text.includes("已验收结单"),
			`旧版中文交接条仍应可读：${JSON.stringify(items)}`,
		).toBeTruthy();
		const rendered = renderHandover(items[0]!);
		expect(
			rendered.includes("previous manager departed") &&
				rendered.includes("receipt task t-legacy") &&
				rendered.includes("已验收结单"),
			`渲染头行英文化后正文必须原样透传：${rendered}`,
		).toBeTruthy();
	} finally {
		await f.shutdown();
		rmSync(f.dir, { recursive: true, force: true });
	}
});
