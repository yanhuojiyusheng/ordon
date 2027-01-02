import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import ordonExtension from "../../src/index.ts";
import { freshProject } from "../helpers/fixture.ts";

type EventHandler = (event: unknown, ctx: unknown) => unknown;
type CommandHandler = (args: string, ctx: unknown) => Promise<void>;

interface FakePiHarness {
	pi: ExtensionAPI;
	registeredTools: ToolDefinition[];
	getActive: () => string[];
	setActiveRaw: (names: string[]) => void;
	setActiveCalls: () => number;
	timeline: string[];
	emit: (eventName: string, event: unknown, ctx: unknown) => Promise<unknown>;
	runOrdon: (args: string, ctx: unknown) => Promise<void>;
}

function createFakePi(initialActive: readonly string[] = ["read", "bash", "edit", "write"], includeCodemode = true): FakePiHarness {
	const handlers = new Map<string, EventHandler[]>();
	const commands = new Map<string, CommandHandler>();
	const registeredTools: ToolDefinition[] = [];
	const builtIns: Array<{ name: string; exposure?: string }> = [
		{ name: "read", exposure: "direct" },
		{ name: "bash", exposure: "direct" },
		{ name: "edit", exposure: "direct" },
		{ name: "write", exposure: "direct" },
		...(includeCodemode ? [{ name: "codemode", exposure: "model-only" }] : []),
	];
	let activeTools = [...initialActive];
	let setActiveCallCount = 0;
	const timeline: string[] = [];

	const pi = {
		on: (name: string, fn: EventHandler) => {
			const list = handlers.get(name) ?? [];
			list.push(fn);
			handlers.set(name, list);
		},
		registerCommand: (name: string, spec: { handler: CommandHandler }) => {
			commands.set(name, spec.handler);
		},
		registerTool: (tool: ToolDefinition) => {
			registeredTools.push(tool);
		},
		getAllTools: () => [
			...builtIns,
			...registeredTools.map((tool) => ({ name: tool.name, exposure: tool.exposure ?? "direct" })),
		],
		getActiveTools: () => [...activeTools],
		setActiveTools: (next: string[]) => {
			setActiveCallCount += 1;
			activeTools = [...next];
			timeline.push(`setActiveTools:${next.includes("create_wf")}:${next.includes("codemode")}`);
		},
		sendUserMessage: (text: string) => {
			timeline.push(`sendUserMessage:create_wf=${activeTools.includes("create_wf")}:codemode=${activeTools.includes("codemode")}:${text}`);
		},
		sendMessage: () => {},
		appendEntry: () => {},
		getCommands: () => [],
		getThinkingLevel: () => "medium",
		registerMessageRenderer: () => {},
		registerEventRenderer: () => {},
	} as unknown as ExtensionAPI;

	ordonExtension(pi);

	return {
		pi,
		registeredTools,
		getActive: () => [...activeTools],
		setActiveRaw: (names: string[]) => {
			activeTools = [...names];
		},
		setActiveCalls: () => setActiveCallCount,
		timeline,
		emit: async (eventName: string, event: unknown, ctx: unknown) => {
			let last: unknown;
			for (const fn of handlers.get(eventName) ?? []) {
				last = await fn(event, ctx);
			}
			return last;
		},
		runOrdon: async (args: string, ctx: unknown) => {
			const handler = commands.get("ordon");
			if (!handler) throw new Error("/ordon command was not registered");
			await handler(args, ctx);
		},
	};
}

function createFakeTuiCtx(cwd: string, sessionId = "sess-mode-gate") {
	const fakeTui = { requestRender: () => {} };
	const fakeTheme = { fg: (_c: string, text: string) => text, bold: (text: string) => text };
	const fakeKb = { matches: () => false };
	const notices: string[] = [];
	return {
		cwd,
		mode: "tui",
		hasUI: true,
		ui: {
			theme: fakeTheme,
			getEditorComponent: () => undefined,
			setEditorComponent: (factory: unknown) => {
				if (typeof factory === "function") {
					(factory as (tui: unknown, theme: unknown, kb: unknown) => unknown)(fakeTui, fakeTheme, fakeKb);
				}
			},
			setWidget: (_key: string, factory: unknown) => {
				if (typeof factory === "function") {
					(factory as (tui: unknown, theme: unknown) => unknown)(fakeTui, fakeTheme);
				}
			},
			notify: (text: string) => notices.push(text),
			confirm: async () => true,
		},
		sessionManager: {
			getSessionId: () => sessionId,
			getSessionFile: () => undefined,
			getEntries: () => [],
		},
		notices,
	};
}

