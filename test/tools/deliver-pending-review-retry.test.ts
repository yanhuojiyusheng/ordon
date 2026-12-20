import { existsSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { memberDeliverableFile, type StewardPaths } from "../../src/project/paths.ts";
import type { MemberRpcPayload, MemberRpcReply } from "../../src/rack/rack-protocol.ts";
import { hireMembers, saveTeam } from "../../src/team/team.ts";
import { createDeliverTool } from "../../src/tools/member/deliver.ts";
import type { MemberActiveTaskRef } from "../../src/tools/member/plan.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { readTaskLedger, writeTaskLedger, type UnifiedTaskRecord } from "../../src/workflow/task-store.ts";
import { freshProject, trackRuntime } from "../helpers/fixture.ts";

/**
 * Regression for BUG-05: a v1 deliverable that the host already committed before the RPC timed out leaves the task in
 * `pending_review` (`deliverableVersion=1`, `reworkCount=0`). Resending the identical body is a retry, not a rework, so the
 * tool must keep `expectedVersion` at the committed version (1) and must not demand `reworkResponse` — otherwise the host's
 * idempotent replay (submission.ts) is blocked by a client-side refusal.
 */

type ToolResult = {
	content: { type: "text"; text: string }[];
	details: Record<string, unknown>;
	isError?: boolean;
};
type Executable = { execute: (...args: unknown[]) => Promise<ToolResult> };

const TOOL_CTX = {} as never;
const textOf = (result: ToolResult): string => result.content.map((part) => part.text).join("\n");

it("pending_review v1 retry keeps expectedVersion at the committed version and needs no reworkResponse", async () => {
	const payloads: MemberRpcPayload[] = [];
	const callHost = async (request: MemberRpcPayload): Promise<MemberRpcReply> => {
		payloads.push(request);
		return { ok: true, text: "Delivered v1 for task t-1", details: { version: 1, bodyChars: 10, inline: true, replayed: true } };
	};
	const openTasks: MemberActiveTaskRef[] = [
		{ taskId: "t-1", state: "pending_review", deliverableVersion: 1, reworkCount: 0 },
	];
	const tool = createDeliverTool(1, "worker", () => true, () => openTasks, undefined, callHost) as unknown as Executable;

	const result = await tool.execute("d1", { taskId: "t-1", summary: "Accepted: verified." }, undefined, undefined, TOOL_CTX);
	expect(result.isError, textOf(result)).not.toBe(true);
	expect(payloads, "the retry reaches the host as an idempotent replay candidate").toHaveLength(1);
	expect(payloads[0], "expectedVersion stays at the committed v1 so the host recognizes the replay").toMatchObject({
		kind: "deliver",
		taskId: "t-1",
		expectedVersion: 1,
	});
	expect(result.details).toMatchObject({ status: "delivered", taskId: "t-1", version: 1, replayed: true });
	const resultText = textOf(result);
	expect(resultText).toContain("check get_wf before sending a new version");
	expect(resultText).toContain("finish_wf closes it");
	expect(resultText, "replay guidance must not reference removed tools").not.toMatch(
		/\b(?:get_task|finish_task|create_task|update_task|rework_task|dispatch_task)\b/,
	);
});

it("a real rework still requires reworkResponse and sends expectedVersion 2", async () => {
	const payloads: MemberRpcPayload[] = [];
	const callHost = async (request: MemberRpcPayload): Promise<MemberRpcReply> => {
		payloads.push(request);
		return { ok: true, text: "Delivered v2 for task t-1", details: { version: 2, bodyChars: 10, inline: true } };
	};
	const openTasks: MemberActiveTaskRef[] = [
		{ taskId: "t-1", state: "active", deliverableVersion: 1, reworkCount: 1 },
	];
	const tool = createDeliverTool(1, "worker", () => true, () => openTasks, undefined, callHost) as unknown as Executable;

	const missing = await tool.execute("d2", { taskId: "t-1", summary: "Fixed." }, undefined, undefined, TOOL_CTX);
	expect(missing.isError).toBe(true);
	expect(textOf(missing)).toContain("reworkResponse");
	expect(payloads, "nothing is sent when the rework response is missing").toHaveLength(0);

	const ok = await tool.execute(
		"d3",
		{ taskId: "t-1", summary: "Fixed.", reworkResponse: "Addressed review item #1." },
		undefined,
		undefined,
		TOOL_CTX,
	);
	expect(ok.isError, textOf(ok)).not.toBe(true);
	expect(payloads[0]).toMatchObject({ kind: "deliver", taskId: "t-1", expectedVersion: 2 });
});

it("pending_review after a rework round keeps the normal v2+ semantics", async () => {
	const payloads: MemberRpcPayload[] = [];
	const callHost = async (request: MemberRpcPayload): Promise<MemberRpcReply> => {
		payloads.push(request);
		return { ok: false, text: "host refused" };
	};
	const openTasks: MemberActiveTaskRef[] = [
		{ taskId: "t-1", state: "pending_review", deliverableVersion: 2, reworkCount: 1 },
	];
	const tool = createDeliverTool(1, "worker", () => true, () => openTasks, undefined, callHost) as unknown as Executable;

	const missing = await tool.execute("d4", { taskId: "t-1", summary: "Fixed again." }, undefined, undefined, TOOL_CTX);
	expect(missing.isError).toBe(true);
	expect(textOf(missing)).toContain("reworkResponse");
	expect(payloads).toHaveLength(0);
});

/**
 * Tool → host integration: run the deliver tool against a real StewardRuntime so the client-side version math is
 * exercised end-to-end through `handleMemberRpc` (the same host entry the rack RPC reaches).
 */
function seedTask(paths: StewardPaths, taskId: string): void {
	const rec: UnifiedTaskRecord = {
		taskId,
		target: "w1",
		assigner: "boss",
		assignerLabel: "boss",
		text: "seed goal",
		state: "active",
		reportPath: join(paths.projectRoot, ".pi/steward", "seed-report.md"),
		createdAt: Date.now(),
		generation: 1,
	};
	writeTaskLedger(paths, new Map([[taskId, rec]]));
}

function openTaskViews(paths: StewardPaths): MemberActiveTaskRef[] {
	const out: MemberActiveTaskRef[] = [];
	for (const rec of readTaskLedger(paths).values()) {
		out.push({
			taskId: rec.taskId,
			state: rec.state,
			reportedDone: rec.reportedDone,
			reworkCount: rec.reworkCount ?? 0,
			deliverableVersion: rec.deliverableVersion,
		});
	}
	return out;
}

async function withDeliverHost(
	label: string,
	taskId: string,
	body: (ctx: {
		tool: Executable;
		paths: StewardPaths;
		payloads: MemberRpcPayload[];
	}) => Promise<void>,
): Promise<void> {
	const { dir, paths, team } = freshProject(label);
	hireMembers(team, paths, [{ name: "w1", codename: "Lin", role: "worker", department: "" }]);
	saveTeam(paths, team);
	seedTask(paths, taskId);
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: `sess-${label}`,
		idleCoalesceMs: 0,
		deliverToBoss: () => {},
		onWarning: () => {},
	});
	trackRuntime(rt);
	const payloads: MemberRpcPayload[] = [];
	try {
		rt.start();
		const tool = createDeliverTool(1, "worker", () => true, () => openTaskViews(paths), undefined, (request) => {
			payloads.push(request);
			return rt.handleMemberRpc("w1", request);
		}) as unknown as Executable;
		await body({ tool, paths, payloads });
	} finally {
		rt.stop();
	}
}

