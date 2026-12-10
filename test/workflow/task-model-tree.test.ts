import { afterEach, expect, it, vi } from "vitest";

/**
 * 文件级 `node:fs` 注入：只在 `:5235` state-paths 用例里让「目标为长正文文件」的 rename 抛错。
 * SUT（`src/project/atomic-file.ts`）是命名导入，所以命名导出与 `default` 必须同时包装；
 * 未命中规则一律透传真实现，`afterEach` 复位，污染范围仅限本文件。
 */
const fsFault = vi.hoisted(() => ({ failRenameTo: null as string | null, attempts: 0 }));
vi.mock("node:fs", async (importOriginal) => {
	const real = await importOriginal<typeof import("node:fs")>();
	const renameSync = (from: PathLike, to: PathLike): void => {
		if (fsFault.failRenameTo !== null && String(to) === fsFault.failRenameTo) {
			fsFault.attempts += 1;
			throw new Error("injected taskFile rename failure");
		}
		real.renameSync(from, to);
	};
	const patched = { ...real, renameSync };
	return { ...patched, default: patched };
});
afterEach(() => {
	fsFault.failRenameTo = null;
	fsFault.attempts = 0;
});
import type { StewardPaths } from "../../src/project/paths.ts";
import type { AssignedTaskRecord, TalkResult } from "../../src/workflow/runtime-types.ts";
import { assertRejects, buildSampleTeam, callTool, deferred, initGitRepo, rtOf, textOf, type LedgerTask, type TestRuntime } from "./_task-model-fixture.ts";
import { stewardPaths, createTeamDir, notesFile, taskBodyFile, taskBodyHint } from "../../src/project/paths.ts";
import * as __load0 from "../../src/rack/member-tasks.ts";
import * as __load7 from "../../src/team/authz.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam, writeBoard } from "../../src/team/team.ts";
import * as __load8 from "../../src/tools/boss/note.ts";
import * as __load11 from "../../src/tools/boss/plan.ts";
import * as __load5 from "../../src/tools/boss/rework-task.ts";
import * as __load9 from "../../src/tools/member/note.ts";
import * as __load6 from "../../src/tools/member/rework-task.ts";
import * as __load10 from "../../src/tools/wait.ts";
import * as __load2 from "../../src/workflow/brief.ts";
import * as injectModule from "../../src/workflow/inject.ts";

const { buildMemberState, MEMBER_TASK_MAX_CHARS, MEMBER_NOTES_MAX_CHARS, BOARD_MAX_CHARS } = injectModule;
import * as __load4 from "../../src/workflow/metrics.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import * as __load3 from "../../src/workflow/task-history.ts";
import * as __load1 from "../../src/workflow/task-store.ts";

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, type PathLike } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";

