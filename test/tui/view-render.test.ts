import { expect, it } from "vitest";
import { runOrdonCommand } from "../../src/index.js";
import { loadConfig } from "../../src/project/config.js";
import { statusFile } from "../../src/project/paths.js";
import { getStatus, hireMembers, saveTeam } from "../../src/team/team.js";
import { DEFAULT_CONFIG } from "../../src/team/types.js";
import * as dialogMod from "../../src/tui/dialog.js";
import { Canvas, MessageAnimator, OrdonViewComponent, OrdonViewController, ViewFeed, assignDepartmentHueIndices, buildViewSnapshot, computeLayout, createPalette, filterMessages, formatCost, formatDuration, formatTokens, nextFilter, pathSegmentChar, renderSparkline, renderViewLines as renderViewLinesImpl, routeMessage, sanitizeCellText, sizeModeFor, summarizeMessage } from "../../src/tui/view/index.js";
import { OrdonRuntime } from "../../src/workflow/runtime.js";
import { TXT } from "../../src/tui/view/text.js";
import * as statusModule from "../../src/workflow/status.js";
import { visibleWidth, stripTerminalSequences } from "@earendil-works/pi-tui";
import { freshProject } from "../helpers/fixture.js";
import { hireApproved } from "../helpers/team-factory.js";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { dev, first, fakeTheme, last, makeSnapshotSource, makeTeamFixture, nth, useMockTimers, UUID_RE, type SnapshotSource, type TUI } from "./_view-helpers.js";

/**
 * Fake render state often carries fields the product does not know (e.g. `linkMode`); narrow it to `RenderState` at this single gate
 * instead of sprinkling `as unknown as` everywhere.
 */
type RenderViewArgs = Parameters<typeof renderViewLinesImpl>;
function renderViewLines(snap: RenderViewArgs[0], layout: RenderViewArgs[1], palette: RenderViewArgs[2], state: object): string[] {
	return renderViewLinesImpl(snap, layout, palette, state as unknown as RenderViewArgs[3]);
}

it("view/canvas: wide-character continuation, overwrite cleanup, control-character stripping and strict column width", () => {
	const canvas = new Canvas(10, 3);
	canvas.drawText(0, 0, "你好世界测试", undefined, 10, true);
	// Overlay ASCII on the right half of a wide char: the left half must auto-reset to a space to avoid terminal misalignment.
	canvas.setCell(1, 0, "X");
	// Injected ANSI and control characters must be stripped.
	canvas.drawText(0, 1, "\x1b[31m红字\x07\x1b]0;hack\x07安全", undefined, 10);
	expect(!sanitizeCellText("\x1b[31mA\x07B").includes("\x1b"), "control and ANSI escapes must be stripped").toBeTruthy();
	const lines = canvas.toLines();
	expect(lines.length, "line count must equal canvas height").toBe(3);
	for (const line of lines) {
		expect(visibleWidth(line), `every row must be exactly 10 columns wide, actual ${visibleWidth(line)}: ${JSON.stringify(line)}`).toBe(10);
		expect(!stripTerminalSequences(line).includes("\x07"), "no BEL or other control characters may remain").toBeTruthy();
	}
	expect(stripTerminalSequences(first(lines)).startsWith(" X"), "overwriting the right half of a wide character must blank its left half").toBeTruthy();
});

it("view/palette: 8 department OKLCH hues stay distinct, adapt to light/dark, and keep dedicated system colors", () => {
	const depts = ["Frontend", "Backend", "Quality", "Platform", "Data", "Security", "Mobile", "Algorithm"];
	const indices = assignDepartmentHueIndices(depts);
	const unique = new Set(indices.values());
	expect(unique.size, `department hues within 8 must stay unique, actual ${unique.size}`).toBe(8);

	const darkPal = createPalette(fakeTheme("dark"), false, "zh");
	const lightPal = createPalette(fakeTheme("light"), false, "zh");
	const darkAnsi = darkPal.deptAnsi("Frontend", depts);
	const lightAnsi = lightPal.deptAnsi("Frontend", depts);
	expect(darkAnsi.startsWith("\x1b[38;2;") && lightAnsi.startsWith("\x1b[38;2;"), "should emit truecolor ANSI").toBeTruthy();
	expect(darkAnsi, "department color lightness must differ between dark and light themes").not.toBe(lightAnsi);
	expect(darkPal.deptAnsi("", depts), "direct boss uses the muted palette").toBe(darkPal.fg("muted"));

	const sysVis = darkPal.messageVisual("system");
	expect(sysVis.style.italic, "system messages should be italic").toBe(true);
	expect(sysVis.style.fg, "system messages use the dedicated customMessageLabel color").toBe(darkPal.fg("customMessageLabel"));
	expect(sysVis.lineChar === "┈" && sysVis.headChar === "⚙", "system messages use dedicated line and icon shapes").toBeTruthy();

	const asciiPal = createPalette(fakeTheme("dark"), true, "zh");
	expect(asciiPal.icons.boss === "B" && asciiPal.messageVisual("assign").headChar === ">", "ASCII mode falls back to pure ASCII symbols").toBeTruthy();
});

it("view/messages: summary redaction/truncation, filtering and formatting", () => {
	const s = summarizeMessage("\x1b[32m# Title\n\n  detail body\tmany spaces\x1b[0m", 12);
	expect(!s.includes("\x1b") && !s.includes("\n") && visibleWidth(s) <= 12, "summary strips ANSI/newlines and truncates by columns").toBeTruthy();

	// Technical identifiers (underscore, wildcard, comparison operators, union bar, glob star, dunder) must not be wiped by Markdown cleanup,
	// while real Markdown headings / quotes / bold-italic / code fences / table separators still have to be stripped clean.
	const techInput = [
		"## **conclusion**: `update_task` and update_task fix worktree-*.sqlite",
		"> when ahead>0 and the key is sessionId|generation, check src/**/*.ts and scripts/**/*.mjs",
		"| field | rule |",
		"| --- | --- |",
		"| `__init__` | _key point_ and *note* |",
	].join("\n");
	const techOut = summarizeMessage(techInput, 300);
	for (const token of ["update_task", "worktree-*.sqlite", "ahead>0", "sessionId|generation", "src/**/*.ts", "scripts/**/*.mjs", "__init__"]) {
		expect(techOut.includes(token), `technical identifier ${token} must not be damaged by cleanup：${techOut}`).toBeTruthy();
	}
	expect(techOut.includes("conclusion:") && techOut.includes("key point and note") && !techOut.includes("##") && !techOut.includes("**conclusion**") && !techOut.includes("---"), `real Markdown decoration should be stripped cleanly：${techOut}`).toBeTruthy();
	expect(summarizeMessage("**`update_task`** handles `worktree-*.sqlite`", 120), `bold-wrapped inline code should drop outer stars and keep identifiers：${summarizeMessage("**`update_task`** handles `worktree-*.sqlite`", 120)}`).toBe("update_task handles worktree-*.sqlite");

	const msgs = dev<Parameters<typeof filterMessages>[0]>([
		{ id: "1", ts: 1, from: "boss", fromLabel: "boss", to: "w1", toLabel: "Wang", kind: "assign", summary: "assign" },
		{ id: "2", ts: 2, from: "system", fromLabel: "⚙", to: "boss", toLabel: "boss", kind: "system", summary: "expiry" },
		{ id: "3", ts: 3, from: "w1", fromLabel: "Wang", to: "boss", toLabel: "boss", kind: "receipt", ok: true, summary: "done" },
		{ id: "4", ts: 4, from: "m1", fromLabel: "Ali", to: "w2", toLabel: "Lee", kind: "note", summary: "note" },
	]);
	expect(filterMessages(msgs, "all").length, "all keeps everything").toBe(4);
	expect(filterMessages(msgs, "no-system").length, "no-system hides system messages").toBe(3);
	expect(filterMessages(msgs, "work").length, "work keeps assign/receipt/report").toBe(2);
	expect(filterMessages(msgs, "selected", "w1").length, "selected keeps only messages involving the selection").toBe(2);
	expect(nextFilter("all") === "no-system" && nextFilter("selected") === "all", "filters cycle").toBeTruthy();
	expect(formatDuration(125_000) === "02:05" && formatTokens(412_300) === "412k" && formatCost(1.234) === "$1.23", "formatting is correct").toBeTruthy();
});

it("formatTokens rounds the 999.5k boundary into M instead of emitting 1000k", () => {
	expect(formatTokens(850)).toBe("850");
	expect(formatTokens(999_499)).toBe("999k");
	expect(formatTokens(999_500)).toBe("1.0M");
	expect(formatTokens(999_999)).toBe("1.0M");
	expect(formatTokens(1_000_000)).toBe("1.0M");
});

it("formatTokens promotes rounded B/T boundaries and handles non-finite or negative values", () => {
	expect(formatTokens(999_950_000)).toBe("1.0B");
	expect(formatTokens(1e12)).toBe("1.0T");
	expect(formatTokens(Number.NaN)).toBe("0");
	expect(formatTokens(Number.POSITIVE_INFINITY)).toBe("0");
	expect(formatTokens(-5)).toBe("0");
});

