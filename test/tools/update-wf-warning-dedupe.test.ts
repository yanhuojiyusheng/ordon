import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import { hireMembers, saveTeam } from "../../src/team/team.js";
import { createCreateWfTool } from "../../src/tools/boss/create-wf.js";
import { createUpdateWfTool } from "../../src/tools/boss/update-wf.js";
import { StewardRuntime } from "../../src/workflow/runtime.js";
import { freshTemplateRepo, trackRuntime } from "../helpers/fixture.js";

/**
 * Regression for the duplicated `[Potential write overlap]` / `[Same-file parallel (disjoint symbols)]` blocks in Boss
 * `update_wf`: the runtime embeds those blocks in `message` on the in-flight topology-patch and loop-unlock paths (via
 * `executeEffects().notes`) while reporting them only through `warnings`/`parallelNotes` on the running-node contract
 * patch and batch paths. The tool must show every warning exactly once — never twice, never dropped.
 */

type ToolResult = {
	content: { type: "text"; text: string }[];
	details: Record<string, unknown>;
	isError?: boolean;
};
type Executable = { execute: (...args: unknown[]) => Promise<ToolResult> };

const TOOL_CTX = { cwd: "/tmp" } as never;
const textOf = (result: ToolResult): string => result.content.map((part) => part.text).join("\n");
const countOf = (text: string, needle: string): number => text.split(needle).length - 1;

function stubUpdateTool(updateWfResult: Record<string, unknown>): Executable {
	const runtime = {
		config: { language: "en" },
		isPaused: false,
		updateWf: async () => updateWfResult,
	} as unknown as StewardRuntime;
	return createUpdateWfTool(() => runtime) as unknown as Executable;
}

it("update_wf appends warnings and parallel notes once on the normal running-node patch path", async () => {
	const warning = "t-1 (Bai(w1) · active) -> other.ts";
	const parallel = "t-2 (Yan(w2) · active) -> runtime-tasks.ts#reworkTask";
	const tool = stubUpdateTool({
		ok: true,
		wfId: "wf-1",
		nodeId: "a",
		message: 'Updated wf-1 (node "a" · Bai): contract saved.',
		warnings: [warning],
		parallelNotes: [parallel],
	});
	const result = await tool.execute("u-normal", { wfId: "wf-1", context: "x" }, undefined, undefined, TOOL_CTX);
	const text = textOf(result);
	expect(result.isError).toBeUndefined();
	expect(countOf(text, "[Potential write overlap]")).toBe(1);
	expect(countOf(text, `- ${warning}`)).toBe(1);
	expect(countOf(text, "[Same-file parallel (disjoint symbols)]")).toBe(1);
	expect(countOf(text, `- ${parallel}`)).toBe(1);
});

it("update_wf does not duplicate a warning block the runtime already embedded in the topology-patch message", async () => {
	const warning = "t-1 (Bai(w1) · active) -> other.ts";
	const tool = stubUpdateTool({
		ok: true,
		wfId: "wf-1",
		message: `Patched wf-1 topology (v2: -1 edge):\n[wf-1] running\n[Potential write overlap]\n- ${warning}`,
		warnings: [warning],
	});
	const result = await tool.execute("u-patch", { wfId: "wf-1", edges: ["a -> r"] }, undefined, undefined, TOOL_CTX);
	const text = textOf(result);
	expect(countOf(text, "[Potential write overlap]"), "the embedded block must appear exactly once").toBe(1);
	expect(countOf(text, `- ${warning}`)).toBe(1);
});

it("update_wf keeps warnings the runtime message did not carry alongside embedded ones (batch mix)", async () => {
	const embedded = "t-1 (Bai(w1) · active) -> other.ts";
	const separate = "t-3 (Hai(w3) · active) -> app.ts";
	const tool = stubUpdateTool({
		ok: true,
		succeeded: 2,
		failed: 0,
		message: `update_wf: 2/2 succeeded:\n- wf-1: ok — Patched wf-1 topology:\n[Potential write overlap]\n- ${embedded}\n- wf-2: ok — contract saved.`,
		warnings: [embedded, separate],
	});
	const result = await tool.execute("u-batch", { wfId: ["wf-1", "wf-2"], context: "x" }, undefined, undefined, TOOL_CTX);
	const text = textOf(result);
	expect(countOf(text, `- ${embedded}`), "the already-embedded warning line is not repeated").toBe(1);
	expect(countOf(text, `- ${separate}`), "the missing warning is still appended").toBe(1);
	expect(countOf(text, "[Potential write overlap]"), "only the missing block header is appended").toBe(2);
});

