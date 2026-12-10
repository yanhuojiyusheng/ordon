import { expect, it } from "vitest";
import { LiveContext } from "../../src/extension/retention.js";
import { runStewardCommand } from "../../src/index.js";
import { stewardPaths } from "../../src/project/paths.js";
import { getStatus, hireMembers, loadTeam, saveTeam } from "../../src/team/team.js";
import { DEFAULT_CONFIG } from "../../src/team/types.js";
import * as focusLogModule from "../../src/tui/focus-log.js";
import { FOCUS_WINDOW_ROWS } from "../../src/tui/focus-log.js";
import * as uiModule from "../../src/tui/ui.js";
import { cleanGhost } from "../../src/tui/ui.js";
import { StewardRuntime } from "../../src/workflow/runtime.js";
import * as statusModule from "../../src/workflow/status.js";
import { visibleWidth, stripTerminalSequences as stripAnsi } from "@earendil-works/pi-tui";
import { hireApproved } from "../helpers/team-factory.js";
import { freshProject } from "../helpers/fixture.js";

import {
	mkdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import {
	join,
} from "node:path";
import { fileURLToPath } from "node:url";


/** 仓库根目录（旧 `scripts/unit/helpers.mjs` 的 `root`）。 */
const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
/** 这些用例大量直接取数组末项/首项；越界即用例自身前置失效，统一在这里抛错而不是靠 `!`。 */
const at = <T>(list: readonly T[] | undefined, index: number): T => {
	const one = list?.[index];
	if (one === undefined) throw new Error(`列表缺少第 ${index} 项`);
	return one;
};
const first = <T>(list: readonly T[] | undefined): T => at(list, 0);
/** `String.prototype.isWellFormed` 属 ES2024，本仓 lib 未含；按规范语义自己判孤立代理对。 */
const wellFormed = (text: string): boolean => {
	for (let i = 0; i < text.length; i += 1) {
		const code = text.charCodeAt(i);
		if (code >= 0xd800 && code <= 0xdbff) {
			const next = text.charCodeAt(i + 1);
			if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
			i += 1;
		} else if (code >= 0xdc00 && code <= 0xdfff) {
			return false;
		}
	}
	return true;
};
type TrackedState = NonNullable<ReturnType<typeof statusModule.StatusTracker.prototype.get>>;
const st = (tracker: { get(name: string): TrackedState | undefined }, name: string): TrackedState => {
	const one = tracker.get(name);
	if (one === undefined) throw new Error(`缺少 ${name} 的状态`);
	return one;
};
const last = <T>(list: readonly T[] | undefined): T => {
	if (list === undefined || list.length === 0) throw new Error("空列表没有末项");
	return at(list, list.length - 1);
};

it("聚焦：流式输出只在原始换行处分行，工具开始时收起实时标记", () => {
	const { paths } = freshProject("focus-stream");
	const tracker = new statusModule.StatusTracker(paths, DEFAULT_CONFIG, () => {}, () => {});
	tracker.begin("w1");
	tracker.observe("w1", { kind: "text_delta", text: "核对 README.md。\r" });
	tracker.observe("w1", { kind: "text_delta", text: "\n\n  - 第一项！" });
	expect(JSON.stringify(st(tracker, "w1").recent), "标点和跨批次 CRLF 必须保留原来的排版").toBe(JSON.stringify(["核对 README.md。", ""]));
	expect(st(tracker, "w1").lastText, "正写的行保留缩进和标点").toBe("  - 第一项！");
	tracker.observe("w1", { kind: "tool_start", tool: "edit" });
	const afterTool = st(tracker, "w1");
	expect((afterTool.recent ?? []).filter((line) => line === "  - 第一项！").length, "旧行只收进历史一次").toBe(1);
	expect(last(afterTool.recent) === "$ edit" && !afterTool.lastText, "工具详情接在已完成的输出之后").toBeTruthy();
	tracker.observe("w1", { kind: "text_delta", text: "  - 第二项。" });
	tracker.finish("w1");
	expect(last(st(tracker, "w1").recent) === "  - 第二项。" && !st(tracker, "w1").lastText, "结束后只显示已完成的行").toBeTruthy();
});

it("保留：块钉在头部（而不是每次追尾），对话里只有一条", () => {
	const live = new LiveContext();
	const base = [{ role: "user", content: "hi" }];
	const fresh = { state: "[STEWARD ACTIVE team=0 running=0 planned=no]", scope: "s1", pinned: true };
	const once = live.apply("k", base, fresh);
	expect(once.length, "应插进一条块").toBe(base.length + 1);
	expect(once[0]?.role, `块应在最前面：${JSON.stringify(once[0])?.slice(0, 60)}`).toBe("custom");
	// 历史变长（assistant 回复进来）后仍然只有一条、而且还在最前面。
	const grown = [...base, { role: "assistant", content: "ok" }, { role: "user", content: "next" }];
	const twice = live.apply("k", grown, fresh);
	const blocks = twice.filter((m) => m.role === "custom");
	expect(blocks.length, `只能有一条块，实际 ${blocks.length}`).toBe(1);
	expect(twice[0]?.role, "第二轮块也要在最前面").toBe("custom");
	expect(twice.length, "不要重复插入").toBe(grown.length + 1);
});

it("switch：焦点换人后说给谁就派给谁，回 boss 需要显式切回", async () => {
	const { dir } = freshProject("focus");
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	runtime.start();
	const hired = await hireApproved(runtime, [{ name: "w1", codename: "阿岩", role: "worker" }]);
	expect(hired.ok, `hire 失败：${hired.message}`).toBeTruthy();
	expect(runtime.focus, "默认焦点应是 boss").toBe(undefined);
	expect(!runtime.focusOn("nobody").ok, "不存在的成员应被拒").toBeTruthy();
	const switched = runtime.focusOn("w1");
	expect(switched.ok && switched.who === "阿岩", `切换失败：${JSON.stringify(switched)}`).toBeTruthy();
	expect(runtime.focus, "焦点应指向 w1").toBe("w1");
	const back = runtime.focusOn("boss");
	expect(back.ok && runtime.focus === undefined, "boss 应能切回默认").toBeTruthy();
	runtime.stop();
});

it("虚影：流式文本以换行结尾时仍保留预览", () => {
	const { paths } = freshProject("preview-newline");
	const tracker = new statusModule.StatusTracker(paths, DEFAULT_CONFIG, () => {}, () => {});
	tracker.observe("w1", { kind: "text_delta", text: "正在核对 README\n" });
	const status = st(tracker, "w1");
	expect((status.preview?.text ?? "").trimEnd(), "换行结尾不能清空右侧预览").toBe("正在核对 README");
	expect(last(status.recent) === "正在核对 README" && !status.lastText, "聚焦日志已完成这一行").toBeTruthy();
});

it("虚影：模型输出压成一行、去掉 markdown 标记", () => {
	expect(cleanGhost("## 标题\n\n**加粗** 和 `code`"), "markdown 标记没清干净").toBe("标题 加粗 和 code");
	expect(cleanGhost("  \n\n  "), "空白应压成空串").toBe("");
});

const { StewardPanel: PanelForTest, StewardEditor: EditorForTest, focusPrompt: focusPromptOfModule } = uiModule;
/**
 * 聚焦提示的取值入口。本文件同时扮演「补丁前读到红灯」的基线：老实现没有导出 `focusPrompt`，
 * 就按老写法内联复刻（prompt 回调里直接 `lines()`），好让覆盖回原版时这里确实抛 TeamError。
 */
const focusPrompt =
	focusPromptOfModule ??
	((runtime) => {
		const focus = runtime.focus;
		if (!focus) return undefined;
		const row = runtime.lines().find((r) => r.name === focus);
		return `▸ 正在和 ${row ? row.codename : focus} 说话 · /steward switch boss 回到 boss`;
	});
type PanelDeps = ConstructorParameters<typeof PanelForTest>[0];
type PanelTheme = ConstructorParameters<typeof PanelForTest>[1];
interface Row {
	codename: string;
	name: string;
	role: string;
	department: string;
	state: string;
	[key: string]: unknown;
}
const themeOfTest: PanelTheme = { fg: (_c: string, t: string) => t } as unknown as PanelTheme;
/**
 * 面板语言必须由用例显式钉死：默认 `zh` 只是保旧行为，真实链路 `StewardUI` 传的是
 * `langOf(runtime)`（即 `config.language`，默认 `en`）。逐字断言中文的夹具一律写 `"zh"`，
 * en 用例写 `"en"`，两边都不吃默认值。
 */
const panelWith = (
	deps: Record<string, unknown>,
	lang: "zh" | "en",
	bossBusy: () => boolean = () => false,
): InstanceType<typeof PanelForTest> =>
	new PanelForTest(deps as unknown as PanelDeps, themeOfTest, bossBusy, () => lang);
const panelOf = (rows: Row[], focus: string | undefined): InstanceType<typeof PanelForTest> =>
	panelWith({ lines: () => rows, focus }, "zh");
const runRow = (name: string, codename: string, extra: Partial<Row> = {}): Row => ({
	codename,
	name,
	role: "worker",
	department: "core",
	state: "running",
	...extra,
});

it("状态条：恒为面板最后一行，写清对话对象、团队人数、运行数", () => {
	const rows = [
		runRow("w1", "阿岩", { currentTool: "bash", lastText: "正在跑 pnpm test" }),
		runRow("w2", "小满", { state: "idle" }),
	];
	const boss = panelOf(rows, undefined).render(100);
	expect(boss.length, `boss 没有计划时面板只剩一行状态条：${JSON.stringify(boss)}`).toBe(1);
	const head = last(boss);
	expect(head.includes("对话对象 boss"), `状态条没写对话对象：${head}`).toBeTruthy();
	expect(head.includes("2 人"), `状态条没写团队人数：${head}`).toBeTruthy();
	expect(head.includes("1 运行"), `状态条没写运行数：${head}`).toBeTruthy();
	expect(head.startsWith("── steward") && visibleWidth(head) === 100, `无内容挂载时状态条以横线起头并铺满整行：${head}`).toBeTruthy();
	// 成员视图下对话对象要换成那个成员（只显示中文代号，不带英文 id）。
	const member = panelOf(rows, "w1").render(100);
	expect(last(member).includes("对话对象 阿岩") && !last(member).includes("(w1)"), `成员视图没突出当前对象：${last(member)}`).toBeTruthy();
	expect(last(member).startsWith("├─ steward"), `聚焦日志挂在状态条上方时用 ├ 接口：${last(member)}`).toBeTruthy();
	expect(first(member).includes("阿岩 · worker") && !first(member).includes("(w1)"), `聚焦头仅显示中文名字：${first(member)}`).toBeTruthy();
});

it("面板：不再常驻成员名单，异常成员在状态条右侧计数；/steward status 仍给完整名单", async () => {
	const rows = [
		runRow("w1", "阿岩", { currentTool: "bash", preview: { text: "检查中", start: 0 } }),
		runRow("w2", "小满", { department: "体验", role: "manager", state: "idle" }),
		runRow("w3", "老周", { currentTool: "read", role: "reviewer", state: "stuck" }),
		runRow("w4", "小雨", { department: "", role: "planner", state: "dead" }),
	];
	const colors: Array<[string, string]> = [];
	const panel = new PanelForTest({ lines: () => rows } as unknown as PanelDeps, { fg(color: string, text: string) { colors.push([color, text]); return text; } } as unknown as PanelTheme, () => true, () => "zh");
	const lines = panel.render(100);
	expect(lines.length, `名单不再画进面板：${JSON.stringify(lines)}`).toBe(1);
	expect(!rows.some((row) => first(lines).includes(row.codename)), `状态条里不应出现成员名：${first(lines)}`).toBeTruthy();
	expect(first(lines).includes("1 运行") && first(lines).includes("4 人"), `状态条应给出人数与运行数：${first(lines)}`).toBeTruthy();
	expect(first(lines).includes("⚠ 2 异常 · esc 中断"), `卡住与失联合计为异常数，紧挨 esc 提示：${first(lines)}`).toBeTruthy();
	expect(colors.some(([color, text]) => color === "warning" && text.includes("2 异常")), "异常数走 warning 色").toBeTruthy();
	expect(colors.some(([color, text]) => color === "accent" && text === "steward"), "steward 标识走 accent 色").toBeTruthy();
	expect(colors.some(([color, text]) => color === "borderMuted" && /^ ─+$/.test(text)), "填充横线走 borderMuted 色").toBeTruthy();
	const notifications: string[] = [];
	await runStewardCommand("status", {
		runtime: { lines: () => rows, pendingApproval: () => undefined } as unknown as Parameters<typeof runStewardCommand>[1]["runtime"],
		ctx: { ui: { notify: (text: string) => notifications.push(text), confirm: async () => true } } as unknown as Parameters<typeof runStewardCommand>[1]["ctx"],
		reviewPendingHire: async () => {},
	} as unknown as Parameters<typeof runStewardCommand>[1]);
	expect(/core[^\n]*\n[^\n]*1\. 阿岩[^\n]*worker[^\n]*\n[^\n]*2\. 老周[^\n]*reviewer/.test(first(notifications)), "完整名单仍按分组编号列出").toBeTruthy();
});

it("计划框：boss 有计划时挂在状态条上方，标题 + 三态步骤，最多 9 行", () => {
	const steps = Array.from({ length: 10 }, (_, i) => ({ title: `第${i + 1}步`, status: i < 2 ? "done" : i === 2 ? "in_progress" : "pending" }));
	const panel = new PanelForTest(
		{ lines: () => [], bossActivePlan: () => ({ taskId: "t-root", plan: { note: "全局联调", steps, updatedAt: 1 } }) } as unknown as PanelDeps,
		themeOfTest,
		() => false,
		() => "zh",
	);
	const lines = panel.render(80);
	expect(lines.length, `计划框最多 9 行（标题 + 8 步）+ 状态条 1 行，实际 ${lines.length}`).toBe(10);
	expect(first(lines), `计划框标题：${first(lines)}`).toBe("╭─ boss 计划 · 2/10 · 全局联调");
	expect(at(lines, 1) === "│ ✓ 第1步" && lines[3] === "│ ● 第3步" && lines[4] === "│ ○ 第4步", `三态步骤：${JSON.stringify(lines.slice(1, 5))}`).toBeTruthy();
	expect(last(lines).startsWith("├─ steward") && last(lines).includes("对话对象 boss [2/10]"), `状态条在最下方：${last(lines)}`).toBeTruthy();
	for (const width of [30, 56]) {
		expect(panel.render(width).every((line) => visibleWidth(line) <= width), `${width} 列下计划框不超宽`).toBeTruthy();
	}
});

it("虚影：成块换行、空白和标记只产生一个分隔空格（view 卡片与回执摘要共用）", () => {
	const { paths } = freshProject("preview-whitespace");
	const tracker = new statusModule.StatusTracker(paths, DEFAULT_CONFIG, () => {}, () => {});
	tracker.begin("w1");
	tracker.observe("w1", { kind: "text_delta", text: "确认👩‍💻通过" });
	tracker.observe("w1", { kind: "text_delta", text: "\r\n\t> ".repeat(100) });
	tracker.observe("w1", { kind: "text_delta", text: "\r\n\t**新行**" });
	expect((st(tracker, "w1").preview?.text ?? "").trimEnd().endsWith("确认👩‍💻通过 新行"), `跨批次的换行只产生一个分隔空格：${st(tracker, "w1").preview?.text}`).toBeTruthy();
});

it("状态条：成员视图给几行实时日志，状态条压在最下方", () => {
	const rows = [
		runRow("w1", "阿岩", {
			currentTool: "bash",
			lastText: "正在跑 pnpm test",
			recent: ["先看一眼 README", "再跑测试"],
			ghostFresh: true,
		}),
		runRow("w2", "小满", { state: "idle" }),
	];
	const lines = panelOf(rows, "w1").render(100);
	// 聚焦头 + FOCUS_WINDOW_ROWS 行日志 + 状态条
	expect(lines.length, `成员视图行数应恒定，实际 ${lines.length}`).toBe(2 + FOCUS_WINDOW_ROWS);
	expect(lines.at(-2), `正在写的一行贴着状态条：${lines.at(-2)}`).toBe("│ ▸ 正在跑 pnpm test");
	expect(last(lines).includes("对话对象 阿岩") && !lines.join("\n").includes("小满"), `其他成员不再出现在面板：${lines.join("\n")}`).toBeTruthy();
});

it("状态条：窄窗口只留一行状态条，计数不丢、不撑出屏幕", () => {
	const rows = [
		runRow("w1", "阿岩", {
			currentTool: "bash",
			lastText: "我正在把 README 里那段关于安装步骤的描述彻底重写一遍，顺便核对所有命令行示例",
			recent: ["第一句", "第二句"],
			ghostFresh: true,
		}),
		runRow("w2", "小满", { state: "idle" }),
	];
	for (const width of [40, 56, 59]) {
		for (const focus of ["w1", undefined]) {
			const lines = panelOf(rows, focus).render(width);
			expect(lines.length, `${width} 列下聚焦日志折叠、只剩状态条`).toBe(1);
			expect(first(lines).includes("对话对象"), `${width} 列下要保留对话对象`).toBeTruthy();
			expect(lines.every((line) => visibleWidth(line) <= width), `${width} 列下面板超宽`).toBeTruthy();
		}
	}
	const narrow = first(panelOf(rows, undefined).render(56));
	expect(narrow.includes("2 人") && narrow.includes("1 运行") && visibleWidth(narrow) === 56, `56 列下计数完整并铺满：${narrow}`).toBeTruthy();
});

it("编辑器：paddingX 至少 1，避免第一个字符被左侧竖线盖住", () => {
	// 只验约定：工厂里传的是 paddingX:1，且 setPaddingX 不会把 1 降回去。
	// 真起 CustomEditor 需要完整 TUI 环境，这一条留给 e2e 的真屏断言。
	const source = readFileSync(join(repoRoot, "src/tui/ui.ts"), "utf8");
	expect(source.includes("{ paddingX: 1 }"), "工厂没有用 paddingX: 1").toBeTruthy();
	expect(source.includes("super.setPaddingX(Math.max(1, padding))"), "setPaddingX 没有把 0 抬到 1").toBeTruthy();
});

it("虚影：工具开始后不清空（否则干活那几分钟面板一片空白）", () => {
	const { StatusTracker } = statusModule;
	const dir = freshProject("ghosttool").dir;
	const tracker = new StatusTracker(stewardPaths(dir), DEFAULT_CONFIG, () => {}, () => {});
	tracker.observe("w1", { kind: "text_delta", text: "先核对 README 的原文" });
	expect(st(tracker, "w1")?.preview?.text.includes("核对"), "吐字应留下虚影").toBeTruthy();
	tracker.observe("w1", { kind: "tool_start", tool: "bash", args: { command: "git status --short" } });
	expect(st(tracker, "w1")?.preview?.text.includes("核对"), "工具开始后虚影不该被清空").toBeTruthy();
	expect(st(tracker, "w1")?.currentTool, "工具执行期间仍记录当前动作").toBe("bash git status --short");
	tracker.observe("w1", { kind: "tool_end", tool: "bash" } as unknown as Parameters<typeof tracker.observe>[1]);
	tracker.observe("w1", { kind: "text_delta", text: "确认。再核对！" });
	tracker.finish("w1");
	const status = st(tracker, "w1");
	expect((status.preview?.text ?? ""), "预览跨工具与句末标点延续").toBe("先核对 README 的原文 确认。再核对！");
	const lines = panelOf([runRow("w1", "阿岩", status as unknown as Partial<Row>)], "w1").render(100);
	expect(lines.includes("│   $ bash git status --short"), `工具结束后仍可在聚焦日志回看详情：${JSON.stringify(lines)}`).toBeTruthy();
	const stored = getStatus(stewardPaths(dir), "w1");
	expect(stored?.preview === undefined && stored?.recent === undefined, "预览和工具日志不能落盘").toBeTruthy();
});

it("滚动窗口：行数恒定（多一行都不给，否则 alt-screen 会整屏重排=闪）", () => {
	const { focusWindow } = focusLogModule;
	const short = focusWindow(["说了一句"], "正在说", FOCUS_WINDOW_ROWS, 40);
	expect(short.lines.length, `短内容也要补满 ${FOCUS_WINDOW_ROWS} 行，实际 ${short.lines.length}`).toBe(FOCUS_WINDOW_ROWS);
	expect(short.hidden, "没超出就不该报卷走").toBe(0);
	const long = focusWindow(Array.from({ length: 30 }, (_, i) => `第 ${i} 句`), undefined, FOCUS_WINDOW_ROWS, 40);
	expect(long.lines.length, `超长也要正好 ${FOCUS_WINDOW_ROWS} 行，实际 ${long.lines.length}`).toBe(FOCUS_WINDOW_ROWS);
	expect(long.hidden, `卷走行数应等于总行数减窗口高度，实际 ${long.hidden}`).toBe(22);
	expect(last(long.lines), `最后一行应是最新一句，实际「${last(long.lines)}」`).toBe("第 29 句");
});

it("滚动窗口：按显示宽度折行（中文 2 格，不能按字符数切）", () => {
	const { wrapDisplay, focusWindow } = focusLogModule;
	const text = "一二👩‍💻e\u0301三四五六七八九十";
	const lines = wrapDisplay(text, 6);
	expect(lines.every((line) => visibleWidth(line) <= 6), `每行不超过 6 格：${JSON.stringify(lines)}`).toBeTruthy();
	expect(first(lines) === "一二👩‍💻" && at(lines, 1).startsWith("e\u0301") && lines.join("") === text, "折行不能拆开 emoji 和带重音的字").toBeTruthy();
	const win = focusWindow(["带标点。", ""], "\t  这一行还在写！", 4, 30);
	expect(win.live, "最后一行是正在写的").toBe(true);
	expect(win.lines.at(-2) === "" && last(win.lines) === "      这一行还在写！", `空行和缩进应保留：${JSON.stringify(win.lines)}`).toBeTruthy();
});

it("滚动窗口：一句没说但工具在跑时，窗口显示当前动作（不能全空）", () => {
	const { focusWindow } = focusLogModule;
	const win = focusWindow([], undefined, 8, 60, "$ bash git status --short");
	expect(win.lines.length, "行数仍恒定").toBe(8);
	expect(last(win.lines), `最后一行应是当前动作，实际「${last(win.lines)}」`).toBe("$ bash git status --short");
	const idle = focusWindow([], undefined, 8, 60, undefined);
	expect(idle.lines.every((l) => l === ""), "完全没事的时候允许空窗口").toBeTruthy();
});

it("工具详情：压成一行人话（否则面板只有 `bash` 两个字）", () => {
	const { describeTool } = statusModule;
	expect(describeTool("bash", { command: "git status --short" }), describeTool("bash", { command: "git status --short" })).toBe("bash git status --short");
	expect(describeTool("edit", { path: "README.md" }), describeTool("edit", { path: "README.md" })).toBe("edit README.md");
	expect(describeTool("bash", {}), "没有参数就只显示工具名").toBe("bash");
	const long = describeTool("bash", { command: "x".repeat(200) });
	expect(long.length, `详情要截断，实际 ${long.length} 字`).toBeLessThanOrEqual(66);
	expect(!long.includes("\n"), "换行要压成空格").toBeTruthy();
	expect(describeTool("create_task", { target: "w1", goal: "重构登录页", isolate: true }), describeTool("create_task", { target: "w1", goal: "重构登录页", isolate: true })).toBe("create_task → w1: 重构登录页 [隔离]");
	expect(describeTool("create_task", { target: "w1", task: "兼容历史日志" }), describeTool("create_task", { target: "w1", task: "兼容历史日志" })).toBe("create_task → w1: 兼容历史日志");
	expect(describeTool("finish_task", { taskId: "T-12", outcome: "done", summary: "验收通过" }), describeTool("finish_task", { taskId: "T-12", outcome: "done", summary: "验收通过" })).toBe("finish_task T-12 结单 验收通过");
	expect(describeTool("hire", { members: [{ name: "w1", codename: "阿岩" }, { name: "w2", codename: "小李" }] }), describeTool("hire", { members: [{ name: "w1", codename: "阿岩" }, { name: "w2", codename: "小李" }] })).toBe("hire 阿岩(w1)、小李(w2)");
	expect(describeTool("wait", { mode: "all", tasks: ["T-1", "T-2"] }), describeTool("wait", { mode: "all", tasks: ["T-1", "T-2"] })).toBe("wait all [T-1,T-2]");
	expect(describeTool("worktree", { action: "merge", taskId: "T-12" }), describeTool("worktree", { action: "merge", taskId: "T-12" })).toBe("worktree merge T-12");
	expect(describeTool("talk", { target: "w1", taskId: "T-9", text: "补一行测试" }), describeTool("talk", { target: "w1", taskId: "T-9", text: "补一行测试" })).toBe("talk → w1 (T-9): 补一行测试");
	expect(describeTool("talk", { target: "w1", text: "收到" }), describeTool("talk", { target: "w1", text: "收到" })).toBe("talk → w1: 收到");
	expect(describeTool("plan", {
			steps: [
				{ title: "读代码", status: "done" },
				{ title: "改逻辑", status: "in_progress" },
				{ title: "跑单测", status: "pending" },
			],
		}), describeTool("plan", {
			steps: [
				{ title: "读代码", status: "done" },
				{ title: "改逻辑", status: "in_progress" },
				{ title: "跑单测", status: "pending" },
			],
		})).toBe("plan 1/3 · 改逻辑");
	expect(describeTool("update_task", { taskId: "t-12", goal: "补充单测" }), describeTool("update_task", { taskId: "t-12", goal: "补充单测" })).toBe("update_task t-12: 补充单测");
	// 详情截断不能切出半个代理对（裸 slice 会留下孤立 high surrogate）：R-23。
	const cut = describeTool("bash", { command: `${"x".repeat(59)}😀尾巴` });
	expect(wellFormed(cut), `工具详情不得切出孤立代理对：${JSON.stringify(cut)}`).toBeTruthy();
	expect(cut.length, `工具详情预算不变：${cut.length}`).toBeLessThanOrEqual("bash ".length + 60);
});

it("状态条与聚焦视图：展示 boss [k/N]、成员 k/N、空闲步骤名回退及聚焦步骤树", () => {
	const bossPlan = {
		note: "统筹两步走",
		steps: [
			{ title: "立项", status: "done" },
			{ title: "验收", status: "in_progress" },
		],
		updatedAt: 1000,
	};
	const memberPlan = {
		note: "定位核心逻辑",
		steps: [
			{ title: "读配置", status: "done" },
			{ title: "修补分支", status: "in_progress" },
			{ title: "验证回归", status: "pending" },
		],
		updatedAt: 2000,
	};
	const rows = [
		runRow("w1", "顾远", {
			state: "idle",
			planDone: 1,
			planTotal: 3,
			planCurrent: "修补分支",
			plan: memberPlan,
		}),
	];
	const panel = new PanelForTest(
		{
			lines: () => rows,
			focus: undefined,
			bossActivePlan: () => ({ taskId: "t-root", plan: bossPlan }),
		} as unknown as PanelDeps,
		themeOfTest,
		() => false,
		() => "zh",
	);
	const bossLines = panel.render(100);
	expect(last(bossLines).includes("对话对象 boss [1/2]"), `Boss 状态条应显示 [k/N]：${last(bossLines)}`).toBeTruthy();
	expect(bossLines[0], `计划框标题带进度与备注：${bossLines[0]}`).toBe("╭─ boss 计划 · 1/2 · 统筹两步走");
	expect(bossLines[1] === "│ ✓ 立项" && bossLines[2] === "│ ● 验收", `计划框逐步列出三态：${JSON.stringify(bossLines)}`).toBeTruthy();
	expect(!bossLines.join("\n").includes("顾远"), "boss 视图不再列成员行").toBeTruthy();

	const focusedPanel = new PanelForTest(
		{
			lines: () => rows,
			focus: "w1",
		} as unknown as PanelDeps,
		themeOfTest,
		() => false,
		() => "zh",
	);
	const focusLines = focusedPanel.render(100);
	expect(focusLines[0], `聚焦头：${focusLines[0]}`).toBe("╭─ ○ 顾远 · worker/core · idle · 1/3");
	expect(focusLines[1] === "│ 定位核心逻辑" &&
			focusLines[2] === "│ ✓ 读配置" &&
			focusLines[3] === "│ ● 修补分支" &&
			focusLines[4] === "│ ○ 验证回归", `/steward switch 聚焦视图应渲染紧凑三态步骤树：\n${focusLines.join("\n")}`).toBeTruthy();
});

it("聚焦：switch 后保留段落和代码缩进，工具开始后不重复输出", async () => {
	const { dir, paths } = freshProject("focus-panel");
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "lin", codename: "小林", role: "worker", department: "core" }]);
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss() {} });
	const panel = new PanelForTest(runtime as unknown as PanelDeps, themeOfTest, () => false, () => "zh");
	await runStewardCommand("switch lin", {
		runtime,
		ui: { attach() {}, refresh() {} },
		ctx: { ui: { notify() {} } },
	} as unknown as Parameters<typeof runStewardCommand>[1]);
	runtime.tracker.begin("lin");
	runtime.tracker.observe("lin", { kind: "text_delta", text: "先看 README.md。\n\n```ts\n  run();" });
	let lines = panel.render(80);
	expect(lines.slice(5, 9).join("\n"), `切换后应保留输出格式：${JSON.stringify(lines)}`).toBe("│   先看 README.md。\n│\n│   ```ts\n│ ▸   run();");
	runtime.tracker.observe("lin", { kind: "tool_start", tool: "edit" });
	lines = panel.render(80);
	const fence = lines.indexOf("│   ```ts");
	expect(fence >= 0 && lines[fence + 1] === "│     run();" && lines[fence + 2] === "│   $ edit", `工具详情追加在上一行之后，实时标记消失：${JSON.stringify(lines)}`).toBeTruthy();
	runtime.stop();
});

