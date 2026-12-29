import type { BilingualText, OrdonLanguage } from "../../i18n/index.js";
import type { ConfigPatch } from "../../project/config.js";
import type { OrdonConfig } from "../../team/types.js";
import {
	formatDurationMs,
	formatRatio,
	formatTokenCount,
	offLabel,
	parseDurationLabel,
	unlimitedLabel,
} from "./format.js";
import { PANEL_MAX_ENUMERATED_DEPTH } from "./types.js";

export interface DurationSettingMeta {
	/** Unit in milliseconds when the user enters a bare integer in the editor (1_000 for seconds, 60_000 for minutes). */
	unitMs: number;
	/** Minimum positive duration in milliseconds. */
	minMs: number;
	/** Maximum duration in milliseconds. */
	maxMs: number;
	/** Coarse step size in milliseconds for `←`/`→` stepping at/above one full step. */
	stepMs: number;
	/** Whether `0` is allowed (Off / Unlimited). */
	allowZeroOff?: boolean;
	/** Read the exact stored millisecond value from config. */
	getMs: (cfg: OrdonConfig) => number;
	/** Build a ConfigPatch from an exact millisecond value. */
	toPatchMs: (ms: number) => ConfigPatch;
}

export interface NumericSettingSpec {
	id: string;
	title: BilingualText;
	description: BilingualText;
	min: number;
	max: number;
	step: number;
	allowZeroOff?: boolean;
	zeroHint?: BilingualText;
	unitName: BilingualText;
	getDisplayInt: (cfg: OrdonConfig) => number;
	formatDisplay: (cfg: OrdonConfig, lang: OrdonLanguage) => string;
	toPatch: (intVal: number) => ConfigPatch;
	/** Exact millisecond metadata for duration settings so sub-unit values (e.g. `30s` / `500ms`) are never silently rounded or zeroed. */
	duration?: DurationSettingMeta;
}

