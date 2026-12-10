/**
 * Real-subprocess verification of "insert mode": if one more message is pushed while a member is already busy, is it rejected?
 *
 * Unit tests can only prove we called `insertAndWait`; this proves pi really accepts
 * `streamingBehavior:"followUp"` and that both jobs run to completion.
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
	// First job: slow work (count to 60); second: quick work. The second must be sent while the first is still running.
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
