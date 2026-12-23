/**
 * Code-driven bilingual reference block renderer for `README.md` (en) and `README.zh-CN.md` (zh).
 *
 * Single source of truth: every tool name, exposure boundary, parameter list, enum set, role tool matrix,
 * `/steward` subcommand summary, and default config entry is introspected directly from live TypeScript
 * exports (`registerBossTools`, `createMemberTools`, `ROLE_TOOLS`, `listPrimarySubcommands`, `DEFAULT_CONFIG`).
 * Verified on every `pnpm check` by `test/docs/doc-sync.test.ts` and refreshed via `pnpm docs:sync`.
 */

import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { listPrimarySubcommands } from "../extension/command-help.js";
import type { StewardLanguage } from "../i18n/index.js";
import { ROLE_TOOLS } from "../rack/rack-protocol.js";
import { DEFAULT_CONFIG } from "../team/types.js";
import { registerBossTools } from "../tools/boss/index.js";
import { createMemberTools } from "../tools/member/index.js";

export const AUTO_REFERENCE_START = "<!-- AUTO-GENERATED:REFERENCE:START -->";
export const AUTO_REFERENCE_END = "<!-- AUTO-GENERATED:REFERENCE:END -->";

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
			const existing = map.get(def.name);
			if (!existing) {
				map.set(def.name, {
					name: def.name,
					scopes: [role],
					exposure,
					params,
				});
			} else {
				if (!existing.scopes.includes(role)) existing.scopes.push(role);
				existing.params = mergeParamSpecs(existing.params, params);
			}
		}
	}
	return [...map.values()];
}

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

/** Render the complete auto-generated reference Markdown section for `README.md` (`en`) or `README.zh-CN.md` (`zh`). */
export function renderReadmeReference(
	lang: StewardLanguage,
	pkg: { version: string; nodeEngine: string },
): string {
	const isZh = lang === "zh";
	const tools = collectLiveToolSpecs();
	const subcommands = listPrimarySubcommands(lang);
	const bossToolNames = tools.filter((t) => t.scopes.includes("boss")).map((t) => t.name);

	const lines: string[] = [
		AUTO_REFERENCE_START,
		isZh
			? `> 本节由源码实时导出自动生成（版本 \`v${pkg.version}\` · Node \`${pkg.nodeEngine}\` · 默认 \`maxTeamSize=${DEFAULT_CONFIG.maxTeamSize}\` · \`rackSize=${DEFAULT_CONFIG.rackSize}\`）。修改工具 Schema、子命令或默认配置后运行 \`pnpm docs:sync\` 同步，\`pnpm check\` 自动校验一致性。`
			: `> Auto-generated directly from live source exports (version \`v${pkg.version}\` · Node \`${pkg.nodeEngine}\` · defaults \`maxTeamSize=${DEFAULT_CONFIG.maxTeamSize}\` · \`rackSize=${DEFAULT_CONFIG.rackSize}\`). After changing tool schemas, subcommands, or config defaults, run \`pnpm docs:sync\`; \`pnpm check\` verifies exact parity.`,
		"",
		isZh ? "### 实时工具签名与枚举（源码导出）" : "### Live Tool Signatures & Enums (Source-Derived)",
		"",
		isZh
			? "| 工具 | 适用角色 | 暴露方式 | 关键枚举 |"
			: "| Tool | Roles | Exposure | Key Enums |",
		"| --- | --- | --- | --- |",
	];

	for (const tool of tools) {
		const sig = `\`${tool.name}${formatParamSignature(tool.params)}\``;
		lines.push(
			`| ${escapePipe(sig)} | ${escapePipe(formatScopeLabel(tool.scopes, lang))} | \`${tool.exposure}\` | ${formatKeyEnums(tool.params)} |`,
		);
	}

	lines.push(
		"",
		isZh ? "### 角色工具矩阵（`ROLE_TOOLS`）" : "### Role Tool Matrix (`ROLE_TOOLS`)",
		"",
		isZh ? "| 角色 | 注册工具 |" : "| Role | Registered Tools |",
		"| --- | --- |",
		`| \`boss\` | ${bossToolNames.map((n) => `\`${n}\``).join(", ")} |`,
	);
	for (const role of ["manager", "worker", "reviewer", "explorer"] as const) {
		lines.push(`| \`${role}\` | ${ROLE_TOOLS[role].map((n) => `\`${n}\``).join(", ")} |`);
	}

	lines.push(
		"",
		isZh ? "### `/steward` 子命令总览（`command-help.ts`）" : "### `/steward` Subcommand Index (`command-help.ts`)",
		"",
		isZh ? "| 子命令 | 分组 | 说明 |" : "| Subcommand | Group | Summary |",
		"| --- | --- | --- |",
	);
	for (const cmd of subcommands) {
		lines.push(`| \`/steward ${cmd.name}\` | ${escapePipe(cmd.groupLabel)} | ${escapePipe(cmd.summary)} |`);
	}

	lines.push(
		"",
		isZh ? "### 默认配置表（`DEFAULT_CONFIG`）" : "### Configuration Defaults (`DEFAULT_CONFIG`)",
		"",
		isZh ? "| 配置项 | 默认值 |" : "| Config Key | Default |",
		"| --- | --- |",
	);
	for (const [key, val] of Object.entries(DEFAULT_CONFIG)) {
		lines.push(`| \`${key}\` | ${escapePipe(formatConfigValue(val))} |`);
	}

	lines.push(AUTO_REFERENCE_END);
	return lines.join("\n");
}

/** Replace the `AUTO-GENERATED:REFERENCE` marker block inside a Markdown document (returns `undefined` if markers are missing). */
export function replaceAutoReferenceBlock(markdown: string, renderedBlock: string): string | undefined {
	const startIdx = markdown.indexOf(AUTO_REFERENCE_START);
	const endIdx = markdown.indexOf(AUTO_REFERENCE_END);
	if (startIdx < 0 || endIdx < 0 || endIdx < startIdx) return undefined;
	const before = markdown.slice(0, startIdx);
	const after = markdown.slice(endIdx + AUTO_REFERENCE_END.length);
	return `${before}${renderedBlock}${after}`;
}
