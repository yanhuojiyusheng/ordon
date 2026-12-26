#!/usr/bin/env node
/**
 * pi-steward per-turn token consumption analysis script (plain Node ESM, zero build dependencies).
 *
 * Usage:
 *   pnpm analyze:tokens                                  # analyze the current team's .pi/steward/teams/<name>/logs/token-trace.jsonl(.1) (default teams/default)
 *   pnpm analyze:tokens -- --team <name>                 # select a named team (defaults to PI_STEWARD_TEAM / active-team / default)
 *   pnpm analyze:tokens -- --cwd /path/to/repo           # select the project directory
 *   pnpm analyze:tokens -- --file /path/to/trace.jsonl   # select the trace file (same-name .1 rotation files are merged automatically)
 *   pnpm analyze:tokens -- --sessions [dir-or-file]      # read Pi session JSONL offline (no instrumentation needed)
 *   pnpm analyze:tokens -- --top 15 --json               # emit structured JSON for downstream scripts
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const TRACE_CACHE_TTL_MS = 300_000;
const DISABLE_VALUES = new Set(["", "0", "false", "off", "none", "no"]);
const ENABLE_VALUES = new Set(["1", "true", "on", "yes"]);

const BILI_TOOL_NAMES = new Set([
	"compress",
	"absorb",
	"decompress",
	"search_context",
	"acp_status",
	"acp_cache",
	"acp_read_original_image",
	"acp_rule",
	"acp_retire",
	"acp_rewrite",
]);
const BILI_FOLD_TOOLS = new Set(["compress", "absorb", "acp_retire", "acp_rewrite"]);
const ACP_MARKER_RE = /^(?:📦|🫧|🗄\uFE0F?|✂\uFE0F?)[ \t]?\[ACP\](?!.*FAILED)/mu;
const SAFE_META_TOOLS = new Set([
	"talk",
	"create_wf",
	"update_wf",
	"finish_wf",
	"create_task",
	"rework_task",
	"note",
	"deliver",
	"report",
	"finish_task",
]);

const PROMPT_DROP_MIN_PEAK = 8_000;
const PROMPT_DROP_MIN_DELTA = 4_000;
const PROMPT_DROP_RATIO = 0.8;

function usageHelp() {
	console.log(`Usage: node scripts/analyze-tokens.mjs [options]

Options:
  --cwd <dir>          project root directory (defaults to the current directory)
  --team <name>        team name (defaults to PI_STEWARD_TEAM / active-team / default)
  --file <path>        analyze a specific token-trace.jsonl (picks up the sibling .1 backup automatically)
  --sessions [path]    offline scan of a Pi session JSONL directory or single file (defaults to the current team sessions dir)
  --top <N>            rows per ranking table (default 10)
  --json               emit the result as JSON
  -h, --help           show this help`);
}

function parseCliArgs(argv) {
	const opts = {
		cwd: process.cwd(),
		team: undefined,
		file: undefined,
		sessions: undefined,
		sessionsDefault: false,
		top: 10,
		json: false,
		help: false,
	};
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "-h" || arg === "--help") {
			opts.help = true;
		} else if (arg === "--json") {
			opts.json = true;
		} else if (arg === "--cwd" && i + 1 < argv.length) {
			opts.cwd = resolve(argv[++i]);
		} else if (arg === "--team" && i + 1 < argv.length) {
			opts.team = argv[++i].trim();
		} else if (arg === "--file" && i + 1 < argv.length) {
			opts.file = resolve(argv[++i]);
		} else if (arg === "--top" && i + 1 < argv.length) {
			const parsed = Number.parseInt(argv[++i], 10);
			if (Number.isFinite(parsed) && parsed > 0) opts.top = parsed;
		} else if (arg === "--sessions") {
			const next = argv[i + 1];
			if (next && !next.startsWith("-")) {
				opts.sessions = resolve(next);
				i += 1;
			} else {
				opts.sessionsDefault = true;
			}
		}
	}
	return opts;
}

function nonNeg(v) {
	return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0;
}

function optNonNeg(v) {
	return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
}

function asObj(v) {
	return v !== null && typeof v === "object" && !Array.isArray(v) ? v : undefined;
}

function safeJsonLen(v) {
	if (v === undefined || v === null) return 0;
	if (typeof v === "string") return v.length;
	try {
		return JSON.stringify(v).length;
	} catch {
		return 0;
	}
}

function textLenOfContent(content) {
	if (typeof content === "string") return content.length;
	if (!Array.isArray(content)) return 0;
	let total = 0;
	for (const part of content) {
		const block = asObj(part);
		if (block && typeof block.text === "string") total += block.text.length;
	}
	return total;
}

function textStrOfContent(content) {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts = [];
	for (const item of content) {
		const block = asObj(item);
		if (block && block.type === "text" && typeof block.text === "string") {
			parts.push(block.text);
		}
	}
	return parts.join("\n");
}

function shortMeta(v, maxLen = 64) {
	if (typeof v !== "string") return undefined;
	const t = v.trim();
	if (!t) return undefined;
	return t.length > maxLen ? `${t.slice(0, maxLen - 1)}…` : t;
}

function extractRawUsage(raw) {
	const u = asObj(raw);
	if (!u) return { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0, cost: 0 };
	const input = nonNeg(u.input);
	const cacheRead = nonNeg(u.cacheRead);
	const cacheWrite = nonNeg(u.cacheWrite);
	const cacheWrite1h = optNonNeg(u.cacheWrite1h);
	const output = nonNeg(u.output);
	const reasoning = optNonNeg(u.reasoning);
	const total = nonNeg(u.totalTokens) || nonNeg(u.total) || input + output + cacheRead + cacheWrite;

	let cost = 0;
	let costBreakdown;
	if (typeof u.cost === "number") {
		cost = nonNeg(u.cost);
	} else {
		const cb = asObj(u.cost);
		if (cb) {
			const ci = nonNeg(cb.input);
			const co = nonNeg(cb.output);
			const cr = nonNeg(cb.cacheRead);
			const cw = nonNeg(cb.cacheWrite);
			const ct = optNonNeg(cb.total);
			cost = ct ?? ci + co + cr + cw;
			if (ci > 0 || co > 0 || cr > 0 || cw > 0) {
				costBreakdown = { input: ci, output: co, cacheRead: cr, cacheWrite: cw };
			}
		}
	}

	return {
		input,
		cacheRead,
		cacheWrite,
		...(cacheWrite1h !== undefined ? { cacheWrite1h } : {}),
		output,
		...(reasoning !== undefined ? { reasoning } : {}),
		total,
		cost,
		...(costBreakdown ? { costBreakdown } : {}),
	};
}

function extractAction(message) {
	const rec = asObj(message);
	if (!rec) return { textChars: 0, thinkingChars: 0, toolCalls: [] };
	const stopReason = typeof rec.stopReason === "string" ? rec.stopReason : undefined;
	let textChars = 0;
	let thinkingChars = 0;
	const toolCalls = [];
	const content = rec.content;

	if (typeof content === "string") {
		textChars = content.length;
	} else if (Array.isArray(content)) {
		for (const item of content) {
			const block = asObj(item);
			if (!block) continue;
			if (block.type === "text" && typeof block.text === "string") {
				textChars += block.text.length;
			} else if (block.type === "thinking" && typeof block.thinking === "string") {
				thinkingChars += block.thinking.length;
			} else if (block.type === "toolCall") {
				const name = typeof block.name === "string" ? block.name.trim() : "";
				if (!name) continue;
				const rawArgs = block.arguments ?? block.args ?? block.input;
				const entry = { name, argsChars: safeJsonLen(rawArgs) };
				if (SAFE_META_TOOLS.has(name)) {
					const argsObj = asObj(rawArgs);
					if (argsObj) {
						const target = shortMeta(argsObj.target);
						if (target && (name === "talk" || name === "create_wf" || name === "create_task" || name === "note")) {
							entry.target = target;
						}
						// v3 workflows pass `wfId` while v1 tasks pass `taskId`; accept either like the live extractor.
						const taskId = shortMeta(argsObj.wfId ?? argsObj.taskId);
						if (
							taskId &&
							(name === "deliver" ||
								name === "report" ||
								name === "finish_wf" ||
								name === "update_wf" ||
								name === "create_wf" ||
								name === "finish_task" ||
								name === "rework_task" ||
								name === "talk")
						) {
							entry.taskId = taskId;
						} else if (name === "finish_wf" && Array.isArray(argsObj.items)) {
							const ids = argsObj.items
								.map((item) => {
									const rec = asObj(item);
									return rec && typeof rec.wfId === "string" ? rec.wfId.trim() : "";
								})
								.filter(Boolean);
							if (ids.length > 0) entry.taskId = shortMeta(ids.join(","));
						} else if (
							(name === "finish_wf" && Array.isArray(argsObj.wfIds)) ||
							(name === "finish_task" && Array.isArray(argsObj.taskIds))
						) {
							const rawIds = name === "finish_wf" ? argsObj.wfIds : argsObj.taskIds;
							const ids = rawIds
								.filter((v) => typeof v === "string" && v.trim().length > 0)
								.map((v) => v.trim());
							if (ids.length > 0) entry.taskId = shortMeta(ids.join(","));
						}
						if (name === "report") {
							const rk = shortMeta(argsObj.kind, 24);
							if (rk) entry.reportKind = rk;
						}
					}
				}
				toolCalls.push(entry);
			}
		}
	}

	return { ...(stopReason ? { stopReason } : {}), textChars, thinkingChars, toolCalls };
}

/** Runtime-generated system wake heads (`wait-barrier.ts`, `runtime.ts`, `settlement.ts`, `bg-tasks.ts`, `graph-engine.ts`, roster/task notices). */
const SYSTEM_WAKE_PREFIXES = [
	"[steward ",
	"[steward] ",
	"[BG TASK COMPLETE]",
	"[BG TASK FAILED]",
	"[BG TASK TIMED OUT]",
	"[INTERRUPTED]",
	"[temp released]",
	"[vacant-department handover reminder",
	"[cc · critical escalation from",
	"[WF DONE]",
	"[WF COMPLETED]",
	"[WF CANCELLED]",
	"[WF CANCEL INCOMPLETE]",
	"[WF BLOCKED]",
	"[STALLED]",
	"[ACCEPT]",
	"[ACCEPT BLOCKED]",
];

