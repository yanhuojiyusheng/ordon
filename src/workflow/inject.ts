/**
 * boss 侧的状态块（仿 pi-goal-x 的 `context_with_system` + `LiveTailRetention`）。
 *
 * 三个原则，都是为了「不要每个请求都塞一份新的」：
 *
 * 1. **一块、一个位置、一个 run 内冻结**（见 `retention.ts`）。
 *    run 开始时按当时的状态算出块，之后每个请求都在同一位置重放同一份文本——
 *    这样每个请求都是上一个请求的**字面前缀延展**，隐式 prompt cache 能一路命中。
 * 2. **状态真变了才重锚**：成员开始/结束干活、工具跑完、boss 亲自动手、卡死告警。
 *    同一轮工具调用里 boss 连读 20 个文件，块一个字都不变。
 * 3. **没事就不注入**：不在模式里、任务已收尾、没有成员也没有可提醒的事 → 完全不注入。
 *
 * 内容形状参考 pi-goal-x 的 `[PI GOAL …]`：头部写「这是什么」，正文按
 * `[RULES]` / `[TEAM]` / `[BOARD]` / `[NOW]` 分段，用户内容一律 XML 包裹并转义。
 *
 * 这是纯函数模块：输入状态，输出文本，方便单测。
 */

import type { Member, MemberStatus, Team } from "../team/types.js";
import { safeStatusNote } from "./status.js";

/** 块里显示的团队快照。 */
export interface InjectInput {
	task?: string;
	/** 在飞的活：taskId → 派给它的原文，用来在 TEAM 行里标「手上是哪条活」。 */
	tasks?: Map<string, string>;
	team: Team;
	statuses: MemberStatus[];
	board?: string;
	/**
	 * boss 上一轮是否亲自动手改过文件。
	 *
	 * 只用于报告计数，**不进注入块**：这类提醒挂一次就永远在，模型很快就会学会忽略它，
	 * 反而白占 NOW 段。
	 */
	selfEdit?: { tool: string; path?: string };
	/** 是否已经出过编制计划（首轮为 false）。 */
	planned?: boolean;
	/** 用户取消了当前任务的编制。 */
	cancelled?: boolean;
	/**
	 * 已确认的计划片段（只有 boss 看得到）。
	 *
	 * 计划是「谁干什么、按什么步骤」的内部账本：成员按 talk 派给它的那段话干活，
	 * 不该被 boss 的全局计划绑死，所以这一段只进 boss 的注入块。
	 */
	plan?: string;
	/** 是否已经收尾（boss 调了 finish）。 */
	finished?: boolean;
	/** 卡死告警（来自 StatusTracker）。 */
	stalls?: string[];
	/**
	 * 首批雇佣申请的状态。
	 *
	 * `pending` = 已提交、等用户批准：这时只许调研与修订计划，不许实施；
	 * `rejected` = 用户拒了：连申请都没有，得先改计划再重交。
	 */
	approval?: "pending" | "rejected";
	/** 待批准申请的名单（一句话，已按代号渲染）。 */
	approvalWho?: string;
}

/** 块 + 它属于哪个 scope（scope 变就重锚）。 */
export interface StewardState {
	state: string;
	scope: string;
	reanchor?: boolean;
	/**
	 * 钉在对话最前面（系统提示之后），而不是每次追到尾部。
	 *
	 * 追尾的后果就是用户抱怨的「请求里还有大量 [STEWARD ACTIVE …]」：每个请求都在
	 * 历史中段多出一份块。钉到头部后整个对话只有一条状态，run 内重放同一份文本。
	 */
	pinned?: boolean;
}

/** 一段 XML 包裹的载荷，防止用户内容把标签提前闭合。 */
export function escapePromptPayload(text: string): string {
	return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** 黑板注入上限：超出就截断并让 boss 自己去读文件。 */
export const BOARD_MAX_CHARS = 800;
/** 成员状态块里单条任务正文上限：超长时落盘到 `.pi/steward/tasks/<taskId>.md` 并指路。 */
export const MEMBER_TASK_MAX_CHARS = 2400;
/** 成员状态块里个人笔记上限。 */
export const MEMBER_NOTES_MAX_CHARS = 1200;
/** 每条活在 TEAM 行里只留一句话，够 boss 对上号就行。 */
const TASK_LINE_MAX = 48;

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
	return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat;
}

