/**
 * Authorization: who may do what to whom.
 *
 * Why a separate module (instead of scattering it through runtime.handleDelegate):
 * Report H2 pointed out that the foreground lacked unified authorization — a manager's hire/fire/note/talk were each validated separately,
 * leaving gaps (hiring into other departments, firing other departments' people, writing notes to skipped-level members).
 * Now management actions go through `authorize()` first: defined once, tested once — with one deliberate exception,
 * the boss-only `boss/note.ts` silent hint (see the rule below).
 *
 * Rules (deliberately conservative: when unsure, deny):
 *  - boss / foreground: the `authorize()` layer has global fallback authority, but the Boss model-side tools (`create_task`/`talk`) additionally pass `checkBossDirectCommandGate()`, which guards the direct command chain (when a department has an incumbent manager, skipped-level assignment/chat is blocked by default; it passes automatically when the manager post is vacant, or explicitly with `overrideManager: true` for an emergency skip).
 *    `note` is the one deliberate exception: it is a silent, non-waking handover hint (it assigns nothing and starts no turn),
 *    and the boss-side tool is boss-only, so it skips both the direct-command gate and `authorize()` (the write path only
 *    validates name safety and task ownership); the member-side `member/note.ts` is the path that runs `authorize()`.
 *  - manager: may operate only its own department and direct sub-departments (`dept` supports creating sub-departments, transferring non-manager members, replacing sub-department managers and `dissolve` for empty shell direct sub-departments); hiring always goes into its own department; cannot fire itself.
 *  - worker / reviewer / explorer: no management actions.
 *  - caller not found (already fired): deny everything, so ghost members cannot keep issuing orders.
 */

import type { Member, Role, Team, ThinkingLevel } from "./types.js";
import { TeamError } from "./team.js";
import type { StewardPaths } from "../project/paths.js";
import {
	actingSuperiorOfDepartment,
	actingSuperiorOfMember,
	alignDepartments,
	ancestorManagersOf,
	checkDepartments,
	departmentAncestors,
	departmentBy,
	departmentOf,
	isDescendantDepartment,
	isSameOrDirectChildDepartment,
	locateMember,
	parentOf,
} from "./department.js";

/** Action kinds: management actions (hire/fire/note/board/dept/pool/workflow/create_wf/update_wf/finish_wf/create_task/update_task/finish_task/worktree) and conversation (talk) all go through authorization. */
export type Action = "hire" | "fire" | "note" | "board" | "dept" | "pool" | "workflow" | "create_wf" | "update_wf" | "finish_wf" | "create_task" | "update_task" | "finish_task" | "worktree" | "talk";

export interface Request {
	/** The initiator's member name (the foreground passes `"boss"`). */
	from: string;
	action: Action;
	/** The acted-on object: for hire, the department the new member joins; otherwise the target member name or `"boss"`. */
	target?: string;
	/** Target department name for hire / worktree / dept / board. */
	department?: string;
	/** Read/write mode for the board action (default `"read"`). */
	boardMode?: "read" | "write";
	/** For finish_task / update_task / rework_task, the person who originally assigned the task (only that person, an acting superior while the post is vacant, or boss may act). */
	assigner?: string;
	/** Department of the original assigner (used to decide acting-superior takeover authority while that manager post is vacant). */
	assignerDepartment?: string;
}

export interface Verdict {
	ok: boolean;
	/** Rejection reason (returned straight to the initiator, so it must speak plainly). */
	reason?: string;
	/** The Chinese original of `reason` (human-facing cards on a zh UI read it; the model side only reads `reason`). */
	reasonZh?: string;
}

