import { expect, it } from "vitest";
import * as __load3 from "../../src/project/lock.ts";
import { stewardPaths } from "../../src/project/paths.ts";
import * as __load0 from "../../src/rack/rack-protocol.ts";
import * as __load4 from "../../src/rack/worktree-guard.ts";
import * as __load1 from "../../src/team/authz.ts";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import * as __load2 from "../../src/tools/member/worktree.ts";
import * as wt from "../../src/workflow/worktree.ts";
import { claimPath, freshRepo, hasMkfifo, spawnPruneProbe, TOOL_CTX } from "./_worktree-fixture.ts";
import type { RackEvent } from "../../src/rack/rack-protocol.ts";
import { execFileSync, spawn } from "node:child_process";
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { StewardRuntime } from "../../src/workflow/runtime.ts";

it("worktree：manager worktree 工具支持本部门 init/merge/sync/list/show/drop/prune，严禁跨部门、直属、未知归属或越权合入根主分支", async () => {
	const { ROLE_TOOLS, toolsForRole } = __load0;
	const { authorize } = __load1;
	const { createMemberWorktreeTool } = __load2;

	// 1) Tool list and parameter-schema guard: only a manager has worktree, supporting init/merge/sync/list/show/drop/prune.
	expect(toolsForRole("manager").includes("worktree"), "manager 应拥有 worktree 工具").toBeTruthy();
	for (const role of ["worker", "reviewer", "planner"] as const) {
		expect(!ROLE_TOOLS[role].includes("worktree"), `${role} 不应拥有 worktree 工具`).toBeTruthy();
	}
	const emitted: RackEvent[] = [];
	const tool = createMemberWorktreeTool(1, (ev) => {
		emitted.push(ev);
		return true;
	});
	const schemaText = JSON.stringify(tool.parameters);
	for (const action of ["list", "show", "init", "merge", "sync", "drop", "prune"]) {
		expect(schemaText.includes(`"${action}"`), `manager worktree 工具 schema 应包含 ${action}：${schemaText}`).toBeTruthy();
	}
	const guideText = (tool.promptGuidelines ?? []).join("\n");
	expect(guideText.includes("drop") && guideText.includes("merge") && guideText.includes("sync"), "工具提示词应写明 merge、sync 与禁止误删有效 worktree").toBeTruthy();
	const badShow = await tool.execute("wt-1", { action: "show" }, undefined, undefined, TOOL_CTX);
	expect(badShow.isError, "show 缺 taskId 时应拒绝").toBe(true);
	const badMerge = await tool.execute("wt-1b", { action: "merge" }, undefined, undefined, TOOL_CTX);
	expect(badMerge.isError, "merge 缺 taskId 时应拒绝").toBe(true);
	const okPrune = await tool.execute("wt-2", { action: "prune" }, undefined, undefined, TOOL_CTX);
	const pruneEvent = emitted.find((event) => event.kind === "worktree");
	expect(!okPrune.isError && pruneEvent?.action === "prune", "prune 应发出 worktree 事件").toBeTruthy();

	// 2) Runtime permissions: the core manager m_core may only list/show/drop/prune its own department, while docs / direct / unknown ownership are all refused.
	const dir = freshRepo("wt-mgr-authz");
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "m_core", codename: "周正", role: "manager", department: "core" },
		{ name: "w_core", codename: "阿岩", role: "worker", department: "core" },
		{ name: "m_docs", codename: "许墨", role: "manager", department: "docs" },
		{ name: "w_docs", codename: "小满", role: "worker", department: "docs" },
		{ name: "w_direct", codename: "直白", role: "worker", department: "" },
	]);
	saveTeam(paths, team);

	expect(authorize(team, { from: "w_core", action: "worktree", department: "core" }).ok, "非主管不得操作 worktree").toBe(false);
	expect(authorize(team, { from: "m_core", action: "worktree", department: undefined }).ok, "未知归属 worktree 必须被拒绝").toBe(false);
	expect(authorize(team, { from: "m_core", action: "worktree", department: "" }).ok, "直属 boss worktree 必须拒绝主管访问").toBe(false);
	expect(authorize(team, { from: "m_core", action: "worktree", department: "docs" }).ok, "跨部门 worktree 必须拒绝主管访问").toBe(false);
	expect(authorize(team, { from: "m_core", action: "worktree", department: "core" }).ok, "本部门 worktree 应允许主管访问").toBe(true);

	const wtCoreEmpty = wt.createWorktree({ root: dir, taskId: "t-core-empty", owner: "w_core", department: "core" });
	const wtCoreDirty = wt.createWorktree({ root: dir, taskId: "t-core-dirty", owner: "w_core", department: "core" });
	writeFileSync(join(wtCoreDirty.path, "README.md"), "core dirty\n");
	const wtDocs = wt.createWorktree({ root: dir, taskId: "t-docs-1", owner: "w_docs", department: "docs" });
	writeFileSync(join(wtDocs.path, "README.md"), "docs dirty\n");
	const wtDirect = wt.createWorktree({ root: dir, taskId: "t-direct-1", owner: "w_direct", department: "" });
	const wtUnknown = wt.createWorktree({ root: dir, taskId: "t-unknown-1" });

	type WtPayload = { action: Extract<RackEvent, { kind: "worktree" }>["action"]; taskId?: string };
	const replies: Array<{ name: string; text: string }> = [];
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	runtime.pool.insert = async (name, text) => {
		replies.push({ name, text: String(text) });
		return "";
	};
	try {
		runtime.start();
		const sendWt = async (sender: string, payload: WtPayload) => {
			replies.length = 0;
			for (const handler of runtime.pool.eventHandlers) {
				handler(sender, { kind: "worktree", generation: 1, requestId: `r-${payload.action}`, ...payload });
			}
			await new Promise<void>((resolve) => setImmediate(() => resolve()));
			await new Promise<void>((resolve) => setTimeout(() => resolve(), 20));
			return replies.map((r) => r.text).join("\n");
		};

		const listed = await sendWt("m_core", { action: "list" });
		expect(listed.includes("t-core-empty") && listed.includes("t-core-dirty"), `本部门 list 应看到本部门条目：${listed}`).toBeTruthy();
		expect(!listed.includes("t-docs-1") && !listed.includes("t-direct-1") && !listed.includes("t-unknown-1"), `本部门 list 不得泄漏其他部门/直属/未知条目：${listed}`).toBeTruthy();

		const deniedDocs = await sendWt("m_core", { action: "drop", taskId: "t-docs-1" });
		expect(deniedDocs.includes("Refused") && existsSync(wtDocs.path), `跨部门 drop 必须拒绝并保留目录：${deniedDocs}`).toBeTruthy();

		const deniedDirect = await sendWt("m_core", { action: "show", taskId: "t-direct-1" });
		expect(deniedDirect.includes("Refused"), `直属 worktree show 必须拒绝：${deniedDirect}`).toBeTruthy();

		const deniedUnknown = await sendWt("m_core", { action: "drop", taskId: "t-unknown-1" });
		expect(deniedUnknown.includes("Refused") && existsSync(wtUnknown.path), `未知归属 drop 必须保守拒绝：${deniedUnknown}`).toBeTruthy();

		const pruned = await sendWt("m_core", { action: "prune" });
		expect(pruned.includes("t-core-empty") && !existsSync(wtCoreEmpty.path), `本部门 prune 应清理本部门无效条目：${pruned}`).toBeTruthy();
		expect(existsSync(wtCoreDirty.path) && existsSync(wtDirect.path) && existsSync(wtUnknown.path), "本部门有效及其他部门/直属/未知条目必须完好").toBeTruthy();

		const shown = await sendWt("m_core", { action: "show", taskId: "t-core-dirty" });
		expect(shown.includes("core dirty"), `本部门 show 应返回 diff：${shown}`).toBeTruthy();

		// A manager without force: dropping its own department's worktree that still has uncommitted changes must be blocked outright and keep the site; an already invalid (clean / no unmerged commits) department worktree can be dropped normally.
		const deniedDirtyDrop = await sendWt("m_core", { action: "drop", taskId: "t-core-dirty" });
		expect(deniedDirtyDrop.includes("refusing to drop") && existsSync(wtCoreDirty.path), `部长 drop 未提交改动的 worktree 必须硬拦防误删：${deniedDirtyDrop}`).toBeTruthy();
		const wtCoreClean = wt.createWorktree({ root: dir, taskId: "t-core-clean", owner: "w_core", department: "core" });
		const droppedClean = await sendWt("m_core", { action: "drop", taskId: "t-core-clean" });
		expect(droppedClean.includes("dropped the isolated checkout") && !existsSync(wtCoreClean.path), `本部门无效 worktree 应允许部长 drop：${droppedClean}`).toBeTruthy();
		// Only an explicit boss force may discard a worktree holding uncommitted changes.
		const bossForced = runtime.discardWorktree("t-core-dirty", { force: true });
		expect(bossForced.ok && !existsSync(wtCoreDirty.path), `boss 显式 force drop 应成功：${bossForced.message}`).toBeTruthy();
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree：清理 checkout 时回收对应锁文件，prune 清扫历史陈旧 worktree 锁且保留在用锁与常驻锁", async () => {
	const { acquireProjectLock } = __load3;
	const dir = freshRepo("wt-lock-cleanup");
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "m_core", codename: "周正", role: "manager", department: "core" },
		{ name: "w_core", codename: "阿岩", role: "worker", department: "core" },
	]);
	saveTeam(paths, team);

	const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	try {
		// 1) Build a resident lock, a session lock, a stale orphan lock from history and a shared-lock-without-dir lock.
		mkdirSync(paths.locks, { recursive: true });
		const stateLock = join(paths.locks, "state.sqlite");
		const historyLock = join(paths.locks, "task-history.sqlite");
		const sessionLock = join(paths.locks, "session-old-sess.sqlite");
		const orphanLock = join(paths.locks, "worktree-old-orphan.sqlite");
		const busyNoDirLock = wt.worktreeLockFile(dir, "t-busy-nodir");
		for (const p of [stateLock, historyLock, sessionLock, orphanLock, busyNoDirLock]) {
			writeFileSync(p, "");
		}
		const releaseBusy = acquireProjectLock(busyNoDirLock, "shared");

		try {
			// 2) Create two worktrees and drop the matching worktree lock files by hand: after the drop the matching lock must vanish at once.
			const wtDrop = wt.createWorktree({ root: dir, taskId: "t-drop-lock", owner: "w_core", department: "core" });
			const dropLock = wt.worktreeLockFile(dir, "t-drop-lock");
			writeFileSync(dropLock, "");

			const wtDirty = wt.createWorktree({ root: dir, taskId: "t-keep-dirty", owner: "w_core", department: "core" });
			writeFileSync(join(wtDirty.path, "README.md"), "keep me\n");
			const dirtyLock = wt.worktreeLockFile(dir, "t-keep-dirty");
			writeFileSync(dirtyLock, "");

			const dropped = rt.discardWorktree("t-drop-lock");
			expect(dropped.ok && !existsSync(wtDrop.path), `discardWorktree 应成功清理目录：${dropped.message}`).toBeTruthy();
			expect(!existsSync(dropLock), `discardWorktree 完成后应回收锁文件：${dropLock}`).toBeTruthy();

			// 3) A filtered partial prune (simulating a manager cleaning only its own department) must not overreach and sweep other stale historical locks.
			const wtDeptEmpty = wt.createWorktree({ root: dir, taskId: "t-dept-empty", owner: "w_core", department: "core" });
			const deptLock = wt.worktreeLockFile(dir, "t-dept-empty");
			writeFileSync(deptLock, "");
			const scopedPrune = rt.pruneWorktrees({ filter: (r) => r.department === "core" });
			expect(scopedPrune.ok && scopedPrune.prunedLocks.includes("worktree-t-dept-empty.sqlite"), `局部 prune 应报告已回收锁：${JSON.stringify(scopedPrune)}`).toBeTruthy();
			expect(!existsSync(wtDeptEmpty.path) && !existsSync(deptLock), "局部 prune 应顺便回收本部门已删 worktree 的锁").toBeTruthy();
			expect(existsSync(orphanLock), "局部 prune 不得清扫其他全局陈旧 worktree 锁").toBeTruthy();

			// 4) A global prune sweeps orphan stale locks but must keep in-use / held / resident / session locks.
			const pruned = rt.pruneWorktrees({ pruneOrphanBranches: true });
			expect(pruned.ok && pruned.prunedLocks.includes("worktree-old-orphan.sqlite"), `全局 prune 应回收历史陈旧锁：${JSON.stringify(pruned)}`).toBeTruthy();
			expect(!existsSync(orphanLock), "历史陈旧 worktree 锁应被删除").toBeTruthy();
			expect(existsSync(dirtyLock), "仍有有效 worktree 的锁文件必须保留").toBeTruthy();
			expect(existsSync(busyNoDirLock), "另一进程仍持共享锁的 worktree 锁必须保留").toBeTruthy();
			expect(existsSync(stateLock) && existsSync(historyLock) && existsSync(sessionLock), "state/task-history/session 锁绝不能被删除").toBeTruthy();
		} finally {
			releaseBusy();
		}
	} finally {
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree：隔离目录内硬拦 git stash（含链式/选项/子 shell 变形），不误拦普通命令与主仓库", async () => {
	const {
		WORKTREE_STASH_BLOCK_REASON,
		checkWorktreeToolCall,
		containsGitStashCommand,
		isIsolatedWorktreeDir,
	} = __load4;

	// 1) Every git stash form that should be intercepted
	const blocked = [
		"git stash",
		"git stash push -m 'wip'",
		"git stash save",
		"git stash pop",
		"git stash apply stash@{0}",
		"git stash drop",
		"git stash clear",
		"git stash list",
		"git -C /tmp/wt --no-pager stash pop",
		"/usr/bin/git -c user.name=a --git-dir=/tmp/repo/.git stash",
		"FOO=1 env git stash",
		"timeout 10 git stash pop",
		"pnpm unit && git stash",
		"echo hi; git stash pop",
		"git diff || git stash",
		"echo ok\ngit stash push -u\npnpm unit",
		"echo $(git stash list)",
		"echo `git stash`",
		'bash -c "git stash pop"',
		"sh -lc 'git -C . stash'",
		'(git stash)',
	];
	for (const cmd of blocked) {
		expect(containsGitStashCommand(cmd), `必须拦截 git stash 命令：${cmd}`).toBe(true);
	}

	// 2) Safe commands, and commands where stash only appears in a comment/string, must never be intercepted
	const allowed = [
		"git status",
		"git diff",
		"git archive HEAD | tar -x -C /tmp/baseline",
		"git diff > /tmp/my.patch && git apply /tmp/my.patch",
		'git log --grep="stash"',
		"git diff src/stash.ts",
		"git checkout -- src/stash.ts",
		'echo "do not use git stash in worktrees"',
		'rg "git stash" src/',
		"# git stash is forbidden\ngit status",
		"pnpm check",
	];
	for (const cmd of allowed) {
		expect(containsGitStashCommand(cmd), `不应误拦安全命令：${cmd}`).toBe(false);
	}

	// 3) Real repo main dir vs real git worktree isolated dir verdict + tool_call guard behaviour
	const dir = freshRepo("wt-stash-guard");
	try {
		expect(isIsolatedWorktreeDir(dir), "主仓库 .git 是目录，不应判为隔离 worktree").toBe(false);
		expect(checkWorktreeToolCall({ toolName: "bash", input: { command: "git stash" } }, dir), "主仓库内运行 git stash 不应被 worktree 守卫拦截").toBe(undefined);

		const created = wt.createWorktree({ root: dir, taskId: "t-stash-check", owner: "w1", department: "core" });
		try {
			expect(isIsolatedWorktreeDir(created.path), "真实 git worktree 必须被识别为隔离目录").toBe(true);
			const blockedBash = checkWorktreeToolCall({ toolName: "bash", input: { command: "git stash pop" } }, created.path);
			expect(blockedBash?.block === true &&
					blockedBash.reason === WORKTREE_STASH_BLOCK_REASON &&
					blockedBash.reason.includes("git archive HEAD") &&
					blockedBash.reason.includes("mktemp -d") &&
					!blockedBash.reason.includes("/tmp/baseline") &&
					!blockedBash.reason.includes("/tmp/my.patch"), `隔离 worktree 内 bash 运行 git stash 必须被硬拦并给出不撞名的安全替代方案：${JSON.stringify(blockedBash)}`).toBeTruthy();
			const blockedPs = checkWorktreeToolCall({ toolName: "powershell", args: { command: "git.exe stash" } }, created.path);
			expect(blockedPs?.block, "隔离 worktree 内 powershell 运行 git.exe stash 也应被拦截").toBe(true);
			expect(checkWorktreeToolCall({ toolName: "bash", input: { command: "git archive HEAD | tar -x -C /tmp/base" } }, created.path), "隔离 worktree 内使用安全替代 git archive HEAD 必须放行").toBe(undefined);
			expect(checkWorktreeToolCall({ toolName: "read", input: { path: "src/stash.ts" } }, created.path), "非 shell 工具不应被拦截").toBe(undefined);
		} finally {
			wt.removeWorktree(created, { force: true });
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

interface PrunePayload {
	ok: boolean;
	pruned?: number;
	message?: string;
}

/** The result file the probe writes (JSON): the parent asserts on the payload instead of guessing from the exit code. */
const readJSON = <T>(file: string): T => JSON.parse(readFileSync(file, "utf8")) as T;

it("worktree：prune 只回收它判过的那份占位，判完被换手的活占位一条都不许删（R-30）", async (ctx) => {
	// Use a FIFO as the placeholder: prune's read blocks on open/read, which pins the "decided to acted" window exactly, without guessing timing from a sleep.
	// Flow: the child blocks in open/read(FIFO) -> the parent swaps the placeholder path for a live placeholder -> then feeds stale content to let the read return.
	if (!hasMkfifo()) ctx.skip("没有 mkfifo，无法构造可暂停的占位");
	const dir = freshRepo("wt-prune-seize");
	const claim = claimPath(dir, "t-prune-seize");
	const outFile = join(dir, "pruned.json");
	mkdirSync(dirname(claim), { recursive: true });
	execFileSync("mkfifo", [claim]);
	const probe = spawnPruneProbe(dir, outFile);
	const closed = probe.done;
	let writer: number | undefined;
	try {
		// Give the child time to get stuck in read; at this point the placeholder is still a FIFO nobody has written to.
		await new Promise<void>((resolve) => setTimeout(() => resolve(), 600));
		writer = openSync(claim, "w");
		// The read is still blocked: atomically swap the path for this process's live placeholder (content carries a live pid) while the child still holds the FIFO inode.
		rmSync(claim, { force: true });
		writeFileSync(claim, String(process.pid));
		// Feed stale content again: the verdict is still "stale", but the path now holds someone else's live placeholder.
		writeSync(writer, "999999" + String.fromCharCode(10));
		closeSync(writer);
		writer = undefined;
		await closed;
		const payload = readJSON<PrunePayload>(outFile);
		expect(payload.ok, `prune 不该抛错：${JSON.stringify(payload)}`).toBeTruthy();
		expect(existsSync(claim), "判完到动手之间换上的活占位不得被 prune 删掉（R-30）").toBeTruthy();
		expect(lstatSync(claim).isFile() && readFileSync(claim, "utf8").trim() === String(process.pid), "活占位必须原样留在原地").toBeTruthy();
	} finally {
		if (writer !== undefined) closeSync(writer);
		rmSync(claim, { force: true });
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree：prune 夺权后确认搬走的不是判过的那份，必须原样还回并跳过（R-30）", async () => {
	const dir = freshRepo("wt-prune-restore");
	const claim = claimPath(dir, "t-prune-restore");
	const outFile = join(dir, "pruned.json");
	try {
		mkdirSync(dirname(claim), { recursive: true });
		const dying = spawn(process.execPath, ["-e", ""]);
		const deadPid = dying.pid;
		await new Promise((resolve) => dying.on("close", resolve));
		writeFileSync(claim, String(deadPid));
		// Widen the window from "decided" to "rename takeover" so the next hand-off lands firmly inside it.
		const probe = spawnPruneProbe(dir, outFile, { PI_STEWARD_TEST_PRUNE_DELAY_MS: "1200" });
		const closed = probe.done;
		await new Promise<void>((resolve) => setTimeout(() => resolve(), 500));
		writeFileSync(claim, String(process.pid));
		await closed;
		const payload = readJSON<PrunePayload>(outFile);
		expect(payload.ok, `prune 不该抛错：${JSON.stringify(payload)}`).toBeTruthy();
		expect(existsSync(claim) && readFileSync(claim, "utf8").trim() === String(process.pid), "夺到的不是判过的那份，必须硬链接还回并认输").toBeTruthy();
		const leftovers = readdirSync(dirname(claim)).filter((entry) => entry.includes(".pruned."));
		expect(leftovers.length, `还回后不该留下夺权残骸：${leftovers.join(",")}`).toBe(0);
	} finally {
		rmSync(claim, { force: true });
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree：创建时自动投影安全只读 node_modules（真实目录 + 逐包/.bin 软链，跳过 .pnpm 元数据，不污染 git 状态，删除不伤主仓）", () => {
	// 1) A repo that already ignores node_modules/ in .gitignore: project automatically and protect the main repo
	const dir = freshRepo("wt-nm-project");
	try {
		writeFileSync(join(dir, ".gitignore"), "node_modules/\n.pi/\n");
		execFileSync("git", ["add", ".gitignore"], { cwd: dir });
		execFileSync("git", ["commit", "-m", "ignore node_modules"], { cwd: dir, stdio: "ignore" });

		// Build a simulated pnpm layout: real packages under .pnpm + top-level relative symlinks + @scope relative symlinks + .bin executables + metadata files + a dangling link
		const mainNm = join(dir, "node_modules");
		const tsStore = join(mainNm, ".pnpm/typescript@5.9.3/node_modules/typescript");
		const scopeStore = join(mainNm, ".pnpm/@scope+pkg@1.0.0/node_modules/@scope/pkg");
		mkdirSync(tsStore, { recursive: true });
		mkdirSync(scopeStore, { recursive: true });
		mkdirSync(join(mainNm, "@scope"), { recursive: true });
		mkdirSync(join(mainNm, ".bin"), { recursive: true });
		writeFileSync(join(tsStore, "index.js"), "export const ts = '5.9.3';\n");
		writeFileSync(join(scopeStore, "index.js"), "export const pkg = '1.0.0';\n");
		writeFileSync(join(mainNm, ".bin/tsc"), "#!/bin/sh\necho tsc-ok\n");
		writeFileSync(join(mainNm, ".modules.yaml"), "layoutVersion: 5\n");
		writeFileSync(join(mainNm, ".pnpm-workspace-state-v1.json"), JSON.stringify({ projects: { [dir]: { name: "demo" } } }));
		const linkType = process.platform === "win32" ? "junction" : undefined;
		symlinkSync(".pnpm/typescript@5.9.3/node_modules/typescript", join(mainNm, "typescript"), linkType);
		symlinkSync("../.pnpm/@scope+pkg@1.0.0/node_modules/@scope/pkg", join(mainNm, "@scope/pkg"), linkType);
		symlinkSync(".pnpm/missing@0.0.0/node_modules/broken", join(mainNm, "broken-pkg"), linkType);

		const created = wt.createWorktree({ root: dir, taskId: "t-nm-proj", owner: "w1", department: "core" });
		try {
			const wtNm = join(created.path, "node_modules");
			expect(!lstatSync(wtNm).isSymbolicLink() && lstatSync(wtNm).isDirectory(), "worktree/node_modules 必须是真实目录，绝不能整目录软链指向主仓").toBeTruthy();
			expect(!lstatSync(join(wtNm, ".bin")).isSymbolicLink() && lstatSync(join(wtNm, ".bin")).isDirectory(), "worktree/node_modules/.bin 必须是真实目录").toBeTruthy();
			expect(!lstatSync(join(wtNm, "@scope")).isSymbolicLink() && lstatSync(join(wtNm, "@scope")).isDirectory(), "worktree/node_modules/@scope 必须是真实目录").toBeTruthy();

			// Top-level packages, @scope packages and .bin entries are readable and resolve to the real bodies in the main repo
			expect(lstatSync(join(wtNm, "typescript")).isSymbolicLink(), "顶层包应按条目软链").toBeTruthy();
			expect(readFileSync(join(wtNm, "typescript/index.js"), "utf8").includes("5.9.3"), "顶层包软链应解析到主仓真实包").toBeTruthy();
			expect(lstatSync(join(wtNm, "@scope/pkg")).isSymbolicLink(), "@scope 包应按条目软链").toBeTruthy();
			expect(readFileSync(join(wtNm, "@scope/pkg/index.js"), "utf8").includes("1.0.0"), "@scope 包软链应解析到主仓真实包").toBeTruthy();
			expect(lstatSync(join(wtNm, ".bin/tsc")).isSymbolicLink(), ".bin 入口应按条目软链").toBeTruthy();
			expect(readFileSync(join(wtNm, ".bin/tsc"), "utf8").includes("tsc-ok"), ".bin 入口软链应可读").toBeTruthy();

			// .pnpm, .modules.yaml, .pnpm-workspace-state-v1.json and dangling links must never be projected into the worktree
			expect(!existsSync(join(wtNm, ".pnpm")), "不得把 .pnpm 虚拟存储映射到 worktree").toBeTruthy();
			expect(!existsSync(join(wtNm, ".modules.yaml")), "不得把 .modules.yaml 映射到 worktree").toBeTruthy();
			expect(!existsSync(join(wtNm, ".pnpm-workspace-state-v1.json")), "不得把 .pnpm-workspace-state-v1.json 映射到 worktree").toBeTruthy();
			let brokenExists = true;
			try {
				lstatSync(join(wtNm, "broken-pkg"));
			} catch {
				brokenExists = false;
			}
			expect(!brokenExists, "主仓悬空断链不应被复制到 worktree").toBeTruthy();

			// Does not pollute git status and does not block the merge cleanup
			expect(wt.hasChanges(created), "投影后的 node_modules 不得造成 worktree 变脏").toBe(false);
			const ignored = wt.ignoredArtifacts(created.path);
			expect(ignored.ok && ignored.files.length === 0, `投影后的 node_modules 不得被当成未提交交付物：${JSON.stringify(ignored)}`).toBeTruthy();

			// Deleting or changing package symlinks inside the worktree must leave the main repo intact
			rmSync(join(wtNm, "typescript"), { force: true });
			rmSync(join(wtNm, "@scope/pkg"), { force: true });
			expect(readlinkSync(join(mainNm, "typescript")), "删改 worktree 包软链绝不能影响主仓顶层软链").toBe(".pnpm/typescript@5.9.3/node_modules/typescript");
			expect(readlinkSync(join(mainNm, "@scope/pkg")), "删改 worktree @scope 软链绝不能影响主仓 @scope 软链").toBe("../.pnpm/@scope+pkg@1.0.0/node_modules/@scope/pkg");

			// Calling projection again when node_modules already exists must skip as-is, and it can be re-projected after deletion (compatible with reusing existing worktrees)
			expect(wt.projectWorktreeNodeModules(dir, created.path), "目标 node_modules 已存在时不得覆写").toBe(false);
			rmSync(wtNm, { recursive: true, force: true });
			expect(wt.projectWorktreeNodeModules(dir, created.path), "缺失 node_modules 的既有 worktree 复用时应可自动补投").toBe(true);
			expect(readFileSync(join(wtNm, "typescript/index.js"), "utf8").includes("5.9.3"), "补投后应立即可读").toBeTruthy();
		} finally {
			const removed = wt.removeWorktree(created, { force: true });
			expect(removed.ok, `删除带投影 node_modules 的 worktree 应成功：${removed.reason}`).toBeTruthy();
		}

		// After the worktree is deleted the main repo's node_modules and the real bodies are all intact
		expect(readFileSync(join(mainNm, "typescript/index.js"), "utf8").includes("5.9.3"), "删 worktree 后主仓 typescript 必须完好").toBeTruthy();
		expect(readFileSync(join(mainNm, "@scope/pkg/index.js"), "utf8").includes("1.0.0"), "删 worktree 后主仓 @scope/pkg 必须完好").toBeTruthy();
		expect(readFileSync(join(mainNm, ".bin/tsc"), "utf8").includes("tsc-ok"), "删 worktree 后主仓 .bin/tsc 必须完好").toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}

	// 2) A repo that does not ignore node_modules/ in .gitignore: do not project, to avoid untracked files
	const plain = freshRepo("wt-nm-no-ignore");
	try {
		mkdirSync(join(plain, "node_modules/foo"), { recursive: true });
		writeFileSync(join(plain, "node_modules/foo/index.js"), "export const foo = 1;\n");
		const created = wt.createWorktree({ root: plain, taskId: "t-nm-no-ign", allowDirty: true, owner: "w1", department: "core" });
		try {
			expect(!existsSync(join(created.path, "node_modules")), "未忽略 node_modules 的仓库不得自动投影").toBeTruthy();
			expect(wt.hasChanges(created), "未投影时 worktree 应保持干净").toBe(false);
		} finally {
			wt.removeWorktree(created, { force: true });
		}
	} finally {
		rmSync(plain, { recursive: true, force: true });
	}
});

it("worktree：隔离目录内硬拦包管理器写依赖与整目录 node_modules 软链，同时注入 pnpm_config_verify_deps_before_run=false", async () => {
	const {
		WORKTREE_DEP_INSTALL_BLOCK_REASON,
		WORKTREE_NODE_MODULES_SYMLINK_BLOCK_REASON,
		checkWorktreeToolCall,
		containsWorktreeDepInstallCommand,
		containsWorktreeNodeModulesSymlinkCommand,
		rewriteWorktreeBashEnv,
	} = __load4;

	// 1) Package-manager install / dependency-rewriting commands should be blocked outright
	const blockedInstalls = [
		"pnpm install",
		"pnpm install --frozen-lockfile",
		"pnpm i",
		"pnpm --offline i",
		"pnpm -C . add lodash",
		"pnpm --dir /tmp/wt install",
		"pnpm add -D foo",
		"pnpm remove foo",
		"pnpm rm foo",
		"pnpm up",
		"pnpm link",
		"pnpm prune",
		"pnpm rebuild",
		"pnpm dedupe",
		"pnpm approve-builds",
		"pn i",
		"/usr/local/bin/pnpm install",
		"npm install",
		"npm i",
		"npm ci",
		"npm uninstall foo",
		"yarn",
		"yarn --frozen-lockfile",
		"yarn install",
		"yarn add foo",
		"yarn remove foo",
		"bun install",
		"bun add foo",
		"echo ok && pnpm install",
		'bash -c "pnpm i --offline"',
		"echo $(pnpm install)",
		"FOO=1 timeout 30 pnpm add x",
		"pnpm.exe install",
	];
	for (const cmd of blockedInstalls) {
		expect(containsWorktreeDepInstallCommand(cmd), `必须拦截依赖安装/改写命令：${cmd}`).toBe(true);
	}

	// 2) Safe scripts and read-only commands must never be intercepted
	const allowedPkgCmds = [
		"pnpm check",
		"pnpm check:verbose",
		"pnpm unit",
		"pnpm unit worktree",
		"pnpm typecheck",
		"pnpm lint",
		"pnpm check:docs",
		"pnpm run check",
		"pnpm exec tsc --noEmit",
		"pnpm --config.verifyDepsBeforeRun=false typecheck",
		"pnpm ls",
		"pnpm why typescript",
		"pnpm --version",
		"npm test",
		"npm run lint",
		"npm --version",
		"yarn test",
		"yarn run check",
		"yarn --version",
		"yarn -h",
		"bun test",
		"bun run check",
		'echo "pnpm install"',
		'rg "pnpm install" src/',
		"# pnpm install\npnpm unit",
	];
	for (const cmd of allowedPkgCmds) {
		expect(containsWorktreeDepInstallCommand(cmd), `不应误拦合法包管理器命令：${cmd}`).toBe(false);
	}

	// 3) Symlinking the whole node_modules or .pnpm into the current worktree or a /tmp verification dir must be blocked outright, while per-package symlinks still pass
	const blockedSymlinks = [
		"ln -s /repo/node_modules node_modules",
		"ln -sfn /repo/node_modules ./node_modules",
		"ln -sf ../../node_modules node_modules/",
		"ln --symbolic /repo/node_modules node_modules",
		"ln -s /repo/node_modules .",
		"ln -s /repo/node_modules",
		"ln -s -t . /repo/node_modules",
		"ln -s --target-directory=. /repo/node_modules",
		"ln -s /repo/node_modules /tmp/../repo/node_modules",
		'ln -sfn "$PWD/node_modules" /tmp/build/node_modules',
		"ln -s /repo/node_modules /tmp/r21/node_modules",
		"ln -s -t /tmp/build /repo/node_modules",
		'ln -s /repo/node_modules "$TMPDIR/build/node_modules"',
		"ln -s /repo/node_modules/.pnpm /tmp/build/node_modules/.pnpm",
		"rm -f node_modules && ln -sfn /repo/node_modules node_modules",
		'bash -c "ln -s /repo/node_modules node_modules"',
	];
	for (const cmd of blockedSymlinks) {
		expect(containsWorktreeNodeModulesSymlinkCommand(cmd), `必须拦截整目录 node_modules/.pnpm 软链：${cmd}`).toBe(true);
	}
	const allowedSymlinks = [
		"ln -s /repo/node_modules/typescript /tmp/build/node_modules/typescript",
		"ln -s /repo/node_modules/.bin/tsc /tmp/build/node_modules/.bin/tsc",
		"ln -s src/a.ts src/b.ts",
		"ln /tmp/a /tmp/b",
		'echo "ln -s /repo/node_modules node_modules"',
		"# ln -s /repo/node_modules node_modules\npnpm check",
	];
	for (const cmd of allowedSymlinks) {
		expect(containsWorktreeNodeModulesSymlinkCommand(cmd), `不应误拦合法软链命令：${cmd}`).toBe(false);
	}

	// 4) tool_call guard and env-var injection for the real main repo vs an isolated worktree
	const dir = freshRepo("wt-dep-guard");
	try {
		expect(checkWorktreeToolCall({ toolName: "bash", input: { command: "pnpm install" } }, dir), "主仓库内运行 pnpm install 不应被 worktree 守卫拦截").toBe(undefined);
		const mainCheckRecord = { toolName: "bash", input: { command: "pnpm check" } };
		expect(rewriteWorktreeBashEnv(mainCheckRecord, dir), "主仓库普通命令不应被改写环境变量").toBe(false);
		expect(mainCheckRecord.input.command, "主仓库普通命令内容应保持不变").toBe("pnpm check");

		const created = wt.createWorktree({ root: dir, taskId: "t-dep-guard", owner: "w1", department: "core" });
		try {
			const blockedInstall = checkWorktreeToolCall({ toolName: "bash", input: { command: "pnpm install --frozen-lockfile" } }, created.path);
			expect(blockedInstall?.block === true && blockedInstall.reason === WORKTREE_DEP_INSTALL_BLOCK_REASON, `隔离 worktree 内 pnpm install 必须被拦截：${JSON.stringify(blockedInstall)}`).toBeTruthy();
			const blockedLink = checkWorktreeToolCall(
				{ toolName: "bash", input: { command: `ln -sfn ${dir}/node_modules node_modules` } },
				created.path,
			);
			expect(blockedLink?.block === true && blockedLink.reason === WORKTREE_NODE_MODULES_SYMLINK_BLOCK_REASON, `隔离 worktree 内整目录 ln -s node_modules 必须被拦截：${JSON.stringify(blockedLink)}`).toBeTruthy();

			// pnpm check inside the isolated dir passes and gets pnpm_config_verify_deps_before_run=false injected automatically (idempotent)
			const wtBash = { toolName: "bash", input: { command: "pnpm check" } };
			expect(checkWorktreeToolCall(wtBash, created.path), "隔离 worktree 内 pnpm check 应放行").toBe(undefined);
			expect(rewriteWorktreeBashEnv(wtBash, created.path), "隔离 worktree 内 bash 应注入 pnpm 环境变量").toBe(true);
			expect(wtBash.input.command, `bash 注入结果不符：${wtBash.input.command}`).toBe("export pnpm_config_verify_deps_before_run=false\npnpm check");
			expect(rewriteWorktreeBashEnv(wtBash, created.path), "重复注入必须幂等跳过").toBe(false);

			const wtPwsh = { toolName: "powershell", args: { command: "pnpm unit" } };
			expect(rewriteWorktreeBashEnv(wtPwsh, created.path), "隔离 worktree 内 powershell 也应注入环境变量").toBe(true);
			expect(wtPwsh.args.command, `powershell 注入结果不符：${wtPwsh.args.command}`).toBe("$env:pnpm_config_verify_deps_before_run = 'false'\npnpm unit");

			// Explicitly cd-ing from the main repo into a steward worktree likewise blocks dependency writes/symlinks and injects the no-auto-reinstall variable for pnpm check
			const crossInstall = checkWorktreeToolCall(
				{ toolName: "bash", input: { command: `cd ${created.path} && pnpm install` } },
				dir,
			);
			expect(crossInstall?.block, "从主仓 cd 进入 worktree 执行 pnpm install 也应拦截").toBe(true);
			const crossCheck = { toolName: "bash", input: { command: `cd ${created.path} && pnpm check` } };
			expect(checkWorktreeToolCall(crossCheck, dir), "从主仓 cd 进入 worktree 跑 pnpm check 应放行").toBe(undefined);
			expect(rewriteWorktreeBashEnv(crossCheck, dir), "从主仓 cd 进入 worktree 跑 pnpm check 应注入关闭自动重装变量").toBe(true);
			expect(crossCheck.input.command.startsWith("export pnpm_config_verify_deps_before_run=false\n"), "跨目录进入 worktree 的命令应带上 pnpm 环境变量前缀").toBeTruthy();
		} finally {
			wt.removeWorktree(created, { force: true });
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
