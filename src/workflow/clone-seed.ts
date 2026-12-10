/**
 * 克隆雇佣（`hire(..., { cloneFrom })`）的严格知识蒸馏与种子会话生成（纯本地、零第三方压缩插件耦合）。
 *
 * 注意：本模块会被 `src/rack/rack.ts` 在 Node `--experimental-strip-types` 下直接值导入，
 * 严禁引入任何非 `node:*` 运行时依赖或 `.js` 相对值导入。
 *
 * 清洗红线：
 * - 彻底剔除全部 `role === "user"` 消息、`thinking` 块、全部注入块（`steward-context` /
 *   `steward-staffing` / `steward-plan` / `steward-receipt` / `steward-handover` / `steward-wait` /
 *   `<system-reminder>` / `bili [ACP]`）以及非只读/管理/外部工具历史（`hire`/`fire`/`dept`/`talk`/
 *   `report`/`bash`/`write`/`edit`/`bili`/`mcp__*` 等）；
 * - 严格只提取成功的只读工具结果（`read`/`grep`/`find`/`ls`，按目标去重且被后续写入覆盖的旧读自动作废）
 *   与源会话最近 1～2 条精炼助手结论文本（以及链式克隆既有的 `steward-clone-seed` 与原生 `compaction` 摘要）；
 * - 估算 ≤ 50k token 时直接写入新员工会话 JSONL；超过 50k token 时先写入 50k 兜底种子并附
 *   `steward-clone-pending` 标记，由 `rack.ts` 首次启动时用新员工自身模型调 Pi 原生压缩替换。
 */

import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { replaceFileAtomic } from "../project/atomic-file.ts";

/** 写入新员工 JSONL 的继承知识种子消息类型。 */
export const CLONE_SEED_TYPE = "steward-clone-seed";
/** 角色切换时无提取知识可继承时，在原 JSONL 末尾另起干净根分支的空重置标记（保留全部旧计费条目）。 */
export const ROLE_RESET_TYPE = "steward-role-reset";
/** 超阈值 token 时附在种子后的待压缩标记（`rack.ts` 首次 spawn 消费后清除）。 */
export const CLONE_PENDING_COMPACT_TYPE = "steward-clone-pending";
/** 无需模型压缩、直接内联继承的默认 token 上限（与 Pi `chars / 4` 口径对齐，可通过 config.cloneInlineTokenLimit 覆盖）。 */
export const CLONE_INLINE_TOKEN_LIMIT = 50_000;
/** 触发 Pi 压缩前对超长历史（如长 bili 会话）的入参封顶 token 数（按最新优先截取）。 */
export const CLONE_SUMMARY_INPUT_TOKEN_CAP = 120_000;

const READ_ONLY_CLONE_TOOLS = new Set(["read", "grep", "find", "ls"]);
const MUTATING_FILE_TOOLS = new Set(["write", "edit"]);
const MAX_RECENT_CONCLUSIONS = 2;
const MAX_CONCLUSION_TOTAL_CHARS = 2_000;
const MAX_PRIOR_SUMMARY_CHARS = 8_000;
const MAX_INHERITED_SEED_CHARS = 32_000;

export interface CloneSeedMeta {
	sourceName: string;
	sourceCodename: string;
	sourceRole: string;
	targetName: string;
	targetCodename: string;
	targetRole: string;
	cloneFocus?: string;
	/** `"clone"`（默认，新雇克隆）或 `"role_switch"`（在岗成员跨角色切换）。 */
	mode?: "clone" | "role_switch";
}

export interface CloneReadRecord {
	key: string;
	tool: string;
	label: string;
	filePath?: string;
	isFullFile?: boolean;
	content: string;
}

export interface ExtractedCloneKnowledge {
	empty: boolean;
	needsCompaction: boolean;
	estimatedTokens: number;
	readCount: number;
	conclusionCount: number;
	mutatedPaths: string[];
	overflowPaths: string[];
	/** 若 `<= 50k` 为最终种子正文；若 `> 50k` 为按最新优先截断至 50k 的安全兜底正文。 */
	seedText: string;
	/** 仅在 `needsCompaction === true` 时提供，供 `rack.ts` 交给新员工模型执行 Pi 压缩。 */
	compactionInputText?: string;
	/** 若超出 `CLONE_SUMMARY_INPUT_TOKEN_CAP` 而未送入压缩的更早查阅路径。 */
	compactionOverflowPaths: string[];
}

