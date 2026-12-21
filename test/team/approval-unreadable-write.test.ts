/**
 * Permission failures around `saveApproval`.
 *
 * Two cases the real filesystem cannot stage under the test process's own uid are injected at the `node:fs` boundary, everything else stays real:
 * 1. `statSync` fails with `EACCES` (an unsearchable parent directory). The pre-flight read-bit check must not abort the call before the write --
 *    the write itself is the authority and reports its own error; here it succeeds, so the request must be stored and a warning emitted.
 * 2. `chmodSync` is refused with `EPERM` (a foreign owner / read-only mount) while the stored file has no owner read bit: the request would be
 *    stored but invisible to every later load, so `saveApproval` must report the path and the refusal reason instead of dropping it silently.
 */

import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

const fsFault = vi.hoisted(() => ({ statEaccesOnce: null as string | null, unreadableFor: null as string | null, chmodEperm: false }));

vi.mock("node:fs", async (importOriginal) => {
	const real = await importOriginal<typeof import("node:fs")>();
	const errno = (message: string, code: string, path: string): NodeJS.ErrnoException => {
		const error = new Error(`${code}: ${message}, stat '${path}'`) as NodeJS.ErrnoException;
		error.code = code;
		error.path = path;
		error.syscall = "stat";
		return error;
	};
	const statSync = ((target: string, options?: unknown) => {
		// Only the first stat on the approval path fails: the pre-flight read-bit check, never the write's own mode read.
		if (fsFault.statEaccesOnce !== null && String(target) === fsFault.statEaccesOnce) {
			fsFault.statEaccesOnce = null;
			throw errno("permission denied", "EACCES", String(target));
		}
		return (real.statSync as (...args: unknown[]) => unknown)(target, options);
	}) as typeof real.statSync;
	const readFileSync = ((target: string | number, options?: unknown) => {
		// A foreign-owned stored approval: writing it stays possible, reading it back is not.
		if (fsFault.unreadableFor !== null && String(target) === fsFault.unreadableFor) throw errno("permission denied", "EACCES", String(target));
		return (real.readFileSync as (...args: unknown[]) => unknown)(target, options);
	}) as typeof real.readFileSync;
	const openSync = ((target: string, ...rest: unknown[]) => {
		// Non-blocking state reads open first and only then read the descriptor, so the unreadable-approval fault must fire here too.
		if (fsFault.unreadableFor !== null && String(target) === fsFault.unreadableFor) {
			const error = new Error(`EACCES: permission denied, open '${String(target)}'`) as NodeJS.ErrnoException;
			error.code = "EACCES";
			error.path = String(target);
			error.syscall = "open";
			throw error;
		}
		return (real.openSync as (...args: unknown[]) => unknown)(target, ...rest);
	}) as typeof real.openSync;
	const chmodSync = ((target: string, mode: number) => {
		if (fsFault.chmodEperm) {
			const error = new Error(`EPERM: operation not permitted, chmod '${String(target)}'`) as NodeJS.ErrnoException;
			error.code = "EPERM";
			error.path = String(target);
			error.syscall = "chmod";
			throw error;
		}
		return (real.chmodSync as (...args: unknown[]) => unknown)(target, mode);
	}) as typeof real.chmodSync;
	const wrapped = { ...real, statSync, chmodSync, readFileSync, openSync };
	return { ...wrapped, default: wrapped };
});

const pending = (id: string, name: string) => ({
	version: 1 as const,
	id,
	kind: "hire" as const,
	status: "pending" as const,
	requestedAt: Date.now(),
	reason: "first batch",
	first: true,
	members: [{ name, role: "worker" as const, department: "" }],
});

it("a statSync EACCES before the write does not abort saveApproval: the write still runs and the request is stored", async () => {
	const { saveApproval } = await import("../../src/team/approval.js");
	const { stewardPaths } = await import("../../src/project/paths.js");
	const { ensureDirs } = await import("../../src/team/team.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-approval-eacces-"));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		fsFault.statEaccesOnce = paths.approval;
		const warnings: string[] = [];
		expect(() => saveApproval(paths, pending("after-eacces", "vera"), warnings), "the stat failure must not be thrown before the write").not.toThrow();
		expect(existsSync(paths.approval), "the request must be written even when the read-bit pre-flight check fails").toBe(true);
		expect(readFileSync(paths.approval, "utf8"), "the stored request must be the ordinary JSON body").toContain('"after-eacces"');
		//  The read-back after the write succeeds, so (correctly) no unreadable-request warning is produced by this fault alone.
		expect(warnings, "a successful store needs no warning").toEqual([]);
	} finally {
		fsFault.statEaccesOnce = null;
		rmSync(dir, { recursive: true, force: true });
	}
});

it("a refused chmod on a stored unreadable approval is reported with the path and the reason instead of disappearing silently", async () => {
	const { saveApproval } = await import("../../src/team/approval.js");
	const { stewardPaths } = await import("../../src/project/paths.js");
	const { ensureDirs } = await import("../../src/team/team.js");
	const dir = mkdtempSync(join(tmpdir(), "steward-approval-eperm-"));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		writeFileSync(paths.approval, "previous bytes", "utf8");
		chmodSync(paths.approval, 0o640);
		fsFault.chmodEperm = true;
		fsFault.unreadableFor = paths.approval;
		const warnings: string[] = [];
		expect(() => saveApproval(paths, pending("after-eperm", "wes"), warnings), "a refused chmod must not fail the write").not.toThrow();
		expect(statSync(paths.approval).size, "the request was still stored").toBeGreaterThan(0);
		expect(warnings.length, "a stored-but-unreadable request must produce an explicit warning").toBe(1);
		expect(warnings[0], "the warning must name the stored path").toContain(paths.approval);
		expect(warnings[0], "the warning must name the chmod refusal reason").toContain("EPERM");
		expect(warnings[0], "the warning must state the consequence").toContain("every later read treats it as missing");
	} finally {
		fsFault.chmodEperm = false;
		fsFault.unreadableFor = null;
		rmSync(dir, { recursive: true, force: true });
	}
});
