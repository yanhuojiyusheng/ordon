import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { REWORK_SECTION_MARKER } from "../../src/workflow/brief.ts";

// Review P2②: the rework-section marker used to be a Chinese string literal scattered across call sites; it is now extracted into a constant.
// This pins down both "the value may only be the English one" and "both consumption sites build it from the constant", so nobody reverts to a literal or forks a second spelling.
// Mentioning the old marker name inside a plain comment is not a violation (Phase 8 only cleans up comments), so the negative assertion inspects code lines only.
function codeLines(source: string): string[] {
	return source.split("\n").filter((line) => {
		const trimmed = line.trim();
		return !trimmed.startsWith("//") && !trimmed.startsWith("*") && !trimmed.startsWith("/**");
	});
}

it("the rework section marker is English-only: the constant is LATEST REWORK and both consumers build it from the constant", () => {
	expect(REWORK_SECTION_MARKER, `the rework section marker must stay the English constant: ${REWORK_SECTION_MARKER}`).toBe("LATEST REWORK");
	for (const rel of ["../../src/workflow/runtime-tasks.ts", "../../src/workflow/inject.ts"]) {
		const source = readFileSync(new URL(rel, import.meta.url), "utf8");
		expect(source.includes("[${REWORK_SECTION_MARKER}]"), `${rel} must build the marker from the constant, not a hardcoded literal`).toBe(true);
		const offenders = codeLines(source).filter((line) => line.includes("[最新返工要求]"));
		expect(offenders.length, `${rel} must no longer contain a Chinese marker literal in code: ${offenders.join(" / ")}`).toBe(0);
	}
});
