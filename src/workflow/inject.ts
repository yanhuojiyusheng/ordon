/**
 * boss 与成员侧的动态 `[STEWARD ACTIVE]` 状态块（对标 pi-goal-x compact-v2）。
 *
 * 设计原则：
 * 1. **统一 `[SECTION]` 段落**：全程只用方括号头分段，不用 XML 双标签，省 token 且视觉一致。
 * 2. **有界游标 + 按需拉取**：计划步骤与成员任务都只展开 Current + Next，其余折叠并提示 `get_task()` / `board()`。
 * 3. **一块、一个位置、一个 run 内冻结**（见 `retention.ts`），粗粒度 scope 变化才重锚，保住 prompt cache。
 * 4. **没事就不注入**：不在模式里、没有成员也没有可提醒的事 → 返回 undefined。
 */

import type { Member, MemberStatus, Team } from "../team/types.js";
import type { DraftPhase } from "./plan.js";
import { safeStatusNote } from "./status.js";

/** 块里显示的团队快照。 */
export interface InjectInput {
	task?: string;
	/** 在飞的活：taskId → 派给它的原文，用来在 TEAM 行里标「手上是哪条活」。 */
	tasks?: Map<string, string>;
	/** 每个成员名下已交卷待验收的任务编号（memberName -> taskIds）。 */
	pendingReview?: ReadonlyMap<string, readonly string[]>;
	team: Team;
	statuses: MemberStatus[];
	board?: string;
	/** boss 上一轮是否亲自动手改过文件（只用于报告计数，不进注入块）。 */
	selfEdit?: { tool: string; path?: string };
	/** 是否已经出过编制计划（首轮为 false）。 */
	planned?: boolean;
	/**
	 * 真实的计划阶段（来自 PlanState.phase）。
	 *
	 * `planned` 只是个布尔，idle（无参 /steward 清空后的常态）与 drafting 都是 false，
	 * 用它在 [NOW] 里推断「草案期」会把 idle 也说成「被拦」。所以提示要看阶段，不看布尔。
	 * 缺省时沿用旧行为（兼容不走运行时的直接调用点）。
	 */
	phase?: DraftPhase;
	/** 用户取消了当前任务的编制。 */
	cancelled?: boolean;
	/** 精简后的计划游标段（`planContext` 输出，纯 `[TASKS ...]`，只有 boss 看得到）。 */
	plan?: string;
	/** 是否已经收尾（boss 调了 finish）。 */
	finished?: boolean;
	/** 卡死告警（来自 StatusTracker）。 */
	stalls?: string[];
	/** 首批雇佣申请的状态。 */
	approval?: "pending" | "rejected";
	/** 待批准申请的名单（一句话，已按代号渲染）。 */
	approvalWho?: string;
}

/** 块 + 它属于哪个 scope（scope 变就重锚）。 */
export interface StewardState {
	state: string;
	scope: string;
	reanchor?: boolean;
	pinned?: boolean;
}