it("tool → host: resending the identical v1 body from pending_review replays idempotently without reworkResponse", async () => {
	const taskId = "t-host-retry";
	await withDeliverHost("deliver-host-retry", taskId, async ({ tool, paths, payloads }) => {
		const params = { taskId, summary: "Accepted: cross-checked against the source." };
		const first = await tool.execute("d1", params, undefined, undefined, TOOL_CTX);
		expect(first.isError, textOf(first)).not.toBe(true);
		expect(first.details).toMatchObject({ status: "delivered", version: 1 });
		const committed = readTaskLedger(paths).get(taskId);
		expect(committed?.state, "the committed deliverable moves the task into pending_review").toBe("pending_review");
		expect(committed?.deliverableVersion).toBe(1);
		expect(committed?.reworkCount ?? 0).toBe(0);

		// The member's RPC timed out after the host commit, so it resends the identical body with no reworkResponse.
		const retry = await tool.execute("d2", params, undefined, undefined, TOOL_CTX);
		expect(retry.isError, textOf(retry)).not.toBe(true);
		expect(payloads[1], "the tool sends the committed version so the host can recognize the replay").toMatchObject({
			kind: "deliver",
			expectedVersion: 1,
		});
		// The runtime's committed-reply cache (or, once evicted, the submission-layer replay) answers the retry without writing a new version.
		expect(retry.details).toMatchObject({ status: "delivered", version: 1 });
		expect(textOf(retry)).toContain("Delivered v1");
		expect(existsSync(memberDeliverableFile(paths, "w1", taskId, 2, 1)), "a replay must never allocate v2").toBe(false);
		expect(readTaskLedger(paths).get(taskId)?.deliverableVersion).toBe(1);
	});
});

