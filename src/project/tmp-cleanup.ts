import { lstatSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { acquireProjectLock } from "./lock.js";
import { STEWARD_LOCK_DIR } from "./paths.js";

/** 默认超过 30 分钟没有任何文件改动才允许清理的闲置阈值。 */
export const DEFAULT_STALE_TMP_MS = 30 * 60 * 1000;
/** 仅清理带有 steward 管理前缀的临时目录，绝不触碰其它程序或系统目录。 */
export const MANAGED_TMP_PREFIXES = ["steward-", "pi-steward-"] as const;

const DEFAULT_MAX_DELETE = 200;
const DEFAULT_MAX_DURATION_MS = 100;
const STALE_SCAN_MAX_DEPTH = 4;
const STALE_SCAN_BUDGET = 200;

export interface SweepStaleTempOptions {
	/** 要扫描的临时目录根（默认为系统 `tmpdir()`）。 */
	baseDir?: string;
	/** 目录（含内部嵌套文件）距今未改动阈值毫秒数（默认 30 分钟）。 */
	maxAgeMs?: number;
	/** 当前时间戳覆写（测试用）。 */
	now?: number;
	/** 额外排除路径列表（会自动包含 `process.cwd()` 及其祖先/子路径保护）。 */
	exclude?: readonly string[];
	/** 单次清扫最多删除的目录数量上限（默认 200）。 */
	maxDelete?: number;
	/** 单次清扫耗时预算毫秒数（默认 100ms），超预算即停以免阻塞事件循环。 */
	maxDurationMs?: number;
	/** 允许处理的目录名前缀（默认 `MANAGED_TMP_PREFIXES`）。 */
	prefixes?: readonly string[];
}

export interface SweepStaleTempResult {
	removed: string[];
	skippedActive: number;
	skippedLocked: number;
	skippedBudget: number;
	errors: number;
}

function isExcludedPath(candidate: string, excludedResolved: readonly string[]): boolean {
	const resolved = resolve(candidate);
	for (const ex of excludedResolved) {
		if (resolved === ex || ex.startsWith(`${resolved}${sep}`) || resolved.startsWith(`${ex}${sep}`)) {
			return true;
		}
	}
	return false;
}

/**
 * 递归检查目录及其内部子项是否在最近一段时间内有过改动。
 * 只要任意嵌套文件/子目录在 `cutoffMs` 之后修改过、超出预算或遇到权限错误，一律保守返回 `false`（不删除）。
 */
function isDirectoryStale(dir: string, cutoffMs: number): boolean {
	let rootStat: ReturnType<typeof lstatSync>;
	try {
		rootStat = lstatSync(dir);
	} catch {
		return false;
	}
	if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return false;
	if (rootStat.mtimeMs > cutoffMs) return false;

	let remaining = STALE_SCAN_BUDGET;
	const stack: Array<{ path: string; depth: number }> = [{ path: dir, depth: 0 }];
	while (stack.length > 0) {
		const current = stack.pop()!;
		if (current.depth >= STALE_SCAN_MAX_DEPTH) continue;
		let entries: string[];
		try {
			entries = readdirSync(current.path);
		} catch {
			return false;
		}
		for (const name of entries) {
			if (remaining <= 0) return false;
			remaining -= 1;
			const child = join(current.path, name);
			let st: ReturnType<typeof lstatSync>;
			try {
				st = lstatSync(child);
			} catch {
				return false;
			}
			if (st.mtimeMs > cutoffMs) return false;
			if (st.isDirectory() && !st.isSymbolicLink()) {
				stack.push({ path: child, depth: current.depth + 1 });
			}
		}
	}
	return true;
}

/** 探测目录下是否存在被存活进程持有的 steward SQLite 文件锁。 */
function hasActiveStewardLock(dir: string): boolean {
	const lockDir = join(dir, STEWARD_LOCK_DIR);
	let entries: string[];
	try {
		entries = readdirSync(lockDir);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		// 锁目录不存在时说明无锁；其它权限/IO 异常保守按有锁处理，跳过清理。
		return code !== "ENOENT";
	}
	for (const name of entries) {
		if (!name.endsWith(".sqlite")) continue;
		const lockPath = join(lockDir, name);
		try {
			const release = acquireProjectLock(lockPath, "exclusive");
			release();
		} catch {
			return true;
		}
	}
	return false;
}

/**
 * 安全延迟清理闲置临时目录：
 * - 仅匹配 `steward-` / `pi-steward-` 前缀的一级真实目录（忽略符号链接）；
 * - 排除 `process.cwd()` 与调用方 `exclude`（含祖先/子路径）；
 * - 深度检查最近 `maxAgeMs`（默认 30 分钟）内无写入且无活跃 `.pi/steward-locks/*.sqlite` 锁后才删除；
 * - 受数量与耗时预算约束，任何异常绝不向外抛错。
 */
export function sweepStaleTempDirs(options: SweepStaleTempOptions = {}): SweepStaleTempResult {
	const result: SweepStaleTempResult = {
		removed: [],
		skippedActive: 0,
		skippedLocked: 0,
		skippedBudget: 0,
		errors: 0,
	};

	const baseDir = resolve(options.baseDir ?? tmpdir());
	const now = options.now ?? Date.now();
	const maxAgeMs = Math.max(0, options.maxAgeMs ?? DEFAULT_STALE_TMP_MS);
	const cutoffMs = now - maxAgeMs;
	const maxDelete = Math.max(0, options.maxDelete ?? DEFAULT_MAX_DELETE);
	const maxDurationMs = Math.max(0, options.maxDurationMs ?? DEFAULT_MAX_DURATION_MS);
	const prefixes = options.prefixes ?? MANAGED_TMP_PREFIXES;
	const excludedResolved = [process.cwd(), ...(options.exclude ?? [])]
		.filter((item): item is string => typeof item === "string" && item.length > 0)
		.map((item) => resolve(item));

	let entries: string[];
	try {
		entries = readdirSync(baseDir);
	} catch {
		return result;
	}

	const startedAt = performance.now();
	for (const name of entries) {
		if (!prefixes.some((prefix) => name.startsWith(prefix))) continue;
		const fullPath = join(baseDir, name);

		if (isExcludedPath(fullPath, excludedResolved)) {
			result.skippedActive += 1;
			continue;
		}

		let st: ReturnType<typeof lstatSync>;
		try {
			st = lstatSync(fullPath);
		} catch {
			result.errors += 1;
			continue;
		}
		if (st.isSymbolicLink() || !st.isDirectory()) continue;

		if (result.removed.length >= maxDelete || performance.now() - startedAt >= maxDurationMs) {
			result.skippedBudget += 1;
			break;
		}

		if (!isDirectoryStale(fullPath, cutoffMs)) {
			result.skippedActive += 1;
			continue;
		}

		if (hasActiveStewardLock(fullPath)) {
			result.skippedLocked += 1;
			continue;
		}

		if (result.removed.length >= maxDelete || performance.now() - startedAt >= maxDurationMs) {
			result.skippedBudget += 1;
			break;
		}

		try {
			rmSync(fullPath, { recursive: true, force: true });
			result.removed.push(fullPath);
		} catch {
			result.errors += 1;
		}
	}

	return result;
}
