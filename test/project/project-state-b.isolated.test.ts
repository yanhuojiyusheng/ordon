/** Migrated from the old `scripts/unit/project-state.mjs` (native Vitest); case titles kept verbatim. */
import { afterEach, expect, it, vi } from "vitest";
import { waitChildExit } from "../helpers/fixture.ts";
import { runOrdonCommand } from "../../src/index.js";
import * as __load20 from "../../src/extension/plan-entry.js";
import * as __load17 from "../../src/extension/ordon.js";
import * as __load21 from "../../src/project/atomic-file.js";
import * as __load0 from "../../src/project/config.js";
import * as __load9 from "../../src/project/lock.js";
import * as __load5 from "../../src/project/paths.js";
import type { OrdonPaths } from "../../src/project/paths.js";
import { ordonPaths } from "../../src/project/paths.js";
import * as __load18 from "../../src/prompts/boss.js";
import * as __load16 from "../../src/rack/worktree-guard.js";
import * as __load14 from "../../src/team/team.js";
import { ensureDirs, readBoard } from "../../src/team/team.js";
import { DEFAULT_CONFIG } from "../../src/team/types.js";
import * as __load19 from "../../src/tui/ui.js";
import * as __load15 from "../../src/workflow/worktree.js";
import * as runtimeModule from "../../src/workflow/runtime.js";

