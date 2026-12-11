import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import { readPlanEntry } from "../../src/extension/plan-entry.js";

/** A session branch is only read via `sessionManager.getBranch()`; a stub is enough to drive `readPlanEntry`. */
function contextWithBranch(branch: Array<{ type: string; customType?: string; data?: unknown }>): ExtensionContext {
	return { sessionManager: { getBranch: () => branch } } as unknown as ExtensionContext;
}

it("plan-entry: an unknown snapshot version is skipped, and an older valid v2 snapshot on the same branch is still restored", () => {
	// A newer host may write a version this build does not know. Stopping there would hide an older valid snapshot, so the
	// walk must continue to the next entry. The other-team entry confirms the team filter still runs first.
	const branch = [
		{ type: "custom" as const, customType: "steward-plan", data: { version: 2, teamName: "alpha", taskId: "t-old", task: "older valid" } },
		{ type: "custom" as const, customType: "steward-plan", data: { version: 3, teamName: "alpha", task: "future format" } },
		{ type: "custom" as const, customType: "steward-plan", data: { version: 2, teamName: "beta", task: "other team" } },
	];
	const restored = readPlanEntry(contextWithBranch(branch), "alpha");
	expect(restored?.task, `an older same-team snapshot must still be restored: ${restored?.task}`).toBe("older valid");
	expect(restored?.taskId, "the restored snapshot keeps its bound task id").toBe("t-old");
});

it("plan-entry: a branch holding only unknown versions yields no snapshot instead of a wrong one", () => {
	const branch = [
		{ type: "custom" as const, customType: "steward-plan", data: { version: 4, teamName: "alpha", task: "future only" } },
		{ type: "other" as const, customType: "steward-plan", data: { version: 2, task: "not a custom entry" } },
	];
	expect(readPlanEntry(contextWithBranch(branch), "alpha"), "unknown versions must not be misread as a snapshot").toBe(undefined);
});
