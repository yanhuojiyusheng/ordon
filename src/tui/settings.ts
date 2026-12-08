/**
 * `/steward settings`（别名 `setting`）交互式配置面板与 CLI 快速读写辅助。
 *
 * 视觉与交互完全对齐 Pi 原生 `/settings`（`SettingsList` + 模糊搜索 + 子菜单 + 顶底动态边框），
 * 每项修改即时原子落盘并触发运行时热生效（不打断在途任务、无需重启会话）。
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	Container,
	fuzzyFilter,
	getKeybindings,
	Input,
	type SelectItem,
	SelectList,
	type SelectListTheme,
	type SettingItem,
	SettingsList,
	type SettingsListTheme,
	Spacer,
	Text,
} from "@earendil-works/pi-tui";
import type { ConfigPatch, ConfigScope } from "../project/config.js";
import {
	isThinkingLevel,
	type BossDelivery,
	type MemberRole,
	type StewardConfig,
	type ThinkingLevel,
} from "../team/types.js";
import { withDialogGuard } from "./dialog.js";

const ROLES: readonly MemberRole[] = ["manager", "worker", "reviewer", "planner"];
const ROLE_LABELS: Record<MemberRole, string> = {
	manager: "部长 (manager)",
	worker: "执行者 (worker)",
	reviewer: "审查者 (reviewer)",
	planner: "规划者 (planner)",
};

const THINKING_LEVELS: readonly ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh"];
const FOLLOW_BOSS_LABEL = "跟随 boss";
const CLEAR_VALUE = "__clear__";

const RATIO_PRESETS = [0.5, 0.6, 0.7, 0.8, 0.9, 0] as const;
const MAX_TOKENS_PRESETS = [0, 80_000, 100_000, 120_000, 140_000, 160_000, 200_000, 300_000] as const;
const CLONE_LIMIT_PRESETS = [20_000, 30_000, 50_000, 80_000, 100_000, 150_000] as const;
const TEAM_SIZE_PRESETS = [10, 15, 20, 30, 50, 100] as const;
const DEPT_DEPTH_PRESETS = [1, 2, 3, 4] as const;
const GROWTH_PRESETS = [0, 0.2, 0.3, 0.5, 1] as const;
const RACK_SIZE_PRESETS = [2, 4, 6, 8, 12] as const;
const STALL_TIMEOUT_PRESETS = [60_000, 120_000, 180_000, 300_000, 600_000] as const;
const TASK_TIMEOUT_PRESETS = [0, 5 * 60_000, 10 * 60_000, 15 * 60_000, 30 * 60_000, 60 * 60_000] as const;
const MAX_DURATION_PRESETS = [0, 15 * 60_000, 30 * 60_000, 60 * 60_000, 120 * 60_000, 240 * 60_000] as const;

export interface SettingsThemeLike {
	fg?(color: string, text: string): string;
	bold?(text: string): string;
}

export interface AvailableModelOption {
	provider: string;
	id: string;
}

export interface SettingsApplyResult {
	ok: boolean;
	message: string;
	config?: StewardConfig;
}

export interface StewardSettingsBridge {
	getConfig(): StewardConfig;
	getAvailableScopes(): readonly ConfigScope[];
	getInitialScope(): ConfigScope;
	describeScope(scope: ConfigScope): string;
	getAvailableModels(): readonly AvailableModelOption[];
	applyPatch(patch: ConfigPatch, scope: ConfigScope): SettingsApplyResult;
}

function paint(theme: SettingsThemeLike | undefined, color: string, text: string, bold = false): string {
	let out = text;
	if (bold && typeof theme?.bold === "function") out = theme.bold(out);
	if (typeof theme?.fg === "function") {
		try {
			return theme.fg(color, out);
		} catch {
			return out;
		}
	}
	return out;
}

function buildSettingsListTheme(theme: SettingsThemeLike | undefined): SettingsListTheme {
	return {
		label: (text, selected) => (selected ? paint(theme, "accent", text, true) : text),
		value: (text, selected) => (selected ? paint(theme, "accent", text) : paint(theme, "muted", text)),
		description: (text) => paint(theme, "dim", text),
		cursor: paint(theme, "accent", "→ "),
		hint: (text) => paint(theme, "dim", text),
	};
}

function buildSelectListTheme(theme: SettingsThemeLike | undefined): SelectListTheme {
	return {
		selectedPrefix: (text) => paint(theme, "accent", text),
		selectedText: (text) => paint(theme, "accent", text, true),
		description: (text) => paint(theme, "muted", text),
		scrollInfo: (text) => paint(theme, "dim", text),
		noMatch: (text) => paint(theme, "dim", text),
	};
}

class BorderLine implements Component {
	private readonly theme: SettingsThemeLike | undefined;

	constructor(theme: SettingsThemeLike | undefined) {
		this.theme = theme;
	}

	invalidate(): void {}

	render(width: number): string[] {
		return [paint(this.theme, "borderMuted", "─".repeat(Math.max(1, width)))];
	}
}

function formatRatio(ratio: number): string {
	return ratio <= 0 ? "关闭 (Pi 默认)" : `${Math.round(ratio * 100)}%`;
}

function parseRatioLabel(label: string): number {
	if (label.startsWith("关闭")) return 0;
	const match = /^(\d+(?:\.\d+)?)%$/.exec(label.trim());
	if (!match) return 0.7;
	return Number(match[1]) / 100;
}

function formatTokenCount(tokens: number | undefined, zeroLabel: string): string {
	if (!tokens || tokens <= 0) return zeroLabel;
	if (tokens % 1_000 === 0) return `${tokens / 1_000}k`;
	return String(tokens);
}

function parseTokenLabel(label: string): number {
	const trimmed = label.trim().toLowerCase();
	if (trimmed === "不限" || trimmed === "关闭" || trimmed === "none" || trimmed === "off" || trimmed === "0") return 0;
	const kMatch = /^(\d+(?:\.\d+)?)k$/.exec(trimmed);
	if (kMatch) return Math.round(Number(kMatch[1]) * 1_000);
	const num = Number(trimmed);
	return Number.isFinite(num) && num >= 0 ? Math.floor(num) : 0;
}

function formatGrowthRatio(ratio: number): string {
	if (ratio <= 0) return "0% (全审)";
	return `${Math.round(ratio * 100)}%`;
}

function parseGrowthLabel(label: string): number {
	const match = /^(\d+(?:\.\d+)?)%/.exec(label.trim());
	return match ? Number(match[1]) / 100 : 0.3;
}

function formatDurationMs(ms: number, zeroLabel: string): string {
	if (!ms || ms <= 0) return zeroLabel;
	if (ms % 60_000 === 0) return `${ms / 60_000}m`;
	if (ms % 1_000 === 0) return `${ms / 1_000}s`;
	return `${ms}ms`;
}

function parseDurationLabel(label: string): number {
	const trimmed = label.trim().toLowerCase();
	if (trimmed === "关闭" || trimmed === "不限" || trimmed === "off" || trimmed === "none" || trimmed === "0") return 0;
	const mMatch = /^(\d+(?:\.\d+)?)m$/.exec(trimmed);
	if (mMatch) return Math.round(Number(mMatch[1]) * 60_000);
	const sMatch = /^(\d+(?:\.\d+)?)s$/.exec(trimmed);
	if (sMatch) return Math.round(Number(sMatch[1]) * 1_000);
	const msMatch = /^(\d+)ms$/.exec(trimmed);
	if (msMatch) return Number(msMatch[1]);
	const num = Number(trimmed);
	return Number.isFinite(num) && num >= 0 ? Math.floor(num) : 0;
}

function withCurrentOption(presets: readonly string[], current: string): string[] {
	return presets.includes(current) ? [...presets] : [current, ...presets];
}

function scopeDisplayLabel(scope: ConfigScope): string {
	return scope === "global" ? "全局 (~/.pi/steward)" : scope === "team" ? "当前团队" : "项目 (.pi/steward)";
}

function summarizeRoleMap(map: Partial<Record<MemberRole, string>> | undefined): string {
	if (!map) return "全部跟随 boss";
	const entries = ROLES.filter((role) => Boolean(map[role]));
	if (entries.length === 0) return "全部跟随 boss";
	if (entries.length <= 2) return entries.map((r) => `${r}=${map[r]}`).join(", ");
	return `已配 ${entries.length} 个角色`;
}

/** 单级模糊搜索选择子菜单（仿 Pi `SelectSubmenu`）。 */
class SearchableSelectSubmenu extends Container {
	private selectList: SelectList;
	private readonly listChildIndex: number;
	private readonly allOptions: SelectItem[];
	private readonly searchInput: Input;
	private readonly theme: SettingsThemeLike | undefined;
	private readonly onSelectCb: (value: string) => void;
	private readonly onCancelCb: () => void;