it("M14：异步用例里的断言失败会被计入失败，而不是被吞掉", async () => {
	// 用一个「一定会抛」的异步用例，确认 check 真的 await 了它。
	// 这里不能调 check（会污染汇总），而是复刻它的形状验证行为。
	let caught = "";
	const checkLike = async (fn: () => unknown | Promise<unknown>) => {
		try {
			await fn();
		} catch (error) {
			caught = (error as Error).message;
		}
	};
	await checkLike(async () => {
		await Promise.resolve();
		throw new Error("async boom");
	});
	expect(caught, `异步抛错被吞掉了（caught=${JSON.stringify(caught)}）`).toBe("async boom");
});

it("虚影：重启/reload 从会话回填时标定 settledEnd（view 卡片直接停在末帧）", () => {
	const { paths } = freshProject("preview-settled-reload");
	mkdirSync(paths.sessions, { recursive: true });
	const sessPath = join(paths.sessions, "w1.jsonl");
	const oldHistory = "已完成旧任务核对：全部 484 项单测与 23 项文档校验均已通过，待进一步验证。";
	writeFileSync(
		sessPath,
		`${JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: oldHistory }] } })}\n`,
		"utf8",
	);
	const recovered = statusModule.hydrateMemberOutputFromSession(sessPath);
	expect(recovered.preview && recovered.preview.settledEnd === recovered.preview.start + recovered.preview.text.trimEnd().length, `hydrate 应设置 settledEnd：${JSON.stringify(recovered.preview)}`).toBeTruthy();
});

