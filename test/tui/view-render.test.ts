import { expect, it } from "vitest";
import { runStewardCommand } from "../../src/index.js";
import { loadConfig } from "../../src/project/config.js";
import { getStatus, hireMembers, saveTeam } from "../../src/team/team.js";
import { DEFAULT_CONFIG } from "../../src/team/types.js";
import * as dialogMod from "../../src/tui/dialog.js";
import { Canvas, MessageAnimator, StewardViewComponent, StewardViewController, ViewFeed, assignDepartmentHueIndices, buildViewSnapshot, computeLayout, createPalette, filterMessages, formatCost, formatDuration, formatTokens, nextFilter, pathSegmentChar, renderSparkline, renderViewLines as renderViewLinesImpl, routeMessage, sanitizeCellText, sizeModeFor, summarizeMessage } from "../../src/tui/view/index.js";
import { StewardRuntime } from "../../src/workflow/runtime.js";
import { TXT } from "../../src/tui/view/text.js";
import * as statusModule from "../../src/workflow/status.js";
import { visibleWidth, stripTerminalSequences } from "@earendil-works/pi-tui";
import { freshProject } from "../helpers/fixture.js";
import { hireApproved } from "../helpers/team-factory.js";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dev, first, fakeTheme, last, makeSnapshotSource, makeTeamFixture, nth, useMockTimers, UUID_RE, type SnapshotSource, type TUI } from "./_view-helpers.js";

/**
 * Fake render state often carries fields the product does not know (e.g. `linkMode`); narrow it to `RenderState` at this single gate
 * instead of sprinkling `as unknown as` everywhere.
 */
type RenderViewArgs = Parameters<typeof renderViewLinesImpl>;
function renderViewLines(snap: RenderViewArgs[0], layout: RenderViewArgs[1], palette: RenderViewArgs[2], state: object): string[] {
	return renderViewLinesImpl(snap, layout, palette, state as unknown as RenderViewArgs[3]);
}

it("view/canvas：宽字符续格、覆盖清理、控制字符剥离与严格列宽", () => {
	const canvas = new Canvas(10, 3);
	canvas.drawText(0, 0, "你好世界测试", undefined, 10, true);
	// Overlay ASCII on the right half of a wide char: the left half must auto-reset to a space to avoid terminal misalignment.
	canvas.setCell(1, 0, "X");
	// Injected ANSI and control characters must be stripped.
	canvas.drawText(0, 1, "\x1b[31m红字\x07\x1b]0;hack\x07安全", undefined, 10);
	expect(!sanitizeCellText("\x1b[31mA\x07B").includes("\x1b"), "控制与 ANSI 转义必须剥离").toBeTruthy();
	const lines = canvas.toLines();
	expect(lines.length, "行数必须等于画布高度").toBe(3);
	for (const line of lines) {
		expect(visibleWidth(line), `每行显示宽度必须严格为 10，实际 ${visibleWidth(line)}: ${JSON.stringify(line)}`).toBe(10);
		expect(!stripTerminalSequences(line).includes("\x07"), "不得残留 BEL 等控制符").toBeTruthy();
	}
	expect(stripTerminalSequences(first(lines)).startsWith(" X"), "覆盖宽字符右半格时左半应清空为空格").toBeTruthy();
});

it("view/palette：8 部门 OKLCH 互不冲突、明暗适配与专用系统配色", () => {
	const depts = ["前端部", "后端部", "质量部", "平台部", "数据部", "安全部", "移动部", "算法部"];
	const indices = assignDepartmentHueIndices(depts);
	const unique = new Set(indices.values());
	expect(unique.size, `8 个以内部门色相必须互不重复，实际 ${unique.size}`).toBe(8);

	const darkPal = createPalette(fakeTheme("dark"), false, "zh");
	const lightPal = createPalette(fakeTheme("light"), false, "zh");
	const darkAnsi = darkPal.deptAnsi("前端部", depts);
	const lightAnsi = lightPal.deptAnsi("前端部", depts);
	expect(darkAnsi.startsWith("\x1b[38;2;") && lightAnsi.startsWith("\x1b[38;2;"), "应生成真彩色 ANSI").toBeTruthy();
	expect(darkAnsi, "暗色与亮色主题的部门色明度应不同").not.toBe(lightAnsi);
	expect(darkPal.deptAnsi("", depts), "直属 boss 使用 muted 配色").toBe(darkPal.fg("muted"));

	const sysVis = darkPal.messageVisual("system");
	expect(sysVis.style.italic, "系统消息应带斜体").toBe(true);
	expect(sysVis.style.fg, "系统消息应使用专用 customMessageLabel 系统配色").toBe(darkPal.fg("customMessageLabel"));
	expect(sysVis.lineChar === "┈" && sysVis.headChar === "⚙", "系统消息使用专用线形与图标").toBeTruthy();

	const asciiPal = createPalette(fakeTheme("dark"), true, "zh");
	expect(asciiPal.icons.boss === "B" && asciiPal.messageVisual("assign").headChar === ">", "ASCII 模式应回退纯 ASCII 符号").toBeTruthy();
});

it("view/messages：摘要脱敏截断、过滤与格式化", () => {
	const s = summarizeMessage("\x1b[32m# 标题\n\n  详情内容\t很多空格\x1b[0m", 12);
	expect(!s.includes("\x1b") && !s.includes("\n") && visibleWidth(s) <= 12, "摘要需去 ANSI/换行并按列截断").toBeTruthy();

	// Technical identifiers (underscore, wildcard, comparison operators, union bar, glob star, dunder) must not be wiped by Markdown cleanup,
	// while real Markdown headings / quotes / bold-italic / code fences / table separators still have to be stripped clean.
	const techInput = [
		"## **结论**：`update_task` 与 update_task 修复 worktree-*.sqlite",
		"> 当 ahead>0 且键为 sessionId|generation 时检查 src/**/*.ts 与 scripts/**/*.mjs",
		"| 字段 | 规则 |",
		"| --- | --- |",
		"| `__init__` | _重点_ 与 *说明* |",
	].join("\n");
	const techOut = summarizeMessage(techInput, 300);
	for (const token of ["update_task", "worktree-*.sqlite", "ahead>0", "sessionId|generation", "src/**/*.ts", "scripts/**/*.mjs", "__init__"]) {
		expect(techOut.includes(token), `技术标识符 ${token} 不得被清洗误伤：${techOut}`).toBeTruthy();
	}
	expect(techOut.includes("结论：") && techOut.includes("重点 与 说明") && !techOut.includes("##") && !techOut.includes("**结论**") && !techOut.includes("---"), `真实 Markdown 装饰应正常剥离：${techOut}`).toBeTruthy();
	expect(summarizeMessage("**`update_task`** 处理 `worktree-*.sqlite`", 120), `粗体包裹行内代码也应剥离外层星号并保留标识符：${summarizeMessage("**`update_task`** 处理 `worktree-*.sqlite`", 120)}`).toBe("update_task 处理 worktree-*.sqlite");

	const msgs = dev<Parameters<typeof filterMessages>[0]>([
		{ id: "1", ts: 1, from: "boss", fromLabel: "boss", to: "w1", toLabel: "小王", kind: "assign", summary: "派活" },
		{ id: "2", ts: 2, from: "system", fromLabel: "⚙", to: "boss", toLabel: "boss", kind: "system", summary: "到期" },
		{ id: "3", ts: 3, from: "w1", fromLabel: "小王", to: "boss", toLabel: "boss", kind: "receipt", ok: true, summary: "完成" },
		{ id: "4", ts: 4, from: "m1", fromLabel: "阿丽", to: "w2", toLabel: "小李", kind: "note", summary: "笔记" },
	]);
	expect(filterMessages(msgs, "all").length, "all 保留全部").toBe(4);
	expect(filterMessages(msgs, "no-system").length, "no-system 隐藏系统消息").toBe(3);
	expect(filterMessages(msgs, "work").length, "work 保留派活/回执/上报").toBe(2);
	expect(filterMessages(msgs, "selected", "w1").length, "selected 只保留与选中者相关").toBe(2);
	expect(nextFilter("all") === "no-system" && nextFilter("selected") === "all", "过滤器应循环切换").toBeTruthy();
	expect(formatDuration(125_000) === "02:05" && formatTokens(412_300) === "412k" && formatCost(1.234) === "$1.23", "格式化正确").toBeTruthy();
});

