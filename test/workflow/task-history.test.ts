// Close history (`.pi/steward/task-history.jsonl`): appending and threshold compaction must happen inside **task history's own short lock**.
// Defect background: (1) the old implementation kept "read everything -> keep the last 500 -> write <taskHistory>.<pid>.tmp -> renameSync"
// outside the lock, so another process's appendFileSync during the rename window wrote into the replaced old inode and was lost forever;
// (2) the previous version put it inside the main `state.sqlite` withStateLock, which lost no line but dragged history writes into the main chain's sync latency.
// It now only takes `paths.locks/task-history.sqlite`, fully decoupled from the main state lock.
import { spawn } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { withStateLock } from "../../src/project/lock.js";
import type { StewardPaths } from "../../src/project/paths.js";
import { stewardPaths } from "../../src/project/paths.js";
import {
	ensureDirs,
	hireMembers,
	loadTeam,
	saveTeam,
} from "../../src/team/team.js";
import * as runtimeModule from "../../src/workflow/runtime.js";
import {
	appendTaskHistory,
	readTaskHistory,
	readTaskHistoryAll,
	type TaskHistoryRecord,
} from "../../src/workflow/task-history.js";
import { readTasks } from "../../src/workflow/task-journal.js";
import { freshProject } from "../helpers/fixture.js";

const { StewardRuntime } = runtimeModule;
type StewardRuntimeInstance = InstanceType<typeof StewardRuntime>;

/** Run `.ts` sources in a child process: strip-types plus a resolve hook mapping relative `.js` imports inside `src/` back to `.ts`. */
const TS_LOADER = fileURLToPath(
	new URL("../helpers/ts-loader.mjs", import.meta.url),
);
const srcUrl = (rel: string): string =>
	new URL(`../../src/${rel}`, import.meta.url).href;
/** Probe children all locate the same sources, never depending on build output. */
const PROBE_MODULES = {
	taskHistory: srcUrl("workflow/task-history.ts"),
	paths: srcUrl("project/paths.ts"),
};
const probeArgv = (source: string): string[] => [
	"--experimental-strip-types",
	"--import",
	TS_LOADER,
	"--input-type=module",
	"-e",
	source,
];

const HISTORY_LOCK_FILE = "task-history.sqlite";
const STATE_LOCK_FILE = "state.sqlite";

const record = (
	taskId: string,
	overrides: Partial<TaskHistoryRecord> = {},
): TaskHistoryRecord => ({
	version: 1,
	taskId,
	assigner: "chen",
	assignerLabel: "陈简",
	target: "xu",
	targetLabel: "许禾",
	department: "修复部",
	text: `任务 ${taskId} 的正文`,
	outcome: "done",
	createdAt: 1000,
	finishedAt: 2000,
	durationMs: 1000,
	closedBy: "chen",
	closedByLabel: "陈简",
	...overrides,
});

const rawLines = (paths: StewardPaths): string[] =>
	readFileSync(paths.taskHistory, "utf8")
		.split(/\r?\n/)
		.filter((line) => line.trim().length > 0);
const historyLines = (paths: StewardPaths) =>
	rawLines(paths).map((line): TaskHistoryRecord => JSON.parse(line));
const stateDirFiles = (paths: StewardPaths): string[] =>
	readdirSync(dirname(paths.taskHistory));

// ---------------------------------------------------------------- A: appending 1 entry can be read back
it("结单历史：追加 1 条即落盘 1 行，readTaskHistory 字段齐全且超长正文被截断", () => {
	const { paths } = freshProject("task-history-append");
	appendTaskHistory(
		paths,
		record("t-single", {
			text: "甲".repeat(3_000),
			summary: "乙".repeat(2_000),
			worktreeBranch: "steward/t-1",
			reportPath: "/tmp/r.md",
		}),
	);
	const lines = rawLines(paths);
	expect(
		lines.length,
		`追加 1 条后文件应当只有 1 行，实际 ${lines.length} 行`,
	).toBe(1);
	const row = JSON.parse(lines[0]!);
	expect(
		row.taskId === "t-single" && row.outcome === "done",
		`落盘内容不对：${lines[0]!}`,
	).toBeTruthy();
	expect(
		row.text.length === 2_000 && row.text.endsWith("…"),
		`正文应截断到 2000 字并带省略号，实际 ${row.text.length}`,
	).toBeTruthy();
	expect(
		row.summary.length === 1_500 && row.summary.endsWith("…"),
		`摘要应截断到 1500 字并带省略号，实际 ${row.summary.length}`,
	).toBeTruthy();
	expect(
		row.worktreeBranch === "steward/t-1" && row.reportPath === "/tmp/r.md",
		"可选字段应原样保留",
	).toBeTruthy();
	const back = readTaskHistory(paths);
	expect(back.length, `readTaskHistory 应读回 1 条，实际 ${back.length}`).toBe(
		1,
	);
	const item = back[0]!;
	expect(
		item.taskId === "t-single" &&
			item.assigner === "chen" &&
			item.assignerLabel === "陈简" &&
			item.target === "xu" &&
			item.targetLabel === "许禾" &&
			item.department === "修复部" &&
			item.outcome === "done" &&
			item.createdAt === 1000 &&
			item.finishedAt === 2000 &&
			item.durationMs === 1000 &&
			item.closedBy === "chen" &&
			item.closedByLabel === "陈简",
		`字段不齐全：${JSON.stringify(item)}`,
	).toBeTruthy();
});

// ---------------------------------------------------------------- B: crossing 600 -> compact to the latest 500
it("结单历史：超过 600 行压缩为最近 500 条，旧→新顺序且最新一条在末尾", () => {
	const { paths } = freshProject("task-history-compact");
	for (let i = 0; i <= 600; i += 1)
		appendTaskHistory(
			paths,
			record(`t-${i}`, { createdAt: 1_000 + i, finishedAt: 2_000 + i }),
		);
	const rows = historyLines(paths);
	expect(rows.length, `超过阈值后应压缩到 500 条，实际 ${rows.length}`).toBe(
		500,
	);
	expect(rows[0]!.taskId, `最早保留的应是 t-101，实际 ${rows[0]!.taskId}`).toBe(
		"t-101",
	);
	expect(
		rows[rows.length - 1]!.taskId,
		`最新一条应在末尾，实际 ${rows[rows.length - 1]!.taskId}`,
	).toBe("t-600");
	for (let i = 0; i < rows.length; i += 1) {
		expect(
			rows[i]!.taskId,
			`顺序应为旧→新：第 ${i} 条是 ${rows[i]!.taskId}`,
		).toBe(`t-${101 + i}`);
	}
	const recent = readTaskHistory(paths);
	expect(
		recent.length === 200 && recent[recent.length - 1]!.taskId === "t-600",
		"readTaskHistory 默认取最近 200 条且末条最新",
	).toBeTruthy();
});

