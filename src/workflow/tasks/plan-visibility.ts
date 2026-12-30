import { actingSuperiorOfDepartment, actingSuperiorOfMember } from "../../team/department.js";
import type { Member, Team } from "../../team/types.js";
import { bossVisibleMembers } from "../inject.js";
import type { AssignedTaskRecord, RuntimeHost } from "../runtime-types.js";

export interface BossTaskVisibility {
	visibleBossMemberNames: Set<string>;
	bossActingMembers: Member[];
	isBossActingOnTask: (rec: AssignedTaskRecord) => boolean;
}

/** Shared Boss visibility predicate for task and plan views (two-level staff plus Boss-dispatched / Boss-acting tasks). */
export function bossTaskVisibility(team: Team): BossTaskVisibility {
	const visibleBossMemberNames = new Set(bossVisibleMembers(team).allVisible.map((m) => m.name));
	const bossActingMembers = Object.values(team.members).filter(
		(m) => m.role !== "boss" && !visibleBossMemberNames.has(m.name) && actingSuperiorOfMember(team, m) === "boss",
	);
	for (const m of bossActingMembers) visibleBossMemberNames.add(m.name);
	const isBossActingOnTask = (rec: AssignedTaskRecord): boolean => {
		const assignerDept = rec.assignerDepartment?.trim();
		if (assignerDept && actingSuperiorOfDepartment(team, assignerDept) === "boss") return true;
		const targetDept = team.members[rec.target]?.department?.trim();
		if (targetDept && actingSuperiorOfDepartment(team, targetDept) === "boss") return true;
		return false;
	};
	return { visibleBossMemberNames, bossActingMembers, isBossActingOnTask };
}

export type PlanVisibilityScope = { isBoss: true } | { isBoss: false; ownerDept: string };

/**
 * Task records visible to the plan views. Boss mirrors the team-wide text tree; non-boss callers keep the
 * owner-department active-only boundary.
 */
export function visiblePlanRecordsForHost(
	host: RuntimeHost,
	scope: PlanVisibilityScope,
	bossVisibility?: BossTaskVisibility,
): AssignedTaskRecord[] {
	const records = [...host.assignedTasks.values()];
	if (!scope.isBoss) {
		const visibleMemberNames = new Set(
			Object.values(host.team.members)
				.filter((m) => (m.department ?? "").trim() === scope.ownerDept)
				.map((m) => m.name),
		);
		return records.filter(
			(rec) =>
				(rec.target === "boss" && rec.state === "active") ||
				(rec.target !== "boss" && rec.state === "active" && visibleMemberNames.has(rec.target)),
		);
	}
	const visibility = bossVisibility ?? bossTaskVisibility(host.team);
	return records.filter(
		(rec) =>
			rec.target === "boss" ||
			visibility.visibleBossMemberNames.has(rec.target) ||
			rec.assigner === "boss" ||
			visibility.isBossActingOnTask(rec),
	);
}

/** Inclusion rule for the active plan tree (a registered plan with at least one step). */
export function hasActivePlanRecord(rec: AssignedTaskRecord): boolean {
	return Boolean(rec.plan && rec.plan.steps.length > 0);
}
