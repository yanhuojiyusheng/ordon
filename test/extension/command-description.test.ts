/**
 * The static `/steward` command description registered with Pi is the only command list a user sees without
 * `/steward -h`: `profile` must be listed in both language halves while alias-only names stay hidden there.
 */
import { expect, it } from "vitest";
import { STEWARD_COMMAND_DESCRIPTION } from "../../src/extension/command-help.js";

it("the /steward command description lists profile and hides alias-only commands in both languages", () => {
	const halves = STEWARD_COMMAND_DESCRIPTION.split(" · ");
	expect(halves.length, "en and zh halves are juxtaposed").toBe(2);
	for (const half of halves) {
		expect(/\bprofile\b/.test(half), `profile must be listed: ${half}`).toBe(true);
		for (const alias of ["wipe", "reset", "setting"]) {
			expect(new RegExp(`\\b${alias}\\b`).test(half), `alias ${alias} must stay hidden: ${half}`).toBe(false);
		}
	}
});
