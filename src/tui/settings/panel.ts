import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Container, type SettingItem, Spacer, Text } from "@earendil-works/pi-tui";
import { pickLang, type OrdonLanguage } from "../../i18n/index.js";
import type { ConfigPatch, ConfigScope } from "../../project/config.js";
import type { BossDelivery, OrdonConfig } from "../../team/types.js";
import { withDialogGuard } from "../dialog.js";
import {
	formatMemberExtensionsValue,
	languageDisplayLabel,
	parseLanguageDisplay,
	scopeDisplayLabel,
	summarizeModelOverrides,
	summarizeSkillOverrides,
	summarizeThinkingOverrides,
} from "./format.js";
import {
	NUMERIC_SPEC_BY_ID,
	NUMERIC_SPECS,
	type NumericSettingSpec,
	stepDurationMs,
	stepNumericValue,
} from "./numeric.js";
import { MemberExtensionsSubmenu, RoleModelsSubmenu, RoleSkillsSubmenu, RoleThinkingSubmenu } from "./role-submenus.js";
import type { SettingsThemeLike, OrdonSettingsBridge } from "./types.js";
import {
	BorderLine,
	buildSettingsListTheme,
	InteractiveSettingsList,
	NumericInputSubmenu,
	paint,
} from "./widgets.js";

/**
 * The `/ordon settings` main panel component (Pi native style, with bilingual switching, search, ←/→ value stepping,
 * digits-only Enter input and the multi-level manager model/thinking/skills submenus).
 */
export class OrdonSettingsComponent extends Container {
	private readonly bridge: OrdonSettingsBridge;
	private readonly theme: SettingsThemeLike | undefined;
	private readonly settingsList: InteractiveSettingsList;
	private readonly headerText: Text;
	private readonly statusText: Text;
	private scope: ConfigScope;
	private readonly scopes: readonly ConfigScope[];
	private lang: OrdonLanguage;

	constructor(
		bridge: OrdonSettingsBridge,
		theme: SettingsThemeLike | undefined,
		onClose: () => void,
	) {
		super();
		this.bridge = bridge;
		this.theme = theme;
		this.scopes = bridge.getAvailableScopes();
		this.scope = bridge.getInitialScope();
		this.lang = bridge.getConfig().language ?? "en";

		this.addChild(new BorderLine(theme));
		this.headerText = new Text(this.renderHeader(), 0, 0);
		this.addChild(this.headerText);
		this.addChild(new Spacer(1));

		this.settingsList = new InteractiveSettingsList(
			this.buildItems(),
			12,
			buildSettingsListTheme(theme),
			(id, newValue) => this.handleSettingChange(id, newValue),
			onClose,
			{
				enableSearch: true,
				hintText: () =>
					pickLang(this.lang, {
						en: "  Type to search · ←/→ adjust/cycle · Enter edit/submenu · Esc close",
						zh: "  输入搜索 · ←/→ 调数值/切换 · Enter 数字输入/子菜单 · Esc 关闭",
					}),
				emptyLabel: () => (pickLang(this.lang, { en: "  No settings available", zh: "  暂无可配置项" })),
				noMatchLabel: () => (pickLang(this.lang, { en: "  No matching settings", zh: "  未找到匹配配置项" })),
				onAdjust: (id, delta) => this.handleNumericStep(id, delta),
			},
		);
		this.addChild(this.settingsList);

		this.addChild(new Spacer(1));
		this.statusText = new Text(this.renderDefaultStatus(), 0, 0);
		this.addChild(this.statusText);
		this.addChild(new BorderLine(theme));
	}

	private renderHeader(): string {
		const title = paint(this.theme, "accent", pickLang(this.lang, { en: "Ordon Settings", zh: "Ordon 设置" }), true);
		const prefix = pickLang(this.lang, { en: "Target: ", zh: "写入目标：" });
		const target = paint(this.theme, "muted", `${prefix}${this.bridge.describeScope(this.scope, this.lang)}`);
		const base = `  ${title}  ·  ${target}`;
		const overrideNote = this.bridge.describeOverrides?.(this.scope, this.lang) ?? "";
		return overrideNote ? `${base}\n${paint(this.theme, "warning", `  ! ${overrideNote}`)}` : base;
	}

