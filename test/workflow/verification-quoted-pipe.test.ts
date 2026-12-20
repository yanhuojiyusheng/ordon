import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
	findReusableVerificationPass,
	formatVerificationBlock,
	isTrustworthyVerificationCommand,
} from "../../src/workflow/verification.js";
import { recordTaskVerification } from "../../src/workflow/verification-store.js";

const tmpDirs: string[] = [];

afterEach(() => {
	for (const dir of tmpDirs.splice(0)) {
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {
			// Ignore cleanup errors.
		}
	}
});

it("trusts verification filters whose shell operators stay inside quotes or escapes", () => {
	for (const command of [
		'pnpm vitest run -t "foo|bar"',
		"pnpm vitest run -t 'foo|bar'",
		"pnpm vitest run -t foo\\|bar",
		'pnpm vitest run -t "foo&&bar"',
		'pnpm vitest run -t "foo;bar"',
		'pnpm vitest run -t "foo > bar"',
		'pnpm vitest run -t "foo & bar"',
		'pnpm vitest run -t "foo\\"bar|baz"',
		"pnpm vitest run -t 'foo\"bar|baz'",
		'pnpm vitest run -t "foo\'bar|baz"',
		"pnpm vitest run -t foo\\&\\&bar",
		"pnpm vitest run -t $'foo\\'bar|baz'",
		"pnpm test 2>&1",
		"pnpm test 2>&- --run",
	]) {
		expect(isTrustworthyVerificationCommand(command), `must stay trustworthy: ${command}`).toBe(true);
	}
});

it("rejects no-op help, version, and list-only commands while keeping real verification runs", () => {
	for (const command of [
		"pnpm test --help",
		"pnpm test --version",
		"pnpm unit --help",
		"pnpm exec tsc --version",
		"pnpm exec vitest --version",
		"pnpm exec vitest list",
		"pytest --collect-only",
		"jest --listTests",
		"cargo test -- --list",
		"go test -list",
		"pnpm --version",
		"pnpm test -h",
		"pnpm test -V",
		"pnpm test --list",
		"bash -c 'pnpm test --help'",
	]) {
		expect(isTrustworthyVerificationCommand(command), `must not trust: ${command}`).toBe(false);
	}
	for (const command of [
		"pnpm test",
		"pnpm check",
		"pnpm exec tsc --noEmit",
		'pnpm exec vitest run -t "help"',
		'pnpm exec vitest run -t "help text"',
		'pnpm exec vitest run -t "foo|bar"',
		"pnpm exec vitest run -t --help",
		"pnpm exec vitest run --testNamePattern=--help",
		"pnpm test 2>&1",
		"pnpm test --run",
	]) {
		expect(isTrustworthyVerificationCommand(command), `must stay trustworthy: ${command}`).toBe(true);
	}
});

it("rejects no-check config/list/print-only flags and biome explain commands while keeping real checks", () => {
	for (const command of [
		"tsc --noEmit --showConfig",
		"tsc --noEmit --listFilesOnly",
		"tsc --noEmit --listFiles",
		"tsc -b --dry",
		"tsc -b --dry-run",
		"eslint --print-config x",
		"eslint --print-config=x",
		"jest --showConfig",
		"biome rage",
		"pnpm exec biome explain noUnusedVariables",
		"ruff check --show-settings",
		"ruff check --show-files",
		"tsc --noEmit --SHOWCONFIG",
		"eslint --PRINT-CONFIG x",
		"ruff check --show-settings=json",
	]) {
		expect(isTrustworthyVerificationCommand(command), `must not trust no-op command: ${command}`).toBe(false);
	}
	for (const command of [
		"tsc --noEmit",
		"eslint src/",
		"biome lint src test scripts",
		"ruff check .",
		'vitest run -t "--showConfig"',
		"vitest run --testNamePattern --showConfig",
		"vitest run --testNamePattern=--showConfig",
	]) {
		expect(isTrustworthyVerificationCommand(command), `must stay trustworthy: ${command}`).toBe(true);
	}
});

