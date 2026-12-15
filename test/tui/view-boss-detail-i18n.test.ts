import { expect, it } from "vitest";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { buildViewSnapshot, computeLayout, createPalette, renderViewLines, ViewFeed } from "../../src/tui/view/index.js";
import {
	dev,
	fakeTheme,
	makeSnapshotSource,
	makeTeamFixture,
	type RenderState,
	type SnapshotSource,
	type Team,
} from "./_view-helpers.js";

function renderBossDetail(lang: "en" | "zh", feed: ViewFeed, now = 12_000): string {
	const source = dev<SnapshotSource>(makeSnapshotSource(makeTeamFixture(1, 1) as Team));
	const snap = buildViewSnapshot(source, feed, { inMode: true, bossCost: 0, bossTokens: 0, now, lang });
	const layout = computeLayout(snap, 130, 32, { page: 0, scrollY: 0, timelineMode: "compact" });
	const palette = createPalette(fakeTheme("dark"), false, lang);
	return renderViewLines(
		snap,
		layout,
		palette,
		dev<RenderState>({
			now,
			lang,
			selectedId: "boss",
			detailId: "boss",
			detailScroll: 0,
			showHelp: false,
			filter: "all",
			timelineMode: "compact",
			timelineCursor: 0,
			arrows: [],
		}),
	)
		.map((line) => stripTerminalSequences(line))
		.join("\n");
}

it("view/i18n: zh boss detail localizes running/waiting/idle state words", () => {
	const runningFeed = new ViewFeed();
	runningFeed.onBossTurnStart(7_000);
	const zhRunning = renderBossDetail("zh", runningFeed);
	expect(zhRunning.includes("状态：运行 00:05"), `zh running detail should show localized status + timer: ${zhRunning}`).toBeTruthy();
	expect(zhRunning.includes("状态：running"), "zh running detail must not leak the raw English state").toBeFalsy();
	expect(zhRunning.includes("累计活跃：00:05"), "zh running detail should keep the active time").toBeTruthy();

	const waitingFeed = new ViewFeed();
	waitingFeed.onBossWait(60_000, 7_000);
	const zhWaiting = renderBossDetail("zh", waitingFeed);
	expect(zhWaiting.includes("状态：等待 00:05"), `zh waiting detail should show localized status + timer: ${zhWaiting}`).toBeTruthy();
	expect(zhWaiting.includes("状态：waiting"), "zh waiting detail must not leak the raw English state").toBeFalsy();

	const zhIdle = renderBossDetail("zh", new ViewFeed());
	expect(zhIdle.includes("状态：空闲"), `zh idle detail should show localized status: ${zhIdle}`).toBeTruthy();
	expect(zhIdle.includes("状态：idle"), "zh idle detail must not leak the raw English state").toBeFalsy();
});

it("view/i18n: en boss detail keeps raw state words and count-up timers", () => {
	const runningFeed = new ViewFeed();
	runningFeed.onBossTurnStart(7_000);
	const enRunning = renderBossDetail("en", runningFeed);
	expect(enRunning.includes("Status: running 00:05"), `en running detail should keep raw state + timer: ${enRunning}`).toBeTruthy();
	expect(enRunning.includes("active 00:05"), "en running detail should keep the active time").toBeTruthy();

	const waitingFeed = new ViewFeed();
	waitingFeed.onBossWait(60_000, 7_000);
	const enWaiting = renderBossDetail("en", waitingFeed);
	expect(enWaiting.includes("Status: waiting 00:05"), `en waiting detail should keep raw state + timer: ${enWaiting}`).toBeTruthy();

	const enIdle = renderBossDetail("en", new ViewFeed());
	expect(enIdle.includes("Status: idle"), `en idle detail should keep the raw state: ${enIdle}`).toBeTruthy();
});
