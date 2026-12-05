/**
 * F7 等待屏障收口：完工回执进屏障缓冲 + 显式结单收缩 remaining。
 *
 * 夹具一律走真实入口：`StewardRuntime` + `pool.eventHandlers`（= `deliverReport`）与 `finishTask`，
 * 只有宿主侧投递（deliverToBoss / pool.insert / pool.abort）和成员回合被换成记录器。
 * 断言读取的 `runtime.waitBarriers` 是 `WaitBarrierManager` 实例本身（纯内存只读，可靠且无需改生产 API）。
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	assert,
	check,
	hireMembers,
	load,
	loadTeam,
	runtimeModule,
	saveTeam,
	stewardPaths,
} from "./lib/context.mjs";

const { StewardRuntime } = runtimeModule;
const { readHandover } = await load("workflow/handover.js");
const { readTasks } = await load("workflow/task-journal.js");
const { readTaskLedger, writeTaskLedger } = await load("workflow/task-store.js");

const MEMBERS = [
	{ name: "w1", codename: "阿一", role: "worker", department: "core" },
	{ name: "w2", codename: "阿二", role: "worker", department: "core" },
	{ name: "m1", codename: "阿管", role: "manager", department: "core" },
];

/** 真实运行时夹具：回合挂在闸门上，投递与唤醒全部换成记录器。 */
const makeRuntime = (tag, members = MEMBERS) => {
	const dir = mkdtempSync(join(tmpdir(), `steward-f7-${tag}-`));
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, members);
	saveTeam(paths, team);
	const bossMsgs = [];
	const inserts = [];
	const gates = new Map();
	const runtime = new StewardRuntime({
		cwd: dir,
		deliverToBoss: (text, delivery) => bossMsgs.push({ text, delivery }),
	});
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
	const emit = runtime.pool.eventHandlers[0];
	const openGate = (member) => gates.set(member, Promise.withResolvers());
	// 屏障体温计：只读，不碰生产 API。
	const barrier = (owner) => {
		const entry = runtime.waitBarriers.get(owner);
		return entry && { remaining: entry.remaining.size, targets: [...entry.targets], collected: entry.collected.length, text: entry.collected.map((item) => item.text).join("\n") };
	};
	const shutdown = async () => {
		for (const gate of gates.values()) gate.resolve();
		gates.clear();
		await runtime.settlePending(2000);
		runtime.stop();
	};
	return { dir, paths, runtime, bossMsgs, inserts, emit, openGate, barrier, shutdown };
};

const done = (taskId, text) => ({ kind: "report", generation: 1, taskId, reportKind: "done", escalate: false, text });