function classifyInboundText(text) {
	const trimmed = text.trimStart();
	if (!trimmed) return { kind: "unknown" };
	// English heads are matched first; the legacy Chinese heads below stay so historical traces still classify.
	const talkMatch = /^\[talk from ([^\]\n]+)\]/.exec(trimmed);
	if (talkMatch?.[1]) return { kind: "talk", from: talkMatch[1].trim() };
	const reportMatch = /^\[(?:deliver(?:\s+v\d+)?|report\/done|progress|reply) from ([^\]\n]+)\]/.exec(trimmed);
	if (reportMatch?.[1]) return { kind: "report", from: reportMatch[1].trim() };
	// Explicit sender envelopes win over raw system-head heuristics, so a real user message (`[from user]`)
	// keeps its user source even when the body quotes a `[steward …]` / `[WF …]` wake head.
	const fromMatch = /^\[from ([^\]\n]+)\]\s*\n?([\s\S]*)$/.exec(trimmed);
	if (fromMatch?.[1]) {
		const sender = fromMatch[1].trim();
		const body = (fromMatch[2] ?? "").trimStart();
		if (
			body.startsWith("New task ") ||
			body.startsWith("Resume task ") ||
			body.startsWith("新增任务 ") ||
			body.startsWith("继续原任务 ")
		) {
			return { kind: "task_assign", from: sender };
		}
		if (body.startsWith("[talk from ")) {
			const nested = /^\[talk from ([^\]\n]+)\]/.exec(body);
			return { kind: "talk", from: nested?.[1]?.trim() || sender };
		}
		if (/^\[(?:deliver(?:\s+v\d+)?|report\/done|progress|reply) from /.test(body)) {
			const nested = /^\[(?:deliver(?:\s+v\d+)?|report\/done|progress|reply) from ([^\]\n]+)\]/.exec(body);
			return { kind: "report", from: nested?.[1]?.trim() || sender };
		}
		if (sender === "steward" || sender === "system") return { kind: "receipt", from: sender };
		return { kind: "user", from: sender };
	}
	if (
		trimmed.startsWith("[steward wait timeout") ||
		trimmed.startsWith("[steward] Wait timeout") ||
		trimmed.startsWith("[steward 等待到期") ||
		trimmed.startsWith("[steward] 等待到期")
	) {
		return { kind: "wait_timeout", from: "system" };
	}
	if (
		trimmed.startsWith("[Capacity]") ||
		trimmed.startsWith("[Tail-alert]") ||
		((trimmed.startsWith("[READY]") || trimmed.startsWith("[READY Δ]")) && trimmed.includes("\n[Tail-alert]"))
	) {
		return { kind: "receipt", from: "tail_alert" };
	}
	if (trimmed.startsWith("[steward-handover ") || trimmed.startsWith("[Handover") || trimmed.startsWith("[补任交接")) {
		return { kind: "handover", from: "system" };
	}
	if (SYSTEM_WAKE_PREFIXES.some((prefix) => trimmed.startsWith(prefix))) {
		return { kind: "receipt", from: "system" };
	}
	if (
		trimmed.startsWith("[TASK ") ||
		trimmed.startsWith("New task ") ||
		trimmed.startsWith("Resume task ") ||
		trimmed.startsWith("新增任务 ") ||
		trimmed.startsWith("继续原任务 ")
	) {
		return { kind: "task_assign" };
	}
	return { kind: "user", from: "user" };
}

function classifyTrigger(messages) {
	if (!Array.isArray(messages) || messages.length === 0) return { kind: "unknown" };
	let idx = messages.length - 1;
	while (idx >= 0) {
		const rec = asObj(messages[idx]);
		if (!rec || rec.customType === "steward-context" || (rec.role === "system" && idx > 0)) {
			idx -= 1;
			continue;
		}
		break;
	}
	if (idx < 0) return { kind: "unknown" };
	const tail = asObj(messages[idx]);
	if (!tail) return { kind: "unknown" };
	if (tail.role === "toolResult" || tail.role === "tool") {
		let prevToolResultChars = 0;
		const errorTools = [];
		const results = [];
		let lastTool = "";
		for (let i = idx; i >= 0; i -= 1) {
			const item = asObj(messages[i]);
			if (!item || item.customType === "steward-context" || item.role === "system") continue;
			if (item.role !== "toolResult" && item.role !== "tool") break;
			const chars = textLenOfContent(item.content);
			prevToolResultChars += chars;
			const name = (typeof item.toolName === "string" ? item.toolName : typeof item.name === "string" ? item.name : "").trim();
			if (!lastTool && name) lastTool = name;
			if (item.isError === true) errorTools.push(name || "tool");
			results.push({ name: name || "tool", chars });
		}
		const isError = errorTools.length > 0;
		const failedFrom = isError ? [...new Set(errorTools.reverse())].join(",") : "";
		return {
			kind: "tool_result",
			from: isError ? failedFrom : (lastTool || "tool"),
			...(results.length > 1 ? { prevToolResults: results.reverse() } : {}),
			...(isError ? { isError: true } : {}),
			prevToolResultChars,
		};
	}
	if (tail.customType === "steward-wait") return { kind: "wait_timeout", from: "system" };
	if (tail.customType === "steward-handover") return { kind: "handover", from: "system" };
	if (tail.customType === "steward-receipt") {
		const parsed = classifyInboundText(textStrOfContent(tail.content));
		return parsed.kind === "talk" || parsed.kind === "report" || parsed.kind === "task_assign"
			? { kind: "receipt", ...(parsed.from ? { from: parsed.from } : {}) }
			: { kind: "receipt", from: parsed.from ?? "system" };
	}
	if (tail.role === "user" || tail.role === "custom") {
		return classifyInboundText(textStrOfContent(tail.content));
	}
	return { kind: "unknown" };
}

