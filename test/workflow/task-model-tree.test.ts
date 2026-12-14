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

it("task-model/state-paths: for a named team the board/notes/oversized-body pointers all resolve to this team's real files, and the default and legacy ledgers stay compatible", async () => {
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
			{ name: "m_fix", codename: "Wade", role: "manager", department: "fix" },
			{ name: "w1", codename: "Ash", role: "worker", department: "fix" },
		]);
		saveTeam(namedPaths, namedTeam);
		const longText = (max: number, unit: string): string => unit.repeat(Math.ceil((max + 400) / unit.length));
		const board = longText(BOARD_MAX_CHARS, "named-team board line.");
		const notes = longText(MEMBER_NOTES_MAX_CHARS, "named-team handover note.");
		writeBoard(namedPaths, board);
		const notePath = notesFile(namedPaths, "w1");
		mkdirSync(join(notePath, ".."), { recursive: true });
		writeFileSync(notePath, notes, "utf8");
		const longGoal = "named-team oversized task body.".repeat(Math.ceil((MEMBER_TASK_MAX_CHARS + 400) / 11));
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
		for (const hint of hints) expect(named.includes(`read ${hint}`), `the named-team pointer should resolve to ${hint}: ${named.slice(0, 400)}`).toBeTruthy();
		expect(!named.includes("read .pi/steward/board.md") && !named.includes("read .pi/steward/notes/w1.md"), "the named team must not hand out default-team relative paths").toBeTruthy();
		expect(existsSync(namedPaths.board) && readFileSync(namedPaths.board, "utf8") === board, "the board pointer file should be readable and complete").toBeTruthy();
		expect(readFileSync(notesFile(namedPaths, "w1"), "utf8"), "the notes pointer file should be readable and complete").toBe(notes);
		expect(readFileSync(bodyPath, "utf8"), "the body pointer file should be readable and complete").toBe(longGoal);

		// 2) Default team: paths all land under `.pi/steward/teams/default/` (correct absolute prefix, readable content).
		ensureDirs(paths);
		writeBoard(paths, board);
		const defaultNotePath = notesFile(paths, "w1");
		mkdirSync(join(defaultNotePath, ".."), { recursive: true });
		writeFileSync(defaultNotePath, notes, "utf8");
		const defBody = taskBodyFile(paths, "t-def-long");
		mkdirSync(join(paths.root, "tasks"), { recursive: true });
		writeFileSync(defBody, longGoal, "utf8");
		expect(defBody.startsWith(paths.root) && defBody.includes(".pi/steward/teams/default/tasks/"), `the default-team body path should live under .pi/steward/teams/default/tasks: ${defBody}`).toBeTruthy();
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
			expect(defState.includes(`read ${hint}`), `the default-team pointer should resolve to ${hint}`).toBeTruthy();
			expect(existsSync(hint), `the default-team pointer file should exist: ${hint}`).toBeTruthy();
		}

		// 2b) Isolated checkout: the pointer must be absolute so it opens from another cwd (a relative path points at the wrong place in a worktree).
		for (const hint of [notesFile(namedPaths, "w1"), namedPaths.board, bodyPath]) {
			expect(isAbsolute(hint), `the pointer must be an absolute path so an isolated checkout can open it: ${hint}`).toBeTruthy();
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
		expect(taskBodyHint(namedPaths, "t-legacy"), "a missing team body must not produce a pointer path").toBe(undefined);
		const legacyState = buildMemberState({
			member: team.members.w1!,
			team,
			statuses: [],
			paths: namedPaths,
			tasks: [entry("t-legacy", longGoal, ".pi/steward/tasks/t-legacy.md")],
		}).state;
		expect(legacyState.includes('get_task({ taskId: "t-legacy" })'), `a missing body should still get a get_task pointer: ${legacyState.slice(0, 300)}`).toBeTruthy();
		expect(!legacyState.includes(`read ${legacyAbs}`) && !legacyState.includes(`read ${defaultSameId}`), `a missing body must not produce any read pointer (especially not to the default team's same-id body): ${legacyState.slice(0, 300)}`).toBeTruthy();
		expect(!legacyState.includes("read .pi/steward/tasks/t-legacy.md"), "the legacy relative path from the ledger must not be shown to the user verbatim").toBeTruthy();

		// 4) Dispatch + update persistence are also derived per team: a long body in a named team lands in this team's directory, a short task leaves no taskFile at all.
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, teamName: "alpha", deliverToBoss: () => {} }));
		rt.pool.runTask = async () => ({ status: "done", text: "ok" });
		const long = "named-team dispatch body.".repeat(Math.ceil((MEMBER_TASK_MAX_CHARS + 400) / 10));
		const created = await rt.createTask("w1", long);
		const writePath = taskBodyFile(rt.paths, created.taskId);
		expect(existsSync(writePath) && readFileSync(writePath, "utf8") === long, `the named-team dispatch body should land at ${writePath}`).toBeTruthy();
		const rec = rt.assignedTasksOf("w1").find((item) => item.taskId === created.taskId);
		expect(rec?.taskFile, `the ledger should record an absolute path, actual ${rec?.taskFile}`).toBe(writePath);
		const shortRes = await rt.createTask("w1", "short task");
		const shortPath = taskBodyFile(namedPaths, shortRes.taskId);
		expect(!existsSync(shortPath), "a short task should not get an on-disk body file").toBeTruthy();
		expect(!rt.assignedTasksOf("w1").find((item) => item.taskId === shortRes.taskId)?.taskFile, "a short task ledger entry should have no taskFile").toBeTruthy();
		const beforeUpdateIno = statSync(writePath).ino;
		const updated = await rt.updateTask("boss", created.taskId, { goal: `${long} plus one sentence` });
		expect(updated.ok, `update_task should succeed: ${JSON.stringify(updated)}`).toBeTruthy();
		expect(readFileSync(writePath, "utf8").includes(" plus one sentence"), "an update should write the long body back into the same team directory").toBeTruthy();
		expect(statSync(writePath).ino, "a body update must replace atomically (new inode), never half-write in place").not.toBe(beforeUpdateIno);
		expect(!existsSync(`${writePath}.${process.pid}.tmp`), "no temp file may remain after a successful update").toBeTruthy();
		const updatedRec = rt.assignedTasksOf("w1").find((item) => item.taskId === created.taskId);
		expect(updatedRec?.taskFile, `after updating the long body the ledger should still hold this team's absolute path, actual ${updatedRec?.taskFile}`).toBe(writePath);
		expect(isAbsolute(updatedRec?.taskFile ?? ""), `the ledger body path must be absolute: ${updatedRec?.taskFile}`).toBeTruthy();

		// Inject a rename failure: the old body stays byte-identical, the modification returns a failure, and it is retryable; the ledger must not succeed while the file is stale.
		const atomicBody = readFileSync(writePath, "utf8");
		fsFault.failRenameTo = writePath;
		let failed;
		try {
			failed = await rt.updateTask("boss", created.taskId, { goal: `${long} fail injection` });
		} finally {
			fsFault.failRenameTo = null;
		}
		const injected = fsFault.attempts > 0;
		expect(injected && failed.ok === false, `an atomic taskFile replacement failure must fail update_task: ${JSON.stringify(failed)}`).toBeTruthy();
		expect(readFileSync(writePath, "utf8"), "a failed atomic replace must keep the old body byte-for-byte").toBe(atomicBody);
		expect(!existsSync(`${writePath}.${process.pid}.tmp`), "no temp file may remain after a failed atomic replace").toBeTruthy();
		const retried = await rt.updateTask("boss", created.taskId, { goal: `${long} retry ok` });
		expect(retried.ok && readFileSync(writePath, "utf8").includes(" retry ok"), "updates should be retryable after the fault clears").toBeTruthy();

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
		const failedLong = await rt.updateTask("boss", created.taskId, { goal: `${long} ledger-failure long` });
		repairLong();
		expect(failedLong.ok, `a ledger write failure must fail update_task: ${JSON.stringify(failedLong)}`).toBe(false);
		expect(readFileSync(writePath, "utf8"), "a long-to-long ledger failure must restore the old body byte-for-byte").toBe(oldBody);
		expect(rt.assignedTasksOf("w1").find((item) => item.taskId === created.taskId)?.text, "a long-to-long ledger failure must keep the old ledger body").toBe(oldText);
		expect(!existsSync(`${writePath}.${process.pid}.tmp`), "no body temp file may remain after a long-to-long ledger failure").toBeTruthy();

		// Long -> short: when the ledger write fails the old ledger still references the old body, so the file must not be unlinked early; after success the old file is cleaned up.
		const repairShort = breakLedger();
		const failedShort = await rt.updateTask("boss", created.taskId, { goal: "short contract" });
		repairShort();
		expect(failedShort.ok, `a long-to-short ledger write failure must fail: ${JSON.stringify(failedShort)}`).toBe(false);
		expect(readFileSync(writePath, "utf8"), "a long-to-short ledger failure must keep the old body file").toBe(oldBody);
		expect(rt.assignedTasksOf("w1").find((item) => item.taskId === created.taskId)?.taskFile, "on a long-to-short ledger failure the old ledger must still point at the old body").toBe(writePath);
		const shortOk = await rt.updateTask("boss", created.taskId, { goal: "short contract" });
		expect(shortOk.ok, `the long-to-short success path should pass: ${JSON.stringify(shortOk)}`).toBeTruthy();
		expect(!rt.assignedTasksOf("w1").find((item) => item.taskId === created.taskId)?.taskFile, "after a long-to-short success the ledger should drop taskFile").toBeTruthy();
		expect(!existsSync(writePath), "after a long-to-short success the old body file should be cleaned up").toBeTruthy();

		// No external body at all -> long: a failed ledger write must leave no sneakily written body; it only becomes visible after success.
		const plain = await rt.createTask("w1", "short task");
		const plainPath = taskBodyFile(rt.paths, plain.taskId);
		expect(!existsSync(plainPath), "precondition: a short task should have no external body").toBeTruthy();
		const repairPlain = breakLedger();
		const failedPlainLong = await rt.updateTask("boss", plain.taskId, { goal: `${long} no-body ledger failure` });
		repairPlain();
		expect(failedPlainLong.ok, `a no-body to long ledger write failure must fail: ${JSON.stringify(failedPlainLong)}`).toBe(false);
		expect(!existsSync(plainPath), "a no-body to long ledger failure must not leave a new body").toBeTruthy();
		expect(rt.assignedTasksOf("w1").find((item) => item.taskId === plain.taskId)?.text, "a no-body to long ledger failure must keep the short ledger body").toBe("short task");
		const plainLongOk = await rt.updateTask("boss", plain.taskId, { goal: `${long} no-body success` });
		expect(plainLongOk.ok && existsSync(plainPath), "a no-body to long success should make the body visible").toBeTruthy();

		// The ledger is authoritative: when the body file is left at a stale/wrong version, the read pointer falls back to get_task instead of letting the member read the wrong contract.
		const ledgerContract = rt.assignedTasksOf("w1").find((item) => item.taskId === plain.taskId)?.text;
		writeFileSync(plainPath, "stale body\n", "utf8");
		expect(taskBodyHint(rt.paths, plain.taskId, ledgerContract), "a body/ledger mismatch must withdraw the read pointer").toBe(undefined);

		// Direct-parent pointer: front desk and rack share one contract — a path derived from this team with a body matching the ledger;
		// cross-team taskFile values in an old ledger are never trusted.
		const parent = await rt.createTask("w1", long, undefined, undefined, { title: "parent task pointer" });
		await rt.createTask("m_fix", "child task", undefined, undefined, {
			title: "child task",
			parentTaskId: parent.taskId,
		});
		const parentPath = taskBodyFile(rt.paths, parent.taskId);
		const parentText = rt.assignedTasksOf("w1").find((item) => item.taskId === parent.taskId)?.text;
		expect(existsSync(parentPath) && readFileSync(parentPath, "utf8") === parentText, "precondition: the long parent body should exist and match the ledger").toBeTruthy();
		const parentState = rt.memberContextOf("m_fix", false)?.state ?? "";
		expect(parentState.includes(`read ${parentPath}`), `the foreground parent pointer should resolve to this team's body: ${parentState.slice(0, 500)}`).toBeTruthy();
		const rackParent = readMemberTasksFromDisk(rt.paths.root, "m_fix", "manager", parent.taskId);
		expect(rackParent.includes(`Task file: ${parentPath}`), `the rack parent pointer should resolve to this team's body: ${rackParent.slice(0, 500)}`).toBeTruthy();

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
		writeFileSync(parentPath, "stale parent body\n", "utf8");
		const mismatchState = rt.memberContextOf("m_fix", false)?.state ?? "";
		expect(!mismatchState.includes(`read ${parentPath}`) && !mismatchState.includes(`read ${wrongParentPath}`), `a mismatched parent body must not produce any read pointer: ${mismatchState.slice(0, 500)}`).toBeTruthy();
		const mismatchRack = readMemberTasksFromDisk(rt.paths.root, "m_fix", "manager", parent.taskId);
		expect(!mismatchRack.includes("Task file: "), `a mismatched parent body must not produce a task-file pointer in rack: ${mismatchRack.slice(0, 500)}`).toBeTruthy();

		// Once the body is back to normal, both ends only accept this team's derived path and not the default-team taskFile left in the ledger.
		writeFileSync(parentPath, parentText!, "utf8");
		const restoredState = rt.memberContextOf("m_fix", false)?.state ?? "";
		expect(restoredState.includes(`read ${parentPath}`) && !restoredState.includes(`read ${wrongParentPath}`), `after recovery the foreground should point back to this team's body: ${restoredState.slice(0, 500)}`).toBeTruthy();
		const restoredRack = readMemberTasksFromDisk(rt.paths.root, "m_fix", "manager", parent.taskId);
		expect(restoredRack.includes(`Task file: ${parentPath}`) && !restoredRack.includes(wrongParentPath), `after recovery rack should point back to this team's body: ${restoredRack.slice(0, 500)}`).toBeTruthy();

		// 5) The old `.steward/teams/default/` layout: the path comes from projectStewardRoot, so the pointer must follow the old directory.
		const legacyRoot = mkdtempSync(join(tmpdir(), "steward-tm-legacyroot-"));
		try {
			mkdirSync(join(legacyRoot, ".steward/teams/default"), { recursive: true });
			writeFileSync(join(legacyRoot, ".steward/teams/default/team.json"), JSON.stringify({ version: 1, members: {} }), "utf8");
			const legacyPaths = stewardPaths(legacyRoot, "default");
			expect(legacyPaths.root, `the legacy layout should keep living under .steward/teams/default: ${legacyPaths.root}`).toBe(join(legacyRoot, ".steward/teams/default"));
			expect(legacyPaths.board, `the legacy board path should live under .steward/teams/default: ${legacyPaths.board}`).toBe(join(legacyRoot, ".steward/teams/default", "board.md"));
			const legacyHint = buildMemberState({
				member: team.members.w1!,
				team,
				statuses: [],
				paths: legacyPaths,
				board,
				tasks: [],
			}).state;
			expect(legacyHint.includes(`read ${legacyPaths.board}`) && !legacyHint.includes("read .pi/steward/board.md"), `the legacy .steward layout should hand out real legacy paths: ${legacyHint.slice(0, 200)}`).toBeTruthy();
		} finally {
			rmSync(legacyRoot, { recursive: true, force: true });
		}
		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/assign-prefix: production uses an English dispatch prefix, while historical Chinese-prefixed task text stays visible verbatim", async () => {
	const { readTaskLedger, writeTaskLedger } = __load1;

	const dir = mkdtempSync(join(tmpdir(), "steward-assign-prefix-"));
	try {
		const { paths } = buildSampleTeam(dir);
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} }));
		const sent: string[] = [];
		rt.pool.runTask = async (_name, text) => {
			sent.push(text);
			return { status: "done", text: "delivery complete" };
		};
		rt.pool.insert = async (_name, text) => {
			sent.push(text);
			return "";
		};
		rt.pool.setContext = async () => {};
		rt.pool.say = async () => {};
		try {
			// 1) New dispatches use the English prefix, and the old Chinese prefix is gone from the production side
			const t = await rt.createTask("w1", "change the cache eviction policy and add unit tests", "m_fix");
			await rt.settlePending(2000);
			expect(sent.some((text) => text.includes(`New task ${t.taskId}`)), `the dispatch trigger should use the English prefix: ${sent.join(" | ")}`).toBeTruthy();
			expect(sent.every((text) => !text.includes("新增任务 ")), `production must no longer emit the Chinese dispatch prefix: ${sent.join(" | ")}`).toBeTruthy();

			// 2) Historical rows still hold Chinese-prefixed bodies: the read side passes them through verbatim and must not drop the body or rewrite the row
			const ledger = readTaskLedger(paths);
			const row = ledger.get(t.taskId);
			expect(row, "precondition: the task row must exist").toBeDefined();
			row!.text = `[from boss]\n新增任务 ${t.taskId}（详情见下方最新状态块 [TASKS]）`;
			writeTaskLedger(paths, ledger);
			expect(rt.getTaskText({ taskId: t.taskId }).includes(`新增任务 ${t.taskId}`), "foreground getTaskText must preserve the historical Chinese-prefix body verbatim").toBeTruthy();
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/task-tree-and-title: three-level task tree auto-inheritance, explicit parentTaskId validation, ≤20-char title, and history/metrics persistence", async () => {
	const { normalizeTaskTitle, deriveTaskTitle } = __load2;
	const { readTaskHistory } = __load3;
	const { readTaskMetrics } = __load4;
	const { readTaskLedger } = __load1;

	expect(normalizeTaskTitle("  cache module  "), "title should trim leading and trailing whitespace").toBe("cache module");
	const clampedTitle: string | undefined = normalizeTaskTitle("abcdefghijklmnopqrstuvwxyz");
	expect([...(clampedTitle ?? "")].length === 20 && clampedTitle?.endsWith("…"), "an overlong title should be truncated to 20 code points with an ellipsis, not silently cut").toBeTruthy();
	expect(deriveTaskTitle(undefined, "fix the login-state refresh boundary and add full integration regression tests").length, "a missing title should be derived from the goal within 20 chars").toBeLessThanOrEqual(20);

	const dir = mkdtempSync(join(tmpdir(), "steward-task-tree-"));
	try {
		const { paths } = buildSampleTeam(dir);
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} }));
		rt.pool.runTask = async () => ({ status: "done", text: "delivery complete" });
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.setContext = async () => {};
		try {
			// 1) boss creates a root task (with a title)
			const root = await rt.createTask("boss", "complete the overall cache architecture upgrade and accept it", undefined, undefined, {
				title: "cache upgrade",
			});
			expect(root.title === "cache upgrade" && root.rootTaskId === root.taskId && !root.parentTaskId, `root task tree metadata is wrong: ${JSON.stringify(root)}`).toBeTruthy();

			// 2) boss dispatches a level-1 task to m_fix (parentTaskId omitted, so it attaches to boss's current root task)
			const l1 = await rt.createTask("m_fix", "coordinate cache-layer split and load test", "boss", undefined, {
				title: "cache-layer split",
			});
			expect(l1.parentTaskId === root.taskId && l1.rootTaskId === root.taskId, `the level-1 task should inherit the root task: ${JSON.stringify(l1)}`).toBeTruthy();

			// 3) m_fix dispatches a level-2 subtask to w1 (parentTaskId omitted, so it attaches to m_fix's currently active task)
			const l2 = await rt.createTask("w1", "implement the segmented-lock eviction policy and add unit tests", "m_fix", undefined, {
				title: "implement segmented-lock eviction and complete the concurrent unit regression suite",
			});
			expect([...(l2.title ?? "")].length, `an overlong title should clamp to 20 chars, actual: ${l2.title}`).toBe(20);
			expect(l2.parentTaskId === l1.taskId && l2.rootTaskId === root.taskId, `the level-2 subtask should inherit l1 as parent and root as root: ${JSON.stringify(l2)}`).toBeTruthy();

			// 4) The ledger and inFlightTasks both carry title / parentTaskId / rootTaskId
			const ledger = readTaskLedger(paths);
			expect(ledger.get(l2.taskId)?.parentTaskId === l1.taskId && ledger.get(l2.taskId)?.rootTaskId === root.taskId, "tasks.json should persist parent and root task ids").toBeTruthy();
			const inflight = rt.inFlightTasks();
			const l2Flight = inflight.find((t) => t.taskId === l2.taskId);
			expect(l2Flight?.parentTaskId === l1.taskId && l2Flight?.rootTaskId === root.taskId && l2Flight?.title === l2.title, `inFlightTasks should carry full tree metadata: ${JSON.stringify(l2Flight)}`).toBeTruthy();

			// 5) update_task supports partially updating the title
			const upd = await rt.updateTask("m_fix", l2.taskId, { title: "segmented eviction" });
			expect(upd.ok && readTaskLedger(paths).get(l2.taskId)?.title === "segmented eviction", `update_task should update the title: ${JSON.stringify(upd)}`).toBeTruthy();

			// 6) Attaching a parent task across people is rejected
			let crossErr = "";
			try {
				await rt.createTask("w1", "cross-permission attach probe", "m_fix", undefined, { parentTaskId: root.taskId });
			} catch (err) {
				crossErr = (err as Error).message;
			}
			expect(crossErr.includes("is not one of your tasks"), `a manager must not attach a subtask to a parent it does not own: ${crossErr}`).toBeTruthy();

			// 7) After closing, both history and metrics keep title / parentTaskId / rootTaskId
			await rt.settlePending(3000);
			const fin = await rt.finishTask("m_fix", l2.taskId, { outcome: "done", summary: "segmented lock landed" });
			expect(fin.ok, `closing should succeed: ${fin.message}`).toBeTruthy();
			const hist = readTaskHistory(paths).find((h) => h.taskId === l2.taskId);
			expect(hist?.title === "segmented eviction" && hist?.parentTaskId === l1.taskId && hist?.rootTaskId === root.taskId, `task-history.jsonl should keep the title and parent/root task ids: ${JSON.stringify(hist)}`).toBeTruthy();
			const metric = readTaskMetrics(paths).find((m) => m.taskId === l2.taskId);
			expect(metric?.parentTaskId === l1.taskId && metric?.rootTaskId === root.taskId, `metrics.jsonl should keep the parent/root task ids: ${JSON.stringify(metric)}`).toBeTruthy();
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/parent-default-ambiguity: multiple active parents require an explicit choice; queued candidates also reject ambiguity with no side effects on failure", async () => {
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
			const rootA = await rt.createTask("boss", "root goal A");
			const rootB = await rt.createTask("boss", "root goal B");
			const ledgerBeforeBoss = [...readTaskLedger(paths).keys()].sort().join("|");
			const pendingBeforeBoss = rt.pending.size;
			const worktreesBeforeBoss = rt.worktreeList().length;
			let bossErr = "";
			try {
				await rt.createTask("w1", "ambiguous child", "boss");
			} catch (error) {
				bossErr = (error as Error).message;
			}
			expect(/Found multiple active parent tasks/.test(bossErr), `boss should reject ambiguity with multiple active roots, actual: ${JSON.stringify(bossErr)}`).toBeTruthy();
			expect(bossErr.includes(rootA.taskId) && bossErr.includes(rootB.taskId), `the ambiguity error should list both candidates: ${bossErr}`).toBeTruthy();
			expect([...readTaskLedger(paths).keys()].sort().join("|"), "an ambiguity rejection must not write the task ledger").toBe(ledgerBeforeBoss);
			expect(rt.pending.size, "an ambiguity rejection must not leave a pending round").toBe(pendingBeforeBoss);
			expect(rt.worktreeList().length, "an ambiguity rejection must not allocate a worktree").toBe(worktreesBeforeBoss);

			// 2) manager entry point: with two active parent tasks it is rejected the same way; once named explicitly, the parent chain and the downstream close gate still follow it.
			const root = await rt.createTask("boss", "root goal C");
			const parentA = await rt.createTask("m_fix", "parent A", "boss", undefined, { parentTaskId: root.taskId });
			const parentB = await rt.createTask("m_fix", "parent B", "boss", undefined, { parentTaskId: root.taskId });
			const managerLedger = readTaskLedger(paths);
			expect(parentA.parentTaskId === root.taskId && parentB.parentTaskId === root.taskId &&
					managerLedger.get(parentA.taskId)?.state === "active" && managerLedger.get(parentB.taskId)?.state === "active", `two active manager parents should be built reliably:${JSON.stringify({ parentA, parentB, stateA: managerLedger.get(parentA.taskId)?.state, stateB: managerLedger.get(parentB.taskId)?.state })}`).toBeTruthy();
			const ledgerBeforeManager = [...readTaskLedger(paths).keys()].sort().join("|");
			const pendingBeforeManager = rt.pending.size;
			const worktreesBeforeManager = rt.worktreeList().length;
			let managerErr = "";
			try {
				await rt.createTask("w1", "ambiguous child", "m_fix");
			} catch (error) {
				managerErr = (error as Error).message;
			}
			expect(/Found multiple active parent tasks/.test(managerErr), `manager should reject ambiguity with multiple active parents, actual: ${JSON.stringify(managerErr)}`).toBeTruthy();
			expect(managerErr.includes(parentA.taskId) && managerErr.includes(parentB.taskId), `the ambiguity error should list both candidates: ${managerErr}`).toBeTruthy();
			expect([...readTaskLedger(paths).keys()].sort().join("|") === ledgerBeforeManager && rt.pending.size === pendingBeforeManager, "a manager ambiguity rejection must not write the ledger or pending").toBeTruthy();
			expect(rt.worktreeList().length, "a manager ambiguity rejection must not allocate a worktree").toBe(worktreesBeforeManager);

			const child = await rt.createTask("w1", "explicitly attach to parent A", "m_fix", undefined, { parentTaskId: parentA.taskId });
			expect(child.parentTaskId === parentA.taskId && child.rootTaskId === root.taskId, `the explicit parent chain should hold: ${JSON.stringify(child)}`).toBeTruthy();
			const blockedFinish = await rt.finishTask("boss", parentA.taskId, { outcome: "done" });
			expect(!blockedFinish.ok && blockedFinish.message.includes(child.taskId), `closing must still be blocked by an unsettled child under an explicit parent: ${blockedFinish.message}`).toBeTruthy();

			// 3) Resolver semantics: active beats queued; a sole candidate attaches automatically; with nothing active a sole queued task is the fallback; several queued are rejected too.
			const row = (taskId: string, state: "active" | "queued", createdAt: number, target = "m_fix"): AssignedTaskRecord => ({ taskId, target, state, createdAt, rootTaskId: taskId } as unknown as AssignedTaskRecord);
			const lineage = (tasks: ReadonlyMap<string, AssignedTaskRecord>, explicitParentId: string | undefined) => rt.tasks.resolveTaskLineage("child", "m_fix", false, explicitParentId, tasks);
			expect(lineage(new Map(), undefined).rootTaskId, "with no candidates it should be its own root").toBe("child");
			expect(lineage(new Map([["q1", row("q1", "queued", 1)]]), undefined).parentTaskId, "a single queued parent should be attached as fallback").toBe("q1");
			expect(lineage(new Map([["a1", row("a1", "active", 1)], ["q1", row("q1", "queued", 2)]]), undefined).parentTaskId, "an active parent should win over a newer queued parent").toBe("a1");
			expect(lineage(new Map([["a1", row("a1", "active", 1)], ["a2", row("a2", "active", 2)]]), "a1").parentTaskId, "an explicit choice should bypass active ambiguity and attach along the old chain").toBe("a1");
			await assertRejects(
				async () => lineage(new Map([["a1", row("a1", "active", 1)], ["a2", row("a2", "active", 2)]]), undefined),
				/Found multiple active parent tasks/,
				"two active candidates must not silently pick the newest (including the legacy-chain mode)",
			);
			await assertRejects(
				async () => lineage(new Map([["q1", row("q1", "queued", 1)], ["q2", row("q2", "queued", 2)]]), undefined),
				/multiple queued parent tasks/,
				"with no active parent, multiple queued candidates must not silently pick the newest",
			);
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/member-parent-visibility: the member block shows the task itself before its parent with only one level of titles; get_task may only read the direct parent and forbids skipping levels or reaching siblings", async () => {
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
			const root = await rt.createTask("boss", "top-level strategic goal: refactor the whole-repo cache and storage engine", undefined, undefined, {
				title: "whole-repo cache engine",
			});
			const l1 = await rt.createTask("m_fix", "coordinate the fix team through the cache eviction algorithm and unit-test verification", "boss", undefined, {
				title: "cache eviction coordination",
			});
			const l2 = await rt.createTask("w1", "implement segmented-lock LRU eviction and concurrency tests", "m_fix", undefined, {
				title: "segmented-lock LRU eviction",
			});
			const sibling = await rt.createTask("w2", "write cache-metrics collection logic", "m_fix", undefined, {
				title: "cache metrics collector",
			});

			// 1) Member injection block: show the member's own task body first, then one line with the direct supervisor's task title below; never expose grandparent or sibling tasks
			const w1Block = rt.memberContextOf("w1", false)?.state ?? "";
			const ownIdx = w1Block.indexOf("implement segmented-lock LRU eviction and concurrency tests");
			const parentIdx = w1Block.indexOf(`Parent task: ${l1.taskId}`);
			expect(ownIdx > 0 && parentIdx > ownIdx, `the member block should show its own task before the parent title:\n${w1Block}`).toBeTruthy();
			expect(!w1Block.includes(root.taskId) && !w1Block.includes("top-level strategic goal"), `the member block must not leak the grandparent root task:\n${w1Block}`).toBeTruthy();
			expect(!w1Block.includes(sibling.taskId) && !w1Block.includes("cache metrics collector"), `the member block must not leak sibling tasks:\n${w1Block}`).toBeTruthy();

			// 2) Member get_task: the list carries parent=, a taskId reads the member's own and direct-parent tasks (full bodies included), and refuses grandparent and sibling tasks
			const overview = readMemberTasksFromDisk(paths.root, "w1", "worker");
			expect(overview.includes(`parent=${l1.taskId}`) && overview.includes("segmented-lock LRU"), `the member get_task list should carry parent and title:\n${overview}`).toBeTruthy();

			const ownDetail = readMemberTasksFromDisk(paths.root, "w1", "worker", l2.taskId);
			expect(ownDetail.includes("Title: segmented-lock LRU") && ownDetail.includes(`Parent task: ${l1.taskId}`), `the own detail should carry the title and Parent task:\n${ownDetail}`).toBeTruthy();

			const parentDetail = readMemberTasksFromDisk(paths.root, "w1", "worker", l1.taskId);
			expect(parentDetail.includes(`[PARENT TASK ${l1.taskId}]`) && parentDetail.includes("coordinate the fix team through the cache eviction algorithm and unit-test verification"), `by taskId a member should read the direct parent's full text:\n${parentDetail}`).toBeTruthy();

			const grandParentRefused = readMemberTasksFromDisk(paths.root, "w1", "worker", root.taskId);
			expect(grandParentRefused.includes("No unclosed tasks you can view"), `a member must not skip levels to read the grandparent: ${grandParentRefused}`).toBeTruthy();

			const siblingRefused = readMemberTasksFromDisk(paths.root, "w1", "worker", sibling.taskId);
			expect(siblingRefused.includes("No unclosed tasks you can view"), `a member must not read sibling subtasks: ${siblingRefused}`).toBeTruthy();

			// 3) While the member still has open subtasks a parent task cannot close as done; if the parent is cancelled into task-history.jsonl, a still-running subtask's owner can still look up its direct parent
			const blockedDone = await rt.finishTask("boss", l1.taskId, { outcome: "done", summary: "coordination phase closed" });
			expect(!blockedDone.ok && blockedDone.message.includes(l2.taskId), `with unsettled children the parent must not close as done: ${blockedDone.message}`).toBeTruthy();
			// Explicitly pass cascade: false here to test the non-cascading corner case where a surviving child reads its cancelled direct parent from task-history.jsonl.
			const cancelledParent = await rt.finishTask("boss", l1.taskId, { outcome: "cancelled", summary: "coordination phase closed", cascade: false });
			expect(cancelledParent.ok, `cancelling the parent should succeed: ${cancelledParent.message}`).toBeTruthy();
			const closedParentDetail = readMemberTasksFromDisk(paths.root, "w1", "worker", l1.taskId);
			expect(closedParentDetail.includes(`[PARENT TASK ${l1.taskId}]`) && closedParentDetail.includes("finished cancelled") && closedParentDetail.includes("coordination phase closed"), `after the parent closes a member should still read the direct parent history:\n${closedParentDetail}`).toBeTruthy();
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/rework-task-decoupled: pure talk never wrongly reactivates a single pending_review; rework_task explicitly reworks and remounts the worktree", async () => {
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
			return { status: "done", text: `round ${runs} complete` };
		};

		// Permission check: only boss and the original dispatching manager may rework_task
		expect(authorize(rt.team, { from: "boss", action: "rework_task", assigner: "m_fix" }).ok, "boss should be allowed to rework_task").toBeTruthy();
		expect(authorize(rt.team, { from: "m_fix", action: "rework_task", assigner: "m_fix" }).ok, "the original assigning manager should be allowed to rework_task").toBeTruthy();
		expect(!authorize(rt.team, { from: "m_rev", action: "rework_task", assigner: "m_fix" }).ok, "a non-assigning manager must not rework_task").toBeTruthy();
		expect(!authorize(rt.team, { from: "w1", action: "rework_task", assigner: "w1" }).ok, "an ordinary member must not rework_task").toBeTruthy();

		const bossRoot = await rt.createTask("boss", "top-level root task");
		const t1 = await rt.createTask("w1", "fix the boundary branch", undefined, undefined, { isolate: true });
		await rt.settlePending(3000);
		const wt = rt.worktreeOf(t1.taskId);
		expect(wt && rt.assignedTasksOf("w1")[0]?.state === "pending_review", "precondition: the isolated task should enter pending_review").toBeTruthy();

		// 1) Ask a factual question with talk before review (with or without taskId): it must never flip pending_review to active, nor rerun, nor switch worktree.
		const ask1 = await rt.sendTalk("boss", "w1", "which line exactly is the boundary condition you changed?");
		const ask2 = await rt.sendTalk("boss", "w1", "also, has the cache-invalidation branch been tested?", t1.taskId);
		expect(ask1.ok && ask2.ok, `pure talk should both succeed: ${JSON.stringify([ask1, ask2])}`).toBeTruthy();
		expect(runs, `pure talk must not trigger a rework rerun, actual runs=${runs}`).toBe(1);
		expect(rt.assignedTasksOf("w1")[0]?.state, "after pure talk the task must stay pending_review").toBe("pending_review");
		expect(rt.pool.memberDir("w1"), "pure talk must not remount the isolated worktree").toBe(undefined);
		expect(inserts.length === 2 && inserts[1]?.text.includes(`(task ${t1.taskId})`), "pure talk with a taskId only annotates context").toBeTruthy();

		// 2) Boss tool and Member tool checks: the boss root task is refused; a normal task is explicitly reworked and switched back to its original worktree.
		const bossTool = createReworkTaskTool(() => rt as unknown as StewardRuntime);
		expect(bossTool.exposure, "boss rework_task must declare model-only").toBe("model-only");
		const rootRefused = await callTool(bossTool, "rw-root", { taskId: bossRoot.taskId, text: "redo it" });
		expect(rootRefused.isError && (textOf(rootRefused)).includes("is the boss root task"), `rework_task must not target the boss root task: ${JSON.stringify(rootRefused)}`).toBeTruthy();

		// Programmatic createTask bypasses the create_task gate; this test exercises worktree re-attachment, so take the explicit emergency bypass and leave the default gate to the department gate tests.
		const rwRes = await callTool(bossTool, "rw-1", { taskId: t1.taskId, text: "add empty-array boundary unit tests", overrideManager: true });
		expect(!rwRes.isError && rwRes.details?.status === "reworked", `rework_task should rework successfully: ${JSON.stringify(rwRes)}`).toBeTruthy();
		await rt.settlePending(3000);
		expect(runs === 2 && observedDirs[1]?.dir === wt!.path, `rework_task must run back in the original worktree: ${JSON.stringify(observedDirs)}`).toBeTruthy();
		expect(observedDirs[1]?.prompt.includes("get_task") && !observedDirs[1]?.prompt.includes("add empty-array boundary unit tests"), `the start prompt must point at the latest contract, not repost the old rework body: ${observedDirs[1]?.prompt}`).toBeTruthy();

		// 3) The manager-side tool emits a rework_task event frame
		const emitted: Array<{ kind: string; taskId?: string }> = [];
		const mgrTool = createMemberReworkTaskTool(1, (ev: { kind: string; taskId?: string }) => { emitted.push(ev); return true; });
		expect(mgrTool.exposure, "member rework_task must declare model-only").toBe("model-only");
		const mgrRes = await callTool(mgrTool, "rw-m1", { taskId: t1.taskId, text: "complete the log assertions" });
		expect(!mgrRes.isError && emitted.length === 1 && emitted[0]?.kind === "rework_task" && emitted[0]?.taskId === t1.taskId, `the manager tool should emit a rework_task frame: ${JSON.stringify(emitted)}`).toBeTruthy();

		await rt.stopAndWait();
		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/contracts-symmetry: note prepends by default, wait descriptions are accurate on both sides, and boss plan supports taskId with multiple roots", async () => {
	const { createNoteTool: createBossNoteTool } = __load8;
	const { createNoteTool: createMemberNoteTool } = __load9;
	const { createWaitTool } = __load10;
	const { createPlanTool: createBossPlanTool } = __load11;

	// 1) wait tool parameter description: the Boss side must not claim tasks is "manager-only"
	const bossWait = createWaitTool("boss", () => undefined);
	const memberWait = createWaitTool("member", () => undefined);
	const bossTasksDesc = (bossWait.parameters.properties.tasks as { description?: string }).description ?? "";
	const memberTasksDesc = (memberWait.parameters.properties.tasks as { description?: string }).description ?? "";
	expect(!/only applies to managers/.test(bossTasksDesc) && bossTasksDesc.includes('mode="all"'), `the boss wait tasks description should be accurate: ${bossTasksDesc}`).toBeTruthy();
	expect(/only applies to managers/.test(memberTasksDesc) && memberTasksDesc.includes('mode="all"'), `the member wait tasks description should be accurate: ${memberTasksDesc}`).toBeTruthy();

	// 2) note tool: core parameters are target/text/taskId on both sides, Boss prepends numbered tips by default instead of overwriting, and only replace overwrites the chosen scope
	const dir = mkdtempSync(join(tmpdir(), "steward-contracts-sym-"));
	try {
		buildSampleTeam(dir);
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, deliverToBoss: () => {} }));
		rt.pool.setContext = async () => {};
		const bossNote = createBossNoteTool(() => rt as unknown as StewardRuntime);
		const memberNote = createMemberNoteTool(1, () => true);
		expect("target" in bossNote.parameters.properties && "text" in bossNote.parameters.properties && "taskId" in bossNote.parameters.properties && "mode" in bossNote.parameters.properties, "boss note parameters should be target/text/taskId/mode").toBeTruthy();
		expect("target" in memberNote.parameters.properties && "text" in memberNote.parameters.properties && "taskId" in memberNote.parameters.properties, "member note parameters should be target/text/taskId").toBeTruthy();

		const n1 = await callTool(bossNote, "n1", { target: "w1", text: "first handover background" });
		const n2 = await callTool(bossNote, "n2", { target: "w1", text: "second supplementary risk" });
		expect(!n1.isError && !n2.isError, `boss note default prepend should succeed: ${JSON.stringify([n1, n2])}`).toBeTruthy();
		const prepended = rt.readNotes("w1") ?? "";
		expect(
			prepended === "1. [boss] second supplementary risk\n2. [boss] first handover background\n",
			`boss note should prepend newest-first as numbered 1. 2. with [boss] attribution:\n${prepended}`,
		).toBeTruthy();

		const n3 = await callTool(bossNote, "n3", { target: "w1", text: "brand-new overwritten body", mode: "replace" });
		expect(!n3.isError, `boss note replace should succeed: ${JSON.stringify(n3)}`).toBeTruthy();
		expect(rt.readNotes("w1"), `mode=replace should overwrite the whole note: ${rt.readNotes("w1")}`).toBe("brand-new overwritten body");

		// 3) boss plan supports an explicit taskId to keep separate plans for several root tasks
		const bossPlan = createBossPlanTool(() => rt as unknown as StewardRuntime);
		expect("taskId" in bossPlan.parameters.properties, "boss plan parameters must include taskId").toBeTruthy();
		const r1 = await rt.createTask("boss", "root task A");
		const r2 = await rt.createTask("boss", "root task B");
		const p1 = await callTool(bossPlan, "p1", {
				taskId: r1.taskId,
				steps: [
					{ title: "do A step one", status: "in_progress" },
					{ title: "do A step two", status: "pending" },
				],
			});
		const p2 = await callTool(bossPlan, "p2", {
				taskId: r2.taskId,
				steps: [
					{ title: "do B step one", status: "done" },
					{ title: "do B step two", status: "in_progress" },
				],
			});
		expect(!p1.isError && (p1.details as { taskId?: string } | undefined)?.taskId === r1.taskId, `the r1 plan should bind to r1: ${JSON.stringify(p1)}`).toBeTruthy();
		expect(!p2.isError && (p2.details as { taskId?: string } | undefined)?.taskId === r2.taskId, `the r2 plan should bind to r2: ${JSON.stringify(p2)}`).toBeTruthy();
		expect(rt.assignedTasks.get(r1.taskId)?.plan?.steps[0]?.title, "r1's plan must not be overwritten by r2").toBe("do A step one");
		expect(rt.assignedTasks.get(r2.taskId)?.plan?.steps[1]?.title, "r2 should hold its own plan independently").toBe("do B step two");

		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/two-phase-finish: finishTask first aborts the round and then removes the live ledger row (nothing vanishes during await, re-entry guarded); settleTaskOutcome writes the report and metricStatus atomically under one lock", async () => {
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
			const created = await rt.createTask("w1", "two-phase cancel no-vanish check", "boss");
			await started.promise;

			// Start a cancelled close: while phase 1 is awaiting taskPromise the live row must still be in tasks.json, and same-process re-entry is blocked
			const finishing = rt.finishTask("boss", created.taskId, { outcome: "cancelled", summary: "interrupt test" });
			await new Promise((resolve) => setTimeout(resolve, 20));
			sawLiveRowDuringAbort = readTaskLedger(paths).has(created.taskId);
			const dup = await rt.finishTask("boss", created.taskId, { outcome: "cancelled" });
			reentryRefused = !dup.ok && dup.message.includes("is being settled");
			allowAbortDone.resolve();

			const done = await finishing;
			expect(sawLiveRowDuringAbort, "during the phase-1 await abort the tasks.json live row must still exist (zero-vanish window)").toBeTruthy();
			expect(reentryRefused, "a concurrent second finishTask in the same process should be blocked by the re-entry set").toBeTruthy();
			expect(done.ok, `the two-phase cancel should succeed: ${done.message}`).toBeTruthy();
			expect(!readTaskLedger(paths).has(created.taskId), "after phase 2 commits the live row should be removed from tasks.json").toBeTruthy();
			expect(existsSync(created.reportPath), "phase 2 should already write the final report under the same lock").toBeTruthy();

			// Verify settleTaskOutcome writes metricStatus and the report file together inside one lock
			rt.pool.runTask = async () => ({ status: "done", text: "Conclusion: single-lock atomic settle complete" });
			const t2 = await rt.createTask("w1", "single-lock settle check", "boss");
			await rt.settlePending(3000);
			const settledRow = readTaskLedger(paths).get(t2.taskId);
			expect(settledRow?.state === "pending_review" && settledRow?.metricStatus === "done", `pending_review and metricStatus=done should be written under one lock: ${JSON.stringify(settledRow)}`).toBeTruthy();
			expect(existsSync(t2.reportPath) && readFileSync(t2.reportPath, "utf8").includes("single-lock atomic settle complete"), "the report should be written under the same lock").toBeTruthy();
		} finally {
			allowAbortDone.resolve();
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/ancestry-guard: in all three scenes — beyond-window, post-compaction, and ledger-read-failure recovery — closing the top task must be blocked", async () => {
	const { appendTaskHistory, readTaskHistory, readTaskHistoryAll } = __load3;
	const makeTree = async (dir: string): Promise<{ rt: TestRuntime; paths: StewardPaths; root: TalkResult; m1: TalkResult; m2: TalkResult; c: TalkResult }> => {
		const { paths } = buildSampleTeam(dir);
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} }));
		rt.pool.runTask = async () => ({ status: "done", text: "Conclusion: subtask delivery complete" });
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.setContext = async () => {};
		// boss root R <- m_rev's top-level task M1 <- m_fix's intermediate task M2 (closed into history) <- active grandchild C
		const root = await rt.createTask("boss", "root task: guard check");
		const m1 = await rt.createTask("m_rev", "top task: review team closeout", "boss");
		const m2 = await rt.createTask("m_fix", "middle task: fix team implementation", "m_rev");
		await rt.settlePending(3000);
		const m2Fin = await rt.finishTask("m_rev", m2.taskId, { outcome: "done", summary: "middle task done" });
		expect(m2Fin.ok, `the middle task should close normally: ${m2Fin.message}`).toBeTruthy();
		const c = await rt.createTask("w1", "grandchild: regression retest", "m_fix", undefined, { parentTaskId: m2.taskId });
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
				targetLabel: "Quinn",
				department: "fix",
				text: "history filler record",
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
		const fin = await rt.finishTask("boss", m1.taskId, { outcome: "done", summary: "top task closeout" });
		expect(!fin.ok && fin.message.includes("unsettled child task"), `${scene}: with a grandchild in flight the top task must be blocked: ${JSON.stringify(fin)}`).toBeTruthy();
		expect(rt.assignedTasks.has(c.taskId), `${scene}: after the blocked close the grandchild must stay in the live ledger`).toBeTruthy();
	};
	// Scenario 1: 520 history rows (below the 600 compaction threshold), the intermediate parent is pushed out of the latest-500 read window
	const d1 = mkdtempSync(join(tmpdir(), "steward-guard-window-"));
	try {
		const { rt, paths, m1, m2, c } = await makeTree(d1);
		try {
			filler(paths, 0, 520);
			expect(!readTaskHistory(paths, 500).some((h) => h.taskId === m2.taskId), "precondition: the middle task is outside the latest 500-entry window").toBeTruthy();
			expect(!readTaskHistory(paths).some((h) => h.taskId === m2.taskId), "precondition: the display window (latest 200 entries) also misses the middle task").toBeTruthy();
			await assertBlocked(rt, m1, c, "beyond-window scene");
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
			expect(!readTaskHistoryAll(paths).some((h) => h.taskId === "fill-0"), "after compaction ordinary history outside the window should be trimmed").toBeTruthy();
			expect(readTaskHistoryAll(paths).some((h) => h.taskId === m2.taskId), "after compaction the middle parent must stay on disk").toBeTruthy();
			await assertBlocked(rt, m1, c, "post-compaction scene");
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
			writeFileSync(paths.tasks, "{ unreadable", "utf8");
			filler(paths, 0, 600);
			expect(readTaskHistoryAll(paths).some((h) => h.taskId === m2.taskId), "while the ledger is unreadable the middle parent must not be trimmed").toBeTruthy();
			expect(readTaskHistoryAll(paths).some((h) => h.taskId === "fill-0"), "while the ledger is unreadable trimming must be skipped conservatively").toBeTruthy();
			writeFileSync(paths.tasks, original, "utf8");
			filler(paths, 600, 601);
			expect(!readTaskHistoryAll(paths).some((h) => h.taskId === "fill-0"), "after the ledger recovers compaction should resume").toBeTruthy();
			expect(readTaskHistoryAll(paths).some((h) => h.taskId === m2.taskId), "after recovery compaction must still keep the middle parent").toBeTruthy();
			await assertBlocked(rt, m1, c, "read-failure recovery scene");
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(d3, { recursive: true, force: true });
	}
});

