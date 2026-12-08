/**
 * init 并发探针：两路子进程抢同一目标的独占创建，只有一个能成。
 *
 * 起跑时刻由 `PI_INIT_START`（毫秒时间戳）给定，两路都忙等到同一时刻再写，
 * 才能在真实并发窗口里撞上 `O_EXCL`。结果打在 stdout（`true`/`false`），父进程按它断言。
 */
import { chmodSync } from "node:fs";
import { writeTextAtomicIfAbsent } from "../../../src/team/team.ts";

const target = process.env.PI_INIT_TARGET ?? "";
const data = process.env.PI_INIT_DATA ?? "";
const start = Number(process.env.PI_INIT_START ?? "0");

while (Date.now() < start) {
	// 忙等对齐起跑线：sleep 的粒度（通常 1ms 以上）不足以让两路真正同时撞上独占创建。
}

const ok = writeTextAtomicIfAbsent(target, data);
if (ok && process.platform !== "win32") {
	// 赢家把目标设成 0400：后到者即便想「已存在就重写」也会因只读而失败。
	chmodSync(target, 0o400);
}
process.stdout.write(ok ? "true" : "false");