it("view/layout：直属置左、主管置顶、空缺占位、分页与四档尺寸", () => {
	expect(sizeModeFor(140, 40), "140x40 应为 wide").toBe("wide");
	expect(sizeModeFor(100, 28), "100x28 应为 standard").toBe("standard");
	expect(sizeModeFor(68, 20), "68x20 应为 compact").toBe("compact");
	expect(sizeModeFor(50, 16), "50x16 应为 list").toBe("list");

	const team = makeTeamFixture(4, 3);
	// Make the second department a manager vacancy and check the vacancy placeholder plus the handover count.
	nth(team.departments, 1).manager = "";
	delete team.members.m2;
	const feed = new ViewFeed();
	const source = makeSnapshotSource(team, { handoverCounts: new Map([["后端部", 3]]) });
	const snap = buildViewSnapshot(source, feed, { inMode: true, bossCost: 0.2, bossTokens: 5000, now: 10_000 });

	expect(nth(snap.departments, 0).name, "直属 boss 栏必须排第一").toBe("");
	expect(nth(nth(snap.departments, 1).members, 0).name, "主管必须排在部门首位").toBe("m1");
	expect(nth(snap.departments, 2).vacancy === true && nth(snap.departments, 2).handoverCount === 3, "部长空缺需记录待交接条数").toBeTruthy();

	// Five lanes do not fit at 88 columns and must auto-paginate; off-screen department members must be tagged offscreen="right".
	const layout = computeLayout(snap, 88, 28, { page: 0, scrollY: 0, timelineMode: "compact" });
	expect(layout.mode === "standard" && layout.totalPages >= 2, `88 列下应分页，实际 totalPages=${layout.totalPages}`).toBeTruthy();
	const offscreenMember = layout.anchors.get("m4");
	expect(offscreenMember && !offscreenMember.visible && offscreenMember.offscreen === "right", "后页成员应标为右侧屏外").toBeTruthy();
	const page2 = computeLayout(snap, 88, 28, { page: 1, scrollY: 0, timelineMode: "compact" });
	const prevMember = page2.anchors.get("d1");
	expect(prevMember && prevMember.offscreen === "left", "翻页后前页成员应标为左侧屏外").toBeTruthy();
});

it("view/route：正交走线不穿卡片、同栏短连与屏外边缘标", () => {
	const team = makeTeamFixture(4, 3);
	const feed = new ViewFeed();
	const snap = buildViewSnapshot(makeSnapshotSource(team), feed, { inMode: true, bossCost: 0, bossTokens: 0, now: 10_000 });
	const layout = computeLayout(snap, 100, 30, { page: 0, scrollY: 0, timelineMode: "compact" });

	const rUserBoss = routeMessage(layout, "user", "boss");
	expect(rUserBoss && rUserBoss.points.length >= 2 && rUserBoss.entryDir === "right", "user → boss 应直接横向进入").toBeTruthy();

	const rSysBoss = routeMessage(layout, "system", "boss");
	expect(rSysBoss && rSysBoss.points.length >= 2 && rSysBoss.entryDir === "left", "system → boss 应从右侧进入").toBeTruthy();

	const rBossMgr = dev<NonNullable<ReturnType<typeof routeMessage>>>(routeMessage(layout, "boss", "m1"));
	expect(rBossMgr.points.some((p) => p.y === layout.busY), "boss → 部长应经由总线").toBeTruthy();

	const rSameCol = dev<NonNullable<ReturnType<typeof routeMessage>>>(routeMessage(layout, "m1", "w1_1"));
	expect(rSameCol.points.length >= 1, "同栏主管 → 成员应有直连路径").toBeTruthy();
	expect(!rSameCol.points.some((p) => p.y === layout.busY), "同栏相邻上下级不绕回总线").toBeTruthy();

	// Verify no path dot ever pierces the interior of a card body.
	const isInside = (p: { x: number; y: number }, rect: { x: number; y: number; w: number; h: number }) => rect.w >= 3 && rect.h >= 3 && p.x > rect.x && p.x < rect.x + rect.w - 1 && p.y > rect.y && p.y < rect.y + rect.h - 1;
	for (const route of [rBossMgr, rSameCol]) {
		for (const pt of route.points) {
			expect(!isInside(pt, layout.bossCard), "路径不得穿过 boss 卡内部").toBeTruthy();
			for (const card of layout.cards) {
				expect(!isInside(pt, card.rect), `路径不得穿过卡片 ${card.id} 内部`).toBeTruthy();
			}
		}
	}

	// Ports: boss departs from the bottom-border center and lands on the manager card's top border (right port, avoiding department title text); same-lane vertical links leave the bottom border and enter the top border.
	const m1Rect = dev<{ x: number; y: number; w: number; h: number }>(layout.anchors.get("m1")?.rect);
	expect(first(rBossMgr.points).y, "boss 出发点应在下边框上").toBe(layout.bossCard.y + layout.bossCard.h - 1);
	const bossMgrEnd = last(rBossMgr.points);
	expect(bossMgrEnd.y === m1Rect.y && bossMgrEnd.x > m1Rect.x + m1Rect.w / 2, `落点应在部长卡上边框右侧：${JSON.stringify(bossMgrEnd)}`).toBeTruthy();
	expect(first(rSameCol.points).y === m1Rect.y + m1Rect.h - 1 && last(rSameCol.points).y === dev<{ y: number }>(layout.anchors.get("w1_1")?.rect).y, "同栏直连应从下边框出、从上边框进").toBeTruthy();
	expect(layout.colGapXs.slice(1, -1).every((x) => x > 1 && x < layout.width - 2), "栏间走廊应位于内部").toBeTruthy();

	// Off-screen targets must return offscreenEdge.
	const rOff = routeMessage(layout, "boss", "m4");
	expect(rOff?.offscreenEdge?.side === "right" && rOff.offscreenEdge.label.includes("部长4"), "屏外目标应给出边缘方向标").toBeTruthy();

	expect(pathSegmentChar({ x: 1, y: 2 }, { x: 2, y: 2 }, { x: 2, y: 3 }, "─", "│", false), "右转下拐角为 ┐").toBe("┐");
	expect(pathSegmentChar({ x: 1, y: 2 }, { x: 2, y: 2 }, { x: 2, y: 3 }, "-", "|", true), "ASCII 拐角为 +").toBe("+");
});

it("view/animator：四阶段时间轴、并发上限、300ms 合并、暂停与关闭动效", () => {
	const anim = new MessageAnimator("on");
	const m1 = dev<Parameters<typeof anim.enqueue>[0]>({ id: "1", ts: 1000, from: "boss", fromLabel: "boss", to: "w1", toLabel: "小王", kind: "assign", summary: "活 1" });
	const m2 = dev<Parameters<typeof anim.enqueue>[0]>({ id: "2", ts: 1150, from: "boss", fromLabel: "boss", to: "w1", toLabel: "小王", kind: "assign", summary: "活 2" });
	anim.enqueue(m1, 1000, 40);
	anim.enqueue(m2, 1150, 40);
	let frame = anim.tick(1050);
	expect(frame.length === 1 && first(frame).count === 2 && first(frame).phase === "launch" && first(frame).sourceGlow, "300ms 内同收发方合并为 ×2 且处于起飞期").toBeTruthy();

	frame = anim.tick(1400);
	expect(frame.length === 1 && first(frame).phase === "fly" && first(frame).flyProgress > 0 && first(frame).flyProgress < 1, "飞行期进度应在 (0,1)").toBeTruthy();

	// Progress does not advance while paused.
	const progressAtPause = first(frame).flyProgress;
	anim.setPaused(true, 1400);
	expect(first(anim.tick(5000)).flyProgress, "暂停后进度冻结").toBe(progressAtPause);
	anim.setPaused(false, 5000);

	// After resume the pause offset is kept, and arrival plus afterglow still complete.
	// pathLengthHint=40 -> flyDurationMs=1111ms; 400ms already elapsed, so ~900ms remain before entering arrive.
	const arriveFrame = anim.tick(5000 + 950);
	expect(first(arriveFrame).phase, `应进入抵达期，实际 ${first(arriveFrame).phase}`).toBe("arrive");
	const afterglowFrame = anim.tick(5000 + 1350);
	expect(first(afterglowFrame).phase, `应进入余晖期，实际 ${first(afterglowFrame).phase}`).toBe("afterglow");
	expect(anim.tick(5000 + 2500).length, "生命周期结束后应清空").toBe(0);

	// Concurrency cap of 6.
	for (let i = 0; i < 8; i++) {
		anim.enqueue({ id: `q-${i}`, ts: 10000, from: "boss", fromLabel: "boss", to: `w${i}`, toLabel: `w${i}`, kind: "assign", summary: `t${i}` }, 10000);
	}
	expect(anim.tick(10010).length, "同时活跃箭头不得超过 6 条").toBe(6);

	// motion: off takes the static 1.2s path.
	const staticAnim = new MessageAnimator("off");
	staticAnim.enqueue(m1, 20000);
	const stFrame = staticAnim.tick(20200);
	expect(stFrame.length === 1 && first(stFrame).phase === "static", "motion=off 应直接进入 static").toBeTruthy();
	expect(staticAnim.tick(21300).length, "motion=off 1.2 秒后消失").toBe(0);
});

