// Close history (`.pi/ordon/task-history.jsonl`): appending and threshold compaction must happen inside **task history's own short lock**.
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
import type { OrdonPaths } from "../../src/project/paths.js";
import { ordonPaths } from "../../src/project/paths.js";
import {
	ensureDirs,
	hireMembers,
	loadTeam,
	saveTeam,
} from "../../src/team/team.js";
import * as runtimeModule from "../../src/workflow/runtime.js";
import {
	appendTaskHistory,
	countHistoryNewlines,
	MAX_TASK_HISTORY,
	readTaskHistory,
	readTaskHistoryAll,
	TASK_HISTORY_COMPACT_THRESHOLD,
	type TaskHistoryRecord,
} from "../../src/workflow/task-history.js";
import { readTasks } from "../../src/workflow/task-journal.js";
import { freshProject } from "../helpers/fixture.js";

const { OrdonRuntime } = runtimeModule;
type OrdonRuntimeInstance = InstanceType<typeof OrdonRuntime>;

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
	assignerLabel: "Chen Jian",
	target: "xu",
	targetLabel: "Xu He",
	department: "Repair",
	text: `body of task ${taskId}`,
	outcome: "done",
	createdAt: 1000,
	finishedAt: 2000,
	durationMs: 1000,
	closedBy: "chen",
	closedByLabel: "Chen Jian",
	...overrides,
});

const rawLines = (paths: OrdonPaths): string[] =>
	readFileSync(paths.taskHistory, "utf8")
		.split(/\r?\n/)
		.filter((line) => line.trim().length > 0);
const historyLines = (paths: OrdonPaths) =>
	rawLines(paths).map((line): TaskHistoryRecord => JSON.parse(line));
const stateDirFiles = (paths: OrdonPaths): string[] =>
	readdirSync(dirname(paths.taskHistory));

// ---------------------------------------------------------------- A: appending 1 entry can be read back
it("close history: appending one record persists one line, readTaskHistory returns every field, and overlong bodies are truncated", () => {
	const { paths } = freshProject("task-history-append");
	appendTaskHistory(
		paths,
		record("t-single", {
			text: "A".repeat(3_000),
			summary: "B".repeat(2_000),
			worktreeBranch: "ordon/t-1",
			reportPath: "/tmp/r.md",
		}),
	);
	const lines = rawLines(paths);
	expect(
		lines.length,
		`after appending one record the file should hold exactly one line, actual ${lines.length}`,
	).toBe(1);
	const row = JSON.parse(lines[0]!);
	expect(
		row.taskId === "t-single" && row.outcome === "done",
		`unexpected persisted content: ${lines[0]!}`,
	).toBeTruthy();
	expect(
		row.text.length === 2_000 && row.text.endsWith("…"),
		`the body should truncate to 2000 chars with an ellipsis, actual ${row.text.length}`,
	).toBeTruthy();
	expect(
		row.summary.length === 1_500 && row.summary.endsWith("…"),
		`the summary should truncate to 1500 chars with an ellipsis, actual ${row.summary.length}`,
	).toBeTruthy();
	expect(
		row.worktreeBranch === "ordon/t-1" && row.reportPath === "/tmp/r.md",
		"optional fields should be preserved verbatim",
	).toBeTruthy();
	const back = readTaskHistory(paths);
	expect(back.length, `readTaskHistory should read back one record, actual ${back.length}`).toBe(
		1,
	);
	const item = back[0]!;
	expect(
		item.taskId === "t-single" &&
			item.assigner === "chen" &&
			item.assignerLabel === "Chen Jian" &&
			item.target === "xu" &&
			item.targetLabel === "Xu He" &&
			item.department === "Repair" &&
			item.outcome === "done" &&
			item.createdAt === 1000 &&
			item.finishedAt === 2000 &&
			item.durationMs === 1000 &&
			item.closedBy === "chen" &&
			item.closedByLabel === "Chen Jian",
		`missing fields: ${JSON.stringify(item)}`,
	).toBeTruthy();
});

// ---------------------------------------------------------------- B: crossing TASK_HISTORY_COMPACT_THRESHOLD -> compact to the latest MAX_TASK_HISTORY
it("close history: past threshold lines it compacts to the latest MAX_TASK_HISTORY, oldest-first, with the newest last", () => {
	const { paths } = freshProject("task-history-compact");
	const threshold = TASK_HISTORY_COMPACT_THRESHOLD;
	const keep = MAX_TASK_HISTORY;
	const seeded = Array.from({ length: threshold }, (_, i) =>
		JSON.stringify(record(`t-${i}`, { createdAt: 1_000 + i, finishedAt: 2_000 + i })),
	);
	writeFileSync(paths.taskHistory, `${seeded.join("\n")}\n`, "utf8");
	appendTaskHistory(
		paths,
		record(`t-${threshold}`, { createdAt: 1_000 + threshold, finishedAt: 2_000 + threshold }),
	);
	const rows = historyLines(paths);
	expect(rows.length, `past the threshold it should compact to ${keep} rows, actual ${rows.length}`).toBe(keep);
	const oldestIndex = threshold + 1 - keep;
	expect(rows[0]!.taskId, `the oldest kept row should be t-${oldestIndex}, actual ${rows[0]!.taskId}`).toBe(
		`t-${oldestIndex}`,
	);
	expect(
		rows[rows.length - 1]!.taskId,
		`the newest row should be last, actual ${rows[rows.length - 1]!.taskId}`,
	).toBe(`t-${threshold}`);
	for (let i = 0; i < rows.length; i += 1) {
		expect(
			rows[i]!.taskId,
			`rows should run oldest to newest: row ${i} is ${rows[i]!.taskId}`,
		).toBe(`t-${oldestIndex + i}`);
	}
	const recent = readTaskHistory(paths);
	expect(
		recent.length === 200 && recent[recent.length - 1]!.taskId === `t-${threshold}`,
		"readTaskHistory defaults to the latest 200 with the newest last",
	).toBeTruthy();
});

