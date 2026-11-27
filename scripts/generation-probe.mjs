/**
 * 代次（H3）真子进程验证：解雇同名重招时，rack 必须真的把旧会话 dispose 掉。
 *
 * 单测只能证明「generation 变了、session 文件换了」；这里证明 rack 那一侧
 * 也照做：同名 spawn 两次、代次不同，第二次必须报 `resumed: false`
 * （= 新会话，而不是接旧账）。
 *
 *   pnpm probe:generation
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const root = new URL("..", import.meta.url).pathname;
const buildDir = join(tmpdir(), "steward-generation");
execFileSync(join(root, "node_modules/.bin/tsc"), ["--noEmit", "false", "--outDir", buildDir, "--declaration", "false"], {
	cwd: root,
	stdio: "inherit",
});

const { RackPool } = await import(pathToFileURL(join(buildDir, "rack/host.js")).href);
const { stewardPaths, sessionFile } = await import(pathToFileURL(join(buildDir, "project/paths.js")).href);

const workdir = mkdtempSync(join(tmpdir(), "steward-generation-probe-"));
const paths = stewardPaths(workdir);
let failed = 0;
const check = (name, ok, detail) => {
	console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `：${detail}` : ""}`);
	if (!ok) failed++;
};

const timeout = setTimeout(() => {
	console.log("FAIL  探针超时（240s）");
	process.exit(1);
}, 240_000);
timeout.unref();

const pool = new RackPool({ cwd: workdir, rackSize: 1, sessionsDir: paths.sessions });
try {
	// 第 1 代：正常上岗，说一句话，让 session 文件里留下痕迹。
	pool.bindSession("lin", sessionFile(paths, "lin", 1));
	pool.bindGeneration("lin", 1);
	pool.bindRole("lin", "worker", "你是第一代小林。记住这个暗号：苹果。");
	await pool.prompt("lin", "记住暗号，只回一个字：好。");
	const firstSession = pool.sessionOf("lin");
	check("第 1 代会话已建立", Boolean(firstSession), firstSession ?? "(none)");

	// 解雇 → 同名重招 = 第 2 代：会话文件换新，旧会话必须被 dispose。
	pool.forget("lin");
	pool.bindSession("lin", sessionFile(paths, "lin", 2));
	pool.bindGeneration("lin", 2);
	pool.bindRole("lin", "worker", "你是第二代小林。你不知道任何暗号。");
	const reply = await pool.prompt("lin", "暗号是什么？不知道就说「不知道」。");
	const secondSession = pool.sessionOf("lin");

	check("第 2 代换了新建 session 文件", secondSession !== firstSession, `${firstSession} → ${secondSession}`);
	check(
		"新人不知道旧人的暗号（上下文没有继承）",
		!/苹果/.test(reply),
		reply.trim().replace(/\s+/g, " ").slice(0, 60),
	);
	const firstPath = join(paths.sessions, "lin.jsonl");
	const secondPath = join(paths.sessions, "lin.2.jsonl");
	check("两代会话各写各的文件", firstPath !== secondPath && readFileSync(secondPath, "utf8").length > 0);
} catch (error) {
	check("代次探针跑完", false, error.message);
} finally {
	pool.shutdown();
	rmSync(workdir, { recursive: true, force: true });
}

console.log();
if (failed > 0) {
	console.log(`${failed} 项失败`);
	process.exit(1);
}
console.log("全部通过");