function classifyTurnCompression(message, action, promptTokens, prevPromptTokens, postFoldTurn, biliDetails) {
	const biliTools = action.toolCalls.map((tc) => tc.name).filter((n) => BILI_TOOL_NAMES.has(n.toLowerCase()));
	const postFlag = postFoldTurn ? { postFoldTurn: true } : {};
	const detailFields = {
		...(biliDetails?.blocksCreated !== undefined ? { blocksCreated: biliDetails.blocksCreated } : {}),
		...(biliDetails?.outcome ? { outcome: biliDetails.outcome } : {}),
	};
	if (biliTools.length > 0) {
		const allBili = biliTools.length === action.toolCalls.length;
		return {
			kind: allBili && action.textChars < 200 ? "bili_tool_only" : "bili_tool_mixed",
			tools: [...new Set(biliTools)],
			...detailFields,
			...postFlag,
		};
	}
	const text = textStrOfContent(asObj(message)?.content);
	if (text && ACP_MARKER_RE.test(text)) {
		return { kind: "bili_acp_marker", ...detailFields, postFoldTurn: true };
	}
	if (
		prevPromptTokens !== undefined &&
		prevPromptTokens >= PROMPT_DROP_MIN_PEAK &&
		promptTokens > 0 &&
		promptTokens <= prevPromptTokens * PROMPT_DROP_RATIO &&
		prevPromptTokens - promptTokens >= PROMPT_DROP_MIN_DELTA
	) {
		return { kind: "bili_auto_fold", ...detailFields, postFoldTurn: true };
	}
	return { kind: "none", ...(postFoldTurn ? detailFields : {}), ...postFlag };
}

const TEAM_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * Validate a team name with the same rules as `src/project/paths.ts` (`normalizeTeamName`), rejecting path
 * separators, dot segments and traversal instead of letting `join(teams, name)` escape the project state tree.
 */
function normalizeTeamNameForScript(name) {
	const trimmed = (name ?? "").trim();
	if (!trimmed || trimmed === "default") return "default";
	if (trimmed === "." || trimmed === ".." || !TEAM_NAME_RE.test(trimmed)) {
		throw new Error(
			`Invalid team name: ${JSON.stringify(name)} (only 1-64 chars from letters, digits and . _ -, and it must start with a letter or digit)`,
		);
	}
	return trimmed;
}

/** Resolve `.pi/steward/teams/<team>` (or legacy `.steward/teams/<team>`) and refuse any path escaping its teams dir. */
function confinedTeamDirForScript(baseDir, team) {
	const teamsRoot = resolve(baseDir, "teams");
	const dir = resolve(teamsRoot, team);
	const rel = relative(teamsRoot, dir);
	if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
		throw new Error(`Invalid team name: ${JSON.stringify(team)} (must stay inside the project's steward teams directory)`);
	}
	return dir;
}

function resolveTeamRoot(cwd, teamOpt, env = process.env) {
	const next = join(cwd, ".pi", "steward");
	const legacy = join(cwd, ".steward");
	const hasNext =
		existsSync(join(next, "teams")) || existsSync(join(next, "active-team")) || existsSync(join(next, "config.json"));
	const projectBase = !existsSync(next)
		? existsSync(legacy)
			? legacy
			: next
		: !hasNext && existsSync(join(legacy, "teams"))
			? legacy
			: next;
	let team = (teamOpt ?? env.PI_STEWARD_TEAM ?? "").trim();
	if (team) team = normalizeTeamNameForScript(team);
	if (!team) {
		const activeFile = join(projectBase, "active-team");
		if (existsSync(activeFile)) {
			try {
				const raw = readFileSync(activeFile, "utf8").trim();
				if (raw && raw !== "default") {
					const activeTeam = normalizeTeamNameForScript(raw);
					if (existsSync(join(projectBase, "teams", activeTeam))) {
						team = activeTeam;
					}
				}
			} catch {
				// ignore broken or invalid pointers
			}
		}
	}
	const resolved = team || "default";
	const nextDir = confinedTeamDirForScript(next, resolved);
	const legacyDir = confinedTeamDirForScript(legacy, resolved);
	if (existsSync(join(nextDir, "team.json")) || existsSync(nextDir)) return nextDir;
	if (existsSync(legacyDir)) return legacyDir;
	return confinedTeamDirForScript(projectBase, resolved);
}

function resolveDefaultTraceFile(cwd, teamOpt, env = process.env) {
	const stewardRoot = resolveTeamRoot(cwd, teamOpt, env);
	const def = join(stewardRoot, "logs", "token-trace.jsonl");
	const raw = env.PI_STEWARD_TOKEN_TRACE;
	if (raw === undefined) return def;
	const trimmed = raw.trim();
	const lower = trimmed.toLowerCase();
	if (DISABLE_VALUES.has(lower) || ENABLE_VALUES.has(lower)) return def;
	return resolve(cwd, trimmed);
}

function readJsonLines(filePath) {
	if (!existsSync(filePath)) return [];
	const content = readFileSync(filePath, "utf8");
	const out = [];
	for (const line of content.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			out.push(JSON.parse(trimmed));
		} catch {
			// skip broken lines
		}
	}
	return out;
}

function readTraceRecords(filePath) {
	const rawItems = [...readJsonLines(`${filePath}.1`), ...readJsonLines(filePath)];
	return rawItems.filter((item) => item && typeof item === "object" && item.version === 1 && typeof item.kind === "string" && item.agent?.name);
}

