import { expect, it } from "vitest";
import { Canvas, MessageAnimator, StewardViewComponent, ViewFeed, buildViewSnapshot, computeLayout, createPalette, helpOverlayGeometry, renderViewLines, routeMessage } from "../../src/tui/view/index.js";
import * as __load0 from "../../src/tui/view/task-tree.js";
import { visibleWidth, stripTerminalSequences } from "@earendil-works/pi-tui";
import { freshProject } from "../helpers/fixture.js";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { dev, fakeTheme, last, makeSnapshotSource, makeTeamFixture, nth, peek, type RenderState, type SnapshotSource, type Team, type TUI } from "./_view-helpers.js";

/** 组件私有态：测试要直接看光标/页签/最近布局，产品不暴露。 */
interface PanelInternals {
	lastLayout: { cards: Array<{ id: string; rect: { x: number; y: number } }>; deptArea: { y: number } };
	tasksCursor: number;
	tasksDetailOpen: boolean;
	tasksTab: string;
}
const panel = (target: unknown) => peek<PanelInternals>(target);

it("view/bottom-bar：窄屏底栏整项让位，退出键恒留，绝不出现半截词组", () => {
	const team = makeTeamFixture(2, 2);
	const feed = new ViewFeed();
	feed.setLanguage("zh");
	const source = makeSnapshotSource(team, {
		pendingTasks: new Map([["T-1", { target: "m1", text: "统筹前端重构" }]]),
	});
	const snap = buildViewSnapshot(source, feed, { inMode: true, bossCost: 0, bossTokens: 0, now: 10_000 });
	const palette = createPalette(fakeTheme("dark"), false, "zh");
	const states: Record<string, Record<string, unknown>> = {
		main: {},
		tasks: { tasksOpen: true, tasksTab: "inflight", tasksCursor: 0, tasksDetailOpen: false },
		tasksDetail: { tasksOpen: true, tasksTab: "inflight", tasksCursor: 0, tasksDetailOpen: true },
		memberDetail: { detailId: "m1" },
	};
	// 每个词组都必须是「键 + 空格 + 完整说明」，白名单即唯一合法全集。
	const allowed: Record<string, string[]> = {
		main: ["Esc 关闭", "Tab 选人", "Enter 详情", "k 任务(1)", "t 时间线", "f 过滤", "r 重放", "←→ 翻页", "↑↓ 滚动", "h 帮助"],
		tasks: ["Esc/k 返回主图", "Tab/←→ 切页签", "↑↓ 选择", "Enter 详情", "q 关闭", "h 帮助"],
		tasksDetail: ["Esc/q 返回列表", "↑↓ 滚动", "h 帮助"],
		memberDetail: ["Esc/q 返回", "↑↓ 滚动日志", "h 帮助"],
	};
	const exitKey: Record<string, string> = { main: "Esc 关闭", tasks: "Esc/k 返回主图", tasksDetail: "Esc/q 返回列表", memberDetail: "Esc/q 返回" };
	// 列界实测（w 与 22 行高的浮层可达性联动）：w < 28 列连帮助浮层都画不出，
	// 此时底栏不广告 `h`，详情页的 `q`（返回上一层）直接并进必留项；28 列起才出现 `h 帮助`。
	const expected: Record<string, Record<number, string[]>> = {
		main: {
			20: ["Esc 关闭"],
			22: ["Esc 关闭"],
			26: ["Esc 关闭"],
			27: ["Esc 关闭"],
			28: ["Esc 关闭", "h 帮助"],
			30: ["Esc 关闭", "h 帮助"],
			37: ["Esc 关闭", "k 任务(1)", "h 帮助"],
			40: ["Esc 关闭", "k 任务(1)", "h 帮助"],
			49: ["Esc 关闭", "Tab 选人", "k 任务(1)", "h 帮助"],
			60: ["Esc 关闭", "Tab 选人", "Enter 详情", "k 任务(1)", "h 帮助"],
			73: ["Esc 关闭", "Tab 选人", "Enter 详情", "k 任务(1)", "t 时间线", "h 帮助"],
		},
		tasks: {
			20: ["Esc/k 返回主图"],
			22: ["Esc/k 返回主图"],
			27: ["Esc/k 返回主图"],
			28: ["Esc/k 返回主图", "h 帮助"],
			37: ["Esc/k 返回主图", "q 关闭", "h 帮助"],
			60: ["Esc/k 返回主图", "Tab/←→ 切页签", "q 关闭", "h 帮助"],
			72: ["Esc/k 返回主图", "Tab/←→ 切页签", "↑↓ 选择", "q 关闭", "h 帮助"],
			80: ["Esc/k 返回主图", "Tab/←→ 切页签", "↑↓ 选择", "Enter 详情", "q 关闭", "h 帮助"],
		},
		tasksDetail: {
			20: ["Esc/q 返回列表"],
			22: ["Esc/q 返回列表"],
			27: ["Esc/q 返回列表"],
			28: ["Esc/q 返回列表", "h 帮助"],
			37: ["Esc/q 返回列表", "h 帮助"],
			40: ["Esc/q 返回列表", "↑↓ 滚动", "h 帮助"],
			130: ["Esc/q 返回列表", "↑↓ 滚动", "h 帮助"],
		},
		memberDetail: {
			20: ["Esc/q 返回"],
			22: ["Esc/q 返回"],
			27: ["Esc/q 返回"],
			28: ["Esc/q 返回", "h 帮助"],
			40: ["Esc/q 返回", "↑↓ 滚动日志", "h 帮助"],
			130: ["Esc/q 返回", "↑↓ 滚动日志", "h 帮助"],
		},
	};
	const base: Record<string, unknown> = {
		now: 10_000, selectedId: undefined, detailId: undefined, detailScroll: 0, showHelp: false,
		filter: "all", timelineMode: "compact", timelineCursor: 0, linkMode: "none", arrows: [],
	};
	const bottomGroups = (name: string, w: number) => {
		const layout = computeLayout(snap, w, 22, { page: 0, scrollY: 0, timelineMode: "compact" });
		const lines = renderViewLines(snap, layout, palette, dev<RenderState>({ lang: "zh", ...base, ...states[name] }));
		const bar = stripTerminalSequences(last(lines));
		expect(visibleWidth(bar), `${name} w=${w} 底栏宽度应为 ${w}，实际 ${visibleWidth(bar)}`).toBe(w);
		// 掐掉外框与右侧补白，再按分隔符切词组；任何残留（如 `h 帮助-+`）都会原样暴露。
		return bar.slice(1, -1).replace(/[─-]+$/, "").replace(/^[─-]+/, "").split(" · ").map((g) => g.trim()).filter((g) => g.length > 0);
	};

	for (const [name, widths] of Object.entries(expected)) {
		for (const [wKey, want] of Object.entries(widths)) {
			const w = Number(wKey);
			const got = bottomGroups(name, w);
			expect(got.length, `${name} w=${w} 应保留 ${want.length} 个词组，实际 ${got.length}：${got.join(" | ")}`).toBe(want.length);
			for (let i = 0; i < want.length; i++) expect(got[i], `${name} w=${w} 第 ${i + 1} 个词组应为「${want[i]}」，实际「${got[i]}」：${got.join(" | ")}`).toBe(want[i]);
		}
		// 逐列扫：任何宽度下每个词组都必须完整命中白名单、退出键恒在、保留集合随宽度单调增大；
		// 且 `h 帮助` 的出现必须与帮助浮层真能画出严格同步（w < 28 时广告 h 会被判不合格）。
		let prev = new Set<string>();
		for (let w = 20; w <= 90; w++) {
			const got = bottomGroups(name, w);
			expect(got[0], `${name} w=${w} 首项必须是当前页退出键，实际「${got[0]}」`).toBe(exitKey[name]);
			for (const group of got) expect((allowed[name] ?? []).includes(group), `${name} w=${w} 出现半截或未知词组「${group}」：${got.join(" | ")}`).toBeTruthy();
			const helpVisible = helpOverlayGeometry(computeLayout(snap, w, 22, { page: 0, scrollY: 0, timelineMode: "compact" }), false, "zh") !== undefined;
			expect(got.includes("h 帮助"), `${name} w=${w} 帮助提示应与浮层可见性一致（浮层${helpVisible ? "可画" : "不可画"}）：${got.join(" | ")}`).toBe(helpVisible);
			const cur = new Set(got);
			for (const group of prev) expect(cur.has(group), `${name} 宽度增大到 ${w} 时不应丢掉已显示的「${group}」`).toBeTruthy();
			prev = cur;
		}
	}
	// 宽屏 130 列保持固定顺序（已移除空格连线）。
	const wide = bottomGroups("main", 130);
	const fixed = ["Esc 关闭", "Tab 选人", "Enter 详情", "k 任务(1)", "t 时间线", "f 过滤", "r 重放", "h 帮助"];
	expect(fixed.every((group, i) => wide[i] === group), `宽屏底栏顺序应一致：${wide.join(" | ")}`).toBeTruthy();
});

