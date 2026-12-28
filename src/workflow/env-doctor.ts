/**
 * Read-only local environment readiness doctor (`src/workflow/env-doctor.ts`).
 *
 * Designed for `/steward doctor` and `/steward doctor --env`:
 * - 100% local and read-only: never writes files, never creates directories, never spawns real models,
 *   and never makes network/API requests.
 * - Reuses existing authoritative runtime probes (`rackRuntime`, `loadConfigForHost`, `loadTeam`,
 *   `inspectRuntimeVersion`, `sandboxAvailable`) to eliminate double-source drift.
 */

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import type { StewardLanguage } from "../i18n/index.js";
import { ConfigError, loadConfigForHost } from "../project/config.js";
import { globalConfigPath, type StewardPaths } from "../project/paths.js";
import { formatRuntimeDriftDelta, inspectRuntimeVersion, type RuntimeVersionSnapshot } from "../project/runtime-version.js";
import { rackRuntime } from "../rack/host.js";
import { loadTeam } from "../team/team.js";
import type { StewardConfig } from "../team/types.js";
import { sandboxAvailable } from "./readonly.js";

export const MIN_NODE_VERSION = "22.19.0";

export type EnvCheckSeverity = "ok" | "warn" | "error";

export type EnvCheckId =
	| "node"
	| "typescript"
	| "git"
	| "worktree"
	| "config"
	| "runtime_version"
	| "worker_model"
	| "explorer_model"
	| "sandbox";

export interface EnvCheckItem {
	id: EnvCheckId;
	severity: EnvCheckSeverity;
	labelEn: string;
	labelZh: string;
	detailEn?: string;
	detailZh?: string;
}

export type EnvReadinessStatus = "ready" | "ready_with_warnings" | "blocked";

export interface EnvDoctorReport {
	status: EnvReadinessStatus;
	checks: EnvCheckItem[];
	counts: {
		ok: number;
		warn: number;
		error: number;
	};
}

export interface GitProbeResult {
	available: boolean;
	version?: string;
	insideRepo: boolean;
	hasHead: boolean;
	branch?: string;
	detachedHead: boolean;
	worktreeOk: boolean;
	worktreeCount?: number;
	worktreeError?: string;
}

/** Injectable read-only probes for deterministic unit testing. */
export interface EnvDoctorProbes {
	nodeVersion?: string;
	platform?: NodeJS.Platform;
	isSourceEntry?: () => boolean;
	typescriptSupported?: () => boolean;
	distEntry?: () => string | undefined;
	probeGit?: (cwd: string) => GitProbeResult;
	inspectVersion?: () => RuntimeVersionSnapshot;
	sandboxAvailable?: (cwd: string) => boolean;
	globalConfigFile?: string;
}

export function compareSemver(actual: string, minimum: string): number {
	const parse = (v: string): [number, number, number] => {
		const cleaned = v.trim().replace(/^v/i, "").split("-", 1)[0] ?? "";
		const parts = cleaned.split(".").map((p) => Number.parseInt(p, 10));
		return [
			Number.isFinite(parts[0]) ? parts[0]! : 0,
			Number.isFinite(parts[1]) ? parts[1]! : 0,
			Number.isFinite(parts[2]) ? parts[2]! : 0,
		];
	};
	const a = parse(actual);
	const b = parse(minimum);
	for (let i = 0; i < 3; i += 1) {
		if (a[i]! !== b[i]!) return a[i]! > b[i]! ? 1 : -1;
	}
	return 0;
}

function runGitReadOnly(cwd: string, args: string[]): { ok: boolean; stdout: string; stderr: string } {
	try {
		const stdout = execFileSync("git", args, {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			timeout: 3_000,
		}).trim();
		return { ok: true, stdout, stderr: "" };
	} catch (error) {
		const err = error as { stderr?: string | Buffer; message?: string };
		const stderr =
			typeof err.stderr === "string"
				? err.stderr.trim()
				: Buffer.isBuffer(err.stderr)
					? err.stderr.toString("utf8").trim()
					: (err.message ?? "").trim();
		return { ok: false, stdout: "", stderr };
	}
}

