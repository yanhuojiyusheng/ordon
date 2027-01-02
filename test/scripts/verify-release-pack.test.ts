/**
 * Regression: `verify:pack` smoke used to only syntax-check `dist/rack/rack.js` and import the worker,
 * so a packaged Rack entry missing a runtime dependency (e.g. `bounded-close.js`) still passed. The
 * smoke now checks every rack entry's relative import closure and actually imports all entries in a
 * bounded child process with closed stdin (no long-running rack and no network).
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error ESM script without .d.ts declaration
import { discoverRackDependencyClosure, RACK_ENTRIES, REQUIRED_TARBALL_FILES, validateTarballPaths, verifyCompiledRack } from "../../scripts/verify-release-pack.mjs";
import { trackTempDir } from "../helpers/fixture.ts";

const PROMPT_FILES = ["boss", "member", "manager", "worker", "reviewer", "explorer", "org-axioms", "wf-controls"];

function makeDistFixture(mutate?: (dir: string) => void): string {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), "ordon-verify-pack-")));
	mkdirSync(join(dir, "dist", "rack"), { recursive: true });
	mkdirSync(join(dir, "dist", "prompts"), { recursive: true });
	writeFileSync(join(dir, "package.json"), '{"name":"pack-fixture","type":"module"}\n', "utf8");
	writeFileSync(join(dir, "LICENSE"), "MIT\n", "utf8");
	writeFileSync(join(dir, "README.md"), "# fixture\n", "utf8");
	writeFileSync(join(dir, "README.zh-CN.md"), "# fixture\n", "utf8");
	writeFileSync(join(dir, "CHANGELOG.md"), "# fixture\n", "utf8");
	writeFileSync(join(dir, "index.js"), 'export { default, parseOrdonCommand, runOrdonCommand } from "./dist/index.js";\n', "utf8");
	writeFileSync(join(dir, "dist", "index.js"), "export default function () {}\nexport function parseOrdonCommand() {}\nexport function runOrdonCommand() {}\n", "utf8");
	for (const prompt of PROMPT_FILES) {
		writeFileSync(join(dir, "dist", "prompts", `${prompt}.md`), `# ${prompt}\n`, "utf8");
	}
	writeFileSync(
		join(dir, "dist", "rack", "bounded-close.js"),
		"export function createBoundedClose() { return () => {}; }\n",
		"utf8",
	);
	writeFileSync(
		join(dir, "dist", "rack", "rack.js"),
		'import { createBoundedClose } from "./bounded-close.js";\nexport const rackReady = typeof createBoundedClose;\n',
		"utf8",
	);
	writeFileSync(
		join(dir, "dist", "rack", "member-tasks-worker.js"),
		'export function runMemberTasksRequest() { return { text: "ok" }; }\n',
		"utf8",
	);
	mutate?.(dir);
	return dir;
}

describe("verify-release-pack rack smoke", () => {
	it("declares every rack entry in the required tarball files", () => {
		expect(RACK_ENTRIES).toEqual(["dist/rack/rack.js", "dist/rack/member-tasks-worker.js"]);
		for (const entry of RACK_ENTRIES) expect(REQUIRED_TARBALL_FILES).toContain(entry);
	});

	it("passes when every rack entry and its dependency chain are present", () => {
		const dir = makeDistFixture();
		const closure = discoverRackDependencyClosure(dir, RACK_ENTRIES);
		expect(closure.missing).toEqual([]);
		expect(closure.files).toContain("dist/rack/bounded-close.js");
		expect(() => verifyCompiledRack(dir)).not.toThrow();
	});

	it("fails when a rack entry is missing a runtime dependency", () => {
		const dir = makeDistFixture((root) => {
			rmSync(join(root, "dist", "rack", "bounded-close.js"));
		});
		expect(discoverRackDependencyClosure(dir, RACK_ENTRIES).missing).toEqual([
			"dist/rack/rack.js -> ./bounded-close.js",
		]);
		expect(() => verifyCompiledRack(dir)).toThrow(/bounded-close\.js/);
	});

	it("rejects a tarball file list that omits a discovered rack dependency", () => {
		const dir = makeDistFixture();
		const closure = discoverRackDependencyClosure(dir, RACK_ENTRIES);
		const packed = new Set([...REQUIRED_TARBALL_FILES, ...closure.files]);
		expect(() => validateTarballPaths(packed, dir)).not.toThrow();
		const omitted = new Set([...packed].filter((file) => file !== "dist/rack/bounded-close.js"));
		expect(() => validateTarballPaths(omitted, dir)).toThrow(/missing rack dependency files: dist\/rack\/bounded-close\.js/);
		const omittedWorker = new Set([...packed].filter((file) => file !== "dist/rack/helper.js"));
		writeFileSync(join(dir, "dist", "rack", "rack.js"), 'export { helper } from "./helper.js";\n', "utf8");
		writeFileSync(join(dir, "dist", "rack", "helper.js"), "export const helper = 1;\n", "utf8");
		expect(omittedWorker.has("dist/rack/helper.js")).toBe(false);
		// The closure is re-discovered: helper.js exists in the build but is absent from the packed manifest.
		expect(() => validateTarballPaths(omittedWorker, dir)).toThrow(/missing rack dependency files: dist\/rack\/helper\.js/);
		// Source files under `src/` must never leak into the dist-only release tarball.
		expect(() => validateTarballPaths(new Set([...packed, "src/index.ts"]), dir)).toThrow(/unexpected tarball files: src\/index\.ts/);
	});

	it("checks prompts before importing a rack entry that exits on import", () => {
		const dir = makeDistFixture((root) => {
			writeFileSync(join(root, "dist", "rack", "rack.js"), "process.exit(0);\n", "utf8");
			rmSync(join(root, "dist", "prompts", "worker.md"));
		});
		expect(() => verifyCompiledRack(dir)).toThrow(/missing dist\/prompts\/worker\.md/);
	});

	it("walks transitive relative imports of every rack entry", () => {
		const dir = makeDistFixture((root) => {
			writeFileSync(
				join(root, "dist", "rack", "rack.js"),
				'import { helper } from "./helper.js";\nexport const rackReady = helper;\n',
				"utf8",
			);
			writeFileSync(join(root, "dist", "rack", "helper.js"), 'export { missing } from "./missing.js";\n', "utf8");
			writeFileSync(
				join(root, "dist", "rack", "member-tasks-worker.js"),
				'import "./worker-dep.js";\nexport function runMemberTasksRequest() { return { text: "ok" }; }\n',
				"utf8",
			);
		});
		const missing = discoverRackDependencyClosure(dir, RACK_ENTRIES).missing;
		expect(missing).toContain("dist/rack/helper.js -> ./missing.js");
		expect(missing).toContain("dist/rack/member-tasks-worker.js -> ./worker-dep.js");
		expect(() => verifyCompiledRack(dir)).toThrow(/missing\.js/);
	});

	it("actually imports every rack entry instead of only syntax-checking it", () => {
		const dir = makeDistFixture((root) => {
			writeFileSync(
				join(root, "dist", "rack", "rack.js"),
				'export const rackReady = true;\nthrow new Error("rack entry failed to load");\n',
				"utf8",
			);
		});
		expect(discoverRackDependencyClosure(dir, RACK_ENTRIES).missing).toEqual([]);
		expect(() => verifyCompiledRack(dir)).toThrow(/rack entry failed to load/);
	});

	it("fails when a rack entry exits early without reaching the completion marker", () => {
		const dir = makeDistFixture((root) => {
			writeFileSync(join(root, "dist", "rack", "rack.js"), "process.exit(0);\n", "utf8");
		});
		expect(() => verifyCompiledRack(dir)).toThrow(/exited before completing all checks/);
	});
});
