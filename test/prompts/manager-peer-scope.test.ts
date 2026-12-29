import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { ROLE_PROMPTS, rolePrompt } from "../../src/prompts/roles.ts";
import { createTalkTool } from "../../src/tools/member/talk.ts";
import { createWfToolDocs, memberCreateWfParametersSchema } from "../../src/tools/wf-schema.ts";
import { authorize } from "../../src/team/authz.ts";
import type { Member, Team } from "../../src/team/types.ts";
import { fixtureTeam } from "../helpers/team-factory.ts";

function addMember(team: Team, name: string, codename: string, role: Member["role"], department: string): Member {
	const member: Member = {
		name,
		codename,
		role,
		department,
		hiredAt: "",
		sessionFile: "",
		generation: 1,
	};
	team.members[name] = member;
	return member;
}

function peerTeam(): Team {
	const team = fixtureTeam();
	addMember(team, "free", "Free", "worker", "");
	addMember(team, "sm", "Sam", "manager", "unit");
	addMember(team, "sm2", "Sue", "manager", "unit2");
	addMember(team, "sw", "Wen", "worker", "unit");
	team.departments.push(
		{ name: "unit", manager: "sm", members: ["sm", "sw"], parent: "docs" },
		{ name: "unit2", manager: "sm2", members: ["sm2"], parent: "docs" },
	);
	return team;
}

it("prompts: manager peer talk/create_task scope matches authorize() for top-level and sub-department managers", () => {
	const team = peerTeam();
	// Top-level managers reach peer Boss-direct members and sibling top-level managers.
	expect(authorize(team, { from: "dm", action: "talk", target: "free" }).ok, "top-level manager talk to Boss-direct peer").toBeTruthy();
	expect(authorize(team, { from: "dm", action: "create_task", target: "free" }).ok, "top-level manager create_task to Boss-direct peer").toBeTruthy();
	expect(authorize(team, { from: "dm", action: "talk", target: "cm" }).ok, "top-level manager talk to sibling manager").toBeTruthy();
	expect(authorize(team, { from: "dm", action: "create_task", target: "cm" }).ok, "top-level manager create_task to sibling manager").toBeTruthy();
	// Sub-department managers reach parent-department colleagues and sibling managers under the same parent.
	expect(authorize(team, { from: "sm", action: "talk", target: "dw" }).ok, "sub-manager talk to parent-department colleague").toBeTruthy();
	expect(authorize(team, { from: "sm", action: "create_task", target: "dw" }).ok, "sub-manager create_task to parent-department colleague").toBeTruthy();
	expect(authorize(team, { from: "sm", action: "talk", target: "sm2" }).ok, "sub-manager talk to sibling manager").toBeTruthy();
	expect(authorize(team, { from: "sm", action: "create_task", target: "sm2" }).ok, "sub-manager create_task to sibling manager").toBeTruthy();
	// But never upward via create_task, to boss as a sub-manager, or across levels/branches.
	expect(authorize(team, { from: "sm", action: "talk", target: "dm" }).ok, "sub-manager talk to direct superior").toBeTruthy();
	expect(!authorize(team, { from: "sm", action: "create_task", target: "dm" }).ok, "sub-manager must not create_task upward").toBeTruthy();
	expect(!authorize(team, { from: "sm", action: "talk", target: "free" }).ok, "sub-manager must not talk across levels to Boss-direct members").toBeTruthy();
	expect(!authorize(team, { from: "sm", action: "create_task", target: "free" }).ok, "sub-manager must not create_task across levels").toBeTruthy();
	expect(!authorize(team, { from: "sm", action: "talk", target: "boss" }).ok, "sub-manager must not talk to boss directly").toBeTruthy();
	expect(!authorize(team, { from: "sm", action: "talk", target: "cw" }).ok, "sub-manager must not talk to another branch").toBeTruthy();
});

it("prompts: ordinary department member talkScope matches authorize() for sub-department managers and vacant-post acting superiors", () => {
	const team = peerTeam();
	// A member may talk within their department, including the sitting manager of a direct sub-department.
	expect(authorize(team, { from: "dw", action: "talk", target: "dm" }).ok, "member talk to own department manager").toBeTruthy();
	expect(authorize(team, { from: "dw", action: "talk", target: "sm" }).ok, "member talk to sitting manager of a direct sub-department").toBeTruthy();
	expect(!authorize(team, { from: "dw", action: "talk", target: "boss" }).ok, "member must not talk to boss while the manager post is filled").toBeTruthy();
	expect(!authorize(team, { from: "dw", action: "talk", target: "cw" }).ok, "member must not talk across branches").toBeTruthy();
	// With a vacant post the acting superior (nearest seated ancestor manager, or boss) is reachable.
	const unit = team.departments.find((d) => d.name === "unit")!;
	unit.manager = "";
	expect(authorize(team, { from: "sw", action: "talk", target: "dm" }).ok, "member talk to acting superior when own manager post is vacant").toBeTruthy();
	const docs = team.departments.find((d) => d.name === "docs")!;
	docs.manager = "";
	expect(authorize(team, { from: "sw", action: "talk", target: "boss" }).ok, "member talk to boss when boss is the acting superior").toBeTruthy();

	const memberTalk = createTalkTool(1, "worker", "docs", () => true);
	expect(memberTalk.description).toContain('the "docs" department manager');
	expect(memberTalk.description).toContain("sitting manager of a direct sub-department");
	expect(memberTalk.description).toContain("acting superior, possibly boss, while the manager chain above you is vacant");
	expect(memberTalk.description).toContain("must never talk to boss directly otherwise");
	expect(memberTalk.description).toContain("deliver for finished work");
	expect(memberTalk.description).not.toMatch(/for progress,.*submission/i);

	const memberPrompt = rolePrompt(peerTeam(), team.members["dw"]!);
	expect(memberPrompt).toContain("Allowed recipients are listed in the `talk` tool description");
	expect(memberPrompt).not.toContain("{{talkScope}}");
});

