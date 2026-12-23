/**
 * Doc assertions: the things README / docs promise in prose need a machine watching them.
 *
 * Why it exists: the report's L1 (README version / approval wording / e2e count drifting from code) and
 * H1 (reviewer/manager "read-only" is only a convention, and anyone with bash can bypass it) could only be
 * closed through docs. Nobody can be relied on to remember editing docs, so this script pins them with
 * string assertions:
 *
 *   pnpm check:docs              # compact output by default (summary + failures only)
 *   pnpm check:docs -- --verbose # expand every PASS line (also -v or PI_UNIT_VERBOSE=1)
 *
 * A failed assertion means docs and code disagree; exit code 1 (fits CI or a closing gate).
 */

import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";

import { fileURLToPath } from "node:url";
import { syncVersion } from "./sync-version.mjs";

import {
	ACTIVE_IT_MODIFIERS,
	INACTIVE_IT_MODIFIERS,
	MEMBER_ROLES,
	codeComments,
	countCheckRegistrations,
	countItRegistrations,
	docToolsOfRow,
	itRegistrationModifiers,
	parseRoleTools,
	registrationTitles,
	roleRowOf,
	stripComments,
	teamStatePathHits,
	toolSetDiff,
} from "./check-docs-lib.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const read = (file) => readFileSync(join(root, file), "utf8");
// The foreground process may carry GIT_DIR / GIT_INDEX_FILE / GIT_WORK_TREE (e.g. a member session inside a rack);
// if they are not cleared, `git ls-files` looks at some other repository. The gate only trusts the repo at cwd,
// so every git call uses the sanitized environment.
const GIT_ENV_KEYS = [
	"GIT_DIR",
	"GIT_WORK_TREE",
	"GIT_INDEX_FILE",
	"GIT_OBJECT_DIRECTORY",
	"GIT_ALTERNATE_OBJECT_DIRECTORIES",
	"GIT_COMMON_DIR",
	"GIT_PREFIX",
];
const sanitizedGitEnv = () => {
	const env = { ...process.env };
	for (const key of GIT_ENV_KEYS) delete env[key];
	return env;
};
const trackedFiles = (repoRoot = root) => {
	let listed;
	try {
		listed = execFileSync("git", ["ls-files", "-z"], {
			cwd: repoRoot,
			encoding: "utf8",
			env: sanitizedGitEnv(),
		});
	} catch (error) {
		throw new Error(`cannot list tracked files (must run inside a git repository): ${error.message}`);
	}
	return listed.split("\0").filter(Boolean);
};
const listTsFiles = (relDir) => {
	const abs = join(root, relDir);
	if (!existsSync(abs)) return [];
	return readdirSync(abs, { withFileTypes: true })
		.filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
		.map((entry) => `${relDir}/${entry.name}`)
		.sort();
};
const readRuntimeBundle = () => [
	"src/workflow/runtime.ts",
	"src/workflow/runtime-types.ts",
	"src/workflow/runtime-roster.ts",
	"src/workflow/runtime-delivery.ts",
	"src/workflow/runtime-tasks.ts",
	...listTsFiles("src/workflow/tasks"),
	...listTsFiles("src/workflow/delivery"),
	...listTsFiles("src/workflow/roster"),
].map(read).join("\n");
// Single track: the legacy runner (`scripts/unit.mjs` + `scripts/unit/`) retired in Phase 4, and every case lives in `test/**/*.test.ts`.
const listTestFiles = (dir, prefix = "test") =>
	readdirSync(join(root, dir), { withFileTypes: true }).flatMap((entry) => {
		const rel = `${prefix}/${entry.name}`;
		if (entry.isDirectory()) return listTestFiles(`${dir}/${entry.name}`, rel);
		return entry.isFile() && entry.name.endsWith(".test.ts") ? [rel] : [];
	});
const testScripts = listTestFiles("test");
// Counting lives in `check-docs-lib.mjs` so it can be self-tested (`test/scripts/check-docs-guards.test.ts`): comments,
// strings and templates are blanked first, and only active registrations count — exclusive (`it.only`), expected-failure
// (`it.fails`), skipped (`it.skip` / `it.skipIf`) and pending (`it.todo`) variants never inflate the gate-table baseline.
/**
 * Legacy-domain exit list: a domain migrated into `test/` must drop its old `.mjs` and keep every original
 * case name, so a migration cannot quietly drop or rename cases.
 *
 * Note: this list keeps only one Phase 0 sample guard (`authz`, 6 cases), proving the "case names preserved
 * one by one, counts match" rule was never relaxed afterwards; the retired runner paths are covered by the
 * "must not exist" assertion below, and the full counts are reconciled by the Vitest cases under `test/`
 * plus the gate table baselines. Do not pile the full list in here (it only invites conflicts).
 */
const migratedDomains = [
	{
		file: "test/team/authz.test.ts",
		cases: [
			"H2: a manager cannot fire members of another department (cross-department fire is denied)",
			"H2: a manager cannot write handover notes to another department's members",
			"H2: hiring into another department is denied, hiring into one's own department is allowed",
			"H2: workers have no management permission, and a fired member's request is always denied",
			"H2: a manager cannot fire themselves or another manager",
			"Authorization: only the sitting manager's ordinary-member hires are accepted, and the requester is rechecked before approval",
			// Added with the generation-guard contract cases: same-name rehire refusals carry a Chinese original for the zh card, hence this file is a bilingual fixture.
			"passes only for the two documented undefined callers: internal host paths and the boss foreground",
			"accepts the live generation and rejects every other one for a session-bearing caller",
			"treats a generation bump as a same-name rehire: the old session is refused",
			"refuses a member that left the roster even when the generation looks plausible",
		],
	},
];

const cliArgs = process.argv.slice(2);
if (cliArgs.includes("-h") || cliArgs.includes("--help")) {
	console.log(`Usage: pnpm check:docs [-- <options>]

Options:
  -v, --verbose        expand every PASS line (same as PI_UNIT_VERBOSE=1)
  -h, --help           show this help

Notes:
  Verifies that README.md and docs/ match the source contracts; exit code 1 on any failure.`);
	process.exit(0);
}
const verbose = cliArgs.includes("--verbose") || cliArgs.includes("-v") || process.env.PI_UNIT_VERBOSE === "1";

let passed = 0;
let failed = 0;
const check = (name, fn) => {
	try {
		fn();
		passed++;
		if (verbose) console.log(`PASS  ${name}`);
	} catch (error) {
		failed++;
		console.log(`FAIL  ${name}: ${error.message}`);
	}
};

const assert = (cond, message) => {
	if (!cond) throw new Error(message);
};

const readme = read("README.md");
const design = read("docs/DESIGN.md");
const pkg = JSON.parse(read("package.json"));
const index = read("src/extension/steward.ts");

// H1 / L1: read-only is a convention, not a sandbox; that must be spelled out along with consequences and advice.
check("H1: README states “read-only is a convention, not a sandbox” and lists the consequences", () => {
	assert(
		/read-only is a convention, not a sandbox/i.test(readme),
		"README is missing the “read-only is a convention, not a sandbox” section (reviewer/manager have bash, so read-only is not enforced)",
	);
	for (const word of ["Consequence one", "Consequence two", "Recommendation"]) {
		assert(readme.includes(word), `README's read-only risk note is missing “${word}”`);
	}
	assert(/already accepted risk/i.test(readme), "README must mark this as an accepted risk, not an open item");
	// bash has to be named as the gap, otherwise readers mistake the tool table for the permission table.
	assert(
		/front.*bash|`bash`/.test(readme) && /ROLE_TOOLS/.test(readme),
		"README must name bash as the bypass and point at ROLE_TOOLS when tightening it",
	);
});

check("H1: docs/DESIGN.md states the same read-only convention", () => {
	assert(/Read-only is a convention, not a sandbox/i.test(design), "DESIGN.md is missing the read-only risk note");
	assert(design.includes("bash"), "DESIGN.md must name bash as the gap in its note");
});

// H1: `/tmp` must never be described as "always writable". `sandboxCommand()`'s `--tmpfs /tmp` lives for a
// single command, and when the cwd sits under /tmp `covered()` skips the tmpfs entirely (/tmp is read-only
// then). Calling it "only /tmp is writable" makes a reviewer build fixtures in /tmp across calls, and the
// next command dies with ENOENT.
check("H1: prompts and DESIGN state the /tmp semantics: single-command lifetime, no cross-call persistence, and read-only even when cwd is under /tmp", () => {
	const texts = [
		["src/prompts/member.md", read("src/prompts/member.md")],
		["src/prompts/boss.md", read("src/prompts/boss.md")],
		["docs/DESIGN.md", read("docs/DESIGN.md")],
		["README.md", readme],
	];
	// All built-in prompt files are English now (manager.md inherits /tmp from member.md): only the English wording is accepted.
	// Group by file name instead of cutting by position: later file insertions cannot shift EN/ZH assertions.
	const promptFiles = ["src/prompts/member.md", "src/prompts/boss.md"];
	for (const [file, text] of texts.filter(([name]) => promptFiles.includes(name))) {
		assert(
			!/only\s+`?\/tmp`?\s+(?:is|remains)\s+writable/i.test(text),
			`${file} must no longer say “only /tmp is writable” (the tmpfs lives per command and even it is read-only when cwd is under /tmp)`,
		);
		assert(
			/does not persist across (?:bash )?calls|no persistence across calls/i.test(text),
			`${file} must state that temporary writes under /tmp do not survive into the next bash call`,
		);
	}
	for (const [file, text] of texts.filter(([name]) => !promptFiles.includes(name))) {
		assert(
			!/仅\s*`?\/tmp`?\s*可写/.test(text) && !/only\s+`?\/tmp`?\s+(?:is|remains)\s+writable/i.test(text),
			`${file} must no longer say “only /tmp is writable” (the tmpfs lives per command and even it is read-only when cwd is under /tmp)`,
		);
		assert(
			/不跨(?:调用|下一次)/.test(text) ||
				/does not persist across (?:bash )?calls|no persistence across calls|does not survive into the next call/i.test(text),
			`${file} must state that temporary writes under /tmp do not survive into the next bash call`,
		);
	}
	const design = read("docs/DESIGN.md");
	assert(
		(design.includes("single command") || design.includes("单条命令")) && design.includes("covered()"),
		"DESIGN must spell out the tmpfs single-command lifetime and the cwd coverage exception",
	);
});

// worktree node_modules is only a "shared symlink": write interception comes from worktree-guard, not filesystem read-only.
check("H1: DESIGN describes worktree node_modules as a shared symlink plus a write-blocking guard, not a read-only symlink", () => {
	const design = read("docs/DESIGN.md");
	const worktreeIdx = design.indexOf("## Parallel writes and isolation");
	assert(worktreeIdx >= 0, "DESIGN is missing the “Parallel writes and isolation” section");
	const worktreeSection = design.slice(worktreeIdx);
	assert(
		!/只读软链/.test(worktreeSection) && !/read-only symlink/i.test(worktreeSection),
		"DESIGN must not call worktree node_modules a “read-only symlink” (it is a shared symlink plus a guard that blocks writes)",
	);
	assert(/共享符号链接|共享软链|shared symlinks?/i.test(worktreeSection), "DESIGN must state that node_modules is a per-package / per `.bin` shared symlink");
	assert(worktreeSection.includes("worktree-guard"), "DESIGN must state that writes are blocked by worktree-guard, not by filesystem read-only");
});

// The samples in README are quotes of live runtime strings: once the runtime text is English, stale Chinese
// samples teach the reader a sentence the code no longer emits (the audit found four of them).
check("Sample text: README quotes the live runtime strings instead of stale Chinese ones", () => {
	const runtimeTasks = [read("src/workflow/runtime-tasks.ts"), ...listTsFiles("src/workflow/tasks").map(read)].join("\n");
	assert(
		/New task \$\{taskId\}/.test(runtimeTasks) &&
			readme.includes("New task <taskId> (details in the latest [TASKS] state block below)"),
		"README's create_wf trigger sample must match the live trigger sentence",
	);
	const graphEngine = read("src/workflow/graph-engine.ts");
	assert(
		/awaiting_settlement/.test(graphEngine) && readme.includes("create_wf({ wfId, ... })"),
		"README's rework sample must point at the live create_wf({ wfId, ... }) rework round",
	);
	const roles = read("src/prompts/roles.ts");
	assert(
		/You are a member of the "\$\{dept\}" department\./.test(roles) &&
			readme.includes('You are a member of the "研发部" department.'),
		"README's affiliation sample must match the live prompt identity line",
	);
	assert(
		roles.includes("You are a member directly reporting to boss.") &&
			readme.includes("You are a member directly reporting to boss."),
		"README must quote the direct-to-boss identity line",
	);
});

