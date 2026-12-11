import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";
import { DISK_LEDGER_STATES } from "../../src/rack/member-tasks.ts";
import { START_STATES, SETTLE_STATES } from "../../src/workflow/runtime-tasks.ts";
import {
	TASK_LEDGER_STATES,
	type TaskLedgerStatesCoverLifecycle,
} from "../../src/workflow/task-store.ts";
import { root, typeScriptStripUnsupported } from "./_task-model-fixture.ts";

/**
 * Ledger states are written twice on purpose: the rack subprocess runs under `--experimental-strip-types`, where `task-store.ts` (all-`.js` value imports)
 * cannot be loaded, so `src/rack/member-tasks.ts` keeps a literal copy. These guards fail in **both** directions, so adding, renaming or removing a state on
 * either side without updating the other can never turn a legal row into a member-side "ledger corrupt" report (or vice versa). The runtime's start/settle
 * windows are pinned too: they are derived from the same lifecycle set and silently drifting there would refuse legal starts or wrap-ups.
 */

const sorted = (states: readonly string[]) => [...states].sort();

// Compare on the string side: the exported constants keep their literal-tuple types (needed by the compile-time guard), so widen only here.
const FOREGROUND_STATES: readonly string[] = TASK_LEDGER_STATES;
const RACK_STATES: readonly string[] = DISK_LEDGER_STATES;

it("task-ledger-persist/F10a-Ledger state sets on both sides are identical in both directions", () => {
	// Not just "one is a subset of the other": equal length + each direction explicit names exactly which side drifted.
	expect(sorted(RACK_STATES), "rack copy drifted from the foreground ledger states").toEqual(sorted(FOREGROUND_STATES));
	expect(RACK_STATES.length).toBe(FOREGROUND_STATES.length);
	expect(FOREGROUND_STATES.filter((state) => !RACK_STATES.includes(state)), "foreground states missing from the rack copy").toEqual([]);
	expect(RACK_STATES.filter((state) => !FOREGROUND_STATES.includes(state)), "rack states unknown to the foreground").toEqual([]);
	// A duplicated literal would keep the set comparisons above green while changing the validation surface.
	expect(new Set(RACK_STATES).size, "duplicate state in the rack copy").toBe(RACK_STATES.length);
	expect(new Set(FOREGROUND_STATES).size, "duplicate state in the foreground copy").toBe(FOREGROUND_STATES.length);
});

it("task-ledger-persist/F10b-Foreground constant covers every TaskLifecycleState member (compile-time)", () => {
	// `TaskLedgerStatesCoverLifecycle` is `false` as a type the moment `TaskLifecycleState` gains a member that `TASK_LEDGER_STATES` lacks,
	// so this assignment turns that future drift into a `tsc` failure even before the runtime comparisons run. The negative control
	// (commenting one literal out of `TASK_LEDGER_STATES`) must report TS2322 here; the literal tuple type is what keeps the guard from widening away.
	const covers: TaskLedgerStatesCoverLifecycle = true;
	expect(covers).toBe(true);
});

it("task-ledger-persist/F10c-Rack copy stays value-importable under --experimental-strip-types", () => {
	const unsupported = typeScriptStripUnsupported();
	// No silent skip: a Node without TypeScript erasure cannot run the rack subprocess from source at all, so that is a hard failure here.
	expect(unsupported, `local Node ${process.version} cannot import the rack copy under --experimental-strip-types`).toBeUndefined();
	const probe = spawnSync(
		process.execPath,
		[
			"--experimental-strip-types",
			"--no-warnings",
			"-e",
			"import('./src/rack/member-tasks.ts').then((m) => console.log(JSON.stringify(m.DISK_LEDGER_STATES)))",
		],
		{ cwd: root, encoding: "utf8", timeout: 30_000 },
	);
	expect(probe.status, `strip-types import of member-tasks.ts failed: ${probe.stderr}`).toBe(0);
	expect(JSON.parse(probe.stdout.trim())).toEqual([...FOREGROUND_STATES]);
});

it("task-ledger-persist/F10d-Runtime start/settle windows stay legal and aligned with the ledger states", () => {
	const start: readonly string[] = START_STATES;
	const settle: readonly string[] = SETTLE_STATES;
	// A start row is never in review; every other legal ledger state must be startable (filtering the review state keeps this auto-checking a future state).
	expect(sorted(start), "START_STATES must be exactly the non-review ledger states").toEqual(sorted(FOREGROUND_STATES.filter((state) => state !== "pending_review")));
	expect(start.includes("pending_review"), "START_STATES must refuse the review state").toBe(false);
	expect(start.filter((state) => !FOREGROUND_STATES.includes(state)), "START_STATES contains an illegal ledger state").toEqual([]);
	// Wrap-up must accept every legal state, in step with both the foreground and the rack copies.
	expect(sorted(settle), "SETTLE_STATES drifted from TASK_LEDGER_STATES").toEqual(sorted(FOREGROUND_STATES));
	expect(sorted(settle), "SETTLE_STATES drifted from DISK_LEDGER_STATES").toEqual(sorted(RACK_STATES));
});
