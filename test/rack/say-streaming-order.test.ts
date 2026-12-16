import { expect, it } from "vitest";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RackPool } from "../../src/rack/host.ts";
import { trackTempDir } from "../helpers/fixture.ts";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function until(predicate: () => boolean, timeoutMs: number, stepMs = 20): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return true;
		await sleep(stepMs);
	}
	return predicate();
}

interface MockMessage {
	role?: string;
	content?: unknown;
	tool_calls?: Array<{ id?: string }>;
	tool_call_id?: string;
}

interface MockRequest {
	messages: MockMessage[];
}

const textOf = (content: unknown): string =>
	typeof content === "string"
		? content
		: Array.isArray(content)
			? content.map((part) => (part as { text?: string }).text ?? "").join("\n")
			: "";

const frame = (delta: Record<string, unknown>, finishReason: string | null): string =>
	`data: ${JSON.stringify({
		id: "say-stream-order",
		object: "chat.completion.chunk",
		model: "probe",
		choices: [{ index: 0, delta, finish_reason: finishReason }],
	})}\n\n`;

it("rack say: a receipt sent while a tool call is streaming lands after its tool_result and is visible next turn", async () => {
	// Defect site: `say` appended a custom_message straight into sessionManager while the member was mid-turn,
	// which put it between assistant(tool_calls) and its tool_result in the next request projection
	// (assistant(tool_calls) → tool("No result provided") → user(receipt) → tool(actual result)).
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), "steward-say-stream-order-")));
	const agentDir = join(dir, "agent");
	const workdir = join(dir, "wt");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(workdir, { recursive: true });
	const startedMarker = join(workdir, "tool-started");
	const releaseMarker = join(workdir, "tool-release");

	const requests: MockRequest[] = [];
	const server = createServer(async (request, response) => {
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(chunk as Buffer);
		const body = JSON.parse(Buffer.concat(chunks).toString()) as MockRequest;
		requests.push(body);
		response.writeHead(200, { "Content-Type": "text/event-stream" });
		if (requests.length === 1) {
			const command = `touch ${JSON.stringify(startedMarker)}; i=0; while [ ! -f ${JSON.stringify(releaseMarker)} ]; do sleep 0.05; i=$((i+1)); if [ $i -gt 400 ]; then exit 2; fi; done; echo TOOL-DONE`;
			response.end(
				frame(
					{
						role: "assistant",
						tool_calls: [
							{
								index: 0,
								id: "call-bash-1",
								type: "function",
								function: { name: "bash", arguments: JSON.stringify({ command }) },
							},
						],
					},
					null,
				) +
					frame({}, "tool_calls") +
					"data: [DONE]\n\n",
			);
			return;
		}
		response.end(frame({ role: "assistant", content: `turn reply #${requests.length}` }, null) + frame({}, "stop") + "data: [DONE]\n\n");
	});

	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	const pool = new RackPool({ cwd: dir, rackSize: 1, sessionsDir: join(dir, "sessions") });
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
						models: [{ id: "probe", reasoning: false, contextWindow: 200_000, maxTokens: 8_000 }],
					},
				},
			}),
		);
		process.env.PI_CODING_AGENT_DIR = agentDir;
		pool.bindSession("w1", join(dir, "sessions", "w1.jsonl"));
		pool.bindRole("w1", "worker", undefined, { codename: "Wren", model: "stub/probe", thinkingLevel: "low" });
		await pool.setMemberDir("w1", workdir);

		const running = pool.runTask("w1", "Run the bash tool and wait for it to finish", 60_000);
		expect(await until(() => existsSync(startedMarker), 15_000), "the stub tool call must reach the bash tool").toBe(true);
		expect(requests.length, "the member must still be inside its first turn (tool call in flight)").toBe(1);

		const ack = await pool.say("w1", "MID-TURN-SAY: receipt during tool execution");
		expect(existsSync(releaseMarker), "say must return while the tool is still running").toBe(false);
		expect(ack, "say during a streaming turn must reply before the turn settles").toBeUndefined();
		expect(requests.length, "say must not wake a model request of its own").toBe(1);

		writeFileSync(releaseMarker, "go");
		const outcome = await running;
		expect(outcome.status, `the tool turn must settle cleanly: ${JSON.stringify(outcome)}`).toBe("done");
		expect(requests.length, "the tool result must trigger the next model request").toBeGreaterThanOrEqual(2);

		const next = requests[1]!.messages;
		const assistantIndex = next.findIndex((message) => message.role === "assistant" && Array.isArray(message.tool_calls) && message.tool_calls.length > 0);
		const toolIndex = next.findIndex((message) => message.role === "tool" && message.tool_call_id === "call-bash-1");
		const sayIndex = next.findIndex((message) => textOf(message.content).includes("MID-TURN-SAY"));
		expect(assistantIndex, `the next request must keep the assistant tool call: ${JSON.stringify(next.map((m) => m.role))}`).toBeGreaterThanOrEqual(0);
		expect(toolIndex, "the paired tool result must exist").toBeGreaterThan(assistantIndex);
		expect(sayIndex, "the receipt must be visible to the model on the next request").toBeGreaterThan(toolIndex);
		expect(
			toolIndex,
			`assistant(tool_calls) and its tool result must stay adjacent (no receipt between them): ${JSON.stringify(next.map((m) => ({ role: m.role, tool_call_id: m.tool_call_id, text: textOf(m.content).slice(0, 40) })))}`,
		).toBe(assistantIndex + 1);
		expect(textOf(next[toolIndex]!.content), "the tool result must carry the real tool output").toContain("TOOL-DONE");
		expect(textOf(next[toolIndex]!.content), "the tool result must not be the placeholder paired against a split receipt").not.toContain("No result provided");
	} finally {
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		await pool.abort("w1").catch(() => undefined);
		await pool.shutdownAndWait().catch(() => undefined);
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
}, 60_000);
