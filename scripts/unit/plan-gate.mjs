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
import {
	StewardRuntime,
	assert,
	check,
	freshProject,
	hireMembers,
	load,
	loadTeam,
	runtimeModule,
	saveTeam,
	skip,
	stewardPaths,
} from "./lib/context.mjs";
// ---------------------------------------------------------------- 空团队只读门禁 + 批准后自干
await check("门禁：空团队首建期 write/edit 被拦，首批雇佣批准入册后放行，后续任务零门禁", async () => {
	const { dir } = freshProject("gate-edit");
	const runtime = new StewardRuntime({ cwd: dir, confirm: async () => true, deliverToBoss: () => {} });
	// 空团队进模式后即使还没建根任务：也必须拦改文件（防 `/steward start` 无参进模式不调 create_task 绕过门禁）；
	// 零散问答/只读调研走 read/grep/只读 bash 仍不受影响。
	const emptyBlocked = runtime.blockedFromEditing() ?? "";
	assert(/团队还是空的|首批/.test(emptyBlocked), `空团队无根任务时也应拦改文件：${emptyBlocked}`);
	assert(!runtime.canEditFiles(), "空团队未组队时 canEditFiles 必须是 false");
	runtime.setTask("修 README 的错字");
	const blocked = runtime.blockedFromEditing() ?? "";
	assert(/团队还是空的|首批/.test(blocked), `空团队接活后应拦改文件并引导组队：${blocked}`);
	assert(/write \/ edit/.test(blocked) || /只读命令/.test(blocked), "拦截文案要点名怎么调研（否则 boss 只会重试 bash）");
	assert(!runtime.canEditFiles(), "空团队未组队时 canEditFiles 必须是 false");

	// Boss 自建根任务并调用 plan：允许立项自驱，但在首批成员入册前仍拦改文件。
	const rootTask = await runtime.createTask("boss", "修 README 的错字");
	runtime.updatePlan("boss", {
		steps: [
			{ title: "只读核对 README", status: "in_progress" },
			{ title: "组队修复并验收", status: "pending" },
		],
	});
	assert(rootTask.taskId && !runtime.canEditFiles(), "首批未入册时自建根任务仍保持写文件拦截");

	await runtime.hire([{ name: "w1", codename: "阿岩", role: "worker", department: "docs" }]);
	assert(runtime.blockedFromEditing() !== undefined, "等审批期间仍然不许改文件");
	assert((await runtime.approveHire()).ok, "批准后应当入册");
	assert(runtime.blockedFromEditing() === undefined, "首批入册后应放行改文件");
	assert(runtime.canEditFiles(), "首批入册后 canEditFiles 必须是 true");

	// 团队已组建后开启下一项新任务：全程零弹窗、无草案锁拦截。
	runtime.setTask("再来一次");
	assert(runtime.blockedFromEditing() === undefined && runtime.canEditFiles(), "已有团队的新任务不应再锁写权限");
	runtime.stop();
});