/** 兼容旧调用点：XML 尖括号转义。 */
export function escapePromptPayload(text: string): string {
	return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * 纯 `[SECTION]` 载荷防逃逸：把行首以 `[` 开头或 XML 闭合标签行缩进，
 * 防止自由文本伪造顶层 `[NOW]` / `[TASKS]` / `[TEAM]` 分段，同时保留代码里的 `<T>` / `a > b`。
 */
export function sanitizeSectionPayload(text: string): string {
	return text
		.replace(/\r\n/g, "\n")
		.split("\n")
		.map((line) => (/^\s*(?:\[|<\/[A-Za-z])/.test(line) ? `  ${line}` : line))
		.join("\n");
}

/** 目标文本内联上限。 */
export const GOAL_MAX_CHARS = 300;
/** 黑板注入上限：超出按行边界截断并指路 `board()` / `read .pi/steward/board.md`。 */
export const BOARD_MAX_CHARS = 600;
/** 成员状态块里当前任务正文上限：超长时落盘到 `.pi/steward/tasks/<taskId>.md` 并指路 `get_task`。 */
export const MEMBER_TASK_MAX_CHARS = 1200;
/** 成员状态块里个人笔记上限。 */
export const MEMBER_NOTES_MAX_CHARS = 800;
/** 每条活在 TEAM 行里只留一句话，够 boss 对上号就行。 */
const TASK_LINE_MAX = 48;
/** Next 排队任务单行摘要上限。 */
const NEXT_TASK_LINE_MAX = 120;

export type TaskLifecycleState = "active" | "queued" | "pending_review";

export interface MemberTaskEntry {
	taskId: string;
	assigner: string;
	assignerLabel: string;
	state: TaskLifecycleState;
	text: string;
	taskFile?: string;
	worktreeBranch?: string;
}

export interface MemberInjectInput {
	member: Member;
	team: Team;
	statuses: MemberStatus[];
	bossState?: string;
	board?: string;
	notes?: string;
	facts?: string;
	tasks: readonly MemberTaskEntry[];
	/** 强制删老块并在最新位置重锚（如刚收到新任务或刚结单）。 */
	reanchor?: boolean;
}

/** 一行文本压成一行并限长。 */
function oneLine(text: string, limit = TASK_LINE_MAX): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > limit ? `${flat.slice(0, Math.max(1, limit - 1))}…` : flat;
}

/** 按行边界截断多行文本（单行超长时才在行内截断），避免腰斩句子。 */
function truncateLines(text: string, maxChars: number): { text: string; truncated: boolean; totalChars: number } {
	const normalized = text.replace(/\r\n/g, "\n").trim();
	const totalChars = normalized.length;
	if (totalChars <= maxChars) return { text: normalized, truncated: false, totalChars };
	const lines = normalized.split("\n");
	const kept: string[] = [];
	let used = 0;
	for (const line of lines) {
		const nextLen = used + (kept.length > 0 ? 1 : 0) + line.length;
		if (nextLen <= maxChars) {
			kept.push(line);
			used = nextLen;
			continue;
		}
		if (kept.length === 0) {
			kept.push(`${line.slice(0, Math.max(1, maxChars - 1))}…`);
		}
		break;
	}
	return { text: kept.join("\n"), truncated: true, totalChars };
}

/** 找出同代号冲突集合：仅当多个成员同名时附加内部 name 消歧。 */
function duplicateCodenames(members: readonly Member[]): Set<string> {
	const seen = new Set<string>();
	const dups = new Set<string>();
	for (const m of members) {
		const key = m.codename.trim() || m.name;
		if (seen.has(key)) dups.add(key);
		else seen.add(key);
	}
	return dups;
}

function memberLabel(member: Member | undefined, fallbackName: string, dups: ReadonlySet<string>, selfName?: string): string {
	if (!member) return fallbackName;
	const code = member.codename.trim() || member.name;
	const parts: string[] = [];
	if (dups.has(code)) parts.push(member.name);
	parts.push(member.role);
	if (selfName && member.name === selfName) parts.push("你");
	return `${code}(${parts.join(",")})`;
}

/** 过滤空闲成员上无具体原因的陈旧 `last task failed` 残留，避免重启后满屏噪音。 */
function visibleNote(status: MemberStatus): string | undefined {
	const summary = safeStatusNote(status.note);
	if (!summary) return undefined;
	if (status.state === "idle" && summary === "last task failed") return undefined;
	return summary;
}

/** 有活或有异常的成员优先排前面，其余按名字。 */
function orderStatuses(statuses: MemberStatus[]): MemberStatus[] {
	const weight = (s: MemberStatus): number => (s.state === "running" ? 0 : s.state === "waiting" ? 1 : s.state === "stuck" ? 2 : s.state === "dead" ? 3 : 4);
	return [...statuses].sort((a, b) => weight(a) - weight(b) || a.name.localeCompare(b.name));
}

function formatBossTeam(
	team: Team,
	statuses: MemberStatus[],
	tasks: Map<string, string>,
	pendingReview: ReadonlyMap<string, readonly string[]> | undefined,
): string {
	const members = Object.values(team.members);
	const dups = duplicateCodenames(members);
	const byStatus = new Map(statuses.map((s) => [s.name, s]));
	const ordered = orderStatuses(
		members.map((m) => byStatus.get(m.name) ?? ({ name: m.name, state: "idle", lastEventAt: 0 } satisfies MemberStatus)),
	);

	const activeLines: string[] = [];
	const idleByDept = new Map<string, string[]>();

	for (const status of ordered) {
		const member = team.members[status.name];
		const dept = member?.department?.trim() || "直属";
		const reviews = pendingReview?.get(status.name) ?? [];
		const note = visibleNote(status);
		const needsDetail = status.state !== "idle" || Boolean(status.taskId) || reviews.length > 0 || Boolean(note);
		if (!needsDetail) {
			const list = idleByDept.get(dept) ?? [];
			list.push(memberLabel(member, status.name, dups));
			idleByDept.set(dept, list);
			continue;
		}
		const who = memberLabel(member, status.name, dups);
		const doing = status.currentToolName ? ` · 正在 ${status.currentToolName}` : "";
		const taskText = status.taskId ? tasks.get(status.taskId) : undefined;
		const job = status.taskId ? ` · ${status.taskId}${taskText ? `(${oneLine(taskText)})` : ""}` : "";
		const reviewPart = reviews.length > 0 ? ` · pending_review: ${reviews.join(", ")}` : "";
		const notePart = note ? ` · ${note}` : "";
		activeLines.push(`- ${who} · ${dept} · ${status.state}${doing}${job}${reviewPart}${notePart}`);
	}

	const idleLines: string[] = [];
	for (const [dept, names] of idleByDept) {
		idleLines.push(`${dept} idle: ${names.join(" ")}`);
	}
	return [...activeLines, ...idleLines].join("\n");
}

/**
 * 拼出这一轮的 boss 状态块；返回 undefined 表示「这一轮没什么好说的，别注入」。
 */
export function buildStewardState(input: InjectInput): StewardState | undefined {
	const { team, statuses } = input;
	const members = Object.values(team.members);
	const running = statuses.filter((s) => s.state === "running").length;
	const stalled = (input.stalls ?? []).filter(Boolean);
	const reviewCount = input.pendingReview
		? [...input.pendingReview.values()].reduce((sum, list) => sum + list.length, 0)
		: 0;

	if (input.finished) {
		return {
			state: "[STEWARD WRAPPING UP]\n这件事已经收尾。只有用户提出新要求时再动。",
			scope: "finished",
		};
	}

	const next: string[] = [];
	// 「草案期」的真值是阶段，不是 planned 布尔：idle 与 drafting 的 planned 都是 false。
	const drafting = input.phase === undefined ? !input.planned : input.phase === "drafting";
	if (input.cancelled) {
		next.push("当前计划已取消。继续保持只读；要重启任务，先用 propose_plan 交新草案并等用户确认。");
	} else if (drafting) {
		next.push(
			"草案期：hire / create_task 与 write / edit 被拦，bash 走只读沙箱。先调研摸清情况，再调 propose_plan 提交编制计划（要谁、各干什么、分几步、怎么验收）等用户确认。",
		);
	} else if (input.phase === "idle") {
		// idle 没有任何计划门禁：如实说「没有在跑的计划」，别写成「被拦」。
		next.push(
			"当前没有在跑的计划草案。已有工单继续处理；新任务先调研，再调 propose_plan 提交编制计划，等用户确认。",
		);
	}
	if (!input.cancelled && members.length === 0) {
		if (input.approval === "pending") {
			next.push(
				`首批雇佣申请已提交，正在等用户批准（${input.approvalWho ?? "见申请文件"}）。批准前仅做只读调研或修订计划，不要实施、派活或 finish。`,
			);
		} else if (input.approval === "rejected") {
			next.push("首批雇佣申请被用户拒了，团队仍为空。问清原因后改计划重交 propose_plan 并 hire，不要绕过审批开工。");
		} else if (input.planned && input.task) {
			next.push("计划已确认，团队仍为空。若计划缺少拟聘成员，先补全编制并重新提交确认。按已确认计划调用 hire 走首次雇佣审批，成员入册后再实施。");
		} else if (!input.planned && input.task) {
			next.push("团队为空：把首批拟聘成员和各自职责写入编制计划，等用户确认后再申请组队。");
		}
	} else if (!input.cancelled && input.planned && running === 0) {
		next.push("按已确认计划亲自执行或用 create_task 派活；结单或推进步骤调 finish_task，全部结单后调 finish。");
	}
	for (const stall of stalled) next.push(stall);
	if (next.length === 0 && members.length === 0 && !input.task) return undefined;

	const lines: string[] = [];
	const flags = [
		`team=${members.length}`,
		`running=${running}`,
		...(reviewCount > 0 ? [`review=${reviewCount}`] : []),
		`planned=${input.planned ? "yes" : "no"}`,
	];
	lines.push(`[STEWARD ACTIVE ${flags.join(" ")}]`);

	const taskText = (input.task ?? "").trim();
	if (taskText) {
		const goal = truncateLines(taskText, GOAL_MAX_CHARS);
		const goalHint = goal.truncated ? "\n… [已截断；完整目标：get_task()]" : "";
		lines.push(`[GOAL]\n${sanitizeSectionPayload(goal.text)}${goalHint}`);
	}

	if (members.length > 0) {
		lines.push(`[TEAM]\n${formatBossTeam(team, statuses, input.tasks ?? new Map(), input.pendingReview)}`);
	}

	const plan = (input.plan ?? "").trim();
	if (plan) lines.push(plan);

	const board = (input.board ?? "").trim();
	if (board) {
		const cut = truncateLines(board, BOARD_MAX_CHARS);
		const hint = cut.truncated ? `\n… [已截断，共 ${cut.totalChars} 字；完整内容：board() 或 read .pi/steward/board.md]` : "";
		lines.push(`[BOARD]\n${sanitizeSectionPayload(cut.text)}${hint}`);
	}

	if (next.length > 0) lines.push(`[NOW]\n${next.join("\n")}`);

	const reviewSig = input.pendingReview
		? [...input.pendingReview.entries()]
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([name, ids]) => `${name}:${ids.join(",")}`)
			.join(";")
		: "";
	const scope = [
		input.cancelled ? "cancelled" : input.planned ? "plan" : "noplan",
		stalled.length > 0 ? `stall:${stalled.length}` : "",
		members.map((m) => `${m.name}:${m.role}`).join(","),
		statuses.map((s) => `${s.name}:${s.state}:${s.taskId ?? ""}:${visibleNote(s) ?? ""}`).join(","),
		reviewSig,
		shortHash(board),
		shortHash(taskText),
		shortHash(plan),
		input.approval ?? "-",
	].join("|");

	return {
		state: lines.join("\n"),
		scope,
		...(stalled.length > 0 ? { reanchor: true } : {}),
	};
}