// ---------------------------------------------------------------- cross-process concurrency
const CHILD_SOURCE = `
const { existsSync } = await import("node:fs");
const { appendTaskHistory } = await import(process.env.HIST_MOD);
const { stewardPaths } = await import(process.env.HIST_PATHS);
const paths = stewardPaths(process.env.HIST_DIR);
const gate = process.env.HIST_GATE;
// Start both processes at the same instant (a real cross-process race, not injected).
if (gate) {
	const cell = new Int32Array(new SharedArrayBuffer(4));
	while (!existsSync(gate)) Atomics.wait(cell, 0, 0, 1);
}
const prefix = process.env.HIST_PREFIX;
const count = Number(process.env.HIST_COUNT);
const done = [];
const warned = [];
const realWarn = console.warn;
console.warn = (message) => warned.push(String(message));
for (let i = 0; i < count; i += 1) {
	const taskId = prefix + "-" + i;
	appendTaskHistory(paths, {
		version: 1,
		taskId,
		assigner: "chen",
		assignerLabel: "陈简",
		target: "xu",
		targetLabel: "许禾",
		department: "修复部",
		text: "并发追加 " + taskId,
		outcome: "done",
		createdAt: 1000 + i,
		finishedAt: 2000 + i,
		durationMs: 1000,
		closedBy: "chen",
		closedByLabel: "陈简",
	});
	done.push(taskId);
}
console.warn = realWarn;
process.stdout.write(JSON.stringify({ done, warned }));
`;

interface ChildAppendResult {
	done: string[];
	warned: string[];
}

const runChild = (
	dir: string,
	prefix: string,
	count: number,
	gate?: string,
): Promise<ChildAppendResult> =>
	new Promise((resolve, reject) => {
		const child = spawn(process.execPath, probeArgv(CHILD_SOURCE), {
			env: {
				...process.env,
				HIST_MOD: PROBE_MODULES.taskHistory,
				HIST_PATHS: PROBE_MODULES.paths,
				HIST_DIR: dir,
				HIST_PREFIX: prefix,
				HIST_COUNT: String(count),
				HIST_GATE: gate ?? "",
			},
			stdio: ["ignore", "pipe", "pipe"],
		});
		let out = "";
		let err = "";
		child.stdout.on("data", (chunk) => {
			out += chunk;
		});
		child.stderr.on("data", (chunk) => {
			err += chunk;
		});
		child.on("error", reject);
		child.on("close", (code) => {
			if (code !== 0)
				reject(new Error(`子进程 ${prefix} 退出码 ${code}：${err}`));
			else resolve(JSON.parse(out) as ChildAppendResult);
		});
	});

// Preseed 600 valid records, each with a 1900-character body to stretch the "read all -> write tmp -> rename" window.
const seedHistory = (paths: StewardPaths, count: number): void => {
	const seedText = "丙".repeat(1_900);
	const seed = Array.from({ length: count }, (_, i) =>
		JSON.stringify(
			record(`seed-${i}`, { text: seedText, createdAt: i, finishedAt: i }),
		),
	);
	writeFileSync(paths.taskHistory, `${seed.join("\n")}\n`, "utf8");
};

it("结单历史：两进程在同一刻跨 600 行阈值结单，两条记录都在（压缩窗口不丢 append）", async () => {
	const { dir, paths } = freshProject("task-history-cross-threshold");
	seedHistory(paths, 600);
	expect(rawLines(paths).length, "前置：应当预置 600 行").toBe(600);
	const gate = join(dir, "start.gate");
	// Start both children first (they block on the gate), then release, guaranteeing they contend for the same lock at the same instant.
	const a = runChild(dir, "A", 1, gate);
	const b = runChild(dir, "B", 1, gate);
	writeFileSync(gate, "go");
	const [aRes, bRes] = await Promise.all([a, b]);
	expect(
		aRes.done.length === 1 && bRes.done.length === 1,
		"前置：两个子进程都应成功追加 1 条",
	).toBeTruthy();
	expect(
		aRes.warned.length === 0 && bRes.warned.length === 0,
		`precondition: neither closeout should warn: ${[...aRes.warned, ...bRes.warned].join(" | ")}`,
	).toBeTruthy();
	const ids = rawLines(paths).map((line) => JSON.parse(line).taskId);
	// 600 lines -> A appends to 601 and triggers compaction to 500 -> B appends to 501. If B's append lands in A's rename
	// window (the old implementation), B writes into the old inode and is lost: the file holds only 500 lines and B-0 is missing.
	expect(
		ids.length,
		`两条记录都应落盘（预期 501 行），实际 ${ids.length} 行`,
	).toBe(501);
	expect(
		ids.includes("A-0") && ids.includes("B-0"),
		`跨阈值结单丢行：${ids.includes("A-0") ? "" : "缺 A-0 "}${ids.includes("B-0") ? "" : "缺 B-0"}`,
	).toBeTruthy();
	expect(new Set(ids).size, "文件里出现重复 taskId").toBe(ids.length);
	for (const line of rawLines(paths))
		expect(JSON.parse(line).taskId, "文件每行都必须是合法 JSON").not.toBe(
			undefined,
		);
	const back = readTaskHistory(paths);
	const backIds = back.map((row) => row.taskId);
	expect(
		backIds.includes("A-0") && backIds.includes("B-0"),
		`readTaskHistory 应读回两条结单记录：${backIds.slice(-3).join(",")}`,
	).toBeTruthy();
	const leftovers = stateDirFiles(paths).filter(
		(name) => name.endsWith(".tmp") || name.endsWith(".pending.jsonl"),
	);
	expect(
		leftovers.length,
		`不应残留 tmp/旁路文件：${leftovers.join(", ")}`,
	).toBe(0);
});

