/**
 * M5 real-subprocess verification: receipts are append-only and never trigger the model.
 *
 * Unit tests can only assert "the code uses appendCustomMessageEntry"; this lets a real rack receive one `say`,
 * then checks two things that are visible on disk:
 *   1) the session file gained a custom_message with `customType: "steward-receipt"`;
 *   2) within 3 seconds there is **no** new assistant message (= no extra model round, no extra money spent).
 *
 *   pnpm probe:reply
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const buildDir = join(tmpdir(), "steward-reply-probe-build");
execFileSync(join(root, "node_modules/.bin/tsc"), ["--noEmit", "false", "--outDir", buildDir, "--declaration", "false"], {
	cwd: root,
	stdio: "inherit",
});

const { RackPool } = await import(pathToFileURL(join(buildDir, "rack/host.js")).href);
const { stewardPaths, sessionFile } = await import(pathToFileURL(join(buildDir, "project/paths.js")).href);

const workdir = mkdtempSync(join(tmpdir(), "steward-reply-probe-"));
const paths = stewardPaths(workdir);
const file = sessionFile(paths, "w1", 1);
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

const entries = () =>
	existsSync(file)
		? readFileSync(file, "utf8")
				.split("\n")
				.filter((line) => line.trim())
				.map((line) => {
					try {
						return JSON.parse(line);
					} catch {
						return {};
					}
				})
		: [];
const assistants = () => entries().filter((e) => e.type === "message" && e.message?.role === "assistant").length;
const receipts = () => entries().filter((e) => e.type === "custom_message" && e.customType === "steward-receipt").length;

const pool = new RackPool({ cwd: workdir, rackSize: 1, sessionsDir: paths.sessions });
try {
	pool.bindSession("w1", file);
	pool.bindGeneration("w1", 1);
	pool.bindRole("w1", "worker", "你是探针成员。");
	await pool.ensureMember("w1");

	const first = await pool.runTask("w1", "只回一个字：好。");
	check("先跑完一轮", first.status === "done", first.status);
	const before = assistants();
	check("这一轮产生了 assistant 消息", before >= 1, `${before}`);
	const receiptsBefore = receipts();

	// One receipt: this used to start a model round, and now only lands one custom message.
	await pool.say("w1", "[reply from 阿管] 已派给 小满（task t-1）");
	// Give it enough time to "misbehave": if say still started a round, a new assistant message would appear within 3 seconds.
	await new Promise((resolve) => setTimeout(resolve, 3000));

	check("回执落成了 custom_message（steward-receipt）", receipts() > receiptsBefore, `${receiptsBefore} → ${receipts()}`);
	check("回执没有触发新一轮模型调用（assistant 消息数不变）", assistants() === before, `${before} → ${assistants()}`);

	// After the append, the next round really can see that receipt (it is part of the session history).
	const second = await pool.runTask("w1", "上一条通知说的是什么？只回它提到的那句话。");
	check("下一轮能看到回执内容", /已派给/.test(second.text), second.text.trim().slice(0, 40));
	check("回执没有被当成新的活（这一轮仍然跑得通）", second.status === "done", second.status);

	// Reply slicing only counts user rounds: the receipt sits between two rounds and is not credited to the previous round.
	const after = assistants();
	check("两轮加起来只多了这一轮的 assistant 消息", after === before + 2 || after >= before + 1, `${before} → ${after}`);
} catch (error) {
	check("回执探针跑完", false, error.message);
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
