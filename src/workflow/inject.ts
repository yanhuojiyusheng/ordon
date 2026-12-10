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
import {
	ancestorManagersOf,
	childDepartments,
	departmentBy,
	departmentOf,
	directReportsOf,
	membersOf,
	parentOf,
	siblingManagersOf,
} from "../team/department.js";
import type { Member, MemberStatus, Team } from "../team/types.js";
import { extractTaskGoal, REWORK_SECTION_MARKER } from "./brief.js";
import { INVISIBLE_CHARS } from "./runtime-types.js";
import { clipText } from "./report.js";
import { planCounts, renderPlanTreeLines, type TaskPlanSnapshot } from "./task-plan.js";

/**
 * 状态块指路所需的团队路径子集。
 *
 * 命名团队的状态目录在 `.pi/steward/teams/<name>/` 下，成员又常在隔离 worktree 里开工：
 * 硬编码默认团队的 `.pi/steward/...` 会让 `read` 读到别的团队的黑板/笔记，或者干脆不存在。
 * 因此指路一律用当前团队派生的路径；调用点拿不到 `paths` 时才回退旧的默认团队文案。
 */
export type StatePaths = Pick<StewardPaths, "root" | "projectRoot" | "board" | "notes"> & Partial<Pick<StewardPaths, "boards">>;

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
	/** 非 Boss 主体（如 manager 自主招人/离职/调部）引起的外部组织变更版本号，纳入 Boss 强一致 scope 立即重锚。 */
	externalRevision?: number;
	/** 任务账本当前读不出来（`TaskStore.readFault`）：任务区必须显式标注，不得当成空闲/零任务。 */
	tasksReadFault?: boolean;
	/** 本进程此前成功读过账本（`TaskStore.hasLoadedLedger`）：读坏且内存为空时用它区分「曾读到空」与冷启动。 */
	ledgerLoadedOnce?: boolean;
}

/** 块 + 它属于哪个 scope（`scope` 变立刻重锚，`lazyScope` 变走搭便车与 33 轮兜底）。 */
export interface StewardState {
	state: string;
	scope: string;
	lazyScope?: string;
	taskScopeBase?: string;
	taskScopeEntries?: Record<string, string>;
	reanchor?: boolean;
	pinned?: boolean;
}

/** 兼容旧调用点：XML 尖括号转义。 */
export function escapePromptPayload(text: string): string {
	return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * 行首「非可见空白 + 段落标记」判据：Unicode 空白（`\s`，含 NBSP / BOM / 全角空格）与
 * `runtime-types.ts` 的零宽集合共用同一字符集口径；命中后缩进两格，防止自由文本伪造顶层
 * `[SECTION]` / XML 闭合分段。
 */
const SECTION_HEAD_RE = new RegExp(`^[\\s${INVISIBLE_CHARS}]*(?:\\[|<\\/[A-Za-z])`);

/**
 * 纯 `[SECTION]` 载荷防逃逸：把行首以 `[` 开头或 XML 闭合标签行缩进，
 * 防止自由文本伪造顶层 `[NOW]` / `[TASKS]` / `[TEAM]` 分段，同时保留代码里的 `<T>` / `a > b`。
 */
export function sanitizeSectionPayload(text: string): string {
	return text
		.replace(/\r\n/g, "\n")
		.split("\n")
		.map((line) => (SECTION_HEAD_RE.test(line) ? `  ${line}` : line))
		.join("\n");
}

/** 目标文本内联上限。 */
export const GOAL_MAX_CHARS = 300;
/** 黑板注入上限：超出按行边界截断并指路 `board()` / 当前团队的真实 `board.md`。 */
export const BOARD_MAX_CHARS = 600;
/** 上一级看板缩略大纲上限（优先抽 Markdown 标题，无标题回退前 3 行）。 */
export const PARENT_BOARD_OUTLINE_MAX_CHARS = 160;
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
	/** ≤20 字简短任务标题（选填）。 */
	title?: string;
	/** 直属上级任务编号（仅暴露 1 层，防上下文膨胀）。 */
	parentTaskId?: string;
	/** 直属上级任务精简标题（≤20 字）。 */
	parentTitle?: string;
	/** 直属上级任务正文文件路径（仅超长已落盘时提供，便于成员按需只读）。 */
	parentTaskFile?: string;
	text: string;
	/** 最近一次 rework_task 打回返工要求（紧跟 Current 任务正文展示，防会话压缩后失忆）。 */
	lastReworkText?: string;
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
	/** 本级看板原文（直属 boss 成员为根看板；部门成员/部长为本部门看板）。 */
	board?: string;
	/** 本级看板文件路径（超长截断时用于 `read` 指路）。 */
	boardPath?: string;
	/** 上一级看板原文（一级部门对应根看板，二级子部门对应一级父部门看板）；注入时仅展示标题大纲。 */
	parentBoard?: string;
	/** 上一级看板展示标签（如 `根看板` / `上级「研发部」看板`）。 */
	parentBoardLabel?: string;
	/** 上一级看板文件路径（用于按需 `read` 完整内容）。 */
	parentBoardPath?: string;
	notes?: string;
	facts?: string;
	tasks: readonly MemberTaskEntry[];
	/** 当前团队状态目录布局：黑板/笔记/长任务正文的截断指路按它派生（不传时回退默认团队文案）。 */
	paths?: StatePaths;
	/** 强制删老块并在最新位置重锚（如刚收到新任务或刚结单）。 */
	reanchor?: boolean;
	/** 任务账本当前读不出来：任务区必须显式标注，不得当成空闲/零任务。 */
	tasksReadFault?: boolean;
	/** 本进程此前成功读过账本：读坏且内存为空时用它区分「曾读到空」与冷启动。 */
	ledgerLoadedOnce?: boolean;
}

