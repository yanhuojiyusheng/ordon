/**
 * Lazy department main-branch probe: boots a runtime, calls `ensureDepartmentWorktree` and writes the result to stdout.
 * Used to verify concurrency / loser scenarios such as "two foregrounds ensure at once, both ok" and "idempotent even when the index is lost".
 */
import { StewardRuntime } from "../../../src/workflow/runtime.ts";

const [cwd, department] = process.argv.slice(2) as [string, string];
const runtime = new StewardRuntime({ cwd, deliverToBoss: () => {}, onChange: () => {} });
runtime.pool.setMemberDir = async () => {};
runtime.pool.releaseMemberDir = async () => ({ confirmed: true });
try {
	const result = runtime.ensureDepartmentWorktree(department);
	const payload = result.ok
		? { ok: true, created: result.created, path: result.record.path, message: result.message }
		: { ok: false, message: result.message };
	process.stdout.write(JSON.stringify(payload));
} catch (error) {
	process.stdout.write(JSON.stringify({ ok: false, message: (error as Error).message }));
}