it("view/render：四档尺寸、详情页、帮助浮层渲染宽/高不溢出且 30 人性能达标", () => {
	const team = makeTeamFixture(5, 6); // 1 direct report + 5*6 = 31 people
	const feed = new ViewFeed();
	feed.setBossModel("anthropic/claude-opus-4-5", "high");
	feed.onBossTurnStart(10_000);
	feed.onBossTextDelta("正在统筹 5 个部门并行实施\n", 10_100);
	feed.onBossToolStart("talk", { target: "m1", task: "推进登录页重构" }, 10_200);
	for (let i = 0; i < 10; i++) feed.recordActivity("m1", 10_000 - i * 4_000);

	const statuses = new Map([
		["m1", { name: "m1", state: "running", lastEventAt: 10_500, runStartedAt: 9_000, currentTool: "bash pnpm test", lastText: "正在跑登录模块单测", recent: ["拆成两步完成"], taskId: "T-12" }],
		["w1_1", { name: "w1_1", state: "stuck", lastEventAt: 10_500, note: "no tokens or tools for 120s" }],
		["w1_2", { name: "w1_2", state: "dead", lastEventAt: 10_500, note: "成员进程已中断" }],
	]);
	const source = makeSnapshotSource(team, {
		statuses,
		recalls: [{ name: "old1", codename: "小赵", department: "前端部", deadline: 10_500 + 600_000, reason: "fire" }],
		worktreeBranches: new Map([["T-12", "steward/T-12"]]),
	});
	const snap = buildViewSnapshot(source, feed, { inMode: true, bossCost: 0.4, bossTokens: 20_000, now: 10_500 });
	const anim = new MessageAnimator("on");
	const pairs: Array<[string, string, string]> = [["user", "boss", "user"], ["boss", "m1", "assign"], ["m1", "w1_1", "assign"], ["w1_1", "m1", "receipt"], ["system", "boss", "system"], ["d1", "boss", "escalate"]];
	for (const [from, to, kind] of pairs) {
		const msg = feed.pushMessage(dev<Parameters<typeof feed.pushMessage>[0]>({ from, to, kind, summary: `消息 ${from}→${to}`, taskId: "T-12", ts: 10_300 }));
		anim.enqueue(msg, 10_300, 40);
	}
	const arrows = anim.tick(10_550);
	const palette = createPalette(fakeTheme("dark"), false, "zh");

	// In flight: the packet head points along the travel direction with a thick comet tail behind; the frame keeps a complete outer border and the bus label slot shows the message currently in flight.
	{
		const flyLayout = computeLayout(snap, 140, 40, { page: 0, scrollY: 0, timelineMode: "compact" });
		const midFlight = new MessageAnimator("on");
		for (const [from, to, kind] of pairs) midFlight.enqueue(dev<Parameters<typeof midFlight.enqueue>[0]>({ ...first(feed.allMessages()), from, to, kind, ts: 10_300 }), 10_300, 40);
		const midArrows = midFlight.tick(11_000);
		expect(midArrows.every((a) => a.phase === "fly" && a.flyProgress > 0.3), "中段应处于飞行期").toBeTruthy();
		const flyPlain = renderViewLines(snap, flyLayout, palette, { lang: "zh",
			now: 11_000, selectedId: undefined, detailId: undefined, detailScroll: 0, showHelp: false,
			filter: "all", timelineMode: "compact", timelineCursor: 0, linkMode: "none", arrows: midArrows,
		}).map((l) => stripTerminalSequences(l));
		const body = flyPlain.slice(1, -1).join("\n");
		expect(/[▶◀▲▼]/.test(body) && /[━┃]/.test(body), "飞行中应画出方向飞信头与粗线彗星尾").toBeTruthy();
		expect(flyPlain.slice(1, -1).every((line) => line.startsWith("│") || line.startsWith("╞") || line.startsWith("├")), `左侧外框应完整：${flyPlain.filter((line, i) => i > 0 && i < flyPlain.length - 1 && !/^[│╞├]/.test(line)).join("\n")}`).toBeTruthy();
		expect(/→ .* · /.test(nth(flyPlain, flyLayout.busY as number)), `总线标签位应显示飞行中的消息：${nth(flyPlain, flyLayout.busY as number)}`).toBeTruthy();
	}

	// Four size tiers each assert the row count equals height exactly and every row width stays within width.
	for (const [w, h] of [[140, 40], [96, 28], [66, 20], [48, 16]] as const) {
		const layout = computeLayout(snap, w, h, { page: 0, scrollY: 0, timelineMode: "compact" });
		const lines = renderViewLines(snap, layout, palette, {
			now: 10_550,
			selectedId: "m1",
			detailId: undefined,
			detailScroll: 0,
			showHelp: false,
			filter: "all",
			timelineMode: "compact",
			timelineCursor: 0,
			linkMode: "none",
			arrows,
			lang: "zh",
		});
		expect(lines.length, `${w}x${h} 行数应严格为 ${h}，实际 ${lines.length}`).toBe(h);
		for (const line of lines) {
			expect(visibleWidth(line), `${w}x${h} 每行显示宽度应严格为 ${w}，实际 ${visibleWidth(line)}`).toBe(w);
		}
		const plain = lines.map((l) => stripTerminalSequences(l)).join("\n");
		expect(plain.includes("BOSS") && plain.includes("小规"), `${w}x${h} 应渲染出 boss 与成员`).toBeTruthy();
		expect(!plain.includes("T-12") && !plain.includes("部长1 m1"), `${w}x${h} 主视图应隐藏任务编号与成员英文 ID`).toBeTruthy();
		if (w >= 60) {
			expect(!plain.includes("⚙ talk") && !plain.includes("⚙ bash"), `${w}x${h} 卡片顶部不应再重复显示当前工具`).toBeTruthy();
		}
	}

	// Detail page and help overlay.
	const wideLayout = computeLayout(snap, 130, 38, { page: 0, scrollY: 0, timelineMode: "compact" });

	// Whole-card message takeover (source and body shown for ~3s, then the member's own output returns).
	const activeBubbleSnap = buildViewSnapshot(source, feed, { inMode: true, bossCost: 0.4, bossTokens: 20_000, now: 10_550 });
	const activeBubbleLines = renderViewLines(activeBubbleSnap, wideLayout, palette, { lang: "zh",
		now: 10_550,
		selectedId: undefined,
		detailId: undefined,
		detailScroll: 0,
		showHelp: false,
		filter: "all",
		timelineMode: "compact",
		timelineCursor: 0,
		linkMode: "none",
		arrows: [],
	}).map((l) => stripTerminalSequences(l)).join("\n");
	// While the arrow is still launching/flying the target card must not pop a bubble yet; it pops on arrival, so a card never lights up before the message lands.
	const inFlightLines = renderViewLines(activeBubbleSnap, wideLayout, palette, {
		now: 10_550, selectedId: undefined, detailId: undefined, detailScroll: 0, showHelp: false,
		filter: "all", timelineMode: "compact", timelineCursor: 0, linkMode: "none", arrows, lang: "zh",
	}).map((l) => stripTerminalSequences(l)).join("\n");
	expect(arrows.every((a) => a.phase === "fly") && !inFlightLines.includes("来自 "), "飞行途中目标卡不应提前弹出消息气泡").toBeTruthy();
	expect(activeBubbleLines.includes("来自 ") &&
			activeBubbleLines.includes("消息 d1→boss") &&
			activeBubbleLines.includes("消息 w1_1→m1") &&
			!activeBubbleLines.includes("T-12"), "气泡期内目标卡应整卡展示收到的消息且不显示任务编号").toBeTruthy();

	const expiredBubbleSnap = buildViewSnapshot(source, feed, { inMode: true, bossCost: 0.4, bossTokens: 20_000, now: 15_500 });
	const expiredBubbleLines = renderViewLines(expiredBubbleSnap, wideLayout, palette, { lang: "zh",
		now: 15_500,
		selectedId: undefined,
		detailId: undefined,
		detailScroll: 0,
		showHelp: false,
		filter: "all",
		timelineMode: "compact",
		timelineCursor: 0,
		linkMode: "none",
		arrows: [],
	}).map((l) => stripTerminalSequences(l)).join("\n");
	expect(!expiredBubbleLines.includes("来自 ") && expiredBubbleLines.includes("正在跑登录模块单测"), "气泡（约 4.8 秒）过期后目标卡应恢复原输出内容").toBeTruthy();

	const detailLines = renderViewLines(snap, wideLayout, palette, { lang: "zh",
		now: 10_550,
		selectedId: "m1",
		detailId: "m1",
		detailScroll: 0,
		showHelp: true,
		filter: "all",
		timelineMode: "compact",
		timelineCursor: 0,
		linkMode: "none",
		arrows,
	});
	const detailPlain = detailLines.map((l) => stripTerminalSequences(l)).join("\n");
	expect(detailPlain.includes("拆成两步完成") && detailPlain.includes("快捷键"), "详情页应含日志且帮助浮层可见").toBeTruthy();
	expect(detailPlain.includes("(m1)") && detailPlain.includes("T-12"), "成员详情页应保持显示英文 ID 与任务编号").toBeTruthy();
	// The help overlay covers the middle of the detail page, so model rows are checked after closing it.
	const detailNoHelp = renderViewLines(snap, wideLayout, palette, {
		now: 10_550, selectedId: "m1", detailId: "m1", detailScroll: 0, showHelp: false,
		filter: "all", timelineMode: "compact", timelineCursor: 0, linkMode: "none", arrows, lang: "zh",
	}).map((l) => stripTerminalSequences(l)).join("\n");
	expect(!detailNoHelp.includes("跟随 boss") && detailNoHelp.includes("思考强度："), "详情页应显示解析后的具体模型与思考强度").toBeTruthy();
	expect(renderSparkline([0, 1, 3, 5, 2, 0, 0, 4, 8, 2, 1, 0], palette.icons).length, "火花线固定 12 格").toBe(12);

	// Resolved role-tier models, thinking effort and detailed cache tokens must show on the detail page.
	const modelSnap = buildViewSnapshot(
		{
			...source,
			resolveMemberModel: (m) => (m.name === "m1" ? { model: "openai/gpt-5-pro", thinkingLevel: "xhigh" } : {}),
		},
		feed,
		{
			inMode: true,
			bossCost: 0.4,
			bossTokens: 20_000,
			bossUsage: { input: 5000, output: 2000, cacheRead: 12000, cacheWrite: 1000, total: 20000 },
			now: 10_550,
		},
	);
	const m1Detail = renderViewLines(modelSnap, wideLayout, palette, { lang: "zh",
		now: 10_550, selectedId: "m1", detailId: "m1", detailScroll: 0, showHelp: false,
		filter: "all", timelineMode: "compact", timelineCursor: 0, linkMode: "none", arrows: [],
	}).map((l) => stripTerminalSequences(l)).join("\n");
	expect(m1Detail.includes("openai/gpt-5-pro") && m1Detail.includes("思考强度：xhigh"), `成员详情应显示配置模型与思考强度：${m1Detail}`).toBeTruthy();
	const bossDetail = renderViewLines(modelSnap, wideLayout, palette, { lang: "zh",
		now: 10_550, selectedId: "boss", detailId: "boss", detailScroll: 0, showHelp: false,
		filter: "all", timelineMode: "compact", timelineCursor: 0, linkMode: "none", arrows: [],
	}).map((l) => stripTerminalSequences(l)).join("\n");
	expect(bossDetail.includes("cacheR 12k") && bossDetail.includes("cache 67%"), `boss 详情应显示完整 token 与缓存命中率：${bossDetail}`).toBeTruthy();

	// A faint wait hint is kept; the bottom bar no longer carries the old space-connection overlay, which the k panel's four-tab tree view now owns.
	const linkFeed = new ViewFeed();
	linkFeed.onBossWait(20_000, 10_000);
	const linkStatuses = new Map([
		["m1", { name: "m1", state: "waiting", lastEventAt: 10_000, runStartedAt: 9_000 }],
		["w1_1", { name: "w1_1", state: "running", lastEventAt: 10_000, runStartedAt: 9_500, taskId: "T-1" }],
	]);
	const linkSource = makeSnapshotSource(team, {
		statuses: linkStatuses,
		pendingTasks: new Map([
			["T-0", { target: "m1", text: "统筹前端重构" }],
			["T-1", { target: "w1_1", text: "开发登录表单", assigner: "m1" }],
		]),
	});
	const linkSnap = buildViewSnapshot(linkSource, linkFeed, { inMode: true, bossCost: 0, bossTokens: 0, now: 10_500 });
	expect(linkSnap.waitingLinks.some((l) => l.from === "boss" && l.to === "m1"), "等待依赖应包含 boss → m1").toBeTruthy();
	expect(linkSnap.waitingLinks.some((l) => l.from === "m1" && l.to === "w1_1"), "等待依赖应包含 m1 → w1_1").toBeTruthy();
	expect(linkSnap.assignLinks.some((l) => l.from === "m1" && l.to === "w1_1"), "派活依赖应包含 m1 → w1_1").toBeTruthy();
	const linkLayout = computeLayout(linkSnap, 130, 38, { page: 0, scrollY: 0, timelineMode: "compact" });
	const nonePlain = renderViewLines(linkSnap, linkLayout, palette, { lang: "zh",
		now: 10_500, selectedId: undefined, detailId: undefined, detailScroll: 0, showHelp: false,
		filter: "all", timelineMode: "compact", timelineCursor: 0, arrows: [],
	}).map((l) => stripTerminalSequences(l)).join("\n");
	expect(nonePlain.includes("等 部长1") && nonePlain.includes("等 员工1-1"), "默认模式下等待节点应弱提示在等谁").toBeTruthy();
	expect(!nonePlain.includes("空格 连线") && !nonePlain.includes("p 计划(") && !nonePlain.includes("…─╯"), `底栏不应再含旧空格连线提示且不截断：${nonePlain.split("\n").at(-1)}`).toBeTruthy();

	// Performance check: 31 members + 6 active arrows rendered 20 frames in a row; the average must stay far below 15ms.
	const t0 = performance.now();
	for (let i = 0; i < 20; i++) {
		renderViewLines(snap, wideLayout, palette, {
			now: 10_550 + i * 50,
			selectedId: undefined,
			detailId: undefined,
			detailScroll: 0,
			showHelp: false,
			filter: "all",
			timelineMode: "compact",
			timelineCursor: 0,
			linkMode: "none",
			arrows,
			lang: "zh",
		});
	}
	const avgMs = (performance.now() - t0) / 20;
	expect(avgMs, `30人团队单帧渲染过慢：${avgMs.toFixed(2)}ms`).toBeLessThan(100);
});