export interface PendingCloneCompaction {
	meta: CloneSeedMeta;
	parentSession?: string;
	estimatedTokens: number;
	compactionInputText: string;
	overflowPaths: string[];
	/** 角色切换原地蒸馏时为 true：完成压缩后采用仅追加新根分支，完整保留历史计费条目不覆写文件。 */
	preserveHistory?: boolean;
}

/** 与 Pi `estimateTokens` 一致的保守估算（`Math.ceil(chars / 4)`）。 */
export function estimateTextTokens(text: string): number {
	return text ? Math.ceil(text.length / 4) : 0;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function shortEntryId(): string {
	return randomBytes(4).toString("hex");
}

/** 剥离文本中残留的 Steward 注入块、`<system-reminder>` 与 `bili [ACP]` 标记行。 */
export function scrubInjectedText(raw: string): string {
	let text = raw;
	text = text.replace(/\[STEWARD ACTIVE[^\]]*\][\s\S]*?\[\/STEWARD ACTIVE\]/gi, "");
	text = text.replace(/\[STEWARD ACTIVE[^\]]*\][\s\S]*$/gi, "");
	text = text.replace(/<steward-(?:active|context)\b[^>]*>[\s\S]*?<\/steward-(?:active|context)>/gi, "");
	text = text.replace(/<system-reminder\b[^>]*>[\s\S]*?<\/system-reminder>/gi, "");
	text = text.replace(/^(?:📦|🫧|🗄\uFE0F?|✂\uFE0F?)[ \t]?\[ACP\][^\n]*$/gmu, "");
	text = text.replace(/\n{3,}/g, "\n\n").trim();
	return text;
}

/** 从磁盘 JSONL 读取全部可解析条目；缺失或坏行容错跳过。 */
export function parseSessionJsonlEntries(filePath: string): unknown[] {
	if (!filePath || !existsSync(filePath)) return [];
	let raw: string;
	try {
		raw = readFileSync(filePath, "utf8");
	} catch {
		return [];
	}
	const entries: unknown[] = [];
	for (const line of raw.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			entries.push(JSON.parse(trimmed));
		} catch {
			// 忽略尾部半截行或坏行。
		}
	}
	return entries;
}

/**
 * 按 Pi v2/v3 的 `id` / `parentId` 树回溯当前活跃分支（自动跳过 `/tree` 切走的死分支），
 * 若分支中含 Pi 原生 `compaction` 节点则从最近一次 `compaction` 起截取。
 */
export function resolveActiveBranchEntries(entries: readonly unknown[]): unknown[] {
	const nonHeaders = entries.filter((entry) => {
		const rec = asRecord(entry);
		return rec && rec.type !== "session";
	});
	if (nonHeaders.length === 0) return [];

	const byId = new Map<string, Record<string, unknown>>();
	let leaf: Record<string, unknown> | undefined;
	for (const item of nonHeaders) {
		const rec = asRecord(item);
		if (!rec) continue;
		if (typeof rec.id === "string" && rec.id) {
			byId.set(rec.id, rec);
			leaf = rec;
		}
	}

	let branch: unknown[];
	if (leaf && byId.size > 0) {
		const reversed: unknown[] = [];
		const visited = new Set<string>();
		let current: Record<string, unknown> | undefined = leaf;
		while (current) {
			const id = typeof current.id === "string" ? current.id : "";
			if (id) {
				if (visited.has(id)) break;
				visited.add(id);
			}
			reversed.push(current);
			const parentId: string = typeof current.parentId === "string" ? current.parentId : "";
			current = parentId ? byId.get(parentId) : undefined;
		}
		branch = reversed.reverse();
	} else {
		branch = [...nonHeaders];
	}

	let latestCompactionIdx = -1;
	for (let i = branch.length - 1; i >= 0; i -= 1) {
		const rec = asRecord(branch[i]);
		if (rec?.type === "compaction") {
			latestCompactionIdx = i;
			break;
		}
	}
	return latestCompactionIdx >= 0 ? branch.slice(latestCompactionIdx) : branch;
}

function contentToPlainText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		const rec = asRecord(block);
		if (rec?.type === "text" && typeof rec.text === "string") {
			parts.push(rec.text);
		}
	}
	return parts.join("\n");
}

function normalizePathArg(args: Record<string, unknown> | undefined): string {
	if (!args) return "";
	const raw = args.path ?? args.file ?? args.file_path ?? args.filePath ?? args.dir ?? "";
	if (typeof raw !== "string") return "";
	return raw.trim().replaceAll("\\", "/");
}

