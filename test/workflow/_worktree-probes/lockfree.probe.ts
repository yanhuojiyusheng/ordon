/**
 * 建树期间的 state 锁探针：由 `post-checkout` hook 在「建树中途」拉起，
 * 结果写进 outFile（`free` = 建树没攥着 state 锁；否则是错误类型名）。
 */
import { writeFileSync } from "node:fs";
import { acquireProjectLock } from "../../../src/project/lock.ts";

const [lock, outFile] = process.argv.slice(2) as [string, string];
try {
	const release = acquireProjectLock(lock, "exclusive");
	release();
	writeFileSync(outFile, "free");
} catch (error) {
	const named = error as { constructor?: { name?: string }; name?: string };
	writeFileSync(outFile, named.constructor?.name ?? named.name ?? "Error");
}
