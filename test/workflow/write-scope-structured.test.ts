import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { checkWorktreeToolCall } from "../../src/rack/worktree-guard.ts";
import { hireMembers, saveTeam } from "../../src/team/team.ts";
import { createCreateTaskTool } from "../../src/tools/boss/create-task.ts";
import { createUpdateTaskTool } from "../../src/tools/boss/update-task.ts";
import {
	findOutOfScopePaths,
	findWriteScopeOverlaps,
	formatTaskBrief,
	formatWriteScopeEntry,
	matchesScopePattern,
	matchesWriteScope,
	normalizeWriteScopeList,
	normalizeWriteScopeStrict,
	parseTaskBrief,
	scopePatternsOverlap,
	type WriteScopeEntry,
} from "../../src/workflow/brief.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { trackRuntime, trackTempDir } from "../helpers/fixture.ts";

function fakeToolCtx(cwd: string): ExtensionToolContext {
	return { cwd } as unknown as ExtensionToolContext;
}

function gitIn(dir: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function freshGitRepo(tag: string): string {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), `steward-${tag}-`)));
	gitIn(dir, "init", "-b", "master");
	gitIn(dir, "config", "user.email", "test@example.com");
	gitIn(dir, "config", "user.name", "Test");
	writeFileSync(join(dir, ".gitignore"), ".steward-tmp-owner.json\n", "utf8");
	mkdirSync(join(dir, ".github", "workflows"), { recursive: true });
	writeFileSync(join(dir, ".github", "workflows", "ci.yml"), "name: CI\n", "utf8");
	writeFileSync(join(dir, "runtime-tasks.ts"), "export const a = 1;\nexport const b = 2;\n", "utf8");
	writeFileSync(join(dir, "other.ts"), "export const other = 1;\n", "utf8");
	gitIn(dir, "add", ".gitignore", ".github/workflows/ci.yml", "runtime-tasks.ts", "other.ts");
	gitIn(dir, "commit", "-m", "initial commit");
	return dir;
}

function setupRuntime(tag: string) {
	const dir = freshGitRepo(tag);
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: `sess-${tag}`,
		deliverToBoss: () => {},
	});
	trackRuntime(rt);
	rt.pool.setMemberTaskReadOnly = async () => {};
	rt.pool.setMemberWriteScope = async () => {};
	return { dir, rt };
}

