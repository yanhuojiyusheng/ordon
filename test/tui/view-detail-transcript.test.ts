import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sliceByColumn, stripTerminalSequences, type TUI, visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, expect, it } from "vitest";
import { loadConfig } from "../../src/project/config.js";
import { memberDeliverableFile, stewardPaths } from "../../src/project/paths.js";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.js";
import {
	buildTranscriptFromEntries,
	buildViewSnapshot,
	computeLayout,
	createPalette,
	DeliverableContentCache,
	DetailTranscriptCache,
	formatToolCallArgs,
	readSessionTranscriptFile,
	renderViewLines,
	roleTasksOf,
	StewardViewComponent,
	ViewFeed,
	type RenderState,
	type TranscriptEntry,
	type ViewHostBridge,
} from "../../src/tui/view/index.js";
import { wrapLogLineDetailed } from "../../src/tui/view/render.js";
import { StewardRuntime } from "../../src/workflow/runtime.js";
import { describeTool, redactStatus, StatusTracker } from "../../src/workflow/status.js";
import type { TaskHistoryRecord, InFlightTaskRecord } from "../../src/workflow/task-history.js";
import { dev, fakeTheme, makeSnapshotSource, makeTeamFixture } from "./_view-helpers.js";

const tmpDirs: string[] = [];

