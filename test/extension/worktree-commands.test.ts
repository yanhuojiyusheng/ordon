import { expect, it } from "vitest";
import * as __load8 from "../../src/extension/commands.js";
import * as __load6 from "../../src/extension/steward.js";
import * as runtimeModule from "../../src/workflow/runtime.js";
import { runStewardCommand } from "../../src/index.js";
import type { CommandDeps } from "./helpers/make-command-deps.js";
import { stewardPaths } from "../../src/project/paths.js";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** The command layer only reads a handful of mocked methods; tests fake the deps shape on demand. */
const runCmd = (args: string, deps: unknown): Promise<void> => runStewardCommand(args, deps as CommandDeps);

/** pi-steward repo root (the cases read and write in-repo files such as README and scripts). */
const root = fileURLToPath(new URL("../../", import.meta.url));

type Handler = (...args: unknown[]) => unknown;
type Notice = { text: string; level?: string };
type MsgNotice = { msg: string; level?: string };
type Settle = { taskId?: string; action?: string; requester?: string; options?: { message?: string; strategy?: string; force?: boolean; requester?: string } };
type Handoff = { sessionId?: string; cwd?: string; tasks?: unknown };
type Confirm = { title: string; body: string };


it("/steward worktree prune safe-cleanup summary + R-01 clear --force failure reset + R-02 shutdown failure still persists handoff", async () => {
	const called: Array<{ pruneOrphanBranches?: boolean } | undefined> = [];
	const notes: Notice[] = [];
	await runCmd("worktree prune", {
		runtime: {
			members: () => [],
			lines: () => [],
			costReport: () => [],
			focus: undefined,
			focusOn: () => ({ ok: true, who: "boss" }),
			config: { bossDelivery: "auto", language: "zh" },
			paths: stewardPaths(root),
			blockedByDraft: () => undefined,
			getTaskText: () => "当前没有活跃的执行计划。",
			setTask: () => {},
			hire: async () => ({ ok: true, message: "" }),
			fire: async () => ({ ok: true, message: "" }),
			worktreeList: () => [],
			inspectWorktree: () => ({ ok: false, message: "" }),
			mergeWorktree: () => ({ ok: false, message: "" }),
			discardWorktree: () => ({ ok: false, message: "" }),
			discardAllWorktrees: () => ({ ok: true, dropped: 0, failed: [], message: "" }),
			pruneWorktrees: (opts?: { pruneOrphanBranches?: boolean }) => {
				called.push(opts);
			return { ok: true, prunedIds: ["t-1"], prunedBranches: [], kept: [], failed: [], message: "已清理 1 项无效 worktree（t-1）" };
			},
		},
		ui: { enter() {}, attach() {}, exit() {}, refresh() {} },
		ctx: { cwd: root, ui: { notify: (text: string, level?: string) => notes.push({ text, level }), confirm: async () => true } },
		resetAll: () => {},
		reviewPendingHire: async () => {},
	});
	expect(called.length === 1 && called[0]?.pruneOrphanBranches === true, `must pass pruneOrphanBranches: true: ${JSON.stringify(called)}`).toBeTruthy();
	expect(notes.some((n) => n.text.includes("已清理 1 项无效 worktree") && n.level === "info"), `the cleanup result must be notified: ${JSON.stringify(notes)}`).toBeTruthy();

	// R-01: stopAndWait() already marked RackPool closed, so even when dropping the isolated dir fails and returns early resetAll must still run,
	// otherwise the runtime keeps a closed pool and every later /steward command throws rack pool is closed.
	const clearDir = mkdtempSync(join(tmpdir(), "steward-clear-force-"));
	const clearPaths = stewardPaths(clearDir);
	mkdirSync(join(clearPaths.root, "worktrees", "t-1"), { recursive: true });
	const clearNotes: Notice[] = [];
	let resets = 0;
	let stops = 0;
	try {
		await runCmd("team clear --force", {
			runtime: {
				members: () => [],
				lines: () => [],
				costReport: () => [],
				focus: undefined,
				focusOn: () => ({ ok: true, who: "boss" }),
				config: { bossDelivery: "auto", language: "zh" },
				paths: clearPaths,
				blockedByDraft: () => undefined,
				getTaskText: () => "当前没有活跃的执行计划。",
				setTask: () => {},
				hire: async () => ({ ok: true, message: "" }),
				fire: async () => ({ ok: true, message: "" }),
				worktreeList: () => [],
				inspectWorktree: () => ({ ok: false, message: "" }),
				mergeWorktree: () => ({ ok: false, message: "" }),
				discardWorktree: () => ({ ok: false, message: "" }),
			discardAllWorktrees: () => ({ ok: false, dropped: 0, failed: ["t-1"], message: "隔离目录被占用" }),
				stopAndWait: async () => {
					stops += 1;
				},
			},
			ui: { enter() {}, attach() {}, exit() {}, refresh() {} },
			ctx: { cwd: clearDir, ui: { notify: (text: string, level?: string) => clearNotes.push({ text, level }), confirm: async () => true } },
			resetAll: () => {
				resets += 1;
			},
			reviewPendingHire: async () => {},
		});
	expect(stops, `stopAndWait must run exactly once: ${stops}`).toBe(1);
	expect(clearNotes.some((n) => n.text.includes("清理失败") && n.level === "error"), `a failed discard must be reported as an error: ${JSON.stringify(clearNotes)}`).toBeTruthy();
	expect(resets, `a failed discard after stopAndWait must still call resetAll, actual: ${resets} times (the runtime would be left on a closed rack pool)`).toBe(1);
	} finally {
		rmSync(clearDir, { recursive: true, force: true });
	}

	// R-02: when the rack has not confirmed exit within 4s stopAndWait() rejects, and the handoff must already be on disk,
	// otherwise reload loses the in-flight task snapshot, the pause plan and boss's pending delivery buffer.
	const { default: install } = __load6;
	const { StewardRuntime } = runtimeModule;
	const handoffDir = mkdtempSync(join(tmpdir(), "steward-r02-handoff-"));
	const handlers = new Map<string, Handler>();
	const branch: Array<{ type: string; customType: string; data: unknown }> = [];
	install({
		on: ((name: string, fn: Handler) => {
			handlers.set(name, fn);
		}) as unknown as Parameters<typeof install>[0]["on"],
		registerCommand: ((name: string, def: { handler: Handler }) => {
			handlers.set(`cmd:${name}`, def.handler);
		}) as unknown as Parameters<typeof install>[0]["registerCommand"],
		registerTool: ((def: { name: string }) => {
			handlers.set(`tool:${def.name}`, def as Handler);
		}) as unknown as Parameters<typeof install>[0]["registerTool"],
		appendEntry: (customType: string, data: unknown) => branch.push({ type: "custom", customType, data }),
		sendMessage: () => {},
		sendUserMessage: () => {},
	} as unknown as Parameters<typeof install>[0]);
	const hook = (name: string): Handler => {
		const fn = handlers.get(name);
		if (!fn) throw new Error(`unregistered extension hook: ${name}`);
		return fn;
	};
	const readHandoff = (): Handoff | undefined => (globalThis as unknown as { __piStewardReload?: Handoff }).__piStewardReload;
	const clearHandoff = (): void => {
		delete (globalThis as unknown as Record<string, unknown>).__piStewardReload;
	};
	const handoffCtx = {
		cwd: handoffDir,
		hasUI: false,
		ui: {
			confirm: async () => true,
			notify: () => {},
			input: async () => undefined,
			setStatus: () => {},
			setWidget: () => {},
			setFooter: () => {},
			setEditorComponent: () => {},
			theme: { fg: (_c: string, t: string) => t, bold: (t: string) => t },
		},
		sessionManager: { getBranch: () => branch, getSessionId: () => "sess-r02", getEntries: () => branch },
	};
	const originalStop = StewardRuntime.prototype.stopAndWait;
	StewardRuntime.prototype.stopAndWait = async () => {
		throw new Error("rack rack-1 did not confirm exit");
	};
	try {
		await hook("session_start")({ type: "session_start", reason: "startup" }, handoffCtx);
		await hook("cmd:steward")("status", handoffCtx);
		clearHandoff();
		await hook("session_shutdown")({ type: "session_shutdown", reason: "reload" }, handoffCtx);
		const handoff = readHandoff();
	expect(handoff?.sessionId, `the handoff must still be persisted after the shutdown reject: ${JSON.stringify(handoff)}`).toBe("sess-r02");
	expect(handoff?.cwd === handoffDir && Array.isArray(handoff?.tasks), "the handoff must carry cwd and the in-flight task snapshot").toBeTruthy();

		// R-02b: same for session_start's detach branch -- when another session's leftover runtime rejects on shutdown,
		// the handoff hit must still be consumed and fed back (the in-flight snapshot and boss buffer must survive).
		const otherDir = mkdtempSync(join(tmpdir(), "steward-r02-other-"));
		try {
			const otherCtx = {
				...handoffCtx,
				cwd: otherDir,
				sessionManager: { getBranch: () => branch, getSessionId: () => "sess-other", getEntries: () => branch },
			};
			await hook("session_start")({ type: "session_start", reason: "startup" }, otherCtx);
		expect(readHandoff()?.sessionId, "a startup in another session must not swallow a handoff it does not own").toBe("sess-r02");
			await hook("session_start")({ type: "session_start", reason: "reload" }, handoffCtx);
		expect(readHandoff(), "on a shutdown reject session_start must still consume the handoff and finish the replay (it must not be swallowed in the catch)").toBe(undefined);
		} finally {
			rmSync(otherDir, { recursive: true, force: true });
		}
	} finally {
		StewardRuntime.prototype.stopAndWait = originalStop;
		clearHandoff();
		rmSync(handoffDir, { recursive: true, force: true });
	}
});