export function defaultProbeGit(cwd: string): GitProbeResult {
	const ver = runGitReadOnly(cwd, ["--version"]);
	if (!ver.ok) {
		return {
			available: false,
			insideRepo: false,
			hasHead: false,
			detachedHead: false,
			worktreeOk: false,
			worktreeError: ver.stderr || "git not found on PATH",
		};
	}
	const versionMatch = ver.stdout.match(/git version\s+(\S+)/i);
	const version = versionMatch?.[1] ?? ver.stdout;

	const inside = runGitReadOnly(cwd, ["rev-parse", "--is-inside-work-tree"]);
	if (!inside.ok || inside.stdout !== "true") {
		return {
			available: true,
			version,
			insideRepo: false,
			hasHead: false,
			detachedHead: false,
			worktreeOk: false,
		};
	}

	const head = runGitReadOnly(cwd, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
	const hasHead = head.ok && head.stdout.length > 0;
	const branchRes = hasHead ? runGitReadOnly(cwd, ["symbolic-ref", "--short", "-q", "HEAD"]) : { ok: false, stdout: "", stderr: "" };
	const branch = branchRes.ok && branchRes.stdout ? branchRes.stdout : undefined;
	const detachedHead = hasHead && !branch;

	const wt = runGitReadOnly(cwd, ["worktree", "list", "--porcelain"]);
	const worktreeCount = wt.ok
		? wt.stdout
				.split("\n")
				.filter((line) => line.startsWith("worktree "))
				.length
		: undefined;

	return {
		available: true,
		version,
		insideRepo: true,
		hasHead,
		...(branch ? { branch } : {}),
		detachedHead,
		worktreeOk: wt.ok,
		...(worktreeCount !== undefined ? { worktreeCount } : {}),
		...(!wt.ok && wt.stderr ? { worktreeError: wt.stderr } : {}),
	};
}

function summarizeConfigSource(
	paths: StewardPaths,
	globalFile: string | undefined,
): { en: string; zh: string } {
	const hasTeam = existsSync(paths.config);
	const hasProject = paths.projectConfig !== paths.config && existsSync(paths.projectConfig);
	const hasGlobal = Boolean(globalFile && existsSync(globalFile));
	const partsEn: string[] = [];
	const partsZh: string[] = [];
	if (hasTeam) {
		partsEn.push("team");
		partsZh.push("团队配置");
	}
	if (hasProject) {
		partsEn.push("project");
		partsZh.push("项目配置");
	}
	if (hasGlobal) {
		partsEn.push("global");
		partsZh.push("全局配置");
	}
	if (partsEn.length === 0) {
		return { en: "built-in defaults", zh: "内置默认" };
	}
	return { en: partsEn.join(" + "), zh: partsZh.join(" + ") };
}

/**
 * Inspect local environment readiness without mutating files, spawning models, or calling remote APIs.
 */
export function inspectEnvironmentReadiness(
	paths: StewardPaths,
	probes: EnvDoctorProbes = {},
): EnvDoctorReport {
	const checks: EnvCheckItem[] = [];
	const cwd = paths.projectRoot;

	// 1. Node.js version
	const nodeVersion = probes.nodeVersion ?? process.version;
	const nodeOk = compareSemver(nodeVersion, MIN_NODE_VERSION) >= 0;
	checks.push(
		nodeOk
			? {
					id: "node",
					severity: "ok",
					labelEn: `Node.js ${nodeVersion}`,
					labelZh: `Node.js ${nodeVersion}`,
				}
			: {
					id: "node",
					severity: "error",
					labelEn: `Node.js ${nodeVersion} (requires >= ${MIN_NODE_VERSION})`,
					labelZh: `Node.js ${nodeVersion}（需要 >= ${MIN_NODE_VERSION}）`,
				},
	);

	// 2. TypeScript runtime for rack subprocesses
	const isSource = probes.isSourceEntry ? probes.isSourceEntry() : rackRuntime.isSourceEntry();
	const tsSupported = probes.typescriptSupported ? probes.typescriptSupported() : rackRuntime.typescriptSupported();
	const distEntry = probes.distEntry ? probes.distEntry() : rackRuntime.distEntry();
	if (!isSource) {
		checks.push({
			id: "typescript",
			severity: "ok",
			labelEn: "TypeScript runtime (compiled dist)",
			labelZh: "TypeScript 运行时（已编译 dist）",
		});
	} else if (tsSupported) {
		checks.push({
			id: "typescript",
			severity: "ok",
			labelEn: "TypeScript runtime (native strip-types)",
			labelZh: "TypeScript 运行时（原生 strip-types）",
		});
	} else if (distEntry) {
		checks.push({
			id: "typescript",
			severity: "ok",
			labelEn: "TypeScript runtime (compiled dist/rack/rack.js fallback)",
			labelZh: "TypeScript 运行时（已回退到编译产物 dist/rack/rack.js）",
		});
	} else {
		checks.push({
			id: "typescript",
			severity: "error",
			labelEn: "TypeScript runtime unavailable (node_use_amaro=false, no dist/rack/rack.js)",
			labelZh: "TypeScript 运行时不可用（node_use_amaro=false 且未构建 dist/rack/rack.js）",
			detailEn: "Run `pnpm build` or switch to an official Node.js >= 22.19.0 / 24.x build.",
			detailZh: "请运行 `pnpm build`，或换用官方 Node.js >= 22.19.0 / 24.x 构建。",
		});
	}

	// 3 & 4. Git repository + worktree support (100% read-only)
	const git = probes.probeGit ? probes.probeGit(cwd) : defaultProbeGit(cwd);
	if (!git.available) {
		checks.push({
			id: "git",
			severity: "warn",
			labelEn: "Git not available on PATH (parallel worktree isolation disabled)",
			labelZh: "PATH 中未找到 Git（并行工作树隔离不可用，将退回主目录执行）",
		});
		checks.push({
			id: "worktree",
			severity: "warn",
			labelEn: "Worktree support unavailable (git missing)",
			labelZh: "Worktree 支持不可用（缺少 git）",
		});
	} else if (!git.insideRepo) {
		checks.push({
			id: "git",
			severity: "warn",
			labelEn: "Not a Git repository (writes fall back to main directory)",
			labelZh: "当前目录不是 Git 仓库（写入将退回主目录执行）",
		});
		checks.push({
			id: "worktree",
			severity: "warn",
			labelEn: "Worktree support unavailable (outside Git repository)",
			labelZh: "Worktree 支持不可用（非 Git 仓库）",
		});
	} else if (!git.hasHead) {
		checks.push({
			id: "git",
			severity: "warn",
			labelEn: "Git repository has no commits yet (create an initial commit to enable worktrees)",
			labelZh: "Git 仓库尚无初始提交（创建首次提交后即可启用并行工作树）",
		});
		checks.push({
			id: "worktree",
			severity: "warn",
			labelEn: "Worktree support pending initial commit",
			labelZh: "Worktree 支持待首次提交后可用",
		});
	} else if (git.detachedHead) {
		checks.push({
			id: "git",
			severity: "warn",
			labelEn: "Git repository is in detached HEAD (check out a branch for parallel worktrees)",
			labelZh: "Git 仓库处于 detached HEAD 状态（切到具体分支后可启用并行工作树）",
		});
		checks.push({
			id: "worktree",
			severity: "warn",
			labelEn: "Worktree support disabled on detached HEAD",
			labelZh: "Worktree 支持在 detached HEAD 下未启用",
		});
	} else {
		checks.push({
			id: "git",
			severity: "ok",
			labelEn: git.branch ? `Git repository (${git.branch})` : "Git repository",
			labelZh: git.branch ? `Git 仓库（${git.branch}）` : "Git 仓库",
		});
		if (git.worktreeOk) {
			checks.push({
				id: "worktree",
				severity: "ok",
				labelEn: "Worktree support",
				labelZh: "Worktree 隔离支持",
			});
		} else {
			checks.push({
				id: "worktree",
				severity: "warn",
				labelEn: `Worktree support unavailable${git.worktreeError ? ` (${git.worktreeError})` : ""}`,
				labelZh: `Worktree 隔离不可用${git.worktreeError ? `（${git.worktreeError}）` : ""}`,
			});
		}
	}

	// 5. Team & layered configuration (read-only)
	const globalFile = probes.globalConfigFile !== undefined ? probes.globalConfigFile : globalConfigPath();
	let loadedConfig: StewardConfig | undefined;
	try {
		const res = loadConfigForHost(paths, globalFile);
		loadedConfig = res.config;
		// Verify existing team.json readability without creating it if absent.
		let teamReadError: string | undefined;
		if (existsSync(paths.team)) {
			try {
				loadTeam(paths);
			} catch (err) {
				teamReadError = (err as Error).message;
			}
		}
		if (teamReadError) {
			checks.push({
				id: "config",
				severity: "error",
				labelEn: `Team roster unreadable (${paths.teamName}): ${teamReadError}`,
				labelZh: `团队花名册读取失败（${paths.teamName}）：${teamReadError}`,
			});
		} else if (res.globalError) {
			checks.push({
				id: "config",
				severity: "warn",
				labelEn: `Team configuration (${paths.teamName}; global config degraded: ${res.globalError.message})`,
				labelZh: `团队配置（${paths.teamName}；全局配置降级：${res.globalError.message}）`,
			});
		} else {
			const src = summarizeConfigSource(paths, globalFile);
			checks.push({
				id: "config",
				severity: "ok",
				labelEn: `Team configuration (team: ${paths.teamName}, ${src.en})`,
				labelZh: `团队配置（团队：${paths.teamName}，${src.zh}）`,
			});
		}
	} catch (error) {
		const msg = error instanceof ConfigError ? error.message : (error as Error).message;
		checks.push({
			id: "config",
			severity: "error",
			labelEn: `Team configuration invalid: ${msg}`,
			labelZh: `团队配置无效：${msg}`,
		});
	}

	// 6. Runtime version & drift
	const ver = probes.inspectVersion ? probes.inspectVersion() : inspectRuntimeVersion(undefined, { fresh: true });
	if (ver.drifted) {
		const loadedShort = ver.loadedCommit?.slice(0, 8) ?? "unknown";
		const headShort = ver.sourceHead?.slice(0, 8) ?? "unknown";
		const delta = formatRuntimeDriftDelta(ver);
		checks.push({
			id: "runtime_version",
			severity: "warn",
			labelEn: `Runtime version drift (loaded ${loadedShort} vs HEAD ${headShort}, ${delta})`,
			labelZh: `运行时版本漂移（已加载 ${loadedShort} vs HEAD ${headShort}，${delta}）`,
		});
	} else {
		checks.push({
			id: "runtime_version",
			severity: "ok",
			labelEn: `Runtime version (${ver.summary})`,
			labelZh: `运行时版本（${ver.summary}）`,
		});
	}

	// 7 & 8. Worker & Explorer model configuration (local config inspection only, zero API probes)
	const workerSpec = loadedConfig?.roleModels?.worker?.trim();
	const explorerSpec = loadedConfig?.roleModels?.explorer?.trim();
	checks.push({
		id: "worker_model",
		severity: "ok",
		labelEn: workerSpec
			? `Worker model configured (${workerSpec})`
			: "Worker model configured (inherits active Pi session model)",
		labelZh: workerSpec
			? `Worker 模型已配置（${workerSpec}）`
			: "Worker 模型已就绪（默认继承当前 Pi 会话模型）",
	});
	checks.push({
		id: "explorer_model",
		severity: "ok",
		labelEn: explorerSpec
			? `Explorer model configured (${explorerSpec})`
			: "Explorer model configured (inherits active Pi session model)",
		labelZh: explorerSpec
			? `Explorer 模型已配置（${explorerSpec}）`
			: "Explorer 模型已就绪（默认继承当前 Pi 会话模型）",
	});

	// 9. Read-only execution sandbox (bwrap vs allowlist fallback)
	const sandboxEnabled = loadedConfig?.readonlySandbox !== false;
	const hasSandbox = sandboxEnabled
		? probes.sandboxAvailable
			? probes.sandboxAvailable(cwd)
			: sandboxAvailable(cwd)
		: false;
	if (!sandboxEnabled) {
		checks.push({
			id: "sandbox",
			severity: "warn",
			labelEn: "Read-only execution sandbox disabled in config (falls back to allowlist)",
			labelZh: "只读执行沙箱已在配置中关闭（退回严格只读白名单）",
		});
	} else if (hasSandbox) {
		checks.push({
			id: "sandbox",
			severity: "ok",
			labelEn: "Read-only execution sandbox (bwrap)",
			labelZh: "只读执行沙箱可用（bwrap）",
		});
	} else {
		const platform = probes.platform ?? process.platform;
		const reasonEn = platform !== "linux" ? `non-Linux (${platform})` : "bwrap unavailable or user namespaces restricted";
		const reasonZh = platform !== "linux" ? `非 Linux 平台（${platform}）` : "未安装 bwrap 或容器禁用了 user namespace";
		checks.push({
			id: "sandbox",
			severity: "warn",
			labelEn: `Read-only execution falls back to allowlist (${reasonEn})`,
			labelZh: `只读执行退回严格白名单（${reasonZh}）`,
		});
	}

	const counts = { ok: 0, warn: 0, error: 0 };
	for (const item of checks) {
		counts[item.severity] += 1;
	}
	const status: EnvReadinessStatus =
		counts.error > 0 ? "blocked" : counts.warn > 0 ? "ready_with_warnings" : "ready";

	return { status, checks, counts };
}

/** Format a bilingual, concise terminal-friendly `Steward Environment` readiness report. */
export function formatEnvironmentReadinessReport(
	report: EnvDoctorReport,
	lang: StewardLanguage,
): string {
	const zh = lang === "zh";
	const lines: string[] = [zh ? "Steward 运行环境检查" : "Steward Environment", ""];
	for (const item of report.checks) {
		const icon = item.severity === "ok" ? "✓" : item.severity === "warn" ? "⚠" : "✗";
		lines.push(`  ${icon} ${zh ? item.labelZh : item.labelEn}`);
		const detail = zh ? item.detailZh : item.detailEn;
		if (detail) lines.push(`    ${detail}`);
	}
	lines.push("");
	if (report.status === "ready") {
		lines.push(zh ? "Ready to start · 环境就绪，可以开始使用" : "Ready to start");
	} else if (report.status === "ready_with_warnings") {
		lines.push(
			zh
				? `环境基本就绪（含 ${report.counts.warn} 项提示，可直接使用）`
				: `Ready to start (${report.counts.warn} warning${report.counts.warn === 1 ? "" : "s"})`,
		);
	} else {
		lines.push(
			zh
				? `环境未就绪（存在 ${report.counts.error} 项阻断问题）`
				: `Not ready (${report.counts.error} blocking issue${report.counts.error === 1 ? "" : "s"})`,
		);
	}
	return lines.join("\n");
}