afterEach(() => {
	while (tmpDirs.length > 0) {
		const dir = tmpDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

it("view/transcript: extracts inputs, full replies, full multi-line tool args, and tool results with M13 redaction and active-branch filtering", () => {
	const entries = [
		{ type: "session", version: 3, id: "sess-1", cwd: "/tmp/demo" },
		{
			type: "message",
			id: "e1",
			parentId: null,
			timestamp: 1_700_000_001_000,
			message: {
				role: "user",
				content: "[from boss]\nFix login validation and run targeted tests.\n\n[STEWARD ACTIVE team=2]\n[TEAM]\nsecret-internal-block\n[/STEWARD ACTIVE]",
			},
		},
		// Dead side branch that must be skipped because leaf `e4` descends from `e2` -> `e3` -> `e4`
		{
			type: "message",
			id: "dead1",
			parentId: "e1",
			message: { role: "assistant", content: [{ type: "text", text: "ABANDONED BRANCH TEXT" }] },
		},
		// Hidden custom message that must not clutter the transcript
		{
			type: "custom_message",
			id: "e1b",
			parentId: "e1",
			customType: "steward-staffing",
			display: false,
			content: "INTERNAL STAFFING GUIDE",
		},
		{
			type: "message",
			id: "e2",
			parentId: "e1b",
			timestamp: 1_700_000_002_000,
			message: {
				role: "assistant",
				content: [
					{
						type: "text",
						text: "I will inspect the validator first and then patch the boundary condition cleanly across both call sites.",
					},
					{
						type: "toolCall",
						id: "call-1",
						name: "edit",
						arguments: {
							path: "src/auth/login.ts",
							oldText: "if (!token) return;",
							newText: "if (!token || token.length < 8) {\n  throw new Error('invalid token');\n}",
							env: "API_KEY=sk-topSecret987654",
						},
					},
				],
			},
		},
		{
			type: "message",
			id: "e3",
			parentId: "e2",
			timestamp: 1_700_000_003_000,
			message: {
				role: "toolResult",
				toolCallId: "call-1",
				toolName: "edit",
				isError: false,
				content: [{ type: "text", text: "Edited src/auth/login.ts (+3/-1)\nBearer mySecretBearerToken999\x1b[31mred\x1b[0m" }],
			},
		},
		{
			type: "message",
			id: "e4",
			parentId: "e3",
			timestamp: 1_700_000_004_000,
			message: {
				role: "toolResult",
				toolCallId: "call-2",
				toolName: "bash",
				isError: true,
				content: [{ type: "text", text: "AssertionError: expected 200 to be 401" }],
			},
		},
	];

	const transcript = buildTranscriptFromEntries(entries);
	expect(transcript.map((item) => item.kind)).toEqual(["input", "reply", "tool_call", "tool_result", "tool_result"]);
	expect(transcript[0]!.lines.join("\n")).toContain("Fix login validation");
	expect(transcript[0]!.lines.join("\n")).not.toContain("secret-internal-block");
	expect(transcript.some((item) => item.lines.join("\n").includes("ABANDONED BRANCH TEXT"))).toBe(false);
	expect(transcript.some((item) => item.lines.join("\n").includes("INTERNAL STAFFING GUIDE"))).toBe(false);

	// Full tool arguments (multi-line, >60 chars, M13 redacted)
	const toolCall = transcript[2]!;
	expect(toolCall.label).toBe("edit");
	const joinedArgs = toolCall.lines.join("\n");
	expect(joinedArgs).toContain("path: src/auth/login.ts");
	expect(joinedArgs).toContain("throw new Error('invalid token');");
	expect(joinedArgs).not.toContain("sk-topSecret987654");
	expect(joinedArgs).toContain("API_KEY=[REDACTED]");

	// Tool results (ANSI stripped, secrets redacted, error flag preserved)
	const okResult = transcript[3]!;
	expect(okResult.label).toBe("edit");
	expect(okResult.isError).toBe(false);
	expect(okResult.lines.join("\n")).toContain("Edited src/auth/login.ts");
	expect(okResult.lines.join("\n")).not.toContain("mySecretBearerToken999");
	expect(okResult.lines.join("\n")).not.toContain("\x1b[");

	const errResult = transcript[4]!;
	expect(errResult.label).toBe("bash");
	expect(errResult.isError).toBe(true);
	expect(errResult.lines.join("\n")).toContain("AssertionError: expected 200 to be 401");
});

it("view/detail: renders wrapped inputs, replies, tool args & results without right-clipping, and toggles expansion via `e`", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-view-transcript-"));
	tmpDirs.push(dir);
	const sessionPath = join(dir, "session.jsonl");
	const longReplyTail = "UNIQUE_TAIL_MARKER_NEVER_CLIPPED_END";
	const longReply = `${"Detailed analysis sentence explaining every step of the fix cleanly. ".repeat(4)}${longReplyTail}`;
	const manyArgLines = Array.from({ length: 24 }, (_, i) => `arg_line_${i + 1}: value_${i + 1}`).join("\n");
	const manyResultLines = Array.from({ length: 26 }, (_, i) => `result_line_${i + 1}: ok`).join("\n");

	writeFileSync(
		sessionPath,
		[
			JSON.stringify({ type: "session", version: 3, id: "s1", cwd: dir }),
			JSON.stringify({
				type: "message",
				id: "m1",
				parentId: null,
				message: { role: "user", content: "[from boss]\nINPUT_TASK_MARKER_123" },
			}),
			JSON.stringify({
				type: "message",
				id: "m2",
				parentId: "m1",
				message: {
					role: "assistant",
					content: [
						{ type: "text", text: longReply },
						{ type: "toolCall", id: "tc1", name: "bash", arguments: { command: manyArgLines } },
					],
				},
			}),
			JSON.stringify({
				type: "message",
				id: "m3",
				parentId: "m2",
				message: {
					role: "toolResult",
					toolCallId: "tc1",
					toolName: "bash",
					isError: false,
					content: [{ type: "text", text: manyResultLines }],
				},
			}),
		].join("\n") + "\n",
		"utf8",
	);

	// 1) Cache hits on unchanged file and invalidates when new lines are appended
	const cache = new DetailTranscriptCache();
	const firstRead = cache.readMember(sessionPath);
	const secondRead = cache.readMember(sessionPath);
	expect(secondRead).toBe(firstRead);
	expect(firstRead).toHaveLength(4);

	// 2) Render detail pane via StewardViewComponent and verify full wrapping + `e` expand toggle + `g`/`G` navigation
	const feed = new ViewFeed();
	const baseSource = makeSnapshotSource(makeTeamFixture());
	const source = {
		...baseSource,
		memberSessionPath: (name: string) => (name === "m1" ? sessionPath : undefined),
	};
	const fakeTui = {
		terminal: { rows: 90, columns: 84 },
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
		// Select m1 and open detail pane via internal state or keyboard: Tab (boss) -> Tab (m1) -> Enter
		comp.render(84);
		feed.prefs.selectedId = "m1";
		comp.handleInput("\r");

		// Collapsed by default: input + full wrapped reply tail visible, long tool args & result folded with `press e to expand`
		const collapsedPlain = comp
			.render(84)
			.map((l) => stripTerminalSequences(l))
			.join("\n");
		expect(collapsedPlain).toContain("INPUT");
		expect(collapsedPlain).toContain("INPUT_TASK_MARKER_123");
		expect(collapsedPlain).toContain("REPLY");
		expect(collapsedPlain).toContain(longReplyTail);
		expect(collapsedPlain).toContain("TOOL bash");
		expect(collapsedPlain).toContain("RESULT bash");
		expect(collapsedPlain).toContain("press e to expand");
		expect(collapsedPlain).not.toContain("result_line_26: ok");

		// Press `e` to expand: all 24 arg lines and 26 result lines appear in full
		comp.handleInput("e");
		const expandedPlain = comp
			.render(84)
			.map((l) => stripTerminalSequences(l))
			.join("\n");
		expect(expandedPlain).not.toContain("press e to expand");
		expect(expandedPlain).toContain("arg_line_24: value_24");
		expect(expandedPlain).toContain("result_line_26: ok");

		// Append a new reply to session.jsonl: cache automatically picks it up on next render
		appendFileSync(
			sessionPath,
			`${JSON.stringify({
				type: "message",
				id: "m4",
				parentId: "m3",
				message: { role: "assistant", content: [{ type: "text", text: "APPENDED_FINAL_CONCLUSION_XYZ" }] },
			})}\n`,
			"utf8",
		);
		const afterAppend = comp
			.render(84)
			.map((l) => stripTerminalSequences(l))
			.join("\n");
		expect(afterAppend).toContain("APPENDED_FINAL_CONCLUSION_XYZ");

		// Press `g` (jump to top) then `G` (jump back to bottom)
		comp.handleInput("g");
		comp.render(84);
		comp.handleInput("G");
		const backAtBottom = comp
			.render(84)
			.map((l) => stripTerminalSequences(l))
			.join("\n");
		expect(backAtBottom).toContain("APPENDED_FINAL_CONCLUSION_XYZ");
	} finally {
		comp.dispose();
	}

	// 3) Fallback rendering without transcript still wraps long `recent` lines instead of clipping them with `…`
	const snap = buildViewSnapshot(baseSource, feed, { inMode: true, bossCost: 0, bossTokens: 0, now: 10_000 });
	const m1 = snap.departments.flatMap((d) => d.members).find((m) => m.name === "m1")!;
	m1.recent = [`${"Fallback long output line ".repeat(5)}FALLBACK_END_TOKEN`];
	const layout = computeLayout(snap, 64, 24, { page: 0, scrollY: 0, timelineMode: "compact", lang: "en" });
	const palette = createPalette(fakeTheme("dark"), false, "en");
	const fallbackText = renderViewLines(snap, layout, palette, {
		now: 10_000,
		selectedId: "m1",
		detailId: "m1",
		detailScroll: 0,
		showHelp: false,
		filter: "all",
		timelineMode: "compact",
		timelineCursor: 0,
		arrows: [],
		lang: "en",
	} satisfies RenderState)
		.map((l) => stripTerminalSequences(l))
		.join("\n");
	expect(fallbackText).toContain("FALLBACK_END_TOKEN");
});

it("describeTool & formatToolCallArgs: summarize deliver/note/dept accurately and preserve structured args", () => {
	expect(describeTool("deliver", { taskId: "t-123", summary: "Fixed auth bug" })).toBe("deliver t-123: Fixed auth bug");
	expect(describeTool("note", { target: "w1", taskId: "t-123", text: "Keep API backward compatible" })).toBe(
		"note → w1 (t-123): Keep API backward compatible",
	);
	expect(describeTool("dept", { action: "create", name: "eng", manager: "m1" })).toBe("dept create eng (m1)");

	const formatted = formatToolCallArgs({
		taskId: "t-123",
		summary: "All tests pass",
		changes: "src/a.ts:10\nsrc/b.ts:20",
	});
	expect(formatted).toEqual([
		"taskId: t-123",
		"summary: All tests pass",
		"changes:",
		"  src/a.ts:10",
		"  src/b.ts:20",
	]);
});

it("view/role-tasks & deliverables: role detail `t` lists tasks one-by-one and opens full task + deliverable details; `k` task tree detail also shows concrete on-disk deliverables", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-view-role-tasks-"));
	tmpDirs.push(dir);
	const paths = stewardPaths(dir);
	ensureDirs(paths);

	// Seed two deliverable versions (v1 + v2) for a delivered in-flight task, and one v1 deliverable for a closed history task
	const delDir = join(paths.members, "m1", "deliverables");
	mkdirSync(delDir, { recursive: true });
	const v1Path = memberDeliverableFile(paths, "m1", "t-live-1", 1, 1);
	const v2Path = memberDeliverableFile(paths, "m1", "t-live-1", 2, 1);
	writeFileSync(v1Path, "# Deliverable: t-live-1 (v1)\n\n## Summary\n\nInitial draft.\n", "utf8");
	writeFileSync(
		v2Path,
		[
			"# Deliverable: t-live-1 (v2)",
			"",
			"- Task: t-live-1 (Refactor auth)",
			"- Version: v2 (supersedes v1)",
			"",
			"## Summary",
			"",
			"Implemented full OAuth refresh rotation and passed all unit tests.",
			"",
			"## Verification",
			"",
			"API_KEY=sk-secret999888 pnpm unit test/auth.test.ts (12 passed)",
			"",
			"## Changes",
			"",
			"Updated src/auth/refresh.ts and added LIVE_DELIVERABLE_CONCRETE_LINE.",
		].join("\n"),
		"utf8",
	);

	const histPath = memberDeliverableFile(paths, "m1", "t-hist-1", 1, 1);
	writeFileSync(
		histPath,
		[
			"# Deliverable: t-hist-1 (v1)",
			"",
			"## Summary",
			"",
			"Fixed cache invalidation bug on reconnect.",
			"",
			"## Changes",
			"",
			"Patched src/cache/store.ts with HIST_DELIVERABLE_CONCRETE_LINE.",
		].join("\n"),
		"utf8",
	);

	// 1) DeliverableContentCache hits on unchanged file and invalidates when rewritten
	const delCache = new DeliverableContentCache();
	const firstDel = delCache.read({ taskId: "t-live-1", deliverablePath: v2Path, deliverableVersion: 2 }, dir);
	const secondDel = delCache.read({ taskId: "t-live-1", deliverablePath: v2Path, deliverableVersion: 2 }, dir);
	expect(secondDel).toBe(firstDel);
	expect(firstDel?.version).toBe(2);
	expect(firstDel?.versions).toEqual([1, 2]);
	expect(firstDel?.lines.join("\n")).toContain("LIVE_DELIVERABLE_CONCRETE_LINE");
	expect(firstDel?.lines.join("\n")).not.toContain("sk-secret999888");
	expect(firstDel?.lines.join("\n")).toContain("API_KEY=[REDACTED]");

	const liveTask: InFlightTaskRecord = {
		taskId: "t-live-1",
		assigner: "boss",
		assignerLabel: "boss",
		target: "m1",
		targetLabel: "Manager 1",
		department: "Frontend",
		state: "pending_review",
		title: "Refactor auth",
		text: "Refactor OAuth token refresh flow and verify edge cases.",
		createdAt: 10_000,
		startedAt: 10_100,
		reportedDone: true,
		deliverableVersion: 2,
		deliverablePath: v2Path,
		reportPath: v2Path,
		plan: {
			steps: [
				{ title: "Audit token lifecycle", status: "done" },
				{ title: "Patch refresh rotation", status: "done" },
			],
			updatedAt: 10_500,
			revision: 2,
		},
	};
	const histTask: TaskHistoryRecord = {
		version: 1,
		taskId: "t-hist-1",
		assigner: "boss",
		assignerLabel: "boss",
		target: "m1",
		targetLabel: "Manager 1",
		department: "Frontend",
		title: "Fix cache bug",
		text: "Fix stale cache read after reconnect.",
		outcome: "done",
		createdAt: 5_000,
		finishedAt: 8_000,
		durationMs: 3_000,
		closedBy: "boss",
		closedByLabel: "boss",
		deliverableVersion: 1,
		deliverablePath: histPath,
		reportPath: histPath,
		plan: {
			steps: [
				{ title: "Reproduce reconnect drift", status: "done" },
				{ title: "Clear cache on reconnect", status: "done" },
			],
			updatedAt: 7_500,
			revision: 2,
		},
		summary: "Closed after verification.",
	};

	const team = makeTeamFixture(2, 2);
	const feed = new ViewFeed();
	const source = {
		...makeSnapshotSource(team),
		cwd: dir,
		inFlightTasks: () => [liveTask],
		taskHistory: () => [histTask],
	};

	// Verify `roleTasksOf` ordering: in-flight first, then history newest-first
	const snap = buildViewSnapshot(source, feed, { inMode: true, bossCost: 0, bossTokens: 0, now: 12_000 });
	const m1Tasks = roleTasksOf(snap, "m1");
	expect(m1Tasks.map((t) => `${t.kind}:${t.taskId}`)).toEqual(["inflight:t-live-1", "history:t-hist-1"]);

	const fakeTui = {
		terminal: { rows: 42, columns: 100 },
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
		const renderPlain = () =>
			comp
				.render(100)
				.map((l) => stripTerminalSequences(l))
				.join("\n");

		// 2) Open m1 detail (`Enter`) -> press `t` to open m1's role task list (rendered one task per block)
		renderPlain();
		feed.prefs.selectedId = "m1";
		comp.handleInput("\r");
		const logView = renderPlain();
		expect(logView).toContain("t tasks(2)");

		comp.handleInput("t");
		const roleTaskListView = renderPlain();
		expect(roleTaskListView).toContain("Tasks (2)");
		expect(roleTaskListView).toContain("Refactor auth (t-live-1)");
		expect(roleTaskListView).toContain("Fix cache bug (t-hist-1)");
		expect(roleTaskListView).toContain("v2");

		// Press `Enter` on first task (`t-live-1`): shows full task contract, plan, version range [v1,v2], and concrete v2 deliverable content
		comp.handleInput("\r");
		const liveDetailView = renderPlain();
		expect(liveDetailView).toContain("Refactor OAuth token refresh flow");
		expect(liveDetailView).toContain("Deliverable v2");
		expect(liveDetailView).toContain("[v1,v2]");
		expect(liveDetailView).toContain("LIVE_DELIVERABLE_CONCRETE_LINE");
		expect(liveDetailView).not.toContain("sk-secret999888");
		expect(liveDetailView).toContain("API_KEY=[REDACTED]");

		// Press `Esc` -> back to role task list -> press `↓` -> `Enter` on history task (`t-hist-1`): shows archived plan + concrete v1 deliverable
		comp.handleInput("\x1b");
		expect(renderPlain()).toContain("Tasks (2)");
		comp.handleInput("\x1b[B"); // Down arrow
		comp.handleInput("\r");
		const histDetailView = renderPlain();
		expect(histDetailView).toContain("Fix stale cache read after reconnect.");
		expect(histDetailView).toContain("Reproduce reconnect drift");
		expect(histDetailView).toContain("Deliverable v1");
		expect(histDetailView).toContain("HIST_DELIVERABLE_CONCRETE_LINE");

		// Step back cleanly: task_detail -> tasks -> log -> main
		comp.handleInput("\x1b"); // -> tasks
		expect(renderPlain()).toContain("Tasks (2)");
		comp.handleInput("\x1b"); // -> log
		expect(renderPlain()).toContain("t tasks(2)");
		comp.handleInput("\x1b"); // -> main
		expect(renderPlain()).toContain("k tasks(1)");

		// 3) Global `k` Task Tree panel: `[1] Tasks` -> Enter shows concrete deliverable; `[4] History` -> Enter shows concrete deliverable
		comp.handleInput("k");
		renderPlain();
		comp.handleInput("\r");
		const treeLiveDetail = renderPlain();
		expect(treeLiveDetail).toContain("Deliverable v2");
		expect(treeLiveDetail).toContain("LIVE_DELIVERABLE_CONCRETE_LINE");

		comp.handleInput("\x1b"); // back to task tree list
		comp.handleInput("4"); // switch to [4] History
		renderPlain();
		comp.handleInput("\r");
		const treeHistDetail = renderPlain();
		expect(treeHistDetail).toContain("Deliverable v1");
		expect(treeHistDetail).toContain("HIST_DELIVERABLE_CONCRETE_LINE");
	} finally {
		comp.dispose();
	}

	// 4) Runtime `inFlightTasks()` propagates `deliverableVersion` and `deliverablePath` after `deliverDeliverable`
	const rtDir = mkdtempSync(join(tmpdir(), "steward-rt-inflight-deliv-"));
	tmpDirs.push(rtDir);
	const rtPaths = stewardPaths(rtDir);
	ensureDirs(rtPaths);
	const rtTeam = loadTeam(rtPaths);
	hireMembers(rtTeam, rtPaths, [{ name: "w1", codename: "Lin", role: "worker", department: "" }]);
	saveTeam(rtPaths, rtTeam);

	const rt = new StewardRuntime({
		cwd: rtDir,
		sessionId: "sess-inflight-deliv",
		idleCoalesceMs: 0,
		deliverToBoss: () => {},
	});
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.runTask = async () => ({ status: "done", text: "ok" });
	try {
		rt.start();
		const created = await rt.createTask("w1", "Ship deliverable in view");
		await rt.settlePending(3000);
		const w1 = loadTeam(rtPaths).members.w1!;
		(rt as unknown as { delivery: { deliverDeliverable: (m: typeof w1, ev: unknown) => void } }).delivery.deliverDeliverable(w1, {
			kind: "deliver",
			generation: 1,
			taskId: created.taskId,
			fields: { summary: "Deliverable ready for inspection." },
			body: "## Summary\n\nDeliverable ready for inspection.",
			expectedVersion: 1,
		});
		const inFlight = rt.inFlightTasks().find((t) => t.taskId === created.taskId);
		expect(inFlight?.deliverableVersion).toBe(1);
		expect(inFlight?.deliverablePath).toBe(memberDeliverableFile(rtPaths, "w1", created.taskId, 1, 1));
	} finally {
		await rt.stopAndWait();
	}
});

it("view/regressions: preserves explorer transcript across resetLeaf, recovers oversized trailing JSONL lines, prefers newer rework fallback report over stale v1, and redacts live/task secrets", () => {
	// 1) Explorer `resetLeaf()` (`parentId: null` with `steward-explorer-seed` or `steward-explorer-reset`) keeps the completed task's branch visible
	const explorerEntriesWithSeed = [
		{ type: "session", version: 3, id: "s-exp", cwd: "/tmp/exp" },
		{
			type: "message",
			id: "t1",
			parentId: null,
			message: { role: "user", content: "[from boss]\nAudit lock ordering in src/project/lock.ts" },
		},
		{
			type: "message",
			id: "dead-side",
			parentId: "t1",
			message: { role: "assistant", content: [{ type: "text", text: "DEAD_EXPLORER_SIDE_BRANCH" }] },
		},
		{
			type: "message",
			id: "t2",
			parentId: "t1",
			message: {
				role: "assistant",
				content: [
					{ type: "toolCall", id: "c1", name: "read", arguments: { path: "src/project/lock.ts" } },
				],
			},
		},
		{
			type: "message",
			id: "t3",
			parentId: "t2",
			message: {
				role: "toolResult",
				toolCallId: "c1",
				toolName: "read",
				isError: false,
				content: [{ type: "text", text: "withStateLock implementation verified" }],
			},
		},
		{
			type: "message",
			id: "t4",
			parentId: "t3",
			message: { role: "assistant", content: [{ type: "text", text: "EXPLORER_FINAL_VERDICT_VISIBLE" }] },
		},
		{
			type: "custom_message",
			id: "seed-root",
			parentId: null,
			customType: "steward-explorer-seed",
			display: true,
			content: "[steward explorer project map]\nsrc/project/lock.ts",
		},
	];
	const afterSeedReset = buildTranscriptFromEntries(explorerEntriesWithSeed);
	expect(afterSeedReset.map((e) => e.kind)).toEqual(["input", "tool_call", "tool_result", "reply", "system"]);
	expect(afterSeedReset.some((e) => e.lines.join("\n").includes("EXPLORER_FINAL_VERDICT_VISIBLE"))).toBe(true);
	expect(afterSeedReset.some((e) => e.lines.join("\n").includes("DEAD_EXPLORER_SIDE_BRANCH"))).toBe(false);

	const explorerEntriesEmptyReset = [
		...explorerEntriesWithSeed.slice(0, -1),
		{
			type: "custom",
			id: "empty-reset-root",
			parentId: null,
			customType: "steward-explorer-reset",
			data: { reason: "empty" },
		},
	];
	const afterEmptyReset = buildTranscriptFromEntries(explorerEntriesEmptyReset);
	expect(afterEmptyReset.some((e) => e.lines.join("\n").includes("EXPLORER_FINAL_VERDICT_VISIBLE"))).toBe(true);
	expect(afterEmptyReset.at(-1)).toMatchObject({ kind: "system", label: "context-reset" });

	// 2) Oversized trailing JSONL line exceeding initial `maxBytes` expands window instead of returning empty transcript
	const dir = mkdtempSync(join(tmpdir(), "steward-view-oversized-"));
	tmpDirs.push(dir);
	const bigSession = join(dir, "session.jsonl");
	const hugeOutput = `START_HUGE_RESULT_${"x".repeat(12_000)}_END`;
	writeFileSync(
		bigSession,
		[
			JSON.stringify({ type: "session", version: 3, id: "s-big", cwd: dir }),
			JSON.stringify({ type: "message", id: "b1", parentId: null, message: { role: "user", content: "Read big fixture" } }),
			JSON.stringify({
				type: "message",
				id: "b2",
				parentId: "b1",
				message: {
					role: "toolResult",
					toolCallId: "cb1",
					toolName: "read",
					isError: false,
					content: [{ type: "text", text: hugeOutput }],
				},
			}),
		].join("\n") + "\n",
		"utf8",
	);
	const recovered = readSessionTranscriptFile(bigSession, 4096);
	expect(recovered.length).toBeGreaterThanOrEqual(1);
	expect(recovered.some((e) => e.lines.join("\n").includes("START_HUGE_RESULT_"))).toBe(true);

	// 3) Rework fallback `<taskId>.md` newer than stale `.v1.md` wins in DeliverableContentCache, and file removal evicts cacheKey
	const paths3 = stewardPaths(dir);
	ensureDirs(paths3);
	const delDir3 = join(paths3.members, "m1", "deliverables");
	mkdirSync(delDir3, { recursive: true });
	const staleV1 = join(delDir3, "t-rw.v1.md");
	const newerFallback = join(delDir3, "t-rw.md");
	writeFileSync(staleV1, "# Deliverable: t-rw (v1)\n\n## Summary\n\nSTALE_V1_BODY\n", "utf8");
	writeFileSync(newerFallback, "# t-rw\n\n- status: failed\n\n## Result\n\nNEWER_REWORK_FALLBACK_BODY\n", "utf8");
	const past = new Date(Date.now() - 10_000);
	const present = new Date();
	utimesSync(staleV1, past, past);
	utimesSync(newerFallback, present, present);

	const delCache = new DeliverableContentCache();
	const picked = delCache.read(
		{ taskId: "t-rw", deliverableVersion: 1, deliverablePath: staleV1, reportPath: newerFallback },
		dir,
	);
	expect(picked?.isDeliverable).toBe(false);
	expect(picked?.path).toBe(newerFallback);
	expect(picked?.lines.join("\n")).toContain("NEWER_REWORK_FALLBACK_BODY");

	rmSync(newerFallback, { force: true });
	rmSync(staleV1, { force: true });
	expect(delCache.read({ taskId: "t-rw", deliverablePath: staleV1, reportPath: newerFallback }, dir)).toBeUndefined();

	// 4) M13 redaction on task contract text & live streaming tail, single `t` row in help overlay, and `t` toggle from `task_detail`
	const team = makeTeamFixture(1, 1);
	const feed = new ViewFeed();
	const secretTask: InFlightTaskRecord = {
		taskId: "t-sec",
		assigner: "boss",
		assignerLabel: "boss",
		target: "m1",
		targetLabel: "Manager 1",
		department: "Frontend",
		state: "running" as InFlightTaskRecord["state"],
		title: "Verify token",
		text: "Run check with API_KEY=sk-taskBodySecret777888",
		createdAt: 1000,
	};
	const source = {
		...makeSnapshotSource(team, {
			statuses: new Map([
				[
					"m1",
					{
						name: "m1",
						state: "running",
						lastEventAt: 2000,
						lastText: "Streaming Bearer liveStreamSecret555666",
					},
				],
			]),
		}),
		cwd: dir,
		inFlightTasks: () => [secretTask],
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
		const renderPlain = () =>
			comp
				.render(100)
				.map((l) => stripTerminalSequences(l))
				.join("\n");

		// Help overlay lists `t` only once
		renderPlain();
		comp.handleInput("h");
		const helpLines = comp.render(100).map((l) => stripTerminalSequences(l));
		const tShortcutRows = helpLines.filter((l) => /│\s+t\s{2,}/.test(l));
		expect(tShortcutRows).toHaveLength(1);
		comp.handleInput("h"); // close help

		// Open m1 detail: liveText secret is redacted
		feed.prefs.selectedId = "m1";
		comp.handleInput("\r");
		const detailLog = renderPlain();
		expect(detailLog).not.toContain("liveStreamSecret555666");

		// Press `t` -> tasks list -> `Enter` -> task_detail: contract secret is redacted, and pressing `t` returns to log view
		comp.handleInput("t");
		expect(renderPlain()).not.toContain("sk-taskBodySecret777888");
		comp.handleInput("\r");
		const taskDetail = renderPlain();
		expect(taskDetail).not.toContain("sk-taskBodySecret777888");
		expect(taskDetail).toContain("API_KEY=[REDACTED]");

		comp.handleInput("t");
		expect(renderPlain()).toContain("t tasks(1)");
	} finally {
		comp.dispose();
	}
});

it("view/detail: dedupes multi-line live streaming text once and reports the exact hidden row count for long folded blocks", () => {
	const team = makeTeamFixture(1, 1);
	const feed = new ViewFeed();
	const palette = createPalette(fakeTheme("dark"), false, "en");
	const renderDetailWith = (liveText: string, transcript: TranscriptEntry[]): string => {
		const source = makeSnapshotSource(team, {
			statuses: new Map([["m1", { name: "m1", state: "running", lastEventAt: 2_000, lastText: liveText }]]),
		});
		const snap = buildViewSnapshot(source, feed, { inMode: true, bossCost: 0, bossTokens: 0, now: 10_000 });
		const layout = computeLayout(snap, 84, 90, { page: 0, scrollY: 0, timelineMode: "compact", lang: "en" });
		return renderViewLines(snap, layout, palette, {
			now: 10_000,
			selectedId: "m1",
			detailId: "m1",
			detailScroll: 0,
			detailTranscript: transcript,
			showHelp: false,
			filter: "all",
			timelineMode: "compact",
			timelineCursor: 0,
			arrows: [],
			lang: "en",
		} satisfies RenderState)
			.map((l) => stripTerminalSequences(l))
			.join("\n");
	};
	const occurrences = (text: string, needle: string): number => text.split(needle).length - 1;

	// 1) The live tail is a single line by construction (feed.ts onBossTextDelta keeps only the last partial line), so
	// the reachable echo cases are an exact final line and a streamed suffix of it.
	const exactEcho = renderDetailWith("STREAM_ECHO_LINE_GAMMA", [
		{ kind: "reply", label: "live", lines: ["STREAM_ECHO_LINE_GAMMA"] },
	]);
	expect(occurrences(exactEcho, "STREAM_ECHO_LINE_GAMMA")).toBe(1);

	// A partially streamed single line that is a suffix of the persisted reply line is still deduped.
	const partial = renderDetailWith("STREAM_TAIL_ONLY", [
		{ kind: "reply", label: "live", lines: ["persisted prefix STREAM_TAIL_ONLY"] },
	]);
	expect(occurrences(partial, "STREAM_TAIL_ONLY")).toBe(1);

	// A previous reply that happens to equal the live text must NOT be deduped: only the newest reply is an echo candidate.
	const staleReply = renderDetailWith("EARLIER_REPLY_BODY", [
		{ kind: "reply", label: "live", lines: ["EARLIER_REPLY_BODY"] },
		{ kind: "reply", label: "live", lines: ["LATER_UNRELATED_BODY"] },
	]);
	expect(occurrences(staleReply, "EARLIER_REPLY_BODY")).toBe(2);
	expect(occurrences(staleReply, "LATER_UNRELATED_BODY")).toBe(1);

	// Live text that only matches a non-final line of the last reply is not an echo either.
	const midLineMatch = renderDetailWith("LIVE_IN_MIDDLE", [
		{ kind: "reply", label: "live", lines: ["alpha LIVE_IN_MIDDLE", "omega"] },
	]);
	expect(occurrences(midLineMatch, "LIVE_IN_MIDDLE")).toBe(2);

	// A newest reply that exactly equals the live text IS the echo source: the streaming line is intentionally not counted
	// twice (one occurrence), while the older reply above stays intact and a differing live text is still appended.
	const staleLast = renderDetailWith("LAST_REPLY_ECHO_BODY", [
		{ kind: "reply", label: "live", lines: ["OLDER_REPLY_BODY"] },
		{ kind: "reply", label: "live", lines: ["LAST_REPLY_ECHO_BODY"] },
	]);
	expect(occurrences(staleLast, "OLDER_REPLY_BODY")).toBe(1);
	expect(staleLast.split("LAST_REPLY_ECHO_BODY").length - 1, "echo of the newest reply renders once").toBe(1);

	// 2) A folded tool result longer than the old 200-row store cap reports the true remaining line count.
	const longResultLines = Array.from({ length: 400 }, (_, i) => `fold_line_${i + 1}`);
	const longResult = renderDetailWith("", [{ kind: "tool_result", label: "bash", isError: false, lines: longResultLines }]);
	expect(longResult).toContain("(+386 lines");
	expect(longResult).not.toContain("(+186 lines");

	// 3) Wrapped rows count toward the hidden total: one 24k-char token wraps to many rows and must not be capped at 200.
	const source = makeSnapshotSource(team, { statuses: new Map() });
	const snap = buildViewSnapshot(source, feed, { inMode: true, bossCost: 0, bossTokens: 0, now: 10_000 });
	const layout = computeLayout(snap, 84, 90, { page: 0, scrollY: 0, timelineMode: "compact", lang: "en" });
	const contentW = layout.deptArea.w - 4 - 2;
	const tokenChars = 24_000;
	const wrappedResult = renderViewLines(snap, layout, palette, {
		now: 10_000,
		selectedId: "m1",
		detailId: "m1",
		detailScroll: 0,
		detailTranscript: [{ kind: "tool_result", label: "bash", isError: false, lines: ["x".repeat(tokenChars)] }],
		showHelp: false,
		filter: "all",
		timelineMode: "compact",
		timelineCursor: 0,
		arrows: [],
		lang: "en",
	} satisfies RenderState)
		.map((l) => stripTerminalSequences(l))
		.join("\n");
	expect(wrappedResult).toContain(`(+${Math.ceil(tokenChars / contentW) - 14} lines`);

	// 4) Performance boundary: 20 max-size folded blocks (~480k chars) and a single 160-block selection must render within a
	// frame budget now that counting rows is single-pass (previously each loop rescanned the remainder with visibleWidth).
	// A single timing sample is noisy under full-suite host contention (scheduler preemption or a GC pause). Take the median
	// of 3 identical renders instead of the best sample: a transient spike cannot fail a healthy run, while a real
	// regression that slows most samples still fails the calibrated frame budget. If the first two samples agree (both pass
	// or both fail), the median is already decided, so skip the third render.
	//
	// Host contention also inflates *every* sample (observed 127ms -> 419ms on the CJK 80-block case during a full-suite
	// run), so fixed absolute budgets alone still flake when other processes saturate the CPU. Self-calibrate instead:
	// before each budgeted measurement, time a short fixed CPU workload built from the same terminal-width primitives the
	// wrapper uses (mixed ASCII/CJK/ANSI lines through visibleWidth/sliceByColumn/stripTerminalSequences). The lines are
	// regenerated with a unique salt and exceed pi-tui's 512-entry width cache, so every call does real work; the median
	// of 3 passes divided by CALIBRATION_REFERENCE_MS (the idle dev-host time for this fixed workload) is the current
	// machine/load slowdown factor. Budgets are scaled by that factor, clamped to [1, 5]: a faster/idler host never
	// tightens the original budgets, and the cap keeps a stalled calibration sample from loosening the guard past
	// usefulness. Regression sensitivity survives because a real O(n²) walk slows the render path by ~7-10x on top of
	// any host load, which scales the calibrated budget proportionally too.
	const PERF_SAMPLES = 3;
	const CALIBRATION_PASSES = 3;
	const CALIBRATION_LINES = 600;
	const CALIBRATION_REFERENCE_MS = 4;
	const MAX_SLOWDOWN = 5;
	const median = (values: number[]): number => {
		const sorted = [...values].sort((a, b) => a - b);
		const mid = Math.floor(sorted.length / 2);
		return sorted.length % 2 === 0 ? (sorted[mid - 1]! + sorted[mid]!) / 2 : sorted[mid]!;
	};
	let calibrationSalt = 0;
	const calibrationPassMs = (): number => {
		const base = calibrationSalt++;
		const lines = Array.from(
			{ length: CALIBRATION_LINES },
			(_, i) => `the quick brown fox \u5b57 jumps over the lazy dog \u001b[31mred\u001b[0m ${base}-${i}`,
		);
		const startedAt = performance.now();
		let sink = 0;
		for (const line of lines) {
			sink += visibleWidth(line) + sliceByColumn(line, 3, 40).length + stripTerminalSequences(line).length;
		}
		if (sink < 0) throw new Error("unreachable");
		return performance.now() - startedAt;
	};
	// One untimed pass warms the JIT for the calibration primitives before the first measured pass.
	calibrationPassMs();
	const calibrationSlowdown = (): number => {
		const samples: number[] = [];
		for (let pass = 0; pass < CALIBRATION_PASSES; pass++) samples.push(calibrationPassMs());
		const slowdown = median(samples) / CALIBRATION_REFERENCE_MS;
		return Math.min(MAX_SLOWDOWN, Math.max(1, slowdown));
	};
	const measure = (
		blocks: number,
		line: string,
		baseLimitMs: number,
	): { elapsedMs: number; limitMs: number; slowdown: number; out: string; samples: number } => {
		const slowdown = calibrationSlowdown();
		const limitMs = baseLimitMs * slowdown;
		const transcript: TranscriptEntry[] = Array.from({ length: blocks }, (_, i) => ({
			kind: "tool_result",
			label: `bash-${i}`,
			isError: false,
			lines: [line],
		}));
		const elapsed: number[] = [];
		let out = "";
		for (let sample = 0; sample < PERF_SAMPLES; sample++) {
			const startedAt = performance.now();
			const rendered = renderViewLines(snap, layout, palette, {
				now: 10_000,
				selectedId: "m1",
				detailId: "m1",
				detailScroll: 0,
				detailTranscript: transcript,
				showHelp: false,
				filter: "all",
				timelineMode: "compact",
				timelineCursor: 0,
				arrows: [],
				lang: "en",
			} satisfies RenderState)
				.map((l) => stripTerminalSequences(l))
				.join("\n");
			elapsed.push(performance.now() - startedAt);
			if (sample === 0) out = rendered;
			if (elapsed.length === 2 && (elapsed[0]! < limitMs) === (elapsed[1]! < limitMs)) break;
		}
		return { elapsedMs: median(elapsed), limitMs, slowdown, out, samples: elapsed.length };
	};
	const describeTiming = (label: string, result: { elapsedMs: number; limitMs: number; slowdown: number; samples: number }): string =>
		`${label} folded render median of ${result.samples} took ${Math.round(result.elapsedMs)}ms (budget ${Math.round(result.limitMs)}ms, calibration ${result.slowdown.toFixed(2)}x)`;
	const perf20 = measure(20, "y".repeat(tokenChars), 50);
	expect(perf20.out).toContain("press e to expand");
	// Base 50ms budget: measured 3ms on the dev host after the single-pass ASCII walk, and still catches an O(n²) relapse.
	expect(perf20.elapsedMs, describeTiming("20×24k ASCII", perf20)).toBeLessThan(perf20.limitMs);

	const perf160 = measure(160, "y".repeat(tokenChars), 50);
	// Base 50ms budget: 160 blocks is the reviewer's frame-budget scenario, measured 14ms locally after the fix.
	expect(perf160.elapsedMs, describeTiming("160×24k ASCII", perf160)).toBeLessThan(perf160.limitMs);

	// Non-ASCII (CJK) rows: the bounded slice candidate keeps the exact-count walk O(n) instead of rescanning the
	// remainder; measured 44ms (20 blocks) and 127ms (80 blocks) locally after the ANSI-boundary alignment, so the
	// 180/350ms base budgets leave headroom on slower CI while still failing the old O(n²) walk (606ms / 2.4s).
	const cjkLine = "\u5b57".repeat(tokenChars);
	const cjk20 = measure(20, cjkLine, 180);
	expect(cjk20.out).toContain("press e to expand");
	expect(cjk20.elapsedMs, describeTiming("20×24k CJK", cjk20)).toBeLessThan(cjk20.limitMs);
	const cjk80 = measure(80, cjkLine, 350);
	expect(cjk80.elapsedMs, describeTiming("80×24k CJK", cjk80)).toBeLessThan(cjk80.limitMs);

	// A trailing ANSI reset + U+200B at an exact row boundary must stay on the same row (no phantom extra row).
	const nearBoundary = "\u5b57".repeat(Math.floor(contentW / 2));
	const plainTail = renderDetailWith("", [{ kind: "tool_result", label: "bash", isError: false, lines: [nearBoundary] }]);
	const zeroTail = renderDetailWith("", [
		{ kind: "tool_result", label: "bash", isError: false, lines: [`${nearBoundary}\u001b[0m\u200b`] },
	]);
	expect(zeroTail.replace(/\u200b/g, "")).toBe(plainTail);
});

it("view/detail: never cuts an ANSI sequence at the bounded candidate boundary and matches the full-remainder wrapper", () => {
	// Reference: the pre-optimization full-remainder walk (sliceByColumn over the whole shrinking rest).
	const referenceWrap = (
		text: string,
		width: number,
		maxStored: number,
		countTotal: boolean,
	): { lines: string[]; total: number } => {
		if (width <= 0 || (maxStored <= 0 && !countTotal)) return { lines: [], total: 0 };
		const out: string[] = [];
		let total = 0;
		const push = (line: string): void => {
			total += 1;
			if (out.length < maxStored) out.push(line);
		};
		if (!text) {
			push("");
			return { lines: out, total };
		}
		if (visibleWidth(text) <= width) {
			push(text);
			return { lines: out, total };
		}
		let rest = text;
		while (rest) {
			if (!countTotal && total >= maxStored) break;
			if (visibleWidth(rest) <= width) {
				push(rest);
				break;
			}
			let chunk = sliceByColumn(rest, 0, width, true);
			if (!chunk) {
				const cp = rest.codePointAt(0);
				const step = cp !== undefined && cp > 0xffff ? 2 : 1;
				push(rest.slice(0, step));
				rest = rest.slice(step);
				continue;
			}
			const nextChar = rest[chunk.length];
			if (nextChar && !/\s/.test(nextChar)) {
				const lastSpace = chunk.lastIndexOf(" ");
				if (lastSpace > 0 && visibleWidth(chunk.slice(0, lastSpace)) >= Math.floor(width / 3)) {
					chunk = chunk.slice(0, lastSpace);
					push(chunk);
					rest = rest.slice(lastSpace + 1);
					continue;
				}
			}
			push(chunk);
			rest = rest.slice(chunk.length);
		}
		return { lines: out, total };
	};

	// Reviewer repro width=82: 81 visible x + 245 zero-width U+200B put a CSI right at the candidate boundary (328).
	const repro82 = `${"x".repeat(81)}${"\u200b".repeat(245)}\u001b[31mrest789`;
	const got82 = wrapLogLineDetailed(repro82, 82, 500, true);
	expect(got82, "width=82 must match the full-remainder wrapper").toEqual(referenceWrap(repro82, 82, 500, true));
	expect(got82.lines[0]).toContain("\u001b[31mr");
	expect(got82.lines.some((line) => line.startsWith("31m")), "no row continues a truncated CSI").toBe(false);

	// Reviewer repro width=10: 9 visible x + 245 U+200B make the 256-char candidate stop between ESC and "[31m".
	const repro10 = `${"x".repeat(9)}${"\u200b".repeat(245)}\u001b[31mrest789`;
	const got10 = wrapLogLineDetailed(repro10, 10, 500, true);
	expect(got10, "width=10 must match the full-remainder wrapper").toEqual(referenceWrap(repro10, 10, 500, true));
	expect(got10.lines[0]).toContain("\u001b[31mr");
	expect(got10.lines.some((line) => line.startsWith("31m")), "no row continues a truncated CSI").toBe(false);

	// ANSI + zero-width mixed corpus: 61 lines × 6 widths × 2 store caps × 2 count modes, rows and totals must equal the old walk.
	const corpusLine = (i: number): string => {
		const base = `word${i} `;
		switch (i % 6) {
			case 0:
				return base.repeat((i % 13) + 1);
			case 1:
				return `${"\u5b57".repeat((i % 31) + 3)}${base}`;
			case 2:
				return `${base}\u001b[31mred_${i}\u001b[0m ${"x".repeat((i % 9) + 1)}`;
			case 3:
				return `${"y".repeat(70)}${"\u200b".repeat(245)}\u001b[31mrest_${i}`;
			case 4:
				return `${"x".repeat(9)}${"\u200b".repeat(245)}\u001b[31mrest_${i}`;
			default:
				return `${"\u5b57".repeat(5)}\u001b[0m\u200b${base}`;
		}
	};
	const widths = [10, 20, 42, 82, 120, 200];
	const storedCaps = [14, 500];
	for (let i = 0; i < 61; i++) {
		const line = corpusLine(i);
		for (const width of widths) {
			for (const stored of storedCaps) {
				for (const countTotal of [false, true]) {
					expect(
						wrapLogLineDetailed(line, width, stored, countTotal),
						`line#${i} width=${width} stored=${stored} count=${countTotal}`,
					).toEqual(referenceWrap(line, width, stored, countTotal));
				}
			}
		}
	}
});

it("view/transcript: preserves reasoning/thinking blocks and keeps just-ended lastText visible in detail view", () => {
	const entries = [
		{ type: "session", version: 3, id: "sess-reason", cwd: "/tmp/demo" },
		{
			type: "message",
			id: "m1",
			parentId: null,
			timestamp: 1_700_000_010_000,
			message: { role: "user", content: "Inspect the cache invalidation race." },
		},
		{
			type: "message",
			id: "m2",
			parentId: "m1",
			timestamp: 1_700_000_011_000,
			message: {
				role: "assistant",
				content: [
					{
						type: "thinking",
						thinking: "Checking the invalidation window across worker turns.\nAPI_KEY=sk-secretThinking123456",
					},
					{
						type: "toolCall",
						id: "tc-1",
						name: "deliver",
						arguments: { summary: "Found the invalidation race in cache.ts." },
					},
				],
			},
		},
		{
			type: "message",
			id: "m3",
			parentId: "m2",
			timestamp: 1_700_000_012_000,
			message: {
				role: "toolResult",
				toolCallId: "tc-1",
				toolName: "deliver",
				isError: false,
				content: [{ type: "text", text: "Delivered v1." }],
			},
		},
	];

	const transcript = buildTranscriptFromEntries(entries);
	expect(transcript.map((e) => e.kind)).toEqual(["input", "thinking", "tool_call", "tool_result"]);
	const thinkingText = transcript[1]!.lines.join("\n");
	expect(thinkingText).toContain("Checking the invalidation window");
	expect(thinkingText).not.toContain("sk-secretThinking123456");
	expect(thinkingText).toContain("API_KEY=[REDACTED]");

	const team = makeTeamFixture(1, 1);
	const memberName = Object.keys(team.members)[0]!;
	const baseSource = makeSnapshotSource(team);
	const source = {
		...baseSource,
		statuses: () => {
			const map = baseSource.statuses();
			map.set(memberName, {
				...(map.get(memberName) ?? { name: memberName, state: "idle" as const, lastEventAt: 1_700_000_015_000 }),
				state: "idle",
				lastText: "Final response tail before session flush.",
			});
			return map;
		},
	};
	const snapshot = buildViewSnapshot(source, new ViewFeed(), {
		inMode: true,
		bossCost: 0,
		bossTokens: 0,
		now: 1_700_000_015_000,
	});
	const layout = computeLayout(snapshot, 100, 32, { page: 0, scrollY: 0, timelineMode: "compact" });
	const palette = createPalette(fakeTheme("dark"), false, "en");
	const scrollLimits = { detail: 0, tasksDetail: 0, detailTask: 0 };
	const state: RenderState = {
		now: 1_700_000_015_000,
		selectedId: memberName,
		detailId: memberName,
		detailScroll: 0,
		detailMode: "log",
		detailTranscript: transcript,
		detailExpanded: false,
		showHelp: false,
		filter: "all",
		timelineMode: "compact",
		timelineCursor: 0,
		arrows: [],
		lang: "en",
		scrollLimits,
	};

	const rendered = stripTerminalSequences(renderViewLines(snapshot, layout, palette, state).join("\n"));
	expect(rendered).toContain("THINKING");
	expect(rendered).toContain("Checking the invalidation window");
	expect(rendered).toContain("Final response tail before session flush.");
});

it("view/transcript: chains sequential root-reset task branches even after new tasks have messages, while skipping dead side forks", () => {
	const entries = [
		{ type: "session", version: 3, id: "s-multi", cwd: "/tmp/multi" },
		// Task 1
		{ type: "message", id: "t1-u", parentId: null, message: { role: "user", content: "Task 1 prompt" } },
		{ type: "message", id: "t1-dead", parentId: "t1-u", message: { role: "assistant", content: [{ type: "text", text: "DEAD_MID_TREE_FORK" }] } },
		{ type: "message", id: "t1-a", parentId: "t1-u", message: { role: "assistant", content: [{ type: "text", text: "TASK_1_HISTORICAL_REPLY" }] } },
		// Context reset -> Task 2 (active messages present!)
		{ type: "custom", id: "reset-2", parentId: null, customType: "steward-context-reset", data: { reason: "fresh" } },
		{ type: "message", id: "t2-u", parentId: "reset-2", message: { role: "user", content: "Task 2 prompt" } },
		{ type: "message", id: "t2-a", parentId: "t2-u", message: { role: "assistant", content: [{ type: "text", text: "TASK_2_HISTORICAL_REPLY" }] } },
		// Context reset -> Task 3 (current task with messages)
		{ type: "custom", id: "reset-3", parentId: null, customType: "steward-context-reset", data: { reason: "fresh" } },
		{ type: "message", id: "t3-u", parentId: "reset-3", message: { role: "user", content: "Task 3 prompt" } },
		{ type: "message", id: "t3-a", parentId: "t3-u", message: { role: "assistant", content: [{ type: "text", text: "TASK_3_LATEST_REPLY" }] } },
	];

	const transcript = buildTranscriptFromEntries(entries);
	const allText = transcript.map((e) => e.lines.join("\n")).join("\n");
	expect(allText).toContain("TASK_1_HISTORICAL_REPLY");
	expect(allText).toContain("TASK_2_HISTORICAL_REPLY");
	expect(allText).toContain("TASK_3_LATEST_REPLY");
	expect(allText).not.toContain("DEAD_MID_TREE_FORK");
	expect(allText.indexOf("TASK_1_HISTORICAL_REPLY")).toBeLessThan(allText.indexOf("TASK_2_HISTORICAL_REPLY"));
	expect(allText.indexOf("TASK_2_HISTORICAL_REPLY")).toBeLessThan(allText.indexOf("TASK_3_LATEST_REPLY"));
	expect(transcript.filter((e) => e.kind === "system" && e.label === "context-reset").length).toBe(2);
});

it("view/detail-scroll: progressively loads older history past 512KB when scrolling up and pins scrolled-up view during live streaming", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-view-scroll-history-"));
	tmpDirs.push(dir);
	const sessionPath = join(dir, "session.jsonl");

	// Build a ~720 KB session where EARLY_HISTORICAL_REPLY sits well before the initial 512 KB tail window.
	const lines: string[] = [
		JSON.stringify({ type: "session", version: 3, id: "s-long", cwd: dir }),
		JSON.stringify({
			type: "message",
			id: "e0",
			parentId: null,
			message: { role: "user", content: "Initial task prompt" },
		}),
		JSON.stringify({
			type: "message",
			id: "e1",
			parentId: "e0",
			message: { role: "assistant", content: [{ type: "text", text: "EARLY_HISTORICAL_REPLY_MARKER" }] },
		}),
	];
	let prevId = "e1";
	const padBody = "x".repeat(12_000);
	for (let i = 2; i < 65; i++) {
		const id = `e${i}`;
		if (i % 2 === 0) {
			lines.push(
				JSON.stringify({
					type: "message",
					id,
					parentId: prevId,
					message: {
						role: "assistant",
						content: [{ type: "toolCall", id: `c${i}`, name: "read", arguments: { path: `src/mod${i}.ts` } }],
					},
				}),
			);
		} else {
			lines.push(
				JSON.stringify({
					type: "message",
					id,
					parentId: prevId,
					message: {
						role: "toolResult",
						toolCallId: `c${i - 1}`,
						toolName: "read",
						isError: false,
						content: [{ type: "text", text: `CHUNK_${i}_${padBody}` }],
					},
				}),
			);
		}
		prevId = id;
	}
	lines.push(
		JSON.stringify({
			type: "message",
			id: "e-last",
			parentId: prevId,
			message: { role: "assistant", content: [{ type: "text", text: "LATEST_REPLY_MARKER" }] },
		}),
	);
	writeFileSync(sessionPath, `${lines.join("\n")}\n`, "utf8");

	const team = makeTeamFixture(1, 1);
	const memberName = Object.keys(team.members)[0]!;
	const baseSource = makeSnapshotSource(team);
	let liveTail = "";
	const source = {
		...baseSource,
		memberSessionPath: (name: string) => (name === memberName ? sessionPath : undefined),
		statuses: () => {
			const map = baseSource.statuses();
			map.set(memberName, {
				...(map.get(memberName) ?? { name: memberName, state: "running" as const, lastEventAt: Date.now() }),
				state: "running",
				...(liveTail ? { lastText: liveTail } : {}),
			});
			return map;
		},
	};
	const feed = new ViewFeed();
	const tui = dev<TUI>({ terminal: { rows: 32, columns: 100 }, requestRender: () => {} });
	const bridge: ViewHostBridge = {
		getCtx: () => undefined,
		getSource: () => source,
		isInMode: () => true,
		getBossUsage: () => ({ cost: 0, tokens: 0 }),
		getViewConfig: () => ({ motion: "off", ascii: false, language: "en" }),
	};
	const comp = new StewardViewComponent(tui, fakeTheme("dark"), feed, bridge, [], () => {});
	const plain = () => stripTerminalSequences(comp.render(100).join("\n"));

	// Open member detail view -> latest reply is visible at bottom.
	plain();
	comp.handleInput("\t");
	comp.handleInput("\t");
	comp.handleInput("\r");
	const bottomScreen = plain();
	expect(bottomScreen).toContain("LATEST_REPLY_MARKER");
	expect(bottomScreen).not.toContain("EARLY_HISTORICAL_REPLY_MARKER");

	// Progressive upward scrolling (`PageUp`) seamlessly expands past the 512 KB Tier 0 ceiling and reaches the start of history!
	let sawEarly = false;
	for (let step = 0; step < 80; step++) {
		comp.handleInput("\x1b[5~");
		const screen = plain();
		if (screen.includes("EARLY_HISTORICAL_REPLY_MARKER")) {
			sawEarly = true;
			break;
		}
	}
	expect(sawEarly).toBe(true);

	// Jump back to bottom (`G`), then `g` (Home) jumps straight to the true top in a single render.
	comp.handleInput("G");
	expect(plain()).toContain("LATEST_REPLY_MARKER");
	comp.handleInput("g");
	const topScreen = plain();
	expect(topScreen).toContain("EARLY_HISTORICAL_REPLY_MARKER");

	// While scrolled up viewing EARLY_HISTORICAL_REPLY_MARKER, live streaming appending many rows at the bottom must keep the viewport pinned!
	liveTail = Array.from({ length: 20 }, (_, i) => `LIVE_STREAM_LINE_${i}`).join("\n");
	const afterStreamScreen = plain();
	expect(afterStreamScreen).toContain("EARLY_HISTORICAL_REPLY_MARKER");
	expect(afterStreamScreen).not.toContain("LIVE_STREAM_LINE_19");

	// Palette object is memoized across frames when theme/ascii/lang stay unchanged (enables transcript row cache hits!).
	const internals = comp as unknown as { cachedPalette?: { palette: unknown }; historyTier: number };
	const firstPaletteRef = internals.cachedPalette?.palette;
	expect(firstPaletteRef).toBeTruthy();
	plain();
	expect(internals.cachedPalette?.palette).toBe(firstPaletteRef);

	// Jumping back to live bottom (`G`) must reset `historyTier` from 4 back to 0 so live tail stays fast.
	expect(internals.historyTier).toBeGreaterThan(0);
	comp.handleInput("G");
	expect(internals.historyTier).toBe(0);

	comp.dispose();
});