it("/steward worktree drop resolves --force before or after the task into the same task, and keeps the batch and index-less paths", async () => {
	const makeDeps = () => {
		const dropped: Array<{ taskId?: string; opts?: { force?: boolean } }> = [];
		const discardedAll: boolean[] = [];
		const confirms: Confirm[] = [];
		const notes: Notice[] = [];
		const deps = {
			runtime: {
				members: () => [],
				lines: () => [],
				costReport: () => [],
				focus: undefined,
				focusOn: () => ({ ok: true, who: "boss" }),
				config: { bossDelivery: "auto", language: "zh" },
				paths: stewardPaths(root),
				blockedByDraft: () => undefined,
				getTaskText: () => "当前没有活跃的执行计划。",
				setTask: () => {},
				hire: async () => ({ ok: true, message: "" }),
				fire: async () => ({ ok: true, message: "" }),
				worktreeList: () => [{ taskId: "t-batch", branch: "steward/t-batch", base: "main", path: "/tmp/t-batch" }],
				inspectWorktree: () => ({ ok: false, message: "" }),
				mergeWorktree: () => ({ ok: false, message: "" }),
				discardWorktree: (taskId: string, opts?: { force?: boolean }) => {
					dropped.push({ taskId, opts });
				return { ok: true, message: `已丢弃 ${taskId}` };
				},
				discardAllWorktrees: () => {
					discardedAll.push(true);
				return { ok: true, dropped: 1, droppedIds: ["t-batch"], failed: [], message: "已批量丢弃" };
				},
			},
			ui: { enter() {}, attach() {}, exit() {}, refresh() {} },
			ctx: {
				cwd: root,
				ui: {
					notify: (text: string, level?: string) => notes.push({ text, level }),
					confirm: async (title: string, body: string) => {
						confirms.push({ title, body });
						return true;
					},
				},
			},
			currentTeam: () => "default",
			setTask: () => {},
			resetAll: () => {},
			reviewPendingHire: async () => {},
		};
		return { deps, dropped, discardedAll, confirms, notes };
	};

	for (const c of [
		{ cmd: "worktree drop --force t-synth1", id: "t-synth1", force: true },
		{ cmd: "worktree drop t-synth2 --force", id: "t-synth2", force: true },
		{ cmd: "worktree drop t-synth3", id: "t-synth3", force: false },
	]) {
		const { deps, dropped, confirms } = makeDeps();
		await runCmd(c.cmd, deps);
	expect(dropped.length === 1 && dropped[0]?.taskId === c.id && dropped[0]?.opts?.force === c.force, `${c.cmd} must drop only task ${c.id} (force=${c.force}): ${JSON.stringify(dropped)}`).toBeTruthy();
	expect(confirms.length === 1 && confirms[0]?.body.includes(c.id), `${c.cmd} confirmation copy must point at the real task id: ${JSON.stringify(confirms)}`).toBeTruthy();
	}

	// Destructive commands accept exactly one target: multiple targets, an unknown flag or --all mixed with a target must all stay side-effect free and answer with usage.
	for (const cmd of [
		"worktree drop t-synth4 t-synth5",
		"worktree drop --force t-synth4 t-synth5",
		"worktree drop t-synth4 --bogus",
		"worktree drop --bogus t-synth4",
		"worktree drop --all t-synth4",
		"worktree drop t-synth4 --all",
	]) {
		const invalid = makeDeps();
		await runCmd(cmd, invalid.deps);
	expect(invalid.dropped.length === 0 && invalid.discardedAll.length === 0 && invalid.confirms.length === 0, `${cmd} must not produce any drop/confirm action: ${JSON.stringify({ dropped: invalid.dropped, all: invalid.discardedAll, confirms: invalid.confirms })}`).toBeTruthy();
	expect(invalid.notes.some((n) => n.text.includes("用法")), `${cmd} must echo the usage: ${JSON.stringify(invalid.notes)}`).toBeTruthy();
	}

	// Batch entries preserved: `drop --all` and the legacy alias `drop all` both go through full confirmation and the batch drop, never the single-task branch.
	for (const cmd of ["worktree drop --all", "worktree drop all"]) {
		const batch = makeDeps();
		await runCmd(cmd, batch.deps);
	expect(batch.dropped.length === 0 && batch.discardedAll.length === 1, `${cmd} must take the batch drop path: ${JSON.stringify({ dropped: batch.dropped, all: batch.discardedAll })}`).toBeTruthy();
	expect(batch.confirms.length === 1 && batch.confirms[0]?.body.includes("全部"), `${cmd} must keep the batch confirmation gate: ${JSON.stringify(batch.confirms)}`).toBeTruthy();
	}

	// No id given: no confirmation, no drop, usage only.
	const missing = makeDeps();
	await runCmd("worktree drop --force", missing.deps);
	expect(missing.dropped.length === 0 && missing.discardedAll.length === 0 && missing.confirms.length === 0, `a drop without an index must not drop anything: ${JSON.stringify({ dropped: missing.dropped, all: missing.discardedAll, confirms: missing.confirms })}`).toBeTruthy();
	expect(missing.notes.some((n) => n.text.includes("用法")), `a drop without an index must echo the usage: ${JSON.stringify(missing.notes)}`).toBeTruthy();
});


