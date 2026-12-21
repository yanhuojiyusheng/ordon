import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { expect, it } from "vitest";
import { buildViewSnapshot, computeLayout, createPalette, renderViewLines, ViewFeed } from "../../src/tui/view/index.js";
import { dev, fakeTheme, makeSnapshotSource, makeTeamFixture, type RenderState } from "./_view-helpers.js";

it("view/list mode: an idle member without output falls back to its state label", () => {
	const team = makeTeamFixture(1, 2);
	const snap = buildViewSnapshot(makeSnapshotSource(team), new ViewFeed(), {
		inMode: true,
		bossCost: 0,
		bossTokens: 0,
		now: 5000,
	});
	const layout = computeLayout(snap, 55, 20, { page: 0, scrollY: 0, timelineMode: "hidden" });
	expect(layout.mode, "55x20 must render in list mode").toBe("list");
	const palette = createPalette(fakeTheme("dark"), false, "en");
	const lines = renderViewLines(
		snap,
		layout,
		palette,
		dev<RenderState>({
			lang: "en",
			now: 5000,
			selectedId: undefined,
			detailId: undefined,
			detailScroll: 0,
			showHelp: false,
			filter: "all",
			timelineMode: "hidden",
			timelineCursor: 0,
			linkMode: "none",
			arrows: [],
		}),
	);
	const plain = lines.map((line) => stripTerminalSequences(line));
	const row = plain.find((line) => line.includes("Member 1-1·Worker [Frontend]"));
	expect(row, `member row must be rendered in list mode:\n${plain.join("\n")}`).toBeDefined();
	expect(row, "idle member with no output must show its state label").toMatch(/Member 1-1·Worker \[Frontend\] idle/);
});

it("view/list mode: a member with tool/output text still prefers that text over the state label", () => {
	const team = makeTeamFixture(1, 2);
	const statuses = new Map<string, unknown>([
		["w1_1", { state: "running", currentTool: "running vitest", updatedAt: 5000 }],
	]);
	const snap = buildViewSnapshot(makeSnapshotSource(team, { statuses }), new ViewFeed(), {
		inMode: true,
		bossCost: 0,
		bossTokens: 0,
		now: 5000,
	});
	const layout = computeLayout(snap, 55, 20, { page: 0, scrollY: 0, timelineMode: "hidden" });
	const palette = createPalette(fakeTheme("dark"), false, "en");
	const lines = renderViewLines(
		snap,
		layout,
		palette,
		dev<RenderState>({
			lang: "en",
			now: 5000,
			selectedId: undefined,
			detailId: undefined,
			detailScroll: 0,
			showHelp: false,
			filter: "all",
			timelineMode: "hidden",
			timelineCursor: 0,
			linkMode: "none",
			arrows: [],
		}),
	);
	const plain = lines.map((line) => stripTerminalSequences(line));
	const row = plain.find((line) => line.includes("Member 1-1·Worker [Frontend]"));
	expect(row, `member row must be rendered in list mode:\n${plain.join("\n")}`).toBeDefined();
	expect(row).toContain("running vitest");
});
