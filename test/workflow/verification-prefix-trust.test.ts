import { expect, it } from "vitest";
import { isRecognizedVerificationCommand, isTrustworthyVerificationCommand } from "../../src/workflow/verification.js";

it("verification trust rejects negation and optioned-wrapper override prefixes", () => {
	for (const command of [
		// Shell pipeline negation: `! pnpm test` inverts the exit status.
		"! pnpm test",
		"! pnpm exec tsc --noEmit",
		"! pnpm vitest run",
		"! cargo test",
		// `env` options before the override assignment.
		"env -u X SKIP_TESTS=1 pnpm test",
		"env --unset X SKIP_TESTS=1 pnpm test",
		"env --unset=X SKIP_TESTS=1 pnpm test",
		"env -C . SKIP_TESTS=1 pnpm test",
		"env --chdir . SKIP_TESTS=1 pnpm test",
		"env --chdir=. SKIP_TESTS=1 pnpm test",
		"env -C. SKIP_TESTS=1 pnpm test",
		"env -u X FOO=1 SKIP_TESTS=1 pnpm test",
		// Wrapper commands followed by an override assignment.
		"sudo SKIP_TESTS=1 pnpm test",
		"sudo -u root SKIP_TESTS=1 pnpm test",
		"nice -n 1 SKIP_TESTS=1 pnpm test",
		"nice -n1 SKIP_TESTS=1 pnpm test",
		"timeout 10 SKIP_TESTS=1 pnpm test",
		"timeout -s KILL 10 SKIP_TESTS=1 pnpm test",
		"timeout --signal=KILL 10 NODE_OPTIONS=--inspect pnpm test",
		// Combined short-option clusters whose trailing flag takes a separate value (`sudo -Eu root …`).
		"sudo -Eu root SKIP_TESTS=1 pnpm test",
		"sudo -nEu root SKIP_TESTS=1 pnpm test",
		"sudo -iD /tmp SKIP_TESTS=1 pnpm test",
		"timeout -vk 5 10 SKIP_TESTS=1 pnpm test",
		"nice -vn 5 SKIP_TESTS=1 pnpm test",
		// Nested wrapper chains still fail closed.
		"env -C . sudo SKIP_TESTS=1 pnpm test",
		"sudo nice -n 1 SKIP_TESTS=1 pnpm test",
	]) {
		expect(isTrustworthyVerificationCommand(command), `must not trust bypass: ${command}`).toBe(false);
	}
});

it("verification trust keeps ordinary commands and benign env prefixes", () => {
	for (const command of [
		"pnpm test",
		"pnpm exec tsc --noEmit",
		"vitest run test/workflow/verification.test.ts",
		"cargo clippy --all-targets",
		"env FOO=1 pnpm test",
		"env FOO=1 BAR=2 pnpm test",
		"env -u X pnpm test",
		"env -C . pnpm test",
		"sudo pnpm test",
		"sudo -Eu root pnpm test",
		"timeout 10 pnpm test",
		"timeout -vk 5 10 pnpm test",
		"nice -vn 5 pnpm test",
		"env -iu FOO pnpm test",
		// Quoted/literal `!` in a filter pattern is an argument, not pipeline negation.
		"vitest run -t 'foo!bar'",
		'vitest run -t "foo!bar"',
		"vitest run -t foo!bar",
	]) {
		expect(isTrustworthyVerificationCommand(command), `must stay trustworthy: ${command}`).toBe(true);
	}
});

it("verification recognition does not treat negated or wrapped override commands as recognized checks", () => {
	for (const command of [
		"! pnpm test",
		"env -u X SKIP_TESTS=1 pnpm test",
		"env -C . SKIP_TESTS=1 pnpm test",
		"sudo SKIP_TESTS=1 pnpm test",
		"sudo -Eu root SKIP_TESTS=1 pnpm test",
		"nice -n 1 SKIP_TESTS=1 pnpm test",
		"timeout 10 SKIP_TESTS=1 pnpm test",
	]) {
		expect(isRecognizedVerificationCommand(command), `must not recognize bypass: ${command}`).toBe(false);
	}
	expect(isRecognizedVerificationCommand("pnpm test")).toBe(true);
});
