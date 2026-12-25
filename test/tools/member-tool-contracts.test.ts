import { Value } from "typebox/value";
import { describe, expect, it } from "vitest";
import type { RackEvent } from "../../src/rack/rack-protocol.ts";
import { hireMembers, saveTeam } from "../../src/team/team.ts";
import { createDeliverTool } from "../../src/tools/member/deliver.ts";
import { createFireTool } from "../../src/tools/member/fire.ts";
import { createReportTool } from "../../src/tools/member/report.ts";
import { DELIVERABLE_MAX_CHARS } from "../../src/workflow/deliverable.ts";
import type { DeliverEvent, ReportEvent } from "../../src/workflow/runtime-types.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { freshProject, trackRuntime } from "../helpers/fixture.ts";

describe("member-fire", () => {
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
});

describe("report-done-budget", () => {
	type Receipt = { isError?: boolean; content: Array<{ type: string; text?: string }> };

	function textOf(result: Receipt): string {
		const first = result.content[0];
		return first?.type === "text" ? (first.text ?? "") : "";
	}

	async function call(tool: unknown, id: string, params: Record<string, unknown>): Promise<Receipt> {
		const execute = (
			tool as {
				execute: (
					id: string,
					params: Record<string, unknown>,
					signal: AbortSignal | undefined,
					onUpdate: undefined,
					ctx: unknown,
				) => Promise<Receipt>;
			}
		).execute;
		return execute(id, params, undefined, undefined, {});
	}

	it("deliver: all roles share the unified 8000-character body cap (refused at 8001, accepted at 8000)", async () => {
		expect(DELIVERABLE_MAX_CHARS).toBe(8000);
		const prefixLen = "## Summary\n\n".length;
		for (const role of ["worker", "reviewer", "manager", "explorer"] as const) {
			const emitted: DeliverEvent[] = [];
			const tool = createDeliverTool(1, role, (ev: RackEvent) => {
				emitted.push(ev as DeliverEvent);
				return true;
			});
			const refused = await call(tool, `${role}-8001`, {
				taskId: `t-${role}`,
				summary: "x".repeat(DELIVERABLE_MAX_CHARS - prefixLen + 1),
			});
			expect(refused.isError, `${role}: an 8001-char deliverable body must be refused`).toBe(true);
			expect(textOf(refused)).toContain("8000");
			expect(emitted.length, `${role}: refused deliverable must not emit`).toBe(0);

			const accepted = await call(tool, `${role}-8000`, {
				taskId: `t-${role}`,
				summary: "x".repeat(DELIVERABLE_MAX_CHARS - prefixLen),
			});
			expect(accepted.isError, `${role}: an 8000-char deliverable body must be accepted`).toBeFalsy();
			expect(emitted.length === 1 && emitted[0]!.kind === "deliver").toBe(true);
		}
	});

	it("report: rejects kind='done' with guidance to use deliver, while progress and blocker remain uncapped", async () => {
		const emitted: ReportEvent[] = [];
		const worker = createReportTool(1, "worker", "fix", (ev: RackEvent) => {
			emitted.push(ev as ReportEvent);
			return true;
		});
		const refusedDone = await call(worker, "w-done", { kind: "done", taskId: "t-work", text: "finished" });
		expect(refusedDone.isError, "report(kind='done') must be refused").toBe(true);
		expect(textOf(refusedDone)).toContain("deliver");
		expect(emitted.length).toBe(0);

		const progress = await call(worker, "w-p", { kind: "progress", text: "x".repeat(1200) });
		expect(progress.isError, "progress milestones must remain uncapped").toBeFalsy();
		const blocker = await call(worker, "w-b", { kind: "blocker", text: "x".repeat(1200) });
		expect(blocker.isError, "blocker alerts must remain uncapped").toBeFalsy();
		expect(emitted.length).toBe(2);
	});
});
