/**
 * boss 与成员侧的动态 `[STEWARD ACTIVE]` 状态块（对标 pi-goal-x compact-v2）。
 *
 * 设计原则：
 * 1. **统一 `[SECTION]` 段落**：全程只用方括号头分段，不用 XML 双标签，省 token 且视觉一致。
 * 2. **有界游标 + 按需拉取**：计划步骤与成员任务都只展开 Current + Next，其余折叠并提示 `get_task()` / `board()`。
 * 3. **一块、一个位置、一个 run 内冻结**（见 `retention.ts`），粗粒度 scope 变化才重锚，保住 prompt cache。
 * 4. **没事就不注入**：不在模式里、没有成员也没有可提醒的事 → 返回 undefined。
 */

import { notesFile, STEWARD_DIR, taskBodyHint, type StewardPaths } from "../project/paths.js";
import type { Member, MemberStatus, Team } from "../team/types.js";
import { extractTaskGoal } from "./brief.js";
import { clipText } from "./report.js";
import { planCounts, renderPlanTreeLines, type TaskPlanSnapshot } from "./task-plan.js";

/**
 * 状态块指路所需的团队路径子集。
 *
 * 命名团队的状态目录在 `.pi/steward/teams/<name>/` 下，成员又常在隔离 worktree 里开工：
 * 硬编码默认团队的 `.pi/steward/...` 会让 `read` 读到别的团队的黑板/笔记，或者干脆不存在。
 * 因此指路一律用当前团队派生的路径；调用点拿不到 `paths` 时才回退旧的默认团队文案。
 */
export type StatePaths = Pick<StewardPaths, "root" | "projectRoot" | "board" | "notes">;

/** 块里显示的团队快照。 */
export interface InjectInput {
	task?: string;
	/** 兼容保留字段：已不再渲染到 `[TEAM]`，实时在途工单按需由 `get_task()` 拉取。 */
	tasks?: Map<string, string>;
	/** 兼容保留字段：已不再渲染到 `[TEAM]`，待验收工单按需由 `get_task()` 拉取。 */
	pendingReview?: ReadonlyMap<string, readonly string[]>;
	team: Team;
	/** 兼容保留字段：实时忙闲与工具态不再进入注入块与 scope，避免频繁重锚破坏前缀缓存。 */
	statuses: MemberStatus[];
	/**
	 * 当前团队的状态目录布局：截断指路要用真实团队路径（命名团队在 `teams/<name>/` 下），
	 * 不再硬编码默认团队的 `.pi/steward/`。不传时回退默认团队的旧文案。
	 */
	paths?: StatePaths;
	board?: string;
	/** boss 上一轮是否亲自动手改过文件（只用于报告计数，不进注入块）。 */
	selfEdit?: { tool: string; path?: string };
	/** boss 自己名下未结单的根任务列表（`target === "boss"`）。 */
	bossTasks?: readonly MemberTaskEntry[];
	/** 是否已经收尾。 */
	finished?: boolean;
	/** 卡死告警（来自 StatusTracker）。 */
	stalls?: string[];
	/** 首批雇佣申请的状态。 */
	approval?: "pending" | "rejected";
	/** 待批准申请的名单（一句话，已按代号渲染）。 */
	approvalWho?: string;
	/** 团队当前是否通过 pause 暂停了在途工作。 */
	paused?: boolean;
	/** 已暂停的在途任务数。 */
	pausedTasks?: number;
	/** 已暂停的工作成员数。 */
	pausedMembers?: number;
	/** 可选的暂停原因。 */
	pausedReason?: string;
}

/** 块 + 它属于哪个 scope（`scope` 变立刻重锚，`lazyScope` 变走搭便车与 33 轮兜底）。 */
export interface StewardState {
	state: string;
	scope: string;
	lazyScope?: string;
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
/** 黑板注入上限：超出按行边界截断并指路 `board()` / 当前团队的真实 `board.md`。 */
export const BOARD_MAX_CHARS = 600;
/** 成员状态块里当前任务正文上限：超长时落盘到当前团队的 `tasks/<taskId>.md` 并指路 `get_task`。 */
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
	/** 个人执行计划快照（不参与 scope 计算，仅在重锚时顺带注入未完结步骤）。 */
	plan?: TaskPlanSnapshot;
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
	/** 当前团队状态目录布局：黑板/笔记/长任务正文的截断指路按它派生（不传时回退默认团队文案）。 */
	paths?: StatePaths;
	/** 强制删老块并在最新位置重锚（如刚收到新任务或刚结单）。 */
	reanchor?: boolean;
}

