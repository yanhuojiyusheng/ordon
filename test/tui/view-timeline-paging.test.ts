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
			from: "boss", to: "w1_1", kind: "assign", summary: `msg ${String(i).padStart(2, "0")}`, ts: 10_000 + i,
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
			getViewConfig: () => ({ motion: "off", ascii: false , language: "en" }),
		}),
		[],
		() => {},
	);
	comp.render(110);
	return { comp, feed, prefs: peek<FeedPrefs>(feed.prefs) };
}

it("view/timeline-paging: PgUp/PgDn move the cursor in expanded timeline mode and clamp at both ends", () => {
	const { comp, prefs } = mountView(30);
	try {
		comp.handleInput("t");
		expect(prefs.timelineMode, "one t press should enter expanded timeline mode").toBe("expanded");
		expect(prefs.timelineCursor).toBe(0);

		// In the expanded state the scroll offset is clamped to 0 by layout, so only the cursor can show the change.
		prefs.scrollY = 0;
		comp.handleInput("\x1b[6~");
		comp.render(110);
		const afterDown = prefs.timelineCursor;
		expect(afterDown, `PgDn should move at least the lower half of a screen (actual ${afterDown})`).toBeGreaterThanOrEqual(3);
		expect(prefs.scrollY, "paging in expanded mode should not touch the ineffective scrollY").toBe(0);

		// Repeated PgDn to the end: the cursor clamps to the last row and never overflows.
		for (let i = 0; i < 40; i++) {
			comp.handleInput("\x1b[6~");
			comp.render(110);
		}
		expect(prefs.timelineCursor, "PgDn at the end should stop on the last item").toBe(29);

		// PgUp then must react immediately (the old implementation left the whole frame unchanged).
		comp.handleInput("\x1b[5~");
		comp.render(110);
		const afterUp = prefs.timelineCursor;
		expect(afterUp, `one PgUp from the end should move up immediately (actual ${afterUp})`).toBeLessThanOrEqual(29 - 3);

		// Repeated PgUp to the top: clamped at 0 and the frame returns to the newest row.
		for (let i = 0; i < 40; i++) {
			comp.handleInput("\x1b[5~");
			comp.render(110);
		}
		expect(prefs.timelineCursor, "PgUp at the top should stop on the first item").toBe(0);
		const top = stripTerminalSequences(comp.render(110).join("\n"));
		expect(top.includes("msg 29"), `highlight should return to the newest item at the top:\n${top.slice(0, 200)}`).toBeTruthy();
	} finally {
		comp.dispose();
	}
});

it("view/timeline-paging: after the list shrinks, PgDn first pulls the cursor back into bounds and PgUp does not deadlock", () => {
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
		expect(cursor, `the first PgUp from an out-of-bounds cursor should really page up (actual ${cursor})`).toBeLessThan(3);
		expect(cursor).toBeGreaterThanOrEqual(0);
		const frame = stripTerminalSequences(comp.render(110).join("\n"));
		const marked = frame.split("\n").filter((line) => line.includes("▸"));
		expect(marked.length, "expanded mode should have exactly one cursor highlight row").toBe(1);
	} finally {
		comp.dispose();
	}
});

it("view/timeline-paging: compact mode still pages via scrollY and keeps the cursor at 0", () => {
	const { comp, prefs } = mountView(200, { rows: 16, columns: 64, depts: 4, workers: 6 });
	try {
		prefs.timelineMode = "compact";
		comp.handleInput("\x1b[6~");
		comp.render(110);
		expect(prefs.scrollY, "compact-mode PgDn should move the scroll offset down").toBeGreaterThan(0);
		expect(prefs.timelineCursor, "compact mode should not change the cursor").toBe(0);
		comp.handleInput("\x1b[5~");
		comp.render(110);
		expect(prefs.scrollY, "compact-mode PgUp should scroll back").toBe(0);
	} finally {
		comp.dispose();
	}
});
