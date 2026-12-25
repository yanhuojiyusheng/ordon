import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import * as hostModule from "../../src/rack/host.ts";
import { trackTempDir } from "../helpers/fixture.ts";
import { poolState } from "./_rack-internals.ts";

describe("explorer-distill-parking", () => {
	const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

	async function until(predicate: () => boolean, timeoutMs: number, stepMs = 20): Promise<boolean> {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			if (predicate()) return true;
			await sleep(stepMs);
		}
		return predicate();
	}

	const DISTILL_MARKER = "[steward explorer context distillation]";

	it("explorer distillation parks talk/say deliveries and replays them onto the clean root branch after the reset", async () => {
		// Defect site: a followUp insert or a `say` arriving while the post-task distillation turn ran was consumed by that turn
		// (its answer leaked into the seed) and then wiped by the root-branch reset, so the sender never got a reply.
		const { RackPool } = hostModule;
		const dir = mkdtempSync(join(tmpdir(), "steward-explorer-park-"));
		trackTempDir(dir);
		const agentDir = join(dir, "agent");
		mkdirSync(agentDir, { recursive: true });
		const requests: Array<{ last: string; all: string }> = [];
		let holdDistill = true;
		let releaseDistill: (() => void) | undefined;
		let holdReplay = true;
		let releaseReplay: (() => void) | undefined;
		const server = createServer(async (request, response) => {
			const chunks = [];
			for await (const chunk of request) chunks.push(chunk);
			const body = JSON.parse(Buffer.concat(chunks).toString()) as { messages: Array<{ content?: unknown }> };
			const textOf = (content: unknown): string =>
				typeof content === "string" ? content : Array.isArray(content) ? content.map((part) => (part as { text?: string })?.text ?? "").join("\n") : "";
			const last = textOf(body.messages.at(-1)?.content);
			requests.push({ last, all: body.messages.map((msg) => textOf(msg.content)).join("\n---\n") });
			const isDistill = last.includes(DISTILL_MARKER);
			if (isDistill && holdDistill) await new Promise<void>((resolve) => { releaseDistill = resolve; });
			if (!isDistill && holdReplay && last.includes("PARKED-")) await new Promise<void>((resolve) => { releaseReplay = resolve; });
			const reply = isDistill ? "SEED-ARCH: module X owns locking (src/x.ts:10)" : `turn complete #${requests.length}`;
			const frame = (data: Record<string, unknown>, finishReason: string | null): string =>
				`data: ${JSON.stringify({ id: "explorer-park", object: "chat.completion.chunk", model: "explorer-park", choices: [{ index: 0, delta: data, finish_reason: finishReason }] })}\n\n`;
			response.writeHead(200, { "Content-Type": "text/event-stream" });
			response.end(frame({ role: "assistant", content: reply }, null) + frame({}, "stop") + "data: [DONE]\n\n");
		});
		const workdir = join(dir, "wt");
		mkdirSync(workdir, { recursive: true });
		const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
		const pool = new RackPool({ cwd: dir, rackSize: 1, sessionsDir: join(dir, "sessions") });
		try {
			await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
			const address = server.address();
			if (!address || typeof address === "string") throw new Error("stub must listen on TCP");
			writeFileSync(join(agentDir, "models.json"), JSON.stringify({
				providers: { stub: { baseUrl: `http://127.0.0.1:${address.port}/v1`, api: "openai-completions", apiKey: "test", models: [{ id: "probe", reasoning: false }] } },
			}));
			process.env.PI_CODING_AGENT_DIR = agentDir;
			pool.bindSession("e1", join(dir, "sessions", "e1.jsonl"));
			pool.bindRole("e1", "explorer", undefined, { codename: "Echo", model: "stub/probe", thinkingLevel: "low" });
			await pool.setMemberDir("e1", workdir);

			const outcome = await pool.runTask("e1", "TASK-ONE: investigate module X", 30_000);
			expect(outcome.status, `the first investigation must finish: ${JSON.stringify(outcome)}`).toBe("done");

			const resetting = pool.resetExplorerContext("e1", { maxChars: 2000, timeoutMs: 30_000 });
			expect(await until(() => releaseDistill !== undefined, 10_000), "the distillation turn must reach the model").toBe(true);

			// Deliveries arriving mid-distillation: acknowledged at once, never fed into the distillation turn.
			await pool.insert("e1", "PARKED-FOLLOWUP: also check module Y");
			await pool.say("e1", "PARKED-SAY: board updated");
			const distillCalls = requests.filter((req) => req.last.includes(DISTILL_MARKER)).length;
			holdDistill = false;
			releaseDistill?.();

			const result = await resetting;
			expect(result.ok, `reset must succeed: ${JSON.stringify(result)}`).toBe(true);
			expect(result.fellBack, "the distillation answer must be used as the seed").toBe(false);
			expect(requests.filter((req) => req.last.includes(DISTILL_MARKER)).length, "the distillation runs exactly once").toBe(distillCalls);
			for (const req of requests.filter((r) => r.all.includes(DISTILL_MARKER))) {
				expect(req.all, "a parked delivery must never enter the distillation turn").not.toContain("PARKED-FOLLOWUP");
			}

			// The parked follow-up is replayed as a fresh turn on the clean root branch: seed + parked messages, old task wiped.
			expect(await until(() => requests.some((req) => req.all.includes("PARKED-FOLLOWUP")), 10_000), "the parked follow-up must be replayed after the reset").toBe(true);
			const replay = requests.find((req) => req.all.includes("PARKED-FOLLOWUP"));
			expect(replay?.all).toContain("SEED-ARCH: module X owns locking");
			expect(replay?.all).toContain("PARKED-SAY: board updated");
			expect(replay?.all, "the reset must have wiped the previous task context").not.toContain("TASK-ONE");
			expect(replay?.all).not.toContain(DISTILL_MARKER);

			// Pre-task self-heal while the replayed turn is still running (held by the stub): the rack waits for idle instead of
			// skipping as "busy", and the talk exchange counts as exploration, so it is distilled into a fresh seed.
			expect(releaseReplay, "the replayed turn is held in flight").toBeDefined();
			const healing = pool.resetExplorerContext("e1", { ensure: true, waitIdleMs: 10_000, timeoutMs: 30_000 });
			await sleep(300);
			holdReplay = false;
			releaseReplay?.();
			const healed = await healing;
			expect(healed.ok && !healed.skipped, `the pre-task reset must wait for idle and distil: ${JSON.stringify(healed)}`).toBe(true);
			const replayIndex = requests.findIndex((req) => req.all.includes("PARKED-FOLLOWUP"));
			const lastDistillIndex = requests.reduce((found, req, index) => (req.last.includes(DISTILL_MARKER) ? index : found), -1);
			expect(lastDistillIndex, "the self-heal distillation follows the replayed turn").toBeGreaterThan(replayIndex);

			// Restart: a new pool has no live session. The post-task path skips ("session not online"), the pre-task path brings the
			// member online (old branch restored from JSONL) and still resets before the next task.
			const second = await pool.runTask("e1", "TASK-TWO: investigate module W", 30_000);
			expect(second.status).toBe("done");
			await pool.shutdownAndWait();
			const restarted = new RackPool({ cwd: dir, rackSize: 1, sessionsDir: join(dir, "sessions") });
			try {
				restarted.bindSession("e1", join(dir, "sessions", "e1.jsonl"));
				restarted.bindRole("e1", "explorer", undefined, { codename: "Echo", model: "stub/probe", thinkingLevel: "low" });
				await restarted.setMemberDir("e1", workdir);
				const offline = await restarted.resetExplorerContext("e1", { maxChars: 2000 });
				expect(offline, "the post-task path cannot reset an offline member").toMatchObject({ ok: false, skipped: true });
				const before = requests.length;
				const recovered = await restarted.resetExplorerContext("e1", { maxChars: 2000, ensure: true, waitIdleMs: 5_000, timeoutMs: 30_000 });
				expect(recovered.ok && !recovered.skipped, `the pre-task path must self-heal after a restart: ${JSON.stringify(recovered)}`).toBe(true);
				const distillAfterRestart = requests.slice(before).find((req) => req.last.includes(DISTILL_MARKER));
				expect(distillAfterRestart?.all, "the restored old branch is what gets distilled").toContain("TASK-TWO");
				const next = await restarted.runTask("e1", "TASK-THREE: investigate module V", 30_000);
				expect(next.status).toBe("done");
				const taskThree = requests.find((req) => req.last.includes("TASK-THREE"));
				expect(taskThree?.all, "the next task starts on the clean root branch").not.toContain("TASK-TWO");
				expect(taskThree?.all).toContain("SEED-ARCH");
			} finally {
				await restarted.abort("e1").catch(() => undefined);
				await restarted.shutdownAndWait().catch(() => undefined);
			}
		} finally {
			if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
			holdDistill = false;
			releaseDistill?.();
			holdReplay = false;
			releaseReplay?.();
			await pool.abort("e1").catch(() => undefined);
			await pool.shutdownAndWait().catch(() => undefined);
			server.closeAllConnections();
			await new Promise((resolve) => server.close(resolve));
			rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
		}
	}, 60_000);
});

describe("distill-parked-say-refresh", () => {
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
});