	constructor(
		title: string,
		description: string,
		options: SelectItem[],
		currentValue: string,
		theme: SettingsThemeLike | undefined,
		onSelect: (value: string) => void,
		onCancel: () => void,
	) {
		super();
		this.allOptions = options;
		this.theme = theme;
		this.onSelectCb = onSelect;
		this.onCancelCb = onCancel;

		this.addChild(new Text(paint(theme, "accent", title, true), 0, 0));
		if (description) {
			this.addChild(new Text(paint(theme, "muted", description), 0, 0));
		}
		this.addChild(new Spacer(1));
		this.searchInput = new Input();
		this.searchInput.onSubmit = () => {
			this.selectList.handleInput("\r");
		};
		this.addChild(this.searchInput);
		this.addChild(new Spacer(1));

		this.selectList = this.buildList(options, currentValue);
		this.listChildIndex = this.children.length;
		this.addChild(this.selectList);

		this.addChild(new Spacer(1));
		this.addChild(new Text(paint(theme, "dim", "  直接输入搜索 · ↑↓ 移动 · Enter 选择 · Esc 返回"), 0, 0));
	}

	private buildList(options: SelectItem[], preselect: string): SelectList {
		const list = new SelectList(options, Math.min(Math.max(options.length, 1), 10), buildSelectListTheme(this.theme), {
			minPrimaryColumnWidth: 14,
			maxPrimaryColumnWidth: 46,
		});
		const idx = options.findIndex((o) => o.value === preselect);
		if (idx !== -1) list.setSelectedIndex(idx);
		list.onSelect = (item) => this.onSelectCb(item.value);
		list.onCancel = this.onCancelCb;
		return list;
	}

