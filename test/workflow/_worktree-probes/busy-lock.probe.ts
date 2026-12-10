/**
 * Exclusive-lock holder: once it acquires the exclusive lock it writes the signal file to report "held" and only releases after the parent acks.
 * Used to stage the "directory being verified / merged" scenario (shared locks must be rejected on the spot with ProjectBusyError).
 */
import { existsSync, writeFileSync } from "node:fs";
import { acquireProjectLock } from "../../../src/project/lock.ts";

const [lock, signal, ack] = process.argv.slice(2) as [string, string, string];
const release = acquireProjectLock(lock, "exclusive", 0);
writeFileSync(signal, "held");
while (!existsSync(ack)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
release();
