/**
 * Regression test: the rack subprocess reads raw team.json and task ledger files (it cannot use the foreground
 * roster/task-store normalization), so legacy padded department names (e.g. " Sub ") used to miss the
 * acting-vacant lookup and the delegated-task filters behind get_task and wait. Rack-side reads now trim those
 * keys while preserving absent and explicit empty-string assignerDepartment semantics.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
	actingVacantDeptsOf,
	isDelegatedDiskTask,
	readDiskManagerWaitOwnership,
	readDiskTaskLedger,
	readMemberTasksFromDisk,
} from "../../src/rack/member-tasks.ts";
import { checkMemberWait } from "../../src/rack/rack-protocol.ts";
import { PROFILE_DIRECT_CHAIN_PREFIX, profileKey } from "../../src/workflow/member-profile.ts";
import { freshProject } from "../helpers/fixture.ts";

/** Build a legacy roster whose department names, parents and member departments all carry surrounding blanks. */
function legacyPaddedTeam(tag: string): { root: string } {
	const { paths } = freshProject(tag);
	mkdirSync(paths.root, { recursive: true });
	writeFileSync(
		join(paths.root, "team.json"),
		JSON.stringify({
			version: 1,
			departments: [
				{ name: " Core ", manager: "l1", members: ["l1", "w1"] },
				{ name: " Sub ", parent: " Core ", manager: "", members: ["w2"] },
				{ name: " Deep ", parent: " Sub ", manager: "", members: ["w3"] },
				{ name: " Other ", manager: "", members: ["w4"] },
			],
			members: {
				l1: { name: "l1", codename: "L1", role: "manager", department: " Core " },
				w1: { name: "w1", codename: "W1", role: "worker", department: " Core " },
				w2: { name: "w2", codename: "W2", role: "worker", department: " Sub " },
				w3: { name: "w3", codename: "W3", role: "worker", department: " Deep " },
				w4: { name: "w4", codename: "W4", role: "worker", department: " Other " },
			},
		}),
	);
	return { root: paths.root };
}

it("actingVacantDeptsOf matches padded legacy department names, parents and member departments by canonical key", () => {
	const { root } = legacyPaddedTeam("rack-dept-normalization-team");
	const acting = actingVacantDeptsOf(root, "l1", "manager");
	expect([...acting].sort(), "l1 seated in padded Core backstops padded vacant Sub and its descendant Deep").toEqual([
		"Deep",
		"Sub",
	]);
	expect(acting.has("Sub")).toBe(true);
	expect(acting.has("Deep")).toBe(true);
	expect(acting.has("Other"), "top-level vacant Other is boss-backed, not l1-backed").toBe(false);
	expect(actingVacantDeptsOf(root, "l1", "worker").size, "only managers can act as vacant-department supervisors").toBe(0);
});

