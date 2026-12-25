import { stripTerminalSequences, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { expect, it } from "vitest";
import type { Member, MemberStatus, Team } from "../../src/team/types.js";
import { MessageAnimator } from "../../src/tui/view/animator.js";
import { ViewFeed } from "../../src/tui/view/feed.js";
import { computeLayout } from "../../src/tui/view/layout.js";
import { createPalette } from "../../src/tui/view/palette.js";
import { renderViewLines, type RenderState } from "../../src/tui/view/render.js";
import { routeMessage } from "../../src/tui/view/route.js";
import { buildViewSnapshot, type SnapshotSource } from "../../src/tui/view/snapshot.js";
import { poolTasksOf } from "../../src/tui/view/task-tree.js";
import { StewardViewComponent, type ViewHostBridge } from "../../src/tui/view/view.js";
import { dev, fakeTheme, peek, type TUI } from "./_view-helpers.js";

function makeMember(
	name: string,
	codename: string,
	role: Member["role"],
	department: string,
	extra?: { pool?: string; temporary?: boolean },
): Member {
	return {
		name,
		codename,
		role,
		department,
		hiredAt: "2026-01-01T00:00:00.000Z",
		sessionFile: `${name}.jsonl`,
		generation: 1,
		...(extra?.pool ? { pool: extra.pool } : {}),
		...(extra?.temporary ? { temporary: true } : {}),
	};
}

function makeBaseState(overrides?: Partial<RenderState>): RenderState {
	return {
		now: 100_000,
		arrows: [],
		selectedId: undefined,
		detailId: undefined,
		detailScroll: 0,
		showHelp: false,
		filter: "all",
		timelineMode: "compact",
		timelineCursor: 0,
		lang: "en",
		...overrides,
	};
}

function makePoolTeam(): Team {
	// Deliberately interleave hire order across pools and departments so snapshot must group each pool cleanly!
	return {
		version: 1,
		createdAt: "2026-01-01T00:00:00.000Z",
		root: "/tmp/pool-view-demo",
		departments: [
			{
				name: "eng",
				manager: "m1",
				members: ["m1", "e-solo", "e-fix1", "e-fix2"],
			},
		],
		pools: [
			{
				name: "audit-pool",
				role: "reviewer",
				department: "",
				members: ["aud1", "aud2"],
				temporary: true,
				createdAt: "2026-01-01T00:00:00.000Z",
			},
			{
				name: "fix-pool",
				role: "worker",
				department: "",
				members: ["fix1", "fix2"],
				createdAt: "2026-01-01T00:00:00.000Z",
			},
			{
				name: "eng-fixers",
				role: "worker",
				department: "eng",
				members: ["e-fix1", "e-fix2"],
				createdAt: "2026-01-01T00:00:00.000Z",
			},
			{
				name: "empty-pool",
				role: "explorer",
				department: "",
				members: [],
				createdAt: "2026-01-01T00:00:00.000Z",
			},
		],
		members: {
			fix1: makeMember("fix1", "Shen", "worker", "", { pool: "fix-pool" }),
			aud1: makeMember("aud1", "Lin", "reviewer", "", { pool: "audit-pool", temporary: true }),
			solo: makeMember("solo", "Solo", "worker", ""),
			"e-fix2": makeMember("e-fix2", "Yan", "worker", "eng", { pool: "eng-fixers" }),
			aud2: makeMember("aud2", "Qi", "reviewer", "", { pool: "audit-pool", temporary: true }),
			m1: makeMember("m1", "Lead", "manager", "eng"),
			"e-solo": makeMember("e-solo", "DirectEng", "worker", "eng"),
			fix2: makeMember("fix2", "Zhou", "worker", "", { pool: "fix-pool" }),
			"e-fix1": makeMember("e-fix1", "Chen", "worker", "eng", { pool: "eng-fixers" }),
		},
	};
}

function makeSource(team: Team): SnapshotSource {
	const statuses = new Map<string, MemberStatus>();
	for (const name of Object.keys(team.members)) {
		const running = name === "fix1" || name === "fix2" || name === "aud1";
		statuses.set(name, {
			name,
			state: running ? "running" : "idle",
			lastEventAt: 99_000,
			...(running ? { runStartedAt: 95_000 } : {}),
		});
	}
	return {
		cwd: "/tmp/pool-view-demo",
		team,
		pendingApproval: () => undefined,
		statuses: () => statuses,
		handoverCounts: () => new Map(),
		recalls: () => [],
		worktreeBranches: () => new Map(),
		pendingTasks: () => new Map(),
		inFlightTasks: () => [
			{
				taskId: "t-q1",
				assigner: "boss",
				assignerLabel: "boss",
				target: "fix-pool",
				targetLabel: "fix-pool",
				department: "",
				state: "queued",
				text: "Queued fix 1",
				createdAt: 98_000,
				poolName: "fix-pool",
				waitingPool: true,
			},
			{
				taskId: "t-q2",
				assigner: "boss",
				assignerLabel: "boss",
				target: "fix-pool",
				targetLabel: "fix-pool",
				department: "",
				state: "queued",
				text: "Queued fix 2",
				createdAt: 98_500,
				poolName: "fix-pool",
				waitingPool: true,
			},
		],
		reload: () => {},
	};
}

it("view/pool: groups pool members into dedicated pool columns with role/temp/queued badges, distinct hues, and arrow routing", () => {
	const team = makePoolTeam();
	const feed = new ViewFeed();
	const snap = buildViewSnapshot(makeSource(team), feed, { inMode: true, bossCost: 0, bossTokens: 0, now: 100_000, lang: "en" });

	// Column ordering: standalone direct -> boss-direct pools -> eng dept -> eng-scoped pool
	expect(snap.departments.map((d) => d.name)).toEqual([
		"",
		"pool:audit-pool",
		"pool:fix-pool",
		"pool:empty-pool",
		"eng",
		"pool:eng-fixers",
	]);

	// Standalone direct contains ONLY solo (never pool members!)
	expect(snap.departments[0]!.members.map((m) => m.name)).toEqual(["solo"]);
	// Each pool keeps its exact `pool.members` order, managerless with vacancy=false
	const auditPool = snap.departments[1]!;
	expect(auditPool.kind).toBe("pool");
	expect(auditPool.poolRole).toBe("reviewer");
	expect(auditPool.temporary).toBe(true);
	expect(auditPool.vacancy).toBe(false);
	expect(auditPool.members.map((m) => m.name)).toEqual(["aud1", "aud2"]);

	const fixPool = snap.departments[2]!;
	expect(fixPool.kind).toBe("pool");
	expect(fixPool.poolRole).toBe("worker");
	expect(fixPool.runningCount).toBe(2);
	expect(fixPool.queuedCount).toBe(2);
	expect(fixPool.members.map((m) => m.name)).toEqual(["fix1", "fix2"]);

	// Department `eng` contains ONLY manager + standalone member; `eng-fixers` sits right after `eng`
	const engDept = snap.departments[4]!;
	expect(engDept.members.map((m) => m.name)).toEqual(["m1", "e-solo"]);
	const engPool = snap.departments[5]!;
	expect(engPool.kind).toBe("pool");
	expect(engPool.parent).toBe("eng");
	expect(engPool.depth).toBe(2);
	expect(engPool.members.map((m) => m.name)).toEqual(["e-fix1", "e-fix2"]);

	// Render wide canvas covering all 6 columns side by side (Pool Hubs sit in focusOrder right before their members)
	const layout = computeLayout(snap, 200, 40, { page: 0, scrollY: 0, timelineMode: "compact", lang: "en" });
	expect(layout.focusOrder).toEqual([
		"boss",
		"solo",
		"pool:audit-pool",
		"aud1",
		"aud2",
		"pool:fix-pool",
		"fix1",
		"fix2",
		"pool:empty-pool",
		"m1",
		"e-solo",
		"pool:eng-fixers",
		"e-fix1",
		"e-fix2",
	]);

	// Routing boss -> fix1 hits the card inside fix-pool column cleanly
	const route = routeMessage(layout, "boss", "fix1");
	expect(route).toBeDefined();
	expect(route!.points.length).toBeGreaterThan(2);

	const palette = createPalette(fakeTheme("dark"), false, "en");
	const allNames = snap.departments.map((d) => d.name).filter(Boolean);
	expect(palette.deptAnsi("pool:audit-pool", allNames)).not.toBe(palette.deptAnsi("pool:fix-pool", allNames));

	const plain = stripTerminalSequences(renderViewLines(snap, layout, palette, makeBaseState()).join("\n"));
	expect(plain).toContain("⊞ audit-pool [R·temp] ●1/2");
	expect(plain).toContain("⊞ fix-pool [W] ●2/2 Q:2");
	expect(plain).toContain("⊞ empty-pool [E] 0");
	expect(plain).toContain("(empty pool)");
	expect(plain).toContain("└─ ⊞ eng-fixers [W] ↖eng 2");
	// Pool columns must NEVER display a vacancy box
	expect(plain).not.toContain("Manager seat vacant");

	// Cards of fix1 and fix2 sit in the SAME column (fix-pool), separate from aud1/aud2
	const cardOf = (id: string) => layout.cards.find((c) => c.id === id)!;
	expect(cardOf("fix1").colIndex).toBe(cardOf("fix2").colIndex);
	expect(cardOf("aud1").colIndex).toBe(cardOf("aud2").colIndex);
	expect(cardOf("fix1").colIndex).not.toBe(cardOf("aud1").colIndex);
	expect(cardOf("e-fix1").colIndex).toBe(cardOf("e-fix2").colIndex);
	expect(cardOf("e-fix1").colIndex).not.toBe(cardOf("m1").colIndex);
});

it("view/pool: omits empty Boss direct column when all direct members are in pools, and renders zh / ASCII / list / detail cleanly", () => {
	const team = makePoolTeam();
	delete team.members.solo;
	const feed = new ViewFeed();
	const snapZh = buildViewSnapshot(makeSource(team), feed, { inMode: true, bossCost: 0, bossTokens: 0, now: 100_000, lang: "zh" });

	// No standalone direct members -> no empty "" Boss direct column!
	expect(snapZh.departments[0]!.name).toBe("pool:audit-pool");

	// 1) Chinese + Unicode wide view
	const wideLayout = computeLayout(snapZh, 180, 40, { page: 0, scrollY: 0, timelineMode: "compact", lang: "zh" });
	const zhText = stripTerminalSequences(
		renderViewLines(snapZh, wideLayout, createPalette(fakeTheme("dark"), false, "zh"), makeBaseState({ lang: "zh" })).join("\n"),
	);
	expect(zhText).toContain("⊞ fix-pool [W] ●2/2 排2");
	expect(zhText).toContain("⊞ audit-pool [R·临时] ●1/2");
	expect(zhText).toContain("(空池)");

	// 2) ASCII mode replaces ⊞ with [P]
	const asciiText = stripTerminalSequences(
		renderViewLines(snapZh, wideLayout, createPalette(fakeTheme("dark"), true, "en"), makeBaseState({ lang: "en" })).join("\n"),
	);
	expect(asciiText).toContain("[P] fix-pool [W]");

	// 3) List mode (< 60 cols) shows pool tag on each pool member row
	const listLayout = computeLayout(snapZh, 55, 20, { page: 0, scrollY: 0, timelineMode: "hidden", lang: "en" });
	const listText = stripTerminalSequences(
		renderViewLines(snapZh, listLayout, createPalette(fakeTheme("dark"), false, "en"), makeBaseState({ timelineMode: "hidden" })).join("\n"),
	);
	expect(listText).toContain("[⊞ fix-pool]");
	expect(listText).toContain("[eng/⊞ eng-fixers]");

	// 4) Member detail pane header shows pool label for both direct and department-scoped pool members
	const detailDirect = stripTerminalSequences(
		renderViewLines(
			snapZh,
			wideLayout,
			createPalette(fakeTheme("dark"), false, "en"),
			makeBaseState({ detailId: "fix1" }),
		).join("\n"),
	);
	expect(detailDirect).toContain("Shen (fix1) · Worker · ⊞ fix-pool");

	const detailDept = stripTerminalSequences(
		renderViewLines(
			snapZh,
			wideLayout,
			createPalette(fakeTheme("dark"), false, "en"),
			makeBaseState({ detailId: "e-fix1" }),
		).join("\n"),
	);
	expect(detailDept).toContain("Chen (e-fix1) · Worker · eng · ⊞ eng-fixers");
});

it("view/pool: renders pool hub cards, routes two-hop dispatcher -> pool -> member cleanly, and handles off-screen pool anchors", () => {
	const team = makePoolTeam();
	const feed = new ViewFeed();
	const snap = buildViewSnapshot(makeSource(team), feed, { inMode: true, bossCost: 0, bossTokens: 0, now: 100_000, lang: "en" });
	const layout = computeLayout(snap, 200, 40, { page: 0, scrollY: 0, timelineMode: "compact", lang: "en" });

	const fixHub = layout.cards.find((c) => c.id === "pool:fix-pool");
	expect(fixHub?.isPoolHub).toBe(true);
	expect(fixHub?.rowIndex).toBe(0);
	const fix1Card = layout.cards.find((c) => c.id === "fix1")!;
	const fix2Card = layout.cards.find((c) => c.id === "fix2")!;
	expect(fix1Card.rowIndex).toBe(1);
	expect(fix2Card.rowIndex).toBe(2);

	// Hop 1: boss -> pool:fix-pool lands on the top border of the pool hub card via the bus.
	const hop1 = routeMessage(layout, "boss", "pool:fix-pool");
	expect(hop1).toBeDefined();
	expect(hop1!.entryDir).toBe("down");
	expect(hop1!.points.some((p) => p.y === layout.busY)).toBe(true);
	expect(hop1!.points[hop1!.points.length - 1]!.y).toBe(fixHub!.rect.y);

	// Hop 2a: pool:fix-pool -> fix1 (row 1) leaves from the bottom center of the pool hub and enters fix1's top border.
	const hop2a = routeMessage(layout, "pool:fix-pool", "fix1");
	expect(hop2a).toBeDefined();
	expect(hop2a!.entryDir).toBe("down");
	expect(hop2a!.points[0]).toEqual({
		x: fixHub!.rect.x + Math.floor(fixHub!.rect.w / 2),
		y: fixHub!.rect.y + fixHub!.rect.h - 1,
	});
	expect(hop2a!.points[hop2a!.points.length - 1]!.y).toBe(fix1Card.rect.y);
	expect(hop2a!.points.length).toBeGreaterThan(3);

	// Hop 2b: pool:fix-pool -> fix2 (row 2) detours via the column side corridor without crossing fix1's interior.
	const hop2b = routeMessage(layout, "pool:fix-pool", "fix2");
	expect(hop2b).toBeDefined();
	expect(hop2b!.entryDir).toBe("down");
	const isInside = (p: { x: number; y: number }, r: { x: number; y: number; w: number; h: number }) =>
		r.w >= 3 && r.h >= 3 && p.x > r.x && p.x < r.x + r.w - 1 && p.y > r.y && p.y < r.y + r.h - 1;
	for (const route of [hop1!, hop2a!, hop2b!]) {
		for (const pt of route.points) {
			expect(isInside(pt, layout.bossCard)).toBe(false);
			for (const card of layout.cards) {
				expect(isInside(pt, card.rect)).toBe(false);
			}
		}
	}

	// Manager m1 -> department-scoped pool eng-fixers routes cleanly across the bus to the pool hub.
	const mgrToPool = routeMessage(layout, "m1", "pool:eng-fixers");
	expect(mgrToPool).toBeDefined();
	expect(mgrToPool!.points.some((p) => p.y === layout.busY)).toBe(true);

	// Narrow width paginates pools onto page 2; off-screen pool anchors still route with an edge marker.
	const pagedLayout = computeLayout(snap, 90, 28, { page: 0, scrollY: 0, timelineMode: "compact", lang: "en" });
	expect(pagedLayout.totalPages).toBeGreaterThan(1);
	const offscreenPoolRoute = routeMessage(pagedLayout, "boss", "pool:eng-fixers");
	expect(offscreenPoolRoute?.offscreenEdge?.side).toBe("right");
	expect(offscreenPoolRoute?.offscreenEdge?.label).toContain("eng-fixers");

	// Compact mode also renders the pool hub queue strip cleanly without overflowing width.
	const compactLayout = computeLayout(snap, 66, 20, { page: 0, scrollY: 0, timelineMode: "compact", lang: "en" });
	const compactPlain = stripTerminalSequences(
		renderViewLines(snap, compactLayout, createPalette(fakeTheme("dark"), false, "en"), makeBaseState()).join("\n"),
	);
	expect(compactPlain).toContain("Queue");
});

it("view/pool: chains two-hop pool relay animation, holds member bubble until forwarding lands, and fans out coalesced bursts", () => {
	const team = makePoolTeam();
	const feed = new ViewFeed();
	const source = makeSource(team);
	const anim = new MessageAnimator("on");

	// Dispatch task t-relay to fix-pool immediately claimed by fix1 -> two VizEvents at the same timestamp.
	const m1 = feed.pushMessage({
		from: "boss",
		fromLabel: "boss",
		to: "pool:fix-pool",
		toLabel: "⊞ fix-pool",
		kind: "assign",
		taskId: "t-relay",
		summary: "Fix pool relay timeout",
		ts: 100_000,
	});
	const m2 = feed.pushMessage({
		from: "pool:fix-pool",
		fromLabel: "⊞ fix-pool",
		to: "fix1",
		toLabel: "Shen",
		kind: "assign",
		taskId: "t-relay",
		summary: "Fix pool relay timeout",
		ts: 100_000,
	});
	expect(anim.enqueue(m1, 100_000, 40)).toBe(0);
	const delayMs = anim.enqueue(m2, 100_000, 24);
	// pathLengthHint=40 -> flyDurationMs=1000 -> launch(220) + fly(1000) + relayPause(100) = 1320ms
	expect(delayMs).toBe(1_320);
	feed.extendBubble("fix1", m2.id, delayMs);

	const snap = buildViewSnapshot(source, feed, { inMode: true, bossCost: 0, bossTokens: 0, now: 100_500, lang: "en" });
	const layout = computeLayout(snap, 200, 40, { page: 0, scrollY: 0, timelineMode: "compact", lang: "en" });
	const palette = createPalette(fakeTheme("dark"), false, "en");

	// Mid-flight of hop 1 (t = 100_500): only boss -> pool:fix-pool is active; hop 2 is staged and suppresses fix1's bubble.
	const arrowsMid1 = anim.tick(100_500);
	expect(arrowsMid1.map((a) => `${a.msg.from}->${a.msg.to}:${a.phase}`)).toEqual(["boss->pool:fix-pool:fly"]);
	expect(anim.pendingMessages().map((m) => m.to)).toEqual(["fix1"]);
	const plainMid1 = stripTerminalSequences(
		renderViewLines(
			snap,
			layout,
			palette,
			makeBaseState({ now: 100_500, arrows: arrowsMid1, pendingMessages: anim.pendingMessages() }),
		).join("\n"),
	);
	expect(plainMid1).not.toContain("From ⊞ fix-pool");
	expect(plainMid1).not.toContain("boss·assign: Fix pool relay timeout");

	// At hop 1 arrival (t = 101_250): pool hub flashes & shows incoming bubble, while hop 2 is still staged (before +100ms beat).
	const arrowsArr1 = anim.tick(101_250);
	expect(arrowsArr1.map((a) => `${a.msg.from}->${a.msg.to}:${a.phase}`)).toEqual(["boss->pool:fix-pool:arrive"]);
	const plainArr1 = stripTerminalSequences(
		renderViewLines(
			buildViewSnapshot(source, feed, { inMode: true, bossCost: 0, bossTokens: 0, now: 101_250, lang: "en" }),
			layout,
			palette,
			makeBaseState({ now: 101_250, arrows: arrowsArr1, pendingMessages: anim.pendingMessages() }),
		).join("\n"),
	);
	expect(plainArr1).toContain("▶ boss·assign: Fix pool");
	expect(plainArr1).not.toContain("From ⊞ fix-pool");

	// At t = 101_320: hop 2 launches from pool:fix-pool with sourceGlow on the pool hub.
	const arrowsLaunch2 = anim.tick(101_320);
	const hop2Launch = arrowsLaunch2.find((a) => a.msg.from === "pool:fix-pool" && a.msg.to === "fix1");
	expect(hop2Launch?.phase).toBe("launch");
	expect(hop2Launch?.sourceGlow).toBe(true);

	// At t = 102_200 (after hop 2 launch 220 + fly 600 = 820ms): hop 2 arrives at fix1, flashing fix1 and showing its bubble!
	const arrowsArr2 = anim.tick(102_200);
	const hop2Arr = arrowsArr2.find((a) => a.msg.from === "pool:fix-pool" && a.msg.to === "fix1");
	expect(hop2Arr?.phase).toBe("arrive");
	expect(hop2Arr?.targetFlash).toBe(true);
	const plainArr2 = stripTerminalSequences(
		renderViewLines(
			buildViewSnapshot(source, feed, { inMode: true, bossCost: 0, bossTokens: 0, now: 102_200, lang: "en" }),
			layout,
			palette,
			makeBaseState({ now: 102_200, arrows: arrowsArr2, pendingMessages: anim.pendingMessages() }),
		).join("\n"),
	);
	expect(plainArr2).toContain("From ⊞ fix-pool");

	// Extended bubble keeps fix1's bubble alive beyond the original 104_800ms window (up to 106_120ms).
	expect(feed.activeBubbles(105_500).fix1).toBeDefined();

	// Burst fan-out: 3 tasks dispatched within 300ms coalesce hop 1 into x3 and fan out all 3 hop-2 arrows together on arrival.
	const burst = new MessageAnimator("on");
	for (const [idx, target] of (["fix1", "fix2", "aud1"] as const).entries()) {
		const taskId = `t-burst-${idx}`;
		const h1 = {
			id: `h1-${idx}`,
			ts: 200_000 + idx * 10,
			from: "boss",
			fromLabel: "boss",
			to: "pool:fix-pool",
			toLabel: "⊞ fix-pool",
			kind: "assign" as const,
			taskId,
			summary: `Burst ${idx}`,
		};
		const h2 = {
			id: `h2-${idx}`,
			ts: 200_000 + idx * 10,
			from: "pool:fix-pool",
			fromLabel: "⊞ fix-pool",
			to: target,
			toLabel: target,
			kind: "assign" as const,
			taskId,
			summary: `Burst ${idx}`,
		};
		expect(burst.enqueue(h1, 200_000 + idx * 10, 40)).toBe(0);
		expect(burst.enqueue(h2, 200_000 + idx * 10, 24)).toBeGreaterThan(0);
	}
	const midBurst = burst.tick(200_500);
	expect(midBurst).toHaveLength(1);
	expect(midBurst[0]!.count).toBe(3);
	expect(burst.pendingMessages()).toHaveLength(3);

	// Pause/resume freezes both the coalesced hop 1 and all 3 staged fan-out hops.
	burst.setPaused(true, 200_500);
	expect(burst.tick(210_000)).toHaveLength(1);
	expect(burst.pendingMessages()).toHaveLength(3);
	burst.setPaused(false, 210_000);

	// Advance past hop 1 arrival + relay pause (200_000 + 1320 + 9500 pause offset = 210_820) -> all 3 fan out simultaneously!
	const fanout = burst.tick(210_820);
	const forwarded = fanout.filter((a) => a.msg.from === "pool:fix-pool");
	expect(forwarded.map((a) => a.msg.to)).toEqual(["fix1", "fix2", "aud1"]);
	expect(forwarded.every((a) => a.phase === "launch")).toBe(true);

	// Reduced motion (`motion: "off"`) shows both hops immediately without staging delay.
	const staticAnim = new MessageAnimator("off");
	expect(staticAnim.enqueue(m1, 300_000, 40)).toBe(0);
	expect(staticAnim.enqueue(m2, 300_000, 24)).toBe(0);
	const staticFrame = staticAnim.tick(300_100);
	expect(staticFrame).toHaveLength(2);
	expect(staticFrame.every((a) => a.phase === "static")).toBe(true);
});

it("view/pool: clicking or Enter-ing a Pool Hub opens its task & FIFO queue list (#1, #2...) and drills into task detail", () => {
	const team = makePoolTeam();
	const feed = new ViewFeed();
	const baseSource = makeSource(team);
	const source: SnapshotSource = {
		...baseSource,
		inFlightTasks: () => [
			// Deliberately put newer queued task first to verify strict FIFO (`createdAt` ascending) ordering!
			{
				taskId: "t-q2",
				assigner: "boss",
				assignerLabel: "boss",
				target: "pool:fix-pool",
				targetLabel: "fix-pool",
				department: "",
				state: "queued",
				title: "Second queued fix",
				text: "Fix retry backoff on disconnect",
				createdAt: 92_000,
				poolName: "fix-pool",
				waitingPool: true,
				workflowId: "wf-q2",
			},
			{
				taskId: "t-q1",
				assigner: "boss",
				assignerLabel: "boss",
				target: "pool:fix-pool",
				targetLabel: "fix-pool",
				department: "",
				state: "queued",
				title: "First queued fix",
				text: "Fix null pointer in parser",
				createdAt: 90_000,
				poolName: "fix-pool",
				waitingPool: true,
				workflowId: "wf-q1",
			},
			{
				taskId: "t-active-1",
				assigner: "boss",
				assignerLabel: "boss",
				target: "fix1",
				targetLabel: "Shen",
				department: "",
				state: "active",
				title: "Active pool work",
				text: "Refactor cache eviction",
				createdAt: 85_000,
				startedAt: 86_000,
				poolName: "fix-pool",
			},
		],
		taskHistory: () => [
			{
				version: 1,
				taskId: "t-hist-1",
				assigner: "boss",
				assignerLabel: "boss",
				target: "fix2",
				targetLabel: "Zhou",
				department: "",
				title: "Completed pool fix",
				text: "Fix memory leak in buffer",
				outcome: "done",
				createdAt: 50_000,
				finishedAt: 70_000,
				durationMs: 20_000,
				closedBy: "boss",
				closedByLabel: "boss",
			},
		],
	};

	// 1) Pure FIFO ordering check: queued (#1 oldest -> #2 newer), then claimed active, then pool member history.
	const snap = buildViewSnapshot(source, feed, { inMode: true, bossCost: 0, bossTokens: 0, now: 100_000, lang: "en" });
	const poolEntries = poolTasksOf(snap, "pool:fix-pool");
	expect(poolEntries.map((e) => [e.taskId, e.queuePosition])).toEqual([
		["t-q1", 1],
		["t-q2", 2],
		["t-active-1", undefined],
		["t-hist-1", undefined],
	]);

	// 2) Full interactive click / double-click / keyboard flow in StewardViewComponent
	const tui = dev<TUI>({ terminal: { rows: 36, columns: 180 }, requestRender: () => {} });
	const bridge: ViewHostBridge = {
		getCtx: () => undefined,
		getSource: () => source,
		isInMode: () => true,
		getBossUsage: () => ({ cost: 0, tokens: 0 }),
		getViewConfig: () => ({ motion: "off", ascii: false, language: "zh" }),
	};
	const comp = new StewardViewComponent(tui, fakeTheme(), feed, bridge, [], () => {});
	const internals = peek<{
		detailId?: string;
		detailMode: string;
		detailTaskCursor: number;
		lastLayout?: ReturnType<typeof computeLayout>;
	}>(comp);
	const plain = (w = 180) => comp.render(w).map((l) => stripTerminalSequences(l)).join("\n");
	plain();

	// Single-click the `fix-pool` Pool Hub box selects it; double-click opens its task & FIFO queue list!
	const fixHub = internals.lastLayout!.cards.find((c) => c.id === "pool:fix-pool")!;
	expect(fixHub.isPoolHub).toBe(true);
	comp.handleMouse(
		dev<TuiMouseEvent>({ type: "click", button: "left", x: fixHub.rect.x + 2, y: fixHub.rect.y + 1, clickCount: 1 }),
	);
	expect(feed.prefs.selectedId).toBe("pool:fix-pool");
	expect(internals.detailId).toBeUndefined();

	// Press Enter while Pool Hub is selected -> opens pool task list directly (`detailMode = "tasks"`).
	comp.handleInput("\r");
	expect(internals.detailId).toBe("pool:fix-pool");
	expect(internals.detailMode).toBe("tasks");
	const listScreen = plain();
	expect(listScreen).toContain("⊞ fix-pool");
	expect(listScreen).toContain("排队 2");
	expect(listScreen).toContain("#1");
	expect(listScreen).toContain("First queued fix");
	expect(listScreen).toContain("#2");
	expect(listScreen).toContain("Second queued fix");
	expect(listScreen).toContain("→ Shen");
	expect(listScreen).toContain("→ Zhou");
	// Strict FIFO order on screen: #1 appears before #2, and both appear before active/history!
	expect(listScreen.indexOf("First queued fix")).toBeLessThan(listScreen.indexOf("Second queued fix"));
	expect(listScreen.indexOf("Second queued fix")).toBeLessThan(listScreen.indexOf("Active pool work"));

	// `t` inside a pool task list does NOT switch to an empty chat log!
	comp.handleInput("t");
	expect(internals.detailMode).toBe("tasks");

	// Press Enter on `#1` -> opens full task detail for `t-q1`; Esc returns to pool list; Esc again closes back to main!
	comp.handleInput("\r");
	expect(internals.detailMode).toBe("task_detail");
	expect(plain()).toContain("Fix null pointer in parser");
	comp.handleInput("\x1b");
	expect(internals.detailMode).toBe("tasks");
	expect(internals.detailId).toBe("pool:fix-pool");
	comp.handleInput("\x1b");
	expect(internals.detailId).toBeUndefined();

	// Double-click directly opens the pool task list as well.
	plain();
	comp.handleMouse(
		dev<TuiMouseEvent>({ type: "click", button: "left", x: fixHub.rect.x + 2, y: fixHub.rect.y + 1, clickCount: 2 }),
	);
	expect(internals.detailId).toBe("pool:fix-pool");
	expect(internals.detailMode).toBe("tasks");

	comp.dispose();
});

it("view/pool: selecting a Pool Hub in 'selected' timeline filter includes its pool members' upward reports", () => {
	const team = makePoolTeam();
	const feed = new ViewFeed();
	feed.setLanguage("zh");
	feed.pushMessage({
		from: "boss",
		fromLabel: "boss",
		to: "pool:fix-pool",
		toLabel: "⊞ fix-pool",
		kind: "assign",
		taskId: "t-p1",
		summary: "Fix pool bug",
		ts: 100_000,
	});
	feed.pushMessage({
		from: "fix1",
		fromLabel: "Shen",
		to: "boss",
		toLabel: "boss",
		kind: "report",
		taskId: "t-p1",
		summary: "Pool member Shen delivered fix",
		ts: 101_000,
	});
	feed.pushMessage({
		from: "aud1",
		fromLabel: "Lu",
		to: "boss",
		toLabel: "boss",
		kind: "report",
		taskId: "t-other",
		summary: "Unrelated audit pool report",
		ts: 102_000,
	});
	const snap = buildViewSnapshot(makeSource(team), feed, { inMode: true, bossCost: 0, bossTokens: 0, now: 105_000, lang: "zh" });
	const layout = computeLayout(snap, 120, 32, { page: 0, scrollY: 0, timelineMode: "expanded", lang: "zh" });
	const palette = createPalette(fakeTheme("dark"), false, "zh");
	const state: RenderState = {
		...makeBaseState(),
		now: 105_000,
		selectedId: "pool:fix-pool",
		filter: "selected",
		timelineMode: "expanded",
		timelineCursor: 0,
		arrows: [],
		lang: "zh",
	};
	const screen = renderViewLines(snap, layout, palette, state)
		.map((l) => stripTerminalSequences(l))
		.join("\n");
	const timelineIdx = screen.indexOf("时间线 [仅选中]");
	expect(timelineIdx).toBeGreaterThanOrEqual(0);
	const timelineSection = screen.slice(timelineIdx);
	expect(timelineSection, "pool-selected timeline must include pool dispatch").toContain("Fix pool bug");
	expect(timelineSection, "pool-selected timeline must include pool member Shen's upward report").toContain(
		"Pool member Shen delivered fix",
	);
	expect(timelineSection, "pool-selected timeline must exclude unrelated pool member Lu's report").not.toContain(
		"Unrelated audit pool report",
	);
});