it("command: worktree merge distinguishes -m commit messages from taskId", async () => {
	const { parseWorktreeMergeArgs } = __load8;
	// Legacy `-m` swallowed everything up to the next flag: `-m msg t-xxx` ate the taskId into the commit message and lost the merge target.
	const before = parseWorktreeMergeArgs(["-m", "msg", "t-123"]);
	expect(before.taskId, `the task id after -m must land in taskId, actual: ${JSON.stringify(before)}`).toBe("t-123");
	expect(before.message, `-m eats only the immediately following word, actual: ${JSON.stringify(before)}`).toBe("msg");
	const quoted = parseWorktreeMergeArgs(["-m", '"fix lock"', "t-123"]);
	expect(quoted.taskId === "t-123" && quoted.message === "fix lock", `a quoted multi-word message must still resolve taskId: ${JSON.stringify(quoted)}`).toBeTruthy();
	const reordered = parseWorktreeMergeArgs(["t-123", "--no-ff", "-m", '"fix(lock): repair lock reentry"']);
	expect(reordered.taskId === "t-123" && reordered.strategy === "no-ff" && reordered.message === "fix(lock): repair lock reentry", `taskId first plus a quoted message must still parse: ${JSON.stringify(reordered)}`).toBeTruthy();
	const missingMsg = parseWorktreeMergeArgs(["-m", "--squash", "t-123"]);
	expect(missingMsg.error?.includes("需要提供提交说明"), `-m next to a flag must report the missing message: ${JSON.stringify(missingMsg)}`).toBeTruthy();
	const extra = parseWorktreeMergeArgs(["-m", "msg", "t-123", "extra"]);
	expect(extra.error?.includes("只能处理一个任务编号"), `extra bare words must not be dropped silently: ${JSON.stringify(extra)}`).toBeTruthy();
	const unclosed = parseWorktreeMergeArgs(["-m", '"fix', "--squash", "t-123"]);
	expect(unclosed.error?.includes("引号未闭合"), `an unclosed quote must not swallow the flag as a message: ${JSON.stringify(unclosed)}`).toBeTruthy();

	// End to end: `merge -m msg t-xxx` must enter confirmation and pass the taskId to settle instead of only answering with usage.
	const notices: MsgNotice[] = [];
	const confirms: Confirm[] = [];
	const settles: Settle[] = [];
	const deps = {
		ctx: {
			cwd: root,
			ui: {
				notify: (msg: string, level?: string) => notices.push({ msg, level }),
				confirm: async (title: string, body: string) => {
					confirms.push({ title, body });
					return true;
				},
			},
		},
		runtime: {
			config: { bossDelivery: "auto", language: "zh" },
			worktreeList: () => [{ taskId: "t-123", branch: "steward/t-123", base: "main", path: join(tmpdir(), "wt-123"), root }],
			settleWorktree: async (taskId: string, action: string, options?: { message?: string; strategy?: string; force?: boolean; requester?: string }) => {
				settles.push({ taskId, action, options });
				return { ok: true, message: "ok" };
			},
		},
	};
	await runCmd('worktree merge -m "fix lock" t-123', deps);
	expect(confirms.length === 1 && settles.length === 1, `-m first must still reach confirmation and merge: ${JSON.stringify({ notices, confirms, settles })}`).toBeTruthy();
	expect(settles[0]?.taskId === "t-123" && settles[0]?.options?.message === "fix lock", `both taskId and message must reach the runtime: ${JSON.stringify(settles[0])}`).toBeTruthy();
});


