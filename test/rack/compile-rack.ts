import { execFileSync } from "node:child_process";
import { cpSync, readdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";

/**
 * Compile `src/` into `targetDir` with tsc on demand, producing a compiled rack isomorphic to the old build cache.
 *
 * The old domain's `rack-routing.mjs` case "the compiled rack still says hello on a distribution Node" used the runner's
 * build cache directly; Vitest has no build cache, so one is compiled here on the spot: `tsc --outDir targetDir`, then
 * `src/prompts/*.md` and a node_modules link are added (the rack reads prompts and dependencies at run time).
 */
export function compileRackInto(targetDir: string, projectRoot: string): void {
	execFileSync(
		join(projectRoot, "node_modules/.bin/tsc"),
		["--noEmit", "false", "--outDir", targetDir, "--declaration", "false", "--sourceMap", "false"],
		{ cwd: projectRoot, stdio: "ignore" },
	);
	const promptsSrc = join(projectRoot, "src/prompts");
	for (const name of readdirSync(promptsSrc)) {
		if (name.endsWith(".md") && name !== "AGENTS.md") cpSync(join(promptsSrc, name), join(targetDir, "prompts", name));
	}
	symlinkSync(join(projectRoot, "node_modules"), join(targetDir, "node_modules"), "dir");
}
