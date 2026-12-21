import { expect, it } from "vitest";
import { Canvas, MessageAnimator, StewardViewComponent, ViewFeed, buildViewSnapshot, computeLayout, createPalette, helpOverlayGeometry, renderViewLines, routeMessage } from "../../src/tui/view/index.js";
import * as __load0 from "../../src/tui/view/task-tree.js";
import { visibleWidth, stripTerminalSequences } from "@earendil-works/pi-tui";
import { freshProject } from "../helpers/fixture.js";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { dev, fakeTheme, last, makeSnapshotSource, makeTeamFixture, nth, peek, type RenderState, type SnapshotSource, type Team, type TUI } from "./_view-helpers.js";

/** Component-private state: the test reads cursor / tab / latest layout directly, which the product does not expose. */
interface PanelInternals {
	lastLayout: { cards: Array<{ id: string; rect: { x: number; y: number } }>; deptArea: { y: number } };
	tasksCursor: number;
	tasksDetailOpen: boolean;
	tasksTab: string;
}
const panel = (target: unknown) => peek<PanelInternals>(target);

it("view/bottom-bar: narrow bottom bars drop whole items, always keep the exit key, and never show half a phrase", () => {
	const team = makeTeamFixture(2, 2);
	const feed = new ViewFeed();
	feed.setLanguage("zh");
	const source = makeSnapshotSource(team, {
		pendingTasks: new Map([["T-1", { target: "m1", text: "Coordinate frontend refactor" }]]),
	});
	const snap = buildViewSnapshot(source, feed, { inMode: true, bossCost: 0, bossTokens: 0, now: 10_000 });
	const palette = createPalette(fakeTheme("dark"), false, "zh");
	const states: Record<string, Record<string, unknown>> = {
		main: {},
		tasks: { tasksOpen: true, tasksTab: "inflight", tasksCursor: 0, tasksDetailOpen: false },
		tasksDetail: { tasksOpen: true, tasksTab: "inflight", tasksCursor: 0, tasksDetailOpen: true },
		memberDetail: { detailId: "m1" },
	};
	// Every phrase must be "key + space + full label"; the whitelist is the only legal set.
	const allowed: Record<string, string[]> = {
		main: ["Esc 关闭", "Tab 选人", "Enter 详情", "k 任务(1)", "t 时间线", "f 过滤", "r 重放", "←→ 翻页", "↑↓ 滚动", "h 帮助"],
		tasks: ["Esc/k 返回主图", "Tab/←→ 切页签", "↑↓ 选择", "Enter 详情", "q 关闭", "h 帮助"],
		tasksDetail: ["Esc/q 返回列表", "↑↓ 滚动", "h 帮助"],
		memberDetail: ["Esc/q 返回", "↑↓ 滚动日志", "t 任务(1)", "e 展开全文", "h 帮助"],
	};
	const exitKey: Record<string, string> = { main: "Esc 关闭", tasks: "Esc/k 返回主图", tasksDetail: "Esc/q 返回列表", memberDetail: "Esc/q 返回" };
	// Column-bound measurement (coupled with overlay reachability at height 22): below 28 columns not even the help overlay can be drawn,
	// so the bottom bar does not advertise `h`, while the remaining hints are still placed by priority whenever they fit; `h Help` appears only from 28 columns on.
	const expected: Record<string, Record<number, string[]>> = {
		main: {
			20: ["Esc 关闭"],
			22: ["Esc 关闭"],
			25: ["Esc 关闭", "k 任务(1)"],
			26: ["Esc 关闭", "k 任务(1)"],
			27: ["Esc 关闭", "k 任务(1)"],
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
			130: ["Esc/q 返回", "↑↓ 滚动日志", "t 任务(1)", "e 展开全文", "h 帮助"],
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
		expect(visibleWidth(bar), `${name} w=${w} bottom bar width should be ${w}, actual ${visibleWidth(bar)}`).toBe(w);
		// Trim the frame and right-hand padding, then split phrases by the separator; any leftover (e.g. `h Help-+`) is exposed verbatim.
		return bar.slice(1, -1).replace(/[─-]+$/, "").replace(/^[─-]+/, "").split(" · ").map((g) => g.trim()).filter((g) => g.length > 0);
	};

	for (const [name, widths] of Object.entries(expected)) {
		for (const [wKey, want] of Object.entries(widths)) {
			const w = Number(wKey);
			const got = bottomGroups(name, w);
			expect(got.length, `${name} w=${w} should keep ${want.length} groups, actual ${got.length}：${got.join(" | ")}`).toBe(want.length);
			for (let i = 0; i < want.length; i++) expect(got[i], `${name} w=${w} #${i + 1} should be "${want[i]}", actual "${got[i]}" : ${got.join(" | ")}`).toBe(want[i]);
		}
		// Sweep every column width: each phrase must hit the whitelist, the exit key must always be present, the kept set must grow monotonically with width;
		// and `h Help` may only appear in exact sync with the overlay actually being drawable (advertising h below 28 columns counts as a failure).
		let prev = new Set<string>();
		let prevHelpVisible: boolean | undefined;
		for (let w = 20; w <= 90; w++) {
			const got = bottomGroups(name, w);
			expect(got[0], `${name} w=${w} first item must be the current page exit key, actual "${got[0]}"`).toBe(exitKey[name]);
			for (const group of got) expect((allowed[name] ?? []).includes(group), `${name} w=${w} contains a half or unknown phrase "${group}" : ${got.join(" | ")}`).toBeTruthy();
			const helpVisible = helpOverlayGeometry(computeLayout(snap, w, 22, { page: 0, scrollY: 0, timelineMode: "compact" }), false, "zh") !== undefined;
			expect(got.includes("h 帮助"), `${name} w=${w} help hint should match overlay visibility (overlay ${helpVisible ? "drawable" : "not drawable"}): ${got.join(" | ")}`).toBe(helpVisible);
			const cur = new Set(got);
			// Widening never drops an already-shown hint, except at the single 28-column boundary where the priority-1 `h help`
			// item becomes drawable and may legitimately displace lower-priority hints that just fit at 27 columns.
			if (prevHelpVisible === helpVisible) {
				for (const group of prev) expect(cur.has(group), `${name} width grows to ${w} and should not drop already shown "${group}"`).toBeTruthy();
			}
			prev = cur;
			prevHelpVisible = helpVisible;
		}
	}
	// Wide 130 columns keeps a fixed order (the space-connection overlay is gone).
	const wide = bottomGroups("main", 130);
	const fixed = ["Esc 关闭", "Tab 选人", "Enter 详情", "k 任务(1)", "t 时间线", "f 过滤", "r 重放", "h 帮助"];
	expect(fixed.every((group, i) => wide[i] === group), `wide bottom bar order should be consistent: ${wide.join(" | ")}`).toBeTruthy();
});

it("view/bottom-bar-narrow-hints: width 20-27 keeps placeable hints and the 27→28 boundary only yields to the priority-1 help hint (en/zh)", () => {
	const expectedByLang: Record<"en" | "zh", Record<number, string[]>> = {
		en: {
			20: ["Esc close"],
			21: ["Esc close"],
			22: ["Esc close"],
			23: ["Esc close"],
			24: ["Esc close"],
			25: ["Esc close"],
			26: ["Esc close"],
			27: ["Esc close", "k tasks(0)"],
			28: ["Esc close", "h help"],
			36: ["Esc close", "k tasks(0)", "h help"],
		},
		zh: {
			20: ["Esc 关闭"],
			21: ["Esc 关闭"],
			22: ["Esc 关闭"],
			23: ["Esc 关闭"],
			24: ["Esc 关闭"],
			25: ["Esc 关闭", "k 任务(0)"],
			26: ["Esc 关闭", "k 任务(0)"],
			27: ["Esc 关闭", "k 任务(0)"],
			28: ["Esc 关闭", "h 帮助"],
			34: ["Esc 关闭", "k 任务(0)", "h 帮助"],
		},
	};
	for (const lang of ["en", "zh"] as const) {
		const team = makeTeamFixture(2, 2);
		const feed = new ViewFeed();
		feed.setLanguage(lang);
		const snap = buildViewSnapshot(makeSnapshotSource(team), feed, { inMode: true, bossCost: 0, bossTokens: 0, now: 10_000 });
		const palette = createPalette(fakeTheme("dark"), false, lang);
		for (const [wKey, want] of Object.entries(expectedByLang[lang])) {
			const w = Number(wKey);
			const layout = computeLayout(snap, w, 22, { page: 0, scrollY: 0, timelineMode: "compact" });
			const lines = renderViewLines(
				snap,
				layout,
				palette,
				dev<RenderState>({
					lang,
					now: 10_000,
					selectedId: undefined,
					detailId: undefined,
					detailScroll: 0,
					showHelp: false,
					filter: "all",
					timelineMode: "compact",
					timelineCursor: 0,
					linkMode: "none",
					arrows: [],
				}),
			);
			const bar = stripTerminalSequences(last(lines));
			expect(visibleWidth(bar), `${lang} w=${w} bottom bar must not overflow, actual width ${visibleWidth(bar)}`).toBe(w);
			const got = bar.slice(1, -1).replace(/[─-]+$/, "").replace(/^[─-]+/, "").split(" · ").map((g) => g.trim()).filter((g) => g.length > 0);
			expect(got, `${lang} w=${w} hint selection: ${got.join(" | ")}`).toEqual(want);
			const helpVisible = helpOverlayGeometry(layout, false, lang) !== undefined;
			expect(got.includes(lang === "en" ? "h help" : "h 帮助"), `${lang} w=${w} help hint visibility`).toBe(helpVisible);
		}
	}
});

it("view/bottom-bar-help: invisible help under 28 columns does not swallow keys, opens at 28+, a key still works after narrowing, and q matches Esc as back-one-level", () => {
	const team = makeTeamFixture(2, 2);
	const feed = new ViewFeed();
	feed.setLanguage("zh");
	const source = makeSnapshotSource(team, {
		pendingTasks: new Map([["T-1", { target: "m1", text: "Coordinate frontend refactor" }]]),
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
	// Narrow widths truncate the overlay title with an ellipsis, so use the never-truncated "any key closes" line to tell whether the overlay is really drawn.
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
	// Each page picks one key with a guaranteed observable side effect, proving the keypress is not swallowed by the invisible help layer.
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
			// Start from a clean main-map state each round, then measure help visibility and key behaviour after entering that page.
			comp.handleInput("\x1b");
			comp.handleInput("\x1b");
			comp.handleInput("\x1b");
			feed.prefs.filter = "all";
			dev<() => void>(enter[name])();
			const barText = bar(w);
			if (w < 28) {
				expect(!barText.includes("h 帮助"), `${name} w=${w} the bottom bar should not advertise h Help when the overlay cannot be drawn: ${barText}`).toBeTruthy();
				expect(!barText.includes("q 关闭"), `${name} w=${w} detail pages should not advertise q as close: ${barText}`).toBeTruthy();
				// h must not open an invisible overlay; the following keypress must really take effect (proving it was not swallowed).
				comp.handleInput("h");
				expect(!helpShown(w), `${name} w=${w} h should not enter an invisible help state`).toBeTruthy();
				expect(dev<() => boolean>(probe[name])(), `${name} w=${w} invisible help must not swallow the next key: ${bar(w)}`).toBeTruthy();
			} else {
				expect(barText.includes("h 帮助"), `${name} w=28 the bottom bar should advertise h Help when the overlay is drawable: ${barText}`).toBeTruthy();
				comp.handleInput("h");
				expect(helpShown(28), `${name} w=28 h should open the help overlay`).toBeTruthy();
				// With the overlay open, any key only closes the overlay and does not trigger that key's own action.
				comp.handleInput("f");
				expect(!helpShown(28) && feed.prefs.filter === "all", `${name} the first key while help is open only closes the overlay`).toBeTruthy();
				expect(dev<() => boolean>(probe[name])(), `${name} the next key after closing help should work normally`).toBeTruthy();
			}
		}
	}
	// Open help on a wide screen then narrow to 27 columns: the overlay cannot be drawn, the state must auto-collapse, and the next keypress still works.
	comp.handleInput("\x1b");
	comp.handleInput("\x1b");
	comp.handleInput("\x1b");
	feed.prefs.filter = "all";
	comp.render(100);
	comp.handleInput("h");
	expect(helpShown(100), "h should open help on a wide screen").toBeTruthy();
	comp.render(27);
	expect(!helpShown(27), "the overlay should disappear after narrowing to 27 columns").toBeTruthy();
	comp.handleInput("f");
	expect(feed.prefs.filter, "the invisible help left after narrowing must not swallow the next key").toBe("no-system");

	// Detail page: q behaves like Esc, both mean "back one level", not "close the view".
	// Esc/q on the main map do close the view (closed increases), so only look at the delta around pressing q / Esc.
	// Earlier rounds already closed the view from the main map with Esc (closed increases); here only the delta around pressing q / Esc matters.
	comp.handleInput("q");
	comp.handleInput("\x1b");
	comp.handleInput("\t");
	comp.handleInput("\r");
	expect(bar(27).includes("Esc/q 返回"), `member detail bottom bar should show "Esc/q back": ${bar(27)}`).toBeTruthy();
	const qBefore = closed;
	comp.handleInput("q");
	expect(bar(27).includes("Esc 关闭") && closed === qBefore, "q on a detail page should return to the main map, not close the view").toBeTruthy();
	comp.handleInput("\t");
	comp.handleInput("\r");
	comp.handleInput("\x1b");
	expect(bar(27).includes("Esc 关闭") && closed === qBefore, "Esc on a detail page should also return to the main map").toBeTruthy();

	// Task panel: on the list page q closes the view, while Esc returns to the main map.
	comp.handleInput("k");
	expect(bar(27).includes("Esc/k 返回主图"), `task list bottom bar should be "Esc/k back to main": ${bar(27)}`).toBeTruthy();
	comp.handleInput("\x1b");
	expect(bar(27).includes("Esc 关闭"), "Esc on the task list should return to the main map").toBeTruthy();
	comp.handleInput("k");
	comp.handleInput("\r");
	expect(bar(27).includes("Esc/q 返回列表"), `task detail bottom bar should show "Esc/q back to list": ${bar(27)}`).toBeTruthy();
	comp.handleInput("q");
	expect(bar(27).includes("Esc/k 返回主图"), "q on task detail should return to the task list").toBeTruthy();
	comp.handleInput("\r");
	comp.handleInput("\x1b");
	expect(bar(27).includes("Esc/k 返回主图"), "Esc on task detail should return to the task list").toBeTruthy();
	comp.handleInput("k");
	expect(bar(27).includes("Esc 关闭"), "k on the task list should return to the main map").toBeTruthy();
});

it("view: the pipeline main log adds a separator when the trailing newline is missing, and the help overlay does not cover the right border at 28 columns", async () => {
	const { dir, paths } = freshProject("view-nl-and-narrow-help");
	try {
		mkdirSync(dirname(paths.timeline), { recursive: true });
		const first = { id: "m-no-nl", ts: 1000, from: "boss", fromLabel: "boss", to: "w1", toLabel: "w1", kind: "assign", summary: "Old message" };
		writeFileSync(paths.timeline, JSON.stringify(first), "utf8");
		const feed = new ViewFeed();
		feed.attachTimeline(paths.timeline);
		feed.pushMessage({ from: "w1", to: "boss", kind: "report", summary: "New message", ts: 2000 });
		const feed2 = new ViewFeed();
		feed2.attachTimeline(paths.timeline);
		const summaries = feed2.allMessages().map((m) => m.summary);
		expect(summaries.includes("Old message") && summaries.includes("New message"), `both messages should be readable after appending without a trailing newline: ${JSON.stringify(summaries)}`).toBeTruthy();

		// At 28 columns the overlay's right border `│` must not be overwritten by text.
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
		expect(geo.boxW === 24, `the help overlay should exist and be 24 wide at 28 columns: ${JSON.stringify(geo)}`).toBeTruthy();
		const plainLines = lines.map((l) => stripTerminalSequences(l));
		for (let row = geo.y + 1; row < geo.y + geo.boxH - 1; row += 1) {
			const chars = [...(plainLines[row] ?? "")];
			// At 28 columns every overlay line's left/right border columns (geo.x and geo.x + geo.boxW - 1) must be `│`, never overwritten by text.
			expect(plainLines[row]?.includes("│"), `help overlay row ${row} should contain a border: ${JSON.stringify(plainLines[row])}`).toBeTruthy();
			const rightSlice = plainLines[row]?.slice(geo.x, geo.x + geo.boxW) ?? "";
			expect(chars[geo.x] === "│" && visibleWidth(plainLines[row] ?? "") <= 28 && rightSlice.includes("│"), `28-column help overlay border is broken: ${JSON.stringify(plainLines[row])}`).toBeTruthy();
			const boxBorderCount = (plainLines[row]?.match(/│/g) ?? []).length;
			expect(boxBorderCount, `the right border of the 28-column help overlay must not be covered by text: ${JSON.stringify(plainLines[row])}`).toBeGreaterThanOrEqual(2);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("view: a truncated help overlay in a short terminal reports hidden line count, while a tall window does not", async () => {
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
	expect(short.geo, "the help overlay should exist at 28x12").toBeTruthy();
	const lastRow = nth(short.lines, short.geo.y + short.geo.boxH - 2) ?? "";
	expect(/… 还有 \d+ 行放不下/.test(lastRow), `the last row in a short terminal should report hidden lines: ${JSON.stringify(lastRow)}`).toBeTruthy();
	expect(nth(short.lines, short.geo.y + short.geo.boxH - 2).includes("│"), "the hint row must not cover the left/right borders").toBeTruthy();
	const tall = renderHelp(80, 40);
	expect(tall.geo && !tall.lines.some((l) => l.includes("放不下")), "a tall window that fits all rows must not show a truncation hint").toBeTruthy();
	expect(tall.lines.some((l) => l.includes("淡点线")), "a tall window should draw the last legend row fully").toBeTruthy();
});

it("view: multi-level department tree shows all levels (no two-level pruning), ordered by tree, with parent/child levels in headers, list, and detail", async () => {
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
			d0: { name: "d0", codename: "Nova", role: "worker", department: "", hiredAt: "", sessionFile: "" },
			l1_eng: { name: "l1_eng", codename: "Lin", role: "manager", department: "eng", hiredAt: "", sessionFile: "" },
			eng_w: { name: "eng_w", codename: "Lake", role: "worker", department: "eng", hiredAt: "", sessionFile: "" },
			l2_cache: { name: "l2_cache", codename: "Chen", role: "manager", department: "cache", hiredAt: "", sessionFile: "" },
			leaf_w: { name: "leaf_w", codename: "Alex", role: "worker", department: "cache", hiredAt: "", sessionFile: "" },
			l1_qa: { name: "l1_qa", codename: "Ning", role: "manager", department: "qa", hiredAt: "", sessionFile: "" },
		},
	});
	const feed = new ViewFeed();
	const snap = buildViewSnapshot(makeSnapshotSource(team), feed, {
		inMode: true,
		bossCost: 0,
		bossTokens: 0,
		now: 5000,
	});
	// 1) Snapshot tree order: direct -> eng -> cache (right after its parent eng) -> qa, including the third-level member at the bottom (no pruning)
	expect(snap.departments.map((d) => d.name).join(","), `the view snapshot should order the full department tree: ${snap.departments.map((d) => d.name).join(",")}`).toBe(",eng,cache,qa");
	const cacheDept = dev<{ parent?: string; depth: number; pathLabel: string; members: Array<{ name: string }> }>(snap.departments.find((d) => d.name === "cache"));
	expect(cacheDept?.parent === "eng" && cacheDept?.depth === 2 && cacheDept?.pathLabel === "eng/cache", `sub-department view metadata is incomplete: ${JSON.stringify(cacheDept)}`).toBeTruthy();
	expect(cacheDept.members.some((m) => m.name === "leaf_w"), "the view UI must show bottom-level leaf members (no two-level pruning)").toBeTruthy();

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
	// 2) Wide-screen card mode: sub-department column headers show the tree prefix and parent department tag
	const wideLayout = computeLayout(snap, 140, 38, { page: 0, scrollY: 0, timelineMode: "hidden" });
	const widePlain = renderViewLines(snap, wideLayout, palette, dev<RenderState>(baseState)).map((l) => stripTerminalSequences(l)).join("\n");
	expect(widePlain.includes("└─ cache ↖eng") && widePlain.includes("Alex"), `wide view should show the sub-department level mark and bottom-level member: \n${widePlain}`).toBeTruthy();

	// 3) Narrow-screen list mode: member labels show the full path [eng/cache]
	const listLayout = computeLayout(snap, 54, 16, { page: 0, scrollY: 0, timelineMode: "hidden" });
	const listPlain = renderViewLines(snap, listLayout, palette, dev<RenderState>(baseState)).map((l) => stripTerminalSequences(l)).join("\n");
	expect(listPlain.includes("[eng/cache]") && listPlain.includes("Alex"), `narrow list mode should show the full department path: \n${listPlain}`).toBeTruthy();

	// 4) Detail panel: shows the full department path and the parent department
	const detailPlain = renderViewLines(snap, wideLayout, palette, dev<RenderState>({ lang: "zh", ...baseState, detailId: "leaf_w" }))
		.map((l) => stripTerminalSequences(l))
		.join("\n");
	expect(detailPlain.includes("eng/cache") && detailPlain.includes("上级部门：eng"), `member detail should show parent/child department levels: \n${detailPlain}`).toBeTruthy();
});

it("view/task-and-wait-trees: k panel four tabs (in-flight tree / recursive waiting tree / history tree including still-in-flight parents + ancestor breadcrumb detail)", async () => {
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
			m1: { name: "m1", codename: "Lin", role: "manager", department: "eng", hiredAt: "", sessionFile: "" },
			w1: { name: "w1", codename: "Alex", role: "worker", department: "eng", hiredAt: "", sessionFile: "" },
			w2: { name: "w2", codename: "Ming", role: "worker", department: "eng", hiredAt: "", sessionFile: "" },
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
				assignerLabel: "user",
				target: "boss",
				targetLabel: "boss",
				department: "",
				state: "active",
				title: "Cache refactor",
				rootTaskId: "t-root",
				text: "Complete repo-wide cache architecture upgrade",
				createdAt: 1_000,
			},
			{
				taskId: "t-l1",
				assigner: "boss",
				assignerLabel: "boss",
				target: "m1",
				targetLabel: "Lin",
				department: "eng",
				state: "active",
				title: "Cache split",
				parentTaskId: "t-root",
				rootTaskId: "t-root",
				text: "Split cache implementation and monitoring",
				createdAt: 2_000,
			},
			{
				taskId: "t-l2a",
				assigner: "m1",
				assignerLabel: "Lin",
				target: "w1",
				targetLabel: "Alex",
				department: "eng",
				state: "active",
				title: "Segment-lock LRU",
				parentTaskId: "t-l1",
				rootTaskId: "t-root",
				text: "Implement segmented-lock LRU eviction",
				createdAt: 3_000,
			},
		],
		taskHistory: () => [
			{
				version: 1,
				taskId: "t-l2b",
				assigner: "m1",
				assignerLabel: "Lin",
				target: "w2",
				targetLabel: "Ming",
				department: "eng",
				title: "Metrics collection",
				parentTaskId: "t-l1",
				rootTaskId: "t-root",
				text: "Write cache monitoring metrics",
				outcome: "done",
				createdAt: 2_500,
				finishedAt: 8_000,
				durationMs: 5_500,
				closedBy: "m1",
				closedByLabel: "Lin",
				summary: "Metrics collection finished",
			},
		],
	});
	const snap = buildViewSnapshot(source, feed, { inMode: true, bossCost: 0, bossTokens: 0, now: 12_000 });

	// 1) In-flight task tree: t-root -> t-l1 -> t-l2a, with the full ancestor chain and tree prefixes
	const inflightRows = buildInflightTaskTreeRows(snap);
	expect(inflightRows.map((r) => `${r.depth}:${r.taskId}`).join(","), `in-flight task tree order or depth is wrong: ${inflightRows.map((r) => `${r.depth}:${r.taskId}`).join(",")}`).toBe("0:t-root,1:t-l1,2:t-l2a");
	expect(nth(inflightRows, 2).ancestors.map((a) => a.taskId).join("->"), `leaf tasks should carry the full ancestor breadcrumb: ${JSON.stringify(nth(inflightRows, 2).ancestors)}`).toBe("t-root->t-l1");

	// 2) Waiting tree: boss -> Lin Zhou (eng) -> Yan (eng), expanded recursively and the edit tool flagged
	const waitRows = buildWaitingTreeRows(snap);
	expect(waitRows.map((r) => `${r.depth}:${r.nodeId}`).join(","), `waiting tree should expand recursively boss -> m1 -> w1: ${waitRows.map((r) => `${r.depth}:${r.nodeId}`).join(",")}`).toBe("0:boss,1:m1,2:w1");
	expect(nth(waitRows, 2).statusNote.includes("edit cache.ts"), `waiting-tree leaf should show the downstream live tool state: ${nth(waitRows, 2).statusNote}`).toBeTruthy();

	// 3) History tree: t-l2b already closed, but its parent t-l1, the root t-root and the in-flight sibling t-l2a are all included and marked live-in-history
	const histRows = buildHistoryTaskTreeRows(snap);
	expect(histRows.map((r) => `${r.depth}:${r.taskId}:${r.highlight ?? "closed"}`).join(","), `history tree should include still-in-flight parent/root/sibling tasks and flag them: ${histRows.map((r) => `${r.depth}:${r.taskId}:${r.highlight ?? "closed"}`).join(",")}`).toBe("0:t-root:live-in-history,1:t-l1:live-in-history,2:t-l2b:closed,2:t-l2a:live-in-history");

	// 4) Render all four tabs plus detail-page verification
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
	expect(inflightView.includes("Cache refactor") && inflightView.includes("└─ ") && inflightView.includes("Segment-lock LRU"), `in-flight task tree should draw levels and titles: \n${inflightView}`).toBeTruthy();

	const detailView = renderTab("inflight", 2, true);
	expect(detailView.includes("任务来源：Cache refactor(t-root) → Cache split(t-l1) → Segment-lock LRU(当前)"), `task detail should show the full task-source breadcrumb: \n${detailView}`).toBeTruthy();

	const waitView = renderTab("waiting");
	expect(waitView.includes("boss") && waitView.includes("Lin(eng)") && waitView.includes("Alex(eng)") && waitView.includes("edit cache.ts"), `waiting tab should show the full recursive blocking chain: \n${waitView}`).toBeTruthy();

	const histView = renderTab("history");
	expect(histView.includes("[在途]") && histView.includes("Cache refactor") && histView.includes("Metrics collection"), `history tree should highlight open parent/root tasks with [in flight]: \n${histView}`).toBeTruthy();
});