// ---------------------------------------------------------------- 常驻状态栏 / 聚焦提示读盘失败兜底
/**
 * 造一份「真实运行时 + 真实坏 team.json」的夹具：先正常组队，再把花名册写成坏 JSON。
 * 返回 `repair()` 修好文件（模拟用户/宿主把数据补回来），用于断言下一帧自动恢复。
 */
const brokenTeamFixture = async (tag: string, { focus }: { focus?: string } = {}) => {
	const { dir } = freshProject(tag);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	runtime.start();
	const hired = await hireApproved(runtime, [{ name: "w1", codename: "阿岩", role: "worker" }]);
	expect(hired.ok, `hire 失败：${hired.message}`).toBeTruthy();
	const { paths } = runtime;
	const good = readFileSync(paths.team, "utf8");
	if (focus) {
		const switched = runtime.focusOn(focus);
		expect(switched.ok, `聚焦失败：${JSON.stringify(switched)}`).toBeTruthy();
	}
	writeFileSync(paths.team, "{ 这 不 是 JSON", "utf8");
	return {
		runtime,
		repair: () => writeFileSync(paths.team, good, "utf8"),
		stop: () => runtime.stop(),
	};
};

it("兜底：坏 team.json 时状态条不抛，降级为可读提示且状态条仍是完整一行", async () => {
	const fx = await brokenTeamFixture("panel-broken-team");
	const panel = new PanelForTest(fx.runtime as unknown as PanelDeps, themeOfTest, () => false, () => "zh");
	const colors: Array<[string, string]> = [];
	const painted = new PanelForTest(fx.runtime as unknown as PanelDeps, { fg: (color: string, text: string) => (colors.push([color, text]), text) } as unknown as PanelTheme, () => false, () => "zh");
	try {
		// 冷启动即坏：旧实现直接抛 TeamError（pi-tui 定时渲染会因此把宿主带走）。
		for (const width of [140, 100, 40, 30]) {
			const lines = panel.render(width);
			expect(lines.length, `${width} 列下失败态也应只画一行状态条，实际 ${lines.length}`).toBe(1);
			expect(lines.every((line) => visibleWidth(line) <= width), `${width} 列下兜底行不得超宽`).toBeTruthy();
			const text = stripAnsi(first(lines));
			expect(text.includes("steward") && text.includes("团队数据读取失败"), `兜底行应保留 steward 标识与原因：${text}`).toBeTruthy();
			expect(!/\n/.test(text) && !text.includes("at parseTeam"), `兜底行不得夹堆栈：${text}`).toBeTruthy();
			expect(!text.includes("undefined") && !text.includes("[object"), `兜底行不得出现序列化残留：${text}`).toBeTruthy();
			// 窄窗口靠 segLine 按显示列截断，不能整行丢掉：内容必须非空且仍以 steward 起头。
			expect(text.trim().length > 4 && text.startsWith("── steward"), `${width} 列下兜底行不得被裁空：${JSON.stringify(text)}`).toBeTruthy();
			// 切回 boss 的指引是固定段：只要这一行画得下固定段，就不得丢掉它。
			if (width >= 100) {
				expect(text.includes("/steward switch boss 回到 boss"), `${width} 列下必须保留切回 boss 的指引：${text}`).toBeTruthy();
				expect(text.includes("esc 退出"), `${width} 列下必须保留 esc 提示：${text}`).toBeTruthy();
			}
			if (width >= 140) {
				// 够宽时把原因摘要接在后面排障（复用 fault.ts 的 summarizeTuiError）。
				expect(text.includes("TeamError") && text.includes("invalid JSON in team"), `宽窗口应保留原因摘要：${text}`).toBeTruthy();
			}
		}
		const lines = painted.render(100);
		expect(colors.some(([c, t]) => c === "warning" && t.includes("团队数据读取失败")), `错误提示走 warning 色：${JSON.stringify(colors.slice(0, 4))}`).toBeTruthy();
		expect(colors.some(([c]) => c === "accent"), "steward 标识走 accent 色").toBeTruthy();
		expect(lines.length, "配色失败也不得少画行").toBe(1);

		// 宽窄两种状态栏都要能画：≥60 与 <60 都只一行且给出 esc 提示（宽时）。
		const wide = stripAnsi(first(panel.render(80)));
		expect(wide.includes("esc 退出") || wide.includes("esc 中断"), `宽状态栏应保留 esc 提示：${wide}`).toBeTruthy();
		const narrow = stripAnsi(first(panel.render(40)));
		expect(narrow.startsWith("── steward"), `窄状态栏仍以 steward 起头：${narrow}`).toBeTruthy();

		// 窄窗口 44–59 列在 boss 焦点下也必须保住「团队数据读取失败」与 esc，不能为了重复提示 switch boss 把错误藏掉。
		for (const width of [44, 50, 59]) {
			const bossNarrow = stripAnsi(first(panel.render(width)));
			expect(bossNarrow.includes("团队数据读取失败") && bossNarrow.includes("esc 退出"), `boss 焦点 ${width} 列应保留错误与 esc：${bossNarrow}`).toBeTruthy();
			expect(visibleWidth(bossNarrow), `boss 焦点 ${width} 列不得超宽`).toBeLessThanOrEqual(width);
		}

		// 修好文件：下一帧自动恢复正常内容，不需要重启或按键。
		fx.repair();
		const recovered = stripAnsi(first(panel.render(100)));
		expect(!recovered.includes("团队数据读取失败"), `修复后不应粘住错误提示：${recovered}`).toBeTruthy();
		expect(recovered.includes("对话对象 boss") && recovered.includes("人 · "), `修复后应恢复常规状态条：${recovered}`).toBeTruthy();
	} finally {
		fx.stop();
	}
});

