import { execFileSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../..", import.meta.url));
const scriptPath = join(root, "scripts/e2e-tui.py");
// The production copy sources parsed by selfcheck plus the nightly workflow read by its artifact-path checks.
const repoFiles = [
	"src/tui/cost/render.ts",
	"src/tui/view/text.ts",
	".github/workflows/nightly.yml",
];
const created: string[] = [];

afterEach(() => {
	for (const dir of created.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

// `scripts/e2e-tui.py --selfcheck` parses the production TS sources instead of a build artifact or a
// hand-written fixture, so a stripped-down repo tree (the script, the two TS sources and the nightly
// workflow) is enough and mutating the copy is caught instead of staying falsely green.
function makeBareRepo(
	mutate: Record<string, (source: string) => string> = {},
): string {
	const dir = mkdtempSync(join(tmpdir(), "e2e-selfcheck-copy-"));
	created.push(dir);
	const scriptTarget = join(dir, "scripts/e2e-tui.py");
	mkdirSync(dirname(scriptTarget), { recursive: true });
	writeFileSync(scriptTarget, readFileSync(scriptPath, "utf8"));
	for (const rel of repoFiles) {
		const target = join(dir, rel);
		mkdirSync(dirname(target), { recursive: true });
		const source = readFileSync(join(root, rel), "utf8");
		writeFileSync(target, mutate[rel] ? mutate[rel](source) : source);
	}
	return dir;
}

function runSelfcheck(dir: string): { status: number; output: string } {
	try {
		const output = execFileSync(
			"python3",
			["-B", join(dir, "scripts/e2e-tui.py"), "--selfcheck"],
			{
				encoding: "utf8",
				timeout: 20_000,
				env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
			},
		);
		return { status: 0, output };
	} catch (error) {
		const failed = error as {
			status?: number;
			stdout?: string;
			stderr?: string;
		};
		return {
			status: failed.status ?? 1,
			output: `${failed.stdout ?? ""}${failed.stderr ?? ""}`,
		};
	}
}

describe("e2e-tui.py selfcheck production copy", () => {
	it("passes offline from the script and the parsed production sources", () => {
		const result = runSelfcheck(makeBareRepo());
		expect(result.status).toBe(0);
		expect(result.output).toContain(
			"the cost view title row is derived from production and matches the runtime regex",
		);
		expect(result.output).toContain(
			"the view panel thinking indicator copy is derived from production in both languages",
		);
		expect(result.output).toMatch(/70\/70 checks passed/);
	});

	it("catches cost view title drift that breaks the runtime matcher", () => {
		const dir = makeBareRepo({
			"src/tui/cost/render.ts": (source) =>
				source.replace('" Steward Cost & Efficiency "', '" Steward Spending "'),
		});
		const result = runSelfcheck(dir);
		expect(result.status).not.toBe(0);
		expect(result.output).toContain(
			"FAIL  the cost view title row is derived from production and matches the runtime regex",
		);
	});

	it("catches a missing thinking indicator entry in the production text table", () => {
		const dir = makeBareRepo({
			"src/tui/view/text.ts": (source) =>
				source.replace(
					'thinkingHint: { en: "thinking…", zh: "\u6b63\u5728\u601d\u8003…" },',
					"",
				),
		});
		const result = runSelfcheck(dir);
		expect(result.status).not.toBe(0);
		expect(result.output).toContain(
			"FAIL  the view panel thinking indicator copy is derived from production in both languages",
		);
	});

	it("no longer ships the stale hand-written cost/view fixtures", () => {
		const script = readFileSync(scriptPath, "utf8");
		expect(script).not.toContain("Steward Cost & Token Analysis");
		expect(script).not.toContain("Steward \u6210\u672c\u4e0e Token \u8ffd\u8e2a\u5206\u6790");
		expect(script).not.toContain(
			'en_view = "● boss · thinking… · esc interrupt"',
		);
	});
});