await check("门禁：草案期只读命令放行、写命令照拦", async () => {
	const { isReadOnlyCommand } = await load("workflow/readonly.js");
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
		// 引号内的连接符/重定向是模式与格式串，不是 shell 语法：切分与重定向判定要看引号外。
		"git grep -e 'a|b'",
		"git log --format='%s > %h'",
		"git log --format=\"%s; %&&%h\"",
		"git grep -e 'a;b' src",
		"git grep -e 'a> b' src",
		"rg -n 'a|b' src",
		// POSIX 单引号内反斜杠是字面量：`'C:\'` 在反斜杠后的 `'` 处就闭合，后面的 `;` 正常切分。
		"ls 'C:\\' ; git status --short",
		"rg -n 'C:\\Users\\' a.txt ; rg -n 'D:\\Data\\' b.txt",
	];
	for (const command of allowed) assert(isReadOnlyCommand(command), `该放行：${command}`);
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
		// 审计拿这几条打穿过白名单：sed/awk 能写文件与执行命令，git 的 config/remote/branch/tag 能改仓库。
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
		// 第三轮审计的打穿点：查询工具的「执行 / 写出」开关（粘连写法也要拦）。
		"fd . -x rm -rf",
		"fd --exec rm",
		"fd . -X rm",
		"rg --pre 'cat /etc/passwd' foo",
		"rg --pre-glob '*.md' foo",
		"find . -fls out",
		"find . -fprintf out '%p'",
		"sort -oREADME.md f",
		"uniq input.txt output.txt",
		// man 会把内容交给 -P/--pager 指定的外部命令，或 -H 指定的浏览器（R-08）。
		"man ls",
		"man -P 'sh -c \"touch /tmp/pwned\"' ls",
		"man --pager=/tmp/pwned ls",
		"man -Hsh ls",
		"sort -o/tmp/x f",
		"tree -o out .",
		"file -C -m magic",
		// 模块 D 加固：引号/转义绕过、粘连短参、git config 伪装选项与包管理器写标志。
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
	for (const command of blocked) assert(!isReadOnlyCommand(command), `该拦：${command}`);
	// 确认合法的 git config 只读与包管理只读命令仍放行。
	for (const okCmd of ["git config -l", "git config --list --show-origin", "git config --get-all user.name", "pnpm lint", "pnpm test"]) {
		assert(isReadOnlyCommand(okCmd), `合法只读命令应放行：${okCmd}`);
	}
	// 模块 D 加固：tokenizeReadOnlySegment 词法与 isCoveredByTmpfs 软链规范化、bwrap 优先 bash。
	const { tokenizeReadOnlySegment, isCoveredByTmpfs, sandboxCommand } = await load("workflow/readonly.js");
	assert(
		JSON.stringify(tokenizeReadOnlySegment("git config core.pager 'x # -l'")) ===
			JSON.stringify(["git", "config", "core.pager", "x # -l"]),
		"引号内含 # -l 的参数应保持为单个字面量 token",
	);
	assert(
		JSON.stringify(tokenizeReadOnlySegment("find . '-delete'")) === JSON.stringify(["find", ".", "-delete"]),
		"单引号包裹的开关应还原真实参数",
	);
	assert(tokenizeReadOnlySegment("echo 'unclosed") === undefined, "未闭合引号应返回 undefined 保守拒绝");
	assert(isCoveredByTmpfs("/tmp") && isCoveredByTmpfs("/tmp/sub/dir"), "/tmp 及子目录应判定会被 tmpfs 遮住");
	assert(!isCoveredByTmpfs("/srv/example-project"), "非 /tmp 目录不应误判被遮住");
	// 指向 /tmp 的符号链接 cwd 必须经 realpathSync 识别为被 tmpfs 遮住，避免 bwrap --tmpfs /tmp 把 cwd 盖掉。
	const tmpTarget = mkdtempSync(join(tmpdir(), "steward-sym-target-"));
	let linkRoot;
	try {
		try {
			linkRoot = mkdtempSync(join("/var/tmp", "steward-sym-host-"));
		} catch {
			linkRoot = undefined;
		}
		if (linkRoot) {
			const symDir = join(linkRoot, "to-tmp");
			symlinkSync(tmpTarget, symDir);
			assert(isCoveredByTmpfs(symDir), `指向 /tmp 的软链目录必须被识别为 covered：${symDir} -> ${tmpTarget}`);
			const argv = sandboxCommand("true", symDir);
			if (argv) {
				assert(!argv.includes("--tmpfs"), `软链指向 /tmp 时 bwrap 不得挂 --tmpfs /tmp：${argv.join(" ")}`);
			}
		}
		const outsideArgv = sandboxCommand("set -o pipefail && [[ 1 -eq 1 ]]", "/srv/example-project");
		if (outsideArgv) {
			const dashIdx = outsideArgv.indexOf("--");
			const shellBin = dashIdx >= 0 ? outsideArgv[dashIdx + 1] : "";
			assert(shellBin.endsWith("/bash") || shellBin === "bash", `Linux bwrap 应优先使用 bash 而非 dash/sh：${outsideArgv.join(" ")}`);
		}
	} finally {
		rmSync(tmpTarget, { recursive: true, force: true });
		if (linkRoot) rmSync(linkRoot, { recursive: true, force: true });
	}
	// runtime 上的门（tool_call 钩子用它）：草案期只读放行、写命令仍拦。
	const dir = mkdtempSync(join(tmpdir(), "steward-ro-"));
	const runtime = new runtimeModule.StewardRuntime({ cwd: dir, confirm: async () => true, deliverToBoss: () => {}, onChange: () => {} });
	runtime.setTask("看看仓库");
	assert(runtime.blockedFromEditing() !== undefined, "空团队接活期应拦改文件");
	assert(runtime.allowsReadOnlyCommand("git log --oneline"), "空团队接活期 git log 应放行");
	assert(!runtime.allowsReadOnlyCommand("rm -rf src"), "空团队接活期 rm 不该放行");
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

/** 建一个一次性 git 仓库（沙箱用例要真仓库，又不能依赖后面才定义的 freshRepo）。 */
function makeRepo(tag) {
	const dir = mkdtempSync(join(tmpdir(), `steward-${tag}-`));
	writeFileSync(join(dir, "README.md"), "hello\n");
	const run = (args) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
	run(["init", "-q", "-b", "main"]);
	run(["config", "user.email", "t@example.com"]);
	run(["config", "user.name", "t"]);
	run(["add", "-A"]);
	run(["commit", "-q", "-m", "init"]);
	return dir;
}

await check("门禁：草案期 shell 全进只读沙箱 —— 内核挡写入，调研照常能跑", async () => {
	const { sandboxAvailable, sandboxCommand, isReadOnlyCommand } = await load("workflow/readonly.js");
	const probe = mkdtempSync(join(tmpdir(), "steward-sandbox-probe-"));
	if (!sandboxAvailable(probe)) {
		// 没沙箱（非 Linux / 没 bwrap / 容器禁 userns）就该退回严格白名单，这条用例本机跑不了。
		// R-17：必须显式 skip 并计入 skipped——以前靠 return 早退，runner 照样打 PASS。
		rmSync(probe, { recursive: true, force: true });
		skip("本机没有可用的只读沙箱（bwrap），只读门禁无法验证");
	}
	const dir = mkdtempSync(join(tmpdir(), "steward-sandbox-"));
	writeFileSync(join(dir, "a.txt"), "hi\n");
	const run = (command) => {
		const argv = sandboxCommand(command, dir);
		assert(argv, `沙箱命令应当能拼出来：${command}`);
		try {
			const stdout = execFileSync(argv[0], argv.slice(1), { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
			return { ok: true, out: stdout };
		} catch (error) {
			return { ok: false, out: `${error.stdout ?? ""}${error.stderr ?? ""}` };
		}
	};
	// 1. 白名单漏掉的写命令：进沙箱就写不动（这正是审计反复打穿的那批）。
	// 只用「本机真的有」的命令：fd/tree 不一定装，缺了就测不出沙箱（会报 not found 而不是只读）。
	for (const command of ["sort -oout.txt a.txt", "find . -fls found.txt", "echo hi > a.txt", "printf x > b.txt"]) {
		const result = run(command);
		assert(!result.ok, `沙箱里应当写不动：${command}`);
		assert(/Read-only file system|read-only/i.test(result.out), `应当是只读文件系统的错：${command} → ${result.out}`);
	}
	// cwd 正好是 /tmp 或 TMPDIR 本身时不能挂 --tmpfs /tmp（会把它自己遮住）。
	const atRoot = sandboxCommand("ls", "/tmp");
	assert(atRoot && !atRoot.includes("--tmpfs"), `/tmp 本身不该被 tmpfs 盖住：${atRoot?.join(" ")}`);
	const nested = sandboxCommand("ls", join(tmpdir(), "steward-nested"));
	assert(nested && !nested.includes("--tmpfs"), "/tmp 下面的 cwd 也不能被盖住");
	// 只拼参数、不执行：确认「不在临时目录下」的 cwd 仍会挂 tmpfs。
	const outside = sandboxCommand("ls", "/srv/example-project");
	assert(outside && outside.slice(0, -4).includes("--tmpfs"), `临时目录以外的 cwd 仍要挂 tmpfs：${outside?.join(" ")}`);
	assert(!existsSync(join(dir, "pwned.txt")), "沙箱里的写入不能落到真实目录");
	assert(!existsSync(join(dir, "out.txt")), "sort -o 不能真的写出文件");
	assert(!existsSync(join(dir, "found.txt")), "find -fls 不能真的写出文件");
	assert(readFileSync(join(dir, "a.txt"), "utf8") === "hi\n", "沙箱里不能改到已有文件");
	// 2. 调研要用的命令在沙箱里照常工作（否则「先调研」就成了空话）。
	const readCommands = ["cat a.txt", "ls", "grep -R hi .", "find . -name a.txt"];
	if (run("command -v rg").ok) {
		readCommands.push("rg --files .");
	}
	for (const command of readCommands) {
		const result = run(command);
		assert(result.ok, `沙箱里应当能跑：${command} → ${result.out}`);
	}
	assert(run("cat a.txt").out.trim() === "hi", "沙箱里读文件应当拿到真实内容");
	// 真仓库里的只读 git 也要在沙箱里跑得动（调研第一条就是 git log）。
	const repo = makeRepo("sandbox-git");
	const gitProbe = sandboxCommand("git log --oneline -1", repo);
	assert(gitProbe, "沙箱命令应当能拼出来");
	assert(execFileSync(gitProbe[0], gitProbe.slice(1), { cwd: repo, encoding: "utf8" }).length > 0, "沙箱里应当能读到 git log");
	assert((() => {
		try {
			execFileSync("git", ["commit", "--allow-empty", "-m", "nope"], { cwd: repo, stdio: "ignore" });
			return true;
		} catch {
			return false;
		}
	})(), "测试前提：仓库本身可写（沙箱外）");
	const blockedCommit = sandboxCommand("git commit --allow-empty -m nope", repo);
	try {
		execFileSync(blockedCommit[0], blockedCommit.slice(1), { cwd: repo, stdio: ["ignore", "pipe", "pipe"] });
		assert(false, "沙箱里不该能提交");
	} catch (error) {
		assert(/Read-only|read-only/i.test(`${error.stderr ?? ""}`), "沙箱里 git commit 应当因只读失败");
	}
	// 3. 闸门语义：沙箱可用时，**每一条** shell 命令都套 argv（白名单不设快速通道）。
	const { dir: projectDir } = freshProject("gate-sandbox");
	const runtime = new StewardRuntime({ cwd: projectDir, confirm: async () => true, deliverToBoss: () => {} });
	const plain = runtime.shellGate("git status");
	assert(plain?.allow && plain.argv, "`git status` 也要进沙箱（白名单不是旁路）");
	// 审计第 5 轮的打穿点：`git grep -O'cmd'` 藏在参数里，白名单判不出来 → 必须进沙箱。
	const grepO = runtime.shellGate("git grep -O'touch PWNED_draft' hi");
	assert(grepO.allow && grepO.argv, "`git grep -O` 必须被沙箱化");
	const gated = runtime.shellGate("find . -fls out.txt");
	assert(gated.allow && gated.argv, "判不准的命令应当改走沙箱");
	const noSandbox = runtime.shellGate("find . -fls out.txt", false);
	assert(!noSandbox.allow, "没有沙箱时必须退回严格白名单（判不准就拦）");
	assert(runtime.shellGate("git status", false)?.allow, "没有沙箱时白名单命令仍可原样跑");
	assert(isReadOnlyCommand("git status"), "白名单判定本身不该被沙箱改动");
	// 白名单档也要挡 `git grep -O` / `less -o`（降级时不能留洞）。
	assert(!isReadOnlyCommand("git grep -O'touch x' hi"), "`git grep -O` 是执行命令，白名单也不该放行");
	assert(!isReadOnlyCommand("less -o out.txt README.md"), "`less -o` 会写文件，白名单不该放行");
	assert(!isReadOnlyCommand("rg --log-file=out.txt foo"), "`--log-file` 会写文件，白名单不该放行");
	rmSync(dir, { recursive: true, force: true });
});

await check("门禁：tool_call 钩子的判定（draftToolGate）—— 写拦、shell 走沙箱、确认后放行", async () => {
	const mod = await load("extension/steward.js");
	const { draftToolGate } = mod;
	assert(typeof draftToolGate === "function", "draftToolGate 应当导出给单测");
	const blocked = "草案还没确认：先调研、先交计划。";
	// 1. write / edit：草案期一律拦，原因原样回给模型。
	for (const name of ["write", "edit"]) {
		const gate = draftToolGate({ toolName: name, input: { path: "a.ts", content: "x" } }, { blocked });
		assert(gate?.block === true, `${name} 应当被拦`);
		assert(gate.reason === blocked, "拦的原因要原样告诉模型");
	}
	// 2. bash：沙箱可用 → 改写 args.command 成沙箱命令并放行（模型写的那句命令不丢）。
	const record = { toolName: "bash", input: { command: "git grep -O'touch PWNED' hi" } };
	const gate = draftToolGate(record, {
		blocked,
		shellGate: () => ({ allow: true, argv: ["bwrap", "--ro-bind", "/", "/", "--", "sh", "-c", "git grep -O'touch PWNED' hi"] }),
	});
	assert(!gate, "沙箱放行时不该拦");
	assert(typeof record.input.command === "string" && record.input.command.startsWith("bwrap "), `命令应被改写成沙箱版本：${record.input.command}`);
	assert(record.input.command.includes("git grep -O"), "原始命令要留在沙箱参数里");
	// 3. 沙箱不可用 → shell 命令被拦（降级也不能敞开门）。
	const denied = draftToolGate({ toolName: "bash", input: { command: "rm -rf src" } }, { blocked, shellGate: () => ({ allow: false }) });
	assert(denied?.block === true, "沙箱不可用时写命令应当被拦");
	// 4. 计划确认后（blocked 为空）不拦、也不改写。
	const free = { toolName: "write", input: { path: "a.ts", content: "x" } };
	assert(!draftToolGate(free, { blocked: undefined }), "计划确认后不该拦写文件");
	// 5. 跟改文件无关的工具，草案期也不拦（read / grep / ls 是调研本身）。
	assert(!draftToolGate({ toolName: "read", input: { path: "a.ts" } }, { blocked }), "读文件不该被拦");
	// 6. 空团队首建期同样拦外部 MCP 工具（含经 codemode 延迟调用），入册后放行。
	const mcpBlocked = draftToolGate({ toolName: "mcp__github__create_issue", input: {} }, { blocked });
	assert(mcpBlocked?.block === true && mcpBlocked.reason.includes("mcp__github__create_issue"), `首建期应拦 MCP 工具：${JSON.stringify(mcpBlocked)}`);
	assert(!draftToolGate({ toolName: "mcp__github__create_issue", input: {} }, { blocked: undefined }), "入册后应放行 Boss 调用 MCP 工具");
	// 7. 成员侧角色门禁：只读角色（reviewer/planner）禁 MCP 与越权写工具；manager 与 worker 按 Pi 信任风格放行（manager 根主目录防踩踏由 worktree-guard 按目录守卫）。
	const { checkReadOnlyRoleToolCall } = await load("rack/rack-protocol.js");
	for (const role of ["reviewer", "planner"]) {
		const res = checkReadOnlyRoleToolCall(role, { toolName: "mcp__github__push_files" });
		assert(res?.block === true && res.reason.includes(role), `${role} 应拦 MCP 工具：${JSON.stringify(res)}`);
		const writeRes = checkReadOnlyRoleToolCall(role, { toolName: "write" });
		assert(writeRes?.block === true, `${role} 应拦 write`);
		assert(!checkReadOnlyRoleToolCall(role, { toolName: "read" }), `${role} 应放行 read`);
	}
	assert(checkReadOnlyRoleToolCall("planner", { toolName: "bash" })?.block === true, "planner 应拦 bash");
	assert(!checkReadOnlyRoleToolCall("reviewer", { toolName: "bash" }), "reviewer 的 bash 交由只读沙箱处理，不在此处硬拦");
	for (const role of ["worker", "manager"]) {
		assert(!checkReadOnlyRoleToolCall(role, { toolName: "mcp__github__push_files" }), `${role} 遵循 Pi 信任风格应放行 MCP 工具`);
		assert(!checkReadOnlyRoleToolCall(role, { toolName: "write" }), `${role} 应放行 write`);
		assert(!checkReadOnlyRoleToolCall(role, { toolName: "edit" }), `${role} 应放行 edit`);
	}
	// 老形状 `args` 只作兜底（别把测试桩的口味当协议）。
	const legacy = { toolName: "bash", args: { command: "git log" } };
	assert(!draftToolGate(legacy, { blocked, shellGate: () => ({ allow: true, argv: ["bwrap", "--", "sh", "-c", "git log"] }) }), "args 兜底也要能放行");
	assert(String(legacy.args.command).startsWith("bwrap "), "args 兜底时也要改写");
});

await check("wait：boss 结束当前轮，真实输入和退出取消定时唤醒", async () => {
	const { dir } = freshProject("boss-wait");
	const { default: install } = await load("extension/steward.js");
	const handlers = new Map();
	const messages = [];
	const ctx = {
		cwd: dir,
		isIdle: () => true,
		hasPendingMessages: () => false,
		sessionManager: { getSessionId: () => "wait-boss", getBranch: () => [] },
	};
	install({
		on: (name, handler) => handlers.set(name, handler),
		registerCommand: () => {},
		registerTool: (tool) => handlers.set(`tool:${tool.name}`, tool),
		sendMessage: (message, options) => messages.push({ message, options }),
	});
	const wait = handlers.get("tool:wait");
	assert(wait, "boss 应能调用 wait");
	assert(!("seconds" in (wait.parameters?.properties ?? {})), "wait 工具参数不应再暴露 seconds");
	const savedWaitSec = process.env.PI_STEWARD_WAIT_SECONDS;
	process.env.PI_STEWARD_WAIT_SECONDS = "0.02";
	const start = async () => {
		// 模拟本轮刚发过 talk（存在待等事项），再调用 wait 进入挂起定时。
		handlers.get("tool_execution_end")({ type: "tool_execution_end", toolName: "talk", isError: false }, ctx);
		const result = await wait.execute("test", {}, undefined, undefined, ctx);
		assert(result.terminate === true, "wait 必须立即结束当前模型运行");
		assert(messages.length === 0, "工具调用时不应立即唤醒");
		await handlers.get("agent_settled")({ type: "agent_settled", aborted: false }, ctx);
	};
	try {
		// 无在途任务、无运行中成员且未发协作消息时禁止 wait（不结束本轮，也不设唤醒定时器）。
		const emptyWait = await wait.execute("empty", {}, undefined, undefined, ctx);
		assert(!emptyWait.terminate && emptyWait.details?.skipped === true, `无待等事项时应拒绝 wait：${JSON.stringify(emptyWait)}`);
		await handlers.get("agent_settled")({ type: "agent_settled", aborted: false }, ctx);
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert(messages.length === 0, "被拒绝的空 wait 不应产生超时唤醒");

		await start();
		await handlers.get("turn_start")({ type: "turn_start" }, ctx);
		await new Promise((resolve) => setTimeout(resolve, 70));
		assert(messages.length === 0, "新的一轮已开启，旧计时应取消");
		await start();
		await new Promise((resolve) => setTimeout(resolve, 70));
		assert(messages.length === 1 && messages[0].message.customType === "steward-wait" && messages[0].options.triggerTurn, "到点只启动一轮，且能辨认唤醒原因");
		messages.length = 0;
		await start();
		await handlers.get("session_shutdown")({ type: "session_shutdown" }, ctx);
		await new Promise((resolve) => setTimeout(resolve, 70));
		assert(messages.length === 0, "退出后不能再唤醒 boss");
	} finally {
		if (savedWaitSec === undefined) delete process.env.PI_STEWARD_WAIT_SECONDS;
		else process.env.PI_STEWARD_WAIT_SECONDS = savedWaitSec;
		await handlers.get("session_shutdown")({ type: "session_shutdown" }, ctx);
	}
});

await check("门禁：真钩子端到端 —— 草案期 bash 被改写成沙箱命令、write 被拦", async () => {
	// 审计抓到过：单测喂的是手搓 `{ args }`，而 pi 1.6 的 event 字段是 `input`，
	// 于是钩子永远拿不到命令（草案期所有 bash 都被拦）。这条用例用 pi 的真事件形状
	// 驱动真扩展里的真钩子（不经手搓对象），字段名再错就会红。
	const { default: install } = await load("extension/steward.js");
	const handlers = new Map();
	const fakePi = {
		on: (name, fn) => handlers.set(name, fn),
		registerCommand: (name, def) => handlers.set(`cmd:${name}`, def.handler),
		registerTool: (def) => handlers.set(`tool:${def.name}`, def),
		appendEntry: () => {},
		sendMessage: () => {},
		sendUserMessage: (text) => messages.push(text),
	};
	const messages = [];
	const branch = [];
	fakePi.appendEntry = (customType, data) => branch.push({ type: "custom", customType, data });
	install(fakePi);
	const toolCall = handlers.get("tool_call");
	assert(typeof toolCall === "function", "扩展应当注册 tool_call 钩子");
	const dir = mkdtempSync(join(tmpdir(), "steward-hook-e2e-"));
	writeFileSync(join(dir, "hi.txt"), "x\n");
	execFileSync("git", ["init", "-q", "-b", "main", dir]);
	execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "add", "-A"]);
	execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"]);
	const ctx = {
		cwd: dir,
		hasUI: false,
		ui: {
			confirm: async () => true,
			notify: () => {},
			setStatus: () => {},
			setWidget: () => {},
			setFooter: () => {},
			setEditorComponent: () => {},
			theme: { fg: (_c, t) => t, bold: (t) => t },
			input: async () => undefined,
		},
		sessionManager: { getBranch: () => branch },
	};
	await handlers.get("session_start")({ type: "session_start", reason: "startup" }, ctx);
	await handlers.get("cmd:steward")("start 看看仓库", ctx);
	assert(messages.at(-1) === "[from user]\n看看仓库", "首条任务需要标注来自用户");
	const input = { source: "interactive", text: "补充一个约束" };
	const transformed = await handlers.get("input")(input, ctx);
	assert(transformed?.action === "transform" && transformed.text === "[from user]\n补充一个约束", "给 boss 的交互输入需要标注用户身份");
	assert(await handlers.get("input")({ ...input, source: "extension" }, ctx) === undefined, "内部回执应保留原有发送者");
	assert(await handlers.get("input")({ ...input, text: "/skill:pony" }, ctx) === undefined, "Pi 仍应展开原生技能命令");
	assert(branch.at(-1)?.data.task === "看看仓库", "接到新任务后应保存任务标题");
	const beforePlanBranch = [...branch];
	// 1. bash：pi 的真形状是 `input` → 沙箱可用时改写成沙箱命令；无沙箱环境退回严格白名单（只读放行、写命令被拦）。
	const { sandboxAvailable } = await load("workflow/readonly.js");
	const hasSandbox = sandboxAvailable(dir);
	const bash = { type: "tool_call", toolName: "bash", toolCallId: "c1", input: { command: "git log --oneline -1" } };
	const bashResult = await toolCall(bash);
	assert(!bashResult?.block, `草案期只读 git log 不该被拦：${JSON.stringify(bashResult)}`);
	if (hasSandbox) {
		assert(
			typeof bash.input.command === "string" && /bwrap .*-- (?:[^\s]*\/)?(?:bash|sh) -c/.test(bash.input.command),
			`命令应被改写成沙箱版本：${bash.input.command}`,
		);
		assert(bash.input.command.includes("git log --oneline -1"), "原命令必须完整留在沙箱参数里");
	} else {
		assert(bash.input.command === "git log --oneline -1", `无沙箱降级白名单时只读命令应原样放行：${bash.input.command}`);
		const writeBash = { type: "tool_call", toolName: "bash", toolCallId: "c1-write", input: { command: "touch PWNED_draft" } };
		assert((await toolCall(writeBash))?.block === true, "无沙箱降级白名单时写命令必须被真钩子拦下");
	}
	// 2. 写命令也放行（沙箱里写不动），但 `write` 工具本身被拦。
	const write = { type: "tool_call", toolName: "write", toolCallId: "c2", input: { path: "a.ts", content: "x" } };
	assert((await toolCall(write))?.block === true, "草案期 write 应当被拦");
	const edit = { type: "tool_call", toolName: "edit", toolCallId: "c3", input: { file_path: "a.ts", oldText: "x", newText: "y" } };
	assert((await toolCall(edit))?.block === true, "草案期 edit 应当被拦（file_path 也要认得）");
	// 3. Boss 在空团队下调用 create_task(target="boss") 与 plan 零弹窗立项自驱，但未完成首批雇佣前 write 仍被拦。
	ctx.hasUI = true;
	const paths = stewardPaths(dir);
	const createTaskHook = handlers.get("tool:create_task");
	const planHook = handlers.get("tool:plan");
	assert(createTaskHook && planHook && !handlers.has("tool:propose_plan"), "扩展应注册 create_task 与 plan，不再注册 propose_plan");
	const rootCreated = await createTaskHook.execute("root-1", { target: "boss", goal: "看仓库并组队" }, undefined, undefined, ctx);
	assert(!rootCreated.isError && rootCreated.details?.target === "boss", `空团队应允许 Boss 自建根单：${JSON.stringify(rootCreated)}`);
	const planned = await planHook.execute(
		"p1",
		{ steps: [{ title: "调研仓库", status: "done" }, { title: "招募阿岩", status: "in_progress" }] },
		undefined,
		undefined,
		ctx,
	);
	assert(!planned.isError && planned.details?.status === "updated", `plan 应零弹窗直接成功：${JSON.stringify(planned)}`);
	const beforeHire = { type: "tool_call", toolName: "write", toolCallId: "c4", input: { path: "b.ts", content: "y" } };
	const gated = await toolCall(beforeHire);
	assert(gated?.block === true, "首批还没入册时 write 应当仍然被拦");
	assert(/组队|首批|hire/.test(gated.reason ?? ""), `拦截要引导调 hire 组队：${gated.reason}`);
	// 4. 首批申请获批入册 → 放行，且后续新任务不再触发写拦截。
	const hireTool = handlers.get("tool:hire");
	assert(hireTool, "扩展应当注册 hire 工具");
	let opened = 0;
	ctx.ui.select = async (title, choices, options) => {
		opened++;
		assert(title.includes("阿岩") && title.includes("雇佣审批"), `弹窗应显示待批成员：${title}`);
		assert(options?.timeout === undefined, "雇佣审批不设超时");
		assert(JSON.parse(readFileSync(paths.approval, "utf8")).status === "pending", "先保存申请再弹窗");
		assert(!loadTeam(paths).members.w1, "用户决定前不能入册");
		return choices[0];
	};
	const hired = await hireTool.execute(
		"h1",
		{ members: [{ name: "w1", codename: "阿岩", role: "worker", department: "docs" }] },
		undefined,
		undefined,
		ctx,
	);
	assert(opened === 1 && hired.details?.status === "admitted", "hire 应自动弹窗并返回用户通过后的结果");
	const theme = { fg: (_color, text) => text };
	const renderContext = { outputPad: 0 };
	const summary = hireTool.renderResult(hired, { expanded: false }, theme, renderContext).render(80).join("\n");
	assert(summary.includes("已入册") && summary.includes("阿岩"), `雇佣摘要应显示结果和成员：${summary}`);
	const { createCreateTaskTool } = await load("tools/boss/create-task.js");
	const createTask = createCreateTaskTool(() => ({
		blockedByDraft: () => undefined,
		codenameOf: () => "阿岩",
		createTask: async () => ({ taskId: "task-preview", target: "w1", reportPath: "reports/task-preview.md", reply: "" }),
	}));
	const dispatched = await createTask.execute("t1", { target: "w1", goal: "看仓库" });
	const collapsed = createTask.renderResult(dispatched, { expanded: false }, theme, renderContext).render(80).join("\n");
	const expanded = createTask.renderResult(dispatched, { expanded: true }, theme, renderContext).render(80).join("\n");
	assert(collapsed.includes("阿岩 · task-preview") && !collapsed.includes("reports/"), "派活摘要应保留员工和任务编号");
	assert(expanded.includes("reports/task-preview.md"), "展开派活结果后应显示报告路径");
	assert(JSON.parse(readFileSync(paths.approval, "utf8")).status === "approved", "批准与入册一起对外可见");
	const after = { type: "tool_call", toolName: "write", toolCallId: "c5", input: { path: "b.ts", content: "y" } };
	assert(!(await toolCall(after))?.block, "首批入册之后不该再拦 write");
	void beforePlanBranch;
	await handlers.get("cmd:steward")("start 下一项任务", ctx);
	assert(branch.at(-1).data.task === "下一项任务", "新任务应记录自己的标题");
	await handlers.get("session_shutdown")({ type: "session_shutdown" }, ctx);
	await handlers.get("session_start")({ type: "session_start", reason: "startup" }, ctx);
	await handlers.get("cmd:steward")("attach", ctx);
	assert(!(await toolCall(after))?.block, "已有团队重启后继续复用，无需再走立项计划弹窗或拦截");
	ctx.ui.select = async (_title, choices) => {
		opened++;
		return choices[1];
	};
	await handlers.get("cmd:steward")("hire w2:小满 --部门 docs", ctx);
	assert(opened === 1 && loadTeam(paths).members.w2, "已有团队扩至 2 人应直接入册，不再弹窗");
	const largerBatch = Array.from({ length: 8 }, (_, i) => `w${i + 3}`).join(" ");
	await handlers.get("cmd:steward")(`hire ${largerBatch} --部门 docs`, ctx);
	assert(opened === 2 && !loadTeam(paths).members.w3, "扩至 10 人的手动申请应弹窗且允许拒绝");
	const rejected = JSON.parse(readFileSync(paths.approval, "utf8"));
	assert(rejected.status === "rejected" && rejected.decidedBy === "user", "明确拒绝应保存用户决定");
	const finishTaskTool = handlers.get("tool:finish_task");
	assert(finishTaskTool && !handlers.has("tool:finish"), "扩展统一用 finish_task 收口，不再注册 finish 工具");
	handlers.get("session_shutdown")?.({ type: "session_shutdown" }, ctx);
	rmSync(dir, { recursive: true, force: true });
});

/**
 * 起一个装着真扩展的假 pi，只为了用 `cmd:steward` 驱动 hire 子命令（跟随 plan-gate 既有驱动方式）。
 */
async function hireHarness(tag) {
	const { default: install } = await load("extension/steward.js");
	const handlers = new Map();
	const heard = [];
	const fakePi = {
		on: (name, fn) => handlers.set(name, fn),
		registerCommand: (name, def) => handlers.set(`cmd:${name}`, def.handler),
		registerTool: (def) => handlers.set(`tool:${def.name}`, def),
		appendEntry: () => {},
		sendMessage: () => {},
		sendUserMessage: () => {},
	};
	install(fakePi);
	const { dir, paths } = freshProject(tag);
	// 预置一个直属部长：团队非空时「招完仍小于 10 人」免审批（第一批空团队必审批，会把用例卡在弹窗上）。
	const baseTeam = loadTeam(paths);
	const w0 = { name: "w0", codename: "沈括", role: "manager", department: "", persona: "", createdAt: new Date().toISOString() };
	saveTeam(paths, { ...baseTeam, members: { ...baseTeam.members, w0 } });
	const ctx = {
		cwd: dir,
		hasUI: false,
		ui: {
			confirm: async () => true,
			notify: (text) => heard.push(text),
			setStatus: () => {},
			setWidget: () => {},
			setFooter: () => {},
			setEditorComponent: () => {},
			theme: { fg: (_c, t) => t, bold: (t) => t },
			input: async () => undefined,
			select: async (_title, choices) => choices[0],
		},
		sessionManager: { getBranch: () => [] },
	};
	await handlers.get("session_start")({ type: "session_start", reason: "startup" }, ctx);
	// 真 runtime 的招人调用必须能被观测：参数层应当拦住，绝不能让 runtime.hire 落地（它会写花名册/建部门）。
	// 直接打补丁到原型上，install(fakePi) 内部 new 出来的 runtime 与本文件是同一个类对象。
	const hires = [];
	const originalHire = StewardRuntime.prototype.hire;
	// 必须原样转发全部实参：`hire(inputs, applicant)` 的第二参丢了会绕开主管授权校验。
	StewardRuntime.prototype.hire = function (...args) {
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
	/** 一次被拒的 hire：`runtime.hire` 零调用 + 花名册成员与部门集合零变化（不只看 parse 抛没抛）。 */
	const assertNoWrite = (where, before = baseline) => {
		assert(hires.length === 0, `${where}：参数层被拒时不得调用 runtime.hire（实际 ${hires.length} 次：${hires.join(" | ")}）`);
		const now = counts();
		assert(now.members.join(",") === before.members.join(","), `${where}：team.json 成员不得新增/改名（${before.members.join(",")} -> ${now.members.join(",")}）`);
		assert(now.departments.join(",") === before.departments.join(","), `${where}：team.json 部门不得新增（${before.departments.join(",")} -> ${now.departments.join(",")}）`);
	};
	const hire = (args) => {
		hires.length = 0;
		return handlers.get("cmd:steward")(`hire ${args}`, ctx);
	};
	const members = () => Object.keys(loadTeam(paths).members);
	const cleanup = () => {
		StewardRuntime.prototype.hire = originalHire;
		rmSync(dir, { recursive: true, force: true });
	};
	return { hire, members, heard, paths, counts, baseline, hires, assertNoWrite, cleanup };
}

await check("hire 参数：`--部门 AI Infra` 不得把 `Infra` 静默招成幽灵成员（宋禾 P1）", async () => {
	const h = await hireHarness("hire-dept-space");
	await h.hire("w1:阿岩 --部门 AI Infra");
	const last = h.heard.at(-1) ?? "";
	assert(last.includes("空格"), `多词部门名要给出可操作的提示：${last}`);
	assert(last.includes('--部门 "'), `提示要说明无歧义的写法（引号形式）：${last}`);
	const after = h.members();
	assert(!after.includes("Infra"), `花名册不得出现幽灵成员 Infra：${after.join(",") || "(空)"}`);
	assert(!readFileSync(h.paths.team, "utf8").includes("Infra"), "team.json 里也不许有 Infra");
	assert(after.length === 1 && after[0] === "w0", `被拒绝的参数不招任何人：${after.join(",") || "(空)"}`);
	assert(readFileSync(h.paths.team, "utf8").includes("沈括"), "预置部长必须还在");
	h.cleanup();
});

await check("hire 参数：`--dept docs extra` 不得把 `extra` 静默招成幽灵成员", async () => {
	const h = await hireHarness("hire-dept-extra");
	await h.hire("w2:小满 --dept docs extra");
	const last = h.heard.at(-1) ?? "";
	assert(last.includes("空格") && last.includes('--dept "'), `--dept 多词同样要报错并给出写法：${last}`);
	const after = h.members();
	assert(!after.includes("extra"), `花名册不得出现幽灵成员 extra：${after.join(",") || "(空)"}`);
	assert(after.length === 1 && after[0] === "w0", `被拒绝的参数不招任何人：${after.join(",") || "(空)"}`);
	h.cleanup();
});

await check("hire 参数：`--部门=docs` 与引号形式把整段名字解析成部门名", async () => {
	const h = await hireHarness("hire-dept-inline");
	await h.hire("w3:阿澈 --部门=docs");
	assert(h.members().includes("w3"), `等号形式应当招成功：${h.heard.at(-1)}`);
	const w3 = loadTeam(h.paths).members.w3;
	assert(w3?.department === "docs", `等号形式应解析成 docs：${w3?.department}`);
	assert(!h.members().includes("--部门=docs"), `不得出现 --部门=docs 这类怪名：${h.members().join(",")}`);
	await h.hire('w4:阿黎 --部门 "AI Infra"');
	const w4 = loadTeam(h.paths).members.w4;
	assert(w4?.department === "AI Infra", `引号形式应把空格保留在部门名里：${w4?.department}`);
	assert(!h.members().includes("Infra"), `引号形式同样不许拆出 Infra：${h.members().join(",")}`);
	h.cleanup();
});

await check("hire 参数：`--部门 \"\"` 与 `--部门 \"   \"` 空引号必须报错且花名册零新增", async () => {
	const h = await hireHarness("hire-dept-empty-quote");
	await h.hire('w1:阿岩 --部门 ""');
	const empty = h.heard.at(-1) ?? "";
	assert(empty.includes("只有空白") && empty.includes("不能是空的"), `空引号要明确报「引号里只有空白」：${empty}`);
	assert(h.members().length === 1 && h.members()[0] === "w0", `空引号不得招人：${h.members().join(",")}`);
	await h.hire('w2:小满 --部门 "   "');
	const blank = h.heard.at(-1) ?? "";
	assert(blank.includes("只有空白"), `全空白引号同样要报空：${blank}`);
	assert(h.members().length === 1, `全空白引号不得招人：${h.members().join(",")}`);
	await h.hire("w3:阿澈 --dept=");
	const eqEmpty = h.heard.at(-1) ?? "";
	assert(eqEmpty.includes("等号后面要写部门名"), `等号后空值要报缺值：${eqEmpty}`);
	assert(h.members().length === 1, `等号空值不得招人：${h.members().join(",")}`);
	h.cleanup();
});

await check("hire 参数：三种重复指定（裸写 / 跨别名 / 等号+裸写）报错且 runtime.hire 零调用、team.json 零新增", async () => {
	const h = await hireHarness("hire-dept-dup");
	await h.hire("w1:阿岩 --部门 docs --部门 AI");
	assert((h.heard.at(-1) ?? "").includes("只能指定一次"), `裸写重复要报错：${h.heard.at(-1)}`);
	h.assertNoWrite("裸写重复");
	await h.hire("w2:小满 --dept docs --部门 AI");
	assert((h.heard.at(-1) ?? "").includes("只能指定一次"), `跨别名重复要报错：${h.heard.at(-1)}`);
	h.assertNoWrite("跨别名重复");
	await h.hire("w3:阿澈 --部门=docs --部门 AI");
	assert((h.heard.at(-1) ?? "").includes("只能指定一次"), `等号+裸写重复要报错：${h.heard.at(-1)}`);
	h.assertNoWrite("等号+裸写重复");
	assert(h.members().length === 1, `重复指定不得招人：${h.members().join(",")}`);
	// 空部门名不得被误判成「已设置过」：先 `--部门 ""` 报空，再单独指定一次应当正常招人。
	await h.hire('w4:阿黎 --部门 "AI Infra"');
	const w4 = loadTeam(h.paths).members.w4;
	assert(w4?.department === "AI Infra", `只指定一次应招成功：${h.heard.at(-1)}`);
	h.cleanup();
});

await check("hire 参数：七种非法写法（缺值/空引号/选项当值/重复）全部拒绝且 runtime.hire 零调用、team.json 零新增", async () => {
	const h = await hireHarness("hire-dept-zero-write");
	const cases = [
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
		assert(last.includes(expectText), `${label} 的报错文案要含「${expectText}」：${last}`);
		h.assertNoWrite(label);
		assert(h.members().length === 1, `${label} 不得招人：${h.members().join(",")}`);
	}
	h.cleanup();
});

await check("hire 参数：等号形式（`--部门=docs w1:阿岩`）不得把后面的游离词当成员，裸写同样报歧义", async () => {
	const h = await hireHarness("hire-dept-bounded");
	// 合法：成员写在 --部门 之前（等号形式省掉一跳，但语义与裸写一致）。
	await h.hire("w1:阿岩 --部门=docs");
	assert(h.members().includes("w1"), `等号形式应当招成功：${h.heard.at(-1)}`);
	assert(loadTeam(h.paths).members.w1?.department === "docs", `等号形式部门名应为 docs：${loadTeam(h.paths).members.w1?.department}`);
	// 等号形式不是边界凭证：`--部门=docs w2:小满` 里 w2 归属未知，必须报错且零写入（P1 幽灵成员同类）。
	const beforeInline = h.counts();
	await h.hire("w2:小满 --部门=docs w3:阿黎");
	const inlineTrail = h.heard.at(-1) ?? "";
	assert(inlineTrail.includes("空格") && inlineTrail.includes("引号"), `等号形式后的游离词要报歧义并给写法：${inlineTrail}`);
	h.assertNoWrite("等号形式后跟成员", beforeInline);
	assert(!h.members().includes("w2") && !h.members().includes("w3"), `等号形式被拒不得招人：${h.members().join(",")}`);
	// 裸写没有边界，同样报歧义并给写法（且账本零新增）。
	const before = h.counts();
	await h.hire("w4:阿澈 --部门 docs w5:阿黎");
	const bare = h.heard.at(-1) ?? "";
	assert(bare.includes("空格") && bare.includes('--部门 "'), `裸写多词要报歧义并给写法：${bare}`);
	h.assertNoWrite("裸写多词", before);
	assert(!h.members().includes("w4") && !h.members().includes("w5"), `裸写被拒不得招人：${h.members().join(",")}`);
	// 引号形式仍是唯一能带空格的合法写法（成员在前）。
	await h.hire('w6:阿澜 --部门="AI Infra"');
	const w6 = loadTeam(h.paths).members.w6;
	assert(w6?.department === "AI Infra", `等号+引号形式应把空格保留在部门名里：${w6?.department}`);
	assert(!h.members().includes("Infra"), `等号+引号形式不许拆出 Infra：${h.members().join(",")}`);
	// 别名、无部门两种合法写法不得被这次收窄误伤。
	await h.hire("w7:阿漠 --dept=docs");
	assert(loadTeam(h.paths).members.w7?.department === "docs", `--dept= 别名应当继续可用：${loadTeam(h.paths).members.w7?.department}`);
	await h.hire("w8:阿洞");
	assert(loadTeam(h.paths).members.w8?.department === "", `不写部门的成员应当继续可用：${JSON.stringify(loadTeam(h.paths).members.w8?.department)}`);
	h.cleanup();
});

await check("hire 参数：等号形式的游离词（`--部门=AI Infra` / `--部门=docs extra`）不得招成幽灵成员（真扩展零写入）", async () => {
	const h = await hireHarness("hire-dept-inline-trail");
	// 宋禾 P1 原案：`--部门=AI Infra` 会把 `Infra` 招成成员并挂上部门 "AI"。
	const beforeSpace = h.counts();
	await h.hire("w1:阿岩 --部门=AI Infra");
	const space = h.heard.at(-1) ?? "";
	assert(space.includes("空格") && space.includes("引号"), `等号+空格部门名要报歧义并给引号写法：${space}`);
	h.assertNoWrite("等号 + AI Infra", beforeSpace);
	const afterSpace = h.members();
	assert(!afterSpace.includes("Infra") && !afterSpace.includes("w1"), `不得招出幽灵成员：${afterSpace.join(",")}`);
	assert(afterSpace.length === 1 && afterSpace[0] === "w0", `被拒的参数不招任何人：${afterSpace.join(",") || "(空)"}`);
	// `--部门=docs extra` 同理：`extra` 归属未知。
	const beforeExtra = h.counts();
	await h.hire("w2:小满 --部门=docs extra");
	const extra = h.heard.at(-1) ?? "";
	assert(extra.includes("空格") && extra.includes("引号"), `等号 + 游离词要报歧义：${extra}`);
	h.assertNoWrite("等号 + extra", beforeExtra);
	assert(!h.members().includes("extra") && !h.members().includes("w2"), `不得招出 extra：${h.members().join(",")}`);
	assert(!readFileSync(h.paths.team, "utf8").includes("extra"), "team.json 里也不许有 extra");
	// 引号形式必须招成功，部门名逐字节正确。
	await h.hire('w3:阿澈 --部门="AI Infra"');
	const w3 = loadTeam(h.paths).members.w3;
	assert(w3?.department === "AI Infra", `引号形式部门名必须逐字节是 AI Infra：${JSON.stringify(w3?.department)}`);
	assert(h.members().includes("w3") && !h.members().includes("Infra"), `引号形式只招 w3：${h.members().join(",")}`);
	h.cleanup();
});

await check("hire 参数：`--部门 --dept` / `--部门=--dept` 不得把另一个选项当部门名", async () => {
	const h = await hireHarness("hire-dept-opt-as-name");
	await h.hire("w1:阿岩 --部门 --dept docs");
	assert((h.heard.at(-1) ?? "").includes("不是另一个选项"), `紧跟另一个选项要报错：${h.heard.at(-1)}`);
	h.assertNoWrite("裸写后紧跟选项");
	assert(h.members().length === 1, `不得把 --dept 当部门名招人：${h.members().join(",")}`);
	await h.hire("w2:小满 --部门=--dept");
	assert((h.heard.at(-1) ?? "").includes("不是另一个选项"), `等号形式紧跟选项同样报错：${h.heard.at(-1)}`);
	h.assertNoWrite("等号后紧跟选项");
	assert(h.members().length === 1, `等号形式不得招人：${h.members().join(",")}`);
	h.cleanup();
});

await check("hire 参数：引号闭合后的游离词不得招成幽灵成员（真扩展零写入）", async () => {
	const h = await hireHarness("hire-dept-quote-trail");
	try {
		await h.hire("lead:阿宁 --部门 AI");
		assert(loadTeam(h.paths).members.lead?.department === "AI", "复现误招前须先建好 AI 部门");
		const before = h.counts();
		const roster = readFileSync(h.paths.team, "utf8");
		const cases = ['w1:阿岩 --部门 "AI" Infra', 'w1:阿岩 --部门="AI" Infra'];
		for (const label of cases) {
			await h.hire(label);
			h.assertNoWrite(`引号后游离词（${label}）`, before);
			assert(readFileSync(h.paths.team, "utf8") === roster, "被拒绝的命令不得改写花名册");
			const last = h.heard.at(-1) ?? "";
			assert(last.includes("引号后面还有"), `引号闭合后的游离词要报「引号后面还有」：${label} -> ${last}`);
			assert(last.includes("成员参数写在 --部门 之前"), `提示要说明成员写前面：${last}`);
		}
	} finally {
		h.cleanup();
	}
});

await check("hire 参数：引号形式的完整部门名仍可用（等号与裸写两条都要真招成功）", async () => {
	const h = await hireHarness("hire-dept-quote-ok");
	await h.hire('w1:阿岩 --部门="AI Infra"');
	const w1 = loadTeam(h.paths).members.w1;
	assert(h.members().includes("w1"), `等号+引号形式应当招成功：${h.heard.at(-1)}`);
	assert(w1?.department === "AI Infra", `等号+引号部门名必须逐字节是 AI Infra：${JSON.stringify(w1?.department)}`);
	await h.hire('w2:小满 --部门 "AI Infra"');
	const w2 = loadTeam(h.paths).members.w2;
	assert(h.members().includes("w2"), `裸写+引号形式应当招成功：${h.heard.at(-1)}`);
	assert(w2?.department === "AI Infra", `裸写+引号部门名必须逐字节是 AI Infra：${JSON.stringify(w2?.department)}`);
	assert(!h.members().includes("Infra"), `引号形式不许拆出 Infra：${h.members().join(",")}`);
	h.cleanup();
});

await check("注入：已自建根任务的空团队仍需调 hire 组队", async () => {
	const { dir } = freshProject("plan-empty-team");
	const runtime = new StewardRuntime({ cwd: dir, confirm: async () => true, deliverToBoss: () => {} });
	await runtime.createTask("boss", "把 README 的错字改了");
	const state = runtime.stewardState()?.state ?? "";
	assert(state.includes("hire") && state.includes("首批"), `空团队应引导调 hire 组队：${state}`);
	assert(!state.includes("直调 finish"), `空团队不应被提示直接收尾：${state}`);
	runtime.stop();
});

await check("已有团队：boss 自建根任务后零弹窗执行，不再触发空团队写门禁", async () => {
	const { dir, paths, team } = freshProject("gate-selfedit");
	hireMembers(team, paths, [{ name: "w1", codename: "阿岩", role: "worker", department: "docs" }]);
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, confirm: async () => true, deliverToBoss: () => {} });
	assert(runtime.shouldWarnSelfEdit(), "未建根任务时改文件仍应记录无单自改");
	const rootTask = await runtime.createTask("boss", "修 README 的错字");
	runtime.updatePlan("boss", {
		steps: [
			{ title: "定位错字", status: "done" },
			{ title: "改 README", status: "in_progress" },
		],
	});
	const state = runtime.stewardState()?.state ?? "";
	assert(
		state.includes("team=1 tasks=1") && state.includes("[TASKS active=1]") && !state.includes("[NOW]"),
		`已组队且有根单常态下应呈现干净状态块且不再重复注入 [NOW]：${state}`,
	);
	assert(!state.includes("首次雇佣审批"), `已有团队无需重复雇佣：${state}`);
	assert(!runtime.shouldWarnSelfEdit(), "已立根任务后自干不该再亮 selfEdit 警示");
	await runtime.finishTask("boss", rootTask.taskId, { outcome: "done" });
	// 新任务对已有团队不再弹确认框或锁写权限。
	runtime.setTask("再改一处");
	assert(runtime.blockedFromEditing() === undefined, "已有团队开启新任务全程零草案锁");
	runtime.stop();
});

