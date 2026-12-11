import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { runStewardCommand } from "../../src/index.js";
import { sanitizeNotifyText } from "../../src/extension/commands.js";
import { handleDeptCommand } from "../../src/extension/commands.js";
import { describeRequest, type HireRequest } from "../../src/team/approval.js";
import { loadTeam, saveTeam } from "../../src/team/team.js";
import { stewardPaths } from "../../src/project/paths.js";
import { StewardRuntime } from "../../src/workflow/runtime.js";
import { renderGoalTreePlain } from "../../src/tui/cost/model.js";
import type { CostGoalRow } from "../../src/tui/cost/types.js";
import { makeCmdDeps } from "./helpers/make-command-deps.js";

/** C0 (\\u0000-\\u001f) and C1 (\\u007f-\\u009f); `\\n` is excluded because intentional layout newlines must survive. */
const TUI_CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/;
const ESC = "\x1b[2J";
const OSC = "\x1b]0;pwned\x07";
const C1 = "\u009b2J";

/** One hostile field set: a forged codename/department/title that would clear the screen if it reached the plain-text sink raw. */
// Escaped, not literal: check:docs only allows CJK literals in the bilingual/legacy-fixture allowlist.
const CJK = "\u963f\u5ca9";
const EMOJI = "\u{1f680}";

function noControl(text: string, what: string): void {
	expect(text.includes("\x1b"), `${what} must carry no ESC: ${JSON.stringify(text)}`).toBe(false);
	expect(TUI_CONTROL.test(text), `${what} must carry no C0/C1: ${JSON.stringify(text)}`).toBe(false);
}

it("N0: the notify wrapper sanitizes per line and keeps intentional newlines, CJK and emoji", () => {
	const raw = `first${CJK}\n${ESC}${OSC}${C1}${CJK}${EMOJI}\nlast`;
	const body = sanitizeNotifyText(raw);
	// Per line, never a whole-block sanitize: the three layout lines must survive as three lines.
	expect(body.split("\n").length, `layout newlines must survive: ${JSON.stringify(body)}`).toBe(3);
	expect(body.startsWith("first"), `printable unicode must survive: ${JSON.stringify(body)}`).toBe(true);
	expect(body.includes(CJK) && body.includes(EMOJI), `CJK/emoji must survive: ${JSON.stringify(body)}`).toBe(true);
	expect(body.endsWith("\nlast"), `the trailing line must survive: ${JSON.stringify(body)}`).toBe(true);
	noControl(body, "the notify body");
});

it("N1: /steward status pending-approval notify keeps no ESC/C0/C1 from a forged request", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-notify-status-"));
	const { deps, calls } = makeCmdDeps(dir);
	const hostileRequest = {
		id: `req${ESC}`,
		kind: "hire",
		status: "pending",
		requestedAt: 0,
		first: false,
		reason: `need ${OSC}${CJK}`,
		members: [{ name: "w1", codename: `Ada${ESC}`, role: "worker", department: "docs" }],
	} as unknown as HireRequest;
	// A real runtime returns the persisted request; here the double hands the same object straight to the command layer.
	(deps.runtime as unknown as { pendingApproval: () => HireRequest }).pendingApproval = () => hostileRequest;
	(deps.runtime as unknown as { lines: () => never[] }).lines = () => [];
	deps.reviewPendingHire = async () => {};
	await runStewardCommand("status", deps);
	expect(calls.notify.length, `the pending approval must be reported: ${JSON.stringify(calls.notify)}`).toBe(1);
	const text = calls.notify[0] ?? "";
	noControl(text, "the status notice");
	// The request is still described (no over-sanitizing): codename and reason remain readable, zh copy keeps its wording.
	expect(text.includes("Ada") && text.includes(CJK), `the notice must keep readable text: ${JSON.stringify(text)}`).toBe(true);
	const described = describeRequest(hostileRequest);
	noControl(described, "describeRequest");
	expect(described.includes("Ada"), "describeRequest must stay readable").toBe(true);
	rmSync(dir, { recursive: true, force: true });
});

it("N2: costReport().who is sanitized even when a hand-edited team.json bypasses the hire checks", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-notify-cost-"));
	const paths = stewardPaths(dir);
	mkdirSync(join(dir, ".pi/steward/teams/default"), { recursive: true });
	const team = loadTeam(paths);
	// Written directly: hireMembers would now reject the control characters, which is exactly the bypass being tested.
	team.members.w1 = {
		name: "w1",
		codename: `Ada${ESC}`,
		role: "worker",
		department: "docs",
		hiredAt: "",
		sessionFile: "",
	} as unknown as (typeof team)["members"][string];
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	runtime.reload();
	const row = runtime.costReport().find((r) => r.name === "w1");
	expect(row !== undefined, "the forged member must show up in the cost report").toBe(true);
	noControl(row!.who, "the cost row who");
	expect(row!.who.includes("Ada") && row!.who.includes("w1"), `the who must stay readable: ${JSON.stringify(row!.who)}`).toBe(true);
	rmSync(dir, { recursive: true, force: true });
});

