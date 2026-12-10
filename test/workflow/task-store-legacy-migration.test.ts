/**
 * 域 B（`task-ledger-persist`）：v2 头 legacyMigrated 迁移权威。
 *
 * 拆分自原 `scripts/unit/task-ledger-persist.mjs`，用例标题逐字保留；共享夹具见 `_ledger-fixture.ts`，
 * 跨进程探针见 `_ledger-probes/*.probe.ts`。
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { expect, it } from "vitest";
import { readDiskTaskLedger } from "../../src/rack/member-tasks.ts";
import { appendTaskHistory } from "../../src/workflow/task-history.ts";
import * as journal from "../../src/workflow/task-journal.ts";
import {
	readTaskLedger,
	readTaskLedgerState,
	TaskStore,
	writeTaskLedger,
} from "../../src/workflow/task-store.ts";
import { freshProject } from "../helpers/fixture.ts";
import {
	diskTasks,
	expectDefined,
	ledgerHeader,
	ledgerRecord,
	prunedHistoryRows,
	sha256,
	snapshotLegacyPackage,
	snapshotV2Ledger,
} from "./_ledger-fixture.ts";

it("task-ledger-persist/M1-复活边界：A 迁入 v2 后被结单移除，重启再读不得从保留旧包复活 A，旧包字节保留", async () => {
	const fixture = freshProject("legacy-no-resurrect");
	const paths = fixture.paths;
	// 旧包：有效单 t-a + 非法行（缺 taskId）——非法行让旧包被保留，A 的残留行才有复活机会。
	writeFileSync(
		paths.assignedTasks,
		JSON.stringify({
			version: 1,
			tasks: [ledgerRecord(paths, "t-a"), { target: "w1", text: "非法行" }],
		}),
	);
	writeFileSync(paths.tasks, JSON.stringify({ version: 2, tasks: [] }));
	const before = sha256(paths.assignedTasks);
	const faults: string[] = [];
	const first = readTaskLedger(paths, { onLegacyFault: (m) => faults.push(m) });
	expect(first.has("t-a"), "前置：A 必须能从旧包迁入").toBeTruthy();
	writeTaskLedger(paths, first, { onLegacyFault: (m) => faults.push(m) });
	expect(
		existsSync(paths.assignedTasks),
		"含非法行的旧包必须保留",
	).toBeTruthy();
	expect(sha256(paths.assignedTasks), "保留的旧包字节不得被改写").toBe(before);
	expect(
		ledgerHeader(paths).legacyMigrated?.includes("t-a"),
		"迁移事实必须落盘进 v2 头",
	).toBeTruthy();
	// A 被 finish_task 结单：从 v2 移除（重启模拟）
	const finished = new Map(first);
	finished.delete("t-a");
	writeTaskLedger(paths, finished, { onLegacyFault: (m) => faults.push(m) });
	expect(
		!ledgerHeader(paths).tasks.some((rec) => rec.taskId === "t-a"),
		"前置：结单后 v2 里不该再有 A",
	).toBeTruthy();
	const restart = readTaskLedger(paths, {
		onLegacyFault: (m) => faults.push(m),
	});
	expect(
		!restart.has("t-a"),
		`已结单的 A 不得被保留旧包复活：${JSON.stringify([...restart.keys()])}`,
	).toBeTruthy();
	expect(sha256(paths.assignedTasks), "重启读不得改写保留的旧包").toBe(before);
});
it("task-ledger-persist/M2-修好旧包后再读：去掉非法行后旧包可正常解析，已结单的 A 仍不复活，随后清理旧包", async () => {
	const fixture = freshProject("legacy-fixed-pack");
	const paths = fixture.paths;
	writeFileSync(
		paths.assignedTasks,
		JSON.stringify({
			version: 1,
			tasks: [ledgerRecord(paths, "t-a"), { target: "w1", text: "非法行" }],
		}),
	);
	writeFileSync(paths.tasks, JSON.stringify({ version: 2, tasks: [] }));
	const first = readTaskLedger(paths);
	writeTaskLedger(paths, first);
	const finished = new Map(first);
	finished.delete("t-a");
	writeTaskLedger(paths, finished);
	// 人手工把旧包修好（只剩合法行 t-a），再读：旧包解析成功也不许复活已结单的 A。
	writeFileSync(
		paths.assignedTasks,
		JSON.stringify({ version: 1, tasks: [ledgerRecord(paths, "t-a")] }),
	);
	const faults: string[] = [];
	const repaired = readTaskLedger(paths, {
		onLegacyFault: (m) => faults.push(m),
	});
	expect(
		!repaired.has("t-a"),
		`修好旧包后 A 仍不得复活：${JSON.stringify([...repaired.keys()])}`,
	).toBeTruthy();
	expect(faults.length, `修好的旧包不得再告警：${JSON.stringify(faults)}`).toBe(
		0,
	);
	writeTaskLedger(paths, repaired, { onLegacyFault: (m) => faults.push(m) });
	expect(
		!existsSync(paths.assignedTasks),
		"解析成功且每条都已迁移的旧包应在写盘后被清理",
	).toBeTruthy();
	expect(
		!ledgerHeader(paths).tasks.some((rec) => rec.taskId === "t-a"),
		"清理旧包不得把 A 写回 v2",
	).toBeTruthy();
});
it("task-ledger-persist/M3-未迁入行仍迁入：旧包里的新增行照常合并，之后被删也不再复活", async () => {
	const fixture = freshProject("legacy-late-arrival");
	const paths = fixture.paths;
	writeFileSync(
		paths.assignedTasks,
		JSON.stringify({
			version: 1,
			tasks: [ledgerRecord(paths, "t-a"), { target: "w1", text: "非法行" }],
		}),
	);
	writeFileSync(paths.tasks, JSON.stringify({ version: 2, tasks: [] }));
	const first = readTaskLedger(paths);
	writeTaskLedger(paths, first);
	const finished = new Map(first);
	finished.delete("t-a");
	writeTaskLedger(paths, finished);
	// 后来又多出一条从未迁入的 t-late（旧包同时保留非法行）
	writeFileSync(
		paths.assignedTasks,
		JSON.stringify({
			version: 1,
			tasks: [
				ledgerRecord(paths, "t-a"),
				ledgerRecord(paths, "t-late"),
				{ target: "w1" },
			],
		}),
	);
	const second = readTaskLedger(paths);
	expect(
		second.has("t-late"),
		`从未迁入的行必须照常迁入：${JSON.stringify([...second.keys()])}`,
	).toBeTruthy();
	expect(!second.has("t-a"), "已结单的 A 不得借新行一起复活").toBeTruthy();
	writeTaskLedger(paths, second);
	expect(
		ledgerHeader(paths).legacyMigrated?.includes("t-late"),
		"新迁入行必须记入已迁移名单",
	).toBeTruthy();
	const dropped = new Map(second);
	dropped.delete("t-late");
	writeTaskLedger(paths, dropped);
	const restart = readTaskLedger(paths);
	expect(
		!restart.has("t-late"),
		`后迁入又被删的行同样不得复活：${JSON.stringify([...restart.keys()])}`,
	).toBeTruthy();
});
it("task-ledger-persist/M4-写侧指纹门禁：读后被改动的旧包不清理、给诊断，v2 仍先落盘", async () => {
	const fixture = freshProject("legacy-fingerprint");
	const paths = fixture.paths;
	writeFileSync(
		paths.assignedTasks,
		JSON.stringify({ version: 1, tasks: [ledgerRecord(paths, "t-a")] }),
	);
	const faults: string[] = [];
	let legacyRead;
	const read = readTaskLedgerState(paths, {
		onLegacyFault: (m) => faults.push(m),
		onLegacyRead: (result) => {
			legacyRead = result;
		},
	});
	// 读完之后别人又往旧包写了一条：删掉它就会连这条新行一起丢。
	writeFileSync(
		paths.assignedTasks,
		JSON.stringify({
			version: 1,
			tasks: [ledgerRecord(paths, "t-a"), ledgerRecord(paths, "t-other")],
		}),
	);
	const changedBytes = sha256(paths.assignedTasks);
	writeTaskLedger(paths, read.tasks, {
		...(legacyRead ? { legacyRead } : {}),
		onLegacyFault: (m) => faults.push(m),
	});
	expect(
		existsSync(paths.assignedTasks),
		"读后被改动的旧包不得删除",
	).toBeTruthy();
	expect(sha256(paths.assignedTasks), "保留的旧包字节不得改动").toBe(
		changedBytes,
	);
	expect(
		faults.some((m) => m.includes("changed after this read")),
		`必须给出「旧包被改动」诊断：${JSON.stringify(faults)}`,
	).toBeTruthy();
	expect(
		ledgerHeader(paths).tasks.some((rec) => rec.taskId === "t-a"),
		"v2 必须先落盘（dirty 改动不能因旧包被改而丢）",
	).toBeTruthy();
});
it("task-ledger-persist/M5-关闭期第二道门禁：closing 期不得删保留的旧包、不得落盘，重启后已删单不复活", async () => {
	const fixture = freshProject("legacy-closing");
	const paths = fixture.paths;
	writeFileSync(
		paths.assignedTasks,
		JSON.stringify({
			version: 1,
			tasks: [ledgerRecord(paths, "t-a"), { target: "w1", text: "非法行" }],
		}),
	);
	writeFileSync(paths.tasks, JSON.stringify({ version: 2, tasks: [] }));
	const packBytes = sha256(paths.assignedTasks);
	const store = new TaskStore(paths);
	store.load();
	expect(store.records.has("t-a"), "前置：旧包记录已迁入内存").toBeTruthy();
	// 关闭期（进程正在退出）的结单只改内存：不落盘，也不许顺手清理旧包。
	const closing = store.mutate(
		(tasks, markDirty) => {
			tasks.delete("t-a");
			markDirty();
		},
		{ closing: true },
	);
	expect(
		closing.applied,
		"关闭期变更仍按既有语义返回已应用（仅内存）",
	).toBeTruthy();
	expect(existsSync(paths.assignedTasks), "关闭期不得删旧包").toBeTruthy();
	expect(sha256(paths.assignedTasks), "关闭期不得改写旧包字节").toBe(packBytes);
	expect(
		!ledgerHeader(paths).tasks.some((rec) => rec.taskId === "t-a"),
		"关闭期不得落盘（v2 保持原样，A 只活在旧包里）",
	).toBeTruthy();
	const restart = readTaskLedger(paths, { onLegacyFault: () => {} });
	expect(
		restart.has("t-a"),
		"前置：关闭期没落盘，重启后 A 仍应从旧包迁回（这是「没提交」而不是「复活」）",
	).toBeTruthy();
	// 第二次门禁：正常结单走 TaskStore 同锁读改写（带读凭据）落盘后，重启也不得复活。
	const normal = new TaskStore(paths, { onReadFault: () => {} });
	normal.load();
	expect(
		normal.records.has("t-a"),
		"前置：重启后 A 必须从旧包迁回内存",
	).toBeTruthy();
	// 结单流程先写任务历史、再写账本：历史里的终结行才是「A 迁入过」的证据。
	mkdirSync(dirname(paths.taskHistory), { recursive: true });
	writeFileSync(
		paths.taskHistory,
		`${JSON.stringify({
			version: 1,
			taskId: "t-a",
			assigner: "boss",
			assignerLabel: "boss",
			target: "w1",
			targetLabel: "w1",
			department: "研发部",
			text: "结单",
			outcome: "done",
			finishedAt: 1000,
		})}\n`,
		"utf8",
	);
	normal.mutate((tasks, markDirty) => {
		tasks.delete("t-a");
		markDirty();
	});
	expect(
		ledgerHeader(paths).legacyMigrated?.includes("t-a"),
		"正常结单落盘必须把 A 记进已迁移名单",
	).toBeTruthy();
	const afterRestart = readTaskLedger(paths, { onLegacyFault: () => {} });
	expect(
		!afterRestart.has("t-a"),
		`正常落盘结单后不得复活：${JSON.stringify([...afterRestart.keys()])}`,
	).toBeTruthy();
});
it("task-ledger-persist/M6-伪造标记：调用方自备 map 首写不得把未迁入的旧行记成已迁移（两侧照常迁入、再写不删）", async () => {
	const fixture = freshProject("legacy-forged-marker");
	const paths = fixture.paths;
	writeFileSync(
		paths.assignedTasks,
		JSON.stringify({ version: 1, tasks: [ledgerRecord(paths, "t-a")] }),
	);
	writeFileSync(paths.tasks, JSON.stringify({ version: 2, tasks: [] }));
	const packBytes = sha256(paths.assignedTasks);
	const faults: string[] = [];
	const selfMade = () => new Map([["t-main", ledgerRecord(paths, "t-main")]]);
	// 调用方自备 map（不含 t-a）、且无读凭据：这张 map 从没合并过旧包。
	writeTaskLedger(paths, selfMade(), { onLegacyFault: (m) => faults.push(m) });
	expect(
		existsSync(paths.assignedTasks),
		"没有合并过的旧包，首写就必须保留",
	).toBeTruthy();
	expect(sha256(paths.assignedTasks), "保留的旧包字节不得改动").toBe(packBytes);
	expect(
		faults.some((m) => m.includes("did not make it into the main ledger") && m.includes("t-a")),
		`首写必须点名 t-a 未合并：${JSON.stringify(faults)}`,
	).toBeTruthy();
	const header = ledgerHeader(paths);
	expect(
		!(header.legacyMigrated ?? []).includes("t-a"),
		`未迁入的行不得被记成已迁移：${JSON.stringify(header.legacyMigrated)}`,
	).toBeTruthy();
	// 两侧下一次读取：t-a 仍在旧包里、且没被盖过「已迁移」章 → 必须照常迁入可见。
	const sideRead = readTaskLedger(paths, { onLegacyFault: () => {} });
	expect(
		sideRead.has("t-a"),
		`前台读必须照常迁入 t-a：${JSON.stringify([...sideRead.keys()])}`,
	).toBeTruthy();
	const store = new TaskStore(paths, { onReadFault: () => {} });
	store.load();
	expect(
		store.records.has("t-a"),
		`扩展侧读必须照常迁入 t-a：${JSON.stringify([...store.records.keys()])}`,
	).toBeTruthy();
	// 再写一次（同样自备 map、无凭据）：t-a 仍没进主表，旧包必须还在 —— 否则就是丢活。
	writeTaskLedger(paths, selfMade(), { onLegacyFault: (m) => faults.push(m) });
	expect(
		existsSync(paths.assignedTasks),
		"第二次写仍不得删掉没合并过的旧包",
	).toBeTruthy();
	expect(sha256(paths.assignedTasks), "第二次写同样不得改写旧包字节").toBe(
		packBytes,
	);
	const again = readTaskLedger(paths, { onLegacyFault: () => {} });
	expect(
		again.has("t-a"),
		`多次写之后 t-a 仍必须可见：${JSON.stringify([...again.keys()])}`,
	).toBeTruthy();
});
it("task-ledger-persist/M7-journal 同锁读写：完整合并后旧包必被清理，同锁删掉的行不复活", async () => {
	const fixture = freshProject("legacy-journal-chain");
	const paths = fixture.paths;
	// 迁移证据来自主表本身：这一行写盘前就已经在 v2 里（旧包只是残留副本），同锁完整合并后必清理。
	// 无迁移证据的孤儿（v2 里没有、也没有终结历史）不在本条覆盖内 —— 那条是 M7b 的口径（旧包必须保留）。
	const oldRow = ledgerRecord(paths, "t-old");
	writeFileSync(
		paths.assignedTasks,
		JSON.stringify({ version: 1, tasks: [oldRow] }),
	);
	writeFileSync(paths.tasks, JSON.stringify({ version: 2, tasks: [oldRow] }));
	// 真实 journal 链（`updateTasks`）：同一把锁内读旧包 → 合并 → 写盘。凭据必须随之交上去，
	// 否则「完整合并」永远清不掉旧包。
	journal.updateTasks(paths, (tasks) => tasks);
	expect(
		!existsSync(paths.assignedTasks),
		"完整合并（同锁读改写）后旧包必须被清理",
	).toBeTruthy();
	expect(
		readTaskLedger(paths).has("t-old"),
		"已在主表的旧行写盘后必须仍在 v2",
	).toBeTruthy();
	expect(
		ledgerHeader(paths).legacyMigrated?.includes("t-old"),
		`已在主表的旧行必须记进已迁移名单：${JSON.stringify(ledgerHeader(paths))}`,
	).toBeTruthy();
	// 停活/结单式整行删除：旧包又被手工放回（含同一条），本锁内读后写删行 —— 不得被旧包复活。
	writeFileSync(
		paths.assignedTasks,
		JSON.stringify({ version: 1, tasks: [ledgerRecord(paths, "t-old")] }),
	);
	writeFileSync(
		paths.tasks,
		JSON.stringify({
			version: 2,
			tasks: [
				{
					...ledgerRecord(paths, "t-old"),
					run: {
						sessionId: "s-legacy",
						sender: "boss",
						generation: 1,
						acceptedAt: 1000,
					},
				},
			],
		}),
	);
	journal.updateTasks(paths, () => []);
	expect(
		!ledgerHeader(paths).tasks.some((rec) => rec.taskId === "t-old"),
		"同锁删行必须真落盘",
	).toBeTruthy();
	expect(
		!existsSync(paths.assignedTasks),
		"已迁移行的故意删除不阻挡旧包清理",
	).toBeTruthy();
	const restart = readTaskLedger(paths, { onLegacyFault: () => {} });
	expect(
		!restart.has("t-old"),
		`同锁链路删掉的行不得被旧包复活：${JSON.stringify([...restart.keys()])}`,
	).toBeTruthy();
});
it("task-ledger-persist/M7b-journal 同锁读写：无迁移证据的孤儿行不被盖章、旧包保留、行仍可见（名单不扩）", async () => {
	const fixture = freshProject("legacy-journal-orphan");
	const paths = fixture.paths;
	// 旧包有 t-orphan，v2 是空表、没有 legacyMigrated，结单历史也认不出它：没有任何迁移证据。
	writeFileSync(
		paths.assignedTasks,
		JSON.stringify({ version: 1, tasks: [ledgerRecord(paths, "t-orphan")] }),
	);
	writeFileSync(paths.tasks, JSON.stringify({ version: 2, tasks: [] }));
	const packBytes = readFileSync(paths.assignedTasks);
	// 真实 journal 链（`updateTasks`）：同一把锁内读旧包 → 合并 → 写盘。读侧判出的无凭据名单必须随凭据一起
	// 交回写侧（`39ebf0b` 透传 `state.legacyUnverified`），否则这里首写就会盖章 + 删包。
	journal.updateTasks(paths, (tasks) => tasks);
	const header = ledgerHeader(paths);
	expect(
		existsSync(paths.assignedTasks),
		"无迁移证据的孤儿必须保留旧包（它是唯一的修复依据）",
	).toBeTruthy();
	expect(
		packBytes.equals(readFileSync(paths.assignedTasks)),
		"保留的旧包字节必须逐字节不变",
	).toBeTruthy();
	expect(
		!(header.legacyMigrated ?? []).includes("t-orphan"),
		`无凭据孤儿不得进已迁移名单：${JSON.stringify(header.legacyMigrated)}`,
	).toBeTruthy();
	expect(
		(header.legacyUnverified ?? []).includes("t-orphan"),
		`无凭据孤儿必须落进 legacyUnverified：${JSON.stringify(header.legacyUnverified)}`,
	).toBeTruthy();
	expect(
		readTaskLedger(paths).has("t-orphan"),
		"孤儿行必须照常可见（只补回不隐去）",
	).toBeTruthy();
	// 再写一轮：名单不许靠「上一轮自己写进头的 unverified」翻转成已迁移（不扩名单、不再删包）。
	journal.updateTasks(paths, (tasks) => tasks);
	const header2 = ledgerHeader(paths);
	expect(
		existsSync(paths.assignedTasks),
		"第二轮同锁写盘后旧包仍必须保留",
	).toBeTruthy();
	expect(
		!(header2.legacyMigrated ?? []).includes("t-orphan"),
		`第二轮也不得给无凭据孤儿盖章：${JSON.stringify(header2.legacyMigrated)}`,
	).toBeTruthy();
	const restart = readTaskLedger(paths, { onLegacyFault: () => {} });
	expect(
		restart.has("t-orphan"),
		`重启后孤儿仍须可见：${JSON.stringify([...restart.keys()])}`,
	).toBeTruthy();
	expect(
		existsSync(paths.assignedTasks),
		"重启读不得清理无凭据孤儿的旧包",
	).toBeTruthy();
	// 拿到终结证据（结单历史认出它 + 主表里已按结单删掉这行）后自然转为已迁移：旧包才允许清理。
	mkdirSync(paths.reports, { recursive: true });
	appendTaskHistory(paths, {
		version: 1,
		taskId: "t-orphan",
		assigner: "boss",
		assignerLabel: "boss",
		target: "w1",
		targetLabel: "w1",
		department: "研发部",
		text: "孤儿单结单",
		outcome: "done",
		createdAt: 1000,
		finishedAt: 1001,
		durationMs: 1,
		closedBy: "boss",
		closedByLabel: "boss",
	});
	// 结单语义 = 历史留痕 + 从主表移出（走结单/停活那条整行删除路径，`finish_task` 就是它）：
	// 只写历史不移出的话它仍是「还在跑的无凭据孤儿」，旧包必须继续留着。
	let credential;
	const ledger = readTaskLedgerState(paths, {
		onLegacyRead: (read) => (credential = read),
	}).tasks;
	ledger.delete("t-orphan");
	writeTaskLedger(paths, ledger, {
		...(credential ? { legacyRead: credential } : {}),
		legacyMigrated: ledgerHeader(paths).legacyMigrated ?? [],
		legacyUnverified: ledgerHeader(paths).legacyUnverified ?? [],
	});
	expect(
		ledgerHeader(paths).tasks.every((rec) => rec.taskId !== "t-orphan"),
		"前缀：结单后主表里不该再有 t-orphan",
	).toBeTruthy();
	// 升格发生在**读**侧：主表里已经没有这行、历史又认出「迁入过且已终结」才转成已记账。
	// 结单那一写本身仍然带着上一轮的 legacyUnverified，所以旧包这时还得留着。
	expect(
		existsSync(paths.assignedTasks),
		"结单那一次写盘还带着旧的 legacyUnverified，旧包应保留到读侧升格",
	).toBeTruthy();
	const promoted = readTaskLedgerState(paths, {
		onLegacyRead: (read) => (credential = read),
	});
	expect(
		!promoted.tasks.has("t-orphan"),
		`升格后孤儿必须被隐去：${JSON.stringify([...promoted.tasks.keys()])}`,
	).toBeTruthy();
	expect(
		promoted.legacyMigrated.includes("t-orphan"),
		`升格后必须记进已迁移名单：${JSON.stringify(promoted.legacyMigrated)}`,
	).toBeTruthy();
	expect(
		!promoted.legacyUnverified.includes("t-orphan"),
		`升格后不得再留在无凭据名单：${JSON.stringify(promoted.legacyUnverified)}`,
	).toBeTruthy();
	writeTaskLedger(paths, promoted.tasks, {
		...(credential ? { legacyRead: credential } : {}),
		legacyMigrated: promoted.legacyMigrated,
		legacyUnverified: promoted.legacyUnverified,
	});
	expect(
		!existsSync(paths.assignedTasks),
		"拿到终结证据后旧包必须被清理",
	).toBeTruthy();
	expect(
		(ledgerHeader(paths).legacyMigrated ?? []).includes("t-orphan"),
		`拿到终结证据后必须记进已迁移名单：${JSON.stringify(ledgerHeader(paths).legacyMigrated)}`,
	).toBeTruthy();
});
it("task-ledger-persist/M8-指纹字节级：解码字符串相同但字节不同的旧包也必须算「被改动」（不得清理）", async () => {
	const fixture = freshProject("legacy-fingerprint-bytes");
	const paths = fixture.paths;
	// 两份字节不同、但 `utf8` 解码后完全相同且都是合法 JSON 的旧包：非法字节 0xFF 与替换字符 U+FFFD。
	const packA = Buffer.concat([
		Buffer.from(`{"version":1,"tasks":[{"taskId":"t-a","target":"w1","text":"`),
		Buffer.from([0xff]),
		Buffer.from(`"}]}`),
	]);
	const packB = Buffer.from(
		`{"version":1,"tasks":[{"taskId":"t-a","target":"w1","text":"\ufffd"}]}`,
	);
	expect(
		packA.toString("utf8"),
		"前置：两份字节必须解码成同一个字符串（否则字节门禁没必要）",
	).toBe(packB.toString("utf8"));
	writeFileSync(paths.assignedTasks, packA);
	const faults: string[] = [];
	let legacyRead;
	const read = readTaskLedgerState(paths, {
		onLegacyFault: (m) => faults.push(m),
		onLegacyRead: (result) => {
			legacyRead = result;
		},
	});
	expect(read.tasks.has("t-a"), "前置：合法旧包必须能读进来").toBeTruthy();
	// 读完后字节被换（解码字符串不变）：这是「被改动」，不是同一份文件。
	writeFileSync(paths.assignedTasks, packB);
	writeTaskLedger(paths, read.tasks, {
		...(legacyRead ? { legacyRead } : {}),
		legacyMigrated: read.legacyMigrated,
		onLegacyFault: (m) => faults.push(m),
	});
	expect(
		existsSync(paths.assignedTasks),
		"字节被换过的旧包不得清理（字符串指纹会把它误判成同一份）",
	).toBeTruthy();
	expect(sha256(paths.assignedTasks), "保留的旧包字节不得改动").toBe(
		createHash("sha256").update(packB).digest("hex"),
	);
	expect(
		faults.some((m) => m.includes("changed after this read")),
		`必须给「旧包被改动」诊断：${JSON.stringify(faults)}`,
	).toBeTruthy();
});
it("task-ledger-persist/M9-升级首读不复活：旧版本写的 v2 头没有 legacyMigrated 时，结单历史里的旧行首读不得复活", async () => {
	const fixture = freshProject("legacy-upgrade-first-read");
	const paths = fixture.paths;
	// 旧版本留下的现场：v2 头没有 legacyMigrated，保留的旧包里既有已结单的 t-done、也有从未迁入的 t-alive。
	writeFileSync(paths.tasks, JSON.stringify({ version: 2, tasks: [] }));
	writeFileSync(
		paths.assignedTasks,
		JSON.stringify({
			version: 1,
			tasks: [ledgerRecord(paths, "t-done"), ledgerRecord(paths, "t-alive")],
		}),
	);
	// 结单历史是独立证据：t-done 迁入过并已终结（v2 头缺名单时只能靠它识别）。
	writeFileSync(
		paths.taskHistory,
		`${JSON.stringify({
			version: 1,
			taskId: "t-done",
			assigner: "boss",
			assignerLabel: "boss",
			target: "w1",
			targetLabel: "w1",
			department: "研发部",
			text: "旧包已完成单",
			outcome: "done",
			finishedAt: 1000,
		})}\n`,
	);
	const first = readTaskLedger(paths, { onLegacyFault: () => {} });
	expect(
		first.has("t-alive"),
		`从未迁入的行必须照常迁入：${JSON.stringify([...first.keys()])}`,
	).toBeTruthy();
	expect(
		!first.has("t-done"),
		`已结单的旧行首读不得复活：${JSON.stringify([...first.keys()])}`,
	).toBeTruthy();
	// 写入后重启：t-done 有终结证据（名单里），t-alive 是无凭据孤儿（可见但不盖章）。
	const store = new TaskStore(paths, { onReadFault: () => {} });
	store.load();
	store.mutate((tasks, markDirty) => {
		const rec = tasks.get("t-alive");
		if (rec) rec.title = "写侧改动";
		markDirty();
	});
	const restart = readTaskLedger(paths, { onLegacyFault: () => {} });
	expect(
		!restart.has("t-done") && restart.has("t-alive"),
		`重启后口径必须一致：${JSON.stringify([...restart.keys()])}`,
	).toBeTruthy();
	expect(
		ledgerHeader(paths).legacyMigrated?.includes("t-done"),
		"升级首读认出的已终结行必须记进名单",
	).toBeTruthy();
	expect(
		existsSync(paths.assignedTasks),
		"没有迁移证据的孤儿行不得触发删包（旧包是唯一修复依据）",
	).toBeTruthy();
	expect(
		!ledgerHeader(paths).legacyMigrated?.includes("t-alive"),
		"无凭据孤儿不得被写进已迁移名单",
	).toBeTruthy();
	expect(
		ledgerHeader(paths).legacyUnverified?.includes("t-alive"),
		"无凭据孤儿必须记进无凭据名单（跨重启保持）",
	).toBeTruthy();
});
it("task-ledger-persist/M10-无凭据孤儿不写 migrated、不删包：v2 头无 legacyMigrated + 旧包 t-pruned + 500 行历史已裁掉它，首读→自身写盘后旧包字节不变、名单不扩、多次写不删，rack 侧可见且不落盘", async () => {
	const fixture = freshProject("legacy-unverified-orphan");
	const paths = fixture.paths;
	const prunedId = "t-pruned";
	writeFileSync(paths.tasks, snapshotV2Ledger([]), "utf8");
	writeFileSync(
		paths.assignedTasks,
		snapshotLegacyPackage([ledgerRecord(paths, prunedId)]),
		"utf8",
	);
	writeFileSync(paths.taskHistory, prunedHistoryRows(500), "utf8");
	const packHash = () =>
		createHash("sha256")
			.update(readFileSync(paths.assignedTasks))
			.digest("hex");
	const before = packHash();
	const faults: string[] = [];
	// 首读：孤儿照常可见（P3 保持现状），但不得进已迁移名单。
	const read1 = readTaskLedgerState(paths, { onLegacyFault: () => {} });
	expect(
		read1.tasks.has(prunedId),
		`无凭据孤儿必须照常可见：${JSON.stringify([...read1.tasks.keys()])}`,
	).toBeTruthy();
	expect(
		!read1.legacyMigrated.includes(prunedId),
		`无凭据孤儿不得进已迁移名单：${JSON.stringify(read1.legacyMigrated)}`,
	).toBeTruthy();
	// 首读→自身写盘（TaskStore 同锁读改写）：旧包字节原样保留、名单不扩写该 id，多次写都不删。
	const store = new TaskStore(paths, {
		onReadFault: (message) => faults.push(message),
	});
	store.load();
	for (const round of [1, 2]) {
		const mutation = store.mutate((tasks, markDirty) => {
			const rec = tasks.get(prunedId);
			if (rec) rec.title = `第 ${round} 次写`;
			markDirty();
		});
		expect(
			mutation.applied,
			`第 ${round} 次写盘必须成功：${JSON.stringify(mutation)}`,
		).toBe(true);
		expect(
			existsSync(paths.assignedTasks),
			`第 ${round} 次写盘后旧包必须保留（没有迁移证据就不得删包）`,
		).toBeTruthy();
		expect(packHash(), `第 ${round} 次写盘后旧包字节必须逐字节不变`).toBe(
			before,
		);
		expect(
			!ledgerHeader(paths).legacyMigrated?.includes(prunedId),
			`第 ${round} 次写盘后名单不得扩写无凭据孤儿：${JSON.stringify(ledgerHeader(paths).legacyMigrated)}`,
		).toBeTruthy();
	}
	expect(
		readTaskLedger(paths, { onLegacyFault: () => {} }).has(prunedId),
		"多次写盘后孤儿仍须可见（不得在首次写盘后失去修复依据）",
	).toBeTruthy();
	expect(
		faults.some(
			(message) =>
				message.includes("migration evidence") && message.includes(prunedId),
		),
		`必须给出「没有迁移证据」诊断：${JSON.stringify(faults)}`,
	).toBeTruthy();
	// rack 侧（只读消费）：同口径可见，且不得落盘/删包。
	const rack = readDiskTaskLedger(paths.root);
	expect(
		rack.ok === true && diskTasks(rack).some((rec) => rec.taskId === prunedId),
		`rack 侧也必须看到无凭据孤儿：${JSON.stringify(rack)}`,
	).toBeTruthy();
	expect(
		existsSync(paths.assignedTasks) && packHash() === before,
		"rack 只读消费不得落盘/删包",
	).toBeTruthy();
});
it("task-ledger-persist/M11-有终结证据时照常删包且不复活：历史里有 t-done 的终结行，首读隐去该行，同锁写盘后旧包清理、重启不复活", async () => {
	const fixture = freshProject("legacy-verified-orphan");
	const paths = fixture.paths;
	writeFileSync(paths.tasks, snapshotV2Ledger([]), "utf8");
	writeFileSync(
		paths.assignedTasks,
		snapshotLegacyPackage([ledgerRecord(paths, "t-done")]),
		"utf8",
	);
	writeFileSync(paths.taskHistory, prunedHistoryRows(500, ["t-done"]), "utf8");
	const first = readTaskLedger(paths, { onLegacyFault: () => {} });
	expect(
		!first.has("t-done"),
		`有终结证据的旧行首读不得复活：${JSON.stringify([...first.keys()])}`,
	).toBeTruthy();
	const store = new TaskStore(paths, { onReadFault: () => {} });
	store.load();
	store.mutate((tasks, markDirty) => {
		tasks.set("t-new", { ...ledgerRecord(paths, "t-new"), title: "同锁新单" });
		markDirty();
	});
	expect(
		!existsSync(paths.assignedTasks),
		"有终结证据时旧包必须照常清理",
	).toBeTruthy();
	expect(
		ledgerHeader(paths).legacyMigrated?.includes("t-done"),
		"终结证据必须记进已迁移名单",
	).toBeTruthy();
	const restart = readTaskLedger(paths, { onLegacyFault: () => {} });
	expect(
		!restart.has("t-done"),
		`重启后不得复活：${JSON.stringify([...restart.keys()])}`,
	).toBeTruthy();
});
it("task-ledger-persist/M12-混合旧包诊断不丢类别：非法行 + 无凭据孤儿同存时，写侧同一条诊断必须同时点名「记录非法」与「没有迁移证据」及旧包路径，旧包字节不变、名单不扩、孤儿两侧仍可见", async () => {
	const fixture = freshProject("legacy-mixed-diag");
	const paths = fixture.paths;
	const orphanId = "t-orphan";
	const badId = "t-bad";
	writeFileSync(paths.tasks, snapshotV2Ledger([]), "utf8");
	// 混合旧包：1 条合法但无迁移证据的孤儿 + 1 条缺 target 的非法行。
	writeFileSync(
		paths.assignedTasks,
		snapshotLegacyPackage([
			ledgerRecord(paths, orphanId),
			{ taskId: badId, state: "active", text: "缺 target 的非法行" },
		]),
		"utf8",
	);
	writeFileSync(paths.taskHistory, prunedHistoryRows(500), "utf8");
	const packHash = () =>
		createHash("sha256")
			.update(readFileSync(paths.assignedTasks))
			.digest("hex");
	const before = packHash();
	const faults: string[] = [];
	const store = new TaskStore(paths, {
		onReadFault: (message) => faults.push(message),
	});
	store.load();
	expect(
		store.records.has(orphanId),
		`无凭据孤儿必须照常可见：${JSON.stringify([...store.records.keys()])}`,
	).toBeTruthy();
	store.mutate((tasks, markDirty) => {
		const rec = tasks.get(orphanId);
		if (rec) rec.title = "混合包写盘";
		markDirty();
	});
	const legacyFaults = faults.filter((message) =>
		message.includes("assigned-tasks.json"),
	);
	expect(
		legacyFaults.length,
		`混合旧包只该给一条诊断（两类问题并进同一条）：${JSON.stringify(faults)}`,
	).toBe(1);
	for (const fragment of [
		"could not be fully merged",
		"invalid record(s)",
		badId,
		"no migration evidence",
		orphanId,
		paths.assignedTasks,
	]) {
		expect(
			expectDefined(legacyFaults[0], "前置：legacyFaults[0] 必须存在").includes(
				fragment,
			),
			`混合包诊断必须点名「${fragment}」：${legacyFaults[0]}`,
		).toBeTruthy();
	}
	expect(
		existsSync(paths.assignedTasks) && packHash() === before,
		"混合旧包写盘后旧包字节必须逐字节不变",
	).toBeTruthy();
	expect(
		!ledgerHeader(paths).legacyMigrated?.includes(orphanId),
		`混合旧包写盘后名单不得扩写无凭据孤儿：${JSON.stringify(ledgerHeader(paths).legacyMigrated)}`,
	).toBeTruthy();
	expect(
		ledgerHeader(paths).legacyUnverified?.includes(orphanId),
		`混合旧包写盘后孤儿必须进无凭据名单：${JSON.stringify(ledgerHeader(paths).legacyUnverified)}`,
	).toBeTruthy();
	const restart = readTaskLedger(paths, { onLegacyFault: () => {} });
	expect(
		restart.has(orphanId),
		`重启后孤儿仍须可见：${JSON.stringify([...restart.keys()])}`,
	).toBeTruthy();
	const rack = readDiskTaskLedger(paths.root);
	expect(
		rack.ok === true && diskTasks(rack).some((rec) => rec.taskId === orphanId),
		`rack 侧也必须看到孤儿：${JSON.stringify(rack)}`,
	).toBeTruthy();
	expect(
		existsSync(paths.assignedTasks) && packHash() === before,
		"rack 只读消费不得落盘/删包",
	).toBeTruthy();
});
it("task-ledger-persist/M13-首行 BOM 的结单历史仍是终结证据：已结单行不复活、无凭据孤儿照常可见、旧包保留，前台与 rack 同口径", async () => {
	const fixture = freshProject("legacy-bom-history");
	const paths = fixture.paths;
	writeFileSync(paths.tasks, snapshotV2Ledger([]), "utf8");
	writeFileSync(
		paths.assignedTasks,
		snapshotLegacyPackage([
			ledgerRecord(paths, "t-done"),
			ledgerRecord(paths, "t-live"),
		]),
		"utf8",
	);
	// 唯一那条终结证据就是文件首行，且首行带 BOM（外部编辑器留下的）：旧实现 JSON.parse 整行失败 → 证据丢失 → t-done 复活。
	const doneRow = JSON.stringify({
		version: 1,
		taskId: "t-done",
		assigner: "boss",
		assignerLabel: "boss",
		target: "w1",
		targetLabel: "w1",
		department: "研发部",
		text: "已结单的历史行",
		outcome: "done",
		finishedAt: 1000,
	});
	mkdirSync(dirname(paths.taskHistory), { recursive: true });
	writeFileSync(paths.taskHistory, `\uFEFF${doneRow}\n`, "utf8");
	const historyBytes = readFileSync(paths.taskHistory);
	const packBytes = readFileSync(paths.assignedTasks);
	const first = readTaskLedger(paths, { onLegacyFault: () => {} });
	expect(
		!first.has("t-done"),
		`带 BOM 的首行终结证据必须生效（t-done 不得复活）：${JSON.stringify([...first.keys()])}`,
	).toBeTruthy();
	expect(
		first.has("t-live"),
		`没有终结证据的孤儿必须照常可见：${JSON.stringify([...first.keys()])}`,
	).toBeTruthy();
	// rack 镜像同口径：不能因为首行 BOM 就把已结单的旧行显示回来。
	const rack = readDiskTaskLedger(paths.root);
	expect(rack.ok, `rack 读取必须成功：${JSON.stringify(rack)}`).toBe(true);
	expect(
		!diskTasks(rack).some((rec) => rec.taskId === "t-done"),
		`rack 侧同样不得复活 t-done：${JSON.stringify(diskTasks(rack).map((rec) => rec.taskId))}`,
	).toBeTruthy();
	expect(
		diskTasks(rack).some((rec) => rec.taskId === "t-live"),
		`rack 侧必须看到无终结证据的 t-live：${JSON.stringify(diskTasks(rack).map((rec) => rec.taskId))}`,
	).toBeTruthy();
	// 写盘：t-done 记进已迁移名单；t-live 无证据 → 旧包整份保留且字节不变。
	const store = new TaskStore(paths, { onReadFault: () => {} });
	store.load();
	store.mutate((tasks, markDirty) => {
		const rec = tasks.get("t-live");
		if (rec) rec.title = "BOM 场景写盘";
		markDirty();
	});
	expect(
		ledgerHeader(paths).legacyMigrated?.includes("t-done"),
		`t-done 必须记进已迁移名单：${JSON.stringify(ledgerHeader(paths))}`,
	).toBeTruthy();
	expect(
		ledgerHeader(paths).legacyUnverified?.includes("t-live"),
		`t-live 无证据必须进无凭据名单：${JSON.stringify(ledgerHeader(paths))}`,
	).toBeTruthy();
	expect(
		existsSync(paths.assignedTasks),
		"还有无凭据孤儿时旧包必须保留",
	).toBeTruthy();
	expect(
		packBytes.equals(readFileSync(paths.assignedTasks)),
		"保留的旧包字节必须逐字节不变",
	).toBeTruthy();
	expect(
		historyBytes.equals(readFileSync(paths.taskHistory)),
		"只读路径不得改写结单历史一个字节",
	).toBeTruthy();
	const restart = readTaskLedger(paths, { onLegacyFault: () => {} });
	expect(
		!restart.has("t-done"),
		`重启后 t-done 仍不得复活：${JSON.stringify([...restart.keys()])}`,
	).toBeTruthy();
	expect(
		restart.has("t-live"),
		`重启后 t-live 仍须可见：${JSON.stringify([...restart.keys()])}`,
	).toBeTruthy();
});