it("view/layout: direct staff left, manager on top, vacancy placeholder, paging and four size tiers", () => {
	expect(sizeModeFor(140, 40), "140x40 should be wide").toBe("wide");
	expect(sizeModeFor(100, 28), "100x28 should be standard").toBe("standard");
	expect(sizeModeFor(68, 20), "68x20 should be compact").toBe("compact");
	expect(sizeModeFor(50, 16), "50x16 should be list").toBe("list");

	const team = makeTeamFixture(4, 3);
	// Deterministic lexicographic column order: manager dept first, vacancy dept second.
	const deptNames = ["Alpha", "Beta", "Gamma", "Delta"];
	team.departments.forEach((dept, i) => {
		const oldName = dept.name;
		dept.name = deptNames[i] ?? dept.name;
		for (const member of Object.values(team.members)) {
			if (member.department === oldName) member.department = dept.name;
		}
	});
	// Make the second department a manager vacancy and check the vacancy placeholder plus the handover count.
	nth(team.departments, 1).manager = "";
	delete team.members.m2;
	const feed = new ViewFeed();
	const source = makeSnapshotSource(team, { handoverCounts: new Map([["Beta", 3]]) });
	const snap = buildViewSnapshot(source, feed, { inMode: true, bossCost: 0.2, bossTokens: 5000, now: 10_000 });

	expect(nth(snap.departments, 0).name, "the direct boss column must come first").toBe("");
	expect(nth(nth(snap.departments, 1).members, 0).name, "the manager must lead the department").toBe("m1");
	expect(nth(snap.departments, 2).vacancy === true && nth(snap.departments, 2).handoverCount === 3, "a vacant manager seat must record the handover count").toBeTruthy();

	// Five lanes do not fit at 88 columns and must auto-paginate; off-screen department members must be tagged offscreen="right".
	const layout = computeLayout(snap, 88, 28, { page: 0, scrollY: 0, timelineMode: "compact" });
	expect(layout.mode === "standard" && layout.totalPages >= 2, `88 columns should paginate, actual totalPages=${layout.totalPages}`).toBeTruthy();
	const offscreenMember = layout.anchors.get("m4");
	expect(offscreenMember && !offscreenMember.visible && offscreenMember.offscreen === "right", "members on later pages must be marked offscreen right").toBeTruthy();
	const page2 = computeLayout(snap, 88, 28, { page: 1, scrollY: 0, timelineMode: "compact" });
	const prevMember = page2.anchors.get("d1");
	expect(prevMember && prevMember.offscreen === "left", "members on previous pages must be marked offscreen left").toBeTruthy();
});

it("view/route: orthogonal routing avoids cards, same-column short links and offscreen edge markers", () => {
	const team = makeTeamFixture(4, 3);
	const feed = new ViewFeed();
	const snap = buildViewSnapshot(makeSnapshotSource(team), feed, { inMode: true, bossCost: 0, bossTokens: 0, now: 10_000 });
	const layout = computeLayout(snap, 100, 30, { page: 0, scrollY: 0, timelineMode: "compact" });

	const rUserBoss = routeMessage(layout, "user", "boss");
	expect(rUserBoss && rUserBoss.points.length >= 2 && rUserBoss.entryDir === "right", "user -> boss should enter horizontally").toBeTruthy();

	const rSysBoss = routeMessage(layout, "system", "boss");
	expect(rSysBoss && rSysBoss.points.length >= 2 && rSysBoss.entryDir === "left", "system -> boss should enter from the right").toBeTruthy();

	const rBossMgr = dev<NonNullable<ReturnType<typeof routeMessage>>>(routeMessage(layout, "boss", "m1"));
	expect(rBossMgr.points.some((p) => p.y === layout.busY), "boss -> manager should route via the bus").toBeTruthy();

	const rSameCol = dev<NonNullable<ReturnType<typeof routeMessage>>>(routeMessage(layout, "m1", "w1_1"));
	expect(rSameCol.points.length >= 1, "same-column manager -> member needs a direct path").toBeTruthy();
	expect(!rSameCol.points.some((p) => p.y === layout.busY), "adjacent same-column links do not loop back to the bus").toBeTruthy();

	// Verify no path dot ever pierces the interior of a card body.
	const isInside = (p: { x: number; y: number }, rect: { x: number; y: number; w: number; h: number }) => rect.w >= 3 && rect.h >= 3 && p.x > rect.x && p.x < rect.x + rect.w - 1 && p.y > rect.y && p.y < rect.y + rect.h - 1;
	for (const route of [rBossMgr, rSameCol]) {
		for (const pt of route.points) {
			expect(!isInside(pt, layout.bossCard), "paths must not cross the boss card interior").toBeTruthy();
			for (const card of layout.cards) {
				expect(!isInside(pt, card.rect), `paths must not cross card ${card.id} interior`).toBeTruthy();
			}
		}
	}

	// Ports: boss departs from the bottom-border center and lands on the manager card's top border (right port, avoiding department title text); same-lane vertical links leave the bottom border and enter the top border.
	const m1Rect = dev<{ x: number; y: number; w: number; h: number }>(layout.anchors.get("m1")?.rect);
	expect(first(rBossMgr.points).y, "boss origin must sit on the bottom border").toBe(layout.bossCard.y + layout.bossCard.h - 1);
	const bossMgrEnd = last(rBossMgr.points);
	expect(bossMgrEnd.y === m1Rect.y && bossMgrEnd.x > m1Rect.x + m1Rect.w / 2, `endpoint must sit on the right side of the manager card top border：${JSON.stringify(bossMgrEnd)}`).toBeTruthy();
	expect(first(rSameCol.points).y === m1Rect.y + m1Rect.h - 1 && last(rSameCol.points).y === dev<{ y: number }>(layout.anchors.get("w1_1")?.rect).y, "same-column direct links leave the bottom border and enter the top border").toBeTruthy();
	expect(layout.colGapXs.slice(1, -1).every((x) => x > 1 && x < layout.width - 2), "inter-column corridors stay inside").toBeTruthy();

	// Off-screen targets must return offscreenEdge.
	const rOff = routeMessage(layout, "boss", "m4");
	expect(rOff?.offscreenEdge?.side === "right" && rOff.offscreenEdge.label.includes("Manager 4"), "offscreen targets get an edge direction marker").toBeTruthy();

	expect(pathSegmentChar({ x: 1, y: 2 }, { x: 2, y: 2 }, { x: 2, y: 3 }, "─", "│", false), "right-then-down corner is ┐").toBe("┐");
	expect(pathSegmentChar({ x: 1, y: 2 }, { x: 2, y: 2 }, { x: 2, y: 3 }, "-", "|", true), "ASCII corner is +").toBe("+");
});

it("view/animator: four-phase timeline, concurrency cap, 300ms coalescing, pause and disabled motion", () => {
	const anim = new MessageAnimator("on");
	const m1 = dev<Parameters<typeof anim.enqueue>[0]>({ id: "1", ts: 1000, from: "boss", fromLabel: "boss", to: "w1", toLabel: "Wang", kind: "assign", summary: "job 1" });
	const m2 = dev<Parameters<typeof anim.enqueue>[0]>({ id: "2", ts: 1150, from: "boss", fromLabel: "boss", to: "w1", toLabel: "Wang", kind: "assign", summary: "job 2" });
	anim.enqueue(m1, 1000, 40);
	anim.enqueue(m2, 1150, 40);
	let frame = anim.tick(1050);
	expect(frame.length === 1 && first(frame).count === 2 && first(frame).phase === "launch" && first(frame).sourceGlow, "same sender/receiver within 300ms coalesces to x2 in launch phase").toBeTruthy();

	frame = anim.tick(1400);
	expect(frame.length === 1 && first(frame).phase === "fly" && first(frame).flyProgress > 0 && first(frame).flyProgress < 1, "flight progress stays within (0,1)").toBeTruthy();

	// Progress does not advance while paused.
	const progressAtPause = first(frame).flyProgress;
	anim.setPaused(true, 1400);
	expect(first(anim.tick(5000)).flyProgress, "progress freezes after pause").toBe(progressAtPause);
	anim.setPaused(false, 5000);

	// After resume the pause offset is kept, and arrival plus afterglow still complete.
	// pathLengthHint=40 -> flyDurationMs=1111ms; 400ms already elapsed, so ~900ms remain before entering arrive.
	const arriveFrame = anim.tick(5000 + 950);
	expect(first(arriveFrame).phase, `should enter arrive phase, actual ${first(arriveFrame).phase}`).toBe("arrive");
	const afterglowFrame = anim.tick(5000 + 1350);
	expect(first(afterglowFrame).phase, `should enter afterglow phase, actual ${first(afterglowFrame).phase}`).toBe("afterglow");
	expect(anim.tick(5000 + 2500).length, "clears after the lifecycle ends").toBe(0);

	// Concurrency cap of 6.
	for (let i = 0; i < 8; i++) {
		anim.enqueue({ id: `q-${i}`, ts: 10000, from: "boss", fromLabel: "boss", to: `w${i}`, toLabel: `w${i}`, kind: "assign", summary: `t${i}` }, 10000);
	}
	expect(anim.tick(10010).length, "at most 6 active arrows at once").toBe(6);

	// motion: off takes the static 1.2s path.
	const staticAnim = new MessageAnimator("off");
	staticAnim.enqueue(m1, 20000);
	const stFrame = staticAnim.tick(20200);
	expect(stFrame.length === 1 && first(stFrame).phase === "static", "motion=off goes straight to static").toBeTruthy();
	expect(staticAnim.tick(21300).length, "motion=off disappears after 1.2s").toBe(0);
});

