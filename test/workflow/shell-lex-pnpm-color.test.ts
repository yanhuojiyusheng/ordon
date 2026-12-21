import { describe, expect, it } from "vitest";
import { containsGitStashCommand, containsWorktreeDepInstallCommand } from "../../src/rack/guard/git-mutate-guard.ts";
import { firstPositionalSubcommand } from "../../src/rack/guard/shell-scan.ts";
import { checkWorktreeToolCall, WORKTREE_DEP_INSTALL_BLOCK_REASON } from "../../src/rack/worktree-guard.ts";
import { PNPM_BOOL_OPTS, PNPM_OPTS_WITH_VALUE } from "../../src/workflow/shell-lex.ts";

describe("pnpm --color optional value does not swallow the subcommand", () => {
	it("classifies --color as a boolean option and keeps value-taking pnpm options intact", () => {
		expect(PNPM_BOOL_OPTS.has("--color"), "pnpm --color takes no separate value").toBe(true);
		expect(PNPM_OPTS_WITH_VALUE.has("--color"), "--color must not be treated as a value-taking option").toBe(false);
		expect(PNPM_BOOL_OPTS.has("--save-workspace-protocol"), "pnpm --save-workspace-protocol takes no separate value").toBe(true);
		expect(PNPM_OPTS_WITH_VALUE.has("--save-workspace-protocol")).toBe(false);
		expect(PNPM_OPTS_WITH_VALUE.has("--dir")).toBe(true);
		expect(PNPM_OPTS_WITH_VALUE.has("--filter")).toBe(true);
		expect(firstPositionalSubcommand(["--color", "install"], PNPM_OPTS_WITH_VALUE, undefined, PNPM_BOOL_OPTS)).toEqual({
			sub: "install",
			flags: ["--color"],
		});
		expect(firstPositionalSubcommand(["--color", "always", "install"], PNPM_OPTS_WITH_VALUE, undefined, PNPM_BOOL_OPTS)).toEqual({
			sub: "install",
			flags: ["--color"],
		});
	});

	it("blocks pnpm dependency installs behind --color in all documented spellings", () => {
		const blocked = [
			"pnpm --color install",
			"pnpm --color add lodash",
			"pnpm --color i",
			"pnpm --color ci",
			"pnpm --color exec pnpm install",
			"pnpm --color=always install",
			"pnpm --color always install",
			"pnpm --silent --color install",
			"pnpm --color --silent add lodash",
			"pnpm --save-workspace-protocol install",
		];
		for (const command of blocked) {
			expect(containsWorktreeDepInstallCommand(command), `expected dependency-install block: ${command}`).toBe(true);
		}
		expect(
			containsGitStashCommand("pnpm --save-workspace-protocol exec git stash"),
			"pnpm --save-workspace-protocol must not swallow exec",
		).toBe(true);
	});

	it("keeps legitimate pnpm commands with --color allowed and blocks them in an isolated worktree only when installing", () => {
		const allowed = [
			"pnpm --color test",
			"pnpm --color run build",
			"pnpm --color=always test",
			"pnpm --color always test",
			"pnpm --silent --color test",
			"pnpm --color exec tsc",
			"pnpm --filter pkg test",
			"pnpm --dir apps/web test",
		];
		for (const command of allowed) {
			expect(containsWorktreeDepInstallCommand(command), `expected legitimate command allowed: ${command}`).toBe(false);
		}
		expect(checkWorktreeToolCall({ toolName: "bash", input: { command: "pnpm --color install" } }, process.cwd(), { isolated: true })).toEqual({
			block: true,
			reason: WORKTREE_DEP_INSTALL_BLOCK_REASON,
		});
		expect(
			checkWorktreeToolCall({ toolName: "bash", input: { command: "pnpm --color test" } }, process.cwd(), { isolated: true }),
		).toBeUndefined();
	});
});
