/**
 * Visualization & timeline telemetry for workflow 0-token `run` (gate) nodes:
 * - Entering a gate emits `upstreamMember (or owner) → system` (`⚙ steward`) with the redacted command preview;
 * - Settling/blocking a gate emits `system → owner` (`receipt`, `ok: true|false`) with explicit `PASS` / `FAIL`;
 * - Routing a gate onward to a downstream agent or fail-loop emits `system → nextTarget` with `[wfId/nodeId PASS|FAIL]`
 *   (no duplicate `boss → nextTarget` arrow), recorded verbatim into `ViewFeed`'s timeline.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { ViewFeed } from "../../src/tui/view/feed.ts";
import { readWorkflowLedger } from "../../src/workflow/graph-store.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { trackRuntime, trackTempDir } from "../helpers/fixture.ts";

function git(cwd: string, args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function initGitRepo(prefix: string): string {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), prefix)));
	git(dir, ["init", "-b", "master"]);
	git(dir, ["config", "user.email", "test@example.com"]);
	git(dir, ["config", "user.name", "Test"]);
	writeFileSync(join(dir, "app.ts"), "export const v = 1;\n", "utf8");
	git(dir, ["add", "."]);
	git(dir, ["commit", "-m", "init"]);
	return dir;
}

async function waitFor(predicate: () => boolean, timeoutMs = 10_000, label = "condition"): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	throw new Error(`Timed out waiting for: ${label}`);
}

interface GateHarness {
	dir: string;
	paths: ReturnType<typeof stewardPaths>;
	rt: StewardRuntime;
	feed: ViewFeed;
	deliverAs: (member: string, taskId: string, summary: string, fields?: { verdict?: "pass" | "fail" }) => void;
	waitForStepTask: (wfId: string, nodeId: string, prevTaskId?: string) => Promise<string>;
}

function makeGateHarness(prefix: string): GateHarness {
	const dir = initGitRepo(prefix);
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "Yan", role: "worker", department: "" },
		{ name: "r1", codename: "Lin", role: "reviewer", department: "" },
	]);
	saveTeam(paths, team);

	const feed = new ViewFeed();
	const gates = new Map<string, (outcome: { status: "done" | "failed"; text: string }) => void>();
	const rt = new StewardRuntime({
		cwd: dir,
		deliverToBoss: () => true,
		onWarning: () => {},
		onViz: (event) => feed.ingestVizEvent(event, (id) => rt.codenameOf(id)),
		sessionId: `sess-${prefix}`,
	});
	trackRuntime(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};
	rt.pool.runTask = async (member) =>
		new Promise((resolve) => {
			gates.set(member, resolve);
		});

	const deliverAs = (
		member: string,
		taskId: string,
		summary: string,
		fields: { verdict?: "pass" | "fail" } = {},
	) => {
		const sender = rt.reload().members[member]!;
		const nextVer = (rt.assignedTasks.get(taskId)?.deliverableVersion ?? 0) + 1;
		const res = (
			rt as unknown as {
				delivery: {
					deliverDeliverable: (
						m: typeof sender,
						ev: {
							kind: "deliver";
							generation: number;
							taskId: string;
							expectedVersion?: number;
							fields: { summary: string; verdict?: "pass" | "fail" };
						},
					) => { ok: boolean; text?: string };
				};
			}
		).delivery.deliverDeliverable(sender, {
			kind: "deliver",
			generation: sender.generation ?? 1,
			taskId,
			expectedVersion: nextVer,
			fields: { summary, ...(fields.verdict ? { verdict: fields.verdict } : {}) },
		});
		expect(res.ok, res.text).toBe(true);
		const gate = gates.get(member);
		gates.delete(member);
		gate?.({ status: "done", text: summary });
	};

	const waitForStepTask = async (wfId: string, nodeId: string, prevTaskId?: string): Promise<string> => {
		let taskId = "";
		await waitFor(() => {
			const wf = readWorkflowLedger(paths).workflows[wfId];
			const tid = wf?.nodes[nodeId]?.taskId;
			if (tid && tid !== prevTaskId && gates.has(wf?.nodes[nodeId]?.assignedMember ?? "")) {
				taskId = tid;
				return true;
			}
			return false;
		}, 10_000, `step ${wfId}/${nodeId} running`);
		return taskId;
	};

	return { dir, paths, rt, feed, deliverAs, waitForStepTask };
}

describe("workflow gate (run node) viz animation and timeline recording", () => {
	it("emits member -> system on gate start and system -> boss PASS receipt when final gate passes", async () => {
		const h = makeGateHarness("wf-gate-viz-pass-");
		const created = await h.rt.createWf("boss", {
			nodes: {
				code: { target: "w1", goal: "Implement change" },
				gate: { run: ['node -e "process.exit(0)"'] },
			},
			edges: [{ from: "code", to: "gate" }],
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;

		const codeTaskId = await h.waitForStepTask(wfId, "code");
		h.deliverAs("w1", codeTaskId, "Implemented change");

		await waitFor(
			() => readWorkflowLedger(h.paths).workflows[wfId]?.status === "awaiting_settlement",
			10_000,
			"workflow awaiting_settlement after gate pass",
		);

		const msgs = h.feed.allMessages();
		const toSystem = msgs.find((m) => m.from === "w1" && m.to === "system" && m.kind === "system");
		expect(toSystem, `expected w1 -> system gate launch event: ${JSON.stringify(msgs)}`).toBeDefined();
		expect(toSystem!.summary).toContain(`[${wfId}/gate] $ node -e`);

		const gateResult = msgs.find((m) => m.from === "system" && m.to === "boss" && m.kind === "receipt");
		expect(gateResult, `expected system -> boss PASS receipt: ${JSON.stringify(msgs)}`).toBeDefined();
		expect(gateResult!.ok).toBe(true);
		expect(gateResult!.summary).toContain(`[${wfId}/gate PASS]`);
	});

	it("emits system -> boss FAIL receipt when terminal gate fails and blocks workflow", async () => {
		const h = makeGateHarness("wf-gate-viz-fail-");
		const created = await h.rt.createWf("boss", {
			nodes: {
				code: { target: "w1", goal: "Implement change" },
				gate: { run: ['node -e "console.error(\'boom\'); process.exit(1)"'] },
			},
			edges: [{ from: "code", to: "gate" }],
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;

		const codeTaskId = await h.waitForStepTask(wfId, "code");
		h.deliverAs("w1", codeTaskId, "Implemented change");

		await waitFor(
			() => readWorkflowLedger(h.paths).workflows[wfId]?.status === "blocked",
			10_000,
			"workflow blocked after gate fail",
		);

		const msgs = h.feed.allMessages();
		expect(msgs.some((m) => m.from === "w1" && m.to === "system" && m.kind === "system")).toBe(true);
		const failResult = msgs.find((m) => m.from === "system" && m.to === "boss" && m.kind === "receipt");
		expect(failResult, `expected system -> boss FAIL receipt: ${JSON.stringify(msgs)}`).toBeDefined();
		expect(failResult!.ok).toBe(false);
		expect(failResult!.summary).toContain(`[${wfId}/gate FAIL]`);
	});

	it("routes gate FAIL loop-back and gate PASS handoff directly from system with PASS/FAIL recorded in timeline", async () => {
		const h = makeGateHarness("wf-gate-viz-loop-");
		const checkCmd = `node -e "process.exit(require('node:fs').existsSync('.gate-pass-marker') ? 0 : 1)"`;

		const created = await h.rt.createWf("boss", {
			nodes: {
				code: { target: "w1", goal: "Write code until gate passes" },
				gate: { run: [checkCmd] },
				review: { target: "r1", goal: "Review verified code", readOnly: true },
			},
			edges: [
				{ from: "code", to: "gate" },
				{ from: "gate", to: "code", when: "fail", max: 2 },
				{ from: "gate", to: "review", when: "pass" },
			],
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;

		// Round 1: marker absent -> gate fails and loops back to w1 from `system`.
		const task1 = await h.waitForStepTask(wfId, "code");
		h.deliverAs("w1", task1, "First attempt");
		const task2 = await h.waitForStepTask(wfId, "code", task1);

		const msgsAfterFail = h.feed.allMessages();
		const loopMsg = msgsAfterFail.find((m) => m.from === "system" && m.to === "w1" && m.kind === "assign");
		expect(loopMsg, `expected system -> w1 FAIL loop-back message: ${JSON.stringify(msgsAfterFail)}`).toBeDefined();
		expect(loopMsg!.summary).toContain(`[${wfId}/gate FAIL]`);
		// No duplicate boss -> w1 dispatch for the gate-triggered loop task.
		expect(msgsAfterFail.some((m) => m.from === "boss" && m.to === "w1" && m.taskId === task2)).toBe(false);

		// Round 2: create marker inside the workflow worktree -> gate passes and hands off to r1 from `system`.
		const wtDir = h.rt.worktreeOf(wfId)?.path ?? h.dir;
		writeFileSync(join(wtDir, ".gate-pass-marker"), "ok\n", "utf8");
		h.deliverAs("w1", task2, "Fixed attempt");
		await h.waitForStepTask(wfId, "review");

		const msgsAfterPass = h.feed.allMessages();
		const passMsg = msgsAfterPass.find((m) => m.from === "system" && m.to === "r1" && m.kind === "assign");
		expect(passMsg, `expected system -> r1 PASS handoff message: ${JSON.stringify(msgsAfterPass)}`).toBeDefined();
		expect(passMsg!.summary).toContain(`[${wfId}/gate PASS]`);
		expect(msgsAfterPass.some((m) => m.from === "boss" && m.to === "r1")).toBe(false);
	});

	it("injects [DOWNSTREAM GATE] listing forbidden gate commands into upstream work tasks only", async () => {
		const h = makeGateHarness("wf-gate-prompt-");
		const created = await h.rt.createWf("boss", {
			nodes: {
				code: { target: "w1", goal: "Implement feature" },
				typecheck: { run: ["tsc --noEmit"] },
				test: { run: ["vitest run --token=sk-secret-token-1234567890"] },
				review: { target: "r1", goal: "Review feature", readOnly: true },
			},
			edges: [
				{ from: "code", to: "typecheck" },
				{ from: "typecheck", to: "test", when: "pass" },
				{ from: "test", to: "code", when: "fail", max: 2 },
				{ from: "test", to: "review", when: "pass" },
			],
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		const codeTaskId = await h.waitForStepTask(wfId, "code");

		const codeBody = h.rt.assignedTasks.get(codeTaskId)?.text ?? "";
		expect(codeBody).toContain("[DOWNSTREAM GATE]");
		expect(codeBody).toContain("Forbidden to run yourself");
		expect(codeBody).toContain("- typecheck: `tsc --noEmit`");
		expect(codeBody).toContain("- test: `vitest run");
		expect(codeBody).not.toContain("sk-secret-token-1234567890");
		expect(codeBody).not.toContain("Verified by:");
		expect(codeBody).not.toContain("Lin");

		// Standalone agent node with no downstream gate gets no [DOWNSTREAM GATE] block.
		const solo = await h.rt.createWf("boss", { target: "r1", goal: "Quick read-only check", readOnly: true });
		expect(solo.ok, solo.message).toBe(true);
		const soloTaskId = await h.waitForStepTask(solo.wfId!, "step");
		const soloBody = h.rt.assignedTasks.get(soloTaskId)?.text ?? "";
		expect(soloBody).not.toContain("[DOWNSTREAM GATE]");
	});

	it("attributes a loop-reentered gate launch to the member whose failed review triggered it", async () => {
		const h = makeGateHarness("wf-gate-viz-agent-fail-loop-");
		const created = await h.rt.createWf("boss", {
			nodes: {
				gate: { run: ['node -e "process.exit(0)"'] },
				review: { target: "r1", goal: "Review gate output", readOnly: true },
			},
			edges: [
				{ from: "gate", to: "review", when: "pass" },
				{ from: "review", to: "gate", when: "fail", max: 2 },
			],
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;

		const reviewTask1 = await h.waitForStepTask(wfId, "review");
		h.deliverAs("r1", reviewTask1, "Needs another gate pass", { verdict: "fail" });
		await h.waitForStepTask(wfId, "review", reviewTask1);

		const msgs = h.feed.allMessages();
		const loopGateLaunch = msgs.find(
			(m) => m.from === "r1" && m.to === "system" && m.kind === "system" && m.taskId === `${wfId}:gate`,
		);
		expect(loopGateLaunch, `expected r1 -> system gate launch after fail loop: ${JSON.stringify(msgs)}`).toBeDefined();
		expect(loopGateLaunch!.summary).toContain(`[${wfId}/gate] $ node -e`);
	});

	it("records pool member workflow delivery reports on the timeline (before temporary pool auto-release)", async () => {
		const h = makeGateHarness("wf-pool-deliver-viz-");
		const team = loadTeam(h.paths);
		hireMembers(team, h.paths, [{ name: "e1", codename: "Echo", role: "explorer", department: "", temporary: true }]);
		saveTeam(h.paths, team);
		h.rt.reload();
		const createdPool = await h.rt.handlePoolAction("boss", {
			action: "create",
			name: "scouts",
			role: "explorer",
			temporary: true,
			members: ["e1"],
		});
		expect(createdPool.ok, createdPool.message).toBe(true);

		const created = await h.rt.createWf("boss", { target: "scouts", goal: "Audit auth edge cases" });
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;

		const stepTaskId = await h.waitForStepTask(wfId, "step");
		h.deliverAs("e1", stepTaskId, "Found 2 auth edge cases in login.ts");

		await waitFor(() => loadTeam(h.paths).members.e1 === undefined, 10_000, "temporary explorer pool auto-dissolved");

		const msgs = h.feed.allMessages();
		const toPoolIdx = msgs.findIndex((m) => m.from === "boss" && m.to === "pool:scouts" && m.kind === "assign");
		const poolToMemberIdx = msgs.findIndex((m) => m.from === "pool:scouts" && m.to === "e1" && m.kind === "assign");
		const reportIdx = msgs.findIndex(
			(m) =>
				m.from === "e1" &&
				m.to === "boss" &&
				m.kind === "report" &&
				m.summary.includes("Found 2 auth edge cases in login.ts"),
		);
		const releaseIdx = msgs.findIndex(
			(m) => m.from === "system" && m.kind === "roster" && m.ok === false && m.toLabel === "Echo",
		);
		expect(toPoolIdx, `expected boss -> pool:scouts assign: ${JSON.stringify(msgs)}`).toBeGreaterThanOrEqual(0);
		expect(poolToMemberIdx, `expected pool:scouts -> e1 assign: ${JSON.stringify(msgs)}`).toBeGreaterThan(toPoolIdx);
		expect(reportIdx, `expected e1 -> boss report on timeline: ${JSON.stringify(msgs)}`).toBeGreaterThan(poolToMemberIdx);
		expect(releaseIdx, `expected system auto-release after delivery report: ${JSON.stringify(msgs)}`).toBeGreaterThan(reportIdx);
	});

	it("records agent-to-agent handoff, terminal agent report, and step failure on the timeline", async () => {
		const h = makeGateHarness("wf-agent-deliver-viz-");
		const created = await h.rt.createWf("boss", {
			nodes: {
				work: { target: "w1", goal: "Draft fix" },
				review: { target: "r1", goal: "Evaluate fix", readOnly: true },
			},
			edges: [{ from: "work", to: "review" }],
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;

		const workTaskId = await h.waitForStepTask(wfId, "work");
		h.deliverAs("w1", workTaskId, "Implemented fix");

		const reviewTaskId = await h.waitForStepTask(wfId, "review");
		const midMsgs = h.feed.allMessages();
		const handoff = midMsgs.find((m) => m.from === "w1" && m.to === "r1" && m.kind === "assign" && m.taskId === reviewTaskId);
		expect(handoff, `expected direct w1 -> r1 handoff on timeline: ${JSON.stringify(midMsgs)}`).toBeDefined();
		expect(handoff!.summary).toContain(`[${wfId}/work]`);
		expect(midMsgs.some((m) => m.from === "boss" && m.to === "r1" && m.taskId === reviewTaskId)).toBe(false);

		h.deliverAs("r1", reviewTaskId, "Verified clean", { verdict: "pass" });
		await waitFor(
			() => readWorkflowLedger(h.paths).workflows[wfId]?.status === "awaiting_settlement",
			10_000,
			"workflow awaiting_settlement after terminal review",
		);
		const endMsgs = h.feed.allMessages();
		const finalReport = endMsgs.find(
			(m) => m.from === "r1" && m.to === "boss" && m.kind === "report" && m.taskId === reviewTaskId,
		);
		expect(finalReport, `expected terminal r1 -> boss report on timeline: ${JSON.stringify(endMsgs)}`).toBeDefined();
		expect(finalReport!.ok).toBe(true);
		expect(finalReport!.summary).toContain(`[${wfId}/review PASS]`);

		// Step failure (e.g. turn error / crash) also surfaces a failed receipt on the timeline.
		const failing = await h.rt.createWf("boss", { target: "w1", goal: "Fail step", readOnly: true });
		expect(failing.ok, failing.message).toBe(true);
		const failWfId = failing.wfId!;
		const failTaskId = await h.waitForStepTask(failWfId, "step");
		h.rt.pool.runTask = async () => ({ status: "failed", text: "boom" });
		const failHost = (
			h.rt as unknown as {
				host: {
					onWorkflowTaskFailed: (input: {
						taskId: string;
						workflowId: string;
						workflowNodeId: string;
						reason: string;
						senderName?: string;
					}) => boolean;
				};
			}
		).host;
		expect(
			failHost.onWorkflowTaskFailed({
				taskId: failTaskId,
				workflowId: failWfId,
				workflowNodeId: "step",
				reason: "Unexpected runtime error",
				senderName: "w1",
			}),
		).toBe(true);
		const failMsg = h.feed
			.allMessages()
			.find((m) => m.from === "w1" && m.to === "boss" && m.kind === "receipt" && m.ok === false && m.taskId === failTaskId);
		expect(failMsg, "expected failed workflow step receipt on timeline").toBeDefined();
		expect(failMsg!.summary).toContain(`[${failWfId}/step FAILED]`);
	});
});
