import { describe, expect, it } from "vitest";
import { containsGitStashCommand } from "../../src/rack/worktree-guard.ts";
import { containsGitPushCommand } from "../../src/workflow/git-push-guard.ts";
import {
	analyzeAwkCommand,
	analyzeDynamicScriptCommand,
	analyzeSedCommand,
	braceExpansionEnd,
	commandBasename,
	decodeAnsiCEscapes,
	extractLauncherShellPayload,
	extractUnquotedHeredocSubstitutions,
	findAnsiCQuoteEnd,
	firstPositionalIndex,
	ifsExpansionEnd,
	parsePosixShellArgs,
	parsePwshArgs,
	parseShellArgs,
	PASSIVE_HEADS,
	PNPM_OPTS_WITH_VALUE,
	splitRedirectGlueTokens,
	variableReferenceEnd,
} from "../../src/workflow/shell-lex.ts";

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