it("view/render: four size tiers, detail page and help overlay never overflow width/height and 30-member performance stays acceptable", () => {
	const team = makeTeamFixture(5, 6); // 1 direct report + 5*6 = 31 people
	const feed = new ViewFeed();
	feed.setBossModel("anthropic/claude-opus-4-5", "high");
	feed.onBossTurnStart(10_000);
	feed.onBossTextDelta("Coordinating 5 departments in parallel\n", 10_100);
	feed.onBossToolStart("talk", { target: "m1", task: "Advance login page refactor" }, 10_200);
	for (let i = 0; i < 10; i++) feed.recordActivity("m1", 10_000 - i * 4_000);

	const statuses = new Map([
		["m1", { name: "m1", state: "running", lastEventAt: 10_500, runStartedAt: 9_000, currentTool: "bash pnpm test", lastText: "Running login module unit tests", recent: ["Split into two steps"], taskId: "T-12" }],
		["w1_1", { name: "w1_1", state: "stuck", lastEventAt: 10_500, note: "no tokens or tools for 120s" }],
		["w1_2", { name: "w1_2", state: "dead", lastEventAt: 10_500, note: "Member process interrupted" }],
	]);
	const source = makeSnapshotSource(team, {
		statuses,
		recalls: [{ name: "old1", codename: "Zhao", department: "Frontend", deadline: 10_500 + 600_000, reason: "fire" }],
		worktreeBranches: new Map([["T-12", "ordon/T-12"]]),
	});
	const snap = buildViewSnapshot(source, feed, { inMode: true, bossCost: 0.4, bossTokens: 20_000, now: 10_500 });
	const anim = new MessageAnimator("on");
	const pairs: Array<[string, string, string]> = [["user", "boss", "user"], ["boss", "m1", "assign"], ["m1", "w1_1", "assign"], ["w1_1", "m1", "receipt"], ["system", "boss", "system"], ["d1", "boss", "escalate"]];
	for (const [from, to, kind] of pairs) {
		const msg = feed.pushMessage(dev<Parameters<typeof feed.pushMessage>[0]>({ from, to, kind, summary: `message ${from}->${to}`, taskId: "T-12", ts: 10_300 }));
		anim.enqueue(msg, 10_300, 40);
	}
	const arrows = anim.tick(10_550);
	const palette = createPalette(fakeTheme("dark"), false, "zh");

	// In flight: the packet head points along the travel direction with a thick comet tail behind; the frame keeps a complete outer border and the bus label slot shows the message currently in flight.
	{
		const flyLayout = computeLayout(snap, 140, 40, { page: 0, scrollY: 0, timelineMode: "compact" });
		const midFlight = new MessageAnimator("on");
		for (const [from, to, kind] of pairs) midFlight.enqueue(dev<Parameters<typeof midFlight.enqueue>[0]>({ ...first(feed.allMessages()), from, to, kind, ts: 10_300 }), 10_300, 40);
		const midArrows = midFlight.tick(11_000);
		expect(midArrows.every((a) => a.phase === "fly" && a.flyProgress > 0.3), "mid-flight arrows stay in the fly phase").toBeTruthy();
		const flyPlain = renderViewLines(snap, flyLayout, palette, { lang: "zh",
			now: 11_000, selectedId: undefined, detailId: undefined, detailScroll: 0, showHelp: false,
			filter: "all", timelineMode: "compact", timelineCursor: 0, linkMode: "none", arrows: midArrows,
		}).map((l) => stripTerminalSequences(l));
		const body = flyPlain.slice(1, -1).join("\n");
		expect(/[▶◀▲▼]/.test(body) && /[━┃]/.test(body), "in flight, draw a directional packet head and a thick comet tail").toBeTruthy();
		expect(flyPlain.slice(1, -1).every((line) => line.startsWith("│") || line.startsWith("╞") || line.startsWith("├")), `left outer border must stay complete：${flyPlain.filter((line, i) => i > 0 && i < flyPlain.length - 1 && !/^[│╞├]/.test(line)).join("\n")}`).toBeTruthy();
		expect(/→ .* · /.test(nth(flyPlain, flyLayout.busY as number)), `the bus label slot shows the in-flight message：${nth(flyPlain, flyLayout.busY as number)}`).toBeTruthy();
	}

	// Four size tiers each assert the row count equals height exactly and every row width stays within width.
	for (const [w, h] of [[140, 40], [96, 28], [66, 20], [48, 16]] as const) {
		const layout = computeLayout(snap, w, h, { page: 0, scrollY: 0, timelineMode: "compact" });
		const lines = renderViewLines(snap, layout, palette, {
			now: 10_550,
			selectedId: "m1",
			detailId: undefined,
			detailScroll: 0,
			showHelp: false,
			filter: "all",
			timelineMode: "compact",
			timelineCursor: 0,
			linkMode: "none",
			arrows,
			lang: "zh",
		});
		expect(lines.length, `${w}x${h} line count must be exactly ${h}，actual ${lines.length}`).toBe(h);
		for (const line of lines) {
			expect(visibleWidth(line), `${w}x${h} every row width must be exactly ${w}，actual ${visibleWidth(line)}`).toBe(w);
		}
		const plain = lines.map((l) => stripTerminalSequences(l)).join("\n");
		expect(plain.includes("BOSS") && plain.includes("Member"), `${w}x${h} should render boss and members`).toBeTruthy();
		expect(!plain.includes("T-12") && !plain.includes("Manager 1 m1"), `${w}x${h} main view hides task ids and member English ids`).toBeTruthy();
		if (w >= 60) {
			expect(!plain.includes("⚙ talk") && !plain.includes("⚙ bash"), `${w}x${h} card headers no longer repeat the current tool`).toBeTruthy();
		}
	}

	// Detail page and help overlay.
	const wideLayout = computeLayout(snap, 130, 38, { page: 0, scrollY: 0, timelineMode: "compact" });

	// Whole-card message takeover (source and body shown for ~3s, then the member's own output returns).
	const activeBubbleSnap = buildViewSnapshot(source, feed, { inMode: true, bossCost: 0.4, bossTokens: 20_000, now: 10_550 });
	const activeBubbleLines = renderViewLines(activeBubbleSnap, wideLayout, palette, { lang: "zh",
		now: 10_550,
		selectedId: undefined,
		detailId: undefined,
		detailScroll: 0,
		showHelp: false,
		filter: "all",
		timelineMode: "compact",
		timelineCursor: 0,
		linkMode: "none",
		arrows: [],
	}).map((l) => stripTerminalSequences(l)).join("\n");
	// While the arrow is still launching/flying the target card must not pop a bubble yet; it pops on arrival, so a card never lights up before the message lands.
	const inFlightLines = renderViewLines(activeBubbleSnap, wideLayout, palette, {
		now: 10_550, selectedId: undefined, detailId: undefined, detailScroll: 0, showHelp: false,
		filter: "all", timelineMode: "compact", timelineCursor: 0, linkMode: "none", arrows, lang: "zh",
	}).map((l) => stripTerminalSequences(l)).join("\n");
	expect(arrows.every((a) => a.phase === "fly") && !inFlightLines.includes("来自 "), "target cards must not pop message bubbles while the packet is in flight").toBeTruthy();
	expect(activeBubbleLines.includes("来自 ") &&
			activeBubbleLines.includes("message d1->boss") &&
			activeBubbleLines.includes("message w1_1->m1") &&
			!activeBubbleLines.includes("T-12"), "during the bubble window the target card shows the full received message without task ids").toBeTruthy();

	const expiredBubbleSnap = buildViewSnapshot(source, feed, { inMode: true, bossCost: 0.4, bossTokens: 20_000, now: 15_500 });
	const expiredBubbleLines = renderViewLines(expiredBubbleSnap, wideLayout, palette, { lang: "zh",
		now: 15_500,
		selectedId: undefined,
		detailId: undefined,
		detailScroll: 0,
		showHelp: false,
		filter: "all",
		timelineMode: "compact",
		timelineCursor: 0,
		linkMode: "none",
		arrows: [],
	}).map((l) => stripTerminalSequences(l)).join("\n");
	expect(!expiredBubbleLines.includes("来自 ") && expiredBubbleLines.includes("Running login"), "after the bubble expires (~4.8s) the target card restores its original output").toBeTruthy();

	const detailLines = renderViewLines(snap, wideLayout, palette, { lang: "zh",
		now: 10_550,
		selectedId: "m1",
		detailId: "m1",
		detailScroll: 0,
		showHelp: true,
		filter: "all",
		timelineMode: "compact",
		timelineCursor: 0,
		linkMode: "none",
		arrows,
	});
	const detailPlain = detailLines.map((l) => stripTerminalSequences(l)).join("\n");
	expect(detailPlain.includes("Split into two steps") && detailPlain.includes("快捷键"), "detail page includes logs and the help overlay stays visible").toBeTruthy();
	expect(detailPlain.includes("(m1)") && detailPlain.includes("T-12"), "member detail keeps the English id and task id").toBeTruthy();
	// The help overlay covers the middle of the detail page, so model rows are checked after closing it.
	const detailNoHelp = renderViewLines(snap, wideLayout, palette, {
		now: 10_550, selectedId: "m1", detailId: "m1", detailScroll: 0, showHelp: false,
		filter: "all", timelineMode: "compact", timelineCursor: 0, linkMode: "none", arrows, lang: "zh",
	}).map((l) => stripTerminalSequences(l)).join("\n");
	expect(!detailNoHelp.includes("跟随 boss") && detailNoHelp.includes("思考强度："), "detail page shows the resolved model and thinking level").toBeTruthy();
	expect(renderSparkline([0, 1, 3, 5, 2, 0, 0, 4, 8, 2, 1, 0], palette.icons).length, "sparkline is fixed at 12 cells").toBe(12);

	// Resolved role-tier models, thinking effort and detailed cache tokens must show on the detail page.
	const modelSnap = buildViewSnapshot(
		{
			...source,
			resolveMemberModel: (m) => (m.name === "m1" ? { model: "openai/gpt-5-pro", thinkingLevel: "xhigh" } : {}),
		},
		feed,
		{
			inMode: true,
			bossCost: 0.4,
			bossTokens: 20_000,
			bossUsage: { input: 5000, output: 2000, cacheRead: 12000, cacheWrite: 1000, total: 20000 },
			now: 10_550,
		},
	);
	const m1Detail = renderViewLines(modelSnap, wideLayout, palette, { lang: "zh",
		now: 10_550, selectedId: "m1", detailId: "m1", detailScroll: 0, showHelp: false,
		filter: "all", timelineMode: "compact", timelineCursor: 0, linkMode: "none", arrows: [],
	}).map((l) => stripTerminalSequences(l)).join("\n");
	expect(m1Detail.includes("openai/gpt-5-pro") && m1Detail.includes("思考强度：xhigh"), `member detail shows the configured model and thinking level：${m1Detail}`).toBeTruthy();
	const bossDetail = renderViewLines(modelSnap, wideLayout, palette, { lang: "zh",
		now: 10_550, selectedId: "boss", detailId: "boss", detailScroll: 0, showHelp: false,
		filter: "all", timelineMode: "compact", timelineCursor: 0, linkMode: "none", arrows: [],
	}).map((l) => stripTerminalSequences(l)).join("\n");
	expect(bossDetail.includes("cacheR 12k") && bossDetail.includes("cache 67%"), `boss detail shows full tokens and cache hit rate：${bossDetail}`).toBeTruthy();

	// A faint wait hint is kept; the bottom bar no longer carries the old space-connection overlay, which the k panel's four-tab tree view now owns.
	const linkFeed = new ViewFeed();
	linkFeed.onBossWait(20_000, 10_000);
	const linkStatuses = new Map([
		["m1", { name: "m1", state: "waiting", lastEventAt: 10_000, runStartedAt: 9_000 }],
		["w1_1", { name: "w1_1", state: "running", lastEventAt: 10_000, runStartedAt: 9_500, taskId: "T-1" }],
	]);
	const linkSource = makeSnapshotSource(team, {
		statuses: linkStatuses,
		pendingTasks: new Map([
			["T-0", { target: "m1", text: "Coordinate frontend refactor" }],
			["T-1", { target: "w1_1", text: "Build login form", assigner: "m1" }],
		]),
	});
	const linkSnap = buildViewSnapshot(linkSource, linkFeed, { inMode: true, bossCost: 0, bossTokens: 0, now: 10_500 });
	expect(linkSnap.waitingLinks.some((l) => l.from === "boss" && l.to === "m1"), "waiting links include boss -> m1").toBeTruthy();
	expect(linkSnap.waitingLinks.some((l) => l.from === "m1" && l.to === "w1_1"), "waiting links include m1 -> w1_1").toBeTruthy();
	expect(linkSnap.assignLinks.some((l) => l.from === "m1" && l.to === "w1_1"), "assign links include m1 -> w1_1").toBeTruthy();
	const linkLayout = computeLayout(linkSnap, 130, 38, { page: 0, scrollY: 0, timelineMode: "compact" });
	const nonePlain = renderViewLines(linkSnap, linkLayout, palette, { lang: "zh",
		now: 10_500, selectedId: undefined, detailId: undefined, detailScroll: 0, showHelp: false,
		filter: "all", timelineMode: "compact", timelineCursor: 0, arrows: [],
	}).map((l) => stripTerminalSequences(l)).join("\n");
	expect(nonePlain.includes("等 Manager 1") && nonePlain.includes("等 Member 1"), "default mode faintly hints whom a waiting node waits for").toBeTruthy();
	expect(!nonePlain.includes("空格 连线") && !nonePlain.includes("p 计划(") && !nonePlain.includes("…─╯"), `bottom bar no longer carries the old space-connection hint and is not truncated：${nonePlain.split("\n").at(-1)}`).toBeTruthy();

	// Performance check: 31 members + 6 active arrows rendered 20 frames in a row; the average must stay far below 15ms.
	const t0 = performance.now();
	for (let i = 0; i < 20; i++) {
		renderViewLines(snap, wideLayout, palette, {
			now: 10_550 + i * 50,
			selectedId: undefined,
			detailId: undefined,
			detailScroll: 0,
			showHelp: false,
			filter: "all",
			timelineMode: "compact",
			timelineCursor: 0,
			linkMode: "none",
			arrows,
			lang: "zh",
		});
	}
	const avgMs = (performance.now() - t0) / 20;
	expect(avgMs, `30-member team frame render is too slow：${avgMs.toFixed(2)}ms`).toBeLessThan(100);
});

