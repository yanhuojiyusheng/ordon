/**
 * Probe fixture: `.ts` sources run directly under an explicit `--experimental-strip-types` with `ts-loader.mjs`.
 *
 * `src/workflow/task-store.ts` carries a batch of `../xxx.js` relative imports, which is exactly the
 * path covering "`../` also needs the `.js`→`.ts` fallback"; the probe only reads its exported
 * constant and triggers no on-disk side effects.
 */
import { TASK_LEDGER_STATES } from "../../src/workflow/task-store.ts";

console.log(`probe-ok:${TASK_LEDGER_STATES.join(",")}`);