it("task-model/state-paths：命名团队的黑板/笔记/超长正文指路都指向本团队真实文件，默认与旧账本兼容", async () => {
	const { readMemberTasksFromDisk } = __load0;
	const { readTaskLedger, writeTaskLedger } = __load1;
	const dir = mkdtempSync(join(tmpdir(), "steward-tm-statepaths-"));
	try {
		const { paths } = buildSampleTeam(dir);
		// 命名团队：必须能用真实团队路径造出可读文件（而不是默认团队的 `.pi/steward/`）。
		const namedPaths = createTeamDir(dir, "alpha");
		ensureDirs(namedPaths);
		const namedTeam = loadTeam(namedPaths);
		hireMembers(namedTeam, namedPaths, [
			{ name: "m_fix", codename: "老周", role: "manager", department: "修复部" },
			{ name: "w1", codename: "阿岩", role: "worker", department: "修复部" },
		]);
		saveTeam(namedPaths, namedTeam);
		const longText = (max: number, unit: string): string => unit.repeat(Math.ceil((max + 400) / unit.length));
		const board = longText(BOARD_MAX_CHARS, "命名团队黑板行。");
		const notes = longText(MEMBER_NOTES_MAX_CHARS, "命名团队交接笔记。");
		writeBoard(namedPaths, board);
		writeFileSync(notesFile(namedPaths, "w1"), notes, "utf8");
		const longGoal = "命名团队超长工单正文。".repeat(Math.ceil((MEMBER_TASK_MAX_CHARS + 400) / 11));
		const bodyPath = taskBodyFile(namedPaths, "t-named-long");
		mkdirSync(join(namedPaths.root, "tasks"), { recursive: true });
		writeFileSync(bodyPath, longGoal, "utf8");

		const team = loadTeam(namedPaths);
		const entry = (taskId: string, text: string, taskFile: string | undefined) => ({
			taskId,
			assigner: "boss",
			assignerLabel: "boss",
			state: "active",
			text,
			...(taskFile ? { taskFile } : {}),
		} as unknown as Parameters<typeof buildMemberState>[0]["tasks"][number]);

		// 1) 三处截断指路：给出的是本团队真实绝对路径，且照提示 read 得到完整内容。
		const named = buildMemberState({
			member: team.members.w1!,
			team,
			statuses: [],
			paths: namedPaths,
			board,
			notes,
			tasks: [entry("t-named-long", longGoal, bodyPath)],
		}).state;
		const hints = [notesFile(namedPaths, "w1"), namedPaths.board, bodyPath];
		for (const hint of hints) expect(named.includes(`read ${hint}`), `命名团队指路应指向 ${hint}：${named.slice(0, 400)}`).toBeTruthy();
		expect(!named.includes("read .pi/steward/board.md") && !named.includes("read .pi/steward/notes/w1.md"), "命名团队不应再给默认团队的相对路径").toBeTruthy();
		expect(existsSync(namedPaths.board) && readFileSync(namedPaths.board, "utf8") === board, "黑板指路文件应可读且是完整内容").toBeTruthy();
		expect(readFileSync(notesFile(namedPaths, "w1"), "utf8"), "笔记指路文件应可读且是完整内容").toBe(notes);
		expect(readFileSync(bodyPath, "utf8"), "正文指路文件应可读且是完整内容").toBe(longGoal);

		// 2) 默认团队：路径统一落在 `.pi/steward/teams/default/`（绝对路径前缀正确、内容可读）。
		ensureDirs(paths);
		writeBoard(paths, board);
		writeFileSync(notesFile(paths, "w1"), notes, "utf8");
		const defBody = taskBodyFile(paths, "t-def-long");
		mkdirSync(join(paths.root, "tasks"), { recursive: true });
		writeFileSync(defBody, longGoal, "utf8");
		expect(defBody.startsWith(paths.root) && defBody.includes(".pi/steward/teams/default/tasks/"), `默认团队正文路径应在 .pi/steward/teams/default/tasks 下：${defBody}`).toBeTruthy();
		const defState = buildMemberState({
			member: team.members.w1!,
			team,
			statuses: [],
			paths,
			board,
			notes,
			tasks: [entry("t-def-long", longGoal, defBody)],
		}).state;
		for (const hint of [notesFile(paths, "w1"), paths.board, defBody]) {
			expect(defState.includes(`read ${hint}`), `默认团队指路应指向 ${hint}`).toBeTruthy();
			expect(existsSync(hint), `默认团队指路文件应存在：${hint}`).toBeTruthy();
		}

		// 2b) 隔离 checkout：指路必须是绝对路径，换个 cwd 也能打开（相对路径在 worktree 里会指错地方）。
		for (const hint of [notesFile(namedPaths, "w1"), namedPaths.board, bodyPath]) {
			expect(isAbsolute(hint), `指路必须是绝对路径才能在隔离 checkout 打开：${hint}`).toBeTruthy();
		}
		// 不用 process.chdir 验证：单测是多域名进程池，worker 的 cwd 一旦悬空（临时目录随后被删）
		// 会把后续跨进程域一起带红；绝对路径本身即保证任何 cwd 下都能打开。

		// 3) 账本里遗留的默认团队相对路径 + 本团队正文缺失：不得回退到默认团队的同 ID 正文，
		//    只保留 get_task 指路。旧三处写盘一直用本团队 paths.root，旧相对值本身就是指路 bug，
		//    靠它「救」会把 read 引到另一个团队的同序号正文（跨队串正文比不给指路更危险）。
		const legacyDir = join(dir, ".pi", "steward", "tasks");
		mkdirSync(legacyDir, { recursive: true });
		const legacyAbs = join(legacyDir, "t-legacy.md");
		writeFileSync(legacyAbs, longGoal, "utf8");
		// 默认团队同 ID 正文真实存在（正是旧回退会命中的那个文件），用来挡住跨队串正文回归。
		const defaultSameId = taskBodyFile(paths, "t-legacy");
		mkdirSync(join(paths.root, "tasks"), { recursive: true });
		writeFileSync(defaultSameId, longGoal, "utf8");
		rmSync(join(namedPaths.root, "tasks", "t-legacy.md"), { force: true });
		expect(taskBodyHint(namedPaths, "t-legacy"), "本团队正文缺失时不得派生指路路径").toBe(undefined);
		const legacyState = buildMemberState({
			member: team.members.w1!,
			team,
			statuses: [],
			paths: namedPaths,
			tasks: [entry("t-legacy", longGoal, ".pi/steward/tasks/t-legacy.md")],
		}).state;
		expect(legacyState.includes('get_task({ taskId: "t-legacy" })'), `缺正文仍应给 get_task 指路：${legacyState.slice(0, 300)}`).toBeTruthy();
		expect(!legacyState.includes(`read ${legacyAbs}`) && !legacyState.includes(`read ${defaultSameId}`), `缺正文时不得给任何 read 指路（尤其不能指向默认团队同 ID 正文）：${legacyState.slice(0, 300)}`).toBeTruthy();
		expect(!legacyState.includes("read .pi/steward/tasks/t-legacy.md"), "不得把账本里的旧相对路径原样抛给用户").toBeTruthy();

		// 4) 派活 + 更新落盘也按团队派生：命名团队里长正文写在本团队目录，短工单不留任何 taskFile 文件。
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, teamName: "alpha", deliverToBoss: () => {} }));
		rt.pool.runTask = async () => ({ status: "done", text: "ok" });
		const long = "命名团队派活长正文。".repeat(Math.ceil((MEMBER_TASK_MAX_CHARS + 400) / 10));
		const created = await rt.createTask("w1", long);
		const writePath = taskBodyFile(rt.paths, created.taskId);
		expect(existsSync(writePath) && readFileSync(writePath, "utf8") === long, `命名团队派活正文应落在 ${writePath}`).toBeTruthy();
		const rec = rt.assignedTasksOf("w1").find((item) => item.taskId === created.taskId);
		expect(rec?.taskFile, `账本应记绝对路径，实际 ${rec?.taskFile}`).toBe(writePath);
		const shortRes = await rt.createTask("w1", "短工单");
		const shortPath = taskBodyFile(namedPaths, shortRes.taskId);
		expect(!existsSync(shortPath), "短工单不应落盘正文文件").toBeTruthy();
		expect(!rt.assignedTasksOf("w1").find((item) => item.taskId === shortRes.taskId)?.taskFile, "短工单账本不应有 taskFile").toBeTruthy();
		const beforeUpdateIno = statSync(writePath).ino;
		const updated = await rt.updateTask("boss", created.taskId, { goal: `${long}补一句` });
		expect(updated.ok, `update_task 应成功：${JSON.stringify(updated)}`).toBeTruthy();
		expect(readFileSync(writePath, "utf8").includes("补一句"), "更新后长正文应写回同一团队目录").toBeTruthy();
		expect(statSync(writePath).ino, "更新正文必须原子替换（换 inode），不能原地半写").not.toBe(beforeUpdateIno);
		expect(!existsSync(`${writePath}.${process.pid}.tmp`), "更新成功后不得残留临时文件").toBeTruthy();
		const updatedRec = rt.assignedTasksOf("w1").find((item) => item.taskId === created.taskId);
		expect(updatedRec?.taskFile, `更新长正文后账本应仍是本团队绝对路径，实际 ${updatedRec?.taskFile}`).toBe(writePath);
		expect(isAbsolute(updatedRec?.taskFile ?? ""), `账本正文路径必须是绝对路径：${updatedRec?.taskFile}`).toBeTruthy();

		// 注入 rename 失败：旧正文逐字节不变，修改返回失败，且可重试；不能账本成功而文件还是旧文。
		const atomicBody = readFileSync(writePath, "utf8");
		fsFault.failRenameTo = writePath;
		let failed;
		try {
			failed = await rt.updateTask("boss", created.taskId, { goal: `${long}失败注入` });
		} finally {
			fsFault.failRenameTo = null;
		}
		const injected = fsFault.attempts > 0;
		expect(injected && failed.ok === false, `taskFile 原子替换失败必须让 update_task 失败：${JSON.stringify(failed)}`).toBeTruthy();
		expect(readFileSync(writePath, "utf8"), "原子替换失败必须保留旧正文逐字节不变").toBe(atomicBody);
		expect(!existsSync(`${writePath}.${process.pid}.tmp`), "原子替换失败后不得残留临时文件").toBeTruthy();
		const retried = await rt.updateTask("boss", created.taskId, { goal: `${long}重试成功` });
		expect(retried.ok && readFileSync(writePath, "utf8").includes("重试成功"), "故障恢复后更新应可重试").toBeTruthy();

		// 账本提交失败：正文与账本必须一起留在旧版本，回执不得成功；补偿仍在同一把锁内。
		const breakLedger = () => {
			const tmp = `${rt.paths.tasks}.${process.pid}.tmp`;
			rmSync(tmp, { recursive: true, force: true });
			mkdirSync(tmp, { recursive: true });
			return () => rmSync(tmp, { recursive: true, force: true });
		};
		const oldBody = readFileSync(writePath, "utf8");
		const oldText = rt.assignedTasksOf("w1").find((item) => item.taskId === created.taskId)?.text;
		const repairLong = breakLedger();
		const failedLong = await rt.updateTask("boss", created.taskId, { goal: `${long}账本失败长` });
		repairLong();
		expect(failedLong.ok, `账本写失败必须让 update_task 失败：${JSON.stringify(failedLong)}`).toBe(false);
		expect(readFileSync(writePath, "utf8"), "长→长账本失败必须恢复旧正文逐字节不变").toBe(oldBody);
		expect(rt.assignedTasksOf("w1").find((item) => item.taskId === created.taskId)?.text, "长→长账本失败必须保留旧账本正文").toBe(oldText);
		expect(!existsSync(`${writePath}.${process.pid}.tmp`), "长→长账本失败后不得残留正文临时文件").toBeTruthy();

		// 长→短：账本失败时旧账本仍引用旧正文，文件不能被提前 unlink；成功后旧文件清理。
		const repairShort = breakLedger();
		const failedShort = await rt.updateTask("boss", created.taskId, { goal: "短契约" });
		repairShort();
		expect(failedShort.ok, `长→短账本写失败必须失败：${JSON.stringify(failedShort)}`).toBe(false);
		expect(readFileSync(writePath, "utf8"), "长→短账本失败必须保留旧正文文件").toBe(oldBody);
		expect(rt.assignedTasksOf("w1").find((item) => item.taskId === created.taskId)?.taskFile, "长→短账本失败时旧账本必须仍指向旧正文").toBe(writePath);
		const shortOk = await rt.updateTask("boss", created.taskId, { goal: "短契约" });
		expect(shortOk.ok, `长→短成功路径应通过：${JSON.stringify(shortOk)}`).toBeTruthy();
		expect(!rt.assignedTasksOf("w1").find((item) => item.taskId === created.taskId)?.taskFile, "长→短成功后账本应删除 taskFile").toBeTruthy();
		expect(!existsSync(writePath), "长→短成功后旧正文文件应清理").toBeTruthy();

		// 原本无外置正文 → 长：账本失败不得留下偷跑的正文，成功后才可见。
		const plain = await rt.createTask("w1", "短任务");
		const plainPath = taskBodyFile(rt.paths, plain.taskId);
		expect(!existsSync(plainPath), "前置：短任务不应有外置正文").toBeTruthy();
		const repairPlain = breakLedger();
		const failedPlainLong = await rt.updateTask("boss", plain.taskId, { goal: `${long}无正文账本失败` });
		repairPlain();
		expect(failedPlainLong.ok, `无正文→长账本写失败必须失败：${JSON.stringify(failedPlainLong)}`).toBe(false);
		expect(!existsSync(plainPath), "无正文→长账本失败不得留下新正文").toBeTruthy();
		expect(rt.assignedTasksOf("w1").find((item) => item.taskId === plain.taskId)?.text, "无正文→长账本失败必须保留短账本正文").toBe("短任务");
		const plainLongOk = await rt.updateTask("boss", plain.taskId, { goal: `${long}无正文成功` });
		expect(plainLongOk.ok && existsSync(plainPath), "无正文→长账本成功后正文应可见").toBeTruthy();

		// 账本是权威：正文文件被留成旧/错版本时，read 指路回退 get_task，不让成员按错文件取契约。
		const ledgerContract = rt.assignedTasksOf("w1").find((item) => item.taskId === plain.taskId)?.text;
		writeFileSync(plainPath, "过期正文\n", "utf8");
		expect(taskBodyHint(rt.paths, plain.taskId, ledgerContract), "正文与账本不一致时必须撤销 read 指路").toBe(undefined);

		// 直属父任务指路：前台与 rack 共用同一契约——本团队派生路径且正文与账本一致；
		// 旧账本里跨团队的 taskFile 值一律不信。
		const parent = await rt.createTask("w1", long, undefined, undefined, { title: "父任务指路" });
		await rt.createTask("m_fix", "子任务", undefined, undefined, {
			title: "子任务",
			parentTaskId: parent.taskId,
		});
		const parentPath = taskBodyFile(rt.paths, parent.taskId);
		const parentText = rt.assignedTasksOf("w1").find((item) => item.taskId === parent.taskId)?.text;
		expect(existsSync(parentPath) && readFileSync(parentPath, "utf8") === parentText, "前置：父任务长正文应存在且与账本一致").toBeTruthy();
		const parentState = rt.memberContextOf("m_fix", false)?.state ?? "";
		expect(parentState.includes(`read ${parentPath}`), `前台父任务指路应指向本团队正文：${parentState.slice(0, 500)}`).toBeTruthy();
		const rackParent = readMemberTasksFromDisk(rt.paths.root, "m_fix", "manager", parent.taskId);
		expect(rackParent.includes(`Task file: ${parentPath}`), `rack 父任务指路应指向本团队正文：${rackParent.slice(0, 500)}`).toBeTruthy();

		// 把账本 taskFile 改成默认团队的同 ID 正文（内容故意正确），再让本团队正文错配；
		// 前台与 rack 都必须忽略旧值、且不提示错配文件。
		const wrongParentPath = taskBodyFile(paths, parent.taskId);
		mkdirSync(join(paths.root, "tasks"), { recursive: true });
		writeFileSync(wrongParentPath, parentText!, "utf8");
		const parentLedger = readTaskLedger(rt.paths);
		const parentRow = parentLedger.get(parent.taskId);
		if (parentRow) parentRow.taskFile = wrongParentPath;
		writeTaskLedger(rt.paths, parentLedger);
		rt.tasks.reloadAssignedTasks(true);
		writeFileSync(parentPath, "过期父正文\n", "utf8");
		const mismatchState = rt.memberContextOf("m_fix", false)?.state ?? "";
		expect(!mismatchState.includes(`read ${parentPath}`) && !mismatchState.includes(`read ${wrongParentPath}`), `前台父正文错配时不得给任何 read 指路：${mismatchState.slice(0, 500)}`).toBeTruthy();
		const mismatchRack = readMemberTasksFromDisk(rt.paths.root, "m_fix", "manager", parent.taskId);
		expect(!mismatchRack.includes("Task file: "), `rack 父正文错配时不得给任务文件指路：${mismatchRack.slice(0, 500)}`).toBeTruthy();

		// 恢复正常正文后，两端都只认本团队派生路径，不认账本里默认团队的旧 taskFile。
		writeFileSync(parentPath, parentText!, "utf8");
		const restoredState = rt.memberContextOf("m_fix", false)?.state ?? "";
		expect(restoredState.includes(`read ${parentPath}`) && !restoredState.includes(`read ${wrongParentPath}`), `恢复后前台应指回本团队正文：${restoredState.slice(0, 500)}`).toBeTruthy();
		const restoredRack = readMemberTasksFromDisk(rt.paths.root, "m_fix", "manager", parent.taskId);
		expect(restoredRack.includes(`Task file: ${parentPath}`) && !restoredRack.includes(wrongParentPath), `恢复后 rack 应指回本团队正文：${restoredRack.slice(0, 500)}`).toBeTruthy();

		// 5) 旧 `.steward/teams/default/` 布局：路径由 projectStewardRoot 决定，指路必须跟着旧目录走。
		const legacyRoot = mkdtempSync(join(tmpdir(), "steward-tm-legacyroot-"));
		try {
			mkdirSync(join(legacyRoot, ".steward/teams/default"), { recursive: true });
			writeFileSync(join(legacyRoot, ".steward/teams/default/team.json"), JSON.stringify({ version: 1, members: {} }), "utf8");
			const legacyPaths = stewardPaths(legacyRoot, "default");
			expect(legacyPaths.root, `旧布局应继续落在 .steward/teams/default：${legacyPaths.root}`).toBe(join(legacyRoot, ".steward/teams/default"));
			expect(legacyPaths.board, `旧布局黑板路径应在 .steward/teams/default 下：${legacyPaths.board}`).toBe(join(legacyRoot, ".steward/teams/default", "board.md"));
			const legacyHint = buildMemberState({
				member: team.members.w1!,
				team,
				statuses: [],
				paths: legacyPaths,
				board,
				tasks: [],
			}).state;
			expect(legacyHint.includes(`read ${legacyPaths.board}`) && !legacyHint.includes("read .pi/steward/board.md"), `旧 .steward 布局应给旧目录真实路径：${legacyHint.slice(0, 200)}`).toBeTruthy();
		} finally {
			rmSync(legacyRoot, { recursive: true, force: true });
		}
		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/assign-prefix：生产端英文派活前缀，历史中文前缀任务文本仍原样可见", async () => {
	const { readTaskLedger, writeTaskLedger } = __load1;

	const dir = mkdtempSync(join(tmpdir(), "steward-assign-prefix-"));
	try {
		const { paths } = buildSampleTeam(dir);
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} }));
		const sent: string[] = [];
		rt.pool.runTask = async (_name, text) => {
			sent.push(text);
			return { status: "done", text: "交付完成" };
		};
		rt.pool.insert = async (_name, text) => {
			sent.push(text);
			return "";
		};
		rt.pool.setContext = async () => {};
		rt.pool.say = async () => {};
		try {
			// 1) 新派活走英文前缀，且旧中文前缀在生产端消失
			const t = await rt.createTask("w1", "改缓存淘汰策略并补单测", "m_fix");
			await rt.settlePending(2000);
			expect(sent.some((text) => text.includes(`New task ${t.taskId}`)), `派活触发消息应使用英文前缀：${sent.join(" | ")}`).toBeTruthy();
			expect(sent.every((text) => !text.includes("新增任务 ")), `生产端不得再发中文派活前缀：${sent.join(" | ")}`).toBeTruthy();

			// 2) 历史行仍是中文前缀正文：读取侧原样透传，不得丢正文或改写行
			const ledger = readTaskLedger(paths);
			const row = ledger.get(t.taskId);
			expect(row, "前置：任务行必须存在").toBeDefined();
			row!.text = `[from boss]\n新增任务 ${t.taskId}（详情见下方最新状态块 [TASKS]）`;
			writeTaskLedger(paths, ledger);
			expect(rt.getTaskText({ taskId: t.taskId }).includes(`新增任务 ${t.taskId}`), "前台 getTaskText 必须原样保留历史中文前缀正文").toBeTruthy();
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/task-tree-and-title：三级任务树自动继承、显式 parentTaskId 校验、≤20 字 title 与历史/指标持久化", async () => {
	const { normalizeTaskTitle, deriveTaskTitle } = __load2;
	const { readTaskHistory } = __load3;
	const { readTaskMetrics } = __load4;
	const { readTaskLedger } = __load1;

	expect(normalizeTaskTitle("  重构缓存模块  "), "title 应去除首尾空白").toBe("重构缓存模块");
	const clampedTitle: string | undefined = normalizeTaskTitle("一二三四五六七八九十一二三四五六七八九十超长");
	expect([...(clampedTitle ?? "")].length === 20 && clampedTitle?.endsWith("…"), "超长 title 应按码点截断至 20 字并以省略号标记，不能静默腰斩").toBeTruthy();
	expect(deriveTaskTitle(undefined, "修好登录态刷新边界问题并补充完整集成回归测试").length, "缺省 title 应从 goal 自动派生 ≤20 字").toBeLessThanOrEqual(20);

	const dir = mkdtempSync(join(tmpdir(), "steward-task-tree-"));
	try {
		const { paths } = buildSampleTeam(dir);
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} }));
		rt.pool.runTask = async () => ({ status: "done", text: "交付完成" });
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.setContext = async () => {};
		try {
			// 1) boss 建根任务（带 title）
			const root = await rt.createTask("boss", "完成缓存架构整体升级并验收", undefined, undefined, {
				title: "缓存架构整体升级",
			});
			expect(root.title === "缓存架构整体升级" && root.rootTaskId === root.taskId && !root.parentTaskId, `根任务树元数据错误：${JSON.stringify(root)}`).toBeTruthy();

			// 2) boss 派一级任务给 m_fix（省略 parentTaskId，自动挂到 boss 当前根任务）
			const l1 = await rt.createTask("m_fix", "统筹缓存层拆分与压测", "boss", undefined, {
				title: "缓存层拆分统筹",
			});
			expect(l1.parentTaskId === root.taskId && l1.rootTaskId === root.taskId, `一级任务应自动继承根任务：${JSON.stringify(l1)}`).toBeTruthy();

			// 3) m_fix 派二级子任务给 w1（省略 parentTaskId，自动挂到 m_fix 当前激活任务）
			const l2 = await rt.createTask("w1", "实现分段锁淘汰策略并补单测", "m_fix", undefined, {
				title: "实现分段锁淘汰策略并补齐全部并发单测回归用例验证",
			});
			expect([...(l2.title ?? "")].length, `超长 title 应自动裁剪到 20 字，实际：${l2.title}`).toBe(20);
			expect(l2.parentTaskId === l1.taskId && l2.rootTaskId === root.taskId, `二级子任务应继承 l1 为父、root 为根：${JSON.stringify(l2)}`).toBeTruthy();

			// 4) 账本与 inFlightTasks 同步携带 title / parentTaskId / rootTaskId
			const ledger = readTaskLedger(paths);
			expect(ledger.get(l2.taskId)?.parentTaskId === l1.taskId && ledger.get(l2.taskId)?.rootTaskId === root.taskId, "tasks.json 应持久化父子与根任务 ID").toBeTruthy();
			const inflight = rt.inFlightTasks();
			const l2Flight = inflight.find((t) => t.taskId === l2.taskId);
			expect(l2Flight?.parentTaskId === l1.taskId && l2Flight?.rootTaskId === root.taskId && l2Flight?.title === l2.title, `inFlightTasks 应含完整树元数据：${JSON.stringify(l2Flight)}`).toBeTruthy();

			// 5) update_task 支持局部修改 title
			const upd = await rt.updateTask("m_fix", l2.taskId, { title: "分段锁淘汰与单测" });
			expect(upd.ok && readTaskLedger(paths).get(l2.taskId)?.title === "分段锁淘汰与单测", `update_task 应更新 title：${JSON.stringify(upd)}`).toBeTruthy();

			// 6) 非法跨人挂接父任务被拒绝
			let crossErr = "";
			try {
				await rt.createTask("w1", "越权挂接测试", "m_fix", undefined, { parentTaskId: root.taskId });
			} catch (err) {
				crossErr = (err as Error).message;
			}
			expect(crossErr.includes("is not one of your tasks"), `主管不得把子任务挂在非本人名下的父任务下：${crossErr}`).toBeTruthy();

			// 7) 结单后 history 与 metrics 均保留 title / parentTaskId / rootTaskId
			await rt.settlePending(3000);
			const fin = await rt.finishTask("m_fix", l2.taskId, { outcome: "done", summary: "分段锁已落地" });
			expect(fin.ok, `结单应成功：${fin.message}`).toBeTruthy();
			const hist = readTaskHistory(paths).find((h) => h.taskId === l2.taskId);
			expect(hist?.title === "分段锁淘汰与单测" && hist?.parentTaskId === l1.taskId && hist?.rootTaskId === root.taskId, `task-history.jsonl 应保留 title 与父/根任务 ID：${JSON.stringify(hist)}`).toBeTruthy();
			const metric = readTaskMetrics(paths).find((m) => m.taskId === l2.taskId);
			expect(metric?.parentTaskId === l1.taskId && metric?.rootTaskId === root.taskId, `metrics.jsonl 应保留父/根任务 ID：${JSON.stringify(metric)}`).toBeTruthy();
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/parent-default-ambiguity：多活跃父单必须显式指定，排队候选同样拒绝歧义且失败无副作用", async () => {
	const { readTaskLedger } = __load1;
	const dir = mkdtempSync(join(tmpdir(), "steward-parent-ambiguity-"));
	try {
		const { paths } = buildSampleTeam(dir);
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} }));
		// 让父单保持 active，避免 runTask 立刻完成把第一条父单推进 pending_review。
		rt.pool.runTask = async () => new Promise(() => {});
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.setContext = async () => {};
		try {
			// 1) boss 入口：两条活跃根单并存时，省略 parentTaskId 必须拒绝而不是静默挂到最新一条。
			const rootA = await rt.createTask("boss", "根目标 A");
			const rootB = await rt.createTask("boss", "根目标 B");
			const ledgerBeforeBoss = [...readTaskLedger(paths).keys()].sort().join("|");
			const pendingBeforeBoss = rt.pending.size;
			const worktreesBeforeBoss = rt.worktreeList().length;
			let bossErr = "";
			try {
				await rt.createTask("w1", "歧义子单", "boss");
			} catch (error) {
				bossErr = (error as Error).message;
			}
			expect(/Found multiple active parent tasks/.test(bossErr), `boss 多活跃根单应拒绝歧义，实际：${JSON.stringify(bossErr)}`).toBeTruthy();
			expect(bossErr.includes(rootA.taskId) && bossErr.includes(rootB.taskId), `歧义报错应列出两个候选：${bossErr}`).toBeTruthy();
			expect([...readTaskLedger(paths).keys()].sort().join("|"), "歧义拒绝不得写任务账本").toBe(ledgerBeforeBoss);
			expect(rt.pending.size, "歧义拒绝不得留下 pending 回合").toBe(pendingBeforeBoss);
			expect(rt.worktreeList().length, "歧义拒绝不得分配 worktree").toBe(worktreesBeforeBoss);

			// 2) manager 入口：名下两条活跃父单并存时同样拒绝；显式指定后父链与下游结单门禁仍按指定父单生效。
			const root = await rt.createTask("boss", "根目标 C");
			const parentA = await rt.createTask("m_fix", "父单 A", "boss", undefined, { parentTaskId: root.taskId });
			const parentB = await rt.createTask("m_fix", "父单 B", "boss", undefined, { parentTaskId: root.taskId });
			const managerLedger = readTaskLedger(paths);
			expect(parentA.parentTaskId === root.taskId && parentB.parentTaskId === root.taskId &&
					managerLedger.get(parentA.taskId)?.state === "active" && managerLedger.get(parentB.taskId)?.state === "active", `应稳定构造两条活跃 manager 父单：${JSON.stringify({ parentA, parentB, stateA: managerLedger.get(parentA.taskId)?.state, stateB: managerLedger.get(parentB.taskId)?.state })}`).toBeTruthy();
			const ledgerBeforeManager = [...readTaskLedger(paths).keys()].sort().join("|");
			const pendingBeforeManager = rt.pending.size;
			const worktreesBeforeManager = rt.worktreeList().length;
			let managerErr = "";
			try {
				await rt.createTask("w1", "歧义子单", "m_fix");
			} catch (error) {
				managerErr = (error as Error).message;
			}
			expect(/Found multiple active parent tasks/.test(managerErr), `manager 多活跃父单应拒绝歧义，实际：${JSON.stringify(managerErr)}`).toBeTruthy();
			expect(managerErr.includes(parentA.taskId) && managerErr.includes(parentB.taskId), `歧义报错应列出两个候选：${managerErr}`).toBeTruthy();
			expect([...readTaskLedger(paths).keys()].sort().join("|") === ledgerBeforeManager && rt.pending.size === pendingBeforeManager, "manager 歧义拒绝不得写账本或 pending").toBeTruthy();
			expect(rt.worktreeList().length, "manager 歧义拒绝不得分配 worktree").toBe(worktreesBeforeManager);

			const child = await rt.createTask("w1", "显式挂到父单 A", "m_fix", undefined, { parentTaskId: parentA.taskId });
			expect(child.parentTaskId === parentA.taskId && child.rootTaskId === root.taskId, `显式父链应保持：${JSON.stringify(child)}`).toBeTruthy();
			const blockedFinish = await rt.finishTask("boss", parentA.taskId, { outcome: "done" });
			expect(!blockedFinish.ok && blockedFinish.message.includes(child.taskId), `指定父单仍须被未结子单卡住结单：${blockedFinish.message}`).toBeTruthy();

			// 3) resolver 语义：活跃优先于排队；唯一候选自动挂载；无活跃时唯一排队回退；多个排队同样拒绝。
			const row = (taskId: string, state: "active" | "queued", createdAt: number, target = "m_fix"): AssignedTaskRecord => ({ taskId, target, state, createdAt, rootTaskId: taskId } as unknown as AssignedTaskRecord);
			const lineage = (tasks: ReadonlyMap<string, AssignedTaskRecord>, explicitParentId: string | undefined) => rt.tasks.resolveTaskLineage("child", "m_fix", false, explicitParentId, tasks);
			expect(lineage(new Map(), undefined).rootTaskId, "无候选时应把自身作为根单").toBe("child");
			expect(lineage(new Map([["q1", row("q1", "queued", 1)]]), undefined).parentTaskId, "唯一排队父单应自动回退挂载").toBe("q1");
			expect(lineage(new Map([["a1", row("a1", "active", 1)], ["q1", row("q1", "queued", 2)]]), undefined).parentTaskId, "活跃父单应优先于更新的排队父单").toBe("a1");
			expect(lineage(new Map([["a1", row("a1", "active", 1)], ["a2", row("a2", "active", 2)]]), "a1").parentTaskId, "显式指定应越过活跃歧义按旧父链挂接").toBe("a1");
			await assertRejects(
				async () => lineage(new Map([["a1", row("a1", "active", 1)], ["a2", row("a2", "active", 2)]]), undefined),
				/Found multiple active parent tasks/,
				"两个活跃候选不得静默选最新（含旧父链模式）",
			);
			await assertRejects(
				async () => lineage(new Map([["q1", row("q1", "queued", 1)], ["q2", row("q2", "queued", 2)]]), undefined),
				/multiple queued parent tasks/,
				"没有活跃父单时多个排队候选也不得静默选最新",
			);
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/member-parent-visibility：成员注入块先己后父只露 1 层标题，get_task 仅可查直属父任务且禁越级/跨兄弟", async () => {
	const { readMemberTasksFromDisk } = __load0;
	const dir = mkdtempSync(join(tmpdir(), "steward-parent-vis-"));
	try {
		const { paths } = buildSampleTeam(dir);
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} }));
		rt.pool.runTask = async () => new Promise(() => {});
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.setContext = async () => {};
		try {
			const root = await rt.createTask("boss", "顶层战略目标：重构全仓缓存与存储引擎", undefined, undefined, {
				title: "重构全仓缓存引擎",
			});
			const l1 = await rt.createTask("m_fix", "统筹修复部完成缓存淘汰算法与单测验证", "boss", undefined, {
				title: "缓存淘汰算法统筹",
			});
			const l2 = await rt.createTask("w1", "实现分段锁 LRU 淘汰与并发测试", "m_fix", undefined, {
				title: "实现分段锁LRU淘汰",
			});
			const sibling = await rt.createTask("w2", "编写缓存监控指标采集逻辑", "m_fix", undefined, {
				title: "编写缓存监控指标",
			});

			// 1) 成员注入块：先展示自己的任务正文，再在下方附 1 行直属上级任务标题；不暴露祖父或兄弟任务
			const w1Block = rt.memberContextOf("w1", false)?.state ?? "";
			const ownIdx = w1Block.indexOf("实现分段锁 LRU 淘汰与并发测试");
			const parentIdx = w1Block.indexOf(`Parent task: ${l1.taskId} · 缓存淘汰算法统筹`);
			expect(ownIdx > 0 && parentIdx > ownIdx, `成员块应先展示自己的任务再展示上级任务标题：\n${w1Block}`).toBeTruthy();
			expect(!w1Block.includes(root.taskId) && !w1Block.includes("顶层战略目标"), `成员块不得泄露祖父根任务：\n${w1Block}`).toBeTruthy();
			expect(!w1Block.includes(sibling.taskId) && !w1Block.includes("缓存监控指标"), `成员块不得泄露兄弟任务：\n${w1Block}`).toBeTruthy();

			// 2) 成员 get_task：列表带 parent=，按 taskId 可读自身与直属父任务（含完整正文），拒读祖父与兄弟任务
			const overview = readMemberTasksFromDisk(paths.root, "w1", "worker");
			expect(overview.includes(`parent=${l1.taskId}`) && overview.includes("实现分段锁LRU淘汰"), `成员 get_task 列表应含 parent 与 title：\n${overview}`).toBeTruthy();

			const ownDetail = readMemberTasksFromDisk(paths.root, "w1", "worker", l2.taskId);
			expect(ownDetail.includes("Title: 实现分段锁LRU淘汰") && ownDetail.includes(`Parent task: ${l1.taskId} · 缓存淘汰算法统筹`), `自身详情应带标题与Parent task: \n${ownDetail}`).toBeTruthy();

			const parentDetail = readMemberTasksFromDisk(paths.root, "w1", "worker", l1.taskId);
			expect(parentDetail.includes(`[PARENT TASK ${l1.taskId}]`) && parentDetail.includes("统筹修复部完成缓存淘汰算法与单测验证"), `成员按 taskId 应可只读查看直属父任务全文：\n${parentDetail}`).toBeTruthy();

			const grandParentRefused = readMemberTasksFromDisk(paths.root, "w1", "worker", root.taskId);
			expect(grandParentRefused.includes("No unclosed tasks you can view"), `成员不得越级读取祖父任务：${grandParentRefused}`).toBeTruthy();

			const siblingRefused = readMemberTasksFromDisk(paths.root, "w1", "worker", sibling.taskId);
			expect(siblingRefused.includes("No unclosed tasks you can view"), `成员不得读取兄弟子任务：${siblingRefused}`).toBeTruthy();

			// 3) 名下仍有未结子单时，父任务不能直接结为 done；若父任务取消进入 task-history.jsonl，仍在途的子任务执行人依然能查到直属父任务
			const blockedDone = await rt.finishTask("boss", l1.taskId, { outcome: "done", summary: "统筹阶段已收口" });
			expect(!blockedDone.ok && blockedDone.message.includes(l2.taskId), `有未结子单时父任务不得直接结为 done：${blockedDone.message}`).toBeTruthy();
			const cancelledParent = await rt.finishTask("boss", l1.taskId, { outcome: "cancelled", summary: "统筹阶段已收口" });
			expect(cancelledParent.ok, `取消父任务应成功：${cancelledParent.message}`).toBeTruthy();
			const closedParentDetail = readMemberTasksFromDisk(paths.root, "w1", "worker", l1.taskId);
			expect(closedParentDetail.includes(`[PARENT TASK ${l1.taskId}]`) && closedParentDetail.includes("finished cancelled") && closedParentDetail.includes("统筹阶段已收口"), `父任务结单后成员仍应可查阅直属父任务历史：\n${closedParentDetail}`).toBeTruthy();
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/rework-task-decoupled：talk 纯净化绝不误激活单条 pending_review，rework_task 显式打回并重挂 worktree", async () => {
	const { createReworkTaskTool } = __load5;
	const { createMemberReworkTaskTool } = __load6;
	const { authorize } = __load7;

	const dir = initGitRepo("steward-rework-decoupled-");
	try {
		buildSampleTeam(dir);
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-rework-decoupled", deliverToBoss: () => {} }));
		const inserts: Array<{ name: string; text: string }> = [];
		let runs = 0;
		const observedDirs: Array<{ runs: number; dir: string | undefined; prompt: string }> = [];
		rt.pool.insert = async (name, text) => {
			inserts.push({ name, text });
			return "";
		};
		rt.pool.say = async () => {};
		rt.pool.runTask = async (name, prompt) => {
			runs += 1;
			observedDirs.push({ runs, dir: rt.pool.memberDir(name), prompt });
			return { status: "done", text: `第 ${runs} 轮完成` };
		};

		// 权限校验：仅 boss 与原派活部长可 rework_task
		expect(authorize(rt.team, { from: "boss", action: "rework_task", assigner: "m_fix" }).ok, "boss 应可 rework_task").toBeTruthy();
		expect(authorize(rt.team, { from: "m_fix", action: "rework_task", assigner: "m_fix" }).ok, "原派活部长应可 rework_task").toBeTruthy();
		expect(!authorize(rt.team, { from: "m_rev", action: "rework_task", assigner: "m_fix" }).ok, "非派活部长不得 rework_task").toBeTruthy();
		expect(!authorize(rt.team, { from: "w1", action: "rework_task", assigner: "w1" }).ok, "普通成员不得 rework_task").toBeTruthy();

		const bossRoot = await rt.createTask("boss", "顶层根任务");
		const t1 = await rt.createTask("w1", "修复边界分支", undefined, undefined, { isolate: true });
		await rt.settlePending(3000);
		const wt = rt.worktreeOf(t1.taskId);
		expect(wt && rt.assignedTasksOf("w1")[0]?.state === "pending_review", "前置：隔离单应进入 pending_review").toBeTruthy();

		// 1) 验收前用 talk 询问事实（无论是否传 taskId）：绝不能把 pending_review 翻成 active，也不重跑、不切 worktree。
		const ask1 = await rt.sendTalk("boss", "w1", "你改动的边界条件具体在哪一行？");
		const ask2 = await rt.sendTalk("boss", "w1", "顺便确认下缓存失效分支测过没？", t1.taskId);
		expect(ask1.ok && ask2.ok, `纯 talk 应均成功：${JSON.stringify([ask1, ask2])}`).toBeTruthy();
		expect(runs, `纯 talk 不得触发返工重跑，实际 runs=${runs}`).toBe(1);
		expect(rt.assignedTasksOf("w1")[0]?.state, "纯 talk 后工单必须保持 pending_review").toBe("pending_review");
		expect(rt.pool.memberDir("w1"), "纯 talk 不得重挂隔离 worktree").toBe(undefined);
		expect(inserts.length === 2 && inserts[1]?.text.includes(`(task ${t1.taskId})`), "带 taskId 的纯 talk 仅作上下文标注").toBeTruthy();

		// 2) Boss 工具与 Member 工具校验：拒绝 boss 根任务，正常任务显式打回并切回原 worktree。
		const bossTool = createReworkTaskTool(() => rt as unknown as StewardRuntime);
		expect(bossTool.exposure, "boss rework_task 须声明 model-only").toBe("model-only");
		const rootRefused = await callTool(bossTool, "rw-root", { taskId: bossRoot.taskId, text: "重做" });
		expect(rootRefused.isError && (textOf(rootRefused)).includes("is the boss root task"), `不得对 boss 根任务调 rework_task：${JSON.stringify(rootRefused)}`).toBeTruthy();

		const rwRes = await callTool(bossTool, "rw-1", { taskId: t1.taskId, text: "补齐空数组边界单测" });
		expect(!rwRes.isError && rwRes.details?.status === "reworked", `rework_task 应成功打回：${JSON.stringify(rwRes)}`).toBeTruthy();
		await rt.settlePending(3000);
		expect(runs === 2 && observedDirs[1]?.dir === wt!.path, `rework_task 必须切回原 worktree 执行：${JSON.stringify(observedDirs)}`).toBeTruthy();
		expect(observedDirs[1]?.prompt.includes("get_task") && !observedDirs[1]?.prompt.includes("补齐空数组边界单测"), `起跑提示必须指向最新契约、不重贴旧返工正文：${observedDirs[1]?.prompt}`).toBeTruthy();

		// 3) Manager 侧工具发出 rework_task 事件帧
		const emitted: Array<{ kind: string; taskId?: string }> = [];
		const mgrTool = createMemberReworkTaskTool(1, (ev: { kind: string; taskId?: string }) => { emitted.push(ev); return true; });
		expect(mgrTool.exposure, "member rework_task 须声明 model-only").toBe("model-only");
		const mgrRes = await callTool(mgrTool, "rw-m1", { taskId: t1.taskId, text: "补齐日志断言" });
		expect(!mgrRes.isError && emitted.length === 1 && emitted[0]?.kind === "rework_task" && emitted[0]?.taskId === t1.taskId, `部长工具应发出 rework_task 帧：${JSON.stringify(emitted)}`).toBeTruthy();

		await rt.stopAndWait();
		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/contracts-symmetry：note 统一默认追加、wait 双侧描述准确、boss plan 支持多根任务 taskId", async () => {
	const { createNoteTool: createBossNoteTool } = __load8;
	const { createNoteTool: createMemberNoteTool } = __load9;
	const { createWaitTool } = __load10;
	const { createPlanTool: createBossPlanTool } = __load11;

	// 1) wait 工具参数描述：Boss 侧不能谎称 tasks「仅 manager 生效」
	const bossWait = createWaitTool("boss", () => undefined);
	const memberWait = createWaitTool("member", () => undefined);
	const bossTasksDesc = (bossWait.parameters.properties.tasks as { description?: string }).description ?? "";
	const memberTasksDesc = (memberWait.parameters.properties.tasks as { description?: string }).description ?? "";
	expect(!/仅 manager 生效|only applies to managers/.test(bossTasksDesc) && bossTasksDesc.includes('mode="all"'), `boss wait tasks 描述应准确：${bossTasksDesc}`).toBeTruthy();
	expect(/(?:仅 manager 生效|only applies to managers)/.test(memberTasksDesc) && memberTasksDesc.includes('mode="all"'), `member wait tasks 描述应准确：${memberTasksDesc}`).toBeTruthy();

	// 2) note 工具双侧核心参数统一为 target/text，Boss 默认 append 不覆写、传 replace 才整份覆写
	const dir = mkdtempSync(join(tmpdir(), "steward-contracts-sym-"));
	try {
		buildSampleTeam(dir);
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, deliverToBoss: () => {} }));
		rt.pool.setContext = async () => {};
		const bossNote = createBossNoteTool(() => rt as unknown as StewardRuntime);
		const memberNote = createMemberNoteTool(1, () => true);
		expect("target" in bossNote.parameters.properties && "text" in bossNote.parameters.properties && "mode" in bossNote.parameters.properties, "boss note 参数应为 target/text/mode").toBeTruthy();
		expect("target" in memberNote.parameters.properties && "text" in memberNote.parameters.properties, "member note 参数应为 target/text").toBeTruthy();

		const n1 = await callTool(bossNote, "n1", { target: "w1", text: "第一条交接背景" });
		const n2 = await callTool(bossNote, "n2", { target: "w1", text: "第二条补充风险" });
		expect(!n1.isError && !n2.isError, `boss note 默认追加应成功：${JSON.stringify([n1, n2])}`).toBeTruthy();
		const appended = rt.readNotes("w1") ?? "";
		expect(appended.includes("第一条交接背景") && appended.includes("第二条补充风险") && appended.includes("—— boss"), `boss note 默认应带署名追加而不覆写：\n${appended}`).toBeTruthy();

		const n3 = await callTool(bossNote, "n3", { target: "w1", text: "全新覆写正文", mode: "replace" });
		expect(!n3.isError, `boss note replace 应成功：${JSON.stringify(n3)}`).toBeTruthy();
		expect(rt.readNotes("w1"), `mode=replace 应整份覆写：${rt.readNotes("w1")}`).toBe("全新覆写正文");

		// 3) boss plan 支持显式 taskId 为多根任务分别维护 plan
		const bossPlan = createBossPlanTool(() => rt as unknown as StewardRuntime);
		expect("taskId" in bossPlan.parameters.properties, "boss plan 参数必须包含 taskId").toBeTruthy();
		const r1 = await rt.createTask("boss", "根任务 A");
		const r2 = await rt.createTask("boss", "根任务 B");
		const p1 = await callTool(bossPlan, "p1", {
				taskId: r1.taskId,
				steps: [
					{ title: "完成 A 的第一步", status: "in_progress" },
					{ title: "完成 A 的第二步", status: "pending" },
				],
			});
		const p2 = await callTool(bossPlan, "p2", {
				taskId: r2.taskId,
				steps: [
					{ title: "完成 B 的第一步", status: "done" },
					{ title: "完成 B 的第二步", status: "in_progress" },
				],
			});
		expect(!p1.isError && (p1.details as { taskId?: string } | undefined)?.taskId === r1.taskId, `r1 plan 应绑定到 r1：${JSON.stringify(p1)}`).toBeTruthy();
		expect(!p2.isError && (p2.details as { taskId?: string } | undefined)?.taskId === r2.taskId, `r2 plan 应绑定到 r2：${JSON.stringify(p2)}`).toBeTruthy();
		expect(rt.assignedTasks.get(r1.taskId)?.plan?.steps[0]?.title, "r1 的 plan 不应被 r2 覆盖").toBe("完成 A 的第一步");
		expect(rt.assignedTasks.get(r2.taskId)?.plan?.steps[1]?.title, "r2 应独立持有自己的 plan").toBe("完成 B 的第二步");

		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/two-phase-finish：finishTask 先中止回合再删活账本（await 期间零蒸发、防重入），settleTaskOutcome 单锁原子落报告与 metricStatus", async () => {
	const { readTaskLedger } = __load1;
	const dir = mkdtempSync(join(tmpdir(), "steward-two-phase-finish-"));
	try {
		const { paths } = buildSampleTeam(dir);
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} }));
		rt.pool.say = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.setContext = async () => {};
		const started = deferred<void>();
		const allowAbortDone = deferred<void>();
		let sawLiveRowDuringAbort = false;
		let reentryRefused = false;
		rt.pool.runTask = async (_name, _text, _opts, signal) => {
			started.resolve();
			await new Promise<void>((resolve) => {
				if (signal?.aborted) resolve();
				else signal?.addEventListener("abort", () => resolve(), { once: true });
			});
			await allowAbortDone.promise;
			return { status: "failed", text: "", error: "aborted" };
		};
		rt.pool.abort = async () => {};
		try {
			const created = await rt.createTask("w1", "两阶段取消防蒸发验证", "boss");
			await started.promise;

			// 发起 cancelled 结单：阶段 1 正在 await taskPromise 期间，tasks.json 必须仍保留活行，且同进程重入被拦
			const finishing = rt.finishTask("boss", created.taskId, { outcome: "cancelled", summary: "中断测试" });
			await new Promise((resolve) => setTimeout(resolve, 20));
			sawLiveRowDuringAbort = readTaskLedger(paths).has(created.taskId);
			const dup = await rt.finishTask("boss", created.taskId, { outcome: "cancelled" });
			reentryRefused = !dup.ok && dup.message.includes("is being settled");
			allowAbortDone.resolve();

			const done = await finishing;
			expect(sawLiveRowDuringAbort, "阶段 1 await abort 期间，tasks.json 活行必须仍在（零蒸发窗口）").toBeTruthy();
			expect(reentryRefused, "同进程并发二次 finishTask 应被防重入集合拦截").toBeTruthy();
			expect(done.ok, `两阶段取消应成功：${done.message}`).toBeTruthy();
			expect(!readTaskLedger(paths).has(created.taskId), "阶段 2 提交后活行应从 tasks.json 移除").toBeTruthy();
			expect(existsSync(created.reportPath), "阶段 2 同锁内应已落盘终版报告").toBeTruthy();

			// 验证 settleTaskOutcome 单锁内同时写入 metricStatus 与报告文件
			rt.pool.runTask = async () => ({ status: "done", text: "结论：单锁原子结算完成" });
			const t2 = await rt.createTask("w1", "单锁结算验证", "boss");
			await rt.settlePending(3000);
			const settledRow = readTaskLedger(paths).get(t2.taskId);
			expect(settledRow?.state === "pending_review" && settledRow?.metricStatus === "done", `应单锁一次写入 pending_review 与 metricStatus=done：${JSON.stringify(settledRow)}`).toBeTruthy();
			expect(existsSync(t2.reportPath) && readFileSync(t2.reportPath, "utf8").includes("单锁原子结算完成"), "报告应在同锁内落盘").toBeTruthy();
		} finally {
			allowAbortDone.resolve();
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/ancestry-guard：超窗/压缩后/账本读失败恢复三类场景下顶层单结单都必须被拦住", async () => {
	const { appendTaskHistory, readTaskHistory, readTaskHistoryAll } = __load3;
	const makeTree = async (dir: string): Promise<{ rt: TestRuntime; paths: StewardPaths; root: TalkResult; m1: TalkResult; m2: TalkResult; c: TalkResult }> => {
		const { paths } = buildSampleTeam(dir);
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} }));
		rt.pool.runTask = async () => ({ status: "done", text: "结论：子单交付完成" });
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.setContext = async () => {};
		// boss 根 R ← m_rev 顶层单 M1 ← m_fix 中间单 M2（结单进历史）← 活跃孙单 C
		const root = await rt.createTask("boss", "根任务：守卫验证");
		const m1 = await rt.createTask("m_rev", "顶层单：审查部收口", "boss");
		const m2 = await rt.createTask("m_fix", "中间单：修复部实现", "m_rev");
		await rt.settlePending(3000);
		const m2Fin = await rt.finishTask("m_rev", m2.taskId, { outcome: "done", summary: "中间单已完成" });
		expect(m2Fin.ok, `中间单应能正常结单：${m2Fin.message}`).toBeTruthy();
		const c = await rt.createTask("w1", "孙单：回归复测", "m_fix", undefined, { parentTaskId: m2.taskId });
		await rt.settlePending(3000);
		return { rt, paths, root, m1, m2, c };
	};
	const filler = (paths: StewardPaths, from: number, to: number): void => {
		const now = Date.now();
		for (let i = from; i < to; i += 1) {
			appendTaskHistory(paths, {
				version: 1,
				taskId: `fill-${i}`,
				assigner: "boss",
				assignerLabel: "boss",
				target: "w2",
				targetLabel: "阿青",
				department: "修复部",
				text: "历史填充记录",
				outcome: "done",
				createdAt: now,
				finishedAt: now,
				durationMs: 0,
				closedBy: "boss",
				closedByLabel: "boss",
			});
		}
	};
	const assertBlocked = async (rt: TestRuntime, m1: TalkResult, c: TalkResult, scene: string): Promise<void> => {
		const fin = await rt.finishTask("boss", m1.taskId, { outcome: "done", summary: "顶层单收口" });
		expect(!fin.ok && fin.message.includes("unsettled child task"), `${scene}：孙单仍在途时顶层单必须被拦住：${JSON.stringify(fin)}`).toBeTruthy();
		expect(rt.assignedTasks.has(c.taskId), `${scene}：拦结单后孙单必须仍在活账本里`).toBeTruthy();
	};
	// 场景 1：历史 520 条（未达 600 压缩阈值），中间父单被挤出最近 500 条读取窗口
	const d1 = mkdtempSync(join(tmpdir(), "steward-guard-window-"));
	try {
		const { rt, paths, m1, m2, c } = await makeTree(d1);
		try {
			filler(paths, 0, 520);
			expect(!readTaskHistory(paths, 500).some((h) => h.taskId === m2.taskId), "构造前提：中间单在最近 500 条窗口之外").toBeTruthy();
			expect(!readTaskHistory(paths).some((h) => h.taskId === m2.taskId), "构造前提：展示窗口（最近 200 条）也看不到中间单").toBeTruthy();
			await assertBlocked(rt, m1, c, "超窗场景");
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(d1, { recursive: true, force: true });
	}
	// 场景 2：追加越过 600 行触发落盘压缩，仍被活跃父链引用的中间父单必须活下来
	const d2 = mkdtempSync(join(tmpdir(), "steward-guard-compact-"));
	try {
		const { rt, paths, m1, m2, c } = await makeTree(d2);
		try {
			filler(paths, 0, 601);
			expect(!readTaskHistoryAll(paths).some((h) => h.taskId === "fill-0"), "压缩后窗口外普通历史应被裁掉").toBeTruthy();
			expect(readTaskHistoryAll(paths).some((h) => h.taskId === m2.taskId), "压缩后中间父单必须留在盘上").toBeTruthy();
			await assertBlocked(rt, m1, c, "压缩后场景");
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(d2, { recursive: true, force: true });
	}
	// 场景 3：账本短时不可读时不得压缩（否则父单被裁 + 恢复后拦不住）；恢复后下一轮压缩仍保留父单
	const d3 = mkdtempSync(join(tmpdir(), "steward-guard-ledger-"));
	try {
		const { rt, paths, m1, m2, c } = await makeTree(d3);
		try {
			const original = readFileSync(paths.tasks, "utf8");
			writeFileSync(paths.tasks, "{ 无法读取", "utf8");
			filler(paths, 0, 600);
			expect(readTaskHistoryAll(paths).some((h) => h.taskId === m2.taskId), "账本不可读期间中间父单不得被裁掉").toBeTruthy();
			expect(readTaskHistoryAll(paths).some((h) => h.taskId === "fill-0"), "账本不可读期间必须保守跳过裁剪").toBeTruthy();
			writeFileSync(paths.tasks, original, "utf8");
			filler(paths, 600, 601);
			expect(!readTaskHistoryAll(paths).some((h) => h.taskId === "fill-0"), "账本恢复后应恢复压缩").toBeTruthy();
			expect(readTaskHistoryAll(paths).some((h) => h.taskId === m2.taskId), "账本恢复后压缩仍须保留中间父单").toBeTruthy();
			await assertBlocked(rt, m1, c, "读失败恢复场景");
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(d3, { recursive: true, force: true });
	}
});

it("task-model/ancestry-guard-readfail：历史读失败不得放行结单、rootTaskId 短路不再限定 boss 根单", async () => {
		const buildTree = async (prefix: string): Promise<{ rt: TestRuntime; paths: StewardPaths; dir: string }> => {
			const dir = mkdtempSync(join(tmpdir(), prefix));
			const { paths } = buildSampleTeam(dir);
			const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} }));
			rt.pool.runTask = async () => ({ status: "done", text: "结论：子单交付完成" });
			rt.pool.insert = async () => "";
			rt.pool.say = async () => {};
			rt.pool.setContext = async () => {};
			return { dir, paths, rt };
		};
		// 场景 1：父链只在历史里，历史文件被目录占位（EISDIR）⇒ 结单必须失败而不是 ok:true
		const a = await buildTree("steward-readfail-eisdir-");
		try {
			await a.rt.createTask("boss", "根任务：读失败守卫");
			const m1 = await a.rt.createTask("m_rev", "顶层单：审查部收口", "boss");
			const m2 = await a.rt.createTask("m_fix", "中间单：修复部实现", "m_rev");
			await a.rt.settlePending(3000);
			const m2Fin = await a.rt.finishTask("m_rev", m2.taskId, { outcome: "done", summary: "中间单已完成" });
			expect(m2Fin.ok, `中间单应能正常结单：${m2Fin.message}`).toBeTruthy();
			const c = await a.rt.createTask("w1", "孙单：回归复测", "m_fix", undefined, { parentTaskId: m2.taskId });
			await a.rt.settlePending(3000);
			rmSync(a.paths.taskHistory, { force: true });
			mkdirSync(a.paths.taskHistory, { recursive: true });
			writeFileSync(join(a.paths.taskHistory, "sentinel"), "x");
			const fin = await a.rt.finishTask("boss", m1.taskId, { outcome: "done", summary: "顶层单收口" });
			expect(!fin.ok, `历史读失败时结单必须被拒绝：${JSON.stringify(fin)}`).toBeTruthy();
			expect(String(fin.message).includes("task history"), `读失败回执必须点明历史读取问题：${fin.message}`).toBeTruthy();
			expect(a.rt.assignedTasks.has(c.taskId), "读失败被拦后孙单必须仍在活账本里（不得误判结清）").toBeTruthy();
		} finally {
			a.rt.stop();
			rmSync(a.dir, { recursive: true, force: true });
		}
		// 场景 2：非 boss 根的成员单，孙单只带 rootTaskId（旧账本无 parentTaskId）也必须拦住
		const b = await buildTree("steward-rootid-member-");
		try {
			const t = await b.rt.createTask("w1", "成员根单", "boss");
			const y = await b.rt.createTask("w1", "成员孙单", "m_fix");
			await b.rt.settlePending(3000);
			const ledger = JSON.parse(readFileSync(b.paths.tasks, "utf8")) as { tasks: LedgerTask[] };
			const row = (ledger.tasks as LedgerTask[]).find((item: LedgerTask) => item.taskId === y.taskId);
			expect(row, "夹具记账里应能找到成员孙单").toBeTruthy();
			delete row!.parentTaskId;
			row!.rootTaskId = t.taskId;
			writeFileSync(b.paths.tasks, JSON.stringify(ledger), "utf8");
			const fin = await b.rt.finishTask("boss", t.taskId, { outcome: "done", summary: "成员根单收口" });
			expect(!fin.ok, `带 rootTaskId 的在途孙单必须拦住成员根单结单：${JSON.stringify(fin)}`).toBeTruthy();
			expect(b.rt.assignedTasks.has(y.taskId), "拦结单后孙单必须仍在活账本里").toBeTruthy();
		} finally {
			b.rt.stop();
			rmSync(b.dir, { recursive: true, force: true });
		}
	});

