import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
	assert,
	buildDir,
	check,
	ensureDirs,
	freshProject,
	freshRepo,
	hireMembers,
	load,
	loadTeam,
	StewardRuntime,
	saveTeam,
	skip,
	stewardPaths,
} from "./lib/context.mjs";

const { ProjectBusyError } = await load("project/lock.js");
const { readTaskLedger, readTaskLedgerState, writeTaskLedger, TaskLedgerUnpersistedError, TaskStore } =
	await load("workflow/task-store.js");
const { reportFile } = await load("project/paths.js");
const { appendTaskHistory } = await load("workflow/task-history.js");

/**
 * 返工起跑提示的正文判据：早期合并段随提示词带上，最新段由账本 `lastReworkText`（[TASKS]/`get_task`）承载；
 * 两处不许重复（`inPrompt !== inLedger`），且提示词必须指向最新契约。
 */
function reworkPromptReaches(prompt, row, body) {
	const inPrompt = prompt.includes(body);
	const inLedger = Boolean(row?.lastReworkText?.includes(body));
	return prompt.includes("get_task") && inPrompt !== inLedger;
}

/** 一条工单的共享夹具：w1 为本部门写者，m_fix 为它的部长。 */
function buildTeam({ paths, team }) {
	hireMembers(team, paths, [
		{ name: "m_fix", codename: "老周", role: "manager", department: "修复部" },
		{ name: "w1", codename: "阿岩", role: "worker", department: "修复部" },
		{ name: "w2", codename: "阿青", role: "worker", department: "修复部" },
	]);
	saveTeam(paths, team);
}

/** 直接按统一账本格式写两条他人工单，供「绝不丢别人的活」断言使用。 */
function seedLedger(paths, records) {
	const ledger = new Map();
	for (const rec of records) ledger.set(rec.taskId, rec);
	writeTaskLedger(paths, ledger);
}

// `seedLedger` 是**整表覆写**；追加场景（同一成员手里已有在跑的头单）必须用 `appendLedger`：
// 否则会把 `queueTask` 刚为该头单写下的行一并抹掉，后续那条回合就会因「账本上已没有该工单」被守卫拦掉。
function appendLedger(paths, records) {
	const ledger = readTaskLedger(paths);
	for (const rec of records) ledger.set(rec.taskId, rec);
	writeTaskLedger(paths, ledger);
}

function ledgerIds(paths) {
	return [...readTaskLedger(paths).keys()];
}

/** 读账本的原始字节：用 `Buffer.equals` 比较，`===` 比的是引用、永远为假。 */
function ledgerBytes(paths) {
	return existsSync(paths.tasks) ? readFileSync(paths.tasks) : undefined;
}

function sameBytes(a, b) {
	if (a === undefined || b === undefined) return a === b;
	return Buffer.isBuffer(a) && Buffer.isBuffer(b) ? a.equals(b) : false;
}

function sha256(file) {
	return createHash("sha256").update(readFileSync(file)).digest("hex");
}

/**
 * 造「真写盘失败」：`writeTaskLedger` 走 `writeJsonAtomic`，先写 `${path}.${pid}.tmp` 再 rename。
 * 先把 tmp 路径建成目录，写临时文件必 EISDIR/EACCES，而**读账本仍然正常** —— 这条才是写坏，
 * 换成把 `tasks.json` 变目录会先撞读坏（那是 E1 的场景）。
 */
function breakLedgerWrite(paths) {
	const tmp = `${paths.tasks}.${process.pid}.tmp`;
	rmSync(tmp, { force: true, recursive: true });
	mkdirSync(tmp, { recursive: true });
	return () => rmSync(tmp, { force: true, recursive: true });
}

/** 隔离返工需要真 worktree：一次性 git 仓库 + 与 `freshProject` 同形的 paths/team。 */
function freshGitProject(tag) {
	const dir = freshRepo(tag);
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	return { dir, paths, team: loadTeam(paths) };
}

/** 用不阻塞事件循环的假回复顶掉真实 rack，测试只关心账本路径。 */
function stubPool(runtime) {
	runtime.pool.say = async () => {};
	runtime.pool.insert = async () => "";
	runtime.pool.setContext = async () => {};
	runtime.pool.runTask = async () => ({ status: "done", text: "完成" });
}

/**
 * 另一进程用 `BEGIN EXCLUSIVE` 真正占住项目状态锁。
 *
 * 只有别的进程持锁才会让 `acquireProjectLock(timeout: 0)` 立刻抛 `ProjectBusyError`；
 * 同进程内直接 `acquireProjectLock` 也会抛，但如果本进程已经持有同名锁（`heldStateLocks`
 * 重入），`withStateLock` 会直接放行而根本不触发锁忙。子进程方式才覆盖真实跨前台竞争。
 */
async function holdLockElsewhere(paths) {
	const lockPath = join(paths.locks, "state.sqlite");
	// 子进程不跑 ensureDirs：锁目录得先由本进程建出来，否则 DatabaseSync 直接 ENOENT。
	mkdirSync(paths.locks, { recursive: true });
	const child = spawn(
		process.execPath,
		[
			"--input-type=module",
			"-e",
			`import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync(${JSON.stringify(lockPath)}, { timeout: 0 });
db.exec("BEGIN EXCLUSIVE");
process.stdout.write("held\\n");
process.on("SIGTERM", () => { try { db.close(); } catch {} process.exit(0); });
setInterval(() => {}, 1000);`,
		],
		{ stdio: ["ignore", "pipe", "pipe"] },
	);
	const held = await Promise.race([
		new Promise((resolve) => child.stdout.once("data", () => resolve(true))),
		new Promise((resolve) => child.once("error", () => resolve(false))),
		new Promise((resolve) => setTimeout(() => resolve(false), 5_000)),
	]);
	child.stdout.resume();
	child.stderr.resume();
	return {
		ok: held,
		release: async () => {
			if (child.exitCode === null && child.signalCode === null) {
				child.kill("SIGTERM");
				await new Promise((resolve) => child.once("exit", resolve));
			}
		},
	};
}

/** 锁忙快路径：重试预算归零，用例不必真等 500ms。 */
const NO_RETRY = { attempts: 0, intervalMs: 0 };

// ---------------------------------------------------------------- A. 正常路径

await check(
	"task-ledger-persist/A1-正常：无竞争时建单成功、盘与内存一致，且不产生任何未落盘告警",
	async () => {
		const fixture = freshProject("ledger-ok");
		buildTeam(fixture);
		const warnings = [];
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-ok",
			deliverToBoss: () => {},
			onWarning: (message) => warnings.push(message),
		});
		stubPool(rt);
		try {
			const created = await rt.createTask("w1", "正常建单");
			const taskId = created.taskId;
			assert(
				warnings.length === 0,
				`正常路径不得告警：${JSON.stringify(warnings)}`,
			);
			assert(
				ledgerIds(fixture.paths).includes(taskId),
				`盘上必须真写进这条：${JSON.stringify(ledgerIds(fixture.paths))}`,
			);
			assert(rt.assignedTasks.has(taskId), "内存账本必须与盘一致");
		} finally {
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

await check(
	"task-ledger-persist/A2-正常：锁释放后下一次调用自然成功，写盘成功前内存不前进",
	async () => {
		const fixture = freshProject("ledger-ok-retry");
		buildTeam(fixture);
		seedLedger(fixture.paths, [
			{
				taskId: "t-keep-normal",
				target: "w2",
				assigner: "boss",
				assignerLabel: "boss",
				text: "他人工单",
				state: "pending_review",
				reportPath: reportFile(fixture.paths, "t-keep-normal"),
				createdAt: 1,
				lastReportText: "他人工单的交卷正文",
				reportedDone: true,
			},
		]);
		const warnings = [];
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-ok-retry",
			deliverToBoss: () => {},
			onWarning: (message) => warnings.push(message),
		});
		stubPool(rt);
		const lock = await holdLockElsewhere(fixture.paths);
		assert(lock.ok, "前置：子进程必须真的占住项目锁（否则本用例什么也没测到）");
		try {
			// 非 strict 的 mutate 在锁忙时降级（回调不执行、盘不动、内存不动）。
			let ran = 0;
			const degraded = rt.tasks.mutateAssignedTasks(
				(tasks, markDirty) => {
					ran += 1;
					tasks.set("t-should-not-appear", {
						taskId: "t-should-not-appear",
						target: "w1",
						assigner: "boss",
						assignerLabel: "boss",
						text: "锁忙时不该落地的变更",
						state: "active",
						reportPath: reportFile(fixture.paths, "t-should-not-appear"),
						createdAt: 2,
					});
					markDirty();
					return "applied";
				},
				{ retry: NO_RETRY },
			);
			assert(
				degraded.applied === false,
				`锁忙降级必须显式返回 applied:false：${JSON.stringify(degraded)}`,
			);
			assert(
				degraded.reason === "busy",
				`锁忙降级原因必须是 busy：${JSON.stringify(degraded)}`,
			);
			assert(ran === 0, `锁忙降级时回调不得执行（实际执行 ${ran} 次）`);
			assert(
				!rt.assignedTasks.has("t-should-not-appear"),
				"锁忙时内存也不得前进（否则就是幽灵任务）",
			);
			assert(
				!ledgerIds(fixture.paths).includes("t-should-not-appear"),
				"锁忙时盘上也不得有这条",
			);
			assert(
				warnings.some((text) => text.includes("未落盘")),
				`锁忙必须告警「未落盘」：${JSON.stringify(warnings)}`,
			);
			// 他人工单逐字段仍在（写盘失败/锁忙都不得整份覆盖别人的账本）。
			const keep = readTaskLedger(fixture.paths).get("t-keep-normal");
			assert(
				keep?.lastReportText === "他人工单的交卷正文",
				`他人工单正文必须原样：${JSON.stringify(keep)}`,
			);
		} finally {
			await lock.release();
		}
		// 锁释放后同一次变更真正落盘。
		const now = rt.tasks.mutateAssignedTasks(
			(tasks, markDirty) => {
				tasks.set("t-now-applied", {
					taskId: "t-now-applied",
					target: "w1",
					assigner: "boss",
					assignerLabel: "boss",
					text: "锁释放后落地",
					state: "active",
					reportPath: reportFile(fixture.paths, "t-now-applied"),
					createdAt: 3,
				});
				markDirty();
				return "applied";
			},
			{ retry: NO_RETRY },
		);
		assert(
			now.applied === true,
			`锁释放后必须真的执行回调并落盘：${JSON.stringify(now)}`,
		);
		assert(
			now.applied === true && now.value === "applied",
			`成功分支必须带回回调结果：${JSON.stringify(now)}`,
		);
		assert(
			ledgerIds(fixture.paths).includes("t-now-applied"),
			"锁释放后该变更必须写进盘",
		);
		assert(
			ledgerIds(fixture.paths).includes("t-keep-normal"),
			"他人工单不得被整份覆盖掉",
		);
		rt.stop();
	},
);

// ---------------------------------------------------------------- B. 真实入口：建单 strict

await check(
	"task-ledger-persist/B1-锁忙建单：createTask 抛可重试错误，盘上无该 id、内存无残留、无 pending/worktree 泄漏",
	async () => {
		const fixture = freshProject("ledger-create-busy");
		buildTeam(fixture);
		const warnings = [];
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-create-busy",
			deliverToBoss: () => {},
			onWarning: (message) => warnings.push(message),
		});
		stubPool(rt);
		const lock = await holdLockElsewhere(fixture.paths);
		assert(lock.ok, "前置：子进程必须真的占住项目锁");
		const before = ledgerBytes(fixture.paths);
		const taskId = "t-20261203120000-create-busy";
		try {
			let error;
			try {
				await rt.createTask("w1", "锁忙建单", "boss", undefined, undefined);
			} catch (caught) {
				error = caught;
			}
			assert(
				error !== undefined,
				"锁忙时建单必须失败（不能返回成功回执掩盖没落盘）",
			);
			assert(
				error instanceof TaskLedgerUnpersistedError,
				`建单必须抛可重试的账本错误：${error?.name}: ${error?.message}`,
			);
			assert(error.reason === "busy", `原因应为锁忙：${error.reason}`);
			assert(
				error.message.includes("未落盘") && error.message.includes("稍后重试"),
				`文案要写清未落盘与可重试：${error.message}`,
			);
			assert(
				error.cause instanceof ProjectBusyError,
				`必须保留 ProjectBusyError 作为 cause：${error.cause}`,
			);
			assert(
				!ledgerIds(fixture.paths).includes(taskId),
				"盘上不得出现该 taskId",
			);
			assert(ledgerBytes(fixture.paths) === before, "盘上账本必须逐字节不变");
			assert(
				rt.pending.size === 0,
				`不得留下 pending 残留：${JSON.stringify([...rt.pending.keys()])}`,
			);
			assert(
				rt.taskPromises.size === 0 && rt.taskQueues.size === 0,
				"不得留下回合/队列残留",
			);
			assert(
				rt.assignedTasks.size === 0,
				`内存账本不得留下这条：${JSON.stringify([...rt.assignedTasks.keys()])}`,
			);
		} finally {
			await lock.release();
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

// ---------------------------------------------------------------- C. 真实入口：结单

await check(
	"task-ledger-persist/C1-锁忙结单：finishTask 不谎报 done，盘上行仍在、内存一致，释放后重试成功",
	async () => {
		const fixture = freshProject("ledger-finish-busy");
		buildTeam(fixture);
		const warnings = [];
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-finish-busy",
			deliverToBoss: () => {},
			onWarning: (message) => warnings.push(message),
		});
		rt.pool.say = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.runTask = async () => ({ status: "done", text: "初稿" });
		const taskId = "t-20261203120000-finish-busy";
		try {
			await rt.insert("w1", "结单锁忙", { taskId });
			await rt.settlePending(3000);
			const lock = await holdLockElsewhere(fixture.paths);
			assert(lock.ok, "前置：子进程必须真的占住项目锁");
			try {
				const res = await rt.finishTask("boss", taskId, {
					outcome: "done",
					summary: "锁忙时的验收",
				});
				assert(!res.ok, `锁忙时结单不得报成功：${JSON.stringify(res)}`);
				assert(
					!(res.outcome === "done" && res.ok),
					`不得返回 done 成功语义：${JSON.stringify(res)}`,
				);
				assert(
					res.message.includes("未落盘"),
					`失败文案要写清未落盘：${res.message}`,
				);
				assert(
					warnings.some((text) => text.includes("未落盘")),
					`结单失败必须同时告警：${JSON.stringify(warnings)}`,
				);
				assert(
					ledgerIds(fixture.paths).includes(taskId),
					"盘上该行必须仍在（不得谎报已结单）",
				);
				assert(
					readTaskLedger(fixture.paths).get(taskId)?.state === "pending_review",
					"盘上状态不得被推进",
				);
				assert(
					rt.assignedTasks.get(taskId)?.state === "pending_review",
					"内存账本必须与盘一致（不得先删后写）",
				);
				assert(
					rt.assignedTasksOf("w1").some((rec) => rec.taskId === taskId),
					"成员 [TASKS] 中该任务必须仍在",
				);
				assert(
					!existsSync(reportFile(fixture.paths, taskId)) ||
						!readFileSync(reportFile(fixture.paths, taskId), "utf8").includes(
							"锁忙时的验收",
						),
					"锁忙失败不得把验收结论写进报告",
				);
			} finally {
				await lock.release();
			}
			const retried = await rt.finishTask("boss", taskId, {
				outcome: "done",
				summary: "锁释放后验收通过",
			});
			assert(retried.ok, `锁释放后结单必须成功：${JSON.stringify(retried)}`);
			assert(
				!ledgerIds(fixture.paths).includes(taskId),
				"锁释放后该行必须真的从盘上删除",
			);
			assert(rt.assignedTasksOf("w1").length === 0, "内存账本也必须同步删除");
		} finally {
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

// ---------------------------------------------------------------- C2. 结单等待期被另一前台重激活

await check(
	"task-ledger-persist/C2-结单等待期另一前台打回重激活：锁内行指纹不符就不删行、不写报告",
	async () => {
		const fixture = freshProject("ledger-finish-reactivated");
		buildTeam(fixture);
		const taskId = "t-20261207160000-finish-reactivated";
		seedLedger(fixture.paths, [
			{
				taskId,
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "等待期被重新激活",
				state: "active",
				reportPath: reportFile(fixture.paths, taskId),
				createdAt: 1,
				generation: 1,
				run: { sessionId: "sess-finish-reactivated", acceptedAt: 1, started: { at: 2 } },
			},
		]);
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-finish-reactivated",
			deliverToBoss: () => {},
		});
		stubPool(rt);
		const pendingEntry = {
			taskId,
			target: "w1",
			assigner: "boss",
			text: "等待期被重新激活",
			cancellation: new AbortController(),
		};
		rt.pending.set(taskId, pendingEntry);
		rt.writers.set(taskId, "w1");
		let abortCalled = false;
		// 阶段 1 的 5s 中止等待正是双前台窗口：让「另一个前台」在这里完成 rework_task 的账本重激活。
		// 旧实现只在锁内复核「行还在不在」，会把这条刚重激活的行当成旧行删掉。
		rt.pool.abort = async () => {
			abortCalled = true;
			const ledger = readTaskLedger(fixture.paths);
			const row = ledger.get(taskId);
			row.state = "active";
			row.reportedDone = false;
			row.lastReworkText = "打回：请补测试";
			row.run = { sessionId: "sess-other", sender: "boss", generation: 1, acceptedAt: 3, started: { at: 4 } };
			writeTaskLedger(fixture.paths, ledger);
		};
		try {
			const res = await rt.finishTask("boss", taskId, { outcome: "cancelled" });
			assert(abortCalled, "前置：结单必须真的经过中止窗口");
			assert(!res.ok, `等待期被重激活后结单不得报成功：${JSON.stringify(res)}`);
			assert(
				res.message.includes("打回") && res.message.includes("重新激活"),
				`拒绝文案必须点明行已被另一前台改过：${res.message}`,
			);
			const row = readTaskLedger(fixture.paths).get(taskId);
			assert(
				row?.lastReworkText === "打回：请补测试",
				`刚重激活的行不得被旧快照删掉：${JSON.stringify(row)}`,
			);
			assert(
				!existsSync(reportFile(fixture.paths, taskId)),
				"冲突结单不得写报告（报告会把刚重激活的一轮当成已结单）",
			);
		} finally {
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

// ---------------------------------------------------------------- D. 真实入口：返工 / 回执 / 花名册

await check(
	"task-ledger-persist/D1-锁忙返工：sendTalk 显式失败（不投递/不入队/盘不动），释放后返工真正落盘并投递",
	async () => {
		const fixture = freshProject("ledger-rework-busy");
		buildTeam(fixture);
		const warnings = [];
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-rework-busy",
			deliverToBoss: () => {},
			onWarning: (message) => warnings.push(message),
		});
		stubPool(rt);
		const observations = observeDelivery(rt);
		const prompts = [];
		let runs = 0;
		rt.pool.runTask = async (_name, prompt) => {
			runs += 1;
			prompts.push(prompt);
			return { status: "done", text: "完成" };
		};
		observations.prompts = prompts;
		const taskId = "t-20261203120000-rework-busy";
		try {
			await rt.insert("w1", "返工锁忙", { taskId });
			await rt.settlePending(3000);
			assert(
				readTaskLedger(fixture.paths).get(taskId)?.state === "pending_review",
				"前置：先进入 pending_review",
			);
			const runsBefore = runs;
			const before = ledgerBytes(fixture.paths);
			const lock = await holdLockElsewhere(fixture.paths);
			assert(lock.ok, "前置：子进程必须真的占住项目锁");
			try {
				// 真入口：部长打回成员。返工激活与 run 快照必须一次落盘；落不了盘就只能显式失败。
				const talk = await rt.reworkTask("boss", taskId, "打回：请补测试");
				assert(
					!talk.ok,
					`锁忙时返工必须显式失败（不能返回成功却只把消息发出去）：${JSON.stringify(talk)}`,
				);
				assert(talk.message.includes(taskId), `失败文案必须带 taskId：${talk.message}`);
				assert(
					talk.message.includes("账本未落盘"),
					`失败文案必须写清账本未落盘：${talk.message}`,
				);
				assert(
					talk.message.includes("未发出"),
					`失败文案必须写清消息未发出：${talk.message}`,
				);
				assert(
					!/reason=/.test(talk.message),
					`不得把英文 reason 码甩给调用方：${talk.message}`,
				);
				assert(
					observations.inserts.length === 0,
					`未落盘时一条消息都不能投递：${JSON.stringify(observations.inserts.map((i) => i.name))}`,
				);
				assert(
					runs === runsBefore,
					`未落盘时不得起返工回合：runs ${runsBefore} → ${runs}`,
				);
				assert(!rt.pending.has(taskId), "未落盘时不得挂内存 pending");
				assert(!rt.concurrentTasks.has(taskId), "未落盘时不得占并发槽");
				assert(
					sameBytes(ledgerBytes(fixture.paths), before),
					"盘上字节必须一字不动",
				);
				assert(
					readTaskLedger(fixture.paths).get(taskId)?.state === "pending_review",
					"盘上状态不得被推进",
				);
				assert(
					rt.assignedTasks.get(taskId)?.state === "pending_review",
					"内存必须与盘一致",
				);
			} finally {
				await lock.release();
			}
			// 锁释放后同样的返工动作真正落盘，这时才允许投递。
			const again = await rt.reworkTask("boss", taskId, "打回：请补测试（锁已释放）");
			assert(again.ok, `锁释放后打回必须成功：${JSON.stringify(again)}`);
			const ledged = readTaskLedger(fixture.paths).get(taskId);
			assert(
				ledged?.state === "active",
				`返工必须落成 active：${JSON.stringify(ledged)}`,
			);
			assert(ledged?.reportedDone !== true, "返工必须把 reportedDone 清掉");
			assert(
				typeof ledged?.run?.priorReportKey === "string",
				`返工 run 快照必须带 priorReportKey 并已落盘：${JSON.stringify(ledged?.run)}`,
			);
			assert(
				ledged?.run?.reworkPrompt?.includes("锁已释放") === true,
				`返工正文必须随 run 快照一起落盘：${JSON.stringify(ledged?.run?.reworkPrompt)}`,
			);
			assertTalkDelivered(observations, "锁释放后的返工");
		} finally {
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

await check(
	"task-ledger-persist/D2-锁忙回执：deliverReport 落库不抛错、告警未落盘、盘字节不变，释放后落盘",
	async () => {
		const fixture = freshProject("ledger-report-busy");
		buildTeam(fixture);
		// 直接按账本格式预置一条在途工单（不派活、不起回合），把回执路径的并发干扰降到零。
		seedLedger(fixture.paths, [
			{
				taskId: "t-20261203120000-report-busy",
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "回执锁忙",
				state: "active",
				reportPath: reportFile(fixture.paths, "t-20261203120000-report-busy"),
				createdAt: 1,
				generation: 1,
			},
		]);
		const taskId = "t-20261203120000-report-busy";
		const warnings = [];
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-report-busy",
			deliverToBoss: () => {},
			onWarning: (message) => warnings.push(message),
		});
		stubPool(rt);
		const member = rt.team.members.w1;
		const report = (text) =>
			rt.delivery.deliverReport(member, {
				kind: "report",
				generation: member.generation ?? 1,
				reportKind: "done",
				escalate: false,
				taskId,
				text,
			});
		try {
			assert(
				readTaskLedger(fixture.paths).get(taskId)?.state === "active",
				"前置：盘上是 active",
			);
			const beforeBytes = ledgerBytes(fixture.paths);
			const lock = await holdLockElsewhere(fixture.paths);
			assert(lock.ok, "前置：子进程必须真的占住项目锁");
			try {
				// 真入口：成员交卷回执（runtime-delivery.ts:423 的 non-strict mutate）。
				report("锁忙时的交卷正文");
				assert(
					warnings.some((text) => text.includes("未落盘")),
					`回执落库失败必须告警未落盘：${JSON.stringify(warnings)}`,
				);
				const disk = readTaskLedger(fixture.paths).get(taskId);
				assert(
					disk?.state === "active",
					`盘上状态不得被推进成 pending_review：${JSON.stringify(disk)}`,
				);
				assert(
					disk?.lastReportText === undefined,
					"盘上不得出现未落盘的交卷正文",
				);
				assert(
					sameBytes(ledgerBytes(fixture.paths), beforeBytes),
					"锁忙时账本必须逐字节不变",
				);
				assert(
					rt.assignedTasks.get(taskId)?.state === "active",
					"内存必须与盘一致（不得先写内存）",
				);
				assert(
					rt.assignedTasks.get(taskId)?.lastReportText === undefined,
					"未落盘正文不得进内存",
				);
			} finally {
				await lock.release();
			}
			report("锁释放后的交卷正文");
			const after = readTaskLedger(fixture.paths).get(taskId);
			assert(
				after?.state === "pending_review",
				`回执必须真的落成 pending_review：${JSON.stringify(after)}`,
			);
			assert(
				after?.lastReportText === "锁释放后的交卷正文",
				`交卷正文必须写进盘：${JSON.stringify(after)}`,
			);
			assert(
				rt.assignedTasks.get(taskId)?.lastReportText === "锁释放后的交卷正文",
				"内存必须同步到落盘结果",
			);
		} finally {
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

await check(
	"task-ledger-persist/D3-锁忙花名册：fire 显式失败（不谎报暂离）、盘上花名册与账本均不变，释放后一次成功且账本清干净",
	async () => {
		const fixture = freshProject("ledger-roster-busy");
		buildTeam(fixture);
		// 停活前盘上有 w2 一条在途记录：成功那次清理一定会走到 runtime-roster.ts:634。
		seedLedger(fixture.paths, [
			{
				taskId: "t-roster-busy",
				target: "w2",
				assigner: "boss",
				assignerLabel: "boss",
				text: "在途的活",
				state: "active",
				reportPath: reportFile(fixture.paths, "t-roster-busy"),
				createdAt: 1,
			},
		]);
		const warnings = [];
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-roster-busy",
			confirm: async () => true,
			deliverToBoss: () => {},
			onWarning: (message) => warnings.push(message),
		});
		stubPool(rt);
		try {
			const lock = await holdLockElsewhere(fixture.paths);
			assert(lock.ok, "前置：子进程必须真的占住项目锁");
			let blocked;
			try {
				blocked = await rt.fire(["w2"]);
			} finally {
				await lock.release();
			}
			// 花名册提交同样要拿项目锁：锁忙时整次停活必须显式失败，绝不能报「已暂离」而盘上人还在。
			assert(
				!blocked.ok,
				`锁忙时 fire 必须显式失败：${JSON.stringify(blocked)}`,
			);
			assert(
				blocked.message.includes("另一个 Steward 进程"),
				`失败文案要点明锁忙：${blocked.message}`,
			);
			assert(
				loadTeam(fixture.paths).members.w2 !== undefined,
				"盘上 w2 必须仍在（不得谎报暂离）",
			);
			assert(rt.team.members.w2 !== undefined, "内存花名册必须与盘一致");
			assert(
				ledgerIds(fixture.paths).includes("t-roster-busy"),
				"锁忙时账本行必须仍在",
			);
			assert(rt.assignedTasks.has("t-roster-busy"), "内存账本必须与盘一致");
			// 释放后同一次停活真正落盘：人暂离 + 账本行删除。
			const fired = await rt.fire(["w2"]);
			assert(fired.ok, `锁释放后 fire 必须成功：${JSON.stringify(fired)}`);
			assert(
				loadTeam(fixture.paths).members.w2 === undefined,
				"盘上 w2 必须已暂离",
			);
			assert(
				!ledgerIds(fixture.paths).includes("t-roster-busy"),
				"账本行必须真的删除",
			);
			assert(!rt.assignedTasks.has("t-roster-busy"), "内存账本也必须同步删除");
		} finally {
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

// ---------------------------------------------------------------- E. 读坏 / 写坏 fail-closed

await check(
	"task-ledger-persist/E1-读坏：账本变坏 JSON 后 fail-closed，字节完全不动、非 strict 不抛到主链、告警「损坏」",
	async () => {
		const fixture = freshProject("ledger-corrupt");
		buildTeam(fixture);
		// 先用真实 writeTaskLedger 写一条他人工单（含正文，便于断言「别人的字节一字未动」）。
		const keep = {
			taskId: "t-keep-corrupt",
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			text: "他人工单",
			state: "active",
			reportPath: reportFile(fixture.paths, "t-keep-corrupt"),
			createdAt: 1,
			lastReportText: "他人工单正文",
		};
		seedLedger(fixture.paths, [keep]);
		const good = readFileSync(fixture.paths.tasks, "utf8");
		assert(
			readTaskLedger(fixture.paths).get(keep.taskId)?.lastReportText ===
				keep.lastReportText,
			"前置：正常账本可读",
		);
		const warnings = [];
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-corrupt",
			deliverToBoss: () => {},
			onWarning: (message) => warnings.push(message),
		});
		stubPool(rt);
		try {
			// 内存里已加载这条工单，然后把盘上字节破坏成不可解析的 JSON。
			assert(
				rt.assignedTasks.get(keep.taskId)?.state === "active",
				"前置：内存已加载该工单",
			);
			writeFileSync(
				fixture.paths.tasks,
				good.slice(0, good.length - 40),
				"utf8",
			);
			const brokenBytes = ledgerBytes(fixture.paths);
			// 真入口：成员交卷回执（非 strict mutate 的唯一写盘点）此刻绝不能把坏账本整份重写。
			const member = rt.team.members.w1;
			rt.delivery.deliverReport(member, {
				kind: "report",
				generation: member.generation ?? 1,
				reportKind: "done",
				escalate: false,
				taskId: keep.taskId,
				text: "坏账本时的交卷",
			});
			assert(
				sameBytes(ledgerBytes(fixture.paths), brokenBytes),
				"坏账本必须逐字节不变（不得由内存重写整份文件）",
			);
			assert(
				warnings.some(
					(text) => text.includes("损坏") && text.includes("未落盘"),
				),
				`必须告警「任务账本损坏，本次未落盘」：${JSON.stringify(warnings)}`,
			);
			assert(
				rt.assignedTasks.get(keep.taskId)?.lastReportText ===
					keep.lastReportText,
				"内存必须保持原样（不得在坏账本上推进）",
			);
			assert(
				rt.assignedTasks.get(keep.taskId)?.state === "active",
				"内存状态不得被推进成 pending_review",
			);
			// 真入口：strict 建单必须在同一坏账本上抛可重试错误，而不是假装成功。
			let error;
			try {
				await rt.createTask("w1", "坏账本建单");
			} catch (caught) {
				error = caught;
			}

			// 建单的第一道读盘（`insert()` 的 `readTasks()` 预检，runtime-tasks.ts:270）会先于账本 mutate 抛错；
			// 那条路径抛的是原始读错文案，这里只要求「显式失败、不假装成功」。账本层面的 fail-closed 契约
			// 由下面直连 `TaskStore.mutate` 的断言逐条钉死。
			assert(error !== undefined, "坏账本时建单不得假装成功");
			assert(
				error instanceof TaskLedgerUnpersistedError
					? error.reason === "read"
					: error.message.includes("无法读取任务记录"),
				`坏账本时建单必须抛出读盘失败：${error?.name}: ${error?.message}`,
			);
			// 直连 store：strict 读坏必须抛 `TaskLedgerUnpersistedError("read")` —— 可辨认、可重试。
			const ledgerFailure = await load("workflow/task-store.js");
			const directStore = new ledgerFailure.TaskStore(
				stewardPaths(fixture.dir),
				{ retry: NO_RETRY },
			);
			let readError;
			try {
				directStore.mutate(() => "never", { strict: true });
			} catch (caught) {
				readError = caught;
			}
			assert(
				readError instanceof TaskLedgerUnpersistedError,
				`strict 读坏必须抛账本错误：${readError?.name}: ${readError?.message}`,
			);
			assert(readError.reason === "read", `原因应为 read：${readError.reason}`);
			assert(
				readError.message.includes("损坏") &&
					readError.message.includes("未落盘"),
				`文案要写清损坏与未落盘：${readError.message}`,
			);
			assert(
				sameBytes(ledgerBytes(fixture.paths), brokenBytes),
				"直连 strict 读坏后坏字节也必须原样",
			);
			assert(
				sameBytes(ledgerBytes(fixture.paths), brokenBytes),
				"坏账本必须仍然逐字节不变",
			);
			assert(
				[...rt.assignedTasks.keys()].join(",") === keep.taskId,
				`不得在坏账本上留下新工单：${JSON.stringify([...rt.assignedTasks.keys()])}`,
			);
			assert(
				rt.pending.size === 0,
				`不得留下 pending 残留：${JSON.stringify([...rt.pending.keys()])}`,
			);
		} finally {
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

await check(
	"task-ledger-persist/E2-写坏：写盘失败时非 strict 不改内存、告警未落盘、盘上他人工单完整，成员 [TASKS] 未摘",
	async () => {
		const fixture = freshProject("ledger-writefail");
		buildTeam(fixture);
		const warnings = [];
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-writefail",
			deliverToBoss: () => {},
			onWarning: (message) => warnings.push(message),
		});
		let runs = 0;
		rt.pool.say = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.runTask = async () => {
			runs += 1;
			return { status: "done", text: "初稿" };
		};
		const taskId = "t-20261203120000-writefail";
		// 另一条他人工单先放在盘上，用它证明「写坏不会整份覆盖/丢别人的活」。
		const other = {
			taskId: "t-keep-writefail",
			target: "w2",
			assigner: "boss",
			assignerLabel: "boss",
			text: "他人工单",
			state: "pending_review",
			reportPath: reportFile(fixture.paths, "t-keep-writefail"),
			createdAt: 1,
			lastReportText: "他人工单正文",
			reportedDone: true,
		};
		seedLedger(fixture.paths, [other]);
		try {
			await rt.insert("w1", "写坏结单", { taskId });
			await rt.settlePending(3000);
			assert(
				readTaskLedger(fixture.paths).get(taskId)?.state === "pending_review",
				"前置：先进入 pending_review",
			);
			const beforeBytes = ledgerBytes(fixture.paths);
			const beforeIds = ledgerIds(fixture.paths);
			// 真实写盘失败：把 `writeJsonAtomic` 的 tmp 路径建成目录 —— 写临时文件必失败，读账本仍然正常。
			const repairLedger = breakLedgerWrite(fixture.paths);
			// 非 strict 入口：成员交卷回执把它推进 pending_review 的同一个 mutate 现在会写盘失败。
			const member = rt.team.members.w1;
			rt.delivery.deliverReport(member, {
				kind: "report",
				generation: member.generation ?? 1,
				reportKind: "done",
				escalate: false,
				taskId,
				text: "写盘失败时的交卷",
			});
			assert(
				warnings.some((text) => text.includes("未落盘")),
				`写盘失败必须告警未落盘：${JSON.stringify(warnings)}`,
			);
			assert(
				sameBytes(ledgerBytes(fixture.paths), beforeBytes),
				"写盘失败期间盘上一个字节都没变",
			);
			// 内存不得先行删除/前进：本次内存态仍等于上一份成功读到的磁盘态。
			assert(
				rt.assignedTasks.get(taskId)?.state === "pending_review",
				"写盘失败时内存不得前进（避免盘上还在、内存已删）",
			);
			assert(
				rt.assignedTasks.get(other.taskId)?.lastReportText ===
					other.lastReportText,
				"他人工单的内存副本也必须原样",
			);
			assert(
				rt.assignedTasksOf("w1").some((rec) => rec.taskId === taskId),
				"成员 [TASKS] 中该任务必须仍在（可重试）",
			);
			assert(
				rt.assignedTasks.get(taskId)?.lastReportText !== "写盘失败时的交卷",
				"未落盘的交卷正文不得进内存",
			);
			// 恢复写盘能力后，下一次 mutate 必须真的落盘（这就是「可重试」）。
			repairLedger();
			assert(
				ledgerIds(fixture.paths).join(",") === beforeIds.join(","),
				"前置：恢复的账本与失败前同一条",
			);
			const retried = await rt.finishTask("boss", taskId, {
				outcome: "done",
				summary: "写盘恢复后验收",
			});
			assert(retried.ok, `账本恢复后结单必须成功：${JSON.stringify(retried)}`);
			assert(
				!ledgerIds(fixture.paths).includes(taskId),
				"重试成功后该行必须真的删除",
			);
			assert(
				ledgerIds(fixture.paths).includes(other.taskId),
				"他人工单不得被抹掉",
			);
			assert(runs >= 1, "前置：本用例确实跑过一次成员回合");
		} finally {
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

// ---------------------------------------------------------------- G. 账本没落盘 = 不结算

await check(
	"task-ledger-persist/G1-锁忙收尾：正式报告不写、告警未结算、账本行仍 active 且 run 未摘，释放后可结单（不留幽灵）",
	async () => {
		const fixture = freshProject("ledger-settle-busy");
		buildTeam(fixture);
		const warnings = [];
		const delivered = [];
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-settle-busy",
			deliverToBoss: (text) => {
				delivered.push(text);
			},
			onWarning: (message) => warnings.push(message),
		});
		// 让回合在「锁已被占住」之后才跑完，收尾那一步才真的会撞上锁忙。
		const runsGate = Promise.withResolvers();
		rt.pool.say = async () => {};
		rt.pool.insert = async (_name, text) => {
			delivered.push(text);
			return "";
		};
		rt.pool.setContext = async () => {};
		rt.pool.runTask = async () => {
			await runsGate.promise;
			return { status: "done", text: "完成" };
		};
		try {
			const created = await rt.createTask(
				"w1",
				"锁忙收尾",
				"boss",
				undefined,
				undefined,
			);
			const id = created.taskId;
			const reportPath = created.reportPath;
			assert(
				readTaskLedger(fixture.paths).get(id)?.state === "active",
				"前置：盘上 active",
			);
			const lock = await holdLockElsewhere(fixture.paths);
			assert(lock.ok, "前置：子进程必须真的占住项目锁");
			try {
				// 回合跑完并收尾，但账本这一步锁忙：本次交付**不结算**，正式报告与回执一个都不能出现。
				runsGate.resolve();
				await rt.settlePending(8000);
				// 锁忙窗口里账本各步都可能在重试耗尽后降级：通用忙提示（task-store）与「未结算」
				// 收尾提示（runtime-tasks）属于两个类别。这里按类别+上界断言，别把「本单恰一条」
				// 写成「全局只一条」——后者随锁忙时序抖动。
				const settleWarnings = warnings.filter((text) =>
					text.includes("未结算"),
				);
				const busyWarnings = warnings.filter(
					(text) => text.startsWith("任务账本") && !text.includes("未结算"),
				);
				assert(
					busyWarnings.length <= 1,
					`账本忙降级最多一条（同类告警 5 秒内去重）：${JSON.stringify(warnings)}`,
				);
				assert(
					settleWarnings.length === 1,
					`告警必须恰一条写明「未结算」：${JSON.stringify(warnings)}`,
				);
				assert(
					busyWarnings.length + settleWarnings.length === warnings.length,
					`不得出现两个类别之外的告警：${JSON.stringify(warnings)}`,
				);
				assert(
					settleWarnings[0].includes("任务 " + id),
					`告警要指名工单：${settleWarnings[0]}`,
				);
				assert(!existsSync(reportPath), "未结算时正式报告不得写入（字节为零）");
				assert(
					!delivered.some((text) => text.includes("[reply from")),
					`未结算不得发 [reply from 回执：${JSON.stringify(delivered)}`,
				);
				const disk = readTaskLedger(fixture.paths).get(id);
				assert(
					disk?.state === "active",
					`账本不得在未落盘时假装结算：${JSON.stringify(disk)}`,
				);
				assert(
					disk?.run !== undefined,
					"run 快照不得被摘（那正是恢复/重试的凭据）",
				);
				assert(
					rt.assignedTasks.get(id)?.state === "active",
					"内存与盘保持一致（不制造盘上没有的状态）",
				);
				assert(
					rt.assignedTasksOf("w1").some((rec) => rec.taskId === id),
					"成员 [TASKS] 中该任务仍在（可重试）",
				);
			} finally {
				await lock.release();
			}
			// 报告已落盘 ⇒ `isTaskReportSettled` 为真 ⇒ 重启/恢复都不会重跑这一单。
			// 人还在账本里是「可重试」的正当形态；下一次成功落盘的入口（结单）把它收干净。
			const finished = await rt.finishTask("boss", id, {
				outcome: "done",
				summary: "锁释放后验收",
			});
			assert(finished.ok, `锁释放后必须能结单：${JSON.stringify(finished)}`);
			assert(
				!ledgerIds(fixture.paths).includes(id),
				"结单后账本行必须真的消失（没有幽灵）",
			);
			assert(rt.assignedTasksOf("w1").length === 0, "成员 [TASKS] 必须清空");
		} finally {
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

// ---------------------------------------------------------------- I. 未落盘 = 不结算（三轮）

await check(
	"task-ledger-persist/I1-真写失败(EACCES)：正式报告字节不变、无 [reply from、告警未结算、账本行仍 active 未摘，恢复后续跑才写报告",
	async () => {
		// root 下 EACCES 不生效（一切仍可写），这条真写失败用例只能非 root 跑。
		// R-17：跳过必须显式标记并计入 skipped，不能再早退冒充 PASS。
		if (process.getuid?.() === 0) {
			skip("root 下 EACCES 不生效，无法造真 write 失败");
		}
		const fixture = freshProject("ledger-settle-eacces");
		buildTeam(fixture);
		const warnings = [];
		const delivered = [];
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-settle-eacces",
			deliverToBoss: (text) => {
				delivered.push(text);
			},
			onWarning: (message) => warnings.push(message),
		});
		const runsGate = Promise.withResolvers();
		const turnStarted = Promise.withResolvers();
		rt.pool.say = async () => {};
		rt.pool.insert = async (_name, text) => {
			delivered.push(text);
			return "";
		};
		rt.pool.setContext = async () => {};
		rt.pool.runTask = async () => {
			turnStarted.resolve();
			await runsGate.promise;
			return { status: "done", text: "完成：I1" };
		};
		// 账本写不进去：账号根目录（tasks.json 与它的 .tmp 都在这层）只给读+执行。
		// reports/ 子目录仍可写 —— 这才证明「正式报告零字节变化」是因为**没写**，而不是写失败。
		const stewardDir = dirname(fixture.paths.tasks);
		try {
			const created = await rt.createTask(
				"w1",
				"权限写失败",
				"boss",
				undefined,
				undefined,
			);
			const id = created.taskId;
			const reportPath = created.reportPath;
			// 等回合真正开跑（started 快照已落盘）再动手，避免把开工写盘也算到「收尾写失败」里。
			await turnStarted.promise;
			mkdirSync(dirname(reportPath), { recursive: true });
			writeFileSync(
				reportPath,
				"# 正式报告（哨兵，不得被未结算的回合覆写）\n",
				"utf8",
			);
			const beforeHash = sha256(reportPath);
			assert(
				readTaskLedger(fixture.paths).get(id)?.state === "active",
				"前置：盘上 active",
			);
			const ledgerBefore = ledgerBytes(fixture.paths);
			chmodSync(stewardDir, 0o555);
			try {
				runsGate.resolve();
				await rt.settlePending(8000);
			} finally {
				chmodSync(stewardDir, 0o755);
			}
			assert(
				sha256(reportPath) === beforeHash,
				"未结算时正式报告必须逐字节不变",
			);
			assert(
				!delivered.some((text) => text.includes("[reply from")),
				`未结算不得发 [reply from 回执：${JSON.stringify(delivered)}`,
			);
			assert(
				warnings.length === 1,
				`必须恰一条告警（不刷屏也不双报）：${JSON.stringify(warnings)}`,
			);
			const settleWarnings = warnings.filter((text) => text.includes("未结算"));
			assert(
				settleWarnings.length === 1,
				`必须恰一条「未结算」告警：${JSON.stringify(warnings)}`,
			);
			assert(
				settleWarnings[0].includes("reason=write"),
				`告警必须带真因 reason=write：${settleWarnings[0]}`,
			);
			assert(
				settleWarnings[0].includes("未落盘"),
				`告警必须写明未落盘：${settleWarnings[0]}`,
			);
			const disk = readTaskLedger(fixture.paths).get(id);
			assert(
				disk?.state === "active",
				`账本不得在写失败时假装结算：${JSON.stringify(disk)}`,
			);
			assert(
				disk?.run !== undefined,
				"run 快照不得被摘（否则下一轮恢复失去凭据）",
			);
			assert(
				sameBytes(ledgerBytes(fixture.paths), ledgerBefore),
				"写失败时账本必须逐字节不变",
			);
			// 恢复权限后重跑同一张工单：回合身份照原样重排（与恢复路线同形：pending.resuming 不必置位，
			// 行已在盘上，queueTask 不会重写它），只把这轮跑完并收尾 —— 这次账本写得进去，才允许写报告。
			const retryPending = rt.tasks.newPendingTask(
				"w1",
				"权限写失败（重试）",
				"boss",
			);
			void rt.tasks.queueTask(id, retryPending, reportPath).catch(() => {});
			await rt.settlePending(8000);
			assert(
				sha256(reportPath) !== beforeHash,
				"重试结算成功时正式报告必须被真写入（字节变化）",
			);
			assert(
				readFileSync(reportPath, "utf8").includes("完成：I1"),
				`报告里要含重试回合的正文：${readFileSync(reportPath, "utf8")}`,
			);
			assert(
				readTaskLedger(fixture.paths).get(id)?.state === "pending_review",
				"重试结算成功后账本必须推到 pending_review",
			);
			assert(
				delivered.some((text) => text.includes("[reply from")),
				"重试结算成功后回执才允许发出",
			);
		} finally {
			try {
				chmodSync(stewardDir, 0o755);
			} catch {}
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

await check(
	"task-ledger-persist/I2-stale/他台改行：账本行已被另一前台推进，本次收尾走 busy 降级 —— 报告不写、无 [reply from、告警未结算、盘字节不变（不拿内存回写）",
	async () => {
		const fixture = freshProject("ledger-settle-stale");
		buildTeam(fixture);
		const warnings = [];
		const delivered = [];
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-settle-stale",
			deliverToBoss: (text) => {
				delivered.push(text);
			},
			onWarning: (message) => warnings.push(message),
		});
		const runsGate = Promise.withResolvers();
		const turnStarted = Promise.withResolvers();
		rt.pool.say = async () => {};
		rt.pool.insert = async (_name, text) => {
			delivered.push(text);
			return "";
		};
		rt.pool.setContext = async () => {};
		rt.pool.runTask = async () => {
			turnStarted.resolve();
			await runsGate.promise;
			return { status: "done", text: "完成：I2" };
		};
		try {
			const created = await rt.createTask(
				"w1",
				"他台推进",
				"boss",
				undefined,
				undefined,
			);
			const id = created.taskId;
			const reportPath = created.reportPath;
			// 等回合真正开跑（started 快照已落盘）再撮他台的版本，否则开跑写盘会把我们的字节比较搅掉。
			await turnStarted.promise;
			// 模拟另一个前台在我们回合跑的同时把这行推进/换代：盘上已是它写的版本。
			const row = readTaskLedger(fixture.paths).get(id);
			assert(row !== undefined, "前置：盘上要有这行");
			seedLedger(fixture.paths, [
				{
					...row,
					state: "pending_review",
					generation: 9,
					reportedDone: true,
					lastReportText: "另一前台登记的正文",
				},
			]);
			const otherBytes = ledgerBytes(fixture.paths);
			const lock = await holdLockElsewhere(fixture.paths);
			assert(lock.ok, "前置：子进程必须真的占住项目锁");
			try {
				runsGate.resolve();
				await rt.settlePending(8000);
				assert(!existsSync(reportPath), "stale 行不得被本次收尾覆写成正式报告");
				assert(
					!delivered.some((text) => text.includes("[reply from")),
					`未结算不得发 [reply from 回执：${JSON.stringify(delivered)}`,
				);
				assert(
					warnings.length === 1,
					`必须恰一条告警：${JSON.stringify(warnings)}`,
				);
				assert(
					warnings.some(
						(text) => text.includes("未结算") && text.includes("reason=busy"),
					),
					`必须告警未结算且带 reason=busy：${JSON.stringify(warnings)}`,
				);
				assert(
					sameBytes(ledgerBytes(fixture.paths), otherBytes),
					"他台写的那一版必须逐字节不变（不拿本进程内存回写）",
				);
				const disk = readTaskLedger(fixture.paths).get(id);
				assert(
					disk?.generation === 9,
					`盘上代次必须保住他台的值：${JSON.stringify(disk)}`,
				);
				assert(
					disk?.lastReportText === "另一前台登记的正文",
					"盘上正文必须是他台那一份",
				);
			} finally {
				await lock.release();
			}
		} finally {
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

await check(
	"task-ledger-persist/I3-回执登记未落盘：正文照常投递、但无 doneHint、settlesTask=false、不删 pending/concurrent、不清理 tasks.json",
	async () => {
		const fixture = freshProject("ledger-report-unpersisted");
		buildTeam(fixture);
		const taskId = "t-20261203130000-report-unpersisted";
		seedLedger(fixture.paths, [
			{
				taskId,
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "回执未落盘",
				state: "active",
				reportPath: reportFile(fixture.paths, taskId),
				createdAt: 1,
				generation: 1,
				run: { sessionId: "sess-report-unpersisted", acceptedAt: Date.now() },
			},
		]);
		const warnings = [];
		const delivered = [];
		const announced = [];
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-report-unpersisted",
			deliverToBoss: (text) => {
				delivered.push(text);
			},
			onWarning: (message) => warnings.push(message),
		});
		stubPool(rt);
		// 屏障/投递入口的入参抓取：`settlesTask` 与 doneHint 都从这里看。
		rt.delivery.announceToBoss = (text, urgent, opts) => {
			announced.push({ text, urgent, opts });
		};
		// 占位：未落盘时这两个内存集合一条都不能被摘。
		const pendingEntry = {
			taskId,
			target: "w1",
			assigner: "boss",
			text: "回执未落盘",
			cancellation: new AbortController(),
		};
		rt.pending.set(taskId, pendingEntry);
		rt.concurrentTasks.add(taskId);
		const member = rt.team.members.w1;
		try {
			const beforeBytes = ledgerBytes(fixture.paths);
			const lock = await holdLockElsewhere(fixture.paths);
			assert(lock.ok, "前置：子进程必须真的占住项目锁");
			try {
				rt.delivery.deliverReport(member, {
					kind: "report",
					generation: member.generation ?? 1,
					reportKind: "done",
					escalate: false,
					taskId,
					text: "I3 交卷正文",
				});
				assert(
					announced.length === 1,
					`boss 侧必须恰好收到一条消息：${JSON.stringify(announced)}`,
				);
				const { text, opts } = announced[0];
				assert(
					text.includes("I3 交卷正文"),
					`正文必须照常投递（不能因未落盘吞掉交付）：${text}`,
				);
				assert(text.includes("[report/done"), `仍走 done 头：${text}`);
				assert(
					!text.includes("提交验收"),
					`未登记时不得再宣称「提交验收」：${text}`,
				);
				assert(
					text.includes("交付未登记 · 未结算"),
					`未登记 header 必须三态化：${text}`,
				);
				assert(
					text.includes("未登记") && text.includes("未结算"),
					`正文必须说明未登记/未结算：${text}`,
				);
				assert(
					text.includes("正文仅为交付内容"),
					`正文必须点明「仅为交付内容」：${text}`,
				);
				assert(text.includes("reason=busy"), `说明里必须带 reason：${text}`);
				assert(
					!text.includes("finish_task({ taskId:"),
					`未登记时不得出现 doneHint：${text}`,
				);
				assert(
					opts?.settlesTask === false,
					`未登记时必须 settlesTask=false（不收 wait 屏障）：${JSON.stringify(opts)}`,
				);
				assert(
					warnings.some(
						(text) => text.includes("未登记") && text.includes("未结算"),
					),
					`必须告警未登记/未结算：${JSON.stringify(warnings)}`,
				);
				assert(rt.pending.get(taskId) === pendingEntry, "pending 条目不得被摘");
				assert(
					rt.concurrentTasks.has(taskId),
					"concurrentTasks 不得被删（updateTasks 也就不会被调到）",
				);
				assert(
					sameBytes(ledgerBytes(fixture.paths), beforeBytes),
					"账本必须逐字节不变（含 tasks.json 的 run 快照）",
				);
				assert(
					readTaskLedger(fixture.paths).get(taskId)?.state === "active",
					"盘上行不得被推进成 pending_review",
				);
			} finally {
				await lock.release();
			}
		} finally {
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

// ---------------------------------------------------------------- H. typed 结果（二轮返工）

await check(
	"task-ledger-persist/H1-回调抢锁：回调抛 ProjectBusyError 只执行 1 次、绝不进重试，strict 抛 reason=callback、非 strict 返回 applied:false",
	async () => {
		const { TaskStore } = await load("workflow/task-store.js");
		const fixture = freshProject("ledger-callback-busy");
		const paths = stewardPaths(fixture.dir);
		seedLedger(paths, [
			{
				taskId: "t-seed-callback",
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "种子",
				state: "pending_review",
				reportPath: reportFile(paths, "t-seed-callback"),
				createdAt: 1,
				lastReportText: "种子正文",
				reportedDone: true,
			},
		]);
		const warnings = [];
		// 重试预算故意给 5 次：只要回调被重跑，`calls` 就会 > 1。
		const store = new TaskStore(paths, {
			retry: { attempts: 5, intervalMs: 0 },
			onUnpersisted: (message) => warnings.push(message),
		});
		store.load();
		const busy = () => new ProjectBusyError(join(paths.locks, "state.sqlite"));

		let calls = 0;
		const degraded = store.mutate((tasks, markDirty) => {
			calls += 1;
			tasks.delete("t-seed-callback");
			markDirty();
			throw busy();
		});
		assert(
			calls === 1,
			`回调只能执行一次，重试预算 5 次也不得重跑（实际 ${calls} 次）`,
		);
		assert(
			degraded.applied === false && degraded.reason === "callback",
			`非 strict 回调抛锁忙必须归 callback：${JSON.stringify(degraded)}`,
		);
		assert(store.records.has("t-seed-callback"), "回调抛错时内存不得前进");
		assert(
			readTaskLedger(paths).has("t-seed-callback"),
			"回调抛错时盘上不得前进",
		);
		assert(
			warnings.some((text) => text.includes("未落盘")),
			`必须告警未落盘：${JSON.stringify(warnings)}`,
		);

		calls = 0;
		let strictError;
		try {
			store.mutate(
				() => {
					calls += 1;
					throw busy();
				},
				{ strict: true },
			);
		} catch (error) {
			strictError = error;
		}
		assert(calls === 1, `strict 模式回调同样只能执行一次（实际 ${calls} 次）`);
		assert(
			strictError instanceof TaskLedgerUnpersistedError,
			`strict 回调抛锁忙必须抛账本错误：${strictError?.name}: ${strictError?.message}`,
		);
		assert(
			strictError.reason === "callback",
			`原因应为 callback：${strictError.reason}`,
		);
		assert(
			strictError.cause instanceof ProjectBusyError,
			"cause 必须保留原始锁忙错误",
		);
		assert(
			strictError.message.includes("未落盘"),
			`文案要写清未落盘：${strictError.message}`,
		);

		// 回调里的**非锁**业务错误两种模式都原样上抛：包成持久化失败会被降级路径吞成静默。
		let businessError;
		try {
			store.mutate(() => {
				throw new Error("任务 t-x 已存在");
			});
		} catch (error) {
			businessError = error;
		}
		assert(
			businessError instanceof Error &&
				businessError.message === "任务 t-x 已存在" &&
				!(businessError instanceof TaskLedgerUnpersistedError),
			`非锁业务错误必须原样上抛：${businessError?.name}: ${businessError?.message}`,
		);
		assert(readTaskLedger(paths).has("t-seed-callback"), "业务错误也不得改盘");
	},
);

await check(
	"task-ledger-persist/H2-写坏返回值：非 strict 写盘失败返回 applied:false(reason write)、内存不前进，恢复后可重试",
	async () => {
		const { TaskStore } = await load("workflow/task-store.js");
		const fixture = freshProject("ledger-writefail-typed");
		const paths = stewardPaths(fixture.dir);
		seedLedger(paths, [
			{
				taskId: "t-seed-write",
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "种子",
				state: "pending_review",
				reportPath: reportFile(paths, "t-seed-write"),
				createdAt: 1,
				lastReportText: "种子正文",
				reportedDone: true,
			},
		]);
		const warnings = [];
		const store = new TaskStore(paths, {
			retry: NO_RETRY,
			onUnpersisted: (message) => warnings.push(message),
		});
		store.load();
		const beforeBytes = ledgerBytes(paths);
		// 真实写盘失败：tmp 路径建成目录（读账本仍正常，失败点一定是 write 而不是 read）。
		const repairLedger = breakLedgerWrite(paths);
		const outcome = store.mutate((tasks, markDirty) => {
			tasks.delete("t-seed-write");
			markDirty();
			return "deleted";
		});
		assert(
			outcome.applied === false,
			`写盘失败必须返回 applied:false：${JSON.stringify(outcome)}`,
		);
		assert(
			outcome.reason === "write",
			`写盘失败原因必须是 write：${JSON.stringify(outcome.reason)}`,
		);
		assert(
			store.records.has("t-seed-write"),
			"写盘失败时内存不得前进（内存与盘仍一致）",
		);
		assert(
			warnings.some((text) => text.includes("未落盘")),
			`必须告警未落盘：${JSON.stringify(warnings)}`,
		);
		// 恢复写盘能力后同一变更重试：返回 applied:true 并真的落盘。
		repairLedger();
		assert(
			sameBytes(ledgerBytes(paths), beforeBytes),
			"前置：写失败期间盘上一个字节都没变",
		);
		const retried = store.mutate(
			(tasks, markDirty) => {
				tasks.delete("t-seed-write");
				markDirty();
				return "deleted";
			},
			{ retry: NO_RETRY },
		);
		assert(
			retried.applied === true && retried.value === "deleted",
			`恢复后必须真正应用：${JSON.stringify(retried)}`,
		);
		assert(!readTaskLedger(paths).has("t-seed-write"), "恢复后删除必须落盘");
		assert(!store.records.has("t-seed-write"), "内存必须与盘一致");
	},
);

await check(
	"task-ledger-persist/H3-结单 strict 写坏：public finishTask 返回 ok:false、账本行仍在、不产生 done 回执，恢复后可重试",
	async () => {
		const fixture = freshProject("ledger-finish-strict-write");
		buildTeam(fixture);
		const warnings = [];
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-finish-strict-write",
			deliverToBoss: () => {},
			onWarning: (message) => warnings.push(message),
		});
		stubPool(rt);
		try {
			const created = await rt.createTask(
				"w1",
				"严格结单写坏",
				"boss",
				undefined,
				undefined,
			);
			const id = created.taskId;
			await rt.settlePending(3000);
			const ledgerBefore = ledgerBytes(fixture.paths);
			const reportBefore = existsSync(created.reportPath)
				? readFileSync(created.reportPath)
				: undefined;
			assert(ledgerBefore !== undefined, "前置：盘上必须已有账本");
			// 真写失败（tmp 路径建成目录）：finishTask 的 strict 删除必失败，账本仍可读。
			const repairLedger = breakLedgerWrite(fixture.paths);
			const res = await rt.finishTask("boss", id, {
				outcome: "done",
				summary: "写坏时的验收",
			});
			assert(
				res.ok === false,
				`严格写坏时结单必须返回 ok:false：${JSON.stringify(res)}`,
			);
			assert(
				res.message.includes("结单失败") && res.message.includes("未落盘"),
				`文案要写清结单失败与未落盘：${res.message}`,
			);
			assert(
				rt.assignedTasks.has(id),
				"结单失败后本进程内存里的工单必须仍在（可重试）",
			);
			assert(
				ledgerIds(fixture.paths).includes(id),
				`结单失败后盘上该行必须仍在（strict 不许静默跳过持久化）：${JSON.stringify(ledgerIds(fixture.paths))}`,
			);
			const reportAfter = existsSync(created.reportPath)
				? readFileSync(created.reportPath)
				: undefined;
			assert(
				sameBytes(reportBefore, reportAfter),
				"结单失败不得改写报告（不产生 done 回执）",
			);
			// 恢复写盘能力后重试：这次必须真的结单。
			repairLedger();
			const retried = await rt.finishTask("boss", id, {
				outcome: "done",
				summary: "恢复后的验收",
			});
			assert(retried.ok, `账本恢复后结单必须成功：${JSON.stringify(retried)}`);
			assert(
				!ledgerIds(fixture.paths).includes(id),
				"重试成功后该行必须真的删除",
			);
			assert(!rt.assignedTasks.has(id), "重试成功后内存也必须摘掉");
		} finally {
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

await check(
	"task-ledger-persist/H4-回调漏调 markDirty：内存与盘上仍必须一致，不得把幽灵改动当成功同步",
	async () => {
		const { TaskStore } = await load("workflow/task-store.js");
		const fixture = freshProject("ledger-mutation-forgot-dirty");
		const paths = stewardPaths(fixture.dir);
		seedLedger(paths, [
			{
				taskId: "t-forgot-dirty",
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "种子正文",
				state: "pending_review",
				createdAt: 1,
			},
		]);
		const store = new TaskStore(paths, { retry: NO_RETRY });
		store.load();
		// 模拟人类失误：改了记录却忘记 markDirty（批量改多行时最容易漏最后一处）。
		// `applied:true` 一旦是假的，调用方会拿着「已生效」的结论继续往下走。
		const ghost = store.mutate((tasks) => {
			const rec = tasks.get("t-forgot-dirty");
			if (rec) rec.text = "改过的正文";
			return "changed";
		});
		assert(
			ghost.applied === true,
			`真的改了记录时必须返回 applied:true：${JSON.stringify(ghost)}`,
		);
		assert(
			readTaskLedger(paths).get("t-forgot-dirty")?.text === "改过的正文",
			`漏调 markDirty 的改动也必须落盘（否则 applied:true 是幽灵）：盘上 ${JSON.stringify(readTaskLedger(paths).get("t-forgot-dirty")?.text)}`,
		);
		assert(
			store.records.get("t-forgot-dirty")?.text === "改过的正文",
			`内存不得停在旧值：${JSON.stringify(store.records.get("t-forgot-dirty")?.text)}`,
		);
	},
);

// ---------------------------------------------------------------- F. 只读夹具自检

// ---------------------------------------------------------------- I4. stale done 未登记（四轮 / 五轮改造）

/** 抓投递结果：boss 直投与成员直投分开记，路由断言才有得看。 */
function observeDelivery(runtime) {
	const announced = [];
	const inserts = [];
	runtime.delivery.announceToBoss = (text, urgent, opts) => {
		announced.push({ text, urgent, opts });
	};
	runtime.pool.insert = async (name, text) => {
		inserts.push({ name, text });
		return "";
	};
	return { announced, inserts };
}

/**
 * 返工正文的可能落点：要么并进批量插入的消息（`pool.insert`），要么成为返工回合的 prompt（`pool.runTask`）。
 * 两种都算「投递到位」，但必须恰好一次 —— 未落盘时一次都不能有。
 */
function assertTalkDelivered(observations, label) {
	const { inserts, prompts } = observations;
	const count = inserts.length + prompts.length;
	assert(
		count === 1,
		`${label}：正文必须恰好投递一次（insert=${JSON.stringify(inserts.map((i) => i.name))}，prompts=${prompts.length}）`,
	);
}

function noopRow(paths, { taskId, target, assigner, department }) {
	return {
		taskId,
		target,
		assigner,
		assignerLabel: assigner,
		...(department ? { assignerDepartment: department } : {}),
		text: "no-op 回执",
		state: "active",
		reportPath: reportFile(paths, taskId),
		createdAt: 1,
		generation: 1,
	};
}

function assertUnregisteredDone(observations, { extraText } = {}) {
	const { announced, inserts } = observations;
	// 越级 critical 还会额外抄送部长一条，所以只数 done 回执本身。
	const delivered = [
		...announced.map((a) => a.text),
		...inserts.map((i) => i.text),
	].filter((t) => t.includes("[report/done"));
	assert(
		delivered.length === 1,
		`done 回执必须恰好一条：${JSON.stringify(delivered)}`,
	);
	const text = delivered[0];
	assert(text.includes("[report/done"), `仍走 done 头：${text}`);
	assert(!text.includes("提交验收"), `未登记时不得宣称「提交验收」：${text}`);
	assert(text.includes("交付未登记 · 未结算"), `header 必须三态化：${text}`);
	assert(text.includes("reason=no-op"), `说明里必须标明 reason=no-op：${text}`);
	assert(
		text.includes("正文仅为交付内容"),
		`必须声明正文仅为交付内容：${text}`,
	);
	assert(
		!text.includes("finish_task({ taskId:"),
		`未登记时不得出现 doneHint：${text}`,
	);
	if (extraText !== undefined) {
		assert(text.includes(extraText), `正文必须含 ${extraText}：${text}`);
	}
	assert(
		observations.warnings.length >= 1,
		`必须至少一条告警：${JSON.stringify(observations.warnings)}`,
	);
	assert(
		observations.warnings.some(
			(w) => w.includes("已不存在") || w.includes("归属已变"),
		),
		`no-op 告警必须点名成因：${JSON.stringify(observations.warnings)}`,
	);
	return text;
}

function assertNotSettled(observations) {
	const opts = [
		...observations.announced.map((a) => a.opts),
		...observations.inserts.map((i) => i.opts),
	].filter(Boolean);
	// 走成员直投时 settle 由 waitBarriers 收，这里以 boss 直投的 opts 或整体无 opts 为判据。
	const settles = opts.filter((o) => o.settlesTask === true);
	assert(
		observations.announced.length === 0 || settles.length === 0,
		`未登记时 settlesTask 不得为 true：${JSON.stringify(opts)}`,
	);
}

await check(
	"task-ledger-persist/I4a-他台已结单(行被删)：done 回执必须未登记，且仍回原派活人（boss / 原部长）",
	async () => {
		// 场景 A1：原派活人是 boss（越级 critical 一并带上，验「未登记 header 不得丢越级原因」）。
		const fixture = freshProject("ledger-noop-stale-boss");
		buildTeam(fixture);
		const taskId = "t-20261203140000-noop-boss";
		const otherId = "t-20261203140001-noop-other";
		const other = noopRow(fixture.paths, {
			taskId: otherId,
			target: "w2",
			assigner: "boss",
		});
		seedLedger(fixture.paths, [
			noopRow(fixture.paths, { taskId, target: "w1", assigner: "boss" }),
			other,
		]);
		const warnings = [];
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-noop-boss",
			deliverToBoss: () => {},
			onWarning: (message) => warnings.push(message),
		});
		stubPool(rt);
		const observations = { ...observeDelivery(rt), warnings };
		const pendingEntry = {
			taskId,
			target: "w1",
			assigner: "boss",
			text: "no-op 回执",
			cancellation: new AbortController(),
		};
		rt.pending.set(taskId, pendingEntry);
		rt.concurrentTasks.add(taskId);
		const member = rt.team.members.w1;
		try {
			// 他台结单：盘上这行被删，只剩他人工单。reload 之后本进程就看不到它了。
			seedLedger(fixture.paths, [other]);
			assert(
				!readTaskLedger(fixture.paths).has(taskId),
				"前置：盘上该行已被他台结单删除",
			);
			const beforeBytes = ledgerBytes(fixture.paths);
			rt.delivery.deliverReport(member, {
				kind: "report",
				generation: member.generation ?? 1,
				reportKind: "done",
				// worker 的 critical 越级必须同时带 severity + reason 才走 workerCriticalEscalate；
				// 两处 header（提交验收 / 交付未登记）都靠 criticalNote 承载这个 reason。
				escalate: true,
				severity: "critical",
				reason: "数据损坏级风险",
				taskId,
				text: "I4a 交卷正文",
			});
			assertUnregisteredDone(observations, {
				extraText: "越级原因：数据损坏级风险",
			});
			assertNotSettled(observations);
			// 回原派活人：assigner=boss ⇒ 仍然走 boss 直投分支。
			assert(
				observations.announced.length === 1 &&
					!observations.inserts.some((i) => i.text.includes("[report/done")),
				`原派活人是 boss，done 回执必须仍投给 boss（inserts 里只允许越级抄送）：${JSON.stringify(
					{
						a: observations.announced.length,
						i: observations.inserts.map((i) => i.name),
					},
				)}`,
			);
			assert(
				observations.announced[0].opts?.settlesTask === false,
				`未登记时 settlesTask 必须为 false：${JSON.stringify(observations.announced[0].opts)}`,
			);
			assert(rt.pending.get(taskId) === pendingEntry, "pending 条目不得被摘");
			assert(rt.concurrentTasks.has(taskId), "concurrentTasks 不得被删");
			assert(
				sameBytes(ledgerBytes(fixture.paths), beforeBytes),
				"no-op 时账本必须逐字节不变",
			);
			assert(
				!readTaskLedger(fixture.paths).has(taskId),
				"盘上仍然没有这条工单（不应凭空写出来）",
			);
		} finally {
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

await check(
	"task-ledger-persist/I4a2-他台已结单(行被删)+原派活人是部长：回执仍回该部长（不靠 upOf 也不丢件）",
	async () => {
		const fixture = freshProject("ledger-noop-stale-mgr");
		buildTeam(fixture);
		// 另招一个别的部门的部长当派活人：它与 `upOf(team, w1)=老周` 不同，能证明回退真的按快照走。
		hireMembers(fixture.team, fixture.paths, [
			{
				name: "m_rev",
				codename: "林清",
				role: "manager",
				department: "审查部",
			},
		]);
		saveTeam(fixture.paths, fixture.team);
		const taskId = "t-20261203140500-noop-mgr";
		const otherId = "t-20261203140501-noop-other";
		const other = noopRow(fixture.paths, {
			taskId: otherId,
			target: "w2",
			assigner: "boss",
		});
		seedLedger(fixture.paths, [
			noopRow(fixture.paths, {
				taskId,
				target: "w1",
				assigner: "m_rev",
				department: "审查部",
			}),
			other,
		]);
		const warnings = [];
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-noop-mgr",
			deliverToBoss: () => {},
			onWarning: (message) => warnings.push(message),
		});
		stubPool(rt);
		const observations = { ...observeDelivery(rt), warnings };
		const member = rt.team.members.w1;
		try {
			seedLedger(fixture.paths, [other]);
			const beforeBytes = ledgerBytes(fixture.paths);
			rt.delivery.deliverReport(member, {
				kind: "report",
				generation: member.generation ?? 1,
				reportKind: "done",
				escalate: false,
				taskId,
				text: "I4a2 交卷正文",
			});
			assertUnregisteredDone(observations);
			assert(
				observations.announced.length === 0,
				`非越级且派活人不是 boss，不得走 boss 直投：${JSON.stringify(observations.announced)}`,
			);
			assert(
				observations.inserts.length === 1 &&
					observations.inserts[0].name === "m_rev",
				`stale 回执必须回原派活人 m_rev（不是 upOf 给的 m_fix）：${JSON.stringify(observations.inserts.map((i) => i.name))}`,
			);
			assert(
				sameBytes(ledgerBytes(fixture.paths), beforeBytes),
				"no-op 时账本必须逐字节不变",
			);
		} finally {
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

await check(
	"task-ledger-persist/I4b-改派(target 已改成 w2)：不得借快照错投，按无关联路由（upOf），且盘上行 target/state 原样",
	async () => {
		const fixture = freshProject("ledger-noop-reassign");
		buildTeam(fixture);
		hireMembers(fixture.team, fixture.paths, [
			{
				name: "m_rev",
				codename: "林清",
				role: "manager",
				department: "审查部",
			},
		]);
		saveTeam(fixture.paths, fixture.team);
		const taskId = "t-20261203142000-reassign";
		const original = noopRow(fixture.paths, {
			taskId,
			target: "w1",
			assigner: "m_rev",
			department: "审查部",
		});
		const otherId = "t-20261203142001-reassign-other";
		const other = noopRow(fixture.paths, {
			taskId: otherId,
			target: "w2",
			assigner: "boss",
		});
		seedLedger(fixture.paths, [original, other]);
		const warnings = [];
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-noop-reassign",
			deliverToBoss: () => {},
			onWarning: (message) => warnings.push(message),
		});
		stubPool(rt);
		const observations = { ...observeDelivery(rt), warnings };
		const member = rt.team.members.w1;
		try {
			// 改派：同一 taskId 的 target 被改成 w2。
			seedLedger(fixture.paths, [{ ...original, target: "w2" }, other]);
			const beforeBytes = ledgerBytes(fixture.paths);
			rt.delivery.deliverReport(member, {
				kind: "report",
				generation: member.generation ?? 1,
				reportKind: "done",
				escalate: false,
				taskId,
				text: "I4b 交卷正文",
			});
			assertUnregisteredDone(observations);
			assert(
				observations.announced.length === 0,
				`改派场景不得走 boss 直投：${JSON.stringify(observations.announced)}`,
			);
			// 快照里这行原本 target=w1（属发件人），但它已经不存在于盘上 —— 不得借快照错投给 m_rev。
			assert(
				observations.inserts.length === 1 &&
					observations.inserts[0].name === "m_fix",
				`改派场景必须按无关联路由给 upOf=老周（m_fix），不得错投 m_rev：${JSON.stringify(observations.inserts.map((i) => i.name))}`,
			);
			assert(
				sameBytes(ledgerBytes(fixture.paths), beforeBytes),
				"no-op 时账本必须逐字节不变",
			);
			const row = readTaskLedger(fixture.paths).get(taskId);
			assert(
				row?.target === "w2",
				`盘上 target 不得被改写：${JSON.stringify(row)}`,
			);
			assert(
				row?.state === "active",
				`盘上 state 不得被改写：${JSON.stringify(row)}`,
			);
		} finally {
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

await check(
	"task-ledger-persist/I6-登记成功但 reload 快照没这行（rework 重建）：settled 只认锁内结果，仍要 doneHint/收屏障，路由按锁内行",
	async () => {
		const fixture = freshProject("ledger-registered-after-reload");
		buildTeam(fixture);
		hireMembers(fixture.team, fixture.paths, [
			{ name: "m_rev", codename: "林清", role: "manager", department: "审查部" },
		]);
		saveTeam(fixture.paths, fixture.team);
		const taskId = "t-20261203150000-rework-rebuild";
		const otherId = "t-20261203150001-rework-other";
		const other = noopRow(fixture.paths, { taskId: otherId, target: "w2", assigner: "boss" });
		// 盘上原本没有该 taskId：模拟它刚被别台结单删掉、rework 还没把行建回来。
		seedLedger(fixture.paths, [other]);
		const warnings = [];
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-rework-rebuild",
			deliverToBoss: () => {},
			onWarning: (message) => warnings.push(message),
		});
		stubPool(rt);
		const observations = { ...observeDelivery(rt), warnings };
		// 屏障参数的观察点：成员直投时 settlesTask 走 waitBarriers.intercept。
		const intercepted = [];
		const realIntercept = rt.waitBarriers.intercept.bind(rt.waitBarriers);
		rt.waitBarriers.intercept = (owner, opts) => {
			intercepted.push({ owner, opts });
			return realIntercept(owner, opts);
		};
		const member = rt.team.members.w1;
		// 确定性交错：包一层**真实** reload（不是把它停掉造假状态），在 reload 之后、mutation 读盘之前
		// 让 enqueueTrackedRework 把同一 taskId 的行重新写回盘上 —— mutation 随后是真读到、真写盘。
		const realReload = rt.tasks.reloadAssignedTasks.bind(rt.tasks);
		let reloads = 0;
		rt.tasks.reloadAssignedTasks = (force) => {
			realReload(force);
			if (reloads++ === 0) {
				seedLedger(fixture.paths, [
					noopRow(fixture.paths, {
						taskId,
						target: "w1",
						assigner: "m_rev",
						department: "审查部",
					}),
					other,
				]);
			}
		};
		const pendingEntry = {
			taskId,
			target: "w1",
			assigner: "m_rev",
			text: "I6 rework 重建后的交卷正文",
			cancellation: new AbortController(),
		};
		rt.pending.set(taskId, pendingEntry);
		rt.concurrentTasks.add(taskId);
		try {
			assert(!readTaskLedger(fixture.paths).has(taskId), "前置：reload 那一刻盘上确实没有这行");
			rt.delivery.deliverReport(member, {
				kind: "report",
				generation: member.generation ?? 1,
				reportKind: "done",
				escalate: false,
				taskId,
				text: "I6 rework 重建后的交卷正文",
			});
			// ① 走过真 reload，且登记回调在锁内真读到重建出来的行、真写盘成功。
			assert(reloads >= 1, `必须走过真实 reload：reloads=${reloads}`);
			const ledged = readTaskLedger(fixture.paths).get(taskId);
			assert(ledged?.state === "pending_review", `盘上必须已被登记为 pending_review：${JSON.stringify(ledged)}`);
			assert(ledged?.reportedDone === true, `盘上 reportedDone 必须为 true：${JSON.stringify(ledged)}`);
			assert(ledged?.lastReportText === "I6 rework 重建后的交卷正文", `盘上 lastReportText 必须为本轮正文：${JSON.stringify(ledged?.lastReportText)}`);
			// ② settled=true：header 含「提交验收」不含「交付未登记」，正文带 doneHint。
			assert(observations.inserts.length === 1, `必须恰好一条成员直投：${JSON.stringify(observations.inserts.map((i) => i.name))}`);
			assert(observations.announced.length === 0, `派活人是 m_rev，不得走 boss 直投：${JSON.stringify(observations.announced)}`);
			// ③ 路由到锁内那行的 assigner（快照里没有这行，old 逻辑会给 upOf=老周）。
			assert(observations.inserts[0].name === "m_rev", `必须按锁内行路由给 m_rev：${observations.inserts[0].name}`);
			const text = observations.inserts[0].text;
			assert(text.includes("[report/done"), `仍走 done 头：${text}`);
			assert(text.includes("提交验收"), `settled=true 时 header 必须写「提交验收」：${text}`);
			assert(!text.includes("交付未登记"), `settled=true 时不得出现未登记说明：${text}`);
			assert(text.includes(`finish_task({ taskId: "${taskId}" })`), `settled=true 必须有 doneHint：${text}`);
			// 屏障收口同样只看 settled。
			assert(intercepted.length === 1, `必须恰好一条屏障参数：${intercepted.length}`);
			assert(intercepted[0].opts?.settlesTask === true, `settled=true 时 settlesTask 必须为 true：${JSON.stringify(intercepted[0].opts)}`);
			// ④ pending / concurrent 已清。
			assert(!rt.pending.has(taskId), "结算后 pending 条目必须被摘");
			assert(!rt.concurrentTasks.has(taskId), "结算后 concurrentTasks 必须删掉该 id");
			// ⑥ 没有任何「未登记/未结算」告警。
			assert(warnings.length === 0, `成功登记时不得有告警：${JSON.stringify(warnings)}`);
			void pendingEntry;
		} finally {
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

await check(
	"task-ledger-persist/I5-成功路径回归：登记落盘时 header 仍是「提交验收」、正文无未登记说明、settlesTask=true",
	async () => {
		const fixture = freshProject("ledger-report-settled");
		buildTeam(fixture);
		const taskId = "t-20261203141000-report-settled";
		seedLedger(fixture.paths, [
			{
				taskId,
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "正常交卷",
				state: "active",
				reportPath: reportFile(fixture.paths, taskId),
				createdAt: 1,
				generation: 1,
				run: { sessionId: "sess-report-settled", acceptedAt: Date.now() },
			},
		]);
		const warnings = [];
		const announced = [];
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-report-settled",
			deliverToBoss: () => {},
			onWarning: (message) => warnings.push(message),
		});
		stubPool(rt);
		rt.delivery.announceToBoss = (text, urgent, opts) => {
			announced.push({ text, urgent, opts });
		};
		const member = rt.team.members.w1;
		try {
			rt.delivery.deliverReport(member, {
				kind: "report",
				generation: member.generation ?? 1,
				reportKind: "done",
				escalate: false,
				taskId,
				text: "I5 正常交卷正文",
			});
			assert(
				announced.length === 1,
				`boss 侧必须恰好收到一条消息：${JSON.stringify(announced)}`,
			);
			const { text, opts } = announced[0];
			assert(
				text.includes("提交验收给 boss"),
				`成功路径 header 必须仍是「提交验收」：${text}`,
			);
			assert(
				text.includes("finish_task({ taskId:") && text.includes(taskId),
				`成功路径必须有 doneHint：${text}`,
			);
			assert(
				!text.includes("未结算") && !text.includes("正文仅为交付内容"),
				`成功路径一个字都不许加：${text}`,
			);
			assert(
				opts?.settlesTask === true,
				`成功路径 must settlesTask=true：${JSON.stringify(opts)}`,
			);
			assert(
				readTaskLedger(fixture.paths).get(taskId)?.state === "pending_review",
				"登记必须真落盘",
			);
			assert(
				!warnings.some((w) => w.includes("未登记") || w.includes("未结算")),
				`成功路径不得告警：${JSON.stringify(warnings)}`,
			);
		} finally {
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

await check(
	"task-ledger-persist/F1-自检：TaskStore 直连的锁忙降级不重放回调（回调只可能在成功那次执行一次）",
	async () => {
		const { TaskStore } = await load("workflow/task-store.js");
		const fixture = freshProject("ledger-store-once");
		const paths = stewardPaths(fixture.dir);
		// 先写一条真实工单，确保 store 的初始内存态非空。
		seedLedger(paths, [
			{
				taskId: "t-seed",
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "种子",
				state: "active",
				reportPath: reportFile(paths, "t-seed"),
				createdAt: 1,
			},
		]);
		let calls = 0;
		const warnings = [];
		const store = new TaskStore(paths, {
			retry: NO_RETRY,
			onUnpersisted: (message) => warnings.push(message),
		});
		store.load();
		const lock = await holdLockElsewhere(paths);
		assert(lock.ok, "前置：子进程必须真的占住项目锁");
		try {
			store.mutate((tasks, markDirty) => {
				calls += 1;
				tasks.delete("t-seed");
				markDirty();
				return "done";
			});
			assert(calls === 0, `锁忙时回调必须一次都不执行：${calls}`);
			assert(store.records.has("t-seed"), "锁忙降级时内存不得前进");
			assert(readTaskLedger(paths).has("t-seed"), "锁忙降级时盘不得前进");
			assert(
				warnings.some((text) => text.includes("未落盘")),
				`必须告警未落盘：${JSON.stringify(warnings)}`,
			);
		} finally {
			await lock.release();
		}
		// 锁释放后下一次 mutate 执行一次并落盘；内存与磁盘收敛一致。
		store.mutate((tasks, markDirty) => {
			calls += 1;
			tasks.delete("t-seed");
			markDirty();
		});
		assert(calls === 1, `锁释放后回调必须恰好执行一次：${calls}`);
		assert(!readTaskLedger(paths).has("t-seed"), "锁释放后删除必须落盘");
		assert(!store.records.has("t-seed"), "内存必须与盘一致");
		// 立刻 reload：读到的仍是磁盘态（没有幽灵任务，也没有回滚不掉的抹除）。
		store.reload(true);
		assert(
			!store.records.has("t-seed") && readTaskLedger(paths).size === 0,
			"reload 后内存与磁盘一致",
		);
	},
);

// ---------------------------------------------------------------- D4/D5. 真写失败下的返工（隔离 / 非隔离）

await check(
	"task-ledger-persist/D4-隔离返工真写失败：talk 显式失败、不切 worktree 也不起回合，恢复后同 taskId 重试才落盘并投递",
	async () => {
		const fixture = freshGitProject("ledger-rework-writefail-wt");
		buildTeam(fixture);
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-rework-writefail-wt",
			deliverToBoss: () => {},
		});
		stubPool(rt);
		const observations = observeDelivery(rt);
		const prompts = [];
		let runs = 0;
		rt.pool.runTask = async (_name, prompt) => {
			runs += 1;
			prompts.push(prompt);
			return { status: "done", text: "完成" };
		};
		observations.prompts = prompts;
		try {
			const created = await rt.createTask("w1", "隔离返工写失败", undefined, undefined, {
				isolate: true,
			});
			const taskId = created.taskId;
			await rt.settlePending(5000);
			assert(
				readTaskLedger(fixture.paths).get(taskId)?.state === "pending_review",
				"前置：先进入 pending_review",
			);
			const wtRec = rt.worktreeOf(taskId);
			assert(
				wtRec !== undefined && existsSync(wtRec.path),
				`前置：隔离任务必须带真 worktree（否则走不到切回 worktree 的返工路径）：${JSON.stringify(wtRec)}`,
			);
			const runsBefore = runs;
			const before = ledgerBytes(fixture.paths);
			const cleanup = breakLedgerWrite(fixture.paths);
			try {
				const talk = await rt.reworkTask("boss", taskId, `打回：${taskId} 请继续改`);
				assert(!talk.ok, `写盘失败时返工必须显式失败：${JSON.stringify(talk)}`);
				assert(
					talk.message.includes(taskId) && talk.message.includes("账本未落盘"),
					`失败文案必须带 taskId 与「账本未落盘」：${talk.message}`,
				);
				assert(
					observations.inserts.length === 0,
					`未落盘时一条消息都不能投递：${JSON.stringify(observations.inserts.map((i) => i.name))}`,
				);
				assert(runs === runsBefore, `未落盘时不得起返工回合：runs ${runsBefore} → ${runs}`);
				assert(!rt.pending.has(taskId), "未落盘时不得挂内存 pending（否则就是没落盘的返工在排队）");
				assert(
					sameBytes(ledgerBytes(fixture.paths), before),
					"写盘失败时账本字节必须一字不动",
				);
				assert(
					readTaskLedger(fixture.paths).get(taskId)?.state === "pending_review",
					"盘上状态不得被推进",
				);
			} finally {
				cleanup();
			}
			// 恢复后同一个 taskId 重试才允许返工。
			const again = await rt.reworkTask("boss", taskId, `打回：${taskId} 请继续改（已恢复）`);
			assert(again.ok, `恢复后返工必须成功：${JSON.stringify(again)}`);
			const ledged = readTaskLedger(fixture.paths).get(taskId);
			assert(ledged?.state === "active", `返工必须落成 active：${JSON.stringify(ledged)}`);
			assert(
				ledged?.run?.reworkWorktree?.path === wtRec.path,
				`返工 run 快照必须带上原 worktree：${JSON.stringify(ledged?.run)}`,
			);
			assert(
				typeof ledged?.run?.priorReportKey === "string",
				`返工 run 快照必须带 priorReportKey：${JSON.stringify(ledged?.run)}`,
			);
			assert(
				ledged?.run?.reworkPrompt?.includes("已恢复") === true,
				`返工正文必须随 run 快照一起落盘：${JSON.stringify(ledged?.run?.reworkPrompt)}`,
			);
			assertTalkDelivered(observations, "恢复后的隔离返工");
		} finally {
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

await check(
	"task-ledger-persist/D5-非隔离返工真写失败：talk 显式失败、不入队不投递，恢复后同 taskId 重试才落盘并投递",
	async () => {
		const fixture = freshProject("ledger-rework-writefail");
		buildTeam(fixture);
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-rework-writefail",
			deliverToBoss: () => {},
		});
		stubPool(rt);
		const observations = observeDelivery(rt);
		const prompts = [];
		let runs = 0;
		rt.pool.runTask = async (_name, prompt) => {
			runs += 1;
			prompts.push(prompt);
			return { status: "done", text: "完成" };
		};
		observations.prompts = prompts;
		try {
			const created = await rt.createTask("w1", "非隔离返工写失败");
			const taskId = created.taskId;
			await rt.settlePending(5000);
			assert(
				readTaskLedger(fixture.paths).get(taskId)?.state === "pending_review",
				"前置：先进入 pending_review",
			);
			const runsBefore = runs;
			const before = ledgerBytes(fixture.paths);
			const cleanup = breakLedgerWrite(fixture.paths);
			try {
				const talk = await rt.reworkTask("boss", taskId, `打回：${taskId} 请补测试`);
				assert(!talk.ok, `写盘失败时返工必须显式失败：${JSON.stringify(talk)}`);
				assert(
					talk.message.includes(taskId) && talk.message.includes("账本未落盘"),
					`失败文案必须带 taskId 与「账本未落盘」：${talk.message}`,
				);
				assert(
					observations.inserts.length === 0,
					`未落盘时一条消息都不能投递：${JSON.stringify(observations.inserts.map((i) => i.name))}`,
				);
				assert(runs === runsBefore, `未落盘时不得起返工回合：runs ${runsBefore} → ${runs}`);
				assert(!rt.pending.has(taskId), "未落盘时不得挂内存 pending");
				assert(
					sameBytes(ledgerBytes(fixture.paths), before),
					"写盘失败时账本字节必须一字不动",
				);
			} finally {
				cleanup();
			}
			const again = await rt.reworkTask("boss", taskId, `打回：${taskId} 请补测试（已恢复）`);
			assert(again.ok, `恢复后返工必须成功：${JSON.stringify(again)}`);
			const ledged = readTaskLedger(fixture.paths).get(taskId);
			assert(ledged?.state === "active", `返工必须落成 active：${JSON.stringify(ledged)}`);
			assert(
				typeof ledged?.run?.priorReportKey === "string",
				`返工 run 快照必须带 priorReportKey：${JSON.stringify(ledged?.run)}`,
			);
			assert(
				ledged?.run?.reworkPrompt?.includes("已恢复") === true,
				`返工正文必须随 run 快照一起落盘：${JSON.stringify(ledged?.run?.reworkPrompt)}`,
			);
			assertTalkDelivered(observations, "恢复后的非隔离返工");
		} finally {
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

// ---------------------------------------------------------------- A3. 激活与入队之间的竞态

await check(
	"task-ledger-persist/A3-竞态：insert 等待期间该行被他台结单 → talk 显式失败、绝不重建行、已投出的那条不再说「未发出」",
	async () => {
		const fixture = freshProject("ledger-queue-race");
		buildTeam(fixture);
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-queue-race",
			deliverToBoss: () => {},
		});
		stubPool(rt);
		const observations = observeDelivery(rt);
		// 隔离返工的入队已经同步到锁内提交那一刻（第一个 `await` 之前），这一窗口只剩「insert 驱动」那条路：
		// 非写成员的排队返工先 insert 一条、插入期间他台结单 —— 复核必须显式失败，且不得把行重建回来。
		const headGate = Promise.withResolvers();
		rt.pool.runTask = async () => {
			await headGate.promise;
			return { status: "done", text: "完成" };
		};
		const insertEntered = Promise.withResolvers();
		const insertRelease = Promise.withResolvers();
		rt.pool.insert = async (name, text) => {
			observations.inserts.push({ name, text });
			insertEntered.resolve();
			await insertRelease.promise;
			return "";
		};
		const taskId = "t-20261203130000-race-row-gone";
		try {
			await rt.insert("m_fix", "先跑的单", { taskId: "t-20261203130000-race-row-gone-head" });
			assert(rt.taskQueues.has("m_fix"), "前置：成员手里必须有一条在途队列");
			observations.inserts.length = 0;
			appendLedger(fixture.paths, [
				{
					taskId,
					target: "m_fix",
					assigner: "boss",
					assignerLabel: "boss",
					text: "竞态返工",
					state: "pending_review",
					reportPath: reportFile(fixture.paths, taskId),
					createdAt: 3,
					reportedDone: true,
				},
			]);
			rt.tasks.reloadAssignedTasks();
			const talk = rt.reworkTask("boss", taskId, `打回：${taskId} 请继续改`);
			await insertEntered.promise;
			// 他台结单：把整份账本换空（这就是另一个前台删掉这一行的效果）。
			writeTaskLedger(fixture.paths, new Map());
			insertRelease.resolve();
			const result = await talk;
			assert(!result.ok, `行在他台消失时必须显式失败，不许谎报成功：${JSON.stringify(result)}`);
			assert(result.message.includes(taskId), `失败文案必须带 taskId：${result.message}`);
			assert(
				result.message.includes("已送达") && !result.message.includes("未发出"),
				`这条正文确实投出去了，文案不能说「未发出」：${result.message}`,
			);
			assert(
				!readTaskLedger(fixture.paths).has(taskId),
				"绝不拿旧快照把已被他台结单的工单重建回账本",
			);
			assert(!rt.assignedTasks.has(taskId), "内存也不得留下这条幽灵行");
			assert(!rt.pending.has(taskId), "落空的登记必须撤掉 pending");
			assert(!rt.concurrentTasks.has(taskId), "落空的登记不得进 concurrentTasks");
		} finally {
			headGate.resolve();
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

await check(
	"task-ledger-persist/I6b-锁内改派：reload 看到的旧派活人不作数，只投递锁内新派活人并把屏障结算给他",
	async () => {
		const fixture = freshProject("ledger-assigner-swap");
		buildTeam(fixture);
		hireMembers(fixture.team, fixture.paths, [
			{ name: "m_rev", codename: "林清", role: "manager", department: "审查部" },
		]);
		saveTeam(fixture.paths, fixture.team);
		const taskId = "t-20261203160000-assigner-swap";
		// reload 那一刻盘上是旧派活人 m_fix（= upOf(w1)），差别只可能来自锁内那次改写。
		seedLedger(fixture.paths, [
			noopRow(fixture.paths, { taskId, target: "w1", assigner: "m_fix", department: "修复部" }),
		]);
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-assigner-swap",
			deliverToBoss: () => {},
		});
		stubPool(rt);
		const observations = observeDelivery(rt);
		const intercepted = [];
		const realIntercept = rt.waitBarriers.intercept.bind(rt.waitBarriers);
		rt.waitBarriers.intercept = (owner, opts) => {
			intercepted.push({ owner, opts });
			return realIntercept(owner, opts);
		};
		const realReload = rt.tasks.reloadAssignedTasks.bind(rt.tasks);
		let reloads = 0;
		rt.tasks.reloadAssignedTasks = (force) => {
			realReload(force);
			if (reloads++ === 0) {
				// 另一前台在锁内把这一单改派给审查部：之后 reload 出来的就是新派活人。
				seedLedger(fixture.paths, [
					noopRow(fixture.paths, {
						taskId,
						target: "w1",
						assigner: "m_rev",
						department: "审查部",
					}),
				]);
			}
		};
		const member = rt.team.members.w1;
		try {
			rt.delivery.deliverReport(member, {
				kind: "report",
				generation: member.generation ?? 1,
				reportKind: "done",
				escalate: false,
				taskId,
				text: "改派后的交卷正文",
			});
			assert(reloads >= 1, `必须走过真实 reload：reloads=${reloads}`);
			const ledged = readTaskLedger(fixture.paths).get(taskId);
			assert(
				ledged?.assigner === "m_rev" && ledged?.state === "pending_review",
				`盘上必须是锁内读到的那行（m_rev 待验收）：${JSON.stringify(ledged)}`,
			);
			assert(
				observations.announced.length === 0,
				`派活人不是 boss，不得直投 boss：${JSON.stringify(observations.announced.map((a) => a.text))}`,
			);
			const doneInserts = observations.inserts.filter((i) => i.text.includes("[report/done"));
			assert(
				doneInserts.length === 1,
				`done 回执必须恰好一条：${JSON.stringify(observations.inserts.map((i) => i.name))}`,
			);
			assert(
				doneInserts[0].name === "m_rev",
				`必须投给锁内的新派活人 m_rev，而不是 reload 时的旧派活人：${doneInserts[0].name}`,
			);
			assert(
				!observations.inserts.some((i) => i.name === "m_fix"),
				`旧派活人一条都不能收到：${JSON.stringify(observations.inserts.map((i) => i.name))}`,
			);
			const doneIntercepts = intercepted.filter((i) => i.opts?.taskId === taskId);
			assert(
				doneIntercepts.length === 1 && doneIntercepts[0].owner === "m_rev",
				`屏障必须记在新派活人身上：${JSON.stringify(doneIntercepts.map((i) => i.owner))}`,
			);
			assert(
				doneIntercepts[0].opts.settlesTask === true,
				`登记成功就该结算（settlesTask 必须为 true）：${JSON.stringify(doneIntercepts[0].opts)}`,
			);
			assert(
				doneInserts[0].text.includes("提交验收"),
				`登记成功时 header 仍要宣称「提交验收」：${doneInserts[0].text}`,
			);
			assert(
				doneInserts[0].text.includes("finish_task({ taskId:"),
				`登记成功必须带 doneHint：${doneInserts[0].text}`,
			);
		} finally {
			rt.stop();
		}
	},
);

await check(
	"task-ledger-persist/D6-纯对话：无返工可激活时照旧 ok:true 并投递（旧行为不回退）",
	async () => {
		const fixture = freshProject("ledger-plain-talk");
		buildTeam(fixture);
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-plain-talk",
			deliverToBoss: () => {},
		});
		stubPool(rt);
		const observations = observeDelivery(rt);
		try {
			const talk = await rt.sendTalk("boss", "w1", "先别急着改，聊聊思路");
			assert(talk.ok, `纯对话必须照旧成功：${JSON.stringify(talk)}`);
			assert(
				observations.inserts.length === 1 && observations.inserts[0].name === "w1",
				`纯对话必须照常投递一条给成员：${JSON.stringify(observations.inserts.map((i) => i.name))}`,
			);
			assert(
				observations.inserts[0].text.includes("先别急着改"),
				`投递正文必须是这句对话：${observations.inserts[0].text}`,
			);
			assert(ledgerIds(fixture.paths).length === 0, "纯对话不得凭空写账本");
		} finally {
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

await check(
	"task-ledger-persist/A4-返工失败时不动成员上下文也不 emitViz：只把 ok:false 回给派活人",
	async () => {
		const fixture = freshProject("ledger-rework-fail-quiet");
		buildTeam(fixture);
		const viz = [];
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-rework-fail-quiet",
			deliverToBoss: () => {},
			onViz: (event) => viz.push(event),
		});
		stubPool(rt);
		const observations = observeDelivery(rt);
		let syncCalls = 0;
		const realSync = rt.syncMemberContext.bind(rt);
		rt.syncMemberContext = async (name, force) => {
			syncCalls += 1;
			return realSync(name, force);
		};
		const taskId = "t-20261203170000-rework-fail-quiet";
		try {
			await rt.insert("w1", "返工静默失败", { taskId });
			await rt.settlePending(3000);
			assert(
				readTaskLedger(fixture.paths).get(taskId)?.state === "pending_review",
				"前置：先进入 pending_review",
			);
			syncCalls = 0;
			viz.length = 0;
			const lock = await holdLockElsewhere(fixture.paths);
			assert(lock.ok, "前置：子进程必须真的占住项目锁");
			try {
				const talk = await rt.reworkTask("boss", taskId, `打回：${taskId} 补测试`);
				assert(!talk.ok, `锁忙返工必须显式失败：${JSON.stringify(talk)}`);
				assert(syncCalls === 0, `未生效的返工不得重锚成员上下文（syncCalls=${syncCalls}）`);
				assert(
					!viz.some((event) => event.messageKind === "talk"),
					`未生效的返工不得 emitViz 出一条对话消息：${JSON.stringify(viz.map((e) => e.messageKind))}`,
				);
				assert(observations.inserts.length === 0, "未生效的返工不得投递");
			} finally {
				await lock.release();
			}
		} finally {
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

await check(
	"task-ledger-persist/D7-原轮仍在跑时打回：只改 state/reportedDone，generation 与 run 快照逐字段不变，消息进当前回合",
	async () => {
		const fixture = freshProject("ledger-rework-inflight");
		buildTeam(fixture);
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-rework-inflight",
			deliverToBoss: () => {},
		});
		stubPool(rt);
		const observations = observeDelivery(rt);
		const started = Promise.withResolvers();
		const holdTurn = Promise.withResolvers();
		let runs = 0;
		rt.pool.runTask = async () => {
			runs += 1;
			started.resolve();
			return holdTurn.promise;
		};
		try {
			const created = await rt.createTask("w1", "回合未结束先交卷");
			const taskId = created.taskId;
			await started.promise;
			assert(rt.pending.has(taskId), "前置：原回合必须还在本进程 pending 里");
			// 成员先 report(done) 而回合还没结束：账本进 pending_review，pending 仍在且已 started。
			const member = rt.team.members.w1;
			rt.delivery.deliverReport(member, {
				kind: "report",
				generation: member.generation ?? 1,
				reportKind: "done",
				escalate: false,
				taskId,
				text: "先交卷，但还没收尾",
			});
			const before = readTaskLedger(fixture.paths).get(taskId);
			assert(before?.state === "pending_review", `前置：账本应进待验收：${JSON.stringify(before)}`);
			assert(rt.pending.get(taskId)?.started !== undefined, "前置：原轮的 pending 必须已 started");
			observations.inserts.length = 0;
			const runsBefore = runs;
			const talk = await rt.reworkTask("boss", taskId, `打回：${taskId} 先把收尾做完`);
			assert(talk.ok, `原轮仍在跑时的打回必须成功：${JSON.stringify(talk)}`);
			const after = readTaskLedger(fixture.paths).get(taskId);
			assert(after?.state === "active", `打回后账本必须回到 active：${JSON.stringify(after)}`);
			assert(after?.reportedDone === false, "打回后 reportedDone 必须清掉");
			assert(
				after?.generation === before?.generation,
				`原轮还在跑，generation 不许被换成新 pending 的：${before?.generation} → ${after?.generation}`,
			);
			assert(
				JSON.stringify(after?.run) === JSON.stringify(before?.run),
				`原轮还在跑，run 快照必须逐字段不变（尤其不能凭空多出 priorReportKey）：${JSON.stringify(before?.run)} → ${JSON.stringify(after?.run)}`,
			);
			assert(
				after?.run?.priorReportKey === undefined,
				`不得凭空造出 priorReportKey：${JSON.stringify(after?.run)}`,
			);
			assert(
				observations.inserts.length === 1 && observations.inserts[0].name === "w1",
				`消息必须进当前回合（insert 恰 1 条）：${JSON.stringify(observations.inserts.map((i) => i.name))}`,
			);
			assert(
				observations.inserts[0].text.includes("先把收尾做完"),
				`投递正文必须是这次打回：${observations.inserts[0].text}`,
			);
			assert(runs === runsBefore, `不得为原轮还在跑的工单另起回合：runs ${runsBefore} → ${runs}`);
			holdTurn.resolve({ status: "done", text: "收尾完成" });
			await rt.settlePending(5000);
		} finally {
			holdTurn.resolve({ status: "done", text: "收尾完成" });
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

await check(
	"task-ledger-persist/D8-真 active 的隔离工单追加指令：仍进该任务 worktree，账本 state/generation/run 一律不动",
	async () => {
		const fixture = freshGitProject("ledger-isolate-active-talk");
		buildTeam(fixture);
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-isolate-active-talk",
			deliverToBoss: () => {},
		});
		stubPool(rt);
		const observations = observeDelivery(rt);
		const observedDirs = [];
		const firstRun = Promise.withResolvers();
		const secondRun = Promise.withResolvers();
		const holdSecond = Promise.withResolvers();
		let runs = 0;
		rt.pool.runTask = async (name) => {
			runs += 1;
			observedDirs.push({ runs, memberDir: rt.pool.memberDir(name) });
			if (runs === 1) {
				firstRun.resolve();
				return { status: "done", text: "首轮完成" };
			}
			secondRun.resolve();
			return holdSecond.promise;
		};
		try {
			const created = await rt.createTask("w1", "隔离单追加指令", undefined, undefined, {
				isolate: true,
			});
			const taskId = created.taskId;
			await firstRun.promise;
			await rt.settlePending(5000);
			const wtRec = rt.worktreeOf(taskId);
			assert(
				wtRec !== undefined && existsSync(wtRec.path),
				`前置：隔离任务必须带真 worktree：${JSON.stringify(wtRec)}`,
			);
			assert(rt.pool.memberDir("w1") === undefined, "前置：首轮结束后成员应已复位主目录");
			// 造「另一前台还在跑这条真 active 隔离单」：账本回 active（带一份别台的 run 快照）、本进程没有它的 pending。
			const ledger = readTaskLedger(fixture.paths);
			const row = ledger.get(taskId);
			assert(row !== undefined, "前置：账本里应有这条");
			const foreignRun = {
				sessionId: "sess-other-front",
				sender: "boss",
				generation: 7,
				acceptedAt: 1700000000000,
			};
			row.state = "active";
			row.generation = 7;
			row.run = foreignRun;
			writeTaskLedger(fixture.paths, ledger);
			rt.tasks.reloadAssignedTasks();
			assert(!rt.pending.has(taskId), "前置：本进程不能有它的 pending（等价另一前台在跑）");
			// 这一轮 talk 自己那次 mutate 之后立刻抓一帧：新回合接手时会合法地重写 run，
			// 所以「talk 不许改 run/generation/state」只能在它自己那次 mutation 上验证。
			const talkSnapshots = [];
			const realMutate = rt.tasks.mutateAssignedTasks.bind(rt.tasks);
			rt.tasks.mutateAssignedTasks = (fn, opts) => {
				const result = realMutate(fn, opts);
				const snapshot = rt.assignedTasks.get(taskId);
				if (snapshot) talkSnapshots.push(JSON.parse(JSON.stringify(snapshot)));
				return result;
			};
			observations.inserts.length = 0;
			const talk = await rt.reworkTask("boss", taskId, `追加 ${taskId}：把日志也补上`);
			await secondRun.promise;
			assert(talk.ok, `真 active 隔离单追加指令必须成功：${JSON.stringify(talk)}`);
			assert(runs === 2, `必须为该 worktree 起一轮返工：runs=${runs}`);
			assert(
				observedDirs[1]?.memberDir === wtRec.path,
				`追加指令必须进该任务的 worktree：期望 ${wtRec.path}，实际 ${JSON.stringify(observedDirs)}`,
			);
			const ownMutation = talkSnapshots[0];
			assert(ownMutation !== undefined, `talk 必须至少落一次账本 mutate：${JSON.stringify(talkSnapshots)}`);
			// R4：切回 worktree 之前必须把 run 对齐到这次要跑的那一轮（否则会留下「账本说 active 但没有 run」）。
			assert(ownMutation.state === "active", `切目录返工后账本必须仍是 active：${JSON.stringify(ownMutation)}`);
			assert(
				ownMutation.run?.reworkWorktree?.path === wtRec.path,
				`run.reworkWorktree 必须指向该任务 worktree：${JSON.stringify(ownMutation.run)}`,
			);
			assert(
				typeof ownMutation.run?.reworkPrompt === "string" && ownMutation.run.reworkPrompt.includes("把日志也补上"),
				`run.reworkPrompt 必须带上这次追加的正文：${JSON.stringify(ownMutation.run?.reworkPrompt)}`,
			);
			// E4：R4 非 merge（新建 pending 切目录）必须走 `schedule`，run 正文就是这次 talk，不许退化成 defer。
			assert(
				ownMutation.run?.reworkPrompt === `[rework from boss]\n追加 ${taskId}：把日志也补上`,
				`R4 非 merge 的 run 正文必须就是本次 talk：${JSON.stringify(ownMutation.run?.reworkPrompt)}`,
			);
			assert(
				ownMutation.run?.priorReportKey !== undefined,
				`run 必须带上 priorReportKey 才能判断这一轮是否结算：${JSON.stringify(ownMutation.run)}`,
			);
			assert(
				observations.inserts.length === 0,
				`隔离追加指令不该再往主目录投一条：${JSON.stringify(observations.inserts.map((i) => i.name))}`,
			);
			const after = readTaskLedger(fixture.paths).get(taskId);
			assert(after?.state === "active", `账本 state 必须停在 active：${JSON.stringify(after)}`);
			holdSecond.resolve({ status: "done", text: "追加指令完成" });
			await rt.settlePending(5000);
		} finally {
			holdSecond.resolve({ status: "done", text: "追加指令完成" });
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

await check(
	"task-ledger-persist/D9-原地追加（R5）：成员已在该 worktree 里跑，账本被别的进程占着也必须 ok:true 并投递",
	async () => {
		const fixture = freshGitProject("ledger-isolate-inplace-talk");
		buildTeam(fixture);
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-isolate-inplace-talk",
			deliverToBoss: () => {},
		});
		stubPool(rt);
		const observations = observeDelivery(rt);
		const started = Promise.withResolvers();
		const holdTurn = Promise.withResolvers();
		let dirDuringTalk;
		const realRunTask = rt.pool.runTask;
		rt.pool.runTask = async (name, prompt) => {
			started.resolve();
			await holdTurn.promise;
			return realRunTask.call(rt.pool, name, prompt);
		};
		try {
			const created = await rt.createTask("w1", "隔离单原地追加", undefined, undefined, { isolate: true });
			const taskId = created.taskId;
			await started.promise;
			const wtRec = rt.worktreeOf(taskId);
			assert(wtRec !== undefined, "前置：隔离任务必须带 worktree");
			assert(
				rt.pool.memberDir("w1") === wtRec.path,
				`前置：成员必须已经在这个 worktree 里跑：${rt.pool.memberDir("w1")} vs ${wtRec.path}`,
			);
			let mutateCalls = 0;
			const realMutate = rt.tasks.mutateAssignedTasks.bind(rt.tasks);
			rt.tasks.mutateAssignedTasks = (fn, opts) => {
				mutateCalls += 1;
				return realMutate(fn, opts);
			};
			const before = ledgerBytes(fixture.paths);
			observations.inserts.length = 0;
			const lock = await holdLockElsewhere(fixture.paths);
			assert(lock.ok, "前置：子进程必须真的占住项目锁");
			try {
				const talk = await rt.reworkTask("boss", taskId, `追加 ${taskId}：顺手把日志也补上`);
				dirDuringTalk = rt.pool.memberDir("w1");
				assert(talk.ok, `原地追加不写基础事务，锁忙也必须成功：${JSON.stringify(talk)}`);
				// R5 投递后只尝试一次「补写返工正文」的单事务；外部锁仍被占着，这次补写只能失败，
				// 但它的失败绝不能回滚投递（否则就是拿无关锁忙拒掉已开跑成员的最新指令）：mutateCalls 恒为 1。
				assert(mutateCalls === 1, `原地追加只允许一次不拦投递的尽力补写：mutateCalls=${mutateCalls}`);
				assert(
					observations.inserts.length === 1 && observations.inserts[0].name === "w1",
					`原地追加必须立刻投递一条：${JSON.stringify(observations.inserts.map((i) => i.name))}`,
				);
				assert(
					observations.inserts[0].text.includes("顺手把日志也补上"),
					`投递正文必须是这次追加：${observations.inserts[0].text}`,
				);
				assert(sameBytes(before, ledgerBytes(fixture.paths)), "原地追加不得改动账本字节");
				assert(dirDuringTalk === wtRec.path, `投递时成员仍应在该 worktree：${dirDuringTalk}`);
				// 投递不能被锁忙牵连，但调用者必须看见「已送达、补写未登记（锁忙）」。
				assert(
					talk.message.includes("正文已送达") &&
						talk.message.includes("账本补写未登记") &&
						talk.message.includes("占用项目锁"),
					`锁忙补写失败必须回到回执里：${talk.message}`,
				);
			} finally {
				await lock.release();
			}
			holdTurn.resolve();
			await rt.settlePending(5000);
		} finally {
			holdTurn.resolve();
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

await check(
	"task-ledger-persist/D10-待启动返工追加（R2/R2b）：R2 真激活并刷 run、R2b 只翻状态，都不重复入队",
	async () => {
		const fixture = freshProject("ledger-rework-merge");
		buildTeam(fixture);
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-rework-merge",
			deliverToBoss: () => {},
		});
		stubPool(rt);
		const observations = observeDelivery(rt);
		let runs = 0;
		rt.pool.runTask = async () => {
			runs += 1;
			return { status: "done", text: "不该被跑到" };
		};
		const withRunId = "t-20261203170000-merge-run";
		const noRunId = "t-20261203170000-merge-norun";
		const baseRow = (taskId) => ({
			taskId,
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			text: `${taskId} 的正文`,
			state: "pending_review",
			reportedDone: false,
			reportPath: reportFile(fixture.paths, taskId),
			createdAt: Date.now(),
			generation: 1,
		});
		seedLedger(fixture.paths, [
			{
				...baseRow(withRunId),
				run: {
					sessionId: "sess-rework-merge",
					sender: "boss",
					generation: 1,
					acceptedAt: 1700000000000,
					reworkPrompt: "[talk from boss]\n第一次返工",
				},
			},
			baseRow(noRunId),
		]);
		rt.tasks.reloadAssignedTasks();
		const withRunPending = { taskId: withRunId, target: "w1", assigner: "boss", text: "正文", cancellation: new AbortController(), reworkPrompt: "[talk from boss]\n第一次返工" };
		const noRunPending = { taskId: noRunId, target: "w1", assigner: "boss", text: "正文", cancellation: new AbortController() };
		rt.pending.set(withRunId, withRunPending);
		rt.pending.set(noRunId, noRunPending);
		// 两条 pending 都已经排在独立回合上（`taskPromises` 有链）⇒ 投递方式是 `defer`：靠 pending 正文送达，不再 insert。
		rt.taskPromises.set(withRunId, Promise.resolve());
		rt.taskPromises.set(noRunId, Promise.resolve());
		try {
			// R2：行里有 run ⇒ 只把正文并进 run 快照。
			const talkR2 = await rt.reworkTask("boss", withRunId, `再补一句：${withRunId} 加断言`);
			assert(talkR2.ok, `R2 追加必须成功：${JSON.stringify(talkR2)}`);
			const r2Row = readTaskLedger(fixture.paths).get(withRunId);
			assert(
				r2Row?.run?.reworkPrompt?.includes("加断言") && r2Row?.run?.reworkPrompt?.includes("第一次返工"),
				`R2 必须把新正文并进 run.reworkPrompt：${JSON.stringify(r2Row?.run?.reworkPrompt)}`,
			);
			assert(
				r2Row?.state === "active" && r2Row?.reportedDone === false,
				`R2 必须真激活（否则成员跑完会被当成已报告过、整轮不结算）：${JSON.stringify(r2Row)}`,
			);
			assert(
				rt.pending.get(withRunId) === withRunPending && withRunPending.reworkPrompt.includes("加断言"),
				`R2 必须回写内存 pending.reworkPrompt：${withRunPending.reworkPrompt}`,
			);
			// 待启动 pending 上的同一段要求被重试再次提交：只保留一份，不重复追加。
			const r2Retry = await rt.reworkTask("boss", withRunId, `再补一句：${withRunId} 加断言`);
			assert(r2Retry.ok, `R2 重试必须成功：${JSON.stringify(r2Retry)}`);
			const r2RetryRow = readTaskLedger(fixture.paths).get(withRunId);
			assert(
				withRunPending.reworkPrompt.split(`再补一句：${withRunId} 加断言`).length - 1 === 1,
				`R2 重试不得把同一段正文追加两遍：${withRunPending.reworkPrompt}`,
			);
			assert(
				r2RetryRow?.run?.reworkPrompt?.split(`再补一句：${withRunId} 加断言`).length - 1 === 1,
				`R2 重试不得把同一段正文写两遍进 run：${JSON.stringify(r2RetryRow?.run?.reworkPrompt)}`,
			);
			// R2b：行里没有 run ⇒ 只翻 state，不造 run、不再排队。
			const talkR2b = await rt.reworkTask("boss", noRunId, `再补一句：${noRunId} 加断言`);
			assert(talkR2b.ok, `R2b 追加必须成功：${JSON.stringify(talkR2b)}`);
			const r2bRow = readTaskLedger(fixture.paths).get(noRunId);
			assert(r2bRow?.state === "active" && r2bRow?.reportedDone === false, `R2b 必须翻回 active：${JSON.stringify(r2bRow)}`);
			assert(r2bRow?.run === undefined, `R2b 不得凭空造 run：${JSON.stringify(r2bRow?.run)}`);
			assert(
				noRunPending.reworkPrompt?.includes("加断言"),
				`R2b 必须把正文回写到内存 pending：${noRunPending.reworkPrompt}`,
			);
			assert(runs === 0, `R2/R2b 都不许另起回合：runs=${runs}`);
			assert(
				observations.inserts.length === 0,
				`已有驱动者的 pending 只靠 pending.reworkPrompt 送达，不许再 insert（否则同一正文投两次）：${JSON.stringify(observations.inserts.map((i) => i.name))}`,
			);
		} finally {
			rt.taskPromises.delete(withRunId);
			rt.taskPromises.delete(noRunId);
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

await check(
	"task-ledger-persist/E5(R2)-已排队的 pending（taskPromises 驱动）再追加：只并正文不 insert，账本真激活",
	async () => {
		const fixture = freshProject("ledger-r2-driven");
		buildTeam(fixture);
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-r2-driven",
			deliverToBoss: () => {},
		});
		stubPool(rt);
		const observations = observeDelivery(rt);
		const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
		const waitFor = async (predicate, label) => {
			for (let i = 0; i < 400; i += 1) {
				if (predicate()) return;
				await sleep(10);
			}
			assert(false, label);
		};
		let runs = 0;
		const gate = Promise.withResolvers();
		rt.pool.runTask = async () => {
			runs += 1;
			await gate.promise;
			return { status: "done", text: "长任务完成" };
		};
		const taskId = "t-20261203180000-r2-driven";
		try {
			// 先用一条长任务占住成员队列：后面那条返工 pending 才会停在「已挂链（taskPromises 有它）、还没开跑」。
			// 顺序很要紧：`insert` 的 `hasPausedTask` 会把账本里还没出报告的待验收行当成「暂停中的任务」，先建单再落种子才不被挡。
			await rt.createTask("w1", "占住队列的长任务");
			await waitFor(() => runs === 1, "前置：占位长任务必须已经开始跑");
		} catch (error) {
			gate.resolve();
			await rt.stopAndWait();
			rt.stop();
			throw error;
		}
		seedLedger(fixture.paths, [
			{
				taskId,
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				text: `${taskId} 的正文`,
				state: "pending_review",
				reportedDone: true,
				reportPath: reportFile(fixture.paths, taskId),
				createdAt: Date.now(),
				generation: 1,
				run: {
					sessionId: "sess-r2-driven",
					sender: "boss",
					generation: 1,
					acceptedAt: 1700000000000,
					reworkPrompt: "[talk from boss]\n第一次返工",
				},
			},
		]);
		rt.tasks.reloadAssignedTasks();
		try {
			const pendingEntry = {
				taskId,
				target: "w1",
				assigner: "boss",
				text: "正文",
				cancellation: new AbortController(),
				reworkPrompt: "[talk from boss]\n第一次返工",
			};
			const notQueued = rt.tasks.startRework(
				taskId,
				{
					pending: pendingEntry,
					prompt: pendingEntry.reworkPrompt,
					merge: false,
					reportPath: reportFile(fixture.paths, taskId),
				},
				reportFile(fixture.paths, taskId),
			);
			assert(notQueued === undefined, `前置：返工 pending 必须真入队：${notQueued}`);
			assert(rt.taskPromises.has(taskId), "前置：入队后 taskPromises 必须有这条链（驱动者）");
			assert(rt.pending.get(taskId)?.started === undefined, "前置：被长任务挡着，这条 pending 还没开跑");
			const runsBefore = runs;
			observations.inserts.length = 0;
			const talk = await rt.reworkTask("boss", taskId, `再补一句：${taskId} 加断言`);
			assert(talk.ok, `R2 追加必须成功：${JSON.stringify(talk)}`);
			const row = readTaskLedger(fixture.paths).get(taskId);
			assert(
				row?.state === "active" && row?.reportedDone === false,
				`R2 必须把账本翻回 active/reportedDone=false（否则结算走 alreadyReportedDone）：${JSON.stringify(row)}`,
			);
			assert(
				row?.run?.reworkPrompt?.includes("加断言") && row?.run?.reworkPrompt?.includes("第一次返工"),
				`R2 的 run 正文必须同时含旧正文与新正文：${JSON.stringify(row?.run?.reworkPrompt)}`,
			);
			assert(
				rt.pending.get(taskId) === pendingEntry && pendingEntry.reworkPrompt.includes("加断言"),
				`R2 必须回写内存 pending.reworkPrompt：${pendingEntry.reworkPrompt}`,
			);
			assert(
				observations.inserts.length === 0,
				`已排队的 pending 不许再 insert（会把同一正文投两次）：${JSON.stringify(observations.inserts.map((item) => item.name))}`,
			);
			assert(runs === runsBefore, `已排队的 pending 不许再起回合：runs=${runs}（before=${runsBefore}）`);
		} finally {
			gate.resolve();
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

await check(
	"task-ledger-persist/E6(R2)-无驱动者的 pending 必须真入队（schedule）：run 记下 worktree、那一轮 prompt 带新正文、不 insert",
	async () => {
		const fixture = freshGitProject("ledger-r2-defer");
		buildTeam(fixture);
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-r2-defer",
			deliverToBoss: () => {},
		});
		stubPool(rt);
		const observations = observeDelivery(rt);
		const prompts = [];
		observations.prompts = prompts;
		let runs = 0;
		// 返工那一轮卡在 gate 上：跑起来之后、收尾之前读账本，才能看到 `run` 快照。
		const runGate = Promise.withResolvers();
		rt.pool.runTask = async (_name, text) => {
			runs += 1;
			prompts.push({ text });
			if (runs > 1) await runGate.promise;
			return { status: "done", text: "完成" };
		};
		try {
			const created = await rt.createTask("w1", "未驱动 pending 追加", undefined, undefined, { isolate: true });
			const taskId = created.taskId;
			await rt.settlePending(5000);
			const wtRec = rt.worktreeOf(taskId);
			assert(wtRec !== undefined, "前置：隔离任务必须留下 worktree");
			assert(rt.pool.memberDir("w1") !== wtRec.path, `前置：成员必须已回到主目录：${rt.pool.memberDir("w1")}`);
			rt.pending.delete(taskId);
			const ledger = readTaskLedger(fixture.paths);
			const row = ledger.get(taskId);
			row.state = "pending_review";
			row.reportedDone = true;
			row.run = {
				sessionId: "sess-r2-defer",
				sender: "boss",
				generation: 1,
				acceptedAt: 1700000000000,
				reworkPrompt: "[talk from boss]\n第一次返工",
			};
			writeTaskLedger(fixture.paths, ledger);
			rt.tasks.reloadAssignedTasks();
			const pendingEntry = {
				taskId,
				target: "w1",
				assigner: "boss",
				text: "正文",
				generation: 1,
				cancellation: new AbortController(),
				reworkPrompt: "[talk from boss]\n第一次返工",
				reworkWorktree: wtRec,
			};
			rt.pending.set(taskId, pendingEntry);
			const runsBefore = runs;
			observations.inserts.length = 0;
			prompts.length = 0;
			const talk = await rt.reworkTask("boss", taskId, `再补一句：${taskId} 加断言`);
			assert(talk.ok, `未驱动 pending 必须真入队，ok:true：${JSON.stringify(talk)}`);
			// 没有任何驱动者 ⇒ `schedule`：这一轮必须自己把 pending 挂上队列并跑起来（否则正文静默丢失）。
			for (let i = 0; i < 400 && runs === runsBefore; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
			assert(
				observations.inserts.length === 0,
				`schedule 不许再 insert（入队已经能送出正文）：${observations.inserts.length}`,
			);
			assert(runs === runsBefore + 1, `未驱动 pending 必须恰好入队跑一次：runs=${runs}（before=${runsBefore}）`);
			assert(
				prompts.length === 1 && reworkPromptReaches(prompts[0].text, readTaskLedger(fixture.paths).get(taskId), "加断言"),
				`起跑提示必须指向最新契约且新正文不丢（prompt 或账本恰一处）：${JSON.stringify(prompts.map((item) => item.text))}`,
			);
			const after = readTaskLedger(fixture.paths).get(taskId);
			assert(
				after?.run?.reworkPrompt?.includes("加断言") && after?.run?.reworkPrompt?.includes("第一次返工"),
				`那一轮开跑时账本 run 必须是合并正文：${JSON.stringify(after?.run?.reworkPrompt)}`,
			);
			assert(
				after?.run?.reworkWorktree?.path === wtRec.path,
				`那一轮开跑时账本 run 必须记着 pending 绑的 worktree：${JSON.stringify(after?.run?.reworkWorktree)}`,
			);
			assert(
				pendingEntry.reworkPrompt.includes("加断言"),
				`正文必须并进内存 pending 才能被那一轮读到：${pendingEntry.reworkPrompt}`,
			);
			assert(after?.state === "active" && after?.reportedDone === false, `R2 必须真激活：${JSON.stringify(after)}`);
		} finally {
			runGate.resolve();
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

await check(
	"task-ledger-persist/E7(R4)-merge 不丢正文：账本 run 用合并正文、内存 pending 已并、不重复入队也不 insert",
	async () => {
		const fixture = freshGitProject("ledger-r4-merge");
		buildTeam(fixture);
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-r4-merge",
			deliverToBoss: () => {},
		});
		stubPool(rt);
		const observations = observeDelivery(rt);
		let runs = 0;
		rt.pool.runTask = async () => {
			runs += 1;
			return { status: "done", text: "第一轮完成" };
		};
		try {
			const created = await rt.createTask("w1", "隔离单切目录追加", undefined, undefined, { isolate: true });
			const taskId = created.taskId;
			await rt.settlePending(5000);
			const wtRec = rt.worktreeOf(taskId);
			assert(wtRec !== undefined, "前置：隔离任务必须留下 worktree");
			assert(rt.pool.memberDir("w1") !== wtRec.path, `前置：成员必须已回到主目录：${rt.pool.memberDir("w1")}`);
			rt.pending.delete(taskId);
			const ledger = readTaskLedger(fixture.paths);
			const row = ledger.get(taskId);
			// 造「别的前台把这条 active 单的 pending（绑着该 worktree、尚未启动）留在了本进程」。
			row.state = "active";
			row.reportedDone = true;
			row.run = {
				sessionId: "sess-r4-merge",
				sender: "boss",
				generation: 1,
				acceptedAt: 1700000000000,
				reworkPrompt: "[talk from boss]\n第一次返工",
			};
			writeTaskLedger(fixture.paths, ledger);
			rt.tasks.reloadAssignedTasks();
			const pendingEntry = {
				taskId,
				target: "w1",
				assigner: "boss",
				text: "正文",
				cancellation: new AbortController(),
				reworkPrompt: "[talk from boss]\n第一次返工",
				reworkWorktree: wtRec,
			};
			rt.pending.set(taskId, pendingEntry);
			// 这条 pending 已排在独立回合上（`taskPromises` 有链）⇒ `defer`，靠 pending 正文送达。
			rt.taskPromises.set(taskId, Promise.resolve());
			const runsBefore = runs;
			observations.inserts.length = 0;
			const talk = await rt.reworkTask("boss", taskId, `再补一句：${taskId} 加断言`);
			assert(talk.ok, `R4 merge 必须成功：${JSON.stringify(talk)}`);
			const after = readTaskLedger(fixture.paths).get(taskId);
			assert(
				after?.run?.reworkPrompt?.includes("加断言"),
				`R4 merge 的 run 必须用合并后的正文（旧值会被新指令丢掉）：${JSON.stringify(after?.run?.reworkPrompt)}`,
			);
			assert(
				after?.run?.reworkWorktree?.path === wtRec.path,
				`R4 merge 的 run 必须指向该 worktree：${JSON.stringify(after?.run?.reworkWorktree)}`,
			);
			assert(
				pendingEntry.reworkPrompt.includes("加断言"),
				`R4 merge 必须回写内存 pending.reworkPrompt：${pendingEntry.reworkPrompt}`,
			);
			assert(observations.inserts.length === 0, `defer 一律不 insert：${observations.inserts.length}`);
			assert(runs === runsBefore, `merge 的 pending 已排过队，不得重复入队：runs=${runs}（before=${runsBefore}）`);
			assert(after?.state === "active", `R4 后账本必须停在 active：${JSON.stringify(after?.state)}`);
		} finally {
			rt.taskPromises.clear();
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

await check(
	"task-ledger-persist/E8(R3)-原轮在跑时打回：正文只走 steer（insert 一条全文），generation/run 逐字段不变、pending 正文不被覆盖",
	async () => {
		const fixture = freshProject("ledger-r3-join");
		buildTeam(fixture);
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-r3-join",
			deliverToBoss: () => {},
		});
		stubPool(rt);
		const observations = observeDelivery(rt);
		let runs = 0;
		rt.pool.runTask = async () => {
			runs += 1;
			return { status: "done", text: "不该被跑到" };
		};
		const taskId = "t-20261203181000-r3-join";
		const seededRun = {
			sessionId: "sess-r3-join",
			sender: "boss",
			generation: 3,
			acceptedAt: 1700000000000,
			reworkPrompt: "[talk from boss]\n第一次返工",
			started: { at: 1700000001000 },
		};
		seedLedger(fixture.paths, [
			{
				taskId,
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				text: `${taskId} 的正文`,
				state: "pending_review",
				reportedDone: true,
				reportPath: reportFile(fixture.paths, taskId),
				createdAt: Date.now(),
				generation: 3,
				run: { ...seededRun },
			},
		]);
		rt.tasks.reloadAssignedTasks();
		const pendingEntry = {
			taskId,
			target: "w1",
			assigner: "boss",
			text: "正文",
			generation: 3,
			cancellation: new AbortController(),
			reworkPrompt: "[talk from boss]\n第一次返工",
			started: { at: 1700000001000 },
			// R3 的前提是**目录已就绪**（`dirReady`）：只有 `started` 而没就绪属于「窗口」，
			// 那时正文还得并进 `reworkPrompt`（见 E13），判 `defer` 而不是 steer。
			dirReady: true,
		};
		rt.pending.set(taskId, pendingEntry);
		try {
			const text = `再补一句：${taskId} 再加点注释`;
			const talk = await rt.reworkTask("boss", taskId, text);
			assert(talk.ok, `R3 打回必须成功：${JSON.stringify(talk)}`);
			assert(
				observations.inserts.length === 1,
				`R3 的原轮在跑，正文只能靠 steer 送一条：${JSON.stringify(observations.inserts.map((item) => item.name))}`,
			);
			assert(
				observations.inserts[0].text === `[rework from boss]\n${text}`,
				`steer 的正文必须是本次 talk 全文：${JSON.stringify(observations.inserts[0].text)}`,
			);
			const row = readTaskLedger(fixture.paths).get(taskId);
			assert(
				row?.state === "active" && row?.reportedDone === false,
				`R3 必须翻回 active/reportedDone=false：${JSON.stringify(row)}`,
			);
			assert(row?.generation === 3, `R3 不得改 generation：${row?.generation}`);
			assert(
				JSON.stringify(row?.run) === JSON.stringify(seededRun),
				`R3 不得改 run 快照（原回合的活凭据）：${JSON.stringify(row?.run)}`,
			);
			assert(
				pendingEntry.reworkPrompt === "[talk from boss]\n第一次返工",
				`R3 的 pending 正文不许被覆盖（那一轮提示词早已定稿）：${pendingEntry.reworkPrompt}`,
			);
			assert(runs === 0, `R3 不得另起回合：runs=${runs}`);
		} finally {
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

await check(
	"task-ledger-persist/E9(R2)-pending 由 insert 驱动（concurrentTasks 有它）：正文只能再 insert 一条，不改队列也不入队",
	async () => {
		const fixture = freshProject("ledger-r2-instdriven");
		buildTeam(fixture);
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-r2-instdriven",
			deliverToBoss: () => {},
		});
		stubPool(rt);
		const observations = observeDelivery(rt);
		let runs = 0;
		rt.pool.runTask = async () => {
			runs += 1;
			return { status: "done", text: "不该被跑到" };
		};
		const taskId = "t-20261203182000-r2-instdriven";
		seedLedger(fixture.paths, [
			{
				taskId,
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				text: `${taskId} 的正文`,
				state: "pending_review",
				reportedDone: true,
				reportPath: reportFile(fixture.paths, taskId),
				createdAt: Date.now(),
				generation: 1,
				run: {
					sessionId: "sess-r2-instdriven",
					sender: "boss",
					generation: 1,
					acceptedAt: 1700000000000,
					reworkPrompt: "[talk from boss]\n第一次返工",
				},
			},
		]);
		rt.tasks.reloadAssignedTasks();
		const pendingEntry = {
			taskId,
			target: "w1",
			assigner: "boss",
			text: "正文",
			generation: 1,
			cancellation: new AbortController(),
			reworkPrompt: "[talk from boss]\n第一次返工",
		};
		rt.pending.set(taskId, pendingEntry);
		// 这条 pending 的正文当初是 insert 进别人那一轮的（`concurrentTasks` 有它、`taskPromises` 没有）：
		// 没有任何回合会再读 `pending.reworkPrompt`，所以既不能 defer（丢正文）也不能 schedule（双执行）。
		rt.concurrentTasks.add(taskId);
		try {
			const text = `再补一句：${taskId} 加断言`;
			const talk = await rt.reworkTask("boss", taskId, text);
			assert(talk.ok, `insert 驱动的 pending 追加必须成功：${JSON.stringify(talk)}`);
			assert(
				observations.inserts.length === 1,
				`insert 驱动的 pending 只能再 insert 一条：${JSON.stringify(observations.inserts.map((item) => item.name))}`,
			);
			assert(
				observations.inserts[0].text === `[rework from boss]\n${text}`,
				`insert 的正文必须是本次 talk 全文：${JSON.stringify(observations.inserts[0].text)}`,
			);
			assert(runs === 0, `insert 驱动的追加不得另起回合：runs=${runs}`);
			const row = readTaskLedger(fixture.paths).get(taskId);
			assert(
				row?.state === "active" && row?.reportedDone === false,
				`R2 必须真激活：${JSON.stringify(row)}`,
			);
			assert(
				row?.run?.reworkPrompt?.includes("加断言") && row?.run?.reworkPrompt?.includes("第一次返工"),
				`R2 的 run 正文必须同时含旧正文与新正文：${JSON.stringify(row?.run?.reworkPrompt)}`,
			);
			assert(
				pendingEntry.reworkPrompt.includes("加断言"),
				`内存 pending 也要并进新正文（同一实例）：${pendingEntry.reworkPrompt}`,
			);
		} finally {
			rt.concurrentTasks.delete(taskId);
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

// ---------------------------------------------------------------- E10–E14. 窗口（started 但目录未就绪）与 R4 覆写活 run

/**
 * 把投递/回合与「投递那一刻成员所在的目录」一起记下来。
 * `stubPool` 已经把 `insert`/`runTask` 换成桩函数，这里在桩上再套一层，只观察不改行为。
 */
function observeDirs(runtime) {
	const inserts = [];
	const prompts = [];
	const realInsert = runtime.pool.insert.bind(runtime.pool);
	runtime.pool.insert = async (name, text, ...rest) => {
		inserts.push({ name, text, dir: runtime.pool.memberDir(name) });
		return realInsert(name, text, ...rest);
	};
	const realRunTask = runtime.pool.runTask.bind(runtime.pool);
	runtime.pool.runTask = async (name, text, ...rest) => {
		prompts.push({ name, text, dir: runtime.pool.memberDir(name) });
		return realRunTask(name, text, ...rest);
	};
	return { inserts, prompts };
}

/** 手造「活回合」的 pending：账本行是 active、本进程这条 pending 已 started（可带 dirReady）。 */
function liveRoundPending(taskId, wtRec, { generation, dirReady, prompt }) {
	const started = { at: 1700000001000, ...(wtRec ? { worktree: { path: wtRec.path, createdAt: wtRec.createdAt } } : {}) };
	return {
		taskId,
		target: "w1",
		assigner: "boss",
		text: "正文",
		generation,
		cancellation: new AbortController(),
		...(prompt ? { reworkPrompt: prompt } : {}),
		...(wtRec ? { reworkWorktree: wtRec } : {}),
		started,
		...(dirReady ? { dirReady: true } : {}),
	};
}

await check(
	"task-ledger-persist/E10(R4 started)-活回合的 run 是它自己的凭据：本轮只 join，run/generation 逐字段不变、投递恰一条",
	async () => {
		const fixture = freshGitProject("ledger-r4-started");
		buildTeam(fixture);
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-r4-started",
			deliverToBoss: () => {},
		});
		stubPool(rt);
		const observations = observeDelivery(rt);
		rt.pool.runTask = async () => {
			throw new Error("R4-started 不得另起回合");
		};
		const taskId = "t-20261203200000-r4-started";
		const { createWorktree, removeWorktree } = await load("workflow/worktree.js");
		const { readMemberTasksFromDisk } = await load("rack/member-tasks.js");
		// 真 worktree：另一前台正跑这一单时，本进程没有把成员绑进该目录（memberDir 为 undefined），才走 R4 分支。
		const wtRec = createWorktree({ root: fixture.dir, taskId, owner: "w1", department: "修复部", assigner: "boss" });
		const oldRework = "上一轮返工：先把旧日志删掉";
		const seededRun = {
			sessionId: "sess-r4-started",
			sender: "boss",
			generation: 5,
			acceptedAt: 1700000000000,
			started: { at: 1700000001000, worktree: { ...wtRec } },
			reworkPrompt: "[talk from boss]\n第一次返工",
			priorReportKey: "k-1",
		};
		seedLedger(fixture.paths, [
			{
				taskId,
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				text: `${taskId} 的正文`,
				state: "active",
				reportedDone: false,
				reportPath: reportFile(fixture.paths, taskId),
				createdAt: Date.now(),
				generation: 5,
				lastReworkText: oldRework,
				run: JSON.parse(JSON.stringify(seededRun)),
			},
		]);
		rt.tasks.reloadAssignedTasks();
		// 活回合：已 started 且目录已就绪，但成员此刻不在那个 worktree（等价另一前台正跑着，本进程被叫来追加指令）。
		// 注意这里不给 `reworkPrompt` 之外的正文：R4 的判据正是「active 且成员不在该 worktree」。
		const pendingEntry = liveRoundPending(taskId, wtRec, { generation: 5, dirReady: true, prompt: seededRun.reworkPrompt });
		rt.pending.set(taskId, pendingEntry);
		try {
			const text = `再补一句：${taskId} 把日志也补上`;
			const rowBefore = JSON.stringify(readTaskLedger(fixture.paths).get(taskId));
			const talk = await rt.reworkTask("boss", taskId, text);
			assert(talk.ok, `R4-started 追加指令必须成功：${JSON.stringify(talk)}`);
			// 正文只能 steer 进那一轮：一条 insert、不另起回合。
			assert(
				observations.inserts.length === 1,
				`R4-started 的正文只能 steer 一条：${JSON.stringify(observations.inserts.map((i) => i.name))}`,
			);
			assert(
				observations.inserts[0].text === `[rework from boss]\n${text}`,
				`steer 的正文必须是本次 talk 全文：${JSON.stringify(observations.inserts[0].text)}`,
			);
			const rowAfter = JSON.stringify(readTaskLedger(fixture.paths).get(taskId));
			// 行状态本身不改（已是 active）；关键是 run 快照逐字段不变 —— 抹掉 `started` 会让恢复流程当它「没开跑」再起一轮。
			const after = readTaskLedger(fixture.paths).get(taskId);
			assert(
				JSON.stringify(after?.run) === JSON.stringify(seededRun),
				`R4-started 不得覆写活回合的 run 快照：期望 ${JSON.stringify(seededRun)}，实际 ${JSON.stringify(after?.run)}`,
			);
			assert(after?.generation === 5, `R4-started 不得改 generation：${after?.generation}`);
			assert(
				rowBefore === rowAfter || after?.state === "active",
				`R4-started 只允许把行翻成 active：${JSON.stringify(after?.state)}`,
			);
			assert(
				pendingEntry.reworkPrompt === seededRun.reworkPrompt,
				`R4-started 不得覆盖内存 pending 的正文（那一轮提示词早已定稿）：${pendingEntry.reworkPrompt}`,
			);
			// 这次返工已经进了同一个账本事务：最新要求必须随本次激活一起落盘，而不是继续留着上一轮。
			assert(after?.lastReworkText === text, `R4-started 必须把最新返工要求写进账本：${JSON.stringify(after?.lastReworkText)}`);
			const bossView = rt.getTaskText({ taskId });
			const memberView = readMemberTasksFromDisk(rt.paths.root, "w1", "worker", taskId);
			assert(
				bossView.includes(`[最新返工要求]\n${text}`) && !bossView.includes(oldRework),
				`get_task 必须展示最新返工要求：${bossView}`,
			);
			assert(
				memberView.includes(`[最新返工要求]\n${text}`) && !memberView.includes(oldRework),
				`成员 [TASKS] 必须展示最新返工要求：${memberView}`,
			);
		} finally {
			await rt.stopAndWait();
			rt.stop();
			removeWorktree(wtRec, { force: true });
		}
	},
);

await check(
	"task-ledger-persist/E10b(R5 started)-原地追加进已开跑的回合也必须把最新返工要求写回账本，get_task 与成员 [TASKS] 同步",
	async () => {
		const fixture = freshGitProject("ledger-r5-started-persist");
		buildTeam(fixture);
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-r5-started-persist",
			deliverToBoss: () => {},
		});
		stubPool(rt);
		const observations = observeDelivery(rt);
		const { readMemberTasksFromDisk } = await load("rack/member-tasks.js");
		const started = Promise.withResolvers();
		const holdTurn = Promise.withResolvers();
		const realRunTask = rt.pool.runTask;
		rt.pool.runTask = async (name, prompt) => {
			started.resolve();
			await holdTurn.promise;
			return realRunTask.call(rt.pool, name, prompt);
		};
		try {
			const created = await rt.createTask("w1", "原地追加也要持久化", undefined, undefined, { isolate: true });
			const taskId = created.taskId;
			await started.promise;
			const wtRec = rt.worktreeOf(taskId);
			assert(wtRec !== undefined, "前置：隔离任务必须带 worktree");
			assert(
				rt.pool.memberDir("w1") === wtRec.path,
				`前置：成员必须已经在这个 worktree 里跑：${rt.pool.memberDir("w1")} vs ${wtRec.path}`,
			);
			const oldRework = "上一轮返工：先修缓存边界";
			const row = readTaskLedger(fixture.paths).get(taskId);
			assert(row !== undefined, "前置：账本必须有这条工单");
			appendLedger(fixture.paths, [{ ...row, lastReworkText: oldRework }]);
			rt.tasks.reloadAssignedTasks(true);
			const runBefore = JSON.stringify(readTaskLedger(fixture.paths).get(taskId)?.run);
			observations.inserts.length = 0;
			const text = `再补一句 ${taskId}：把指标也补上`;
			const talk = await rt.reworkTask("boss", taskId, text);
			assert(talk.ok, `原地追加必须成功：${JSON.stringify(talk)}`);
			assert(
				!talk.message.includes("补写未登记"),
				`无竞争时补写必须成功、回执不得带未登记附注：${talk.message}`,
			);
			assert(
				observations.inserts.length === 1 && observations.inserts[0].name === "w1",
				`原地追加必须投递一条：${JSON.stringify(observations.inserts.map((i) => i.name))}`,
			);
			assert(observations.inserts[0].text.includes("把指标也补上"), `投递正文必须是这次追加：${observations.inserts[0].text}`);
			const after = readTaskLedger(fixture.paths).get(taskId);
			assert(after?.state === "active", `原地追加不得改状态：${JSON.stringify(after?.state)}`);
			assert(after?.lastReworkText === text, `R5-started 必须把最新返工要求写回账本：${JSON.stringify(after?.lastReworkText)}`);
			assert(
				JSON.stringify(after?.run) === runBefore,
				`R5-started 不得改活回合的 run 快照：期望 ${runBefore}，实际 ${JSON.stringify(after?.run)}`,
			);
			const bossView = rt.getTaskText({ taskId });
			const memberView = readMemberTasksFromDisk(rt.paths.root, "w1", "worker", taskId);
			assert(
				bossView.includes(`[最新返工要求]\n${text}`) && !bossView.includes(oldRework),
				`get_task 必须展示最新返工要求：${bossView}`,
			);
			assert(
				memberView.includes(`[最新返工要求]\n${text}`) && !memberView.includes(oldRework),
				`成员 [TASKS] 必须展示最新返工要求：${memberView}`,
			);
			holdTurn.resolve();
			await rt.settlePending(5000);
		} finally {
			holdTurn.resolve();
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

await check(
	"task-ledger-persist/E10c(R5 conflict)-投递期间另一条已接受返工先登记：不覆盖先登记文本，回执报冲突",
	async () => {
		const fixture = freshGitProject("ledger-r5-conflict");
		buildTeam(fixture);
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-r5-conflict",
			deliverToBoss: () => {},
		});
		stubPool(rt);
		const observations = observeDelivery(rt);
		const started = Promise.withResolvers();
		const holdTurn = Promise.withResolvers();
		const realRunTask = rt.pool.runTask;
		rt.pool.runTask = async (name, prompt) => {
			started.resolve();
			await holdTurn.promise;
			return realRunTask.call(rt.pool, name, prompt);
		};
		const realInsert = rt.pool.insert;
		let injected = false;
		try {
			const created = await rt.createTask("w1", "并发返工冲突", undefined, undefined, { isolate: true });
			const taskId = created.taskId;
			await started.promise;
			// 本条 await insert 期间，另一条已接受返工完成登记（run 不动）：CAS 基准是投递前那一版，
			// 于后到的本条必须看见「先登记文本 ≠ 旧值」并报冲突，而不是把它当旧值覆盖。
			rt.pool.insert = async (name, text) => {
				const row = readTaskLedger(fixture.paths).get(taskId);
				assert(row !== undefined, "前置：账本行在");
				appendLedger(fixture.paths, [{ ...row, lastReworkText: "另一条先登记的正文" }]);
				injected = true;
				return realInsert(name, text);
			};
			const text = `再补一句 ${taskId}：本条后到`;
			const talk = await rt.reworkTask("boss", taskId, text);
			assert(talk.ok, `投递已成功，返工不得失败：${JSON.stringify(talk)}`);
			assert(injected, "前置：投递期间必须真的写入另一条登记");
			assert(
				observations.inserts.length === 1,
				`成功投递只允许一条、不得重发：${JSON.stringify(observations.inserts.map((i) => i.name))}`,
			);
			assert(
				talk.message.includes("补写未登记") &&
					talk.message.includes("先登记") &&
					talk.message.includes("另一条先登记的正文"),
				`回执必须报冲突并给出当前已登记文本：${talk.message}`,
			);
			const after = readTaskLedger(fixture.paths).get(taskId);
			assert(
				after?.lastReworkText === "另一条先登记的正文",
				`后到正文绝不能覆盖先登记文本：${JSON.stringify(after?.lastReworkText)}`,
			);
		} finally {
			holdTurn.resolve();
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

await check(
	"task-ledger-persist/E10d(R5 stale)-投递期间工单换轮：CAS 按 run 身份拒写，回执说明以 get_task 为准",
	async () => {
		const fixture = freshGitProject("ledger-r5-stale");
		buildTeam(fixture);
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-r5-stale",
			deliverToBoss: () => {},
		});
		stubPool(rt);
		const observations = observeDelivery(rt);
		const started = Promise.withResolvers();
		const holdTurn = Promise.withResolvers();
		const realRunTask = rt.pool.runTask;
		rt.pool.runTask = async (name, prompt) => {
			started.resolve();
			await holdTurn.promise;
			return realRunTask.call(rt.pool, name, prompt);
		};
		const realInsert = rt.pool.insert;
		let injected = false;
		try {
			const created = await rt.createTask("w1", "并发返工换轮", undefined, undefined, { isolate: true });
			const taskId = created.taskId;
			await started.promise;
			// 旧正文先落账本，且注入只换 run 身份、原样保留旧正文：这样「拒写」只能由 run 身份 CAS 单独判出，
			// 不能靠注入文案里出现「换轮」或旧正文已被改写来蒙混过关（回执判据也必须来自账本事实）。
			const oldRework = "上一轮要求：先保持缓存边界";
			const row = readTaskLedger(fixture.paths).get(taskId);
			assert(row !== undefined && row.run !== undefined, "前置：账本行与 run 快照都在");
			appendLedger(fixture.paths, [{ ...row, lastReworkText: oldRework }]);
			rt.tasks.reloadAssignedTasks(true);
			observations.inserts.length = 0;
			rt.pool.insert = async (name, text) => {
				const current = readTaskLedger(fixture.paths).get(taskId);
				assert(current !== undefined && current.run !== undefined, "前置：投递期间账本行与 run 快照都在");
				// 只换 run 身份（generation/acceptedAt），lastReworkText 保持上一轮旧值。
				appendLedger(fixture.paths, [
					{
						...current,
						run: { ...current.run, generation: (current.run.generation ?? 1) + 1, acceptedAt: (current.run.acceptedAt ?? 0) + 1000 },
					},
				]);
				injected = true;
				return realInsert(name, text);
			};
			const text = `再补一句 ${taskId}：跟着旧轮`;
			const talk = await rt.reworkTask("boss", taskId, text);
			assert(talk.ok, `投递已成功，返工不得失败：${JSON.stringify(talk)}`);
			assert(injected, "前置：投递期间必须真的换轮");
			assert(
				observations.inserts.length === 1,
				`成功投递只允许一条、不得重发：${JSON.stringify(observations.inserts.map((i) => i.name))}`,
			);
			assert(
				talk.message.includes("补写未登记") &&
					talk.message.includes("已换轮、状态或归属已变") &&
					talk.message.includes("get_task"),
				`换轮时回执必须命中明确的 stale 附注并以 get_task 为准：${talk.message}`,
			);
			const after = readTaskLedger(fixture.paths).get(taskId);
			assert(
				after?.lastReworkText === oldRework,
				`换轮后的登记绝不能被旧轮正文覆盖，旧值必须保留：${JSON.stringify(after?.lastReworkText)}`,
			);
		} finally {
			holdTurn.resolve();
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

await check(
	"task-ledger-persist/E10e(R5 CAS)-投递等待期并行登记不同正文：同文也不得事务外早退而漏报冲突",
	async () => {
		const fixture = freshGitProject("ledger-r5-same-base");
		buildTeam(fixture);
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-r5-same-base",
			deliverToBoss: () => {},
		});
		stubPool(rt);
		const observations = observeDelivery(rt);
		const started = Promise.withResolvers();
		const holdTurn = Promise.withResolvers();
		const realRunTask = rt.pool.runTask;
		rt.pool.runTask = async (name, prompt) => {
			started.resolve();
			await holdTurn.promise;
			return realRunTask.call(rt.pool, name, prompt);
		};
		const realInsert = rt.pool.insert;
		let injected = false;
		try {
			const created = await rt.createTask("w1", "同文重发也必须进事务核对", undefined, undefined, { isolate: true });
			const taskId = created.taskId;
			await started.promise;
			const text = `再补一句 ${taskId}：这条正文账本里本来就有`;
			const row = readTaskLedger(fixture.paths).get(taskId);
			assert(row !== undefined, "前置：账本行在");
			// 投递前账本已持有同一正文：旧实现事务外 `previous === text` 早退，
			// 于是投递等待期别人写进不同正文时它毫不知情，还把这次投递当「无变化」；
			// 唯一可靠的判据只能在事务内按投递前那一版再核对一次。
			appendLedger(fixture.paths, [{ ...row, lastReworkText: text }]);
			rt.tasks.reloadAssignedTasks(true);
			observations.inserts.length = 0;
			rt.pool.insert = async (name, body) => {
				const current = readTaskLedger(fixture.paths).get(taskId);
				assert(current !== undefined, "前置：投递期间账本仍可读");
				appendLedger(fixture.paths, [{ ...current, lastReworkText: "并行写入的正文" }]);
				injected = true;
				return realInsert(name, body);
			};
			const talk = await rt.reworkTask("boss", taskId, text);
			assert(talk.ok, `投递已成功，返工不得失败：${JSON.stringify(talk)}`);
			assert(injected, "前置：投递期间必须真的写入并行正文");
			assert(
				observations.inserts.length === 1,
				`成功投递只允许一条、不得重发：${JSON.stringify(observations.inserts.map((i) => i.name))}`,
			);
			assert(
				talk.message.includes("补写未登记") && talk.message.includes("并行写入的正文"),
				`同文重发也必须经事务内核对、并行写入不同正文要报冲突并给出已登记文本：${talk.message}`,
			);
			const after = readTaskLedger(fixture.paths).get(taskId);
			assert(
				after?.lastReworkText === "并行写入的正文",
				`本条绝不能覆盖并行登记的正文：${JSON.stringify(after?.lastReworkText)}`,
			);
		} finally {
			holdTurn.resolve();
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

await check(
	"task-ledger-persist/E10f(R5 stale)-投递等待期活工单迁移部门/发送人：归属按投递前快照比对，不得仍声称同一归属",
	async () => {
		const fixture = freshGitProject("ledger-r5-owner");
		buildTeam(fixture);
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-r5-owner",
			deliverToBoss: () => {},
		});
		stubPool(rt);
		const observations = observeDelivery(rt);
		const started = Promise.withResolvers();
		const holdTurn = Promise.withResolvers();
		const realRunTask = rt.pool.runTask;
		rt.pool.runTask = async (name, prompt) => {
			started.resolve();
			await holdTurn.promise;
			return realRunTask.call(rt.pool, name, prompt);
		};
		const realInsert = rt.pool.insert;
		let injected = false;
		try {
			const created = await rt.createTask("w1", "换派活人后归属必须重核", undefined, undefined, { isolate: true });
			const taskId = created.taskId;
			await started.promise;
			observations.inserts.length = 0;
			// 模拟 runtime-roster 的活工单迁移：投递等待期换了归属部门与 run 发送人镜像（派活人本身未变，投递闸门查不到）。
			// 旧实现只比对目标/轮次/旧正文，会把新归属的登记算到旧派活人头上并声称成功。
			rt.pool.insert = async (name, body) => {
				const current = readTaskLedger(fixture.paths).get(taskId);
				assert(current !== undefined, "前置：投递期间账本仍可读");
				appendLedger(fixture.paths, [
					{
						...current,
						assignerDepartment: "migrated-dept",
						assignerGeneration: 7,
						run: current.run ? { ...current.run, sender: "阿岚" } : current.run,
					},
				]);
				injected = true;
				return realInsert(name, body);
			};
			const text = `再补一句 ${taskId}：换派活人期间的正文`;
			const talk = await rt.reworkTask("boss", taskId, text);
			assert(talk.ok, `投递已成功，返工不得失败：${JSON.stringify(talk)}`);
			assert(injected, "前置：投递期间必须真的换了归属");
			assert(
				observations.inserts.length === 1,
				`成功投递只允许一条、不得重发：${JSON.stringify(observations.inserts.map((i) => i.name))}`,
			);
			assert(
				talk.message.includes("补写未登记") && talk.message.includes("归属"),
				`换派活人后补写必须按旧快照拒写并说明归属已变：${talk.message}`,
			);
			const after = readTaskLedger(fixture.paths).get(taskId);
			assert(
				after?.assignerDepartment === "migrated-dept",
				`迁移后的归属字段不得被补写回滚：${JSON.stringify(after?.assignerDepartment)}`,
			);
			assert(
				after?.lastReworkText !== text,
				`归属已变时不得把本条正文登记成新归属的要求：${JSON.stringify(after?.lastReworkText)}`,
			);
		} finally {
			holdTurn.resolve();
			await rt.stopAndWait();
				rt.stop();
		}
	},
);

await check(
	"task-ledger-persist/E11(barrier)-隔离返工正文只在 setMemberDir 之后进成员会话：主目录零投递、恰一条、在 worktree 目录",
	async () => {
		const fixture = freshGitProject("ledger-dir-barrier");
		buildTeam(fixture);
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-dir-barrier",
			deliverToBoss: () => {},
		});
		stubPool(rt);
		const observations = observeDirs(rt);
		const dirSwitches = [];
		const realSetMemberDir = rt.pool.setMemberDir.bind(rt.pool);
		rt.pool.setMemberDir = async (...args) => {
			// 切目录这一刻：本次 talk 的正文一次都还没进过成员会话（这条是直接证据，不靠时序推断）。
			const carriersBefore = [
				...observations.inserts,
				...observations.prompts,
			].filter((item) => item.text.includes("切目录之后的追加"));
			dirSwitches.push({ carriersBefore: carriersBefore.length, to: args[1] });
			await realSetMemberDir(...args);
		};
		try {
			const created = await rt.createTask("w1", "隔离单切换目录", undefined, undefined, { isolate: true });
			const taskId = created.taskId;
			await rt.settlePending(5000);
			const wtRec = rt.worktreeOf(taskId);
			assert(wtRec !== undefined && existsSync(wtRec.path), `前置：隔离任务必须带真 worktree：${JSON.stringify(wtRec)}`);
			assert(rt.pool.memberDir("w1") === undefined, "前置：首轮结束后成员应已复位主目录");
			assert(
				readTaskLedger(fixture.paths).get(taskId)?.state === "pending_review",
				"前置：先进入 pending_review",
			);
			observations.inserts.length = 0;
			observations.prompts.length = 0;
			const text = `追加：${taskId} 切目录之后的追加`;
			const talk = await rt.reworkTask("boss", taskId, text);
			assert(talk.ok, `隔离返工必须成功：${JSON.stringify(talk)}`);
			await rt.settlePending(8000);
			// 只认「这一轮返工」的切目录：窗口内可能因为别的回合也切一次，所以按「切到该 worktree」筛。
			const mine = dirSwitches.filter((item) => item.to === wtRec.path);
			assert(mine.length >= 1, `返工必须真的把成员切回该 worktree：${JSON.stringify(dirSwitches)}`);
			assert(
				mine.every((item) => item.carriersBefore === 0),
				`setMemberDir 之前不得有任何本次正文的投递：${JSON.stringify(dirSwitches)}`,
			);
			// 本次正文只交给那一轮起跑提示，不 insert、不双投。
			assert(
				observations.inserts.length === 0 && observations.prompts.length === 1,
				`本次正文必须恰好交付一次（insert 与 prompt 不许双投）：${JSON.stringify([...observations.inserts, ...observations.prompts].map((c) => c.name))}`,
			);
			assert(
				reworkPromptReaches(observations.prompts[0].text, readTaskLedger(fixture.paths).get(taskId), "切目录之后的追加"),
				`起跑提示必须指向最新契约、正文不得双投：${JSON.stringify(observations.prompts[0].text)}`,
			);
			const carriers = observations.prompts;
			assert(
				carriers[0].dir === wtRec.path,
				`本次正文必须投在 worktree 目录里：期望 ${wtRec.path}，实际 ${JSON.stringify(carriers[0])}`,
			);
			assert(
				carriers[0].text.includes("[TASKS]") && carriers[0].text.includes("get_task"),
				`投递的正文必须是本次 talk 全文：${JSON.stringify(carriers[0].text)}`,
			);
			// 主目录会话里一条都不能有。
			assert(
				observations.inserts.every((item) => item.dir === wtRec.path),
				`主目录里不得出现本次正文：${JSON.stringify(observations.inserts.map((i) => i.dir))}`,
			);
		} finally {
			await rt.stopAndWait();
			rt.stop();
			0;
		}
	},
);

await check(
	"task-ledger-persist/E13(窗口)-R4 started 但目录未就绪：正文并进 reworkPrompt、defer 不 insert、run/generation 不动，开跑时读一次",
	async () => {
		const fixture = freshGitProject("ledger-window-r4");
		buildTeam(fixture);
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-window-r4",
			deliverToBoss: () => {},
		});
		stubPool(rt);
		// 只能在 `stubPool` 之后包一次观察层：再覆盖 `pool.runTask` 会把这一层打掉（prompts 永远收不到）。
		const observations = observeDirs(rt);
		try {
			const created = await rt.createTask("w1", "窗口内的隔离返工", undefined, undefined, { isolate: true });
			const taskId = created.taskId;
			await rt.settlePending(5000);
			const wtRec = rt.worktreeOf(taskId);
			assert(wtRec !== undefined, "前置：隔离任务必须留下 worktree");
			const ledger = readTaskLedger(fixture.paths);
			const row = ledger.get(taskId);
			const seededRun = {
				sessionId: "sess-window-r4",
				sender: "boss",
				generation: 1,
				acceptedAt: 1700000000000,
				started: { at: 1700000001000, worktree: { path: wtRec.path, createdAt: wtRec.createdAt } },
				reworkPrompt: "[talk from boss]\n第一次返工",
				priorReportKey: "k-2",
			};
			row.state = "active";
			row.reportedDone = false;
			row.generation = 1;
			row.run = JSON.parse(JSON.stringify(seededRun));
			writeTaskLedger(fixture.paths, ledger);
			rt.tasks.reloadAssignedTasks();
			// 窗口：`prepareTaskWorkspace` 已置 `started`，但目录还没切好（没有 `dirReady`）。
			const pendingEntry = liveRoundPending(taskId, wtRec, { generation: 1, prompt: seededRun.reworkPrompt });
			rt.pending.set(taskId, pendingEntry);
			const text = `窗口里的追加：${taskId} 补一句`;
			const talk = await rt.reworkTask("boss", taskId, text);
			assert(talk.ok, `窗口内的追加必须成功：${JSON.stringify(talk)}`);
			// 窗口不投递：正文交给开跑的那一轮（`composeTaskPrompt` 会读它）。
			assert(observations.inserts.length === 0, `窗口内不得 insert：${JSON.stringify(observations.inserts)}`);
			const after = readTaskLedger(fixture.paths).get(taskId);
			assert(
				JSON.stringify({ ...after?.run, reworkPrompt: seededRun.reworkPrompt }) === JSON.stringify(seededRun),
				`窗口内只允许改 run.reworkPrompt，其它凭据（started/generation/acceptedAt/priorReportKey）必须原样：${JSON.stringify(after?.run)}`,
			);
			assert(
				after?.run?.reworkPrompt?.includes("补一句") &&
					after?.run?.reworkPrompt?.includes("第一次返工"),
				`窗口内的正文必须落进 run.reworkPrompt（崩溃后要靠它恢复）：${JSON.stringify(after?.run?.reworkPrompt)}`,
			);
			assert(after?.generation === 1, `窗口内不得改 generation：${after?.generation}`);
			assert(
				pendingEntry.reworkPrompt.includes("补一句") && pendingEntry.reworkPrompt.includes("第一次返工"),
				`窗口内的正文必须累加进 reworkPrompt（不许覆盖旧指令）：${pendingEntry.reworkPrompt}`,
			);
			// 目录就绪后那一轮开跑：正文恰好被读到一次，且只在正确目录里。
			observations.prompts.length = 0;
			pendingEntry.dirReady = true;
			pendingEntry.reworkPrompt = "[talk from boss]\n第一次返工\n\n" + pendingEntry.reworkPrompt.split("\n\n").pop();
			await rt.tasks.queueTask(taskId, pendingEntry, reportFile(fixture.paths, taskId));
			await rt.settlePending(8000);
			const carriers = observations.prompts.filter((item) => item.text.includes("补一句") || item.text.includes("get_task"));
			assert(
				carriers.length === 1,
				`窗口里的正文必须被那一轮读到且只读一次：${JSON.stringify(observations.prompts.map((p) => p.text.slice(0, 40)))}`,
			);
			assert(
				reworkPromptReaches(carriers[0].text, readTaskLedger(fixture.paths).get(taskId), "补一句"),
				`最新正文由账本承载、提示词只指向契约（不得重复）：${JSON.stringify(carriers[0].text)}`,
			);
			assert(carriers[0].dir === wtRec.path, `正文必须在 worktree 目录里：${JSON.stringify(carriers[0])}`);
		} finally {
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

await check(
	"task-ledger-persist/E14(窗口)-同一窗口连发两条 talk：正文累加成一条，两段都在且各出现一次，不 insert、不多起回合",
	async () => {
		const fixture = freshGitProject("ledger-window-twice");
		buildTeam(fixture);
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-window-twice",
			deliverToBoss: () => {},
		});
		stubPool(rt);
		// 同上：不覆盖 `pool.runTask`，否则观察层被打掉。
		const observations = observeDirs(rt);
		try {
			const created = await rt.createTask("w1", "窗口内连发两条", undefined, undefined, { isolate: true });
			const taskId = created.taskId;
			await rt.settlePending(5000);
			const wtRec = rt.worktreeOf(taskId);
			assert(wtRec !== undefined, "前置：隔离任务必须留下 worktree");
			const ledger = readTaskLedger(fixture.paths);
			const row = ledger.get(taskId);
			row.state = "active";
			row.generation = 1;
			row.run = {
				sessionId: "sess-window-twice",
				sender: "boss",
				generation: 1,
				acceptedAt: 1700000000000,
				started: { at: 1700000001000, worktree: { path: wtRec.path, createdAt: wtRec.createdAt } },
				reworkPrompt: "[talk from boss]\n旧指令",
			};
			writeTaskLedger(fixture.paths, ledger);
			rt.tasks.reloadAssignedTasks();
			const pendingEntry = liveRoundPending(taskId, wtRec, { generation: 1, prompt: "[talk from boss]\n旧指令" });
			rt.pending.set(taskId, pendingEntry);
			const talkA = await rt.reworkTask("boss", taskId, `第一段：${taskId} 甲`);
			const talkB = await rt.reworkTask("boss", taskId, `第二段：${taskId} 乙`);
			assert(talkA.ok && talkB.ok, `窗口内两次 talk 都必须成功：${JSON.stringify([talkA.ok, talkB.ok])}`);
			assert(observations.inserts.length === 0, `窗口内不得 insert：${JSON.stringify(observations.inserts)}`);
			const body = pendingEntry.reworkPrompt;
			assert(
				body.split("甲").length - 1 === 1 && body.split("乙").length - 1 === 1,
				`两段正文必须都在且各一次（累加而不是覆盖）：${body}`,
			);
			// 窗口结束后那一轮就绪开跑：正文只由这一轮读一次。
			pendingEntry.dirReady = true;
			observations.prompts.length = 0;
			await rt.tasks.queueTask(taskId, pendingEntry, reportFile(fixture.paths, taskId));
			await rt.settlePending(8000);
			const carriers = observations.prompts.filter((item) => item.text.includes("甲") || item.text.includes("get_task"));
			assert(carriers.length === 1, `合并后的正文必须只投一次：${JSON.stringify(observations.prompts.length)}`);
			const row14 = readTaskLedger(fixture.paths).get(taskId);
			assert(
				carriers[0].text.split("甲").length - 1 === 1 && !carriers[0].text.includes("乙"),
				`早期段随提示词一次、最新段不重贴：${JSON.stringify(carriers[0].text)}`,
			);
			assert(reworkPromptReaches(carriers[0].text, row14, "乙"), `最新段必须由账本承载：${JSON.stringify(row14?.lastReworkText)}`);
		} finally {
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

// ---------------------------------------------------------------- E15–E16. 窗口崩溃恢复 + R5 窗口（周宁真实 barrier 结论）

await check(
	"task-ledger-persist/E15(崩溃恢复)-窗口内正文必须落进 run.reworkPrompt：新 runtime 恢复出的 pending 带着它，compose 时恰好读一次",
	async () => {
		const fixture = freshGitProject("ledger-window-recover");
		buildTeam(fixture);
		const journal = await load("workflow/task-journal.js");
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-window-recover",
			deliverToBoss: () => {},
		});
		stubPool(rt);
		const observations = observeDirs(rt);
		try {
			// `worktreeOf` 从盘上 load 记录：必须用真隔离任务造出 worktree，否则 `liveWorktree` 不认、R4 根本不进候选。
			const created = await rt.createTask("w1", "窗口崩溃恢复的正文", undefined, undefined, { isolate: true });
			const taskId = created.taskId;
			await rt.settlePending(5000);
			const wtRec = rt.worktreeOf(taskId);
			assert(wtRec !== undefined, "前置：隔离任务必须留下 worktree");
			const ledger = readTaskLedger(fixture.paths);
			const row = ledger.get(taskId);
			const seededRun = {
				sessionId: "sess-window-recover",
				sender: "boss",
				generation: 1,
				acceptedAt: 1700000000000,
				started: { at: 1700000001000, worktree: { path: wtRec.path, createdAt: wtRec.createdAt } },
				reworkPrompt: "[talk from boss]\n旧指令",
				// 必须是当前报告的 stat：否则 `isTaskReportSettled` 会判这一轮已结算，重启后 `readTasks` 直接把它滤掉。
				priorReportKey: journal.reportStatKey(reportFile(fixture.paths, taskId)),
			};
			row.state = "active";
			row.reportedDone = false;
			row.generation = 1;
			row.run = JSON.parse(JSON.stringify(seededRun));
			writeTaskLedger(fixture.paths, ledger);
			rt.tasks.reloadAssignedTasks();
			// 窗口：`prepareTaskWorkspace` 已置 `started`，目录还没就绪（没有 `dirReady`）。
			const pendingEntry = liveRoundPending(taskId, wtRec, { generation: 1, prompt: seededRun.reworkPrompt });
			rt.pending.set(taskId, pendingEntry);
			// 建单那一轮的回合/投递也在这一层观察里，投递断言只看窗口这一次。
			observations.inserts.length = 0;
			observations.prompts.length = 0;
			const text = `窗口里的正文：${taskId} 崩溃前必落盘`;
			const talk = await rt.reworkTask("boss", taskId, text);
			assert(talk.ok, `窗口内的追加必须成功：${JSON.stringify(talk)}`);
			// ① 锁内必须把它写进 run.reworkPrompt（崩溃前唯一的盘上载体）。
			const after = readTaskLedger(fixture.paths).get(taskId);
			assert(
				after?.run?.reworkPrompt?.includes("崩溃前必落盘") && after?.run?.reworkPrompt?.includes("旧指令"),
				`窗口内正文必须累加进 run.reworkPrompt：${JSON.stringify(after?.run?.reworkPrompt)}`,
			);
			// ② 其它凭据一字不动：活回合靠它们恢复。
			assert(
				JSON.stringify(after?.run?.started) === JSON.stringify(seededRun.started),
				`窗口持久化只许动 reworkPrompt：started 必须原样：${JSON.stringify(after?.run?.started)}`,
			);
			assert(
				after?.run?.generation === seededRun.generation &&
					after?.run?.acceptedAt === seededRun.acceptedAt &&
					after?.run?.sender === seededRun.sender &&
					after?.run?.priorReportKey === seededRun.priorReportKey,
				`generation/acceptedAt/sender/priorReportKey 必须原样：${JSON.stringify({ ...after?.run, reworkPrompt: undefined, started: undefined })}`,
			);
			// ③ 窗口不投递。
			assert(
				observations.inserts.length === 0 && observations.prompts.length === 0,
				`窗口内不得投递：${JSON.stringify(observations.inserts.map((i) => i.dir))}`,
			);
			await rt.stopAndWait();
			rt.stop();
			// ④ 新进程（模拟 compose 前崩溃）：`readTasks` 从 run 还原出的 pending 必须带着这段正文。
			const restored = journal.readTasks(fixture.paths).find((item) => item.taskId === taskId);
			assert(
				restored?.reworkPrompt?.includes("崩溃前必落盘") && restored?.reworkPrompt?.includes("旧指令"),
				`恢复出来的 pending 必须带着这段正文：${JSON.stringify(restored?.reworkPrompt)}`,
			);
			// ⑤ 那一轮 compose 出来的提示词里恰好一次。
			const rt2 = new StewardRuntime({
				cwd: fixture.dir,
				sessionId: "sess-window-recover",
				deliverToBoss: () => {},
			});
			stubPool(rt2);
			const observed2 = observeDirs(rt2);
			try {
				rt2.tasks.reloadAssignedTasks();
				const restoredPending = { ...restored, cancellation: new AbortController(), resuming: true };
				await rt2.tasks.queueTask(taskId, restoredPending, reportFile(fixture.paths, taskId));
				await rt2.settlePending(8000);
				const carriers = observed2.prompts;
				assert(
					carriers.length === 1,
					`恢复后的那一轮必须恰好读到一次：${JSON.stringify(observed2.prompts.map((p) => p.text.slice(0, 60)))}`,
				);
				assert(
					reworkPromptReaches(carriers[0].text, readTaskLedger(fixture.paths).get(taskId), "崩溃前必落盘"),
					`恢复后的起跑提示必须指向最新契约且旧正文不重贴：${JSON.stringify(carriers[0].text)}`,
				);
			} finally {
				await rt2.stopAndWait();
				rt2.stop();
			}
		} finally {
			await rt.stopAndWait().catch(() => {});
			rt.stop();
		}
	},
);

await check(
	"task-ledger-persist/E16(R5 窗口)-成员就在那条 worktree 里但目录未就绪：判 defer、正文落 run.reworkPrompt、一条 insert 都不许有",
	async () => {
		const fixture = freshGitProject("ledger-window-r5");
		buildTeam(fixture);
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-window-r5",
			deliverToBoss: () => {},
		});
		stubPool(rt);
		const observations = observeDirs(rt);
		try {
			const created = await rt.createTask("w1", "R5 窗口正文", undefined, undefined, { isolate: true });
			const taskId = created.taskId;
			await rt.settlePending(5000);
			const wtRec = rt.worktreeOf(taskId);
			assert(wtRec !== undefined, "前置：隔离任务必须留下 worktree");
			const ledger = readTaskLedger(fixture.paths);
			const row = ledger.get(taskId);
			const seededRun = {
				sessionId: "sess-window-r5",
				sender: "boss",
				generation: 1,
				acceptedAt: 1700000000000,
				started: { at: 1700000001000, worktree: { path: wtRec.path, createdAt: wtRec.createdAt } },
				reworkPrompt: "[talk from boss]\n旧指令",
			};
			row.state = "active";
			row.reportedDone = false;
			row.generation = 1;
			row.run = JSON.parse(JSON.stringify(seededRun));
			writeTaskLedger(fixture.paths, ledger);
			rt.tasks.reloadAssignedTasks();
			// 周宁的真实 binding 顺序：`setMemberDir` 里 `memberDirs.set` 已执行（`memberDir === wt.path`），
			// 但 `executeTaskBody` 还没走到置 `dirReady` 那一步 —— 这就是 R5 窗口（成员就在该 worktree 里）。
			rt.pool.memberDirs.set("w1", { cwd: wtRec.path });
			const pendingEntry = liveRoundPending(taskId, wtRec, { generation: 1, prompt: seededRun.reworkPrompt });
			rt.pending.set(taskId, pendingEntry);
			// 同上：只观察窗口这一次的投递。
			observations.inserts.length = 0;
			observations.prompts.length = 0;
			const text = `窗口里的正文：${taskId} 不许 insert`;
			const talk = await rt.reworkTask("boss", taskId, text);
			assert(talk.ok, `R5 窗口内的追加必须成功：${JSON.stringify(talk)}`);
			// 判 defer：一条 insert 都不许有（周宁实测旧口径会 insert 一条但正文进不了提示词 = 静默丢）。
			assert(
				observations.inserts.length === 0,
				`R5 窗口判 defer，绝不许 insert：${JSON.stringify(observations.inserts.map((i) => i.dir))}`,
			);
			assert(observations.prompts.length === 0, `R5 窗口也不许另起回合：${observations.prompts.length}`);
			const after = readTaskLedger(fixture.paths).get(taskId);
			assert(
				after?.run?.reworkPrompt?.includes("不许 insert") && after?.run?.reworkPrompt?.includes("旧指令"),
				`R5 窗口的正文必须落进 run.reworkPrompt（崩溃边界）：${JSON.stringify(after?.run?.reworkPrompt)}`,
			);
			assert(
				JSON.stringify(after?.run?.started) === JSON.stringify(seededRun.started),
				`窗口只动 reworkPrompt：started 必须原样：${JSON.stringify(after?.run?.started)}`,
			);
			assert(after?.state === "active", `R5 窗口不得改行状态：${JSON.stringify(after?.state)}`);
			assert(
				pendingEntry.reworkPrompt.includes("不许 insert"),
				`正文必须并进内存 pending（那一轮 compose 才读得到）：${pendingEntry.reworkPrompt}`,
			);
			// 窗口内同一段要求被换号/重试再次提交：幂等追加，不得变成两遍。
			const retry = await rt.reworkTask("boss", taskId, text);
			assert(retry.ok, `窗口内重试必须成功：${JSON.stringify(retry)}`);
			const afterRetry = readTaskLedger(fixture.paths).get(taskId);
			assert(
				pendingEntry.reworkPrompt.split(text).length - 1 === 1,
				`窗口内重试不得把同一段正文追加两遍：${pendingEntry.reworkPrompt}`,
			);
			assert(
				afterRetry?.run?.reworkPrompt?.split(text).length - 1 === 1,
				`窗口内重试不得把同一段正文写两遍进 run：${JSON.stringify(afterRetry?.run?.reworkPrompt)}`,
			);
		} finally {
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

await check(
	"task-ledger-persist/E12(窗口真实 barrier)-talk 落在 setMemberDir 之前：本轮提示词必须带上这段正文、主会话零 insert",
	async () => {
		const fixture = freshGitProject("ledger-window-barrier");
		buildTeam(fixture);
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-window-barrier",
			deliverToBoss: () => {},
		});
		stubPool(rt);
		const observations = observeDirs(rt);
		const realSetMemberDir = rt.pool.setMemberDir.bind(rt.pool);
		let taskId = "";
		let windowTalk;
		rt.pool.setMemberDir = async (...args) => {
			// 真实 barrier：`setMemberDir` 还没返回（`memberDirs` 未更新、`dirReady` 未置），此刻打回一条 reworkTask。
			// 这一轮的组合提示词必须发生在切目录之后，否则这段正文只会进会话、永远进不了提示词。
			if (taskId && windowTalk === undefined && args[1] !== undefined) {
				windowTalk = rt.reworkTask("boss", taskId, windowText);
			}
			await realSetMemberDir(...args);
		};
		const windowText = "窗口 barrier 里的正文";
		try {
			const created = await rt.createTask("w1", "窗口 barrier 单", undefined, undefined, { isolate: true });
			const createdId = created.taskId;
			await rt.settlePending(5000);
			taskId = createdId;
			const wtRec = rt.worktreeOf(taskId);
			assert(wtRec !== undefined, "前置：隔离任务必须留下 worktree");
			assert(
				readTaskLedger(fixture.paths).get(taskId)?.state === "pending_review",
				"前置：首轮先进入 pending_review",
			);
			observations.inserts.length = 0;
			observations.prompts.length = 0;
			windowTalk = undefined;
			// 打回一条：这一轮会切回该 worktree，钩子在 `setMemberDir` 里再追加一条 talk（= 窗口内）。
			const talk = await rt.reworkTask("boss", taskId, `打回：${taskId} 切目录前的追加`);
			assert(talk.ok, `打回必须成功：${JSON.stringify(talk)}`);
			if (windowTalk) await windowTalk;
			await rt.settlePending(8000);
			const carriers = observations.prompts;
			assert(
				carriers.length === 1,
				`窗口里的正文必须由这一轮读到且只读一次：${JSON.stringify(observations.prompts.map((p) => p.text.slice(0, 60)))}`,
			);
			assert(
				reworkPromptReaches(carriers[0].text, readTaskLedger(fixture.paths).get(taskId), windowText),
				`起跑提示必须指向最新契约、正文不得重复：${JSON.stringify(carriers[0].text)}`,
			);
			assert(
				observations.inserts.length === 0,
				`窗口内不许 insert（正文只能进这一轮的提示词）：${JSON.stringify(observations.inserts.map((i) => i.dir))}`,
			);
			assert(carriers[0].dir === wtRec.path, `正文必须在 worktree 目录里：${JSON.stringify(carriers[0].dir)}`);
		} finally {
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

/**
 * 竞态一的栅栏：把 `syncMemberContext` 卡住，撑开「已登记、还没入队」的真实 await 窗口。
 * 第一条 talk 走进这个窗口后，第二条 talk 才可能撞上「内存没有 pending」的旧状态。
 */
function fenceSyncMemberContext(runtime) {
	const entered = Promise.withResolvers();
	const release = Promise.withResolvers();
	const realSync = runtime.syncMemberContext.bind(runtime);
	let fenced = false;
	runtime.syncMemberContext = async (name, reanchor) => {
		if (!fenced) {
			fenced = true;
			entered.resolve();
			await release.promise;
		}
		return realSync(name, reanchor);
	};
	return { entered: entered.promise, release: () => release.resolve() };
}

await check(
	"task-ledger-persist/E17-竞态一：登记后入队前的 await 窗口里再打回一条，两条正文合成一轮、各一次、目录正确",
	async () => {
		const fixture = freshGitProject("ledger-race-window");
		buildTeam(fixture);
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-race-window",
			deliverToBoss: () => {},
		});
		stubPool(rt);
		const observations = observeDirs(rt);
		// 返工那一轮卡住：跑起来之后读账本，能看到 `run` 快照里是不是两条正文。
		const runGate = Promise.withResolvers();
		// 必须在**进闸门之前**记下提示词：卡在闸门里的那一轮已经算起了一轮，等闸门放行再记会把「起了几轮」看漏。
		const roundPrompts = [];
		const recordedRun = rt.pool.runTask.bind(rt.pool);
		rt.pool.runTask = async (name, text, ...rest) => {
			roundPrompts.push({ name, text, dir: rt.pool.memberDir(name) });
			// 起跑提示改为指向最新契约后，正文不再贴在 prompt 里；闸门按「这是返工回合」识别。
			if (text.includes("的返工")) await runGate.promise;
			return recordedRun(name, text, ...rest);
		};
		const firstText = "打回：第一条指令";
		const secondText = "加入第二条指令";
		try {
			const created = await rt.createTask("w1", "竞态一的单", undefined, undefined, { isolate: true });
			const taskId = created.taskId;
			await rt.settlePending(5000);
			const wtRec = rt.worktreeOf(taskId);
			assert(wtRec !== undefined, "前置：隔离任务必须留下 worktree");
			assert(
				readTaskLedger(fixture.paths).get(taskId)?.state === "pending_review",
				"前置：首轮必须先进入 pending_review",
			);
			assert(!rt.taskPromises.has(taskId), "前置：本进程不能已经排着这条工单的回合");
			observations.inserts.length = 0;
			observations.prompts.length = 0;
			// `createTask` 那一轮也是 `runTask`，先清掉它，只数返工这一轮。
			roundPrompts.length = 0;
			const fence = fenceSyncMemberContext(rt);
			// 第一条：激活后卡在 `syncMemberContext` 上（已登记、未入队）。
			const firstTalk = rt.reworkTask("boss", taskId, `${firstText}（${taskId}）`);
			await fence.entered;
			// 第二条：此刻账本已是 active、内存里必须已经有第一条登记的那条 pending。
			const secondTalk = await rt.reworkTask("boss", taskId, `${secondText}（${taskId}）`);
			fence.release();
			const firstResult = await firstTalk;
			assert(firstResult.ok, `第一条 talk 必须成功：${JSON.stringify(firstResult)}`);
			assert(secondTalk.ok, `第二条 talk 必须成功：${JSON.stringify(secondTalk)}`);
			// 等返工那一轮真跑起来（它被 runGate 卡住，方便读账本）。
			for (let i = 0; i < 400 && roundPrompts.length === 0; i += 1) {
				await new Promise((resolve) => setTimeout(resolve, 10));
			}
			assert(
				roundPrompts.length === 1,
				`两条 talk 必须只起一轮驱动（起 ${roundPrompts.length} 轮：${JSON.stringify(roundPrompts.map((item) => item.text.slice(0, 40)))}）`,
			);
			const prompt = roundPrompts[0].text;
			const row17 = readTaskLedger(fixture.paths).get(taskId);
			assert(prompt.includes(firstText) !== Boolean(row17?.lastReworkText?.includes(firstText)), `第一条正文不得双投：${prompt}`);
			assert(reworkPromptReaches(prompt, row17, secondText), `第二条正文必须由账本承载且提示词指向契约：${prompt}`);
			assert(prompt.includes("get_task"), `起跑提示必须带 get_task 指引：${prompt}`);
			assert(
				roundPrompts[0].dir === wtRec.path,
				`返工回合必须在任务 worktree 里跑：${JSON.stringify(roundPrompts[0].dir)}`,
			);
			assert(
				observations.inserts.length === 0,
				`隔离返工一律 insert 驱动：${JSON.stringify(observations.inserts.map((item) => item.name))}`,
			);
			const ledgerRow = readTaskLedger(fixture.paths).get(taskId);
			assert(
				ledgerRow?.run?.reworkPrompt?.includes(firstText) === true &&
					ledgerRow?.run?.reworkPrompt?.includes(secondText) === true,
				`账本 run 必须是两条正文合并后的那一份：${JSON.stringify(ledgerRow?.run?.reworkPrompt)}`,
			);
			runGate.resolve();
			await rt.settlePending(8000);
		} finally {
			runGate.resolve();
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

await check(
	"task-ledger-persist/E18-竞态二(投递前取消)：激活到 insert 之间被 finishTask 取消 → ok:false「未发出」、零 insert、无 pending/concurrent 残留",
	async () => {
		const fixture = freshProject("ledger-race-cancel-before");
		buildTeam(fixture);
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-race-cancel-before",
			deliverToBoss: () => {},
		});
		stubPool(rt);
		const observations = observeDelivery(rt);
		// 目标成员必须是**非写角色**（老周是 manager）：只有非写成员手里的排队返工才走「insert 驱动」那条
		// 分支（`mainSchedule` 的 else 分支直接 `startRework`，那条路上 `requireExistingRow` 已经挡住取消）。
		const headGate = Promise.withResolvers();
		let runs = 0;
		rt.pool.runTask = async () => {
			runs += 1;
			await headGate.promise;
			return { status: "done", text: "完成" };
		};
		const taskId = "t-20261203140000-race-cancel";
		try {
			await rt.insert("m_fix", "先跑的单", { taskId: "t-20261203140000-race-head" });
			assert(rt.taskQueues.has("m_fix"), "前置：成员手里必须有一条在途队列");
			// `rt.insert` 自己也会走一次 `pool.insert`：断言只看这次 talk 引起的投递。
			observations.inserts.length = 0;
			appendLedger(fixture.paths, [
				{
					taskId,
					target: "m_fix",
					assigner: "boss",
					assignerLabel: "boss",
					text: "返工取消竞态",
					state: "pending_review",
					reportPath: reportFile(fixture.paths, taskId),
					createdAt: 2,
					reportedDone: true,
				},
			]);
			rt.tasks.reloadAssignedTasks();
			const fence = fenceSyncMemberContext(rt);
			const talk = rt.reworkTask("boss", taskId, `打回：${taskId} 请补测试`);
			await fence.entered;
			const cancelled = await rt.finishTask("boss", taskId, { outcome: "cancelled" });
			assert(cancelled.ok, `取消必须成功：${JSON.stringify(cancelled)}`);
			assert(!rt.assignedTasks.has(taskId), "取消必须先从账本删掉这一行");
			fence.release();
			const result = await talk;
			assert(!result.ok, `取消后返工不得报成功（旧正文会送到已取消的工单上）：${JSON.stringify(result)}`);
			assert(result.message.includes(taskId), `失败文案必须带 taskId：${result.message}`);
			assert(result.message.includes("未发出"), `失败文案必须写清未发出：${result.message}`);
			// 取消本身会通知成员（`[steward] 任务 … 已由 boss 取消`），那条是取消的合法副作用；
			// 这里只要求**这次 talk 的正文**一条都没投出去。
			const talkInserts = observations.inserts.filter((item) => item.text?.includes("请补测试"));
			assert(talkInserts.length === 0, `取消后 talk 正文一条都不许有：${JSON.stringify(talkInserts.map((item) => item.name))}`);
			assert(!rt.pending.has(taskId), "取消后不得留 pending 残留");
			assert(!rt.concurrentTasks.has(taskId), "取消后不得留 concurrentTasks 残留");
			assert(!readTaskLedger(fixture.paths).has(taskId), "盘上也不得留下这一行");
			// ④ⓐ：取消之后那条已入队的回合必须自己判成「不再 active」而空跑 —— `active()` 是
			// `!stopped && !cancellation.signal.aborted && pending.get(id) === pending`，取消把三样都破了。
			// 放掉那条占着成员队列的头单，再看被取消的返工有没有偷偷跑起来。
			headGate.resolve();
			await rt.settlePending(8000);
			assert(runs === 1, `取消后那条回合不得再跑（只该空跑早退）：runs=${runs}`);
		} finally {
			headGate.resolve();
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

await check(
	"task-ledger-persist/E19-竞态二(投递中取消)：insert 已开始、还在等回执时取消 → 不复活、不谎报成功（ok:false），无 pending/concurrent 残留",
	async () => {
		const fixture = freshProject("ledger-race-cancel-during");
		buildTeam(fixture);
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-race-cancel-during",
			deliverToBoss: () => {},
		});
		stubPool(rt);
		const headGate = Promise.withResolvers();
		rt.pool.runTask = async () => {
			await headGate.promise;
			return { status: "done", text: "完成" };
		};
		const inserts = [];
		const insertEntered = Promise.withResolvers();
		const insertRelease = Promise.withResolvers();
		rt.pool.insert = async (name, text) => {
			inserts.push({ name, text });
			insertEntered.resolve();
			await insertRelease.promise;
			return "";
		};
		const taskId = "t-20261203140000-race-cancel-during";
		try {
			await rt.insert("m_fix", "先跑的单", { taskId: "t-20261203140000-race-head-2" });
			assert(rt.taskQueues.has("m_fix"), "前置：成员手里必须有一条在途队列");
			inserts.length = 0;
			appendLedger(fixture.paths, [
				{
					taskId,
					target: "m_fix",
					assigner: "boss",
					assignerLabel: "boss",
					text: "返工投递中取消",
					state: "pending_review",
					reportPath: reportFile(fixture.paths, taskId),
					createdAt: 3,
					reportedDone: true,
				},
			]);
			rt.tasks.reloadAssignedTasks();
			const talk = rt.reworkTask("boss", taskId, `打回：${taskId} 请补断言`);
			await insertEntered.promise;
			const cancelled = await rt.finishTask("boss", taskId, { outcome: "cancelled" });
			assert(cancelled.ok, `取消必须成功：${JSON.stringify(cancelled)}`);
			insertRelease.resolve();
			const result = await talk;
			assert(!result.ok, `投递中被取消不得对外报旧返工成功：${JSON.stringify(result)}`);
			assert(result.message.includes(taskId), `失败文案必须带 taskId：${result.message}`);
			// 三态里的第二态：正文已经交出去了，文案必须说「已送达」，不许说「未发出」。
			assert(
				result.message.includes("已送达") && !result.message.includes("未发出"),
				`已投出后被取消，文案不能说「未发出」：${result.message}`,
			);
			assert(!rt.pending.has(taskId), "取消后不得把 pending 挂回来");
			assert(!rt.concurrentTasks.has(taskId), "取消后不得留 concurrentTasks 残留");
			assert(!rt.assignedTasks.has(taskId), "账本行必须已删（不得复活）");
			assert(!readTaskLedger(fixture.paths).has(taskId), "盘上也不得复活这一行");
		} finally {
			insertRelease.resolve();
			headGate.resolve();
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

await check(
	"task-ledger-persist/E22-join(R3 steer) 的 insert 也要复核：投递中被取消 → 不复活、不谎报成功、文案说「已送达」",
	async () => {
		const fixture = freshProject("ledger-join-cancel");
		buildTeam(fixture);
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-join-cancel",
			deliverToBoss: () => {},
		});
		stubPool(rt);
		const observations = observeDelivery(rt);
		const insertEntered = Promise.withResolvers();
		const insertRelease = Promise.withResolvers();
		rt.pool.insert = async (name, text) => {
			observations.inserts.push({ name, text });
			insertEntered.resolve();
			await insertRelease.promise;
			return "";
		};
		try {
			const created = await rt.createTask("m_fix", "join 取消单");
			const taskId = created.taskId;
			await rt.settlePending(5000);
			// R3 现场：原轮「已 started 且目录就绪」，打回只能 steer（`join`）。
			rt.pending.set(taskId, {
				taskId,
				target: "m_fix",
				assigner: "boss",
				text: "join 取消单",
				generation: 1,
				cancellation: new AbortController(),
				started: { at: Date.now() },
				dirReady: true,
			});
			rt.pending.get(taskId).dirReady = true;
			observations.inserts.length = 0;
			const talk = rt.reworkTask("boss", taskId, `打回：${taskId} 请补测试`);
			await insertEntered.promise;
			const cancelled = await rt.finishTask("boss", taskId, { outcome: "cancelled" });
			assert(cancelled.ok, `取消必须成功：${JSON.stringify(cancelled)}`);
			insertRelease.resolve();
			const result = await talk;
			assert(!result.ok, `join 投递中被取消不得谎报成功：${JSON.stringify(result)}`);
			assert(
				result.message.includes(taskId) && result.message.includes("已送达") && !result.message.includes("未发出"),
				`join 的路上正文已经交出去了，文案必须说「已送达」：${result.message}`,
			);
			assert(!rt.pending.has(taskId), "取消后不得把 pending 挂回来");
			assert(!rt.concurrentTasks.has(taskId), "取消后不得留 concurrentTasks 残留");
			assert(!readTaskLedger(fixture.paths).has(taskId), "盘上不得复活这一行");
		} finally {
			insertRelease.resolve();
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

await check(
	"task-ledger-persist/E21b-隔离早排现场（pending 无 reworkPrompt、run 是旧快照、未 started）：追加正文必须补进 run.reworkPrompt 与内存 pending",
	async () => {
		const fixture = freshGitProject("ledger-isolated-early-queue");
		buildTeam(fixture);
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-isolated-early-queue",
			deliverToBoss: () => {},
		});
		stubPool(rt);
		const observations = observeDirs(rt);
		const appendText = "早排之后补的正文";
		try {
			const created = await rt.createTask("w1", "隔离早排单", undefined, undefined, { isolate: true });
			const taskId = created.taskId;
			await rt.settlePending(5000);
			const wtRec = rt.worktreeOf(taskId);
			assert(wtRec !== undefined, "前置：隔离任务必须留下 worktree");
			const acceptedAt = 1700000000000;
			// 现场照抄 `createTask(..., {isolate:true})` 早排那一格：pending 只有 `text`、**没有** `reworkPrompt`；
			// 账本 run 是 `queueTask` 写的旧快照，同样没有 `reworkPrompt`。
			const ledger = readTaskLedger(fixture.paths);
			const row = ledger.get(taskId);
			row.state = "active";
			row.reportedDone = false;
			row.run = {
				sessionId: "sess-isolated-early-queue",
				sender: "boss",
				generation: 1,
				acceptedAt,
				reworkWorktree: wtRec,
			};
			const generationBefore = row.generation;
			writeTaskLedger(fixture.paths, ledger);
			rt.tasks.reloadAssignedTasks();
			rt.pending.delete(taskId);
			rt.pending.set(taskId, {
				taskId,
				target: "w1",
				assigner: "boss",
				text: "隔离早排单",
				generation: 1,
				cancellation: new AbortController(),
				reworkWorktree: wtRec,
			});
			rt.taskPromises.set(taskId, Promise.resolve());
			rt.pool.memberDir = () => wtRec.path;
			observations.inserts.length = 0;
			observations.prompts.length = 0;
			try {
				const talk = await rt.reworkTask("boss", taskId, `再补一句：${taskId} ${appendText}`);
				assert(talk.ok, `早排现场的同目录追加必须成功：${JSON.stringify(talk)}`);
				const recorded = readTaskLedger(fixture.paths).get(taskId);
				assert(
					recorded?.run?.reworkPrompt === `[rework from boss]\n再补一句：${taskId} ${appendText}`,
					`账本 run.reworkPrompt 必须正好是本次正文（不得有伪造旧段）：${JSON.stringify(recorded?.run?.reworkPrompt)}`,
				);
				assert(
					recorded?.state === "active" && recorded?.reportedDone === false && recorded?.generation === generationBefore,
					`追加不得改状态/代数：${JSON.stringify({
						state: recorded?.state,
						reportedDone: recorded?.reportedDone,
						generation: recorded?.generation,
					})}`,
				);
				assert(recorded?.run?.acceptedAt === acceptedAt, `活的恢复凭据 acceptedAt 不许动：${recorded?.run?.acceptedAt}`);
				assert(
					rt.pending.get(taskId)?.reworkPrompt === `[rework from boss]\n再补一句：${taskId} ${appendText}`,
					`内存 pending 也要补上同一段正文：${JSON.stringify(rt.pending.get(taskId)?.reworkPrompt)}`,
				);
				assert(
					observations.inserts.length === 0 && observations.prompts.length === 0,
					`判 defer 的追加不许提前投递：inserts=${observations.inserts.length} prompts=${observations.prompts.length}`,
				);
			} finally {
				rt.taskPromises.delete(taskId);
			}
		} finally {
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

await check(
	"task-ledger-persist/E21-隔离工单已有活队列、成员就在该 worktree、尚未 started：追加正文必须落进账本 run.reworkPrompt",
	async () => {
		const fixture = freshGitProject("ledger-isolated-append");
		buildTeam(fixture);
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-isolated-append",
			deliverToBoss: () => {},
		});
		stubPool(rt);
		const observations = observeDirs(rt);
		const firstText = "[talk from boss]\n第一次返工";
		const secondText = "第二条追加正文";
		try {
			const created = await rt.createTask("w1", "隔离追加单", undefined, undefined, { isolate: true });
			const taskId = created.taskId;
			await rt.settlePending(5000);
			const wtRec = rt.worktreeOf(taskId);
			assert(wtRec !== undefined, "前置：隔离任务必须留下 worktree");
			// 造「已早排、还没开跑」的现场：`taskPromises` 有链（`decideDelivery` 判 defer）、`started` 未置。
			const ledger = readTaskLedger(fixture.paths);
			const row = ledger.get(taskId);
			row.state = "active";
			row.reportedDone = false;
			row.run = {
				sessionId: "sess-isolated-append",
				sender: "boss",
				generation: 1,
				acceptedAt: 1700000000000,
				reworkPrompt: firstText,
				reworkWorktree: wtRec,
			};
			writeTaskLedger(fixture.paths, ledger);
			rt.tasks.reloadAssignedTasks();
			rt.pending.delete(taskId);
			rt.pending.set(taskId, {
				taskId,
				target: "w1",
				assigner: "boss",
				text: "隔离追加单",
				generation: 1,
				cancellation: new AbortController(),
				reworkPrompt: firstText,
				reworkWorktree: wtRec,
			});
			const parked = Promise.resolve();
			rt.taskPromises.set(taskId, parked);
			// 「成员此刻已经在那个 worktree 里」：这一条正是 needsLedgerWrite 旧口径会判 false 的那格。
			rt.pool.memberDir = () => wtRec.path;
			observations.inserts.length = 0;
			observations.prompts.length = 0;
			try {
				const talk = await rt.reworkTask("boss", taskId, `再补一句：${taskId} ${secondText}`);
				const recorded = readTaskLedger(fixture.paths).get(taskId);
				assert(talk.ok, `同目录追加必须成功：${JSON.stringify(talk)}`);
				assert(
					recorded?.run?.reworkPrompt?.includes(firstText) === true &&
						recorded?.run?.reworkPrompt?.includes(secondText) === true,
					`账本 run.reworkPrompt 必须含两段正文（崩溃恢复才不丢）：${JSON.stringify(recorded?.run?.reworkPrompt)}`,
				);
				assert(
					recorded?.state === "active" && recorded?.reportedDone === false,
					`追加不得改变行状态：${JSON.stringify({ state: recorded?.state, reportedDone: recorded?.reportedDone })}`,
				);
				assert(
					observations.inserts.length === 0 && observations.prompts.length === 0,
					`判 defer 的追加不许提前投递：inserts=${observations.inserts.length} prompts=${observations.prompts.length}`,
				);
				assert(rt.pending.get(taskId) !== undefined, "追加后内存 pending 必须还在（它是正文载体）");
			} finally {
				rt.taskPromises.delete(taskId);
			}
		} finally {
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

await check(
	"task-ledger-persist/E20-驱动权接管：占位者已不在途时后来的 talk 必须接手驱动（恰好入队一次、正文不丢）",
	async () => {
		const fixture = freshGitProject("ledger-driver-takeover");
		buildTeam(fixture);
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-driver-takeover",
			deliverToBoss: () => {},
		});
		stubPool(rt);
		const observations = observeDirs(rt);
		let runs = 0;
		const recordedRun = rt.pool.runTask.bind(rt.pool);
		rt.pool.runTask = async (name, text, ...rest) => {
			runs += 1;
			return recordedRun(name, text, ...rest);
		};
		const oldText = "[talk from boss]\n第一次返工";
		const newText = "接管后追加的正文";
		try {
			const created = await rt.createTask("w1", "驱动权接管单", undefined, undefined, { isolate: true });
			const taskId = created.taskId;
			await rt.settlePending(5000);
			const wtRec = rt.worktreeOf(taskId);
			assert(wtRec !== undefined, "前置：隔离任务必须留下 worktree");
			assert(!rt.taskPromises.has(taskId), "前置：不能还挂着这条工单的回合");
			const ledger = readTaskLedger(fixture.paths);
			const row = ledger.get(taskId);
			row.state = "active";
			row.reportedDone = false;
			row.run = {
				sessionId: "sess-driver-takeover",
				sender: "boss",
				generation: 1,
				acceptedAt: 1700000000000,
				reworkPrompt: oldText,
			};
			writeTaskLedger(fixture.paths, ledger);
			rt.tasks.reloadAssignedTasks();
			rt.pending.delete(taskId);
			const pendingEntry = {
				taskId,
				target: "w1",
				assigner: "boss",
				text: "正文",
				generation: 1,
				cancellation: new AbortController(),
				reworkPrompt: oldText,
				reworkWorktree: wtRec,
				// 没有任何驱动者（没 `started`、`taskPromises` 也没有链）：后来的 talk 必须能接手驱动。
			};
			rt.pending.set(taskId, pendingEntry);
			observations.inserts.length = 0;
			observations.prompts.length = 0;
			const runsBefore = runs;
			const talk = await rt.reworkTask("boss", taskId, `再补一句：${taskId} ${newText}`);
			assert(talk.ok, `接管驱动必须成功：${JSON.stringify(talk)}`);
			for (let i = 0; i < 400 && runs === runsBefore; i += 1) {
				await new Promise((resolve) => setTimeout(resolve, 10));
			}
			assert(runs === runsBefore + 1, `接管后必须恰好入队跑一次：runs=${runs}（before=${runsBefore}）`);
			assert(
				observations.prompts.length === 1 &&
					observations.prompts[0].text.includes(oldText) &&
					reworkPromptReaches(observations.prompts[0].text, readTaskLedger(fixture.paths).get(taskId), newText),
				`那一轮必须读到合并后的正文：${JSON.stringify(observations.prompts.map((item) => item.text))}`,
			);
			assert(observations.inserts.length === 0, `接管走入队、不许 insert：${observations.inserts.length}`);
			await rt.settlePending(8000);
		} finally {
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

await check(
	"task-ledger-persist/E23-join(R3 steer) 的 insert 抛错：必须显式报「未发出」，不许谎报成功、不复活内存占位",
	async () => {
		const fixture = freshProject("ledger-join-insert-throws");
		buildTeam(fixture);
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-join-insert-throws",
			deliverToBoss: () => {},
		});
		stubPool(rt);
		const observations = observeDelivery(rt);
		try {
			const created = await rt.createTask("m_fix", "join 失败单");
			const taskId = created.taskId;
			await rt.settlePending(5000);
			// R3 现场：原轮「已 started 且目录就绪」→ 打回只能 steer（`join`）。
			const liveRound = {
				taskId,
				target: "m_fix",
				assigner: "boss",
				text: "join 失败单",
				generation: 1,
				cancellation: new AbortController(),
				started: { at: Date.now() },
				dirReady: true,
			};
			rt.pending.set(taskId, liveRound);
			observations.inserts.length = 0;
			rt.pool.insert = async () => {
				throw new Error("rack down");
			};
			const talk = await rt.reworkTask("boss", taskId, `打回：${taskId} 请补测试`);
			assert(!talk.ok, `join 投递失败必须显式失败：${JSON.stringify(talk)}`);
			assert(talk.message.includes(taskId), `失败文案必须带 taskId：${talk.message}`);
			assert(talk.message.includes("未发出"), `失败文案必须说「未发出」：${talk.message}`);
			assert(!talk.message.includes("已送达"), `没投出去就不许说「已送达」：${talk.message}`);
			assert(!rt.concurrentTasks.has(taskId), "投递失败的登记不得进 concurrentTasks");
			assert(
				rt.pending.get(taskId) === undefined || rt.pending.get(taskId) === liveRound,
				"投递失败不得换掉那条在跑回合的 pending（登记对象必须原样或撤掉）",
			);
			// 这次 R3 的登记本身已经落盘（active/未结算），失败的是投递：账本只能保持这一份登记，
			// 既不回滚成 pending_review，也不许出现第二份/被删掉的行。
			const after = readTaskLedger(fixture.paths).get(taskId);
			assert(
				after !== undefined && after.state === "active" && after.reportedDone === false,
				`投递失败后账本只能保留那次登记：${JSON.stringify({ state: after?.state, reportedDone: after?.reportedDone })}`,
			);
			assert(ledgerIds(fixture.paths).length === 1, "投递失败不得凭空多出账本行");
		} finally {
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

await check(
	"task-ledger-persist/E25-隔离活 pending（未 started、无 taskPromise、成员已在该目录）：必须锁内 append 后真入队，绝不用主目录 insert 驱动",
	async () => {
		const fixture = freshGitProject("ledger-isolated-live-no-promise");
		buildTeam(fixture);
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-isolated-live",
			deliverToBoss: () => {},
		});
		stubPool(rt);
		const observations = observeDirs(rt);
		const roundGate = Promise.withResolvers();
		const text = "隔离活 pending 的追加正文";
		try {
			const created = await rt.createTask("w1", "隔离活单", undefined, undefined, { isolate: true });
			const taskId = created.taskId;
			await rt.settlePending(5000);
			const wtRec = rt.worktreeOf(taskId);
			assert(wtRec !== undefined, "前置：隔离任务必须留下 worktree");
			const ledger = readTaskLedger(fixture.paths);
			const row = ledger.get(taskId);
			row.state = "active";
			row.reportedDone = false;
			row.run = {
				sessionId: "sess-isolated-live",
				sender: "boss",
				generation: 1,
				acceptedAt: 1700000000000,
				reworkWorktree: wtRec,
			};
			writeTaskLedger(fixture.paths, ledger);
			rt.tasks.reloadAssignedTasks();
			rt.pending.delete(taskId);
			rt.pending.set(taskId, {
				taskId,
				target: "w1",
				assigner: "boss",
				text: "隔离活单",
				generation: 1,
				cancellation: new AbortController(),
				reworkWorktree: wtRec,
			});
			rt.pool.memberDir = () => wtRec.path;
			rt.pool.runTask = async () => {
				await roundGate.promise;
				return { status: "done", text: "完成" };
			};
			observations.inserts.length = 0;
			observations.prompts.length = 0;
			const talk = await rt.reworkTask("boss", taskId, `再补一句：${taskId} ${text}`);
			assert(talk.ok, `隔离活 pending 的追加必须成功：${JSON.stringify(talk)}`);
			const recorded = readTaskLedger(fixture.paths).get(taskId);
			assert(
				recorded?.run?.reworkPrompt?.includes(text) === true,
				`隔离活 pending 的正文必须落在 run.reworkPrompt 上（重启才不丢）：${JSON.stringify(recorded?.run?.reworkPrompt)}`,
			);
			assert(
				observations.inserts.length === 0,
				`隔离活 pending 不许用主目录 insert 驱动（正文会进错目录）：${JSON.stringify(observations.inserts)}`,
			);
			assert(rt.taskPromises.has(taskId), "隔离活 pending 的追加必须真入队一次（同步建驱动链）");
			// 模拟重启：新 runtime 只从账本恢复，正文仍应在 run.reworkPrompt 上。
			const reborn = new StewardRuntime({
				cwd: fixture.dir,
				sessionId: "sess-isolated-live-reborn",
				deliverToBoss: () => {},
			});
			try {
				assert(
					reborn.assignedTasks.get(taskId)?.run?.reworkPrompt?.includes(text) === true,
					`重启后账本里正文必须还在：${JSON.stringify(reborn.assignedTasks.get(taskId)?.run?.reworkPrompt)}`,
				);
			} finally {
				reborn.stop();
			}
		} finally {
			roundGate.resolve();
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

await check(
	"task-ledger-persist/E24c-起跑前（prepare 副作用前）发现盘上已改派：盘上 run 逐字段不变、零 writer、零 runTask、告警恰一条",
	async () => {
		const fixture = freshGitProject("ledger-prepare-reassign");
		buildTeam(fixture);
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-prepare-reassign",
			deliverToBoss: () => {},
		});
		stubPool(rt);
		const warnings = [];
		rt.options.onWarning = (message) => warnings.push(message);
		const observations = observeDirs(rt);
		const taskId = "t-20261203180000-prepare-reassign";
		const reworkText = "[talk from boss]\n打回：请继续改";
		try {
			appendLedger(fixture.paths, [
				{
					taskId,
					target: "w1",
					assigner: "boss",
					assignerLabel: "boss",
					text: "排队后被改派的单",
					state: "active",
					reportPath: reportFile(fixture.paths, taskId),
					createdAt: 5,
					reportedDone: false,
					run: { sessionId: "sess-prepare-reassign", sender: "boss", generation: 1, acceptedAt: 5 },
				},
			]);
			rt.tasks.reloadAssignedTasks();
			// 另一个前台在「本进程还没起跑」的窗口里锁内改派，并把 run 换成它自己的快照。
			const ledger = readTaskLedger(fixture.paths);
			const row = ledger.get(taskId);
			row.target = "w2";
			row.assigner = "m_fix";
			row.run = { sessionId: "sess-other", sender: "boss", generation: 1, acceptedAt: 6, started: { at: 7 } };
			writeTaskLedger(fixture.paths, ledger);
			const reassigned = JSON.stringify(readTaskLedger(fixture.paths).get(taskId));
			const writersBefore = rt.worktrees.writers.size;
			const boundBefore = rt.worktrees.isBound("w1");
			warnings.length = 0;
			observations.prompts.length = 0;
			await rt.tasks.queueTask(
				taskId,
				{
					taskId,
					target: "w1",
					assigner: "boss",
					text: "排队后被改派的单",
					generation: rt.team.members.w1?.generation ?? 1,
					cancellation: new AbortController(),
					reworkPrompt: reworkText,
				},
				reportFile(fixture.paths, taskId),
			);
			await rt.settlePending(8000);
			const finalRow = readTaskLedger(fixture.paths).get(taskId);
			assert(
				JSON.stringify(finalRow) === reassigned,
				`这一行必须逐字段等于别台写入的那版：${reassigned} vs ${JSON.stringify(finalRow)}`,
			);
			assert(rt.worktrees.writers.size === writersBefore, `不得占用 writer 位：${rt.worktrees.writers.size}`);
			assert(rt.worktrees.isBound("w1") === boundBefore, "不得新建 worktree");
			assert(
				observations.prompts.filter((item) => item.text?.includes("打回：请继续改")).length === 0,
				`旧成员绝不许开跑：${JSON.stringify(observations.prompts.map((item) => item.text?.slice(0, 40)))}`,
			);
			assert(warnings.length === 1, `必须恰一条告警：${JSON.stringify(warnings)}`);
			assert(warnings[0].includes(taskId) && warnings[0].includes("改派"), `告警必须带 id 与原因：${warnings[0]}`);
		} finally {
			rt.stop();
		}
	},
);

await check(
	"task-ledger-persist/E24d-runTask 进入后被改派：旧回合收尾零写入、无报告、无回执、告警恰一条",
	async () => {
		const fixture = freshGitProject("ledger-round-reassign");
		buildTeam(fixture);
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-round-reassign",
			deliverToBoss: () => {},
		});
		stubPool(rt);
		const warnings = [];
		rt.options.onWarning = (message) => warnings.push(message);
		const inserts = [];
		rt.pool.insert = async (name, text) => {
			inserts.push({ name, text });
			return "";
		};
		const taskId = "t-20261203180000-round-reassign";
		const reportPath = reportFile(fixture.paths, taskId);
		let releaseRound;
		try {
			appendLedger(fixture.paths, [
				{
					taskId,
					target: "w1",
					assigner: "boss",
					assignerLabel: "boss",
					text: "跑起来后被改派的单",
					state: "active",
					reportPath,
					createdAt: 13,
					reportedDone: false,
					run: { sessionId: "sess-round-reassign", sender: "boss", generation: 1, acceptedAt: 13 },
				},
			]);
			rt.tasks.reloadAssignedTasks();
			const roundEntered = Promise.withResolvers();
			const holdRound = Promise.withResolvers();
			releaseRound = () => holdRound.resolve();
			rt.pool.runTask = async () => {
				roundEntered.resolve();
				await holdRound.promise;
				return { status: "done", text: "旧回合的产出正文" };
			};
			void rt.tasks.queueTask(
				taskId,
				{
					taskId,
					target: "w1",
					assigner: "boss",
					text: "跑起来后被改派的单",
					generation: rt.team.members.w1?.generation ?? 1,
					cancellation: new AbortController(),
					reworkPrompt: "[talk from boss]\n打回：跑起来后被改派",
				},
				reportPath,
			);
			await roundEntered.promise;
			// 投递已经发生（`runTask` 已在跑）：另一个前台此刻锁内改派，并把状态翻回待验收。
			const ledger = readTaskLedger(fixture.paths);
			const row = ledger.get(taskId);
			row.target = "w2";
			row.assigner = "m_fix";
			row.state = "pending_review";
			row.run = { sessionId: "sess-other", sender: "boss", generation: 1, acceptedAt: 14, started: { at: 15 } };
			writeTaskLedger(fixture.paths, ledger);
			const reassigned = JSON.stringify(readTaskLedger(fixture.paths).get(taskId));
			warnings.length = 0;
			releaseRound();
			await rt.settlePending(8000);
			const finalRow = readTaskLedger(fixture.paths).get(taskId);
			assert(
				JSON.stringify(finalRow) === reassigned,
				`旧回合收尾必须零写入（不许推状态/写 lastReportText/清别人 run）：${reassigned} vs ${JSON.stringify(finalRow)}`,
			);
			assert(!existsSync(reportPath), "旧回合收尾不得写报告");
			assert(
				inserts.filter((item) => item.text?.includes("[reply from")).length === 0,
				`不得补发回执：${JSON.stringify(inserts.map((item) => item.text?.slice(0, 30)))}`,
			);
			assert(warnings.length === 1, `必须恰一条告警：${JSON.stringify(warnings)}`);
			assert(warnings[0].includes(taskId), `告警必须带任务 id：${warnings[0]}`);
		} finally {
			releaseRound?.();
			rt.stop();
		}
	},
);

await check(
	"task-ledger-persist/E29-首轮 runTask 抛错、重试前发现已改派：第二次绝不许再投递旧正文",
	async () => {
		const fixture = freshGitProject("ledger-retry-reassign");
		buildTeam(fixture);
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-retry-reassign",
			deliverToBoss: () => {},
		});
		stubPool(rt);
		const warnings = [];
		rt.options.onWarning = (message) => warnings.push(message);
		const taskId = "t-20261203180000-retry-reassign";
		const reportPath = reportFile(fixture.paths, taskId);
		try {
			appendLedger(fixture.paths, [
				{
					taskId,
					target: "w1",
					assigner: "boss",
					assignerLabel: "boss",
					text: "首轮抛错后被改派的单",
					state: "active",
					reportPath,
					createdAt: 16,
					reportedDone: false,
					run: { sessionId: "sess-retry-reassign", sender: "boss", generation: 1, acceptedAt: 16 },
				},
			]);
			rt.tasks.reloadAssignedTasks();
			let attempts = 0;
			rt.pool.runTask = async () => {
				attempts += 1;
				// 首轮：先抛错，随后在 catch 里把账本改派掉，重试前的权威读必须读到这个结果。
				if (attempts === 1) {
					const ledger = readTaskLedger(fixture.paths);
					const row = ledger.get(taskId);
					row.target = "w2";
					row.run = { sessionId: "sess-other", sender: "boss", generation: 1, acceptedAt: 17, started: { at: 18 } };
					writeTaskLedger(fixture.paths, ledger);
					throw new Error("首轮失败");
				}
				return { status: "done", text: "不该发生的第二轮" };
			};
			void rt.tasks.queueTask(
				taskId,
				{
					taskId,
					target: "w1",
					assigner: "boss",
					text: "首轮抛错后被改派的单",
					generation: rt.team.members.w1?.generation ?? 1,
					cancellation: new AbortController(),
					reworkPrompt: "[talk from boss]\n打回：首轮抛错",
				},
				reportPath,
			);
			await rt.settlePending(8000);
			assert(attempts === 1, `首轮抛错后重试前已改派，不得再投一次：attempts=${attempts}`);
			const finalRow = readTaskLedger(fixture.paths).get(taskId);
			assert(finalRow?.target === "w2", `盘上必须保持别台写入的 w2：${finalRow?.target}`);
			assert(finalRow?.run?.started?.at === 18, `别台 run 快照必须逐字段不变：${JSON.stringify(finalRow?.run)}`);
			assert(!existsSync(reportPath), "这一轮不得写报告");
			assert(warnings.length === 1, `必须恰一条告警：${JSON.stringify(warnings)}`);
			assert(warnings[0].includes(taskId) && warnings[0].includes("改派"), `告警必须带 id 与原因：${warnings[0]}`);
			assert(attempts >= 1, "前置：首轮必须真的投过一次");
		} finally {
			rt.stop();
		}
	},
);

await check(
	"task-ledger-persist/E30-已交卷后回合被 abort、且这一单已在盘上被别台改派：报告文件字节逐字节不变、w2 行零改动、无回执、告警恰一条",
	async () => {
		const fixture = freshGitProject("ledger-settle-report-reassign");
		buildTeam(fixture);
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-settle-report-reassign",
			deliverToBoss: () => {},
		});
		stubPool(rt);
		const warnings = [];
		rt.options.onWarning = (message) => warnings.push(message);
		const inserts = [];
		rt.pool.insert = async (name, text) => {
			inserts.push({ name, text });
			return "";
		};
		rt.pool.say = async () => {};
		const taskId = "t-20261203180000-report-reassign";
		const reworkText = "[talk from boss]\n打回：请继续改";
		let releaseRound;
		try {
			appendLedger(fixture.paths, [
				{
					taskId,
					target: "w1",
					assigner: "boss",
					assignerLabel: "boss",
					text: "已交卷后改派的单",
					state: "active",
					reportPath: reportFile(fixture.paths, taskId),
					createdAt: 10,
					reportedDone: false,
					run: { sessionId: "sess-settle-report-reassign", sender: "boss", generation: 1, acceptedAt: 10 },
				},
			]);
			rt.tasks.reloadAssignedTasks();
			// 返工那一轮：先让成员「交卷」，再卡住等外部 abort（正是 `settleDeliveredReport` 的入口条件）。
			const roundEntered = Promise.withResolvers();
			const holdRound = Promise.withResolvers();
			releaseRound = () => holdRound.resolve();
			rt.pool.runTask = async (_name, _text, _timeout, signal) => {
				roundEntered.resolve();
				// 交卷：走真实事件通道，账本写下 `reportedDone` + `lastReportText`。
				rt.pool.eventHandlers[0]("w1", {
					kind: "report",
					generation: 1,
					escalate: false,
					taskId,
					reportKind: "done",
					text: "结论：交付正文 v1",
				});
				await holdRound.promise;
				await new Promise((resolve) => {
					if (signal?.aborted) return resolve("aborted");
					signal?.addEventListener("abort", () => resolve("aborted"), { once: true });
				});
				return { status: "failed", error: "cancelled" };
			};
			// 起跑（不 await 整轮）：这一轮要等我们在外部 abort 之后才收尾。
			void rt.tasks.queueTask(
				taskId,
				{
					taskId,
					target: "w1",
					assigner: "boss",
					text: "已交卷后改派的单",
					generation: rt.team.members.w1?.generation ?? 1,
					cancellation: new AbortController(),
					reworkPrompt: reworkText,
				},
				reportFile(fixture.paths, taskId),
			);
			await roundEntered.promise;
			// 报告此刻还不存在（`report(done)` 只记账本，写盘在收尾里）。
			const reportPath = reportFile(fixture.paths, taskId);
			assert(!existsSync(reportPath), "前置：收尾之前报告文件还不该存在");
			const placeHolder = "别台结算写入的报告正文";
			writeFileSync(reportPath, placeHolder, "utf8");
			const bytesBefore = readFileSync(reportPath);
			// 另一个前台锁内改派（target/assigner/run 全换），随后本进程才因 abort 进入 `settleDeliveredReport`。
			const ledger = readTaskLedger(fixture.paths);
			const row = ledger.get(taskId);
			row.target = "w2";
			row.assigner = "m_fix";
			row.state = "pending_review";
			row.run = { sessionId: "sess-other", sender: "boss", generation: 1, acceptedAt: 11, started: { at: 12 } };
			writeTaskLedger(fixture.paths, ledger);
			const reassigned = JSON.stringify(readTaskLedger(fixture.paths).get(taskId));
			warnings.length = 0;
			inserts.length = 0;
			await rt.pauseWork("E30 暂停");
			releaseRound();
			await rt.settlePending(8000);
			assert(
				sameBytes(bytesBefore, readFileSync(reportPath)),
				`报告文件必须逐字节不变（绝不许覆盖别台结算那一版）：${JSON.stringify(readFileSync(reportPath, "utf8").slice(0, 40))}`,
			);
			const finalRow = readTaskLedger(fixture.paths).get(taskId);
			assert(
				JSON.stringify(finalRow) === reassigned,
				`w2 那一行必须逐字段零改动：${reassigned} vs ${JSON.stringify(finalRow)}`,
			);
			assert(
				inserts.filter((item) => item.text?.includes("[reply from")).length === 0,
				`不得补发回执：${JSON.stringify(inserts.map((item) => item.text?.slice(0, 30)))}`,
			);
			assert(warnings.length === 1, `必须恰一条告警：${JSON.stringify(warnings)}`);
			assert(warnings[0].includes(taskId), `告警必须带任务 id：${warnings[0]}`);
		} finally {
			releaseRound?.();
			rt.stop();
		}
	},
);

await check(
	"task-ledger-persist/E31-结账时锁忙（另一前台真持 BEGIN EXCLUSIVE）：绝不发布旧报告、w2 行零改动、告警恰一条",
	async () => {
		const fixture = freshGitProject("ledger-settle-busy");
		buildTeam(fixture);
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-settle-busy",
			deliverToBoss: () => {},
		});
		stubPool(rt);
		const warnings = [];
		rt.options.onWarning = (message) => warnings.push(message);
		const inserts = [];
		rt.pool.insert = async (name, text) => {
			inserts.push({ name, text });
			return "";
		};
	const taskId = "t-20261203180000-settle-busy";
	const reworkText = "[talk from boss]\n打回：请继续改";
	const reportPath = reportFile(fixture.paths, taskId);
	let releaseRound;
		let holder;
		try {
			appendLedger(fixture.paths, [
				{
					taskId,
					target: "w1",
					assigner: "boss",
					assignerLabel: "boss",
					text: "结账时锁忙的单",
					state: "active",
					reportPath,
					createdAt: 20,
					reportedDone: false,
					run: { sessionId: "sess-settle-busy", sender: "boss", generation: 1, acceptedAt: 20 },
				},
			]);
			rt.tasks.reloadAssignedTasks();
			const roundEntered = Promise.withResolvers();
			const holdRound = Promise.withResolvers();
			releaseRound = () => holdRound.resolve();
			const cancel = new AbortController();
			// pauseWork 会先同步 abort 当前任务再等运行中 Promise 落地；接到 abort 即放行，避免把 10s 兜底超时耗满。
			cancel.signal.addEventListener("abort", () => releaseRound(), { once: true });
		rt.pool.runTask = async (_name, _text, _timeout, signal) => {
			roundEntered.resolve();
			// 交卷走真实入口 `delivery.deliverReport`（`pool.eventHandlers` 只有 `start()` 之后才有）。
			rt.delivery.deliverReport(rt.team.members.w1, {
				kind: "report",
				generation: 1,
				escalate: false,
				taskId,
				reportKind: "done",
				text: "结论：交付正文 v1",
			});
			await holdRound.promise;
			await new Promise((resolve) => {
				if (signal?.aborted) return resolve("aborted");
				signal?.addEventListener("abort", () => resolve("aborted"), { once: true });
			});
			return { status: "failed", error: "cancelled" };
		};
			// 起跑（不 await 整轮）：这一轮要等我们把项目锁占住之后才收尾。
			void rt.tasks.queueTask(
				taskId,
				{
					taskId,
					target: "w1",
					assigner: "boss",
					text: "结账时锁忙的单",
					generation: rt.team.members.w1?.generation ?? 1,
					cancellation: cancel,
					reworkPrompt: reworkText,
				},
				reportPath,
			);
			await roundEntered.promise;
			assert(!existsSync(reportPath), "前置：收尾之前报告文件还不该存在");
			writeFileSync(reportPath, "别台结算写入的报告正文", "utf8");
			const bytesBefore = readFileSync(reportPath);
			// 另一个前台真持 `state.sqlite` 的 EXCLUSIVE 锁：本进程的结账 mutate 会重试到预算耗尽。
			holder = await holdLockElsewhere(fixture.paths);
			assert(holder.ok, "前置：子进程必须真的占住项目锁");
			const rowBefore = JSON.stringify(readTaskLedger(fixture.paths).get(taskId));
			warnings.length = 0;
			inserts.length = 0;
			// 走 `pauseWork` 暂停这一轮（与 E30 同一入口）：abort 之后收尾才会进 `settleDeliveredReport`。
			await rt.pauseWork("E31 暂停");
			releaseRound();
			await rt.settlePending(12000);
			assert(
				sameBytes(bytesBefore, readFileSync(reportPath)),
				`锁忙时绝不许发布旧报告：${JSON.stringify(readFileSync(reportPath, "utf8").slice(0, 40))}`,
			);
			assert(
				JSON.stringify(readTaskLedger(fixture.paths).get(taskId)) === rowBefore,
				"账本一行都不许改（锁忙时本进程根本没拿到写权）",
			);
			assert(warnings.length === 1, `必须恰一条告警：${JSON.stringify(warnings)}`);
			assert(
				warnings[0].includes(taskId) && warnings[0].includes("未结算"),
				`告警必须写清任务 id 与未结算：${warnings[0]}`,
			);
			assert(
				inserts.filter((item) => item.text?.includes("[reply from")).length === 0,
				`未结算不得补发回执：${JSON.stringify(inserts.map((item) => item.text?.slice(0, 30)))}`,
			);
		} finally {
			releaseRound?.();
			await holder?.release();
			rt.stop();
		}
	},
);

await check(
	"task-ledger-persist/E32-结账取锁前被别台改派：不发布报告、w2 行零改动、告警恰一条",
	async () => {
		const fixture = freshGitProject("ledger-settle-pre-lock-reassign");
		buildTeam(fixture);
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-settle-pre-lock-reassign",
			deliverToBoss: () => {},
		});
		stubPool(rt);
		const warnings = [];
		rt.options.onWarning = (message) => warnings.push(message);
		const taskId = "t-20261203180000-settle-pre-lock";
		const reworkText = "[talk from boss]\n打回：请继续改";
		const reportPath = reportFile(fixture.paths, taskId);
		let releaseRound;
		let reassigned;
		try {
			appendLedger(fixture.paths, [
				{
					taskId,
					target: "w1",
					assigner: "boss",
					assignerLabel: "boss",
					text: "取锁前被改派的单",
					state: "active",
					reportPath,
					createdAt: 21,
					reportedDone: false,
					run: { sessionId: "sess-settle-pre-lock-reassign", sender: "boss", generation: 1, acceptedAt: 21 },
				},
			]);
			rt.tasks.reloadAssignedTasks();
			const roundEntered = Promise.withResolvers();
			const holdRound = Promise.withResolvers();
			releaseRound = () => holdRound.resolve();
			rt.pool.runTask = async (_name, _text, _timeout, signal) => {
				roundEntered.resolve();
				rt.delivery.deliverReport(rt.team.members.w1, {
					kind: "report",
					generation: 1,
					escalate: false,
					taskId,
					reportKind: "done",
					text: "结论：交付正文 v1",
				});
				// 等外部 abort（或测试收尾）：`pauseWork` 会 abort 这一轮，这里必须能被 abort 唤醒，
				// 否则 `pauseWork` 等回合收尾、回合等测试放闸 —— 互锁。
				await Promise.race([
					holdRound.promise,
					new Promise((resolve) => {
						if (signal?.aborted) return resolve("aborted");
						signal?.addEventListener("abort", () => resolve("aborted"), { once: true });
					}),
				]);
				// 窗口就在这里：回合已经 abort、还没回到收尾里的那次 mutate —— 另一个前台此刻锁内改派。
				// `writeTaskLedger` 是同步的，正好可以在同一个 tick 里把「取锁前」这个瞬间钉死。
				const ledger = readTaskLedger(fixture.paths);
				const row = ledger.get(taskId);
				row.target = "w2";
				row.assigner = "m_fix";
				row.state = "pending_review";
				row.run = { sessionId: "sess-other", sender: "boss", generation: 1, acceptedAt: 22, started: { at: 23 } };
				writeTaskLedger(fixture.paths, ledger);
				reassigned = JSON.stringify(readTaskLedger(fixture.paths).get(taskId));
				return { status: "failed", error: "cancelled" };
			};
			void rt.tasks.queueTask(
				taskId,
				{
					taskId,
					target: "w1",
					assigner: "boss",
					text: "取锁前被改派的单",
					generation: rt.team.members.w1?.generation ?? 1,
					cancellation: new AbortController(),
					reworkPrompt: reworkText,
				},
				reportPath,
			);
			await roundEntered.promise;
			assert(!existsSync(reportPath), "前置：收尾之前报告文件还不该存在");
			writeFileSync(reportPath, "别台结算写入的报告正文", "utf8");
			const bytesBefore = readFileSync(reportPath);
			warnings.length = 0;
			await rt.pauseWork("E32 暂停");
			releaseRound();
			await rt.settlePending(12000);
			assert(reassigned !== undefined, "前置：结账取锁前必须已经改派");
			assert(
				sameBytes(bytesBefore, readFileSync(reportPath)),
				`改派后绝不许发布旧报告：${JSON.stringify(readFileSync(reportPath, "utf8").slice(0, 40))}`,
			);
			assert(
				JSON.stringify(readTaskLedger(fixture.paths).get(taskId)) === reassigned,
				`w2 那一行必须逐字段零改动：${reassigned} vs ${JSON.stringify(readTaskLedger(fixture.paths).get(taskId))}`,
			);
			assert(warnings.length === 1, `必须恰一条告警：${JSON.stringify(warnings)}`);
			assert(warnings[0].includes(taskId), `告警必须带任务 id：${warnings[0]}`);
		} finally {
			releaseRound?.();
			rt.stop();
		}
	},
);

await check(
	"task-ledger-persist/E24-执行期改派：开跑前发现盘上已改派 → 不跑旧正文、不补写活、告警恰一条、无残留",
	async () => {
		const fixture = freshGitProject("ledger-exec-reassign");
		buildTeam(fixture);
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-exec-reassign",
			deliverToBoss: () => {},
		});
		stubPool(rt);
		const warnings = [];
		rt.options.onWarning = (message) => warnings.push(message);
		const observations = observeDirs(rt);
		const reworkText = "[talk from boss]\n打回：请继续改";
		try {
			const created = await rt.createTask("w1", "执行期改派单", undefined, undefined, { isolate: true });
			const taskId = created.taskId;
			await rt.settlePending(5000);
			const reportBytes = readFileSync(reportFile(fixture.paths, taskId));
			observations.prompts.length = 0;
			warnings.length = 0;
			const fence = fenceSyncMemberContext(rt);
			const talk = rt.reworkTask("boss", taskId, `打回：${taskId} 请继续改`);
			await fence.entered;
			// 执行期窗口：另一个前台在锁内把这一单改派给 w2（并把状态翻回待验收）。
			const beforeText = readTaskLedger(fixture.paths).get(taskId)?.lastReportText;
			const ledger = readTaskLedger(fixture.paths);
			const row = ledger.get(taskId);
			row.target = "w2";
			row.state = "pending_review";
			writeTaskLedger(fixture.paths, ledger);
			fence.release();
			assert((await talk).ok, "投递那一刻账本还没变，这次 talk 必须成功");
			await rt.settlePending(8000);
			const finalRow = readTaskLedger(fixture.paths).get(taskId);
			assert(finalRow?.target === "w2", `盘上归属必须保持别台写入的 w2：${finalRow?.target}`);
			assert(
				finalRow?.state === "pending_review",
				`撤销后不许把行强行改回 active：${JSON.stringify({ state: finalRow?.state, target: finalRow?.target })}`,
			);
			assert(
				finalRow?.lastReportText === beforeText,
				`撤销后不许写旧回执正文：${JSON.stringify({ before: beforeText, after: finalRow?.lastReportText })}`,
			);
			assert(
				observations.prompts.filter((item) => item.text?.includes(reworkText)).length === 0,
				`旧成员这一轮绝不许开跑：${JSON.stringify(observations.prompts.map((item) => item.text?.slice(0, 20)))}`,
			);
			assert(warnings.length === 1, `必须恰一条告警（未执行/已改派）：${JSON.stringify(warnings)}`);
			assert(warnings[0].includes(taskId) && warnings[0].includes("改派"), `告警必须带任务 id 与原因：${warnings[0]}`);
			assert(!rt.pending.has(taskId), "落空的这一轮不得把 pending 挂回来");
			assert(!rt.taskPromises.has(taskId), "落空的这一轮不得把 taskPromises 挂回来");
			assert(sameBytes(reportBytes, readFileSync(reportFile(fixture.paths, taskId))), "撤销后不许写旧报告");
		} finally {
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

await check(
	"task-ledger-persist/E24e-正常取消（finishTask cancelled）不得冒归属告警：早/晚两处 skipped 都走静默收尾",
	async () => {
		const fixture = freshGitProject("ledger-cancel-quiet");
		buildTeam(fixture);
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-cancel-quiet",
			deliverToBoss: () => {},
		});
		stubPool(rt);
		const warnings = [];
		rt.options.onWarning = (message) => warnings.push(message);
		const observations = observeDirs(rt);
		try {
			// 早处：`syncMemberContext` 栅栏（`prepareTaskWorkspace` 还没做完副作用）时取消。
			const earlyId = "t-20261203180000-cancel-early";
			appendLedger(fixture.paths, [
				{
					taskId: earlyId,
					target: "w1",
					assigner: "boss",
					assignerLabel: "boss",
					text: "早处取消的单",
					state: "active",
					reportPath: reportFile(fixture.paths, earlyId),
					createdAt: 8,
					reportedDone: false,
					run: { sessionId: "sess-cancel-quiet", sender: "boss", generation: 1, acceptedAt: 8 },
				},
			]);
			rt.tasks.reloadAssignedTasks();
			warnings.length = 0;
			const fence = fenceSyncMemberContext(rt);
			const earlyCancel = new AbortController();
			// finishTask(cancelled) 先改写账本并同步 abort，再等在途 Promise 收尾；接到 abort 后立即放行栅栏，免耗 5s 兜底等待。
			earlyCancel.signal.addEventListener("abort", () => fence.release(), { once: true });
			// 不 await：`queueTask` 返回的是整轮收尾的链，而这一轮正被下面的栅栏卡住 —— await 会自锁。
			void rt.tasks.queueTask(
				earlyId,
				{
					taskId: earlyId,
					target: "w1",
					assigner: "boss",
					text: "早处取消的单",
					generation: rt.team.members.w1?.generation ?? 1,
					cancellation: earlyCancel,
					reworkPrompt: "[talk from boss]\n打回：早处取消",
				},
				reportFile(fixture.paths, earlyId),
			);
			await fence.entered;
			const cancelledEarly = await rt.finishTask("boss", earlyId, { outcome: "cancelled" });
			assert(cancelledEarly.ok, `取消必须成功：${JSON.stringify(cancelledEarly)}`);
			fence.release();
			await rt.settlePending(8000);

			assert(warnings.length === 0, `正常取消不得冒归属告警：${JSON.stringify(warnings)}`);

			// 晚处：先起跑（`setMemberDir` 之后的窗口），再取消。
			const lateId = "t-20261203180000-cancel-late";
			const runGate = Promise.withResolvers();
			const lateCancel = new AbortController();
			lateCancel.signal.addEventListener("abort", () => runGate.resolve(), { once: true });
			rt.pool.runTask = async (name, text) => {
				observations.prompts.push({ name, text, dir: rt.pool.memberDir(name) });
				await runGate.promise;
				return { status: "failed", error: "cancelled" };
			};
			appendLedger(fixture.paths, [
				{
					taskId: lateId,
					target: "w1",
					assigner: "boss",
					assignerLabel: "boss",
					text: "晚处取消的单",
					state: "active",
					reportPath: reportFile(fixture.paths, lateId),
					createdAt: 9,
					reportedDone: false,
					run: { sessionId: "sess-cancel-quiet", sender: "boss", generation: 1, acceptedAt: 9 },
				},
			]);
			rt.tasks.reloadAssignedTasks();
			warnings.length = 0;
			observations.prompts.length = 0;
			void rt.tasks.queueTask(
				lateId,
				{
					taskId: lateId,
					target: "w1",
					assigner: "boss",
					text: "晚处取消的单",
					generation: rt.team.members.w1?.generation ?? 1,
					cancellation: lateCancel,
					reworkPrompt: "[talk from boss]\n打回：晚处取消",
				},
				reportFile(fixture.paths, lateId),
			);
			const deadline = Date.now() + 5000;
			while (observations.prompts.length === 0 && Date.now() < deadline) {
				await new Promise((resolve) => setTimeout(resolve, 10));
			}
			const cancelledLate = await rt.finishTask("boss", lateId, { outcome: "cancelled" });
			assert(cancelledLate.ok, `取消必须成功：${JSON.stringify(cancelledLate)}`);
			runGate.resolve();
			await rt.settlePending(8000);

			assert(warnings.length === 0, `正常取消不得冒归属告警：${JSON.stringify(warnings)}`);
		} finally {
			rt.stop();
		}
	},
);

await check(
	"task-ledger-persist/E24b-反向兼容：普通 createTask 与 resume 恢复不受执行期归属拦截影响",
	async () => {
		const fixture = freshProject("ledger-exec-compat");
		buildTeam(fixture);
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-exec-compat",
			deliverToBoss: () => {},
		});
		stubPool(rt);
		const warnings = [];
		rt.options.onWarning = (message) => warnings.push(message);
		const observations = observeDirs(rt);
		try {
			const fence = fenceSyncMemberContext(rt);
			const createdPromise = rt.createTask("w1", "普通首跑单");
			await fence.entered;
			fence.release();
			const created = await createdPromise;
			await rt.settlePending(5000);
			assert(warnings.length === 0, `普通首跑不许有归属告警：${JSON.stringify(warnings)}`);
			assert(observations.prompts.length === 1, `普通首跑必须真跑一轮：${observations.prompts.length}`);
			assert(readTaskLedger(fixture.paths).get(created.taskId)?.state === "pending_review", "普通首跑必须正常结算");
			// resume 路径：pending 不带 `reworkPrompt`（恢复不是返工），一律放行。
			const resumeId = "t-20261203130000-resume-compat";
			seedLedger(fixture.paths, [
				{
					taskId: resumeId,
					target: "w2",
					assigner: "boss",
					assignerLabel: "boss",
					text: "恢复单",
					state: "active",
					reportPath: reportFile(fixture.paths, resumeId),
					createdAt: 4,
					reportedDone: false,
				},
			]);
			rt.tasks.reloadAssignedTasks();
			observations.prompts.length = 0;
			await rt.tasks.queueTask(
				resumeId,
				{
					taskId: resumeId,
					target: "w2",
					assigner: "boss",
					text: "恢复单",
					generation: rt.team.members.w2?.generation ?? 1,
					cancellation: new AbortController(),
					resuming: true,
				},
				reportFile(fixture.paths, resumeId),
			);
			await rt.settlePending(5000);
			assert(warnings.length === 0, `恢复路径不许被归属拦截：${JSON.stringify(warnings)}`);
			assert(observations.prompts.length === 1, `恢复路径必须真跑一轮：${observations.prompts.length}`);
		} finally {
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

await check(
	"task-ledger-persist/E26-返工权威读失败（账本坏了）：fail closed —— 零投递、ok:false 说「未发出」、账本字节不变",
	async () => {
		const fixture = freshProject("ledger-authoritative-read-fail");
		buildTeam(fixture);
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-authoritative-read-fail",
			deliverToBoss: () => {},
		});
		stubPool(rt);
		const observations = observeDirs(rt);
		const taskId = "t-20261203130000-authoritative-read-fail";
		try {
			appendLedger(fixture.paths, [
				{
					taskId,
					target: "m_fix",
					assigner: "boss",
					assignerLabel: "boss",
					text: "权威读失败单",
					state: "pending_review",
					reportPath: reportFile(fixture.paths, taskId),
					createdAt: 5,
					reportedDone: true,
				},
			]);
			rt.tasks.reloadAssignedTasks();
			// 把账本截断成坏 JSON：`reloadAssignedTasks()` 会沿用内存快照，只有权威读才会发现。
			const good = readFileSync(fixture.paths.tasks);
			writeFileSync(fixture.paths.tasks, good.subarray(0, good.length - 40));
			const broken = ledgerBytes(fixture.paths);
			observations.inserts.length = 0;
			const talk = await rt.reworkTask("boss", taskId, `打回：${taskId} 请继续改`);
			assert(!talk.ok, `账本读失败必须显式失败：${JSON.stringify(talk)}`);
			assert(talk.message.includes("未发出"), `文案必须说「未发出」：${talk.message}`);
			assert(
				observations.inserts.length === 0 && observations.prompts.length === 0,
				`读不到权威行就不许投递：inserts=${observations.inserts.length} prompts=${observations.prompts.length}`,
			);
			assert(sameBytes(broken, ledgerBytes(fixture.paths)), "读失败不得改动账本字节");
		} finally {
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

// ---------------------------------------------------------------- E33/E34. 跨 `await syncMemberContext` 的误投递（投前必须重读权威账本）

await check(
	"task-ledger-persist/E33-跨 await 误投递(原回合在跑+真取消)：屏障期间别台 finishTask(cancelled) 删行 → 零投递、ok:false「未发出」",
	async () => {
		const fixture = freshProject("ledger-cancel-live-round");
		buildTeam(fixture);
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-cancel-live-round",
			deliverToBoss: () => {},
		});
		stubPool(rt);
		const observations = observeDelivery(rt);
		const taskId = "t-20261204010000-cancel-live-round";
		// 原回合仍在跑：账本 `pending_review` + 已 started 的活 run，内存那条 pending 已 `dirReady`。
		// 打回走 R3 → `decideDelivery` 判 `join`（正文本该 steer 进那一轮），投递点在 `await syncMemberContext` 之后。
		// 原回合跑在**另一个前台**的会话里（这正是「本前台没法 abort 它」的真实形态），
		// 所以 `run.sessionId` 必须写成那个前台的 session，别台的 `finishTask(cancelled)` 才走得通。
		const seededRun = {
			sessionId: "sess-other-frontend-e33",
			sender: "boss",
			generation: 1,
			acceptedAt: 1700000000000,
			started: { at: 1700000001000 },
			priorReportKey: "k-e33",
		};
		seedLedger(fixture.paths, [
			{
				taskId,
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				text: `${taskId} 的正文`,
				state: "pending_review",
				reportedDone: true,
				reportPath: reportFile(fixture.paths, taskId),
				createdAt: 1,
				generation: 1,
				run: JSON.parse(JSON.stringify(seededRun)),
			},
		]);
		rt.tasks.reloadAssignedTasks();
		const pendingEntry = liveRoundPending(taskId, undefined, {
			generation: 1,
			dirReady: true,
			prompt: "[talk from boss]\n第一次打回",
		});
		rt.pending.set(taskId, pendingEntry);
		const other = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-other-frontend-e33",
			deliverToBoss: () => {},
		});
		stubPool(other);
		const fence = fenceSyncMemberContext(rt);
		try {
			const text = `打回：${taskId} 原回合还在跑，补一条约束`;
			const talk = rt.reworkTask("boss", taskId, text);
			await fence.entered;
			// 真实结单入口（另一个前台）：取消会先删账本行，而 `plan.pending` 是这次 talk 新造的对象，
			// 拿不到那条 `cancellation` —— 只有投前重读盘才看得出来。
			const cancelled = await other.finishTask("boss", taskId, { outcome: "cancelled" });
			assert(cancelled.ok, `前置：别台的取消必须成功：${JSON.stringify(cancelled)}`);
			assert(!readTaskLedger(fixture.paths).has(taskId), "前置：取消必须先把账本行删掉");
			fence.release();
			const result = await talk;
			assert(!result.ok, `取消之后这条 talk 不得报成功：${JSON.stringify(result)}`);
			assert(result.message.includes(taskId), `失败文案必须带 taskId：${result.message}`);
			assert(result.message.includes("未发出"), `失败文案必须写清未发出：${result.message}`);
			const talkInserts = observations.inserts.filter((item) => item.text?.includes("补一条约束"));
			assert(talkInserts.length === 0, `账本行已删就一条都不许投：${JSON.stringify(talkInserts.map((i) => i.name))}`);
			assert(observations.announced.length === 0, "取消后不得向 boss 回执已登记");
			assert(!rt.concurrentTasks.has(taskId), "投前复核失败后不得挂 concurrentTasks");
			assert(!rt.taskPromises.has(taskId), "投前复核失败后不得另起回合链");
			assert(rt.pending.get(taskId) === pendingEntry, "活回合的那条 pending 不得被换掉/摘掉");
			assert(!readTaskLedger(fixture.paths).has(taskId), "账本上不得把已结单的行复活回来");
		} finally {
			fence.release();
			await other.stopAndWait();
			other.stop();
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

await check(
	"task-ledger-persist/E34-跨 await 误投递(忙碌主管+真结单)：屏障期间别台 finishTask(done) 删行 → 零投递、ok:false「未发出」",
	async () => {
		const fixture = freshProject("ledger-done-busy-supervisor");
		buildTeam(fixture);
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-done-busy-supervisor",
			deliverToBoss: () => {},
		});
		stubPool(rt);
		const observations = observeDelivery(rt);
		// 主管手里有在途队列 → 非隔离返工走「先 insert 一条驱动那一轮」的分支（insert 之后才挂 concurrentTasks）。
		const headGate = Promise.withResolvers();
		let runs = 0;
		rt.pool.runTask = async () => {
			runs += 1;
			await headGate.promise;
			return { status: "done", text: "完成" };
		};
		const taskId = "t-20261204010000-done-busy-supervisor";
		const other = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-other-frontend-e34",
			deliverToBoss: () => {},
		});
		stubPool(other);
		const fence = fenceSyncMemberContext(rt);
		try {
			await rt.insert("m_fix", "先跑的单", { taskId: "t-20261204010000-head-e34" });
			assert(rt.taskQueues.has("m_fix"), "前置：主管手里必须有一条在途队列");
			appendLedger(fixture.paths, [
				{
					taskId,
					target: "m_fix",
					assigner: "boss",
					assignerLabel: "boss",
					text: `${taskId} 的正文`,
					state: "pending_review",
					reportedDone: true,
					reportPath: reportFile(fixture.paths, taskId),
					createdAt: 2,
					generation: 1,
				},
			]);
			rt.tasks.reloadAssignedTasks();
			observations.inserts.length = 0;
			const text = `打回：${taskId} 补断言`;
			const talk = rt.reworkTask("boss", taskId, text);
			await fence.entered;
			// 别台直接验收结单：`done` 不 abort 回合，取消信号在这条路上靠不住，只能靠投前重读。
			const finished = await other.finishTask("boss", taskId, { outcome: "done" });
			assert(finished.ok, `前置：别台的结单必须成功：${JSON.stringify(finished)}`);
			assert(!readTaskLedger(fixture.paths).has(taskId), "前置：结单必须先把账本行删掉");
			fence.release();
			const result = await talk;
			assert(!result.ok, `结单之后这条 talk 不得报成功：${JSON.stringify(result)}`);
			assert(result.message.includes(taskId), `失败文案必须带 taskId：${result.message}`);
			assert(result.message.includes("未发出"), `失败文案必须写清未发出：${result.message}`);
			const talkInserts = observations.inserts.filter((item) => item.text?.includes("补断言"));
			assert(talkInserts.length === 0, `账本行已删就一条都不许投：${JSON.stringify(talkInserts.map((i) => i.name))}`);
			assert(!rt.concurrentTasks.has(taskId), "投前复核失败后不得挂 concurrentTasks");
			assert(!rt.pending.has(taskId), "投前复核失败后不得把 pending 挂回来");
			assert(runs === 1, `返工不得另起回合：runs=${runs}`);
		} finally {
			headGate.resolve();
			fence.release();
			await other.stopAndWait();
			other.stop();
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

await check(
	"task-ledger-persist/E35-投前权威读失败：屏障期间账本被写坏 → fail closed，零投递、ok:false「账本读失败」「未发出」",
	async () => {
		const fixture = freshProject("ledger-predeliver-read-fail");
		buildTeam(fixture);
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-predeliver-read-fail",
			deliverToBoss: () => {},
		});
		stubPool(rt);
		const observations = observeDelivery(rt);
		const headGate = Promise.withResolvers();
		rt.pool.runTask = async () => {
			await headGate.promise;
			return { status: "done", text: "完成" };
		};
		const taskId = "t-20261204010000-predeliver-read-fail";
		const fence = fenceSyncMemberContext(rt);
		try {
			await rt.insert("m_fix", "先跑的单", { taskId: "t-20261204010000-head-e35" });
			assert(rt.taskQueues.has("m_fix"), "前置：主管手里必须有一条在途队列");
			appendLedger(fixture.paths, [
				{
					taskId,
					target: "m_fix",
					assigner: "boss",
					assignerLabel: "boss",
					text: `${taskId} 的正文`,
					state: "pending_review",
					reportedDone: true,
					reportPath: reportFile(fixture.paths, taskId),
					createdAt: 2,
					generation: 1,
				},
			]);
			rt.tasks.reloadAssignedTasks();
			observations.inserts.length = 0;
			const talk = rt.reworkTask("boss", taskId, `打回：${taskId} 补断言`);
			await fence.entered;
			// 屏障期间账本被写坏：激活时那份快照已经过期，投前这一次重读必须拿到「读不出来」并 fail closed。
			const good = readFileSync(fixture.paths.tasks);
			writeFileSync(fixture.paths.tasks, good.subarray(0, good.length - 40));
			const broken = ledgerBytes(fixture.paths);
			fence.release();
			const result = await talk;
			assert(!result.ok, `读不到权威行就不许报成功：${JSON.stringify(result)}`);
			assert(result.message.includes(taskId), `失败文案必须带 taskId：${result.message}`);
			assert(result.message.includes("账本读失败"), `失败文案必须说清读失败：${result.message}`);
			assert(result.message.includes("未发出"), `失败文案必须写清未发出：${result.message}`);
			assert(
				observations.inserts.filter((item) => item.text?.includes("补断言")).length === 0,
				`读失败时一条都不许投：${JSON.stringify(observations.inserts.map((i) => i.name))}`,
			);
			assert(!rt.concurrentTasks.has(taskId), "读失败后不得挂 concurrentTasks");
			assert(!rt.pending.has(taskId), "读失败后不得把 pending 挂回来");
			assert(sameBytes(broken, ledgerBytes(fixture.paths)), "读失败不得改动账本字节");
		} finally {
			headGate.resolve();
			fence.release();
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

// ---------------------------------------------------------------- E. 契约字段合并与账本正文边界

await check(
	"task-ledger-persist/E1-契约合并：真实 format→merge 往返保留未改字段（多行 context 的空行/缩进/[起始续行、含逗号路径、boundaries、verify）",
	async () => {
		const { formatTaskBrief, mergeTaskBrief, parseTaskBrief } = await load("workflow/brief.js");
		// 输入只走真实入口 `formatTaskBrief`，不手写契约行：手写文本会和拼装输出悄悄分叉。
		const brief = {
			files: ["src/a,b.ts", "src/login.ts:12"],
			context:
				"已确认回调里 second 分支会重入\n\n[复现] node scripts/unit/login.mjs\n  第二个缩进续行\n<保留> 尖括号开头",
			boundaries: ["不改 src/tui", "不动公开签名"],
			verify: "pnpm unit\n  --filter login",
		};
		const original = formatTaskBrief("修掉登录回调的死循环", brief);
		const parsed = parseTaskBrief(original);
		assert(parsed.goal === "修掉登录回调的死循环", `goal 必须原样剥出：${JSON.stringify(parsed.goal)}`);
		assert(
			parsed.brief.context === brief.context,
			`context 的续行必须原样保留（空行/缩进/[ 开头）：\n${JSON.stringify(parsed.brief.context)}`,
		);
		assert(parsed.brief.verify === brief.verify, `verify 的续行必须保留：${JSON.stringify(parsed.brief.verify)}`);
		assert(
			JSON.stringify(parsed.brief.files) === JSON.stringify(brief.files),
			`含逗号的路径不得被拆成两条：${JSON.stringify(parsed.brief.files)}`,
		);
		assert(
			JSON.stringify(parsed.brief.boundaries) === JSON.stringify(brief.boundaries),
			`boundaries 必须逐条还原：${JSON.stringify(parsed.brief.boundaries)}`,
		);

		// 真入口语义：只改 goal，其余字段一字不动。
		const merged = mergeTaskBrief(original, { goal: "修掉登录回调的死循环（含 SSO 分支）" });
		assert(merged.text.startsWith("修掉登录回调的死循环（含 SSO 分支）\n"), `goal 必须更新：\n${merged.text}`);
		const reparsed = parseTaskBrief(merged.text);
		assert(
			reparsed.brief.context === brief.context &&
				reparsed.brief.verify === brief.verify &&
				JSON.stringify(reparsed.brief.files) === JSON.stringify(brief.files) &&
				JSON.stringify(reparsed.brief.boundaries) === JSON.stringify(brief.boundaries),
			`只改 goal 时未修改的契约字段必须完整保留：\n${merged.text}`,
		);
		// 幂等：合并结果再解析再拼装必须回到同一份字节，否则下一次 update_task 会二次丢失。
		assert(
			formatTaskBrief(reparsed.goal, reparsed.brief) === merged.text,
			`合并后再解析必须稳定：\n${merged.text}\n---\n${formatTaskBrief(reparsed.goal, reparsed.brief)}`,
		);

		// 落盘契约按未知值验证：手改过的 tasks.json 里 `boundaries: {}` / `[1]` 都出现过，
		// 读取/更新边界抛错会把整条 update_task 打成 error，不能靠 `.map`/`.trim` 直接信任类型。
		const { toStoredBrief, makeStoredBrief } = await load("workflow/brief.js");
		assert(toStoredBrief({ boundaries: {} }) === undefined, `boundaries 非数组不得抛错：${JSON.stringify(toStoredBrief({ boundaries: {} }))}`);
		assert(
			JSON.stringify(toStoredBrief({ boundaries: [1], files: [1, "a.ts"], context: 42, verify: null })) ===
				JSON.stringify({ files: ["a.ts"] }),
			`非字符串条目必须被剔掉而不是抛错：${JSON.stringify(toStoredBrief({ boundaries: [1], files: [1, "a.ts"], context: 42, verify: null }))}`,
		);
		assert(toStoredBrief("oops") === undefined && toStoredBrief([1]) === undefined, "非对象入参不得抛错");

		// goal 原文进结构化契约：goal 自带换行与 `- verify:` 样式的行，正文解析只能截到第一行，
		// 局部改别的字段时必须靠 `brief.goal` 原样带回（含一条选填项都没有的工单）。
		const trickyGoal = "迁移导出流水线\n- verify: 手工核对导出样例\n并保留这段说明";
		const noOptional = makeStoredBrief(trickyGoal, undefined);
		assert(noOptional.goal === trickyGoal, `无选填项也要存 goal：${JSON.stringify(noOptional)}`);
		const trickyText = formatTaskBrief(trickyGoal, undefined);
		const trickyMerged = mergeTaskBrief(trickyText, { context: "补一条背景" }, noOptional);
		assert(trickyMerged.text.startsWith(`${trickyGoal}\n`), `只改 context 时 goal 必须完整保留：\n${trickyMerged.text}`);
		assert(trickyMerged.brief.goal === trickyGoal, `回写契约里的 goal 必须原样：${JSON.stringify(trickyMerged.brief.goal)}`);
		assert(trickyMerged.brief.context === "补一条背景", "新字段应写入契约");

		// 旧版 `[派活契约]` / `<steward-map>` 段：整段归契约、不当 goal，旧式中文字段名也不当新字段读。
		const oldStyle = "旧正文\n[派活契约]\n- 入口路径：src/x.ts\n\n<steward-map>\nsrc/x.ts\n\tts\n</steward-map>";
		const oldParsed = parseTaskBrief(oldStyle);
		assert(oldParsed.goal === "旧正文", `旧版契约段必须整段剥掉：${JSON.stringify(oldParsed.goal)}`);
		assert(Object.keys(oldParsed.brief).length === 0, `旧版字段名不得被误读成新字段：${JSON.stringify(oldParsed.brief)}`);
	},
);

await check(
	"task-ledger-persist/E2-真入口：boss 修订部长派出的 pending_review 单——账本翻 active 且不误伤他人的待验收单",
	async () => {
		const fixture = freshProject("ledger-rework-manager");
		buildTeam(fixture);
		const rt = new StewardRuntime({ cwd: fixture.dir, deliverToBoss: () => {} });
		stubPool(rt);
		try {
			await rt.createTask("boss", "根任务");
			const managerTask = await rt.createTask("w1", "老周派给 w1 的单", "m_fix");
			const managerTask2 = await rt.createTask("w1", "老周派给 w1 的第二单", "m_fix");
			await rt.settlePending(3000);
			for (const id of [managerTask.taskId, managerTask2.taskId]) {
				assert(readTaskLedger(fixture.paths).get(id)?.state === "pending_review", "前置：部长派出的单先进入 pending_review");
			}
			// boss 不点名工单的普通 talk 只是对话：不许顺手把部长派的单翻成 active。
			const chatted = await rt.sendTalk("boss", "w1", "顺带问一句进度");
			assert(chatted.ok, `普通 talk 必须正常送达：${JSON.stringify(chatted)}`);
			for (const id of [managerTask.taskId, managerTask2.taskId]) {
				assert(
					readTaskLedger(fixture.paths).get(id)?.state === "pending_review",
					`普通 talk 不得悄悄重激活他人工单：${JSON.stringify(readTaskLedger(fixture.paths).get(id))}`,
				);
			}
			// 旧实现只认「派活人本人是本条 talk 的发送者」：boss 显式点名修订部长单时目标单账本停在
			// pending_review，兜底分支反而把列表里另一条待验收单翻成 active（正文送到错误工单）。
			const updated = await rt.updateTask("boss", managerTask.taskId, { goal: "修订后目标" });
			assert(updated.ok, `boss 必须能修订部长派出的单：${JSON.stringify(updated)}`);
			const ledger = readTaskLedger(fixture.paths);
			assert(
				ledger.get(managerTask.taskId)?.state === "active",
				`被点名的单必须重激活为 active：${JSON.stringify(ledger.get(managerTask.taskId))}`,
			);
			assert(
				ledger.get(managerTask.taskId)?.text.startsWith("修订后目标"),
				`goal 必须写到目标单上：${ledger.get(managerTask.taskId)?.text}`,
			);
			assert(
				ledger.get(managerTask2.taskId)?.state === "pending_review",
				`无关的待验收单不得被重激活：${JSON.stringify(ledger.get(managerTask2.taskId))}`,
			);
			assert(
				ledger.get(managerTask2.taskId)?.text === "老周派给 w1 的第二单",
				`无关工单正文不得被改写：${ledger.get(managerTask2.taskId)?.text}`,
			);
			assert(updated.reactivated === true, `重激活成功时回执必须写明：${JSON.stringify(updated)}`);
		} finally {
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

await check(
	"task-ledger-persist/F1-账本正文边界：text 缺失/非字符串的记录在读取边界收口，currentTask/get_task 不抛错",
	async () => {
		const fixture = freshProject("ledger-bad-text");
		buildTeam(fixture);
		const base = {
			target: "boss",
			assigner: "boss",
			assignerLabel: "boss",
			state: "active",
			createdAt: 1,
			generation: 1,
		};
		const brokenId = "t-20261203120000-bad-text";
		const numericId = "t-20261203120000-numeric-text";
		// 直接落盘一份「外部写坏」的账本：一条没有 text，一条 text 是数字。
		writeFileSync(
			fixture.paths.tasks,
			JSON.stringify({
				version: 2,
				tasks: [
					{ taskId: brokenId, ...base, reportPath: reportFile(fixture.paths, brokenId) },
					{ taskId: numericId, ...base, text: 42, reportPath: reportFile(fixture.paths, numericId) },
				],
			}),
		);
		const rt = new StewardRuntime({ cwd: fixture.dir, deliverToBoss: () => {} });
		stubPool(rt);
		try {
			const ledger = readTaskLedger(fixture.paths);
			assert(
				ledger.get(brokenId)?.text === "",
				`缺失 text 必须在读取边界收口成空串：${JSON.stringify(ledger.get(brokenId)?.text)}`,
			);
			assert(
				ledger.get(numericId)?.text === "42",
				`非字符串 text 必须在读取边界转成字符串：${JSON.stringify(ledger.get(numericId)?.text)}`,
			);
			// 真入口：这两个都是 `extractTaskGoal` 的调用方，旧实现直接 TypeError。
			assert(typeof rt.currentTask === "string", `currentTask 不得抛错：${rt.currentTask}`);
			const text = rt.getTaskText();
			assert(typeof text === "string" && text.includes(brokenId), `get_task 不得抛错：${text.slice(0, 200)}`);
		} finally {
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

await check(
	"task-ledger-persist/I7-读盘暂失败后同 stat 的普通 reload 必须重试并恢复新账本",
	async () => {
		if (process.platform === "win32") skip("Windows 下 chmod 不产生可移植的读失败");
		if (process.getuid?.() === 0) skip("root 下撤读权限不产生 EACCES");
		const fixture = freshProject("ledger-reload-retry");
		const makeRecord = (taskId, text) => ({
			taskId,
			target: "boss",
			assigner: "boss",
			assignerLabel: "boss",
			text,
			state: "active",
			reportPath: reportFile(fixture.paths, taskId),
			createdAt: 1,
			generation: 1,
		});
		seedLedger(fixture.paths, [makeRecord("t-old", "旧账本")]);
		const store = new TaskStore(fixture.paths);
		store.reload();
		assert(store.records.has("t-old"), "前置：首次普通 reload 应读到旧账本");

		// 盘上换成新账本（新 inode/mtime/size），但先撤读权限：stat 仍成功、读取失败。
		seedLedger(fixture.paths, [makeRecord("t-new", "恢复后新账本")]);
		chmodSync(fixture.paths.tasks, 0o000);
		try {
			store.reload();
			assert(
				store.records.has("t-old") && !store.records.has("t-new"),
				`读盘失败必须保留已知内存态、不得清空：${JSON.stringify([...store.records.keys()])}`,
			);
		} finally {
			chmodSync(fixture.paths.tasks, 0o644);
		}
		// 权限恢复不改变 statKey；此时普通 reload 必须重试，而不是命中失败时留下的缓存键。
		store.reload();
		assert(
			store.records.has("t-new") && !store.records.has("t-old"),
			`同 stat 的普通 reload 必须重新读盘并看到新账本：${JSON.stringify([...store.records.keys()])}`,
		);
		store.reload();
		assert(store.records.has("t-new"), "紧接着的下一次普通 reload 不得丢内容");
	},
);

await check(
	"task-ledger-persist/E33-窗口返工给首跑 run 补 priorReportKey：带 reworkPrompt 的行报告一落地即已结算，重启不再误恢复",
	async () => {
		const fixture = freshGitProject("ledger-window-prior-key");
		buildTeam(fixture);
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-window-prior-key",
			deliverToBoss: () => {},
		});
		stubPool(rt);
		const roundEntered = Promise.withResolvers();
		rt.pool.runTask = async () => {
			roundEntered.resolve();
			throw new Error("E33 只验证窗口 merge，不跑完这一轮");
		};
		const journal = await load("workflow/task-journal.js");
		let taskId;
		try {
			const created = await rt.createTask("w1", "首轮任务：窗口里被追加指令");
			taskId = created.taskId;
			await roundEntered.promise;
			const runBefore = readTaskLedger(fixture.paths).get(taskId)?.run;
			assert(
				runBefore && runBefore.priorReportKey === undefined,
				`前置：首跑 run 不带 priorReportKey：${JSON.stringify(runBefore)}`,
			);
			// 执行期窗口：`prepareTaskWorkspace` 已置 started，`pending.dirReady` 还没置位（真实入口此时走 R5 merge）。
			const livePending = rt.pending.get(taskId);
			assert(livePending?.started !== undefined, "前置：回合必须已在跑");
			livePending.dirReady = false;
			const talk = await rt.reworkTask("boss", taskId, `窗口里的追加：${taskId} 补一句`);
			assert(talk.ok, `窗口内追加必须成功：${JSON.stringify(talk)}`);
			const afterTalk = readTaskLedger(fixture.paths).get(taskId);
			assert(
				afterTalk?.run?.reworkPrompt?.includes("补一句"),
				`窗口分支必须把正文落进 run.reworkPrompt（崩溃边界）：${JSON.stringify(afterTalk?.run)}`,
			);
			assert(
				typeof afterTalk?.run?.priorReportKey === "string" && afterTalk.run.priorReportKey.length > 0,
				`窗口分支只补正文时也必须补上返工前的报告基线（缺它报告落地后也判永不结算）：${JSON.stringify(afterTalk?.run)}`,
			);
			// 报告发布但 run 被保留（真实收尾里 `ownStarted`/session 对不上就不摘 run，见 `settleDeliveredReport`；
			// 跨前台登记或旧版遗留行都会走到这个口径）。
			const member = rt.team.members.w1;
			rt.delivery.deliverReport(member, {
				kind: "report",
				generation: member.generation ?? 1,
				escalate: false,
				reportKind: "done",
				taskId,
				text: "结论：按追加后的指令交付完成",
			});
			rt.tasks.settleDeliveredReport({
				taskId,
				pending: { ...livePending, started: undefined },
				reportPath: reportFile(fixture.paths, taskId),
				startedAt: livePending.acceptedAt,
				cleanupWarning: undefined,
			});
			const reportPath = reportFile(fixture.paths, taskId);
			assert(existsSync(reportPath), "前置：收尾必须把报告发布到盘上");
			const settledRow = readTaskLedger(fixture.paths).get(taskId);
			assert(settledRow?.reportedDone === true, `前置：账本必须已交卷：${JSON.stringify(settledRow)}`);
			assert(settledRow?.run?.reworkPrompt !== undefined, "前置：收尾必须保留这次返工的 run 快照");
			const settled = journal.isTaskReportSettled(fixture.paths, {
				taskId,
				reworkPrompt: settledRow?.run?.reworkPrompt,
				priorReportKey: settledRow?.run?.priorReportKey,
			});
			assert(
				settled === true,
				`报告落地后这一轮必须已结算（缺基线会永远判未结算 → 重启反复误恢复）：${JSON.stringify(settledRow?.run)}`,
			);
			assert(
				!journal.readTasks(fixture.paths).some((item) => item.taskId === taskId),
				"已结算的返工行不得再出现在待恢复快照里",
			);
		} finally {
			await rt.stopAndWait();
			rt.stop();
		}
		// 重启：已结算的行不得被 resumeTasks 再排一轮。
		const rt2 = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-window-prior-key",
			deliverToBoss: () => {},
		});
		stubPool(rt2);
		let reruns = 0;
		rt2.pool.runTask = async () => {
			reruns += 1;
			return { status: "done", text: "不应再跑" };
		};
		try {
			const resumed = rt2.tasks.resumeTasks();
			assert(
				resumed === 0 && reruns === 0,
				`已交卷待验收的返工轮不得被误恢复：resumed=${resumed}, reruns=${reruns}`,
			);
		} finally {
			await rt2.stopAndWait();
			rt2.stop();
		}
	},
);

await check(
	"task-ledger-persist/E34-旧版缺基线行按报告写入时间判定：前轮旧报告=未结算、本轮新报告=已结算，有基线两侧照旧",
	async () => {
		const fixture = freshProject("journal-legacy-settle");
		const journal = await load("workflow/task-journal.js");
		const taskId = "t-20261206132000-legacy-settle";
		const reportPath = reportFile(fixture.paths, taskId);
		mkdirSync(dirname(reportPath), { recursive: true });
		const base = { taskId, reworkPrompt: "[rework from boss]\n补一句" };
		try {
			// ① 无报告：无论有无基线都未结算。
			assert(
				journal.isTaskReportSettled(fixture.paths, { ...base, acceptedAt: Date.now(), started: { at: Date.now() } }) === false,
				"没有报告文件时必须判未结算",
			);
			// ② 前轮旧报告（mtime 早于本轮起跑）：缺基线也必须判未结算，供恢复重跑。
			const oldAt = Date.now() - 60_000;
			writeFileSync(reportPath, "前轮旧报告", "utf8");
			utimesSync(reportPath, oldAt / 1000, oldAt / 1000);
			assert(
				journal.isTaskReportSettled(fixture.paths, {
					...base,
					acceptedAt: oldAt + 1_000,
					started: { at: oldAt + 2_000 },
				}) === false,
				`缺基线且报告早于本轮起跑时必须判未结算：${JSON.stringify(journal.reportStatKey(reportPath))}`,
			);
			// ③ 本轮新报告（mtime 晚于本轮起跑）：缺基线也要判已结算，不误恢复。
			writeFileSync(reportPath, "本轮新报告", "utf8");
			const startedAt = Date.now() - 5_000;
			assert(
				journal.isTaskReportSettled(fixture.paths, { ...base, acceptedAt: startedAt - 1_000, started: { at: startedAt } }) === true,
				"缺基线但报告写于本轮起跑之后时必须判已结算",
			);
			// ④ 有基线：既有语义不动——基线等于当前 stat ⇒ 未结算；不等 ⇒ 已结算。
			const currentKey = journal.reportStatKey(reportPath);
			assert(
				journal.isTaskReportSettled(fixture.paths, {
					...base,
					priorReportKey: currentKey,
					acceptedAt: 1,
					started: { at: 1 },
				}) === false,
				"有基线且与当前报告一致时必须判未结算",
			);
			assert(
				journal.isTaskReportSettled(fixture.paths, {
					...base,
					priorReportKey: "0:0:0",
					acceptedAt: 1,
					started: { at: 1 },
				}) === true,
				"有基线且报告已更新时必须判已结算",
			);
			// ⑤ 非返工行保持「报告存在即已结算」。
			assert(
				journal.isTaskReportSettled(fixture.paths, { taskId, acceptedAt: 1, started: { at: 1 } }) === true,
				"非返工行报告存在即已结算",
			);
		} finally {
			rmSync(fixture.dir, { recursive: true, force: true });
		}
	},
);

await check(
	"task-ledger-persist/E35a-窗口返工写盘失败（非 root/Windows）：回调跑过也不泄漏 pending 基线、账本零写入",
	async () => {
		// chmod 造真写失败在 root / Windows 上不成立：沿用本域 I7 的条件跳过；成功路径断言留在 E35。
		if (process.platform === "win32") skip("Windows 下 chmod 不产生可移植的读失败");
		if (process.getuid?.() === 0) skip("root 下撤写权限不产生 EACCES");
		const fixture = freshGitProject("ledger-window-baseline-unpersisted");
		buildTeam(fixture);
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-window-baseline-unpersisted",
			deliverToBoss: () => {},
		});
		stubPool(rt);
		const roundEntered = Promise.withResolvers();
		rt.pool.runTask = async (_name, _text, _timeout, signal) => {
			roundEntered.resolve();
			await new Promise((resolve) => {
				if (signal?.aborted) return resolve();
				signal?.addEventListener("abort", () => resolve(), { once: true });
			});
			return { status: "failed", error: "cancelled" };
		};
		const stewardDir = dirname(fixture.paths.tasks);
		let taskId;
		try {
			const created = await rt.createTask("w1", "窗口返工基线：写盘失败");
			taskId = created.taskId;
			await roundEntered.promise;
			const pending = rt.pending.get(taskId);
			assert(pending?.started !== undefined, "前置：回合必须已在跑");
			pending.dirReady = false;
			// 账本写盘失败（steward 根只读）：回调执行过一次但没落盘，pending 上的基线不得先落内存
			// （否则重试/后续快照会把没落盘的基线带进下一轮，变成泄漏的"已结算"凭据）。
			chmodSync(stewardDir, 0o555);
			try {
				const talk = await rt.reworkTask("boss", taskId, "写盘失败时打回");
				assert(!talk.ok, `写盘失败返工必须显式失败：${JSON.stringify(talk)}`);
			} finally {
				chmodSync(stewardDir, 0o755);
			}
			assert(
				rt.pending.get(taskId)?.priorReportKey === undefined,
				`未落盘不得先污染活 pending 的基线：${JSON.stringify(rt.pending.get(taskId)?.priorReportKey)}`,
			);
			const failedRow = readTaskLedger(fixture.paths).get(taskId);
			assert(failedRow?.run?.priorReportKey === undefined, `账本不得有基线写入：${JSON.stringify(failedRow?.run)}`);
			assert(failedRow?.run?.reworkPrompt === undefined, `账本不得有正文写入：${JSON.stringify(failedRow?.run)}`);
		} finally {
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

await check(
	"task-ledger-persist/E35-窗口返工补基线只认落盘：已有基线一字不动，成功落盘后 pending 继承同一基线",
	async () => {
		const fixture = freshGitProject("ledger-window-baseline-persist");
		buildTeam(fixture);
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-window-baseline-persist",
			deliverToBoss: () => {},
		});
		stubPool(rt);
		const roundEntered = Promise.withResolvers();
		rt.pool.runTask = async (_name, _text, _timeout, signal) => {
			roundEntered.resolve();
			await new Promise((resolve) => {
				if (signal?.aborted) return resolve();
				signal?.addEventListener("abort", () => resolve(), { once: true });
			});
			return { status: "failed", error: "cancelled" };
		};
		let taskId;
		try {
			const created = await rt.createTask("w1", "窗口返工基线：已有基线不动、缺基线后续继承");
			taskId = created.taskId;
			await roundEntered.promise;
			const pending = rt.pending.get(taskId);
			assert(pending?.started !== undefined, "前置：回合必须已在跑");
			pending.dirReady = false;
			// ② 已有基线（run 与 pending 各带一个）：成功返工后一字不动。
			const ledger = readTaskLedger(fixture.paths);
			ledger.get(taskId).run.priorReportKey = "k-keep";
			writeTaskLedger(fixture.paths, ledger);
			rt.tasks.reloadAssignedTasks();
			pending.priorReportKey = "k-keep";
			const keep = await rt.reworkTask("boss", taskId, `已有基线：${taskId} 再补一句`);
			assert(keep.ok, `已有基线的窗口返工必须成功：${JSON.stringify(keep)}`);
			const keptRow = readTaskLedger(fixture.paths).get(taskId);
			assert(keptRow?.run?.priorReportKey === "k-keep", `已有基线必须一字不动：${JSON.stringify(keptRow?.run)}`);
			assert(pending.priorReportKey === "k-keep", `pending 已有基线必须一字不动：${pending.priorReportKey}`);

			// ③ 无基线的成功路径：落盘后 pending 继承账本上那一份（同一值，不许各写各的）。
			const ledger2 = readTaskLedger(fixture.paths);
			delete ledger2.get(taskId).run.priorReportKey;
			writeTaskLedger(fixture.paths, ledger2);
			rt.tasks.reloadAssignedTasks();
			delete pending.priorReportKey;
			const fresh = await rt.reworkTask("boss", taskId, `补基线：${taskId} 收尾`);
			assert(fresh.ok, `无基线的窗口返工必须成功：${JSON.stringify(fresh)}`);
			const freshRow = readTaskLedger(fixture.paths).get(taskId);
			assert(
				typeof freshRow?.run?.priorReportKey === "string" && freshRow.run.priorReportKey.length > 0,
				`成功落盘后 run 必须带基线：${JSON.stringify(freshRow?.run)}`,
			);
			assert(
				pending.priorReportKey === freshRow.run.priorReportKey,
				`pending 只有在账本确认落盘后才继承同一基线：${JSON.stringify({ pending: pending.priorReportKey, run: freshRow.run.priorReportKey })}`,
			);
		} finally {
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

await check(
	"task-ledger-persist/N1-非文件 report 不判结算：目录/符号链接占位保留恢复资格、可读普通文件才算结算证据",
	async () => {
		const fixture = freshProject("journal-nonfile-report");
		const journal = await load("workflow/task-journal.js");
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
			// ① 报告路径被占为目录：目录也有 ino/mtime/size，但绝不是本轮结算报告 —— 判结算就会误恢复后重跑。
			mkdirSync(reportPath);
			utimesSync(reportPath, Date.now() / 1000, Date.now() / 1000);
			assert(
				journal.reportStatKey(reportPath) === "missing",
				`目录占位不得给报告签名：${JSON.stringify(journal.reportStatKey(reportPath))}`,
			);
			assert(
				journal.isTaskReportSettled(fixture.paths, base) === false,
				`缺基线 + 目录占位必须判未结算：${JSON.stringify(journal.reportStatKey(reportPath))}`,
			);
			seedLedger(fixture.paths, [seededRec]);
			assert(
				journal.readTasks(fixture.paths).some((task) => task.taskId === taskId),
				"目录占位行必须保留在 readTasks 里等恢复重结算/重跑",
			);
			// ② 有基线(missing) + 目录占位：两侧都必须是 "missing"，不得比出一份「更新过的报告」。
			assert(
				journal.isTaskReportSettled(fixture.paths, { ...base, priorReportKey: "missing" }) === false,
				`有基线(missing) + 目录占位必须判未结算：${JSON.stringify(journal.reportStatKey(reportPath))}`,
			);
			// ③ 同一路径换成写于起跑之后的可读普通文件：这才算本轮结算证据，账本行被收掉。
			rmSync(reportPath, { recursive: true, force: true });
			writeFileSync(reportPath, "本轮报告", "utf8");
			const currentKey = journal.reportStatKey(reportPath);
			assert(currentKey !== "missing", "可读普通文件必须给 stat 签名");
			assert(
				journal.isTaskReportSettled(fixture.paths, base) === true,
				"可读普通文件写于本轮起跑之后必须判结算",
			);
			assert(
				!journal.readTasks(fixture.paths).some((task) => task.taskId === taskId),
				"已结算行必须从 readTasks 收掉",
			);
			// ④ 有基线两侧：与当前普通文件 stat 一致 ⇒ 未结算；换成新普通文件 ⇒ 已结算。
			assert(
				journal.isTaskReportSettled(fixture.paths, { ...base, priorReportKey: currentKey }) === false,
				"有基线(旧文件)且报告未更新时必须判未结算",
			);
			writeFileSync(reportPath, "返工后的新报告", "utf8");
			assert(
				journal.isTaskReportSettled(fixture.paths, { ...base, priorReportKey: currentKey }) === true,
				"有基线(旧文件) + 换新普通文件必须判结算",
			);
			// ⑤ 符号链接指向普通文件：链接本身不是报告文件（写报告用的是 writeFile+renameSync 的普通文件）。
			const realReport = join(fixture.dir, "real-report-target.md");
			writeFileSync(realReport, "链接目标的报告", "utf8");
			rmSync(reportPath, { force: true });
			symlinkSync(realReport, reportPath);
			assert(
				journal.reportStatKey(reportPath) === "missing",
				`符号链接不得给报告签名：${JSON.stringify(journal.reportStatKey(reportPath))}`,
			);
			assert(
				journal.isTaskReportSettled(fixture.paths, base) === false,
				"符号链接占位必须判未结算（保留恢复资格）",
			);
			assert(
				journal.isTaskReportSettled(fixture.paths, { ...base, priorReportKey: "missing" }) === false,
				"有基线(missing) + 符号链接占位必须判未结算",
			);
			// ⑥ 非返工行同样只认普通文件：目录/链接占位不是报告，不得因此收掉恢复资格。
			rmSync(reportPath, { force: true });
			mkdirSync(reportPath);
			assert(
				journal.isTaskReportSettled(fixture.paths, { taskId, acceptedAt: base.acceptedAt }) === false,
				"非返工行遇到目录占位也必须判未结算",
			);
		} finally {
			rmSync(fixture.dir, { recursive: true, force: true });
		}
	},
);

await check(
	"task-ledger-persist/N2-结算判定只用一次 lstat 快照：存在性证据与 key/mtime 同源，不再二次 stat",
	async () => {
		const fixture = freshProject("journal-single-snapshot");
		const journal = await load("workflow/task-journal.js");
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
			// ① 目录占位没有快照：判定入口拿不到「普通文件」证据时直接未结算，不会再去算 key。
			mkdirSync(reportPath);
			assert(journal.reportSnapshot(reportPath) === undefined, "目录占位不得产出报告快照");
			assert(journal.reportStatKey(reportPath) === "missing", "目录占位不得给报告签名");
			// ② 普通文件：同一份快照既作证据又给出 key/mtime，key 与 reportStatKey 完全同源。
			rmSync(reportPath, { recursive: true, force: true });
			writeFileSync(reportPath, "本轮报告", "utf8");
			const snap = journal.reportSnapshot(reportPath);
			assert(
				snap !== undefined && typeof snap.key === "string" && typeof snap.mtimeMs === "number",
				`普通文件必须产出快照：${JSON.stringify(snap)}`,
			);
			assert(snap.key === journal.reportStatKey(reportPath), "key 必须与快照同源，不能第二次 stat 得出");
			assert(snap.mtimeMs > startedAt, "快照 mtime 必须是这份文件自己的");
			// ③ 判定与快照自洽：拿快照 key 当基线 ⇒ 未结算；换旧基线 ⇒ 已结算。
			assert(
				journal.isTaskReportSettled(fixture.paths, { ...base, priorReportKey: snap.key }) === false,
				"快照 key 作基线时必须判未结算",
			);
			assert(
				journal.isTaskReportSettled(fixture.paths, { ...base, priorReportKey: "0:0:0" }) === true,
				"旧基线 + 快照证明有新报告时必须判结算",
			);
		} finally {
			rmSync(fixture.dir, { recursive: true, force: true });
		}
	},
);

await check(
	"task-ledger-persist/H2-交卷先发布报告再清 run：账本写失败时保留 run，重启按新报告自愈",
	async () => {
		const fixture = freshProject("ledger-report-reconcile");
		buildTeam(fixture);
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-report-reconcile",
			deliverToBoss: () => {},
			onWarning: () => {},
		});
		rt.pool.say = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.setContext = async () => {};
		let abort;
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
			const pending = rt.pending.get(task.taskId);
			assert(pending?.started, `前置：任务必须有在途 run：${JSON.stringify(pending?.started)}`);
			rt.tasks.mutateAssignedTasks((tasks, markDirty) => {
				const rec = tasks.get(task.taskId);
				assert(rec, "前置：账本里必须有任务");
				rec.reportedDone = true;
				rec.lastReportText = "DELIVERY";
				markDirty();
				return true;
			});
			const reportPath = reportFile(fixture.paths, task.taskId);
			rmSync(reportPath, { force: true });
			const restore = breakLedgerWrite(fixture.paths);
			try {
				// 模拟崩溃窗口：报告先 rename 成功，随后账本写盘失败（run 未清）。
				rt.tasks.settleDeliveredReport({
					taskId: task.taskId,
					pending,
					reportPath,
					startedAt: pending.started.at,
					cleanupWarning: undefined,
				});
			} finally {
				restore();
			}
			assert(existsSync(reportPath), "报告必须先于清 run 发布");
			const still = readTaskLedger(fixture.paths).get(task.taskId);
			assert(still?.run, "账本写失败时必须保留 run，不能提前清空");

			// 重启：报告 mtime 新于本轮起跑，必须补齐 pending_review 并清掉残留 run。
			const resumed = rt.resumeTasks();
			assert(resumed === 0, `已发布报告不应被误重投：${resumed}`);
			const healed = readTaskLedger(fixture.paths).get(task.taskId);
			assert(healed?.state === "pending_review", `重启后必须自愈为 pending_review：${healed?.state}`);
			assert(!healed.run, `重启后必须清掉残留 run：${JSON.stringify(healed.run)}`);
		} finally {
			abort?.();
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

await check(
	"task-ledger-persist/H-new-报告落盘失败（报告路径被目录占位）不残留 *.tmp，成功路径仍写正式报告",
	async () => {
		const fixture = freshProject("ledger-report-tmp");
		buildTeam(fixture);
		let release;
		const gate = new Promise((resolve) => {
			release = resolve;
		});
		let gated = true;
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-report-tmp",
			deliverToBoss: () => {},
			onWarning: () => {},
		});
		rt.pool.say = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.runTask = async () => {
			if (gated) await gate;
			return { status: "done", text: "结论：交付完成" };
		};
		const reportsDir = dirname(reportFile(fixture.paths, "probe"));
		const leftovers = () =>
			readdirSync(reportsDir).filter((name) => name.endsWith(".tmp"));
		try {
			// 场景 A：成员交卷发布（settleTaskOutcome）时报告路径被目录占位 → rename 失败
			const a = await rt.createTask("w1", "交卷发布失败场景");
			const reportA = reportFile(fixture.paths, a.taskId);
			rmSync(reportA, { force: true });
			mkdirSync(reportA, { recursive: true });
			gated = false;
			release();
			await rt.settlePending(3000);
			assert(existsSync(reportA) && statIsDir(reportA), "前置：报告路径仍应是占位目录");
			assert(
				leftovers().length === 0,
				`交卷发布失败后不得残留 *.tmp：${leftovers().join(", ")}`,
			);
			// 场景 B：结单验收报告（finishTask 内 afterWrite）同样清理 tmp
			const b = await rt.createTask("w2", "结单报告失败场景");
			await rt.settlePending(3000);
			const reportB = reportFile(fixture.paths, b.taskId);
			rmSync(reportB, { force: true });
			mkdirSync(reportB, { recursive: true });
			await rt.finishTask("boss", b.taskId, { outcome: "done", summary: "验收通过" });
			assert(statIsDir(reportB), "前置：结单报告路径仍应是占位目录");
			assert(
				leftovers().length === 0,
				`结单报告落盘失败后不得残留 *.tmp：${leftovers().join(", ")}`,
			);
			// 场景 C：成功路径行为不变 —— 正式报告正常写出且无 tmp 残骸
			const c = await rt.createTask("w2", "成功路径对照");
			await rt.settlePending(3000);
			const reportC = reportFile(fixture.paths, c.taskId);
			const fin = await rt.finishTask("boss", c.taskId, { outcome: "done", summary: "成功路径验收" });
			assert(fin.ok, `成功路径结单必须成功：${JSON.stringify(fin)}`);
			assert(
				readFileSync(reportC, "utf8").includes("成功路径验收"),
				"成功路径必须写出正式报告且含验收结论",
			);
			assert(leftovers().length === 0, "成功路径同样不得残留 *.tmp");
		} finally {
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

/** 路径是否为目录（副作用零：仅 stat）。 */
function statIsDir(path) {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}

// ---------------------------------------------------------------- D11–D12. 隔离返工排队（成员正在别的 worktree）

/** 铺一个「A 已交卷待验收、成员正被 B 占在 B 的 worktree」的现场；返回 B 的闸门。 */
async function parkCompletedAAndBusyB(fixture, rt, aId, bId) {
	const bGate = Promise.withResolvers();
	const bEntered = Promise.withResolvers();
	const aEntered = Promise.withResolvers();
	const runs = [];
	let runIndex = 0;
	rt.pool.runTask = async (name, prompt) => {
		runIndex += 1;
		const taskId = runIndex === 1 ? aId : runIndex === 2 ? bId : aId;
		runs.push({
			index: runIndex,
			name,
			prompt,
			dir: rt.pool.memberDir(name),
			state: readTaskLedger(fixture.paths).get(taskId)?.state,
		});
		if (runIndex === 1) return { status: "done", text: "A 首轮完成" };
		if (runIndex === 2) {
			bEntered.resolve();
			await bGate.promise;
			return { status: "done", text: "B 完成" };
		}
		aEntered.resolve();
		return { status: "done", text: "A 返工完成" };
	};
	const createdA = await rt.insert("w1", "任务 A：首轮正文", { taskId: aId, isolate: true });
	assert(createdA.taskId === aId, `前置：A 建单成功：${JSON.stringify(createdA)}`);
	await rt.settlePending(5000);
	const wtA = rt.worktreeOf(aId);
	assert(
		wtA && readTaskLedger(fixture.paths).get(aId)?.state === "pending_review",
		"前置：A 必须已交卷待验收并保留原 worktree",
	);
	const createdB = await rt.insert("w1", "任务 B：占用同一成员", { taskId: bId, isolate: true });
	assert(createdB.taskId === bId, `前置：B 建单成功：${JSON.stringify(createdB)}`);
	await bEntered.promise;
	const wtB = rt.worktreeOf(bId);
	assert(
		wtB && rt.pool.memberDir("w1") === wtB.path,
		`前置：成员必须已在 B 的 worktree 里执行（memberDir=${rt.pool.memberDir("w1")}）`,
	);
	return { bGate, aEntered, runs, wtA };
}

await check(
	"task-ledger-persist/D11-update_task 打回排队：成员在 B 的 worktree 时 A 只落 queued、回执不谎报 active，B 收尾后 A 才在 A 的 worktree 运行并交卷",
	async () => {
		const fixture = freshGitProject("ledger-requeue-update");
		buildTeam(fixture);
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-requeue-update",
			deliverToBoss: () => {},
		});
		stubPool(rt);
		const aId = "t-20261207140000-requeue-update-a";
		const bId = "t-20261207140001-requeue-update-b";
		let bGate;
		let wtA;
		const dirChecks = [];
		const realSetMemberDir = rt.pool.setMemberDir.bind(rt.pool);
		// 卡在真正切目录这一格：旧码会把账本先写 active，修复后必须仍是 queued。
		rt.pool.setMemberDir = async (...args) => {
			if (wtA && args[1] === wtA.path) {
				const row = readTaskLedger(fixture.paths).get(aId);
				dirChecks.push({ state: row?.state, dirReady: rt.pending.get(aId)?.dirReady === true });
			}
			await realSetMemberDir(...args);
		};
		try {
			const parked = await parkCompletedAAndBusyB(fixture, rt, aId, bId);
			bGate = parked.bGate;
			wtA = parked.wtA;
			// 真入口 1：待验收单的契约修订会走 rework，成员正忙时只能排队。
			const updated = await rt.updateTask("boss", aId, { goal: "任务 A：修订后的目标" });
			assert(updated.ok, `update_task 必须成功：${JSON.stringify(updated)}`);
			assert(
				updated.state === "queued",
				`回执必须按账本真实状态写 queued：${JSON.stringify(updated)}`,
			);
			assert(
				updated.message.includes("queued") && !updated.message.includes("active"),
				`update_task 不得在成员还在 B 的 worktree 时谎报 active：${updated.message}`,
			);
			const rowA = readTaskLedger(fixture.paths).get(aId);
			assert(
				rowA?.state === "queued" && rowA?.reportedDone === false,
				`账本必须落 queued 并清 reportedDone：${JSON.stringify(rowA)}`,
			);
			assert(
				rowA?.run?.reworkWorktree?.path === parked.wtA.path,
				`排队行必须仍挂原 A 的 worktree：${JSON.stringify(rowA?.run?.reworkWorktree)}`,
			);
			assert(
				rowA?.run?.reworkPrompt?.includes("契约已更新") === true,
				`返工正文必须随排队行落盘（重启恢复的凭据）：${JSON.stringify(rowA?.run?.reworkPrompt)}`,
			);
			assert(
				rt.pending.get(aId)?.started === undefined,
				"排队中的 A 不得提前标记 started",
			);
			assert(parked.runs.length === 2, `A 排队期间不得起第三个回合：${JSON.stringify(parked.runs.map((r) => r.index))}`);
			const snapshot = rt.memberContextOf("w1", true);
			assert(
				snapshot?.state.includes("queued=1") &&
					snapshot.state.includes("[TASKS active=1 queued=1]") &&
					snapshot.state.includes(`${aId} [queued]`),
				`成员快照必须明确把 A 标成 queued（B 仍 active）：\n${snapshot?.state}`,
			);
			assert(
				snapshot.state.includes("修订后的目标"),
				"成员快照必须带最新契约正文",
			);
			// 排队期间再改一次契约：回执仍必须说 queued。
			const refined = await rt.updateTask("boss", aId, { context: "补一条排队期的上下文" });
			assert(refined.ok && refined.state === "queued", `排队期二次修订仍须如实标 queued：${JSON.stringify(refined)}`);
			assert(!refined.message.includes("active"), `排队期二次修订不得谎报 active：${refined.message}`);
			assert(
				readTaskLedger(fixture.paths).get(aId)?.state === "queued",
				"二次修订不得把排队中的 A 提前写成 active",
			);
			assert(
				readTaskLedger(fixture.paths).get(aId)?.text.includes("补一条排队期的上下文") === true,
				"排队期的契约修订必须落到账本正文（重启恢复不丢）：" + JSON.stringify(readTaskLedger(fixture.paths).get(aId)?.text),
			);
			// B 收尾后 A 才轮到：目录必须是 A 的 worktree，运行起点账本已 active。
			bGate.resolve();
			await parked.aEntered.promise;
			assert(dirChecks.length >= 1, `A 起跑必须真的走到 setMemberDir：${JSON.stringify(dirChecks)}`);
			assert(
				dirChecks.every((item) => item.state === "queued" && item.dirReady === false),
				`切目录完成前账本必须仍是 queued、dirReady 为 false：${JSON.stringify(dirChecks)}`,
			);
			const aRun = parked.runs[2];
			assert(
				aRun && aRun.index === 3 && aRun.dir === parked.wtA.path,
				`A 必须在轮到自己后切回原 worktree 运行：${JSON.stringify(aRun)}`,
			);
			assert(aRun.state === "active", `轮到 A 运行时账本才可为 active：${JSON.stringify(aRun.state)}`);
			// 起跑提示只指向最新契约（[TASKS] / get_task），不再重贴排队时保存的旧返工正文。
			assert(
				aRun.prompt.includes("[TASKS]") && aRun.prompt.includes(aId) && aRun.prompt.includes("get_task"),
				`排队返工起跑提示必须指向最新契约与 get_task：${aRun.prompt}`,
			);
			assert(
				!aRun.prompt.includes("契约已更新"),
				`排队返工起跑提示不得再粘贴旧 reworkPrompt 全文：${aRun.prompt}`,
			);
			assert(
				parked.runs.length === 3,
				`同一任务正文不得误投成额外回合：${JSON.stringify(parked.runs.map((r) => r.index))}`,
			);
			await rt.settlePending(5000);
			const finalA = readTaskLedger(fixture.paths).get(aId);
			assert(
				finalA?.state === "pending_review" && finalA?.lastReportText?.includes("A 返工完成") === true,
				`A 在正确目录跑完必须正常交卷：${JSON.stringify(finalA)}`,
			);
		} finally {
			bGate?.resolve();
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

await check(
	"task-ledger-persist/D12-rework_task 排队 + 重启恢复：有 sessionId 的 queued 行在重启后回到原 A 的 worktree 执行，且不误恢复已交卷的 B",
	async () => {
		const fixture = freshGitProject("ledger-requeue-restart");
		buildTeam(fixture);
		const sessionId = "sess-requeue-restart";
		const rt = new StewardRuntime({ cwd: fixture.dir, sessionId, deliverToBoss: () => {} });
		stubPool(rt);
		const aId = "t-20261207140000-requeue-restart-a";
		const bId = "t-20261207140001-requeue-restart-b";
		let bGate;
		let wtA;
		try {
			const parked = await parkCompletedAAndBusyB(fixture, rt, aId, bId);
			bGate = parked.bGate;
			wtA = parked.wtA;
			const talk = await rt.reworkTask("boss", aId, "打回：补 A 的重启回归");
			assert(talk.ok, `rework_task 必须成功：${JSON.stringify(talk)}`);
			assert(talk.state === "queued", `rework_task 回执必须是 queued：${JSON.stringify(talk)}`);
			assert(
				talk.message.includes("排队") && !talk.message.includes("active"),
				`rework_task 不得谎报 active：${talk.message}`,
			);
			const rowA = readTaskLedger(fixture.paths).get(aId);
			assert(
				rowA?.state === "queued" && rowA?.run?.reworkPrompt?.includes("重启回归") === true,
				`排队行必须落 queued 与返工正文：${JSON.stringify(rowA)}`,
			);
			assert(parked.runs.length === 2, "排队期间不得起 A 的回合");
			// 模拟崩溃：A 还在队尾时中断，B 正常收尾后停机；账本保留 queued 行作为恢复凭据。
			rt.pending.get(aId)?.cancellation.abort();
			bGate.resolve();
			await rt.settlePending(5000);
		} finally {
			bGate?.resolve();
			await rt.stopAndWait();
			rt.stop();
		}
		const rt2 = new StewardRuntime({ cwd: fixture.dir, sessionId, deliverToBoss: () => {} });
		stubPool(rt2);
		const resumedRuns = [];
		const dirChecks = [];
		const realSetMemberDir = rt2.pool.setMemberDir.bind(rt2.pool);
		// 恢复入口也必须在真正切目录前保持 queued；旧码会在 queueTask 里提前写 active。
		rt2.pool.setMemberDir = async (...args) => {
			if (args[1] === wtA.path) {
				const row = readTaskLedger(fixture.paths).get(aId);
				dirChecks.push({ state: row?.state, dirReady: rt2.pending.get(aId)?.dirReady === true });
			}
			await realSetMemberDir(...args);
		};
		rt2.pool.runTask = async (name, prompt) => {
			resumedRuns.push({
				name,
				prompt,
				dir: rt2.pool.memberDir(name),
				state: readTaskLedger(fixture.paths).get(aId)?.state,
			});
			return { status: "done", text: "重启后完成" };
		};
		try {
			const resumed = rt2.tasks.resumeTasks();
			assert(resumed === 1, `有 sessionId 的 queued 行必须恢复且不拖上已交卷的 B：resumed=${resumed}`);
			await rt2.settlePending(5000);
			assert(resumedRuns.length === 1, `恢复后只应跑 A 一轮：${resumedRuns.length}`);
			assert(dirChecks.length >= 1, `恢复的 A 必须真的走到 setMemberDir：${JSON.stringify(dirChecks)}`);
			assert(
				dirChecks.every((item) => item.state === "queued" && item.dirReady === false),
				`恢复切目录完成前账本必须仍是 queued、dirReady 为 false：${JSON.stringify(dirChecks)}`,
			);
			const run = resumedRuns[0];
			assert(run.dir === wtA.path, `恢复的 A 必须回到原 worktree：${run.dir} vs ${wtA.path}`);
			assert(run.state === "active", `恢复运行起点账本才可为 active：${run.state}`);
			assert(
				run.prompt.includes("[TASKS]") && run.prompt.includes("get_task"),
				`重启恢复的返工起跑提示必须指向最新契约：${run.prompt}`,
			);
			assert(!run.prompt.includes("重启回归"), `重启恢复的起跑提示不得重贴旧 reworkPrompt 全文：${run.prompt}`);
			const rowA = readTaskLedger(fixture.paths).get(aId);
			assert(
				rowA?.state === "pending_review" && rowA?.lastReportText?.includes("重启后完成") === true,
				`恢复后跑完必须正常交卷：${JSON.stringify(rowA)}`,
			);
		} finally {
			await rt2.stopAndWait();
			rt2.stop();
		}
	},
);

await check(
	"task-ledger-persist/D13-隔离返工启动切目录失败：切目录前账本仍 queued，失败不写 active 也不投递",
	async () => {
		const fixture = freshGitProject("ledger-requeue-start-fail");
		buildTeam(fixture);
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-requeue-start-fail",
			deliverToBoss: () => {},
		});
		stubPool(rt);
		const aId = "t-20261207140000-requeue-start-fail-a";
		const bId = "t-20261207140001-requeue-start-fail-b";
		let bGate;
		let failedAt;
		try {
			const parked = await parkCompletedAAndBusyB(fixture, rt, aId, bId);
			bGate = parked.bGate;
			const talk = await rt.reworkTask("boss", aId, "打回：启动失败闸门");
			assert(talk.ok && talk.state === "queued", `前置：A 必须先排队：${JSON.stringify(talk)}`);
			const realSetMemberDir = rt.pool.setMemberDir.bind(rt.pool);
			rt.pool.setMemberDir = async (...args) => {
				if (args[1] === parked.wtA.path) {
					const row = readTaskLedger(fixture.paths).get(aId);
					failedAt = { state: row?.state, dirReady: rt.pending.get(aId)?.dirReady === true };
					throw new Error("D13 故意切目录失败");
				}
				await realSetMemberDir(...args);
			};
			bGate.resolve();
			await rt.settlePending(5000);
			assert(failedAt !== undefined, "A 起跑必须真的走到 setMemberDir");
			assert(
				failedAt.state === "queued" && failedAt.dirReady === false,
				`切目录失败时账本不得已写 active：${JSON.stringify(failedAt)}`,
			);
			assert(parked.runs.length === 2, `切目录失败不得调用 runTask：${JSON.stringify(parked.runs.map((r) => r.index))}`);
		} finally {
			bGate?.resolve();
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

await check(
	"task-ledger-persist/D14-自己的队尾：连发第二次返工只并入本轮排队正文，账本保持 queued 直到切目录，不丢第二段",
	async () => {
		const fixture = freshGitProject("ledger-own-tail");
		buildTeam(fixture);
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-own-tail",
			deliverToBoss: () => {},
		});
		stubPool(rt);
		const aId = "t-20261207140000-own-tail-a";
		const runs = [];
		const runDone = Promise.withResolvers();
		let releaseGate;
		rt.pool.runTask = async (name, prompt) => {
			runs.push({
				name,
				prompt,
				dir: rt.pool.memberDir(name),
				state: readTaskLedger(fixture.paths).get(aId)?.state,
			});
			runDone.resolve();
			return { status: "done", text: "D14 完成" };
		};
		try {
			const created = await rt.insert("w1", "任务 A：首轮正文", { taskId: aId, isolate: true });
			assert(created.taskId === aId, `前置：A 建单成功：${JSON.stringify(created)}`);
			await rt.settlePending(5000);
			runs.length = 0;
			const wtA = rt.worktreeOf(aId);
			assert(
				wtA && readTaskLedger(fixture.paths).get(aId)?.state === "pending_review",
				"前置：A 必须已交卷待验收并保留原 worktree",
			);
			// 卡在真正 executeTaskBody 之前：此时 queueTask 已把 A 挂成该成员自己的队尾，但 started 还是 undefined。
			const entered = Promise.withResolvers();
			const release = Promise.withResolvers();
			releaseGate = release;
			const realExecute = rt.tasks.executeTaskBody.bind(rt.tasks);
			rt.tasks.executeTaskBody = async (...args) => {
				entered.resolve();
				await release.promise;
				return realExecute(...args);
			};
			const first = await rt.reworkTask("boss", aId, "打回：第一段");
			assert(first.ok && first.state === "active", `前置：首次返工应 active：${JSON.stringify(first)}`);
			await entered.promise;
			assert(rt.pending.get(aId)?.started === undefined, "前置：第一段返工必须还没真正起跑");
			assert(
				rt.taskQueues.get("w1") === rt.taskPromises.get(aId),
				"前置：该成员的队尾必须就是这张 A 自己的任务（自己的队尾）",
			);
			const second = await rt.reworkTask("boss", aId, "打回：第二段");
			assert(second.ok, `第二次返工必须成功：${JSON.stringify(second)}`);
			assert(
				second.state === "queued" && readTaskLedger(fixture.paths).get(aId)?.state === "queued",
				`自己的队尾未起跑时必须保持 queued，不能提前 active：${JSON.stringify(second)}`,
			);
			assert(
				readTaskLedger(fixture.paths).get(aId)?.run?.reworkPrompt?.includes("第二段") === true,
				`第二段必须并入同一 pending 的落盘正文：${JSON.stringify(readTaskLedger(fixture.paths).get(aId)?.run?.reworkPrompt)}`,
			);
			assert(runs.length === 0, `排队期不得起任何回合：${runs.length}`);
			release.resolve();
			await runDone.promise;
			await rt.settlePending(5000);
			assert(runs.length === 1, `自己的队尾只能触发一轮而不是额外一轮：${runs.length}`);
			assert(runs[0].dir === wtA.path, `必须切回 A 的原 worktree：${runs[0].dir} vs ${wtA.path}`);
			assert(runs[0].state === "active", `真正 runTask 前账本才可为 active：${runs[0].state}`);
			assert(
				runs[0].prompt.includes("第一段") &&
					!runs[0].prompt.includes("第二段") &&
					reworkPromptReaches(runs[0].prompt, readTaskLedger(fixture.paths).get(aId), "第二段"),
				`早期段随提示词、最新段由账本承载且指向 get_task：${runs[0].prompt}`,
			);
			assert(
				readTaskLedger(fixture.paths).get(aId)?.state === "pending_review",
				"D14 跑完必须正常交卷",
			);
		} finally {
			releaseGate?.resolve();
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

await check("task-ledger-persist/update-task-cross-process：锁外合并不得覆盖另一进程已写入的契约字段", async () => {
	// 真子进程 + 真 SQLite 锁：子进程先拿到 state.sqlite 独占锁并阻塞，父进程在锁外读快照、合并、
	// 再抢锁；若合并结果来自陈旧快照且锁内盲写，子进程已写的 context/files 会被回写抹掉。
	const probe = `import { writeFileSync } from "node:fs";\nimport { join } from "node:path";\nimport { pathToFileURL } from "node:url";\nconst [buildDir, root, taskId, mode, readyFile, doneFile] = process.argv.slice(2);\nconst mod = (p) => import(pathToFileURL(join(buildDir, p)).href);\nconst { stewardPaths } = await mod("project/paths.js");\nconst { acquireProjectLock } = await mod("project/lock.js");\nconst { readTaskLedger, writeTaskLedger } = await mod("workflow/task-store.js");\nconst { mergeTaskBrief } = await mod("workflow/brief.js");\nconst paths = stewardPaths(root);\nconst release = acquireProjectLock(join(paths.locks, "state.sqlite"), "exclusive");\ntry {\n\twriteFileSync(readyFile, "ready");\n\tconst until = Date.now() + 150;\n\twhile (Date.now() < until) {}\n\tconst ledger = readTaskLedger(paths);\n\tconst rec = ledger.get(taskId);\n\tif (!rec) { writeFileSync(doneFile, "missing"); process.exitCode = 1; } else {\n\t\tconst patch = mode === "goal" ? { context: "子进程补充的上下文" } : { files: ["src/child-file.ts"] };\n\t\tconst merged = mergeTaskBrief(rec.text, patch, rec.brief);\n\t\trec.text = merged.text;\n\t\trec.brief = merged.brief;\n\t\tif (mode !== "goal" && rec.run) rec.run.files = merged.files;\n\t\twriteTaskLedger(paths, ledger);\n\t\twriteFileSync(doneFile, "done");\n\t}\n} finally { release(); }\n`;

	const untilFile = async (path, timeoutMs = 3000) => {
		const start = Date.now();
		while (Date.now() - start < timeoutMs) {
			if (existsSync(path)) return true;
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		return false;
	};

	const failures = [];
	for (const mode of ["goal", "title"]) {
		const fixture = freshProject(`update-cross-${mode}`);
		buildTeam(fixture);
		const probePath = join(fixture.dir, "child-writer.mjs");
		writeFileSync(probePath, probe, "utf8");
		const rt = new StewardRuntime({ cwd: fixture.dir, sessionId: `sess-update-cross-${mode}`, deliverToBoss: () => {} });
		rt.pool.insert = async () => "";
		const task = await rt.createTask("w1", `初始目标 ${mode}\n- context: 父进程待更新`, "m_fix");
		assert(typeof task.taskId === "string", `应建立成员工单：${JSON.stringify(task)}`);
		const readyFile = join(fixture.dir, `ready-${mode}`);
		const doneFile = join(fixture.dir, `done-${mode}`);
		const child = spawn(process.execPath, [probePath, buildDir, fixture.dir, task.taskId, mode, readyFile, doneFile], {
			stdio: "ignore",
		});
		let failure;
		try {
			assert(await untilFile(readyFile), `子进程未拿到真 SQLite 锁（ready 文件缺失）：${mode}`);
			const res = await rt.updateTask("boss", task.taskId, mode === "goal" ? { goal: "父进程的新目标" } : { title: "父进程的新标题" });
			assert(res.ok, `父进程 update_task 应成功：${JSON.stringify(res)}`);
			assert(await untilFile(doneFile), `子进程写入未完成（done 文件缺失）：${mode}`);
			const row = readTaskLedger(fixture.paths).get(task.taskId);
			assert(row !== undefined, `账本行应存在：${mode}`);
			if (mode === "goal") {
				assert(
					row.text.includes("父进程的新目标") && row.text.includes("子进程补充的上下文"),
					`goal-only 更新必须保留子进程先写入的 context：${row.text}`,
				);
			} else {
				assert(row.title === "父进程的新标题", `title 应已更新：${row.title}`);
				assert(row.brief?.files?.includes("src/child-file.ts"), `title-only 更新必须保留子进程先写入的 files：${JSON.stringify(row.brief)}`);
				assert(row.run?.files?.includes("src/child-file.ts"), `patch.files 未传时不得改写 run.files：${JSON.stringify(row.run?.files)}`);
			}
		} catch (error) {
			failure = error;
		} finally {
			// 子进程可能早就退出了：先看 exitCode/signalCode，否则事后挂的 exit 监听永远等不到（用例超时）。
			if (child.exitCode === null && child.signalCode === null) {
				await new Promise((resolve) => {
					child.once("exit", resolve);
					child.kill("SIGKILL");
				});
			}
			await rt.stopAndWait();
			rt.stop();
		}
		if (failure) failures.push(`${mode}: ${failure.message}`);
	}
	// 两种模式都跑完再汇总失败，旧码回归能一次看到 goal-only 与 title-only 是否都丢失了对方写入。
	assert(failures.length === 0, failures.join("\n"));
});
// ---------------------------------------------------------------- F. 管理侧回执：写盘成功后才发，失败不静默

await check(
	"task-ledger-persist/F1-管理侧回执：账本写盘失败时不发「已保存」，insert 抛错不静默吞、告警并落部门交接簿，成功后回执才携带新契约",
	async () => {
		const fixture = freshProject("ledger-reply-order");
		buildTeam(fixture);
		const taskId = "t-20261207150000-reply-order";
		seedLedger(fixture.paths, [
			{
				taskId,
				target: "w1",
				assigner: "m_fix",
				assignerLabel: "m_fix",
				text: "原任务：保持回执顺序",
				state: "active",
				reportPath: reportFile(fixture.paths, taskId),
				createdAt: 1,
			},
		]);
		const warnings = [];
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-reply-order",
			deliverToBoss: () => {},
			onWarning: (message) => warnings.push(message),
		});
		stubPool(rt);
		const inserts = [];
		let goalAtInsert;
		rt.pool.insert = async (name, text) => {
			inserts.push({ name, text });
			goalAtInsert = rt.assignedTasks.get(taskId)?.text;
			return "";
		};
		try {
			const manager = rt.team.members.m_fix;
			const actor = { name: "m_fix", generation: manager.generation ?? 1 };
			const event = (goal) => ({
				kind: "update_task",
				generation: actor.generation,
				taskId,
				goal,
			});
			// 旧实现先发成功回执、后写盘（或写盘失败也只吞掉）；这里让账本真写坏，回执不得声称已保存。
			const repair = breakLedgerWrite(fixture.paths);
			await rt.delivery.handleMemberUpdateTask(actor, event("写盘失败的新目标"));
			assert(inserts.length === 1, `写盘失败仍应回一条失败回执，实际 ${inserts.length}`);
			assert(
				inserts[0].text.includes("修改任务失败") && !inserts[0].text.includes("已保存到任务账本"),
				`写盘失败的回执必须说失败、不能说已保存：${inserts[0].text}`,
			);
			assert(
				readTaskLedger(fixture.paths).get(taskId)?.text.includes("原任务：保持回执顺序"),
				"写盘失败时账本正文不得被改",
			);
			repair();
			inserts.length = 0;
			goalAtInsert = undefined;
			await rt.delivery.handleMemberUpdateTask(actor, event("写盘成功的新目标"));
			assert(
				readTaskLedger(fixture.paths).get(taskId)?.text.includes("写盘成功的新目标"),
				"成功路径必须先把新契约写进账本",
			);
			const receipt = inserts.find((item) => item.text.includes("契约已保存到任务账本"));
			assert(receipt, `成功回执必须发出：${JSON.stringify(inserts)}`);
			assert(
				goalAtInsert?.includes("写盘成功的新目标"),
				`回执发送时账本必须已是新契约（写盘后发）：${goalAtInsert}`,
			);
			// 插入失败：旧实现 `.catch(() => {})` 会吞掉且无落盘；现在必须告警并转部门交接簿。
			const { readHandover } = await load("workflow/handover.js");
			rt.pool.insert = async () => {
				throw new Error("rack 已断开");
			};
			await rt.delivery.replyToManager(actor, "回执：任务已保存");
			assert(
				warnings.some((message) => message.includes("回执投递失败") && message.includes("rack 已断开")),
				`insert 抛错必须留下可诊断告警：${JSON.stringify(warnings)}`,
			);
			const handover = readHandover(fixture.paths, "修复部");
			assert(
				handover.some(
					(item) =>
						item.kind === "receipt" &&
						item.to === "m_fix" &&
						item.text.includes("回执：任务已保存"),
				),
				`insert 失败的回执必须落部门交接簿：${JSON.stringify(handover)}`,
			);
		} finally {
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

await check(
	"task-ledger-persist/D15-排队返工轮起跑前交卷：残留 run 必须清、报告必须补落盘、merge/drop 放行、重启不重跑",
	async () => {
		const fixture = freshGitProject("ledger-rework-residue");
		buildTeam(fixture);
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-rework-residue",
			deliverToBoss: () => {},
		});
		stubPool(rt);
		const journal = await load("workflow/task-journal.js");
		const warnings = [];
		rt.options.onWarning = (message) => warnings.push(message);
		const inserts = [];
		rt.pool.insert = async (name, text) => {
			inserts.push({ name, text });
			return "";
		};
		const prompts = [];
		let runs = 0;
		const gate = Promise.withResolvers();
		rt.pool.runTask = async (name, prompt, _timeout, signal) => {
			runs += 1;
			prompts.push({ name, prompt });
			// 第二轮是「B 单」：占住成员与 B 的 worktree，A 的返工只能排队。
			if (runs === 2) {
				await Promise.race([
					gate.promise,
					new Promise((resolve) => {
						if (signal?.aborted) return resolve("aborted");
						signal?.addEventListener("abort", () => resolve("aborted"), { once: true });
					}),
				]);
			}
			return { status: "done", text: "完成" };
		};
		try {
			const aId = (await rt.createTask("w1", "A 单：首轮", undefined, undefined, { isolate: true })).taskId;
			await rt.settlePending(8000);
			const aRow = readTaskLedger(fixture.paths).get(aId);
			const wtA = rt.worktreeOf(aId);
			assert(
				aRow?.state === "pending_review" && wtA && existsSync(wtA.path),
				`前置：A 首轮必须待验收并保留 worktree：${JSON.stringify({ state: aRow?.state, wtA })}`,
			);
			const report1 = readFileSync(reportFile(fixture.paths, aId));
			await rt.createTask("w1", "B 单：占住成员", undefined, undefined, { isolate: true });
			for (let i = 0; i < 200 && runs < 2; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
			assert(runs === 2, `前置：B 单必须已在跑（runs=${runs}）`);
			const rework = await rt.reworkTask("boss", aId, `打回：${aId} 请继续改`);
			const queued = readTaskLedger(fixture.paths).get(aId);
			assert(
				rework.ok && rework.state === "queued" && queued?.state === "queued",
				`前置：A 的返工必须排在 B 之后（queued）：${JSON.stringify({ rework, state: queued?.state })}`,
			);
			assert(
				typeof queued?.run?.reworkPrompt === "string" && typeof queued.run.priorReportKey === "string",
				`前置：排队返工的 run 必须带正文与报告基线：${JSON.stringify(queued?.run)}`,
			);
			// 真实形态：返工轮还没起跑，成员先把 `done` 登记进账本（活会话先回话）。
			const member = rt.team.members.w1;
			rt.delivery.deliverReport(member, {
				kind: "report",
				generation: member.generation ?? 1,
				reportKind: "done",
				escalate: false,
				taskId: aId,
				text: "结论：返工轮的交付正文",
			});
			const delivered = readTaskLedger(fixture.paths).get(aId);
			assert(
				delivered?.state === "pending_review" && delivered.reportedDone === true && delivered.run !== undefined,
				`前置：交卷登记必须落成 pending_review+reportedDone 且 run 残留：${JSON.stringify(delivered)}`,
			);
			gate.resolve();
			await rt.settlePending(12000);
			const healed = readTaskLedger(fixture.paths).get(aId);
			assert(
				healed?.state === "pending_review" && healed.reportedDone === true,
				`待验收态必须保持：${JSON.stringify(healed)}`,
			);
			assert(healed?.run === undefined, `交卷后的残留 run 必须清掉：${JSON.stringify(healed?.run)}`);
			assert(
				!report1.equals(readFileSync(reportFile(fixture.paths, aId))),
				"返工轮的交付必须补落盘成新报告（旧码在这里把报告留在返工前那一轮）",
			);
			assert(
				readFileSync(reportFile(fixture.paths, aId), "utf8").includes("返工轮的交付正文"),
				"新报告正文必须就是这次 report(done) 的交付内容",
			);
			assert(
				!journal.readTasks(fixture.paths).some((task) => task.taskId === aId),
				`待验收行不得再被当成在途：${JSON.stringify(journal.readTasks(fixture.paths).map((task) => task.taskId))}`,
			);
			assert(runs === 2, `返工轮不得因残留凭据再起一轮（runs=${runs}）`);
			assert(
				!warnings.some((message) => message.includes(aId)),
				`整条链路不得告警：${JSON.stringify(warnings)}`,
			);
			const merged = rt.mergeWorktree(aId);
			assert(merged.ok, `已交卷待验收的工单不得挡住 merge：${merged.message}`);
			assert(aId !== undefined && !existsSync(wtA.path), "merge 成功后 worktree 必须被清理");
		} finally {
			gate.resolve();
			await rt.stopAndWait();
			rt.stop();
		}
		const rt2 = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-rework-residue",
			deliverToBoss: () => {},
		});
		stubPool(rt2);
		try {
			assert(rt2.resumeTasks() === 0, "重启后不得把待验收行当在途重跑");
			assert(rt2.pending.size === 0, `重启后不得挂任何 pending：${JSON.stringify([...rt2.pending.keys()])}`);
		} finally {
			await rt2.stopAndWait();
			rt2.stop();
		}
	},
);

await check(
	"task-ledger-persist/D16-旧码遗留的待验收残留行：不挡 merge/drop、不进 readTasks、下次账本写入自愈清 run，且 queued/active 凭据仍受保护",
	async () => {
		const fixture = freshGitProject("ledger-residue-heal");
		buildTeam(fixture);
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-residue-heal",
			deliverToBoss: () => {},
		});
		stubPool(rt);
		const journal = await load("workflow/task-journal.js");
		try {
			const aId = (await rt.createTask("w1", "残留行样本", undefined, undefined, { isolate: true })).taskId;
			await rt.settlePending(8000);
			const wtA = rt.worktreeOf(aId);
			assert(wtA && existsSync(wtA.path), `前置：A 必须带真 worktree：${JSON.stringify(wtA)}`);
			// 合成账本：按真实残留样本的形状写回这一行（报告仍是首轮那份 = priorReportKey 与文件 stat 一致）。
			const ledger = readTaskLedger(fixture.paths);
			const row = ledger.get(aId);
			assert(row !== undefined, "前置：账本上必须有 A 这一行");
			row.state = "pending_review";
			row.reportedDone = true;
			row.run = {
				sessionId: rt.options.sessionId,
				sender: "boss",
				generation: 1,
				acceptedAt: Date.now(),
				isolate: true,
				reworkWorktree: wtA,
				reworkPrompt: `打回：${aId} 请继续改`,
				priorReportKey: journal.reportStatKey(reportFile(fixture.paths, aId)),
			};
			writeTaskLedger(fixture.paths, ledger);
			rt.tasks.reloadAssignedTasks();
			const residue = readTaskLedger(fixture.paths).get(aId);
			assert(
				journal.reportStatKey(reportFile(fixture.paths, aId)) === residue?.run?.priorReportKey,
				`合成前置：priorReportKey 必须与现报告 stat 一致：${JSON.stringify(residue?.run?.priorReportKey)}`,
			);
			assert(
				journal.isTaskReportSettled(fixture.paths, {
					taskId: aId,
					reworkPrompt: residue.run.reworkPrompt,
					reworkWorktree: wtA,
					priorReportKey: residue.run.priorReportKey,
					acceptedAt: residue.run.acceptedAt,
					started: residue.run.started,
				}) === false,
				"旧判据把这份残留判成未结算 —— 正是它被当在途的成因",
			);
			assert(
				journal.isDeliveredAwaitingReview(fixture.paths, residue) === true,
				`待验收判定必须为真：${JSON.stringify({ state: residue?.state, reportedDone: residue?.reportedDone })}`,
			);
			assert(
				!journal.readTasks(fixture.paths).some((task) => task.taskId === aId),
				`残留行不得进在途清单：${JSON.stringify(journal.readTasks(fixture.paths).map((task) => task.taskId))}`,
			);
			const merged = rt.mergeWorktree(aId);
			assert(merged.ok, `残留行不得挡住 merge：${merged.message}`);
			assert(!existsSync(wtA.path), "merge 后 worktree 必须被清理");

			// 自愈：下一次账本写入（`updateTasks` 手写 pending 快照那一路）就把残留 run 清掉。
			journal.updateTasks(fixture.paths, (tasks) => tasks);
			assert(
				readTaskLedger(fixture.paths).get(aId)?.run === undefined,
				`残留 run 必须在下一次账本写入时清掉：${JSON.stringify(readTaskLedger(fixture.paths).get(aId)?.run)}`,
			);

			// 82e304c 的 queued / active 凭据语义不变：同样有 run，但没交卷 → 照旧拒绝 merge 与 drop。
			const cId = (await rt.createTask("w1", "凭据保护样本", undefined, undefined, { isolate: true })).taskId;
			await rt.settlePending(8000);
			const wtC = rt.worktreeOf(cId);
			assert(wtC && existsSync(wtC.path), `前置：C 必须带真 worktree：${JSON.stringify(wtC)}`);
			for (const state of ["queued", "active"]) {
				const cLedger = readTaskLedger(fixture.paths);
				const cRow = cLedger.get(cId);
				assert(cRow !== undefined, "前置：账本上必须有 C 这一行");
				cRow.state = state;
				cRow.reportedDone = false;
				cRow.run = {
					sessionId: rt.options.sessionId,
					sender: "boss",
					generation: 1,
					acceptedAt: Date.now(),
					isolate: true,
					reworkWorktree: wtC,
					reworkPrompt: `打回：${cId} 请继续改`,
				};
				writeTaskLedger(fixture.paths, cLedger);
				rt.tasks.reloadAssignedTasks();
				const refusedMerge = rt.mergeWorktree(cId);
				assert(
					!refusedMerge.ok && refusedMerge.message.includes("还未完成"),
					`${state} 行仍有执行凭据，merge 必须拒绝：${refusedMerge.message}`,
				);
				const refusedDrop = rt.discardWorktree(cId);
				assert(
					!refusedDrop.ok && refusedDrop.message.includes("还未完成"),
					`${state} 行仍有执行凭据，drop 必须拒绝：${refusedDrop.message}`,
				);
			}
			rt.discardWorktree(cId, { force: true });
		} finally {
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

// ---------------------------------------------------------------- E11-E13：账本损坏必须可见、缺字段不得静默丢、临时文件要清理

await check(
	"task-ledger-persist/E14-0 字节账本：启动告警 + 两侧 get_task 回执 isError，绝不当成空账本",
	async () => {
		const fixture = freshProject("ledger-zero-byte");
		buildTeam(fixture);
		// 现场：文件存在但 0 字节（JSON.parse("") 失败）；旧码 reload 吞掉读错 → 内存空账本、零告警。
		writeFileSync(fixture.paths.tasks, "", "utf8");
		const before = ledgerBytes(fixture.paths);
		const warnings = [];
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-zero-byte",
			deliverToBoss: () => {},
			onWarning: (message) => warnings.push(message),
		});
		stubPool(rt);
		try {
			assert(
				warnings.some(
					(message) => message.includes("任务账本损坏") && message.includes("0 字节"),
				),
				`0 字节账本必须在启动时告警，且写明 0 字节：${JSON.stringify(warnings)}`,
			);
			assert(
				sameBytes(ledgerBytes(fixture.paths), before),
				"0 字节账本必须逐字节不变（不得被内存空账本重写）",
			);
			const { createGetTaskTool } = await load("tools/boss/get-task.js");
			const { createMemberGetTaskTool } = await load("tools/member/get-task.js");
			const { TASK_LEDGER_UNREADABLE_PREFIX } = await load("workflow/runtime-tasks.js");
			const { MEMBER_TASK_LEDGER_UNREADABLE_PREFIX, readMemberTasksFromDisk } =
				await load("rack/member-tasks.js");
			const boss = createGetTaskTool(() => rt);
			const bossRes = await boss.execute("zero-boss", { taskId: "t-missing" }, undefined, undefined, {});
			assert(bossRes.isError === true, `boss 侧损坏账本必须标 isError：${JSON.stringify(bossRes)}`);
			assert(
				bossRes.content[0].text.startsWith(TASK_LEDGER_UNREADABLE_PREFIX),
				`boss 侧必须回可辨认的读坏文案：${bossRes.content[0].text}`,
			);
			assert(
				!bossRes.content[0].text.includes("找不到任务"),
				`损坏账本不得被当成「找不到任务」：${bossRes.content[0].text}`,
			);
			assert(bossRes.details.ok === false, "boss 侧损坏回执 details.ok 必须为 false");
			const member = createMemberGetTaskTool((taskId) =>
				readMemberTasksFromDisk(fixture.paths.root, "w1", "worker", taskId),
			);
			const memberRes = await member.execute("zero-member", {});
			assert(memberRes.isError === true, `成员侧损坏账本必须标 isError：${JSON.stringify(memberRes)}`);
			assert(
				memberRes.content[0].text.startsWith(MEMBER_TASK_LEDGER_UNREADABLE_PREFIX),
				`成员侧必须回可辨认的读坏文案：${memberRes.content[0].text}`,
			);
			// 直连 store：读坏后不能返回「空账本成功」的快照语义。
			const directStore = new TaskStore(stewardPaths(fixture.dir), { retry: NO_RETRY });
			directStore.load();
			assert(directStore.readFault !== undefined, "直连 store 必须记录读坏故障，而不是静默空账本");
			assert(directStore.records.size === 0, "前置：损坏账本不得凭空造出工单");
		} finally {
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

await check(
	"task-ledger-persist/E16-损坏账本中断恢复：resumeTasks 只告警返回 0，绝不把整轮恢复抛断",
	async () => {
		for (const [label, corrupt] of [["0 字节", ""], ["坏 JSON", "{broken json"]]) {
			const fixture = freshProject(`ledger-resume-corrupt-${label}`);
			buildTeam(fixture);
			writeFileSync(fixture.paths.tasks, corrupt, "utf8");
			const before = ledgerBytes(fixture.paths);
			const warnings = [];
			const rt = new StewardRuntime({
				cwd: fixture.dir,
				sessionId: "sess-resume-corrupt",
				deliverToBoss: () => {},
				onWarning: (message) => warnings.push(message),
			});
			stubPool(rt);
			try {
				// 旧码：预扫 readTaskLedger / readTasks 直接抛 TaskLedgerCorruptError，整轮恢复中断。
				let resumed;
				try {
					resumed = rt.tasks.resumeTasks([{ taskId: "t-resume-corrupt" }]);
				} catch (error) {
					assert(false, `${label} 账本下 resumeTasks 不得抛错：${error.message}`);
					throw error;
				}
				assert(resumed === 0, `${label} 账本下 resumeTasks 应返回 0，实际 ${resumed}`);
				assert(
					warnings.some((message) => message.includes("本轮中断恢复已暂停") && message.includes("损坏")),
					`${label} 账本必须告警「中断恢复已暂停」且写明损坏：${JSON.stringify(warnings)}`,
				);
				assert(sameBytes(ledgerBytes(fixture.paths), before), `${label} 账本必须逐字节不变`);
				assert(rt.tasks.resumeTasks() === 0, `${label} 账本下无快照 resumeTasks 也应返回 0 而不是抛错`);
			} finally {
				await rt.stopAndWait();
				rt.stop();
			}
		}
	},
);

await check(
	"task-ledger-persist/E17-update_task 关闭期拒绝：长转短不删旧正文、长转长不写错配、恢复后正常",
	async () => {
		const fixture = freshProject("update-closing");
		buildTeam(fixture);
		const rt = new StewardRuntime({ cwd: fixture.dir, deliverToBoss: () => {}, onChange: () => {} });
		stubPool(rt);
		try {
			const long = "关闭期长正文。".repeat(200);
			const created = await rt.createTask("w1", long);
			const bodyPath = join(fixture.paths.root, "tasks", `${created.taskId}.md`);
			const beforeBody = readFileSync(bodyPath, "utf8");
			const beforeText = readTaskLedger(fixture.paths).get(created.taskId)?.text;
			assert(beforeBody === long && beforeText === long, "前置：长正文与账本正文应一致");

			rt.closing = true;
			const closedShort = await rt.updateTask("boss", created.taskId, { goal: "关闭期短契约" });
			const closedLong = await rt.updateTask("boss", created.taskId, { goal: `${long}关闭期长契约` });
			rt.closing = false;
			assert(
				closedShort.ok === false && closedLong.ok === false && String(closedShort.message).includes("关闭"),
				`关闭期 update_task 必须拒绝：${JSON.stringify({ closedShort, closedLong })}`,
			);
			assert(readFileSync(bodyPath, "utf8") === beforeBody, "关闭期拒绝不得删改旧正文");
			assert(readTaskLedger(fixture.paths).get(created.taskId)?.text === beforeText, "关闭期拒绝不得改账本");
			assert(!existsSync(`${bodyPath}.${process.pid}.tmp`), "关闭期拒绝不得残留临时文件");

			const after = await rt.updateTask("boss", created.taskId, { goal: `${long}关闭后恢复` });
			assert(after.ok && readFileSync(bodyPath, "utf8").includes("关闭后恢复"), `关闭结束后 update_task 应恢复：${JSON.stringify(after)}`);
		} finally {
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

await check(
	"task-ledger-persist/E15-缺字段记录：读账本显式报错并保留原文件，不得静默跳过再固化丢失",
	async () => {
		const fixture = freshProject("ledger-missing-field");
		buildTeam(fixture);
		const keep = {
			taskId: "t-keep-fields",
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			text: "正常记录",
			state: "active",
			reportPath: reportFile(fixture.paths, "t-keep-fields"),
			createdAt: 1,
		};
		const handEdited = { taskId: "t-hand-edited", text: "手工残行：target 被删", state: "active" };
		writeFileSync(
			fixture.paths.tasks,
			`${JSON.stringify({ version: 2, tasks: [keep, handEdited] }, null, 2)}\n`,
			"utf8",
		);
		const bytes = ledgerBytes(fixture.paths);
		let readError;
		try {
			readTaskLedger(fixture.paths);
		} catch (error) {
			readError = error;
		}
		assert(
			readError !== undefined,
			"缺 target 的手工记录必须让读账本显式失败，而不是静默跳过",
		);
		assert(
			readError.message.includes("t-hand-edited") && readError.message.includes("target"),
			`报错必须点名是哪条记录缺什么：${readError?.message}`,
		);
		assert(sameBytes(ledgerBytes(fixture.paths), bytes), "读错不得改动原账本字节");
		const warnings = [];
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-missing-field",
			deliverToBoss: () => {},
			onWarning: (message) => warnings.push(message),
		});
		stubPool(rt);
		try {
			assert(
				warnings.some((message) => message.includes("t-hand-edited")),
				`启动告警必须点名残行：${JSON.stringify(warnings)}`,
			);
			let createError;
			try {
				await rt.createTask("w1", "缺字段账本上的新单");
			} catch (error) {
				createError = error;
			}
			assert(createError !== undefined, "缺字段账本上建单不得假装成功");
			assert(
				sameBytes(ledgerBytes(fixture.paths), bytes),
				"建单失败后原账本（含残行）必须逐字节保留",
			);
			assert(
				readFileSync(fixture.paths.tasks, "utf8").includes("t-hand-edited"),
				"手工残行必须留在原文件里，等用户修复",
			);
		} finally {
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

await check(
	"task-ledger-persist/K1-收尾 afterWrite 遇 closing：不补记 done 指标（与成员回合同一守卫）",
	async () => {
		const fixture = freshProject("ledger-settle-closing");
		buildTeam(fixture);
		const taskId = "t-20261207160000-settle-closing";
		seedLedger(fixture.paths, [
			{
				taskId,
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "closing 收尾",
				state: "active",
				reportPath: reportFile(fixture.paths, taskId),
				createdAt: 1,
				generation: 1,
				lastReportText: "结论：收到交付",
				reportedDone: true,
			},
		]);
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-settle-closing",
			deliverToBoss: () => {},
		});
		stubPool(rt);
		const pendingEntry = {
			taskId,
			target: "w1",
			assigner: "boss",
			text: "closing 收尾",
			cancellation: new AbortController(),
		};
		// 非零用量桶：收尾会走 wroteMetricDone → afterWrite 补指标。
		const zero = { usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, cost: 0 };
		const used = { usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15 }, cost: 0.001 };
		rt.usageTracker.activatePrimary(
			taskId,
			{ member: "w1", generation: 1, role: "worker", department: "修复部", startedAt: 1 },
			zero,
		);
		rt.usageTracker.observeUsage("w1", 1, used);
		const { readTaskMetrics } = await load("workflow/metrics.js");
		// 把 closing 翻转卡在事务中途（渲染报告会读 sessionOf）：此时顶层的 closing 早退已经过了，
		// 只剩 afterWrite 自己还有机会守卫。
		const realSessionOf = rt.pool.sessionOf.bind(rt.pool);
		let flipped = false;
		rt.pool.sessionOf = (name) => {
			rt.closing = true;
			flipped = true;
			return realSessionOf(name);
		};
		try {
			assert(
				rt.usageTracker.hasUnsettledBucket("w1", 1, taskId),
				"前置：必须存在非零待结算桶，否则 afterWrite 根本不会补指标",
			);
			rt.tasks.settleDeliveredReport({
				taskId,
				pending: pendingEntry,
				reportPath: reportFile(fixture.paths, taskId),
				startedAt: 1,
				cleanupWarning: undefined,
			});
			assert(flipped, "前置：closing 必须在事务中途翻转（顶层早退已通过）");
			assert(
				!readTaskMetrics(fixture.paths).some((metric) => metric.taskId === taskId),
				`closing 下不得再补记 done 指标：${JSON.stringify(readTaskMetrics(fixture.paths))}`,
			);
			const row = readTaskLedger(fixture.paths).get(taskId);
			assert(row?.state === "pending_review", `前置：账本仍应推进到待验收：${JSON.stringify(row)}`);
			assert(existsSync(reportFile(fixture.paths, taskId)), "前置：报告仍应已发布");
		} finally {
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

await check(
	"task-ledger-persist/E16-rename 失败：writeJsonAtomic 必须清掉自己的 *.tmp，不留垃圾",
	async () => {
		const { writeJsonAtomic } = await load("team/team.js");
		const created = freshProject("json-atomic-tmp");
		// 目标是个目录：临时文件能写出来，rename 一定失败（EISDIR/ENOTDIR）。
		const target = join(created.paths.root, "atomic-target-is-a-dir");
		mkdirSync(target, { recursive: true });
		const tmp = `${target}.${process.pid}.tmp`;
		let error;
		try {
			writeJsonAtomic(target, { version: 2, tasks: [] });
		} catch (caught) {
			error = caught;
		}
		assert(error !== undefined, "目标是目录时 writeJsonAtomic 必须失败");
		assert(!existsSync(tmp), `rename 失败后不得残留临时文件：${tmp}`);
	},
);

// ---------------------------------------------------------------- F1-F4：版本/结构/state 口径：前台与 rack 必须一致且可见

/**
 * 同一份账本两侧一起读：前台走真 `StewardRuntime`（启动告警 + boss `get_task`），
 * rack 走成员子进程同一入口 `readMemberTasksFromDisk`。返回两侧的可见判定供一致性断言复用。
 */
async function readLedgerOnBothSides(tag, ledger) {
	const tasksText = typeof ledger === "string" ? ledger : ledger?.tasksText;
	const assignedText = typeof ledger === "string" ? undefined : ledger?.assignedText;
	const fixture = freshProject(tag);
	buildTeam(fixture);
	// 按**文件角色**铺场景：只主格式（仅 tasks.json）、只旧包（仅 assigned-tasks.json）、两者同存（两份都写）。
	if (tasksText !== undefined) writeFileSync(fixture.paths.tasks, tasksText, "utf8");
	if (assignedText !== undefined) writeFileSync(fixture.paths.assignedTasks, assignedText, "utf8");
	const bytes = ledgerBytes(fixture.paths);
	const warnings = [];
	const rt = new StewardRuntime({
		cwd: fixture.dir,
		sessionId: `sess-${tag}`,
		deliverToBoss: () => {},
		onWarning: (message) => warnings.push(message),
	});
	stubPool(rt);
	const { createGetTaskTool } = await load("tools/boss/get-task.js");
	const {
		loadDiskTaskRecords,
		MEMBER_TASK_LEDGER_UNREADABLE_PREFIX,
		readMemberTasksFromDisk,
	} = await load("rack/member-tasks.js");
	const boss = createGetTaskTool(() => rt);
	const bossRes = await boss.execute("ledger-boss", {}, undefined, undefined, {});
	const rackText = readMemberTasksFromDisk(fixture.paths.root, "w1", "worker");
	const rackRecords = loadDiskTaskRecords(fixture.paths.root);
	await rt.stopAndWait();
	rt.stop();
	return { fixture, bytes, warnings, bossRes, rackText, rackRecords, prefix: MEMBER_TASK_LEDGER_UNREADABLE_PREFIX };
}

/** 两侧对同一坏账本的共同判据：都点名「任务账本损坏」、都复述同一原因片段，且都没改动原文件。 */
function assertBothDiagnose(side, reasonFragment, label) {
	assert(
		side.warnings.some((message) => message.includes("任务账本损坏") && message.includes(reasonFragment)),
		`${label}：前台启动告警必须点名损坏与原因（${reasonFragment}）：${JSON.stringify(side.warnings)}`,
	);
	assert(side.bossRes.isError === true, `${label}：前台 boss get_task 必须标 isError：${JSON.stringify(side.bossRes)}`);
	assert(
		side.bossRes.content[0].text.includes(reasonFragment),
		`${label}：前台回执必须复述同一原因：${side.bossRes.content[0].text}`,
	);
	assert(
		side.rackText.startsWith(side.prefix),
		`${label}：rack 侧不得把坏账本当空表/暂无任务：${side.rackText}`,
	);
	assert(
		side.rackText.includes(reasonFragment),
		`${label}：rack 侧必须复述与前台同一原因（${reasonFragment}）：${side.rackText}`,
	);
	assert(
		!side.rackText.includes("暂时无未结单任务"),
		`${label}：rack 侧不得把损坏读成「暂无任务」：${side.rackText}`,
	);
	assert(side.rackRecords === undefined, `${label}：rack 侧磁盘记录读取必须报告不可用，而不是返回空数组`);
	assert(sameBytes(ledgerBytes(side.fixture.paths), side.bytes), `${label}：两侧都不得改动原账本字节`);
}

await check(
	"task-ledger-persist/F1-未知版本账本：两侧都必须显式报坏，不得 rack 侧当空表",
	async () => {
		const side = await readLedgerOnBothSides(
			"ledger-unknown-version",
			`${JSON.stringify({ version: 3, tasks: [] }, null, 2)}\n`,
		);
		assertBothDiagnose(side, "version", "版本 3");
	},
);

await check(
	"task-ledger-persist/F2-tasks 非数组：两侧判定必须一致且可见",
	async () => {
		const side = await readLedgerOnBothSides(
			"ledger-tasks-not-array",
			`${JSON.stringify({ version: 2, tasks: { "t-x": { taskId: "t-x" } } }, null, 2)}\n`,
		);
		assertBothDiagnose(side, "tasks", "tasks 非数组");
	},
);

await check(
	"task-ledger-persist/F3-单条 state 非法：两侧都必须点名该条记录，不得前台隐藏或 rack 硬当 active",
	async () => {
		const bad = await readLedgerOnBothSides(
			"ledger-bad-state",
			`${JSON.stringify(
				{ version: 2, tasks: [{ taskId: "t-bad-state", target: "w1", text: "手工改了状态", state: "donee" }] },
				null,
				2,
			)}\n`,
		);
		assertBothDiagnose(bad, "state", "state 非法");
		assert(
			bad.rackRecords === undefined || !bad.rackRecords.some((r) => r.taskId === "t-bad-state"),
			"rack 侧不得把 state 非法的记录当可读记录返回",
		);
	},
);

await check(
	"task-ledger-persist/F4-v2 缺省 state（旧包迁移残留行）：两侧都归一为 active 且可见，不得整条隐去",
	async () => {
		const missing = await readLedgerOnBothSides(
			"ledger-missing-state",
			`${JSON.stringify({ version: 2, tasks: [{ taskId: "t-no-state", target: "w1", text: "缺 state" }] }, null, 2)}\n`,
		);
		assert(
			!missing.rackText.startsWith(missing.prefix),
			`缺省 state 属于兼容降级，不得报坏：${missing.rackText}`,
		);
		assert(missing.rackText.includes("- t-no-state [active]"), `rack 侧必须归一为 active 并列出：${missing.rackText}`);
		assert(missing.rackRecords?.some((r) => r.taskId === "t-no-state"), "rack 侧必须返回该条记录");
		assert(
			missing.bossRes.content[0].text.includes("t-no-state"),
			`前台必须列出该条且不能静默隐去：${missing.bossRes.content[0].text}`,
		);
	},
);

await check(
	"task-ledger-persist/F5-合法兼容：v1 旧快照与旧 assigned-tasks.json（无 state）两侧都能读且归一为 active",
	async () => {
		const v1 = await readLedgerOnBothSides(
			"ledger-v1-snapshot",
			`${JSON.stringify(
				{
					version: 1,
					tasks: [
						{
							taskId: "t-legacy-v1",
							target: "w1",
							text: "旧快照正文",
							sessionId: "sess-legacy",
							sender: "boss",
							generation: 1,
							acceptedAt: 1,
						},
					],
				},
				null,
				2,
			)}\n`,
		);
		assert(v1.bossRes.isError === false || v1.bossRes.isError === undefined, `v1 旧快照前台必须能读：${JSON.stringify(v1.bossRes)}`);
		assert(v1.bossRes.content[0].text.includes("t-legacy-v1"), `v1 旧快照前台必须列出工单：${v1.bossRes.content[0].text}`);
		assert(!v1.rackText.startsWith(v1.prefix), `v1 旧快照 rack 侧不得报坏：${v1.rackText}`);
		assert(v1.rackText.includes("- t-legacy-v1 [active]"), `rack 侧必须归一为 active：${v1.rackText}`);

		// 旧 `assigned-tasks.json`（无 tasks.json、记录天然没有 state）：旧包必须照旧读，缺失 state 归一为 active。
		const legacy = freshProject("ledger-legacy-assigned");
		buildTeam(legacy);
		writeFileSync(
			legacy.paths.assignedTasks,
			`${JSON.stringify(
				{
					version: 1,
					tasks: [
						{ taskId: "t-legacy-pkg", target: "w1", assigner: "m_fix", assignerLabel: "老周", text: "旧包工单" },
					],
				},
				null,
				2,
			)}\n`,
			"utf8",
		);
		const legacyBytes = readFileSync(legacy.paths.assignedTasks);
		const warnings = [];
		const rt = new StewardRuntime({
			cwd: legacy.dir,
			sessionId: "sess-legacy-assigned",
			deliverToBoss: () => {},
			onWarning: (message) => warnings.push(message),
		});
		stubPool(rt);
		try {
			assert(
				!warnings.some((message) => message.includes("任务账本损坏")),
				`旧包合法、不得报损坏：${JSON.stringify(warnings)}`,
			);
			const { createGetTaskTool } = await load("tools/boss/get-task.js");
			const boss = createGetTaskTool(() => rt);
			const bossRes = await boss.execute("legacy-boss", { taskId: "t-legacy-pkg" }, undefined, undefined, {});
			assert(bossRes.content[0].text.includes("t-legacy-pkg"), `旧包工单前台必须可见：${bossRes.content[0].text}`);
			assert(
				bossRes.content[0].text.includes("pending_review") || bossRes.content[0].text.includes("active"),
				`旧包工单前台必须带归一后的状态：${bossRes.content[0].text}`,
			);
			const { readMemberTasksFromDisk } = await load("rack/member-tasks.js");
			const rackText = readMemberTasksFromDisk(legacy.paths.root, "w1", "worker");
			assert(rackText.includes("- t-legacy-pkg [active]"), `旧包工单 rack 侧必须可见且归一为 active：${rackText}`);
			assert(sameBytes(readFileSync(legacy.paths.assignedTasks), legacyBytes), "两侧读旧包都不得改动它");
		} finally {
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

// ------------------------------- L. 旧包 assigned-tasks.json 损坏：读侧告警不阻断、写侧不删

/** 统一账本（v2）里的一条最小合法记录。 */
function ledgerRecord(paths, taskId, target = "w1") {
	return {
		taskId,
		target,
		assigner: "boss",
		assignerLabel: "boss",
		text: `${taskId} 的活`,
		state: "active",
		reportPath: reportFile(paths, taskId),
		createdAt: 1000,
	};
}

/** 旧包「解析不出结构」三类：0 字节 / 坏 JSON / version 错（记录级非法见 L2）。 */
await check(
	"task-ledger-persist/L1-旧包0 字节：主账本照常加载、旧包字节分毫不动、诊断点名原因与路径",
	async () => {
		const fixture = freshProject("legacy-zero");
		const paths = fixture.paths;
		seedLedger(paths, [ledgerRecord(paths, "t-main")]);
		writeFileSync(paths.assignedTasks, "");
		const before = sha256(paths.assignedTasks);
		const faults = [];
		const map = readTaskLedger(paths, { onLegacyFault: (message) => faults.push(message) });
		assert(map.has("t-main"), `主账本必须照常加载：${JSON.stringify([...map.keys()])}`);
		assert(map.size === 1, `坏旧包不得凭空多出记录：${JSON.stringify([...map.keys()])}`);
		assert(sha256(paths.assignedTasks) === before, "坏旧包字节不得被改写");
		assert(
			faults.length === 1 && faults[0].includes("0 字节") && faults[0].includes(paths.assignedTasks),
			`诊断必须点名「0 字节」与旧包路径：${JSON.stringify(faults)}`,
		);
	},
);

await check(
	"task-ledger-persist/L1-旧包JSON 解析失败：主账本照常加载、旧包字节分毫不动、诊断点名原因与路径",
	async () => {
		const fixture = freshProject("legacy-badjson");
		const paths = fixture.paths;
		seedLedger(paths, [ledgerRecord(paths, "t-main")]);
		writeFileSync(paths.assignedTasks, '{ "version": 1, "tasks": [');
		const before = sha256(paths.assignedTasks);
		const faults = [];
		const map = readTaskLedger(paths, { onLegacyFault: (message) => faults.push(message) });
		assert(map.has("t-main"), `主账本必须照常加载：${JSON.stringify([...map.keys()])}`);
		assert(map.size === 1, `坏旧包不得凭空多出记录：${JSON.stringify([...map.keys()])}`);
		assert(sha256(paths.assignedTasks) === before, "坏旧包字节不得被改写");
		assert(
			faults.length === 1 && faults[0].includes("JSON 解析失败") && faults[0].includes(paths.assignedTasks),
			`诊断必须点名「JSON 解析失败」与旧包路径：${JSON.stringify(faults)}`,
		);
	},
);

await check(
	"task-ledger-persist/L1-旧包version 不是 1：主账本照常加载、旧包字节分毫不动、诊断点名原因与路径",
	async () => {
		const fixture = freshProject("legacy-badversion");
		const paths = fixture.paths;
		seedLedger(paths, [ledgerRecord(paths, "t-main")]);
		writeFileSync(paths.assignedTasks, JSON.stringify({ version: 2, tasks: [] }));
		const before = sha256(paths.assignedTasks);
		const faults = [];
		const map = readTaskLedger(paths, { onLegacyFault: (message) => faults.push(message) });
		assert(map.has("t-main"), `主账本必须照常加载：${JSON.stringify([...map.keys()])}`);
		assert(map.size === 1, `坏旧包不得凭空多出记录：${JSON.stringify([...map.keys()])}`);
		assert(sha256(paths.assignedTasks) === before, "坏旧包字节不得被改写");
		assert(
			faults.length === 1 && faults[0].includes("version 不是 1") && faults[0].includes(paths.assignedTasks),
			`诊断必须点名「version 不是 1」与旧包路径：${JSON.stringify(faults)}`,
		);
	},
);

await check(
	"task-ledger-persist/L2-旧包记录非法（缺 taskId/target）：合法记录照常合并、诊断点名第几条，旧包字节保留",
	async () => {
		const fixture = freshProject("legacy-bad-records");
		const paths = fixture.paths;
		seedLedger(paths, [ledgerRecord(paths, "t-main")]);
		writeFileSync(
			paths.assignedTasks,
			JSON.stringify({
				version: 1,
				tasks: [ledgerRecord(paths, "t-ok"), { target: "w1", text: "没有 taskId" }, { taskId: "t-no-target" }],
			}),
		);
		const before = sha256(paths.assignedTasks);
		const faults = [];
		const map = readTaskLedger(paths, { onLegacyFault: (message) => faults.push(message) });
		assert(map.has("t-main") && map.has("t-ok"), `主账本与合法旧记录都要在：${JSON.stringify([...map.keys()])}`);
		assert(map.get("t-ok")?.state === "active", "合并来的旧记录必须照常进主表");
		assert(sha256(paths.assignedTasks) === before, "记录非法不等于整包可删，字节必须保留");
		assert(
			faults.length === 1 && faults[0].includes("第 2 条记录缺少 taskId") && faults[0].includes("第 3 条记录（taskId=t-no-target）缺少 target"),
			`诊断必须点名第几条缺什么：${JSON.stringify(faults)}`,
		);
	},
);

await check(
	"task-ledger-persist/L3-写侧：坏旧包不得被 rmSync 删掉（字节保留 + 告警），主账本照常落盘",
	async () => {
		const fixture = freshProject("legacy-write-broken");
		const paths = fixture.paths;
		writeFileSync(paths.assignedTasks, '{ "version": 1, "tasks": [');
		const before = sha256(paths.assignedTasks);
		const faults = [];
		writeTaskLedger(paths, new Map([["t-main", ledgerRecord(paths, "t-main")]]), {
			onLegacyFault: (message) => faults.push(message),
		});
		assert(existsSync(paths.assignedTasks), "读不出来的旧包绝不能删：删掉就等于用户旧工单永久消失");
		assert(sha256(paths.assignedTasks) === before, "坏旧包字节必须原样保留");
		assert(faults.length === 1 && faults[0].includes("JSON 解析失败"), `写侧也必须给诊断：${JSON.stringify(faults)}`);
		const parsed = JSON.parse(readFileSync(paths.tasks, "utf8"));
		assert(parsed.version === 2 && parsed.tasks.some((rec) => rec.taskId === "t-main"), "主账本必须照常写成 v2");
	},
);

await check(
	"task-ledger-persist/L4-写侧：合法旧包但有记录没进本次主表时不得删（不完整合并）",
	async () => {
		const fixture = freshProject("legacy-write-unmerged");
		const paths = fixture.paths;
		writeFileSync(paths.assignedTasks, JSON.stringify({ version: 1, tasks: [ledgerRecord(paths, "t-legacy")] }));
		const before = sha256(paths.assignedTasks);
		const faults = [];
		writeTaskLedger(paths, new Map([["t-main", ledgerRecord(paths, "t-main")]]), {
			onLegacyFault: (message) => faults.push(message),
		});
		assert(existsSync(paths.assignedTasks), "旧包记录没进主表就删 = 丢活，必须保留");
		assert(sha256(paths.assignedTasks) === before, "保留的旧包字节不得改动");
		assert(
			faults.length === 1 && faults[0].includes("未进入主账本") && faults[0].includes("t-legacy"),
			`诊断必须点名没合并进去的记录：${JSON.stringify(faults)}`,
		);
	},
);

await check(
	"task-ledger-persist/L5-合法旧包：照常合并进主表、无告警，并在写盘后清理旧文件",
	async () => {
		const fixture = freshProject("legacy-write-ok");
		const paths = fixture.paths;
		writeFileSync(
			paths.assignedTasks,
			JSON.stringify({ version: 1, tasks: [ledgerRecord(paths, "t-old")] }),
		);
		const faults = [];
		const map = readTaskLedger(paths, { onLegacyFault: (message) => faults.push(message) });
		assert(map.has("t-old"), `合法旧包必须合并：${JSON.stringify([...map.keys()])}`);
		assert(faults.length === 0, `合法旧包不得告警：${JSON.stringify(faults)}`);
		writeTaskLedger(paths, map, { onLegacyFault: (message) => faults.push(message) });
		assert(!existsSync(paths.assignedTasks), "解析成功且完整合并后必须清理旧文件");
		assert(faults.length === 0, `清理旧文件不得产生告警：${JSON.stringify(faults)}`);
	},
);

await check(
	"task-ledger-persist/L6-v2 记录缺省字段（无 text/title/brief）是合法格式：只 normalize 不报错也不告警",
	async () => {
		const fixture = freshProject("ledger-v2-defaults");
		const paths = fixture.paths;
		const minimal = ledgerRecord(paths, "t-min");
		delete minimal.text;
		writeFileSync(paths.tasks, JSON.stringify({ version: 2, tasks: [minimal] }));
		const faults = [];
		const map = readTaskLedger(paths, { onLegacyFault: (message) => faults.push(message) });
		assert(map.get("t-min")?.text === "", `缺 text 必须收口成空串：${JSON.stringify(map.get("t-min")?.text)}`);
		assert(faults.length === 0, `缺省字段不是损坏：${JSON.stringify(faults)}`);
	},
);

await check(
	"task-ledger-persist/L7-TaskStore：坏旧包告警只报一次、不改写字节，且不把主账本判成「读不出来」",
	async () => {
		const fixture = freshProject("legacy-store-warn");
		const paths = fixture.paths;
		seedLedger(paths, [ledgerRecord(paths, "t-keep")]);
		writeFileSync(paths.assignedTasks, '{ "version": 1, "tasks": [');
		const before = sha256(paths.assignedTasks);
		const warnings = [];
		const store = new TaskStore(paths, { onReadFault: (message) => warnings.push(message) });
		store.load();
		store.reload(true);
		store.reload(true);
		assert(store.readFault === undefined, "旧包坏不是「整本账读不出来」：readFault 必须为空");
		assert(store.records.has("t-keep"), "主账本记录必须照常进内存");
		assert(warnings.length === 1, `同一份坏旧包只告警一次：${JSON.stringify(warnings)}`);
		assert(warnings[0].includes("assigned-tasks.json") && warnings[0].includes(paths.assignedTasks), `告警必须点名旧包：${warnings[0]}`);
		assert(sha256(paths.assignedTasks) === before, "告警路径同样不得改写旧包字节");
	},
);

await check(
	"task-ledger-persist/L8-读后有意移除（停活/结单）：map 里不再有该旧记录时仍按已合并清理旧包，且不告警",
	async () => {
		const fixture = freshProject("legacy-after-read");
		const paths = fixture.paths;
		writeFileSync(paths.assignedTasks, JSON.stringify({ version: 1, tasks: [ledgerRecord(paths, "t-old")] }));
		const warnings = [];
		const store = new TaskStore(paths, { onReadFault: (message) => warnings.push(message) });
		store.load();
		assert(store.records.has("t-old"), `前置：旧包记录必须已合并进内存：${JSON.stringify([...store.records.keys()])}`);
		// 同一次读里拿到的记录被回调有意删除（等价于停活/结单后的整表写回）。
		store.mutate((tasks, markDirty) => {
			tasks.delete("t-old");
			markDirty();
		});
		assert(!existsSync(paths.assignedTasks), "读清楚过的旧包在有意移除记录后仍应被清理");
		assert(warnings.length === 0, `合法旧包清理不得告警：${JSON.stringify(warnings)}`);
	},
);
await check(
	"task-ledger-persist/G1-损坏账本必须显式标注：冷态不冒充空闲、热态标旧快照、修复后退回正常块且 get_task 仍可辨认",
	async () => {
		const fixture = freshProject("ledger-corrupt-hint");
		buildTeam(fixture);
		const bossId = "t-boss-root";
		const memberId = "t-w1-live";
		seedLedger(fixture.paths, [
			{
				taskId: bossId,
				target: "boss",
				assigner: "boss",
				assignerLabel: "boss",
				text: "根任务：清点仓库",
				state: "active",
				reportPath: reportFile(fixture.paths, bossId),
				createdAt: 1,
			},
			{
				taskId: memberId,
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "成员工单：核对账本",
				state: "active",
				reportPath: reportFile(fixture.paths, memberId),
				createdAt: 2,
			},
		]);
		const rt = new StewardRuntime({ cwd: fixture.dir, sessionId: "sess-corrupt-hot", deliverToBoss: () => {} });
		stubPool(rt);
		let cold;
		try {
			// 热态基线：正常读取分支不变。
			const before = rt.stewardState();
			assert(before?.state.includes(`[TASKS`), "正常态应带任务区");
			assert(!before.state.includes("账本损坏") && !before.state.includes("ledger=corrupt"), "正常态不得出现损坏标注");
			assert(rt.memberContextOf("w1")?.state.includes("成员工单：核对账本"), "正常态成员块应带工单");
			// 热态损坏：内存里还留上一次成功快照 → 标旧快照，不得宣称空闲/零任务。
			writeFileSync(fixture.paths.tasks, "");
			const hot = rt.stewardState();
			assert(hot?.state.includes("ledger=corrupt"), `热态 header 必须标注：${hot?.state.split("\n")[0]}`);
			assert(hot.state.includes("任务账本损坏") && hot.state.includes("旧快照"), "热态必须说明是旧快照");
			assert(!hot.state.includes("暂时无任务"), "热态不得冒充空闲");
			const hotMember = rt.memberContextOf("w1");
			assert(hotMember?.state.includes("ledger=corrupt"), "成员块 header 必须标注");
			assert(hotMember.state.includes("旧快照") && !hotMember.state.includes("暂时无任务"), "成员块热态必须标旧快照");
			assert(rt.getTaskText({ taskId: bossId }).includes("任务账本损坏"), "get_task 仍须明确区分损坏");
			// 修复账本：提示立刻清掉，退回正常块（缓存锚定随 scope 变化自然重锚）。
			seedLedger(fixture.paths, [
				{
					taskId: bossId, target: "boss", assigner: "boss", assignerLabel: "boss",
					text: "根任务：清点仓库", state: "active",
					reportPath: reportFile(fixture.paths, bossId), createdAt: 1,
				},
				{
					taskId: memberId, target: "w1", assigner: "boss", assignerLabel: "boss",
					text: "成员工单：核对账本", state: "active",
					reportPath: reportFile(fixture.paths, memberId), createdAt: 2,
				},
			]);
			const repaired = rt.stewardState();
			assert(!repaired?.state.includes("账本损坏") && !repaired.state.includes("ledger=corrupt"), "修复后必须清提示");
			assert(!rt.memberContextOf("w1")?.state.includes("ledger=corrupt"), "修复后成员块必须清提示");
			assert(!rt.getTaskText({ taskId: bossId }).includes("任务账本损坏"), "修复后 get_task 回到正常正文");
		} finally {
			await rt.stopAndWait();
			rt.stop();
		}
		// 冷态（另一进程、无任何成功快照）：不得宣称空闲或零任务。
		writeFileSync(fixture.paths.tasks, "");
		cold = new StewardRuntime({ cwd: fixture.dir, sessionId: "sess-corrupt-cold", deliverToBoss: () => {} });
		stubPool(cold);
		try {
			const state = cold.stewardState();
			assert(state?.state.includes("ledger=corrupt"), "冷态 header 必须标注");
			assert(state.state.includes("任务账本损坏") && state.state.includes("不宣称空闲或零任务"), "冷态必须明确不可读");
			assert(!state.state.includes("暂时无任务"), "冷态不得冒充空闲");
			const member = cold.memberContextOf("w1");
			assert(member?.state.includes("ledger=corrupt") && member.state.includes("无法读取任何任务"), "冷态成员块必须明确不可读");
			assert(!member.state.includes("暂时无任务"), "冷态成员块不得冒充空闲");
		} finally {
			await cold.stopAndWait();
			cold.stop();
		}
	},
);

await check(
	"task-ledger-persist/F6-文件角色三场景：只主格式 / 只旧包（有效+非法）/ 两者同存 —— 有效单两侧可见、旧包非法行两侧各告警一次",
	async () => {
		// ① 只主格式 `tasks.json`：正常账本，两侧都列出，且不得冒出任何旧包诊断。
		const mainOnly = await readLedgerOnBothSides("roles-main-only", {
			tasksText: `${JSON.stringify(
				{ version: 2, tasks: [{ taskId: "t-main", target: "w1", state: "active", text: "主账本工单" }] },
				null,
				2,
			)}\n`,
		});
		assert(!mainOnly.rackText.startsWith(mainOnly.prefix), `只主格式 rack 侧不得报坏：${mainOnly.rackText}`);
		assert(mainOnly.rackText.includes("- t-main [active]"), `rack 侧必须列出主账本工单：${mainOnly.rackText}`);
		assert(
			mainOnly.bossRes.content[0].text.includes("t-main"),
			`前台必须列出主账本工单：${mainOnly.bossRes.content[0].text}`,
		);
		assert(
			mainOnly.warnings.every((message) => !message.includes("assigned-tasks.json")),
			`只主格式不得出现旧包诊断：${JSON.stringify(mainOnly.warnings)}`,
		);

		// ② 只旧包：一行有效 + 两行非法。旧包角色 = 容错：有效行可见、非法行入诊断，绝不整包报坏。
		const legacyOnly = await readLedgerOnBothSides("roles-legacy-only", {
			assignedText: `${JSON.stringify(
				{
					version: 1,
					tasks: [
						{ taskId: "t-legacy-ok", target: "w1", state: "active", text: "旧包有效工单" },
						{ taskId: "t-bad-target", state: "active", text: "旧包缺 target" },
						{ taskId: "t-bad-state", target: "w1", state: "donee", text: "旧包坏 state" },
					],
				},
				null,
				2,
			)}\n`,
		});
		assert(
			!legacyOnly.rackText.startsWith(legacyOnly.prefix),
			`旧包记录级非法不得整包报坏：${legacyOnly.rackText}`,
		);
		assert(
			legacyOnly.rackText.includes("- t-legacy-ok [active]"),
			`旧包有效行必须两侧可见（rack）：${legacyOnly.rackText}`,
		);
		assert(
			legacyOnly.rackText.includes("[LEDGER DIAGNOSTICS]") &&
				legacyOnly.rackText.includes("未能完整合并") &&
				legacyOnly.rackText.includes("2 条记录非法") &&
				legacyOnly.rackText.includes("t-bad-target") &&
				legacyOnly.rackText.includes("t-bad-state"),
			`rack 侧旧包诊断必须一条点名两条非法行：${legacyOnly.rackText}`,
		);
		// 诊断只追加在末尾：有效工单必须排在诊断之前，不被遮住。
		assert(
			legacyOnly.rackText.indexOf("- t-legacy-ok") < legacyOnly.rackText.indexOf("[LEDGER DIAGNOSTICS]"),
			`旧包诊断不得遮住有效工单：${legacyOnly.rackText}`,
		);
		assert(legacyOnly.bossRes.isError !== true, `旧包非法行不得让前台 get_task 失败：${JSON.stringify(legacyOnly.bossRes)}`);
		assert(
			legacyOnly.bossRes.content[0].text.includes("t-legacy-ok"),
			`旧包有效行必须两侧可见（前台）：${legacyOnly.bossRes.content[0].text}`,
		);
		const legacyFaults = legacyOnly.warnings.filter((message) => message.includes("assigned-tasks.json"));
		assert(
			legacyFaults.length === 1 &&
				legacyFaults[0].includes("未能完整合并") &&
				legacyFaults[0].includes("t-bad-target") &&
				legacyFaults[0].includes("t-bad-state"),
			`前台对旧包非法行必须点名且只告警一次（去重）：${JSON.stringify(legacyOnly.warnings)}`,
		);

		// ③ 两者同存：主账本 v2 是真相源（不被旧包覆盖），旧包独有的有效行仍补位可见，非法行仍只进诊断。
		const both = await readLedgerOnBothSides("roles-both", {
			tasksText: `${JSON.stringify(
				{
					version: 2,
					tasks: [{ taskId: "t-main", target: "w1", state: "active", text: "主账本正文（真相源）" }],
				},
				null,
				2,
			)}\n`,
			assignedText: `${JSON.stringify(
				{
					version: 1,
					tasks: [
						{ taskId: "t-main", target: "w1", state: "active", text: "旧包残留正文" },
						{ taskId: "t-legacy-only", target: "w1", state: "active", text: "旧包独有工单" },
						{ taskId: "t-bad-target", state: "active", text: "旧包缺 target" },
					],
				},
				null,
				2,
			)}\n`,
		});
		assert(!both.rackText.startsWith(both.prefix), `两者同存 rack 侧不得报坏：${both.rackText}`);
		assert(both.rackText.includes("- t-main [active]"), `两者同存 rack 侧必须列出主账本工单：${both.rackText}`);
		assert(both.rackText.includes("- t-legacy-only [active]"), `两者同存 rack 侧必须列出旧包独有工单：${both.rackText}`);
		assert(
			both.rackText.includes("未能完整合并") && both.rackText.includes("t-bad-target"),
			`两者同存 rack 侧仍须给旧包非法行诊断：${both.rackText}`,
		);
		assert(both.bossRes.isError !== true, `两者同存前台 get_task 不得失败：${JSON.stringify(both.bossRes)}`);
		assert(
			both.bossRes.content[0].text.includes("t-main") && both.bossRes.content[0].text.includes("t-legacy-only"),
			`两者同存前台必须同时列出主账本与旧包独有工单：${both.bossRes.content[0].text}`,
		);
		const bothFaults = both.warnings.filter((message) => message.includes("assigned-tasks.json"));
		assert(
			bothFaults.length === 1 && bothFaults[0].includes("t-bad-target"),
			`两者同存前台仍须对旧包非法行告警一次：${JSON.stringify(both.warnings)}`,
		);
		// 旧包独有行必须在两侧回执内（v2 真相源的覆盖优先级由 E7/E8 的写盘用例保证，这里只锁读取可见性）。
		assert(both.rackText.includes("t-legacy-only"), `旧包独有行必须在 rack 回执内：${both.rackText}`);
	},
);

await check(
	"task-ledger-persist/G2-损坏账本必须显式标注：冷态不冒充空闲、热态标旧快照、曾读空不误报冷启动、修复后退回正常块且 get_task 仍可辨认",
	async () => {
		const fixture = freshProject("ledger-corrupt-hint");
		buildTeam(fixture);
		const bossId = "t-boss-root";
		const memberId = "t-w1-live";
		const seedTwo = () =>
			seedLedger(fixture.paths, [
				{
					taskId: bossId,
					target: "boss",
					assigner: "boss",
					assignerLabel: "boss",
					text: "根任务：清点仓库",
					state: "active",
					reportPath: reportFile(fixture.paths, bossId),
					createdAt: 1,
				},
				{
					taskId: memberId,
					target: "w1",
					assigner: "boss",
					assignerLabel: "boss",
					text: "成员工单：核对账本",
					state: "active",
					reportPath: reportFile(fixture.paths, memberId),
					createdAt: 2,
				},
			]);
		seedTwo();
		const rb = new StewardRuntime({ cwd: fixture.dir, sessionId: "sess-corrupt-hot", deliverToBoss: () => {} });
		stubPool(rb);
		try {
			const before = rb.stewardState();
			assert(before?.state.includes("[TASKS"), "正常态应带任务区");
			assert(!before.state.includes("账本损坏") && !before.state.includes("ledger=corrupt"), "正常态不得出现损坏标注");
			assert(rb.memberContextOf("w1")?.state.includes("成员工单：核对账本"), "正常态成员块应带工单");
			writeFileSync(fixture.paths.tasks, "");
			const hot = rb.stewardState();
			assert(hot?.state.includes("ledger=corrupt"), `热态 header 必须标注：${hot?.state.split("\n")[0]}`);
			assert(hot.state.includes("任务账本损坏") && hot.state.includes("旧快照"), "热态必须说明是旧快照");
			assert(!hot.state.includes("暂时无任务"), "热态不得冒充空闲");
			assert(!/\[STEWARD ACTIVE[^\]]*\btasks=\d/.test(hot.state), "故障态 boss header 不得给不可靠的任务计数");
			const hotMember = rb.memberContextOf("w1");
			assert(hotMember?.state.includes("ledger=corrupt"), "成员块 header 必须标注");
			assert(!/\[TASKS[^\]]*\bactive=\d/.test(hotMember.state), "故障态成员 header 不得给不可靠的计数");
			assert(hotMember.state.includes("旧快照") && !hotMember.state.includes("暂时无任务"), "成员块热态必须标旧快照");
			let pushed;
			rb.pool.setContext = async (name, ctx) => {
				pushed = { name, ctx };
			};
			await rb.syncMemberContext("w1");
			assert(pushed?.name === "w1" && pushed.ctx?.state.includes("ledger=corrupt"), "rack setContext 必须拿到标注块");
			assert(rb.getTaskText({ taskId: bossId }).includes("任务账本损坏"), "get_task 仍须明确区分损坏");
			const again = rb.stewardState();
			assert(again?.scope === hot.scope, "连续故障 scope 必须稳定");
			assert(again.state === hot.state, "连续故障 state 必须稳定");
			assert(readFileSync(fixture.paths.tasks).length === 0, "展示损坏不得改动账本原文件");
			// 正常 finish 后：根单已结清、账本只剩成员工单 → 收尾块；随后读坏不得被收尾早退遮蔽。
			seedLedger(fixture.paths, [
				{
					taskId: memberId,
					target: "w1",
					assigner: "boss",
					assignerLabel: "boss",
					text: "成员工单：核对账本",
					state: "active",
					reportPath: reportFile(fixture.paths, memberId),
					createdAt: 2,
				},
			]);
			rb.finish();
			assert(rb.stewardState()?.state.includes("WRAPPING UP"), "前置：正常 finish 后应进入收尾块");
			writeFileSync(fixture.paths.tasks, "");
			const finishedFault = rb.stewardState();
			assert(finishedFault?.state.includes("ledger=corrupt"), "finish 后读坏也必须标注");
			assert(finishedFault.state.includes("任务账本损坏") && !finishedFault.state.includes("WRAPPING UP"), "收尾早退不得遮蔽损坏告警");
			assert(finishedFault.state.includes("上一次成功读取时账本还是空的") || finishedFault.state.includes("旧快照"), "收尾后读坏需给出明确旧态提示");
			seedTwo();
			const repaired = rb.stewardState();
			assert(!repaired?.state.includes("账本损坏") && !repaired.state.includes("ledger=corrupt"), "修复后必须清提示");
			assert(!rb.memberContextOf("w1")?.state.includes("ledger=corrupt"), "修复后成员块必须清提示");
			assert(!rb.getTaskText({ taskId: bossId }).includes("任务账本损坏"), "修复后 get_task 回到正常正文");
		} finally {
			await rb.stopAndWait();
			rb.stop();
		}
		const emptyFixture = freshProject("ledger-corrupt-hot-empty");
		buildTeam(emptyFixture);
		const re = new StewardRuntime({ cwd: emptyFixture.dir, sessionId: "sess-corrupt-hot-empty", deliverToBoss: () => {} });
		stubPool(re);
		try {
			const baseline = re.stewardState();
			assert(baseline !== undefined, "前置：空账本应能正常出块");
			writeFileSync(emptyFixture.paths.tasks, "");
			const hotEmpty = re.stewardState();
			assert(hotEmpty?.state.includes("ledger=corrupt"), "曾读空/热态也必须标注");
			assert(hotEmpty.state.includes("上一次成功读取时账本还是空的") && !hotEmpty.state.includes("无法读取任务列表"), "曾读空不得误报冷启动");
			assert(!hotEmpty.state.includes("暂时无任务"), "曾读空不得冒充空闲");
			assert(!/\[STEWARD ACTIVE[^\]]*\btasks=\d/.test(hotEmpty.state), "曾读空 boss header 不得给 0 计数");
			const hotEmptyMember = re.memberContextOf("w1");
			assert(hotEmptyMember?.state.includes("上一次成功读取时尚无任务"), "成员块曾读空不得误报冷启动");
			assert(!/\[TASKS[^\]]*\bactive=\d/.test(hotEmptyMember.state), "成员块曾读空不得给 0 计数");
			rmSync(emptyFixture.paths.tasks, { force: true });
			assert(!re.stewardState()?.state.includes("账本损坏"), "修复后 boss 块清提示");
			assert(re.memberContextOf("w1")?.state.includes("暂时无任务"), "修复后成员块恢复空闲提示");
		} finally {
			await re.stopAndWait();
			re.stop();
		}
		const coldFixture = freshProject("ledger-corrupt-cold");
		buildTeam(coldFixture);
		writeFileSync(coldFixture.paths.tasks, "");
		const rc = new StewardRuntime({ cwd: coldFixture.dir, sessionId: "sess-corrupt-cold", deliverToBoss: () => {} });
		stubPool(rc);
		try {
			const state = rc.stewardState();
			assert(state?.state.includes("ledger=corrupt"), "冷态 header 必须标注");
			assert(state.state.includes("任务账本损坏") && state.state.includes("不宣称空闲或零任务"), "冷态必须明确不可读");
			assert(!state.state.includes("暂时无任务"), "冷态不得冒充空闲");
			const member = rc.memberContextOf("w1");
			assert(member?.state.includes("ledger=corrupt") && member.state.includes("无法读取任何任务"), "冷态成员块必须明确不可读");
			assert(!member.state.includes("暂时无任务"), "冷态成员块不得冒充空闲");
		} finally {
			await rc.stopAndWait();
			rc.stop();
		}
	},
);

await check(
	"task-ledger-persist/F7-主账本坏 + 旧包有效：仍以主账本为准整份报坏（旧包容错不得掩盖主格式损坏）",
	async () => {
		const side = await readLedgerOnBothSides("roles-broken-main", {
			tasksText: `{ "version": 2, "tasks": [ { "taskId": "t-main", "target": "w1", } ] }\n`,
			assignedText: `${JSON.stringify(
				{ version: 1, tasks: [{ taskId: "t-legacy-ok", target: "w1", state: "active", text: "旧包有效工单" }] },
				null,
				2,
			)}\n`,
		});
		// 主账本坏 JSON → 两侧都必须整份报坏并点名原因；旧包有效行不得把损坏盖成「可用」。
		assert(
			side.warnings.some((message) => message.includes("任务账本损坏") && message.includes("JSON 解析失败")),
			`前台必须报主账本坏 JSON：${JSON.stringify(side.warnings)}`,
		);
		assert(side.bossRes.isError === true, `前台 boss get_task 必须标失败：${JSON.stringify(side.bossRes)}`);
		assert(
			side.rackText.startsWith(side.prefix) && side.rackText.includes("JSON 解析失败"),
			`rack 侧必须对主账本坏 JSON 整份报坏：${side.rackText}`,
		);
	},
);

// ------------------- M. 旧包复活边界：已迁移的有效单被删后，保留的旧包不得把它复活

/** 读 v2 账本头（含 `legacyMigrated` 已迁移名单）。 */
function ledgerHeader(paths) {
	return JSON.parse(readFileSync(paths.tasks, "utf8"));
}

await check(
	"task-ledger-persist/M1-复活边界：A 迁入 v2 后被结单移除，重启再读不得从保留旧包复活 A，旧包字节保留",
	async () => {
		const fixture = freshProject("legacy-no-resurrect");
		const paths = fixture.paths;
		// 旧包：有效单 t-a + 非法行（缺 taskId）——非法行让旧包被保留，A 的残留行才有复活机会。
		writeFileSync(
			paths.assignedTasks,
			JSON.stringify({ version: 1, tasks: [ledgerRecord(paths, "t-a"), { target: "w1", text: "非法行" }] }),
		);
		writeFileSync(paths.tasks, JSON.stringify({ version: 2, tasks: [] }));
		const before = sha256(paths.assignedTasks);
		const faults = [];
		const first = readTaskLedger(paths, { onLegacyFault: (m) => faults.push(m) });
		assert(first.has("t-a"), "前置：A 必须能从旧包迁入");
		writeTaskLedger(paths, first, { onLegacyFault: (m) => faults.push(m) });
		assert(existsSync(paths.assignedTasks), "含非法行的旧包必须保留");
		assert(sha256(paths.assignedTasks) === before, "保留的旧包字节不得被改写");
		assert(ledgerHeader(paths).legacyMigrated?.includes("t-a"), "迁移事实必须落盘进 v2 头");
		// A 被 finish_task 结单：从 v2 移除（重启模拟）
		const finished = new Map(first);
		finished.delete("t-a");
		writeTaskLedger(paths, finished, { onLegacyFault: (m) => faults.push(m) });
		assert(!ledgerHeader(paths).tasks.some((rec) => rec.taskId === "t-a"), "前置：结单后 v2 里不该再有 A");
		const restart = readTaskLedger(paths, { onLegacyFault: (m) => faults.push(m) });
		assert(!restart.has("t-a"), `已结单的 A 不得被保留旧包复活：${JSON.stringify([...restart.keys()])}`);
		assert(sha256(paths.assignedTasks) === before, "重启读不得改写保留的旧包");
	},
);

await check(
	"task-ledger-persist/M2-修好旧包后再读：去掉非法行后旧包可正常解析，已结单的 A 仍不复活，随后清理旧包",
	async () => {
		const fixture = freshProject("legacy-fixed-pack");
		const paths = fixture.paths;
		writeFileSync(
			paths.assignedTasks,
			JSON.stringify({ version: 1, tasks: [ledgerRecord(paths, "t-a"), { target: "w1", text: "非法行" }] }),
		);
		writeFileSync(paths.tasks, JSON.stringify({ version: 2, tasks: [] }));
		const first = readTaskLedger(paths);
		writeTaskLedger(paths, first);
		const finished = new Map(first);
		finished.delete("t-a");
		writeTaskLedger(paths, finished);
		// 人手工把旧包修好（只剩合法行 t-a），再读：旧包解析成功也不许复活已结单的 A。
		writeFileSync(paths.assignedTasks, JSON.stringify({ version: 1, tasks: [ledgerRecord(paths, "t-a")] }));
		const faults = [];
		const repaired = readTaskLedger(paths, { onLegacyFault: (m) => faults.push(m) });
		assert(!repaired.has("t-a"), `修好旧包后 A 仍不得复活：${JSON.stringify([...repaired.keys()])}`);
		assert(faults.length === 0, `修好的旧包不得再告警：${JSON.stringify(faults)}`);
		writeTaskLedger(paths, repaired, { onLegacyFault: (m) => faults.push(m) });
		assert(!existsSync(paths.assignedTasks), "解析成功且每条都已迁移的旧包应在写盘后被清理");
		assert(!ledgerHeader(paths).tasks.some((rec) => rec.taskId === "t-a"), "清理旧包不得把 A 写回 v2");
	},
);

await check(
	"task-ledger-persist/M3-未迁入行仍迁入：旧包里的新增行照常合并，之后被删也不再复活",
	async () => {
		const fixture = freshProject("legacy-late-arrival");
		const paths = fixture.paths;
		writeFileSync(
			paths.assignedTasks,
			JSON.stringify({ version: 1, tasks: [ledgerRecord(paths, "t-a"), { target: "w1", text: "非法行" }] }),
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
			JSON.stringify({ version: 1, tasks: [ledgerRecord(paths, "t-a"), ledgerRecord(paths, "t-late"), { target: "w1" }] }),
		);
		const second = readTaskLedger(paths);
		assert(second.has("t-late"), `从未迁入的行必须照常迁入：${JSON.stringify([...second.keys()])}`);
		assert(!second.has("t-a"), "已结单的 A 不得借新行一起复活");
		writeTaskLedger(paths, second);
		assert(ledgerHeader(paths).legacyMigrated?.includes("t-late"), "新迁入行必须记入已迁移名单");
		const dropped = new Map(second);
		dropped.delete("t-late");
		writeTaskLedger(paths, dropped);
		const restart = readTaskLedger(paths);
		assert(!restart.has("t-late"), `后迁入又被删的行同样不得复活：${JSON.stringify([...restart.keys()])}`);
	},
);

await check(
	"task-ledger-persist/M4-写侧指纹门禁：读后被改动的旧包不清理、给诊断，v2 仍先落盘",
	async () => {
		const fixture = freshProject("legacy-fingerprint");
		const paths = fixture.paths;
		writeFileSync(paths.assignedTasks, JSON.stringify({ version: 1, tasks: [ledgerRecord(paths, "t-a")] }));
		const faults = [];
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
			JSON.stringify({ version: 1, tasks: [ledgerRecord(paths, "t-a"), ledgerRecord(paths, "t-other")] }),
		);
		const changedBytes = sha256(paths.assignedTasks);
		writeTaskLedger(paths, read.tasks, {
			...(legacyRead ? { legacyRead } : {}),
			onLegacyFault: (m) => faults.push(m),
		});
		assert(existsSync(paths.assignedTasks), "读后被改动的旧包不得删除");
		assert(sha256(paths.assignedTasks) === changedBytes, "保留的旧包字节不得改动");
		assert(
			faults.some((m) => m.includes("在本次读取后被改动")),
			`必须给出「旧包被改动」诊断：${JSON.stringify(faults)}`,
		);
		assert(ledgerHeader(paths).tasks.some((rec) => rec.taskId === "t-a"), "v2 必须先落盘（dirty 改动不能因旧包被改而丢）");
	},
);

await check(
	"task-ledger-persist/M5-关闭期第二道门禁：closing 期不得删保留的旧包、不得落盘，重启后已删单不复活",
	async () => {
		const fixture = freshProject("legacy-closing");
		const paths = fixture.paths;
		writeFileSync(
			paths.assignedTasks,
			JSON.stringify({ version: 1, tasks: [ledgerRecord(paths, "t-a"), { target: "w1", text: "非法行" }] }),
		);
		writeFileSync(paths.tasks, JSON.stringify({ version: 2, tasks: [] }));
		const packBytes = sha256(paths.assignedTasks);
		const store = new TaskStore(paths);
		store.load();
		assert(store.records.has("t-a"), "前置：旧包记录已迁入内存");
		// 关闭期（进程正在退出）的结单只改内存：不落盘，也不许顺手清理旧包。
		const closing = store.mutate(
			(tasks, markDirty) => {
				tasks.delete("t-a");
				markDirty();
			},
			{ closing: true },
		);
		assert(closing.applied, "关闭期变更仍按既有语义返回已应用（仅内存）");
		assert(existsSync(paths.assignedTasks), "关闭期不得删旧包");
		assert(sha256(paths.assignedTasks) === packBytes, "关闭期不得改写旧包字节");
		assert(!ledgerHeader(paths).tasks.some((rec) => rec.taskId === "t-a"), "关闭期不得落盘（v2 保持原样，A 只活在旧包里）");
		const restart = readTaskLedger(paths, { onLegacyFault: () => {} });
		assert(restart.has("t-a"), "前置：关闭期没落盘，重启后 A 仍应从旧包迁回（这是「没提交」而不是「复活」）");
		// 第二次门禁：正常结单走 TaskStore 同锁读改写（带读凭据）落盘后，重启也不得复活。
		const normal = new TaskStore(paths, { onReadFault: () => {} });
		normal.load();
		assert(normal.records.has("t-a"), "前置：重启后 A 必须从旧包迁回内存");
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
		assert(ledgerHeader(paths).legacyMigrated?.includes("t-a"), "正常结单落盘必须把 A 记进已迁移名单");
		const afterRestart = readTaskLedger(paths, { onLegacyFault: () => {} });
		assert(!afterRestart.has("t-a"), `正常落盘结单后不得复活：${JSON.stringify([...afterRestart.keys()])}`);
	},
);

await check(
	"task-ledger-persist/M6-伪造标记：调用方自备 map 首写不得把未迁入的旧行记成已迁移（两侧照常迁入、再写不删）",
	async () => {
		const fixture = freshProject("legacy-forged-marker");
		const paths = fixture.paths;
		writeFileSync(paths.assignedTasks, JSON.stringify({ version: 1, tasks: [ledgerRecord(paths, "t-a")] }));
		writeFileSync(paths.tasks, JSON.stringify({ version: 2, tasks: [] }));
		const packBytes = sha256(paths.assignedTasks);
		const faults = [];
		const selfMade = () => new Map([["t-main", ledgerRecord(paths, "t-main")]]);
		// 调用方自备 map（不含 t-a）、且无读凭据：这张 map 从没合并过旧包。
		writeTaskLedger(paths, selfMade(), { onLegacyFault: (m) => faults.push(m) });
		assert(existsSync(paths.assignedTasks), "没有合并过的旧包，首写就必须保留");
		assert(sha256(paths.assignedTasks) === packBytes, "保留的旧包字节不得改动");
		assert(
			faults.some((m) => m.includes("未进入主账本") && m.includes("t-a")),
			`首写必须点名 t-a 未合并：${JSON.stringify(faults)}`,
		);
		const header = ledgerHeader(paths);
		assert(
			!(header.legacyMigrated ?? []).includes("t-a"),
			`未迁入的行不得被记成已迁移：${JSON.stringify(header.legacyMigrated)}`,
		);
		// 两侧下一次读取：t-a 仍在旧包里、且没被盖过「已迁移」章 → 必须照常迁入可见。
		const sideRead = readTaskLedger(paths, { onLegacyFault: () => {} });
		assert(sideRead.has("t-a"), `前台读必须照常迁入 t-a：${JSON.stringify([...sideRead.keys()])}`);
		const store = new TaskStore(paths, { onReadFault: () => {} });
		store.load();
		assert(store.records.has("t-a"), `扩展侧读必须照常迁入 t-a：${JSON.stringify([...store.records.keys()])}`);
		// 再写一次（同样自备 map、无凭据）：t-a 仍没进主表，旧包必须还在 —— 否则就是丢活。
		writeTaskLedger(paths, selfMade(), { onLegacyFault: (m) => faults.push(m) });
		assert(existsSync(paths.assignedTasks), "第二次写仍不得删掉没合并过的旧包");
		assert(sha256(paths.assignedTasks) === packBytes, "第二次写同样不得改写旧包字节");
		const again = readTaskLedger(paths, { onLegacyFault: () => {} });
		assert(again.has("t-a"), `多次写之后 t-a 仍必须可见：${JSON.stringify([...again.keys()])}`);
	},
);

await check(
	"task-ledger-persist/M7-journal 同锁读写：完整合并后旧包必被清理，同锁删掉的行不复活",
	async () => {
		const journal = await load("workflow/task-journal.js");
		const fixture = freshProject("legacy-journal-chain");
		const paths = fixture.paths;
		// 迁移证据来自主表本身：这一行写盘前就已经在 v2 里（旧包只是残留副本），同锁完整合并后必清理。
		// 无迁移证据的孤儿（v2 里没有、也没有终结历史）不在本条覆盖内 —— 那条是 M7b 的口径（旧包必须保留）。
		const oldRow = ledgerRecord(paths, "t-old");
		writeFileSync(paths.assignedTasks, JSON.stringify({ version: 1, tasks: [oldRow] }));
		writeFileSync(paths.tasks, JSON.stringify({ version: 2, tasks: [oldRow] }));
		// 真实 journal 链（`updateTasks`）：同一把锁内读旧包 → 合并 → 写盘。凭据必须随之交上去，
		// 否则「完整合并」永远清不掉旧包。
		journal.updateTasks(paths, (tasks) => tasks);
		assert(!existsSync(paths.assignedTasks), "完整合并（同锁读改写）后旧包必须被清理");
		assert(readTaskLedger(paths).has("t-old"), "已在主表的旧行写盘后必须仍在 v2");
		assert(ledgerHeader(paths).legacyMigrated?.includes("t-old"), `已在主表的旧行必须记进已迁移名单：${JSON.stringify(ledgerHeader(paths))}`);
		// 停活/结单式整行删除：旧包又被手工放回（含同一条），本锁内读后写删行 —— 不得被旧包复活。
		writeFileSync(paths.assignedTasks, JSON.stringify({ version: 1, tasks: [ledgerRecord(paths, "t-old")] }));
		writeFileSync(
			paths.tasks,
			JSON.stringify({
				version: 2,
				tasks: [
					{
						...ledgerRecord(paths, "t-old"),
						run: { sessionId: "s-legacy", sender: "boss", generation: 1, acceptedAt: 1000 },
					},
				],
			}),
		);
		journal.updateTasks(paths, () => []);
		assert(!ledgerHeader(paths).tasks.some((rec) => rec.taskId === "t-old"), "同锁删行必须真落盘");
		assert(!existsSync(paths.assignedTasks), "已迁移行的故意删除不阻挡旧包清理");
		const restart = readTaskLedger(paths, { onLegacyFault: () => {} });
		assert(!restart.has("t-old"), `同锁链路删掉的行不得被旧包复活：${JSON.stringify([...restart.keys()])}`);
	},
);

await check(
	"task-ledger-persist/M7b-journal 同锁读写：无迁移证据的孤儿行不被盖章、旧包保留、行仍可见（名单不扩）",
	async () => {
		const journal = await load("workflow/task-journal.js");
		const fixture = freshProject("legacy-journal-orphan");
		const paths = fixture.paths;
		// 旧包有 t-orphan，v2 是空表、没有 legacyMigrated，结单历史也认不出它：没有任何迁移证据。
		writeFileSync(paths.assignedTasks, JSON.stringify({ version: 1, tasks: [ledgerRecord(paths, "t-orphan")] }));
		writeFileSync(paths.tasks, JSON.stringify({ version: 2, tasks: [] }));
		const packBytes = readFileSync(paths.assignedTasks);
		// 真实 journal 链（`updateTasks`）：同一把锁内读旧包 → 合并 → 写盘。读侧判出的无凭据名单必须随凭据一起
		// 交回写侧（`39ebf0b` 透传 `state.legacyUnverified`），否则这里首写就会盖章 + 删包。
		journal.updateTasks(paths, (tasks) => tasks);
		const header = ledgerHeader(paths);
		assert(existsSync(paths.assignedTasks), "无迁移证据的孤儿必须保留旧包（它是唯一的修复依据）");
		assert(packBytes.equals(readFileSync(paths.assignedTasks)), "保留的旧包字节必须逐字节不变");
		assert(
			!(header.legacyMigrated ?? []).includes("t-orphan"),
			`无凭据孤儿不得进已迁移名单：${JSON.stringify(header.legacyMigrated)}`,
		);
		assert(
			(header.legacyUnverified ?? []).includes("t-orphan"),
			`无凭据孤儿必须落进 legacyUnverified：${JSON.stringify(header.legacyUnverified)}`,
		);
		assert(readTaskLedger(paths).has("t-orphan"), "孤儿行必须照常可见（只补回不隐去）");
		// 再写一轮：名单不许靠「上一轮自己写进头的 unverified」翻转成已迁移（不扩名单、不再删包）。
		journal.updateTasks(paths, (tasks) => tasks);
		const header2 = ledgerHeader(paths);
		assert(existsSync(paths.assignedTasks), "第二轮同锁写盘后旧包仍必须保留");
		assert(
			!(header2.legacyMigrated ?? []).includes("t-orphan"),
			`第二轮也不得给无凭据孤儿盖章：${JSON.stringify(header2.legacyMigrated)}`,
		);
		const restart = readTaskLedger(paths, { onLegacyFault: () => {} });
		assert(restart.has("t-orphan"), `重启后孤儿仍须可见：${JSON.stringify([...restart.keys()])}`);
		assert(existsSync(paths.assignedTasks), "重启读不得清理无凭据孤儿的旧包");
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
		});
		// 结单语义 = 历史留痕 + 从主表移出（走结单/停活那条整行删除路径，`finish_task` 就是它）：
		// 只写历史不移出的话它仍是「还在跑的无凭据孤儿」，旧包必须继续留着。
		let credential;
		const ledger = readTaskLedgerState(paths, { onLegacyRead: (read) => (credential = read) }).tasks;
		ledger.delete("t-orphan");
		writeTaskLedger(paths, ledger, {
			...(credential ? { legacyRead: credential } : {}),
			legacyMigrated: ledgerHeader(paths).legacyMigrated ?? [],
			legacyUnverified: ledgerHeader(paths).legacyUnverified ?? [],
		});
		assert(ledgerHeader(paths).tasks.every((rec) => rec.taskId !== "t-orphan"), "前缀：结单后主表里不该再有 t-orphan");
		// 升格发生在**读**侧：主表里已经没有这行、历史又认出「迁入过且已终结」才转成已记账。
		// 结单那一写本身仍然带着上一轮的 legacyUnverified，所以旧包这时还得留着。
		assert(existsSync(paths.assignedTasks), "结单那一次写盘还带着旧的 legacyUnverified，旧包应保留到读侧升格");
		const promoted = readTaskLedgerState(paths, { onLegacyRead: (read) => (credential = read) });
		assert(!promoted.tasks.has("t-orphan"), `升格后孤儿必须被隐去：${JSON.stringify([...promoted.tasks.keys()])}`);
		assert(promoted.legacyMigrated.includes("t-orphan"), `升格后必须记进已迁移名单：${JSON.stringify(promoted.legacyMigrated)}`);
		assert(!promoted.legacyUnverified.includes("t-orphan"), `升格后不得再留在无凭据名单：${JSON.stringify(promoted.legacyUnverified)}`);
		writeTaskLedger(paths, promoted.tasks, {
			...(credential ? { legacyRead: credential } : {}),
			legacyMigrated: promoted.legacyMigrated,
			legacyUnverified: promoted.legacyUnverified,
		});
		assert(!existsSync(paths.assignedTasks), "拿到终结证据后旧包必须被清理");
		assert(
			(ledgerHeader(paths).legacyMigrated ?? []).includes("t-orphan"),
			`拿到终结证据后必须记进已迁移名单：${JSON.stringify(ledgerHeader(paths).legacyMigrated)}`,
		);
	},
);

await check(
	"task-ledger-persist/M8-指纹字节级：解码字符串相同但字节不同的旧包也必须算「被改动」（不得清理）",
	async () => {
		const fixture = freshProject("legacy-fingerprint-bytes");
		const paths = fixture.paths;
		// 两份字节不同、但 `utf8` 解码后完全相同且都是合法 JSON 的旧包：非法字节 0xFF 与替换字符 U+FFFD。
		const packA = Buffer.concat([
			Buffer.from(`{"version":1,"tasks":[{"taskId":"t-a","target":"w1","text":"`),
			Buffer.from([0xff]),
			Buffer.from(`"}]}`),
		]);
		const packB = Buffer.from(`{"version":1,"tasks":[{"taskId":"t-a","target":"w1","text":"\ufffd"}]}`);
		assert(packA.toString("utf8") === packB.toString("utf8"), "前置：两份字节必须解码成同一个字符串（否则字节门禁没必要）");
		writeFileSync(paths.assignedTasks, packA);
		const faults = [];
		let legacyRead;
		const read = readTaskLedgerState(paths, {
			onLegacyFault: (m) => faults.push(m),
			onLegacyRead: (result) => {
				legacyRead = result;
			},
		});
		assert(read.tasks.has("t-a"), "前置：合法旧包必须能读进来");
		// 读完后字节被换（解码字符串不变）：这是「被改动」，不是同一份文件。
		writeFileSync(paths.assignedTasks, packB);
		writeTaskLedger(paths, read.tasks, {
			...(legacyRead ? { legacyRead } : {}),
			legacyMigrated: read.legacyMigrated,
			onLegacyFault: (m) => faults.push(m),
		});
		assert(existsSync(paths.assignedTasks), "字节被换过的旧包不得清理（字符串指纹会把它误判成同一份）");
		assert(sha256(paths.assignedTasks) === createHash("sha256").update(packB).digest("hex"), "保留的旧包字节不得改动");
		assert(faults.some((m) => m.includes("在本次读取后被改动")), `必须给「旧包被改动」诊断：${JSON.stringify(faults)}`);
	},
);

await check(
	"task-ledger-persist/M9-升级首读不复活：旧版本写的 v2 头没有 legacyMigrated 时，结单历史里的旧行首读不得复活",
	async () => {
		const fixture = freshProject("legacy-upgrade-first-read");
		const paths = fixture.paths;
		// 旧版本留下的现场：v2 头没有 legacyMigrated，保留的旧包里既有已结单的 t-done、也有从未迁入的 t-alive。
		writeFileSync(paths.tasks, JSON.stringify({ version: 2, tasks: [] }));
		writeFileSync(
			paths.assignedTasks,
			JSON.stringify({ version: 1, tasks: [ledgerRecord(paths, "t-done"), ledgerRecord(paths, "t-alive")] }),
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
		assert(first.has("t-alive"), `从未迁入的行必须照常迁入：${JSON.stringify([...first.keys()])}`);
		assert(!first.has("t-done"), `已结单的旧行首读不得复活：${JSON.stringify([...first.keys()])}`);
		// 写入后重启：t-done 有终结证据（名单里），t-alive 是无凭据孤儿（可见但不盖章）。
		const store = new TaskStore(paths, { onReadFault: () => {} });
		store.load();
		store.mutate((tasks, markDirty) => {
			const rec = tasks.get("t-alive");
			if (rec) rec.title = "写侧改动";
			markDirty();
		});
		const restart = readTaskLedger(paths, { onLegacyFault: () => {} });
		assert(!restart.has("t-done") && restart.has("t-alive"), `重启后口径必须一致：${JSON.stringify([...restart.keys()])}`);
		assert(ledgerHeader(paths).legacyMigrated?.includes("t-done"), "升级首读认出的已终结行必须记进名单");
		assert(existsSync(paths.assignedTasks), "没有迁移证据的孤儿行不得触发删包（旧包是唯一修复依据）");
		assert(!ledgerHeader(paths).legacyMigrated?.includes("t-alive"), "无凭据孤儿不得被写进已迁移名单");
		assert(ledgerHeader(paths).legacyUnverified?.includes("t-alive"), "无凭据孤儿必须记进无凭据名单（跨重启保持）");
	},
);

/** 铺 500 行「已被压缩裁剪」的结单历史：`t-pruned` 那条已被裁掉，没有任何终结证据。 */
function prunedHistoryRows(count, settledIds = []) {
	const rows = Array.from({ length: count }, (_, index) => ({
		version: 1,
		taskId: `t-h${index}`,
		assigner: "boss",
		assignerLabel: "boss",
		target: "w1",
		targetLabel: "w1",
		department: "研发部",
		text: `历史行 ${index}`,
		outcome: "done",
		finishedAt: 1000 + index,
	}));
	for (const taskId of settledIds) {
		rows.push({
			version: 1,
			taskId,
			assigner: "boss",
			assignerLabel: "boss",
			target: "w1",
			targetLabel: "w1",
			department: "研发部",
			text: "已结单",
			outcome: "done",
			finishedAt: 9000,
		});
	}
	return `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;
}

await check(
	"task-ledger-persist/M10-无凭据孤儿不写 migrated、不删包：v2 头无 legacyMigrated + 旧包 t-pruned + 500 行历史已裁掉它，首读→自身写盘后旧包字节不变、名单不扩、多次写不删，rack 侧可见且不落盘",
	async () => {
		const fixture = freshProject("legacy-unverified-orphan");
		const paths = fixture.paths;
		const prunedId = "t-pruned";
		writeFileSync(paths.tasks, snapshotV2Ledger([]), "utf8");
		writeFileSync(paths.assignedTasks, snapshotLegacyPackage([ledgerRecord(paths, prunedId)]), "utf8");
		writeFileSync(paths.taskHistory, prunedHistoryRows(500), "utf8");
		const packHash = () => createHash("sha256").update(readFileSync(paths.assignedTasks)).digest("hex");
		const before = packHash();
		const faults = [];
		// 首读：孤儿照常可见（P3 保持现状），但不得进已迁移名单。
		const read1 = readTaskLedgerState(paths, { onLegacyFault: () => {} });
		assert(read1.tasks.has(prunedId), `无凭据孤儿必须照常可见：${JSON.stringify([...read1.tasks.keys()])}`);
		assert(
			!read1.legacyMigrated.includes(prunedId),
			`无凭据孤儿不得进已迁移名单：${JSON.stringify(read1.legacyMigrated)}`,
		);
		// 首读→自身写盘（TaskStore 同锁读改写）：旧包字节原样保留、名单不扩写该 id，多次写都不删。
		const store = new TaskStore(paths, { onReadFault: (message) => faults.push(message) });
		store.load();
		for (const round of [1, 2]) {
			const mutation = store.mutate((tasks, markDirty) => {
				const rec = tasks.get(prunedId);
				if (rec) rec.title = `第 ${round} 次写`;
				markDirty();
			});
			assert(mutation.applied === true, `第 ${round} 次写盘必须成功：${JSON.stringify(mutation)}`);
			assert(existsSync(paths.assignedTasks), `第 ${round} 次写盘后旧包必须保留（没有迁移证据就不得删包）`);
			assert(packHash() === before, `第 ${round} 次写盘后旧包字节必须逐字节不变`);
			assert(
				!ledgerHeader(paths).legacyMigrated?.includes(prunedId),
				`第 ${round} 次写盘后名单不得扩写无凭据孤儿：${JSON.stringify(ledgerHeader(paths).legacyMigrated)}`,
			);
		}
		assert(
			readTaskLedger(paths, { onLegacyFault: () => {} }).has(prunedId),
			"多次写盘后孤儿仍须可见（不得在首次写盘后失去修复依据）",
		);
		assert(
			faults.some((message) => message.includes("没有迁移证据") && message.includes(prunedId)),
			`必须给出「没有迁移证据」诊断：${JSON.stringify(faults)}`,
		);
		// rack 侧（只读消费）：同口径可见，且不得落盘/删包。
		const { readDiskTaskLedger } = await load("rack/member-tasks.js");
		const rack = readDiskTaskLedger(paths.root);
		assert(
			rack.ok === true && rack.tasks.some((rec) => rec.taskId === prunedId),
			`rack 侧也必须看到无凭据孤儿：${JSON.stringify(rack)}`,
		);
		assert(existsSync(paths.assignedTasks) && packHash() === before, "rack 只读消费不得落盘/删包");
	},
);

await check(
	"task-ledger-persist/M11-有终结证据时照常删包且不复活：历史里有 t-done 的终结行，首读隐去该行，同锁写盘后旧包清理、重启不复活",
	async () => {
		const fixture = freshProject("legacy-verified-orphan");
		const paths = fixture.paths;
		writeFileSync(paths.tasks, snapshotV2Ledger([]), "utf8");
		writeFileSync(paths.assignedTasks, snapshotLegacyPackage([ledgerRecord(paths, "t-done")]), "utf8");
		writeFileSync(paths.taskHistory, prunedHistoryRows(500, ["t-done"]), "utf8");
		const first = readTaskLedger(paths, { onLegacyFault: () => {} });
		assert(!first.has("t-done"), `有终结证据的旧行首读不得复活：${JSON.stringify([...first.keys()])}`);
		const store = new TaskStore(paths, { onReadFault: () => {} });
		store.load();
		store.mutate((tasks, markDirty) => {
			tasks.set("t-new", { ...ledgerRecord(paths, "t-new"), title: "同锁新单" });
			markDirty();
		});
		assert(!existsSync(paths.assignedTasks), "有终结证据时旧包必须照常清理");
		assert(ledgerHeader(paths).legacyMigrated?.includes("t-done"), "终结证据必须记进已迁移名单");
		const restart = readTaskLedger(paths, { onLegacyFault: () => {} });
		assert(!restart.has("t-done"), `重启后不得复活：${JSON.stringify([...restart.keys()])}`);
	},
);

await check(
	"task-ledger-persist/M12-混合旧包诊断不丢类别：非法行 + 无凭据孤儿同存时，写侧同一条诊断必须同时点名「记录非法」与「没有迁移证据」及旧包路径，旧包字节不变、名单不扩、孤儿两侧仍可见",
	async () => {
		const fixture = freshProject("legacy-mixed-diag");
		const paths = fixture.paths;
		const orphanId = "t-orphan";
		const badId = "t-bad";
		writeFileSync(paths.tasks, snapshotV2Ledger([]), "utf8");
		// 混合旧包：1 条合法但无迁移证据的孤儿 + 1 条缺 target 的非法行。
		writeFileSync(
			paths.assignedTasks,
			snapshotLegacyPackage([ledgerRecord(paths, orphanId), { taskId: badId, state: "active", text: "缺 target 的非法行" }]),
			"utf8",
		);
		writeFileSync(paths.taskHistory, prunedHistoryRows(500), "utf8");
		const packHash = () => createHash("sha256").update(readFileSync(paths.assignedTasks)).digest("hex");
		const before = packHash();
		const faults = [];
		const store = new TaskStore(paths, { onReadFault: (message) => faults.push(message) });
		store.load();
		assert(store.records.has(orphanId), `无凭据孤儿必须照常可见：${JSON.stringify([...store.records.keys()])}`);
		store.mutate((tasks, markDirty) => {
			const rec = tasks.get(orphanId);
			if (rec) rec.title = "混合包写盘";
			markDirty();
		});
		const legacyFaults = faults.filter((message) => message.includes("assigned-tasks.json"));
		assert(legacyFaults.length === 1, `混合旧包只该给一条诊断（两类问题并进同一条）：${JSON.stringify(faults)}`);
		for (const fragment of ["未能完整合并", "记录非法", badId, "没有迁移证据", orphanId, paths.assignedTasks]) {
			assert(legacyFaults[0].includes(fragment), `混合包诊断必须点名「${fragment}」：${legacyFaults[0]}`);
		}
		assert(existsSync(paths.assignedTasks) && packHash() === before, "混合旧包写盘后旧包字节必须逐字节不变");
		assert(
			!ledgerHeader(paths).legacyMigrated?.includes(orphanId),
			`混合旧包写盘后名单不得扩写无凭据孤儿：${JSON.stringify(ledgerHeader(paths).legacyMigrated)}`,
		);
		assert(
			ledgerHeader(paths).legacyUnverified?.includes(orphanId),
			`混合旧包写盘后孤儿必须进无凭据名单：${JSON.stringify(ledgerHeader(paths).legacyUnverified)}`,
		);
		const restart = readTaskLedger(paths, { onLegacyFault: () => {} });
		assert(restart.has(orphanId), `重启后孤儿仍须可见：${JSON.stringify([...restart.keys()])}`);
		const { readDiskTaskLedger } = await load("rack/member-tasks.js");
		const rack = readDiskTaskLedger(paths.root);
		assert(
			rack.ok === true && rack.tasks.some((rec) => rec.taskId === orphanId),
			`rack 侧也必须看到孤儿：${JSON.stringify(rack)}`,
		);
		assert(existsSync(paths.assignedTasks) && packHash() === before, "rack 只读消费不得落盘/删包");
	},
);

await check(
	"task-ledger-persist/M13-首行 BOM 的结单历史仍是终结证据：已结单行不复活、无凭据孤儿照常可见、旧包保留，前台与 rack 同口径",
	async () => {
		const fixture = freshProject("legacy-bom-history");
		const paths = fixture.paths;
		writeFileSync(paths.tasks, snapshotV2Ledger([]), "utf8");
		writeFileSync(paths.assignedTasks, snapshotLegacyPackage([ledgerRecord(paths, "t-done"), ledgerRecord(paths, "t-live")]), "utf8");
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
		assert(!first.has("t-done"), `带 BOM 的首行终结证据必须生效（t-done 不得复活）：${JSON.stringify([...first.keys()])}`);
		assert(first.has("t-live"), `没有终结证据的孤儿必须照常可见：${JSON.stringify([...first.keys()])}`);
		// rack 镜像同口径：不能因为首行 BOM 就把已结单的旧行显示回来。
		const { readDiskTaskLedger } = await load("rack/member-tasks.js");
		const rack = readDiskTaskLedger(paths.root);
		assert(rack.ok === true, `rack 读取必须成功：${JSON.stringify(rack)}`);
		assert(
			!rack.tasks.some((rec) => rec.taskId === "t-done"),
			`rack 侧同样不得复活 t-done：${JSON.stringify(rack.tasks.map((rec) => rec.taskId))}`,
		);
		assert(
			rack.tasks.some((rec) => rec.taskId === "t-live"),
			`rack 侧必须看到无终结证据的 t-live：${JSON.stringify(rack.tasks.map((rec) => rec.taskId))}`,
		);
		// 写盘：t-done 记进已迁移名单；t-live 无证据 → 旧包整份保留且字节不变。
		const store = new TaskStore(paths, { onReadFault: () => {} });
		store.load();
		store.mutate((tasks, markDirty) => {
			const rec = tasks.get("t-live");
			if (rec) rec.title = "BOM 场景写盘";
			markDirty();
		});
		assert(ledgerHeader(paths).legacyMigrated?.includes("t-done"), `t-done 必须记进已迁移名单：${JSON.stringify(ledgerHeader(paths))}`);
		assert(ledgerHeader(paths).legacyUnverified?.includes("t-live"), `t-live 无证据必须进无凭据名单：${JSON.stringify(ledgerHeader(paths))}`);
		assert(existsSync(paths.assignedTasks), "还有无凭据孤儿时旧包必须保留");
		assert(packBytes.equals(readFileSync(paths.assignedTasks)), "保留的旧包字节必须逐字节不变");
		assert(historyBytes.equals(readFileSync(paths.taskHistory)), "只读路径不得改写结单历史一个字节");
		const restart = readTaskLedger(paths, { onLegacyFault: () => {} });
		assert(!restart.has("t-done"), `重启后 t-done 仍不得复活：${JSON.stringify([...restart.keys()])}`);
		assert(restart.has("t-live"), `重启后 t-live 仍须可见：${JSON.stringify([...restart.keys()])}`);
	},
);

// ---------------------------------------------------------------- F8：旧包权威边界（v2 头 legacyMigrated）：同一快照两侧同时断言

/** 按 v2 账本格式铺现场（`legacyMigrated` 缺省为不写）。 */
function snapshotV2Ledger(tasks, migrated) {
	return `${JSON.stringify({ version: 2, tasks, ...(migrated === undefined ? {} : { legacyMigrated: migrated }) }, null, 2)}\n`;
}

/** 按旧 `assigned-tasks.json` 格式铺现场。 */
function snapshotLegacyPackage(tasks) {
	return `${JSON.stringify({ version: 1, tasks }, null, 2)}\n`;
}

/** 起一个真前台读同一份磁盘快照，取「启动告警 + boss get_task 回执 + 运行时」三样。 */
async function openSnapshotFront(dir, sessionId) {
	const warnings = [];
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId,
		deliverToBoss: () => {},
		onWarning: (message) => warnings.push(message),
	});
	stubPool(rt);
	const { createGetTaskTool } = await load("tools/boss/get-task.js");
	const bossRes = await createGetTaskTool(() => rt).execute("snapshot-boss", {}, undefined, undefined, {});
	return { rt, warnings, bossRes, text: bossRes.content[0].text };
}

async function stopSnapshotFront(front) {
	await front.rt.stopAndWait();
	front.rt.stop();
}

await check(
	"task-ledger-persist/F8-旧包权威边界四态：A 已删 / 旧包被修复 / 旧包新增未迁入行 / 同存诊断 —— 每态同时断言前台与 rack，写后再读不复活也不丢未迁入行",
	async () => {
		const fixture = freshProject("legacy-authority");
		buildTeam(fixture);
		const { readMemberTasksFromDisk } = await load("rack/member-tasks.js");
		const rackView = () => readMemberTasksFromDisk(fixture.paths.root, "w1", "worker");

		// 同一磁盘快照的起点：v2 主表只剩 t-live，v2 头已记账 {t-del,t-live}（= 前台 finish 删掉 t-del 后的状态），
		// 旧包里 t-del 与 t-live 都还在（= 没被清掉的保留旧包）。
		const deletedId = "t-del";
		const liveId = "t-live";
		const newId = "t-new";
		const liveTasks = [{ taskId: liveId, target: "w1", state: "active", text: "在活工单" }];
		const legacyPair = [
			{ taskId: deletedId, target: "w1", state: "active", text: "已结单工单的旧包残留" },
			{ taskId: liveId, target: "w1", state: "active", text: "旧包副本" },
		];
		writeFileSync(fixture.paths.tasks, snapshotV2Ledger(liveTasks, [deletedId, liveId]), "utf8");
		writeFileSync(fixture.paths.assignedTasks, snapshotLegacyPackage(legacyPair), "utf8");

		// ---- 态①：A(t-del) 已删除、旧包仍保留 → 前台不列、rack 不得复活。
		const front1 = await openSnapshotFront(fixture.dir, "sess-auth-1");
		assert(
			!front1.text.includes(deletedId),
			`态① 前台不得列出已结单的 t-del：${front1.text}`,
		);
		assert(front1.text.includes(liveId), `态① 前台必须列出在活工单：${front1.text}`);
		const rack1 = rackView();
		assert(rack1.includes(liveId), `态① rack 必须列出在活工单：${rack1}`);
		assert(
			!rack1.includes(deletedId),
			`态① rack 侧不得从保留旧包复活已删除的 t-del：${rack1}`,
		);
		await stopSnapshotFront(front1);

		// ---- 态②：旧包读到一半坏掉（用户修好后）再读 → 只报一次读不出来，修好后两侧仍不复活 t-del。
		writeFileSync(fixture.paths.assignedTasks, '{ "version": 1, "tasks": [ { "taskId": "t-del", "tar', "utf8");
		const front2a = await openSnapshotFront(fixture.dir, "sess-auth-2a");
		assert(
			front2a.warnings.some((message) => message.includes("assigned-tasks.json") && message.includes("读不出来")),
			`态② 旧包坏掉必须报「读不出来」诊断：${JSON.stringify(front2a.warnings)}`,
		);
		assert(!front2a.text.includes(deletedId), `态② 旧包坏掉时前台也不得列出 t-del：${front2a.text}`);
		const rack2a = rackView();
		assert(!rack2a.includes(deletedId), `态② 旧包坏掉时 rack 也不得列出 t-del：${rack2a}`);
		assert(
			rack2a.includes("[LEDGER DIAGNOSTICS]") && rack2a.includes("读不出来"),
			`态② rack 侧仍须给旧包坏掉诊断：${rack2a}`,
		);
		await stopSnapshotFront(front2a);

		writeFileSync(fixture.paths.assignedTasks, snapshotLegacyPackage(legacyPair), "utf8");
		const front2b = await openSnapshotFront(fixture.dir, "sess-auth-2b");
		assert(
			front2b.warnings.every((message) => !message.includes("读不出来")),
			`态② 旧包修好后不得再报读不出来：${JSON.stringify(front2b.warnings)}`,
		);
		assert(!front2b.text.includes(deletedId), `态② 旧包修好后前台仍不得列出 t-del：${front2b.text}`);
		const rack2b = rackView();
		assert(!rack2b.includes(deletedId), `态② 旧包修好后 rack 仍不得复活 t-del：${rack2b}`);
		assert(rack2b.includes(liveId), `态② 旧包修好后 rack 仍须列出在活工单：${rack2b}`);
		await stopSnapshotFront(front2b);

		// ---- 态③：旧包新增一条「从未迁入」的 t-new → 两侧都必须迁入（旧包只补名单之外的行）。
		writeFileSync(
			fixture.paths.assignedTasks,
			snapshotLegacyPackage([...legacyPair, { taskId: newId, target: "w1", state: "active", text: "未迁入新行" }]),
			"utf8",
		);
		const front3 = await openSnapshotFront(fixture.dir, "sess-auth-3");
		assert(front3.text.includes(newId), `态③ 前台必须迁入未记账的 t-new：${front3.text}`);
		assert(!front3.text.includes(deletedId), `态③ 前台仍不得列出 t-del：${front3.text}`);
		const rack3 = rackView();
		assert(rack3.includes(newId), `态③ rack 必须迁入未记账的 t-new：${rack3}`);
		assert(!rack3.includes(deletedId), `态③ rack 仍不得复活 t-del：${rack3}`);
		await stopSnapshotFront(front3);

		// ---- 态④：主格式与旧包同存且旧包有非法行 → 有效行两侧可见 + 各一次诊断，t-del 仍不复活。
		writeFileSync(
			fixture.paths.assignedTasks,
			snapshotLegacyPackage([
				...legacyPair,
				{ taskId: newId, target: "w1", state: "active", text: "未迁入新行" },
				{ taskId: "t-bad", state: "active", text: "缺 target 的非法行" },
			]),
			"utf8",
		);
		const front4 = await openSnapshotFront(fixture.dir, "sess-auth-4");
		assert(front4.text.includes(newId), `态④ 前台必须列出有效行 t-new：${front4.text}`);
		assert(!front4.text.includes(deletedId), `态④ 前台仍不得列出 t-del：${front4.text}`);
		const legacyFaults = front4.warnings.filter((message) => message.includes("assigned-tasks.json"));
		assert(
			legacyFaults.length === 1 && legacyFaults[0].includes("t-bad"),
			`态④ 前台对旧包非法行必须点名且只告警一次：${JSON.stringify(front4.warnings)}`,
		);
		const rack4 = rackView();
		assert(rack4.includes(newId), `态④ rack 必须列出有效行 t-new：${rack4}`);
		assert(!rack4.includes(deletedId), `态④ rack 仍不得复活 t-del：${rack4}`);
		assert(
			rack4.includes("未能完整合并") && rack4.includes("t-bad"),
			`态④ rack 侧仍须给旧包非法行诊断：${rack4}`,
		);

		// ---- 写侧之后再读（模拟重启）：前台写盘（含已迁移名单）后再被手工放回同一份旧包，
		// 重启后的前台与 rack 都必须「不复活 t-del、不丢刚迁入的 t-new」。
		const mutation = front4.rt.taskStore.mutate((tasks, markDirty) => {
			const live = tasks.get(liveId);
			if (live) live.title = "写侧改动";
			markDirty();
		});
		assert(mutation.applied === true, `态④ 写侧必须落盘成功：${JSON.stringify(mutation)}`);
		const written = JSON.parse(readFileSync(fixture.paths.tasks, "utf8"));
		assert(
			Array.isArray(written.legacyMigrated) && written.legacyMigrated.includes(deletedId),
			`写侧必须把有证据的已删单 t-del 落进名单（t-new 没有迁移证据不得盖章）：${JSON.stringify(written.legacyMigrated)}`,
		);
		assert(
			Array.isArray(written.legacyUnverified) && written.legacyUnverified.includes(newId),
			`没有迁移证据的 t-new 必须记进无凭据名单：${JSON.stringify(written.legacyUnverified)}`,
		);
		assert(!written.legacyMigrated?.includes(newId), `无凭据孤儿不得进已迁移名单：${JSON.stringify(written.legacyMigrated)}`);
		await stopSnapshotFront(front4);

		// 手工把旧包放回（模拟「旧包没清掉/被恢复」）：已迁移名单里的 t-del 仍不得复活。
		writeFileSync(fixture.paths.assignedTasks, snapshotLegacyPackage([...legacyPair, { taskId: newId, target: "w1", state: "active", text: "未迁入新行" }]), "utf8");
		const front5 = await openSnapshotFront(fixture.dir, "sess-auth-5");
		assert(!front5.text.includes(deletedId), `重启后前台不得复活 t-del：${front5.text}`);
		assert(front5.text.includes(newId), `重启后前台不得丢掉 t-new：${front5.text}`);
		const rack5 = rackView();
		assert(!rack5.includes(deletedId), `重启后 rack 不得复活 t-del：${rack5}`);
		assert(rack5.includes(newId), `重启后 rack 不得丢掉 t-new：${rack5}`);
		await stopSnapshotFront(front5);
	},
);

// ---------------------------------------------------------------- G1-G3：v1 主快照 tasks.json 的 state 口径（与 v2 主账本、旧包两种来源分开断言）

/** 按 v1 旧运行快照格式铺现场（无 `assigned-tasks.json`：只考验主快照，不与旧包场景混淆）。 */
function snapshotV1Ledger(tasks) {
	return `${JSON.stringify({ version: 1, tasks }, null, 2)}\n`;
}

await check(
	"task-ledger-persist/G1-v1 主快照带合法 state（active/queued/pending_review）：两侧必须同口径照旧保留，不得被归一成 active",
	async () => {
		const side = await readLedgerOnBothSides("v1-legal-states", {
			tasksText: snapshotV1Ledger([
				{ taskId: "t-v1-active", target: "w1", state: "active", text: "在跑" },
				{ taskId: "t-v1-queued", target: "w1", state: "queued", text: "排队" },
				{ taskId: "t-v1-review", target: "w1", state: "pending_review", text: "待验收" },
			]),
		});
		assert(!side.rackText.startsWith(side.prefix), `G1 v1 合法 state 不得报坏：${side.rackText}`);
		assert(side.rackText.includes("- t-v1-queued [queued]"), `G1 rack 必须照旧保留 queued：${side.rackText}`);
		assert(side.rackText.includes("- t-v1-review [pending_review]"), `G1 rack 必须照旧保留 pending_review：${side.rackText}`);
		assert(
			side.warnings.every((message) => !message.includes("tasks.json")),
			`G1 合法 v1 快照不得有诊断告警：${JSON.stringify(side.warnings)}`,
		);
		assert(side.warnings.length === 0, `G1 合法 v1 快照不得有告警：${JSON.stringify(side.warnings)}`);
		// 前台：v1 快照的 queued / pending_review 必须与 rack 同口径出现（不得被 lift 成 active）。
		assert(
			side.bossRes.content[0].text.includes("t-v1-queued") && side.bossRes.content[0].text.includes("[queued]"),
			`G1 前台必须照旧保留 queued：[${side.bossRes.content[0].text}]`,
		);
		assert(
			side.bossRes.content[0].text.includes("t-v1-review") && side.bossRes.content[0].text.includes("[pending_review]"),
			`G1 前台必须照旧保留 pending_review：[${side.bossRes.content[0].text}]`,
		);
		assert(side.bossRes.isError !== true, `G1 前台不得报坏：${JSON.stringify(side.bossRes)}`);
	},
);

await check(
	"task-ledger-persist/G2-v1 主快照单条 state 非法：按迁移兼容逐行容错（跳过该行 + 一次诊断），不得整份报坏、不得把该行当 active",
	async () => {
		const side = await readLedgerOnBothSides("v1-bad-state", {
			tasksText: snapshotV1Ledger([
				{ taskId: "t-v1-good", target: "w1", state: "active", text: "好的行" },
				{ taskId: "t-v1-bad", target: "w1", state: "donee", text: "手改坏状态" },
				{ taskId: "t-v1-num", target: "w1", state: 3, text: "状态写成数字" },
			]),
		});
		assert(!side.rackText.startsWith(side.prefix), `G2 v1 单条非法 state 不得整份报坏：${side.rackText}`);
		assert(side.rackText.includes("- t-v1-good [active]"), `G2 rack 必须照常列出合法行：${side.rackText}`);
		assert(!side.rackText.includes("- t-v1-bad ["), `G2 rack 不得把非法 state 行当 active 列出：${side.rackText}`);
		assert(!side.rackText.includes("- t-v1-num ["), `G2 rack 不得把非字符串 state 行列出：${side.rackText}`);
		assert(
			side.rackText.includes("2 条记录") && side.rackText.includes("t-v1-bad") && side.rackText.includes("t-v1-num"),
			`G2 rack 诊断必须一条点名两条非法行：${side.rackText}`,
		);
		const faults = side.warnings.filter((message) => message.includes("tasks.json"));
		assert(
			faults.length === 1 && faults[0].includes("t-v1-bad") && faults[0].includes("t-v1-num"),
			`G2 前台必须点名两条非法行且只告警一次：${JSON.stringify(side.warnings)}`,
		);
		assert(side.bossRes.isError !== true, `G2 前台不得整份报坏：${JSON.stringify(side.bossRes)}`);
		assert(side.bossRes.content[0].text.includes("t-v1-good"), `G2 前台必须列出合法行：${side.bossRes.content[0].text}`);
		assert(
			!side.bossRes.content[0].text.includes("t-v1-bad") && !side.bossRes.content[0].text.includes("t-v1-num"),
			`G2 前台不得列出非法 state 行：${side.bossRes.content[0].text}`,
		);
	},
);

await check(
	"task-ledger-persist/G3-v1 主快照缺省 state：两侧都归一为 active 且可见",
	async () => {
		const side = await readLedgerOnBothSides("v1-missing-state", {
			tasksText: snapshotV1Ledger([{ taskId: "t-v1-nostate", target: "w1", text: "旧快照没有 state" }]),
		});
		assert(!side.rackText.startsWith(side.prefix), `G3 v1 缺省 state 不得报坏：${side.rackText}`);
		assert(side.rackText.includes("- t-v1-nostate [active]"), `G3 rack 必须归一为 active：${side.rackText}`);
		assert(side.bossRes.isError !== true, `G3 前台不得报坏：${JSON.stringify(side.bossRes)}`);
		assert(side.bossRes.content[0].text.includes("t-v1-nostate"), `G3 前台必须列出该行：${side.bossRes.content[0].text}`);
		assert(side.warnings.length === 0, `G3 缺省 state 属兼容，不得告警：${JSON.stringify(side.warnings)}`);
	},
);

// ---------------------------------------------------------------- F9/F9b：复核 P2（前台 `settledTaskIds` + rack 镜像）的两侧断言

// 复核 P2（归属小奚 `settledTaskIds` 读侧防复活，本用例另加 rack 镜像与写后复读）：与实现方 M9 用例相互独立的断言。
// 基线 3933738 上本用例红（两侧都把 `t-closed` 列回来）；P2（1ab6111 + rack 镜像）上全绿。
await check(
	"task-ledger-persist/F9-复核 P2 无头升级：v2 头无 legacyMigrated 时，结单/停活历史里的旧包残留首读不得复活，合法行照常迁入、主账本权威，写盘后再读两侧口径一致（前台+rack）",
	async () => {
		const fixture = freshProject("legacy-headless");
		buildTeam(fixture);
		const { readMemberTasksFromDisk } = await load("rack/member-tasks.js");
		const rackView = () => readMemberTasksFromDisk(fixture.paths.root, "w1", "worker");
		// 旧版正常路径的合成现场：主账本 v2 写成功、旧包清理失败被吞、历史已记结单/停活，且 v2 头**没有** legacyMigrated。
		const closedId = "t-closed";
		const stoppedId = "t-stopped";
		const liveId = "t-live";
		const legitId = "t-legit";
		const noCreatedId = "t-nocreated";
		const closedAt = 1_712_000_000_000;
		const stoppedAt = 1_713_000_000_000;
		const liveAt = 1_711_000_000_000;
		const legitAt = 1_714_000_000_000;

		writeFileSync(
			fixture.paths.tasks,
			snapshotV2Ledger([{ taskId: liveId, target: "w1", state: "active", text: "在活工单", createdAt: liveAt }]),
			"utf8",
		);
		writeFileSync(
			fixture.paths.assignedTasks,
			snapshotLegacyPackage([
				{ taskId: closedId, target: "w1", state: "active", text: "已结单工单的旧包残留", createdAt: closedAt },
				{ taskId: stoppedId, target: "w1", state: "active", text: "已停活工单的旧包残留", createdAt: stoppedAt },
				{ taskId: liveId, target: "w1", state: "active", text: "旧包副本", createdAt: liveAt },
				{ taskId: legitId, target: "w1", state: "active", text: "从未迁入过的合法新行", createdAt: legitAt },
				{ taskId: noCreatedId, target: "w1", state: "active", text: "缺 createdAt 的戳" },
			]),
			"utf8",
		);
		// 历史：`t-closed`（done）、`t-stopped`（stopped）、`t-live` 的旧 done（主账本仍权威），
		// 外加 `t-legit` 的 `outcome:"active"` 与 `t-nocreated` 的缺 outcome 行（非终结/畸形，不算证据）。
		mkdirSync(dirname(fixture.paths.taskHistory), { recursive: true });
		const historyLine = (rec) =>
			`${JSON.stringify({ version: 1, assigner: "boss", assignerLabel: "boss", target: "w1", targetLabel: "阿岩", department: "修复部", text: "", durationMs: 1, closedBy: "boss", closedByLabel: "boss", ...rec })}\n`;
		writeFileSync(
			fixture.paths.taskHistory,
			historyLine({ taskId: closedId, outcome: "done", createdAt: closedAt, finishedAt: closedAt + 60_000 }) +
				historyLine({ taskId: stoppedId, outcome: "stopped", createdAt: stoppedAt, finishedAt: stoppedAt + 60_000 }) +
				historyLine({ taskId: liveId, outcome: "done", createdAt: liveAt, finishedAt: liveAt + 60_000 }) +
				// 非终结/畸形历史行（`t-legit` outcome:"active"、`t-nocreated` 缺 outcome）不得把有效旧单隐去。
				historyLine({ taskId: legitId, outcome: "active", createdAt: legitAt, finishedAt: legitAt + 60_000 }) +
				historyLine({ taskId: noCreatedId }),
			"utf8",
		);

		const assertBothSides = async (sessionId, label) => {
			const front = await openSnapshotFront(fixture.dir, sessionId);
			try {
				for (const id of [closedId, stoppedId]) {
					assert(!front.text.includes(id), `${label}前台不得复活历史已结单/停活的 ${id}：${front.text}`);
					assert(!rackView().includes(id), `${label}rack 不得复活历史已结单/停活的 ${id}：${rackView()}`);
				}
				for (const id of [liveId, legitId, noCreatedId]) {
					assert(front.text.includes(id), `${label}前台不得隐藏合法行 ${id}：${front.text}`);
					assert(rackView().includes(id), `${label}rack 不得隐藏合法行 ${id}：${rackView()}`);
				}
			} finally {
				await stopSnapshotFront(front);
			}
		};

		// (c) 首次读取、尚未发生任何前台写盘：两侧都不得复活。
		await assertBothSides("sess-headless-1", "首读");
		// 读侧只解释不删包：旧包字节必须原样留着，留给写侧一次性清理。
		assert(existsSync(fixture.paths.assignedTasks), "首读不得删除保留的旧包");
		// (c) 同一快照做一次前台写盘（带读凭据）后再读：两侧仍不复活、未迁入新行仍照常迁入并被记为已迁移。
		const store = new TaskStore(fixture.paths);
		store.load();
		store.mutate((tasks, markDirty) => {
			const rec = tasks.get(liveId);
			if (rec) rec.title = "写后复读";
			markDirty();
		});
		assert(
			existsSync(fixture.paths.assignedTasks),
			"旧包里还有没有迁移证据的合法旧行（t-legit/t-nocreated）时，旧包必须保留（唯一修复依据）",
		);
		assert(ledgerHeader(fixture.paths).legacyMigrated?.includes(closedId), "写盘后已终结旧行必须记进已迁移名单");
		assert(
			ledgerHeader(fixture.paths).legacyUnverified?.includes(legitId),
			`无迁移证据的 t-legit 必须记进无凭据名单：${JSON.stringify(ledgerHeader(fixture.paths).legacyUnverified)}`,
		);
		await assertBothSides("sess-headless-2", "写后");
	},
);

// 500 行压缩盲区：结单记录已被历史压缩裁掉时，读侧再无可识别证据 —— 行为只能是「退回从未迁入、可见」，
// 既不隐去也不删旧包（丢活比多列一条严重）。P2 的注释与实现都按这一口径，本用例把它锁成契约。
await check(
	"task-ledger-persist/F9b-复核 P2 500 行压缩盲区：结单记录被压缩裁掉后两侧都退回可见，不隐去也不删旧包",
	async () => {
		const fixture = freshProject("legacy-trimmed");
		buildTeam(fixture);
		const { readMemberTasksFromDisk } = await load("rack/member-tasks.js");
		const trimmedId = "t-trimmed";
		writeFileSync(fixture.paths.tasks, snapshotV2Ledger([]), "utf8");
		writeFileSync(
			fixture.paths.assignedTasks,
			snapshotLegacyPackage([{ taskId: trimmedId, target: "w1", state: "active", text: "历史被裁掉的已结单残留", createdAt: 1_710_000_000_000 }]),
			"utf8",
		);
		// 历史只剩 600 条无关行：`t-trimmed` 的结单记录早被 `MAX_TASK_HISTORY` 压缩裁掉。
		mkdirSync(dirname(fixture.paths.taskHistory), { recursive: true });
		const fillers = [];
		for (let i = 0; i < 600; i += 1) {
			fillers.push(
				`${JSON.stringify({ version: 1, taskId: `t-filler-${i}`, assigner: "boss", assignerLabel: "boss", target: "w1", targetLabel: "阿岩", department: "修复部", text: "", outcome: "done", createdAt: i, finishedAt: i + 1, durationMs: 1, closedBy: "boss", closedByLabel: "boss" })}\n`,
			);
		}
		writeFileSync(fixture.paths.taskHistory, fillers.join(""), "utf8");

		const front = await openSnapshotFront(fixture.dir, "sess-headless-2");
		try {
			assert(front.text.includes(trimmedId), `无证据时前台必须退回可见：${front.text}`);
			assert(readMemberTasksFromDisk(fixture.paths.root, "w1", "worker").includes(trimmedId), "无证据时 rack 必须退回可见");
		} finally {
			await stopSnapshotFront(front);
		}
		assert(existsSync(fixture.paths.assignedTasks), "盲区路径不得删除旧包");
	},
);

await check(
	"task-ledger-persist/S1-真多进程并发写：3 个进程各自 TaskStore.mutate 插入 8 行、父进程同时读改自己的行，盘上三条前缀全在、无覆盖写、无复活",
	async () => {
		const fixture = freshProject("cross-process-mutate");
		buildTeam(fixture);
		const paths = fixture.paths;
		const baseId = "t-base";
		const store = new TaskStore(paths);
		store.mutate((tasks, markDirty) => {
			tasks.set(baseId, {
				taskId: baseId,
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "父进程的基线工单",
				state: "active",
				createdAt: 1000,
			});
			markDirty();
		});
		const probe = `import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
const [buildDir, root, prefix, count, doneFile] = process.argv.slice(2);
const mod = (p) => import(pathToFileURL(join(buildDir, p)).href);
const { stewardPaths } = await mod("project/paths.js");
const { TaskStore } = await mod("workflow/task-store.js");
const store = new TaskStore(stewardPaths(root));
store.load();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
for (let i = 0; i < Number(count); i += 1) {
	const id = prefix + "-" + i;
	let applied = false;
	// 每次只抢一次锁（timeoutMs: 0），失败就随机退避再抢：同步等锁在多方争抢时会活锁，卡死整条用例。
	for (let attempt = 0; attempt < 400 && !applied; attempt += 1) {
		const res = store.mutate((tasks, markDirty) => {
			tasks.set(id, { taskId: id, target: "w1", assigner: "boss", assignerLabel: "boss", text: id + " 的活", state: "active", createdAt: 1000 + i });
			markDirty();
		}, { retry: { attempts: 1, intervalMs: 0 } });
		if (res.applied === true) applied = true;
		else await sleep(1 + Math.floor(Math.random() * 4));
	}
	if (!applied) {
		writeFileSync(doneFile, "unapplied");
		process.exit(3);
	}
}
writeFileSync(doneFile, "done");
process.exit(0);
`;
		const probePath = join(fixture.dir, "child-mutate.mjs");
		writeFileSync(probePath, probe, "utf8");
		const prefixes = ["p1", "p2", "p3"];
		const count = 8;
		const doneFiles = prefixes.map((prefix) => join(fixture.dir, `done-${prefix}`));
		// exit 必须在 spawn 当场就挂上：子进程可能在前面的父进程轮次里就跑完，事后再 listen 会永远等不到。
		const children = prefixes.map((prefix, index) => {
			const child = spawn(process.execPath, [probePath, buildDir, fixture.dir, prefix, String(count), doneFiles[index]], {
				stdio: "ignore",
			});
			const exit =
				child.exitCode !== null
					? Promise.resolve(child.exitCode)
					: new Promise((resolve) => {
							child.once("exit", (code, signal) => resolve(code ?? `signal:${signal}`));
							child.once("error", (error) => resolve(`error:${error.message}`));
						});
			return { child, exit };
		});
		// 父进程在同窗口里反复读改写自己那一行：每次都必须基于锁内最新盘面，不能覆盖子进程刚插入的行。
		for (let round = 0; round < 12; round += 1) {
			store.mutate((tasks, markDirty) => {
				const rec = tasks.get(baseId);
				if (rec) rec.title = `父进程第 ${round} 轮`;
				markDirty();
			});
			await new Promise((resolve) => setTimeout(resolve, 3));
		}
		// 子进程必须在上限内退出：拿不到锁就重试，卡死会把整个域拖到用例超时。
		const exits = await Promise.race([
			Promise.all(children.map((entry) => entry.exit)),
			new Promise((resolve) => setTimeout(() => resolve("timeout"), 40_000)),
		]);
		if (exits === "timeout") {
			for (const entry of children) entry.child.kill("SIGKILL");
			assert(false, "子进程 40s 内未退出（锁重试卡死或子进程泄漏）");
		}
		assert(exits.every((code) => code === 0), `子进程必须全部成功退出：${JSON.stringify(exits)}`);
		const final = readTaskLedger(paths);
		for (const prefix of prefixes) {
			const rows = [...final.keys()].filter((taskId) => taskId.startsWith(`${prefix}-`));
			assert(rows.length === count, `子进程 ${prefix} 的 ${count} 行必须一行不丢：${JSON.stringify(rows)}`);
		}
		assert(final.has(baseId), "父进程那一行不得被子进程覆盖掉");
		assert(final.size === count * prefixes.length + 1, `盘上只能有 ${count * prefixes.length + 1} 行：${final.size}`);
	},
);

await check(
	"task-ledger-persist/L1-未起跑旧交卷不得误清新一轮排队或已起跑的 run",
	async () => {
		const fixture = freshProject("ledger-settle-unstarted-guard");
		buildTeam(fixture);
		const taskId = "t-20261208010000-unstarted-guard";
		const reportPath = reportFile(fixture.paths, taskId);
		seedLedger(fixture.paths, [
			{
				taskId,
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "新一轮排队中",
				state: "active",
				reportPath,
				createdAt: 1,
				generation: 1,
				reportedDone: true,
				lastReportText: "旧轮交卷",
				run: { sessionId: "sess-unstarted-guard", sender: "boss", generation: 1, acceptedAt: 200 },
			},
		]);
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-unstarted-guard",
			deliverToBoss: () => {},
		});
		stubPool(rt);
		const stalePending = {
			target: "w1",
			assigner: "boss",
			text: "旧排队轮",
			generation: 1,
			acceptedAt: 100,
			cancellation: new AbortController(),
		};
		const newerQueuedPending = {
			target: "w1",
			assigner: "boss",
			text: "新排队轮",
			generation: 1,
			acceptedAt: 200,
			cancellation: new AbortController(),
		};
		try {
			rt.pending.set(taskId, newerQueuedPending);
			rt.tasks.settleDeliveredReport({
				taskId,
				pending: stalePending,
				reportPath,
				startedAt: 100,
				cleanupWarning: undefined,
			});
			const afterQueued = readTaskLedger(fixture.paths).get(taskId);
			assert(
				afterQueued?.run?.acceptedAt === 200,
				`旧未起跑轮结算不得清掉同名工单新排队轮的 run：${JSON.stringify(afterQueued?.run)}`,
			);

			// 若新一轮已起跑（run.started 已写），旧未起跑轮更不得清掉它。
			rt.tasks.mutateAssignedTasks((tasks, markDirty) => {
				const rec = tasks.get(taskId);
				if (rec?.run) rec.run.started = { at: 300 };
				markDirty();
			});
			rt.pending.delete(taskId);
			rt.tasks.settleDeliveredReport({
				taskId,
				pending: stalePending,
				reportPath,
				startedAt: 100,
				cleanupWarning: undefined,
			});
			const afterStarted = readTaskLedger(fixture.paths).get(taskId);
			assert(
				afterStarted?.run?.started?.at === 300,
				`旧未起跑轮结算不得清掉已起跑新一轮的 run：${JSON.stringify(afterStarted?.run)}`,
			);
		} finally {
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

await check(
	"task-ledger-persist/L2-reconcilePublishedRuns 不得把未报完或他会话的在途任务提前推成 pending_review",
	async () => {
		const fixture = freshProject("ledger-reconcile-guard");
		buildTeam(fixture);
		const tUnreported = "t-20261208010001-unreported";
		const tOtherSession = "t-20261208010002-other-sess";
		const r1 = reportFile(fixture.paths, tUnreported);
		const r2 = reportFile(fixture.paths, tOtherSession);
		const oldStart = Date.now() - 10_000;
		seedLedger(fixture.paths, [
			{
				taskId: tUnreported,
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "尚未 report(done) 的在途单",
				state: "active",
				reportPath: r1,
				createdAt: 1,
				generation: 1,
				reportedDone: false,
				run: { sessionId: "sess-a", sender: "boss", generation: 1, acceptedAt: oldStart - 100, started: { at: oldStart } },
			},
			{
				taskId: tOtherSession,
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "另一会话正在收尾的单",
				state: "active",
				reportPath: r2,
				createdAt: 1,
				generation: 1,
				reportedDone: true,
				run: { sessionId: "sess-b", sender: "boss", generation: 1, acceptedAt: oldStart - 100, started: { at: oldStart } },
			},
		]);
		writeFileSync(r1, "# stale/manual report\n", "utf8");
		writeFileSync(r2, "# other session report\n", "utf8");
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-a",
			deliverToBoss: () => {},
			onWarning: () => {},
		});
		stubPool(rt);
		try {
			rt.resumeTasks();
			const after = readTaskLedger(fixture.paths);
			assert(
				after.get(tUnreported)?.state === "active" && Boolean(after.get(tUnreported)?.run),
				`未 reportedDone 的行不得被提前推成 pending_review 或清 run：${JSON.stringify(after.get(tUnreported))}`,
			);
			assert(
				after.get(tOtherSession)?.state === "active" && after.get(tOtherSession)?.run?.sessionId === "sess-b",
				`另一会话的 run 不得被本会话 resumeTasks 越权清空：${JSON.stringify(after.get(tOtherSession))}`,
			);
		} finally {
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

await check(
	"task-ledger-persist/L3-update_task 返工落地后账本读坏：识别 TaskStore.readFault 并回报「账本重读失败」",
	async () => {
		const fixture = freshProject("ledger-update-reload-fault");
		buildTeam(fixture);
		const taskId = "t-20261208010003-reload-fault";
		seedLedger(fixture.paths, [
			{
				taskId,
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "待验收旧契约",
				state: "pending_review",
				reportPath: reportFile(fixture.paths, taskId),
				createdAt: 1,
				generation: 1,
				reportedDone: true,
			},
		]);
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-update-fault",
			deliverToBoss: () => {},
			onWarning: () => {},
		});
		stubPool(rt);
		// 在 reworkTask 刚结算完立刻破坏 tasks.json，验证 updateTask 不再被吞错的 reloadAssignedTasks 骗过。
		const origRework = rt.tasks.reworkTask.bind(rt.tasks);
		rt.tasks.reworkTask = async (...args) => {
			const res = await origRework(...args);
			writeFileSync(fixture.paths.tasks, "{broken", "utf8");
			return res;
		};
		try {
			const updated = await rt.updateTask("boss", taskId, { goal: "修订后契约" });
			assert(
				updated.ok && updated.message.includes("账本重读失败"),
				`返工后账本损坏必须显式回报账本重读失败：${JSON.stringify(updated)}`,
			);
		} finally {
			await rt.stopAndWait();
			rt.stop();
		}
	},
);

await check(
	"task-ledger-persist/L4-成员状态块在账本损坏时只标 ledger=corrupt，不附带陈旧的 queued/review 计数",
	async () => {
		const { buildMemberState } = await load("workflow/inject.js");
		const fixture = freshProject("member-state-corrupt-header");
		buildTeam(fixture);
		const team = loadTeam(fixture.paths);
		const res = buildMemberState({
			team,
			member: team.members.w1,
			tasks: [
				{
					taskId: "t-stale-queued",
					target: "w1",
					assigner: "boss",
					assignerLabel: "boss",
					text: "排队任务",
					state: "queued",
					reportPath: reportFile(fixture.paths, "t-stale-queued"),
					createdAt: 1,
				},
				{
					taskId: "t-stale-review",
					target: "w1",
					assigner: "boss",
					assignerLabel: "boss",
					text: "待验收任务",
					state: "pending_review",
					reportPath: reportFile(fixture.paths, "t-stale-review"),
					createdAt: 2,
				},
			],
			tasksReadFault: true,
			ledgerLoadedOnce: true,
		});
		const header = res.state.split("\n")[0] ?? "";
		assert(header.includes("ledger=corrupt"), `账本损坏必须标 ledger=corrupt：${header}`);
		assert(
			!header.includes("queued=") && !header.includes("review="),
			`账本损坏时头行不得继续带陈旧 queued/review 计数：${header}`,
		);
	},
);