/**
 * 部门命令的夹具：真 `runStewardCommand` + 真 runtime + 真花名册。
 *
 * 与 `hireHarness` 的差别只有一个：「成员命令真的写盘」正是本组用例要断言的东西，
 * 所以这里不打补丁、不假 runtime —— 只看花名册/召回池有没有如实变化。
 */
async function deptHarness(tag, seed = {}) {
	const { runStewardCommand } = await load("extension/steward.js");
	const { dir, paths } = freshProject(tag);
	const base = loadTeam(paths);
	const stamp = new Date().toISOString();
	const mk = (name, codename, role, department) => ({ name, codename, role, department, persona: "", createdAt: stamp });
	const department = seed.department ?? "";
	const members = { w0: mk("w0", "沈括", "manager", department) };
	const departments = [];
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
	const heard = [];
	const ui = { attach() {}, enter() {}, exit() {}, refresh() {} };
	const ctx = {
		cwd: dir,
		hasUI: false,
		ui: { confirm: async () => true, notify: (text) => heard.push(text) },
		sessionManager: { getBranch: () => [] },
	};
	const run = async (args) => {
		heard.length = 0;
		await runStewardCommand(args, { runtime, ui, ctx });
		return heard.at(-1) ?? "";
	};
	/** 一次命令留下的现场：部门名、各部门成员、在岗成员、召回池（逐项拼成可比较的字符串）。 */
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

await check("dept 参数：引号形式的含空格部门名可以暂时解散/解散（真入口，盘上如实变化）", async () => {
	// 每种写法各起一个项目：解散是不可逆的一步（再跑一次只会报「没有部门」）。
	for (const [label, args, tag] of [
		["双引号 suspend", 'dept suspend "AI Infra"', "quote"],
		["单引号 dissolve", "dept dissolve 'AI Infra'", "single"],
		["双引号 dissolve", 'dept dissolve "AI Infra"', "double"],
	]) {
		const h = await deptHarness(`dept-quote-${tag}`, { department: "AI Infra" });
		const before = h.snap();
		const msg = await h.run(args);
		assert(before !== h.snap(), `${label} 应当真的改变花名册：${args} -> ${msg}`);
		assert(/已解散「AI Infra」/.test(msg), `${label} 应当明确解散的是 AI Infra：${msg}`);
		assert(h.snap().includes("depts=[]"), `${label} 解散后不该再有部门：${h.snap()}`);
		assert(h.resumeRecallable() === 3, `${label} 三名成员都应进召回池：${h.snap()}`);
		h.cleanup();
	}
	const h = await deptHarness("dept-bare-suspend", { department: "AI Infra" });
	// 无引号：部门命令这一路第二词起是「说明」，所以它去找名为 AI 的部门（不存在）——
	// 关键是**不发起写操作**，不能把正牌部门拆开来。
	const before = h.snap();
	const bare = await h.run("dept suspend AI Infra");
	assert(before === h.snap(), `无引号写法不得改动任何人：${bare} / ${h.snap()}`);
	h.cleanup();
});

await check("dept 参数：`dept new/lead` 的引号部门名真生效，裸写多词报错且零写入", async () => {
	const created = await deptHarness("dept-new-quote");
	const msg = await created.run('dept new "AI Infra" w0');
	assert(/已建部门「AI Infra」/.test(msg), `引号形式应当建部成功：${msg}`);
	assert(loadTeam(created.paths).departments[0]?.name === "AI Infra", `部门名必须逐字节是 AI Infra：${JSON.stringify(loadTeam(created.paths).departments)}`);
	created.cleanup();
	const listed = await deptHarness("dept-lead-quote", { department: "AI Infra" });
	const lead = await listed.run('dept lead "AI Infra" d2');
	assert(/部长已换成 丁二\(d2\)/.test(lead), `引号形式应当换部长成功：${lead}`);
	assert(loadTeam(listed.paths).departments[0]?.manager === "d2", `盘上部长应变成 d2：${JSON.stringify(loadTeam(listed.paths).departments)}`);
	listed.cleanup();
	// 裸写多词对 new/lead 是歧义（`Infra` 归属未知），必须报错并给引号写法，且零写入。
	for (const [label, args] of [
		["new 裸写多词", "dept new AI Infra w0"],
		["lead 裸写多词", "dept lead AI Infra d2"],
	]) {
		const h = await deptHarness(`dept-bare-${label}`, { department: "AI Infra" });
		const before = h.snap();
		const msg = await h.run(args);
		assert(before === h.snap(), `${label} 不得改动花名册：${msg} / ${h.snap()}`);
		assert(msg.includes("引号"), `${label} 要说明带空格的部门名需用引号：${msg}`);
		assert(msg.includes("用法：/steward dept"), `${label} 要给出用法：${msg}`);
		h.cleanup();
	}
});

await check("dept 参数：recall --dept 六种写法（分隔/等号 × 单双引号 × 中英别名）都能召回", async () => {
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
		const msg = await h.run(args);
		assert(before !== h.snap(), `${label} 应当真的召回：${args} -> ${msg}`);
		assert(/已召回/.test(msg), `${label} 回执应当说已召回：${msg}`);
		assert(h.snap().includes("members=[d1,d2,w0]"), `${label} 三名成员都应回到在岗：${h.snap()}`);
		h.cleanup();
	}
	// 连续多空格：`parseStewardCommand` 已按空白折叠，落盘为 `AI␠␠Infra` 的部门名**无法**用任何裸写寻址。
	// 这是既有分层（先折叠再解析）留下的限制，如实记录：可召回的是落盘单空格的那种。
	const spaced = await deptHarness("dept-recall-dblspace", { department: "AI  Infra" });
	await spaced.runtime.suspendDepartment("AI  Infra");
	const miss = await spaced.run('recall --dept="AI  Infra"');
	assert(/没有可召回/.test(miss), `引号里的连续空格同样被折叠，只能如实报找不到：${miss}`);
	assert(spaced.snap().includes("recalls=") && spaced.resumeRecallable() === 3, `找不到不得动召回池：${spaced.snap()}`);
	spaced.cleanup();
});

