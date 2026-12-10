/** Migrated from the old `scripts/unit/project-state.mjs` (native Vitest); case titles kept verbatim. */
import { afterEach, expect, it, vi } from "vitest";
import * as __load20 from "../../src/extension/plan-entry.js";
import * as __load17 from "../../src/extension/steward.js";
import * as __load21 from "../../src/project/atomic-file.js";
import * as __load0 from "../../src/project/config.js";
import * as __load9 from "../../src/project/lock.js";
import * as __load5 from "../../src/project/paths.js";
import type { StewardPaths } from "../../src/project/paths.js";
import { stewardPaths } from "../../src/project/paths.js";
import * as __load18 from "../../src/prompts/boss.js";
import * as __load16 from "../../src/rack/worktree-guard.js";
import * as __load14 from "../../src/team/team.js";
import { ensureDirs, readBoard } from "../../src/team/team.js";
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
const LOADER = fileURLToPath(new URL("../helpers/ts-loader.mjs", import.meta.url));
const SRC_ROOT = fileURLToPath(new URL("../../src", import.meta.url));

/** Test doubles for the ExtensionAPI / context of the `/steward` command cases (only the subset the cases call). */
type StewardCtxShape = {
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
type CommandShape = { handler: (args: string, ctx: StewardCtxShape) => Promise<void> | void };
type HandlerShape = (event: unknown, ctx: StewardCtxShape) => unknown;

/**
 * Every temp dir created via `mkdtempSync` in this file registers here and `afterEach` removes the leftovers.
 *
 * The in-case `try/finally rmSync` blocks all stay (fail fast); this only covers "an assertion blew up first"
 * or "a newly added one-off repo forgot its finally", so a full run leaves no `steward-*` debris in `/tmp`.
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

/** The pi-steward repo root (for cases that need the real repo / CLI scripts). */
const root = fileURLToPath(new URL("../../", import.meta.url));

/** A one-off git repo (worktree cases need a real repo; the boundary forbids touching `test/helpers/`, so this file keeps its own). */
const freshRepo = (tag: string, withGit = true): string => {
	const dir = trackTemp(mkdtempSync(join(tmpdir(), `steward-${tag}-`)));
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

it("锁不可用：SQLITE_READONLY(errcode 8) 与未知错误码的映射边界（合成错误码）", async () => {
	const { describeLockUnavailable, LockUnavailableError } = __load9;
	const lockFile = "/x/state.sqlite";
	// The real error object on-disk SQLite produces when writing a journal on a read-only lock file / read-only mount (Node sqlite code/errcode shape).
	const readonlyError = Object.assign(new Error("attempt to write a readonly database"), {
		code: "ERR_SQLITE_ERROR",
		errcode: 8,
	});
	expect(readonlyError.message, "前置：合成错误必须就是 SQLite 的裸文本（旧码会把它原样交给用户）").toBe("attempt to write a readonly database");
	const mapped = describeLockUnavailable(lockFile, readonlyError);
	expect(mapped instanceof LockUnavailableError, `SQLITE_READONLY 必须映射成 LockUnavailableError，实际：${mapped}`).toBeTruthy();
	expect(mapped!.message.includes("SQLITE_READONLY") && mapped!.message.includes(lockFile), `必须点名 SQLITE_READONLY 与锁路径：${mapped!.message}`).toBeTruthy();
	expect(!/attempt to write a readonly database/i.test(mapped!.message), `不得把裸 SQLite 文本当错误信息：${mapped!.message}`).toBeTruthy();
	// Unknown errors pass through untouched: unmatched failures are never masked, and a lock race (errcode 5/6 = SQLITE_BUSY/LOCKED) must never count as "lock unavailable".
	expect(describeLockUnavailable(lockFile, { code: "EWEIRD" }), "未知 code 必须返回 undefined").toBe(undefined);
	expect(describeLockUnavailable(lockFile, { errcode: 5 }), "errcode 5 是抢锁失败，不能算锁不可用").toBe(undefined);
	expect(describeLockUnavailable(lockFile, { errcode: 6 }), "errcode 6 是抢锁失败，不能算锁不可用").toBe(undefined);
	expect(describeLockUnavailable(lockFile, {} ), "无 code/errcode 必须原样放过").toBe(undefined);
});

it("多团队：目录、独立日志、锁与 clear/delete 严格隔离", async () => {
	
	const {
		stewardPaths,
		createTeamDir,
		listTeamNames,
		readActiveTeam,
		writeActiveTeam,
		wipeStewardState,
		deleteTeamState,
		normalizeTeamName,
	} = __load5;
	const { ensureDirs, saveTeam, loadTeam } = __load14;

	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-multiteam-")));
	try {
		const defPaths = stewardPaths(dir, "default");
		ensureDirs(defPaths);
		saveTeam(defPaths, {
			...loadTeam(defPaths),
			members: { w0: { name: "w0", codename: "老默", role: "worker", department: "", hiredAt: "", sessionFile: "", generation: 1 } },
		});
		writeFileSync(defPaths.tokenTrace, '{"default":1}\n', "utf8");
		writeFileSync(defPaths.metrics, '{"default":1}\n', "utf8");

		const alphaPaths = createTeamDir(dir, "alpha");
		const betaPaths = createTeamDir(dir, "beta");
		ensureDirs(alphaPaths);
		ensureDirs(betaPaths);
		saveTeam(alphaPaths, {
			...loadTeam(alphaPaths),
			members: { w1: { name: "w1", codename: "小满", role: "worker", department: "", hiredAt: "", sessionFile: "", generation: 1 } },
		});
		writeFileSync(alphaPaths.tokenTrace, '{"alpha":1}\n', "utf8");
		writeFileSync(betaPaths.tokenTrace, '{"beta":1}\n', "utf8");

		expect(alphaPaths.logs !== defPaths.logs && alphaPaths.logs !== betaPaths.logs, "各团队 logs 目录必须独立").toBeTruthy();
		expect(alphaPaths.locks !== defPaths.locks && alphaPaths.locks !== betaPaths.locks, "各团队锁目录必须独立").toBeTruthy();
		expect(JSON.stringify(listTeamNames(dir)), "listTeamNames 应列出 default 与所有命名团队").toBe(JSON.stringify(["default", "alpha", "beta"]));

		writeActiveTeam(dir, "beta");
		expect(readActiveTeam(dir), "active-team 指针应持久化").toBe("beta");

		// Clearing default must not wipe alpha / beta or their logs.
		wipeStewardState(dir, "default");
		expect(!existsSync(defPaths.tokenTrace) && !existsSync(defPaths.team), "clear default 应清除 default 的花名册与日志").toBeTruthy();
		expect(readFileSync(alphaPaths.tokenTrace, "utf8").includes("alpha"), "clear default 绝不能影响 alpha 日志").toBeTruthy();
		expect(readFileSync(betaPaths.tokenTrace, "utf8").includes("beta"), "clear default 绝不能影响 beta 日志").toBeTruthy();
		expect(readActiveTeam(dir), "clear default 不应破坏 active-team 指针").toBe("beta");

		// Clearing alpha wipes only alpha's content, keeps the alpha team dir and leaves beta alone.
		wipeStewardState(dir, "alpha");
		expect(existsSync(alphaPaths.root) && !existsSync(alphaPaths.tokenTrace), "clear alpha 应清空其日志并保留空团队目录").toBeTruthy();
		expect(readFileSync(betaPaths.tokenTrace, "utf8").includes("beta"), "clear alpha 不得影响 beta").toBeTruthy();

		// Deleting the currently active beta removes its dir and falls active-team back to default; the resident lock written by saveTeam must stay.
		deleteTeamState(dir, "beta");
		expect(!existsSync(betaPaths.root), "deleteTeamState 应彻底移除 beta 目录").toBeTruthy();
		expect(existsSync(join(betaPaths.locks, "state.sqlite")), "常驻 state.sqlite 不得随团队删除被删（同名重建会换 inode 并发双持锁）").toBeTruthy();
		expect(existsSync(join(alphaPaths.locks, "state.sqlite")), "删除 beta 不得回收其他团队的锁文件").toBeTruthy();
		expect(readActiveTeam(dir), "删除当前激活团队后 active-team 应回退 default").toBe("default");

		// Deleting default and an illegal team name are refused.
		let rejectedDefault = false;
		try {
			deleteTeamState(dir, "default");
		} catch {
			rejectedDefault = true;
		}
		expect(rejectedDefault, "必须拒绝删除内置 default 团队").toBeTruthy();
		let rejectedBad = false;
		try {
			normalizeTeamName("../evil");
		} catch {
			rejectedBad = true;
		}
		expect(rejectedBad, "必须拒绝路径穿越团队名").toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("多团队：deleteTeamState 不碰锁目录（常驻锁与旁路锁字节/inode 均不变）", async () => {
	
	const { createTeamDir, deleteTeamState, readActiveTeam, writeActiveTeam } = __load5;
	const { withStateLock, withWorktreeLockRegistry } = __load9;
	const { ensureDirs } = __load14;

	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-team-locks-")));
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
		expect(!existsSync(betaPaths.root), "deleteTeamState 必须移除团队状态目录").toBeTruthy();
		// The lock dir is kept whole: resident locks, sidecar locks and side files are never deleted (nor given a new inode).
		for (const [key, path] of Object.entries(watched)) {
			expect(existsSync(path), `删除团队不得删除锁文件（${key}：${path}）`).toBeTruthy();
			const now = snap(path);
			expect(now.inode, `锁文件 inode 不得变化（${key}：${before[key]!.inode} → ${now.inode}）`).toBe(before[key]!.inode);
			expect(now.data, `锁文件字节不得变化（${key}）`).toBe(before[key]!.data);
		}
		expect(readActiveTeam(dir), "删除当前激活团队后 active-team 应回退 default").toBe("default");

		// Re-creating a team with the same name: a new dir but the same resident lock file (same inode), locking works as usual, no double-inode concurrency.
		const betaAgain = createTeamDir(dir, "beta");
		expect(betaAgain.locks, "同名重建必须回到同一锁目录").toBe(betaPaths.locks);
		expect(inodeOf(stateLock), "同名重建必须复用同一常驻锁文件（inode 不变）").toBe(before.stateLock!.inode);
		withStateLock(betaAgain, () => {});
		withWorktreeLockRegistry(join(betaAgain.locks, "worktree-new.sqlite"), () => {});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("多团队：三层配置继承（全局 → 项目 → 团队）与 PI_STEWARD_TEAM 隔离", async () => {
	
	const { stewardPaths, createTeamDir, writeActiveTeam } = __load5;
	const { loadConfig } = __load0;

	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-multiteam-cfg-")));
	const globalDir = trackTemp(mkdtempSync(join(tmpdir(), "steward-multiteam-global-")));
	const globalFile = join(globalDir, "config.json");
	const prevEnv = process.env.PI_STEWARD_TEAM;
	try {
		writeFileSync(
			globalFile,
			JSON.stringify({ rackSize: 3, bossDelivery: "queue", roleModels: { worker: "g-worker", reviewer: "g-rev", planner: "g-plan", manager: "g-manager" }, roleThinking: { worker: "medium", reviewer: "high", manager: "high" } }),
			"utf8",
		);
		const defPaths = stewardPaths(dir, "default");
		mkdirSync(join(dir, ".pi/steward"), { recursive: true });
		writeFileSync(
			defPaths.projectConfig,
			JSON.stringify({ bossDelivery: "steer", roleModels: { worker: "p-worker", planner: false, manager: "" }, roleThinking: { worker: "medum", manager: null } }),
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
				defCfg.roleModels?.planner === "g-plan" &&
				defCfg.roleThinking?.worker === "medium" &&
				defCfg.roleThinking?.reviewer === "high" &&
				!defCfg.roleModels?.manager &&
				!defCfg.roleThinking?.manager, `default 团队应合并全局+项目配置，非法项目值回退全局：${JSON.stringify(defCfg)}`).toBeTruthy();
		expect(fastCfg.rackSize === 3 &&
				fastCfg.bossDelivery === "steer" &&
				fastCfg.maxTeamSize === 12 &&
				fastCfg.roleModels?.worker === "t-worker" &&
				fastCfg.roleModels?.reviewer === "g-rev" &&
				fastCfg.roleModels?.planner === "g-plan" &&
				fastCfg.roleThinking?.worker === "medium" &&
				fastCfg.roleThinking?.reviewer === "high" &&
				!fastCfg.roleModels?.manager &&
				!fastCfg.roleThinking?.manager, `命名团队应按 全局→项目→团队 三层继承，非法团队值回退上级：${JSON.stringify(fastCfg)}`).toBeTruthy();

		writeActiveTeam(dir, "default");
		process.env.PI_STEWARD_TEAM = "fast";
		expect(stewardPaths(dir).teamName, "PI_STEWARD_TEAM 应覆盖 active-team 指针").toBe("fast");
		expect(stewardPaths(dir, "default").teamName, "显式 teamName 应优先于环境变量").toBe("default");
	} finally {
		if (prevEnv === undefined) delete process.env.PI_STEWARD_TEAM;
		else process.env.PI_STEWARD_TEAM = prevEnv;
		rmSync(dir, { recursive: true, force: true });
		rmSync(globalDir, { recursive: true, force: true });
	}
});

it("多团队：worktree 目录、分支前缀与清理按团队隔离互不干扰", async () => {
	const { createTeamDir, wipeStewardState, worktreeArtifacts } = __load5;
	const { createWorktree, loadWorktrees, removeWorktree, worktreeBranch } = __load15;
	const { isIsolatedWorktreeDir } = __load16;

	const repo = freshRepo("multiteam-wt", true);
	createTeamDir(repo, "alpha");
	const recDef = createWorktree({ root: repo, taskId: "t-same", teamName: "default" });
	const recAlpha = createWorktree({ root: repo, taskId: "t-same", teamName: "alpha" });

	expect(recDef.branch, `default 分支应保持 steward/t-same：${recDef.branch}`).toBe("steward/t-same");
	expect(recAlpha.branch === worktreeBranch("t-same", "alpha") && recAlpha.branch === "steward-team/alpha/t-same", `alpha 分支应带团队隔离前缀：${recAlpha.branch}`).toBeTruthy();
	expect(recDef.path !== recAlpha.path && recAlpha.path.includes("/teams/alpha/worktrees/"), `alpha worktree 路径应独立：${recAlpha.path}`).toBeTruthy();
	expect(isIsolatedWorktreeDir(recAlpha.path), "worktree-guard 必须识别命名团队下的 worktree 目录").toBeTruthy();

	expect(loadWorktrees(repo, "default").length === 1 && loadWorktrees(repo, "default")[0]!.branch === recDef.branch, "default 视图只见 default worktree").toBeTruthy();
	expect(loadWorktrees(repo, "alpha").length === 1 && loadWorktrees(repo, "alpha")[0]!.branch === recAlpha.branch, "alpha 视图只见 alpha worktree").toBeTruthy();

	// After removing default's worktree, clearing default must not be blocked by alpha's worktree nor wipe alpha.
	expect(removeWorktree(recDef, { force: true }).ok, "应能移除 default worktree").toBeTruthy();
	expect(worktreeArtifacts(repo, "default").length === 0 && worktreeArtifacts(repo, "alpha").length > 0, "worktreeArtifacts 应按团队独立统计").toBeTruthy();
	wipeStewardState(repo, "default");
	expect(existsSync(recAlpha.path), "clear default 后 alpha 的 worktree 必须完好保留").toBeTruthy();
	expect(removeWorktree(recAlpha, { force: true, teamName: "alpha" }).ok, "清理 alpha worktree").toBeTruthy();
});

it("多团队：仅用户可通过 /steward team 切换，对 Boss 透明且各团队独立记录 token-trace", async () => {
	const { execFileSync } = await import("node:child_process");
	const { default: registerSteward } = __load17;
	const { buildBossPrompt } = __load18;
	const { stewardPaths, readActiveTeam } = __load5;
	const { StewardPanel } = __load19;

	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-multiteam-ext-")));
	const prevEnv = process.env.PI_STEWARD_TEAM;
	delete process.env.PI_STEWARD_TEAM;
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
	} as unknown as Parameters<typeof registerSteward>[0];
	const notices: { text: string; level?: string }[] = [];
	const ctx: StewardCtxShape = {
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
		registerSteward(pi);
		// 1) Boss tools must not contain multi-team management tools (transparent to boss).
		expect(!tools.some((t) => /team/i.test(t.name)), `Boss 工具集不应暴露任何多团队切换/管理接口：${tools.map((t) => t.name).join(", ")}`).toBeTruthy();

		const cmd = commands.get("steward")!;
		expect(cmd, "应注册 /steward 命令").toBeTruthy();

		// 2) Create and switch to the named team perf.
		await cmd.handler("team create perf", ctx);
		expect(readActiveTeam(dir), "创建后应自动切换到 perf 并更新 active-team").toBe("perf");
		expect(sentUserMessages.length, "切换团队绝不向 Boss 对话注入系统消息").toBe(0);

		// 3) Neither the boss prompt nor the dynamic state block mentions perf or any multi-team wording.
		const perfPaths = stewardPaths(dir, "perf");
		const bossPrompt = buildBossPrompt(perfPaths);
		expect(!bossPrompt.includes("perf") && !bossPrompt.includes("teams/"), "Boss 系统提示词应对团队名透明").toBeTruthy();
		const ctxResult = handlers.get("context_with_system")?.[0]?.({ messages: [{ role: "user", content: "hi" }] }, ctx);
		expect(!JSON.stringify(ctxResult ?? "").includes("perf"), "动态状态块不应向 Boss 暴露团队名").toBeTruthy();

		// 4) The user-side TUI status line shows [perf]; the default team shows no label.
		const theme = { fg: (_c: string, t: string) => t, bold: (t: string) => t } as unknown as ConstructorParameters<typeof StewardPanel>[1];
		const panelArgs = { lines: () => [], focus: undefined, currentTask: undefined };
		const perfPanel = new StewardPanel({ ...panelArgs, paths: { teamName: "perf" } as unknown as StewardPaths } as unknown as ConstructorParameters<typeof StewardPanel>[0], theme, () => false, () => "zh");
		const defPanel = new StewardPanel({ ...panelArgs, paths: { teamName: "default" } as unknown as StewardPaths } as unknown as ConstructorParameters<typeof StewardPanel>[0], theme, () => false, () => "zh");
		expect(perfPanel.render(100).join("\n").includes("steward [perf]"), "非默认团队在用户状态条应显示 [perf]").toBeTruthy();
		expect(!defPanel.render(100).join("\n").includes("[default]"), "默认团队状态条保持原样不加 [default]").toBeTruthy();

		// 5) analyze-tokens --team should read the named team's own logs.
		mkdirSync(perfPaths.logs, { recursive: true });
		writeFileSync(
			perfPaths.tokenTrace,
			`${JSON.stringify({
				version: 1,
				ts: Date.now(),
				kind: "turn",
				agent: { name: "w1", codename: "小满", role: "worker", department: "" },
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
		expect(parsed.summary.totals.records === 1 && parsed.source.includes("/teams/perf/logs/token-trace.jsonl"), `analyze-tokens --team perf 应读取 perf 独立日志：${reportJson}`).toBeTruthy();

		// 6) Deleting the current team perf falls back to default automatically.
		await cmd.handler("team delete perf", ctx);
		expect(readActiveTeam(dir) === "default" && !existsSync(perfPaths.root), "删除当前团队后应切回 default 并移除目录").toBeTruthy();

		// Clean up the extension shutdown.
		for (const fn of handlers.get("session_shutdown") ?? []) await fn({ reason: "exit" }, ctx);
	} finally {
		if (prevEnv === undefined) delete process.env.PI_STEWARD_TEAM;
		else process.env.PI_STEWARD_TEAM = prevEnv;
		rmSync(dir, { recursive: true, force: true });
	}
});

it("多团队：team delete --force 只清目标团队的隔离目录与分支，不波及其他团队", async () => {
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
	const registerSteward = (__load17).default;
	const pi = {
		registerCommand: (name: string, def: CommandShape) => commands.set(name, def),
		registerTool: () => {},
		on: () => {},
	} as unknown as Parameters<typeof registerSteward>[0];
	registerSteward(pi);
	const cmd = commands.get("steward")!;
	const ctx: StewardCtxShape = {
		cwd: dir,
		sessionManager: { getSessionId: () => "sess-mt-2", getSessionFile: () => join(dir, "boss-session.jsonl"), getEntries: () => [] },
		ui: { notify: (msg: string) => notes.push(msg), confirm: async () => true, theme: { fg: (_c: string, t: string) => t, bold: (t: string) => t } },
	};
	try {
		// Switch to alpha first, then delete beta (not the current team): this goes through commands.ts's per-entry removeWorktree branch.
		await cmd.handler("team use alpha", ctx);
		notes.length = 0;
		await cmd.handler("team delete beta --force", ctx);
		expect(!existsSync(join(dir, ".pi/steward/teams/beta")), `beta 团队目录应被删除：${notes.join(" | ")}`).toBeTruthy();
		expect(existsSync(alphaRec.path) && hasBranch(alphaRec.branch), "删除 beta 绝不能波及 alpha 的隔离目录与分支").toBeTruthy();
		expect(!existsSync(betaRec.path) && !hasBranch(betaRec.branch), `beta 的隔离目录与分支应一并清理：${notes.join(" | ")}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("锁加固：worktree-locks 注册表持久化防 POSIX 竞态、createWorktree 索引失败回滚、fire 交接簿异常不丢内存清理", async () => {
	const { hireMembers, saveTeam, loadTeam, ensureDirs } = __load14;
	const { stewardPaths } = __load5;
	const { acquireWorktreeLock, removeHeldLockFile, createWorktree, worktreeLockFile, git } = __load15;
	const { spawn } = await import("node:child_process");

	// 1) worktree-locks.sqlite serialisation guard: after reclaiming a single worktree-*.sqlite the resident registry lock file stays
	const dir1 = trackTemp(mkdtempSync(join(tmpdir(), "steward-wt-reg-")));
	try {
		const paths = stewardPaths(dir1);
		const lockPath = worktreeLockFile(dir1, "t-reg-1");
		const release = acquireWorktreeLock(lockPath, "exclusive");
		expect(existsSync(join(paths.locks, "worktree-locks.sqlite")), "应创建常驻 worktree-locks.sqlite 注册表锁").toBeTruthy();
		expect(removeHeldLockFile(lockPath, release), "受注册表锁保护的 removeHeldLockFile 应回收无主任务锁").toBeTruthy();
		expect(!existsSync(lockPath), "目标 worktree-*.sqlite 应已清理").toBeTruthy();
		expect(existsSync(join(paths.locks, "worktree-locks.sqlite")), "常驻注册表锁文件本身绝不能被删除").toBeTruthy();
	} finally {
		rmSync(dir1, { recursive: true, force: true });
	}

	// 2) When createWorktree hits a lock failure while writing the index it rolls back the checkout and branch it just built (never poisoning the taskId permanently)
	const dir2 = freshRepo("wt-rollback-busy", true);
	let holder: ReturnType<typeof import("node:child_process").spawn> | undefined;
	try {
		const paths2 = stewardPaths(dir2);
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
		expect(createErr, "state.sqlite 被占时 createWorktree 应抛错").toBeTruthy();
		expect(!git(dir2, ["show-ref", "--verify", "--quiet", "refs/heads/steward/t-rollback-1"]).ok, "写索引失败后必须回滚刚建出的孤儿分支").toBeTruthy();
		expect(!existsSync(join(paths2.root, "worktrees", "t-rollback-1")), "写索引失败后必须回滚刚建出的 checkout 目录").toBeTruthy();
		holder.kill("SIGKILL");
		holder = undefined;
		// After the lock is released the same taskId can be created normally again (unpoisoned)
		const rec = createWorktree({ root: dir2, taskId: "t-rollback-1" });
		expect(existsSync(rec.path), "释放锁后同 taskId 应能正常建 worktree").toBeTruthy();
	} finally {
		holder?.kill("SIGKILL");
		rmSync(dir2, { recursive: true, force: true });
	}

	// 3) After fire() commits the roster it must not report a bogus failure or skip in-memory cleanup even when vacateDepartment fails
	const dir3 = trackTemp(mkdtempSync(join(tmpdir(), "steward-fire-vacate-")));
	try {
		const paths3 = stewardPaths(dir3);
		ensureDirs(paths3);
		const team = loadTeam(paths3);
		hireMembers(team, paths3, [
			{ name: "m1", codename: "周宁", role: "manager", department: "eng" },
			{ name: "w1", codename: "阿一", role: "worker", department: "eng" },
		]);
		team.departments = [{ name: "eng", manager: "m1", members: ["m1", "w1"] }];
		saveTeam(paths3, team);
		// Occupy handover.json with a directory to simulate a vacateDepartment write / lock failure
		mkdirSync(join(paths3.root, "handover.json"), { recursive: true });

		const forgotten: string[] = [];
		const rt = new runtimeModule.StewardRuntime({ cwd: dir3, deliverToBoss: () => {}, onChange: () => {} });
		rt.pool.forget = (name: string) => { forgotten.push(name); };
		try {
			const res = await rt.fire(["m1"]);
			expect(res.ok, `花名册已提交后，vacateDepartment 失败不得谎报失败：${res.message}`).toBeTruthy();
			expect(res.message.includes("failed to register vacancy"), `应附带交接簿告警：${res.message}`).toBeTruthy();
			expect(forgotten.includes("m1"), "仍必须完成 pool.forget 等内存清理").toBeTruthy();
			expect(!loadTeam(paths3).members.m1, "m1 应已从花名册移除").toBeTruthy();
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir3, { recursive: true, force: true });
	}
});

it("子目录启动（cwd ≠ repoRoot）：worktree 与索引锚定 cwd，worktreeArtifacts 兼容拦截仓库根遗留且隔离兄弟子包", async () => {
	const { worktreeArtifacts, wipeStewardState, deleteTeamState, createTeamDir } = __load5;
	const { createWorktree, loadWorktrees, removeWorktree } = __load15;

	const repo = freshRepo("monorepo-subdir", true);
	const pkgA = join(repo, "packages", "app-a");
	const pkgB = join(repo, "packages", "app-b");
	mkdirSync(pkgA, { recursive: true });
	mkdirSync(pkgB, { recursive: true });
	try {
		// 1) Create a worktree under the sub-dir pkgA: the checkout and index anchor at pkgA/.pi/steward/, while the git root is still repo
		const recA = createWorktree({ root: pkgA, taskId: "t-pkg-a" });
		expect(recA.root, `record.root 应为 git 仓根：${recA.root}`).toBe(repo);
		expect(recA.stateRoot === pkgA && recA.path.startsWith(join(pkgA, ".pi", "steward")), `worktree 应锚定在子目录 cwd：${recA.path}`).toBeTruthy();
		expect(loadWorktrees(pkgA).some((r) => r.taskId === "t-pkg-a"), "loadWorktrees(pkgA) 应看到 pkgA 的 worktree").toBeTruthy();
		expect(worktreeArtifacts(pkgA).length, "worktreeArtifacts(pkgA) 应命中未清理 worktree").toBeGreaterThan(0);
		expect(worktreeArtifacts(pkgB).length, "兄弟子包 pkgB 不应误见 pkgA 的 worktree").toBe(0);

		// wipeStewardState(pkgA) must be blocked by the outstanding worktree
		let blockedA = false;
		try {
			wipeStewardState(pkgA);
		} catch (err) {
			blockedA = String((err as Error).message).includes("worktree");
		}
		expect(blockedA, "子目录 wipeStewardState 必须拦截本子目录未处理 worktree").toBeTruthy();

		// 2) Legacy compatibility: an unmerged worktree left under repo/.pi/steward/teams/legacy likewise blocks deleteTeamState("legacy") from sub-dir pkgB
		createTeamDir(pkgB, "legacy");
		const recRootLegacy = createWorktree({ root: repo, taskId: "t-root-legacy", teamName: "legacy" });
		expect(loadWorktrees(pkgB, "legacy").some((r) => r.taskId === "t-root-legacy"), "子目录 loadWorktrees 应兼容发现仓根遗留 worktree").toBeTruthy();
		expect(worktreeArtifacts(pkgB, "legacy").length, "子目录 worktreeArtifacts 应兼容拦截仓根遗留 worktree").toBeGreaterThan(0);
		let blockedLegacy = false;
		try {
			deleteTeamState(pkgB, "legacy");
		} catch (err) {
			blockedLegacy = String((err as Error).message).includes("worktree");
		}
		expect(blockedLegacy, "子目录 deleteTeamState 绝不能绕过仓根遗留 worktree 保护").toBeTruthy();

		// After cleanup both locations clear without trouble
		expect(removeWorktree(recA, { force: true }).ok, "清理 recA").toBeTruthy();
		expect(removeWorktree(recRootLegacy, { force: true, teamName: "legacy" }).ok, "清理 recRootLegacy").toBeTruthy();
		expect(worktreeArtifacts(pkgA).length === 0 && worktreeArtifacts(pkgB, "legacy").length === 0, "清理后应无残留 worktree").toBeTruthy();
		deleteTeamState(pkgB, "legacy");
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

it("StatusTracker.onActiveMs 接线：成员累计活跃时长单调持久化至 team.json 并跨重启保留", async () => {
	const { hireMembers, saveTeam, loadTeam, ensureDirs } = __load14;
	const { stewardPaths } = __load5;
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-active-ms-")));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w1", codename: "小满", role: "worker", department: "" }]);
		saveTeam(paths, team);

		const rt = new runtimeModule.StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
		try {
			rt.tracker.begin("w1", "t-active-1");
			await new Promise((resolve) => setTimeout(resolve, 25));
			rt.tracker.finish("w1");
			const afterFirst = loadTeam(paths).members.w1?.totalActiveMs ?? 0;
			expect(afterFirst, `第一轮结束后 team.json 应持久化 totalActiveMs > 0，实际 ${afterFirst}`).toBeGreaterThan(0);

			rt.tracker.begin("w1", "t-active-2");
			await new Promise((resolve) => setTimeout(resolve, 25));
			rt.tracker.finish("w1");
			const afterSecond = loadTeam(paths).members.w1?.totalActiveMs ?? 0;
			expect(afterSecond, `第二轮结束后 totalActiveMs 应单调递增（${afterFirst} → ${afterSecond}）`).toBeGreaterThan(afterFirst);
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("Pause 持久化 + 释放 waitBarriers、PlanEntry 按 teamName 隔离、退出/切队保留 Boss 缓冲", async () => {
	const { hireMembers, saveTeam, loadTeam, ensureDirs } = __load14;
	const { stewardPaths } = __load5;
	const { writePlanEntry, readPlanEntry } = __load20;

	// 1) PlanEntry is isolated by teamName (old entries without teamName belong to default)
	const branch: { type: string; customType: string; data: unknown }[] = [];
	type PlanPi = Parameters<typeof writePlanEntry>[0];
	type PlanCtx = Parameters<typeof readPlanEntry>[0];
	const fakePi = {
		appendEntry: (customType: string, data: unknown) => branch.push({ type: "custom", customType, data }),
	} as unknown as PlanPi;
	const fakeCtx = { sessionManager: { getBranch: () => branch } } as unknown as PlanCtx;
	writePlanEntry(fakePi, { task: "默认团队目标" }); // legacy has no teamName
	writePlanEntry(fakePi, { teamName: "alpha", taskId: "t-alpha", task: "Alpha 专属目标" });
	expect(readPlanEntry(fakeCtx, "alpha")?.task, "alpha 应读到自身 PlanEntry").toBe("Alpha 专属目标");
	expect(readPlanEntry(fakeCtx, "default")?.task, "default 应兼容读到无 teamName 的旧条目").toBe("默认团队目标");
	expect(readPlanEntry(fakeCtx, "beta"), "空团队 beta 不得串扰读到 default/alpha 的 PlanEntry").toBe(undefined);

	// 2) Pause persistence + waitBarriers release + restart recovers talk-only members + boss buffer replays from disk
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-pause-persist-")));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w1", codename: "小满", role: "worker", department: "" }]);
		saveTeam(paths, team);

		const rt1 = new runtimeModule.StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
		rt1.pool.abort = async () => {};
		rt1.pool.setContext = async () => {};
		try {
			// Simulate a talk-only running member (no task ledger row) plus one undelivered boss receipt buffer while boss runs
			rt1.tracker.begin("w1");
			rt1.setBossState("running");
			rt1.announceToBoss("关闸前待投回执-1", false);
			const paused = await rt1.pauseWork("用户临时暂停");
			expect(paused.ok && rt1.isPaused, `暂停应成功：${paused.message}`).toBeTruthy();
			expect(existsSync(join(paths.root, "pause-state.json")), "暂停态应原子落盘至 pause-state.json").toBeTruthy();
			expect(rt1.persistBossBuffer(), "退出前 persistBossBuffer 应保存 1 条未投出 Boss 回执").toBe(1);
			expect(existsSync(join(paths.root, "boss-buffer.json")), "boss-buffer.json 应已落盘").toBeTruthy();
		} finally {
			rt1.stop();
		}

		// Simulate a restart / reload creating a new StewardRuntime: pause state, talk-only members and the boss buffer are restored automatically
		const replayed: { text: string; mode?: string }[] = [];
		const rt2 = new runtimeModule.StewardRuntime({
			cwd: dir,
			deliverToBoss: (text, mode) => { replayed.push({ text, mode }); },
			onChange: () => {},
		});
		const woken: { who: string; text: string }[] = [];
		rt2.pool.setContext = async () => {};
		rt2.pool.insert = async (who, text) => { woken.push({ who, text }); return ""; };
		try {
			expect(rt2.isPaused, "重启后应保持暂停态，绝不蒸发").toBeTruthy();
			expect(rt2.flushReplayedBoss() === true && replayed.some((r) => r.text.includes("关闸前待投回执-1")), `重启后应重放持久化 Boss 缓冲：${JSON.stringify(replayed)}`).toBeTruthy();
			expect(!existsSync(join(paths.root, "boss-buffer.json")), "重放加载后应清理 boss-buffer.json").toBeTruthy();

			rt2.tracker.markPaused("w1");
			const resumed = await rt2.resumeWork();
			expect(resumed.ok && !rt2.isPaused, `恢复工作应成功：${resumed.message}`).toBeTruthy();
			expect(woken.some((w) => w.who === "w1"), `恢复工作应唤醒重启前暂停的 talk-only 成员 w1：${JSON.stringify(woken)}`).toBeTruthy();
			expect(!existsSync(join(paths.root, "pause-state.json")), "恢复后应清理 pause-state.json").toBeTruthy();
		} finally {
			rt2.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("paths：active-team 指针 rename 失败只清理本次 tmp，旧指针与原始错误都保留", async () => {
	
	const { writeActiveTeam, activeTeamFile } = __load5;
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-active-team-tmp-")));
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
		expect(failed, "目标被目录占住时写指针必须失败（旧码 rename 抛错但留下 tmp）").toBeTruthy();
		expect(statSync(file).isDirectory(), "写失败不得动旧目标").toBeTruthy();
		expect(!readdirSync(join(dir, ".pi/steward")).some((name) => name.includes(".tmp")), `rename 失败不得残留 tmp：${JSON.stringify(readdirSync(join(dir, ".pi/steward")))}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// A POSIX default ACL turns the effective O_EXCL mode into 0640 (other::---); umask must not recompute it as 0644,
// widening other-read both while writing and after publishing. Falls back to libacl when setfacl is missing.
it("atomic-file：POSIX 默认 ACL 的缺失目标以 inode 实际 mode 为准，不放大 other 读权", async (ctx) => {
	if (process.platform !== "linux") ctx.skip("POSIX ACL 仅在 Linux 覆盖");
	
	const { replaceFileAtomic } = __load21;
	const { execFileSync } = await import("node:child_process");
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-atomic-acl-")));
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
			ctx.skip("找不到 python3/libacl，无法构造 POSIX 默认 ACL");
		}
		// Under the same default ACL the old O_EXCL really produced 0640, not the umask-022 0644.
		const probe = join(dir, "acl-probe");
		closeSync(openSync(probe, "wx"));
		expect((statSync(probe).mode & 0o777), `O_EXCL 实际权限应为 ACL 0640：${(statSync(probe).mode & 0o777).toString(8)}`).toBe(0o640);
		rmSync(probe, { force: true });

		const target = join(dir, "acl-target.json");
		const tmp = join(dir, "acl-target.json.tmp");
		const seen: number[] = [];
		replaceFileAtomic(tmp, target, (tmpPath) => {
			seen.push(statSync(tmpPath).mode & 0o777);
			writeFileSync(tmpPath, "ACL 正文", "utf8");
		});
		expect(seen[0], "回调应拿到 owned tmp").not.toBe(undefined);
		expect((seen[0]! & 0o007), `写阶段临时文件不得扩大 other 读权：${seen[0]?.toString(8)}`).toBe(0);
		expect((statSync(target).mode & 0o777), `发布后应保持 ACL 实际 0640，实际 ${(statSync(target).mode & 0o777).toString(8)}`).toBe(0o640);
		expect((statSync(target).mode & 0o007), "发布后不得扩大 other 读权").toBe(0);
		expect(readFileSync(target, "utf8"), "ACL 目标内容应完整写入").toBe("ACL 正文");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("atomic-file：默认 ACL 去 owner 写位的缺失目标仍能独占发布 0440", async (ctx) => {
	if (process.platform !== "linux") ctx.skip("POSIX ACL 仅在 Linux 覆盖");
	
	const { writeFileAtomicIfAbsent } = __load21;
	const { execFileSync } = await import("node:child_process");
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-absent-acl-")));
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
			ctx.skip("找不到 python3/libacl，无法构造 POSIX 默认 ACL");
		}
		const target = join(dir, "absent.json");
		let seenFd = false;
		const ok = writeFileAtomicIfAbsent(target, (_tmp, fd) => {
			seenFd = typeof fd === "number";
			writeFileSync(fd, "ACL 0440 正文", "utf8");
		});
		expect(ok, "缺失目标应独占发布成功").toBeTruthy();
		expect(seenFd, "写入应使用 O_EXCL 打开的 fd，不能按路径重开").toBeTruthy();
		expect((statSync(target).mode & 0o777), `ACL 缺失目标应保持 0440，实际 ${(statSync(target).mode & 0o777).toString(8)}`).toBe(0o440);
		expect(readFileSync(target, "utf8"), "ACL 缺失目标内容应完整").toBe("ACL 0440 正文");
		expect(readdirSync(dir).every((name) => name === "absent.json"), `不得残留本次 tmp：${JSON.stringify(readdirSync(dir))}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
it("atomic-file：预存同名 tmp 哨兵不被动，写盘改走本次独占创建的临时名", async () => {
	
	const { replaceFileAtomic } = __load21;
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-atomic-owned-")));
	try {
		const target = join(dir, "ledger.json");
		const tmp = join(dir, "ledger.json.tmp");
		// A same-name tmp left by an earlier crash (or grabbed first by a concurrent writer): not created by this run, so it must never be taken over or deleted.
		writeFileSync(tmp, "预存哨兵");
		replaceFileAtomic(tmp, target, (ownedTmp) => writeFileSync(ownedTmp, "新内容"));
		expect(readFileSync(target, "utf8"), "写盘结果应落到目标文件").toBe("新内容");
		expect(readFileSync(tmp, "utf8"), "预存哨兵不是本次创建，必须原样保留").toBe("预存哨兵");
		expect(readdirSync(dir).every((name) => name === "ledger.json" || name === "ledger.json.tmp"), `写入后不得留下本次临时文件：${JSON.stringify(readdirSync(dir))}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("atomic-file：临时文件写好之后回调抛错也要清掉本次 tmp，原始错误原样抛出", async () => {
	
	const { replaceFileAtomic } = __load21;
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-atomic-throw-")));
	try {
		const target = join(dir, "ledger.json");
		const tmp = join(dir, "ledger.json.tmp");
		writeFileSync(target, "旧内容");
		const boom = new Error("补读失败");
		let failed;
		try {
			replaceFileAtomic(tmp, target, (ownedTmp) => {
				writeFileSync(ownedTmp, "半成品");
				throw boom;
			});
		} catch (error) {
			failed = error;
		}
		expect(failed, "必须原样抛回回调错误，不能伪装成清理失败").toBe(boom);
		expect(readFileSync(target, "utf8"), "写失败不得动旧目标").toBe("旧内容");
		expect(!readdirSync(dir).some((name) => name !== "ledger.json"), `tmp 已写出后抛错也必须清掉本次临时文件：${JSON.stringify(readdirSync(dir))}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("atomic-file：目标 mode 私有时写入途中也不宽于目标，无目标时沿用旧 umask 语义", async () => {
	
	const { replaceFileAtomic } = __load21;
	const { writeActiveTeam, activeTeamFile } = __load5;
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-atomic-mode-")));
	const umaskMode = 0o666 & ~process.umask();
	try {
		// Permissions-preserving entry (team.ts writeTextAtomic goes through the same helper): target 0o600, and the tmp file is 0o600 from creation.
		const secret = join(dir, "secret.json");
		writeFileSync(secret, "旧内容", { mode: 0o600 });
		chmodSync(secret, 0o600);
		const seen: number[] = [];
		replaceFileAtomic(`${secret}.${process.pid}.tmp`, secret, (tmpPath) => {
			seen.push(statSync(tmpPath).mode & 0o777);
			writeFileSync(tmpPath, "敏感正文", "utf8");
			seen.push(statSync(tmpPath).mode & 0o777);
		});
		expect(seen.join(","), `写入前/后临时文件都不得宽于 0o600，实际 ${seen.map((m) => m.toString(8)).join(",")}`).toBe("384,384");
		expect((statSync(secret).mode & 0o777), `私有目标最终 mode 必须仍是 0o600，实际 ${(statSync(secret).mode & 0o777).toString(8)}`).toBe(0o600);
		expect(readFileSync(secret, "utf8"), "内容应完整写入").toBe("敏感正文");

		// Legacy compatibility: an existing 0400 target still succeeds through the normal write entry and keeps its mode; the tmp file only gains the owner write bit,
		// and the group/other read and write bits must never be widened.
		const readonly = join(dir, "readonly.json");
		writeFileSync(readonly, "旧只读", { mode: 0o400 });
		chmodSync(readonly, 0o400);
		const readonlySeen: number[] = [];
		replaceFileAtomic(`${readonly}.${process.pid}.tmp`, readonly, (tmpPath) => {
			readonlySeen.push(statSync(tmpPath).mode & 0o777);
			writeFileSync(tmpPath, "新只读", "utf8");
		});
		expect((readonlySeen[0]! & 0o077), `写入途中临时文件不得放大 group/other 权限：${readonlySeen[0]!.toString(8)}`).toBe(0);
		expect((statSync(readonly).mode & 0o777), `0400 目标最终 mode 必须原样保留，实际 ${(statSync(readonly).mode & 0o777).toString(8)}`).toBe(0o400);
		expect(readFileSync(readonly, "utf8"), "0400 目标内容应完整写入").toBe("新只读");

		// The production normal write entry writeTextAtomic must also overwrite a 0400 file and keep its permissions, not just the bare helper.
		const { writeTextAtomic } = __load14;
		const writeEntry = join(dir, "write-entry.md");
		writeFileSync(writeEntry, "旧入口正文", { mode: 0o400 });
		chmodSync(writeEntry, 0o400);
		writeTextAtomic(writeEntry, "新入口正文");
		expect((statSync(writeEntry).mode & 0o777), `writeTextAtomic 0400 目标 mode 必须原样保留，实际 ${(statSync(writeEntry).mode & 0o777).toString(8)}`).toBe(0o400);
		expect(readFileSync(writeEntry, "utf8"), "writeTextAtomic 0400 目标内容应完整写入").toBe("新入口正文");

		// A new target must write successfully under a "legal but without the owner write bit" umask, then publish the expected mode.
		const noOwnerWrite = join(dir, "no-owner-write.json");
		const savedUmask = process.umask(0o222);
		try {
			replaceFileAtomic(`${noOwnerWrite}.${process.pid}.tmp`, noOwnerWrite, (tmpPath) => {
				writeFileSync(tmpPath, "无 owner 写位也能写", "utf8");
			});
		} finally {
			process.umask(savedUmask);
		}
		expect((statSync(noOwnerWrite).mode & 0o777), `无 owner 写位 umask 应发布 0444，实际 ${(statSync(noOwnerWrite).mode & 0o777).toString(8)}`).toBe(0o444);
		expect(readFileSync(noOwnerWrite, "utf8"), "内容应完整写入").toBe("无 owner 写位也能写");

		// Normal entry: when the target does not exist the old umask semantics hold (no forced 0o600/0o644).
		const plain = join(dir, "plain.json");
		replaceFileAtomic(`${plain}.${process.pid}.tmp`, plain, (tmpPath) => {
			writeFileSync(tmpPath, "普通正文", "utf8");
			seen.push(statSync(tmpPath).mode & 0o777);
		});
		expect(seen[2], `无目标时临时文件应跟随 umask（期望 ${umaskMode.toString(8)}，实际 ${seen[2]!.toString(8)}）`).toBe(umaskMode);
		expect((statSync(plain).mode & 0o777), `无目标时最终 mode 应跟随 umask，实际 ${(statSync(plain).mode & 0o777).toString(8)}`).toBe(umaskMode);

		// Pointer entry (plain): the old target mode is reused, so at least nothing is widened by the atomic write.
		writeActiveTeam(dir, "alpha");
		chmodSync(activeTeamFile(dir), 0o600);
		writeActiveTeam(dir, "beta");
		expect((statSync(activeTeamFile(dir)).mode & 0o777), "active-team 指针写回后不得被放宽权限").toBe(0o600);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("ensureDirs：并发前台先写好黑板时，初始化空看板不得清空已写内容", async () => {
	
	const { ensureDirs, writeBoard } = __load14;
	const { stewardPaths, boardFile } = __load5;
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-board-race-")));
	const fresh = trackTemp(mkdtempSync(join(tmpdir(), "steward-board-fresh-")));
	try {
		const paths = stewardPaths(dir);
		const board = boardFile(paths);
		// An explicit gate: the second front end first writes the board through the production path, then pins the first front end's
		// "three-state verdict" to "missing", reproducing the race window where "judged missing, then `wx` hits EEXIST". It pins the
		// lstat criterion the init really depends on, not existsSync -- the latter is no longer a check on the create path.
		writeBoard(paths, "# 另一前台写好的黑板\n");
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
		expect(readFileSync(board, "utf8"), `并发写入的黑板内容必须原样保留：${JSON.stringify(readFileSync(board, "utf8"))}`).toBe("# 另一前台写好的黑板\n");
		// A later starter hitting EEXIST is a normal duplicate start: no warning and no leftover tmp file.
		expect(warnings.length, `看板已被别人建好时不得产生告警：${JSON.stringify(warnings)}`).toBe(0);
		expect(!readdirSync(paths.root).some((name) => name.includes(".tmp")), `独占创建失败让路时不得残留临时文件：${JSON.stringify(readdirSync(paths.root))}`).toBeTruthy();

		// Existing board + readable but not writable dir: a normal duplicate start takes the write-free fast path and must not raise a bogus warning by "trying an atomic rewrite".
		chmodSync(paths.root, 0o500);
		try {
			expect(ensureDirs(paths).length, "看板已存在且目录不可写时不得产生告警").toBe(0);
		} finally {
			chmodSync(paths.root, 0o700);
		}
		expect(readFileSync(board, "utf8"), "免写快路径不得改动已有看板").toBe("# 另一前台写好的黑板\n");
		expect(gated, `空看板创建前应恰好命中一次三态判定，实际 ${gated}；看板路径 ${board}`).toBe(1);

		// Original init semantics kept: a brand-new state dir still gets an empty board.
		expect(ensureDirs(stewardPaths(fresh)).length, "全新目录初始化不应有告警").toBe(0);
		expect(existsSync(boardFile(stewardPaths(fresh))), "全新目录初始化必须建出黑板").toBeTruthy();
		expect(readFileSync(boardFile(stewardPaths(fresh)), "utf8"), "全新看板内容应为空串").toBe("");
	} finally {
		rmSync(dir, { recursive: true, force: true });
		rmSync(fresh, { recursive: true, force: true });
	}
});

it("ensureDirs：看板路径被目录占用时报明确路径与原因，不删除也不覆写", () => {
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-board-dir-")));
	try {
		const paths = stewardPaths(dir);
		const board = paths.board;
		mkdirSync(board, { recursive: true });
		// When a directory occupies the path, `existsSync` says "exists", the old implementation skipped creation, startup stayed silent and later reads/writes failed with EISDIR.
		expect(existsSync(board), "目录占位时 existsSync 仍应为 true（旧实现因此静默跳过）").toBeTruthy();
		const warnings = ensureDirs(paths);
		expect(warnings.length, `目录占位必须且只报一条降级：${JSON.stringify(warnings)}`).toBe(1);
		expect(warnings[0]!.includes("shared board unusable") && warnings[0]!.includes(board), `告警须带「共享黑板不可用」与真实路径：${warnings[0]!}`).toBeTruthy();
		expect(warnings[0]!.includes("directory"), `告警须说明是被目录占用：${warnings[0]!}`).toBeTruthy();
		expect(lstatSync(board).isDirectory(), "初始化不得删除或覆写占用路径的目录").toBeTruthy();
		expect(readdirSync(board).length, "占用目录内容不得被改动").toBe(0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("ensureDirs：看板路径是悬挂链接（POSIX）时报明确原因且不删不改链接", () => {
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-board-dangling-")));
	try {
		const paths = stewardPaths(dir);
		const board = paths.board;
		mkdirSync(paths.root, { recursive: true });
		const missingTarget = join(dir, "no-such-board-target.md");
		symlinkSync(missingTarget, board);
		// POSIX semantics: a dangling link exists itself (lstat sees it) while existsSync/stat following it reports missing --
		// the old implementation read that as "no board", swallowed the wx EEXIST and treated it as a normal duplicate start.
		expect(lstatSync(board).isSymbolicLink(), "悬挂链接本身必须存在").toBeTruthy();
		expect(!existsSync(board), "悬挂链接的 existsSync 应为 false（跟随目标失败）").toBeTruthy();
		const warnings = ensureDirs(paths);
		expect(warnings.length, `悬挂链接必须且只报一条降级：${JSON.stringify(warnings)}`).toBe(1);
		expect(warnings[0]!.includes("shared board unusable") && warnings[0]!.includes(board), `告警须带路径：${warnings[0]!}`).toBeTruthy();
		expect(warnings[0]!.includes("dangling") && warnings[0]!.includes("missing"), `告警须说明是悬挂链接：${warnings[0]!}`).toBeTruthy();
		expect(lstatSync(board).isSymbolicLink(), "悬挂链接不得被删除或改写").toBeTruthy();
		expect(readlinkSync(board), `链接指向不得被改动：${readlinkSync(board)}`).toBe(missingTarget);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("ensureDirs：看板是指向普通文件的有效旧链接时保持兼容（免写零告警）", () => {
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-board-link-")));
	try {
		const paths = stewardPaths(dir);
		const board = paths.board;
		mkdirSync(paths.root, { recursive: true });
		const real = join(dir, "real-board.md");
		writeFileSync(real, "# 旧黑板\n", "utf8");
		symlinkSync(real, board);
		expect(ensureDirs(paths).length, "指向普通文件的有效链接属正常已有看板，不得告警").toBe(0);
		expect(lstatSync(board).isSymbolicLink(), "有效链接不得被替换成普通文件").toBeTruthy();
		expect(readFileSync(real, "utf8"), "有效链接目标内容不得被改动").toBe("# 旧黑板\n");
		expect(readBoard(paths), "有效链接的看板正文必须可读回").toBe("# 旧黑板\n");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("ensureDirs：三态判定之后坏占位才抢进来时，EEXIST 复判仍报明确原因", async () => {
	
	const { ensureDirs } = __load14;
	const { stewardPaths, boardFile } = __load5;
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-board-race-bad-")));
	try {
		const paths = stewardPaths(dir);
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
		expect(gated, `竞态闸门应恰好命中一次判型，实际 ${gated}`).toBe(1);
		expect(warnings.length, `EEXIST 复判发现的坏占位必须报一条降级：${JSON.stringify(warnings)}`).toBe(1);
		expect(warnings[0]!.includes("shared board unusable") && warnings[0]!.includes(board) && warnings[0]!.includes("directory"), `告警须带路径与占用原因：${warnings[0]!}`).toBeTruthy();
		expect(lstatSync(board).isDirectory(), "复判只报不修：抢进来的目录不得被删除或覆写").toBeTruthy();
	} finally {
		fsFaults.lstatHook = null;
		rmSync(dir, { recursive: true, force: true });
	}
});

it("readBoard／readDepartmentBoard：FIFO 占位在真实读入口不阻塞，初始化只告警不改占位", (ctx) => {
	if (process.platform === "win32") {
		ctx.skip("mkfifo 仅在 POSIX 可用");
		return;
	}
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-board-fifo-")));
	try {
		const paths = stewardPaths(dir);
		mkdirSync(paths.root, { recursive: true });
		rmSync(paths.board, { force: true });
		execFileSync("mkfifo", [paths.board]);
		expect(lstatSync(paths.board).isFIFO(), "fixture 应为 FIFO 占位").toBeTruthy();
		mkdirSync(paths.boards, { recursive: true });
		const deptBoard = join(paths.boards, "docs.md");
		execFileSync("mkfifo", [deptBoard]);
		// Real child process + kill timeout: the old implementation blocked synchronously in readFileSync(FIFO) until a writer appeared, hanging the whole turn.
		const probe = join(dir, "read-probe.mjs");
		writeFileSync(
			probe,
			`import { readBoard, readDepartmentBoard } from ${JSON.stringify(join(SRC_ROOT, "team/team.ts"))};\n` +
				`import { stewardPaths } from ${JSON.stringify(join(SRC_ROOT, "project/paths.ts"))};\n` +
				`const paths = stewardPaths(${JSON.stringify(dir)});\n` +
				`process.stdout.write(JSON.stringify({ board: readBoard(paths), dept: readDepartmentBoard(paths, "docs") }));\n`,
			"utf8",
		);
		const child = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", "--import", LOADER, probe], {
			timeout: 15_000,
			killSignal: "SIGKILL",
			encoding: "utf8",
		});
		expect(child.error === undefined && child.status === 0, `FIFO 上读看板不得阻塞被 kill：${child.error?.message ?? `status ${child.status}`} / ${child.stderr}`).toBeTruthy();
		const out = JSON.parse(child.stdout);
		expect(out.board, `根看板被 FIFO 占用时应返回空串，实际 ${JSON.stringify(out.board)}`).toBe("");
		expect(out.dept, `部门看板被 FIFO 占用时应返回空串，实际 ${JSON.stringify(out.dept)}`).toBe("");
		// Init: report only the degradation with path and reason (special file), and keep the FIFO placeholder as-is.
		const warnings = ensureDirs(paths);
		expect(warnings.length, `FIFO 占位必须且只报一条降级：${JSON.stringify(warnings)}`).toBe(1);
		expect(warnings[0]!.includes("shared board unusable") && warnings[0]!.includes(paths.board) && warnings[0]!.includes("special file"), `告警须带路径与原因：${warnings[0]!}`).toBeTruthy();
		expect(lstatSync(paths.board).isFIFO(), "初始化不得删除或改写 FIFO 占位").toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

