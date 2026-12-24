/**
 * Regression pin for the inject probe's v3 contract and the doc strings that drifted alongside it.
 *
 * scripts/inject-probe.mjs used to tell the model to call the retired v1 `finish_task` tool (v3 settles with
 * `finish_wf`), while the root AGENTS.md duplicated the retired tool name and src/AGENTS.md still advertised
 * the retired on-demand staffing guides and omitted the src/docs/ and src/i18n/ directories. Pin the probe's
 * live markers and the doc corrections so none of them can drift back.
 */
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../..", import.meta.url));
const read = (file: string) => readFileSync(join(root, file), "utf8");
const probePath = join(root, "scripts/inject-probe.mjs");
const RETIRED_V1_TASK_TOOLS = /\b(create_task|update_task|rework_task|finish_task|get_task)\b/;

/**
 * Run the probe offline against a fake `pi` on PATH that records the given `context_with_system` observation
 * lines into the probe's own log (the wrapper extension embeds the log path, so the shim can read it).
 * Returns the combined stdout, or the error's stdout when the probe exits non-zero.
 */
function runProbeWithObservation(lines: string): { ok: boolean; stdout: string } {
	const binDir = mkdtempSync(join(tmpdir(), "steward-inject-fake-pi-"));
	try {
		const fake = join(binDir, "fake-pi.mjs");
		writeFileSync(
			fake,
			`import { appendFileSync, readFileSync } from "node:fs";
const args = process.argv.slice(2);
const extIdx = args.indexOf("-e");
if (extIdx >= 0) {
	const src = readFileSync(args[extIdx + 1] + "/index.ts", "utf8");
	const match = /appendFileSync\\(("[^"]*")/.exec(src);
	if (match) appendFileSync(JSON.parse(match[1]), ${JSON.stringify(lines)});
}
`,
			"utf8",
		);
		const shim = join(binDir, "pi");
		writeFileSync(shim, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fake)} "$@"\n`, "utf8");
		chmodSync(shim, 0o755);
		try {
			const stdout = execFileSync(process.execPath, [probePath], {
				cwd: root,
				encoding: "utf8",
				timeout: 60_000,
				env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}` },
			});
			return { ok: true, stdout };
		} catch (error) {
			const e = error as { status?: number; stdout?: string };
			return { ok: false, stdout: String(e.stdout ?? "") };
		}
	} finally {
		rmSync(binDir, { recursive: true, force: true });
	}
}

describe("inject-probe v3 contract", () => {
	const probe = read("scripts/inject-probe.mjs");

	it("drops the retired v1 task tools and settles with finish_wf after create_wf boss", () => {
		expect(probe).not.toMatch(RETIRED_V1_TASK_TOOLS);
		expect(probe).toContain("call create_wf with target boss to open the root workflow, then call finish_wf to wrap up");
	});

	it("observes the live state-block markers on context_with_system and drops the dead sniff.ts writer", () => {
		expect(probe).toContain('pi.on("context_with_system"');
		expect(probe).toContain("STEWARD (ACTIVE|WRAPPING UP)");
		expect(probe).toContain("at most one block per request");
		expect(probe).toContain("at least one status block was observed");
		// The old total <= requests * 2 + 2 bound was implied by "at most one per request" and let a zero-block run slip through.
		expect(probe).not.toContain("2 + 2");
		expect(probe).not.toContain("sniff.ts");
	});

	it("fails when no status block is ever observed", () => {
		const empty = runProbeWithObservation("ctx#1 msgs=2 blocks=0\nctx#2 msgs=2 blocks=0\nctx#3 msgs=2 blocks=0\n");
		expect(empty.ok).toBe(false);
		expect(empty.stdout).toContain("FAIL  at least one status block was observed");
		expect(empty.stdout).toContain("1 check(s) failed");
	});

	it("passes when each request carries at most one observed status block", () => {
		const ok = runProbeWithObservation("ctx#1 msgs=2 blocks=1\nctx#2 msgs=2 blocks=1\nctx#3 msgs=2 blocks=1\n");
		expect(ok.ok).toBe(true);
		expect(ok.stdout).toContain("all checks passed");
		expect(ok.stdout).not.toMatch(/^FAIL\b/m);
	});
});

describe("root and src AGENTS.md stale-reference pins", () => {
	it("neither AGENTS.md nor src/AGENTS.md keeps a retired v1 task tool", () => {
		for (const file of ["AGENTS.md", "src/AGENTS.md"]) {
			expect(read(file), `${file} still references a retired v1 task tool`).not.toMatch(RETIRED_V1_TASK_TOOLS);
		}
	});

	it("src/AGENTS.md drops the retired staffing guides and indexes every src/ subdirectory", () => {
		const agents = read("src/AGENTS.md");
		expect(agents).not.toContain("staffing guides");
		const dirs = readdirSync(join(root, "src"), { withFileTypes: true })
			.filter((entry) => entry.isDirectory())
			.map((entry) => entry.name)
			.sort();
		expect(dirs.length).toBeGreaterThan(0);
		for (const dir of dirs) {
			expect(agents, `src/AGENTS.md must index src/${dir}/`).toContain(`[${dir}/]`);
		}
	});
});