function extractReadDescriptor(
	tool: string,
	rawArgs: unknown,
): { key: string; label: string; filePath?: string; isFullFile?: boolean } {
	const args = asRecord(rawArgs);
	if (tool === "read") {
		const filePath = normalizePathArg(args) || "<unknown>";
		const offset = typeof args?.offset === "number" && Number.isFinite(args.offset) ? args.offset : undefined;
		const limit = typeof args?.limit === "number" && Number.isFinite(args.limit) ? args.limit : undefined;
		const startLine = typeof args?.startLine === "number" && Number.isFinite(args.startLine) ? args.startLine : offset;
		const endLine = typeof args?.endLine === "number" && Number.isFinite(args.endLine)
			? args.endLine
			: startLine !== undefined && limit !== undefined
				? startLine + limit - 1
				: undefined;
		const range = startLine !== undefined
			? endLine !== undefined
				? ` (L${startLine}-L${endLine})`
				: ` (L${startLine}+)`
			: limit !== undefined
				? ` (1-${limit})`
				: "";
		const isFullFile = startLine === undefined && limit === undefined && endLine === undefined;
		return {
			key: `read:${filePath}:${startLine ?? ""}:${endLine ?? limit ?? ""}`,
			label: `read ${filePath}${range}`,
			filePath,
			isFullFile,
		};
	}
	if (tool === "grep") {
		const pattern = typeof args?.pattern === "string" ? args.pattern : typeof args?.query === "string" ? args.query : "";
		const target = normalizePathArg(args) || ".";
		const glob = typeof args?.glob === "string" ? args.glob : "";
		return {
			key: `grep:${pattern}:${target}:${glob}`,
			label: `grep ${JSON.stringify(pattern)} in ${target}${glob ? ` (${glob})` : ""}`,
		};
	}
	if (tool === "find") {
		const pattern = typeof args?.pattern === "string" ? args.pattern : "*";
		const target = normalizePathArg(args) || ".";
		return {
			key: `find:${pattern}:${target}`,
			label: `find ${pattern} in ${target}`,
		};
	}
	const target = normalizePathArg(args) || ".";
	return {
		key: `ls:${target}`,
		label: `ls ${target}`,
	};
}

function stripExistingSeedHeader(raw: string): string {
	const cleaned = scrubInjectedText(raw);
	const lines = cleaned.split("\n");
	let start = 0;
	while (start < lines.length) {
		const line = lines[start]!.trim();
		if (
			line === "" ||
			line.startsWith("[steward 继承认知快照") ||
			line.startsWith("[steward 角色切换认知快照") ||
			line.startsWith("说明：") ||
			line.startsWith("【独立审查要求】") ||
			line.startsWith("[steward inherited-context snapshot") ||
			line.startsWith("[steward role-switch snapshot") ||
			line.startsWith("Note:") ||
			line.startsWith("[Independent review requirement]") ||
			line.startsWith("Focus:")
		) {
			start += 1;
			continue;
		}
		break;
	}
	return lines.slice(start).join("\n").trim();
}

function buildSeedHeader(meta: CloneSeedMeta, compacted: boolean): string {
	const modeNote = compacted ? "a Pi-compacted inherited-context snapshot" : "strictly filtered read-only research facts and recent conclusions";
	const lines: string[] = [];
	if (meta.mode === "role_switch") {
		lines.push(
			`[steward role-switch snapshot · ${meta.targetCodename}(${meta.targetName}): ${meta.sourceRole} → ${meta.targetRole}]`,
			`Note: The following is ${modeNote} extracted only from the history session before your role switch, provided as reference to avoid re-reading; all old-role conversation, thinking, system-injected blocks and non-read-only/management tool history have been cleared. Work strictly per your new role (${meta.targetRole}) responsibilities and the latest dynamic state block; always trust the actual files in the current workspace.`,
		);
	} else {
		const sourceTag = meta.sourceName === "boss"
			? "boss"
			: `${meta.sourceCodename}(${meta.sourceName}, ${meta.sourceRole})`;
		const targetTag = `${meta.targetCodename}(${meta.targetName}, ${meta.targetRole})`;
		lines.push(
			`[steward inherited-context snapshot · source: ${sourceTag} → new member: ${targetTag}]`,
			`Note: The following is ${modeNote} extracted only from the source session, provided as reference to avoid re-reading; all user messages, thinking, system-injected blocks and non-read-only/management tool history have been removed. You do not inherit the source member's identity, permissions, old tasks or unmerged changes; always trust the actual files in the current workspace.`,
		);
	}
	if (meta.targetRole === "reviewer") {
		lines.push("[Independent review requirement] You are an independent reviewer; never trust any conclusion or judgment of the source member — every change and conclusion must be verified yourself.");
	}
	if (meta.cloneFocus?.trim()) {
		lines.push(`Focus: ${meta.cloneFocus.trim()}`);
	}
	return lines.join("\n");
}

