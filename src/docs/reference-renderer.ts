/**
 * Code-driven bilingual reference block renderer for `README.md` (en) and `README.zh-CN.md` (zh).
 *
 * Single source of truth: every `/steward` subcommand, role tool matrix, live Boss & Member tool
 * signature/exposure/enum/snippet, and `DEFAULT_CONFIG` entry is introspected directly from live
 * TypeScript exports (`listPrimarySubcommands`, `ROLE_TOOLS`, `registerBossTools`, `createMemberTools`,
 * `DEFAULT_CONFIG`). Each section renders in place inside its natural README heading — zero duplicate
 * hand-written tables. Verified on every `pnpm check` by `test/docs/doc-sync.test.ts` and refreshed via
 * `pnpm docs:sync`.
 */

import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { listPrimarySubcommands } from "../extension/command-help.js";
import type { StewardLanguage } from "../i18n/index.js";
import { ROLE_TOOLS } from "../rack/rack-protocol.js";
import { DEFAULT_CONFIG } from "../team/types.js";
import { registerBossTools } from "../tools/boss/index.js";
import { createMemberTools } from "../tools/member/index.js";

export type AutoDocBlockKind = "COMMANDS" | "ROLES" | "TOOLS" | "CONFIG";

export const AUTO_DOC_BLOCKS: readonly AutoDocBlockKind[] = ["COMMANDS", "ROLES", "TOOLS", "CONFIG"];

export function autoBlockStart(kind: AutoDocBlockKind): string {
	return `<!-- AUTO-GENERATED:${kind}:START -->`;
}

export function autoBlockEnd(kind: AutoDocBlockKind): string {
	return `<!-- AUTO-GENERATED:${kind}:END -->`;
}

export interface LiveToolParamSpec {
	name: string;
	required: boolean;
	enumValues?: string[];
}

export interface LiveToolSpec {
	name: string;
	scopes: Array<"boss" | "manager" | "worker" | "reviewer" | "explorer">;
	exposure: "model-only" | "model + codemode";
	params: LiveToolParamSpec[];
	snippet: string;
}

interface JsonSchemaLike {
	type?: string;
	enum?: unknown[];
	const?: unknown;
	anyOf?: JsonSchemaLike[];
	oneOf?: JsonSchemaLike[];
	items?: JsonSchemaLike;
	properties?: Record<string, JsonSchemaLike>;
	required?: string[];
}

function extractEnumValues(schema: JsonSchemaLike | undefined): string[] | undefined {
	if (!schema || typeof schema !== "object") return undefined;
	if (Array.isArray(schema.enum)) {
		const vals = schema.enum.filter((v): v is string => typeof v === "string");
		return vals.length > 0 ? vals : undefined;
	}
	if (typeof schema.const === "string") return [schema.const];
	const branches = schema.anyOf ?? schema.oneOf;
	if (Array.isArray(branches) && branches.length > 0) {
		const collected: string[] = [];
		for (const branch of branches) {
			if (typeof branch?.const === "string") {
				collected.push(branch.const);
			} else if (Array.isArray(branch?.enum)) {
				for (const v of branch.enum) {
					if (typeof v === "string") collected.push(v);
				}
			}
		}
		if (collected.length > 0) return [...new Set(collected)];
	}
	if (schema.type === "array" && schema.items) {
		return extractEnumValues(schema.items);
	}
	return undefined;
}

function extractParamsFromSchema(raw: unknown): LiveToolParamSpec[] {
	const schema = raw as JsonSchemaLike | undefined;
	if (!schema || typeof schema !== "object" || !schema.properties || typeof schema.properties !== "object") {
		return [];
	}
	const requiredSet = new Set(Array.isArray(schema.required) ? schema.required : []);
	const out: LiveToolParamSpec[] = [];
	for (const [name, propSchema] of Object.entries(schema.properties)) {
		const enumValues = extractEnumValues(propSchema);
		out.push({
			name,
			required: requiredSet.has(name),
			...(enumValues ? { enumValues } : {}),
		});
	}
	return out;
}

