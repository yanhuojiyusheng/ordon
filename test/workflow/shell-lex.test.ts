import { describe, expect, it } from "vitest";
import { containsGitStashCommand, containsWorktreeDepInstallCommand } from "../../src/rack/guard/git-mutate-guard.ts";
import { firstPositionalSubcommand } from "../../src/rack/guard/shell-scan.ts";
import { checkWorktreeToolCall, WORKTREE_DEP_INSTALL_BLOCK_REASON } from "../../src/rack/worktree-guard.ts";
import { containsGitPushCommand } from "../../src/workflow/git-push-guard.ts";
import { analyzeAwkCommand, analyzeDynamicScriptCommand, analyzeSedCommand, braceExpansionEnd, commandBasename, decodeAnsiCEscapes, extractLauncherShellPayload, extractUnquotedHeredocSubstitutions, findAnsiCQuoteEnd, firstPositionalIndex, ifsExpansionEnd, parsePosixShellArgs, parsePwshArgs, parseSedScript, parseShellArgs, PASSIVE_HEADS, PNPM_BOOL_OPTS, PNPM_OPTS_WITH_VALUE, splitRedirectGlueTokens, variableReferenceEnd } from "../../src/workflow/shell-lex.ts";
import { evaluateShellPolicies, formatPrintfOutput, parseShellProgram, visitShellProgram } from "../../src/workflow/shell-program.ts";

