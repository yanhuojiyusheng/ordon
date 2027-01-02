import { Value } from "typebox/value";
import { describe, expect, it } from "vitest";
import { MemberTasksWorkerTimeoutError } from "../../src/rack/member-tasks-async.js";
import { checkBossDirectCommandGate, checkBossDirectPoolGate } from "../../src/team/authz.js";
import type { Team } from "../../src/team/types.js";
import { createDeliverTool, prepareDeliverArguments } from "../../src/tools/member/deliver.js";
import { createWaitTool, prepareWaitArguments } from "../../src/tools/wait.js";
import { ownerGetWfParametersSchema, prepareGetWfArguments } from "../../src/tools/wf-schema.js";
import { evaluateDispatchContextHint } from "../../src/workflow/member-profile.js";

function sampleTeam(): Team {
	return {
		version: 1,
		createdAt: "",
		root: "/tmp/fixture",
		departments: [{ name: "eng", manager: "m1", members: ["m1", "w1"] }],
		members: {
			m1: { name: "m1", codename: "Milo", role: "manager", department: "eng", hiredAt: "", sessionFile: "", generation: 1 },
			w1: { name: "w1", codename: "Wren", role: "worker", department: "eng", hiredAt: "", sessionFile: "", generation: 1 },
		},
	};
}

describe("model tool contract: runtime hints and pre-validation prepareArguments alignment", () => {
	it('normalizes legacy get_wf({ section: "plan" }) in prepareGetWfArguments so it passes ownerGetWfParametersSchema', () => {
		const preparedOwner = prepareGetWfArguments({ section: "plan" }, { leaf: false });
		expect(preparedOwner).toEqual({ detail: "full" });
		expect(Value.Check(ownerGetWfParametersSchema, preparedOwner)).toBe(true);

		const preparedLeaf = prepareGetWfArguments({ section: "plan" }, { leaf: true });
		expect(preparedLeaf).toEqual({});
	});

	it("omits hidden create_wf overrideManager hint in authz refusals while keeping it for update_wf and talk", () => {
		const team = sampleTeam();
		const createRefusal = checkBossDirectCommandGate(team, "Wren", "create_wf") ?? "";
		expect(createRefusal).toContain("Milo(m1)");
		expect(createRefusal).not.toContain("overrideManager");

		const poolCreateRefusal = checkBossDirectPoolGate(team, { name: "p1", department: "eng" }, "create_wf") ?? "";
		expect(poolCreateRefusal).toContain("Milo(m1)");
		expect(poolCreateRefusal).not.toContain("overrideManager");

		const updateRefusal = checkBossDirectCommandGate(team, "Wren", "update_wf") ?? "";
		expect(updateRefusal).toContain("overrideManager: true");

		const talkRefusal = checkBossDirectCommandGate(team, "Wren", "talk") ?? "";
		expect(talkRefusal).toContain("overrideManager: true");
	});

	it("avoids hidden contextMode and include parameters in runtime warning and timeout messages", () => {
		const warn = evaluateDispatchContextHint({
			target: "w1",
			role: "worker",
			sessionContext: {
				tasksInSession: 6,
				contextTokens: 160_000,
				contextWindow: 200_000,
				compactions: 2,
			},
			recentModules: ["auth"],
			incomingModules: ["billing"],
		});
		expect(warn).toBeDefined();
		expect(warn).not.toContain("contextMode");

		const timeoutErr = new MemberTasksWorkerTimeoutError(15_000);
		expect(timeoutErr.message).not.toContain('include: ["integration"]');
	});

	it("coerces deliver risks: string -> string[] before TypeBox schema validation", () => {
		const tool = createDeliverTool(1, "worker", () => true);
		const prepared = prepareDeliverArguments({
			summary: "Implemented fix",
			risks: "Follow up on edge case in src/foo.ts:12",
			changes: ["src/foo.ts: fixed"],
		});
		expect(prepared.risks).toEqual(["Follow up on edge case in src/foo.ts:12"]);
		expect(prepared.changes).toBe("src/foo.ts: fixed");
		expect(Value.Check(tool.parameters, prepared)).toBe(true);

		const blankRisks = prepareDeliverArguments({ summary: "Clean", risks: "   " });
		expect(blankRisks.risks).toBeUndefined();
		expect(Value.Check(tool.parameters, blankRisks)).toBe(true);
	});

	it("coerces wait targets/events scalar strings into arrays before TypeBox schema validation", () => {
		const tool = createWaitTool("boss", () => undefined);
		expect(tool.prepareArguments).toBe(prepareWaitArguments);

		const prepared = prepareWaitArguments({ targets: "wf-abc123", events: "delivery" });
		expect(prepared).toEqual({ targets: ["wf-abc123"], events: ["delivery"] });
		expect(Value.Check(tool.parameters, prepared)).toBe(true);

		const blank = prepareWaitArguments({ targets: "  ", events: "" });
		expect(blank).toEqual({});
		expect(Value.Check(tool.parameters, blank)).toBe(true);
	});
});