it("结单历史：3 个子进程并发追加并反复触发压缩时无静默丢行（丢的必须已明告警）", async () => {
	const { dir, paths } = freshProject("task-history-race");
	seedHistory(paths, 599);
	const children = ["c1", "c2", "c3"].map((prefix) =>
		runChild(dir, prefix, 100),
	);
	// The parent writes 40 entries itself to create four-way lock contention.
	const parentDone = [];
	const parentWarned: string[] = [];
	const realWarn = console.warn;
	console.warn = (message) => parentWarned.push(String(message));
	try {
		for (let i = 0; i < 40; i += 1) {
			const taskId = `parent-${i}`;
			appendTaskHistory(paths, record(taskId));
			parentDone.push(taskId);
		}
	} finally {
		console.warn = realWarn;
	}
	const results = await Promise.all(children);
	const success = [...results.flatMap((result) => result.done), ...parentDone];
	const warned = [
		...results.flatMap((result) => result.warned),
		...parentWarned,
	];
	expect(
		success.length,
		`前置：应发起 340 次追加，实际 ${success.length}`,
	).toBe(340);

	const ids = rawLines(paths).map((line) => JSON.parse(line).taskId);
	expect(
		ids.length,
		`压缩后文件不应持续增长，实际 ${ids.length} 行`,
	).toBeLessThanOrEqual(601);
	expect(
		ids.length,
		`触发过压缩后至少保留 500 条，实际 ${ids.length}`,
	).toBeGreaterThanOrEqual(500);
	expect(new Set(ids).size, "文件里出现重复 taskId").toBe(ids.length);
	for (const line of rawLines(paths))
		expect(
			JSON.parse(line).taskId,
			`文件每行都必须是合法 JSON：${line.slice(0, 80)}`,
		).not.toBe(undefined);

	// A newly written record is always at the end of the file: anything missing from the latest 500 must already be named in a warning (the explicit failure semantics of option A).
	const recent = new Set(ids.slice(-500));
	const missing = success.filter((id) => !recent.has(id));
	const warnedIds = new Set(
		warned
			.map((message) => (message.match(/closeout history of task (\S+)/) ?? [])[1])
			.filter(Boolean),
	);
	const silent = missing.filter((id) => !warnedIds.has(id));
	expect(
		silent.length,
		`静默丢行（已放弃写但无告警）：${silent.slice(0, 10).join(", ")}（共 ${silent.length} 条）`,
	).toBe(0);
	for (const message of warned)
		expect(
			message.includes("task history lock"),
			`warning must name the cause: ${message}`,
		).toBeTruthy();
	// The number of dropped entries has no fixed upper bound: append waits are cut off by the 500ms retry budget, so how many are dropped depends on this machine's CPU/scheduling load —
	// measured, the old build (whole-file decode under the lock, p50 hold 9ms) dropped 49~82 with 16/32 spinning processes and still 62~86 after the fix,
	// while both drop only 0~1 under no load. Any fixed number (including 40) is an assumption about the machine, not a product invariant,
	// so the hard criterion narrows to: every drop must be named in a warning with the lock-busy reason (silent.length === 0 already covers it).
	// console.log is buffered by check: discarded on pass, emitted in order with FAIL on failure.
	console.log(`并发争锁放弃 ${missing.length} 条，已全部在告警中点名`);
	const firstNew = ids.findIndex((id) => !id.startsWith("seed-"));
	expect(firstNew, "新写入的记录不应跑到 seed 记录之前").toBeGreaterThan(0);
});

// ---------------------------------------------------------------- D: lock busy beyond the retry budget
it("结单历史：锁忙超过重试预算时明确告警且不静默，释放锁后下一次追加成功", () => {
	const { paths } = freshProject("task-history-busy");
	const lockPath = join(paths.locks, HISTORY_LOCK_FILE);
	mkdirSync(paths.locks, { recursive: true });
	const holder = new DatabaseSync(lockPath, { timeout: 0 });
	holder.exec("BEGIN EXCLUSIVE");
	try {
		const messages: string[] = [];
		const started = Date.now();
		appendTaskHistory(paths, record("t-busy"), {
			retryBudgetMs: 60,
			onUnpersisted: (message) => messages.push(message),
		});
		const elapsed = Date.now() - started;
		expect(
			messages.length,
			`锁忙超预算应触发一次告警，实际 ${messages.length} 次`,
		).toBe(1);
		expect(
			messages[0]!.includes("t-busy"),
			`告警文案必须含 taskId：${messages[0]!}`,
		).toBeTruthy();
		expect(
			/Another Steward process/.test(messages[0]!),
			`告警文案必须含原因：${messages[0]!}`,
		).toBeTruthy();
		expect(
			elapsed >= 40 && elapsed <= 1_000,
			`重试应当有界（预算 60ms），实际等了 ${elapsed}ms`,
		).toBeTruthy();
		expect(
			!existsSync(paths.taskHistory) ||
				!readFileSync(paths.taskHistory, "utf8").includes("t-busy"),
			"锁被别人持有时不应落盘（旧实现会绕过锁直接写）",
		).toBeTruthy();

		// Without a callback it falls back to console.warn: an explicit failure, never silent.
		const warnings: string[] = [];
		const realWarn = console.warn;
		console.warn = (message) => warnings.push(String(message));
		try {
			appendTaskHistory(paths, record("t-busy-silent"), { retryBudgetMs: 0 });
		} finally {
			console.warn = realWarn;
		}
		expect(
			warnings.length === 1 && warnings[0]!.includes("t-busy-silent"),
			`不传回调时也必须告警：${warnings.join(" | ")}`,
		).toBeTruthy();
	} finally {
		holder.exec("COMMIT");
		holder.close();
	}
	appendTaskHistory(paths, record("t-busy"));
	const back = readTaskHistory(paths);
	expect(
		back.some((row) => row.taskId === "t-busy"),
		`释放锁后应恢复追加，实际 ${back.map((row) => row.taskId).join(",")}`,
	).toBeTruthy();
	for (const line of rawLines(paths))
		expect(
			JSON.parse(line).taskId,
			`释放锁后文件仍须是合法 JSONL：${line}`,
		).not.toBe(undefined);
});

// ---------------------------------------------------------------- F: independent lock path
it("结单历史：只抢 paths.locks/task-history.sqlite 短锁，不碰主 state.sqlite", () => {
	const { paths } = freshProject("task-history-own-lock");
	appendTaskHistory(paths, record("t-own-lock"));
	expect(
		existsSync(join(paths.locks, HISTORY_LOCK_FILE)),
		`历史写应当创建自己的锁文件：${join(paths.locks, HISTORY_LOCK_FILE)}`,
	).toBeTruthy();
	expect(
		!existsSync(join(paths.locks, STATE_LOCK_FILE)),
		`历史写不应创建/触碰主状态锁：${join(paths.locks, STATE_LOCK_FILE)}`,
	).toBeTruthy();
});

it("结单历史：另一进程持主 state.sqlite（BEGIN EXCLUSIVE）时，历史追加仍成功落盘", () => {
	const { paths } = freshProject("task-history-state-lock-free");
	mkdirSync(paths.locks, { recursive: true });
	// The parent holds the main state lock directly (a real SQLite exclusive lock, not a stub).
	const stateHolder = new DatabaseSync(join(paths.locks, STATE_LOCK_FILE), {
		timeout: 0,
	});
	stateHolder.exec("BEGIN EXCLUSIVE");
	try {
		const messages: string[] = [];
		const started = Date.now();
		appendTaskHistory(paths, record("t-under-state-lock"), {
			retryBudgetMs: 400,
			onUnpersisted: (message) => messages.push(message),
		});
		const elapsed = Date.now() - started;
		expect(
			messages.length,
			`主状态锁被占不应影响历史写入，却告警了：${messages.join(" | ")}`,
		).toBe(0);
		expect(
			elapsed,
			`主状态锁被占不该让历史写等锁（实际 ${elapsed}ms，说明仍在抢 state.sqlite）`,
		).toBeLessThan(100);
		const rows = historyLines(paths);
		expect(
			rows.length === 1 && rows[0]!.taskId === "t-under-state-lock",
			`历史应已落盘：${rawLines(paths).join(" | ")}`,
		).toBeTruthy();
	} finally {
		stateHolder.exec("COMMIT");
		stateHolder.close();
	}
});