describe("shell-lex", () => {
	describe("shell-lex shared primitives", () => {
		it("parses POSIX shell options, value clusters, redirects, and trailing positional args", () => {
			const parsed = parsePosixShellArgs(["2>", "/dev/null", "+Oc", "extglob", "-x", "--", "git $1", "_", "push"]);
			expect(parsed.sawCommandFlag).toBe(true);
			expect(parsed.commandString).toEqual({ word: "git $1", index: 6 });
			expect(parsed.commandArgs).toEqual([
				{ word: "_", index: 7 },
				{ word: "push", index: 8 },
			]);
			expect(parsed.optionValues).toEqual([{ word: "extglob", index: 3 }]);
			expect(parsed.stdinSource).toBe(false);

			const stdinOnly = parsePosixShellArgs(["--emulate", "sh", "-s", "arg1"]);
			expect(stdinOnly.sawCommandFlag).toBe(false);
			expect(stdinOnly.scriptOperand).toBe(false);
			expect(stdinOnly.stdinMode).toBe(true);
			expect(stdinOnly.stdinSource).toBe(true);
			expect(stdinOnly.optionValues).toEqual([{ word: "sh", index: 1 }]);

			const info = parsePosixShellArgs(["-s", "--version"]);
			expect(info.scriptOperand).toBe(true);
			expect(info.stdinSource).toBe(false);
		});

		it("parses PowerShell prefixes, value options, -Command -, and -File -", () => {
			const cmd = parsePwshArgs(["-NoP", "-ExecutionPolicy", "Bypass", "-Command", "git", "status"]);
			expect(cmd.sawCommandFlag).toBe(true);
			expect(cmd.commandString?.word).toBe("git status");
			expect(cmd.stdinSource).toBe(false);

			const cmdStdin = parsePwshArgs(["-NoProfile", "-c", "-"]);
			expect(cmdStdin.sawCommandFlag).toBe(false);
			expect(cmdStdin.stdinSource).toBe(true);

			const fileStdin = parsePwshArgs(["-File:-"]);
			expect(fileStdin.isFileFlag).toBe(true);
			expect(fileStdin.scriptOperand).toBe(false);
			expect(fileStdin.stdinSource).toBe(true);

			const fileScript = parsePwshArgs(["-File:run.ps1"]);
			expect(fileScript.isFileFlag).toBe(true);
			expect(fileScript.scriptOperand).toBe(true);
			expect(fileScript.stdinSource).toBe(false);

			expect(parseShellArgs(["-c", "git status"], "pwsh.exe").commandString?.word).toBe("git status");
		});

		it("detects IFS, brace, variable, and ANSI-C boundaries consistently", () => {
			expect(ifsExpansionEnd("git${IFS}push", 3)).toBe(8);
			expect(ifsExpansionEnd("git${IFS%?}push", 3)).toBe(10);
			expect(ifsExpansionEnd("git$IFS'push'", 3)).toBe(6);
			expect(ifsExpansionEnd("git${IFS_CHECK}push", 3)).toBe(-1);
			expect(ifsExpansionEnd("git$IFS_CHECK", 3)).toBe(-1);

			expect(braceExpansionEnd("${a:-${b}}x", 0)).toBe(9);
			expect(variableReferenceEnd("$FOO/bar", 0)).toBe(3);
			expect(variableReferenceEnd("$?", 0)).toBe(1);

			const ansi = "$'p\\x75sh\\''";
			expect(findAnsiCQuoteEnd(ansi, 1)).toBe(ansi.length - 1);
			expect(decodeAnsiCEscapes("p\\x75sh\\163")).toBe("pushs");
			expect(decodeAnsiCEscapes("a\\cb", { truncateAtC: true })).toBe("a");
			expect(decodeAnsiCEscapes("\\push")).toBe("\\push");
		});

		it("extracts basenames, launcher payloads, positional indices, and glued redirects", () => {
			expect(commandBasename("/usr/bin/Git.exe")).toBe("git.exe");
			expect(commandBasename("/usr/bin/Git.exe", { stripExe: true })).toBe("git");
			expect(commandBasename("C:\\Program Files\\Git\\bin\\git.exe", { stripExe: true })).toBe("git");

			expect(extractLauncherShellPayload(["-y", "-c", "git status"])).toBe("git status");
			expect(extractLauncherShellPayload(["-c=git status"])).toBe("git status");
			expect(extractLauncherShellPayload(["--call=git status"])).toBe("git status");

			expect(firstPositionalIndex(["-C", "apps/web", "--filter", "pkg", "test"], PNPM_OPTS_WITH_VALUE)).toBe(4);
			expect(firstPositionalIndex(["--", "-v"], PNPM_OPTS_WITH_VALUE)).toBe(1);

			expect(splitRedirectGlueTokens(["bash<<<cmd", "echo>out"], (h) => h === "bash")).toEqual([
				"bash",
				"<<<",
				"cmd",
				"echo>out",
			]);
		});

		it("keeps worktree-guard and git-push-guard aligned on shell redirects and pwsh -File -", () => {
			expect(containsGitPushCommand("bash 2>/dev/null -c 'git push'")).toBe(true);
			expect(containsGitStashCommand("bash 2>/dev/null -c 'git stash'")).toBe(true);
			expect(containsGitPushCommand("pwsh -File -")).toBe(true);
			expect(containsGitStashCommand("pwsh -File -")).toBe(true);
			expect(containsGitPushCommand('bash "my script.sh" | tee log')).toBe(false);
			expect(containsGitStashCommand('bash "my script.sh" | tee log')).toBe(false);
		});

		it("extracts sed/awk execution payloads and keeps them out of passive heads", () => {
			expect(PASSIVE_HEADS.has("sed")).toBe(false);
			expect(PASSIVE_HEADS.has("awk")).toBe(false);
			expect(analyzeSedCommand(["1e git push", "file"])).toEqual({ dynamic: false, payloads: ["git push"] });
			expect(analyzeSedCommand(["-e", "s/.*/git push/e", "file"])).toEqual({ dynamic: false, payloads: ["git push"] });
			expect(analyzeSedCommand(["s/a/b/", "file"])).toEqual({ dynamic: false, payloads: [] });
			expect(analyzeSedCommand(["-f", "script.sed"])).toEqual({ dynamic: true, payloads: [] });
			expect(analyzeAwkCommand(["BEGIN{system(\"git push\")}"])).toEqual({ dynamic: false, payloads: ["git push"] });
			expect(analyzeAwkCommand(["{print | \"git push\"}", "f"])).toEqual({ dynamic: false, payloads: ["git push"] });
			expect(analyzeAwkCommand(["BEGIN{\"git push\" | getline}"])).toEqual({ dynamic: false, payloads: ["git push"] });
			expect(analyzeAwkCommand(["{print $1}", "file"])).toEqual({ dynamic: false, payloads: [] });
			expect(analyzeAwkCommand(["-f", "program.awk"])).toEqual({ dynamic: true, payloads: [] });
			expect(analyzeDynamicScriptCommand("sed", ["1e git stash", "f"])).toEqual({ dynamic: false, payloads: ["git stash"] });
			expect(analyzeDynamicScriptCommand("awk", ["BEGIN{system(\"pnpm install\")}"])).toEqual({
				dynamic: false,
				payloads: ["pnpm install"],
			});
			expect(analyzeDynamicScriptCommand("git", ["status"])).toBeUndefined();
		});

		it("fails closed on gawk file/library loading options and @include/@load directives", () => {
			for (const rest of [
				["-E", "program.awk"],
				["-Eprogram.awk"],
				["--exec", "program.awk"],
				["--exec=program.awk"],
				["--ex=program.awk"],
				["-f", "program.awk"],
				["-i", "lib.awk", "BEGIN{print 1}"],
				["-i=lib.awk", "BEGIN{print 1}"],
				["--include", "lib.awk", "BEGIN{print 1}"],
				["--include=lib.awk", "BEGIN{print 1}"],
				["--inc=lib.awk", "BEGIN{print 1}"],
				["-l", "lib.awk", "BEGIN{print 1}"],
				["--load", "lib.awk", "BEGIN{print 1}"],
				["--lo=lib.awk", "BEGIN{print 1}"],
			]) {
				expect(analyzeAwkCommand(rest), rest.join(" ")).toEqual({ dynamic: true, payloads: [] });
			}
			for (const program of [
				'@include "/tmp/e.awk"',
				'@ include "/tmp/e.awk"',
				'@load "readfile"',
				'@ load "readfile"',
				'@namespace "x"\n@include "/tmp/e.awk"',
				'@namespace "x"\n@load "readfile"',
			]) {
				expect(analyzeAwkCommand([program]), program).toEqual({ dynamic: true, payloads: [] });
			}
			expect(analyzeAwkCommand(['@namespace "x"\nBEGIN{print 1}'])).toEqual({ dynamic: false, payloads: [] });
			expect(analyzeAwkCommand(["BEGIN{print 1}"])).toEqual({ dynamic: false, payloads: [] });
			for (const command of [
				"gawk -E /tmp/e.awk",
				"gawk --exec=/tmp/e.awk",
				"gawk -i /tmp/lib.awk 'BEGIN{system(\"git stash\")}' /dev/null",
				"gawk --include /tmp/lib.awk 'BEGIN{system(\"git stash\")}' /dev/null",
				"gawk -i /tmp/lib.awk 'BEGIN{system(\"pnpm install\")}' /dev/null",
				"gawk -i inplace 'BEGIN{system(\"git stash\")}' /repo/a.ts",
				'gawk \'@include "/tmp/e.awk"\'',
				'gawk \'@ include "/tmp/e.awk"\'',
				'gawk \'@load "readfile"\'',
				'gawk \'@ load "readfile"\'',
			]) {
				expect(containsGitPushCommand(command), command).toBe(true);
				expect(containsGitStashCommand(command), command).toBe(true);
			}
			expect(containsGitPushCommand("gawk -v x=1 'BEGIN{print 1}'")).toBe(false);
			expect(containsGitStashCommand("awk '{print $1}' file")).toBe(false);
		});
	});

	describe("shell comment handling inside command substitutions", () => {
		it("extracts unquoted heredoc substitutions without truncating at comment parentheses", () => {
			expect(extractUnquotedHeredocSubstitutions("$(true # )\ngit push\n)")).toEqual(["true # )\ngit push\n"]);
			expect(extractUnquotedHeredocSubstitutions("$(# )\n)")).toEqual(["# )\n"]);
			expect(extractUnquotedHeredocSubstitutions("$(echo foo#bar)")).toEqual(["echo foo#bar"]);
			expect(extractUnquotedHeredocSubstitutions('$(echo "a # )")')).toEqual(['echo "a # )"']);
			expect(extractUnquotedHeredocSubstitutions("$(echo \\# not comment)")).toEqual(["echo \\# not comment"]);
			expect(extractUnquotedHeredocSubstitutions("$(echo $(true # )\ngit push\n))")).toEqual([
				"echo $(true # )\ngit push\n)",
			]);
			expect(extractUnquotedHeredocSubstitutions("`echo $(true # )\ngit push\n)`")).toEqual([
				"echo $(true # )\ngit push\n)",
			]);
		});

		it("blocks heredoc command substitutions containing word-start comments in both guards", () => {
			expect(containsGitPushCommand("cat <<EOF\n$(true # )\ngit push origin main\n)\nEOF")).toBe(true);
			expect(containsGitStashCommand("cat <<EOF\n$(true # )\ngit stash\n)\nEOF")).toBe(true);
		});
	});
});

