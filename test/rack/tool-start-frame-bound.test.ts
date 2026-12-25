import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { describeToolForTimeout, RackProcess } from "../../src/rack/host.ts";
import {
	boundToolStartArgs,
	MAX_PROTOCOL_FRAME_CHARS,
	serializeBoundedProtocolFrame,
	summarizeToolStartArgs,
	type RackEvent,
} from "../../src/rack/rack-protocol.ts";
import { trackTempDir } from "../helpers/fixture.ts";
import { rackState } from "./_rack-internals.ts";

/**
 * F1: an unmodified `tool_execution_start` args payload (for example a legal write of a >8MiB file) used to be forwarded
 * verbatim as one JSONL frame. The host's single-frame cap (`MAX_PROTOCOL_FRAME_CHARS`, 8MiB) then classified it as a
 * protocol violation and killed the whole rack process, taking every other member session on that rack down with it.
 * The host only uses `args` for a short human summary, so the rack now bounds it before serializing.
 */

const frameOf = (args: unknown, tool = "write"): string =>
	JSON.stringify({
		type: "event",
		name: "w1",
		event: { kind: "tool_start", tool, args, generation: 1 },
	});

it("tool_start frame bound: an 8MiB+ write args payload is bounded below the protocol cap while keeping path and small params", () => {
	const huge = "x".repeat(MAX_PROTOCOL_FRAME_CHARS + 4_096);
	const args = { path: "src/big-file.ts", content: huge, overwrite: true, count: 42 };
	const bounded = boundToolStartArgs(args) as Record<string, unknown>;
	const frame = frameOf(bounded);

	expect(frame.length, `tool_start frame must stay far below the ${MAX_PROTOCOL_FRAME_CHARS}-char cap`).toBeLessThan(64 * 1024);
	expect(frame.length).toBeLessThan(MAX_PROTOCOL_FRAME_CHARS);
	expect(frame.length, "the multi-megabyte content must actually be removed").toBeLessThan(huge.length);
	expect(bounded.path, "the path summary field must survive").toBe("src/big-file.ts");
	expect(bounded.overwrite, "small boolean params must survive").toBe(true);
	expect(bounded.count, "small number params must survive").toBe(42);
	expect(typeof bounded.content, "content must stay a truncated string, not vanish").toBe("string");
	expect((bounded.content as string).length).toBeLessThan(2_048);
	expect(bounded.content).not.toBe(huge);
	expect(String(bounded.content), "the truncation must be visible").toContain("truncated");

	// The host derives its timeout/panel summary from the bounded payload, so the readable part must stay intact.
	const described = describeToolForTimeout("write", bounded);
	expect(described.toolSummary, "the host summary must still name the write path").toContain("src/big-file.ts");
});

it("tool_start frame bound: normal small tool args are returned unchanged (identity, no rewriting)", () => {
	const bash = { command: "pnpm check", timeout: 60, cwd: "/tmp/work" };
	expect(boundToolStartArgs(bash)).toBe(bash);

	const nested = {
		path: "src/rack/rack.ts",
		options: { offset: 10, limit: 20, flags: ["a", "b"] },
	};
	expect(boundToolStartArgs(nested)).toBe(nested);
	expect(boundToolStartArgs(undefined)).toBeUndefined();
});