it("task-model/ancestry-guard-readfail: a history read failure must not allow closing, and the rootTaskId shortcut no longer applies only to boss roots", async () => {
		const buildTree = async (prefix: string): Promise<{ rt: TestRuntime; paths: StewardPaths; dir: string }> => {
			const dir = mkdtempSync(join(tmpdir(), prefix));
			const { paths } = buildSampleTeam(dir);
			const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} }));
			rt.pool.runTask = async () => ({ status: "done", text: "Conclusion: subtask delivery complete" });
			rt.pool.insert = async () => "";
			rt.pool.say = async () => {};
			rt.pool.setContext = async () => {};
			return { dir, paths, rt };
		};
		// Scenario 1: the parent chain lives only in history and the history file is occupied by a directory (EISDIR) => the close must fail rather than return ok:true
		const a = await buildTree("steward-readfail-eisdir-");
		try {
			await a.rt.createTask("boss", "root task: read-failure guard");
			const m1 = await a.rt.createTask("m_rev", "top task: review team closeout", "boss");
			const m2 = await a.rt.createTask("m_fix", "middle task: fix team implementation", "m_rev");
			await a.rt.settlePending(3000);
			const m2Fin = await a.rt.finishTask("m_rev", m2.taskId, { outcome: "done", summary: "middle task done" });
			expect(m2Fin.ok, `the middle task should close normally: ${m2Fin.message}`).toBeTruthy();
			const c = await a.rt.createTask("w1", "grandchild: regression retest", "m_fix", undefined, { parentTaskId: m2.taskId });
			await a.rt.settlePending(3000);
			rmSync(a.paths.taskHistory, { force: true });
			mkdirSync(a.paths.taskHistory, { recursive: true });
			writeFileSync(join(a.paths.taskHistory, "sentinel"), "x");
			const fin = await a.rt.finishTask("boss", m1.taskId, { outcome: "done", summary: "top task closeout" });
			expect(!fin.ok, `closing must be rejected when the history read fails: ${JSON.stringify(fin)}`).toBeTruthy();
			expect(String(fin.message).includes("task history"), `the failure receipt must name the history read problem: ${fin.message}`).toBeTruthy();
			expect(a.rt.assignedTasks.has(c.taskId), "after a blocked read failure the grandchild must stay in the live ledger (not misjudged as closed)").toBeTruthy();
		} finally {
			a.rt.stop();
			rmSync(a.dir, { recursive: true, force: true });
		}
		// Scenario 2: a member task below a non-boss root — a grandchild carrying only rootTaskId (an old ledger without parentTaskId) must still be blocked
		const b = await buildTree("steward-rootid-member-");
		try {
			const t = await b.rt.createTask("w1", "member root task", "boss");
			const y = await b.rt.createTask("w1", "member grandchild", "m_fix");
			await b.rt.settlePending(3000);
			const ledger = JSON.parse(readFileSync(b.paths.tasks, "utf8")) as { tasks: LedgerTask[] };
			const row = (ledger.tasks as LedgerTask[]).find((item: LedgerTask) => item.taskId === y.taskId);
			expect(row, "the fixture ledger should contain the member grandchild").toBeTruthy();
			delete row!.parentTaskId;
			row!.rootTaskId = t.taskId;
			writeFileSync(b.paths.tasks, JSON.stringify(ledger), "utf8");
			const fin = await b.rt.finishTask("boss", t.taskId, { outcome: "done", summary: "member root closeout" });
			expect(!fin.ok, `an in-flight grandchild with a rootTaskId must block closing the member root: ${JSON.stringify(fin)}`).toBeTruthy();
			expect(b.rt.assignedTasks.has(y.taskId), "after the blocked close the grandchild must stay in the live ledger").toBeTruthy();
		} finally {
			b.rt.stop();
			rmSync(b.dir, { recursive: true, force: true });
		}
	});

