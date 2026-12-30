/**
 * Dynamic `[ORDON ACTIVE]` status block for boss and members (modelled on pi-goal-x compact-v2).
 *
 * Design principles:
 * 1. **Uniform `[SECTION]` segments**: only bracketed headers split the block, never XML tags - fewer tokens and a consistent look.
 * 2. **Bounded cursor + fetch on demand**: plan steps and member tasks expand only Current + Next, everything else is folded with a `get_wf()` / `board()` hint.
 * 3. **One block, one position, frozen for a run** (see `retention.ts`); only coarse scope changes re-anchor, preserving the prompt cache.
 * 4. **Inject nothing when there is nothing to say**: not in the mode, no members and nothing to remind -> return undefined.
 */

import {
	MemberPathEscapeError,
	memberDirName,
	notesFile,
	SessionFileEscapeError,
	ORDON_DIR,
	taskBodyHint,
	type OrdonPaths,
} from "../project/paths.js";
import {
	ancestorManagersOf,
	childDepartments,
	departmentBy,
	departmentDepth,
	departmentOf,
	directReportsOf,
	membersOf,
	parentOf,
	permanentDirectSpan,
	siblingManagersOf,
} from "../team/department.js";
import { poolsInScope } from "../team/pool.js";
import { DEFAULT_CONFIG, type Member, type MemberStatus, type OrdonConfig, type Team } from "../team/types.js";
import { BOARD_PREVIEW_CHARS, MANAGER_OWN_BOARD_PREVIEW_CHARS } from "./board-edit.js";
import { resolveTaskGoal, REWORK_SECTION_MARKER } from "./brief.js";
import { INVISIBLE_CHARS } from "./runtime-types.js";
import { clipText, formatNumberedNotes } from "./report.js";
import { planCounts, renderPlanTreeLines, type TaskPlanSnapshot } from "./task-plan.js";

/**
 * Subset of team paths needed to point the status block at files.
 *
 * The state directory of a named team lives under `.pi/ordon/teams/<name>/`, and members often start work inside an isolated worktree:
 * hardcoding the default team's `.pi/ordon/...` would make `read` open another team's board/notes, or a path that does not exist at all.
 * So every pointer uses the current team's derived path; only call sites without `paths` fall back to the old default-team wording.
 */
export type StatePaths = Pick<OrdonPaths, "root" | "projectRoot" | "board" | "members"> & Partial<Pick<OrdonPaths, "boards">>;

/** One active workflow-scoped board entry (auto-cleared when its workflow settles). */
export interface WorkflowBoardEntry {
	wfId: string;
	content: string;
}

/* Team snapshot shown in the block. */
export interface InjectInput {
	spanConfig?: Pick<OrdonConfig, "directSpanRemindThreshold" | "maxDepartmentDepth"> | undefined;
	task?: string;
 /* Compatibility field: no longer rendered into `[TEAM]`; in-flight tasks are fetched on demand via `get_wf()`. */
	tasks?: Map<string, string>;
 /* Compatibility field: no longer rendered into `[TEAM]`; tasks awaiting review are fetched on demand via `get_wf()`. */
	pendingReview?: ReadonlyMap<string, readonly string[]>;
	team: Team;
 /* Compatibility field: live busy/idle state and tool state no longer enter the injected block or the scope, avoiding frequent re-anchoring that breaks the prefix cache. */
	statuses: MemberStatus[];
	/**
  * State directory layout of the current team: truncation pointers need the real team path (named teams live under `teams/<name>/`)
  * instead of a hardcoded default-team `.pi/ordon/`. Falls back to the old default-team wording when omitted.
	 */
	paths?: StatePaths;
	board?: string;
	/** Active Boss root workflow board(s), rendered ahead of the persistent root board within the shared `[BOARD]` budget. */
	workflowBoards?: readonly WorkflowBoardEntry[];
 /* Whether boss personally edited files in the previous round (used only for report counting, never in the injected block). */
	selfEdit?: { tool: string; path?: string };
 /* Root tasks still open under boss itself (`target === "boss"`). */
	bossTasks?: readonly MemberTaskEntry[];
 /* Whether the team has already been wrapped up. */
	finished?: boolean;
 /* Stuck warnings (from StatusTracker). */
	stalls?: string[];
 /* Status of the first-batch hiring application. */
	approval?: "pending" | "rejected";
 /* List of applications awaiting approval (one line, rendered by codename). */
	approvalWho?: string;
 /* Whether the team currently paused in-flight work via pause. */
	paused?: boolean;
 /* Number of paused in-flight tasks. */
	pausedTasks?: number;
 /* Number of paused working members. */
	pausedMembers?: number;
 /* Optional pause reason. */
	pausedReason?: string;
 /* Version of external organizational changes caused by non-boss subjects (e.g. a manager hiring/leaving/moving a department), part of boss's strong-consistency scope and re-anchored immediately. */
	externalRevision?: number;
 /* The task ledger cannot be read right now (`TaskStore.readFault`): the task section must say so explicitly instead of masquerading as idle/zero tasks. */
	tasksReadFault?: boolean;
 /* This process read the ledger successfully before (`TaskStore.hasLoadedLedger`): when the read fails and memory is empty it distinguishes "once read as empty" from a cold start. */
	ledgerLoadedOnce?: boolean;
}

/* The block plus the scope it belongs to (`scope` changes re-anchor immediately, `lazyScope` changes ride along and fall back to the 33-round rule). */
export interface OrdonState {
	state: string;
	scope: string;
	lazyScope?: string;
	taskScopeBase?: string;
	taskScopeEntries?: Record<string, string>;
	/**
  * Fingerprint of the project-notes fragment that actually reaches the rendered `[NOTES]` budget (empty when task
  * notes alone already fill it). `taskScopeBase` cannot carry this: with task notes present the project-notes part only
  * lives inside `combinedNotesSig` (which rides in `scope`), so `retention.ts` `isPureTaskDrain` would mistake a visible
  * project-notes edit for a `report(done)` task drain and keep the stale `[NOTES]` for up to 33 rounds.
  */
	notesSig?: string;
	reanchor?: boolean;
}