/**
 * Session-generation check for a caller that writes the ledger: a foreground passes the generation it spawned the member session with, and the check must
 * run against the **team read inside this turn's lock** (`host.reload()` returns a fresh object), because a same-name rehire between the out-of-lock
 * entry check and the lock replaces the member with a new generation while the old session keeps issuing orders.
 *
 * **Convention, asserted at the type level**: the `generation` parameter is *required* (no `?`), so a call site can no longer drop it silently — every caller
 * must spell out what it means. Passing `undefined` is the explicit "this caller wears no session" marker and is reserved for:
 * 1. internal paths that act on the host's own behalf (stop/reset/cleanup), and
 * 2. the boss foreground itself (`from === "boss"`; it has no roster row, see `team.ts`'s boss-name rule).
 * A session-bearing call site (member tool / member RPC / a write issued for a member session) must pass its real generation: `undefined` there would buy
 * the stale session of a same-name rehire a free pass, so it is a bug, not a default.
 */
export function verifyActorGeneration(team: Team, from: string, generation: number | undefined): Verdict {
	if (generation === undefined) return { ok: true };
	// `boss` is the foreground principal itself (there is no roster row for it), so it is never generation-checked.
	if (from === "boss") return { ok: true };
	const live = team.members[from];
	if (!live) {
		return {
			ok: false,
			reason: `Refused: ${from} is no longer on the roster`,
			reasonZh: `拒收：成员 ${from} 已不在名册上`,
		};
	}
	if ((live.generation ?? 1) !== generation) {
		return {
			ok: false,
			reason: `Refused: the session of ${from} belongs to a previous generation; refresh the roster and retry`,
			reasonZh: `拒收：成员 ${from} 的会话属于上一代（同名重雇后已失效）；请刷新名册后重试`,
		};
	}
	return { ok: true };
}

/** Find a person: by name first, then by codename (models like to address people by codename). */
export function locate(team: Team, who: string): Member | undefined {
	return locateMember(team, who);
}

function isCurrentManager(team: Team, member: Member): boolean {
	const dept = departmentOf(member);
	return Boolean(dept && member.role === "manager" && departmentBy(team, dept)?.manager === member.name);
}

/**
 * Whether `from` is the superior of `target` (judged along the department tree's ancestor chain):
 * - `boss` / `user` is the superior of every team member;
 * - a department's current manager is the superior of its own members and of all members in descendant sub-departments;
 * - peers (including sibling managers under the same parent) or inferior → superior both return false.
 */
export function isSuperiorOf(team: Team, from: string, target: Member): boolean {
	if (from === "boss" || from === "user") return target.role !== "boss";
	const sender = team.members[from];
	if (!sender || sender.name === target.name) return false;
	if (!isCurrentManager(team, sender)) return false;
	const senderDept = departmentOf(sender);
	const targetDept = departmentOf(target);
	return targetDept === senderDept || isDescendantDepartment(team, targetDept, senderDept);
}

function isDirectReportOfManager(team: Team, managerDept: string, target: Member): boolean {
	const targetDept = departmentOf(target);
	if (targetDept === managerDept) return true;
	return isCurrentManager(team, target) && parentOf(team, targetDept) === managerDept;
}

function isSiblingManager(team: Team, callerDept: string, target: Member): boolean {
	if (!isCurrentManager(team, target)) return false;
	const targetDept = departmentOf(target);
	if (targetDept === callerDept) return false;
	return parentOf(team, targetDept) === parentOf(team, callerDept);
}

/**
 * The direct-superior scope a member belongs to in the fractal org tree (direct staff under the same parent scope and direct sub-department managers are peers):
 * - current department manager → its parent department name (a first-level manager is undefined, i.e. under boss at the top level);
 * - ordinary member → the name of its department (a member without a department is undefined, i.e. under boss at the top level).
 */
function parentGroupOf(team: Team, member: Member): string | undefined {
	const mDept = departmentOf(member);
	if (isCurrentManager(team, member)) return parentOf(team, mDept);
	return mDept || undefined;
}

function isFractalPeer(team: Team, caller: Member, target: Member): boolean {
	return caller.name !== target.name && parentGroupOf(team, caller) === parentGroupOf(team, target);
}