const MAX_DEPT_DIR_CHARS = 24;
const MAX_ROLE_DIR_CHARS = 16;
const MAX_CODENAME_DIR_CHARS = 24;
const MAX_MEMBER_DIR_CHARS = 128;
const MAX_MEMBER_DIR_BYTES = 255;
const UNSAFE_DIR_CHARS_REPLACE_RE = /[\s/\\:*?"<>|\u0000-\u001f\u007f]+/g;

function truncateMemberDirSegment(value, maxChars, maxBytes) {
	if (maxChars <= 0 || maxBytes <= 0) return "";
	let out = "";
	let chars = 0;
	let bytes = 0;
	for (const ch of value) {
		const chBytes = Buffer.byteLength(ch, "utf8");
		if (chars + ch.length > maxChars || bytes + chBytes > maxBytes) break;
		out += ch;
		chars += ch.length;
		bytes += chBytes;
	}
	return out.replace(/[.-]+$/g, "");
}

function sanitizeMemberDirSegment(value, maxChars) {
	if (typeof value !== "string") return "";
	const cleaned = value
		.trim()
		.replace(UNSAFE_DIR_CHARS_REPLACE_RE, "-")
		.replace(/-{2,}/g, "-")
		.replace(/^[.-]+|[.-]+$/g, "");
	if (!cleaned || cleaned === "." || cleaned === "..") return "";
	return truncateMemberDirSegment(cleaned, maxChars, MAX_MEMBER_DIR_BYTES);
}

function buildFallbackMemberDir(name, generation, codename, meta) {
	const suffix = generation > 1 ? `-g${generation}` : "";
	const safeDept = sanitizeMemberDirSegment(meta?.department, MAX_DEPT_DIR_CHARS);
	const safeRole = sanitizeMemberDirSegment(meta?.role, MAX_ROLE_DIR_CHARS);
	const rawCode = sanitizeMemberDirSegment(codename, MAX_CODENAME_DIR_CHARS);
	const safeCode = rawCode && rawCode.toLowerCase() !== name.toLowerCase() ? rawCode : "";
	const joinWith = (d, r, c) => `${[d, r, c, name].filter(Boolean).join("-")}${suffix}`;
	const fits = (s) => s.length <= MAX_MEMBER_DIR_CHARS && Buffer.byteLength(s, "utf8") <= MAX_MEMBER_DIR_BYTES;
	const full = joinWith(safeDept, safeRole, safeCode);
	if (fits(full)) return full;
	const roleUsed = safeRole && fits(joinWith("", safeRole, "")) ? safeRole : "";
	const core = joinWith("", roleUsed, "");
	const remChars = MAX_MEMBER_DIR_CHARS - core.length;
	const remBytes = MAX_MEMBER_DIR_BYTES - Buffer.byteLength(core, "utf8");
	let dept = safeDept;
	let code = safeCode;
	if (dept && code) {
		const availChars = remChars - 2;
		const availBytes = remBytes - 2;
		if (availChars <= 0 || availBytes <= 0) {
			dept = "";
			code = "";
		} else {
			const deptBytes = Buffer.byteLength(dept, "utf8");
			const codeBytes = Buffer.byteLength(code, "utf8");
			let dChars = Math.floor(availChars / 2);
			let cChars = availChars - dChars;
			if (dept.length < dChars) {
				cChars += dChars - dept.length;
				dChars = dept.length;
			} else if (code.length < cChars) {
				dChars += cChars - code.length;
				cChars = code.length;
			}
			let dBytes = Math.floor(availBytes / 2);
			let cBytes = availBytes - dBytes;
			if (deptBytes < dBytes) {
				cBytes += dBytes - deptBytes;
				dBytes = deptBytes;
			} else if (codeBytes < cBytes) {
				dBytes += cBytes - codeBytes;
				cBytes = codeBytes;
			}
			dept = truncateMemberDirSegment(dept, dChars, dBytes);
			code = truncateMemberDirSegment(code, cChars, cBytes);
		}
	} else if (dept) {
		dept = truncateMemberDirSegment(dept, remChars - 1, remBytes - 1);
	} else if (code) {
		code = truncateMemberDirSegment(code, remChars - 1, remBytes - 1);
	}
	const fitted = joinWith(dept, roleUsed, code);
	if (fits(fitted)) return fitted;
	return fits(core) ? core : `${truncateMemberDirSegment(name, MAX_MEMBER_DIR_CHARS - suffix.length, MAX_MEMBER_DIR_BYTES - Buffer.byteLength(suffix, "utf8"))}${suffix}`;
}

function loadTeamLookup(cwd, teamOpt) {
	const byName = new Map();
	const bySessionPath = new Map();
	const byDirName = new Map();
	const teamRoot = resolveTeamRoot(cwd, teamOpt);
	for (const candidate of [join(teamRoot, "team.json"), join(cwd, ".pi", "steward", "team.json"), join(cwd, ".steward", "team.json")]) {
		if (!existsSync(candidate)) continue;
		try {
			const parsed = JSON.parse(readFileSync(candidate, "utf8"));
			const members = parsed?.members ?? {};
			const baseDir = dirname(candidate);
			const fallbackRegistrations = [];
			// Pass 1: register every member's concrete recorded per-member directory first so disambiguated
			// directories (e.g. `worker-w1--g2`) never collide with another member's real folder (`worker-w1-g2`).
			for (const [name, m] of Object.entries(members)) {
				if (m && typeof m === "object") {
					const generation = typeof m.generation === "number" && Number.isFinite(m.generation) ? m.generation : 1;
					const info = {
						name,
						codename: typeof m.codename === "string" && m.codename ? m.codename : name,
						role: typeof m.role === "string" && m.role ? m.role : "worker",
						department: typeof m.department === "string" ? m.department : "",
						generation,
					};
					byName.set(name, info);
					const defaultDir = generation > 1 ? `${name}-g${generation}` : name;
					const fullLayoutDir = buildFallbackMemberDir(name, generation, info.codename, {
						department: info.department,
						role: info.role,
					});
					const layoutDir = buildFallbackMemberDir(name, generation, info.codename);
					let hasRecordedDir = false;
					if (typeof m.sessionFile === "string" && m.sessionFile.trim()) {
						const absSession = resolve(baseDir, m.sessionFile.trim());
						bySessionPath.set(absSession, info);
						const recordedDir = basename(dirname(absSession));
						if (
							basename(absSession) === "session.jsonl" &&
							recordedDir &&
							recordedDir !== "sessions" &&
							recordedDir !== "members"
						) {
							byDirName.set(recordedDir, info);
							hasRecordedDir = true;
						}
					}
					fallbackRegistrations.push({ info, fullLayoutDir, layoutDir, defaultDir, hasRecordedDir });
				}
			}
			// Pass 2: register synthetic layout names only for unclaimed keys (supports rosters whose recorded
			// `sessionFile` predates a layout change without overwriting any member's concrete recorded folder).
			for (const { info, fullLayoutDir, layoutDir, defaultDir, hasRecordedDir } of fallbackRegistrations) {
				if (!byDirName.has(fullLayoutDir)) byDirName.set(fullLayoutDir, info);
				if (!byDirName.has(layoutDir)) byDirName.set(layoutDir, info);
				if (!hasRecordedDir && !byDirName.has(defaultDir)) byDirName.set(defaultDir, info);
			}
			break;
		} catch {
			// ignore broken team.json
		}
	}
	return { byName, bySessionPath, byDirName };
}

function collectJsonlFiles(target) {
	if (!existsSync(target)) return [];
	const st = statSync(target);
	if (st.isFile()) return [target];
	if (!st.isDirectory()) return [];
	const out = [];
	const skipDirs = new Set(["worktrees", "deliverables", "node_modules", ".git"]);
	const walk = (dir) => {
		for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
			const full = join(dir, entry.name);
			if (entry.isDirectory()) {
				if (skipDirs.has(entry.name)) continue;
				walk(full);
			} else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
				out.push(full);
			}
		}
	};
	walk(target);
	return out;
}

