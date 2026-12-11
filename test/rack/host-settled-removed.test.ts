import { expect, it } from "vitest";
import { RackPool } from "../../src/rack/host.ts";

/**
 * #21: `Host.settled()` was a text-only wrapper (it collapsed "turn finished silently" into "", read the session's last
 * assistant text and had no production caller), so it is removed rather than kept as a second, conflicting contract.
 * The surviving text-only wrapper is `insertAndWait`, which stays honest by throwing on `failed` and never inventing
 * text for `unknown`.
 */
it("Host.settled is removed and insertAndWait stays aligned with the TaskOutcome contract", async () => {
	expect("settled" in RackPool.prototype, "the dead text-only settled() wrapper must not come back").toBe(false);
	expect(typeof RackPool.prototype.runTask, "runTask remains the single outcome-bearing entry").toBe("function");
	expect(typeof RackPool.prototype.insertAndWait, "insertAndWait remains the text-only convenience wrapper").toBe("function");

	const insertAndWait = RackPool.prototype.insertAndWait;
	const fake = (outcomes: Array<{ status: "done" | "unknown" | "failed"; text: string; error?: string }>): RackPool =>
		({
			runTask: async () => outcomes.shift()!,
		}) as unknown as RackPool;

	await expect(insertAndWait.call(fake([{ status: "done", text: "real body" }]), "w1", "go")).resolves.toBe("real body");
	await expect(insertAndWait.call(fake([{ status: "unknown", text: "" }]), "w1", "go"), "a silent turn must not be reported as text").resolves.toBe("");
	await expect(
		insertAndWait.call(fake([{ status: "failed", text: "", error: "rack exploded" }]), "w1", "go"),
		"a failed turn must throw instead of collapsing into an empty string",
	).rejects.toThrow("rack exploded");
});
