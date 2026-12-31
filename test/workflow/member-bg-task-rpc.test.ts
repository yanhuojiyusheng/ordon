/**
 * Regression for reliability finding 3: member RPC `bg_task` reply details must report the same default
 * action the execution path derives (trimmed command -> start; else leaf -> status, manager -> list),
 * consistent with src/tools/member/bg-task.ts and src/workflow/bg-task-exec.ts.
 */
import { expect, it } from "vitest";
import { hireMembers, saveTeam } from "../../src/team/team.ts";
import { OrdonRuntime } from "../../src/workflow/runtime.ts";
import type { BgTaskRequestParams } from "../../src/workflow/runtime-types.ts";
import { freshProject, trackRuntime } from "../helpers/fixture.ts";

interface RecordedBgTask {
	owner: string;
	params: BgTaskRequestParams;
	actorGeneration?: number;
}

function rpcProject(label: string, role: "worker" | "manager") {
	const { dir, paths, team } = freshProject(label);
	hireMembers(team, paths, [
		{ name: "m1", codename: "Lin", role, department: "" },
	]);
	saveTeam(paths, team);
	const rt = new OrdonRuntime({
		cwd: dir,
		sessionId: "member-bg-task-rpc-test",
		deliverToBoss: () => {},
	});
	trackRuntime(rt);
	const calls: RecordedBgTask[] = [];
	rt.runBgTask = (owner, params, actorGeneration) => {
		calls.push({
			owner,
			params,
			...(actorGeneration !== undefined ? { actorGeneration } : {}),
		});
		return { ok: true, text: "stubbed", runningIds: [] };
	};
	return { rt, calls };
}

it("leaf bg_task default reply reports status and forwards the omitted action unchanged", async () => {
	const { rt, calls } = rpcProject("member-bg-task-rpc-leaf", "worker");
	const reply = await rt.handleMemberRpc("m1", {
		kind: "bg_task",
		requestId: "r-leaf-default",
		generation: 1,
	});
	expect(reply.ok, reply.text).toBe(true);
	expect(reply.details?.bgTaskAction).toBe("status");
	expect(calls).toHaveLength(1);
	expect(calls[0]?.owner).toBe("m1");
	expect(calls[0]?.params.action).toBeUndefined();
	expect(calls[0]?.params.command).toBeUndefined();
});

it("leaf bg_task whitespace-only command still resolves to status", async () => {
	const { rt } = rpcProject("member-bg-task-rpc-leaf-blank", "worker");
	const reply = await rt.handleMemberRpc("m1", {
		kind: "bg_task",
		requestId: "r-leaf-blank",
		generation: 1,
		command: "   ",
	});
	expect(reply.ok, reply.text).toBe(true);
	expect(reply.details?.bgTaskAction).toBe("status");
});

it("manager bg_task default reply reports list", async () => {
	const { rt } = rpcProject("member-bg-task-rpc-manager", "manager");
	const reply = await rt.handleMemberRpc("m1", {
		kind: "bg_task",
		requestId: "r-manager-default",
		generation: 1,
	});
	expect(reply.ok, reply.text).toBe(true);
	expect(reply.details?.bgTaskAction).toBe("list");
});

it("bg_task with a command resolves to start without injecting an explicit action", async () => {
	const { rt, calls } = rpcProject("member-bg-task-rpc-start", "worker");
	const reply = await rt.handleMemberRpc("m1", {
		kind: "bg_task",
		requestId: "r-start-command",
		generation: 1,
		command: "  echo hello  ",
	});
	expect(reply.ok, reply.text).toBe(true);
	expect(reply.details?.bgTaskAction).toBe("start");
	expect(calls[0]?.params.action).toBeUndefined();
	expect(calls[0]?.params.command).toBe("  echo hello  ");
});
