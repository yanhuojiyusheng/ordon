import { expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runStewardCommand } from "../../src/index.js";
import { makeCmdDeps } from "./helpers/make-command-deps.js";

/**
 * #46 (reviewer finding): `focusOn`/`memberTarget` refusals were English only, so even after `commands.ts` moved to `humanText`
 * there was no `messageZh` to pick and zh users still saw English. The command layer must now pass the Chinese original through
 * untouched (no re-derivation from the English sentence).
 */
const MISSING_ZH = "\u6ca1\u6709\u8fd9\u4e2a\u6210\u5458\uff1aghost\uff08\u73b0\u6709\uff1a\u65e0\uff09";

it("/steward switch renders the Chinese refusal when focusOn returns messageZh", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-focuson-zh-"));
	const { deps, calls } = makeCmdDeps(dir);
	Object.assign(deps.runtime, {
		focusOn: () => ({ ok: false, message: "No such member: ghost (existing: none)", messageZh: MISSING_ZH }),
	});
	await runStewardCommand("switch ghost", deps);
	expect(calls.notify, `the zh user must see the Chinese refusal, actual: ${JSON.stringify(calls.notify)}`).toContain(MISSING_ZH);
	expect(calls.notify.some((text) => text.includes("No such member")), "the English must not leak into a zh receipt").toBeFalsy();
	rmSync(dir, { recursive: true, force: true });
});

it("/steward switch keeps the English refusal when messageZh is absent", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-focuson-en-"));
	const { deps, calls } = makeCmdDeps(dir);
	deps.runtime.config.language = "en";
	Object.assign(deps.runtime, {
		focusOn: () => ({ ok: false, message: "No such member: ghost (existing: none)" }),
	});
	await runStewardCommand("switch ghost", deps);
	expect(calls.notify.join(" | "), `the en user keeps the English refusal, actual: ${JSON.stringify(calls.notify)}`).toContain(
		"No such member: ghost",
	);
	rmSync(dir, { recursive: true, force: true });
});