	private renderDefaultStatus(): string {
		return paint(
			this.theme,
			"dim",
			pickLang(this.lang, {
				en: "  Changes save & hot-apply immediately (active tasks uninterrupted; synced on next turn)",
				zh: "  所有修改即时保存并热生效（运行中成员不打断，下次派活自动生效）",
			}),
		);
	}

	private setStatus(ok: boolean, text: string): void {
		const icon = ok ? "✓" : "✗";
		const color = ok ? "success" : "error";
		this.statusText.setText(paint(this.theme, color, `  ${icon} ${text}`));
	}

	private getScopeConfig(): OrdonConfig {
		return this.bridge.getConfig(this.scope);
	}

	private applyAndSync(patch: ConfigPatch, preserveId?: string): void {
		const prevLang = this.lang;
		const result = this.bridge.applyPatch(patch, this.scope);
		const scopedCfg = this.getScopeConfig();
		const nextLang =
			patch.language !== undefined
				? (scopedCfg.language ?? patch.language)
				: (this.bridge.getConfig().language ?? prevLang);
		this.lang = nextLang;
		this.headerText.setText(this.renderHeader());
		if (nextLang !== prevLang) {
			this.settingsList.replaceItems(this.buildItems(), preserveId ?? "language");
		} else {
			this.syncAllValues();
		}
		this.setStatus(result.ok, result.message);
	}

	private handleNumericStep(id: string, delta: -1 | 1): boolean {
		const spec = NUMERIC_SPEC_BY_ID.get(id);
		if (!spec) return false;
		const cfg = this.getScopeConfig();
		if (spec.duration) {
			const currentMs = spec.duration.getMs(cfg);
			const nextMs = stepDurationMs(currentMs, spec.duration, delta);
			if (nextMs === currentMs) return true;
			this.applyAndSync(spec.duration.toPatchMs(nextMs), id);
			return true;
		}
		const current = spec.getDisplayInt(cfg);
		const next = stepNumericValue(spec, current, delta);
		if (next === current) return true;
		this.applyAndSync(spec.toPatch(next), id);
		return true;
	}

	private buildNumericItem(spec: NumericSettingSpec, cfg: OrdonConfig): SettingItem {
		return {
			id: spec.id,
			label: pickLang(this.lang, spec.title),
			description: pickLang(this.lang, spec.description),
			currentValue: spec.formatDisplay(cfg, this.lang),
			submenu: (_cur, done) =>
				new NumericInputSubmenu(
					spec,
					this.getScopeConfig(),
					this.lang,
					this.theme,
					(patch) => {
						this.applyAndSync(patch, spec.id);
						done(spec.formatDisplay(this.getScopeConfig(), this.lang));
					},
					() => done(),
				),
		};
	}