it("manager profile section normalizes padded legacy departments for direct sub-managers, deptModules aggregation and scope checks", () => {
	const { paths } = freshProject("rack-dept-normalization-profiles");
	const root = paths.root;
	mkdirSync(root, { recursive: true });
	writeFileSync(
		join(root, "team.json"),
		JSON.stringify({
			version: 1,
			departments: [
				{ name: " Core ", manager: "lead", members: ["lead", "wcore"] },
				{ name: " Sub ", parent: " Core ", manager: "sublead", members: ["sublead", "wsub"] },
				{ name: " Deep ", parent: " Sub ", manager: "deeplead", members: ["deeplead", "wdeep"] },
				{ name: "Alpha ", parent: " Core ", manager: "alphalead", members: ["alphalead"] },
				{ name: " Zebra ", parent: " Core ", manager: "zebralead", members: ["zebralead"] },
				{ name: " Other ", manager: "otherlead", members: ["otherlead", "wother"] },
				{ name: "   ", manager: "ghost", members: [] },
			],
			members: {
				lead: { name: "lead", codename: "Lead", role: "manager", department: " Core ", generation: 1 },
				wcore: { name: "wcore", codename: "WCore", role: "worker", department: " Core ", generation: 1 },
				sublead: { name: "sublead", codename: "SubLead", role: "manager", department: " Sub ", generation: 1 },
				wsub: { name: "wsub", codename: "WSub", role: "worker", department: " Sub ", generation: 1 },
				deeplead: { name: "deeplead", codename: "DeepLead", role: "manager", department: " Deep ", generation: 1 },
				wdeep: { name: "wdeep", codename: "WDeep", role: "worker", department: " Deep ", generation: 1 },
				alphalead: { name: "alphalead", codename: "AlphaLead", role: "manager", department: "Alpha ", generation: 1 },
				zebralead: { name: "zebralead", codename: "ZebraLead", role: "manager", department: " Zebra ", generation: 1 },
				otherlead: { name: "otherlead", codename: "OtherLead", role: "manager", department: " Other ", generation: 1 },
				wother: { name: "wother", codename: "WOther", role: "worker", department: " Other ", generation: 1 },
			},
		}),
	);
	const profileRecord = (name: string, modules: Record<string, { count: number; lastAt: number }>) => ({
		name,
		generation: 1,
		doneCount: 1,
		firstPassCount: 1,
		reworkCount: 0,
		modules,
		recentTasks: [],
		updatedAt: 1_000,
	});
	writeFileSync(
		join(root, "member-profiles.json"),
		JSON.stringify({
			version: 1,
			profiles: {
				[profileKey("wcore", 1)]: profileRecord("wcore", { api: { count: 5, lastAt: 1_000 } }),
				[profileKey("sublead", 1)]: profileRecord("sublead", { workflow: { count: 2, lastAt: 1_000 } }),
				[profileKey("wsub", 1)]: profileRecord("wsub", { workflow: { count: 1, lastAt: 1_000 } }),
				[profileKey("wdeep", 1)]: profileRecord("wdeep", { tui: { count: 4, lastAt: 1_000 } }),
				[profileKey("wother", 1)]: profileRecord("wother", { docs: { count: 9, lastAt: 1_000 } }),
			},
		}),
	);

	const list = readMemberTasksFromDisk(root, "lead", "manager", undefined, 1, "profiles");
	expect(list).toContain("sublead (SubLead) · manager [dept: Sub]");
	expect(list).toContain("wcore (WCore) · worker [dept: Core]");
	expect(list, "blank legacy department name is skipped").not.toContain("ghost");
	// Direct sub-managers sort by trimmed department (Alpha < Zebra) rather than raw padded keys (" Zebra " < "Alpha ").
	expect(list).toContain("alphalead (AlphaLead) · manager [dept: Alpha]");
	expect(list).toContain("zebralead (ZebraLead) · manager [dept: Zebra]");
	expect(list.indexOf("alphalead")).toBeLessThan(list.indexOf("zebralead"));
	expect(list).not.toContain("docs");
	expect(list).not.toContain("wsub");
	expect(list).not.toContain("wdeep");
	expect(list).not.toContain("wother");
	expect(list).not.toContain("deeplead");

	// Descendant workers across Sub and Deep aggregate into the sitting manager's deptModules; sibling Other stays out.
	const leadDetail = readMemberTasksFromDisk(root, "lead", "manager", undefined, 1, "profiles", { member: "lead" });
	expect(leadDetail).toContain("lead (Lead) · manager [dept: Core]");
	expect(leadDetail).toContain("dept modules:");
	expect(leadDetail).toMatch(/api\s+5 tasks/);
	expect(leadDetail).toMatch(/tui\s+4 tasks/);
	expect(leadDetail).toMatch(/workflow\s+3 tasks/);
	expect(leadDetail).not.toContain("docs");

	// Module filter matches the sitting sub-manager through descendant-aggregated deptModules (Deep's tui rolls up into Sub).
	const byModule = readMemberTasksFromDisk(root, "lead", "manager", undefined, 1, "profiles", { module: "tui" });
	expect(byModule).toContain("sublead (SubLead)");

	// Requesting a direct sub-manager must not be rejected as outside the reporting scope.
	const subleadDetail = readMemberTasksFromDisk(root, "lead", "manager", undefined, 1, "profiles", { member: "sublead" });
	expect(subleadDetail).not.toContain(PROFILE_DIRECT_CHAIN_PREFIX);
	expect(subleadDetail).toContain("sublead (SubLead) · manager [dept: Sub]");
	expect(subleadDetail).toContain("dept modules:");
	expect(subleadDetail).toContain("tui");

	// Non-direct members (sibling dept, grandchild manager, worker elsewhere) remain rejected.
	for (const hidden of ["wother", "deeplead", "otherlead"]) {
		const denied = readMemberTasksFromDisk(root, "lead", "manager", undefined, 1, "profiles", { member: hidden });
		expect(denied, `${hidden} is outside lead's direct scope`).toContain(PROFILE_DIRECT_CHAIN_PREFIX);
	}
});