describe("mode-gated boss tool activation", () => {
	it("registers all 17 Boss tools with defaultActive: false so plain Pi sessions stay completely untouched", async () => {
		const { dir } = freshProject("ordon-tools-default-inactive");
		const harness = createFakePi(["read", "bash", "edit", "write"]);
		const ctx = createFakeTuiCtx(dir);

		expect(harness.registeredTools.length).toBe(17);
		for (const tool of harness.registeredTools) {
			expect(tool.defaultActive, `${tool.name} must register with defaultActive: false`).toBe(false);
		}

		try {
			await harness.emit("session_start", { reason: "startup" }, ctx);
			await harness.emit("before_agent_start", { systemPromptOptions: { sections: {} } }, ctx);
			expect(harness.getActive()).toEqual(["read", "bash", "edit", "write"]);
			expect(harness.setActiveCalls()).toBe(0);
		} finally {
			await harness.emit("session_shutdown", { reason: "exit" }, ctx);
		}
	});

	it("defers stripping restored Ordon boss tools until before_agent_start so async MCP pending tools are never cleared at session_start", async () => {
		const { dir } = freshProject("ordon-tools-strip-restored");
		const harness = createFakePi(["read", "bash", "create_wf", "get_wf", "hire", "codemode"]);
		const ctx = createFakeTuiCtx(dir);

		try {
			await harness.emit("session_start", { reason: "startup" }, ctx);
			// Must NOT call setActiveTools during session_start outside Ordon mode (protects Pi's `_pendingToolNames`).
			expect(harness.setActiveCalls()).toBe(0);

			// Before Turn 1 starts outside Ordon mode, stale restored Ordon tools are stripped cleanly.
			await harness.emit("before_agent_start", { systemPromptOptions: { sections: {} } }, ctx);
			expect(harness.getActive()).toEqual(["read", "bash", "codemode"]);
			expect(harness.setActiveCalls()).toBe(1);
		} finally {
			await harness.emit("session_shutdown", { reason: "exit" }, ctx);
		}
	});

	it("activates all 17 Boss tools and codemode before Turn 1 on /ordon <task>, and restores cleanly on /ordon exit", async () => {
		const { dir } = freshProject("ordon-tools-enter-exit");
		const harness = createFakePi(["read", "bash", "edit", "write"]);
		const ctx = createFakeTuiCtx(dir);
		const bossNames = harness.registeredTools.map((tool) => tool.name);

		try {
			await harness.emit("session_start", { reason: "startup" }, ctx);
			await harness.runOrdon("audit the repository", ctx);

			// Must activate Boss tools + codemode BEFORE sendUserMessage runs for Turn 1.
			expect(harness.timeline[0]).toBe("setActiveTools:true:true");
			expect(harness.timeline[1]).toContain("sendUserMessage:create_wf=true:codemode=true:");

			const activeInMode = harness.getActive();
			for (const name of bossNames) {
				expect(activeInMode, `${name} must be active inside Ordon mode`).toContain(name);
			}
			expect(activeInMode).toContain("codemode");

			// Disabling codemode via /ordon settings keeps all 17 Boss tools active and revokes only codemode.
			await harness.runOrdon("settings set codemode false", ctx);
			const afterCodemodeOff = harness.getActive();
			for (const name of bossNames) {
				expect(afterCodemodeOff, `${name} must remain active when codemode is disabled`).toContain(name);
			}
			expect(afterCodemodeOff).not.toContain("codemode");

			// Exiting Ordon mode removes all 17 Boss tools and restores the exact pre-Ordon toolset.
			await harness.runOrdon("exit", ctx);
			expect(harness.getActive()).toEqual(["read", "bash", "edit", "write"]);
		} finally {
			await harness.emit("session_shutdown", { reason: "exit" }, ctx);
		}
	});

	it("preserves user-enabled codemode when exiting Ordon mode", async () => {
		const { dir } = freshProject("ordon-tools-preserve-user-codemode");
		const harness = createFakePi(["read", "bash", "codemode"]);
		const ctx = createFakeTuiCtx(dir);

		try {
			await harness.emit("session_start", { reason: "startup" }, ctx);
			await harness.runOrdon("attach", ctx);
			expect(harness.getActive()).toContain("create_wf");
			expect(harness.getActive()).toContain("codemode");

			await harness.runOrdon("exit", ctx);
			expect(harness.getActive()).toEqual(["read", "bash", "codemode"]);
		} finally {
			await harness.emit("session_shutdown", { reason: "exit" }, ctx);
		}
	});

	it("preserves codemode on exit when an MCP tool declares exposure: 'codemode' and never hijacks plain Pi API errors after /ordon exit", async () => {
		const { dir } = freshProject("ordon-tools-mcp-codemode-and-exit-errors");
		const harness = createFakePi(["read", "bash"]);
		// Register a codemode-exposed MCP tool in Pi's catalog before entering Ordon.
		harness.registeredTools.push({ name: "mcp__github__search", exposure: "codemode" } as never);
		const ctx = createFakeTuiCtx(dir);

		try {
			await harness.emit("session_start", { reason: "startup" }, ctx);
			await harness.runOrdon("attach", ctx);
			expect(harness.getActive()).toContain("codemode");

			await harness.runOrdon("exit", ctx);
			expect(harness.getActive()).toContain("codemode");
			expect(harness.getActive()).not.toContain("create_wf");

			// Outside Ordon mode, an assistant 402 error must NOT trigger Ordon's Boss retry or fault notice.
			const beforeTimeline = harness.timeline.length;
			await harness.emit(
				"message_end",
				{ message: { role: "assistant", stopReason: "error", errorMessage: "402 insufficient_balance" } },
				ctx,
			);
			await harness.emit("agent_settled", {}, ctx);
			expect(harness.timeline.length).toBe(beforeTimeline);
		} finally {
			await harness.emit("session_shutdown", { reason: "exit" }, ctx);
		}
	});
});
