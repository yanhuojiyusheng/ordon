/**
 * 部门主分支懒建探针：起一份 runtime 调 `ensureDepartmentWorktree`，结果写 stdout。
 * 用来验「两个前台同时 ensure 都 ok」「索引丢失仍幂等」这类并发/落败方现场。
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
