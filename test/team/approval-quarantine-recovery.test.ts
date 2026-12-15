/**
 * Structurally invalid approval files and the read-then-act race.
 *
 * A parseable-but-impossible request (top-level array/string, a `requests` wrapper that is not an object) used to be silently treated as "no request":
 * the file stayed on disk forever and nobody could tell why the approval never showed up. It now takes the same reported + backed-up path as invalid
 * JSON. Recovery never renames the original away: a check-then-act rename can move a request that another process installed in the gap, so only the
 * bytes that were actually read are copied to `approval.json.corrupt-<hash>` and the live path stays in place.
 */

import { describe, expect, it } from "vitest";
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { backupUnreadableApproval, loadApproval, reconcileApproval, saveApproval, type HireRequest } from "../../src/team/approval.js";
import { stewardPaths } from "../../src/project/paths.js";
import { ensureDirs } from "../../src/team/team.js";
import { DEFAULT_CONFIG } from "../../src/team/types.js";

/** A pending request that a concurrent writer would have installed. */
const pending = (id: string, name: string): HireRequest => ({
	version: 1,
	id,
	kind: "hire",
	status: "pending",
	requestedAt: Date.now(),
	reason: "first batch",
	first: true,
	members: [{ name, role: "worker", department: "" }],
});

const backups = (paths: ReturnType<typeof stewardPaths>): string[] =>
	readdirSync(dirname(paths.approval)).filter((name) => name.startsWith("approval.json.corrupt-"));