	private buildItems(): SettingItem[] {
		const cfg = this.getScopeConfig();
		const lang = this.lang;
		const scopeValues = this.scopes.map((s) => scopeDisplayLabel(s, lang));
		const numeric = (id: string): SettingItem => this.buildNumericItem(NUMERIC_SPEC_BY_ID.get(id)!, cfg);

		return [
			{
				id: "scope",
				label: pickLang(lang, { en: "Config Save Scope", zh: "配置保存层级" }),
				description:
					pickLang(lang, {
						en: "Choose which config.json receives edits (reads merge Global → Project → Team; teams created via /ordon team create read only their own snapshot)",
						zh: "决定本次修改写入哪个 config.json（读取按 全局 → 项目 → 团队 合并；/ordon team create 新建的快照团队仅读自身快照）",
					}),
				currentValue: scopeDisplayLabel(this.scope, lang),
				values: scopeValues,
			},
			{
				id: "language",
				label: pickLang(lang, { en: "Project Language", zh: "项目主体语言" }),
				description:
					pickLang(lang, {
						en: "Switch project primary language (en = English default, zh = Chinese; applies live)",
						zh: "切换项目主体语言（en 默认英文 / zh 中文，设置面板与 CLI 即时切换）",
					}),
				currentValue: languageDisplayLabel(cfg.language),
				values: [languageDisplayLabel("en"), languageDisplayLabel("zh")],
			},
			{
				id: "memberCompaction.bili",
				label: pickLang(lang, { en: "Member Bili Extension", zh: "员工启用 Bili 扩展" }),
				description:
					pickLang(lang, {
						en: "true: load installed billion-context for members; false: Boss only, members use native Pi compaction",
						zh: "true：用户已安装 billion-context 时自动引入；false：仅 Boss 保留，员工改由 Pi 原生压缩接管",
					}),
				currentValue: cfg.memberCompaction.bili ? "true" : "false",
				values: ["true", "false"],
			},
			numeric("memberCompaction.triggerRatio"),
			numeric("memberCompaction.maxTokens"),
			numeric("cloneInlineTokenLimit"),
			{
				id: "bossDelivery",
				label: pickLang(lang, { en: "Boss Receipt Delivery", zh: "Boss 回执投递方式" }),
				description:
					pickLang(lang, {
						en: "auto: queue completions, steer failures/blockers; steer: interrupt immediately; queue: wait for turn end",
						zh: "auto：正常完工排队、失败/阻塞立刻插入；steer：全部立刻插入；queue：全部等本轮结束再给",
					}),
				currentValue: cfg.bossDelivery,
				values: ["auto", "steer", "queue"],
			},
			{
				id: "codemode",
				label: pickLang(lang, { en: "Codemode Sandbox", zh: "全员 Codemode 沙箱" }),
				description:
					pickLang(lang, {
						en: "Enable Pi codemode sandbox script tool for Boss and all members (hot-toggled for Boss)",
						zh: "为前台 Boss 与全体员工开启 Pi codemode 沙箱脚本工具（Boss 当场热开关，员工下次派活同步）",
					}),
				currentValue: cfg.codemode ? "true" : "false",
				values: ["true", "false"],
			},
			{
				id: "readonlySandbox",
				label: pickLang(lang, { en: "Read-Only bwrap Sandbox", zh: "只读角色 bwrap 沙箱" }),
				description:
					pickLang(lang, {
						en: "Mount repository read-only via Linux bubblewrap for reviewer / read-only tasks when available",
						zh: "Linux + bwrap 可用时对 reviewer 等只读角色的 bash 套内核只读挂载",
					}),
				currentValue: cfg.readonlySandbox ? "true" : "false",
				values: ["true", "false"],
			},
			{
				id: "deptAutoCheckpoint",
				label: pickLang(lang, { en: "Dept Worktree Auto-Checkpoint", zh: "部门工作树切出前自动快照" }),
				description:
					pickLang(lang, {
						en: "Auto-checkpoint dirty department/parent worktrees before branching child worktrees (never touches root repo)",
						zh: "从部门或父流水线工作树切出子工作树前自动快照未提交改动，让下级完整继承现场（绝不触碰根主仓）",
					}),
				currentValue: cfg.deptAutoCheckpoint ? "true" : "false",
				values: ["true", "false"],
			},
			{
				id: "roleModels",
				label: pickLang(lang, { en: "Role & Manager Models", zh: "角色与分级部长模型" }),
				description:
					pickLang(lang, {
						en: "Configure per-level Manager models (L1..Ln inherit direct leader) and Worker / Reviewer / Explorer models",
						zh: "按部门层级单独配置各级部长模型（默认继承直属上级）及 worker / reviewer / explorer 默认模型",
					}),
				currentValue: summarizeModelOverrides(cfg, lang),
				submenu: (_cur, done) =>
					new RoleModelsSubmenu(
						() => this.getScopeConfig(),
						this.bridge.getAvailableModels(),
						this.lang,
						this.theme,
						(role, spec) => this.applyAndSync({ roleModels: { [role]: spec } }),
						(level, spec) =>
							this.applyAndSync({
								managerModels: { [String(level)]: spec },
								...(level === 1 && spec === null ? { roleModels: { manager: null } } : {}),
							}),
						() => done(summarizeModelOverrides(this.getScopeConfig(), this.lang)),
					),
			},
			{
				id: "roleThinking",
				label: pickLang(lang, { en: "Role & Manager Thinking", zh: "角色与分级部长思考强度" }),
				description:
					pickLang(lang, {
						en: "Configure per-level Manager thinking (L1..Ln inherit direct leader) and Worker / Reviewer / Explorer thinking",
						zh: "按部门层级单独配置各级部长思考强度（默认继承直属上级）及 worker / reviewer / explorer 思考强度",
					}),
				currentValue: summarizeThinkingOverrides(cfg, lang),
				submenu: (_cur, done) =>
					new RoleThinkingSubmenu(
						() => this.getScopeConfig(),
						this.lang,
						this.theme,
						(role, level) => this.applyAndSync({ roleThinking: { [role]: level } }),
						(level, thinking) =>
							this.applyAndSync({
								managerThinking: { [String(level)]: thinking },
								...(level === 1 && thinking === null ? { roleThinking: { manager: null } } : {}),
							}),
						() => done(summarizeThinkingOverrides(this.getScopeConfig(), this.lang)),
					),
			},
			{
				id: "roleSkills",
				label: pickLang(lang, { en: "Role & Manager Skills", zh: "角色与分级部长 Skills" }),
				description:
					pickLang(lang, {
						en: "Configure enabled Pi skills per manager tier (L1..Ln inherit superior) and Worker / Reviewer / Explorer (all disabled by default; Boss unchanged)",
						zh: "按部门层级单独配置各级部长与 worker / reviewer / explorer 启用的 Pi skills（默认全部不启用；前台 Boss 保持不变）",
					}),
				currentValue: summarizeSkillOverrides(cfg, lang),
				submenu: (_cur, done) =>
					new RoleSkillsSubmenu(
						() => this.getScopeConfig(),
						this.bridge.getAvailableSkills?.() ?? [],
						this.lang,
						this.theme,
						(role, skills) => this.applyAndSync({ roleSkills: { [role]: skills } }),
						(level, skills) =>
							this.applyAndSync({
								managerSkills: { [String(level)]: skills },
								...(level === 1 && skills === null ? { roleSkills: { manager: null } } : {}),
							}),
						() => done(summarizeSkillOverrides(this.getScopeConfig(), this.lang)),
					),
			},
			{
				id: "memberExtensions",
				label: pickLang(lang, { en: "Member Extensions", zh: "成员全局扩展白名单" }),
				description:
					pickLang(lang, {
						en: "Control which global Pi extensions load inside headless member sessions (Provider extensions, bili, and codemode stay active automatically; Boss unchanged)",
						zh: "控制后台成员加载哪些全局 Pi 扩展（自定义 Provider 扩展、bili 与 codemode 始终自动保留；前台 Boss 不受影响）",
					}),
				currentValue: formatMemberExtensionsValue(cfg.memberExtensions, lang),
				submenu: (_cur, done) =>
					new MemberExtensionsSubmenu(
						this.bridge.getAvailableExtensions?.() ?? [],
						() => this.getScopeConfig().memberExtensions,
						() => this.getScopeConfig().memberCompaction.bili,
						this.lang,
						this.theme,
						(exts) => this.applyAndSync({ memberExtensions: exts }),
						() => done(formatMemberExtensionsValue(this.getScopeConfig().memberExtensions, this.lang)),
					),
			},
			numeric("maxTeamSize"),
			numeric("maxDepartmentDepth"),
			numeric("directSpanRemindThreshold"),
			numeric("rackSize"),
			numeric("stallTimeoutMs"),
			numeric("taskTimeoutMs"),
			numeric("maxTaskDurationMs"),
			numeric("lowConcurrencyAlertMs"),
			numeric("memberLongTaskAlertMs"),
			numeric("waitTimeoutMs"),
			numeric("notifyCoalesceMs"),
			{
				id: "view.motion",
				label: pickLang(lang, { en: "View Message Animation", zh: "视图消息飞行动画" }),
				description:
					pickLang(lang, {
						en: "Animated message arrows in /ordon view (off shows static arrow for 1s)",
						zh: "/ordon view 消息箭头飞行动画（off 时直接出现 1 秒后消失）",
					}),
				currentValue: cfg.view?.motion ?? "on",
				values: ["on", "off"],
			},
			{
				id: "view.ascii",
				label: pickLang(lang, { en: "View Pure ASCII Mode", zh: "视图纯 ASCII 模式" }),
				description:
					pickLang(lang, {
						en: "Force pure ASCII glyphs in /ordon view for terminals without Unicode box-drawing fonts",
						zh: "/ordon view 强制使用纯 ASCII 符号（兼容字体不全终端）",
					}),
				currentValue: cfg.view?.ascii ? "true" : "false",
				values: ["false", "true"],
			},
		];
	}