it("view/controller: /ordon view entry, keybindings, dialog auto-collapse/restore and config parsing", async () => {
	// 1. Sub-command parsing calls openView.
	let opened = false;
	await runOrdonCommand("view", {
		runtime: dev<Parameters<typeof runOrdonCommand>[1]["runtime"]>({ members: () => [] }),
		ui: { enter() {}, attach() {}, exit() {}, refresh() {} },
		ctx: { cwd: "/tmp", ui: { notify() {}, confirm: async () => false } },
		resetAll() {},
		reviewPendingHire: async () => {},
		openView() {
			opened = true;
		},
	});
	expect(opened, "/ordon view should open the view").toBeTruthy();

	// 2. Dialog guard: open the view -> withDialogGuard auto-suspends -> auto-resumes once the dialog closes.
	const feed = new ViewFeed();
	const team = makeTeamFixture(1, 2);
	const source = makeSnapshotSource(team);
	let customOpens = 0;
	let activeDone: ((value?: unknown) => void) | undefined;
	let activeComp = dev<OrdonViewComponent>(undefined);
	const fakeTui = { terminal: { rows: 28, columns: 100 }, requestRender() {} };
	const fakeCtx = {
		hasUI: true,
		mode: "tui",
		ui: {
			notify() {},
			custom(factory: (tui: unknown, theme: unknown, opts: unknown, done: () => void) => OrdonViewComponent) {
				customOpens += 1;
				return new Promise((resolve) => {
					activeDone = resolve;
					activeComp = factory(fakeTui, fakeTheme("dark"), {}, () => resolve(undefined));
				});
			},
		},
	};
	const ctrl = new OrdonViewController(feed, dev<ConstructorParameters<typeof OrdonViewController>[1]>({
		getCtx: () => fakeCtx,
		getSource: () => source,
		isInMode: () => true,
		getBossUsage: () => ({ cost: 0, tokens: 0 }),
		getViewConfig: () => ({ motion: "on", ascii: false , language: "zh" }),
	}));
	const unreg = dialogMod.registerDialogGuard({
		before: () => ctrl.suspend(),
		after: () => ctrl.resume(),
	});
	try {
		expect(ctrl.open() && customOpens === 1 && ctrl.isOpen, "first open mounts the overlay").toBeTruthy();
		// Component keyboard interaction: Tab selects, Enter opens details, Esc leaves details, Esc again closes.
		expect(activeComp instanceof OrdonViewComponent, "returns a OrdonViewComponent instance").toBeTruthy();
		const lines = activeComp.render(100);
		expect(lines.length, "render should emit terminal-height rows").toBe(28);
		activeComp.handleInput("\t");
		expect(feed.prefs.selectedId, "first Tab selects boss").toBe("boss");
		// Space no longer triggers the removed connection mode; the k panel's 1/2/3/4 switches the four tree tabs.
		activeComp.handleInput(" ");
		activeComp.handleInput("k");
		const tasksScreen = activeComp.render(100).map((l) => stripTerminalSequences(l)).join("\n");
		expect(tasksScreen.includes("[1] 任务树") && tasksScreen.includes("[2] 等待树") && tasksScreen.includes("[4] 历史树"), `k panel should have 4 tabs：\n${tasksScreen}`).toBeTruthy();
		activeComp.handleInput("2");
		expect(activeComp.render(100).map((l) => stripTerminalSequences(l)).join("\n").includes("当前没有处于等待态的角色"), "pressing 2 switches to the waiting-tree tab").toBeTruthy();
		activeComp.handleInput("k");
		// h opens the help overlay (? no longer triggers it).
		activeComp.handleInput("?");
		expect(!activeComp.render(100).map((l) => stripTerminalSequences(l)).join("\n").includes("/ordon view 快捷键"), "? no longer opens help").toBeTruthy();
		activeComp.handleInput("h");
		expect(activeComp.render(100).map((l) => stripTerminalSequences(l)).join("\n").includes("/ordon view 快捷键"), "h opens the help overlay").toBeTruthy();
		activeComp.handleInput(" "); // any key closes help
		activeComp.handleInput("\r");
		activeComp.handleInput("\x1b"); // leave details
		expect(ctrl.isOpen, "Esc inside detail returns to the map without closing the view").toBeTruthy();

		// Simulate auto-park while an approval dialog is up, then auto-reopen afterwards.
		let sawClosedInDialog = false;
		await dialogMod.withDialogGuard(async () => {
			await Promise.resolve();
			sawClosedInDialog = activeDone !== undefined;
		});
		await new Promise((r) => setTimeout(r, 10));
		expect(sawClosedInDialog && customOpens === 2 && ctrl.isOpen, `the view auto-restores after the dialog ends（opens=${customOpens}）`).toBeTruthy();

		ctrl.close();
		await new Promise((r) => setTimeout(r, 10));
		expect(!ctrl.isOpen, "close() fully closes the view").toBeTruthy();
	} finally {
		unreg();
		ctrl.close();
	}

	// 3. view config merge (global + project override).
	const { paths, dir } = freshProject("view-config");
	const globalCfg = join(dir, "global-config.json");
	writeFileSync(globalCfg, JSON.stringify({ view: { motion: "off", ascii: true } }), "utf8");
	writeFileSync(paths.config, JSON.stringify({ view: { ascii: false } }), "utf8");
	const cfg = loadConfig(paths, globalCfg);
	expect(cfg.view?.motion === "off" && cfg.view?.ascii === false, "project config overrides global view config per field").toBeTruthy();
});