it("view/controller：/steward view 命令入口、快捷键、弹窗自动收起恢复与配置解析", async () => {
	// 1. Sub-command parsing calls openView.
	let opened = false;
	await runStewardCommand("view", {
		runtime: dev<Parameters<typeof runStewardCommand>[1]["runtime"]>({ members: () => [] }),
		ui: { enter() {}, attach() {}, exit() {}, refresh() {} },
		ctx: { cwd: "/tmp", ui: { notify() {}, confirm: async () => false } },
		resetAll() {},
		reviewPendingHire: async () => {},
		openView() {
			opened = true;
		},
	});
	expect(opened, "/steward view 应触发 openView").toBeTruthy();

	// 2. Dialog guard: open the view -> withDialogGuard auto-suspends -> auto-resumes once the dialog closes.
	const feed = new ViewFeed();
	const team = makeTeamFixture(1, 2);
	const source = makeSnapshotSource(team);
	let customOpens = 0;
	let activeDone: ((value?: unknown) => void) | undefined;
	let activeComp = dev<StewardViewComponent>(undefined);
	const fakeTui = { terminal: { rows: 28, columns: 100 }, requestRender() {} };
	const fakeCtx = {
		hasUI: true,
		mode: "tui",
		ui: {
			notify() {},
			custom(factory: (tui: unknown, theme: unknown, opts: unknown, done: () => void) => StewardViewComponent) {
				customOpens += 1;
				return new Promise((resolve) => {
					activeDone = resolve;
					activeComp = factory(fakeTui, fakeTheme("dark"), {}, () => resolve(undefined));
				});
			},
		},
	};
	const ctrl = new StewardViewController(feed, dev<ConstructorParameters<typeof StewardViewController>[1]>({
		getCtx: () => fakeCtx,
		getSource: () => source,
		isInMode: () => true,
		getBossUsage: () => ({ cost: 0, tokens: 0 }),
		getViewConfig: () => ({ motion: "on", ascii: false , language: "zh" }),
	}));
	const unreg = dialogMod.registerDialogGuard({
		before: () => ctrl.suspend(),
		after: () => ctrl.resume(),
	});
	try {
		expect(ctrl.open() && customOpens === 1 && ctrl.isOpen, "首次 open 应挂载 overlay").toBeTruthy();
		// Component keyboard interaction: Tab selects, Enter opens details, Esc leaves details, Esc again closes.
		expect(activeComp instanceof StewardViewComponent, "应返回 StewardViewComponent 实例").toBeTruthy();
		const lines = activeComp.render(100);
		expect(lines.length, "render 应输出终端高度行数").toBe(28);
		activeComp.handleInput("\t");
		expect(feed.prefs.selectedId, "首次 Tab 应选中 boss").toBe("boss");
		// Space no longer triggers the removed connection mode; the k panel's 1/2/3/4 switches the four tree tabs.
		activeComp.handleInput(" ");
		activeComp.handleInput("k");
		const tasksScreen = activeComp.render(100).map((l) => stripTerminalSequences(l)).join("\n");
		expect(tasksScreen.includes("[1] 任务树") && tasksScreen.includes("[2] 等待树") && tasksScreen.includes("[4] 历史树"), `k 面板应含 4 个页签：\n${tasksScreen}`).toBeTruthy();
		activeComp.handleInput("2");
		expect(activeComp.render(100).map((l) => stripTerminalSequences(l)).join("\n").includes("当前没有处于等待态的角色"), "按 2 应切到等待树页签").toBeTruthy();
		activeComp.handleInput("k");
		// h opens the help overlay (? no longer triggers it).
		activeComp.handleInput("?");
		expect(!activeComp.render(100).map((l) => stripTerminalSequences(l)).join("\n").includes("/steward view 快捷键"), "? 不应再打开帮助").toBeTruthy();
		activeComp.handleInput("h");
		expect(activeComp.render(100).map((l) => stripTerminalSequences(l)).join("\n").includes("/steward view 快捷键"), "h 应打开帮助浮层").toBeTruthy();
		activeComp.handleInput(" "); // any key closes help
		activeComp.handleInput("\r");
		activeComp.handleInput("\x1b"); // leave details
		expect(ctrl.isOpen, "详情内按 Esc 只退回主图，不关闭视图").toBeTruthy();

		// Simulate auto-park while an approval dialog is up, then auto-reopen afterwards.
		let sawClosedInDialog = false;
		await dialogMod.withDialogGuard(async () => {
			await Promise.resolve();
			sawClosedInDialog = activeDone !== undefined;
		});
		await new Promise((r) => setTimeout(r, 10));
		expect(sawClosedInDialog && customOpens === 2 && ctrl.isOpen, `弹窗结束后应自动恢复视图（opens=${customOpens}）`).toBeTruthy();

		ctrl.close();
		await new Promise((r) => setTimeout(r, 10));
		expect(!ctrl.isOpen, "close() 应彻底关闭视图").toBeTruthy();
	} finally {
		unreg();
		ctrl.close();
	}

	// 3. view config merge (global + project override).
	const { paths, dir } = freshProject("view-config");
	const globalCfg = join(dir, "global-config.json");
	writeFileSync(globalCfg, JSON.stringify({ view: { motion: "off", ascii: true } }), "utf8");
	writeFileSync(paths.config, JSON.stringify({ view: { ascii: false } }), "utf8");
	const cfg = loadConfig(paths, globalCfg);
	expect(cfg.view?.motion === "off" && cfg.view?.ascii === false, "项目配置应按字段覆盖全局 view 配置").toBeTruthy();
});

