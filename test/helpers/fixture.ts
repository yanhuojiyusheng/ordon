/**
 * 测试夹具与资源回收。
 *
 * 每个用例自己 `try/finally` 清理的时代结束了：建目录/起 runtime/拉子进程都登记到这里，
 * `afterEach` 统一收尾（先停 runtime，再杀子进程树，最后删临时目录），漏了也由回收兜底。
 * 临时目录同时打上本项目的归属标记，进程被 kill 后的残骸能被后台清扫识别。
 */

import type { ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "vitest";
import { stewardPaths, type StewardPaths } from "../../src/project/paths.ts";
import { ensureDirs, loadTeam } from "../../src/team/team.ts";
import type { Team } from "../../src/team/types.ts";
import { markManagedTempDir } from "../../src/project/tmp-cleanup.ts";
import { killDescendantTree } from "./process-tree.ts";

const tempDirs = new Set<string>();
const runtimes = new Set<{ stop(): void; stopAndWait(): Promise<void> }>();
const children = new Set<ChildProcess>();

/** 登记一个临时目录：打归属标记，用例结束自动递归删除（`PI_UNIT_KEEP_TMP=1` 时保留现场）。 */
export function trackTempDir(dir: string): string {
	markManagedTempDir(dir);
	tempDirs.add(dir);
	return dir;
}

/** 登记一个 runtime：用例结束自动 `stop()` + `stopAndWait()`，即使用例中途失败也不留 rack 进程。 */
export function trackRuntime(runtime: { stop(): void; stopAndWait(): Promise<void> }): void {
	runtimes.add(runtime);
}

/** 登记一个子进程：用例结束先杀整棵后代树，再补一刀自身。 */
export function trackChild(child: ChildProcess): ChildProcess {
	children.add(child);
	return child;
}

/** 干净的项目目录（含 `.pi/steward/teams/<team>/` 骨架与空花名册），用例结束自动清理。 */
export function freshProject(tag: string): { dir: string; paths: StewardPaths; team: Team } {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), `steward-${tag}-`)));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	return { dir, paths, team: loadTeam(paths) };
}

afterEach(async () => {
	const failures: string[] = [];
	for (const runtime of runtimes) {
		try {
			runtime.stop();
			await runtime.stopAndWait();
		} catch (error) {
			failures.push(`runtime 收尾失败：${error instanceof Error ? error.message : String(error)}`);
		}
	}
	runtimes.clear();
	for (const child of children) {
		if (child.pid !== undefined) {
			killDescendantTree(child.pid);
			if (child.exitCode === null && child.signalCode === null) {
				try {
					child.kill("SIGKILL");
				} catch {
					// 进程已自然退出时 kill 会报 ESRCH，回收不该因此整轮报红。
				}
			}
		}
	}
	children.clear();
	if (process.env.PI_UNIT_KEEP_TMP === "1") return;
	for (const dir of tempDirs) {
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch (error) {
			failures.push(`临时目录清理失败 ${dir}：${error instanceof Error ? error.message : String(error)}`);
		}
	}
	tempDirs.clear();
	if (failures.length > 0) throw new Error(failures.join("；"));
});
