import { Value } from "typebox/value";
import { expect, it } from "vitest";
import { createFireTool } from "../../src/tools/member/fire.ts";
import { hireMembers, saveTeam } from "../../src/team/team.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { freshProject, trackRuntime } from "../helpers/fixture.ts";

it("member fire schema rejects an empty names batch before execute can dispatch", () => {
	const fire = createFireTool(1, () => true);
	expect(Value.Check(fire.parameters, { names: [] }), "names: [] must be rejected by the tool schema (minItems: 1)").toBe(false);
	expect(Value.Check(fire.parameters, { names: ["w1"] }), "a non-empty names batch still validates").toBe(true);
	expect(Value.Check(fire.parameters, {}), "names itself stays required").toBe(false);
});

it("member fire with empty names is rejected by the host and never falls into create_task", async () => {
	const { dir, paths, team } = freshProject("member-fire-empty");
	hireMembers(team, paths, [
		{ name: "m_fix", codename: "Wade", role: "manager", department: "fix" },
		{ name: "w1", codename: "Ash", role: "worker", department: "fix", manager: "m_fix" },
	]);
	saveTeam(paths, team);
	const rt = new StewardRuntime({ cwd: dir, sessionId: "sess-member-fire-empty", deliverToBoss: () => {} });
	trackRuntime(rt);
	const before = rt.assignedTasksOf("w1").length;

	// An empty fire array plus target/task must be rejected as a fire request, not silently treated as create_task.
	const rpcReply = await rt.handleMemberRpc("m_fix", {
		kind: "delegate",
		requestId: "fire-empty-rpc",
		generation: 1,
		fire: [],
		target: "w1",
		task: "also fix one spot",
	});
	expect(!rpcReply.ok && rpcReply.text.includes("fire"), `a member RPC with an empty fire must be rejected and name fire: ${JSON.stringify(rpcReply)}`).toBeTruthy();
	expect(rt.assignedTasksOf("w1").length, `an empty fire must not silently create a task: ${before} -> ${rt.assignedTasksOf("w1").length}`).toBe(before);
});