await check("dept 参数：原有可用写法不回归（裸多词成员召回、单词部门名、suspend 多词说明）", async () => {
	// ① 裸多词成员召回：整段 restText 仍是 target（历史语义）。
	const member = await deptHarness("dept-recall-bare", { department: "AI Infra" });
	await member.runtime.suspendDepartment("AI Infra");
	const beforeMember = member.snap();
	const recall = await member.run("recall 丁一");
	assert(beforeMember !== member.snap(), `裸写成员召回应当成功：${recall}`);
	assert(recall.includes("丁一"), `回执要点名召回的成员：${recall}`);
	assert(member.snap().includes("members=[d1]"), `丁一应单独回到在岗：${member.snap()}`);
	assert(member.resumeRecallable() === 2, `其余两人仍在召回池：${member.snap()}`);
	member.cleanup();
	// ② 单词部门名：裸写与引号都照旧可用（各起一个项目，解散不可逆）。
	for (const [label, args, tag] of [
		["裸写", "dept suspend docs", "bare"],
		["引号", 'dept suspend "docs"', "quoted"],
	]) {
		const h = await deptHarness(`dept-single-${tag}`, { department: "docs" });
		const before = h.snap();
		const msg = await h.run(args);
		assert(before !== h.snap(), `单词部门${label}仍应可用：${args} -> ${msg}`);
		assert(/已解散「docs」/.test(msg), `单词部门${label}回执应点名 docs：${msg}`);
		h.cleanup();
	}
	// ③ suspend 的说明：引号部门名后面剩余的词整段当说明。
	const noteH = await deptHarness("dept-suspend-note", { department: "AI Infra" });
	const noteBefore = noteH.snap();
	const noteMsg = await noteH.run('dept suspend "AI Infra" 交接给二组 明天继续');
	assert(/已解散「AI Infra」/.test(noteMsg), `带说明也要能解散：${noteMsg}`);
	assert(noteBefore !== noteH.snap(), `带说明的解散应当真的落盘：${noteMsg}`);
	const archive = (loadTeam(noteH.paths).recalls ?? []).length;
	assert(archive === 3, `带说明同样进召回池：${noteH.snap()}`);
	noteH.cleanup();
});