	private applyFilter(query: string): void {
		const filtered = query
			? fuzzyFilter(this.allOptions, query, (item) => `${item.label} ${item.value} ${item.description ?? ""}`)
			: this.allOptions;
		const nextList = this.buildList(filtered, "");
		this.children[this.listChildIndex] = nextList;
		this.selectList = nextList;
	}

	handleInput(data: string): void {
		const kb = getKeybindings();
		const isNav =
			kb.matches(data, "tui.select.up") ||
			kb.matches(data, "tui.select.down") ||
			kb.matches(data, "tui.select.pageUp") ||
			kb.matches(data, "tui.select.pageDown") ||
			kb.matches(data, "tui.select.confirm") ||
			kb.matches(data, "tui.select.cancel");
		if (isNav) {
			this.selectList.handleInput(data);
			return;
		}
		const prev = this.searchInput.getValue();
		this.searchInput.handleInput(data);
		const next = this.searchInput.getValue();
		if (next !== prev) this.applyFilter(next);
	}
}

/** 角色模型配置子菜单：先选角色，再模糊搜索可用模型或清除覆盖。 */
class RoleModelsSubmenu extends Container {
	private readonly list: SettingsList;

	constructor(
		getConfig: () => StewardConfig,
		availableModels: readonly AvailableModelOption[],
		theme: SettingsThemeLike | undefined,
		onSelectRoleModel: (role: MemberRole, modelSpec: string | null) => void,
		onDone: () => void,
	) {
		super();
		const items: SettingItem[] = ROLES.map((role) => {
			const current = getConfig().roleModels?.[role] ?? FOLLOW_BOSS_LABEL;
			return {
				id: role,
				label: ROLE_LABELS[role],
				description: `设置 ${role} 默认模型（清除后跟随前台 boss 当前模型）`,
				currentValue: current,
				submenu: (cur, done) => {
					const options: SelectItem[] = [
						{
							value: CLEAR_VALUE,
							label: `${cur === FOLLOW_BOSS_LABEL ? "✓ " : "  "}${FOLLOW_BOSS_LABEL}（清除覆盖）`,
							description: "移除本层角色模型覆盖，跟随前台 boss 模型",
						},
					];
					const seen = new Set<string>();
					for (const model of availableModels) {
						const spec = `${model.provider}/${model.id}`;
						if (seen.has(spec)) continue;
						seen.add(spec);
						options.push({
							value: spec,
							label: `${cur === spec ? "✓ " : "  "}${model.id}`,
							description: model.provider,
						});
					}
					if (cur !== FOLLOW_BOSS_LABEL && !seen.has(cur)) {
						options.splice(1, 0, {
							value: cur,
							label: `✓ ${cur}`,
							description: "当前已配置",
						});
					}
					return new SearchableSelectSubmenu(
						`${ROLE_LABELS[role]} 默认模型`,
						"选择该角色新派活与重绑时使用的默认模型（立刻保存并热生效）",
						options,
						cur === FOLLOW_BOSS_LABEL ? CLEAR_VALUE : cur,
						theme,
						(selected) => {
							const nextSpec = selected === CLEAR_VALUE ? null : selected;
							onSelectRoleModel(role, nextSpec);
							const updated = getConfig().roleModels?.[role] ?? FOLLOW_BOSS_LABEL;
							done(updated);
						},
						() => done(),
					);
				},
			};
		});

		this.addChild(new Text(paint(theme, "accent", "按角色默认模型（roleModels）", true), 0, 0));
		this.addChild(new Spacer(1));
		this.list = new SettingsList(items, items.length, buildSettingsListTheme(theme), () => {}, onDone);
		this.addChild(this.list);
	}

	handleInput(data: string): void {
		this.list.handleInput(data);
	}
}

/** 角色思考强度子菜单：4 个角色行内循环切换思考强度。 */
class RoleThinkingSubmenu extends Container {
	private readonly list: SettingsList;

	constructor(
		getConfig: () => StewardConfig,
		theme: SettingsThemeLike | undefined,
		onSelectRoleThinking: (role: MemberRole, level: ThinkingLevel | null) => void,
		onDone: () => void,
	) {
		super();
		const values = [FOLLOW_BOSS_LABEL, ...THINKING_LEVELS];
		const items: SettingItem[] = ROLES.map((role) => ({
			id: role,
			label: ROLE_LABELS[role],
			description: `设置 ${role} 默认思考强度（“${FOLLOW_BOSS_LABEL}”表示清除覆盖）`,
			currentValue: getConfig().roleThinking?.[role] ?? FOLLOW_BOSS_LABEL,
			values,
		}));

		this.addChild(new Text(paint(theme, "accent", "按角色默认思考强度（roleThinking）", true), 0, 0));
		this.addChild(new Spacer(1));
		this.list = new SettingsList(
			items,
			items.length,
			buildSettingsListTheme(theme),
			(id, newValue) => {
				const role = id as MemberRole;
				const nextLevel = newValue === FOLLOW_BOSS_LABEL ? null : (newValue as ThinkingLevel);
				onSelectRoleThinking(role, nextLevel);
				const updated = getConfig().roleThinking?.[role] ?? FOLLOW_BOSS_LABEL;
				this.list.updateValue(id, updated);
			},
			onDone,
		);
		this.addChild(this.list);
	}