it("command: worktree merge rejects conflicting strategy flags readably instead of choosing silently", async () => {
	const { parseWorktreeMergeArgs } = __load8;
	// The old code let the later --squash win silently (users thought they got a three-way merge but could be squashed into one commit); the new code rejects the whole command.
	for (const order of [["--squash", "--no-ff"], ["--no-ff", "--squash"]]) {
		const conflict = parseWorktreeMergeArgs(["t-123", ...order]);
		expect(conflict.error?.includes("二选一") && !conflict.strategy, `${order.join("/")} must be rejected: ${JSON.stringify(conflict)}`).toBeTruthy();
	}
	const notices: MsgNotice[] = [];
	const confirms: Confirm[] = [];
	const settles: Settle[] = [];
	const deps = {
		ctx: {
			cwd: root,
			ui: {
				notify: (msg: string, level?: string) => notices.push({ msg, level }),
				confirm: async (title: string, body: string) => {
					confirms.push({ title, body });
					return true;
				},
			},
		},
		runtime: {
			config: { bossDelivery: "auto", language: "zh" },
			worktreeList: () => [{ taskId: "t-123", branch: "steward/t-123", base: "main", path: join(tmpdir(), "wt-123"), root }],
			settleWorktree: async (taskId: string, action: string, options?: { message?: string; strategy?: string; force?: boolean; requester?: string }) => {
				settles.push({ taskId, action, options });
				return { ok: true, message: "ok" };
			},
		},
	};
	await runCmd("worktree merge t-123 --squash --no-ff", deps);
	expect(confirms.length === 0 && settles.length === 0, `conflicting flags must not prompt or merge: ${JSON.stringify({ confirms, settles })}`).toBeTruthy();
	expect(notices.at(-1)?.level === "warning" && notices.at(-1)?.msg.includes("二选一"), `conflicting flags must be rejected readably: ${JSON.stringify(notices.at(-1))}`).toBeTruthy();
});


