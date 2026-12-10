import { readFileSync } from "node:fs";
import { visibleWidth } from "@earendil-works/pi-tui";
import { expect, it } from "vitest";
import { clipDisplay, displayWidth } from "../../src/workflow/status.js";

/** Assert "does not contain": the equivalent of Node's `assert(!cond, msg)`. */
const expectNot = (cond: unknown, message: string): void => {
	expect(!cond, message).toBeTruthy();
};

it("L3: display width matches pi-tui (emoji, variation selectors, and ANSI are not counted separately)", () => {
	for (const text of ["中", "🎉", "👨‍👩‍👧", "1️⃣", "\x1b[31m红\x1b[0m", "e\u0301"]) {
		expect(displayWidth(text), `width must match the terminal: ${JSON.stringify(text)}`).toBe(visibleWidth(text));
	}
	expect(clipDisplay("中文字很长的预览", 5).length, "length cap after clipping").toBe(3);
	expect(displayWidth(clipDisplay("中文字很长的预览", 5)), "total width after clipping must not exceed the limit").toBe(5);
});

it("L1: every subcommand appears in the README usage table, and wipe/reset are documented as legacy names for clear", () => {
	const source = readFileSync(new URL("../../src/extension/steward.ts", import.meta.url), "utf8");
	const block = /const SUBCOMMANDS = new Set\(\[([\s\S]*?)\]\);/.exec(source)?.[1] ?? "";
	const readme = readFileSync(new URL("../../README.md", import.meta.url), "utf8");
	const missing = [...block.matchAll(/"([a-z]+)"/g)]
		.map((match) => match[1])
		.filter((sub) => !readme.includes(`/steward ${sub}`));
	expectNot(missing.length, `README is missing these subcommands: ${missing.join(", ")}`);
	expect(readme.includes("/steward wipe") && /legacy name/i.test(readme), "wipe/reset must be marked as legacy names for clear").toBeTruthy();
});

it("L4: the state lock callback must be synchronous (an async callback unlocks early at the first await)", () => {
	const source = readFileSync(new URL("../../src/project/lock.ts", import.meta.url), "utf8");
	expect(source.includes("run: () => T & NotPromise<T>"), "the signature should use NotPromise to reject async callbacks").toBeTruthy();
	expect(source.includes("type NotPromise<T>"), "there must be a type utility that rejects thenables").toBeTruthy();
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
			expectNot(match[1], `must not pass an async callback to withStateLock in ${file}`);
		}
	}
});