/** 32 位 FNV-1a 指纹：只用来判「内容有没有变」，不需要抗碰撞，也不引入 node:crypto。 */
function shortHash(text: string): string {
	let hashText = 0x811c9dc5;
	for (let i = 0; i < text.length; i += 1) {
		hashText ^= text.charCodeAt(i);
		hashText = Math.imul(hashText, 0x01000193);
	}
	return `${text.length}:${(hashText >>> 0).toString(16)}`;
}

/** 兼容旧调用点：只要块文本。 */
export function buildStewardContext(input: InjectInput): string {
	return buildStewardState(input)?.state ?? "";
}

/** 按成员角色与直属身份裁剪 `[TEAM]` 可见范围：
 * - 部长（manager）：本部门全员 + 其他所有部门的现任部长；
 * - 部门内普通成员：仅本部门全员（含本部门部长）；
 * - 直属 boss 成员（department === ""）：其他直属 boss 成员 + 所有部门的现任部长。
 */
export function visibleTeamMembersFor(member: Member, team: Team): {
	peers: Member[];
	otherManagers: Member[];
} {
	const dept = (member.department ?? "").trim();
	const all = Object.values(team.members);
	const currentManagers = new Set(
		team.departments.map((d) => d.manager).filter((name): name is string => Boolean(name && team.members[name])),
	);

	if (member.role === "manager" && dept) {
		const peers = all.filter((m) => (m.department ?? "").trim() === dept).sort((a, b) => a.name.localeCompare(b.name));
		const otherManagers = all
			.filter((m) => m.name !== member.name && currentManagers.has(m.name) && (m.department ?? "").trim() !== dept)
			.sort((a, b) => a.name.localeCompare(b.name));
		return { peers, otherManagers };
	}

	if (!dept) {
		const peers = all.filter((m) => !(m.department ?? "").trim()).sort((a, b) => a.name.localeCompare(b.name));
		const otherManagers = all
			.filter((m) => m.name !== member.name && currentManagers.has(m.name))
			.sort((a, b) => a.name.localeCompare(b.name));
		return { peers, otherManagers };
	}

	const peers = all.filter((m) => (m.department ?? "").trim() === dept).sort((a, b) => a.name.localeCompare(b.name));
	return { peers, otherManagers: [] };
}