function renderBoundedSnapshot(
	meta: CloneSeedMeta,
	parts: {
		priorSummary?: string;
		inheritedSeed?: string;
		conclusions: readonly string[];
		mutatedPaths: readonly string[];
		reads: readonly CloneReadRecord[];
	},
	tokenLimit: number,
): { text: string; overflowPaths: string[] } {
	const header = buildSeedHeader(meta, false);
	const prefixSections: string[] = [header];
	if (parts.priorSummary) {
		prefixSections.push(`## Prior summary of the source session\n${parts.priorSummary}`);
	}
	if (parts.inheritedSeed) {
		prefixSections.push(`## Upstream chained inheritance knowledge\n${parts.inheritedSeed}`);
	}
	if (parts.conclusions.length > 0) {
		prefixSections.push(
			`## Recent conclusions of the source member (reference only; not your statement or current task instruction)\n${parts.conclusions.map((c, idx) => `${idx + 1}. ${c}`).join("\n\n")}`,
		);
	}
	if (parts.mutatedPaths.length > 0) {
		prefixSections.push(
			`## Paths the source member modified (old reads are void; trust the current workspace)\n${parts.mutatedPaths.map((p) => `- ${p}`).join("\n")}`,
		);
	}

	const maxChars = Math.max(4_000, tokenLimit * 4);
	let prefixText = prefixSections.join("\n\n");
	if (prefixText.length > Math.floor(maxChars * 0.5)) {
		prefixText = `${prefixText.slice(0, Math.floor(maxChars * 0.5))}\n...(truncated)`;
	}

	// 按最新优先（从后往前）挑选可放进预算的读取条目，保证最新调研优先保留完整正文。
	const keptReads: CloneReadRecord[] = [];
	const overflowLabels: string[] = [];
	let usedChars = prefixText.length + 128;

	for (let i = parts.reads.length - 1; i >= 0; i -= 1) {
		const item = parts.reads[i]!;
		const block = `### ${item.label}\n${item.content}`;
		if (usedChars + block.length + 2 <= maxChars) {
			keptReads.push(item);
			usedChars += block.length + 2;
		} else {
			overflowLabels.push(item.label);
		}
	}
	keptReads.reverse();
	overflowLabels.reverse();

	const finalSections: string[] = [prefixText];
	if (keptReads.length > 0) {
		finalSections.push(
			`## Code and search results already read (deduplicated, newest first)\n\n${keptReads.map((item) => `### ${item.label}\n${item.content}`).join("\n\n")}`,
		);
	}
	if (overflowLabels.length > 0) {
		finalSections.push(
			`## Earlier paths consulted (folded for budget; read on demand)\n${overflowLabels.map((label) => `- ${label}`).join("\n")}`,
		);
	}
	return { text: finalSections.join("\n\n"), overflowPaths: overflowLabels };
}

/**
 * 从源会话条目严格蒸馏只读调研知识与近期结论，返回可直接写入 JSONL 的种子与压缩判定结果。
 */
