import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import type { AssignedTaskRecord, RuntimeHost } from "../../src/workflow/runtime-types.ts";
import { notifyDependencyBlockedForHost } from "../../src/workflow/tasks/dependencies.ts";
import { activeReviewRefusalMessage } from "../../src/workflow/tasks/shared.ts";
import { buildSampleTeam, rtOf } from "./_task-model-fixture.ts";

const LEGACY_TOOL_RE = /\b(?:create_task|update_task|finish_task|get_task)\b/;

it("task-model wording: shared review refusal and dependency-blocked notice reference unified wf tools", () => {
	const review = { taskId: "t-rev", state: "active", target: "r1" } as unknown as AssignedTaskRecord;
	const refusal = activeReviewRefusalMessage("finish", "t-sub", [review], (target) => target);
	expect(refusal).toContain('finish_wf({ wfId: "t-rev", outcome: "cancelled" })');
	expect(refusal).toContain('finish_wf({ wfId: "t-sub", outcome: "cancelled" })');
	expect(refusal).not.toMatch(LEGACY_TOOL_RE);

	let notified = "";
	let announced = false;
	const host = {
		codenameOf: (name: string) => name,
		announceToBoss: (text: string) => {
			notified = text;
			announced = true;
			return true;
		},
		deliverReceipt: () => {},
	} as unknown as RuntimeHost;
	notifyDependencyBlockedForHost(host, { taskId: "t-dep", assigner: "boss", target: "w1", reason: "upstream failed" });
	expect(announced).toBe(true);
	expect(notified).toContain('finish_wf({ wfId: "t-dep", outcome: "cancelled" })');
	expect(notified).not.toMatch(LEGACY_TOOL_RE);
});

it("task-model wording: task operation refusals never expose legacy tool names", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-task-wording-"));
	buildSampleTeam(dir);
	const rt = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-task-wording", deliverToBoss: () => {} }));
	try {
		rt.pool.runTask = async () => ({ status: "done", text: "done" });
		rt.pool.say = async () => {};
		rt.pool.insert = async () => "";

		let createError: unknown;
		try {
			await rt.createTask("w1", "invalid task", "boss", undefined, { readOnly: true, isolate: true });
		} catch (error) {
			createError = error;
		}
		expect(String(createError)).toContain("create_wf cannot set both readOnly: true and isolate: true");
		expect(String(createError)).not.toMatch(LEGACY_TOOL_RE);

		const emptyUpdate = await rt.updateTask("boss", "", { goal: "anything" });
		expect(emptyUpdate.ok).toBe(false);
		expect(emptyUpdate.message).toContain("update_wf requires a non-empty wfId");
		expect(emptyUpdate.message).not.toMatch(LEGACY_TOOL_RE);

		const emptyFinish = await rt.finishTasks("boss", [], { outcome: "done" });
		expect(emptyFinish.ok).toBe(false);
		expect(emptyFinish.message).toContain("finish_wf requires at least one valid wfId.");
		expect(emptyFinish.message).not.toMatch(LEGACY_TOOL_RE);

		const task = await rt.createTask("w1", "wording probe", "boss", undefined, { readOnly: true });
		const badFinish = await rt.finishTask("boss", task.taskId, { outcome: "done", strategy: "squash" });
		expect(badFinish.ok).toBe(false);
		expect(badFinish.message).toContain("Refused: strategy and message on finish_wf require merge: true.");
		expect(badFinish.message).not.toMatch(LEGACY_TOOL_RE);
	} finally {
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});
