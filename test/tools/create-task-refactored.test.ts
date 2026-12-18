import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.js";
import type { RackEvent } from "../../src/rack/rack-protocol.js";
import { hireMembers, saveTeam } from "../../src/team/team.js";
import { createCreateTaskTool } from "../../src/tools/boss/create-task.js";
import { createUpdateTaskTool } from "../../src/tools/boss/update-task.js";
import {
	parseWriteScopeShorthand,
	resolveCreateTaskDefaults,
} from "../../src/tools/create-task-schema.js";
import { createMemberCreateTaskTool } from "../../src/tools/member/create-task.js";
import { createMemberUpdateTaskTool } from "../../src/tools/member/update-task.js";
import { renderDeliverableBody } from "../../src/workflow/deliverable.js";
import { StewardRuntime } from "../../src/workflow/runtime.js";

const cleanupDirs: string[] = [];
const activeRuntimes: StewardRuntime[] = [];

afterEach(async () => {
	for (const rt of activeRuntimes.splice(0)) {
		try {
			await rt.settlePending(3_000);
		} catch {
			// ignore
		}
		rt.stop();
	}
	for (const dir of cleanupDirs.splice(0)) {
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {
			// ignore
		}
	}
});

function git(dir: string, args: string[]): void {
	execFileSync("git", args, { cwd: dir, stdio: "pipe" });
}

function setupGitRuntime(prefix: string, staff: Array<{ name: string; codename: string; role: "worker" | "reviewer" | "explorer" | "manager"; department?: string }>) {
	const dir = mkdtempSync(join(tmpdir(), `steward-${prefix}-`));
	cleanupDirs.push(dir);
	git(dir, ["init", "-q"]);
	git(dir, ["config", "user.email", "test@example.com"]);
	git(dir, ["config", "user.name", "Test"]);
	mkdirSync(join(dir, "src"), { recursive: true });
	writeFileSync(join(dir, "src/app.ts"), "export const v = 1;\n", "utf8");
	writeFileSync(join(dir, ".gitignore"), ".pi/\n", "utf8");
	git(dir, ["add", "."]);
	git(dir, ["commit", "-m", "init"]);

	const bossAnnouncements: string[] = [];
	const rt = new StewardRuntime({
		cwd: dir,
		deliverToBoss: (text) => {
			bossAnnouncements.push(text);
		},
	});
	activeRuntimes.push(rt);
	hireMembers(
		rt.team,
		stewardPaths(dir),
		staff.map((s) => ({ ...s, department: s.department ?? "" })),
	);
	saveTeam(stewardPaths(dir), rt.team);
	return { dir, rt, bossAnnouncements };
}

async function waitUntil(pred: () => boolean, timeoutMs = 5_000, label = "condition"): Promise<void> {
	const start = Date.now();
	while (Date.now() - start < timeoutMs) {
		if (pred()) return;
		await new Promise((r) => setTimeout(r, 25));
	}
	throw new Error(`Timed out waiting for ${label}`);
}