it("DetailTranscriptCache appends growing session.jsonl incrementally from byte offset without duplicating partial lines and falls back on branch switch or truncation", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-transcript-inc-"));
	tmpDirs.push(dir);
	const sessionPath = join(dir, "session.jsonl");
	const line = (obj: Record<string, unknown>) => `${JSON.stringify(obj)}\n`;

	writeFileSync(
		sessionPath,
		[
			line({ type: "session", version: 3, id: "s-inc", cwd: dir }),
			line({ type: "message", id: "m1", parentId: null, message: { role: "user", content: "Task 1" } }),
			line({
				type: "message",
				id: "m2",
				parentId: "m1",
				message: { role: "assistant", content: [{ type: "toolCall", id: "tc-1", name: "read", arguments: { path: "a.ts" } }] },
			}),
		].join(""),
		"utf8",
	);

	const cache = new DetailTranscriptCache();
	const w1 = cache.readMemberWindow(sessionPath);
	expect(w1.entries.map((e) => e.kind)).toEqual(["input", "tool_call"]);

	// Unchanged file hits stat cache and returns identical array reference.
	expect(cache.readMemberWindow(sessionPath).entries).toBe(w1.entries);

	// Append a toolResult (reusing cached callNameById `tc-1 -> read`) plus a trailing partial JSON line without newline.
	const m3 = JSON.stringify({
		type: "message",
		id: "m3",
		parentId: "m2",
		message: { role: "toolResult", toolCallId: "tc-1", content: "file body" },
	});
	const m4 = JSON.stringify({
		type: "message",
		id: "m4",
		parentId: "m3",
		message: { role: "assistant", content: [{ type: "text", text: "Reply after tool" }] },
	});
	appendFileSync(sessionPath, `${m3}\n${m4.slice(0, 20)}`, "utf8");
	const w2 = cache.readMemberWindow(sessionPath);
	expect(w2.entries.map((e) => `${e.kind}:${e.label ?? ""}`)).toEqual(["input:", "tool_call:read", "tool_result:read"]);

	// Finish writing the partial line + newline -> must appear exactly once (no duplication!).
	appendFileSync(sessionPath, `${m4.slice(20)}\n`, "utf8");
	const w3 = cache.readMemberWindow(sessionPath);
	expect(w3.entries.filter((e) => e.kind === "reply").map((e) => e.lines.join(""))).toEqual(["Reply after tool"]);

	// Non-linear branch switch (`parentId: "m1"` skipping m2/m3/m4) falls back to full branch resolution.
	appendFileSync(
		sessionPath,
		line({ type: "message", id: "m5", parentId: "m1", message: { role: "assistant", content: [{ type: "text", text: "Alternate branch" }] } }),
		"utf8",
	);
	const w4 = cache.readMemberWindow(sessionPath);
	expect(w4.entries.map((e) => e.lines.join(""))).toEqual(["Task 1", "Alternate branch"]);

	// File truncation/rewrite falls back cleanly.
	writeFileSync(
		sessionPath,
		[
			line({ type: "session", version: 3, id: "s-inc-2", cwd: dir }),
			line({ type: "message", id: "n1", parentId: null, message: { role: "assistant", content: [{ type: "text", text: "Fresh file" }] } }),
		].join(""),
		"utf8",
	);
	const w5 = cache.readMemberWindow(sessionPath);
	expect(w5.entries.map((e) => e.lines.join(""))).toEqual(["Fresh file"]);
});

