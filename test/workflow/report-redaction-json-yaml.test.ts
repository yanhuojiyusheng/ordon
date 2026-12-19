import { describe, expect, it } from "vitest";
import { redactCommandSecrets } from "../../src/workflow/report.ts";

const SECRET = "{{SECRET_jsonYaml01}}";

describe("redactCommandSecrets JSON/YAML colon credentials", () => {
	it("masks quoted JSON credential values across common key spellings while preserving non-credential fields and structure", () => {
		const raw = JSON.stringify({
			password: SECRET,
			passwd: SECRET,
			secret: SECRET,
			token: SECRET,
			api_key: SECRET,
			"api-key": SECRET,
			access_key: SECRET,
			credential: SECRET,
			session_id: SECRET,
			private_key: SECRET,
			credentials: SECRET,
			note: "keep me",
			sessionFile: "/tmp/session.jsonl",
			title: "report title",
			message: "done",
			timestamp: 1_720_000_000_000,
		});
		const redacted = redactCommandSecrets(raw);
		expect(redacted).not.toContain(SECRET);
		const parsed = JSON.parse(redacted) as Record<string, unknown>;
		for (const key of [
			"password",
			"passwd",
			"secret",
			"token",
			"api_key",
			"api-key",
			"access_key",
			"credential",
			"session_id",
			"private_key",
			"credentials",
		]) {
			expect(parsed[key], `${key} must be masked`).toBe("[REDACTED]");
		}
		expect(parsed.note).toBe("keep me");
		expect(parsed.sessionFile).toBe("/tmp/session.jsonl");
		expect(parsed.title).toBe("report title");
		expect(parsed.message).toBe("done");
		expect(parsed.timestamp).toBe(1_720_000_000_000);
	});

	it("masks curl -d JSON payloads and unquoted colon-form values without swallowing JSON delimiters", () => {
		const curl = `curl -d '{"password":"${SECRET}","secret":"${SECRET}","note":"keep"}' https://example.com/api`;
		const redactedCurl = redactCommandSecrets(curl);
		expect(redactedCurl).not.toContain(SECRET);
		expect(redactedCurl).toContain(`{"password":"[REDACTED]","secret":"[REDACTED]","note":"keep"}`);
		expect(redactedCurl).toContain("https://example.com/api");

		const bare = redactCommandSecrets(`{"password": ${SECRET}, "api_key": ${SECRET}, "note": "keep"}`);
		expect(bare).not.toContain(SECRET);
		expect(bare).toBe('{"password": [REDACTED], "api_key": [REDACTED], "note": "keep"}');

		const escaped = redactCommandSecrets(`{"secret": "pre\\"${SECRET}post", "note": "keep"}`);
		expect(escaped).not.toContain(SECRET);
		expect(escaped).toContain('"note": "keep"');
	});

	it("masks YAML colon credentials with quoted, unquoted and spaced values while leaving ordinary YAML keys intact", () => {
		const yaml = [
			`password: ${SECRET}`,
			`passwd: '${SECRET}'`,
			`secret: "${SECRET}"`,
			`token: ${SECRET}`,
			`api_key: ${SECRET}`,
			`access-key: ${SECRET}`,
			`credential: ${SECRET}`,
			`session_id: "${SECRET}"`,
			`private_key: '${SECRET}'`,
			`password_two: value with spaces ${SECRET}`,
			`note: keep this text`,
			`sessionFile: /tmp/session.jsonl`,
			`title: report title`,
			`message: done`,
			`timestamp: 2026-12-19T16:00:00Z`,
		].join("\n");
		const redacted = redactCommandSecrets(yaml);
		expect(redacted).not.toContain(SECRET);
		expect(redacted).toContain("password: [REDACTED]");
		expect(redacted).toContain("passwd: '[REDACTED]'");
		expect(redacted).toContain('secret: "[REDACTED]"');
		expect(redacted).toContain("note: keep this text");
		expect(redacted).toContain("sessionFile: /tmp/session.jsonl");
		expect(redacted).toContain("title: report title");
		expect(redacted).toContain("message: done");
		expect(redacted).toContain("timestamp: 2026-12-19T16:00:00Z");
	});

	it("does not redact token-usage counters or standalone plural tokens", () => {
		const stats = [
			'{"maxTokens": 128000, "totalTokens": 420, "inputTokens": 12, "outputTokens": 8, "max_tokens": 100, "tokens": 7, "token_count": 3, "tokenCount": 3, "maxToken": 5, "total_token": 9, "prompt_tokens": 11, "note": "keep"}',
			"maxTokens: 128000\ntotal_tokens: 42\ntokens: 7\ntoken_limit: 500\nnote: keep",
		].join("\n");
		expect(redactCommandSecrets(stats)).toBe(stats);
	});

	it("keeps long keys and plural token string credentials redacted", () => {
		const longKey = JSON.stringify({ organization_department_service_integration_secret: "hunter2" });
		expect(redactCommandSecrets(longKey)).toBe('{"organization_department_service_integration_secret":"[REDACTED]"}');
		const longPlaceholderKey = '{"organization_department_service_integration_password":"hunter2"}';
		expect(redactCommandSecrets(longPlaceholderKey)).toBe('{"organization_department_service_integration_password":"[REDACTED]"}');
		const segmentedKey = '{"x_token_a_b_c_d_e":"abc"}';
		expect(redactCommandSecrets(segmentedKey)).toBe('{"x_token_a_b_c_d_e":"[REDACTED]"}');
		for (const raw of ['{"tokens":"abc"}', '{"access_tokens":"abc"}']) {
			expect(redactCommandSecrets(raw), raw).not.toContain("abc");
			expect(redactCommandSecrets(raw), raw).toContain('"[REDACTED]"');
		}
	});

	it("stays linear on long unbroken and malformed-brace lines", () => {
		const huge = `${'a'.repeat(40_000)}: 1`;
		const started = performance.now();
		expect(redactCommandSecrets(huge)).toBe(huge);
		const elapsedUnbroken = performance.now() - started;
		expect(elapsedUnbroken, `40KB unbroken line took ${elapsedUnbroken.toFixed(1)}ms`).toBeLessThan(500);

		for (const [name, line] of [
			["token:{", "token:{".repeat(15_000)],
			["token:a{", "token:a{".repeat(15_000)],
			["placeholder braces", "password:{{".repeat(10_000)],
		] as const) {
			const t0 = performance.now();
			redactCommandSecrets(line);
			const elapsed = performance.now() - t0;
			expect(elapsed, `${name} x ${line.length}b took ${elapsed.toFixed(1)}ms`).toBeLessThan(500);
		}
	});

	it("is idempotent and leaves ordinary JSON/YAML metadata unchanged", () => {
		const ordinary = '{"note":"keep", "sessionFile":"/tmp/a", "title":"x", "message":"ok", "timestamp":1720000000000, "timeout":30}';
		expect(redactCommandSecrets(ordinary)).toBe(ordinary);
		const ordinaryYaml = "note: keep\ntitle: x\nmessage: ok\ntimestamp: 1720000000000\ntimeout: 30";
		expect(redactCommandSecrets(ordinaryYaml)).toBe(ordinaryYaml);

		const once = redactCommandSecrets(`{"password":"${SECRET}","api_key": ${SECRET},"note":"keep"}\nsecret: '${SECRET}'`);
		expect(redactCommandSecrets(once), "double redaction must not rewrite the masked text").toBe(once);
	});

	it("preserves natural-language markdown prose, TypeScript types, and formatted token counters while still masking inline secrets", () => {
		const prose = [
			"- Refresh token: rotate on every login and revoke old family",
			"- Password: hash with argon2id before persisting",
			"Error: invalid token: expected JWT",
			"interface Auth { token: string; password: string; api_key: undefined }",
			'{"token": null, "password": false}',
			"total_tokens: 12345 (cached 4000)",
			"tokens: 12.5k / 200k",
		].join("\n");
		expect(redactCommandSecrets(prose)).toBe(prose);

		const inlineSecret = `- Sent token: tok_secret_98765 and password: "${SECRET}" (api_key: key_abc123).`;
		const redacted = redactCommandSecrets(inlineSecret);
		expect(redacted).not.toContain("tok_secret_98765");
		expect(redacted).not.toContain(SECRET);
		expect(redacted).not.toContain("key_abc123");
		expect(redacted).toBe('- Sent token: [REDACTED] and password: "[REDACTED]" (api_key: [REDACTED]).');
		expect(redactCommandSecrets(redacted)).toBe(redacted);
	});

	it("masks backslash-escaped JSON credential quotes while preserving escaped structure, non-credential keys and numeric stats", () => {
		const raw = String.raw`{\"authToken\":\"${SECRET}\",\"api_key\":\"${SECRET}\",\"note\":\"keep me\",\"sessionFile\":\"/tmp/session.jsonl\",\"maxTokens\":\"128000\",\"total_tokens\":42}`;
		const redacted = redactCommandSecrets(raw);
		expect(redacted).not.toContain(SECRET);
		expect(redacted).toBe(
			String.raw`{\"authToken\":\"[REDACTED]\",\"api_key\":\"[REDACTED]\",\"note\":\"keep me\",\"sessionFile\":\"/tmp/session.jsonl\",\"maxTokens\":\"128000\",\"total_tokens\":42}`,
		);
		expect(redactCommandSecrets(redacted), "escaped redaction must be idempotent").toBe(redacted);
	});

	it("keeps inner escaped quotes inside escaped credential values and stays linear on malformed input", () => {
		const raw = String.raw`{\"secret\":\"pre\\\"${SECRET}\\\"post\",\"note\":\"keep\"}`;
		const redacted = redactCommandSecrets(raw);
		expect(redacted).not.toContain(SECRET);
		expect(redacted).toBe(String.raw`{\"secret\":\"[REDACTED]\",\"note\":\"keep\"}`);
		expect(redactCommandSecrets(redacted)).toBe(redacted);

		const malformed = String.raw`{\"token\":\"${"\\".repeat(20_000)}`;
		const started = performance.now();
		redactCommandSecrets(malformed);
		const elapsed = performance.now() - started;
		expect(elapsed, `malformed escaped-quote line took ${elapsed.toFixed(1)}ms`).toBeLessThan(500);
	});
});
