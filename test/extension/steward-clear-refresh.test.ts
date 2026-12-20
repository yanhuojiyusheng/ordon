import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import install from "../../src/extension/steward.js";
import { hireMembers, saveTeam } from "../../src/team/team.js";
import { freshProject } from "../helpers/fixture.js";

type Handler = (...args: unknown[]) => unknown;
const asApi = (api: object): ExtensionAPI => api as unknown as ExtensionAPI;
const asCtx = (ctx: object): ExtensionContext => ctx as unknown as ExtensionContext;
const hook = (handlers: Map<string, Handler>, name: string): Handler => handlers.get(name) ?? (() => undefined);

it("real extension hooks: bare /steward clearing the task immediately re-anchors [STEWARD ACTIVE] once without duplicating the block", async () => {
	const handlers = new Map<string, Handler>();
	const branch: unknown[] = [];
	const fakePi = {
		on: (name: string, fn: Handler) => handlers.set(name, fn),
		registerCommand: (name: string, def: { handler: Handler }) => handlers.set(`cmd:${name}`, def.handler),
		registerTool: (def: { name: string } & Record<string, unknown>) => handlers.set(`tool:${def.name}`, def as unknown as Handler),
		appendEntry: (customType: string, data: unknown) => branch.push({ type: "custom", customType, data }),
		sendMessage: () => {},
		sendUserMessage: () => {},
		getCommands: () => [],
	};
	install(asApi(fakePi));
	const { dir, paths, team } = freshProject("clear-refresh");
	hireMembers(team, paths, [{ name: "w1", codename: "Alex", role: "worker", department: "docs" }]);
	saveTeam(paths, team);
	const ctx = asCtx({
		cwd: dir,
		hasUI: false,
		mode: "tui",
		ui: {
			confirm: async () => true,
			notify: () => {},
			input: async () => undefined,
			setStatus: () => {},
			setWidget: () => {},
			setFooter: () => {},
			getEditorComponent: () => undefined,
			setEditorComponent: () => {},
			theme: { fg: (_c: string, t: string) => t, bold: (t: string) => t },
		},
		sessionManager: { getBranch: () => branch, getSessionId: () => "sess-clear-refresh", getEntries: () => branch },
	});
	// Real injection point: what `context_with_system` returns is exactly the dynamic state block boss sees next round.
	const stateSnapshot = async (): Promise<{ blocks: string[] }> => {
		const applied = (await hook(handlers, "context_with_system")({ messages: [{ role: "user", content: "continue" }] }, ctx)) as
			| { messages?: Array<{ content?: unknown }> }
			| undefined;
		const blocks = (applied?.messages ?? [])
			.map((m) => (typeof m.content === "string" ? m.content : ""))
			.filter((content) => content.includes("[STEWARD ACTIVE"));
		return { blocks };
	};
	try {
		await hook(handlers, "session_start")({ type: "session_start", reason: "startup" }, ctx);
		await hook(handlers, "cmd:steward")("start refactor login", ctx);
		const before = await stateSnapshot();
		expect(before.blocks.length, `the active task must render exactly one state block: ${JSON.stringify(before.blocks)}`).toBe(1);
		expect(before.blocks[0]?.includes("refactor login"), `the state block must carry the active task: ${before.blocks[0] ?? ""}`).toBeTruthy();

		// Bare /steward clears the current task; the next round must already show the cleared block instead of the frozen old one.
		await hook(handlers, "cmd:steward")("", ctx);
		const after = await stateSnapshot();
		expect(after.blocks.length, `clearing must re-anchor to exactly one state block (no duplicate): ${JSON.stringify(after.blocks)}`).toBe(1);
		const cleared = after.blocks[0] ?? "";
		expect(!cleared.includes("refactor login"), `the cleared task must disappear immediately after bare /steward: ${cleared}`).toBeTruthy();
		expect(cleared.includes("[STEWARD ACTIVE") && cleared.includes("Alex"), `the re-anchored block must still show the roster: ${cleared}`).toBeTruthy();

		// Repeated rounds after the refresh keep the single frozen block in place and never append a second copy.
		const replay = await stateSnapshot();
		expect(replay.blocks.length, `replaying the refreshed block must not duplicate it: ${JSON.stringify(replay.blocks)}`).toBe(1);
	} finally {
		await hook(handlers, "session_shutdown")({ type: "session_shutdown" }, ctx);
	}
});