/**
 * Decide whether a management or collaboration action is allowed.
 *
 * Pure function: reads and writes no files and changes no state, so unit tests can build any roster they like.
 *
 * Rules:
 * - `boss`: full authority;
 * - `talk` (pure conversation, available to everyone):
 *   - a current manager → `boss`, everyone in its own department, and all other current managers;
 *   - a member reporting directly to boss (no department) → `boss`, other direct-to-boss members, and all current managers;
 *   - an ordinary member inside a department → peers in that department and that department's manager (talking to boss directly is forbidden);
 * - `create_task` (formal assignment): only `boss` and current managers; a manager may assign to its own department's members or to other current managers;
 * - `finish_task` (accept and close): only `boss` or the manager who originally assigned that task;
 * - `hire` / `fire` / `note`: only `boss` and current managers (limited to their own department; `note` may also reach other current managers).
 */
export function authorize(team: Team, request: Request): Verdict {
	const from = request.from;
	if (from === "boss") {
		if (request.action === "talk" && request.target?.trim() === "boss") {
			return { ok: false, reason: "Refused: you cannot talk to yourself" };
		}
		if (request.action === "board" && request.department?.trim()) {
			const targetDept = request.department.trim();
			if (request.boardMode === "write") {
				return { ok: false, reason: `Refused: the board of department "${targetDept}" is maintained by that department manager; boss maintains only the root board and reads direct departments' boards` };
			}
			const deptRec = departmentBy(team, targetDept);
			if (!deptRec) {
				return { ok: false, reason: `Refused: department "${targetDept}" does not exist` };
			}
			if (parentOf(team, deptRec.name) && actingSuperiorOfDepartment(team, deptRec.name) !== "boss") {
				return { ok: false, reason: `Refused: "${deptRec.name}" is a sub-department; boss only reads boards of direct top-level departments (or sub-departments managed on their behalf)` };
			}
		}
		return { ok: true };
	}

	const caller = team.members[from];
	if (!caller || caller.name !== from) return { ok: false, reason: `Refused: cannot find the sender "${from}" (maybe fired)` };
	const dept = departmentOf(caller);
	const callerIsManager = isCurrentManager(team, caller);
	const callerParent = dept ? parentOf(team, dept) : undefined;

	if (request.action === "talk") {
		const rawTarget = request.target?.trim();
		if (!rawTarget) return { ok: false, reason: "Refused: no talk target given" };
		if (rawTarget === "boss") {
			if (!dept || (callerIsManager && !callerParent) || actingSuperiorOfMember(team, caller) === "boss") {
				return { ok: true };
			}
			if (callerIsManager && callerParent) {
				return {
					ok: false,
					reason: `Refused: as manager of "${dept}" (under "${callerParent}"), use talk to reach your direct superior manager "${callerParent}" for routine matters, and report for major or urgent ones`,
				};
			}
			return {
				ok: false,
				reason: `Refused: department members may not talk to boss directly; for routine matters reach the "${dept}" manager, and use report for major or urgent ones`,
			};
		}
		const target = locate(team, rawTarget);
		if (!target) return { ok: false, reason: `Refused: no member "${rawTarget}"` };
		if (target.name === caller.name) return { ok: false, reason: "Refused: you cannot talk to yourself" };
		if (target.role === "boss") {
			if (!dept || (callerIsManager && !callerParent) || actingSuperiorOfMember(team, caller) === "boss") {
				return { ok: true };
			}
			return {
				ok: false,
				reason: `Refused: skipping levels to talk to boss is forbidden; contact your direct superior first, and use report for major or urgent matters`,
			};
		}
		const targetDept = departmentOf(target);
		const targetIsManager = isCurrentManager(team, target);
		const peer = isFractalPeer(team, caller, target);
		const targetOwnerDesc = !targetDept
			? `${target.codename} is a Boss direct report`
			: targetIsManager
				? `${target.codename} is the manager of "${targetDept}"`
				: `${target.codename} belongs to "${targetDept}"`;
		if (callerIsManager) {
			const isDirectSuperior = Boolean(callerParent && targetIsManager && targetDept === callerParent);
			const isActingUp = actingSuperiorOfMember(team, caller) === target.name;
			const isActingDown = actingSuperiorOfMember(team, target) === caller.name;
			if (
				isDirectReportOfManager(team, dept, target) ||
				isDirectSuperior ||
				isSiblingManager(team, dept, target) ||
				peer ||
				isActingUp ||
				isActingDown
			) {
				return { ok: true };
			}
			const scopeDesc = callerParent
				? `the direct superior manager "${callerParent}", your own direct reports (including direct sub-department managers), peers that also report to "${callerParent}", or sibling managers`
				: "boss, Boss direct reports, your own direct reports (including direct sub-department managers), or serving managers of other top-level departments";
			return {
				ok: false,
				reason: `Refused: as manager of "${dept}" you may only talk to ${scopeDesc}, never skip levels or cross branches to reach ${target.codename} (${targetOwnerDesc})`,
			};
		}
		if (!dept) {
			// A member reporting directly to boss: may converse with boss, first-level current managers and other Boss-direct members.
			if (peer) return { ok: true };
			return {
				ok: false,
				reason: `Refused: as a Boss direct report you may only talk to boss, serving managers of top-level departments, or other direct peers, not members of "${targetDept}" such as ${target.codename} (${targetOwnerDesc})`,
			};
		}
		// An ordinary member inside a department: its manager, its peers and its direct sub-department managers (peers); when the department manager post is vacant, temporarily talking to the acting superior (parent manager/boss) is allowed.
		if (targetDept === dept || peer || actingSuperiorOfMember(team, caller) === target.name) return { ok: true };
		return {
			ok: false,
			reason: `Refused: as a member of "${dept}" you may only talk to this department manager, department peers, or managers of this department sub-departments, not ${target.codename} (${targetOwnerDesc}; coordinate via the "${dept}" manager or your superior)`,
		};
	}

	if (request.action === "finish_task" || request.action === "update_task" || request.action === "finish_wf" || request.action === "update_wf") {
		const actionLabel =
			request.action === "update_task" || request.action === "update_wf"
				? "update the workflow with update_wf"
				: "close it with finish_wf";
		if (!callerIsManager) {
			return { ok: false, reason: `Refused: ${caller.codename} is not the serving department manager; only the assigner or boss may ${actionLabel}` };
		}
		if (request.assigner && request.assigner !== caller.name) {
			const assignerDept = request.assignerDepartment?.trim() ?? "";
			const inheritedSameDept = Boolean(assignerDept && assignerDept === dept);
			const actingForVacantDept = Boolean(
				assignerDept && actingSuperiorOfDepartment(team, assignerDept) === caller.name,
			);
			if (!inheritedSameDept && !actingForVacantDept) {
				return { ok: false, reason: `Refused: this task was assigned by ${request.assigner}; only the original assigner or boss may ${actionLabel}` };
			}
		}
		return { ok: true };
	}

	if (!callerIsManager) {
		return { ok: false, reason: `Refused: ${caller.codename} is not the serving department manager and holds no management permission` };
	}

	if (request.action === "hire") {
		const wanted = (request.department ?? dept).trim();
		if (wanted !== dept) {
			return { ok: false, reason: `Refused: you manage only "${dept}" and cannot hire into department "${wanted}"` };
		}
		return { ok: true };
	}

	if (request.action === "worktree") {
		if (request.department === undefined) {
			return { ok: false, reason: "Refused: cannot tell which department owns this worktree; cross-department isolated directories are never deleted (ask boss to handle it)" };
		}
		if (
			!isSameOrDirectChildDepartment(team, request.department, dept) &&
			actingSuperiorOfDepartment(team, request.department) !== caller.name
		) {
			const where = request.department ? `department "${request.department}"` : "boss direct reports";
			return { ok: false, reason: `Refused: this worktree belongs to ${where}; as manager of "${dept}" you may only view or clean worktrees of your own department and its direct or vacancy-managed sub-departments` };
		}
		return { ok: true };
	}

	if (request.action === "dept") {
		const targetDept = request.department?.trim();
		if (
			targetDept &&
			!isSameOrDirectChildDepartment(team, targetDept, dept) &&
			actingSuperiorOfDepartment(team, targetDept) !== caller.name
		) {
			return { ok: false, reason: `Refused: as manager of "${dept}" you may only restructure within "${dept}" and its direct or vacancy-managed sub-departments, not "${targetDept}"` };
		}
		return { ok: true };
	}

	if (request.action === "pool" || request.action === "workflow") {
		const targetDept = request.department?.trim();
		if (targetDept && targetDept !== dept) {
			return {
				ok: false,
				reason: `Refused: as manager of "${dept}" you may only manage ${request.action}s within "${dept}", not "${targetDept}"`,
			};
		}
		return { ok: true };
	}

	if (request.action === "board") {
		const targetDept = (request.department ?? dept).trim();
		if (!targetDept) {
			return { ok: false, reason: "Refused: managers cannot rewrite the root board; omit department to read and write your own department board" };
		}
		if (request.boardMode === "write") {
			if (targetDept !== dept) {
				return { ok: false, reason: `Refused: as manager of "${dept}" you may only modify your own department board, not the board of "${targetDept}"` };
			}
			return { ok: true };
		}
		const deptRec = departmentBy(team, targetDept);
		if (!deptRec) {
			return { ok: false, reason: `Refused: department "${targetDept}" does not exist` };
		}
		if (
			!isSameOrDirectChildDepartment(team, deptRec.name, dept) &&
			actingSuperiorOfDepartment(team, deptRec.name) !== caller.name
		) {
			return { ok: false, reason: `Refused: as manager of "${dept}" you may only view boards of your own department and its direct or vacancy-managed sub-departments, not "${deptRec.name}"` };
		}
		return { ok: true };
	}

	if (!request.target) return { ok: false, reason: "Refused: no target given" };
	if (request.target.trim() === "boss") {
		return { ok: false, reason: "Refused: this action cannot target boss; use report to escalate and talk for routine matters" };
	}
	const target = locate(team, request.target);
	if (!target) return { ok: false, reason: `Refused: no member "${request.target}"` };

	if (request.action === "fire") {
		if (target.name === caller.name) {
			return { ok: false, reason: "Refused: you cannot fire yourself (let boss handle it)" };
		}
		if (departmentOf(target) !== dept) {
			return { ok: false, reason: `Refused: ${target.codename} ${departmentOf(target) ? `is in "${departmentOf(target)}"` : "is a boss direct report"}, not in your "${dept}"` };
		}
		// Superiors and peer managers cannot be fired: that is the organization's hierarchy, not a private matter between colleagues.
		if (target.role === "boss" || target.role === "manager") {
			return { ok: false, reason: `Refused: ${target.codename} is ${target.role}; only boss can move people` };
		}
		return { ok: true };
	}

	if (request.action === "create_task" || request.action === "create_wf") {
		if (target.name === caller.name) return { ok: false, reason: "Refused: you cannot create_wf for yourself" };
		if (target.role === "boss") return { ok: false, reason: "Refused: you cannot create workflows for boss; use report to escalate" };
		if (
			isDirectReportOfManager(team, dept, target) ||
			isFractalPeer(team, caller, target) ||
			actingSuperiorOfMember(team, target) === caller.name
		) {
			return { ok: true };
		}
		return {
			ok: false,
			reason: `Refused: ${target.codename} ${departmentOf(target) ? `is in "${departmentOf(target)}"` : "is a boss direct report"}; a manager may only create_wf for own direct reports (including direct sub-department managers) or peers (direct reports of the same parent and sibling managers), never skip levels or cross branches`,
		};
	}

	// `note`: a manager may leave notes for its direct subordinates (including direct sub-department managers), peers (direct staff of the same parent and sibling managers) or staff of a vacant sub-department; communicating upward goes through talk/report.
	if (target.role === "boss") return { ok: false, reason: "Refused: use talk or report to communicate with boss" };
	if (
		isDirectReportOfManager(team, dept, target) ||
		isFractalPeer(team, caller, target) ||
		actingSuperiorOfMember(team, target) === caller.name
	) {
		return { ok: true };
	}
	return {
		ok: false,
		reason: `Refused: ${target.codename} ${departmentOf(target) ? `is in "${departmentOf(target)}"` : "is a boss direct report"}; you may only leave notes for your own direct reports or peers (direct reports of the same parent and sibling managers)`,
	};
}

