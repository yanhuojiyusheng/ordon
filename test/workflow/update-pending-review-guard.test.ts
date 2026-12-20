import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { expect, it } from "vitest";
import { taskBodyFile } from "../../src/project/paths.ts";
import { formatTaskBrief, makeStoredBrief } from "../../src/workflow/brief.ts";
import { mutateWorkflowLedger } from "../../src/workflow/graph-store.ts";
import { MEMBER_TASK_MAX_CHARS } from "../../src/workflow/inject.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { readTaskLedger } from "../../src/workflow/task-store.ts";
import {
	buildTeam,
	freshGitProject,
	ledgerBytes,
	runtimeInternals,
	sameBytes,
	seedLedger,
	stubPool,
} from "./_ledger-fixture.ts";

function longPendingText(): { goal: string; text: string; briefInput: { files: string[]; writeScope: string[]; verify: string } } {
	const goal = "Long pending review contract. ".repeat(
		Math.ceil((MEMBER_TASK_MAX_CHARS + 200) / 32),
	);
	const briefInput = {
		files: ["src/app.ts"],
		writeScope: ["src/app.ts"],
		verify: "pnpm test",
	};
	const text = formatTaskBrief(goal, briefInput);
	expect(text.length).toBeGreaterThan(MEMBER_TASK_MAX_CHARS);
	return { goal, text, briefInput };
}

it("blocks pending_review update_task before mutating the ledger/body/root state (long→short)", async () => {
	const fixture = freshGitProject("pending-review-update-task");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({ cwd: fixture.dir, deliverToBoss: () => {} }),
	);
	stubPool(rt);

	const { goal, text, briefInput } = longPendingText();
	const memberId = "t-pending-member";
	const rootId = "t-pending-root";
	const memberBody = taskBodyFile(fixture.paths, memberId);
	const rootBody = taskBodyFile(fixture.paths, rootId);
	mkdirSync(dirname(memberBody), { recursive: true });
	writeFileSync(memberBody, text, "utf8");
	writeFileSync(rootBody, text, "utf8");
	seedLedger(fixture.paths, [
		{
			taskId: memberId,
			target: "w1",
			assigner: "m_fix",
			assignerLabel: "Lao Zhou",
			state: "pending_review",
			text,
			title: "Long pending member",
			brief: makeStoredBrief(goal, briefInput),
			taskFile: memberBody,
			stateRevision: 7,
			workflowId: "wf-pending-test",
		},
		{
			taskId: rootId,
			target: "boss",
			assigner: "boss",
			assignerLabel: "boss",
			state: "pending_review",
			text,
			title: "Long pending root",
			brief: makeStoredBrief(goal, briefInput),
			taskFile: rootBody,
			stateRevision: 9,
		},
	]);

	const ledgerBefore = ledgerBytes(fixture.paths);
	const memberBodyBefore = readFileSync(memberBody);
	const rootBodyBefore = readFileSync(rootBody);

	const memberResult = await rt.updateTask(
		"m_fix",
		memberId,
		{
			goal: "short",
			title: "Short title",
			files: ["src/other.ts"],
			writeScope: ["src/other.ts"],
		},
		1,
	);
	expect(memberResult.ok).toBe(false);
	if (memberResult.ok) throw new Error(`expected refusal, got: ${memberResult.message}`);
	expect(memberResult.status).toBe("blocked");
	expect(memberResult.message).toContain("pending_review");
	expect(memberResult.message).toContain('create_wf({ wfId: "wf-pending-test"');
	expect(sameBytes(ledgerBytes(fixture.paths), ledgerBefore)).toBe(true);
	expect(existsSync(memberBody)).toBe(true);
	expect(readFileSync(memberBody).equals(memberBodyBefore)).toBe(true);
	const memberRecord = readTaskLedger(fixture.paths).get(memberId);
	expect(memberRecord?.stateRevision).toBe(7);
	expect(memberRecord?.taskFile).toBe(memberBody);
	expect(memberRecord?.title).toBe("Long pending member");
	expect(memberRecord?.text).toBe(text);
	expect(memberRecord?.brief?.files).toEqual(["src/app.ts"]);
	expect(memberRecord?.brief?.writeScope).toEqual(["src/app.ts"]);

	const rootResult = await rt.updateTask("boss", rootId, {
		goal: "short root",
		files: ["src/other.ts"],
	});
	expect(rootResult.ok).toBe(false);
	if (rootResult.ok) throw new Error(`expected refusal, got: ${rootResult.message}`);
	expect(rootResult.status).toBe("blocked");
	expect(rootResult.message).toContain("pending_review");
	expect(sameBytes(ledgerBytes(fixture.paths), ledgerBefore)).toBe(true);
	expect(existsSync(rootBody)).toBe(true);
	expect(readFileSync(rootBody).equals(rootBodyBefore)).toBe(true);
	const rootRecord = readTaskLedger(fixture.paths).get(rootId);
	expect(rootRecord?.stateRevision).toBe(9);
	expect(rootRecord?.taskFile).toBe(rootBody);
	expect(rootRecord?.title).toBe("Long pending root");
	expect(rootRecord?.text).toBe(text);
});

