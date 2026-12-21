/**
 * Regression test: runtime state-file reads must never block the foreground event loop when a state path is
 * occupied by a FIFO (or other non-regular placeholder). Previously `readFileSync(path)` blocked forever on a
 * writerless FIFO, hanging `getStatus`, notes/facts/handover/ledger reads; the shared safe-read helper opens with
 * `O_NONBLOCK`, `fstat`-checks the opened inode for a regular file, and degrades immediately.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { notesFile, statusFile } from "../../src/project/paths.ts";
import { getStatus, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { readFacts } from "../../src/workflow/facts.ts";
import { readWorkflowLedger, workflowLedgerReadFault } from "../../src/workflow/graph-store.ts";
import { handoverFile, loadHandover } from "../../src/workflow/handover.ts";
import { prependBoundedNote } from "../../src/workflow/report.ts";
import { readNotesForHost } from "../../src/workflow/runtime-notes.ts";
import { readTaskHistory, readTaskHistoryAll } from "../../src/workflow/task-history.ts";
import { readTaskLedger, writeTaskLedger, type UnifiedTaskRecord } from "../../src/workflow/task-store.ts";
import { freshProject } from "../helpers/fixture.ts";

function hasMkfifo(): boolean {
	if (process.platform === "win32") return false;
	try {
		execFileSync("mkfifo", ["--help"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

/** Replace the path with a writerless FIFO: an ordinary readFileSync on it would block forever. */
function installFifo(path: string): void {
	mkdirSync(dirname(path), { recursive: true });
	rmSync(path, { force: true });
	execFileSync("mkfifo", [path]);
}

const elapsedMs = (start: number): number => performance.now() - start;

