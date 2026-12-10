/**
 * Domain B (`task-ledger-persist`): restart recovery, queueing and dir claiming.
 *
 * Split out of the former `scripts/unit/task-ledger-persist.mjs`; case titles are preserved verbatim.
 * Shared fixtures live in `_ledger-fixture.ts`, cross-process probes in `_ledger-probes/*.probe.ts`.
 */

import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { reportFile } from "../../src/project/paths.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import * as journal from "../../src/workflow/task-journal.ts";
import {
	readTaskLedger,
	writeTaskLedger,
} from "../../src/workflow/task-store.ts";
import { freshProject } from "../helpers/fixture.ts";
import {
	breakLedgerWrite,
	buildTeam,
	doneOutcome,
	expectDefined,
	failedOutcome,
	freshGitProject,
	mustGet,
	runOf,
	runtimeInternals,
	seedLedger,
	statIsDir,
	stubPool,
	tasksInternals,
} from "./_ledger-fixture.ts";

it("task-ledger-persist/E33-窗口返工给首跑 run 补 priorReportKey：带 reworkPrompt 的行报告一落地即已结算，重启不再误恢复", async () => {
	const fixture = freshGitProject("ledger-window-prior-key");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-window-prior-key",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const roundEntered = Promise.withResolvers();
	rt.pool.runTask = async () => {
		roundEntered.resolve();
		throw new Error("E33 只验证窗口 merge，不跑完这一轮");
	};
	let taskId: string;
	try {
		const created = await rt.createTask("w1", "首轮任务：窗口里被追加指令");
		taskId = created.taskId;
		await roundEntered.promise;
		const runBefore = readTaskLedger(fixture.paths).get(taskId)?.run;
		expect(
			runBefore && runBefore.priorReportKey === undefined,
			`前置：首跑 run 不带 priorReportKey：${JSON.stringify(runBefore)}`,
		).toBeTruthy();
		// Execution-time window: `prepareTaskWorkspace` has already set started, `pending.dirReady` is not set yet (the real entry takes R5 merge at this point).
		const livePending = expectDefined(
			rt.pending.get(taskId),
			"前置：livePending 必须存在",
		);
		expect(livePending?.started, "前置：回合必须已在跑").not.toBe(undefined);
		livePending.dirReady = false;
		const talk = await rt.reworkTask(
			"boss",
			taskId,
			`窗口里的追加：${taskId} 补一句`,
		);
		expect(talk.ok, `窗口内追加必须成功：${JSON.stringify(talk)}`).toBeTruthy();
		const afterTalk = readTaskLedger(fixture.paths).get(taskId);
		expect(
			afterTalk?.run?.reworkPrompt?.includes("补一句"),
			`窗口分支必须把正文落进 run.reworkPrompt（崩溃边界）：${JSON.stringify(afterTalk?.run)}`,
		).toBeTruthy();
		expect(
			typeof afterTalk?.run?.priorReportKey === "string" &&
				afterTalk.run.priorReportKey.length > 0,
			`窗口分支只补正文时也必须补上返工前的报告基线（缺它报告落地后也判永不结算）：${JSON.stringify(afterTalk?.run)}`,
		).toBeTruthy();
		// The report was published but the run was kept (in the real wrap-up `ownStarted`/session do not match, so run is not cleared; see `settleDeliveredReport`;
		// both cross-foreground registration and rows left by older versions take this rule).
		const member = expectDefined(rt.team.members.w1, "前置：member 必须存在");
		rt.delivery.deliverReport(member, {
			kind: "report",
			generation: member.generation ?? 1,
			escalate: false,
			reportKind: "done",
			taskId,
			text: "结论：按追加后的指令交付完成",
		});
		tasksInternals(rt.tasks).settleDeliveredReport({
			taskId,
			pending: { ...livePending, started: undefined },
			reportPath: reportFile(fixture.paths, taskId),
			startedAt: expectDefined(
				livePending.acceptedAt,
				"前置：pending 必须带 acceptedAt",
			),
			cleanupWarning: undefined,
		});
		const reportPath = reportFile(fixture.paths, taskId);
		expect(
			existsSync(reportPath),
			"前置：收尾必须把报告发布到盘上",
		).toBeTruthy();
		const settledRow = readTaskLedger(fixture.paths).get(taskId);
		expect(
			settledRow?.reportedDone,
			`前置：账本必须已交卷：${JSON.stringify(settledRow)}`,
		).toBe(true);
		expect(
			settledRow?.run?.reworkPrompt,
			"前置：收尾必须保留这次返工的 run 快照",
		).not.toBe(undefined);
		const settled = journal.isTaskReportSettled(fixture.paths, {
			taskId,
			reworkPrompt: expectDefined(
				settledRow?.run?.reworkPrompt,
				"前置：run 必须保留这次返工的正文",
			),
			priorReportKey: expectDefined(
				settledRow?.run?.priorReportKey,
				"前置：run 必须保留 priorReportKey",
			),
			acceptedAt: expectDefined(
				settledRow?.run?.acceptedAt,
				"前置：run 必须保留 acceptedAt",
			),
		});
		expect(
			settled,
			`报告落地后这一轮必须已结算（缺基线会永远判未结算 → 重启反复误恢复）：${JSON.stringify(settledRow?.run)}`,
		).toBe(true);
		expect(
			!journal.readTasks(fixture.paths).some((item) => item.taskId === taskId),
			"已结算的返工行不得再出现在待恢复快照里",
		).toBeTruthy();
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
	// Restart: settled rows must not be queued again by resumeTasks.
	const rt2 = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-window-prior-key",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt2);
	let reruns = 0;
	rt2.pool.runTask = async () => {
		reruns += 1;
		return doneOutcome("不应再跑");
	};
	try {
		const resumed = rt2.tasks.resumeTasks();
		expect(
			resumed === 0 && reruns === 0,
			`已交卷待验收的返工轮不得被误恢复：resumed=${resumed}, reruns=${reruns}`,
		).toBeTruthy();
	} finally {
		await rt2.stopAndWait();
		rt2.stop();
	}
});
it("task-ledger-persist/E34-旧版缺基线行按报告写入时间判定：前轮旧报告=未结算、本轮新报告=已结算，有基线两侧照旧", async () => {
	const fixture = freshProject("journal-legacy-settle");
	const taskId = "t-20261206132000-legacy-settle";
	const reportPath = reportFile(fixture.paths, taskId);
	mkdirSync(dirname(reportPath), { recursive: true });
	const base = { taskId, reworkPrompt: "[rework from boss]\n补一句" };
	try {
		// (1) No report: unsettled whether or not there is a baseline.
		expect(
			journal.isTaskReportSettled(fixture.paths, {
				...base,
				acceptedAt: Date.now(),
				started: { at: Date.now() },
			}),
			"没有报告文件时必须判未结算",
		).toBe(false);
		// (2) A previous round's old report (mtime earlier than this round's start): must judge unsettled even without a baseline, so recovery can rerun it.
		const oldAt = Date.now() - 60_000;
		writeFileSync(reportPath, "前轮旧报告", "utf8");
		utimesSync(reportPath, oldAt / 1000, oldAt / 1000);
		expect(
			journal.isTaskReportSettled(fixture.paths, {
				...base,
				acceptedAt: oldAt + 1_000,
				started: { at: oldAt + 2_000 },
			}),
			`缺基线且报告早于本轮起跑时必须判未结算：${JSON.stringify(journal.reportStatKey(reportPath))}`,
		).toBe(false);
		// (3) This round's new report (mtime later than this round's start): must judge settled even without a baseline, never restoring it by mistake.
		writeFileSync(reportPath, "本轮新报告", "utf8");
		const startedAt = Date.now() - 5_000;
		expect(
			journal.isTaskReportSettled(fixture.paths, {
				...base,
				acceptedAt: startedAt - 1_000,
				started: { at: startedAt },
			}),
			"缺基线但报告写于本轮起跑之后时必须判已结算",
		).toBe(true);
		// (4) With a baseline: existing semantics untouched — baseline equals current stat => unsettled; differs => settled.
		const currentKey = journal.reportStatKey(reportPath);
		expect(
			journal.isTaskReportSettled(fixture.paths, {
				...base,
				priorReportKey: currentKey,
				acceptedAt: 1,
				started: { at: 1 },
			}),
			"有基线且与当前报告一致时必须判未结算",
		).toBe(false);
		expect(
			journal.isTaskReportSettled(fixture.paths, {
				...base,
				priorReportKey: "0:0:0",
				acceptedAt: 1,
				started: { at: 1 },
			}),
			"有基线且报告已更新时必须判已结算",
		).toBe(true);
		// (5) Non-rework rows keep "a report exists means settled".
		expect(
			journal.isTaskReportSettled(fixture.paths, {
				taskId,
				acceptedAt: 1,
				started: { at: 1 },
			}),
			"非返工行报告存在即已结算",
		).toBe(true);
	} finally {
		rmSync(fixture.dir, { recursive: true, force: true });
	}
});
it("task-ledger-persist/E35a-窗口返工写盘失败（非 root/Windows）：回调跑过也不泄漏 pending 基线、账本零写入", async (ctx) => {
	// chmod cannot produce a real write failure on root / Windows: reuse this domain's I7 conditional skip; the success-path assertion stays in E35.
	if (process.platform === "win32")
		ctx.skip("Windows 下 chmod 不产生可移植的读失败");
	if (process.getuid?.() === 0) ctx.skip("root 下撤写权限不产生 EACCES");
	const fixture = freshGitProject("ledger-window-baseline-unpersisted");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-window-baseline-unpersisted",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const roundEntered = Promise.withResolvers();
	rt.pool.runTask = async (_name, _text, _timeout, signal) => {
		roundEntered.resolve();
		await new Promise((resolve) => {
			if (signal?.aborted) return resolve(undefined);
			signal?.addEventListener("abort", () => resolve(undefined), {
				once: true,
			});
		});
		return failedOutcome("cancelled");
	};
	const stewardDir = dirname(fixture.paths.tasks);
	let taskId: string;
	try {
		const created = await rt.createTask("w1", "窗口返工基线：写盘失败");
		taskId = created.taskId;
		await roundEntered.promise;
		const pending = expectDefined(
			rt.pending.get(taskId),
			"前置：pending 必须存在",
		);
		expect(pending?.started, "前置：回合必须已在跑").not.toBe(undefined);
		pending.dirReady = false;
		// Ledger write failed (steward root read-only): the callback ran once but nothing persisted, so the baseline on pending must not land in memory first
		// (otherwise retries/later snapshots would carry an unpersisted baseline into the next round and leak a "settled" credential).
		chmodSync(stewardDir, 0o555);
		try {
			const talk = await rt.reworkTask("boss", taskId, "写盘失败时打回");
			expect(
				!talk.ok,
				`写盘失败返工必须显式失败：${JSON.stringify(talk)}`,
			).toBeTruthy();
		} finally {
			chmodSync(stewardDir, 0o755);
		}
		expect(
			rt.pending.get(taskId)?.priorReportKey,
			`未落盘不得先污染活 pending 的基线：${JSON.stringify(rt.pending.get(taskId)?.priorReportKey)}`,
		).toBe(undefined);
		const failedRow = readTaskLedger(fixture.paths).get(taskId);
		expect(
			failedRow?.run?.priorReportKey,
			`账本不得有基线写入：${JSON.stringify(failedRow?.run)}`,
		).toBe(undefined);
		expect(
			failedRow?.run?.reworkPrompt,
			`账本不得有正文写入：${JSON.stringify(failedRow?.run)}`,
		).toBe(undefined);
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/E35-窗口返工补基线只认落盘：已有基线一字不动，成功落盘后 pending 继承同一基线", async () => {
	const fixture = freshGitProject("ledger-window-baseline-persist");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-window-baseline-persist",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const roundEntered = Promise.withResolvers();
	rt.pool.runTask = async (_name, _text, _timeout, signal) => {
		roundEntered.resolve();
		await new Promise((resolve) => {
			if (signal?.aborted) return resolve(undefined);
			signal?.addEventListener("abort", () => resolve(undefined), {
				once: true,
			});
		});
		return failedOutcome("cancelled");
	};
	let taskId;
	try {
		const created = await rt.createTask(
			"w1",
			"窗口返工基线：已有基线不动、缺基线后续继承",
		);
		taskId = created.taskId;
		await roundEntered.promise;
		const pending = expectDefined(
			rt.pending.get(taskId),
			"前置：pending 必须存在",
		);
		expect(pending?.started, "前置：回合必须已在跑").not.toBe(undefined);
		expectDefined(pending, "前置：pending 必须存在").dirReady = false;
		// (2) A baseline already exists (one on run and one on pending): after a successful rework it stays byte-identical.
		const ledger = readTaskLedger(fixture.paths);
		runOf(mustGet(ledger, taskId, "前置：ledger 必须存在")).priorReportKey =
			"k-keep";
		writeTaskLedger(fixture.paths, ledger);
		rt.tasks.reloadAssignedTasks();
		expectDefined(pending, "前置：pending 必须存在").priorReportKey = "k-keep";
		const keep = await rt.reworkTask(
			"boss",
			taskId,
			`已有基线：${taskId} 再补一句`,
		);
		expect(
			keep.ok,
			`已有基线的窗口返工必须成功：${JSON.stringify(keep)}`,
		).toBeTruthy();
		const keptRow = readTaskLedger(fixture.paths).get(taskId);
		expect(
			keptRow?.run?.priorReportKey,
			`已有基线必须一字不动：${JSON.stringify(keptRow?.run)}`,
		).toBe("k-keep");
		expect(
			expectDefined(pending, "前置：pending 必须存在").priorReportKey,
			`pending 已有基线必须一字不动：${expectDefined(pending, "前置：pending 必须存在").priorReportKey}`,
		).toBe("k-keep");

		// (3) Success path without a baseline: after persisting, pending inherits the ledger's copy (same value, no writing each their own).
		const ledger2 = readTaskLedger(fixture.paths);
		delete runOf(mustGet(ledger2, taskId, "前置：ledger2 必须存在"))
			.priorReportKey;
		writeTaskLedger(fixture.paths, ledger2);
		rt.tasks.reloadAssignedTasks();
		delete expectDefined(pending, "前置：pending 必须存在").priorReportKey;
		const fresh = await rt.reworkTask("boss", taskId, `补基线：${taskId} 收尾`);
		expect(
			fresh.ok,
			`无基线的窗口返工必须成功：${JSON.stringify(fresh)}`,
		).toBeTruthy();
		const freshRow = expectDefined(
			readTaskLedger(fixture.paths).get(taskId),
			"前置：freshRow 必须存在",
		);
		expect(
			typeof freshRow?.run?.priorReportKey === "string" &&
				freshRow.run.priorReportKey.length > 0,
			`成功落盘后 run 必须带基线：${JSON.stringify(freshRow?.run)}`,
		).toBeTruthy();
		expect(
			expectDefined(pending, "前置：pending 必须存在").priorReportKey,
			`pending 只有在账本确认落盘后才继承同一基线：${JSON.stringify({ pending: pending.priorReportKey, run: runOf(freshRow).priorReportKey })}`,
		).toBe(runOf(freshRow).priorReportKey);
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/N1-非文件 report 不判结算：目录/符号链接占位保留恢复资格、可读普通文件才算结算证据", async () => {
	const fixture = freshProject("journal-nonfile-report");
	const taskId = "t-20261206133000-nonfile-report";
	const reportPath = reportFile(fixture.paths, taskId);
	mkdirSync(dirname(reportPath), { recursive: true });
	const startedAt = Date.now() - 5_000;
	const base = {
		taskId,
		reworkPrompt: "[rework from boss]\n补一句",
		acceptedAt: startedAt - 1_000,
		started: { at: startedAt },
	};
	const seededRec = {
		taskId,
		target: "w1",
		assigner: "boss",
		assignerLabel: "boss",
		text: "正文",
		state: "active",
		reportPath,
		createdAt: base.acceptedAt,
		generation: 1,
		run: {
			sessionId: "sess-nonfile-report",
			sender: "boss",
			generation: 1,
			acceptedAt: base.acceptedAt,
			started: { at: startedAt },
			reworkPrompt: base.reworkPrompt,
		},
	};
	try {
		// (1) The report path is occupied by a directory: directories also have ino/mtime/size, but they are never this round's settle report — judging them settled would restore and rerun by mistake.
		mkdirSync(reportPath);
		utimesSync(reportPath, Date.now() / 1000, Date.now() / 1000);
		expect(
			journal.reportStatKey(reportPath),
			`目录占位不得给报告签名：${JSON.stringify(journal.reportStatKey(reportPath))}`,
		).toBe("missing");
		expect(
			journal.isTaskReportSettled(fixture.paths, base),
			`缺基线 + 目录占位必须判未结算：${JSON.stringify(journal.reportStatKey(reportPath))}`,
		).toBe(false);
		seedLedger(fixture.paths, [seededRec]);
		expect(
			journal.readTasks(fixture.paths).some((task) => task.taskId === taskId),
			"目录占位行必须保留在 readTasks 里等恢复重结算/重跑",
		).toBeTruthy();
		// (2) A baseline (missing) plus a directory placeholder: both sides must be "missing", never compared into an "updated report".
		expect(
			journal.isTaskReportSettled(fixture.paths, {
				...base,
				priorReportKey: "missing",
			}),
			`有基线(missing) + 目录占位必须判未结算：${JSON.stringify(journal.reportStatKey(reportPath))}`,
		).toBe(false);
		// (3) The same path replaced by a readable regular file written after the start: only this counts as this round's settle evidence, and the ledger row is collected.
		rmSync(reportPath, { recursive: true, force: true });
		writeFileSync(reportPath, "本轮报告", "utf8");
		const currentKey = journal.reportStatKey(reportPath);
		expect(currentKey, "可读普通文件必须给 stat 签名").not.toBe("missing");
		expect(
			journal.isTaskReportSettled(fixture.paths, base),
			"可读普通文件写于本轮起跑之后必须判结算",
		).toBe(true);
		expect(
			!journal.readTasks(fixture.paths).some((task) => task.taskId === taskId),
			"已结算行必须从 readTasks 收掉",
		).toBeTruthy();
		// (4) With a baseline on both sides: equal to the current regular file's stat => unsettled; replaced by a new regular file => settled.
		expect(
			journal.isTaskReportSettled(fixture.paths, {
				...base,
				priorReportKey: currentKey,
			}),
			"有基线(旧文件)且报告未更新时必须判未结算",
		).toBe(false);
		writeFileSync(reportPath, "返工后的新报告", "utf8");
		expect(
			journal.isTaskReportSettled(fixture.paths, {
				...base,
				priorReportKey: currentKey,
			}),
			"有基线(旧文件) + 换新普通文件必须判结算",
		).toBe(true);
		// (5) A symlink pointing at a regular file: the link itself is not a report file (reports are written by writeFile+renameSync as regular files).
		const realReport = join(fixture.dir, "real-report-target.md");
		writeFileSync(realReport, "链接目标的报告", "utf8");
		rmSync(reportPath, { force: true });
		symlinkSync(realReport, reportPath);
		expect(
			journal.reportStatKey(reportPath),
			`符号链接不得给报告签名：${JSON.stringify(journal.reportStatKey(reportPath))}`,
		).toBe("missing");
		expect(
			journal.isTaskReportSettled(fixture.paths, base),
			"符号链接占位必须判未结算（保留恢复资格）",
		).toBe(false);
		expect(
			journal.isTaskReportSettled(fixture.paths, {
				...base,
				priorReportKey: "missing",
			}),
			"有基线(missing) + 符号链接占位必须判未结算",
		).toBe(false);
		// (6) Non-rework rows likewise only accept regular files: a directory/link placeholder is not a report and must not cost it its recovery eligibility.
		rmSync(reportPath, { force: true });
		mkdirSync(reportPath);
		expect(
			journal.isTaskReportSettled(fixture.paths, {
				taskId,
				acceptedAt: base.acceptedAt,
			}),
			"非返工行遇到目录占位也必须判未结算",
		).toBe(false);
	} finally {
		rmSync(fixture.dir, { recursive: true, force: true });
	}
});
it("task-ledger-persist/N2-结算判定只用一次 lstat 快照：存在性证据与 key/mtime 同源，不再二次 stat", async () => {
	const fixture = freshProject("journal-single-snapshot");
	const taskId = "t-20261206134000-single-snapshot";
	const reportPath = reportFile(fixture.paths, taskId);
	mkdirSync(dirname(reportPath), { recursive: true });
	const startedAt = Date.now() - 5_000;
	const base = {
		taskId,
		reworkPrompt: "[rework from boss]\n补一句",
		acceptedAt: startedAt - 1_000,
		started: { at: startedAt },
	};
	try {
		// (1) A directory placeholder has no snapshot: when the judging entry cannot obtain "regular file" evidence it is directly unsettled and never goes on to compute the key.
		mkdirSync(reportPath);
		expect(journal.reportSnapshot(reportPath), "目录占位不得产出报告快照").toBe(
			undefined,
		);
		expect(journal.reportStatKey(reportPath), "目录占位不得给报告签名").toBe(
			"missing",
		);
		// (2) A regular file: one snapshot serves as evidence and yields key/mtime, with the key sourced identically to reportStatKey.
		rmSync(reportPath, { recursive: true, force: true });
		writeFileSync(reportPath, "本轮报告", "utf8");
		const snap = expectDefined(
			journal.reportSnapshot(reportPath),
			"前置：snap 必须存在",
		);
		expect(
			snap !== undefined &&
				typeof snap.key === "string" &&
				typeof snap.mtimeMs === "number",
			`普通文件必须产出快照：${JSON.stringify(snap)}`,
		).toBeTruthy();
		expect(snap.key, "key 必须与快照同源，不能第二次 stat 得出").toBe(
			journal.reportStatKey(reportPath),
		);
		expect(snap.mtimeMs, "快照 mtime 必须是这份文件自己的").toBeGreaterThan(
			startedAt,
		);
		// (3) Judging and snapshot are consistent: taking the snapshot's key as the baseline => unsettled; using an old baseline => settled.
		expect(
			journal.isTaskReportSettled(fixture.paths, {
				...base,
				priorReportKey: snap.key,
			}),
			"快照 key 作基线时必须判未结算",
		).toBe(false);
		expect(
			journal.isTaskReportSettled(fixture.paths, {
				...base,
				priorReportKey: "0:0:0",
			}),
			"旧基线 + 快照证明有新报告时必须判结算",
		).toBe(true);
	} finally {
		rmSync(fixture.dir, { recursive: true, force: true });
	}
});
it("task-ledger-persist/H2-交卷先发布报告再清 run：账本写失败时保留 run，重启按新报告自愈", async () => {
	const fixture = freshProject("ledger-report-reconcile");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-report-reconcile",
			deliverToBoss: () => {},
			onWarning: () => {},
		}),
	);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setContext = async () => {};
	let abort: (() => void) | undefined;
	const entered = Promise.withResolvers();
	rt.pool.runTask = async (_name, _prompt, _timeout, signal) => {
		entered.resolve();
		return new Promise((resolve) => {
			abort = () => resolve({ status: "failed", text: "aborted" });
			signal?.addEventListener("abort", abort, { once: true });
		});
	};
	try {
		const task = await rt.createTask("w1", "报告发布窗口");
		await entered.promise;
		const pending = expectDefined(
			rt.pending.get(task.taskId),
			"前置：pending 必须存在",
		);
		expect(
			pending?.started,
			`前置：任务必须有在途 run：${JSON.stringify(pending?.started)}`,
		).toBeTruthy();
		rt.tasks.mutateAssignedTasks((tasks, markDirty) => {
			const rec = expectDefined(tasks.get(task.taskId), "前置：rec 必须存在");
			expect(rec, "前置：账本里必须有任务").toBeTruthy();
			rec.reportedDone = true;
			rec.lastReportText = "DELIVERY";
			markDirty();
			return true;
		});
		const reportPath = reportFile(fixture.paths, task.taskId);
		rmSync(reportPath, { force: true });
		const restore = breakLedgerWrite(fixture.paths);
		try {
			// Simulate a crash window: the report's rename succeeds first, then the ledger write fails (run not cleared).
			tasksInternals(rt.tasks).settleDeliveredReport({
				taskId: task.taskId,
				pending,
				reportPath,
				startedAt: expectDefined(pending.started, "前置：pending 必须存在").at,
				cleanupWarning: undefined,
			});
		} finally {
			restore();
		}
		expect(existsSync(reportPath), "报告必须先于清 run 发布").toBeTruthy();
		const still = readTaskLedger(fixture.paths).get(task.taskId);
		expect(still?.run, "账本写失败时必须保留 run，不能提前清空").toBeTruthy();

		// Restart: the report's mtime is later than this round's start, so pending_review must be filled in and the leftover run cleared.
		const resumed = rt.resumeTasks();
		expect(resumed, `已发布报告不应被误重投：${resumed}`).toBe(0);
		const healed = expectDefined(
			readTaskLedger(fixture.paths).get(task.taskId),
			"前置：healed 必须存在",
		);
		expect(
			healed?.state,
			`重启后必须自愈为 pending_review：${healed?.state}`,
		).toBe("pending_review");
		expect(
			!healed.run,
			`重启后必须清掉残留 run：${JSON.stringify(healed.run)}`,
		).toBeTruthy();
	} finally {
		abort?.();
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/H-new-报告落盘失败（报告路径被目录占位）不残留 *.tmp，成功路径仍写正式报告", async () => {
	const fixture = freshProject("ledger-report-tmp");
	buildTeam(fixture);
	let release: (() => void) | undefined;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	let gated = true;
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-report-tmp",
			deliverToBoss: () => {},
			onWarning: () => {},
		}),
	);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.runTask = async () => {
		if (gated) await gate;
		return doneOutcome("结论：交付完成");
	};
	const reportsDir = dirname(reportFile(fixture.paths, "probe"));
	const leftovers = () =>
		readdirSync(reportsDir).filter((name) => name.endsWith(".tmp"));
	try {
		// Scenario A: when the member delivers and publishes (settleTaskOutcome) the report path is occupied by a directory => rename fails
		const a = await rt.createTask("w1", "交卷发布失败场景");
		const reportA = reportFile(fixture.paths, a.taskId);
		rmSync(reportA, { force: true });
		mkdirSync(reportA, { recursive: true });
		gated = false;
		release?.();
		await rt.settlePending(3000);
		expect(
			existsSync(reportA) && statIsDir(reportA),
			"前置：报告路径仍应是占位目录",
		).toBeTruthy();
		expect(
			leftovers().length,
			`交卷发布失败后不得残留 *.tmp：${leftovers().join(", ")}`,
		).toBe(0);
		// Scenario B: the settle acceptance report (finishTask's afterWrite) likewise cleans up the tmp file
		const b = await rt.createTask("w2", "结单报告失败场景");
		await rt.settlePending(3000);
		const reportB = reportFile(fixture.paths, b.taskId);
		rmSync(reportB, { force: true });
		mkdirSync(reportB, { recursive: true });
		await rt.finishTask("boss", b.taskId, {
			outcome: "done",
			summary: "验收通过",
		});
		expect(statIsDir(reportB), "前置：结单报告路径仍应是占位目录").toBeTruthy();
		expect(
			leftovers().length,
			`结单报告落盘失败后不得残留 *.tmp：${leftovers().join(", ")}`,
		).toBe(0);
		// Scenario C: the success path behaves unchanged — the formal report is written normally with no tmp leftovers
		const c = await rt.createTask("w2", "成功路径对照");
		await rt.settlePending(3000);
		const reportC = reportFile(fixture.paths, c.taskId);
		const fin = await rt.finishTask("boss", c.taskId, {
			outcome: "done",
			summary: "成功路径验收",
		});
		expect(fin.ok, `成功路径结单必须成功：${JSON.stringify(fin)}`).toBeTruthy();
		expect(
			readFileSync(reportC, "utf8").includes("成功路径验收"),
			"成功路径必须写出正式报告且含验收结论",
		).toBeTruthy();
		expect(leftovers().length, "成功路径同样不得残留 *.tmp").toBe(0);
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