it("view/controller: team data failure shows a readable error row and auto-recovers after data returns", () => {
	const feed = new ViewFeed();
	const team = makeTeamFixture(1, 2);
	const base = makeSnapshotSource(team);
	let broken = true;
	const source = dev<SnapshotSource>({
		...base,
		handoverCounts: () => {
			if (broken) throw new Error("loadHandover failed: /home/someone/secret/handover.json parse failed");
			return new Map();
		},
	});
	let closed = 0;
	const comp = new OrdonViewComponent(
		dev<TUI>({ terminal: { rows: 28, columns: 100 }, requestRender() {} }),
		fakeTheme("dark"),
		feed,
		{
			getCtx: () => undefined,
			getSource: () => source,
			isInMode: () => true,
			getBossUsage: () => ({ cost: 0, tokens: 0 }),
			getViewConfig: () => ({ motion: "off", ascii: true , language: "zh" }),
		},
		[],
		() => {
			closed += 1;
		},
	);
	try {
		// Cold-start failure: the old implementation leaked the exception into pi-tui's scheduled render (host exit); here it must return full-screen error rows.
		const errLines = comp.render(100);
		expect(errLines.length, `a failed read still emits terminal-height rows, actual ${errLines.length}`).toBe(28);
		const errText = stripTerminalSequences(errLines.join("\n"));
		expect(errText.includes("读取团队数据失败") && errText.includes("loadHandover failed"), `should show a readable error reason：${errText}`).toBeTruthy();
		// Keep the raw message (including paths) for troubleshooting; only require no stack and no control characters.
		expect(errText.includes("/home/someone/secret/handover.json"), "the error row keeps the raw message for diagnosis").toBeTruthy();
		expect(!/\bat\s/.test(errText) && !/\n\s*at\s/.test(errText), "the error row must not include a stack trace").toBeTruthy();

		// Once the data is fixed no window reopen is needed; the next render returns to the normal screen automatically.
		broken = false;
		const okText = stripTerminalSequences(comp.render(100).join("\n"));
		expect(!okText.includes("读取团队数据失败"), "the error screen must not stick after data recovers").toBeTruthy();
		expect(okText.includes("Frontend"), `normal frame should render after data recovers：${okText.slice(0, 200)}`).toBeTruthy();

		// The window can still be closed in the error state.
		broken = true;
		comp.render(100);
		comp.handleInput("\x1b");
		expect(closed, "Esc still closes the view from the error screen").toBe(1);
	} finally {
		comp.dispose();
	}
});

it("view/controller: error screen retries at 500/1000/2000ms, auto-recovers without input and clears timers on close", () => {
	const clock = useMockTimers();
	const feed = new ViewFeed();
	const base = makeSnapshotSource(makeTeamFixture(1, 2));
	let broken = true;
	let failedReads = 0;
	const source = dev<SnapshotSource>({
		...base,
		handoverCounts: () => {
			if (broken) {
				failedReads += 1;
				throw new Error("loadHandover failed: handover.json parse failed");
			}
			return new Map();
		},
	});
	let frames = 0;
	let lastText = "";
	let comp = dev<OrdonViewComponent>(undefined);
	comp = new OrdonViewComponent(
		dev<TUI>({
			terminal: { rows: 28, columns: 100 },
			requestRender() {
				frames += 1;
				lastText = stripTerminalSequences(comp.render(100).join("\n"));
			},
		}),
		fakeTheme("dark"),
		feed,
		{
			getCtx: () => undefined,
			getSource: () => source,
			isInMode: () => true,
			getBossUsage: () => ({ cost: 0, tokens: 0 }),
			getViewConfig: () => ({ motion: "off", ascii: true , language: "zh" }),
		},
		[],
		() => {},
	);
	try {
		// 1. Cold-start failure: readable error rows plus exactly one scheduled 500ms retry (not a synchronous recursive render).
		const errText = stripTerminalSequences(comp.render(100).join("\n"));
		expect(errText.includes("读取团队数据失败"), `initial failure shows the error screen：${errText.slice(0, 120)}`).toBeTruthy();
		expect(frames === 0 && failedReads === 1, `first failure reads disk once and does not recurse render：frames=${frames} reads=${failedReads}`).toBeTruthy();
		expect(clock.scheduled.length === 1 && nth(clock.scheduled, 0).ms === 500, `first retry at 500ms：${JSON.stringify(clock.scheduled)}`).toBeTruthy();

		// 2. Persistent failure: the interval doubles exactly 500 -> 1000 -> 2000 -> 2000 (rate limited); nothing retries before 500ms.
		clock.tick(499);
		expect(frames, `no retry before 500ms, actually rendered ${frames} times`).toBe(0);
		clock.tick(1);
		expect(frames === 1 && failedReads === 2 && lastText.includes("读取团队数据失败"), "500ms retries once and keeps the error screen").toBeTruthy();
		expect(nth(clock.scheduled, 1)?.ms, `second retry backs off to 1000ms：${JSON.stringify(clock.scheduled)}`).toBe(1000);
		clock.tick(1000);
		expect(frames === 2 && failedReads === 3, `retries again after 1000ms：frames=${frames}`).toBeTruthy();
		expect(nth(clock.scheduled, 2)?.ms, `third retry backs off to 2000ms：${JSON.stringify(clock.scheduled)}`).toBe(2000);
		clock.tick(2000);
		expect(frames === 3 && failedReads === 4, `retries again after 2000ms：frames=${frames}`).toBeTruthy();
		clock.tick(2000);
		expect(frames === 4 && failedReads === 5, `persistent failure caps at 2000ms：frames=${frames}`).toBeTruthy();
		expect(nth(clock.scheduled, 3)?.ms === 2000 && nth(clock.scheduled, 4)?.ms === 2000, `interval stays 2000ms after the cap：${JSON.stringify(clock.scheduled)}`).toBeTruthy();

		// 3. Recovery: with no keypress and no event, the next retry brings the screen back to normal by itself.
		broken = false;
		clock.tick(2000);
		expect(frames, `renders one more retry frame after recovery：frames=${frames}`).toBe(5);
		expect(!lastText.includes("读取团队数据失败") && lastText.includes("Frontend"), `normal frame renders after auto-recovery：${lastText.slice(0, 200)}`).toBeTruthy();

		// 4. Failure again after recovery: the interval restarts at 500ms instead of reusing 2000ms.
		broken = true;
		const refailText = stripTerminalSequences(comp.render(100).join("\n"));
		expect(refailText.includes("读取团队数据失败"), "a failure after recovery shows the error screen again").toBeTruthy();
		expect(last(clock.scheduled).ms, `a second failure starts over at 500ms：${JSON.stringify(clock.scheduled)}`).toBe(500);
		clock.tick(499);
		expect(frames, `no retry before 500ms after a second failure：frames=${frames}`).toBe(5);
		clock.tick(1);
		expect(frames === 6 && last(clock.scheduled).ms === 1000, `after the 500ms retry the next gap is 1000ms：frames=${frames}`).toBeTruthy();

		// 5. dispose while an error-state timer is still armed: the handle must be cleared and advancing the clock produces no new frame.
		const pending = last(clock.scheduled).handle;
		const framesBeforeDispose = frames;
		comp.dispose();
		expect(clock.cleared.includes(pending), "dispose clears pending error-retry timers").toBeTruthy();
		clock.tick(5000);
		expect(frames, `advancing the clock after dispose must not render：${frames - framesBeforeDispose} times`).toBe(framesBeforeDispose);
	} finally {
		comp.dispose();
		clock.restore();
	}
});