it("兜底：坏 team.json 且聚焦成员时，聚焦提示与编辑器渲染都不抛、键入仍可用", async () => {
	const fx = await brokenTeamFixture("panel-broken-team-focus", { focus: "w1" });
	try {
		const hinted = focusPrompt(fx.runtime, "zh");
		// 读盘已失败，中文代号取不到，但「说给谁」必须照旧写出来（退化成内部 name）。
		expect((hinted ?? "").startsWith("▸ 正在和 w1 说话"), `聚焦提示应照旧说出说给谁：${hinted}`).toBeTruthy();
		expect((hinted ?? "").includes("团队数据读取失败"), `聚焦提示应补一句数据读取失败：${hinted}`).toBeTruthy();
		expect(!(hinted ?? "").includes("invalid JSON in team.json"), `提示行不放堆栈/长原因（留给状态条）：${hinted}`).toBeTruthy();

		// 真实编辑器：render 不得抛，键入后仍可继续输入（输入框没被兜底拖死）。
		const tui = { terminal: { rows: 24, columns: 80 }, requestRender: () => {} } as unknown as ConstructorParameters<typeof EditorForTest>[0];
		const keys = { matches: (_data: string, action: string) => action === "app.interrupt" && _data === "\x1b" };
		const keybindings = {
			matches: (data: string, action: string) => keys.matches(data, action),
			get: () => undefined,
			keys: new Map(),
			reverseLookup: () => [],
			isBareKey: () => false,
		};
		const editorTheme = {
			borderColor: (t: string) => t,
			selectList: { selected: (t: string) => t, unselected: (t: string) => t, match: (t: string) => t, description: (t: string) => t },
		};
		const editor = new EditorForTest(tui, editorTheme as unknown as ConstructorParameters<typeof EditorForTest>[1], keybindings as unknown as ConstructorParameters<typeof EditorForTest>[2], {
			escape: () => false,
			themeOf: () => ({ fg: (_c: string, t: string) => t }),
			prompt: () => focusPrompt(fx.runtime, "zh"),
		} as unknown as ConstructorParameters<typeof EditorForTest>[3]);
		// 旧实现：prompt 回调里 `lines()` 抛 TeamError，render 直接炸。
		for (const width of [80, 40]) {
			const lines = editor.render(width);
			expect(lines.length, `${width} 列下编辑器必须画出行`).toBeGreaterThan(0);
			const text = stripAnsi(lines.join("\n"));
			expect(text.includes("正在和 w1 说话"), `${width} 列下提示行仍在：${text}`).toBeTruthy();
			expect(lines.every((line) => visibleWidth(line) <= width), `${width} 列下编辑器不得超宽`).toBeTruthy();
		}
		editor.handleInput("a");
		expect(editor.getText(), `错误态下键入仍应进入输入框，实际 ${JSON.stringify(editor.getText())}`).toBe("a");
		editor.handleInput("b");
		expect(editor.getText(), `连续键入应可用，实际 ${JSON.stringify(editor.getText())}`).toBe("ab");
		// 面板与编辑器共用同一份运行时：坏数据下面板也必须能画（聚焦成员是窄窗口空 body 分支）。
		const panel = new PanelForTest(fx.runtime as unknown as PanelDeps, themeOfTest, () => false, () => "zh");
		expect(panel.render(40).length, "聚焦失败态下面板仍只画状态条").toBe(1);

		// 修好文件后下一帧自动回到正常提示。
		fx.repair();
		const fixed = focusPrompt(fx.runtime, "zh");
		expect(!(fixed ?? "").includes("团队数据读取失败") && (fixed ?? "").includes("/steward switch boss"), `修复后提示应恢复常规文案：${fixed}`).toBeTruthy();
	} finally {
		fx.stop();
	}
});

