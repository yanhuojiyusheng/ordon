import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import * as hostModule from "../../src/rack/host.ts";
import { trackTempDir } from "../helpers/fixture.ts";
import { poolState } from "./_rack-internals.ts";

const sleep = (ms: number): Promise<void> =>
	new Promise((resolve) => setTimeout(resolve, ms));

async function until(
	predicate: () => boolean,
	timeoutMs: number,
	stepMs = 20,
): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return true;
		await sleep(stepMs);
	}
	return predicate();
}

const DISTILL_MARKER = "[steward explorer context distillation]";

it("explorer distillation refreshes the agent context for a say parked during the reset", async () => {
	// Defect site: releaseDistillParked appended parked receipts only to sessionManager, leaving agent.state.messages on
	// the pre-reset branch, so the next model turn could not see the receipt when no parked prompt/steer forced a replay.
	const { RackPool } = hostModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-distill-say-refresh-"));
	trackTempDir(dir);
	const agentDir = join(dir, "agent");
	mkdirSync(agentDir, { recursive: true });
	const requests: Array<{ last: string; all: string }> = [];
	let holdDistill = true;
	let releaseDistill: (() => void) | undefined;
	const server = createServer(async (request, response) => {
		const chunks = [];
		for await (const chunk of request) chunks.push(chunk);
		const body = JSON.parse(Buffer.concat(chunks).toString()) as {
			messages: Array<{ content?: unknown }>;
		};
		const textOf = (content: unknown): string =>
			typeof content === "string"
				? content
				: Array.isArray(content)
					? content
							.map((part) => (part as { text?: string })?.text ?? "")
							.join("\n")
					: "";
		const last = textOf(body.messages.at(-1)?.content);
		requests.push({
			last,
			all: body.messages.map((msg) => textOf(msg.content)).join("\n---\n"),
		});
		const isDistill = last.includes(DISTILL_MARKER);
		if (isDistill && holdDistill) {
			await new Promise<void>((resolve) => {
				releaseDistill = resolve;
			});
		}
		const reply = isDistill
			? "SEED-ARCH: module X owns locking (src/x.ts:10)"
			: `turn complete #${requests.length}`;
		const frame = (
			data: Record<string, unknown>,
			finishReason: string | null,
		): string =>
			`data: ${JSON.stringify({ id: "distill-say-refresh", object: "chat.completion.chunk", model: "distill-say-refresh", choices: [{ index: 0, delta: data, finish_reason: finishReason }] })}\n\n`;
		response.writeHead(200, { "Content-Type": "text/event-stream" });
		response.end(
			frame({ role: "assistant", content: reply }, null) +
				frame({}, "stop") +
				"data: [DONE]\n\n",
		);
	});
	const workdir = join(dir, "wt");
	mkdirSync(workdir, { recursive: true });
	const sessionPath = join(dir, "sessions", "e1.jsonl");
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	const pool = new RackPool({
		cwd: dir,
		rackSize: 1,
		sessionsDir: join(dir, "sessions"),
	});
	try {
		await new Promise<void>((resolve) =>
			server.listen(0, "127.0.0.1", () => resolve()),
		);
		const address = server.address();
		if (!address || typeof address === "string")
			throw new Error("stub must listen on TCP");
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
		pool.bindSession("e1", sessionPath);
		pool.bindRole("e1", "explorer", undefined, {
			codename: "Echo",
			model: "stub/probe",
			thinkingLevel: "low",
		});
		await pool.setMemberDir("e1", workdir);

		const outcome = await pool.runTask(
			"e1",
			"TASK-ONE: investigate module X",
			30_000,
		);
		expect(
			outcome.status,
			`the first investigation must finish: ${JSON.stringify(outcome)}`,
		).toBe("done");

		const resetting = pool.resetExplorerContext("e1", {
			maxChars: 2000,
			timeoutMs: 30_000,
		});
		expect(
			await until(() => releaseDistill !== undefined, 10_000),
			"the distillation turn must reach the model",
		).toBe(true);

		await pool.say("e1", "PARKED-SAY-ONLY: board updated during distillation");
		holdDistill = false;
		releaseDistill?.();

		const result = await resetting;
		expect(result.ok, `reset must succeed: ${JSON.stringify(result)}`).toBe(
			true,
		);
		expect(
			result.fellBack,
			"the distillation answer must be used as the seed",
		).toBe(false);

		// sessionManager persisted the parked receipt onto the clean root branch.
		expect(
			await until(
				() =>
					existsSync(sessionPath) &&
					readFileSync(sessionPath, "utf8").includes("PARKED-SAY-ONLY"),
				5_000,
			),
			"the session transcript must contain the parked receipt",
		).toBe(true);

		// agent.state.messages must also contain the distilled seed + parked receipt (status reports session.messages.length).
		const rack = poolState(pool).racks.get(pool.rackOf("e1") ?? "");
		const status = await rack?.sendIfUp({ type: "status", name: "e1" }, 10_000);
		expect(
			status?.messages,
			"agent.state.messages must include the distilled seed and the parked receipt",
		).toBe(2);

		// No parked prompt/steer triggers a replay turn; the next task's model request must still carry the receipt.
		const next = await pool.runTask("e1", "NEXT-TURN: report status", 30_000);
		expect(
			next.status,
			`the next task must finish: ${JSON.stringify(next)}`,
		).toBe("done");
		const nextRequest = requests.find((req) => req.last.includes("NEXT-TURN"));
		expect(
			nextRequest?.all,
			"the next model request must include the parked receipt",
		).toContain("PARKED-SAY-ONLY");
		expect(
			nextRequest?.all,
			"the next model request starts from the distilled seed",
		).toContain("SEED-ARCH");
		expect(
			nextRequest?.all,
			"the reset must have wiped the previous task context",
		).not.toContain("TASK-ONE");
	} finally {
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		holdDistill = false;
		releaseDistill?.();
		await pool.abort("e1").catch(() => undefined);
		await pool.shutdownAndWait().catch(() => undefined);
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
	}
}, 60_000);
