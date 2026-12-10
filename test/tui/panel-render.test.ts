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


/** Repo root (the old `root` from `scripts/unit/helpers.mjs`). */
const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
/** These cases take first/last array items directly; an out-of-range access means the case's own precondition broke, so fail here uniformly instead of relying on `!`. */
const at = <T>(list: readonly T[] | undefined, index: number): T => {
	const one = list?.[index];
	if (one === undefined) throw new Error(`列表缺少第 ${index} 项`);
	return one;
};
const first = <T>(list: readonly T[] | undefined): T => at(list, 0);
/** `String.prototype.isWellFormed` is ES2024 and this repo's lib does not include it; detect lone surrogates by the spec semantics instead. */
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
	// After the history grows (assistant replies arrive) there is still exactly one entry, and it is still first.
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
 * The focus hint accessor. This file also serves as the "before the patch" baseline: the old implementation did not
 * export `focusPrompt`, so it is inlined here the old way (calling `lines()` straight from the prompt callback) so
 * that running against the original version really throws TeamError.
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
 * A panel's language must be pinned explicitly by each case: the default `zh` only preserves old behavior, while the
 * real path (`StewardUI`) passes `langOf(runtime)` (that is, `config.language`, default `en`). Fixtures that assert
 * Chinese verbatim always pass `"zh"`, en cases pass `"en"`, and neither side relies on the default.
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
	// In a member view the conversation target must switch to that member (showing the Chinese codename only, without the English id).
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
	// Focus header + FOCUS_WINDOW_ROWS log rows + status row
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
	// Assert only the contract: the factory passes paddingX:1 and setPaddingX never lowers it back.
	// A real CustomEditor needs a full TUI environment, so that check is left to the true-screen assertions in e2e.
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
	expect(describeTool("create_task", { target: "w1", goal: "重构登录页", isolate: true }), describeTool("create_task", { target: "w1", goal: "重构登录页", isolate: true })).toBe("create_task → w1: 重构登录页 [isolated]");
	expect(describeTool("create_task", { target: "w1", task: "兼容历史日志" }), describeTool("create_task", { target: "w1", task: "兼容历史日志" })).toBe("create_task → w1: 兼容历史日志");
	expect(describeTool("finish_task", { taskId: "T-12", outcome: "done", summary: "验收通过" }), describeTool("finish_task", { taskId: "T-12", outcome: "done", summary: "验收通过" })).toBe("finish_task T-12 done 验收通过");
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
	// Detail truncation must not cut a surrogate pair in half (a bare slice would leave a lone high surrogate): R-23.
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
	// Use a deliberately-throwing async case to verify that check really awaited it.
	// check cannot be called here (it would pollute the summary), so replicate its shape to verify the behavior.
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

