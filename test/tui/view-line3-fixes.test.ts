import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { stripTerminalSequences, visibleWidth, type TUI } from "@earendil-works/pi-tui";
import { createTeamDir, writeActiveTeam } from "../../src/project/paths.js";
import { DEFAULT_CONFIG } from "../../src/team/types.js";
import { ensureDirs } from "../../src/team/team.js";
import { StatusTracker } from "../../src/workflow/status.js";
import type { InFlightTaskRecord } from "../../src/workflow/task-history.js";
import { buildCostGoalRows, buildCostSnapshot, renderCostView } from "../../src/tui/cost/index.js";
import * as uiModule from "../../src/tui/ui.js";
import {
	DeliverableContentCache,
	StewardViewComponent,
	ViewFeed,
	createPalette,
	readTaskDeliverableFile,
	resolveTaskArtifactPath,
} from "../../src/tui/view/index.js";
import { freshProject } from "../helpers/fixture.js";
import { fakeTheme, makeSnapshotSource, makeTeamFixture } from "./_view-helpers.js";

it("M13: timeline persistence, reload and hydrateBossFromEntries all redact command secrets", () => {
	const { paths } = freshProject("line3-view-redaction");
	const feed = new ViewFeed();
	feed.attachTimeline(paths.timeline);
	const pushed = feed.pushMessage({
		from: "boss",
		to: "w1",
		kind: "assign",
		summary: "Deploy with --token=s3cr3tToken and export API_KEY=appKey12345",
		ts: 1000,
	});
	expect(pushed.summary, "in-memory summary must be redacted").not.toContain("s3cr3tToken");
	expect(pushed.summary, "the assignment secret must be redacted").toContain("API_KEY=[REDACTED]");
	const onDisk = readFileSync(paths.timeline, "utf8");
	expect(onDisk, "timeline.jsonl must never persist an unredacted secret").not.toContain("s3cr3tToken");
	expect(onDisk, "timeline.jsonl must store the redacted assignment").toContain("API_KEY=[REDACTED]");

	// Pre-existing unredacted records are redacted again when reloaded.
	writeFileSync(
		paths.timeline,
		`${JSON.stringify({
			id: "legacy-1",
			ts: 2000,
			from: "w1",
			fromLabel: "Alex",
			to: "boss",
			toLabel: "boss",
			kind: "report",
			summary: "ran --password=legacysecret",
		})}\n`,
		"utf8",
	);
	const reloaded = new ViewFeed();
	reloaded.attachTimeline(paths.timeline);
	expect(reloaded.allMessages().length, "the legacy record must load").toBe(1);
	expect(reloaded.allMessages()[0]?.summary ?? "", "reloaded summaries must be redacted").not.toContain("legacysecret");

	const hydrateFeed = new ViewFeed();
	hydrateFeed.hydrateBossFromEntries([
		{
			type: "message",
			message: {
				role: "assistant",
				content: [
					{ type: "text", text: "Deploy command --token=hydratesecret" },
					{ type: "toolCall", name: "create_task", arguments: { target: "w1", task: "run --password=toolsecret" } },
				],
			},
		},
	]);
	const hydrated = hydrateFeed.bossSnapshot({ inMode: true, cost: 0, tokens: 0 }).recent.join("\n");
	expect(hydrated, "hydrated boss text must be redacted").not.toContain("hydratesecret");
	expect(hydrated, "hydrated safe tool args must be redacted").not.toContain("toolsecret");
	expect(hydrated, "the redaction marker should be present").toContain("[REDACTED]");
});

it("cost view: the goal detail modal stays fully inside a narrow 20-29 column canvas", () => {
	const snapshot = buildCostSnapshot({
		members: [],
		metrics: [
			{
				version: 1,
				taskId: "t-goal",
				member: "w1",
				codename: "Alex",
				role: "worker",
				department: "core",
				status: "done",
				startedAt: 1000,
				finishedAt: 3000,
				durationMs: 2000,
				usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, total: 150 },
				cost: 0.01,
				worktree: false,
				retries: 0,
				title: "Cache refactor",
			},
		],
		traces: [],
		now: 5000,
	});
	const palette = createPalette(undefined, false);
	for (const width of [20, 24, 29]) {
		const state = {
			tab: "goals" as const,
			sortKey: "cost" as const,
			cursor: 0,
			scroll: 0,
			detailKind: "goal" as const,
			detailId: "t-goal",
			detailScroll: 0,
			showHelp: false,
		};
		const lines = renderCostView(snapshot, state, width, 20, palette, undefined, "en");
		expect(lines.length, `height stays fixed at ${width} columns`).toBe(20);
		expect(
			lines.every((line) => visibleWidth(line) === width),
			`every row must align to ${width} columns`,
		).toBe(true);
		// With a negative modal x the left border would be clipped off-canvas; it must stay on column 2.
		const plain = lines.map((line) => stripTerminalSequences(line));
		expect(
			plain.some((line) => /[│|]/.test(line[2] ?? "")),
			`the modal left border must remain visible inside the ${width}-column canvas`,
		).toBe(true);
	}
});