export function extractCloneKnowledge(
	rawEntries: readonly unknown[],
	meta: CloneSeedMeta,
	options?: { inlineTokenLimit?: number; summaryInputTokenCap?: number },
): ExtractedCloneKnowledge {
	const inlineLimit = Math.max(1_000, options?.inlineTokenLimit ?? CLONE_INLINE_TOKEN_LIMIT);
	const summaryCap = Math.max(inlineLimit, options?.summaryInputTokenCap ?? CLONE_SUMMARY_INPUT_TOKEN_CAP);
	const branch = resolveActiveBranchEntries(rawEntries);

	let priorSummary: string | undefined;
	let inheritedSeed: string | undefined;
	const pendingReads = new Map<string, { tool: string; args: unknown }>();
	const pendingMutations = new Map<string, string>();
	const reads: CloneReadRecord[] = [];
	const mutatedPaths = new Set<string>();
	const rawConclusions: string[] = [];

	const upsertRead = (record: CloneReadRecord): void => {
		for (let i = reads.length - 1; i >= 0; i -= 1) {
			const existing = reads[i]!;
			if (existing.key === record.key) {
				reads.splice(i, 1);
				continue;
			}
			// 整文件重读覆盖该文件此前的分段读。
			if (record.tool === "read" && record.isFullFile && record.filePath && existing.tool === "read" && existing.filePath === record.filePath) {
				reads.splice(i, 1);
			}
		}
		if (record.filePath) mutatedPaths.delete(record.filePath);
		reads.push(record);
	};

	const invalidateReadsForPath = (filePath: string): void => {
		if (!filePath) return;
		for (let i = reads.length - 1; i >= 0; i -= 1) {
			if (reads[i]!.tool === "read" && reads[i]!.filePath === filePath) {
				reads.splice(i, 1);
			}
		}
		mutatedPaths.add(filePath);
	};

	for (const item of branch) {
		const entry = asRecord(item);
		if (!entry) continue;

		if (entry.type === "compaction") {
			const summary = typeof entry.summary === "string" ? scrubInjectedText(entry.summary) : "";
			if (summary) priorSummary = summary.slice(0, MAX_PRIOR_SUMMARY_CHARS);
			continue;
		}

		if (entry.type === "custom_message") {
			if (entry.customType === CLONE_SEED_TYPE) {
				const body = stripExistingSeedHeader(contentToPlainText(entry.content));
				if (body) inheritedSeed = body.slice(0, MAX_INHERITED_SEED_CHARS);
			}
			continue;
		}

		if (entry.type === "custom") {
			// 忽略 steward-plan、bili 私有条目等一切自定义运行时条目。
			continue;
		}

		const message = entry.type === "message" ? asRecord(entry.message) : entry;
		if (!message) continue;
		const role = message.role;

		if (role === "user") {
			// 严格剔除所有用户消息与内部 `[from ...]` 投递。
			continue;
		}

		if (role === "custom") {
			if (message.customType === CLONE_SEED_TYPE) {
				const body = stripExistingSeedHeader(contentToPlainText(message.content));
				if (body) inheritedSeed = body.slice(0, MAX_INHERITED_SEED_CHARS);
			}
			continue;
		}

		if (role === "assistant") {
			const content = message.content;
			if (typeof content === "string") {
				const clean = scrubInjectedText(content);
				if (clean.length >= 20) rawConclusions.push(clean);
				continue;
			}
			if (!Array.isArray(content)) continue;
			const textParts: string[] = [];
			for (const rawBlock of content) {
				const block = asRecord(rawBlock);
				if (!block) continue;
				if (block.type === "thinking") continue;
				if (block.type === "text" && typeof block.text === "string") {
					const clean = scrubInjectedText(block.text);
					if (clean) textParts.push(clean);
					continue;
				}
				if (block.type === "toolCall" || block.type === "tool_use") {
					const toolName = String(block.name ?? "").trim().toLowerCase();
					const callId = typeof block.id === "string" ? block.id : "";
					const args = block.arguments ?? block.input;
					if (!callId) continue;
					if (READ_ONLY_CLONE_TOOLS.has(toolName)) {
						pendingReads.set(callId, { tool: toolName, args });
					} else if (MUTATING_FILE_TOOLS.has(toolName)) {
						const path = normalizePathArg(asRecord(args));
						if (path) pendingMutations.set(callId, path);
					}
				}
			}
			const combined = textParts.join("\n").trim();
			if (combined.length >= 20) rawConclusions.push(combined);
			continue;
		}

		if (role === "toolResult") {
			const callId = typeof message.toolCallId === "string" ? message.toolCallId : "";
			const isError = message.isError === true;
			if (!callId) continue;

			const mutatedPath = pendingMutations.get(callId);
			if (mutatedPath !== undefined) {
				pendingMutations.delete(callId);
				if (!isError) invalidateReadsForPath(mutatedPath);
				continue;
			}

			const readCall = pendingReads.get(callId);
			if (!readCall) continue;
			pendingReads.delete(callId);
			if (isError) continue;

			const resultText = contentToPlainText(message.content).trim();
			if (!resultText) continue;
			const desc = extractReadDescriptor(readCall.tool, readCall.args);
			upsertRead({
				...desc,
				tool: readCall.tool,
				content: resultText,
			});
		}
	}

	// 取最近 1～2 条精炼结论，控制总字符数。
	const conclusions: string[] = [];
	let conclusionChars = 0;
	for (let i = rawConclusions.length - 1; i >= 0 && conclusions.length < MAX_RECENT_CONCLUSIONS; i -= 1) {
		const remain = MAX_CONCLUSION_TOTAL_CHARS - conclusionChars;
		if (remain <= 80) break;
		const text = rawConclusions[i]!;
		const clipped = text.length > remain ? `${text.slice(0, remain)}...` : text;
		conclusions.push(clipped);
		conclusionChars += clipped.length;
	}
	conclusions.reverse();

	const mutatedList = [...mutatedPaths];
	if (!priorSummary && !inheritedSeed && conclusions.length === 0 && reads.length === 0 && mutatedList.length === 0) {
		return {
			empty: true,
			needsCompaction: false,
			estimatedTokens: 0,
			readCount: 0,
			conclusionCount: 0,
			mutatedPaths: [],
			overflowPaths: [],
			seedText: "",
			compactionOverflowPaths: [],
		};
	}

	const snapshotParts = { priorSummary, inheritedSeed, conclusions, mutatedPaths: mutatedList, reads };
	// 先不设上限计算真实总 token，判断是否超过 50k 阈值。
	const full = renderBoundedSnapshot(meta, snapshotParts, Number.MAX_SAFE_INTEGER / 8);
	const estimatedTokens = estimateTextTokens(full.text);

	if (estimatedTokens <= inlineLimit) {
		return {
			empty: false,
			needsCompaction: false,
			estimatedTokens,
			readCount: reads.length,
			conclusionCount: conclusions.length,
			mutatedPaths: mutatedList,
			overflowPaths: [],
			seedText: full.text,
			compactionOverflowPaths: [],
		};
	}

	// 超过 50k：同时生成 50k 兜底种子（压缩失败立即可用）与封顶 120k 的压缩输入。
	const fallback = renderBoundedSnapshot(meta, snapshotParts, inlineLimit);
	const compactionInput = renderBoundedSnapshot(meta, snapshotParts, summaryCap);
	return {
		empty: false,
		needsCompaction: true,
		estimatedTokens,
		readCount: reads.length,
		conclusionCount: conclusions.length,
		mutatedPaths: mutatedList,
		overflowPaths: fallback.overflowPaths,
		seedText: fallback.text,
		compactionInputText: compactionInput.text,
		compactionOverflowPaths: compactionInput.overflowPaths,
	};
}

