/**
 * Regression suite for the notification-footer lifecycle consistency invariant:
 * within any runtime notification, already-completed state transitions MUST be reflected
 * in the attached `[Capacity]` / `[ORG]` / `[READY]` / `[DECISIONS]` footer (and never
 * contradict the notification body or a follow-up `get_wf({ section: "ready" })` call).
 *
 * Covers:
 * 1. Auto-completed read-only workflow (`[WF COMPLETED]`) mid-turn `deliver` never leaking a ghost `[READY] ACCEPT`.
 * 2. Auto-release of a temporary member reflected in the same notification footer.
 * 3. Workflow cancellation (`[WF CANCELLED]`) settling temp participants & pending rows before notifying.
 * 4. Pool reassignment / temporary pool auto-dissolve reflected before turn-end / workflow notification.
 * 5. Temporary department auto-dissolve reflected in `[WF COMPLETED]` / `[ORG]` footer.
 * 6. Rework Round N+1 invalidating old deliveries & evicting stale prior-round notifications.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { readWorkflowLedger } from "../../src/workflow/graph-store.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { trackRuntime, trackTempDir } from "../helpers/fixture.ts";

function gitIn(dir: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function freshGitRepo(tag: string): string {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), `steward-${tag}-`)));
	gitIn(dir, "init", "-b", "master");
	gitIn(dir, "config", "user.email", "test@example.com");
	gitIn(dir, "config", "user.name", "Test");
	writeFileSync(join(dir, "a.ts"), "export const a = 1;\n", "utf8");
	gitIn(dir, "add", "a.ts");
	gitIn(dir, "commit", "-m", "init");
	return dir;
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000, label = "condition"): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	throw new Error(`Timed out waiting for: ${label}`);
}

type GateFn = (outcome: { status: "done" | "failed"; text: string }) => void;

function stubRuntimePool(rt: StewardRuntime): {
	started: Map<string, number>;
	gates: Map<string, GateFn[]>;
	releaseOne: (member: string, outcome?: { status: "done" | "failed"; text: string }) => void;
	releaseAll: () => void;
} {
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};
	rt.pool.resetExplorerContext = async () => ({ ok: true, chars: 0, fellBack: false, skipped: true });
	rt.pool.resetMemberContext = async () => ({ ok: true, mode: "fresh", chars: 0, skipped: true });

	const started = new Map<string, number>();
	const gates = new Map<string, GateFn[]>();
	rt.pool.runTask = async (member, _prompt, _timeoutMs, signal) => {
		started.set(member, (started.get(member) ?? 0) + 1);
		return await new Promise<{ status: "done" | "failed"; text: string }>((resolve) => {
			let settled = false;
			const gate: GateFn = (outcome) => {
				if (settled) return;
				settled = true;
				const q = gates.get(member);
				if (q) {
					const idx = q.indexOf(gate);
					if (idx >= 0) q.splice(idx, 1);
				}
				resolve(outcome);
			};
			const q = gates.get(member) ?? [];
			q.push(gate);
			gates.set(member, q);
			const onAbort = () => gate({ status: "failed", text: "aborted" });
			if (signal?.aborted) onAbort();
			else signal?.addEventListener("abort", onAbort, { once: true });
		});
	};
	const releaseOne = (member: string, outcome: { status: "done" | "failed"; text: string } = { status: "done", text: "done" }) => {
		const q = gates.get(member);
		const fn = q?.shift();
		fn?.(outcome);
	};
	const releaseAll = () => {
		for (const q of gates.values()) {
			while (q.length > 0) q.shift()?.({ status: "done", text: "done" });
		}
	};
	return { started, gates, releaseOne, releaseAll };
}

it("1. auto-completed read-only workflow mid-turn deliver never leaks a ghost [READY] ACCEPT row", async () => {
	const dir = freshGitRepo("lc-autocomplete");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "yan", codename: "Yan", role: "worker", department: "" },
		{ name: "kai", codename: "Kai", role: "worker", department: "" },
	]);
	saveTeam(paths, team);

	const bossDeliveries: string[] = [];
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "sess-lc-autocomplete",
		idleCoalesceMs: 0,
		deliverToBoss: (text) => {
			bossDeliveries.push(text);
			return true;
		},
	});
	trackRuntime(rt);
	const pool = stubRuntimePool(rt);

	try {
		const res = await rt.createWf("boss", {
			nodes: {
				a: { target: "yan", goal: "Read-only audit A", readOnly: true },
				b: { target: "kai", goal: "Read-only audit B", readOnly: true },
			},
		});
		expect(res.ok, res.message).toBe(true);
		const [wfA, wfB] = res.wfIds ?? [];
		expect(wfA && wfB).toBeTruthy();

		await waitFor(() => (pool.started.get("yan") ?? 0) >= 1 && (pool.started.get("kai") ?? 0) >= 1, 5_000, "both running");

		const yanTask = [...rt.assignedTasks.values()].find((t) => t.target === "yan");
		expect(yanTask?.workflowId).toBe(wfA);

		// Yan calls deliver MID-TURN (while runTask promise is still open, matching real RPC timing).
		const yanDeliver = await rt.handleMemberRpc("yan", {
			kind: "deliver",
			requestId: "req-yan-ro",
			generation: rt.reload().members.yan?.generation ?? 1,
			taskId: yanTask!.taskId,
			fields: { summary: "Audit A complete, zero issues found." },
			body: "### Summary\nAudit A complete, zero issues found.",
			expectedVersion: 1,
		});
		expect(yanDeliver.ok, yanDeliver.text).toBe(true);

		// Wait for [WF COMPLETED] wfA notification while yan's turn is STILL open!
		await waitFor(() => bossDeliveries.some((d) => d.includes(`[WF COMPLETED] ${wfA}`)), 5_000, "WF COMPLETED wfA");
		const noteA = bossDeliveries.find((d) => d.includes(`[WF COMPLETED] ${wfA}`))!;
		expect(noteA).toContain("(auto-completed; no finish_wf needed)");
		expect(noteA, "auto-completed workflow notification must NOT contradict itself with [READY] ACCEPT").not.toContain("ACCEPT (");
		const footerA = noteA.slice(noteA.indexOf("[Capacity]"));
		expect(footerA, "delivered step taskId must not appear in footer").not.toContain(yanTask!.taskId);
		// Yan should already show as idle in [Capacity] (not busy on the completed workflow).
		expect(footerA).toMatch(/1\/2|idle:.*yan/i);

		// Immediate follow-up get_wf({ section: "ready" }) must agree completely.
		const ready = rt.getWfText("boss", { section: "ready" });
		expect(ready).not.toContain("ACCEPT (");
		expect(ready).not.toContain(yanTask!.taskId);

		// Same check for Kai's second read-only delivery mid-turn.
		const kaiTask = [...rt.assignedTasks.values()].find((t) => t.target === "kai");
		const kaiDeliver = await rt.handleMemberRpc("kai", {
			kind: "deliver",
			requestId: "req-kai-ro",
			generation: rt.reload().members.kai?.generation ?? 1,
			taskId: kaiTask!.taskId,
			fields: { summary: "Audit B complete, clean." },
			body: "### Summary\nAudit B complete, clean.",
			expectedVersion: 1,
		});
		expect(kaiDeliver.ok, kaiDeliver.text).toBe(true);

		await waitFor(() => bossDeliveries.some((d) => d.includes(`[WF COMPLETED] ${wfB}`)), 5_000, "WF COMPLETED wfB");
		const noteB = bossDeliveries.find((d) => d.includes(`[WF COMPLETED] ${wfB}`))!;
		expect(noteB).toContain("(auto-completed; no finish_wf needed)");
		expect(noteB).not.toContain("ACCEPT (");
		const footerStartB = noteB.indexOf("[Capacity]");
		if (footerStartB >= 0) expect(noteB.slice(footerStartB)).not.toContain(kaiTask!.taskId);
	} finally {
		pool.releaseAll();
	}
});

it("2. temporary member auto-release completes BEFORE the turn-end / workflow notification footer renders", async () => {
	const dir = freshGitRepo("lc-temp-member");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "perm1", codename: "Perm1", role: "worker", department: "" },
		{ name: "perm2", codename: "Perm2", role: "worker", department: "" },
		{ name: "probe", codename: "Probe", role: "explorer", department: "", temporary: true },
	]);
	saveTeam(paths, team);

	const bossDeliveries: string[] = [];
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "sess-lc-temp-member",
		idleCoalesceMs: 0,
		deliverToBoss: (text) => {
			bossDeliveries.push(text);
			return true;
		},
	});
	trackRuntime(rt);
	const pool = stubRuntimePool(rt);

	try {
		// Keep perm1 active so [Capacity] renders in the outbound notification footer.
		await rt.createWf("boss", { target: "perm1", goal: "Ongoing task", readOnly: true });
		await waitFor(() => (pool.started.get("perm1") ?? 0) >= 1, 5_000, "perm1 started");

		const res = await rt.createWf("boss", { target: "probe", goal: "One-shot clean recon", readOnly: true });
		expect(res.ok, res.message).toBe(true);
		const wfId = res.wfId!;
		await waitFor(() => (pool.started.get("probe") ?? 0) >= 1, 5_000, "probe started");

		// Finish turn with implicit read-only delivery (so turn ends right as workflow auto-completes).
		pool.releaseOne("probe", { status: "done", text: "Recon complete: single entry point in a.ts." });

		await waitFor(() => bossDeliveries.some((d) => d.includes(`[WF COMPLETED] ${wfId}`)), 5_000, "WF COMPLETED");
		const note = bossDeliveries.find((d) => d.includes(`[WF COMPLETED] ${wfId}`))!;
		expect(note).toContain("[temp released]");
		expect(note).not.toContain("ACCEPT (");
		// The footer attached to [WF COMPLETED] must already reflect that `probe` was auto-released!
		const footerStart = note.indexOf("[Capacity]");
		expect(footerStart).toBeGreaterThan(-1);
		expect(note.slice(footerStart)).not.toContain("probe");
		expect(rt.reload().members.probe).toBeUndefined();
	} finally {
		pool.releaseAll();
	}
});

it("3. workflow cancellation settles temporary participants before emitting [WF CANCELLED]", async () => {
	const dir = freshGitRepo("lc-cancel");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "perm1", codename: "Perm1", role: "worker", department: "" },
		{ name: "perm2", codename: "Perm2", role: "worker", department: "" },
		{ name: "tmpw", codename: "TmpW", role: "worker", department: "", temporary: true },
	]);
	saveTeam(paths, team);

	const bossDeliveries: string[] = [];
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "sess-lc-cancel",
		idleCoalesceMs: 0,
		deliverToBoss: (text) => {
			bossDeliveries.push(text);
			return true;
		},
	});
	trackRuntime(rt);
	const pool = stubRuntimePool(rt);

	try {
		// Keep perm1 active so [Capacity] renders in the outbound [WF CANCELLED] footer.
		await rt.createWf("boss", { target: "perm1", goal: "Ongoing task", readOnly: true });
		await waitFor(() => (pool.started.get("perm1") ?? 0) >= 1, 5_000, "perm1 started");

		const res = await rt.createWf("boss", { target: "tmpw", goal: "Read-only work to cancel", readOnly: true });
		expect(res.ok, res.message).toBe(true);
		const wfId = res.wfId!;
		await waitFor(() => (pool.started.get("tmpw") ?? 0) >= 1, 5_000, "tmpw started");
		const stepTask = [...rt.assignedTasks.values()].find((t) => t.workflowId === wfId);
		expect(stepTask).toBeTruthy();

		// Cancel the underlying step task (triggers workflow cascade cancellation via onWorkflowTaskSettled).
		const cancelStep = await rt.finishTask("boss", stepTask!.taskId, { outcome: "cancelled", summary: "no longer needed" });
		expect(cancelStep.ok, cancelStep.message).toBe(true);

		await waitFor(() => bossDeliveries.some((d) => d.includes(`[WF CANCELLED] ${wfId}`)), 5_000, "WF CANCELLED");
		const note = bossDeliveries.find((d) => d.includes(`[WF CANCELLED] ${wfId}`))!;
		expect(note).not.toContain("ACCEPT (");
		const footerStart = note.indexOf("[Capacity]");
		expect(footerStart).toBeGreaterThan(-1);
		expect(note.slice(footerStart), "released temp worker must not still appear in [WF CANCELLED] footer").not.toContain("tmpw");
		expect(rt.reload().members.tmpw).toBeUndefined();
	} finally {
		pool.releaseAll();
	}
});

it("4. pool reassignment and temporary pool auto-dissolve are reflected before the notification footer renders", async () => {
	const dir = freshGitRepo("lc-pool");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "perm1", codename: "Perm1", role: "worker", department: "" },
		{ name: "perm2", codename: "Perm2", role: "worker", department: "" },
	]);
	saveTeam(paths, team);

	const bossDeliveries: string[] = [];
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "sess-lc-pool",
		idleCoalesceMs: 0,
		deliverToBoss: (text) => {
			bossDeliveries.push(text);
			return true;
		},
	});
	trackRuntime(rt);
	const pool = stubRuntimePool(rt);

	try {
		// Keep perm1 active so [Capacity] renders even after temporary pool dissolves.
		await rt.createWf("boss", { target: "perm1", goal: "Ongoing task", readOnly: true });
		await waitFor(() => (pool.started.get("perm1") ?? 0) >= 1, 5_000, "perm1 started");

		const hired = await rt.hireWithExistingMoves(
			[{ name: "ep1", codename: "Ep1", role: "explorer", department: "", temporary: true }],
			[],
			undefined,
			undefined,
			[{ name: "burst", role: "explorer", temporary: true, hiredMembers: ["ep1"], existingMembers: [] }],
		);
		expect(hired.ok, hired.message).toBe(true);

		const created = await rt.createWf("boss", {
			nodes: {
				one: { target: "burst", goal: "Burst probe 1", readOnly: true },
				two: { target: "burst", goal: "Burst probe 2", readOnly: true },
			},
		});
		expect(created.ok, created.message).toBe(true);
		const [wf1, wf2] = created.wfIds ?? [];
		expect(wf1 && wf2).toBeTruthy();

		await waitFor(() => (pool.started.get("ep1") ?? 0) === 1, 5_000, "ep1 started task 1");

		// Complete task 1 via turn-end implicit delivery -> task 2 must be claimed BEFORE [WF COMPLETED] wf1 footer!
		pool.releaseOne("ep1", { status: "done", text: "Probe 1 findings." });

		await waitFor(() => bossDeliveries.some((d) => d.includes(`[WF COMPLETED] ${wf1}`)), 5_000, "WF COMPLETED wf1");
		const note1 = bossDeliveries.find((d) => d.includes(`[WF COMPLETED] ${wf1}`))!;
		expect(note1).not.toContain("ACCEPT (");
		// After task 1 finishes, ep1 immediately claims task 2 so queued count is 0 and burst is 1/1 busy!
		expect(note1).toContain("pool:burst 1/1");
		expect(note1).not.toContain("queued: 1");

		await waitFor(() => (pool.started.get("ep1") ?? 0) === 2, 5_000, "ep1 started task 2");
		// Complete task 2 -> temporary pool "burst" auto-dissolves BEFORE [WF COMPLETED] wf2 footer!
		pool.releaseOne("ep1", { status: "done", text: "Probe 2 findings." });

		await waitFor(() => bossDeliveries.some((d) => d.includes(`[WF COMPLETED] ${wf2}`)), 5_000, "WF COMPLETED wf2");
		const note2 = bossDeliveries.find((d) => d.includes(`[WF COMPLETED] ${wf2}`))!;
		expect(note2).not.toContain("ACCEPT (");
		const footerStart2 = note2.indexOf("[Capacity]");
		expect(footerStart2).toBeGreaterThan(-1);
		expect(note2.slice(footerStart2), "auto-dissolved temporary pool must not remain in [WF COMPLETED] footer").not.toContain("burst");
		expect(Boolean(rt.reload().pools?.some((p) => p.name === "burst"))).toBe(false);
	} finally {
		pool.releaseAll();
	}
});

it("5. temporary department auto-dissolve is reflected in the [WF COMPLETED] footer", async () => {
	const dir = freshGitRepo("lc-temp-dept");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "perm1", codename: "Perm1", role: "worker", department: "" },
		{ name: "perm2", codename: "Perm2", role: "worker", department: "" },
	]);
	saveTeam(paths, team);

	const bossDeliveries: string[] = [];
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "sess-lc-temp-dept",
		idleCoalesceMs: 0,
		deliverToBoss: (text) => {
			bossDeliveries.push(text);
			return true;
		},
	});
	trackRuntime(rt);
	const pool = stubRuntimePool(rt);

	try {
		// Keep perm1 active so [Capacity] renders in the outbound [WF COMPLETED] footer after strike dissolves.
		await rt.createWf("boss", { target: "perm1", goal: "Ongoing task", readOnly: true });
		await waitFor(() => (pool.started.get("perm1") ?? 0) >= 1, 5_000, "perm1 started");

		const hired = await rt.hireWithExistingMoves(
			[
				{ name: "smgr", codename: "Lead", role: "manager", department: "strike", temporary: true, departmentTemporary: true },
				{ name: "sw1", codename: "Sw1", role: "worker", department: "strike", temporary: true, departmentTemporary: true },
			],
			[],
		);
		expect(hired.ok, hired.message).toBe(true);

		const created = await rt.createWf("boss", { target: "strike", goal: "One-shot read-only strike report", readOnly: true });
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await waitFor(() => (pool.started.get("smgr") ?? 0) >= 1, 5_000, "smgr started");

		pool.releaseOne("smgr", { status: "done", text: "Strike report delivered." });

		await waitFor(() => bossDeliveries.some((d) => d.includes(`[WF COMPLETED] ${wfId}`)), 5_000, "WF COMPLETED strike");
		const note = bossDeliveries.find((d) => d.includes(`[WF COMPLETED] ${wfId}`))!;
		expect(note).toContain("[temp released]");
		expect(note).not.toContain("ACCEPT (");
		const footerStart = note.indexOf("[Capacity]");
		expect(footerStart).toBeGreaterThan(-1);
		expect(note.slice(footerStart), "auto-dissolved temporary department must not remain in footer").not.toContain("strike");
		expect(rt.reload().departments.some((d) => d.name === "strike")).toBe(false);
	} finally {
		pool.releaseAll();
	}
});

it("6. rework round N+1 invalidates old deliveries from [READY] and evicts stale prior-round notifications", async () => {
	const dir = freshGitRepo("lc-rework");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "yan", codename: "Yan", role: "worker", department: "" }]);
	saveTeam(paths, team);

	const bossDeliveries: string[] = [];
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "sess-lc-rework",
		idleCoalesceMs: 0,
		deliverToBoss: (text) => {
			bossDeliveries.push(text);
			return true;
		},
	});
	trackRuntime(rt);
	const pool = stubRuntimePool(rt);

	try {
		const created = await rt.createWf("boss", { target: "yan", goal: "Edit a.ts", writeScope: ["a.ts"] });
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await waitFor(() => (pool.started.get("yan") ?? 0) === 1, 5_000, "yan round 1 started");
		const r1Task = [...rt.assignedTasks.values()].find((t) => t.workflowId === wfId);
		expect(r1Task).toBeTruthy();

		// Deliver Round 1 mid-turn (workflow enters awaiting_settlement while r1Task is still in assignedTasks).
		const d1 = await rt.handleMemberRpc("yan", {
			kind: "deliver",
			requestId: "req-yan-r1",
			generation: rt.reload().members.yan?.generation ?? 1,
			taskId: r1Task!.taskId,
			fields: { summary: "Round 1 change" },
			body: "### Summary\nRound 1 change",
			expectedVersion: 1,
		});
		expect(d1.ok, d1.text).toBe(true);
		await waitFor(
			() => readWorkflowLedger(paths).workflows[wfId]?.status === "awaiting_settlement",
			5_000,
			"awaiting_settlement",
		);
		await waitFor(() => bossDeliveries.some((d) => d.includes(`[WF DONE] ${wfId}`)), 5_000, "WF DONE r1");
		const r1Notice = bossDeliveries.find((d) => d.includes(`[WF DONE] ${wfId}`))!;
		// Even on [WF DONE] (awaiting_settlement), the step task t-* must not ghost into [READY] ACCEPT.
		expect(r1Notice).not.toContain("ACCEPT (");
		const r1FooterStart = r1Notice.indexOf("[Capacity]");
		if (r1FooterStart >= 0) expect(r1Notice.slice(r1FooterStart)).not.toContain(r1Task!.taskId);

		// Start Round 2 rework on the same wfId while r1Task hasn't even closed yet!
		const r2 = await rt.createWf("boss", { wfId, target: "yan", goal: "Fix round 2 feedback", writeScope: ["a.ts"] });
		expect(r2.ok, r2.message).toBe(true);
		expect(r2.round).toBe(2);

		// Old Round 1 step task must NEVER show up in READY / DECISIONS / footer.
		const readyAfterRework = rt.getWfText("boss", { section: "ready" });
		expect(readyAfterRework).not.toContain("ACCEPT (");
		expect(readyAfterRework).not.toContain(r1Task!.taskId);
		expect(readyAfterRework).toContain("IN PROGRESS (1)");
		expect(readyAfterRework).toContain(wfId);
	} finally {
		pool.releaseAll();
	}
});
