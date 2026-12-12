import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { runStewardCommand } from "../../src/index.js";
import { stewardPaths } from "../../src/project/paths.js";
import type { CommandDeps } from "./helpers/make-command-deps.js";
import { freshRepo } from "../workflow/_worktree-fixture.js";

type Notice = { text: string; level?: string };

/** Put a PATH shim first that breaks only `git worktree list` (repository discovery and the state layout still work). */
function installWorktreeListFailure(dir: string): () => void {
	const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
	const binDir = join(dir, ".git-worktree-list-failure-bin");
	mkdirSync(binDir, { recursive: true });
	writeFileSync(
		join(binDir, "git"),
		`#!/bin/sh\nif [ "$1" = "worktree" ] && [ "$2" = "list" ]; then printf '%s\\n' "injected worktree-list failure" >&2; exit 3; fi\nexec "${realGit}" "$@"\n`,
	);
	chmodSync(join(binDir, "git"), 0o755);
	const previousPath = process.env.PATH;
	process.env.PATH = `${binDir}:${previousPath ?? ""}`;
	return () => {
		process.env.PATH = previousPath;
	};
}

/** Put a PATH shim first that breaks only `git show-ref` (repository discovery and the state layout still work). */
function installShowRefFailure(dir: string): () => void {
	const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
	const binDir = join(dir, ".git-show-ref-failure-bin");
	mkdirSync(binDir, { recursive: true });
	writeFileSync(
		join(binDir, "git"),
		`#!/bin/sh\nif [ "$1" = "show-ref" ]; then printf '%s\\n' "injected show-ref failure" >&2; exit 3; fi\nexec "${realGit}" "$@"\n`,
	);
	chmodSync(join(binDir, "git"), 0o755);
	const previousPath = process.env.PATH;
	process.env.PATH = `${binDir}:${previousPath ?? ""}`;
	return () => {
		process.env.PATH = previousPath;
	};
}

it("/steward team delete --force reports a Git probe failure as an unverified cleanup, not success", async () => {
	const dir = freshRepo("cmd-clear-probe-failure");
	const paths = stewardPaths(dir, "alpha");
	mkdirSync(join(paths.root, "worktree-index"), { recursive: true });
	// A corrupt index still makes the team's worktree artifacts non-empty but yields no loadable record, so the command
	// reaches the stale-artifact probe rather than the per-record force removal.
	writeFileSync(join(paths.root, "worktree-index", "t-unverifiable.json"), "not valid json\n");
	const notes: Notice[] = [];
	const deps = {
		runtime: {
			members: () => [],
			lines: () => [],
			costReport: () => [],
			focus: undefined,
			focusOn: () => ({ ok: true, who: "boss" }),
			config: { bossDelivery: "auto", language: "zh" },
			paths: stewardPaths(dir),
			blockedByDraft: () => undefined,
			getTaskText: () => "",
			setTask: () => {},
			hire: async () => ({ ok: true, message: "" }),
			fire: async () => ({ ok: true, message: "" }),
			worktreeList: () => [],
		},
		ui: { enter() {}, attach() {}, exit() {}, refresh() {} },
		ctx: { cwd: dir, ui: { notify: (text: string, level?: string) => notes.push({ text, level }), confirm: async () => true } },
		resetAll: () => {},
		reviewPendingHire: async () => {},
	};
	const restorePath = installShowRefFailure(dir);
	try {
		await runStewardCommand("team delete alpha --force", deps as unknown as CommandDeps);
		const last = notes.at(-1);
		expect(last?.level, `a probe failure must be surfaced as an error: ${JSON.stringify(notes)}`).toBe("error");
		expect(last?.text, "the failure must name the unverifiable worktree artifact").toContain("工作树产物无法确认");
		expect(last?.text).toContain("团队状态未删除");
		expect(last?.text).toContain("t-unverifiable");
		expect(last?.text, "the failure detail must carry its subject prefix").toContain("t-unverifiable：无法确认");
	} finally {
		restorePath();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("/steward team delete --force refuses to remove worktrees when the worktree-list probe fails", async () => {
	const dir = freshRepo("cmd-clear-worktree-list-failure");
	const paths = stewardPaths(dir, "alpha");
	mkdirSync(join(paths.root, "worktree-index"), { recursive: true });
	writeFileSync(join(paths.root, "worktree-index", "t-list-unverified.json"), "not valid json\n");
	const notes: Notice[] = [];
	const deps = {
		runtime: {
			members: () => [],
			lines: () => [],
			costReport: () => [],
			focus: undefined,
			focusOn: () => ({ ok: true, who: "boss" }),
			config: { bossDelivery: "auto", language: "zh" },
			paths: stewardPaths(dir),
			blockedByDraft: () => undefined,
			getTaskText: () => "",
			setTask: () => {},
			hire: async () => ({ ok: true, message: "" }),
			fire: async () => ({ ok: true, message: "" }),
			worktreeList: () => [],
		},
		ui: { enter() {}, attach() {}, exit() {}, refresh() {} },
		ctx: { cwd: dir, ui: { notify: (text: string, level?: string) => notes.push({ text, level }), confirm: async () => true } },
		resetAll: () => {},
		reviewPendingHire: async () => {},
	};
	const restorePath = installWorktreeListFailure(dir);
	try {
		await runStewardCommand("team delete alpha --force", deps as unknown as CommandDeps);
		const last = notes.at(-1);
		const all = notes.map((note) => note.text).join("\n");
		expect(all, `the worktree-list failure must be surfaced: ${JSON.stringify(notes)}`).toContain("工作树列表无法确认");
		expect(all, "the failure must carry the probe subject").toContain("worktree-list：");
		expect(last?.text, "cleanup must stop instead of reporting success").toContain("团队状态未删除");
		expect(last?.text).toContain("未移除任何隔离目录");
	} finally {
		restorePath();
		rmSync(dir, { recursive: true, force: true });
	}
});