it("command: worktree merge does not treat UI focus as the requester identity (CLI has no self-merge exemption)", async () => {
	for (const focus of ["m1", "w1", undefined]) {
		const notices: MsgNotice[] = [];
		const settles: Settle[] = [];
		const deps = {
			ctx: {
				cwd: root,
				ui: {
					notify: (msg: string, level?: string) => notices.push({ msg, level }),
					confirm: async () => true,
				},
			},
			runtime: {
			config: { bossDelivery: "auto", language: "zh" },
				focus,
				worktreeList: () => [{ taskId: "t-123", branch: "steward/t-123", base: "main", path: join(tmpdir(), "wt-123"), root }],
				settleWorktree: async (taskId: string, action: string, options?: { message?: string; strategy?: string; force?: boolean; requester?: string }) => {
					settles.push({ taskId, action, options });
					return { ok: true, message: "ok" };
				},
			},
		};
		await runCmd("worktree merge t-123", deps);
	expect(settles.length === 1 && settles[0]?.action === "merge", `merge must reach the runtime normally when focus=${focus}: ${JSON.stringify(settles)}`).toBeTruthy();
	expect(settles[0]?.options?.requester, `the CLI must not treat UI focus as requester (otherwise any member could borrow focus to impersonate a sitting manager): focus=${focus} -> ${JSON.stringify(settles[0]?.options)}`).toBe(undefined);
	}
});