it("tool_start frame bound: circular, deeply nested, over-wide and oversized-array args all serialize safely under the cap", () => {
	const cyclic: Record<string, unknown> = { path: "loop.ts" };
	cyclic.self = cyclic;
	cyclic.content = "y".repeat(MAX_PROTOCOL_FRAME_CHARS);
	const boundedCyclic = boundToolStartArgs(cyclic);
	expect(() => JSON.stringify(boundedCyclic), "circular args must serialize without throwing").not.toThrow();
	expect(frameOf(boundedCyclic).length).toBeLessThan(64 * 1024);

	let deep: Record<string, unknown> = { content: "z".repeat(10_000) };
	for (let i = 0; i < 200; i += 1) deep = { path: "deep.ts", child: deep };
	const boundedDeep = boundToolStartArgs(deep);
	expect(() => JSON.stringify(boundedDeep)).not.toThrow();
	expect(frameOf(boundedDeep).length).toBeLessThan(64 * 1024);

	const array = { path: "many.ts", items: Array.from({ length: 50_000 }, (_, index) => `item-${index}`) };
	const boundedArray = boundToolStartArgs(array) as { path?: unknown; items?: unknown[] };
	expect(frameOf(boundedArray).length).toBeLessThan(64 * 1024);
	expect(boundedArray.path).toBe("many.ts");
	expect(Array.isArray(boundedArray.items)).toBe(true);
	expect((boundedArray.items as unknown[]).length).toBeLessThan(64);

	const wide = Object.fromEntries(Array.from({ length: 5_000 }, (_, index) => [`key${index}`, "v".repeat(2_000)]));
	const boundedWide = boundToolStartArgs(wide);
	expect(frameOf(boundedWide).length).toBeLessThan(64 * 1024);

	// Exotic primitives must never make JSON.stringify throw when the rack emits the frame.
	const exotic = {
		big: BigInt("9".repeat(500)),
		fn: () => "x",
		sym: Symbol("s"),
		nested: { nan: Number.NaN, inf: Number.POSITIVE_INFINITY },
	};
	const boundedExotic = boundToolStartArgs(exotic);
	expect(() => JSON.stringify(boundedExotic)).not.toThrow();
	expect(frameOf(boundedExotic).length).toBeLessThan(64 * 1024);

	// A bare enormous string or array (not wrapped in an object) must also be bounded.
	expect(frameOf(boundToolStartArgs("q".repeat(MAX_PROTOCOL_FRAME_CHARS + 1))).length).toBeLessThan(64 * 1024);
	expect(frameOf(boundToolStartArgs(Array.from({ length: 100_000 }, () => "v".repeat(100)))).length).toBeLessThan(64 * 1024);
});

it("tool_start frame bound: summarizeToolStartArgs gives the send-time defensive fallback a tiny readable payload", () => {
	const args = { path: "src/fallback.ts", content: "c".repeat(MAX_PROTOCOL_FRAME_CHARS + 1), command: "echo hi" };
	const summary = summarizeToolStartArgs(args) as Record<string, unknown>;
	const frame = frameOf(summary);

	expect(frame.length, "the compact summary must stay tiny").toBeLessThan(4 * 1024);
	expect(summary.path, "the compact summary keeps the path").toBe("src/fallback.ts");
	expect(summary.command, "the compact summary keeps a short command").toBe("echo hi");
	expect(JSON.stringify(summary), "the summary must not carry the huge content").not.toContain("c".repeat(1_000));
});

it("tool_start frame bound: the host accepts the bounded frame through real frame parsing without a protocol violation", () => {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), "steward-rack-toolstart-")));
	const rack = new RackProcess("rack-toolstart", dir);
	const killed: string[] = [];
	const written: string[] = [];
	rackState(rack).child = {
		exitCode: null,
		signalCode: null,
		kill: (signal?: NodeJS.Signals) => {
			killed.push(signal ?? "default");
			return true;
		},
		stdin: {
			write(chunk: string) {
				written.push(chunk);
				return true;
			},
		},
	};
	const events: RackEvent[] = [];
	rack.onEvent((_session, event) => {
		events.push(event);
	});
	try {
		const bounded = boundToolStartArgs({
			path: "src/rack/rack.ts",
			content: "x".repeat(MAX_PROTOCOL_FRAME_CHARS + 1),
		});
		const frame = frameOf(bounded, "write");
		expect(frame.length).toBeLessThan(MAX_PROTOCOL_FRAME_CHARS);

		rackState(rack).ingest(`${frame}\n`);

		expect(killed, "an inbound bounded tool_start frame must not close/kill the rack").toEqual([]);
		expect(rackState(rack).dead, "the rack generation must stay alive").toBe(false);
		expect(rackState(rack).buffer, "the whole bounded frame must be consumed as one frame").toBe("");
		expect(events, "the host must receive the tool_start event").toHaveLength(1);
		expect(events[0]).toMatchObject({
			kind: "tool_start",
			tool: "write",
			args: { path: "src/rack/rack.ts" },
		});

		// The send-time fallback summary is likewise a valid accepted frame.
		const summaryFrame = frameOf(summarizeToolStartArgs({ path: "src/rack/rack.ts", content: "x".repeat(100_000) }), "write");
		expect(summaryFrame.length).toBeLessThan(MAX_PROTOCOL_FRAME_CHARS);
		rackState(rack).ingest(`${summaryFrame}\n`);
		expect(killed).toEqual([]);
		expect(events).toHaveLength(2);
		expect(written, "no outbound frame was needed for inbound parsing").toEqual([]);
	} finally {
		rackState(rack).child = undefined;
		rackState(rack).disposed = true;
		rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
	}
});