it("readDiskTaskLedger trims assignerDepartment in v2 and legacy ledgers while preserving undefined and empty-string semantics", () => {
	const { root } = legacyPaddedTeam("rack-dept-normalization-ledger");
	writeFileSync(
		join(root, "tasks.json"),
		JSON.stringify({
			version: 2,
			tasks: [
				{
					taskId: "t-padded",
					target: "w2",
					assigner: "oldlead",
					assignerLabel: "OldLead",
					assignerDepartment: " Sub ",
					text: "legacy delegated task",
					state: "active",
				},
				{
					taskId: "t-empty",
					target: "w9",
					assigner: "boss",
					assignerDepartment: "",
					text: "explicit empty department",
					state: "active",
				},
				{
					taskId: "t-missing",
					target: "w9",
					assigner: "boss",
					text: "missing department",
					state: "active",
				},
			],
		}),
	);
	const read = readDiskTaskLedger(root);
	expect(read.ok).toBe(true);
	if (!read.ok) return;
	const byId = new Map(read.tasks.map((record) => [record.taskId, record]));
	expect(byId.get("t-padded")?.assignerDepartment).toBe("Sub");
	expect(byId.get("t-empty")?.assignerDepartment, "explicit empty string stays empty").toBe("");
	expect(Object.hasOwn(byId.get("t-empty") ?? {}, "assignerDepartment"), "explicit empty string stays present").toBe(true);
	expect(byId.get("t-missing")?.assignerDepartment, "missing department stays undefined").toBeUndefined();
	expect(Object.hasOwn(byId.get("t-missing") ?? {}, "assignerDepartment"), "missing department stays absent").toBe(false);

	const legacy = freshProject("rack-dept-normalization-legacy-ledger");
	writeFileSync(
		legacy.paths.assignedTasks,
		JSON.stringify({
			version: 1,
			tasks: [
				{
					taskId: "t-legacy-padded",
					target: "w2",
					assigner: "oldlead",
					assignerLabel: "OldLead",
					assignerDepartment: " Sub ",
					text: "legacy assigned-tasks row",
					state: "active",
				},
			],
		}),
	);
	const legacyRead = readDiskTaskLedger(legacy.paths.root);
	expect(legacyRead.ok).toBe(true);
	if (!legacyRead.ok) return;
	expect(legacyRead.tasks[0]?.assignerDepartment, "legacy assigned-tasks rows also normalize").toBe("Sub");
});