describe("create_task shorthand parsers", () => {
	it("parses writeScope trailing slash, #symbols, file:/dir: prefixes, and globs", () => {
		expect(
			parseWriteScopeShorthand([
				"src/team/",
				".github/",
				"src/foo.ts#fnA,fnB,fnA",
				"file:.gitignore",
				"file:src/bar.ts#Class.run",
				"dir:conf.d/",
				"src/**/*.test.ts",
			]),
		).toEqual([
			{ dir: "src/team" },
			{ dir: ".github" },
			{ path: "src/foo.ts", symbols: ["fnA", "fnB"] },
			{ file: ".gitignore" },
			{ file: "src/bar.ts", symbols: ["Class.run"] },
			{ dir: "conf.d" },
			"src/**/*.test.ts",
		]);
		expect(parseWriteScopeShorthand([])).toEqual([]);
		expect(() => parseWriteScopeShorthand(["src/foo.ts#"])).toThrow(/at least one symbol/i);
		expect(() => parseWriteScopeShorthand(["#fnA"])).toThrow(/missing a file path/i);
		expect(() => parseWriteScopeShorthand(["src/**/*.ts#fnA"])).toThrow(/glob.*cannot specify #symbols/i);
		expect(() => parseWriteScopeShorthand(["src/dir/#fnA"])).toThrow(/directory.*cannot specify #symbols/i);
	});

	it("parses atomic create_task defaults for write, manager, boss root, and read-only role tasks", () => {
		const regularWrite = resolveCreateTaskDefaults(
			{ target: "w1", goal: "Fix bug" },
			{ isBossRoot: false, targetRole: "worker" },
		);
		expect(regularWrite.isolate).toBe(true);
		expect(regularWrite.readOnly).toBeUndefined();

		const managerTask = resolveCreateTaskDefaults(
			{ target: "m1", goal: "Coordinate backend module" },
			{ isBossRoot: false, targetRole: "manager" },
		);
		expect(managerTask.isolate).toBeUndefined();
		expect(managerTask.readOnly).toBeUndefined();

		const optOutIsolate = resolveCreateTaskDefaults(
			{ target: "w1", goal: "Quick tweak", isolate: false },
			{ isBossRoot: false, targetRole: "worker" },
		);
		expect(optOutIsolate.isolate).toBeUndefined();

		const bossRoot = resolveCreateTaskDefaults(
			{ target: "boss", goal: "Ship feature" },
			{ isBossRoot: true },
		);
		expect(bossRoot.isolate).toBeUndefined();
		expect(bossRoot.readOnly).toBeUndefined();

		const autoReadOnlyReviewer = resolveCreateTaskDefaults(
			{ target: "rev", goal: "Audit module" },
			{ isBossRoot: false, targetRole: "reviewer" },
		);
		expect(autoReadOnlyReviewer.readOnly).toBe(true);
		expect(autoReadOnlyReviewer.isolate).toBeUndefined();

		expect(() =>
			resolveCreateTaskDefaults(
				{ target: "rev", goal: "Edit file", writeScope: ["src/a.ts"] },
				{ isBossRoot: false, targetRole: "reviewer" },
			),
		).toThrow(/writeScope.*read-only/i);
	});
});

describe("create_task runtime behavior after refactor", () => {
	it("auto-degrades review: auto to ready when no reviewer is hired, while review: required still blocks", async () => {
		const { dir, rt, bossAnnouncements } = setupGitRuntime("auto-review-no-reviewer", [
			{ name: "w1", codename: "Ada", role: "worker" },
		]);
		const boundDirs = new Map<string, string>();
		rt.pool.setMemberDir = async (name, nextDir) => {
			if (nextDir) boundDirs.set(name, nextDir);
			else boundDirs.delete(name);
		};
		let releaseTurn!: () => void;
		let turnStarted!: () => void;
		let startedP = new Promise<void>((r) => {
			turnStarted = r;
		});
		const arm = () => {
			startedP = new Promise<void>((r) => {
				turnStarted = r;
			});
		};
		rt.pool.runTask = async (member) => {
			const wtDir = boundDirs.get(member) ?? dir;
			writeFileSync(join(wtDir, "src/app.ts"), "export const v = 2;\nexport const extra = 1;\n".repeat(40), "utf8");
			turnStarted();
			await new Promise<void>((r) => {
				releaseTurn = r;
			});
			return { status: "done", text: "done" };
		};
		rt.start();

		// 1) Internal acceptance review: "auto" with no reviewer in team -> degrades gracefully to ready!
		arm();
		const resAuto = await rt.createTask("w1", "Implement feature with auto acceptance", undefined, undefined, {
			isolate: true,
			acceptance: { review: "auto" },
		});
		const autoTaskId = resAuto.taskId;
		await startedP;
		expect(rt.worktreeOf(autoTaskId)).toBeTruthy();

		const fields = { summary: "Implemented feature" };
		const delRes = await rt.handleMemberRpc("w1", {
			kind: "deliver",
			requestId: "del-1",
			generation: 1,
			taskId: autoTaskId,
			fields,
			body: renderDeliverableBody(fields),
		});
		expect(delRes.ok).toBe(true);
		releaseTurn();

		await waitUntil(
			() => rt.assignedTasks.get(autoTaskId)?.acceptanceState?.stage === "ready",
			5_000,
			"auto review graceful degradation",
		);
		const autoState = rt.assignedTasks.get(autoTaskId)!.acceptanceState!;
		expect(autoState.reviewDecision).toBe("exempt");
		expect(autoState.exemptReason).toContain("no reviewer hired");
		expect(bossAnnouncements.some((t) => t.includes("[ACCEPT]") && t.includes(autoTaskId))).toBe(true);

		await rt.finishTask("boss", autoTaskId, { outcome: "cancelled" });
		await rt.settlePending(3_000);

		// 2) Internal acceptance review: "required" with no reviewer -> still blocks with [ACCEPT BLOCKED].
		arm();
		const resReq = await rt.createTask("w1", "Strict reviewed change", undefined, undefined, {
			isolate: true,
			acceptance: { review: "required" },
		});
		const reqTaskId = resReq.taskId;
		await startedP;
		const delRes2 = await rt.handleMemberRpc("w1", {
			kind: "deliver",
			requestId: "del-2",
			generation: 1,
			taskId: reqTaskId,
			fields,
			body: renderDeliverableBody(fields),
		});
		expect(delRes2.ok).toBe(true);
		releaseTurn();

		await waitUntil(
			() => rt.assignedTasks.get(reqTaskId)?.acceptanceState?.stage === "blocked",
			5_000,
			"explicit review required block",
		);
		expect(rt.assignedTasks.get(reqTaskId)!.acceptanceState!.blockReason).toContain("no reviewer available");
	});

	it("rewrites relative .pi/steward/... files to main-repo absolute paths on isolated tasks", async () => {
		const { dir, rt } = setupGitRuntime("isolated-steward-paths", [
			{ name: "w1", codename: "Ada", role: "worker" },
		]);
		let capturedState = "";
		rt.pool.runTask = async () => {
			capturedState = rt.memberContextOf("w1")?.state ?? "";
			return { status: "done", text: "ok" };
		};
		rt.start();

		const createTool = createCreateTaskTool(() => rt);
		const res = await createTool.execute(
			"c-files",
			{
				target: "w1",
				goal: "Read spec and update app",
				files: [".pi/steward/tmp/spec.md:12", "src/app.ts:1"],
			},
			undefined,
			undefined,
			{} as never,
		);
		expect(res.isError).toBeFalsy();
		await rt.settlePending(3_000);

		const absSpec = `${resolve(dir, ".pi/steward/tmp/spec.md")}:12`;
		expect(capturedState).toContain(absSpec);
		expect(capturedState).toContain("src/app.ts:1");
	});

	it("respects options.keepSourceOpen on followUpOf and auto-closes only when omitted", async () => {
		const { rt } = setupGitRuntime("followup-keep-open", [
			{ name: "rev", codename: "Chen", role: "reviewer" },
			{ name: "w1", codename: "Ada", role: "worker" },
		]);
		let releaseRev!: () => void;
		let revStarted!: () => void;
		const revStartedP = new Promise<void>((r) => {
			revStarted = r;
		});
		rt.pool.runTask = async (member) => {
			if (member === "rev") {
				revStarted();
				await new Promise<void>((r) => {
					releaseRev = r;
				});
			}
			return { status: "done", text: "done" };
		};
		rt.start();

		const createTool = createCreateTaskTool(() => rt);
		const ctx = {} as never;
		// Reviewer target is auto-readOnly even without passing readOnly: true.
		const revRes = await createTool.execute("c-rev", { target: "rev", goal: "Audit app.ts" }, undefined, undefined, ctx);
		expect(revRes.isError).toBeFalsy();
		const revId = (revRes.details as { taskId: string }).taskId;
		expect(rt.assignedTasks.get(revId)?.readOnly).toBe(true);

		await revStartedP;
		const del = await rt.handleMemberRpc("rev", {
			kind: "deliver",
			requestId: "d-rev",
			generation: 1,
			taskId: revId,
			fields: { summary: "Found #1 and #2" },
			body: "## Summary\nFound #1 and #2",
		});
		expect(del.ok).toBe(true);
		releaseRev();
		await rt.settlePending(3_000);

		// 1) Internal followUpOf without closeSource -> source stays pending_review.
		await rt.createTask("w1", "Fix #1", undefined, undefined, {
			followUpOf: revId,
			findingRef: "#1",
			isolate: true,
		});
		expect(rt.assignedTasks.get(revId)?.state).toBe("pending_review");

		// 2) Internal followUpOf with closeSource: true -> source is auto-closed after dispatch.
		const closeRes = await rt.createTask("w1", "Fix #2", undefined, undefined, {
			followUpOf: revId,
			findingRef: "#2",
			closeSource: true,
			isolate: true,
		});
		expect(closeRes.sourceClosed).toBe(true);
		expect(rt.assignedTasks.has(revId)).toBe(false);
	});

	it("accepts writeScope shorthand on both boss and member update_task", async () => {
		const { rt } = setupGitRuntime("update-task-shorthand", [
			{ name: "w1", codename: "Ada", role: "worker" },
		]);
		rt.pool.runTask = async () => new Promise(() => {});
		rt.start();

		const createTool = createCreateTaskTool(() => rt);
		const updateTool = createUpdateTaskTool(() => rt);
		const created = await createTool.execute(
			"c-upd",
			{ target: "w1", goal: "Edit app", writeScope: ["src/app.ts"] },
			undefined,
			undefined,
			{} as never,
		);
		const taskId = (created.details as { taskId: string }).taskId;
		const updated = await updateTool.execute(
			"u-upd",
			{ taskId, writeScope: ["src/team/", "src/app.ts#v"] },
			undefined,
			undefined,
			{} as never,
		);
		expect(updated.isError).toBeFalsy();
		expect(rt.assignedTasks.get(taskId)?.brief?.writeScope).toEqual([
			{ dir: "src/team" },
			{ path: "src/app.ts", symbols: ["v"] },
		]);

		const events: RackEvent[] = [];
		const memberUpdate = createMemberUpdateTaskTool(1, (ev) => {
			events.push(ev);
			return true;
		});
		const memRes = await memberUpdate.execute(
			"mu-1",
			{ taskId, writeScope: ["file:.gitignore", "src/foo.ts#a,b"] },
			undefined,
			undefined,
			{} as never,
		);
		expect(memRes.isError).toBeFalsy();
		const updateEv = events[0];
		expect(updateEv?.kind).toBe("update_task");
		if (updateEv?.kind === "update_task") {
			expect(updateEv.writeScope).toEqual([{ file: ".gitignore" }, { path: "src/foo.ts", symbols: ["a", "b"] }]);
		}

		const memberCreateEvents: RackEvent[] = [];
		const memberCreate = createMemberCreateTaskTool(1, (ev) => {
			memberCreateEvents.push(ev);
			return true;
		});
		const mcRes = await memberCreate.execute(
			"mc-1",
			{
				target: "w1",
				goal: "Parallel fix",
				writeScope: ["src/dir/"],
				options: { isolate: false },
			},
			undefined,
			undefined,
			{} as never,
		);
		expect(mcRes.isError).toBeFalsy();
		const delEv = memberCreateEvents[0];
		expect(delEv?.kind).toBe("delegate");
		if (delEv?.kind === "delegate") {
			expect(delEv.applyDefaults).toBe(true);
			expect(delEv.isolate).toBe(false);
			expect(delEv.writeScope).toEqual([{ dir: "src/dir" }]);
		}
	});
});
