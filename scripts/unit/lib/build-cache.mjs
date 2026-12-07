import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	cpSync,
	existsSync,
	lstatSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	readlinkSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export const CACHE_PREFIX = "steward-unit-cache-";
export const CACHE_READY_MARKER = ".steward-unit-ready.json";
export const CACHE_KEEP_RECENT = 12;
export const CACHE_PRUNE_MIN_AGE_MS = 10 * 60 * 1000;

const tscBin = process.platform === "win32" ? "tsc.cmd" : "tsc";

/**
 * 解析当前工作区可用的 `node_modules` 目录（优先当前目录，缺失时向上回溯主仓或通过
 * `git rev-parse --git-common-dir` 定位主仓 `node_modules`，兼容手工或历史隔离 worktree）。
 */
export function resolveNodeModulesDir(startRoot) {
	let cur = startRoot;
	while (true) {
		const candidate = join(cur, "node_modules");
		if (existsSync(join(candidate, ".bin", tscBin))) return candidate;
		const parent = dirname(cur);
		if (parent === cur) break;
		cur = parent;
	}
	try {
		const commonDir = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
			cwd: startRoot,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		if (commonDir) {
			const candidate = join(dirname(commonDir), "node_modules");
			if (existsSync(join(candidate, ".bin", tscBin))) return candidate;
		}
	} catch {
		// 非 git 目录或 git 不可用时退回默认路径。
	}
	return join(startRoot, "node_modules");
}

/**
 * 极速抽检 `node_modules` 中的悬空软链（顶层含 `@scope/*`、`.bin/*` 与 `.pnpm/node_modules/*` 含 `@scope/*`）。
 * 防止临时校验目录清理后留下悬空 `.pnpm` 提升软链，导致 `tsc` 爆出数百条误导性代码错误。
 */
export function findBrokenNodeModulesSymlinks(modulesDir, limit = 5) {
	let total = 0;
	const samples = [];
	const inspectDir = (dirPath, descendScopes) => {
		let entries;
		try {
			entries = readdirSync(dirPath);
		} catch {
			return;
		}
		for (const name of entries) {
			if (name.startsWith(".")) continue;
			const full = join(dirPath, name);
			let stat;
			try {
				stat = lstatSync(full);
			} catch {
				continue;
			}
			if (stat.isSymbolicLink()) {
				if (!existsSync(full)) {
					total += 1;
					if (samples.length < limit) {
						let target = "?";
						try {
							target = readlinkSync(full);
						} catch {
							// 忽略无法读取的链接目标。
						}
						samples.push({ path: full, target });
					}
				}
				continue;
			}
			if (descendScopes && name.startsWith("@") && stat.isDirectory()) {
				inspectDir(full, false);
			}
		}
	};
	inspectDir(modulesDir, true);
	inspectDir(join(modulesDir, ".bin"), false);
	inspectDir(join(modulesDir, ".pnpm", "node_modules"), true);
	return { total, samples };
}

/** 启动前校验依赖目录无悬空软链；发现断链时立即以明确环境诊断失败。 */
export function assertHealthyNodeModules(modulesDir) {
	const broken = findBrokenNodeModulesSymlinks(modulesDir, 5);
	if (broken.total === 0) return;
	const preview = broken.samples.map((item) => `  - ${item.path} -> ${item.target}`).join("\n");
	const more = broken.total > broken.samples.length ? `\n  … 另有 ${broken.total - broken.samples.length} 条断链` : "";
	throw new Error(
		`环境异常：检测到 ${modulesDir} 存在 ${broken.total} 条悬空符号链接（常见原因：临时目录整目录软链主仓 node_modules 后运行 pnpm 改写了 .pnpm）：\n${preview}${more}\n请先在主仓执行 \`pnpm install --frozen-lockfile\` 修复依赖后再运行测试。`,
	);
}

/**
 * 复用一个既有 buildDir 时，node_modules 可能已经是链接、甚至是指向已删目标的悬挂链接。
 * 这里不能用 existsSync 判「有效」：它在目标不可访问（EACCES）时同样返回 false，
 * 所以统一用能拿到错误码的 lstat/stat 判定：
 *   missing  → 新建链接
 *   dangling → 目标确实不存在（ENOENT），链接可以安全删掉重建
 *   link     → 指向可访问的目录，原样复用
 *   path     → 实体目录，一个字都不动
 *   denied   → 目标不可访问（EACCES/EPERM）：绝不删除，报错让人去确认
 */