it("prompts & tools: create_wf and talk tools own peer/superior reach under vertical SSOT while manager.md inherits org-axioms", () => {
	const managerPrompt = ROLE_PROMPTS.manager;
	expect(managerPrompt).not.toMatch(/\{\{(?:orgAxioms|wfControls|goalScope|singleShortcutScope)\}\}/);
	expect(managerPrompt).toContain("never skip a sitting `manager`");
	expect(managerPrompt).not.toContain("`create_task`, `update_task`, `rework_task`, and `talk` target only");

	const fullMgrPrompt = rolePrompt(peerTeam(), peerTeam().members["dm"]!);
	expect(fullMgrPrompt).toContain("Allowed recipients are listed in the `talk` tool description");

	const memberCreateWfDocs = createWfToolDocs("member");
	expect(memberCreateWfDocs.description).toContain("direct report/department/peer/pool");
	const targetDesc = (memberCreateWfParametersSchema.properties as Record<string, { description?: string }>).target?.description ?? "";
	expect(targetDesc).toContain("Direct subordinate, dept, peer, or pool");

	const subMgrTalk = createTalkTool(1, "manager", "unit", () => true, undefined, "docs");
	expect(subMgrTalk.description).toContain('parent "docs" colleagues');
	expect(subMgrTalk.description).toContain('sibling managers of "docs"');
	expect(subMgrTalk.description).toContain('parent "docs" manager');

	const topMgrTalk = createTalkTool(1, "manager", "docs", () => true);
	expect(topMgrTalk.description).toContain("boss-direct colleagues");
	expect(topMgrTalk.description).toContain("sibling managers of other top-level departments");
});

it("prompts & talk tool: manager vacant sub-department acting-down and sub-manager vacant-parent acting-up match authorize()", () => {
	const team = peerTeam();
	// While direct sub-department "unit" has a sitting manager ("sm"), parent manager "dm" cannot skip past "sm" to "sw".
	expect(authorize(team, { from: "dm", action: "talk", target: "sw" }).ok, "parent manager must not talk past a sitting sub-manager").toBe(false);
	expect(authorize(team, { from: "dm", action: "create_task", target: "sw" }).ok, "parent manager must not create_task past a sitting sub-manager").toBe(false);
	expect(authorize(team, { from: "dm", action: "note", target: "sw" }).ok, "parent manager must not note past a sitting sub-manager").toBe(false);

	// Once "unit" becomes vacant, parent manager "dm" acts down directly over "sw" for talk, create_task, and note.
	const unit = team.departments.find((d) => d.name === "unit")!;
	unit.manager = "";
	expect(authorize(team, { from: "dm", action: "talk", target: "sw" }).ok, "parent manager acting down may talk to vacant sub-department staff").toBe(true);
	expect(authorize(team, { from: "dm", action: "create_task", target: "sw" }).ok, "parent manager acting down may create_task for vacant sub-department staff").toBe(true);
	expect(authorize(team, { from: "dm", action: "note", target: "sw" }).ok, "parent manager acting down may note vacant sub-department staff").toBe(true);

	// Separately, if parent department "docs" becomes vacant, sub-manager "sm" acts up to boss.
	const actingUpTeam = peerTeam();
	expect(authorize(actingUpTeam, { from: "sm", action: "talk", target: "boss" }).ok, "sub-manager cannot talk to boss while parent manager is seated").toBe(false);
	actingUpTeam.departments.find((d) => d.name === "docs")!.manager = "";
	expect(authorize(actingUpTeam, { from: "sm", action: "talk", target: "boss" }).ok, "sub-manager may talk to boss when parent manager post is vacant").toBe(true);

	// `member/talk.ts` owns dynamic vacant acting-down / acting-up recipient whitelists; `manager.md` stays free of hand-copied whitelists.
	const rawManagerPrompt = readFileSync(join(process.cwd(), "src/prompts/manager.md"), "utf8");
	expect(rawManagerPrompt).not.toContain("sibling managers");
	expect(rawManagerPrompt).not.toContain("or to grandchildren");

	const mgrTalk = createTalkTool(1, "manager", "docs", () => true);
	expect(mgrTalk.description).toContain("acting superior up to boss while superior manager seats are vacant");
	expect(mgrTalk.description).toContain("members of vacant direct sub-departments while acting down");

	const memberTalk = createTalkTool(1, "worker", "unit", () => true);
	expect(memberTalk.description).toContain("acting superior, possibly boss, while the manager chain above you is vacant");
	expect(memberTalk.description).toContain("must never talk to boss directly otherwise");
});