/** 构造 Pi 原生 `generateSummary()` 压缩后的最终继承种子正文。 */
export function buildCompactedCloneSeed(
	summary: string,
	meta: CloneSeedMeta,
	overflowPaths: readonly string[] = [],
): string {
	const cleaned = scrubInjectedText(summary);
	const sections = [
		buildSeedHeader(meta, true),
		`## Inherited memory (Pi-compacted)\n${cleaned}`,
	];
	if (overflowPaths.length > 0) {
		sections.push(
			`## Earlier paths consulted (not fed to compaction; read on demand)\n${overflowPaths.map((label) => `- ${label}`).join("\n")}`,
		);
	}
	return sections.join("\n\n");
}

function atomicWriteLines(filePath: string, lines: readonly string[]): void {
	const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
	replaceFileAtomic(tmp, filePath, (tmpPath) => {
		writeFileSync(tmpPath, `${lines.join("\n")}\n`, "utf8");
	});
}

/** 将提取好的继承知识写入全新的 Pi v3 JSONL 会话文件（零 assistant usage，绝不双算费用）。 */
export function writeCloneSeedSessionFile(
	targetSessionFile: string,
	cwd: string,
	parentSession: string | undefined,
	knowledge: ExtractedCloneKnowledge,
	meta: CloneSeedMeta,
): void {
	if (knowledge.empty || !knowledge.seedText) return;
	const now = new Date().toISOString();
	const header = {
		type: "session",
		version: 3,
		id: randomUUID(),
		timestamp: now,
		cwd,
		...(parentSession ? { parentSession } : {}),
	};
	const seedId = shortEntryId();
	const seedEntry = {
		type: "custom_message",
		id: seedId,
		parentId: null,
		timestamp: now,
		customType: CLONE_SEED_TYPE,
		content: knowledge.seedText,
		display: true,
		details: {
			clonedFrom: meta.sourceName,
			sourceRole: meta.sourceRole,
			targetRole: meta.targetRole,
			readCount: knowledge.readCount,
			conclusionCount: knowledge.conclusionCount,
			estimatedTokens: knowledge.estimatedTokens,
			compacted: false,
		},
	};
	const lines = [JSON.stringify(header), JSON.stringify(seedEntry)];
	if (knowledge.needsCompaction && knowledge.compactionInputText) {
		const pendingEntry = {
			type: "custom",
			id: shortEntryId(),
			parentId: seedId,
			timestamp: now,
			customType: CLONE_PENDING_COMPACT_TYPE,
			data: {
				meta,
				...(parentSession ? { parentSession } : {}),
				estimatedTokens: knowledge.estimatedTokens,
				compactionInputText: knowledge.compactionInputText,
				overflowPaths: knowledge.compactionOverflowPaths,
			},
		};
		lines.push(JSON.stringify(pendingEntry));
	}
	atomicWriteLines(targetSessionFile, lines);
}

