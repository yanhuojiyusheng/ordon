import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

/** Project root (this file lives in `<root>/test/rack/`). */
const root = fileURLToPath(new URL("../..", import.meta.url));
const ENTRY = "src/rack/rack.ts";

/**
 * The relative value imports of one source file.
 *
 * `import type` / `export type` are erased by the compiler and therefore carry no runtime dependency; everything else is
 * matched at statement level (`import ... from "..."`, `export ... from "..."`, and dynamic `import("...")`).
 */
function valueImportsOf(file: string): string[] {
	const text = readFileSync(join(root, file), "utf8");
	const staticHits = [...text.matchAll(/^(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?)\bfrom\s*["']([^"']+)["']/gm)]
		.filter((hit) => !/^(?:import|export)\s+type\b/.test(hit[0]))
		.map((hit) => hit[1] as string);
	const dynamicHits = [...text.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g)].map((hit) => hit[1] as string);
	return [...staticHits, ...dynamicHits];
}

function valueImportClosure(): { closure: string[]; suffixViolations: string[] } {
	const closure = [ENTRY];
	const suffixViolations: string[] = [];
	for (let index = 0; index < closure.length; index += 1) {
		const file = closure[index] as string;
		for (const spec of valueImportsOf(file)) {
			if (!spec.startsWith(".")) continue;
			// The direct-run red line: a relative value import must name a `.ts` file explicitly, otherwise Node's type
			// erasure resolves nothing (or a stale build artifact) once the rack is loaded straight from sources.
			if (!spec.endsWith(".ts")) {
				suffixViolations.push(`${file}: ${spec}`);
				continue;
			}
			const target = join(dirname(file), spec);
			if (!closure.includes(target)) closure.push(target);
		}
	}
	return { closure, suffixViolations };
}

/**
 * #23: `check:strip-types` is the static warm-up list for the rack's source direct-run gate, so it must track the *real*
 * value-import graph of `src/rack/rack.ts`: a new direct dependency (for example `src/tools/member/report.ts ->
 * src/workflow/report.ts`) used to reach the runtime graph while the hand-maintained list stayed stale. This case is the
 * independent guard (own walker, not the `scripts/check-docs.mjs` code path), so a drift shows up in plain `pnpm unit` too.
 */
it("strip-types: the check:strip-types list equals rack.ts's whole value-import closure and every edge keeps the .ts suffix", () => {
	const { closure, suffixViolations } = valueImportClosure();
	expect(suffixViolations, `relative value imports must keep the .ts suffix: ${suffixViolations.join(", ")}`).toEqual([]);

	const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { scripts: Record<string, string> };
	const command = pkg.scripts["check:strip-types"] ?? "";
	const listed = [...command.matchAll(/import\(\s*'\.\/([^']+)'\s*\)/g)].map((hit) => hit[1] as string);
	expect(listed.length, "check:strip-types must stay a static import list, not a bare exit-code command").toBeGreaterThan(0);
	expect(new Set(listed).size, `check:strip-types lists a file twice: ${listed.join(", ")}`).toBe(listed.length);

	const stale = listed.filter((file) => !closure.includes(file));
	const absent = closure.filter((file) => !listed.includes(file));
	expect(stale, `check:strip-types lists files outside rack.ts's value-import graph: ${stale.join(", ")}`).toEqual([]);
	expect(
		absent,
		`check:strip-types misses files in rack.ts's value-import graph (a new direct dependency would slip past the gate): ${absent.join(", ")}`,
	).toEqual([]);
});