// ---------------------------------------------------------------- 编辑器提示行：配色失败也不得超宽
/** 提示行够长，任何一条未裁剪分支都会在 40 列下超宽。 */
const LONG_HINT = "▸ 正在和 阿岩(project-survey-with-a-very-long-name) 说话 · /steward switch boss 回到 boss";

const makeEditor = (options: Record<string, unknown> = {}): InstanceType<typeof EditorForTest> => {
	const tui = { terminal: { rows: 24, columns: 80 }, requestRender: () => {} } as unknown as ConstructorParameters<typeof EditorForTest>[0];
	const keybindings = {
		matches: () => false,
		get: () => undefined,
		keys: new Map(),
		reverseLookup: () => [],
		isBareKey: () => false,
	};
	const editorTheme = {
		borderColor: (t: string) => t,
		selectList: { selected: (t: string) => t, unselected: (t: string) => t, match: (t: string) => t, description: (t: string) => t },
	};
	return new EditorForTest(tui, editorTheme as unknown as ConstructorParameters<typeof EditorForTest>[1], keybindings as unknown as ConstructorParameters<typeof EditorForTest>[2], { escape: () => false, prompt: () => LONG_HINT, ...options } as unknown as ConstructorParameters<typeof EditorForTest>[3]);
};

it("M9：编辑器提示行在 themeOf 缺失/抛错、fg 抛错时都只画已裁剪的同一行，且不超宽", () => {
	// 三种配色失败情形 × 宽度 1/30/40：两条返回分支（上色分支与纯文本分支）都必须 ≤ width。
	const variants = {
		"themeOf 缺失": {},
		"themeOf 抛错": { themeOf: () => { throw new Error("theme boom"); } },
		"fg 抛错": { themeOf: () => ({ fg: () => { throw new Error("fg boom"); } }) },
	};
	const seen: Record<number, string> = {};
	for (const [name, options] of Object.entries(variants)) {
		const editor = makeEditor(options);
		for (const width of [1, 30, 40]) {
			const lines = editor.render(width);
			expect(lines.length, `${name} / ${width} 列：编辑器必须画出行`).toBeGreaterThan(0);
			for (const line of lines) {
				expect(visibleWidth(line), `${name} / ${width} 列下超宽（${visibleWidth(line)}）：${stripAnsi(line)}`).toBeLessThanOrEqual(width);
			}
			// 宽度 ≥ 30 时提示行必须还在并带省略号（窄到 1 列连省略号都放不下，允许整行省略）。
			const hintLine = stripAnsi(first(lines));
			if (width >= 30) expect(hintLine.includes("正在和") && hintLine.endsWith("…"), `${name} / ${width} 列：提示行应裁剪后仍可见：${hintLine}`).toBeTruthy();
			// 键入仍可用：兜底分支不得碰输入状态。
			editor.handleInput("x");
			expect(editor.getText().includes("x"), `${name} / ${width} 列：键入应仍进入输入框`).toBeTruthy();
			editor.setText("");
			// 三条兜底路径必须落到同一条已裁剪纯文本（不能一条裁剪、一条原样）。
			seen[width] ??= hintLine;
			expect(seen[width], `${name} / ${width} 列：兜底分支应与其它配色失败分支返回同一条文本（${JSON.stringify(seen[width])} vs ${JSON.stringify(hintLine)}）`).toBe(hintLine);
		}
	}
	// 光跑用例不算修好：生产代码那行必须真的走裁剪并只回已裁剪文本。
	const source = readFileSync(join(repoRoot, "src/tui/ui.ts"), "utf8");
	expect(source.includes("clipDisplay(` ${hint}`, width)"), "编辑器提示行没有走 clipDisplay").toBeTruthy();
	expect(/return \[clipped, ...lines\];/.test(source), "纯文本分支必须返回已裁剪文本").toBeTruthy();
});

