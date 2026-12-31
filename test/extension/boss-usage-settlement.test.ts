/**
 * Real-order Boss usage settlement regressions.
 *
 * Pi emits the extension `message_end` event BEFORE `sessionManager.appendMessage` persists the message
 * (`agent-session.js`), so the just-finished message is not yet in `getEntries()` when the handler runs.
 * The handler must settle it immediately via the shared usage cache without double-counting it once Pi appends it,
 * and `session_shutdown` must settle any usage that never reached `message_end`.
 */

import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import install from "../../src/extension/ordon.js";
import { ordonPaths } from "../../src/project/paths.js";
import { loadTeam } from "../../src/team/team.js";
import { freshProject } from "../helpers/fixture.js";

type Handler = (...args: unknown[]) => unknown;

function mount(tag: string) {
	const { dir } = freshProject(tag);
	const sm = SessionManager.inMemory(dir);
	const handlers = new Map<string, Handler>();
	const commands = new Map<string, { handler: Handler }>();
	const notices: string[] = [];
	const pi = {
		on: (name: string, fn: Handler) => {
			handlers.set(name, fn);
		},
		registerCommand: (name: string, def: { handler: Handler }) => {
			commands.set(name, def);
		},
		registerTool: () => {},
		appendEntry: (customType: string, data?: unknown) => {
			sm.appendCustomEntry(customType, data);
		},
		sendUserMessage: () => {},
		setActiveTools: () => {},
		getActiveTools: () => [],
		getCommands: () => [],
	};
	install(pi as unknown as Parameters<typeof install>[0]);
	const ctx = {
		cwd: dir,
		mode: "tui",
		hasUI: true,
		ui: {
			notify: (msg: string) => {
				notices.push(msg);
			},
			confirm: async () => true,
			setStatus: () => {},
			setWidget: () => {},
			setFooter: () => {},
			getEditorComponent: () => undefined,
			setEditorComponent: () => {},
			setTitle: () => {},
		},
		sessionManager: sm,
	} as unknown as ExtensionContext;
	const defaultPaths = ordonPaths(dir, "default");
	const run = async (args: string): Promise<void> => {
		await commands.get("ordon")?.handler(args, ctx);
	};
	const start = async (): Promise<void> => {
		await handlers.get("session_start")?.({ reason: "startup" }, ctx);
		// A cold session_start only binds the runtime when paused work/buffers exist; a user command lazily creates it.
		await run("team list");
	};
	const emit = async (name: string, event: unknown): Promise<unknown> => {
		return handlers.get(name)?.(event, ctx);
	};
	const finish = async (): Promise<void> => {
		await handlers.get("session_shutdown")?.({ reason: "exit" }, ctx);
	};
	const bossTotal = (): number => loadTeam(defaultPaths).bossUsage?.total ?? 0;
	return { dir, sm, defaultPaths, run, start, emit, finish, notices, bossTotal };
}