	handleInput(data: string): void {
		this.list.handleInput(data);
	}
}

/**
 * `/steward settings` 主面板组件（Pi 原生 `SettingsList` 风格，支持搜索、子菜单与热生效反馈）。
 */
export class StewardSettingsComponent extends Container {
	private readonly bridge: StewardSettingsBridge;
	private readonly theme: SettingsThemeLike | undefined;
	private readonly settingsList: SettingsList;
	private readonly headerText: Text;
	private readonly statusText: Text;
	private scope: ConfigScope;
	private readonly scopes: readonly ConfigScope[];

	constructor(
		bridge: StewardSettingsBridge,
		theme: SettingsThemeLike | undefined,
		onClose: () => void,
	) {
		super();
		this.bridge = bridge;
		this.theme = theme;
		this.scopes = bridge.getAvailableScopes();
		this.scope = bridge.getInitialScope();

		this.addChild(new BorderLine(theme));
		this.headerText = new Text(this.renderHeader(), 0, 0);
		this.addChild(this.headerText);
		this.addChild(new Spacer(1));

		const items = this.buildItems();
		this.settingsList = new SettingsList(
			items,
			12,
			buildSettingsListTheme(theme),
			(id, newValue) => this.handleSettingChange(id, newValue),
			onClose,
			{ enableSearch: true },
		);
		this.addChild(this.settingsList);

		this.addChild(new Spacer(1));
		this.statusText = new Text(paint(theme, "dim", "  所有修改即时保存并热生效（运行中成员不打断，下次派活自动生效）"), 0, 0);
		this.addChild(this.statusText);
		this.addChild(new BorderLine(theme));
	}

	private renderHeader(): string {
		const title = paint(this.theme, "accent", "Steward 设置", true);
		const target = paint(this.theme, "muted", `写入目标：${this.bridge.describeScope(this.scope)}`);
		return `  ${title}  ·  ${target}`;
	}

	private setStatus(ok: boolean, text: string): void {
		const icon = ok ? "✓" : "✗";
		const color = ok ? "success" : "error";
		this.statusText.setText(paint(this.theme, color, `  ${icon} ${text}`));
	}

	private applyAndSync(patch: ConfigPatch): void {
		const result = this.bridge.applyPatch(patch, this.scope);
		this.setStatus(result.ok, result.message);
		this.syncAllValues();
	}

