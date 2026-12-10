/**
 * 域 B（`task-ledger-persist`）：账本格式口径与损坏恢复。
 *
 * 拆分自原 `scripts/unit/task-ledger-persist.mjs`，用例标题逐字保留；共享夹具见 `_ledger-fixture.ts`，
 * 跨进程探针见 `_ledger-probes/*.probe.ts`。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { reportFile, stewardPaths } from "../../src/project/paths.ts";
import {
	MEMBER_TASK_LEDGER_UNREADABLE_PREFIX,
	readMemberTasksFromDisk,
} from "../../src/rack/member-tasks.ts";
import { writeJsonAtomic } from "../../src/team/team.ts";
import { createGetTaskTool } from "../../src/tools/boss/get-task.ts";
import { createMemberGetTaskTool } from "../../src/tools/member/get-task.ts";
import { readHandover } from "../../src/workflow/handover.ts";
import { readTaskMetrics } from "../../src/workflow/metrics.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { TASK_LEDGER_UNREADABLE_PREFIX } from "../../src/workflow/runtime-tasks.ts";
import type { UpdateTaskEvent } from "../../src/workflow/runtime-types.ts";
import * as journal from "../../src/workflow/task-journal.ts";
import {
	readTaskLedger,
	TaskStore,
	writeTaskLedger,
} from "../../src/workflow/task-store.ts";
import { freshProject } from "../helpers/fixture.ts";
import type { ObservedInsert } from "./_ledger-fixture.ts";
import {
	asError,
	assertBothDiagnose,
	breakLedgerWrite,
	buildTeam,
	doneOutcome,
	expectDefined,
	failureOfSync,
	firstText,
	freshGitProject,
	ledgerBytes,
	NO_RETRY,
	readLedgerOnBothSides,
	reloadRow,
	runOf,
	runtimeInternals,
	sameBytes,
	seedLedger,
	stubPool,
	tasksInternals,
	toolContext,
} from "./_ledger-fixture.ts";

// ---------------------------------------------------------------- F. 管理侧回执：写盘成功后才发，失败不静默

it("task-ledger-persist/F1-管理侧回执：账本写盘失败时不发「已保存」，insert 抛错不静默吞、告警并落部门交接簿，成功后回执才携带新契约", async () => {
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
	const warnings: string[] = [];
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-reply-order",
			deliverToBoss: () => {},
			onWarning: (message) => warnings.push(message),
		}),
	);
	stubPool(rt);
	const inserts: ObservedInsert[] = [];
	let goalAtInsert: string | undefined;
	rt.pool.insert = async (name, text) => {
		inserts.push({ name, text });
		goalAtInsert = rt.assignedTasks.get(taskId)?.text;
		return "";
	};
	try {
		const manager = expectDefined(
			rt.team.members.m_fix,
			"前置：manager 必须存在",
		);
		const actor = { name: "m_fix", generation: manager.generation ?? 1 };
		const event = (goal: string): UpdateTaskEvent => ({
			kind: "update_task",
			requestId: "req-update",
			generation: actor.generation,
			taskId,
			goal,
		});
		// 旧实现先发成功回执、后写盘（或写盘失败也只吞掉）；这里让账本真写坏，回执不得声称已保存。
		const repair = breakLedgerWrite(fixture.paths);
		await rt.delivery.handleMemberUpdateTask(actor, event("写盘失败的新目标"));
		expect(
			inserts.length,
			`写盘失败仍应回一条失败回执，实际 ${inserts.length}`,
		).toBe(1);
		expect(
			expectDefined(inserts[0], "前置：inserts[0] 必须存在").text.includes(
				"Failed to update the task",
			) &&
				!expectDefined(inserts[0], "前置：inserts[0] 必须存在").text.includes(
					"saved to the task ledger",
				),
			`写盘失败的回执必须说失败、不能说已保存：${expectDefined(inserts[0], "前置：inserts[0] 必须存在").text}`,
		).toBeTruthy();
		expect(
			readTaskLedger(fixture.paths)
				.get(taskId)
				?.text.includes("原任务：保持回执顺序"),
			"写盘失败时账本正文不得被改",
		).toBeTruthy();
		repair();
		inserts.length = 0;
		goalAtInsert = undefined;
		await rt.delivery.handleMemberUpdateTask(actor, event("写盘成功的新目标"));
		expect(
			readTaskLedger(fixture.paths)
				.get(taskId)
				?.text.includes("写盘成功的新目标"),
			"成功路径必须先把新契约写进账本",
		).toBeTruthy();
		const receipt = inserts.find((item) =>
			item.text.includes("saved to the task ledger"),
		);
		expect(
			receipt,
			`成功回执必须发出：${JSON.stringify(inserts)}`,
		).toBeTruthy();
		expect(
			firstText(
				expectDefined(goalAtInsert, "回执发送时必须已取到账本正文"),
			).includes("写盘成功的新目标"),
			`回执发送时账本必须已是新契约（写盘后发）：${goalAtInsert}`,
		).toBeTruthy();
		// 插入失败：旧实现 `.catch(() => {})` 会吞掉且无落盘；现在必须告警并转部门交接簿。
		rt.pool.insert = async () => {
			throw new Error("rack 已断开");
		};
		await rt.delivery.replyToManager(actor, "回执：任务已保存");
		expect(
			warnings.some(
				(message) =>
					message.includes("receipt delivery failed") && message.includes("rack 已断开"),
			),
			`insert 抛错必须留下可诊断告警：${JSON.stringify(warnings)}`,
		).toBeTruthy();
		const handover = readHandover(fixture.paths, "修复部");
		expect(
			handover.some(
				(item) =>
					item.kind === "receipt" &&
					item.to === "m_fix" &&
					item.text.includes("回执：任务已保存"),
			),
			`insert 失败的回执必须落部门交接簿：${JSON.stringify(handover)}`,
		).toBeTruthy();
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/D15-排队返工轮起跑前交卷：残留 run 必须清、报告必须补落盘、merge/drop 放行、重启不重跑", async () => {
	const fixture = freshGitProject("ledger-rework-residue");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-rework-residue",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const warnings: string[] = [];
	rt.options.onWarning = (message) => warnings.push(message);
	const inserts: ObservedInsert[] = [];
	rt.pool.insert = async (name, text) => {
		inserts.push({ name, text });
		return "";
	};
	const prompts: Array<{ name: string; prompt: string }> = [];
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
					signal?.addEventListener("abort", () => resolve("aborted"), {
						once: true,
					});
				}),
			]);
		}
		return doneOutcome("完成");
	};
	try {
		const aId = (
			await rt.createTask("w1", "A 单：首轮", undefined, undefined, {
				isolate: true,
			})
		).taskId;
		await rt.settlePending(8000);
		const aRow = readTaskLedger(fixture.paths).get(aId);
		const wtA = expectDefined(rt.worktreeOf(aId), "前置：wtA 必须存在");
		expect(
			aRow?.state === "pending_review" && wtA && existsSync(wtA.path),
			`前置：A 首轮必须待验收并保留 worktree：${JSON.stringify({ state: aRow?.state, wtA })}`,
		).toBeTruthy();
		const report1 = readFileSync(reportFile(fixture.paths, aId));
		await rt.createTask("w1", "B 单：占住成员", undefined, undefined, {
			isolate: true,
		});
		for (let i = 0; i < 200 && runs < 2; i += 1)
			await new Promise((resolve) => setTimeout(resolve, 20));
		expect(runs, `前置：B 单必须已在跑（runs=${runs}）`).toBe(2);
		const rework = await rt.reworkTask("boss", aId, `打回：${aId} 请继续改`);
		const queued = readTaskLedger(fixture.paths).get(aId);
		expect(
			rework.ok && rework.state === "queued" && queued?.state === "queued",
			`前置：A 的返工必须排在 B 之后（queued）：${JSON.stringify({ rework, state: queued?.state })}`,
		).toBeTruthy();
		expect(
			typeof queued?.run?.reworkPrompt === "string" &&
				typeof queued.run.priorReportKey === "string",
			`前置：排队返工的 run 必须带正文与报告基线：${JSON.stringify(queued?.run)}`,
		).toBeTruthy();
		// 真实形态：返工轮还没起跑，成员先把 `done` 登记进账本（活会话先回话）。
		const member = expectDefined(rt.team.members.w1, "前置：member 必须存在");
		rt.delivery.deliverReport(member, {
			kind: "report",
			generation: member.generation ?? 1,
			reportKind: "done",
			escalate: false,
			taskId: aId,
			text: "结论：返工轮的交付正文",
		});
		const delivered = readTaskLedger(fixture.paths).get(aId);
		expect(
			delivered?.state === "pending_review" &&
				delivered.reportedDone === true &&
				delivered.run !== undefined,
			`前置：交卷登记必须落成 pending_review+reportedDone 且 run 残留：${JSON.stringify(delivered)}`,
		).toBeTruthy();
		gate.resolve();
		await rt.settlePending(12000);
		const healed = readTaskLedger(fixture.paths).get(aId);
		expect(
			healed?.state === "pending_review" && healed.reportedDone === true,
			`待验收态必须保持：${JSON.stringify(healed)}`,
		).toBeTruthy();
		expect(
			healed?.run,
			`交卷后的残留 run 必须清掉：${JSON.stringify(healed?.run)}`,
		).toBe(undefined);
		expect(
			!report1.equals(readFileSync(reportFile(fixture.paths, aId))),
			"返工轮的交付必须补落盘成新报告（旧码在这里把报告留在返工前那一轮）",
		).toBeTruthy();
		expect(
			readFileSync(reportFile(fixture.paths, aId), "utf8").includes(
				"返工轮的交付正文",
			),
			"新报告正文必须就是这次 report(done) 的交付内容",
		).toBeTruthy();
		expect(
			!journal.readTasks(fixture.paths).some((task) => task.taskId === aId),
			`待验收行不得再被当成在途：${JSON.stringify(journal.readTasks(fixture.paths).map((task) => task.taskId))}`,
		).toBeTruthy();
		expect(runs, `返工轮不得因残留凭据再起一轮（runs=${runs}）`).toBe(2);
		expect(
			!warnings.some((message) => message.includes(aId)),
			`整条链路不得告警：${JSON.stringify(warnings)}`,
		).toBeTruthy();
		const merged = rt.mergeWorktree(aId);
		expect(
			merged.ok,
			`已交卷待验收的工单不得挡住 merge：${merged.message}`,
		).toBeTruthy();
		expect(
			aId !== undefined && !existsSync(wtA.path),
			"merge 成功后 worktree 必须被清理",
		).toBeTruthy();
	} finally {
		gate.resolve();
		await rt.stopAndWait();
		rt.stop();
	}
	const rt2 = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-rework-residue",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt2);
	try {
		expect(rt2.resumeTasks(), "重启后不得把待验收行当在途重跑").toBe(0);
		expect(
			rt2.pending.size,
			`重启后不得挂任何 pending：${JSON.stringify([...rt2.pending.keys()])}`,
		).toBe(0);
	} finally {
		await rt2.stopAndWait();
		rt2.stop();
	}
});
it("task-ledger-persist/D16-旧码遗留的待验收残留行：不挡 merge/drop、不进 readTasks、下次账本写入自愈清 run，且 queued/active 凭据仍受保护", async () => {
	const fixture = freshGitProject("ledger-residue-heal");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-residue-heal",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	try {
		const aId = (
			await rt.createTask("w1", "残留行样本", undefined, undefined, {
				isolate: true,
			})
		).taskId;
		await rt.settlePending(8000);
		const wtA = expectDefined(rt.worktreeOf(aId), "前置：wtA 必须存在");
		expect(
			wtA && existsSync(wtA.path),
			`前置：A 必须带真 worktree：${JSON.stringify(wtA)}`,
		).toBeTruthy();
		// 合成账本：按真实残留样本的形状写回这一行（报告仍是首轮那份 = priorReportKey 与文件 stat 一致）。
		const ledger = readTaskLedger(fixture.paths);
		const row = expectDefined(ledger.get(aId), "前置：row 必须存在");
		expect(row, "前置：账本上必须有 A 这一行").not.toBe(undefined);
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
		const residue = expectDefined(
			readTaskLedger(fixture.paths).get(aId),
			"前置：residue 必须存在",
		);
		expect(
			journal.reportStatKey(reportFile(fixture.paths, aId)),
			`合成前置：priorReportKey 必须与现报告 stat 一致：${JSON.stringify(residue?.run?.priorReportKey)}`,
		).toBe(residue?.run?.priorReportKey);
		expect(
			journal.isTaskReportSettled(fixture.paths, {
				taskId: aId,
				reworkPrompt: runOf(residue).reworkPrompt,
				reworkWorktree: wtA,
				priorReportKey: runOf(residue).priorReportKey,
				acceptedAt: runOf(residue).acceptedAt,
				started: runOf(residue).started,
			}),
			"旧判据把这份残留判成未结算 —— 正是它被当在途的成因",
		).toBe(false);
		expect(
			journal.isDeliveredAwaitingReview(fixture.paths, residue),
			`待验收判定必须为真：${JSON.stringify({ state: residue?.state, reportedDone: residue?.reportedDone })}`,
		).toBe(true);
		expect(
			!journal.readTasks(fixture.paths).some((task) => task.taskId === aId),
			`残留行不得进在途清单：${JSON.stringify(journal.readTasks(fixture.paths).map((task) => task.taskId))}`,
		).toBeTruthy();
		const merged = rt.mergeWorktree(aId);
		expect(merged.ok, `残留行不得挡住 merge：${merged.message}`).toBeTruthy();
		expect(!existsSync(wtA.path), "merge 后 worktree 必须被清理").toBeTruthy();

		// 自愈：下一次账本写入（`updateTasks` 手写 pending 快照那一路）就把残留 run 清掉。
		journal.updateTasks(fixture.paths, (tasks) => tasks);
		expect(
			readTaskLedger(fixture.paths).get(aId)?.run,
			`残留 run 必须在下一次账本写入时清掉：${JSON.stringify(readTaskLedger(fixture.paths).get(aId)?.run)}`,
		).toBe(undefined);

		// 82e304c 的 queued / active 凭据语义不变：同样有 run，但没交卷 → 照旧拒绝 merge 与 drop。
		const cId = (
			await rt.createTask("w1", "凭据保护样本", undefined, undefined, {
				isolate: true,
			})
		).taskId;
		await rt.settlePending(8000);
		const wtC = rt.worktreeOf(cId);
		expect(
			wtC && existsSync(wtC.path),
			`前置：C 必须带真 worktree：${JSON.stringify(wtC)}`,
		).toBeTruthy();
		for (const state of ["queued", "active"] as const) {
			const cLedger = readTaskLedger(fixture.paths);
			const cRow = expectDefined(cLedger.get(cId), "前置：cRow 必须存在");
			expect(cRow, "前置：账本上必须有 C 这一行").not.toBe(undefined);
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
			expect(
				!refusedMerge.ok && refusedMerge.message.includes("not finished yet"),
				`${state} 行仍有执行凭据，merge 必须拒绝：${refusedMerge.message}`,
			).toBeTruthy();
			const refusedDrop = rt.discardWorktree(cId);
			expect(
				!refusedDrop.ok && refusedDrop.message.includes("not finished yet"),
				`${state} 行仍有执行凭据，drop 必须拒绝：${refusedDrop.message}`,
			).toBeTruthy();
		}
		rt.discardWorktree(cId, { force: true });
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
// ---------------------------------------------------------------- E11-E13：账本损坏必须可见、缺字段不得静默丢、临时文件要清理

it("task-ledger-persist/E14-0 字节账本：启动告警 + 两侧 get_task 回执 isError，绝不当成空账本", async () => {
	const fixture = freshProject("ledger-zero-byte");
	buildTeam(fixture);
	// 现场：文件存在但 0 字节（JSON.parse("") 失败）；旧码 reload 吞掉读错 → 内存空账本、零告警。
	writeFileSync(fixture.paths.tasks, "", "utf8");
	const before = ledgerBytes(fixture.paths);
	const warnings: string[] = [];
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-zero-byte",
			deliverToBoss: () => {},
			onWarning: (message) => warnings.push(message),
		}),
	);
	stubPool(rt);
	try {
		expect(
			warnings.some(
				(message) =>
					message.includes("Task ledger is corrupt") && message.includes("0 bytes"),
			),
			`0 字节账本必须在启动时告警，且写明 0 字节：${JSON.stringify(warnings)}`,
		).toBeTruthy();
		expect(
			sameBytes(ledgerBytes(fixture.paths), before),
			"0 字节账本必须逐字节不变（不得被内存空账本重写）",
		).toBeTruthy();
		const boss = createGetTaskTool(() => rt as unknown as StewardRuntime);
		const bossRes = await boss.execute(
			"zero-boss",
			{ taskId: "t-missing" },
			undefined,
			undefined,
			toolContext(),
		);
		expect(
			bossRes.isError,
			`boss 侧损坏账本必须标 isError：${JSON.stringify(bossRes)}`,
		).toBe(true);
		expect(
			firstText(bossRes.content).startsWith(TASK_LEDGER_UNREADABLE_PREFIX),
			`boss 侧必须回可辨认的读坏文案：${firstText(bossRes.content)}`,
		).toBeTruthy();
		expect(
			!firstText(bossRes.content).includes("找不到任务"),
			`损坏账本不得被当成「找不到任务」：${firstText(bossRes.content)}`,
		).toBeTruthy();
		expect(
			(bossRes.details as { ok?: boolean } | undefined)?.ok,
			"boss 侧损坏回执 details.ok 必须为 false",
		).toBe(false);
		const member = createMemberGetTaskTool((taskId) =>
			readMemberTasksFromDisk(fixture.paths.root, "w1", "worker", taskId),
		);
		const memberRes = await member.execute(
			"zero-member",
			{},
			undefined,
			undefined,
			toolContext(),
		);
		expect(
			memberRes.isError,
			`成员侧损坏账本必须标 isError：${JSON.stringify(memberRes)}`,
		).toBe(true);
		expect(
			firstText(memberRes.content).startsWith(
				MEMBER_TASK_LEDGER_UNREADABLE_PREFIX,
			),
			`成员侧必须回可辨认的读坏文案：${firstText(memberRes.content)}`,
		).toBeTruthy();
		// 直连 store：读坏后不能返回「空账本成功」的快照语义。
		const directStore = new TaskStore(stewardPaths(fixture.dir), {
			retry: NO_RETRY,
		});
		directStore.load();
		expect(
			directStore.readFault,
			"直连 store 必须记录读坏故障，而不是静默空账本",
		).not.toBe(undefined);
		expect(directStore.records.size, "前置：损坏账本不得凭空造出工单").toBe(0);
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/E16-损坏账本中断恢复：resumeTasks 只告警返回 0，绝不把整轮恢复抛断", async () => {
	for (const [label, corrupt] of [
		["0 bytes", ""],
		["坏 JSON", "{broken json"],
	] as const) {
		const fixture = freshProject(`ledger-resume-corrupt-${label}`);
		buildTeam(fixture);
		writeFileSync(
			expectDefined(fixture.paths.tasks, "前置：tasks 路径必须存在"),
			corrupt,
			"utf8",
		);
		const before = ledgerBytes(fixture.paths);
		const warnings: string[] = [];
		const rt = runtimeInternals(
			new StewardRuntime({
				cwd: fixture.dir,
				sessionId: "sess-resume-corrupt",
				deliverToBoss: () => {},
				onWarning: (message) => warnings.push(message),
			}),
		);
		stubPool(rt);
		try {
			// 旧码：预扫 readTaskLedger / readTasks 直接抛 TaskLedgerCorruptError，整轮恢复中断。
			let resumed: number;
			try {
				resumed = rt.tasks.resumeTasks([reloadRow("t-resume-corrupt")]);
			} catch (caught) {
				const error = asError(caught);
				expect(
					false,
					`${label} 账本下 resumeTasks 不得抛错：${error.message}`,
				).toBeTruthy();
				throw error;
			}
			expect(
				resumed,
				`${label} 账本下 resumeTasks 应返回 0，实际 ${resumed}`,
			).toBe(0);
			expect(
				warnings.some(
					(message) =>
						message.includes("interrupted-task recovery is paused") && message.includes("Task ledger is corrupt"),
				),
				`${label} 账本必须告警「中断恢复已暂停」且写明损坏：${JSON.stringify(warnings)}`,
			).toBeTruthy();
			expect(
				sameBytes(ledgerBytes(fixture.paths), before),
				`${label} 账本必须逐字节不变`,
			).toBeTruthy();
			expect(
				rt.tasks.resumeTasks(),
				`${label} 账本下无快照 resumeTasks 也应返回 0 而不是抛错`,
			).toBe(0);
		} finally {
			await rt.stopAndWait();
			rt.stop();
		}
	}
});
it("task-ledger-persist/E17-update_task 关闭期拒绝：长转短不删旧正文、长转长不写错配、恢复后正常", async () => {
	const fixture = freshProject("update-closing");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			deliverToBoss: () => {},
			onChange: () => {},
		}),
	);
	stubPool(rt);
	try {
		const long = "关闭期长正文。".repeat(200);
		const created = await rt.createTask("w1", long);
		const bodyPath = join(fixture.paths.root, "tasks", `${created.taskId}.md`);
		const beforeBody = readFileSync(bodyPath, "utf8");
		const beforeText = readTaskLedger(fixture.paths).get(created.taskId)?.text;
		expect(
			beforeBody === long && beforeText === long,
			"前置：长正文与账本正文应一致",
		).toBeTruthy();

		rt.closing = true;
		const closedShort = await rt.updateTask("boss", created.taskId, {
			goal: "关闭期短契约",
		});
		const closedLong = await rt.updateTask("boss", created.taskId, {
			goal: `${long}关闭期长契约`,
		});
		rt.closing = false;
		expect(
			closedShort.ok === false &&
				closedLong.ok === false &&
				String(closedShort.message).includes("shutting down"),
			`关闭期 update_task 必须拒绝：${JSON.stringify({ closedShort, closedLong })}`,
		).toBeTruthy();
		expect(readFileSync(bodyPath, "utf8"), "关闭期拒绝不得删改旧正文").toBe(
			beforeBody,
		);
		expect(
			readTaskLedger(fixture.paths).get(created.taskId)?.text,
			"关闭期拒绝不得改账本",
		).toBe(beforeText);
		expect(
			!existsSync(`${bodyPath}.${process.pid}.tmp`),
			"关闭期拒绝不得残留临时文件",
		).toBeTruthy();

		const after = await rt.updateTask("boss", created.taskId, {
			goal: `${long}关闭后恢复`,
		});
		expect(
			after.ok && readFileSync(bodyPath, "utf8").includes("关闭后恢复"),
			`关闭结束后 update_task 应恢复：${JSON.stringify(after)}`,
		).toBeTruthy();
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/E15-缺字段记录：读账本显式报错并保留原文件，不得静默跳过再固化丢失", async () => {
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
	const handEdited = {
		taskId: "t-hand-edited",
		text: "手工残行：target 被删",
		state: "active",
	};
	writeFileSync(
		fixture.paths.tasks,
		`${JSON.stringify({ version: 2, tasks: [keep, handEdited] }, null, 2)}\n`,
		"utf8",
	);
	const bytes = ledgerBytes(fixture.paths);
	const readError = failureOfSync(() => {
		readTaskLedger(fixture.paths);
	}, "预期必抛");
	expect(
		readError,
		"缺 target 的手工记录必须让读账本显式失败，而不是静默跳过",
	).not.toBe(undefined);
	expect(
		readError.message.includes("t-hand-edited") &&
			readError.message.includes("target"),
		`报错必须点名是哪条记录缺什么：${readError?.message}`,
	).toBeTruthy();
	expect(
		sameBytes(ledgerBytes(fixture.paths), bytes),
		"读错不得改动原账本字节",
	).toBeTruthy();
	const warnings: string[] = [];
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-missing-field",
			deliverToBoss: () => {},
			onWarning: (message) => warnings.push(message),
		}),
	);
	stubPool(rt);
	try {
		expect(
			warnings.some((message) => message.includes("t-hand-edited")),
			`启动告警必须点名残行：${JSON.stringify(warnings)}`,
		).toBeTruthy();
		let createError;
		try {
			await rt.createTask("w1", "缺字段账本上的新单");
		} catch (caught) {
			const error = asError(caught);
			createError = error;
		}
		expect(createError, "缺字段账本上建单不得假装成功").not.toBe(undefined);
		expect(
			sameBytes(ledgerBytes(fixture.paths), bytes),
			"建单失败后原账本（含残行）必须逐字节保留",
		).toBeTruthy();
		expect(
			readFileSync(fixture.paths.tasks, "utf8").includes("t-hand-edited"),
			"手工残行必须留在原文件里，等用户修复",
		).toBeTruthy();
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/K1-收尾 afterWrite 遇 closing：不补记 done 指标（与成员回合同一守卫）", async () => {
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
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-settle-closing",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const pendingEntry = {
		taskId,
		target: "w1",
		assigner: "boss",
		text: "closing 收尾",
		cancellation: new AbortController(),
	};
	// 非零用量桶：收尾会走 wroteMetricDone → afterWrite 补指标。
	const zero = {
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		cost: 0,
	};
	const used = {
		usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15 },
		cost: 0.001,
	};
	rt.usageTracker.activatePrimary(
		taskId,
		{
			member: "w1",
			generation: 1,
			role: "worker",
			department: "修复部",
			worktree: false,
			startedAt: 1,
		},
		zero,
	);
	rt.usageTracker.observeUsage("w1", 1, used);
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
		expect(
			rt.usageTracker.hasUnsettledBucket("w1", 1, taskId),
			"前置：必须存在非零待结算桶，否则 afterWrite 根本不会补指标",
		).toBeTruthy();
		tasksInternals(rt.tasks).settleDeliveredReport({
			taskId,
			pending: pendingEntry,
			reportPath: reportFile(fixture.paths, taskId),
			startedAt: 1,
			cleanupWarning: undefined,
		});
		expect(
			flipped,
			"前置：closing 必须在事务中途翻转（顶层早退已通过）",
		).toBeTruthy();
		expect(
			!readTaskMetrics(fixture.paths).some(
				(metric) => metric.taskId === taskId,
			),
			`closing 下不得再补记 done 指标：${JSON.stringify(readTaskMetrics(fixture.paths))}`,
		).toBeTruthy();
		const row = readTaskLedger(fixture.paths).get(taskId);
		expect(
			row?.state,
			`前置：账本仍应推进到待验收：${JSON.stringify(row)}`,
		).toBe("pending_review");
		expect(
			existsSync(reportFile(fixture.paths, taskId)),
			"前置：报告仍应已发布",
		).toBeTruthy();
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/E16-rename 失败：writeJsonAtomic 必须清掉自己的 *.tmp，不留垃圾", async () => {
	const created = freshProject("json-atomic-tmp");
	// 目标是个目录：临时文件能写出来，rename 一定失败（EISDIR/ENOTDIR）。
	const target = join(created.paths.root, "atomic-target-is-a-dir");
	mkdirSync(target, { recursive: true });
	const tmp = `${target}.${process.pid}.tmp`;
	const error = failureOfSync(() => {
		writeJsonAtomic(target, { version: 2, tasks: [] });
	}, "预期必抛");
	expect(error, "目标是目录时 writeJsonAtomic 必须失败").not.toBe(undefined);
	expect(
		!existsSync(tmp),
		`rename 失败后不得残留临时文件：${tmp}`,
	).toBeTruthy();
});
it("task-ledger-persist/F1-未知版本账本：两侧都必须显式报坏，不得 rack 侧当空表", async () => {
	const side = await readLedgerOnBothSides(
		"ledger-unknown-version",
		`${JSON.stringify({ version: 3, tasks: [] }, null, 2)}\n`,
	);
	assertBothDiagnose(side, "version", "版本 3");
});
it("task-ledger-persist/F2-tasks 非数组：两侧判定必须一致且可见", async () => {
	const side = await readLedgerOnBothSides(
		"ledger-tasks-not-array",
		`${JSON.stringify({ version: 2, tasks: { "t-x": { taskId: "t-x" } } }, null, 2)}\n`,
	);
	assertBothDiagnose(side, "tasks", "tasks 非数组");
});
it("task-ledger-persist/F3-单条 state 非法：两侧都必须点名该条记录，不得前台隐藏或 rack 硬当 active", async () => {
	const bad = await readLedgerOnBothSides(
		"ledger-bad-state",
		`${JSON.stringify(
			{
				version: 2,
				tasks: [
					{
						taskId: "t-bad-state",
						target: "w1",
						text: "手工改了状态",
						state: "donee",
					},
				],
			},
			null,
			2,
		)}\n`,
	);
	assertBothDiagnose(bad, "state", "state 非法");
	expect(
		bad.rackRecords === undefined ||
			!bad.rackRecords.some((r) => r.taskId === "t-bad-state"),
		"rack 侧不得把 state 非法的记录当可读记录返回",
	).toBeTruthy();
});
it("task-ledger-persist/F4-v2 缺省 state（旧包迁移残留行）：两侧都归一为 active 且可见，不得整条隐去", async () => {
	const missing = await readLedgerOnBothSides(
		"ledger-missing-state",
		`${JSON.stringify({ version: 2, tasks: [{ taskId: "t-no-state", target: "w1", text: "缺 state" }] }, null, 2)}\n`,
	);
	expect(
		!missing.rackText.startsWith(missing.prefix),
		`缺省 state 属于兼容降级，不得报坏：${missing.rackText}`,
	).toBeTruthy();
	expect(
		missing.rackText.includes("- t-no-state [active]"),
		`rack 侧必须归一为 active 并列出：${missing.rackText}`,
	).toBeTruthy();
	expect(
		missing.rackRecords?.some((r) => r.taskId === "t-no-state"),
		"rack 侧必须返回该条记录",
	).toBeTruthy();
	expect(
		firstText(missing.bossRes.content).includes("t-no-state"),
		`前台必须列出该条且不能静默隐去：${firstText(missing.bossRes.content)}`,
	).toBeTruthy();
});
it("task-ledger-persist/F5-合法兼容：v1 旧快照与旧 assigned-tasks.json（无 state）两侧都能读且归一为 active", async () => {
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
	expect(
		v1.bossRes.isError === false || v1.bossRes.isError === undefined,
		`v1 旧快照前台必须能读：${JSON.stringify(v1.bossRes)}`,
	).toBeTruthy();
	expect(
		firstText(v1.bossRes.content).includes("t-legacy-v1"),
		`v1 旧快照前台必须列出工单：${firstText(v1.bossRes.content)}`,
	).toBeTruthy();
	expect(
		!v1.rackText.startsWith(v1.prefix),
		`v1 旧快照 rack 侧不得报坏：${v1.rackText}`,
	).toBeTruthy();
	expect(
		v1.rackText.includes("- t-legacy-v1 [active]"),
		`rack 侧必须归一为 active：${v1.rackText}`,
	).toBeTruthy();

	// 旧 `assigned-tasks.json`（无 tasks.json、记录天然没有 state）：旧包必须照旧读，缺失 state 归一为 active。
	const legacy = freshProject("ledger-legacy-assigned");
	buildTeam(legacy);
	writeFileSync(
		legacy.paths.assignedTasks,
		`${JSON.stringify(
			{
				version: 1,
				tasks: [
					{
						taskId: "t-legacy-pkg",
						target: "w1",
						assigner: "m_fix",
						assignerLabel: "老周",
						text: "旧包工单",
					},
				],
			},
			null,
			2,
		)}\n`,
		"utf8",
	);
	const legacyBytes = readFileSync(legacy.paths.assignedTasks);
	const warnings: string[] = [];
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: legacy.dir,
			sessionId: "sess-legacy-assigned",
			deliverToBoss: () => {},
			onWarning: (message) => warnings.push(message),
		}),
	);
	stubPool(rt);
	try {
		expect(
			!warnings.some((message) => message.includes("Task ledger is corrupt")),
			`旧包合法、不得报损坏：${JSON.stringify(warnings)}`,
		).toBeTruthy();
		const boss = createGetTaskTool(() => rt as unknown as StewardRuntime);
		const bossRes = await boss.execute(
			"legacy-boss",
			{ taskId: "t-legacy-pkg" },
			undefined,
			undefined,
			toolContext(),
		);
		expect(
			firstText(bossRes.content).includes("t-legacy-pkg"),
			`旧包工单前台必须可见：${firstText(bossRes.content)}`,
		).toBeTruthy();
		expect(
			firstText(bossRes.content).includes("pending_review") ||
				firstText(bossRes.content).includes("active"),
			`旧包工单前台必须带归一后的状态：${firstText(bossRes.content)}`,
		).toBeTruthy();
		const rackText = readMemberTasksFromDisk(legacy.paths.root, "w1", "worker");
		expect(
			rackText.includes("- t-legacy-pkg [active]"),
			`旧包工单 rack 侧必须可见且归一为 active：${rackText}`,
		).toBeTruthy();
		expect(
			sameBytes(readFileSync(legacy.paths.assignedTasks), legacyBytes),
			"两侧读旧包都不得改动它",
		).toBeTruthy();
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
