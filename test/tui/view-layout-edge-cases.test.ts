import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import { Canvas } from "../../src/tui/view/canvas.ts";
import { buildViewSnapshot, computeLayout, createPalette, MessageAnimator, renderViewLines, ViewFeed } from "../../src/tui/view/index.ts";
import { drawPrimaryWithMeta } from "../../src/tui/view/render.ts";
import { dev, fakeTheme, makeSnapshotSource, makeTeamFixture, type RenderState } from "./_view-helpers.ts";

describe("view-count-badge-card-corner", () => {
	/** Character occupying column `x` of an ANSI-stripped render row. */
	function cellAt(line: string, x: number): string {
		let col = 0;
		for (const ch of [...line]) {
			const w = visibleWidth(ch);
			if (x >= col && x < col + w) return ch;
			col += w;
			if (col > x) break;
		}
		return " ";
	}

	function renderArrive(count: number) {
		const team = makeTeamFixture(2, 2);
		const feed = new ViewFeed();
		const source = makeSnapshotSource(team);
		const snap = buildViewSnapshot(source, feed, { inMode: true, bossCost: 0, bossTokens: 0, now: 2_500 });
		const anim = new MessageAnimator("on");
		for (let i = 0; i < count; i++) {
			anim.enqueue(
				dev<Parameters<typeof anim.enqueue>[0]>({
					id: `m-${i}`,
					ts: 1_000 + i * 5,
					from: "boss",
					fromLabel: "boss",
					to: "w1_1",
					toLabel: "Member 1-1",
					kind: "assign",
					summary: `job ${i}`,
				}),
				1_000 + i * 5,
				40,
			);
		}
		const arrows = anim.tick(2_300);
		expect(arrows.length, "merged arrows form one arrival").toBe(1);
		expect(arrows[0]?.phase, `arrow should be in arrive phase, actual ${arrows[0]?.phase}`).toBe("arrive");
		expect(arrows[0]?.count).toBe(count);

		const layout = computeLayout(snap, 100, 30, { page: 0, scrollY: 0, timelineMode: "compact" });
		const palette = createPalette(fakeTheme("dark"), false, "en");
		const plain = renderViewLines(
			snap,
			layout,
			palette,
			dev<RenderState>({
				lang: "en",
				now: 2_500,
				selectedId: undefined,
				detailId: undefined,
				detailScroll: 0,
				showHelp: false,
				filter: "all",
				timelineMode: "compact",
				timelineCursor: 0,
				linkMode: "none",
				arrows,
			}),
		).map((line) => stripTerminalSequences(line));
		expect(plain.length).toBe(30);
		for (const line of plain) expect(visibleWidth(line), "every row keeps the exact terminal width").toBe(100);
		return { layout, plain };
	}

	function badgeCells(plain: readonly string[], badge: string): Array<{ x: number; y: number }> {
		const hits: Array<{ x: number; y: number }> = [];
		for (let y = 0; y < plain.length; y++) {
			const line = plain[y]!;
			for (let x = 0; x + badge.length <= 100; x++) {
				let text = "";
				for (let i = 0; i < badge.length; i++) text += cellAt(line, x + i);
				if (text === badge) hits.push({ x, y });
			}
		}
		return hits;
	}

	it("merged x2 arrival badge never overwrites a member card corner or border and stays outside all cards", () => {
		const { layout, plain } = renderArrive(2);
		const card = layout.cards.find((entry) => entry.id === "w1_1");
		expect(card, "precondition: w1_1 card is visible").toBeDefined();
		const rect = card!.rect;
		// The top-right corner (`┐`) and the border cells beside the arrival port must stay intact.
		const topRow = plain[rect.y]!;
		expect(cellAt(topRow, rect.x + rect.w - 1), `top-right corner must remain ┐: ${topRow}`).toBe("┐");
		expect(cellAt(topRow, rect.x + rect.w - 2), `border beside the corner must remain ─: ${topRow}`).toBe("─");
		expect(cellAt(topRow, rect.x), `top-left corner must remain ┌: ${topRow}`).toBe("┌");

		const hits = badgeCells(plain, "×2");
		expect(hits.length > 0, "the merged ×2 badge is still rendered").toBe(true);
		for (const hit of hits) {
			for (let x = hit.x; x < hit.x + 2; x++) {
				for (const placement of [{ id: "boss", rect: layout.bossCard }, ...layout.cards]) {
					const r = placement.rect;
					const inside = x >= r.x && x < r.x + r.w && hit.y >= r.y && hit.y < r.y + r.h;
					expect(inside, `badge cell (${x},${hit.y}) must not cover card ${placement.id} at ${JSON.stringify(r)}`).toBe(false);
				}
			}
		}
	});

	it("longer merged badges (×12) also stay in bounds without spilling onto cards or beyond the frame", () => {
		const { layout, plain } = renderArrive(12);
		const card = layout.cards.find((entry) => entry.id === "w1_1")!;
		const topRow = plain[card.rect.y]!;
		expect(cellAt(topRow, card.rect.x + card.rect.w - 1), `top-right corner must remain ┐: ${topRow}`).toBe("┐");
		const hits = badgeCells(plain, "×12");
		expect(hits.length > 0, "the merged ×12 badge is placed in a free cell").toBe(true);
		for (const hit of hits) {
			expect(hit.x >= 1 && hit.x + 3 <= 99, `badge must stay inside the frame columns, actual x=${hit.x}`).toBe(true);
			for (let x = hit.x; x < hit.x + 3; x++) {
				for (const placement of [{ id: "boss", rect: layout.bossCard }, ...layout.cards]) {
					const r = placement.rect;
					const inside = x >= r.x && x < r.x + r.w && hit.y >= r.y && hit.y < r.y + r.h;
					expect(inside, `badge cell (${x},${hit.y}) must not cover card ${placement.id}`).toBe(false);
				}
			}
		}
	});
});

describe("view-list-status-fallback", () => {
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
});

describe("view-primary-meta-narrow", () => {
	it("view/render: drawPrimaryWithMeta caps a tiny primary budget to avail so it never overwrites maxX or cells to its right", () => {
		const width = 12;
		const x = 4;
		for (const avail of [1, 2, 3]) {
			const maxX = x + avail;
			const canvas = new Canvas(width, 1);
			canvas.setCell(x - 1, 0, "|");
			for (let col = maxX; col < width; col += 1) canvas.setCell(col, 0, "#");
			drawPrimaryWithMeta(canvas, x, 0, maxX, "Long primary title", {}, "(meta)", {}, false);
			expect(canvas.getChar(x - 1, 0), `avail=${avail}: left separator stays intact`).toBe("|");
			expect(canvas.getChar(x, 0) !== " ", `avail=${avail}: the primary text still renders within its budget`).toBeTruthy();
			for (let col = maxX; col < width; col += 1) {
				expect(canvas.getChar(col, 0), `avail=${avail}: cell ${col} at/right of maxX must not be overwritten`).toBe("#");
			}
		}
	});
});