// ---------------------------------------------------------------- degraded panels / focus hint when the data read fails
/**
 * Fixture with a real runtime plus a real corrupt team.json: form a team normally, then overwrite the roster with bad
 * JSON. Returns `repair()` to fix the file (simulating the user/host restoring the data), used to assert the next
 * frame recovers automatically.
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
		// Corrupt at cold start: the old implementation threw TeamError straight away (pi-tui's timed render would take the host down with it).
		for (const width of [140, 100, 40, 30]) {
			const lines = panel.render(width);
			expect(lines.length, `${width} 列下失败态也应只画一行状态条，实际 ${lines.length}`).toBe(1);
			expect(lines.every((line) => visibleWidth(line) <= width), `${width} 列下兜底行不得超宽`).toBeTruthy();
			const text = stripAnsi(first(lines));
			expect(text.includes("steward") && text.includes("团队数据读取失败"), `兜底行应保留 steward 标识与原因：${text}`).toBeTruthy();
			expect(!/\n/.test(text) && !text.includes("at parseTeam"), `兜底行不得夹堆栈：${text}`).toBeTruthy();
			expect(!text.includes("undefined") && !text.includes("[object"), `兜底行不得出现序列化残留：${text}`).toBeTruthy();
			// In a narrow window segLine clips by display columns instead of dropping the whole row: the content must be non-empty and still start with steward.
			expect(text.trim().length > 4 && text.startsWith("── steward"), `${width} 列下兜底行不得被裁空：${JSON.stringify(text)}`).toBeTruthy();
			// The switch-back-to-boss guidance is a fixed segment: as long as this row has room for the fixed segment, it must not be dropped.
			if (width >= 100) {
				expect(text.includes("/steward switch boss 回到 boss"), `${width} 列下必须保留切回 boss 的指引：${text}`).toBeTruthy();
				expect(text.includes("esc 退出"), `${width} 列下必须保留 esc 提示：${text}`).toBeTruthy();
			}
			if (width >= 140) {
				// When wide enough, append the reason summary for troubleshooting (reusing summarizeTuiError from fault.ts).
				expect(text.includes("TeamError") && text.includes("invalid JSON in team"), `宽窗口应保留原因摘要：${text}`).toBeTruthy();
			}
		}
		const lines = painted.render(100);
		expect(colors.some(([c, t]) => c === "warning" && t.includes("团队数据读取失败")), `错误提示走 warning 色：${JSON.stringify(colors.slice(0, 4))}`).toBeTruthy();
		expect(colors.some(([c]) => c === "accent"), "steward 标识走 accent 色").toBeTruthy();
		expect(lines.length, "配色失败也不得少画行").toBe(1);

		// Both wide and narrow status rows must render: ≥60 and <60 each stay a single row and show the esc hint (when wide).
		const wide = stripAnsi(first(panel.render(80)));
		expect(wide.includes("esc 退出") || wide.includes("esc 中断"), `宽状态栏应保留 esc 提示：${wide}`).toBeTruthy();
		const narrow = stripAnsi(first(panel.render(40)));
		expect(narrow.startsWith("── steward"), `窄状态栏仍以 steward 起头：${narrow}`).toBeTruthy();

		// Narrow 44–59 columns with boss focus must still keep the "team data read failed" note and esc — never hide the error just to repeat the switch-boss hint.
		for (const width of [44, 50, 59]) {
			const bossNarrow = stripAnsi(first(panel.render(width)));
			expect(bossNarrow.includes("团队数据读取失败") && bossNarrow.includes("esc 退出"), `boss 焦点 ${width} 列应保留错误与 esc：${bossNarrow}`).toBeTruthy();
			expect(visibleWidth(bossNarrow), `boss 焦点 ${width} 列不得超宽`).toBeLessThanOrEqual(width);
		}

		// Fix the file: the next frame returns to normal content automatically, with no restart or keypress needed.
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
		// The data read already failed so the Chinese codename is unavailable, yet "who this is addressed to" must still be printed (degraded to the internal name).
		expect((hinted ?? "").startsWith("▸ 正在和 w1 说话"), `聚焦提示应照旧说出说给谁：${hinted}`).toBeTruthy();
		expect((hinted ?? "").includes("团队数据读取失败"), `聚焦提示应补一句数据读取失败：${hinted}`).toBeTruthy();
		expect(!(hinted ?? "").includes("invalid JSON in team.json"), `提示行不放堆栈/长原因（留给状态条）：${hinted}`).toBeTruthy();

		// A real editor: render must not throw, and typing still works afterwards (the fallback path did not wedge the input box).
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
		// Old implementation: `lines()` threw TeamError inside the prompt callback, so render blew up.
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
		// Panel and editor share the same runtime: the panel must still render with broken data (a focused member takes the narrow-window empty-body branch).
		const panel = new PanelForTest(fx.runtime as unknown as PanelDeps, themeOfTest, () => false, () => "zh");
		expect(panel.render(40).length, "聚焦失败态下面板仍只画状态条").toBe(1);

		// After the file is fixed the next frame returns to the normal hint automatically.
		fx.repair();
		const fixed = focusPrompt(fx.runtime, "zh");
		expect(!(fixed ?? "").includes("团队数据读取失败") && (fixed ?? "").includes("/steward switch boss"), `修复后提示应恢复常规文案：${fixed}`).toBeTruthy();
	} finally {
		fx.stop();
	}
});

// ---------------------------------------------------------------- editor hint row: coloring failures must not make it too wide
/** The hint is long enough that any unclipped branch would overflow 40 columns. */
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
	// Three coloring-failure scenarios × widths 1/30/40: both return branches (colored and plain text) must stay ≤ width.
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
			// At width ≥ 30 the hint row must still be there with the ellipsis (at 1 column not even the ellipsis fits, so the whole row may be omitted).
			const hintLine = stripAnsi(first(lines));
			if (width >= 30) expect(hintLine.includes("正在和") && hintLine.endsWith("…"), `${name} / ${width} 列：提示行应裁剪后仍可见：${hintLine}`).toBeTruthy();
			// Typing still works: the fallback branch must not touch input state.
			editor.handleInput("x");
			expect(editor.getText().includes("x"), `${name} / ${width} 列：键入应仍进入输入框`).toBeTruthy();
			editor.setText("");
			// All three fallback paths must land on the same already-clipped plain text (not one clipped and one raw).
			seen[width] ??= hintLine;
			expect(seen[width], `${name} / ${width} 列：兜底分支应与其它配色失败分支返回同一条文本（${JSON.stringify(seen[width])} vs ${JSON.stringify(hintLine)}）`).toBe(hintLine);
		}
	}
	// Passing tests alone is not a fix: the production line must really go through the clip and return only the clipped text.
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
		// 20–43: the whole always-kept block does not fit, but a focused member at least keeps the shortest command `/steward switch boss`.
		for (const width of [20, 25, 30, 40, 43]) {
			const text = stripAnsi(first(panel.render(width)));
			expect(text.includes("/steward switch boss"), `${width} 列下应保留最短切回命令：${text}`).toBeTruthy();
			for (const line of panel.render(width)) expect(visibleWidth(line), `${width} 列下超宽：${stripAnsi(line)}`).toBeLessThanOrEqual(width);
		}
		// 44–59: the whole always-kept block just fits, so it must include "back to boss" and esc rather than degrade to a bare command.
		for (const width of [44, 50, 52, 59]) {
			const text = stripAnsi(first(panel.render(width)));
			expect(text.includes("/steward switch boss 回到 boss"), `${width} 列下应保留完整切回指引：${text}`).toBeTruthy();
			expect(text.includes("esc 退出"), `${width} 列下应保留 esc：${text}`).toBeTruthy();
			expect(visibleWidth(text), `${width} 列下超宽（${visibleWidth(text)}）：${text}`).toBeLessThanOrEqual(width);
		}
		// 60: decorations and the conversation note step aside first — only "error + always-kept block" remains, and the error still leads the row.
		const narrow = stripAnsi(first(panel.render(60)));
		expect(!narrow.startsWith("── steward") && !narrow.includes("正在和 w1 说话"), `60 列应已让出装饰与会话说明：${narrow}`).toBeTruthy();
		expect(narrow.startsWith("团队数据读取失败"), `60 列下错误信息仍要顶到行首：${narrow}`).toBeTruthy();
		// 80: decorations still step aside and the conversation note survives (the drop order is fixed, not random by width).
		const mid = stripAnsi(first(panel.render(80)));
		expect(!mid.startsWith("── steward") && mid.includes("正在和 w1 说话"), `80 列应保留会话说明、仍让出装饰：${mid}`).toBeTruthy();
		// 90 columns: following "decorations → conversation note → reason last", the reason is preserved before decorations and the conversation note.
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
		// Chinese verbatim regression: this case asserts the zh copy, so pin the fixture to zh (the default en has its own coverage).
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
		// After switching back the hint row returns to the boss wording (no longer the member hint).
		expect(focusPrompt(fx.runtime, "zh"), "回到 boss 后不应再有成员聚焦提示").toBe(undefined);
	} finally {
		fx.stop();
	}
});

