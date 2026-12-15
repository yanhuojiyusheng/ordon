import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { RackPool } from "../../src/rack/host.ts";
import { ensureDirs, hireMembers, saveTeam, loadTeam } from "../../src/team/team.ts";
import { TaskStore } from "../../src/workflow/task-store.ts";
import { trackTempDir } from "../helpers/fixture.ts";

interface MockRequestRecord {
	messages: Array<{ role?: string; content?: unknown; tool_calls?: unknown[]; tool_call_id?: string }>;
}

function makeToolCallSse(
	calls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>,
): string {
	const frame = (delta: Record<string, unknown>, finishReason: string | null): string =>
		`data: ${JSON.stringify({
			id: "deliver-term-probe",
			object: "chat.completion.chunk",
			model: "probe",
			choices: [{ index: 0, delta, finish_reason: finishReason }],
		})}\n\n`;
	const toolCalls = calls.map((call, index) => ({
		index,
		id: call.id,
		type: "function",
		function: { name: call.name, arguments: JSON.stringify(call.arguments) },
	}));
	return frame({ role: "assistant", tool_calls: toolCalls }, null) + frame({}, "tool_calls") + "data: [DONE]\n\n";
}

function makeTextSse(text: string): string {
	const frame = (delta: Record<string, unknown>, finishReason: string | null): string =>
		`data: ${JSON.stringify({
			id: "deliver-term-probe",
			object: "chat.completion.chunk",
			model: "probe",
			choices: [{ index: 0, delta, finish_reason: finishReason }],
		})}\n\n`;
	return frame({ role: "assistant", content: text }, null) + frame({}, "stop") + "data: [DONE]\n\n";
}

async function runDeliverScenario(
	tag: string,
	firstTurnToolCalls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>,
) {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), `steward-deliver-term-${tag}-`)));
	const agentDir = join(dir, "agent");
	mkdirSync(agentDir, { recursive: true });
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "Ari", role: "worker", department: "" }]);
	saveTeam(paths, team);

	const taskId = `t-term-${tag}`;
	const store = new TaskStore(paths);
	store.mutate((tasks, markDirty) => {
		tasks.set(taskId, {
			taskId,
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			text: "Complete the scoped change and deliver",
			title: "Scoped change",
			state: "active",
			createdAt: Date.now(),
			reportPath: join(paths.members, "worker-Ari-w1", "deliverables", `${taskId}.md`),
			generation: 1,
		});
		markDirty();
	});

	const requests: MockRequestRecord[] = [];
	const server = createServer(async (request, response) => {
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(chunk as Buffer);
		const body = JSON.parse(Buffer.concat(chunks).toString()) as MockRequestRecord;
		requests.push(body);
		response.writeHead(200, { "Content-Type": "text/event-stream" });
		if (requests.length === 1) {
			response.end(makeToolCallSse(firstTurnToolCalls));
			return;
		}
		// Any subsequent turn (e.g. a real follow-up talk/rework wake) answers in plain text.
		response.end(makeTextSse(`follow-up reply #${requests.length}`));
	});

	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	const pool = new RackPool({ cwd: dir, rackSize: 1, sessionsDir: paths.members, stewardRoot: paths.root });
	const rpcKinds: string[] = [];
	pool.onMemberRpc(async (_member, payload) => {
		rpcKinds.push(payload.kind);
		if (payload.kind === "deliver") {
			store.mutate((tasks, markDirty) => {
				const row = tasks.get(payload.taskId);
				if (row) {
					row.state = "pending_review";
					row.reportedDone = true;
					row.deliverableVersion = 1;
					markDirty();
				}
			});
			return {
				ok: true,
				text: `Delivered v1 for ${payload.taskId}`,
				details: { version: 1, bodyChars: payload.body.length, inline: true },
			};
		}
		if (payload.kind === "plan") {
			return { ok: true, text: "Plan updated", details: { done: 2, total: 2 } };
		}
		return { ok: true, text: "ok" };
	});

	try {
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("stub server must listen on TCP");
		writeFileSync(
			join(agentDir, "models.json"),
			JSON.stringify({
				providers: {
					stub: {
						baseUrl: `http://127.0.0.1:${address.port}/v1`,
						api: "openai-completions",
						apiKey: "test",
						models: [{ id: "probe", reasoning: false }],
					},
				},
			}),
		);
		process.env.PI_CODING_AGENT_DIR = agentDir;
		const member = team.members.w1!;
		pool.bindSession("w1", join(paths.members, member.sessionFile.replace(/^members\//, "")));
		pool.bindRole("w1", "worker", undefined, { codename: "Ari", model: "stub/probe", thinkingLevel: "low" });
		await pool.setMemberDir("w1", dir);

		const outcome = await pool.runTask("w1", `Execute task ${taskId}`, 30_000);
		expect(outcome.status, `sole-task deliver turn must settle cleanly: ${JSON.stringify(outcome)}`).toBe("done");
		expect(rpcKinds).toContain("deliver");
		expect(
			requests.length,
			`deliver must terminate the turn immediately without a wasted stop-tail LLM request (saw ${requests.length})`,
		).toBe(1);

		// Waking the member later with a rework/talk message must find a valid paired tool_result in the session transcript.
		await pool.insert("w1", "[from boss]\nFollow-up question after deliver", undefined, "followUp");
		const deadline = Date.now() + 15_000;
		while (requests.length < 2 && Date.now() < deadline) {
			await new Promise((resolve) => setTimeout(resolve, 25));
		}
		expect(requests.length, "a later wake must still trigger a new LLM turn cleanly").toBe(2);
		const secondMessages = requests[1]!.messages;
		const hasDeliverToolResult = secondMessages.some(
			(m) => m.role === "tool" && m.tool_call_id === "call-deliver-1",
		);
		expect(
			hasDeliverToolResult,
			`the paired tool_result for deliver must be persisted before any subsequent wake: ${JSON.stringify(secondMessages.map((m) => ({ role: m.role, tool_call_id: m.tool_call_id })))}`,
		).toBe(true);
	} finally {
		await pool.abort("w1").catch(() => undefined);
		await pool.shutdownAndWait().catch(() => undefined);
		await new Promise<void>((resolve) => server.close(() => resolve()));
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
	}
}

it("rack terminal deliver: sole-task deliver ends the turn after 1 LLM request with zero stop-tail round and keeps tool_result paired for later wakes", async () => {
	await runDeliverScenario("solo", [
		{
			id: "call-deliver-1",
			name: "deliver",
			arguments: { taskId: "t-term-solo", summary: "Completed the scoped fix cleanly." },
		},
	]);
}, 40_000);

it("rack terminal deliver: parallel plan + deliver in one turn still terminates after 1 LLM request via finishTurn", async () => {
	await runDeliverScenario("paired", [
		{
			id: "call-plan-1",
			name: "plan",
			arguments: {
				taskId: "t-term-paired",
				steps: [
					{ title: "Inspect", status: "done" },
					{ title: "Deliver", status: "done" },
				],
			},
		},
		{
			id: "call-deliver-1",
			name: "deliver",
			arguments: { taskId: "t-term-paired", summary: "Completed with parallel plan update." },
		},
	]);
}, 40_000);
