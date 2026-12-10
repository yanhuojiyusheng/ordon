import { afterEach, expect, it, vi } from "vitest";

/**
 * File-level `node:fs` injection: only the `:5235` state-paths case makes the rename of "target is a long-body file" throw.
 * The SUT (`src/project/atomic-file.ts`) is imported by name, so the named exports and `default` must both be wrapped;
 * anything not matching a rule is passed through to the real implementation, `afterEach` restores it, and the blast radius is this file only.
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
		// Named team: real team paths must be able to produce a readable file (not the default team's `.pi/steward/`).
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

		// 1) The three truncation pointers: they give this team's real absolute path, and following the hint with read yields the full content.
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

		// 2) Default team: paths all land under `.pi/steward/teams/default/` (correct absolute prefix, readable content).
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

		// 2b) Isolated checkout: the pointer must be absolute so it opens from another cwd (a relative path points at the wrong place in a worktree).
		for (const hint of [notesFile(namedPaths, "w1"), namedPaths.board, bodyPath]) {
			expect(isAbsolute(hint), `指路必须是绝对路径才能在隔离 checkout 打开：${hint}`).toBeTruthy();
		}
		// Verified without process.chdir: the unit tests are a multi-domain worker pool, and once a worker's cwd dangles (its temp directory deleted afterwards)
		// it turns later cross-process domains red too; an absolute path already guarantees it opens from any cwd.

		// 3) A leftover default-team relative path in the ledger with this team's body missing: never fall back to the default team's body with the same ID,
		//    keep only the get_task pointer. The old three write sites always used this team's paths.root, so an old relative value is itself a pointer bug;
		//    "rescuing" it would point read at another team's body with the same sequence number (cross-team body leakage is worse than no pointer).
		const legacyDir = join(dir, ".pi", "steward", "tasks");
		mkdirSync(legacyDir, { recursive: true });
		const legacyAbs = join(legacyDir, "t-legacy.md");
		writeFileSync(legacyAbs, longGoal, "utf8");
		// A default-team body with the same ID really exists (exactly the file the old fallback would hit), to block cross-team body leakage regressions.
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

		// 4) Dispatch + update persistence are also derived per team: a long body in a named team lands in this team's directory, a short task leaves no taskFile at all.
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

		// Inject a rename failure: the old body stays byte-identical, the modification returns a failure, and it is retryable; the ledger must not succeed while the file is stale.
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

		// Ledger commit failure: body and ledger must both stay on the old version and the receipt must not claim success; the compensation still runs inside the same lock.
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

		// Long -> short: when the ledger write fails the old ledger still references the old body, so the file must not be unlinked early; after success the old file is cleaned up.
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

		// No external body at all -> long: a failed ledger write must leave no sneakily written body; it only becomes visible after success.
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

		// The ledger is authoritative: when the body file is left at a stale/wrong version, the read pointer falls back to get_task instead of letting the member read the wrong contract.
		const ledgerContract = rt.assignedTasksOf("w1").find((item) => item.taskId === plain.taskId)?.text;
		writeFileSync(plainPath, "过期正文\n", "utf8");
		expect(taskBodyHint(rt.paths, plain.taskId, ledgerContract), "正文与账本不一致时必须撤销 read 指路").toBe(undefined);

		// Direct-parent pointer: front desk and rack share one contract — a path derived from this team with a body matching the ledger;
		// cross-team taskFile values in an old ledger are never trusted.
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

		// Set the ledger taskFile to the default team's body with the same ID (deliberately correct content), then mismatch this team's body;
		// both front desk and rack must ignore the old value and must not point at the mismatched file.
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

		// Once the body is back to normal, both ends only accept this team's derived path and not the default-team taskFile left in the ledger.
		writeFileSync(parentPath, parentText!, "utf8");
		const restoredState = rt.memberContextOf("m_fix", false)?.state ?? "";
		expect(restoredState.includes(`read ${parentPath}`) && !restoredState.includes(`read ${wrongParentPath}`), `恢复后前台应指回本团队正文：${restoredState.slice(0, 500)}`).toBeTruthy();
		const restoredRack = readMemberTasksFromDisk(rt.paths.root, "m_fix", "manager", parent.taskId);
		expect(restoredRack.includes(`Task file: ${parentPath}`) && !restoredRack.includes(wrongParentPath), `恢复后 rack 应指回本团队正文：${restoredRack.slice(0, 500)}`).toBeTruthy();

		// 5) The old `.steward/teams/default/` layout: the path comes from projectStewardRoot, so the pointer must follow the old directory.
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
			// 1) New dispatches use the English prefix, and the old Chinese prefix is gone from the production side
			const t = await rt.createTask("w1", "改缓存淘汰策略并补单测", "m_fix");
			await rt.settlePending(2000);
			expect(sent.some((text) => text.includes(`New task ${t.taskId}`)), `派活触发消息应使用英文前缀：${sent.join(" | ")}`).toBeTruthy();
			expect(sent.every((text) => !text.includes("新增任务 ")), `生产端不得再发中文派活前缀：${sent.join(" | ")}`).toBeTruthy();

			// 2) Historical rows still hold Chinese-prefixed bodies: the read side passes them through verbatim and must not drop the body or rewrite the row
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
			// 1) boss creates a root task (with a title)
			const root = await rt.createTask("boss", "完成缓存架构整体升级并验收", undefined, undefined, {
				title: "缓存架构整体升级",
			});
			expect(root.title === "缓存架构整体升级" && root.rootTaskId === root.taskId && !root.parentTaskId, `根任务树元数据错误：${JSON.stringify(root)}`).toBeTruthy();

			// 2) boss dispatches a level-1 task to m_fix (parentTaskId omitted, so it attaches to boss's current root task)
			const l1 = await rt.createTask("m_fix", "统筹缓存层拆分与压测", "boss", undefined, {
				title: "缓存层拆分统筹",
			});
			expect(l1.parentTaskId === root.taskId && l1.rootTaskId === root.taskId, `一级任务应自动继承根任务：${JSON.stringify(l1)}`).toBeTruthy();

			// 3) m_fix dispatches a level-2 subtask to w1 (parentTaskId omitted, so it attaches to m_fix's currently active task)
			const l2 = await rt.createTask("w1", "实现分段锁淘汰策略并补单测", "m_fix", undefined, {
				title: "实现分段锁淘汰策略并补齐全部并发单测回归用例验证",
			});
			expect([...(l2.title ?? "")].length, `超长 title 应自动裁剪到 20 字，实际：${l2.title}`).toBe(20);
			expect(l2.parentTaskId === l1.taskId && l2.rootTaskId === root.taskId, `二级子任务应继承 l1 为父、root 为根：${JSON.stringify(l2)}`).toBeTruthy();

			// 4) The ledger and inFlightTasks both carry title / parentTaskId / rootTaskId
			const ledger = readTaskLedger(paths);
			expect(ledger.get(l2.taskId)?.parentTaskId === l1.taskId && ledger.get(l2.taskId)?.rootTaskId === root.taskId, "tasks.json 应持久化父子与根任务 ID").toBeTruthy();
			const inflight = rt.inFlightTasks();
			const l2Flight = inflight.find((t) => t.taskId === l2.taskId);
			expect(l2Flight?.parentTaskId === l1.taskId && l2Flight?.rootTaskId === root.taskId && l2Flight?.title === l2.title, `inFlightTasks 应含完整树元数据：${JSON.stringify(l2Flight)}`).toBeTruthy();

			// 5) update_task supports partially updating the title
			const upd = await rt.updateTask("m_fix", l2.taskId, { title: "分段锁淘汰与单测" });
			expect(upd.ok && readTaskLedger(paths).get(l2.taskId)?.title === "分段锁淘汰与单测", `update_task 应更新 title：${JSON.stringify(upd)}`).toBeTruthy();

			// 6) Attaching a parent task across people is rejected
			let crossErr = "";
			try {
				await rt.createTask("w1", "越权挂接测试", "m_fix", undefined, { parentTaskId: root.taskId });
			} catch (err) {
				crossErr = (err as Error).message;
			}
			expect(crossErr.includes("is not one of your tasks"), `主管不得把子任务挂在非本人名下的父任务下：${crossErr}`).toBeTruthy();

			// 7) After closing, both history and metrics keep title / parentTaskId / rootTaskId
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
		// Keep the parent task active so a runTask completion does not immediately push the first parent into pending_review.
		rt.pool.runTask = async () => new Promise(() => {});
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.setContext = async () => {};
		try {
			// 1) boss entry point: with two active root tasks, omitting parentTaskId must be rejected rather than silently attaching to the newest one.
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

			// 2) manager entry point: with two active parent tasks it is rejected the same way; once named explicitly, the parent chain and the downstream close gate still follow it.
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

			// 3) Resolver semantics: active beats queued; a sole candidate attaches automatically; with nothing active a sole queued task is the fallback; several queued are rejected too.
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

			// 1) Member injection block: show the member's own task body first, then one line with the direct supervisor's task title below; never expose grandparent or sibling tasks
			const w1Block = rt.memberContextOf("w1", false)?.state ?? "";
			const ownIdx = w1Block.indexOf("实现分段锁 LRU 淘汰与并发测试");
			const parentIdx = w1Block.indexOf(`Parent task: ${l1.taskId} · 缓存淘汰算法统筹`);
			expect(ownIdx > 0 && parentIdx > ownIdx, `成员块应先展示自己的任务再展示上级任务标题：\n${w1Block}`).toBeTruthy();
			expect(!w1Block.includes(root.taskId) && !w1Block.includes("顶层战略目标"), `成员块不得泄露祖父根任务：\n${w1Block}`).toBeTruthy();
			expect(!w1Block.includes(sibling.taskId) && !w1Block.includes("缓存监控指标"), `成员块不得泄露兄弟任务：\n${w1Block}`).toBeTruthy();

			// 2) Member get_task: the list carries parent=, a taskId reads the member's own and direct-parent tasks (full bodies included), and refuses grandparent and sibling tasks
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

			// 3) While the member still has open subtasks a parent task cannot close as done; if the parent is cancelled into task-history.jsonl, a still-running subtask's owner can still look up its direct parent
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

		// Permission check: only boss and the original dispatching manager may rework_task
		expect(authorize(rt.team, { from: "boss", action: "rework_task", assigner: "m_fix" }).ok, "boss 应可 rework_task").toBeTruthy();
		expect(authorize(rt.team, { from: "m_fix", action: "rework_task", assigner: "m_fix" }).ok, "原派活部长应可 rework_task").toBeTruthy();
		expect(!authorize(rt.team, { from: "m_rev", action: "rework_task", assigner: "m_fix" }).ok, "非派活部长不得 rework_task").toBeTruthy();
		expect(!authorize(rt.team, { from: "w1", action: "rework_task", assigner: "w1" }).ok, "普通成员不得 rework_task").toBeTruthy();

		const bossRoot = await rt.createTask("boss", "顶层根任务");
		const t1 = await rt.createTask("w1", "修复边界分支", undefined, undefined, { isolate: true });
		await rt.settlePending(3000);
		const wt = rt.worktreeOf(t1.taskId);
		expect(wt && rt.assignedTasksOf("w1")[0]?.state === "pending_review", "前置：隔离单应进入 pending_review").toBeTruthy();

		// 1) Ask a factual question with talk before review (with or without taskId): it must never flip pending_review to active, nor rerun, nor switch worktree.
		const ask1 = await rt.sendTalk("boss", "w1", "你改动的边界条件具体在哪一行？");
		const ask2 = await rt.sendTalk("boss", "w1", "顺便确认下缓存失效分支测过没？", t1.taskId);
		expect(ask1.ok && ask2.ok, `纯 talk 应均成功：${JSON.stringify([ask1, ask2])}`).toBeTruthy();
		expect(runs, `纯 talk 不得触发返工重跑，实际 runs=${runs}`).toBe(1);
		expect(rt.assignedTasksOf("w1")[0]?.state, "纯 talk 后工单必须保持 pending_review").toBe("pending_review");
		expect(rt.pool.memberDir("w1"), "纯 talk 不得重挂隔离 worktree").toBe(undefined);
		expect(inserts.length === 2 && inserts[1]?.text.includes(`(task ${t1.taskId})`), "带 taskId 的纯 talk 仅作上下文标注").toBeTruthy();

		// 2) Boss tool and Member tool checks: the boss root task is refused; a normal task is explicitly reworked and switched back to its original worktree.
		const bossTool = createReworkTaskTool(() => rt as unknown as StewardRuntime);
		expect(bossTool.exposure, "boss rework_task 须声明 model-only").toBe("model-only");
		const rootRefused = await callTool(bossTool, "rw-root", { taskId: bossRoot.taskId, text: "重做" });
		expect(rootRefused.isError && (textOf(rootRefused)).includes("is the boss root task"), `不得对 boss 根任务调 rework_task：${JSON.stringify(rootRefused)}`).toBeTruthy();

		const rwRes = await callTool(bossTool, "rw-1", { taskId: t1.taskId, text: "补齐空数组边界单测" });
		expect(!rwRes.isError && rwRes.details?.status === "reworked", `rework_task 应成功打回：${JSON.stringify(rwRes)}`).toBeTruthy();
		await rt.settlePending(3000);
		expect(runs === 2 && observedDirs[1]?.dir === wt!.path, `rework_task 必须切回原 worktree 执行：${JSON.stringify(observedDirs)}`).toBeTruthy();
		expect(observedDirs[1]?.prompt.includes("get_task") && !observedDirs[1]?.prompt.includes("补齐空数组边界单测"), `起跑提示必须指向最新契约、不重贴旧返工正文：${observedDirs[1]?.prompt}`).toBeTruthy();

		// 3) The manager-side tool emits a rework_task event frame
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

	// 1) wait tool parameter description: the Boss side must not claim tasks is "manager-only"
	const bossWait = createWaitTool("boss", () => undefined);
	const memberWait = createWaitTool("member", () => undefined);
	const bossTasksDesc = (bossWait.parameters.properties.tasks as { description?: string }).description ?? "";
	const memberTasksDesc = (memberWait.parameters.properties.tasks as { description?: string }).description ?? "";
	expect(!/仅 manager 生效|only applies to managers/.test(bossTasksDesc) && bossTasksDesc.includes('mode="all"'), `boss wait tasks 描述应准确：${bossTasksDesc}`).toBeTruthy();
	expect(/(?:仅 manager 生效|only applies to managers)/.test(memberTasksDesc) && memberTasksDesc.includes('mode="all"'), `member wait tasks 描述应准确：${memberTasksDesc}`).toBeTruthy();

	// 2) note tool: core parameters are target/text on both sides, Boss appends by default instead of overwriting, and only replace overwrites the whole file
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

		// 3) boss plan supports an explicit taskId to keep separate plans for several root tasks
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

			// Start a cancelled close: while phase 1 is awaiting taskPromise the live row must still be in tasks.json, and same-process re-entry is blocked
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

			// Verify settleTaskOutcome writes metricStatus and the report file together inside one lock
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
		// boss root R <- m_rev's top-level task M1 <- m_fix's intermediate task M2 (closed into history) <- active grandchild C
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
	// Scenario 1: 520 history rows (below the 600 compaction threshold), the intermediate parent is pushed out of the latest-500 read window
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
	// Scenario 2: appends cross 600 lines and trigger on-disk compaction; an intermediate parent still referenced by an active parent chain must survive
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
	// Scenario 3: nothing may be compacted while the ledger is briefly unreadable (otherwise the parent gets trimmed and the gate cannot block after recovery); the next compaction still keeps the parent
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
		// Scenario 1: the parent chain lives only in history and the history file is occupied by a directory (EISDIR) => the close must fail rather than return ok:true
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
		// Scenario 2: a member task below a non-boss root — a grandchild carrying only rootTaskId (an old ledger without parentTaskId) must still be blocked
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
			// Old parent chain: root <- intermediate parent (only parentTaskId, no rootTaskId, so the root must be walked up through the history chain).
			appendTaskHistory(paths, hist("t-hist-root", "boss", undefined, undefined, base));
			appendTaskHistory(paths, hist("t-lineage-old-parent", "m_fix", "t-hist-root", undefined, base + 1));
			// 201 newer unrelated history rows: push the two above out of readTaskHistory's default 200-row window.
			for (let i = 0; i < 201; i += 1) {
				appendTaskHistory(paths, hist(`t-lineage-filler-${i}`, "boss", undefined, undefined, base + 10 + i));
			}
			// Put a history parent owned by someone else inside the default window: ownership checks must not loosen just because everything is read.
			appendTaskHistory(paths, hist("t-lineage-foreign", "w2", "t-hist-root", "t-hist-root", base + 500));
			expect(readTaskHistory(paths).every((h) => h.taskId !== "t-lineage-old-parent"), "前置：旧父单必须落在 readTaskHistory 默认 200 条窗口之外").toBeTruthy();
			expect(readTaskHistory(paths).some((h) => h.taskId === "t-lineage-foreign"), "前置：跨人父单必须仍在默认窗口内").toBeTruthy();
			try {
				// Normal entry point: m_fix explicitly attaches the old parent after >200 history rows, and root is derived by walking the history chain up to the root.
				const child = await rt.createTask("w1", "沿历史父链补齐回归", "m_fix", undefined, {
					parentTaskId: "t-lineage-old-parent",
				});
				expect(child.parentTaskId === "t-lineage-old-parent" && child.rootTaskId === "t-hist-root", `显式旧父单必须挂上且 root 推导到根：${JSON.stringify(child)}`).toBeTruthy();
				expect(readTaskLedger(paths).get(child.taskId)?.rootTaskId, `账本必须持久化推导出的 rootTaskId：${JSON.stringify(readTaskLedger(paths).get(child.taskId))}`).toBe("t-hist-root");
				// Ownership checks hold: a history parent owned by someone else is still refused (reading it must not loosen the rule).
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