function inferSessionAgent(filePath, rootDir, teamLookup) {
	const absFile = resolve(filePath);
	const byPath = teamLookup.bySessionPath.get(absFile);
	if (byPath) return { ...byPath };

	const baseFile = basename(absFile);
	const parentDir = dirname(absFile);
	const parentName = basename(parentDir);
	const grandParentName = basename(dirname(parentDir));

	// Per-member layout: `members/<dir>/session.jsonl` (whether scanned from `members/` or passed directly as a file)
	if (baseFile === "session.jsonl" && (grandParentName === "members" || (rootDir && resolve(rootDir) === dirname(parentDir)))) {
		const byDir = teamLookup.byDirName.get(parentName);
		if (byDir) return { ...byDir };
		const disambig = /^(.+)--g(\d+)(?:-\d+)?$/.exec(parentName);
		const genSuffix = !disambig && !teamLookup.byName.has(parentName) ? /^(.+)-g(\d+)$/.exec(parentName) : null;
		const parsedName = disambig ? disambig[1] : genSuffix ? genSuffix[1] : parentName;
		const parsedGen = disambig ? Number.parseInt(disambig[2], 10) : genSuffix ? Number.parseInt(genSuffix[2], 10) : undefined;
		const knownByParsed = teamLookup.byName.get(parsedName);
		if (knownByParsed) {
			return { ...knownByParsed, ...(parsedGen ? { generation: parsedGen } : {}) };
		}
		return {
			name: parsedName,
			codename: parsedName,
			role: "worker",
			department: "",
			...(parsedGen ? { generation: parsedGen } : {}),
		};
	}

	const rel = rootDir ? relative(rootDir, filePath).replace(/\\/g, "/") : basename(filePath);
	let name = basename(filePath, ".jsonl");
	let generation;
	// Legacy per-directory layout `sessions/<name>/<generation>.jsonl`: scanning from the team/project root keeps a
	// `sessions/` prefix in `rel`, so the member name comes from the directory segment, never from the numeric stem.
	const sessionsNestedMatch = /(?:^|\/)sessions\/([^/]+)\/(\d+)\.jsonl$/.exec(absFile.replace(/\\/g, "/"));
	const slashMatch = /^([^/]+)\/(\d+)\.jsonl$/.exec(rel);
	const dotMatch = /^(.+)\.(\d+)\.jsonl$/.exec(basename(filePath));
	if (sessionsNestedMatch) {
		name = sessionsNestedMatch[1];
		generation = Number.parseInt(sessionsNestedMatch[2], 10);
	} else if (slashMatch) {
		name = slashMatch[1];
		generation = Number.parseInt(slashMatch[2], 10);
	} else if (dotMatch) {
		name = dotMatch[1];
		generation = Number.parseInt(dotMatch[2], 10);
	}
	const known = teamLookup.byName.get(name);
	if (known) {
		return { ...known, ...(generation ? { generation } : {}) };
	}
	const isBoss = name === "boss" || name.includes("session");
	return {
		name: isBoss ? "boss" : name,
		codename: isBoss ? "boss" : name,
		role: isBoss ? "boss" : "worker",
		department: "",
		...(generation ? { generation } : {}),
	};
}

function parseTimestamp(value, fallback) {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string") {
		const ms = Date.parse(value);
		if (Number.isFinite(ms)) return ms;
	}
	return fallback;
}

function readOfflineSessions(targetPath, cwd, teamOpt) {
	const teamMap = loadTeamLookup(cwd, teamOpt);
	const isDir = existsSync(targetPath) && statSync(targetPath).isDirectory();
	const files = collectJsonlFiles(targetPath);
	const records = [];

	for (const file of files) {
		const agent = inferSessionAgent(file, isDir ? targetPath : undefined, teamMap);
		const entries = readJsonLines(file);
		let sessionId = basename(file, ".jsonl");
		let turnIndex = 0;
		let prevPromptTokens;
		let lastTs;
		let pendingPostFold = false;
		let biliDetails;
		const history = [];

		for (let i = 0; i < entries.length; i += 1) {
			const entry = asObj(entries[i]);
			if (!entry) continue;
			const ts = parseTimestamp(entry.timestamp ?? entry.message?.timestamp, (lastTs ?? 0) + 1);
			if (entry.type === "session" && typeof entry.id === "string") {
				sessionId = entry.id;
				continue;
			}
			if (entry.type === "usage") {
				const usage = extractRawUsage(entry.usage);
				if (usage.total > 0 || usage.cost > 0) {
					records.push({
						version: 1,
						kind: "side_usage",
						ts,
						sessionId,
						agent,
						model: {
							...(typeof entry.provider === "string" ? { provider: entry.provider } : {}),
							...(typeof entry.model === "string" ? { id: entry.model } : {}),
						},
						trigger: { kind: "side", ...(typeof entry.kind === "string" ? { from: entry.kind } : {}) },
						action: { textChars: 0, thinkingChars: 0, toolCalls: [] },
						usage,
						compression: { kind: "none" },
						durationMs: 0,
					});
				}
				continue;
			}
			if (entry.type === "compaction" || entry.type === "branch_summary") {
				pendingPostFold = true;
				const usage = extractRawUsage(entry.usage);
				if (usage.total > 0 || usage.cost > 0) {
					records.push({
						version: 1,
						kind: entry.type,
						ts,
						sessionId,
						agent,
						trigger: { kind: "compaction" },
						action: { textChars: 0, thinkingChars: 0, toolCalls: [] },
						usage,
						compression: { kind: "pi_compact", postFoldTurn: true },
						durationMs: 0,
					});
				}
				continue;
			}
			if (entry.type !== "message" || !asObj(entry.message)) continue;
			const msg = entry.message;

			if (msg.role === "assistant") {
				const trigger = classifyTrigger(history);
				const action = extractAction(msg);
				const usage = extractRawUsage(msg.usage);
				const promptTokens = usage.input + usage.cacheRead + usage.cacheWrite;
				const compression = classifyTurnCompression(msg, action, promptTokens, prevPromptTokens, pendingPostFold, biliDetails);
				const idleMs = lastTs !== undefined ? Math.max(0, ts - lastTs) : undefined;
				const cache = {
					...(prevPromptTokens !== undefined ? { prevPromptTokens, promptDelta: promptTokens - prevPromptTokens } : {}),
					...(idleMs !== undefined ? { idleMs } : {}),
				};
				records.push({
					version: 1,
					kind: "turn",
					ts,
					sessionId,
					turnIndex,
					agent,
					model: {
						...(typeof msg.provider === "string" ? { provider: msg.provider } : {}),
						...(typeof msg.model === "string" ? { id: msg.model } : {}),
					},
					trigger,
					action,
					usage,
					...(Object.keys(cache).length > 0 ? { cache } : {}),
					compression,
					durationMs: nonNeg(msg.durationMs),
				});
				turnIndex += 1;
				if (promptTokens > 0) prevPromptTokens = promptTokens;
				lastTs = ts;
				pendingPostFold = false;
				biliDetails = undefined;
				history.push(msg);
				continue;
			}

			if (msg.role === "toolResult") {
				const toolName = typeof msg.toolName === "string" ? msg.toolName.toLowerCase() : "";
				if (BILI_FOLD_TOOLS.has(toolName) && msg.isError !== true) {
					pendingPostFold = true;
					const det = asObj(msg.details);
					if (det) {
						biliDetails = {
							...(optNonNeg(det.blocksCreated) !== undefined ? { blocksCreated: optNonNeg(det.blocksCreated) } : {}),
							...(typeof det.outcome === "string" ? { outcome: det.outcome } : {}),
						};
					}
				}
				if (msg.usage) {
					const usage = extractRawUsage(msg.usage);
					if (usage.total > 0 || usage.cost > 0) {
						records.push({
							version: 1,
							kind: "tool_usage",
							ts,
							sessionId,
							agent,
							trigger: { kind: "tool_result", from: toolName || "tool" },
							action: { textChars: 0, thinkingChars: 0, toolCalls: [] },
							usage,
							compression: { kind: "none" },
							durationMs: 0,
						});
					}
				}
			}
			history.push(msg);
		}
	}

	return { records, files };
}

function emptyUsage() {
	return { input: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, output: 0, reasoning: 0, total: 0 };
}

function addUsage(t, u) {
	t.input += nonNeg(u.input);
	t.cacheRead += nonNeg(u.cacheRead);
	t.cacheWrite += nonNeg(u.cacheWrite);
	t.cacheWrite1h += nonNeg(u.cacheWrite1h);
	t.output += nonNeg(u.output);
	t.reasoning += nonNeg(u.reasoning);
	t.total += nonNeg(u.total);
}

function cacheRate(u) {
	const denom = nonNeg(u.input) + nonNeg(u.cacheRead) + nonNeg(u.cacheWrite);
	return denom > 0 ? nonNeg(u.cacheRead) / denom : undefined;
}

