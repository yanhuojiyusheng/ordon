/**
 * 独占锁持有者：拿到独占锁就写 signal 报「已持有」，等父进程 ack 才释放。
 * 用来造「验收/合并中的目录」现场（共享锁必须当场被拒 ProjectBusyError）。
 */
import { existsSync, writeFileSync } from "node:fs";
import { acquireProjectLock } from "../../../src/project/lock.ts";

const [lock, signal, ack] = process.argv.slice(2) as [string, string, string];
const release = acquireProjectLock(lock, "exclusive", 0);
writeFileSync(signal, "held");
while (!existsSync(ack)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
release();
