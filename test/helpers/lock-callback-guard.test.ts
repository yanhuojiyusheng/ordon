/**
 * Fixture-level proof for the lock-callback guard's scope resolution and callee coverage.
 *
 * The audit reproduced two holes in the first version of the scanner: it took the *first* same-named declaration in the
 * file (so a module-level `async function helper` shadowed by a local synchronous `const helper` was reported red), and
 * it only recognised `Identifier` callees (`const l = withStateLock; l(...)` and `lockMod.withStateLock(...)` were
 * silently never registered). These cases pin the scope-aware resolution, the alias/property resolution, and the
 * fail-closed suspicion path.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { scanLockCallbacks } from "./lock-callback-guard.ts";

/** Write one fixture source file into a fresh temp dir, scan it, and always reclaim the dir. */
function scanFixture(source: string) {
	const dir = mkdtempSync(join(tmpdir(), "steward-lock-guard-"));
	try {
		writeFileSync(join(dir, "fixture.ts"), source);
		return scanLockCallbacks(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

it("resolves callbacks by lexical scope: a local sync shadow wins over a module-level async function", () => {
	const sites = scanFixture(`
async function helper(): Promise<void> {}

export function metrics(withStateLock: (store: unknown, cb: () => void) => void): void {
	const helper = (): void => {};
	const later = function helper2(): void {};
	withStateLock({}, helper);
	withStateLock({}, later);
}
`);
	expect(sites).toHaveLength(2);
	expect(sites.map((site) => site.helper)).toEqual(["withStateLock", "withStateLock"]);
	expect(sites.map((site) => site.problem)).toEqual([undefined, undefined]);
});

it("registers an alias assignment as a lock call site and proves a synchronous alias callback green", () => {
	const sites = scanFixture(`
const l = withStateLock;
const m = l;
export function ok(): void {
	m({}, () => {});
}
`);
	expect(sites).toHaveLength(1);
	expect(sites[0]?.helper).toBe("withStateLock");
	expect(sites[0]?.problem).toBeUndefined();
});

it("rejects an async callback reached through an alias assignment", () => {
	const sites = scanFixture(`
const l = withStateLock;
export function facts(): void {
	l({}, async () => {});
}
`);
	expect(sites).toHaveLength(1);
	expect(sites[0]?.helper).toBe("withStateLock");
	expect(sites[0]?.problem).toBe("async callback");
});

it("rejects an async callback reached through a property access", () => {
	const sites = scanFixture(`
export function facts(): void {
	lockMod.withStateLock({}, async () => {});
}
`);
	expect(sites).toHaveLength(1);
	expect(sites[0]?.helper).toBe("withStateLock");
	expect(sites[0]?.problem).toBe("async callback");
});

it("fails closed on a callee that mentions a lock helper but cannot be resolved statically", () => {
	const sites = scanFixture(`
const l = choose(withStateLock);
export function facts(): void {
	l({}, () => {});
}
`);
	expect(sites).toHaveLength(1);
	expect(sites[0]?.helper).toBe("<unresolved>");
	expect(sites[0]?.problem).toMatch(/mentions `withStateLock` but is not statically resolvable/);
});