/* Compatibility with old call sites: XML angle-bracket escaping. */
export function escapePromptPayload(text: string): string {
	return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Line-start rule for "invisible whitespace + section marker": Unicode whitespace (`\s`, including NBSP / BOM / full-width space) shares one character set with
 * the zero-width set in `runtime-types.ts`; a match is indented by two spaces so free text cannot forge a top-level
 * `[SECTION]` / XML close segment.
 */
const SECTION_HEAD_RE = new RegExp(`^[\\s${INVISIBLE_CHARS}]*(?:\\[|<\\/[A-Za-z])`);

/**
 * Escape prevention for pure `[SECTION]` payloads: indent lines that start with `[` or are XML closing tags,
 * so free text cannot forge top-level `[NOW]` / `[TASKS]` / `[TEAM]` segments while code like `<T>` / `a > b` stays intact.
 */
export function sanitizeSectionPayload(text: string): string {
	return text
		.replace(/\r\n/g, "\n")
		.split("\n")
		.map((line) => (SECTION_HEAD_RE.test(line) ? `  ${line}` : line))
		.join("\n");
}

/* Inline limit for the goal text. */
export const GOAL_MAX_CHARS = 300;
/* Board injection limit for Boss's root board, leaf members' received board, and a sitting manager's superior board. */
export const BOARD_MAX_CHARS = BOARD_PREVIEW_CHARS;
/* Own department board injection limit for a sitting manager (paired with the superior board up to BOARD_MAX_CHARS). */
export const MANAGER_OWN_BOARD_MAX_CHARS = MANAGER_OWN_BOARD_PREVIEW_CHARS;
/* Limit for the current task body in the member status block: when too long it is persisted to the current team's `tasks/<taskId>.md` with a `get_wf` pointer. */
export const MEMBER_TASK_MAX_CHARS = 1200;
/* Limit for personal notes in the member status block. */
export const MEMBER_NOTES_MAX_CHARS = 800;
/* Each live task gets one line in the TEAM section, just enough for boss to map it. */
const TASK_LINE_MAX = 48;
/* Summary limit for one queued Next task line. */
const NEXT_TASK_LINE_MAX = 120;

export type TaskLifecycleState = "active" | "queued" | "pending_review";

export interface MemberTaskEntry {
	taskId: string;
	/** Owning v3 workflow id when this task is an active step of a `wf-*` pipeline. */
	workflowId?: string;
	assigner: string;
	assignerLabel: string;
	state: TaskLifecycleState;
 /* Short task title of <= 20 characters (optional). */
	title?: string;
 /* Task id of the direct parent task (only 1 level is exposed, to prevent context bloat). */
	parentTaskId?: string;
 /* Compact title of the direct parent task (<= 20 characters). */
	parentTitle?: string;
 /* File path of the direct parent task body (only provided when an over-long body was persisted, so members can read it on demand). */
	parentTaskFile?: string;
	text: string;
	/** Verbatim structured task goal when available (avoids reverse-parsing `text`). */
	goal?: string;
 /* Most recent rework demand (shown right after the Current task body so a compressed session does not forget it). */
	lastReworkText?: string;
 /* Task-scoped handover notes (newest-first; rendered before project notes in [NOTES] and auto-cleaned when finish_wf closes the task). */
	notes?: readonly string[];
	taskFile?: string;
	worktreeBranch?: string;
 /* Personal plan snapshot (not part of scope computation; unfinished steps ride along when re-anchoring). */
	plan?: TaskPlanSnapshot;
}

export interface MemberInjectInput {
	spanConfig?: InjectInput["spanConfig"];
	member: Member;
	team: Team;
	statuses: MemberStatus[];
	bossState?: string;
 /* Raw text of this level's board (the root board for boss's direct members; the department board for department members/managers). */
	board?: string;
 /* File path of this level's board (used for `read` pointers when content is truncated). */
	boardPath?: string;
 /* Raw text of the superior's board (only injected for a sitting department manager: root board for level-1 managers, parent department board for level-2+ managers; truncated at BOARD_MAX_CHARS in strong scope). */
	parentBoard?: string;
 /* Display label of the superior's board (e.g. `root board` / `superior "engineering" board`). */
	parentBoardLabel?: string;
 /* File path of the superior's board (for reading the full content on demand when truncated). */
	parentBoardPath?: string;
	/** Active workflow-scoped board(s) inherited from this member's active/queued task lineage (workflow-first within shared `[BOARD]` budget). */
	workflowBoards?: readonly WorkflowBoardEntry[];
	notes?: string;
	facts?: string;
	tasks: readonly MemberTaskEntry[];
 /* State directory layout of the current team: truncation pointers for board/notes/long task bodies derive from it (falls back to default-team wording when omitted). */
	paths?: StatePaths;
 /* Force removal of the old block and a re-anchor at the newest position (e.g. right after receiving a new task or closing one out). */
	reanchor?: boolean;
 /* The task ledger cannot be read right now: the task section must say so explicitly instead of masquerading as idle/zero tasks. */
	tasksReadFault?: boolean;
 /* This process read the ledger successfully before: when the read fails and memory is empty it distinguishes "once read as empty" from a cold start. */
	ledgerLoadedOnce?: boolean;
}

/* Squeezes one line of text into a single line and limits its length. */
function oneLine(text: string, limit = TASK_LINE_MAX): string {
	return clipText(text.replace(/\s+/g, " ").trim(), limit);
}

/* Truncates multi-line text at a line boundary (in-line truncation only when a single line is over-long), so sentences are not cut in half. */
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

/* Finds codename collisions: the internal name is appended for disambiguation only when several members share one codename. */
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
	if (member.temporary) parts.push("temp");
	if (selfName && member.name === selfName) parts.push("you");
	return `${code}(${parts.join(",")})`;
}

function deptDisplayTag(team: Team, deptName: string): string {
	return departmentBy(team, deptName)?.temporary ? `${deptName}[temp]` : deptName;
}