// ---------------------------------------------------------------- cross-process concurrency
const CHILD_SOURCE = `
const { existsSync } = await import("node:fs");
const { appendTaskHistory } = await import(process.env.HIST_MOD);
const { ordonPaths } = await import(process.env.HIST_PATHS);
const paths = ordonPaths(process.env.HIST_DIR);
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
		assignerLabel: "Chen Jian",
		target: "xu",
		targetLabel: "Xu He",
		department: "Repair",
		text: "concurrent append " + taskId,
		outcome: "done",
		createdAt: 1000 + i,
		finishedAt: 2000 + i,
		durationMs: 1000,
		closedBy: "chen",
		closedByLabel: "Chen Jian",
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
				reject(new Error(`child process ${prefix} exited with code ${code}: ${err}`));
			else resolve(JSON.parse(out) as ChildAppendResult);
		});
	});

// Preseed valid records with a sizeable body to stretch the "read all -> write tmp -> rename" window.
const seedHistory = (paths: OrdonPaths, count: number, bodyLen = 400): void => {
	const seedText = "C".repeat(bodyLen);
	const seed = Array.from({ length: count }, (_, i) =>
		JSON.stringify(
			record(`seed-${i}`, { text: seedText, createdAt: i, finishedAt: i }),
		),
	);
	writeFileSync(paths.taskHistory, `${seed.join("\n")}\n`, "utf8");
};

it("close history: two processes cross the compaction threshold at the same instant, both records survive (compaction never drops an append)", async () => {
	const { dir, paths } = freshProject("task-history-cross-threshold");
	seedHistory(paths, TASK_HISTORY_COMPACT_THRESHOLD);
	expect(rawLines(paths).length, `precondition: ${TASK_HISTORY_COMPACT_THRESHOLD} seeded lines`).toBe(
		TASK_HISTORY_COMPACT_THRESHOLD,
	);
	const gate = join(dir, "start.gate");
	// Start both children first (they block on the gate), then release, guaranteeing they contend for the same lock at the same instant.
	const a = runChild(dir, "A", 1, gate);
	const b = runChild(dir, "B", 1, gate);
	writeFileSync(gate, "go");
	const [aRes, bRes] = await Promise.all([a, b]);
	expect(
		aRes.done.length === 1 && bRes.done.length === 1,
		"precondition: both child processes should append one record each",
	).toBeTruthy();
	expect(
		aRes.warned.length === 0 && bRes.warned.length === 0,
		`precondition: neither closeout should warn: ${[...aRes.warned, ...bRes.warned].join(" | ")}`,
	).toBeTruthy();
	const ids = rawLines(paths).map((line) => JSON.parse(line).taskId);
	// threshold lines -> A appends to threshold+1 and triggers compaction to MAX_TASK_HISTORY -> B appends to MAX_TASK_HISTORY+1.
	expect(
		ids.length,
		`both records should persist (expected ${MAX_TASK_HISTORY + 1} lines), actual ${ids.length}`,
	).toBe(MAX_TASK_HISTORY + 1);
	expect(
		ids.includes("A-0") && ids.includes("B-0"),
		`records lost across the threshold: ${ids.includes("A-0") ? "" : "missing A-0 "}${ids.includes("B-0") ? "" : "missing B-0"}`,
	).toBeTruthy();
	expect(new Set(ids).size, "duplicate taskId in the file").toBe(ids.length);
	for (const line of rawLines(paths))
		expect(JSON.parse(line).taskId, "every line must be valid JSON").not.toBe(
			undefined,
		);
	const back = readTaskHistory(paths);
	const backIds = back.map((row) => row.taskId);
	expect(
		backIds.includes("A-0") && backIds.includes("B-0"),
		`readTaskHistory should read back both close records: ${backIds.slice(-3).join(",")}`,
	).toBeTruthy();
	const leftovers = stateDirFiles(paths).filter(
		(name) => name.endsWith(".tmp") || name.endsWith(".pending.jsonl"),
	);
	expect(
		leftovers.length,
		`no tmp/sidecar files may remain: ${leftovers.join(", ")}`,
	).toBe(0);
});

it("close history: three concurrent appenders with repeated compaction never drop a row silently (any loss is explicitly warned)", async () => {
	const { dir, paths } = freshProject("task-history-race");
	seedHistory(paths, TASK_HISTORY_COMPACT_THRESHOLD - 1);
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
		`precondition: 340 appends attempted, actual ${success.length}`,
	).toBe(340);

	const ids = rawLines(paths).map((line) => JSON.parse(line).taskId);
	expect(
		ids.length,
		`the file must not grow unboundedly after compaction, actual ${ids.length} lines`,
	).toBeLessThanOrEqual(TASK_HISTORY_COMPACT_THRESHOLD + 1);
	expect(
		ids.length,
		`after compaction at least ${MAX_TASK_HISTORY} rows should remain, actual ${ids.length}`,
	).toBeGreaterThanOrEqual(MAX_TASK_HISTORY);
	expect(new Set(ids).size, "duplicate taskId in the file").toBe(ids.length);
	for (const line of rawLines(paths))
		expect(
			JSON.parse(line).taskId,
			`every line must be valid JSON: ${line.slice(0, 80)}`,
		).not.toBe(undefined);

	// A newly written record is always at the end of the file: anything missing from the latest MAX_TASK_HISTORY must already be named in a warning (the explicit failure semantics of option A).
	const recent = new Set(ids.slice(-MAX_TASK_HISTORY));
	const missing = success.filter((id) => !recent.has(id));
	const warnedIds = new Set(
		warned
			.map((message) => (message.match(/closeout history of task (\S+)/) ?? [])[1])
			.filter(Boolean),
	);
	const silent = missing.filter((id) => !warnedIds.has(id));
	expect(
		silent.length,
		`silently dropped rows (write abandoned without a warning): ${silent.slice(0, 10).join(", ")} (${silent.length} total)`,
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
	console.log(`${missing.length} rows were dropped on lock contention and every one is named in a warning`);
	const firstNew = ids.findIndex((id) => !id.startsWith("seed-"));
	expect(firstNew, "newer records must not precede the seed records").toBeGreaterThan(0);
});

// ---------------------------------------------------------------- D: lock busy beyond the retry budget
it("close history: lock contention beyond the retry budget warns explicitly instead of staying silent, and the next append succeeds once the lock is released", () => {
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
			`lock contention beyond budget should warn once, actual ${messages.length}`,
		).toBe(1);
		expect(
			messages[0]!.includes("t-busy"),
			`the warning must include the taskId: ${messages[0]!}`,
		).toBeTruthy();
		expect(
			/Another Ordon process/.test(messages[0]!),
			`the warning must include the reason: ${messages[0]!}`,
		).toBeTruthy();
		expect(
			elapsed >= 40 && elapsed <= 1_000,
			`retries must be bounded (60ms budget), actually waited ${elapsed}ms`,
		).toBeTruthy();
		expect(
			!existsSync(paths.taskHistory) ||
				!readFileSync(paths.taskHistory, "utf8").includes("t-busy"),
			"nothing may be persisted while another owner holds the lock (the old implementation wrote straight past the lock)",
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
			`even without a callback a warning must be emitted: ${warnings.join(" | ")}`,
		).toBeTruthy();
	} finally {
		holder.exec("COMMIT");
		holder.close();
	}
	appendTaskHistory(paths, record("t-busy"));
	const back = readTaskHistory(paths);
	expect(
		back.some((row) => row.taskId === "t-busy"),
		`appends should resume after the lock is released, actual ${back.map((row) => row.taskId).join(",")}`,
	).toBeTruthy();
	for (const line of rawLines(paths))
		expect(
			JSON.parse(line).taskId,
			`the file must still be valid JSONL after release: ${line}`,
		).not.toBe(undefined);
});

// ---------------------------------------------------------------- F: independent lock path
it("close history: uses only the short paths.locks/task-history.sqlite lock and never touches the main state.sqlite", () => {
	const { paths } = freshProject("task-history-own-lock");
	appendTaskHistory(paths, record("t-own-lock"));
	expect(
		existsSync(join(paths.locks, HISTORY_LOCK_FILE)),
		`history writes should create their own lock file: ${join(paths.locks, HISTORY_LOCK_FILE)}`,
	).toBeTruthy();
	expect(
		!existsSync(join(paths.locks, STATE_LOCK_FILE)),
		`history writes must never create or touch the main state lock: ${join(paths.locks, STATE_LOCK_FILE)}`,
	).toBeTruthy();
});

it("close history: another process holding the main state.sqlite (BEGIN EXCLUSIVE) does not stop a history append from persisting", () => {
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
			`a held main state lock must not affect history writes, yet it warned: ${messages.join(" | ")}`,
		).toBe(0);
		expect(
			elapsed,
			`a held main state lock must not block history writes (actual ${elapsed}ms means it still contends for state.sqlite)`,
		).toBeLessThan(100);
		const rows = historyLines(paths);
		expect(
			rows.length === 1 && rows[0]!.taskId === "t-under-state-lock",
			`the history should be persisted: ${rawLines(paths).join(" | ")}`,
		).toBeTruthy();
	} finally {
		stateHolder.exec("COMMIT");
		stateHolder.close();
	}
});

it("close history: holding the main state lock in this process does not deadlock a history write (the two locks never nest)", () => {
	const { paths } = freshProject("task-history-state-lock-local");
	const messages: string[] = [];
	withStateLock(paths, () => {
		appendTaskHistory(paths, record("t-inside-state-lock"), {
			onUnpersisted: (message) => messages.push(message),
		});
	});
	expect(
		messages.length,
		`writing history while holding the main state lock must not warn: ${messages.join(" | ")}`,
	).toBe(0);
	expect(
		historyLines(paths).some((row) => row.taskId === "t-inside-state-lock"),
		"history should still be writable while the main lock is held",
	).toBeTruthy();
});

// ---------------------------------------------------------------- G: non-lock I/O errors warn first, then throw
it("close history: a non-lock failure (EACCES) warns first then throws, with the taskId and errcode in the warning", () => {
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
		expect(thrown, "non-lock errors must keep throwing as before").not.toBe(undefined);
		expect(
			messages.length,
			`a non-lock error should warn exactly once, actual ${messages.length}`,
		).toBe(1);
		expect(
			messages[0]!.includes("t-eacces"),
			`the warning must include the taskId: ${messages[0]!}`,
		).toBeTruthy();
		expect(
			/\bnon-lock\b/.test(messages[0]!),
			`warning must name a non-lock cause: ${messages[0]!}`,
		).toBeTruthy();
		expect(
			/code=EACCES|errcode=/.test(messages[0]!),
			`the warning must include a distinguishable errcode/code: ${messages[0]!}`,
		).toBeTruthy();
		expect(
			messages[0]!.includes(paths.taskHistory),
			`the warning must include the file path: ${messages[0]!}`,
		).toBeTruthy();
	} finally {
		chmodSync(paths.taskHistory, 0o644);
	}
	// Appending still works once writability is restored (this round's failure left no dirty state).
	appendTaskHistory(paths, record("t-eacces-after"));
	expect(
		historyLines(paths).some((row) => row.taskId === "t-eacces-after"),
		"appends should resume once permissions are restored",
	).toBeTruthy();
});
// ---------------------------------------------------------------- E: a stale tmp from death/restart does no harm
it("close history: with a leftover *.tmp beside a 599-line main file, a re-run append only appends and never misreads", () => {
	const { paths } = freshProject("task-history-stale-tmp");
	// With a stale tmp next to the main file, a rerun appends only and never misreads.
	seedHistory(paths, 599);
	// Simulate the previous process dying before the compaction rename: the tmp holds entirely different records.
	const staleTmp = `${paths.taskHistory}.999999.tmp`;
	writeFileSync(
		staleTmp,
		`${JSON.stringify(record("ghost-0", { text: "ghost record" }))}\n`,
		"utf8",
	);
	appendTaskHistory(paths, record("t-fresh"));
	const rows = historyLines(paths);
	expect(rows.length, `599 lines should grow to 600, actual ${rows.length}`).toBe(
		600,
	);
	expect(
		rows[rows.length - 1]!.taskId,
		`the newest row should be last, actual ${rows[rows.length - 1]!.taskId}`,
	).toBe("t-fresh");
	const back = readTaskHistory(paths, 1_000);
	expect(
		!back.some((row) => row.taskId === "ghost-0"),
		"leftover tmp content must not be read back as history",
	).toBeTruthy();
	expect(back.length, `the read-back should be the 600 rows of the main file, actual ${back.length}`).toBe(600);
	expect(
		existsSync(staleTmp),
		"the leftover tmp is not part of this append and must not be deleted here (the cleanup flow owns it)",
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
			() => reject(new Error(`${label} did not finish within ${ms}ms (the test itself hung)`)),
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
 * Fixture with the real `OrdonRuntime` plus a stub pool. `pool.runTask` blocks the turn on an **explicit gate**,
 * keeping the task in the "running" state: only then can finishTask / stopWork really write the close history inside the lock-busy window.
 * Never poll `runtime.pending` — it shrinks only during the settlement after runTask returns, which is just spinning.
 */
interface RuntimeFixture {
	dir: string;
	paths: OrdonPaths;
	runtime: OrdonRuntimeInstance;
	warnings: string[];
	started: number;
	release: () => void;
}

const makeRuntime = (
	tag: string,
	hires: Parameters<typeof hireMembers>[2],
): RuntimeFixture => {
	const dir = mkdtempSync(join(tmpdir(), `ordon-hist-warn-${tag}-`));
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, hires);
	saveTeam(paths, team);

	const warnings: string[] = [];
	const runtime = new OrdonRuntime({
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
		return { status: "done", text: `${member} finished` };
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
			throw new Error(`waited over ${ms}ms for the task to start (started=${fixture.started})`);
		}
		await new Promise((r) => setTimeout(r, 5));
	}
};

/** Hold the history lock (a real SQLite exclusive lock) so the next `appendTaskHistory` exhausts its synchronous retry budget. */
const holdHistoryLock = (paths: OrdonPaths): (() => void) => {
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
	{ name: "m1", codename: "Marco", role: "manager", department: "core" },
	{ name: "w1", codename: "Ash", role: "worker", department: "core" },
];

// ------------------------------------------------- (1) close call site: warnings go through host.onWarning
it("close-history warning 1: when finishTask hits the retry budget on a busy lock, host.onWarning fires exactly once with the taskId", () =>
	withTimeout("close-history warning 1", async () => {
		const f = makeRuntime("finish", TEAM);
		try {
			f.runtime.start();
			const task = await f.runtime.createTask(
				"w1",
				"a task whose history write gets abandoned",
				"boss",
			);
			await waitForStart(f);
			const releaseLock = holdHistoryLock(f.paths);
			try {
				const res = await f.runtime.finishTask("boss", task.taskId, {
					outcome: "done",
					summary: "acceptance passed",
				});
				expect(
					res.ok,
					`closing itself must not be blocked by a history write failure: ${JSON.stringify(res)}`,
				).toBeTruthy();
			} finally {
				releaseLock();
			}
			const hits = f.warnings.filter((m) => m.includes(task.taskId));
			expect(
				hits.length,
				`an abandoned history write on close should warn exactly once via host.onWarning, actual ${hits.length}: ${f.warnings.join(" | ")}`,
			).toBe(1);
			expect(
				/Another Ordon process/.test(hits[0]!),
				`the warning must include the reason: ${hits[0]!}`,
			).toBeTruthy();
			expect(
				f.runtime.taskMetrics().some((m) => m.taskId === task.taskId),
				"a history failure does not affect close metrics",
			).toBeTruthy();
		} finally {
			f.release();
			await f.runtime.stopAndWait();
			rmSync(f.dir, { recursive: true, force: true });
		}
	}));

// ------------------------------------------------- (2) stop-work call site: warnings go through host.onWarning
it("close-history warning 2: when stopping a member and clearing the ledger hits the retry budget on a busy lock, host.onWarning fires exactly once with the taskId", () =>
	withTimeout("close-history warning 2", async () => {
		const f = makeRuntime("stop", TEAM);
		try {
			f.runtime.start();
			const task = await f.runtime.createTask(
				"w1",
				"stopping a member writes stop history",
				"boss",
			);
			await waitForStart(f);
			expect(
				f.runtime.assignedTasksOf("w1").length,
				"precondition: w1 should have one in-flight task",
			).toBe(1);
			const releaseLock = holdHistoryLock(f.paths);
			try {
				const res = await f.runtime.stopWork("Ash");
				expect(
					res.ok,
					`stopping a member must not be blocked by a history write failure: ${JSON.stringify(res)}`,
				).toBeTruthy();
			} finally {
				releaseLock();
			}
			const hits = f.warnings.filter((m) => m.includes(task.taskId));
			expect(
				hits.length,
				`an abandoned history write on stop should warn exactly once via host.onWarning, actual ${hits.length}: ${f.warnings.join(" | ")}`,
			).toBe(1);
			expect(
				/Another Ordon process/.test(hits[0]!),
				`the warning must include the reason: ${hits[0]!}`,
			).toBeTruthy();
			expect(
				!readTasks(f.paths).some((t) => t.taskId === task.taskId),
				"a history failure must not stop the ledger cleanup",
			).toBeTruthy();
		} finally {
			f.release();
			await f.runtime.stopAndWait();
			rmSync(f.dir, { recursive: true, force: true });
		}
	}));

// ------------------------------------------------- (3) neither call site falls back to console.warn any more
it("close-history warning 3: with a host wired in it never falls back to console.warn (one failure, one warning)", () =>
	withTimeout("close-history warning 3", async () => {
		const f = makeRuntime("no-fallback", TEAM);
		const consoleHits: string[] = [];
		const realWarn = console.warn;
		console.warn = (m) => consoleHits.push(String(m));
		try {
			f.runtime.start();
			const task = await f.runtime.createTask(
				"w1",
				"there should be exactly one UI warning",
				"boss",
			);
			await waitForStart(f);
			const releaseLock = holdHistoryLock(f.paths);
			try {
				await f.runtime.finishTask("boss", task.taskId, {
					outcome: "done",
					summary: "acceptance",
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
				`with a host wired in console.warn must not fire: ${stderr.join(" | ")}`,
			).toBe(0);
			expect(ui.length, `the UI should still show exactly one: ${ui.join(" | ")}`).toBe(1);
		}
	}));

// ------------------------------------------------- (4) parent directory not creatable: must warn first, then throw
it("close history: when the history parent cannot be created (ENOTDIR) it warns first and then throws instead of dropping silently", () => {
	const { dir, paths } = freshProject("task-history-enotdir");
	// Some parent level is a regular file -> `mkdirSync(dirname(taskHistory))` throws ENOTDIR.
	// The lock directory is placed elsewhere (the history lock is independent of the history directory), ensuring the failure really happens in the mkdir inside the lock callback
	// and not earlier while acquiring the lock: the old implementation had this mkdir outside the lock and outside the try, so it went straight to a silent catch.
	const blocker = join(dir, "not-a-dir");
	writeFileSync(blocker, "placeholder", "utf8");
	const historyPaths = {
		...paths,
		locks: join(dir, "history-locks"),
		taskHistory: join(blocker, "ordon", "task-history.jsonl"),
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

	expect(caught, "an uncreatable parent must throw, never return silently").not.toBe(undefined);
	expect(
		caught?.code,
		`the error code should be ENOTDIR, actual ${caught?.code}: ${caught?.message}`,
	).toBe("ENOTDIR");
	expect(
		messages.length,
		`a non-lock failure must warn exactly once, actual ${messages.length}`,
	).toBe(1);
	expect(
		messages[0]!.includes("t-enotdir"),
		`the warning must include the taskId: ${messages[0]!}`,
	).toBeTruthy();
	expect(
		messages[0]!.includes("non-lock cause"),
		`warning must name a non-lock cause: ${messages[0]!}`,
	).toBeTruthy();
	expect(
		messages[0]!.includes("ENOTDIR"),
		`the warning must include the error code: ${messages[0]!}`,
	).toBeTruthy();
	expect(
		existsSync(join(dir, "history-locks", HISTORY_LOCK_FILE)),
		"the failure must happen inside the lock callback (history lock already taken)",
	).toBeTruthy();
});

it("close history: a file missing its trailing newline gets a separator first, and both lines parse cleanly", () => {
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
		`after appending without a trailing newline both records should be fully readable: ${JSON.stringify(rows.map((r) => r.taskId))}`,
	).toBeTruthy();
});

it("close history: while the ledger is briefly unreadable compaction is deferred conservatively, and the active parent chain survives after recovery", () => {
	const { paths } = freshProject("task-history-ledger-unreadable");
	const ledger = {
		version: 2,
		tasks: [{ taskId: "live-grandchild", target: "xu", parentTaskId: "t-m2" }],
	};
	writeFileSync(paths.tasks, JSON.stringify(ledger), "utf8");
	appendTaskHistory(paths, record("t-m2", { createdAt: 1, finishedAt: 2 }));
	// The ledger is briefly unreadable: nothing may be trimmed no matter how many appends happen meanwhile, or intermediate parent tasks referenced by an active parent chain would be deleted for good
	writeFileSync(paths.tasks, "{ unreadable", "utf8");
	const fillers = Array.from({ length: TASK_HISTORY_COMPACT_THRESHOLD - 1 }, (_, i) =>
		JSON.stringify(record(`t-fill-${i}`)),
	);
	writeFileSync(
		paths.taskHistory,
		`${JSON.stringify(record("t-m2", { createdAt: 1, finishedAt: 2 }))}\n${fillers.join("\n")}\n`,
		"utf8",
	);
	appendTaskHistory(paths, record(`t-fill-${TASK_HISTORY_COMPACT_THRESHOLD - 1}`));
	const rolled = historyLines(paths);
	expect(
		rolled.length,
		`no compaction while the ledger is unreadable (${TASK_HISTORY_COMPACT_THRESHOLD + 1} lines should remain, actual ${rolled.length})`,
	).toBe(TASK_HISTORY_COMPACT_THRESHOLD + 1);
	expect(
		rolled.some((r) => r.taskId === "t-m2"),
		"the middle parent must stay on disk while the ledger is unreadable",
	).toBeTruthy();
	// Compaction resumes on the next append once the ledger is readable again: M2, still referenced by an active parent chain, must survive
	writeFileSync(paths.tasks, JSON.stringify(ledger), "utf8");
	appendTaskHistory(paths, record("t-trigger"));
	const compacted = historyLines(paths);
	expect(
		compacted.length,
		`after recovery it should compact to the latest ${MAX_TASK_HISTORY} plus the protected parent, actual ${compacted.length}`,
	).toBe(MAX_TASK_HISTORY + 1);
	expect(
		!compacted.some((r) => r.taskId === "t-fill-0"),
		"after recovery ordinary history outside the window should still be cut (not skipped wholesale)",
	).toBeTruthy();
	expect(
		compacted.some((r) => r.taskId === "t-m2"),
		"a middle parent still referenced by the active chain must stay on disk after recovery",
	).toBeTruthy();
	const display = readTaskHistory(paths);
	expect(
		display.length === 200 && !display.some((r) => r.taskId === "t-m2"),
		"the display window stays the latest 200 and a full read must not change it",
	).toBeTruthy();
});

it("close history: when the parent chain spans the legacy file (team-root task-history.jsonl) compaction still keeps active ancestors", () => {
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
		...Array.from({ length: TASK_HISTORY_COMPACT_THRESHOLD }, (_, i) =>
			JSON.stringify(
				record(`fill-${i}`, { createdAt: 100 + i, finishedAt: 100 + i }),
			),
		),
	];
	writeFileSync(paths.taskHistory, `${rows.join("\n")}\n`, "utf8");
	appendTaskHistory(paths, record("t-trigger")); // crosses threshold -> triggers compaction
	const merged = readTaskHistoryAll(paths);
	const ids = new Set(merged.map((h) => h.taskId));
	expect(ids.has("t-m2"), "the middle parent in the legacy file must still be there").toBeTruthy();
	expect(
		ids.has("t-m1"),
		"ancestors in the legacy file must still be protected (the current implementation looks only at the current file and would cut them)",
	).toBeTruthy();
	expect(!ids.has("fill-0"), "ordinary history outside the window should still be cut").toBeTruthy();
	expect(
		historyLines(paths).length,
		`the current file should compact to ${MAX_TASK_HISTORY} window rows plus one cross-file protected row, actual ${historyLines(paths).length}`,
	).toBe(MAX_TASK_HISTORY + 1);
});

const RACE_CHILD_SOURCE = `
const { existsSync } = await import("node:fs");
const { writeFileSync } = await import("node:fs");
const { appendTaskHistory } = await import(process.env.HIST_MOD);
const { ordonPaths } = await import(process.env.HIST_PATHS);
const paths = ordonPaths(process.env.RACE_DIR);
const cell = new Int32Array(new SharedArrayBuffer(4));
while (!existsSync(process.env.RACE_GATE)) Atomics.wait(cell, 0, 0, 1);
appendTaskHistory(paths, {
	version: 1,
	taskId: "child-append",
	assigner: "chen",
	assignerLabel: "Chen Jian",
	target: "xu",
	targetLabel: "Xu He",
	department: "Repair",
	text: "cross-front-desk race append",
	outcome: "done",
	createdAt: 500,
	finishedAt: 600,
	durationMs: 100,
	closedBy: "chen",
	closedByLabel: "Chen Jian",
});
writeFileSync(process.env.RACE_MARKER, "done");
`;

it("close history: while another front desk holds the state lock committing, compaction skips this round and never cuts an active parent against a stale snapshot", async () => {
	const { dir, paths } = freshProject("task-history-state-race");
	const seedRows = [
		JSON.stringify(record("t-m1", { createdAt: 1, finishedAt: 2 })),
		...Array.from({ length: TASK_HISTORY_COMPACT_THRESHOLD - 2 }, (_, i) =>
			JSON.stringify(
				record(`fill-${i}`, { createdAt: 10 + i, finishedAt: 10 + i }),
			),
		),
	];
	writeFileSync(paths.taskHistory, `${seedRows.join("\n")}\n`, "utf8");
	appendTaskHistory(
		paths,
		record("t-m2", { createdAt: 3, finishedAt: 4, parentTaskId: "t-m1" }),
	); // threshold lines, not compacted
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
			else reject(new Error(`child process exited with code ${code}: ${err}`));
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
		expect(done, "the child did not finish append and compaction within the budget").toBeTruthy();
		const ledger = JSON.parse(readFileSync(paths.tasks, "utf8"));
		ledger.tasks.push({ taskId: "live-c", target: "xu", parentTaskId: "t-m2" });
		writeFileSync(paths.tasks, JSON.stringify(ledger), "utf8");
	});
	await child;
	const all = readTaskHistoryAll(paths);
	const ids = new Set(all.map((h) => h.taskId));
	expect(
		ids.has("t-m2"),
		"compaction elsewhere must not cut the middle parent a new task is about to chain onto",
	).toBeTruthy();
	expect(ids.has("t-m1"), "ancestors on the parent chain must not be cut against the stale ledger snapshot either").toBeTruthy();
	expect(
		historyLines(paths).length,
		`this round should skip compaction (${TASK_HISTORY_COMPACT_THRESHOLD + 1} lines kept), actual ${historyLines(paths).length}`,
	).toBe(TASK_HISTORY_COMPACT_THRESHOLD + 1);
	appendTaskHistory(paths, record("t-trigger")); // the next compaction after the lock is released: C is already in the ledger, so the parent chain must remain
	const after = new Set(readTaskHistoryAll(paths).map((h) => h.taskId));
	expect(
		after.has("t-m2") && after.has("t-m1"),
		"the next compaction must still keep the active chain",
	).toBeTruthy();
	expect(
		!after.has("fill-0"),
		"the next compaction should cut ordinary history outside the window normally",
	).toBeTruthy();
});

it("close history: a failed atomic rewrite must clean up half-written *.tmp files, and the success path leaves no residue", async () => {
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
		"replaceTaskHistoryAtomic should throw when a directory occupies the target",
	).toBeTruthy();
	const leftoversAfterFail = readdirSync(logsDir).filter((n) =>
		n.endsWith(".tmp"),
	);
	expect(
		leftoversAfterFail.length,
		`no *.tmp may remain after a rename failure: ${leftoversAfterFail.join(", ")}`,
	).toBe(0);

	// A normal file target -> overwritten successfully with no *.tmp left behind
	rmSync(paths.taskHistory, { recursive: true, force: true });
	replaceTaskHistoryAtomic(paths.taskHistory, '{"taskId":"t-ok"}\n');
	expect(
		readFileSync(paths.taskHistory, "utf8"),
		"the success path should write the whole content atomically",
	).toBe('{"taskId":"t-ok"}\n');
	const leftoversAfterOk = readdirSync(logsDir).filter((n) =>
		n.endsWith(".tmp"),
	);
	expect(
		leftoversAfterOk.length,
		`the success path must leave no *.tmp either: ${leftoversAfterOk.join(", ")}`,
	).toBe(0);
});

it("close history: a first line carrying a BOM still parses (bytes untouched), and compaction keeps row order and first-line content", () => {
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
		"precondition: the first byte must be a BOM",
	).toBeTruthy();
	const readBelow = readTaskHistoryAll(below.paths);
	expect(
		readBelow.length,
		`both lines must be readable with a BOM on the first: ${JSON.stringify(readBelow.map((row) => row.taskId))}`,
	).toBe(2);
	expect(
		readBelow[0]!.taskId,
		`the first line must not be lost to the BOM: ${JSON.stringify(readBelow)}`,
	).toBe("t-bom-first");
	appendTaskHistory(below.paths, record("t-bom-third"));
	expect(
		readFileSync(below.paths.taskHistory, "utf8").startsWith("\uFEFF"),
		"without triggering compaction the file bytes must be untouched (BOM stays)",
	).toBeTruthy();
	expect(readTaskHistoryAll(below.paths).length, "all three lines should be readable after the append").toBe(
		3,
	);

	// Crossing the compaction threshold: the compaction rewrite keeps only the latest MAX_TASK_HISTORY, so a first-line BOM treated as a bad line would disappear for good.
	const above = freshProject("history-bom-compact");
	ensureDirs(above.paths);
	mkdirSync(dirname(above.paths.taskHistory), { recursive: true });
	const rows = [record("t-bom-head")];
	for (let i = 0; i < TASK_HISTORY_COMPACT_THRESHOLD - 1; i += 1) rows.push(record(`t-bom-h${i}`));
	writeFileSync(
		above.paths.taskHistory,
		`\uFEFF${rows.map((row) => JSON.stringify(row)).join("\n")}\n`,
		"utf8",
	);
	const allAbove = readTaskHistoryAll(above.paths);
	expect(
		allAbove.length,
		`all ${TASK_HISTORY_COMPACT_THRESHOLD} lines must be readable before compaction (BOM first line included): ${allAbove.length}`,
	).toBe(TASK_HISTORY_COMPACT_THRESHOLD);
	expect(
		allAbove[0]!.taskId,
		`the BOM first line must come first: ${allAbove[0]!.taskId}`,
	).toBe("t-bom-head");
	appendTaskHistory(above.paths, record("t-bom-new"));
	const after = readTaskHistoryAll(above.paths);
	expect(after.length, `compaction should keep the latest ${MAX_TASK_HISTORY}: ${after.length}`).toBe(MAX_TASK_HISTORY);
	expect(
		after[after.length - 1]!.taskId,
		`the newest must be last: ${after[after.length - 1]!.taskId}`,
	).toBe("t-bom-new");
	// threshold+1 lines keep the last MAX_TASK_HISTORY: from index (threshold - MAX_TASK_HISTORY) on, order preserved line by line.
	const firstKeptH = TASK_HISTORY_COMPACT_THRESHOLD - MAX_TASK_HISTORY;
	expect(
		after[0]!.taskId,
		`the first line after compaction should be t-bom-h${firstKeptH}: ${after[0]!.taskId}`,
	).toBe(`t-bom-h${firstKeptH}`);
	const expected = [`t-bom-h${firstKeptH}`];
	for (let i = firstKeptH + 1; i < TASK_HISTORY_COMPACT_THRESHOLD - 1; i += 1) expected.push(`t-bom-h${i}`);
	expected.push("t-bom-new");
	expect(
		JSON.stringify(after.map((row) => row.taskId)),
		`row order must be strictly preserved after compaction: ${JSON.stringify(after.map((row) => row.taskId))}`,
	).toBe(JSON.stringify(expected));
});

it("close history: three processes appending 5 records each lose no line, never emit a half or corrupt line, and end with a clean newline", async () => {
	// Covers the multi-process side of (c): appends and threshold compaction both sit under the `task-history.sqlite` short lock, so cross-process runs must not eat each other's rows.
	const fixture = freshProject("history-cross-process-append");
	ensureDirs(fixture.paths);
	mkdirSync(dirname(fixture.paths.taskHistory), { recursive: true });
	const probe = `const [root, prefix, count] = process.argv.slice(2);