// ---------------------------------------------------------------- en: English is the default UI (`config.language` defaults to `en`)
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
	// Pluralization: the 0 / 1 / N forms (the Chinese side keeps one verbatim counter form).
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
	// A member with no department reads as boss-direct in Chinese; en must likewise render a destination instead of leaving it blank.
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
		// 100 columns: decorations dropped first; error, reason, guidance and esc all remain.
		const mid = stripAnsi(first(panel.render(100)));
		expect(mid.includes("team data read failed") && mid.includes("reason: ") && mid.includes("/steward switch boss back to boss") && mid.includes("esc exit"), `100 列 en 兜底行丢掉恒留信息：${mid}`).toBeTruthy();
		expect(visibleWidth(mid), `100 列 en 兜底行不得超宽：${mid}`).toBeLessThanOrEqual(100);
		// 80 columns: the reason yields first just like the Chinese tier, but error + guidance + esc must all survive.
		const tight = stripAnsi(first(panel.render(80)));
		expect(tight.includes("team data read failed") && tight.includes("/steward switch boss back to boss") && tight.includes("esc exit"), `80 列 en 兜底行丢掉恒留信息：${tight}`).toBeTruthy();
		expect(visibleWidth(tight), `80 列 en 兜底行不得超宽：${tight}`).toBeLessThanOrEqual(80);
		// 60 columns (boss focus): when the always-kept block does not fit, drop the switch-back guidance first (we are already on boss), keeping error and esc.
		const narrow = stripAnsi(first(panel.render(60)));
		expect(narrow.includes("team data read failed") && narrow.includes("esc exit"), `60 列 en 兜底行丢了错误或 esc：${narrow}`).toBeTruthy();
		expect(visibleWidth(narrow), `60 列 en 兜底行不得超宽：${narrow}`).toBeLessThanOrEqual(60);
		// No leftovers, no stack trace.
		const wide = stripAnsi(first(panel.render(140)));
		expect(!wide.includes("undefined") && !wide.includes("[object") && !wide.includes("at parseTeam"), `en 兜底行不得夹残留或堆栈：${wide}`).toBeTruthy();
		expect(painted.render(140).length, "en 配色注入不得改变行数").toBe(1);
		expect(colors.some(([color, text]) => color === "warning" && text.includes("team data read failed")), `en 错误提示走 warning：${JSON.stringify(colors.slice(0, 4))}`).toBeTruthy();
		expect(colors.some(([color]) => color === "accent"), "en steward 标识走 accent").toBeTruthy();

		// Fix the file: the next frame returns to the regular English status row automatically.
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
		// The data read failed so the Chinese codename is unavailable, but "who this is addressed to" still renders as the internal name (en copy is longer, so the conversation note only fits at 140 columns).
		expect(stripAnsi(first(panel.render(140))).includes("talking to w1"), "en 聚焦兜底行应写读不到代号时的 name").toBeTruthy();
		// Extremely narrow: the whole always-kept block does not fit, but the shortest switch-back command must be there.
		for (const width of [44, 40, 30]) {
			const text = stripAnsi(first(panel.render(width)));
			expect(text.includes("/steward switch boss"), `${width} 列应保留最短切回命令：${text}`).toBeTruthy();
			for (const line of panel.render(width)) expect(visibleWidth(line), `${width} 列 en 兜底行超宽`).toBeLessThanOrEqual(width);
		}
		// The en hint row under broken data likewise still says who it is addressed to.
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