it("blocks pending_review update_wf before mutating the task/body or mirroring the workflow node", async () => {
	const fixture = freshGitProject("pending-review-update-wf");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({ cwd: fixture.dir, deliverToBoss: () => {} }),
	);
	stubPool(rt);

	const { goal, text, briefInput } = longPendingText();
	const wfId = "wf-pending-review";
	const taskId = "t-pending-wf-step";
	const bodyPath = taskBodyFile(fixture.paths, taskId);
	mkdirSync(dirname(bodyPath), { recursive: true });
	writeFileSync(bodyPath, text, "utf8");
	seedLedger(fixture.paths, [
		{
			taskId,
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			state: "pending_review",
			text,
			title: "Pending wf step",
			brief: makeStoredBrief(goal, briefInput),
			taskFile: bodyPath,
			stateRevision: 4,
			workflowId: wfId,
		},
	]);
	mutateWorkflowLedger(fixture.paths, (ledger, markDirty) => {
		const now = Date.now();
		ledger.workflows[wfId] = {
			version: 3,
			id: wfId,
			owner: "boss",
			ownerDepartment: "",
			round: 1,
			reworkCount: 0,
			contributors: [],
			entryNodes: ["step"],
			outputNodes: ["step"],
			status: "running",
			nodes: {
				step: {
					id: "step",
					kind: "agent",
					state: "running",
					pipe: "summary",
					target: "w1",
					assignedMember: "w1",
					taskId,
					goal,
					activations: 1,
					updatedAt: now,
				},
			},
			nodeOrder: ["step"],
			edges: [],
			edgeStates: {},
			edgeSeq: 0,
			activitySeq: 1,
			createdAt: now,
			roundStartedAt: now,
			updatedAt: now,
		};
		markDirty();
	});

	const ledgerBefore = ledgerBytes(fixture.paths);
	const workflowBefore = readFileSync(fixture.paths.workflows);
	const bodyBefore = readFileSync(bodyPath);

	const result = await rt.updateWf("boss", {
		wfId,
		nodeId: "step",
		goal: "short step",
		files: ["src/other.ts"],
		overrideManager: true,
	});
	expect(result.ok).toBe(false);
	expect(result.status).toBe("blocked");
	expect(result.message).toContain("pending_review");
	expect(result.message).toContain(`create_wf({ wfId: "${wfId}"`);
	expect(sameBytes(ledgerBytes(fixture.paths), ledgerBefore)).toBe(true);
	expect(sameBytes(readFileSync(fixture.paths.workflows), workflowBefore)).toBe(true);
	expect(existsSync(bodyPath)).toBe(true);
	expect(readFileSync(bodyPath).equals(bodyBefore)).toBe(true);

	const record = readTaskLedger(fixture.paths).get(taskId);
	expect(record?.stateRevision).toBe(4);
	expect(record?.taskFile).toBe(bodyPath);
	expect(record?.title).toBe("Pending wf step");
	expect(record?.text).toBe(text);
});