describe("structured writeScope: explicit file/dir disambiguation and validation", () => {
	it("distinguishes explicit { file } from { dir } even for dotted dirs and extensionless files", () => {
		expect(matchesScopePattern(".gitignore", { file: ".gitignore" })).toBe(true);
		expect(matchesScopePattern(".gitignore/nested", { file: ".gitignore" })).toBe(false);
		expect(matchesScopePattern("Makefile", { file: "Makefile" })).toBe(true);
		expect(matchesScopePattern("Makefile/sub", { file: "Makefile" })).toBe(false);

		expect(matchesScopePattern(".github/workflows/ci.yml", { dir: ".github" })).toBe(true);
		expect(matchesScopePattern("conf.d/app.conf", { dir: "conf.d" })).toBe(true);
		expect(matchesScopePattern("conf.d-other/app.conf", { dir: "conf.d" })).toBe(false);

		expect(scopePatternsOverlap({ file: ".gitignore" }, { file: ".gitignore/nested" })).toBe(false);
		expect(scopePatternsOverlap({ file: ".gitignore" }, ".gitignore")).toBe(true);
		expect(scopePatternsOverlap({ dir: ".github" }, ".github/workflows/ci.yml")).toBe(true);
		expect(scopePatternsOverlap({ dir: "conf.d" }, "conf.d/a.yaml")).toBe(true);
		expect(scopePatternsOverlap({ dir: "conf.d" }, "conf.d-extra/a.yaml")).toBe(false);

		const scope: WriteScopeEntry[] = [
			{ file: ".gitignore" },
			{ dir: ".github" },
			{ path: "src/workflow/runtime-tasks.ts", symbols: ["resetMemberProfiles"] },
		];
		expect(matchesWriteScope(".gitignore", scope)).toBe(true);
		expect(matchesWriteScope(".github/workflows/ci.yml", scope)).toBe(true);
		expect(matchesWriteScope("src/workflow/runtime-tasks.ts", scope)).toBe(true);
		expect(findOutOfScopePaths([".gitignore", ".github/workflows/ci.yml", ".gitignore/sub", "src/other.ts"], scope)).toEqual([
			".gitignore/sub",
			"src/other.ts",
		]);
	});

	it("validates structured entries strictly and merges duplicate file symbols cleanly", () => {
		expect(() => normalizeWriteScopeStrict([{}])).toThrow(/exactly one of file, dir, or path/i);
		expect(() => normalizeWriteScopeStrict([{ file: "a.ts", dir: "src" }])).toThrow(/cannot combine file, dir, and path/i);
		expect(() => normalizeWriteScopeStrict([{ dir: ".github", symbols: ["foo"] }])).toThrow(/symbols cannot be combined with dir/i);
		expect(() => normalizeWriteScopeStrict([{ path: "src/*.ts", symbols: ["foo"] }])).toThrow(/symbols cannot be combined with a glob/i);
		expect(() => normalizeWriteScopeStrict([{ file: "src/*.ts" }])).toThrow(/file cannot contain glob/i);
		expect(() => normalizeWriteScopeStrict([{ path: "src/a.ts", symbols: [""] }])).toThrow(/non-empty strings/i);

		const mergedSymbols = normalizeWriteScopeStrict([
			{ path: "src/a.ts", symbols: ["foo"] },
			{ path: "src/a.ts", symbols: ["bar", "foo"] },
		]);
		expect(mergedSymbols).toEqual([{ path: "src/a.ts", symbols: ["foo", "bar"] }]);

		const wholeSubsumesSymbols = normalizeWriteScopeList([
			{ path: "src/a.ts", symbols: ["foo"] },
			"src/a.ts",
		]);
		expect(wholeSubsumesSymbols).toEqual(["src/a.ts"]);
	});

	it("round-trips structured writeScope entries through formatTaskBrief and parseTaskBrief", () => {
		const scope: WriteScopeEntry[] = [
			{ dir: ".github" },
			{ file: ".gitignore" },
			{ path: "src/workflow/runtime-tasks.ts", symbols: ["TaskController.resetMemberProfiles", "reworkTask"] },
		];
		const formatted = formatTaskBrief("Update CI and profile reset", { writeScope: scope });
		expect(formatted).toContain(
			"- writeScope: dir:.github, file:.gitignore, src/workflow/runtime-tasks.ts [symbols: TaskController.resetMemberProfiles, reworkTask]",
		);
		const parsed = parseTaskBrief(formatted);
		expect(parsed.brief.writeScope).toEqual([
			{ dir: ".github" },
			{ file: ".gitignore" },
			{ path: "src/workflow/runtime-tasks.ts", symbols: ["TaskController.resetMemberProfiles", "reworkTask"] },
		]);
	});

	it("enforces structured file/dir/path boundaries in checkWorktreeToolCall", () => {
		const repoDir = trackTempDir(mkdtempSync(join(tmpdir(), "steward-ws-struct-guard-")));
		const scope: WriteScopeEntry[] = [
			{ file: ".gitignore" },
			{ dir: ".github" },
			{ path: "src/workflow/runtime-tasks.ts", symbols: ["resetMemberProfiles"] },
		];

		expect(
			checkWorktreeToolCall({ toolName: "edit", input: { path: ".gitignore" } }, repoDir, { repoRoot: repoDir, writeScope: scope }),
		).toBeUndefined();
		expect(
			checkWorktreeToolCall({ toolName: "write", input: { path: ".github/workflows/release.yml" } }, repoDir, { repoRoot: repoDir, writeScope: scope }),
		).toBeUndefined();
		expect(
			checkWorktreeToolCall({ toolName: "edit", input: { path: "src/workflow/runtime-tasks.ts" } }, repoDir, { repoRoot: repoDir, writeScope: scope }),
		).toBeUndefined();

		const blockedDotSub = checkWorktreeToolCall({ toolName: "write", input: { path: ".gitignore/sub" } }, repoDir, { repoRoot: repoDir, writeScope: scope });
		expect(blockedDotSub?.block).toBe(true);
		expect(blockedDotSub?.reason).toContain("file:.gitignore");
		expect(blockedDotSub?.reason).toContain("dir:.github");
		expect(blockedDotSub?.reason).toContain(formatWriteScopeEntry(scope[2]!));
	});
});