it("优先级：成员焦点下 60–92 列仍完整保留切回指引与 esc，先省装饰再省会话说明", async () => {
	const fx = await brokenTeamFixture("panel-degrade-order", { focus: "w1" });
	try {
		const panel = new PanelForTest(fx.runtime as unknown as PanelDeps, themeOfTest, () => false, () => "zh");
		for (const width of [60, 70, 80, 90, 92]) {
			const text = stripAnsi(first(panel.render(width)));
			expect(text.includes("/steward switch boss 回到 boss"), `${width} 列下必须保留切回指引：${text}`).toBeTruthy();
			expect(text.includes("esc 退出"), `${width} 列下必须保留 esc：${text}`).toBeTruthy();
			expect(visibleWidth(text), `${width} 列下不得超宽（${visibleWidth(text)}）：${text}`).toBeLessThanOrEqual(width);
		}
		// 20–43：恒留段整段放不下，但聚焦成员时至少保住最短命令 `/steward switch boss`。
		for (const width of [20, 25, 30, 40, 43]) {
			const text = stripAnsi(first(panel.render(width)));
			expect(text.includes("/steward switch boss"), `${width} 列下应保留最短切回命令：${text}`).toBeTruthy();
			for (const line of panel.render(width)) expect(visibleWidth(line), `${width} 列下超宽：${stripAnsi(line)}`).toBeLessThanOrEqual(width);
		}
		// 44–59：整段恒留段刚好放得下，此时必须带上「回到 boss」与 esc，而不是退成裸命令。
		for (const width of [44, 50, 52, 59]) {
			const text = stripAnsi(first(panel.render(width)));
			expect(text.includes("/steward switch boss 回到 boss"), `${width} 列下应保留完整切回指引：${text}`).toBeTruthy();
			expect(text.includes("esc 退出"), `${width} 列下应保留 esc：${text}`).toBeTruthy();
			expect(visibleWidth(text), `${width} 列下超宽（${visibleWidth(text)}）：${text}`).toBeLessThanOrEqual(width);
		}
		// 60：装饰与会话说明都先让位——只剩「错误 + 恒留段」，错误仍顶到行首。
		const narrow = stripAnsi(first(panel.render(60)));
		expect(!narrow.startsWith("── steward") && !narrow.includes("正在和 w1 说话"), `60 列应已让出装饰与会话说明：${narrow}`).toBeTruthy();
		expect(narrow.startsWith("团队数据读取失败"), `60 列下错误信息仍要顶到行首：${narrow}`).toBeTruthy();
		// 80：装饰仍让位，会话说明保住了（舍弃顺序固定，不按宽度随机丢）。
		const mid = stripAnsi(first(panel.render(80)));
		expect(!mid.startsWith("── steward") && mid.includes("正在和 w1 说话"), `80 列应保留会话说明、仍让出装饰：${mid}`).toBeTruthy();
		// 90 列：按「先让装饰 → 会话说明 → 最后才省原因」的顺序，原因先于装饰与会话说明保住。
		const richer = stripAnsi(first(panel.render(90)));
		expect(richer.includes("团队数据读取失败") && richer.includes("原因:"), `90 列应优先保住原因摘要：${richer}`).toBeTruthy();
		expect(richer.includes("/steward switch boss 回到 boss") && richer.includes("esc 退出"), `90 列应保留恒留段：${richer}`).toBeTruthy();
	} finally {
		fx.stop();
	}
});

