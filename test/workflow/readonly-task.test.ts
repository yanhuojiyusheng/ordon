import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
	checkWorktreeToolCall,
	guardReadOnlyTaskBashCall,
	isReadOnlyTaskAllowedWritePath,
	READONLY_TASK_BASH_BLOCK_REASON,
	READONLY_TASK_WRITE_BLOCK_REASON,
} from "../../src/rack/worktree-guard.js";
import { createMemberCreateTaskTool } from "../../src/tools/member/create-task.js";
import { isReadOnlyCommand, sandboxAvailable } from "../../src/workflow/readonly.js";
import { StewardRuntime } from "../../src/workflow/runtime.js";
import { readTaskLedger } from "../../src/workflow/task-store.js";
import { git } from "../../src/workflow/worktree.js";
import { hireApproved } from "../helpers/team-factory.js";
import { freshRepo, TOOL_CTX } from "./_worktree-fixture.js";

it("只读分析单工具守卫：仅放行 .pi/steward/tmp/**，仓库源码/团队账本/符号链接逃逸一律硬拦并明确提示", () => {
	const dir = freshRepo("readonly-task-guard");
	try {
		const tmpDir = join(dir, ".pi", "steward", "tmp");
		mkdirSync(tmpDir, { recursive: true });
		mkdirSync(join(dir, "src"), { recursive: true });
		writeFileSync(join(dir, "src", "app.ts"), "export const x = 1;\n");

		expect(isReadOnlyTaskAllowedWritePath(".pi/steward/tmp/design.md", dir, dir)).toBe(true);
		expect(isReadOnlyTaskAllowedWritePath(join(tmpDir, "sub", "plan.md"), dir, dir)).toBe(true);
		expect(isReadOnlyTaskAllowedWritePath("src/app.ts", dir, dir)).toBe(false);
		expect(isReadOnlyTaskAllowedWritePath(".pi/steward/teams/default/board.md", dir, dir)).toBe(false);
		expect(isReadOnlyTaskAllowedWritePath("/tmp/outside.txt", dir, dir)).toBe(false);

		// 放行 .pi/steward/tmp/ 落设计稿
		expect(
			checkWorktreeToolCall(
				{ toolName: "write", input: { path: ".pi/steward/tmp/design.md", content: "# plan" } },
				dir,
				{ repoRoot: dir, role: "worker", readOnlyTask: true },
			),
		).toBeUndefined();

		// 拦截仓库源码 write / edit 并给出明确只读任务提示
		const writeBlocked = checkWorktreeToolCall(
			{ toolName: "write", input: { path: "src/app.ts", content: "bad" } },
			dir,
			{ repoRoot: dir, role: "worker", readOnlyTask: true },
		);
		expect(writeBlocked?.block).toBe(true);
		expect(writeBlocked?.reason).toBe(READONLY_TASK_WRITE_BLOCK_REASON);
		expect(writeBlocked?.reason).toContain("read-only analysis ticket");

		const editBlocked = checkWorktreeToolCall(
			{ toolName: "edit", input: { path: "README.md", oldText: "a", newText: "b" } },
			dir,
			{ repoRoot: dir, role: "worker", readOnlyTask: true },
		);
		expect(editBlocked?.block).toBe(true);
		expect(editBlocked?.reason).toContain("read-only analysis ticket");

		// 符号链接逃逸：.pi/steward/tmp/escape.ts -> src/app.ts 必须被 realpath 解析后硬拦
		if (process.platform !== "win32") {
			const linkPath = join(tmpDir, "escape.ts");
			symlinkSync(join(dir, "src", "app.ts"), linkPath);
			const symBlocked = checkWorktreeToolCall(
				{ toolName: "write", input: { path: linkPath, content: "escape" } },
				dir,
				{ repoRoot: dir, role: "worker", readOnlyTask: true },
			);
			expect(symBlocked?.block).toBe(true);
			expect(symBlocked?.reason).toContain("read-only analysis ticket");
		}

		// 关闭 readOnlyTask 后（下一条写任务）恢复正常写入放行
		expect(
			checkWorktreeToolCall(
				{ toolName: "write", input: { path: "src/app.ts", content: "ok" } },
				dir,
				{ repoRoot: dir, role: "worker", readOnlyTask: false },
			),
		).toBeUndefined();

		// bash 降级路径（无 bwrap 时依赖 isReadOnlyCommand）与提示文案核对
		expect(isReadOnlyCommand("git status && rg readOnly src/")).toBe(true);
		expect(isReadOnlyCommand("echo bad > src/app.ts")).toBe(false);
		expect(isReadOnlyCommand("rm -rf src/app.ts")).toBe(false);
		expect(READONLY_TASK_BASH_BLOCK_REASON).toContain("read-only analysis ticket");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("子部门部长派发 readOnly: true 分析单：不懒建部门/任务 worktree、多 worker 真并行、动态开关只读守卫并拒绝与 isolate 共用", async () => {
	const dir = freshRepo("dept-readonly-task");
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	try {
		await hireApproved(runtime, [
			{ name: "ning", codename: "阿宁", role: "manager", department: "巨域攻坚组" },
			{ name: "w1", codename: "小一", role: "worker", department: "巨域攻坚组" },
			{ name: "w2", codename: "小二", role: "worker", department: "巨域攻坚组" },
		]);

		// 验证成员工具 create_task 正确透传 readOnly: true 事件载荷
		const emittedEvents: unknown[] = [];
		const memberCreateTask = createMemberCreateTaskTool(1, (ev) => {
			emittedEvents.push(ev);
			return true;
		});
		await memberCreateTask.execute(
			"call-ro-1",
			{ target: "w1", goal: "只读调研", readOnly: true },
			undefined,
			undefined,
			TOOL_CTX,
		);
		expect(emittedEvents[0]).toMatchObject({ kind: "delegate", target: "w1", readOnly: true });

		// 互斥校验：readOnly: true 与 isolate: true 同时传必须拒绝
		await expect(
			runtime.createTask("w1", "冲突测试", "ning", undefined, { readOnly: true, isolate: true }),
		).rejects.toThrow("cannot set both readOnly: true and isolate: true");

		// 拦截 pool.runTask 与 setMemberTaskReadOnly 以验证并发执行与动态开关时序
		const toggles: Array<{ member: string; readOnly: boolean }> = [];
		const prompts: Array<{ member: string; text: string }> = [];
		const gates = new Map<string, () => void>();
		const started: string[] = [];
		let bothStartedResolve: (() => void) | undefined;
		const bothStarted = new Promise<void>((resolve) => {
			bothStartedResolve = resolve;
		});

		const pool = runtime.pool as unknown as {
			setMemberTaskReadOnly: (member: string, readOnly: boolean) => Promise<void>;
			runTask: (member: string, text: string) => Promise<{ status: "done"; text: string }>;
			setContext: () => Promise<void>;
		};
		pool.setContext = async () => {};
		pool.setMemberTaskReadOnly = async (member: string, readOnly: boolean) => {
			toggles.push({ member, readOnly });
		};
		pool.runTask = async (member: string, text: string) => {
			prompts.push({ member, text });
			started.push(member);
			if (started.length === 2) bothStartedResolve?.();
			await new Promise<void>((resolve) => {
				gates.set(member, resolve);
			});
			return { status: "done", text: `${member} 分析完成` };
		};

		const t1 = await runtime.createTask("w1", "调研 task-model 拆分", "ning", undefined, { readOnly: true });
		const t2 = await runtime.createTask("w2", "调研 worktree 拆分", "ning", undefined, { readOnly: true });

		// 两个同部门 worker 并发起跑（未卡主写锁）
		await bothStarted;
		expect(started.sort()).toEqual(["w1", "w2"]);
		// 零 worktree、零临时分支创建
		expect(runtime.worktreeList()).toEqual([]);
		const stewardBranches = git(dir, ["for-each-ref", "--format=%(refname:short)", "refs/heads/steward/"]).stdout.trim();
		expect(stewardBranches).toBe("");
		// 账本持久化了 readOnly: true，提示词带只读提示
		const ledger = readTaskLedger(runtime.paths);
		expect(ledger.get(t1.taskId)?.readOnly).toBe(true);
		expect(ledger.get(t2.taskId)?.readOnly).toBe(true);
		expect(prompts.every((p) => p.text.includes("[Read-only analysis task]"))).toBe(true);
		// 起跑前已为两位成员打开任务级只读守卫
		expect(toggles).toContainEqual({ member: "w1", readOnly: true });
		expect(toggles).toContainEqual({ member: "w2", readOnly: true });

		// 放行两单结束
		gates.get("w1")?.();
		gates.get("w2")?.();
		await runtime.settlePending();

		// 结束后自动恢复只读守卫为 false，避免污染后续普通写任务
		expect(toggles).toContainEqual({ member: "w1", readOnly: false });
		expect(toggles).toContainEqual({ member: "w2", readOnly: false });
		expect(runtime.worktreeList()).toEqual([]);
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("部门已有主分支工作树时，readOnly: true 复用部门目录只读且不建子 worktree，结束后自动释放共享绑定", async () => {
	const dir = freshRepo("dept-existing-wt-readonly");
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	try {
		await hireApproved(runtime, [
			{ name: "ning", codename: "阿宁", role: "manager", department: "巨域攻坚组" },
			{ name: "w1", codename: "小一", role: "worker", department: "巨域攻坚组" },
		]);

		const boundDirs: Array<{ member: string; dir: string | undefined }> = [];
		const releasedDirs: Array<{ member: string; expectedDir: string }> = [];
		const pool = runtime.pool as unknown as {
			setMemberDir: (member: string, nextDir: string | undefined) => Promise<void>;
			releaseMemberDir: (member: string, expectedDir: string) => Promise<{ confirmed: boolean }>;
			setMemberTaskReadOnly: (member: string, readOnly: boolean) => Promise<void>;
			runTask: () => Promise<{ status: "done"; text: string }>;
			setContext: () => Promise<void>;
			memberDir: (member: string) => string;
		};
		let curDir = dir;
		pool.setContext = async () => {};
		pool.setMemberDir = async (member: string, nextDir: string | undefined) => {
			curDir = nextDir ?? dir;
			boundDirs.push({ member, dir: nextDir });
		};
		pool.releaseMemberDir = async (member: string, expectedDir: string) => {
			if (curDir === expectedDir) curDir = dir;
			releasedDirs.push({ member, expectedDir });
			return { confirmed: true };
		};
		pool.memberDir = () => curDir;
		pool.setMemberTaskReadOnly = async () => {};
		pool.runTask = async () => ({ status: "done", text: "只读核对完成" });

		// 先显式建好部门主分支 worktree
		const initRes = await runtime.ensureDepartmentWorktree("巨域攻坚组", { owner: "ning", assigner: "boss" });
		expect(initRes.ok, initRes.message).toBe(true);
		if (!initRes.ok) throw new Error(initRes.message);
		const deptWt = initRes.record;
		expect(runtime.worktreeList().length).toBe(1);

		await runtime.createTask("w1", "只读检查部门分支代码", "ning", undefined, { readOnly: true });
		await runtime.settlePending();

		// 仍只有原来的 1 个部门 worktree，没多建任务 worktree
		expect(runtime.worktreeList().length).toBe(1);
		// 执行期间绑定到了部门主分支目录，结束后自动释放共享绑定
		expect(boundDirs.some((entry) => entry.member === "w1" && entry.dir === deptWt.path)).toBe(true);
		expect(releasedDirs).toContainEqual({ member: "w1", expectedDir: deptWt.path });
		expect(curDir).toBe(dir);
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("只读分析单的 shell 守卫：先判原始命令再注入 pnpm 环境前缀，隔离 worktree 内不再跳过改写", () => {
	const prefix = "export pnpm_config_verify_deps_before_run=false\n";

	// 降级路径（无 bwrap）：只读命令放行且注入前缀——旧实现直接 return，前缀永远不会出现
	const allowed = { toolName: "bash", input: { command: "git status" } };
	expect(guardReadOnlyTaskBashCall(allowed, "/repo", { isolated: true, sandboxAvailable: () => false })).toBeUndefined();
	expect(allowed.input?.command).toBe(`${prefix}git status`);
	// 顺序证据：若先注入再判白名单，`export ...` 不是只读命令，会把只读调研全部误拦
	expect(isReadOnlyCommand(`${prefix}git status`)).toBe(false);

	// 写命令仍然硬拦，且不改写原命令
	const blocked = { toolName: "bash", input: { command: "echo bad > src/app.ts" } };
	expect(guardReadOnlyTaskBashCall(blocked, "/repo", { isolated: true, sandboxAvailable: () => false })?.reason).toBe(
		READONLY_TASK_BASH_BLOCK_REASON,
	);
	expect(blocked.input?.command).toBe("echo bad > src/app.ts");

	// 非隔离目录 + 非 steward worktree 命令：不注入、不改写
	const plain = { toolName: "bash", input: { command: "rg readOnly src/" } };
	expect(guardReadOnlyTaskBashCall(plain, "/repo", { isolated: false, sandboxAvailable: () => false })).toBeUndefined();
	expect(plain.input?.command).toBe("rg readOnly src/");

	// powershell 走同一套顺序，只是前缀变成 $env: 写法
	const pwsh = { toolName: "powershell", input: { command: "git status" } };
	expect(guardReadOnlyTaskBashCall(pwsh, "/repo", { isolated: true })).toBeUndefined();
	expect(pwsh.input?.command).toBe("$env:pnpm_config_verify_deps_before_run = 'false'\ngit status");

	// 空命令：既不拦也不注入
	expect(guardReadOnlyTaskBashCall({ toolName: "bash", input: {} }, "/repo", { isolated: true })).toBeUndefined();
});

it("有 bwrap 时只读单命令走内核只读沙箱，且沙箱命令外层仍带 pnpm 环境前缀", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-readonly-sandbox-"));
	try {
		// 本机没有可用 bwrap（或容器不许建 user namespace）时降级路径由上一个用例覆盖
		if (!sandboxAvailable(dir)) return;
		const record = { toolName: "bash", input: { command: "python3 -c 'print(1)'" } };
		// python3 不在只读白名单，能放行即证明走了沙箱
		expect(isReadOnlyCommand("python3 -c 'print(1)'")).toBe(false);
		expect(guardReadOnlyTaskBashCall(record, dir, { isolated: true })).toBeUndefined();
		const rewritten = String(record.input?.command);
		expect(rewritten.startsWith("export pnpm_config_verify_deps_before_run=false\n")).toBe(true);
		expect(rewritten).toContain("--ro-bind");
		expect(rewritten).toContain("python3 -c");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