it("task-model/task-lineage-history-all：>200 条历史时显式挂旧父单成功、root 沿历史链推导、跨人父单仍被拒", async () => {
		const { appendTaskHistory, readTaskHistory } = __load3;
		const { readTaskLedger } = __load1;
		const dir = mkdtempSync(join(tmpdir(), "steward-lineage-all-"));
		try {
			const { paths } = buildSampleTeam(dir);
			const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} }));
			rt.pool.runTask = async () => ({ status: "done", text: "交付完成" });
			rt.pool.insert = async () => "";
			rt.pool.say = async () => {};
			rt.pool.setContext = async () => {};
			const hist = (taskId: string, target: string, parentTaskId: string | undefined, rootTaskId: string | undefined, finishedAt: number): Parameters<typeof appendTaskHistory>[1] => ({
				version: 1,
				taskId,
				assigner: "boss",
				assignerLabel: "boss",
				target,
				targetLabel: target,
				department: "修复部",
				text: "历史正文",
				outcome: "done",
				createdAt: finishedAt - 1_000,
				finishedAt,
				durationMs: 1_000,
				closedBy: "boss",
				closedByLabel: "boss",
				...(parentTaskId ? { parentTaskId } : {}),
				...(rootTaskId ? { rootTaskId } : {}),
			});
			const base = 1_767_000_000_000;
			// 旧父链：根 ← 中间父单（只带 parentTaskId、不带 rootTaskId，root 必须靠沿历史链走到根）。
			appendTaskHistory(paths, hist("t-hist-root", "boss", undefined, undefined, base));
			appendTaskHistory(paths, hist("t-lineage-old-parent", "m_fix", "t-hist-root", undefined, base + 1));
			// 201 条更新的无关历史：把上面两条挤出 readTaskHistory 的默认 200 条窗口。
			for (let i = 0; i < 201; i += 1) {
				appendTaskHistory(paths, hist(`t-lineage-filler-${i}`, "boss", undefined, undefined, base + 10 + i));
			}
			// 默认窗口里放一条别人名下的历史父单：归属校验不得因为读全量而放宽。
			appendTaskHistory(paths, hist("t-lineage-foreign", "w2", "t-hist-root", "t-hist-root", base + 500));
			expect(readTaskHistory(paths).every((h) => h.taskId !== "t-lineage-old-parent"), "前置：旧父单必须落在 readTaskHistory 默认 200 条窗口之外").toBeTruthy();
			expect(readTaskHistory(paths).some((h) => h.taskId === "t-lineage-foreign"), "前置：跨人父单必须仍在默认窗口内").toBeTruthy();
			try {
				// 正常入口：m_fix 在 >200 条历史之后显式挂旧父单，root 应沿历史链推导到根。
				const child = await rt.createTask("w1", "沿历史父链补齐回归", "m_fix", undefined, {
					parentTaskId: "t-lineage-old-parent",
				});
				expect(child.parentTaskId === "t-lineage-old-parent" && child.rootTaskId === "t-hist-root", `显式旧父单必须挂上且 root 推导到根：${JSON.stringify(child)}`).toBeTruthy();
				expect(readTaskLedger(paths).get(child.taskId)?.rootTaskId, `账本必须持久化推导出的 rootTaskId：${JSON.stringify(readTaskLedger(paths).get(child.taskId))}`).toBe("t-hist-root");
				// 归属校验保留：挂在别人名下的历史父单仍然被拒（不得为了读到就放宽）。
				let crossErr = "";
				try {
					await rt.createTask("w1", "跨人挂接历史父单", "m_fix", undefined, { parentTaskId: "t-lineage-foreign" });
				} catch (err) {
					crossErr = (err as Error).message;
				}
				expect(crossErr.includes("is not one of your tasks"), `跨人父单仍必须被拒：${crossErr}`).toBeTruthy();
			} finally {
				await rt.stopAndWait();
				rt.stop();
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
