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
	ensureDirs,
	freshProject,
	freshRepo,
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
				const talk = await rt.sendTalk("boss", "w1", "打回：请补测试");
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
			const again = await rt.sendTalk(
				"boss",
				"w1",
				"打回：请补测试（锁已释放）",
			);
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
				const talk = await rt.sendTalk("boss", "w1", `打回：${taskId} 请继续改`);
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
			const again = await rt.sendTalk("boss", "w1", `打回：${taskId} 请继续改（已恢复）`);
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
				const talk = await rt.sendTalk("boss", "w1", `打回：${taskId} 请补测试`);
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
			const again = await rt.sendTalk("boss", "w1", `打回：${taskId} 请补测试（已恢复）`);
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
	"task-ledger-persist/A3-竞态：激活后入队前该行被他台结单 → 返工不重建行、talk 显式失败、不投递不起回合",
	async () => {
		const fixture = freshGitProject("ledger-queue-race");
		buildTeam(fixture);
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-queue-race",
			deliverToBoss: () => {},
		});
		stubPool(rt);
		const observations = observeDelivery(rt);
		let runs = 0;
		rt.pool.runTask = async () => {
			runs += 1;
			return { status: "done", text: "完成" };
		};
		try {
			const created = await rt.createTask("w1", "竞态返工", undefined, undefined, {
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
				"前置：隔离任务必须带真 worktree（否则 queueTask 那条路径根本不会走）",
			);
			const runsBefore = runs;
			// 确定性交错：真正跑一遍 syncMemberContext（不造假状态），
			// 只在它返回之后、queueTask 之前让另一前台把这一单结单删行。
			const realSync = rt.syncMemberContext.bind(rt);
			let armed = true;
			rt.syncMemberContext = async (name, reanchor) => {
				const result = await realSync(name, reanchor);
				if (armed) {
					armed = false;
					writeTaskLedger(fixture.paths, new Map());
				}
				return result;
			};
			const talk = await rt.sendTalk("boss", "w1", `打回：${taskId} 请继续改`);
			assert(!talk.ok, `缺行时返工必须显式失败：${JSON.stringify(talk)}`);
			assert(
				talk.message.includes(taskId) && talk.message.includes("账本"),
				`失败文案必须带 taskId 与账本原因：${talk.message}`,
			);
			assert(
				!readTaskLedger(fixture.paths).has(taskId),
				"绝不拿旧快照把已被他台结单的工单重建回账本",
			);
			assert(!rt.assignedTasks.has(taskId), "内存也不得留下这条幽灵行");
			assert(runs === runsBefore, `缺行时不得起返工回合：runs ${runsBefore} → ${runs}`);
			assert(!rt.pending.has(taskId), "缺行时必须把刚挂的 pending 撤掉");
			assert(
				observations.inserts.length === 0,
				`未落盘时一条消息都不能投递：${JSON.stringify(observations.inserts.map((i) => i.name))}`,
			);
		} finally {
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
				const talk = await rt.sendTalk("boss", "w1", `打回：${taskId} 补测试`);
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
			const talk = await rt.sendTalk("boss", "w1", `打回：${taskId} 先把收尾做完`);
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
			const talk = await rt.sendTalk("boss", "w1", `追加 ${taskId}：把日志也补上`);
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
				ownMutation.run?.reworkPrompt === `[talk from boss]\n追加 ${taskId}：把日志也补上`,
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
				const talk = await rt.sendTalk("boss", "w1", `追加 ${taskId}：顺手把日志也补上`);
				dirDuringTalk = rt.pool.memberDir("w1");
				assert(talk.ok, `原地追加不写账本，锁忙也必须成功：${JSON.stringify(talk)}`);
				assert(mutateCalls === 0, `原地追加根本不该进 mutate（否则会被无关锁忙拒掉）：mutateCalls=${mutateCalls}`);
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
			const talkR2 = await rt.sendTalk("boss", "w1", `再补一句：${withRunId} 加断言`);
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
			// R2b：行里没有 run ⇒ 只翻 state，不造 run、不再排队。
			const talkR2b = await rt.sendTalk("boss", "w1", `再补一句：${noRunId} 加断言`);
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
			const talk = await rt.sendTalk("boss", "w1", `再补一句：${taskId} 加断言`);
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
			const talk = await rt.sendTalk("boss", "w1", `再补一句：${taskId} 加断言`);
			assert(talk.ok, `未驱动 pending 必须真入队，ok:true：${JSON.stringify(talk)}`);
			// 没有任何驱动者 ⇒ `schedule`：这一轮必须自己把 pending 挂上队列并跑起来（否则正文静默丢失）。
			for (let i = 0; i < 400 && runs === runsBefore; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
			assert(
				observations.inserts.length === 0,
				`schedule 不许再 insert（入队已经能送出正文）：${observations.inserts.length}`,
			);
			assert(runs === runsBefore + 1, `未驱动 pending 必须恰好入队跑一次：runs=${runs}（before=${runsBefore}）`);
			assert(
				prompts.length === 1 && prompts[0].text.includes("加断言"),
				`那一轮的 prompt 必须带上新正文：${JSON.stringify(prompts.map((item) => item.text))}`,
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
			const talk = await rt.sendTalk("boss", "w1", `再补一句：${taskId} 加断言`);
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
			const talk = await rt.sendTalk("boss", "w1", text);
			assert(talk.ok, `R3 打回必须成功：${JSON.stringify(talk)}`);
			assert(
				observations.inserts.length === 1,
				`R3 的原轮在跑，正文只能靠 steer 送一条：${JSON.stringify(observations.inserts.map((item) => item.name))}`,
			);
			assert(
				observations.inserts[0].text === `[talk from boss]\n${text}`,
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
			const talk = await rt.sendTalk("boss", "w1", text);
			assert(talk.ok, `insert 驱动的 pending 追加必须成功：${JSON.stringify(talk)}`);
			assert(
				observations.inserts.length === 1,
				`insert 驱动的 pending 只能再 insert 一条：${JSON.stringify(observations.inserts.map((item) => item.name))}`,
			);
			assert(
				observations.inserts[0].text === `[talk from boss]\n${text}`,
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
		const wtRec = { path: "/tmp/other-wt-started", createdAt: 1700000000000 };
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
			const talk = await rt.sendTalk("boss", "w1", text);
			assert(talk.ok, `R4-started 追加指令必须成功：${JSON.stringify(talk)}`);
			// 正文只能 steer 进那一轮：一条 insert、不另起回合。
			assert(
				observations.inserts.length === 1,
				`R4-started 的正文只能 steer 一条：${JSON.stringify(observations.inserts.map((i) => i.name))}`,
			);
			assert(
				observations.inserts[0].text === `[talk from boss]\n${text}`,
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
		} finally {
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
			const talk = await rt.sendTalk("boss", "w1", text);
			assert(talk.ok, `隔离返工必须成功：${JSON.stringify(talk)}`);
			await rt.settlePending(8000);
			// 只认「这一轮返工」的切目录：窗口内可能因为别的回合也切一次，所以按「切到该 worktree」筛。
			const mine = dirSwitches.filter((item) => item.to === wtRec.path);
			assert(mine.length >= 1, `返工必须真的把成员切回该 worktree：${JSON.stringify(dirSwitches)}`);
			assert(
				mine.every((item) => item.carriersBefore === 0),
				`setMemberDir 之前不得有任何本次正文的投递：${JSON.stringify(dirSwitches)}`,
			);
			// 承载本次正文的投递：恰好一条，且发生在 worktree 目录里。
			const carriers = [...observations.inserts, ...observations.prompts].filter((item) =>
				item.text.includes("切目录之后的追加"),
			);
			assert(
				carriers.length === 1,
				`本次正文必须恰好交付一次（insert 与 prompt 不许双投）：${JSON.stringify(carriers.map((c) => c.name))}`,
			);
			assert(
				carriers[0].dir === wtRec.path,
				`本次正文必须投在 worktree 目录里：期望 ${wtRec.path}，实际 ${JSON.stringify(carriers[0])}`,
			);
			assert(
				carriers[0].text === `[talk from boss]\n${text}`,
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
			const talk = await rt.sendTalk("boss", "w1", text);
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
			const carriers = observations.prompts.filter((item) => item.text.includes("补一句"));
			assert(
				carriers.length === 1,
				`窗口里的正文必须被那一轮读到且只读一次：${JSON.stringify(observations.prompts.map((p) => p.text.slice(0, 40)))}`,
			);
			assert(
				carriers[0].text.split("补一句").length - 1 === 1,
				`正文不得重复出现：${JSON.stringify(carriers[0].text)}`,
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
			const talkA = await rt.sendTalk("boss", "w1", `第一段：${taskId} 甲`);
			const talkB = await rt.sendTalk("boss", "w1", `第二段：${taskId} 乙`);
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
			const carriers = observations.prompts.filter((item) => item.text.includes("甲") && item.text.includes("乙"));
			assert(carriers.length === 1, `合并后的正文必须只投一次：${JSON.stringify(observations.prompts.length)}`);
			assert(
				carriers[0].text.split("甲").length - 1 === 1 && carriers[0].text.split("乙").length - 1 === 1,
				`正文里每段只能出现一次：${JSON.stringify(carriers[0].text)}`,
			);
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
			const talk = await rt.sendTalk("boss", "w1", text);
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
				const carriers = observed2.prompts.filter((item) => item.text.includes("崩溃前必落盘"));
				assert(
					carriers.length === 1,
					`恢复后的那一轮必须恰好读到一次：${JSON.stringify(observed2.prompts.map((p) => p.text.slice(0, 60)))}`,
				);
				assert(
					carriers[0].text.split("崩溃前必落盘").length - 1 === 1,
					`正文不得重复：${JSON.stringify(carriers[0].text)}`,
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
			const talk = await rt.sendTalk("boss", "w1", text);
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
		let windowTalk;
		rt.pool.setMemberDir = async (...args) => {
			// 真实 barrier：`setMemberDir` 还没返回（`memberDirs` 未更新、`dirReady` 未置），此刻打回一条 talk。
			// 这一轮的组合提示词必须发生在切目录之后，否则这段正文只会进会话、永远进不了提示词。
			if (windowTalk === undefined && args[1] !== undefined) {
				windowTalk = rt.sendTalk("boss", "w1", windowText);
			}
			await realSetMemberDir(...args);
		};
		const windowText = "窗口 barrier 里的正文";
		try {
			const created = await rt.createTask("w1", "窗口 barrier 单", undefined, undefined, { isolate: true });
			const taskId = created.taskId;
			await rt.settlePending(5000);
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
			const talk = await rt.sendTalk("boss", "w1", `打回：${taskId} 切目录前的追加`);
			assert(talk.ok, `打回必须成功：${JSON.stringify(talk)}`);
			if (windowTalk) await windowTalk;
			await rt.settlePending(8000);
			const carriers = observations.prompts.filter((item) => item.text.includes(windowText));
			assert(
				carriers.length === 1,
				`窗口里的正文必须由这一轮读到且只读一次：${JSON.stringify(observations.prompts.map((p) => p.text.slice(0, 60)))}`,
			);
			assert(
				carriers[0].text.split(windowText).length - 1 === 1,
				`正文不得重复：${JSON.stringify(carriers[0].text)}`,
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
