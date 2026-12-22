/**
 * The read-only static allowlist may run package scripts (`pnpm test`, `pnpm run check`, ...). A read-only task can
 * write `.pi/steward/tmp/**` (that is its one writable scratch area), so a package-manager directory option
 * (`-C`/`--dir` to that scratch) must not be able to run a planted `package.json` script — that would be arbitrary
 * command execution in the degraded (no-bwrap) mode.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isReadOnlyCommand } from "../../src/workflow/readonly.ts";
import { checkWorktreeToolCall, guardReadOnlyTaskBashCall } from "../../src/rack/worktree-guard.ts";

const cleanupDirs: string[] = [];

afterEach(() => {
	while (cleanupDirs.length > 0) rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
});

function createRepoFixture() {
	const root = mkdtempSync(join(tmpdir(), "steward-readonly-pkgdir-"));
	cleanupDirs.push(root);
	const repo = join(root, "repo");
	mkdirSync(join(repo, "packages", "a"), { recursive: true });
	mkdirSync(join(repo, ".git"), { recursive: true });
	writeFileSync(join(repo, "package.json"), '{"name":"repo"}\n', "utf8");
	mkdirSync(join(root, "outside"), { recursive: true });
	return { root, repo, outside: join(root, "outside") };
}

describe("readonly allowlist: package-manager directory options cannot leave the project tree", () => {
	it("blocks directory options pointing at writable scratch, /tmp, ~ or env-expanded paths", () => {
		const blocked = [
			"pnpm -C .pi/steward/tmp/x run check",
			"pnpm -C .pi/steward/./tmp/x run check",
			"pnpm -C .pi//steward/tmp/x run check",
			"pnpm -C .pi/steward//tmp/x run check",
			"pnpm --dir=.pi/steward/./tmp/x run check",
			"pnpm -C /opt/repo/.pi/steward/./tmp/x run check",
			"pnpm --dir=.pi/steward/tmp/x run check",
			"pnpm --dir .pi/steward/tmp/x run check",
			"pnpm --prefix=.pi/steward/tmp/x run check",
			"pnpm --cwd .pi/steward/tmp/x run check",
			"npm --prefix .pi/steward/tmp/x run check",
			"yarn --cwd .pi/steward/tmp/x check",
			"pnpm -C /tmp/x run check",
			"pnpm -C /var/tmp/x run check",
			"pnpm -C ~/x run check",
			"pnpm -C $TMPDIR/x run check",
			'pnpm -C "$TMPDIR/x" run check',
			"pnpm -C ${TMPDIR}/x run check",
			"pnpm -C .steward/teams/t1/tmp/x run check",
			"pnpm --filter ./.pi/steward/tmp/x test",
			"pnpm --filter=.pi/steward/tmp/x test",
			'pnpm --filter "{.pi/steward/tmp/pwn}" test',
			'pnpm --filter "{/tmp/pwn}" test',
			'pnpm -F "...{/tmp/pwn}" test',
			'pnpm --filter "{../outside}" test',
			"pnpm --workspace=.pi/steward/tmp/x test",
			"pnpm -C .pi/steward/tmp/x install",
		];
		for (const command of blocked) {
			expect(isReadOnlyCommand(command), command).toBe(false);
		}
	});

	it("enforces project-tree containment when the cwd is known", () => {
		const { root, repo, outside } = createRepoFixture();
		expect(isReadOnlyCommand("pnpm -C packages/a run test", repo)).toBe(true);
		expect(isReadOnlyCommand("pnpm --dir packages/a test", repo)).toBe(true);
		expect(isReadOnlyCommand("pnpm --filter packages/a test", repo)).toBe(true);
		expect(isReadOnlyCommand('pnpm --filter "{packages/a}..." test', repo)).toBe(true);
		expect(isReadOnlyCommand('pnpm --filter "{.pi/steward/tmp/pwn}" test', repo)).toBe(false);
		expect(isReadOnlyCommand('pnpm --filter "{/tmp/pwn}" test', repo)).toBe(false);
		expect(isReadOnlyCommand('pnpm -F "...{/tmp/pwn}" test', repo)).toBe(false);
		expect(isReadOnlyCommand("pnpm --filter @scope/pkg test", repo)).toBe(true);
		expect(isReadOnlyCommand("pnpm -C .pi/steward/tmp/x run check", repo)).toBe(false);
		expect(isReadOnlyCommand("pnpm -C .pi/steward/./tmp/x run check", repo)).toBe(false);
		expect(isReadOnlyCommand("pnpm -C .pi//steward//tmp/x run check", repo)).toBe(false);
		expect(isReadOnlyCommand(`pnpm -C ${repo}/.pi/steward/./tmp/x run check`, repo)).toBe(false);
		expect(isReadOnlyCommand("pnpm --dir=.pi/steward/./tmp/x run check", repo)).toBe(false);
		expect(isReadOnlyCommand(`pnpm -C ${outside} run check`, repo)).toBe(false);
		expect(isReadOnlyCommand(`pnpm --dir=${outside} run check`, repo)).toBe(false);
		expect(isReadOnlyCommand("pnpm -C ../outside run check", repo)).toBe(false);
		// A non-cwd repo ancestor walk still finds the project root for nested cwd.
		expect(isReadOnlyCommand("pnpm -C . run test", join(repo, "packages", "a"))).toBe(true);
		expect(isReadOnlyCommand(`pnpm -C ${join(root, "repo")} run test`, join(repo, "packages", "a"))).toBe(true);
		// A plain relative `..` escape is refused even without a cwd to resolve against.
		expect(isReadOnlyCommand("pnpm -C ../outside run check")).toBe(false);
	});

	it("the guard passes its cwd to the allowlist so normalized scratch spellings cannot run planted scripts", () => {
		const { repo } = createRepoFixture();
		const opts = { isolated: false, sandboxAvailable: () => false };
		for (const command of [
			"pnpm -C .pi/steward/./tmp/x run check",
			"pnpm -C .pi//steward/tmp/x run check",
			"pnpm --dir=.pi/steward/./tmp/x run check",
			`pnpm -C ${repo}/.pi/steward/./tmp/x run check`,
		]) {
			expect(
				guardReadOnlyTaskBashCall({ toolName: "bash", input: { command } }, repo, opts)?.reason,
				command,
			).toBeDefined();
		}
		expect(
			guardReadOnlyTaskBashCall({ toolName: "bash", input: { command: "pnpm -C packages/a run test" } }, repo, opts),
		).toBeUndefined();
		// The delivered-frozen bash branch must judge the command with the same cwd-aware allowlist.
		expect(
			checkWorktreeToolCall(
				{ toolName: "bash", input: { command: "pnpm -C .pi/steward/./tmp/x run check" } },
				repo,
				{ isolated: false, repoRoot: repo, role: "worker", deliveredFrozen: true },
			),
		).toBeDefined();
	});

	it("keeps ordinary read-only package commands working", () => {
		const allowed = [
			"pnpm test",
			"pnpm unit",
			"pnpm run check:docs",
			"pnpm --silent test",
			"pnpm -C packages/a run test",
			"pnpm --filter=pkg list",
			"pnpm --filter @scope/pkg test",
			"npm --prefix packages/a test",
			"pnpm typecheck",
		];
		for (const command of allowed) {
			expect(isReadOnlyCommand(command), command).toBe(true);
		}
	});
});