// v3 docs consistency: the READMEs must not teach the retired v1 task tools as current, and the hire tool's
// config-only model layering (roleModels/roleThinking/managerModels/managerThinking) must not drift back to a
// per-member hire parameter.
check("Core docs: v3 primitives only (no retired v1 tools) and hire never exposes model/thinkingLevel", () => {
	const retired = /\b(create_task|update_task|rework_task|finish_task|get_task)\b/;
	for (const file of ["README.md", "README.zh-CN.md", "docs/TASK-MODEL.md", "docs/DESIGN.md"]) {
		const text = read(file);
		const hit = retired.exec(text);
		assert(
			!hit,
			`${file} still presents the retired v1 tool "${hit?.[0]}" as current; use the v3 primitives (create_wf/update_wf/finish_wf/get_wf)`,
		);
		assert(
			!/worktree\(\{[^}]*\btaskIds?\b/.test(text),
			`${file}'s worktree tool call must use id/ids, not the retired taskId/taskIds fields`,
		);
		for (const word of ["create_wf", "update_wf", "finish_wf", "get_wf"]) {
			assert(text.includes(word), `${file} must document the v3 primitive ${word}`);
		}
	}
	const readmeEn = read("README.md");
	const readmeZh = read("README.zh-CN.md");
	assert(
		readmeEn.includes("Never exposes `model`/`thinkingLevel` overrides") &&
			readmeZh.includes("严禁透传 `model`/`thinkingLevel`"),
		"both READMEs must state that hire never exposes model/thinkingLevel overrides",
	);
	assert(
		!/`hire` may also pass `model`|`hire` 也可传 `model`/.test(readmeEn + readmeZh),
		"both READMEs must not claim hire accepts model/thinkingLevel",
	);
});

// L1: package.json is the single source of truth for version; steward.ts reads it dynamically and READMEs stay synced.
check("L1: README version matches package.json / src/extension/steward.ts", () => {
	assert(
		!/export\s+const\s+VERSION\s*=\s*["']/.test(index) && /package\.json/.test(index),
		"src/extension/steward.ts must read VERSION dynamically from package.json instead of hardcoding a literal",
	);
	assert(
		typeof pkg.scripts?.version === "string" && pkg.scripts.version.includes("scripts/sync-version.mjs"),
		"package.json scripts.version must invoke scripts/sync-version.mjs",
	);
	const { version, drifted } = syncVersion({ root, check: true });
	assert(
		drifted.length === 0,
		drifted.map((item) => `${item.file} says v${item.actual} while package.json has ${version}`).join("; "),
	);
});

// L1: the e2e assertion count quoted in README must match the script's runtime registry, not a raw `add(` text count.
// `--preflight` executes the script's own registry check (registration points vs EXPECTED_CHECKS plus no literal-True
// predicate), so a deleted registration or a const-True predicate fails here instead of only at full e2e time.
check("L1: the e2e case count in README matches the script registry", () => {
	const declared = (readme.match(/asserts (\d+) behaviours/) ?? [])[1];
	assert(declared !== undefined, "README does not state “asserts N behaviours” (the former “then assert N items” wording)");
	let preflight;
	try {
		preflight = execFileSync("python3", [join(root, "scripts/e2e-tui.py"), "--preflight"], {
			cwd: root,
			encoding: "utf8",
		});
	} catch (error) {
		const missingPython = error?.code === "ENOENT";
		if (missingPython) {
			assert(
				false,
				"python3 was not found: the e2e registry check needs Python 3. Install it (for example `apt install python3`) " +
					"or run in an image that ships it; this gate is fail-closed and has no skip switch.",
			);
			return;
		}
		const status = error?.status ?? "?";
		const output = `${error?.stdout ?? ""}${error?.stderr ?? ""}`.trim();
		assert(false, `scripts/e2e-tui.py --preflight failed (exit ${status}): ${output || "no output"}`);
		return;
	}
	const registered = (preflight.match(/registered (\d+) checks/) ?? [])[1];
	assert(registered !== undefined, `--preflight did not report a registered count: ${preflight.trim()}`);
	assert(
		Number(declared) === Number(registered),
		`README claims ${declared} checks while the e2e-tui.py registry reports ${registered}`,
	);
});

// L2: engines.node must not fall below what the dependencies were measured against (22.19.0).
check("L2: engines.node is at least 22.19.0", () => {
	const engines = pkg.engines?.node;
	assert(typeof engines === "string", "package.json is missing engines.node");
	const [, major, minor] = engines.match(/>=\s*(\d+)\.(\d+)/) ?? [];
	assert(major !== undefined, `engines.node is not parseable: ${engines}`);
	const tooLow = Number(major) < 22 || (Number(major) === 22 && Number(minor) < 19);
	assert(!tooLow, `engines.node is ${engines}, below the ≥22.19.0 the dependencies require`);
});

// The other side of H1: doc promises must match the tool table in code, otherwise readers are misled.
check("H1: the role tool table in the docs matches ROLE_TOOLS (reviewer read-only includes bash; manager mirrors it with write/edit/board/worktree plus the root-repo guard)", () => {
	const protocol = read("src/rack/rack-protocol.ts");
	const guard = read("src/rack/worktree-guard.ts");
	const roleLine = (role) => protocol.split("\n").find((ln) => ln.trim().startsWith(`${role}:`)) ?? "";
	assert(roleLine("reviewer").includes('"bash"'), "ROLE_TOOLS.reviewer has no bash (docs say bash stays so it can run tests)");
	assert(!roleLine("reviewer").includes('"write"') && !roleLine("reviewer").includes('"edit"'), "ROLE_TOOLS.reviewer must not include write/edit");
	assert(roleLine("explorer").includes('"bash"') && !roleLine("explorer").includes('"write"') && !roleLine("explorer").includes('"edit"'), "ROLE_TOOLS.explorer must stay read-only with sandboxed bash (no write/edit)");
	for (const tool of ['"write"', '"edit"', '"bash"', '"board"', '"worktree"']) {
		assert(roleLine("manager").includes(tool), `ROLE_TOOLS.manager must include ${tool}`);
	}
	assert(guard.includes("MANAGER_ROOT_WRITE_BLOCK_REASON"), "worktree-guard.ts must block a manager that never entered its department worktree from touching the git root main directory");
	// The loop iterates the roles parsed out of ROLE_TOOLS and requires that set to equal the canonical four, so the
	// role table cannot silently shrink: deleting a role row (or a role from the parsed array) fails here instead of
	// being skipped by a hand-maintained loop variable.
	const roleTools = parseRoleTools(protocol);
	const codeRoles = [...roleTools.keys()];
	assert(
		JSON.stringify([...codeRoles].sort()) === JSON.stringify([...MEMBER_ROLES].sort()),
		`ROLE_TOOLS must define exactly ${MEMBER_ROLES.join("/")}, got ${codeRoles.length > 0 ? codeRoles.join("/") : "(none)"}`,
	);
	for (const role of codeRoles) {
		const line = roleLine(role);
		assert(line.includes('"get_wf"'), `ROLE_TOOLS.${role} must include get_wf`);
		assert(line.includes('"plan"'), `ROLE_TOOLS.${role} must include plan`);
		// Bidirectional exactness: the doc row must list precisely the code set, so a stale extra tool
		// (e.g. worktree on worker, board on reviewer) is caught as well as a missing one.
		const codeTools = roleTools.get(role);
		for (const [label, doc] of [["README", readme], ["DESIGN", design]]) {
			const row = roleRowOf(doc, role);
			assert(row !== "", `${label} is missing the ${role} role-tool table row`);
			const diff = toolSetDiff(codeTools, docToolsOfRow(row));
			assert(diff.missing.length === 0, `${label}'s ${role} role-tool table misses: ${diff.missing.join(", ")}`);
			assert(diff.extra.length === 0, `${label}'s ${role} role-tool table lists tools absent from ROLE_TOOLS: ${diff.extra.join(", ")}`);
		}
	}
});

// The registration counter itself must ignore skipped/todo tests and parked cases written inside comments or literals
// (including a template literal's own lines), otherwise a parked case would silently satisfy the gate.
check("Gate counter: it.skip / it.skipIf / it.todo and commented-out or quoted it(...) are not counted as registered cases", () => {
	const fixture = [
		'it("a", fn);',
		'it.each([1])("b", fn);',
		'it.concurrent("c1", fn);',
		'it.runIf(true)("c2", fn);',
		'it.skip("c", fn);',
		'it.skipIf(true)("d", fn);',
		'it.todo("e");',
		'if (enabled) it.only("f1", fn);',
		'it.each([1]).only("f2", fn);',
		'it.only.each([1])("f3", fn);',
		'it.each([1]).skip("f4", fn);',
		'it.fails("f5", fn);',
		'/* it("f", fn); */',
		"/*\n\tit(\"g\", fn);\n*/",
		'// it("h", fn);',
		'const note = "it(\\"i\\") // not code";',
		"const tpl = `head",
		'it("j", fn)',
		'${ "it( \\"k\\" )" }',
		'it("l", fn)',
		"tail`;",
	].join("\n");
	assert(countItRegistrations(fixture) === 4, `counter must count only the four runnable registrations, got ${countItRegistrations(fixture)}`);
	// The chain scan must see a modifier wherever it sits: after `.each(...)` and inside a branch are exactly the two
	// places a line-start regex missed, and a silent miss there would also hide an `only` from the single-track gate.
	assert(
		itRegistrationModifiers(fixture).join(",") === "concurrent,each,fails,only,runIf,skip,skipIf,todo",
		`chain scan must collect every modifier in chain order-insensitive form, got ${itRegistrationModifiers(fixture).join(",")}`,
	);
});

// M6/M7: roster concurrency semantics must be documented, otherwise nobody knows why revision/tombstones still exist.
check("M6/M7: README explains the roster concurrency semantics (revision / tombstones)", () => {
	for (const word of ["revision", "tombstones"]) {
		assert(readme.includes(word), `README's .pi/steward layout must mention ${word}`);
	}
	const team = read("src/team/team.ts");
	assert(team.includes("export function mergeTeam"), "team.ts must have mergeTeam (the M6 merge entry)");
	const runtime = readRuntimeBundle();
	assert(runtime.includes("[...new Set(names)]"), "runtime's fire must dedupe targets first (M7)");
});

// Team staffing, plan confirmation, level-by-level receipts and parallel isolation must match the implementation.
check("Product rules: README and DESIGN state the team build, plan confirmation, level-by-level receipts and parallel isolation", () => {
	for (const [label, pattern] of [
		["`Task` contracts / `Plan` self-drive", /`Task`[^\n]*contracts[^\n]*`Plan`[^\n]*self-drive/i],
		["shouldWarnSelfEdit", /shouldWarnSelfEdit/],
		["parallel writes: one checkout per task", /Parallel writes:[^\n]*one checkout per task/i],
		["/steward worktree", /\/steward worktree/],
		["conflicts keep the scene", /Conflicts keep the scene/i],
	]) {
		assert(pattern.test(readme), `README must mention “${label}”`);
	}
	for (const word of ["replyRoute", "canEscalate", "createWorktree", "needsIsolation", "removeWorktree"]) {
		assert(readme.includes(word) || read("docs/DESIGN.md").includes(word), `README or DESIGN must mention “${word}”`);
	}
	const worktree = read("src/workflow/worktree.ts");
	assert(worktree.includes("export function createWorktree"), "worktree.ts must have createWorktree");
	assert(worktree.includes("export function mergeWorktree"), "worktree.ts must have mergeWorktree");
	assert(worktree.includes('"merge", "--no-ff"'), "the merge must be a real commit (--no-ff)");
	assert(readRuntimeBundle().includes("export function replyRoute"), "runtime must have replyRoute");
	// Draft-phase "read-only commands pass" is the rule docs and code break most often (an audit caught it):
	// if docs promise the bypass, the code must really have a verdict and the hook must really use it.
	const readonly = read("src/workflow/readonly.ts");
	assert(readonly.includes("export function isReadOnlyCommand"), "readonly.ts must have isReadOnlyCommand");
	const steward = read("src/extension/steward.ts");
	const runtimeSrc = readRuntimeBundle();
	// The hook verdict is extracted into `draftToolGate()` (exported for unit tests): it must go through shellGate
	// and must not keep a "run the allowlist directly" bypass.
	assert(/export function draftToolGate/.test(steward), "the tool_call verdict must be extracted into draftToolGate() to be testable");
	assert(/draftToolGate\(record, \{[\s\S]{0,300}shellGate: \(command\) => runtime\?\.shellGate\(command,/.test(steward), "the hook must hand the shell to shellGate (the sandbox) for judging");
	// An audit caught this: it read `args`, while the pi 1.6 event field is `input`, so every draft-phase bash was blocked.
	assert(/export function toolCallArgs\(record: ToolCallRecord\)/.test(steward), "event arguments must be read through toolCallArgs() (input first, args as fallback)");
	assert(/const record: ToolCallRecord = event;/.test(steward), "the hook must not cast the event with `as` (a renamed field has to fail compilation)");
	assert(/shellGate\(command: string \| undefined, sandbox = sandboxAvailable\(this\.cwd\)\)/.test(runtimeSrc), "the shellGate signature must match");
	assert(!/if \(isReadOnlyCommand\(command\)\) return \{ allow: true \};\n\t\tif \(!sandbox\)/.test(runtimeSrc), "shellGate must not treat the allowlist as a fast path (the allowlist only degrades when there is no sandbox)");
	// Injection-block examples and the default-delegation wording: neither README nor DESIGN may still show <team>/<next> or the old XML/talk gate.
	for (const file of ["AGENTS.md", "README.md", "docs/DESIGN.md"]) {
		assert(
			/默认委派|\bdelegat\w*[^.]{0,80}\bby default/i.test(read(file)),
			`${file} must state the "delegate by default" principle consistently`,
		);
	}
	assert(
		/delegate\s+by\s+default/i.test(read("src/prompts/boss.md")),
		"src/prompts/boss.md must state that execution work goes to subordinates (delegate by default)",
	);
	for (const file of ["README.md", "docs/DESIGN.md"]) {
		const text = read(file);
		for (const [rule, pattern] of [
			["a team must be built", /必须组建团队|a team must be formed|must build (?:and manage )?a team/i],
			["boss may personally execute", /boss 可以亲自执行|boss may personally/i],
		]) {
			assert(pattern.test(text), `${file} must state “${rule}”`);
		}
		assert(!/<team>/i.test(text) && !/<next>/i.test(text), `${file}'s injection-block example must not still use <team>/<next> (the code emits [TEAM]/[BOARD]/[NOW])`);
		assert(!/composeMemberContext\(\)/.test(text), `${file} must not still describe the old XML as the current injection mechanism`);
		assert(!/hire\s*\/\s*talk\s*(?:被硬拦|直接返回|同样被拦|仍然被拦)/.test(text), `${file}: draft-phase blocking covers hire / create_task, not talk`);
		assert(/\[NOW\]/.test(text) && /\[TEAM\]/.test(text), `${file}'s injection-block example must follow the real segmentation of the code`);
	}
	for (const [word, pattern] of [
		["read-only commands", /只读命令|read-only commands?/i],
		["isReadOnlyCommand", /isReadOnlyCommand/],
		["shellGate", /shellGate/],
		["bwrap", /bwrap/],
	]) {
		assert(
			readme.includes(word) || pattern.test(readme) || read("docs/DESIGN.md").includes(word) || pattern.test(read("docs/DESIGN.md")),
			`docs must explain how draft-phase bash passes (${word})`,
		);
	}
	// The sandbox is the product semantics of this check: docs must state "no sandbox → strict allowlist", otherwise the degradation is invisible.
	assert(/退回严格白名单|只放行第 1 档|fall back to the strict allowlist/.test(readme), "README must state the degradation when the sandbox is unavailable");
	assert(
		/(?:退回严格白名单|只放行第 1 档)/.test(read("docs/DESIGN.md")) ||
			/falls? back to the strict[^.]{0,30}allowlist/i.test(read("docs/DESIGN.md")),
		"DESIGN must state the degradation when the sandbox is unavailable",
	);
	const design = read("docs/DESIGN.md");
	assert(!/草案确认之前，`write`\/`edit`\/`bash`\/`powershell` 一律被拦/.test(design), "DESIGN must no longer say bash is blocked outright");
	// An allowlist that can write files or run commands is no gate at all (an audit broke through sed/awk/git config).
	assert(!/["']sed["']\.?\s*,?\s*["']awk["']/.test(readonly), "readonly.ts must not treat sed / awk as read-only commands");
	// Sandbox and receipt channel semantics (docs drifted here twice, both caught by audits).
	assert(!/manager 派的回到该主管会话（`pool\.say`/.test(design), "DESIGN must no longer say manager receipts travel over pool.say (it does not start a new turn)");
	assert(design.includes("pool.insert"), "DESIGN must state that manager receipts use pool.insert (a followUp wake-up)");
	// Parallel writes: the isolated directory really has to be switched onto the member session (an audit caught a host-Map-only change).
	const hostSrc = read("src/rack/host.ts");
	assert(/await this\.send\(this\.spawnFrame\(member, "cwd", want\), [^)]*\)/.test(hostSrc), "host must wait for the rack to acknowledge the cwd frame");
	assert(/setMemberDir\(member: string, dir: string \| undefined, worktreeLock\?: string\): Promise<void>/.test(hostSrc), "setMemberDir must return a promise and hand the checkout lock to the rack");
	assert(/await (?:this\.)?(?:host\.)?pool\.setMemberDir\(target, isolation\.record\.path, isolation\.lockFile\)/.test(runtimeSrc), "isolated dispatch must wait for the directory switch and carry the checkout lock");
	assert(hostSrc.includes("worktreeLock") && read("src/rack/rack.ts").includes("cmd.worktreeLock"), "the rack must hold the checkout lock itself so a foreground exit cannot release it");
	assert(design.includes("allowDirty"), "DESIGN must explain that parallel dispatch allows existing changes in the main directory");
});

// M4/M10: the Task + Plan decoupling and the inspection entry must be explained in docs.
check("M4/M10: README states the “Task contract decoupled from Plan self-drive” and the “/steward plan” entry", () => {
	assert(
		/`Task`[^\n]*contracts[^\n]*`Plan`[^\n]*self-drive[^\n]*decoupled/i.test(readme),
		"README must state the Task/Plan decoupling",
	);
	assert(readme.includes("/steward plan"), "README must give the /steward plan inspection entry");
	assert(readme.includes("update_wf"), "README must explain that update_wf amends an open workflow's contract in place");
	assert(/zero re-anchor/i.test(readme), "README must state the plan zero-re-anchor / cache-preserving red line");
});

// M13/M9: redaction and the narrow terminal also have to land in docs.
check("M13: README explains on-disk redaction (status keeps only the tool name)", () => {
	for (const [label, pattern] of [
		["currentToolName", /currentToolName/],
		["redaction on disk", /Redaction on disk/i],
		["members/<dir>/status.json", /members\/<dir>\/status\.json/],
	]) {
		assert(pattern.test(readme), `README must mention ${label}`);
	}
	assert(/write a secret into the repository/i.test(readme), "must state why (secrets / user content would land in a plaintext file)");
	const status = read("src/workflow/status.ts");
	assert(status.includes("export function redactStatus") || status.includes("function redactStatus"), "status.ts must have redactStatus");
	assert(status.includes("export function clipDisplay") || status.includes("function clipDisplay"), "status.ts must have clipDisplay (M9, shared with the panel)");
});

// M12: the three subcommand semantics (attach leaves the title alone / delivery uses the parsed mode / switch accepts codenames)
check("M12: README spells out the attach, delivery and switch behaviour", () => {
	for (const [label, pattern] of [
		["attach no longer clears the task title", /attach no longer clears the task title/i],
		["a bad argument never leaves half a word", /never a half-written config/i],
		["/steward switch 1", /\/steward switch 1/],
		["codename lookup", /codename or internal name works too/i],
		["duplicate codenames are an error", /Duplicate codenames are an error/i],
	]) {
		assert(pattern.test(readme), `README must mention “${label}”`);
	}
	const index = read("src/extension/steward.ts");
	assert(index.includes("export function parseStewardCommand"), "steward.ts must have parseStewardCommand (subcommand parsing testable on its own)");
	assert(index.includes("export async function runStewardCommand"), "steward.ts must have runStewardCommand (shared by production and unit tests)");
	assert(index.includes("const want = restText.trim();"), "delivery must use the parsed restText, not some character of the raw command");
});

// M14: the test-infrastructure rules must be documented too, otherwise the next person who "adds a case without await /
// without isolation" will not learn about it. During the two-track period this pinned the old runner's context.mjs;
// after the single-track switch it pins the Vitest config and the README wording.
check("M14: README spells out Vitest isolation and failure semantics", () => {
	for (const [label, pattern] of [
		["async failures are never swallowed", /Async failures are never swallowed/i],
		["fork process isolation", /fork isolation/i],
		["PI_UNIT_VERBOSE=1", /PI_UNIT_VERBOSE=1/],
		["local fixtures", /local fixtures/i],
	]) {
		assert(pattern.test(readme), `README must mention “${label}”`);
	}
	const vitestConfig = read("vitest.config.ts");
	assert(/pool:\s*"forks"/.test(vitestConfig), "vitest.config.ts must use the forks pool (file locks / signal races need process isolation)");
	assert(vitestConfig.includes("PI_UNIT_VERBOSE"), "vitest.config.ts must honor PI_UNIT_VERBOSE (verbose reporter + silent: false)");
	assert(
		!existsSync(join(root, "scripts/unit.mjs")) && !existsSync(join(root, "scripts/unit")),
		"the legacy runner must be retired",
	);
});

// M14: approval "small quota / no time limit / hard cap" must be documented in full and agree with code.
// The first approval used to be a 300s dialog (absent user = default reject, restart = gone); it is now an
// on-disk pending request, so this check follows: docs must no longer promise "self-approve on timeout".
check("M14: the README approval notes match the real behaviour of approval.ts / hire.ts", () => {
	const hire = read("src/team/hire.ts");
	const approval = read("src/team/approval.ts");
	const runtime = readRuntimeBundle();
	for (const [label, pattern] of [
		["maxTeamSize hard cap", /maxTeamSize/i],
		["team formation", /a team must be formed/i],
		["no time limit", /no time limit/i],
		["approve hire / reject hire", /"hire" or "reject"/i],
		["Esc postpones", /Esc`? postpones/i],
	]) {
		assert(pattern.test(readme), `README must mention “${label}”`);
	}
	assert(!readme.includes("超时只在"), "approvals have no time limit, README must not still say “only on timeout…”");
	// Legacy approval persistence/recovery must remain intact even though new hires join directly within maxTeamSize.
	assert(approval.includes("export function saveApproval"), "approval.ts must persist the request to disk");
	assert(approval.includes('"pending" | "approved" | "rejected"'), "the request must distinguish pending from the two terminal states");
	assert(/saveApproval\((?:this\.)?(?:host\.)?paths, request\)/.test(runtime), "hire must persist the request when filing it");
	assert(runtime.includes("reconcileApproval(this.paths, this.config)"), "construction must restore pending requests and reconcile them with the roster");
	assert(/withStateLock\((?:this\.)?(?:host\.)?paths, \(\) => (?:this\.)?stageHire/.test(runtime), "filing, review, enlistment and terminal state must happen under one state lock");
	assert(hire.includes("allowed: false"), "hire.ts must be able to hard-reject (beyond the hard cap)");
	assert(runtime.includes("if (!verdict.allowed)"), "runtime must run the hard-reject check before filing");
	assert(runtime.includes("if (!verdict.needsApproval)"), "runtime must enlist directly when approval is not needed");
	const dialog = read("src/tui/dialog.ts");
	assert(dialog.includes("ctx.ui.select(title, [approve, refuse], { signal })"), "the hire dialog must distinguish approve, reject and postpone, without a time limit");
	const steward = read("src/extension/steward.ts");
	assert(!/case "(?:approve|reject)":/.test(steward), "approve and reject must be collected by the hire dialog");
	assert(!hire.includes("needsApproval: true"), "hire.ts must not require approval for hires within maxTeamSize");
});

// The resolution table itself must be verified, otherwise it is an essay nobody can check.
// 1) none of the 21 items may be missing; 2) every assertion named in the table must really exist in the scripts.
check("Resolution table: every review item (H/M/L plus the df68bb6 P1/P2/E2E rows) is present and every named assertion really exists", () => {
	const table = read("docs/REVIEW-RESOLUTION.md");
	const ids = [
		...["H1", "H2", "H3", "H4", "H5"],
		...Array.from({ length: 14 }, (_, i) => `M${i + 1}`),
		"L1",
		"L2",
		// The df68bb6 review items: deleting one of these rows would silently drop an accepted commitment.
		...Array.from({ length: 10 }, (_, i) => `P1-${i + 1}`),
		...Array.from({ length: 10 }, (_, i) => `P2-${i + 1}`),
		"E2E-1",
		"E2E-2",
	];
	const found = new Set(table.match(/^\| (\S+) \|/gm)?.map((line) => line.slice(2, -2).trim()));
	for (const id of ids) {
		assert(found.has(id), `the resolution table is missing the ${id} row`);
	}
	const scripts = [...testScripts, "scripts/check-docs.mjs", "scripts/e2e-tui.py", "scripts/role-probe.mjs", "scripts/insert-probe.mjs", "scripts/reply-probe.mjs", "scripts/terminal-probe.mjs", "scripts/generation-probe.mjs"]
		.map((f) => {
			try {
				return read(f);
			} catch {
				return "";
			}
		})
		.join("\n")
		// Test sources escape quotes (`\"`), so normalize before prefix-matching an English title against them.
		.replace(/\\"/g, '"');
	const commandTokens = ["pnpm ", "pnpm@", "git ", "npx ", "node ", "npm ", "python3 ", "--"];
	// Only take "assertion-name-like" entries: a case title or doc-contract sentence, never a command, a file path,
	// a source symbol, a code/config expression (`=`, `{}`) or a template sample whose first token is a single-letter
	// variable (`N passed, M skipped (X total)`). Verdict vocabulary (`Accepted`, `Changes Required`) is two words and
	// is excluded the same way. A name is at least four words, or a `…`-truncated prefix of one.
	const isNameLike = (t) => {
		if (commandTokens.some((prefix) => t.startsWith(prefix))) return false;
		if (/[={}]/.test(t)) return false;
		// Not the names of the harness functions themselves (`it(...)`, `test(...)`, `describe(...)`).
		if (/^(?:it|test|describe)\(/.test(t)) return false;
		return t.split(" ").filter(Boolean).length >= 4 || t.includes("…");
	};
	const quoted = [...table.matchAll(/`([^`]+)`/g)].map((m) => m[1]).filter(isNameLike);
	const unique = [...new Set(quoted)];
	// Two floors keep the filter honest: the table must keep quoting plenty of names, and none of them may still be
	// Chinese — every quoted title now has to match the migrated English `it(...)` / `add(...)` / `check(...)` title.
	// A filter regression therefore shows up as a low count instead of a silent pass.
	const chineseNames = unique.filter((t) => /[\u4e00-\u9fff]/u.test(t)).length;
	assert(quoted.length >= 80, `the resolution table names too few assertions (${quoted.length}), so the table is not really tracking the scripts`);
	assert(unique.length >= 70, `the resolution table names too few distinct assertions (${unique.length})`);
	assert(chineseNames === 0, `docs/REVIEW-RESOLUTION.md still quotes ${chineseNames} Chinese case name(s); every quoted title must match the migrated English one`);
	for (const name of unique) {
		// Long assertion names are truncated to “…” to keep the table compact; truncated ones are only prefix-checked.
		const probe = name.replace(/….*$/, "");
		assert(scripts.includes(probe), `the resolution table names an assertion that does not exist: ${name}`);
	}
});

// Departments: only the boss creates them, a new department needs a manager, membership survives across tasks,
// and the "direct to the boss" notion has to hold in docs.
check("Departments: README / DESIGN / prompts state the department-creation rules and “direct to the boss” membership", () => {
	const readme = read("README.md");
	const design = read("docs/DESIGN.md");
	const boss = read("src/prompts/boss.md");
	const bossStaffing = `${read("src/prompts/staffing-empty.md")}\n${read("src/prompts/staffing-existing.md")}`;
	for (const [label, text] of [["README", readme], ["DESIGN", design]]) {
		assert(text.includes("/steward dept"), `${label} must document /steward dept usage`);
		assert(
			text.includes("直属 boss") || text.includes("boss 直属") || /direct(?:ly)? (?:to|under)(?: the)? boss/i.test(text),
			`${label} must document the “direct to the boss” membership`,
		);
	}
	assert(/建部必须带部长|建部要有部长|must be created with a manager/i.test(`${readme}${design}`), "docs must state that a new department needs a manager");
	assert(`${boss}\n${bossStaffing}`.includes('dept({ action: "create"'), "the boss control prompt or the staffing guide must tell it how to create a department with the dept tool");
	// general is no longer a fallback department: it may only appear when docs say it has been migrated.
	const generalUses = [...(`${readme}${design}`).matchAll(/general/g)].length;
	assert(generalUses > 0, "docs must state that general in legacy data has been migrated (otherwise users think it still exists)");
	assert(/迁移|迁成|不再|migrated/i.test(`${readme}${design}`), "general must appear in a “migrated” context");
});

// Naming rule: departments are standing headcount, so samples must use functional names. The old help used to
// demo "core / eng / cache / AI Infra", teaching people to create departments after source directories; this pins
// "the department names in samples" as contract: /steward help and README's --部门/--dept arguments, the dept
// new|move|lead|suspend positions and the quoted samples in dept details must contain a Chinese functional word
// and no technical term / source-directory word.
check("Departments: every department-name sample in help and README is a functional name (no technical terms / source dirs)", () => {
	const banned = [
		"core",
		"eng",
		"cache",
		"docs",
		"src",
		"runtime",
		"infra",
		"运行时",
		"工作树",
		"代码",
		"仓库",
		"缓存",
		"文档",
		"引擎",
		"框架",
		"源码",
	];
	const value = `("[^"]*"|'[^']*'|<[^>]*>|[^\\s"'<>[\\]]+)`;
	const flagValue = new RegExp(`(?:--部门|--dept)[=\\s]+${value}`, "g");
	const deptValue = new RegExp(`dept\\s+(?:new|move|lead|suspend)\\s+${value}`, "g");
	const detailValue = /例如\s+`"([^"]+)"`/g;
	const samples = [];
	for (const [file, text] of [
		["src/extension/command-help.ts", read("src/extension/command-help.ts")],
		["README.md", readme],
	]) {
		for (const [index, line] of text.replace(/\\"/g, '"').split("\n").entries()) {
			const where = `${file}:${index + 1}`;
			for (const pattern of [flagValue, deptValue]) {
				pattern.lastIndex = 0;
				for (const match of line.matchAll(pattern)) samples.push({ where, name: match[1] });
			}
			detailValue.lastIndex = 0;
			for (const match of line.matchAll(detailValue)) samples.push({ where, name: match[1] });
		}
	}
	assert(samples.length >= 6, `too few department-name samples (${samples.length}), so the help / README samples are probably not covered`);
	for (const { where, name } of samples) {
		const dept = name.replace(/^["']|[ "']$/g, "");
		// <部门名> / <部门名|direct> in usage lines are placeholders, not sample names.
		if (/<|>|\|/.test(name)) continue;
		assert(
			/[\u4e00-\u9fa5]/.test(dept),
			`${where}: department-name sample “${dept}” is not a functional name: use a Chinese functional name such as 研发部/质量部/前端部, never a technical term or a source directory`,
		);
		const hit = banned.find((word) => dept.toLowerCase().includes(word));
		assert(!hit, `${where}: department-name sample “${dept}” contains the technical term / source-directory word “${hit}”, use a functional name`);
	}
});

// The department module's symbols must really exist (otherwise someone deletes the implementation while docs keep promising it).
check("Departments: department.ts exports every entry function", () => {
	const src = read("src/team/department.ts");
	for (const symbol of [
		"export function createDepartment",
		"export function appointManager",
		"export function checkDepartments",
		"export function alignDepartments",
		"export function migrateDirect",
		"export function departmentLabel",
		"export const DIRECT",
	]) {
		assert(src.includes(symbol), `department.ts is missing ${symbol}`);
	}
	assert(!/\|\| "general"/.test(read("src/team/authz.ts")), "authz must no longer fall back to general");
	assert(!/\|\| "general"/.test(read("src/workflow/task-plan.ts")), "task-plan must not fall back to general");
});

// Handover: messages during a manager vacancy need a home (docs and implementation both present).
check("Handover: docs state that messages persist while the manager seat is vacant and are delivered after replacement", () => {
	assert(readme.includes("handover.json"), "README must document the handover file");
	assert(/补任后按到达顺序交给新部长|handed to the new manager in arrival order/i.test(readme), "README must state that a replacement receives the backlog in arrival order");
	const design = read("docs/DESIGN.md");
	assert(/handover\.ts/.test(design), "DESIGN must point at handover.ts");
	assert(
		design.includes("acknowledgeHandover()") &&
			(design.includes("投递失败可重试") || /failed[^.]{0,40}retr(?:y|ies|ied)|retries (?:the )?handover/i.test(design)),
		"DESIGN must spell out handover acknowledgement and retry",
	);
	const handover = read("src/workflow/handover.ts");
	for (const symbol of ["loadHandover", "vacate", "push", "readHandover", "acknowledgeHandover", "backlog", "renderHandover"]) {
		assert(handover.includes(`export function ${symbol}(`), `handover.ts is missing ${symbol}`);
	}
	const runtime = readRuntimeBundle();
	assert(/pushHandover\(/.test(runtime), "deliverReceipt/deliverReport must file a handover entry when the recipient leaves the seat");
	assert(/await this\.(?:host\.)?pool\.insert\(manager\.name,[\s\S]{0,500}acknowledgeHandover\(/.test(runtime), "the member must be confirmed as reached before the handover entry is dropped");
	assert(/departmentOfVacated\(/.test(runtime), "the vacated manager must lead back to its department");
});

// UI: the full-screen frame and setFooter were both removed (they covered pi's native footer); do not bring them back.
check("UI: no full-screen frame, no footer takeover; the status line states the counterpart, headcount and running count", () => {
	const tui = read("src/tui/ui.ts");
	const frame = read("src/tui/frame.ts");
	assert(!/class StewardFooter/.test(tui), "StewardFooter is gone: taking over the footer would cover pi's native footer");
	assert(!/ui\.setFooter\(/.test(tui) && !/ui\.setStatus\(/.test(tui), "the Steward panel only sits above the editor");
	assert(!/tui\.showOverlay\(/.test(frame), "the full-screen overlay is gone (top bar / side rules)");
	assert(/export function segLine\(/.test(frame) && /segLine\(/.test(tui), "the status bar must be laid out by display columns through frame.ts segLine()");
	assert(/NARROW_COLUMNS/.test(tui) && /MAX_PANEL_ROWS/.test(tui), "the narrow-terminal width and the plan-box row cap must be defined");
	assert(/对话对象/.test(tui) && /运行/.test(tui), "the status bar must state the interlocutor and the running count");
	assert(/Pi 原生页脚|pi 自己的页脚|pi's own footer/i.test(readme), "README must state that the footer stays visible");
	assert(
		read("docs/DESIGN.md").includes("不接管页脚") || /footer takeover/i.test(read("docs/DESIGN.md")),
		"DESIGN must explain why the footer is not taken over",
	);
	const e2e = read("scripts/e2e-tui.py");
	assert(
		e2e.includes("no full-screen heavy frame any more") && e2e.includes("narrow (56-column) window"),
		"e2e must really test “no full-screen heavy frame any more” and the narrow (56-column) window",
	);
});

// Furlough / recall: the traps of this mechanism all come from "a merged write brings back what was deleted",
// so docs must spell out the reverse markers.
check("Furlough/recall: archived content, the 30-minute window and the merge-write reverse markers are all documented", () => {
	const suspend = read("src/workflow/suspend.ts");
	for (const sym of ["archiveFile", "departmentArchiveFile", "renderArchive", "writeArchive", "writeDepartmentArchive", "readReportDigest"]) {
		assert(new RegExp(`export function ${sym}\\(`).test(suspend), `suspend.ts must export ${sym}()`);
	}
	const team = read("src/team/team.ts");
	for (const sym of ["addRecall", "recallsOf", "restoreMember", "expireRecalls", "dissolveDepartment", "reviveDepartment"]) {
		assert(new RegExp(`export function ${sym}\\(`).test(team), `team.ts must export ${sym}()`);
	}
	assert(/RECALL_WINDOW_MS/.test(team), "the recall window constant must be there");
	const design = read("docs/DESIGN.md");
	assert(
		design.includes("暂离、解散与召回") || /Suspension, dissolution/i.test(design),
		"DESIGN must have a furlough/recall section",
	);
	assert(design.includes("revived") && design.includes("dissolvedDep"), "DESIGN must spell out the reverse markers of merged writes");
	assert(readme.includes("/steward recall"), "README must document the recall command");
	assert(/30 分钟|within 30 minutes/i.test(readme), "README must document the 30-minute window");
	assert(readme.includes("archive/"), "README must document the archive directory");
});

// Solo recall vs whole-department recall: both paths' department semantics must be documented and must not contradict each other.
check("Recall: a solo recall leaves the member direct to the boss when the original department is not restored", () => {
	const team = read("src/team/team.ts");
	assert(/直属 boss/.test(team) || /member\.department = ""/.test(team), "restoreMember must be able to clear the department back to direct-to-boss");
	const runtime = readRuntimeBundle();
	assert(/if \(options\.department\) \{[\s\S]{0,400}?disk\.departments\.push\(/.test(runtime), "only a whole-department recall creates the department shell first");
	assert(/restoreMember\(disk, entry\)/.test(runtime), "members still come back one by one through restoreMember");
	assert(/原部门未恢复，现在直属 boss/.test(runtime), "the recall conclusion must state direct-to-boss");
	// Phase 5 switched the model-side wording to English (head), keeping Chinese only in headZh; the English production
	// wording must say "direct to the boss" just the same.
	assert(
		/original department not restored, now boss direct/.test(runtime),
		"the English recall production wording must state direct-to-boss (original department not restored, now boss direct)",
	);
	assert(/原部门已解散的话，人回「直属 boss」|original department was dissolved[^\n]*direct to boss/i.test(readme), "README must document this rule");
	assert(
		/(?:直属 boss|boss direct|directly under boss|direct to the boss)/.test(read("docs/DESIGN.md")),
		"DESIGN must document this rule",
	);
	// The restore order of a whole-department recall and the "recall = reappointment" handover were both found by audits;
	// the mechanism must be written in DESIGN.
	const design = read("docs/DESIGN.md");
	assert(
		design.includes("部长先") || design.includes("部长先、") || /manager first/i.test(design),
		"DESIGN must state that a whole-department recall restores the manager first",
	);
	assert(
		design.includes("召回即复任") || /recall[^.]{0,40}reinstatement/i.test(design),
		"DESIGN must state that recalling a manager hands over the backlog on the spot",
	);
	// Docs are English now: recalling a manager also hands over (all three entries — appointment/recall/restore — retry the handover); same semantics, stricter wording.
	assert(
		/on appointment, recall and restore[^.]*retries the handover/.test(read("src/workflow/AGENTS.md")),
		"workflow AGENTS.md must state that recalling a manager also hands over",
	);
	assert(/dept\.manager/.test(read("src/team/AGENTS.md")), "team AGENTS.md must state that the manager index is derived back from the member table");
	assert(/const delivered = await (?:this|hooks)\.deliverHandover\(dept\.name\)/.test(runtime), "recall / reappointment must retry the handover");
});

// "Departments are standing headcount" is spread across README / tui AGENTS / boss prompts / hire parameter docs;
// any one of them falling back to the old wording ("a department is just a grouping label", "full-screen frame")
// teaches the boss the wrong practice again.
check("Consistency: standing departments and the status-bar UI agree across README, AGENTS.md, prompts and tool descriptions", () => {
	assert(
		!/整屏幕框/.test(readme) && !/full-screen frame (?:ui|interface)/i.test(readme),
		"README must no longer call itself a full-screen-frame UI",
	);
	assert(/单行状态条|single-line status bar/i.test(readme), "README's status line must be described as a single-line status bar");
	assert(
		/部门是\*\*常驻编制\*\*|Departments are \*\*standing headcount\*\*/i.test(readme),
		"README must state that departments are standing headcount",
	);
	assert(!/部门只是标签/.test(readme), "README must no longer say “a department is just a label”");
	const tuiAgents = read("src/tui/AGENTS.md");
	const runtimeUi = read("src/tui/ui.ts");
	const rows = /MAX_PANEL_ROWS = (\d+)/.exec(runtimeUi)?.[1];
	assert(rows, "ui.ts must define MAX_PANEL_ROWS");
	for (const [label, text] of [["src/tui/AGENTS.md", tuiAgents], ["README", readme]]) {
		assert(
			new RegExp(`at most ${rows} lines`).test(text),
			`${label}'s plan-box row cap must match MAX_PANEL_ROWS`,
		);
		assert(
			/plan box/i.test(text) && text.includes("/steward status"),
			`${label} must state that the panel shows the boss plan box and the full roster lives in /steward status`,
		);
	}
	const orgAxioms = read("src/prompts/org-axioms.md");
	const wfControls = read("src/prompts/wf-controls.md");
	const expandOrg = (src, goalScope, singleShortcutScope) =>
		src
			.replaceAll("{{orgAxioms}}", () => orgAxioms.replaceAll("{{goalScope}}", () => goalScope))
			.replaceAll("{{wfControls}}", () => wfControls.replaceAll("{{singleShortcutScope}}", () => singleShortcutScope));
	const bossRules = expandOrg(read("src/prompts/boss.md"), "root", '"boss" root or trivial 1-hop calls');
	const bossStaffing = `${read("src/prompts/staffing-empty.md")}\n${read("src/prompts/staffing-existing.md")}`;
	const managerRules = expandOrg(read("src/prompts/manager.md"), "parent", "trivial 1-hop calls");
	assert(!/这批活的分组名/.test(bossRules) && !/batch group name/i.test(bossRules), "the boss prompt must no longer call a department “a grouping name for this batch of work”");
	assert(
		`${bossRules}\n${bossStaffing}`.toLowerCase().includes("standing department"),
		"the boss prompt or the staffing guide must state that departments are standing departments",
	);
	assert(bossRules.includes("create_wf") && managerRules.includes("create_wf"), "the boss and manager prompts must state that dispatch and rework use create_wf");
	assert(bossRules.includes("finish_wf") && managerRules.includes("finish_wf"), "the boss and manager prompts must state that settlement uses finish_wf");
	assert(!bossRules.includes("rework_task") && !managerRules.includes("rework_task"), "the boss and manager prompts must not keep the retired rework_task tool");
	assert(!read("src/workflow/brief.ts").includes("</steward-map>") && !read("src/workflow/brief.ts").includes("extractFileOutlines"), "brief.ts must no longer auto-inject steward-map");
	const bossTalk = read("src/tools/boss/talk.ts");
	const memberTalk = read("src/tools/member/talk.ts");
	const orgSchemas = read("src/tools/org-tool-schemas.ts");
	assert(
		orgSchemas.includes("bossTalkParametersSchema") &&
			orgSchemas.includes("memberTalkParametersSchema") &&
			orgSchemas.includes("wfId:") &&
			bossTalk.includes("bossTalkParametersSchema") &&
			memberTalk.includes("memberTalkParametersSchema"),
		"the boss and member talk tools must share org-tool-schemas with an optional wfId",
	);
	assert(bossTalk.includes('exposure: "model-only"') && memberTalk.includes('exposure: "model-only"'), "the boss and member talk tools must be marked model-only");
	assert(bossTalk.includes("blockedByDraft") && orgSchemas.includes("TALK_MAX_CHARS"), "the talk tools must carry the draft gate and the shared length guard");
	assert(read("src/tools/boss/get-wf.ts").includes('params.section ?? "assigned"'), "boss get_wf must default to assigned");
	// Formal task delivery moved to the dedicated `deliver` tool (`DELIVERABLE_MAX_CHARS = 8_000`, `DELIVERABLE_INLINE_MAX_CHARS = 1_000`);
	// `report` stays strictly for mid-task progress/blocker updates and refuses `kind="done"`.
	const memberDeliver = read("src/tools/member/deliver.ts");
	const workflowDeliverable = read("src/workflow/deliverable.ts");
	assert(
		workflowDeliverable.includes("DELIVERABLE_MAX_CHARS = 8_000") &&
			workflowDeliverable.includes("DELIVERABLE_INLINE_MAX_CHARS = 1_000") &&
			memberDeliver.includes("validateDeliverable") &&
			memberDeliver.includes('exposure: "model-only"'),
		"the deliverable budget (8000 cap / 1000 inline) must be enforced at runtime by deliverable.ts and deliver.ts",
	);
	// Doc side of the same rule: neither README / docs/*.md / src/**/AGENTS.md may keep the retired 300-character budget,
	// and README / docs/TASK-MODEL.md / src/tools/member/AGENTS.md must all document the 8,000-char deliver cap and 1,000-char inline threshold.
	const docScope = trackedFiles().filter((file) => file.endsWith(".md") && (file === "README.md" || file.startsWith("docs/") || (file.startsWith("src/") && file.endsWith("AGENTS.md"))));
	const docScopeText = docScope.map(read).join("\n");
	assert(
		!/300 字内|300 字|within 300 characters/.test(docScopeText),
		"README / docs/*.md / src/**/AGENTS.md must not write the retired 300-character done budget",
	);
	const deliverableBudgetDocs = ["README.md", "docs/TASK-MODEL.md", "src/tools/member/AGENTS.md"].map(read);
	assert(
		deliverableBudgetDocs.filter(
			(doc) =>
				/8[_,]?000[- ]character|8[_,]?000\s*chars/i.test(doc) &&
				/1[_,]?000[- ]character|1[_,]?000\s*chars/i.test(doc),
		).length === deliverableBudgetDocs.length,
		"README.md, docs/TASK-MODEL.md, and src/tools/member/AGENTS.md must all state the 8,000-char deliver cap and 1,000-char inline threshold",
	);
	// Rework cap: the code is REWORK_MAX_CHARS=2400 (rack-protocol.ts); docs must not keep the retired 1200.
	const reworkDocs = [
		"README.md",
		...readdirSync(join(root, "docs")).map((name) => `docs/${name}`),
	].map(read).join("\n");
	assert(
		!/限 1200 字内|within 1200 characters/.test(reworkDocs),
		"docs must state the 2400-character rework_task body cap (the retired 1200 must be gone)",
	);
	const hireTool = read("src/tools/hire-schema.ts");
	assert(!/分组名，按任务内容起/.test(hireTool) && !/batch group name/i.test(hireTool), "the hire tool description must no longer call a department a grouping name");
	assert(/standing (?:functional )?department name/.test(hireTool), "the hire department description must say standing functional department name");
	assert(
		!read("src/tools/boss/fire.ts").includes("same generation continues"),
		"the fire tool description must not contradict H3 generation isolation",
	);
	const costAgents = read("src/tui/cost/AGENTS.md");
	assert(costAgents.includes("member codename") && costAgents.includes("6 tabs"), "src/tui/cost/AGENTS.md must state the 6 tabs and the member-codename display rule");
	const viewDoc = read("docs/VIEW.md");
	assert(!/\|\s*`\?`\s*\|\s*帮助/.test(viewDoc) && viewDoc.includes("| `h` |") && viewDoc.includes("| `k` |") && viewDoc.includes("| `p` |") && viewDoc.includes("timeline.jsonl"), "docs/VIEW.md must stay in sync with h help, k task panel, p plan tab and timeline.jsonl persistence");
});

// The view-doc gate only checks the existing key table and the README plan entry: it avoids banning ordinary phrases
// like "dispatch relationship / wait relationship" across the whole file, and it does not bind the doc check to
// production-code syntax details.
check("view: the five task-panel tabs in the key table match the README plan entry", () => {
	const viewDoc = read("docs/VIEW.md");
	const tabs = ["Tasks", "Waiting", "Plans", "History", "Workflows"];
	const rows = viewDoc.split("\n").filter((line) => line.trimStart().startsWith("| `"));
	const row = (key) => rows.find((line) => line.trimStart().startsWith(`| \`${key}\` |`));
	const violations = [];
	const kRow = row("k");
	if (!kRow) violations.push("missing the `k` task-panel row");
	else
		for (let i = 0; i < tabs.length; i += 1) {
			const cell = `\`${i + 1}\` ${tabs[i]}`;
			if (!kRow.includes(cell)) violations.push(`the k row misses ${cell}`);
		}
	const allRow = row("1`～`5");
	if (!allRow) violations.push("missing the `1`～`5` direct tab-jump row");
	else for (const tab of tabs) if (!allRow.includes(tab)) violations.push(`the 1～5 row misses ${tab}`);
	const arrowsRow = row("←` / `→");
	if (!arrowsRow) violations.push("missing the `←` / `→` row");
	else {
		if (!/five tabs|五页签/.test(arrowsRow)) violations.push("the ←/→ row does not cover the five tabs");
		for (const tab of tabs) if (!arrowsRow.includes(tab)) violations.push(`the ←/→ row misses ${tab}`);
	}
	const pRow = row("p");
	if (!pRow || !/\[3\] (?:计划|Plans?)/.test(pRow)) violations.push("the p row does not point at [3] Plans");
	const wRow = row("w");
	if (!wRow || !/\[5\] (?:工作流|Workflows?)/.test(wRow)) violations.push("the w row does not point at [5] Workflows");
	if (rows.some((line) => line.trimStart().startsWith("| `空格` |")))
		violations.push("the key table must not still list the removed space-key relationship lines");
	assert(violations.length === 0, `docs/VIEW.md key table does not match the five-tab contract: ${violations.join("; ")}`);

	const planLines = readme
		.split("\n")
		.filter((line) => line.includes("/steward plan") || (line.includes("/steward view") && line.includes("`p`")));
	assert(planLines.length > 0, "README must keep the plan entry documented");
	for (const line of planLines) {
		assert(
			!line.includes("[2] 执行计划") && !line.includes("「执行计划」页签") && !/\[2\] execution plan/i.test(line),
			`the README plan entry must not keep the old tab: ${line}`,
		);
		assert(/\[3\] 计划|\[3\] Plans?/i.test(line), `the README plan entry must point at [3] Plans: ${line}`);
	}
});

// The resolution table must be linked from README, otherwise nobody knows it exists.
check("Resolution table: README links docs/REVIEW-RESOLUTION.md", () => {
	assert(readme.includes("docs/REVIEW-RESOLUTION.md"), "README must link the resolution table");
	assert(readme.includes("pnpm check:docs"), "docs must state that this table is verified by check:docs");
});

// Migration two-track period: once a domain moves into `test/`, its old `.mjs` must be deleted (the legacy runner
// auto-discovered by directory, so deleting is the exit), and every original case name must still be there so a
// migration cannot drop or rename cases.
check("Migration: migrated domains left the legacy runner and every case name is preserved", () => {
	for (const domain of migratedDomains) {
		assert(existsSync(join(root, domain.file)), `migrated domain file is missing: ${domain.file}`);
		const text = read(domain.file);
		// The count accepts `it(...)` plus `it.each(...)(...)` (one registration each) but ignores `it.skip` / `it.skipIf` / `it.todo`.
		const registered = countItRegistrations(text);
		assert(
			registered === domain.cases.length,
			`${domain.file} registers ${registered} cases while the migration list has ${domain.cases.length}`,
		);
		for (const name of domain.cases) assert(text.includes(`it("${name}"`), `${domain.file} is missing the original case: ${name}`);
	}
});

// Only active cases may exist: an exclusive (`it.only`) suppresses every sibling case, an expected-failure (`it.fails`)
// pins a known-broken case, and skipped/pending variants hide work. They never count toward the baseline (see
// `countItRegistrations`), and they are rejected here so a green run cannot hide them either.
// `it.concurrent` / `it.sequential` / `it.runIf` are legal active forms (they change how or under which condition a case
// runs), so only the inactive set and unknown modifiers are offenders; this covers `if (cond) it.only(...)` and
// `it.each(cases).only(...)` as well, because the shared scan reads the whole chain instead of the line start.
check("Single track: test files register only active cases (no it.only / it.fails / it.skip / it.todo)", () => {
	const offenders = testScripts.flatMap((file) =>
		itRegistrationModifiers(read(file))
			.filter((modifier) => !ACTIVE_IT_MODIFIERS.includes(modifier))
			.map((modifier) => `${file}: it.${modifier}`),
	);
	assert(
		offenders.length === 0,
		`inactive registrations must not exist in test/: ${offenders.join(", ")} (offenders are any modifier outside the active set ${ACTIVE_IT_MODIFIERS.join("/")}, so ${INACTIVE_IT_MODIFIERS.join("/")} and unknown modifiers all fail: it.only hides sibling cases, it.fails pins a known-broken case, and skip/todo variants hide work — whether they sit at statement start, inside an if, or after .each(...))`,
	);
	for (const file of testScripts) {
		const text = read(file);
		const registered = countItRegistrations(text);
		assert(
			registered > 0 || !text.includes("describe("),
			`${file} has a describe(...) block but no active it(...) case; a skipped-only file must be deleted instead`,
		);
	}
});

// The closing gate table verifies "measured count >= documented baseline", and the unit row is the *latest measured
// count* ("baseline = the latest measured floor"). Be precise about what `>=` does and does not enforce:
// - additions may exceed the row and still pass; bumping the row in the same change (`pnpm unit` prints the live count)
//   is a review convention, not something this check can enforce — a forgotten bump stays green;
// - deletions always drop the count below the pinned floor and fail `pnpm check:docs` right away, so lowering the row is
//   always a deliberate, reviewed edit paired with a reconciliation of what disappeared.
// `>=` (instead of `==`) is exactly what keeps parallel worktrees that only *add* cases green before their bump lands;
// a worktree that only deletes cases always fails. This row is a deletion alarm, not a per-file integrity guarantee —
// that job belongs to the single-track rule and the migrated-domain case-name check above.
check("Resolution table: gate-table baselines do not exceed measured counts", () => {
	const table = read("docs/REVIEW-RESOLUTION.md");
	// Single track: the measured count only counts `it(...)` registrations in `test/**/*.test.ts`.
	const unitCount = testScripts.reduce((sum, file) => sum + countItRegistrations(read(file)), 0);
	// The check:docs row counts statement-level `check(...)` registrations through the shared, comment/string-aware
	// counter: a commented-out or quoted `check(` can never inflate it, and the tail self-consistency gate below proves
	// every counted registration actually executed.
	const docsCount = countCheckRegistrations(read("scripts/check-docs.mjs"));
	const e2eCount = (read("scripts/e2e-tui.py").match(/^\s+add\(/gm) ?? []).length;
	const latestIdx = table.lastIndexOf("## This Round's Closing Gates");
	assert(latestIdx >= 0, "the resolution table is missing the “This Round's Closing Gates” section");
	const latestSection = table.slice(latestIdx);
	const parseBaseline = (re, label) => {
		const match = re.exec(latestSection);
		assert(match, `the gate table is missing the ${label} baseline row`);
		return Number(match[1]);
	};
	const unitBaseline = parseBaseline(/\|\s*`pnpm unit`\s*\|\s*≥\s*(\d+)\s*(?:项|tests)/i, "pnpm unit");
	const docsBaseline = parseBaseline(/\|\s*`pnpm check:docs`\s*\|\s*≥\s*(\d+)\s*(?:项|checks)/i, "pnpm check:docs");
	const e2eBaseline = parseBaseline(/\|\s*`pnpm e2e --budget 340`\s*\|\s*(?:≥\s*)?(\d+)\s*PASS/, "pnpm e2e --budget 340");
	assert(unitCount >= unitBaseline, `measured unit count (${unitCount}) is below the pinned gate-table baseline (${unitBaseline}): deletions must be reconciled and the row lowered in the same change (additions may sit above it until their bump lands)`);
	assert(docsCount >= docsBaseline, `measured check:docs count (${docsCount}) is below the gate-table baseline (${docsBaseline}); doc assertions may have been deleted by mistake`);
	assert(e2eCount >= e2eBaseline, `measured e2e count (${e2eCount}) is below the gate-table baseline (${e2eBaseline}); end-to-end cases may have been deleted by mistake`);
});

// codemode boundary symmetry + subprocess-pool concurrency passthrough, so no side becomes asymmetric again and no
// default 2-worker pool starves members of the same rack.
check("codemode: the exposure:model-only matrix is symmetric on both sides and the rack passes PI_CODEMODE_MAX_WORKERS through", () => {
	const modelOnlyFiles = [
		"src/tools/wait.ts",
		"src/tools/boss/hire.ts",
		"src/tools/boss/fire.ts",
		"src/tools/boss/dept.ts",
		"src/tools/boss/pool.ts",
		"src/tools/boss/worktree.ts",
		"src/tools/boss/bg-task.ts",
		"src/tools/boss/board.ts",
		"src/tools/boss/note.ts",
		"src/tools/boss/plan.ts",
		"src/tools/boss/pause.ts",
		"src/tools/boss/resume.ts",
		"src/tools/boss/create-wf.ts",
		"src/tools/boss/update-wf.ts",
		"src/tools/boss/finish-wf.ts",
		"src/tools/boss/talk.ts",
		"src/tools/member/hire.ts",
		"src/tools/member/fire.ts",
		"src/tools/member/dept.ts",
		"src/tools/member/pool.ts",
		"src/tools/member/worktree.ts",
		"src/tools/member/bg-task.ts",
		"src/tools/member/board.ts",
		"src/tools/member/note.ts",
		"src/tools/member/plan.ts",
		"src/tools/member/create-wf.ts",
		"src/tools/member/update-wf.ts",
		"src/tools/member/finish-wf.ts",
		"src/tools/member/deliver.ts",
		"src/tools/member/talk.ts",
		"src/tools/member/report.ts",
	];
	for (const file of modelOnlyFiles) {
		assert(read(file).includes('exposure: "model-only"'), `${file} must declare exposure: "model-only"`);
	}
	for (const openFile of ["src/tools/boss/get-wf.ts", "src/tools/member/get-wf.ts"]) {
		assert(!read(openFile).includes('exposure: "model-only"'), `${openFile} is a pure read-only query tool and must stay open to codemode scripts`);
	}
	const hostSrc = read("src/rack/host.ts");
	assert(hostSrc.includes("export function rackSpawnEnv("), "src/rack/host.ts must export rackSpawnEnv()");
	assert(hostSrc.includes("PI_CODEMODE_MAX_WORKERS"), "src/rack/host.ts must pass PI_CODEMODE_MAX_WORKERS through according to rackSize");
});

// Tool-contract symmetry and anti-misuse guards: unified wf-* tools / report.kind / note / wait / boss plan.
check("Tool contracts: unified create_wf/update_wf/finish_wf/get_wf, required report.kind, note prepends by default with taskId, wait and boss plan aligned", () => {
	const orgAxioms = read("src/prompts/org-axioms.md");
	const wfControls = read("src/prompts/wf-controls.md");
	const expandOrg = (src, goalScope, singleShortcutScope) =>
		src
			.replaceAll("{{orgAxioms}}", () => orgAxioms.replaceAll("{{goalScope}}", () => goalScope))
			.replaceAll("{{wfControls}}", () => wfControls.replaceAll("{{singleShortcutScope}}", () => singleShortcutScope));
	const bossRules = expandOrg(read("src/prompts/boss.md"), "root", '"boss" root or trivial 1-hop calls');
	const managerRules = expandOrg(read("src/prompts/manager.md"), "parent", "trivial 1-hop calls");
	assert(bossRules.includes("create_wf") && managerRules.includes("create_wf"), "the boss and manager rules must both use create_wf");
	assert(read("src/tools/boss/create-wf.ts").includes('name: "create_wf"'), "the boss side is missing the create_wf tool");
	assert(read("src/tools/member/create-wf.ts").includes('name: "create_wf"'), "the member side is missing the create_wf tool");
	assert(read("src/tools/boss/update-wf.ts").includes('name: "update_wf"'), "the boss side is missing the update_wf tool");
	assert(read("src/tools/member/update-wf.ts").includes('name: "update_wf"'), "the member side is missing the update_wf tool");
	assert(read("src/tools/boss/finish-wf.ts").includes('name: "finish_wf"'), "the boss side is missing the finish_wf tool");
	assert(read("src/tools/member/finish-wf.ts").includes('name: "finish_wf"'), "the member side is missing the finish_wf tool");
	assert(read("src/tools/boss/get-wf.ts").includes('name: "get_wf"'), "the boss side is missing the get_wf tool");
	assert(read("src/tools/member/get-wf.ts").includes('name: "get_wf"'), "the member side is missing the get_wf tool");
	assert(!existsSync(join(root, "src/tools/boss/rework-task.ts")) && !existsSync(join(root, "src/tools/member/rework-task.ts")), "retired rework-task tools must remain absent");
	assert(
		read("docs/TASK-MODEL.md").includes("create_wf") && read("docs/TASK-MODEL.md").includes("finish_wf"),
		"TASK-MODEL must document the unified create_wf and finish_wf primitives",
	);
	const reportSrc = read("src/tools/member/report.ts");
	assert(/kind:\s*Type\.Enum\(\["progress",\s*"blocker"\]/.test(reportSrc), "report.ts kind must be a required Type.Enum([\"progress\", \"blocker\"]) (never Type.Optional)");
	assert(!/params\.kind\s*\?\?\s*"blocker"/.test(reportSrc), "report.ts must not default back to blocker");
	const deliverSrc = read("src/tools/member/deliver.ts");
	assert(deliverSrc.includes('name: "deliver"') && /summary:\s*Type\.String/.test(deliverSrc), "deliver.ts must register the deliver tool with a required summary field");
	const orgSchemas = read("src/tools/org-tool-schemas.ts");
	const bossNote = read("src/tools/boss/note.ts");
	const memberNote = read("src/tools/member/note.ts");
	assert(
		orgSchemas.includes("bossNoteParametersSchema") &&
			orgSchemas.includes("target:") &&
			orgSchemas.includes("text:") &&
			orgSchemas.includes("wfId:") &&
			orgSchemas.includes("mode:") &&
			orgSchemas.includes('"prepend"') &&
			bossNote.includes("bossNoteParametersSchema") &&
			memberNote.includes("memberNoteParametersSchema"),
		"boss/note.ts and member/note.ts must share org-tool-schemas ({ target, text, wfId?, mode?: \"prepend\" | \"replace\" })",
	);
	assert(!/\bcontent:\s*Type\.String/.test(bossNote), "boss/note.ts must not keep the old content parameter");
	const waitSrc = read("src/tools/wait.ts");
	assert(waitSrc.includes('role === "boss"') && waitSrc.includes('mode="all"'), "wait.ts must explain the tasks / mode=\"all\" relationship correctly for boss and member");
	const bossPlan = read("src/tools/boss/plan.ts");
	assert(
		bossPlan.includes("bossPlanParametersSchema") && /\bwfId:\s*Type\.Optional/.test(orgSchemas),
		"boss/plan.ts must use bossPlanParametersSchema with an optional wfId parameter",
	);
});

// Rule word-budget and historical-drift wording regression gate: prompts must not bloat again or bring retired wording back.
check("Anti-drift: rule lengths stay within the SSOT budget and cleaned-up drift wording does not come back", () => {
	assert(!read("src/workflow/readonly.ts").includes("计划确认"), "src/workflow/readonly.ts must not keep the old “计划确认” wording");
	assert(!read("src/AGENTS.md").includes("计划确认"), "src/AGENTS.md must not keep the old “计划确认” wording");
	const memberCreateWf = read("src/tools/member/create-wf.ts");
	// The English side needs word boundaries: `includes("nag")` would also hit management/manager, which are perfectly legal.
	assert(!memberCreateWf.includes("催办") && !/\bnag(?:ging)?\b/i.test(memberCreateWf), "src/tools/member/create-wf.ts must not contain the “催办” wording that breaks the four prohibitions");
	assert(
		!memberCreateWf.includes("其他部门现任部长") && !memberCreateWf.includes("manager of another department"),
		"src/tools/member/create-wf.ts must describe tree-shaped department authority, not “the sitting manager of another department”",
	);
	const workerRules = read("src/prompts/worker.md");
	assert(!workerRules.includes("pnpm unit") && !workerRules.includes("pnpm check"), "src/prompts/worker.md must not hardcode this repo's pnpm commands");
	const orgAxioms = read("src/prompts/org-axioms.md");
	const wfControls = read("src/prompts/wf-controls.md");
	const expandOrg = (src, goalScope, singleShortcutScope) =>
		src
			.replaceAll("{{orgAxioms}}", () => orgAxioms.replaceAll("{{goalScope}}", () => goalScope))
			.replaceAll("{{wfControls}}", () => wfControls.replaceAll("{{singleShortcutScope}}", () => singleShortcutScope));
	const expandedBoss = expandOrg(read("src/prompts/boss.md"), "root", '"boss" root or trivial 1-hop calls');
	const expandedManager = expandOrg(read("src/prompts/manager.md"), "parent", "trivial 1-hop calls");
	const budgets = [
		["src/prompts/boss.md (expanded)", expandedBoss.length, 3300],
		["src/prompts/manager.md (expanded)", expandedManager.length, 3600],
		["src/prompts/org-axioms.md", orgAxioms.length, 1600],
		["src/prompts/wf-controls.md", wfControls.length, 800],
		["src/prompts/staffing-empty.md", read("src/prompts/staffing-empty.md").length, 1500],
		["src/prompts/staffing-existing.md", read("src/prompts/staffing-existing.md").length, 1500],
		["src/prompts/member.md", read("src/prompts/member.md").length, 4700],
		["src/prompts/worker.md", read("src/prompts/worker.md").length, 2500],
		["src/prompts/reviewer.md", read("src/prompts/reviewer.md").length, 2500],
		["src/prompts/explorer.md", read("src/prompts/explorer.md").length, 2300],
	];
	for (const [label, len, maxChars] of budgets) {
		assert(len <= maxChars, `${label} has ${len} characters, over the SSOT budget of ${maxChars}`);
	}

	// Single-source anti-drift gate: shared prompt partials and shared tool-spec modules must remain the sole
	// source of truth so Boss and Manager copies can never drift back into duplicated literals.
	assert(
		read("src/prompts/boss.md").includes("{{orgAxioms}}") &&
			read("src/prompts/boss.md").includes("{{wfControls}}") &&
			read("src/prompts/manager.md").includes("{{orgAxioms}}") &&
			read("src/prompts/manager.md").includes("{{wfControls}}"),
		"boss.md and manager.md must both compose from shared {{orgAxioms}} and {{wfControls}} partials",
	);
	assert(
		orgAxioms.includes("context-aware") &&
			orgAxioms.includes("zero-bias") &&
			orgAxioms.includes("<=1 standing `explorer`") &&
			orgAxioms.includes("temporary: true"),
		"src/prompts/org-axioms.md must define context-aware reviewer, zero-bias explorer, standing explorer cap, and temporary: true bursts",
	);
	for (const [file, specModule] of [
		["src/tools/boss/hire.ts", "hire-schema"],
		["src/tools/member/hire.ts", "hire-schema"],
		["src/tools/boss/pool.ts", "pool-schema"],
		["src/tools/member/pool.ts", "pool-schema"],
		["src/tools/boss/create-wf.ts", "wf-schema"],
		["src/tools/member/create-wf.ts", "wf-schema"],
		["src/tools/boss/update-wf.ts", "wf-schema"],
		["src/tools/member/update-wf.ts", "wf-schema"],
		["src/tools/boss/finish-wf.ts", "wf-schema"],
		["src/tools/member/finish-wf.ts", "wf-schema"],
		["src/tools/boss/get-wf.ts", "wf-schema"],
		["src/tools/member/get-wf.ts", "wf-schema"],
		["src/tools/boss/dept.ts", "org-tool-schemas"],
		["src/tools/member/dept.ts", "org-tool-schemas"],
		["src/tools/boss/fire.ts", "org-tool-schemas"],
		["src/tools/member/fire.ts", "org-tool-schemas"],
		["src/tools/boss/note.ts", "org-tool-schemas"],
		["src/tools/member/note.ts", "org-tool-schemas"],
		["src/tools/boss/bg-task.ts", "org-tool-schemas"],
		["src/tools/member/bg-task.ts", "org-tool-schemas"],
		["src/tools/boss/board.ts", "org-tool-schemas"],
		["src/tools/member/board.ts", "org-tool-schemas"],
		["src/tools/boss/plan.ts", "org-tool-schemas"],
		["src/tools/member/plan.ts", "org-tool-schemas"],
		["src/tools/boss/talk.ts", "org-tool-schemas"],
		["src/tools/member/talk.ts", "org-tool-schemas"],
		["src/tools/boss/worktree.ts", "org-tool-schemas"],
		["src/tools/member/worktree.ts", "org-tool-schemas"],
	]) {
		assert(read(file).includes(specModule), `${file} must import its shared schema/docs from ${specModule} instead of duplicating them`);
	}
	// Vertical SSOT anti-drift gate: tool schemas stay pure parameter contracts & recipient whitelists, never duplicating
	// system-prompt role essays, workflow JSON examples, or member.md rules.
	const hireSchema = read("src/tools/hire-schema.ts");
	assert(
		!hireSchema.includes("context-aware") && !hireSchema.includes("zero-bias"),
		"src/tools/hire-schema.ts must not duplicate org-axioms.md role-selection essays",
	);
	assert(
		!read("src/tools/wf-schema.ts").includes("Building blocks:"),
		"src/tools/wf-schema.ts must not duplicate wf-controls.md JSON building-block examples",
	);
	assert(
		!read("src/prompts/member.md").includes("{{talkScope}}") && !read("src/prompts/roles.ts").includes("talkScope"),
		"talk recipient whitelists must live solely in org-tool-schemas.ts (not duplicated in roles.ts / member.md)",
	);
	assert(
		!/Use report for progress,.*submission/i.test(read("src/tools/org-tool-schemas.ts")),
		"org-tool-schemas.ts talkToolDocs must not keep retired 'report for ... submission' wording",
	);
	assert(
		!read("src/tools/member/report.ts").includes("non-interrupting"),
		"src/tools/member/report.ts must not contradict member.md by calling progress 'non-interrupting'",
	);
	const rawManagerMd = read("src/prompts/manager.md");
	assert(
		!rawManagerMd.includes("/tmp") && !rawManagerMd.includes("Match the user/task language"),
		"src/prompts/manager.md is embedded in member.md and must not duplicate member.md's /tmp or language rules",
	);
});

// This round's refactor contract gate: unified wf-* tools, member sync RPC, the direct-command gate, empty-shell
// dissolution, the two-layer merge strategy and first-section preamble alignment.
check("Anti-drift: unified wf primitives, member sync RPC, direct-command gate, empty-shell dissolution, two-layer squash merge and first-section preamble alignment all agree", () => {
	const taskModel = read("docs/TASK-MODEL.md");
	const toolsAgents = read("src/tools/AGENTS.md");
	const protocol = read("src/rack/rack-protocol.ts");
	const authz = read("src/team/authz.ts");
	const roster = read("src/workflow/runtime-roster.ts");
	const memberCwd = read("src/rack/member-cwd.ts");
	const worktreeSrc = read("src/workflow/worktree.ts");

	for (const [label, doc] of [["README.md", readme], ["docs/DESIGN.md", design], ["docs/TASK-MODEL.md", taskModel]]) {
		assert(doc.includes("create_wf") && doc.includes("finish_wf"), `${label} must document the unified create_wf / finish_wf primitives`);
		assert(doc.includes("member_rpc"), `${label} must document the member sync request-response channel member_rpc`);
		assert(!/对 `pending_review` 工单打回会改写账本|打回 `pending_review` 工单会重激活账本|打回 `pending_review` 工单时在同一账本/.test(doc), `${label} must not attribute ledger reactivation of a pending_review send-back to the talk tool`);
		assert(!/默认 `kind: "blocker"`/.test(doc), `${label} must not say report defaults to kind: "blocker" (it is required now)`);
	}
	assert(readme.includes("squash") && design.includes("squash"), "README and DESIGN must document the root main branch squash single-linear-commit default");
	assert(readme.includes("dissolve") && design.includes("dissolve"), "README and DESIGN must document dept(dissolve) empty-shell department dissolution");
	assert(
		!toolsAgents.includes("`create_task`、`board`、`note` 对脚本开放") && !/create_(?:task|wf)[^.\n]*open[^.\n]*codemode/i.test(toolsAgents),
		"src/tools/AGENTS.md must not claim create_wf/board/note are open to codemode scripts",
	);

	assert(protocol.includes('kind: "create_wf"') && protocol.includes('kind: "finish_wf"'), "rack-protocol.ts must define create_wf / finish_wf member RPC payloads");
	assert(protocol.includes('type: "member_rpc"') && protocol.includes('type: "member_rpc_reply"'), "rack-protocol.ts must define the member_rpc / member_rpc_reply sync frames");
	assert(authz.includes("export function checkBossDirectCommandGate"), "authz.ts must export checkBossDirectCommandGate");
	assert(roster.includes("dissolveEmptyDepartment("), "runtime-roster.ts must implement dissolveEmptyDepartment");
	assert(memberCwd.includes("export const ROLE_PREAMBLES") && memberCwd.includes("export function overrideSystemPreambleSections"), "member-cwd.ts must export ROLE_PREAMBLES and overrideSystemPreambleSections");
	assert(worktreeSrc.includes('"--squash"') && worktreeSrc.includes("SQUASH_MSG"), "worktree.ts must support --squash merges and SQUASH_MSG conflict detection");
});

// The repo map really lives at the state root `paths.root/map.md` (default team `.pi/steward/`, named team `teams/<name>/`):
// hardcoding `.pi/steward/map.md` sends members to the wrong file inside a named team, so this pins the rule.
check("Repo map: docs must point at the state root `<paths.root>/map.md` and must not hardcode `.pi/steward/map.md`", () => {
	const promptFiles = readdirSync(join(root, "src/prompts"), { withFileTypes: true })
		.filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
		.map((entry) => `src/prompts/${entry.name}`);
	for (const file of ["README.md", "docs/DESIGN.md", ...promptFiles]) {
		assert(
			!read(file).includes("`.pi/steward/map.md`"),
			`${file} still hardcodes the repo map as \`.pi/steward/map.md\` (it lives under the state root paths.root; a named team uses teams/<name>/)`,
		);
	}
	for (const file of ["README.md", "docs/DESIGN.md"]) {
		assert(read(file).includes("<paths.root>/map.md"), `${file} must state that the repo map lives at the state root: <paths.root>/map.md`);
	}
});

// Team-scoped state lives under `.pi/steward/teams/<name>/` (default `teams/default/`), so docs and prompts that
// spell `.pi/steward/agents|members|logs|board.md|tasks.json|...` without the team prefix send readers of a named
// team to the wrong file. Project-wide exceptions stay legal: the shared config, `active-team`, `tmp/`, the global
// crash log and the project-level `agents/boss.md` fallback. Member deliverables additionally need `members/<dir>/`.
check("Team state: docs, module docs, root AGENTS and prompts must not hardcode team-scoped paths at the project root", () => {
	// Walk every repository AGENTS.md (root, scripts, src and nested module dirs) but never the user's `.pi/` runtime tree.
	const ignoredAgentsDirs = new Set([".git", ".pi", "node_modules", "dist", "coverage"]);
	const walkAgentsDocs = (dir) =>
		readdirSync(join(root, dir), { withFileTypes: true }).flatMap((entry) => {
			const rel = dir ? `${dir}/${entry.name}` : entry.name;
			if (entry.isDirectory()) return ignoredAgentsDirs.has(entry.name) ? [] : walkAgentsDocs(rel);
			return entry.name === "AGENTS.md" ? [rel] : [];
		});
	const agentsDocs = new Set(walkAgentsDocs(""));
	// A temporary copy seam lets the regression test inject a stale root AGENTS.md without mutating the checkout.
	const extraAgentsFile = process.env.PI_CHECK_DOCS_EXTRA_AGENTS_FILE;
	if (extraAgentsFile) agentsDocs.add(extraAgentsFile);
	const files = [
		"README.md",
		"README.zh-CN.md",
		...readdirSync(join(root, "docs"), { withFileTypes: true })
			.filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
			.map((entry) => `docs/${entry.name}`),
		...readdirSync(join(root, "src/prompts"), { withFileTypes: true })
			.filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
			.map((entry) => `src/prompts/${entry.name}`),
		...agentsDocs,
	];
	for (const file of files) {
		const text = isAbsolute(file) ? readFileSync(file, "utf8") : read(file);
		for (const hit of teamStatePathHits(text)) {
			assert(false, `${file}:${hit} hardcodes team-scoped state at the project root; use .pi/steward/teams/<name>/...`);
		}
	}
	for (const file of ["README.md", "README.zh-CN.md", "src/prompts/member.md"]) {
		assert(
			read(file).includes("members/<dir>/deliverables/"),
			`${file} must spell member deliverables as members/<dir>/deliverables/<taskId>.v<N>.md`,
		);
	}
});

// Repository-wide conflict-marker scan: a `<<<<<<< ` / `=======` / `>>>>>>> ` left behind while resolving a merge
// by hand can reach a commit, and tsc/biome/unit never look at it: only a human grep would (README.md and
// docs/DESIGN.md leaked this before).
// The scanned scope is **every Git-tracked file** (including `.github/workflows`, configs and `test/` fixtures);
// no directory is excluded any more: a real conflict inside a unit-test fixture is just as bad a commit.
// Rules (be honest about them): the 7-char `<<<<<<< ` open marker and the 7-char `>>>>>>> ` close marker are reported
// **independently** (a stray leftover must be caught too); only the 7-char `=======` separator is judged per block:
// reported only when an open marker came before it (an `=======` outside a block may be a setext underline or banner).
// Inline mentions (inside a line of prose) and runs of 8+ marker characters are not conflicts.
const conflictMarkerHits = (file, text) => {
	const hits = [];
	let open = false;
	for (const [index, raw] of text.split("\n").entries()) {
		const line = raw.replace(/\r$/, "").trimEnd();
		if (line.startsWith("<<<<<<< ")) {
			open = true;
			hits.push(`${file}:${index + 1}`);
		} else if (open && line === "=".repeat(7)) {
			// The separator only counts as a conflict inside a block: outside it may be a setext underline or banner.
			hits.push(`${file}:${index + 1}`);
		} else if (line.startsWith(">>>>>>> ")) {
			open = false;
			hits.push(`${file}:${index + 1}`);
		}
	}
	return hits;
};

const conflictScanTargets = (repoRoot = root) => trackedFiles(repoRoot);

// Read the text of a tracked file; non-regular files (symlinks, directory / submodule gitlinks) are not followed,
// and binaries (containing NUL) are not split into lines.
const readTrackedText = (repoRoot, file) => {
	const abs = join(repoRoot, file);
	let stat;
	try {
		stat = lstatSync(abs);
	} catch {
		// gitlink (a submodule path often has no working-tree entry at all) and friends: nothing to scan, skip instead of failing.
		return undefined;
	}
	if (!stat.isFile()) return undefined;
	let buffer;
	try {
		buffer = readFileSync(abs);
	} catch (error) {
		throw new Error(`cannot read the tracked file ${file}: ${error.message}`);
	}
	if (buffer.includes(0)) return undefined;
	return buffer.toString("utf8");
};

const scanConflictMarkers = (repoRoot = root) =>
	conflictScanTargets(repoRoot).flatMap((file) => {
		const text = readTrackedText(repoRoot, file);
		return text === undefined ? [] : conflictMarkerHits(file, text);
	});

check("Repository: no tracked file may keep unresolved conflict markers (workflow/config/test fixtures included, binary-safe)", () => {
	const targets = conflictScanTargets();
	assert(
		["README.md", "package.json", "biome.json"].every((file) => targets.includes(file)) &&
			targets.some((file) => file.startsWith(".github/workflows/")) &&
			targets.some((file) => file.startsWith("test/helpers/")),
		`the conflict-marker scope is missing entries (it must cover workflow/config/unit-test fixtures): ${targets.length} files`,
	);
	const hits = scanConflictMarkers();
	assert(hits.length === 0, `Git conflict markers left behind (an unfinished merge): ${hits.join(", ")}`);
});

// Synthetic-git-repo self-test: the real repo has no conflicts, so a throwaway repo pins “hit”, “no false positive”
// and “untracked is not scanned” in one go.
// Note: marker strings are always built with repeat, never written as line-start literals in this file (this file is
// inside the scanned scope itself).
// The fixture's git operations only touch the throwaway repo's index (init/add/update-index), never commit: no
// dependency on user hooks, signing or identity config.
check("Repository: conflict-marker gate self-test (a synthetic git repo hits workflow/config/test fixtures; setext, inline, 8-char runs, non-regular files and untracked files stay clean)", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-conflict-selftest-"));
	try {
		const write = (file, lines) => {
			const abs = join(dir, file);
			mkdirSync(dirname(abs), { recursive: true });
			writeFileSync(abs, lines.join("\n"));
		};
		const git = (...args) =>
			execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: "pipe", env: sanitizedGitEnv() });
		const mark = (char) => char.repeat(7);
		const block = (label) => [
			`${mark("<")} ${label}`,
			"conflict payload",
			mark("="),
			`${mark(">")} other`,
		];
		const conflictedFiles = [
			".github/workflows/ci.yml",
			"package.json",
			"test/helpers/fixture.ts",
		];
		for (const file of conflictedFiles) write(file, block("HEAD"));
		// Legal literals: setext underline, inline mention, 8-char marker runs.
		write("docs/guide.md", [
			"Title",
			mark("="),
			"Body",
			`Body ${mark("<")} is only a quote`,
			"=".repeat(8),
			`${"<".repeat(8)} even longer`,
		]);
		// Binary: contains NUL bytes; skipped, so parsing does not blow up and nothing is falsely reported.
		write("assets/blob.bin", ["\u0000" + mark("<") + " HEAD", "\u0000" + mark(">") + " other"]);
		// Untracked: carries a conflict block too, but never entered the index, so it is out of scope.
		write("untracked.md", block("HEAD"));
		git("init", "-q");
		git("add", ...conflictedFiles, "docs/guide.md", "assets/blob.bin");
		// Non-regular files: a symlink (pointing at a legal in-repo file, so following it would false-positive) and a
		// submodule gitlink (no real directory in the worktree): both must be skipped, not crash and not false-positive.
		const symlinkFiles = [];
		if (process.platform !== "win32") {
			symlinkSync("test/helpers/fixture.ts", join(dir, "link.md"));
			git("add", "link.md");
			symlinkFiles.push("link.md");
		}
		git("update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},vendor/sub`);

		// Rule self-test (be honest about it): line-start open/close markers are reported at once, only `=======` is block-scoped.
		assert(
			conflictMarkerHits("<lone-open>", [`${mark("<")} HEAD`, "Body"].join("\n")).length === 1,
			"a lone open marker (no separator / no close) must be caught",
		);
		assert(
			conflictMarkerHits("<lone-close>", ["Body", `${mark(">")} other`].join("\n")).length === 1,
			"a lone close marker must be caught",
		);
		assert(
			conflictMarkerHits("<lone-separator>", ["Title", mark("="), "Body"].join("\n")).length === 0,
			"a `=======` outside a block (setext) must not false-positive",
		);
		assert(
			conflictMarkerHits("<full-block>", block("HEAD").join("\n")).length === 3,
			"a complete conflict block must yield 3 line numbers (open, separator, close)",
		);

		// Foreground env isolation: forge GIT_DIR / GIT_WORK_TREE / GIT_INDEX_FILE pointing at the real repo, and the
		// scan must still only look at the throwaway repo (otherwise `git ls-files` would treat the real repo's files as targets).
		const savedEnv = {};
		try {
			for (const [key, value] of Object.entries({
				GIT_DIR: join(root, ".git"),
				GIT_WORK_TREE: root,
				GIT_INDEX_FILE: join(root, ".git", "index"),
			})) {
				savedEnv[key] = process.env[key];
				process.env[key] = value;
			}
			const targets = conflictScanTargets(dir);
			assert(
				conflictedFiles.every((file) => targets.includes(file)),
				`self-test precondition: the three conflicted files must be in the index: ${targets.join(",")}`,
			);
			assert(!targets.includes("README.md"), `a forged GIT_DIR must not reach the real repo: ${targets.join(",")}`);
			assert(!targets.includes("untracked.md"), "untracked files must stay out of the scan");
			assert(
				(targets.includes("vendor/sub") && (symlinkFiles.length === 0 || targets.includes("link.md"))),
				`self-test precondition: non-regular files must have entered the index: ${targets.join(",")}`,
			);
			const hits = scanConflictMarkers(dir);
			const hitFiles = [...new Set(hits.map((hit) => hit.slice(0, hit.lastIndexOf(":"))))].sort();
			assert(
				JSON.stringify(hitFiles) === JSON.stringify([...conflictedFiles].sort()),
				`self-test: exactly the three workflow/config/test files must be hit: ${JSON.stringify(hitFiles)}`,
			);
			assert(
				hits.length === conflictedFiles.length * 3,
				`self-test: each conflict block must yield 3 line numbers (open, separator, close): ${JSON.stringify(hits)}`,
			);
			assert(
				!hits.some(
					(hit) =>
						hit.startsWith("docs/guide.md") ||
						hit.startsWith("assets/") ||
						hit.startsWith("untracked") ||
						hit.startsWith("vendor/") ||
						symlinkFiles.some((file) => hit.startsWith(file)),
				),
				`self-test: setext/inline/8-char/binary/non-regular/untracked must not false-positive: ${JSON.stringify(hits)}`,
			);
		} finally {
			for (const [key, value] of Object.entries(savedEnv)) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

/**
 * Where a `/` may legally begin a regex literal instead of being a division: an expression start. The previous
 * non-blank character decides — one of `( = , : [ ! & | ? { } ; return` (plus the unary / operator siblings) or
 * nothing at all — otherwise the `/` is division and scanning simply moves on. A `)` always ends an expression here
 * (`(a) / b` is division); the one `)` that starts a statement — a control-statement header close (`if (…) /re/`,
 * `while (…) /re/`, `for (…) /re/`, `with (…) /re/`) — is tracked by the caller's code-state paren stack instead.
 * `++`/`--` are postfix expression ends (`count++ / 2` is division), while a single binary/unary `+`/`-` still leaves
 * the operand slot open (`prefix + /x"y/` starts a regex); identifiers (non-keywords), `)`, `]`, digits and quotes
 * likewise end an expression and stay division.
 * `text` must be the comment-blanked view of the source (same indexes), otherwise a comment right before the `/`
 * (a block or line comment preceding `/["']/`) leaks its last character into the lookback and makes the matcher
 * read a division, desynchronising every later string/template frame (fail-open).
 */
const REGEX_START_PUNCTUATION = new Set(["(", "=", ",", ":", "[", "!", "&", "|", "?", "{", "}", ";", "+", "-", "*", "%", "<", ">", "~", "^"]);
const REGEX_START_KEYWORDS = ["return", "typeof", "case", "in", "of", "delete", "void", "do", "else", "yield", "await", "new"];
/** Statement keywords whose parenthesised header may be followed directly by a regex-starting statement. */
const CONTROL_HEADER_KEYWORDS = new Set(["if", "while", "for", "with"]);
/** True when the word starting at `wordStart` is preceded (skipping whitespace) by a property-access dot, also `?.`. */
const isPropertyAccessWord = (text, wordStart) => {
	let p = wordStart - 1;
	while (p >= 0 && /\s/.test(text[p])) p -= 1;
	return p >= 0 && text[p] === ".";
};
/** Word immediately before `index` (skipping whitespace), with the property-access `.` guard applied. */
const precedingWord = (text, index) => {
	let cursor = index;
	while (cursor > 0 && /\s/.test(text[cursor - 1])) cursor -= 1;
	const end = cursor;
	while (cursor > 0 && /[A-Za-z0-9_$]/.test(text[cursor - 1])) cursor -= 1;
	if (cursor === end) return undefined;
	if (isPropertyAccessWord(text, cursor)) return undefined;
	return { word: text.slice(cursor, end), start: cursor };
};
/** Whether the `(` at `index` opens a control-statement header (`if (…)`, `for await (…)`, …). */
const opensControlHeader = (text, index) => {
	const prev = precedingWord(text, index);
	if (!prev) return false;
	if (CONTROL_HEADER_KEYWORDS.has(prev.word)) return true;
	if (prev.word === "await") {
		const beforeAwait = precedingWord(text, prev.start);
		return beforeAwait?.word === "for";
	}
	return false;
};
/** True when the `!` at `bangIndex` is a postfix TypeScript non-null assertion (the token before it ends an expression). */
const endsExpressionBeforeBang = (text, bangIndex) => {
	let before = bangIndex - 1;
	while (before >= 0 && /\s/.test(text[before])) before -= 1;
	if (before < 0) return false;
	const prev = text[before];
	if (/[A-Za-z0-9_$]/.test(prev)) {
		let start = before;
		while (start > 0 && /[A-Za-z0-9_$]/.test(text[start - 1])) start -= 1;
		const word = text.slice(start, before + 1);
		// A keyword-named property (`obj.return! / 2`, `obj . return! / 2`) is an operand, so the `!` is postfix.
		if (isPropertyAccessWord(text, start)) return true;
		// A keyword cannot be the operand a postfix `!` binds to (`return !/re/`), so it stays a prefix logical not.
		return !REGEX_START_KEYWORDS.includes(word) && word !== "throw";
	}
	return prev === ")" || prev === "]" || prev === '"' || prev === "'" || prev === "`";
};
const regexCanStartAt = (text, index) => {
	let cursor = index - 1;
	while (cursor >= 0 && /\s/.test(text[cursor])) cursor -= 1;
	if (cursor < 0) return true;
	const previous = text[cursor];
	// Postfix `++`/`--` ends an expression (`count++ / 2` is division); a single binary/unary `+`/`-` leaves the
	// operand slot open (`prefix + /re/` starts a regex).
	if ((previous === "+" || previous === "-") && text[cursor - 1] === previous) return false;
	// Postfix TypeScript non-null assertion ends an expression (`value! / 2` is division); a prefix logical not still
	// leaves the operand slot open (`!/re/` starts a regex).
	if (previous === "!") return !endsExpressionBeforeBang(text, cursor);
	if (REGEX_START_PUNCTUATION.has(previous)) return true;
	if (/[A-Za-z_$]/.test(previous)) {
		const word = /[A-Za-z_$][A-Za-z0-9_$]*$/.exec(text.slice(0, cursor + 1))?.[0];
		if (word === undefined || !REGEX_START_KEYWORDS.includes(word)) return false;
		// A keyword-named property (`obj.return / 2`, `obj . return / 2`, `obj?.return / 2`) is an operand, not a keyword: division.
		const wordStart = cursor + 1 - word.length;
		return !isPropertyAccessWord(text, wordStart);
	}
	return false;
};

/**
 * String literals of a TypeScript source, with comments skipped: only literals are judged (Chinese comments are
 * comment-level drift, not model-facing text, so they must neither fail the gate nor be silently “cleaned” by it).
 * Regex literals are recognised (`/` at an expression start is scanned to its unescaped closing `/`, with `\` escapes
 * and `[...]` character classes handled), so a quote inside a regex (`/" /`) can no longer desynchronise the scan and
 * turn the gate into a silent no-op.
 * Templates use a code/template frame stack: `` `outer ${`inner`} tail` `` enters code at `${`, opens a nested
 * template for the inner literal, and resumes the outer template at the matching `}`. The old single-pass scan closed
 * the outer template at the first backtick it met, so Chinese inside a nested template was read as code and the gate
 * missed it. Interpolation is still code (strings/comments inside it are handled normally), so the stack is the
 * context truth rather than a quote/backtick parity guess.
 * A literal that is the argument of `Error(...)` is developer-facing copy rather than model-facing prompt text, so it
 * is skipped as well (that copy belongs to the human i18n track, not to the prompt SSOT). Only the literal `Error(`
 * call is exempt: other helper wrappers — `fail("…")`, `new TypeError("…")`, `assert("…")` — are deliberately **not**
 * exempt, so they surface as false positives instead of quietly loosening the gate.
 * Fail-closed: a string / template / regex / block comment / interpolation that does not close before EOF is pushed
 * to `broken` (the caller asserts on it) rather than skipped, so a half-parsed file can never make the gate green.
 * A `//` line comment is the one exception: reaching EOF without a trailing newline still ends it legally, so its
 * frame is dropped instead of being misreported as an unterminated block comment.
 */
const stringLiteralsOf = (text) => {
	const literals = [];
	const broken = [];
	// Comments blanked to spaces with identical indexes: regex-start lookback must read code tokens only, never comment text.
	const codeText = stripComments(text);
	/** `code` frames carry the brace depth of an ongoing `${...}` interpolation; the root code frame has depth 0. */
	const stack = [{ kind: "code", braces: 0, start: 0, parens: [] }];
	let index = 0;
	const closeLiteral = (frame) => literals.push({ value: frame.value, start: frame.start });
	while (index < text.length) {
		const top = stack[stack.length - 1];
		const char = text[index];
		const next = text[index + 1];
		if (top.kind === "code") {
			// Line and block comments win over `/` as a regex delimiter: `// …` never starts a regex.
			if (char === "/" && next === "/") {
				stack.push({ kind: "line", start: index });
				index += 2;
				continue;
			}
			if (char === "/" && next === "*") {
				stack.push({ kind: "block", start: index });
				index += 2;
				continue;
			}
			if (char === '"' || char === "'") {
				top.afterControlClose = false;
				stack.push({ kind: "string", quote: char, start: index, value: "" });
				index += 1;
				continue;
			}
			if (char === "`") {
				top.afterControlClose = false;
				stack.push({ kind: "template", start: index, value: "" });
				index += 1;
				continue;
			}
			if (char === "/" && (top.afterControlClose || regexCanStartAt(codeText, index))) {
				top.afterControlClose = false;
				stack.push({ kind: "regex", start: index, cls: false });
				index += 1;
				continue;
			}
			// Track code-state parens so a `)` closing a control header (`if (…) /re/`) is distinguished from a `)`
			// closing a call or grouping (`(a) / b` stays division). Comments and whitespace keep the flag alive.
			if (char === "(") {
				top.afterControlClose = false;
				top.parens.push(opensControlHeader(text, index));
				index += 1;
				continue;
			}
			if (char === ")") {
				top.afterControlClose = top.parens.pop() === true;
				index += 1;
				continue;
			}
			if (!/\s/.test(char)) top.afterControlClose = false;
			if (top.braces > 0) {
				if (char === "{") top.braces += 1;
				else if (char === "}") {
					top.braces -= 1;
					if (top.braces === 0) {
						stack.pop();
						// The interpolation is over: the template it belonged to resumes after this brace.
						stack.push({ kind: "template", start: index + 1, value: "" });
						index += 1;
						continue;
					}
				}
			}
			index += 1;
			continue;
		}
		if (top.kind === "line") {
			if (char === "\n") stack.pop();
			index += 1;
			continue;
		}
		if (top.kind === "block") {
			if (char === "*" && next === "/") {
				stack.pop();
				index += 2;
				continue;
			}
			index += 1;
			continue;
		}
		if (top.kind === "string") {
			if (char === "\\") {
				top.value += text.slice(index, index + 2);
				index += 2;
				continue;
			}
			if (char === top.quote) {
				closeLiteral(top);
				stack.pop();
				index += 1;
				continue;
			}
			top.value += char;
			index += 1;
			continue;
		}
		if (top.kind === "template") {
			if (char === "\\") {
				top.value += text.slice(index, index + 2);
				index += 2;
				continue;
			}
			if (char === "`") {
				closeLiteral(top);
				stack.pop();
				index += 1;
				continue;
			}
			if (char === "$" && next === "{") {
				// The segment before `${` is a literal and the template pauses; interpolation code resumes the
				// template only after its matching brace, so the paused frame must be popped (not left underneath).
				closeLiteral(top);
				stack.pop();
				stack.push({ kind: "code", braces: 1, start: index + 2, resumeTemplate: true, parens: [] });
				index += 2;
				continue;
			}
			top.value += char;
			index += 1;
			continue;
		}
		// Regex literal body: quotes and backticks inside it never open a literal.
		if (char === "\n") {
			// A regex literal cannot span lines; a stray opener (or a mis-detected division) ends at the newline.
			stack.pop();
			index += 1;
			continue;
		}
		if (char === "\\") {
			index += 2;
			continue;
		}
		if (char === "[") top.cls = true;
		else if (char === "]") top.cls = false;
		else if (char === "/" && !top.cls) stack.pop();
		index += 1;
		continue;
	}
	for (const frame of stack) {
		if (frame.kind === "code") {
			if (frame.braces > 0) broken.push({ kind: "unterminated template interpolation", start: frame.start });
			continue;
		}
		// A line comment ends at the newline or at EOF: a file without a trailing newline is legal, not half-parsed.
		if (frame.kind === "line") continue;
		const kind =
			frame.kind === "string"
				? "unterminated string literal"
				: frame.kind === "template"
					? "unterminated template literal"
					: frame.kind === "regex"
						? "unterminated regex literal"
						: "unterminated block comment";
		broken.push({ kind, start: frame.start });
	}
	return { literals, broken };
};
// Phase 5F anti-regression: `src/prompts/**` is the model-side prompt SSOT and stays English; Chinese may only go
// through `src/i18n` or the human `renderResult` card track, never back into the prompt templates or the prompt
// literals, otherwise the EN/ZH tracks blend together again. The `.md` templates are judged as raw text (they are
// pure prose), while the prompt-assembly sources (`roles.ts` / `boss.ts` / `template.ts` …) are judged **only** by
// their string literals, so Chinese comments there neither fail the gate nor get silently “cleaned” by it.
check("Prompts: src/prompts/*.md text and prompt-assembly *.ts literals stay English (no Chinese regression)", () => {
	const dir = join(root, "src/prompts");
	const cjk = /[\u3400-\u9fff\uf900-\ufaff]/;
	const files = readdirSync(dir, { withFileTypes: true })
		.filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
		.map((entry) => entry.name);
	assert(files.length > 0, "src/prompts/ should hold prompt templates");
	for (const file of files) {
		const hit = cjk.exec(readFileSync(join(dir, file), "utf8"));
		assert(
			!hit,
			`src/prompts/${file} contains Chinese “${hit?.[0]}”: prompts are the model-side SSOT and must stay English (human copy goes through src/i18n or renderResult cards)`,
		);
	}
	const sources = readdirSync(dir, { recursive: true }).filter((file) => file.endsWith(".ts"));
	assert(sources.length >= 3, `src/prompts/ should hold the prompt-assembly sources (found ${sources.length})`);
	// A temporary extra-source seam lets the regression test inject a probe outside the checkout instead of writing
	// into the real `src/prompts/` directory (which would pollute the working tree on crash or signal).
	const sourceFiles = sources.map((file) => ({ path: join(dir, file), label: `src/prompts/${file}` }));
	const extraSource = process.env.PI_CHECK_DOCS_EXTRA_PROMPT_FILE;
	if (extraSource) {
		sourceFiles.push({ path: extraSource, label: isAbsolute(extraSource) ? extraSource : `src/prompts/${extraSource}` });
	}
	const hits = [];
	// Fail-closed report: a half-parsed file must never make the gate green, so the scanner's own location is named.
	const scannerLine = read("scripts/check-docs.mjs")
		.split("\n")
		.findIndex((line) => line.includes("const stringLiteralsOf")) + 1;
	for (const { path: sourcePath, label } of sourceFiles) {
		const text = readFileSync(sourcePath, "utf8");
		const { literals, broken } = stringLiteralsOf(text);
		for (const problem of broken) {
			const line = text.slice(0, problem.start).split("\n").length;
			assert(
				false,
				`${problem.kind} in ${label}:${line} (offset ${problem.start}) never closes before EOF; scripts/check-docs.mjs:${scannerLine} refuses to skip it (fail-closed)`,
			);
		}
		for (const literal of literals) {
			// Developer-facing `Error(...)` copy is out of scope: it is human copy, not model-facing prompt text.
			// Other helper wrappers stay in scope on purpose (see the scanner's doc comment).
			if (/\bError\(\s*$/.test(text.slice(Math.max(0, literal.start - 40), literal.start))) continue;
			const hit = cjk.exec(literal.value);
			if (!hit) continue;
			const line = text.slice(0, literal.start).split("\n").length;
			hits.push(`${label}:${line} “${hit[0]}”`);
		}
	}
	assert(
			hits.length === 0,
			`Chinese inside prompt literals (prompt text is the model-side SSOT and must stay English): ${hits.join(", ")}`,
	);
});

// Self-check of this file's own contract comments: two lines pin real Chinese contracts (the `--部门` flag alias and
// the `<部门名>` usage placeholders) that a later English-isation pass must not “translate away”, otherwise the
// department-name gate above silently stops sampling those arguments.
check("check:docs self-check: the two Chinese contract comments naming --部门 and <部门名> are still present", () => {
	const self = read("scripts/check-docs.mjs");
	const commentLines = self.split("\n").filter((line) => line.trimStart().startsWith("// "));
	for (const needle of ["--部门/--dept arguments", "<部门名> / <部门名|direct> in usage lines"]) {
		assert(
			commentLines.some((line) => line.includes(needle)),
			`scripts/check-docs.mjs lost its Chinese contract comment naming “${needle}” (it pins a real flag alias / usage placeholder and must stay verbatim)`,
		);
	}
});

// Permanent anti-regression gate for the i18n migration: prompts, test titles, assertion messages, code comments and
// the English docs are English now, so the only Chinese left in the tree is data that legitimately carries it
// (bilingual UI payloads, CJK width / surrogate fixtures, non-ASCII department names and aliases, and the legacy
// session/history compatibility parsers). Everything outside that allowlist fails closed.
check("i18n: test titles, comments, English docs, and test CJK allowlist stay clean", () => {
	const CJK = /[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]/u;
	const walkTree = (dir) =>
		readdirSync(join(root, dir), { withFileTypes: true }).flatMap((entry) => {
			const rel = `${dir}/${entry.name}`;
			return entry.isDirectory() ? walkTree(rel) : [rel];
		});
	// Comments only: a regex/string/template-aware scan skips literals (including quotes inside regex literals), so
	// bilingual payloads never look like comments and `/['"]/; // Chinese` still reports the trailing comment.
	const commentHits = (file, text, { language = "ts", exempt = () => false } = {}) => {
		const hits = [];
		for (const comment of codeComments(text, { language })) {
			const segment = comment.text;
			if (!CJK.test(segment) || exempt(segment)) continue;
			hits.push(`${file}:${comment.line} “${segment.trim().split("\n")[0].slice(0, 60)}”`);
		}
		return hits;
	};

	// (a) Every it / test / describe title under `test/**/*.test.ts` is English (the allowlisted files keep their
	// Chinese in payloads, never in titles). The AST scan also sees curried registrations like `it.each([1])("title", fn)`.
	const titleHits = [];
	for (const file of testScripts) {
		for (const title of registrationTitles(read(file))) if (CJK.test(title)) titleHits.push(`${file}: ${title.slice(0, 60)}`);
	}
	assert(titleHits.length === 0, `it/test/describe titles must stay English: ${titleHits.join(" | ")}`);

	// (b) Every `//`, `/* */` and `#` comment under `src/`, `test/` and `scripts/`. The one exemption is this file's own
	// `--部门` / `<部门名>` contract comments: they pin a real flag alias and usage placeholder and must stay verbatim.
	const exemption = (segment) => segment.includes("--部门") || segment.includes("<部门名>");
	const commentCheckHits = [];
	for (const dir of ["src", "test", "scripts"]) {
		for (const file of walkTree(dir)) {
			if (!/\.(ts|mjs|py)$/.test(file)) continue;
			const exempt = file === "scripts/check-docs.mjs" ? exemption : () => false;
			commentCheckHits.push(...commentHits(file, read(file), { language: file.endsWith(".py") ? "python" : "ts", exempt }));
		}
	}
	assert(commentCheckHits.length === 0, `code comments must stay English: ${commentCheckHits.join(" | ")}`);

	// (c) The English docs: every `docs/*.md` and every `src/**/AGENTS.md`.
	const docHits = [
		...walkTree("docs").filter((file) => file.endsWith(".md")),
		...walkTree("src").filter((file) => /AGENTS\.md$/.test(file)),
	].filter((file) => CJK.test(read(file)));
	assert(docHits.length === 0, `English docs must not contain Chinese: ${docHits.join(", ")}`);

	// (d) The explicit allowlist of files under `test/` allowed to keep Chinese string literals: bilingual i18n
	// fixtures, CJK display-width / surrogate cases, non-ASCII department names, paths and CLI aliases, the
	// legacy-compat parsers that must keep reading old Chinese data, and the shared helpers/fixtures those cases
	// build on. Every `.ts` / `.js` / `.mjs` file under `test/` is scanned (not only `*.test.ts`), so any other file
	// fails closed, and an allowlist entry that no longer carries Chinese fails too (otherwise the list rots into a
	// blanket exemption).
	const bilingualFixtures = new Set([
		"test/extension/boss-receipt-delivery.test.ts",
		"test/extension/command-help-i18n.test.ts",
		"test/extension/dept-dissolve-semantics.test.ts",
		"test/extension/dept-settings-clear.test.ts",
		"test/extension/init-template.test.ts",
		"test/extension/helpers/make-command-deps.ts",
		"test/extension/lang-hot-switch.test.ts",
		"test/extension/pause-target.test.ts",
		"test/extension/reload-and-input.test.ts",
		"test/extension/repo-map.test.ts",
		"test/extension/steward-bilingual.test.ts",
		"test/extension/team-recovery-degraded.test.ts",
		"test/extension/steward-command-ux.test.ts",
		"test/extension/worktree-commands.test.ts",
		"test/extension/worktree-probe-reporting.test.ts",
		"test/i18n/pick-lang.test.ts",
		"test/project/crash-log.test.ts",
		"test/project/invariants.test.ts",
		"test/project/paths-owner-file.test.ts",
		"test/prompts/prompts-and-stops.test.ts",
		"test/rack/host-human-text.test.ts",
		"test/rack/host-zh-original.ts",
		"test/rack/rack-routing.test.ts",
		"test/rack/role-label-bilingual.test.ts",
		"test/rack/trace-extract-pending-fold.test.ts",
		"test/team/approval-persona-redaction.test.ts",
		"test/team/authz.test.ts",
		"test/team/department-label-lang.test.ts",
		"test/team/department-name-normalization.test.ts",
		"test/team/department-roster.test.ts",
		"test/team/roster-hire-recall.test.ts",
		"test/team/roster-hire.test.ts",
		"test/team/roster-message-zh.test.ts",
		"test/team/suspend-recall.test.ts",
		"test/tools/tool-cards-i18n.test.ts",
		"test/tui/bg-overlay.test.ts",
		"test/tui/canvas-wide-grapheme-width.test.ts",
		"test/tui/cost-tab-copy.test.ts",
		"test/tui/cost-tab-mark-overlap.test.ts",
		"test/tui/cost-view.test.ts",
		"test/tui/dialog-hire-approval.test.ts",
		"test/tui/fault.test.ts",
		"test/tui/panel-render.test.ts",
		"test/tui/redaction-width.test.ts",
		"test/tui/settings-cli-duration.test.ts",
		"test/tui/settings-i18n.test.ts",
		"test/tui/view-boss-detail-i18n.test.ts",
		"test/tui/view-i18n.test.ts",
		"test/tui/view-panels.test.ts",
		"test/tui/view-persistence.test.ts",
		"test/tui/view-pool-render.test.ts",
		"test/tui/view-render.test.ts",
		"test/tui/wf-draw.test.ts",
		"test/workflow/board-and-inject-metrics.test.ts",
		"test/workflow/brief-goal-roundtrip.test.ts",
		"test/workflow/legacy-brief-roundtrip.test.ts",
		"test/workflow/message-zh-gate.test.ts",
		"test/workflow/message-zh.test.ts",
		"test/workflow/plan-gate.test.ts",
		"test/workflow/receipt-keys-bilingual.test.ts",
		"test/workflow/rework-generation-guard.test.ts",
		"test/workflow/rework-marker.test.ts",
		"test/workflow/scheduling-cost.test.ts",
		"test/workflow/task-model-tree.test.ts",
		"test/workflow/task-store-legacy-migration.test.ts",
		"test/workflow/task-store-ownership-cancel-barrier.test.ts",
		"test/workflow/worktree-a-class-english.test.ts",
		"test/workflow/_worktree-fixture.ts",
		"test/workflow/worktree-branch-cleanup.test.ts",
		"test/workflow/worktree-create-isolate-merge.test.ts",
		"test/workflow/worktree-dept-index-loss.test.ts",
		"test/workflow/worktree-dept-settle-policy.test.ts",
		"test/workflow/worktree-git-probe-failures.test.ts",
		"test/workflow/worktree-nested-department.test.ts",
	]);
	const testHits = walkTree("test")
		.filter((file) => /\.(?:ts|js|mjs)$/.test(file))
		.filter((file) => CJK.test(read(file)));
	const unlisted = testHits.filter((file) => !bilingualFixtures.has(file));
	assert(
		unlisted.length === 0,
		`these test files contain Chinese but are not on the bilingual/legacy-fixture allowlist: ${unlisted.join(", ")}`,
	);
	const stale = [...bilingualFixtures].filter((file) => !testHits.includes(file));
	assert(stale.length === 0, `these allowlisted test files carry no Chinese any more and must leave the allowlist: ${stale.join(", ")}`);
});

const RACK_ENTRY = "src/rack/rack.ts";
const STRIP_DYNAMIC_IMPORT_RE = /\bimport\(\s*["']([^"']+)["']\s*\)/g;
const isIdentChar = (ch) => /[A-Za-z0-9_$]/.test(ch ?? "");
const skipLineComment = (text, i) => {
	const end = text.indexOf("\n", i);
	return end === -1 ? text.length : end + 1;
};
const skipBlockComment = (text, i) => {
	const end = text.indexOf("*/", i);
	return end === -1 ? text.length : end + 2;
};
/** Skip a quoted literal starting at `start`; returns its end and raw contents. */
const skipQuoted = (text, start) => {
	const quote = text[start];
	let i = start + 1;
	while (i < text.length) {
		if (text[i] === "\\") i += 2;
		else if (text[i] === quote) return { end: i + 1, value: text.slice(start + 1, i) };
		else i += 1;
	}
	return { end: text.length, value: text.slice(start + 1) };
};
/** Skip a template literal including nested `${...}` code, so template bodies never look like source statements. */
const skipTemplate = (text, start) => {
	let i = start + 1;
	while (i < text.length) {
		const ch = text[i];
		if (ch === "\\") i += 2;
		else if (ch === "`") return i + 1;
		else if (ch === "$" && text[i + 1] === "{") i = skipTemplateInterpolation(text, i + 2);
		else i += 1;
	}
	return text.length;
};
const skipTemplateInterpolation = (text, start) => {
	let i = start;
	let depth = 1;
	while (i < text.length) {
		const ch = text[i];
		if (ch === "/" && text[i + 1] === "/") i = skipLineComment(text, i + 2);
		else if (ch === "/" && text[i + 1] === "*") i = skipBlockComment(text, i + 2);
		else if (ch === '"' || ch === "'") i = skipQuoted(text, i).end;
		else if (ch === "`") i = skipTemplate(text, i);
		else if (ch === "{") {
			depth += 1;
			i += 1;
		} else if (ch === "}") {
			depth -= 1;
			i += 1;
			if (depth === 0) return i;
		} else i += 1;
	}
	return text.length;
};
const nextNonSpace = (text, start) => {
	let i = start;
	while (i < text.length && /\s/.test(text[i])) i += 1;
	return i;
};
/** Next token offset skipping whitespace and comments (comments may sit between `type`, a binding and `from`). */
const nextCodeToken = (text, start) => {
	let i = start;
	while (i < text.length) {
		const ch = text[i];
		if (/\s/.test(ch)) {
			i += 1;
			continue;
		}
		if (ch === "/" && text[i + 1] === "/") {
			i = skipLineComment(text, i + 2);
			continue;
		}
		if (ch === "/" && text[i + 1] === "*") {
			i = skipBlockComment(text, i + 2);
			continue;
		}
		break;
	}
	return i;
};
/** Consume one static import/export statement clause; never crosses a `;`/newline into the next statement. */
const parseStaticClause = (text, start, initialSpecifier) => {
	let i = start;
	let braceDepth = 0;
	let specifier = initialSpecifier;
	let pendingFrom = false;
	while (i < text.length) {
		const ch = text[i];
		if (ch === "/" && text[i + 1] === "/") {
			i = skipLineComment(text, i + 2);
			continue;
		}
		if (ch === "/" && text[i + 1] === "*") {
			i = skipBlockComment(text, i + 2);
			continue;
		}
		if (ch === '"' || ch === "'") {
			const quoted = skipQuoted(text, i);
			if (pendingFrom && specifier === undefined) specifier = quoted.value;
			pendingFrom = false;
			i = quoted.end;
			continue;
		}
		if (ch === "`") {
			i = skipTemplate(text, i);
			continue;
		}
		if (ch === "{") {
			braceDepth += 1;
			i += 1;
			continue;
		}
		if (ch === "}") {
			braceDepth = Math.max(0, braceDepth - 1);
			i += 1;
			continue;
		}
		if (ch === ";" && braceDepth === 0) return { end: i + 1, specifier };
		if (ch === "\n" && braceDepth === 0) {
			if (specifier !== undefined) return { end: i + 1, specifier };
			const next = nextNonSpace(text, i + 1);
			const rest = text.slice(next, next + 24);
			const startsStatement = /^(?:import|export|const|let|var|function|class|interface|type|enum|namespace|declare|abstract|return|if|for|while|switch|try|throw)\b/.test(rest);
			if (next >= text.length || startsStatement) return { end: i + 1, specifier };
			i += 1;
			continue;
		}
		if (isIdentChar(ch) && !isIdentChar(text[i - 1])) {
			let j = i + 1;
			while (j < text.length && isIdentChar(text[j])) j += 1;
			const word = text.slice(i, j);
			if (word === "from" && braceDepth === 0) pendingFrom = true;
			i = j;
			continue;
		}
		i += 1;
	}
	return { end: text.length, specifier };
};
/** True when a `{ ... }` named clause has at least one specifier and every specifier uses an inline `type` modifier. */
const namedClauseIsTypeOnly = (text, braceStart) => {
	const nextToken = (start, limit) => {
		let i = start;
		while (i < limit) {
			const ch = text[i];
			if (/\s/.test(ch)) {
				i += 1;
				continue;
			}
			if (ch === "/" && text[i + 1] === "/") {
				i = Math.min(skipLineComment(text, i + 2), limit);
				continue;
			}
			if (ch === "/" && text[i + 1] === "*") {
				i = Math.min(skipBlockComment(text, i + 2), limit);
				continue;
			}
			break;
		}
		return i;
	};
	const isKeyword = (i, word) => text.startsWith(word, i) && !isIdentChar(text[i + word.length]);
	let i = braceStart + 1;
	let depth = 1;
	let segmentStart = i;
	let hasSpecifier = false;
	let allTypeOnly = true;
	const inspectSegment = (start, end) => {
		const tokenStart = nextToken(start, end);
		if (tokenStart >= end) return;
		hasSpecifier = true;
		if (isKeyword(tokenStart, "type")) {
			const afterType = nextToken(tokenStart + 4, end);
			if (afterType < end && !isKeyword(afterType, "as")) return;
		}
		allTypeOnly = false;
	};
	while (i < text.length) {
		const ch = text[i];
		if (ch === "/" && text[i + 1] === "/") {
			i = skipLineComment(text, i + 2);
			continue;
		}
		if (ch === "/" && text[i + 1] === "*") {
			i = skipBlockComment(text, i + 2);
			continue;
		}
		if (ch === '"' || ch === "'") {
			i = skipQuoted(text, i).end;
			continue;
		}
		if (ch === "`") {
			i = skipTemplate(text, i);
			continue;
		}
		if (ch === "{") {
			depth += 1;
			i += 1;
		} else if (ch === "}") {
			depth -= 1;
			if (depth === 0) {
				inspectSegment(segmentStart, i);
				return hasSpecifier && allTypeOnly;
			}
			i += 1;
		} else if (ch === "," && depth === 1) {
			inspectSegment(segmentStart, i);
			if (hasSpecifier && !allTypeOnly) return false;
			segmentStart = i + 1;
			i += 1;
		} else i += 1;
	}
	return false;
};
const parseStaticStatement = (text, start, keyword) => {
	let i = nextCodeToken(text, start + keyword.length);
	let typeOnly = false;
	if (text.startsWith("type", i) && !isIdentChar(text[i + 4])) {
		// `import type from "./m.js"` / `import type, { a } from "./m.js"` are value imports whose default binding is
		// named `type`; only a `type` modifier followed by `{` / `*` / an identifier that is then followed by `from` is
		// erased by the compiler. `export type` is type-only only for `{` / `*` (a type alias declaration is not a clause).
		const afterType = nextCodeToken(text, i + 4);
		const afterCh = text[afterType];
		let isTypeModifier = afterCh === "{" || afterCh === "*";
		if (!isTypeModifier && keyword === "import" && isIdentChar(afterCh)) {
			let bindingEnd = afterType + 1;
			while (bindingEnd < text.length && isIdentChar(text[bindingEnd])) bindingEnd += 1;
			const bindingName = text.slice(afterType, bindingEnd);
			const afterBinding = nextCodeToken(text, bindingEnd);
			if (bindingName === "from") {
				// `import type from "./m.js"` is a default value binding named `type` (the next token is a string);
				// `import type from from "./m.js"` is a type-only default binding named `from`.
				isTypeModifier = !(text[afterBinding] === '"' || text[afterBinding] === "'");
			} else {
				// Type-only default import: `import type X from` / `import type X, { ... } from`.
				const nextIsFrom = text.startsWith("from", afterBinding) && !isIdentChar(text[afterBinding + 4]);
				isTypeModifier = text[afterBinding] === "," || nextIsFrom;
			}
		}
		if (isTypeModifier) {
			typeOnly = true;
			i = afterType;
		}
	}
	if (keyword === "import") {
		if (text[i] === '"' || text[i] === "'") {
			const quoted = skipQuoted(text, i);
			const clause = parseStaticClause(text, quoted.end, quoted.value);
			return { ...clause, typeOnly };
		}
		if (text[i] === "(" || text[i] === ".") return null;
	} else if (text[i] !== "{" && text[i] !== "*") {
		return null;
	}
	if (!typeOnly && text[i] === "{" && namedClauseIsTypeOnly(text, i)) typeOnly = true;
	const clause = parseStaticClause(text, i, undefined);
	return { ...clause, typeOnly };
};
/** Value imports of a source file: `import type` / `export type` are erased by the compiler and must never enter the runtime graph. */
const stripTypesValueImports = (text) => {
	const out = [];
	let i = 0;
	while (i < text.length) {
		const ch = text[i];
		if (ch === "/" && text[i + 1] === "/") {
			i = skipLineComment(text, i + 2);
			continue;
		}
		if (ch === "/" && text[i + 1] === "*") {
			i = skipBlockComment(text, i + 2);
			continue;
		}
		if (ch === '"' || ch === "'") {
			i = skipQuoted(text, i).end;
			continue;
		}
		if (ch === "`") {
			i = skipTemplate(text, i);
			continue;
		}
		// Any statement boundary (start of file, after `;`/`}`/whitespace/comment), not only a physical line start:
		// `/* lead */ import ...`, `const x = 1; import ...` and `; import ...` are otherwise skipped wholesale.
		if (
			(i === 0 || (!isIdentChar(text[i - 1]) && text[i - 1] !== "." && text[i - 1] !== "#")) &&
			(text.startsWith("import", i) || text.startsWith("export", i))
		) {
			const keyword = text.startsWith("import", i) && !isIdentChar(text[i + 6])
				? "import"
				: text.startsWith("export", i) && !isIdentChar(text[i + 6])
					? "export"
					: null;
			if (keyword) {
				const parsed = parseStaticStatement(text, i, keyword);
				if (parsed) {
					if (!parsed.typeOnly && parsed.specifier !== undefined) out.push(parsed.specifier);
					i = parsed.end;
					continue;
				}
			}
		}
		i += 1;
	}
	for (const hit of text.matchAll(STRIP_DYNAMIC_IMPORT_RE)) out.push(hit[1]);
	return out;
};

/**
 * Direct-run gate linkage.
 *
 * `check:strip-types` is a static warm-up list, while the real gate is whatever Node loads when it imports `src/rack/rack.ts`;
 * the two drifted (a new value dependency such as `src/tools/member/report.ts -> src/workflow/report.ts` reached the runtime
 * graph without entering the list). The list is therefore derived from the entry file instead of maintained by hand: walk
 * rack.ts's relative **value** imports, require the `.ts` suffix rule on every edge, and assert the static list equals the closure.
 */
check("strip-types: package.json's check:strip-types list matches rack.ts's real .ts value-import closure", () => {
	const casesFile = process.env.PI_CHECK_DOCS_IMPORT_CASES;
	if (casesFile) {
		const cases = JSON.parse(readFileSync(casesFile, "utf8"));
		for (const probe of cases) {
			const actual = stripTypesValueImports(probe.source);
			assert(
				JSON.stringify(actual) === JSON.stringify(probe.expected),
				`${probe.name}: expected ${JSON.stringify(probe.expected)}, got ${JSON.stringify(actual)}`,
			);
		}
	}
	const command = pkg.scripts?.["check:strip-types"] ?? "";
	assert(
		command === "node --experimental-strip-types scripts/check-strip-types.mjs",
		`check:strip-types must run scripts/check-strip-types.mjs under --experimental-strip-types (got: ${command})`,
	);
	const runnerSource = read("scripts/check-strip-types.mjs");
	const listed = [...runnerSource.matchAll(/^\s*"(src\/[^"]+\.ts)",?\s*$/gm)].map((hit) => hit[1]);
	assert(listed.length > 0, "scripts/check-strip-types.mjs must keep a non-empty static STRIP_TYPES_MODULES list");
	assert(listed.length === new Set(listed).size, `check-strip-types.mjs lists a file twice: ${listed.join(", ")}`);

	const suffixViolations = [];
	const unreachable = [];
	const closure = [RACK_ENTRY];
	for (let index = 0; index < closure.length; index += 1) {
		for (const spec of stripTypesValueImports(read(closure[index]))) {
			if (!spec.startsWith(".")) continue;
			// `.ts` is the only legal relative value import: Node's erasure needs the explicit extension, and a bare or `.js` spec
			// resolves to nothing (or to a stale copy), which is exactly the failure mode this gate exists to catch.
			if (!spec.endsWith(".ts")) suffixViolations.push(`${closure[index]}: ${spec}`);
			const target = join(dirname(closure[index]), spec).replace(/\\/g, "/");
			if (!spec.endsWith(".ts") || !existsSync(join(root, target))) {
				unreachable.push(`${closure[index]}: ${spec}`);
				continue;
			}
			if (!closure.includes(target)) closure.push(target);
		}
	}
	assert(suffixViolations.length === 0, `relative value imports must keep the .ts suffix: ${suffixViolations.join(", ")}`);
	assert(unreachable.length === 0, `these relative value imports resolve to no file: ${unreachable.join(", ")}`);

	const stale = listed.filter((file) => !closure.includes(file));
	const absent = closure.filter((file) => !listed.includes(file));
	assert(stale.length === 0, `check:strip-types lists files outside rack.ts's value-import graph: ${stale.join(", ")}`);
	assert(
		absent.length === 0,
		`check:strip-types misses files in rack.ts's value-import graph (a new direct dependency would slip past the gate): ${absent.join(", ")}`,
	);
});

// Contract check for user-facing tool parameters and runtime display labels across README.md, README.zh-CN.md, and docs/TASK-MODEL.md
// so newer capabilities (`preview`, `format: "json"|"definition"`, linear worktree preview/merge, `[ORG]`, Allocation vs Execution,
// `AWAITING SETTLEMENT`, and `/steward cost` orchestration diagnostics) do not silently drift from live code.
check("README & docs: user-facing tool signatures and key display labels stay aligned with live runtime", () => {
	const readmeZh = read("README.zh-CN.md");
	const taskModel = read("docs/TASK-MODEL.md");
	const wfSchema = read("src/tools/wf-schema.ts");
	const bossWorktreeTool = read("src/tools/boss/worktree.ts");
	const settlementSummary = read("src/workflow/settlement-summary.ts");

	// Live source pins what the docs must reflect.
	assert(settlementSummary.includes("AWAITING SETTLEMENT"), "settlement-summary.ts must emit AWAITING SETTLEMENT");
	assert(/\bpreview:\s*Type\.Optional\(/.test(wfSchema), "wf-schema.ts must expose create_wf preview parameter");
	assert(/\bformat:\s*Type\.Optional\(/.test(wfSchema), "wf-schema.ts must expose get_wf format parameter");
	assert(/\bintegration:\s*Type\.Optional\(/.test(bossWorktreeTool), "worktree tool must expose integration parameter");
	assert(/\bunits:\s*Type\.Optional\(/.test(bossWorktreeTool), "worktree tool must expose units parameter");

	for (const [label, docText] of [
		["README.md", readme],
		["README.zh-CN.md", readmeZh],
	]) {
		assert(
			!docText.includes("`MERGE READY`"),
			`${label} still references stale \`MERGE READY\` instead of \`AWAITING SETTLEMENT\``,
		);
		assert(docText.includes("AWAITING SETTLEMENT"), `${label} must document AWAITING SETTLEMENT`);
		assert(docText.includes("preview: true"), `${label} must document create_wf({ preview: true })`);
		assert(docText.includes('format: "json"'), `${label} must document get_wf({ format: "json" })`);
		assert(docText.includes('format: "definition"'), `${label} must document get_wf({ format: "definition" })`);
		assert(docText.includes('strategy: "linear"') && docText.includes("units:") && docText.includes("integration: true"), `${label} must document worktree linear selective merge and integration preview`);
		assert(docText.includes("[ORG]"), `${label} must document the Tier-2 [ORG] overview tree`);
		assert(docText.includes("Allocation") && docText.includes("Execution"), `${label} must document the Allocation vs Execution distinction`);
		assert(
			docText.includes("/steward cost") && (docText.includes("orchestration") || docText.includes("编排流转")),
			`${label} must document /steward cost orchestration diagnostics`,
		);
	}

	assert(taskModel.includes("preview: true"), "docs/TASK-MODEL.md must document create_wf({ preview: true })");
	assert(taskModel.includes('format: "json"') && taskModel.includes('format: "definition"'), "docs/TASK-MODEL.md must document get_wf format json/definition");
	assert(taskModel.includes("AWAITING SETTLEMENT"), "docs/TASK-MODEL.md must document AWAITING SETTLEMENT");
	assert(taskModel.includes("[ORG]"), "docs/TASK-MODEL.md must document [ORG]");
	assert(taskModel.includes("Allocation") && taskModel.includes("Execution"), "docs/TASK-MODEL.md must document Allocation vs Execution");
});

// Self-verification: the gate table counted `check(...)` registrations, so every one of them must have executed. A
// registration inside an uncalled branch, or a counter drift, would otherwise leave the measured number self-certified.
check("Self-check: every counted check:docs registration executed exactly once", () => {
	const registered = countCheckRegistrations(read("scripts/check-docs.mjs"));
	// This very check is the last registration, and its own PASS/FAIL has not been counted yet.
	assert(
		passed + failed + 1 === registered,
		`${registered} check(...) registrations were counted but only ${passed + failed} ran (plus this self-check); every registration must execute`,
	);
});

if (verbose || failed > 0) console.log();
const total = passed + failed;
if (failed > 0) {
	console.log(`check:docs: ${passed} passed, ${failed} failed`);
	process.exit(1);
}
console.log(`check:docs: ${passed} of ${total} checks passed`);
