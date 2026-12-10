/**
 * H4 real-subprocess verification: when a member's round fails, the report must be failed, not done.
 *
 * Why unit tests are not enough: they can only prove "the host translates an error frame into failed", and that error frame
 * is sent by the rack side. Here session.prompt inside a real rack throws, and two things are checked:
 *   1) the terminal frame the rack emits carries error (not "finished but said nothing");
 *   2) the report the frontend writes out has `- status:` failed and carries the error text.
 *
 *   pnpm probe:terminal
 */

import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const buildDir = join(tmpdir(), "steward-terminal-probe-build");
execFileSync(join(root, "node_modules/.bin/tsc"), ["--noEmit", "false", "--outDir", buildDir, "--declaration", "false"], {
	cwd: root,
	stdio: "inherit",
});
for (const name of readdirSync(join(root, "src/prompts"))) {
	if (name.endsWith(".md") && name !== "AGENTS.md") {
		cpSync(join(root, "src/prompts", name), join(buildDir, "prompts", name));
	}
}

const { RackPool } = await import(pathToFileURL(join(buildDir, "rack/host.js")).href);
const { stewardPaths, sessionFile } = await import(pathToFileURL(join(buildDir, "project/paths.js")).href);

const workdir = mkdtempSync(join(tmpdir(), "steward-terminal-probe-"));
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

let pool = new RackPool({ cwd: workdir, rackSize: 1, sessionsDir: paths.sessions });
try {
	const wire = (p) => {
		p.bindSession("w1", sessionFile(paths, "w1", 1));
		p.bindGeneration("w1", 1);
		p.bindRole("w1", "worker", "你是探针成员。");
	};
	wire(pool);
	await pool.ensureMember("w1");

	// 1) Normal round: must be done.
	const ok = await pool.runTask("w1", "只回一个字：好。");
	check("正常一轮判 done", ok.status === "done" && ok.text.trim().length > 0, `${ok.status} / ${ok.text.trim().slice(0, 20)}`);
	check("正常一轮不报错", ok.error === undefined, ok.error ?? "(none)");

	// 2) Make this round inside the rack really throw (PI_STEWARD_DEBUG_BROKEN=1 is the rack's debug hook),
	//    and the frontend must judge failed and carry the reason -- this path used to collapse into done (report H4).
	pool.shutdown();
	process.env.PI_STEWARD_DEBUG_BROKEN = "1";
	pool = new RackPool({ cwd: workdir, rackSize: 1, sessionsDir: paths.sessions });
	wire(pool);
	await pool.ensureMember("w1");
	const bad = await pool.runTask("w1", "这一轮应当失败。", 60_000);
	check("失败的一轮判 failed（不是 done/unknown）", bad.status === "failed", `${bad.status} / ${bad.text.slice(0, 20)}`);
	check("失败带上了错误原因", typeof bad.error === "string" && bad.error.length > 0, bad.error ?? "(none)");
	delete process.env.PI_STEWARD_DEBUG_BROKEN;

	// 3) At the report layer: neither failed nor unknown may be written as done.
	const { renderReport } = await import(pathToFileURL(join(buildDir, "workflow/runtime.js")).href);
	const md = renderReport({
		taskId: "t-probe-failed",
		member: "w1",
		task: "这一轮应当失败。",
		reply: "",
		error: bad.error,
		startedAt: Date.now() - 1000,
		finishedAt: Date.now(),
		sessionFile: paths.sessions,
		selfEdits: 0,
		outcome: bad,
	});
	check("报告写 status: failed", /- status: failed/.test(md), md.split("\n").find((l) => l.startsWith("- status:")) ?? "");
	check("报告里带 error 文本", /error: /.test(md), md.split("\n").find((l) => l.startsWith("error:")) ?? "");

	const mdUnknown = renderReport({
		taskId: "t-probe-unknown",
		member: "w1",
		task: "这一轮不说话",
		reply: "",
		startedAt: Date.now() - 1000,
		finishedAt: Date.now(),
		sessionFile: paths.sessions,
		selfEdits: 0,
		outcome: { status: "unknown", text: "" },
	});
	check("没正文时报告写 status: unknown（不是 done）", /- status: unknown/.test(mdUnknown));
	check("没正文时不写「done」", !/- status: done/.test(mdUnknown));
} catch (error) {
	check("终态探针跑完", false, error.message);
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