/**
 * 成员一行：谁、干什么、现在什么状态、手上是哪条活。
 *
 * 带上 taskId 是为了让 boss 把 `[reply from 阿岩] (task …)` 对上「这是哪条活的答复」，
 * 不用回翻对话或翻报告文件。
 */
function memberLine(status: MemberStatus, member: Member | undefined, tasks: Map<string, string>): string {
	const who = member ? `${member.codename}(${member.name})` : status.name;
	const where = member ? `${member.role}/${member.department || "boss 直属"}` : "?";
	// 注入块里只给工具名（报告 M13）：参数可能是密钥/用户内容，而这段每轮都进模型。
	const doing = status.currentToolName ? ` · 正在 ${status.currentToolName}` : "";
	const summary = safeStatusNote(status.note);
	const note = summary ? ` · ${summary}` : "";
	const text = status.taskId ? tasks.get(status.taskId) : undefined;
	const job = status.taskId ? ` · ${status.taskId}${text ? `(${oneLine(text)})` : ""}` : "";
	return `- ${who} · ${where} · ${status.state}${doing}${job}${note}`;
}

/** 有活的成员（running 或 stuck）优先排前面，其余按名字。 */
function orderStatuses(statuses: MemberStatus[]): MemberStatus[] {
	const weight = (s: MemberStatus): number => (s.state === "running" ? 0 : s.state === "stuck" ? 1 : s.state === "dead" ? 2 : 3);
	return [...statuses].sort((a, b) => weight(a) - weight(b) || a.name.localeCompare(b.name));
}

/**
 * 拼出这一轮的状态块；返回 undefined 表示「这一轮没什么好说的，别注入」。
 *
 * 形状：
 * ```
 * [STEWARD ACTIVE team=N running=M planned=yes/no]
 * <objective>…</objective>
 * [TEAM]
 * - 阿岩(yan) · reviewer/docs · running · 正在 bash · t-2026…(核对 README 的错字)
 * [BOARD]
 * <board>…</board>
 * [NOW]
 * 按已确认的计划执行，完成并验收后调用 finish。
 * ```
 */