it("command: worktree merge rejects --squash for nested department targets and makes the confirmation copy distinguish root vs nested defaults", async () => {
	const notices: MsgNotice[] = [];
	const confirms: Confirm[] = [];
	const settles: Settle[] = [];
	// An old record may write parentPath as an alias of the root dir (doubled separators / symlink): the "root" verdict must be made from the same
	// canonical target as the actual merge, and a non-empty parentPath must not be mistaken for a nested department and reject a legitimate --squash.
	const aliasDir = mkdtempSync(join(tmpdir(), "st-root-alias-"));
	const aliasPath = join(aliasDir, "repo");
	symlinkSync(root, aliasPath);
	const records = [
		{ taskId: "t-sub", branch: "steward/t-sub", base: "steward/dept", path: join(tmpdir(), "wt-sub"), root, parentPath: join(tmpdir(), "dept") },
		{ taskId: "t-root", branch: "steward/t-root", base: "main", path: join(tmpdir(), "wt-root"), root },
		{ taskId: "t-root-alias", branch: "steward/t-root-alias", base: "main", path: join(tmpdir(), "wt-root-alias"), root, parentPath: `${root}//` },
		{ taskId: "t-root-symlink", branch: "steward/t-root-symlink", base: "main", path: join(tmpdir(), "wt-root-symlink"), root, parentPath: aliasPath },
	];
	const deps = {
		ctx: {
			cwd: root,
			ui: {
				notify: (msg: string, level?: string) => notices.push({ msg, level }),
				confirm: async (title: string, body: string) => {
					confirms.push({ title, body });
					return true;
				},
			},
		},
		runtime: {
			config: { bossDelivery: "auto", language: "zh" },
			worktreeList: () => records,
			settleWorktree: async (taskId: string, action: string, options?: { message?: string; strategy?: string; force?: boolean; requester?: string }) => {
				settles.push({ taskId, action, options });
				return { ok: true, message: "ok" };
			},
			mergeWorktree: () => ({ ok: true, message: "ok" }),
		},
	};

	// 1) Nested department target with explicit --squash: must be refused clearly before confirmation and before any merge action.
	await runCmd("worktree merge t-sub --squash", deps);
	expect(confirms.length === 0 && settles.length === 0, `nested squash must neither prompt nor merge: ${JSON.stringify({ confirms, settles })}`).toBeTruthy();
	expect(notices.at(-1)?.level === "warning" && notices.at(-1)?.msg.includes("no-ff") && notices.at(-1)?.msg.includes("\u5747\u672a\u6539\u52a8"), `nested squash must give clear feedback and say the scene is untouched: ${JSON.stringify(notices.at(-1))}`).toBeTruthy();

	// 2) Nested targets default to a three-way no-ff; the confirmation copy must no longer claim "default squash".
	await runCmd("worktree merge t-sub", deps);
	expect(confirms.length === 1 && settles.length === 1, `the nested default merge must reach confirmation and merge: ${JSON.stringify({ confirms, settles })}`).toBeTruthy();
	expect(confirms[0]?.body.includes("--no-ff") && !confirms[0]?.body.includes("默认 squash"), `the nested default confirmation must say no-ff rather than squash: ${confirms[0]?.body}`).toBeTruthy();
	expect(settles[0]?.options?.strategy === undefined && settles[0]?.options?.force === false, `no strategy may be invented when none was passed: ${JSON.stringify(settles[0]?.options)}`).toBeTruthy();

	// 3) The root main branch still defaults to a squashed linear single commit.
	await runCmd("worktree merge t-root", deps);
	expect(confirms.length === 2 && settles.length === 2, "the root default merge must reach confirmation and merge").toBeTruthy();
	expect(confirms[1]?.body.includes("默认 squash"), `the root default confirmation must keep squash: ${confirms[1]?.body}`).toBeTruthy();

	// 4) A root target with explicit --squash is still allowed and labelled as an explicit squash.
	await runCmd("worktree merge t-root --squash", deps);
	expect(confirms.length === 3 && settles.length === 3, "the explicit root squash must reach confirmation and merge").toBeTruthy();
	expect(confirms[2]?.body.includes("--squash"), `the explicit root squash confirmation must mark the user choice: ${confirms[2]?.body}`).toBeTruthy();
	expect(settles[2]?.options?.strategy, `the explicit root squash must pass strategy to the runtime: ${JSON.stringify(settles[2]?.options)}`).toBe("squash");

	// 5) Legacy record whose parentPath is a root alias (doubled separators): still a root target, so --squash must pass.
	await runCmd("worktree merge t-root-alias --squash", deps);
	expect(confirms.length === 4 && settles.length === 4, `the root alias --squash must reach confirmation and merge: ${JSON.stringify({ confirms, settles })}`).toBeTruthy();
	expect(confirms[3]?.body.includes("--squash"), `the root alias confirmation must mark the explicit squash: ${confirms[3]?.body}`).toBeTruthy();
	expect(settles[3]?.options?.strategy, `the root alias --squash must pass strategy and not be rejected as nested: ${JSON.stringify(settles[3]?.options)}`).toBe("squash");

	// 6) Legacy record whose parentPath is a symlink to the root: same source after canonicalisation, so it must also pass.
	await runCmd("worktree merge t-root-symlink --squash", deps);
	expect(confirms.length === 5 && settles.length === 5, `the symlinked root alias --squash must reach confirmation and merge: ${JSON.stringify({ confirms, settles })}`).toBeTruthy();
	expect(settles[4]?.options?.strategy, `the symlinked root alias --squash must pass strategy: ${JSON.stringify(settles[4]?.options)}`).toBe("squash");
	rmSync(aliasDir, { recursive: true, force: true });
});