function mergeParamSpecs(primary: LiveToolParamSpec[], secondary: LiveToolParamSpec[]): LiveToolParamSpec[] {
	const byName = new Map<string, LiveToolParamSpec>();
	for (const p of primary) {
		byName.set(p.name, { ...p, ...(p.enumValues ? { enumValues: [...p.enumValues] } : {}) });
	}
	for (const p of secondary) {
		const existing = byName.get(p.name);
		if (!existing) {
			byName.set(p.name, { ...p, required: false, ...(p.enumValues ? { enumValues: [...p.enumValues] } : {}) });
		} else {
			const mergedEnums =
				existing.enumValues || p.enumValues
					? [...new Set([...(existing.enumValues ?? []), ...(p.enumValues ?? [])])]
					: undefined;
			byName.set(p.name, {
				name: p.name,
				required: existing.required && p.required,
				...(mergedEnums ? { enumValues: mergedEnums } : {}),
			});
		}
	}
	return [...byName.values()];
}

function collectBossToolDefs(): ToolDefinition[] {
	const defs: ToolDefinition[] = [];
	const mockPi = {
		registerTool: (def: ToolDefinition) => {
			defs.push(def);
		},
	} as unknown as ExtensionAPI;
	const throwUnused = () => {
		throw new Error("unreachable during doc schema introspection");
	};
	registerBossTools(mockPi, throwUnused, () => {}, () => undefined);
	return defs;
}

function collectMemberToolDefs(role: "manager" | "worker" | "reviewer" | "explorer"): ToolDefinition[] {
	return createMemberTools(
		[...ROLE_TOOLS[role]],
		1,
		role,
		role === "manager" ? "eng" : "",
		() => true,
		() => undefined,
		() => "",
		() => [],
		"",
		async () => ({ ok: true, text: "" }),
	);
}

/** Introspect every registered Steward tool across Boss & all Member roles from live TypeScript definitions. */
export function collectLiveToolSpecs(): LiveToolSpec[] {
	const byRole = {
		boss: collectBossToolDefs(),
		manager: collectMemberToolDefs("manager"),
		worker: collectMemberToolDefs("worker"),
		reviewer: collectMemberToolDefs("reviewer"),
		explorer: collectMemberToolDefs("explorer"),
	} as const;

	const roleOrder = ["boss", "manager", "worker", "reviewer", "explorer"] as const;
	const map = new Map<string, LiveToolSpec>();

	for (const role of roleOrder) {
		for (const def of byRole[role]) {
			const exposure: LiveToolSpec["exposure"] = def.exposure === "model-only" ? "model-only" : "model + codemode";
			const params = extractParamsFromSchema(def.parameters);
			const snippet = (def.promptSnippet ?? def.description ?? "").replace(/\s+/g, " ").trim();
			const existing = map.get(def.name);
			if (!existing) {
				map.set(def.name, {
					name: def.name,
					scopes: [role],
					exposure,
					params,
					snippet,
				});
			} else {
				if (!existing.scopes.includes(role)) existing.scopes.push(role);
				existing.params = mergeParamSpecs(existing.params, params);
			}
		}
	}
	return [...map.values()];
}

const ROLE_RESPONSIBILITY: Readonly<
	Record<"boss" | "manager" | "worker" | "reviewer" | "explorer", { en: string; zh: string }>
> = {
	boss: {
		en: "Global gatekeeping: read-only investigation, root workflow, forming the team, delegating by default to direct staff (personally only tiny edits & global checks), settling and merging linearly",
		zh: "全局把关：只读调研、自建根工作流、组建团队、默认委派直属梯队（仅极简改动与全局验证亲自执行）、验收结算与线性合入",
	},
	manager: {
		en: "Department lead: maintains its board, creates the department main branch on demand (`worktree init`; root writes are hard-blocked beforehand), runs async `bg_task` checks, dispatches/settles direct reports & sub-managers, and reports upward",
		zh: "部门小 boss：维护本部门看板、按需建部门主分支（未入部门 worktree 前硬拦直写 git 根仓）、用 `bg_task` 跑部门检查，向直属与子部长派活验收并向上汇报",
	},
	worker: {
		en: "Executes work; inside a department may `talk` only to colleagues & its manager (never boss), may create/drop disposable scratch worktrees under its own `members/<dir>/worktrees/`, and delivers versioned outputs via `deliver`",
		zh: "执行开发；部门内仅可 `talk` 同事与部长（禁 `talk` boss），可在自身 `members/<dir>/worktrees/` 下建/删临时 scratch 工作树，并用 `deliver` 提交版本化成果",
	},
	reviewer: {
		en: "Read-only + runs tests (**no write permission**); submits review verdicts via `deliver` and may escalate via `report({ to: \"boss\" })` at any time",
		zh: "只读 + 跑测试（**无写权限**）；用 `deliver` 提交审查结论，可随时 `report({ to: \"boss\" })` 越级上报",
	},
	explorer: {
		en: "Zero-bias read-only verifier & investigator (**no `write`/`edit`, no `bili`**); serial single-task context with clean-room `independent: true` acceptance & in-cache structural distillation (≤5,000 chars) on auto-close",
		zh: "无偏见只读盲验员与专项探针（禁 `write`/`edit`、禁 `bili`）；串行单任务纯净上下文，支持 `independent: true` 洁净室验收，交卷自动结单并蒸馏纯结构地图（≤5000 字）",
	},
};

