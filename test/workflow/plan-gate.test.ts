import { afterEach, expect, it } from "vitest";
import * as __load1 from "../../src/extension/steward.js";
import { stewardPaths } from "../../src/project/paths.js";
import * as __load2 from "../../src/rack/rack-protocol.js";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.js";
import type { Member } from "../../src/team/types.js";
import type { StewardCommandDeps } from "../../src/extension/steward.js";
import * as __load3 from "../../src/tools/boss/create-task.js";
import { setCardLang } from "../../src/tools/card-lang.js";
import * as __load0 from "../../src/workflow/readonly.js";
import * as runtimeModule from "../../src/workflow/runtime.js";
import { StewardRuntime } from "../../src/workflow/runtime.js";
import { freshProject } from "../helpers/fixture.js";

import {
	execFileSync,
} from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import {
	tmpdir,
} from "node:os";
import {
	join,
} from "node:path";

/** A temp directory created by the case itself: even when an assertion throws midway, afterEach cleans it up instead of leaving /tmp to the next person. */
const leftoverDirs: string[] = [];
const trackTemp = (dir: string): string => {
	leftoverDirs.push(dir);
	return dir;
};
afterEach(() => {
	for (const dir of leftoverDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** The legacy `.mjs` domain drove the extension and tools with hand-written fake objects; the migration only widens structural types, never assertions or case titles. */
type Handler = (...args: unknown[]) => unknown;
type ToolResult = {
	isError?: boolean;
	terminate?: boolean;
	content?: Array<{ text?: string }>;
	details?: Record<string, unknown>;
};
type ToolLike = {
	name: string;
	parameters: { properties: Record<string, unknown> };
	execute: (...args: unknown[]) => Promise<ToolResult>;
	renderResult: (...args: unknown[]) => { render(width: number): string[] };
};
/** The hand-built Pi API / ctx / runtime only widen structural types, changing no assertion and no case title. */
type ExtensionApiStub = Record<string, unknown>;
type HookCtx = { cwd: string; hasUI: boolean; ui: Record<string, unknown>; sessionManager: Record<string, unknown> };
type Renderable = { renderResult: (...args: unknown[]) => { render(width: number): string[] } };
const renderer = (tool: unknown): Renderable => tool as unknown as Renderable;
const asExtension = (api: ExtensionApiStub): Parameters<typeof __load1.default>[0] =>
	api as unknown as Parameters<typeof __load1.default>[0];
const must = <T>(value: T | undefined, message: string): T => {
	if (value === undefined) throw new Error(message);
	return value;
};
const runTool = (tool: unknown, callId: string, input: unknown, ctx: unknown): Promise<ToolResult> =>
	(tool as { execute: (...args: unknown[]) => Promise<ToolResult> }).execute(callId, input, undefined, undefined, ctx);
const hookOf = (handlers: Map<string, Handler>, name: string): Handler => handlers.get(name) ?? (() => undefined);
const toolOf = (handlers: Map<string, Handler>, name: string): ToolLike => handlers.get(name) as unknown as ToolLike;

// ---------------------------------------------------------------- empty-team read-only gate + self-start after approval
it("门禁：空团队首建期 write/edit 被拦，首批雇佣批准入册后放行，后续任务零门禁", async () => {
	const { dir } = freshProject("gate-edit");
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	// After entering the mode with an empty team and no root task yet, file writes must still be blocked (so `/steward start` without arguments cannot enter the mode without create_task and bypass the gate);
	// scattered Q&A / read-only research via read/grep/read-only bash is still unaffected.
	const emptyBlocked = runtime.blockedFromEditing() ?? "";
	expect(/still empty|first batch/.test(emptyBlocked), `空团队无根任务时也应拦改文件：${emptyBlocked}`).toBeTruthy();
	expect(!runtime.canEditFiles(), "空团队未组队时 canEditFiles 必须是 false").toBeTruthy();
	runtime.setTask("修 README 的错字");
	const blocked = runtime.blockedFromEditing() ?? "";
	expect(/still empty|first batch/.test(blocked), `空团队接活后应拦改文件并引导组队：${blocked}`).toBeTruthy();
	expect(/write \/ edit/.test(blocked) || /read-only commands/.test(blocked), "拦截文案要点名怎么调研（否则 boss 只会重试 bash）").toBeTruthy();
	expect(!runtime.canEditFiles(), "空团队未组队时 canEditFiles 必须是 false").toBeTruthy();

	// Boss creates its own root task and calls plan: self-driven task creation is allowed, but file writes are still blocked until the first members are hired.
	const rootTask = await runtime.createTask("boss", "修 README 的错字");
	runtime.updatePlan("boss", {
		steps: [
			{ title: "只读核对 README", status: "in_progress" },
			{ title: "组队修复并验收", status: "pending" },
		],
	});
	expect(rootTask.taskId && !runtime.canEditFiles(), "首批未入册时自建根任务仍保持写文件拦截").toBeTruthy();

	await runtime.hire([{ name: "w1", codename: "阿岩", role: "worker", department: "docs" }]);
	expect(runtime.blockedFromEditing(), "等审批期间仍然不许改文件").not.toBe(undefined);
	expect((await runtime.approveHire()).ok, "批准后应当入册").toBeTruthy();
	expect(runtime.blockedFromEditing(), "首批入册后应放行改文件").toBe(undefined);
	expect(runtime.canEditFiles(), "首批入册后 canEditFiles 必须是 true").toBeTruthy();

	// Starting the next new task after the team is built: zero dialogs, no draft lock interception along the way.
	runtime.setTask("再来一次");
	expect(runtime.blockedFromEditing() === undefined && runtime.canEditFiles(), "已有团队的新任务不应再锁写权限").toBeTruthy();
	runtime.stop();
});

it("门禁：草案期只读命令放行、写命令照拦", async () => {
	const { isReadOnlyCommand } = __load0;
	const allowed = [
		"git log --oneline -10",
		"git status --short",
		"git diff HEAD~1",
		"git worktree list",
		"git branch",
		"git branch -a",
		"git branch --show-current",
		"git tag -l",
		"git remote -v",
		"git config --get user.name",
		"rg -n 'create_task' src",
		"ls -la",
		"cat README.md",
		"pnpm typecheck",
		"tsc --noEmit",
		"fd -e ts src",
		"tree -L 2",
		"file README.md",
		"sort README.md",
		"pnpm run check:docs",
		"npm test",
		"git log --oneline | head -5",
		"git status --short && git log -1",
		// A connector/redirect inside quotes is a pattern or format string, not shell syntax: splitting and redirect detection must look outside the quotes.
		"git grep -e 'a|b'",
		"git log --format='%s > %h'",
		"git log --format=\"%s; %&&%h\"",
		"git grep -e 'a;b' src",
		"git grep -e 'a> b' src",
		"rg -n 'a|b' src",
		// Inside POSIX single quotes a backslash is literal: `'C:\'` closes at the quote after the backslash, and the following `;` splits normally.
		"ls 'C:\\' ; git status --short",
		"rg -n 'C:\\Users\\' a.txt ; rg -n 'D:\\Data\\' b.txt",
	];
	for (const command of allowed) expect(isReadOnlyCommand(command), `该放行：${command}`).toBeTruthy();
	const blocked = [
		"rm -rf src",
		"git commit -am wip",
		"git checkout -b x",
		"git worktree add /tmp/x main",
		"pnpm install",
		"npm i left-pad",
		"echo hi > src/a.ts",
		"cat README.md >> notes.md",
		"git log && rm -rf src",
		"git status & true",
		"sed -i 's/a/b/' README.md",
		"find . -name '*.ts' -delete",
		"node -e \"require('fs').writeFileSync('a','b')\"",
		// The audit broke through the whitelist with these: sed/awk can write files and run commands, and git's config/remote/branch/tag can change the repo.
		"awk 'BEGIN{system(\"touch /tmp/pwned\")}'",
		"sed -n 'w /tmp/out.txt' README.md",
		"sed '1e touch /tmp/pwned2' README.md",
		"git config user.name hacked",
		"git remote add evil /tmp/x",
		"git branch newbranch",
		"git tag v9",
		"env rm -rf src",
		"find . -exec rm {} ;",
		"find . -fprint /tmp/out",
		"sort -o README.md README.md",
		"yq -i '.a=1' config.yaml",
		"git log --output=/tmp/x",
		"git diff --ext-diff HEAD",
		"git log --ext-diff -1",
		"git show --textconv HEAD:README.md",
		"tsc",
		"npx tsc --noEmit",
		"sort --output=README.md README.md",
		// Round 3 audit break: the query tools' "execute / write out" switches (glued spellings must be blocked too).
		"fd . -x rm -rf",
		"fd --exec rm",
		"fd . -X rm",
		"rg --pre 'cat /etc/passwd' foo",
		"rg --pre-glob '*.md' foo",
		"find . -fls out",
		"find . -fprintf out '%p'",
		"sort -oREADME.md f",
		"uniq input.txt output.txt",
		// man hands its content to an external command given via -P/--pager, or to the browser given via -H (R-08).
		"man ls",
		"man -P 'sh -c \"touch /tmp/pwned\"' ls",
		"man --pager=/tmp/pwned ls",
		"man -Hsh ls",
		"sort -o/tmp/x f",
		"tree -o out .",
		"file -C -m magic",
		// Module D hardening: quote/escape bypasses, glued short flags, git config disguise options and package-manager write flags.
		"find . '-delete'",
		"find . \\-delete",
		"find . \"-exec\" rm {} \\;",
		"sort -uo out.txt README.md",
		"sort -ruoout.txt README.md",
		"fd -Hx rm",
		"tree -ao out.txt .",
		"git grep -nO'touch pwned' hi",
		"git config core.pager 'x # -l'",
		"git config -l core.pager evil",
		"git config --get --unset user.name",
		"git config --edit",
		"pnpm lint --fix",
		"pnpm check --write",
		"pnpm lint -w",
		"npm test -- -u",
		"pnpm run lint --fix",
		"pnpm run run",
	];
	for (const command of blocked) expect(!isReadOnlyCommand(command), `该拦：${command}`).toBeTruthy();
	// Confirm that legitimate read-only git config and package-manager commands are still allowed.
	for (const okCmd of ["git config -l", "git config --list --show-origin", "git config --get-all user.name", "pnpm lint", "pnpm test"]) {
		expect(isReadOnlyCommand(okCmd), `合法只读命令应放行：${okCmd}`).toBeTruthy();
	}
	// Module D hardening: tokenizeReadOnlySegment lexing plus isCoveredByTmpfs symlink normalization and bwrap preferring bash.
	const { tokenizeReadOnlySegment, isCoveredByTmpfs, sandboxCommand } = __load0;
	expect(JSON.stringify(tokenizeReadOnlySegment("git config core.pager 'x # -l'")), "引号内含 # -l 的参数应保持为单个字面量 token").toBe(JSON.stringify(["git", "config", "core.pager", "x # -l"]));
	expect(JSON.stringify(tokenizeReadOnlySegment("find . '-delete'")), "单引号包裹的开关应还原真实参数").toBe(JSON.stringify(["find", ".", "-delete"]));
	expect(tokenizeReadOnlySegment("echo 'unclosed"), "未闭合引号应返回 undefined 保守拒绝").toBe(undefined);
	expect(isCoveredByTmpfs("/tmp") && isCoveredByTmpfs("/tmp/sub/dir"), "/tmp 及子目录应判定会被 tmpfs 遮住").toBeTruthy();
	expect(!isCoveredByTmpfs("/srv/example-project"), "非 /tmp 目录不应误判被遮住").toBeTruthy();
	// A symlinked cwd pointing at /tmp must be recognized as covered by tmpfs through realpathSync, so bwrap --tmpfs /tmp does not shadow the cwd itself.
	const tmpTarget = trackTemp(mkdtempSync(join(tmpdir(), "steward-sym-target-")));
	let linkRoot;
	try {
		try {
			linkRoot = trackTemp(mkdtempSync(join("/var/tmp", "steward-sym-host-")));
		} catch {
			linkRoot = undefined;
		}
		if (linkRoot) {
			const symDir = join(linkRoot, "to-tmp");
			symlinkSync(tmpTarget, symDir);
			expect(isCoveredByTmpfs(symDir), `指向 /tmp 的软链目录必须被识别为 covered：${symDir} -> ${tmpTarget}`).toBeTruthy();
			const argv = sandboxCommand("true", symDir);
			if (argv) {
				expect(!argv.includes("--tmpfs"), `软链指向 /tmp 时 bwrap 不得挂 --tmpfs /tmp：${argv.join(" ")}`).toBeTruthy();
			}
		}
		const outsideArgv = sandboxCommand("set -o pipefail && [[ 1 -eq 1 ]]", "/srv/example-project");
		if (outsideArgv) {
			const dashIdx = outsideArgv.indexOf("--");
			const shellBin = (dashIdx >= 0 ? outsideArgv[dashIdx + 1] : "") ?? "";
			expect(shellBin.endsWith("/bash") || shellBin === "bash", `Linux bwrap 应优先使用 bash 而非 dash/sh：${outsideArgv.join(" ")}`).toBeTruthy();
		}
	} finally {
		rmSync(tmpTarget, { recursive: true, force: true });
		if (linkRoot) rmSync(linkRoot, { recursive: true, force: true });
	}
	// The gate on runtime (used by the tool_call hook): read-only passes during the draft phase, write commands are still blocked.
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-ro-")));
	const runtime = new runtimeModule.StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	runtime.setTask("看看仓库");
	expect(runtime.blockedFromEditing(), "空团队接活期应拦改文件").not.toBe(undefined);
	expect(runtime.allowsReadOnlyCommand("git log --oneline"), "空团队接活期 git log 应放行").toBeTruthy();
	expect(!runtime.allowsReadOnlyCommand("rm -rf src"), "空团队接活期 rm 不该放行").toBeTruthy();
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

/** Create a one-off git repository (sandbox cases need a real repo and cannot depend on freshRepo, which is defined later). */
function makeRepo(tag: string): string {
	const dir = trackTemp(mkdtempSync(join(tmpdir(), `steward-${tag}-`)));
	writeFileSync(join(dir, "README.md"), "hello\n");
	const run = (args: string[]): void => {
		execFileSync("git", args, { cwd: dir, stdio: "ignore" });
	};
	run(["init", "-q", "-b", "main"]);
	run(["config", "user.email", "t@example.com"]);
	run(["config", "user.name", "t"]);
	run(["add", "-A"]);
	run(["commit", "-q", "-m", "init"]);
	return dir;
}

it("门禁：草案期 shell 全进只读沙箱 —— 内核挡写入，调研照常能跑", async (ctx) => {
	const { sandboxAvailable, sandboxCommand, isReadOnlyCommand } = __load0;
	const probe = trackTemp(mkdtempSync(join(tmpdir(), "steward-sandbox-probe-")));
	if (!sandboxAvailable(probe)) {
		// Without a sandbox (non-Linux / no bwrap / container without userns) it should fall back to the strict whitelist; this case cannot run on this machine.
		// R-17: it must be skipped explicitly and counted as skipped — an early return used to let the runner print PASS anyway.
		rmSync(probe, { recursive: true, force: true });
		ctx.skip("本机没有可用的只读沙箱（bwrap），只读门禁无法验证");
	}
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-sandbox-")));
	writeFileSync(join(dir, "a.txt"), "hi\n");
	const run = (command: string): { ok: boolean; out: string } => {
		const argv = must(sandboxCommand(command, dir), `沙箱命令应当能拼出来：${command}`);
		try {
			const stdout = execFileSync(must(argv[0], "沙箱 argv 为空"), argv.slice(1), { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
			return { ok: true, out: stdout };
		} catch (error) {
			const failure = error as { stdout?: string; stderr?: string };
			return { ok: false, out: `${failure.stdout ?? ""}${failure.stderr ?? ""}` };
		}
	};
	// 1. Write commands missing from the whitelist: the sandbox makes them unwritable (exactly the batch the audit kept breaking through).
	// Use only commands that really exist here: fd/tree may be missing, and then the sandbox cannot be tested (it reports not found instead of read-only).
	for (const command of ["sort -oout.txt a.txt", "find . -fls found.txt", "echo hi > a.txt", "printf x > b.txt"]) {
		const result = run(command);
		expect(!result.ok, `沙箱里应当写不动：${command}`).toBeTruthy();
		expect(/Read-only file system|read-only/i.test(result.out), `应当是只读文件系统的错：${command} → ${result.out}`).toBeTruthy();
	}
	// When the cwd is /tmp or TMPDIR itself, --tmpfs /tmp must not be mounted (it would shadow itself).
	const atRoot = sandboxCommand("ls", "/tmp");
	expect(atRoot && !atRoot.includes("--tmpfs"), `/tmp 本身不该被 tmpfs 盖住：${atRoot?.join(" ")}`).toBeTruthy();
	const nested = sandboxCommand("ls", join(tmpdir(), "steward-nested"));
	expect(nested && !nested.includes("--tmpfs"), "/tmp 下面的 cwd 也不能被盖住").toBeTruthy();
	// Assemble the arguments only, without executing: confirm a cwd outside the temp directory still mounts tmpfs.
	const outside = sandboxCommand("ls", "/srv/example-project");
	expect(outside && outside.slice(0, -4).includes("--tmpfs"), `临时目录以外的 cwd 仍要挂 tmpfs：${outside?.join(" ")}`).toBeTruthy();
	expect(!existsSync(join(dir, "pwned.txt")), "沙箱里的写入不能落到真实目录").toBeTruthy();
	expect(!existsSync(join(dir, "out.txt")), "sort -o 不能真的写出文件").toBeTruthy();
	expect(!existsSync(join(dir, "found.txt")), "find -fls 不能真的写出文件").toBeTruthy();
	expect(readFileSync(join(dir, "a.txt"), "utf8"), "沙箱里不能改到已有文件").toBe("hi\n");
	// 2. The commands research needs keep working inside the sandbox (otherwise "research first" is an empty promise).
	const readCommands = ["cat a.txt", "ls", "grep -R hi .", "find . -name a.txt"];
	if (run("command -v rg").ok) {
		readCommands.push("rg --files .");
	}
	for (const command of readCommands) {
		const result = run(command);
		expect(result.ok, `沙箱里应当能跑：${command} → ${result.out}`).toBeTruthy();
	}
	expect(run("cat a.txt").out.trim(), "沙箱里读文件应当拿到真实内容").toBe("hi");
	// Read-only git in a real repo must also run inside the sandbox (the first thing research does is git log).
	const repo = makeRepo("sandbox-git");
	const gitProbe = must(sandboxCommand("git log --oneline -1", repo), "沙箱命令应当能拼出来");
	expect(gitProbe.length, "沙箱命令应当能拼出来").toBeGreaterThan(0);
	expect(execFileSync(must(gitProbe[0], "沙箱 argv 为空"), gitProbe.slice(1), { cwd: repo, encoding: "utf8" }).length, "沙箱里应当能读到 git log").toBeGreaterThan(0);
	expect((() => {
		try {
			execFileSync("git", ["commit", "--allow-empty", "-m", "nope"], { cwd: repo, stdio: "ignore" });
			return true;
		} catch {
			return false;
		}
	})(), "测试前提：仓库本身可写（沙箱外）").toBeTruthy();
	const blockedCommit = must(sandboxCommand("git commit --allow-empty -m nope", repo), "沙箱命令应当能拼出来");
	try {
		execFileSync(must(blockedCommit[0], "沙箱 argv 为空"), blockedCommit.slice(1), { cwd: repo, stdio: ["ignore", "pipe", "pipe"] });
		expect(false, "沙箱里不该能提交").toBeTruthy();
	} catch (error) {
		const failure = error as { stderr?: string };
		expect(/Read-only|read-only/i.test(`${failure.stderr ?? ""}`), "沙箱里 git commit 应当因只读失败").toBeTruthy();
	}
	// 3. Gate semantics: when the sandbox is available, **every** shell command is wrapped in argv (no fast path in the whitelist).
	const { dir: projectDir } = freshProject("gate-sandbox");
	const runtime = new StewardRuntime({ cwd: projectDir, deliverToBoss: () => {} });
	const plain = runtime.shellGate("git status");
	expect(plain?.allow && plain.argv, "`git status` 也要进沙箱（白名单不是旁路）").toBeTruthy();
	// Round 5 audit break: `git grep -O'cmd'` hides in an argument and the whitelist cannot judge it → it must go into the sandbox.
	const grepO = runtime.shellGate("git grep -O'touch PWNED_draft' hi");
	expect(grepO.allow && grepO.argv, "`git grep -O` 必须被沙箱化").toBeTruthy();
	const gated = runtime.shellGate("find . -fls out.txt");
	expect(gated.allow && gated.argv, "判不准的命令应当改走沙箱").toBeTruthy();
	const noSandbox = runtime.shellGate("find . -fls out.txt", false);
	expect(!noSandbox.allow, "没有沙箱时必须退回严格白名单（判不准就拦）").toBeTruthy();
	expect(runtime.shellGate("git status", false)?.allow, "没有沙箱时白名单命令仍可原样跑").toBeTruthy();
	expect(isReadOnlyCommand("git status"), "白名单判定本身不该被沙箱改动").toBeTruthy();
	// The whitelist tier must also block `git grep -O` / `less -o` (no hole left when downgraded).
	expect(!isReadOnlyCommand("git grep -O'touch x' hi"), "`git grep -O` 是执行命令，白名单也不该放行").toBeTruthy();
	expect(!isReadOnlyCommand("less -o out.txt README.md"), "`less -o` 会写文件，白名单不该放行").toBeTruthy();
	expect(!isReadOnlyCommand("rg --log-file=out.txt foo"), "`--log-file` 会写文件，白名单不该放行").toBeTruthy();
	rmSync(dir, { recursive: true, force: true });
});

it("门禁：tool_call 钩子的判定（draftToolGate）—— 写拦、shell 走沙箱、确认后放行", async () => {
	const mod = __load1;
	const { draftToolGate } = mod;
	expect(typeof draftToolGate, "draftToolGate 应当导出给单测").toBe("function");
	const blocked = "草案还没确认：先调研、先交计划。";
	// 1. write / edit: always blocked during the draft phase, with the reason passed back to the model unchanged.
	for (const name of ["write", "edit"]) {
		const gate = must(draftToolGate({ toolName: name, input: { path: "a.ts", content: "x" } }, { blocked }), `${name} 应当给出判定`);
		expect(gate.block, `${name} 应当被拦`).toBe(true);
		expect(gate.reason, "拦的原因要原样告诉模型").toBe(blocked);
	}
	// 2. bash: sandbox available → rewrite args.command into the sandbox command and allow it (the command the model wrote is not lost).
	const record = { toolName: "bash", input: { command: "git grep -O'touch PWNED' hi" } };
	const gate = draftToolGate(record, {
		blocked,
		shellGate: () => ({ allow: true, argv: ["bwrap", "--ro-bind", "/", "/", "--", "sh", "-c", "git grep -O'touch PWNED' hi"] }),
	});
	expect(!gate, "沙箱放行时不该拦").toBeTruthy();
	expect(typeof record.input.command === "string" && record.input.command.startsWith("bwrap "), `命令应被改写成沙箱版本：${record.input.command}`).toBeTruthy();
	expect(record.input.command.includes("git grep -O"), "原始命令要留在沙箱参数里").toBeTruthy();
	// 3. Sandbox unavailable → shell commands are blocked (downgrading must not open the door).
	const denied = draftToolGate({ toolName: "bash", input: { command: "rm -rf src" } }, { blocked, shellGate: () => ({ allow: false }) });
	expect(denied?.block, "沙箱不可用时写命令应当被拦").toBe(true);
	// 4. After the plan is confirmed (blocked is empty) nothing is blocked or rewritten.
	const free = { toolName: "write", input: { path: "a.ts", content: "x" } };
	expect(!draftToolGate(free, { blocked: undefined }), "计划确认后不该拦写文件").toBeTruthy();
	// 5. Tools unrelated to file writes are not blocked during the draft phase either (read / grep / ls are the research itself).
	expect(!draftToolGate({ toolName: "read", input: { path: "a.ts" } }, { blocked }), "读文件不该被拦").toBeTruthy();
	// 6. External MCP tools are likewise blocked during the empty-team first build (including deferred calls via codemode) and allowed after members are hired.
	const mcpBlocked = draftToolGate({ toolName: "mcp__github__create_issue", input: {} }, { blocked });
	expect(mcpBlocked?.block === true && mcpBlocked.reason.includes("mcp__github__create_issue"), `首建期应拦 MCP 工具：${JSON.stringify(mcpBlocked)}`).toBeTruthy();
	expect(!draftToolGate({ toolName: "mcp__github__create_issue", input: {} }, { blocked: undefined }), "入册后应放行 Boss 调用 MCP 工具").toBeTruthy();
	// 7. Member-side role gate: read-only roles (reviewer/planner) may not use MCP or write tools beyond their rights; manager and worker follow Pi's trust style (the manager's root-directory stomp protection is guarded per directory by worktree-guard).
	const { checkReadOnlyRoleToolCall } = __load2;
	for (const role of ["reviewer", "planner"]) {
		const res = checkReadOnlyRoleToolCall(role, { toolName: "mcp__github__push_files" });
		expect(res?.block === true && res.reason.includes(role), `${role} 应拦 MCP 工具：${JSON.stringify(res)}`).toBeTruthy();
		const writeRes = checkReadOnlyRoleToolCall(role, { toolName: "write" });
		expect(writeRes?.block, `${role} 应拦 write`).toBe(true);
		expect(!checkReadOnlyRoleToolCall(role, { toolName: "read" }), `${role} 应放行 read`).toBeTruthy();
	}
	expect(checkReadOnlyRoleToolCall("planner", { toolName: "bash" })?.block, "planner 应拦 bash").toBe(true);
	expect(!checkReadOnlyRoleToolCall("reviewer", { toolName: "bash" }), "reviewer 的 bash 交由只读沙箱处理，不在此处硬拦").toBeTruthy();
	for (const role of ["worker", "manager"]) {
		expect(!checkReadOnlyRoleToolCall(role, { toolName: "mcp__github__push_files" }), `${role} 遵循 Pi 信任风格应放行 MCP 工具`).toBeTruthy();
		expect(!checkReadOnlyRoleToolCall(role, { toolName: "write" }), `${role} 应放行 write`).toBeTruthy();
		expect(!checkReadOnlyRoleToolCall(role, { toolName: "edit" }), `${role} 应放行 edit`).toBeTruthy();
	}
	// The legacy shape `args` is only a fallback (do not mistake the test stub's taste for the protocol).
	const legacy = { toolName: "bash", args: { command: "git log" } };
	expect(!draftToolGate(legacy, { blocked, shellGate: () => ({ allow: true, argv: ["bwrap", "--", "sh", "-c", "git log"] }) }), "args 兜底也要能放行").toBeTruthy();
	expect(String(legacy.args.command).startsWith("bwrap "), "args 兜底时也要改写").toBeTruthy();
});

it("wait：boss 结束当前轮，真实输入和退出取消定时唤醒", async () => {
	const { dir } = freshProject("boss-wait");
	const { default: install } = __load1;
	const handlers = new Map<string, Handler>();
	const messages: Array<{ message: { customType?: string }; options: { triggerTurn?: boolean } }> = [];
	const ctx: HookCtx & { isIdle: () => boolean; hasPendingMessages: () => boolean } = {
		cwd: dir,
		hasUI: false,
		ui: {},
		isIdle: () => true,
		hasPendingMessages: () => false,
		sessionManager: { getSessionId: () => "wait-boss", getBranch: () => [] },
	};
	const stubApi: ExtensionApiStub = {
		on: (name: string, handler: Handler) => {
			handlers.set(name, handler);
		},
		registerCommand: () => {},
		registerTool: (tool: { name: string }) => {
			handlers.set(`tool:${tool.name}`, tool as unknown as Handler);
		},
		sendMessage: (message: { customType?: string }, options: { triggerTurn?: boolean }) => {
			messages.push({ message, options });
		},
	};
	install(asExtension(stubApi));
	const wait = toolOf(handlers, "tool:wait");
	expect(wait, "boss 应能调用 wait").toBeTruthy();
	expect(!("seconds" in (wait.parameters?.properties ?? {})), "wait 工具参数不应再暴露 seconds").toBeTruthy();
	const savedWaitSec = process.env.PI_STEWARD_WAIT_SECONDS;
	process.env.PI_STEWARD_WAIT_SECONDS = "0.02";
	const start = async () => {
		// Simulate a talk just sent this turn (a pending item exists), then call wait to arm the suspend timer.
		hookOf(handlers, "tool_execution_end")({ type: "tool_execution_end", toolName: "talk", isError: false }, ctx);
		const result = await wait.execute("test", {}, undefined, undefined, ctx);
		expect(result.terminate, "wait 必须立即结束当前模型运行").toBe(true);
		expect(messages.length, "工具调用时不应立即唤醒").toBe(0);
		await hookOf(handlers, "agent_settled")({ type: "agent_settled", aborted: false }, ctx);
	};
	try {
		// wait is forbidden with no in-flight task, no running member and no collaboration message sent (it does not end the turn nor arm a wake timer).
		const emptyWait = await wait.execute("empty", {}, undefined, undefined, ctx);
		expect(!emptyWait.terminate && emptyWait.details?.skipped === true, `无待等事项时应拒绝 wait：${JSON.stringify(emptyWait)}`).toBeTruthy();
		await hookOf(handlers, "agent_settled")({ type: "agent_settled", aborted: false }, ctx);
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(messages.length, "被拒绝的空 wait 不应产生超时唤醒").toBe(0);

		await start();
		await hookOf(handlers, "turn_start")({ type: "turn_start" }, ctx);
		await new Promise((resolve) => setTimeout(resolve, 70));
		expect(messages.length, "新的一轮已开启，旧计时应取消").toBe(0);
		await start();
		await new Promise((resolve) => setTimeout(resolve, 70));
		expect(messages.length === 1 && messages[0]?.message.customType === "steward-wait" && messages[0]?.options.triggerTurn, "到点只启动一轮，且能辨认唤醒原因").toBeTruthy();
		messages.length = 0;
		await start();
		await hookOf(handlers, "session_shutdown")({ type: "session_shutdown" }, ctx);
		await new Promise((resolve) => setTimeout(resolve, 70));
		expect(messages.length, "退出后不能再唤醒 boss").toBe(0);
	} finally {
		if (savedWaitSec === undefined) delete process.env.PI_STEWARD_WAIT_SECONDS;
		else process.env.PI_STEWARD_WAIT_SECONDS = savedWaitSec;
		await hookOf(handlers, "session_shutdown")({ type: "session_shutdown" }, ctx);
	}
});

it("门禁：真钩子端到端 —— 草案期 bash 被改写成沙箱命令、write 被拦", async () => {
	// Caught by the audit: the unit test fed a hand-built `{ args }` while pi 1.6's event field is `input`,
	// so the hook never got the command (every bash was blocked during the draft phase). This case drives the real hook
	// inside the real extension with pi's real event shape (no hand-built object), so a wrong field name turns it red.
	const { default: install } = __load1;
	const handlers = new Map<string, Handler>();
	const messages: string[] = [];
	const branch: Array<{ type: string; customType?: string; data: { task?: string } }> = [];
	const fakePi: ExtensionApiStub = {
		on: (name: string, fn: Handler) => {
			handlers.set(name, fn);
		},
		registerCommand: (name: string, def: { handler: Handler }) => {
			handlers.set(`cmd:${name}`, def.handler);
		},
		registerTool: (def: { name: string }) => {
			handlers.set(`tool:${def.name}`, def as unknown as Handler);
		},
		sendMessage: () => {},
		sendUserMessage: (text: string) => messages.push(text),
	};
	fakePi.appendEntry = (customType: string, data: { task?: string }) => branch.push({ type: "custom", customType, data });
	install(asExtension(fakePi));
	const toolCall = hookOf(handlers, "tool_call") as (
		event: { type: string; toolName: string; toolCallId: string; input: Record<string, string> },
	) => Promise<{ block?: boolean; reason?: string } | undefined>;
	expect(typeof toolCall, "扩展应当注册 tool_call 钩子").toBe("function");
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-hook-e2e-")));
	writeFileSync(join(dir, "hi.txt"), "x\n");
	execFileSync("git", ["init", "-q", "-b", "main", dir]);
	execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "add", "-A"]);
	execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"]);
	const ctx: HookCtx = {
		cwd: dir,
		hasUI: false,
		ui: {
			confirm: async () => true,
			notify: () => {},
			setStatus: () => {},
			setWidget: () => {},
			setFooter: () => {},
			setEditorComponent: () => {},
			theme: { fg: (_c: string, t: string) => t, bold: (t: string) => t },
			input: async () => undefined,
		},
		sessionManager: { getBranch: () => branch },
	};
	await hookOf(handlers, "session_start")({ type: "session_start", reason: "startup" }, ctx);
	await hookOf(handlers, "cmd:steward")("start 看看仓库", ctx);
	expect(messages.at(-1), "首条任务需要标注来自用户").toBe("[from user]\n看看仓库");
	const input = { source: "interactive", text: "补充一个约束" };
	const transformed = (await hookOf(handlers, "input")(input, ctx)) as { action?: string; text?: string } | undefined;
	expect(transformed?.action === "transform" && transformed.text === "[from user]\n补充一个约束", "给 boss 的交互输入需要标注用户身份").toBeTruthy();
	expect(await hookOf(handlers, "input")({ ...input, source: "extension" }, ctx), "内部回执应保留原有发送者").toBe(undefined);
	expect(await hookOf(handlers, "input")({ ...input, text: "/skill:pony" }, ctx), "Pi 仍应展开原生技能命令").toBe(undefined);
	expect(branch.at(-1)?.data.task, "接到新任务后应保存任务标题").toBe("看看仓库");
	const beforePlanBranch = [...branch];
	// 1. bash: pi's real shape is `input` → rewritten into the sandbox command when a sandbox is available; without one it falls back to the strict whitelist (read-only allowed, write commands blocked).
	const { sandboxAvailable } = __load0;
	const hasSandbox = sandboxAvailable(dir);
	const bash = { type: "tool_call", toolName: "bash", toolCallId: "c1", input: { command: "git log --oneline -1" } };
	const bashResult = await toolCall(bash);
	expect(!bashResult?.block, `草案期只读 git log 不该被拦：${JSON.stringify(bashResult)}`).toBeTruthy();
	if (hasSandbox) {
		expect(typeof bash.input.command === "string" && /bwrap .*-- (?:[^\s]*\/)?(?:bash|sh) -c/.test(bash.input.command), `命令应被改写成沙箱版本：${bash.input.command}`).toBeTruthy();
		expect(bash.input.command.includes("git log --oneline -1"), "原命令必须完整留在沙箱参数里").toBeTruthy();
	} else {
		expect(bash.input.command, `无沙箱降级白名单时只读命令应原样放行：${bash.input.command}`).toBe("git log --oneline -1");
		const writeBash = { type: "tool_call", toolName: "bash", toolCallId: "c1-write", input: { command: "touch PWNED_draft" } };
		expect((await toolCall(writeBash))?.block, "无沙箱降级白名单时写命令必须被真钩子拦下").toBe(true);
	}
	// 2. Write commands are allowed too (they cannot write inside the sandbox), but the `write` tool itself is blocked.
	const write = { type: "tool_call", toolName: "write", toolCallId: "c2", input: { path: "a.ts", content: "x" } };
	expect((await toolCall(write))?.block, "草案期 write 应当被拦").toBe(true);
	const edit = { type: "tool_call", toolName: "edit", toolCallId: "c3", input: { file_path: "a.ts", oldText: "x", newText: "y" } };
	expect((await toolCall(edit))?.block, "草案期 edit 应当被拦（file_path 也要认得）").toBe(true);
	// 3. With an empty team, Boss creating a task via create_task(target="boss") and plan is zero-dialog self-driven, but write stays blocked until the first hires complete.
	ctx.hasUI = true;
	const paths = stewardPaths(dir);
	const createTaskHook = toolOf(handlers, "tool:create_task");
	const planHook = toolOf(handlers, "tool:plan");
	expect(createTaskHook && planHook && !handlers.has("tool:propose_plan"), "扩展应注册 create_task 与 plan，不再注册 propose_plan").toBeTruthy();
	const rootCreated = await createTaskHook.execute("root-1", { target: "boss", goal: "看仓库并组队" }, undefined, undefined, ctx);
	expect(!rootCreated.isError && rootCreated.details?.target === "boss", `空团队应允许 Boss 自建根单：${JSON.stringify(rootCreated)}`).toBeTruthy();
	const planned = await planHook.execute(
		"p1",
		{ steps: [{ title: "调研仓库", status: "done" }, { title: "招募阿岩", status: "in_progress" }] },
		undefined,
		undefined,
		ctx,
	);
	expect(!planned.isError && planned.details?.status === "updated", `plan 应零弹窗直接成功：${JSON.stringify(planned)}`).toBeTruthy();
	const beforeHire = { type: "tool_call", toolName: "write", toolCallId: "c4", input: { path: "b.ts", content: "y" } };
	const gated = await toolCall(beforeHire);
	expect(gated?.block, "首批还没入册时 write 应当仍然被拦").toBe(true);
	expect(/组队|首批|hire/.test(gated?.reason ?? ""), `拦截要引导调 hire 组队：${gated?.reason}`).toBeTruthy();
	// 4. Once the first batch of applications is approved and hired → allowed, and later new tasks no longer trigger write interception.
	const hireTool = toolOf(handlers, "tool:hire");
	expect(hireTool, "扩展应当注册 hire 工具").toBeTruthy();
	let opened = 0;
	ctx.ui.select = async (title: string, choices: string[], options?: { timeout?: number }) => {
		opened++;
		// Default `en`: an online path without `config.language` should get English titles (the zh/en phrasing is covered by other cases).
		expect(title.includes("阿岩") && title.includes("Hire approval"), `弹窗应显示待批成员：${title}`).toBeTruthy();
		expect(options?.timeout, "雇佣审批不设超时").toBe(undefined);
		expect(JSON.parse(readFileSync(paths.approval, "utf8")).status, "先保存申请再弹窗").toBe("pending");
		expect(!loadTeam(paths).members.w1, "用户决定前不能入册").toBeTruthy();
		return choices[0];
	};
	const hired = await hireTool.execute(
		"h1",
		{ members: [{ name: "w1", codename: "阿岩", role: "worker", department: "docs" }] },
		undefined,
		undefined,
		ctx,
	);
	expect(opened === 1 && hired.details?.status === "admitted", "hire 应自动弹窗并返回用户通过后的结果").toBeTruthy();
	const theme = { fg: (_color: string, text: string) => text };
	const renderContext = { outputPad: 0 };
	setCardLang("zh");
	const summary = renderer(hireTool).renderResult(hired, { expanded: false }, theme, renderContext).render(80).join("\n");
	expect(summary.includes("已入册") && summary.includes("阿岩"), `雇佣摘要应显示结果和成员：${summary}`).toBeTruthy();
	const { createCreateTaskTool } = __load3;
	const fakeHost = {
		config: { language: "zh" },
		blockedByDraft: () => undefined,
		codenameOf: () => "阿岩",
		createTask: async () => ({ taskId: "task-preview", target: "w1", reportPath: "reports/task-preview.md", reply: "" }),
	} as unknown as StewardRuntime;
	const createTask = createCreateTaskTool(() => fakeHost);
	const dispatched = await runTool(createTask, "t1", { target: "w1", goal: "看仓库" }, ctx);
	const collapsed = renderer(createTask).renderResult(dispatched, { expanded: false }, theme, renderContext).render(80).join("\n");
	const expanded = renderer(createTask).renderResult(dispatched, { expanded: true }, theme, renderContext).render(80).join("\n");
	expect(collapsed.includes("阿岩 · task-preview") && !collapsed.includes("reports/"), "派活摘要应保留员工和任务编号").toBeTruthy();
	expect(expanded.includes("reports/task-preview.md"), "展开派活结果后应显示报告路径").toBeTruthy();
	expect(JSON.parse(readFileSync(paths.approval, "utf8")).status, "批准与入册一起对外可见").toBe("approved");
	const after = { type: "tool_call", toolName: "write", toolCallId: "c5", input: { path: "b.ts", content: "y" } };
	expect(!(await toolCall(after))?.block, "首批入册之后不该再拦 write").toBeTruthy();
	void beforePlanBranch;
	await hookOf(handlers, "cmd:steward")("start 下一项任务", ctx);
	expect(branch.at(-1)?.data.task, "新任务应记录自己的标题").toBe("下一项任务");
	await hookOf(handlers, "session_shutdown")({ type: "session_shutdown" }, ctx);
	await hookOf(handlers, "session_start")({ type: "session_start", reason: "startup" }, ctx);
	await hookOf(handlers, "cmd:steward")("attach", ctx);
	expect(!(await toolCall(after))?.block, "已有团队重启后继续复用，无需再走立项计划弹窗或拦截").toBeTruthy();
	ctx.ui.select = async (_title: string, choices: string[]) => {
		opened++;
		return choices[1];
	};
	await hookOf(handlers, "cmd:steward")("hire w2:小满 --部门 docs", ctx);
	expect(opened === 1 && loadTeam(paths).members.w2, "已有团队扩至 2 人应直接入册，不再弹窗").toBeTruthy();
	const largerBatch = Array.from({ length: 8 }, (_, i) => `w${i + 3}`).join(" ");
	await hookOf(handlers, "cmd:steward")(`hire ${largerBatch} --部门 docs`, ctx);
	expect(opened === 2 && !loadTeam(paths).members.w3, "扩至 10 人的手动申请应弹窗且允许拒绝").toBeTruthy();
	const rejected = JSON.parse(readFileSync(paths.approval, "utf8"));
	expect(rejected.status === "rejected" && rejected.decidedBy === "user", "明确拒绝应保存用户决定").toBeTruthy();
	const finishTaskTool = toolOf(handlers, "tool:finish_task");
	expect(finishTaskTool && !handlers.has("tool:finish"), "扩展统一用 finish_task 收口，不再注册 finish 工具").toBeTruthy();
	hookOf(handlers, "session_shutdown")?.({ type: "session_shutdown" }, ctx);
	rmSync(dir, { recursive: true, force: true });
});

/**
 * Start a fake pi carrying the real extension, purely to drive the hire subcommand via `cmd:steward` (following plan-gate's existing driving style).
 */
async function hireHarness(tag: string) {
	const { default: install } = __load1;
	const handlers = new Map<string, Handler>();
	const heard: string[] = [];
	const fakePi: ExtensionApiStub = {
		on: (name: string, fn: Handler) => {
			handlers.set(name, fn);
		},
		registerCommand: (name: string, def: { handler: Handler }) => {
			handlers.set(`cmd:${name}`, def.handler);
		},
		registerTool: (def: { name: string }) => {
			handlers.set(`tool:${def.name}`, def as unknown as Handler);
		},
		sendMessage: () => {},
		sendUserMessage: () => {},
	};
	install(asExtension(fakePi));
	const { dir, paths } = freshProject(tag);
	// Preseed one direct manager: with a non-empty team, "fewer than 10 members after hiring" needs no approval (a first batch on an empty team always needs approval and would strand the case on the dialog).
	const baseTeam = loadTeam(paths);
	const w0 = { name: "w0", codename: "沈括", role: "manager", department: "", persona: "", createdAt: new Date().toISOString() } as unknown as Member;
	saveTeam(paths, { ...baseTeam, members: { ...baseTeam.members, w0 } });
	const ctx: HookCtx = {
		cwd: dir,
		hasUI: false,
		ui: {
			confirm: async () => true,
			notify: (text: string) => heard.push(text),
			setStatus: () => {},
			setWidget: () => {},
			setFooter: () => {},
			setEditorComponent: () => {},
			theme: { fg: (_c: string, t: string) => t, bold: (t: string) => t },
			input: async () => undefined,
			select: async (_title: string, choices: string[]) => choices[0],
		},
		sessionManager: { getBranch: () => [] },
	};
	await hookOf(handlers, "session_start")({ type: "session_start", reason: "startup" }, ctx);
	// The real runtime's hire call must be observable: the argument layer should stop it and runtime.hire must never land (it writes the roster and creates departments).
	// Patch the prototype directly: the runtime constructed inside install(fakePi) is the same class object as this file's.
	const hires: string[] = [];
	const originalHire = StewardRuntime.prototype.hire;
	// All arguments must be forwarded as-is: dropping the second argument of `hire(inputs, applicant)` bypasses the supervisor authorization check.
	StewardRuntime.prototype.hire = function (...args: Parameters<typeof originalHire>) {
		const inputs = args[0] ?? [];
		hires.push(inputs.map((i) => `${i.name}@${i.department ?? ""}`).join(","));
		return originalHire.apply(this, args);
	};
	const counts = () => {
		const team = loadTeam(paths);
		const members = Object.keys(team.members).sort();
		const departments = [...new Set(Object.values(team.members).map((m) => m.department))].sort();
		return { members, departments };
	};
	const baseline = counts();
		/** A rejected hire: zero calls to `runtime.hire` + zero change to roster members and the department set (not just whether parse threw). */
	const assertNoWrite = (where: string, before = baseline) => {
		expect(hires.length, `${where}：参数层被拒时不得调用 runtime.hire（实际 ${hires.length} 次：${hires.join(" | ")}）`).toBe(0);
		const now = counts();
		expect(now.members.join(","), `${where}：team.json 成员不得新增/改名（${before.members.join(",")} -> ${now.members.join(",")}）`).toBe(before.members.join(","));
		expect(now.departments.join(","), `${where}：team.json 部门不得新增（${before.departments.join(",")} -> ${now.departments.join(",")}）`).toBe(before.departments.join(","));
	};
	const hire = (args: string) => {
		hires.length = 0;
		return hookOf(handlers, "cmd:steward")(`hire ${args}`, ctx);
	};
	const members = () => Object.keys(loadTeam(paths).members);
	const cleanup = () => {
		StewardRuntime.prototype.hire = originalHire;
		rmSync(dir, { recursive: true, force: true });
	};
	return { hire, members, heard, paths, counts, baseline, hires, assertNoWrite, cleanup };
}

it("hire 参数：`--部门 AI Infra` 不得把 `Infra` 静默招成幽灵成员（宋禾 P1）", async () => {
	const h = await hireHarness("hire-dept-space");
	await h.hire("w1:阿岩 --部门 AI Infra");
	const last = h.heard.at(-1) ?? "";
	expect(last.includes("空格"), `多词部门名要给出可操作的提示：${last}`).toBeTruthy();
	expect(last.includes('--部门 "'), `提示要说明无歧义的写法（引号形式）：${last}`).toBeTruthy();
	const after = h.members();
	expect(!after.includes("Infra"), `花名册不得出现幽灵成员 Infra：${after.join(",") || "(空)"}`).toBeTruthy();
	expect(!readFileSync(h.paths.team, "utf8").includes("Infra"), "team.json 里也不许有 Infra").toBeTruthy();
	expect(after.length === 1 && after[0] === "w0", `被拒绝的参数不招任何人：${after.join(",") || "(空)"}`).toBeTruthy();
	expect(readFileSync(h.paths.team, "utf8").includes("沈括"), "预置部长必须还在").toBeTruthy();
	h.cleanup();
});

it("hire 参数：`--dept docs extra` 不得把 `extra` 静默招成幽灵成员", async () => {
	const h = await hireHarness("hire-dept-extra");
	await h.hire("w2:小满 --dept docs extra");
	const last = h.heard.at(-1) ?? "";
	expect(last.includes("空格") && last.includes('--dept "'), `--dept 多词同样要报错并给出写法：${last}`).toBeTruthy();
	const after = h.members();
	expect(!after.includes("extra"), `花名册不得出现幽灵成员 extra：${after.join(",") || "(空)"}`).toBeTruthy();
	expect(after.length === 1 && after[0] === "w0", `被拒绝的参数不招任何人：${after.join(",") || "(空)"}`).toBeTruthy();
	h.cleanup();
});

it("hire 参数：`--部门=docs` 与引号形式把整段名字解析成部门名", async () => {
	const h = await hireHarness("hire-dept-inline");
	await h.hire("w3:阿澈 --部门=docs");
	expect(h.members().includes("w3"), `等号形式应当招成功：${h.heard.at(-1)}`).toBeTruthy();
	const w3 = loadTeam(h.paths).members.w3;
	expect(w3?.department, `等号形式应解析成 docs：${w3?.department}`).toBe("docs");
	expect(!h.members().includes("--部门=docs"), `不得出现 --部门=docs 这类怪名：${h.members().join(",")}`).toBeTruthy();
	await h.hire('w4:阿黎 --部门 "AI Infra"');
	const w4 = loadTeam(h.paths).members.w4;
	expect(w4?.department, `引号形式应把空格保留在部门名里：${w4?.department}`).toBe("AI Infra");
	expect(!h.members().includes("Infra"), `引号形式同样不许拆出 Infra：${h.members().join(",")}`).toBeTruthy();
	h.cleanup();
});

it("hire 参数：`--部门 \"\"` 与 `--部门 \"   \"` 空引号必须报错且花名册零新增", async () => {
	const h = await hireHarness("hire-dept-empty-quote");
	await h.hire('w1:阿岩 --部门 ""');
	const empty = h.heard.at(-1) ?? "";
	expect(empty.includes("只有空白") && empty.includes("不能是空的"), `空引号要明确报「引号里只有空白」：${empty}`).toBeTruthy();
	expect(h.members().length === 1 && h.members()[0] === "w0", `空引号不得招人：${h.members().join(",")}`).toBeTruthy();
	await h.hire('w2:小满 --部门 "   "');
	const blank = h.heard.at(-1) ?? "";
	expect(blank.includes("只有空白"), `全空白引号同样要报空：${blank}`).toBeTruthy();
	expect(h.members().length, `全空白引号不得招人：${h.members().join(",")}`).toBe(1);
	await h.hire("w3:阿澈 --dept=");
	const eqEmpty = h.heard.at(-1) ?? "";
	expect(eqEmpty.includes("等号后面要写部门名"), `等号后空值要报缺值：${eqEmpty}`).toBeTruthy();
	expect(h.members().length, `等号空值不得招人：${h.members().join(",")}`).toBe(1);
	h.cleanup();
});

it("hire 参数：三种重复指定（裸写 / 跨别名 / 等号+裸写）报错且 runtime.hire 零调用、team.json 零新增", async () => {
	const h = await hireHarness("hire-dept-dup");
	await h.hire("w1:阿岩 --部门 docs --部门 AI");
	expect((h.heard.at(-1) ?? "").includes("只能指定一次"), `裸写重复要报错：${h.heard.at(-1)}`).toBeTruthy();
	h.assertNoWrite("裸写重复");
	await h.hire("w2:小满 --dept docs --部门 AI");
	expect((h.heard.at(-1) ?? "").includes("只能指定一次"), `跨别名重复要报错：${h.heard.at(-1)}`).toBeTruthy();
	h.assertNoWrite("跨别名重复");
	await h.hire("w3:阿澈 --部门=docs --部门 AI");
	expect((h.heard.at(-1) ?? "").includes("只能指定一次"), `等号+裸写重复要报错：${h.heard.at(-1)}`).toBeTruthy();
	h.assertNoWrite("等号+裸写重复");
	expect(h.members().length, `重复指定不得招人：${h.members().join(",")}`).toBe(1);
	// An empty department name must not be mistaken for "already set": first `--dept ""` reports empty, then specifying it once should hire normally.
	await h.hire('w4:阿黎 --部门 "AI Infra"');
	const w4 = loadTeam(h.paths).members.w4;
	expect(w4?.department, `只指定一次应招成功：${h.heard.at(-1)}`).toBe("AI Infra");
	h.cleanup();
});

it("hire 参数：七种非法写法（缺值/空引号/选项当值/重复）全部拒绝且 runtime.hire 零调用、team.json 零新增", async () => {
	const h = await hireHarness("hire-dept-zero-write");
	const cases: Array<[string, string, string]> = [
		["--部门 缺值", "w1:阿岩 --部门", "后面要写部门名"],
		["--部门= 空值", "w2:小满 --部门=", "等号后面要写部门名"],
		['--部门 "" 空引号', 'w3:阿澈 --部门 ""', "只有空白"],
		['--部门 "   " 全空白引号', 'w4:阿黎 --部门 "   "', "只有空白"],
		['--部门 "AI Infra 未闭合引号', 'w5:阿澜 --部门 "AI Infra', "引号没有闭合"],
		["--部门 --dept 选项当值", "w6:阿柏 --部门 --dept docs", "不是另一个选项"],
		["--部门=--dept 选项当值", "w7:阿湛 --部门=--dept", "不是另一个选项"],
	];
	for (const [label, args, expectText] of cases) {
		await h.hire(args);
		const last = h.heard.at(-1) ?? "";
		expect(last.includes(expectText), `${label} 的报错文案要含「${expectText}」：${last}`).toBeTruthy();
		h.assertNoWrite(label);
		expect(h.members().length, `${label} 不得招人：${h.members().join(",")}`).toBe(1);
	}
	h.cleanup();
});

it("hire 参数：等号形式（`--部门=docs w1:阿岩`）不得把后面的游离词当成员，裸写同样报歧义", async () => {
	const h = await hireHarness("hire-dept-bounded");
	// Valid: the member goes before --dept (the `=` form saves a token, but the semantics equal the bare form).
	await h.hire("w1:阿岩 --部门=docs");
	expect(h.members().includes("w1"), `等号形式应当招成功：${h.heard.at(-1)}`).toBeTruthy();
	expect(loadTeam(h.paths).members.w1?.department, `等号形式部门名应为 docs：${loadTeam(h.paths).members.w1?.department}`).toBe("docs");
	// The `=` form is not a boundary witness: in `--dept=docs w2:<codename>` the ownership of w2 is unknown, so it must error with zero writes (same class as the P1 ghost member).
	const beforeInline = h.counts();
	await h.hire("w2:小满 --部门=docs w3:阿黎");
	const inlineTrail = h.heard.at(-1) ?? "";
	expect(inlineTrail.includes("空格") && inlineTrail.includes("引号"), `等号形式后的游离词要报歧义并给写法：${inlineTrail}`).toBeTruthy();
	h.assertNoWrite("等号形式后跟成员", beforeInline);
	expect(!h.members().includes("w2") && !h.members().includes("w3"), `等号形式被拒不得招人：${h.members().join(",")}`).toBeTruthy();
	// The bare form has no boundary: it must likewise report ambiguity and suggest a spelling (with zero ledger additions).
	const before = h.counts();
	await h.hire("w4:阿澈 --部门 docs w5:阿黎");
	const bare = h.heard.at(-1) ?? "";
	expect(bare.includes("空格") && bare.includes('--部门 "'), `裸写多词要报歧义并给写法：${bare}`).toBeTruthy();
	h.assertNoWrite("裸写多词", before);
	expect(!h.members().includes("w4") && !h.members().includes("w5"), `裸写被拒不得招人：${h.members().join(",")}`).toBeTruthy();
	// The quoted form is still the only valid spelling that carries spaces (member first).
	await h.hire('w6:阿澜 --部门="AI Infra"');
	const w6 = loadTeam(h.paths).members.w6;
	expect(w6?.department, `等号+引号形式应把空格保留在部门名里：${w6?.department}`).toBe("AI Infra");
	expect(!h.members().includes("Infra"), `等号+引号形式不许拆出 Infra：${h.members().join(",")}`).toBeTruthy();
	// The two valid spellings — alias and no department — must not be hit by this narrowing.
	await h.hire("w7:阿漠 --dept=docs");
	expect(loadTeam(h.paths).members.w7?.department, `--dept= 别名应当继续可用：${loadTeam(h.paths).members.w7?.department}`).toBe("docs");
	await h.hire("w8:阿洞");
	expect(loadTeam(h.paths).members.w8?.department, `不写部门的成员应当继续可用：${JSON.stringify(loadTeam(h.paths).members.w8?.department)}`).toBe("");
	h.cleanup();
});

it("hire 参数：等号形式的游离词（`--部门=AI Infra` / `--部门=docs extra`）不得招成幽灵成员（真扩展零写入）", async () => {
	const h = await hireHarness("hire-dept-inline-trail");
	// The original P1 case: `--dept=AI Infra` hires `Infra` as a member and attaches it to department "AI".
	const beforeSpace = h.counts();
	await h.hire("w1:阿岩 --部门=AI Infra");
	const space = h.heard.at(-1) ?? "";
	expect(space.includes("空格") && space.includes("引号"), `等号+空格部门名要报歧义并给引号写法：${space}`).toBeTruthy();
	h.assertNoWrite("等号 + AI Infra", beforeSpace);
	const afterSpace = h.members();
	expect(!afterSpace.includes("Infra") && !afterSpace.includes("w1"), `不得招出幽灵成员：${afterSpace.join(",")}`).toBeTruthy();
	expect(afterSpace.length === 1 && afterSpace[0] === "w0", `被拒的参数不招任何人：${afterSpace.join(",") || "(空)"}`).toBeTruthy();
	// Same for `--dept=docs extra`: `extra`'s ownership is unknown.
	const beforeExtra = h.counts();
	await h.hire("w2:小满 --部门=docs extra");
	const extra = h.heard.at(-1) ?? "";
	expect(extra.includes("空格") && extra.includes("引号"), `等号 + 游离词要报歧义：${extra}`).toBeTruthy();
	h.assertNoWrite("等号 + extra", beforeExtra);
	expect(!h.members().includes("extra") && !h.members().includes("w2"), `不得招出 extra：${h.members().join(",")}`).toBeTruthy();
	expect(!readFileSync(h.paths.team, "utf8").includes("extra"), "team.json 里也不许有 extra").toBeTruthy();
	// The quoted form must hire successfully with the department name byte-for-byte correct.
	await h.hire('w3:阿澈 --部门="AI Infra"');
	const w3 = loadTeam(h.paths).members.w3;
	expect(w3?.department, `引号形式部门名必须逐字节是 AI Infra：${JSON.stringify(w3?.department)}`).toBe("AI Infra");
	expect(h.members().includes("w3") && !h.members().includes("Infra"), `引号形式只招 w3：${h.members().join(",")}`).toBeTruthy();
	h.cleanup();
});

it("hire 参数：`--部门 --dept` / `--部门=--dept` 不得把另一个选项当部门名", async () => {
	const h = await hireHarness("hire-dept-opt-as-name");
	await h.hire("w1:阿岩 --部门 --dept docs");
	expect((h.heard.at(-1) ?? "").includes("不是另一个选项"), `紧跟另一个选项要报错：${h.heard.at(-1)}`).toBeTruthy();
	h.assertNoWrite("裸写后紧跟选项");
	expect(h.members().length, `不得把 --dept 当部门名招人：${h.members().join(",")}`).toBe(1);
	await h.hire("w2:小满 --部门=--dept");
	expect((h.heard.at(-1) ?? "").includes("不是另一个选项"), `等号形式紧跟选项同样报错：${h.heard.at(-1)}`).toBeTruthy();
	h.assertNoWrite("等号后紧跟选项");
	expect(h.members().length, `等号形式不得招人：${h.members().join(",")}`).toBe(1);
	h.cleanup();
});

it("hire 参数：引号闭合后的游离词不得招成幽灵成员（真扩展零写入）", async () => {
	const h = await hireHarness("hire-dept-quote-trail");
	try {
		await h.hire("lead:阿宁 --部门 AI");
		expect(loadTeam(h.paths).members.lead?.department, "复现误招前须先建好 AI 部门").toBe("AI");
		const before = h.counts();
		const roster = readFileSync(h.paths.team, "utf8");
		const cases = ['w1:阿岩 --部门 "AI" Infra', 'w1:阿岩 --部门="AI" Infra'];
		for (const label of cases) {
			await h.hire(label);
			h.assertNoWrite(`引号后游离词（${label}）`, before);
			expect(readFileSync(h.paths.team, "utf8"), "被拒绝的命令不得改写花名册").toBe(roster);
			const last = h.heard.at(-1) ?? "";
			expect(last.includes("引号后面还有"), `引号闭合后的游离词要报「引号后面还有」：${label} -> ${last}`).toBeTruthy();
			expect(last.includes("成员参数写在 --部门 之前"), `提示要说明成员写前面：${last}`).toBeTruthy();
		}
	} finally {
		h.cleanup();
	}
});

it("hire 参数：引号形式的完整部门名仍可用（等号与裸写两条都要真招成功）", async () => {
	const h = await hireHarness("hire-dept-quote-ok");
	await h.hire('w1:阿岩 --部门="AI Infra"');
	const w1 = loadTeam(h.paths).members.w1;
	expect(h.members().includes("w1"), `等号+引号形式应当招成功：${h.heard.at(-1)}`).toBeTruthy();
	expect(w1?.department, `等号+引号部门名必须逐字节是 AI Infra：${JSON.stringify(w1?.department)}`).toBe("AI Infra");
	await h.hire('w2:小满 --部门 "AI Infra"');
	const w2 = loadTeam(h.paths).members.w2;
	expect(h.members().includes("w2"), `裸写+引号形式应当招成功：${h.heard.at(-1)}`).toBeTruthy();
	expect(w2?.department, `裸写+引号部门名必须逐字节是 AI Infra：${JSON.stringify(w2?.department)}`).toBe("AI Infra");
	expect(!h.members().includes("Infra"), `引号形式不许拆出 Infra：${h.members().join(",")}`).toBeTruthy();
	h.cleanup();
});

it("注入：已自建根任务的空团队仍需调 hire 组队", async () => {
	const { dir } = freshProject("plan-empty-team");
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	await runtime.createTask("boss", "把 README 的错字改了");
	const state = runtime.stewardState()?.state ?? "";
	expect(state.includes("hire") && state.includes("first employment request"), `空团队应引导调 hire 组队：${state}`).toBeTruthy();
	expect(!state.includes("直调 finish"), `空团队不应被提示直接收尾：${state}`).toBeTruthy();
	runtime.stop();
});

it("已有团队：boss 自建根任务后零弹窗执行，不再触发空团队写门禁", async () => {
	const { dir, paths, team } = freshProject("gate-selfedit");
	hireMembers(team, paths, [{ name: "w1", codename: "阿岩", role: "worker", department: "docs" }]);
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	expect(runtime.shouldWarnSelfEdit(), "未建根任务时改文件仍应记录无单自改").toBeTruthy();
	const rootTask = await runtime.createTask("boss", "修 README 的错字");
	runtime.updatePlan("boss", {
		steps: [
			{ title: "定位错字", status: "done" },
			{ title: "改 README", status: "in_progress" },
		],
	});
	const state = runtime.stewardState()?.state ?? "";
	expect(state.includes("team=1 tasks=1") && state.includes("[TASKS active=1]") && !state.includes("[NOW]"), `已组队且有根单常态下应呈现干净状态块且不再重复注入 [NOW]：${state}`).toBeTruthy();
	expect(!state.includes("首次雇佣审批"), `已有团队无需重复雇佣：${state}`).toBeTruthy();
	expect(!runtime.shouldWarnSelfEdit(), "已立根任务后自干不该再亮 selfEdit 警示").toBeTruthy();
	await runtime.finishTask("boss", rootTask.taskId, { outcome: "done" });
	// A new task on an existing team no longer pops a confirmation dialog or locks write permission.
	runtime.setTask("再改一处");
	expect(runtime.blockedFromEditing(), "已有团队开启新任务全程零草案锁").toBe(undefined);
	runtime.stop();
});

/**
 * Fixture for department commands: the real `runStewardCommand` + real runtime + real roster.
 *
 * The only difference from `hireHarness`: "member commands really write to disk" is exactly what this group asserts,
 * so nothing is patched and no runtime is faked — only whether the roster/recall pool really changed.
 */
async function deptHarness(tag: string, seed: { department?: string } = {}) {
	const { runStewardCommand } = __load1;
	const { dir, paths } = freshProject(tag);
	// Byte-exact zh regression: write a zh config explicitly (without it the default is en, and the English phrasing is covered by other cases).
	writeFileSync(paths.config, JSON.stringify({ language: "zh" }, null, 2), "utf8");
	const base = loadTeam(paths);
	const stamp = new Date().toISOString();
	const mk = (name: string, codename: string, role: string, department: string): Member =>
		({ name, codename, role, department, persona: "", createdAt: stamp }) as unknown as Member;
	const department = seed.department ?? "";
	const members: Record<string, Member> = { w0: mk("w0", "沈括", "manager", department) };
	const departments: Array<{ name: string; manager: string; members: string[] }> = [];
	if (department) {
		members.d1 = mk("d1", "丁一", "worker", department);
		members.d2 = mk("d2", "丁二", "worker", department);
		departments.push({ name: department, manager: "w0", members: ["w0", "d1", "d2"] });
	}
	saveTeam(paths, { ...base, members, departments });
	const runtime = new StewardRuntime({ cwd: dir, sessionId: "sess-dept", deliverToBoss: () => {} });
	runtime.pool.insert = async () => "";
	runtime.pool.runTask = async () => ({ status: "done", text: "ok" });
	runtime.start();
	const heard: string[] = [];
	const ui = {
		attach() {},
		enter() {},
		exit() {},
		refresh() {},
	};
	const ctx = {
		cwd: dir,
		hasUI: false,
		ui: { notify: (text: string, _level?: string) => { heard.push(text); }, confirm: async () => true },
		sessionManager: { getBranch: () => [] },
	};
	const run = async (args: string) => {
		heard.length = 0;
		await runStewardCommand(args, { runtime, ui, ctx } as unknown as StewardCommandDeps);
		return heard.at(-1) ?? "";
	};
		/** State left by one command: department names, members per department, active members, recall pool (joined item by item into comparable strings). */
	const snap = () => {
		const team = loadTeam(paths);
		const depts = (team.departments ?? []).map((d) => `${d.name}:${d.manager}:${(d.members ?? []).join("+")}`);
		const recalls = (team.recalls ?? []).map((entry) => `${entry.name}@${entry.department ?? ""}`);
		return `depts=[${depts.join("|")}] members=[${Object.keys(team.members).sort().join(",")}] recalls=[${recalls.join(",")}]`;
	};
	const resumeRecallable = () => (loadTeam(paths).recalls ?? []).length;
	const cleanup = () => {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	};
	return { runtime, paths, run, snap, resumeRecallable, cleanup, heard };
}

it("dept 参数：引号形式的含空格部门名可以暂时解散/解散（真入口，盘上如实变化）", async () => {
	// One project per spelling: dissolving is irreversible (running again only reports "no such department").
	for (const [label, args, tag] of [
		["双引号 suspend", 'dept suspend "AI Infra"', "quote"],
		["单引号 dissolve", "dept dissolve 'AI Infra'", "single"],
		["双引号 dissolve", 'dept dissolve "AI Infra"', "double"],
	]) {
		const h = await deptHarness(`dept-quote-${tag}`, { department: "AI Infra" });
		const before = h.snap();
		const msg = await h.run(must(args, "命令行参数缺失"));
		expect(before, `${label} 应当真的改变花名册：${args} -> ${msg}`).not.toBe(h.snap());
		expect(/已解散「AI Infra」/.test(msg), `${label} 应当明确解散的是 AI Infra：${msg}`).toBeTruthy();
		expect(h.snap().includes("depts=[]"), `${label} 解散后不该再有部门：${h.snap()}`).toBeTruthy();
		expect(h.resumeRecallable(), `${label} 三名成员都应进召回池：${h.snap()}`).toBe(3);
		h.cleanup();
	}
	const h = await deptHarness("dept-bare-suspend", { department: "AI Infra" });
	// Unquoted: in department commands everything from the second word on is the description, so this looks for a department named AI (which does not exist) —
	// the point is that it **issues no write**, not splitting the real department apart.
	const before = h.snap();
	const bare = await h.run("dept suspend AI Infra");
	expect(before, `无引号写法不得改动任何人：${bare} / ${h.snap()}`).toBe(h.snap());
	h.cleanup();
});

it("dept 参数：`dept new/lead` 的引号部门名真生效，裸写多词报错且零写入", async () => {
	const created = await deptHarness("dept-new-quote");
	const msg = await created.run('dept new "AI Infra" w0');
	expect(/已建部门「AI Infra」/.test(msg), `引号形式应当建部成功：${msg}`).toBeTruthy();
	expect(loadTeam(created.paths).departments[0]?.name, `部门名必须逐字节是 AI Infra：${JSON.stringify(loadTeam(created.paths).departments)}`).toBe("AI Infra");
	created.cleanup();
	const listed = await deptHarness("dept-lead-quote", { department: "AI Infra" });
	const lead = await listed.run('dept lead "AI Infra" d2');
	expect(/「AI Infra」的部长已换成 丁二\(d2\)/.test(lead), `引号形式应当换部长成功：${lead}`).toBeTruthy();
	expect(loadTeam(listed.paths).departments[0]?.manager, `盘上部长应变成 d2：${JSON.stringify(loadTeam(listed.paths).departments)}`).toBe("d2");
	listed.cleanup();
	// Multi-word bare form is ambiguous for new/lead (`Infra`'s ownership is unknown): it must error and suggest quoting, with zero writes.
	for (const [label, args] of [
		["new 裸写多词", "dept new AI Infra w0"],
		["lead 裸写多词", "dept lead AI Infra d2"],
	]) {
		const h = await deptHarness(`dept-bare-${label}`, { department: "AI Infra" });
		const before = h.snap();
		const msg = await h.run(must(args, "命令行参数缺失"));
		expect(before, `${label} 不得改动花名册：${msg} / ${h.snap()}`).toBe(h.snap());
		expect(msg.includes("引号"), `${label} 要说明带空格的部门名需用引号：${msg}`).toBeTruthy();
		expect(msg.includes("用法：/steward dept"), `${label} 要给出用法：${msg}`).toBeTruthy();
		h.cleanup();
	}
});

it("dept 参数：recall --dept 六种写法（分隔/等号 × 单双引号 × 中英别名）都能召回", async () => {
	const variants = [
		["分隔·裸写", "recall --dept AI Infra"],
		["分隔·双引号", 'recall --dept "AI Infra"'],
		["分隔·单引号", "recall --dept 'AI Infra'"],
		["分隔·中文别名", "recall --部门 AI Infra"],
		["等号·裸写", "recall --dept=AI Infra"],
		["等号·双引号", 'recall --dept="AI Infra"'],
		["等号·中文别名+引号", 'recall --部门="AI Infra"'],
	];
	for (const [label, args] of variants) {
		const h = await deptHarness(`dept-recall-${label}`, { department: "AI Infra" });
		await h.runtime.suspendDepartment("AI Infra");
		const before = h.snap();
		const msg = await h.run(must(args, "命令行参数缺失"));
		expect(before, `${label} 应当真的召回：${args} -> ${msg}`).not.toBe(h.snap());
		expect(/已召回/.test(msg), `${label} 回执应当说已召回：${msg}`).toBeTruthy();
		expect(h.snap().includes("members=[d1,d2,w0]"), `${label} 三名成员都应回到在岗：${h.snap()}`).toBeTruthy();
		h.cleanup();
	}
	// Consecutive spaces: `parseStewardCommand` already collapses whitespace, so a department name persisted as `AI  Infra` **cannot** be addressed by any bare form.
	// This is a limitation left by the existing layering (collapse, then parse); recorded truthfully: only the single-space persisted form is recallable.
	const spaced = await deptHarness("dept-recall-dblspace", { department: "AI  Infra" });
	await spaced.runtime.suspendDepartment("AI  Infra");
	const miss = await spaced.run('recall --dept="AI  Infra"');
	expect(/No member to recall/.test(miss), `引号里的连续空格同样被折叠，只能如实报找不到：${miss}`).toBeTruthy();
	expect(spaced.snap().includes("recalls=") && spaced.resumeRecallable() === 3, `找不到不得动召回池：${spaced.snap()}`).toBeTruthy();
	spaced.cleanup();
});

it("dept 参数：原有可用写法不回归（裸多词成员召回、单词部门名、suspend 多词说明）", async () => {
	// (1) Bare multi-word member recall: the whole restText is still the target (legacy semantics).
	const member = await deptHarness("dept-recall-bare", { department: "AI Infra" });
	await member.runtime.suspendDepartment("AI Infra");
	const beforeMember = member.snap();
	const recall = await member.run("recall 丁一");
	expect(beforeMember, `裸写成员召回应当成功：${recall}`).not.toBe(member.snap());
	expect(recall.includes("丁一"), `回执要点名召回的成员：${recall}`).toBeTruthy();
	expect(member.snap().includes("members=[d1]"), `丁一应单独回到在岗：${member.snap()}`).toBeTruthy();
	expect(member.resumeRecallable(), `其余两人仍在召回池：${member.snap()}`).toBe(2);
	member.cleanup();
	// (2) Single-word department name: bare and quoted forms both still work (one project each, dissolving is irreversible).
	for (const [label, args, tag] of [
		["裸写", "dept suspend docs", "bare"],
		["引号", 'dept suspend "docs"', "quoted"],
	]) {
		const h = await deptHarness(`dept-single-${tag}`, { department: "docs" });
		const before = h.snap();
		const msg = await h.run(must(args, "命令行参数缺失"));
		expect(before, `单词部门${label}仍应可用：${args} -> ${msg}`).not.toBe(h.snap());
		expect(/已解散「docs」/.test(msg), `单词部门${label}回执应点名 docs：${msg}`).toBeTruthy();
		h.cleanup();
	}
	// (3) The description of suspend: words left after a quoted department name all become the description.
	const noteH = await deptHarness("dept-suspend-note", { department: "AI Infra" });
	const noteBefore = noteH.snap();
	const noteMsg = await noteH.run('dept suspend "AI Infra" 交接给二组 明天继续');
	expect(/已解散「AI Infra」/.test(noteMsg), `带说明也要能解散：${noteMsg}`).toBeTruthy();
	expect(noteBefore, `带说明的解散应当真的落盘：${noteMsg}`).not.toBe(noteH.snap());
	const archive = (loadTeam(noteH.paths).recalls ?? []).length;
	expect(archive, `带说明同样进召回池：${noteH.snap()}`).toBe(3);
	noteH.cleanup();
});

it("dept 参数：引号没闭合/空引号/缺值一律报错且零写入，不发起任何写操作", async () => {
	const cases: Array<[string, string, string]> = [
		['suspend 未闭合', 'dept suspend "AI Infra', "引号没有闭合"],
		['suspend 空引号', 'dept suspend ""', "只有空白"],
		['suspend 全空白引号', "dept suspend '   '", "只有空白"],
		["lead 未闭合", 'dept lead "AI Infra', "引号没有闭合"],
		["new 空引号", 'dept new "" d2', "只有空白"],
		["recall 未闭合", 'recall --dept "', "引号没有闭合"],
		["recall 空引号", 'recall --dept=""', "只有空白"],
		["recall 缺值", "recall --dept", "要写部门名"],
		["recall 等号缺值", "recall --dept=", "要写部门名"],
	];
	for (const [label, args, expectText] of cases) {
		const h = await deptHarness(`dept-bad-${label}`, { department: "AI Infra" });
		await h.runtime.suspendDepartment("AI Infra");
		const before = h.snap();
		const msg = await h.run(must(args, "命令行参数缺失"));
		expect(before, `${label} 不得改动花名册/召回池：${msg} / ${h.snap()}`).toBe(h.snap());
		expect(msg.includes(expectText), `${label} 的报错要含「${expectText}」：${msg}`).toBeTruthy();
		expect(msg.includes("用法：/steward"), `${label} 要给出合法用法：${msg}`).toBeTruthy();
		// An unclosed quote must never treat the trailing half of the name as a department to look up, let alone issue a write with the quote attached.
		expect(!msg.includes("已解散") && !msg.includes("已召回"), `${label} 不得报成功：${msg}`).toBeTruthy();
		h.cleanup();
	}
	// Stray words after a quote: a description for suspend (valid), an ambiguity for recall (error).
	const trail = await deptHarness("dept-recall-trail", { department: "AI Infra" });
	await trail.runtime.suspendDepartment("AI Infra");
	const trailBefore = trail.snap();
	const trailMsg = await trail.run('recall --dept "AI Infra" extra');
	expect(trailBefore, `引号后游离词不得触发召回：${trailMsg}`).toBe(trail.snap());
	expect(trailMsg.includes("引号后面还有"), `引号后游离词要明确报出来：${trailMsg}`).toBeTruthy();
	trail.cleanup();
});

it("P1 回归：readonly.ts 拦 ANSI-C/花括号/参数展开与粘连短参，放行合法 git/pnpm 选项与 grep -i；首建期白名单拦非 mcp__* 第三方写工具", async () => {
	const { isReadOnlyCommand } = __load0;
	const { draftToolGate } = __load1;

	// 1) Every bypass shape must be blocked
	const mustBlock = [
		"git remote -v add evil https://example.com/repo.git",
		"git remote --verbose set-url origin https://example.com/repo.git",
		"find . $'-delete'",
		"pnpm lint $'--fix'",
		'find . $"-delete"',
		"find . {-delete,-print}",
		"sort {-o,pwned} README.md",
		"find . {,-delete}",
		"echo {a..z}",
		"find . ${HOME:+-delete}",
		'find . "${HOME:+-delete}"',
		"npm test -- -vu",
		"pnpm lint -- -fw",
		"git -c core.pager=sh log -1",
		"git --config-env=core.pager=P log -1",
		"git --exec-path=/tmp status",
		"pnpm --filter app lint --fix",
		"pnpm --dir sub install",
		"yq -ei '.a=1' config.yaml",
	];
	for (const cmd of mustBlock) {
		expect(!isReadOnlyCommand(cmd), `必须拦截绕过命令：${cmd}`).toBeTruthy();
	}

	// 2) Legitimate high-frequency read-only research commands must pass (no false blocks)
	const mustAllow = [
		"git -C /tmp status",
		"git --no-pager diff HEAD~1",
		"git -P log -1",
		"git --git-dir=/tmp/.git status",
		"git show HEAD@{1}",
		"git log --format='{a,b}' -1",
		"jq '{a: .a, b: .b}' package.json",
		"pnpm --filter app test",
		"pnpm -F app typecheck",
		"pnpm --dir sub lint",
		"npm --workspace app test",
		"yarn --cwd sub test",
		"grep -i foo src/index.ts",
		"rg -i foo src",
		"rg -in foo src",
		"git grep -i foo src",
	];
	for (const cmd of mustAllow) {
		expect(isReadOnlyCommand(cmd), `合法只读命令不应误拦：${cmd}`).toBeTruthy();
	}

	// 3) Empty-team first build for Boss: the strict whitelist blocks every non-whitelisted third-party tool (not just mcp__*), while whitelisted read-only and Steward tools pass
	const blocked = "空团队首建期：请先组建团队。";
	for (const thirdParty of ["apply_patch", "github_push", "db_execute", "custom_write_file", "mcp__linear__create_issue"]) {
		const res = draftToolGate({ toolName: thirdParty, input: {} }, { blocked });
		expect(res?.block === true && res.reason.includes(thirdParty), `首建期必须拦截第三方工具 ${thirdParty}：${JSON.stringify(res)}`).toBeTruthy();
		expect(!draftToolGate({ toolName: thirdParty, input: {} }, { blocked: undefined }), `入册后应放行第三方工具 ${thirdParty}`).toBeTruthy();
	}
	for (const allowedTool of ["read", "grep", "find", "ls", "codemode", "create_task", "plan", "hire", "get_task", "compress"]) {
		expect(!draftToolGate({ toolName: allowedTool, input: {} }, { blocked }), `首建期白名单应放行 ${allowedTool}`).toBeTruthy();
	}
});