it("command: under the default language (no language configured) the worktree copy is English with no Chinese left", async () => {
	const notes: Notice[] = [];
	const confirms: Confirm[] = [];
	let discardedAll = 0;
	const deps = {
		runtime: {
			config: { bossDelivery: "auto" },
			paths: stewardPaths(root),
			worktreeList: () => [{ taskId: "t-en", branch: "steward/t-en", base: "main", path: "/tmp/t-en" }],
			inspectWorktree: () => ({ ok: false, message: "" }),
			mergeWorktree: () => ({ ok: false, message: "" }),
			discardWorktree: () => ({ ok: false, message: "" }),
			discardAllWorktrees: () => {
				discardedAll += 1;
				return { ok: true, dropped: 1, failed: [], message: "batch drop ok" };
			},
		},
		ui: { enter() {}, attach() {}, exit() {}, refresh() {} },
		ctx: {
			cwd: root,
			ui: {
				notify: (text: string, level?: string) => notes.push({ text, level }),
				confirm: async (title: string, body: string) => {
					confirms.push({ title, body });
					return true;
				},
			},
		},
		currentTeam: () => "default",
		resetAll: () => {},
		reviewPendingHire: async () => {},
	};
	const cjk = /[\u4e00-\u9fff]/;

	// Argument errors and usage: en by default (English is the default when no language is configured).
	await runCmd("worktree drop --bogus t-en", deps);
	expect(notes.at(-1)?.level === "warning" && notes.at(-1)?.text.includes("Usage:"), `the default en drop usage must be English: ${JSON.stringify(notes.at(-1))}`).toBeTruthy();
	expect(!cjk.test(notes.at(-1)?.text ?? ""), `the default en usage copy must not keep Chinese: ${JSON.stringify(notes.at(-1))}`).toBeTruthy();

	// Batch drop confirmation and result: confirmation copy in English, no Chinese left behind.
	await runCmd("worktree drop --all", deps);
	expect(discardedAll === 1, "drop --all must take the batch drop path").toBeTruthy();
	expect(confirms.at(-1)?.body.includes("isolated worktree") && !cjk.test(confirms.at(-1)?.body ?? ""), `the default en batch confirmation must be English: ${JSON.stringify(confirms.at(-1))}`).toBeTruthy();
	expect(notes.at(-1)?.text === "batch drop ok", "forwarded runtime copy must not be rewritten or prefixed (success class)").toBeTruthy();
});


it("/steward worktree echo across five commands: zh echoes the backend messageZh verbatim, en echo has zero CJK", async () => {
	const { handleWorktreeCommand } = __load8;
	// The backend receipt carries both an en `message` and a zh `messageZh`; the command layer picks by UI language, and `show`'s diff is still appended.
	const backend = {
		prune: { en: "Pruned 1 stale worktree (t-1)", zh: "已清理 1 项无效 worktree（t-1）" },
		dropAll: { en: "Discarded all 1 isolated worktree(s)", zh: "已丢弃全部 1 项隔离目录" },
		show: { en: "Isolated task t-1 on steward/t-1", zh: "隔离任务 t-1 · 分支 steward/t-1" },
		merge: { en: "Merged task t-1 into main", zh: "已将任务 t-1 合并回 main" },
		drop: { en: "Discarded task t-1", zh: "已丢弃任务 t-1 的隔离目录" },
	} as const;
	const reply = (key: keyof typeof backend, extra: Record<string, unknown> = {}) => {
		const row = backend[key];
		return { ok: true, message: row.en, messageZh: row.zh, ...extra };
	};
	const makeDeps = (language: "en" | "zh") => {
		const notes: Notice[] = [];
		const runtime = {
			config: { bossDelivery: "auto", language },
			paths: stewardPaths(root),
			worktreeList: () => [{ taskId: "t-1", branch: "steward/t-1", base: "main", path: "/tmp/t-1", root, parentPath: root }],
			pruneWorktrees: () => reply("prune", { prunedIds: ["t-1"], prunedBranches: [], kept: [], failed: [] }),
			settleAllWorktrees: async () => reply("dropAll"),
			inspectWorktree: () => reply("show", { diff: "diff --git a/x b/x" }),
			settleWorktree: async (_taskId: string, action: string) => reply(action === "merge" ? "merge" : "drop"),
		};
		const deps = {
			runtime,
			currentTeam: () => "default",
			ui: { enter() {}, attach() {}, exit() {}, refresh() {} },
			ctx: { cwd: root, ui: { notify: (text: string, level?: string) => notes.push({ text, level }), confirm: async () => true } },
		};
		return { deps: deps as unknown as CommandDeps, notes };
	};
	const cases: Array<{ key: keyof typeof backend; args: string[]; extra?: string }> = [
		{ key: "prune", args: ["prune"] },
		{ key: "dropAll", args: ["drop", "--all"] },
		{ key: "show", args: ["show", "t-1"], extra: "\n\ndiff --git a/x b/x" },
		{ key: "merge", args: ["merge", "t-1"] },
		{ key: "drop", args: ["drop", "t-1", "--force"] },
	];
	const cjk = /[\u4e00-\u9fff]/;
	for (const language of ["zh", "en"]) {
		for (const item of cases) {
			const { deps, notes } = makeDeps(language as "en" | "zh");
			await handleWorktreeCommand(item.args, deps);
			const out = notes.at(-1)?.text ?? "";
			const expected = backend[item.key];
			const want = `${language === "zh" ? expected.zh : expected.en}${item.extra ?? ""}`;
			if (language === "zh") {
				expect(out === want && !out.includes(expected.en), `the zh echo of ${item.key} must be the backend messageZh verbatim: ${out}`).toBeTruthy();
			} else {
				expect(out === want && !cjk.test(out), `the en echo of ${item.key} must use message with zero CJK: ${out}`).toBeTruthy();
			}
		}
	}
});