describe("structured writeScope: symbol-aware overlap classification", () => {
	it("classifies disjoint symbols on the same file as disjoint_symbols and colliding/qualified symbols as conflict", () => {
		const active = [
			{
				taskId: "t-1",
				target: "w1",
				codename: "Bai",
				state: "active" as const,
				writeScope: [{ path: "src/workflow/runtime-tasks.ts", symbols: ["TaskController.reworkTask"] }],
			},
			{
				taskId: "t-2",
				target: "w2",
				codename: "Yan",
				state: "active" as const,
				writeScope: [{ path: "src/workflow/runtime-tasks.ts", symbols: ["TaskController.finishTaskLocked"] }],
			},
		];

		const disjoint = findWriteScopeOverlaps(
			[{ path: "src/workflow/runtime-tasks.ts", symbols: ["resetMemberProfiles"] }],
			active,
			"w3",
		);
		expect(disjoint).toHaveLength(2);
		expect(disjoint.every((o) => o.severity === "disjoint_symbols")).toBe(true);
		expect(disjoint[0]!.hits[0]!.relation).toBe("disjoint_symbols");

		const colliding = findWriteScopeOverlaps(
			[{ path: "src/workflow/runtime-tasks.ts", symbols: ["finishTaskLocked"] }],
			active,
			"w3",
		);
		const hitT1 = colliding.find((o) => o.taskId === "t-1");
		const hitT2 = colliding.find((o) => o.taskId === "t-2");
		expect(hitT1?.severity).toBe("disjoint_symbols");
		expect(hitT2?.severity).toBe("conflict");
		expect(hitT2?.hits[0]?.sharedSymbols).toEqual(["finishTaskLocked"]);

		// Whole-file edit vs symbol-scoped edit remains a conflict.
		const wholeFile = findWriteScopeOverlaps(["src/workflow/runtime-tasks.ts"], active, "w3");
		expect(wholeFile.every((o) => o.severity === "conflict")).toBe(true);
	});
});