it("update_wf topology patch over a real runtime reports the overlap warning exactly once", async () => {
	const dir = freshTemplateRepo("update-wf-dedupe", {
		branch: "master",
		files: { ".gitignore": ".steward-tmp-owner.json\n", "other.ts": "export const other = 1;\n" },
		userEmail: "test@example.com",
		userName: "Test",
		commitMessage: "initial commit",
	});
	const rt = new StewardRuntime({ cwd: dir, sessionId: "sess-update-wf-dedupe", deliverToBoss: () => {} });
	trackRuntime(rt);
	rt.pool.setMemberTaskReadOnly = async () => {};
	rt.pool.setMemberWriteScope = async () => {};
	hireMembers(rt.team, rt.paths, [
		{ name: "w1", codename: "Bai", role: "worker", department: "" },
		{ name: "w2", codename: "Yan", role: "worker", department: "" },
		{ name: "w3", codename: "Hai", role: "worker", department: "" },
	]);
	saveTeam(rt.paths, rt.team);

	const waiters: Record<string, Array<() => void>> = { w1: [], w2: [], w3: [] };
	rt.pool.runTask = async (member: string) => {
		await new Promise<void>((resolve) => {
			(waiters[member] ??= []).push(resolve);
		});
		return { status: "done", text: "done" };
	};
	const releaseOne = (member: string): void => {
		waiters[member]?.shift()?.();
	};
	const waitFor = async (predicate: () => boolean, label: string): Promise<void> => {
		const deadline = Date.now() + 5_000;
		while (Date.now() < deadline) {
			if (predicate()) return;
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		throw new Error(`timed out waiting for ${label}`);
	};
	const nodeOf = (wfId: string, nodeId: string) => {
		const snap = JSON.parse(rt.getWfText("boss", { wfId, format: "json", detail: "full" })) as {
			workflow: { nodes: Array<{ id: string; state: string; taskId?: string }> };
		};
		return snap.workflow.nodes.find((node) => node.id === nodeId);
	};

	const createTool = createCreateWfTool(() => rt);
	const updateTool = createUpdateWfTool(() => rt);
	const ctx = { cwd: dir } as unknown as ExtensionToolContext;
	try {
		const owner = await createTool.execute(
			"c1",
			{ target: "w1", goal: "Edit other.ts", writeScope: ["other.ts"] },
			undefined,
			undefined,
			ctx,
		);
		expect(owner.isError, textOf(owner as unknown as ToolResult)).toBeFalsy();

		const target = await createTool.execute(
			"c2",
			{
				nodes: {
					a: { target: "w3", goal: "Write b.ts", writeScope: ["b.ts"] },
					r: { target: "w2", goal: "Inspect repo", readOnly: true },
					w: { target: "w3", goal: "Edit other.ts", writeScope: ["other.ts"] },
				},
				edges: ["a -> r", "a -> w", "r -> w"],
			},
			undefined,
			undefined,
			ctx,
		);
		expect(target.isError, textOf(target as unknown as ToolResult)).toBeFalsy();
		const wfId = (target.details as { wfId?: string }).wfId!;

		await waitFor(() => Boolean(nodeOf(wfId, "a")?.taskId), "node a dispatch");
		const delivered = await rt.handleMemberRpc("w3", {
			kind: "deliver",
			requestId: "req-deliver-a",
			generation: 1,
			taskId: nodeOf(wfId, "a")!.taskId!,
			fields: { summary: "Wrote b.ts.", verdict: "pass" },
			body: "## Summary\n\nWrote b.ts.",
			expectedVersion: 1,
		});
		expect(delivered.ok, delivered.text).toBe(true);
		releaseOne("w3");
		await waitFor(() => Boolean(nodeOf(wfId, "r")?.taskId), "node r dispatch after a completes");

		// Dropping `r -> w` makes the waiting writer `w` ready while `r` is still running: its dispatch overlaps the
		// live writer `w1` (other.ts) from the other workflow, so the runtime emits a write-overlap warning.
		const patched = await updateTool.execute(
			"u1",
			{ wfId, edges: ["a -> r", "a -> w"] },
			undefined,
			undefined,
			ctx,
		);
		const text = textOf(patched as unknown as ToolResult);
		expect(patched.isError, text).toBeUndefined();
		expect(text, "the overlap warning must be reported").toContain("other.ts");
		expect(countOf(text, "[Potential write overlap]"), "and reported exactly once").toBe(1);
		expect(countOf(text, "[Same-file parallel (disjoint symbols)]")).toBeLessThanOrEqual(1);
	} finally {
		for (const list of Object.values(waiters)) {
			for (const resolve of list) resolve();
		}
	}
});
