import { expect, it } from "vitest";

import {
	checkWorktreeToolCall,
	containsGitStashCommand,
	containsWorktreeDepInstallCommand,
	WORKTREE_DEP_INSTALL_BLOCK_REASON,
	WORKTREE_STASH_BLOCK_REASON,
} from "../../src/rack/worktree-guard.ts";

/**
 * `exec` 是纯透传包装命令：`exec git stash pop` 之后真正执行的仍是 `git stash pop`。
 * 旧版 `TRANSPARENT_WRAPPERS` 漏了 `exec`，于是 `exec git stash pop` / `exec pnpm install`
 * 直接把整条命令当「未知命令」放行——一行前缀就能绕过 `git stash` 与依赖安装两大硬拦。
 *
 * 同时钉住「按包装命令分别维护取值选项」：`exec -a name` 消费 argv[0]，但 `-a` 不是
 * `time`/`nice`/`timeout` 的取值项，共享一张表会把 `time -a git stash` 错读成执行 `stash`。
 */
const stashWrappers = [
	"exec git stash",
	"exec git stash pop",
	"exec -c -- git stash pop",
	"exec -a renamed git stash pop",
	"exec -l -- git stash",
	"exec -- git stash apply",
	"env exec git stash pop",
	"nohup exec git stash pop",
	"exec env FOO=1 git stash pop",
];

const depWrappers = [
	"exec pnpm install",
	"exec -c -- pnpm install --frozen-lockfile",
	"exec -a pnpm-alias pnpm add left-pad",
	"exec -- npm install",
	"exec -l -- yarn add left-pad",
	"exec bash -c 'pnpm install'",
];

const harmless = [
	"exec ls",
	"exec -cl bash",
	"exec -a renamed --version",
	"exec 2>/dev/null",
	"exec pnpm check",
	"exec git status",
];

it("worktree-guard：exec 透传包装不再绕过 git stash 拦截", () => {
	for (const command of stashWrappers) {
		expect(containsGitStashCommand(command), `必须拦截：${command}`).toBe(true);
	}
});

it("worktree-guard：exec 透传包装不再绕过依赖安装拦截", () => {
	for (const command of depWrappers) {
		expect(containsWorktreeDepInstallCommand(command), `必须拦截：${command}`).toBe(true);
	}
});

it("worktree-guard：exec 的 -c/-l/--/-a 解析不误伤正常命令", () => {
	for (const command of harmless) {
		expect(containsGitStashCommand(command), `不得误拦 stash：${command}`).toBe(false);
		expect(containsWorktreeDepInstallCommand(command), `不得误拦依赖安装：${command}`).toBe(false);
	}
	// `-a` 只对 exec 是取值项：共用一张表会把 `git` 当成 `-a` 的值而漏掉后面的真命令。
	expect(containsGitStashCommand("time -a git stash"), "time 的 -a 不取值，后面的 git stash 仍须拦截").toBe(true);
	expect(containsWorktreeDepInstallCommand("nice -n 5 pnpm install"), "nice -n 5 的取值仍须正确跳过").toBe(true);
});

it("worktree-guard：checkWorktreeToolCall 对 exec 前缀命令给出对应拦截理由", () => {
	const stash = checkWorktreeToolCall(
		{ toolName: "bash", input: { command: "exec -a probe git stash pop" } },
		"/tmp/whatever",
		{ isolated: true },
	);
	expect(stash?.block, "exec 前缀的 git stash 必须被拦").toBe(true);
	expect(stash?.reason, "应复用 stash 拦截理由").toBe(WORKTREE_STASH_BLOCK_REASON);

	const install = checkWorktreeToolCall(
		{ toolName: "bash", input: { command: "exec pnpm install" } },
		"/tmp/whatever",
		{ isolated: true },
	);
	expect(install?.block, "exec 前缀的 pnpm install 必须被拦").toBe(true);
	expect(install?.reason, "应复用依赖安装拦截理由").toBe(WORKTREE_DEP_INSTALL_BLOCK_REASON);

	expect(
		checkWorktreeToolCall({ toolName: "bash", input: { command: "exec pnpm check" } }, "/tmp/whatever", { isolated: true }),
		"exec pnpm check 属只读校验，必须放行",
	).toBe(undefined);
});
