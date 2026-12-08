import type { RackPool, RackProcess } from "../../src/rack/host.ts";
import type { StewardRuntime } from "../../src/workflow/runtime.ts";
import type { DeliveryController } from "../../src/workflow/runtime-delivery.ts";

/** 假计时器夹具里被改写的字段（`ms`/`_idleTimeout` 是 Node 内部字段，`cleared` 是夹具自己记的）。 */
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

/** 子进程夹具形状：真 ChildProcess 与假 child 都满足，`stdin.write` 可被整体替换。 */
export type RackChildLike = {
	pid?: number;
	exitCode: number | null;
	signalCode?: string | null;
	kill(signal?: NodeJS.Signals): boolean;
	emit?(event: string, ...args: unknown[]): boolean;
	stdin: { write(chunk: string, ...rest: unknown[]): unknown };
};

/** 只读视图：这些用例专盯 spawn/崩溃/重拉状态机，旧域是直接摸私有字段的。 */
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
};

export const rackState = (rack: RackProcess | undefined): RackInternals => rack as unknown as RackInternals;

export type PoolInternals = {
	racks: Map<string, RackProcess>;
	memberRack: Map<string, string>;
	memberDirs: Map<string, unknown>;
};

export const poolState = (pool: RackPool): PoolInternals => pool as unknown as PoolInternals;

export type RuntimeInternals = {
	tasks: { ownershipOfRow(row: unknown, run: unknown, states: string[], now: number): string[] | undefined };
	delivery: DeliveryController;
};

export const runtimeState = (rt: StewardRuntime): RuntimeInternals => rt as unknown as RuntimeInternals;
