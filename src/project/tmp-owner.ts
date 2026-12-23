/**
 * Ownership marker for temp directories Steward creates outside the project state tree (system `tmpdir()`).
 *
 * Strip-types safe (depends only on `node:*` built-ins): `src/workflow/worktree-fingerprint.ts` is on the
 * `rack.ts` direct-run chain and must stamp its temp dir without pulling in `lock.ts` / `paths.ts`.
 */

import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

/**
 * Ownership marker file name. The JSON written into the directory is the only proof that it "belongs to this project":
 * relying on the name prefix alone would delete a foreign program's or user's directory that merely happens to be called
 * `steward-unrelated-project`.
 */
export const MANAGED_TMP_MARKER = ".steward-tmp-owner.json";
/** The name prefix is only a cheap scan prefilter; whether something may be cleaned is always decided by the marker file. */
export const MANAGED_TMP_PREFIXES = ["steward-", "pi-steward-"] as const;

export interface TempOwnerMarker {
	version: 1;
	tool: "pi-steward";
	pid: number;
	createdAt: string;
}

/** Write the ownership marker; only marked temp directories are ever swept automatically. */
export function markManagedTempDir(dir: string): void {
	// A relative path would silently create/stamp the directory under process.cwd() instead of /tmp, leaving an
	// unmanaged stray behind and failing to reclaim what the caller created. Require an absolute path explicitly.
	if (!isAbsolute(dir)) throw new Error(`markManagedTempDir requires an absolute path, got: ${dir}`);
	const marker: TempOwnerMarker = {
		version: 1,
		tool: "pi-steward",
		pid: process.pid,
		createdAt: new Date().toISOString(),
	};
	const target = join(dir, MANAGED_TMP_MARKER);
	const tmp = `${target}.tmp`;
	mkdirSync(dir, { recursive: true });
	writeFileSync(tmp, `${JSON.stringify(marker)}\n`, "utf8");
	renameSync(tmp, target);
}