it("兜底：坏 team.json 下真实 `/steward switch boss` 仍能切回 boss 并刷新界面", async () => {
	const fx = await brokenTeamFixture("panel-switch-back", { focus: "w1" });
	try {
		expect(fx.runtime.focus, "夹具应已聚焦成员").toBe("w1");
		// 中文逐字回归：本例断言的「回到 boss」是 zh 文案，夹具显式切到 zh（默认 en 另有覆盖）。
		(fx.runtime.config as { language?: string }).language = "zh";
		const notices: Array<[string | undefined, string]> = [];
		let refreshed = 0;
		const deps = {
			runtime: fx.runtime,
			ui: { refresh: () => (refreshed += 1) },
			ctx: { ui: { notify: (text: string, level: string) => notices.push([level, text]) } },
		};
		await runStewardCommand("switch boss", deps as unknown as Parameters<typeof runStewardCommand>[1]);
		const [level, text] = last(notices) ?? [];
		expect(level, `切回 boss 不应报错：${JSON.stringify([level, text])}`).toBe("info");
		expect(String(text).includes("回到 boss"), `应提示已回到 boss：${text}`).toBeTruthy();
		expect(fx.runtime.focus, `焦点应回到 boss，实际 ${JSON.stringify(fx.runtime.focus)}`).toBe(undefined);
		expect(refreshed, `应刷新界面一次，实际 ${refreshed} 次`).toBe(1);
		// 切回后提示行回到 boss 口径（不再是成员提示）。
		expect(focusPrompt(fx.runtime, "zh"), "回到 boss 后不应再有成员聚焦提示").toBe(undefined);
	} finally {
		fx.stop();
	}
});

// ---------------------------------------------------------------- en：默认英文界面（`config.language` 默认 `en`）
it("en：状态条写 talking to / N members / N running，异常数与 esc 提示同步换语言", () => {
	const rows = [
		runRow("w1", "阿岩", { currentTool: "bash", lastText: "正在跑 pnpm test" }),
		runRow("w2", "小满", { state: "stuck" }),
		runRow("w3", "老周", { role: "reviewer", department: "", state: "dead" }),
		runRow("w4", "小雨", { state: "idle" }),
	];
	const colors: Array<[string, string]> = [];
	const painted = new PanelForTest(
		{ lines: () => rows, focus: undefined } as unknown as PanelDeps,
		{ fg(color: string, text: string) { colors.push([color, text]); return text; } } as unknown as PanelTheme,
		() => true,
		() => "en",
	);
	const boss = panelWith({ lines: () => rows, focus: undefined }, "en", () => true).render(100);
	expect(boss.length, `en 无内容挂载时也只剩状态条：${JSON.stringify(boss)}`).toBe(1);
	const head = first(boss);
	expect(head.startsWith("── steward") && visibleWidth(head) === 100, `en 状态条以横线起头并铺满整行：${head}`).toBeTruthy();
	for (const part of ["talking to boss", "4 members", "1 running", "⚠ 2 alerts · esc interrupt"]) {
		expect(head.includes(part), `en 状态条缺「${part}」：${head}`).toBeTruthy();
	}
	expect(painted.render(100).length, "en 配色注入不得改变行数").toBe(1);
	expect(colors.some(([color, text]) => color === "warning" && text.includes("2 alerts")), `en 异常数仍走 warning：${JSON.stringify(colors.slice(0, 4))}`).toBeTruthy();
	expect(colors.some(([color, text]) => color === "accent" && text === "steward"), "en steward 标识仍走 accent").toBeTruthy();

	const member = panelWith({ lines: () => rows, focus: "w1" }, "en").render(100);
	expect(member.length, `en 聚焦视图行数恒定：${member.length}`).toBe(2 + FOCUS_WINDOW_ROWS);
	expect(first(member), `en 聚焦头：${first(member)}`).toBe("╭─ ● 阿岩 · worker/core · running");
	expect(at(member, member.length - 2), `en 聚焦日志贴着状态条：${at(member, member.length - 2)}`).toBe("│ ▸ 正在跑 pnpm test");
	expect(last(member).includes("talking to 阿岩"), `en 状态条要说给谁：${last(member)}`).toBeTruthy();
	// 单复数：0 / 1 / N 三态（中文侧保持逐字 `${n} 人`）。
	const zero = stripAnsi(first(panelWith({ lines: () => [], focus: undefined }, "en").render(100)));
	expect(zero.includes("no members") && !zero.includes("0 members"), `0 名成员应写 no members：${zero}`).toBeTruthy();
	const single = stripAnsi(first(panelWith({ lines: () => [runRow("w1", "阿岩")], focus: undefined }, "en").render(100)));
	expect(single.includes("1 member") && !single.includes("1 members"), `1 名成员应写 1 member：${single}`).toBeTruthy();
	expect(head.includes("4 members") && !head.includes("4 member "), `N 名成员保持复数：${head}`).toBeTruthy();
	expect(stripAnsi(first(panelWith({ lines: () => [], focus: undefined }, "zh").render(100))).includes("0 人"), "zh 侧仍逐字 0 人").toBeTruthy();
	expect(stripAnsi(first(panelWith({ lines: () => [runRow("w1", "阿岩")], focus: undefined }, "zh").render(100))).includes("1 人"), "zh 侧仍逐字 1 人").toBeTruthy();
	for (const width of [150, 100, 60]) {
		expect(panelWith({ lines: () => rows, focus: undefined }, "en", () => true).render(width).every((line) => visibleWidth(line) <= width), `${width} 列 en 状态条超宽`).toBeTruthy();
	}
});

it("en：计划框标题写 boss plan · k/N · 备注，三态步骤与状态条 [k/N] 同步换语言", () => {
	const steps = Array.from({ length: 10 }, (_, i) => ({ title: `第${i + 1}步`, status: i < 2 ? "done" : i === 2 ? "in_progress" : "pending" }));
	const panel = panelWith(
		{ lines: () => [], bossActivePlan: () => ({ taskId: "t-root", plan: { note: "全局联调", steps, updatedAt: 1 } }) },
		"en",
	);
	const lines = panel.render(80);
	expect(lines.length, `en 计划框最多 9 行 + 状态条 1 行，实际 ${lines.length}`).toBe(10);
	expect(first(lines), `en 计划框标题：${first(lines)}`).toBe("╭─ boss plan · 2/10 · 全局联调");
	expect(at(lines, 1) === "│ ✓ 第1步" && lines[3] === "│ ● 第3步" && lines[4] === "│ ○ 第4步", `en 三态步骤：${JSON.stringify(lines.slice(1, 5))}`).toBeTruthy();
	expect(last(lines).startsWith("├─ steward") && last(lines).includes("talking to boss [2/10]"), `en 状态条在最下方：${last(lines)}`).toBeTruthy();
	for (const width of [30, 56]) {
		expect(panel.render(width).every((line) => visibleWidth(line) <= width), `${width} 列 en 计划框不超宽`).toBeTruthy();
	}
});