it("rejects unclosed quotes, unquoted operators, redirects, and real command substitutions", () => {
	for (const command of [
		'pnpm vitest run -t "foo|bar',
		"pnpm vitest run -t 'foo|bar",
		"pnpm vitest run -t $'foo\\'bar",
		"pnpm vitest run -t $'a\\'' || true # '",
		"pnpm vitest run -t $'a\\'' ; true # '",
		"pnpm vitest run -t foo|bar",
		"pnpm vitest run -t foo & bar",
		"pnpm test > out.txt",
		"pnpm test >> out.txt",
		"pnpm test >& out.txt",
		"pnpm test >&out.txt",
		"pnpm test >&1out.txt",
		"pnpm test &> out.txt",
		"pnpm test < in.txt",
		"pnpm test 2> err.txt",
		"pnpm test && pnpm lint",
		"pnpm test || true",
		"pnpm test; true",
		"pnpm test &",
		"pnpm test & echo done",
		"pnpm test\npnpm lint",
		"(pnpm test)",
		'pnpm vitest run -t "$(echo foo)"',
		"pnpm vitest run -t $(echo foo)",
		"pnpm vitest run -t `echo foo`",
		'pnpm vitest run -t "`echo foo`"',
		'pnpm vitest run -t \\"foo|bar\\"',
		"SKIP_TESTS=1 pnpm test",
		"git push origin master",
	]) {
		expect(isTrustworthyVerificationCommand(command), `must stay untrusted: ${command}`).toBe(false);
	}
});

it("records, reuses, and renders quoted-pipe verification passes", () => {
	const root = mkdtempSync(join(tmpdir(), "verification-quoted-pipe-"));
	tmpDirs.push(root);
	const command = 'pnpm vitest run -t "foo|bar"';
	const ledger = recordTaskVerification({ root }, "t-quoted-pipe", {
		command,
		relCwd: ".",
		fingerprint: "fp-quoted",
		ok: true,
		exitCode: 0,
		durationMs: 120,
		source: "worker",
		actor: "otto",
		at: 5_000,
	});
	expect(ledger.entries).toHaveLength(1);
	expect(ledger.entries[0]?.command).toBe(command);
	expect(findReusableVerificationPass(ledger.entries, command, "fp-quoted")?.command).toBe(command);
	const block = formatVerificationBlock({
		entries: ledger.entries,
		liveFingerprint: "fp-quoted",
		requiredChecks: [command],
		now: 6_000,
	});
	expect(block).toContain(command);
	expect(block).toContain("PASS");
	expect(block).not.toContain("NOT RUN");
});

it("rejects quoted embedded payloads that hide untrusted verification syntax", () => {
	for (const command of [
		"bash -c 'pnpm test || true'",
		'bash -c "pnpm test || true"',
		"sh -c 'vitest run || echo ok'",
		"eval 'pnpm test || true'",
		"pwsh -Command 'pnpm test; exit 0'",
		"bash -lc 'pnpm test && true'",
		"bash -c 'pnpm test' || true",
		'bash -c "$CMD"',
		"bash -c '$CMD'",
		"eval '$CMD'",
		"node -e 'pnpm test || true'",
		"node --eval 'pnpm test || true'",
		"node -p 'pnpm test; exit 0'",
		'node -e "$CODE"',
		"python -c 'pnpm test || true'",
		"python3 -c 'pnpm test; exit 0'",
		'python3 -c "$CODE"',
		"ruby -e 'pnpm test || true'",
		"perl -e 'pnpm test || true'",
		"php -r 'pnpm test || true'",
		"pwsh -EncodedCommand AAAA",
		"pwsh -Command -",
		"env bash -c 'pnpm test || true'",
		"sudo -u root bash -c 'pnpm test || true'",
	]) {
		expect(isTrustworthyVerificationCommand(command), `embedded payload must be rejected: ${command}`).toBe(false);
	}
	for (const command of [
		"pnpm test",
		"pnpm check",
		"pnpm exec vitest run test/a.test.ts",
		'pnpm exec vitest run -t "foo || bar"',
		"bash -c 'pnpm test'",
		'bash -c "pnpm test"',
		"bash -lc 'pnpm vitest run -t \"foo || bar\"'",
		"eval 'pnpm test'",
		"pwsh -Command 'pnpm test'",
		"node -e 'pnpm test'",
		"python3 -c 'pnpm test'",
		"python3 -m pytest",
		"ruby -e 'pnpm test'",
		"env bash -c 'pnpm test'",
		"timeout 30 bash -c 'pnpm test'",
	]) {
		expect(isTrustworthyVerificationCommand(command), `trusted command must stay accepted: ${command}`).toBe(true);
	}
});