	private buildItems(): SettingItem[] {
		const cfg = this.bridge.getConfig();
		const scopeValues = this.scopes.map(scopeDisplayLabel);
		const ratioCur = formatRatio(cfg.memberCompaction.triggerRatio);
		const maxTokCur = formatTokenCount(cfg.memberCompaction.maxTokens, "不限");
		const cloneCur = formatTokenCount(cfg.cloneInlineTokenLimit, "50k");
		const teamSizeCur = String(cfg.maxTeamSize);
		const depthCur = String(cfg.maxDepartmentDepth);
		const growthCur = formatGrowthRatio(cfg.growthApprovalThreshold);
		const rackSizeCur = String(cfg.rackSize);
		const stallCur = formatDurationMs(cfg.stallTimeoutMs, "120s");
		const taskTimeoutCur = formatDurationMs(cfg.taskTimeoutMs, "关闭");
		const maxDurCur = formatDurationMs(cfg.maxTaskDurationMs, "不限");

		return [
			{
				id: "scope",
				label: "配置保存层级",
				description: "决定本次修改写入哪个 config.json（读取始终按 全局 → 项目 → 团队 三层合并）",
				currentValue: scopeDisplayLabel(this.scope),
				values: scopeValues,
			},
			{
				id: "memberCompaction.bili",
				label: "员工启用 Bili 扩展",
				description: "true：用户已安装 billion-context 时自动引入；false：仅 Boss 保留，员工改由 Pi 原生压缩接管",
				currentValue: cfg.memberCompaction.bili ? "true" : "false",
				values: ["true", "false"],
			},
			{
				id: "memberCompaction.triggerRatio",
				label: "员工原生压缩触发比例",
				description: "Pi 原生自动压缩触发上限（占当前模型上下文窗口比例；默认 70%，关闭则完全沿用 Pi 默认设置）",
				currentValue: ratioCur,
				values: withCurrentOption(RATIO_PRESETS.map(formatRatio), ratioCur),
			},
			{
				id: "memberCompaction.maxTokens",
				label: "员工原生压缩 Token 硬顶",
				description: "可选的绝对 token 上限（适合 1M 大窗口模型防 70% 过高；与比例上限取更紧者）",
				currentValue: maxTokCur,
				values: withCurrentOption(MAX_TOKENS_PRESETS.map((v) => formatTokenCount(v, "不限")), maxTokCur),
			},
			{
				id: "cloneInlineTokenLimit",
				label: "克隆/换角蒸馏阈值",
				description: "cloneFrom 与跨角色切换提取知识的直通 token 上限，超出后自动经 Pi 摘要压缩",
				currentValue: cloneCur,
				values: withCurrentOption(CLONE_LIMIT_PRESETS.map((v) => formatTokenCount(v, "50k")), cloneCur),
			},
			{
				id: "bossDelivery",
				label: "Boss 回执投递方式",
				description: "auto：正常完工排队、失败/阻塞立刻插入；steer：全部立刻插入；queue：全部等本轮结束再给",
				currentValue: cfg.bossDelivery,
				values: ["auto", "steer", "queue"],
			},
			{
				id: "codemode",
				label: "全员 Codemode 沙箱",
				description: "为前台 Boss 与全体员工开启 Pi codemode 沙箱脚本工具（Boss 当场热开关，员工下次派活同步）",
				currentValue: cfg.codemode ? "true" : "false",
				values: ["true", "false"],
			},
			{
				id: "readonlySandbox",
				label: "只读角色 bwrap 沙箱",
				description: "Linux + bwrap 可用时对 reviewer 等只读角色的 bash 套内核只读挂载",
				currentValue: cfg.readonlySandbox ? "true" : "false",
				values: ["true", "false"],
			},
			{
				id: "roleModels",
				label: "按角色默认模型",
				description: "为 manager / worker / reviewer / planner 单独指定默认模型（支持搜索与清除覆盖）",
				currentValue: summarizeRoleMap(cfg.roleModels),
				submenu: (_cur, done) =>
					new RoleModelsSubmenu(
						() => this.bridge.getConfig(),
						this.bridge.getAvailableModels(),
						this.theme,
						(role, spec) => this.applyAndSync({ roleModels: { [role]: spec } }),
						() => done(summarizeRoleMap(this.bridge.getConfig().roleModels)),
					),
			},
			{
				id: "roleThinking",
				label: "按角色思考强度",
				description: "为 manager / worker / reviewer / planner 单独指定默认思考强度",
				currentValue: summarizeRoleMap(cfg.roleThinking),
				submenu: (_cur, done) =>
					new RoleThinkingSubmenu(
						() => this.bridge.getConfig(),
						this.theme,
						(role, level) => this.applyAndSync({ roleThinking: { [role]: level } }),
						() => done(summarizeRoleMap(this.bridge.getConfig().roleThinking)),
					),
			},
			{
				id: "maxTeamSize",
				label: "团队人数硬上限",
				description: "团队在岗总人数上限，超限的 hire 申请会整批拒绝",
				currentValue: teamSizeCur,
				values: withCurrentOption(TEAM_SIZE_PRESETS.map(String), teamSizeCur),
			},
			{
				id: "maxDepartmentDepth",
				label: "最大嵌套部门层级",
				description: "允许的部门嵌套深度（默认 2：boss → 一级部门 → 二级子部门 → 员工）",
				currentValue: depthCur,
				values: withCurrentOption(DEPT_DEPTH_PRESETS.map(String), depthCur),
			},
			{
				id: "growthApprovalThreshold",
				label: "满 10 人扩编审批比例",
				description: "团队满 10 人后单批增员达现有规模该比例（向上取整）时弹出雇佣审批；0% 表示每次都审",
				currentValue: growthCur,
				values: withCurrentOption(GROWTH_PRESETS.map(formatGrowthRatio), growthCur),
			},
			{
				id: "rackSize",
				label: "单 Rack 进程容量",
				description: "每个 rack 子进程托管的最大成员会话数（新分配成员立即按新容量生效）",
				currentValue: rackSizeCur,
				values: withCurrentOption(RACK_SIZE_PRESETS.map(String), rackSizeCur),
			},
			{
				id: "stallTimeoutMs",
				label: "卡死告警静默超时",
				description: "成员无活跃工具且连续静默超过该时长标记为 stuck 并唤醒上级",
				currentValue: stallCur,
				values: withCurrentOption(STALL_TIMEOUT_PRESETS.map((v) => formatDurationMs(v, "120s")), stallCur),
			},
			{
				id: "taskTimeoutMs",
				label: "任务无活动续期超时",
				description: "连续无任何新事件超过该时长自动中止任务并结算失败（关闭=不限）",
				currentValue: taskTimeoutCur,
				values: withCurrentOption(TASK_TIMEOUT_PRESETS.map((v) => formatDurationMs(v, "关闭")), taskTimeoutCur),
			},
			{
				id: "maxTaskDurationMs",
				label: "单任务总时长硬上限",
				description: "单任务累计活跃执行时间硬上限（waiting 暂停计时；不限=0）",
				currentValue: maxDurCur,
				values: withCurrentOption(MAX_DURATION_PRESETS.map((v) => formatDurationMs(v, "不限")), maxDurCur),
			},
			{
				id: "view.motion",
				label: "视图消息飞行动画",
				description: "/steward view 消息箭头飞行动画（off 时直接出现 1 秒后消失）",
				currentValue: cfg.view?.motion ?? "on",
				values: ["on", "off"],
			},
			{
				id: "view.ascii",
				label: "视图纯 ASCII 模式",
				description: "/steward view 强制使用纯 ASCII 符号（兼容字体不全终端）",
				currentValue: cfg.view?.ascii ? "true" : "false",
				values: ["false", "true"],
			},
		];
	}

