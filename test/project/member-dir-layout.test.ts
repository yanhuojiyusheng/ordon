import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
import { ensureDirs, fireMembers, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import {
	createWorktree,
	departmentWorktreeId,
	removeWorktree,
	loadWorktrees,
	pruneStaleWorktreeArtifactsDetailed,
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

it("member-dir layout: generation 1 uses members/<name>/ and generation 2+ uses members/<name>-g<N>/ for all per-member assets", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-layout-paths-"));
	tmpDirs.push(dir);
	const paths = stewardPaths(dir);

	expect(memberDirName("lin", 1)).toBe("lin");
	expect(memberDirName("lin", 2)).toBe("lin-g2");
	expect(memberDirName("lin", 3)).toBe("lin-g3");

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

it("member-dir layout: fire keeps historical session/deliverables untouched, and rehire isolates generation 2 into members/<name>-g2/", () => {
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
	expect(gen2.sessionFile).toBe(join(paths.members, "lin-g2", "session.jsonl"));
	expect(memberDirOf(paths, gen2)).toBe(join(paths.members, "lin-g2"));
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