it("view/bottom-bar-help：窄于 28 列的隐形帮助不吞键，28+ 可开，收窄后下一键仍生效，q 与 Esc 一致返回上一层", () => {
	const team = makeTeamFixture(2, 2);
	const feed = new ViewFeed();
	feed.setLanguage("zh");
	const source = makeSnapshotSource(team, {
		pendingTasks: new Map([["T-1", { target: "m1", text: "统筹前端重构" }]]),
	});
	let closed = 0;
	const tui = dev<TUI>({ terminal: { rows: 22, columns: 100 }, requestRender() {} });
	const comp = new StewardViewComponent(
		tui,
		fakeTheme("dark"),
		feed,
		dev<ConstructorParameters<typeof StewardViewComponent>[3]>({
			getSource: () => source,
			isInMode: () => true,
			getBossUsage: () => ({ cost: 0, tokens: 0 }),
			getViewConfig: () => ({ motion: "off", ascii: false , language: "zh" }),
		}),
		[],
		() => {
			closed += 1;
		},
	);
	const plain = (w: number) => comp.render(w).map((line) => stripTerminalSequences(line)).join("\n");
	const bar = (w: number) => {
		const lines = comp.render(w).map((line) => stripTerminalSequences(line));
		return last(lines).slice(1, -1).replace(/[─-]+$/, "").replace(/^[─-]+/, "").trim();
	};
	// 窄宽下浮层标题会被省略号截断，用不会被截掉的「任意键关」判定浮层是否真的画出来。
	const helpShown = (w: number) => plain(w).includes("任意键关");
	const immersive = ["main", "tasks", "tasksDetail", "memberDetail"];
	const enter: Record<string, () => void> = {
		main: () => {},
		tasks: () => comp.handleInput("k"),
		tasksDetail: () => {
			comp.handleInput("k");
			comp.handleInput("\r");
		},
		memberDetail: () => comp.handleInput("\r"),
	};
	// 每个页面各自挑一个「一定会有可观察副作用」的键，用来证明按键没被隐形帮助吞掉。
	const probe: Record<string, () => boolean> = {
		main: () => {
			feed.prefs.filter = "all";
			comp.handleInput("f");
			return String(feed.prefs.filter) === "no-system";
		},
		tasks: () => {
			comp.handleInput("\r");
			return bar(28).includes("Esc/q 返回列表");
		},
		tasksDetail: () => {
			comp.handleInput("\r");
			return bar(28).includes("Esc/k 返回主图");
		},
		memberDetail: () => {
			comp.handleInput("q");
			return bar(28).includes("Esc 关闭");
		},
	};
	for (const name of immersive) {
		for (const w of [22, 26, 27, 28]) {
			// 每轮都从干净的主图状态出发，进入对应页面后再测帮助可见性与按键行为。
			comp.handleInput("\x1b");
			comp.handleInput("\x1b");
			comp.handleInput("\x1b");
			feed.prefs.filter = "all";
			dev<() => void>(enter[name])();
			const barText = bar(w);
			if (w < 28) {
				expect(!barText.includes("h 帮助"), `${name} w=${w} 浮层画不出时底栏不应广告 h 帮助：${barText}`).toBeTruthy();
				expect(!barText.includes("q 关闭"), `${name} w=${w} 详情页不应把 q 当成「关闭」广告：${barText}`).toBeTruthy();
				// 按 h 不该打开一个看不见的浮层；随后的按键必须真正生效（证明没被吞）。
				comp.handleInput("h");
				expect(!helpShown(w), `${name} w=${w} 按 h 不应进入不可见的帮助状态`).toBeTruthy();
				expect(dev<() => boolean>(probe[name])(), `${name} w=${w} 隐形帮助不得吞掉下一次按键：${bar(w)}`).toBeTruthy();
			} else {
				expect(barText.includes("h 帮助"), `${name} w=28 浮层可画时底栏应广告 h 帮助：${barText}`).toBeTruthy();
				comp.handleInput("h");
				expect(helpShown(28), `${name} w=28 按 h 应打开帮助浮层`).toBeTruthy();
				// 浮层打开后任意键只关闭浮层，不触发该键本身。
				comp.handleInput("f");
				expect(!helpShown(28) && feed.prefs.filter === "all", `${name} 浮层打开时第一键只关闭浮层`).toBeTruthy();
				expect(dev<() => boolean>(probe[name])(), `${name} 关闭浮层后的下一键应正常生效`).toBeTruthy();
			}
		}
	}
	// 宽屏打开帮助后收窄到 27 列：浮层画不出来，状态必须自动收起，下一次按键仍生效。
	comp.handleInput("\x1b");
	comp.handleInput("\x1b");
	comp.handleInput("\x1b");
	feed.prefs.filter = "all";
	comp.render(100);
	comp.handleInput("h");
	expect(helpShown(100), "宽屏按 h 应打开帮助").toBeTruthy();
	comp.render(27);
	expect(!helpShown(27), "收窄到 27 列后浮层不应再显示").toBeTruthy();
	comp.handleInput("f");
	expect(feed.prefs.filter, "收窄后留下的隐形帮助不得吞掉下一次按键").toBe("no-system");

	// 详情页 q 与 Esc 一致：都是「返回上一层」，不是关闭视图。
	// 主图上的 Esc/q 会关闭视图（closed 会涨），所以只看按 q / Esc 前后的增量。
	// 之前若干轮的 Esc 已在主图上关过视图（closed 会涨），这里只看按 q / Esc 前后的增量。
	comp.handleInput("q");
	comp.handleInput("\x1b");
	comp.handleInput("\t");
	comp.handleInput("\r");
	expect(bar(27).includes("Esc/q 返回"), `成员详情底栏应显示「Esc/q 返回」：${bar(27)}`).toBeTruthy();
	const qBefore = closed;
	comp.handleInput("q");
	expect(bar(27).includes("Esc 关闭") && closed === qBefore, "详情页按 q 应回到主图，而不是关闭视图").toBeTruthy();
	comp.handleInput("\t");
	comp.handleInput("\r");
	comp.handleInput("\x1b");
	expect(bar(27).includes("Esc 关闭") && closed === qBefore, "详情页按 Esc 也应回到主图").toBeTruthy();

	// 任务面板：q 在列表页才是关闭视图，Esc 是返回主图。
	comp.handleInput("k");
	expect(bar(27).includes("Esc/k 返回主图"), `任务列表底栏应为「Esc/k 返回主图」：${bar(27)}`).toBeTruthy();
	comp.handleInput("\x1b");
	expect(bar(27).includes("Esc 关闭"), "任务列表按 Esc 应返回主图").toBeTruthy();
	comp.handleInput("k");
	comp.handleInput("\r");
	expect(bar(27).includes("Esc/q 返回列表"), `任务详情底栏应显示「Esc/q 返回列表」：${bar(27)}`).toBeTruthy();
	comp.handleInput("q");
	expect(bar(27).includes("Esc/k 返回主图"), "任务详情按 q 应回到任务列表").toBeTruthy();
	comp.handleInput("\r");
	comp.handleInput("\x1b");
	expect(bar(27).includes("Esc/k 返回主图"), "任务详情按 Esc 应回到任务列表").toBeTruthy();
	comp.handleInput("k");
	expect(bar(27).includes("Esc 关闭"), "任务列表按 k 应返回主图").toBeTruthy();
});

