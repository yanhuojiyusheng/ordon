/**
 * `NotPromise<T>` must reject a **union** that contains a thenable (`number | Promise<number>`, `void | Promise<void>`),
 * not only a callback whose whole return type is thenable: `"then" extends keyof (A | B)` misses those unions because
 * `keyof` intersects the constituents' keys. This is the regression lock for the `T & NotPromise<T>` boundaries of the
 * state lock, `withReusedWorktree` and the token-trace wrapper (which used to hide an async `run` behind `{ value: run() }`).
 *
 * The `@ts-expect-error` cases are never called at runtime: they only assert that `pnpm typecheck` rejects them.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { tryFileLock, withFileLock, withStateLock, type NotPromise } from "../../src/project/lock.ts";
import type { StewardPaths } from "../../src/project/paths.ts";
import { tryTraceLock } from "../../src/workflow/token-trace.ts";
import type { WorktreeCoordinator } from "../../src/workflow/worktree-coordinator.ts";
import type { WorktreeRecord } from "../../src/workflow/worktree.ts";

it("lock-notpromise-union/A1: a union with a thenable constituent collapses NotPromise to never, while sync values stay accepted", () => {
	// Direct type-level locks: a wrong implementation (plain `"then" extends keyof T`) makes the union branch `unknown`
	// and the assignments below compile, turning the `@ts-expect-error` into an unused-suppression typecheck failure.
	const compileOnly = (): void => {
		// @ts-expect-error a union with a promise constituent must collapse to never
		const unionNever: NotPromise<number | Promise<number>> = 1;
		// @ts-expect-error `void | Promise<void>` is the callback shape of `async () => {}` widened by a union
		const voidUnionNever: NotPromise<void | Promise<void>> = 1;
		// @ts-expect-error a thenable record union must be rejected too, not only `Promise`
		const thenableUnionNever: NotPromise<{ a: 1 } | { then: () => void }> = 1;
		// @ts-expect-error a bare `then` method (not a branded `PromiseLike`) still counts as thenable in a union
		const methodUnionNever: NotPromise<{ then: (...args: never[]) => unknown } | number> = 1;
		// `Record<string, unknown>` is not thenable: its `then` property is `unknown`, not a callable.
		const recordOk: NotPromise<Record<string, unknown>> = {};
		// Synchronous values stay accepted; `unknown` and `any` are not false positives (`keyof any` would otherwise read as thenable).
		const syncOk: NotPromise<number> = 1;
		const unknownOk: NotPromise<unknown> = 1;
		// biome-ignore lint/suspicious/noExplicitAny: the contract requires `any` (e.g. `JSON.parse` results) to stay callable
		const anyOk: NotPromise<any> = 1;
		void [unionNever, voidUnionNever, thenableUnionNever, methodUnionNever, recordOk, syncOk, unknownOk, anyOk];
	};
	expect(compileOnly, "compile-only assertions must never be invoked at runtime").toBeTypeOf("function");
});

it("lock-notpromise-union/A2: lock, worktree-reuse and token-trace boundaries reject union/async callbacks at compile time", () => {
	// Never called: invoking an async case would really run outside the lock.
	const compileOnly = (
		lockFile: string,
		paths: StewardPaths,
		coord: WorktreeCoordinator,
		record: WorktreeRecord,
		traceFile: string,
	): void => {
		// @ts-expect-error `number | Promise<number>` is the union the plain `keyof` check missed
		tryFileLock(lockFile, () => (Date.now() > 0 ? 1 : Promise.resolve(1)));
		// @ts-expect-error `void | Promise<void>` must be rejected as well
		withFileLock(lockFile, () => (Date.now() > 0 ? undefined : Promise.resolve()));
		// @ts-expect-error the state lock keeps the same union rejection
		withStateLock(paths, () => (Date.now() > 0 ? 1 : Promise.resolve(1)));
		// @ts-expect-error an `async` run must not slip past `withReusedWorktree`'s registration guard
		coord.withReusedWorktree("t-sync", record, async () => 0);
		// @ts-expect-error the reused-worktree guard rejects a thenable union too
		coord.withReusedWorktree("t-sync", record, () => (Date.now() > 0 ? "ok" : Promise.resolve("ok")));
		// @ts-expect-error the token-trace wrapper must reject an `async` run instead of hiding it behind `{ value: run() }`
		tryTraceLock(traceFile, {}, async () => 0);
		// Synchronous callbacks stay accepted at every boundary, including an `any`-returning one (`JSON.parse`).
		tryFileLock(lockFile, () => 1);
		tryFileLock(lockFile, () => JSON.parse("{}"));
		coord.withReusedWorktree("t-sync", record, () => "ok");
	};
	expect(compileOnly, "compile-only assertions must never be invoked at runtime").toBeTypeOf("function");
});

it("lock-notpromise-union/A3: the token-trace lock still runs a sync callback and returns its value directly", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-trace-notpromise-"));
	try {
		const traceFile = join(dir, "token-trace.jsonl");
		expect(tryTraceLock(traceFile, {}, () => 42), "a sync run must return its value, not a `{ value }` wrapper").toBe(42);
		// A falsy sync result is a real result, not "lock still busy": conflating it would retry the whole budget and return `undefined`.
		expect(tryTraceLock(traceFile, {}, () => false), "a falsy sync result must be returned directly, never treated as a lock timeout").toBe(false);
		expect(tryTraceLock(traceFile, {}, () => 0), "`0` is likewise a real result").toBe(0);
		// A sync `run` legitimately returning a "empty" value must execute exactly once: `undefined` must not be read as lock contention.
		const emptyReturns: Array<[string, () => unknown]> = [
			["undefined", () => undefined],
			["void", () => {}],
			["empty string", () => ""],
			["null", () => null],
		];
		for (const [label, produce] of emptyReturns) {
			let calls = 0;
			let timeouts = 0;
			const value = tryTraceLock(
				traceFile,
				{ lockBudgetMs: 20, lockIntervalMs: 5 },
				() => {
					calls += 1;
					return produce();
				},
				() => {
					timeouts += 1;
				},
			);
			expect(calls, `a run returning ${label} must execute exactly once`).toBe(1);
			expect(timeouts, `a run returning ${label} must not be reported as a lock timeout`).toBe(0);
			expect(value, `the ${label} return must pass through unchanged`).toEqual(produce());
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