	private syncAllValues(): void {
		const cfg = this.getScopeConfig();
		const lang = this.lang;
		this.settingsList.updateValue("scope", scopeDisplayLabel(this.scope, lang));
		this.settingsList.updateValue("language", languageDisplayLabel(cfg.language));
		this.settingsList.updateValue("memberCompaction.bili", cfg.memberCompaction.bili ? "true" : "false");
		this.settingsList.updateValue("bossDelivery", cfg.bossDelivery);
		this.settingsList.updateValue("codemode", cfg.codemode ? "true" : "false");
		this.settingsList.updateValue("readonlySandbox", cfg.readonlySandbox ? "true" : "false");
		this.settingsList.updateValue("deptAutoCheckpoint", cfg.deptAutoCheckpoint ? "true" : "false");
		this.settingsList.updateValue("roleModels", summarizeModelOverrides(cfg, lang));
		this.settingsList.updateValue("roleThinking", summarizeThinkingOverrides(cfg, lang));
		this.settingsList.updateValue("roleSkills", summarizeSkillOverrides(cfg, lang));
		this.settingsList.updateValue("memberExtensions", formatMemberExtensionsValue(cfg.memberExtensions, lang));
		for (const spec of NUMERIC_SPECS) {
			this.settingsList.updateValue(spec.id, spec.formatDisplay(cfg, lang));
		}
		this.settingsList.updateValue("view.motion", cfg.view?.motion ?? "on");
		this.settingsList.updateValue("view.ascii", cfg.view?.ascii ? "true" : "false");
	}