function formatScopeLabel(scopes: LiveToolSpec["scopes"], lang: StewardLanguage): string {
	const set = new Set(scopes);
	if (set.size === 5) return lang === "zh" ? "全员" : "all";
	if (set.size === 4 && !set.has("boss")) return lang === "zh" ? "全部成员" : "members";
	return scopes.join(", ");
}

function formatParamSignature(params: LiveToolParamSpec[]): string {
	if (params.length === 0) return "()";
	return `({ ${params.map((p) => (p.required ? p.name : `${p.name}?`)).join(", ")} })`;
}

function formatKeyEnums(params: LiveToolParamSpec[]): string {
	const parts: string[] = [];
	for (const p of params) {
		if (!p.enumValues || p.enumValues.length === 0) continue;
		parts.push(`\`${p.name}\`: ${p.enumValues.map((v) => `\`${v}\``).join(" \\| ")}`);
	}
	return parts.length > 0 ? parts.join("; ") : "—";
}

function escapePipe(text: string): string {
	return text.replace(/\|/g, "\\|");
}

function formatConfigValue(value: unknown): string {
	if (typeof value === "string") return `\`"${value}"\``;
	if (typeof value === "number" || typeof value === "boolean") return `\`${String(value)}\``;
	return `\`${JSON.stringify(value)}\``;
}