export function ensureNodeModulesLink(targetBuildDir, modulesDir) {
	const modulesLink = join(targetBuildDir, "node_modules");
	let modulesLinkState = "missing";
	try {
		const stats = lstatSync(modulesLink);
		if (stats.isSymbolicLink()) modulesLinkState = "link";
		else if (stats.isDirectory()) modulesLinkState = "path";
		else throw new Error(`${modulesLink} 已存在但不是目录也不指向目录，请先清理后再跑单测`);
	} catch (error) {
		if (error.code !== "ENOENT") throw error;
	}
	if (modulesLinkState === "link") {
		let target;
		try {
			target = statSync(modulesLink);
		} catch (error) {
			if (error.code === "ENOENT") modulesLinkState = "dangling";
			else if (error.code === "EACCES" || error.code === "EPERM")
				throw new Error(
					`${modulesLink} 指向的目标暂时无法访问（${error.code}），很可能只是权限问题（目标暂无访问权限，不删除已有链接）。请确认目标目录可读，或先手动处理这个链接再跑单测`,
				);
			else throw error;
		}
		if (target && !target.isDirectory()) throw new Error(`${modulesLink} 指向的不是目录，请先清理后再跑单测`);
	}
	if (modulesLinkState === "dangling") rmSync(modulesLink, { force: true });
	if (modulesLinkState === "missing" || modulesLinkState === "dangling") {
		symlinkSync(modulesDir, modulesLink, "dir");
	}
}

/** 计算 src/、tsconfig.json、package.json、node_modules 路径与 Node 版本的确定性指纹。 */
export function computeBuildFingerprint(projectRoot, modulesDir) {
	const hash = createHash("sha256");
	hash.update("steward-unit-cache-v1\0");
	hash.update(`${process.version}\0`);
	let resolvedModules = modulesDir;
	try {
		resolvedModules = realpathSync(modulesDir);
	} catch {
		// 退回原始路径
	}
	hash.update(`${resolvedModules}\0`);

	for (const metaFile of ["tsconfig.json", "package.json", "pnpm-lock.yaml", "package-lock.json", "yarn.lock", "bun.lock", "bun.lockb"]) {
		const full = join(projectRoot, metaFile);
		if (!existsSync(full)) continue;
		hash.update(`meta:${metaFile}\0`);
		hash.update(readFileSync(full));
		hash.update("\0");
	}
	const tsPkg = join(modulesDir, "typescript", "package.json");
	if (existsSync(tsPkg)) {
		hash.update("meta:typescript/package.json\0");
		hash.update(readFileSync(tsPkg));
		hash.update("\0");
	}

	const srcRoot = join(projectRoot, "src");
	const files = [];
	const walk = (dir, relPrefix) => {
		const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
		for (const entry of entries) {
			const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
			const full = join(dir, entry.name);
			if (entry.isDirectory()) {
				walk(full, rel);
			} else if (entry.isSymbolicLink()) {
				files.push({ rel, full, kind: "link" });
			} else if (entry.isFile()) {
				files.push({ rel, full, kind: "file" });
			}
		}
	};
	if (existsSync(srcRoot)) {
		walk(srcRoot, "");
	}
	for (const item of files) {
		hash.update(`${item.kind}:${item.rel}\0`);
		if (item.kind === "link") {
			hash.update(readlinkSync(item.full));
		} else {
			hash.update(readFileSync(item.full));
		}
		hash.update("\0");
	}
	return hash.digest("hex").slice(0, 20);
}

export function isCacheReady(cacheDir) {
	try {
		const st = lstatSync(cacheDir);
		if (!st.isDirectory() || st.isSymbolicLink()) return false;
		if (!existsSync(join(cacheDir, CACHE_READY_MARKER))) return false;
		if (!existsSync(join(cacheDir, "index.js"))) return false;
		const modStat = statSync(join(cacheDir, "node_modules"));
		if (!modStat.isDirectory()) return false;
		return true;
	} catch {
		return false;
	}
}

export function touchCacheDir(cacheDir) {
	try {
		const now = new Date();
		utimesSync(cacheDir, now, now);
	} catch {
		// 刷新 mtime 失败不影响使用缓存。
	}
}

export function compileIntoDir(targetDir, projectRoot, modulesDir) {
	execFileSync(
		join(modulesDir, ".bin", tscBin),
		["--noEmit", "false", "--outDir", targetDir, "--declaration", "false", "--sourceMap", "false"],
		{ cwd: projectRoot, stdio: "inherit" },
	);
	const promptsSrc = join(projectRoot, "src/prompts");
	const promptsDst = join(targetDir, "prompts");
	for (const name of readdirSync(promptsSrc)) {
		if (name.endsWith(".md") && name !== "AGENTS.md") {
			cpSync(join(promptsSrc, name), join(promptsDst, name));
		}
	}
	ensureNodeModulesLink(targetDir, modulesDir);
}

export async function markBuildTempDir(targetDir) {
	try {
		const marker = { version: 1, tool: "pi-steward", pid: process.pid, createdAt: new Date().toISOString() };
		const target = join(targetDir, ".steward-tmp-owner.json");
		const tmp = `${target}.${process.pid}.tmp`;
		writeFileSync(tmp, `${JSON.stringify(marker)}\n`, "utf8");
		renameSync(tmp, target);
	} catch {
		// 标记失败不影响单测本身，只是残留目录少了一道自动回收。
	}
}