await check("dept 参数：引号没闭合/空引号/缺值一律报错且零写入，不发起任何写操作", async () => {
	const cases = [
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
	for (const [label, args, expect] of cases) {
		const h = await deptHarness(`dept-bad-${label}`, { department: "AI Infra" });
		await h.runtime.suspendDepartment("AI Infra");
		const before = h.snap();
		const msg = await h.run(args);
		assert(before === h.snap(), `${label} 不得改动花名册/召回池：${msg} / ${h.snap()}`);
		assert(msg.includes(expect), `${label} 的报错要含「${expect}」：${msg}`);
		assert(msg.includes("用法：/steward"), `${label} 要给出合法用法：${msg}`);
		// 未闭合的引号绝不能把后半截名字当部门名去查，更不能带着引号发起写操作。
		assert(!msg.includes("已解散") && !msg.includes("已召回"), `${label} 不得报成功：${msg}`);
		h.cleanup();
	}
	// 引号后面还有游离词：对 suspend 是说明（合法），对 recall 是歧义（报错）。
	const trail = await deptHarness("dept-recall-trail", { department: "AI Infra" });
	await trail.runtime.suspendDepartment("AI Infra");
	const trailBefore = trail.snap();
	const trailMsg = await trail.run('recall --dept "AI Infra" extra');
	assert(trailBefore === trail.snap(), `引号后游离词不得触发召回：${trailMsg}`);
	assert(trailMsg.includes("引号后面还有"), `引号后游离词要明确报出来：${trailMsg}`);
	trail.cleanup();
});

await check("P1 回归：readonly.ts 拦 ANSI-C/花括号/参数展开与粘连短参，放行合法 git/pnpm 选项与 grep -i；首建期白名单拦非 mcp__* 第三方写工具", async () => {
	const { isReadOnlyCommand } = await load("workflow/readonly.js");
	const { draftToolGate } = await load("extension/steward.js");

	// 1) 绕过形态必须全部拦截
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
		assert(!isReadOnlyCommand(cmd), `必须拦截绕过命令：${cmd}`);
	}

	// 2) 合法高频只读调研命令必须放行（消除误拦）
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
		assert(isReadOnlyCommand(cmd), `合法只读命令不应误拦：${cmd}`);
	}

	// 3) Boss 空团队首建期：严格白名单拦截所有非白名单第三方工具（不限于 mcp__*），同时放行白名单只读与 Steward 工具
	const blocked = "空团队首建期：请先组建团队。";
	for (const thirdParty of ["apply_patch", "github_push", "db_execute", "custom_write_file", "mcp__linear__create_issue"]) {
		const res = draftToolGate({ toolName: thirdParty, input: {} }, { blocked });
		assert(res?.block === true && res.reason.includes(thirdParty), `首建期必须拦截第三方工具 ${thirdParty}：${JSON.stringify(res)}`);
		assert(!draftToolGate({ toolName: thirdParty, input: {} }, { blocked: undefined }), `入册后应放行第三方工具 ${thirdParty}`);
	}
	for (const allowedTool of ["read", "grep", "find", "ls", "codemode", "create_task", "plan", "hire", "get_task", "compress"]) {
		assert(!draftToolGate({ toolName: allowedTool, input: {} }, { blocked }), `首建期白名单应放行 ${allowedTool}`);
	}
});