const { ordonPaths } = await import(process.env.HIST_PATHS);
const { appendTaskHistory } = await import(process.env.HIST_MOD);
const paths = ordonPaths(root);
for (let i = 0; i < Number(count); i += 1) {
	appendTaskHistory(paths, {
		version: 1,
		taskId: prefix + "-" + i,
		assigner: "boss",
		assignerLabel: "boss",
		target: "w1",
		targetLabel: "w1",
		department: "Research",
		text: prefix + "-" + i + " close",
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
			"the child did not exit within 40s (history append deadlock or child leak)",
		).toBeTruthy();
	}
	expect(
		Array.isArray(exits) && exits.every((code) => code === 0),
		`every child process must exit successfully: ${JSON.stringify(exits)}`,
	).toBeTruthy();
	const raw = readFileSync(fixture.paths.taskHistory, "utf8");
	expect(raw.endsWith("\n"), "the history file must end with a newline after appends").toBeTruthy();
	const lines = raw.split("\n").filter((line) => line.length > 0);
	expect(
		lines.length,
		`three processes total ${count * prefixes.length} rows, actual ${lines.length} (lost or half-written lines)`,
	).toBe(count * prefixes.length);
	for (const line of lines) {
		let row;
		try {
			row = JSON.parse(line);
		} catch {
			expect(false, `unparsable half or corrupt line in the history file: ${line}`).toBeTruthy();
		}
		expect(
			typeof row.taskId === "string" && row.taskId.length > 0,
			`every line must carry a taskId: ${line}`,
		).toBeTruthy();
	}
	const ids = lines.map((line) => JSON.parse(line).taskId);
	for (const prefix of prefixes) {
		const own = ids.filter((taskId) => taskId.startsWith(`${prefix}-`));
		expect(
			own.length,
			`process ${prefix}'s ${count} rows must all be present: ${JSON.stringify(own)}`,
		).toBe(count);
	}
	expect(new Set(ids).size, `no duplicate rows may appear: ${JSON.stringify(ids)}`).toBe(
		ids.length,
	);
	// The front desk reads back the same view: the same 15 entries, in the same order as the file.
	const all = readTaskHistoryAll(fixture.paths);
	expect(
		all.length,
		`the read-back count must be ${count * prefixes.length}: ${all.length}`,
	).toBe(count * prefixes.length);
	expect(
		JSON.stringify(all.map((row) => row.taskId)),
		`the read-back order must match the file: ${JSON.stringify(all.map((row) => row.taskId))}`,
	).toBe(JSON.stringify(ids));
});