	private handleSettingChange(id: string, newValue: string): void {
		switch (id) {
			case "scope": {
				const matched = this.scopes.find((s) => scopeDisplayLabel(s, this.lang) === newValue);
				if (matched) {
					this.scope = matched;
					this.headerText.setText(this.renderHeader());
					this.syncAllValues();
					this.setStatus(
						true,
						pickLang(this.lang, {
							en: `Save scope switched to: ${this.bridge.describeScope(this.scope, this.lang)}`,
							zh: `保存层级切换为：${this.bridge.describeScope(this.scope, this.lang)}`,
						}),
					);
				}
				return;
			}
			case "language":
				this.applyAndSync({ language: parseLanguageDisplay(newValue) }, "language");
				return;
			case "memberCompaction.bili":
				this.applyAndSync({ memberCompaction: { bili: newValue === "true" } });
				return;
			case "bossDelivery":
				this.applyAndSync({ bossDelivery: newValue as BossDelivery });
				return;
			case "codemode":
				this.applyAndSync({ codemode: newValue === "true" });
				return;
			case "readonlySandbox":
				this.applyAndSync({ readonlySandbox: newValue === "true" });
				return;
			case "deptAutoCheckpoint":
				this.applyAndSync({ deptAutoCheckpoint: newValue === "true" });
				return;
			case "view.motion":
				this.applyAndSync({ view: { motion: newValue === "off" ? "off" : "on" } });
				return;
			case "view.ascii":
				this.applyAndSync({ view: { ascii: newValue === "true" } });
				return;
		}
	}

	handleInput(data: string): void {
		this.settingsList.handleInput(data);
	}
}

/** Open the interactive settings panel in the current session window; in a non-interactive environment return false so callers fall back to the plain-text summary. */
export async function openOrdonSettingsDialog(
	ctx: ExtensionContext,
	bridge: OrdonSettingsBridge,
): Promise<boolean> {
	if (!ctx.hasUI || typeof ctx.ui.custom !== "function") return false;
	await withDialogGuard(async () => {
		await ctx.ui.custom<void>((tui, theme, _kb, done) => {
			const component = new OrdonSettingsComponent(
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
