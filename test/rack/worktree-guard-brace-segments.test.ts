import { expect, it } from "vitest";

import {
	containsGitStashCommand,
	containsWorktreeDepInstallCommand,
	containsWorktreeNodeModulesSymlinkCommand,
} from "../../src/rack/worktree-guard.ts";

/**
 * `{`/`}` are shell reserved words only as standalone tokens (or word-start followed by whitespace/separator).
 * Word-internal braces (`-I{}`, `--replace={}`, `find -exec … {} ;`) are ordinary characters and must stay in their word,
 * otherwise splitting corrupts the token flow and `xargsStdinUnknown` fails closed on safe read-only pipelines.
 */
it("worktree-guard: brace reserved-word splitting keeps word-internal `{}` intact for xargs pipelines", () => {
	const safe = [
		"xargs -I{} echo {}",
		"xargs --replace={} echo {}",
		"xargs -I {} echo {}",
		"find . -name TODO | xargs -I{} grep TODO {}",
		"find . -type f -print0 | xargs -0 -I{} grep TODO {}",
		"echo {a,b}",
		"echo prefix-{a,b}-suffix",
	];
	for (const command of safe) {
		expect(containsGitStashCommand(command), `stash must allow: ${command}`).toBe(false);
		expect(containsWorktreeDepInstallCommand(command), `install must allow: ${command}`).toBe(false);
		expect(containsWorktreeNodeModulesSymlinkCommand(command), `symlink must allow: ${command}`).toBe(false);
	}
});

it("worktree-guard: standalone brace reserved words still split and stay guarded", () => {
	for (const command of [
		"{ git stash; }",
		"echo ok; { git stash; }",
		"echo ok && { git stash; }",
		"{ git stash; }; echo done",
	]) {
		expect(containsGitStashCommand(command), `standalone group stash must block: ${command}`).toBe(true);
	}
	expect(containsWorktreeDepInstallCommand("{ pnpm install; }"), "standalone group install must block").toBe(true);

	// xargs stdin still decides the missing words when `-I{}`/`--replace={}` carry attached values.
	expect(containsGitStashCommand("find . -name x | xargs -I{} git stash"), "stdin-fed xargs git stash must block").toBe(true);
	expect(containsGitStashCommand("xargs --replace={} git stash"), "stdin-fed xargs git stash with --replace must block").toBe(true);
});
