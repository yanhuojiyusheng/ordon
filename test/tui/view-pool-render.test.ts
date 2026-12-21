import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { expect, it } from "vitest";
import type { Member, MemberStatus, Team } from "../../src/team/types.js";
import { ViewFeed } from "../../src/tui/view/feed.js";
import { computeLayout } from "../../src/tui/view/layout.js";
import { createPalette } from "../../src/tui/view/palette.js";
import { renderViewLines, type RenderState } from "../../src/tui/view/render.js";
import { routeMessage } from "../../src/tui/view/route.js";
import { buildViewSnapshot, type SnapshotSource } from "../../src/tui/view/snapshot.js";
import { fakeTheme } from "./_view-helpers.js";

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

	// Render wide canvas covering all 6 columns side by side
	const layout = computeLayout(snap, 200, 40, { page: 0, scrollY: 0, timelineMode: "compact", lang: "en" });
	expect(layout.focusOrder).toEqual(["boss", "solo", "aud1", "aud2", "fix1", "fix2", "m1", "e-solo", "e-fix1", "e-fix2"]);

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