it("serializeBoundedProtocolFrame: caps >8MiB settled and reply frames below MAX_PROTOCOL_FRAME_CHARS without killing the shared rack", () => {
	// Fast path preserves small frames verbatim.
	const small = {
		type: "event",
		name: "w1",
		event: { kind: "settled", id: "p-1", text: "short answer", generation: 2 },
	};
	expect(serializeBoundedProtocolFrame(small)).toBe(JSON.stringify(small));

	// >8MiB `settled` event (e.g. a noisy worker dumping huge text) is truncated safely below the protocol cap
	// while keeping correlation fields (`id`, `generation`, `kind`) and an explicit truncation notice.
	const hugeSettled = {
		type: "event",
		name: "w1",
		event: {
			kind: "settled",
			id: "p-huge",
			text: `HEAD-MARKER ${"a".repeat(MAX_PROTOCOL_FRAME_CHARS + 32_768)}`,
			generation: 3,
		},
	};
	const serializedSettled = serializeBoundedProtocolFrame(hugeSettled);
	expect(serializedSettled.length).toBeLessThanOrEqual(MAX_PROTOCOL_FRAME_CHARS);
	const parsedSettled = JSON.parse(serializedSettled) as {
		type: string;
		name: string;
		event: { kind: string; id: string; text: string; generation: number };
	};
	expect(parsedSettled.type).toBe("event");
	expect(parsedSettled.name).toBe("w1");
	expect(parsedSettled.event.kind).toBe("settled");
	expect(parsedSettled.event.id).toBe("p-huge");
	expect(parsedSettled.event.generation).toBe(3);
	expect(parsedSettled.event.text).toContain("HEAD-MARKER");
	expect(parsedSettled.event.text).toContain("truncated");

	// Oversized `reply` frame with adversarial JSON-escape-heavy content (quotes expand 2x) still stays <= cap.
	const hugeReply = {
		id: "rpc-99",
		type: "reply",
		ok: true,
		data: { output: '"'.repeat(MAX_PROTOCOL_FRAME_CHARS) },
	};
	const serializedReply = serializeBoundedProtocolFrame(hugeReply);
	expect(serializedReply.length).toBeLessThanOrEqual(MAX_PROTOCOL_FRAME_CHARS);
	const parsedReply = JSON.parse(serializedReply) as { id: string; type: string; ok: boolean; data: { output: string } };
	expect(parsedReply.id).toBe("rpc-99");
	expect(parsedReply.ok).toBe(true);
	expect(parsedReply.data.output).toContain("truncated");

	// Verify the bounded `settled` frame ingests cleanly into RackProcess without triggering a protocol-violation SIGKILL.
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), "steward-rack-settled-bound-")));
	const rack = new RackProcess("rack-settled-bound", dir);
	const killed: string[] = [];
	rackState(rack).child = {
		exitCode: null,
		signalCode: null,
		kill: (signal?: NodeJS.Signals) => {
			killed.push(signal ?? "default");
			return true;
		},
		stdin: { write: () => true },
	};
	const events: RackEvent[] = [];
	rack.onEvent((_session, event) => {
		events.push(event);
	});
	try {
		rackState(rack).ingest(`${serializedSettled}\n`);
		expect(killed, "a bounded settled frame must NEVER trigger a protocol-violation kill").toEqual([]);
		expect(rackState(rack).dead).toBe(false);
		expect(events).toHaveLength(1);
		expect(events[0]).toMatchObject({ kind: "settled", id: "p-huge", generation: 3 });
	} finally {
		rackState(rack).child = undefined;
		rackState(rack).disposed = true;
		rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
	}
});