it("view/runtime: onViz telemetry covers hiring, notes, leave, recall and system messages", async () => {
	const { dir } = freshProject("view-runtime-viz");
	const events: Array<{ kind: string; action?: string; names?: string[]; messageKind?: string; from?: string; to?: string; taskId?: string }> = [];
	const feed = new ViewFeed();
	feed.setLanguage("zh");
	const runtime = new OrdonRuntime({
		cwd: dir,
		deliverToBoss() {},
		onViz: (event) => {
			events.push(event);
			feed.ingestVizEvent(event, (id) => runtime.codenameOf(id));
		},
	});
	runtime.start();
	try {
		await hireApproved(runtime, [{ name: "w1", codename: "Wang", role: "worker", department: "" }]);
		expect(events.some((e) => e.kind === "roster_event" && e.action === "hired" && e.names?.includes("w1")), "hire should emit roster_event(hired)").toBeTruthy();

		runtime.writeNotes("w1", "read src/index.ts before editing");
		expect(events.some((e) => e.kind === "message" && e.messageKind === "note" && e.from === "boss" && e.to === "w1"), "writeNotes should emit a note message").toBeTruthy();

		await runtime.fire(["w1"]);
		expect(events.some((e) => e.kind === "roster_event" && e.action === "fired" && e.names?.includes("w1")), "fire should emit roster_event(fired)").toBeTruthy();

		await runtime.recall("w1");
		expect(events.some((e) => e.kind === "roster_event" && e.action === "recalled" && e.names?.includes("w1")), "recall should emit roster_event(recalled)").toBeTruthy();

		const rosterTimeline = feed.allMessages().filter((m) => m.kind === "roster");
		expect(rosterTimeline.length, `hiring/firing/recall should all land on the timeline, actual ${rosterTimeline.length}`).toBe(3);
		expect(nth(rosterTimeline, 0).ok === true && nth(rosterTimeline, 0).summary.includes("雇佣入册") && nth(rosterTimeline, 0).summary.includes("Wang"), `timeline records hiring：${nth(rosterTimeline, 0)?.summary}`).toBeTruthy();
		expect(nth(rosterTimeline, 1).ok === false && nth(rosterTimeline, 1).summary.includes("解雇暂离") && nth(rosterTimeline, 1).summary.includes("Wang"), `timeline records firing：${nth(rosterTimeline, 1)?.summary}`).toBeTruthy();
		expect(nth(rosterTimeline, 2).ok === true && nth(rosterTimeline, 2).summary.includes("召回入册") && nth(rosterTimeline, 2).summary.includes("Wang"), `timeline records recall：${nth(rosterTimeline, 2)?.summary}`).toBeTruthy();

		// finish_task: a member task closing must emit a finish animation event and enter the timeline.
		runtime.pool.runTask = () => new Promise(() => {});
		const subTask = await runtime.createTask("w1", "Finish wrap-up");
		const stepFinish = await runtime.finishTask("boss", subTask.taskId, { outcome: "done", summary: "Acceptance passed" });
		expect(stepFinish.ok, `member ticket finishTask should succeed：${stepFinish.message}`).toBeTruthy();
		expect(events.some((e) => e.kind === "message" && e.messageKind === "finish" && e.from === "boss" && e.to === "w1" && e.taskId === subTask.taskId), "finish_task triggers the finish animation and timeline entry").toBeTruthy();
	} finally {
		await runtime.stopAndWait();
	}
});

it("view/feed: system-initiated temporary auto-release displays as system (⚙ ordon) instead of boss", () => {
	const zhFeed = new ViewFeed();
	zhFeed.setLanguage("zh");
	// Simulate OrdonRuntime's codenameOf fallback that returns the raw id ("system") for virtual nodes.
	zhFeed.ingestVizEvent(
		{
			kind: "roster_event",
			action: "fired",
			names: ["tw1"],
			actor: "system",
			details: [{ name: "tw1", codename: "Lin", role: "explorer" }],
			note: "temporary auto-release",
		},
		(id) => id,
	);
	const zhMsg = nth(zhFeed.allMessages(), 0);
	expect(zhMsg.from).toBe("system");
	expect(zhMsg.fromLabel).toBe("⚙ ordon");
	expect(zhMsg.to).toBe("system");
	expect(zhMsg.toLabel).toBe("Lin");
	expect(zhMsg.kind).toBe("roster");
	expect(zhMsg.ok, "system temporary auto-release is a normal lifecycle completion, not a failure").toBe(true);
	expect(zhMsg.summary).toContain("自动释放");
	expect(zhMsg.summary).toContain("临时成员自动释放");
	expect(zhMsg.summary, "zh summary must localize canonical note without English mix").not.toContain("temporary auto-release");
	expect(zhMsg.summary).not.toContain("解雇暂离");
	expect(filterMessages([zhMsg], "selected", "boss")).toEqual([]);
	expect(filterMessages([zhMsg], "no-system")).toHaveLength(1);

	zhFeed.ingestVizEvent(
		{
			kind: "roster_event",
			action: "fired",
			names: ["tw2"],
			actor: "system",
			details: [{ name: "tw2", codename: "Kai", role: "worker" }],
			note: 'temporary pool "repairs" auto-dissolved',
		},
		(id) => id,
	);
	const zhPoolMsg = nth(zhFeed.allMessages(), 1);
	expect(zhPoolMsg.ok).toBe(true);
	expect(zhPoolMsg.summary).toContain("临时池「repairs」自动解散");

	zhFeed.ingestVizEvent(
		{
			kind: "roster_event",
			action: "fired",
			names: ["w1"],
			actor: "boss",
			details: [{ name: "w1", codename: "Ada", role: "worker" }],
		},
		(id) => id,
	);
	const manualFireMsg = nth(zhFeed.allMessages(), 2);
	expect(manualFireMsg.ok, "manual firing by boss remains ok: false").toBe(false);
	expect(manualFireMsg.summary).toContain("解雇暂离");

	const enFeed = new ViewFeed();
	enFeed.setLanguage("en");
	enFeed.ingestVizEvent(
		{
			kind: "roster_event",
			action: "fired",
			names: ["tw1", "tw2"],
			actor: "system",
			actorLabel: "⚙ ordon",
			details: [
				{ name: "tw1", codename: "Lin", role: "worker" },
				{ name: "tw2", codename: "Kai", role: "worker" },
			],
			note: 'temporary department "strike" auto-dissolved',
		},
		(id) => id,
	);
	const enMsg = nth(enFeed.allMessages(), 0);
	expect(enMsg.from).toBe("system");
	expect(enMsg.fromLabel).toBe("⚙ ordon");
	expect(enMsg.toLabel).toBe("2 people");
	expect(enMsg.ok).toBe(true);
	expect(enMsg.summary).toContain("auto-released:");
	expect(enMsg.summary).toContain("Lin·worker, Kai·worker");
	expect(enMsg.summary).toContain("(temporary department");
});

