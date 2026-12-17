/**
 * Real-wiring regressions for boss task titles reviving from session snapshots after `/steward team clear|delete`.
 *
 * `writePlanEntry` used to stamp the session's current team unconditionally, so a clear/delete aimed at another team
 * (or at the current team after delete already switched to `default`) could not record a clear marker for the target
 * team. Those paths must write an explicit-target clear snapshot in the same `{ task: undefined }` format used by the
 * current-team clear, while leaving the active team's snapshot untouched.
 */

import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import { readPlanEntry, writePlanEntry } from "../../src/extension/plan-entry.js";
import install from "../../src/extension/steward.js";
import { freshProject } from "../helpers/fixture.js";

type Handler = (...args: unknown[]) => unknown;
type PlanRecord = { version?: number; teamName?: string; task?: unknown; bossPlan?: unknown };

const asApi = (api: object): ExtensionAPI => api as unknown as ExtensionAPI;
const asCtx = (ctx: object): ExtensionContext => ctx as unknown as ExtensionContext;

function mount(tag: string) {
	const { dir } = freshProject(tag);
	const sm = SessionManager.inMemory(dir);
	const handlers = new Map<string, Handler>();
	const commands = new Map<string, { handler: Handler }>();
	const tools = new Map<string, { execute: Handler }>();
	const notices: string[] = [];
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
		hasUI: true,
		ui: {
			notify: (msg: string) => {
				notices.push(msg);
			},
			confirm: async () => true,
			setStatus: () => {},
			setWidget: () => {},
			setFooter: () => {},
			setEditorComponent: () => {},
			setTitle: () => {},
		},
		sessionManager: sm,
	};
	const run = async (args: string): Promise<void> => {
		await commands.get("steward")?.handler(args, ctx);
	};
	const start = async (): Promise<void> => {
		await handlers.get("session_start")?.({ reason: "startup" }, ctx);
	};
	const getTaskText = async (): Promise<string> => {
		const res = (await tools.get("get_task")?.execute("gt-1", {}, undefined, undefined, ctx)) as {
			content: Array<{ text: string }>;
		};
		return res.content.map((part) => part.text).join("\n");
	};
	const latestPlanRaw = (): PlanRecord | undefined => {
		const branch = sm.getBranch();
		for (let i = branch.length - 1; i >= 0; i--) {
			const entry = branch[i] as { type?: string; customType?: string; data?: unknown };
			if (entry.type === "custom" && entry.customType === "steward-plan") return entry.data as PlanRecord;
		}
		return undefined;
	};
	const finish = async (): Promise<void> => {
		await handlers.get("session_shutdown")?.({ reason: "exit" }, ctx);
	};
	return { dir, sm, ctx, pi, run, start, getTaskText, latestPlanRaw, finish, notices };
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
