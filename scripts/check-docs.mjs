/**
 * 文档断言：README / docs 里那些「用文字承诺」的东西，得有机器看着。
 *
 * 为什么需要它：报告里 L1（README 版本号/审批描述/e2e 条数跟代码对不上）和
 * H1（reviewer/manager 的「只读」其实是约定，有 bash 就能绕）都只能靠文档结案。
 * 靠人记着改文档是不成立的，所以这里用字符串断言把它们钉住：
 *
 *   pnpm check:docs              # 默认精简输出（仅汇总与失败明细）
 *   pnpm check:docs -- --verbose # 展开逐条 PASS 明细（也可用 -v 或 PI_UNIT_VERBOSE=1）
 *
 * 断言失败 = 文档与代码不一致，直接退出码 1（可接进 CI 或收尾门禁）。
 */

import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const read = (file) => readFileSync(join(root, file), "utf8");
const readRuntimeBundle = () => [
	"src/workflow/runtime.ts",
	"src/workflow/runtime-types.ts",
	"src/workflow/runtime-roster.ts",
	"src/workflow/runtime-delivery.ts",
	"src/workflow/runtime-tasks.ts",
].map(read).join("\n");
// 单轨：旧 runner（`scripts/unit.mjs` + `scripts/unit/`）已在 Phase 4 退役，用例全部在 `test/**/*.test.ts`。
const listTestFiles = (dir, prefix = "test") =>
	readdirSync(join(root, dir), { withFileTypes: true }).flatMap((entry) => {
		const rel = `${prefix}/${entry.name}`;
		if (entry.isDirectory()) return listTestFiles(`${dir}/${entry.name}`, rel);
		return entry.isFile() && entry.name.endsWith(".test.ts") ? [rel] : [];
	});
const testScripts = listTestFiles("test");
/**
 * 旧域退出清单：迁到 `test/` 的域必须删掉旧 `.mjs`，且新文件逐条保留原用例名，
 * 防止迁移时悄悄丢用例或改名。
 *
 * 注意：本清单只留一条 Phase 0 样例守卫（`authz`，6 条），证明「用例名逐条保留、条数对得上」这条口径
 * 没被后人放松；旧 runner 路径已删由下面的「必须不存在」断言统一兜住，全量条数由 `test/` 下的 Vitest 用例
 * 与门禁表基线对账，勿向这里堆全量清单（会撞冲突）。
 */
const migratedDomains = [
	{
		file: "test/team/authz.test.ts",
		cases: [
			"H2：主管不能解雇别的部门的人（越权被拒）",
			"H2：主管不能给越权部门的人写交接笔记",
			"H2：主管往别的部门招人被拒，往自己部门招人放行",
			"H2：worker 没有管理权限，被解雇的发起者一律被拒",
			"H2：主管不能开除自己或别的主管",
			"授权：只接受现任主管的普通成员招聘，批准前复核申请人",
		],
	},
];

const cliArgs = process.argv.slice(2);
if (cliArgs.includes("-h") || cliArgs.includes("--help")) {
	console.log(`用法: pnpm check:docs [-- <选项>]

选项:
  -v, --verbose        展开逐条 PASS 明细（等价于 PI_UNIT_VERBOSE=1）
  -h, --help           显示帮助信息

说明:
  校验 README.md、docs/ 与源码契约是否一致；任一项失败返回退出码 1。`);
	process.exit(0);
}
const verbose = cliArgs.includes("--verbose") || cliArgs.includes("-v") || process.env.PI_UNIT_VERBOSE === "1";

let passed = 0;
let failed = 0;
const check = (name, fn) => {
	try {
		fn();
		passed++;
		if (verbose) console.log(`PASS  ${name}`);
	} catch (error) {
		failed++;
		console.log(`FAIL  ${name}: ${error.message}`);
	}
};

const assert = (cond, message) => {
	if (!cond) throw new Error(message);
};

const readme = read("README.md");
const design = read("docs/DESIGN.md");
const pkg = JSON.parse(read("package.json"));
const index = read("src/extension/steward.ts");

// H1 / L1：只读是约定不是沙箱，必须写清楚，并列出后果与建议。
check("H1：README 写明「只读是约定，不是沙箱」并列出后果", () => {
	assert(
		/read-only is a convention, not a sandbox/i.test(readme),
		"README 缺少「只读是约定，不是沙箱」这一节（reviewer/manager 有 bash，只读不强制）",
	);
	for (const word of ["Consequence one", "Consequence two", "Recommendation"]) {
		assert(readme.includes(word), `README 的只读风险说明缺少「${word}」`);
	}
	assert(/already accepted risk/i.test(readme), "README 要标明这是已接受的风险，而不是待修项");
	// 必须点明 bash 才是那个口子，否则读者会以为工具表等于权限表。
	assert(
		/front.*bash|`bash`/.test(readme) && /ROLE_TOOLS/.test(readme),
		"README 要点明 bash 能绕过、以及收紧时要改 ROLE_TOOLS",
	);
});

check("H1：docs/DESIGN.md 同样写明只读是约定", () => {
	assert(design.includes("Read-only is a convention, not a sandbox"), "DESIGN.md 缺少只读风险说明");
	assert(design.includes("bash"), "DESIGN.md 的说明里要点出 bash 这个口子");
});

// H1：`/tmp` 语义不能写成「常驻可写」。`sandboxCommand()` 的 `--tmpfs /tmp` 只活在单条命令里，
// 且 cwd 落在 /tmp 下时 `covered()` 干脆不挂 tmpfs（此时 /tmp 只读）。写成「仅 /tmp 可写」会
// 让审查者跨调用在 /tmp 建夹具，下一条命令就 ENOENT。
check("H1：提示词与 DESIGN 的 /tmp 语义写明单条命令生命周期、不跨调用保留、cwd 在 /tmp 下也只读", () => {
	const texts = [
		["src/prompts/reviewer.md", read("src/prompts/reviewer.md")],
		["src/prompts/manager.md", read("src/prompts/manager.md")],
		["src/prompts/boss.md", read("src/prompts/boss.md")],
		["docs/DESIGN.md", read("docs/DESIGN.md")],
		["README.md", readme],
	];
	// 提示词与 docs/DESIGN.md 均已英文化：只接受英文口径；README 仍为中文（待 8B/8D 批次英文化）。
	// 按文件名分组而非按位置硬切：后续插文件不会把英文/中文断言错位。
	const englishDocs = ["src/prompts/reviewer.md", "src/prompts/manager.md", "src/prompts/boss.md", "docs/DESIGN.md"];
	for (const [file, text] of texts.filter(([name]) => englishDocs.includes(name))) {
		assert(
			!/only\s+`?\/tmp`?\s+(?:is|remains)\s+writable/i.test(text),
			`${file} 不能再写成「仅 /tmp 可写」（tmpfs 只活单条命令、cwd 在 /tmp 下连它也只读）`,
		);
		assert(
			/does not persist across (?:bash )?calls|no persistence across calls/i.test(text),
			`${file} 要写明 /tmp 的临时写入不跨 bash 调用保留`,
		);
	}
	for (const [file, text] of texts.filter(([name]) => !englishDocs.includes(name))) {
		assert(!/仅\s*`?\/tmp`?\s*可写/.test(text), `${file} 不能再写成「仅 /tmp 可写」（tmpfs 只活单条命令、cwd 在 /tmp 下连它也只读）`);
		assert(/不跨(?:调用|下一次)|does not (?:persist across|survive into the next) (?:bash )?call/i.test(text), `${file} 要写明 /tmp 的临时写入不跨 bash 调用保留`);
	}
	const design = read("docs/DESIGN.md");
	assert(
		(design.includes("single command") || design.includes("单条命令")) && design.includes("covered()"),
		"DESIGN must spell out the tmpfs single-command lifetime and the cwd coverage exception",
	);
});

// worktree 的 node_modules 只是「共享软链」，写入拦截靠 worktree-guard，不是文件系统级只读。
check("H1：DESIGN 的 worktree node_modules 写明共享软链 + 守卫禁写，不写成只读软链", () => {
	const design = read("docs/DESIGN.md");
	const worktreeSection = design.slice(design.indexOf("## Parallel writes and isolation"));
	assert(!/read-only symlink/i.test(worktreeSection), "DESIGN 不能把 worktree 的 node_modules 说成「只读软链」（实际是共享软链 + 守卫拦写入）");
	assert(/shared symlinks?/i.test(worktreeSection), "DESIGN 要写明 node_modules 是逐包/逐 `.bin` 的共享软链");
	assert(worktreeSection.includes("worktree-guard"), "DESIGN 要写明写入靠 worktree-guard 拦，而非文件系统只读");
});

// L1：README 版本号跟 package.json、src/extension/steward.ts 三处一致。
check("L1：README 版本号与 package.json / src/extension/steward.ts 一致", () => {
	const fromPkg = pkg.version;
	const fromIndex = (index.match(/const VERSION = "([^"]+)"/) ?? [])[1];
	assert(fromIndex === fromPkg, `src/extension/steward.ts 的 VERSION=${fromIndex}，package.json 是 ${fromPkg}`);
	const fromReadme = (readme.match(/Status: \*\*v([0-9.]+)\*\*/) ?? [])[1];
	assert(fromReadme === fromPkg, `README 写 v${fromReadme}，package.json 是 ${fromPkg}`);
});

