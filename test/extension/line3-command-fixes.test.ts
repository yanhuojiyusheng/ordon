import { expect, it } from "vitest";
import { parseRecallDepartment, parseWorktreeMergeArgs, renderRoster } from "../../src/extension/commands.js";
import { runStewardCommand } from "../../src/index.js";
import { stewardPaths } from "../../src/project/paths.js";
import * as dialogMod from "../../src/tui/dialog.js";
import { freshProject } from "../helpers/fixture.js";
import type { CommandDeps } from "./helpers/make-command-deps.js";

function fakeDeps(dir: string, runtime: Record<string, unknown>, notify: string[] = []): CommandDeps {
	return {
		runtime: { config: { bossDelivery: "steer", language: "en" }, paths: stewardPaths(dir), ...runtime },
		ui: { enter() {}, attach() {}, exit() {}, refresh() {} },
		ctx: {
			cwd: dir,
			ui: {
				notify: (text: string) => notify.push(text),
				confirm: async () => true,
			},
		},
		resetAll: () => {},
	} as unknown as CommandDeps;
}

it("/steward hire under English UI reports parseHireArgs errors in English", async () => {
	const { dir } = freshProject("line3-hire-lang");
	const notices: string[] = [];
	const deps = fakeDeps(
		dir,
		{
			config: { bossDelivery: "steer", language: "en" },
			hire: async () => ({ ok: true, message: "hired" }),
		},
		notices,
	);
	await runStewardCommand("hire w1 --dept", deps);
	expect(
		notices.some((text) => text.includes("--dept needs a department name")),
		`the English UI must receive the English parse error, actual: ${notices.join(" | ")}`,
	).toBe(true);
});

it("/steward status renders the roster through the configured language", async () => {
	const { dir } = freshProject("line3-status-lang");
	const rows = [
		{ name: "w1", codename: "Alex", role: "worker", department: "docs", state: "idle" },
	] as unknown as Parameters<typeof renderRoster>[0];
	const notices: string[] = [];
	const deps = fakeDeps(
		dir,
		{
			config: { bossDelivery: "steer", language: "zh" },
			lines: () => rows,
			pendingApproval: () => undefined,
			departmentLines: () => undefined,
		},
		notices,
	);
	(deps as unknown as { reviewPendingHire: () => Promise<void> }).reviewPendingHire = async () => {};
	await runStewardCommand("status", deps);
	const expected = renderRoster(rows, undefined, undefined, "zh").join("\n");
	expect(notices, `status must use renderRoster with the zh language, actual: ${notices.join(" | ")}`).toContain(expected);
});

it("worktree merge -m keeps flag-like words inside an open quote as message text", () => {
	const parsed = parseWorktreeMergeArgs(["t-123", "-m", '"fix --no-ff wording in docs"'], "en");
	expect(parsed.error, `a quoted --no-ff word must not be reported as unclosed: ${JSON.stringify(parsed)}`).toBe(undefined);
	expect(parsed.taskId, "the taskId must still parse").toBe("t-123");
	expect(parsed.message, "the whole quoted message must survive").toBe("fix --no-ff wording in docs");
	expect(parsed.strategy, "a flag-like word inside the quote must not set a strategy").toBe(undefined);

	// Multi-token quoted message: the old continuation loop checked isOptionToken on each middle token, so a quoted
	// `--no-ff` word reported an unclosed quote before the closing token was reached.
	const continued = parseWorktreeMergeArgs(["t-123", "-m", '"fix', "--no-ff", "wording", 'docs"'], "en");
	expect(continued.error, `multi-token quoted --no-ff must not be reported as unclosed: ${JSON.stringify(continued)}`).toBe(undefined);
	expect(continued.taskId, "the taskId must still parse after a multi-token message").toBe("t-123");
	expect(continued.message, "all quoted continuation tokens must join into the message").toBe("fix --no-ff wording docs");
	expect(continued.strategy, "a flag-like middle token must not set a strategy").toBe(undefined);

	const unclosed = parseWorktreeMergeArgs(["t-123", "-m", '"fix --squash'], "en");
	expect(unclosed.error ?? "", "a truly unclosed quote still reports an error").toContain("unclosed quote");
});