function summarize(records, topN = 10, meta = {}) {
	const totalUsage = emptyUsage();
	let turns = 0;
	let toolUsages = 0;
	let compactions = 0;
	let sideUsages = 0;
	let totalCost = 0;
	let totalDurationMs = 0;
	let retries = 0;
	let errors = 0;
	const emptySplit = () => ({ count: 0, cost: 0, tokens: 0, output: 0 });
	const costSplit = {
		business: emptySplit(),
		biliToolOnly: emptySplit(),
		biliToolMixed: emptySplit(),
		biliAutoAndPostFold: { ...emptySplit(), cacheWrite: 0 },
		piCompact: emptySplit(),
		toolAndSideUsage: emptySplit(),
	};
	const bili = {
		toolOnlyTurns: 0,
		toolMixedTurns: 0,
		autoFoldTurns: 0,
		acpMarkerTurns: 0,
		postFoldTurns: 0,
		blocksCreated: 0,
		totalToolTaxCost: 0,
		totalPostFoldCacheWrite: 0,
		totalPostFoldCost: 0,
		promptDropSum: 0,
		promptDropCount: 0,
	};
	const agentMap = new Map();
	const roleMap = new Map();
	const modelMap = new Map();
	const toolMap = new Map();
	const edgeMap = new Map();
	const triggerMap = new Map();
	const emptyCause = () => ({ count: 0, missedTokens: 0, cacheWriteTokens: 0, cost: 0 });
	const causes = {
		ttlExpired: emptyCause(),
		stewardReanchor: emptyCause(),
		postCompression: emptyCause(),
		coldStart: emptyCause(),
		other: emptyCause(),
	};
	const misses = [];

	const ensureTool = (name) => {
		let acc = toolMap.get(name);
		if (!acc) {
			acc = { tool: name, calls: 0, totalOutputTokens: 0, totalArgsChars: 0, cost: 0, tokens: 0, prevSum: 0, prevCount: 0, errorTurns: 0 };
			toolMap.set(name, acc);
		}
		return acc;
	};

	for (const r of records) {
		const isTurn = r.kind === "turn";
		if (isTurn) turns += 1;
		else if (r.kind === "tool_usage") toolUsages += 1;
		else if (r.kind === "compaction" || r.kind === "branch_summary") compactions += 1;
		else sideUsages += 1;

		addUsage(totalUsage, r.usage);
		totalCost += nonNeg(r.usage.cost);
		if (isTurn) totalDurationMs += nonNeg(r.durationMs);
		if (r.isRetry) retries += 1;
		const isErr = r.action?.stopReason === "error" || r.action?.stopReason === "aborted";
		if (isTurn && isErr) errors += 1;

		const addSplit = (b) => {
			b.count += 1;
			b.cost += nonNeg(r.usage.cost);
			b.tokens += nonNeg(r.usage.total);
			b.output += nonNeg(r.usage.output);
		};
		const compKind = r.compression?.kind ?? "none";
		if (r.kind === "compaction" || r.kind === "branch_summary") addSplit(costSplit.piCompact);
		else if (r.kind === "tool_usage" || r.kind === "side_usage") addSplit(costSplit.toolAndSideUsage);
		else if (compKind === "bili_tool_only") addSplit(costSplit.biliToolOnly);
		else if (compKind === "bili_tool_mixed") addSplit(costSplit.biliToolMixed);
		else if (compKind === "bili_auto_fold" || compKind === "bili_acp_marker" || r.compression?.postFoldTurn === true) {
			addSplit(costSplit.biliAutoAndPostFold);
			costSplit.biliAutoAndPostFold.cacheWrite += nonNeg(r.usage.cacheWrite);
		} else {
			addSplit(costSplit.business);
		}

		if (compKind === "bili_tool_only") {
			bili.toolOnlyTurns += 1;
			bili.totalToolTaxCost += nonNeg(r.usage.cost);
		} else if (compKind === "bili_tool_mixed") {
			bili.toolMixedTurns += 1;
			bili.totalToolTaxCost += nonNeg(r.usage.cost);
		} else if (compKind === "bili_auto_fold") {
			bili.autoFoldTurns += 1;
		} else if (compKind === "bili_acp_marker") {
			bili.acpMarkerTurns += 1;
		}
		if (r.compression?.postFoldTurn) {
			bili.postFoldTurns += 1;
			bili.totalPostFoldCacheWrite += nonNeg(r.usage.cacheWrite);
			bili.totalPostFoldCost += nonNeg(r.usage.cost);
		}
		bili.blocksCreated += nonNeg(r.compression?.blocksCreated);
		if ((compKind === "bili_auto_fold" || r.compression?.postFoldTurn) && typeof r.cache?.promptDelta === "number" && r.cache.promptDelta < 0) {
			bili.promptDropSum += Math.abs(r.cache.promptDelta);
			bili.promptDropCount += 1;
		}

		// agent
		let ag = agentMap.get(r.agent.name);
		if (!ag) {
			ag = { name: r.agent.name, codename: r.agent.codename, role: r.agent.role, department: r.agent.department || "", turns: 0, usage: emptyUsage(), cost: 0, durationMs: 0, biliTurns: 0 };
			agentMap.set(r.agent.name, ag);
		}
		if (isTurn) {
			ag.turns += 1;
			ag.durationMs += nonNeg(r.durationMs);
		}
		if (compKind !== "none" || r.compression?.postFoldTurn) ag.biliTurns += 1;
		addUsage(ag.usage, r.usage);
		ag.cost += nonNeg(r.usage.cost);

		// role
		let ro = roleMap.get(r.agent.role);
		if (!ro) {
			ro = { role: r.agent.role, turns: 0, usage: emptyUsage(), cost: 0 };
			roleMap.set(r.agent.role, ro);
		}
		if (isTurn) ro.turns += 1;
		addUsage(ro.usage, r.usage);
		ro.cost += nonNeg(r.usage.cost);

		// model
		const modelKey = r.model?.id ? (r.model.provider ? `${r.model.provider}/${r.model.id}` : r.model.id) : "unknown";
		let mo = modelMap.get(modelKey);
		if (!mo) {
			mo = { model: modelKey, turns: 0, usage: emptyUsage(), cost: 0, durationMs: 0 };
			modelMap.set(modelKey, mo);
		}
		if (isTurn) {
			mo.turns += 1;
			mo.durationMs += nonNeg(r.durationMs);
		}
		addUsage(mo.usage, r.usage);
		mo.cost += nonNeg(r.usage.cost);

		if (!isTurn) continue;

		// trigger
		const trigKey = r.trigger?.from ? `${r.trigger.kind}:${r.trigger.from}` : (r.trigger?.kind ?? "unknown");
		let tr = triggerMap.get(trigKey);
		if (!tr) {
			tr = { triggerKey: trigKey, turns: 0, errors: 0, usage: emptyUsage(), cost: 0 };
			triggerMap.set(trigKey, tr);
		}
		tr.turns += 1;
		if (r.trigger?.isError || isErr) tr.errors += 1;
		addUsage(tr.usage, r.usage);
		tr.cost += nonNeg(r.usage.cost);

		if (r.trigger?.kind === "tool_result" && r.trigger.from && r.trigger.prevToolResultChars !== undefined) {
			// Mirror src/workflow/token-trace.ts: attribute each real result to its producing tool when
			// `prevToolResults` is present; single-tool triggers keep the legacy total attribution; legacy
			// multi-tool comma triggers have only a total, so never fabricate per-tool averages.
			const results = Array.isArray(r.trigger.prevToolResults) ? r.trigger.prevToolResults : [];
			if (results.length > 0) {
				for (const res of results) {
					const producerTool = typeof res?.name === "string" ? res.name.trim() : "";
					if (!producerTool) continue;
					const pt = ensureTool(producerTool);
					pt.prevSum += nonNeg(res.chars);
					pt.prevCount += 1;
				}
			} else if (!r.trigger.from.includes(",")) {
				const pt = ensureTool(r.trigger.from);
				pt.prevSum += nonNeg(r.trigger.prevToolResultChars);
				pt.prevCount += 1;
			}
		}
		const calls = r.action?.toolCalls ?? [];
		if (calls.length > 0) {
			const weight = 1 / calls.length;
			for (const tc of calls) {
				const t = ensureTool(tc.name);
				t.calls += 1;
				t.totalArgsChars += nonNeg(tc.argsChars);
				t.totalOutputTokens += nonNeg(r.usage.output) * weight;
				t.cost += nonNeg(r.usage.cost) * weight;
				t.tokens += nonNeg(r.usage.total) * weight;
				if (isErr) t.errorTurns += 1;

				let edgeTarget;
				let edgeKind = tc.name;
				if ((tc.name === "talk" || tc.name === "create_wf" || tc.name === "create_task" || tc.name === "note") && tc.target) {
					edgeTarget = tc.target;
				} else if (tc.name === "deliver") {
					edgeTarget = r.agent.department && r.agent.role !== "manager" ? "dept-up" : "boss";
					edgeKind = "deliver";
				} else if (tc.name === "report") {
					edgeTarget = r.agent.department && r.agent.role !== "manager" ? "dept-up" : "boss";
					edgeKind = tc.reportKind ? `report:${tc.reportKind}` : "report";
				}
				if (edgeTarget) {
					const ek = `${r.agent.name}->${edgeTarget}::${edgeKind}`;
					let ed = edgeMap.get(ek);
					if (!ed) {
						ed = { from: r.agent.name, fromLabel: r.agent.codename, to: edgeTarget, kind: edgeKind, count: 0, totalChars: 0, cost: 0, outputTokens: 0 };
						edgeMap.set(ek, ed);
					}
					ed.count += 1;
					ed.totalChars += nonNeg(tc.argsChars);
					ed.cost += nonNeg(r.usage.cost) * weight;
					ed.outputTokens += nonNeg(r.usage.output) * weight;
				}
			}
		}

		// cache miss cause
		const prevPrompt = r.cache?.prevPromptTokens;
		if (prevPrompt === undefined) {
			if (r.usage.input > 0 || r.usage.cacheWrite > 0) {
				causes.coldStart.count += 1;
				causes.coldStart.missedTokens += nonNeg(r.usage.input);
				causes.coldStart.cacheWriteTokens += nonNeg(r.usage.cacheWrite);
				causes.coldStart.cost += nonNeg(r.usage.cost);
			}
			continue;
		}
		const missed = Math.max(0, prevPrompt - nonNeg(r.usage.cacheRead));
		if (missed > 256 || nonNeg(r.usage.cacheWrite) > 512) {
			let cause = "other";
			if (r.compression?.postFoldTurn || compKind === "bili_auto_fold" || compKind === "bili_acp_marker") cause = "postCompression";
			else if (r.cache?.stewardReanchored) cause = "stewardReanchor";
			else if (r.cache?.idleMs !== undefined && r.cache.idleMs >= TRACE_CACHE_TTL_MS) cause = "ttlExpired";
			causes[cause].count += 1;
			causes[cause].missedTokens += missed;
			causes[cause].cacheWriteTokens += nonNeg(r.usage.cacheWrite);
			causes[cause].cost += nonNeg(r.usage.cost);
			misses.push({
				ts: r.ts,
				agentName: r.agent.name,
				codename: r.agent.codename,
				cause,
				missedTokens: missed,
				cacheWrite: nonNeg(r.usage.cacheWrite),
				input: nonNeg(r.usage.input),
				cost: nonNeg(r.usage.cost),
				triggerKey: trigKey,
			});
		}
	}

	const byAgent = [...agentMap.values()]
		.map((a) => ({ ...a, cacheHitRate: cacheRate(a.usage), avgDurationMs: a.turns > 0 ? a.durationMs / a.turns : undefined }))
		.sort((a, b) => b.cost - a.cost || b.usage.total - a.usage.total);
	const byRole = [...roleMap.values()].map((r) => ({ ...r, cacheHitRate: cacheRate(r.usage) })).sort((a, b) => b.cost - a.cost);
	const byModel = [...modelMap.values()].map((m) => ({ ...m, cacheHitRate: cacheRate(m.usage) })).sort((a, b) => b.cost - a.cost);
	const byTool = [...toolMap.values()]
		.filter((t) => t.calls > 0)
		.map(({ prevSum, prevCount, ...rest }) => ({
			...rest,
			avgOutputTokens: rest.calls > 0 ? rest.totalOutputTokens / rest.calls : 0,
			avgArgsChars: rest.calls > 0 ? rest.totalArgsChars / rest.calls : 0,
			avgPrevResultChars: prevCount > 0 ? prevSum / prevCount : 0,
		}))
		.sort((a, b) => b.cost - a.cost || b.totalOutputTokens - a.totalOutputTokens);
	const byEdge = [...edgeMap.values()]
		.map((e) => ({ ...e, avgChars: e.count > 0 ? e.totalChars / e.count : 0 }))
		.sort((a, b) => b.cost - a.cost || b.count - a.count);
	const byTrigger = [...triggerMap.values()].sort((a, b) => b.cost - a.cost || b.turns - a.turns);
	misses.sort((a, b) => b.missedTokens + b.cacheWrite - (a.missedTokens + a.cacheWrite) || b.cost - a.cost);

	const topTurns = records
		.filter((r) => r.kind === "turn")
		.sort((a, b) => b.usage.cost - a.usage.cost || b.usage.output - a.usage.output)
		.slice(0, topN);

	return {
		totals: { records: records.length, turns, toolUsages, compactions, sideUsages, usage: totalUsage, cost: totalCost, totalDurationMs, cacheHitRate: cacheRate(totalUsage), retries, errors },
		costSplit,
		bili: {
			...bili,
			avgPromptDrop: bili.promptDropCount > 0 ? bili.promptDropSum / bili.promptDropCount : undefined,
		},
		byAgent,
		byRole,
		byModel,
		byTool,
		byEdge,
		byTrigger,
		cacheHealth: { causes, topMisses: misses.slice(0, topN) },
		// Offline session logs carry neither the retry flag nor the trace-only stewardReanchor marker, so those two
		// columns are not derivable from them (print them as n/a instead of a misleading 0).
		caliber: { retriesDerived: meta.offline !== true, reanchorDerived: meta.offline !== true },
		topTurns,
	};
}