it("panel: the narrow boss-focus failure bar keeps the fill after the core message", () => {
	const { StewardPanel } = uiModule;
	const theme = { fg: (_c: unknown, t: string) => t } as unknown as ConstructorParameters<typeof StewardPanel>[1];
	const runtime = {
		lines: () => {
			throw new Error("broken team state");
		},
		focus: undefined,
	} as unknown as ConstructorParameters<typeof StewardPanel>[0];
	const panel = new StewardPanel(runtime, theme, () => false, () => "en");
	for (let width = 42; width <= 59; width += 1) {
		const line = panel.render(width)[0] ?? "";
		const plain = stripTerminalSequences(line);
		expect(visibleWidth(line), `failure bar must fit ${width} columns`).toBeLessThanOrEqual(width);
		if (plain.includes("team data read failed")) {
			expect(
				plain.includes("── steward · team data read failed"),
				`at ${width} columns no fill seam may sit before the core message, actual: ${JSON.stringify(plain)}`,
			).toBe(true);
		}
	}
});

it("cost goals: tasks stuck in a parentTaskId cycle are still surfaced instead of dropping their cost", () => {
	const metrics = [
		{
			version: 1 as const,
			taskId: "t-cycle-a",
			parentTaskId: "t-cycle-b",
			member: "w1",
			codename: "Alex",
			role: "worker" as const,
			department: "core",
			status: "done" as const,
			startedAt: 1000,
			finishedAt: 2000,
			durationMs: 1000,
			usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, total: 20 },
			cost: 0.5,
			worktree: false,
			retries: 0,
		},
		{
			version: 1 as const,
			taskId: "t-cycle-b",
			parentTaskId: "t-cycle-a",
			member: "w1",
			codename: "Alex",
			role: "worker" as const,
			department: "core",
			status: "done" as const,
			startedAt: 1000,
			finishedAt: 2000,
			durationMs: 1000,
			usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, total: 20 },
			cost: 0.25,
			worktree: false,
			retries: 0,
		},
	];
	const { rows, rootCount } = buildCostGoalRows({ metrics, tasks: [], taskHistory: [], now: 3000 });
	expect(rows.length, "both tasks in the cycle must be listed").toBe(2);
	expect(rootCount, "the cycle must surface exactly one fallback root").toBe(1);
	const root = rows.find((row) => row.depth === 0);
	expect(root?.treeCost ?? 0, "the root row must aggregate the whole cycle's cost").toBeCloseTo(0.75, 6);
});

it("transcript: deliverable/report paths escaping the current team root are rejected", () => {
	const { dir, paths } = freshProject("line3-artifact-containment");
	const delDir = join(paths.members, "m1", "deliverables");
	mkdirSync(delDir, { recursive: true });
	const inside = join(delDir, "t-safe.v1.md");
	writeFileSync(inside, "# Deliverable: t-safe (v1)\n\n## Summary\n\nSAFE_BODY\n", "utf8");
	const outside = join(dir, "outside-secret.md");
	writeFileSync(outside, "# Deliverable: t-out (v1)\n\n## Summary\n\nOUTSIDE_BODY\n", "utf8");
	const escapingLink = join(delDir, "t-link.v1.md");
	symlinkSync(outside, escapingLink);

	expect(
		resolveTaskArtifactPath({ deliverablePath: inside }, paths.root),
		"a path inside the team members root must resolve",
	).toBe(inside);
	expect(
		resolveTaskArtifactPath({ deliverablePath: outside }, paths.root),
		"an absolute path outside the team root must be rejected",
	).toBe(undefined);
	expect(
		resolveTaskArtifactPath({ reportPath: escapingLink }, paths.root),
		"a symlink resolving outside the team root must be rejected",
	).toBe(undefined);
	expect(
		readTaskDeliverableFile({ taskId: "t-safe", deliverablePath: inside }, dir)?.lines.join("\n") ?? "",
		"an in-team deliverable still loads",
	).toContain("SAFE_BODY");
	expect(
		readTaskDeliverableFile({ taskId: "t-out", deliverablePath: outside }, dir),
		"an outside file must never be read into the TUI",
	).toBe(undefined);
});

