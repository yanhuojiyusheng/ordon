import { afterEach, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The EEXIST -> lstat race window of `createOwnedTempFd` (`src/project/atomic-file.ts`): `openSync(tmp, "wx")` reporting EEXIST
 * only means "occupied right now"; between it and the following `lstatSync` the concurrent party may already have removed that placeholder.
 * The old code treated "lstat cannot read it" as a fatal error (ENOENT), failing the whole atomic write and refusing to degrade to the private random-name branch.
 *
 * Here `vi.mock("node:fs")` intercepts `openSync`: a real regular file sits at the target tmp (a concurrent placeholder) and is
 * deleted the moment `wx` reports EEXIST (the concurrent party cleaning up), after which `lstatSync` runs the **real** implementation --
 * so the real race is reproduced end to end instead of stubbing lstat to fake a return value. Directory/symlink placeholders use the real filesystem.
 */
const fsRace = vi.hoisted(() => ({ vanishOnEexist: null as string | null, triggered: 0 }));

vi.mock("node:fs", async (importOriginal) => {
	const real = await importOriginal<typeof import("node:fs")>();
	const openSync = ((target: string, flags: string, mode?: number) => {
		if (fsRace.vanishOnEexist !== null && String(target) === fsRace.vanishOnEexist) {
			// The concurrent party removes the leftover placeholder between "we hit EEXIST" and "we lstat", and O_EXCL still reports EEXIST as usual.
			rmSync(String(target), { force: true });
			fsRace.triggered += 1;
			const error = new Error(`EEXIST: file already exists, open '${String(target)}'`) as NodeJS.ErrnoException;
			error.code = "EEXIST";
			error.errno = -17;
			error.path = String(target);
			error.syscall = "open";
			throw error;
		}
		return (real.openSync as (...args: unknown[]) => number)(target, flags, mode);
	}) as unknown as typeof real.openSync;
	const wrapped = { ...real, openSync };
	return { ...wrapped, default: wrapped };
});

afterEach(() => {
	fsRace.vanishOnEexist = null;
	fsRace.triggered = 0;
});

it("atomic-file: still degrades to a private name and writes successfully when the concurrent party clears the placeholder tmp after EEXIST (lstat hits ENOENT)", async () => {
	const { replaceFileAtomic } = await import("../../src/project/atomic-file.ts");
	const dir = mkdtempSync(join(tmpdir(), "steward-atomic-toctou-"));
	try {
		const target = join(dir, "ledger.json");
		const tmp = join(dir, "ledger.json.tmp");
		// The concurrent party holds a same-name tmp: a real regular file (the old code's hook would delete it before lstat, so this is only the "was once occupied" scene).
		writeFileSync(tmp, "concurrent placeholder");
		fsRace.vanishOnEexist = tmp;

		replaceFileAtomic(tmp, target, (ownedTmp) => {
			expect(ownedTmp, "must degrade to a private random name after the placeholder disappears, not take over the vanished original path").not.toBe(tmp);
			expect(ownedTmp.startsWith(`${tmp}.`), `degraded name should be a private random name derived from tmp: ${ownedTmp}`).toBeTruthy();
			writeFileSync(ownedTmp, "body after race recovery", "utf8");
		});

		expect(fsRace.triggered, "the case must actually hit the EEXIST race").toBe(1);
		expect(readFileSync(target, "utf8"), "the target must still be written atomically after race recovery").toBe("body after race recovery");
		expect(readdirSync(dir), "only the target file may remain; no private tmp from this run").toEqual(["ledger.json"]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("atomic-file: throws a write failure when the same-name tmp is occupied by a directory, without taking it over or cleaning it up", async () => {
	const { replaceFileAtomic } = await import("../../src/project/atomic-file.ts");
	const dir = mkdtempSync(join(tmpdir(), "steward-atomic-dirtmp-"));
	try {
		const target = join(dir, "ledger.json");
		const tmp = join(dir, "ledger.json.tmp");
		mkdirSync(tmp);
		let failed: unknown;
		try {
			replaceFileAtomic(tmp, target, () => {
				throw new Error("must not enter the write callback");
			});
		} catch (error) {
			failed = error;
		}
		expect(failed, "a directory placeholder is not crash residue; it must throw as a write failure").toBeTruthy();
		expect((failed as NodeJS.ErrnoException).code, "should preserve the original EEXIST semantics").toBe("EEXIST");
		expect(readdirSync(dir), "neither the directory placeholder nor the target may be modified").toEqual(["ledger.json.tmp"]);
		expect(readdirSync(tmp), "the directory placeholder contents must not be modified").toEqual([]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("atomic-file: refuses to write when the same-name tmp is occupied by a symlink, preserving the link as-is", async () => {
	const { replaceFileAtomic } = await import("../../src/project/atomic-file.ts");
	const dir = mkdtempSync(join(tmpdir(), "steward-atomic-linktmp-"));
	try {
		const target = join(dir, "ledger.json");
		const decoy = join(dir, "decoy.json");
		const tmp = join(dir, "ledger.json.tmp");
		writeFileSync(decoy, "decoy file", "utf8");
		symlinkSync(decoy, tmp);
		let failed: unknown;
		try {
			replaceFileAtomic(tmp, target, () => {
				throw new Error("must not enter the write callback");
			});
		} catch (error) {
			failed = error;
		}
		expect(failed, "a symlink placeholder must throw as a write failure").toBeTruthy();
		expect((failed as NodeJS.ErrnoException).code, "should preserve the original EEXIST semantics").toBe("EEXIST");
		expect(readFileSync(decoy, "utf8"), "the symlink target must not be written or deleted").toBe("decoy file");
		expect(readdirSync(dir).sort(), "the symlink placeholder itself must be preserved").toEqual(["decoy.json", "ledger.json.tmp"]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
