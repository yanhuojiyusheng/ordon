/**
 * Regression for Zane Z4: in expanded timeline mode the viewport start lacked the upper clamp, so when the cursor
 * reached the oldest message the last rows stayed blank instead of filling the viewport with the oldest 9 messages.
 */
import { expect, it } from "vitest";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { StewardViewComponent, ViewFeed } from "../../src/tui/view/index.js";
import { dev, fakeTheme, makeSnapshotSource, makeTeamFixture, peek, type SnapshotSource, type TUI } from "./_view-helpers.js";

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
