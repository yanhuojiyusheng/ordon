/**
 * Ordering regression test for the boss feed's UI language (F3 residual).
 *
 * `ViewFeed` defaults to `"en"` and is normally told the language by the view's `setLanguage` on
 * every render — but the foreground hydrates boss history and records closed-view tool summaries
 * long before any render happens. The extension must therefore push the configured language into
 * the feed as soon as the runtime loads it (and again when `/steward settings` hot-switches it),
 * otherwise a `zh` config silently loses its `、` list separator in those summaries.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import install from "../../src/extension/steward.js";
import { ViewFeed } from "../../src/tui/view/feed.ts";

type Handler = (...args: unknown[]) => unknown;
type PiStub = Record<string, unknown>;

const SNAPSHOT = { inMode: false, cost: 0, tokens: 0 } as const;
/** `finish_task` is one of the multi-target tools whose summary is joined with the UI language's separator. */
const BATCH_ARGS = { taskIds: ["t-1", "t-2"], outcome: "done", summary: "ok" };
const HYDRATED_ENTRIES = [
	{
		type: "message",
		message: { role: "assistant", content: [{ type: "toolCall", name: "finish_task", arguments: BATCH_ARGS }] },
	},
];

const leftoverDirs: string[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	for (const dir of leftoverDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Spin up the real extension against a temp project whose config pins `language`. */
function harness(language: "zh" | "en") {
	const dir = mkdtempSync(join(tmpdir(), `steward-boss-tool-lang-${language}-`));
	leftoverDirs.push(dir);
	mkdirSync(join(dir, ".pi/steward"), { recursive: true });
	writeFileSync(join(dir, ".pi/steward/config.json"), JSON.stringify({ language }), "utf8");

	// The feed instance is private to the extension: capture it (and the language it had at that moment) through hydration.
	let feed: ViewFeed | undefined;
	let langAtHydrate: string | undefined;
	const origHydrate = ViewFeed.prototype.hydrateBossFromEntries;
	vi.spyOn(ViewFeed.prototype, "hydrateBossFromEntries").mockImplementation(function (this: ViewFeed, ...args) {
		feed = this;
		langAtHydrate = (this as unknown as { lang?: string }).lang;
		return origHydrate.apply(this, args);
	});

	const handlers = new Map<string, Handler>();
	const commands = new Map<string, { handler: Handler }>();
	const pi: PiStub = {
		on: (name: string, fn: Handler) => {
			handlers.set(name, fn);
		},
		registerCommand: (name: string, def: { handler: Handler }) => {
			commands.set(name, def);
		},
		registerTool: () => {},
		appendEntry: () => {},
		sendUserMessage: () => {},
		setActiveTools: () => {},
		getActiveTools: () => [],
	};
	install(pi as unknown as Parameters<typeof install>[0]);
	const ctx = {
		cwd: dir,
		hasUI: true,
		ui: {
			notify: () => {},
			setStatus: () => {},
			setWidget: () => {},
			setFooter: () => {},
			setEditorComponent: () => {},
			setTitle: () => {},
		},
		sessionManager: {
			getSessionId: () => `sess-boss-tool-lang-${language}`,
			getEntries: () => HYDRATED_ENTRIES,
		},
	};
	const runCommand = async (args: string): Promise<void> => {
		await commands.get("steward")?.handler(args, ctx);
	};
	const toolStart = (toolName: string, toolArgs: unknown): void => {
		handlers.get("tool_execution_start")?.({ toolName, args: toolArgs }, ctx);
	};
	const shutdown = async (): Promise<void> => {
		await handlers.get("session_shutdown")?.({ reason: "exit" }, ctx);
	};
	const snapshot = () => {
		if (!feed) throw new Error("ensureRuntime must have hydrated the boss feed");
		return feed.bossSnapshot(SNAPSHOT);
	};
	return { dir, runCommand, toolStart, shutdown, snapshot, langAtHydrate: () => langAtHydrate };
}

it("zh config: the feed is already zh when hydration runs, and closed-view tool summaries keep the Chinese separator", async () => {
	const h = harness("zh");
	try {
		// Nothing renders the view here: /steward status is the first thing that builds the runtime.
		await h.runCommand("status");
		expect(h.langAtHydrate(), "the configured language must be pushed into the feed before hydrateBossFromEntries").toBe("zh");
		expect(h.snapshot().recent.join("\n")).toContain("▸ finish_task t-1、t-2 done ok");

		h.toolStart("finish_task", BATCH_ARGS);
		const live = h.snapshot();
		expect(live.currentTool).toBe("finish_task t-1、t-2 done ok");
		expect(live.recent.join("\n")).toContain("▸ finish_task t-1、t-2 done ok");
	} finally {
		await h.shutdown();
	}
});

it("en config: the feed is already en when hydration runs, and closed-view tool summaries use the comma separator", async () => {
	const h = harness("en");
	try {
		await h.runCommand("status");
		expect(h.langAtHydrate(), "the configured language must be pushed into the feed before hydrateBossFromEntries").toBe("en");
		const hydrated = h.snapshot().recent.join("\n");
		expect(hydrated).toContain("▸ finish_task t-1, t-2 done ok");
		expect(hydrated, "no Chinese list separator may leak into an en summary").not.toContain("、");

		h.toolStart("finish_task", BATCH_ARGS);
		const live = h.snapshot();
		expect(live.currentTool).toBe("finish_task t-1, t-2 done ok");
		expect(live.recent.join("\n")).toContain("▸ finish_task t-1, t-2 done ok");
	} finally {
		await h.shutdown();
	}
});

it("hot-switching config.language via /steward settings re-syncs the feed for later closed-view tool summaries", async () => {
	const h = harness("zh");
	try {
		await h.runCommand("status");
		h.toolStart("finish_task", BATCH_ARGS);
		expect(h.snapshot().currentTool).toBe("finish_task t-1、t-2 done ok");

		await h.runCommand("settings set language en");
		h.toolStart("finish_task", BATCH_ARGS);
		expect(h.snapshot().currentTool).toBe("finish_task t-1, t-2 done ok");
		expect(h.snapshot().recent.join("\n")).toContain("▸ finish_task t-1, t-2 done ok");

		await h.runCommand("settings set language zh");
		h.toolStart("finish_task", BATCH_ARGS);
		expect(h.snapshot().currentTool).toBe("finish_task t-1、t-2 done ok");
	} finally {
		await h.shutdown();
	}
});
