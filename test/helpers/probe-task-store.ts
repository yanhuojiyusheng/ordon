/**
 * 探针夹具：显式 `--experimental-strip-types` + `ts-loader.mjs` 下能直跑 `.ts` 源码。
 *
 * `src/workflow/task-store.ts` 带一批 `../xxx.js` 相对导入，正好覆盖「`../` 也要做 `.js`→`.ts`
 * 回退」这条路径；探针只读它的导出常量，不触发任何落盘副作用。
 */
import { TASK_LEDGER_STATES } from "../../src/workflow/task-store.ts";

console.log(`probe-ok:${TASK_LEDGER_STATES.join(",")}`);
