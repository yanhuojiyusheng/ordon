/**
 * 真跑一遍，数一数「一次任务里状态块被追加了几份」。
 *
 * 判据：同一个 run 里（工具调用连环发生的那些请求）请求里的 `[STEWARD ACTIVE`
 * 只应该有一份 —— 块被钉在锚点重放，而不是每个请求都往尾部再贴一份。
 *
 *   node scripts/inject-probe.mjs
 */

import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("..", import.meta.url));
const work = mkdtempSync(join(tmpdir(), "steward-inject-"));
const log = join(work, "sniff.log");
const sniff = join(work, "sniff.ts");

writeFileSync(
	sniff,
	`import { appendFileSync } from "node:fs";
let n = 0;
export default function (pi: any) {
	pi.on("context_with_system", (event: any) => {
		const s = JSON.stringify(event.messages ?? []);
		const blocks = [...s.matchAll(/\\\\[STEWARD ACTIVE/g)].length;
		const wrapped = [...s.matchAll(/\\\\[STEWARD WRAPPING UP/g)].length;
		appendFileSync(${JSON.stringify(log)}, \`ctx#\${++n} msgs=\${event.messages.length} blocks=\${blocks} wrapped=\${wrapped}\\n\`);
	});
}
`,
	"utf8",
);
writeFileSync(join(work, "README.md"), "# demo\n\nhello world\n", "utf8");

let failed = 0;
const check = (name, ok, detail) => {
	console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `：${detail}` : ""}`);
	if (!ok) failed++;
};

const run = (args) =>
	execFileSync("pi", args, { cwd: work, encoding: "utf8", timeout: 300_000, stdio: ["ignore", "pipe", "pipe"] });

try {
	// 一次任务：boss 会连环调 hire / talk / finish，每个工具调用都触发一次请求。
	// pi 的 -e 只认一次，所以嗅探器和 steward 一起塞进同一个临时扩展：目录里放 index.ts，
	// 它 import 真正的扩展再注册一个观察钩子。
	const wrapper = join(work, "ext");
	mkdirSync(wrapper, { recursive: true });
	writeFileSync(
		join(wrapper, "index.ts"),
		`import steward from ${JSON.stringify(join(repo, "src/index.ts"))};
import { appendFileSync } from "node:fs";
export default function (pi: any) {
	steward(pi);
	let n = 0;
	pi.on("context_with_system", (event: any) => {
		const s = JSON.stringify(event.messages ?? []);
		const blocks = [...s.matchAll(/\\[STEWARD (ACTIVE|WRAPPING UP)/g)].length;
		appendFileSync(${JSON.stringify(log)}, \`ctx#\${++n} msgs=\${event.messages.length} blocks=\${blocks}\n\`);
	});
}
`,
		"utf8",
	);
	run(["-ne", "-e", wrapper, "-p", "/steward 用 bash 读一下 README.md 前两行，然后调 finish 收尾，别的都不要做"]);
	const lines = readFileSync(log, "utf8").trim().split("\n").filter(Boolean);
	const stats = lines.map((line) => ({
		blocks: Number(/blocks=(\d+)/.exec(line)?.[1] ?? 0),
		msgs: Number(/msgs=(\d+)/.exec(line)?.[1] ?? 0),
	}));
	const maxBlocks = Math.max(0, ...stats.map((s) => s.blocks));
	const total = stats.reduce((n, s) => n + s.blocks, 0);
	check("至少发出了几次请求", stats.length >= 2, `${stats.length} 次：${stats.slice(0, 8).map((s) => s.blocks).join(",")}`);
	check("单次请求里最多只有一份块", maxBlocks <= 1, `blocks≤${maxBlocks}`);
	check(
		"块不是每次请求都新增（总量远小于请求数）",
		total <= stats.length * 2 + 2,
		`${total} 份 / ${stats.length} 次请求`,
	);
} catch (error) {
	check("探测不报错", false, String(error.message).slice(0, 200));
} finally {
	rmSync(work, { recursive: true, force: true });
}

console.log();
if (failed > 0) {
	console.log(`${failed} 项失败`);
	process.exit(1);
}
console.log("全部通过");
