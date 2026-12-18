/**
 * Regression test: legacy team.json can carry padded department manager ids (e.g. " l1 "). The rack subprocess
 * reads raw team.json instead of the foreground roster loader (which trims department.manager), so the acting
 * vacant-department lookup and the member profile view missed the seated manager: vacant departments looked
 * boss-backed and direct sub-managers/actuated workers disappeared from the manager's profile list.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { actingVacantDeptsOf, readMemberTasksFromDisk } from "../../src/rack/member-tasks.ts";
import { PROFILE_DIRECT_CHAIN_PREFIX } from "../../src/workflow/member-profile.ts";
import { freshProject } from "../helpers/fixture.ts";

function writeTeam(root: string, team: unknown): void {
	mkdirSync(root, { recursive: true });
	writeFileSync(join(root, "team.json"), JSON.stringify(team));
}

function actingFixture(tag: string, managerId: string): string {
	const { paths } = freshProject(tag);
	writeTeam(paths.root, {
		version: 1,
		departments: [
			{ name: "Core", manager: managerId, members: ["l1", "w1"] },
			{ name: "Sub", parent: "Core", manager: "", members: ["w2"] },
			{ name: "Deep", parent: "Sub", manager: "", members: ["w3"] },
			{ name: "Other", manager: "", members: ["w4"] },
		],
		members: {
			l1: { name: "l1", codename: "L1", role: "manager", department: "Core" },
			w1: { name: "w1", codename: "W1", role: "worker", department: "Core" },
			w2: { name: "w2", codename: "W2", role: "worker", department: "Sub" },
			w3: { name: "w3", codename: "W3", role: "worker", department: "Deep" },
			w4: { name: "w4", codename: "W4", role: "worker", department: "Other" },
		},
	});
	return paths.root;
}

it("actingVacantDeptsOf trims padded legacy department.manager and matches the canonical roster", () => {
	const paddedRoot = actingFixture("rack-dept-manager-acting-padded", " l1 ");
	const canonicalRoot = actingFixture("rack-dept-manager-acting-canonical", "l1");

	expect([...actingVacantDeptsOf(paddedRoot, "l1", "manager")].sort()).toEqual(["Deep", "Sub"]);
	expect([...actingVacantDeptsOf(paddedRoot, "l1", "manager")].sort()).toEqual(
		[...actingVacantDeptsOf(canonicalRoot, "l1", "manager")].sort(),
	);
	expect(actingVacantDeptsOf(paddedRoot, "l1", "manager").has("Other")).toBe(false);
});

it("readMemberTasksFromDisk keeps delegated tasks for a manager whose legacy department manager field is padded", () => {
	const paddedRoot = actingFixture("rack-dept-manager-delegated-padded", " l1 ");
	const canonicalRoot = actingFixture("rack-dept-manager-delegated-canonical", "l1");
	for (const root of [paddedRoot, canonicalRoot]) {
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
						assignerDepartment: "Sub",
						text: "delegated into vacant Sub",
						state: "active",
					},
					{
						taskId: "t-other",
						target: "w4",
						assigner: "oldlead",
						assignerLabel: "OldLead",
						assignerDepartment: "Other",
						text: "delegated outside coverage",
						state: "active",
					},
				],
			}),
		);
	}

	const paddedView = readMemberTasksFromDisk(paddedRoot, "l1", "manager");
	const canonicalView = readMemberTasksFromDisk(canonicalRoot, "l1", "manager");
	expect(paddedView).toContain("[DELEGATED TASKS 1]");
	expect(paddedView).toContain("t-sub");
	expect(paddedView).not.toContain("t-other");
	expect(paddedView).toBe(canonicalView);
});

it("manager profile view resolves padded legacy department.manager for direct sub-managers and acting-vacant members", () => {
	const buildProfileRoot = (tag: string, subManager: string, deepManager: string): string => {
		const { paths } = freshProject(tag);
		writeTeam(paths.root, {
			version: 1,
			departments: [
				{ name: "Core", manager: "lead", members: ["lead", "wcore"] },
				{ name: "Sub", parent: "Core", manager: subManager, members: ["sublead", "wsub"] },
				{ name: "Deep", parent: "Sub", manager: deepManager, members: ["deeplead", "wdeep"] },
				{ name: "Vacant", parent: "Core", manager: "   ", members: ["wvac"] },
				{ name: "Other", manager: "otherlead", members: ["otherlead", "wother"] },
			],
			members: {
				lead: { name: "lead", codename: "Lead", role: "manager", department: "Core", generation: 1 },
				wcore: { name: "wcore", codename: "WCore", role: "worker", department: "Core", generation: 1 },
				sublead: { name: "sublead", codename: "SubLead", role: "manager", department: "Sub", generation: 1 },
				wsub: { name: "wsub", codename: "WSub", role: "worker", department: "Sub", generation: 1 },
				deeplead: { name: "deeplead", codename: "DeepLead", role: "manager", department: "Deep", generation: 1 },
				wdeep: { name: "wdeep", codename: "WDeep", role: "worker", department: "Deep", generation: 1 },
				wvac: { name: "wvac", codename: "WVac", role: "worker", department: "Vacant", generation: 1 },
				otherlead: { name: "otherlead", codename: "OtherLead", role: "manager", department: "Other", generation: 1 },
				wother: { name: "wother", codename: "WOther", role: "worker", department: "Other", generation: 1 },
			},
		});
		return paths.root;
	};

	const paddedRoot = buildProfileRoot("rack-dept-manager-profiles-padded", " sublead ", " deeplead ");
	const canonicalRoot = buildProfileRoot("rack-dept-manager-profiles-canonical", "sublead", "deeplead");

	for (const root of [paddedRoot, canonicalRoot]) {
		const list = readMemberTasksFromDisk(root, "lead", "manager", undefined, 1, "profiles");
		// Direct sub-manager (padded manager id) is visible by canonical key.
		expect(list).toContain("sublead (SubLead) · manager [dept: Sub]");
		expect(list).toContain("wcore (WCore) · worker [dept: Core]");
		// Vacant dept with a blank manager is backstopped by lead, so its member is visible.
		expect(list).toContain("wvac (WVac) · worker [dept: Vacant]");
		// Seated grandchild dept and unrelated dept stay hidden.
		expect(list).not.toContain("deeplead");
		expect(list).not.toContain("wsub");
		expect(list).not.toContain("wdeep");
		expect(list).not.toContain("wother");

		const subleadDetail = readMemberTasksFromDisk(root, "lead", "manager", undefined, 1, "profiles", { member: "sublead" });
		expect(subleadDetail).not.toContain(PROFILE_DIRECT_CHAIN_PREFIX);
		expect(subleadDetail).toContain("sublead (SubLead) · manager [dept: Sub]");

		const wvacDetail = readMemberTasksFromDisk(root, "lead", "manager", undefined, 1, "profiles", { member: "wvac" });
		expect(wvacDetail).not.toContain(PROFILE_DIRECT_CHAIN_PREFIX);
		expect(wvacDetail).toContain("wvac (WVac)");

		const denied = readMemberTasksFromDisk(root, "lead", "manager", undefined, 1, "profiles", { member: "wother" });
		expect(denied).toContain(PROFILE_DIRECT_CHAIN_PREFIX);
	}

	expect(readMemberTasksFromDisk(paddedRoot, "lead", "manager", undefined, 1, "profiles")).toBe(
		readMemberTasksFromDisk(canonicalRoot, "lead", "manager", undefined, 1, "profiles"),
	);
});