await check("屏障/F7-1：attributed done 进缓冲，全部到齐才合并唤醒 boss 一次", async () => {
	const f = makeRuntime("1");
	try {
		f.openGate("w1");
		f.openGate("w2");
		const a = await f.runtime.talk("w1", "改文件 A");
		const b = await f.runtime.talk("w2", "改文件 B");
		const armed = f.runtime.armWaitBarrier("boss", { tasks: [a.taskId, b.taskId], mode: "all" });
		assert(armed.armed && armed.tracking.length === 2, `应登记两项任务的屏障：${JSON.stringify(armed)}`);

		f.emit("w1", done(a.taskId, "结论：A 已修好"));
		await new Promise((resolve) => setImmediate(resolve));
		const first = f.barrier("boss");
		assert(first?.remaining === 1, `首条 done 应把 remaining 收缩到 1，实际 ${first?.remaining}`);
		assert(first?.collected === 1, `首条 done 应进缓冲，实际 collected=${first?.collected}`);
		assert(f.bossMsgs.length === 0, `屏障未收齐时不得打扰 boss，实际 ${JSON.stringify(f.bossMsgs)}`);

		f.emit("w2", done(b.taskId, "结论：B 已修好"));
		await new Promise((resolve) => setImmediate(resolve));
		assert(!f.barrier("boss"), "收齐后屏障应释放");
		assert(f.bossMsgs.length === 1 && f.bossMsgs[0].delivery === "queue", `收齐应合并为 1 条 queue，实际 ${JSON.stringify(f.bossMsgs)}`);
		assert(
			f.bossMsgs[0].text.includes("等待的 2 项任务已全部完成") && f.bossMsgs[0].text.includes("A 已修好") && f.bossMsgs[0].text.includes("B 已修好"),
			`合并回执应含两段正文：${f.bossMsgs[0].text}`,
		);
		await f.shutdown();
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

await check("屏障/F7-2：progress 原路投递，不收缩 remaining、不进缓冲", async () => {
	const f = makeRuntime("2");
	try {
		f.openGate("w1");
		f.openGate("w2");
		const a = await f.runtime.talk("w1", "改文件 A");
		const b = await f.runtime.talk("w2", "改文件 B");
		f.runtime.armWaitBarrier("boss", { tasks: [a.taskId, b.taskId], mode: "all" });

		f.emit("w1", { kind: "report", generation: 1, taskId: a.taskId, reportKind: "progress", text: "已定位根因" });
		await new Promise((resolve) => setImmediate(resolve));
		const entry = f.barrier("boss");
		assert(entry?.remaining === 2, `progress 不得收缩 remaining，实际 ${entry?.remaining}`);
		assert(entry?.collected === 0, `progress 不得进缓冲，实际 ${entry?.collected}`);
		assert(f.bossMsgs.length === 1 && f.bossMsgs[0].text.includes("已定位根因"), `progress 应照常投给 boss：${JSON.stringify(f.bossMsgs)}`);

		// 越级 progress 仍是阶段进展：不打断 wait-all、不收缩、不进缓冲（只允许「立即到达」不适用于 progress）。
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
		assert(entryEsc?.remaining === 2, `越级 progress 不得收缩 remaining，实际 ${entryEsc?.remaining}`);
		assert(entryEsc?.collected === 0, `越级 progress 不得进缓冲，实际 ${entryEsc?.collected}`);
		assert(f.bossMsgs.length === 2, `越级 progress 仍应投递（普通投递即可），实际 ${JSON.stringify(f.bossMsgs.map((m) => m.text))}`);
		await f.shutdown();
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

await check("屏障/F7-3：显式 finishTask(done) 收缩 remaining 并聚合剩余回执", async () => {
	const f = makeRuntime("3");
	try {
		f.openGate("w1");
		f.openGate("w2");
		const a = await f.runtime.talk("w1", "改文件 A");
		const b = await f.runtime.talk("w2", "改文件 B");
		f.runtime.armWaitBarrier("boss", { tasks: [a.taskId, b.taskId], mode: "all" });

		const first = await f.runtime.finishTask("boss", a.taskId, { outcome: "done", summary: "A 验收通过" });
		assert(first.ok, `首次结单应成功：${first.message}`);
		const entry = f.barrier("boss");
		assert(entry?.remaining === 1, `显式结单应把 remaining 2 → 1，实际 ${entry?.remaining}`);
		assert(entry?.text.includes(`任务 ${a.taskId} 已验收结单`), `缓冲应记「已验收结单」：${entry?.text}`);
		assert(f.bossMsgs.length === 0, `未收齐时不得打扰 boss，实际 ${JSON.stringify(f.bossMsgs)}`);

		const second = await f.runtime.finishTask("boss", b.taskId, { outcome: "done", summary: "B 验收通过" });
		assert(second.ok, `第二次结单应成功：${second.message}`);
		assert(!f.barrier("boss"), "收齐后屏障应释放");
		assert(f.bossMsgs.length === 1 && f.bossMsgs[0].delivery === "queue", `收齐应合并投递 1 条 queue：${JSON.stringify(f.bossMsgs)}`);
		assert(
			f.bossMsgs[0].text.includes("等待的 2 项任务已全部完成") && f.bossMsgs[0].text.includes(a.taskId) && f.bossMsgs[0].text.includes(b.taskId),
			`合并回执应含两项工单：${f.bossMsgs[0].text}`,
		);
		await f.shutdown();
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

await check("屏障/F7-4：finishTask(cancelled) 同路结算，文案「已停止/取消」且 reason 走 interrupted", async () => {
	const f = makeRuntime("4");
	try {
		f.openGate("w1");
		const a = await f.runtime.talk("w1", "改文件 A");
		f.runtime.armWaitBarrier("boss", { tasks: [a.taskId], mode: "all" });

		const cancelled = await f.runtime.finishTask("boss", a.taskId, { outcome: "cancelled" });
		assert(cancelled.ok, `取消应成功：${cancelled.message}`);
		assert(!f.barrier("boss"), "唯一目标取消后屏障应释放");
		assert(f.bossMsgs.length === 1, `取消应投递 1 条回执，实际 ${JSON.stringify(f.bossMsgs)}`);
		assert(
			f.bossMsgs[0].text.includes(`${a.taskId} 已停止/取消`) && f.bossMsgs[0].text.includes("等待提前结束"),
			`取消文案与 interrupted 头部应正确：${f.bossMsgs[0].text}`,
		);
		await f.shutdown();
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

await check("屏障/F7-5：非本批工单的 done 不收缩不破屏障，仍按原语义直投 boss，随后到齐仍能聚合", async () => {
	const f = makeRuntime("5");
	try {
		f.openGate("w1");
		f.openGate("w2");
		f.openGate("m1");
		const a = await f.runtime.talk("w1", "改文件 A");
		const b = await f.runtime.talk("w2", "改文件 B");
		const outsider = await f.runtime.talk("m1", "无关的搭载工单");
		f.runtime.armWaitBarrier("boss", { tasks: [a.taskId, b.taskId], mode: "all" });

		f.emit("m1", done(outsider.taskId, "结论：搭载工单已完工"));
		await new Promise((resolve) => setImmediate(resolve));
		const entry = f.barrier("boss");
		assert(entry?.remaining === 2, `外来 id 不得收缩 remaining，实际 ${entry?.remaining}`);
		assert(entry?.collected === 0, `外来 id 不得进缓冲，实际 ${entry?.collected}`);
		assert(entry?.targets.length === 2, "外来 id 不得拆掉屏障");
		assert(f.bossMsgs.length === 1 && f.bossMsgs[0].delivery === "steer", `外来 done 仍应按原语义直投 boss：${JSON.stringify(f.bossMsgs)}`);

		f.emit("w1", done(a.taskId, "结论：A 已修好"));
		f.emit("w2", done(b.taskId, "结论：B 已修好"));
		await new Promise((resolve) => setImmediate(resolve));
		assert(!f.barrier("boss"), "本批到齐后屏障应释放");
		assert(f.bossMsgs.length === 2 && f.bossMsgs[1].delivery === "queue", `聚合仍应发生：${JSON.stringify(f.bossMsgs)}`);
		assert(
			f.bossMsgs[1].text.includes("等待的 2 项任务已全部完成（合并 2 条回执）"),
			`聚合头应只按本批计数：${f.bossMsgs[1].text}`,
		);
		await f.shutdown();
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

await check("屏障/F7-6：紧急回执立即打破屏障并带出在途工单，外来编号的失败同样断屏", async () => {
	const f = makeRuntime("6");
	try {
		f.openGate("w1");
		f.openGate("w2");
		f.openGate("m1");
		const a = await f.runtime.talk("w1", "改文件 A");
		const b = await f.runtime.talk("w2", "改文件 B");
		const outsider = await f.runtime.talk("m1", "无关的搭载工单");
		f.runtime.armWaitBarrier("boss", { tasks: [a.taskId, b.taskId], mode: "all" });

		// 先让本批一条完工进缓冲，紧急回执才有合并正文可看。
		f.emit("w1", done(a.taskId, "结论：A 已修好"));
		await new Promise((resolve) => setImmediate(resolve));
		assert(f.barrier("boss")?.collected === 1, "紧急前应已缓冲 1 条");

		f.emit("w2", { kind: "report", generation: 1, taskId: b.taskId, reportKind: "reply", escalate: false, text: "遇到硬阻塞" });
		await new Promise((resolve) => setImmediate(resolve));
		assert(!f.barrier("boss"), "紧急回执应立即打破屏障");
		assert(f.bossMsgs.length === 1 && f.bossMsgs[0].delivery === "steer", `紧急应走 steer：${JSON.stringify(f.bossMsgs)}`);
		assert(f.bossMsgs[0].text.includes("提前唤醒") && f.bossMsgs[0].text.includes(b.taskId), `提前唤醒应列出仍在途工单：${f.bossMsgs[0].text}`);

		// 外来编号的失败同样是真紧急：必须断屏，不能被降级成直投后留门闩。
		f.bossMsgs.length = 0;
		f.runtime.armWaitBarrier("boss", { tasks: [a.taskId, b.taskId], mode: "all" });
		f.emit("m1", { kind: "report", generation: 1, taskId: outsider.taskId, reportKind: "failed", escalate: false, text: "搭载工单失败" });
		await new Promise((resolve) => setImmediate(resolve));
		assert(!f.barrier("boss"), "外来编号的失败也必须打断屏障");
		assert(f.bossMsgs.length === 1 && f.bossMsgs[0].delivery === "steer", `外来失败应 steer：${JSON.stringify(f.bossMsgs)}`);
		assert(f.bossMsgs[0].text.includes("搭载工单失败"), `外来失败正文应送达：${f.bossMsgs[0].text}`);
		await f.shutdown();
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

await check("屏障/F7-7：暂停中的部长收不到 insert 唤醒，结算聚合回执转部门交接簿", async () => {
	const f = makeRuntime("7");
	try {
		f.openGate("w1");
		f.openGate("w2");
		const a = await f.runtime.talk("w1", "实现 A", false, "m1");
		const b = await f.runtime.talk("w2", "实现 B", false, "m1");
		f.runtime.armWaitBarrier("m1", { tasks: [a.taskId, b.taskId], mode: "all" });

		// 盘上给 m1 追加一条「暂停中的当前任务」：`hasPausedTask` 判真（不触发 pause/resume 机制本身）。
		// 必须「读现有账本 → 追加 → 写回」：整本覆盖会把上面 `talk` 刚建的 a/b 两行抹掉，那样结单
		// 的 `tasks.delete` 必然不命中，用例就变成靠「删不到也当成功」的兜底路径才绿（掩盖真语义）。
		{
			const pausedRow = { taskId: "t-paused-m1", target: "m1", text: "旧任务", generation: 1, sessionId: "sess-other", createdAt: Date.now() };
			const ledger = readTaskLedger(f.paths);
			ledger.set(pausedRow.taskId, {
				...pausedRow,
				assigner: "boss",
				assignerLabel: "boss",
				state: "active",
				reportPath: "",
				run: { sessionId: pausedRow.sessionId, sender: "user", generation: pausedRow.generation, acceptedAt: pausedRow.createdAt },
			});
			writeTaskLedger(f.paths, ledger);
		}
		assert(readTasks(f.paths).some((task) => task.taskId === "t-paused-m1"), "夹具暂停任务应可读");
		// 看原始账本行（`readTasks` 会按报告新旧过滤，判不了「行是否还在」）。
		assert(readTaskLedger(f.paths).has(a.taskId) && readTaskLedger(f.paths).has(b.taskId),
			"夹具不得抹掉真实工单：a/b 两行必须留在账本里");
		assert(f.runtime.hasPausedTask("m1"), "夹具应让 m1 处于「有暂停任务」状态");

		await f.runtime.finishTask("m1", a.taskId, { outcome: "done", summary: "A 验收通过" });
		await f.runtime.finishTask("m1", b.taskId, { outcome: "done", summary: "B 验收通过" });
		assert(!f.barrier("m1"), "两项结单后部长屏障应释放");
		assert(f.inserts.filter((item) => item.name === "m1").length === 0, `暂停部长不得被 insert 唤醒：${JSON.stringify(f.inserts)}`);
		const handover = readHandover(f.paths, "core");
		assert(
			handover.some((item) => item.to === "m1" && item.text.includes("全部完成") && item.text.includes(a.taskId)),
			`结算回执应转部门交接簿：${JSON.stringify(handover)}`,
		);
		await f.shutdown();
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

await check("屏障/F7-8：同一 taskId 连续 settle 两次只记一条，collected 不溢出 targets", async () => {
	const f = makeRuntime("8");
	try {
		f.openGate("w1");
		f.openGate("w2");
		const a = await f.runtime.talk("w1", "改文件 A");
		const b = await f.runtime.talk("w2", "改文件 B");
		f.runtime.armWaitBarrier("boss", { tasks: [a.taskId, b.taskId], mode: "all" });

		// 直接对屏障管理器连结算两次同一 id（重复结单的等价路径）。
		const first = f.runtime.waitBarriers.settle(new Set([a.taskId]), "done");
		assert(first.length === 0, `未收齐时不得释放，实际 ${JSON.stringify(first)}`);
		const again = f.runtime.waitBarriers.settle(new Set([a.taskId]), "done");
		assert(again.length === 0, `重复 settle 不得释放，实际 ${JSON.stringify(again)}`);
		const entry = f.barrier("boss");
		assert(entry?.remaining === 1, `重复 settle 不得再收缩，实际 ${entry?.remaining}`);
		assert(entry?.collected === 1, `重复 settle 不得多记缓冲，实际 ${entry?.collected}`);
		assert(entry?.targets.length === 2, "targets 仍为登记时的 2 项");

		// 补齐第二条后才释放，合并条数不得超过 targets 长度。
		// boss 屏障的释放等价于 deliverBossDirect(false)（releaseBarrierEntry 的 boss 分支）。
		for (const item of f.runtime.waitBarriers.settle(new Set([b.taskId]), "done")) {
			assert(item.owner === "boss", `只应有 boss 屏障，实际 ${item.owner}`);
			f.bossMsgs.push({ text: item.text, delivery: "queue" });
		}
		assert(!f.barrier("boss"), "收齐后屏障应释放");
		assert(f.bossMsgs.length === 1, `应合并 1 条，实际 ${JSON.stringify(f.bossMsgs)}`);
		assert(
			!f.bossMsgs[0].text.includes("合并 3 条回执") && f.bossMsgs[0].text.includes("合并 2 条回执"),
			`合并条数不得超过 targets：${f.bossMsgs[0].text}`,
		);
		await f.shutdown();
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

await check("屏障/F7-9：单条 attributed done 收齐后原样交付正文，不套批量回执头", async () => {
	const f = makeRuntime("9");
	try {
		f.openGate("w1");
		const a = await f.runtime.talk("w1", "改文件 A");
		f.runtime.armWaitBarrier("boss", { tasks: [a.taskId], mode: "all" });
		assert(f.barrier("boss")?.remaining === 1, "单目标屏障应登记");

		f.emit("w1", done(a.taskId, "结论：A 已修好"));
		await new Promise((resolve) => setImmediate(resolve));
		assert(!f.barrier("boss"), "唯一目标完工后屏障应释放");
		assert(f.bossMsgs.length === 1, `应投递 1 条，实际 ${JSON.stringify(f.bossMsgs)}`);
		const text = f.bossMsgs[0].text;
		assert(!text.includes("批量回执") && !text.includes("已全部完成"), `单条完工不得套批量头：${text}`);
		assert(text.includes("A 已修好"), `正文应原样送达：${text}`);
		await f.shutdown();
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

await check("屏障/F7-10：无屏障时完工回执仍按原语义 steer 直投，不被降级成 queue", async () => {
	const f = makeRuntime("10");
	try {
		f.openGate("w1");
		const a = await f.runtime.talk("w1", "改文件 A");
		assert(!f.runtime.waitBarriers.has("boss"), "本用例不登记屏障");

		f.emit("w1", done(a.taskId, "结论：A 已修好"));
		await new Promise((resolve) => setImmediate(resolve));
		assert(f.bossMsgs.length === 1, `应投递 1 条，实际 ${JSON.stringify(f.bossMsgs)}`);
		assert(f.bossMsgs[0].delivery === "steer", `无屏障的 done 仍应 steer，实际 ${f.bossMsgs[0].delivery}`);
		assert(!f.bossMsgs[0].text.includes("批量回执"), `无屏障不应出现批量头：${f.bossMsgs[0].text}`);
		await f.shutdown();
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

await check("屏障/F7-11：老调用点 deliverReceipt（不传 settlesTask）仍按默认结单收口屏障", async () => {
	const f = makeRuntime("11");
	try {
		f.openGate("w1");
		f.openGate("w2");
		const a = await f.runtime.talk("w1", "改文件 A");
		const b = await f.runtime.talk("w2", "改文件 B");
		f.runtime.armWaitBarrier("boss", { tasks: [a.taskId, b.taskId], mode: "all" });

		// 成员回执的老路：`settleTaskOutcome` → `deliverReceipt`，不带 settlesTask（默认 true）。
		f.runtime.deliverReceipt("boss", `[reply from 阿一] (task ${a.taskId})\nA 完工`, {
			from: "阿一",
			taskId: a.taskId,
			urgent: false,
		});
		const entry = f.barrier("boss");
		assert(entry?.remaining === 1, `老路回执应收缩 remaining 2 → 1，实际 ${entry?.remaining}`);
		assert(entry?.collected === 1, `老路回执应进缓冲，实际 ${entry?.collected}`);
		assert(f.bossMsgs.length === 0, `未收齐不得投递，实际 ${JSON.stringify(f.bossMsgs)}`);

		f.runtime.deliverReceipt("boss", `[reply from 阿二] (task ${b.taskId})\nB 完工`, {
			from: "阿二",
			taskId: b.taskId,
			urgent: false,
		});
		assert(!f.barrier("boss"), "收齐后屏障应释放");
		assert(f.bossMsgs.length === 1 && f.bossMsgs[0].delivery === "queue", `收齐应合并 1 条 queue：${JSON.stringify(f.bossMsgs)}`);
		await f.shutdown();
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

await check("屏障/F7-12：已结算工单的迟到 done 不再进缓冲、不收缩 remaining", async () => {
	const f = makeRuntime("12");
	try {
		f.openGate("w1");
		f.openGate("w2");
		const a = await f.runtime.talk("w1", "改文件 A");
		const b = await f.runtime.talk("w2", "改文件 B");
		f.runtime.armWaitBarrier("boss", { tasks: [a.taskId, b.taskId], mode: "all" });
		// 屏障先按工单号把 a 收口（账本仍在，所以成员侧 done 仍会被判为「确属该工单」）。
		f.runtime.waitBarriers.settle(new Set([a.taskId]), "done");
		const afterSettle = f.barrier("boss");
		assert(afterSettle?.remaining === 1 && afterSettle.collected === 1, `结算后 remaining 1 / collected 1，实际 ${JSON.stringify(afterSettle)}`);

		// 迟到 done：targets 里还有 a，但 remaining 已不含 —— 必须 pass 直投，不得再进缓冲。
		f.emit("w1", done(a.taskId, "结论：A 又报了一次"));
		await new Promise((resolve) => setImmediate(resolve));
		const entry = f.barrier("boss");
		assert(entry?.remaining === 1, `迟到 done 不得再收缩，实际 ${entry?.remaining}`);
		assert(entry?.collected === 1, `迟到 done 不得再进缓冲，实际 ${entry?.collected}`);
		assert(f.bossMsgs.length === 1 && f.bossMsgs[0].delivery === "steer", `迟到 done 按原语义直投：${JSON.stringify(f.bossMsgs)}`);
		assert(!f.bossMsgs[0].text.includes("全部完成"), `不得因迟到回执提前聚合：${f.bossMsgs[0].text}`);
		await f.shutdown();
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

await check("屏障/F7-13：越级告警的 done 仍立即打断屏障并 steer，不被 isDone 降级成 queue", async () => {
	const f = makeRuntime("13", [
		{ name: "rv", codename: "审川", role: "reviewer", department: "core" },
		{ name: "w2", codename: "阿二", role: "worker", department: "core" },
	]);
	try {
		f.openGate("rv");
		f.openGate("w2");
		const a = await f.runtime.talk("rv", "审查 A");
		const b = await f.runtime.talk("w2", "改文件 B");
		f.runtime.armWaitBarrier("boss", { tasks: [a.taskId, b.taskId], mode: "all" });

		f.emit("rv", { kind: "report", generation: 1, taskId: a.taskId, reportKind: "done", escalate: true, reason: "数据损坏风险", severity: "critical", text: "越级：必须立刻处理" });
		await new Promise((resolve) => setImmediate(resolve));
		assert(!f.barrier("boss"), "越级 done 必须立即打破屏障");
		assert(f.bossMsgs.length === 1 && f.bossMsgs[0].delivery === "steer", `越级应 steer 立即到达：${JSON.stringify(f.bossMsgs)}`);
		assert(f.bossMsgs[0].text.includes("越级") && f.bossMsgs[0].text.includes("必须立刻处理"), `越级正文应送达：${f.bossMsgs[0].text}`);

		// 子断言：越级告警即使「无归属」（taskMatchesSender === false）也必须立刻 steer，
		// 不能被 `urgent = !isProgress` 在 done 上算成 false 而降级成 queue。
		f.bossMsgs.length = 0;
		f.runtime.armWaitBarrier("boss", { tasks: [a.taskId, b.taskId], mode: "all" });
		f.emit("rv", { kind: "report", generation: 1, taskId: "t-unowned-escalation", reportKind: "done", escalate: true, reason: "安全风险", severity: "critical", text: "越级：无归属也要立刻处理" });
		await new Promise((resolve) => setImmediate(resolve));
		assert(!f.barrier("boss"), "无归属越级 done 也必须打破屏障");
		assert(f.bossMsgs.length === 1 && f.bossMsgs[0].delivery === "steer", `无归属越级应仍 steer：${JSON.stringify(f.bossMsgs)}`);
		assert(f.bossMsgs[0].text.includes("无归属也要立刻处理"), `无归属越级正文应送达：${f.bossMsgs[0].text}`);
		await f.shutdown();
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

await check("屏障/F7-14：已终止任务的失败回执不错列在途，仍活跃的阻塞仍留在 remaining", async () => {
	const f = makeRuntime("14");
	try {
		f.openGate("w1");
		f.openGate("w2");
		const a = await f.runtime.talk("w1", "改文件 A");
		const b = await f.runtime.talk("w2", "改文件 B");
		f.runtime.armWaitBarrier("boss", { tasks: [a.taskId, b.taskId], mode: "all" });

		// 先缓冲一条常规完工，紧急刷出才有聚合头。
		f.emit("w1", done(a.taskId, "结论：A 已修好"));
		await new Promise((resolve) => setImmediate(resolve));
		assert(f.barrier("boss")?.collected === 1, "紧急前应已缓冲 1 条");

		// 自动失败结算（runtime-tasks.ts:1562 → deliverReceipt, urgent:true, taskId 已终止 → 默认结单）。
		f.runtime.deliverReceipt("boss", `[reply from 阿二] (task ${b.taskId})\n失败：命令失败`, {
			from: "阿二",
			taskId: b.taskId,
			urgent: true,
		});
		assert(!f.barrier("boss"), "失败回执应打破屏障");
		const failed = f.bossMsgs[0].text;
		assert(!failed.includes("仍在途"), `已终止任务不得错列在途：${failed}`);

		// 对照：仍活跃的阻塞（settlesTask=false）必须留在 remaining 并被列为在途。
		f.bossMsgs.length = 0;
		f.runtime.armWaitBarrier("boss", { tasks: [a.taskId, b.taskId], mode: "all" });
		f.emit("w1", done(a.taskId, "结论：A 已修好"));
		await new Promise((resolve) => setImmediate(resolve));
		f.emit("w2", { kind: "report", generation: 1, taskId: b.taskId, reportKind: "reply", escalate: false, text: "遇到硬阻塞" });
		await new Promise((resolve) => setImmediate(resolve));
		assert(!f.barrier("boss"), "阻塞回执应打破屏障");
		const blocked = f.bossMsgs[0].text;
		assert(blocked.includes("仍在途") && blocked.includes(b.taskId), `阻塞任务应仍列为在途：${blocked}`);
		await f.shutdown();
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

await check("屏障/F7-15：他成员冒认本批 taskId 报 done 不得收缩屏障，仍按原语义直投", async () => {
	const f = makeRuntime("15");
	try {
		f.openGate("w1");
		f.openGate("w2");
		f.openGate("m1");
		const a = await f.runtime.talk("w1", "改文件 A");
		const b = await f.runtime.talk("w2", "改文件 B");
		f.runtime.armWaitBarrier("boss", { tasks: [a.taskId, b.taskId], mode: "all" });
		assert(f.barrier("boss")?.remaining === 2, "登记后应剩 2");

		// m1 是 manager 但不是 a 的承做者；同代次，避免被代次过滤提前吃掉。
		f.emit("m1", done(a.taskId, "我替 w1 交卷了"));
		await new Promise((r) => setImmediate(r));
		const entry = f.barrier("boss");
		assert(entry?.remaining === 2, `他成员冒认不得收缩 remaining，实际 ${entry?.remaining}`);
		assert(entry?.targets.length === 2, "不得拆掉屏障");
		assert(entry?.collected === 0, `冒认件不得进缓冲，实际 ${entry?.collected}`);
		assert(f.bossMsgs.length === 1 && f.bossMsgs[0].delivery === "steer", `冒认件按原语义直投 boss：${JSON.stringify(f.bossMsgs)}`);

		f.bossMsgs.length = 0;
		f.emit("w1", done(a.taskId, "结论：A 已修好"));
		f.emit("w2", done(b.taskId, "结论：B 已修好"));
		await new Promise((r) => setImmediate(r));
		assert(!f.barrier("boss"), "本批到齐后屏障应释放");
		assert(
			f.bossMsgs.length === 1 && f.bossMsgs[0].delivery === "queue",
			`聚合仍应发生：${JSON.stringify(f.bossMsgs)}`,
		);
		assert(
			f.bossMsgs[0].text.includes("等待的 2 项任务已全部完成（合并 2 条回执）"),
			`聚合头应只按本批计数：${f.bossMsgs[0].text}`,
		);
		await f.shutdown();
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});
