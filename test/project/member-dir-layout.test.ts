import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
	departmentWorktreePath,
	memberDeliverableFile,
	memberDir,
	memberDirName,
	memberDirOf,
	memberWorktreePath,
	notesFile,
	reportFile,
	sessionFile,
	statusFile,
	stewardPaths,
	wipeStewardState,
	worktreeArtifacts,
} from "../../src/project/paths.ts";
import {
	inferWorktreeProjectRoot,
	stabilizeMemberSystemPromptOptions,
} from "../../src/rack/member-cwd.ts";
import { ensureDirs, fireMembers, getStatus, hireMembers, loadTeam, saveTeam, setStatus } from "../../src/team/team.ts";
import { DEFAULT_CONFIG } from "../../src/team/types.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { StatusTracker } from "../../src/workflow/status.ts";
import {
	createWorktree,
	departmentWorktreeId,
	removeWorktree,
	loadWorktrees,
	pruneStaleWorktreeArtifactsDetailed,
	worktreePath,
} from "../../src/workflow/worktree.ts";

const tmpDirs: string[] = [];
afterEach(() => {
	for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function freshGitDir(tag: string): string {
	const dir = mkdtempSync(join(tmpdir(), `steward-layout-${tag}-`));
	tmpDirs.push(dir);
	execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["config", "user.name", "Test"], { cwd: dir, stdio: "ignore" });
	writeFileSync(join(dir, "README.md"), "hello\n", "utf8");
	execFileSync("git", ["add", "README.md"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
	return dir;
}

it("member-dir layout: uses <codename>-<name> (deduplicated when matching name) and appends -g<N> for generation 2+", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-layout-paths-"));
	tmpDirs.push(dir);
	const paths = stewardPaths(dir);
	const cjkCodename = "\u5c0f\u9ea6";

	expect(memberDirName("lin", 1)).toBe("lin");
	expect(memberDirName("lin", 1, "Lin")).toBe("lin");
	expect(memberDirName("lin", 2)).toBe("lin-g2");
	expect(memberDirName("lin", 3)).toBe("lin-g3");
	expect(memberDirName("fresh-review", 1, cjkCodename)).toBe(`${cjkCodename}-fresh-review`);
	expect(memberDirName("fresh-review", 2, cjkCodename)).toBe(`${cjkCodename}-fresh-review-g2`);
	expect(memberDirName("w1", 1, "A/B:C *?")).toBe("A-B-C-w1");

	expect(memberDir(paths, "lin", 1)).toBe(join(paths.members, "lin"));
	expect(memberDir(paths, "lin", 2)).toBe(join(paths.members, "lin-g2"));
	expect(sessionFile(paths, "lin", 1)).toBe(join(paths.members, "lin", "session.jsonl"));
	expect(sessionFile(paths, "lin", 2)).toBe(join(paths.members, "lin-g2", "session.jsonl"));
	expect(statusFile(paths, "lin", 1)).toBe(join(paths.members, "lin", "status.json"));
	expect(statusFile(paths, "lin", 2)).toBe(join(paths.members, "lin-g2", "status.json"));
	expect(notesFile(paths, "lin", 1)).toBe(join(paths.members, "lin", "notes.md"));
	expect(notesFile(paths, "lin", 2)).toBe(join(paths.members, "lin-g2", "notes.md"));
	expect(memberWorktreePath(paths, "lin", "t-1", 1)).toBe(join(paths.members, "lin", "worktrees", "t-1"));
	expect(memberWorktreePath(paths, "lin", "t-2", 2)).toBe(join(paths.members, "lin-g2", "worktrees", "t-2"));
	expect(memberDeliverableFile(paths, "lin", "t-1", 1, 1)).toBe(join(paths.members, "lin", "deliverables", "t-1.v1.md"));
	expect(memberDeliverableFile(paths, "lin", "t-1", 2, 2)).toBe(join(paths.members, "lin-g2", "deliverables", "t-1.v2.md"));
	expect(reportFile(paths, "t-1", "lin", 2)).toBe(join(paths.members, "lin-g2", "deliverables", "t-1.md"));
	expect(reportFile(paths, "t-root", "boss")).toBe(join(paths.root, "deliverables", "t-root.md"));
	expect(departmentWorktreePath(paths, "dept-eng")).toBe(join(paths.departments, "dept-eng", "worktree"));
});

it("member-dir layout: fire keeps historical session/deliverables untouched, and rehire isolates generation 2 into members/<codename>-<name>-g2/", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-layout-rehire-"));
	tmpDirs.push(dir);
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	const gen1 = hireMembers(team, paths, [{ name: "lin", codename: "Lin", role: "worker", department: "" }])[0]!;
	expect(gen1.sessionFile).toBe(join(paths.members, "lin", "session.jsonl"));

	const gen1Deliverable = memberDeliverableFile(paths, "lin", "t-old", 1, 1);
	mkdirSync(join(paths.members, "lin", "deliverables"), { recursive: true });
	writeFileSync(gen1.sessionFile, '{"type":"session","gen":1}\n', "utf8");
	writeFileSync(gen1Deliverable, "# Deliverable v1\n", "utf8");
	writeFileSync(statusFile(paths, "lin", 1), '{"name":"lin","state":"idle"}\n', "utf8");

	fireMembers(team, paths, ["lin"]);
	expect(readFileSync(gen1.sessionFile, "utf8")).toContain('"gen":1');
	expect(readFileSync(gen1Deliverable, "utf8")).toContain("# Deliverable v1");
	expect(readFileSync(statusFile(paths, "lin", 1), "utf8")).toBe("");

	const gen2 = hireMembers(team, paths, [{ name: "lin", codename: "Lin2", role: "worker", department: "" }])[0]!;
	saveTeam(paths, team);
	expect(gen2.generation).toBe(2);
	expect(gen2.sessionFile).toBe(join(paths.members, "Lin2-lin-g2", "session.jsonl"));
	expect(memberDirOf(paths, gen2)).toBe(join(paths.members, "Lin2-lin-g2"));
	expect(statusFile(paths, "lin", 2)).toBe(join(paths.members, "Lin2-lin-g2", "status.json"));
});

it("member-dir layout: CJK codename-id folder works end-to-end across session, notes, deliverable, and git worktree", () => {
	const dir = freshGitDir("cjk-dir");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	const cjkCodename = "\u5c0f\u9ea6";
	const expectedFolder = `${cjkCodename}-fresh-review`;
	const hired = hireMembers(team, paths, [
		{ name: "fresh-review", codename: cjkCodename, role: "explorer", department: "" },
	])[0]!;
	saveTeam(paths, team);

	expect(hired.sessionFile).toBe(join(paths.members, expectedFolder, "session.jsonl"));
	expect(memberDirOf(paths, hired)).toBe(join(paths.members, expectedFolder));
	expect(notesFile(paths, "fresh-review", 1)).toBe(join(paths.members, expectedFolder, "notes.md"));
	expect(memberDeliverableFile(paths, "fresh-review", "t-cjk", 1, 1)).toBe(
		join(paths.members, expectedFolder, "deliverables", "t-cjk.v1.md"),
	);

	const wt = createWorktree({
		root: dir,
		taskId: "t-cjk-wt",
		owner: "fresh-review",
		ownerGeneration: 1,
		ownerSessionFile: hired.sessionFile,
	});
	expect(wt.path).toBe(join(paths.members, expectedFolder, "worktrees", "t-cjk-wt"));
	expect(existsSync(wt.path)).toBe(true);
	expect(inferWorktreeProjectRoot(wt.path)).toBe(dir);
	expect(removeWorktree(wt).ok).toBe(true);
});

it("worktree layout: task worktrees land under members/<dir>/worktrees/<taskId>, department worktrees land under departments/<deptId>/worktree, and artifacts/drop/wipe track both", () => {
	const dir = freshGitDir("wt");
	const paths = stewardPaths(dir);
	ensureDirs(paths);

	const deptId = departmentWorktreeId("eng");
	const deptWt = createWorktree({
		root: dir,
		taskId: deptId,
		kind: "department",
		department: "eng",
	});
	expect(deptWt.path).toBe(join(paths.departments, deptId, "worktree"));
	expect(existsSync(deptWt.path)).toBe(true);

	const taskWt = createWorktree({
		root: dir,
		taskId: "t-member-wt",
		owner: "lin",
		ownerGeneration: 2,
		department: "eng",
		baseDir: deptWt.path,
		parentTaskId: deptWt.taskId,
	});
	expect(taskWt.path).toBe(join(paths.members, "lin-g2", "worktrees", "t-member-wt"));
	expect(existsSync(taskWt.path)).toBe(true);

	const loaded = loadWorktrees(dir);
	expect(loaded.map((r) => r.taskId).sort()).toEqual([deptId, "t-member-wt"].sort());
	expect(loaded.find((r) => r.taskId === deptId)?.path).toBe(deptWt.path);
	expect(loaded.find((r) => r.taskId === "t-member-wt")?.path).toBe(taskWt.path);

	const artifacts = worktreeArtifacts(dir);
	expect(artifacts.some((p) => p.includes(join("members", "lin-g2", "worktrees", "t-member-wt")))).toBe(true);
	expect(artifacts.some((p) => p.includes(join("departments", deptId, "worktree")))).toBe(true);
	expect(() => wipeStewardState(dir)).toThrow(/Accept or drop the pending worktrees first/);

	expect(removeWorktree(taskWt).ok).toBe(true);
	expect(removeWorktree(deptWt).ok).toBe(true);
	expect(pruneStaleWorktreeArtifactsDetailed(dir).probeFailures).toEqual([]);
	expect(worktreeArtifacts(dir)).toEqual([]);
	expect(() => wipeStewardState(dir)).not.toThrow();
});

it("member-cwd & collision disambiguation: inferWorktreeProjectRoot handles per-member/department worktrees, and disambiguated members--gN isolates all assets + analyze-tokens", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-layout-collision-"));
	tmpDirs.push(dir);
	const paths = stewardPaths(dir);
	ensureDirs(paths);

	// 1) inferWorktreeProjectRoot + stabilizeMemberSystemPromptOptions across all worktree shapes
	const memberWt = join(paths.members, "w1-g2", "worktrees", "t-1");
	const deptWt = join(paths.departments, "dept-eng", "worktree");
	expect(inferWorktreeProjectRoot(memberWt)).toBe(dir);
	expect(inferWorktreeProjectRoot(deptWt)).toBe(dir);

	for (const wtDir of [memberWt, deptWt]) {
		const opts = {
			cwd: wtDir,
			contextFiles: [{ path: join(dir, "AGENTS.md"), content: "# rules" }],
		};
		stabilizeMemberSystemPromptOptions(opts, wtDir, dir);
		expect(opts.cwd).toBe("");
		expect(opts.contextFiles[0]?.path).toBe("AGENTS.md");
	}

	// 2) Collision disambiguation: `w1-g2` (gen 1, matching codename) occupies `members/w1-g2/`, then `w1` rehired at gen 2 (matching codename) gets `members/w1--g2/`
	const team = loadTeam(paths);
	const first = hireMembers(team, paths, [
		{ name: "w1-g2", codename: "w1-g2", role: "worker", department: "" },
		{ name: "w1", codename: "w1", role: "worker", department: "" },
	]);
	expect(first[0]?.sessionFile).toBe(join(paths.members, "w1-g2", "session.jsonl"));
	fireMembers(team, paths, ["w1"]);
	const rehired = hireMembers(team, paths, [{ name: "w1", codename: "w1", role: "worker", department: "" }])[0]!;
	saveTeam(paths, team);

	expect(rehired.generation).toBe(2);
	expect(rehired.sessionFile).toBe(join(paths.members, "w1--g2", "session.jsonl"));
	expect(memberDirOf(paths, rehired)).toBe(join(paths.members, "w1--g2"));
	expect(statusFile(paths, "w1", 2, rehired.sessionFile)).toBe(join(paths.members, "w1--g2", "status.json"));
	expect(notesFile(paths, "w1", 2, rehired.sessionFile)).toBe(join(paths.members, "w1--g2", "notes.md"));
	expect(memberDeliverableFile(paths, "w1", "t-9", 1, 2, rehired.sessionFile)).toBe(
		join(paths.members, "w1--g2", "deliverables", "t-9.v1.md"),
	);
	expect(reportFile(paths, "t-9", "w1", 2, rehired.sessionFile)).toBe(
		join(paths.members, "w1--g2", "deliverables", "t-9.md"),
	);
	expect(
		worktreePath(dir, "t-9", "default", {
			owner: "w1",
			ownerGeneration: 2,
			ownerSessionFile: rehired.sessionFile,
		}),
	).toBe(join(paths.members, "w1--g2", "worktrees", "t-9"));

	// StatusTracker & StewardRuntime notes do not clobber `w1-g2`'s files
	setStatus(paths, { name: "w1-g2", state: "idle", lastEventAt: 100 }, 1, first[0]!.sessionFile);
	const tracker = new StatusTracker(paths, DEFAULT_CONFIG, () => {}, () => {});
	tracker.hydrate();
	tracker.setPlan("w1", { done: 1, total: 2 });
	expect(getStatus(paths, "w1", 2, rehired.sessionFile)?.planTotal).toBe(2);
	expect(getStatus(paths, "w1-g2", 1, first[0]!.sessionFile)?.planTotal).toBeUndefined();

	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "sess-collision",
		idleCoalesceMs: 0,
		deliverToBoss: () => {},
	});
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.runTask = async () => ({ status: "done", text: "disambiguated task output" });
	try {
		rt.start();
		rt.prependNotes("w1", "only for disambiguated w1");
		expect(rt.readNotes("w1")).toContain("only for disambiguated w1");
		expect(rt.readNotes("w1-g2")).toBeUndefined();

		// createTask + finishTask for disambiguated `w1` (gen 2) must land in `members/w1--g2/deliverables/`, never `members/w1-g2/deliverables/`
		const created = await rt.createTask("w1", "Run task in disambiguated directory");
		expect(created.reportPath).toBe(join(paths.members, "w1--g2", "deliverables", `${created.taskId}.md`));
		await rt.settlePending(3000);
		const fin = await rt.finishTask("boss", created.taskId, { outcome: "done" });
		expect(fin.ok).toBe(true);
		expect(existsSync(created.reportPath)).toBe(true);
		expect(readFileSync(created.reportPath, "utf8")).toContain(join("members", "w1--g2", "session.jsonl"));
		expect(existsSync(join(paths.members, "w1-g2", "deliverables"))).toBe(false);
	} finally {
		await rt.stopAndWait();
	}

	// 3) Offline token analyzer resolves `members/<dir>/session.jsonl` to the real member (never misattributing `session.jsonl` to `boss`), skips `worktrees/`, and keeps `w1-g2` vs `w1--g2` distinct even when copied elsewhere (`byDirName` fallback)
	mkdirSync(join(paths.members, "w1-g2"), { recursive: true });
	writeFileSync(
		first[0]!.sessionFile,
		[
			JSON.stringify({ type: "session", id: "s-w1-g2", cwd: dir }),
			JSON.stringify({ type: "message", timestamp: 1000, message: { role: "user", content: "[from boss]\nTask for Alpha" } }),
			JSON.stringify({
				type: "message",
				timestamp: 1500,
				message: {
					role: "assistant",
					model: "gpt-test",
					provider: "openai",
					content: [{ type: "text", text: "alpha ok" }],
					usage: { input: 160, output: 40, cacheRead: 0, cacheWrite: 0, totalTokens: 200, cost: { total: 0.02 } },
				},
			}),
		].join("\n") + "\n",
		"utf8",
	);
	mkdirSync(join(paths.members, "w1--g2", "worktrees", "t-noise"), { recursive: true });
	writeFileSync(
		rehired.sessionFile,
		[
			JSON.stringify({ type: "session", id: "s-w1", cwd: dir }),
			JSON.stringify({ type: "message", timestamp: 1000, message: { role: "user", content: "[from boss]\nNew task t-1" } }),
			JSON.stringify({
				type: "message",
				timestamp: 2000,
				message: {
					role: "assistant",
					model: "gpt-test",
					provider: "openai",
					content: [{ type: "text", text: "ok" }],
					usage: { input: 120, output: 30, cacheRead: 0, cacheWrite: 0, totalTokens: 150, cost: { total: 0.01 } },
				},
			}),
		].join("\n") + "\n",
		"utf8",
	);
	// Noise jsonl inside a member worktree must be ignored
	writeFileSync(
		join(paths.members, "w1--g2", "worktrees", "t-noise", "fixture.jsonl"),
		`${JSON.stringify({
			type: "message",
			timestamp: 3000,
			message: {
				role: "assistant",
				content: [{ type: "text", text: "noise" }],
				usage: { input: 9999, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 10000, cost: { total: 9.99 } },
			},
		})}\n`,
		"utf8",
	);
	const copiedSessionsDir = mkdtempSync(join(tmpdir(), "steward-copied-members-"));
	tmpDirs.push(copiedSessionsDir);
	cpSync(paths.members, copiedSessionsDir, { recursive: true });
	const analyzedRaw = execFileSync(
		process.execPath,
		[join(process.cwd(), "scripts", "analyze-tokens.mjs"), "--cwd", dir, "--sessions", copiedSessionsDir, "--json"],
		{ encoding: "utf8" },
	);
	const analyzed = JSON.parse(analyzedRaw) as {
		source: string;
		summary: {
			byAgent: Array<{ name: string; codename: string; turns: number; usage: { total: number } }>;
		};
	};
	expect(analyzed.source).toContain("2 files");
	expect(analyzed.summary.byAgent).toHaveLength(2);
	expect(analyzed.summary.byAgent.find((a) => a.name === "w1-g2")).toMatchObject({
		name: "w1-g2",
		codename: "w1-g2",
		turns: 1,
		usage: { total: 200 },
	});
	expect(analyzed.summary.byAgent.find((a) => a.name === "w1")).toMatchObject({
		name: "w1",
		codename: "w1",
		turns: 1,
		usage: { total: 150 },
	});
});
