import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { visibleWidth } from "@earendil-works/pi-tui";
import { expect, it } from "vitest";
import { SUBCOMMAND_LIST } from "../../src/extension/command-help.js";
import { clipDisplay, displayWidth } from "../../src/workflow/status.js";
import { scanLockCallbacks } from "../helpers/lock-callback-guard.js";
import { readStewardSubcommands } from "../helpers/steward-subcommands.js";

/** Repository root (this file lives in `test/project/`). */
const ROOT = fileURLToPath(new URL("../../", import.meta.url));

/**
 * Fail-closed registry of every `with*Lock` call site (file → call count). Adding or removing a call site without
 * updating this table turns the gate red; each registered callback is then proven synchronous by `scanLockCallbacks`.
 */
const REGISTERED_LOCK_CALL_SITES: Readonly<Record<string, number>> = {
	"extension/commands.ts": 1,
	"project/config.ts": 1,
	"project/crash-log.ts": 1,
	"project/paths.ts": 2,
	"project/tmp-cleanup.ts": 1,
	"team/approval.ts": 1,
	"team/team.ts": 2,
	"tui/view/feed.ts": 3,
	"workflow/bg-tasks.ts": 4,
	"workflow/delivery/boss-buffer.ts": 4,
	"workflow/facts.ts": 2,
	"workflow/graph-store.ts": 3,
	"workflow/handover.ts": 6,
	"workflow/member-profile.ts": 7,
	"workflow/metrics.ts": 2,
	"workflow/ops-counters.ts": 1,
	"workflow/pause-controller.ts": 1,
	"workflow/report.ts": 1,
	"workflow/roster/hiring.ts": 3,
	"workflow/roster/recall.ts": 2,
	"workflow/runtime-delivery.ts": 3,
	"workflow/runtime-notes.ts": 1,
	"workflow/runtime-roster.ts": 1,
	"workflow/runtime.ts": 1,
	"workflow/task-history.ts": 5,
	"workflow/task-journal.ts": 1,
	"workflow/task-store.ts": 1,
	"workflow/tasks/pool-scheduler.ts": 6,
	"workflow/token-trace.ts": 1,
	"workflow/usage-accounting.ts": 4,
	"workflow/verification-store.ts": 3,
	"workflow/worktree/lifecycle.ts": 4,
	"workflow/worktree/locks.ts": 2,
	"workflow/worktree/records.ts": 1,
};

it("L3: display width matches pi-tui (emoji, variation selectors, and ANSI are not counted separately)", () => {
	for (const text of ["中", "🎉", "👨‍👩‍👧", "1️⃣", "\x1b[31m红\x1b[0m", "e\u0301"]) {
		expect(displayWidth(text), `width must match the terminal: ${JSON.stringify(text)}`).toBe(visibleWidth(text));
	}
	expect(clipDisplay("中文字很长的预览", 5).length, "length cap after clipping").toBe(3);
	expect(displayWidth(clipDisplay("中文字很长的预览", 5)), "total width after clipping must not exceed the limit").toBe(5);
});

it("L1: every subcommand appears in the README usage table, and wipe/reset are documented as legacy names for clear", () => {
	// Fail-closed extraction: a missing/renamed constant or an empty list throws here instead of vacuously passing.
	const subcommands = readStewardSubcommands(join(ROOT, "src"));
	expect(subcommands.length, "SUBCOMMANDS must not shrink below the current value").toBeGreaterThanOrEqual(27);
	// The dispatch registry must stay identical to the help table's SSOT (a drift means a command that dispatches but
	// has no help entry, or a help entry that does not dispatch).
	expect([...subcommands].sort(), "SUBCOMMANDS (dispatch) must equal SUBCOMMAND_LIST (help registry)").toEqual([...SUBCOMMAND_LIST].sort());
	const readme = readFileSync(join(ROOT, "README.md"), "utf8");
	const missing = subcommands.filter((sub) => !readme.includes(`/steward ${sub}`));
	expect(missing, `README is missing these subcommands: ${missing.join(", ")}`).toEqual([]);
	expect(readme.includes("/steward wipe") && /legacy name/i.test(readme), "wipe/reset must be marked as legacy names for clear").toBeTruthy();
});

it("L4: every with*Lock call site passes a synchronous callback (fail-closed registry + AST scan)", () => {
	const lockSource = readFileSync(join(ROOT, "src/project/lock.ts"), "utf8");
	expect(lockSource.includes("run: () => T & NotPromise<T>"), "the signature should use NotPromise to reject async callbacks").toBeTruthy();
	expect(lockSource.includes("type NotPromise<T>"), "there must be a type utility that rejects thenables").toBeTruthy();

	const sites = scanLockCallbacks(join(ROOT, "src"));
	const perFile: Record<string, number> = {};
	for (const site of sites) perFile[site.file] = (perFile[site.file] ?? 0) + 1;
	// Fail-closed: anything the registry does not list must be registered
	// explicitly instead of silently dropping out of the guard.
	expect(perFile, "every with*Lock call site must be listed in REGISTERED_LOCK_CALL_SITES").toEqual(REGISTERED_LOCK_CALL_SITES);
	const problems = sites
		.filter((site) => site.problem)
		.map((site) => `${site.file}:${site.line} ${site.helper}(${site.callback}) → ${site.problem}`);
	expect(problems, `these lock callbacks are not provably synchronous: ${problems.join("; ")}`).toEqual([]);
}, 120_000);
