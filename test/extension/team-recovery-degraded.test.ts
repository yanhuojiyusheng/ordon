/**
 * Recovery lanes for unreadable team state.
 *
 * Two failures used to make recovery impossible: one corrupt team broke `/steward team list` for every team, and a corrupt roster/config made the
 * `/steward` handler throw before it could dispatch `team delete|use|clear` — the very commands that fix the broken state. These cases pin the
 * tolerant listing and the recovery-class allowlist (the degraded runtime itself is exercised for real: empty roster, no roster/config read).
 */

import { describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleTeamCommand } from "../../src/extension/commands.js";
import stewardExtension, { isRecoveryTeamCommand } from "../../src/extension/steward.js";
import { stewardPaths } from "../../src/project/paths.js";
import { saveApproval } from "../../src/team/approval.js";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.js";
import { StewardRuntime } from "../../src/workflow/runtime.js";
import { makeCmdDeps } from "./helpers/make-command-deps.js";

/** Create a team directory with a valid empty roster. */
function validTeam(dir: string, name: string): ReturnType<typeof stewardPaths> {
	const paths = stewardPaths(dir, name);
	mkdirSync(paths.root, { recursive: true });
	saveTeam(paths, loadTeam(paths));
	return paths;
}

describe("corrupt-state recovery: one broken team never sinks the list and recovery subcommands stay reachable", () => {
	it("team list keeps listing the healthy teams and marks the broken ones with `!` plus the reason", async () => {
		const dir = mkdtempSync(join(tmpdir(), "steward-recovery-list-"));
		try {
			validTeam(dir, "alpha");
			const brokenJson = validTeam(dir, "brokenjson");
			writeFileSync(brokenJson.team, '{"version": 1, "members": ', "utf8");
			const brokenLedger = validTeam(dir, "brokenledger");
			writeFileSync(brokenLedger.tasks, "{ not json", "utf8");
			const { deps, calls } = makeCmdDeps(dir);

			await handleTeamCommand([], deps);

			const text = calls.notify.join("\n");
			expect(text).toContain("alpha");
			expect(text, "a healthy team must keep its normal row").toContain("alpha  (0 人 · 暂无日志)");
			expect(text, "the corrupt roster must be listed, not swallowed").toContain("brokenjson  (! 状态无法读取:");
			expect(text, "the corrupt task ledger must be listed, not swallowed").toContain("brokenledger  (! 状态无法读取:");
			expect(text.match(/状态无法读取/g)?.length, `both broken teams carry a reason: ${text}`).toBe(2);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("recovery-class allowlist covers only the team-level recovery subcommands; everything else stays fail-closed", () => {
		expect(isRecoveryTeamCommand("team")).toBe(true);
		expect(isRecoveryTeamCommand("team list")).toBe(true);
		expect(isRecoveryTeamCommand("team ls")).toBe(true);
		expect(isRecoveryTeamCommand("team use alpha")).toBe(true);
		expect(isRecoveryTeamCommand("team switch alpha")).toBe(true);
		expect(isRecoveryTeamCommand("team delete alpha")).toBe(true);
		expect(isRecoveryTeamCommand("team clear alpha --force")).toBe(true);
		expect(isRecoveryTeamCommand("wipe")).toBe(true);
		expect(isRecoveryTeamCommand("wipe alpha --force")).toBe(true);
		expect(isRecoveryTeamCommand("reset")).toBe(true);
		expect(isRecoveryTeamCommand("reset default --force")).toBe(true);
		expect(isRecoveryTeamCommand("team create alpha")).toBe(false);
		expect(isRecoveryTeamCommand("wipeout")).toBe(false);
		expect(isRecoveryTeamCommand("status")).toBe(false);
		expect(isRecoveryTeamCommand("fix the build")).toBe(false);
		expect(isRecoveryTeamCommand("team hire someone")).toBe(false);
	});

	it("the top-level wipe/reset aliases reach the recovery lane on a corrupt roster and keep the confirm flow", async () => {
		const dir = mkdtempSync(join(tmpdir(), "steward-recovery-wipe-alias-"));
		const broken = validTeam(dir, "default");
		writeFileSync(broken.team, "{ broken roster", "utf8");

		let commandHandler: ((args: string, ctx: unknown) => Promise<void>) | undefined;
		let shutdownHandler: ((event: unknown, ctx: unknown) => Promise<void>) | undefined;
		const pi = {
			on: (event: string, fn: (event: unknown, ctx: unknown) => Promise<void>) => {
				if (event === "session_shutdown") shutdownHandler = fn;
			},
			registerCommand: (name: string, def: { handler: (args: string, ctx: unknown) => Promise<void> }) => {
				if (name === "steward") commandHandler = def.handler;
			},
			registerTool: () => {},
			registerShortcut: () => {},
			registerFlag: () => {},
			getActiveTools: () => [],
			setActiveTools: () => {},
			appendEntry: () => {},
			sendMessage: () => {},
			sendUserMessage: () => {},
		};
		stewardExtension(pi as never);

		const notifications: string[] = [];
		let confirmed = false;
		let confirmCalls = 0;
		const ctx = {
			cwd: dir,
			hasUI: true,
			mode: "tui",
			isIdle: () => true,
			sessionManager: { getSessionFile: () => join(dir, "boss.jsonl"), getSessionId: () => "sess-recovery-wipe", getBranch: () => [] },
			ui: {
				theme: { fg: (_c: string, s: string) => s, bold: (s: string) => s },
				notify: (text: string) => notifications.push(text),
				confirm: async () => {
					confirmCalls += 1;
					return confirmed;
				},
				getEditorComponent: () => undefined,
				setEditorComponent: () => {},
				setWidget: () => {},
				setFooter: () => {},
				setStatus: () => {},
				setHeader: () => {},
				setWorkingMessage: () => {},
				custom: async () => undefined,
			},
		};

		try {
			// `/steward reset` must reach the confirm prompt instead of throwing TeamError on corrupt team.json; declining keeps the state intact.
			await expect(commandHandler!("reset", ctx)).resolves.toBeUndefined();
			expect(confirmCalls, "reset must ask for confirmation before wiping").toBe(1);
			expect(notifications.join("\n")).toContain("Cancelled; nothing was deleted");
			expect(existsSync(broken.team), "declining the confirmation must keep the broken roster untouched").toBe(true);

			// `/steward wipe` confirms and clears the corrupt team through the recovery runtime.
			notifications.length = 0;
			confirmed = true;
			await expect(commandHandler!("wipe", ctx)).resolves.toBeUndefined();
			expect(confirmCalls, "wipe must reuse the same confirmation flow").toBe(2);
			expect(notifications.join("\n")).toContain('Wiped team "default"');
			expect(existsSync(broken.team), "the corrupt roster must be wiped after confirming").toBe(false);
		} finally {
			await shutdownHandler?.({}, ctx).catch(() => {});
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("a corrupt team.json/config.json still builds the recovery runtime with an empty roster and default config, while the normal runtime throws", () => {
		const dir = mkdtempSync(join(tmpdir(), "steward-recovery-runtime-"));
		try {
			const paths = validTeam(dir, "default");
			writeFileSync(paths.team, "{ broken roster", "utf8");
			writeFileSync(paths.config, "{ broken config", "utf8");

			expect(() => new StewardRuntime({ cwd: dir, deliverToBoss: () => {} }), "the normal runtime must keep failing closed").toThrow();

			const recovery = new StewardRuntime({ cwd: dir, teamName: "default", recovery: true, deliverToBoss: () => {} });
			try {
				expect(Object.keys(recovery.team.members), "recovery mode must never resurrect a half-parsed roster").toEqual([]);
				expect(recovery.team.departments).toEqual([]);
				expect(recovery.config.rackSize).toBeGreaterThan(0);
			} finally {
				recovery.stopAndWait().catch(() => {});
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("a pending approval plus a corrupt roster still constructs the recovery runtime and runs team list, writing nothing into the broken team dir", async () => {
		const dir = mkdtempSync(join(tmpdir(), "steward-recovery-approval-"));
		try {
			const paths = validTeam(dir, "default");
			// A pending hire approval is the state whose reconciliation reloads `team.json` under the state lock — the path the reviewer crashed on.
			saveApproval(paths, {
				version: 1,
				id: "pending-with-broken-roster",
				kind: "hire",
				status: "pending",
				requestedAt: Date.now(),
				reason: "first batch",
				first: true,
				members: [{ name: "proposed", role: "worker", department: "" }],
			});
			writeFileSync(paths.team, "{ broken roster", "utf8");
			const before = readdirSync(paths.root).sort();

			// Old code rethrew TeamError from `reconcileApproval`'s lock body here, so the whole recovery lane was unreachable with a pending approval.
			const runtime = new StewardRuntime({ cwd: dir, teamName: "default", recovery: true, deliverToBoss: () => {} });
			try {
				const after = readdirSync(paths.root).sort();
				expect(after, "recovery must not scaffold directories or create an empty board.md inside the broken team").toEqual(before);
				expect(existsSync(join(paths.root, "board.md")), "no board.md may be created for a team we cannot parse").toBe(false);

				const { deps, calls } = makeCmdDeps(dir);
				await handleTeamCommand([], { ...deps, runtime });
				const text = calls.notify.join("\n");
				// The recovery runtime runs on the default (English) config, so the degraded row carries the English reason.
				expect(text, "team list must keep working with a pending approval and a broken roster").toContain("default  (! state unreadable:");
				expect(text).toContain("invalid JSON in team.json");
			} finally {
				await runtime.stopAndWait().catch(() => {});
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("the recovery runtime keeps team use/delete/clear reachable on a corrupt roster", async () => {
		const dir = mkdtempSync(join(tmpdir(), "steward-recovery-commands-"));
		try {
			const alpha = validTeam(dir, "alpha");
			const broken = validTeam(dir, "brokenjson");
			writeFileSync(broken.team, "{ broken roster", "utf8");
			const runtime = new StewardRuntime({ cwd: dir, teamName: "default", recovery: true, deliverToBoss: () => {} });
			const deps = { ...makeCmdDeps(dir).deps, runtime };
			const notes: string[] = [];
			const notify = deps.ctx.ui.notify.bind(deps.ctx.ui);
			deps.ctx.ui.notify = (text: string, level?: "info" | "warning" | "error") => {
				notes.push(text);
				return notify(text, level ?? "info");
			};
			try {
				// Switch: the target roster is unreadable, but switching is a team-level file operation.
				await handleTeamCommand(["use", "alpha"], deps);
				expect(notes.join("\n")).toMatch(/Switched to team "alpha"/);

				// Delete: the broken team's roster cannot be parsed, yet its directory must still be removable.
				await handleTeamCommand(["delete", "brokenjson"], deps);
				expect(existsSync(broken.root), "the broken team directory must be gone").toBe(false);
				expect(existsSync(alpha.root), "an unrelated healthy team must be untouched").toBe(true);
			} finally {
				await runtime.stopAndWait().catch(() => {});
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("running a recovery command never binds session ui permanently to the stopped empty-roster recovery runtime", async () => {
		const dir = mkdtempSync(join(tmpdir(), "steward-recovery-ui-rebind-"));
		const broken = validTeam(dir, "default");
		writeFileSync(broken.team, "{ broken roster", "utf8");

		let commandHandler: ((args: string, ctx: unknown) => Promise<void>) | undefined;
		let shutdownHandler: ((event: unknown, ctx: unknown) => Promise<void>) | undefined;
		const pi = {
			on: (event: string, fn: (event: unknown, ctx: unknown) => Promise<void>) => {
				if (event === "session_shutdown") shutdownHandler = fn;
			},
			registerCommand: (name: string, def: { handler: (args: string, ctx: unknown) => Promise<void> }) => {
				if (name === "steward") commandHandler = def.handler;
			},
			registerTool: () => {},
			registerShortcut: () => {},
			registerFlag: () => {},
			getActiveTools: () => [],
			setActiveTools: () => {},
			appendEntry: () => {},
			sendMessage: () => {},
			sendUserMessage: () => {},
		};
		stewardExtension(pi as never);

		const footerLines: string[] = [];
		const notifications: string[] = [];
		const ctx = {
			cwd: dir,
			hasUI: true,
			mode: "tui",
			isIdle: () => true,
			sessionManager: { getSessionFile: () => join(dir, "boss.jsonl"), getSessionId: () => "sess-recovery-ui", getBranch: () => [] },
			ui: {
				theme: { fg: (_c: string, s: string) => s, bold: (s: string) => s },
				notify: (text: string) => notifications.push(text),
				getEditorComponent: () => undefined,
				setEditorComponent: () => {},
				setWidget: (_id: string, content: unknown) => {
					if (Array.isArray(content)) footerLines.push(...content.map(String));
					else if (typeof content === "function") {
						const comp = (content as (tui: unknown, theme: unknown) => { render: (w: number) => string[] })(
							{ requestRender: () => {} },
							{ fg: (_c: string, s: string) => s, bold: (s: string) => s },
						);
						footerLines.push(...comp.render(120));
					}
				},
				setFooter: () => {},
				setStatus: () => {},
				setHeader: () => {},
				setWorkingMessage: () => {},
				custom: async () => undefined,
			},
		};

		try {
			// 1) Recovery command on corrupt team.json succeeds.
			await commandHandler!("team list", ctx);
			expect(notifications.join("\n")).toContain("invalid JSON in team.json");

			// 2) Manually repair team.json with a real member, then start steward mode without switching teams.
			rmSync(broken.team, { force: true });
			const repaired = loadTeam(broken);
			hireMembers(repaired, broken, [{ name: "w1", codename: "Ash", role: "worker", department: "" }]);
			saveTeam(broken, repaired);

			footerLines.length = 0;
			await commandHandler!("start", ctx);
			expect(
				footerLines.join("\n"),
				"after repairing team.json, session ui must bind to the live repaired runtime (1 member), not the stopped empty-roster recovery runtime",
			).toMatch(/1\s*(?:member|名成员)/i);
		} finally {
			await shutdownHandler?.({}, ctx).catch(() => {});
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("cold session_start and bare 'continue' degrade cleanly on a corrupt tasks.json instead of throwing out of hooks", async () => {
		const dir = mkdtempSync(join(tmpdir(), "steward-recovery-corrupt-ledger-"));
		const paths = validTeam(dir, "default");
		writeFileSync(paths.tasks, "{ corrupt ledger json", "utf8");

		const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown>>();
		const pi = {
			on: (event: string, fn: (event: unknown, ctx: unknown) => Promise<unknown>) => {
				handlers.set(event, fn);
			},
			registerCommand: () => {},
			registerTool: () => {},
			registerShortcut: () => {},
			registerFlag: () => {},
			getActiveTools: () => [],
			setActiveTools: () => {},
			appendEntry: () => {},
			sendMessage: () => {},
			sendUserMessage: () => {},
		};
		stewardExtension(pi as never);

		const notifications: Array<{ text: string; level?: string }> = [];
		const ctx = {
			cwd: dir,
			hasUI: true,
			mode: "tui",
			isIdle: () => true,
			sessionManager: { getSessionFile: () => join(dir, "boss.jsonl"), getSessionId: () => "sess-corrupt-ledger", getBranch: () => [] },
			ui: {
				theme: { fg: (_c: string, s: string) => s, bold: (s: string) => s },
				notify: (text: string, level?: string) => notifications.push({ text, level }),
				getEditorComponent: () => undefined,
				setEditorComponent: () => {},
				setWidget: () => {},
				setFooter: () => {},
				setStatus: () => {},
				setHeader: () => {},
				setWorkingMessage: () => {},
				custom: async () => undefined,
			},
		};

		try {
			// 1) Cold session_start without a runtime must not throw when tasks.json is corrupt; it warns and degrades cleanly.
			await expect(handlers.get("session_start")!({ reason: "startup" }, ctx)).resolves.toBeUndefined();
			expect(
				notifications.some((n) => n.level === "warning" && /Task ledger unreadable|任务账本不可读/.test(n.text)),
				`session_start must emit a degraded ledger warning: ${JSON.stringify(notifications)}`,
			).toBe(true);

			// 2) Bare "continue" input without a runtime must also degrade cleanly without throwing.
			notifications.length = 0;
			await expect(handlers.get("input")!({ source: "interactive", text: "continue" }, ctx)).resolves.toBeUndefined();
			expect(
				notifications.some((n) => n.level === "warning" && /Task ledger unreadable|任务账本不可读/.test(n.text)),
				`continue input must emit a degraded ledger warning: ${JSON.stringify(notifications)}`,
			).toBe(true);
		} finally {
			await handlers.get("session_shutdown")?.({}, ctx).catch(() => {});
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
