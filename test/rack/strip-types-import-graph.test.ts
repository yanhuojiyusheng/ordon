import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
// @ts-expect-error ESM script without .d.ts declaration
import { discoverStripTypesModules, STRIP_TYPES_MODULES } from "../../scripts/check-strip-types.mjs";

/** Project root (this file lives in `<root>/test/rack/`). */
const root = fileURLToPath(new URL("../..", import.meta.url));
const ENTRY = "src/rack/rack.ts";

/**
 * The relative value imports of one source file.
 *
 * `import type` / `export type` are erased by the compiler and therefore carry no runtime dependency; everything else is
 * matched at statement level (`import ... from "..."`, `export ... from "..."`, bare side-effect `import "..."`, and
 * dynamic `import("...")`).
 */
function valueImportSpecsOf(text: string): string[] {
	const fromHits = [...text.matchAll(/^(?:import|export)\s+(?!["'])(?:type\s+)?(?:[\s\S]*?)\bfrom\s*["']([^"']+)["']/gm)]
		.filter((hit) => !/^(?:import|export)\s+type\b/.test(hit[0]))
		.map((hit) => hit[1] as string);
	// Bare side-effect imports (`import "./x.ts"`) carry no `from` keyword but still load at runtime, so they are value edges.
	const sideEffectHits = [...text.matchAll(/^import\s*["']([^"']+)["']/gm)].map((hit) => hit[1] as string);
	const dynamicHits = [...text.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g)].map((hit) => hit[1] as string);
	return [...fromHits, ...sideEffectHits, ...dynamicHits];
}

function valueImportsOf(file: string): string[] {
	return valueImportSpecsOf(readFileSync(join(root, file), "utf8"));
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
			const target = join(dirname(file), spec).replace(/\\/g, "/");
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
	expect(command).toBe("node --experimental-strip-types scripts/check-strip-types.mjs");
	const discovered = discoverStripTypesModules(root) as {
		modules: string[];
		suffixViolations: string[];
		missingFiles: string[];
	};
	expect(discovered.suffixViolations).toEqual([]);
	expect(discovered.missingFiles).toEqual([]);
	const listed = STRIP_TYPES_MODULES as string[];
	expect(listed.length, "scripts/check-strip-types.mjs must discover rack.ts's value-import closure").toBeGreaterThan(0);
	expect(new Set(listed).size, `check-strip-types.mjs returned a file twice: ${listed.join(", ")}`).toBe(listed.length);

	const stale = listed.filter((file) => !closure.includes(file));
	const absent = closure.filter((file) => !listed.includes(file));
	expect(stale, `check:strip-types lists files outside rack.ts's value-import graph: ${stale.join(", ")}`).toEqual([]);
	expect(
		absent,
		`check:strip-types misses files in rack.ts's value-import graph (a new direct dependency would slip past the gate): ${absent.join(", ")}`,
	).toEqual([]);
});

/**
 * #45: the matcher used to require a `from` keyword, so bare side-effect imports (`import "./x.ts"`) — a legal direct-run
 * value edge — never entered the graph, and a missing-`.ts` variant could not raise a suffix violation either.
 */
it("strip-types: the value-import matcher also sees bare side-effect imports, skipping comments and import type", () => {
	const text = [
		'import "./sibling.ts";',
		'import "./dep.ts";',
		'// import "./commented-out.ts";',
		'/* import "./in-block-comment.ts"; */',
		'import type { Shape } from "./types.ts";',
		'import { value } from "./named.ts";',
		'export * from "./reexported.ts";',
		'const lazy = () => import("./dynamic.ts");',
	].join("\n");
	expect(valueImportSpecsOf(text), "from-imports, then bare side-effect imports, then dynamic imports").toEqual([
		"./named.ts",
		"./reexported.ts",
		"./sibling.ts",
		"./dep.ts",
		"./dynamic.ts",
	]);
});

it("strip-types: a bare side-effect import without the .ts suffix surfaces as a suffix violation", () => {
	const specs = valueImportSpecsOf(['import "./legal.ts";', 'import "./missing-suffix";'].join("\n"));
	expect(specs, "both bare side-effect imports must reach the graph matcher").toEqual(["./legal.ts", "./missing-suffix"]);
	expect(specs.filter((spec) => spec.startsWith(".") && !spec.endsWith(".ts")), "the missing suffix must be reportable").toEqual([
		"./missing-suffix",
	]);
});

it("strip-types: dept-unit-inspect-worker.ts and dept-unit-inspect-async.ts keep a clean .ts-only value-import closure", () => {
	for (const workerEntry of [
		"src/workflow/dept-unit-inspect-worker.ts",
		"src/workflow/dept-unit-inspect-async.ts",
	]) {
		const discovered = discoverStripTypesModules(root, workerEntry) as {
			modules: string[];
			suffixViolations: string[];
			missingFiles: string[];
		};
		expect(discovered.suffixViolations, `${workerEntry} must keep .ts suffixes`).toEqual([]);
		expect(discovered.missingFiles, `${workerEntry} must resolve all imports`).toEqual([]);
		expect(discovered.modules.length).toBeGreaterThan(1);
	}
});
