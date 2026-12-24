/**
 * Regression test: rack-side state reads must never block the shared rack subprocess when a state path is occupied by a
 * writerless FIFO. The member ledger/workflow/team readers run inside the rack process that hosts every member session,
 * and the member-side protocol helpers read the three-layer config on each render/wait; a synchronous `readFileSync`
 * there would hang every member of that rack. They now share the non-blocking `O_RDONLY | O_NONBLOCK` + `fstat` regular
 * file read (`src/workflow/safe-read-file.ts` via `src/workflow/report.ts`) and degrade to missing/empty/controlled error.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { actingVacantDeptsOf, readDiskTaskLedger, readDiskWorkflows } from "../../src/rack/member-tasks.ts";
import { memberLanguageOf, memberWaitTimeoutMsOf } from "../../src/rack/rack-protocol.ts";
import * as wt from "../../src/workflow/worktree.ts";

const created: string[] = [];

afterEach(() => {
	for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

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

/** A clean git repository so the worktree loader really reaches its index read. */
function freshGitRepo(tag: string): string {
	const dir = mkdtempSync(join(tmpdir(), `fifo-${tag}-`));
	created.push(dir);
	writeFileSync(join(dir, "README.md"), "hello\n");
	const git = (args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
	git(["init", "-q", "-b", "main"]);
	git(["config", "user.email", "t@example.com"]);
	git(["config", "user.name", "t"]);
	git(["config", "commit.gpgsign", "false"]);
	git(["add", "-A"]);
	git(["commit", "-q", "-m", "init"]);
	return dir;
}

const elapsedMs = (start: number): number => performance.now() - start;

describe("FIFO-safe rack reads", () => {
	it("readDiskTaskLedger degrades on a tasks.json FIFO while a regular ledger still reads normally", (ctx) => {
		if (!hasMkfifo()) return ctx.skip("mkfifo is not available");
		const root = mkdtempSync(join(tmpdir(), "fifo-rack-ledger-"));
		created.push(root);
		const ledger = join(root, "tasks.json");
		writeFileSync(
			ledger,
			JSON.stringify({
				version: 2,
				tasks: [{ taskId: "t-rack", target: "w1", assigner: "boss", text: "goal", state: "active" }],
			}),
			"utf8",
		);
		const regular = readDiskTaskLedger(root);
		expect(regular.ok, "a regular tasks.json still reads normally").toBe(true);
		expect(regular.ok ? regular.tasks.map((task) => task.taskId) : []).toEqual(["t-rack"]);

		installFifo(ledger);
		const start = performance.now();
		const fifo = readDiskTaskLedger(root);
		expect(elapsedMs(start), "readDiskTaskLedger must not block on the FIFO").toBeLessThan(1_000);
		expect(fifo.ok, "a FIFO tasks.json reports a controlled unreadable ledger instead of hanging").toBe(false);
		expect(fifo.ok ? "" : fifo.reason).toContain("File read failed");
	});

	it("readDiskWorkflows and actingVacantDeptsOf degrade on FIFOs while regular files still read", (ctx) => {
		if (!hasMkfifo()) return ctx.skip("mkfifo is not available");
		const root = mkdtempSync(join(tmpdir(), "fifo-rack-team-"));
		created.push(root);
		const workflows = join(root, "workflows.json");
		writeFileSync(workflows, JSON.stringify({ version: 3, workflows: {} }), "utf8");
		expect(readDiskWorkflows(root), "a regular workflows.json still parses").toEqual({});
		installFifo(workflows);
		let start = performance.now();
		expect(readDiskWorkflows(root), "a FIFO workflows.json degrades to an empty ledger").toEqual({});
		expect(elapsedMs(start), "readDiskWorkflows must not block on the FIFO").toBeLessThan(1_000);

		const team = join(root, "team.json");
		writeFileSync(
			team,
			JSON.stringify({
				departments: [{ name: "core", manager: "m1", parent: "" }],
				members: { m1: { name: "m1", codename: "Mia", role: "manager", department: "core", generation: 1 } },
			}),
			"utf8",
		);
		expect(actingVacantDeptsOf(root, "boss", "manager"), "a regular team.json still resolves active managers").toEqual(
			new Set(),
		);
		installFifo(team);
		start = performance.now();
		expect(actingVacantDeptsOf(root, "boss", "manager"), "a FIFO team.json degrades to no acting departments").toEqual(
			new Set(),
		);
		expect(elapsedMs(start), "actingVacantDeptsOf must not block on the FIFO").toBeLessThan(1_000);
	});

	it("memberLanguageOf and memberWaitTimeoutMsOf fall back on a FIFO config while a regular config still applies", (ctx) => {
		if (!hasMkfifo()) return ctx.skip("mkfifo is not available");
		const repo = mkdtempSync(join(tmpdir(), "fifo-rack-config-"));
		created.push(repo);
		const stewardRoot = join(repo, ".pi/steward/teams/t1");
		const config = join(stewardRoot, "config.json");
		mkdirSync(stewardRoot, { recursive: true });
		writeFileSync(config, JSON.stringify({ language: "zh", waitTimeoutMs: 123_000 }), "utf8");
		expect(memberLanguageOf(stewardRoot), "a regular team config still applies").toBe("zh");
		expect(memberWaitTimeoutMsOf(stewardRoot), "a regular team config still applies").toBe(123_000);

		installFifo(config);
		const previous = process.env.PI_STEWARD_GLOBAL_CONFIG;
		process.env.PI_STEWARD_GLOBAL_CONFIG = "none";
		try {
			const start = performance.now();
			expect(memberLanguageOf(stewardRoot), "a FIFO config falls back to the en default").toBe("en");
			expect(memberWaitTimeoutMsOf(stewardRoot), "a FIFO config falls back to the 60 minute default").toBe(3_600_000);
			expect(elapsedMs(start), "memberLanguageOf/memberWaitTimeoutMsOf must not block on the FIFO").toBeLessThan(1_000);
		} finally {
			if (previous === undefined) delete process.env.PI_STEWARD_GLOBAL_CONFIG;
			else process.env.PI_STEWARD_GLOBAL_CONFIG = previous;
		}
	});

	it("worktree index and claim reads never block on a FIFO", (ctx) => {
		if (!hasMkfifo()) return ctx.skip("mkfifo is not available");
		const dir = freshGitRepo("wt");
		const state = join(dir, ".pi/steward/teams/default");
		const indexDir = join(state, "worktree-index");
		const indexFile = join(indexDir, "t-idx.json");
		mkdirSync(indexDir, { recursive: true });
		writeFileSync(
			indexFile,
			JSON.stringify({ taskId: "t-idx", base: "main", baseCommit: "a".repeat(40), createdAt: 1 }),
			"utf8",
		);
		expect(
			wt.loadWorktreesDetailed(dir).records.map((record) => record.taskId),
			"a regular worktree index entry still loads",
		).toContain("t-idx");

		installFifo(indexFile);
		let start = performance.now();
		expect(
			wt.loadWorktreesDetailed(dir).records.map((record) => record.taskId),
			"a FIFO index entry is skipped instead of hanging the load",
		).not.toContain("t-idx");
		expect(elapsedMs(start), "loadWorktreesDetailed must not block on the FIFO index").toBeLessThan(1_000);

		const claim = join(state, "worktrees", "t-claim.claim");
		installFifo(claim);
		start = performance.now();
		const pruned = wt.pruneStaleWorktreeArtifactsDetailed(dir);
		expect(elapsedMs(start), "pruneStaleWorktreeArtifactsDetailed must not block on the FIFO claim").toBeLessThan(1_000);
		expect(pruned.removed, "a FIFO claim placeholder is reclaimed as a non-regular leftover").toBeGreaterThanOrEqual(1);
	});

	it("create worktree claim reuse on a FIFO placeholder does not hang", (ctx) => {
		if (!hasMkfifo()) return ctx.skip("mkfifo is not available");
		const dir = freshGitRepo("wt-claim");
		const taskPath = wt.worktreePath(dir, "t-fifo");
		installFifo(`${taskPath}.claim`);
		const start = performance.now();
		const record = wt.createWorktree({ root: dir, taskId: "t-fifo" });
		expect(elapsedMs(start), "createWorktree must not block on a FIFO claim").toBeLessThan(5_000);
		expect(record.taskId).toBe("t-fifo");
		wt.removeWorktree(record, { force: true });
	});
});