it("view/task-panel-tabs: all five task tabs including [5] Workflows stay visible at every supported width from compact 60 columns up", () => {
	const team = dev<Team>({
		version: 1,
		createdAt: "",
		root: "/tmp/task-tabs-view",
		departments: [{ name: "eng", manager: "m1", members: ["m1", "w1"] }],
		members: {
			m1: { name: "m1", codename: "Lin", role: "manager", department: "eng", hiredAt: "", sessionFile: "" },
			w1: { name: "w1", codename: "Alex", role: "worker", department: "eng", hiredAt: "", sessionFile: "" },
		},
	});
	const feed = new ViewFeed();
	const source = dev<SnapshotSource>({
		...makeSnapshotSource(team),
		inFlightTasks: () => [
			{
				taskId: "t-root",
				assigner: "user",
				assignerLabel: "user",
				target: "boss",
				targetLabel: "boss",
				department: "",
				state: "active",
				title: "Cache refactor",
				rootTaskId: "t-root",
				text: "Complete repo-wide cache architecture upgrade",
				createdAt: 1_000,
			},
		],
		taskHistory: () => [
			{
				version: 1,
				taskId: "t-old",
				assigner: "boss",
				assignerLabel: "boss",
				target: "m1",
				targetLabel: "Lin",
				department: "eng",
				title: "Metrics collection",
				text: "Write cache monitoring metrics",
				outcome: "done",
				createdAt: 1_000,
				finishedAt: 2_000,
				durationMs: 1_000,
				closedBy: "boss",
				closedByLabel: "boss",
				summary: "Metrics collection finished",
			},
		],
	});
	const snap = buildViewSnapshot(source, feed, { inMode: true, bossCost: 0, bossTokens: 0, now: 12_000 });
	const tabBar = (w: number, lang: "en" | "zh"): string => {
		const layout = computeLayout(snap, w, 24, { page: 0, scrollY: 0, timelineMode: "hidden" });
		const lines = renderViewLines(
			snap,
			layout,
			createPalette(undefined, false, lang),
			dev<RenderState>({
				lang,
				now: 12_000,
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
				arrows: [],
			}),
		).map((l) => stripTerminalSequences(l));
		return nth(lines, layout.deptArea.y + 1) ?? "";
	};
	const historyLabel = { en: "[4] History", zh: "[4] 历史" } as const;
	const workflowsLabel = { en: "[5] Flows", zh: "[5] 工作流" } as const;
	for (let w = 60; w <= 130; w += 1) {
		for (const lang of ["en", "zh"] as const) {
			const line = tabBar(w, lang);
			expect(line.includes("…"), `w=${w} ${lang} tab bar must never truncate a tab: ${JSON.stringify(line)}`).toBeFalsy();
			const order = ["[1]", "[2]", "[3]", "[4]", "[5]"].map((prefix) => line.indexOf(prefix));
			expect(order.every((idx) => idx >= 0) && order.every((idx, i) => i === 0 || idx > order[i - 1]!), `w=${w} ${lang} all five tabs must render in order: ${JSON.stringify(line)}`).toBeTruthy();
			expect(line.includes(historyLabel[lang]), `w=${w} ${lang} [4] History tab must be readable: ${JSON.stringify(line)}`).toBeTruthy();
			expect(
				line.includes(workflowsLabel[lang]) || line.includes("[5] Workflows"),
				`w=${w} ${lang} [5] Workflows tab must be readable: ${JSON.stringify(line)}`,
			).toBeTruthy();
		}
	}
	// Wide panes keep the full padded labels with counts; mid widths use short labels with counts; compact 60-col panes drop counts so all five stay intact.
	const wideEn = tabBar(130, "en");
	expect(
		wideEn.includes(" [1] Tasks (1) ") &&
			wideEn.includes(" [2] Waiting (0) ") &&
			wideEn.includes(" [3] Plans (0) ") &&
			wideEn.includes(" [4] History (1) ") &&
			wideEn.includes(" [5] Workflows (0) "),
		`wide tab bar should keep full labels: ${JSON.stringify(wideEn)}`,
	).toBeTruthy();
	const midEn = tabBar(70, "en");
	expect(
		midEn.includes("[1] Tasks 1") &&
			midEn.includes("[2] Wait 0") &&
			midEn.includes("[3] Plans 0") &&
			midEn.includes("[4] History 1") &&
			midEn.includes("[5] Flows 0"),
		`mid-width tab bar should use short labels with counts: ${JSON.stringify(midEn)}`,
	).toBeTruthy();
	const compactEn = tabBar(60, "en");
	expect(
		compactEn.includes("[1] Tasks") &&
			compactEn.includes("[2] Wait") &&
			compactEn.includes("[3] Plans") &&
			compactEn.includes("[4] History") &&
			compactEn.includes("[5] Flows"),
		`compact 60-col tab bar should keep all five short labels without truncation: ${JSON.stringify(compactEn)}`,
	).toBeTruthy();
});

