import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { RackPool, RackProcess } from "../../src/rack/host.ts";
import type { MemberContextBlock } from "../../src/rack/rack-protocol.ts";
import { trackTempDir } from "../helpers/fixture.ts";
import { poolState, rackState } from "./_rack-internals.ts";

type Frame = Record<string, unknown> & { id?: string; type?: string };
type SentContext = MemberContextBlock & { reanchorSeq?: number };

const contextBlock = (state: string, reanchor?: boolean): MemberContextBlock => ({
	state,
	scope: "scope-1",
	...(reanchor ? { reanchor: true } : {}),
});

/** Install a fake child that records every outbound frame and immediately acknowledges RPCs. */
function installFakeChild(
	rack: RackProcess,
	frames: Frame[],
	state: { failNextWrite?: boolean } = {},
): void {
	rackState(rack).child = {
		pid: 4242,
		exitCode: null,
		signalCode: null,
		kill: () => true,
		stdin: {
			write(chunk: string) {
				if (state.failNextWrite) {
					state.failNextWrite = false;
					throw new Error("simulated write failure");
				}
				const frame = JSON.parse(chunk) as Frame;
				frames.push(frame);
				if (typeof frame.id === "string") {
					rackState(rack).handleLine(JSON.stringify({ id: frame.id, type: "reply", ok: true, data: {} }));
				}
				return true;
			},
		},
	};
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((part) => (typeof part === "object" && part && "text" in part ? String((part as { text?: unknown }).text ?? "") : ""))
		.join("\n");
}

