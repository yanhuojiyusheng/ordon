import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.js";
import type { RackEvent } from "../../src/rack/rack-protocol.js";
import { hireMembers, saveTeam } from "../../src/team/team.js";
import { createCreateWfTool } from "../../src/tools/boss/create-wf.js";
import { createUpdateWfTool } from "../../src/tools/boss/update-wf.js";
import { parseWriteScopeShorthand } from "../../src/tools/wf-schema.js";
import { createMemberCreateWfTool } from "../../src/tools/member/create-wf.js";
import { createMemberUpdateWfTool } from "../../src/tools/member/update-wf.js";
import { readWorkflowLedger } from "../../src/workflow/graph-store.js";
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

describe("wf shorthand parsers", () => {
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
});

describe("create_wf & update_wf runtime behavior", () => {
	it("rewrites relative .pi/steward/... files to main-repo absolute paths on isolated workflow tasks", async () => {
		const { dir, rt } = setupGitRuntime("isolated-steward-paths", [
			{ name: "w1", codename: "Ada", role: "worker" },
		]);
		let capturedState = "";
		rt.pool.runTask = async () => {
			capturedState = rt.memberContextOf("w1")?.state ?? "";
			return { status: "done", text: "ok" };
		};
		rt.start();

		const createTool = createCreateWfTool(() => rt);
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

	it("respects closeSource on internal followUpOf dispatch", async () => {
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

		const revRes = await rt.createTask("rev", "Audit app.ts", "boss", undefined, { readOnly: true });
		const revId = revRes.taskId;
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

	it("accepts writeScope shorthand on both boss and member create_wf / update_wf", async () => {
		const { dir, rt } = setupGitRuntime("update-wf-shorthand", [
			{ name: "w1", codename: "Ada", role: "worker" },
		]);
		rt.pool.runTask = async () => new Promise(() => {});
		rt.start();

		const createTool = createCreateWfTool(() => rt);
		const updateTool = createUpdateWfTool(() => rt);
		const created = await createTool.execute(
			"c-upd",
			{ target: "w1", goal: "Edit app", writeScope: ["src/app.ts"] },
			undefined,
			undefined,
			{} as never,
		);
		const wfId = (created.details as { wfId: string }).wfId;
		const stepTaskId = readWorkflowLedger(stewardPaths(dir)).workflows[wfId]!.nodes.step!.taskId!;
		const updated = await updateTool.execute(
			"u-upd",
			{ wfId, writeScope: ["src/team/", "src/app.ts#v"] },
			undefined,
			undefined,
			{} as never,
		);
		expect(updated.isError).toBeFalsy();
		expect(rt.assignedTasks.get(stepTaskId)?.brief?.writeScope).toEqual([
			{ dir: "src/team" },
			{ path: "src/app.ts", symbols: ["v"] },
		]);

		const events: RackEvent[] = [];
		const memberUpdate = createMemberUpdateWfTool(1, (ev) => {
			events.push(ev);
			return true;
		});
		const memRes = await memberUpdate.execute(
			"mu-1",
			{ wfId, writeScope: ["file:.gitignore", "src/foo.ts#a,b"] },
			undefined,
			undefined,
			{} as never,
		);
		expect(memRes.isError).toBeFalsy();
		const updateEv = events[0];
		expect(updateEv?.kind).toBe("update_wf");
		if (updateEv?.kind === "update_wf") {
			expect(updateEv.writeScope).toEqual(["file:.gitignore", "src/foo.ts#a,b"]);
		}

		const memberCreateEvents: RackEvent[] = [];
		const memberCreate = createMemberCreateWfTool(1, (ev) => {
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
		const createEv = memberCreateEvents[0];
		expect(createEv?.kind).toBe("create_wf");
		if (createEv?.kind === "create_wf") {
			expect(createEv.options?.isolate).toBe(false);
			expect(createEv.writeScope).toEqual(["src/dir/"]);
		}
	});
});