export function buildStewardState(input: InjectInput): StewardState | undefined {
	const { team, statuses } = input;
	const members = Object.values(team.members);
	const running = statuses.filter((s) => s.state === "running").length;
	const stalled = (input.stalls ?? []).filter(Boolean);
	// 收尾之后只剩「确认收尾」这一句，不再催活。
	if (input.finished) {
		return {
			state: `[STEWARD WRAPPING UP]\n这件事已经收尾。只有用户提出新要求时再动。`,
			scope: "finished",
		};
	}

	const next: string[] = [];
	if (input.cancelled) {
		next.push("当前计划已取消。继续保持只读；要重启任务，先用 propose_plan 交新草案并等用户确认。");
	} else if (!input.planned) {
		next.push(
			"草案期：hire / create_task 被拦着，write / edit 也被拦。bash 还能用：命令一律套进只读沙箱跑（git log / rg / ls / pnpm typecheck 照常出结果，但写不动文件）。先把情况和资料摸清（先调研），然后出编制计划——要谁、各干什么、分几步、怎么验收——调 propose_plan 交上去等用户确认。",
		);
	}
	if (!input.cancelled && members.length === 0) {
		if (input.approval === "pending") {
			next.push(
				`首批雇佣申请已提交，正在等用户批准（${input.approvalWho ?? "见申请文件"}）。批准之前：只做只读调研，可以修订并重交计划；不要实施计划、不要派活、不要调 finish。用户在审批框同意、成员入册后，你就可以亲自执行计划里的任何环节。`,
			);
		} else if (input.approval === "rejected") {
			next.push(
				"首批雇佣申请被用户拒了，团队仍为空。问清用户不满意的地方，改编制计划后重新 propose_plan 并 hire 提交新申请——不要绕过审批自己开工。",
			);
		} else if (input.planned && input.task) {
			next.push("计划已确认，团队仍为空。若计划缺少拟聘成员，先补全编制并重新提交确认。按已确认的计划调用 hire 走首次雇佣审批，成员入册后再实施。");
		} else if (!input.planned && input.task) {
			next.push("团队为空：把首批拟聘成员和各自职责写入编制计划，等用户确认后再申请组队。");
		}
	} else if (!input.cancelled && input.planned && running === 0) {
		next.push("按已确认的计划亲自执行或用 create_task 派活，验收结单（finish_task）后调用 finish。");
	}
	for (const stall of stalled) next.push(stall);
	// 没有任何要说的事：不注入，省下这一份的体积与缓存破坏。
	if (next.length === 0 && members.length === 0 && !input.task) return undefined;

	const lines: string[] = [];
	// 任务只写在 <objective> 里：头行再抄一遍纯属重复（长任务名还会把头行撑爆）。
	const flags = [`team=${members.length}`, `running=${running}`, `planned=${input.planned ? "yes" : "no"}`];
	lines.push(`[STEWARD ACTIVE ${flags.join(" ")}]`);

	if (input.task) lines.push(`<objective>\n${escapePromptPayload(input.task)}\n</objective>`);

	if (members.length > 0) {
		const byStatus = new Map(statuses.map((s) => [s.name, s]));
		const rows = orderStatuses(
			members.map((m) => byStatus.get(m.name) ?? ({ name: m.name, state: "idle", lastEventAt: 0 } satisfies MemberStatus)),
		).map((s) => memberLine(s, team.members[s.name], input.tasks ?? new Map()));
		lines.push(`[TEAM]\n${rows.join("\n")}`);
	}

	const plan = (input.plan ?? "").trim();
	if (plan) lines.push(plan);

	const board = (input.board ?? "").trim();
	// 任务文本原样取：它在 `<objective>` 里原样出现，换了任务块就该重锚。
	const taskText = (input.task ?? "").trim();
	if (board) {
		// 黑板是用户手写的自由文本，可能很长：截断并把「完整版在哪个文件」写清楚，
		// boss 需要细节时自己 read，而不是每次重锚都带一份全文。
		const cut = board.length > BOARD_MAX_CHARS;
		const shown = cut ? `${board.slice(0, BOARD_MAX_CHARS)}…` : board;
		const hint = cut ? `\n（已截断，完整内容在 .pi/steward/board.md）` : "";
		lines.push(`[BOARD]\n<board>\n${escapePromptPayload(shown)}${hint}\n</board>`);
	}

	if (next.length > 0) lines.push(`[NOW]\n${next.join("\n")}`);

	// scope 只包含会影响 boss 决策的粗粒度状态：瞬态 currentToolName 留给新 run 锚定时展示，
	// 但不纳入 scope，避免后台成员每次切换工具都打断 boss 的 prompt cache 前缀。
	const scope = [
		input.cancelled ? "cancelled" : input.planned ? "plan" : "noplan",
		stalled.length > 0 ? `stall:${stalled.length}` : "",
		members.map((m) => `${m.name}:${m.role}`).join(","),
		statuses.map((s) => `${s.name}:${s.state}:${s.taskId ?? ""}:${safeStatusNote(s.note) ?? ""}`).join(","),
		// 黑板按**内容**取指纹，不能只比长度：等长的编辑（改个名字、换个人派活）
		// 长度不变，于是 boss 明明改了板、模型看到的还是旧板。
		shortHash(board),
		shortHash(taskText),
		shortHash(plan),
		input.approval ?? "-",
	].join("|");

	// 采用尾部锚定（非 pinned）：run 开始时锚在当前历史尾部并在 run 内冻结，
	// 避免把可变状态塞在 index 1 导致整段对话历史的前缀缓存每次状态更新全量失效。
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
 * （boss 本身始终单独列在 `[TEAM]` 首行。）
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

function formatVisiblePeer(m: Member, selfName: string, byStatus: Map<string, MemberStatus>): string {
	const st = byStatus.get(m.name);
	const state = st?.state ?? "idle";
	const selfTag = m.name === selfName ? " (你)" : "";
	const deptTag = m.department ? `/${m.department}` : "/boss直属";
	const job = st?.taskId ? ` · ${st.taskId}` : "";
	return `- ${m.codename}(${m.name})${selfTag} · ${m.role}${deptTag} · ${state}${job}`;
}

/**
 * 拼出非 boss 成员的 `[STEWARD ACTIVE]` 动态状态块。
 *
 * 与 boss 共用 `LiveContext`：整个上下文里永远只留 1 份，新增/结单/改 board 时删老块并在最新位置重锚。
 */
export function buildMemberState(input: MemberInjectInput): StewardState {
	const { member, team, statuses, tasks } = input;
	const dept = (member.department ?? "").trim();
	const byStatus = new Map(statuses.map((s) => [s.name, s]));
	const activeCount = tasks.filter((t) => t.state === "active" || t.state === "pending_review").length;

	const lines: string[] = [];
	lines.push(`[STEWARD ACTIVE role=${member.role} dept=${dept || "boss直属"} tasks=${activeCount}]`);

	const board = (input.board ?? "").trim();
	if (board) {
		const cut = board.length > BOARD_MAX_CHARS;
		const shown = cut ? `${board.slice(0, BOARD_MAX_CHARS)}…` : board;
		const hint = cut ? `\n（已截断，完整内容在 .pi/steward/board.md）` : "";
		lines.push(`[BOARD]\n<board>\n${escapePromptPayload(shown)}${hint}\n</board>`);
	}

	const { peers, otherManagers } = visibleTeamMembersFor(member, team);
	const teamLines: string[] = [`- boss · ${input.bossState ?? "idle"}`];
	for (const p of peers) teamLines.push(formatVisiblePeer(p, member.name, byStatus));
	if (otherManagers.length > 0) {
		teamLines.push("其他部门部长：");
		for (const mgr of otherManagers) teamLines.push(formatVisiblePeer(mgr, member.name, byStatus));
	}
	lines.push(`[TEAM]\n${teamLines.join("\n")}`);

	const notes = (input.notes ?? "").trim();
	if (notes) {
		const cut = notes.length > MEMBER_NOTES_MAX_CHARS;
		const shown = cut ? `${notes.slice(0, MEMBER_NOTES_MAX_CHARS)}…` : notes;
		const hint = cut ? `\n（已截断，完整笔记见 .pi/steward/notes/${member.name}.md）` : "";
		lines.push(`[NOTES]\n<notes>\n${escapePromptPayload(shown)}${hint}\n</notes>`);
	}

	const facts = (input.facts ?? "").trim();
	if (facts) {
		lines.push(`[FACTS]\n${facts}`);
	}

	if (tasks.length === 0) {
		lines.push("[TASKS]\n暂时无任务，可保持空闲（idle）。");
	} else {
		const taskBlocks = tasks.map((task) => {
			const body = task.text.trim();
			const cut = body.length > MEMBER_TASK_MAX_CHARS;
			const shown = cut ? `${body.slice(0, MEMBER_TASK_MAX_CHARS)}…` : body;
			const hint = cut && task.taskFile ? `\n（已截断，完整任务见 ${task.taskFile}）` : "";
			const wt = task.worktreeBranch ? ` · worktree=${task.worktreeBranch}` : "";
			return `### ${task.taskId} [${task.state}] from=${task.assignerLabel}${wt}\n<task>\n${escapePromptPayload(shown)}${hint}\n</task>`;
		});
		lines.push(`[TASKS]\n${taskBlocks.join("\n\n")}`);
	}

	const visibleAll = [...peers, ...otherManagers];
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