/**
 * Direct-command gate for the Boss model tool layer (`boss/create-task.ts`, `boss/talk.ts`, `boss/update-task.ts`, `boss/rework-task.ts`):
 * - `note` (`boss/note.ts`) is deliberately NOT wired to this gate: a silent non-waking handover hint assigns no work and
 *   wakes no member, so it is exempt from this gate and from `authorize()` (boss-only tool; the member-side
 *   `member/note.ts` keeps its own `authorize()` scope);
 * - members reporting directly to boss without a department, first-level current managers, and members temporarily under Boss's direct command while superior managers are vacant are allowed through;
 * - when a target member has an incumbent manager above and `overrideManager: true` is not explicitly declared, skipped-level penetration is denied and the responsible manager for that branch is named;
 * - human foreground commands (`/steward switch`) and low-level programmatic APIs (`runtime.createTask`) do not go through this gate.
 */
export function checkBossDirectCommandGate(
	team: Team,
	targetRaw: string,
	action: "create_wf" | "update_wf" | "create_task" | "talk" | "update_task",
	overrideManager?: boolean,
): string | undefined {
	if (overrideManager === true) return undefined;
	const clean = targetRaw.trim();
	if (!clean || clean === "boss") return undefined;
	const target = locate(team, clean);
	if (!target || target.role === "boss") return undefined;
	const deptName = departmentOf(target);
	if (!deptName) return undefined;
	const dept = departmentBy(team, deptName);
	if (!dept) return undefined;
	const isDeptHead = target.role === "manager" && dept.manager === target.name;
	if (isDeptHead && !parentOf(team, dept.name)) return undefined;
	if (actingSuperiorOfMember(team, target) === "boss") return undefined;

	const ancestors = ancestorManagersOf(team, target);
	// `ancestorManagersOf` lists departments near-first (own department, then its parents), so the nearest on-duty
	// manager is the first entry whose seat is filled. Reversing this chain would name the farthest ancestor instead
	// of the target's direct superior, e.g. reporting boss→d1(m1)→d2(m2)→member as m1 rather than m2.
	const responsible = ancestors.find((item) => Boolean(item.manager));
	if (!responsible?.manager) return undefined;
	const lead = responsible.manager;
	const isAssign = action === "create_wf" || action === "create_task";
	const actionLabel =
		isAssign
			? "assign work"
			: action === "talk"
				? "talk"
				: "amend the contract of a workflow owned by";
	const actionHint =
		isAssign
			? `assign the workflow to the manager ${lead.codename}(${lead.name}) of "${responsible.department}" and let them coordinate the breakdown`
			: action === "talk"
				? `contact the manager ${lead.codename}(${lead.name}) of "${responsible.department}" directly (check progress with get_wf(); no need to wake subordinates)`
				: `coordinate with the manager ${lead.codename}(${lead.name}) of "${responsible.department}" (check progress with get_wf(); its contract and review belong to that branch)`;
	return `Refused to skip levels (${actionLabel}): ${target.codename}(${target.name}) belongs to "${dept.name}", which has a serving manager. ${actionHint}; only when that manager is unreachable or for urgent damage control may you pass overrideManager: true to intervene explicitly.`;
}