function formatPeerInline(m: Member, selfName: string, dups: ReadonlySet<string>, byStatus: Map<string, MemberStatus>): string {
	const st = byStatus.get(m.name);
	const state = st?.state ?? "idle";
	const label = memberLabel(m, m.name, dups, selfName);
	const job = st?.taskId ? `·${st.taskId}` : "";
	return state === "idle" && !job ? label : `${label} ${state}${job}`;
}

function formatMemberTasks(tasks: readonly MemberTaskEntry[]): string {
	if (tasks.length === 0) {
		return "[TASKS]\n暂时无任务，可保持空闲（idle）。";
	}
	const active = tasks.filter((t) => t.state === "active");
	const queued = tasks.filter((t) => t.state === "queued");
	const review = tasks.filter((t) => t.state === "pending_review");

	const headerFlags = [
		`active=${active.length}`,
		...(queued.length > 0 ? [`queued=${queued.length}`] : []),
		...(review.length > 0 ? [`review=${review.length}`] : []),
	];
	const lines = [`[TASKS ${headerFlags.join(" ")}]`];

	const actionable = [...active, ...queued];
	const [current, next, ...restActionable] = actionable;

	if (current) {
		const wt = current.worktreeBranch ? ` worktree=${current.worktreeBranch}` : "";
		lines.push(`Current: ${current.taskId} [${current.state}] from=${current.assignerLabel}${wt}`);
		const body = truncateLines(current.text, MEMBER_TASK_MAX_CHARS);
		const indented = sanitizeSectionPayload(body.text)
			.split("\n")
			.map((line) => `  ${line}`)
			.join("\n");
		lines.push(indented);
		if (body.truncated) {
			const fileHint = current.taskFile ? ` 或 read ${current.taskFile}` : "";
			lines.push(`  … [已截断，共 ${body.totalChars} 字；完整正文：get_task({ taskId: "${current.taskId}" })${fileHint}]`);
		}
	}

	if (next) {
		lines.push(`Next: ${next.taskId} [${next.state}] from=${next.assignerLabel} · ${oneLine(next.text, NEXT_TASK_LINE_MAX)}`);
	}

	if (review.length > 0) {
		lines.push(`Pending review [pending_review]: ${review.map((t) => t.taskId).join(", ")} (awaiting finish_task)`);
	}

	if (restActionable.length > 0) {
		lines.push(`${restActionable.length} other tasks omitted. Full list/details: get_task()`);
	} else if (next || review.length > 0) {
		lines.push("Full task list/details: get_task()");
	}

	return lines.join("\n");
}