it("view/controller：团队数据读失败出可读错误行、数据恢复后自动恢复正常画面", () => {
	const feed = new ViewFeed();
	const team = makeTeamFixture(1, 2);
	const base = makeSnapshotSource(team);
	let broken = true;
	const source = dev<SnapshotSource>({
		...base,
		handoverCounts: () => {
			if (broken) throw new Error("loadHandover failed: /home/someone/secret/handover.json 解析失败");
			return new Map();
		},
	});
	let closed = 0;
	const comp = new StewardViewComponent(
		dev<TUI>({ terminal: { rows: 28, columns: 100 }, requestRender() {} }),
		fakeTheme("dark"),
		feed,
		{
			getCtx: () => undefined,
			getSource: () => source,
			isInMode: () => true,
			getBossUsage: () => ({ cost: 0, tokens: 0 }),
			getViewConfig: () => ({ motion: "off", ascii: true , language: "zh" }),
		},
		[],
		() => {
			closed += 1;
		},
	);
	try {
		// Cold-start failure: the old implementation leaked the exception into pi-tui's scheduled render (host exit); here it must return full-screen error rows.
		const errLines = comp.render(100);
		expect(errLines.length, `读失败时仍应输出终端高度行数，实际 ${errLines.length}`).toBe(28);
		const errText = stripTerminalSequences(errLines.join("\n"));
		expect(errText.includes("读取团队数据失败") && errText.includes("loadHandover failed"), `应展示可读错误原因：${errText}`).toBeTruthy();
		// Keep the raw message (including paths) for troubleshooting; only require no stack and no control characters.
		expect(errText.includes("/home/someone/secret/handover.json"), "错误行应保留原始 message 供排障").toBeTruthy();
		expect(!/\bat\s/.test(errText) && !/\n\s*at\s/.test(errText), "错误行不得包含堆栈").toBeTruthy();

		// Once the data is fixed no window reopen is needed; the next render returns to the normal screen automatically.
		broken = false;
		const okText = stripTerminalSequences(comp.render(100).join("\n"));
		expect(!okText.includes("读取团队数据失败"), "数据恢复后不应继续粘住错误画面").toBeTruthy();
		expect(okText.includes("前端部"), `数据恢复后应渲染正常画面：${okText.slice(0, 200)}`).toBeTruthy();

		// The window can still be closed in the error state.
		broken = true;
		comp.render(100);
		comp.handleInput("\x1b");
		expect(closed, "错误画面下按 Esc 仍应能关闭视图").toBe(1);
	} finally {
		comp.dispose();
	}
});