it("结单历史：本进程持主状态锁时写入历史不死锁（两把锁互不嵌套）", () => {
	const { paths } = freshProject("task-history-state-lock-local");
	const messages: string[] = [];
	withStateLock(paths, () => {
		appendTaskHistory(paths, record("t-inside-state-lock"), {
			onUnpersisted: (message) => messages.push(message),
		});
	});
	expect(
		messages.length,
		`持主状态锁写历史不应告警：${messages.join(" | ")}`,
	).toBe(0);
	expect(
		historyLines(paths).some((row) => row.taskId === "t-inside-state-lock"),
		"历史应在持主锁期间也能写入",
	).toBeTruthy();
});

// ---------------------------------------------------------------- G: non-lock I/O errors warn first, then throw
it("结单历史：非锁原因（EACCES）先告警再抛，告警含 taskId 与 errcode", () => {
	const { paths } = freshProject("task-history-eacces");
	appendTaskHistory(paths, record("t-eacces-seed"));
	chmodSync(paths.taskHistory, 0o444);
	try {
		const messages: string[] = [];
		let thrown;
		try {
			appendTaskHistory(paths, record("t-eacces"), {
				onUnpersisted: (message) => messages.push(message),
			});
		} catch (error) {
			thrown = error;
		}
		expect(thrown, "非锁错误必须保持原有抛错行为").not.toBe(undefined);
		expect(
			messages.length,
			`非锁错误应先告警恰好 1 次，实际 ${messages.length} 次`,
		).toBe(1);
		expect(
			messages[0]!.includes("t-eacces"),
			`告警文案必须含 taskId：${messages[0]!}`,
		).toBeTruthy();
		expect(
			/\bnon-lock\b/.test(messages[0]!),
			`warning must name a non-lock cause: ${messages[0]!}`,
		).toBeTruthy();
		expect(
			/code=EACCES|errcode=/.test(messages[0]!),
			`告警文案必须含可判别 errcode/code：${messages[0]!}`,
		).toBeTruthy();
		expect(
			messages[0]!.includes(paths.taskHistory),
			`告警文案必须含文件路径：${messages[0]!}`,
		).toBeTruthy();
	} finally {
		chmodSync(paths.taskHistory, 0o644);
	}
	// Appending still works once writability is restored (this round's failure left no dirty state).
	appendTaskHistory(paths, record("t-eacces-after"));
	expect(
		historyLines(paths).some((row) => row.taskId === "t-eacces-after"),
		"权限恢复后应能继续追加",
	).toBeTruthy();
});
// ---------------------------------------------------------------- E: a stale tmp from death/restart does no harm
it("结单历史：残留 *.tmp 与 599 行主文件并存时，重跑 append 只追加不误读", () => {
	const { paths } = freshProject("task-history-stale-tmp");
	// With a stale tmp next to the main file, a rerun appends only and never misreads.
	seedHistory(paths, 599);
	// Simulate the previous process dying before the compaction rename: the tmp holds entirely different records.
	const staleTmp = `${paths.taskHistory}.999999.tmp`;
	writeFileSync(
		staleTmp,
		`${JSON.stringify(record("ghost-0", { text: "幽灵记录" }))}\n`,
		"utf8",
	);
	appendTaskHistory(paths, record("t-fresh"));
	const rows = historyLines(paths);
	expect(rows.length, `应在 599 行上追加成 600 行，实际 ${rows.length}`).toBe(
		600,
	);
	expect(
		rows[rows.length - 1]!.taskId,
		`最新一条应在末尾，实际 ${rows[rows.length - 1]!.taskId}`,
	).toBe("t-fresh");
	const back = readTaskHistory(paths, 1_000);
	expect(
		!back.some((row) => row.taskId === "ghost-0"),
		"残留 tmp 的内容不能被当成历史读回",
	).toBeTruthy();
	expect(back.length, `读回应是主文件 600 条，实际 ${back.length}`).toBe(600);
	expect(
		existsSync(staleTmp),
		"残留 tmp 不属于本次追加，不应被误删（由清理流程处理）",
	).toBeTruthy();
});

// ---------------------------------------------------------------- H: warnings reach the UI via host.onWarning

/** Fallback timeout: a case that hangs itself must fail and exit instead of dragging the whole suite into a timeout. */
const withTimeout = async <T>(
	label: string,
	run: () => Promise<T>,
	ms = 20_000,
): Promise<T> => {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const guard = new Promise<never>((_, reject) => {
		timer = setTimeout(
			() => reject(new Error(`${label} 超过 ${ms}ms 未完成（用例自身挂死）`)),
			ms,
		);
	});
	try {
		return await Promise.race([run(), guard]);
	} finally {
		clearTimeout(timer);
	}
};

/**
 * Fixture with the real `StewardRuntime` plus a stub pool. `pool.runTask` blocks the turn on an **explicit gate**,
 * keeping the task in the "running" state: only then can finishTask / stopWork really write the close history inside the lock-busy window.
 * Never poll `runtime.pending` — it shrinks only during the settlement after runTask returns, which is just spinning.
 */
interface RuntimeFixture {
	dir: string;
	paths: StewardPaths;
	runtime: StewardRuntimeInstance;
	warnings: string[];
	started: number;
	release: () => void;
}

const makeRuntime = (
	tag: string,
	hires: Parameters<typeof hireMembers>[2],
): RuntimeFixture => {
	const dir = mkdtempSync(join(tmpdir(), `steward-hist-warn-${tag}-`));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, hires);
	saveTeam(paths, team);

	const warnings: string[] = [];
	const runtime = new StewardRuntime({
		cwd: dir,
		sessionId: `sess-${tag}`,
		deliverToBoss: () => {},
		onWarning: (m) => warnings.push(m),
	});
	runtime.tracker.hydrate();
	runtime.pool.setMemberDir = async () => {};
	runtime.pool.releaseMemberDir = async () => {};
	runtime.pool.setContext = async () => {};
	runtime.pool.abort = async () => {};
	runtime.pool.say = async () => {};
	runtime.pool.insert = async () => "";
	let releaseGate: (() => void) | undefined;
	const gate = new Promise<void>((r) => {
		releaseGate = r;
	});
	const fixture: RuntimeFixture = {
		dir,
		paths,
		runtime,
		warnings,
		started: 0,
		release: () => releaseGate?.(),
	};
	runtime.pool.runTask = async (member) => {
		fixture.started += 1;
		await gate;
		return { status: "done", text: `${member} 完工` };
	};
	return fixture;
};

/** Wait until the stub's runTask was called `count` times (the task really started), with a fallback timeout. */
const waitForStart = async (
	fixture: { started: number },
	count = 1,
	ms = 10_000,
): Promise<void> => {
	const begin = Date.now();
	while (fixture.started < count) {
		if (Date.now() - begin > ms) {
			throw new Error(`等待任务开跑超过 ${ms}ms（started=${fixture.started}）`);
		}
		await new Promise((r) => setTimeout(r, 5));
	}
};

