import { expect, it } from "vitest";
import { StewardViewComponent, ViewFeed } from "../../src/tui/view/index.js";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { dev, fakeTheme, makeSnapshotSource, makeTeamFixture, peek, type SnapshotSource, type TUI } from "./_view-helpers.js";

/** feed private preference state: the test reads and sets the cursor directly. */
interface FeedPrefs {
	timelineMode: string;
	timelineCursor: number;
}
/** feed private message array: shrink the flow after `/steward clear` or a team reload. */
interface FeedInner {
	messages: unknown[];
}
/** Component-private animator: `replay` pushes replay entries into `active`. */
interface AnimatorPeek {
	animator: { active: { msg: { summary: string } }[] };
}

function mountView(count: number): { comp: StewardViewComponent; feed: ViewFeed; prefs: FeedPrefs } {
	const source: SnapshotSource = makeSnapshotSource(makeTeamFixture(1, 2), {
		statuses: new Map([["w1_1", { name: "w1_1", state: "running", lastEventAt: 60_000 }]]),
	});
	const feed = new ViewFeed();
	for (let i = 0; i < count; i++) {
		feed.pushMessage(dev<Parameters<typeof feed.pushMessage>[0]>({
			from: "boss", to: "w1_1", kind: "assign", summary: `第 ${String(i).padStart(2, "0")} 条`, ts: 10_000 + i,
		}));
	}
	const fakeTui = dev<TUI>({ terminal: { rows: 32, columns: 110 }, requestRender() {} });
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

/** Shrink the flow to the first `keep` rows and re-render so snapshot and cursor face the new length. */
function shrinkFeed(feed: ViewFeed, comp: StewardViewComponent, keep: number): void {
	peek<FeedInner>(feed).messages = feed.allMessages().slice(0, keep);
	comp.render(110);
}

it("view/timeline-cursor：流水缩短后首按 ↑ 立即上移，不必用越界差值换来回收", () => {
	const { comp, feed, prefs } = mountView(30);
	try {
		comp.handleInput("t");
		prefs.timelineCursor = 12;
		comp.render(110);

		shrinkFeed(feed, comp, 3);
		// With only 3 rows left maxIdx=2; the new implementation clamps the cursor into bounds before decrementing, so one Up lands on 1.
		comp.handleInput("\x1b[A");
		comp.render(110);
		expect(prefs.timelineCursor, "首按 ↑ 就应立即上移到 1（旧实现要按 11 次）").toBe(1);

		comp.handleInput("\x1b[A");
		comp.render(110);
		expect(prefs.timelineCursor, "继续 ↑ 应能到顶").toBe(0);

		const frame = stripTerminalSequences(comp.render(110).join("\n"));
		const marked = frame.split("\n").filter((line) => line.includes("▸"));
		expect(marked.length, "展开态应有且仅有一个游标高亮行").toBe(1);
	} finally {
		comp.dispose();
	}
});

it("view/timeline-cursor：r 在游标越界时钳回有效范围并重放末尾高亮条", () => {
	const { comp, feed, prefs } = mountView(30);
	try {
		comp.handleInput("t");
		prefs.timelineCursor = 29;
		comp.render(110);

		shrinkFeed(feed, comp, 5);
		comp.handleInput("r");
		expect(prefs.timelineCursor, "越界游标应被钳到新列表末条").toBe(4);
		const active = peek<AnimatorPeek>(comp).animator.active;
		const replayed = active[active.length - 1];
		expect(replayed?.msg.summary, `r 应命中末尾高亮条（第 00 条），实际重放：${active.map((a) => a.msg.summary).join("/") || "无"}`).toContain("第 00 条");
	} finally {
		comp.dispose();
	}
});

it("view/timeline-cursor：r 在流水为空时不触发重放也清掉越界游标", () => {
	const { comp, feed, prefs } = mountView(6);
	try {
		comp.handleInput("t");
		prefs.timelineCursor = 5;
		comp.render(110);

		shrinkFeed(feed, comp, 0);
		comp.handleInput("r");
		expect(prefs.timelineCursor, "空列表可继续把游标归零").toBe(0);
		expect(peek<AnimatorPeek>(comp).animator.active.length, "空列表按 r 不应重放任何消息").toBe(0);
	} finally {
		comp.dispose();
	}
});
