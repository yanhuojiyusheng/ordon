/**
 * Real-wiring regressions for boss task titles reviving from session snapshots after `/ordon team clear|delete`.
 *
 * `writePlanEntry` used to stamp the session's current team unconditionally, so a clear/delete aimed at another team
 * (or at the current team after delete already switched to `default`) could not record a clear marker for the target
 * team. Those paths must write an explicit-target clear snapshot in the same `{ task: undefined }` format used by the
 * current-team clear, while leaving the active team's snapshot untouched.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import { readPlanEntry, writePlanEntry } from "../../src/extension/plan-entry.js";
import install from "../../src/extension/ordon.js";
import { ordonPaths } from "../../src/project/paths.js";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.js";
import { freshProject } from "../helpers/fixture.js";

type Handler = (...args: unknown[]) => unknown;
type PlanRecord = { version?: number; teamName?: string; task?: unknown; bossPlan?: unknown };

const asApi = (api: object): ExtensionAPI => api as unknown as ExtensionAPI;
const asCtx = (ctx: object): ExtensionContext => ctx as unknown as ExtensionContext;

function mount(tag: string, existingDir?: string) {
	const dir = existingDir ?? freshProject(tag).dir;
	const sm = SessionManager.inMemory(dir);
	const handlers = new Map<string, Handler>();
	const commands = new Map<string, { handler: Handler }>();
	const tools = new Map<string, { execute: Handler }>();
	const notices: string[] = [];
	const editorTrace: boolean[] = [];
	const pi = {
		on: (name: string, fn: Handler) => {
			handlers.set(name, fn);
		},
		registerCommand: (name: string, def: { handler: Handler }) => {
			commands.set(name, def);
		},
		registerTool: (def: { name: string; execute: Handler }) => {
			tools.set(def.name, def);
		},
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
			setEditorComponent: (component: unknown) => {
				editorTrace.push(typeof component === "function");
			},
			setTitle: () => {},
		},
		sessionManager: sm,
	};
	const run = async (args: string): Promise<void> => {
		await commands.get("ordon")?.handler(args, ctx);
	};
	const start = async (): Promise<void> => {
		await handlers.get("session_start")?.({ reason: "startup" }, ctx);
	};
	const getTaskText = async (): Promise<string> => {
		const res = (await tools.get("get_wf")?.execute("gt-1", {}, undefined, undefined, ctx)) as {
			content: Array<{ text: string }>;
		};
		return res.content.map((part) => part.text).join("\n");
	};
	const latestPlanRaw = (): PlanRecord | undefined => {
		const branch = sm.getBranch();
		for (let i = branch.length - 1; i >= 0; i--) {
			const entry = branch[i] as { type?: string; customType?: string; data?: unknown };
			if (entry.type === "custom" && entry.customType === "ordon-plan") return entry.data as PlanRecord;
		}
		return undefined;
	};
	const emit = async (name: string, event: unknown): Promise<unknown> => {
		return handlers.get(name)?.(event, ctx);
	};
	const finish = async (): Promise<void> => {
		await handlers.get("session_shutdown")?.({ reason: "exit" }, ctx);
	};
	return { dir, sm, ctx, pi, run, start, emit, getTaskText, latestPlanRaw, finish, notices, editorTrace };
}

function usageAssistant(amount = 100) {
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

it("team clear of a non-current team writes an explicit-target clear snapshot without clobbering the current team", async () => {
	const app = mount("team-clear-title-noncurrent");
	try {
		writePlanEntry(asApi(app.pi), { teamName: "alpha", task: "alpha old goal" });
		writePlanEntry(asApi(app.pi), { teamName: "default", task: "default goal" });
		await app.run("team create alpha --stay");
		await app.start();
		expect(await app.getTaskText(), "setup: the default team snapshot must restore its own task title").toContain(
			"default goal",
		);

		await app.run("team clear alpha");
		expect(app.notices.some((msg) => msg.includes("alpha")), `clear must report the alpha wipe: ${app.notices.join(" | ")}`).toBeTruthy();
		const raw = app.latestPlanRaw();
		expect(raw?.teamName, "clearing alpha must persist the explicit target team, not the current session team").toBe("alpha");
		expect(raw?.task, "clear must persist an explicit null task marker").toBeNull();
		expect(readPlanEntry(asCtx(app.ctx), "alpha")?.cleared).toBe(true);
		expect(
			readPlanEntry(asCtx(app.ctx), "default")?.task,
			"clearing alpha must not add a default clear marker",
		).toBe("default goal");

		// Recreate the wiped team and switch into it: the old title must not revive from the branch snapshot.
		await app.run("team create alpha --stay");
		await app.run("team use alpha");
		expect(
			await app.getTaskText(),
			"switching into a cleared team must not restore its old boss task title",
		).not.toContain("alpha old goal");
	} finally {
		await app.finish();
	}
});

it("team delete of a non-current team clears the deleted team's snapshot so a recreated team cannot revive the old title", async () => {
	const app = mount("team-delete-title-noncurrent");
	try {
		writePlanEntry(asApi(app.pi), { teamName: "alpha", task: "alpha to delete" });
		writePlanEntry(asApi(app.pi), { teamName: "default", task: "default stays" });
		await app.run("team create alpha --stay");
		await app.start();

		await app.run("team delete alpha");
		const raw = app.latestPlanRaw();
		expect(raw?.teamName, "deleting alpha must persist the explicit target team").toBe("alpha");
		expect(raw?.task, "delete must persist an explicit null task marker").toBeNull();
		expect(readPlanEntry(asCtx(app.ctx), "alpha")?.cleared).toBe(true);
		expect(readPlanEntry(asCtx(app.ctx), "default")?.task, "deleting alpha must leave default untouched").toBe(
			"default stays",
		);

		await app.run("team create alpha --stay");
		await app.run("team use alpha");
		expect(
			await app.getTaskText(),
			"a recreated team must not revive the deleted team's old boss task title",
		).not.toContain("alpha to delete");
	} finally {
		await app.finish();
	}
});

it("team delete of the current team clears that team's snapshot, not the default team it switched to", async () => {
	const app = mount("team-delete-title-current");
	try {
		writePlanEntry(asApi(app.pi), { teamName: "alpha", task: "alpha current goal" });
		writePlanEntry(asApi(app.pi), { teamName: "default", task: "default goal after switch" });
		await app.run("team create alpha --stay");
		await app.start();
		await app.run("team use alpha");
		expect(await app.getTaskText(), "setup: switching to alpha restores its snapshot title").toContain("alpha current goal");

		await app.run("team delete alpha");
		// Delete switches the session to default before cleaning up; the clear marker must still name the deleted team.
		const raw = app.latestPlanRaw();
		expect(raw?.teamName, "deleting the current team must write the clear marker for the deleted team").toBe("alpha");
		expect(raw?.task, "delete must persist an explicit null task marker").toBeNull();
		expect(readPlanEntry(asCtx(app.ctx), "alpha")?.cleared).toBe(true);
		expect(
			readPlanEntry(asCtx(app.ctx), "default")?.task,
			"the switch target's snapshot must stay intact",
		).toBe("default goal after switch");

		await app.run("team create alpha --stay");
		await app.run("team use alpha");
		expect(
			await app.getTaskText(),
			"a recreated team must not revive the deleted current team's old boss task title",
		).not.toContain("alpha current goal");
	} finally {
		await app.finish();
	}
});

it("team clear of the current team still clears its own snapshot (existing current-team behavior preserved)", async () => {
	const app = mount("team-clear-title-current");
	try {
		writePlanEntry(asApi(app.pi), { teamName: "default", task: "default old goal" });
		writePlanEntry(asApi(app.pi), { teamName: "alpha", task: "alpha untouched goal" });
		await app.run("team create alpha --stay");
		await app.start();
		expect(await app.getTaskText(), "setup: the current team snapshot restores its task title").toContain(
			"default old goal",
		);

		await app.run("team clear");
		const raw = app.latestPlanRaw();
		expect(raw?.teamName, "current-team clear must keep writing the current team's snapshot").toBe("default");
		expect(raw?.task).toBeNull();
		expect(readPlanEntry(asCtx(app.ctx), "default")?.cleared).toBe(true);
		expect(
			readPlanEntry(asCtx(app.ctx), "alpha")?.task,
			"clearing default must not clear another team's snapshot",
		).toBe("alpha untouched goal");

		await app.run("team use alpha");
		await app.run("team use default");
		expect(await app.getTaskText(), "clearing the current team must still clear its task title").not.toContain(
			"default old goal",
		);
	} finally {
		await app.finish();
	}
});

it("a stale in-mode extension session rebinds before tool_call gates use the old team's roster", async () => {
	const a = mount("stale-team-tool-a");
	const b = mount("stale-team-tool-b", a.dir);
	try {
		const defaultPaths = ordonPaths(a.dir, "default");
		const defaultTeam = loadTeam(defaultPaths);
		hireMembers(defaultTeam, defaultPaths, [
			{ name: "w1", codename: "Alex", role: "worker", department: "docs" },
		]);
		saveTeam(defaultPaths, defaultTeam);

		await a.start();
		await b.start();
		await a.run("team create beta");
		await a.run("start inspect the workspace");
		await b.run("team use default");
		const beta = ordonPaths(a.dir, "beta");
		expect(existsSync(beta.root), "setup: A is bound to beta").toBe(true);

		await b.run("team delete beta");
		expect(existsSync(beta.root), "setup: B deleted beta").toBe(false);

		const verdict = await a.emit("tool_call", {
			toolName: "write",
			input: { path: join(a.dir, "note.txt"), content: "hello" },
		});
		expect(
			verdict,
			"the stale empty-beta gate must not block after rebinding to the non-empty default team",
		).toBeUndefined();
		expect(existsSync(beta.root), "tool_call must not recreate the deleted team directory").toBe(false);
	} finally {
		await a.finish();
		await b.finish();
	}
});

it("a stale extension session detects a same-name team recreated after delete", async () => {
	const a = mount("recreated-team-write-a");
	const b = mount("recreated-team-write-b", a.dir);
	try {
		await a.start();
		await b.start();
		await a.run("team create beta");
		await b.run("team use default");
		const beta = ordonPaths(a.dir, "beta");
		const defaultTeam = ordonPaths(a.dir, "default");
		expect(existsSync(beta.root), "setup: A created beta").toBe(true);

		await b.run("team delete beta");
		expect(existsSync(beta.root), "setup: B deleted beta before recreating").toBe(false);
		await b.run("team create beta --stay");
		expect(existsSync(beta.root), "setup: B recreated beta under the same name").toBe(true);
		expect(existsSync(beta.team), "setup: fresh team has no roster file before the stale instance runs").toBe(false);

		const assistant = {
			role: "assistant" as const,
			content: [{ type: "text" as const, text: "used 100 tokens" }],
			api: "anthropic-messages",
			provider: "test",
			model: "test-model",
			usage: {
				input: 100,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 100,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop" as const,
			timestamp: Date.now(),
		};
		a.sm.appendMessage(assistant);
		await a.emit("message_end", { message: assistant });
		expect(existsSync(beta.team), "the stale instance must not write into the recreated same-name team").toBe(false);
		expect(loadTeam(defaultTeam).bossUsage?.total, "the usage hook must book onto the rebinding default team").toBe(100);
	} finally {
		await a.finish();
		await b.finish();
	}
});

it("a stale extension session cannot write back or recreate a team deleted by another session", async () => {
	const a = mount("stale-team-write-a");
	const b = mount("stale-team-write-b", a.dir);
	try {
		await a.start();
		await b.start();
		await a.run("team create beta");
		await b.run("team use default");
		const beta = ordonPaths(a.dir, "beta");
		const defaultTeam = ordonPaths(a.dir, "default");
		expect(existsSync(beta.root), "setup: A created beta").toBe(true);

		await b.run("team delete beta");
		expect(existsSync(beta.root), "setup: B deleted beta").toBe(false);

		const assistant = {
			role: "assistant" as const,
			content: [{ type: "text" as const, text: "used 100 tokens" }],
			api: "anthropic-messages",
			provider: "test",
			model: "test-model",
			usage: {
				input: 100,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 100,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop" as const,
			timestamp: Date.now(),
		};
		a.sm.appendMessage(assistant);
		await a.emit("message_end", { message: assistant });
		expect(existsSync(beta.root), "the stale instance must not recreate the deleted team directory from a usage hook").toBe(false);
		expect(loadTeam(defaultTeam).bossUsage?.total, "the usage hook must book onto the rebinding default team").toBe(100);

		await a.run("team list");
		await a.run("team use default");
		expect(
			a.notices.some((msg) => msg.includes('Already on team "default"')),
			`A must see itself on default: ${a.notices.join(" | ")}`,
		).toBe(true);

		await a.run("cost --plain");
		expect(existsSync(beta.root), "the stale instance must not recreate the deleted team directory").toBe(false);
		expect(loadTeam(defaultTeam).bossUsage?.total, "the usage must be booked onto the rebinding default team").toBe(100);
	} finally {
		await a.finish();
		await b.finish();
	}
});

it("normal roster revision growth does not rebind a live session", async () => {
	const a = mount("revision-growth-a");
	const b = mount("revision-growth-b", a.dir);
	try {
		await a.start();
		await b.start();
		await a.run("team create beta");
		await b.run("team use beta");
		const beta = ordonPaths(a.dir, "beta");
		const grown = loadTeam(beta);
		hireMembers(grown, beta, [{ name: "w2", codename: "Bea", role: "worker", department: "" }]);
		saveTeam(beta, grown);

		const assistant = usageAssistant();
		a.sm.appendMessage(assistant);
		await a.emit("message_end", { message: assistant });
		expect(
			a.notices.some((msg) => /removed or replaced/.test(msg)),
			`normal revision growth must not look stale: ${a.notices.join(" | ")}`,
		).toBe(false);
		expect(loadTeam(beta).bossUsage?.total, "usage stays on the bound beta team").toBe(100);
		expect(loadTeam(ordonPaths(a.dir, "default")).bossUsage?.total ?? 0, "default stays untouched").toBe(0);
	} finally {
		await a.finish();
		await b.finish();
	}
});

it("default team clear/recreate is detected through the roster watermark and preserves in-mode", async () => {
	const a = mount("default-wipe-a");
	const b = mount("default-wipe-b", a.dir);
	try {
		const defaultPaths = ordonPaths(a.dir, "default");
		const seeded = loadTeam(defaultPaths);
		hireMembers(seeded, defaultPaths, [{ name: "old", codename: "Old", role: "worker", department: "" }]);
		saveTeam(defaultPaths, seeded);
		await a.start();
		await b.start();
		await a.run("start inspect the default team");
		expect(a.editorTrace.at(-1), "setup: A is in ordon mode").toBe(true);

		await b.run("team clear --force");
		expect(existsSync(defaultPaths.team), "setup: B wiped the default roster").toBe(false);

		const assistant = usageAssistant();
		a.sm.appendMessage(assistant);
		await a.emit("message_end", { message: assistant });
		const fresh = loadTeam(defaultPaths);
		expect(fresh.members.old, "the stale session must not resurrect wiped members").toBeUndefined();
		expect(fresh.bossUsage?.total, "usage books onto the freshly rebound default team").toBe(100);
		expect(
			a.notices.some((msg) => /removed or replaced/.test(msg)),
			`rebind must notify the user: ${a.notices.join(" | ")}`,
		).toBe(true);
		expect(a.editorTrace.at(-1), "rebind must restore ordon mode").toBe(true);
		const verdict = await a.emit("tool_call", {
			toolName: "write",
			input: { path: join(a.dir, "draft.txt"), content: "x" },
		});
		expect(verdict, "the restored in-mode UI must keep the fresh empty team draft write gate").toBeDefined();
	} finally {
		await a.finish();
		await b.finish();
	}
});

it("switchTeam after a stale deletion preserves in-mode through the target switch", async () => {
	const a = mount("switch-stale-a");
	const b = mount("switch-stale-b", a.dir);
	try {
		await a.start();
		await b.start();
		await a.run("team create beta");
		await b.run("team use default");
		await a.run("start inspect beta");
		expect(a.editorTrace.at(-1), "setup: A is in ordon mode on beta").toBe(true);

		await b.run("team create gamma --stay");
		await b.run("team delete beta");
		const beta = ordonPaths(a.dir, "beta");
		const gamma = ordonPaths(a.dir, "gamma");
		expect(existsSync(beta.root), "setup: B deleted beta").toBe(false);

		await a.run("team use gamma");
		expect(
			a.notices.some((msg) => msg.includes('Switched to team "gamma"')),
			`switch must succeed after stale rebind: ${a.notices.join(" | ")}`,
		).toBe(true);
		expect(a.editorTrace.at(-1), "ordon mode must stay active after the switch").toBe(true);
		const assistant = usageAssistant();
		a.sm.appendMessage(assistant);
		await a.emit("message_end", { message: assistant });
		expect(loadTeam(gamma).bossUsage?.total, "usage books onto the switch target").toBe(100);
		expect(existsSync(beta.root), "the stale beta directory must stay deleted").toBe(false);
	} finally {
		await a.finish();
		await b.finish();
	}
});

it("reload handoff discards interrupted-task recovery when the team identity changed under the same name", async () => {
	const a = mount("reload-identity-a");
	const b = mount("reload-identity-b", a.dir);
	try {
		await a.start();
		await b.start();
		await a.run("team create beta");
		await b.run("team use default");
		await a.run("start inspect beta");
		await a.emit("session_shutdown", { reason: "reload" });

		await b.run("team delete beta");
		await b.run("team create beta --stay");
		const beta = ordonPaths(a.dir, "beta");
		const defaultTeam = ordonPaths(a.dir, "default");
		expect(existsSync(beta.team), "setup: fresh beta has no roster before reload").toBe(false);

		await a.emit("session_start", { reason: "reload" });
		const assistant = usageAssistant();
		a.sm.appendMessage(assistant);
		await a.emit("message_end", { message: assistant });
		expect(loadTeam(defaultTeam).bossUsage?.total, "stale handoff recovery binds the active default team").toBe(100);
		expect(existsSync(beta.team), "the recreated beta must not receive old handoff state").toBe(false);
		expect(
			a.notices.some((msg) => /changed while the session was reloading/.test(msg)),
			`stale handoff must notify the user: ${a.notices.join(" | ")}`,
		).toBe(true);
		expect(a.editorTrace.at(-1), "in-mode is restored even when the stale handoff is discarded").toBe(true);
	} finally {
		await a.finish();
		await b.finish();
	}
});

it("reload after another session deletes the active team restores in-mode and warns", async () => {
	const a = mount("reload-deleted-a");
	const b = mount("reload-deleted-b", a.dir);
	try {
		await a.start();
		await b.start();
		await a.run("team create beta");
		await b.run("team use default");
		await a.run("start inspect beta");
		expect(a.editorTrace.at(-1), "setup: A is in ordon mode on beta").toBe(true);

		const beta = ordonPaths(a.dir, "beta");
		const defaultTeam = ordonPaths(a.dir, "default");
		await b.run("team delete beta");
		expect(existsSync(beta.root), "setup: B deleted beta").toBe(false);

		await a.emit("session_shutdown", { reason: "reload" });
		expect(existsSync(beta.root), "stale shutdown must not write into the deleted beta").toBe(false);
		a.editorTrace.length = 0;
		await a.emit("session_start", { reason: "reload" });

		expect(a.editorTrace.at(-1), "in-mode is restored after reloading a deleted team").toBe(true);
		expect(
			a.notices.some((msg) => /removed or replaced/.test(msg) && msg.includes("beta")),
			`reload after deletion must notify the user: ${a.notices.join(" | ")}`,
		).toBe(true);
		const assistant = usageAssistant();
		a.sm.appendMessage(assistant);
		await a.emit("message_end", { message: assistant });
		expect(loadTeam(defaultTeam).bossUsage?.total, "usage books onto the rebound default team").toBe(100);
		expect(existsSync(beta.root), "reload must not resurrect the deleted beta team").toBe(false);
	} finally {
		await a.finish();
		await b.finish();
	}
});

it("reload after another session clears default restores in-mode and warns", async () => {
	const a = mount("reload-default-clear-a");
	const b = mount("reload-default-clear-b", a.dir);
	try {
		const defaultPaths = ordonPaths(a.dir, "default");
		const seeded = loadTeam(defaultPaths);
		hireMembers(seeded, defaultPaths, [{ name: "old", codename: "Old", role: "worker", department: "" }]);
		saveTeam(defaultPaths, seeded);
		await a.start();
		await b.start();
		await a.run("start inspect the default team");
		expect(a.editorTrace.at(-1), "setup: A is in ordon mode on default").toBe(true);

		await b.run("team clear --force");
		expect(existsSync(defaultPaths.team), "setup: B wiped the default roster").toBe(false);

		await a.emit("session_shutdown", { reason: "reload" });
		expect(existsSync(defaultPaths.team), "stale shutdown must not persist the wiped default team").toBe(false);
		a.editorTrace.length = 0;
		await a.emit("session_start", { reason: "reload" });

		expect(a.editorTrace.at(-1), "in-mode is restored after reloading a cleared default team").toBe(true);
		expect(
			a.notices.some((msg) => /removed or replaced/.test(msg) && msg.includes("default")),
			`reload after default clear must notify the user: ${a.notices.join(" | ")}`,
		).toBe(true);
		expect(loadTeam(defaultPaths).members.old, "reload must not resurrect wiped default members").toBeUndefined();
		const assistant = usageAssistant();
		a.sm.appendMessage(assistant);
		await a.emit("message_end", { message: assistant });
		expect(loadTeam(defaultPaths).bossUsage?.total, "usage books onto the fresh default team").toBe(100);
	} finally {
		await a.finish();
		await b.finish();
	}
});