export const NUMERIC_SPECS: readonly NumericSettingSpec[] = [
	{
		id: "memberCompaction.triggerRatio",
		title: { en: "Member Compaction Trigger Ratio (%)", zh: "员工原生压缩触发比例 (%)" },
		description: {
			en: "Auto-compaction threshold as % of model context window (default 70%; 0 = Off / Pi default)",
			zh: "Pi 原生自动压缩触发上限（占当前模型上下文窗口百分比；默认 70%，0 = 关闭并沿用 Pi 默认）",
		},
		min: 10,
		max: 99,
		step: 5,
		allowZeroOff: true,
		zeroHint: { en: "0 = Off (Pi default)", zh: "0 = 关闭 (Pi 默认)" },
		unitName: { en: "%", zh: "%" },
		getDisplayInt: (cfg) => (cfg.memberCompaction.triggerRatio <= 0 ? 0 : Math.round(cfg.memberCompaction.triggerRatio * 100)),
		formatDisplay: (cfg, lang) => formatRatio(cfg.memberCompaction.triggerRatio, lang),
		toPatch: (n) => ({ memberCompaction: { triggerRatio: n === 0 ? 0 : n / 100 } }),
	},
	{
		id: "memberCompaction.maxTokens",
		title: { en: "Member Compaction Max Tokens (k)", zh: "员工原生压缩 Token 硬顶 (k)" },
		description: {
			en: "Optional absolute token ceiling in thousands (k) for large-window models; tighter of ratio & ceiling applies (0 = Unlimited)",
			zh: "可选的绝对 token 上限（单位 k，适合 1M 大窗口模型防 70% 过高；与比例上限取更紧者，0 = 不限）",
		},
		min: 10,
		max: 2_000,
		step: 10,
		allowZeroOff: true,
		zeroHint: { en: "0 = Unlimited", zh: "0 = 不限" },
		unitName: { en: "k tokens", zh: "k tokens" },
		getDisplayInt: (cfg) => (cfg.memberCompaction.maxTokens ? Math.max(10, Math.round(cfg.memberCompaction.maxTokens / 1_000)) : 0),
		formatDisplay: (cfg, lang) => formatTokenCount(cfg.memberCompaction.maxTokens, unlimitedLabel(lang)),
		toPatch: (n) => ({ memberCompaction: { maxTokens: n === 0 ? null : n * 1_000 } }),
	},
	{
		id: "cloneInlineTokenLimit",
		title: { en: "Clone / Role-Switch Distill Limit (k)", zh: "克隆/换角蒸馏阈值 (k)" },
		description: {
			en: "Inline token limit in thousands (k) before cloneFrom / role-switch knowledge is summarized via Pi",
			zh: "cloneFrom 与跨角色切换提取知识的直通 token 上限（单位 k），超出后自动经 Pi 摘要压缩",
		},
		min: 1,
		max: 1_000,
		step: 10,
		unitName: { en: "k tokens", zh: "k tokens" },
		getDisplayInt: (cfg) => Math.max(1, Math.round(cfg.cloneInlineTokenLimit / 1_000)),
		formatDisplay: (cfg) => formatTokenCount(cfg.cloneInlineTokenLimit, "50k"),
		toPatch: (n) => ({ cloneInlineTokenLimit: n * 1_000 }),
	},
	{
		id: "maxTeamSize",
		title: { en: "Max Team Size", zh: "团队人数硬上限" },
		description: {
			en: "Hard cap on active team members; hire requests exceeding this cap are rejected outright",
			zh: "团队在岗总人数上限，超限的 hire 申请会整批拒绝",
		},
		min: 1,
		max: 500,
		step: 5,
		unitName: { en: "members", zh: "人" },
		getDisplayInt: (cfg) => cfg.maxTeamSize,
		formatDisplay: (cfg) => String(cfg.maxTeamSize),
		toPatch: (n) => ({ maxTeamSize: n }),
	},
	{
		id: "maxDepartmentDepth",
		title: { en: "Max Department Depth", zh: "最大嵌套部门层级" },
		description: {
			en: "Allowed department nesting depth (default 2: Boss → L1 Dept → L2 Sub-dept → Staff, i.e. 3 tiers with 2 manager levels)",
			zh: "允许的部门嵌套深度（默认 2：boss → 一级部门 → 二级子部门 → 员工，共 3 层架构、2 级部长）",
		},
		min: 1,
		max: PANEL_MAX_ENUMERATED_DEPTH,
		step: 1,
		unitName: { en: "levels", zh: "级" },
		getDisplayInt: (cfg) => cfg.maxDepartmentDepth,
		formatDisplay: (cfg) => String(cfg.maxDepartmentDepth),
		toPatch: (n) => ({ maxDepartmentDepth: n }),
	},
	{
		id: "directSpanRemindThreshold",
		title: { en: "Dept Split Reminder Threshold", zh: "划分部门直属提醒人数" },
		description: {
			en: "Soft reminder to organize into departments once direct reports reach this count (default 8; 0 = Off; standing direct pools count at 80%)",
			zh: "直属下属达到该人数时提示按职能划分部门/子部门（纯提醒不拦截；默认 8，0 = 关闭；直属常驻池按 80% 计入）",
		},
		min: 0,
		max: 100,
		step: 1,
		zeroHint: { en: "0 = Off", zh: "0 = 关闭" },
		unitName: { en: "members", zh: "人" },
		getDisplayInt: (cfg) => cfg.directSpanRemindThreshold,
		formatDisplay: (cfg, lang) =>
			cfg.directSpanRemindThreshold <= 0 ? offLabel(lang) : String(cfg.directSpanRemindThreshold),
		toPatch: (n) => ({ directSpanRemindThreshold: n }),
	},
	{
		id: "rackSize",
		title: { en: "Rack Process Capacity", zh: "单 Rack 进程容量" },
		description: {
			en: "Max member sessions hosted per rack child process (new assignments apply immediately)",
			zh: "每个 rack 子进程托管的最大成员会话数（新分配成员立即按新容量生效）",
		},
		min: 1,
		max: 32,
		step: 1,
		unitName: { en: "sessions", zh: "会话" },
		getDisplayInt: (cfg) => cfg.rackSize,
		formatDisplay: (cfg) => String(cfg.rackSize),
		toPatch: (n) => ({ rackSize: n }),
	},
	{
		id: "stallTimeoutMs",
		title: { en: "Stall Alert Silence Timeout (s)", zh: "卡死告警静默超时 (s)" },
		description: {
			en: "Mark a member stuck and wake their superior after this many seconds with no active tool or events",
			zh: "成员无活跃工具且连续静默超过该秒数标记为 stuck 并唤醒上级",
		},
		min: 1,
		max: 3_600,
		step: 30,
		unitName: { en: "seconds", zh: "秒" },
		getDisplayInt: (cfg) => Math.max(1, Math.round(cfg.stallTimeoutMs / 1_000)),
		formatDisplay: (cfg) => formatDurationMs(cfg.stallTimeoutMs, "120s"),
		toPatch: (n) => ({ stallTimeoutMs: n * 1_000 }),
		duration: {
			unitMs: 1_000,
			minMs: 1,
			maxMs: 3_600 * 1_000,
			stepMs: 30 * 1_000,
			allowZeroOff: false,
			getMs: (cfg) => cfg.stallTimeoutMs,
			toPatchMs: (ms) => ({ stallTimeoutMs: ms }),
		},
	},
	{
		id: "taskTimeoutMs",
		title: { en: "Task Inactivity Timeout (m)", zh: "任务无活动续期超时 (m)" },
		description: {
			en: "Abort and fail a task after this many minutes with zero new events (0 = Off)",
			zh: "连续无任何新事件超过该分钟数自动中止任务并结算失败（0 = 关闭）",
		},
		min: 0,
		max: 480,
		step: 5,
		unitName: { en: "minutes", zh: "分钟" },
		getDisplayInt: (cfg) => (cfg.taskTimeoutMs <= 0 ? 0 : Math.max(1, Math.round(cfg.taskTimeoutMs / 60_000))),
		formatDisplay: (cfg, lang) => formatDurationMs(cfg.taskTimeoutMs, offLabel(lang)),
		toPatch: (n) => ({ taskTimeoutMs: n * 60_000 }),
		duration: {
			unitMs: 60_000,
			minMs: 1,
			maxMs: 480 * 60_000,
			stepMs: 5 * 60_000,
			allowZeroOff: true,
			getMs: (cfg) => cfg.taskTimeoutMs,
			toPatchMs: (ms) => ({ taskTimeoutMs: ms }),
		},
	},
	{
		id: "maxTaskDurationMs",
		title: { en: "Max Active Task Duration (m)", zh: "单任务总时长硬上限 (m)" },
		description: {
			en: "Hard cap on cumulative active execution minutes per task (paused during wait; 0 = Unlimited)",
			zh: "单任务累计活跃执行时间硬上限（分钟；waiting 暂停计时，0 = 不限）",
		},
		min: 0,
		max: 1_440,
		step: 15,
		unitName: { en: "minutes", zh: "分钟" },
		getDisplayInt: (cfg) => (cfg.maxTaskDurationMs <= 0 ? 0 : Math.max(1, Math.round(cfg.maxTaskDurationMs / 60_000))),
		formatDisplay: (cfg, lang) => formatDurationMs(cfg.maxTaskDurationMs, unlimitedLabel(lang)),
		toPatch: (n) => ({ maxTaskDurationMs: n * 60_000 }),
		duration: {
			unitMs: 60_000,
			minMs: 1,
			maxMs: 1_440 * 60_000,
			stepMs: 15 * 60_000,
			allowZeroOff: true,
			getMs: (cfg) => cfg.maxTaskDurationMs,
			toPatchMs: (ms) => ({ maxTaskDurationMs: ms }),
		},
	},
	{
		id: "lowConcurrencyAlertMs",
		title: { en: "Low-Concurrency Tail Alert (m)", zh: "低并发长尾提醒 (m)" },
		description: {
			en: "Remind boss/managers when no child dept is working, active direct/pool load <= 30% (min 1), and a task exceeds this duration (0 = Off)",
			zh: "无子部门在工作且活跃直属/池人力 ≤ 30%（至少 1 人）时，若有成员工作满该分钟数则提醒上级（0 = 关闭）",
		},
		min: 0,
		max: 1_440,
		step: 5,
		unitName: { en: "minutes", zh: "分钟" },
		getDisplayInt: (cfg) => (cfg.lowConcurrencyAlertMs <= 0 ? 0 : Math.max(1, Math.round(cfg.lowConcurrencyAlertMs / 60_000))),
		formatDisplay: (cfg, lang) => formatDurationMs(cfg.lowConcurrencyAlertMs, offLabel(lang)),
		toPatch: (n) => ({ lowConcurrencyAlertMs: n * 60_000 }),
		duration: {
			unitMs: 60_000,
			minMs: 1,
			maxMs: 1_440 * 60_000,
			stepMs: 5 * 60_000,
			allowZeroOff: true,
			getMs: (cfg) => cfg.lowConcurrencyAlertMs,
			toPatchMs: (ms) => ({ lowConcurrencyAlertMs: ms }),
		},
	},
	{
		id: "memberLongTaskAlertMs",
		title: { en: "Employee Long-Task Nudge (m)", zh: "员工单任务长耗时提示 (m)" },
		description: {
			en: "Inject a system reminder into an ordinary member (worker/reviewer/explorer) working on one task past this duration without delivering (0 = Off)",
			zh: "普通员工（worker/reviewer/explorer）单任务工作超过该分钟数未交付时向其注入系统提醒（0 = 关闭）",
		},
		min: 0,
		max: 1_440,
		step: 10,
		unitName: { en: "minutes", zh: "分钟" },
		getDisplayInt: (cfg) => (cfg.memberLongTaskAlertMs <= 0 ? 0 : Math.max(1, Math.round(cfg.memberLongTaskAlertMs / 60_000))),
		formatDisplay: (cfg, lang) => formatDurationMs(cfg.memberLongTaskAlertMs, offLabel(lang)),
		toPatch: (n) => ({ memberLongTaskAlertMs: n * 60_000 }),
		duration: {
			unitMs: 60_000,
			minMs: 1,
			maxMs: 1_440 * 60_000,
			stepMs: 10 * 60_000,
			allowZeroOff: true,
			getMs: (cfg) => cfg.memberLongTaskAlertMs,
			toPatchMs: (ms) => ({ memberLongTaskAlertMs: ms }),
		},
	},
	{
		id: "waitTimeoutMs",
		title: { en: "Wait Fallback Timeout (m)", zh: "Wait 兜底唤醒超时 (m)" },
		description: {
			en: "Fallback wake-up timeout (minutes) for wait() when no receipt or message arrives (default 60m)",
			zh: "调用 wait() 且期间无新消息或回执时的兜底唤醒时间（分钟，默认 60m）",
		},
		min: 1,
		max: 1_440,
		step: 5,
		unitName: { en: "minutes", zh: "分钟" },
		getDisplayInt: (cfg) => Math.max(1, Math.round(cfg.waitTimeoutMs / 60_000)),
		formatDisplay: (cfg) => formatDurationMs(cfg.waitTimeoutMs, "60m"),
		toPatch: (n) => ({ waitTimeoutMs: n * 60_000 }),
		duration: {
			unitMs: 60_000,
			minMs: 1_000,
			maxMs: 1_440 * 60_000,
			stepMs: 5 * 60_000,
			allowZeroOff: false,
			getMs: (cfg) => cfg.waitTimeoutMs,
			toPatchMs: (ms) => ({ waitTimeoutMs: ms }),
		},
	},
	{
		id: "notifyCoalesceMs",
		title: { en: "Delivery Coalesce Window (s)", zh: "普通交付合并窗口 (s)" },
		description: {
			en: "Short batching window (seconds) for ordinary deliveries & [ACCEPT] successes while boss is idle (0 = Off, 0.5-10s, default 3s; blockers & escalations stay 0ms immediate)",
			zh: "Boss 空闲时合并普通交付与验收通过事件的短窗口（秒，0 = 关闭，0.5-10s，默认 3s；阻塞、升级与用户消息始终 0ms 即时送达）",
		},
		min: 1,
		max: 10,
		step: 1,
		allowZeroOff: true,
		zeroHint: { en: "0 = Off", zh: "0 = 关闭" },
		unitName: { en: "seconds", zh: "秒" },
		getDisplayInt: (cfg) => (cfg.notifyCoalesceMs <= 0 ? 0 : Math.max(1, Math.round(cfg.notifyCoalesceMs / 1_000))),
		formatDisplay: (cfg, lang) => (cfg.notifyCoalesceMs <= 0 ? offLabel(lang) : formatDurationMs(cfg.notifyCoalesceMs, "3s")),
		toPatch: (n) => ({ notifyCoalesceMs: n <= 0 ? 0 : n * 1_000 }),
		duration: {
			unitMs: 1_000,
			minMs: 500,
			maxMs: 10_000,
			stepMs: 1_000,
			allowZeroOff: true,
			getMs: (cfg) => cfg.notifyCoalesceMs,
			toPatchMs: (ms) => ({ notifyCoalesceMs: ms <= 0 ? 0 : Math.min(10_000, Math.max(500, ms)) }),
		},
	},
];