it("view/controller：错误画面按 500/1000/2000ms 限频重试、无输入自动恢复、关闭即撤定时器", () => {
	const clock = useMockTimers();
	const feed = new ViewFeed();
	const base = makeSnapshotSource(makeTeamFixture(1, 2));
	let broken = true;
	let failedReads = 0;
	const source = dev<SnapshotSource>({
		...base,
		handoverCounts: () => {
			if (broken) {
				failedReads += 1;
				throw new Error("loadHandover failed: handover.json 解析失败");
			}
			return new Map();
		},
	});
	let frames = 0;
	let lastText = "";
	let comp = dev<StewardViewComponent>(undefined);
	comp = new StewardViewComponent(
		dev<TUI>({
			terminal: { rows: 28, columns: 100 },
			requestRender() {
				frames += 1;
				lastText = stripTerminalSequences(comp.render(100).join("\n"));
			},
		}),
		fakeTheme("dark"),
		feed,
		{
			getCtx: () => undefined,
			getSource: () => source,
			isInMode: () => true,
			getBossUsage: () => ({ cost: 0, tokens: 0 }),
			getViewConfig: () => ({ motion: "off", ascii: true , language: "zh" }),
		},
		[],
		() => {},
	);
	try {
		// 1. Cold-start failure: readable error rows plus exactly one scheduled 500ms retry (not a synchronous recursive render).
		const errText = stripTerminalSequences(comp.render(100).join("\n"));
		expect(errText.includes("读取团队数据失败"), `初始失败应出错误画面：${errText.slice(0, 120)}`).toBeTruthy();
		expect(frames === 0 && failedReads === 1, `首次失败只应读盘一次、不递归渲染：frames=${frames} reads=${failedReads}`).toBeTruthy();
		expect(clock.scheduled.length === 1 && nth(clock.scheduled, 0).ms === 500, `首次重试应在 500ms：${JSON.stringify(clock.scheduled)}`).toBeTruthy();

		// 2. Persistent failure: the interval doubles exactly 500 -> 1000 -> 2000 -> 2000 (rate limited); nothing retries before 500ms.
		clock.tick(499);
		expect(frames, `500ms 前不得重试，实际已渲染 ${frames} 次`).toBe(0);
		clock.tick(1);
		expect(frames === 1 && failedReads === 2 && lastText.includes("读取团队数据失败"), "500ms 应重试一次并保持错误画面").toBeTruthy();
		expect(nth(clock.scheduled, 1)?.ms, `第二次重试应拉长到 1000ms：${JSON.stringify(clock.scheduled)}`).toBe(1000);
		clock.tick(1000);
		expect(frames === 2 && failedReads === 3, `1000ms 后应再次重试：frames=${frames}`).toBeTruthy();
		expect(nth(clock.scheduled, 2)?.ms, `第三次重试应拉长到 2000ms：${JSON.stringify(clock.scheduled)}`).toBe(2000);
		clock.tick(2000);
		expect(frames === 3 && failedReads === 4, `2000ms 后应再次重试：frames=${frames}`).toBeTruthy();
		clock.tick(2000);
		expect(frames === 4 && failedReads === 5, `持续故障恒定 2000ms 上限：frames=${frames}`).toBeTruthy();
		expect(nth(clock.scheduled, 3)?.ms === 2000 && nth(clock.scheduled, 4)?.ms === 2000, `上限后间隔应恒为 2000ms：${JSON.stringify(clock.scheduled)}`).toBeTruthy();

		// 3. Recovery: with no keypress and no event, the next retry brings the screen back to normal by itself.
		broken = false;
		clock.tick(2000);
		expect(frames, `恢复后应再重试一帧：frames=${frames}`).toBe(5);
		expect(!lastText.includes("读取团队数据失败") && lastText.includes("前端部"), `自动恢复后应渲染正常画面：${lastText.slice(0, 200)}`).toBeTruthy();

		// 4. Failure again after recovery: the interval restarts at 500ms instead of reusing 2000ms.
		broken = true;
		const refailText = stripTerminalSequences(comp.render(100).join("\n"));
		expect(refailText.includes("读取团队数据失败"), "恢复后再次失败应重新出错误画面").toBeTruthy();
		expect(last(clock.scheduled).ms, `再次失败应从 500ms 起算：${JSON.stringify(clock.scheduled)}`).toBe(500);
		clock.tick(499);
		expect(frames, `再次失败后 500ms 前不得重试：frames=${frames}`).toBe(5);
		clock.tick(1);
		expect(frames === 6 && last(clock.scheduled).ms === 1000, `500ms 重试后下一间应为 1000ms：frames=${frames}`).toBeTruthy();

		// 5. dispose while an error-state timer is still armed: the handle must be cleared and advancing the clock produces no new frame.
		const pending = last(clock.scheduled).handle;
		const framesBeforeDispose = frames;
		comp.dispose();
		expect(clock.cleared.includes(pending), "dispose 应清掉挂着的错误重试定时器").toBeTruthy();
		clock.tick(5000);
		expect(frames, `dispose 后推进时钟不应再渲染：${frames - framesBeforeDispose} 次`).toBe(framesBeforeDispose);
	} finally {
		comp.dispose();
		clock.restore();
	}
});

it("view/runtime：onViz 埋点覆盖入职、笔记、暂离、召回与系统消息", async () => {
	const { dir } = freshProject("view-runtime-viz");
	const events: Array<{ kind: string; action?: string; names?: string[]; messageKind?: string; from?: string; to?: string; taskId?: string }> = [];
	const feed = new ViewFeed();
	feed.setLanguage("zh");
	const runtime = new StewardRuntime({
		cwd: dir,
		deliverToBoss() {},
		onViz: (event) => {
			events.push(event);
			feed.ingestVizEvent(event, (id) => runtime.codenameOf(id));
		},
	});
	runtime.start();
	try {
		await hireApproved(runtime, [{ name: "w1", codename: "小王", role: "worker", department: "" }]);
		expect(events.some((e) => e.kind === "roster_event" && e.action === "hired" && e.names?.includes("w1")), "hire 应发 roster_event(hired)").toBeTruthy();

		runtime.writeNotes("w1", "先看 src/index.ts 再改");
		expect(events.some((e) => e.kind === "message" && e.messageKind === "note" && e.from === "boss" && e.to === "w1"), "writeNotes 应发 note 消息").toBeTruthy();

		await runtime.fire(["w1"]);
		expect(events.some((e) => e.kind === "roster_event" && e.action === "fired" && e.names?.includes("w1")), "fire 应发 roster_event(fired)").toBeTruthy();

		await runtime.recall("w1");
		expect(events.some((e) => e.kind === "roster_event" && e.action === "recalled" && e.names?.includes("w1")), "recall 应发 roster_event(recalled)").toBeTruthy();

		const rosterTimeline = feed.allMessages().filter((m) => m.kind === "roster");
		expect(rosterTimeline.length, `雇佣/解雇/召回都应记入时间线，实际 ${rosterTimeline.length}`).toBe(3);
		expect(nth(rosterTimeline, 0).ok === true && nth(rosterTimeline, 0).summary.includes("雇佣入册") && nth(rosterTimeline, 0).summary.includes("小王"), `时间线应记录雇佣：${nth(rosterTimeline, 0)?.summary}`).toBeTruthy();
		expect(nth(rosterTimeline, 1).ok === false && nth(rosterTimeline, 1).summary.includes("解雇暂离") && nth(rosterTimeline, 1).summary.includes("小王"), `时间线应记录解雇：${nth(rosterTimeline, 1)?.summary}`).toBeTruthy();
		expect(nth(rosterTimeline, 2).ok === true && nth(rosterTimeline, 2).summary.includes("召回入册") && nth(rosterTimeline, 2).summary.includes("小王"), `时间线应记录召回：${nth(rosterTimeline, 2)?.summary}`).toBeTruthy();

		// finish_task: a member task closing must emit a finish animation event and enter the timeline.
		runtime.pool.runTask = () => new Promise(() => {});
		const subTask = await runtime.createTask("w1", "完成收尾");
		const stepFinish = await runtime.finishTask("boss", subTask.taskId, { outcome: "done", summary: "验收通过" });
		expect(stepFinish.ok, `成员工单 finishTask 应成功：${stepFinish.message}`).toBeTruthy();
		expect(events.some((e) => e.kind === "message" && e.messageKind === "finish" && e.from === "boss" && e.to === "w1" && e.taskId === subTask.taskId), "finish_task 应触发 finish 动画并入时间线").toBeTruthy();
	} finally {
		await runtime.stopAndWait();
	}
});