export function pruneOldBuildCaches(cacheBaseDir, activeBuildDir, options = {}) {
	const keepRecent = options.keepRecent ?? CACHE_KEEP_RECENT;
	const minAgeMs = options.minAgeMs ?? CACHE_PRUNE_MIN_AGE_MS;
	const now = options.now ?? Date.now();
	const removed = [];
	try {
		const entries = readdirSync(cacheBaseDir)
			.filter((name) => name.startsWith(CACHE_PREFIX))
			.map((name) => {
				const full = join(cacheBaseDir, name);
				try {
					const st = lstatSync(full);
					if (!st.isDirectory() || st.isSymbolicLink()) return undefined;
					return { full, mtimeMs: st.mtimeMs };
				} catch {
					return undefined;
				}
			})
			.filter(Boolean)
			.sort((a, b) => b.mtimeMs - a.mtimeMs);

		for (let i = keepRecent; i < entries.length; i += 1) {
			const item = entries[i];
			if (item.full === activeBuildDir) continue;
			if (now - item.mtimeMs < minAgeMs) continue;
			try {
				rmSync(item.full, { recursive: true, force: true });
				removed.push(item.full);
			} catch {
				// 并发占用或权限异常直接跳过。
			}
		}
	} catch {
		// 缓存淘汰绝不影响测试结果。
	}
	return removed;
}

/**
 * 解析并准备本次单测的编译产物目录：
 * - 显式传 `--skip-build` 或 `STEWARD_UNIT_BUILD` 时沿用既有外部/跳过路径；
 * - `--no-cache` 时走临时独占目录（调用方在退出时清理）；
 * - 默认按源码内容指纹命中或原子发布共享构建缓存，并发运行互不踩踏。
 */
export async function resolveUnitBuild(options) {
	const {
		root,
		nodeModulesDir,
		skipBuild = false,
		noCache = false,
		envBuildDir,
		cacheBaseDir = tmpdir(),
		compile = compileIntoDir,
		markTempDir = markBuildTempDir,
		onBeforePublish,
	} = options;

	if (skipBuild || envBuildDir) {
		const buildDir = envBuildDir ?? (skipBuild ? join(tmpdir(), "steward-unit") : mkdtempSync(join(tmpdir(), "steward-unit-")));
		if (!skipBuild) {
			compile(buildDir, root, nodeModulesDir);
		} else {
			ensureNodeModulesLink(buildDir, nodeModulesDir);
		}
		return { buildDir, ephemeral: false, cacheHit: false };
	}

	if (noCache) {
		const buildDir = mkdtempSync(join(tmpdir(), "steward-unit-"));
		await markTempDir(buildDir);
		compile(buildDir, root, nodeModulesDir);
		return { buildDir, ephemeral: true, cacheHit: false };
	}

	const fingerprint = computeBuildFingerprint(root, nodeModulesDir);
	const cacheDir = join(cacheBaseDir, `${CACHE_PREFIX}${fingerprint}`);
	if (isCacheReady(cacheDir)) {
		touchCacheDir(cacheDir);
		return { buildDir: cacheDir, ephemeral: false, cacheHit: true, fingerprint };
	}

	const stageDir = mkdtempSync(join(cacheBaseDir, "steward-unit-build-"));
	let cleanupStage = true;
	try {
		await markTempDir(stageDir);
		compile(stageDir, root, nodeModulesDir);
		writeFileSync(
			join(stageDir, CACHE_READY_MARKER),
			`${JSON.stringify({ version: 1, fingerprint, createdAt: new Date().toISOString() })}\n`,
			"utf8",
		);
		onBeforePublish?.({ stageDir, cacheDir, fingerprint });
		try {
			renameSync(stageDir, cacheDir);
			cleanupStage = false;
			touchCacheDir(cacheDir);
			return { buildDir: cacheDir, ephemeral: false, cacheHit: false, fingerprint };
		} catch (error) {
			if ((error.code === "EEXIST" || error.code === "ENOTEMPTY" || error.code === "EPERM") && isCacheReady(cacheDir)) {
				// 并发进程先一步发布了同一指纹的缓存，安全复用对方产物并清掉自己的暂存目录。
				try {
					rmSync(stageDir, { recursive: true, force: true });
				} catch {
					// 清理失败不阻断已命中缓存；暂存目录已带归属标记，后续可自动回收。
				}
				cleanupStage = false;
				touchCacheDir(cacheDir);
				return { buildDir: cacheDir, ephemeral: false, cacheHit: true, fingerprint };
			}
			// 缓存目标不可覆盖时退回本次独占暂存目录，由调用方退出时自动清理。
			cleanupStage = false;
			return { buildDir: stageDir, ephemeral: true, cacheHit: false, fingerprint };
		}
	} finally {
		if (cleanupStage) {
			try {
				rmSync(stageDir, { recursive: true, force: true });
			} catch {
				// 清理异常不得掩盖编译原错；暂存目录已提前打归属标记，超龄后自动回收。
			}
		}
	}
}
