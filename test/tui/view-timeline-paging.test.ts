import { expect, it } from "vitest";
import { StewardViewComponent, ViewFeed } from "../../src/tui/view/index.js";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { dev, fakeTheme, makeSnapshotSource, makeTeamFixture, peek, type SnapshotSource, type TUI } from "./_view-helpers.js";

/** feed private preference state: the test reads the cursor and scroll offset directly. */
interface FeedPrefs {
	timelineMode: string;
	timelineCursor: number;
	scrollY: number;
}

/** Build a 110x32 view component with `count` messages in the timeline (newest first). */
function mountView(
	count: number,
	size: { rows: number; columns: number; depts?: number; workers?: number } = { rows: 32, columns: 110 },
): { comp: StewardViewComponent; feed: ViewFeed; prefs: FeedPrefs } {
	const source: SnapshotSource = makeSnapshotSource(makeTeamFixture(size.depts ?? 1, size.workers ?? 2), {
		statuses: new Map([["w1_1", { name: "w1_1", state: "running", lastEventAt: 60_000 }]]),
	});
	const feed = new ViewFeed();
	for (let i = 0; i < count; i++) {
		feed.pushMessage(dev<Parameters<typeof feed.pushMessage>[0]>({
			from: "boss", to: "w1_1", kind: "assign", summary: `第 ${String(i).padStart(2, "0")} 条`, ts: 10_000 + i,
		}));
	}
	const fakeTui = dev<TUI>({ terminal: { rows: size.rows, columns: size.columns }, requestRender() {} });
	const comp = new StewardViewComponent(
		fakeTui,
		fakeTheme("dark"),
		feed,
		dev<ConstructorParameters<typeof StewardViewComponent>[3]>({
			getSource: () => source,
			isInMode: () => true,
			getBossUsage: () => ({ cost: 0, tokens: 0 }),
			getViewConfig: () => ({ motion: "off", ascii: false , language: "zh" }),
		}),
		[],
		() => {},
	);
	comp.render(110);
	return { comp, feed, prefs: peek<FeedPrefs>(feed.prefs) };
}

it("view/timeline-paging：展开时间线下 PgUp/PgDn 移动游标并钳在列表两端", () => {
	const { comp, prefs } = mountView(30);
	try {
		comp.handleInput("t");
		expect(prefs.timelineMode, "按一次 t 应进入展开时间线").toBe("expanded");
		expect(prefs.timelineCursor).toBe(0);

		// In the expanded state the scroll offset is clamped to 0 by layout, so only the cursor can show the change.
		prefs.scrollY = 0;
		comp.handleInput("\x1b[6~");
		comp.render(110);
		const afterDown = prefs.timelineCursor;
		expect(afterDown, `PgDn 应至少移动一屏的下半截（实际 ${afterDown}）`).toBeGreaterThanOrEqual(3);
		expect(prefs.scrollY, "展开态翻页不应再去改无效的 scrollY").toBe(0);

		// Repeated PgDn to the end: the cursor clamps to the last row and never overflows.
		for (let i = 0; i < 40; i++) {
			comp.handleInput("\x1b[6~");
			comp.render(110);
		}
		expect(prefs.timelineCursor, "PgDn 到底应停在最后一条").toBe(29);

		// PgUp then must react immediately (the old implementation left the whole frame unchanged).
		comp.handleInput("\x1b[5~");
		comp.render(110);
		const afterUp = prefs.timelineCursor;
		expect(afterUp, `到底后按一次 PgUp 应立刻上移（实际 ${afterUp}）`).toBeLessThanOrEqual(29 - 3);

		// Repeated PgUp to the top: clamped at 0 and the frame returns to the newest row.
		for (let i = 0; i < 40; i++) {
			comp.handleInput("\x1b[5~");
			comp.render(110);
		}
		expect(prefs.timelineCursor, "PgUp 到顶应停在第一条").toBe(0);
		const top = stripTerminalSequences(comp.render(110).join("\n"));
		expect(top.includes("第 29 条"), `到顶后高亮应回到最新一条：\n${top.slice(0, 200)}`).toBeTruthy();
	} finally {
		comp.dispose();
	}
});

it("view/timeline-paging：列表缩短后 PgDn 先把游标收回边界内，PgUp 不会卡死", () => {
	const { comp, feed, prefs } = mountView(30);
	try {
		comp.handleInput("t");
		for (let i = 0; i < 40; i++) comp.handleInput("\x1b[6~");
		comp.render(110);
		expect(prefs.timelineCursor).toBe(29);

		// Live flow shrinks: only 4 rows remain (the old cursor 29 is now out of range).
		const keep = feed.allMessages().slice(0, 4);
		const feedInner = peek<{ messages: unknown[] }>(feed);
		feedInner.messages = keep.slice();
		comp.render(110);

		comp.handleInput("\x1b[5~");
		comp.render(110);
		const cursor = prefs.timelineCursor;
		// Clamp into bounds before stepping back: the first press must really move up from the last row (3), instead of being clamped back to 3 by min() and doing nothing.
		expect(cursor, `越界游标下首次 PgUp 应真正上翻（实际 ${cursor}）`).toBeLessThan(3);
		expect(cursor).toBeGreaterThanOrEqual(0);
		const frame = stripTerminalSequences(comp.render(110).join("\n"));
		const marked = frame.split("\n").filter((line) => line.includes("▸"));
		expect(marked.length, "展开态应有且仅有一个游标高亮行").toBe(1);
	} finally {
		comp.dispose();
	}
});

it("view/timeline-paging：compact 模式仍按 scrollY 翻页，游标保持 0", () => {
	const { comp, prefs } = mountView(200, { rows: 16, columns: 64, depts: 4, workers: 6 });
	try {
		prefs.timelineMode = "compact";
		comp.handleInput("\x1b[6~");
		comp.render(110);
		expect(prefs.scrollY, "compact 模式 PgDn 应下移滚动偏移").toBeGreaterThan(0);
		expect(prefs.timelineCursor, "compact 模式不应改动游标").toBe(0);
		comp.handleInput("\x1b[5~");
		comp.render(110);
		expect(prefs.scrollY, "compact 模式 PgUp 应回落").toBe(0);
	} finally {
		comp.dispose();
	}
});
