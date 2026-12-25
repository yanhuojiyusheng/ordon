import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { STEWARD_COMMAND_DESCRIPTION } from "../../src/extension/command-help.ts";
import install from "../../src/extension/steward.ts";
import { runStewardCommand } from "../../src/index.ts";
import { stewardPaths } from "../../src/project/paths.ts";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { freshProject } from "../helpers/fixture.ts";
import { type CommandDeps, makeCmdDeps } from "./helpers/make-command-deps.ts";

describe("attach-focus", () => {
	it("/steward attach restores boss focus so its receipt matches input routing and keeps manual switch working", async () => {
		const dir = mkdtempSync(join(tmpdir(), "steward-attach-focus-"));
		const paths = stewardPaths(dir);
		mkdirSync(join(dir, ".pi/steward/teams/default"), { recursive: true });
		writeFileSync(paths.config, JSON.stringify({ language: "en" }), "utf8");
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w1", codename: "Alex", role: "worker", department: "docs" }]);
		saveTeam(paths, team);
		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
		const { deps, calls } = makeCmdDeps(dir);
		deps.runtime = runtime;
		try {
			await runStewardCommand("switch Alex", deps);
			expect(runtime.focus, "setup: /steward switch should focus the member").toBe("w1");

			await runStewardCommand("attach", deps);
			expect(runtime.focus, "attach must restore boss focus so input no longer goes to the focused member").toBe(undefined);
			expect(calls.attached, "attach must still mount the panel exactly once").toBe(1);
			expect(calls.title.length, `attach must not touch the task title: ${JSON.stringify(calls.title)}`).toBe(0);
			expect(
				calls.notify.some((text) => text.includes("your input goes straight to boss")),
				`attach's receipt must state the input now goes to boss: ${JSON.stringify(calls.notify)}`,
			).toBeTruthy();

			await runStewardCommand("switch Alex", deps);
			expect(runtime.focus, "manual /steward switch must keep working after attach").toBe("w1");
		} finally {
			runtime.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("command-description", () => {
	/**
	 * The static `/steward` command description registered with Pi is the only command list a user sees without
	 * `/steward -h`: `profile` must be listed in both language halves while alias-only names stay hidden there.
	 */

	it("the /steward command description lists profile and hides alias-only commands in both languages", () => {
		const halves = STEWARD_COMMAND_DESCRIPTION.split(" · ");
		expect(halves.length, "en and zh halves are juxtaposed").toBe(2);
		for (const half of halves) {
			expect(/\bprofile\b/.test(half), `profile must be listed: ${half}`).toBe(true);
			for (const alias of ["wipe", "reset", "setting"]) {
				expect(new RegExp(`\\b${alias}\\b`).test(half), `alias ${alias} must stay hidden: ${half}`).toBe(false);
			}
		}
	});
});

describe("focuson-bilingual", () => {
	/**
	 * #46 (reviewer finding): `focusOn`/`memberTarget` refusals were English only, so even after `commands.ts` moved to `humanText`
	 * there was no `messageZh` to pick and zh users still saw English. The command layer must now pass the Chinese original through
	 * untouched (no re-derivation from the English sentence).
	 */
	const MISSING_ZH = "\u6ca1\u6709\u8fd9\u4e2a\u6210\u5458\uff1aghost\uff08\u73b0\u6709\uff1a\u65e0\uff09";

	it("/steward switch renders the Chinese refusal when focusOn returns messageZh", async () => {
		const dir = mkdtempSync(join(tmpdir(), "steward-focuson-zh-"));
		const { deps, calls } = makeCmdDeps(dir);
		Object.assign(deps.runtime, {
			focusOn: () => ({ ok: false, message: "No such member: ghost (existing: none)", messageZh: MISSING_ZH }),
		});
		await runStewardCommand("switch ghost", deps);
		expect(calls.notify, `the zh user must see the Chinese refusal, actual: ${JSON.stringify(calls.notify)}`).toContain(MISSING_ZH);
		expect(calls.notify.some((text) => text.includes("No such member")), "the English must not leak into a zh receipt").toBeFalsy();
		rmSync(dir, { recursive: true, force: true });
	});

	it("/steward switch keeps the English refusal when messageZh is absent", async () => {
		const dir = mkdtempSync(join(tmpdir(), "steward-focuson-en-"));
		const { deps, calls } = makeCmdDeps(dir);
		deps.runtime.config.language = "en";
		Object.assign(deps.runtime, {
			focusOn: () => ({ ok: false, message: "No such member: ghost (existing: none)" }),
		});
		await runStewardCommand("switch ghost", deps);
		expect(calls.notify.join(" | "), `the en user keeps the English refusal, actual: ${JSON.stringify(calls.notify)}`).toContain(
			"No such member: ghost",
		);
		rmSync(dir, { recursive: true, force: true });
	});
});

describe("settings-set-quoted-values", () => {
	type CommandDeps = Parameters<typeof runStewardCommand>[1];

	it("command: /steward settings set strips a matching whole-value quote wrapper before persisting", async () => {
		const dir = mkdtempSync(join(tmpdir(), "steward-settings-quotes-"));
		mkdirSync(join(dir, ".pi/steward/teams/default"), { recursive: true });
		const paths = stewardPaths(dir);
		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
		runtime.pool.setContext = async () => {};
		const deps = {
			runtime,
			ui: { enter() {}, attach() {}, exit() {}, refresh() {} },
			ctx: { cwd: dir, hasUI: true, ui: { notify() {}, confirm: async () => true } },
			resetAll() {},
			reviewPendingHire: async () => {},
		} as unknown as CommandDeps;
		const disk = (): Record<string, unknown> => JSON.parse(readFileSync(paths.projectConfig, "utf8"));
		try {
			// Double-quoted values (also valid JSON string arguments): the wrapper must not land in config.json.
			await runStewardCommand('settings set language "zh"', deps);
			expect(runtime.config.language, "a quoted language must hot-apply as zh").toBe("zh");
			expect(disk().language, "config.json must store language without quotes").toBe("zh");
			await runStewardCommand("settings set language 'en'", deps);
			expect(disk().language, "a single-quoted value must be stripped too").toBe("en");

			await runStewardCommand('settings set roleModels.worker "anthropic/claude-sonnet-4-5"', deps);
			expect(runtime.config.roleModels?.worker, "a quoted model name must be stored unquoted").toBe("anthropic/claude-sonnet-4-5");
			expect((disk().roleModels as Record<string, string>).worker, "config.json must not keep wrapper quotes").toBe("anthropic/claude-sonnet-4-5");

			// Quoted value split across tokens by parseStewardCommand's whitespace split.
			await runStewardCommand('settings set roleSkills.worker "skill-a, skill-b"', deps);
			expect(runtime.config.roleSkills?.worker, "the rejoined quoted skill list must parse cleanly").toEqual(["skill-a", "skill-b"]);
			expect((disk().roleSkills as Record<string, unknown>).worker, "persisted skills must have no stray quotes").toEqual(["skill-a", "skill-b"]);

			// Bare values and inner-quote/array forms keep the existing parser behavior.
			await runStewardCommand("settings set maxTeamSize 42", deps);
			expect(runtime.config.maxTeamSize, "bare numeric values stay unchanged").toBe(42);
			await runStewardCommand('settings set roleSkills.worker ["skill-a","skill-b"]', deps);
			expect((disk().roleSkills as Record<string, unknown>).worker, "non-wrapper values stay untouched by the quote stripper").toEqual(['["skill-a"', '"skill-b"]']);
		} finally {
			runtime.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("steward-clear-refresh", () => {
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
});

describe("steward-fire-cli-invalid-name", () => {
	/** pi-steward repo root (the command layer locates itself via cwd when the CLI has no UI). */
	const root = fileURLToPath(new URL("../../", import.meta.url));

	it("/steward fire rejects single-dash flags and invalid names with a warning instead of throwing or changing the roster", async () => {
		const dir = mkdtempSync(join(tmpdir(), "steward-fire-cli-invalid-"));
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w1", codename: "Alex", role: "worker", department: "docs" }]);
		saveTeam(paths, team);
		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
		const notes: Array<{ text: string; level?: string }> = [];
		const deps = {
			runtime,
			ui: { enter() {}, attach() {}, exit() {}, refresh() {} },
			ctx: {
				cwd: root,
				ui: {
					notify: (text: string, level?: string) => notes.push({ text, level }),
					confirm: async () => true,
				},
			},
		};
		try {
			const cases: Array<[string, string]> = [
				["fire -f w1", "does not accept flags -f"],
				["fire -x", "does not accept flags -x"],
				["fire bad/name", "fire rejected an invalid member name"],
			];
			for (const [command, expected] of cases) {
				notes.length = 0;
				await expect(runStewardCommand(command, deps as unknown as CommandDeps), `${command} must resolve instead of throwing`).resolves.toBeUndefined();
				expect(notes.length, `${command} must notify exactly once: ${JSON.stringify(notes)}`).toBe(1);
				expect(notes[0]?.level, `${command} must report a warning: ${JSON.stringify(notes)}`).toBe("warning");
				expect(notes[0]?.text, `${command} warning should explain the rejection: ${notes[0]?.text}`).toContain(expected);
			}

			const after = loadTeam(paths);
			expect(Object.keys(after.members), "no member may be removed by the rejected fire commands").toEqual(["w1"]);
			expect(after.members.w1?.codename, "w1 stays intact").toBe("Alex");
			expect(after.recalls, "no recall entry may be created").toBe(undefined);
		} finally {
			runtime.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
