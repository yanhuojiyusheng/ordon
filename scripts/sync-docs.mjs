#!/usr/bin/env node
/**
 * Sync auto-generated reference blocks in `README.md` and `README.zh-CN.md` from live source exports.
 * Delegates to the exact same Vitest contract suite (`test/docs/doc-sync.test.ts`) with `PI_DOCS_SYNC_WRITE=1`
 * so the generator and verification test share one single code path.
 */

import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const bin = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
const result = spawnSync(bin, ["exec", "vitest", "run", "--configLoader", "native", "test/docs/doc-sync.test.ts"], {
	cwd: root,
	stdio: "inherit",
	env: { ...process.env, PI_DOCS_SYNC_WRITE: "1" },
});
process.exitCode = result.status ?? 1;
