import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { validateNewPoolName } from "../../src/team/pool.ts";
import {
	addRecall,
	ensureDirs,
	fireMembers,
	hireMember,
	hireMembers,
	loadTeam,
	restoreMember,
	saveTeam,
	TeamError,
} from "../../src/team/team.ts";
import type { MemberPool } from "../../src/team/types.ts";
import { createPoolTool } from "../../src/tools/boss/pool.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";

const tmpDirs: string[] = [];
const runtimes: StewardRuntime[] = [];

afterEach(async () => {
	for (const rt of runtimes.splice(0)) {
		try {
			await rt.stopAndWait();
		} catch {
			// best effort
		}
	}
	for (const dir of tmpDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

function freshTeam(prefix: string) {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tmpDirs.push(dir);
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	return { dir, paths, team: loadTeam(paths) };
}

function captureThrow(fn: () => void): Error | undefined {
	try {
		fn();
		return undefined;
	} catch (error) {
		return error as Error;
	}
}

/** Attach a hand-written pool record (the pool tool needs a runtime, so unit-level cases seed `team.pools` directly). */
function seedPool(team: ReturnType<typeof loadTeam>, name: string, member: string): MemberPool {
	const pool: MemberPool = { name, role: "worker", department: "", members: [member], createdAt: new Date().toISOString() };
	team.pools = [...(team.pools ?? []), pool];
	return pool;
}

function git(cwd: string, args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function initGitRepo(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tmpDirs.push(dir);
	git(dir, ["init", "-b", "master"]);
	git(dir, ["config", "user.email", "test@example.com"]);
	git(dir, ["config", "user.name", "Test"]);
	writeFileSync(join(dir, "app.ts"), "export const v = 1;\n", "utf8");
	git(dir, ["add", "."]);
	git(dir, ["commit", "-m", "init"]);
	return dir;
}

it("namespace: hire rejects a member id or codename that collides with an existing pool name", () => {
	const { paths, team } = freshTeam("pool-ns-pool-first-");
	hireMembers(team, paths, [{ name: "w1", codename: "W1", role: "worker", department: "" }]);
	seedPool(team, "docs", "w1");
	seedPool(team, "Dana", "w1");

	const nameClash = captureThrow(() => hireMembers(team, paths, [{ name: "docs", codename: "Dana", role: "worker", department: "" }]));
	expect(nameClash, "hiring an id equal to an existing pool name must be rejected").toBeInstanceOf(TeamError);
	expect(nameClash?.message).toMatch(/member id "docs" collides with pool "docs"/);

	const codeClash = captureThrow(() => hireMembers(team, paths, [{ name: "w2", codename: "Dana", role: "worker", department: "" }]));
	expect(codeClash, "hiring a codename equal to an existing pool name must be rejected").toBeInstanceOf(TeamError);
	expect(codeClash?.message).toMatch(/codename "Dana" collides with pool "Dana"/);

	// The single-hire entry point must enforce the same namespace rule.
	const singleClash = captureThrow(() => hireMember(team, paths, { name: "docs", codename: "Dana", role: "worker", department: "" }));
	expect(singleClash, "hireMember must reject a pool-name collision too").toBeInstanceOf(TeamError);
	expect(singleClash?.message).toMatch(/collides with pool "docs"/);

	expect(Object.keys(team.members).sort(), "refused hires must leave the roster untouched").toEqual(["w1"]);
});

it("namespace: pool creation rejects a name colliding with an existing member id or codename", () => {
	const { paths, team } = freshTeam("pool-ns-member-first-");
	hireMembers(team, paths, [{ name: "docs", codename: "Dana", role: "worker", department: "" }]);

	const nameCheck = validateNewPoolName(team, "docs");
	expect(nameCheck.ok, "a pool name equal to an existing member id must be refused").toBe(false);
	expect(nameCheck.ok ? "" : nameCheck.reason).toMatch(/collides with existing member "docs"/);

	const codeCheck = validateNewPoolName(team, "Dana");
	expect(codeCheck.ok, "a pool name equal to an existing member codename must be refused").toBe(false);
	expect(codeCheck.ok ? "" : codeCheck.reason).toMatch(/collides with member codename "Dana"/);

	// Case-only variants must not slip through either side of the namespace.
	const caseCheck = validateNewPoolName(team, "DOCS");
	expect(caseCheck.ok, "a case-only variant of an existing member id must be refused").toBe(false);

	expect(validateNewPoolName(team, "writers").ok, "an unrelated pool name stays legal").toBe(true);
	expect(Object.keys(team.members), "validation must not mutate the roster").toEqual(["docs"]);
});

it("namespace: distinct member and pool names still hire and pool normally", async () => {
	const dir = initGitRepo("pool-ns-legal-");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "W1", role: "worker", department: "" }]);
	saveTeam(paths, team);

	const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => true, onWarning: () => {} });
	runtimes.push(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.runTask = async () => ({ status: "done", text: "done" });
	const poolTool = createPoolTool(() => rt);

	const created = await poolTool.execute(
		"p",
		{ action: "create", name: "docs", role: "worker", members: ["w1"] },
		undefined,
		undefined,
		{} as never,
	);
	expect(created.content.map((c) => (c.type === "text" ? c.text : "")).join("\n"), "creating a non-colliding pool must succeed").not.toMatch(/Refused/);

	const reloaded = loadTeam(paths);
	expect(reloaded.pools?.some((p) => p.name === "docs"), "the pool must be persisted").toBe(true);
	hireMembers(reloaded, paths, [{ name: "w2", codename: "W2", role: "worker", department: "" }]);
	expect(Object.keys(reloaded.members).sort(), "a non-colliding hire still succeeds").toEqual(["w1", "w2"]);
});