function fmtUsd(v) {
	if (!Number.isFinite(v) || v <= 0) return "$0.0000";
	if (v >= 10) return `$${v.toFixed(2)}`;
	return `$${v.toFixed(4)}`;
}

function fmtTok(v) {
	const n = Math.round(nonNeg(v));
	if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
	if (n >= 10_000) return `${(n / 1_000).toFixed(1)}k`;
	return String(n);
}

function fmtPct(part, total) {
	return total > 0 ? `${((nonNeg(part) / total) * 100).toFixed(1)}%` : "0.0%";
}

function printHumanReport(sourceLabel, summary, topN) {
	const { totals, costSplit, bili, byAgent, byRole, byTool, byEdge, byTrigger, cacheHealth, topTurns } = summary;
	const caliber = summary.caliber ?? { retriesDerived: true, reanchorDerived: true };
	if (totals.records === 0) {
		console.log(`No token usage records found (source: ${sourceLabel})`);
		return;
	}

	console.log(`=== pi-steward token usage analysis (${sourceLabel}) ===`);
	console.log(
		`records: ${totals.records} (turn=${totals.turns}, tool_usage=${totals.toolUsages}, compact=${totals.compactions}, side=${totals.sideUsages}) | retries ${caliber.retriesDerived ? totals.retries : "n/a (offline session logs carry no retry flag)"} | errors ${totals.errors}`,
	);
	console.log(
		`caliber: cost/tokens from usage records; ${caliber.retriesDerived ? "retry and re-anchor columns are trace-instrumented" : "retry and stale-context re-anchor columns are trace-only and unavailable offline"}`,
	);
	console.log(
		`total cost: ${fmtUsd(totals.cost)} | total tokens: ${fmtTok(totals.usage.total)} (out=${fmtTok(totals.usage.output)} ${fmtPct(totals.usage.output, totals.usage.total)}, miss=${fmtTok(totals.usage.input)} ${fmtPct(totals.usage.input, totals.usage.total)}, cWrite=${fmtTok(totals.usage.cacheWrite)}, cRead=${fmtTok(totals.usage.cacheRead)}) | cache hit: ${totals.cacheHitRate !== undefined ? `${(totals.cacheHitRate * 100).toFixed(1)}%` : "-"}`,
	);

	console.log("\n[1] Cost attribution breakdown (business vs compaction vs side channel)");
	for (const [label, b] of [
		["business reasoning", costSplit.business],
		["Bili tool-only calls", costSplit.biliToolOnly],
		["Bili mixed tool turns", costSplit.biliToolMixed],
		["Bili auto-fold / post-fold rewrite", costSplit.biliAutoAndPostFold],
		["Pi native compaction / branch summary", costSplit.piCompact],
		["tool / side-channel usage", costSplit.toolAndSideUsage],
	]) {
		console.log(`  ${label.padEnd(22)} ${String(b.count).padStart(4)} calls  ${fmtUsd(b.cost).padStart(9)} (${fmtPct(b.cost, totals.cost).padStart(5)})  ${fmtTok(b.tokens).padStart(7)} tok  out ${fmtTok(b.output)}`);
	}
	console.log(
		`  Bili detail: toolOnly=${bili.toolOnlyTurns} toolMixed=${bili.toolMixedTurns} autoFold=${bili.autoFoldTurns} acpMarker=${bili.acpMarkerTurns} postFold=${bili.postFoldTurns} blocks=${bili.blocksCreated} foldWrite=${fmtTok(bili.totalPostFoldCacheWrite)} (${fmtUsd(bili.totalPostFoldCost)})`,
	);

	console.log(`\n[2] Top member spend ${topN}`);
	for (const a of byAgent.slice(0, topN)) {
		const hit = a.cacheHitRate !== undefined ? `${(a.cacheHitRate * 100).toFixed(0)}%` : "-";
		console.log(
			`  ${`${a.codename}(${a.name})`.padEnd(18)} ${a.role.padEnd(8)} ${String(a.turns).padStart(4)} turns  in ${fmtTok(a.usage.input).padStart(6)}  out ${fmtTok(a.usage.output).padStart(6)}  cw ${fmtTok(a.usage.cacheWrite).padStart(6)}  hit ${hit.padStart(4)}  ${fmtUsd(a.cost)}`,
		);
	}

	console.log("\n[3] Role summary");
	for (const r of byRole) {
		const hit = r.cacheHitRate !== undefined ? `${(r.cacheHitRate * 100).toFixed(0)}%` : "-";
		console.log(`  ${r.role.padEnd(10)} ${String(r.turns).padStart(4)} turns  out ${fmtTok(r.usage.output).padStart(6)}  hit ${hit.padStart(4)}  ${fmtUsd(r.cost)}`);
	}

	console.log(`\n[4] Tool output & injection volume ${topN}`);
	for (const t of byTool.slice(0, topN)) {
		console.log(
			`  ${t.tool.padEnd(16)} ${String(t.calls).padStart(4)} calls  avg out ${fmtTok(t.avgOutputTokens).padStart(6)}  avg args ${fmtTok(t.avgArgsChars).padStart(5)}ch  avg prev result ${fmtTok(t.avgPrevResultChars).padStart(5)}ch  ${fmtUsd(t.cost)}`,
		);
	}

	if (byEdge.length > 0) {
		console.log(`\n[5] Team communication edges ${topN}`);
		for (const e of byEdge.slice(0, topN)) {
			console.log(`  ${`${e.fromLabel}(${e.from}) -> ${e.to}`.padEnd(26)} [${e.kind}]  ${e.count} calls  avg ${Math.round(e.avgChars)} chars  ${fmtUsd(e.cost)}`);
		}
	}

	console.log(`\n[6] Wake-up source attribution ${topN}`);
	for (const g of byTrigger.slice(0, topN)) {
		console.log(`  ${g.triggerKey.padEnd(24)} ${String(g.turns).padStart(4)} turns  errors ${String(g.errors).padStart(2)}  miss ${fmtTok(g.usage.input).padStart(6)}  out ${fmtTok(g.usage.output).padStart(6)}  ${fmtUsd(g.cost)}`);
	}

	console.log("\n[7] Cache miss root causes");
	for (const [k, label] of [
		["ttlExpired", "TTL expired (>5m)"],
		["stewardReanchor", "Steward context re-anchor"],
		["postCompression", "rewrite after Bili/Pi compaction"],
		["coldStart", "cold start first request"],
		["other", "other misses"],
	]) {
		const b = cacheHealth.causes[k];
		console.log(`  ${label.padEnd(20)} ${String(b.count).padStart(4)} calls  miss ${fmtTok(b.missedTokens).padStart(7)}  cw ${fmtTok(b.cacheWriteTokens).padStart(7)}  ${fmtUsd(b.cost)}`);
	}
	if (!caliber.reanchorDerived) {
		console.log("  stewardReanchor shows 0 here: it is recorded only by instrumented analysis traces, never by offline session logs.");
	}

	if (topTurns.length > 0) {
		console.log(`\n[8] Most expensive turns ${topN}`);
		for (const t of topTurns) {
			const tools = t.action?.toolCalls?.map((c) => c.name).join(",") || `text:${t.action?.textChars ?? 0}`;
			console.log(
				`  ${new Date(t.ts).toISOString()}  ${t.agent.codename}(${t.agent.name})  trig=${t.trigger?.kind ?? "-"}  tools=[${tools}]  out=${fmtTok(t.usage.output)}  cw=${fmtTok(t.usage.cacheWrite)}  ${fmtUsd(t.usage.cost)}`,
			);
		}
	}
}