import {
	execFileSync,
	spawnSync,
} from "node:child_process";
import {
	chmodSync,
	closeSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import {
	tmpdir,
} from "node:os";
import {
	join,
} from "node:path";
import {
	fileURLToPath,
} from "node:url";

// ---- Naming: use the codename in conversations, not the internal name ----

/**
 * The old `project-state.mjs` patched `(await import("node:fs")).default` in place plus `syncBuiltinESMExports()`
 * to inject transient lstat failures and count readFileSync calls. Under Vitest this is a self-contained `vi.mock("node:fs")`:
 * `src/` imports fs only by named imports, so one wrapper catches every production read path and unmatched calls delegate to the real implementation.
 * The boundary forbids touching `test/helpers/*` and `vitest.config.ts`, so it stays local to this file (same shape as lifecycle-status).
 */
const fsFaults = vi.hoisted(() => ({
	reads: [] as string[],
	counting: false,
	lstatHook: null as null | ((path: string) => { stub: unknown } | "pass"),
}));

vi.mock("node:fs", async (importOriginal) => {
	const real = await importOriginal<typeof import("node:fs")>();
	const readFileSync = ((target: string, ...rest: unknown[]) => {
		if (fsFaults.counting) fsFaults.reads.push(String(target));
		return (real.readFileSync as (...args: unknown[]) => unknown)(target, ...rest);
	}) as unknown as typeof real.readFileSync;
	const lstatSync = ((target: string, ...rest: unknown[]) => {
		const hooked = fsFaults.lstatHook?.(String(target));
		if (hooked !== undefined && hooked !== "pass") return hooked.stub;
		return (real.lstatSync as (...args: unknown[]) => unknown)(target, ...rest);
	}) as unknown as typeof real.lstatSync;
	const wrapped = { ...real, readFileSync, lstatSync };
	// Wrap `default` too, so the old `(await import("node:fs")).default.x` reset style cannot bypass the hooks.
	return { ...wrapped, default: wrapped };
});

afterEach(() => {
	fsFaults.counting = false;
	fsFaults.reads.length = 0;
	fsFaults.lstatHook = null;
});

/** Run a `.ts` file directly in a child process: strip-types + the `.js`->`.ts` resolution fallback inside `src/` (same loader as `test/helpers/child-probe`). */
const LOADER = new URL("../helpers/ts-loader.mjs", import.meta.url).href;
const SRC_ROOT = fileURLToPath(new URL("../../src", import.meta.url));

/** Test doubles for the ExtensionAPI / context of the `/ordon` command cases (only the subset the cases call). */
type OrdonCtxShape = {
	cwd: string;
	mode?: string;
	hasUI?: boolean;
	ui?: {
		notify: (text: string, level?: string) => void;
		confirm: () => Promise<boolean>;
		getEditorComponent?: () => () => object;
		setEditorComponent?: (fn: unknown) => void;
		setWidget?: (key: string, lines: string[]) => void;
		theme: { fg: (color: string, text: string) => string; bold: (text: string) => string };
	};
	sessionManager: { getSessionId: () => string; getSessionFile: () => string; getEntries: () => unknown[] };
	isIdle?: () => boolean;
	hasPendingMessages?: () => boolean;
};
type CommandShape = { handler: (args: string, ctx: OrdonCtxShape) => Promise<void> | void };
type HandlerShape = (event: unknown, ctx: OrdonCtxShape) => unknown;

/**
 * Every temp dir created via `mkdtempSync` in this file registers here and `afterEach` removes the leftovers.
 *
 * The in-case `try/finally rmSync` blocks all stay (fail fast); this only covers "an assertion blew up first"
 * or "a newly added one-off repo forgot its finally", so a full run leaves no `ordon-*` debris in `/tmp`.
 * The boundary forbids touching `test/helpers/fixture.ts`, so this file keeps its own copy (not `trackTempDir`:
 * that writes an ownership marker, which would pollute cases asserting on dir contents).
 */
const leftoverDirs: string[] = [];
const trackTemp = (dir: string): string => {
	leftoverDirs.push(dir);
	return dir;
};
afterEach(() => {
	for (const dir of leftoverDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** The ordon repo root (for cases that need the real repo / CLI scripts). */
const root = fileURLToPath(new URL("../../", import.meta.url));

/** A one-off git repo (worktree cases need a real repo; the boundary forbids touching `test/helpers/`, so this file keeps its own). */
const freshRepo = (tag: string, withGit = true): string => {
	const dir = trackTemp(realpathSync(mkdtempSync(join(tmpdir(), `ordon-${tag}-`))));
	writeFileSync(join(dir, "README.md"), "hello\n");
	if (withGit) {
		const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
		git("init", "-q", "-b", "main");
		git("config", "user.email", "t@example.com");
		git("config", "user.name", "t");
		git("config", "commit.gpgsign", "false");
		git("add", "-A");
		git("commit", "-q", "-m", "init");
	}
	return dir;
};

it("lock unavailable: SQLITE_READONLY (errcode 8) and unknown-code mapping boundaries (synthetic error codes)", async () => {
	const { describeLockUnavailable, LockUnavailableError } = __load9;
	const lockFile = "/x/state.sqlite";
	// The real error object on-disk SQLite produces when writing a journal on a read-only lock file / read-only mount (Node sqlite code/errcode shape).
	const readonlyError = Object.assign(new Error("attempt to write a readonly database"), {
		code: "ERR_SQLITE_ERROR",
		errcode: 8,
	});
	expect(readonlyError.message, "Precondition: the synthetic error must be raw SQLite text (the old code would hand it to the user verbatim)").toBe("attempt to write a readonly database");
	const mapped = describeLockUnavailable(lockFile, readonlyError);
	expect(mapped instanceof LockUnavailableError, `SQLITE_READONLY must map to LockUnavailableError, actual: ${mapped}`).toBeTruthy();
	expect(mapped!.message.includes("SQLITE_READONLY") && mapped!.message.includes(lockFile), `must name both SQLITE_READONLY and the lock path: ${mapped!.message}`).toBeTruthy();
	expect(!/attempt to write a readonly database/i.test(mapped!.message), `raw SQLite text must not be used as the error message: ${mapped!.message}`).toBeTruthy();
	// Unknown errors pass through untouched: unmatched failures are never masked, and a lock race (errcode 5/6 = SQLITE_BUSY/LOCKED) must never count as "lock unavailable".
	expect(describeLockUnavailable(lockFile, { code: "EWEIRD" }), "an unknown code must return undefined").toBe(undefined);
	expect(describeLockUnavailable(lockFile, { errcode: 5 }), "errcode 5 is lock contention, not lock unavailable").toBe(undefined);
	expect(describeLockUnavailable(lockFile, { errcode: 6 }), "errcode 6 is lock contention, not lock unavailable").toBe(undefined);
	expect(describeLockUnavailable(lockFile, {} ), "no code/errcode must be passed through as-is").toBe(undefined);
});

it("multi-team: dirs, separate logs, locks, and clear/delete are strictly isolated", async () => {
	
	const {
		ordonPaths,
		createTeamDir,
		listTeamNames,
		readActiveTeam,
		writeActiveTeam,
		activeTeamFile,
		wipeOrdonState,
		deleteTeamState,
		normalizeTeamName,
	} = __load5;
	const { ensureDirs, saveTeam, loadTeam } = __load14;

	const dir = trackTemp(mkdtempSync(join(tmpdir(), "ordon-multiteam-")));
	try {
		const defPaths = ordonPaths(dir, "default");
		ensureDirs(defPaths);
		saveTeam(defPaths, {
			...loadTeam(defPaths),
			members: { w0: { name: "w0", codename: "Owen", role: "worker", department: "", hiredAt: "", sessionFile: "", generation: 1 } },
		});
		writeFileSync(defPaths.tokenTrace, '{"default":1}\n', "utf8");
		writeFileSync(defPaths.metrics, '{"default":1}\n', "utf8");

		const alphaPaths = createTeamDir(dir, "alpha");
		const betaPaths = createTeamDir(dir, "beta");
		ensureDirs(alphaPaths);
		ensureDirs(betaPaths);
		saveTeam(alphaPaths, {
			...loadTeam(alphaPaths),
			members: { w1: { name: "w1", codename: "Mia", role: "worker", department: "", hiredAt: "", sessionFile: "", generation: 1 } },
		});
		writeFileSync(alphaPaths.tokenTrace, '{"alpha":1}\n', "utf8");
		writeFileSync(betaPaths.tokenTrace, '{"beta":1}\n', "utf8");

		expect(alphaPaths.logs !== defPaths.logs && alphaPaths.logs !== betaPaths.logs, "each team logs dir must be separate").toBeTruthy();
		expect(alphaPaths.locks !== defPaths.locks && alphaPaths.locks !== betaPaths.locks, "each team lock dir must be separate").toBeTruthy();
		expect(JSON.stringify(listTeamNames(dir)), "listTeamNames should list default and all named teams").toBe(JSON.stringify(["default", "alpha", "beta"]));

		writeActiveTeam(dir, "beta");
		expect(readActiveTeam(dir), "the active-team pointer should persist").toBe("beta");

		// Clearing default must not wipe alpha / beta or their logs.
		wipeOrdonState(dir, "default");
		expect(!existsSync(defPaths.tokenTrace) && !existsSync(defPaths.team), "clearing default should remove default's roster and logs").toBeTruthy();
		expect(readFileSync(alphaPaths.tokenTrace, "utf8").includes("alpha"), "clearing default must never touch alpha logs").toBeTruthy();
		expect(readFileSync(betaPaths.tokenTrace, "utf8").includes("beta"), "clearing default must never touch beta logs").toBeTruthy();
		expect(readActiveTeam(dir), "clearing default should not break the active-team pointer").toBe("beta");

		// Clearing alpha wipes only alpha's content, keeps the alpha team dir and leaves beta alone.
		wipeOrdonState(dir, "alpha");
		expect(existsSync(alphaPaths.root) && !existsSync(alphaPaths.tokenTrace), "clearing alpha should empty its logs and keep the empty team dir").toBeTruthy();
		expect(readFileSync(betaPaths.tokenTrace, "utf8").includes("beta"), "clearing alpha must not affect beta").toBeTruthy();

		// Deleting the currently active beta removes its dir and falls active-team back to default; the resident lock written by saveTeam must stay.
		deleteTeamState(dir, "beta");
		expect(!existsSync(betaPaths.root), "deleteTeamState should fully remove the beta dir").toBeTruthy();
		expect(existsSync(join(betaPaths.locks, "state.sqlite")), "the resident state.sqlite must not be deleted with the team (recreating under the same name would swap the inode and double-hold the lock)").toBeTruthy();
		expect(existsSync(join(alphaPaths.locks, "state.sqlite")), "deleting beta must not reclaim other teams' lock files").toBeTruthy();
		expect(readActiveTeam(dir), "after deleting the active team the active-team pointer should fall back to default").toBe("default");
		expect(readFileSync(activeTeamFile(dir), "utf8").trim(), "the on-disk active-team file itself must be reset, not just masked by readActiveTeam").toBe("default");
		// Recreating a team with the deleted name must not silently become active again through a stale pointer.
		createTeamDir(dir, "beta");
		expect(readActiveTeam(dir), "recreating the deleted team must not silently select it as active").toBe("default");

		// Deleting default and an illegal team name are refused.
		let rejectedDefault = false;
		try {
			deleteTeamState(dir, "default");
		} catch {
			rejectedDefault = true;
		}
		expect(rejectedDefault, "deleting the built-in default team must be rejected").toBeTruthy();
		let rejectedBad = false;
		try {
			normalizeTeamName("../evil");
		} catch {
			rejectedBad = true;
		}
		expect(rejectedBad, "path-traversing team names must be rejected").toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("multi-team: deleteTeamState does not touch the lock dir (resident and side locks keep their bytes/inode)", async () => {
	
	const { createTeamDir, deleteTeamState, readActiveTeam, writeActiveTeam } = __load5;
	const { withStateLock, withWorktreeLockRegistry } = __load9;
	const { ensureDirs } = __load14;

	const dir = trackTemp(mkdtempSync(join(tmpdir(), "ordon-team-locks-")));
	try {
		const alphaPaths = createTeamDir(dir, "alpha");
		const betaPaths = createTeamDir(dir, "beta");
		ensureDirs(alphaPaths);
		ensureDirs(betaPaths);
		const inodeOf = (path: string): number => statSync(path).ino;

		// Really take a lock once so the resident state.sqlite / worktree-locks.sqlite land on disk (not an empty dir conjured from nothing).
		withStateLock(alphaPaths, () => {});
		withStateLock(betaPaths, () => {});
		const stateLock = join(betaPaths.locks, "state.sqlite");
		const registry = join(betaPaths.locks, "worktree-locks.sqlite");
		withWorktreeLockRegistry(join(betaPaths.locks, "worktree-seed.sqlite"), () => {});
		// Sidecar locks: per-tree and single-file locks outside the registry (SQLite side files included) are not team state, so deleting the team must not touch them.
		const history = join(betaPaths.locks, "task-history.sqlite");
		const perWorktree = join(betaPaths.locks, "worktree-abc.sqlite");
		const journal = `${perWorktree}-journal`;
		writeFileSync(history, "history-bytes", "utf8");
		writeFileSync(perWorktree, "worktree-lock-bytes", "utf8");
		writeFileSync(journal, "journal-bytes", "utf8");
		const snap = (path: string): { inode: number; data: string } => ({ inode: inodeOf(path), data: readFileSync(path, "utf8") });
		const watched = { stateLock, registry, history, perWorktree, journal, alpha: join(alphaPaths.locks, "state.sqlite") };
		const before = Object.fromEntries(Object.entries(watched).map(([key, path]) => [key, snap(path)]));

		writeActiveTeam(dir, "beta");
		deleteTeamState(dir, "beta");
		expect(!existsSync(betaPaths.root), "deleteTeamState must remove the team state dir").toBeTruthy();
		// The lock dir is kept whole: resident locks, sidecar locks and side files are never deleted (nor given a new inode).
		for (const [key, path] of Object.entries(watched)) {
			expect(existsSync(path), `deleting a team must not delete lock files (${key}: ${path})`).toBeTruthy();
			const now = snap(path);
			expect(now.inode, `lock file inodes must not change (${key}: ${before[key]!.inode} → ${now.inode})`).toBe(before[key]!.inode);
			expect(now.data, `lock file bytes must not change (${key})`).toBe(before[key]!.data);
		}
		expect(readActiveTeam(dir), "after deleting the active team the active-team pointer should fall back to default").toBe("default");

		// Re-creating a team with the same name: a new dir but the same resident lock file (same inode), locking works as usual, no double-inode concurrency.
		const betaAgain = createTeamDir(dir, "beta");
		expect(betaAgain.locks, "recreating under the same name must return to the same lock dir").toBe(betaPaths.locks);
		expect(inodeOf(stateLock), "recreating under the same name must reuse the same resident lock file (inode unchanged)").toBe(before.stateLock!.inode);
		withStateLock(betaAgain, () => {});
		withWorktreeLockRegistry(join(betaAgain.locks, "worktree-new.sqlite"), () => {});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("multi-team: three-layer config inheritance (global → project → team) and PI_ORDON_TEAM isolation", async () => {
	
	const { ordonPaths, createTeamDir, writeActiveTeam } = __load5;
	const { loadConfig } = __load0;

	const dir = trackTemp(mkdtempSync(join(tmpdir(), "ordon-multiteam-cfg-")));
	const globalDir = trackTemp(mkdtempSync(join(tmpdir(), "ordon-multiteam-global-")));
	const globalFile = join(globalDir, "config.json");
	const prevEnv = process.env.PI_ORDON_TEAM;
	try {
		writeFileSync(
			globalFile,
			JSON.stringify({ rackSize: 3, bossDelivery: "queue", roleModels: { worker: "g-worker", reviewer: "g-rev", manager: "g-manager" }, roleThinking: { worker: "medium", reviewer: "high", manager: "high" } }),
			"utf8",
		);
		const defPaths = ordonPaths(dir, "default");
		mkdirSync(join(dir, ".pi/ordon"), { recursive: true });
		writeFileSync(
			defPaths.projectConfig,
			JSON.stringify({ bossDelivery: "steer", roleModels: { worker: "p-worker", reviewer: false, manager: "" }, roleThinking: { worker: "medum", manager: null } }),
			"utf8",
		);
		const fastPaths = createTeamDir(dir, "fast");
		writeFileSync(
			fastPaths.config,
			JSON.stringify({ roleModels: { worker: "t-worker", manager: false }, roleThinking: { worker: "bogus", manager: "bogus" }, maxTeamSize: 12 }),
			"utf8",
		);

		const defCfg = loadConfig(defPaths, globalFile);
		const fastCfg = loadConfig(fastPaths, globalFile);
		expect(defCfg.rackSize === 3 &&
				defCfg.bossDelivery === "steer" &&
				defCfg.roleModels?.worker === "p-worker" &&
				defCfg.roleModels?.reviewer === "g-rev" &&
				defCfg.roleThinking?.worker === "medium" &&
				defCfg.roleThinking?.reviewer === "high" &&
				!defCfg.roleModels?.manager &&
				!defCfg.roleThinking?.manager, `the default team should merge global+project config, and an invalid project value falls back to global: ${JSON.stringify(defCfg)}`).toBeTruthy();
		expect(fastCfg.rackSize === 3 &&
				fastCfg.bossDelivery === "steer" &&
				fastCfg.maxTeamSize === 12 &&
				fastCfg.roleModels?.worker === "t-worker" &&
				fastCfg.roleModels?.reviewer === "g-rev" &&
				fastCfg.roleThinking?.worker === "medium" &&
				fastCfg.roleThinking?.reviewer === "high" &&
				!fastCfg.roleModels?.manager &&
				!fastCfg.roleThinking?.manager, `a named team should inherit through global→project→team, and an invalid team value falls back to its parent: ${JSON.stringify(fastCfg)}`).toBeTruthy();

		writeActiveTeam(dir, "default");
		process.env.PI_ORDON_TEAM = "fast";
		expect(ordonPaths(dir).teamName, "PI_ORDON_TEAM should override the active-team pointer").toBe("fast");
		expect(ordonPaths(dir, "default").teamName, "an explicit teamName should take precedence over the env var").toBe("default");
	} finally {
		if (prevEnv === undefined) delete process.env.PI_ORDON_TEAM;
		else process.env.PI_ORDON_TEAM = prevEnv;
		rmSync(dir, { recursive: true, force: true });
		rmSync(globalDir, { recursive: true, force: true });
	}
});

it("multi-team: worktree dirs, branch prefixes, and cleanup are isolated per team without interference", async () => {
	const { createTeamDir, wipeOrdonState, worktreeArtifacts } = __load5;
	const { createWorktree, loadWorktrees, removeWorktree, worktreeBranch } = __load15;
	const { isIsolatedWorktreeDir } = __load16;

	const repo = freshRepo("multiteam-wt", true);
	createTeamDir(repo, "alpha");
	const recDef = createWorktree({ root: repo, taskId: "t-same", teamName: "default" });
	const recAlpha = createWorktree({ root: repo, taskId: "t-same", teamName: "alpha" });

	expect(recDef.branch, `the default branch should stay ordon/t-same: ${recDef.branch}`).toBe("ordon/t-same");
	expect(recAlpha.branch === worktreeBranch("t-same", "alpha") && recAlpha.branch === "ordon-team/alpha/t-same", `the alpha branch should carry a team isolation prefix: ${recAlpha.branch}`).toBeTruthy();
	expect(recDef.path !== recAlpha.path && recAlpha.path.includes("/teams/alpha/worktrees/"), `the alpha worktree path should be separate: ${recAlpha.path}`).toBeTruthy();
	expect(isIsolatedWorktreeDir(recAlpha.path), "worktree-guard must recognize worktree dirs under a named team").toBeTruthy();

	expect(loadWorktrees(repo, "default").length === 1 && loadWorktrees(repo, "default")[0]!.branch === recDef.branch, "the default view only sees the default worktree").toBeTruthy();
	expect(loadWorktrees(repo, "alpha").length === 1 && loadWorktrees(repo, "alpha")[0]!.branch === recAlpha.branch, "the alpha view only sees the alpha worktree").toBeTruthy();

	// After removing default's worktree, clearing default must not be blocked by alpha's worktree nor wipe alpha.
	expect(removeWorktree(recDef, { force: true }).ok, "should be able to remove the default worktree").toBeTruthy();
	expect(worktreeArtifacts(repo, "default").length === 0 && worktreeArtifacts(repo, "alpha").length > 0, "worktreeArtifacts should count independently per team").toBeTruthy();
	wipeOrdonState(repo, "default");
	expect(existsSync(recAlpha.path), "after clearing default the alpha worktree must remain intact").toBeTruthy();
	expect(removeWorktree(recAlpha, { force: true, teamName: "alpha" }).ok, "clean up the alpha worktree").toBeTruthy();
});

it("multi-team: only the user can switch via /ordon team, transparent to the boss, and each team records its own token-trace", async () => {
	const { execFileSync } = await import("node:child_process");
	const { default: registerOrdon } = __load17;
	const { buildBossPrompt } = __load18;
	const { ordonPaths, readActiveTeam } = __load5;
	const { OrdonPanel } = __load19;

	const dir = trackTemp(mkdtempSync(join(tmpdir(), "ordon-multiteam-ext-")));
	const prevEnv = process.env.PI_ORDON_TEAM;
	delete process.env.PI_ORDON_TEAM;
	const commands = new Map<string, CommandShape>();
	const tools: { name: string }[] = [];
	const handlers = new Map<string, HandlerShape[]>();
	const sentUserMessages: string[] = [];
	const pi = {
		registerCommand: (name: string, def: CommandShape) => commands.set(name, def),
		registerTool: (def: { name: string }) => tools.push(def),
		on: (event: string, fn: HandlerShape) => {
			if (!handlers.has(event)) handlers.set(event, []);
			handlers.get(event)!.push(fn);
		},
		sendUserMessage: (text: string) => sentUserMessages.push(text),
		appendEntry: () => {},
		getActiveTools: () => [],
		getAllTools: () => [],
		setActiveTools: () => {},
	} as unknown as Parameters<typeof registerOrdon>[0];
	const notices: { text: string; level?: string }[] = [];
	const ctx: OrdonCtxShape = {
		cwd: dir,
		mode: "tui",
		hasUI: true,
		ui: {
			notify: (text: string, level?: string) => {
				notices.push({ text, level });
			},
			confirm: async () => true,
			getEditorComponent: () => () => ({}),
			setEditorComponent: () => {},
			setWidget: () => {},
			theme: { fg: (_c: string, t: string) => t, bold: (t: string) => t },
		},
		sessionManager: {
			getSessionId: () => "sess-mt-1",
			getSessionFile: () => join(dir, "boss-session.jsonl"),
			getEntries: () => [],
		},
		isIdle: () => true,
		hasPendingMessages: () => false,
	};

	try {
		registerOrdon(pi);
		// 1) Boss tools must not contain multi-team management tools (transparent to boss).
		expect(!tools.some((t) => /team/i.test(t.name)), `the boss tool set should expose no multi-team switch/management interface: ${tools.map((t) => t.name).join(", ")}`).toBeTruthy();

		const cmd = commands.get("ordon")!;
		expect(cmd, "should register the /ordon command").toBeTruthy();

		// 2) Create and switch to the named team perf.
		await cmd.handler("team create perf", ctx);
		expect(readActiveTeam(dir), "after creation it should auto-switch to perf and update active-team").toBe("perf");
		expect(sentUserMessages.length, "switching teams must never inject system messages into the boss conversation").toBe(0);

		// 3) Neither the boss prompt nor the dynamic state block mentions perf or any multi-team wording.
		const perfPaths = ordonPaths(dir, "perf");
		const bossPrompt = buildBossPrompt(perfPaths);
		expect(!bossPrompt.includes("perf") && !bossPrompt.includes("/teams/"), "the boss system prompt should be transparent to team names").toBeTruthy();
		const ctxResult = handlers.get("context_with_system")?.[0]?.({ messages: [{ role: "user", content: "hi" }] }, ctx);
		expect(!JSON.stringify(ctxResult ?? "").includes("perf"), "the dynamic state block should not expose team names to the boss").toBeTruthy();

		// 4) The user-side TUI status line shows [perf]; the default team shows no label.
		const theme = { fg: (_c: string, t: string) => t, bold: (t: string) => t } as unknown as ConstructorParameters<typeof OrdonPanel>[1];
		const panelArgs = { lines: () => [], focus: undefined, currentTask: undefined };
		const perfPanel = new OrdonPanel({ ...panelArgs, paths: { teamName: "perf" } as unknown as OrdonPaths } as unknown as ConstructorParameters<typeof OrdonPanel>[0], theme, () => false, () => "zh");
		const defPanel = new OrdonPanel({ ...panelArgs, paths: { teamName: "default" } as unknown as OrdonPaths } as unknown as ConstructorParameters<typeof OrdonPanel>[0], theme, () => false, () => "zh");
		expect(perfPanel.render(100).join("\n").includes("ordon [perf]"), "a non-default team should show [perf] in the user status bar").toBeTruthy();
		expect(!defPanel.render(100).join("\n").includes("[default]"), "the default-team status bar stays as-is without [default]").toBeTruthy();

		// 5) analyze-tokens --team should read the named team's own logs.
		mkdirSync(perfPaths.logs, { recursive: true });
		writeFileSync(
			perfPaths.tokenTrace,
			`${JSON.stringify({
				version: 1,
				ts: Date.now(),
				kind: "turn",
				agent: { name: "w1", codename: "Mia", role: "worker", department: "" },
				usage: { input: 100, output: 50, cacheRead: 200, cacheWrite: 0, total: 350, cost: 0.01 },
				action: { toolCalls: [], textChars: 20 },
			})}\n`,
			"utf8",
		);
		const reportJson = execFileSync(
			process.execPath,
			[join(root, "scripts/analyze-tokens.mjs"), "--cwd", dir, "--team", "perf", "--json"],
			{ cwd: root, encoding: "utf8" },
		);
		const parsed = JSON.parse(reportJson);
		expect(parsed.summary.totals.records === 1 && parsed.source.includes("/teams/perf/logs/token-trace.jsonl"), `analyze-tokens --team perf should read perf's separate log: ${reportJson}`).toBeTruthy();

		// 6) Deleting the current team perf falls back to default automatically.
		await cmd.handler("team delete perf", ctx);
		expect(readActiveTeam(dir) === "default" && !existsSync(perfPaths.root), "after deleting the current team it should switch back to default and remove the dir").toBeTruthy();

		// Clean up the extension shutdown.
		for (const fn of handlers.get("session_shutdown") ?? []) await fn({ reason: "exit" }, ctx);
	} finally {
		if (prevEnv === undefined) delete process.env.PI_ORDON_TEAM;
		else process.env.PI_ORDON_TEAM = prevEnv;
		rmSync(dir, { recursive: true, force: true });
	}
});

it("multi-team: team delete --force only clears the target team's isolated dir and branch, never touching other teams", async () => {
	const { createTeamDir } = __load5;
	const { createWorktree, git } = __load15;

	const dir = freshRepo("multiteam-delete-force", true);
	createTeamDir(dir, "alpha");
	createTeamDir(dir, "beta");
	const alphaRec = createWorktree({ root: dir, taskId: "t-shared", teamName: "alpha" });
	const betaRec = createWorktree({ root: dir, taskId: "t-shared", teamName: "beta" });
	const hasBranch = (branch: string): boolean => git(dir, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]).ok;
	const notes: string[] = [];
	const commands = new Map<string, CommandShape>();
	const registerOrdon = (__load17).default;
	const pi = {
		registerCommand: (name: string, def: CommandShape) => commands.set(name, def),
		registerTool: () => {},
		on: () => {},
	} as unknown as Parameters<typeof registerOrdon>[0];
	registerOrdon(pi);
	const cmd = commands.get("ordon")!;
	const ctx: OrdonCtxShape = {
		cwd: dir,
		sessionManager: { getSessionId: () => "sess-mt-2", getSessionFile: () => join(dir, "boss-session.jsonl"), getEntries: () => [] },
		ui: { notify: (msg: string) => notes.push(msg), confirm: async () => true, theme: { fg: (_c: string, t: string) => t, bold: (t: string) => t } },
	};
	try {
		// Switch to alpha first, then delete beta (not the current team): this goes through commands.ts's per-entry removeWorktree branch.
		await cmd.handler("team use alpha", ctx);
		notes.length = 0;
		await cmd.handler("team delete beta --force", ctx);
		expect(!existsSync(join(dir, ".pi/ordon/teams/beta")), `the beta team dir should be deleted: ${notes.join(" | ")}`).toBeTruthy();
		expect(existsSync(alphaRec.path) && hasBranch(alphaRec.branch), "deleting beta must never touch alpha's isolated dir and branch").toBeTruthy();
		expect(!existsSync(betaRec.path) && !hasBranch(betaRec.branch), `beta's isolated dir and branch should be cleaned up too: ${notes.join(" | ")}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("lock hardening: the worktree-locks registry persists against POSIX races, createWorktree rolls back on index failure, and a fire handover-book anomaly loses no in-memory cleanup", async () => {
	const { hireMembers, saveTeam, loadTeam, ensureDirs } = __load14;
	const { ordonPaths } = __load5;
	const { acquireWorktreeLock, removeHeldLockFile, createWorktree, worktreeLockFile, git } = __load15;
	const { spawn } = await import("node:child_process");

	// 1) worktree-locks.sqlite serialisation guard: after reclaiming a single worktree-*.sqlite the resident registry lock file stays
	const dir1 = trackTemp(mkdtempSync(join(tmpdir(), "ordon-wt-reg-")));
	try {
		const paths = ordonPaths(dir1);
		const lockPath = worktreeLockFile(dir1, "t-reg-1");
		const release = acquireWorktreeLock(lockPath, "exclusive");
		expect(existsSync(join(paths.locks, "worktree-locks.sqlite")), "should create the resident worktree-locks.sqlite registry lock").toBeTruthy();
		expect(removeHeldLockFile(lockPath, release), "removeHeldLockFile protected by the registry lock should reclaim an unowned task lock").toBeTruthy();
		expect(!existsSync(lockPath), "the target worktree-*.sqlite should be cleaned up").toBeTruthy();
		expect(existsSync(join(paths.locks, "worktree-locks.sqlite")), "the resident registry lock file itself must never be deleted").toBeTruthy();
	} finally {
		rmSync(dir1, { recursive: true, force: true });
	}

	// 2) When createWorktree hits a lock failure while writing the index it rolls back the checkout and branch it just built (never poisoning the taskId permanently)
	const dir2 = freshRepo("wt-rollback-busy", true);
	let holder: ReturnType<typeof import("node:child_process").spawn> | undefined;
	try {
		const paths2 = ordonPaths(dir2);
		mkdirSync(paths2.locks, { recursive: true });
		const stateLock = join(paths2.locks, "state.sqlite");
		holder = spawn(process.execPath, [
			"-e",
			`import { DatabaseSync } from "node:sqlite";
			const db = new DatabaseSync(${JSON.stringify(stateLock)});
			db.exec("BEGIN EXCLUSIVE");
			process.stdout.write("LOCKED\\n");
			setInterval(() => {}, 10000);`,
		], { stdio: ["ignore", "pipe", "pipe"] });
		await new Promise<void>((resolve, reject) => {
			holder!.stdout!.on("data", (chunk: Buffer) => { if (String(chunk).includes("LOCKED")) resolve(); });
			holder!.on("error", reject);
		});

		let createErr: unknown;
		try {
			createWorktree({ root: dir2, taskId: "t-rollback-1" });
		} catch (error) {
			createErr = error;
		}
		expect(createErr, "createWorktree should throw when state.sqlite is held").toBeTruthy();
		expect(!git(dir2, ["show-ref", "--verify", "--quiet", "refs/heads/ordon/t-rollback-1"]).ok, "after an index write failure the just-created orphan branch must be rolled back").toBeTruthy();
		expect(!existsSync(join(paths2.root, "worktrees", "t-rollback-1")), "after an index write failure the just-created checkout dir must be rolled back").toBeTruthy();
		holder.kill("SIGKILL");
		await waitChildExit(holder);
		holder = undefined;
		// After the lock is released the same taskId can be created normally again (unpoisoned)
		const rec = createWorktree({ root: dir2, taskId: "t-rollback-1" });
		expect(existsSync(rec.path), "after releasing the lock the same taskId should create a worktree normally").toBeTruthy();
	} finally {
		if (holder) {
			holder.kill("SIGKILL");
			await waitChildExit(holder);
		}
		rmSync(dir2, { recursive: true, force: true });
	}

	// 3) After fire() commits the roster it must not report a bogus failure or skip in-memory cleanup even when vacateDepartment fails
	const dir3 = trackTemp(mkdtempSync(join(tmpdir(), "ordon-fire-vacate-")));
	try {
		const paths3 = ordonPaths(dir3);
		ensureDirs(paths3);
		const team = loadTeam(paths3);
		hireMembers(team, paths3, [
			{ name: "m1", codename: "Nina", role: "manager", department: "eng" },
			{ name: "w1", codename: "Abe", role: "worker", department: "eng" },
		]);
		team.departments = [{ name: "eng", manager: "m1", members: ["m1", "w1"] }];
		saveTeam(paths3, team);
		// Occupy handover.json with a directory to simulate a vacateDepartment write / lock failure
		mkdirSync(join(paths3.root, "handover.json"), { recursive: true });

		const forgotten: string[] = [];
		const rt = new runtimeModule.OrdonRuntime({ cwd: dir3, deliverToBoss: () => {}, onChange: () => {} });
		rt.pool.forget = (name: string) => { forgotten.push(name); };
		try {
			const res = await rt.fire(["m1"]);
			expect(res.ok, `after the roster is committed, a vacateDepartment failure must not falsely report failure: ${res.message}`).toBeTruthy();
			expect(res.message.includes("failed to register vacancy"), `should carry the handover-book warning: ${res.message}`).toBeTruthy();
			expect(forgotten.includes("m1"), "in-memory cleanup such as pool.forget must still complete").toBeTruthy();
			expect(!loadTeam(paths3).members.m1, "m1 should be removed from the roster").toBeTruthy();
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir3, { recursive: true, force: true });
	}
});

it("subdir start (cwd ≠ repoRoot): worktrees and the index anchor to cwd, while worktreeArtifacts covers repo-root leftovers and isolates sibling sub-packages", async () => {
	const { worktreeArtifacts, wipeOrdonState, deleteTeamState, createTeamDir } = __load5;
	const { createWorktree, loadWorktrees, removeWorktree } = __load15;

	const repo = freshRepo("monorepo-subdir", true);
	const pkgA = join(repo, "packages", "app-a");
	const pkgB = join(repo, "packages", "app-b");
	mkdirSync(pkgA, { recursive: true });
	mkdirSync(pkgB, { recursive: true });
	try {
		// 1) Create a worktree under the sub-dir pkgA: the checkout and index anchor at pkgA/.pi/ordon/, while the git root is still repo
		const recA = createWorktree({ root: pkgA, taskId: "t-pkg-a" });
		expect(recA.root, `record.root should be the git repo root: ${recA.root}`).toBe(repo);
		expect(recA.stateRoot === pkgA && recA.path.startsWith(join(pkgA, ".pi", "ordon")), `the worktree should anchor to the subdir cwd: ${recA.path}`).toBeTruthy();
		expect(loadWorktrees(pkgA).some((r) => r.taskId === "t-pkg-a"), "loadWorktrees(pkgA) should see pkgA's worktree").toBeTruthy();
		expect(worktreeArtifacts(pkgA).length, "worktreeArtifacts(pkgA) should hit the uncleaned worktree").toBeGreaterThan(0);
		expect(worktreeArtifacts(pkgB).length, "the sibling sub-package pkgB should not see pkgA's worktree by mistake").toBe(0);

		// wipeOrdonState(pkgA) must be blocked by the outstanding worktree
		let blockedA = false;
		try {
			wipeOrdonState(pkgA);
		} catch (err) {
			blockedA = String((err as Error).message).includes("worktree");
		}
		expect(blockedA, "a subdir wipeOrdonState must block this subdir's unhandled worktrees").toBeTruthy();

		// 2) Legacy compatibility: an unmerged worktree left under repo/.pi/ordon/teams/legacy likewise blocks deleteTeamState("legacy") from sub-dir pkgB
		createTeamDir(pkgB, "legacy");
		const recRootLegacy = createWorktree({ root: repo, taskId: "t-root-legacy", teamName: "legacy" });
		expect(loadWorktrees(pkgB, "legacy").some((r) => r.taskId === "t-root-legacy"), "a subdir loadWorktrees should still discover a repo-root legacy worktree").toBeTruthy();
		expect(worktreeArtifacts(pkgB, "legacy").length, "a subdir worktreeArtifacts should still cover the repo-root legacy worktree").toBeGreaterThan(0);
		let blockedLegacy = false;
		try {
			deleteTeamState(pkgB, "legacy");
		} catch (err) {
			blockedLegacy = String((err as Error).message).includes("worktree");
		}
		expect(blockedLegacy, "a subdir deleteTeamState must never bypass the repo-root legacy worktree protection").toBeTruthy();

		// After cleanup both locations clear without trouble
		expect(removeWorktree(recA, { force: true }).ok, "clean up recA").toBeTruthy();
		expect(removeWorktree(recRootLegacy, { force: true, teamName: "legacy" }).ok, "clean up recRootLegacy").toBeTruthy();
		expect(worktreeArtifacts(pkgA).length === 0 && worktreeArtifacts(pkgB, "legacy").length === 0, "no worktrees should remain after cleanup").toBeTruthy();
		deleteTeamState(pkgB, "legacy");
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

it("StatusTracker.onActiveMs wiring: a member's accumulated active time persists monotonically to team.json and survives restarts", async () => {
	const { hireMembers, saveTeam, loadTeam, ensureDirs } = __load14;
	const { ordonPaths } = __load5;
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "ordon-active-ms-")));
	try {
		const paths = ordonPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w1", codename: "Mia", role: "worker", department: "" }]);
		saveTeam(paths, team);

		const rt = new runtimeModule.OrdonRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
		try {
			rt.tracker.begin("w1", "t-active-1");
			await new Promise((resolve) => setTimeout(resolve, 25));
			rt.tracker.finish("w1");
			const afterFirst = loadTeam(paths).members.w1?.totalActiveMs ?? 0;
			expect(afterFirst, `team.json should persist totalActiveMs > 0 after the first round, actual ${afterFirst}`).toBeGreaterThan(0);

			rt.tracker.begin("w1", "t-active-2");
			await new Promise((resolve) => setTimeout(resolve, 25));
			rt.tracker.finish("w1");
			const afterSecond = loadTeam(paths).members.w1?.totalActiveMs ?? 0;
			expect(afterSecond, `totalActiveMs should grow monotonically after the second round (${afterFirst} → ${afterSecond})`).toBeGreaterThan(afterFirst);
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("Pause persistence + releasing waitBarriers, PlanEntry isolation by teamName, and keeping the boss buffer across exit/switch", async () => {
	const { hireMembers, saveTeam, loadTeam, ensureDirs } = __load14;
	const { ordonPaths } = __load5;
	const { writePlanEntry, readPlanEntry } = __load20;

	// 1) PlanEntry is isolated by teamName (old entries without teamName belong to default)
	const branch: { type: string; customType: string; data: unknown }[] = [];
	type PlanPi = Parameters<typeof writePlanEntry>[0];
	type PlanCtx = Parameters<typeof readPlanEntry>[0];
	const fakePi = {
		appendEntry: (customType: string, data: unknown) => branch.push({ type: "custom", customType, data }),
	} as unknown as PlanPi;
	const fakeCtx = { sessionManager: { getBranch: () => branch } } as unknown as PlanCtx;
	writePlanEntry(fakePi, { task: "default team goal" }); // legacy has no teamName
	writePlanEntry(fakePi, { teamName: "alpha", taskId: "t-alpha", task: "Alpha-specific goal" });
	expect(readPlanEntry(fakeCtx, "alpha")?.task, "alpha should read its own PlanEntry").toBe("Alpha-specific goal");
	expect(readPlanEntry(fakeCtx, "default")?.task, "default should still read the legacy entry without a teamName").toBe("default team goal");
	expect(readPlanEntry(fakeCtx, "beta"), "the empty team beta must not cross-read default/alpha PlanEntries").toBe(undefined);

	// 2) Pause persistence + waitBarriers release + restart recovers talk-only members + boss buffer replays from disk
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "ordon-pause-persist-")));
	try {
		const paths = ordonPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w1", codename: "Mia", role: "worker", department: "" }]);
		saveTeam(paths, team);

		const rt1 = new runtimeModule.OrdonRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
		rt1.pool.abort = async () => {};
		rt1.pool.setContext = async () => {};
		try {
			// Simulate a talk-only running member (no task ledger row) plus one undelivered boss receipt buffer while boss runs
			rt1.tracker.begin("w1");
			rt1.setBossState("running");
			rt1.announceToBoss("receipt pending before gate-1", false);
			const paused = await rt1.pauseWork("temporary pause by user");
			expect(paused.ok && rt1.isPaused, `pause should succeed: ${paused.message}`).toBeTruthy();
			expect(existsSync(join(paths.root, "pause-state.json")), "the paused state should be written atomically to pause-state.json").toBeTruthy();
			expect(rt1.persistBossBuffer(), "before exit persistBossBuffer should save 1 undelivered boss receipt").toBe(1);
			expect(existsSync(join(paths.root, "boss-buffer.json")), "boss-buffer.json should now be on disk").toBeTruthy();
		} finally {
			rt1.stop();
		}

		// Simulate a restart / reload creating a new OrdonRuntime: pause state, talk-only members and the boss buffer are restored automatically
		const replayed: { text: string; mode?: string }[] = [];
		const rt2 = new runtimeModule.OrdonRuntime({
			cwd: dir,
			deliverToBoss: (text, mode) => { replayed.push({ text, mode }); },
			onChange: () => {},
		});
		const woken: { who: string; text: string }[] = [];
		rt2.pool.setContext = async () => {};
		rt2.pool.insert = async (who, text) => { woken.push({ who, text }); return ""; };
		try {
			expect(rt2.isPaused, "the paused state should survive a restart, never vanish").toBeTruthy();
			expect(rt2.flushReplayedBoss(), "while still paused, reload/restart must NOT leak buffered receipts to Boss before resume").toBe(false);
			expect(replayed, "no boss deliveries should fire while paused").toEqual([]);

			rt2.tracker.markPaused("w1");
			const resumed = await rt2.resumeWork();
			expect(resumed.ok && !rt2.isPaused, `resume should succeed: ${resumed.message}`).toBeTruthy();
			expect(rt2.flushReplayedBoss() === true && replayed.some((r) => r.text.includes("receipt pending before gate-1")), `after resume, flushReplayedBoss should replay the persisted boss buffer: ${JSON.stringify(replayed)}`).toBeTruthy();
			expect(!existsSync(join(paths.root, "boss-buffer.json")), "boss-buffer.json should be cleaned up after resume replays it").toBeTruthy();
			expect(woken.some((w) => w.who === "w1"), `resume should wake the talk-only member w1 paused before the restart: ${JSON.stringify(woken)}`).toBeTruthy();
			expect(!existsSync(join(paths.root, "pause-state.json")), "pause-state.json should be cleaned up after resume").toBeTruthy();
		} finally {
			rt2.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("paths: an active-team pointer rename failure only cleans this run's tmp, keeping the old pointer and the original error", async () => {
	
	const { writeActiveTeam, activeTeamFile } = __load5;
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "ordon-active-team-tmp-")));
	try {
		writeActiveTeam(dir, "alpha");
		const file = activeTeamFile(dir);
		// Aim the target at a dir: renaming a file onto a dir always fails, so the failure is reproducible.
		rmSync(file);
		mkdirSync(file, { recursive: true });
		let failed;
		try {
			writeActiveTeam(dir, "beta");
		} catch (error) {
			failed = error;
		}
		expect(failed, "writing the pointer must fail when the target is occupied by a dir (the old code threw on rename but left tmp)").toBeTruthy();
		expect(statSync(file).isDirectory(), "a failed write must not touch the old target").toBeTruthy();
		expect(!readdirSync(join(dir, ".pi/ordon")).some((name) => name.includes(".tmp")), `a rename failure must not leave tmp behind: ${JSON.stringify(readdirSync(join(dir, ".pi/ordon")))}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// A POSIX default ACL turns the effective O_EXCL mode into 0640 (other::---); umask must not recompute it as 0644,
// widening other-read both while writing and after publishing. Falls back to libacl when setfacl is missing.
it("atomic-file: a missing target with POSIX default ACL honors the inode's actual mode and never widens other-read", async (ctx) => {
	if (process.platform !== "linux") ctx.skip("POSIX ACL coverage is Linux only");
	
	const { replaceFileAtomic } = __load21;
	const { execFileSync } = await import("node:child_process");
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "ordon-atomic-acl-")));
	try {
		const aclScript = [
			"import ctypes, sys",
			'lib = ctypes.CDLL("libacl.so.1")',
			"lib.acl_from_text.restype = ctypes.c_void_p",
			"lib.acl_from_text.argtypes = [ctypes.c_char_p]",
			"lib.acl_set_file.restype = ctypes.c_int",
			"lib.acl_set_file.argtypes = [ctypes.c_char_p, ctypes.c_int, ctypes.c_void_p]",
			"lib.acl_free.argtypes = [ctypes.c_void_p]",
			'acl = lib.acl_from_text(b"u::rwx,g::r-x,o::---")',
			"if lib.acl_set_file(sys.argv[1].encode(), 0x4000, acl) != 0:",
			"    raise SystemExit(1)",
			"lib.acl_free(acl)",
		].join("\n");
		try {
			execFileSync("python3", ["-c", aclScript, dir], { stdio: "ignore" });
		} catch {
			ctx.skip("python3/libacl not found, cannot construct a POSIX default ACL");
		}
		// Under the same default ACL the old O_EXCL really produced 0640, not the umask-022 0644.
		const probe = join(dir, "acl-probe");
		closeSync(openSync(probe, "wx"));
		expect((statSync(probe).mode & 0o777), `the actual O_EXCL mode should be ACL 0640: ${(statSync(probe).mode & 0o777).toString(8)}`).toBe(0o640);
		rmSync(probe, { force: true });

		const target = join(dir, "acl-target.json");
		const tmp = join(dir, "acl-target.json.tmp");
		const seen: number[] = [];
		replaceFileAtomic(tmp, target, (tmpPath) => {
			seen.push(statSync(tmpPath).mode & 0o777);
			writeFileSync(tmpPath, "ACL body", "utf8");
		});
		expect(seen[0], "the callback should receive the owned tmp").not.toBe(undefined);
		expect((seen[0]! & 0o007), `the write-phase temp file must not widen other-read: ${seen[0]?.toString(8)}`).toBe(0);
		expect((statSync(target).mode & 0o777), `after publishing, the ACL's actual 0640 should be kept, actual ${(statSync(target).mode & 0o777).toString(8)}`).toBe(0o640);
		expect((statSync(target).mode & 0o007), "publishing must not widen other-read").toBe(0);
		expect(readFileSync(target, "utf8"), "the ACL target content should be written completely").toBe("ACL body");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("atomic-file: a missing target whose default ACL drops the owner write bit still publishes exclusively as 0440", async (ctx) => {
	if (process.platform !== "linux") ctx.skip("POSIX ACL coverage is Linux only");
	
	const { writeFileAtomicIfAbsent } = __load21;
	const { execFileSync } = await import("node:child_process");
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "ordon-absent-acl-")));
	try {
		const aclScript = [
			"import ctypes, sys",
			'lib = ctypes.CDLL("libacl.so.1")',
			"lib.acl_from_text.restype = ctypes.c_void_p",
			"lib.acl_from_text.argtypes = [ctypes.c_char_p]",
			"lib.acl_set_file.restype = ctypes.c_int",
			"lib.acl_set_file.argtypes = [ctypes.c_char_p, ctypes.c_int, ctypes.c_void_p]",
			"lib.acl_free.argtypes = [ctypes.c_void_p]",
			'acl = lib.acl_from_text(b"u::r-x,g::r-x,o::---")',
			"if lib.acl_set_file(sys.argv[1].encode(), 0x4000, acl) != 0:",
			"    raise SystemExit(1)",
			"lib.acl_free(acl)",
		].join("\n");
		try {
			execFileSync("python3", ["-c", aclScript, dir], { stdio: "ignore" });
		} catch {
			ctx.skip("python3/libacl not found, cannot construct a POSIX default ACL");
		}
		const target = join(dir, "absent.json");
		let seenFd = false;
		const ok = writeFileAtomicIfAbsent(target, (_tmp, fd) => {
			seenFd = typeof fd === "number";
			writeFileSync(fd, "ACL 0440 body", "utf8");
		});
		expect(ok, "publishing a missing target exclusively should succeed").toBeTruthy();
		expect(seenFd, "the write should use the O_EXCL fd, never reopen by path").toBeTruthy();
		expect((statSync(target).mode & 0o777), `the ACL missing target should stay 0440, actual ${(statSync(target).mode & 0o777).toString(8)}`).toBe(0o440);
		expect(readFileSync(target, "utf8"), "the ACL missing target content should be complete").toBe("ACL 0440 body");
		expect(readdirSync(dir).every((name) => name === "absent.json"), `no tmp from this run may remain: ${JSON.stringify(readdirSync(dir))}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
it("atomic-file: a pre-existing same-name tmp sentinel is untouched and the write switches to this run's exclusively created temp name", async () => {
	
	const { replaceFileAtomic } = __load21;
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "ordon-atomic-owned-")));
	try {
		const target = join(dir, "ledger.json");
		const tmp = join(dir, "ledger.json.tmp");
		// A same-name tmp left by an earlier crash (or grabbed first by a concurrent writer): not created by this run, so it must never be taken over or deleted.
		writeFileSync(tmp, "pre-existing sentinel");
		replaceFileAtomic(tmp, target, (ownedTmp) => writeFileSync(ownedTmp, "new content"));
		expect(readFileSync(target, "utf8"), "the write result should land in the target file").toBe("new content");
		expect(readFileSync(tmp, "utf8"), "the pre-existing sentinel was not created by this run and must be preserved").toBe("pre-existing sentinel");
		expect(readdirSync(dir).every((name) => name === "ledger.json" || name === "ledger.json.tmp"), `no temp file from this run may remain after the write: ${JSON.stringify(readdirSync(dir))}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("atomic-file: a callback throw after the temp file is written still removes this run's tmp and rethrows the original error", async () => {
	
	const { replaceFileAtomic } = __load21;
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "ordon-atomic-throw-")));
	try {
		const target = join(dir, "ledger.json");
		const tmp = join(dir, "ledger.json.tmp");
		writeFileSync(target, "old content");
		const boom = new Error("supplemental read failed");
		let failed;
		try {
			replaceFileAtomic(tmp, target, (ownedTmp) => {
				writeFileSync(ownedTmp, "half-written");
				throw boom;
			});
		} catch (error) {
			failed = error;
		}
		expect(failed, "the callback error must be rethrown as-is, never disguised as a cleanup failure").toBe(boom);
		expect(readFileSync(target, "utf8"), "a failed write must not touch the old target").toBe("old content");
		expect(!readdirSync(dir).some((name) => name !== "ledger.json"), `a throw after writing tmp must still remove this run's temp file: ${JSON.stringify(readdirSync(dir))}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("atomic-file: a target with a private mode is never widened mid-write, and with no target the old umask semantics apply", async () => {
	
	const { replaceFileAtomic } = __load21;
	const { writeActiveTeam, activeTeamFile } = __load5;
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "ordon-atomic-mode-")));
	const umaskMode = 0o666 & ~process.umask();
	try {
		// Permissions-preserving entry (team.ts writeTextAtomic goes through the same helper): target 0o600, and the tmp file is 0o600 from creation.
		const secret = join(dir, "secret.json");
		writeFileSync(secret, "old content", { mode: 0o600 });
		chmodSync(secret, 0o600);
		const seen: number[] = [];
		replaceFileAtomic(`${secret}.${process.pid}.tmp`, secret, (tmpPath) => {
			seen.push(statSync(tmpPath).mode & 0o777);
			writeFileSync(tmpPath, "sensitive body", "utf8");
			seen.push(statSync(tmpPath).mode & 0o777);
		});
		expect(seen.join(","), `temp files before/after the write must not be wider than 0o600, actual ${seen.map((m) => m.toString(8)).join(",")}`).toBe("384,384");
		expect((statSync(secret).mode & 0o777), `the private target's final mode must still be 0o600, actual ${(statSync(secret).mode & 0o777).toString(8)}`).toBe(0o600);
		expect(readFileSync(secret, "utf8"), "content should be written completely").toBe("sensitive body");

		// Legacy compatibility: an existing 0400 target still succeeds through the normal write entry and keeps its mode; the tmp file only gains the owner write bit,
		// and the group/other read and write bits must never be widened.
		const readonly = join(dir, "readonly.json");
		writeFileSync(readonly, "old read-only", { mode: 0o400 });
		chmodSync(readonly, 0o400);
		const readonlySeen: number[] = [];
		replaceFileAtomic(`${readonly}.${process.pid}.tmp`, readonly, (tmpPath) => {
			readonlySeen.push(statSync(tmpPath).mode & 0o777);
			writeFileSync(tmpPath, "new read-only", "utf8");
		});
		expect((readonlySeen[0]! & 0o077), `the temp file must not widen group/other permissions mid-write: ${readonlySeen[0]!.toString(8)}`).toBe(0);
		expect((statSync(readonly).mode & 0o777), `the 0400 target's final mode must be preserved, actual ${(statSync(readonly).mode & 0o777).toString(8)}`).toBe(0o400);
		expect(readFileSync(readonly, "utf8"), "the 0400 target content should be written completely").toBe("new read-only");

		// The production normal write entry writeTextAtomic must also overwrite a 0400 file and keep its permissions, not just the bare helper.
		const { writeTextAtomic } = __load14;
		const writeEntry = join(dir, "write-entry.md");
		writeFileSync(writeEntry, "old entry body", { mode: 0o400 });
		chmodSync(writeEntry, 0o400);
		writeTextAtomic(writeEntry, "new entry body");
		expect((statSync(writeEntry).mode & 0o777), `writeTextAtomic must preserve the 0400 target mode, actual ${(statSync(writeEntry).mode & 0o777).toString(8)}`).toBe(0o400);
		expect(readFileSync(writeEntry, "utf8"), "the writeTextAtomic 0400 target content should be written completely").toBe("new entry body");

		// A new target must write successfully under a "legal but without the owner write bit" umask, then publish the expected mode.
		const noOwnerWrite = join(dir, "no-owner-write.json");
		const savedUmask = process.umask(0o222);
		try {
			replaceFileAtomic(`${noOwnerWrite}.${process.pid}.tmp`, noOwnerWrite, (tmpPath) => {
				writeFileSync(tmpPath, "writable even without the owner write bit", "utf8");
			});
		} finally {
			process.umask(savedUmask);
		}
		expect((statSync(noOwnerWrite).mode & 0o777), `the no-owner-write umask should publish 0444, actual ${(statSync(noOwnerWrite).mode & 0o777).toString(8)}`).toBe(0o444);
		expect(readFileSync(noOwnerWrite, "utf8"), "content should be written completely").toBe("writable even without the owner write bit");

		// Normal entry: when the target does not exist the old umask semantics hold (no forced 0o600/0o644).
		const plain = join(dir, "plain.json");
		replaceFileAtomic(`${plain}.${process.pid}.tmp`, plain, (tmpPath) => {
			writeFileSync(tmpPath, "plain body", "utf8");
			seen.push(statSync(tmpPath).mode & 0o777);
		});
		expect(seen[2], `with no target the temp file should follow the umask (expected ${umaskMode.toString(8)}, actual ${seen[2]!.toString(8)})`).toBe(umaskMode);
		expect((statSync(plain).mode & 0o777), `with no target the final mode should follow the umask, actual ${(statSync(plain).mode & 0o777).toString(8)}`).toBe(umaskMode);

		// Pointer entry (plain): the old target mode is reused, so at least nothing is widened by the atomic write.
		writeActiveTeam(dir, "alpha");
		chmodSync(activeTeamFile(dir), 0o600);
		writeActiveTeam(dir, "beta");
		expect((statSync(activeTeamFile(dir)).mode & 0o777), "the active-team pointer must not be widened after write-back").toBe(0o600);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("ensureDirs: when a concurrent foreground writes the board first, initializing an empty board must not wipe the written content", async () => {
	
	const { ensureDirs, writeBoard } = __load14;
	const { ordonPaths, boardFile } = __load5;
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "ordon-board-race-")));
	const fresh = trackTemp(mkdtempSync(join(tmpdir(), "ordon-board-fresh-")));
	try {
		const paths = ordonPaths(dir);
		const board = boardFile(paths);
		// An explicit gate: the second front end first writes the board through the production path, then pins the first front end's
		// "three-state verdict" to "missing", reproducing the race window where "judged missing, then `wx` hits EEXIST". It pins the
		// lstat criterion the init really depends on, not existsSync -- the latter is no longer a check on the create path.
		writeBoard(paths, "# board written by another foreground\n");
		let gated = 0;
		fsFaults.lstatHook = (target) => {
			if (target === board && gated === 0) {
				gated += 1;
				return { stub: undefined };
			}
			return "pass";
		};
		let warnings;
		try {
			warnings = ensureDirs(paths);
		} finally {
			fsFaults.lstatHook = null;
		}
		expect(readFileSync(board, "utf8"), `the concurrently written board content must be preserved: ${JSON.stringify(readFileSync(board, "utf8"))}`).toBe("# board written by another foreground\n");
		// A later starter hitting EEXIST is a normal duplicate start: no warning and no leftover tmp file.
		expect(warnings.length, `a board already created by someone else must produce no warning: ${JSON.stringify(warnings)}`).toBe(0);
		expect(!readdirSync(paths.root).some((name) => name.includes(".tmp")), `a lost exclusive-create race must not leave temp files: ${JSON.stringify(readdirSync(paths.root))}`).toBeTruthy();

		// Existing board + readable but not writable dir: a normal duplicate start takes the write-free fast path and must not raise a bogus warning by "trying an atomic rewrite".
		chmodSync(paths.root, 0o500);
		try {
			expect(ensureDirs(paths).length, "an existing board with an unwritable dir must produce no warning").toBe(0);
		} finally {
			chmodSync(paths.root, 0o700);
		}
		expect(readFileSync(board, "utf8"), "the write-free fast path must not modify an existing board").toBe("# board written by another foreground\n");
		expect(gated, `an empty-board creation should hit the tri-state check exactly once, actual ${gated}; board path ${board}`).toBe(1);

		// Original init semantics kept: a brand-new state dir still gets an empty board.
		expect(ensureDirs(ordonPaths(fresh)).length, "a fresh dir init should produce no warnings").toBe(0);
		expect(existsSync(boardFile(ordonPaths(fresh))), "a fresh dir init must create the board").toBeTruthy();
		expect(readFileSync(boardFile(ordonPaths(fresh)), "utf8"), "a fresh board's content should be the empty string").toBe("");
	} finally {
		rmSync(dir, { recursive: true, force: true });
		rmSync(fresh, { recursive: true, force: true });
	}
});

it("ensureDirs: when the board path is occupied by a dir report the exact path and reason, deleting or overwriting nothing", () => {
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "ordon-board-dir-")));
	try {
		const paths = ordonPaths(dir);
		const board = paths.board;
		mkdirSync(board, { recursive: true });
		// When a directory occupies the path, `existsSync` says "exists", the old implementation skipped creation, startup stayed silent and later reads/writes failed with EISDIR.
		expect(existsSync(board), "existsSync should still be true when occupied by a dir (the old implementation silently skipped)").toBeTruthy();
		const warnings = ensureDirs(paths);
		expect(warnings.length, `a dir occupation must report exactly one degradation: ${JSON.stringify(warnings)}`).toBe(1);
		expect(warnings[0]!.includes("shared board unusable") && warnings[0]!.includes(board), `the warning must include "shared board unusable" and the real path: ${warnings[0]!}`).toBeTruthy();
		expect(warnings[0]!.includes("directory"), `the warning must say it is occupied by a dir: ${warnings[0]!}`).toBeTruthy();
		expect(lstatSync(board).isDirectory(), "init must not delete or overwrite the dir occupying the path").toBeTruthy();
		expect(readdirSync(board).length, "the occupying dir's content must not be modified").toBe(0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("ensureDirs: when the board path is a dangling link (POSIX) report the exact reason and neither delete nor modify the link", () => {
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "ordon-board-dangling-")));
	try {
		const paths = ordonPaths(dir);
		const board = paths.board;
		mkdirSync(paths.root, { recursive: true });
		const missingTarget = join(dir, "no-such-board-target.md");
		symlinkSync(missingTarget, board);
		// POSIX semantics: a dangling link exists itself (lstat sees it) while existsSync/stat following it reports missing --
		// the old implementation read that as "no board", swallowed the wx EEXIST and treated it as a normal duplicate start.
		expect(lstatSync(board).isSymbolicLink(), "the dangling link itself must exist").toBeTruthy();
		expect(!existsSync(board), "existsSync should be false for a dangling link (following the target fails)").toBeTruthy();
		const warnings = ensureDirs(paths);
		expect(warnings.length, `a dangling link must report exactly one degradation: ${JSON.stringify(warnings)}`).toBe(1);
		expect(warnings[0]!.includes("shared board unusable") && warnings[0]!.includes(board), `the warning must include the path: ${warnings[0]!}`).toBeTruthy();
		expect(warnings[0]!.includes("dangling") && warnings[0]!.includes("missing"), `the warning must say it is a dangling link: ${warnings[0]!}`).toBeTruthy();
		expect(lstatSync(board).isSymbolicLink(), "the dangling link must not be deleted or rewritten").toBeTruthy();
		expect(readlinkSync(board), `the link target must not be modified: ${readlinkSync(board)}`).toBe(missingTarget);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("ensureDirs: when the board is a valid old link to a regular file keep compatibility (no writes, zero warnings)", () => {
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "ordon-board-link-")));
	try {
		const paths = ordonPaths(dir);
		const board = paths.board;
		mkdirSync(paths.root, { recursive: true });
		const real = join(dir, "real-board.md");
		writeFileSync(real, "# old board\n", "utf8");
		symlinkSync(real, board);
		expect(ensureDirs(paths).length, "a valid link to a regular file is a normal existing board and must not warn").toBe(0);
		expect(lstatSync(board).isSymbolicLink(), "the valid link must not be replaced with a regular file").toBeTruthy();
		expect(readFileSync(real, "utf8"), "the valid link target content must not be modified").toBe("# old board\n");
		expect(readBoard(paths), "the valid link board content must read back").toBe("# old board\n");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("ensureDirs: when a bad placeholder intrudes after the tri-state check, the EEXIST recheck still reports the exact reason", async () => {
	
	const { ensureDirs } = __load14;
	const { ordonPaths, boardFile } = __load5;
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "ordon-board-race-bad-")));
	try {
		const paths = ordonPaths(dir);
		const board = boardFile(paths);
		// Race: the first type check sees "missing", then a directory grabs the same path before `wx` (hitting EEXIST).
		let gated = 0;
		fsFaults.lstatHook = (target) => {
			if (target === board && gated === 0) {
				gated += 1;
				rmSync(board, { force: true });
				mkdirSync(board, { recursive: true });
				return { stub: undefined };
			}
			return "pass";
		};
		let warnings;
		try {
			warnings = ensureDirs(paths);
		} finally {
			// The old script reset with `(await import("node:fs")).default.lstatSync` here -- once the mock is active that rewrites the hook
			// back to the mock itself, leaving a half patch; after the migration the in-file hooks are cleared uniformly.
			fsFaults.lstatHook = null;
		}
		expect(gated, `the race gate should hit the kind check exactly once, actual ${gated}`).toBe(1);
		expect(warnings.length, `a bad placeholder found by the EEXIST recheck must report one degradation: ${JSON.stringify(warnings)}`).toBe(1);
		expect(warnings[0]!.includes("shared board unusable") && warnings[0]!.includes(board) && warnings[0]!.includes("directory"), `the warning must include the path and the occupation reason: ${warnings[0]!}`).toBeTruthy();
		expect(lstatSync(board).isDirectory(), "the recheck reports only and does not fix: the intruding dir must not be deleted or overwritten").toBeTruthy();
	} finally {
		fsFaults.lstatHook = null;
		rmSync(dir, { recursive: true, force: true });
	}
});

it("readBoard/readDepartmentBoard: a FIFO placeholder does not block the real read entry, and init only warns without changing the placeholder", (ctx) => {
	if (process.platform === "win32") {
		ctx.skip("mkfifo is POSIX only");
		return;
	}
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "ordon-board-fifo-")));
	try {
		const paths = ordonPaths(dir);
		mkdirSync(paths.root, { recursive: true });
		rmSync(paths.board, { force: true });
		execFileSync("mkfifo", [paths.board]);
		expect(lstatSync(paths.board).isFIFO(), "the fixture should be a FIFO placeholder").toBeTruthy();
		mkdirSync(paths.boards, { recursive: true });
		const deptBoard = join(paths.boards, "docs.md");
		execFileSync("mkfifo", [deptBoard]);
		// Real child process + kill timeout: the old implementation blocked synchronously in readFileSync(FIFO) until a writer appeared, hanging the whole turn.
		const probe = join(dir, "read-probe.mjs");
		writeFileSync(
			probe,
			`import { readBoard, readDepartmentBoard } from ${JSON.stringify(join(SRC_ROOT, "team/team.ts"))};\n` +
				`import { ordonPaths } from ${JSON.stringify(join(SRC_ROOT, "project/paths.ts"))};\n` +
				`const paths = ordonPaths(${JSON.stringify(dir)});\n` +
				`process.stdout.write(JSON.stringify({ board: readBoard(paths), dept: readDepartmentBoard(paths, "docs") }));\n`,
			"utf8",
		);
		const child = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", "--import", LOADER, probe], {
			timeout: 15_000,
			killSignal: "SIGKILL",
			encoding: "utf8",
		});
		expect(child.error === undefined && child.status === 0, `reading the board on a FIFO must not block until killed: ${child.error?.message ?? `status ${child.status}`} / ${child.stderr}`).toBeTruthy();
		const out = JSON.parse(child.stdout);
		expect(out.board, `a root board occupied by a FIFO should return the empty string, actual ${JSON.stringify(out.board)}`).toBe("");
		expect(out.dept, `a department board occupied by a FIFO should return the empty string, actual ${JSON.stringify(out.dept)}`).toBe("");
		// Init: report only the degradation with path and reason (special file), and keep the FIFO placeholder as-is.
		const warnings = ensureDirs(paths);
		expect(warnings.length, `a FIFO placeholder must report exactly one degradation: ${JSON.stringify(warnings)}`).toBe(1);
		expect(warnings[0]!.includes("shared board unusable") && warnings[0]!.includes(paths.board) && warnings[0]!.includes("special file"), `the warning must include the path and reason: ${warnings[0]!}`).toBeTruthy();
		expect(lstatSync(paths.board).isFIFO(), "init must not delete or rewrite the FIFO placeholder").toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("seedNewTeamConfig & /ordon team create: snapshots merged project+global -> project -> global -> DEFAULT_CONFIG into teams/<name>/config.json and isolates existing teams from later changes", async () => {
	const { loadConfig, loadConfigForHost, seedNewTeamConfig, ConfigError, patchConfigFile, TEAM_CONFIG_SNAPSHOT_MARKER } = __load0;
	const { createTeamDir } = __load5;

	const dir = trackTemp(mkdtempSync(join(tmpdir(), "ordon-team-seed-")));
	const globalDir = trackTemp(mkdtempSync(join(tmpdir(), "ordon-team-seed-global-")));
	const globalFile = join(globalDir, "config.json");
	const prevGlobalEnv = process.env.PI_ORDON_GLOBAL_CONFIG;

	try {
		const defPaths = ordonPaths(dir, "default");
		ensureDirs(defPaths);
		writeFileSync(defPaths.team, JSON.stringify({ members: {} }), "utf8");

		const notes: Array<{ text: string; level?: string }> = [];
		const makeDeps = () =>
			({
				runtime: {
					config: { ...DEFAULT_CONFIG, language: "en" },
					paths: defPaths,
					stopAndWait: async () => {},
					worktreeList: () => [],
					discardAllWorktrees: () => ({ ok: true, dropped: 0, droppedIds: [], failed: [], message: "" }),
				},
				ui: { enter() {}, attach() {}, exit() {}, refresh() {} },
				ctx: {
					cwd: dir,
					ui: {
						notify: (text: string, level?: string) => notes.push({ text, level }),
						confirm: async () => true,
					},
				},
				resetAll: () => {},
				reviewPendingHire: async () => {},
				currentTeam: () => "default",
				switchTeam: async (name: string) => ({ ok: true, message: `switched ${name}` }),
			}) as unknown as Parameters<typeof runOrdonCommand>[1];

		// 1) Neither project nor global exists -> writes concrete DEFAULT_CONFIG to teams/t-default/config.json.
		process.env.PI_ORDON_GLOBAL_CONFIG = "none";
		await runOrdonCommand("team create t-default --stay", makeDeps());
		const tDefaultPaths = ordonPaths(dir, "t-default");
		expect(existsSync(tDefaultPaths.config)).toBe(true);
		expect(JSON.parse(readFileSync(tDefaultPaths.config, "utf8"))).toEqual({
			...DEFAULT_CONFIG,
			[TEAM_CONFIG_SNAPSHOT_MARKER]: true,
		});
		expect(notes.at(-1)?.text).toContain("default config");

		// 2) Only global exists -> copies global merged onto DEFAULT_CONFIG.
		writeFileSync(
			globalFile,
			JSON.stringify({
				language: "zh",
				rackSize: 4,
				roleModels: { worker: "g-worker", reviewer: "g-rev" },
			}),
			"utf8",
		);
		process.env.PI_ORDON_GLOBAL_CONFIG = globalFile;
		await runOrdonCommand("team create t-global --stay", makeDeps());
		const tGlobalPaths = ordonPaths(dir, "t-global");
		expect(existsSync(tGlobalPaths.config)).toBe(true);
		const tGlobalDisk = JSON.parse(readFileSync(tGlobalPaths.config, "utf8"));
		expect(tGlobalDisk.language).toBe("zh");
		expect(tGlobalDisk.rackSize).toBe(4);
		expect(tGlobalDisk.maxTeamSize).toBe(DEFAULT_CONFIG.maxTeamSize);
		expect(tGlobalDisk.roleModels).toEqual({ worker: "g-worker", reviewer: "g-rev" });
		expect(notes.at(-1)?.text).toContain("global config");

		// 3) Both global and project exist -> merges global -> project (project wins) into full concrete snapshot.
		writeFileSync(
			defPaths.projectConfig,
			JSON.stringify({
				maxTeamSize: 18,
				bossDelivery: "steer",
				roleModels: { worker: "p-worker" },
			}),
			"utf8",
		);
		await runOrdonCommand("team create t-merged --stay", makeDeps());
		const tMergedPaths = ordonPaths(dir, "t-merged");
		const tMergedDisk = JSON.parse(readFileSync(tMergedPaths.config, "utf8"));
		expect(tMergedDisk.language).toBe("zh"); // from global
		expect(tMergedDisk.rackSize).toBe(4); // from global
		expect(tMergedDisk.maxTeamSize).toBe(18); // from project
		expect(tMergedDisk.bossDelivery).toBe("steer"); // from project
		expect(tMergedDisk.roleModels).toEqual({ worker: "p-worker", reviewer: "g-rev" });
		expect(notes.at(-1)?.text).toContain("project+global config");

		// 4) Later mutations to project & global do NOT drift already-created teams (team > project > global)!
		// Newly added optional map keys must not leak into the seeded snapshot either.
		writeFileSync(
			defPaths.projectConfig,
			JSON.stringify({
				maxTeamSize: 99,
				language: "en",
				roleModels: { worker: "p-worker-v2", manager: "p-late-manager" },
				roleThinking: { manager: "high" },
				roleSkills: { explorer: ["p-late-skill"] },
				managerModels: { "1": "p-late-l1" },
				managerSkills: { "1": ["p-late-mgr-skill"] },
				rack: { env: { LATE: "1", WORKER_ENV: "changed" } },
				memberCompaction: { maxTokens: 250000, bili: false },
				gateQueue: { maxConcurrency: 3 },
				view: { ascii: true, motion: "off" },
			}),
			"utf8",
		);
		writeFileSync(
			globalFile,
			JSON.stringify({
				rackSize: 9,
				roleModels: { reviewer: "g-rev-v2" },
				roleSkills: { worker: ["g-late-skill"] },
				view: { ascii: true, motion: "on" },
			}),
			"utf8",
		);
		const loadedDefault = loadConfig(tDefaultPaths, globalFile);
		expect(loadedDefault.maxTeamSize).toBe(DEFAULT_CONFIG.maxTeamSize);
		expect(loadedDefault.language).toBe(DEFAULT_CONFIG.language);
		expect(loadedDefault.rackSize).toBe(DEFAULT_CONFIG.rackSize);
		expect(loadedDefault.roleModels).toBeUndefined();
		expect(loadedDefault.roleThinking).toBeUndefined();
		expect(loadedDefault.roleSkills).toBeUndefined();
		expect(loadedDefault.managerModels).toBeUndefined();
		expect(loadedDefault.managerSkills).toBeUndefined();
		expect(loadedDefault.rack).toBeUndefined();
		expect(loadedDefault.memberCompaction?.maxTokens).toBeUndefined();
		expect(loadedDefault.gateQueue).toBeUndefined();
		expect(loadedDefault.view).toBeUndefined();

		const loadedMerged = loadConfig(tMergedPaths, globalFile);
		expect(loadedMerged.maxTeamSize).toBe(18);
		expect(loadedMerged.language).toBe("zh");
		expect(loadedMerged.rackSize).toBe(4);
		expect(loadedMerged.roleModels).toEqual({ worker: "p-worker", reviewer: "g-rev" });
		expect(loadedMerged.roleThinking).toBeUndefined();
		expect(loadedMerged.roleSkills).toBeUndefined();
		expect(loadedMerged.managerModels).toBeUndefined();
		expect(loadedMerged.managerSkills).toBeUndefined();
		expect(loadedMerged.rack).toBeUndefined();
		expect(loadedMerged.memberCompaction?.maxTokens).toBeUndefined();
		expect(loadedMerged.gateQueue).toBeUndefined();
		expect(loadedMerged.view).toBeUndefined();

		// 4b) Settings write-back into the team layer keeps the snapshot marker & isolation and applies the patch.
		patchConfigFile(
			tMergedPaths.config,
			{
				maxTeamSize: 22,
				roleModels: { manager: "team-manager" },
				gateQueue: { maxConcurrency: 2 },
				view: { ascii: true },
			},
			{ clearWithNull: true },
		);
		const patchedRaw = JSON.parse(readFileSync(tMergedPaths.config, "utf8"));
		expect(patchedRaw[TEAM_CONFIG_SNAPSHOT_MARKER], "settings write-back must preserve the snapshot marker").toBe(true);
		const loadedPatched = loadConfig(tMergedPaths, globalFile);
		expect(loadedPatched.maxTeamSize).toBe(22);
		expect(loadedPatched.roleModels).toEqual({ worker: "p-worker", reviewer: "g-rev", manager: "team-manager" });
		expect(loadedPatched.gateQueue).toEqual({ maxConcurrency: 2 });
		expect(loadedPatched.view).toEqual({ ascii: true });
		expect(loadedPatched.roleSkills).toBeUndefined();
		expect(loadedPatched.rack).toBeUndefined();
		expect(loadedPatched.memberCompaction?.maxTokens).toBeUndefined();
		patchConfigFile(tMergedPaths.config, { roleModels: { manager: null } }, { clearWithNull: true });
		const loadedCleared = loadConfig(tMergedPaths, globalFile);
		expect(loadedCleared.roleModels, "clearing a team override writes a null sentinel that stays cleared in snapshot mode").toEqual({
			worker: "p-worker",
			reviewer: "g-rev",
		});

		// 4c) Legacy/hand-written team configs without the marker keep incremental global -> project -> team merging,
		// including map keys added by lower layers.
		const legacyPaths = ordonPaths(dir, "t-legacy");
		mkdirSync(legacyPaths.root, { recursive: true });
		writeFileSync(
			legacyPaths.config,
			JSON.stringify({ maxTeamSize: 55, roleModels: { worker: "legacy-worker" } }),
			"utf8",
		);
		const loadedLegacy = loadConfig(legacyPaths, globalFile);
		expect(loadedLegacy.maxTeamSize).toBe(55);
		expect(loadedLegacy.roleModels).toEqual({
			reviewer: "g-rev-v2",
			manager: "p-late-manager",
			worker: "legacy-worker",
		});
		expect(loadedLegacy.roleSkills).toEqual({ worker: ["g-late-skill"], explorer: ["p-late-skill"] });
		expect(loadedLegacy.memberCompaction?.maxTokens).toBe(250000);
		expect(loadedLegacy.gateQueue).toEqual({ maxConcurrency: 3 });
		expect(loadedLegacy.view).toEqual({ ascii: true, motion: "off" });

		// 5) Only project exists (global disabled) -> source === "project".
		const onlyProjPaths = createTeamDir(dir, "t-proj-only");
		const onlyProjSeed = seedNewTeamConfig(onlyProjPaths, "");
		expect(onlyProjSeed.source).toBe("project");
		expect(onlyProjSeed.config.maxTeamSize).toBe(99);
		expect(existsSync(onlyProjPaths.config)).toBe(true);

		// 6) Corrupt global config degrades gracefully with warning while seeding from project config.
		writeFileSync(globalFile, "{ broken json", "utf8");
		process.env.PI_ORDON_GLOBAL_CONFIG = globalFile;
		await runOrdonCommand("team create t-bad-global --stay", makeDeps());
		const tBadGlobalPaths = ordonPaths(dir, "t-bad-global");
		expect(existsSync(tBadGlobalPaths.config)).toBe(true);
		expect(JSON.parse(readFileSync(tBadGlobalPaths.config, "utf8")).maxTeamSize).toBe(99);
		expect(notes.some((n) => n.level === "warning" && n.text.includes("unreadable global config"))).toBe(true);

		// 7) Corrupt project config fails closed WITHOUT leaving an orphan team directory behind!
		writeFileSync(defPaths.projectConfig, "{ broken project", "utf8");
		const badProjCandidate = ordonPaths(dir, "t-bad-proj");
		expect(() => seedNewTeamConfig(badProjCandidate, "")).toThrow(ConfigError);
		await runOrdonCommand("team create t-bad-proj --stay", makeDeps());
		expect(existsSync(badProjCandidate.root)).toBe(false);
		expect(notes.at(-1)?.level).toBe("error");

		// 8) Snapshot team short-circuits before reading global/project: corrupt lower-layer files neither throw nor break loading.
		const snapshotWithBrokenLower = loadConfig(tMergedPaths, globalFile);
		expect(snapshotWithBrokenLower.maxTeamSize).toBe(22);
		expect(snapshotWithBrokenLower.view).toEqual({ ascii: true });
		const hostSnapshot = loadConfigForHost(tMergedPaths, globalFile);
		expect(hostSnapshot.config.maxTeamSize).toBe(22);
		expect(hostSnapshot.globalError).toBeUndefined();
		expect(() => loadConfig(defPaths, globalFile)).toThrow(ConfigError);
	} finally {
		if (prevGlobalEnv === undefined) delete process.env.PI_ORDON_GLOBAL_CONFIG;
		else process.env.PI_ORDON_GLOBAL_CONFIG = prevGlobalEnv;
		rmSync(dir, { recursive: true, force: true });
		rmSync(globalDir, { recursive: true, force: true });
	}
});