it("namespace: recalling a member whose id or codename is now a pool name is refused", () => {
	const { paths, team } = freshTeam("pool-ns-recall-");
	hireMembers(team, paths, [{ name: "docs", codename: "Dana", role: "worker", department: "" }]);
	const fired = fireMembers(team, paths, ["docs"])[0]!;
	const entry = addRecall(team, fired, "fire");
	// A pool created while the member was away takes the same name (the hire/restore namespace is shared).
	hireMembers(team, paths, [{ name: "w1", codename: "W1", role: "worker", department: "" }]);
	seedPool(team, "docs", "w1");
	seedPool(team, "Dana", "w1");

	const refused = captureThrow(() => restoreMember(team, entry));
	expect(refused, "recalling a member whose id equals a pool name must be refused").toBeInstanceOf(TeamError);
	expect(refused?.message).toMatch(/member id "docs" collides with pool "docs"/);
	expect(Object.hasOwn(team.members, "docs"), "the refused recall must not restore the member").toBe(false);

	const codeEntry = addRecall(team, { ...fired, name: "d2", codename: "Dana" }, "fire");
	const codeRefused = captureThrow(() => restoreMember(team, codeEntry));
	expect(codeRefused, "recalling a member whose codename equals a pool name must be refused").toBeInstanceOf(TeamError);
	expect(codeRefused?.message).toMatch(/codename "Dana" collides with pool/);
});

it("namespace: a legacy roster holding both a member and a same-named pool fails closed on a bare dispatch target", async () => {
	const dir = initGitRepo("pool-ns-legacy-");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "W1", role: "worker", department: "" },
		{ name: "w2", codename: "W2", role: "worker", department: "" },
	]);
	seedPool(team, "docs", "w1");
	// Simulate a roster written before the namespace rule: a member whose id equals the pool name.
	team.members.docs = {
		name: "docs",
		codename: "Dana",
		role: "worker",
		department: "",
		hiredAt: new Date().toISOString(),
		generation: 1,
		sessionFile: "docs.md",
	};
	saveTeam(paths, team);

	const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => true, onWarning: () => {} });
	runtimes.push(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.runTask = async () => ({ status: "done", text: "done" });

	await expect(rt.createTask("docs", "Ambiguous target", "boss")).rejects.toThrow(
		/matches both member Dana\(docs\) and pool "docs"/,
	);
	const explicit = await rt.createTask("pool:docs", "Explicit pool target", "boss");
	expect(explicit.target, "the explicit pool: prefix still resolves to the pool's claimed member").toBe("w1");
});
