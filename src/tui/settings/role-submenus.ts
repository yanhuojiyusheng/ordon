import { Container, type SelectItem, type SettingItem, Spacer, Text } from "@earendil-works/pi-tui";
import { pickLang, type OrdonLanguage } from "../../i18n/index.js";
import { ALL_LOADED_SKILLS_WILDCARD, normalizeSkillNames, THINKING_LEVELS } from "../../rack/model-spec.js";
import { normalizeMemberExtensionAllowlist } from "../../rack/member-extensions.js";
import type { MemberRole, OrdonConfig, ThinkingLevel } from "../../team/types.js";
import {
	allDisabledSkillsLabel,
	allLoadedSkillsLabel,
	configuredManagerModelForLevel,
	configuredManagerSkillsForLevel,
	configuredManagerThinkingForLevel,
	effectiveManagerSkillsForLevel,
	followBossLabel,
	followLeaderLabel,
	formatMemberExtensionsValue,
	formatSkillTierValue,
	managerLevelLabel,
	ROLE_LABELS,
} from "./format.js";
import {
	type AvailableExtensionOption,
	type AvailableModelOption,
	type AvailableSkillOption,
	CLEAR_VALUE,
	enumeratedDepartmentDepth,
	NON_MANAGER_ROLES,
	type SettingsThemeLike,
} from "./types.js";
import { buildSettingsListTheme, InteractiveSettingsList, paint, SearchableSelectSubmenu } from "./widgets.js";

/** Role and per-level manager model submenu: shows each enumerated department level (`1..min(maxDepartmentDepth, 6)`) plus worker/reviewer/explorer. */
export class RoleModelsSubmenu extends Container {
	private readonly list: InteractiveSettingsList;

