import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripTerminalSequences, type TUI } from "@earendil-works/pi-tui";
import { afterEach, expect, it } from "vitest";
import {
	buildTranscriptFromEntries,
	buildViewSnapshot,
	computeLayout,
	createPalette,
	DetailTranscriptCache,
	formatToolCallArgs,
	renderViewLines,
	StewardViewComponent,
	ViewFeed,
	type RenderState,
} from "../../src/tui/view/index.js";
import { describeTool } from "../../src/workflow/status.js";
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
