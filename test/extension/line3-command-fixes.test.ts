import { expect, it } from "vitest";
import { parseWorktreeMergeArgs, renderRoster } from "../../src/extension/commands.js";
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
