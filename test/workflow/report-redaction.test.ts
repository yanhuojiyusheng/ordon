import { describe, expect, it } from "vitest";
import { redactCommandSecrets } from "../../src/workflow/report.ts";

const TOKEN_SUFFIX_36 = "abcdefghijklmnopqrstuvwxyz0123456789";
const PEM_BODY = "MIIEowIBAAKCAQEA0123456789abcdefABCDEF0123456789abcdef";

describe("redactCommandSecrets known token forms and PEM private keys", () => {
	it("redacts additional GitHub, Slack, Stripe, PyPI, Shopify and GitLab token prefixes", () => {
		const tokens = [
			`ghs_${TOKEN_SUFFIX_36}`,
			`ghu_${TOKEN_SUFFIX_36}`,
			`ghr_${TOKEN_SUFFIX_36}`,
			"xapp-1-A0123456789-1234567890123-abcdefghijklmnopqrstuvwxyz",
			`rk_live_${"A1b2C3d4E5f6G7h8I9j0K1l2"}`,
			`rk_test_${"A1b2C3d4E5f6G7h8I9j0K1l2"}`,
			"pypi-AgEIcHlwaS5vcmc1234567890abcdef",
			"shpat_0123456789abcdef0123456789abcdef",
			"glptt-0123456789abcdef0123",
		];
		for (const secret of tokens) {
			const input = `before ${secret} after`;
			const redacted = redactCommandSecrets(input);
			expect(redacted, secret).not.toContain(secret);
			expect(redacted, secret).toContain("before ");
			expect(redacted, secret).toContain(" after");
			expect(redactCommandSecrets(redacted), `idempotent: ${secret}`).toBe(redacted);
		}
	});

	it("redacts every supported PEM private key block marker in multiline and single-line forms", () => {
		const markers = [
			"RSA PRIVATE KEY",
			"PRIVATE KEY",
			"EC PRIVATE KEY",
			"OPENSSH PRIVATE KEY",
			"DSA PRIVATE KEY",
			"ENCRYPTED PRIVATE KEY",
		];
		for (const marker of markers) {
			const begin = `-----BEGIN ${marker}-----`;
			const end = `-----END ${marker}-----`;
			const multiline = `before\n${begin}\n${PEM_BODY}\n${end}\nafter`;
			const redactedMultiline = redactCommandSecrets(multiline);
			expect(redactedMultiline, marker).toContain("[REDACTED_PEM_KEY]");
			expect(redactedMultiline, marker).not.toContain(PEM_BODY);
			expect(redactedMultiline, marker).not.toContain(begin);
			expect(redactedMultiline, marker).toContain("before\n");
			expect(redactedMultiline, marker).toContain("\nafter");

			const singleLine = `${begin}${PEM_BODY}${end}`;
			expect(redactCommandSecrets(singleLine), `single-line ${marker}`).toBe("[REDACTED_PEM_KEY]");
		}
	});

	it("redacts literal backslash-n escaped PEM blocks and JSON-escaped PEM strings", () => {
		const begin = "-----BEGIN PRIVATE KEY-----";
		const end = "-----END PRIVATE KEY-----";
		const literalNewline = String.fromCharCode(92) + "n";
		const escaped = `prefix ${begin}${literalNewline}${PEM_BODY}${literalNewline}${end} suffix`;
		const redactedEscaped = redactCommandSecrets(escaped);
		expect(redactedEscaped).toBe("prefix [REDACTED_PEM_KEY] suffix");

		const json = JSON.stringify({
			service: "demo",
			note: "keep",
			config: `${begin}${literalNewline}${PEM_BODY}${literalNewline}${end}`,
		});
		const redactedJson = redactCommandSecrets(json);
		expect(redactedJson).not.toContain(PEM_BODY);
		expect(redactedJson).not.toContain("BEGIN PRIVATE KEY");
		expect(redactedJson).toContain("[REDACTED_PEM_KEY]");
		expect(redactedJson).toContain("keep");
		expect(redactCommandSecrets(redactedJson)).toBe(redactedJson);
	});

	it("handles CRLF PEM blocks", () => {
		const crlfNewline = String.fromCharCode(13, 10);
		const crlf = `-----BEGIN RSA PRIVATE KEY-----${crlfNewline}${PEM_BODY}${crlfNewline}-----END RSA PRIVATE KEY-----`;
		const redacted = redactCommandSecrets(crlf);
		expect(redacted).toBe("[REDACTED_PEM_KEY]");
		expect(redactCommandSecrets(redacted)).toBe(redacted);
	});

	it("does not redact short token-like words or ordinary prose", () => {
		for (const text of [
			"ghs_short ghu_short ghr_short",
			"xapp-1-A",
			"rk_live_test rk_test_short",
			"pypi-short pypi-package",
			"shpat_short glptt-demo",
			"pypi.org/project/requests and shpat_config",
			"This document mentions BEGIN PRIVATE KEY markers but has no PEM block.",
		]) {
			expect(redactCommandSecrets(text), text).toBe(text);
		}
	});

	it("exempts *_count, *_len, *_length, *_flag metadata keys and source file:line references while still redacting real tokens", () => {
		for (const safe of [
			"token_count=42",
			"secret_len=32",
			"password_length=16",
			"api_key_flag=strict",
			"auth_flag=enabled",
			"session_id_count: 12",
			'{"tokenCount": 5, "secretLen": 64, "authFlag": "strict", "apiKeyFlag": true}',
			"cmd --token-count=10 --secret-len 32 --auth-flag=strict",
			"src/workflow/token-trace.ts:440: added create_wf branch",
			"See `src/workflow/token-trace.ts:440-445` and `src/secret-helper.ts:12:4`.",
			"password-validator.py:88",
		]) {
			expect(redactCommandSecrets(safe), safe).toBe(safe);
			expect(redactCommandSecrets(redactCommandSecrets(safe)), `idempotent: ${safe}`).toBe(safe);
		}

		// Real high-entropy known tokens and PEM keys are still redacted even under an exempt key name.
		const leaked = `token_count=ghp_${TOKEN_SUFFIX_36}`;
		const redacted = redactCommandSecrets(leaked);
		expect(redacted).not.toContain(TOKEN_SUFFIX_36);
		expect(redacted).toContain("[REDACTED]");
		expect(redactCommandSecrets(redacted)).toBe(redacted);
	});
});
