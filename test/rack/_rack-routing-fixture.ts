import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type * as hostModule from "../../src/rack/host.ts";
import { trackTempDir } from "../helpers/fixture.ts";
import { rackState } from "./_rack-internals.ts";

/** Project root (`<root>/test/rack/` -> `<root>`). */
export const root = fileURLToPath(new URL("../..", import.meta.url));

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Generous handshake budget for spawning real Node child processes under heavy host CPU load (resolves immediately on reply). */
export const RACK_HANDSHAKE_MS = 20_000;

/** Unwrap an expected array lookup, throwing immediately when a fixture misses its branch. */
export const must = <T>(value: T | undefined, what: string): T => {
	if (!value) throw new Error(`fixture is missing ${what}`);
	return value;
};

/** The private `child` only exists once the child process is up: crash/signal cases assert it is there first. */
export const childOf = (rack: InstanceType<typeof hostModule.RackProcess>) => {
	const child = rackState(rack).child;
	if (!child) throw new Error("the rack child process must be up");
	return child;
};

/** Virtual clock hook for cases replacing globalThis timers without fighting Node Timeout overloads. */
export const timerHost = globalThis as unknown as { setTimeout: unknown; clearTimeout: unknown };

/** Global marker the extension entry point uses to block same-process recursive loading. */
export const flagHost = globalThis as { __piStewardInRack?: boolean };

/** Extract TCP port from a bound HTTP stub server. */
export const portOf = (server: ReturnType<typeof createServer>): number => {
	const address = server.address();
	if (address === null || typeof address === "string") throw new Error(`the model stub must listen on TCP: ${address}`);
	return address.port;
};

/** Wait until `predicate()` is true, at most `timeoutMs`; returns whether it got there. */
export async function until(predicate: () => boolean, timeoutMs: number, stepMs = 20): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return true;
		await sleep(stepMs);
	}
	return predicate();
}

/** Each case gets its own crash log, which also isolates the host's ~/.pi/steward. */
export function crashScope() {
	const dir = mkdtempSync(join(tmpdir(), "steward-rack-routing-"));
	trackTempDir(dir);
	const file = join(dir, "crash.log");
	const saved = process.env.PI_STEWARD_CRASH_LOG;
	process.env.PI_STEWARD_CRASH_LOG = file;
	return {
		file,
		entries: (source?: string): string[] => {
			if (!existsSync(file)) return [];
			const lines = readFileSync(file, "utf8").split("\n").filter((line) => line.startsWith("====="));
			return source ? lines.filter((line) => line.includes(`[${source}]`)) : lines;
		},
		restore: () => {
			// The host may never have set this variable at all: assigning would leave the string "undefined" behind.
			if (saved === undefined) delete process.env.PI_STEWARD_CRASH_LOG;
			else process.env.PI_STEWARD_CRASH_LOG = saved;
			rmSync(dir, { recursive: true, force: true });
		},
	};
}
