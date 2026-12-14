/**
 * Bounded, idempotent shutdown for the rack child.
 *
 * Every exit path (SIGTERM, a closed input pipe, and a protocol overflow) must release sessions and their worktree checkout
 * shared lock, but must never depend on that release finishing: a session stuck inside a provider call or a long tool would keep
 * the process — and the lock — alive forever. The deadline is a fallback only, so a clean pass exits `code` before it fires and a
 * stuck pass is cut at `deadlineMs` with the same `code`. Only the first caller decides the code, so a repeated signal joins the
 * memoized shutdown instead of exiting twice.
 */
export type BoundedCloseOptions = {
	/** Close sessions and release their shared locks; may legitimately take a while, and may also hang. */
	close(): Promise<void>;
	exit(code: number): void;
	/** Fallback deadline in milliseconds (default 5 s). */
	deadlineMs?: number;
	/** Timer factory, injectable so cases can drive the deadline without waiting on real time. */
	setTimer?(callback: () => void, ms: number): { unref?: () => void };
};

export type BoundedClose = ((code: number) => void) & {
	/** Whether a shutdown already started (the first call owns the code). */
	readonly started: boolean;
};

const DEFAULT_DEADLINE_MS = 5_000;

export function createBoundedClose(options: BoundedCloseOptions): BoundedClose {
	const deadlineMs = options.deadlineMs ?? DEFAULT_DEADLINE_MS;
	const setTimer = options.setTimer ?? ((callback: () => void, ms: number) => setTimeout(callback, ms));
	let started = false;
	/** Exit exactly once: a close that resolves after the deadline fired must not exit a second time with another code. */
	let exited = false;
	const exitOnce = (code: number): void => {
		if (exited) return;
		exited = true;
		options.exit(code);
	};
	const close = (code: number): void => {
		if (started) return;
		started = true;
		// `unref` keeps the fallback from being the only reason the loop stays alive; an idle process may exit on its own.
		const timer = setTimer(() => exitOnce(code), deadlineMs);
		timer?.unref?.();
		options.close().then(
			() => exitOnce(code),
			() => exitOnce(code),
		);
	};
	// A live getter (not `Object.assign`, which would snapshot the value `false` at creation time).
	Object.defineProperty(close, "started", { get: () => started });
	return close as BoundedClose;
}