it("view/detail: renders thinking blocks in light green and streams multi-line live thinking/reply smoothly across newlines without jumping or persisting secrets", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-detail-live-smooth-"));
	tmpDirs.push(dir);
	const paths = stewardPaths(dir);
	ensureDirs(paths);

	// 1) StatusTracker accumulates multi-line liveThinking & liveReply across newlines and strips both in redactStatus (M13).
	const tracker = new StatusTracker(paths, loadConfig(paths), () => {}, () => {});
	tracker.begin("m1", "t-1");
	tracker.observe("m1", { kind: "request_start", generation: 1 });
	tracker.observe("m1", { kind: "text_delta", text: "Think line 1\n", thinking: true, generation: 1 });
	expect(tracker.get("m1")?.lastText).toBeUndefined();
	expect(tracker.get("m1")?.liveThinking).toBe("Think line 1\n");
	tracker.observe("m1", { kind: "text_delta", text: "Think line 2\n", thinking: true, generation: 1 });
	tracker.observe("m1", { kind: "text_delta", text: "Reply line 1\n", generation: 1 });
	expect(tracker.get("m1")?.lastText).toBeUndefined();
	expect(tracker.get("m1")?.liveReply).toBe("Reply line 1\n");
	tracker.observe("m1", { kind: "text_delta", text: "Reply line 2 TOKEN=sk-secret999\n", generation: 1 });
	const rawSt = tracker.get("m1")!;
	expect(rawSt.liveThinking).toBe("Think line 1\nThink line 2\n");
	expect(rawSt.liveReply).toBe("Reply line 1\nReply line 2 TOKEN=[REDACTED]\n");
	expect(JSON.stringify(rawSt)).not.toContain("sk-secret999");
	const redacted = redactStatus(rawSt);
	expect(redacted.liveThinking).toBeUndefined();
	expect(redacted.liveReply).toBeUndefined();

	// 2) Detail rendering uses light green (`palette.thinkingStyle()`) for thinking and shows full multi-line live thinking + reply without vanishing on `\n`.
	const palette = createPalette(fakeTheme("dark"), false, "en");
	const lightGreenFg = palette.thinkingStyle().fg!;
	expect(lightGreenFg).toBeTruthy();

	const feed = new ViewFeed();
	feed.onBossTurnStart();
	feed.onBossTextDelta("Boss think A\nBoss think B\n", Date.now(), true);
	feed.onBossTextDelta("Boss reply A\nBoss reply B\n", Date.now(), false);
	const bossSnap = feed.bossSnapshot({ inMode: true, cost: 0, tokens: 0 });
	expect(bossSnap.liveThinking).toBe("Boss think A\nBoss think B\n");
	expect(bossSnap.liveReply).toBe("Boss reply A\nBoss reply B\n");

	const team = makeTeamFixture();
	const baseSource = makeSnapshotSource(team);
	const statuses = new Map(baseSource.statuses());
	statuses.set("m1", rawSt);
	const now = Date.now();
	const snapshot = buildViewSnapshot(
		{ ...baseSource, statuses: () => statuses },
		feed,
		{ inMode: true, bossCost: 0, bossTokens: 0, now },
	);
	const layout = computeLayout(snapshot, 90, 32, { page: 0, scrollY: 0, timelineMode: "compact", lang: "en" });
	const baseTranscript: TranscriptEntry[] = [{ kind: "input", lines: ["Investigate issue"] }];
	const renderState: RenderState = {
		now,
		selectedId: "m1",
		detailId: "m1",
		detailScroll: 0,
		detailMode: "log",
		detailTranscript: baseTranscript,
		detailExpanded: false,
		showHelp: false,
		filter: "all",
		timelineMode: "compact",
		timelineCursor: 0,
		arrows: [],
		lang: "en",
	};

	const liveRawLines = renderViewLines(snapshot, layout, palette, renderState);
	const livePlain = liveRawLines.map((l) => stripTerminalSequences(l)).join("\n");
	// Both multi-line thinking and multi-line reply stay visible right after trailing `\n` (never vanishing or dropping line 1).
	expect(livePlain).toContain("◇ THINKING");
	expect(livePlain).toContain("Think line 1");
	expect(livePlain).toContain("Think line 2");
	expect(livePlain).toContain("◆ REPLY · streaming");
	expect(livePlain).toContain("Reply line 1");
	expect(livePlain).toContain("Reply line 2");
	expect(livePlain).not.toContain("sk-secret999");
	// Thinking header and body use light green ANSI foreground.
	const thinkHeaderLine = liveRawLines.find((l) => stripTerminalSequences(l).includes("◇ THINKING"))!;
	const thinkBodyLine = liveRawLines.find((l) => stripTerminalSequences(l).includes("Think line 1"))!;
	expect(thinkHeaderLine).toContain(lightGreenFg);
	expect(thinkBodyLine).toContain(lightGreenFg);

	// 3) Once session.jsonl persists the turn, live blocks dedupe cleanly with zero duplication.
	const persistedTranscript: TranscriptEntry[] = [
		{ kind: "input", lines: ["Investigate issue"] },
		{ kind: "thinking", lines: ["Think line 1", "Think line 2"] },
		{ kind: "reply", lines: ["Reply line 1", "Reply line 2 TOKEN=[REDACTED]"] },
	];
	const persistedRawLines = renderViewLines(snapshot, layout, palette, {
		...renderState,
		detailTranscript: persistedTranscript,
	});
	const persistedPlain = persistedRawLines.map((l) => stripTerminalSequences(l)).join("\n");
	expect(persistedPlain.match(/Think line 1/g)?.length).toBe(1);
	expect(persistedPlain.match(/Reply line 1/g)?.length).toBe(1);
	expect(persistedPlain).not.toContain("· streaming");
	const persistedThinkLine = persistedRawLines.find((l) => stripTerminalSequences(l).includes("Think line 1"))!;
	expect(persistedThinkLine).toContain(lightGreenFg);

	// 4) Long thinking blocks fold earlier lines at the top and keep the latest 14 lines visible (while `e` expands all lines).
	const longThinking = Array.from({ length: 20 }, (_, i) => `think_step_${String(i + 1).padStart(2, "0")}`);
	const longThinkLayout = computeLayout(snapshot, 90, 56, { page: 0, scrollY: 0, timelineMode: "compact", lang: "en" });
	const collapsedLongThink = renderViewLines(snapshot, longThinkLayout, palette, {
		...renderState,
		detailTranscript: [{ kind: "thinking", lines: longThinking }],
		detailExpanded: false,
	})
		.map((l) => stripTerminalSequences(l))
		.join("\n");
	expect(collapsedLongThink).toContain("6 earlier lines folded");
	expect(collapsedLongThink).not.toContain("think_step_01");
	expect(collapsedLongThink).not.toContain("think_step_06");
	expect(collapsedLongThink).toContain("think_step_07");
	expect(collapsedLongThink).toContain("think_step_20");
	expect(collapsedLongThink.indexOf("6 earlier lines folded")).toBeLessThan(collapsedLongThink.indexOf("think_step_07"));

	const expandedLongThink = renderViewLines(snapshot, longThinkLayout, palette, {
		...renderState,
		detailTranscript: [{ kind: "thinking", lines: longThinking }],
		detailExpanded: true,
	})
		.map((l) => stripTerminalSequences(l))
		.join("\n");
	expect(expandedLongThink).not.toContain("earlier lines folded");
	expect(expandedLongThink).toContain("think_step_01");
	expect(expandedLongThink).toContain("think_step_20");
});
