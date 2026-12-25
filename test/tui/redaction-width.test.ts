import { expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../../src/team/types.ts";
import * as uiModule from "../../src/tui/ui.ts";
import * as injectModule from "../../src/workflow/inject.ts";
import * as statusModule from "../../src/workflow/status.ts";
import { visibleWidth } from "@earendil-works/pi-tui";
import { freshProject } from "../helpers/fixture.ts";
import { fixtureTeam } from "../helpers/team-factory.ts";

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as __loadTeam from "../../src/team/team.ts";
import * as __loadDialog from "../../src/tui/dialog.ts";
import { Canvas, sanitizeCellText } from "../../src/tui/view/canvas.ts";
import * as __loadCommands from "../../src/extension/commands.ts";
import type { CommandDeps } from "../extension/helpers/make-command-deps.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));

// ---------------------------------------------------------------- M13: arguments never hit disk / never enter the injected block
it("M13: status json keeps only the tool name, never the raw command", () => {
	const { StatusTracker } = statusModule;
	const { paths } = freshProject("m13");
	const tracker = new StatusTracker(paths, DEFAULT_CONFIG, () => {}, () => {});
	tracker.observe("w1", {
		kind: "tool_start",
		tool: "bash",
		args: { command: "export API_TOKEN=sk-secret-123 && curl -H 'x: y' https://example.com" },
	});
	const stored = JSON.parse(readFileSync(join(paths.members, "w1", "status.json"), "utf8"));
	const text = JSON.stringify(stored);
	expect(!text.includes("sk-secret-123"), `persisted status must not contain the secret: ${text}`).toBeTruthy();
	expect(!text.includes("curl"), `persisted status must not contain the raw command: ${text}`).toBeTruthy();
	expect(stored.currentToolName, `only the tool name should remain, actual ${stored.currentToolName}`).toBe("bash");
	expect(stored.currentTool, "the in-memory-only currentTool must not be persisted").toBe(undefined);
	// Still human-readable in memory (the panel shows it), just never written to disk.
	expect((tracker.get("w1")?.currentTool ?? "").includes("curl"), "the in-memory copy should keep the readable command (for the panel)").toBeTruthy();

	// Plan progress is redacted on disk: keep only the numeric planDone / planTotal counters, stripping the current step title and note.
	tracker.setPlan("w1", { done: 1, total: 3, current: "注入敏感口令 sk-plan-secret" });
	const storedPlan = JSON.parse(readFileSync(join(paths.members, "w1", "status.json"), "utf8"));
	const planRaw = JSON.stringify(storedPlan);
	expect(storedPlan.planDone === 1 && storedPlan.planTotal === 3, `persisted state should keep planDone/planTotal counts: ${planRaw}`).toBeTruthy();
	expect(storedPlan.planCurrent === undefined && !planRaw.includes("sk-plan-secret"), `persisted state must never keep the raw step title: ${planRaw}`).toBeTruthy();
	expect(tracker.get("w1")?.planCurrent, "the in-memory copy keeps planCurrent for the idle preview").toBe("注入敏感口令 sk-plan-secret");
});

it("M13: the injected block leaks neither tool args nor live tool state", () => {
	const { buildStewardState } = injectModule;
	const team = fixtureTeam();
	// fixtureTeam has no w1, so add one first; otherwise this row would never be rendered and the assertion would be vacuous.
	team.members["w1"] = {
		name: "w1",
		codename: "阿岩",
		role: "worker",
		department: "",
		hiredAt: "",
		sessionFile: "",
		generation: 1,
	};
	const built = buildStewardState({
		task: "修 README",
		team,
		statuses: [
			{ name: "w1", state: "running", lastEventAt: Date.now(), currentTool: "bash: export TOKEN=sk-secret-123", currentToolName: "bash" },
		],
		bossTasks: [{ taskId: "t-root", assigner: "user", assignerLabel: "用户", text: "修 README", state: "active" }],
	})!;
	expect(!built.state.includes("sk-secret-123"), `injected block leaked command args: ${built.state}`).toBeTruthy();
	expect(!built.state.includes("export TOKEN"), "injected block must not carry the raw command").toBeTruthy();
	expect(!built.state.includes("正在 bash"), `injected block no longer includes the transient tool name to preserve the prefix cache: ${built.state}`).toBeTruthy();
	expect(built.state.includes("阿岩(worker)"), `injected block should still show the stable roster: ${built.state}`).toBeTruthy();
});

// ---------------------------------------------------------------- M9: no overflow on narrow terminals
it("M9: every panel row fits at 40 columns", () => {
	const { StewardPanel } = uiModule;
	const rows = [
		{
			codename: "阿岩",
			name: "project-survey-with-a-very-long-name",
			role: "worker",
			department: "一个很长很长的部门名字用来把行撑爆",
			state: "running",
			currentTool: "bash: pnpm test --filter=something --reporter=verbose",
			lastText: "我正在把 README 里那段关于安装步骤的描述彻底重写一遍，顺便核对所有命令行示例",
			ghostFresh: true,
		},
		{ codename: "小满", name: "man", role: "worker", department: "docs", state: "idle" },
	];
	const theme = { fg: (_c: unknown, t: string) => t } as unknown as ConstructorParameters<typeof StewardPanel>[1];
	// Test both render paths: focused on someone (live window) and not focused (member rows + right-hand ghost).
	for (const focus of ["project-survey-with-a-very-long-name", undefined]) {
		const runtime = { lines: () => rows, focus } as unknown as ConstructorParameters<typeof StewardPanel>[0];
		// Pin the language explicitly, so a change to the default cannot turn the layout assertions falsely green.
		const panel = new StewardPanel(runtime, theme, () => false, () => "zh");
		for (const width of [40, 60, 120]) {
			for (const line of panel.render(width)) {
				expect(visibleWidth(line), `overflow at ${width} columns (focus=${focus ?? "none"}) (${visibleWidth(line)}): ${line}`).toBeLessThanOrEqual(width);
			}
		}
	}
});

// ---------------------------------------------------------------- bilingual: layout constraints in both panel languages
it("6A: panel zh copy stays verbatim and en copy also fits", () => {
	const { StewardPanel } = uiModule;
	const rows = [{ codename: "阿岩", name: "w1", role: "worker", department: "", state: "running" }];
	const theme = { fg: (_c: unknown, t: string) => t } as unknown as ConstructorParameters<typeof StewardPanel>[1];
	const runtime = { lines: () => rows, focus: undefined } as unknown as ConstructorParameters<typeof StewardPanel>[0];
	const zhPanel = new StewardPanel(runtime, theme, () => false, () => "zh");
	const enPanel = new StewardPanel(runtime, theme, () => false, () => "en");

	const zh = zhPanel.render(100).join("\n");
	expect(zh.includes("对话对象 boss") && zh.includes("1 人") && zh.includes("1 运行"), `zh status bar keeps the legacy copy verbatim: ${zh}`).toBeTruthy();
	const en = enPanel.render(100).join("\n");
	expect(en.includes("talking to ") && en.includes("1 member") && en.includes("1 running"), `en status bar switches to English (singular member): ${en}`).toBeTruthy();
	// English is longer than Chinese: a narrow window may only use the existing step-by-step yielding, never blow the row out.
	for (const width of [40, 60, 100]) {
		for (const line of enPanel.render(width)) {
			expect(visibleWidth(line), `en status bar overflows at ${width} columns (${visibleWidth(line)}): ${line}`).toBeLessThanOrEqual(width);
		}
	}
});

it("M9: editor hint row is clipped by width too (no overflow in narrow terminals)", () => {
	const { displayWidth, clipDisplay } = statusModule;
	const hint = " ▸ 正在和 阿岩(project-survey-with-a-very-long-name) 说话 · /steward switch boss 回到 boss";
	for (const width of [40, 60]) {
		const clipped = clipDisplay(hint, width);
		expect(displayWidth(clipped), `hint row overflows at ${width} columns: ${displayWidth(clipped)}`).toBeLessThanOrEqual(width);
		expect(clipped.endsWith("…"), "clipping must add an ellipsis so the text does not look complete").toBeTruthy();
	}
	// Chinese is also two columns: 20 hanzi exactly fill 40 columns, so 21 have to be clipped.
	const cn = "字".repeat(21);
	expect(displayWidth(clipDisplay(cn, 40)), "CJK counts as two columns").toBeLessThanOrEqual(40);
	// A working helper alone is not a fix: assert that the production code really calls it (the editor row render
	// would need a whole TUI context to run, so follow the repo's existing practice of asserting the call site in source).
	const source = readFileSync(join(root, "src/tui/ui.ts"), "utf8");
	expect(source.includes("clipDisplay(` ${hint}`, width)"), "editor hint row does not use clipDisplay").toBeTruthy();
	// No hint row at all when width <= 1 (clipDisplay needs at least 2 columns, and forcing it would overflow).
	expect(/width >= 2 \? clipDisplay/.test(source), "editor hint row lacks a fallback for extremely narrow widths").toBeTruthy();
	expect(!/truncateToWidth\(body, room/.test(source), "window body still uses truncateToWidth (bypassing display-width logic)").toBeTruthy();
});

// ---------------------------------------------------------------- TUI control-character injection surface
// A forged `team.json` (hand-edited, or a hire path that predates the codename check) can carry ESC/OSC/C1 in a codename; every
// renderer that splices it into terminal text must strip it, or the payload reaches the terminal (clear screen, window title, ...).
const TUI_ESC = "\x1b[2J";
const TUI_OSC = "\x1b]0;pwned\x07";
const TUI_C1 = "\u009b2J";
/** C0 (\u0000-\u001f) and C1 (\u007f-\u009f), the exact set the codename check and the renderers must not let through. `\n` is excluded:
 * multi-line notices are meant to keep their layout newlines. */
const TUI_CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/;

it("TUI/codename-control: assertCodename rejects C0 and C1 control characters and keeps printable unicode", () => {
	const { assertCodename } = __loadTeam;
	for (const bad of [`evil${TUI_ESC}`, TUI_OSC, `a${TUI_C1}`, "a\u0000b", "del\u007fx", "nel\u0085"]) {
		expect(
			() => assertCodename(bad, "fallback"),
			`control characters must be rejected outright: ${JSON.stringify(bad)}`,
		).toThrow();
	}
	// Printable unicode (CJK, emoji) stays legal: rejecting it would reject real names.
	expect(assertCodename("阿岩", "fallback"), "a CJK codename must still pass").toBe("阿岩");
	expect(assertCodename("Ada 🚀", "fallback"), "an emoji codename must still pass").toBe("Ada 🚀");
	expect(assertCodename("", "fallback"), "an empty codename still falls back").toBe("fallback");
});

it("TUI/focus-prompt-control: a forged codename cannot inject ESC/OSC/C1 into the editor focus hint", () => {
	const hostileRow = { name: "w1", codename: `evil${TUI_OSC}`, role: "worker", department: "docs", state: "idle" };
	// The clean variant uses the shared sanitizer itself, so the width check compares against the same printable text.
	const cleanRow = { ...hostileRow, codename: sanitizeCellText(hostileRow.codename) };
	const hostile = { focus: "w1", lines: () => [hostileRow] } as unknown as Parameters<typeof uiModule.focusPrompt>[0];
	const clean = { focus: "w1", lines: () => [cleanRow] } as unknown as Parameters<typeof uiModule.focusPrompt>[0];
	const out = uiModule.focusPrompt(hostile, "en") ?? "";
	expect(!out.includes("\x1b"), `the focus hint must carry no ESC: ${JSON.stringify(out)}`).toBeTruthy();
	expect(!TUI_CONTROL.test(out), `the focus hint must carry no C0/C1: ${JSON.stringify(out)}`).toBeTruthy();
	expect(out.includes("evil"), "the printable part of the codename is kept").toBeTruthy();
	// Same visible width as the sanitized text, so clipping and the hint row stay correct.
	const expected = uiModule.focusPrompt(clean, "en") ?? "";
	expect(visibleWidth(out), `sanitizing must not change the visible width: ${JSON.stringify(out)}`).toBe(visibleWidth(expected));
	// A forged focus name (the `/steward switch <codename>` argument is user input too) must not inject through the fallback either.
	const broken = {
		focus: `w${TUI_ESC}`,
		lines: () => {
			throw new Error("corrupt team.json");
		},
	} as unknown as Parameters<typeof uiModule.focusPrompt>[0];
	const fallback = uiModule.focusPrompt(broken, "en") ?? "";
	expect(!fallback.includes("\x1b") && !TUI_CONTROL.test(fallback), `the read-failure hint must be sanitized too: ${JSON.stringify(fallback)}`).toBeTruthy();
});

it("TUI/hire-dialog-control: forged hire fields cannot inject ESC/OSC/C1 into the approval title, and newlines survive", async () => {
	const captured: string[] = [];
	const ctx = {
		hasUI: true,
		ui: {
			select: async (title: string) => {
				captured.push(title);
				return undefined;
			},
		},
	} as unknown as Parameters<typeof __loadDialog.hireApprovalDialog>[0];
	const request = {
		id: `req${TUI_OSC}`,
		kind: "hire",
		status: "pending",
		requestedAt: 0,
		total: 1,
		first: true,
		reason: `need${TUI_ESC}a worker`,
		reasonZh: `需要${TUI_ESC}成员`,
		members: [
			{ name: "w1", codename: `Ada${TUI_OSC}`, role: "worker", department: `docs${TUI_C1}`, parentDepartment: "AI", cloneFrom: "boss" },
		],
	} as unknown as Parameters<typeof __loadDialog.hireApprovalDialog>[1];
	const signal = new AbortController().signal;
	await __loadDialog.hireApprovalDialog(ctx, request, signal, "en");
	expect(captured.length, "the dialog must still open").toBe(1);
	const title = captured[0] ?? "";
	expect(title.includes("\x1b"), `the approval title must carry no ESC: ${JSON.stringify(title)}`).toBe(false);
	expect(TUI_CONTROL.test(title), `the approval title must carry no C0/C1 (newlines excluded): ${JSON.stringify(title)}`).toBe(false);
	// One line per section: sanitizing each dynamic field must not collapse the dialog's layout newlines.
	expect(title.split("\n").length, `the title must keep its line structure: ${JSON.stringify(title)}`).toBe(4);
	expect(title.includes("Ada"), "the printable part of the codename is kept").toBeTruthy();
	await __loadDialog.hireApprovalDialog(ctx, request, signal, "zh");
	expect(!(captured[1] ?? "").includes("\x1b"), "the Chinese title is sanitized too").toBeTruthy();
});

it("TUI/notify-control: /steward switch notice with a forged codename carries no ESC/OSC/C1", () => {
	const notices: string[] = [];
	const deps = {
		ctx: { ui: { notify: (text: string) => notices.push(text) } },
		runtime: {
			config: { bossDelivery: "steer", language: "en" },
			focus: "w1",
			lines: () => [{ name: "w1", codename: `evil${TUI_ESC}`, role: "worker", department: "docs", state: "idle" }],
			departmentLines: () => [{ name: "docs" }],
		},
		ui: {},
	} as unknown as CommandDeps;
	__loadCommands.handleSwitchCommand("", deps);
	expect(notices.length, "the switch help must still be reported").toBe(1);
	const text = notices[0] ?? "";
	expect(text.includes("\x1b"), `the notify body must carry no ESC: ${JSON.stringify(text)}`).toBe(false);
	expect(TUI_CONTROL.test(text), `the notify body must carry no C0/C1 (newlines excluded): ${JSON.stringify(text)}`).toBe(false);
	expect(text.includes("evil"), "the printable part of the codename is kept").toBeTruthy();
	expect(text.split("\n").length > 1, "the roster block keeps its newlines").toBeTruthy();
});

it("TUI/canvas: ASCII fast path preserves wide-glyph overlap clearing, clipping, ellipsis, and control stripping", () => {
	const c = new Canvas(10, 3);
	// Write a 2-column CJK glyph then overwrite its continuation cell via the ASCII fast path.
	c.drawText(0, 0, "你好世界", undefined, 10);
	expect(c.getChar(0, 0)).toBe("你");
	expect(c.getChar(1, 0)).toBe("");
	c.drawText(1, 0, "X", undefined, 1);
	expect(c.getChar(0, 0), "overwriting continuation cell clears leading wide glyph").toBe(" ");
	expect(c.getChar(1, 0)).toBe("X");
	expect(visibleWidth(c.toLines()[0] ?? "")).toBe(10);

	// Ellipsis clipping on ASCII fast path (unicode and ascii mode) + clip rect enforcement.
	const w1 = c.drawText(0, 1, "abcdefghijkl", undefined, 6, true, false);
	expect(w1).toBe(6);
	expect(c.toLines()[1]?.slice(0, 6)).toBe("abcde…");
	const w2 = c.drawText(0, 1, "abcdefghijkl", undefined, 6, true, true);
	expect(w2).toBe(6);
	expect(c.toLines()[1]?.slice(0, 6)).toBe("abcde.");

	// Control characters and ANSI sequences bypass the ASCII fast path and are stripped safely.
	c.drawText(0, 2, `ok\x1b[31m!\x07\nZ`, undefined, 10);
	const row2 = c.toLines()[2] ?? "";
	expect(row2.includes("\x1b")).toBe(false);
	expect(row2.includes("\x07")).toBe(false);
	expect(row2.startsWith("ok!")).toBe(true);
	expect(visibleWidth(row2)).toBe(10);
});