	constructor(
		getConfig: () => OrdonConfig,
		availableModels: readonly AvailableModelOption[],
		lang: OrdonLanguage,
		theme: SettingsThemeLike | undefined,
		onSelectRoleModel: (role: Exclude<MemberRole, "manager">, modelSpec: string | null) => void,
		onSelectManagerLevelModel: (level: number, modelSpec: string | null) => void,
		onDone: () => void,
	) {
		super();
		const cfg = getConfig();
		const depth = enumeratedDepartmentDepth(cfg);

		const buildModelOptions = (cur: string, inheritLabel: string): SelectItem[] => {
			const options: SelectItem[] = [
				{
					value: CLEAR_VALUE,
					label: `${cur === inheritLabel ? "✓ " : "  "}${inheritLabel}${pickLang(lang, { en: " (Clear override)", zh: "（清除覆盖）" })}`,
					description:
						pickLang(lang, { en: "Clear override and inherit from superior / Boss", zh: "移除本层模型覆盖，改由默认继承链决定" }),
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
			if (cur !== inheritLabel && !seen.has(cur)) {
				options.splice(1, 0, {
					value: cur,
					label: `✓ ${cur}`,
					description: pickLang(lang, { en: "Currently configured", zh: "当前已配置" }),
				});
			}
			return options;
		};

		const items: SettingItem[] = [];
		for (let level = 1; level <= depth; level += 1) {
			const inherit = followLeaderLabel(level, lang);
			const current = configuredManagerModelForLevel(cfg, level) ?? inherit;
			const label = managerLevelLabel(level, depth, lang);
			items.push({
				id: `manager:${level}`,
				label,
				description:
					level === 1
						? pickLang(lang, {
							en: "Default model for L1 department managers (inherits Boss when unset)",
							zh: "一级部门部长默认模型（未配置时跟随前台 boss 模型）",
						})
						: pickLang(lang, {
							en: `Default model for L${level} sub-department managers (inherits their direct leader / L${level - 1} when unset)`,
							zh: `${level} 级子部门部长默认模型（未配置时默认继承其直属上级 L${level - 1} 部长模型）`,
						}),
				currentValue: current,
				submenu: (cur, done) =>
					new SearchableSelectSubmenu(
						pickLang(lang, { en: `${label} Model`, zh: `${label} 默认模型` }),
						pickLang(lang, {
							en: "Choose default model for this manager tier (saved & applied immediately)",
							zh: "选择该层级部长默认模型（立刻保存并热生效）",
						}),
						buildModelOptions(cur, inherit),
						cur === inherit ? CLEAR_VALUE : cur,
						lang,
						theme,
						(selected) => {
							const nextSpec = selected === CLEAR_VALUE ? null : selected;
							onSelectManagerLevelModel(level, nextSpec);
							const updated = configuredManagerModelForLevel(getConfig(), level) ?? inherit;
							done(updated);
						},
						() => done(),
					),
			});
		}

		const bossInherit = followBossLabel(lang);
		for (const role of NON_MANAGER_ROLES) {
			const current = cfg.roleModels?.[role] ?? bossInherit;
			const label = pickLang(lang, ROLE_LABELS[role]);
			items.push({
				id: role,
				label,
				description:
					pickLang(lang, {
						en: `Default model for ${role} role (inherits Boss model when unset)`,
						zh: `设置 ${role} 默认模型（清除后跟随前台 boss 当前模型）`,
					}),
				currentValue: current,
				submenu: (cur, done) =>
					new SearchableSelectSubmenu(
						pickLang(lang, { en: `${label} Model`, zh: `${label} 默认模型` }),
						pickLang(lang, {
							en: "Choose default model for this role (saved & applied immediately)",
							zh: "选择该角色新派活与重绑时使用的默认模型（立刻保存并热生效）",
						}),
						buildModelOptions(cur, bossInherit),
						cur === bossInherit ? CLEAR_VALUE : cur,
						lang,
						theme,
						(selected) => {
							const nextSpec = selected === CLEAR_VALUE ? null : selected;
							onSelectRoleModel(role, nextSpec);
							const updated = getConfig().roleModels?.[role] ?? bossInherit;
							done(updated);
						},
						() => done(),
					),
			});
		}

		this.addChild(
			new Text(
				paint(
					theme,
					"accent",
					pickLang(lang, { en: "Role & Manager-Tier Models", zh: "角色与分级部长默认模型（managerModels / roleModels）" }),
					true,
				),
				0,
				0,
			),
		);
		this.addChild(new Spacer(1));
		this.list = new InteractiveSettingsList(
			items,
			Math.min(items.length, 10),
			buildSettingsListTheme(theme),
			() => {},
			onDone,
			{
				hintText: () =>
					pickLang(lang, {
						en: "  ↑↓ navigate · Enter choose model · Esc back",
						zh: "  ↑↓ 移动 · Enter 选择模型 · Esc 返回",
					}),
			},
		);
		this.addChild(this.list);
	}

	handleInput(data: string): void {
		this.list.handleInput(data);
	}
}

/** Role and per-level manager thinking submenu: `←`/`→` and `Enter` cycle the value. */
export class RoleThinkingSubmenu extends Container {
	private readonly list: InteractiveSettingsList;

	constructor(
		getConfig: () => OrdonConfig,
		lang: OrdonLanguage,
		theme: SettingsThemeLike | undefined,
		onSelectRoleThinking: (role: Exclude<MemberRole, "manager">, level: ThinkingLevel | null) => void,
		onSelectManagerLevelThinking: (level: number, thinking: ThinkingLevel | null) => void,
		onDone: () => void,
	) {
		super();
		const cfg = getConfig();
		const depth = enumeratedDepartmentDepth(cfg);
		const items: SettingItem[] = [];

		for (let level = 1; level <= depth; level += 1) {
			const inherit = followLeaderLabel(level, lang);
			const label = managerLevelLabel(level, depth, lang);
			items.push({
				id: `manager:${level}`,
				label,
				description:
					level === 1
						? pickLang(lang, {
							en: `Default thinking level for L1 managers ("${inherit}" clears override)`,
							zh: `一级部长默认思考强度（“${inherit}”表示清除覆盖）`,
						})
						: pickLang(lang, {
							en: `Default thinking level for L${level} managers ("${inherit}" inherits direct leader)`,
							zh: `${level} 级部长默认思考强度（“${inherit}”表示继承直属上级）`,
						}),
				currentValue: configuredManagerThinkingForLevel(cfg, level) ?? inherit,
				values: [inherit, ...THINKING_LEVELS],
			});
		}

		const bossInherit = followBossLabel(lang);
		for (const role of NON_MANAGER_ROLES) {
			items.push({
				id: role,
				label: pickLang(lang, ROLE_LABELS[role]),
				description:
					pickLang(lang, {
						en: `Default thinking level for ${role} ("${bossInherit}" clears override)`,
						zh: `设置 ${role} 默认思考强度（“${bossInherit}”表示清除覆盖）`,
					}),
				currentValue: cfg.roleThinking?.[role] ?? bossInherit,
				values: [bossInherit, ...THINKING_LEVELS],
			});
		}

		this.addChild(
			new Text(
				paint(
					theme,
					"accent",
					pickLang(lang, { en: "Role & Manager-Tier Thinking", zh: "角色与分级部长思考强度（managerThinking / roleThinking）" }),
					true,
				),
				0,
				0,
			),
		);
		this.addChild(new Spacer(1));
		this.list = new InteractiveSettingsList(
			items,
			Math.min(items.length, 10),
			buildSettingsListTheme(theme),
			(id, newValue) => {
				if (id.startsWith("manager:")) {
					const level = Number(id.slice("manager:".length));
					const inherit = followLeaderLabel(level, lang);
					const nextLevel = newValue === inherit ? null : (newValue as ThinkingLevel);
					onSelectManagerLevelThinking(level, nextLevel);
					const updated = configuredManagerThinkingForLevel(getConfig(), level) ?? inherit;
					this.list.updateValue(id, updated);
					return;
				}
				const role = id as Exclude<MemberRole, "manager">;
				const nextLevel = newValue === bossInherit ? null : (newValue as ThinkingLevel);
				onSelectRoleThinking(role, nextLevel);
				const updated = getConfig().roleThinking?.[role] ?? bossInherit;
				this.list.updateValue(id, updated);
			},
			onDone,
			{
				hintText: () =>
					pickLang(lang, {
						en: "  ↑↓ navigate · ←/→ or Enter cycle · Esc back",
						zh: "  ↑↓ 移动 · ←/→ 或 Enter 切换强度 · Esc 返回",
					}),
			},
		);
		this.addChild(this.list);
	}

	handleInput(data: string): void {
		this.list.handleInput(data);
	}
}

const SKILL_ACTION_INHERIT = "__inherit__";
const SKILL_ACTION_DISABLE_ALL = "__disable_all__";
const SKILL_ACTION_ENABLE_ALL = "__enable_all__";
const SKILL_ITEM_PREFIX = "skill:";

/** Multi-select skill checklist submenu for one role or manager tier (backed by Pi's currently loaded skills). */
class SkillMultiSelectSubmenu extends Container {
	private readonly list: InteractiveSettingsList;
	private readonly summaryText: Text;
	private readonly availableSkills: readonly AvailableSkillOption[];
	private readonly getExplicit: () => string[] | undefined;
	private readonly getEffective: () => string[];
	private readonly inheritLabel: string | undefined;
	private readonly lang: OrdonLanguage;
	private readonly theme: SettingsThemeLike | undefined;
	private readonly onUpdate: (next: string[] | null) => void;

	constructor(
		title: string,
		availableSkills: readonly AvailableSkillOption[],
		getExplicit: () => string[] | undefined,
		getEffective: () => string[],
		inheritLabel: string | undefined,
		lang: OrdonLanguage,
		theme: SettingsThemeLike | undefined,
		onUpdate: (next: string[] | null) => void,
		onDone: () => void,
	) {
		super();
		this.availableSkills = availableSkills;
		this.getExplicit = getExplicit;
		this.getEffective = getEffective;
		this.inheritLabel = inheritLabel;
		this.lang = lang;
		this.theme = theme;
		this.onUpdate = onUpdate;

		this.addChild(new Text(paint(theme, "accent", title, true), 0, 0));
		this.summaryText = new Text(this.renderSummaryLine(), 0, 0);
		this.addChild(this.summaryText);
		this.addChild(new Spacer(1));

		this.list = new InteractiveSettingsList(
			this.buildItems(),
			10,
			buildSettingsListTheme(theme),
			(id) => this.handleToggle(id),
			onDone,
			{
				enableSearch: true,
				onAdjust: (id) => id.startsWith("__"),
				hintText: () =>
					pickLang(lang, {
						en: "  Type to search · ↑↓ navigate · Enter/Space toggle · Esc back",
						zh: "  输入搜索 · ↑↓ 移动 · Enter/Space 勾选或切换 · Esc 返回",
					}),
				emptyLabel: () =>
					pickLang(lang, {
						en: "  No skills currently loaded in Pi",
						zh: "  当前 Pi 未加载任何 skill",
					}),
				noMatchLabel: () =>
					pickLang(lang, {
						en: "  No matching skills",
						zh: "  未找到匹配的 skill",
					}),
			},
		);
		this.addChild(this.list);
	}

	private renderSummaryLine(): string {
		const explicit = this.getExplicit();
		const effective = normalizeSkillNames(this.getEffective());
		const loadedCount = this.availableSkills.length;
		let text: string;
		if (this.inheritLabel && explicit === undefined) {
			const effectiveSummary =
				effective.length === 0
					? allDisabledSkillsLabel(this.lang)
					: effective.includes(ALL_LOADED_SKILLS_WILDCARD)
						? allLoadedSkillsLabel(this.lang)
						: pickLang(this.lang, { en: `${effective.length} enabled`, zh: `已启用 ${effective.length} 项` });
			text = pickLang(this.lang, {
				en: `Inheriting (${this.inheritLabel}: ${effectiveSummary}) · ${loadedCount} loaded in Pi`,
				zh: `当前继承（${this.inheritLabel}：${effectiveSummary}）· Pi 已加载 ${loadedCount} 项`,
			});
		} else if (effective.includes(ALL_LOADED_SKILLS_WILDCARD)) {
			text = pickLang(this.lang, {
				en: `All loaded skills enabled (${loadedCount} loaded in Pi)`,
				zh: `已启用全部已加载 skills（Pi 当前共 ${loadedCount} 项）`,
			});
		} else if (effective.length === 0) {
			text = pickLang(this.lang, {
				en: `All disabled (0 / ${loadedCount} loaded in Pi)`,
				zh: `全部不启用（0 / Pi 当前已加载 ${loadedCount} 项）`,
			});
		} else {
			text = pickLang(this.lang, {
				en: `Enabled: ${effective.length} / ${loadedCount} loaded in Pi`,
				zh: `已启用：${effective.length} / Pi 当前已加载 ${loadedCount} 项`,
			});
		}
		return paint(this.theme, "muted", text);
	}

	private buildItems(): SettingItem[] {
		const explicit = this.getExplicit();
		const effective = normalizeSkillNames(this.getEffective());
		const isWildcard = effective.includes(ALL_LOADED_SKILLS_WILDCARD);
		const selectedSet = new Set(effective);
		const isDisabled = effective.length === 0 && (!this.inheritLabel || explicit !== undefined);
		const loadedNames = this.availableSkills.map((s) => s.name);
		const allLoadedSelected =
			loadedNames.length > 0 && (isWildcard || loadedNames.every((name) => selectedSet.has(name)));

		const items: SettingItem[] = [];
		if (this.inheritLabel) {
			const active = explicit === undefined;
			items.push({
				id: SKILL_ACTION_INHERIT,
				label: `↺ ${this.inheritLabel}`,
				description: pickLang(this.lang, {
					en: "Clear this tier's override and inherit enabled skills from the superior manager tier",
					zh: "清除本层级单独配置，改为继承直属上级部长的 skills 配置",
				}),
				currentValue: active
					? pickLang(this.lang, { en: "Active", zh: "当前生效" })
					: pickLang(this.lang, { en: "Clear override", zh: "清除覆盖" }),
				values: ["__toggle__"],
			});
		}
		items.push({
			id: SKILL_ACTION_DISABLE_ALL,
			label: pickLang(this.lang, { en: "✕ Disable all skills", zh: "✕ 全部不启用" }),
			description: this.inheritLabel
				? pickLang(this.lang, {
					en: "Explicitly disable all skills for this tier (overrides superior manager's skills)",
					zh: "显式关闭本层级全部 skills（即使上级部长启用了 skills 也会被覆盖为全部关闭）",
				})
				: pickLang(this.lang, {
					en: "Disable every Pi skill for this tier (recommended default; Boss stays unchanged)",
					zh: "关闭该角色全部 Pi skills（推荐默认；前台 Boss 不受影响）",
				}),
			currentValue: isDisabled
				? pickLang(this.lang, { en: "Active (0)", zh: "当前生效 (0)" })
				: pickLang(this.lang, { en: "Set 0", zh: "一键清空" }),
			values: ["__toggle__"],
		});
		if (loadedNames.length > 0) {
			items.push({
				id: SKILL_ACTION_ENABLE_ALL,
				label: pickLang(this.lang, {
					en: `✓ Enable all loaded (${loadedNames.length})`,
					zh: `✓ 启用当前全部 (${loadedNames.length})`,
				}),
				description: pickLang(this.lang, {
					en: "Select all skills currently loaded by Pi (you can still uncheck individual items below)",
					zh: "一键勾选当前 Pi 已加载的全部 skills（勾选后仍可在下方逐项取消）",
				}),
				currentValue: allLoadedSelected
					? pickLang(this.lang, { en: `Active (${loadedNames.length})`, zh: `已全选 (${loadedNames.length})` })
					: pickLang(this.lang, { en: "Select all", zh: "一键全选" }),
				values: ["__toggle__"],
			});
		}

		const loadedSet = new Set(loadedNames);
		for (const skill of this.availableSkills) {
			const checked = isWildcard || selectedSet.has(skill.name);
			const stateLabel = checked
				? pickLang(this.lang, { en: "On", zh: "已启用" })
				: pickLang(this.lang, { en: "Off", zh: "未启用" });
			items.push({
				id: `${SKILL_ITEM_PREFIX}${skill.name}`,
				label: `${checked ? "[✓]" : "[ ]"} ${skill.name}`,
				description: skill.description
					? `${skill.source ? `[${skill.source}] ` : ""}${skill.description}`
					: skill.source
						? `[${skill.source}]`
						: undefined,
				currentValue: skill.source ? `${stateLabel} · ${skill.source}` : stateLabel,
				values: ["__toggle__"],
			});
		}
		for (const name of effective) {
			if (name === ALL_LOADED_SKILLS_WILDCARD || loadedSet.has(name)) continue;
			items.push({
				id: `${SKILL_ITEM_PREFIX}${name}`,
				label: `[✓] ${name}`,
				description: pickLang(this.lang, {
					en: "Configured skill not currently loaded in Pi (toggle to remove)",
					zh: "已配置但当前 Pi 未加载的 skill（再次勾选可移除）",
				}),
				currentValue: pickLang(this.lang, { en: "On · unloaded", zh: "已启用 · 未加载" }),
				values: ["__toggle__"],
			});
		}
		return items;
	}

	private handleToggle(id: string): void {
		if (id === SKILL_ACTION_INHERIT) {
			this.onUpdate(null);
			this.refresh(id);
			return;
		}
		if (id === SKILL_ACTION_DISABLE_ALL) {
			this.onUpdate(this.inheritLabel ? [] : null);
			this.refresh(id);
			return;
		}
		if (id === SKILL_ACTION_ENABLE_ALL) {
			const loaded = this.availableSkills.map((s) => s.name);
			this.onUpdate(loaded.length > 0 ? loaded : this.inheritLabel ? [] : null);
			this.refresh(id);
			return;
		}
		if (!id.startsWith(SKILL_ITEM_PREFIX)) return;
		const skillName = id.slice(SKILL_ITEM_PREFIX.length);
		const effective = normalizeSkillNames(this.getEffective());
		const base = effective.includes(ALL_LOADED_SKILLS_WILDCARD)
			? this.availableSkills.map((s) => s.name)
			: [...effective];
		const idx = base.indexOf(skillName);
		if (idx >= 0) base.splice(idx, 1);
		else base.push(skillName);
		const next = base.length === 0 && !this.inheritLabel ? null : base;
		this.onUpdate(next);
		this.refresh(id);
	}

	private refresh(preserveId: string): void {
		this.summaryText.setText(this.renderSummaryLine());
		this.list.replaceItems(this.buildItems(), preserveId);
	}

	handleInput(data: string): void {
		this.list.handleInput(data);
	}
}

/** Role and per-level manager skills submenu: mirrors RoleModelsSubmenu across manager L1..Ln plus worker/reviewer/explorer. */
export class RoleSkillsSubmenu extends Container {
	private readonly list: InteractiveSettingsList;

	constructor(
		getConfig: () => OrdonConfig,
		availableSkills: readonly AvailableSkillOption[],
		lang: OrdonLanguage,
		theme: SettingsThemeLike | undefined,
		onSelectRoleSkills: (role: Exclude<MemberRole, "manager">, skills: string[] | null) => void,
		onSelectManagerLevelSkills: (level: number, skills: string[] | null) => void,
		onDone: () => void,
	) {
		super();
		const cfg = getConfig();
		const depth = enumeratedDepartmentDepth(cfg);
		const items: SettingItem[] = [];

		for (let level = 1; level <= depth; level += 1) {
			const inherit = level > 1 ? followLeaderLabel(level, lang) : undefined;
			const label = managerLevelLabel(level, depth, lang);
			items.push({
				id: `manager:${level}`,
				label,
				description:
					level === 1
						? pickLang(lang, {
							en: "Enabled Pi skills for L1 department managers (all disabled by default)",
							zh: "一级部门部长启用的 Pi skills（默认全部不启用）",
						})
						: pickLang(lang, {
							en: `Enabled Pi skills for L${level} sub-department managers (inherits L${level - 1} when unset)`,
							zh: `${level} 级子部门部长启用的 Pi skills（未配置时继承 L${level - 1} 部长）`,
						}),
				currentValue: formatSkillTierValue(configuredManagerSkillsForLevel(cfg, level), inherit, lang),
				submenu: (_cur, done) =>
					new SkillMultiSelectSubmenu(
						pickLang(lang, { en: `${label} Skills`, zh: `${label} Skills 配置` }),
						availableSkills,
						() => configuredManagerSkillsForLevel(getConfig(), level),
						() => effectiveManagerSkillsForLevel(getConfig(), level),
						inherit,
						lang,
						theme,
						(nextSkills) => onSelectManagerLevelSkills(level, nextSkills),
						() => {
							const updated = formatSkillTierValue(configuredManagerSkillsForLevel(getConfig(), level), inherit, lang);
							done(updated);
						},
					),
			});
		}

		for (const role of NON_MANAGER_ROLES) {
			const label = pickLang(lang, ROLE_LABELS[role]);
			items.push({
				id: role,
				label,
				description: pickLang(lang, {
					en: `Enabled Pi skills for ${role} role (all disabled by default; Boss unchanged)`,
					zh: `设置 ${role} 启用的 Pi skills（默认全部不启用；前台 Boss 保持不变）`,
				}),
				currentValue: formatSkillTierValue(cfg.roleSkills?.[role], undefined, lang),
				submenu: (_cur, done) =>
					new SkillMultiSelectSubmenu(
						pickLang(lang, { en: `${label} Skills`, zh: `${label} Skills 配置` }),
						availableSkills,
						() => getConfig().roleSkills?.[role],
						() => normalizeSkillNames(getConfig().roleSkills?.[role] ?? []),
						undefined,
						lang,
						theme,
						(nextSkills) => onSelectRoleSkills(role, nextSkills),
						() => {
							const updated = formatSkillTierValue(getConfig().roleSkills?.[role], undefined, lang);
							done(updated);
						},
					),
			});
		}

		this.addChild(
			new Text(
				paint(
					theme,
					"accent",
					pickLang(lang, { en: "Role & Manager-Tier Skills", zh: "角色与分级部长 Skills（managerSkills / roleSkills）" }),
					true,
				),
				0,
				0,
			),
		);
		this.addChild(new Spacer(1));
		this.list = new InteractiveSettingsList(
			items,
			Math.min(items.length, 10),
			buildSettingsListTheme(theme),
			() => {},
			onDone,
			{
				hintText: () =>
					pickLang(lang, {
						en: "  ↑↓ navigate · Enter configure skills · Esc back",
						zh: "  ↑↓ 移动 · Enter 配置该层级 skills · Esc 返回",
					}),
			},
		);
		this.addChild(this.list);
	}

	handleInput(data: string): void {
		this.list.handleInput(data);
	}
}

const EXT_ACTION_DEFAULT = "__ext_default__";
const EXT_ACTION_ALL = "__ext_all__";
const EXT_ITEM_PREFIX = "ext:";

/** Interactive multi-select submenu for `config.memberExtensions` (mirrors `SkillMultiSelectSubmenu`). */
export class MemberExtensionsSubmenu extends Container {
	private readonly list: InteractiveSettingsList;
	private readonly summaryText: Text;
	private readonly availableExtensions: readonly AvailableExtensionOption[];
	private readonly getConfigured: () => readonly string[] | undefined;
	private readonly getBiliEnabled: () => boolean;
	private readonly lang: OrdonLanguage;
	private readonly theme: SettingsThemeLike | undefined;
	private readonly onUpdate: (extensions: string[] | null) => void;

	constructor(
		availableExtensions: readonly AvailableExtensionOption[],
		getConfigured: () => readonly string[] | undefined,
		getBiliEnabled: () => boolean,
		lang: OrdonLanguage,
		theme: SettingsThemeLike | undefined,
		onUpdate: (extensions: string[] | null) => void,
		onDone: () => void,
	) {
		super();
		this.availableExtensions = availableExtensions;
		this.getConfigured = getConfigured;
		this.getBiliEnabled = getBiliEnabled;
		this.lang = lang;
		this.theme = theme;
		this.onUpdate = onUpdate;

		this.addChild(
			new Text(
				paint(
					theme,
					"accent",
					pickLang(lang, { en: "Member Extensions Allowlist", zh: "成员扩展白名单（memberExtensions）" }),
					true,
				),
				0,
				0,
			),
		);
		this.summaryText = new Text(this.renderSummaryLine(), 0, 0);
		this.addChild(this.summaryText);
		this.addChild(new Spacer(1));

		const items = this.buildItems();
		this.list = new InteractiveSettingsList(
			items,
			Math.min(Math.max(items.length, 4), 12),
			buildSettingsListTheme(theme),
			(id) => this.handleToggle(id),
			onDone,
			{
				enableSearch: items.length > 6,
				hintText: () =>
					pickLang(lang, {
						en: "  ↑↓ navigate · Enter/Space toggle · Esc back",
						zh: "  ↑↓ 移动 · Enter/空格 切换 · Esc 返回",
					}),
			},
		);
		this.addChild(this.list);
	}

	private renderSummaryLine(): string {
		const configured = this.getConfigured();
		const text = formatMemberExtensionsValue(configured, this.lang);
		return paint(
			this.theme,
			"dim",
			pickLang(this.lang, {
				en: `Current: ${text} (Ordon inline, codemode, and Provider extensions always stay active)`,
				zh: `当前：${text}（Ordon 内联、codemode 与 Provider 扩展始终自动保留）`,
			}),
		);
	}

	private buildItems(): SettingItem[] {
		const configured = normalizeMemberExtensionAllowlist(this.getConfigured());
		const isDefault = configured.length === 0;
		const isWildcard = configured.includes("*");
		const selectedLower = new Set(configured.map((s) => s.toLowerCase()));
		const items: SettingItem[] = [
			{
				id: EXT_ACTION_DEFAULT,
				label: pickLang(this.lang, {
					en: "✕ Default (auto: inline + Provider + bili)",
					zh: "✕ 恢复默认（仅内置 + Provider + bili）",
				}),
				description: pickLang(this.lang, {
					en: "Prune foreground/personal plugins before jiti compiles them; keeps all foreground models and bili working",
					zh: "在 jiti 编译前自动剥离前台/个人插件，保留全部前台模型 Provider 与 bili（推荐默认，省内存）",
				}),
				currentValue: isDefault
					? pickLang(this.lang, { en: "Active", zh: "当前生效" })
					: pickLang(this.lang, { en: "Reset", zh: "恢复默认" }),
				values: ["__toggle__"],
			},
			{
				id: EXT_ACTION_ALL,
				label: pickLang(this.lang, { en: "✓ Enable all global extensions (*)", zh: "✓ 启用全部全局扩展 (*)" }),
				description: pickLang(this.lang, {
					en: "Load every installed global Pi extension into member sessions (higher RAM usage; Boss is always unaffected)",
					zh: "在后台成员中加载全部已安装的全局 Pi 扩展（内存占用更高；前台 Boss 始终不受影响）",
				}),
				currentValue: isWildcard
					? pickLang(this.lang, { en: "Active (*)", zh: "当前生效 (*)" })
					: pickLang(this.lang, { en: "Enable all", zh: "全部放行" }),
				values: ["__toggle__"],
			},
		];

		const discoveredLower = new Set<string>();
		for (const ext of this.availableExtensions) {
			const lower = ext.name.toLowerCase();
			discoveredLower.add(lower);
			if (ext.kind === "provider") {
				const pinned = selectedLower.has(lower);
				items.push({
					id: `${EXT_ITEM_PREFIX}${ext.name}`,
					label: `[auto] ${ext.name}`,
					description: pickLang(this.lang, {
						en: "Auto-detected custom Provider extension (always loaded so members can use all foreground models)",
						zh: "自动识别的自定义 Provider 扩展（始终自动加载，确保后台成员可用前台全部模型）",
					}),
					currentValue: pinned
						? pickLang(this.lang, { en: "Auto · pinned", zh: "自动 · 已显式勾选" })
						: pickLang(this.lang, { en: "Auto · provider", zh: "自动 · Provider" }),
					values: ["__toggle__"],
				});
				continue;
			}
			if (ext.kind === "bili") {
				const biliOn = this.getBiliEnabled();
				items.push({
					id: `${EXT_ITEM_PREFIX}${ext.name}`,
					label: `${biliOn ? "[auto]" : "[off]"} ${ext.name}`,
					description: pickLang(this.lang, {
						en: "Controlled by memberCompaction.bili (explorer always isolates without bili)",
						zh: "由 memberCompaction.bili 开关控制（explorer 始终隔离禁用 bili）",
					}),
					currentValue: biliOn
						? pickLang(this.lang, { en: "On · via bili", zh: "已启用 · 由 bili 控制" })
						: pickLang(this.lang, { en: "Off · via bili", zh: "已关闭 · 由 bili 控制" }),
					values: ["__toggle__"],
				});
				continue;
			}
			const checked = isWildcard || selectedLower.has(lower);
			const stateLabel = checked
				? pickLang(this.lang, { en: "On", zh: "已放行" })
				: pickLang(this.lang, { en: "Pruned", zh: "默认剥离" });
			items.push({
				id: `${EXT_ITEM_PREFIX}${ext.name}`,
				label: `${checked ? "[✓]" : "[ ]"} ${ext.name}`,
				description: pickLang(this.lang, {
					en: `Installed ${ext.source ?? "global"} Pi extension/package (toggle to include in member sessions)`,
					zh: `已安装的${ext.source === "project" ? "项目" : "全局"} Pi 扩展/包（勾选后放行到后台成员）`,
				}),
				currentValue: ext.source ? `${stateLabel} · ${ext.source}` : stateLabel,
				values: ["__toggle__"],
			});
		}

		for (const name of configured) {
			if (name === "*" || discoveredLower.has(name.toLowerCase())) continue;
			items.push({
				id: `${EXT_ITEM_PREFIX}${name}`,
				label: `[✓] ${name}`,
				description: pickLang(this.lang, {
					en: "Configured allowlist pattern not matched in local scan (toggle to remove)",
					zh: "已配置的扩展白名单项（未在本地扩展目录扫描到；再次勾选可移除）",
				}),
				currentValue: pickLang(this.lang, { en: "On · custom", zh: "已放行 · 自定义" }),
				values: ["__toggle__"],
			});
		}
		return items;
	}

	private handleToggle(id: string): void {
		if (id === EXT_ACTION_DEFAULT) {
			this.onUpdate(null);
			this.refresh(id);
			return;
		}
		if (id === EXT_ACTION_ALL) {
			this.onUpdate(["*"]);
			this.refresh(id);
			return;
		}
		if (!id.startsWith(EXT_ITEM_PREFIX)) return;
		const extName = id.slice(EXT_ITEM_PREFIX.length);
		const matched = this.availableExtensions.find((e) => e.name.toLowerCase() === extName.toLowerCase());
		if (matched?.kind === "bili") {
			// Controlled by `memberCompaction.bili`; ignore toggle here cleanly.
			return;
		}
		const configured = normalizeMemberExtensionAllowlist(this.getConfigured());
		const base = configured.includes("*")
			? this.availableExtensions.filter((e) => e.kind === "extension").map((e) => e.name)
			: [...configured];
		const lower = extName.toLowerCase();
		const idx = base.findIndex((s) => s.toLowerCase() === lower);
		if (idx >= 0) base.splice(idx, 1);
		else base.push(extName);
		this.onUpdate(base.length === 0 ? null : base);
		this.refresh(id);
	}

	private refresh(preserveId: string): void {
		this.summaryText.setText(this.renderSummaryLine());
		this.list.replaceItems(this.buildItems(), preserveId);
	}

	handleInput(data: string): void {
		this.list.handleInput(data);
	}
}
