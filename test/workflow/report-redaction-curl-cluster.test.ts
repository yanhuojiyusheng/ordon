import { describe, expect, it } from "vitest";
import { redactCommandSecrets } from "../../src/workflow/report.ts";

const MASK = "[REDACTED]";

describe("redactCommandSecrets clustered curl boolean + credential short options", () => {
	it("masks -u/-U user credentials after clustered boolean short flags", () => {
		const positives: Array<[string, string]> = [
			["curl -su alice:secret --version", `curl -su ${MASK} --version`],
			["curl -vu alice:secret http://x", `curl -vu ${MASK} http://x`],
			["curl -sSu alice:secret http://x", `curl -sSu ${MASK} http://x`],
			["curl -sU alice:secret http://x", `curl -sU ${MASK} http://x`],
			["curl -sualice:secret http://x", `curl -su${MASK} http://x`],
			["curl -su 'alice:secret' http://x", `curl -su ${MASK} http://x`],
			["curl -sU=alice:secret http://x", `curl -sU=${MASK} http://x`],
		];
		for (const [input, expected] of positives) {
			const redacted = redactCommandSecrets(input);
			expect(redacted, input).toBe(expected);
			expect(redacted, input).not.toContain("alice:secret");
			expect(redactCommandSecrets(redacted), `idempotent: ${input}`).toBe(redacted);
		}
	});

	it("masks -b cookie payloads after clustered boolean short flags", () => {
		const positives: Array<[string, string]> = [
			["curl -sb 'sid=abc' http://x", `curl -sb '${MASK}' http://x`],
			["curl -vsb session=abc http://x", `curl -vsb ${MASK} http://x`],
			["curl -sb'sid=abc' http://x", `curl -sb'${MASK}' http://x`],
		];
		for (const [input, expected] of positives) {
			const redacted = redactCommandSecrets(input);
			expect(redacted, input).toBe(expected);
			expect(redacted, input).not.toMatch(/sid=abc|session=abc/);
			expect(redactCommandSecrets(redacted), `idempotent: ${input}`).toBe(redacted);
		}
	});

	it("keeps the existing standalone single-option forms masked", () => {
		const positives: Array<[string, string]> = [
			["curl -s -u alice:secret http://x", `curl -s -u ${MASK} http://x`],
			["curl -u alice:secret http://x", `curl -u ${MASK} http://x`],
			["curl -uuser:secret http://x", `curl -u${MASK} http://x`],
			["curl --user=alice:secret http://x", `curl --user=${MASK} http://x`],
			["curl -s -b 'sid=abc' http://x", `curl -s -b '${MASK}' http://x`],
			["curl -b'sid=abc' http://x", `curl -b'${MASK}' http://x`],
		];
		for (const [input, expected] of positives) {
			expect(redactCommandSecrets(input), input).toBe(expected);
		}
	});

	it("leaves ordinary curl flags, cookie-jar paths and non-curl commands untouched", () => {
		for (const safe of [
			"curl -sS http://x",
			"curl -sSL -o out.html http://example.com",
			"curl --url http://x",
			"curl -s -H 'Accept: application/json' http://x",
			"curl -b /tmp/cookies.txt http://x",
			"curl -sb /tmp/cookies.txt http://x",
			"curl -sb'/tmp/cookies.txt' http://x",
			"curl -XPUT https://example.com",
			"curl -Acurl/8.0 https://example.com",
			"curl -obody.txt https://example.com",
			"See https://example.com -run tests",
			"echo -sb nothing",
			"echo -su alice:secret",
		]) {
			expect(redactCommandSecrets(safe), safe).toBe(safe);
		}
	});

	it("never lets preceding value-taking flags or jar cookies swallow the curl anchor before real credentials", () => {
		const cases: Array<[string, string]> = [
			[
				"curl -XPUT -u alice:SuperSecretPass https://example.com",
				`curl -XPUT -u ${MASK} https://example.com`,
			],
			[
				'curl -obody.txt -b "session=SuperSecretCookie" https://example.com',
				`curl -obody.txt -b "${MASK}" https://example.com`,
			],
			[
				"curl -Acurl/8.0 -u alice:TopSecret https://example.com",
				`curl -Acurl/8.0 -u ${MASK} https://example.com`,
			],
			[
				'curl -b /tmp/cookies.txt -b "session=SuperSecretCookie" https://example.com',
				`curl -b /tmp/cookies.txt -b "${MASK}" https://example.com`,
			],
			[
				"curl -u alice:Pass1 -U proxy:Pass2 https://example.com",
				`curl -u ${MASK} -U ${MASK} https://example.com`,
			],
		];
		for (const [input, expected] of cases) {
			const redacted = redactCommandSecrets(input);
			expect(redacted, input).toBe(expected);
			expect(redactCommandSecrets(redacted), `idempotent: ${input}`).toBe(redacted);
		}
	});
});