describe("shell-lex-abbrev-bypass", () => {
	describe("GNU long-option abbreviations do not bypass the sed/awk script guard", () => {
		it("resolves sed long-option abbreviations that carry scripts or script files", () => {
			for (const rest of [
				["--ex=e git push", "f"],
				["--exp=e git push", "f"],
				["--expr=e git push", "f"],
				["--e=e git push", "f"],
				["--e", "1e git push", "f"],
				["--exp", "1e git push", "f"],
				["--expr", "s/.*/git push/e", "f"],
			]) {
				expect(analyzeSedCommand(rest), rest.join(" ")).toEqual({ dynamic: false, payloads: ["git push"] });
			}
			for (const rest of [["--fil=script.sed", "f"], ["--fil", "script.sed"], ["--f=script.sed", "f"], ["--unknown", "f"]]) {
				expect(analyzeSedCommand(rest), rest.join(" ")).toEqual({ dynamic: true, payloads: [] });
			}
			// Abbreviations that resolve to harmless sed options must stay passive.
			expect(analyzeSedCommand(["--expr=s/a/b/", "f"])).toEqual({ dynamic: false, payloads: [] });
			expect(analyzeSedCommand(["--q", "1,5p", "f"])).toEqual({ dynamic: false, payloads: [] });
			expect(analyzeSedCommand(["--in-pl=.bak", "s/a/b/", "f"])).toEqual({ dynamic: false, payloads: [] });
		});

		it("parses gawk -W source/exec payloads instead of skipping them", () => {
			expect(analyzeAwkCommand(["-W", 'source=BEGIN{system("git push")}', "/dev/null"])).toEqual({
				dynamic: false,
				payloads: ["git push"],
			});
			expect(analyzeAwkCommand(['-Wsource=BEGIN{system("git push")}'])).toEqual({
				dynamic: false,
				payloads: ["git push"],
			});
			expect(analyzeAwkCommand(["-W", 'so=BEGIN{system("git push")}'])).toEqual({
				dynamic: false,
				payloads: ["git push"],
			});
			// Value-taking `-W assign` / `-W field-separator` (and unique prefixes) consume the next argv word instead of
			// misclassifying that value as the awk program and skipping the real program argument.
			for (const rest of [
				["-W", "assign", "x=1", 'BEGIN{system("git push")}'],
				["-W", "ass", "x=1", 'BEGIN{system("git push")}'],
				["-W", "field-separator", ":", 'BEGIN{system("git push")}'],
				["-W", "fie", ":", 'BEGIN{system("git push")}'],
			]) {
				expect(analyzeAwkCommand(rest), rest.join(" ")).toEqual({ dynamic: false, payloads: ["git push"] });
			}
			for (const rest of [
				["-W", "exec=script.awk"],
				["-Wexec=script.awk"],
				["-W", "file=script.awk"],
				["-W", "include=lib.awk", "BEGIN{print 1}"],
				["-W", "load=lib.awk", "BEGIN{print 1}"],
				["-W", "source"],
				["-W", "bogus=1", "BEGIN{print 1}"],
			]) {
				expect(analyzeAwkCommand(rest), rest.join(" ")).toEqual({ dynamic: true, payloads: [] });
			}
			// Known non-program -W options keep the following program analyzed normally.
			expect(analyzeAwkCommand(["-W", "posix", "BEGIN{print 1}"])).toEqual({ dynamic: false, payloads: [] });
			expect(analyzeAwkCommand(["-W", "lint", "-W", "source=BEGIN{print 1}"])).toEqual({ dynamic: false, payloads: [] });
			// Unique prefixes of harmless -W options resolve; ambiguous ones fail closed.
			expect(analyzeAwkCommand(["-W", "pos", "BEGIN{print 1}"])).toEqual({ dynamic: false, payloads: [] });
			expect(analyzeAwkCommand(["-W", "trad", "BEGIN{print 1}"])).toEqual({ dynamic: false, payloads: [] });
			expect(analyzeAwkCommand(["-W", "s", "BEGIN{print 1}"])).toEqual({ dynamic: true, payloads: [] });
			expect(analyzeAwkCommand(["-W", "l", "BEGIN{print 1}"])).toEqual({ dynamic: true, payloads: [] });
		});

		it("blocks the abbreviations end-to-end through containsGitPushCommand", () => {
			for (const command of [
				'sed --ex="e git push" f',
				'sed --exp="e git push" f',
				'sed --expr="e git push" f',
				'sed --e="e git push" f',
				"sed --expr 's/.*/git push/e' f",
				"sed --fil=script.sed f",
				"gawk -W source='BEGIN{system(\"git push\")}'",
				"gawk -Wsource='BEGIN{system(\"git push\")}'",
				"gawk -W so='BEGIN{system(\"git push\")}'",
				'gawk -W "source=BEGIN{system(\\"git push\\")}" /dev/null',
				"gawk -W exec=script.awk /dev/null",
				`gawk -W assign x=1 'BEGIN{system("git push")}'`,
				`gawk -W field-separator : 'BEGIN{system("git push")}'`,
			]) {
				expect(containsGitPushCommand(command), `must block abbreviation bypass: ${command}`).toBe(true);
			}
			for (const command of [
				"sed --expr='s/a/b/' file",
				"sed --expression='s/a/b/' file",
				"sed --in-pl=.bak 's/a/b/' file",
				"gawk -W posix 'BEGIN{print 1}'",
				"gawk -W pos 'BEGIN{print 1}'",
				"gawk -W source='BEGIN{print 1}'",
			]) {
				expect(containsGitPushCommand(command), `must not flag harmless command: ${command}`).toBe(false);
			}
		});
	});
});

