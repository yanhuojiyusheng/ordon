import { expect, it } from "vitest";
import type { MemberRpcPayload, MemberRpcReply } from "../../src/rack/rack-protocol.ts";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { createMemberCreateWfTool } from "../../src/tools/member/create-wf.ts";
import { createFireTool } from "../../src/tools/member/fire.ts";
import { createNoteTool } from "../../src/tools/member/note.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { readTaskLedger } from "../../src/workflow/task-store.ts";
import { freshProject, trackRuntime } from "../helpers/fixture.ts";

function setupMemberTrim(tag: string) {
	const { dir, paths, team } = freshProject(tag);
	hireMembers(team, paths, [
		{ name: "m_fix", codename: "Wade", role: "manager", department: "fix" },
		{ name: "w1", codename: "Ash", role: "worker", department: "fix", manager: "m_fix" },
		{ name: "w2", codename: "Blair", role: "worker", department: "fix", manager: "m_fix" },
	]);
	saveTeam(paths, team);
	const rt = new StewardRuntime({ cwd: dir, sessionId: `sess-${tag}`, deliverToBoss: () => {} });
	trackRuntime(rt);
	const pool = rt.pool as unknown as {
		runTask: () => Promise<{ status: "done"; text: string }>;
		insert: () => Promise<void>;
		setDir: () => Promise<void>;
		releaseDir: () => Promise<void>;
		syncContext: () => Promise<void>;
	};
	pool.runTask = async () => ({ status: "done", text: "done" });
	pool.insert = async () => {};
	pool.setDir = async () => {};
	pool.releaseDir = async () => {};
	pool.syncContext = async () => {};
	const rpc = (member: string, payload: MemberRpcPayload): Promise<MemberRpcReply> =>
		(rt as unknown as { handleMemberRpc(member: string, payload: MemberRpcPayload): Promise<MemberRpcReply> }).handleMemberRpc(member, payload);
	return { dir, paths, rt, rpc };
}

function textOf(result: { content: ReadonlyArray<{ type: string; text?: string }> }): string {
	return result.content.map((item) => (item.type === "text" ? (item.text ?? "") : "")).join("\n");
}

it("member create_wf trims padded single and graph node targets before member-rpc resolves them", async () => {
	const { paths, rpc } = setupMemberTrim("member-trim-create");
	const create = createMemberCreateWfTool(1, () => true, (payload) => rpc("m_fix", payload));
	const ctx = {} as Parameters<typeof create.execute>[4];

	const single = await create.execute("trim-single", { target: "  w1  ", goal: "Trimmed single target" }, undefined, undefined, ctx);
	expect(single.isError, textOf(single)).not.toBe(true);
	expect(textOf(single)).toContain("wf-");
	expect([...readTaskLedger(paths).values()].some((task) => task.target === "w1" && task.text.includes("Trimmed single target"))).toBe(true);

	const graph = await create.execute(
		"trim-graph",
		{ nodes: { t1: { target: "  w2  ", goal: "Trimmed graph target" } } },
		undefined,
		undefined,
		ctx,
	);
	expect(graph.isError, textOf(graph)).not.toBe(true);
	expect(textOf(graph)).toContain("wf-");
	expect([...readTaskLedger(paths).values()].some((task) => task.target === "w2" && task.text.includes("Trimmed graph target"))).toBe(true);
});

it("member fire trims padded names, drops blank entries, and resolves the remaining names", async () => {
	const { paths, rpc } = setupMemberTrim("member-trim-fire");
	const fire = createFireTool(1, () => true, (payload) => rpc("m_fix", payload));
	const ctx = {} as Parameters<typeof fire.execute>[4];

	const blank = await fire.execute("trim-fire-blank", { names: ["   ", "  "] }, undefined, undefined, ctx);
	expect(blank.isError).toBe(true);
	expect(loadTeam(paths).members.w1).toBeTruthy();

	const result = await fire.execute("trim-fire", { names: ["  w1  ", "   ", " w2 "] }, undefined, undefined, ctx);
	expect(result.isError, textOf(result)).not.toBe(true);
	const team = loadTeam(paths);
	expect(team.members.w1, "trimmed fire target w1 must resolve and be fired").toBeUndefined();
	expect(team.members.w2, "trimmed fire target w2 must resolve and be fired").toBeUndefined();
	expect(team.members.m_fix).toBeTruthy();
});

it("member note trims a padded target before member-rpc resolves it", async () => {
	const { rpc } = setupMemberTrim("member-trim-note");
	const note = createNoteTool(1, () => true, (payload) => rpc("m_fix", payload));
	const ctx = {} as Parameters<typeof note.execute>[4];

	const result = await note.execute("trim-note", { target: "  w1  ", text: "trimmed note" }, undefined, undefined, ctx);
	expect(result.isError, textOf(result)).not.toBe(true);
	expect(textOf(result)).toContain("for w1");
});