describe("host-context-reanchor", () => {
	it("assigns a fresh sequence to each explicit reanchor while replays and false broadcasts reuse the same one", async () => {
		const dir = trackTempDir(mkdtempSync(join(tmpdir(), "steward-host-reanchor-live-")));
		const pool = new RackPool({ cwd: dir, rackSize: 1, sessionsDir: join(dir, "sessions") });
		const rack = new RackProcess("rack-ctx-live", dir);
		const frames: Frame[] = [];
		installFakeChild(rack, frames);
		rackState(rack).spawned.add("w1");
		poolState(pool).racks.set(rack.name, rack);
		poolState(pool).memberRack.set("w1", rack.name);
		const sentContexts = (): SentContext[] =>
			frames.filter((frame) => frame.type === "context").map((frame) => frame.context as SentContext);
		try {
			await pool.setContext("w1", contextBlock("[STEWARD ACTIVE] live", true));
			expect(sentContexts().length, "the explicit reanchor must be pushed once").toBe(1);
			const first = sentContexts()[0]!;
			expect(first.reanchor).toBe(true);
			expect(typeof first.reanchorSeq, "an explicit reanchor must carry a sequence").toBe("number");
			const firstSeq = first.reanchorSeq!;

			// ensureMember replays the pool's cached block on every delivery: it reuses the same sequence so the rack
			// can ignore it once consumed instead of re-arming the one-shot.
			const stored = poolState(pool).memberContexts.get("w1");
			await rack.pushContext("w1", stored ?? null);
			expect(sentContexts().length).toBe(2);
			expect(sentContexts()[1]!.reanchorSeq, "a replay must not mint a new sequence").toBe(firstSeq);

			// A later broadcast (reanchor: false) must not wipe the unconsumed one-shot: it keeps the same sequence.
			await pool.setContext("w1", contextBlock("[STEWARD ACTIVE] live\n[BOARD] changed", false));
			expect(sentContexts().length).toBe(3);
			expect(sentContexts()[2]!.reanchor).toBe(true);
			expect(sentContexts()[2]!.reanchorSeq, "a false broadcast must preserve the pending sequence").toBe(firstSeq);
			expect(sentContexts()[2]!.state).toContain("[BOARD] changed");

			// A genuinely new explicit reanchor gets a strictly newer sequence, even with identical content.
			await pool.setContext("w1", contextBlock("[STEWARD ACTIVE] live\n[BOARD] changed", true));
			expect(sentContexts().length).toBe(4);
			expect(sentContexts()[3]!.reanchor).toBe(true);
			expect(sentContexts()[3]!.reanchorSeq, "a new explicit reanchor must advance the sequence").toBeGreaterThan(firstSeq);
		} finally {
			rackState(rack).child = undefined;
			rackState(rack).disposed = true;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("keeps the pending sequence across a later false broadcast so the spawn frame delivers the first request's reanchor", async () => {
		const dir = trackTempDir(mkdtempSync(join(tmpdir(), "steward-host-reanchor-spawn-")));
		const pool = new RackPool({ cwd: dir, rackSize: 1, sessionsDir: join(dir, "sessions") });
		const rack = new RackProcess("rack-ctx-spawn", dir);
		const frames: Frame[] = [];
		installFakeChild(rack, frames);
		poolState(pool).racks.set(rack.name, rack);
		poolState(pool).memberRack.set("w1", rack.name);
		try {
			// Not spawned yet: nothing is written, and the one-shot stays pending in the pool.
			await pool.setContext("w1", contextBlock("[STEWARD ACTIVE] initial", true));
			const pendingSeq = poolState(pool).memberContexts.get("w1")?.reanchorSeq;
			expect(typeof pendingSeq).toBe("number");
			await pool.setContext("w1", contextBlock("[STEWARD ACTIVE] initial\n[BOARD] updated", false));
			expect(frames.length, "a not-yet-spawned member receives no context frame").toBe(0);

			await rack.spawnMember("w1");
			const spawn = frames.find((frame) => frame.type === "spawn");
			expect(spawn, "spawnMember must send the spawn frame").toBeTruthy();
			const initial = spawn?.initialContext as SentContext | undefined;
			expect(initial?.reanchor, "the first request must still receive the unconsumed one-shot reanchor").toBe(true);
			expect(initial?.reanchorSeq, "the spawn frame must carry the pending sequence").toBe(pendingSeq);
			expect(initial?.state, "the later broadcast's state must be merged under the preserved reanchor").toContain("[BOARD] updated");

			// A later cwd frame reuses the same sequence (the rack strips it once consumed instead of re-arming).
			await rack.setDir("w1", join(dir, "wt"));
			const cwd = frames.find((frame) => frame.type === "cwd");
			expect(cwd, "setDir must send the cwd frame").toBeTruthy();
			const cwdInitial = cwd?.initialContext as SentContext | undefined;
			expect(cwdInitial?.reanchorSeq, "a cwd frame must not mint a new sequence").toBe(pendingSeq);
		} finally {
			rackState(rack).child = undefined;
			rackState(rack).disposed = true;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("keeps the sequence after a failed push so the ensure replay can retry the same one-shot reanchor", async () => {
		const dir = trackTempDir(mkdtempSync(join(tmpdir(), "steward-host-reanchor-retry-")));
		const pool = new RackPool({ cwd: dir, rackSize: 1, sessionsDir: join(dir, "sessions") });
		const rack = new RackProcess("rack-ctx-retry", dir);
		const frames: Frame[] = [];
		const writeState: { failNextWrite?: boolean } = {};
		installFakeChild(rack, frames, writeState);
		rackState(rack).spawned.add("w1");
		poolState(pool).racks.set(rack.name, rack);
		poolState(pool).memberRack.set("w1", rack.name);
		const sentContexts = (): SentContext[] =>
			frames.filter((frame) => frame.type === "context").map((frame) => frame.context as SentContext);
		try {
			writeState.failNextWrite = true;
			await pool.setContext("w1", contextBlock("[STEWARD ACTIVE] retry", true));
			expect(sentContexts().length, "the failed write must not deliver a context frame").toBe(0);
			const stored = poolState(pool).memberContexts.get("w1");
			expect(stored?.reanchor, "a failed push must keep the pending reanchor").toBe(true);
			expect(typeof stored?.reanchorSeq).toBe("number");

			// The next ensureMember replays the same cached block; the previously deduped implementation skipped it here.
			await rack.pushContext("w1", stored ?? null);
			expect(sentContexts().length, "the retry must actually send the frame").toBe(1);
			expect(sentContexts()[0]!.reanchor).toBe(true);
			expect(sentContexts()[0]!.reanchorSeq, "the retry must keep the same sequence").toBe(stored?.reanchorSeq);
		} finally {
			rackState(rack).child = undefined;
			rackState(rack).disposed = true;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("rack consumes each reanchor sequence once and ignores replays on later context/rebind frames", async () => {
		const dir = trackTempDir(mkdtempSync(join(tmpdir(), "steward-host-reanchor-rack-")));
		const agentDir = join(dir, "agent");
		const workdir = join(dir, "wt");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(workdir, { recursive: true });
		const sessionPath = join(dir, "sessions", "w1.jsonl");
		const requests: Array<{ messages?: Array<{ role?: string; content?: unknown }> }> = [];
		const server = createServer(async (request, response) => {
			const chunks: Buffer[] = [];
			for await (const chunk of request) chunks.push(chunk as Buffer);
			requests.push(JSON.parse(Buffer.concat(chunks).toString()) as (typeof requests)[number]);
			response.writeHead(200, { "Content-Type": "text/event-stream" });
			const frame = (delta: Record<string, unknown>, finishReason: string | null): string =>
				`data: ${JSON.stringify({
					id: "reanchor-probe",
					object: "chat.completion.chunk",
					model: "probe",
					choices: [{ index: 0, delta, finish_reason: finishReason }],
				})}\n\n`;
			response.end(
				frame({ role: "assistant", content: `reply #${requests.length}` }, null) +
					frame({}, "stop") +
					"data: [DONE]\n\n",
			);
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
							apiKey: "[REDACTED]",
							models: [{ id: "probe", reasoning: false, contextWindow: 200_000, maxTokens: 8_000 }],
						},
					},
				}),
			);
			process.env.PI_CODING_AGENT_DIR = agentDir;
			pool.bindSession("w1", sessionPath);
			pool.bindRole("w1", "worker", undefined, { codename: "Wren", model: "stub/probe", thinkingLevel: "low" });
			await pool.setMemberDir("w1", workdir);
			const rack = await pool.ensureMember("w1");
			const base = { state: "[STEWARD ACTIVE] reanchor-probe", scope: "scope-1" };
			await pool.setContext("w1", base);

			const blockAndPrompt = (index: number, prompt: string) => {
				const messages = requests[index]?.messages ?? [];
				return {
					blockIndex: messages.findIndex((message) => textOf(message.content).includes("reanchor-probe")),
					promptIndex: messages.findIndex((message) => textOf(message.content).includes(prompt)),
				};
			};

			// Turn 1 establishes the frozen anchor for the LiveContext.
			expect((await pool.runTask("w1", "warm up", 30_000)).status).toBe("done");
			expect(requests.length).toBe(1);

			// Control: a plain rebind (same session, no reanchor) must leave the frozen block in place.
			await rack.updateBinding("w1");
			expect((await pool.runTask("w1", "second prompt", 30_000)).status).toBe("done");
			expect(requests.length).toBe(2);
			const control = blockAndPrompt(1, "second prompt");
			expect(control.blockIndex, "the block must be present in the second request").toBeGreaterThan(-1);
			expect(control.promptIndex).toBeGreaterThan(-1);
			expect(
				control.blockIndex,
				`a rebind without reanchor must keep the frozen anchor: ${JSON.stringify(control)}`,
			).toBeLessThan(control.promptIndex);

			// Same state/scope with a fresh one-shot reanchor, then a rebind replaying the cached block:
			// the sequence is still unconsumed, so the next request must re-anchor to the tail.
			await pool.setContext("w1", { ...base, reanchor: true });
			await rack.updateBinding("w1");
			expect((await pool.runTask("w1", "third prompt", 30_000)).status).toBe("done");
			expect(requests.length).toBe(3);
			const reanchored = blockAndPrompt(2, "third prompt");
			expect(reanchored.blockIndex, "the block must be present in the third request").toBeGreaterThan(-1);
			expect(reanchored.promptIndex).toBeGreaterThan(-1);
			expect(
				reanchored.blockIndex,
				`an unconsumed reanchor must not be wiped by a later false initialContext frame: ${JSON.stringify(reanchored)}`,
			).toBeGreaterThan(reanchored.promptIndex);

			// After consumption the same cached block (context replay + rebind initialContext) keeps arriving with the
			// consumed sequence; the rack must ignore it instead of re-anchoring again on the fourth turn.
			await pool.setContext("w1", { ...base, reanchor: false });
			await rack.updateBinding("w1");
			expect((await pool.runTask("w1", "fourth prompt", 30_000)).status).toBe("done");
			expect(requests.length).toBe(4);
			const consumed = blockAndPrompt(3, "fourth prompt");
			expect(consumed.blockIndex, "the block must be present in the fourth request").toBeGreaterThan(-1);
			expect(consumed.promptIndex).toBeGreaterThan(-1);
			expect(
				consumed.blockIndex,
				`a consumed sequence replayed by later frames must not re-anchor again: ${JSON.stringify(consumed)}`,
			).toBeLessThan(consumed.promptIndex);
		} finally {
			await pool.abort("w1").catch(() => undefined);
			await pool.shutdownAndWait().catch(() => undefined);
			await new Promise<void>((resolve) => server.close(() => resolve()));
			if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		}
	}, 60_000);
});
