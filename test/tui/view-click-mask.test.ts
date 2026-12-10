import { expect, it } from "vitest";
import { StewardViewComponent, ViewFeed } from "../../src/tui/view/index.js";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { dev, fakeTheme, makeSnapshotSource, makeTeamFixture, peek, type SnapshotSource, type TUI } from "./_view-helpers.js";

/** Component-private state: mask flag, detail page and the latest layout (used to compute card coordinates). */
interface CompPeek {
	tasksOpen: boolean;
	detailId: string | undefined;
	lastLayout: {
		deptArea: { x: number; y: number; w: number; h: number };
		cards: { id: string; rect: { x: number; y: number; w: number; h: number } }[];
	} | undefined;
}
type MouseEvent = Parameters<StewardViewComponent["handleMouse"]>[0];

function mountView(): { comp: StewardViewComponent; feed: ViewFeed; inner: CompPeek } {
	const source: SnapshotSource = makeSnapshotSource(makeTeamFixture(1, 2), {
		statuses: new Map([["w1_1", { name: "w1_1", state: "running", lastEventAt: 60_000 }]]),
	});
	const feed = new ViewFeed();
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
	return { comp, feed, inner: peek<CompPeek>(comp) };
}

/** Take a real member/manager card and its center coordinates (skipping the fixed user/boss/system nodes). */
function pickCard(inner: CompPeek): { id: string; x: number; y: number } {
	const layout = inner.lastLayout;
	if (!layout) throw new Error("layout was not produced");
	const card = layout.cards.find((c) => !["user", "boss", "system"].includes(c.id) && c.rect.h > 1 && c.rect.w > 2);
	if (!card) throw new Error("no clickable member card found");
	return { id: card.id, x: card.rect.x + 1, y: card.rect.y + 1 };
}

const clickAt = (x: number, y: number, clickCount: number): MouseEvent =>
	dev<MouseEvent>({ type: "click", button: "left", x, y, clickCount });

it("view/click-mask: double-clicking an underlying card while the task dialog is open no longer silently writes detailId, and no detail page appears after closing", () => {
	const { comp, inner } = mountView();
	try {
		comp.handleInput("k");
		expect(inner.tasksOpen, "pressing k should open the task dialog").toBe(true);

		const card = pickCard(inner);
		comp.handleMouse(clickAt(card.x, card.y, 2));
		expect(inner.detailId, `double-clicking under the mask must not write detailId, actual ${inner.detailId}`).toBe(undefined);
		expect(inner.tasksOpen, "clicks inside the dialog are swallowed and the dialog stays open").toBe(true);

		comp.render(110);
		const masked = stripTerminalSequences(comp.render(110).join("\n"));
		expect(masked.includes("Esc back"), "no member detail page should appear under the mask").toBeFalsy();

		// After closing the dialog (k) the team view is still there, not an unexpected member detail.
		comp.handleInput("k");
		expect(inner.tasksOpen).toBe(false);
		expect(inner.detailId, "detailId should still be empty after closing the dialog").toBe(undefined);
		const afterClose = stripTerminalSequences(comp.render(110).join("\n"));
		expect(afterClose.includes("Esc back"), `no detail page should unexpectedly pop up after closing:\n${afterClose.slice(0, 200)}`).toBeFalsy();
	} finally {
		comp.dispose();
	}
});

it("view/click-mask: clicking outside the task dialog (top bar) closes it without piercing through to underlying nodes", () => {
	const { comp, inner } = mountView();
	try {
		comp.handleInput("k");
		expect(inner.tasksOpen).toBe(true);
		comp.handleMouse(clickAt(1, 0, 1));
		expect(inner.tasksOpen, "clicking outside should close the task dialog").toBe(false);
		expect(inner.detailId, "the closing click must not pierce through to the underlying card").toBe(undefined);
	} finally {
		comp.dispose();
	}
});

it("view/click-mask: without a mask, double-clicking a member card still opens the detail page normally (no over-blocking)", () => {
	const { comp, inner } = mountView();
	try {
		const card = pickCard(inner);
		comp.handleMouse(clickAt(card.x, card.y, 2));
		expect(inner.detailId, `a normal double-click should open the detail page for ${card.id}`).toBe(card.id);
		const frame = stripTerminalSequences(comp.render(110).join("\n"));
		expect(frame.includes("Esc back"), `a normal double-click should show the detail page (with an Esc back title):\n${frame.slice(0, 200)}`).toBeTruthy();
	} finally {
		comp.dispose();
	}
});
