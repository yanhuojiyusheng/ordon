import { readFileSync } from "node:fs";
import { visibleWidth } from "@earendil-works/pi-tui";
import { expect, it } from "vitest";
import { clipDisplay, displayWidth } from "../../src/workflow/status.js";

/** Assert "does not contain": the equivalent of Node's `assert(!cond, msg)`. */
const expectNot = (cond: unknown, message: string): void => {
	expect(!cond, message).toBeTruthy();
};

it("L3：显示宽度与 pi-tui 一致（emoji、变体选择符和 ANSI 不各算一套）", () => {
	for (const text of ["中", "🎉", "👨‍👩‍👧", "1️⃣", "\x1b[31m红\x1b[0m", "e\u0301"]) {
		expect(displayWidth(text), `宽度要和终端一致：${JSON.stringify(text)}`).toBe(visibleWidth(text));
	}
	expect(clipDisplay("中文字很长的预览", 5).length, "裁切后长度上限").toBe(3);
	expect(displayWidth(clipDisplay("中文字很长的预览", 5)), "裁切后总宽不超过限额").toBe(5);
});

it("L1：每个子命令都在 README 的用法表里，wipe/reset 写明是 clear 的兼容名", () => {
	const source = readFileSync(new URL("../../src/extension/steward.ts", import.meta.url), "utf8");
	const block = /const SUBCOMMANDS = new Set\(\[([\s\S]*?)\]\);/.exec(source)?.[1] ?? "";
	const readme = readFileSync(new URL("../../README.md", import.meta.url), "utf8");
	const missing = [...block.matchAll(/"([a-z]+)"/g)]
		.map((match) => match[1])
		.filter((sub) => !readme.includes(`/steward ${sub}`));
	expectNot(missing.length, `README 缺这些子命令：${missing.join(", ")}`);
	expect(readme.includes("/steward wipe") && (readme.includes("旧名字") || /legacy name/i.test(readme)), "wipe/reset 要标成 clear 的兼容名").toBeTruthy();
});

it("L4：状态锁的回调必须是同步的（async 一 await 就提前解锁）", () => {
	const source = readFileSync(new URL("../../src/project/lock.ts", import.meta.url), "utf8");
	expect(source.includes("run: () => T & NotPromise<T>"), "签名应当用 NotPromise 挡住 async 回调").toBeTruthy();
	expect(source.includes("type NotPromise<T>"), "要有拒绝 thenable 的类型工具").toBeTruthy();
	const files = [
		"team/team.ts",
		"team/approval.ts",
		"workflow/runtime.ts",
		"workflow/handover.ts",
		"workflow/worktree.ts",
		"project/paths.ts",
	];
	for (const file of files) {
		const text = readFileSync(new URL(`../../src/${file}`, import.meta.url), "utf8");
		for (const match of text.matchAll(/withStateLock\([^,]+,\s*(async\s*)?\(\)\s*=>/g)) {
			expectNot(match[1], `${file} 里不能给 withStateLock 传 async 回调`);
		}
	}
});