export interface LeaderVisibility {
 /* First level (direct reports, assigned first): members not filed under any department + managers of direct sub-departments. */
	direct: Member[];
 /* Second level (sub-organization, reference only): the direct reports of each first-level manager (excluding the rank-and-file of level-3 grandchild departments). */
	secondTier: Array<{ department: string; members: Member[] }>;
 /* All members visible within the two levels (deduplicated). */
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
 * Computes the two-level-down headcount visible to boss:
 * - level 1 (direct): members not filed into a department + level-1 department managers;
 * - level 2 (reports of level-1 departments): the direct staff of each level-1 department + the managers of its level-2 sub-departments;
 * - level 3 and below (e.g. rank-and-file of level-2 sub-departments) are transparent to boss and not visible.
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

const ROLE_COUNT_ORDER = ["worker", "reviewer", "explorer", "manager"];

function activeDepartmentLead(team: Team, deptName: string): Member | undefined {
	const dept = departmentBy(team, deptName);
	if (!dept?.manager) return undefined;
	const lead = team.members[dept.manager];
	return lead && lead.role === "manager" && departmentOf(lead) === dept.name ? lead : undefined;
}

/**
 * Renders a level-2 department line:
 * - with a manager in post, rank-and-file members are folded into per-role counts (`worker×N · reviewer×M`) and sub-departments are listed by name only, never exposing individual codenames that would invite cross-level double command;
 * - with the manager seat vacant (the superior acts as temporary direct owner), member codenames are expanded so the superior can take over directly.
 */
function formatSecondTierDepartmentLine(
	team: Team,
	tier: { department: string; members: Member[] },
	dups: ReadonlySet<string>,
	selfName?: string,
): string {
	const deptDisplay = deptDisplayTag(team, tier.department);
	const lead = activeDepartmentLead(team, tier.department);
	if (!lead) {
		const formatSub = (m: Member): string => {
			const base = memberLabel(m, m.name, dups, selfName);
			const dept = departmentOf(m);
			return dept && dept !== tier.department ? `${base}/${deptDisplayTag(team, dept)}` : base;
		};
		const parts = tier.members.filter((m) => !m.pool).map(formatSub);
		for (const p of poolsInScope(team, tier.department)) {
			const count = p.members.filter((name) => Boolean(team.members[name])).length;
			parts.push(`pool:${p.name}(${p.role}×${count}${p.temporary ? ", temp" : ""})`);
		}
		return `${deptDisplay} reports (manager vacancy, managed directly): ${parts.join(" · ")}`;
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
	const subDepts = childDepartments(team, tier.department).map((c) => deptDisplayTag(team, c.name));
	if (subDepts.length > 0) {
		parts.push(`sub-departments: ${subDepts.join(", ")}`);
	}
	const leadName = lead.codename.trim() || lead.name;
	return `${deptDisplay} reports (coordinated by ${leadName}): ${parts.join(" · ")}`;
}

function directSpanHint(
	team: Team,
	reports: readonly Member[],
	dept: string,
	config: InjectInput["spanConfig"] = DEFAULT_CONFIG,
): string {
	const { directSpanRemindThreshold: threshold, maxDepartmentDepth } = config;
	if (threshold <= 0) return "";
	if ((dept ? departmentDepth(team, dept) : 0) >= maxDepartmentDepth) return "";
	const span = permanentDirectSpan(team, dept, reports);
	if (span.spanCount < threshold || (span.ungrouped.length === 0 && span.oversizedDirectPools.length === 0)) {
		return "";
	}
	if (span.ungrouped.length > 0) {
		const poolNote =
			span.poolSpanUnits > 0
				? ` (includes ${span.poolSpanUnits} from ${span.standingPoolsCount} direct pool(s) at 80%)`
				: "";
		return `${span.spanCount} direct reports${poolNote}. Before dispatch, use dept (for coordinated streams) or pool (for homogeneous queues) to group idle staff by function into ${dept ? "sub-departments" : "departments"} or pools.`;
	}
	const poolList = span.oversizedDirectPools.map((p) => `${p.name}(${p.memberCount}→${p.spanUnits})`).join(", ");
	return `${span.spanCount} direct span units (direct pools at 80%: ${poolList}). Before dispatch, consider grouping coordinated streams under ${dept ? "sub-department" : "department"} managers via dept.`;
}

/**
 * Renders boss's stable `[TEAM]` roster (two levels down only, explicitly highlighting "direct reports are assigned first").
 *
 * No live busy/idle (`running`/`waiting`/`idle`), current tool (`running bash`), in-flight tasks or summaries are included:
 * high-frequency live state inside a resident injected block re-anchors every round and breaks the GPT/OpenAI prefix cache; live progress is carried by
 * `create_wf` / `report` messages in the conversation stream and by `get_wf()` calls on demand.
 */
function formatPoolsLine(team: Team, dept: string, label: string): string | undefined {
	const pools = poolsInScope(team, dept);
	if (pools.length === 0) return undefined;
	const entries = pools.map((p) => {
		const count = p.members.filter((name) => Boolean(team.members[name])).length;
		return `${p.name}(${p.role}×${count}${p.temporary ? ", temp" : ""})`;
	});
	return `${label}: ${entries.join(" · ")}`;
}

function poolsSigOf(team: Team, dept?: string): string {
	const list = dept === undefined ? (team.pools ?? []) : poolsInScope(team, dept);
	return [...list]
		.sort((a, b) => a.name.localeCompare(b.name))
		.map((p) => `${p.name}:${p.role}:${p.department}:${p.temporary ? "T" : ""}:${[...p.members].sort().join("+")}`)
		.join(";");
}

function formatBossTeam(team: Team, { direct, secondTier, allVisible }: LeaderVisibility): string {
	const bossPools = poolsInScope(team, "");
	if (allVisible.length === 0 && bossPools.length === 0) return "";
	const dups = duplicateCodenames(allVisible);
	const lines: string[] = [];
	const priority = secondTier.length > 0 ? " (assign first)" : "";
	if (direct.length > 0) {
		const directStaff = direct.filter((m) => !departmentOf(m) && !m.pool);
		const l1Managers = direct.filter((m) => Boolean(departmentOf(m)));
		if (directStaff.length > 0) {
			lines.push(`Direct reports${priority}: ${directStaff.map((m) => memberLabel(m, m.name, dups)).join(" · ")}`);
		}
		const poolsLine = formatPoolsLine(team, "", `Pools${priority}`);
		if (poolsLine) {
			lines.push(poolsLine);
		}
		if (l1Managers.length > 0) {
			lines.push(
				`Departments${priority}: ${l1Managers.map((m) => `${memberLabel(m, m.name, dups)}/${deptDisplayTag(team, departmentOf(m))}`).join(" · ")}`,
			);
		}
	} else {
		const poolsLine = formatPoolsLine(team, "", `Pools${priority}`);
		if (poolsLine) lines.push(poolsLine);
	}
	for (const tier of secondTier) {
		lines.push(formatSecondTierDepartmentLine(team, tier, dups));
	}
	return lines.join("\n");
}

/**
 * Builds boss's status block for this round; returning undefined means "nothing to say this round, do not inject".
 */
export function buildOrdonState(input: InjectInput): OrdonState | undefined {
	const { team } = input;
	const members = Object.values(team.members);
	const stalled = (input.stalls ?? []).filter(Boolean);
	const bossTasks = input.bossTasks ?? [];
	const taskText = (input.task ?? "").trim();
	const visible = bossVisibleMembers(team);
	const spanHint = directSpanHint(team, visible.direct, "", input.spanConfig);

	const tasksFault = input.tasksReadFault === true;
	const ledgerLoadedOnce = input.ledgerLoadedOnce === true;
	const staleSnapshot = tasksFault && bossTasks.length > 0;

 // Strong-consistency scope: first-team creation switches (0 <-> N), approval state switches, stuck warnings and organizational changes caused by non-boss subjects re-anchor immediately;
 // the finished final state and other changes triggered by boss's own tools go into lazyScope, preserving the prefix cache.
 // A broken ledger read is also part of scope: the warning must appear in this round and cannot wait for the lazy fallback (a recovered ledger returns to the normal block immediately as well).
	const scope = [
		members.length === 0 ? "empty" : "has-team",
		...(spanHint ? ["span:high"] : []),
		stalled.length > 0 ? `stall:${stalled.length}` : "",
		tasksFault ? "ledger:corrupt" : "ledger:ok",
		input.approval ?? "-",
		`ext=${input.externalRevision ?? 0}`,
	].join("|");

	if (!tasksFault && input.finished && bossTasks.length === 0) {
		return {
			state: "[ORDON WRAPPING UP]\nThe current root task is settled and wrapped up. Create a new task only when the user raises a new requirement.",
			scope,
			lazyScope: "finished",
		};
	}

	const next: string[] = [];
	if (tasksFault) {
		next.unshift(
			staleSnapshot
				? "Task ledger is corrupt and the latest tasks cannot be read: the task section below is the last successfully read snapshot (possibly stale). Do not treat it as idle, zero tasks or settled before the ledger is fixed; cross-check with get_wf afterwards."
				: ledgerLoadedOnce
					? "Task ledger is corrupt and the task list cannot be confirmed: the last successful read saw an empty ledger, but new tasks may exist since. Do not treat it as idle, zero tasks or settled before the ledger is fixed; cross-check with get_wf afterwards."
					: "Task ledger is corrupt and no task can be read: do not claim idle or zero tasks; fix the task ledger (tasks.json under the task directory) first, then cross-check with get_wf.",
		);
	}
	if (members.length === 0) {
		if (input.approval === "pending") {
			next.push(
				`First employment request submitted; awaiting user approval (${input.approvalWho ?? "see the request file"}). Before approval, only do read-only research or draft steps with plan; do not modify files, assign work to members, or settle the root task early.`,
			);
		} else if (input.approval === "rejected") {
			next.push("The first employment request was not approved; the team is still empty. Confirm the reason with the user, adjust the roster and call hire again; do not bypass approval to modify files.");
		} else {
			next.push(
				"The team is currently empty (edits and dispatch are blocked; bash runs in a read-only sandbox): answer casual chat directly; for substantive work, inspect read-only first, open a root workflow via create_wf({ target: \"boss\", goal: \"...\" }) (use plan for ≥3 steps), then recruit your initial team in one hire batch (direct members, pools, and/or manager-only departments whose managers hire their own staff; ≤ maxTeamSize joins directly).",
			);
		}
	} else if (!tasksFault && bossTasks.length === 0 && (taskText || (input.tasks?.size ?? 0) > 0)) {
		next.push(
			"The team is ready but no root task exists yet: reply to chat directly; for a substantive request, first call create_wf({ target: \"boss\", goal: \"...\" }) to create the root task (use update_wf({ wfId, ... }) when requirements change), then delegate down the direct chain via create_wf workflows and close the root workflow with finish_wf once all work is integrated.",
		);
	}
	for (const stall of stalled) next.push(stall);
	if (input.paused) {
		const detailParts: string[] = [];
		if (input.pausedMembers) detailParts.push(`${input.pausedMembers} working members`);
		if (input.pausedTasks) detailParts.push(`${input.pausedTasks} in-flight tasks`);
		const detail = detailParts.length ? ` (saved the state of ${detailParts.join(", ")}; idle members stay idle)` : " (idle members stay idle)";
		const reason = input.pausedReason?.trim() ? `, reason: ${input.pausedReason.trim()}` : "";
		next.unshift(`Team work is paused${detail}${reason}. New task assignment and wait are suspended until resume; call resume or type /ordon resume to continue.`);
	}

	const lines: string[] = [];
	const activeBossCount = bossTasks.filter((t) => t.state === "active").length;
	const flags = [
		`team=${members.length}`,
		...(tasksFault ? [] : activeBossCount > 0 ? [`tasks=${activeBossCount}`] : []),
		...(tasksFault ? ["ledger=corrupt"] : []),
		...(input.paused ? ["paused=yes"] : []),
	];
	lines.push(`[ORDON ACTIVE ${flags.join(" ")}]`);

	if (members.length > 0) {
		lines.push(`[TEAM]\n${formatBossTeam(team, visible)}`);
		if (spanHint) lines.push(spanHint);
	}

	const bossBoard = composeLayeredBoard(input.workflowBoards, (input.board ?? "").trim(), {
		maxChars: BOARD_MAX_CHARS,
		persistentLabel: "Team board",
		persistentHint: `board() or read ${boardHintPath(input.paths)}`,
		wfHintTool: "board",
	});
	if (bossBoard.rendered) {
		lines.push(`[BOARD]\n${bossBoard.rendered}`);
	}

	if (taskText && bossTasks.length === 0) {
		const goal = truncateLines(taskText, GOAL_MAX_CHARS);
		const goalHint = goal.truncated ? "\n… [truncated; full goal: get_wf()]" : "";
		lines.push(`[GOAL]\n${sanitizeSectionPayload(goal.text)}${goalHint}`);
	}

	if (bossTasks.length > 0 || tasksFault) {
		lines.push(
			formatMemberTasks(bossTasks, input.paths, { fault: tasksFault, stale: staleSnapshot, loadedOnce: ledgerLoadedOnce }),
		);
	}

	const bossPlanSection = formatCurrentPlan(bossTasks);
	if (bossPlanSection) {
		lines.push(bossPlanSection);
	}

	if (next.length > 0) lines.push(`[NOW]\n${next.join("\n")}`);

	const rosterSig = [
		[...members]
			.sort((a, b) => a.name.localeCompare(b.name))
			.map((m) => `${m.name}:${m.codename}:${m.role}:${m.temporary ? "T" : ""}:${m.pool ?? ""}:${m.department ?? ""}:${departmentBy(team, departmentOf(m))?.temporary ? "T" : ""}:${parentOf(team, departmentOf(m)) ?? ""}`)
			.join(","),
		poolsSigOf(team),
	].join("#");
 // Other roster/board/root-task/pause/finished-state changes triggered by boss's own tools (the tool_result is already at the end of the context) go into lazyScope,
 // riding along for free on compaction/TTL plus the 33-round fallback (plan updates still enter no scope at all).
	const bossSlots = taskRenderSlots(bossTasks);
	const lazyScope = [
		input.paused ? "paused" : "active",
		input.finished ? "finished" : "open",
		rosterSig,
		renderedSignature(bossBoard.raw, BOARD_MAX_CHARS),
  // [GOAL]'s truncation hint only points at `get_wf()` without character counts: a pure length change is invisible in the block.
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
 * Injection fingerprint rule: fingerprint only the part that is actually rendered into the block.
 *
 * `scope`/`lazyScope` re-anchor immediately on any drift, while the block itself only renders the truncated first characters (goal 300 / board 800 /
 * task body 1200 / notes 800). Fingerprinting the untruncated full text would make changes beyond the cut-off look like a "strong-consistency change"
 * and re-anchor - even though not a byte in the block changed (not even the "N characters total" hint), wasting a prefix cache for nothing.
 * The truncated visible text plus the total count in the truncation hint are "what can be seen in the block", so the fingerprint follows only those two.
 */
function composeLayeredBoard(
	workflowBoards: readonly WorkflowBoardEntry[] | undefined,
	persistentBoard: string,
	options: {
		maxChars: number;
		persistentLabel: string;
		persistentHint: string;
		wfHintTool: "board" | "get_wf";
		/** Prefix applied to the single persistent-only case (e.g. sitting manager's `"Superior board (root board):\n"`). */
		persistentOnlyPrefix?: string;
	},
): { raw: string; rendered: string | undefined } {
	const seen = new Set<string>();
	const wbs: WorkflowBoardEntry[] = [];
	for (const entry of workflowBoards ?? []) {
		const id = entry.wfId.trim();
		const content = entry.content.trim();
		if (!id || !content || seen.has(id)) continue;
		seen.add(id);
		wbs.push({ wfId: id, content });
	}
	const persistent = persistentBoard.trim();
	if (wbs.length === 0) {
		if (!persistent) return { raw: "", rendered: undefined };
		const cut = truncateLines(persistent, options.maxChars);
		const hint = cut.truncated
			? `\n… [truncated, ${cut.totalChars} chars total; full content: ${options.persistentHint}]`
			: "";
		const prefix = options.persistentOnlyPrefix ?? "";
		return {
			raw: persistent,
			rendered: `${prefix}${sanitizeSectionPayload(cut.text)}${hint}`,
		};
	}
	const parts = wbs.map((wb) => `Workflow board (${wb.wfId}):\n${wb.content}`);
	if (persistent) {
		parts.push(`${options.persistentLabel}:\n${persistent}`);
	}
	const combined = parts.join("\n\n");
	const cut = truncateLines(combined, options.maxChars);
	let hint = "";
	if (cut.truncated) {
		const wfPointer =
			wbs.length === 1
				? `${options.wfHintTool}({ wfId: "${wbs[0]!.wfId}" })`
				: `${options.wfHintTool}({ wfId })`;
		const pointer = persistent ? `${wfPointer} / ${options.persistentHint}` : wfPointer;
		hint = `\n… [truncated, ${cut.totalChars} chars total; full content: ${pointer}]`;
	}
	return {
		raw: combined,
		rendered: `${sanitizeSectionPayload(cut.text)}${hint}`,
	};
}

function renderedSignature(text: string, maxChars: number): string {
	const cut = truncateLines(text, maxChars);
	return cut.truncated ? `${shortHash(cut.text)}#${cut.totalChars}` : shortHash(cut.text);
}

/**
 * Same as `renderedSignature`, but for blocks whose hint says only "truncated" without a count (`[GOAL]` / `[NOTES]` / `[latest rework demand]`):
 * fingerprint = visible truncated text + whether it was truncated. Crossing the truncation threshold adds a hint line - a change genuinely visible in the block, so it
 * must invalidate; once both sides are truncated, count changes beyond the cut-off are invisible and are always ignored.
 */
function visibleBodySignature(text: string, maxChars: number): string {
	const cut = truncateLines(text, maxChars);
	return cut.truncated ? `${shortHash(cut.text)}#truncated` : shortHash(cut.text);
}

/**
 * Per-entry rendering rule of `formatMemberTasks`: rendering and fingerprinting share this one decision, so "rendering changed but the fingerprint did not" cannot drift.
 * Current = only an `active` task (never a `queued` one); Next = the second active task, or the first queued task when no second active exists.
 * A queued task without an active one is rendered only as the compact `Next: <id> [queued]` summary (title or first goal line), never as Current with its full contract/rework body.
 */
function taskRenderSlots(tasks: readonly MemberTaskEntry[]): {
	current: MemberTaskEntry | undefined;
	next: MemberTaskEntry | undefined;
} {
	const active = tasks.filter((t) => t.state === "active");
	const queued = tasks.filter((t) => t.state === "queued");
	return { current: active[0], next: active[1] ?? queued[0] };
}

/**
 * Fingerprint of the fields of one task that are "really visible" in the block, in one-to-one correspondence with what `formatMemberTasks` renders:
 * - Current renders `from=<assignerLabel>`, `worktree=<worktreeBranch>`, the title, the parent task id, the body (the truncation hint carries "N characters total") and the latest rework demand (whose hint carries no count, only "truncated" + a `get_wf` pointer);
 * - Next renders `from=<assignerLabel>` plus the title or the first line of the goal (120 characters) - no worktree branch;
 * - the rest leave only a count/omission line - body, title, parent id, assigner label, worktree branch and parent title do not appear at all.
 */
function renderedTaskSignature(
	t: MemberTaskEntry,
	slots: ReturnType<typeof taskRenderSlots>,
): string {
	if (t === slots.current) {
		return `${t.assignerLabel}:${t.worktreeBranch ?? ""}:${t.title ?? ""}:${t.parentTaskId ?? ""}:${renderedSignature(t.text, MEMBER_TASK_MAX_CHARS)}:${visibleBodySignature(t.lastReworkText ?? "", MEMBER_TASK_MAX_CHARS)}`;
	}
	if (t === slots.next) {
		const summary = t.title ? t.title : oneLine(resolveTaskGoal(t), NEXT_TASK_LINE_MAX);
		return shortHash(sanitizeSectionPayload(`from=${t.assignerLabel}|${summary}`));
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
 * Pointer path telling where the full content of a truncated piece lives.
 *
 * The state directory of a named team lives under `.pi/ordon/teams/<name>/`, and members often start work inside an isolated worktree:
 * hardcoding the default team's `.pi/ordon/...` would make `read` open another team's board/notes, or a path that does not exist at all.
 * With `paths` available, always give the current team's real absolute path (openable from inside the worktree too); without `paths`
 * (pure text-assembly call sites) fall back to the default team's old relative path.
 */
function boardHintPath(paths: StatePaths | undefined): string {
	return paths ? paths.board : `${ORDON_DIR}/board.md`;
}

function notesHintPath(
	paths: StatePaths | undefined,
	memberName: string,
	generation = 1,
	recordedSessionFile?: string,
): string | undefined {
	if (!paths) return `${ORDON_DIR}/members/${memberDirName(memberName, generation)}/notes.md`;
	// Read-side degradation: the pointer only saves a `read` call, so an escaped member directory drops the pointer instead
	// of failing the whole member context injection. The path layer still refuses every actual read/write of that file.
	try {
		return notesFile(paths, memberName, generation, recordedSessionFile);
	} catch (error) {
		if (error instanceof MemberPathEscapeError || error instanceof SessionFileEscapeError) return undefined;
		throw error;
	}
}

function taskBodyHintPath(
	paths: StatePaths | undefined,
	taskId: string,
	recorded?: string,
	expected?: string,
): string | undefined {
 // Pure text call sites without `paths` keep the old behaviour (the ledger's raw value); with `paths`, only the current team's existing body is accepted,
 // and a missing one gets no read pointer at all (`get_wf` still works, and `read` is never pointed at another team's body with the same id).
	if (!paths) return recorded;
	return taskBodyHint(paths, taskId, expected);
}

/* Compatibility with old call sites: the block text alone. */
export function buildOrdonContext(input: InjectInput): string {
	return buildOrdonState(input)?.state ?? "";
}

/**
 * Clips the `[TEAM]` visible range by the fractal org tree (the same rules apply recursively at every level: direct members and direct sub-department managers under one superior are peers):
 * - manager (whose direct superior is `parent = parentOf(dept)`, level-1 managers have `parent === undefined`, i.e. boss):
 * - upwards: the straight superior chain (parent department manager -> ... -> boss);
 * - sideways: direct members under the same parent (`siblingDirects`: level-1 managers see boss's direct members, level-2 managers see the parent department's direct staff) and other managers of sibling departments (`otherManagers`);
 * - downwards (two levels): this department's direct reports + direct sub-department managers (level 1), and the direct members/grandchild managers of direct sub-departments (level 2); level 3 is transparent;
 * - rank-and-file member of a department (direct superior is this department's manager):
 * - upwards: the straight superior chain (this manager -> parent manager -> ... -> boss);
 * - sideways: colleagues in this department (`peers`) + managers of this department's direct sub-departments (`otherManagers`); other branches or rank-and-file of sub-departments are not visible;
 * - boss's direct member (`department === ""`):
 * - upwards: `boss`;
 * - sideways: other boss direct members (`peers`) + managers of level-1 departments (`otherManagers`).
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

/** Renders the standalone `[PLAN]` section for the current task when it has unfinished steps (never enters scope; rides along on re-anchors). */
function formatCurrentPlan(tasks: readonly MemberTaskEntry[]): string | undefined {
	const { current } = taskRenderSlots(tasks);
	if (!current?.plan || current.plan.steps.length === 0) return undefined;
	const counts = planCounts(current.plan);
	if (counts.done >= counts.total) return undefined;
	const lines = ["[PLAN]"];
	for (const pLine of renderPlanTreeLines(current.plan)) {
		lines.push(sanitizeSectionPayload(pLine));
	}
	return lines.join("\n");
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

 // Task counts are unreliable during a fault (they may simply not have been read), so the 0 count is always omitted and only the ledger marker is kept.
	const headerFlags = [
		...(fault ? ["ledger=corrupt"] : [`active=${active.length}`]),
		...(fault ? [] : queued.length > 0 ? [`queued=${queued.length}`] : []),
		...(fault ? [] : review.length > 0 ? [`review=${review.length}`] : []),
	];
	const lines = [`[TASKS ${headerFlags.join(" ")}]`];
	if (fault) {
		lines.push(
			stale
				? "Task ledger is corrupt and the latest tasks cannot be read: the following is the last successfully read snapshot (possibly stale); do not claim idle, zero tasks or settled based on it; cross-check with get_wf after fixing the ledger."
				: loadedOnce
					? "Task ledger is corrupt and the task list cannot be confirmed: the last successful read saw no tasks, but new tasks may exist since; do not claim idle, zero tasks or settled based on it; cross-check with get_wf after fixing the ledger."
					: "Task ledger is corrupt and no task can be read: do not claim idle or zero tasks; fix the task ledger first, then cross-check with get_wf.",
		);
		if (!stale) return lines.join("\n");
	}

	const actionable = [...active, ...queued];
	const { current, next } = taskRenderSlots(tasks);
	const restActionable = actionable.filter((t) => t !== current && t !== next);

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
			lines.push(`  … [truncated, ${body.totalChars} chars total; full text: get_wf({ wfId: "${current.taskId}" })${fileHint}]`);
		}
		if (current.lastReworkText) {
			const rw = truncateLines(current.lastReworkText, MEMBER_TASK_MAX_CHARS);
			const rwIndented = sanitizeSectionPayload(rw.text)
				.split("\n")
				.map((line) => `  ${line}`)
				.join("\n");
			lines.push(`  [${REWORK_SECTION_MARKER}]\n${rwIndented}`);
			if (rw.truncated) {
				lines.push(`  … [truncated; full rework request: get_wf({ wfId: "${current.taskId}" })]`);
			}
		}
		if (current.parentTaskId) {
			const parentTitle = current.parentTitle ? ` · ${sanitizeSectionPayload(current.parentTitle)}` : "";
			const parentFile = current.parentTaskFile ? ` or read ${current.parentTaskFile}` : "";
			lines.push(`  Parent task: ${current.parentTaskId}${parentTitle} (details: get_wf({ wfId: "${current.parentTaskId}" })${parentFile})`);
		}
	}

	if (next) {
		const nextSummary = next.title ? sanitizeSectionPayload(next.title) : oneLine(resolveTaskGoal(next), NEXT_TASK_LINE_MAX);
		lines.push(`Next: ${next.taskId} [${next.state}] from=${next.assignerLabel} · ${nextSummary}`);
	}

	if (review.length > 0) {
		lines.push(`Pending review [pending_review]: ${review.map((t) => t.taskId).join(", ")} (awaiting finish_wf)`);
	}

	if (restActionable.length > 0) {
		lines.push(`${restActionable.length} other tasks omitted. Full list/details: get_wf()`);
	} else if (next || review.length > 0) {
		lines.push("Full task list/details: get_wf()");
	}

	return lines.join("\n");
}

/**
 * Builds the `[ORDON ACTIVE]` dynamic status block for a non-boss member (pure `[SECTION]` + a Current/Next cursor).
 */
export function buildMemberState(input: MemberInjectInput): OrdonState {
	const { member, team } = input;
	const dept = (member.department ?? "").trim();
	const tasksFault = input.tasksReadFault === true;
	const ledgerLoadedOnce = input.ledgerLoadedOnce === true;
	const isExplorer = member.role === "explorer";
	// Explorer keeps a single-task clean context: hide queued backlog and review rows so only the current active investigation
	// enters [TASKS], [NOTES], and scope (queuing future investigations never disturbs explorer's active prompt cache).
	const tasks = isExplorer
		? (() => {
			const activeOnly = input.tasks.filter((t) => t.state === "active");
			if (activeOnly.length > 0) return [activeOnly[0]!];
			return tasksFault && input.tasks.length > 0 ? [input.tasks[0]!] : [];
		})()
		: input.tasks;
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
	const lines: string[] = [`[ORDON ACTIVE ${headerFlags.join(" ")}]`];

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
 // The member-side `[TEAM]` shows the stable roster by fractal three-layer coordinates (superior / peers / subordinates) and carries no live state, preserving the cache.
	const teamLines: string[] = [];
	const isHead = Boolean(dept && member.role === "manager" && departmentBy(team, dept)?.manager === member.name);
	const spanHint = isHead ? directSpanHint(team, directReports, dept, input.spanConfig) : "";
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
	const peerDirectStaff = (
		isHead
			? siblingDirects
			: dept
				? peers.filter((p) => !(p.role === "manager" && departmentBy(team, dept)?.manager === p.name))
				: peers
	).filter((p) => !p.pool);
	if (peerDirectStaff.length > 0) {
		teamLines.push(`Peers · direct reports of ${parentLabel}: ${peerDirectStaff.map((p) => formatPeerInline(p, member.name, dups)).join(" · ")}`);
	}
	if (otherManagers.length > 0) {
		const peerDeptLabel = parentScope ? `Peers · sub-departments of ${parentScope}` : "Peers · level-1 departments";
		teamLines.push(
			`${peerDeptLabel}: ${otherManagers.map((m) => `${formatPeerInline(m, member.name, dups)}/${deptDisplayTag(team, departmentOf(m))}`).join(" · ")}`,
		);
	}
	if (isHead) {
		const ownDirectStaff = directReports.filter((p) => departmentOf(p) === dept && !p.pool);
		const ownChildManagers = directReports.filter((p) => departmentOf(p) !== dept);
		const priority = secondTier.length > 0 ? " (assign first)" : "";
		if (ownDirectStaff.length > 0) {
			teamLines.push(`Reports · ${deptDisplayTag(team, dept)} direct${priority}: ${ownDirectStaff.map((p) => formatPeerInline(p, member.name, dups)).join(" · ")}`);
		}
		const ownPoolsLine = formatPoolsLine(team, dept, `Reports · ${deptDisplayTag(team, dept)} pools${priority}`);
		if (ownPoolsLine) {
			teamLines.push(ownPoolsLine);
		}
		if (ownChildManagers.length > 0) {
			teamLines.push(
				`Reports · ${deptDisplayTag(team, dept)} sub-departments${priority}: ${ownChildManagers.map((p) => `${formatPeerInline(p, member.name, dups)}/${deptDisplayTag(team, departmentOf(p))}`).join(" · ")}`,
			);
		}
		for (const tier of secondTier) {
			teamLines.push(formatSecondTierDepartmentLine(team, tier, dups, member.name));
		}
		if (ownDirectStaff.length === 0 && !ownPoolsLine && ownChildManagers.length === 0 && secondTier.length === 0) {
			teamLines.push(
				`Reports · ${deptDisplayTag(team, dept)}: none yet (beyond tiny edits, recruit staff, pools, or sub-departments via hire and delegate)`,
			);
		}
	}
	if (spanHint) teamLines.push(spanHint);
	lines.push(`[TEAM]\n${teamLines.join("\n")}`);

	// Explorer stays strictly clean-room: withhold both [BOARD] (working notes/rework logs, including workflow boards) and [FACTS] (other members' conclusions)
	// so every investigation and independent acceptance pass starts with zero inherited verdicts.
	const board = isExplorer ? "" : (input.board ?? "").trim();
	const superiorBoard = isExplorer ? "" : isHead ? (input.parentBoard ?? "").trim() : "";
	const workflowBoards = isExplorer ? undefined : input.workflowBoards;
	const ownBoardHint = input.boardPath ?? boardHintPath(input.paths);
	let strongBoardRaw = "";
	if (isHead) {
		const boardParts: string[] = [];
		const parentLabel = input.parentBoardLabel || "superior board";
		const parentHint = input.parentBoardPath ?? boardHintPath(input.paths);
		const superiorComposed = composeLayeredBoard(workflowBoards, superiorBoard, {
			maxChars: BOARD_MAX_CHARS,
			persistentLabel: `Superior board (${parentLabel})`,
			persistentHint: `read ${parentHint}`,
			wfHintTool: "board",
			persistentOnlyPrefix: `Superior board (${parentLabel}):\n`,
		});
		strongBoardRaw = superiorComposed.raw;
		if (superiorComposed.rendered) {
			boardParts.push(superiorComposed.rendered);
		}
		if (board) {
			const cut = truncateLines(board, MANAGER_OWN_BOARD_MAX_CHARS);
			const hint = cut.truncated
				? `\n… [truncated, ${cut.totalChars} chars total; full content: board() or read ${ownBoardHint}]`
				: "";
			boardParts.push(`This department board (${dept}):\n${sanitizeSectionPayload(cut.text)}${hint}`);
		}
		if (boardParts.length > 0) {
			lines.push(`[BOARD]\n${boardParts.join("\n\n")}`);
		}
	} else {
		const leafComposed = composeLayeredBoard(workflowBoards, board, {
			maxChars: BOARD_MAX_CHARS,
			persistentLabel: dept ? `Department board (${dept})` : "Team board",
			persistentHint: `read ${ownBoardHint}`,
			wfHintTool: "get_wf",
		});
		strongBoardRaw = leafComposed.raw;
		if (leafComposed.rendered) {
			lines.push(`[BOARD]\n${leafComposed.rendered}`);
		}
	}

	const projectNotes = (input.notes ?? "").trim();
	const actionableForNotes = [
		...tasks.filter((t) => t.state === "active"),
		...tasks.filter((t) => t.state === "queued"),
	].filter((t) => Array.isArray(t.notes) && t.notes.some((item) => item.trim().length > 0));
	const taskNoteSections = actionableForNotes.map((t) => {
		const header = t.workflowId
			? `Workflow notes (${t.workflowId}${t.title ? ` · ${t.title}` : ""}):`
			: `Task notes (${t.taskId}${t.title ? ` · ${t.title}` : ""}):`;
		return `${header}\n${formatNumberedNotes(t.notes!)}`;
	});
	let combinedNotes = "";
	if (taskNoteSections.length > 0 && projectNotes) {
		combinedNotes = `${taskNoteSections.join("\n\n")}\n\nProject notes:\n${projectNotes}`;
	} else if (taskNoteSections.length > 0) {
		combinedNotes = taskNoteSections.join("\n\n");
	} else if (projectNotes) {
		combinedNotes = projectNotes;
	}
	// Prefix that the task sections (plus the `Project notes:` header) occupy inside `combinedNotes`; everything after it
	// is the project-notes text that the 800-char budget can still show.
	const notesPrefix = taskNoteSections.length > 0 && projectNotes
		? `${taskNoteSections.join("\n\n")}\n\nProject notes:\n`
		: taskNoteSections.join("\n\n");
	const notesCut = combinedNotes ? truncateLines(combinedNotes, MEMBER_NOTES_MAX_CHARS) : undefined;
	// Visible project-notes fragment: empty when task notes already fill the budget; otherwise the part of the rendered
	// (already truncated) notes that lies past the task prefix. Hashing it without any total count keeps changes beyond the
	// cut-off invisible, while any edit inside the rendered fragment moves the fingerprint.
	const visibleProjectNotes = notesCut && notesCut.text.length > notesPrefix.length ? notesCut.text.slice(notesPrefix.length) : "";
	const notesSig = visibleProjectNotes ? shortHash(visibleProjectNotes) : "";
	if (notesCut) {
		const cut = notesCut;
		let hint = "";
		if (cut.truncated) {
			const notesPointer = notesHintPath(input.paths, member.name, member.generation ?? 1, member.sessionFile);
			if (taskNoteSections.length > 0 && projectNotes) {
				const pointer = notesPointer ? `get_wf({ wfId }) / read ${notesPointer}` : "get_wf({ wfId })";
				hint = `\n… [truncated; full notes: ${pointer}]`;
			} else if (taskNoteSections.length === 1) {
				const noteScopeId = actionableForNotes[0]!.workflowId ?? actionableForNotes[0]!.taskId;
				hint = `\n… [truncated; full task notes: get_wf({ wfId: "${noteScopeId}" })]`;
			} else if (taskNoteSections.length > 1) {
				hint = "\n… [truncated; full task notes: get_wf({ wfId })]";
			} else {
				const pointer = notesPointer ? `read ${notesPointer}` : "get_wf({ wfId })";
				hint = `\n… [truncated; full notes: ${pointer}]`;
			}
		}
		lines.push(`[NOTES]\n${sanitizeSectionPayload(cut.text)}${hint}`);
	}

	const facts = isExplorer ? "" : (input.facts ?? "").trim();
	if (facts) {
		lines.push(`[FACTS]\n${sanitizeSectionPayload(facts)}`);
	}

	lines.push(
		formatMemberTasks(tasks, input.paths, { fault: tasksFault, stale: staleSnapshot, loadedOnce: ledgerLoadedOnce }),
	);

	const memberPlanSection = formatCurrentPlan(tasks);
	if (memberPlanSection) {
		lines.push(memberPlanSection);
	}

 // Member-side two-layer scope plus cache-preserving convergence metadata:
 // - strong-consistency scope: own role/department, personal/task handover notes ([NOTES]), and actionable tasks (active/queued) changes enter scope;
 // - slow-changing lazyScope: peer roster ([TEAM]), parent task titles, ALL [BOARD] views (superior/team/dept/workflow boards plus a sitting manager's own department board — so superior board edits never broadcast-pierce every in-flight subordinate's hot prefix cache; newly dispatched tasks still re-anchor immediately via [TASKS]), and pending_review ids ride along on free windows plus the 33-round fallback;
 // - taskScopeBase / taskScopeEntries: only record the slot-independent contract fingerprint of the non-task baseline and active/queued tasks,
 // letting LiveContext recognize "report(done) / finish_wf(done) pure convergence (no new task, no contract change, no cancellation)" and keep the cache without breaking the prefix;
 // - [FACTS] and [PLAN] enter no scope (they refresh naturally on the next re-anchor/task switch, so one worker finishing does not blow the whole team's in-flight cache).
	const slots = taskRenderSlots(tasks);
	const actionableTasks = tasks.filter((t) => t.state === "active" || t.state === "queued");
	const reviewTasks = tasks.filter((t) => t.state === "pending_review");
	const receivedBoardSig = renderedSignature(strongBoardRaw, BOARD_MAX_CHARS);
	const lazyOwnBoardSig = isHead ? renderedSignature(board, MANAGER_OWN_BOARD_MAX_CHARS) : "";
	// Project [NOTES]'s truncation hint only points at the file without a count: a pure length change must not drift.
	// With task notes present the block renders the truncated `combinedNotes` (task sections first), so the project-notes part
	// is already covered by `combinedNotesSig`. Fingerprinting it separately would re-anchor on project-notes changes beyond
	// the 800-char cut-off even though not a single rendered character changed (the full-notes task case).
	const projectNotesSig = taskNoteSections.length > 0 ? "" : visibleBodySignature(projectNotes, MEMBER_NOTES_MAX_CHARS);
	const taskScopeBase = [
		member.role,
		...(spanHint ? ["span:high"] : []),
		dept,
		tasksFault ? "ledger:corrupt" : "ledger:ok",
		projectNotesSig,
	].join("|");
	const taskScopeEntries: Record<string, string> = {};
	for (const t of actionableTasks) {
		// `assignerLabel` rides on every actionable task (Current/Next render `from=<assignerLabel>`): a manager hand-over
		// rewrites it and must break the pure-task-drain fingerprint so the frozen block re-anchors; keeping it slot-independent
		// also preserves the drain exception when a sibling task promotes from the omitted list into the Next/Current slot.
		taskScopeEntries[t.taskId] = [
			t.state,
			t.assignerLabel,
			shortHash(t.text),
			shortHash(t.lastReworkText ?? ""),
			shortHash(t.notes?.join("\n") ?? ""),
			t.worktreeBranch ?? "",
			t.title ?? "",
			t.parentTaskId ?? "",
		].join(":");
	}
	const combinedNotesSig = taskNoteSections.length > 0
		? visibleBodySignature(combinedNotes, MEMBER_NOTES_MAX_CHARS)
		: "";
	const scope = [
		taskScopeBase,
		...(combinedNotesSig ? [combinedNotesSig] : []),
		actionableTasks.map((t) => `${t.taskId}:${t.state}:${renderedTaskSignature(t, slots)}`).join(","),
	].join("|");
	const lazyScope = [
		visibleAll.map((m) => `${m.name}:${m.codename}:${m.role}:${m.temporary ? "T" : ""}:${m.pool ?? ""}:${m.department ?? ""}:${departmentBy(team, departmentOf(m))?.temporary ? "T" : ""}:${parentOf(team, departmentOf(m)) ?? ""}`).join(","),
		isHead ? poolsSigOf(team, dept) : "",
  // The parent task title is rendered only for Current ("parent task: ... - title"); the other entries cannot see it.
		slots.current?.parentTitle ?? "",
		receivedBoardSig,
		lazyOwnBoardSig,
		reviewTasks.map((t) => t.taskId).join(","),
	].join("|");

	return {
		state: lines.join("\n"),
		scope,
		lazyScope,
		taskScopeBase,
		taskScopeEntries,
		...(notesSig ? { notesSig } : {}),
		...(input.reanchor ? { reanchor: true } : {}),
	};
}

/* Only boss needs the boss version of the status block (members get `buildMemberState` injected on the rack side). */
export function shouldInject(inMode: boolean): boolean {
	return inMode;
}