it("get_task and wait see delegated tasks by canonical department key from padded legacy team.json and task ledger", () => {
	const { root } = legacyPaddedTeam("rack-dept-normalization-delegated");
	writeFileSync(
		join(root, "tasks.json"),
		JSON.stringify({
			version: 2,
			tasks: [
				{
					taskId: "t-padded",
					target: "w2",
					assigner: "oldlead",
					assignerLabel: "OldLead",
					assignerDepartment: " Sub ",
					text: "delegated via padded ledger department",
					state: "active",
				},
				{
					taskId: "t-canonical",
					target: "w3",
					assigner: "oldlead",
					assignerLabel: "OldLead",
					assignerDepartment: "Deep",
					text: "delegated via canonical ledger department",
					state: "active",
				},
				{
					taskId: "t-other",
					target: "w4",
					assigner: "oldlead",
					assignerLabel: "OldLead",
					assignerDepartment: " Other ",
					text: "delegated outside l1 coverage",
					state: "active",
				},
			],
		}),
	);

	const acting = actingVacantDeptsOf(root, "l1", "manager");
	const read = readDiskTaskLedger(root);
	expect(read.ok).toBe(true);
	if (!read.ok) return;
	const delegated = read.tasks.filter((record) => isDelegatedDiskTask(record, "l1", acting));
	expect(delegated.map((record) => record.taskId).sort()).toEqual(["t-canonical", "t-padded"]);

	// get_task delegated view: both canonical and padded department rows are visible, the uncovered one is not.
	const managerView = readMemberTasksFromDisk(root, "l1", "manager");
	expect(managerView).toContain("[DELEGATED TASKS 2]");
	expect(managerView).toContain("t-padded");
	expect(managerView).toContain("t-canonical");
	expect(managerView).not.toContain("t-other");
	const paddedDetail = readMemberTasksFromDisk(root, "l1", "manager", "t-padded");
	expect(paddedDetail).toContain("[TASK t-padded]");
	expect(paddedDetail).toContain("Owner: w2");

	// wait validation consumes the same delegated rows: requested in-flight task matches, uncovered one rejects.
	expect(
		checkMemberWait({
			role: "manager",
			awaitingReply: false,
			delegatedTasks: delegated,
			requestedTasks: ["t-padded"],
		}).allowed,
		"wait must accept a delegated task matched through the canonical trimmed department key",
	).toBe(true);
	expect(
		checkMemberWait({
			role: "manager",
			awaitingReply: false,
			delegatedTasks: delegated,
			requestedTasks: ["t-other"],
		}).allowed,
		"wait must keep rejecting a task outside the acting-vacant departments",
	).toBe(false);
	// Defensive trim at the delegated comparison: a raw unnormalized row still matches canonical acting keys.
	expect(
		isDelegatedDiskTask({ target: "w2", assigner: "oldlead", assignerDepartment: " Sub " }, "l1", acting),
		"delegated comparison trims the task's assignerDepartment",
	).toBe(true);
});