function usageAssistant(amount: number) {
	return {
		role: "assistant" as const,
		content: [{ type: "text" as const, text: `used ${amount} tokens` }],
		api: "anthropic-messages",
		provider: "test",
		model: "test-model",
		usage: {
			input: amount,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: amount,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop" as const,
		timestamp: Date.now(),
	};
}

it("message_end settles the ended message before Pi persists it, and persisting it does not double-count", async () => {
	const app = mount("usage-real-order");
	await app.start();
	const first = usageAssistant(100);
	expect(app.sm.getEntries().length, "setup: entries do not contain the message before emit").toBe(0);

	await app.emit("message_end", { message: first });
	expect(app.bossTotal(), "the just-ended message is settled immediately at message_end").toBe(100);

	// Pi persists the message right after the extension event; the next render/cost call must reuse it, not re-add it.
	app.sm.appendMessage(first);
	await app.run("cost --plain");
	expect(app.bossTotal(), "persisting the same message must not book it again").toBe(100);
	expect(app.notices.some((line) => /\b100 tok\b/.test(line)), `cost must report 100 boss tokens: ${app.notices.join(" | ")}`).toBe(true);
	expect(app.notices.some((line) => /\b200 tok\b/.test(line)), "cost must not show a doubled boss total").toBe(false);
	await app.finish();
});

it("consecutive real-order messages accumulate without double-counting and are idempotent once persisted", async () => {
	const app = mount("usage-consecutive");
	await app.start();
	const first = usageAssistant(100);
	await app.emit("message_end", { message: first });
	expect(app.bossTotal(), "first message settles immediately").toBe(100);
	app.sm.appendMessage(first);

	const second = usageAssistant(250);
	expect(app.sm.getEntries().length, "entries only contain the previous message when the next message_end fires").toBe(1);
	await app.emit("message_end", { message: second });
	expect(app.bossTotal(), "second message adds its own usage on top of the cached entries").toBe(350);
	app.sm.appendMessage(second);

	const third = usageAssistant(50);
	await app.emit("message_end", { message: third });
	expect(app.bossTotal(), "third message continues the same delta chain").toBe(400);
	app.sm.appendMessage(third);

	// A repeated event for an already-persisted message must not book it again.
	await app.emit("message_end", { message: third });
	expect(app.bossTotal(), "a duplicate message_end for a persisted message is a no-op").toBe(400);

	await app.run("cost --plain");
	expect(app.bossTotal(), "the cost command stays consistent with the settled total").toBe(400);
	expect(app.notices.some((line) => /\b400 tok\b/.test(line)), `cost must report 400 boss tokens: ${app.notices.join(" | ")}`).toBe(true);
	await app.finish();
});

it("message_end does not double-count when getEntries returns a fresh, value-equivalent copy of the persisted turn", async () => {
	const app = mount("usage-rehydrated-copy");
	await app.start();
	const stored = usageAssistant(100);
	app.sm.appendMessage(stored);
	const originalGetEntries = app.sm.getEntries.bind(app.sm);
	// Simulate a session manager (or test double) that rehydrates entries into new objects on every read.
	(app.sm as unknown as { getEntries: () => unknown[] }).getEntries = () => JSON.parse(JSON.stringify(originalGetEntries())) as unknown[];
	const emitted = JSON.parse(JSON.stringify(stored)) as typeof stored;
	await app.emit("message_end", { message: emitted });
	expect(app.bossTotal(), "value-equivalent entries must be recognized as already persisted").toBe(100);
	await app.finish();
});

it("the /ordon cost text path reads usage through the shared cache and stays stable across repeated calls", async () => {
	const app = mount("usage-cost-cache");
	await app.start();
	const first = usageAssistant(120);
	app.sm.appendMessage(first);
	await app.run("cost --plain");
	expect(app.bossTotal(), "cost settles appended entries through the cached snapshot").toBe(120);
	await app.run("cost --plain");
	expect(app.bossTotal(), "repeated cost calls reuse the cached snapshot without double-counting").toBe(120);

	const second = usageAssistant(80);
	app.sm.appendMessage(second);
	await app.run("cost --plain");
	expect(app.bossTotal(), "a newly appended message is picked up by the next cost call").toBe(200);
	expect(app.notices.some((line) => /\b200 tok\b/.test(line)), `cost must report 200 boss tokens: ${app.notices.join(" | ")}`).toBe(true);
	await app.finish();
});

it("session_shutdown settles usage that never reached message_end (e.g. aborted turn or reload mid-stream)", async () => {
	const app = mount("usage-shutdown-settle");
	await app.start();
	const first = usageAssistant(100);
	await app.emit("message_end", { message: first });
	app.sm.appendMessage(first);
	const aborted = usageAssistant(40);
	app.sm.appendMessage(aborted);
	expect(app.bossTotal(), "setup: the second message was persisted without a message_end event").toBe(100);

	await app.finish();
	expect(app.bossTotal(), "shutdown performs a final settlement for the unbooked message").toBe(140);
});

it("session_shutdown after the final real-order message_end does not double-count", async () => {
	const app = mount("usage-shutdown-idempotent");
	await app.start();
	const last = usageAssistant(75);
	await app.emit("message_end", { message: last });
	expect(app.bossTotal(), "message_end already settled the last message").toBe(75);
	app.sm.appendMessage(last);
	await app.finish();
	expect(app.bossTotal(), "shutdown reuses the existing watermark and books nothing twice").toBe(75);
});
