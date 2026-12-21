/**
 * Contract pin for docs/DESIGN.md: the design document must describe the live unified v3 workflow contract, never the
 * retired acceptance pipeline / v1 workflow actions / `owner` graph endpoints / old wait signature / plan-confirmation gate.
 * Removed source files cited by the design doc are rejected too (e.g. `src/workflow/acceptance-pipeline.ts`), so stale
 * architecture prose cannot glide past `pnpm check` again.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../..", import.meta.url));
const designPath = join(root, "docs/DESIGN.md");
const design = readFileSync(designPath, "utf8");

const RETIRED_CLAIMS: Array<{ label: string; pattern: RegExp }> = [
	{
		label: "the removed acceptance pipeline module/state machine",
		pattern: /acceptance-pipeline\.ts|acceptanceState|\bpendingAutoRework\b|\bwaiting_reviewer\b|`verifying`/,
	},
	{
		label: "the retired `workflow create|status|retry|cancel|resume|add` tool actions",
		pattern: /\bworkflow\s+(?:create|status|retry|cancel|resume|add)\b|`workflow`\s+exposes\s+`create`/,
	},
	{
		label: "the old `wait({ tasks?, mode? })` signature",
		pattern: /wait\(\{\s*tasks\s*\?/,
	},
	{
		label: "a plan-confirmation gate",
		pattern: /After plan confirmation|\bconfirmed plan\b|until the user (?:confirms|approves) the plan/i,
	},
	{
		label: "`owner` as a workflow node/edge endpoint or `{ owner: true }` checkpoint",
		pattern:
			/or be `?"owner"`?|reachable from `?"owner"`?|return to `?"owner"`?|converges to `?"owner"`?|`\{ owner: true \}` checkpoint|owner checkpoint/,
	},
	{
		label: "fabricated acceptance-policy exemptions or a cached display tag",
		pattern: /exemptGlobs|autoRework|docs-only|small diff|cached · worker/,
	},
];

describe("docs/DESIGN.md workflow/wait contract", () => {
	it("does not present retired primitives or states as current", () => {
		for (const { label, pattern } of RETIRED_CLAIMS) {
			expect(design, `docs/DESIGN.md still describes ${label}`).not.toMatch(pattern);
		}
	});

	it("documents the live unified v3 workflow primitives and graph contract", () => {
		for (const tool of ["create_wf", "update_wf", "finish_wf", "get_wf"]) {
			expect(design, `docs/DESIGN.md must document the live primitive ${tool}`).toContain(tool);
		}
		expect(design, "docs/DESIGN.md must describe the nodes + edges graph workspace").toContain("`nodes + edges`");
		expect(design, "docs/DESIGN.md must state that { owner: true } entries are rejected").toMatch(
			/\{ owner: true \}[^\n]*(?:forbidden|rejected)|(?:forbidden|rejected)[^\n]*\{ owner: true \}/i,
		);
		expect(design, "docs/DESIGN.md must state the bare \"owner\" endpoint is forbidden/rejected").toMatch(
			/`"owner"`[^\n]*(?:forbidden|rejected|no\s)|(?:forbidden|rejected|no)\s*`?"owner"`?/i,
		);
	});

	it("documents the live wait({ targets?, events?, idleTimeoutMs?, mode? }) signature", () => {
		expect(design, "docs/DESIGN.md must spell the live wait signature").toContain(
			"wait({ targets?, events?, idleTimeoutMs?, mode? })",
		);
		expect(design, "docs/DESIGN.md must document prefix-routed targets").toContain("`targets`");
		expect(design, "docs/DESIGN.md must document event filtering").toContain("events: [...]");
		expect(design, "docs/DESIGN.md must document the idle-stall wake").toContain("idleTimeoutMs");
	});

	it("only cites source files that exist", () => {
		const refs = [...new Set(design.match(/src\/[A-Za-z0-9_./-]+\.ts/g) ?? [])];
		expect(refs.length, "docs/DESIGN.md must cite real source entry points").toBeGreaterThan(0);
		for (const ref of refs) {
			expect(existsSync(join(root, ref)), `docs/DESIGN.md cites missing source file ${ref}`).toBe(true);
		}
	});
});