/** Hold the history lock (a real SQLite exclusive lock) so the next `appendTaskHistory` exhausts its synchronous retry budget. */
const holdHistoryLock = (paths: StewardPaths): (() => void) => {
	mkdirSync(paths.locks, { recursive: true });
	const holder = new DatabaseSync(join(paths.locks, HISTORY_LOCK_FILE), {
		timeout: 0,
	});
	holder.exec("BEGIN EXCLUSIVE");
	return () => {
		holder.exec("COMMIT");
		holder.close();
	};
};

const TEAM: Parameters<typeof hireMembers>[2] = [
	{ name: "m1", codename: "阿管", role: "manager", department: "core" },
	{ name: "w1", codename: "阿岩", role: "worker", department: "core" },
];

// ------------------------------------------------- (1) close call site: warnings go through host.onWarning
it("结单历史告警①：finishTask 落历史时锁忙超预算 → host.onWarning 恰好 1 次且含 taskId", () =>
	withTimeout("结单历史告警①", async () => {
		const f = makeRuntime("finish", TEAM);
		try {
			f.runtime.start();
			const task = await f.runtime.createTask(
				"w1",
				"写一条历史会被放弃的任务",
				"boss",
			);
			await waitForStart(f);
			const releaseLock = holdHistoryLock(f.paths);
			try {
				const res = await f.runtime.finishTask("boss", task.taskId, {
					outcome: "done",
					summary: "验收通过",
				});
				expect(
					res.ok,
					`结单本身不能被历史写盘失败阻断：${JSON.stringify(res)}`,
				).toBeTruthy();
			} finally {
				releaseLock();
			}
			const hits = f.warnings.filter((m) => m.includes(task.taskId));
			expect(
				hits.length,
				`结单时历史放弃写应经 host.onWarning 告警恰好 1 次，实际 ${hits.length} 次：${f.warnings.join(" | ")}`,
			).toBe(1);
			expect(
				/Another Steward process/.test(hits[0]!),
				`告警必须含原因：${hits[0]!}`,
			).toBeTruthy();
			expect(
				f.runtime.taskMetrics().some((m) => m.taskId === task.taskId),
				"历史失败不影响结单指标",
			).toBeTruthy();
		} finally {
			f.release();
			await f.runtime.stopAndWait();
			rmSync(f.dir, { recursive: true, force: true });
		}
	}));

// ------------------------------------------------- (2) stop-work call site: warnings go through host.onWarning
it("结单历史告警②：停活清账本时锁忙超预算 → host.onWarning 恰好 1 次且含 taskId", () =>
	withTimeout("结单历史告警②", async () => {
		const f = makeRuntime("stop", TEAM);
		try {
			f.runtime.start();
			const task = await f.runtime.createTask(
				"w1",
				"停活时会写停止历史",
				"boss",
			);
			await waitForStart(f);
			expect(
				f.runtime.assignedTasksOf("w1").length,
				"前置：w1 应有 1 条在途任务",
			).toBe(1);
			const releaseLock = holdHistoryLock(f.paths);
			try {
				const res = await f.runtime.stopWork("阿岩");
				expect(
					res.ok,
					`停活不能被历史写盘失败阻断：${JSON.stringify(res)}`,
				).toBeTruthy();
			} finally {
				releaseLock();
			}
			const hits = f.warnings.filter((m) => m.includes(task.taskId));
			expect(
				hits.length,
				`停活写历史放弃时应经 host.onWarning 告警恰好 1 次，实际 ${hits.length} 次：${f.warnings.join(" | ")}`,
			).toBe(1);
			expect(
				/Another Steward process/.test(hits[0]!),
				`告警必须含原因：${hits[0]!}`,
			).toBeTruthy();
			expect(
				!readTasks(f.paths).some((t) => t.taskId === task.taskId),
				"历史失败不能妨碍账本清理",
			).toBeTruthy();
		} finally {
			f.release();
			await f.runtime.stopAndWait();
			rmSync(f.dir, { recursive: true, force: true });
		}
	}));

// ------------------------------------------------- (3) neither call site falls back to console.warn any more
it("结单历史告警③：接到 host 时不再退回 console.warn（避免同一失败两条告警）", () =>
	withTimeout("结单历史告警③", async () => {
		const f = makeRuntime("no-fallback", TEAM);
		const consoleHits: string[] = [];
		const realWarn = console.warn;
		console.warn = (m) => consoleHits.push(String(m));
		try {
			f.runtime.start();
			const task = await f.runtime.createTask(
				"w1",
				"只应有一条 UI 告警",
				"boss",
			);
			await waitForStart(f);
			const releaseLock = holdHistoryLock(f.paths);
			try {
				await f.runtime.finishTask("boss", task.taskId, {
					outcome: "done",
					summary: "验收",
				});
			} finally {
				releaseLock();
			}
		} finally {
			console.warn = realWarn;
			f.release();
			await f.runtime.stopAndWait();
			const stderr = consoleHits.filter((m) => m.includes("closeout history"));
			const ui = f.warnings.filter((m) => m.includes("closeout history"));
			rmSync(f.dir, { recursive: true, force: true });
			expect(
				stderr.length,
				`已接 host 时不该再走 console.warn：${stderr.join(" | ")}`,
			).toBe(0);
			expect(ui.length, `UI 侧仍应恰好 1 条：${ui.join(" | ")}`).toBe(1);
		}
	}));

// ------------------------------------------------- (4) parent directory not creatable: must warn first, then throw
it("结单历史：历史父目录不可建（ENOTDIR）时先告警再抛，不静默丢弃", () => {
	const { dir, paths } = freshProject("task-history-enotdir");
	// Some parent level is a regular file -> `mkdirSync(dirname(taskHistory))` throws ENOTDIR.
	// The lock directory is placed elsewhere (the history lock is independent of the history directory), ensuring the failure really happens in the mkdir inside the lock callback
	// and not earlier while acquiring the lock: the old implementation had this mkdir outside the lock and outside the try, so it went straight to a silent catch.
	const blocker = join(dir, "not-a-dir");
	writeFileSync(blocker, "占位", "utf8");
	const historyPaths = {
		...paths,
		locks: join(dir, "history-locks"),
		taskHistory: join(blocker, "steward", "task-history.jsonl"),
	};

	const messages: string[] = [];
	let caught: NodeJS.ErrnoException | undefined;
	try {
		appendTaskHistory(historyPaths, record("t-enotdir"), {
			retryBudgetMs: 0,
			onUnpersisted: (message) => messages.push(message),
		});
	} catch (error) {
		caught = error as NodeJS.ErrnoException;
	}

	expect(caught, "父目录不可建时必须抛错，不能静默返回").not.toBe(undefined);
	expect(
		caught?.code,
		`错误码应是 ENOTDIR，实际 ${caught?.code}：${caught?.message}`,
	).toBe("ENOTDIR");
	expect(
		messages.length,
		`非锁失败必须恰好 1 条告警，实际 ${messages.length}`,
	).toBe(1);
	expect(
		messages[0]!.includes("t-enotdir"),
		`告警必须含 taskId：${messages[0]!}`,
	).toBeTruthy();
	expect(
		messages[0]!.includes("non-lock cause"),
		`warning must name a non-lock cause: ${messages[0]!}`,
	).toBeTruthy();
	expect(
		messages[0]!.includes("ENOTDIR"),
		`告警必须含错误码：${messages[0]!}`,
	).toBeTruthy();
	expect(
		existsSync(join(dir, "history-locks", HISTORY_LOCK_FILE)),
		"失败必须发生在持锁回调内（历史锁已建立）",
	).toBeTruthy();
});

