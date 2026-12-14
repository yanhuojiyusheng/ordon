import { expect, it } from "vitest";
import { createBoundedClose } from "../../src/rack/bounded-close.ts";

const idle = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Record exits and capture the deadline callback instead of waiting on real time. */
function armed(close: () => Promise<void>, deadlineMs?: number) {
	const exits: number[] = [];
	let fire: (() => void) | undefined;
	let unrefCalled = 0;
	const bounded = createBoundedClose({
		close,
		exit: (code) => exits.push(code),
		deadlineMs,
		setTimer: (callback) => {
			fire = callback;
			return { unref: () => void (unrefCalled += 1) };
		},
	});
	return { bounded, exits, fire: () => fire?.(), unrefCalled: () => unrefCalled };
}

it("bounded-close: a clean close exits with the caller's code before the deadline fires", async () => {
	const { bounded, exits, fire } = armed(async () => {});
	bounded(1);
	await idle(0);
	expect(exits).toEqual([1]);
	// The deadline is only a fallback: firing it after a clean exit must not exit a second time.
	fire();
	await idle(0);
	expect(exits).toEqual([1]);
});

it("bounded-close: a close that never settles is cut at the deadline with the same code", async () => {
	const { bounded, exits, fire } = armed(() => new Promise<void>(() => {}));
	bounded(1);
	await idle(0);
	expect(exits, "a stuck close must not exit before the deadline").toEqual([]);
	fire();
	expect(exits).toEqual([1]);
});

it("bounded-close: a close that rejects still exits at the caller's code", async () => {
	const { bounded, exits } = armed(async () => {
		throw new Error("session dispose failed");
	});
	bounded(0);
	await idle(0);
	expect(exits).toEqual([0]);
});

it("bounded-close: a stuck close exits on the real deadline when a deadline is passed", async () => {
	// No injected timer here: this is the real fallback a stuck session hits in production.
	const exits: number[] = [];
	const bounded = createBoundedClose({
		close: () => new Promise<void>(() => {}),
		exit: (code) => exits.push(code),
		deadlineMs: 20,
	});
	bounded(1);
	await idle(0);
	expect(exits, "the fallback is a deadline, not an immediate exit").toEqual([]);
	await idle(80);
	expect(exits).toEqual([1]);
});

it("bounded-close: the first caller owns the code and a repeated call joins the same close", async () => {
	const calls: number[] = [];
	const exits: number[] = [];
	const bounded = createBoundedClose({
		close: async () => {
			calls.push(1);
			await idle(5);
		},
		exit: (code) => exits.push(code),
	});
	bounded(1);
	bounded(0);
	await idle(20);
	expect(calls.length, "the close runs once").toBe(1);
	expect(exits, "the later call must not exit with its own code").toEqual([1]);
	expect(bounded.started).toBe(true);
});
