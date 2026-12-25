import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import { StewardViewComponent, ViewFeed } from "../../src/tui/view/index.ts";
import { dev, fakeTheme, makeSnapshotSource, makeTeamFixture, peek, type SnapshotSource, type TUI } from "./_view-helpers.ts";

describe("view-timeline-cursor", () => {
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
});

describe("view-timeline-expanded-bottom", () => {
	/**
	 * Regression for Zane Z4: in expanded timeline mode the viewport start lacked the upper clamp, so when the cursor
	 * reached the oldest message the last rows stayed blank instead of filling the viewport with the oldest 9 messages.
	 */

	interface FeedPrefs {
		timelineMode: string;
		timelineCursor: number;
	}

	function mountView(count: number): { comp: StewardViewComponent; prefs: FeedPrefs } {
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
				getViewConfig: () => ({ motion: "off", ascii: false, language: "en" }),
			}),
			[],
			() => {},
		);
		comp.render(110);
		return { comp, prefs: peek<FeedPrefs>(feed.prefs) };
	}

	it("view/timeline-expanded-bottom: paging to the oldest message fills all 9 timeline rows instead of leaving blank rows", () => {
		const { comp } = mountView(30);
		try {
			comp.handleInput("t");
			for (let i = 0; i < 40; i++) {
				comp.handleInput("\x1b[6~");
				comp.render(110);
			}
			const lines = comp.render(110).map((line) => stripTerminalSequences(line));
			const headerIdx = lines.findIndex((line) => /timeline/i.test(line));
			expect(headerIdx, `timeline header must be present in the expanded frame:\n${lines.join("\n")}`).toBeGreaterThan(0);
			const messageRows = lines.slice(headerIdx + 1, lines.length - 1);
			expect(messageRows.length, "110x32 expanded mode must expose 9 message rows").toBe(9);
			// At the oldest end every row must carry a real message (oldest nine: msg 08 .. msg 00), newest-first order preserved.
			expect(messageRows.map((line) => /msg (\d\d)/.exec(line)?.[1] ?? "")).toEqual([
				"08",
				"07",
				"06",
				"05",
				"04",
				"03",
				"02",
				"01",
				"00",
			]);
			const cursorRows = messageRows.filter((line) => line.includes("▸"));
			expect(cursorRows.length, "expanded mode must keep exactly one cursor row").toBe(1);
			expect(cursorRows[0], "the cursor must sit on the oldest message (msg 00)").toContain("msg 00");
		} finally {
			comp.dispose();
		}
	});
});

describe("view-timeline-paging", () => {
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
});