	private syncAllValues(): void {
		const cfg = this.bridge.getConfig();
		this.settingsList.updateValue("scope", scopeDisplayLabel(this.scope));
		this.settingsList.updateValue("memberCompaction.bili", cfg.memberCompaction.bili ? "true" : "false");
		this.settingsList.updateValue("memberCompaction.triggerRatio", formatRatio(cfg.memberCompaction.triggerRatio));
		this.settingsList.updateValue("memberCompaction.maxTokens", formatTokenCount(cfg.memberCompaction.maxTokens, "不限"));
		this.settingsList.updateValue("cloneInlineTokenLimit", formatTokenCount(cfg.cloneInlineTokenLimit, "50k"));
		this.settingsList.updateValue("bossDelivery", cfg.bossDelivery);
		this.settingsList.updateValue("codemode", cfg.codemode ? "true" : "false");
		this.settingsList.updateValue("readonlySandbox", cfg.readonlySandbox ? "true" : "false");
		this.settingsList.updateValue("roleModels", summarizeRoleMap(cfg.roleModels));
		this.settingsList.updateValue("roleThinking", summarizeRoleMap(cfg.roleThinking));
		this.settingsList.updateValue("maxTeamSize", String(cfg.maxTeamSize));
		this.settingsList.updateValue("maxDepartmentDepth", String(cfg.maxDepartmentDepth));
		this.settingsList.updateValue("growthApprovalThreshold", formatGrowthRatio(cfg.growthApprovalThreshold));
		this.settingsList.updateValue("rackSize", String(cfg.rackSize));
		this.settingsList.updateValue("stallTimeoutMs", formatDurationMs(cfg.stallTimeoutMs, "120s"));
		this.settingsList.updateValue("taskTimeoutMs", formatDurationMs(cfg.taskTimeoutMs, "关闭"));
		this.settingsList.updateValue("maxTaskDurationMs", formatDurationMs(cfg.maxTaskDurationMs, "不限"));
		this.settingsList.updateValue("view.motion", cfg.view?.motion ?? "on");
		this.settingsList.updateValue("view.ascii", cfg.view?.ascii ? "true" : "false");
	}

	private handleSettingChange(id: string, newValue: string): void {
		switch (id) {
			case "scope": {
				const matched = this.scopes.find((s) => scopeDisplayLabel(s) === newValue);
				if (matched) {
					this.scope = matched;
					this.headerText.setText(this.renderHeader());
					this.setStatus(true, `保存层级切换为：${this.bridge.describeScope(this.scope)}`);
				}
				return;
			}
			case "memberCompaction.bili":
				this.applyAndSync({ memberCompaction: { bili: newValue === "true" } });
				return;
			case "memberCompaction.triggerRatio":
				this.applyAndSync({ memberCompaction: { triggerRatio: parseRatioLabel(newValue) } });
				return;
			case "memberCompaction.maxTokens": {
				const parsed = parseTokenLabel(newValue);
				this.applyAndSync({ memberCompaction: { maxTokens: parsed > 0 ? parsed : null } });
				return;
			}
			case "cloneInlineTokenLimit": {
				const parsed = parseTokenLabel(newValue);
				if (parsed >= 1_000) this.applyAndSync({ cloneInlineTokenLimit: parsed });
				return;
			}
			case "bossDelivery":
				this.applyAndSync({ bossDelivery: newValue as BossDelivery });
				return;
			case "codemode":
				this.applyAndSync({ codemode: newValue === "true" });
				return;
			case "readonlySandbox":
				this.applyAndSync({ readonlySandbox: newValue === "true" });
				return;
			case "maxTeamSize":
				this.applyAndSync({ maxTeamSize: Number.parseInt(newValue, 10) });
				return;
			case "maxDepartmentDepth":
				this.applyAndSync({ maxDepartmentDepth: Number.parseInt(newValue, 10) });
				return;
			case "growthApprovalThreshold":
				this.applyAndSync({ growthApprovalThreshold: parseGrowthLabel(newValue) });
				return;
			case "rackSize":
				this.applyAndSync({ rackSize: Number.parseInt(newValue, 10) });
				return;
			case "stallTimeoutMs":
				this.applyAndSync({ stallTimeoutMs: parseDurationLabel(newValue) });
				return;
			case "taskTimeoutMs":
				this.applyAndSync({ taskTimeoutMs: parseDurationLabel(newValue) });
				return;
			case "maxTaskDurationMs":
				this.applyAndSync({ maxTaskDurationMs: parseDurationLabel(newValue) });
				return;
			case "view.motion":
				this.applyAndSync({ view: { motion: newValue === "off" ? "off" : "on" } });
				return;
			case "view.ascii":
				this.applyAndSync({ view: { ascii: newValue === "true" } });
				return;
		}
	}

	getSettingsList(): SettingsList {
		return this.settingsList;
	}

	handleInput(data: string): void {
		this.settingsList.handleInput(data);
	}
}

/** 在当前会话窗口打开交互式设置面板；非交互环境返回 false 以回退纯文本摘要。 */
export async function openStewardSettingsDialog(
	ctx: ExtensionContext,
	bridge: StewardSettingsBridge,
): Promise<boolean> {
	if (!ctx.hasUI || typeof ctx.ui.custom !== "function") return false;
	await withDialogGuard(async () => {
		await ctx.ui.custom<void>((tui, theme, _kb, done) => {
			const component = new StewardSettingsComponent(
				{
					...bridge,
					applyPatch: (patch, scope) => {
						const res = bridge.applyPatch(patch, scope);
						tui.requestRender();
						return res;
					},
				},
				theme as unknown as SettingsThemeLike,
				() => done(),
			);
			return component;
		});
	});
	return true;
}