it("M13: boss live text deltas and tool summaries redact secrets on assembled lines and live tail", () => {
	const feed = new ViewFeed();
	// A secret split across two deltas must still be masked once the full line is assembled.
	feed.onBossTextDelta("deploy export API_KEY={{SECRET_fa");
	feed.onBossTextDelta("kh4y6k}} done\n");
	feed.onBossTextDelta("live tail --password=tailSecret777");
	const snapshot = feed.bossSnapshot({ inMode: true, cost: 0, tokens: 0 });
	const recent = snapshot.recent.join("\n");
	expect(recent, "the assembled complete line must be redacted").not.toContain("appKey12345");
	expect(recent).toContain("API_KEY=[REDACTED]");
	expect(snapshot.liveTail ?? "", "the exposed live tail must be redacted").not.toContain("tailSecret777");
	expect(snapshot.liveTail ?? "").toContain("[REDACTED]");

	feed.onBossToolStart("bash", { command: "curl --token=toolSecret888 https://example.com" });
	const afterTool = feed.bossSnapshot({ inMode: true, cost: 0, tokens: 0 });
	expect(afterTool.currentTool ?? "", "the tool summary must be redacted").not.toContain("toolSecret888");
	expect(afterTool.currentTool ?? "").toContain("[REDACTED]");
	expect(afterTool.recent.join("\n"), "the flushed live tail must be redacted").not.toContain("tailSecret777");
	expect(afterTool.recent.join("\n")).not.toContain("toolSecret888");
});

it("BUG-25: relative artifact paths are validated and opened against the same team-root base", () => {
	const { dir, paths } = freshProject("line3-artifact-relative");
	const delDir = join(paths.members, "m1", "deliverables");
	mkdirSync(delDir, { recursive: true });
	const inside = join(delDir, "t-rel.v1.md");
	writeFileSync(inside, "# Deliverable: t-rel (v1)\n\n## Summary\n\nRELATIVE_BODY\n", "utf8");
	const relativeCandidate = "members/m1/deliverables/t-rel.v1.md";
	expect(
		resolveTaskArtifactPath({ deliverablePath: relativeCandidate }, paths.root),
		"a team-root-relative path must resolve to an absolute path consistent with the containment check",
	).toBe(inside);
	expect(resolveTaskArtifactPath({ deliverablePath: "../outside.md" }, paths.root)).toBeUndefined();
	expect(
		readTaskDeliverableFile({ taskId: "t-rel", deliverablePath: relativeCandidate }, dir)?.lines.join("\n") ?? "",
		"reading a relative artifact path must use the same team-root base",
	).toContain("RELATIVE_BODY");
});

