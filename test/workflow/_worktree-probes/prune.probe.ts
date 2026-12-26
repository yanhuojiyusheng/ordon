/**
 * Reclaim stale placeholders only: the result JSON goes to outFile (written even when it throws; the parent asserts on payload.ok).
 * `PI_STEWARD_TEST_PRUNE_DELAY_MS` is read by the code under test itself, widening the window between "decided" and "acted";
 * paired with `PI_STEWARD_TEST_PRUNE_SIGNAL_FILE` / `PI_STEWARD_TEST_PRUNE_ACK_FILE` it becomes a two-way handshake (delay is the hard cap).
 */
import { writeFileSync } from "node:fs";
import { pruneStaleWorktreeArtifacts } from "../../../src/workflow/worktree.ts";

const [dir, outFile] = process.argv.slice(2) as [string, string];
let payload: Record<string, unknown>;
try {
	payload = { ok: true, pruned: pruneStaleWorktreeArtifacts(dir) };
} catch (error) {
	payload = { ok: false, message: (error as Error).message };
}
writeFileSync(outFile, JSON.stringify(payload));
