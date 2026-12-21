import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { createDeliverTool } from "../../src/tools/member/deliver.ts";
import type { MemberActiveTaskRef } from "../../src/tools/member/plan.ts";
import { validateDeliverable } from "../../src/workflow/deliverable.ts";
import { edgeMatchesOutcome, nodeRequiresExplicitVerdict } from "../../src/workflow/graph-model.ts";
import { readWorkflowHistory, readWorkflowLedger } from "../../src/workflow/graph-store.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { readTaskLedger } from "../../src/workflow/task-store.ts";

const tmpDirs: string[] = [];
const runtimes: StewardRuntime[] = [];

afterEach(async () => {
	for (const rt of runtimes.splice(0)) {
		try {
			await rt.stopAndWait();
		} catch {
			// best effort
		}
	}
	for (const dir of tmpDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

function git(cwd: string, args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function initGitRepo(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tmpDirs.push(dir);
	git(dir, ["init", "-b", "master"]);
	git(dir, ["config", "user.email", "test@example.com"]);
	git(dir, ["config", "user.name", "Test"]);
	writeFileSync(join(dir, "a.ts"), "export const a = 1;\n", "utf8");
	git(dir, ["add", "."]);
	git(dir, ["commit", "-m", "initial"]);
	return dir;
}

async function waitFor(predicate: () => boolean, timeoutMs = 10_000, label = "condition"): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((r) => setTimeout(r, 20));
	}
	throw new Error(`Timed out waiting for ${label}`);
}

describe("strict structured verdict contract on conditional/gate workflow nodes", () => {
	it("edgeMatchesOutcome does not fail-open when verdict is undefined", () => {
		expect(edgeMatchesOutcome({ when: "pass" }, { kind: "agent", verdict: undefined })).toBe(false);
		expect(edgeMatchesOutcome({ when: "pass" }, { kind: "agent", verdict: "pass" })).toBe(true);
		expect(edgeMatchesOutcome({ when: "pass" }, { kind: "agent", verdict: "fail" })).toBe(false);
		expect(edgeMatchesOutcome({ when: "fail" }, { kind: "agent", verdict: undefined })).toBe(false);
		expect(edgeMatchesOutcome({ when: "fail" }, { kind: "agent", verdict: "fail" })).toBe(true);
		expect(edgeMatchesOutcome({ when: "always" }, { kind: "agent", verdict: undefined })).toBe(true);
	});

	it("nodeRequiresExplicitVerdict targets conditional/gate nodes while exempting standalone read-only investigations", () => {
		expect(
			nodeRequiresExplicitVerdict(
				{ nodeOrder: ["step"], edges: [], worktreeId: undefined },
				{ id: "step", kind: "agent", readOnly: true },
			),
		).toBe(false);
		expect(
			nodeRequiresExplicitVerdict(
				{
					nodeOrder: ["fix", "audit"],
					edges: [{ id: "e1", from: "fix", to: "audit", when: "always", back: false }],
					worktreeId: "wf-1",
				},
				{ id: "audit", kind: "agent", readOnly: true },
			),
		).toBe(true);
		expect(
			nodeRequiresExplicitVerdict(
				{
					nodeOrder: ["check", "next"],
					edges: [{ id: "e1", from: "check", to: "next", when: "pass", back: false }],
					worktreeId: undefined,
				},
				{ id: "check", kind: "agent", readOnly: false },
			),
		).toBe(true);
	});

	it("deliver tool refuses missing verdict when matched task has requireVerdict=true", async () => {
		expect(validateDeliverable({ summary: "Approved: looks great" }, { requireVerdict: true }).ok).toBe(false);
		expect(validateDeliverable({ summary: "Approved: looks great", verdict: "pass" }, { requireVerdict: true }).ok).toBe(true);

		const openTasks: MemberActiveTaskRef[] = [{ taskId: "t-eval", state: "active", requireVerdict: true }];
		let emitted = false;
		const tool = createDeliverTool(
			1,
			"reviewer",
			() => {
				emitted = true;
				return true;
			},
			() => openTasks,
		);
		const refused = await tool.execute("call-1", { summary: "Approved, no issues found." }, undefined, undefined, undefined as never);
		expect(emitted).toBe(false);
		const text = refused.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
		expect(text).toMatch(/explicit `verdict` \("pass" or "fail"\)/i);
		expect((refused.details as { status?: string })?.status).toBe("error");

		const accepted = await tool.execute(
			"call-2",
			{ summary: "Approved, no issues found.", verdict: "pass" },
			undefined,
			undefined,
			undefined as never,
		);
		expect(emitted).toBe(true);
		expect((accepted.details as { status?: string })?.status).toBe("submitted");
	});

	it("host submission refuses missing verdict on conditional workflow node, and engine fails closed if invoked without explicitVerdict", async () => {
		const dir = initGitRepo("steward-verdict-strict-");
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "w1", codename: "Ada", role: "worker", department: "" },
			{ name: "r1", codename: "Chen", role: "reviewer", department: "" },
			{ name: "e1", codename: "Lin", role: "explorer", department: "" },
		]);
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => true });
		runtimes.push(rt);
		rt.pool.say = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.releaseMemberDir = async () => {};
		const resolvers = new Map<string, () => void>();
		rt.pool.runTask = async (member) => {
			await new Promise<void>((resolve) => {
				resolvers.set(member, resolve);
			});
			return { status: "done", text: "done" };
		};

		// 1) Standalone read-only explorer without conditional edges does NOT require verdict and completes cleanly.
		const standalone = await rt.createWf("boss", { target: "e1", goal: "Research module structure" });
		expect(standalone.ok, standalone.message).toBe(true);
		const standaloneWfId = standalone.wfId!;
		await waitFor(() => Boolean(readWorkflowLedger(paths).workflows[standaloneWfId]?.nodes.step?.taskId), 5_000, "standalone task");
		const standaloneTaskId = readWorkflowLedger(paths).workflows[standaloneWfId]!.nodes.step!.taskId!;
		expect(readTaskLedger(paths).get(standaloneTaskId)?.requireVerdict).toBeUndefined();
		const standaloneDeliver = await rt.handleMemberRpc("e1", {
			kind: "deliver",
			requestId: "del-e1",
			generation: 1,
			taskId: standaloneTaskId,
			fields: { summary: "Mapped all 4 modules; no blockers." },
			body: "## Summary\n\nMapped all 4 modules; no blockers.",
			expectedVersion: 1,
		});
		expect(standaloneDeliver.ok, standaloneDeliver.text).toBe(true);
		resolvers.get("e1")?.();
		await waitFor(
			() => readWorkflowHistory(paths).some((r) => r.id === standaloneWfId && r.status === "completed"),
			5_000,
			"standalone completed",
		);

		// 2) Conditional routing workflow: eval -> fix (fail) sets requireVerdict=true and host refuses missing verdict even with "Approved" prose.
		const created = await rt.createWf("boss", {
			nodes: {
				eval: { target: "r1", goal: "Audit a.ts" },
				fix: { target: "w1", goal: "Fix issues" },
			},
			edges: ["eval -> fix (fail)"],
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await waitFor(() => Boolean(readWorkflowLedger(paths).workflows[wfId]?.nodes.eval?.taskId), 5_000, "eval task");
		const evalTaskId = readWorkflowLedger(paths).workflows[wfId]!.nodes.eval!.taskId!;
		expect(readTaskLedger(paths).get(evalTaskId)?.requireVerdict).toBe(true);

		const refusedRpc = await rt.handleMemberRpc("r1", {
			kind: "deliver",
			requestId: "del-r1-missing-verdict",
			generation: 1,
			taskId: evalTaskId,
			fields: { summary: "Approved: looks totally fine." },
			body: "## Summary\n\nApproved: looks totally fine.",
			expectedVersion: 1,
		});
		expect(refusedRpc.ok).toBe(false);
		expect(refusedRpc.text).toMatch(/explicit `verdict` \("pass" or "fail"\)/i);
		// Workflow stays running (not silently passed!)
		expect(readWorkflowLedger(paths).workflows[wfId]?.status).toBe("running");

		// 3) Even if engine hook is called directly without explicitVerdict (bypassing deliver), it must fail closed to blocked (never guess pass).
		const r1 = rt.reload().members.r1!;
		const directOutcome = rt.onWorkflowTaskDelivered({
			taskId: evalTaskId,
			workflowId: wfId,
			workflowNodeId: "eval",
			sender: r1,
			senderLabel: "Chen",
			deliverableVersion: 1,
			summary: "Approved: looks totally fine.",
			body: "Approved: looks totally fine.",
		});
		expect(directOutcome.suppressDefaultReceipt).toBe(true);
		await waitFor(() => readWorkflowLedger(paths).workflows[wfId]?.status === "blocked", 5_000, "eval blocked fail-closed");
		const blockedNode = readWorkflowLedger(paths).workflows[wfId]!.nodes.eval!;
		expect(blockedNode.state).toBe("blocked");
		expect(blockedNode.verdict).toBeUndefined();
		expect(blockedNode.blockReason).toMatch(/explicit deliver\(\{ verdict: "pass" \| "fail" \}\)/i);
		resolvers.get("r1")?.();
	});
});