it("en：聚焦头写 Boss direct，聚焦提示行说给谁并保留切回指引", async () => {
	const rows = [
		runRow("w1", "阿岩", { currentTool: "bash", lastText: "正在跑 pnpm test", recent: ["先看一眼 README", "再跑测试"], ghostFresh: true }),
		runRow("w3", "老周", { role: "reviewer", department: "", state: "dead" }),
	];
	const focused = panelWith({ lines: () => rows, focus: "w1" }, "en").render(100);
	expect(focused.length, `en 聚焦视图行数恒定：${focused.length}`).toBe(2 + FOCUS_WINDOW_ROWS);
	expect(first(focused), `en 聚焦头：${first(focused)}`).toBe("╭─ ● 阿岩 · worker/core · running");
	expect(at(focused, focused.length - 2), `en 聚焦日志：${at(focused, focused.length - 2)}`).toBe("│ ▸ 正在跑 pnpm test");
	// 部门为空的成员在中文里写「boss 直属」，en 必须同样给出目的地而不是留空。
	const bossDirect = panelWith({ lines: () => rows, focus: "w3" }, "en").render(100);
	expect(first(bossDirect).includes("reviewer/Boss direct · dead"), `en 空部门应写 Boss direct：${first(bossDirect)}`).toBeTruthy();

	const { dir } = freshProject("panel-prompt-en");
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	runtime.start();
	try {
		const hired = await hireApproved(runtime, [{ name: "w1", codename: "阿岩", role: "worker" }]);
		expect(hired.ok, `hire 失败：${hired.message}`).toBeTruthy();
		runtime.focusOn("w1");
		expect(focusPrompt(runtime, "en"), "en 聚焦提示行").toBe("▸ Talking to 阿岩 · /steward switch boss back to boss");
		runtime.focusOn("boss");
		expect(focusPrompt(runtime, "en"), "回 boss 后不再有成员提示").toBe(undefined);
	} finally {
		runtime.stop();
	}
});

it("en：坏 team.json 兜底行写 team data read failed + reason + 切回指引 + esc", async () => {
	const fx = await brokenTeamFixture("panel-broken-team-en");
	const colors: Array<[string, string]> = [];
	const painted = new PanelForTest(
		fx.runtime as unknown as PanelDeps,
		{ fg: (color: string, text: string) => (colors.push([color, text]), text) } as unknown as PanelTheme,
		() => false,
		() => "en",
	);
	try {
		const panel = panelWith(fx.runtime as unknown as Record<string, unknown>, "en");
		for (const width of [160, 140, 120]) {
			const text = stripAnsi(first(panel.render(width)));
			for (const part of ["team data read failed", "reason: ", "TeamError", "/steward switch boss back to boss", "esc exit"]) {
				expect(text.includes(part), `${width} 列 en 兜底行缺「${part}」：${text}`).toBeTruthy();
			}
			expect(visibleWidth(text), `${width} 列 en 兜底行不得超宽（${visibleWidth(text)}）：${text}`).toBeLessThanOrEqual(width);
		}
		// 100 列：先舍装饰，错误、原因、指引、esc 仍在。
		const mid = stripAnsi(first(panel.render(100)));
		expect(mid.includes("team data read failed") && mid.includes("reason: ") && mid.includes("/steward switch boss back to boss") && mid.includes("esc exit"), `100 列 en 兜底行丢掉恒留信息：${mid}`).toBeTruthy();
		expect(visibleWidth(mid), `100 列 en 兜底行不得超宽：${mid}`).toBeLessThanOrEqual(100);
		// 80 列：原因像中文那档一样先让位，但错误 + 指引 + esc 一个都不能少。
		const tight = stripAnsi(first(panel.render(80)));
		expect(tight.includes("team data read failed") && tight.includes("/steward switch boss back to boss") && tight.includes("esc exit"), `80 列 en 兜底行丢掉恒留信息：${tight}`).toBeTruthy();
		expect(visibleWidth(tight), `80 列 en 兜底行不得超宽：${tight}`).toBeLessThanOrEqual(80);
		// 60 列（boss 焦点）：恒留段放不下时先舍「切回指引」（已在 boss），错误与 esc 必须留着。
		const narrow = stripAnsi(first(panel.render(60)));
		expect(narrow.includes("team data read failed") && narrow.includes("esc exit"), `60 列 en 兜底行丢了错误或 esc：${narrow}`).toBeTruthy();
		expect(visibleWidth(narrow), `60 列 en 兜底行不得超宽：${narrow}`).toBeLessThanOrEqual(60);
		// 无残留、无堆栈。
		const wide = stripAnsi(first(panel.render(140)));
		expect(!wide.includes("undefined") && !wide.includes("[object") && !wide.includes("at parseTeam"), `en 兜底行不得夹残留或堆栈：${wide}`).toBeTruthy();
		expect(painted.render(140).length, "en 配色注入不得改变行数").toBe(1);
		expect(colors.some(([color, text]) => color === "warning" && text.includes("team data read failed")), `en 错误提示走 warning：${JSON.stringify(colors.slice(0, 4))}`).toBeTruthy();
		expect(colors.some(([color]) => color === "accent"), "en steward 标识走 accent").toBeTruthy();

		// 修好文件：下一帧自动回到英文常规状态条。
		fx.repair();
		const recovered = stripAnsi(first(panel.render(100)));
		expect(!recovered.includes("team data read failed"), `en 修复后不应粘住错误：${recovered}`).toBeTruthy();
		expect(recovered.includes("talking to boss") && recovered.includes("1 member"), `en 修复后应恢复常规状态条（单数）：${recovered}`).toBeTruthy();
	} finally {
		fx.stop();
	}
});

it("en：聚焦成员时坏 team.json 仍保住切回指引，44 列退到最短命令", async () => {
	const fx = await brokenTeamFixture("panel-broken-team-en-focus", { focus: "w1" });
	try {
		const panel = panelWith(fx.runtime as unknown as Record<string, unknown>, "en");
		for (const width of [140, 100, 80, 60]) {
			const text = stripAnsi(first(panel.render(width)));
			expect(text.includes("/steward switch boss back to boss") && text.includes("esc exit"), `${width} 列 en 聚焦兜底行丢掉恒留段：${text}`).toBeTruthy();
			expect(visibleWidth(text), `${width} 列 en 聚焦兜底行不得超宽（${visibleWidth(text)}）`).toBeLessThanOrEqual(width);
		}
		// 读盘失败取不到中文代号，但「说给谁」照旧写成内部 name（en 文案更长，140 列才排得下会话说明）。
		expect(stripAnsi(first(panel.render(140))).includes("talking to w1"), "en 聚焦兜底行应写读不到代号时的 name").toBeTruthy();
		// 极端窄：整段恒留段放不下，但最短切回命令必须在。
		for (const width of [44, 40, 30]) {
			const text = stripAnsi(first(panel.render(width)));
			expect(text.includes("/steward switch boss"), `${width} 列应保留最短切回命令：${text}`).toBeTruthy();
			for (const line of panel.render(width)) expect(visibleWidth(line), `${width} 列 en 兜底行超宽`).toBeLessThanOrEqual(width);
		}
		// 坏数据下的 en 提示行也照旧说给谁。
		expect(focusPrompt(fx.runtime, "en"), "en 读盘失败时的提示行").toBe("▸ Talking to w1 · team data read failed · /steward switch boss back to boss");
	} finally {
		fx.stop();
	}
});

it("面板：不显式传语言时按 en（与 DEFAULT_CONFIG.language 同口径）", () => {
	const rows = [runRow("w1", "阿岩")];
	const implicit = new PanelForTest({ lines: () => rows, focus: undefined } as unknown as PanelDeps, themeOfTest).render(100);
	expect(last(implicit).includes("talking to boss"), `未传 lang 时必须是英文口径：${last(implicit)}`).toBeTruthy();
	expect(!last(implicit).includes("对话对象"), `默认值不得再回中文：${last(implicit)}`).toBeTruthy();
	const prompt = focusPrompt({ focus: "w1", lines: () => rows } as unknown as Parameters<typeof focusPrompt>[0]);
	expect(prompt?.startsWith("▸ Talking to 阿岩"), `聚焦提示行默认也应是英文：${prompt}`).toBeTruthy();
});