it("结单历史：已有文件缺少尾部换行时自动补分隔再追加，两行均合法可解析", () => {
	const { paths } = freshProject("task-history-missing-nl");
	mkdirSync(dirname(paths.taskHistory), { recursive: true });
	const existing = { ...record("t-no-nl-1"), closedAt: 100 };
	writeFileSync(paths.taskHistory, JSON.stringify(existing), "utf8");
	appendTaskHistory(paths, record("t-no-nl-2"));
	const rows = readTaskHistory(paths);
	expect(
		rows.length === 2 &&
			rows[0]!.taskId === "t-no-nl-1" &&
			rows[1]!.taskId === "t-no-nl-2",
		`缺尾换行追加后两条记录都应完整可读：${JSON.stringify(rows.map((r) => r.taskId))}`,
	).toBeTruthy();
});

it("结单历史：账本短时不可读时保守延后裁剪，恢复后仍保住活跃父链", () => {
	const { paths } = freshProject("task-history-ledger-unreadable");
	const ledger = {
		version: 2,
		tasks: [{ taskId: "live-grandchild", target: "xu", parentTaskId: "t-m2" }],
	};
	writeFileSync(paths.tasks, JSON.stringify(ledger), "utf8");
	appendTaskHistory(paths, record("t-m2", { createdAt: 1, finishedAt: 2 }));
	// The ledger is briefly unreadable: nothing may be trimmed no matter how many appends happen meanwhile, or intermediate parent tasks referenced by an active parent chain would be deleted for good
	writeFileSync(paths.tasks, "{ 无法读取", "utf8");
	for (let i = 0; i < 600; i += 1)
		appendTaskHistory(paths, record(`t-fill-${i}`));
	const rolled = historyLines(paths);
	expect(
		rolled.length,
		`账本不可读时不得裁剪（应保留 601 行，实际 ${rolled.length}）`,
	).toBe(601);
	expect(
		rolled.some((r) => r.taskId === "t-m2"),
		"不可读期间中间父单必须留在盘上",
	).toBeTruthy();
	// Compaction resumes on the next append once the ledger is readable again: M2, still referenced by an active parent chain, must survive
	writeFileSync(paths.tasks, JSON.stringify(ledger), "utf8");
	appendTaskHistory(paths, record("t-trigger"));
	const compacted = historyLines(paths);
	expect(
		compacted.length,
		`恢复后应压回最近 500 条加 1 条新记录，实际 ${compacted.length}`,
	).toBe(501);
	expect(
		!compacted.some((r) => r.taskId === "t-fill-0"),
		"恢复后窗口外的普通历史仍应被裁掉（不能整体不压缩）",
	).toBeTruthy();
	expect(
		compacted.some((r) => r.taskId === "t-m2"),
		"恢复后仍被活跃父链引用的中间父单必须留在盘上",
	).toBeTruthy();
	const display = readTaskHistory(paths);
	expect(
		display.length === 200 && !display.some((r) => r.taskId === "t-m2"),
		"展示窗口仍按最近 200 条，不得被全量读取改变",
	).toBeTruthy();
});

it("结单历史：父链跨旧位置文件（团队根目录 task-history.jsonl）时压缩仍保留活跃祖先", () => {
	const { paths } = freshProject("task-history-legacy-ancestry");
	// Older versions wrote history in the team root; after the upgrade new records go to logs/ and readTaskHistory merges both files.
	const legacyFile = join(paths.root, "task-history.jsonl");
	writeFileSync(
		legacyFile,
		`${JSON.stringify(record("t-m2", { createdAt: 1, finishedAt: 2, parentTaskId: "t-m1" }))}\n`,
		"utf8",
	);
	writeFileSync(
		paths.tasks,
		JSON.stringify({
			version: 2,
			tasks: [{ taskId: "live-c", target: "xu", parentTaskId: "t-m2" }],
		}),
		"utf8",
	);
	const rows = [
		JSON.stringify(record("t-m1", { createdAt: 3, finishedAt: 4 })),
		...Array.from({ length: 600 }, (_, i) =>
			JSON.stringify(
				record(`fill-${i}`, { createdAt: 100 + i, finishedAt: 100 + i }),
			),
		),
	];
	writeFileSync(paths.taskHistory, `${rows.join("\n")}\n`, "utf8");
	appendTaskHistory(paths, record("t-trigger")); // 601 lines -> triggers compaction
	const merged = readTaskHistoryAll(paths);
	const ids = new Set(merged.map((h) => h.taskId));
	expect(ids.has("t-m2"), "旧位置文件里的中间父单必须仍在").toBeTruthy();
	expect(
		ids.has("t-m1"),
		"跨旧文件的祖先必须仍被保护（当前实现只看当前文件会把它裁掉）",
	).toBeTruthy();
	expect(!ids.has("fill-0"), "窗口外普通历史仍应裁掉").toBeTruthy();
	expect(
		historyLines(paths).length,
		`当前文件应压回 500 条窗口行加 1 条跨文件保护行，实际 ${historyLines(paths).length}`,
	).toBe(501);
});

const RACE_CHILD_SOURCE = `
const { existsSync } = await import("node:fs");
const { writeFileSync } = await import("node:fs");
const { appendTaskHistory } = await import(process.env.HIST_MOD);
const { stewardPaths } = await import(process.env.HIST_PATHS);
const paths = stewardPaths(process.env.RACE_DIR);
const cell = new Int32Array(new SharedArrayBuffer(4));
while (!existsSync(process.env.RACE_GATE)) Atomics.wait(cell, 0, 0, 1);
appendTaskHistory(paths, {
	version: 1,
	taskId: "child-append",
	assigner: "chen",
	assignerLabel: "陈简",
	target: "xu",
	targetLabel: "许禾",
	department: "修复部",
	text: "跨前台竞态追加",
	outcome: "done",
	createdAt: 500,
	finishedAt: 600,
	durationMs: 100,
	closedBy: "chen",
	closedByLabel: "陈简",
});
writeFileSync(process.env.RACE_MARKER, "done");
`;