/**
 * 拼出非 boss 成员的 `[STEWARD ACTIVE]` 动态状态块（纯 `[SECTION]` + Current/Next 游标）。
 */
export function buildMemberState(input: MemberInjectInput): StewardState {
	const { member, team, statuses, tasks } = input;
	const dept = (member.department ?? "").trim();
	const byStatus = new Map(statuses.map((s) => [s.name, s]));
	const activeCount = tasks.filter((t) => t.state === "active").length;
	const reviewCount = tasks.filter((t) => t.state === "pending_review").length;

	const headerFlags = [
		`role=${member.role}`,
		`dept=${dept || "直属"}`,
		`tasks=${activeCount}`,
		...(reviewCount > 0 ? [`review=${reviewCount}`] : []),
	];
	const lines: string[] = [`[STEWARD ACTIVE ${headerFlags.join(" ")}]`];

	const { peers, otherManagers } = visibleTeamMembersFor(member, team);
	const visibleAll = [...peers, ...otherManagers];
	const dups = duplicateCodenames(visibleAll);
	const teamLines: string[] = [`boss: ${input.bossState ?? "idle"}`];
	if (peers.length > 0) {
		const groupLabel = dept || "直属";
		teamLines.push(`${groupLabel}: ${peers.map((p) => formatPeerInline(p, member.name, dups, byStatus)).join(" | ")}`);
	}
	if (otherManagers.length > 0) {
		teamLines.push(
			`其他部长: ${otherManagers.map((m) => `${formatPeerInline(m, member.name, dups, byStatus)}/${m.department}`).join(" | ")}`,
		);
	}
	lines.push(`[TEAM]\n${teamLines.join("\n")}`);

	const board = (input.board ?? "").trim();
	if (board) {
		const cut = truncateLines(board, BOARD_MAX_CHARS);
		const hint = cut.truncated ? `\n… [已截断，共 ${cut.totalChars} 字；完整内容：read .pi/steward/board.md]` : "";
		lines.push(`[BOARD]\n${sanitizeSectionPayload(cut.text)}${hint}`);
	}

	const notes = (input.notes ?? "").trim();
	if (notes) {
		const cut = truncateLines(notes, MEMBER_NOTES_MAX_CHARS);
		const hint = cut.truncated ? `\n… [已截断；完整笔记：read .pi/steward/notes/${member.name}.md]` : "";
		lines.push(`[NOTES]\n${sanitizeSectionPayload(cut.text)}${hint}`);
	}

	const facts = (input.facts ?? "").trim();
	if (facts) {
		lines.push(`[FACTS]\n${sanitizeSectionPayload(facts)}`);
	}

	lines.push(formatMemberTasks(tasks));

	const scope = [
		member.role,
		dept,
		input.bossState ?? "idle",
		visibleAll.map((m) => {
			const s = byStatus.get(m.name);
			return `${m.name}:${m.role}:${s?.state ?? "idle"}:${s?.taskId ?? ""}`;
		}).join(","),
		shortHash(board),
		shortHash(notes),
		shortHash(facts),
		tasks.map((t) => `${t.taskId}:${t.state}:${shortHash(t.text)}`).join(","),
	].join("|");

	return {
		state: lines.join("\n"),
		scope,
		...(input.reanchor ? { reanchor: true } : {}),
	};
}

/** 只有 boss 才需要看到 boss 版状态块（成员在 rack 侧注入 `buildMemberState`）。 */
export function shouldInject(inMode: boolean): boolean {
	return inMode;
}