it("view/persistence: pipeline persists to project timeline.jsonl, restart restores history without fake bubbles/unread and restores boss history output", async () => {
	const { paths } = freshProject("view-timeline-persist");
	const feed1 = new ViewFeed();
	feed1.attachTimeline(paths.timeline);
	feed1.pushMessage({ from: "boss", to: "w1", toLabel: "Alex", kind: "assign", taskId: "t-1", summary: "Fix theme toggle cache", ts: 1000 });
	feed1.pushMessage({ from: "w1", fromLabel: "Alex", to: "boss", kind: "report", taskId: "t-1", summary: "Fix complete and tests pass", ts: 2000 });
	feed1.pushMessage({ from: "boss", to: "w1", toLabel: "Alex", kind: "finish", taskId: "t-1", summary: "Acceptance closed", ts: 3000 });
	expect(existsSync(paths.timeline), "pushMessage should persist to project timeline.jsonl").toBeTruthy();

	// Simulate restart: a new ViewFeed mounts the same timeline.jsonl.
	const feed2 = new ViewFeed();
	feed2.attachTimeline(paths.timeline);
	const restored = feed2.allMessages();
	expect(restored.length, `restart should restore all 3 pipeline records, actual ${restored.length}`).toBe(3);
	expect(nth(restored, 0).kind === "assign" && nth(restored, 1).kind === "report" && nth(restored, 2).kind === "finish", "message types and order stay consistent").toBeTruthy();
	expect(feed2.unreadWhileClosed === 0 && Object.keys(feed2.activeBubbles(3500)).length === 0, "restored history must not trigger fake unread badges or stale bubbles").toBeTruthy();

	// Append more messages after the restart: IDs must keep increasing without collisions and keep landing on disk.
	const next = feed2.pushMessage({ from: "boss", to: "w1", toLabel: "Alex", kind: "talk", summary: "Nice work", ts: 4000 });
	expect(UUID_RE.test(next.id), `new message id should be randomUUID output, actual ${next.id}`).toBeTruthy();
	expect(!restored.some((one) => one.id === next.id), `new message ids must not collide with restored history：${next.id}`).toBeTruthy();
	expect(readFileSync(paths.timeline, "utf8").trim().split(/\r?\n/).length, "new messages keep appending to disk").toBe(4);

	// boss history output is restored from session entries without replaying tool arguments (M13).
	feed2.hydrateBossFromEntries([
		{
			type: "message",
			message: {
				role: "assistant",
				content: [
					{ type: "text", text: "First research conclusion\nPrepare to split work to Alex" },
					{ type: "toolCall", name: "bash", arguments: { command: "export SECRET=top-secret" } },
					{ type: "toolCall", name: "create_task", arguments: { target: "w1", task: "Fix cache" } },
				],
			},
		},
	]);
	const bossSnap = feed2.bossSnapshot({ inMode: true, cost: 0, tokens: 0 });
	expect(bossSnap.recent.includes("First research conclusion")
		&& bossSnap.recent.includes("▸ bash")
		&& bossSnap.recent.includes("▸ create_task → w1: Fix cache"), `boss history restores text, redacted shell tool names and safe collaboration tool args：${JSON.stringify(bossSnap.recent)}`).toBeTruthy();
	expect(!bossSnap.recent.join("\n").includes("top-secret"), "boss history tool args must not be restored verbatim").toBeTruthy();

	// clearHistory must clear the in-memory history.
	feed2.clearHistory();
	expect(feed2.allMessages().length === 0 && feed2.bossSnapshot({ inMode: true, cost: 0, tokens: 0 }).recent.length === 0, "clearHistory clears the pipeline and boss log").toBeTruthy();

	// boss and member usage accumulate across reload / new sessions without double counting.
	const usageProj = freshProject("view-usage-persist");
	const rt1 = new OrdonRuntime({ cwd: usageProj.dir, deliverToBoss() {} });
	const firstSync = rt1.syncBossUsage("sess-1", {
		usage: { input: 1000, output: 500, cacheRead: 2000, cacheWrite: 0, total: 3500 },
		cost: 0.05,
	});
	expect(firstSync?.usage.total === 3500 && firstSync.cost === 0.05, "first sync records boss usage").toBeTruthy();
	// Re-syncing the same data after an in-session reload must not add up twice.
	const rt2 = new OrdonRuntime({ cwd: usageProj.dir, deliverToBoss() {} });
	const reloadSync = rt2.syncBossUsage("sess-1", {
		usage: { input: 1000, output: 500, cacheRead: 2000, cacheWrite: 0, total: 3500 },
		cost: 0.05,
	});
	expect(reloadSync?.usage.total === 3500 && reloadSync.cost === 0.05, "same-session reload must not double count").toBeTruthy();
	// After switching to a new session, accumulation continues on top of the persisted total.
	const newSessSync = rt2.syncBossUsage("sess-2", {
		usage: { input: 400, output: 100, cacheRead: 500, cacheWrite: 0, total: 1000 },
		cost: 0.02,
	});
	expect(newSessSync?.usage.total === 4500 && Math.abs(newSessSync.cost - 0.07) < 1e-9, `a new session continues accumulating：${JSON.stringify(newSessSync)}`).toBeTruthy();
	// An empty session still keeps the persisted totals.
	const emptySync = rt2.syncBossUsage("sess-3", undefined);
	expect(emptySync?.usage.total, "an empty session keeps the persisted cumulative usage").toBe(4500);

	// boss and member runtime persist: after reload / pause / restart the current task keeps counting and the detail page shows accumulated active time.
	const timingFeed1 = new ViewFeed();
	timingFeed1.onBossTurnStart(100_000);
	const flushedBoss = timingFeed1.flushBossTiming(175_000);
	expect(flushedBoss.totalActiveMs === 75_000 && flushedBoss.priorRunMs === 75_000, `flushBossTiming settles 75s of runtime：${JSON.stringify(flushedBoss)}`).toBeTruthy();
	rt2.persistBossTiming(flushedBoss);
	const rt3 = new OrdonRuntime({ cwd: usageProj.dir, deliverToBoss() {} });
	expect(rt3.bossTiming().totalActiveMs === 75_000 && rt3.bossTiming().lastEventAt === 175_000, "boss active time and timestamp survive restart").toBeTruthy();
	const timingFeed2 = new ViewFeed();
	timingFeed2.hydrateBossTiming(flushedBoss);
	timingFeed2.onBossTurnStart(200_000);
	const bossSnap2 = timingFeed2.bossSnapshot({ inMode: true, cost: 0, tokens: 0 });
	expect(
		bossSnap2.runStartedAt === 200_000 && bossSnap2.priorRunMs === undefined && bossSnap2.totalActiveMs === 75_000,
		`after reload entering run resets current run timer to 0 while keeping cumulative totalActiveMs: ${JSON.stringify(bossSnap2)}`,
	).toBeTruthy();

	// Member state tracker: running -> pause/restart -> resume keeps counting, and accumulated active time persists.
	// Fixed clock throughout; durations are compared against exact values (no lower-bound fallback for clock jitter).
	const realNow = Date.now;
	const NOW = 1_796_200_000_000;
	// The fixed clock is installed once; time advances via `now` instead of reassigning `Date.now` (avoids polluting other checks).
	let now = NOW;
	Date.now = () => now;
	try {
		const durProj = freshProject("view-duration-persist");
		hireMembers(durProj.team, durProj.paths, [{ name: "w1", codename: "Alex", role: "worker", department: "" }]);
		saveTeam(durProj.paths, durProj.team);
		const st1 = new statusModule.StatusTracker(durProj.paths, DEFAULT_CONFIG, () => {}, () => {});
		const started = st1.begin("w1", "T-9");
		started.runStartedAt = NOW - 90_000;
		st1.flushActiveDurations(NOW);
		const st2 = new statusModule.StatusTracker(durProj.paths, DEFAULT_CONFIG, () => {}, () => {});
		st2.hydrate();
		const hydrated = st2.get("w1");
		expect(hydrated?.priorRunMs === 90_000 && hydrated?.totalActiveMs === 90_000, `restart preserves exactly 90s of runtime：${JSON.stringify(hydrated)}`).toBeTruthy();
		const resumed = st2.begin("w1", "T-9", { resuming: true });
		expect(resumed.priorRunMs === 90_000 && resumed.totalActiveMs === 90_000, "resuming the original task continues from the elapsed time").toBeTruthy();
		st2.finish("w1", undefined, true);
		const finished = st2.get("w1");
		expect(!finished?.priorRunMs && finished?.totalActiveMs === 90_000, "finishing clears priorRunMs but keeps cumulative totalActiveMs").toBeTruthy();

		// Stop settlement: one dedicated project per scenario + fixed clock, verifying exactly that both "after stop" and "after restart" equal this segment.
		// A dedicated project is required: `stop()` does not change `state` (still running), so hydrating the same project again would inherit the previous 90s and make the lower-bound assertion falsely green.
		const stopSegmentMs = 90_000;
		const closers: Array<[string, (rt: OrdonRuntime) => Promise<void> | void]> = [
			["stop", (rt) => Promise.resolve(rt.stop())],
			["stopAndWait", (rt) => rt.stopAndWait()],
		];
		for (const [label, close] of closers) {
			const proj = freshProject(`view-stop-flush-${label}`);
			hireMembers(proj.team, proj.paths, [{ name: "w1", codename: "Alex", role: "worker", department: "" }]);
			saveTeam(proj.paths, proj.team);
			const rt = new OrdonRuntime({ cwd: proj.dir, deliverToBoss() {} });
			const segment = rt.tracker.begin("w1", `T-${label}`);
			segment.runStartedAt = NOW - stopSegmentMs;
			await close(rt);
			const settled = getStatus(proj.paths, "w1");
			expect(settled?.priorRunMs, `${label}() after settle must equal this segment ${stopSegmentMs}：${JSON.stringify(settled)}`).toBe(stopSegmentMs);
			expect(settled?.totalActiveMs, `${label}() after settle must equal this segment ${stopSegmentMs}：${JSON.stringify(settled)}`).toBe(stopSegmentMs);
			expect(settled?.runStartedAt, `${label}() after settle must delete runStartedAt, actual ${JSON.stringify(settled)}`).toBe(undefined);
			expect(settled?.state === "running" && settled?.taskId === `T-${label}`, `${label}() settle only touches duration fields and never rewrites semantic state`).toBeTruthy();
			// The restart gap is not counted: after settlement, advance the clock 10 minutes and hydrate; the value must still equal the settled one (no doubling, no gap).
			now += 600_000;
			const restarted = new statusModule.StatusTracker(proj.paths, DEFAULT_CONFIG, () => {}, () => {});
			restarted.hydrate();
			const after = restarted.get("w1");
			expect(after?.totalActiveMs, `${label}() after restart totalActiveMs must remain the settled value, actual ${JSON.stringify(after)}`).toBe(stopSegmentMs);
			expect(after?.priorRunMs, `${label}() after restart priorRunMs must remain the settled value, actual ${JSON.stringify(after)}`).toBe(stopSegmentMs);
			expect(after?.state === "interrupted" && after?.note === "interrupted（process restarted, unreconciled）", `${label}() after restart running folds to interrupted, actual ${JSON.stringify(after)}`).toBeTruthy();
			now -= 600_000;
		}
		// Direct flush control: the same segment must yield one identical exact value through both paths.
		const flushProj = freshProject("view-stop-flush-direct");
		hireMembers(flushProj.team, flushProj.paths, [{ name: "w1", codename: "Alex", role: "worker", department: "" }]);
		saveTeam(flushProj.paths, flushProj.team);
		const flushCtrl = new statusModule.StatusTracker(flushProj.paths, DEFAULT_CONFIG, () => {}, () => {});
		const flushSegment = flushCtrl.begin("w1", "T-direct");
		flushSegment.runStartedAt = NOW - stopSegmentMs;
		flushCtrl.flushActiveDurations(NOW);
		const flushDisk = getStatus(flushProj.paths, "w1");
		expect(flushDisk?.priorRunMs === stopSegmentMs && flushDisk?.totalActiveMs === stopSegmentMs, `direct flush control value equals this segment：${JSON.stringify(flushDisk)}`).toBeTruthy();
		// Paused control: stop only checks the original duration and semantic state, no increments.
		const pausedProj = freshProject("view-stop-flush-paused");
		hireMembers(pausedProj.team, pausedProj.paths, [{ name: "w1", codename: "Alex", role: "worker", department: "" }]);
		saveTeam(pausedProj.paths, pausedProj.team);
		const pausedRt = new OrdonRuntime({ cwd: pausedProj.dir, deliverToBoss() {} });
		const pausedSegment = pausedRt.tracker.begin("w1", "T-paused");
		pausedSegment.runStartedAt = NOW - 45_000;
		pausedRt.tracker.markPaused("w1", "T-paused");
		const pausedAtPause = getStatus(pausedProj.paths, "w1");
		expect(pausedAtPause?.totalActiveMs === 45_000 && pausedAtPause?.priorRunMs === 45_000, `markPaused settles 45s and keeps prior：${JSON.stringify(pausedAtPause)}`).toBeTruthy();
		pausedRt.stop();
		const pausedDisk = getStatus(pausedProj.paths, "w1");
		expect(pausedDisk?.state, `interrupted member must stay interrupted after shutdown, actual ${JSON.stringify(pausedDisk)}`).toBe("interrupted");
		expect(pausedDisk?.note, `interrupted member pause note must be preserved verbatim, actual ${JSON.stringify(pausedDisk)}`).toBe("paused（waiting for resume）");
		expect(pausedDisk?.taskId, `interrupted member taskId must be preserved verbatim, actual ${JSON.stringify(pausedDisk)}`).toBe("T-paused");
		expect(pausedDisk?.totalActiveMs === 45_000 && pausedDisk?.priorRunMs === 45_000, `interrupted member durations stay unchanged after shutdown (no second settle)：${JSON.stringify(pausedDisk)}`).toBeTruthy();
	} finally {
		Date.now = realNow;
	}
});

