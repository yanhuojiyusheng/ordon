/**
 * Regression tests: the boss feed must describe tools with the active UI language.
 *
 * `describeTool(tool, args)` defaults to `"zh"` for backwards compatibility, so the feed's own
 * language (`setLanguage`, default `"en"`) has to be forwarded explicitly on both the live
 * `onBossToolStart` path and the history `hydrateBossFromEntries` path; otherwise an English UI
 * renders multi-target summaries (finish_task/hire/fire) with the Chinese list separator `、`.
 *
 * These cases pin the feed's own contract; the production ordering (the extension pushes the
 * configured language before hydration and on hot switch, long before any render) is covered by
 * `test/extension/boss-tool-language.test.ts`.
 */

import { expect, it } from "vitest";
import { ViewFeed } from "../../src/tui/view/feed.ts";

const SNAPSHOT = { inMode: true, cost: 0, tokens: 0 } as const;

/** `finish_task` is one of the multi-target tools whose summary is joined with the language separator. */
const BATCH_ARGS = { taskIds: ["t-1", "t-2"], outcome: "done", summary: "ok" };

/** Build the minimal foreground session entries `hydrateBossFromEntries` reads (one assistant tool call). */
function toolCallEntries(toolName: string, args: unknown): unknown[] {
	return [
		{
			type: "message",
			message: {
				role: "assistant",
				content: [{ type: "toolCall", name: toolName, arguments: args }],
			},
		},
	];
}

it("onBossToolStart describes multi-target tools with the feed's UI language", () => {
	const enFeed = new ViewFeed();
	enFeed.setLanguage("en");
	enFeed.onBossToolStart("finish_task", BATCH_ARGS);
	const en = enFeed.bossSnapshot(SNAPSHOT);
	expect(en.currentTool).toBe("finish_task t-1, t-2 done ok");
	expect(en.recent.join("\n")).toContain("▸ finish_task t-1, t-2 done ok");
	expect(en.recent.join("\n")).not.toContain("、");

	const zhFeed = new ViewFeed();
	zhFeed.setLanguage("zh");
	zhFeed.onBossToolStart("finish_task", BATCH_ARGS);
	const zh = zhFeed.bossSnapshot(SNAPSHOT);
	expect(zh.currentTool).toBe("finish_task t-1、t-2 done ok");
	expect(zh.recent.join("\n")).toContain("▸ finish_task t-1、t-2 done ok");
});

it("hydrateBossFromEntries describes restored tool calls with the feed's UI language", () => {
	const enFeed = new ViewFeed();
	enFeed.setLanguage("en");
	enFeed.hydrateBossFromEntries(toolCallEntries("finish_task", BATCH_ARGS));
	expect(enFeed.bossSnapshot(SNAPSHOT).recent.join("\n")).toContain(
		"▸ finish_task t-1, t-2 done ok",
	);

	const zhFeed = new ViewFeed();
	zhFeed.setLanguage("zh");
	zhFeed.hydrateBossFromEntries(toolCallEntries("finish_task", BATCH_ARGS));
	expect(zhFeed.bossSnapshot(SNAPSHOT).recent.join("\n")).toContain(
		"▸ finish_task t-1、t-2 done ok",
	);
});

it("hydrateBossFromEntries accepts an explicit language override (hydration runs before the first render's setLanguage)", () => {
	const feed = new ViewFeed();
	expect(feed.bossSnapshot(SNAPSHOT).recent).toEqual([]);
	feed.hydrateBossFromEntries(
		toolCallEntries("hire", {
			members: [
				{ name: "w1", codename: "Alex" },
				{ name: "w2", codename: "Lee" },
			],
		}),
		"zh",
	);
	expect(feed.bossSnapshot(SNAPSHOT).recent.join("\n")).toContain(
		"▸ hire Alex(w1)、Lee(w2)",
	);
});