// L1：README 里写的 e2e 断言条数必须与脚本里实际的条数一致。
check("L1：README 写的 e2e 条数与脚本一致", () => {
	const declared = (readme.match(/asserts (\d+) behaviours/) ?? [])[1];
	assert(declared !== undefined, "README 没写「asserts N behaviours」（原「然后断言 N 项」口径）");
	const e2e = read("scripts/e2e-tui.py");
	// 每条断言都用 add("…", …) 注册；数 add( 的出现次数（check 里的本地函数）。
	const actual = (e2e.match(/\n\s+add\(/g) ?? []).length;
	assert(
		Number(declared) === actual,
		`README 说 ${declared} 项，scripts/e2e-tui.py 里实际注册了 ${actual} 条 add(...)`,
	);
});

// L2：engines.node 不能低于依赖实测要求（22.19.0）。
check("L2：engines.node 不低于 22.19.0", () => {
	const engines = pkg.engines?.node;
	assert(typeof engines === "string", "package.json 缺少 engines.node");
	const [, major, minor] = engines.match(/>=\s*(\d+)\.(\d+)/) ?? [];
	assert(major !== undefined, `engines.node 格式不可解析：${engines}`);
	const tooLow = Number(major) < 22 || (Number(major) === 22 && Number(minor) < 19);
	assert(!tooLow, `engines.node 是 ${engines}，低于依赖要求的 ≥22.19.0`);
});

// H1 的对应面：文档承诺要与代码里的工具表对上，否则读者会被骗。
check("H1：文档里的角色工具表与 ROLE_TOOLS 一致（reviewer 只读含 bash，manager 同构含 write/edit/board/worktree 且带根仓守卫）", () => {
	const protocol = read("src/rack/rack-protocol.ts");
	const guard = read("src/rack/worktree-guard.ts");
	const roleLine = (role) => protocol.split("\n").find((ln) => ln.trim().startsWith(`${role}:`)) ?? "";
	assert(roleLine("reviewer").includes('"bash"'), "ROLE_TOOLS.reviewer 里没有 bash（文档说保留 bash 跑测试）");
	assert(!roleLine("reviewer").includes('"write"') && !roleLine("reviewer").includes('"edit"'), "ROLE_TOOLS.reviewer 不应包含 write/edit");
	assert(!roleLine("planner").includes('"write"') && !roleLine("planner").includes('"edit"') && !roleLine("planner").includes('"bash"'), "ROLE_TOOLS.planner 应为纯只读规划角色");
	for (const tool of ['"write"', '"edit"', '"bash"', '"board"', '"worktree"']) {
		assert(roleLine("manager").includes(tool), `ROLE_TOOLS.manager 应包含 ${tool}`);
	}
	assert(guard.includes("MANAGER_ROOT_WRITE_BLOCK_REASON"), "worktree-guard.ts 必须守卫未入部门 worktree 的 manager 禁踩 git 根主目录");
	for (const role of ["manager", "worker", "reviewer", "planner"]) {
		const line = roleLine(role);
		assert(line.includes('"get_task"'), `ROLE_TOOLS.${role} 应当包含 get_task`);
		assert(line.includes('"plan"'), `ROLE_TOOLS.${role} 应当包含 plan`);
		for (const [label, doc] of [["README", readme], ["DESIGN", design]]) {
			const row = doc.split("\n").find((ln) => new RegExp(`^\\|\\s*${role}\\b`).test(ln)) ?? "";
			assert(row.includes("get_task"), `${label} 的 ${role} 角色工具表漏了 get_task`);
			assert(row.includes("plan"), `${label} 的 ${role} 角色工具表漏了 plan`);
		}
	}
});

// M6/M7：花名册的并发语义要在文档里说明，否则「为什么还留着 revision/tombstones」没人知道。
check("M6/M7：README 说明花名册并发语义（revision / tombstones）", () => {
	for (const word of ["revision", "tombstones"]) {
		assert(readme.includes(word), `README 的 .pi/steward 布局里要提到 ${word}`);
	}
	const team = read("src/team/team.ts");
	assert(team.includes("export function mergeTeam"), "team.ts 应当有 mergeTeam（M6 的合并入口）");
	const runtime = readRuntimeBundle();
	assert(runtime.includes("[...new Set(names)]"), "runtime 的 fire 应当先对目标去重（M7）");
});

// 团队编制、计划确认、逐级回执和并行隔离的说明要与实现同步。
check("产品规则：README 与 DESIGN 写清组队、计划确认、逐级回执和并行隔离", () => {
	for (const [label, pattern] of [
		["`Task` contracts / `Plan` self-drive", /`Task`[^\n]*contracts[^\n]*`Plan`[^\n]*self-drive/i],
		["shouldWarnSelfEdit", /shouldWarnSelfEdit/],
		["并行写：每个任务一份 checkout", /Parallel writes:[^\n]*one checkout per task/i],
		["/steward worktree", /\/steward worktree/],
		["冲突保留现场", /Conflicts keep the scene/i],
	]) {
		assert(pattern.test(readme), `README 要提到「${label}」`);
	}
	for (const word of ["replyRoute", "canEscalate", "createWorktree", "needsIsolation", "removeWorktree"]) {
		assert(readme.includes(word) || read("docs/DESIGN.md").includes(word), `README 或 DESIGN 要提到「${word}」`);
	}
	const worktree = read("src/workflow/worktree.ts");
	assert(worktree.includes("export function createWorktree"), "worktree.ts must have createWorktree");
	assert(worktree.includes("export function mergeWorktree"), "worktree.ts must have mergeWorktree");
	assert(worktree.includes('"merge", "--no-ff"'), "the merge must be a real commit (--no-ff)");
	assert(readRuntimeBundle().includes("export function replyRoute"), "runtime must have replyRoute");
	// Draft-phase "read-only commands pass" is the rule docs and code break most often (an audit caught it):
	// if docs promise the bypass, the code must really have a verdict and the hook must really use it.
	const readonly = read("src/workflow/readonly.ts");
	assert(readonly.includes("export function isReadOnlyCommand"), "readonly.ts 应当有 isReadOnlyCommand");
	const steward = read("src/extension/steward.ts");
	const runtimeSrc = readRuntimeBundle();
	// 钩子的判定抽到 `draftToolGate()`（导出给单测）：必须走 shellGate，且不许出现「白名单直跑」的旁路。
	assert(/export function draftToolGate/.test(steward), "tool_call 的判定要抽成 draftToolGate() 才测得到");
	assert(/draftToolGate\(record, \{[\s\S]{0,300}shellGate: \(command\) => runtime\?\.shellGate\(command,/.test(steward), "钩子必须把 shell 交给 shellGate（沙箱）判");
	// 审计抓到过：读的是 `args`，pi 1.6 的事件字段是 `input` → 草案期所有 bash 都被拦。
	assert(/export function toolCallArgs\(record: ToolCallRecord\)/.test(steward), "事件参数要经 toolCallArgs() 读（input 优先，args 兜底）");
	assert(/const record: ToolCallRecord = event;/.test(steward), "钩子里不许用 `as` 硬转事件（字段名改了要编译不过）");
	assert(/shellGate\(command: string \| undefined, sandbox = sandboxAvailable\(this\.cwd\)\)/.test(runtimeSrc), "shellGate 签名要对得上");
	assert(!/if \(isReadOnlyCommand\(command\)\) return \{ allow: true \};\n\t\tif \(!sandbox\)/.test(runtimeSrc), "shellGate 不能把白名单当快速通道（白名单只在无沙箱时降级）");
	// 注入块示例与默认委派口径：README 与 DESIGN 都不能再写成 <team>/<next> 或旧 XML/talk 门禁。
	for (const file of ["AGENTS.md", "README.md", "docs/DESIGN.md"]) {
		assert(
			read(file).includes("默认委派") || /delegat\w*[^.]{0,80}by default/i.test(read(file)),
			`${file} 要统一写清「默认委派」原则`,
		);
	}
	assert(
		/delegate\s+by\s+default/i.test(read("src/prompts/boss.md")),
		"src/prompts/boss.md 要写清把执行工作交给下属/默认委派原则",
	);
	for (const file of ["README.md", "docs/DESIGN.md"]) {
		const text = read(file);
		for (const [rule, pattern] of [
			["a team must be built", /必须组建团队|a team must be formed|must build (?:and manage )?a team/i],
			["boss may personally execute", /boss 可以亲自执行|boss may personally/i],
		]) {
			assert(pattern.test(text), `${file} must state “${rule}”`);
		}
		assert(!/<team>/i.test(text) && !/<next>/i.test(text), `${file} 的注入块示例不能还用 <team>/<next>（代码输出的是 [TEAM]/[BOARD]/[NOW]）`);
		assert(!/composeMemberContext\(\)/.test(text), `${file} 不能再把旧 XML 去重写成现行注入机制`);
		assert(!/hire\s*\/\s*talk\s*(?:被硬拦|直接返回|同样被拦|仍然被拦)/.test(text), `${file} 草案期拦截的是 hire / create_task，不是 talk`);
		assert(/\[NOW\]/.test(text) && /\[TEAM\]/.test(text), `${file} 的注入块示例要写成代码真正的分段`);
	}
	for (const [word, pattern] of [
		["read-only commands", /只读命令|read-only commands?/i],
		["isReadOnlyCommand", /isReadOnlyCommand/],
		["shellGate", /shellGate/],
		["bwrap", /bwrap/],
	]) {
		assert(
			readme.includes(word) || pattern.test(readme) || read("docs/DESIGN.md").includes(word) || pattern.test(read("docs/DESIGN.md")),
			`docs must explain how draft-phase bash passes (${word})`,
		);
	}
	// The sandbox is the product semantics of this check: docs must state "no sandbox → strict allowlist", otherwise the degradation is invisible.
	assert(/退回严格白名单|只放行第 1 档|fall back to the strict allowlist/.test(readme), "README must state the degradation when the sandbox is unavailable");
	assert(
		/(?:退回严格白名单|只放行第 1 档)/.test(read("docs/DESIGN.md")) ||
			/falls? back to the strict[^.]{0,30}allowlist/i.test(read("docs/DESIGN.md")),
		"DESIGN must state the degradation when the sandbox is unavailable",
	);
	const design = read("docs/DESIGN.md");
	assert(!/草案确认之前，`write`\/`edit`\/`bash`\/`powershell` 一律被拦/.test(design), "DESIGN must no longer say bash is blocked outright");
	// An allowlist that can write files or run commands is no gate at all (an audit broke through sed/awk/git config).
	assert(!/["']sed["']\.?\s*,?\s*["']awk["']/.test(readonly), "readonly.ts must not treat sed / awk as read-only commands");
	// Sandbox and receipt channel semantics (docs drifted here twice, both caught by audits).
	assert(!/manager 派的回到该主管会话（`pool\.say`/.test(design), "DESIGN must no longer say manager receipts travel over pool.say (it does not start a new turn)");
	assert(design.includes("pool.insert"), "DESIGN must state that manager receipts use pool.insert (a followUp wake-up)");
	// Parallel writes: the isolated directory really has to be switched onto the member session (an audit caught a host-Map-only change).
	const hostSrc = read("src/rack/host.ts");
	assert(/await this\.send\(this\.spawnFrame\(member, "cwd", want\), [^)]*\)/.test(hostSrc), "host 要等 rack 确认 cwd 帧");
	assert(/setMemberDir\(member: string, dir: string \| undefined, worktreeLock\?: string\): Promise<void>/.test(hostSrc), "setMemberDir 要返回 promise，并把 checkout 锁一并交给 rack");
	assert(/await this\.(?:host\.)?pool\.setMemberDir\(target, isolation\.record\.path, isolation\.lockFile\)/.test(runtimeSrc), "隔离派活前要等目录换完并带上 checkout 锁");
	assert(hostSrc.includes("worktreeLock") && read("src/rack/rack.ts").includes("cmd.worktreeLock"), "rack 要自己持着 checkout 锁，前台退出也不放开");
	assert(design.includes("allowDirty"), "DESIGN 要说明并行派活会允许主目录已有改动");
});

// M4/M10：Task + Plan 解耦与查看入口必须在文档里讲明白。
check("M4/M10：README 写明「Task 契约与 Plan 自驱解耦」与「/steward plan」入口", () => {
	assert(
		/`Task`[^\n]*contracts[^\n]*`Plan`[^\n]*self-drive[^\n]*decoupled/i.test(readme),
		"README 要写明 Task 与 Plan 解耦机制",
	);
	assert(readme.includes("/steward plan"), "README 要给出 /steward plan 查看入口");
	assert(readme.includes("update_task"), "README 要说明 update_task 就地修订契约");
	assert(/zero re-anchor/i.test(readme), "README 要写明 plan 零重锚保缓存红线");
});

// M13/M9：脱敏与窄终端这两条语义也要在文档里落地。
check("M13：README 说明落盘脱敏（status 只留工具名）", () => {
	for (const [label, pattern] of [
		["currentToolName", /currentToolName/],
		["落盘脱敏", /Redaction on disk/i],
		["status/<name>.json", /status\/<name>\.json/],
	]) {
		assert(pattern.test(readme), `README 要提到 ${label}`);
	}
	assert(/write a secret into the repository/i.test(readme), "要写明为什么（密钥/用户内容会进明文文件）");
	const status = read("src/workflow/status.ts");
	assert(status.includes("export function redactStatus") || status.includes("function redactStatus"), "status.ts 应当有 redactStatus");
	assert(status.includes("export function clipDisplay") || status.includes("function clipDisplay"), "status.ts 应当有 clipDisplay（M9 与面板共用）");
});

// M12：子命令的三条语义（attach 不改标题 / delivery 用解析后的模式 / switch 认代号）
check("M12：README 写清 attach、delivery、switch 的行为", () => {
	for (const [label, pattern] of [
		["attach 不再清掉上沿任务标题", /attach no longer clears the task title/i],
		["参数写错不落半截词", /never a half-written config/i],
		["/steward switch 1", /\/steward switch 1/],
		["认代号", /codename or internal name works too/i],
		["代号重名时报错", /Duplicate codenames are an error/i],
	]) {
		assert(pattern.test(readme), `README 要提到「${label}」`);
	}
	const index = read("src/extension/steward.ts");
	assert(index.includes("export function parseStewardCommand"), "steward.ts 应当有 parseStewardCommand（子命令解析单独可测）");
	assert(index.includes("export async function runStewardCommand"), "steward.ts 应当有 runStewardCommand（生产与单测共用）");
	assert(index.includes("const want = restText.trim();"), "delivery 必须用解析后的 restText，而不是原串某个字符");
});

// M14：测试基建的口径也要写进文档，否则下次有人再「加用例忘了 await / 忘了隔离」没人知道。
// 双轨期这条钉的是旧 runner 的 context.mjs；单轨后改钉 Vitest 配置与 README 写法。
check("M14：README 写清 Vitest 单测的隔离与失败口径", () => {
	for (const [label, pattern] of [
		["异步失败不会被吞掉", /Async failures are never swallowed/i],
		["fork 进程隔离", /fork isolation/i],
		["PI_UNIT_VERBOSE=1", /PI_UNIT_VERBOSE=1/],
		["本地夹具", /local fixtures/i],
	]) {
		assert(pattern.test(readme), `README 要提到「${label}」`);
	}
	const vitestConfig = read("vitest.config.ts");
	assert(/pool:\s*"forks"/.test(vitestConfig), "vitest.config.ts 必须用 forks 进程池（文件锁/信号竞态要靠进程隔离）");
	assert(vitestConfig.includes("PI_UNIT_VERBOSE"), "vitest.config.ts 要认 PI_UNIT_VERBOSE（verbose reporter + silent: false）");
	assert(
		!existsSync(join(root, "scripts/unit.mjs")) && !existsSync(join(root, "scripts/unit")),
		"旧 runner 必须已退役",
	);
});

// M14：审批的「小额度 / 无时限 / 硬上限」在文档里必须写全，且与代码同源。
// 首批审批曾经是一个 300s 的弹框（人不在就默认拒绝、重启就没了），现在改成落盘的
// 待处理申请，所以这条检查也跟着换口径：不能再要求文档写「超时自批」。
check("M14：README 的审批说明与 approval.ts / hire.ts 的实际行为一致", () => {
	const hire = read("src/team/hire.ts");
	const approval = read("src/team/approval.ts");
	const types = read("src/team/types.ts");
	const runtime = readRuntimeBundle();
	for (const [label, pattern] of [
		["fewer than 10 members", /fewer than 10/i],
		["team formation", /a team must be formed|initial team must be approved/i],
		["no time limit", /no time limit/i],
		["approve hire / reject hire", /the user to "hire" or "reject"/i],
		["Esc postpones", /Esc postpones/i],
	]) {
		assert(pattern.test(readme), `README 要提到「${label}」`);
	}
	assert(/first (?:team build|batch)[^\n]*approv/i.test(readme), "README 要写明首批雇佣必须审批");
	assert(!readme.includes("超时只在"), "审批已无时限，README 不该再写「超时只在…自批」");
	// 申请要真的落盘（写函数存在且被 runtime 调用），否则「重启后仍可批准」无从谈起。
	assert(approval.includes("export function saveApproval"), "approval.ts 应把申请写到磁盘");
	assert(approval.includes('"pending" | "approved" | "rejected"'), "申请要区分待处理与两个终态");
	assert(/saveApproval\(this\.(?:host\.)?paths, request\)/.test(runtime), "hire 立申请时必须落盘");
	assert(runtime.includes("reconcileApproval(this.paths, this.config)"), "构造运行时要恢复待批申请并与名册对账");
	assert(/withStateLock\(this\.(?:host\.)?paths, \(\) => this\.stageHire/.test(runtime), "立申请、复核、入册和终态要在同一把状态锁下完成");
	assert(hire.includes("allowed: false"), "hire.ts 要能做硬拒（超硬上限）");
	assert(runtime.includes("if (!verdict.allowed)"), "runtime 要在立申请前先做硬拒检查");
	assert(runtime.includes("if (!verdict.needsApproval)"), "runtime 应对小额度免审（直接入册，不立申请）");
	const dialog = read("src/tui/dialog.ts");
	assert(dialog.includes("ctx.ui.select(title, [approve, refuse], { signal })"), "雇佣弹窗应明确区分同意、拒绝与暂缓，且无时限");
	const steward = read("src/extension/steward.ts");
	assert(!/case "(?:approve|reject)":/.test(steward), "批准与拒绝应由雇佣弹窗收集");
	assert(hire.includes("HIRE_APPROVAL_MIN_SIZE = 10"), "已有团队招完少于 10 人应直接入册");
	assert(types.includes("growthApprovalThreshold: 0.3"), "默认增幅阈值应为 0.3");
	assert(types.includes("absoluteApprovalThreshold: 9"), "默认总数阈值应为 9");
});

// 结案表本身也要被验证，否则它就是一篇没人对得上的作文。
// 1) 21 项一个都不能少；2) 表里点名的每条断言必须真的存在于脚本里。
check("结案表：21 项齐全，且点名的断言都真实存在", () => {
	const table = read("docs/REVIEW-RESOLUTION.md");
	const ids = [
		...["H1", "H2", "H3", "H4", "H5"],
		...Array.from({ length: 14 }, (_, i) => `M${i + 1}`),
		"L1",
		"L2",
	];
	for (const id of ids) {
		assert(new RegExp(`^\\| ${id} \\|`, "m").test(table), `结案表缺少 ${id} 这一行`);
	}
	const scripts = [...testScripts, "scripts/check-docs.mjs", "scripts/e2e-tui.py", "scripts/role-probe.mjs", "scripts/insert-probe.mjs", "scripts/reply-probe.mjs", "scripts/terminal-probe.mjs", "scripts/generation-probe.mjs"]
		.map((f) => {
			try {
				return read(f);
			} catch {
				return "";
			}
		})
		.join("\n");
	// 只挑「像断言名」的：含全角冒号、且不是命令 / 文件路径 / 源码符号。
	// 注意不要用 `/`（断言名里本来就有 `/steward` 这种写法）。
	const quoted = [...table.matchAll(/`([^`]+)`/g)]
		.map((m) => m[1])
		.filter((t) => t.includes("：") && !t.startsWith("pnpm ") && !/^[\w./-]+\.(ts|mjs|py|json|md)$/.test(t));
	assert(quoted.length >= 30, `结案表里点名的断言太少（${quoted.length}），说明表格没真正对上脚本`);
	for (const name of new Set(quoted)) {
		// 表里为了让表格紧凑，长断言名会截断成「…」；截断过的只校验前缀。
		const probe = name.replace(/….*$/, "");
		assert(scripts.includes(probe), `结案表点名的断言不存在：${name}`);
	}
});

// Departments: only the boss creates them, a new department needs a manager, membership survives across tasks,
// and the "direct to the boss" notion has to hold in docs.
check("Departments: README / DESIGN / prompts state the department-creation rules and “direct to the boss” membership", () => {
	const readme = read("README.md");
	const design = read("docs/DESIGN.md");
	const boss = read("src/prompts/boss.md");
	const bossStaffing = `${read("src/prompts/staffing-empty.md")}\n${read("src/prompts/staffing-existing.md")}`;
	for (const [label, text] of [["README", readme], ["DESIGN", design]]) {
		assert(text.includes("/steward dept"), `${label} 要写 /steward dept 的用法`);
		assert(
			text.includes("直属 boss") || text.includes("boss 直属") || /direct(?:ly)? (?:to|under)(?: the)? boss/i.test(text),
			`${label} must document the “direct to the boss” membership`,
		);
	}
	assert(/建部必须带部长|建部要有部长|must be created with a manager/.test(`${readme}${design}`) || /already on duty as its manager/i.test(design), "要说明建部必须带部长");
	assert(`${boss}\n${bossStaffing}`.includes('dept({ action: "create"'), "boss 控制提示词或建制指引要告诉它怎么用 dept 工具建部");
	// general 不再是兜底部门：只有当作文档说明「已迁移」时才能出现。
	const generalUses = [...(`${readme}${design}`).matchAll(/general/g)].length;
	assert(generalUses > 0, "要说明老数据里的 general 已迁移（否则用户会以为还在用）");
	assert(/迁移|迁成|不再|migrat/i.test(`${readme}${design}`), "general 要出现在「已迁移」的语境里");
});

// 命名约束：部门是常驻编制，示例必须用职能名。旧帮助曾示范「core / eng / cache / AI Infra」，
// 把人教成按代码目录建部；这里把「示例里的部门名」当契约钉住：取 /steward 帮助与 README 的
// --部门/--dept 参数、dept new|move|lead|suspend 位置和 dept 详情里的引号示例，
// 要求含中文职能词且不含技术名词/代码目录词。
check("部门：帮助与 README 的部门名示例全是职能名（禁技术名词/代码目录）", () => {
	const banned = [
		"core",
		"eng",
		"cache",
		"docs",
		"src",
		"runtime",
		"infra",
		"运行时",
		"工作树",
		"代码",
		"仓库",
		"缓存",
		"文档",
		"引擎",
		"框架",
		"源码",
	];
	const value = `("[^"]*"|'[^']*'|<[^>]*>|[^\\s"'<>[\\]]+)`;
	const flagValue = new RegExp(`(?:--部门|--dept)[=\\s]+${value}`, "g");
	const deptValue = new RegExp(`dept\\s+(?:new|move|lead|suspend)\\s+${value}`, "g");
	const detailValue = /例如\s+`"([^"]+)"`/g;
	const samples = [];
	for (const [file, text] of [
		["src/extension/command-help.ts", read("src/extension/command-help.ts")],
		["README.md", readme],
	]) {
		for (const [index, line] of text.replace(/\\"/g, '"').split("\n").entries()) {
			const where = `${file}:${index + 1}`;
			for (const pattern of [flagValue, deptValue]) {
				pattern.lastIndex = 0;
				for (const match of line.matchAll(pattern)) samples.push({ where, name: match[1] });
			}
			detailValue.lastIndex = 0;
			for (const match of line.matchAll(detailValue)) samples.push({ where, name: match[1] });
		}
	}
	assert(samples.length >= 6, `部门名示例太少（${samples.length}），检查可能没覆盖到帮助/README 示例`);
	for (const { where, name } of samples) {
		const dept = name.replace(/^["']|[ "']$/g, "");
		// usage 里的 <部门名> / <部门名|direct> 是占位符，不是示例名。
		if (/<|>|\|/.test(name)) continue;
		assert(
			/[\u4e00-\u9fa5]/.test(dept),
			`${where} 的部门名示例「${dept}」不是职能名：请用 研发部/质量部/前端部 这类中文职能名，禁止技术名词或代码目录`,
		);
		const hit = banned.find((word) => dept.toLowerCase().includes(word));
		assert(!hit, `${where} 的部门名示例「${dept}」含技术名词/代码目录词「${hit}」，要改成职能名`);
	}
});

// 部门模块的符号必须真实存在（防止有人把实现删了、文档还写着）。
check("部门：department.ts 的入口函数都在", () => {
	const src = read("src/team/department.ts");
	for (const symbol of [
		"export function createDepartment",
		"export function appointManager",
		"export function checkDepartments",
		"export function alignDepartments",
		"export function migrateDirect",
		"export function departmentLabel",
		"export const DIRECT",
	]) {
		assert(src.includes(symbol), `department.ts 缺 ${symbol}`);
	}
	assert(!/\|\| "general"/.test(read("src/team/authz.ts")), "authz 里不该再有 general 兜底");
	assert(!/\|\| "general"/.test(read("src/workflow/task-plan.ts")), "task-plan 里不该有 general 兜底");
});

// 交接：部长空缺期间的消息必须有落处（文档 + 实现都要在场）。
check("交接：文档写清部长空缺期间的消息落盘与补任交付", () => {
	assert(readme.includes("handover.json"), "README 要写交接文件");
	assert(/补任后按到达顺序交给新部长|handed to the new manager in arrival order/i.test(readme), "README 要写补任后按序交付");
	const design = read("docs/DESIGN.md");
	assert(/handover\.ts/.test(design), "DESIGN 要指到 handover.ts");
	assert(
		design.includes("acknowledgeHandover()") &&
			(design.includes("投递失败可重试") || /failed[^.]{0,40}retr(?:y|ies|ied)|retries (?:the )?handover/i.test(design)),
		"DESIGN must spell out handover acknowledgement and retry",
	);
	const handover = read("src/workflow/handover.ts");
	for (const symbol of ["loadHandover", "vacate", "push", "readHandover", "acknowledgeHandover", "backlog", "renderHandover"]) {
		assert(handover.includes(`export function ${symbol}(`), `handover.ts 缺 ${symbol}`);
	}
	const runtime = readRuntimeBundle();
	assert(/pushHandover\(/.test(runtime), "deliverReceipt/deliverReport 必须在收件人离任时落交接档");
	assert(/await this\.(?:host\.)?pool\.insert\(manager\.name,[\s\S]{0,500}acknowledgeHandover\(/.test(runtime), "必须先确认成员收到，再清除该条交接");
	assert(/departmentOfVacated\(/.test(runtime), "要能按离任部长反查部门");
});

// 界面：整屏粗框与 setFooter 都被撤过（它们盖住了 pi 原生页脚），别改回去。
check("界面：不画整屏框、不接管页脚，状态条写清对话对象/人数/运行数", () => {
	const tui = read("src/tui/ui.ts");
	const frame = read("src/tui/frame.ts");
	assert(!/class StewardFooter/.test(tui), "StewardFooter is gone: taking over the footer would cover pi's native footer");
	assert(!/ui\.setFooter\(/.test(tui) && !/ui\.setStatus\(/.test(tui), "the Steward panel only sits above the editor");
	assert(!/tui\.showOverlay\(/.test(frame), "the full-screen overlay is gone (top bar / side rules)");
	assert(/export function segLine\(/.test(frame) && /segLine\(/.test(tui), "the status bar must be laid out by display columns through frame.ts segLine()");
	assert(/NARROW_COLUMNS/.test(tui) && /MAX_PANEL_ROWS/.test(tui), "the narrow-terminal width and the plan-box row cap must be defined");
	assert(/对话对象/.test(tui) && /运行/.test(tui), "the status bar must state the interlocutor and the running count");
	assert(/Pi 原生页脚|pi 自己的页脚|pi's own footer/i.test(readme), "README must state that the footer stays visible");
	assert(
		read("docs/DESIGN.md").includes("不接管页脚") || /footer takeover/i.test(read("docs/DESIGN.md")),
		"DESIGN must explain why the footer is not taken over",
	);
	const e2e = read("scripts/e2e-tui.py");
	assert(e2e.includes("不再画整屏粗框") && e2e.includes("窄窗口"), "e2e 要实测「没有粗框」与窄窗口");
});

// 暂离 / 召回：这套机制的坑都在「合并写会把删掉的东西带回来」，文档必须写清反向记号。
check("暂离召回：归档内容、30 分钟窗口与合并写反向记号都写清了", () => {
	const suspend = read("src/workflow/suspend.ts");
	for (const sym of ["archiveFile", "departmentArchiveFile", "renderArchive", "writeArchive", "writeDepartmentArchive", "readReportDigest"]) {
		assert(new RegExp(`export function ${sym}\\(`).test(suspend), `suspend.ts 要导出 ${sym}()`);
	}
	const team = read("src/team/team.ts");
	for (const sym of ["addRecall", "recallsOf", "restoreMember", "expireRecalls", "dissolveDepartment", "reviveDepartment"]) {
		assert(new RegExp(`export function ${sym}\\(`).test(team), `team.ts 要导出 ${sym}()`);
	}
	assert(/RECALL_WINDOW_MS/.test(team), "召回窗口常量要在");
	const design = read("docs/DESIGN.md");
	assert(
		design.includes("暂离、解散与召回") || /Suspension, dissolution/i.test(design),
		"DESIGN must have a furlough/recall section",
	);
	assert(design.includes("revived") && design.includes("dissolvedDep"), "DESIGN must spell out the reverse markers of merged writes");
	assert(readme.includes("/steward recall"), "README must document the recall command");
	assert(/30 分钟|within 30 minutes/i.test(readme), "README must document the 30-minute window");
	assert(readme.includes("archive/"), "README must document the archive directory");
});

// Solo recall vs whole-department recall: both paths' department semantics must be documented and must not contradict each other.
check("Recall: a solo recall leaves the member direct to the boss when the original department is not restored", () => {
	const team = read("src/team/team.ts");
	assert(/直属 boss/.test(team) || /member\.department = ""/.test(team), "restoreMember 要能把归属清成直属 boss");
	const runtime = readRuntimeBundle();
	assert(/if \(options\.department\) \{[\s\S]{0,400}?disk\.departments\.push\(/.test(runtime), "only a whole-department recall creates the department shell first");
	assert(/restoreMember\(disk, entry\)/.test(runtime), "members still come back one by one through restoreMember");
	assert(/原部门未恢复，现在直属 boss/.test(runtime), "the recall conclusion must state direct-to-boss");
	// Phase 5 switched the model-side wording to English (head), keeping Chinese only in headZh; the English production
	// wording must say "direct to the boss" just the same.
	assert(
		/original department not restored, now boss direct/.test(runtime),
		"召回英文生产文案要说清直属 boss（original department not restored, now boss direct）",
	);
	assert(/原部门已解散的话，人回「直属 boss」|original department was dissolved[^\n]*direct to boss/i.test(readme), "README must document this rule");
	assert(
		/(?:直属 boss|boss direct|directly under boss|direct to the boss)/.test(read("docs/DESIGN.md")),
		"DESIGN must document this rule",
	);
	// The restore order of a whole-department recall and the "recall = reappointment" handover were both found by audits;
	// the mechanism must be written in DESIGN.
	const design = read("docs/DESIGN.md");
	assert(design.includes("部长先") || design.includes("部长先、") || /manager first/i.test(design), "DESIGN 要写整部门召回按部长优先恢复");
	assert(design.includes("召回即复任") || /recall[^.]{0,40}reinstatement/i.test(design), "DESIGN 要写召回部长时当场交接积压");
	assert(/补任、召回|on appointment, recall and restore[^.\n]{0,80}retries the handover/i.test(read("src/workflow/AGENTS.md")), "workflow AGENTS.md 要写召回部长也会交接");
	assert(/dept\.manager/.test(read("src/team/AGENTS.md")), "team AGENTS.md 要写部长索引从成员表推回来");
	assert(runtime.includes("const delivered = await this.deliverHandover(dept.name)"), "召回复任时要重试交接");
});

// 「部门是常驻编制」这条定义散落在 README / tui AGENTS / boss 提示词 / hire 参数说明里，
// 任何一处退回旧口径（「部门只是分组标签」「整屏幕框」）都会把 boss 教回错的做法。
check("口径：常驻部门与状态条界面在 README、AGENTS.md、提示词与工具描述里一致", () => {
	assert(
		!/整屏幕框/.test(readme) && !/full-screen frame (?:ui|interface)/i.test(readme),
		"README 不该再自称整屏幕框界面",
	);
	assert(/单行状态条|single-line status bar/i.test(readme), "README 的状态行要说清单行状态条");
	assert(
		/部门是\*\*常驻编制\*\*|Departments are \*\*standing headcount\*\*/i.test(readme),
		"README 要写部门是常驻编制",
	);
	assert(!/部门只是标签/.test(readme), "README 不该再写「部门只是标签」");
	const tuiAgents = read("src/tui/AGENTS.md");
	const runtimeUi = read("src/tui/ui.ts");
	const rows = /MAX_PANEL_ROWS = (\d+)/.exec(runtimeUi)?.[1];
	assert(rows, "ui.ts 要有 MAX_PANEL_ROWS");
	for (const [label, text] of [["src/tui/AGENTS.md", tuiAgents], ["README", readme]]) {
		assert(
			text.includes(`最多 ${rows} 行`) || new RegExp(`at most ${rows} lines`).test(text),
			`${label} 的计划框行数要与 MAX_PANEL_ROWS 一致`,
		);
		assert(
			(text.includes("计划框") || /plan box/i.test(text)) && text.includes("/steward status"),
			`${label} 要说明面板挂 boss 计划框、完整名单去 /steward status`,
		);
	}
	const bossRules = read("src/prompts/boss.md");
	const bossStaffing = `${read("src/prompts/staffing-empty.md")}\n${read("src/prompts/staffing-existing.md")}`;
	const managerRules = read("src/prompts/manager.md");
	assert(!/这批活的分组名/.test(bossRules) && !/batch group name/i.test(bossRules), "boss 提示词不该再把部门说成「这批活的分组名」");
	assert(
		`${bossRules}\n${bossStaffing}`.toLowerCase().includes("standing department"),
		"boss 提示词或建制指引要写部门是常驻部门",
	);
	assert(bossRules.includes("rework_task") && managerRules.includes("rework_task"), "boss 与 manager 提示词要明确返工用 rework_task");
	assert(bossRules.includes("create_task") && managerRules.includes("create_task"), "boss 与 manager 提示词要明确使用 create_task 派活");
	assert(!read("src/workflow/brief.ts").includes("</steward-map>") && !read("src/workflow/brief.ts").includes("extractFileOutlines"), "brief.ts 不应再自动注入 steward-map");
	const bossTalk = read("src/tools/boss/talk.ts");
	const memberTalk = read("src/tools/member/talk.ts");
	assert(bossTalk.includes("taskId:") && memberTalk.includes("taskId:"), "boss 与 member 的 talk 工具应支持可选 taskId");
	assert(bossTalk.includes('exposure: "model-only"') && memberTalk.includes('exposure: "model-only"'), "boss 与 member 的 talk 工具应标为 model-only");
	assert(bossTalk.includes("blockedByDraft") && bossTalk.includes("TALK_MAX_CHARS") && memberTalk.includes("TALK_MAX_CHARS"), "talk 工具应具备草案门禁与长度护栏");
	assert(read("src/tools/boss/get-task.ts").includes('params.section ?? "assigned"'), "boss get_task 应默认聚焦 assigned");
	// per-role 长度口径的唯一事实源是 src/prompts/*.md（worker/manager/member ≤600、reviewer ≤200）；
	// 工具描述必须对齐该口径，不得再写早已作废的 300。
	const memberReport = read("src/tools/member/report.ts");
	assert(
		memberReport.includes("≤600 characters") && memberReport.includes("≤200 for reviewer") && !/within 300 characters/.test(memberReport),
		"member report 的 done 交卷长度口径要与提示词模板一致（≤600，reviewer ≤200）",
	);
	// 文档侧同一口径：README / docs/*.md / src/**/AGENTS.md 都不得再留作废的「300 字」
	const docScope = execFileSync("git", ["ls-files", "*.md"], { cwd: root, encoding: "utf8" })
		.trim()
		.split("\n")
		.filter((file) => file === "README.md" || file.startsWith("docs/") || (file.startsWith("src/") && file.endsWith("AGENTS.md")));
	const docScopeText = docScope.map(read).join("\n");
	assert(
		!/300 字内|300 字|within 300 characters/.test(docScopeText),
		"README / docs/*.md / src/**/AGENTS.md 不得再把 done 交卷长度写成作废的 300 字（应为 600 字内、reviewer 200 字内）",
	);
	const doneBudgetDocs = ["README.md", "docs/TASK-MODEL.md", "src/tools/member/AGENTS.md"].map(read);
	assert(
		doneBudgetDocs.filter((doc) => doc.includes("600 字内") || /600 characters/i.test(doc)).length === doneBudgetDocs.length,
		"README、docs/TASK-MODEL.md 与 src/tools/member/AGENTS.md 都要写出 600 字内口径（中文或 within 600 characters）",
	);
	// rework 上限口径：代码是 REWORK_MAX_CHARS=2400（rack-protocol.ts），文档不得再写成作废的 1200
	const reworkDocs = [
		"README.md",
		...readdirSync(join(root, "docs")).map((name) => `docs/${name}`),
	].map(read).join("\n");
	assert(
		!/限 1200 字内|within 1200 characters/.test(reworkDocs),
		"文档的 rework_task 正文上限要写 2400 字（不得再留作废的 1200）",
	);
	const hireTool = read("src/tools/boss/hire.ts");
	assert(!/分组名，按任务内容起/.test(hireTool) && !/batch group name/i.test(hireTool), "hire 工具描述不该再把部门说成分组名");
	assert(/standing (?:functional )?department name/.test(hireTool), "hire 的 department 描述要写常驻职能部门名");
	assert(
		!read("src/tools/boss/fire.ts").includes("same generation continues"),
		"fire 工具描述不能违背 H3 代次隔离",
	);
	const costAgents = read("src/tui/cost/AGENTS.md");
	assert(costAgents.includes("中文代号") && costAgents.includes("6 个页签"), "src/tui/cost/AGENTS.md 要说明 6 页签与中文代号显示口径");
	const viewDoc = read("docs/VIEW.md");
	assert(!/\|\s*`\?`\s*\|\s*帮助/.test(viewDoc) && viewDoc.includes("| `h` |") && viewDoc.includes("| `k` |") && viewDoc.includes("| `p` |") && viewDoc.includes("timeline.jsonl"), "docs/VIEW.md 要同步 h 帮助、k 任务面板、p 计划页签与 timeline.jsonl 持久化");
});

// 视图文档门禁只核对现有键位表与 README 计划入口：避免全文泛词禁用误伤
//「派活关系 / 等待关系」等正常表述，也不把文档检查绑到生产代码的具体语法。
check("view：任务面板四页签键位表与 README 计划入口一致", () => {
	const viewDoc = read("docs/VIEW.md");
	const tabs = ["Tasks", "Waiting", "Plans", "History"];
	const rows = viewDoc.split("\n").filter((line) => line.trimStart().startsWith("| `"));
	const row = (key) => rows.find((line) => line.trimStart().startsWith(`| \`${key}\` |`));
	const violations = [];
	const kRow = row("k");
	if (!kRow) violations.push("缺少 `k` 任务面板行");
	else
		for (let i = 0; i < tabs.length; i += 1) {
			const cell = `\`${i + 1}\` ${tabs[i]}`;
			if (!kRow.includes(cell)) violations.push(`k 行缺少 ${cell}`);
		}
	const allRow = row("1`～`4");
	if (!allRow) violations.push("缺少 `1`～`4` 页签直达行");
	else for (const tab of tabs) if (!allRow.includes(tab)) violations.push(`1～4 行缺少 ${tab}`);
	const arrowsRow = row("←` / `→");
	if (!arrowsRow) violations.push("缺少 `←` / `→` 行");
	else {
		if (!/four tabs|四页签/.test(arrowsRow)) violations.push("←/→ 行未写 four tabs");
		for (const tab of tabs) if (!arrowsRow.includes(tab)) violations.push(`←/→ 行缺少 ${tab}`);
	}
	const pRow = row("p");
	if (!pRow || !(pRow.includes("[3] Plans") || pRow.includes("[3] 计划"))) violations.push("p 行未指向 [3] Plans");
	if (rows.some((line) => line.trimStart().startsWith("| `空格` |")))
		violations.push("the key table must not still list the removed space-key relationship lines");
	assert(violations.length === 0, `docs/VIEW.md key table does not match the four-tab contract: ${violations.join("; ")}`);

	const planLines = readme
		.split("\n")
		.filter((line) => line.includes("/steward plan") || (line.includes("/steward view") && line.includes("`p`")));
	assert(planLines.length > 0, "README 应保留 plan 入口说明");
	for (const line of planLines) {
		assert(
			!line.includes("[2] 执行计划") && !line.includes("「执行计划」页签") && !/\[2\] execution plan/i.test(line),
			`README 计划入口不能残留旧页签：${line}`,
		);
		assert(/\[3\] 计划|\[3\] Plan/i.test(line), `README 计划入口应指向 [3] 计划：${line}`);
	}
});

// 结案表要被 README 指到，否则没人知道它在。
check("结案表：README 指到 docs/REVIEW-RESOLUTION.md", () => {
	assert(readme.includes("docs/REVIEW-RESOLUTION.md"), "README 要链接结案表");
	assert(readme.includes("pnpm check:docs"), "要说明这张表由 check:docs 校验");
});

// 迁移期双轨：旧域迁入 `test/` 后必须删除旧 `.mjs`（旧 runner 按目录自动发现，删即退出），
// 并逐条核对原用例名仍在，防止迁移时丢用例或改名。
check("迁移：已迁域退出旧 runner，且用例名逐条保留", () => {
	for (const domain of migratedDomains) {
		assert(existsSync(join(root, domain.file)), `已迁域新文件缺失：${domain.file}`);
		const text = read(domain.file);
		// 计数要认 `it(...)` 与 `it.skipIf(...)(...)` / `it.each(...)(...)` 等变体，一律算一条注册。
		const registered = (text.match(/^\s*it(?:\.\w+[^(\n]*)?\s*\(/gm) ?? []).length;
		assert(
			registered === domain.cases.length,
			`${domain.file} 用例数（${registered}）与迁移清单（${domain.cases.length}）不符`,
		);
		for (const name of domain.cases) assert(text.includes(`it("${name}"`), `${domain.file} 缺少原用例：${name}`);
	}
});

// 收尾门禁表只校验「实测条数 >= 文档基线」，避免并行 worktree 新增单测时反复在同一行撞冲突；
// 真正的用例漏跑/漏注册由 Vitest 自身执行报告（`pnpm unit` 的 passed/failed 汇总）守住。
check("结案表：门禁表基线不高于实测条数", () => {
	const table = read("docs/REVIEW-RESOLUTION.md");
	// 单轨：实测条数只数 `test/**/*.test.ts` 里的 `it(...)` 注册。
	const unitCount = testScripts.flatMap((file) => read(file).match(/^\s*it(?:\.\w+[^(\n]*)?\s*\(/gm) ?? []).length;
	const docsCount = (read("scripts/check-docs.mjs").match(/^check\(/gm) ?? []).length;
	const e2eCount = (read("scripts/e2e-tui.py").match(/^\s+add\(/gm) ?? []).length;
	const latestIdx = table.lastIndexOf("## This Round's Closing Gates");
	assert(latestIdx >= 0, "the resolution table is missing the “This Round's Closing Gates” section");
	const latestSection = table.slice(latestIdx);
	const parseBaseline = (re, label) => {
		const match = re.exec(latestSection);
		assert(match, `门禁表缺少 ${label} 基线行`);
		return Number(match[1]);
	};
	const unitBaseline = parseBaseline(/\|\s*`pnpm unit`\s*\|\s*(?:≥\s*)?(\d+)\s*(?:项|tests?)/, "pnpm unit");
	const docsBaseline = parseBaseline(/\|\s*`pnpm check:docs`\s*\|\s*(?:≥\s*)?(\d+)\s*(?:项|tests?|checks?)/, "pnpm check:docs");
	const e2eBaseline = parseBaseline(/\|\s*`pnpm e2e --budget 340`\s*\|\s*(?:≥\s*)?(\d+)\s*PASS/, "pnpm e2e --budget 340");
	assert(unitCount >= unitBaseline, `实测 unit 条数（${unitCount}）低于门禁表基线（${unitBaseline}），疑似误删测试`);
	assert(docsCount >= docsBaseline, `实测 check:docs 条数（${docsCount}）低于门禁表基线（${docsBaseline}），疑似误删文档断言`);
	assert(e2eCount >= e2eBaseline, `实测 e2e 条数（${e2eCount}）低于门禁表基线（${e2eBaseline}），疑似误删端到端用例`);
});

// codemode 边界对称 + 子进程池并发上限透传，防止再出现双侧不对称或默认 2 worker 饿死同 rack 成员。
check("codemode：双侧 exposure:model-only 矩阵对称且 rack 透传 PI_CODEMODE_MAX_WORKERS", () => {
	const modelOnlyFiles = [
		"src/tools/wait.ts",
		"src/tools/boss/hire.ts",
		"src/tools/boss/fire.ts",
		"src/tools/boss/dept.ts",
		"src/tools/boss/worktree.ts",
		"src/tools/boss/board.ts",
		"src/tools/boss/note.ts",
		"src/tools/boss/plan.ts",
		"src/tools/boss/pause.ts",
		"src/tools/boss/resume.ts",
		"src/tools/boss/create-task.ts",
		"src/tools/boss/finish-task.ts",
		"src/tools/boss/rework-task.ts",
		"src/tools/boss/update-task.ts",
		"src/tools/boss/talk.ts",
		"src/tools/member/hire.ts",
		"src/tools/member/fire.ts",
		"src/tools/member/dept.ts",
		"src/tools/member/worktree.ts",
		"src/tools/member/board.ts",
		"src/tools/member/note.ts",
		"src/tools/member/plan.ts",
		"src/tools/member/create-task.ts",
		"src/tools/member/finish-task.ts",
		"src/tools/member/rework-task.ts",
		"src/tools/member/update-task.ts",
		"src/tools/member/talk.ts",
		"src/tools/member/report.ts",
	];
	for (const file of modelOnlyFiles) {
		assert(read(file).includes('exposure: "model-only"'), `${file} 必须声明 exposure: "model-only"`);
	}
	for (const openFile of ["src/tools/boss/get-task.ts", "src/tools/member/get-task.ts"]) {
		assert(!read(openFile).includes('exposure: "model-only"'), `${openFile} 是纯只读查询工具，应对 codemode 脚本开放`);
	}
	const hostSrc = read("src/rack/host.ts");
	assert(hostSrc.includes("export function rackSpawnEnv("), "src/rack/host.ts 应导出 rackSpawnEnv()");
	assert(hostSrc.includes("PI_CODEMODE_MAX_WORKERS"), "src/rack/host.ts 应按 rackSize 透传 PI_CODEMODE_MAX_WORKERS");
});

// 工具契约对称与反误用护栏：rework_task / report.kind / note / wait / boss plan。
check("工具契约：rework_task 独立、report.kind 必填、note 统一默认追加、wait 与 boss plan 对齐", () => {
	const bossRules = read("src/prompts/boss.md");
	const managerRules = read("src/prompts/manager.md");
	assert(bossRules.includes("rework_task") && managerRules.includes("rework_task"), "boss 与 manager 规则都要明确用 rework_task 返工");
	assert(read("src/tools/boss/rework-task.ts").includes('name: "rework_task"'), "boss 侧缺少 rework_task 工具");
	const memberReworkDesc = read("src/tools/member/rework-task.ts");
	assert(memberReworkDesc.includes('name: "rework_task"'), "member 侧缺少 rework_task 工具");
	// 成员与 boss 共用 runtime.reworkTask：两侧描述必须同步声明「空闲立即 active、占用先 queued」。
	for (const [label, src] of [
		["boss", read("src/tools/boss/rework-task.ts")],
		["member", memberReworkDesc],
	]) {
		assert(src.includes("queued") && src.includes("active"), `${label} rework_task 描述必须写明空闲 active / 占用 queued 契约`);
	}
	assert(
		/先落 \`queued\` 排队|lands as \`queued\` first/i.test(read("docs/TASK-MODEL.md")),
		"the rework_task row in TASK-MODEL must state the queued contract",
	);
	const reportSrc = read("src/tools/member/report.ts");
	assert(/kind:\s*Type\.Enum\(\["progress",\s*"blocker",\s*"done"\]/.test(reportSrc), "report.ts 的 kind 必须为必填 Type.Enum（不可 Type.Optional）");
	assert(!/params\.kind\s*\?\?\s*"blocker"/.test(reportSrc), "report.ts 不允许默认回退 blocker");
	const bossNote = read("src/tools/boss/note.ts");
	const memberNote = read("src/tools/member/note.ts");
	assert(bossNote.includes("target:") && bossNote.includes("text:") && bossNote.includes("mode:"), "boss/note.ts 应统一使用 { target, text, mode } 参数");
	assert(!/\bcontent:\s*Type\.String/.test(bossNote), "boss/note.ts 不应再保留旧 content 参数");
	assert(memberNote.includes("target:") && memberNote.includes("text:"), "member/note.ts 应统一使用 { target, text } 参数");
	const waitSrc = read("src/tools/wait.ts");
	assert(waitSrc.includes('role === "boss"') && waitSrc.includes('mode="all"'), "wait.ts 要为 boss 与 member 准确说明 tasks 与 mode=\"all\" 关系");
	const bossPlan = read("src/tools/boss/plan.ts");
	assert(/\btaskId:\s*Type\.Optional/.test(bossPlan), "boss/plan.ts 应支持可选 taskId 参数");
});

// 规则字数预算与历史漂移文案回归门禁，防止提示词再次膨胀或引入已废除措辞。
check("防漂移：规则字数在 SSOT 预算内且不回退已清理的历史漂移文案", () => {
	assert(!read("src/workflow/readonly.ts").includes("计划确认"), "src/workflow/readonly.ts 不应再残留旧「计划确认」文案");
	assert(!read("src/AGENTS.md").includes("计划确认"), "src/AGENTS.md 不应再残留旧「计划确认」文案");
	const memberCreateTask = read("src/tools/member/create-task.ts");
	// 英文侧必须用词边界：`includes("nag")` 会误命中 management/manager 等本就可以出现的词。
	assert(!memberCreateTask.includes("催办") && !/\bnag(?:ging)?\b/i.test(memberCreateTask), "src/tools/member/create-task.ts 不应再包含违背四禁的「催办」文案");
	assert(
		!memberCreateTask.includes("其他部门现任部长") && !memberCreateTask.includes("manager of another department"),
		"src/tools/member/create-task.ts 应按树形部门权限表述，不再写「其他部门现任部长」",
	);
	const workerRules = read("src/prompts/worker.md");
	assert(!workerRules.includes("pnpm unit") && !workerRules.includes("pnpm check"), "src/prompts/worker.md 不应写死本仓专属 pnpm 命令");
	const budgets = [
		["src/prompts/boss.md", 6000],
		["src/prompts/staffing-empty.md", 2200],
		["src/prompts/staffing-existing.md", 2000],
		["src/prompts/manager.md", 5400],
		["src/prompts/member.md", 3500],
		["src/prompts/worker.md", 2800],
		["src/prompts/reviewer.md", 2600],
		["src/prompts/planner.md", 2200],
	];
	for (const [file, maxChars] of budgets) {
		const len = read(file).length;
		assert(len <= maxChars, `${file} 字数 ${len} 超出 SSOT 预算上限 ${maxChars}`);
	}
});

// 本轮重构契约门禁：返工持久化、成员同步 RPC、直属指挥门禁、空壳解散、两层合并策略与首段人设对齐。
check("防漂移：返工持久化、成员同步 RPC、直属门禁、空壳解散、两层 Squash 合并与首段人设对齐一致", () => {
	const taskModel = read("docs/TASK-MODEL.md");
	const toolsAgents = read("src/tools/AGENTS.md");
	const protocol = read("src/rack/rack-protocol.ts");
	const authz = read("src/team/authz.ts");
	const roster = read("src/workflow/runtime-roster.ts");
	const memberCwd = read("src/rack/member-cwd.ts");
	const worktreeSrc = read("src/workflow/worktree.ts");

	for (const [label, doc] of [["README.md", readme], ["docs/DESIGN.md", design], ["docs/TASK-MODEL.md", taskModel]]) {
		assert(doc.includes("rework_task"), `${label} 必须说明独立返工工具 rework_task`);
		assert(doc.includes("member_rpc"), `${label} 必须说明成员工具同步请求-响应通道 member_rpc`);
		assert(!/对 `pending_review` 工单打回会改写账本|打回 `pending_review` 工单会重激活账本|打回 `pending_review` 工单时在同一账本/.test(doc), `${label} 不能再把打回重激活账本归到 talk 工具上`);
		assert(!/默认 `kind: "blocker"`/.test(doc), `${label} 不能再写 report 默认 kind: "blocker"（现为必填）`);
	}
	assert(readme.includes("squash") && design.includes("squash"), "README 与 DESIGN 应写明根主分支默认 squash 线性单提交策略");
	assert(readme.includes("dissolve") && design.includes("dissolve"), "README 与 DESIGN 应写明 dept(dissolve) 空壳部门解散能力");
	assert(
		!toolsAgents.includes("`create_task`、`board`、`note` 对脚本开放") && !/create_task[^.\n]*open[^.\n]*codemode/i.test(toolsAgents),
		"src/tools/AGENTS.md 不得再写 create_task/board/note 对 codemode 脚本开放",
	);

	assert(protocol.includes("REWORK_MAX_CHARS = 2400"), "rack-protocol.ts 应保持 REWORK_MAX_CHARS = 2400");
	assert(protocol.includes('type: "member_rpc"') && protocol.includes('type: "member_rpc_reply"'), "rack-protocol.ts 应定义 member_rpc / member_rpc_reply 同步协议帧");
	assert(authz.includes("export function checkBossDirectCommandGate"), "authz.ts 应导出 checkBossDirectCommandGate 直属指挥门禁");
	assert(roster.includes("dissolveEmptyDepartment("), "runtime-roster.ts 应实现 dissolveEmptyDepartment 空壳部门安全解散");
	assert(memberCwd.includes("export const ROLE_PREAMBLES") && memberCwd.includes("export function overrideSystemPreambleSections"), "member-cwd.ts 应导出 ROLE_PREAMBLES 与 overrideSystemPreambleSections");
	assert(worktreeSrc.includes('"--squash"') && worktreeSrc.includes("SQUASH_MSG"), "worktree.ts 应支持 --squash 合并与 SQUASH_MSG 冲突识别");
});

// 仓库地图实际写在状态根 `paths.root/map.md`（默认团队 `.pi/steward/`，命名团队 `teams/<name>/`）：
// 写死 `.pi/steward/map.md` 会让 planner/成员在命名团队里找错文件，这里钉住口径。
check("仓库地图：文档必须写状态根 `<paths.root>/map.md`，不得再写死 `.pi/steward/map.md`", () => {
	const promptFiles = readdirSync(join(root, "src/prompts"), { withFileTypes: true })
		.filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
		.map((entry) => `src/prompts/${entry.name}`);
	for (const file of ["README.md", "docs/DESIGN.md", ...promptFiles]) {
		assert(
			!read(file).includes("`.pi/steward/map.md`"),
			`${file} 仍把仓库地图写死为 \`.pi/steward/map.md\`（实际在状态根 paths.root 下，命名团队在 teams/<name>/）`,
		);
	}
	for (const file of ["README.md", "docs/DESIGN.md", "src/prompts/planner.md"]) {
		assert(read(file).includes("<paths.root>/map.md"), `${file} 要写明仓库地图在状态根：<paths.root>/map.md`);
	}
});

// 仓库级冲突标记扫描：手工解冲突时残留的 `<<<<<<< ` / `=======` / `>>>>>>> ` 能进提交，
// 而 tsc/biome/unit 都不看这些，只有人眼 grep 能发现（此前 README.md 与 docs/DESIGN.md 就漏过）。
// 扫描范围是**全部 Git 已跟踪文件**（含 `.github/workflows`、配置与 `test/` 夹具），
// 不再按目录排除——真实冲突落在单测夹具里同样是坏提交。
// 判定口径（务必如实）：列首 7 位 `<<<<<<< ` 起标记与 7 位 `>>>>>>> ` 收标记**各自独立上报**（孤立残留同样要拦）；
// 只有 7 位 `=======` 分隔行按「块」判定——仅当已在起标记之后才报（块外的 `=======` 可能是 setext 下划线或横幅）。
// 行内引用（正文中间出现）、8 位及以上标记串都不算冲突。
const conflictMarkerHits = (file, text) => {
	const hits = [];
	let open = false;
	for (const [index, raw] of text.split("\n").entries()) {
		const line = raw.replace(/\r$/, "").trimEnd();
		if (line.startsWith("<<<<<<< ")) {
			open = true;
			hits.push(`${file}:${index + 1}`);
		} else if (open && line === "=".repeat(7)) {
			// 分隔行只在块内算冲突：块外可能是 setext 下划线或横幅。
			hits.push(`${file}:${index + 1}`);
		} else if (line.startsWith(">>>>>>> ")) {
			open = false;
			hits.push(`${file}:${index + 1}`);
		}
	}
	return hits;
};

// 前台进程可能带着 GIT_DIR / GIT_INDEX_FILE / GIT_WORK_TREE 等变量（如 Rack 里的成员会话），
// 不清掉的话 `git ls-files` 会去看别的仓。门禁只认 cwd 的那个仓：git 调用一律用净化后的环境。
const GIT_ENV_KEYS = [
	"GIT_DIR",
	"GIT_WORK_TREE",
	"GIT_INDEX_FILE",
	"GIT_OBJECT_DIRECTORY",
	"GIT_ALTERNATE_OBJECT_DIRECTORIES",
	"GIT_COMMON_DIR",
	"GIT_PREFIX",
];
const sanitizedGitEnv = () => {
	const env = { ...process.env };
	for (const key of GIT_ENV_KEYS) delete env[key];
	return env;
};

const conflictScanTargets = (repoRoot = root) => {
	let listed;
	try {
		listed = execFileSync("git", ["ls-files", "-z"], {
			cwd: repoRoot,
			encoding: "utf8",
			env: sanitizedGitEnv(),
		});
	} catch (error) {
		throw new Error(`无法列出被跟踪文件（需在 git 仓库内运行）：${error.message}`);
	}
	return listed.split("\0").filter(Boolean);
};

// 读被跟踪文件的文本；非普通文件（符号链接、目录/子模块 gitlink）不跟读，二进制（含 NUL）不拆行。
const readTrackedText = (repoRoot, file) => {
	const abs = join(repoRoot, file);
	let stat;
	try {
		stat = lstatSync(abs);
	} catch {
		// gitlink（子模块路径在工作树里常常根本不存在）等：没有可扫内容，跳过而不是报错。
		return undefined;
	}
	if (!stat.isFile()) return undefined;
	let buffer;
	try {
		buffer = readFileSync(abs);
	} catch (error) {
		throw new Error(`无法读取被跟踪文件 ${file}：${error.message}`);
	}
	if (buffer.includes(0)) return undefined;
	return buffer.toString("utf8");
};

const scanConflictMarkers = (repoRoot = root) =>
	conflictScanTargets(repoRoot).flatMap((file) => {
		const text = readTrackedText(repoRoot, file);
		return text === undefined ? [] : conflictMarkerHits(file, text);
	});

check("仓库：全部 Git 已跟踪文件不得残留未解决冲突标记（含 workflow/配置/test 夹具，二进制安全）", () => {
	const targets = conflictScanTargets();
	assert(
		["README.md", "package.json", "biome.json"].every((file) => targets.includes(file)) &&
			targets.some((file) => file.startsWith(".github/workflows/")) &&
			targets.some((file) => file.startsWith("test/helpers/")),
		`冲突标记扫描范围缺项（必须覆盖 workflow/配置/单测夹具）：${targets.length} 个文件`,
	);
	const hits = scanConflictMarkers();
	assert(hits.length === 0, `发现 Git 冲突标记残留（合并未收尾）：${hits.join("、")}`);
});

// 合成 Git 仓自测：真实仓里没有冲突，所以用临时仓把「命中」「不误报」「不扫未跟踪」一次钉住。
// 注意标记串一律用 repeat 拼接，不能在本文件里写出列首字面量（本文件自己也在扫描范围内）。
// fixture 的 git 操作只碰临时仓的 index（init/add/update-index），不 commit：不依赖用户 hook、签名或身份配置。
check("仓库：冲突标记门禁自测（合成 Git 仓命中 workflow/config/test 夹具，setext·行内·8 位·非普通文件与未跟踪不误报）", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-conflict-selftest-"));
	try {
		const write = (file, lines) => {
			const abs = join(dir, file);
			mkdirSync(dirname(abs), { recursive: true });
			writeFileSync(abs, lines.join("\n"));
		};
		const git = (...args) =>
			execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: "pipe", env: sanitizedGitEnv() });
		const mark = (char) => char.repeat(7);
		const block = (label) => [
			`${mark("<")} ${label}`,
			"冲突内容",
			mark("="),
			`${mark(">")} other`,
		];
		const conflictedFiles = [
			".github/workflows/ci.yml",
			"package.json",
			"test/helpers/fixture.ts",
		];
		for (const file of conflictedFiles) write(file, block("HEAD"));
		// 合法字面量：setext 下划线、行内引用、8 位标记串。
		write("docs/guide.md", [
			"标题",
			mark("="),
			"正文",
			`正文 ${mark("<")} 只是引用`,
			"=".repeat(8),
			`${"<".repeat(8)} 更长`,
		]);
		// 二进制：含 NUL 字节，跳过后解析不崩、也不假报。
		write("assets/blob.bin", ["\u0000" + mark("<") + " HEAD", "\u0000" + mark(">") + " other"]);
		// 未跟踪：同样带冲突块，但没进索引，不在扫描范围内。
		write("untracked.md", block("HEAD"));
		git("init", "-q");
		git("add", ...conflictedFiles, "docs/guide.md", "assets/blob.bin");
		// 非普通文件：符号链接（指向仓内合法文件，跟读就会假报）与子模块 gitlink（工作树里没有实体目录）：
		// 两者都必须在扫描时跳过而不是崩或误报。
		const symlinkFiles = [];
		if (process.platform !== "win32") {
			symlinkSync("test/helpers/fixture.ts", join(dir, "link.md"));
			git("add", "link.md");
			symlinkFiles.push("link.md");
		}
		git("update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},vendor/sub`);

		// 判据自测（必须如实）：起/收标记行首即报，只有 `=======` 分隔限块内。
		assert(
			conflictMarkerHits("<孤立起>", [`${mark("<")} HEAD`, "正文"].join("\n")).length === 1,
			"孤立起标记（无分隔/无收）必须命中",
		);
		assert(
			conflictMarkerHits("<孤立收>", ["正文", `${mark(">")} other`].join("\n")).length === 1,
			"孤立收标记必须命中",
		);
		assert(
			conflictMarkerHits("<孤立分隔>", ["标题", mark("="), "正文"].join("\n")).length === 0,
			"块外的 `=======`（setext）不得误报",
		);
		assert(
			conflictMarkerHits("<完整块>", block("HEAD").join("\n")).length === 3,
			"完整冲突块必须给出行号 3 条（起·隔·收）",
		);

		// 前台环境变量隔离：伪造 GIT_DIR / GIT_WORK_TREE / GIT_INDEX_FILE 指向真实仓，
		// 扫描必须仍只看临时仓（否则 `git ls-files` 会把真仓 197 个文件当扫描对象）。
		const savedEnv = {};
		try {
			for (const [key, value] of Object.entries({
				GIT_DIR: join(root, ".git"),
				GIT_WORK_TREE: root,
				GIT_INDEX_FILE: join(root, ".git", "index"),
			})) {
				savedEnv[key] = process.env[key];
				process.env[key] = value;
			}
			const targets = conflictScanTargets(dir);
			assert(
				conflictedFiles.every((file) => targets.includes(file)),
				`自测前置：三处冲突文件必须在索引里：${targets.join(",")}`,
			);
			assert(!targets.includes("README.md"), `伪造 GIT_DIR 时不得扫到真实仓：${targets.join(",")}`);
			assert(!targets.includes("untracked.md"), "未跟踪文件不得进扫描范围");
			assert(
				(targets.includes("vendor/sub") && (symlinkFiles.length === 0 || targets.includes("link.md"))),
				`自测前置：非普通文件必须已进索引：${targets.join(",")}`,
			);
			const hits = scanConflictMarkers(dir);
			const hitFiles = [...new Set(hits.map((hit) => hit.slice(0, hit.lastIndexOf(":"))))].sort();
			assert(
				JSON.stringify(hitFiles) === JSON.stringify([...conflictedFiles].sort()),
				`自测：必须且只命中 workflow/config/test 三处：${JSON.stringify(hitFiles)}`,
			);
			assert(
				hits.length === conflictedFiles.length * 3,
				`自测：每处冲突块要给出行号 3 条（起·隔·收）：${JSON.stringify(hits)}`,
			);
			assert(
				!hits.some(
					(hit) =>
						hit.startsWith("docs/guide.md") ||
						hit.startsWith("assets/") ||
						hit.startsWith("untracked") ||
						hit.startsWith("vendor/") ||
						symlinkFiles.some((file) => hit.startsWith(file)),
				),
				`自测：setext/行内/8 位/二进制/非普通文件/未跟踪不得误报：${JSON.stringify(hits)}`,
			);
		} finally {
			for (const [key, value] of Object.entries(savedEnv)) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// Phase 5F 防回退：`src/prompts/*.md` 是模型侧提示词 SSOT，一律英文；中文只允许走 `src/i18n` 或
// `renderResult` 的人类卡片轨，不许再写回提示词模板，否则中英两条轨道会再度混在一起。
check("提示词：src/prompts/*.md 一律英文（禁中文回退）", () => {
	const dir = join(root, "src/prompts");
	const cjk = /[\u3400-\u9fff\uf900-\ufaff]/;
	const files = readdirSync(dir).filter((file) => file.endsWith(".md"));
	assert(files.length > 0, "src/prompts/ 下应该有提示词模板");
	for (const file of files) {
		const hit = cjk.exec(readFileSync(join(dir, file), "utf8"));
		assert(
			!hit,
			`src/prompts/${file} 出现中文「${hit?.[0]}」：提示词属模型侧 SSOT，一律英文（人类文案走 src/i18n 或 renderResult 卡片）`,
		);
	}
});

if (verbose || failed > 0) console.log();
if (failed > 0) {
	console.log(`check:docs: ${passed} 项通过，${failed} 项失败`);
	process.exit(1);
}
console.log(`check:docs: ${passed} 项全部通过`);