/**
 * Direct-command gate for Boss targeting a department-scoped `pool` (e.g. during rework of a department's workflow).
 * Mirrors `checkBossDirectCommandGate`: refuses when the pool's department or any ancestor department has an on-duty
 * manager unless `overrideManager: true`; passes automatically for boss-root pools or when all ancestor seats are vacant.
 */
export function checkBossDirectPoolGate(
	team: Team,
	pool: { name: string; department: string },
	action: "create_wf" | "update_wf" | "create_task" | "update_task",
	overrideManager?: boolean,
): string | undefined {
	if (overrideManager === true) return undefined;
	const deptName = pool.department.trim();
	if (!deptName) return undefined;
	const dept = departmentBy(team, deptName);
	if (!dept) return undefined;
	const chainDepts = [dept, ...departmentAncestors(team, dept.name)];
	let responsible: { department: string; manager: Member } | undefined;
	for (const d of chainDepts) {
		const lead = d.manager ? team.members[d.manager] : undefined;
		if (lead && lead.role === "manager" && departmentOf(lead) === d.name) {
			responsible = { department: d.name, manager: lead };
			break;
		}
	}
	if (!responsible) return undefined;
	const lead = responsible.manager;
	const isAssign = action === "create_wf" || action === "create_task";
	const actionLabel = isAssign ? "assign work" : "amend the contract of a workflow owned by";
	const actionHint = isAssign
		? `assign the workflow to the manager ${lead.codename}(${lead.name}) of "${responsible.department}" and let them coordinate the breakdown`
		: `coordinate with the manager ${lead.codename}(${lead.name}) of "${responsible.department}" (check progress with get_wf(); its contract and review belong to that branch)`;
	return `Refused to skip levels (${actionLabel}): pool "${pool.name}" belongs to "${dept.name}", which has a serving manager. ${actionHint}; only when that manager is unreachable or for urgent damage control may you pass overrideManager: true to intervene explicitly.`;
}

