import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { expect, it } from "vitest";
import * as __load0 from "../../src/workflow/repo-map.ts";
import * as __load1 from "../../src/workflow/worktree.ts";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { stewardPaths } from "../../src/project/paths.ts";
import { loadTeam, saveTeam } from "../../src/team/team.ts";
import { hireStaff } from "./_receipt-fixture.ts";


it("代码地图：buildRepoSkeleton 提取符号并忽略 .git / node_modules", async () => {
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
		expect(skeleton.includes("src/: auth.ts (Token, verifyToken)"), `骨架应提取导出符号：${skeleton}`).toBeTruthy();
		expect(!skeleton.includes(".git") && !skeleton.includes("node_modules"), "骨架应忽略 .git 与 node_modules").toBeTruthy();
		expect(buildRepoSkeleton(dir, { maxChars: 5 }).length, "截断提示也要计入代码地图长度上限").toBeLessThanOrEqual(5);
		expect(buildRepoSkeleton(dir, { maxChars: 0 }), "零长度上限不应输出地图").toBe("");

		const mapFile = writeRepoSkeleton(stewardPaths(dir));
		expect(mapFile && readFileSync(mapFile, "utf8").includes("verifyToken"), "writeRepoSkeleton 应写出 .pi/steward/map.md").toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("代码地图：非 Git 目录也读取含反斜杠的 POSIX 文件名（win32 无此文件名）", async (ctx) => {
	if (process.platform === "win32") ctx.skip("win32 上反斜杠是目录分隔符，建不出该文件名");
	const { buildRepoSkeleton } = __load0;
	const dir = mkdtempSync(join(tmpdir(), "steward-map-posix-"));
	try {
		mkdirSync(join(dir, "src"), { recursive: true });
		writeFileSync(join(dir, "src/反\\斜杠.ts"), "export const posixFile = 1;\n", "utf8");
		const withPosixPath = buildRepoSkeleton(dir);
		expect(withPosixPath.includes("反\\斜杠.ts (posixFile)"), `非 Git 目录也应读取原始 POSIX 文件名：${withPosixPath}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("代码地图：-z 输出不做 trim/反斜杠替换，中文名与前导空格文件名都能读到内容", async () => {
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
			expect(skeleton.includes(file), `骨架应保留原始文件名 ${file}：${JSON.stringify(skeleton)}`).toBeTruthy();
			expect(skeleton.includes(symbol), `应读到 ${file} 的导出 ${symbol}：${JSON.stringify(skeleton)}`).toBeTruthy();
		}
		expect(!skeleton.includes("\\344"), `不应残留 C 转义路径：${skeleton}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("代码地图：-z 输出保留文件名里的反斜杠（win32 无此文件名）", async (ctx) => {
	if (process.platform === "win32") ctx.skip("win32 上反斜杠是目录分隔符，建不出该文件名");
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
		expect(skeleton.includes("反\\斜杠.ts"), `骨架应保留原始文件名：${JSON.stringify(skeleton)}`).toBeTruthy();
		expect(skeleton.includes("backslashName"), `应读到该文件的导出：${JSON.stringify(skeleton)}`).toBeTruthy();
		expect(!skeleton.includes("\\344"), `不应残留 C 转义路径：${skeleton}`).toBeTruthy();
		expect(!skeleton.includes("反/斜杠"), `不应把文件名里的反斜杠替换成斜杠：${skeleton}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("代码地图：提取 TS/Python/Rust 类与 impl 方法、git 优先 BFS 防深层文档饿死，合入后刷新 map.md", async () => {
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
		expect(tsLabels.includes("1:export class AuthService"), `应提取类定义：${tsLabels}`).toBeTruthy();
		expect(tsLabels.includes("3:AuthService.verifyToken") && tsLabels.includes("8:AuthService.revokeAll"), `应提取类方法：${tsLabels}`).toBeTruthy();
		expect(!tsLabels.some((l) => l.includes(".if") || l.includes(".for") || l.includes(".constructor")), `不应误抓控制流或构造器：${tsLabels}`).toBeTruthy();

		const pySymbols = extractSymbols("app.py", "class Worker:\n    def __init__(self):\n        pass\n    async def run_job(self):\n        return 1\n");
		expect(pySymbols.some((s) => s.label === "def Worker.run_job"), `应提取 Python 类方法：${JSON.stringify(pySymbols)}`).toBeTruthy();

		const rsSymbols = extractSymbols("lib.rs", "pub struct Pool;\nimpl Pool {\n    pub async fn spawn(&self) {}\n}\n");
		expect(rsSymbols.some((s) => s.label === "fn Pool::spawn"), `应提取 Rust impl 方法：${JSON.stringify(rsSymbols)}`).toBeTruthy();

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
		expect(skeleton.includes("src/: core.ts (entryCore)"), `BFS 应优先收录浅层源码 src/core.ts：${skeleton}`).toBeTruthy();
		expect(!skeleton.includes("shouldIgnore"), `应尊重 .gitignore 排除忽略目录：${skeleton}`).toBeTruthy();

		// 3. A successful mergeWorktree refreshes .pi/steward/map.md automatically.
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireStaff(team, paths, [{ name: "w1", codename: "阿一", role: "worker" }]);
		saveTeam(paths, team);
		const wt = __load1;
		const record = wt.createWorktree({ root: dir, taskId: "t-map-refresh", allowDirty: true });
		writeFileSync(join(record.path, "src/added.ts"), "export function newlyMerged() {}\n", "utf8");
		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		const merged = runtime.mergeWorktree("t-map-refresh");
		expect(merged.ok, `合并应成功：${merged.ok ? "" : merged.message}`).toBeTruthy();
		const mapContent = readFileSync(join(paths.root, "map.md"), "utf8");
		expect(mapContent.includes("added.ts") && mapContent.includes("newlyMerged"), `合并后应刷新 map.md：${mapContent}`).toBeTruthy();

		// 4. The map must also be refreshed after a direct boss edit (no merge, no contract change); the old implementation only refreshed on setTask/root merge.
		writeFileSync(join(dir, "src/boss-direct.ts"), "export function bossDirect() {}\n", "utf8");
		runtime.noteSelfEdit("write", join(dir, "src/boss-direct.ts"));
		const directMap = readFileSync(join(paths.root, "map.md"), "utf8");
		expect(directMap.includes("bossDirect"), `boss 直改后应刷新 map.md：${directMap}`).toBeTruthy();
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
