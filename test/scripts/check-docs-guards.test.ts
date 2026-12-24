import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
	MEMBER_ROLES,
	blankCommentsAndStrings,
	codeComments,
	countCheckRegistrations,
	countItRegistrations,
	docToolsOfRow,
	itRegistrationModifiers,
	parseRoleTools,
	pythonCodeComments,
	registrationTitles,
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
		expect(
			countItRegistrations(fixture),
			"only the two runnable registrations may count",
		).toBe(2);
		expect(
			blankCommentsAndStrings(fixture).includes("ghost"),
			"comments must be removed before counting",
		).toBe(false);
		expect(
			blankCommentsAndStrings(fixture).includes("https://"),
			"a // inside a string is not a comment",
		).toBe(false);
	});

	it("it( written inside a string or template literal is blanked, and a real case keeps counting", () => {
		// Failure-first: each literal below held a fake registration on its own line under the old comment-only stripper.
		const inTemplate = [
			"const tpl = `x",
			'it("ghost-template", fn)',
			"y",
			"`;",
		].join("\n");
		const inString = 'const text = "escaped \\nit( ghost )";';
		const inComment = '/*\nit("ghost-block", fn)\n*/';
		const real = 'it("real", fn);';
		expect(
			countItRegistrations(inTemplate),
			"a template literal's lines are not registrations",
		).toBe(0);
		expect(
			countItRegistrations(inString),
			"a string literal's `it(` is not a registration",
		).toBe(0);
		expect(
			countItRegistrations(inComment),
			"a block comment's `it(` is not a registration",
		).toBe(0);
		expect(
			countItRegistrations(`${inTemplate}\n${real}`),
			"a real case after a template still counts",
		).toBe(1);
		expect(
			countItRegistrations(`${inString}\n${real}`),
			"a real case after a string still counts",
		).toBe(1);
		// A `${...}` interpolation is code again: its strings are blanked, its line breaks survive, and the template
		// resumes after the closing brace instead of swallowing the rest of the file.
		const interpolated = [
			"const tpl = `head",
			'${ "it( ghost-interp )" }',
			'it("ghost-in-template", fn)',
			"tail`;",
			real,
		].join("\n");
		expect(
			countItRegistrations(interpolated),
			"interpolation strings must not leak a registration",
		).toBe(1);
		// The whole-file scan now looks past the line start, so the fixture must be a *balanced* nested template: an
		// unbalanced literal (`` `${`x`} it( ``) is not valid TypeScript and would legitimately surface its raw `it(`.
		expect(
			countItRegistrations("const n = `a ${`b it( c`} d`;"),
			"nested templates stay balanced",
		).toBe(0);
	});

	it("conditional and chained modifiers stay visible to the counter and the single-track gate", () => {
		// Failure-first: a line-start scan saw neither form, so the counter returned 0 and the gate reported no modifiers
		// (an `it.only` behind an `if` or after `.each(...)` therefore hid from both the baseline and the single-track gate).
		const conditional = 'if (process.env.STRICT) it.only("guarded", fn);';
		expect(
			countItRegistrations(conditional),
			"a branch-registered it.only is not an active case",
		).toBe(0);
		expect(
			itRegistrationModifiers(conditional),
			"the gate must still see the only modifier",
		).toEqual(["only"]);

		const chained = [
			'it.each([[1], [2]]).only("row %s", fn);',
			'it.only.each([[1]])("%s", fn);',
			'it.each([1]).skip("parked", fn);',
		].join("\n");
		expect(
			countItRegistrations(chained),
			"modifiers chained before or after .each(...) suppress the case",
		).toBe(0);
		expect(
			itRegistrationModifiers(chained),
			"chained modifiers must be reported",
		).toEqual(["each", "only", "skip"]);

		const active = [
			'it.concurrent("c1", fn);',
			'it.runIf(true)("c2", fn);',
			'it.sequential("c3", fn);',
			'it.each([1])("c4", fn);',
		].join("\n");
		expect(
			countItRegistrations(active),
			"concurrent/sequential/runIf are legal active forms, not violations",
		).toBe(4);
		expect(
			itRegistrationModifiers(active),
			"their modifiers are known-active, not unknown",
		).toEqual(["concurrent", "each", "runIf", "sequential"]);

		expect(
			countItRegistrations('const re = /it\\(/; it("real", fn);'),
			"a regex body is not a registration",
		).toBe(1);
		expect(
			countItRegistrations('cases.map((it) => it); it("real", fn);'),
			"a bare parameter named it is not a registration",
		).toBe(1);
	});

	it("regex literals are their own context: quoted characters inside them never swallow a real case", () => {
		// Failure-first: without a regex frame the `"` inside `/^(?!["'])/` opened a string that blanked the rest of the
		// file, so a real `it(...)` below it counted 0 (this fixture mirrors test/rack/strip-types-import-graph.test.ts).
		const quoted = [
			"const matcher = /^(?![\"'])(?:[^\"']*)from/gm;",
			'it("real", fn);',
		].join("\n");
		expect(
			countItRegistrations(quoted),
			"the quote inside a regex must not blank a following real case",
		).toBe(1);
		// A character class holding quotes is still regex, not a string.
		const cls = ["const cls = /[\"']/;", 'it("real", fn);'].join("\n");
		expect(
			countItRegistrations(cls),
			"a [\"'] character class stays inside the regex",
		).toBe(1);
		// Division must not be mistaken for a regex (that would blank everything up to the next `/`).
		const division = ["const ratio = total / count;", 'it("real", fn);'].join(
			"\n",
		);
		expect(
			countItRegistrations(division),
			"a division must not open a regex frame",
		).toBe(1);
		// After an operand the slash is still division, including a call result.
		expect(
			countItRegistrations(
				["const half = f(x) / 2;", 'it("real", fn);'].join("\n"),
			),
		).toBe(1);
		// Only a regex at expression position opens the frame: `return /re/` and a line-start regex both count as regex.
		expect(
			countItRegistrations(['return /"x"/;', 'it("real", fn);'].join("\n")),
		).toBe(1);
		// The mask no longer drifts with the parity of quotes: the same source below counts 2 both before and after a
		// regex, which was impossible while a lone quote in the regex swallowed half the file.
		const both = [
			"const a = /[\"']/g;",
			'it("one", fn);',
			"const b = /['\"]/g;",
			'it("two", fn);',
		].join("\n");
		expect(countItRegistrations(both)).toBe(2);
	});

	it("only a bare it(...) chain counts: member calls, regex bodies and regex arguments never fabricate a registration", () => {
		// Failure-first (against the token scanner this replaces): an object member `foo.it(...)` counted +1 and a regex
		// body `/a it (/` counted +1, so either could offset a deleted case; and `it.each(/[)]/).only(...)` truncated at the
		// `)` inside the regex, hiding the `only` modifier from the single-track gate.
		const member = [
			'foo.it("member", fn);',
			"const api = { it: (name: string, fn: () => void) => {} };",
			'it("real", fn);',
		].join("\n");
		expect(
			countItRegistrations(member),
			"an object member named it is not a registration",
		).toBe(1);
		expect(
			itRegistrationModifiers(member),
			"a member call carries no modifier for the gate",
		).toEqual([]);
		const regexBody = [
			"const re = /a it (/;",
			"const g = /it(/;",
			'it("real", fn);',
		].join("\n");
		expect(
			countItRegistrations(regexBody),
			"a regex body is not a registration",
		).toBe(1);
		expect(
			itRegistrationModifiers(regexBody),
			"a regex body must not be read as a case or a modifier",
		).toEqual([]);
		const regexArg = 'it.each(/[)]/).only("x", fn);';
		expect(
			countItRegistrations(regexArg),
			"the modifier after a regex argument still suppresses the case",
		).toBe(0);
		expect(
			itRegistrationModifiers(regexArg),
			"the gate must see only through the regex argument",
		).toEqual(["each", "only"]);
		expect(
			countItRegistrations('it.each(/[)]/)("x", fn);'),
			"a plain regex argument keeps the case active",
		).toBe(1);
	});

	it("exclusive and expected-failure registrations never count, and their modifiers are reported for rejection", () => {
		// Failure-first: the earlier counter only excluded skip/todo, so `it.only` (+1) and `it.fails` (+1) inflated the
		// gate-table baseline exactly like a real case — an exclusive case suppresses its siblings and `it.fails` pins a
		// known-broken case, so neither may be measured as runnable coverage.
		const fixture = [
			'it("plain", fn);',
			'it.each([1])("each", fn);',
			'it.only("exclusive", fn);',
			'it.fails("known-broken", fn);',
			'it.skip("skipped", fn);',
			'it.skipIf(true)("conditional", fn);',
			'it.todo("pending");',
		].join("\n");
		expect(
			countItRegistrations(fixture),
			"only the plain and it.each registrations are active",
		).toBe(2);
		expect(itRegistrationModifiers(fixture)).toEqual([
			"each",
			"fails",
			"only",
			"skip",
			"skipIf",
			"todo",
		]);
		expect(
			itRegistrationModifiers('it("plain", fn);'),
			"a plain registration carries no modifier",
		).toEqual([]);
		// A commented or quoted modifier is not a registration either.
		expect(
			itRegistrationModifiers(
				'// it.only("ghost", fn);\nconst s = "it.fails(ghost)";',
			),
		).toEqual([]);
	});

	it("check:docs registrations are counted through the blanking scanner, not a bare regex", () => {
		// Failure-first: the gate table counted `check(` with `/^check(/gm` on the raw script text, so a commented-out
		// assertion or a quoted one inflated the measured count without ever executing.
		const fixture = [
			'check("real", fn);',
			'// check("commented-ghost", fn);',
			'/*\ncheck("block-ghost", fn);\n*/',
			'const note = "check( quoted ghost )";',
			"const tpl = `x",
			'check("template ghost", fn)',
			"y`;",
			'check("real-two", fn);',
		].join("\n");
		expect(
			countCheckRegistrations(fixture),
			"only the two statement-level check(...) calls count",
		).toBe(2);
		expect(
			countCheckRegistrations(read("scripts/check-docs.mjs")),
			"the real script registers a positive count",
		).toBeGreaterThan(40);
	});

	it("a commented-out it plus a renamed real case cannot net out to the same measured total", () => {
		// The old counter counted the commented `it(` (+1) exactly as much as the real one, so the pair below stayed
		// at the measured total; the stripped counter must only see the renamed (non-`it`) registration.
		const before = 'it("real", fn);\n/*\n it("ghost", fn);\n*/';
		const after = 'spec("real", fn);\n/*\n it("ghost", fn);\n*/';
		expect(countItRegistrations(before)).toBe(1);
		expect(
			countItRegistrations(after),
			"renaming a case while adding a commented ghost must drop the count",
		).toBe(0);
	});

	it("Vitest test() alias counts as an active registration like it()", () => {
		const fixture = [
			'it("a", fn);',
			'test("b", fn);',
			'test.each([1])("c", fn);',
			'test.skip("d", fn);',
		].join("\n");
		expect(
			countItRegistrations(fixture),
			"both it() and test() aliases must count as active cases",
		).toBe(3);
		expect(
			itRegistrationModifiers(fixture),
			"test.skip must still be reported as an inactive modifier",
		).toEqual(["each", "skip"]);
	});

	it("codeComments sees real comments after regex literals containing quotes and ignores quoted comment markers", () => {
		const cjk = String.fromCharCode(0x4e2d, 0x6587);
		const fixture = [
			`const re = /['"]/g; // ${cjk}`,
			`const text = "// ${cjk}";`,
			`/* ${cjk} */`,
			`const hash = 1; # ${cjk}`,
		].join("\n");
		const comments = codeComments(fixture, { hash: true });
		expect(
			comments.map((comment) => comment.line),
			"a regex-quoted comment, block comment and hash comment are the only real comments",
		).toEqual([1, 3, 4]);
		expect(
			comments.every((comment) => comment.text.includes(cjk)),
			"every collected comment keeps its body for CJK detection",
		).toBe(true);
	});

	it("codeComments handles postfix ++/-- and control-statement headers before regex literals", () => {
		const cjk = String.fromCharCode(0x4e2d, 0x6587);
		const fixture = [
			`const a = x++ / 2; // ${cjk}-postfix-inc`,
			`const b = x-- / 2; // ${cjk}-postfix-dec`,
			`if (ok) /['"]/.test(s); // ${cjk}-if-regex`,
			`while (ok) /['"]/.test(s); // ${cjk}-while-regex`,
			`const c = f(x) / 2; // ${cjk}-division`,
		].join("\n");
		const comments = codeComments(fixture);
		expect(
			comments.map((comment) => comment.line),
			"postfix division and control-header regex forms must all preserve their trailing comments",
		).toEqual([1, 2, 3, 4, 5]);
		expect(
			comments.every((comment) => comment.text.includes(cjk)),
			"each trailing comment keeps its CJK body for the comment gate",
		).toBe(true);
	});

	it("pythonCodeComments scans only # line comments and ignores JS regex and // behavior", () => {
		const cjk = String.fromCharCode(0x4e2d, 0x6587);
		const fixture = [
			`def f(a, /, b): # ${cjk}-def`,
			`x = a // b # ${cjk}-floordiv`,
			`x = a // 1`,
			`s = "# ${cjk}-string"`,
			`t = """# ${cjk}-triple-double"""`,
			`u = '''# ${cjk}-triple-single'''`,
			`v = 'a # ${cjk}' + "b # ${cjk}"`,
		].join("\n");
		const comments = codeComments(fixture, { language: "python" });
		expect(
			comments.map((comment) => comment.line),
			"only the two real Python # comments are reported",
		).toEqual([1, 2]);
		expect(
			comments.every((comment) => comment.text.includes(cjk)),
			"Python comments keep their CJK body for the comment gate",
		).toBe(true);
		expect(
			pythonCodeComments(fixture),
			"the direct Python scanner matches the language-selected path",
		).toEqual(comments);
	});

	it("registrationTitles extracts curried, template, concatenated and parenthesized titles", () => {
		const cjk = String.fromCharCode(0x4e2d, 0x6587);
		const templateTitle = "it(`" + cjk + "${x}`, fn);";
		const concatTitle = 'it("' + cjk + '" + x, fn);';
		const parenTitle = 'it(("' + cjk + '"), fn);';
		const fixture = [
			`it.each([1])("${cjk}-each", fn);`,
			`describe.each([[1]])("${cjk}-describe", fn);`,
			`test("${cjk}-test", fn);`,
			templateTitle,
			concatTitle,
			parenTitle,
			`it("plain", fn);`,
		].join("\n");
		const titles = registrationTitles(fixture);
		expect(titles, `all registration titles should be extracted: ${JSON.stringify(titles)}`).toEqual([
			`${cjk}-each`,
			`${cjk}-describe`,
			`${cjk}-test`,
			cjk,
			cjk,
			cjk,
			"plain",
		]);
	});

	it("ROLE_TOOLS parses exactly the four member roles, and a missing role row fails the exact-set gate", () => {
		const protocol = read("src/rack/rack-protocol.ts");
		const roles = parseRoleTools(protocol);
		expect(
			[...roles.keys()].sort(),
			"the canonical four member roles must all be present",
		).toEqual([...MEMBER_ROLES].sort());
		// Mutation proof: deleting one role row must leave the parsed set short, which the script compares for equality.
		const withoutWorker = protocol
			.split("\n")
			.filter((line) => !line.trim().startsWith("worker: ["))
			.join("\n");
		expect(
			[...parseRoleTools(withoutWorker).keys()].sort(),
			"a deleted role row must shrink the parsed role set",
		).toEqual([...MEMBER_ROLES].filter((role) => role !== "worker").sort());
		for (const [role, tools] of roles) {
			expect(
				tools.has("get_wf") && tools.has("plan"),
				`ROLE_TOOLS.${role} must keep get_wf/plan`,
			).toBe(true);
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
				expect(
					diff,
					`${file}'s ${role} row must match ROLE_TOOLS exactly`,
				).toEqual({ missing: [], extra: [] });
			}
			// Mutation proof: dropping a tool from the cell or the whole row must be visible to the diff gate.
			const workerRow = roleRowOf(doc, "worker");
			const trimmed = workerRow
				.split("|")
				.map((cell, index) => (index === 2 ? " get_task/plan " : cell))
				.join("|");
			const trimmedDiff = toolSetDiff(
				roles.get("worker") ?? new Set(),
				docToolsOfRow(trimmed),
			);
			expect(
				trimmedDiff.missing.length,
				"removing tools from the doc cell must be reported as missing",
			).toBeGreaterThan(0);
			expect(
				roleRowOf(doc, "auditor"),
				"a role with no row must be detectable as empty",
			).toBe("");
		}
	});

	it("the team-state path guard accepts team-scoped paths and flags project-root state, including module docs", () => {
		for (const line of [
			"persists them to `.pi/steward/teams/<name>/logs/timeline.jsonl`",
			"the default team keeps `.pi/steward/teams/default/approval.json`",
			"the global crash log `~/.pi/steward/logs/crash.log` and the `.pi/steward/agents/boss.md` fallback stay legal",
			"persists them to `.pi/steward/teams/<name>/workflows.json`",
			"writes `.pi/steward/teams/<name>/verification/t-1.json`",
		]) {
			expect(
				teamStatePathHits(line),
				`a team-scoped or exempt path must pass: ${line}`,
			).toEqual([]);
		}
		for (const [line, expected] of [
			[
				"writes `.pi/steward/members/<dir>/status.json`",
				"1: .pi/steward/members",
			],
			["persists `.pi/steward/logs/timeline.jsonl`", "1: .pi/steward/logs"],
			["manages `.pi/steward/approval.json`", "1: .pi/steward/approval.json"],
			["stores `.pi/steward/tasks.json`", "1: .pi/steward/tasks.json"],
			["reads `.pi/steward/team.json`", "1: .pi/steward/team.json"],
			["persists `.pi/steward/workflows.json`", "1: .pi/steward/workflows.json"],
			[
				"writes `.pi/steward/verification/t-1.json`",
				"1: .pi/steward/verification",
			],
			[
				"archives under `.pi/steward/tasks/t-20261213-abc/`",
				"1: .pi/steward/tasks/t-20261213-abc/",
			],
			["archive root `.pi/steward/tasks/`", "1: .pi/steward/tasks/"],
			[
				"invalid id `.pi/steward/tasks/../escape`",
				"1: .pi/steward/tasks/../escape",
			],
			["draft `.pi/steward/plan.draft.md`", "1: .pi/steward/plan.draft.md"],
			[
				"writes `.pi/steward/member-profiles.json`",
				"1: .pi/steward/member-profiles.json",
			],
			["writes `.pi/steward/pause-state.json`", "1: .pi/steward/pause-state.json"],
			["writes `.pi/steward/boss-buffer.json`", "1: .pi/steward/boss-buffer.json"],
			["writes `.pi/steward/map.md`", "1: .pi/steward/map.md"],
			[
				"handoff `.pi/steward/assigned-tasks.json`",
				"1: .pi/steward/assigned-tasks.json",
			],
			[
				"crash ~/.pi/steward/logs/crash.log and board `.pi/steward/boards/dept.md`",
				"1: .pi/steward/boards",
			],
			[
				"a sampled path `.pi/steward/members/<dir>/status.json`",
				"1: .pi/steward/members",
			],
			[
				"see such as `.pi/steward/members/<dir>/` and invalid `.pi/steward/boards/dept.md`",
				"1: .pi/steward/boards",
			],
			["inline code `.pi/steward/members/<dir>/`", "1: .pi/steward/members"],
			[
				"double backticks without a marker ``.pi/steward/agents/<name>.md``",
				"1: .pi/steward/agents",
			],
			[
				"/steward init writes `.pi/steward/agents/boss.md` (editable)",
				"1: .pi/steward/agents",
			],
		] as Array<[string, string]>) {
			expect(
				teamStatePathHits(line),
				`project-root team state must fail: ${line}`,
			).toEqual([expected]);
		}
		// Only inline code immediately introduced by an example marker is illustrative; unmarked and bare paths above still fail.
		for (const line of [
			"For example, ``.pi/steward/members/<dir>/...``",
			"paths such as `.pi/steward/agents/<name>.md` stay illustrative",
			"for instance: `.pi/steward/boards/dept.md`",
			"put temp files under `.pi/steward/tmp/` (never repo or `.pi/steward/` root)",
		]) {
			expect(
				teamStatePathHits(line),
				`inline-code example paths must pass: ${line}`,
			).toEqual([]);
		}
		// Line numbers are reported so a failing module-doc gate points at the stale sentence.
		expect(
			teamStatePathHits("ok\n`.pi/steward/members/<dir>`\nok"),
			"line numbering must survive blank lines",
		).toEqual(["2: .pi/steward/members"]);
	});

	it("the real check:docs team-state gate scans the root AGENTS.md and reports an injected stale copy", () => {
		const cleanEnv: NodeJS.ProcessEnv = { ...process.env, PI_CHECK_DOCS_ONLY: "Team state:" };
		delete cleanEnv.PI_CHECK_DOCS_EXTRA_AGENTS_FILE;
		delete cleanEnv.PI_CHECK_DOCS_EXTRA_PROMPT_FILE;
		const run = (env: NodeJS.ProcessEnv = cleanEnv) => {
			try {
				execFileSync(process.execPath, [join(root, "scripts/check-docs.mjs")], {
					cwd: root,
					encoding: "utf8",
					stdio: "pipe",
					env,
				});
				return { ok: true, output: "" };
			} catch (error) {
				const failed = error as Error & { stdout?: string; stderr?: string };
				return {
					ok: false,
					output: `${failed.stdout ?? ""}${failed.stderr ?? ""}`,
				};
			}
		};
		// Baseline first: a failing probe below must be this guard's finding, not pre-existing drift in the checkout.
		expect(
			run().ok,
			"check:docs must be green before the root-AGENTS probe",
		).toBe(true);
		const sandbox = mkdtempSync(join(tmpdir(), "pi-agents-root-"));
		try {
			// A temporary copy of the real root AGENTS.md plus one stale sentence: no fixed probe path enters the checkout.
			const probe = join(sandbox, "AGENTS.md");
			writeFileSync(
				probe,
				`${read("AGENTS.md")}\n- stale addendum lives at \`.pi/steward/agents/<name>.md\`\n`,
			);
			const failed = run({
				...cleanEnv,
				PI_CHECK_DOCS_EXTRA_AGENTS_FILE: probe,
			});
			expect(
				failed.ok,
				"the root-AGENTS module-doc scope must reject a stale project-root addendum",
			).toBe(false);
			expect(
				failed.output,
				"the failure must name the Team state gate",
			).toContain("Team state");
			expect(
				failed.output,
				"the failure must point at the injected temporary copy",
			).toContain(probe);
		} finally {
			rmSync(sandbox, { recursive: true, force: true });
		}
	});

	it("the real check:docs prompt scan catches Chinese nested inside an outside-checkout template probe", () => {
		const cleanEnv: NodeJS.ProcessEnv = { ...process.env, PI_CHECK_DOCS_ONLY: "Prompts: src/prompts/*.md" };
		delete cleanEnv.PI_CHECK_DOCS_EXTRA_PROMPT_FILE;
		const run = (env: NodeJS.ProcessEnv = cleanEnv) => {
			try {
				execFileSync(process.execPath, [join(root, "scripts/check-docs.mjs")], {
					cwd: root,
					encoding: "utf8",
					stdio: "pipe",
					env,
				});
				return { ok: true, output: "" };
			} catch (error) {
				const failed = error as Error & { stdout?: string; stderr?: string };
				return {
					ok: false,
					output: `${failed.stdout ?? ""}${failed.stderr ?? ""}`,
				};
			}
		};
		// Baseline first: the gate is green before the probe, so a failing probe is this scanner's finding, not pre-existing drift.
		expect(
			run().ok,
			"check:docs must be green before the nested-template probe",
		).toBe(true);
		// Keep the probe entirely outside the checkout: a real `src/prompts` write would pollute the repo on crash or signal.
		const sandbox = mkdtempSync(join(tmpdir(), "pi-prompt-scan-"));
		try {
			const probe = join(sandbox, "__nested-scan-probe.ts");
			// Build the Chinese at runtime so this test source carries no CJK of its own; the old scanner stopped at the first
			// backtick and treated the inner template as code, so it never looked at this literal at all.
			const chinese = String.fromCharCode(0x4e2d, 0x6587);
			writeFileSync(probe, `const nested = \`outer \${\`${chinese}\`} tail\`;\n`);
			const failed = run({
				...cleanEnv,
				PI_CHECK_DOCS_EXTRA_PROMPT_FILE: probe,
			});
			expect(
				failed.ok,
				"the prompt gate must reject Chinese inside a nested template",
			).toBe(false);
			expect(
				failed.output,
				"the failure must name the nested literal, not an unrelated check",
			).toContain("Chinese inside prompt literals");
			expect(
				failed.output,
				"the failure must point at the probe file",
			).toContain(probe);
		} finally {
			rmSync(sandbox, { recursive: true, force: true });
		}
	});

	it("the real check:docs prompt scan treats a regex after a control-statement header as a regex, not division", () => {
		const cleanEnv: NodeJS.ProcessEnv = { ...process.env, PI_CHECK_DOCS_ONLY: "Prompts: src/prompts/*.md" };
		delete cleanEnv.PI_CHECK_DOCS_EXTRA_AGENTS_FILE;
		delete cleanEnv.PI_CHECK_DOCS_EXTRA_PROMPT_FILE;
		const run = (env: NodeJS.ProcessEnv = cleanEnv) => {
			try {
				execFileSync(process.execPath, [join(root, "scripts/check-docs.mjs")], {
					cwd: root,
					encoding: "utf8",
					stdio: "pipe",
					env,
				});
				return { ok: true, output: "" };
			} catch (error) {
				const failed = error as Error & { stdout?: string; stderr?: string };
				return {
					ok: false,
					output: `${failed.stdout ?? ""}${failed.stderr ?? ""}`,
				};
			}
		};
		expect(run().ok, "check:docs must be green before the control-header regex probe").toBe(true);
		const sandbox = mkdtempSync(join(tmpdir(), "pi-prompt-regex-"));
		try {
			const chinese = String.fromCharCode(0x4e2d, 0x6587);
			// A `/` right after a control-statement header closes the header and starts a regex literal; the quote inside
			// that regex (`/" /`) must not open a string frame and desynchronise the scanner.
			const controlProbe = join(sandbox, "control-header-regex.ts");
			writeFileSync(
				controlProbe,
				[
					'if (cond) /"/.test(x);',
					"while (cond) /re/.exec(s);",
					'for (;;) /"/.test(x);',
					'with (o) /"/.test(x);',
					`const label = "${chinese}";`,
				].join("\n"),
			);
			const failed = run({ ...cleanEnv, PI_CHECK_DOCS_EXTRA_PROMPT_FILE: controlProbe });
			expect(failed.ok, "the prompt gate must reject the Chinese literal after control-header regexes").toBe(false);
			expect(failed.output, "the failure must name the Chinese literal gate").toContain("Chinese inside prompt literals");
			expect(failed.output, "the failure must point at the probe file").toContain(controlProbe);
			expect(failed.output, "control-header regexes must not desynchronise the scanner").not.toContain("never closes");

			// Ordinary division after a parenthesised expression stays division: `/` does not start a regex, so a later
			// string containing `/` keeps its quotes and the Chinese literal is still found.
			const divisionProbe = join(sandbox, "division.ts");
			writeFileSync(
				divisionProbe,
				[
					"const a = 1;",
					"const b = 2;",
					"const ratio = (a) / (b);",
					`const path = "/tmp/" + "${chinese}";`,
				].join("\n"),
			);
			const failedDivision = run({ ...cleanEnv, PI_CHECK_DOCS_EXTRA_PROMPT_FILE: divisionProbe });
			expect(failedDivision.ok, "the prompt gate must reject the Chinese literal after a division").toBe(false);
			expect(failedDivision.output, "the failure must name the Chinese literal gate").toContain("Chinese inside prompt literals");
			expect(failedDivision.output, "the failure must point at the probe file").toContain(divisionProbe);
			expect(failedDivision.output, "division must not be misread as a regex literal").not.toContain("never closes");
		} finally {
			rmSync(sandbox, { recursive: true, force: true });
		}
	});

	it("the real check:docs prompt scan treats a `/` after postfix `++`/`--` as division while keeping genuine regex literals", () => {
		const cleanEnv: NodeJS.ProcessEnv = { ...process.env, PI_CHECK_DOCS_ONLY: "Prompts: src/prompts/*.md" };
		delete cleanEnv.PI_CHECK_DOCS_EXTRA_AGENTS_FILE;
		delete cleanEnv.PI_CHECK_DOCS_EXTRA_PROMPT_FILE;
		const run = (env: NodeJS.ProcessEnv = cleanEnv) => {
			try {
				execFileSync(process.execPath, [join(root, "scripts/check-docs.mjs")], {
					cwd: root,
					encoding: "utf8",
					stdio: "pipe",
					env,
				});
				return { ok: true, output: "" };
			} catch (error) {
				const failed = error as Error & { stdout?: string; stderr?: string };
				return {
					ok: false,
					output: `${failed.stdout ?? ""}${failed.stderr ?? ""}`,
				};
			}
		};
		expect(run().ok, "check:docs must be green before the postfix-division probe").toBe(true);
		const sandbox = mkdtempSync(join(tmpdir(), "pi-prompt-postfix-"));
		try {
			const chinese = String.fromCharCode(0x4e2d, 0x6587);
			// `count++ / 2` is division: a `/` after a postfix `++`/`--` must not swallow the rest of the line as a regex
			// (the old scanner read `count++ / 2; const msg = "…"` as one regex literal and let the Chinese literal pass).
			const postfixProbe = join(sandbox, "postfix-division.ts");
			writeFileSync(
				postfixProbe,
				[
					"let count = 0;",
					`const ratio = count++ / 2; const msg = "${chinese}";`,
					`const dec = count-- / 2; const note = "${chinese}";`,
				].join("\n") + "\n",
			);
			const failed = run({ ...cleanEnv, PI_CHECK_DOCS_EXTRA_PROMPT_FILE: postfixProbe });
			expect(failed.ok, "the prompt gate must reject Chinese literals after postfix-division expressions").toBe(false);
			expect(failed.output, "the failure must name the Chinese literal gate").toContain("Chinese inside prompt literals");
			expect(failed.output, "the failure must point at the probe file").toContain(postfixProbe);
			expect(failed.output, "postfix division must not desynchronise the scanner").not.toContain("never closes");

			// Genuine regex literals keep working: after `=` and after a single binary `+` a `/` still opens a regex whose
			// inner quote must not open a string frame, so the Chinese literal below is still found.
			const regexProbe = join(sandbox, "genuine-regex.ts");
			writeFileSync(
				regexProbe,
				[
					"const prefix = 'p';",
					'const re = /\"/;',
					'const combined = prefix + /x\"y/;',
					`const msg = "${chinese}";`,
				].join("\n") + "\n",
			);
			const failedRegex = run({ ...cleanEnv, PI_CHECK_DOCS_EXTRA_PROMPT_FILE: regexProbe });
			expect(failedRegex.ok, "the prompt gate must reject the Chinese literal after genuine regex literals").toBe(false);
			expect(failedRegex.output, "the failure must name the Chinese literal gate").toContain("Chinese inside prompt literals");
			expect(failedRegex.output, "the failure must point at the probe file").toContain(regexProbe);
			expect(failedRegex.output, "genuine regex literals must still be scanned").not.toContain("never closes");
		} finally {
			rmSync(sandbox, { recursive: true, force: true });
		}
	});

	it("the real check:docs git scans ignore inherited GIT_DIR / GIT_WORK_TREE / GIT_INDEX_FILE", () => {
		const cleanEnv: NodeJS.ProcessEnv = { ...process.env, PI_CHECK_DOCS_ONLY: "Consistency: standing departments" };
		delete cleanEnv.PI_CHECK_DOCS_EXTRA_AGENTS_FILE;
		delete cleanEnv.PI_CHECK_DOCS_EXTRA_PROMPT_FILE;
		for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_PREFIX"]) {
			delete cleanEnv[key];
		}
		const run = (env: NodeJS.ProcessEnv) => {
			try {
				execFileSync(process.execPath, [join(root, "scripts/check-docs.mjs")], {
					cwd: root,
					encoding: "utf8",
					stdio: "pipe",
					env,
				});
				return { ok: true, output: "" };
			} catch (error) {
				const failed = error as Error & { stdout?: string; stderr?: string };
				return {
					ok: false,
					output: `${failed.stdout ?? ""}${failed.stderr ?? ""}`,
				};
			}
		};
		expect(run(cleanEnv).ok, "check:docs must be green with a clean git environment").toBe(true);
		// A foreign repo whose tracked docs/ path does not exist in this checkout: unsanitized `git ls-files` would
		// feed `docs/ghost.md` into the doc scope and crash the check.
		const sandbox = mkdtempSync(join(tmpdir(), "pi-docs-git-env-"));
		try {
			execFileSync("git", ["init", "-q"], { cwd: sandbox, env: cleanEnv, stdio: "pipe" });
			mkdirSync(join(sandbox, "docs"), { recursive: true });
			writeFileSync(join(sandbox, "docs", "ghost.md"), "ghost only\n");
			execFileSync("git", ["add", "docs/ghost.md"], { cwd: sandbox, env: cleanEnv, stdio: "pipe" });
			const inherited = run({
				...cleanEnv,
				GIT_DIR: join(sandbox, ".git"),
				GIT_WORK_TREE: sandbox,
				GIT_INDEX_FILE: join(sandbox, ".git", "index"),
			});
			expect(
				inherited.ok,
				`check:docs must ignore inherited git location variables; output: ${inherited.output}`,
			).toBe(true);
		} finally {
			rmSync(sandbox, { recursive: true, force: true });
		}
	});

	it("PI_CHECK_DOCS_ONLY=Self-check does not fail on the full-run registration accounting", () => {
		const cleanEnv: NodeJS.ProcessEnv = { ...process.env, PI_CHECK_DOCS_ONLY: "Self-check" };
		delete cleanEnv.PI_CHECK_DOCS_EXTRA_AGENTS_FILE;
		delete cleanEnv.PI_CHECK_DOCS_EXTRA_PROMPT_FILE;
		delete cleanEnv.PI_CHECK_DOCS_EXTRA_DOC_FILE;
		const run = (env: NodeJS.ProcessEnv) => {
			try {
				const stdout = execFileSync(process.execPath, [join(root, "scripts/check-docs.mjs")], {
					cwd: root,
					encoding: "utf8",
					stdio: "pipe",
					env,
				});
				return { ok: true, output: stdout };
			} catch (error) {
				const failed = error as Error & { stdout?: string; stderr?: string };
				return { ok: false, output: `${failed.stdout ?? ""}${failed.stderr ?? ""}` };
			}
		};
		// Failure-first: a filtered run only executes the matching subset, so the full-run equality miscounted it as a
		// missing registration and `PI_CHECK_DOCS_ONLY=Self-check` exited 1 (0 passed, 1 failed).
		const filtered = run(cleanEnv);
		expect(filtered.ok, `a filtered Self-check run must pass: ${filtered.output}`).toBe(true);
		expect(filtered.output, "the filtered run must report the one matched check").toContain("1 of 1 checks passed");
		// Fail-closed stays intact: a filter that matches nothing still exits non-zero.
		const unmatched = run({ ...cleanEnv, PI_CHECK_DOCS_ONLY: "no-such-check:docs-registration" });
		expect(unmatched.ok, "a filter matching 0 checks must still fail closed").toBe(false);
		expect(unmatched.output).toContain("matched 0 checks");
		// And the unfiltered run still enforces the exact accounting.
		const fullEnv: NodeJS.ProcessEnv = { ...cleanEnv };
		delete fullEnv.PI_CHECK_DOCS_ONLY;
		const full = run(fullEnv);
		expect(full.ok, `the unfiltered run must stay green: ${full.output}`).toBe(true);
	});

	it("the retired-budget doc scans cover both README editions and reject stale wording in a Chinese README copy", () => {
		const script = read("scripts/check-docs.mjs");
		const readmesBlock = /const BUDGET_DOC_READMES = \[([^\]]*)\];/.exec(script)?.[1];
		expect(readmesBlock, "scripts/check-docs.mjs must keep the BUDGET_DOC_READMES scope list").toBeTruthy();
		expect(
			[...readmesBlock!.matchAll(/"([^"]+)"/g)].map((m) => m[1]!),
			"both README editions must be in the retired-budget scan scope",
		).toEqual(["README.md", "README.zh-CN.md"]);
		const cleanEnv: NodeJS.ProcessEnv = {
			...process.env,
			PI_CHECK_DOCS_ONLY: "Consistency: standing departments",
		};
		delete cleanEnv.PI_CHECK_DOCS_EXTRA_AGENTS_FILE;
		delete cleanEnv.PI_CHECK_DOCS_EXTRA_PROMPT_FILE;
		delete cleanEnv.PI_CHECK_DOCS_EXTRA_DOC_FILE;
		const run = (env: NodeJS.ProcessEnv) => {
			try {
				execFileSync(process.execPath, [join(root, "scripts/check-docs.mjs")], {
					cwd: root,
					encoding: "utf8",
					stdio: "pipe",
					env,
				});
				return { ok: true, output: "" };
			} catch (error) {
				const failed = error as Error & { stdout?: string; stderr?: string };
				return { ok: false, output: `${failed.stdout ?? ""}${failed.stderr ?? ""}` };
			}
		};
		expect(run(cleanEnv).ok, "check:docs must be green before the budget probes").toBe(true);
		const zhReadme = read("README.zh-CN.md");
		// Build the stale phrases at runtime so this test source stays free of CJK literals (the i18n gate keeps test
		// Chinese on an allowlist).
		const zh = (...codes: number[]) => String.fromCharCode(...codes);
		const staleRework = `- ${zh(0x4ea4, 0x5377, 0x9650)} 1200 ${zh(0x5b57, 0x5185)}`;
		const staleDone = `- ${zh(0x4ea4, 0x5377)} 300 ${zh(0x5b57, 0x5185)}`;
		const sandbox = mkdtempSync(join(tmpdir(), "pi-docs-zh-budget-"));
		try {
			const probe = join(sandbox, "README.zh-CN.md");
			// A clean copy of the Chinese README passes; stale wording in the same file is caught by the bilingual scan.
			writeFileSync(probe, `${zhReadme}\n`, "utf8");
			expect(
				run({ ...cleanEnv, PI_CHECK_DOCS_EXTRA_DOC_FILE: probe }).ok,
				"a clean README.zh-CN.md copy must pass the retired-budget scan",
			).toBe(true);
			writeFileSync(probe, `${zhReadme}\n${staleRework}\n`, "utf8");
			const retiredRework = run({ ...cleanEnv, PI_CHECK_DOCS_EXTRA_DOC_FILE: probe });
			expect(retiredRework.ok, "the scan must reject the retired 1200-character rework wording in README.zh-CN.md").toBe(false);
			expect(retiredRework.output).toContain("retired 1200-character rework_task body cap");
			writeFileSync(probe, `${zhReadme}\n${staleDone}\n`, "utf8");
			const retiredDone = run({ ...cleanEnv, PI_CHECK_DOCS_EXTRA_DOC_FILE: probe });
			expect(retiredDone.ok, "the scan must reject the retired 300-character done budget in README.zh-CN.md").toBe(false);
			expect(retiredDone.output).toContain("retired 300-character done budget");
		} finally {
			rmSync(sandbox, { recursive: true, force: true });
		}
	});

	it("the check:docs exposure:model-only matrix covers every tool that declares exposure:model-only (including member deliver.ts)", () => {
		const script = read("scripts/check-docs.mjs");
		const block = /const modelOnlyFiles = \[([\s\S]*?)\];/.exec(script)?.[1];
		expect(block, "scripts/check-docs.mjs must keep the modelOnlyFiles matrix").toBeTruthy();
		const matrix = [...block!.matchAll(/"([^"]+)"/g)].map((m) => m[1]!);
		const walk = (dir: string): string[] =>
			readdirSync(join(root, dir), { withFileTypes: true }).flatMap((entry) => {
				const rel = `${dir}/${entry.name}`;
				if (entry.isDirectory()) return walk(rel);
				return entry.name.endsWith(".ts") ? [rel] : [];
			});
		const declared = walk("src/tools").filter((file) => read(file).includes('exposure: "model-only"'));
		expect(matrix.includes("src/tools/member/deliver.ts"), "deliver.ts must be listed in the modelOnlyFiles matrix").toBe(true);
		expect(
			[...matrix].sort(),
			"every tool declaring exposure:model-only must be registered in the check-docs matrix (and vice versa)",
		).toEqual([...declared].sort());
	});
});
