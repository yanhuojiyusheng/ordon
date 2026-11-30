/**
 * 真子进程验证「插入模式」：成员正在跑活时再塞一条，会不会被拒。
 *
 * 单测只能证明我们调了 `insertAndWait`；这里证明 pi 那边真的接受
 * `streamingBehavior:"followUp"` 并且两条活都能跑完。
 *
 *   node scripts/insert-probe.mjs
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const buildDir = join(tmpdir(), "steward-insert");
const { execFileSync } = await import("node:child_process");
execFileSync(join(root, "node_modules/.bin/tsc"), ["--noEmit", "false", "--outDir", buildDir, "--declaration", "false"], {
	cwd: root,
	stdio: "inherit",
});

const { RackPool } = await import(pathToFileURL(join(buildDir, "rack/host.js")).href);

const workdir = mkdtempSync(join(tmpdir(), "steward-insert-probe-"));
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

const pool = new RackPool({ cwd: workdir, rackSize: 1, sessionsDir: join(workdir, ".pi/steward/sessions") });
try {
	// 第一件事：慢活（数到 60），第二件：快活。第二条必须在第一条还在跑的时候就发。
	const first = pool.insertAndWait("w1", "从 1 数到 60，每行一个数字，不要省略。", 240_000);
	await new Promise((r) => setTimeout(r, 1500));
	const startedAt = Date.now();
	const second = pool.insertAndWait("w1", "回答两个字：收到。", 240_000);
	const secondReply = await second;
	const elapsed = Date.now() - startedAt;
	const firstReply = await first;

	check("忙时插入不报错", true, `第二条 ${(elapsed / 1000).toFixed(1)}s 后返回`);
	check("第二条有答复", secondReply.trim().length > 0, secondReply.trim().slice(0, 40));
	check("第一条也有答复", firstReply.trim().length > 0, firstReply.trim().slice(0, 40));
	check(
		"第一条答复里数到了 60",
		/\b60\b/.test(firstReply),
		firstReply.trim().slice(-80).replace(/\s+/g, " "),
	);
} catch (error) {
	check("忙时插入不报错", false, error.message);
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
