import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripTerminalSequences, type TUI } from "@earendil-works/pi-tui";
import { afterEach, expect, it } from "vitest";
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
} from "../../src/tui/view/index.js";
import { StewardRuntime } from "../../src/workflow/runtime.js";
import { describeTool } from "../../src/workflow/status.js";
import type { TaskHistoryRecord, InFlightTaskRecord } from "../../src/workflow/task-history.js";
import { fakeTheme, makeSnapshotSource, makeTeamFixture } from "./_view-helpers.js";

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
	const staleV1 = join(dir, "t-rw.v1.md");
	const newerFallback = join(dir, "t-rw.md");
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