it("view：流水线主日志缺尾换行时自动补分隔，28 列帮助浮层不覆盖右边框", async () => {
	const { dir, paths } = freshProject("view-nl-and-narrow-help");
	try {
		mkdirSync(dirname(paths.timeline), { recursive: true });
		const first = { id: "m-no-nl", ts: 1000, from: "boss", fromLabel: "boss", to: "w1", toLabel: "w1", kind: "assign", summary: "旧消息" };
		writeFileSync(paths.timeline, JSON.stringify(first), "utf8");
		const feed = new ViewFeed();
		feed.attachTimeline(paths.timeline);
		feed.pushMessage({ from: "w1", to: "boss", kind: "report", summary: "新消息", ts: 2000 });
		const feed2 = new ViewFeed();
		feed2.attachTimeline(paths.timeline);
		const summaries = feed2.allMessages().map((m) => m.summary);
		expect(summaries.includes("旧消息") && summaries.includes("新消息"), `缺尾换行追加后两条消息都应可读：${JSON.stringify(summaries)}`).toBeTruthy();

		// 28 列下帮助浮层（boxW=24）右边框 `│` 不得被文字覆盖。
		const snap = buildViewSnapshot(makeSnapshotSource(makeTeamFixture(0, 0)), feed2, {
			inMode: true,
			bossCost: 0,
			bossTokens: 0,
			now: 2000,
		});
		const layout = computeLayout(snap, 28, 12, { page: 0, scrollY: 0, timelineMode: "compact" });
		const palette = createPalette(undefined, false, "zh");
		const lines = renderViewLines(snap, layout, palette, dev<RenderState>({ lang: "zh", now: 2000,
			selectedId: "boss",
			detailId: undefined,
			detailScroll: 0,
			showHelp: true,
			filter: "all",
			timelineMode: "compact",
			timelineCursor: 0,
			linkMode: "none",
			arrows: [],
		}));
		const geo = dev<NonNullable<ReturnType<typeof helpOverlayGeometry>>>(helpOverlayGeometry(layout, false, "zh"));
		expect(geo.boxW === 24, `28 列下帮助浮层应存在且宽 24：${JSON.stringify(geo)}`).toBeTruthy();
		const plainLines = lines.map((l) => stripTerminalSequences(l));
		for (let row = geo.y + 1; row < geo.y + geo.boxH - 1; row += 1) {
			const chars = [...(plainLines[row] ?? "")];
			// 28 列下帮助浮层每行左右边框列（geo.x 与 geo.x + geo.boxW - 1）都必须是 `│`，绝不被文字覆盖。
			expect(plainLines[row]?.includes("│"), `帮助浮层第 ${row} 行应含边框：${JSON.stringify(plainLines[row])}`).toBeTruthy();
			const rightSlice = plainLines[row]?.slice(geo.x, geo.x + geo.boxW) ?? "";
			expect(chars[geo.x] === "│" && visibleWidth(plainLines[row] ?? "") <= 28 && rightSlice.includes("│"), `28 列帮助浮层边框被破坏：${JSON.stringify(plainLines[row])}`).toBeTruthy();
			const boxBorderCount = (plainLines[row]?.match(/│/g) ?? []).length;
			expect(boxBorderCount, `28 列帮助浮层右边框不得被文字覆盖：${JSON.stringify(plainLines[row])}`).toBeGreaterThanOrEqual(2);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("view：矮终端帮助浮层截断时给出未显示行数，高窗口不误报", async () => {
	const feed = new ViewFeed();
	const snap = buildViewSnapshot(makeSnapshotSource(makeTeamFixture(0, 0)), feed, {
		inMode: true,
		bossCost: 0,
		bossTokens: 0,
		now: 2000,
	});
	const renderHelp = (w: number, h: number) => {
		const layout = computeLayout(snap, w, h, { page: 0, scrollY: 0, timelineMode: "compact" });
		const geo = helpOverlayGeometry(layout, false, "zh");
		const lines = renderViewLines(snap, layout, createPalette(undefined, false, "zh"), dev<RenderState>({ lang: "zh", now: 2000,
			selectedId: "boss",
			detailId: undefined,
			detailScroll: 0,
			showHelp: true,
			filter: "all",
			timelineMode: "compact",
			timelineCursor: 0,
			linkMode: "none",
			arrows: [],
		})).map((l) => stripTerminalSequences(l));
		return { geo: dev<NonNullable<ReturnType<typeof helpOverlayGeometry>>>(geo), lines };
	};
	const short = renderHelp(28, 12);
	expect(short.geo, "28×12 下帮助浮层应存在").toBeTruthy();
	const lastRow = nth(short.lines, short.geo.y + short.geo.boxH - 2) ?? "";
	expect(/… 还有 \d+ 行放不下/.test(lastRow), `矮终端最后一行应提示未显示行数：${JSON.stringify(lastRow)}`).toBeTruthy();
	expect(nth(short.lines, short.geo.y + short.geo.boxH - 2).includes("│"), "提示行不得覆盖左右边框").toBeTruthy();
	const tall = renderHelp(80, 40);
	expect(tall.geo && !tall.lines.some((l) => l.includes("放不下")), "高窗口放得下全部行时不得写截断提示").toBeTruthy();
	expect(tall.lines.some((l) => l.includes("淡点线")), "高窗口应完整画出最后一条图例").toBeTruthy();
});

it("view：多级树形部门全量展示（不按两级裁剪）、树序排列且列头/列表/详情均显示父子层级", async () => {
	const team = dev<Team>({
		version: 1,
		createdAt: "",
		root: "/tmp/tree-view",
		departments: [
			{ name: "qa", manager: "l1_qa", members: ["l1_qa"] },
			{ name: "cache", parent: "eng", manager: "l2_cache", members: ["l2_cache", "leaf_w"] },
			{ name: "eng", manager: "l1_eng", members: ["l1_eng", "eng_w"] },
		],
		members: {
			d0: { name: "d0", codename: "小直", role: "worker", department: "", hiredAt: "", sessionFile: "" },
			l1_eng: { name: "l1_eng", codename: "林舟", role: "manager", department: "eng", hiredAt: "", sessionFile: "" },
			eng_w: { name: "eng_w", codename: "小陆", role: "worker", department: "eng", hiredAt: "", sessionFile: "" },
			l2_cache: { name: "l2_cache", codename: "陈屿", role: "manager", department: "cache", hiredAt: "", sessionFile: "" },
			leaf_w: { name: "leaf_w", codename: "阿岩", role: "worker", department: "cache", hiredAt: "", sessionFile: "" },
			l1_qa: { name: "l1_qa", codename: "周宁", role: "manager", department: "qa", hiredAt: "", sessionFile: "" },
		},
	});
	const feed = new ViewFeed();
	const snap = buildViewSnapshot(makeSnapshotSource(team), feed, {
		inMode: true,
		bossCost: 0,
		bossTokens: 0,
		now: 5000,
	});
	// 1) 快照树序：直属 → eng → cache（紧跟父部 eng 后）→ qa，且包含第三级底层员工阿岩（不裁剪）
	expect(snap.departments.map((d) => d.name).join(","), `视图快照应按完整部门树序排列：${snap.departments.map((d) => d.name).join(",")}`).toBe(",eng,cache,qa");
	const cacheDept = dev<{ parent?: string; depth: number; pathLabel: string; members: Array<{ name: string }> }>(snap.departments.find((d) => d.name === "cache"));
	expect(cacheDept?.parent === "eng" && cacheDept?.depth === 2 && cacheDept?.pathLabel === "eng/cache", `子部门视图元数据不完整：${JSON.stringify(cacheDept)}`).toBeTruthy();
	expect(cacheDept.members.some((m) => m.name === "leaf_w"), "视图 UI 必须展示底层叶子成员（不可按两级裁剪）").toBeTruthy();

	const palette = createPalette(undefined, false, "zh");
	const baseState: Record<string, unknown> = {
		now: 5000,
		selectedId: "leaf_w",
		detailId: undefined,
		detailScroll: 0,
		showHelp: false,
		filter: "all",
		timelineMode: "hidden",
		timelineCursor: 0,
		linkMode: "none",
		arrows: [],
		lang: "zh",
	};
	// 2) 宽屏卡片模式：子部门列头显示树形前缀与父部门标
	const wideLayout = computeLayout(snap, 140, 38, { page: 0, scrollY: 0, timelineMode: "hidden" });
	const widePlain = renderViewLines(snap, wideLayout, palette, dev<RenderState>(baseState)).map((l) => stripTerminalSequences(l)).join("\n");
	expect(widePlain.includes("└─ cache ↖eng") && widePlain.includes("阿岩"), `宽屏视图应显示子部门层级标与底层员工：\n${widePlain}`).toBeTruthy();

	// 3) 窄屏 list 模式：成员标签显示完整路径 [eng/cache]
	const listLayout = computeLayout(snap, 54, 16, { page: 0, scrollY: 0, timelineMode: "hidden" });
	const listPlain = renderViewLines(snap, listLayout, palette, dev<RenderState>(baseState)).map((l) => stripTerminalSequences(l)).join("\n");
	expect(listPlain.includes("[eng/cache]") && listPlain.includes("阿岩"), `窄屏列表模式应显示完整部门路径：\n${listPlain}`).toBeTruthy();

	// 4) 详情面板：显示完整部门路径与上级部门
	const detailPlain = renderViewLines(snap, wideLayout, palette, dev<RenderState>({ lang: "zh", ...baseState, detailId: "leaf_w" }))
		.map((l) => stripTerminalSequences(l))
		.join("\n");
	expect(detailPlain.includes("eng/cache") && detailPlain.includes("上级部门：eng"), `成员详情页应显示父子部门层级：\n${detailPlain}`).toBeTruthy();
});

it("view/task-and-wait-trees：k 面板四页签（在途任务树 / 递归等待树 / 含仍在途父任务的历史交付树 + 祖先面包屑详情）", async () => {
	const {
		buildInflightTaskTreeRows,
		buildWaitingTreeRows,
		buildHistoryTaskTreeRows,
	} = __load0;

	const team = dev<Team>({
		version: 1,
		createdAt: "",
		root: "/tmp/task-tree-view",
		departments: [{ name: "eng", manager: "m1", members: ["m1", "w1", "w2"] }],
		members: {
			m1: { name: "m1", codename: "林舟", role: "manager", department: "eng", hiredAt: "", sessionFile: "" },
			w1: { name: "w1", codename: "阿岩", role: "worker", department: "eng", hiredAt: "", sessionFile: "" },
			w2: { name: "w2", codename: "何明", role: "worker", department: "eng", hiredAt: "", sessionFile: "" },
		},
	});
	const feed = new ViewFeed();
	feed.onBossWait(60_000, 10_000);
	const statuses = new Map([
		["m1", { name: "m1", state: "waiting", lastEventAt: 10_000, runStartedAt: 9_000, taskId: "t-l1" }],
		["w1", { name: "w1", state: "running", lastEventAt: 10_000, runStartedAt: 9_500, taskId: "t-l2a", currentTool: "edit cache.ts" }],
	]);
	const source = dev<SnapshotSource>({
		...makeSnapshotSource(team, { statuses }),
		waitingTargets: () => new Map([["boss", ["m1"]], ["m1", ["w1"]]]),
		inFlightTasks: () => [
			{
				taskId: "t-root",
				assigner: "user",
				assignerLabel: "用户",
				target: "boss",
				targetLabel: "boss",
				department: "",
				state: "active",
				title: "重构缓存引擎",
				rootTaskId: "t-root",
				text: "完成全仓缓存架构升级",
				createdAt: 1_000,
			},
			{
				taskId: "t-l1",
				assigner: "boss",
				assignerLabel: "boss",
				target: "m1",
				targetLabel: "林舟",
				department: "eng",
				state: "active",
				title: "缓存层拆分统筹",
				parentTaskId: "t-root",
				rootTaskId: "t-root",
				text: "拆分缓存实现与监控",
				createdAt: 2_000,
			},
			{
				taskId: "t-l2a",
				assigner: "m1",
				assignerLabel: "林舟",
				target: "w1",
				targetLabel: "阿岩",
				department: "eng",
				state: "active",
				title: "实现分段锁LRU",
				parentTaskId: "t-l1",
				rootTaskId: "t-root",
				text: "实现分段锁 LRU 淘汰逻辑",
				createdAt: 3_000,
			},
		],
		taskHistory: () => [
			{
				version: 1,
				taskId: "t-l2b",
				assigner: "m1",
				assignerLabel: "林舟",
				target: "w2",
				targetLabel: "何明",
				department: "eng",
				title: "编写监控指标采集",
				parentTaskId: "t-l1",
				rootTaskId: "t-root",
				text: "编写缓存监控指标",
				outcome: "done",
				createdAt: 2_500,
				finishedAt: 8_000,
				durationMs: 5_500,
				closedBy: "m1",
				closedByLabel: "林舟",
				summary: "指标采集已完工",
			},
		],
	});
	const snap = buildViewSnapshot(source, feed, { inMode: true, bossCost: 0, bossTokens: 0, now: 12_000 });

	// 1) 在途任务树：t-root -> t-l1 -> t-l2a，带完整祖先链与树形前缀
	const inflightRows = buildInflightTaskTreeRows(snap);
	expect(inflightRows.map((r) => `${r.depth}:${r.taskId}`).join(","), `在途任务树顺序与深度错误：${inflightRows.map((r) => `${r.depth}:${r.taskId}`).join(",")}`).toBe("0:t-root,1:t-l1,2:t-l2a");
	expect(nth(inflightRows, 2).ancestors.map((a) => a.taskId).join("->"), `叶子任务应携带完整祖先面包屑：${JSON.stringify(nth(inflightRows, 2).ancestors)}`).toBe("t-root->t-l1");

	// 2) 等待树：boss -> 林舟(eng) -> 阿岩(eng)，递归展开且标出 edit 工具
	const waitRows = buildWaitingTreeRows(snap);
	expect(waitRows.map((r) => `${r.depth}:${r.nodeId}`).join(","), `等待树应递归展开 boss -> m1 -> w1：${waitRows.map((r) => `${r.depth}:${r.nodeId}`).join(",")}`).toBe("0:boss,1:m1,2:w1");
	expect(nth(waitRows, 2).statusNote.includes("edit cache.ts"), `等待树叶子应显示下游实时工具态：${nth(waitRows, 2).statusNote}`).toBeTruthy();

	// 3) 历史树：t-l2b 已结单，但其父任务 t-l1、根任务 t-root 以及同树在途兄弟 t-l2a 均被纳入并标为 live-in-history
	const histRows = buildHistoryTaskTreeRows(snap);
	expect(histRows.map((r) => `${r.depth}:${r.taskId}:${r.highlight ?? "closed"}`).join(","), `历史树应纳入仍在途的父/根/兄弟任务并做特殊标记：${histRows.map((r) => `${r.depth}:${r.taskId}:${r.highlight ?? "closed"}`).join(",")}`).toBe("0:t-root:live-in-history,1:t-l1:live-in-history,2:t-l2b:closed,2:t-l2a:live-in-history");

	// 4) 渲染四页签与详情页验证
	const layout = computeLayout(snap, 130, 32, { page: 0, scrollY: 0, timelineMode: "hidden" });
	const palette = createPalette(undefined, false, "zh");
	const renderTab = (tasksTab: string, cursor = 0, detailOpen = false) =>
		renderViewLines(snap, layout, palette, dev<RenderState>({ lang: "zh", now: 12_000,
			selectedId: undefined,
			detailId: undefined,
			detailScroll: 0,
			showHelp: false,
			tasksOpen: true,
			tasksTab: tasksTab as RenderState["tasksTab"],
			tasksCursor: cursor,
			tasksDetailOpen: detailOpen,
			tasksDetailScroll: 0,
			filter: "all",
			timelineMode: "hidden",
			timelineCursor: 0,
			arrows: [],
		}))
			.map((l) => stripTerminalSequences(l))
			.join("\n");

	const inflightView = renderTab("inflight");
	expect(inflightView.includes("重构缓存引擎") && inflightView.includes("└─ ") && inflightView.includes("实现分段锁LRU"), `在途任务树应画出层级与标题：\n${inflightView}`).toBeTruthy();

	const detailView = renderTab("inflight", 2, true);
	expect(detailView.includes("任务来源：重构缓存引擎(t-root) → 缓存层拆分统筹(t-l1) → 实现分段锁LRU(当前)"), `任务详情应展示完整任务来源面包屑：\n${detailView}`).toBeTruthy();

	const waitView = renderTab("waiting");
	expect(waitView.includes("boss") && waitView.includes("林舟(eng)") && waitView.includes("阿岩(eng)") && waitView.includes("edit cache.ts"), `等待树页签应完整展示递归阻塞链：\n${waitView}`).toBeTruthy();

	const histView = renderTab("history");
	expect(histView.includes("[在途]") && histView.includes("重构缓存引擎") && histView.includes("编写监控指标采集"), `历史树应以 [在途] 特殊高亮显示尚未结单的父/根任务：\n${histView}`).toBeTruthy();
});

it("view/scroll-clip：视口裁剪平滑滚动、局部卡片显示、路由与点击边界保护", () => {
	// 1) Canvas.withClip 裁剪边界与宽字符截断不越界。
	const c = new Canvas(16, 6);
	c.drawText(0, 0, "HEADER-LINE-KEEP", undefined, 16);
	c.drawText(0, 5, "FOOTER-LINE-KEEP", undefined, 16);
	c.withClip({ x: 1, y: 1, w: 14, h: 4 }, () => {
		// 画一个上下均超出裁剪区的框：顶边(y=0)与底边(y=5)绝不能覆盖页眉页脚。
		c.drawBox(2, 0, 10, 6, undefined, { title: " 标题 ", fill: true });
		c.drawText(4, 2, "中文内容截断测试", undefined, 12);
	});
	const cPlain = c.toLines().map((l) => stripTerminalSequences(l));
	expect(nth(cPlain, 0), `上裁剪外不得被覆盖：${JSON.stringify(nth(cPlain, 0))}`).toBe("HEADER-LINE-KEEP");
	expect(nth(cPlain, 5), `下裁剪外不得被覆盖：${JSON.stringify(nth(cPlain, 5))}`).toBe("FOOTER-LINE-KEEP");
	expect(nth(cPlain, 1).includes("│") && nth(cPlain, 4).includes("│"), `裁剪区内应保留卡片左右竖边：\n${cPlain.join("\n")}`).toBeTruthy();
	for (const line of cPlain) {
		expect(visibleWidth(line), `裁剪后每行显示宽度仍须严格为 16，实际 ${visibleWidth(line)}`).toBe(16);
	}

	// 2) 模拟 2 个 7 人部门，逐行滚动 scrollY = 0..maxScrollY，验证局部卡片连续可见且不留整块空白。
	const team = makeTeamFixture(2, 7);
	delete team.members.d1;
	nth(team.departments, 0).name = "修复部";
	nth(team.departments, 1).name = "审查部";
	for (const m of Object.values(team.members)) {
		if (m.department === "前端部") m.department = "修复部";
		if (m.department === "后端部") m.department = "审查部";
	}
	const feed = new ViewFeed();
	const source = makeSnapshotSource(team);
	const snap = buildViewSnapshot(source, feed, { inMode: true, bossCost: 0.3, bossTokens: 4000, now: 20_000 });
	const palette = createPalette(fakeTheme("dark"), false, "zh");

	const baseLayout = computeLayout(snap, 120, 36, { page: 0, scrollY: 0, timelineMode: "compact" });
	expect(baseLayout.maxScrollY, `两列 7 人在 120x36 下应可纵向滚动，实际 maxScrollY=${baseLayout.maxScrollY}`).toBeGreaterThan(7);
	const cardsTop = baseLayout.deptArea.y + 1;
	const cardsBottom = baseLayout.deptArea.y + baseLayout.deptArea.h;

	// scrollY = 1：首行部长卡(高 7 行)仅顶边滚出 1 行，剩余 6 行必须仍显示在视口顶部，不得整卡消失。
	const layout1 = computeLayout(snap, 120, 36, { page: 0, scrollY: 1, timelineMode: "compact" });
	const m1Anchor1 = layout1.anchors.get("m1");
	expect(m1Anchor1?.visible === true && m1Anchor1.rect.y === cardsTop - 1, `scrollY=1 时部长1 应处于局部可见态：${JSON.stringify(m1Anchor1)}`).toBeTruthy();
	expect(layout1.cards.some((card) => card.id === "m1"), "scrollY=1 时部长1 必须保留在渲染卡片列表中").toBeTruthy();

	const lines1 = renderViewLines(snap, layout1, palette, { lang: "zh",
		now: 20_000,
		selectedId: undefined,
		detailId: undefined,
		detailScroll: 0,
		showHelp: false,
		filter: "all",
		timelineMode: "compact",
		timelineCursor: 0,
		arrows: [],
	}).map((l) => stripTerminalSequences(l));
	expect(nth(lines1, layout1.deptArea.y).includes("修复部 7人") && nth(lines1, layout1.deptArea.y).includes("审查部 7人"), `部门标题行不得被上滚卡片覆盖：${nth(lines1, layout1.deptArea.y)}`).toBeTruthy();
	expect(nth(lines1, cardsTop).includes("│") && nth(lines1, cardsTop).includes("空闲"), `scrollY=1 时 cardsTop 行应直接显示局部卡片内容而非空白：${nth(lines1, cardsTop)}`).toBeTruthy();
	expect(nth(lines1, cardsTop + 5).includes("└") && nth(lines1, cardsTop + 5).includes("┘"), `scrollY=1 时 cardsTop+5 行应画出部长卡底边框：${nth(lines1, cardsTop + 5)}`).toBeTruthy();
	expect(nth(lines1, cardsBottom).startsWith("├"), `底部局部卡片不得越界覆盖时间线顶边框：${nth(lines1, cardsBottom)}`).toBeTruthy();

	// scrollY = 6：仅剩底边框 1 行仍可见；scrollY = 7：完全滚出视口并标记 offscreen="up"。
	const layout6 = computeLayout(snap, 120, 36, { page: 0, scrollY: 6, timelineMode: "compact" });
	expect(layout6.anchors.get("m1")?.visible, "scrollY=6 时部长1 底边 1 行仍应可见").toBe(true);
	const layout7 = computeLayout(snap, 120, 36, { page: 0, scrollY: 7, timelineMode: "compact" });
	expect(layout7.anchors.get("m1")?.visible === false && layout7.anchors.get("m1")?.offscreen === "up", "scrollY=7 时部长1 应完全离屏并标记 up").toBeTruthy();

	// 全程遍历所有 scrollY 位置：行数、列宽、外框、标题行与消息路由均不破损。
	const anim = new MessageAnimator("on");
	const msg = feed.pushMessage({ from: "boss", to: "m1", kind: "assign", summary: "派发任务", ts: 20_000 });
	anim.enqueue(msg, 20_000, 30);
	const arrows = anim.tick(20_500);
	for (let sy = 0; sy <= baseLayout.maxScrollY; sy++) {
		const lay = computeLayout(snap, 120, 36, { page: 0, scrollY: sy, timelineMode: "compact" });
		const route = dev<NonNullable<ReturnType<typeof routeMessage>>>(routeMessage(lay, "boss", "m1"));
		expect(route.points.length >= 2, `scrollY=${sy} 时 boss→m1 路由不应中断`).toBeTruthy();
		for (const pt of route.points) {
			const b = lay.bossCard;
			const inBoss = pt.x > b.x && pt.x < b.x + b.w - 1 && pt.y > b.y && pt.y < b.y + b.h - 1;
			expect(!inBoss, `scrollY=${sy} 时路由不得穿入 boss 卡内部：${JSON.stringify(pt)}`).toBeTruthy();
		}
		const rendered = renderViewLines(snap, lay, palette, { lang: "zh",
			now: 20_500,
			selectedId: undefined,
			detailId: undefined,
			detailScroll: 0,
			showHelp: false,
			filter: "all",
			timelineMode: "compact",
			timelineCursor: 0,
			arrows,
		});
		expect(rendered.length, `scrollY=${sy} 行数必须严格为 36`).toBe(36);
		for (const line of rendered) {
			expect(visibleWidth(line), `scrollY=${sy} 每行显示宽度必须严格为 120`).toBe(120);
		}
		const plainHeader = stripTerminalSequences(nth(rendered, lay.deptArea.y));
		expect(plainHeader.includes("修复部 7人") && plainHeader.includes("审查部 7人"), `scrollY=${sy} 部门标题行应完整保留：${plainHeader}`).toBeTruthy();
	}

	// 3) 鼠标点击命中保护：scrollY=2 时点击部门标题行不得误中已上滚的部长卡，点击可见区内则应命中。
	const fakeTui = dev<TUI>({ terminal: { rows: 36 }, requestRender() {} });
	const bridge = dev<ConstructorParameters<typeof StewardViewComponent>[3]>({
		getSource: () => source,
		getBossUsage: () => ({ cost: 0.3, tokens: 4000 }),
		isInMode: () => true,
		getViewConfig: () => ({ motion: "off", ascii: false , language: "zh" }),
	});
	feed.prefs.scrollY = 2;
	feed.prefs.selectedId = undefined;
	const comp = new StewardViewComponent(fakeTui, fakeTheme("dark"), feed, bridge, [], () => {});
	comp.render(120);
	const m1Card = dev<{ rect: { x: number; y: number } }>(panel(comp).lastLayout.cards.find((card) => card.id === "m1"));
	expect(m1Card.rect.y === cardsTop - 2, "组件布局应处于 scrollY=2 局部可见状态").toBeTruthy();
	comp.handleMouse(dev<Parameters<typeof comp.handleMouse>[0]>({ type: "click", button: "left", x: m1Card.rect.x + 2, y: panel(comp).lastLayout.deptArea.y, clickCount: 1 }));
	expect(feed.prefs.selectedId, `点击部门标题行不得误中已裁掉的卡片顶部，实际选中 ${feed.prefs.selectedId}`).toBe(undefined);
	comp.handleMouse(dev<Parameters<typeof comp.handleMouse>[0]>({ type: "click", button: "left", x: m1Card.rect.x + 2, y: cardsTop, clickCount: 1 }));
	expect(feed.prefs.selectedId, `点击局部卡片可见行应选中 m1，实际 ${feed.prefs.selectedId}`).toBe("m1");
	comp.dispose();
});

it("view/tasks-width：宽屏历史树与在途树按剩余列宽完整展示，不再 20 字/36 列硬截断", async () => {
	const team = makeTeamFixture(1, 2);
	const feed = new ViewFeed();
	const longGoal = "对 HEAD dc3a500 的「rack-route 边界与重试策略」做独立复核";
	const full20Title = "组织修复部和审查部多轮审查修复回归验收";
	const source = dev<SnapshotSource>({
		...makeSnapshotSource(team),
		inFlightTasks: () => [
			{
				taskId: "t-live-long",
				assigner: "m1",
				assignerLabel: "周宁",
				target: "w1_1",
				targetLabel: "顾青",
				department: "前端部",
				state: "active",
				text: longGoal,
				createdAt: 10_000,
			},
		],
		taskHistory: () => [
			{
				version: 1,
				taskId: "t-hist-long",
				assigner: "m1",
				assignerLabel: "周宁",
				target: "w1_1",
				targetLabel: "顾青",
				department: "前端部",
				text: longGoal,
				outcome: "done",
				createdAt: 1_000,
				finishedAt: 5_000,
				durationMs: 4_000,
				closedBy: "m1",
				closedByLabel: "周宁",
				summary: "复核完成",
			},
			{
				version: 1,
				taskId: "t-hist-20c",
				assigner: "user",
				assignerLabel: "用户",
				target: "boss",
				targetLabel: "boss",
				department: "",
				title: full20Title,
				text: "长目标正文",
				outcome: "done",
				createdAt: 500,
				finishedAt: 6_000,
				durationMs: 5_500,
				closedBy: "boss",
				closedByLabel: "boss",
				summary: "全部完工",
			},
		],
	});
	const snap = buildViewSnapshot(source, feed, { inMode: true, bossCost: 0, bossTokens: 0, now: 12_000 });
	const palette = createPalette(fakeTheme("dark"), false, "zh");

	const wideLayout = computeLayout(snap, 140, 32, { page: 0, scrollY: 0, timelineMode: "hidden" });
	for (const tab of ["inflight", "history"]) {
		const rendered = renderViewLines(snap, wideLayout, palette, { lang: "zh",
			now: 12_000,
			selectedId: undefined,
			detailId: undefined,
			detailScroll: 0,
			showHelp: false,
			tasksOpen: true,
			tasksTab: tab as RenderState["tasksTab"],
			tasksCursor: 0,
			tasksDetailOpen: false,
			tasksDetailScroll: 0,
			filter: "all",
			timelineMode: "hidden",
			timelineCursor: 0,
			arrows: [],
		});
		expect(rendered.every((l) => visibleWidth(l) === 140), `${tab}@140 每行宽须严格 140`).toBeTruthy();
		const plain = rendered.map((l) => stripTerminalSequences(l)).join("\n");
		expect(plain.includes(`${longGoal} (`), `${tab}@140 宽屏应完整展示无 title 任务的 goal 且与括号间留空：\n${plain}`).toBeTruthy();
		if (tab === "history") {
			expect(plain.includes(`${full20Title} (`), `history@140 宽屏 20 个汉字标题(40列)不得被 36 列硬截断：\n${plain}`).toBeTruthy();
		}
	}

	// 窄屏下应安全截断并保留主文本与元信息之间的空格，不破宽。
	const narrowLayout = computeLayout(snap, 64, 20, { page: 0, scrollY: 0, timelineMode: "hidden" });
	const narrowRendered = renderViewLines(snap, narrowLayout, palette, { lang: "zh",
		now: 12_000,
		selectedId: undefined,
		detailId: undefined,
		detailScroll: 0,
		showHelp: false,
		tasksOpen: true,
		tasksTab: "history",
		tasksCursor: 0,
		tasksDetailOpen: false,
		tasksDetailScroll: 0,
		filter: "all",
		timelineMode: "hidden",
		timelineCursor: 0,
		arrows: [],
	});
	expect(narrowRendered.every((l) => visibleWidth(l) === 64), "history@64 窄屏每行宽须严格 64").toBeTruthy();
	const narrowPlain = narrowRendered.map((l) => stripTerminalSequences(l)).join("\n");
	expect(/… \(/.test(narrowPlain), `窄屏截断后省略号与元信息括号间仍应保留空格：\n${narrowPlain}`).toBeTruthy();
});

it("view/tasks-panel：列表实时缩短后 ↑/PageUp 从可见高亮行开始导航", () => {
	const team = makeTeamFixture(1, 2);
	const titles = ["任务甲正文", "任务乙正文", "任务丙正文", "任务丁正文", "任务戊正文", "任务己正文", "任务庚正文", "任务辛正文", "任务壬正文", "任务癸正文"];
	const rowsOf = (n: number) =>
		Array.from({ length: n }, (_, i) => ({
			taskId: `t-nav-${i}`,
			assigner: "boss",
			assignerLabel: "boss",
			target: "m1",
			targetLabel: "承远",
			department: "前端部",
			state: "active",
			text: nth(titles, i),
			createdAt: 10_000 + i,
		}));
	let rows = rowsOf(3);
	const source = dev<SnapshotSource>({ ...makeSnapshotSource(team), inFlightTasks: () => rows, taskHistory: () => [] });
	const comp = new StewardViewComponent(
		dev<TUI>({ terminal: { rows: 32, columns: 110 }, requestRender() {} }),
		fakeTheme("dark"),
		new ViewFeed(),
		dev<ConstructorParameters<typeof StewardViewComponent>[3]>({ getSource: () => source, isInMode: () => true, getBossUsage: () => ({ cost: 0, tokens: 0 }), getViewConfig: () => ({ motion: "off", ascii: false , language: "zh" }) }),
		[],
		() => {},
	);
	const plain = () => comp.render(110).map((l) => stripTerminalSequences(l)).join("\n");
	const selected = () => plain().split("\n").find((l) => l.includes("▸")) ?? "";

	comp.handleInput("k");
	plain();
	comp.handleInput("\x1b[B");
	comp.handleInput("\x1b[B");
	plain();
	expect(panel(comp).tasksCursor === 2 && selected().includes("任务丙正文"), `三行时下移到末行应选中丙：\n${plain()}`).toBeTruthy();

	// 实时缩短到两行：未按键前渲染只钳显示，光标仍是旧值；第一次 ↑ 应从可见末行弹到前一行。
	rows = rowsOf(2);
	plain();
	expect(panel(comp).tasksCursor, `缩短后未按键盘时光标可保留旧值，等待输入前收敛：${panel(comp).tasksCursor}`).toBe(2);
	comp.handleInput("\x1b[A");
	expect(panel(comp).tasksCursor === 0 && selected().includes("任务甲正文"), `缩为两行后第一次 ↑ 不应停在末行，应选中甲：\n${plain()}`).toBeTruthy();

	// 翻页键、PageDown、PageUp 也都从可见高亮行出发：十行末页缩到三行后 PageUp 应回到首行。
	rows = rowsOf(10);
	plain();
	comp.handleInput("\x1b[6~");
	comp.handleInput("\x1b[6~");
	plain();
	expect(panel(comp).tasksCursor === 9 && selected().includes("任务癸正文"), `十行时两次 PageDown 应选中末行癸：${panel(comp).tasksCursor}`).toBeTruthy();
	rows = rowsOf(3);
	plain();
	comp.handleInput("\x1b[5~");
	expect(panel(comp).tasksCursor === 0 && selected().includes("任务甲正文"), `缩为三行后 PageUp 应从可见末行跳到首行甲：\n${plain()}`).toBeTruthy();
});

it("view/tasks-panel：详情目标被实时清空后不再拦截导航输入", () => {
	const team = makeTeamFixture(1, 2);
	let rows = [
		{ taskId: "t-detail-a", assigner: "boss", assignerLabel: "boss", target: "m1", targetLabel: "承远", department: "前端部", state: "active", text: "任务甲正文", createdAt: 10_000 },
		{ taskId: "t-detail-b", assigner: "boss", assignerLabel: "boss", target: "m1", targetLabel: "承远", department: "前端部", state: "active", text: "任务乙正文", createdAt: 10_001 },
	];
	const source = dev<SnapshotSource>({ ...makeSnapshotSource(team), inFlightTasks: () => rows, taskHistory: () => [] });
	const comp = new StewardViewComponent(
		dev<TUI>({ terminal: { rows: 32, columns: 110 }, requestRender() {} }),
		fakeTheme("dark"),
		new ViewFeed(),
		dev<ConstructorParameters<typeof StewardViewComponent>[3]>({ getSource: () => source, isInMode: () => true, getBossUsage: () => ({ cost: 0, tokens: 0 }), getViewConfig: () => ({ motion: "off", ascii: false , language: "zh" }) }),
		[],
		() => {},
	);
	const plain = () => comp.render(110).map((l) => stripTerminalSequences(l)).join("\n");

	comp.handleInput("k");
	plain();
	comp.handleInput("\r");
	plain();
	expect(panel(comp).tasksDetailOpen && plain().includes("任务详情"), `列表中仍有任务时详情应正常打开：\n${plain()}`).toBeTruthy();
	comp.handleInput("2");
	expect(panel(comp).tasksTab, `详情打开期间数字键应仍由详情态处理：${panel(comp).tasksTab}`).toBe("inflight");

	// 实时报表把列表清空：渲染不再画详情，键盘不能被不可见详情继续截获。
	rows = [];
	plain();
	expect(panel(comp).tasksDetailOpen && !plain().includes("任务详情"), `列表清空后详情不应再绘制：\n${plain()}`).toBeTruthy();
	comp.handleInput("2");
	expect(panel(comp).tasksTab, `详情目标消失后按 2 应切到等待树页签：${panel(comp).tasksTab}`).toBe("waiting");
	const waitingPlain = plain();
	expect(waitingPlain.includes("[2] 等待树 (0)") && !waitingPlain.includes("任务详情"), `清空后按 2 应渲染等待树页签：\n${waitingPlain}`).toBeTruthy();
	comp.handleInput("\t");
	expect(panel(comp).tasksTab, `详情目标消失后 Tab 应继续切页签：${panel(comp).tasksTab}`).toBe("plans");
});