describe("approval recovery: structurally invalid files and the read-then-act race", () => {
	it("treats a parseable but impossible structure like corrupt JSON: reported, backed up, original left in place", () => {
		const dir = mkdtempSync(join(tmpdir(), "steward-approval-shape-"));
		try {
			const paths = stewardPaths(dir);
			ensureDirs(paths);
			const shapes: Array<{ label: string; text: string; reason: RegExp }> = [
				{ label: "top-level array", text: "[1, 2, 3]", reason: /invalid approval structure \(top-level value is an array\)/ },
				{ label: "top-level string", text: '"hello"', reason: /invalid approval structure \(top-level value is string\)/ },
				{ label: "requests wrapper", text: '{"requests": []}', reason: /`requests` is not an object/ },
				{ label: "unknown kind", text: '{"kind":"fire","status":"pending","members":[{"name":"a"}]}', reason: /unknown `kind` "fire"/ },
				{ label: "empty members", text: '{"kind":"hire","status":"pending","members":[]}', reason: /`members` is not a non-empty array/ },
				{
					label: "unknown member role",
					text: '{"kind":"hire","status":"pending","members":[{"name":"a","role":"review","department":""}]}',
					reason: /unknown `members\[0\]\.role` "review"/,
				},
				{
					label: "partially damaged members",
					text: '{"kind":"hire","status":"pending","members":[{"name":"ok","role":"worker","department":""},{"role":"worker"}]}',
					reason: /`members\[1\]` is not a valid member entry/,
				},
			];
			for (const shape of shapes) {
				for (const stale of backups(paths)) rmSync(join(dirname(paths.approval), stale), { force: true });
				writeFileSync(paths.approval, shape.text, "utf8");
				const warnings: string[] = [];
				expect(loadApproval(paths, warnings), `${shape.label} must not be honoured as an approval`).toBe(undefined);
				expect(warnings.length, `${shape.label} must be reported, not silently dropped: ${warnings.join(" | ")}`).toBe(1);
				expect(warnings[0], `${shape.label} warning must name the reason`).toMatch(shape.reason);
				expect(warnings[0], `${shape.label} warning must name the backup and the untouched original`).toMatch(/bad bytes backed up at .*approval\.json\.corrupt-/);
				expect(warnings[0]).toContain("original left untouched");
				const copies = backups(paths);
				expect(copies.length, `${shape.label} must keep exactly one backup copy`).toBe(1);
				expect(readFileSync(join(dirname(paths.approval), copies[0]!), "utf8"), `${shape.label} bytes must survive for diagnosis`).toBe(shape.text);
				// The live path is deliberately NOT cleared: recovery must never move a file it cannot prove is still the one it read.
				expect(readFileSync(paths.approval, "utf8"), `${shape.label} original must stay in place`).toBe(shape.text);
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("keeps legacy member entries without a role as worker without treating them as corrupt", () => {
		const dir = mkdtempSync(join(tmpdir(), "steward-approval-legacy-role-"));
		try {
			const paths = stewardPaths(dir);
			ensureDirs(paths);
			writeFileSync(paths.approval, '{"kind":"hire","status":"pending","members":[{"name":"legacy","department":"docs"}]}', "utf8");
			const warnings: string[] = [];
			const request = loadApproval(paths, warnings);
			expect(request?.members[0]?.role, "a missing role keeps the legacy worker default").toBe("worker");
			expect(warnings, "the legacy shape must not be reported as corrupt").toEqual([]);
			expect(backups(paths), "the legacy shape must not be backed up as corrupt").toEqual([]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("keeps reconcileApproval honest on an invalid structure: no request, one warning, backup kept, live path untouched", () => {
		const dir = mkdtempSync(join(tmpdir(), "steward-approval-shape-reconcile-"));
		try {
			const paths = stewardPaths(dir);
			ensureDirs(paths);
			writeFileSync(paths.approval, '{"requests": {"batch": 1}}', "utf8");
			const warnings: string[] = [];
			expect(reconcileApproval(paths, DEFAULT_CONFIG, warnings), "an invalid structure must not be reconciled into a request").toBe(undefined);
			expect(warnings.length, `the invalid structure must be reported: ${warnings.join(" | ")}`).toBe(1);
			expect(backups(paths).length, "the invalid structure must be backed up, not overwritten by a later request").toBe(1);
			expect(existsSync(paths.approval), "the lock-protected read must leave the live path alone").toBe(true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("never moves a request that a concurrent writer installed after the corrupt bytes were read", () => {
		const dir = mkdtempSync(join(tmpdir(), "steward-approval-race-"));
		try {
			const paths = stewardPaths(dir);
			ensureDirs(paths);
			const corrupt = '{"kind":"hire","status":"pending",';
			writeFileSync(paths.approval, corrupt, "utf8");
			// Another process atomically replaces the corrupt file with its own pending request, exactly in the window between "bytes read" and "act".
			saveApproval(paths, pending("race-writer", "writer-member"));
			const backup = backupUnreadableApproval(paths, corrupt, "invalid JSON (expected property name)");
			expect(backup, "the bytes we read are still backed up for diagnosis").toMatch(/approval\.json\.corrupt-/);
			expect(readFileSync(backup!, "utf8"), "the backup holds only the stale corrupt bytes").toBe(corrupt);
			expect(JSON.parse(readFileSync(paths.approval, "utf8")).id, "the writer's request must still be at the live path").toBe("race-writer");
			// A restart (and any later poll) must see exactly that request: the reported data loss left nothing behind.
			expect(loadApproval(paths)?.id).toBe("race-writer");
			expect(loadApproval(paths)?.members[0]?.name).toBe("writer-member");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("backs up one file per distinct bad content and reports once per content instead of on every poll", () => {
		const dir = mkdtempSync(join(tmpdir(), "steward-approval-backup-dedupe-"));
		try {
			const paths = stewardPaths(dir);
			ensureDirs(paths);
			writeFileSync(paths.approval, "not json", "utf8");
			const first: string[] = [];
			expect(loadApproval(paths, first)).toBe(undefined);
			expect(first.length, "the first read reports the problem").toBe(1);
			const second: string[] = [];
			expect(loadApproval(paths, second), "a repeated poll still returns no request").toBe(undefined);
			expect(second.length, `the same bad content must not warn again: ${second.join(" | ")}`).toBe(0);
			expect(backups(paths).length, "the same bad content is backed up once").toBe(1);
			writeFileSync(paths.approval, "not json either", "utf8");
			const third: string[] = [];
			loadApproval(paths, third);
			expect(third.length, "new bad content is reported again").toBe(1);
			expect(backups(paths).length, "new bad content gets its own backup file").toBe(2);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
	it("a preserved chmod-000 original does not poison the next write: the approval is stored readable and stays owner-private", () => {
		const dir = mkdtempSync(join(tmpdir(), "steward-approval-chmod-"));
		try {
			const paths = stewardPaths(dir);
			ensureDirs(paths);
			writeFileSync(paths.approval, "garbage request", "utf8");
			//  The recovery path deliberately leaves an unreadable original in place; its mode is what the next atomic write would inherit.
			chmodSync(paths.approval, 0o000);
			const owned = typeof process.getuid === "function" && (() => {
				const stats = statSync(paths.approval);
				return process.getuid() === stats.uid;
			})();
			const warnings: string[] = [];
			expect(loadApproval(paths, warnings), "an unreadable original has no request to offer").toBe(undefined);
			expect(warnings.join("\n"), "the unreadable original is reported, not silently dropped").toContain("left untouched");
			expect(saveApproval(paths, pending("after-chmod", "nina")), "the write itself must succeed").toBe(paths.approval);
			expect(loadApproval(paths)?.id, "the new request must be readable back after a restart").toBe("after-chmod");
			const stats = statSync(paths.approval);
			if (owned) {
				expect(stats.mode & 0o400, "the owner must be able to read the new approval").toBe(0o400);
				expect(stats.mode & 0o077, "recovery must not widen the permissions to group/other").toBe(0);
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("a readable approval keeps exactly its permissions across a corrupt-backup and rewrite", () => {
		const dir = mkdtempSync(join(tmpdir(), "steward-approval-mode-"));
		try {
			const paths = stewardPaths(dir);
			ensureDirs(paths);
			writeFileSync(paths.approval, "[1,2,3]", "utf8");
			chmodSync(paths.approval, 0o640);
			const owned = typeof process.getuid === "function" && (() => {
				const stats = statSync(paths.approval);
				return process.getuid() === stats.uid;
			})();
			const warnings: string[] = [];
			expect(loadApproval(paths, warnings), "a structurally invalid file is never a request").toBe(undefined);
			expect(backups(paths).length, "the bad bytes are preserved beside the original").toBe(1);
			saveApproval(paths, pending("after-mode", "olga"));
			expect(loadApproval(paths)?.id).toBe("after-mode");
			if (owned) expect(statSync(paths.approval).mode & 0o777, "normal permissions must be preserved, not forced to 0600").toBe(0o640);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

});