it("tool → host: revising a pending_review v1 deliverable without reworkResponse gets an actionable reworkResponse hint and then lands as v2", async () => {
	const taskId = "t-host-self-edit";
	await withDeliverHost("deliver-host-self-edit", taskId, async ({ tool, paths, payloads }) => {
		const first = await tool.execute("d1", { taskId, summary: "Accepted: first submission." }, undefined, undefined, TOOL_CTX);
		expect(first.isError, textOf(first)).not.toBe(true);
		expect(first.details).toMatchObject({ status: "delivered", version: 1 });

		// Self-edit after the task is already pending_review, without reworkResponse: the host refuses the changed
		// digest at v1, but the refusal must point at the usable reworkResponse field (not a nonexistent tool parameter).
		const revisedParams = { taskId, summary: "Accepted: revised wording after recheck." };
		const refused = await tool.execute("d2", revisedParams, undefined, undefined, TOOL_CTX);
		expect(refused.isError).toBe(true);
		const refusedText = textOf(refused);
		expect(refusedText).toContain("reworkResponse");
		expect(refusedText).toContain("v2");
		expect(refusedText, "must not guide the model to a parameter the deliver tool does not expose").not.toContain("expectedVersion");
		expect(payloads[1]).toMatchObject({ kind: "deliver", taskId, expectedVersion: 1 });
		expect(existsSync(memberDeliverableFile(paths, "w1", taskId, 2, 1)), "a refused self-edit must not allocate v2").toBe(false);
		expect(readTaskLedger(paths).get(taskId)?.deliverableVersion).toBe(1);

		// Repeating the refused self-edit is still refused (not replayed as a success), with the same actionable hint.
		const refusedAgain = await tool.execute("d3", revisedParams, undefined, undefined, TOOL_CTX);
		expect(refusedAgain.isError).toBe(true);
		expect(textOf(refusedAgain)).toContain("reworkResponse");
		expect(textOf(refusedAgain)).not.toContain("expectedVersion");

		// Supplying reworkResponse is the executable next step: it submits the revision as v2 without a loop.
		const accepted = await tool.execute(
			"d4",
			{ taskId, summary: "Accepted: revised wording after recheck.", reworkResponse: "Clarified the wording after the first submission." },
			undefined,
			undefined,
			TOOL_CTX,
		);
		expect(accepted.isError, textOf(accepted)).not.toBe(true);
		expect(payloads.at(-1), "reworkResponse keeps the next-version semantics").toMatchObject({
			kind: "deliver",
			taskId,
			expectedVersion: 2,
		});
		expect(accepted.details).toMatchObject({ status: "delivered", version: 2 });
		expect(existsSync(memberDeliverableFile(paths, "w1", taskId, 2, 1)), "v2 is written once the revision is explicit").toBe(true);
		expect(readTaskLedger(paths).get(taskId)?.deliverableVersion).toBe(2);
	});
});

it("tool → host: an explicit reworkResponse from pending_review requests v2 and commits it without deadlock", async () => {
	const taskId = "t-host-rework";
	await withDeliverHost("deliver-host-rework", taskId, async ({ tool, paths, payloads }) => {
		const first = await tool.execute("d1", { taskId, summary: "Accepted: cross-checked." }, undefined, undefined, TOOL_CTX);
		expect(first.isError, textOf(first)).not.toBe(true);
		expect(first.details).toMatchObject({ status: "delivered", version: 1 });

		const revised = await tool.execute(
			"d2",
			{ taskId, summary: "Accepted: cross-checked and reworded.", reworkResponse: "Clarified the verdict after recheck." },
			undefined,
			undefined,
			TOOL_CTX,
		);
		expect(revised.isError, textOf(revised)).not.toBe(true);
		expect(payloads[1], "an explicit reworkResponse keeps the normal next-version semantics").toMatchObject({
			kind: "deliver",
			expectedVersion: 2,
		});
		expect(revised.details).toMatchObject({ status: "delivered", version: 2 });
		expect(existsSync(memberDeliverableFile(paths, "w1", taskId, 2, 1)), "v2 is written instead of being refused").toBe(true);
		expect(readTaskLedger(paths).get(taskId)?.deliverableVersion).toBe(2);
	});
});
