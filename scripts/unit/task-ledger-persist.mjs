import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
	assert,
	check,
	freshProject,
	hireMembers,
	load,
	loadTeam,
	StewardRuntime,
	saveTeam,
	stewardPaths,
} from "./lib/context.mjs";

const { ProjectBusyError } = await load("project/lock.js");
const { readTaskLedger, writeTaskLedger, TaskLedgerUnpersistedError } =
	await load("workflow/task-store.js");
const { reportFile } = await load("project/paths.js");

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

// ---------------------------------------------------------------- D. 真实入口：返工 / 回执 / 花名册

await check(
	"task-ledger-persist/D1-锁忙返工：sendTalk 打回不抛错，状态变更告警未落盘，释放后返工真正落盘",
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
		const taskId = "t-20261203120000-rework-busy";
		try {
			await rt.insert("w1", "返工锁忙", { taskId });
			await rt.settlePending(3000);
			assert(
				readTaskLedger(fixture.paths).get(taskId)?.state === "pending_review",
				"前置：先进入 pending_review",
			);
			const lock = await holdLockElsewhere(fixture.paths);
			assert(lock.ok, "前置：子进程必须真的占住项目锁");
			try {
				// 真入口：部长打回成员（reactivate 分支，runtime-tasks.ts:315 的非 strict mutate）。
				const talk = await rt.sendTalk("boss", "w1", "打回：请补测试");
				assert(talk.ok, `锁忙时打回不得抛错/失败：${JSON.stringify(talk)}`);
				assert(
					warnings.some((text) => text.includes("未落盘")),
					`返工状态变更必须告警未落盘：${JSON.stringify(warnings)}`,
				);
				assert(
					readTaskLedger(fixture.paths).get(taskId)?.state === "pending_review",
					"盘上状态不得被推进（内存也没前进）",
				);
				assert(
					rt.assignedTasks.get(taskId)?.state === "pending_review",
					"内存必须与盘一致",
				);
			} finally {
				await lock.release();
			}
			// 锁释放后同样的返工动作真正落盘。
			const again = await rt.sendTalk(
				"boss",
				"w1",
				"打回：请补测试（锁已释放）",
			);
			assert(again.ok, `锁释放后打回必须成功：${JSON.stringify(again)}`);
			assert(
				readTaskLedger(fixture.paths).get(taskId)?.state === "active",
				`返工必须落成 active：${JSON.stringify(readTaskLedger(fixture.paths).get(taskId))}`,
			);
			assert(
				readTaskLedger(fixture.paths).get(taskId)?.reportedDone !== true,
				"返工必须把 reportedDone 清掉",
			);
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
				assert(
					warnings.length === 1,
					`必须恰一条告警（不刷屏也不双报）：${JSON.stringify(warnings)}`,
				);
				const settleWarnings = warnings.filter((text) =>
					text.includes("未结算"),
				);
				assert(
					settleWarnings.length === 1,
					`告警必须写明「未结算」：${JSON.stringify(warnings)}`,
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
		if (process.getuid?.() === 0) {
			console.log(
				"SKIP  task-ledger-persist/I1：root 下 EACCES 不生效，无法造真 write 失败",
			);
			return;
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
