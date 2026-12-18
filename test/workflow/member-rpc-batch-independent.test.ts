import { mkdirSync } from "node:fs";
import { expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import type { MemberRpcPayload, MemberRpcReply } from "../../src/rack/rack-protocol.ts";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { createMemberCreateTaskTool } from "../../src/tools/member/create-task.ts";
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

it("member RPC batch create_task: accepts empty-goal independent: true explorer item and still rejects other empty-goal items", async () => {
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
		const root = await rt.createTask("boss", "Build reliable session recovery across restarts", "boss", "user", {
			title: "Session recovery",
			verify: "pnpm vitest run test/workflow/member-rpc-batch-independent.test.ts",
		});
		await rt.createTask("m1", "Lead the engineering recovery wave");

		const rpc = rpcCallerOf(rt);
		const mgrCreate = createMemberCreateTaskTool(1, () => true, (payload) => rpc("m1", payload));
		const ctx = {} as Parameters<typeof mgrCreate.execute>[4];

		const batch = await mgrCreate.execute(
			"m-ct-batch-independent",
			{
				tasks: [
					{ target: "qing", options: { independent: true } },
					{ target: "w1" },
				],
			},
			undefined,
			undefined,
			ctx,
		);
		const batchText = textOf(batch);
		expect(batch.isError, batchText).toBe(true);
		expect(batchText).toContain("Batch create_task: 1/2 succeeded, 1 failed");
		expect(batchText).toContain("OK Qing · taskId=");
		expect(batchText).toContain("FAILED w1 · create_task requires a non-empty goal (or reviewOf / options.independent: true).");

		const taskId = batchText.match(/taskId=(t-[a-z0-9-]+)/)?.[1];
		expect(taskId).toBeTruthy();

		let rec = readTaskLedger(paths).get(taskId!);
		let hist = readTaskHistory(paths).find((h) => h.taskId === taskId);
		for (let i = 0; i < 40 && !rec && !hist; i += 1) {
			await new Promise((r) => setTimeout(r, 20));
			rec = readTaskLedger(paths).get(taskId!);
			hist = readTaskHistory(paths).find((h) => h.taskId === taskId);
		}
		const text = rec?.text ?? hist?.text ?? "";
		expect(text).toContain("Independent fresh-eyes acceptance of Session recovery");
		expect(text).toContain(`Original requirement (root ${root.taskId}): Build reliable session recovery across restarts`);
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
	} finally {
		releasePool();
		await rt.settlePending();
	}
});