describe("shell-lex-pnpm-color", () => {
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
});

describe("shell-program unified IR & policy visitor", () => {
	it("parses segments, pipe linkage, redirects, substitutions, and balanced quotes in a single pass", () => {
		const simple = parseShellProgram("FOO=1 git status | rg modified && echo $(date)");
		expect(simple.balanced).toBe(true);
		expect(simple.hasRedirect).toBe(false);
		expect(simple.hasSubstitution).toBe(true);
		expect(simple.segments.map((segment) => segment.head)).toEqual(["git", "rg", "echo"]);
		expect(simple.segments.map((segment) => segment.pipedIn)).toEqual([false, true, false]);
		expect(simple.substitutions).toHaveLength(1);
		expect(simple.substitutions[0]).toMatchObject({ body: "date", kind: "command", quoted: false });

		const redirected = parseShellProgram("echo hi > out.txt");
		expect(redirected.balanced).toBe(true);
		expect(redirected.hasRedirect).toBe(true);
		expect(redirected.hasSubstitution).toBe(false);

		const unclosed = parseShellProgram("echo 'unterminated");
		expect(unclosed.balanced).toBe(false);
	});

	it("evaluates multiple policy visitors over one parsed ShellProgram with short-circuiting", () => {
		const visitedSegments: string[] = [];
		const { program, results } = evaluateShellPolicies("git status && git stash push && echo done", {
			hasStash: {
				onSegment: (segment) => {
					visitedSegments.push(segment.trimmed);
					return segment.head === "git" && segment.tokens[1] === "stash";
				},
			},
			hasPush: {
				onSegment: (segment) => segment.head === "git" && segment.tokens[1] === "push",
			},
			hasSub: {
				onProgram: (prog) => prog.hasSubstitution,
			},
		});
		expect(program.segments).toHaveLength(3);
		expect(results).toEqual({ hasStash: true, hasPush: false, hasSub: false });
		// Short-circuits at segment index 1 (`git stash push`) without visiting `echo done`.
		expect(visitedSegments).toEqual(["git status", "git stash push"]);

		expect(
			visitShellProgram(parseShellProgram("echo $(git push)"), {
				onSubstitution: (sub) => sub.body.includes("git push"),
			}),
		).toBe(true);
	});

	it("unifies sed script write-target and shell-execution analysis without false-positive e-flag collisions", () => {
		const writeOnly = parseSedScript("s/foo/bar/w output_file.txt");
		expect(writeOnly.writeTargets).toEqual(["output_file.txt"]);
		expect(writeOnly.runsShellCommand).toBe(false);
		expect(writeOnly.dynamic).toBe(true);

		const execFlag = parseSedScript("s/.*/git push/e");
		expect(execFlag.runsShellCommand).toBe(true);
		expect(execFlag.payloads).toEqual(["git push"]);

		const addressWrite = parseSedScript("1,+2w /tmp/out.txt");
		expect(addressWrite.writeTargets).toEqual(["/tmp/out.txt"]);
		expect(addressWrite.runsShellCommand).toBe(false);
	});

	it("keeps unified formatPrintfOutput OOM-safe while supporting positional args and negative widths", () => {
		expect(formatPrintfOutput("%2$s %1$s", ["stash", "git"])).toBe("git stash");
		expect(formatPrintfOutput("%*s%s", ["-10", "git", "stash"])).toBe("git       stash");
		expect(formatPrintfOutput("%-250000000s%s", ["git", "stash"])).toBe("git stash");
		expect(formatPrintfOutput("%250000000s%s", ["git", "stash"])).toBe(" gitstash");
		expect(formatPrintfOutput("%01000d", ["1"])).toBeUndefined();
	});

	it("wires one parsed ShellProgram IR through checkWorktreeToolCall across stash, dep-install, symlink, sleep, and commondir guards", () => {
		const repo = "/tmp/steward-ir-hotpath-repo";
		const wt = `${repo}/.pi/steward/teams/default/worktrees/wf-ir`;
		// Every policy runs over the single pre-parsed ShellProgram without regressions.
		const stashBlocked = checkWorktreeToolCall({ toolName: "bash", input: { command: "git status && git stash" } }, wt, {
			isolated: true,
			repoRoot: repo,
			kernelWorktreeSandbox: true,
		});
		expect(stashBlocked?.block).toBe(true);

		const depBlocked = checkWorktreeToolCall({ toolName: "bash", input: { command: "pnpm install" } }, wt, {
			isolated: true,
			repoRoot: repo,
			kernelWorktreeSandbox: true,
		});
		expect(depBlocked?.reason).toBe(WORKTREE_DEP_INSTALL_BLOCK_REASON);

		const symlinkBlocked = checkWorktreeToolCall(
			{ toolName: "bash", input: { command: "ln -s /repo/node_modules node_modules" } },
			wt,
			{ isolated: true, repoRoot: repo, kernelWorktreeSandbox: true },
		);
		expect(symlinkBlocked?.block).toBe(true);

		const sleepBlocked = checkWorktreeToolCall({ toolName: "bash", input: { command: "sleep 30" } }, wt, {
			isolated: true,
			repoRoot: repo,
			role: "manager",
			kernelWorktreeSandbox: true,
		});
		expect(sleepBlocked?.block).toBe(true);

		// Safe multi-segment command traverses all active policies cleanly over the single IR.
		expect(
			checkWorktreeToolCall({ toolName: "bash", input: { command: "git status && pnpm unit" } }, wt, {
				isolated: true,
				repoRoot: repo,
				kernelWorktreeSandbox: true,
			}),
		).toBeUndefined();
	});
});