it("rack wait ownership inherits same-department workflows after manager replacement and acting-vacant workflows/tasks", () => {
	const { paths } = freshProject("rack-wait-ownership-inheritance");
	const root = paths.root;
	mkdirSync(root, { recursive: true });
	writeFileSync(
		join(root, "team.json"),
		JSON.stringify({
			version: 1,
			departments: [
				{ name: "Core", manager: "l1", members: ["l1"] },
				{ name: "Sub", parent: "Core", manager: "", members: ["w2"] },
				{ name: "Eng", manager: "m2", members: ["m2", "w1"] },
				{ name: "Other", manager: "o1", members: ["o1"] },
			],
			members: {
				l1: { name: "l1", codename: "L1", role: "manager", department: "Core" },
				m2: { name: "m2", codename: "M2", role: "manager", department: "Eng" },
				o1: { name: "o1", codename: "O1", role: "manager", department: "Other" },
				w1: { name: "w1", codename: "W1", role: "worker", department: "Eng" },
				w2: { name: "w2", codename: "W2", role: "worker", department: "Sub" },
			},
		}),
	);
	const wf = (id: string, owner: string, ownerDepartment: string, status: string) => ({
		version: 3,
		id,
		owner,
		ownerDepartment,
		status,
		nodes: {},
		edges: [],
	});
	writeFileSync(
		join(root, "workflows.json"),
		JSON.stringify({
			version: 3,
			workflows: {
				"wf-inherited-running": wf("wf-inherited-running", "m1", "Eng", "running"),
				"wf-inherited-settle": wf("wf-inherited-settle", "m1", "Eng", "awaiting_settlement"),
				"wf-sub-running": wf("wf-sub-running", "oldlead", "Sub", "running"),
				"wf-sub-blocked": wf("wf-sub-blocked", "oldlead", "Sub", "blocked"),
				"wf-foreign": wf("wf-foreign", "o1", "Other", "running"),
			},
		}),
	);
	writeFileSync(
		join(root, "tasks.json"),
		JSON.stringify({
			version: 2,
			tasks: [
				{
					taskId: "t-sub",
					target: "w2",
					assigner: "oldlead",
					assignerLabel: "OldLead",
					assignerDepartment: " Sub ",
					text: "acting-vacant delegated",
					state: "active",
				},
				{
					taskId: "t-eng",
					target: "w1",
					assigner: "m2",
					assignerLabel: "M2",
					assignerDepartment: "Eng",
					text: "direct delegated",
					state: "active",
				},
				{
					taskId: "t-other",
					target: "w1",
					assigner: "o1",
					assignerLabel: "O1",
					assignerDepartment: "Other",
					text: "foreign delegated",
					state: "active",
				},
			],
		}),
	);
	const read = readDiskTaskLedger(root);
	expect(read.ok).toBe(true);
	if (!read.ok) return;

	// m2 replaced m1 as Eng's manager: the workflow m1 owned (ownerDepartment Eng) stays in m2's wait scope.
	const eng = readDiskManagerWaitOwnership(root, "m2", "manager", read.tasks);
	expect(eng.ownedWorkflows.map((w) => w.id).sort()).toEqual(["wf-inherited-running", "wf-inherited-settle"]);
	expect(eng.delegatedTasks.map((t) => t.taskId).sort()).toEqual(["t-eng"]);
	expect(
		checkMemberWait({
			role: "manager",
			awaitingReply: false,
			delegatedTasks: eng.delegatedTasks,
			activeWorkflowIds: new Set(eng.ownedWorkflows.filter((w) => w.status === "running").map((w) => w.id)),
			awaitingSettlementWorkflowIds: eng.ownedWorkflows
				.filter((w) => w.status === "awaiting_settlement")
				.map((w) => w.id),
			requestedTasks: ["wf-inherited-running"],
		}).allowed,
		"an inherited running workflow is a valid explicit wait target for the replacement manager",
	).toBe(true);
	expect(
		checkMemberWait({
			role: "manager",
			awaitingReply: false,
			delegatedTasks: eng.delegatedTasks,
			awaitingSettlementWorkflowIds: eng.ownedWorkflows
				.filter((w) => w.status === "awaiting_settlement")
				.map((w) => w.id),
		}).allowed,
		"an inherited awaiting_settlement workflow still blocks a bare wait()",
	).toBe(false);

	// l1 heads Core and backstops its vacant child Sub: oldlead's Sub workflows and delegated task belong to l1.
	const core = readDiskManagerWaitOwnership(root, "l1", "manager", read.tasks);
	expect(core.ownedWorkflows.map((w) => w.id).sort()).toEqual(["wf-sub-blocked", "wf-sub-running"]);
	expect(core.delegatedTasks.map((t) => t.taskId)).toEqual(["t-sub"]);
	expect(
		checkMemberWait({
			role: "manager",
			awaitingReply: false,
			delegatedTasks: core.delegatedTasks,
			activeWorkflowIds: new Set(core.ownedWorkflows.filter((w) => w.status === "running").map((w) => w.id)),
			requestedWorkflowId: "wf-sub-running",
		}).allowed,
		"the acting-vacant manager can wait on the vacant department's running workflow",
	).toBe(true);
	expect(
		checkMemberWait({
			role: "manager",
			awaitingReply: false,
			delegatedTasks: core.delegatedTasks,
			activeWorkflowIds: new Set(core.ownedWorkflows.filter((w) => w.status === "running").map((w) => w.id)),
			blockedWorkflowIds: core.ownedWorkflows.filter((w) => w.status === "blocked").map((w) => w.id),
		}).allowed,
		"the acting-vacant manager's bare wait() is refused while an inherited workflow is blocked",
	).toBe(false);
	expect(
		readDiskManagerWaitOwnership(root, "w1", "worker", read.tasks),
		"non-managers never gain wait ownership",
	).toEqual({ actingVacantDepts: new Set(), delegatedTasks: [], ownedWorkflows: [] });
});