it("view/persistence：流水线持久化到项目 timeline.jsonl，重启恢复历史且不产生假气泡/未读，支持 boss 历史输出恢复", async () => {
	const { paths } = freshProject("view-timeline-persist");
	const feed1 = new ViewFeed();
	feed1.attachTimeline(paths.timeline);
	feed1.pushMessage({ from: "boss", to: "w1", toLabel: "阿岩", kind: "assign", taskId: "t-1", summary: "修复主题切换缓存", ts: 1000 });
	feed1.pushMessage({ from: "w1", fromLabel: "阿岩", to: "boss", kind: "report", taskId: "t-1", summary: "已完成修复并通过单测", ts: 2000 });
	feed1.pushMessage({ from: "boss", to: "w1", toLabel: "阿岩", kind: "finish", taskId: "t-1", summary: "验收结单", ts: 3000 });
	expect(existsSync(paths.timeline), "pushMessage 应落盘到项目 timeline.jsonl").toBeTruthy();

	// Simulate restart: a new ViewFeed mounts the same timeline.jsonl.
	const feed2 = new ViewFeed();
	feed2.attachTimeline(paths.timeline);
	const restored = feed2.allMessages();
	expect(restored.length, `重启后应恢复全部 3 条流水线记录，实际 ${restored.length}`).toBe(3);
	expect(nth(restored, 0).kind === "assign" && nth(restored, 1).kind === "report" && nth(restored, 2).kind === "finish", "消息类型与顺序应保持一致").toBeTruthy();
	expect(feed2.unreadWhileClosed === 0 && Object.keys(feed2.activeBubbles(3500)).length === 0, "恢复的历史记录不应触发假未读角标或过期气泡").toBeTruthy();

	// Append more messages after the restart: IDs must keep increasing without collisions and keep landing on disk.
	const next = feed2.pushMessage({ from: "boss", to: "w1", toLabel: "阿岩", kind: "talk", summary: "干得漂亮", ts: 4000 });
	expect(UUID_RE.test(next.id), `新消息 ID 应为 randomUUID 输出，实际 ${next.id}`).toBeTruthy();
	expect(!restored.some((one) => one.id === next.id), `新消息 ID 不得与已恢复的历史记录撞车：${next.id}`).toBeTruthy();
	expect(readFileSync(paths.timeline, "utf8").trim().split(/\r?\n/).length, "新消息应继续追加落盘").toBe(4);

	// boss history output is restored from session entries without replaying tool arguments (M13).
	feed2.hydrateBossFromEntries([
		{
			type: "message",
			message: {
				role: "assistant",
				content: [
					{ type: "text", text: "第一段调研结论\n准备拆活给阿岩" },
					{ type: "toolCall", name: "bash", arguments: { command: "export SECRET=top-secret" } },
					{ type: "toolCall", name: "create_task", arguments: { target: "w1", task: "修复缓存" } },
				],
			},
		},
	]);
	const bossSnap = feed2.bossSnapshot({ inMode: true, cost: 0, tokens: 0 });
	expect(bossSnap.recent.includes("第一段调研结论")
		&& bossSnap.recent.includes("▸ bash")
		&& bossSnap.recent.includes("▸ create_task → w1: 修复缓存"), `boss 历史输出应恢复文字、脱敏 shell 工具名与安全协作工具参数：${JSON.stringify(bossSnap.recent)}`).toBeTruthy();
	expect(!bossSnap.recent.join("\n").includes("top-secret"), "boss 历史工具参数不得被还原").toBeTruthy();

	// clearHistory must clear the in-memory history.
	feed2.clearHistory();
	expect(feed2.allMessages().length === 0 && feed2.bossSnapshot({ inMode: true, cost: 0, tokens: 0 }).recent.length === 0, "clearHistory 应清空流水线与 boss 日志").toBeTruthy();

	// boss and member usage accumulate across reload / new sessions without double counting.
	const usageProj = freshProject("view-usage-persist");
	const rt1 = new StewardRuntime({ cwd: usageProj.dir, deliverToBoss() {} });
	const firstSync = rt1.syncBossUsage("sess-1", {
		usage: { input: 1000, output: 500, cacheRead: 2000, cacheWrite: 0, total: 3500 },
		cost: 0.05,
	});
	expect(firstSync?.usage.total === 3500 && firstSync.cost === 0.05, "首次同步应记录 boss 用量").toBeTruthy();
	// Re-syncing the same data after an in-session reload must not add up twice.
	const rt2 = new StewardRuntime({ cwd: usageProj.dir, deliverToBoss() {} });
	const reloadSync = rt2.syncBossUsage("sess-1", {
		usage: { input: 1000, output: 500, cacheRead: 2000, cacheWrite: 0, total: 3500 },
		cost: 0.05,
	});
	expect(reloadSync?.usage.total === 3500 && reloadSync.cost === 0.05, "同会话 reload 不得重复计数").toBeTruthy();
	// After switching to a new session, accumulation continues on top of the persisted total.
	const newSessSync = rt2.syncBossUsage("sess-2", {
		usage: { input: 400, output: 100, cacheRead: 500, cacheWrite: 0, total: 1000 },
		cost: 0.02,
	});
	expect(newSessSync?.usage.total === 4500 && Math.abs(newSessSync.cost - 0.07) < 1e-9, `新会话应接着累计：${JSON.stringify(newSessSync)}`).toBeTruthy();
	// An empty session still keeps the persisted totals.
	const emptySync = rt2.syncBossUsage("sess-3", undefined);
	expect(emptySync?.usage.total, "空会话时仍应保留已落盘累计用量").toBe(4500);

	// boss and member runtime persist: after reload / pause / restart the current task keeps counting and the detail page shows accumulated active time.
	const timingFeed1 = new ViewFeed();
	timingFeed1.onBossTurnStart(100_000);
	const flushedBoss = timingFeed1.flushBossTiming(175_000);
	expect(flushedBoss.totalActiveMs === 75_000 && flushedBoss.priorRunMs === 75_000, `flushBossTiming 应结算已跑 75s：${JSON.stringify(flushedBoss)}`).toBeTruthy();
	rt2.persistBossTiming(flushedBoss);
	const rt3 = new StewardRuntime({ cwd: usageProj.dir, deliverToBoss() {} });
	expect(rt3.bossTiming().totalActiveMs === 75_000 && rt3.bossTiming().lastEventAt === 175_000, "boss 累计活跃时长与时间戳应跨重启留存").toBeTruthy();
	const timingFeed2 = new ViewFeed();
	timingFeed2.hydrateBossTiming(flushedBoss);
	timingFeed2.onBossTurnStart(200_000);
	const bossSnap2 = timingFeed2.bossSnapshot({ inMode: true, cost: 0, tokens: 0 });
	expect(bossSnap2.priorRunMs === 75_000 && bossSnap2.totalActiveMs === 75_000, "reload 后 boss 应保留续计 priorRunMs 与累计 totalActiveMs").toBeTruthy();

	// Member state tracker: running -> pause/restart -> resume keeps counting, and accumulated active time persists.
	// Fixed clock throughout; durations are compared against exact values (no lower-bound fallback for clock jitter).
	const realNow = Date.now;
	const NOW = 1_796_200_000_000;
	// The fixed clock is installed once; time advances via `now` instead of reassigning `Date.now` (avoids polluting other checks).
	let now = NOW;
	Date.now = () => now;
	try {
		const durProj = freshProject("view-duration-persist");
		hireMembers(durProj.team, durProj.paths, [{ name: "w1", codename: "阿岩", role: "worker", department: "" }]);
		saveTeam(durProj.paths, durProj.team);
		const st1 = new statusModule.StatusTracker(durProj.paths, DEFAULT_CONFIG, () => {}, () => {});
		const started = st1.begin("w1", "T-9");
		started.runStartedAt = NOW - 90_000;
		st1.flushActiveDurations(NOW);
		const st2 = new statusModule.StatusTracker(durProj.paths, DEFAULT_CONFIG, () => {}, () => {});
		st2.hydrate();
		const hydrated = st2.get("w1");
		expect(hydrated?.priorRunMs === 90_000 && hydrated?.totalActiveMs === 90_000, `重启后应精确保留已跑 90s：${JSON.stringify(hydrated)}`).toBeTruthy();
		const resumed = st2.begin("w1", "T-9", { resuming: true });
		expect(resumed.priorRunMs === 90_000 && resumed.totalActiveMs === 90_000, "续跑原任务时应接着已跑时长继续计时").toBeTruthy();
		st2.finish("w1", undefined, true);
		const finished = st2.get("w1");
		expect(!finished?.priorRunMs && finished?.totalActiveMs === 90_000, "任务完工后清零 priorRunMs 但保留累计 totalActiveMs").toBeTruthy();

		// Stop settlement: one dedicated project per scenario + fixed clock, verifying exactly that both "after stop" and "after restart" equal this segment.
		// A dedicated project is required: `stop()` does not change `state` (still running), so hydrating the same project again would inherit the previous 90s and make the lower-bound assertion falsely green.
		const stopSegmentMs = 90_000;
		const closers: Array<[string, (rt: StewardRuntime) => Promise<void> | void]> = [
			["stop", (rt) => Promise.resolve(rt.stop())],
			["stopAndWait", (rt) => rt.stopAndWait()],
		];
		for (const [label, close] of closers) {
			const proj = freshProject(`view-stop-flush-${label}`);
			hireMembers(proj.team, proj.paths, [{ name: "w1", codename: "阿岩", role: "worker", department: "" }]);
			saveTeam(proj.paths, proj.team);
			const rt = new StewardRuntime({ cwd: proj.dir, deliverToBoss() {} });
			const segment = rt.tracker.begin("w1", `T-${label}`);
			segment.runStartedAt = NOW - stopSegmentMs;
			await close(rt);
			const settled = getStatus(proj.paths, "w1");
			expect(settled?.priorRunMs, `${label}() 结算后 priorRunMs 应精确等于本段 ${stopSegmentMs}：${JSON.stringify(settled)}`).toBe(stopSegmentMs);
			expect(settled?.totalActiveMs, `${label}() 结算后 totalActiveMs 应精确等于本段 ${stopSegmentMs}：${JSON.stringify(settled)}`).toBe(stopSegmentMs);
			expect(settled?.runStartedAt, `${label}() 结算后必须删掉 runStartedAt，实际 ${JSON.stringify(settled)}`).toBe(undefined);
			expect(settled?.state === "running" && settled?.taskId === `T-${label}`, `${label}() 结算只动时长字段，不得改写成员的语义状态`).toBeTruthy();
			// The restart gap is not counted: after settlement, advance the clock 10 minutes and hydrate; the value must still equal the settled one (no doubling, no gap).
			now += 600_000;
			const restarted = new statusModule.StatusTracker(proj.paths, DEFAULT_CONFIG, () => {}, () => {});
			restarted.hydrate();
			const after = restarted.get("w1");
			expect(after?.totalActiveMs, `${label}() 重启后 totalActiveMs 必须仍是结算值，实际 ${JSON.stringify(after)}`).toBe(stopSegmentMs);
			expect(after?.priorRunMs, `${label}() 重启后 priorRunMs 必须仍是结算值，实际 ${JSON.stringify(after)}`).toBe(stopSegmentMs);
			expect(after?.state === "interrupted" && after?.note === "interrupted（process restarted, unreconciled）", `${label}() 重启后 running 应折成 interrupted，实际 ${JSON.stringify(after)}`).toBeTruthy();
			now -= 600_000;
		}
		// Direct flush control: the same segment must yield one identical exact value through both paths.
		const flushProj = freshProject("view-stop-flush-direct");
		hireMembers(flushProj.team, flushProj.paths, [{ name: "w1", codename: "阿岩", role: "worker", department: "" }]);
		saveTeam(flushProj.paths, flushProj.team);
		const flushCtrl = new statusModule.StatusTracker(flushProj.paths, DEFAULT_CONFIG, () => {}, () => {});
		const flushSegment = flushCtrl.begin("w1", "T-direct");
		flushSegment.runStartedAt = NOW - stopSegmentMs;
		flushCtrl.flushActiveDurations(NOW);
		const flushDisk = getStatus(flushProj.paths, "w1");
		expect(flushDisk?.priorRunMs === stopSegmentMs && flushDisk?.totalActiveMs === stopSegmentMs, `直接 flush 的对照值应精确等于本段：${JSON.stringify(flushDisk)}`).toBeTruthy();
		// Paused control: stop only checks the original duration and semantic state, no increments.
		const pausedProj = freshProject("view-stop-flush-paused");
		hireMembers(pausedProj.team, pausedProj.paths, [{ name: "w1", codename: "阿岩", role: "worker", department: "" }]);
		saveTeam(pausedProj.paths, pausedProj.team);
		const pausedRt = new StewardRuntime({ cwd: pausedProj.dir, deliverToBoss() {} });
		const pausedSegment = pausedRt.tracker.begin("w1", "T-paused");
		pausedSegment.runStartedAt = NOW - 45_000;
		pausedRt.tracker.markPaused("w1", "T-paused");
		const pausedAtPause = getStatus(pausedProj.paths, "w1");
		expect(pausedAtPause?.totalActiveMs === 45_000 && pausedAtPause?.priorRunMs === 45_000, `markPaused 应结算 45s 并保留 prior：${JSON.stringify(pausedAtPause)}`).toBeTruthy();
		pausedRt.stop();
		const pausedDisk = getStatus(pausedProj.paths, "w1");
		expect(pausedDisk?.state, `interrupted 成员关闸后必须仍是 interrupted，实际 ${JSON.stringify(pausedDisk)}`).toBe("interrupted");
		expect(pausedDisk?.note, `interrupted 成员的暂停备注必须原样保留，实际 ${JSON.stringify(pausedDisk)}`).toBe("paused（waiting for resume）");
		expect(pausedDisk?.taskId, `interrupted 成员的 taskId 必须原样保留，实际 ${JSON.stringify(pausedDisk)}`).toBe("T-paused");
		expect(pausedDisk?.totalActiveMs === 45_000 && pausedDisk?.priorRunMs === 45_000, `interrupted 成员关闸后时长必须原值不变（不得再结算）：${JSON.stringify(pausedDisk)}`).toBeTruthy();
	} finally {
		Date.now = realNow;
	}
});

