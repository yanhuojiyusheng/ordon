/**
 * Synchronous-callback contract of the task-ledger transaction.
 *
 * `TaskStore.mutate` / `commitOnce` and the `mutateAssignedTasks` passthrough carry `T & NotPromise<T>`, so an `async`
 * or thenable callback is a `pnpm typecheck` error instead of a runtime early unlock (the `finally` releases at the
 * first `await`, letting a read-then-write continue outside the transaction). `commitOnce` also no longer narrows the
 * in-lock result to `unknown` and casts it back, so the callback's value type flows through the lock unchanged.
 *
 * The type-level cases below are never invoked at runtime: they only assert that `pnpm typecheck` rejects them.
 */

import { rmSync } from "node:fs";
import { expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import type { RuntimeHost } from "../../src/workflow/runtime-types.ts";
import { TaskStore } from "../../src/workflow/task-store.ts";
import { freshProject } from "../helpers/fixture.ts";
import { NO_RETRY } from "./_ledger-fixture.ts";

it("task-store-sync-mutate/A1: the synchronous callback's value flows through the state lock with its exact type", () => {
	const fixture = freshProject("store-mutate-sync");
	try {
		const store = new TaskStore(stewardPaths(fixture.dir), { retry: NO_RETRY });
		// The callback neither marks dirty nor changes rows: the point is the in-lock value, not persistence.
		const result = store.mutate(() => ({ value: 42, rows: ["a", "b"] }));
		expect(result.applied, `a synchronous callback must commit: ${JSON.stringify(result)}`).toBe(true);
		expect(
			result.applied && result.value,
			"the in-lock result must keep its full type instead of a narrowed-then-cast `unknown`",
		).toEqual({ value: 42, rows: ["a", "b"] });
	} finally {
		rmSync(fixture.dir, { recursive: true, force: true });
	}
});

it("task-store-sync-mutate/A2: a throwing synchronous callback propagates its original error and persists nothing", () => {
	const fixture = freshProject("store-mutate-throw");
	try {
		const store = new TaskStore(stewardPaths(fixture.dir), { retry: NO_RETRY });
		expect(
			() =>
				store.mutate(() => {
					throw new Error("callback boom");
				}),
			"a callback's own business error must be thrown as-is, never wrapped as an unpersisted degradation",
		).toThrow("callback boom");
		expect(store.records.size, "the throwing callback must not conjure ledger rows").toBe(0);
	} finally {
		rmSync(fixture.dir, { recursive: true, force: true });
	}
});

it("task-store-sync-mutate/A3: async and thenable callbacks are rejected at compile time on both ledger boundaries", () => {
	// Never called: the assertions live in the types, and invoking them would really run an async callback.
	const compileOnly = (store: TaskStore, host: RuntimeHost): void => {
		// @ts-expect-error an `async` callback returns a promise: NotPromise forbids holding the lock across an `await`
		store.mutate(async () => 0);
		// @ts-expect-error a thenable record (`{ then }`) must be rejected too, not only `async` functions
		store.mutate(() => ({ then: () => {} }));
		// @ts-expect-error the mutateAssignedTasks passthrough must keep the same constraint as the store it forwards to
		host.mutateAssignedTasks(async () => 0);
		// A synchronous callback stays accepted (no error, so this line must not need a suppression).
		const accepted = (): boolean => store.mutate(() => 1).applied;
		expect(accepted, "a synchronous callback must stay callable").toBeTypeOf("function");
	};
	expect(compileOnly, "compile-only assertions must never be invoked at runtime").toBeTypeOf("function");
});
