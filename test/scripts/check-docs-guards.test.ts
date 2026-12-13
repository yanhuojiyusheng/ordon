import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
	MEMBER_ROLES,
	blankCommentsAndStrings,
	countItRegistrations,
	docToolsOfRow,
	parseRoleTools,
	roleRowOf,
	teamStatePathHits,
	toolSetDiff,
} from "../../scripts/check-docs-lib.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const read = (file: string) => readFileSync(join(root, file), "utf8");

describe("check:docs guards are fail-closed", () => {
	it("the case counter ignores commented-out it(...) as well as skip/todo variants", () => {
		const fixture = [
			'it("a", fn);',
			'it.each([1])("b", fn);',
			'it.skip("c", fn);',
			'it.skipIf(true)("d", fn);',
			'it.todo("e");',
			'/* it("ghost", fn); */',
			'/*\n\tit("ghost-2", fn);\n*/',
			'// it("ghost-3", fn);',
			'const label = "it( with a // slash and /* star */ inside a string";',
			'const url = "https://example.invalid/a";',
		].join("\n");
		expect(countItRegistrations(fixture), "only the two runnable registrations may count").toBe(2);
		expect(blankCommentsAndStrings(fixture).includes("ghost"), "comments must be removed before counting").toBe(false);
		expect(blankCommentsAndStrings(fixture).includes("https://"), "a // inside a string is not a comment").toBe(false);
	});

	it("it( written inside a string or template literal is blanked, and a real case keeps counting", () => {
		// Failure-first: each literal below held a fake registration on its own line under the old comment-only stripper.
		const inTemplate = ["const tpl = `x", 'it("ghost-template", fn)', "y", "`;"].join("\n");
		const inString = 'const text = "escaped \\nit( ghost )";';
		const inComment = '/*\nit("ghost-block", fn)\n*/';
		const real = 'it("real", fn);';
		expect(countItRegistrations(inTemplate), "a template literal's lines are not registrations").toBe(0);
		expect(countItRegistrations(inString), "a string literal's `it(` is not a registration").toBe(0);
		expect(countItRegistrations(inComment), "a block comment's `it(` is not a registration").toBe(0);
		expect(countItRegistrations(`${inTemplate}\n${real}`), "a real case after a template still counts").toBe(1);
		expect(countItRegistrations(`${inString}\n${real}`), "a real case after a string still counts").toBe(1);
		// A `${...}` interpolation is code again: its strings are blanked, its line breaks survive, and the template
		// resumes after the closing brace instead of swallowing the rest of the file.
		const interpolated = [
			"const tpl = `head",
			'${ "it( ghost-interp )" }',
			'it("ghost-in-template", fn)',
			"tail`;",
			real,
		].join("\n");
		expect(countItRegistrations(interpolated), "interpolation strings must not leak a registration").toBe(1);
		expect(countItRegistrations("const n = `${1} ${2} ok `${`x`} it(`;"), "nested templates stay balanced").toBe(0);
	});

	it("regex literals are their own context: quoted characters inside them never swallow a real case", () => {
		// Failure-first: without a regex frame the `"` inside `/^(?!["'])/` opened a string that blanked the rest of the
		// file, so a real `it(...)` below it counted 0 (this fixture mirrors test/rack/strip-types-import-graph.test.ts).
		const quoted = ['const matcher = /^(?!["\'])(?:[^"\']*)from/gm;', 'it("real", fn);'].join("\n");
		expect(countItRegistrations(quoted), "the quote inside a regex must not blank a following real case").toBe(1);
		// A character class holding quotes is still regex, not a string.
		const cls = ['const cls = /["\']/;', 'it("real", fn);'].join("\n");
		expect(countItRegistrations(cls), "a [\"'] character class stays inside the regex").toBe(1);
		// Division must not be mistaken for a regex (that would blank everything up to the next `/`).
		const division = ['const ratio = total / count;', 'it("real", fn);'].join("\n");
		expect(countItRegistrations(division), "a division must not open a regex frame").toBe(1);
		// After an operand the slash is still division, including a call result.
		expect(countItRegistrations(['const half = f(x) / 2;', 'it("real", fn);'].join("\n"))).toBe(1);
		// Only a regex at expression position opens the frame: `return /re/` and a line-start regex both count as regex.
		expect(countItRegistrations(['return /"x"/;', 'it("real", fn);'].join("\n"))).toBe(1);
		// The mask no longer drifts with the parity of quotes: the same source below counts 2 both before and after a
		// regex, which was impossible while a lone quote in the regex swallowed half the file.
		const both = ['const a = /["\']/g;', 'it("one", fn);', 'const b = /[\'"]/g;', 'it("two", fn);'].join("\n");
		expect(countItRegistrations(both)).toBe(2);
	});

	it("a commented-out it plus a renamed real case cannot net out to the same measured total", () => {
		// The old counter counted the commented `it(` (+1) exactly as much as the real one, so the pair below stayed
		// at the measured total; the stripped counter must only see the renamed (non-`it`) registration.
		const before = 'it("real", fn);\n/*\n it("ghost", fn);\n*/';
		const after = 'test("real", fn);\n/*\n it("ghost", fn);\n*/';
		expect(countItRegistrations(before)).toBe(1);
		expect(countItRegistrations(after), "renaming a case while adding a commented ghost must drop the count").toBe(0);
	});

	it("ROLE_TOOLS parses exactly the four member roles, and a missing role row fails the exact-set gate", () => {
		const protocol = read("src/rack/rack-protocol.ts");
		const roles = parseRoleTools(protocol);
		expect([...roles.keys()].sort(), "the canonical four member roles must all be present").toEqual([...MEMBER_ROLES].sort());
		// Mutation proof: deleting one role row must leave the parsed set short, which the script compares for equality.
		const withoutWorker = protocol
			.split("\n")
			.filter((line) => !line.trim().startsWith("worker: ["))
			.join("\n");
		expect([...parseRoleTools(withoutWorker).keys()].sort(), "a deleted role row must shrink the parsed role set").toEqual(
			[...MEMBER_ROLES].filter((role) => role !== "worker").sort(),
		);
		for (const [role, tools] of roles) {
			expect(tools.has("get_task") && tools.has("plan"), `ROLE_TOOLS.${role} must keep get_task/plan`).toBe(true);
		}
	});

	it("the README/DESIGN role rows exactly match ROLE_TOOLS in both directions", () => {
		const roles = parseRoleTools(read("src/rack/rack-protocol.ts"));
		for (const file of ["README.md", "docs/DESIGN.md"]) {
			const doc = read(file);
			for (const [role, tools] of roles) {
				const row = roleRowOf(doc, role);
				expect(row, `${file} must keep the ${role} role row`).not.toBe("");
				const diff = toolSetDiff(tools, docToolsOfRow(row));
				expect(diff, `${file}'s ${role} row must match ROLE_TOOLS exactly`).toEqual({ missing: [], extra: [] });
			}
			// Mutation proof: dropping a tool from the cell or the whole row must be visible to the diff gate.
			const workerRow = roleRowOf(doc, "worker");
			const trimmed = workerRow.split("|").map((cell, index) => (index === 2 ? " get_task/plan " : cell)).join("|");
			const trimmedDiff = toolSetDiff(roles.get("worker") ?? new Set(), docToolsOfRow(trimmed));
			expect(trimmedDiff.missing.length, "removing tools from the doc cell must be reported as missing").toBeGreaterThan(0);
			expect(roleRowOf(doc, "auditor"), "a role with no row must be detectable as empty").toBe("");
		}
	});

	it("the team-state path guard accepts team-scoped paths and flags project-root state, including module docs", () => {
		for (const line of [
			"persists them to `.pi/steward/teams/<name>/logs/timeline.jsonl`",
			"the default team keeps `.pi/steward/teams/default/approval.json`",
			"the global crash log `~/.pi/steward/logs/crash.log` and the `.pi/steward/agents/boss.md` fallback stay legal",
		]) {
			expect(teamStatePathHits(line), `a team-scoped or exempt path must pass: ${line}`).toEqual([]);
		}
		for (const [line, expected] of [
			["writes `.pi/steward/members/<dir>/status.json`", "1: .pi/steward/members"],
			["persists `.pi/steward/logs/timeline.jsonl`", "1: .pi/steward/logs"],
			["manages `.pi/steward/approval.json`", "1: .pi/steward/approval.json"],
			["stores `.pi/steward/tasks.json`", "1: .pi/steward/tasks.json"],
			["reads `.pi/steward/team.json`", "1: .pi/steward/team.json"],
			["archives under `.pi/steward/tasks/t-20261213-abc/`", "1: .pi/steward/tasks/t-20261213-abc/"],
			["archive root `.pi/steward/tasks/`", "1: .pi/steward/tasks/"],
			["invalid id `.pi/steward/tasks/../escape`", "1: .pi/steward/tasks/../escape"],
			["draft `.pi/steward/plan.draft.md`", "1: .pi/steward/plan.draft.md"],
			["handoff `.pi/steward/assigned-tasks.json`", "1: .pi/steward/assigned-tasks.json"],
			["crash ~/.pi/steward/logs/crash.log and board `.pi/steward/boards/dept.md`", "1: .pi/steward/boards"],
			["a sampled path `.pi/steward/members/<dir>/status.json`", "1: .pi/steward/members"],
			[
				"see such as `.pi/steward/members/<dir>/` and invalid `.pi/steward/boards/dept.md`",
				"1: .pi/steward/boards",
			],
			["inline code `.pi/steward/members/<dir>/`", "1: .pi/steward/members"],
			["double backticks without a marker ``.pi/steward/agents/<name>.md``", "1: .pi/steward/agents"],
			[
				"/steward init writes `.pi/steward/agents/boss.md` (editable)",
				"1: .pi/steward/agents",
			],
		] as Array<[string, string]>) {
			expect(teamStatePathHits(line), `project-root team state must fail: ${line}`).toEqual([expected]);
		}
		// Only inline code immediately introduced by an example marker is illustrative; unmarked and bare paths above still fail.
		for (const line of [
			"For example, ``.pi/steward/members/<dir>/...``",
			"paths such as `.pi/steward/agents/<name>.md` stay illustrative",
			"for instance: `.pi/steward/boards/dept.md`",
			"put temp files under `.pi/steward/tmp/` (never repo or `.pi/steward/` root)",
		]) {
			expect(teamStatePathHits(line), `inline-code example paths must pass: ${line}`).toEqual([]);
		}
		// Line numbers are reported so a failing module-doc gate points at the stale sentence.
		expect(teamStatePathHits("ok\n`.pi/steward/members/<dir>`\nok"), "line numbering must survive blank lines").toEqual([
			"2: .pi/steward/members",
		]);
	});

	it("the real check:docs team-state gate scans the root AGENTS.md and reports an injected stale copy", () => {
		const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
		delete cleanEnv.PI_CHECK_DOCS_EXTRA_AGENTS_FILE;
		const run = (env: NodeJS.ProcessEnv = cleanEnv) => {
			try {
				execFileSync(process.execPath, [join(root, "scripts/check-docs.mjs")], { cwd: root, encoding: "utf8", stdio: "pipe", env });
				return { ok: true, output: "" };
			} catch (error) {
				const failed = error as Error & { stdout?: string; stderr?: string };
				return { ok: false, output: `${failed.stdout ?? ""}${failed.stderr ?? ""}` };
			}
		};
		// Baseline first: a failing probe below must be this guard's finding, not pre-existing drift in the checkout.
		expect(run().ok, "check:docs must be green before the root-AGENTS probe").toBe(true);
		const sandbox = mkdtempSync(join(tmpdir(), "pi-agents-root-"));
		try {
			// A temporary copy of the real root AGENTS.md plus one stale sentence: no fixed probe path enters the checkout.
			const probe = join(sandbox, "AGENTS.md");
			writeFileSync(probe, `${read("AGENTS.md")}\n- stale addendum lives at \`.pi/steward/agents/<name>.md\`\n`);
			const failed = run({ ...cleanEnv, PI_CHECK_DOCS_EXTRA_AGENTS_FILE: probe });
			expect(failed.ok, "the root-AGENTS module-doc scope must reject a stale project-root addendum").toBe(false);
			expect(failed.output, "the failure must name the Team state gate").toContain("Team state");
			expect(failed.output, "the failure must point at the injected temporary copy").toContain(probe);
		} finally {
			rmSync(sandbox, { recursive: true, force: true });
		}
	});

	it("the real check:docs prompt scan catches Chinese nested inside a template literal", () => {
		const run = () => {
			try {
				execFileSync(process.execPath, [join(root, "scripts/check-docs.mjs")], { cwd: root, encoding: "utf8", stdio: "pipe" });
				return { ok: true, output: "" };
			} catch (error) {
				const failed = error as Error & { stdout?: string; stderr?: string };
				return { ok: false, output: `${failed.stdout ?? ""}${failed.stderr ?? ""}` };
			}
		};
		// Baseline first: the gate is green before the probe, so a failing probe is this scanner's finding, not pre-existing drift.
		expect(run().ok, "check:docs must be green before the nested-template probe").toBe(true);
		const probe = join(root, "src/prompts", "__nested-scan-probe.ts");
		// Build the Chinese at runtime so this test source carries no CJK of its own; the old scanner stopped at the first
		// backtick and treated the inner template as code, so it never looked at this literal at all.
		const chinese = String.fromCharCode(0x4e2d, 0x6587);
		writeFileSync(probe, `const nested = \`outer \${\`${chinese}\`} tail\`;\n`);
		try {
			const failed = run();
			expect(failed.ok, "the prompt gate must reject Chinese inside a nested template").toBe(false);
			expect(failed.output, "the failure must name the nested literal, not an unrelated check").toContain("Chinese inside prompt literals");
			expect(failed.output, "the failure must point at the probe file").toContain("__nested-scan-probe.ts");
		} finally {
			rmSync(probe, { force: true });
		}
	});
});
