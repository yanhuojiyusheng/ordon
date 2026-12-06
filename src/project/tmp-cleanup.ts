import { lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { acquireProjectLock } from "./lock.js";
import { STEWARD_LOCK_DIR } from "./paths.js";

/** 默认超过 30 分钟没有任何文件改动才允许清理的闲置阈值。 */
export const DEFAULT_STALE_TMP_MS = 30 * 60 * 1000;
/**
 * 归属标记文件名。写到目录里的这份 JSON 才是「属于本项目」的唯一凭据：
 * 只靠目录名前缀会把别的程序/用户恰好叫 `steward-unrelated-project` 的目录当成自家产物删掉。
 */
export const MANAGED_TMP_MARKER = ".steward-tmp-owner.json";
/** 目录名前缀仅作廉价的扫描预筛，是否可清理一律由标记文件决定。 */
export const MANAGED_TMP_PREFIXES = ["steward-", "pi-steward-"] as const;

const DEFAULT_MAX_DELETE = 200;
const DEFAULT_MAX_DURATION_MS = 100;
const STALE_SCAN_MAX_DEPTH = 4;
const STALE_SCAN_BUDGET = 200;
/** 归属标记只可能是几十字节的 JSON；超过这个体积按非本标记处理，不读入内存。 */
const MAX_MARKER_BYTES = 4096;

interface TempOwnerMarker {
	version: 1;
	tool: "pi-steward";
	pid: number;
	createdAt: string;
}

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
	/** 允许处理的目录名前缀（默认 `MANAGED_TMP_PREFIXES`），仅用于预筛。 */
	prefixes?: readonly string[];
}

export interface SweepStaleTempResult {
	removed: string[];
	skippedActive: number;
	skippedLocked: number;
	skippedBudget: number;
	/** 前缀相符但没有归属标记：绝不清理。 */
	skippedUnowned: number;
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

/** 写入归属标记；只有带标记的临时目录才会被自动清理。 */
export function markManagedTempDir(dir: string): void {
	const marker: TempOwnerMarker = {
		version: 1,
		tool: "pi-steward",
		pid: process.pid,
		createdAt: new Date().toISOString(),
	};
	const target = join(dir, MANAGED_TMP_MARKER);
	const tmp = `${target}.tmp`;
	mkdirSync(dir, { recursive: true });
	writeFileSync(tmp, `${JSON.stringify(marker)}\n`, "utf8");
	renameSync(tmp, target);
}

/**
 * 读出合法归属标记的**原始字节**；不是本项目产物时返回 `null`。
 *
 * 保留原始字节是为了在 `rmSync` 中途失败时原样复原：某些运行时（Node 22）的递归删除会
 * 先删掉标记、再撞上 0500 子目录抛 EACCES，目录还在却没标记，下一轮就会被当成
 * 「无主残留」永久滞留。复原必须写回原字节，不能拿当前进程新建的标记覆盖 `createdAt`/`pid`。
 */
function readManagedMarker(dir: string): string | null {
	const markerPath = join(dir, MANAGED_TMP_MARKER);
	try {
		const st = lstatSync(markerPath);
		if (!st.isFile() || st.size > MAX_MARKER_BYTES) return null;
		const raw = readFileSync(markerPath, "utf8");
		const parsed = JSON.parse(raw) as Partial<TempOwnerMarker>;
		if (parsed.version !== 1 || parsed.tool !== "pi-steward") return null;
		return raw;
	} catch {
		return null;
	}
}

/**
 * `rmSync` 半途失败后，若目录仍在而标记已被删掉，就把原标记字节静默写回。
 * 标记还在（有的运行时先删子项、标记留到最后）则什么都不做；任何失败一律吞掉。
 */
function restoreManagedMarker(dir: string, raw: string): void {
	const target = join(dir, MANAGED_TMP_MARKER);
	try {
		lstatSync(target);
		return;
	} catch (error) {
		// 只有确认标记确实缺失（ENOENT）才复原；目录本身无权访问（EACCES）时无需瞎写。
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") return;
	}
	const tmp = `${target}.restore.${process.pid}.tmp`;
	try {
		// 写临时文件再 rename，避免留下只写了一半的标记；内容原样，不改 pid/createdAt。
		writeFileSync(tmp, raw, "utf8");
		renameSync(tmp, target);
	} catch {
		try {
			rmSync(tmp, { force: true });
		} catch {
			// 残留临时文件无归属标记，下一轮清扫也不会误删，无需上报。
		}
	}
}

/** 目录里是否有任何条目（不递归）。用于扫描深度到顶时的保守判定。 */
function hasAnyEntry(dir: string): boolean {
	try {
		return readdirSync(dir).length > 0;
	} catch {
		return true;
	}
}

/**
 * 递归检查目录及其内部子项是否在最近一段时间内有过改动。
 * 只要任意嵌套文件/子目录在 `cutoffMs` 之后修改过、超出预算或遇到权限错误，一律保守返回 `false`（不删除）；
 * 扫描到深度上限后仍存在子目录时无法确认更深处没有新写入，同样保守保留。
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
				// 到深度上限后不再递归：只要还有子目录/内容，就无法证明深处没有新写入 → 保留。
				if (current.depth + 1 >= STALE_SCAN_MAX_DEPTH) {
					if (hasAnyEntry(child)) return false;
					continue;
				}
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
 * - 只处理一级真实目录（忽略符号链接），且必须带本项目的归属标记（`MANAGED_TMP_MARKER`）：
 *   目录名前缀仅是预筛，绝不单独作为归属凭据（否则会误删同名无关目录）；
 * - 排除 `process.cwd()` 与调用方 `exclude`（含祖先/子路径）；
 * - 深度检查最近 `maxAgeMs`（默认 30 分钟）内无写入（扫描超出深度上限时按「无法确认即保留」）且无活跃 `.pi/steward-locks/*.sqlite` 锁后才删除；
 * - 受数量与耗时预算约束，任何异常绝不向外抛错。
 */
export function sweepStaleTempDirs(options: SweepStaleTempOptions = {}): SweepStaleTempResult {
	const result: SweepStaleTempResult = {
		removed: [],
		skippedActive: 0,
		skippedLocked: 0,
		skippedBudget: 0,
		skippedUnowned: 0,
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

		// 预算先于读标记：同名前缀目录再多，也不能在归属判定上花掉超过预算的 IO。
		if (result.removed.length >= maxDelete || performance.now() - startedAt >= maxDurationMs) {
			result.skippedBudget += 1;
			break;
		}

		// 归属标记是硬门槛：没有它就不是本项目的临时产物，绝不删除。
		// 顺手留下原始字节：删除半途失败时要用它原样复原。
		const markerBytes = readManagedMarker(fullPath);
		if (markerBytes === null) {
			result.skippedUnowned += 1;
			continue;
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
			// 递归删除可能先删掉标记、再撞上 0500 子目录抛 EACCES（Node 22 实测如此）：
			// 目录还在却没有标记，下一轮就会被误判为无主残留而永久滞留。原样复原标记。
			restoreManagedMarker(fullPath, markerBytes);
		}
	}

	return result;
}