export const NUMERIC_SPEC_BY_ID = new Map<string, NumericSettingSpec>(NUMERIC_SPECS.map((s) => [s.id, s] as const));

const SUB_MINUTE_STOPS_MS = [1_000, 5_000, 15_000, 30_000] as const;

/**
 * Step a millisecond duration without losing sub-unit precision or jumping straight from a valid sub-minute timeout
 * (e.g. `30s`) to `0` (Off) on a single `←` press.
 */
export function stepDurationMs(currentMs: number, meta: DurationSettingMeta, delta: -1 | 1): number {
	const cur = Math.max(0, Math.floor(currentMs));
	if (delta > 0) {
		if (cur <= 0) return Math.min(meta.maxMs, meta.stepMs);
		// A configured value above the panel ceiling must never be pulled back down to maxMs by an arrow press.
		if (cur >= meta.maxMs) return cur;
		if (meta.unitMs >= 60_000 && cur < 60_000) {
			const nextStop = SUB_MINUTE_STOPS_MS.find((s) => s > cur);
			return Math.min(meta.maxMs, nextStop ?? 60_000);
		}
		if (meta.unitMs === 1_000 && cur < 1_000) {
			return Math.min(meta.maxMs, 1_000);
		}
		if (cur < meta.stepMs) {
			return Math.min(meta.maxMs, meta.stepMs);
		}
		return Math.min(meta.maxMs, cur + meta.stepMs);
	}
	if (cur <= 0) return 0;
	if (cur > meta.stepMs) {
		return Math.max(meta.stepMs, cur - meta.stepMs);
	}
	if (cur > meta.unitMs) {
		return meta.unitMs;
	}
	if (cur === meta.unitMs) {
		return meta.allowZeroOff ? 0 : meta.unitMs;
	}
	if (meta.unitMs >= 60_000) {
		for (let i = SUB_MINUTE_STOPS_MS.length - 1; i >= 0; i -= 1) {
			const stop = SUB_MINUTE_STOPS_MS[i]!;
			if (stop < cur) return stop;
		}
		return meta.allowZeroOff ? 0 : Math.max(meta.minMs, cur);
	}
	// Sub-second value on a seconds-based setting: an allow-zero setting steps down to Off at its minimum
	// (e.g. `notifyCoalesceMs = 500ms`), while a non-zero setting keeps the value (e.g. `stallTimeoutMs = 500ms`).
	if (meta.allowZeroOff) return cur <= meta.minMs ? 0 : meta.minMs;
	return cur;
}