it("task-model/task-lineage-history-all: with >200 history entries an explicit old parent still attaches, root is derived along the history chain, and a foreign-owned parent is still rejected", async () => {
		const { appendTaskHistory, readTaskHistory } = __load3;
		const { readTaskLedger } = __load1;
		const dir = mkdtempSync(join(tmpdir(), "steward-lineage-all-"));
		try {
			const { paths } = buildSampleTeam(dir);
			const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} }));
			rt.pool.runTask = async () => ({ status: "done", text: "delivery complete" });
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
				department: "fix",
				text: "history body",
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
			expect(readTaskHistory(paths).every((h) => h.taskId !== "t-lineage-old-parent"), "precondition: the old parent must fall outside readTaskHistory's default 200-entry window").toBeTruthy();
			expect(readTaskHistory(paths).some((h) => h.taskId === "t-lineage-foreign"), "precondition: the foreign parent must still be inside the default window").toBeTruthy();
			try {
				// Normal entry point: m_fix explicitly attaches the old parent after >200 history rows, and root is derived by walking the history chain up to the root.
				const child = await rt.createTask("w1", "complete the regression along the historical parent chain", "m_fix", undefined, {
					parentTaskId: "t-lineage-old-parent",
				});
				expect(child.parentTaskId === "t-lineage-old-parent" && child.rootTaskId === "t-hist-root", `the explicit old parent must attach and root must be derived to the top: ${JSON.stringify(child)}`).toBeTruthy();
				expect(readTaskLedger(paths).get(child.taskId)?.rootTaskId, `the ledger must persist the derived rootTaskId: ${JSON.stringify(readTaskLedger(paths).get(child.taskId))}`).toBe("t-hist-root");
				// Ownership checks hold: a history parent owned by someone else is still refused (reading it must not loosen the rule).
				let crossErr = "";
				try {
					await rt.createTask("w1", "attach a history parent owned by someone else", "m_fix", undefined, { parentTaskId: "t-lineage-foreign" });
				} catch (err) {
					crossErr = (err as Error).message;
				}
				expect(crossErr.includes("is not one of your tasks"), `a foreign-owned parent must still be rejected: ${crossErr}`).toBeTruthy();
			} finally {
				await rt.stopAndWait();
				rt.stop();
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