it("N3: /steward cost notify rows and the --detail goal tree carry no ESC/C0/C1", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-notify-cost-cmd-"));
	const { deps, calls } = makeCmdDeps(dir);
	const usage = { input: 7, output: 3, cacheRead: 0, cacheWrite: 0, total: 10 };
	const hostileRow = { who: `Ada${ESC}(w1)`, name: "w1", role: "worker", tokens: 10, cost: 0.01, usage };
	(deps.runtime as unknown as { costReport: () => (typeof hostileRow)[] }).costReport = () => [hostileRow];
	deps.runtime.taskMetrics = () => [];
	await runStewardCommand("cost", deps);
	expect(calls.notify.length, `the cost report must be reported: ${JSON.stringify(calls.notify)}`).toBe(1);
	noControl(calls.notify[0] ?? "", "the cost report");
	// The detail goal tree is a second builder: hostile task titles/targets/statuses must not reach the sink either.
	const goalRow: CostGoalRow = {
		taskId: `t${ESC}`,
		rootTaskId: "root",
		title: `Fix ${OSC}${CJK}`,
		target: "w1",
		targetLabel: `Ada${C1}`,
		department: "docs",
		depth: 0,
		branchPrefix: "",
		branchPrefixAscii: "",
		status: `active${ESC}`,
		isLive: true,
		ownDurationMs: 0,
		ownTokens: 0,
		ownCost: 0,
		treeTasks: 1,
		treeDone: 0,
		treeLive: 1,
		treeDurationMs: 0,
		treeTokens: 0,
		treeCost: 0,
	};
	const goalLines = renderGoalTreePlain([goalRow], "zh");
	noControl(goalLines.join("\n"), "the detail goal tree");
	expect(goalLines.join("\n").includes(CJK), `the goal title must stay readable: ${JSON.stringify(goalLines)}`).toBe(true);
	rmSync(dir, { recursive: true, force: true });
});

it("N4: /steward dept list notify sanitizes department name/parent/manager/members", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-notify-dept-"));
	const { deps, calls } = makeCmdDeps(dir);
	const line = { name: `Infra${ESC}`, parent: `AI${OSC}`, depth: 2, manager: `Ada${C1}`, members: [`ev${ESC}il(w1)`], vacancy: false };
	(deps.runtime as unknown as { departmentLines: () => (typeof line)[] }).departmentLines = () => [line];
	(deps.runtime as unknown as { directMembers: () => string[] }).directMembers = () => [];
	(deps.runtime as unknown as { codenameOf: (n: string) => string }).codenameOf = (n: string) => n;
	await handleDeptCommand([], deps);
	expect(calls.notify.length, `the department list must be reported: ${JSON.stringify(calls.notify)}`).toBe(1);
	const text = calls.notify[0] ?? "";
	noControl(text, "the department list");
	expect(text.includes("Infra") && text.includes("ev") && text.includes("Ada"), `the list must stay readable: ${JSON.stringify(text)}`).toBe(true);
	rmSync(dir, { recursive: true, force: true });
});

it("N6: diff text keeps its tab indentation through the notify wrapper (two spaces per tab), CJK/newlines survive and the result is idempotent", () => {
	// What `/steward worktree show` forwards: two tab-indented diff lines, one of them carrying an escape from the file content.
	const raw = `${CJK} diff:\n\tconst a = 1;\n\t${ESC}const b = 2;\n${EMOJI}`;
	const body = sanitizeNotifyText(raw);
	const lines = body.split("\n");
	// `replaceControlCharacters` maps a tab to one space; two spaces per tab is the contract this case pins, so the diff columns stay readable.
	const indented = lines.filter((line) => line.startsWith("  "));
	expect(lines.length, `layout newlines must survive: ${JSON.stringify(body)}`).toBe(4);
	expect(
		indented.length === 2 && lines.some((line) => line === "  const a = 1;"),
		`both diff lines must keep their two-space indent: ${JSON.stringify(lines)}`,
	).toBe(true);
	noControl(body, "the diff notify body");
	expect(body.includes(CJK) && body.includes(EMOJI), `printable unicode must survive: ${JSON.stringify(body)}`).toBe(true);
	expect(sanitizeNotifyText(body) === body, `sanitizing again must be a no-op: ${JSON.stringify(body)}`).toBe(true);
});

it("N5: the notify choke point is structural — no extension module calls ctx.ui.notify outside the wrapper", async () => {
	const { readFileSync } = await import("node:fs");
	const { fileURLToPath } = await import("node:url");
	const commandSrc = readFileSync(fileURLToPath(new URL("../../src/extension/commands.ts", import.meta.url)), "utf8");
	const stewardSrc = readFileSync(fileURLToPath(new URL("../../src/extension/steward.ts", import.meta.url)), "utf8");
	// commands.ts keeps one wrapper; steward.ts keeps the wrapper plus notifyReport (which sanitizes once and mirrors the body to stderr).
	for (const [file, src, expected] of [["commands.ts", commandSrc, 1], ["steward.ts", stewardSrc, 2]] as const) {
		const lines = src.split("\n").filter((l) => /ctx\.ui\.notify\(|lastCtx\.ui\.notify\(/.test(l) && !l.trim().startsWith("//"));
		expect(lines.length === expected, `${file} must keep exactly ${expected} sanitizing notify exits, actual: ${JSON.stringify(lines)}`).toBe(true);
	}
});