it("recursively validates env split-string payloads", () => {
	for (const command of [
		`env -S 'sh -c "false || true"'`,
		`env -S'sh -c "false || true"'`,
		`env --split-string 'sh -c "false || true"'`,
		`env --split-string='sh -c "false || true"'`,
		"env -iS 'pnpm test || true'",
		`nohup env -S 'sh -c "false || true"'`,
		`timeout 30 env -S 'sh -c "false || true"'`,
		'env -S "$CMD"',
		'env --split-string="$CMD"',
		"env SKIP_TESTS=1 pnpm test",
		"env FOO=1 SKIP_TESTS=1 pnpm test",
		"env -S",
	]) {
		expect(isTrustworthyVerificationCommand(command), `split-string payload must be rejected: ${command}`).toBe(false);
	}
	for (const command of [
		"env -S 'pnpm test'",
		"env -S'pnpm test'",
		"env --split-string 'pnpm test'",
		"env --split-string='pnpm test'",
		"env -iS 'pnpm test'",
		"nohup env -S 'pnpm test'",
		"env FOO=1 pnpm test",
		`env -S 'bash -c "pnpm test"'`,
	]) {
		expect(isTrustworthyVerificationCommand(command), `clean split-string command must pass: ${command}`).toBe(true);
	}
});

it("finds the real payload across combined and repeated interpreter flags", () => {
	for (const command of [
		'node -pe "process.exit(0)"',
		'node -ep "process.exit(0)"',
		'node -p -e "process.exit(0)"',
		'node --print --eval "process.exit(0)"',
		'node --eval --print "process.exit(0)"',
		'node -pe "$CODE"',
	]) {
		expect(isTrustworthyVerificationCommand(command), `combined flags must still inspect payload: ${command}`).toBe(false);
	}
	for (const command of [
		'node -pe "1 + 2"',
		'node -ep "1 + 2"',
		'node -p -e "1 + 2"',
		'node --print --eval "1 + 2"',
		'node --eval --print "1 + 2"',
		'node -p "1 + 2"',
	]) {
		expect(isTrustworthyVerificationCommand(command), `combined flags with clean payload must pass: ${command}`).toBe(true);
	}
});

it("validates script-interpreter payloads as code and still rejects explicit spoofing", () => {
	for (const command of [
		'node -e "setTimeout(function(){}, 500)"',
		"node -e 'const result = { ok: true }; console.log(result)'",
		'node -e "if (true) { console.log(1 && 2) }"',
		'node -p "1 + (2 * 3)"',
		"python3 -c 'print((1 + 2) * 3)'",
		"python3 -c 'import sys; print(sys.version)'",
		"ruby -e 'puts (1 + 2)'",
		"perl -e 'print(1 + 2)'",
		"php -r 'echo (1 + 2);'",
	]) {
		expect(isTrustworthyVerificationCommand(command), `legal script code must be accepted: ${command}`).toBe(true);
	}
	for (const command of [
		"node -e 'process.exit(0)'",
		'node -e "console.log(1); process.exit(0)"',
		"node -e 'process.exit()'",
		"python3 -c 'import sys; sys.exit(0)'",
		"ruby -e 'exit(0)'",
		"perl -e 'exit(0)'",
		"php -r 'exit(0);'",
		"node -e 'pnpm test || true'",
		"node -e 'git push origin main'",
		'node -e "$CODE"',
	]) {
		expect(isTrustworthyVerificationCommand(command), `explicit spoofing must stay rejected: ${command}`).toBe(false);
	}
});
