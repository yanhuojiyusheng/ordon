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