it("worktree merge --message= accepts quoted multi-word messages split by command tokenization", async () => {
	// `parseStewardCommand` splits on whitespace, so `--message="fix typo"` reaches the parser as two tokens.
	const split = parseWorktreeMergeArgs(["t-123", '--message="fix', 'typo"'], "en");
	expect(split.error, `a split quoted --message= must parse: ${JSON.stringify(split)}`).toBe(undefined);
	expect(split.taskId, "the taskId must still parse before the message").toBe("t-123");
	expect(split.message, "all quoted tokens must join into the message").toBe("fix typo");

	const single = parseWorktreeMergeArgs(['--message="fix lock"', "t-123"], "en");
	expect(single.error, `a single-token quoted --message= must parse: ${JSON.stringify(single)}`).toBe(undefined);
	expect(single.taskId === "t-123" && single.message === "fix lock", `both taskId and message must survive: ${JSON.stringify(single)}`).toBeTruthy();

	const flagLike = parseWorktreeMergeArgs(["t-123", '--message="fix', "--no-ff", "wording", 'docs"'], "en");
	expect(flagLike.error, `a flag-like word inside the quote is message text: ${JSON.stringify(flagLike)}`).toBe(undefined);
	expect(flagLike.message, "the quoted flag-like word must stay in the message").toBe("fix --no-ff wording docs");
	expect(flagLike.strategy, "a flag-like word inside the quote must not set a strategy").toBe(undefined);

	const unclosed = parseWorktreeMergeArgs(["t-123", '--message="fix'], "en");
	expect(unclosed.error ?? "", "an unclosed --message= quote still reports an error").toContain("unclosed quote");
	const empty = parseWorktreeMergeArgs(["t-123", '--message=""'], "en");
	expect(empty.error ?? "", "an empty --message= value still reports an error").toContain("non-empty commit message");

	// End to end through the real command tokenizer: `--message="fix typo"` must reach settle with the joined message.
	const { dir } = freshProject("line3-message-eq");
	const settles: Array<{ taskId: string; options?: { message?: string } }> = [];
	const notices: string[] = [];
	const deps = fakeDeps(
		dir,
		{
			config: { bossDelivery: "steer", language: "en" },
			worktreeList: () => [{ taskId: "t-123", branch: "steward/t-123", base: "main", path: dir, root: dir }],
			settleWorktree: async (taskId: string, _action: string, options?: { message?: string }) => {
				settles.push({ taskId, ...(options ? { options } : {}) });
				return { ok: true, message: "ok" };
			},
		},
		notices,
	);
	await runStewardCommand('worktree merge t-123 --message="fix typo"', deps);
	expect(notices.some((text) => text.includes("one task id at a time")), `the split message must not be read as an extra task id: ${notices.join(" | ")}`).toBe(false);
	expect(settles.length === 1 && settles[0]?.taskId === "t-123" && settles[0]?.options?.message === "fix typo", `the joined --message= must reach settle: ${JSON.stringify({ notices, settles })}`).toBeTruthy();
});

it("parseRecallDepartment rejects tokens before --dept in the bare and equals forms, in English", () => {
	const messageOf = (rest: readonly string[]): string => {
		try {
			parseRecallDepartment(rest, "en");
		} catch (error) {
			return (error as Error).message;
		}
		throw new Error(`expected a rejection for ${JSON.stringify(rest)}`);
	};
	for (const rest of [["w1", "--dept", "docs"], ["w1", "--dept=docs"]]) {
		const msg = messageOf(rest);
		expect(msg, `the ignored tokens must be named: ${msg}`).toContain("w1");
		expect(msg, `the English copy must say they would be ignored: ${msg}`).toContain("would be ignored");
	}
	// Forms without leading tokens keep parsing exactly as before.
	expect(parseRecallDepartment(["--dept", "docs"], "en")).toBe("docs");
	expect(parseRecallDepartment(["--dept=docs"], "en")).toBe("docs");
	expect(parseRecallDepartment(["w1"], "en")).toBe(undefined);
});

it("all three ctx.ui.confirm call sites run under withDialogGuard", async () => {
	const { dir } = freshProject("line3-dialog-guard");
	const events: string[] = [];
	const unregister = dialogMod.registerDialogGuard({
		before: () => events.push("before"),
		after: () => events.push("after"),
	});
	try {
		// 1) dept suspend
		await runStewardCommand(
			"dept suspend core",
			fakeDeps(dir, {
				departmentLines: () => [{ name: "core", members: [], manager: "", parent: undefined, depth: 1 }],
				suspendDepartment: async () => ({ ok: true, message: "suspended" }),
			}),
		);
		expect(events, "dept suspend confirm must be guarded").toEqual(["before", "after"]);

		// 2) worktree drop --all
		events.length = 0;
		await runStewardCommand(
			"worktree drop --all",
			fakeDeps(dir, {
				worktreeList: () => [{ taskId: "t-1", branch: "b1", base: "main", path: dir, root: dir }],
				discardAllWorktrees: () => ({ ok: true, dropped: 1, failed: [], message: "dropped" }),
			}),
		);
		expect(events, "worktree drop --all confirm must be guarded").toEqual(["before", "after"]);

		// 3) worktree merge / single drop
		events.length = 0;
		await runStewardCommand(
			"worktree merge t-1",
			fakeDeps(dir, {
				worktreeList: () => [{ taskId: "t-1", branch: "b1", base: "main", path: dir, root: dir }],
				settleWorktree: async () => ({ ok: true, message: "merged" }),
			}),
		);
		expect(events, "worktree merge confirm must be guarded").toEqual(["before", "after"]);
	} finally {
		unregister();
	}
});