function main() {
	const opts = parseCliArgs(process.argv.slice(2));
	if (opts.help) {
		usageHelp();
		process.exit(0);
	}

	let records = [];
	let sourceLabel = "";
	if (opts.sessions || opts.sessionsDefault) {
		const teamRoot = resolveTeamRoot(opts.cwd, opts.team);
		const membersDir = join(teamRoot, "members");
		const target = opts.sessions ?? (existsSync(membersDir) ? membersDir : join(teamRoot, "sessions"));
		const res = readOfflineSessions(target, opts.cwd, opts.team);
		records = res.records;
		sourceLabel = `sessions:${target} (${res.files.length} files)`;
	} else {
		const target = opts.file ?? resolveDefaultTraceFile(opts.cwd, opts.team);
		records = readTraceRecords(target);
		sourceLabel = `trace:${target}`;
	}

	const summary = summarize(records, opts.top, { offline: Boolean(opts.sessions || opts.sessionsDefault) });
	if (opts.json) {
		console.log(JSON.stringify({ source: sourceLabel, summary }, null, 2));
		return;
	}
	printHumanReport(sourceLabel, summary, opts.top);
}

try {
	main();
} catch (error) {
	// Clean rejection (e.g. an invalid/traversing --team): report the reason without a stack trace and exit non-zero.
	process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
	process.exitCode = 1;
}