/** 一行文本压成一行并限长。 */
function oneLine(text: string, limit = TASK_LINE_MAX): string {
	return clipText(text.replace(/\s+/g, " ").trim(), limit);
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
			kept.push(clipText(line, maxChars));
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

/**
 * 渲染 boss 侧的稳定编制表 `[TEAM]`（纯花名册，按部门固定排序）。
 *
 * 不放实时忙闲（`running`/`waiting`/`idle`）、当前工具（`正在 bash`）、在途工单与摘要：
 * 高频实况放进常驻注入块会导致每轮重锚击穿 GPT/OpenAI 前缀缓存；实时进展由对话流中的
 * `create_task` / `report` 消息与按需调用的 `get_task()` 承载。
 */
function formatBossTeam(team: Team): string {
	const members = Object.values(team.members);
	const dups = duplicateCodenames(members);
	const byDept = new Map<string, Member[]>();
	for (const member of members) {
		const dept = member.department?.trim() || "直属";
		const list = byDept.get(dept) ?? [];
		list.push(member);
		byDept.set(dept, list);
	}
	const depts = [...byDept.keys()].sort((a, b) => {
		if (a === "直属") return -1;
		if (b === "直属") return 1;
		return a.localeCompare(b);
	});
	const lines: string[] = [];
	for (const dept of depts) {
		const group = (byDept.get(dept) ?? []).sort((a, b) => {
			const rankA = a.role === "manager" ? 0 : 1;
			const rankB = b.role === "manager" ? 0 : 1;
			return rankA - rankB || a.name.localeCompare(b.name);
		});
		lines.push(`${dept}: ${group.map((m) => memberLabel(m, m.name, dups)).join(" · ")}`);
	}
	return lines.join("\n");
}

/**
 * 拼出这一轮的 boss 状态块；返回 undefined 表示「这一轮没什么好说的，别注入」。
 */
export function buildStewardState(input: InjectInput): StewardState | undefined {
	const { team } = input;
	const members = Object.values(team.members);
	const stalled = (input.stalls ?? []).filter(Boolean);
	const bossTasks = input.bossTasks ?? [];
	const taskText = (input.task ?? "").trim();

	// 强一致 scope：仅空团队首建切换（0 ↔ N）、审批状态切换与卡死告警会立刻重锚；
	// 收尾终态（finished）与其余由 Boss 自身工具触发的变更一样归入 lazyScope，
	// 避免 Boss 调完 finish_task 吐最后一句交付总结时击穿整段对话缓存。
	const scope = [
		members.length === 0 ? "empty" : "has-team",
		stalled.length > 0 ? `stall:${stalled.length}` : "",
		input.approval ?? "-",
	].join("|");

	if (input.finished && bossTasks.length === 0) {
		return {
			state: "[STEWARD WRAPPING UP]\n当前根任务已结单收尾。只有用户提出新需求时再建立新任务。",
			scope,
			lazyScope: "finished",
		};
	}

	const next: string[] = [];
	if (members.length === 0) {
		if (input.approval === "pending") {
			next.push(
				`首批雇佣申请已提交，正在等用户批准（${input.approvalWho ?? "见申请文件"}）。批准前仅做只读调研或用 plan 梳理步骤，不要直接改文件、不要给成员派活、也不要提前结单根任务。`,
			);
		} else if (input.approval === "rejected") {
			next.push("首批雇佣申请被用户拒了，团队仍为空。请与用户确认原因并调整名单后重新调用 hire，不要绕过审批直接改文件。");
		} else if (taskText || bossTasks.length > 0) {
			next.push(
				"团队当前为空（直接改文件与向成员派活已拦截，bash 走只读沙箱）：有实质需求请先调 create_task({ target: \"boss\", goal: \"...\" }) 建立根任务（预计 ≥3 步调 plan），再调 hire 提交首批雇佣申请等用户批准入册。",
			);
		}
	} else if (bossTasks.length > 0) {
		next.push(
			"优先通过 create_task 将实质性工作委派给团队（优先复用空闲成员，缺角色或可并行加速时主动调 hire 补员；需求调整用 update_task），预计 ≥3 步用 plan 维护步骤；查看全员实时忙闲与在途工单调 get_task()，子工单全部结清后调 finish_task 结掉自己的根任务。",
		);
	} else if (taskText || (input.tasks?.size ?? 0) > 0) {
		next.push(
			"若有实质需求请先调 create_task({ target: \"boss\", goal: \"...\" }) 建立根任务（预计 ≥3 步调 plan），优先通过 create_task 委派给团队执行（需求变化用 update_task），全部子工单验收结清后调 finish_task 结单。",
		);
	}
	for (const stall of stalled) next.push(stall);
	if (input.paused) {
		const detailParts: string[] = [];
		if (input.pausedMembers) detailParts.push(`${input.pausedMembers} 名工作成员`);
		if (input.pausedTasks) detailParts.push(`${input.pausedTasks} 条在途任务`);
		const detail = detailParts.length ? `（已保存 ${detailParts.join("、")} 的状态；空闲成员保持 idle）` : "（空闲成员保持 idle）";
		const reason = input.pausedReason?.trim() ? `，原因：${input.pausedReason.trim()}` : "";
		next.unshift(`团队工作已暂停${detail}${reason}。恢复前暂停派发新任务与 wait；需要继续时调用 resume 或输入 /steward resume。`);
	}
	if (next.length === 0 && members.length === 0 && !taskText && bossTasks.length === 0) return undefined;

	const lines: string[] = [];
	const activeBossCount = bossTasks.filter((t) => t.state === "active").length;
	const flags = [
		`team=${members.length}`,
		...(activeBossCount > 0 ? [`tasks=${activeBossCount}`] : []),
		...(input.paused ? ["paused=yes"] : []),
	];
	lines.push(`[STEWARD ACTIVE ${flags.join(" ")}]`);

	if (taskText && bossTasks.length === 0) {
		const goal = truncateLines(taskText, GOAL_MAX_CHARS);
		const goalHint = goal.truncated ? "\n… [已截断；完整目标：get_task()]" : "";
		lines.push(`[GOAL]\n${sanitizeSectionPayload(goal.text)}${goalHint}`);
	}

	if (members.length > 0) {
		lines.push(`[TEAM]\n${formatBossTeam(team)}`);
	}

	if (bossTasks.length > 0) {
		lines.push(formatMemberTasks(bossTasks, input.paths));
	}

	const board = (input.board ?? "").trim();
	if (board) {
		const cut = truncateLines(board, BOARD_MAX_CHARS);
		const hint = cut.truncated
			? `\n… [已截断，共 ${cut.totalChars} 字；完整内容：board() 或 read ${boardHintPath(input.paths)}]`
			: "";
		lines.push(`[BOARD]\n${sanitizeSectionPayload(cut.text)}${hint}`);
	}

	if (next.length > 0) lines.push(`[NOW]\n${next.join("\n")}`);

	const rosterSig = [...members]
		.sort((a, b) => a.name.localeCompare(b.name))
		.map((m) => `${m.name}:${m.codename}:${m.role}:${m.department ?? ""}`)
		.join(",");
	// 其余由 Boss 自身工具触发的编制/黑板/根任务/暂停/收尾终态变化（tool_result 已在上下文尾部）归入 lazyScope，
	// 走压缩/TTL 免费搭便车 + 33 轮兜底（plan 更新仍不进入任一 scope）。
	const lazyScope = [
		input.paused ? "paused" : "active",
		input.finished ? "finished" : "open",
		rosterSig,
		shortHash(board),
		bossTasks.length === 0 ? shortHash(taskText) : "",
		bossTasks.map((t) => `${t.taskId}:${t.state}:${shortHash(t.text)}`).join(","),
	].join("|");

	return {
		state: lines.join("\n"),
		scope,
		lazyScope,
		...(stalled.length > 0 ? { reanchor: true } : {}),
	};
}

function shortHash(text: string): string {
	let hashText = 0x811c9dc5;
	for (let i = 0; i < text.length; i += 1) {
		hashText ^= text.charCodeAt(i);
		hashText = Math.imul(hashText, 0x01000193);
	}
	return `${text.length}:${(hashText >>> 0).toString(16)}`;
}

/**
 * 截断后的「完整内容在哪」指路路径。
 *
 * 命名团队的状态目录在 `.pi/steward/teams/<name>/` 下，成员又常在隔离 worktree 里开工：
 * 硬编码默认团队的 `.pi/steward/...` 会让 `read` 读到别的团队的黑板/笔记，或者干脆不存在。
 * 有 `paths` 时一律给当前团队的真实绝对路径（worktree 里也可直接打开）；没有 `paths`
 * （纯文案拼装的调用点）才回退默认团队的旧相对路径。
 */
function boardHintPath(paths: StatePaths | undefined): string {
	return paths ? paths.board : `${STEWARD_DIR}/board.md`;
}

function notesHintPath(paths: StatePaths | undefined, memberName: string): string {
	return paths ? notesFile(paths, memberName) : `${STEWARD_DIR}/notes/${memberName}.md`;
}

function taskBodyHintPath(
	paths: StatePaths | undefined,
	taskId: string,
	recorded?: string,
): string | undefined {
	// 拿不到 `paths` 的纯文案调用点保留旧行为（账本原值）；有 `paths` 时只认本团队实际存在的正文，
	// 缺失一律不给 read 指路（`get_task` 仍然可用，绝不把 read 引到别的团队的同 ID 正文）。
	if (!paths) return recorded;
	return taskBodyHint(paths, taskId);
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

function formatPeerInline(m: Member, selfName: string, dups: ReadonlySet<string>): string {
	return memberLabel(m, m.name, dups, selfName);
}

function formatMemberTasks(tasks: readonly MemberTaskEntry[], paths?: StatePaths): string {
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
			const bodyPath = taskBodyHintPath(paths, current.taskId, current.taskFile);
			const fileHint = bodyPath ? ` 或 read ${bodyPath}` : "";
			lines.push(`  … [已截断，共 ${body.totalChars} 字；完整正文：get_task({ taskId: "${current.taskId}" })${fileHint}]`);
		}
		if (current.plan && current.plan.steps.length > 0) {
			const counts = planCounts(current.plan);
			if (counts.done < counts.total) {
				for (const pLine of renderPlanTreeLines(current.plan)) {
					lines.push(`  ${sanitizeSectionPayload(pLine)}`);
				}
			}
		}
	}

	if (next) {
		lines.push(`Next: ${next.taskId} [${next.state}] from=${next.assignerLabel} · ${oneLine(extractTaskGoal(next.text), NEXT_TASK_LINE_MAX)}`);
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
	const { member, team, tasks } = input;
	const dept = (member.department ?? "").trim();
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
	// 成员侧 `[TEAM]` 只保留稳定协作名单，不塞 boss 实时态与同事在途态，防止他人回合切换击穿本成员前缀缓存。
	const teamLines: string[] = ["总协调: boss"];
	if (peers.length > 0) {
		const groupLabel = dept || "直属";
		teamLines.push(`${groupLabel}: ${peers.map((p) => formatPeerInline(p, member.name, dups)).join(" · ")}`);
	}
	if (otherManagers.length > 0) {
		teamLines.push(
			`其他部长: ${otherManagers.map((m) => `${formatPeerInline(m, member.name, dups)}/${m.department}`).join(" · ")}`,
		);
	}
	lines.push(`[TEAM]\n${teamLines.join("\n")}`);

	const board = (input.board ?? "").trim();
	if (board) {
		const cut = truncateLines(board, BOARD_MAX_CHARS);
		const hint = cut.truncated
			? `\n… [已截断，共 ${cut.totalChars} 字；完整内容：read ${boardHintPath(input.paths)}]`
			: "";
		lines.push(`[BOARD]\n${sanitizeSectionPayload(cut.text)}${hint}`);
	}

	const notes = (input.notes ?? "").trim();
	if (notes) {
		const cut = truncateLines(notes, MEMBER_NOTES_MAX_CHARS);
		const hint = cut.truncated ? `\n… [已截断；完整笔记：read ${notesHintPath(input.paths, member.name)}]` : "";
		lines.push(`[NOTES]\n${sanitizeSectionPayload(cut.text)}${hint}`);
	}

	const facts = (input.facts ?? "").trim();
	if (facts) {
		lines.push(`[FACTS]\n${sanitizeSectionPayload(facts)}`);
	}

	lines.push(formatMemberTasks(tasks, input.paths));

	// 成员侧双层 scope：
	// - 强一致 scope：自身角色/部门、个人交接笔记、自身工单（新派活/update_task/结单）变化时立刻重锚；
	// - 慢变 lazyScope：同事名单（[TEAM]）与全局黑板（[BOARD]）变化走搭便车 + 33 轮兜底，避免 Boss 招人或写黑板把在途成员的缓存集体打穿；
	// - facts 与 plan 不进任一 scope，下次重锚时顺带刷新。
	const scope = [
		member.role,
		dept,
		shortHash(notes),
		tasks.map((t) => `${t.taskId}:${t.state}:${shortHash(t.text)}`).join(","),
	].join("|");
	const lazyScope = [
		visibleAll.map((m) => `${m.name}:${m.codename}:${m.role}:${m.department ?? ""}`).join(","),
		shortHash(board),
	].join("|");

	return {
		state: lines.join("\n"),
		scope,
		lazyScope,
		...(input.reanchor ? { reanchor: true } : {}),
	};
}

/** 只有 boss 才需要看到 boss 版状态块（成员在 rack 侧注入 `buildMemberState`）。 */
export function shouldInject(inMode: boolean): boolean {
	return inMode;
}
