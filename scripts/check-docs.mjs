/**
 * 文档断言：README / docs 里那些「用文字承诺」的东西，得有机器看着。
 *
 * 为什么需要它：报告里 L1（README 版本号/审批描述/e2e 条数跟代码对不上）和
 * H1（reviewer/manager 的「只读」其实是约定，有 bash 就能绕）都只能靠文档结案。
 * 靠人记着改文档是不成立的，所以这里用字符串断言把它们钉住：
 *
 *   pnpm check:docs
 *
 * 断言失败 = 文档与代码不一致，直接退出码 1（可接进 CI 或收尾门禁）。
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const read = (file) => readFileSync(join(root, file), "utf8");

let failed = 0;
const check = (name, fn) => {
	try {
		fn();
		console.log(`PASS  ${name}`);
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
		readme.includes("只读是约定，不是沙箱"),
		"README 缺少「只读是约定，不是沙箱」这一节（reviewer/manager 有 bash，只读不强制）",
	);
	for (const word of ["后果一", "后果二", "建议"]) {
		assert(readme.includes(word), `README 的只读风险说明缺少「${word}」`);
	}
	assert(readme.includes("已接受的风险"), "README 要标明这是已接受的风险，而不是待修项");
	// 必须点明 bash 才是那个口子，否则读者会以为工具表等于权限表。
	assert(
		/front.*bash|`bash`/.test(readme) && /ROLE_TOOLS/.test(readme),
		"README 要点明 bash 能绕过、以及收紧时要改 ROLE_TOOLS",
	);
});

check("H1：docs/DESIGN.md 同样写明只读是约定", () => {
	assert(design.includes("只读是约定，不是沙箱"), "DESIGN.md 缺少只读风险说明");
	assert(design.includes("bash"), "DESIGN.md 的说明里要点出 bash 这个口子");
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
	const declared = (readme.match(/然后断言 (\d+) 项/) ?? [])[1];
	assert(declared !== undefined, "README 没写「然后断言 N 项」");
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
check("H1：文档里的 reviewer/manager 工具表与 ROLE_TOOLS 一致（都含 bash、都不含 write/edit）", () => {
	const protocol = read("src/rack/rack-protocol.ts");
	for (const role of ["manager", "reviewer"]) {
		const line = protocol.split("\n").find((ln) => ln.trim().startsWith(`${role}:`)) ?? "";
		assert(line.includes('"bash"'), `ROLE_TOOLS.${role} 里没有 bash（文档说保留 bash 跑测试）`);
		assert(!line.includes('"write"') && !line.includes('"edit"'), `ROLE_TOOLS.${role} 竟然给了 write/edit`);
	}
});

// M6/M7：花名册的并发语义要在文档里说明，否则「为什么还留着 revision/tombstones」没人知道。
check("M6/M7：README 说明花名册并发语义（revision / tombstones）", () => {
	for (const word of ["revision", "tombstones"]) {
		assert(readme.includes(word), `README 的 .pi/steward 布局里要提到 ${word}`);
	}
	const team = read("src/team/team.ts");
	assert(team.includes("export function mergeTeam"), "team.ts 应当有 mergeTeam（M6 的合并入口）");
	const runtime = read("src/workflow/runtime.ts");
	assert(runtime.includes("[...new Set(names)]"), "runtime.ts 的 fire 应当先对目标去重（M7）");
});

// M4/M10：计划门控的两个坑（取消=解禁、长计划看不清）必须在文档里讲明白。
check("M4/M10：README 写明「取消是终态」与「/steward plan 看全文」", () => {
	assert(readme.includes("取消是终态"), "README 要写明取消是终态（否则用户以为取消=解禁）");
	assert(readme.includes("/steward plan"), "README 要给出看完整计划的入口");
	assert(readme.includes("plan.draft.md"), "README 要提到未确认草案落盘位置");
});

// M13/M9：脱敏与窄终端这两条语义也要在文档里落地。
check("M13：README 说明落盘脱敏（status 只留工具名）", () => {
	for (const word of ["currentToolName", "落盘脱敏", "status/<name>.json"]) {
		assert(readme.includes(word), `README 要提到 ${word}`);
	}
	assert(readme.includes("密钥"), "要写明为什么（密钥/用户内容会进明文文件）");
	const status = read("src/workflow/status.ts");
	assert(status.includes("export function redactStatus") || status.includes("function redactStatus"), "status.ts 应当有 redactStatus");
	assert(status.includes("export function clipDisplay") || status.includes("function clipDisplay"), "status.ts 应当有 clipDisplay（M9 与面板共用）");
});

// M12：子命令的三条语义（attach 不改标题 / delivery 用解析后的模式 / switch 认代号）
check("M12：README 写清 attach、delivery、switch 的行为", () => {
	for (const word of ["不会再清掉上沿的任务标题", "不会把半截词写进配置", "认代号", "代号重名时报错"]) {
		assert(readme.includes(word), `README 要提到「${word}」`);
	}
	const index = read("src/extension/steward.ts");
	assert(index.includes("export function parseStewardCommand"), "steward.ts 应当有 parseStewardCommand（子命令解析单独可测）");
	assert(index.includes("export async function runStewardCommand"), "steward.ts 应当有 runStewardCommand（生产与单测共用）");
	assert(index.includes("const want = restText.trim();"), "delivery 必须用解析后的 restText，而不是原串某个字符");
});

// M14：测试基建的口径也要写进文档，否则下次有人再「加用例忘了 await」没人知道。
check("M14：README 写清 unit 的异步/对账口径", () => {
	for (const word of ["异步失败照样计入失败", "源码注册了几条 vs 实际跑了几条", "PI_UNIT_SELF_FAIL=1", "构建目录按运行隔离"]) {
		assert(readme.includes(word), `README 要提到「${word}」`);
	}
	const unit = read("scripts/unit.mjs");
	assert(unit.includes("await fn();"), "check 必须 await 用例");
	assert(unit.includes("const registered ="), "必须有条数对账");
	assert(!/join\(tmpdir\(\), "steward-unit"\)\s*;/.test(unit), "构建目录不能再按固定名写死");
});

// M14：审批的「小额度 / 超时 / 硬上限」在文档里必须写全，且与代码同源。
check("M14：README 的审批说明与 hire.ts 的实际行为一致", () => {
	const hire = read("src/team/hire.ts");
	const types = read("src/team/types.ts");
	for (const word of ["超时只在", "小额度", "自批", "denied-by-timeout", "组建团队"]) {
		if (!["denied-by-timeout"].includes(word)) assert(readme.includes(word), `README 要提到「${word}」`);
	}
	assert(readme.includes("超时只在「≤30% 且总数 ≤8」的小额度时自批"), "README 要写明超时的降级条件");
	// 终态要真的被写过（return 里出现），只出现在类型联合里等于没人会写它。
	assert(/outcome: "denied-by-timeout"/.test(hire), "hire.ts 应有超时拒绝的终态（return 里要写出这个 outcome）");
	assert(hire.includes("if (!verdict.needsApproval)"), "hire.ts 应对小额度免审");
	assert(hire.includes("if (verdict.smallQuota)"), "hire.ts 应在超时时按小额度降级");
	// 阈值必须与 types.ts 的默认值一致（文档里的 30% / 8 不是拍脑袋的数字）
	assert(types.includes("growthApprovalThreshold: 0.3"), "默认增幅阈值应为 0.3");
	assert(types.includes("absoluteApprovalThreshold: 8"), "默认总数阈值应为 8");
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
	const scripts = ["scripts/unit.mjs", "scripts/check-docs.mjs", "scripts/e2e-tui.py", "scripts/role-probe.mjs", "scripts/insert-probe.mjs", "scripts/reply-probe.mjs", "scripts/terminal-probe.mjs", "scripts/generation-probe.mjs"]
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

// 结案表要被 README 指到，否则没人知道它在。
check("结案表：README 指到 docs/REVIEW-RESOLUTION.md", () => {
	assert(readme.includes("docs/REVIEW-RESOLUTION.md"), "README 要链接结案表");
	assert(readme.includes("pnpm check:docs"), "要说明这张表由 check:docs 校验");
});

// 收尾门禁表里的数字必须是真的（上一版写着 12 项，实际 14 项 —— 陈旧记录被审计抓到）。
check("结案表：门禁表里的统计数字与实测一致", () => {
	const table = read("docs/REVIEW-RESOLUTION.md");
	const unitCount = (read("scripts/unit.mjs").match(/^\s*await check\(/gm) ?? []).length;
	const docsCount = (read("scripts/check-docs.mjs").match(/^check\(/gm) ?? []).length;
	const e2eCount = (read("scripts/e2e-tui.py").match(/^\s+add\(/gm) ?? []).length;
	assert(table.includes(`| \`pnpm unit\` | ${unitCount} 项全部通过`), `门禁表写的 unit 条数与脚本不一致（应为 ${unitCount}）`);
	assert(table.includes(`| \`pnpm check:docs\` | ${docsCount} 项全部通过`), `门禁表写的 check:docs 条数与脚本不一致（应为 ${docsCount}）`);
	assert(table.includes(`${e2eCount} PASS`), `门禁表写的 e2e 条数与脚本不一致（应为 ${e2eCount}）`);
	// 「14」这类裸数字容易被顺手改错：至少要求这三行都在。
	for (const key of ["`pnpm unit`", "`pnpm check:docs`", "`pnpm e2e --budget 340`"]) {
		assert(table.includes(key), `门禁表缺少 ${key} 这一行`);
	}
});

console.log();
if (failed > 0) {
	console.log(`${failed} 项失败`);
	process.exit(1);
}
console.log("全部通过");