describe("FIFO-safe state-file reads", () => {
	it("getStatus degrades immediately on a status.json FIFO and still reads a regular file", (ctx) => {
		if (!hasMkfifo()) return ctx.skip("mkfifo is not available");
		const { paths } = freshProject("fifo-status-read");
		const file = statusFile(paths, "w1", 1);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, JSON.stringify({ name: "w1", state: "running", lastEventAt: 42 }), "utf8");
		expect(getStatus(paths, "w1")?.state, "a regular status.json still reads normally").toBe("running");

		installFifo(file);
		const start = performance.now();
		expect(getStatus(paths, "w1"), "a FIFO status.json degrades to no status").toBeUndefined();
		expect(elapsedMs(start), "getStatus must not block on the FIFO").toBeLessThan(1_000);
	});

	it("readNotesForHost and prependBoundedNote never block on a notes.md FIFO", (ctx) => {
		if (!hasMkfifo()) return ctx.skip("mkfifo is not available");
		const { paths, team } = freshProject("fifo-notes-read");
		hireMembers(team, paths, [{ name: "w1", codename: "Yan", role: "worker", department: "" }]);
		saveTeam(paths, team);
		const host = { paths, team: loadTeam(paths) };
		const file = notesFile(paths, "w1", 1, host.team.members.w1?.sessionFile);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, "1. existing note\n", "utf8");
		expect(readNotesForHost(host, "w1"), "a regular notes file still reads normally").toContain("existing note");

		installFifo(file);
		const start = performance.now();
		expect(readNotesForHost(host, "w1"), "a FIFO notes.md degrades to undefined").toBeUndefined();
		expect(elapsedMs(start), "readNotesForHost must not block on the FIFO").toBeLessThan(1_000);

		// The write side reads the existing notes before rewriting; a FIFO must not block it either.
		prependBoundedNote(file, "new note", 4_000);
		expect(readNotesForHost(host, "w1"), "the FIFO is replaced atomically by the new note file").toContain("new note");
	});

	it("readFacts and loadHandover degrade immediately on FIFO placeholders", (ctx) => {
		if (!hasMkfifo()) return ctx.skip("mkfifo is not available");
		const { paths } = freshProject("fifo-facts-handover");

		writeFileSync(
			paths.facts,
			JSON.stringify({ version: 1, facts: [{ taskId: "t-1", codename: "Yan", summary: "did work", at: 1 }] }),
			"utf8",
		);
		expect(readFacts(paths), "a regular facts.json still reads normally").toHaveLength(1);
		installFifo(paths.facts);
		let start = performance.now();
		expect(readFacts(paths), "a FIFO facts.json degrades to empty").toEqual([]);
		expect(elapsedMs(start), "readFacts must not block on the FIFO").toBeLessThan(1_000);

		const bookFile = handoverFile(paths);
		writeFileSync(
			bookFile,
			JSON.stringify({
				version: 1,
				departments: {
					docs: {
						vacated: { m1: 1 },
						items: [{ id: "i1", kind: "receipt", from: "w1", to: "m1", taskId: "t-1", text: "hello", at: 1 }],
					},
				},
			}),
			"utf8",
		);
		expect(loadHandover(paths).departments.docs?.items, "a regular handover.json still reads normally").toHaveLength(1);
		installFifo(bookFile);
		start = performance.now();
		expect(loadHandover(paths).departments, "a FIFO handover.json degrades to an empty book").toEqual({});
		expect(elapsedMs(start), "loadHandover must not block on the FIFO").toBeLessThan(1_000);
	});

	it("readTaskLedger degrades on a tasks.json FIFO while a regular ledger reads normally", (ctx) => {
		if (!hasMkfifo()) return ctx.skip("mkfifo is not available");
		const { paths } = freshProject("fifo-task-ledger");
		const rec: UnifiedTaskRecord = {
			taskId: "t-ledger",
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			text: "goal",
			state: "pending_review",
			reportPath: join(paths.projectRoot, ".pi/steward", "seed-report.md"),
			createdAt: Date.now(),
			generation: 1,
		};
		writeTaskLedger(paths, new Map([[rec.taskId, rec]]));
		expect(readTaskLedger(paths).get("t-ledger")?.taskId, "a regular tasks.json still reads normally").toBe("t-ledger");

		installFifo(paths.tasks);
		const start = performance.now();
		expect(readTaskLedger(paths).size, "a FIFO tasks.json degrades to an empty ledger").toBe(0);
		expect(elapsedMs(start), "readTaskLedger must not block on the FIFO").toBeLessThan(1_000);
	});

	it("readWorkflowLedger and readTaskHistory degrade on FIFOs and keep regular-file semantics", (ctx) => {
		if (!hasMkfifo()) return ctx.skip("mkfifo is not available");
		const { paths } = freshProject("fifo-workflow-history");

		writeFileSync(paths.workflows, JSON.stringify({ version: 3, workflows: {} }), "utf8");
		expect(() => readWorkflowLedger(paths, { strict: true }), "a regular workflows.json still parses strictly").not.toThrow();
		installFifo(paths.workflows);
		let start = performance.now();
		expect(readWorkflowLedger(paths).workflows, "a FIFO workflows.json degrades to an empty ledger").toEqual({});
		expect(workflowLedgerReadFault(paths), "a FIFO placeholder is not reported as ledger corruption").toBeUndefined();
		expect(elapsedMs(start), "readWorkflowLedger must not block on the FIFO").toBeLessThan(1_000);

		const row = {
			version: 1,
			taskId: "t-hist",
			assigner: "boss",
			assignerLabel: "boss",
			target: "w1",
			targetLabel: "Yan",
			department: "",
			text: "done",
			outcome: "done",
			createdAt: 1,
			finishedAt: 2,
			durationMs: 1,
			closedBy: "boss",
			closedByLabel: "boss",
		};
		writeFileSync(paths.taskHistory, `${JSON.stringify(row)}\n`, "utf8");
		expect(readTaskHistory(paths).map((r) => r.taskId), "a regular task-history.jsonl still reads normally").toEqual([
			"t-hist",
		]);
		installFifo(paths.taskHistory);
		start = performance.now();
		expect(readTaskHistory(paths), "a FIFO task-history.jsonl degrades to empty").toEqual([]);
		expect(elapsedMs(start), "readTaskHistory must not block on the FIFO").toBeLessThan(1_000);

		// A directory remains a strict read failure (existing closeout fail-closed contract).
		rmSync(paths.taskHistory, { force: true });
		mkdirSync(paths.taskHistory, { recursive: true });
		expect(() => readTaskHistoryAll(paths), "a directory at task-history.jsonl must still fail strict reads").toThrow();
	});
});
