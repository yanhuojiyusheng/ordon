import { expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { ROLES, isRole, type Role } from "../../src/team/types.ts";

const srcRoot = join(import.meta.dirname, "../../src");
const metricsSource = readFileSync(join(srcRoot, "workflow/metrics.ts"), "utf8");
const usageSource = readFileSync(join(srcRoot, "workflow/task-usage.ts"), "utf8");
const tokenTraceSource = readFileSync(join(srcRoot, "workflow/token-trace.ts"), "utf8");
const teamSource = readFileSync(join(srcRoot, "team/team.ts"), "utf8");

/** Every `.ts` module under `src/` (prompts live in `.md`, so only code is scanned). */
function* findSources(dir: string): Generator<string> {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) yield* findSources(full);
		else if (entry.name.endsWith(".ts")) yield full;
	}
}

/** A literal list that spells the complete role set (the shape a copied whitelist takes). */
function fullRoleLists(source: string): string[] {
	return [...source.matchAll(/\[([^\]\n]*?)\]/g)]
		.map((m) => m[1] ?? "")
		.filter((body) => ROLE_NAMES.every((role) => body.includes(`"${role}"`) || body.includes(`'${role}'`)));
}

const ROLE_NAMES = ["boss", "manager", "worker", "reviewer", "explorer"] as const;

/** Every literal role list in a module, e.g. `["boss", "manager", ...]` or `new Set(["boss", ...])`. */
function literalRoleLists(source: string): string[] {
	return [...source.matchAll(/\[([^\]\n]*?["'](?:boss|manager|worker|reviewer|explorer)["'][^\]\n]*?)\]/g)].map((m) => m[0]);
}

it("role whitelist: `ROLES` is the single source of truth and both metrics readers validate through `isRole`", () => {
	expect(ROLES, "the role set must stay complete and ordered").toEqual(["boss", "manager", "worker", "reviewer", "explorer"]);
	for (const role of ROLES) expect(isRole(role), `${role} is a role`).toBe(true);
	for (const bogus of ["ghost", "review", "", undefined, null, 42, {}]) expect(isRole(bogus), `${String(bogus)} is not a role`).toBe(false);
});

it("role whitelist: task-usage no longer keeps its own copy of the role list", () => {
	// Red before the fix: `const VALID_ROLES = new Set<Role>(["boss", ...])` duplicated `ROLES` and could drift from it.
	expect(literalRoleLists(usageSource), "task-usage must not spell the role names itself").toEqual([]);
	expect(usageSource, "task-usage must import the shared guard").toContain("isRole");
	expect(usageSource, "the guard has to come from the role types module").toContain('from "../team/types.js"');
});

it("role whitelist: metrics validates role strings instead of casting them", () => {
	const casts = [...metricsSource.matchAll(/role[^\n]*as Role/g)].map((m) => m[0]);
	expect(casts, "no `as Role` cast may bypass the guard").toEqual([]);
	expect(metricsSource, "metrics must validate through the shared guard").toContain("isRole(");
	expect((metricsSource.match(/isRole\(/g) ?? []).length, "both the rollup reader and the detail parser need the guard").toBeGreaterThanOrEqual(2);
});

it("role whitelist: ROLES covers exactly the Role union", () => {
	const union = new Set<Role>(ROLES);
	expect(union.size, "no duplicate entries").toBe(ROLES.length);
	expect(ROLES.length, "five roles: boss/manager/worker/reviewer/explorer").toBe(5);
});

it("role whitelist: token-trace validates roles through the shared guard instead of casting", () => {
	// Red before the fix: `VALID_ROLES.has(rawAgent.role as Role)` kept a fourth copy of the role list plus a blind cast.
	expect(literalRoleLists(tokenTraceSource), "token-trace must not spell the role names itself").toEqual([]);
	expect([...tokenTraceSource.matchAll(/as Role\b/g)].map((m) => m[0]), "no `as Role` cast may bypass the guard").toEqual([]);
	expect(tokenTraceSource, "token-trace must import the shared guard").toContain('import { isRole, type Role } from "../team/types.js"');
	expect(tokenTraceSource, "the parsed agent role goes through the guard").toContain("isRole(rawAgent.role) ? rawAgent.role : \"worker\"");
});

it("role whitelist: the roster parser reuses the shared guard instead of keeping a private copy", () => {
	// Red before the fix: `team.ts` declared its own `KNOWN_ROLES` + `isRole`, so a sixth role added to `Role`/`ROLES`
	// would be rejected by roster parsing while metrics accepted it.
	expect(literalRoleLists(teamSource), "team.ts must not spell the role names itself").toEqual([]);
	expect(teamSource, "team.ts must not declare a private guard").not.toContain("function isRole(");
	expect(teamSource, "the roster parser imports the shared guard").toMatch(/import \{[^}]*\bisRole,/);
	// Red before the fix: `RESERVED_ROLE_NAMES` was a third copy of the role list inside the same file.
	expect(teamSource, "reserved names are derived from ROLES").toContain("new Set<string>(ROLES)");
	expect(teamSource, "the role error message reads ROLES").toContain("${ROLES.join(\"/\")}");
});

it("role whitelist: `src/team/types.ts` is the only module in `src/` that enumerates the full role set", () => {
	// Subsets (staff roles, assignable roles) are legitimate; a *complete* second list is the drift bug this rework closes.
	const offenders = [...findSources(srcRoot)].filter((file) => fullRoleLists(readFileSync(file, "utf8")).length > 0);
	expect(offenders.map((file) => relative(srcRoot, file)), "any second full role list is a drift bug").toEqual(["team/types.ts"]);
	expect([...findSources(srcRoot)].filter((f) => readFileSync(f, "utf8").includes("new Set<Role>(")), "no module may declare a typed role whitelist").toEqual([]);
});
