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
			from: "boss", to: "w1_1", kind: "assign", summary: `msg ${String(i).padStart(2, "0")}`, ts: 10_000 + i,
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
			getViewConfig: () => ({ motion: "off", ascii: false , language: "en" }),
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

it("view/timeline-cursor: after the flow shrinks, the first Up press moves the cursor immediately instead of spending out-of-bounds delta", () => {
	const { comp, feed, prefs } = mountView(30);
	try {
		comp.handleInput("t");
		prefs.timelineCursor = 12;
		comp.render(110);

		shrinkFeed(feed, comp, 3);
		// With only 3 rows left maxIdx=2; the new implementation clamps the cursor into bounds before decrementing, so one Up lands on 1.
		comp.handleInput("\x1b[A");
		comp.render(110);
		expect(prefs.timelineCursor, "the first Up press should move to 1 immediately (the old implementation needed 11 presses)").toBe(1);

		comp.handleInput("\x1b[A");
		comp.render(110);
		expect(prefs.timelineCursor, "further Up presses should reach the top").toBe(0);

		const frame = stripTerminalSequences(comp.render(110).join("\n"));
		const marked = frame.split("\n").filter((line) => line.includes("▸"));
		expect(marked.length, "expanded mode should have exactly one cursor highlight row").toBe(1);
	} finally {
		comp.dispose();
	}
});

it("view/timeline-cursor: r clamps an out-of-bounds cursor back into range and replays the last highlighted row", () => {
	const { comp, feed, prefs } = mountView(30);
	try {
		comp.handleInput("t");
		prefs.timelineCursor = 29;
		comp.render(110);

		shrinkFeed(feed, comp, 5);
		comp.handleInput("r");
		expect(prefs.timelineCursor, "an out-of-bounds cursor should clamp to the last item of the new list").toBe(4);
		const active = peek<AnimatorPeek>(comp).animator.active;
		const replayed = active[active.length - 1];
		expect(replayed?.msg.summary, `r should hit the last highlighted row (msg 00), actual replays: ${active.map((a) => a.msg.summary).join("/") || "none"}`).toContain("msg 00");
	} finally {
		comp.dispose();
	}
});

it("view/timeline-cursor: r on an empty flow neither replays anything nor keeps an out-of-bounds cursor", () => {
	const { comp, feed, prefs } = mountView(6);
	try {
		comp.handleInput("t");
		prefs.timelineCursor = 5;
		comp.render(110);

		shrinkFeed(feed, comp, 0);
		comp.handleInput("r");
		expect(prefs.timelineCursor, "an empty list should still reset the cursor to zero").toBe(0);
		expect(peek<AnimatorPeek>(comp).animator.active.length, "r on an empty list should replay no messages").toBe(0);
	} finally {
		comp.dispose();
	}
});