/** Render one targeted auto-synced block (`COMMANDS` | `ROLES` | `TOOLS` | `CONFIG`) for `README.md` or `README.zh-CN.md`. */
export function renderAutoDocBlock(
	kind: AutoDocBlockKind,
	lang: StewardLanguage,
	pkg: { version: string; nodeEngine: string },
): string {
	const isZh = lang === "zh";
	const start = autoBlockStart(kind);
	const end = autoBlockEnd(kind);

	if (kind === "COMMANDS") {
		const subcommands = listPrimarySubcommands(lang);
		const lines: string[] = [
			start,
			isZh
				? "> 以下子命令清单由 `src/extension/command-help.ts` 自动同步（`pnpm docs:sync`）。"
				: "> Auto-synced from `src/extension/command-help.ts` (`pnpm docs:sync`).",
			"",
			isZh ? "| 子命令 | 分组 | 说明 |" : "| Subcommand | Group | Summary |",
			"| --- | --- | --- |",
		];
		for (const cmd of subcommands) {
			lines.push(`| \`/steward ${cmd.name}\` | ${escapePipe(cmd.groupLabel)} | ${escapePipe(cmd.summary)} |`);
		}
		lines.push(end);
		return lines.join("\n");
	}

	if (kind === "ROLES") {
		const tools = collectLiveToolSpecs();
		const bossToolNames = [...tools.filter((t) => t.scopes.includes("boss")).map((t) => t.name), "codemode"];
		const lines: string[] = [
			start,
			isZh
				? "> 以下角色工具矩阵由 `registerBossTools` 与 `src/rack/rack-protocol.ts` 的 `ROLE_TOOLS` 自动同步（`pnpm docs:sync`）。"
				: "> Auto-synced from `registerBossTools` and `ROLE_TOOLS` in `src/rack/rack-protocol.ts` (`pnpm docs:sync`).",
			"",
			isZh ? "| 角色 | 工具集 | 职责 |" : "| Role | Tool set | Responsibility |",
			"| --- | --- | --- |",
			`| **boss** | ${bossToolNames.map((n) => `\`${n}\``).join(", ")} | ${escapePipe(ROLE_RESPONSIBILITY.boss[lang])} |`,
		];
		for (const role of ["manager", "worker", "reviewer", "explorer"] as const) {
			lines.push(
				`| **${role}** | ${ROLE_TOOLS[role].map((n) => `\`${n}\``).join(", ")} | ${escapePipe(ROLE_RESPONSIBILITY[role][lang])} |`,
			);
		}
		lines.push(end);
		return lines.join("\n");
	}

	if (kind === "TOOLS") {
		const tools = collectLiveToolSpecs();
		const lines: string[] = [
			start,
			isZh
				? "> 以下工具签名、角色范围、暴露方式与参数枚举由 `registerBossTools` / `createMemberTools` 的实时 TypeBox Schema 自动同步（`pnpm docs:sync`）。"
				: "> Auto-synced directly from live TypeBox schemas in `registerBossTools` and `createMemberTools` (`pnpm docs:sync`).",
			"",
			isZh
				? "| 工具签名 | 适用角色 | 暴露方式 | 关键枚举 | 作用 |"
				: "| Tool Signature | Roles | Exposure | Key Enums | Summary |",
			"| --- | --- | --- | --- | --- |",
		];
		for (const tool of tools) {
			const sig = `\`${tool.name}${formatParamSignature(tool.params)}\``;
			lines.push(
				`| ${escapePipe(sig)} | ${escapePipe(formatScopeLabel(tool.scopes, lang))} | \`${tool.exposure}\` | ${formatKeyEnums(tool.params)} | ${escapePipe(tool.snippet)} |`,
			);
		}
		lines.push(end);
		return lines.join("\n");
	}

	// CONFIG
	const lines: string[] = [
		start,
		isZh
			? `> 由 \`src/team/types.ts\` 的 \`DEFAULT_CONFIG\` 与 \`package.json\` 自动同步（版本 \`v${pkg.version}\` · Node \`${pkg.nodeEngine}\`，运行 \`pnpm docs:sync\` 刷新）。`
			: `> Auto-synced from \`DEFAULT_CONFIG\` in \`src/team/types.ts\` and \`package.json\` (version \`v${pkg.version}\` · Node \`${pkg.nodeEngine}\`; refresh with \`pnpm docs:sync\`).`,
		"",
		isZh ? "| 配置项 | 默认值 |" : "| Config Key | Default |",
		"| --- | --- |",
	];
	for (const [key, val] of Object.entries(DEFAULT_CONFIG)) {
		lines.push(`| \`${key}\` | ${escapePipe(formatConfigValue(val))} |`);
	}
	lines.push(end);
	return lines.join("\n");
}

/** Replace one named auto-generated block inside a Markdown document (returns `undefined` if markers are missing). */
export function replaceAutoDocBlock(markdown: string, kind: AutoDocBlockKind, renderedBlock: string): string | undefined {
	const startMarker = autoBlockStart(kind);
	const endMarker = autoBlockEnd(kind);
	const startIdx = markdown.indexOf(startMarker);
	const endIdx = markdown.indexOf(endMarker);
	if (startIdx < 0 || endIdx < 0 || endIdx < startIdx) return undefined;
	const before = markdown.slice(0, startIdx);
	const after = markdown.slice(endIdx + endMarker.length);
	return `${before}${renderedBlock}${after}`;
}

/** Replace all four auto-generated blocks (`COMMANDS`, `ROLES`, `TOOLS`, `CONFIG`) in one pass. */
export function syncAllAutoDocBlocks(
	markdown: string,
	lang: StewardLanguage,
	pkg: { version: string; nodeEngine: string },
): { ok: true; text: string } | { ok: false; missingKind: AutoDocBlockKind } {
	let current = markdown;
	for (const kind of AUTO_DOC_BLOCKS) {
		const rendered = renderAutoDocBlock(kind, lang, pkg);
		const next = replaceAutoDocBlock(current, kind, rendered);
		if (next === undefined) return { ok: false, missingKind: kind };
		current = next;
	}
	return { ok: true, text: current };
}
