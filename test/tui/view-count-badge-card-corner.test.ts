import { expect, it } from "vitest";
import { MessageAnimator, ViewFeed, buildViewSnapshot, computeLayout, createPalette, renderViewLines } from "../../src/tui/view/index.js";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { dev, fakeTheme, makeSnapshotSource, makeTeamFixture, type RenderState } from "./_view-helpers.js";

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