/**
 * 抽取上一级看板的缩略大纲：
 * - 优先提取 Markdown 标题行（`#` / `##` / `###`，忽略代码块内 `#` 注释）；
 * - 若无标题，回退前 3 个非空行；
 * - 最终按行边界截断至 `maxChars`（默认 160 字）。
 */
export function summarizeBoardOutline(content: string, maxChars = PARENT_BOARD_OUTLINE_MAX_CHARS): string {
	const normalized = content.replace(/\r\n/g, "\n").trim();
	if (!normalized) return "";
	const rawLines = normalized.split("\n");
	const headings: string[] = [];
	const fallback: string[] = [];
	let inFence = false;
	for (const line of rawLines) {
		const trimmed = line.trim();
		if (/^(?:```|~~~)/.test(trimmed)) {
			inFence = !inFence;
			continue;
		}
		if (!trimmed) continue;
		if (fallback.length < 3) fallback.push(trimmed);
		if (inFence) continue;
		const match = /^(#{1,3})\s+(.+?)\s*#*$/.exec(trimmed);
		if (match) headings.push(`${match[1]} ${match[2]}`);
	}
	const source = headings.length > 0 ? headings.join("\n") : fallback.join("\n");
	if (!source) return "";
	const cut = truncateLines(source, maxChars);
	return cut.truncated ? `${cut.text}\n…` : cut.text;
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
	if (selfName && member.name === selfName) parts.push("you");
	return `${code}(${parts.join(",")})`;
}

export interface LeaderVisibility {
	/** 第一级（直属 · 优先派活）：本级未再分部成员 + 直属下级部门部长。 */
	direct: Member[];
	/** 第二级（下级编制 · 仅参考）：第一级各部长的直属下属（不含第三级孙部门底层员工）。 */
	secondTier: Array<{ department: string; members: Member[] }>;
	/** 全部两级内可见成员（去重）。 */
	allVisible: Member[];
}

function secondTierOfDept(team: Team, deptName: string): Member[] {
	const dept = departmentBy(team, deptName);
	if (!dept) return [];
	const ownStaff = membersOf(team, deptName).filter((m) => m.name !== dept.manager);
	const childManagers = childDepartments(team, deptName)
		.map((child) => {
			const lead = child.manager ? team.members[child.manager] : undefined;
			return lead && lead.role === "manager" && departmentOf(lead) === child.name ? lead : undefined;
		})
		.filter((m): m is Member => Boolean(m));
	const byName = new Map<string, Member>();
	for (const m of [...childManagers, ...ownStaff]) byName.set(m.name, m);
	return [...byName.values()].sort((a, b) => {
		const rankA = a.role === "manager" ? 0 : 1;
		const rankB = b.role === "manager" ? 0 : 1;
		return rankA - rankB || a.name.localeCompare(b.name);
	});
}

/**
 * 计算 boss 的向下两级可见编制：
 * - 第一级（直属）：未进部门直属成员 + 一级部门部长；
 * - 第二级（一级部下级）：每个一级部门的直属员工 + 该一级部下属二级子部门的部长；
 * - 第三级及以下（如二级子部门的普通员工）：对 boss 透明不可见。
 */
export function bossVisibleMembers(team: Team): LeaderVisibility {
	const direct = directReportsOf(team, "boss");
	const secondTier: Array<{ department: string; members: Member[] }> = [];
	const seen = new Set<string>(direct.map((m) => m.name));
	const allVisible: Member[] = [...direct];

	for (const l1 of childDepartments(team, undefined)) {
		const list = secondTierOfDept(team, l1.name);
		if (list.length === 0) continue;
		secondTier.push({ department: l1.name, members: list });
		for (const m of list) {
			if (!seen.has(m.name)) {
				seen.add(m.name);
				allVisible.push(m);
			}
		}
	}
	return { direct, secondTier, allVisible };
}

const ROLE_COUNT_ORDER = ["worker", "reviewer", "planner", "manager"];

function activeDepartmentLead(team: Team, deptName: string): Member | undefined {
	const dept = departmentBy(team, deptName);
	if (!dept?.manager) return undefined;
	const lead = team.members[dept.manager];
	return lead && lead.role === "manager" && departmentOf(lead) === dept.name ? lead : undefined;
}

/**
 * 渲染第二级部门编制行：
 * - 若该部门有在任部长，将普通成员折叠为角色人数统计（`worker×N · reviewer×M`），子部门仅列子部门名，不暴露个体代号以免诱发上级越级双头指挥；
 * - 若该部门部长空缺（上级成为临时代理直管人），自动展开具体成员代号以便直接接管。
 */
function formatSecondTierDepartmentLine(
	team: Team,
	tier: { department: string; members: Member[] },
	dups: ReadonlySet<string>,
	selfName?: string,
): string {
	const lead = activeDepartmentLead(team, tier.department);
	if (!lead) {
		const formatSub = (m: Member): string => {
			const base = memberLabel(m, m.name, dups, selfName);
			const dept = departmentOf(m);
			return dept && dept !== tier.department ? `${base}/${dept}` : base;
		};
		return `${tier.department} reports (manager vacancy, managed directly): ${tier.members.map(formatSub).join(" · ")}`;
	}
	const counts = new Map<string, number>();
	for (const m of tier.members) {
		if (departmentOf(m) !== tier.department) continue;
		counts.set(m.role, (counts.get(m.role) ?? 0) + 1);
	}
	const orderedRoles = [
		...ROLE_COUNT_ORDER.filter((r) => counts.has(r)),
		...[...counts.keys()].filter((r) => !ROLE_COUNT_ORDER.includes(r)).sort(),
	];
	const parts: string[] = orderedRoles.map((r) => `${r}×${counts.get(r)}`);
	const subDepts = childDepartments(team, tier.department).map((c) => c.name);
	if (subDepts.length > 0) {
		parts.push(`sub-departments: ${subDepts.join(", ")}`);
	}
	const leadName = lead.codename.trim() || lead.name;
	return `${tier.department} reports (coordinated by ${leadName}): ${parts.join(" · ")}`;
}

/**
 * 渲染 boss 侧的稳定编制表 `[TEAM]`（仅展示向下两级，显式突出「直属优先派活」）。
 *
 * 不放实时忙闲（`running`/`waiting`/`idle`）、当前工具（`正在 bash`）、在途工单与摘要：
 * 高频实况放进常驻注入块会导致每轮重锚击穿 GPT/OpenAI 前缀缓存；实时进展由对话流中的
 * `create_task` / `report` 消息与按需调用的 `get_task()` 承载。
 */
function formatBossTeam(team: Team): string {
	const { direct, secondTier, allVisible } = bossVisibleMembers(team);
	if (allVisible.length === 0) return "";
	const dups = duplicateCodenames(allVisible);
	const lines: string[] = [];
	if (direct.length > 0) {
		const directStaff = direct.filter((m) => !departmentOf(m));
		const l1Managers = direct.filter((m) => Boolean(departmentOf(m)));
		const priority = secondTier.length > 0 ? " (assign first)" : "";
		if (directStaff.length > 0) {
			lines.push(`Direct reports${priority}: ${directStaff.map((m) => memberLabel(m, m.name, dups)).join(" · ")}`);
		}
		if (l1Managers.length > 0) {
			lines.push(
				`Departments${priority}: ${l1Managers.map((m) => `${memberLabel(m, m.name, dups)}/${departmentOf(m)}`).join(" · ")}`,
			);
		}
	}
	for (const tier of secondTier) {
		lines.push(formatSecondTierDepartmentLine(team, tier, dups));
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

	const tasksFault = input.tasksReadFault === true;
	const ledgerLoadedOnce = input.ledgerLoadedOnce === true;
	const staleSnapshot = tasksFault && bossTasks.length > 0;

	// 强一致 scope：空团队首建切换（0 ↔ N）、审批状态切换、卡死告警及非 Boss 主体引发的组织变更会立刻重锚；
	// 收尾终态（finished）与其余由 Boss 自身工具触发的变更归入 lazyScope，保住前缀缓存。
	// 账本读坏同样进 scope：告警必须立刻出现在这一轮，不能等 lazy 兜底（修好后也会立刻退回正常块）。
	const scope = [
		members.length === 0 ? "empty" : "has-team",
		stalled.length > 0 ? `stall:${stalled.length}` : "",
		tasksFault ? "ledger:corrupt" : "ledger:ok",
		input.approval ?? "-",
		`ext=${input.externalRevision ?? 0}`,
	].join("|");

	if (!tasksFault && input.finished && bossTasks.length === 0) {
		return {
			state: "[STEWARD WRAPPING UP]\nThe current root task is settled and wrapped up. Create a new task only when the user raises a new requirement.",
			scope,
			lazyScope: "finished",
		};
	}

	const next: string[] = [];
	if (tasksFault) {
		next.unshift(
			staleSnapshot
				? "Task ledger is corrupt and the latest tasks cannot be read: the task section below is the last successfully read snapshot (possibly stale). Do not treat it as idle, zero tasks or settled before the ledger is fixed; cross-check with get_task afterwards."
				: ledgerLoadedOnce
					? "Task ledger is corrupt and the task list cannot be confirmed: the last successful read saw an empty ledger, but new tasks may exist since. Do not treat it as idle, zero tasks or settled before the ledger is fixed; cross-check with get_task afterwards."
					: "Task ledger is corrupt and no task can be read: do not claim idle or zero tasks; fix the task ledger (tasks.json under the task directory) first, then cross-check with get_task.",
		);
	}
	if (members.length === 0) {
		if (input.approval === "pending") {
			next.push(
				`First employment request submitted; awaiting user approval (${input.approvalWho ?? "see the request file"}). Before approval, only do read-only research or draft steps with plan; do not modify files, assign work to members, or settle the root task early.`,
			);
		} else if (input.approval === "rejected") {
			next.push("The first employment request was not approved; the team is still empty. Confirm the reason with the user, adjust the roster and call hire again; do not bypass approval to modify files.");
		} else if (taskText || bossTasks.length > 0) {
			next.push(
				"The team is currently empty (direct file edits and assigning work are blocked; bash runs in a read-only sandbox): for a substantive request, first call create_task({ target: \"boss\", goal: \"...\" }) to create the root task (call plan when ≥3 steps), then call hire to submit the first employment request and wait for user approval.",
			);
		}
	} else if (!tasksFault && bossTasks.length === 0 && (taskText || (input.tasks?.size ?? 0) > 0)) {
		next.push(
			"The team is ready but no root task exists yet: reply to chat directly; for a substantive request, first call create_task({ target: \"boss\", goal: \"...\" }) to create the root task (use update_task when requirements change), then delegate down the direct chain with create_task and settle with finish_task once all child tasks are accepted and closed.",
		);
	}
	for (const stall of stalled) next.push(stall);
	if (input.paused) {
		const detailParts: string[] = [];
		if (input.pausedMembers) detailParts.push(`${input.pausedMembers} working members`);
		if (input.pausedTasks) detailParts.push(`${input.pausedTasks} in-flight tasks`);
		const detail = detailParts.length ? ` (saved the state of ${detailParts.join(", ")}; idle members stay idle)` : " (idle members stay idle)";
		const reason = input.pausedReason?.trim() ? `, reason: ${input.pausedReason.trim()}` : "";
		next.unshift(`Team work is paused${detail}${reason}. New task assignment and wait are suspended until resume; call resume or type /steward resume to continue.`);
	}
	if (next.length === 0 && members.length === 0 && !taskText && bossTasks.length === 0) return undefined;

	const lines: string[] = [];
	const activeBossCount = bossTasks.filter((t) => t.state === "active").length;
	const flags = [
		`team=${members.length}`,
		...(tasksFault ? [] : activeBossCount > 0 ? [`tasks=${activeBossCount}`] : []),
		...(tasksFault ? ["ledger=corrupt"] : []),
		...(input.paused ? ["paused=yes"] : []),
	];
	lines.push(`[STEWARD ACTIVE ${flags.join(" ")}]`);

	if (taskText && bossTasks.length === 0) {
		const goal = truncateLines(taskText, GOAL_MAX_CHARS);
		const goalHint = goal.truncated ? "\n… [truncated; full goal: get_task()]" : "";
		lines.push(`[GOAL]\n${sanitizeSectionPayload(goal.text)}${goalHint}`);
	}

	if (members.length > 0) {
		lines.push(`[TEAM]\n${formatBossTeam(team)}`);
	}

	if (bossTasks.length > 0 || tasksFault) {
		lines.push(
			formatMemberTasks(bossTasks, input.paths, { fault: tasksFault, stale: staleSnapshot, loadedOnce: ledgerLoadedOnce }),
		);
	}

	const board = (input.board ?? "").trim();
	if (board) {
		const cut = truncateLines(board, BOARD_MAX_CHARS);
		const hint = cut.truncated
			? `\n… [truncated, ${cut.totalChars} chars total; full content: board() or read ${boardHintPath(input.paths)}]`
			: "";
		lines.push(`[BOARD]\n${sanitizeSectionPayload(cut.text)}${hint}`);
	}

	if (next.length > 0) lines.push(`[NOW]\n${next.join("\n")}`);

	const rosterSig = [...members]
		.sort((a, b) => a.name.localeCompare(b.name))
		.map((m) => `${m.name}:${m.codename}:${m.role}:${m.department ?? ""}:${parentOf(team, departmentOf(m)) ?? ""}`)
		.join(",");
	// 其余由 Boss 自身工具触发的编制/黑板/根任务/暂停/收尾终态变化（tool_result 已在上下文尾部）归入 lazyScope，
	// 走压缩/TTL 免费搭便车 + 33 轮兜底（plan 更新仍不进入任一 scope）。
	const bossSlots = taskRenderSlots(bossTasks);
	const lazyScope = [
		input.paused ? "paused" : "active",
		input.finished ? "finished" : "open",
		rosterSig,
		renderedSignature(board, BOARD_MAX_CHARS),
		// [GOAL] 的截断提示只写 `get_task()` 指路、不写字数：纯长度变化块里看不出来。
		bossTasks.length === 0 ? visibleBodySignature(taskText, GOAL_MAX_CHARS) : "",
		bossTasks.map((t) => `${t.taskId}:${t.state}:${renderedTaskSignature(t, bossSlots)}`).join(","),
	].join("|");

	return {
		state: lines.join("\n"),
		scope,
		lazyScope,
		...(stalled.length > 0 ? { reanchor: true } : {}),
	};
}

/**
 * 注入指纹口径：只对「真正渲染进块里的那部分」取指纹。
 *
 * `scope`/`lazyScope` 一漂移就立即重锚，而块本身只渲染截断后的前若干字（目标 300 / 黑板 600 /
 * 任务正文 1200 / 笔记 800）。指纹若取未截断全文，截断线之后的改动会让 scope 判定「强一致变更」
 * 而重锚——可块里一个字都没变（连「共 N 字」提示也不变），纯白丢一次前缀缓存。
 * 截断后的可见文本 + 截断提示里的总字数才是「块里看得见的东西」，指纹就只跟这两者走。
 */
function renderedSignature(text: string, maxChars: number): string {
	const cut = truncateLines(text, maxChars);
	return cut.truncated ? `${shortHash(cut.text)}#${cut.totalChars}` : shortHash(cut.text);
}

/**
 * 同 `renderedSignature`，但用于「提示只写『已截断』、不写字数」的块（`[GOAL]` / `[NOTES]` / `[最新返工要求]`）：
 * 指纹 = 可见截断正文 + 是否被截断这一布尔。跨过截断阈值时提示行会凭空多出一行——那是块里真看得见的变化，
 * 必须失效；两边都已截断时，截断线之后的总字数变化块里看不出来，一律忽略。
 */
function visibleBodySignature(text: string, maxChars: number): string {
	const cut = truncateLines(text, maxChars);
	return cut.truncated ? `${shortHash(cut.text)}#truncated` : shortHash(cut.text);
}

/**
 * `formatMemberTasks` 的逐条渲染口径：渲染与指纹共用这一处判定，避免「渲染改了、指纹没跟」的漂移。
 * Current = `active` 里第一条（其后接 `queued`），Next = 第二条，其余条目在块里只剩计数/省略行。
 */
function taskRenderSlots(tasks: readonly MemberTaskEntry[]): {
	current: MemberTaskEntry | undefined;
	next: MemberTaskEntry | undefined;
} {
	// 渲染口径 = `[...active, ...queued]` 的前两条：active 全排在前，没有 active 时 queued 补位（q1 → Current、q2 → Next）。
	const actionable = [...tasks.filter((t) => t.state === "active"), ...tasks.filter((t) => t.state === "queued")];
	return { current: actionable[0], next: actionable[1] };
}

/**
 * 单条工单在块里「真正可见」的字段指纹，与 `formatMemberTasks` 的渲染物一一对应：
 * - Current 渲染标题、上级任务编号、正文（截断提示带「共 N 字」）与最新返工要求（截断提示不带字数，仅写「已截断」+ `get_task` 指路）；
 * - Next 只渲染标题或目标首行（120 字）；
 * - 其余条目只剩计数/省略行——正文、标题、上级编号与上级标题一个字节都不出现。
 */
function renderedTaskSignature(
	t: MemberTaskEntry,
	slots: ReturnType<typeof taskRenderSlots>,
): string {
	if (t === slots.current) {
		return `${t.title ?? ""}:${t.parentTaskId ?? ""}:${renderedSignature(t.text, MEMBER_TASK_MAX_CHARS)}:${visibleBodySignature(t.lastReworkText ?? "", MEMBER_TASK_MAX_CHARS)}`;
	}
	if (t === slots.next) {
		const summary = t.title ? t.title : oneLine(extractTaskGoal(t.text), NEXT_TASK_LINE_MAX);
		return shortHash(sanitizeSectionPayload(summary));
	}
	return "";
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
	expected?: string,
): string | undefined {
	// 拿不到 `paths` 的纯文案调用点保留旧行为（账本原值）；有 `paths` 时只认本团队实际存在的正文，
	// 缺失一律不给 read 指路（`get_task` 仍然可用，绝不把 read 引到别的团队的同 ID 正文）。
	if (!paths) return recorded;
	return taskBodyHint(paths, taskId, expected);
}

/** 兼容旧调用点：只要块文本。 */
export function buildStewardContext(input: InjectInput): string {
	return buildStewardState(input)?.state ?? "";
}

/**
 * 按分形组织树裁剪 `[TEAM]` 可见范围（同一套规则递归适用于树的每一层：同一上级下的直属成员与直属子部门部长互为同级）：
 * - 部长（manager，直属上级为 `parent = parentOf(dept)`，一级部长 `parent === undefined` 即 boss）：
 *   - 向上：直线上级链（父部部长 → … → boss）；
 *   - 平级：同父级下的直属成员（`siblingDirects`：一级部长见 Boss 直属成员，二级部长见父部门直属员工）与兄弟部门现任部长（`otherManagers`）；
 *   - 向下（两级）：本部门直属下属 + 直接子部门部长（第 1 级），以及直接子部门的直属成员/孙部长（第 2 级）；第 3 级透明；
 * - 部门内普通成员（直属上级为本部门部长）：
 *   - 向上：直线上级链（本部长 → 父部长 → … → boss）；
 *   - 平级：本部门同事（`peers`）+ 本部门直接子部门的现任部长（`otherManagers`）；不可见外分支或子部门底层员工；
 * - Boss 直属成员（`department === ""`）：
 *   - 向上：`boss`；
 *   - 平级：其他 Boss 直属成员（`peers`）+ 一级部门现任部长（`otherManagers`）。
 */
export function visibleTeamMembersFor(member: Member, team: Team): {
	peers: Member[];
	siblingDirects: Member[];
	otherManagers: Member[];
	ancestors: Array<{ department: string; manager?: Member }>;
	directReports: Member[];
	secondTier: Array<{ department: string; members: Member[] }>;
} {
	const dept = departmentOf(member);
	const all = Object.values(team.members);
	const ancestors = ancestorManagersOf(team, member);

	if (member.role === "manager" && dept && departmentBy(team, dept)?.manager === member.name) {
		const peers = membersOf(team, dept);
		const parentDept = parentOf(team, dept);
		const siblingDirects = parentDept
			? membersOf(team, parentDept)
					.filter((m) => m.name !== departmentBy(team, parentDept)?.manager)
					.sort((a, b) => a.name.localeCompare(b.name))
			: all.filter((m) => !departmentOf(m)).sort((a, b) => a.name.localeCompare(b.name));
		const otherManagers = siblingManagersOf(team, member);
		const directReports = directReportsOf(team, member.name);
		const secondTier: Array<{ department: string; members: Member[] }> = [];
		for (const child of childDepartments(team, dept)) {
			const list = secondTierOfDept(team, child.name);
			if (list.length > 0) secondTier.push({ department: child.name, members: list });
		}
		return { peers, siblingDirects, otherManagers, ancestors, directReports, secondTier };
	}

	if (!dept) {
		const peers = all.filter((m) => !departmentOf(m)).sort((a, b) => a.name.localeCompare(b.name));
		const l1Managers = childDepartments(team, undefined)
			.map((d) => (d.manager ? team.members[d.manager] : undefined))
			.filter((m): m is Member => Boolean(m && m.name !== member.name && m.role === "manager" && departmentOf(m) === dManagerDeptName(team, m)))
			.sort((a, b) => a.name.localeCompare(b.name));
		return { peers, siblingDirects: [], otherManagers: l1Managers, ancestors: [], directReports: [], secondTier: [] };
	}

	const peers = membersOf(team, dept);
	const childManagers = childDepartments(team, dept)
		.map((d) => (d.manager ? team.members[d.manager] : undefined))
		.filter((m): m is Member => Boolean(m && m.name !== member.name && m.role === "manager" && departmentOf(m) === dManagerDeptName(team, m)))
		.sort((a, b) => a.name.localeCompare(b.name));
	return { peers, siblingDirects: [], otherManagers: childManagers, ancestors, directReports: [], secondTier: [] };
}

function dManagerDeptName(team: Team, member: Member): string {
	const dept = departmentOf(member);
	return departmentBy(team, dept)?.manager === member.name ? dept : "";
}

function formatPeerInline(m: Member, selfName: string, dups: ReadonlySet<string>): string {
	return memberLabel(m, m.name, dups, selfName);
}

function formatMemberTasks(
	tasks: readonly MemberTaskEntry[],
	paths?: StatePaths,
	ledger: { fault?: boolean; stale?: boolean; loadedOnce?: boolean } = {},
): string {
	const fault = ledger.fault === true;
	const stale = fault && ledger.stale === true;
	const loadedOnce = fault && ledger.loadedOnce === true;
	if (tasks.length === 0 && !fault) {
		return "[TASKS]\nNo tasks for now; you may stay idle.";
	}
	const active = tasks.filter((t) => t.state === "active");
	const queued = tasks.filter((t) => t.state === "queued");
	const review = tasks.filter((t) => t.state === "pending_review");

	// 故障时任务计数不可靠（可能只是没读到），一律省略 0 计数，只保留 ledger 标注。
	const headerFlags = [
		...(fault ? ["ledger=corrupt"] : [`active=${active.length}`]),
		...(fault ? [] : queued.length > 0 ? [`queued=${queued.length}`] : []),
		...(fault ? [] : review.length > 0 ? [`review=${review.length}`] : []),
	];
	const lines = [`[TASKS ${headerFlags.join(" ")}]`];
	if (fault) {
		lines.push(
			stale
				? "Task ledger is corrupt and the latest tasks cannot be read: the following is the last successfully read snapshot (possibly stale); do not claim idle, zero tasks or settled based on it; cross-check with get_task after fixing the ledger."
				: loadedOnce
					? "Task ledger is corrupt and the task list cannot be confirmed: the last successful read saw no tasks, but new tasks may exist since; do not claim idle, zero tasks or settled based on it; cross-check with get_task after fixing the ledger."
					: "Task ledger is corrupt and no task can be read: do not claim idle or zero tasks; fix the task ledger first, then cross-check with get_task.",
		);
		if (!stale) return lines.join("\n");
	}

	const actionable = [...active, ...queued];
	const { current, next } = taskRenderSlots(tasks);
	const restActionable = actionable.slice(2);

	if (current) {
		const wt = current.worktreeBranch ? ` worktree=${current.worktreeBranch}` : "";
		const titlePart = current.title ? ` · ${sanitizeSectionPayload(current.title)}` : "";
		lines.push(`Current: ${current.taskId} [${current.state}] from=${current.assignerLabel}${wt}${titlePart}`);
		const body = truncateLines(current.text, MEMBER_TASK_MAX_CHARS);
		const indented = sanitizeSectionPayload(body.text)
			.split("\n")
			.map((line) => `  ${line}`)
			.join("\n");
		lines.push(indented);
		if (body.truncated) {
			const bodyPath = taskBodyHintPath(paths, current.taskId, current.taskFile, current.text);
			const fileHint = bodyPath ? ` or read ${bodyPath}` : "";
			lines.push(`  … [truncated, ${body.totalChars} chars total; full text: get_task({ taskId: "${current.taskId}" })${fileHint}]`);
		}
		if (current.lastReworkText) {
			const rw = truncateLines(current.lastReworkText, MEMBER_TASK_MAX_CHARS);
			const rwIndented = sanitizeSectionPayload(rw.text)
				.split("\n")
				.map((line) => `  ${line}`)
				.join("\n");
			lines.push(`  [${REWORK_SECTION_MARKER}]\n${rwIndented}`);
			if (rw.truncated) {
				lines.push(`  … [truncated; full rework request: get_task({ taskId: "${current.taskId}" })]`);
			}
		}
		if (current.plan && current.plan.steps.length > 0) {
			const counts = planCounts(current.plan);
			if (counts.done < counts.total) {
				for (const pLine of renderPlanTreeLines(current.plan)) {
					lines.push(`  ${sanitizeSectionPayload(pLine)}`);
				}
			}
		}
		if (current.parentTaskId) {
			const parentTitle = current.parentTitle ? ` · ${sanitizeSectionPayload(current.parentTitle)}` : "";
			const parentFile = current.parentTaskFile ? ` or read ${current.parentTaskFile}` : "";
			lines.push(`  Parent task: ${current.parentTaskId}${parentTitle} (details: get_task({ taskId: "${current.parentTaskId}" })${parentFile})`);
		}
	}

	if (next) {
		const nextSummary = next.title ? sanitizeSectionPayload(next.title) : oneLine(extractTaskGoal(next.text), NEXT_TASK_LINE_MAX);
		lines.push(`Next: ${next.taskId} [${next.state}] from=${next.assignerLabel} · ${nextSummary}`);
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
	const tasksFault = input.tasksReadFault === true;
	const ledgerLoadedOnce = input.ledgerLoadedOnce === true;
	const staleSnapshot = tasksFault && tasks.length > 0;
	const activeCount = tasks.filter((t) => t.state === "active").length;
	const queuedCount = tasks.filter((t) => t.state === "queued").length;
	const reviewCount = tasks.filter((t) => t.state === "pending_review").length;

	const headerFlags = [
		`role=${member.role}`,
		`dept=${dept || "direct"}`,
		...(tasksFault ? ["ledger=corrupt"] : [`tasks=${activeCount}`]),
		...(!tasksFault && queuedCount > 0 ? [`queued=${queuedCount}`] : []),
		...(!tasksFault && reviewCount > 0 ? [`review=${reviewCount}`] : []),
	];
	const lines: string[] = [`[STEWARD ACTIVE ${headerFlags.join(" ")}]`];

	const { peers, siblingDirects, otherManagers, ancestors, directReports, secondTier } = visibleTeamMembersFor(member, team);
	const visibleMap = new Map<string, Member>();
	for (const m of [
		...peers,
		...siblingDirects,
		...otherManagers,
		...directReports,
		...secondTier.flatMap((tier) => tier.members),
		...ancestors.map((a) => a.manager).filter((m): m is Member => Boolean(m)),
	]) {
		visibleMap.set(m.name, m);
	}
	const visibleAll = [...visibleMap.values()];
	const dups = duplicateCodenames(visibleAll);
	// 成员侧 `[TEAM]` 按分形三层坐标（上级 / 同级 / 下级）展示稳定协作名单，不塞实时态以保缓存。
	const teamLines: string[] = [];
	const isHead = Boolean(dept && member.role === "manager" && departmentBy(team, dept)?.manager === member.name);
	if (ancestors.length > 0) {
		const chainParts = ancestors.map((item) =>
			item.manager
				? `${formatPeerInline(item.manager, member.name, dups)}/${item.department}`
				: `(vacant)/${item.department}`,
		);
		chainParts.push("boss");
		teamLines.push(`Manager: ${chainParts.join(" → ")}`);
	} else {
		teamLines.push("Manager: boss");
	}
	const parentScope = isHead ? parentOf(team, dept) : dept || undefined;
	const parentLabel = parentScope || "Boss";
	const peerDirectStaff = isHead
		? siblingDirects
		: dept
			? peers.filter((p) => !(p.role === "manager" && departmentBy(team, dept)?.manager === p.name))
			: peers;
	if (peerDirectStaff.length > 0) {
		teamLines.push(`Peers · direct reports of ${parentLabel}: ${peerDirectStaff.map((p) => formatPeerInline(p, member.name, dups)).join(" · ")}`);
	}
	if (otherManagers.length > 0) {
		const peerDeptLabel = parentScope ? `Peers · sub-departments of ${parentScope}` : "Peers · level-1 departments";
		teamLines.push(
			`${peerDeptLabel}: ${otherManagers.map((m) => `${formatPeerInline(m, member.name, dups)}/${m.department}`).join(" · ")}`,
		);
	}
	if (isHead) {
		const ownDirectStaff = directReports.filter((p) => departmentOf(p) === dept);
		const ownChildManagers = directReports.filter((p) => departmentOf(p) !== dept);
		const priority = secondTier.length > 0 ? " (assign first)" : "";
		if (ownDirectStaff.length > 0) {
			teamLines.push(`Reports · ${dept} direct${priority}: ${ownDirectStaff.map((p) => formatPeerInline(p, member.name, dups)).join(" · ")}`);
		}
		if (ownChildManagers.length > 0) {
			teamLines.push(
				`Reports · ${dept} sub-departments${priority}: ${ownChildManagers.map((p) => `${formatPeerInline(p, member.name, dups)}/${departmentOf(p)}`).join(" · ")}`,
			);
		}
		for (const tier of secondTier) {
			teamLines.push(formatSecondTierDepartmentLine(team, tier, dups, member.name));
		}
	}
	lines.push(`[TEAM]\n${teamLines.join("\n")}`);

	const board = (input.board ?? "").trim();
	const parentBoardRaw = (input.parentBoard ?? "").trim();
	const parentOutline = parentBoardRaw ? summarizeBoardOutline(parentBoardRaw) : "";
	const ownBoardHint = input.boardPath ?? boardHintPath(input.paths);
	if (parentOutline || board) {
		const boardParts: string[] = [];
		if (parentOutline) {
			const parentLabel = input.parentBoardLabel || "parent board";
			const parentHint = input.parentBoardPath ?? boardHintPath(input.paths);
			boardParts.push(`Parent outline (${parentLabel}, full content: read ${parentHint}):\n${sanitizeSectionPayload(parentOutline)}`);
		}
		if (board) {
			const cut = truncateLines(board, BOARD_MAX_CHARS);
			const hint = cut.truncated
				? `\n… [truncated, ${cut.totalChars} chars total; full content: read ${ownBoardHint}]`
				: "";
			if (parentOutline) {
				const ownLabel = dept ? `this department board (${dept})` : "this board";
				boardParts.push(`${ownLabel}:\n${sanitizeSectionPayload(cut.text)}${hint}`);
			} else {
				boardParts.push(`${sanitizeSectionPayload(cut.text)}${hint}`);
			}
		}
		lines.push(`[BOARD]\n${boardParts.join("\n\n")}`);
	}

	const notes = (input.notes ?? "").trim();
	if (notes) {
		const cut = truncateLines(notes, MEMBER_NOTES_MAX_CHARS);
		const hint = cut.truncated ? `\n… [truncated; full notes: read ${notesHintPath(input.paths, member.name)}]` : "";
		lines.push(`[NOTES]\n${sanitizeSectionPayload(cut.text)}${hint}`);
	}

	const facts = (input.facts ?? "").trim();
	if (facts) {
		lines.push(`[FACTS]\n${sanitizeSectionPayload(facts)}`);
	}

	lines.push(
			formatMemberTasks(tasks, input.paths, { fault: tasksFault, stale: staleSnapshot, loadedOnce: ledgerLoadedOnce }),
	);

	// 成员侧双层 scope + 纯收敛保缓存元数据：
	// - 强一致 scope：自身角色/部门、个人交接笔记、本级看板正文（[BOARD]）与可执行工单（active/queued）变化进入 scope；
	// - 慢变 lazyScope：同事名单（[TEAM]）、上级任务标题、上一级看板大纲与 pending_review 待验收单号走搭便车 + 33 轮兜底；
	// - taskScopeBase / taskScopeEntries：仅记录非任务基线与 active/queued 工单的槽位无关契约指纹，
	//   供 LiveContext 识别「report(done) / finish_task(done) 纯收敛（无新单/无改契约/无取消）」，原地保缓存不炸前缀；
	// - [FACTS] 与 plan 不进任一 scope（下次自然重锚/切单时顺带刷新，避免并行多 worker 任一人完工把全员在途缓存集体打穿）。
	const slots = taskRenderSlots(tasks);
	const actionableTasks = tasks.filter((t) => t.state === "active" || t.state === "queued");
	const reviewTasks = tasks.filter((t) => t.state === "pending_review");
	const taskScopeBase = [
		member.role,
		dept,
		tasksFault ? "ledger:corrupt" : "ledger:ok",
		// [NOTES] 的截断提示只指路文件、不写字数：纯长度变化不该漂移。
		visibleBodySignature(notes, MEMBER_NOTES_MAX_CHARS),
		renderedSignature(board, BOARD_MAX_CHARS),
	].join("|");
	const taskScopeEntries: Record<string, string> = {};
	for (const t of actionableTasks) {
		taskScopeEntries[t.taskId] = [
			t.state,
			shortHash(t.text),
			shortHash(t.lastReworkText ?? ""),
			t.worktreeBranch ?? "",
			t.title ?? "",
			t.parentTaskId ?? "",
		].join(":");
	}
	const scope = [
		taskScopeBase,
		actionableTasks.map((t) => `${t.taskId}:${t.state}:${renderedTaskSignature(t, slots)}`).join(","),
	].join("|");
	const lazyScope = [
		visibleAll.map((m) => `${m.name}:${m.codename}:${m.role}:${m.department ?? ""}:${parentOf(team, departmentOf(m)) ?? ""}`).join(","),
		// 上级任务标题只对 Current 渲染（"上级任务: … · 标题"），其余条目看不到它。
		slots.current?.parentTitle ?? "",
		shortHash(parentOutline),
		reviewTasks.map((t) => t.taskId).join(","),
	].join("|");

	return {
		state: lines.join("\n"),
		scope,
		lazyScope,
		taskScopeBase,
		taskScopeEntries,
		...(input.reanchor ? { reanchor: true } : {}),
	};
}

/** 只有 boss 才需要看到 boss 版状态块（成员在 rack 侧注入 `buildMemberState`）。 */
export function shouldInject(inMode: boolean): boolean {
	return inMode;
}