/**
 * 在已有会话 JSONL 末尾以「新根分支（`parentId: null`）」追加角色切换蒸馏结果（严格只追加、不删旧行）：
 * - 模型活跃上下文切换到新根分支，彻底剔除旧角色全部对话、思考、注入块与执行类工具历史；
 * - 历史 `usage` / `assistant` 条目 100% 保留在旧分支里，`getSessionStats()` 与计费水位线保持单调递增零断层。
 */
export function distillRoleSwitchSessionFile(
	sessionFile: string,
	meta: CloneSeedMeta,
	options?: { inlineTokenLimit?: number; summaryInputTokenCap?: number },
): ExtractedCloneKnowledge | undefined {
	if (!sessionFile || !existsSync(sessionFile)) return undefined;
	const raw = readFileSync(sessionFile, "utf8");
	const existingLines = raw.split(/\r?\n/).filter((line) => line.trim().length > 0);
	const entries = parseSessionJsonlEntries(sessionFile);
	const nonHeaders = entries.filter((entry) => asRecord(entry)?.type !== "session");
	if (nonHeaders.length === 0) return undefined;

	const roleMeta: CloneSeedMeta = { ...meta, mode: "role_switch" };
	const knowledge = extractCloneKnowledge(entries, roleMeta, options);
	const now = new Date().toISOString();
	const appended: string[] = [];

	if (knowledge.empty || !knowledge.seedText) {
		const resetEntry = {
			type: "custom",
			id: shortEntryId(),
			parentId: null,
			timestamp: now,
			customType: ROLE_RESET_TYPE,
			data: {
				fromRole: roleMeta.sourceRole,
				toRole: roleMeta.targetRole,
			},
		};
		appended.push(JSON.stringify(resetEntry));
	} else {
		const seedId = shortEntryId();
		const seedEntry = {
			type: "custom_message",
			id: seedId,
			parentId: null,
			timestamp: now,
			customType: CLONE_SEED_TYPE,
			content: knowledge.seedText,
			display: true,
			details: {
				roleSwitch: true,
				clonedFrom: roleMeta.sourceName,
				sourceRole: roleMeta.sourceRole,
				targetRole: roleMeta.targetRole,
				readCount: knowledge.readCount,
				conclusionCount: knowledge.conclusionCount,
				estimatedTokens: knowledge.estimatedTokens,
				compacted: false,
			},
		};
		appended.push(JSON.stringify(seedEntry));
		if (knowledge.needsCompaction && knowledge.compactionInputText) {
			const pendingEntry = {
				type: "custom",
				id: shortEntryId(),
				parentId: seedId,
				timestamp: now,
				customType: CLONE_PENDING_COMPACT_TYPE,
				data: {
					meta: roleMeta,
					estimatedTokens: knowledge.estimatedTokens,
					compactionInputText: knowledge.compactionInputText,
					overflowPaths: knowledge.compactionOverflowPaths,
					preserveHistory: true,
				},
			};
			appended.push(JSON.stringify(pendingEntry));
		}
	}

	atomicWriteLines(sessionFile, [...existingLines, ...appended]);
	return knowledge;
}

/** 读取新克隆或角色切换会话中尚未执行的超阈值压缩标记（仅在当前活跃分支尚未开始真实对话前有效）。 */
export function readPendingCloneCompaction(sessionFile: string | undefined): PendingCloneCompaction | undefined {
	if (!sessionFile || !existsSync(sessionFile)) return undefined;
	const entries = parseSessionJsonlEntries(sessionFile);
	if (entries.length === 0) return undefined;
	const activeBranch = resolveActiveBranchEntries(entries);
	if (activeBranch.length === 0) return undefined;
	// 仅检查当前活跃分支：角色切换后的旧分支必然含历史 message，不影响新根分支上的待压缩标记。
	for (const raw of activeBranch) {
		const rec = asRecord(raw);
		if (rec?.type === "message") return undefined;
	}
	for (let i = activeBranch.length - 1; i >= 0; i -= 1) {
		const rec = asRecord(activeBranch[i]);
		if (rec?.type !== "custom" || rec.customType !== CLONE_PENDING_COMPACT_TYPE) continue;
		const data = asRecord(rec.data);
		const meta = asRecord(data?.meta);
		const compactionInputText = typeof data?.compactionInputText === "string" ? data.compactionInputText : "";
		if (!meta || !compactionInputText) return undefined;
		return {
			meta: {
				sourceName: String(meta.sourceName ?? ""),
				sourceCodename: String(meta.sourceCodename ?? ""),
				sourceRole: String(meta.sourceRole ?? ""),
				targetName: String(meta.targetName ?? ""),
				targetCodename: String(meta.targetCodename ?? ""),
				targetRole: String(meta.targetRole ?? ""),
				...(typeof meta.cloneFocus === "string" && meta.cloneFocus ? { cloneFocus: meta.cloneFocus } : {}),
				...(meta.mode === "role_switch" ? { mode: "role_switch" } : {}),
			},
			...(typeof data?.parentSession === "string" && data.parentSession ? { parentSession: data.parentSession } : {}),
			estimatedTokens: typeof data?.estimatedTokens === "number" ? data.estimatedTokens : estimateTextTokens(compactionInputText),
			compactionInputText,
			overflowPaths: Array.isArray(data?.overflowPaths) ? data.overflowPaths.map(String) : [],
			...(data?.preserveHistory === true ? { preserveHistory: true } : {}),
		};
	}
	return undefined;
}

