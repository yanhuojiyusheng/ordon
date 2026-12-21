/**
 * Non-blocking reads of Steward state files (FIFO-safe).
 *
 * The implementation lives in `report.ts` because `report.ts` is already part of the
 * `--experimental-strip-types` rack value-import closure (`scripts/check-strip-types.mjs`); adding a new module to
 * that closure would require extending the static list, while this module is the stable import surface for state
 * readers (team roster, notes, ledgers, facts, handover book, task history, workflow ledgers).
 */
export {
	readRegularFileDetailedSync,
	readRegularFileSync,
	type RegularFileReadResult,
} from "./report.js";