it("view/scroll-clip: viewport clipping with smooth scroll, partial-card visibility, routing and click boundary protection", () => {
	// 1) Canvas.withClip clipping bounds and wide-char truncation never overflow.
	const c = new Canvas(16, 6);
	c.drawText(0, 0, "HEADER-LINE-KEEP", undefined, 16);
	c.drawText(0, 5, "FOOTER-LINE-KEEP", undefined, 16);
	c.withClip({ x: 1, y: 1, w: 14, h: 4 }, () => {
		// Draw a box that sticks out above and below the clip region: its top edge (y=0) and bottom edge (y=5) must never cover the header or footer.
		c.drawBox(2, 0, 10, 6, undefined, { title: " Title ", fill: true });
		c.drawText(4, 2, "wide CJK truncation test", undefined, 12);
	});
	const cPlain = c.toLines().map((l) => stripTerminalSequences(l));
	expect(nth(cPlain, 0), `above the clip must not be covered: ${JSON.stringify(nth(cPlain, 0))}`).toBe("HEADER-LINE-KEEP");
	expect(nth(cPlain, 5), `below the clip must not be covered: ${JSON.stringify(nth(cPlain, 5))}`).toBe("FOOTER-LINE-KEEP");
	expect(nth(cPlain, 1).includes("│") && nth(cPlain, 4).includes("│"), `clipped region should keep the card left/right borders: \n${cPlain.join("\n")}`).toBeTruthy();
	for (const line of cPlain) {
		expect(visibleWidth(line), `each line width after clipping must stay 16, actual ${visibleWidth(line)}`).toBe(16);
	}

	// 2) Simulate two departments of 7 members each, scrolling line by line with scrollY = 0..maxScrollY, verifying local cards stay continuously visible with no blank block.
	const team = makeTeamFixture(2, 7);
	delete team.members.d1;
	nth(team.departments, 0).name = "Repair";
	nth(team.departments, 1).name = "Review";
	for (const m of Object.values(team.members)) {
		if (m.department === "Frontend") m.department = "Repair";
		if (m.department === "Backend") m.department = "Review";
	}
	const feed = new ViewFeed();
	const source = makeSnapshotSource(team);
	const snap = buildViewSnapshot(source, feed, { inMode: true, bossCost: 0.3, bossTokens: 4000, now: 20_000 });
	const palette = createPalette(fakeTheme("dark"), false, "zh");

	const baseLayout = computeLayout(snap, 120, 36, { page: 0, scrollY: 0, timelineMode: "compact" });
	expect(baseLayout.maxScrollY, `two columns of 7 members should scroll vertically at 120x36, actual maxScrollY=${baseLayout.maxScrollY}`).toBeGreaterThan(7);
	const cardsTop = baseLayout.deptArea.y + 1;
	const cardsBottom = baseLayout.deptArea.y + baseLayout.deptArea.h;

	// scrollY = 1: the first manager card (7 rows tall) has only its top edge scrolled out by one row; the remaining 6 rows must still start at the top of the viewport, never vanish whole.
	const layout1 = computeLayout(snap, 120, 36, { page: 0, scrollY: 1, timelineMode: "compact" });
	const m1Anchor1 = layout1.anchors.get("m1");
	expect(m1Anchor1?.visible === true && m1Anchor1.rect.y === cardsTop - 1, `leader 1 should be partially visible at scrollY=1: ${JSON.stringify(m1Anchor1)}`).toBeTruthy();
	expect(layout1.cards.some((card) => card.id === "m1"), "leader 1 must stay in the rendered card list at scrollY=1").toBeTruthy();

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
	expect(nth(lines1, layout1.deptArea.y).includes("Repair 7人") && nth(lines1, layout1.deptArea.y).includes("Review 7人"), `department header row must not be covered by the scrolled card: ${nth(lines1, layout1.deptArea.y)}`).toBeTruthy();
	expect(nth(lines1, cardsTop).includes("│") && nth(lines1, cardsTop).includes("空闲"), `at scrollY=1 the cardsTop row should show partial card content, not a blank: ${nth(lines1, cardsTop)}`).toBeTruthy();
	expect(nth(lines1, cardsTop + 5).includes("└") && nth(lines1, cardsTop + 5).includes("┘"), `at scrollY=1 row cardsTop+5 should draw the leader card bottom border: ${nth(lines1, cardsTop + 5)}`).toBeTruthy();
	expect(nth(lines1, cardsBottom).startsWith("├"), `the bottom partial card must not overwrite the timeline top border: ${nth(lines1, cardsBottom)}`).toBeTruthy();

	// scrollY = 6: only the bottom border row is still visible; scrollY = 7: fully scrolled out and flagged offscreen="up".
	const layout6 = computeLayout(snap, 120, 36, { page: 0, scrollY: 6, timelineMode: "compact" });
	expect(layout6.anchors.get("m1")?.visible, "the last bottom row of leader 1 should still be visible at scrollY=6").toBe(true);
	const layout7 = computeLayout(snap, 120, 36, { page: 0, scrollY: 7, timelineMode: "compact" });
	expect(layout7.anchors.get("m1")?.visible === false && layout7.anchors.get("m1")?.offscreen === "up", "leader 1 should be fully offscreen and marked up at scrollY=7").toBeTruthy();

	// Sweep every scrollY position: row count, column widths, frame, title row and message routing all stay intact.
	const anim = new MessageAnimator("on");
	const msg = feed.pushMessage({ from: "boss", to: "m1", kind: "assign", summary: "Assign task", ts: 20_000 });
	anim.enqueue(msg, 20_000, 30);
	const arrows = anim.tick(20_500);
	for (let sy = 0; sy <= baseLayout.maxScrollY; sy++) {
		const lay = computeLayout(snap, 120, 36, { page: 0, scrollY: sy, timelineMode: "compact" });
		const route = dev<NonNullable<ReturnType<typeof routeMessage>>>(routeMessage(lay, "boss", "m1"));
		expect(route.points.length >= 2, `scrollY=${sy} boss->m1 route should not break`).toBeTruthy();
		for (const pt of route.points) {
			const b = lay.bossCard;
			const inBoss = pt.x > b.x && pt.x < b.x + b.w - 1 && pt.y > b.y && pt.y < b.y + b.h - 1;
			expect(!inBoss, `scrollY=${sy} the route must not enter the boss card: ${JSON.stringify(pt)}`).toBeTruthy();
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
		expect(rendered.length, `scrollY=${sy} line count must be exactly 36`).toBe(36);
		for (const line of rendered) {
			expect(visibleWidth(line), `scrollY=${sy} each line width must be exactly 120`).toBe(120);
		}
		const plainHeader = stripTerminalSequences(nth(rendered, lay.deptArea.y));
		expect(plainHeader.includes("Repair 7人") && plainHeader.includes("Review 7人"), `scrollY=${sy} department header row should be preserved: ${plainHeader}`).toBeTruthy();
	}

	// 3) Click hit protection: at scrollY=2 clicking a department title row must not hit the manager card that already scrolled up, while clicks inside the visible area must hit.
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
	expect(m1Card.rect.y === cardsTop - 2, "component layout should be partially visible at scrollY=2").toBeTruthy();
	comp.handleMouse(dev<Parameters<typeof comp.handleMouse>[0]>({ type: "click", button: "left", x: m1Card.rect.x + 2, y: panel(comp).lastLayout.deptArea.y, clickCount: 1 }));
	expect(feed.prefs.selectedId, `clicking a department header must not hit a clipped card top; selected ${feed.prefs.selectedId}`).toBe(undefined);
	comp.handleMouse(dev<Parameters<typeof comp.handleMouse>[0]>({ type: "click", button: "left", x: m1Card.rect.x + 2, y: cardsTop, clickCount: 1 }));
	expect(feed.prefs.selectedId, `clicking a visible partial-card row should select m1; selected ${feed.prefs.selectedId}`).toBe("m1");
	comp.dispose();
});

it("view/tasks-width: wide history and in-flight trees use remaining width fully, no longer hard-cut at 20 chars/36 columns", async () => {
	const team = makeTeamFixture(1, 2);
	const feed = new ViewFeed();
	const longGoal = "Independently review rack-route boundaries and retry policy at HEAD dc3a500";
	const full20Title = "多轮审查修复回归验收及交付复核确认全流程";
	const source = dev<SnapshotSource>({
		...makeSnapshotSource(team),
		inFlightTasks: () => [
			{
				taskId: "t-live-long",
				assigner: "m1",
				assignerLabel: "Ning",
				target: "w1_1",
				targetLabel: "Qing",
				department: "Frontend",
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
				assignerLabel: "Ning",
				target: "w1_1",
				targetLabel: "Qing",
				department: "Frontend",
				text: longGoal,
				outcome: "done",
				createdAt: 1_000,
				finishedAt: 5_000,
				durationMs: 4_000,
				closedBy: "m1",
				closedByLabel: "Ning",
				summary: "Review complete",
			},
			{
				version: 1,
				taskId: "t-hist-20c",
				assigner: "user",
				assignerLabel: "user",
				target: "boss",
				targetLabel: "boss",
				department: "",
				title: full20Title,
				text: "Long goal body",
				outcome: "done",
				createdAt: 500,
				finishedAt: 6_000,
				durationMs: 5_500,
				closedBy: "boss",
				closedByLabel: "boss",
				summary: "All complete",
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
		expect(rendered.every((l) => visibleWidth(l) === 140), `${tab}@140 each line width must be 140`).toBeTruthy();
		const plain = rendered.map((l) => stripTerminalSequences(l)).join("\n");
		expect(plain.includes(`${longGoal} (`), `${tab}@140 wide view should show the goal of a task without a title and keep a space before the parenthesis: \n${plain}`).toBeTruthy();
		if (tab === "history") {
			expect(plain.includes(`${full20Title} (`), `history@140 should not hard-cut a 20-CJK-char (40-column) title at 36 columns: \n${plain}`).toBeTruthy();
		}
	}

	// Narrow screens must truncate safely and keep the space between main text and metadata, never breaking the width.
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
	expect(narrowRendered.every((l) => visibleWidth(l) === 64), "history@64 each line width must be 64").toBeTruthy();
	const narrowPlain = narrowRendered.map((l) => stripTerminalSequences(l)).join("\n");
	expect(/… \(/.test(narrowPlain), `after narrow truncation the ellipsis should keep a space before the metadata parenthesis: \n${narrowPlain}`).toBeTruthy();
});

it("view/tasks-panel: after a live list shrink, Up/PageUp navigate from the visible highlighted row", () => {
	const team = makeTeamFixture(1, 2);
	const titles = ["Task A body", "Task B body", "Task C body", "Task D body", "Task E body", "Task F body", "Task G body", "Task H body", "Task I body", "Task J body"];
	const rowsOf = (n: number) =>
		Array.from({ length: n }, (_, i) => ({
			taskId: `t-nav-${i}`,
			assigner: "boss",
			assignerLabel: "boss",
			target: "m1",
			targetLabel: "Cheng",
			department: "Frontend",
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
	expect(panel(comp).tasksCursor === 2 && selected().includes("Task C body"), `with three rows, moving down to the last row should select C: \n${plain()}`).toBeTruthy();

	// Shrink live to two rows: before any keypress rendering only clamps the display while the cursor keeps its old value; the first `up` should jump from the visible last row to the one before it.
	rows = rowsOf(2);
	plain();
	expect(panel(comp).tasksCursor, `before any key the cursor may keep its old value and converges before input: ${panel(comp).tasksCursor}`).toBe(2);
	comp.handleInput("\x1b[A");
	expect(panel(comp).tasksCursor === 0 && selected().includes("Task A body"), `after shrinking to two rows the first Up should not stop at the last row and should select A: \n${plain()}`).toBeTruthy();

	// Page keys, PageDown and PageUp also start from the visible highlighted row: after the ten-row last page shrinks to three rows, PageUp should return to the first row.
	rows = rowsOf(10);
	plain();
	comp.handleInput("\x1b[6~");
	comp.handleInput("\x1b[6~");
	plain();
	expect(panel(comp).tasksCursor === 9 && selected().includes("Task J body"), `with ten rows, two PageDowns should select the last row J: ${panel(comp).tasksCursor}`).toBeTruthy();
	rows = rowsOf(3);
	plain();
	comp.handleInput("\x1b[5~");
	expect(panel(comp).tasksCursor === 0 && selected().includes("Task A body"), `after shrinking to three rows, PageUp should jump from the visible last row to the first row A: \n${plain()}`).toBeTruthy();
});

it("view/tasks-panel: once the detail target is cleared live, navigation input is no longer intercepted", () => {
	const team = makeTeamFixture(1, 2);
	let rows = [
		{ taskId: "t-detail-a", assigner: "boss", assignerLabel: "boss", target: "m1", targetLabel: "Cheng", department: "Frontend", state: "active", text: "Task A body", createdAt: 10_000 },
		{ taskId: "t-detail-b", assigner: "boss", assignerLabel: "boss", target: "m1", targetLabel: "Cheng", department: "Frontend", state: "active", text: "Task B body", createdAt: 10_001 },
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
	expect(panel(comp).tasksDetailOpen && plain().includes("任务详情"), `detail should open normally while the list still has tasks: \n${plain()}`).toBeTruthy();
	comp.handleInput("2");
	expect(panel(comp).tasksTab, `number keys should still be handled by the detail state while it is open: ${panel(comp).tasksTab}`).toBe("inflight");

	// A live report empties the list: rendering no longer draws details, and the keyboard must not be captured by the invisible detail view.
	rows = [];
	plain();
	expect(panel(comp).tasksDetailOpen && !plain().includes("任务详情"), `detail should no longer be drawn after the list is emptied: \n${plain()}`).toBeTruthy();
	comp.handleInput("2");
	expect(panel(comp).tasksTab, `after the detail target disappears, key 2 should switch to the waiting tab: ${panel(comp).tasksTab}`).toBe("waiting");
	const waitingPlain = plain();
	expect(waitingPlain.includes("[2] 等待树 (0)") && !waitingPlain.includes("任务详情"), `after clearing, key 2 should render the waiting tab: \n${waitingPlain}`).toBeTruthy();
	comp.handleInput("\t");
	expect(panel(comp).tasksTab, `after the detail target disappears, Tab should keep switching tabs: ${panel(comp).tasksTab}`).toBe("plans");
});

it("view/detail-plan: member, in-flight task and waiting-node detail pages all show the plan note", () => {
	const team = dev<Team>({
		version: 1,
		createdAt: "",
		root: "/tmp/detail-plan-view",
		departments: [{ name: "eng", manager: "m1", members: ["m1", "w1"] }],
		members: {
			m1: { name: "m1", codename: "Lin", role: "manager", department: "eng", hiredAt: "", sessionFile: "" },
			w1: { name: "w1", codename: "Alex", role: "worker", department: "eng", hiredAt: "", sessionFile: "" },
		},
	});
	const feed = new ViewFeed();
	const statuses = new Map([["w1", { name: "w1", state: "waiting", lastEventAt: 4_000, taskId: "t-plan" }]]);
	const plan = {
		note: "分三步走",
		steps: [
			{ title: "第一步", status: "done" as const },
			{ title: "第二步", status: "in_progress" as const },
		],
		updatedAt: 2_000,
		revision: 1,
	};
	const source = dev<SnapshotSource>({
		...makeSnapshotSource(team, { statuses }),
		waitingTargets: () => new Map([["boss", ["w1"]]]),
		inFlightTasks: () => [
			{
				taskId: "t-plan",
				assigner: "boss",
				assignerLabel: "boss",
				target: "w1",
				targetLabel: "Alex",
				department: "eng",
				state: "active",
				title: "Plan rendering",
				text: "Render the plan note on every detail page",
				createdAt: 1_000,
				plan,
			},
		],
	});
	const snap = buildViewSnapshot(source, feed, { inMode: true, bossCost: 0, bossTokens: 0, now: 5_000, lang: "zh" });
	const layout = computeLayout(snap, 130, 40, { page: 0, scrollY: 0, timelineMode: "hidden" });
	const palette = createPalette(undefined, false, "zh");
	const plain = (state: Record<string, unknown>): string =>
		renderViewLines(snap, layout, palette, dev<RenderState>({ lang: "zh", now: 5_000,
			selectedId: undefined,
			detailId: undefined,
			detailScroll: 0,
			showHelp: false,
			tasksOpen: false,
			tasksTab: "inflight",
			tasksCursor: 0,
			tasksDetailOpen: false,
			tasksDetailScroll: 0,
			filter: "all",
			timelineMode: "hidden",
			timelineCursor: 0,
			arrows: [],
			...state,
		}))
			.map((l) => stripTerminalSequences(l))
			.join("\n");

	// Member detail page (render.ts `drawMemberDetail`).
	const memberDetail = plain({ detailId: "w1" });
	expect(memberDetail.includes("执行计划：1/2 steps · 分三步走") && memberDetail.includes("第二步"), `member detail dropped the plan note: \n${memberDetail}`).toBeTruthy();

	// In-flight task detail page.
	const taskDetail = plain({ tasksOpen: true, tasksTab: "inflight", tasksCursor: 0, tasksDetailOpen: true });
	expect(taskDetail.includes("执行计划：1/2 steps · 分三步走"), `task detail dropped the plan note: \n${taskDetail}`).toBeTruthy();

	// Waiting-node detail page (the node's related task carries the same plan).
	const waitingDetail = plain({ tasksOpen: true, tasksTab: "waiting", tasksCursor: 1, tasksDetailOpen: true });
	expect(waitingDetail.includes("执行计划：1/2 steps · 分三步走"), `waiting-node detail dropped the plan note: \n${waitingDetail}`).toBeTruthy();
});
