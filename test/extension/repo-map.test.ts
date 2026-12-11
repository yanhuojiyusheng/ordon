import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { expect, it } from "vitest";
import * as __load0 from "../../src/workflow/repo-map.ts";
import * as __load1 from "../../src/workflow/worktree.ts";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { stewardPaths } from "../../src/project/paths.ts";
import { loadTeam, saveTeam } from "../../src/team/team.ts";
import { hireStaff } from "./_receipt-fixture.ts";


it("repo map: buildRepoSkeleton extracts symbols and ignores .git / node_modules", async () => {
	const { buildRepoSkeleton, writeRepoSkeleton } = __load0;
	const dir = mkdtempSync(join(tmpdir(), "steward-map-"));
	try {
		mkdirSync(join(dir, "src"), { recursive: true });
		mkdirSync(join(dir, ".git"), { recursive: true });
		mkdirSync(join(dir, "node_modules/pkg"), { recursive: true });
		writeFileSync(join(dir, "src/auth.ts"), "export interface Token {\n  id: string;\n}\nexport function verifyToken(t: string) {\n  return Boolean(t);\n}\n", "utf8");
		writeFileSync(join(dir, ".git/HEAD"), "ref: refs/heads/main\n", "utf8");
		writeFileSync(join(dir, "node_modules/pkg/index.js"), "export function ignored() {}\n", "utf8");

		const skeleton = buildRepoSkeleton(dir);
		expect(skeleton.includes("src/: auth.ts (Token, verifyToken)"), `the skeleton must extract exported symbols: ${skeleton}`).toBeTruthy();
		expect(!skeleton.includes(".git") && !skeleton.includes("node_modules"), "the skeleton must ignore .git and node_modules").toBeTruthy();
		expect(buildRepoSkeleton(dir, { maxChars: 5 }).length, "the truncation hint also counts toward the map length cap").toBeLessThanOrEqual(5);
		expect(buildRepoSkeleton(dir, { maxChars: 0 }), "a zero-length cap must produce no map").toBe("");

		const mapFile = writeRepoSkeleton(stewardPaths(dir));
		expect(mapFile && readFileSync(mapFile, "utf8").includes("verifyToken"), "writeRepoSkeleton must write .pi/steward/map.md").toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("repo map: non-git directories still read POSIX filenames containing backslashes (win32 cannot create them)", async (ctx) => {
	if (process.platform === "win32") ctx.skip("backslash is a directory separator on win32, so this filename cannot be created");
	const { buildRepoSkeleton } = __load0;
	const dir = mkdtempSync(join(tmpdir(), "steward-map-posix-"));
	try {
		mkdirSync(join(dir, "src"), { recursive: true });
		writeFileSync(join(dir, "src/反\\斜杠.ts"), "export const posixFile = 1;\n", "utf8");
		const withPosixPath = buildRepoSkeleton(dir);
		expect(withPosixPath.includes("反\\斜杠.ts (posixFile)"), `a non-git directory must still read the raw POSIX filename: ${withPosixPath}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("repo map: -z output is not trimmed and backslashes are not rewritten, so CJK and leading-space filenames are still read", async () => {
	const { buildRepoSkeleton } = __load0;
	const { execFileSync } = await import("node:child_process");
	const dir = mkdtempSync(join(tmpdir(), "steward-map-unicode-"));
	try {
		execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
		execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
		execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
		// A leading space and `\` are both legal POSIX filename characters; the old implementation trimmed and rewrote `\` to `/`.
		// Exported names are ASCII: the symbol extractor only recognises ASCII identifiers, so a symbol
		// appearing proves the file was really read (rather than only its path being spliced into the list).
		writeFileSync(join(dir, "中文模块.ts"), "export function totalSum() {}\n", "utf8");
		writeFileSync(join(dir, " 前导空格.ts"), "export function leadingSpace() {}\n", "utf8");
		const expected: Array<[string, string]> = [
			["中文模块.ts", "totalSum"],
			[" 前导空格.ts", "leadingSpace"],
		];
		execFileSync("git", ["add", "-A"], { cwd: dir });
		execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });

		const skeleton = buildRepoSkeleton(dir);
		// An exported symbol showing up proves the corresponding file was really read, rather than its path being broken and reported as missing.
		for (const [file, symbol] of expected) {
			expect(skeleton.includes(file), `the skeleton must keep the raw filename ${file}: ${JSON.stringify(skeleton)}`).toBeTruthy();
			expect(skeleton.includes(symbol), `the export ${symbol} of ${file} must be read: ${JSON.stringify(skeleton)}`).toBeTruthy();
		}
		expect(!skeleton.includes("\\344"), `no C-escaped path may remain: ${skeleton}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("repo map: -z output keeps backslashes inside filenames (win32 cannot create them)", async (ctx) => {
	if (process.platform === "win32") ctx.skip("backslash is a directory separator on win32, so this filename cannot be created");
	const { buildRepoSkeleton } = __load0;
	const { execFileSync } = await import("node:child_process");
	const dir = mkdtempSync(join(tmpdir(), "steward-map-backslash-"));
	try {
		execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
		execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
		execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
		writeFileSync(join(dir, "反\\斜杠.ts"), "export function backslashName() {}\n", "utf8");
		execFileSync("git", ["add", "-A"], { cwd: dir });
		execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
		const skeleton = buildRepoSkeleton(dir);
		expect(skeleton.includes("反\\斜杠.ts"), `the skeleton must keep the raw filename: ${JSON.stringify(skeleton)}`).toBeTruthy();
		expect(skeleton.includes("backslashName"), `the export of that file must be read: ${JSON.stringify(skeleton)}`).toBeTruthy();
		expect(!skeleton.includes("\\344"), `no C-escaped path may remain: ${skeleton}`).toBeTruthy();
		expect(!skeleton.includes("反/斜杠"), `the backslash in the filename must not be rewritten to a slash: ${skeleton}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("repo map: extracts TS/Python/Rust classes and impl methods, prefers BFS in git so deep docs cannot starve sources, and refreshes map.md after a merge", async () => {
	const { buildRepoSkeleton, extractSymbols } = __load0;
	const { execFileSync } = await import("node:child_process");
	const dir = mkdtempSync(join(tmpdir(), "steward-map-v2-"));
	try {
		// 1. Verify extraction of TS class methods, Python class methods and Rust impl methods (and that if/for control flow is filtered out).
		const tsSymbols = extractSymbols("src/svc.ts", [
			"export class AuthService {",
			"  constructor() {}",
			"  async verifyToken(raw: string): Promise<boolean> {",
			"    if (raw) { return true; }",
			"    for (const c of raw) {}",
			"    return false;",
			"  }",
			"  private revokeAll() {}",
			"}",
		].join("\n"));
		const tsLabels = tsSymbols.map((s) => `${s.line}:${s.label}`);
		expect(tsLabels.includes("1:export class AuthService"), `class definitions must be extracted: ${tsLabels}`).toBeTruthy();
		expect(tsLabels.includes("3:AuthService.verifyToken") && tsLabels.includes("8:AuthService.revokeAll"), `class methods must be extracted: ${tsLabels}`).toBeTruthy();
		expect(!tsLabels.some((l) => l.includes(".if") || l.includes(".for") || l.includes(".constructor")), `control flow and constructors must not be captured: ${tsLabels}`).toBeTruthy();

		const pySymbols = extractSymbols("app.py", "class Worker:\n    def __init__(self):\n        pass\n    async def run_job(self):\n        return 1\n");
		expect(pySymbols.some((s) => s.label === "def Worker.run_job"), `Python class methods must be extracted: ${JSON.stringify(pySymbols)}`).toBeTruthy();

		const rsSymbols = extractSymbols("lib.rs", "pub struct Pool;\nimpl Pool {\n    pub async fn spawn(&self) {}\n}\n");
		expect(rsSymbols.some((s) => s.label === "fn Pool::spawn"), `Rust impl methods must be extracted: ${JSON.stringify(rsSymbols)}`).toBeTruthy();

		// 2. Inside a git repo it honours .gitignore and prefers shallow sources via BFS, so deep piles of docs cannot starve src/.
		execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
		execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
		execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
		writeFileSync(join(dir, ".gitignore"), "ignored_gen/\n", "utf8");
		mkdirSync(join(dir, "ignored_gen"), { recursive: true });
		writeFileSync(join(dir, "ignored_gen/dump.ts"), "export function shouldIgnore() {}\n", "utf8");
		mkdirSync(join(dir, "docs/a/b/c"), { recursive: true });
		for (let i = 0; i < 20; i++) {
			writeFileSync(join(dir, `docs/a/b/c/note-${String(i).padStart(2, "0")}.md`), `# Note ${i}\n`, "utf8");
		}
		mkdirSync(join(dir, "src"), { recursive: true });
		writeFileSync(join(dir, "src/core.ts"), "export function entryCore() {}\n", "utf8");
		execFileSync("git", ["add", "-A"], { cwd: dir });
		execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });

		const skeleton = buildRepoSkeleton(dir, { maxFiles: 5 });
		expect(skeleton.includes("src/: core.ts (entryCore)"), `BFS must include the shallow source src/core.ts first: ${skeleton}`).toBeTruthy();
		expect(!skeleton.includes("shouldIgnore"), `.gitignore must be honoured to exclude ignored directories: ${skeleton}`).toBeTruthy();

		// 3. A successful mergeWorktree refreshes .pi/steward/map.md automatically.
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireStaff(team, paths, [{ name: "w1", codename: "Alex", role: "worker" }]);
		saveTeam(paths, team);
		const wt = __load1;
		const record = wt.createWorktree({ root: dir, taskId: "t-map-refresh", allowDirty: true });
		writeFileSync(join(record.path, "src/added.ts"), "export function newlyMerged() {}\n", "utf8");
		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		const merged = runtime.mergeWorktree("t-map-refresh");
		expect(merged.ok, `the merge must succeed: ${merged.ok ? "" : merged.message}`).toBeTruthy();
		const mapContent = readFileSync(join(paths.root, "map.md"), "utf8");
		expect(mapContent.includes("added.ts") && mapContent.includes("newlyMerged"), `map.md must be refreshed after the merge: ${mapContent}`).toBeTruthy();

		// 4. The map must also be refreshed after a direct boss edit (no merge, no contract change); the old implementation only refreshed on setTask/root merge.
		writeFileSync(join(dir, "src/boss-direct.ts"), "export function bossDirect() {}\n", "utf8");
		runtime.noteSelfEdit("write", join(dir, "src/boss-direct.ts"));
		const directMap = readFileSync(join(paths.root, "map.md"), "utf8");
		expect(directMap.includes("bossDirect"), `map.md must be refreshed after a direct boss edit: ${directMap}`).toBeTruthy();
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("repo map: a write/edit hint refreshes only on structural or symbol changes, and throttles pure content edits", async () => {
	const { writeRepoSkeleton, refreshRepoSkeleton, DEFAULT_REPO_MAP_THROTTLE_MS } = __load0;
	const dir = mkdtempSync(join(tmpdir(), "steward-map-dirty-"));
	try {
		mkdirSync(join(dir, "src"), { recursive: true });
		const core = join(dir, "src", "core.ts");
		writeFileSync(core, "export function coreEntry() {}\n", "utf8");
		const paths = stewardPaths(dir);
		const target = writeRepoSkeleton(paths);
		expect(target && existsSync(target), `the first build must write map.md: ${target}`).toBeTruthy();
		const builtAt = Date.now();
		const inode = () => statSync(target as string).ino;
		let lastInode = inode();

		// 1. A pure content edit inside the throttle window is a cache hit: the map file is not rewritten at all.
		writeFileSync(core, "export function coreEntry() {}\n// a comment keeps the symbol skeleton unchanged\n", "utf8");
		expect(refreshRepoSkeleton(paths, dir, { hintPath: core, now: builtAt + 10 }), "a content-only edit inside the window must skip the rebuild").toBeUndefined();
		expect(inode(), "a cache hit must leave map.md untouched").toBe(lastInode);

		// 2. A newly created file is structural and refreshes immediately, even inside the throttle window.
		const added = join(dir, "src", "added.ts");
		writeFileSync(added, "export function addedEntry() {}\n", "utf8");
		const written = refreshRepoSkeleton(paths, dir, { hintPath: added, now: builtAt + 20 });
		expect(written === target, "a structural change must rewrite the same map.md target").toBeTruthy();
		expect(readFileSync(target as string, "utf8").includes("addedEntry"), "a new file must appear without waiting for the throttle").toBeTruthy();
		expect(inode(), "a structural change must atomically rewrite map.md").not.toBe(lastInode);
		lastInode = inode();

		// 3. A changed symbol skeleton also refreshes immediately (one file is re-read, the repo is not re-listed).
		writeFileSync(core, "export function coreEntry() {}\nexport function coreExtra() {}\n", "utf8");
		expect(refreshRepoSkeleton(paths, dir, { hintPath: core, now: builtAt + 30 }), "a symbol-skeleton change must rebuild immediately").toBe(target);
		expect(readFileSync(target as string, "utf8").includes("coreExtra"), "the changed symbol must land in the map").toBeTruthy();
		expect(inode()).not.toBe(lastInode);
		lastInode = inode();

		// 4. After the throttle window even a content-only edit rebuilds, which also picks up deletions.
		writeFileSync(core, "export function coreEntry() {}\nexport function coreExtra() {}\n// another comment\n", "utf8");
		const expired = refreshRepoSkeleton(paths, dir, { hintPath: core, now: Date.now() + DEFAULT_REPO_MAP_THROTTLE_MS + 1 });
		expect(expired === target, `a content edit past the throttle window must rebuild: ${String(expired)}`).toBeTruthy();
		expect(inode()).not.toBe(lastInode);
		lastInode = inode();

		// 5. Writes outside the repo or into ignored directories cannot change the skeleton and must not rebuild.
		expect(refreshRepoSkeleton(paths, dir, { hintPath: join(dir, ".pi", "steward", "note.ts"), now: Date.now() + 10 }), "an ignored path must not rebuild").toBeUndefined();
		expect(refreshRepoSkeleton(paths, dir, { hintPath: join(tmpdir(), "outside-repo.ts"), now: Date.now() + 10 }), "a path outside the root must not rebuild").toBeUndefined();
		expect(inode()).toBe(lastInode);

		// 6. A deleted cached file is detected from the hint (its content is gone) and disappears from the map.
		unlinkSync(added);
		expect(refreshRepoSkeleton(paths, dir, { hintPath: added, now: Date.now() + 10 }), "a deleted file must rebuild immediately").toBe(target);
		expect(!readFileSync(target as string, "utf8").includes("addedEntry"), "a deleted file must disappear from the map").toBeTruthy();
		lastInode = inode();

		// 7. The pre-write self-edit hook defers a not-yet-created file, and the post-write hook then refreshes it once.
		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		const pending = join(dir, "src", "later.ts");
		runtime.noteSelfEdit("write", pending);
		expect(inode(), "the pre-write hook must not rebuild for a file that does not exist yet").toBe(lastInode);
		writeFileSync(pending, "export function laterEntry() {}\n", "utf8");
		runtime.refreshRepoMap(pending);
		expect(readFileSync(target as string, "utf8").includes("laterEntry"), "the post-write hook must pick up the new file").toBeTruthy();
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