describe("structured writeScope: runtime E2E with Boss tools and deliver gate", () => {
	it("downgrades disjoint symbols to [Same-file parallel (disjoint symbols)] while keeping [Potential write overlap] on symbol collision", async () => {
		const { dir, rt } = setupRuntime("ws-symbols-e2e");
		hireMembers(rt.team, rt.paths, [
			{ name: "w1", codename: "Bai", role: "worker", department: "" },
			{ name: "w2", codename: "Yan", role: "worker", department: "" },
			{ name: "w3", codename: "Hai", role: "worker", department: "" },
		]);
		saveTeam(rt.paths, rt.team);

		let release!: () => void;
		const hold = new Promise<void>((resolve) => {
			release = resolve;
		});
		rt.pool.runTask = async () => {
			await hold;
			return { status: "done", text: "done" };
		};

		const createTool = createCreateTaskTool(() => rt);
		const updateTool = createUpdateTaskTool(() => rt);
		const ctx = fakeToolCtx(dir);

		try {
			const res1 = await createTool.execute(
				"c1",
				{
					target: "w1",
					goal: "Refactor rework plan",
					isolate: true,
					writeScope: [{ path: "runtime-tasks.ts", symbols: ["TaskController.reworkTask"] }],
				},
				undefined,
				undefined,
				ctx,
			);
			expect(res1.isError).toBeFalsy();

			// w2 edits a disjoint symbol in the same file -> NO [Potential write overlap], DOES emit [Same-file parallel (disjoint symbols)]!
			const res2 = await createTool.execute(
				"c2",
				{
					target: "w2",
					goal: "Add profile reset",
					isolate: true,
					writeScope: [{ path: "runtime-tasks.ts", symbols: ["resetMemberProfiles"] }],
				},
				undefined,
				undefined,
				ctx,
			);
			expect(res2.isError).toBeFalsy();
			const text2 = (res2.content[0] as { text: string }).text;
			expect(text2).not.toContain("[Potential write overlap]");
			expect(text2).toContain("[Same-file parallel (disjoint symbols)]");
			expect(text2).toContain("TaskController.reworkTask");
			expect(text2).toContain("resetMemberProfiles");

			// w3 edits a colliding suffix symbol ("reworkTask" matches "TaskController.reworkTask") -> emits [Potential write overlap] naming symbol!
			const res3 = await createTool.execute(
				"c3",
				{
					target: "w3",
					goal: "Fix rework edge case",
					isolate: true,
					writeScope: [{ path: "runtime-tasks.ts", symbols: ["reworkTask"] }],
				},
				undefined,
				undefined,
				ctx,
			);
			expect(res3.isError).toBeFalsy();
			const text3 = (res3.content[0] as { text: string }).text;
			expect(text3).toContain("[Potential write overlap]");
			expect(text3).toContain("[symbol: reworkTask]");
			expect(text3).toContain("[Same-file parallel (disjoint symbols)]");

			// update_task on w2 moving to a colliding symbol triggers [Potential write overlap].
			const task2Id = (res2.details as { taskId: string }).taskId;
			const upd = await updateTool.execute(
				"u1",
				{
					taskId: task2Id,
					writeScope: [{ path: "runtime-tasks.ts", symbols: ["reworkTask"] }],
				},
				undefined,
				undefined,
				ctx,
			);
			expect(upd.isError).toBeFalsy();
			const updText = (upd.content[0] as { text: string }).text;
			expect(updText).toContain("[Potential write overlap]");
			expect(updText).toContain("[symbol: reworkTask]");

			// readOnly: true with structured writeScope is rejected.
			const roErr = await createTool.execute(
				"c-ro",
				{
					target: "w1",
					goal: "Analyze",
					readOnly: true,
					writeScope: [{ file: ".gitignore" }],
				},
				undefined,
				undefined,
				ctx,
			);
			expect(roErr.isError).toBe(true);
			expect((roErr.content[0] as { text: string }).text).toMatch(/readOnly.*writeScope/i);
		} finally {
			release();
			await rt.settlePending(5_000);
		}
	});

	it("formats structured file/dir entries cleanly on deliver out-of-scope refusal", async () => {
		const { dir, rt } = setupRuntime("ws-struct-deliver");
		hireMembers(rt.team, rt.paths, [{ name: "w1", codename: "Ada", role: "worker", department: "" }]);
		saveTeam(rt.paths, rt.team);

		const boundDirs = new Map<string, string>();
		rt.pool.setMemberDir = async (member, cwd) => {
			if (cwd) boundDirs.set(member, cwd);
		};
		let release!: () => void;
		const hold = new Promise<void>((resolve) => {
			release = resolve;
		});
		let wtReadyResolve!: () => void;
		const wtReady = new Promise<void>((resolve) => {
			wtReadyResolve = resolve;
		});
		rt.pool.runTask = async (member) => {
			const wtDir = boundDirs.get(member) ?? dir;
			writeFileSync(join(wtDir, ".github", "workflows", "ci.yml"), "name: CI v2\n", "utf8");
			writeFileSync(join(wtDir, "other.ts"), "export const other = 2;\n", "utf8");
			wtReadyResolve();
			await hold;
			return { status: "done", text: "done" };
		};

		try {
			const created = await rt.createTask("w1", "Update CI workflow", "boss", undefined, {
				isolate: true,
				writeScope: [{ dir: ".github" }, { file: ".gitignore" }],
			});
			await wtReady;

			const refused = await rt.handleMemberRpc("w1", {
				kind: "deliver",
				requestId: "req-struct-refuse",
				generation: 1,
				taskId: created.taskId,
				fields: { summary: "Updated CI and other", changes: ".github/workflows/ci.yml, other.ts" },
				body: "Updated CI and other",
			});
			expect(refused.ok).toBe(false);
			expect(refused.text).toContain("dir:.github, file:.gitignore");
			expect(refused.text).toContain("other.ts");
			expect(refused.text).not.toContain("[object Object]");
		} finally {
			release();
			await rt.settlePending(5_000);
		}
	});
});