it("结单历史：另一前台持 state 锁提交期间压缩跳过本轮，不按旧快照裁掉活跃父单", async () => {
	const { dir, paths } = freshProject("task-history-state-race");
	const seedRows = [
		JSON.stringify(record("t-m1", { createdAt: 1, finishedAt: 2 })),
		...Array.from({ length: 598 }, (_, i) =>
			JSON.stringify(
				record(`fill-${i}`, { createdAt: 10 + i, finishedAt: 10 + i }),
			),
		),
	];
	writeFileSync(paths.taskHistory, `${seedRows.join("\n")}\n`, "utf8");
	appendTaskHistory(
		paths,
		record("t-m2", { createdAt: 3, finishedAt: 4, parentTaskId: "t-m1" }),
	); // 600 lines, not compacted
	writeFileSync(
		paths.tasks,
		JSON.stringify({
			version: 2,
			tasks: [{ taskId: "live-other", target: "xu" }],
		}),
		"utf8",
	);
	const gate = join(dir, "race.gate");
	const marker = join(dir, "race.marker");
	const child = new Promise<void>((resolve, reject) => {
		const proc = spawn(process.execPath, probeArgv(RACE_CHILD_SOURCE), {
			env: {
				...process.env,
				HIST_MOD: PROBE_MODULES.taskHistory,
				HIST_PATHS: PROBE_MODULES.paths,
				RACE_DIR: dir,
				RACE_GATE: gate,
				RACE_MARKER: marker,
			},
			stdio: ["ignore", "pipe", "pipe"],
		});
		let err = "";
		proc.stderr.on("data", (chunk) => {
			err += chunk;
		});
		proc.on("error", reject);
		proc.on("close", (code) => {
			if (code === 0) resolve();
			else reject(new Error(`子进程退出码 ${code}：${err}`));
		});
	});
	const cell = new Int32Array(new SharedArrayBuffer(4));
	const waitFor = (predicate: () => boolean, budgetMs: number): boolean => {
		const end = Date.now() + budgetMs;
		while (!predicate() && Date.now() < end) Atomics.wait(cell, 0, 0, 5);
		return predicate();
	};
	// Front desk A: hold the state lock for one read-modify-write commit while another front desk triggers compaction.
	withStateLock(paths, () => {
		writeFileSync(gate, "go");
		const done = waitFor(() => existsSync(marker), 10_000);
		expect(done, "子进程未在预算内完成追加与压缩").toBeTruthy();
		const ledger = JSON.parse(readFileSync(paths.tasks, "utf8"));
		ledger.tasks.push({ taskId: "live-c", target: "xu", parentTaskId: "t-m2" });
		writeFileSync(paths.tasks, JSON.stringify(ledger), "utf8");
	});
	await child;
	const all = readTaskHistoryAll(paths);
	const ids = new Set(all.map((h) => h.taskId));
	expect(
		ids.has("t-m2"),
		"另一前台压缩时不得裁掉即将被新单挂接的中间父单",
	).toBeTruthy();
	expect(ids.has("t-m1"), "父链上的祖先同样不得按旧账本快照被裁").toBeTruthy();
	expect(
		historyLines(paths).length,
		`本轮应跳过压缩（保持 601 行），实际 ${historyLines(paths).length}`,
	).toBe(601);
	appendTaskHistory(paths, record("t-trigger")); // the next compaction after the lock is released: C is already in the ledger, so the parent chain must remain
	const after = new Set(readTaskHistoryAll(paths).map((h) => h.taskId));
	expect(
		after.has("t-m2") && after.has("t-m1"),
		"下一轮压缩仍须保留活跃父链",
	).toBeTruthy();
	expect(
		!after.has("fill-0"),
		"下一轮压缩应正常裁掉窗口外普通历史",
	).toBeTruthy();
});

it("结单历史：压缩原子覆写失败时必须清理半成品 *.tmp，成功路径正常落盘无残留", async () => {
	const { readdirSync } = await import("node:fs");
	const { replaceTaskHistoryAtomic } = await import(
		"../../src/workflow/task-history.js"
	);
	const { paths } = freshProject("task-history-compact-tmp");
	const logsDir = dirname(paths.taskHistory);
	mkdirSync(logsDir, { recursive: true });
	// The target is occupied by a directory -> renameSync fails, and the *.tmp created in the same directory must be cleaned up
	mkdirSync(paths.taskHistory, { recursive: true });
	let failed = false;
	try {
		replaceTaskHistoryAtomic(paths.taskHistory, '{"taskId":"t-1"}\n');
	} catch {
		failed = true;
	}
	expect(
		failed,
		"目标被目录占位时 replaceTaskHistoryAtomic 应抛错",
	).toBeTruthy();
	const leftoversAfterFail = readdirSync(logsDir).filter((n) =>
		n.endsWith(".tmp"),
	);
	expect(
		leftoversAfterFail.length,
		`rename 失败后不得残留 *.tmp：${leftoversAfterFail.join(", ")}`,
	).toBe(0);

	// A normal file target -> overwritten successfully with no *.tmp left behind
	rmSync(paths.taskHistory, { recursive: true, force: true });
	replaceTaskHistoryAtomic(paths.taskHistory, '{"taskId":"t-ok"}\n');
	expect(
		readFileSync(paths.taskHistory, "utf8"),
		"成功路径应原子写入完整内容",
	).toBe('{"taskId":"t-ok"}\n');
	const leftoversAfterOk = readdirSync(logsDir).filter((n) =>
		n.endsWith(".tmp"),
	);
	expect(
		leftoversAfterOk.length,
		`成功路径也不得残留 *.tmp：${leftoversAfterOk.join(", ")}`,
	).toBe(0);
});