/** 解析布尔值字符串（支持 true/false/on/off/1/0）。 */
function parseBoolArg(raw: string): boolean | undefined {
	const v = raw.trim().toLowerCase();
	if (v === "true" || v === "on" || v === "1" || v === "yes") return true;
	if (v === "false" || v === "off" || v === "0" || v === "no") return false;
	return undefined;
}

/** 解析 `/steward settings set <key> <value>` 为合法的 `ConfigPatch`。 */
export function parseSettingCliAssignment(
	keyRaw: string,
	valueRaw: string,
): { ok: true; patch: ConfigPatch; display: string } | { ok: false; message: string } {
	const key = keyRaw.trim();
	const val = valueRaw.trim();
	if (!key || !val) {
		return { ok: false, message: "用法：/steward settings set <key> <value> [--global|--project|--team]" };
	}

	switch (key) {
		case "bossDelivery": {
			if (val !== "auto" && val !== "steer" && val !== "queue") {
				return { ok: false, message: "bossDelivery 仅支持 auto | steer | queue" };
			}
			return { ok: true, patch: { bossDelivery: val }, display: `bossDelivery = ${val}` };
		}
		case "codemode":
		case "readonlySandbox": {
			const b = parseBoolArg(val);
			if (b === undefined) return { ok: false, message: `${key} 仅支持 true | false` };
			return { ok: true, patch: { [key]: b }, display: `${key} = ${b}` };
		}
		case "memberCompaction.bili":
		case "bili": {
			const b = parseBoolArg(val);
			if (b === undefined) return { ok: false, message: "memberCompaction.bili 仅支持 true | false" };
			return { ok: true, patch: { memberCompaction: { bili: b } }, display: `memberCompaction.bili = ${b}` };
		}
		case "memberCompaction.triggerRatio":
		case "triggerRatio": {
			const lower = val.toLowerCase();
			let num: number;
			if (lower === "off" || lower === "none" || lower === "0") {
				num = 0;
			} else if (lower.endsWith("%")) {
				num = Number(lower.slice(0, -1)) / 100;
			} else {
				num = Number(lower);
			}
			if (!Number.isFinite(num) || (num !== 0 && (num < 0.1 || num > 0.99))) {
				return { ok: false, message: "memberCompaction.triggerRatio 必须为 0（关闭）或 0.1～0.99（也可写如 70%）" };
			}
			return {
				ok: true,
				patch: { memberCompaction: { triggerRatio: num } },
				display: `memberCompaction.triggerRatio = ${formatRatio(num)}`,
			};
		}
		case "memberCompaction.maxTokens":
		case "maxTokens": {
			const lower = val.toLowerCase();
			if (lower === "0" || lower === "off" || lower === "none" || lower === "null" || lower === "clear") {
				return { ok: true, patch: { memberCompaction: { maxTokens: null } }, display: "memberCompaction.maxTokens = 不限" };
			}
			const parsed = parseTokenLabel(val);
			if (parsed < 10_000) {
				return { ok: false, message: "memberCompaction.maxTokens 必须 ≥ 10000（支持 140k 写法），或传 0/clear 清除" };
			}
			return {
				ok: true,
				patch: { memberCompaction: { maxTokens: parsed } },
				display: `memberCompaction.maxTokens = ${formatTokenCount(parsed, "不限")}`,
			};
		}
		case "cloneInlineTokenLimit": {
			const parsed = parseTokenLabel(val);
			if (parsed < 1_000) {
				return { ok: false, message: "cloneInlineTokenLimit 必须 ≥ 1000（支持 50k 写法）" };
			}
			return {
				ok: true,
				patch: { cloneInlineTokenLimit: parsed },
				display: `cloneInlineTokenLimit = ${formatTokenCount(parsed, "50k")}`,
			};
		}
		case "rackSize":
		case "maxTeamSize":
		case "maxDepartmentDepth": {
			const num = Number(val);
			if (!Number.isFinite(num) || !Number.isInteger(num) || num < 1) {
				return { ok: false, message: `${key} 必须为 ≥ 1 的整数` };
			}
			return { ok: true, patch: { [key]: num }, display: `${key} = ${num}` };
		}
		case "growthApprovalThreshold": {
			const lower = val.toLowerCase();
			const num = lower.endsWith("%") ? Number(lower.slice(0, -1)) / 100 : Number(lower);
			if (!Number.isFinite(num) || num < 0) {
				return { ok: false, message: "growthApprovalThreshold 必须为 ≥ 0 的数字或百分比（如 0.3 / 30%）" };
			}
			return { ok: true, patch: { growthApprovalThreshold: num }, display: `growthApprovalThreshold = ${formatGrowthRatio(num)}` };
		}
		case "stallTimeoutMs": {
			const ms = parseDurationLabel(val);
			if (ms < 1) return { ok: false, message: "stallTimeoutMs 必须 ≥ 1（支持 120s / 2m 写法）" };
			return { ok: true, patch: { stallTimeoutMs: ms }, display: `stallTimeoutMs = ${formatDurationMs(ms, "120s")}` };
		}
		case "taskTimeoutMs":
		case "maxTaskDurationMs": {
			const ms = parseDurationLabel(val);
			if (!Number.isFinite(ms) || ms < 0) return { ok: false, message: `${key} 必须 ≥ 0（支持 15m / 900s / 0 写法）` };
			return { ok: true, patch: { [key]: ms }, display: `${key} = ${formatDurationMs(ms, "0")}` };
		}
		case "view.motion": {
			if (val !== "on" && val !== "off") return { ok: false, message: "view.motion 仅支持 on | off" };
			return { ok: true, patch: { view: { motion: val } }, display: `view.motion = ${val}` };
		}
		case "view.ascii": {
			const b = parseBoolArg(val);
			if (b === undefined) return { ok: false, message: "view.ascii 仅支持 true | false" };
			return { ok: true, patch: { view: { ascii: b } }, display: `view.ascii = ${b}` };
		}
		default: {
			if (key.startsWith("roleModels.")) {
				const role = key.slice("roleModels.".length) as MemberRole;
				if (!ROLES.includes(role)) {
					return { ok: false, message: `未知角色「${role}」，仅支持 ${ROLES.join(" / ")}` };
				}
				const lower = val.toLowerCase();
				if (lower === "clear" || lower === "none" || lower === "null" || lower === "boss") {
					return { ok: true, patch: { roleModels: { [role]: null } }, display: `roleModels.${role} = ${FOLLOW_BOSS_LABEL}` };
				}
				return { ok: true, patch: { roleModels: { [role]: val } }, display: `roleModels.${role} = ${val}` };
			}
			if (key.startsWith("roleThinking.")) {
				const role = key.slice("roleThinking.".length) as MemberRole;
				if (!ROLES.includes(role)) {
					return { ok: false, message: `未知角色「${role}」，仅支持 ${ROLES.join(" / ")}` };
				}
				const lower = val.toLowerCase();
				if (lower === "clear" || lower === "none" || lower === "null" || lower === "boss") {
					return { ok: true, patch: { roleThinking: { [role]: null } }, display: `roleThinking.${role} = ${FOLLOW_BOSS_LABEL}` };
				}
				if (!isThinkingLevel(lower)) {
					return { ok: false, message: `非法思考强度「${val}」，仅支持 ${THINKING_LEVELS.join(" / ")} 或 clear` };
				}
				return { ok: true, patch: { roleThinking: { [role]: lower } }, display: `roleThinking.${role} = ${lower}` };
			}
			return {
				ok: false,
				message: `未知配置项「${key}」。支持：memberCompaction.bili / memberCompaction.triggerRatio / memberCompaction.maxTokens / cloneInlineTokenLimit / bossDelivery / codemode / readonlySandbox / roleModels.<role> / roleThinking.<role> / maxTeamSize / maxDepartmentDepth / growthApprovalThreshold / rackSize / stallTimeoutMs / taskTimeoutMs / maxTaskDurationMs / view.motion / view.ascii`,
			};
		}
	}
}