/**
 * 完成（或降级取消）超阈值克隆/角色切换压缩：
 * - 普通克隆（`preserveHistory !== true`）：重写为干净的 2 行 Pi v3 JSONL（去除 pending 标记），保留原 session UUID 与 `parentSession`；
 * - 角色切换（`preserveHistory === true`）：在原文件末尾追加新的无父节点（`parentId: null`）最终种子根，
 *   使活跃分支跳过 pending 标记且 100% 保留全部历史计费条目。
 */
export function finalizeCloneSeedSessionFile(
	sessionFile: string,
	cwd: string,
	seedText: string | undefined,
	meta: CloneSeedMeta,
	options: { compacted: boolean; estimatedTokens: number; parentSession?: string; preserveHistory?: boolean },
): void {
	const existing = parseSessionJsonlEntries(sessionFile);
	const activeBranch = resolveActiveBranchEntries(existing);
	const oldSeed =
		activeBranch.map(asRecord).find((rec) => rec?.type === "custom_message" && rec.customType === CLONE_SEED_TYPE) ??
		existing.map(asRecord).find((rec) => rec?.type === "custom_message" && rec.customType === CLONE_SEED_TYPE);
	const finalContent = seedText ?? (oldSeed ? contentToPlainText(oldSeed.content) : "");
	const now = new Date().toISOString();

	if (options.preserveHistory) {
		const raw = existsSync(sessionFile) ? readFileSync(sessionFile, "utf8") : "";
		const existingLines = raw.split(/\r?\n/).filter((line) => line.trim().length > 0);
		const seedEntry = {
			type: "custom_message",
			id: shortEntryId(),
			parentId: null,
			timestamp: now,
			customType: CLONE_SEED_TYPE,
			content: finalContent,
			display: true,
			details: {
				roleSwitch: true,
				clonedFrom: meta.sourceName,
				sourceRole: meta.sourceRole,
				targetRole: meta.targetRole,
				estimatedTokens: estimateTextTokens(finalContent),
				sourceEstimatedTokens: options.estimatedTokens,
				compacted: options.compacted,
			},
		};
		atomicWriteLines(sessionFile, [...existingLines, JSON.stringify(seedEntry)]);
		return;
	}

	const oldHeader = existing.map(asRecord).find((rec) => rec?.type === "session");
	const header = {
		type: "session",
		version: 3,
		id: typeof oldHeader?.id === "string" && oldHeader.id ? oldHeader.id : randomUUID(),
		timestamp: typeof oldHeader?.timestamp === "string" ? oldHeader.timestamp : now,
		cwd: typeof oldHeader?.cwd === "string" && oldHeader.cwd ? oldHeader.cwd : cwd,
		...(options.parentSession || typeof oldHeader?.parentSession === "string"
			? { parentSession: options.parentSession ?? String(oldHeader?.parentSession) }
			: {}),
	};
	const seedEntry = {
		type: "custom_message",
		id: typeof oldSeed?.id === "string" && oldSeed.id ? oldSeed.id : shortEntryId(),
		parentId: null,
		timestamp: now,
		customType: CLONE_SEED_TYPE,
		content: finalContent,
		display: true,
		details: {
			clonedFrom: meta.sourceName,
			sourceRole: meta.sourceRole,
			targetRole: meta.targetRole,
			estimatedTokens: estimateTextTokens(finalContent),
			sourceEstimatedTokens: options.estimatedTokens,
			compacted: options.compacted,
		},
	};
	atomicWriteLines(sessionFile, [JSON.stringify(header), JSON.stringify(seedEntry)]);
}