it("结单历史：首行带 BOM 时该行仍可解析（不改原字节），压缩重写后行序与首行内容不丢", () => {
	// Only the leading BOM character used for parsing is stripped: below the compaction threshold the file is byte-identical, and after crossing it the compaction keeps that line too.
	const below = freshProject("history-bom-below");
	ensureDirs(below.paths);
	mkdirSync(dirname(below.paths.taskHistory), { recursive: true });
	writeFileSync(
		below.paths.taskHistory,
		`\uFEFF${JSON.stringify(record("t-bom-first"))}\n${JSON.stringify(record("t-bom-second"))}\n`,
		"utf8",
	);
	const beforeBytes = readFileSync(below.paths.taskHistory, "utf8");
	expect(
		beforeBytes.startsWith("\uFEFF"),
		"前置：文件首字符必须是 BOM",
	).toBeTruthy();
	const readBelow = readTaskHistoryAll(below.paths);
	expect(
		readBelow.length,
		`首行带 BOM 时两行都必须读得出：${JSON.stringify(readBelow.map((row) => row.taskId))}`,
	).toBe(2);
	expect(
		readBelow[0]!.taskId,
		`首行不得因为 BOM 被丢掉：${JSON.stringify(readBelow)}`,
	).toBe("t-bom-first");
	appendTaskHistory(below.paths, record("t-bom-third"));
	expect(
		readFileSync(below.paths.taskHistory, "utf8").startsWith("\uFEFF"),
		"未触发压缩时不得改写文件字节（BOM 原样留着）",
	).toBeTruthy();
	expect(readTaskHistoryAll(below.paths).length, "追加后三行都要读得出").toBe(
		3,
	);

	// Crossing the 600-line threshold: the compaction rewrite keeps only the latest 500, so a first-line BOM treated as a bad line would disappear for good.
	const above = freshProject("history-bom-compact");
	ensureDirs(above.paths);
	mkdirSync(dirname(above.paths.taskHistory), { recursive: true });
	const rows = [record("t-bom-head")];
	for (let i = 0; i < 599; i += 1) rows.push(record(`t-bom-h${i}`));
	writeFileSync(
		above.paths.taskHistory,
		`\uFEFF${rows.map((row) => JSON.stringify(row)).join("\n")}\n`,
		"utf8",
	);
	const allAbove = readTaskHistoryAll(above.paths);
	expect(
		allAbove.length,
		`压缩前 600 行都要读得出（含 BOM 首行）：${allAbove.length}`,
	).toBe(600);
	expect(
		allAbove[0]!.taskId,
		`BOM 首行必须排在最前：${allAbove[0]!.taskId}`,
	).toBe("t-bom-head");
	appendTaskHistory(above.paths, record("t-bom-new"));
	const after = readTaskHistoryAll(above.paths);
	expect(after.length, `压缩后应保留最近 500 条：${after.length}`).toBe(500);
	expect(
		after[after.length - 1]!.taskId,
		`最新一条必须在末尾：${after[after.length - 1]!.taskId}`,
	).toBe("t-bom-new");
	// 601 lines keep the last 500: from index 101 on -> t-bom-h100, order preserved line by line.
	expect(
		after[0]!.taskId,
		`压缩后首行应是 t-bom-h100：${after[0]!.taskId}`,
	).toBe("t-bom-h100");
	const expected = ["t-bom-h100"];
	for (let i = 101; i < 599; i += 1) expected.push(`t-bom-h${i}`);
	expected.push("t-bom-new");
	expect(
		JSON.stringify(after.map((row) => row.taskId)),
		`压缩后行序必须严格保持：${JSON.stringify(after.map((row) => row.taskId))}`,
	).toBe(JSON.stringify(expected));
});

it("结单历史：3 个进程同时 appendTaskHistory 各 5 条，一行不丢、不出现半行/坏行、末尾换行齐整", async () => {
	// Covers the multi-process side of (c): appends and threshold compaction both sit under the `task-history.sqlite` short lock, so cross-process runs must not eat each other's rows.
	const fixture = freshProject("history-cross-process-append");
	ensureDirs(fixture.paths);
	mkdirSync(dirname(fixture.paths.taskHistory), { recursive: true });
	const probe = `const [root, prefix, count] = process.argv.slice(2);
const { stewardPaths } = await import(process.env.HIST_PATHS);
const { appendTaskHistory } = await import(process.env.HIST_MOD);
const paths = stewardPaths(root);
for (let i = 0; i < Number(count); i += 1) {
	appendTaskHistory(paths, {
		version: 1,
		taskId: prefix + "-" + i,
		assigner: "boss",
		assignerLabel: "boss",
		target: "w1",
		targetLabel: "w1",
		department: "研发部",
		text: prefix + "-" + i + " 的结单",
		outcome: "done",
		// createdAt is a required field of history rows (without it parseHistoryLine drops the row).
		createdAt: 1000 + i,
		finishedAt: 1001 + i,
	});
}
process.exit(0);
`;
	const probePath = join(fixture.dir, "child-history.mjs");
	writeFileSync(probePath, probe, "utf8");
	const prefixes = ["h1", "h2", "h3"];
	const count = 5;
	// The exit listener must be attached right at spawn: the child may already finish during the parent's later steps.
	const children = prefixes.map((prefix) => {
		const child = spawn(
			process.execPath,
			[
				"--experimental-strip-types",
				"--import",
				TS_LOADER,
				probePath,
				fixture.dir,
				prefix,
				String(count),
			],
			{
				env: {
					...process.env,
					HIST_MOD: PROBE_MODULES.taskHistory,
					HIST_PATHS: PROBE_MODULES.paths,
				},
				stdio: "ignore",
			},
		);
		const exit =
			child.exitCode !== null
				? Promise.resolve(child.exitCode)
				: new Promise((resolve) => {
						child.once("exit", (code, signal) =>
							resolve(code ?? `signal:${signal}`),
						);
						child.once("error", (error) => resolve(`error:${error.message}`));
					});
		return { child, exit };
	});
	const exits = await Promise.race([
		Promise.all(children.map((entry) => entry.exit)),
		new Promise((resolve) => setTimeout(() => resolve("timeout"), 40_000)),
	]);
	if (exits === "timeout") {
		for (const entry of children) entry.child.kill("SIGKILL");
		expect(
			false,
			"子进程 40s 内未退出（历史追加锁死锁或子进程泄漏）",
		).toBeTruthy();
	}
	expect(
		Array.isArray(exits) && exits.every((code) => code === 0),
		`子进程必须全部成功退出：${JSON.stringify(exits)}`,
	).toBeTruthy();
	const raw = readFileSync(fixture.paths.taskHistory, "utf8");
	expect(raw.endsWith("\n"), "追加后的历史文件必须以换行结尾").toBeTruthy();
	const lines = raw.split("\n").filter((line) => line.length > 0);
	expect(
		lines.length,
		`三个进程共 ${count * prefixes.length} 条，实际 ${lines.length} 条（有丢行或半行）`,
	).toBe(count * prefixes.length);
	for (const line of lines) {
		let row;
		try {
			row = JSON.parse(line);
		} catch {
			expect(false, `历史文件里出现不可解析的半行/坏行：${line}`).toBeTruthy();
		}
		expect(
			typeof row.taskId === "string" && row.taskId.length > 0,
			`每行都必须带 taskId：${line}`,
		).toBeTruthy();
	}
	const ids = lines.map((line) => JSON.parse(line).taskId);
	for (const prefix of prefixes) {
		const own = ids.filter((taskId) => taskId.startsWith(`${prefix}-`));
		expect(
			own.length,
			`进程 ${prefix} 的 ${count} 条必须一条不丢：${JSON.stringify(own)}`,
		).toBe(count);
	}
	expect(new Set(ids).size, `不得出现重复行：${JSON.stringify(ids)}`).toBe(
		ids.length,
	);
	// The front desk reads back the same view: the same 15 entries, in the same order as the file.
	const all = readTaskHistoryAll(fixture.paths);
	expect(
		all.length,
		`读回条数必须是 ${count * prefixes.length}：${all.length}`,
	).toBe(count * prefixes.length);
	expect(
		JSON.stringify(all.map((row) => row.taskId)),
		`读回顺序必须与文件一致：${JSON.stringify(all.map((row) => row.taskId))}`,
	).toBe(JSON.stringify(ids));
});
