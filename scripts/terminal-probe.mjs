/**
 * H4 真子进程验证：成员这一轮失败时，报告必须是 failed，而不是 done。
 *
 * 为什么单测不够：单测只能证明「宿主把 error 帧翻成 failed」，而这个 error 帧
 * 是 rack 那一侧发的。这里让真 rack 里的 session.prompt 抛错，看两件事：
 *   1) rack 发出的终态帧带 error（不是「跑完了但没说话」）；
 *   2) 前台写出来的报告 `- status:` 是 failed，并且带 error 文本。
 *
 *   pnpm probe:terminal
 */

import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const buildDir = join(tmpdir(), "steward-terminal-probe-build");
execFileSync(join(root, "node_modules/.bin/tsc"), ["--noEmit", "false", "--outDir", buildDir, "--declaration", "false"], {
	cwd: root,
	stdio: "inherit",
});
for (const dir of ["rules", "personas"]) {
	cpSync(join(root, "src/prompts", dir), join(buildDir, "prompts", dir), { recursive: true });
}

const { RackPool } = await import(pathToFileURL(join(buildDir, "rack/host.js")).href);
const { stewardPaths, sessionFile } = await import(pathToFileURL(join(buildDir, "project/paths.js")).href);
const { StewardRuntime } = await import(pathToFileURL(join(buildDir, "workflow/runtime.js")).href);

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

	// ① 正常一轮：必须 done。
	const ok = await pool.runTask("w1", "只回一个字：好。");
	check("正常一轮判 done", ok.status === "done" && ok.text.trim().length > 0, `${ok.status} / ${ok.text.trim().slice(0, 20)}`);
	check("正常一轮不报错", ok.error === undefined, ok.error ?? "(none)");

	// ② 让 rack 里的这一轮真的抛错（PI_STEWARD_DEBUG_BROKEN=1 是 rack 的调试钩子），
	//    前台必须判 failed 并带上原因 —— 这条路径以前会被折叠成 done（报告 H4）。
	pool.shutdown();
	process.env.PI_STEWARD_DEBUG_BROKEN = "1";
	pool = new RackPool({ cwd: workdir, rackSize: 1, sessionsDir: paths.sessions });
	wire(pool);
	await pool.ensureMember("w1");
	const bad = await pool.runTask("w1", "这一轮应当失败。", 60_000);
	check("失败的一轮判 failed（不是 done/unknown）", bad.status === "failed", `${bad.status} / ${bad.text.slice(0, 20)}`);
	check("失败带上了错误原因", typeof bad.error === "string" && bad.error.length > 0, bad.error ?? "(none)");
	delete process.env.PI_STEWARD_DEBUG_BROKEN;

	// ③ 报告层面：failed / unknown 都不能写成 done。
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