it("BUG-25: artifact lookup honors an explicit runtime teamRoot instead of drifting with active-team", () => {
	const { dir, paths } = freshProject("line3-teamroot-drift");
	const betaPaths = createTeamDir(dir, "beta");
	ensureDirs(betaPaths);
	writeActiveTeam(dir, "default");
	const delDir = join(betaPaths.members, "m1", "deliverables");
	mkdirSync(delDir, { recursive: true });
	const insideBeta = join(delDir, "t-beta.v1.md");
	writeFileSync(insideBeta, "# Deliverable: t-beta (v1)\n\n## Summary\n\nBETA_TEAM_BODY\n", "utf8");
	const task = { taskId: "t-beta", deliverablePath: insideBeta, reportPath: insideBeta };

	expect(readTaskDeliverableFile(task, dir), "without teamRoot the active-team pointer resolves to the default root").toBeUndefined();
	expect(readTaskDeliverableFile(task, dir, betaPaths.root)?.lines.join("\n") ?? "").toContain("BETA_TEAM_BODY");
	const cache = new DeliverableContentCache();
	expect(cache.read(task, dir, betaPaths.root)?.lines.join("\n") ?? "").toContain("BETA_TEAM_BODY");
	expect(cache.read(task, dir, paths.root), "a different team root must not reuse the beta cached view").toBeUndefined();

	// The view component must forward source.teamRoot all the way to the task-detail deliverable read.
	const team = makeTeamFixture(1, 1);
	const feed = new ViewFeed();
	const inFlight: InFlightTaskRecord = {
		taskId: "t-beta",
		assigner: "boss",
		assignerLabel: "boss",
		target: "m1",
		targetLabel: "Manager 1",
		department: "Frontend",
		state: "pending_review",
		text: "Read the beta deliverable",
		createdAt: 1_000,
		reportedDone: true,
		deliverableVersion: 1,
		deliverablePath: insideBeta,
		reportPath: insideBeta,
	};
	const source = {
		...makeSnapshotSource(team, {
			statuses: new Map([["m1", { name: "m1", state: "pending_review", lastEventAt: 2_000 }]]),
		}),
		cwd: dir,
		teamRoot: betaPaths.root,
		inFlightTasks: () => [inFlight],
	};
	const fakeTui = {
		terminal: { rows: 36, columns: 100 },
		requestRender: () => {},
	} as unknown as TUI;
	const comp = new StewardViewComponent(
		fakeTui,
		fakeTheme("dark"),
		feed,
		{
			getCtx: () => undefined,
			getSource: () => source,
			isInMode: () => true,
			getBossUsage: () => ({ cost: 0, tokens: 0 }),
			getViewConfig: () => ({ motion: "off", ascii: false, language: "en" }),
		},
		[],
		() => {},
	);
	try {
		const renderPlain = () => comp.render(100).map((line) => stripTerminalSequences(line)).join("\n");
		renderPlain();
		feed.prefs.selectedId = "m1";
		comp.handleInput("\r");
		comp.handleInput("t");
		comp.handleInput("\r");
		expect(renderPlain(), "the task detail must read the deliverable from the explicit teamRoot").toContain("BETA_TEAM_BODY");
	} finally {
		comp.dispose();
	}
});

it("M13: focus panel redacts streaming text, preview and current tool secrets from source and render paths", () => {
	const { paths } = freshProject("line3-focus-redaction");
	const tracker = new StatusTracker(paths, DEFAULT_CONFIG, () => {}, () => {});
	tracker.observe("w1", { kind: "text_delta", text: "deploy export API_KEY={{SECRET_fa" });
	tracker.observe("w1", { kind: "text_delta", text: "kh4y6k}} done" });
	tracker.observe("w1", { kind: "text_delta", text: "\nlive --password=focusTail999" });
	tracker.observe("w1", { kind: "tool_start", tool: "bash", args: { command: "export TOKEN={{SECRET_2o3ig3db}} && curl --token=toolSec888" } });
	const status = tracker.get("w1");
	expect(status, "precondition: the status row exists").toBeDefined();
	const serialized = JSON.stringify(status);
	expect(serialized, "in-memory focus fields must not keep the complete secret").not.toContain("appKey12345");
	expect(serialized).not.toContain("focusTail999");
	expect(serialized).not.toContain("{{SECRET_2o3ig3db}}");
	expect(serialized).not.toContain("toolSec888");
	expect(status?.preview?.text ?? "").not.toContain("appKey12345");
	expect(status?.preview?.text ?? "").toContain("[REDACTED]");

	const { StewardPanel } = uiModule;
	const theme = { fg: (_c: unknown, t: string) => t } as unknown as ConstructorParameters<typeof StewardPanel>[1];
	const row = {
		name: "w1",
		codename: "Alex",
		role: "worker",
		department: "",
		state: "running",
		currentTool: status?.currentTool,
		lastText: status?.lastText,
		recent: status?.recent,
		preview: status?.preview,
	};
	const panelOf = (target: typeof row) =>
		new StewardPanel(
			{ lines: () => [target], focus: "w1" } as unknown as ConstructorParameters<typeof StewardPanel>[0],
			theme,
			() => false,
			() => "en",
		);
	const rendered = panelOf(row).render(120).map((line) => stripTerminalSequences(line)).join("\n");
	expect(rendered).not.toContain("appKey12345");
	expect(rendered).not.toContain("focusTail999");
	expect(rendered).not.toContain("toolSec888");
	expect(rendered).toContain("[REDACTED]");

	// Render-time defense: even raw rows from another producer are redacted before focusWindow draws them.
	const rawRows = {
		...row,
		lastText: "raw tail --password=panelTail666",
		recent: ["raw line --token=panelLine555"],
	};
	const rawRendered = panelOf(rawRows).render(120).map((line) => stripTerminalSequences(line)).join("\n");
	expect(rawRendered).not.toContain("panelTail666");
	expect(rawRendered).not.toContain("panelLine555");
	expect(rawRendered).toContain("[REDACTED]");
});
