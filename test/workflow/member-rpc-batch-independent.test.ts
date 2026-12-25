import { mkdirSync } from "node:fs";
import { expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import type { MemberRpcPayload, MemberRpcReply } from "../../src/rack/rack-protocol.ts";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { createMemberCreateWfTool } from "../../src/tools/member/create-wf.ts";
import { readWorkflowLedger } from "../../src/workflow/graph-store.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { readTaskHistory } from "../../src/workflow/task-history.ts";
import { readTaskLedger } from "../../src/workflow/task-store.ts";
import { trackRuntime } from "../helpers/fixture.ts";
import { initGitRepo } from "./_task-model-fixture.ts";

function textOf(res: { content: Array<{ type: string; text?: string }> }): string {
	return res.content.map((c) => (c.type === "text" ? (c.text ?? "") : "")).join("\n");
}

/** Keep member turns gated so the dispatcher's task stays active while the member RPC is exercised. */
function stubGatedPool(rt: StewardRuntime): () => void {
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const pool = rt.pool as unknown as {
		runTask: (name: string, text: string) => Promise<{ status: "done"; text: string }>;
		insert: () => Promise<void>;
		setDir: () => Promise<void>;
		releaseDir: () => Promise<void>;
		syncContext: () => Promise<void>;
		resetExplorerContext: () => Promise<{ ok: boolean; chars: number; fellBack: boolean; skipped: boolean }>;
	};
	pool.runTask = async () => {
		await gate;
		return { status: "done", text: "Accepted: verified live behavior." };
	};
	pool.insert = async () => {};
	pool.setDir = async () => {};
	pool.releaseDir = async () => {};
	pool.syncContext = async () => {};
	pool.resetExplorerContext = async () => ({ ok: true, chars: 0, fellBack: false, skipped: true });
	return () => release();
}

function rpcCallerOf(rt: StewardRuntime): (member: string, payload: MemberRpcPayload) => Promise<MemberRpcReply> {
	return (rt as unknown as {
		handleMemberRpc(member: string, payload: MemberRpcPayload): Promise<MemberRpcReply>;
	}).handleMemberRpc.bind(rt);
}

it("member RPC batch create_wf: accepts empty-goal independent: true explorer item and still rejects other empty-goal items", async () => {
	const dir = initGitRepo("steward-member-batch-independent-");
	const paths = stewardPaths(dir);
	mkdirSync(paths.root, { recursive: true });
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "m1", codename: "Ada", role: "manager", department: "eng" },
		{ name: "qing", codename: "Qing", role: "explorer", department: "eng" },
		{ name: "w1", codename: "Bai", role: "worker", department: "eng" },
	]);
	team.departments = [{ name: "eng", manager: "m1", members: ["m1", "qing", "w1"] }];
	saveTeam(paths, team);

	const rt = new StewardRuntime({ cwd: dir, sessionId: "sess-member-batch-independent", deliverToBoss: () => {} });
	trackRuntime(rt);
	const releasePool = stubGatedPool(rt);

	try {
		const root = await rt.createTask("boss", "Build reliable session recovery across restarts and redesign web dashboard", "boss", "user", {
			title: "Session recovery",
			verify: "pnpm vitest run test/workflow/member-rpc-batch-independent.test.ts",
		});
		const mgrTask = await rt.createTask("m1", "Lead the engineering recovery wave", "boss", undefined, {
			context: "Backend recovery only; web dashboard belongs to another department",
			verify: "pnpm vitest run test/workflow/member-rpc-batch-independent.test.ts",
			boundaries: "Stay within src/workflow/",
		});

		const rpc = rpcCallerOf(rt);
		const mgrCreate = createMemberCreateWfTool(1, () => true, (payload) => rpc("m1", payload));
		const ctx = {} as Parameters<typeof mgrCreate.execute>[4];

		// Empty-goal non-independent worker node must be rejected upfront by schema/graph compiler.
		const bad = await mgrCreate.execute("m-cw-bad", { nodes: { work: { target: "w1" } } }, undefined, undefined, ctx);
		expect(bad.isError, textOf(bad)).toBe(true);
		expect(textOf(bad)).toContain("goal");

		// Empty-goal independent: true explorer node succeeds via create_wf({ nodes }) and anchors to Manager's own department contract!
		const okRes = await mgrCreate.execute(
			"m-cw-independent",
			{
				nodes: { probe: { target: "qing", independent: true } },
			},
			undefined,
			undefined,
			ctx,
		);
		const okText = textOf(okRes);
		expect(okRes.isError, okText).not.toBe(true);
		const wfId = okText.match(/(wf-[a-z0-9-]+)/)?.[1];
		expect(wfId, okText).toBeTruthy();

		const stepTaskId = readWorkflowLedger(paths).workflows[wfId!]?.nodes.probe?.taskId;
		expect(stepTaskId).toBeTruthy();

		let rec = readTaskLedger(paths).get(stepTaskId!);
		let hist = readTaskHistory(paths).find((h) => h.taskId === stepTaskId);
		for (let i = 0; i < 40 && !rec && !hist; i += 1) {
			await new Promise((r) => setTimeout(r, 20));
			rec = readTaskLedger(paths).get(stepTaskId!);
			hist = readTaskHistory(paths).find((h) => h.taskId === stepTaskId);
		}
		const text = rec?.text ?? hist?.text ?? "";
		expect(text).toContain("[Independent acceptance mode — clean-room verification]");
		expect(text).toContain(`Original requirement (parent ${mgrTask.taskId}): Lead the engineering recovery wave`);
		expect(text).toContain("Parent context: Backend recovery only; web dashboard belongs to another department");
		expect(text).toContain("Constraints: Stay within src/workflow/");
		expect(text).not.toContain("redesign web dashboard");
		expect(text).toContain("no prior review verdicts, fix suggestions, [BOARD], or [FACTS] are inherited");
		if (rec) {
			expect(rec.target).toBe("qing");
			expect(rec.readOnly).toBe(true);
			expect(rec.independent).toBe(true);
		} else {
			expect(hist?.targetRole).toBe("explorer");
			expect(hist?.independent).toBe(true);
		}
		expect([...readTaskLedger(paths).values()].filter((t) => t.target === "w1")).toEqual([]);

		// When a Manager holds a second department mission, explicit parentTaskId anchors clean-room verification to that department contract (not Boss's global root).
		const mgrTask2 = await rt.createTask("m1", "Harden auth retry backoff", "boss", undefined, {
			parentTaskId: root.taskId,
			context: "Auth retry scope only",
		});
		const viaMgrTask2 = await rt.createTask("qing", "", "m1", undefined, {
			independent: true,
			parentTaskId: mgrTask2.taskId,
		});
		const viaMgrTask2Text =
			readTaskLedger(paths).get(viaMgrTask2.taskId)?.text ??
			readTaskHistory(paths).find((h) => h.taskId === viaMgrTask2.taskId)?.text ??
			"";
		expect(viaMgrTask2Text).toContain(`Original requirement (parent ${mgrTask2.taskId}): Harden auth retry backoff`);
		expect(viaMgrTask2Text).toContain("Parent context: Auth retry scope only");
		expect(viaMgrTask2Text).not.toContain("redesign web dashboard");

		// Boss calling independent: true with a manager's task as parentTaskId still climbs all the way to Boss's global root.
		const viaBossFromMgr = await rt.createTask("qing", "", "boss", undefined, {
			independent: true,
			parentTaskId: mgrTask.taskId,
		});
		const viaBossFromMgrText =
			readTaskLedger(paths).get(viaBossFromMgr.taskId)?.text ??
			readTaskHistory(paths).find((h) => h.taskId === viaBossFromMgr.taskId)?.text ??
			"";
		expect(viaBossFromMgrText).toContain(
			`Original requirement (root ${root.taskId}): Build reliable session recovery across restarts and redesign web dashboard`,
		);
		expect(viaBossFromMgrText).not.toContain("Lead the engineering recovery wave");
	} finally {
		releasePool();
		await rt.settlePending();
	}
});