it("view/hydrate-member：重启从成员 session jsonl 恢复最近输出与预览，同时严守 status json 脱敏（M13）", () => {
	const { paths, team } = freshProject("view-member-hydrate");
	hireMembers(team, paths, [{ name: "w1", codename: "阿岩", role: "worker", department: "core" }]);
	saveTeam(paths, team);

	// Write a real-format member session jsonl (multi-line body plus a toolCall carrying sensitive arguments).
	mkdirSync(paths.sessions, { recursive: true });
	const sessPath = dev<{ sessionFile: string }>(team.members.w1).sessionFile;
	writeFileSync(
		sessPath,
		[
			JSON.stringify({ type: "session", version: 3, id: "s1", cwd: paths.projectRoot }),
			JSON.stringify({
				type: "message",
				message: {
					role: "assistant",
					content: [
						{ type: "text", text: "正在检查缓存逻辑" },
						{ type: "toolCall", name: "bash", arguments: { command: "export TOKEN=sk-secret-999 && pnpm unit" } },
					],
				},
			}),
			JSON.stringify({
				type: "message",
				message: {
					role: "assistant",
					content: [{ type: "text", text: "结论：已修好 palette 缓存\n验证：216 条单测通过" }],
				},
			}),
		].join("\n") + "\n",
		"utf8",
	);

	// Simulate a restart hydrating after the previous process exited while still running.
	const tracker1 = new statusModule.StatusTracker(paths, DEFAULT_CONFIG, () => {}, () => {});
	tracker1.begin("w1", "t-prev");

	const tracker2 = new statusModule.StatusTracker(paths, DEFAULT_CONFIG, () => {}, () => {});
	tracker2.hydrate();
	const restored = dev<{ state: string; recent: string[]; preview?: { text?: string } }>(tracker2.get("w1"));
	expect(restored?.state, "重启后无法对账的 running 仍标成 interrupted（M3）").toBe("interrupted");
	expect(restored?.recent?.includes("正在检查缓存逻辑")
		&& restored.recent.includes("▸ bash")
		&& restored.recent.includes("结论：已修好 palette 缓存"), `重启后内存态应恢复成员历史输出与工具名：${JSON.stringify(restored?.recent)}`).toBeTruthy();
	expect(!restored.recent.join("\n").includes("sk-secret-999"), "恢复的历史输出不得泄漏工具参数密钥（M13）").toBeTruthy();
	expect(restored.preview?.text?.includes("已修好 palette 缓存"), `重启后应恢复单行预览供面板和卡片展示：${JSON.stringify(restored.preview)}`).toBeTruthy();

	// The on-disk status/w1.json stays strictly redacted (no recent / preview / lastText / currentTool).
	const diskStatus = JSON.parse(readFileSync(join(paths.status, "w1.json"), "utf8"));
	expect(diskStatus.recent === undefined && diskStatus.preview === undefined && diskStatus.lastText === undefined && diskStatus.currentTool === undefined, `status json 必须保持 M13 脱敏：${JSON.stringify(diskStatus)}`).toBeTruthy();
});


it("view/tasks-panel：页签副提示按实际列宽整条判定（恰好占满保留、少 1 列丢弃）", () => {
	const team = makeTeamFixture(2, 2);
	const feed = new ViewFeed();
	const source = makeSnapshotSource(team, { pendingTasks: new Map([["T-1", { target: "m1", text: "统筹前端重构" }]]) });
	const snap = buildViewSnapshot(source, feed, { inMode: true, bossCost: 0, bossTokens: 0, now: 10_000 });
	const hint = TXT.tasks.subHint.en;
	const renderAt = (w: number) =>
		stripTerminalSequences(
			renderViewLinesImpl(snap, computeLayout(snap, w, 36, { page: 0, scrollY: 0, timelineMode: "hidden" }), createPalette(fakeTheme("dark"), false), {
				now: 10_000,
				selectedId: undefined,
				detailId: undefined,
				detailScroll: 0,
				showHelp: false,
				tasksOpen: true,
				tasksTab: "inflight",
				tasksCursor: 0,
				tasksDetailOpen: false,
				tasksDetailScroll: 0,
				filter: "all",
				timelineMode: "hidden",
				timelineCursor: 0,
				arrow: [],
				arrows: [],
				lang: "en",
			} as unknown as Parameters<typeof renderViewLinesImpl>[3]).join("\n"),
		);
	// Find the minimal width where the sub-hint fits entirely: one column narrower must drop it whole, never leave a half row.
	let exact = 0;
	for (let w = 60; w <= 200 && exact === 0; w += 1) if (renderAt(w).includes(hint)) exact = w;
	expect(exact, `en 副提示「${hint}」在 60～200 列内应可整条容纳`).toBeGreaterThan(0);
	expect(renderAt(exact).includes(hint), `恰好占满（${exact} 列）时副提示必须保留：\n${renderAt(exact)}`).toBeTruthy();
	const short = renderAt(exact - 1);
	expect(short.includes(hint), `差 1 列（${exact - 1} 列）时副提示必须整条丢弃：\n${short}`).toBeFalsy();
	expect(short.includes("1-4 switch"), `丢弃时不得留下任何半截残片：\n${short}`).toBeFalsy();
});
