import { execFileSync, spawn } from "node:child_process";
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

/**
 * 校验外部提供的构建目录真的可复用：必须是目录且含编译产物 `index.js`。
 * 不校验 `node_modules`：链接缺失时由 `ensureNodeModulesLink` 补建，但目录本身不能是空的。
 * 失败抛出带操作指引的错误，而不是靠后续 `symlinkSync` 撞出一个裸 ENOENT 栈。
 */
function assertReusableBuildDir(buildDir, source) {
	let st;
	try {
		st = statSync(buildDir);
	} catch (error) {
		throw new Error(`${source} 指向的构建目录不可用（${error.code ?? error.message}）：${buildDir}`);
	}
	if (!st.isDirectory()) throw new Error(`${source} 指向的不是目录：${buildDir}`);
	if (!existsSync(join(buildDir, "index.js"))) {
		throw new Error(`${source} 指向的目录缺少编译产物 index.js，请先完整跑一次构建：${buildDir}`);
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

/**
 * 中断收口要收拾的两类现场：
 * - `inflightCompile`：正在跑的编译子进程（POSIX 下 detached 建组，组长 pid 就是它的 pid）；
 * - `inflightStage`：本次进程独占、尚未发布的临时编译目录（`owned` 显式记录归属，
 *   不靠路径字符串猜：缓存目录自己在 `node_modules` 下的真实场景也必须清干净，
 *   而外部 `STEWARD_UNIT_BUILD` 与共享缓存一律保留）。
 */
let inflightCompile;
let inflightStage;

/**
 * 显式子进程闸门（仅测试用）：把真实编译包进一层等待进程，收到测试放行文件前一直活着，
 * 让「编译子进程仍在跑」这一刻可被确定命中，不靠 sleep 猜窗口。
 */
const COMPILE_GATE_WRAPPER = [
	'const fs = require("node:fs");',
	'const { spawn } = require("node:child_process");',
	'const ready = process.env.PI_UNIT_GATE_READY;',
	'const go = process.env.PI_UNIT_GATE_GO;',
	'const cmd = JSON.parse(process.env.PI_UNIT_GATE_CMD);',
	"const parentPid = process.ppid;",
	'const handshakeMs = Number(process.env.PI_UNIT_GATE_TIMEOUT_MS || 2500);',
	"const startedAt = Date.now();",
	'fs.writeFileSync(ready, String(process.pid), "utf8");',
	"let spawned = null;",
	"const timer = setInterval(() => {",
	"\t// 闸门被弃置：父进程（单测 runner）被杀或已退出时变成孤儿进程，必须自愈退出，",
	"\t// 并把已经拉起的编译子进程一起带走，别让对方长期驻留继续写构建目录。",
	"\tif (process.ppid !== parentPid) {",
	"\t\tclearInterval(timer);",
	'\t\ttry { spawned?.kill("SIGKILL"); } catch {}',
	"\t\tprocess.exit(0);",
	"\t}",
	"\t// 闸门被弃置的另一种形态：runner 还活着（被挂起或调度停滞）但握手迟迟不到，同样要自愈退出；",
	"\t// 以非 0 退出码收场，避免空产物被当成编译成功发布。",
	"\tif (!spawned && Date.now() - startedAt > handshakeMs) {",
	"\t\tclearInterval(timer);",
	'\t\tprocess.stderr.write("闸门握手超时（" + handshakeMs + "ms 内未收到 go），自适应退出\\n");',
	"\t\tprocess.exit(2);",
	"\t}",
	'\tif (spawned || !fs.existsSync(go)) return;',
	'\tspawned = spawn(cmd.bin, cmd.args, { stdio: "inherit" });',
	'\tspawned.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));',
	'\tspawned.on("error", () => process.exit(1));',
	"}, 25);",
].join("\n");

/** 子进程 pid 是否真的是一个进程组的组长（负 PID 组杀的前提）；组长已退但组内还有活口时也返回 true。 */
function groupAlive(pid) {
	if (process.platform === "win32" || !Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(-pid, 0);
		return true;
	} catch {
		return false;
	}
}

/**
 * 按进程组收掉编译子进程：先确认子进程就是组长再发负 PID 信号，
 * 避免把宿主的进程组一起打掉；组不可用时回退为收掉子进程本身，并把「未完全回收」报给调用方。
 */
function killProcessGroup(child) {
	if (!child) return true;
	if (process.platform === "win32") {
		try {
			child.kill("SIGKILL");
		} catch {
			// 已退出。
		}
		return true;
	}
	const leader = groupAlive(child.pid);
	if (leader) {
		try {
			process.kill(-child.pid, "SIGKILL");
		} catch {
			// 信号到达前组已退出。
		}
		return true;
	}
	try {
		child.kill("SIGKILL");
	} catch {
		// 已退出。
	}
	return child.exitCode !== null || child.signalCode !== null;
}

/**
 * 组杀之后组内成员（尤其孙进程）不会瞬时消失：退出信号与「退组」之间还有调度窗口。
 * 这里按 25ms 退避、总时长 ≤300ms 有界轮询，等组真正散掉再判定，避免把正常回收误报成孤儿。
 */
async function waitForGroupGone(pid, timeoutMs = 300) {
	if (process.platform === "win32" || !Number.isInteger(pid) || pid <= 0) return true;
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (!groupAlive(pid)) return true;
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	return !groupAlive(pid);
}

function waitForExit(child, timeoutMs = 2_000) {
	if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
	return new Promise((resolve) => {
		const timer = setTimeout(() => resolve(false), timeoutMs);
		child.once("exit", () => {
			clearTimeout(timer);
			resolve(true);
		});
	});
}

/**
 * 中断收口：先杀编译子进程组，再清掉仅属于本次进程的临时编译目录。
 * 返回未能确认回收的告警（调用方把它们并进中断汇总）；共享缓存与外部 `STEWARD_UNIT_BUILD`
 * 只杀子进程、不删目录。
 */
export async function abortInflightBuild() {
	const warnings = [];
	const inflight = inflightCompile;
	inflightCompile = undefined;
	if (inflight) {
		const { child } = inflight;
		const killedByGroup = killProcessGroup(child);
		const exited = await waitForExit(child);
		const groupGone = process.platform === "win32" ? true : await waitForGroupGone(child.pid);
		if (!exited || !groupGone || (!killedByGroup && process.platform !== "win32")) {
			warnings.push(`编译子进程未能确认回收（pid=${child.pid ?? "unknown"}）：中断收口可能遗留孤儿`);
		}
	}
	const stage = inflightStage;
	inflightStage = undefined;
	if (stage?.owned) {
		try {
			rmSync(stage.dir, { recursive: true, force: true });
		} catch {
			warnings.push(`临时编译目录未能清理：${stage.dir}`);
		}
	}
	return warnings;
}

export async function compileIntoDir(targetDir, projectRoot, modulesDir) {
	const bin = join(modulesDir, ".bin", tscBin);
	const args = ["--noEmit", "false", "--outDir", targetDir, "--declaration", "false", "--sourceMap", "false"];
	const gate = process.env.PI_UNIT_COMPILE_GATE;
	// POSIX 下统一 detached 建组（子进程即组长），中断收口才能一次收掉它拉起的 tsc / 包装进程。
	const detached = process.platform !== "win32";
	const child = gate
		? spawn(process.execPath, ["-e", COMPILE_GATE_WRAPPER], {
				cwd: projectRoot,
				stdio: "inherit",
				detached,
				env: {
					...process.env,
					PI_UNIT_GATE_READY: `${gate}.ready`,
					PI_UNIT_GATE_GO: `${gate}.go`,
					PI_UNIT_GATE_CMD: JSON.stringify({ bin, args }),
				},
			})
		: spawn(bin, args, { cwd: projectRoot, stdio: "inherit", detached });
	// 建组失败时 pid 不是组长，收口改走单进程信号，并在汇总里报「未完全回收」。
	const groupLeader = detached ? groupAlive(child.pid) : true;
	inflightCompile = { child, groupLeader };
	const exit = await new Promise((resolve, reject) => {
		child.once("error", reject);
		child.once("exit", (code, signal) => resolve({ code, signal }));
	});
	inflightCompile = undefined;
	if (exit.code !== 0) throw new Error(`tsc 编译失败（exit ${exit.code ?? exit.signal}）`);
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
 * - `STEWARD_UNIT_BUILD` 指向的既有快照只复用、不重编（目录归调用方所有，中断时也不删）；
 * - `--skip-build` 只复用最近一次指纹命中的构建缓存，命中不了就明确报错，绝不在固定路径上
 *   造一个空目录或悬空软链冒充“构建产物”；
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

	if (envBuildDir) {
		// 外部指定的构建目录归调用方所有：只校验、不重编，中断时只杀子进程，不删这份既有快照。
		assertReusableBuildDir(envBuildDir, "STEWARD_UNIT_BUILD");
		ensureNodeModulesLink(envBuildDir, nodeModulesDir);
		return { buildDir: envBuildDir, ephemeral: false, cacheHit: false };
	}

	const fingerprint = computeBuildFingerprint(root, nodeModulesDir);
	const cacheDir = join(cacheBaseDir, `${CACHE_PREFIX}${fingerprint}`);
	if (skipBuild) {
		// 「跳过编译」的唯一合法语义是复用已有产物：按指纹找回上次发布的那份缓存。
		// 以前这里落到写死的 /tmp/steward-unit，构建缓存改为内容寻址后它永远是空目录，
		// 于是 ensureNodeModulesLink 对着不存在的目录 symlinkSync，抛出裸 ENOENT 栈。
		if (isCacheReady(cacheDir)) {
			touchCacheDir(cacheDir);
			return { buildDir: cacheDir, ephemeral: false, cacheHit: true, fingerprint };
		}
		throw new Error(
			`--skip-build 未找到可复用的构建产物（按源码指纹期望缓存 ${cacheDir}）。请先不带 --skip-build 跑一次以生成缓存，或用 STEWARD_UNIT_BUILD 指向既有构建目录`,
		);
	}

	if (noCache) {
		const buildDir = mkdtempSync(join(tmpdir(), "steward-unit-"));
		await markTempDir(buildDir);
		// 本次进程独占这份临时产物：中断收口可以整份删掉。
		inflightStage = { dir: buildDir, owned: true };
		try {
			await compile(buildDir, root, nodeModulesDir);
		} finally {
			inflightStage = undefined;
		}
		return { buildDir, ephemeral: true, cacheHit: false };
	}

	if (isCacheReady(cacheDir)) {
		touchCacheDir(cacheDir);
		return { buildDir: cacheDir, ephemeral: false, cacheHit: true, fingerprint };
	}

	const stageDir = mkdtempSync(join(cacheBaseDir, "steward-unit-build-"));
	let cleanupStage = true;
	try {
		await markTempDir(stageDir);
		inflightStage = { dir: stageDir, owned: true };
		try {
			await compile(stageDir, root, nodeModulesDir);
		} finally {
			inflightStage = undefined;
		}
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
