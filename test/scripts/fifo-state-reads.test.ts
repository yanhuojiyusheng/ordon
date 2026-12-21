/**
 * Regression (Tessa wave4 audit T4): every remaining state/log reader must degrade immediately on a writerless FIFO
 * instead of blocking the foreground event loop inside `readFileSync(path)`. These are the leftover reads that the
 * earlier FIFO sweeps (`fifo-blocking-reads`, `fifo-runtime-reads`, `fifo-startup-reads`, `fifo-rack-reads`) missed:
 * boss prompt addenda, suspension digests/snapshots, crash-log tails, deliverable readers, session JSONL helpers,
 * task body rollback, upstream full outputs, and bg_task log fallback.
 *
 * The source guard at the end keeps every listed file free of bare `readFileSync` so a future edit cannot
 * silently reintroduce a blocking state read.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { agentFile, projectStewardRoot } from "../../src/project/paths.ts";
import { BOSS_PROMPT, buildBossPrompt } from "../../src/prompts/boss.ts";
import { readCrashLogTail } from "../../src/project/crash-log.ts";
import { BgTaskManager } from "../../src/workflow/bg-tasks.ts";
import {
	distillRoleSwitchSessionFile,
	distillSessionFileForContextMode,
	parseSessionJsonlEntries,
	resetSessionFileFresh,
} from "../../src/workflow/clone-seed.ts";
import {
	deliverableFileDigest,
	deliverableFileHash,
	readDeliverableDocumentBody,
} from "../../src/workflow/deliverable.ts";
import { departmentBoardSnapshotFile, readReportDigest, takeDepartmentBoardSnapshot } from "../../src/workflow/suspend.ts";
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

async function waitFor(predicate: () => boolean, timeoutMs = 5_000, label = "condition"): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((res) => setTimeout(res, 20));
	}
	throw new Error(`Timed out waiting for: ${label}`);
}

const CLONE_META = {
	sourceName: "w1",
	sourceCodename: "Ada",
	sourceRole: "worker",
	targetName: "w2",
	targetCodename: "Lin",
	targetRole: "reviewer",
};

describe("FIFO-safe leftover state and log readers", () => {
	it("boss addendum reads degrade immediately on team and project FIFO placeholders", (ctx) => {
		if (!hasMkfifo()) return ctx.skip("mkfifo is not available");
		const { paths } = freshProject("fifo-boss-addendum");
		const teamPrompt = agentFile(paths, "boss");
		const projectPrompt = join(projectStewardRoot(paths.projectRoot), "agents", "boss.md");

		mkdirSync(dirname(teamPrompt), { recursive: true });
		writeFileSync(teamPrompt, "Team addendum line", "utf8");
		expect(buildBossPrompt(paths), "a regular team addendum still appends").toContain("## Project Addendum\n\nTeam addendum line");

		installFifo(teamPrompt);
		installFifo(projectPrompt);
		const start = performance.now();
		expect(buildBossPrompt(paths), "FIFO addenda degrade to the built-in prompt").toBe(BOSS_PROMPT);
		expect(elapsedMs(start), "buildBossPrompt must not block on FIFOs").toBeLessThan(1_000);
	});

	it("suspension snapshot and report digest readers degrade immediately on FIFOs", (ctx) => {
		if (!hasMkfifo()) return ctx.skip("mkfifo is not available");
		const { paths } = freshProject("fifo-suspend-readers");
		const snapshot = departmentBoardSnapshotFile(paths, "docs");
		mkdirSync(dirname(snapshot), { recursive: true });
		writeFileSync(
			snapshot,
			JSON.stringify({ department: "docs", content: "board body", deadline: Date.now() + 60_000 }),
			"utf8",
		);
		expect(takeDepartmentBoardSnapshot(paths, "docs"), "a regular unexpired snapshot still restores").toBe("board body");
		installFifo(snapshot);
		let start = performance.now();
		expect(takeDepartmentBoardSnapshot(paths, "docs"), "a FIFO snapshot degrades to undefined").toBeUndefined();
		expect(elapsedMs(start), "takeDepartmentBoardSnapshot must not block on the FIFO").toBeLessThan(1_000);

		const report = join(paths.root, "report.md");
		writeFileSync(report, "# Deliverable: x\n\n## Summary\n\ndigest body\n", "utf8");
		expect(readReportDigest(report), "a regular report still yields its digest").toMatchObject({
			status: "done",
			result: "digest body",
		});
		installFifo(report);
		start = performance.now();
		expect(readReportDigest(report), "a FIFO report degrades to an empty digest").toEqual({});
		expect(elapsedMs(start), "readReportDigest must not block on the FIFO").toBeLessThan(1_000);
	});

	it("readCrashLogTail degrades immediately on a crash log FIFO", (ctx) => {
		if (!hasMkfifo()) return ctx.skip("mkfifo is not available");
		const { dir } = freshProject("fifo-crash-log");
		const file = join(dir, "crash.log");
		writeFileSync(file, "line one\nline two\n", "utf8");
		expect(readCrashLogTail(1, file), "a regular crash log still returns its tail").toEqual({
			path: file,
			text: "line two",
		});
		installFifo(file);
		const start = performance.now();
		expect(readCrashLogTail(1, file), "a FIFO crash log degrades to empty text").toEqual({ path: file, text: "" });
		expect(elapsedMs(start), "readCrashLogTail must not block on the FIFO").toBeLessThan(1_000);
	});

	it("deliverable body, hash and digest readers degrade immediately on a FIFO", (ctx) => {
		if (!hasMkfifo()) return ctx.skip("mkfifo is not available");
		const { paths } = freshProject("fifo-deliverable-readers");
		const file = join(paths.root, "t-1.v1.md");
		const digest = "a".repeat(64);
		writeFileSync(file, `# Deliverable: t-1\n- Digest: ${digest}\n\n## Summary\n\nbody text\n`, "utf8");
		expect(readDeliverableDocumentBody(file), "a regular deliverable body still reads").toContain("body text");
		expect(deliverableFileHash(file), "a regular deliverable still hashes").toMatch(/^[0-9a-f]{64}$/);
		expect(deliverableFileDigest(file), "a regular deliverable still exposes its digest").toBe(digest);

		installFifo(file);
		const start = performance.now();
		expect(readDeliverableDocumentBody(file), "a FIFO deliverable body degrades to undefined").toBeUndefined();
		expect(deliverableFileHash(file), "a FIFO deliverable hash degrades to undefined").toBeUndefined();
		expect(deliverableFileDigest(file), "a FIFO deliverable digest degrades to undefined").toBeUndefined();
		expect(elapsedMs(start), "deliverable readers must not block on the FIFO").toBeLessThan(1_000);
	});

	it("clone-seed session JSONL helpers degrade immediately on a session FIFO", (ctx) => {
		if (!hasMkfifo()) return ctx.skip("mkfifo is not available");
		const { paths } = freshProject("fifo-clone-seed");
		const sessionFile = join(paths.root, "session.jsonl");
		installFifo(sessionFile);
		const start = performance.now();
		expect(parseSessionJsonlEntries(sessionFile), "parseSessionJsonlEntries degrades to empty").toEqual([]);
		expect(
			distillRoleSwitchSessionFile(sessionFile, CLONE_META),
			"distillRoleSwitchSessionFile degrades to undefined",
		).toBeUndefined();
		expect(resetSessionFileFresh(sessionFile), "resetSessionFileFresh degrades to no reset").toEqual({ reset: false });
		expect(
			distillSessionFileForContextMode(sessionFile, CLONE_META),
			"distillSessionFileForContextMode degrades to undefined",
		).toBeUndefined();
		expect(elapsedMs(start), "clone-seed session readers must not block on the FIFO").toBeLessThan(1_000);
	});

	it("bg_task status log-tail fallback degrades immediately on a log FIFO", async (ctx) => {
		if (!hasMkfifo()) return ctx.skip("mkfifo is not available");
		const { paths } = freshProject("fifo-bg-log");
		const manager = new BgTaskManager(paths, () => {});
		const started = manager.start({ owner: "boss", command: "true", dir: paths.projectRoot, dirLabel: "." });
		try {
			expect(started.ok, started.text).toBe(true);
			const id = started.task!.id;
			await waitFor(() => manager.status("boss", id).task?.status !== "running", 5_000, "bg task completion");
			installFifo(started.task!.logFile);
			const start = performance.now();
			const view = manager.status("boss", id);
			expect(view.ok, view.text).toBe(true);
			expect(elapsedMs(start), "bg_task status must not block on the log FIFO").toBeLessThan(1_000);
		} finally {
			manager.cancelAll("test cleanup");
		}
	});

	it("the eight refreshed state readers contain no bare readFileSync(path) call", () => {
		const files = [
			"src/prompts/boss.ts",
			"src/workflow/suspend.ts",
			"src/project/crash-log.ts",
			"src/workflow/deliverable.ts",
			"src/workflow/tasks/update.ts",
			"src/workflow/graph-engine.ts",
			"src/workflow/bg-tasks.ts",
			"src/workflow/clone-seed.ts",
		];
		const root = resolve(import.meta.dirname, "../..");
		for (const file of files) {
			const source = readFileSync(join(root, file), "utf8");
			expect(source, `${file} must read state through readRegularFileSync/readRegularFileDetailedSync`).not.toContain(
				"readFileSync",
			);
		}
	});
});
