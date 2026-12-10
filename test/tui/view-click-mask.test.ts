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
			getViewConfig: () => ({ motion: "off", ascii: false , language: "zh" }),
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
	if (!layout) throw new Error("布局未生成");
	const card = layout.cards.find((c) => !["user", "boss", "system"].includes(c.id) && c.rect.h > 1 && c.rect.w > 2);
	if (!card) throw new Error("未找到可点击的成员卡");
	return { id: card.id, x: card.rect.x + 1, y: card.rect.y + 1 };
}

const clickAt = (x: number, y: number, clickCount: number): MouseEvent =>
	dev<MouseEvent>({ type: "click", button: "left", x, y, clickCount });

it("view/click-mask：任务弹窗打开时双击底层卡片不再暗写 detailId，关闭弹窗后不冒出详情页", () => {
	const { comp, inner } = mountView();
	try {
		comp.handleInput("k");
		expect(inner.tasksOpen, "按 k 应打开任务弹窗").toBe(true);

		const card = pickCard(inner);
		comp.handleMouse(clickAt(card.x, card.y, 2));
		expect(inner.detailId, `遮罩下双击不得写入 detailId，实际 ${inner.detailId}`).toBe(undefined);
		expect(inner.tasksOpen, "点击弹窗内部只吞掉事件，弹窗保持打开").toBe(true);

		comp.render(110);
		const masked = stripTerminalSequences(comp.render(110).join("\n"));
		expect(masked.includes("· 成员 ·"), "遮罩下画面不应出现成员详情页").toBeFalsy();

		// After closing the dialog (k) the team view is still there, not an unexpected member detail.
		comp.handleInput("k");
		expect(inner.tasksOpen).toBe(false);
		expect(inner.detailId, "关闭弹窗后 detailId 仍应为空").toBe(undefined);
		const afterClose = stripTerminalSequences(comp.render(110).join("\n"));
		expect(afterClose.includes("· 成员 ·"), `关闭弹窗后不应意外弹出详情页：\n${afterClose.slice(0, 200)}`).toBeFalsy();
	} finally {
		comp.dispose();
	}
});

it("view/click-mask：任务弹窗外（顶栏）点击等价于关弹窗，且不穿透触发底层节点", () => {
	const { comp, inner } = mountView();
	try {
		comp.handleInput("k");
		expect(inner.tasksOpen).toBe(true);
		comp.handleMouse(clickAt(1, 0, 1));
		expect(inner.tasksOpen, "点击弹窗外应关闭任务弹窗").toBe(false);
		expect(inner.detailId, "关闭弹窗的这一击不得穿透到底层卡片").toBe(undefined);
	} finally {
		comp.dispose();
	}
});

it("view/click-mask：无遮罩时双击成员卡仍照常打开详情页（不过度拦截）", () => {
	const { comp, inner } = mountView();
	try {
		const card = pickCard(inner);
		comp.handleMouse(clickAt(card.x, card.y, 2));
		expect(inner.detailId, `正常态双击应打开 ${card.id} 的详情页`).toBe(card.id);
		const frame = stripTerminalSequences(comp.render(110).join("\n"));
		expect(frame.includes("Esc 返回"), `正常态双击后应显示详情页（含 Esc 返回标题）：\n${frame.slice(0, 200)}`).toBeTruthy();
	} finally {
		comp.dispose();
	}
});