it("member RPC update_wf graph patch reports the overlap warning block exactly once like the boss tool", async () => {
	const dir = initGitRepo("steward-member-rpc-update-dedupe-");
	const paths = stewardPaths(dir);
	mkdirSync(paths.root, { recursive: true });
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "m1", codename: "Mia", role: "manager", department: "eng" },
		{ name: "w1", codename: "Bai", role: "worker", department: "eng" },
		{ name: "w2", codename: "Yan", role: "worker", department: "eng" },
		{ name: "w3", codename: "Hai", role: "worker", department: "eng" },
	]);
	team.departments = [{ name: "eng", manager: "m1", members: ["m1", "w1", "w2", "w3"] }];
	saveTeam(paths, team);

	const rt = new StewardRuntime({ cwd: dir, sessionId: "sess-member-rpc-update-dedupe", deliverToBoss: () => {} });
	trackRuntime(rt);
	const releasePool = stubGatedPool(rt);
	const waiters: Record<string, Array<() => void>> = {};
	rt.pool.runTask = async (member: string) => {
		await new Promise<void>((resolve) => {
			(waiters[member] ??= []).push(resolve);
		});
		return { status: "done", text: "done" };
	};
	const releaseOne = (member: string): void => {
		waiters[member]?.shift()?.();
	};
	const rpc = rpcCallerOf(rt);
	try {
		const active = await rpc("m1", {
			kind: "create_wf",
			requestId: "req-active",
			generation: 1,
			target: "w1",
			goal: "Edit other.ts",
			writeScope: ["other.ts"],
		});
		expect(active.ok, active.text).toBe(true);

		const queued = await rpc("m1", {
			kind: "create_wf",
			requestId: "req-queued",
			generation: 1,
			nodes: {
				a: { target: "w2", goal: "Prepare scaffold", writeScope: ["app.ts"] },
				r: { target: "w3", goal: "Inspect repo", readOnly: true },
				c: { target: "w2", goal: "Edit other.ts in scope", writeScope: ["other.ts"] },
			},
			edges: ["a -> r", "a -> c", "r -> c"],
		});
		expect(queued.ok, queued.text).toBe(true);
		const ledger = readWorkflowLedger(paths).workflows;
		const wfB = Object.values(ledger).find((wf) => wf.owner === "m1" && Boolean(wf.nodes.a) && Boolean(wf.nodes.c));
		expect(wfB, "the queued workflow must exist in the ledger").toBeTruthy();
		const waitFor = async (predicate: () => boolean, label: string): Promise<void> => {
			const deadline = Date.now() + 5_000;
			while (Date.now() < deadline) {
				if (predicate()) return;
				await new Promise((resolve) => setTimeout(resolve, 10));
			}
			throw new Error(`timed out waiting for ${label}`);
		};
		const nodeOf = (nodeId: string) => {
			const wf = readWorkflowLedger(paths).workflows[wfB!.id];
			return wf?.nodes[nodeId];
		};
		await waitFor(() => Boolean(nodeOf("a")?.taskId), "node a dispatch");
		const delivered = await rpc("w2", {
			kind: "deliver",
			requestId: "req-deliver-a",
			generation: 1,
			taskId: nodeOf("a")!.taskId!,
			fields: { summary: "Prepared scaffold.", verdict: "pass" },
			body: "## Summary\n\nPrepared scaffold.",
			expectedVersion: 1,
		});
		expect(delivered.ok, delivered.text).toBe(true);
		releaseOne("w2");
		await waitFor(() => Boolean(nodeOf("r")?.taskId), "node r dispatch after a completes");

		// Dropping r -> c makes c ready while r is still running and w1 still edits other.ts, so the runtime patches
		// the graph and dispatches c with an embedded write-overlap warning.
		const originalUpdateWf = rt.updateWf.bind(rt);
		let rawMessage = "";
		rt.updateWf = async (...args) => {
			const result = await originalUpdateWf(...args);
			rawMessage = result.message;
			return result;
		};
		const patched = await rpc("m1", {
			kind: "update_wf",
			requestId: "req-patch",
			generation: 1,
			wfId: wfB!.id,
			edges: ["a -> r", "a -> c"],
		});
		expect(patched.ok, patched.text).toBe(true);
		expect(rawMessage, "precondition: the runtime message already embeds the overlap block").toContain("[Potential write overlap]");
		expect(patched.text).toContain("other.ts");
		expect(patched.text.split("[Potential write overlap]").length - 1, `the overlap warning block must appear exactly once: ${patched.text}`).toBe(1);
	} finally {
		for (const list of Object.values(waiters)) {
			for (const resolve of list) resolve();
		}
		releasePool();
		await rt.settlePending(1_000);
	}
});