it("history newline scan: threshold is inclusive and crossing it stops early without reading later chunks", () => {
	const { paths } = freshProject("task-history-scan-threshold");
	writeFileSync(paths.taskHistory, "line\n".repeat(5), "utf8");
	expect(countHistoryNewlines(paths.taskHistory, 5), "exactly-at-threshold must still count the file").toBe(5);
	expect(countHistoryNewlines(paths.taskHistory, 4), "crossing the threshold reports the chunk total").toBe(5);

	// Sparse first chunk (one newline at its last byte) plus 100 newlines in the next chunk.
	writeFileSync(paths.taskHistory, `${"a".repeat(65_535)}\n${"\n".repeat(100)}`, "utf8");
	expect(countHistoryNewlines(paths.taskHistory, 0), "crossing the threshold must return after the first 64KB chunk").toBe(1);
	expect(countHistoryNewlines(paths.taskHistory, 1), "threshold equal to the first-chunk count must continue scanning").toBe(101);

	// Dense newline chunk: the byte-scan path still counts exactly and honors early stop at the chunk ceiling.
	writeFileSync(paths.taskHistory, "\n".repeat(100_000), "utf8");
	expect(countHistoryNewlines(paths.taskHistory, 100_000), "dense blank-line file must count every newline").toBe(
		100_000,
	);
	expect(countHistoryNewlines(paths.taskHistory, 10), "dense blank-line file must stop after the first 64KB chunk").toBe(
		64 * 1024,
	);
});

it("history newline scan: counts the partial tail chunk and ignores stale bytes past the read length", () => {
	const { paths } = freshProject("task-history-scan-chunk-boundary");
	// First chunk ends with two newlines (the reused chunk buffer now holds them near its end); the 10-byte tail has none.
	writeFileSync(paths.taskHistory, `${"x".repeat(64 * 1024 - 2)}\n\n${"y".repeat(10)}`, "utf8");
	expect(
		countHistoryNewlines(paths.taskHistory, 10),
		"a short tail read must not count newlines left in the reused 64KB buffer past its bytes",
	).toBe(2);

	// Newlines only in the partial tail chunk are counted, including crossing the threshold there.
	writeFileSync(paths.taskHistory, `${"x".repeat(64 * 1024)}\n\n\n`, "utf8");
	expect(countHistoryNewlines(paths.taskHistory, 10), "newlines in the partial tail chunk must be counted").toBe(3);
	expect(countHistoryNewlines(paths.taskHistory, 2), "threshold crossing inside the partial tail chunk must be reported").toBe(3);
});
