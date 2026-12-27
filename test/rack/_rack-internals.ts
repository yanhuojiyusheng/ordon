import type { RackPool, RackProcess } from "../../src/rack/host.ts";
import type { MemberContextBlock, RackEvent } from "../../src/rack/rack-protocol.ts";
import type { StewardRuntime } from "../../src/workflow/runtime.ts";
import type { DeliveryController } from "../../src/workflow/runtime-delivery.ts";

/** Fields rewritten in the fake-timer fixture (`ms`/`_idleTimeout` are Node internals, `cleared` is recorded by the fixture itself). */
export type FakeTimer = {
	ms?: number;
	_idleTimeout?: number;
	cleared?: boolean;
	ref?: () => FakeTimer;
	unref?: () => FakeTimer;
	hasRef?: () => boolean;
	fn?: (...args: unknown[]) => void;
	args?: unknown[];
};

/** The child-process fixture shape: both a real ChildProcess and a fake child satisfy it, and `stdin.write` can be replaced wholesale. */
export type RackChildLike = {
	pid?: number;
	exitCode: number | null;
	signalCode?: string | null;
	kill(signal?: NodeJS.Signals): boolean;
	emit?(event: string, ...args: unknown[]): boolean;
	stdin: { write(chunk: string, ...rest: unknown[]): unknown };
};

/** Read-only view: these cases focus on the spawn/crash/respawn state machine, and the old domain poked the private fields directly. */
export type RackInternals = {
	child?: RackChildLike;
	pending: Map<string, { timer?: FakeTimer; resolve?: (value: Record<string, unknown>) => void }>;
	dead: boolean;
	disposed: boolean;
	spawned: Set<string>;
	pendingRecover: Set<string>;
	environmentFailure?: string;
	respawnTimer?: unknown;
	handleLine(line: string): void;
	/** Inbound framing: the buffer a peer's bytes accumulate in (bounded by the per-frame cap). */
	buffer: string;
	/** Outbound backpressure queue: frames waiting for the pipe to drain (bounded by depth and bytes). */
	stdinBacklog: { line: string }[];
	/** Fail every in-flight RPC (the generation-teardown entry point: it settles callers with one explicit reason). */
	failAll(reason: string): void;
	/** Feed raw stdout bytes into the frame splitter (the only way to exercise an over-limit line without a rogue child). */
	ingest(chunk: string): void;
};

export const rackState = (rack: RackProcess | undefined): RackInternals => rack as unknown as RackInternals;

export type PoolInternals = {
	racks: Map<string, RackProcess>;
	memberRack: Map<string, string>;
	memberDirs: Map<string, unknown>;
	memberContexts: Map<string, (MemberContextBlock & { reanchorSeq?: number }) | null>;
	eventHandlers: Array<(member: string, event: RackEvent) => void>;
};

export const poolState = (pool: RackPool): PoolInternals => pool as unknown as PoolInternals;

export type RuntimeInternals = {
	tasks: { ownershipOfRow(row: unknown, run: unknown, states: string[], now: number): string[] | undefined };
	delivery: DeliveryController;
};

export const runtimeState = (rt: StewardRuntime): RuntimeInternals => rt as unknown as RuntimeInternals;