/** 格式化当前生效配置摘要（供非交互模式或 `/steward settings --plain` 输出）。 */
export function formatSettingsSummary(cfg: StewardConfig, configPath: string): string {
	return [
		`Steward 当前生效配置（默认写入：${configPath}）`,
		`  memberCompaction.bili           ${cfg.memberCompaction.bili}`,
		`  memberCompaction.triggerRatio   ${formatRatio(cfg.memberCompaction.triggerRatio)}`,
		`  memberCompaction.maxTokens      ${formatTokenCount(cfg.memberCompaction.maxTokens, "不限")}`,
		`  cloneInlineTokenLimit           ${formatTokenCount(cfg.cloneInlineTokenLimit, "50k")}`,
		`  bossDelivery                    ${cfg.bossDelivery}`,
		`  codemode                        ${cfg.codemode}`,
		`  readonlySandbox                 ${cfg.readonlySandbox}`,
		`  roleModels                      ${summarizeRoleMap(cfg.roleModels)}`,
		`  roleThinking                    ${summarizeRoleMap(cfg.roleThinking)}`,
		`  maxTeamSize                     ${cfg.maxTeamSize}`,
		`  maxDepartmentDepth              ${cfg.maxDepartmentDepth}`,
		`  growthApprovalThreshold         ${formatGrowthRatio(cfg.growthApprovalThreshold)}`,
		`  rackSize                        ${cfg.rackSize}`,
		`  stallTimeoutMs                  ${formatDurationMs(cfg.stallTimeoutMs, "120s")}`,
		`  taskTimeoutMs                   ${formatDurationMs(cfg.taskTimeoutMs, "关闭")}`,
		`  maxTaskDurationMs               ${formatDurationMs(cfg.maxTaskDurationMs, "不限")}`,
		`  view.motion                     ${cfg.view?.motion ?? "on"}`,
		`  view.ascii                      ${cfg.view?.ascii ? "true" : "false"}`,
		"快捷修改：/steward settings set <key> <value> [--global|--project|--team]",
	].join("\n");
}
