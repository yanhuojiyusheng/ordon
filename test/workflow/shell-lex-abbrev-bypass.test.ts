import { describe, expect, it } from "vitest";
import { containsGitPushCommand } from "../../src/workflow/git-push-guard.ts";
import { analyzeAwkCommand, analyzeSedCommand } from "../../src/workflow/shell-lex.ts";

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