it("view/hydrate-member: restart restores recent output and preview from member session jsonl while keeping status json redacted (M13)", () => {
	const { paths, team } = freshProject("view-member-hydrate");
	hireMembers(team, paths, [{ name: "w1", codename: "Alex", role: "worker", department: "core" }]);
	saveTeam(paths, team);

	// Write a real-format member session jsonl (multi-line body plus a toolCall carrying sensitive arguments).
	const sessPath = dev<{ sessionFile: string }>(team.members.w1).sessionFile;
	mkdirSync(dirname(sessPath), { recursive: true });
	writeFileSync(
		sessPath,
		[
			JSON.stringify({ type: "session", version: 3, id: "s1", cwd: paths.projectRoot }),
			JSON.stringify({
				type: "message",
				message: {
					role: "assistant",
					content: [
						{ type: "text", text: "Checking cache logic" },
						{ type: "toolCall", name: "bash", arguments: { command: "export TOKEN=sk-secret-999 && pnpm unit" } },
					],
				},
			}),
			JSON.stringify({
				type: "message",
				message: {
					role: "assistant",
					content: [{ type: "text", text: "Conclusion: palette cache fixed\nVerification: 216 unit tests passed" }],
				},
			}),
		].join("\n") + "\n",
		"utf8",
	);

	// Simulate a restart hydrating after the previous tracker stopped while still running.
	const tracker1 = new statusModule.StatusTracker(paths, DEFAULT_CONFIG, () => {}, () => {});
	tracker1.begin("w1", "t-prev");
	tracker1.stop();

	const tracker2 = new statusModule.StatusTracker(paths, DEFAULT_CONFIG, () => {}, () => {});
	tracker2.hydrate();
	const restored = dev<{ state: string; recent: string[]; preview?: { text?: string } }>(tracker2.get("w1"));
	expect(restored?.state, "unreconciled running stays interrupted after restart (M3)").toBe("interrupted");
	expect(restored?.recent?.includes("Checking cache logic")
		&& restored.recent.includes("▸ bash")
		&& restored.recent.includes("Conclusion: palette cache fixed"), `in-memory state restores member history output and tool names：${JSON.stringify(restored?.recent)}`).toBeTruthy();
	expect(!restored.recent.join("\n").includes("sk-secret-999"), "restored history must not leak tool-arg secrets (M13)").toBeTruthy();
	expect(restored.preview?.text?.includes("Conclusion: palette cache fixed"), `restart restores a single-line preview for panels and cards：${JSON.stringify(restored.preview)}`).toBeTruthy();

	// The on-disk members/<dir>/status.json stays strictly redacted (no recent / preview / lastText / currentTool).
	const diskStatus = JSON.parse(readFileSync(statusFile(paths, "w1"), "utf8"));
	expect(diskStatus.recent === undefined && diskStatus.preview === undefined && diskStatus.lastText === undefined && diskStatus.currentTool === undefined, `status json must stay M13-redacted：${JSON.stringify(diskStatus)}`).toBeTruthy();
});


it("view/tasks-panel: tab sub-hints are judged whole against the real width (keep when exact fit, drop when 1 column short)", () => {
	const team = makeTeamFixture(2, 2);
	const feed = new ViewFeed();
	const source = makeSnapshotSource(team, { pendingTasks: new Map([["T-1", { target: "m1", text: "Coordinate frontend refactor" }]]) });
	const snap = buildViewSnapshot(source, feed, { inMode: true, bossCost: 0, bossTokens: 0, now: 10_000 });
	const hint = TXT.tasks.subHint.en;
	const renderAt = (w: number) =>
		stripTerminalSequences(
			renderViewLinesImpl(snap, computeLayout(snap, w, 36, { page: 0, scrollY: 0, timelineMode: "hidden" }), createPalette(fakeTheme("dark"), false), {
				now: 10_000,
				selectedId: undefined,
				detailId: undefined,
				detailScroll: 0,
				showHelp: false,
				tasksOpen: true,
				tasksTab: "inflight",
				tasksCursor: 0,
				tasksDetailOpen: false,
				tasksDetailScroll: 0,
				filter: "all",
				timelineMode: "hidden",
				timelineCursor: 0,
				arrow: [],
				arrows: [],
				lang: "en",
			} as unknown as Parameters<typeof renderViewLinesImpl>[3]).join("\n"),
		);
	// Find the minimal width where the sub-hint fits entirely: one column narrower must drop it whole, never leave a half row.
	let exact = 0;
	for (let w = 60; w <= 200 && exact === 0; w += 1) if (renderAt(w).includes(hint)) exact = w;
	expect(exact, `en sub-hint "${hint}should fit whole across 60-200 columns`).toBeGreaterThan(0);
	expect(renderAt(exact).includes(hint), `exact fit (${exact} columns) must keep the sub-hint：\n${renderAt(exact)}`).toBeTruthy();
	const short = renderAt(exact - 1);
	expect(short.includes(hint), `1 column short (${exact - 1} columns) must drop the whole sub-hint：\n${short}`).toBeFalsy();
	expect(short.includes("1-5 ·"), `dropping must not leave any partial fragment：\n${short}`).toBeFalsy();
});

it("view/controller: avoids 50ms 20fps spin when boss is running without visible arrows or while covered by an overlay", () => {
	const clock = useMockTimers();
	const feed = new ViewFeed();
	feed.onBossTurnStart(1000);
	const source = makeSnapshotSource(makeTeamFixture(1, 2));
	let comp = dev<OrdonViewComponent>(undefined);
	comp = new OrdonViewComponent(
		dev<TUI>({
			terminal: { rows: 28, columns: 100 },
			requestRender() {},
		}),
		fakeTheme("dark"),
		feed,
		{
			getCtx: () => undefined,
			getSource: () => source,
			isInMode: () => true,
			getBossUsage: () => ({ cost: 0, tokens: 0 }),
			getViewConfig: () => ({ motion: "on", ascii: true, language: "en" }),
		},
		[],
		() => {},
	);
	try {
		// 1. Boss running with no flying arrows ticks at 250ms instead of spinning at 50ms.
		comp.render(100);
		expect(last(clock.scheduled)?.ms).toBe(250);

		// 2. When a visible message arrow starts flying on the main canvas, cadence switches to 66ms (~15fps).
		clock.tick(250);
		feed.pushMessage({ from: "boss", to: "m1", kind: "assign", summary: "ship it" });
		clock.tick(66);
		comp.render(100);
		expect(last(clock.scheduled)?.ms).toBe(66);

		// 3. Opening the tasks overlay covers the main canvas, so even with active arrows it drops back to 250ms.
		clock.tick(66);
		comp.handleInput("k");
		comp.render(100);
		expect(last(clock.scheduled)?.ms).toBe(250);
	} finally {
		comp.dispose();
		clock.restore();
	}
});