export function initialNumericEditorText(spec: NumericSettingSpec, cfg: OrdonConfig): string {
	if (spec.duration) {
		const ms = spec.duration.getMs(cfg);
		if (ms <= 0) return "0";
		if (ms % spec.duration.unitMs === 0) return String(ms / spec.duration.unitMs);
		return formatDurationMs(ms, "0");
	}
	return String(Math.max(0, Math.floor(spec.getDisplayInt(cfg))));
}

export function parseDurationEditorMs(raw: string, meta: DurationSettingMeta): number {
	if (/^\d+$/.test(raw)) {
		const num = Number.parseInt(raw, 10);
		return num * meta.unitMs;
	}
	if (/^\d+(?:\.\d+)?(?:ms|s|m|h)$/i.test(raw)) {
		return parseDurationLabel(raw);
	}
	return Number.NaN;
}

export function stepNumericValue(spec: NumericSettingSpec, current: number, delta: -1 | 1): number {
	if (spec.allowZeroOff) {
		if (delta > 0) {
			if (current === 0) return spec.min;
			if (current > spec.max) return current;
			return Math.min(spec.max, current + spec.step);
		}
		if (current <= 0) return 0;
		if (current <= spec.min) return 0;
		if (current > spec.max) return Math.max(spec.max, current - spec.step);
		return Math.max(spec.min, current - spec.step);
	}
	// Configured values may sit outside the panel's [min, max] range (e.g. CLI-set maxDepartmentDepth):
	// stepping toward the range approaches the boundary by one step, never jumps straight to it.
	if (current > spec.max) return delta > 0 ? current : Math.max(spec.max, current - spec.step);
	if (current < spec.min) return delta < 0 ? current : Math.min(spec.min, current + spec.step);
	return Math.max(spec.min, Math.min(spec.max, current + delta * spec.step));
}