/** Fix the department of a hire request (default = the initiator's department). */
export function hireDepartment(team: Team, from: string, requested: string | undefined): string {
	return (requested ?? team.members[from]?.department ?? "").trim();
}

/**
 * Put a batch of people really on the roster (H2/M8's landing point).
 *
 * Department membership and managers are owned by `src/team/department.ts`; this does only two things:
 * place the people first, then align the department's `members` index and "is the manager still on duty".
 * Seating is explicit (`hireMember`'s manager / manager-role path, or `appointManager()`): a batch that merely hires
 * ordinary members into a department whose lead is vacant must not re-seat the manager-role member left there —
 * that would bypass `appointManager()`'s previous-manager demotion, session rebind and notification.
 * runtime and unit tests call the same function, so a regression like "hired but not in a department" is caught by tests.
 */
export function applyHire(
	team: Team,
	paths: StewardPaths,
	inputs: Array<{
		name: string;
		codename?: string;
		role: Role;
		department: string;
		parentDepartment?: string;
		manager?: string;
		model?: string;
		thinkingLevel?: ThinkingLevel;
		temporary?: boolean;
		departmentTemporary?: boolean;
		pool?: string;
	}>,
	hired: (t: Team, p: StewardPaths, i: typeof inputs) => Member[],
	options?: { maxDepth?: number; warnings?: string[] },
): Member[] {
	// Confirm before placing that this batch cannot create a department without a manager (throwing after that would leave half a batch placed).
	// Callers (runtime) usually checked once already; this covers direct applyHire callers.
	const guard = checkDepartments(team, inputs, { maxDepth: options?.maxDepth });
	if (!guard.ok) throw new TeamError(guard.reason, paths.team);
	const added = hired(team, paths, inputs);
	// No post-batch seating scan here: `alignDepartments()` reports a still-unseated manager-role member instead of
	// appointing it (the warnings are forwarded by the runtime), and the explicit paths above keep doing the real seating.
	alignDepartments(team, options?.warnings);
	return added;
}