it("command: worktree show/list reject extra arguments instead of silently dropping them", async () => {
	const { parseWorktreeShowArgs, parseWorktreeListArgs } = __load8;
	expect(parseWorktreeShowArgs(["t-1"])).toEqual({ taskId: "t-1" });
	expect(parseWorktreeListArgs([])).toEqual({});
	expect(parseWorktreeShowArgs(["t-1", "extra"]).error, "a second task id must be rejected").toContain("只能显示一个任务编号");
	expect(parseWorktreeShowArgs(["t-1", "--bogus"]).error, "an unknown show option must be rejected").toContain("不认识的显示选项");
	expect(parseWorktreeListArgs(["t-1"]).error, "list must reject extra arguments").toContain("不接受任何参数");

	const inspected: string[] = [];
	let listed = 0;
	const notes: Notice[] = [];
	const deps = {
		runtime: {
			members: () => [],
			lines: () => [],
			costReport: () => [],
			focus: undefined,
			focusOn: () => ({ ok: true, who: "boss" }),
			config: { bossDelivery: "auto", language: "zh" },
			paths: stewardPaths(root),
			blockedByDraft: () => undefined,
			getTaskText: () => "",
			setTask: () => {},
			hire: async () => ({ ok: true, message: "" }),
			fire: async () => ({ ok: true, message: "" }),
			worktreeList: () => {
				listed += 1;
				return [];
			},
			inspectWorktree: (taskId: string) => {
				inspected.push(taskId);
				return { ok: false, message: `inspected ${taskId}` };
			},
			mergeWorktree: () => ({ ok: false, message: "" }),
			discardWorktree: () => ({ ok: false, message: "" }),
		},
		ui: { enter() {}, attach() {}, exit() {}, refresh() {} },
		ctx: { cwd: root, ui: { notify: (text: string, level?: string) => notes.push({ text, level }), confirm: async () => true } },
		resetAll: () => {},
		reviewPendingHire: async () => {},
	};
	await runCmd("worktree show t-1 extra", deps);
	expect(inspected.length === 0, `show with extra args must not inspect anything: ${JSON.stringify(inspected)}`).toBeTruthy();
	expect(notes.at(-1)?.level === "warning" && notes.at(-1)?.text.includes("只能显示一个任务编号"), `show extra args must warn with usage: ${JSON.stringify(notes)}`).toBeTruthy();

	notes.length = 0;
	await runCmd("worktree list --bogus", deps);
	expect(listed === 0, `list with extra args must not list anything: ${listed}`).toBeTruthy();
	expect(notes.at(-1)?.level === "warning" && notes.at(-1)?.text.includes("不接受任何参数"), `list extra args must warn with usage: ${JSON.stringify(notes)}`).toBeTruthy();

	// Existing legal forms still work.
	notes.length = 0;
	await runCmd("worktree show t-1", deps);
	expect(inspected.length === 1 && inspected[0] === "t-1", `show <taskId> must still inspect the task: ${JSON.stringify(inspected)}`).toBeTruthy();
	notes.length = 0;
	await runCmd("worktree list", deps);
	expect(listed === 1, `list with no args must still list: ${listed}`).toBeTruthy();
});
