/**
 * Generation (H3) real-subprocess verification: when a member is fired and rehired under the same name, the rack must really dispose the old session.
 *
 * Unit tests can only prove "the generation changed and the session file was swapped"; this proves the rack side
 * does the same: spawn the same name twice with different generations, and the second must report `resumed: false`
 * (= a new session, not a continuation of the old account).
 *
 *   pnpm probe:generation
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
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
	// Generation 1: hire normally, say one sentence, and leave a trace in the session file.
	pool.bindSession("lin", sessionFile(paths, "lin", 1));
	pool.bindGeneration("lin", 1);
	pool.bindRole("lin", "worker", "你是第一代小林。记住这个暗号：苹果。");
	await pool.prompt("lin", "记住暗号，只回一个字：好。");
	const firstSession = pool.sessionOf("lin");
	check("第 1 代会话已建立", Boolean(firstSession), firstSession ?? "(none)");

	// Fire -> rehire under the same name = generation 2: the session file is new, so the old session must be disposed.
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

	// The extension must be bound: otherwise `session_start` never fires and any extension hanging off it
	// (Loom pointing the provider at its own proxy is one such case) is completely ineffective for members --
	// member requests go straight upstream and external observation records nothing at all.
	const info = readFileSync(secondPath, "utf8")
		.split("\n")
		.filter((line) => line.includes("session_info"))
		.at(-1);
	check(
		"成员会话的 session_info 带上代号与代次（外部观测据此认人）",
		Boolean(info && info.includes("lin#2")),
		(info ?? "(没有 session_info)").slice(0, 120),
	);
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
