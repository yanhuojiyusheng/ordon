import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { hireMembers, saveTeam } from "../../src/team/team.ts";
import { redactCommandSecrets, renderReport, summarizeReceipt } from "../../src/workflow/report.ts";
import { OrdonRuntime } from "../../src/workflow/runtime.ts";
import { writeTaskLedger } from "../../src/workflow/task-store.ts";
import { freshProject, trackRuntime } from "../helpers/fixture.ts";
import { runtimeInternals } from "./_ledger-fixture.ts";

describe("report-redaction", () => {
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
});

describe("report-redaction-credential-headers", () => {
	/**
	 * Regression: `-H/--header` credential headers were matched by a hardcoded narrow header-name list, so
	 * credential-shaped headers like `X-Api-Token`, `X-Token` and `X-Auth` leaked short all-letter values in quoted
	 * header context (`looksLikeInlineColonSecret` alone skips such values).
	 */

	const SECRET = "mysecrettoken";

	it("masks credential-shaped headers in -H/--header quoted context regardless of value shape", () => {
		for (const command of [
			`curl -H 'X-Api-Token: ${SECRET}' http://x`,
			`curl -H "X-Api-Token: ${SECRET}" http://x`,
			`curl -H 'X-Token: ${SECRET}' http://x`,
			`curl -H 'X-Auth: ${SECRET}' http://x`,
			`curl --header 'X-Api-Token: ${SECRET}' http://x`,
			`curl --header="X-Access-Token: ${SECRET}" http://x`,
			`curl -H 'x-auth:${SECRET}' http://x`,
		]) {
			const redacted = redactCommandSecrets(command);
			expect(redacted.includes(SECRET), `credential header value leaked: ${redacted}`).toBe(false);
			expect(redacted.includes("http://x"), `the command URL must stay readable: ${redacted}`).toBe(true);
		}
		const single = redactCommandSecrets(`curl -H 'X-Api-Token: ${SECRET}' http://x`);
		expect(single).toContain("X-Api-Token: ");
		expect(single.startsWith("curl -H '")).toBe(true);
	});

	it("keeps header masking idempotent and preserves surrounding arguments", () => {
		const command = `curl -H 'X-Api-Key: ${SECRET}' -H 'X-Api-Token: ${SECRET}' http://x`;
		const once = redactCommandSecrets(command);
		expect(once.includes(SECRET)).toBe(false);
		expect(redactCommandSecrets(once)).toBe(once);
		expect(once).toContain("http://x");
	});

	it("masks X-Cookie headers in -H/--header context, including quoted values with inner quotes", () => {
		// Regression: `x-cookie` was in the legacy hardcoded header list but missing from `isCredentialKeyName`, so
		// `-H 'X-Cookie: a="abc123"'` fell back to the narrow quoted-header regex and leaked the tail after the quote.
		for (const command of [
			`curl -H 'X-Cookie: a="abc123"' http://x`,
			`curl -H 'X-Cookie: a="d"' http://x`,
			`curl -H "X-Cookie: a=\\"abc\\"" http://x`,
			`curl --header 'x-cookie: ${SECRET}' http://x`,
			`curl -H 'X-Cookie: a=1; b=2' http://x`,
		]) {
			const redacted = redactCommandSecrets(command);
			expect(redacted.includes("abc123") || redacted.includes(SECRET), `cookie value leaked: ${redacted}`).toBe(false);
			expect(/"d"/.test(redacted), `quoted cookie tail leaked: ${redacted}`).toBe(false);
			expect(redacted.includes("X-Cookie: ") || redacted.includes("x-cookie: ")).toBe(true);
			expect(redacted.includes("http://x"), `the command URL must stay readable: ${redacted}`).toBe(true);
			expect(redactCommandSecrets(redacted), `header masking must stay idempotent: ${redacted}`).toBe(redacted);
		}
	});

	it("does not mask ordinary non-credential headers in -H/--header context", () => {
		for (const command of [
			"curl -H 'Content-Type: application/json' http://x",
			"curl -H 'Accept: text/plain' http://x",
			"curl -H 'User-Agent: myclient' http://x",
			"curl --header 'X-Request-Id: req123' http://x",
			"curl -H 'X-Token-Count: five' http://x",
		]) {
			expect(redactCommandSecrets(command), `non-credential header must stay readable: ${command}`).toBe(command);
		}
	});
});

describe("report-redaction-curl-cluster", () => {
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
});

describe("report-redaction-headers", () => {
	/**
	 * Redaction gaps in `redactCommandSecrets`: colon-separated credential headers (`Cookie: …`, `X-Api-Key: …`, `Authorization: …`)
	 * and command-line credentials (`curl -u user:pass`, `mysql -p<password>`) used to pass through verbatim.
	 *
	 * Every positive case also keeps the surrounding legitimate text, and the negative cases pin that ordinary prose and port/path
	 * flags are not damaged by the new rules.
	 */

	const SECRET_COOKIE = "sess-9f3a1c7d";
	const SECRET_KEY = "key-7c2e1d4b";
	const SECRET_TOKEN = "tk-5182a9bd";
	const SECRET_PW = "hunter2-zz";

	it("masks colon-separated credential headers in report bodies and in quoted curl headers", () => {
		const body = redactCommandSecrets(`Request headers:\nCookie: ${SECRET_COOKIE}\nX-Api-Key: ${SECRET_KEY}\nAuthorization: Bearer ${SECRET_TOKEN}\nDone.`);
		expect(body.includes(SECRET_COOKIE) || body.includes(SECRET_KEY) || body.includes(SECRET_TOKEN), `no header value may survive: ${body}`).toBe(false);
		expect(body.includes("Request headers:") && body.includes("Done."), `the surrounding report text must stay intact: ${body}`).toBe(true);

		const curl = redactCommandSecrets(`curl -H "X-Api-Key: ${SECRET_KEY}" -H 'Cookie: ${SECRET_COOKIE}' https://api.example.com/v1`);
		expect(curl.includes(SECRET_KEY) || curl.includes(SECRET_COOKIE), `quoted header values must be masked too: ${curl}`).toBe(false);
		expect(curl.includes("https://api.example.com/v1"), `the URL is not a secret: ${curl}`).toBe(true);
	});

	it("masks curl/scp style user:password credentials and mysql attached passwords", () => {
		const userPass = redactCommandSecrets(`curl -u deploy:${SECRET_PW} https://example.com/upload`);
		expect(userPass.includes(SECRET_PW), `the -u password must be masked: ${userPass}`).toBe(false);
		const userEquals = redactCommandSecrets(`curl --user=deploy:${SECRET_PW} https://example.com`);
		expect(userEquals.includes(SECRET_PW), `the --user= form must be masked: ${userEquals}`).toBe(false);
		const mysql = redactCommandSecrets(`mysql -uroot -p${SECRET_PW} shop`);
		expect(mysql.includes(SECRET_PW), `the attached mysql password must be masked: ${mysql}`).toBe(false);
		expect(mysql.startsWith("mysql -uroot -p"), `the mysql command itself must stay readable: ${mysql}`).toBe(true);
		// The spaced form of a long option was already covered and must keep working.
		expect(redactCommandSecrets(`mysql --password ${SECRET_PW} shop`).includes(SECRET_PW)).toBe(false);
	});

	it("masks -H headers, PRIVATE-TOKEN, sshpass and postgres URLs while keeping rsync -u", () => {
		const command = [
			`curl -H Authorization:${SECRET_TOKEN} https://api.example.com/v1`,
			`curl -H "PRIVATE-TOKEN:${SECRET_TOKEN}" https://gitlab.example.com/api`,
			`curl --header=PRIVATE-TOKEN:${SECRET_TOKEN} https://gitlab.example.com/api`,
			`sshpass -p ${SECRET_PW} scp ./build.tgz deploy@host:/srv/app/`,
			`sshpass -p'${SECRET_PW}' scp ./build.tgz deploy@host:/srv/app/`,
			`postgres://deploy:${SECRET_PW}@db.example/app`,
		].join("\n");
		const redacted = redactCommandSecrets(command);
		expect(redacted.includes(SECRET_TOKEN) || redacted.includes(SECRET_PW), `no confirmed secret may survive: ${redacted}`).toBe(false);
		expect(redacted.includes("https://api.example.com/v1") && redacted.includes("https://gitlab.example.com/api"), `URLs stay readable: ${redacted}`).toBe(true);
		expect(redacted.includes("sshpass -p ") && redacted.includes("scp ./build.tgz"), `the sshpass command stays readable: ${redacted}`).toBe(true);
		expect(redacted.includes("postgres://[REDACTED]@db.example/app"), `the postgres URL keeps its shape: ${redacted}`).toBe(true);

		const rsync = `rsync -u src/ dst/`;
		expect(redactCommandSecrets(rsync), `rsync -u means --update and must not be masked: ${redactCommandSecrets(rsync)}`).toBe(rsync);
	});

	it("redacts report task and result bodies before renderReport writes a permanent report", () => {
		const task = `prepare the release\nrun curl -H Authorization:${SECRET_TOKEN} https://api.example.com`;
		const reply = `done;\nPRIVATE-TOKEN:${SECRET_TOKEN} was used`;
		const md = renderReport({
			taskId: "t-redaction-sink",
			member: "w1",
			task,
			reply,
			outcome: { status: "done", text: reply },
			startedAt: 1_000,
			finishedAt: 2_000,
			sessionFile: "/tmp/session.jsonl",
			selfEdits: 0,
			cleanupWarning: `leftover password=${SECRET_PW} in a warning`,
		});
		expect(md.includes(SECRET_TOKEN) || md.includes(SECRET_PW), `no secret may survive in the report: ${md}`).toBe(false);
		expect(md.includes("prepare the release") && md.includes("done;") && md.includes("## Task") && md.includes("## Result"), `report structure and prose stay intact: ${md}`).toBe(true);
		const failedWithDelivery = renderReport({
			taskId: "t-redaction-delivery",
			member: "w1",
			task: "deliver",
			reply: "",
			delivery: `built with sshpass -p ${SECRET_PW} scp out.tgz host:/srv/`,
			outcome: { status: "failed", text: "", error: "boom" },
			startedAt: 1_000,
			finishedAt: 2_000,
			sessionFile: "/tmp/session.jsonl",
			selfEdits: 0,
		});
		expect(failedWithDelivery.includes(SECRET_PW), `a delivered body must be redacted in ## Result: ${failedWithDelivery}`).toBe(false);
		expect(failedWithDelivery.includes("built with") && failedWithDelivery.includes("## Warnings"), `delivery prose and warnings stay intact: ${failedWithDelivery}`).toBe(true);
	});

	it("leaves ordinary prose, paths and port flags untouched", () => {
		for (const text of [
			"mkdir -p src/deep/nested && pnpm test",
			"docker run -p8080:80 -p 443:443 image",
			"the cookie policy: we only store a session id",
			"Plan: 3 steps, 2 done; note: keep the parser change small",
			"git clone https://example.com/repo.git && cd repo",
			"Authorization is required to push; tokens are mentioned in prose",
		]) {
			expect(redactCommandSecrets(text), `legitimate text must not be redacted: ${text}`).toBe(text);
		}
	});

	it("masks the --user space form, quoted -u values and quoted mysql attached passwords", () => {
		const spaceLong = redactCommandSecrets(`curl --user deploy:${SECRET_PW} https://example.com`);
		expect(spaceLong.includes(SECRET_PW), `--user <value> must be masked: ${spaceLong}`).toBe(false);
		const quotedUser = redactCommandSecrets(`curl -u 'deploy:${SECRET_PW}' https://example.com`);
		expect(quotedUser.includes(SECRET_PW), `a quoted -u value must be masked: ${quotedUser}`).toBe(false);
		expect(quotedUser.includes("curl -u ") && quotedUser.includes("https://example.com"), `the command itself must stay readable: ${quotedUser}`).toBe(true);
		const quotedMysql = redactCommandSecrets(`mysql -p'${SECRET_PW}' shop`);
		expect(quotedMysql.includes(SECRET_PW), `a single-quoted attached mysql password must be masked: ${quotedMysql}`).toBe(false);
		const doubleQuotedMysql = redactCommandSecrets(`mysqldump -p"${SECRET_PW}" shop > dump.sql`);
		expect(doubleQuotedMysql.includes(SECRET_PW), `a double-quoted attached password must be masked: ${doubleQuotedMysql}`).toBe(false);
		expect(doubleQuotedMysql.startsWith("mysqldump -p"), `the client command must stay readable: ${doubleQuotedMysql}`).toBe(true);
	});

	it("masks indented credential headers and JSON header objects", () => {
		const indented = redactCommandSecrets(`Indented request headers:\n  Cookie: ${SECRET_COOKIE}\n\tX-Api-Key: ${SECRET_KEY}\nend`);
		expect(indented.includes(SECRET_COOKIE) || indented.includes(SECRET_KEY), `indented header values must be masked: ${indented}`).toBe(false);
		expect(indented.includes("Indented request headers:") && indented.includes("end"), `surrounding text must stay intact: ${indented}`).toBe(true);
		const json = redactCommandSecrets(`{"X-Api-Key": "${SECRET_KEY}", "Cookie":"${SECRET_COOKIE}", "note": "keep me"}`);
		expect(json.includes(SECRET_KEY) || json.includes(SECRET_COOKIE), `JSON header values must be masked: ${json}`).toBe(false);
		expect(json.includes(`"note": "keep me"`), `non-credential keys must stay intact: ${json}`).toBe(true);
	});

	it("leaves docker's user:group flags and non-credential keys untouched", () => {
		for (const text of [
			"docker run --rm -u app:staff image",
			"docker run --user app:staff image",
			"docker compose run --user app:staff svc",
			'{"cookie_policy": "strict", "authorization_level": 3}',
			"curl x && docker run -u app:staff img",
			"mysql -e 'select 1' && docker run -d -p 8080:80 nginx",
		]) {
			expect(redactCommandSecrets(text), `a non-credential user:group or key must not be redacted: ${text}`).toBe(text);
		}
	});

	it("is idempotent for the new rules as well", () => {
		const once = redactCommandSecrets(
			`Cookie: ${SECRET_COOKIE}\n  X-Api-Key: ${SECRET_KEY}\ncurl --user deploy:${SECRET_PW} https://x\ncurl -u 'deploy:${SECRET_PW}' https://x\nmysql -p${SECRET_PW} db`,
		);
		expect(redactCommandSecrets(once), `double redaction must not rewrite the masked text: ${once}`).toBe(once);
	});

	it("masks inline colon credential headers while keeping surrounding prose and ordinary colons", () => {
		const body = redactCommandSecrets(`done PRIVATE-TOKEN:${SECRET_TOKEN} was used for the request.`);
		expect(body.includes(SECRET_TOKEN), `an inline header value must not survive: ${body}`).toBe(false);
		expect(body.includes("done PRIVATE-TOKEN:[REDACTED] was used for the request."), `surrounding prose must stay intact: ${body}`).toBe(true);

		const ordinary = redactCommandSecrets("Plan: 3 steps\nnote: keep this text\nnote authorization: required before deploy\nthe cookie policy: keep it\nsee https://example.com/a:b for details");
		expect(ordinary).toBe("Plan: 3 steps\nnote: keep this text\nnote authorization: required before deploy\nthe cookie policy: keep it\nsee https://example.com/a:b for details");

		const authorization = redactCommandSecrets(`retry with Authorization: Bearer ${SECRET_TOKEN} now`);
		expect(authorization.includes(SECRET_TOKEN), `inline Authorization must not survive: ${authorization}`).toBe(false);
		expect(authorization.includes("retry with Authorization: Bearer [REDACTED] now"), `inline Authorization keeps its prose: ${authorization}`).toBe(true);

		const cookie = redactCommandSecrets(`reply Cookie: a=1; session=${SECRET_COOKIE} was sent`);
		expect(cookie.includes(SECRET_COOKIE), `inline cookie pairs must not survive: ${cookie}`).toBe(false);
		expect(cookie.includes("reply Cookie: [REDACTED] was sent"), `inline cookie prose stays readable: ${cookie}`).toBe(true);

		const apiKey = redactCommandSecrets(`note X-Api-Key:${SECRET_KEY} done`);
		expect(apiKey.includes(SECRET_KEY), `inline X-Api-Key must not survive: ${apiKey}`).toBe(false);

		const tokenAuth = redactCommandSecrets(`retry with Authorization: token ${SECRET_TOKEN} now`);
		expect(tokenAuth.includes(SECRET_TOKEN), `inline Authorization token must not survive: ${tokenAuth}`).toBe(false);
		expect(tokenAuth.includes("retry with Authorization: token [REDACTED] now"), `inline token prose stays readable: ${tokenAuth}`).toBe(true);

		const digest = redactCommandSecrets(`done Authorization: Digest username="u", response="${SECRET_TOKEN}" was used`);
		expect(digest.includes(SECRET_TOKEN), `inline Authorization Digest response must not survive: ${digest}`).toBe(false);
		expect(digest.includes("done Authorization: Digest [REDACTED] was used"), `Digest prose stays readable: ${digest}`).toBe(true);

		const digestLine = redactCommandSecrets(`Authorization: Digest username="u", response="${SECRET_TOKEN}"`);
		expect(digestLine.includes(SECRET_TOKEN), `line-start Digest response must not survive: ${digestLine}`).toBe(false);

		const proxyDigestLine = redactCommandSecrets(`Proxy-Authorization: Digest username="u", response="${SECRET_KEY}"`);
		expect(proxyDigestLine.includes(SECRET_KEY), `line-start Proxy Digest response must not survive: ${proxyDigestLine}`).toBe(false);

		const proxyAuth = redactCommandSecrets(`note Proxy-Authorization: token ${SECRET_TOKEN} done`);
		expect(proxyAuth.includes(SECRET_TOKEN), `inline Proxy-Authorization token must not survive: ${proxyAuth}`).toBe(false);

		const proseCookie = "the cookie: keep this text";
		expect(redactCommandSecrets(proseCookie), "cookie prose without a pair must not be masked").toBe(proseCookie);

		const cookieUrl = "https://example.com/cookie:recipe";
		expect(redactCommandSecrets(cookieUrl), "a URL path segment must not be treated as a cookie header").toBe(cookieUrl);

		const trailing = redactCommandSecrets(`done PRIVATE-TOKEN:${SECRET_TOKEN}, done`);
		expect(trailing.includes(SECRET_TOKEN), `inline token with punctuation must not survive: ${trailing}`).toBe(false);
		expect(trailing.includes("done PRIVATE-TOKEN:[REDACTED], done"), `sentence punctuation must be preserved: ${trailing}`).toBe(true);

		const closingParen = redactCommandSecrets(`note X-Api-Key:${SECRET_KEY}) done`);
		expect(closingParen.includes(SECRET_KEY), `inline key with parenthesis must not survive: ${closingParen}`).toBe(false);
		expect(closingParen.includes("note X-Api-Key:[REDACTED]) done"), `closing parenthesis must be preserved: ${closingParen}`).toBe(true);

		const commaCookie = redactCommandSecrets(`reply Cookie: a=1, b=${SECRET_COOKIE} was sent`);
		expect(commaCookie.includes(SECRET_COOKIE), `the comma-separated cookie pair must not survive: ${commaCookie}`).toBe(false);
		expect(commaCookie.includes("reply Cookie: [REDACTED] was sent"), `cookie prose stays readable: ${commaCookie}`).toBe(true);

		const digestComma = redactCommandSecrets(`done Authorization: Digest username="u", response="${SECRET_TOKEN}", done`);
		expect(digestComma.includes(SECRET_TOKEN), `Digest response must not survive: ${digestComma}`).toBe(false);
		expect(digestComma.includes("done Authorization: Digest [REDACTED], done"), `Digest separator must not be swallowed: ${digestComma}`).toBe(true);

		const cookieQuery = "https://example.com?cookie:a=1";
		expect(redactCommandSecrets(cookieQuery), "a query string must not be treated as a cookie header").toBe(cookieQuery);
		// Prose that carries a credential shape is conservatively masked; prose with only an ordinary short word stays green.
		expect(redactCommandSecrets("the cookie: a=1"), "credential-shaped prose may be conservatively masked").toBe("the cookie: [REDACTED]");
		const proseWithoutCredential = "the cookie: keep this text";
		expect(redactCommandSecrets(proseWithoutCredential), "prose without a credential shape must stay green").toBe(proseWithoutCredential);

		const bareCommaCookie = redactCommandSecrets(`reply Cookie: a=1, ${SECRET_COOKIE} was sent`);
		expect(bareCommaCookie.includes(SECRET_COOKIE), `a bare comma-concatenated cookie value must not survive: ${bareCommaCookie}`).toBe(false);
		expect(bareCommaCookie.includes("reply Cookie: [REDACTED] was sent"), `bare cookie prose stays readable: ${bareCommaCookie}`).toBe(true);

		const shortBareCookie = redactCommandSecrets("reply Cookie: a=1, abc was sent");
		expect(shortBareCookie.includes("abc"), `a short comma-concatenated cookie secret must not survive: ${shortBareCookie}`).toBe(false);
		expect(shortBareCookie.includes("reply Cookie: [REDACTED] was sent"), `short cookie prose stays readable: ${shortBareCookie}`).toBe(true);

		for (const header of ["cookie", "cOoKiE", "cOOKIE"]) {
			const mixedCase = redactCommandSecrets(`done ${header}: a=1, ${SECRET_COOKIE} was sent`);
			expect(mixedCase.includes(SECRET_COOKIE), `inline ${header} must not survive: ${mixedCase}`).toBe(false);
			expect(mixedCase.includes(`done ${header}: [REDACTED] was sent`), `inline ${header} prose stays readable: ${mixedCase}`).toBe(true);
		}

		expect(redactCommandSecrets("reply Cookie: a=1, done"), "a short prose word after a cookie pair is conservatively masked").toBe("reply Cookie: [REDACTED]");

		const quotedCookie = redactCommandSecrets(`Set-Cookie: a=1; b="${SECRET_COOKIE}"; Path=/`);
		expect(quotedCookie.includes(SECRET_COOKIE), `a named double-quoted cookie value must not survive: ${quotedCookie}`).toBe(false);
		expect(quotedCookie.includes("Set-Cookie: [REDACTED]"), `quoted cookie header stays readable: ${quotedCookie}`).toBe(true);

		const singleQuotedCookie = redactCommandSecrets(`reply Cookie: b='${SECRET_COOKIE}' was sent`);
		expect(singleQuotedCookie.includes(SECRET_COOKIE), `a named single-quoted cookie value must not survive: ${singleQuotedCookie}`).toBe(false);
		expect(singleQuotedCookie.includes("reply Cookie: [REDACTED] was sent"), `single-quoted cookie prose stays readable: ${singleQuotedCookie}`).toBe(true);

		const mixedQuotedCookie = redactCommandSecrets(`done cOoKiE: a=1, b="${SECRET_COOKIE}" was sent`);
		expect(mixedQuotedCookie.includes(SECRET_COOKIE), `a mixed-case quoted cookie pair must not survive: ${mixedQuotedCookie}`).toBe(false);
		expect(mixedQuotedCookie.includes("done cOoKiE: [REDACTED] was sent"), `mixed-case quoted cookie prose stays readable: ${mixedQuotedCookie}`).toBe(true);

		const firstQuotedCookie = redactCommandSecrets(`reply Cookie: a="${SECRET_COOKIE}"; b=2`);
		expect(firstQuotedCookie.includes(SECRET_COOKIE), `a quoted first cookie value must not survive: ${firstQuotedCookie}`).toBe(false);
		expect(firstQuotedCookie.includes("reply Cookie: [REDACTED]"), `quoted first cookie prose stays readable: ${firstQuotedCookie}`).toBe(true);

		const shortBareValue = redactCommandSecrets(`done cookie: ${SECRET_COOKIE[0]}${SECRET_COOKIE[1]}${SECRET_COOKIE[2]} was sent`);
		expect(shortBareValue.includes(SECRET_COOKIE.slice(0, 3)), `a short first bare cookie value must not survive: ${shortBareValue}`).toBe(false);
		expect(shortBareValue.includes("done cookie: [REDACTED] was sent"), `short first bare prose stays readable: ${shortBareValue}`).toBe(true);

		const spacedSeparatorCookie = redactCommandSecrets(`Set-Cookie: a="x" ; b="${SECRET_COOKIE}"; Path=/`);
		expect(spacedSeparatorCookie.includes(SECRET_COOKIE), `a spaced semicolon cookie pair must not survive: ${spacedSeparatorCookie}`).toBe(false);
		expect(spacedSeparatorCookie.includes("Set-Cookie: [REDACTED]"), `spaced semicolon cookie stays readable: ${spacedSeparatorCookie}`).toBe(true);

		const spacedCommaCookie = redactCommandSecrets(`reply Cookie: a="x" , b="${SECRET_COOKIE}" was sent`);
		expect(spacedCommaCookie.includes(SECRET_COOKIE), `a spaced comma cookie pair must not survive: ${spacedCommaCookie}`).toBe(false);
		expect(spacedCommaCookie.includes("reply Cookie: [REDACTED] was sent"), `spaced comma cookie prose stays readable: ${spacedCommaCookie}`).toBe(true);

		const commaQuotedCookie = redactCommandSecrets(`reply Set-Cookie: a=1, "${SECRET_COOKIE}" was sent`);
		expect(commaQuotedCookie.includes(SECRET_COOKIE), `a comma-quoted cookie value must not survive: ${commaQuotedCookie}`).toBe(false);
		expect(commaQuotedCookie.includes("reply Set-Cookie: [REDACTED] was sent"), `comma-quoted cookie prose stays readable: ${commaQuotedCookie}`).toBe(true);

		const namedQuotedAfterComma = redactCommandSecrets(`reply Cookie: a=1, "b=${SECRET_COOKIE}"`);
		expect(namedQuotedAfterComma.includes(SECRET_COOKIE), `a named quote after a comma must not survive: ${namedQuotedAfterComma}`).toBe(false);
		expect(namedQuotedAfterComma.includes("reply Cookie: [REDACTED]"), `named quote after comma stays readable: ${namedQuotedAfterComma}`).toBe(true);

		const cookiePolicyProse = "the cookie policy: keep this text";
		expect(redactCommandSecrets(cookiePolicyProse), "ordinary cookie prose must stay green").toBe(cookiePolicyProse);

		const proseShortBare = "the cookie: keep this text";
		expect(redactCommandSecrets(proseShortBare), "prose short bare value must stay green").toBe(proseShortBare);
	});

	it("masks bare AWS IAM (AKIA) and STS temporary (ASIA) access key ids in prose", () => {
		for (const key of ["AKIAABCDEFGHIJKLMNOP", "ASIAABCDEFGHIJKLMNOP"]) {
			const safe = redactCommandSecrets(`deploy used ${key} to upload`);
			expect(safe.includes(key), `a bare AWS key (${key}) must not survive: ${safe}`).toBe(false);
			expect(safe.includes("deploy used [REDACTED] to upload"), `the surrounding prose stays readable: ${safe}`).toBe(true);
		}
	});

	it("masks space-separated Digest/AWS4 parameters, line-start headers with loose separators, and escaped quotes inside curl -H", () => {
		const values = [SECRET_COOKIE, SECRET_KEY, SECRET_TOKEN, SECRET_PW];
		const lines = [
			`Cookie: a="x" ; b=${SECRET_COOKIE}`,
			`Cookie: a="x" , b=${SECRET_COOKIE}`,
			`Set-Cookie: a=1,"${SECRET_COOKIE}"`,
			`Authorization: Digest username="u", response="${SECRET_TOKEN}"`,
			`Authorization: Digest username="u" response="${SECRET_TOKEN}"`,
			`Authorization: AWS4-HMAC-SHA256 Credential=${SECRET_KEY} Signature=${SECRET_TOKEN} SignedHeaders=host;x-amz-date`,
			`proxy-authorization: Digest username="u" , response="${SECRET_TOKEN}"`,
			`done Authorization: Digest username="u" response="${SECRET_TOKEN}" was used`,
		];
		for (const line of lines) {
			const redacted = redactCommandSecrets(line);
			for (const value of values) expect(redacted.includes(value), `no value may survive (${line}): ${redacted}`).toBe(false);
		}
		const inlineSpaceDigest = redactCommandSecrets(`done Authorization: Digest username="u" response="${SECRET_TOKEN}" was used`);
		expect(inlineSpaceDigest).toBe("done Authorization: Digest [REDACTED] was used");

		const commands = [
			`curl -H 'Cookie: a="x" ; b=${SECRET_COOKIE}' https://api.example.com/v1`,
			`curl -H "Cookie: a=\\"x\\" ; b=${SECRET_COOKIE}" https://api.example.com/v1`,
			`curl --header "proxy-authorization: Digest username=\\"u\\", response=\\"${SECRET_TOKEN}\\"" https://api.example.com/v1`,
			`curl --header "Authorization: Digest username=\\"u\\" response=\\"${SECRET_TOKEN}\\"" https://api.example.com/v1`,
		];
		for (const command of commands) {
			const redacted = redactCommandSecrets(command);
			for (const value of values) expect(redacted.includes(value), `no value may survive (${command}): ${redacted}`).toBe(false);
			expect(redacted.includes("https://api.example.com/v1"), `the URL after the header stays readable (${command}): ${redacted}`).toBe(true);
		}
		const once = redactCommandSecrets(commands.join("\n"));
		expect(redactCommandSecrets(once), `double redaction must be stable: ${once}`).toBe(once);
	});

	it("redacts secrets in summarizeReceipt, persisted tasks.json lastReportText, and progress/blocker receipts", async () => {
		const stsKey = "ASIAABCDEFGHIJKLMNOP";
		const digestSecret = "digest-sec-81ab22";
		const summaryReply = summarizeReceipt(
			`Summary: checked Authorization: Digest username="u" response="${digestSecret}" with ${stsKey}`,
			undefined,
			"t-sum-1",
			"t-sum-1.md",
		);
		expect(summaryReply).not.toContain(stsKey);
		expect(summaryReply).not.toContain(digestSecret);

		const { dir, paths, team } = freshProject("redaction-runtime-sinks");
		hireMembers(team, paths, [{ name: "w1", codename: "Lin", role: "worker", department: "" }]);
		saveTeam(paths, team);
		const taskId = "t-redact-sink-1";
		writeTaskLedger(
			paths,
			new Map([
				[
					taskId,
					{
						taskId,
						target: "w1",
						assigner: "boss",
						assignerLabel: "boss",
						text: "verify redaction sinks",
						state: "active",
						reportPath: join(paths.projectRoot, ".pi/ordon", "seed-report.md"),
						createdAt: Date.now(),
						generation: 1,
					},
				],
			]),
		);
		const bossInbox: string[] = [];
		const rt = new OrdonRuntime({
			cwd: dir,
			sessionId: "sess-redact-sinks",
			idleCoalesceMs: 0,
			deliverToBoss: (text) => {
				bossInbox.push(text);
			},
			onWarning: () => {},
		});
		trackRuntime(rt);
		try {
			rt.start();
			const sender = runtimeInternals(rt).team.members.w1!;
			runtimeInternals(rt).delivery.deliverReport(sender, {
				kind: "report",
				generation: 1,
				escalate: false,
				text: `progress hit ${stsKey} and Authorization: Digest username="u" response="${digestSecret}"`,
				reportKind: "progress",
				taskId,
			});
			runtimeInternals(rt).delivery.deliverReport(sender, {
				kind: "report",
				generation: 1,
				text: `blocked on ${stsKey}`,
				reportKind: "blocker",
				taskId,
				escalate: true,
				severity: "critical",
				reason: `leaked ${stsKey} in reason`,
			});
			const reply = await rt.handleMemberRpc("w1", {
				kind: "deliver",
				requestId: "r-redact-1",
				generation: 1,
				taskId,
				fields: {
					summary: `fixed using ${stsKey} and Authorization: Digest username="u" response="${digestSecret}"`,
				},
				body: `fixed using ${stsKey} and Authorization: Digest username="u" response="${digestSecret}"`,
			});
			expect(reply.ok, `deliver must succeed: ${reply.text}`).toBe(true);

			const rawTasks = readFileSync(paths.tasks, "utf8");
			expect(rawTasks, "tasks.json lastReportText must never persist raw ASIA keys").not.toContain(stsKey);
			expect(rawTasks, "tasks.json lastReportText must never persist raw space-separated Digest secrets").not.toContain(digestSecret);

			const combinedInbox = bossInbox.join("\n---\n");
			expect(combinedInbox).toContain("[progress from Lin]");
			expect(combinedInbox).toContain("[reply from Lin]");
			expect(combinedInbox).not.toContain(stsKey);
			expect(combinedInbox).not.toContain(digestSecret);

			if (existsSync(paths.timeline)) {
				const rawTimeline = readFileSync(paths.timeline, "utf8");
				expect(rawTimeline).not.toContain(stsKey);
				expect(rawTimeline).not.toContain(digestSecret);
			}
		} finally {
			rt.stop();
		}
	});

	it("masks curl short options whose value is attached (`-b'session=…'`, `-bsession=…`, `-HX-Api-Key:…`, `-H'X-Cookie: a=b'`)", () => {
		const MASK = "[REDACTED]";
		const positives: Array<[string, string]> = [
			["curl -b'session=curlSession42' http://x", `curl -b'${MASK}' http://x`],
			["curl -bsession=curlSession42 http://x", `curl -b${MASK} http://x`],
			["curl -HX-Api-Key:curlKey42 http://x", `curl -HX-Api-Key:${MASK} http://x`],
			["curl -H'X-Api-Key: curlKey42' http://x", `curl -H'X-Api-Key: ${MASK}' http://x`],
			["curl -H'X-Cookie: a=b' http://x", `curl -H'X-Cookie: ${MASK}' http://x`],
			["curl -uuser:curlPass42 http://x", `curl -u${MASK} http://x`],
		];
		for (const [input, expected] of positives) {
			const redacted = redactCommandSecrets(input);
			expect(redacted, input).toBe(expected);
			expect(redacted, input).not.toMatch(/curlSession42|curlKey42|curlPass42/);
			expect(redactCommandSecrets(redacted), `idempotent: ${input}`).toBe(redacted);
		}
		for (const safe of [
			"curl -b /tmp/cookies.txt http://x",
			"curl -b/tmp/cookies.txt http://x",
			"curl -sS http://x",
			"curl -HAccept:application/json http://x",
			"the -b flag stores an output file; the -H flag adds a header",
		]) {
			expect(redactCommandSecrets(safe), safe).toBe(safe);
		}
	});
});

describe("report-redaction-json-yaml", () => {
	const SECRET = "{{SECRET_jsonYaml01}}";

	// Budget CPU time, not wall clock, so parallel vitest scheduling cannot fail the linearity checks.
	// Prefer thread CPU time; older runtimes fall back to process-wide `process.cpuUsage()` (microseconds).
	function cpuNowMs(): number {
		const usage = typeof process.threadCpuUsage === "function" ? process.threadCpuUsage() : process.cpuUsage();
		return (usage.user + usage.system) / 1000;
	}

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

		it("keeps tokenShare numeric statistics and TS type annotations readable while redacting non-numeric or credential-prefixed shares", () => {
			const safeStats = [
				"tokenShare: 0,",
				"\ttokenShare: number | undefined;",
				'{"tokenShare": 0, "inputTokenShare": 0.25}',
				"const tokenShare = 0;",
			].join("\n");
			expect(redactCommandSecrets(safeStats)).toBe(safeStats);

			const redacted = redactCommandSecrets(
				[
					'tokenShare: "abc123secret"',
					'accessTokenShare: "abc123secret"',
					'{"tokenShare": "abc123secret"}',
				].join("\n"),
			);
			expect(redacted).not.toContain("abc123secret");
			expect(redacted).toContain('tokenShare: "[REDACTED]"');
			expect(redacted).toContain('accessTokenShare: "[REDACTED]"');
			expect(redacted).toContain('{"tokenShare": "[REDACTED]"}');

			// Conservative negatives: non-`number | undefined` types and quoted numerics stay redacted.
			const conservative = redactCommandSecrets(
				[
					`tokenShare: string | number;`,
					`tokenShare: "0.25"`,
				].join("\n"),
			);
			expect(conservative).not.toContain("string | number");
			expect(conservative).not.toContain("0.25");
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

		it("masks camelCase, snake_case and kebab-case credential keys without over-redacting ordinary words or counters", () => {
			for (const raw of [
				'{"secretKey":"abc"}',
				'{"passwordHash":"abc"}',
				'{"apiSecret":"abc"}',
				'{"secret":"abc"}',
				'{"accessKey":"abc"}',
				'{"authToken":"abc"}',
				'{"clientSecret":"abc"}',
				'{"privateKey":"abc"}',
				'{"secret_key":"abc"}',
				'{"api-key":"abc"}',
				'{"sessionId":"abc"}',
			]) {
				const expected = raw.replace('"abc"', '"[REDACTED]"');
				const redacted = redactCommandSecrets(raw);
				expect(redacted, raw).toBe(expected);
				expect(redactCommandSecrets(redacted), `idempotent: ${raw}`).toBe(redacted);
			}
			for (const raw of ['{"apiSecret":"[REDACTED]"}', '{"secret":"[REDACTED]"}', '{"accessKey":"[REDACTED]"}']) {
				expect(redactCommandSecrets(raw), raw).toBe(raw);
			}
			for (const raw of [
				'{"tokenizer":"gpt4"}',
				'{"author":"alice"}',
				'{"secretary":"bob"}',
				'{"keyboard":"qwerty"}',
				'{"publicKey":"abc"}',
				'{"secrets":3}',
				'{"secretCount": 3}',
			]) {
				expect(redactCommandSecrets(raw), raw).toBe(raw);
			}
			const ordinaryAssignments =
				"tokenizer=abc secretary=bob author=alice keyboard=qwerty publicKey=abc secrets=3 --tokenizer=abc --secretary bob --author alice --public-key abc";
			expect(redactCommandSecrets(ordinaryAssignments)).toBe(ordinaryAssignments);
			expect(redactCommandSecrets("secretKey=abc passwordHash=abc apiSecret=abc --secret-key abc --password-hash=abc")).toBe(
				"secretKey=[REDACTED] passwordHash=[REDACTED] apiSecret=[REDACTED] --secret-key=[REDACTED] --password-hash=[REDACTED]",
			);
		});

		it("redacts := assignments and pass credential keys without over-redacting ordinary pass words", () => {
			for (const [input, expected] of [
				['password := "mysecret"', "password := [REDACTED]"],
				['api_key := "sk-123"', "api_key := [REDACTED]"],
				['secret := "abc"', "secret := [REDACTED]"],
				['token := "tok123"', "token := [REDACTED]"],
				["password :[REDACTED] \"mysecret\"", 'password :[REDACTED] "[REDACTED]"'],
				["api_key :[REDACTED] \"sk-123\"", 'api_key :[REDACTED] "[REDACTED]"'],
			] as const) {
				const redacted = redactCommandSecrets(input);
				expect(redacted, input).toBe(expected);
				expect(redactCommandSecrets(redacted), `idempotent: ${input}`).toBe(redacted);
			}
			for (const input of [
				"DB_PASS=s3cr3t",
				"db_pass: s3cr3t",
				'{"dbPass":"s3cr3t"}',
				"smtp_pass=xyz",
				"pg_pass=xyz",
				"user_pass=xyz",
				"root_pass=xyz",
				"admin_pass=xyz",
				"auth_pass=xyz",
				"redis_pass=xyz",
				"pass: hunter2",
			]) {
				const redacted = redactCommandSecrets(input);
				expect(redacted, input).not.toContain("s3cr3t");
				expect(redacted, input).not.toContain("xyz");
				expect(redacted, input).not.toContain("hunter2");
				expect(redacted, input).toContain("[REDACTED]");
				expect(redactCommandSecrets(redacted), `idempotent: ${input}`).toBe(redacted);
			}
			for (const input of [
				"verdict: pass",
				"status: pass",
				"test: pass",
				"passed=true",
				"passing=true",
				"bypass=1",
				"compass=north",
				"passage=text",
				"passive=true",
				"passenger=bob",
				"password_count: 3",
				"password_count: [REDACTED]",
				"pass_count: 3",
				'key := "secret"',
			]) {
				expect(redactCommandSecrets(input), input).toBe(input);
			}
		});

		it("redacts concatenated env credential names, kebab api-key assignments, and curl cookie payloads without over-redacting paths", () => {
			for (const [input, expected] of [
				["PGPASSWORD=secret", "PGPASSWORD=[REDACTED]"],
				["pgpassword=secret", "pgpassword=[REDACTED]"],
				["PGPASSWORD: secret", "PGPASSWORD: [REDACTED]"],
				["export PGPASSWORD=secret", "export PGPASSWORD=[REDACTED]"],
				['{"PGPASSWORD":"secret"}', '{"PGPASSWORD":"[REDACTED]"}'],
				["SSHPASS=secret", "SSHPASS=[REDACTED]"],
				["sshpass=secret", "sshpass=[REDACTED]"],
				["SSHPASS: secret", "SSHPASS: [REDACTED]"],
				["export SSHPASS=secret", "export SSHPASS=[REDACTED]"],
				['{"SSHPASS":"secret"}', '{"SSHPASS":"[REDACTED]"}'],
				["REDISCLI_AUTH=secret", "REDISCLI_AUTH=[REDACTED]"],
				["rediscli_auth=secret", "rediscli_auth=[REDACTED]"],
				["REDISCLI_AUTH: secret", "REDISCLI_AUTH: [REDACTED]"],
				["export REDISCLI_AUTH=secret", "export REDISCLI_AUTH=[REDACTED]"],
				['{"REDISCLI_AUTH":"secret"}', '{"REDISCLI_AUTH":"[REDACTED]"}'],
				["MYSQL_PWD=secret", "MYSQL_PWD=[REDACTED]"],
				["mysql-pwd=secret", "mysql-pwd=[REDACTED]"],
				["MYSQL_PWD: secret", "MYSQL_PWD: [REDACTED]"],
				["export MYSQL_PWD=secret", "export MYSQL_PWD=[REDACTED]"],
				['{"MYSQL_PWD":"secret"}', '{"MYSQL_PWD":"[REDACTED]"}'],
				["api-key=secret", "api-key=[REDACTED]"],
				["export api-key=secret", "export api-key=[REDACTED]"],
				["api-key: secret", "api-key: [REDACTED]"],
				['{"api-key":"secret"}', '{"api-key":"[REDACTED]"}'],
				['curl -b "session=secret" https://example.com', 'curl -b "[REDACTED]" https://example.com'],
				["curl -b 'a=1; b=2' https://example.com", "curl -b '[REDACTED]' https://example.com"],
				["curl --cookie session=secret https://example.com", "curl --cookie=[REDACTED] https://example.com"],
				["curl --cookie=session=secret https://example.com", "curl --cookie=[REDACTED] https://example.com"],
			] as const) {
				const redacted = redactCommandSecrets(input);
				expect(redacted, input).toBe(expected);
				expect(redacted, input).not.toContain("secret");
				expect(redactCommandSecrets(redacted), `idempotent: ${input}`).toBe(redacted);
			}
			for (const safe of [
				"curl -b /path/to/cookies.txt https://example.com",
				"curl --cookie /path/to/cookies.txt https://example.com",
				"curl --cookie=/path/to/cookies.txt https://example.com",
				"PWD=/home/user",
				"verdict: pass",
				"passed=true",
				"bypass=1",
				"tokenizer",
				"secretary",
				"password_count: 3",
				"publicKey",
			]) {
				expect(redactCommandSecrets(safe), safe).toBe(safe);
			}
		});

		it("redacts npm auth tokens, scoped container login passwords, htpasswd batch passwords, and PGPASS", () => {
			for (const [input, expected] of [
				["npm config set //registry.npmjs.org/:_authToken npmSecret42", "npm config set //registry.npmjs.org/:_authToken [REDACTED]"],
				["npm config set //registry.npmjs.org/:_authToken=npmSecret42", "npm config set //registry.npmjs.org/:_authToken=[REDACTED]"],
				['npm config set //registry.npmjs.org/:_authToken "npmSecret42"', "npm config set //registry.npmjs.org/:_authToken [REDACTED]"],
				["npm config set authToken npmSecret42", "npm config set authToken [REDACTED]"],
				["npm config set //registry.npmjs.org/:_authToken = npmSecret42", "npm config set //registry.npmjs.org/:_authToken = [REDACTED]"],
				["docker login -u alice -p dockerSecret42 registry.example.com", "docker login -u alice -p [REDACTED] registry.example.com"],
				["docker login -u alice --password dockerSecret42 registry.example.com", "docker login -u alice --password=[REDACTED] registry.example.com"],
				["docker login -u alice --password=dockerSecret42 registry.example.com", "docker login -u alice --password=[REDACTED] registry.example.com"],
				["docker login -u alice -pdockerSecret42 registry.example.com", "docker login -u alice -p[REDACTED] registry.example.com"],
				["podman login -u alice -p dockerSecret42 registry.example.com", "podman login -u alice -p [REDACTED] registry.example.com"],
				["nerdctl login -u alice -p dockerSecret42 registry.example.com", "nerdctl login -u alice -p [REDACTED] registry.example.com"],
				["helm registry login -u alice -p dockerSecret42 registry.example.com", "helm registry login -u alice -p [REDACTED] registry.example.com"],
				["htpasswd -b /etc/nginx/.htpasswd alice htSecret42", "htpasswd -b /etc/nginx/.htpasswd alice [REDACTED]"],
				["htpasswd -B .htpasswd bob htSecret42", "htpasswd -B .htpasswd bob [REDACTED]"],
				["htpasswd -cb file user htSecret42", "htpasswd -cb file user [REDACTED]"],
				["htpasswd -b -c file user htSecret42", "htpasswd -b -c file user [REDACTED]"],
				["PGPASS = pgSecret42", "PGPASS = [REDACTED]"],
				["PGPASS=pgSecret42", "PGPASS=[REDACTED]"],
				["pgpass: pgSecret42", "pgpass: [REDACTED]"],
				["pgpass=pgSecret42", "pgpass=[REDACTED]"],
				["export PGPASS=pgSecret42", "export PGPASS=[REDACTED]"],
				['{"PGPASS":"pgSecret42"}', '{"PGPASS":"[REDACTED]"}'],
			] as const) {
				const redacted = redactCommandSecrets(input);
				expect(redacted, input).toBe(expected);
				expect(redacted, input).not.toContain("Secret42");
				expect(redactCommandSecrets(redacted), `idempotent: ${input}`).toBe(redacted);
			}
			for (const safe of [
				"npm config set registry https://registry.npmjs.org/",
				"npm config get //registry.npmjs.org/:_authToken",
				"docker run -p 8080:8080 image",
				"docker run --name login -p 8080:8080 image",
				"docker login -u alice -p --username bob registry.example.com",
				"htpasswd -c file user",
				"htpasswd -n file user",
				"htpasswd -b file user",
				"verdict: pass",
				"passed=true",
				"bypass=1",
				"tokenizer",
				"secretary",
				"password_count: 3",
				"publicKey",
			]) {
				expect(redactCommandSecrets(safe), safe).toBe(safe);
			}
		});

		it("redacts AWS credential config, npm _auth, curl proxy/user variants, and structured JSON auth without false positives", () => {
			const MASK = "[REDACTED]";
			const positives: Array<[string, string]> = [
				["aws configure set aws_secret_access_key awsSecret42", `aws configure set aws_secret_access_key ${MASK}`],
				["aws configure set default.aws_secret_access_key awsSecret42", `aws configure set default.aws_secret_access_key ${MASK}`],
				["default.aws_secret_access_key awsSecret42", `default.aws_secret_access_key ${MASK}`],
				["aws_secret_access_key awsSecret42", `aws_secret_access_key ${MASK}`],
				["aws configure set aws_access_key_id awsSecret42", `aws configure set aws_access_key_id ${MASK}`],
				["aws configure set aws_session_token awsSecret42", `aws configure set aws_session_token ${MASK}`],
				['aws configure set aws_secret_access_key "awsSecret42"', `aws configure set aws_secret_access_key ${MASK}`],
				["npm config set //registry.npmjs.org/:_auth awsSecret42", `npm config set //registry.npmjs.org/:_auth ${MASK}`],
				["npm config set //registry.npmjs.org/:_auth=awsSecret42", `npm config set //registry.npmjs.org/:_auth=${MASK}`],
				['npm config set //registry.npmjs.org/:_auth "awsSecret42"', `npm config set //registry.npmjs.org/:_auth ${MASK}`],
				["npm config set _auth awsSecret42", `npm config set _auth ${MASK}`],
				["npm config set auth awsSecret42", `npm config set auth ${MASK}`],
				["curl -uadmin:awsSecret42 https://example.com", `curl -u${MASK} https://example.com`],
				["curl -U user:awsSecret42 https://example.com", `curl -U ${MASK} https://example.com`],
				["curl -Uuser:awsSecret42 https://example.com", `curl -U${MASK} https://example.com`],
				["curl --proxy-user user:awsSecret42 https://example.com", `curl --proxy-user ${MASK} https://example.com`],
				["curl --proxy-user=user:awsSecret42 https://example.com", `curl --proxy-user=${MASK} https://example.com`],
				['{"auth":"awsSecret42","note":"keep"}', `{"auth":"${MASK}","note":"keep"}`],
				['{"auth": "awsSecret42", "author": "alice", "authEnabled": true}', `{"auth": "${MASK}", "author": "alice", "authEnabled": true}`],
				['DOCKER_AUTH_CONFIG=\'{"auth":"awsSecret42"}\'', `DOCKER_AUTH_CONFIG='{"auth":"${MASK}"}'`],
				[String.raw`{\"auth\":\"awsSecret42\"}`, String.raw`{\"auth\":\"${MASK}\"}`],
			];
			for (const [input, expected] of positives) {
				const redacted = redactCommandSecrets(input);
				expect(redacted, input).toBe(expected);
				expect(redacted, input).not.toContain("awsSecret42");
				expect(redactCommandSecrets(redacted), `idempotent: ${input}`).toBe(redacted);
			}
			for (const safe of [
				"aws configure set region us-east-1",
				"aws configure get aws_secret_access_key",
				"aws configure get aws_secret_access_key --profile prod",
				"the aws_secret_access_key is configured",
				"npm config get //registry.npmjs.org/:_auth",
				"npm config set oauth enabled",
				"npm config set myauth enabled",
				"curl --user-agent test https://example.com",
				"curl -sS https://example.com",
				"Auth: required",
				'"Auth: required"',
				'{"author":"alice","authEnabled":true,"authMode":"none","authentication":"ok"}',
			]) {
				expect(redactCommandSecrets(safe), safe).toBe(safe);
			}
		});

		it("stays linear on long unbroken and malformed-brace lines", () => {
			const huge = `${'a'.repeat(40_000)}: 1`;
			const started = cpuNowMs();
			expect(redactCommandSecrets(huge)).toBe(huge);
			const elapsedUnbroken = cpuNowMs() - started;
			expect(elapsedUnbroken, `40KB unbroken line took ${elapsedUnbroken.toFixed(1)}ms CPU`).toBeLessThan(500);

			for (const [name, line] of [
				["token:{", "token:{".repeat(15_000)],
				["token:a{", "token:a{".repeat(15_000)],
				["placeholder braces", "password:{{".repeat(10_000)],
			] as const) {
				const t0 = cpuNowMs();
				redactCommandSecrets(line);
				const elapsed = cpuNowMs() - t0;
				expect(elapsed, `${name} x ${line.length}b took ${elapsed.toFixed(1)}ms CPU`).toBeLessThan(500);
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
			const started = cpuNowMs();
			redactCommandSecrets(malformed);
			const elapsed = cpuNowMs() - started;
			expect(elapsed, `malformed escaped-quote line took ${elapsed.toFixed(1)}ms CPU`).toBeLessThan(500);
		});
	});

	describe("redactCommandSecrets URL/DSN, query signature and redis-cli credentials", () => {
		it("masks userinfo credentials across database/message/protocol DSN schemes and non-git single-token authorities", () => {
			const pw = "dsnPw42";
			const token = "singleToken42";
			const cases: Array<[string, string]> = [
				[`mysql://svc:${pw}@db.example/app`, "mysql://[REDACTED]@db.example/app"],
				[`mariadb://svc:${pw}@db.example/app`, "mariadb://[REDACTED]@db.example/app"],
				[`mongodb+srv://svc:${pw}@cluster.example/app`, "mongodb+srv://[REDACTED]@cluster.example/app"],
				[`redis://:${pw}@cache.example:6379/0`, "redis://[REDACTED]@cache.example:6379/0"],
				[`rediss://svc:${pw}@cache.example`, "rediss://[REDACTED]@cache.example"],
				[`amqps://svc:${pw}@mq.example:5671/vhost`, "amqps://[REDACTED]@mq.example:5671/vhost"],
				[`mssql://svc:${pw}@sql.example/db`, "mssql://[REDACTED]@sql.example/db"],
				[`sqlserver://svc:${pw}@sql.example/db`, "sqlserver://[REDACTED]@sql.example/db"],
				[`ftp://svc:${pw}@files.example/pub`, "ftp://[REDACTED]@files.example/pub"],
				[`https://${token}@git.example/org/repo.git`, "https://[REDACTED]@git.example/org/repo.git"],
				[`redis://${token}@cache.example:6379`, "redis://[REDACTED]@cache.example:6379"],
				["ssh://deploy@host.example/app", "ssh://[REDACTED]@host.example/app"],
			];
			for (const [input, expected] of cases) {
				const redacted = redactCommandSecrets(input);
				expect(redacted, `no DSN credential may survive: ${input}`).not.toContain(pw);
				expect(redacted, `no single-token authority may survive: ${input}`).not.toContain(token);
				expect(redacted).toBe(expected);
				expect(redactCommandSecrets(redacted), `URL redaction must be idempotent: ${input}`).toBe(redacted);
			}
		});

		it("masks query signature credentials while preserving other parameters and punctuation", () => {
			const sig = "querySig42";
			const aws = `https://bucket.s3.example/object?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=${sig}&X-Amz-Expires=300`;
			const awsRedacted = redactCommandSecrets(aws);
			expect(awsRedacted).not.toContain(sig);
			expect(awsRedacted).toBe("https://bucket.s3.example/object?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=[REDACTED]&X-Amz-Expires=300");
			expect(redactCommandSecrets(awsRedacted), "AWS signature redaction must be idempotent").toBe(awsRedacted);

			for (const [input, expected] of [
				[`https://api.example/cb?signature=${sig}&ok=1`, "https://api.example/cb?signature=[REDACTED]&ok=1"],
				[`https://api.example/cb?sig=${sig}&ok=1`, "https://api.example/cb?sig=[REDACTED]&ok=1"],
				[`see https://api.example/cb?SIGNATURE=${sig}.`, "see https://api.example/cb?SIGNATURE=[REDACTED]."],
				[`see https://api.example/cb?sig=${sig}).`, "see https://api.example/cb?sig=[REDACTED])."],
				[`curl 'https://api.example/cb?sig=${sig}' | jq`, "curl 'https://api.example/cb?sig=[REDACTED]' | jq"],
				[`see \`https://api.example/cb?sig=${sig}\``, "see `https://api.example/cb?sig=[REDACTED]`"],
				[`https://api.example/cb?sig=${sig}#section`, "https://api.example/cb?sig=[REDACTED]#section"],
			] as const) {
				const redacted = redactCommandSecrets(input);
				expect(redacted, `query secret must be masked: ${input}`).not.toContain(sig);
				expect(redacted).toBe(expected);
				expect(redactCommandSecrets(redacted), `query redaction must be idempotent: ${input}`).toBe(redacted);
			}
		});

		it("masks redis-cli -a/--pass credentials and leaves unrelated flags and commands untouched", () => {
			const pw = "redisPw42";
			const cases: Array<[string, string]> = [
				["redis-cli -a " + pw + " GET key", "redis-cli -a [REDACTED] GET key"],
				["redis-cli -a" + pw + " GET key", "redis-cli -a[REDACTED] GET key"],
				[`redis-cli -a '${pw}' GET key`, "redis-cli -a [REDACTED] GET key"],
				["redis-cli -a=" + pw + " GET key", "redis-cli -a=[REDACTED] GET key"],
				["redis-cli -a \"pre\\\"" + pw + "\" GET key", "redis-cli -a [REDACTED] GET key"],
				["redis-cli --pass " + pw + " GET key", "redis-cli --pass [REDACTED] GET key"],
				["redis-cli --pass=" + pw + " GET key", "redis-cli --pass=[REDACTED] GET key"],
				[`redis-cli --pass '${pw}' GET key`, "redis-cli --pass [REDACTED] GET key"],
				["redis-cli -h cache.example -p 6379 --pass=" + pw + " PING", "redis-cli -h cache.example -p 6379 --pass=[REDACTED] PING"],
				["redis-cli -a -hunter2 GET key", "redis-cli -a [REDACTED] GET key"],
				["redis-cli -a-hunter2 GET key", "redis-cli -a[REDACTED] GET key"],
				["redis-cli -a=--tls GET key", "redis-cli -a=[REDACTED] GET key"],
				["redis-cli --pass -hunter2 GET key", "redis-cli --pass [REDACTED] GET key"],
				["redis-cli --pass=-hunter2 GET key", "redis-cli --pass=[REDACTED] GET key"],
			];
			for (const [input, expected] of cases) {
				const redacted = redactCommandSecrets(input);
				expect(redacted, `redis-cli password must be masked: ${input}`).not.toContain(pw);
				expect(redacted).toBe(expected);
				expect(redactCommandSecrets(redacted), `redis-cli redaction must be idempotent: ${input}`).toBe(redacted);
			}

			for (const safe of [
				"redis-cli -h cache.example -p 6379 PING",
				"redis-cli --tls -p 6379 --scan",
				"redis-cli --pass",
				"redis-cli -a --tls",
				"redis-cli -a --help\nnext line",
				"redis-cli --pass --tls; echo ok",
				"redis-cli -a --raw",
				"redis-cli -a --stat",
				"redis-cli -a -p 6379",
				"redis-cli -a -h cache.example",
				"redis-cli -a -n 1",
				"redis-cli -a -u redis://cache.example:6379",
				"redis-cli -a --user alice",
				"redis-cli --pass --tls",
				"redis-cli --pass --raw GET key",
				"redis-cli --pass --user alice GET key",
				"redis-cli --pass -h cache.example GET key",
				"redis-cli --pass=",
				"docker run -a stdin image",
				"other-cli -a value",
				"mysql -h db -u app shop",
			]) {
				expect(redactCommandSecrets(safe), `non-credential CLI text must stay intact: ${safe}`).toBe(safe);
			}
		});

		it("keeps git SSH clone URLs, ordinary URLs, docs fragments and non-credential parameters intact", () => {
			for (const safe of [
				"git clone git@github.com:org/repo.git",
				"ssh://git@github.com/org/repo.git",
				"git+ssh://git@github.com:22/org/repo.git",
				"git@gitlab.com:group/project.git",
				"https://example.com/path/to/page",
				"https://example.com/users/@me",
				"https://example.com/reset?email=user@example.com",
				"https://api.example.com/v1?page=2&sort=asc",
				"jdbc:postgresql://db.example:5432/app",
				"amqp://localhost:5672/%2f",
				"mailto:dev@example.com",
				"https://example.com/docs?notsignature=abc&designature=def",
				"https://example.com/docs?sig=&signature=",
			]) {
				expect(redactCommandSecrets(safe), `legitimate URL/docs text must not be redacted: ${safe}`).toBe(safe);
			}
		});

		it("preserves TypeScript/JS source-code diff expressions while keeping hardcoded secrets redacted", () => {
			const codeDiff = [
				"+const nextToken = (start: number, limit: number) => {",
				"+  let inToken = false;",
				"+  inToken = true;",
				"+  const token = tokens[i];",
				"+  const cleanToken = stripMarks(rawToken);",
				"+  if (token === undefined || inToken == false) return null;",
				"+  return { bossTokens: usage.total, cachedTokens: 420, nextToken: getNext(i), password: input.password };",
				"+};",
			].join("\n");
			expect(redactCommandSecrets(codeDiff)).toBe(codeDiff);

			// Argument-bearing or derived call chains on token-named variables stay redacted.
			for (const unsafe of [
				"+  const token = raw.slice(0, 8);",
				"+  const token = getToken().then(cb);",
			]) {
				const out = redactCommandSecrets(unsafe);
				expect(out, unsafe).not.toBe(unsafe);
				expect(out).toContain("[REDACTED]");
			}

			const leakedInDiff = [
				`+const apiKey = "${SECRET}";`,
				`+const password = 'my-secret-pass';`,
				`+API_KEY=${SECRET}`,
				`+{"access_tokens": "${SECRET}"}`,
			].join("\n");
			const redactedDiff = redactCommandSecrets(leakedInDiff);
			expect(redactedDiff).not.toContain(SECRET);
			expect(redactedDiff).not.toContain("my-secret-pass");
			expect(redactedDiff).toContain("[REDACTED]");
		});

		it("preserves chained no-arg method call assignments on token-named variables but still redacts real secrets", () => {
			const codeDiff = [
				"+  const token = raw.trim().toLowerCase();",
				"+  const nextToken = raw.trim().toLowerCase();",
			].join("\n");
			expect(redactCommandSecrets(codeDiff)).toBe(codeDiff);

			const leaked = [
				'password: "hunter2"',
				'{"access_token": "abc123secret"}',
			].join("\n");
			const redacted = redactCommandSecrets(leaked);
			expect(redacted).not.toContain("abc123secret");
			expect(redacted).not.toContain("hunter2");
			expect(redacted).toContain("[REDACTED]");
		});
	});

	describe("redactCommandSecrets CLI passphrase credentials", () => {
		const marker = "[REDACTED]";
		function expectCliRedaction(input: string, expected: string, secret: string): void {
			const redacted = redactCommandSecrets(input);
			expect(redacted, `secret must be masked in: ${input}`).not.toContain(secret);
			expect(redacted, `unexpected redaction for: ${input}`).toBe(expected);
			expect(redactCommandSecrets(redacted), `redaction must be idempotent: ${input}`).toBe(redacted);
		}

		it("masks gpg --passphrase values and leaves verification commands intact", () => {
			const secret = "gpgPass42";
			expectCliRedaction(`gpg --passphrase ${secret} -c file`, `gpg --passphrase=${marker} -c file`, secret);
			expectCliRedaction(`gpg --passphrase=${secret} -c file`, `gpg --passphrase=${marker} -c file`, secret);
			expectCliRedaction(`gpg --batch --passphrase '${secret}' --symmetric file`, `gpg --batch --passphrase=${marker} --symmetric file`, secret);
			expect(redactCommandSecrets("gpg --verify sig file")).toBe("gpg --verify sig file");
		});

		it("masks scoped CLI passphrase flags for zip, 7z, ssh-keygen and curl while leaving unrelated commands intact", () => {
			const secret = "cliPass42";
			expectCliRedaction(`zip -P ${secret} out.zip file.txt`, `zip -P ${marker} out.zip file.txt`, secret);
			expectCliRedaction(`zip -r -P ${secret} out.zip dir`, `zip -r -P ${marker} out.zip dir`, secret);
			expectCliRedaction(`unzip -P ${secret} archive.zip`, `unzip -P ${marker} archive.zip`, secret);
			expectCliRedaction(`7z a -p${secret} out.7z f`, `7z a -p${marker} out.7z f`, secret);
			expectCliRedaction(`7za a -p${secret} out.7z f`, `7za a -p${marker} out.7z f`, secret);
			expectCliRedaction(`7zr a -p${secret} out.7z f`, `7zr a -p${marker} out.7z f`, secret);
			expectCliRedaction(`ssh-keygen -N ${secret} -f key`, `ssh-keygen -N ${marker} -f key`, secret);
			expectCliRedaction(`ssh-keygen -N${secret} -f key`, `ssh-keygen -N${marker} -f key`, secret);
			expectCliRedaction(`curl --pass ${secret} https://example.com`, `curl --pass ${marker} https://example.com`, secret);
			expectCliRedaction(`curl --pass=${secret} https://example.com`, `curl --pass=${marker} https://example.com`, secret);
			for (const safe of ["scp -P 22 a host:/b", "zip -r out.zip dir"]) {
				expect(redactCommandSecrets(safe)).toBe(safe);
			}
		});

		it("masks short option clusters for zip/unzip -P and ssh-keygen -N without false positives", () => {
			const secret = "{{SECRET_clusterPw01}}";
			expectCliRedaction(`ssh-keygen -qN ${secret} -t ed25519 -f k`, `ssh-keygen -qN ${marker} -t ed25519 -f k`, secret);
			expectCliRedaction(`zip -qP ${secret} out.zip file`, `zip -qP ${marker} out.zip file`, secret);
			expectCliRedaction(`unzip -qP ${secret} a.zip`, `unzip -qP ${marker} a.zip`, secret);
			expectCliRedaction(`sshpass -vp ${secret} ssh host`, `sshpass -vp ${marker} ssh host`, secret);
			for (const safe of [
				"scp -P 22 a host:/b",
				"zip -r out.zip dir",
				"ssh-keygen -t ed25519 -f key",
				"unzip -q a.zip",
				"sshpass -P 22 ssh host",
				"7z a -tzip out.zip file",
			]) {
				expect(redactCommandSecrets(safe)).toBe(safe);
			}
		});

		it("masks openssl passin/passout pass: secrets while preserving file: and env: sources", () => {
			const secret = "opensslPass42";
			expectCliRedaction(`openssl req -passin pass:${secret} -key key.pem`, `openssl req -passin pass:${marker} -key key.pem`, secret);
			expectCliRedaction(`openssl pkcs12 -passout pass:${secret} -out out.p12`, `openssl pkcs12 -passout pass:${marker} -out out.p12`, secret);
			expectCliRedaction(
				`openssl pkcs12 -passin pass:${secret} -passout pass:${secret} -out out.p12`,
				`openssl pkcs12 -passin pass:${marker} -passout pass:${marker} -out out.p12`,
				secret,
			);
			for (const safe of ["openssl req -passin file:/tmp/p", "openssl req -passin env:MY_PASS"]) {
				expect(redactCommandSecrets(safe)).toBe(safe);
			}
		});
	});

	describe("redactCommandSecrets openssl -k, Vault tokens and Pulumi --secret values", () => {
		const marker = "[REDACTED]";
		it("masks openssl enc passphrases, Vault tokens and Pulumi secret values idempotently while leaving negative forms intact", () => {
			const cases: Array<[string, string]> = [
				["openssl enc -aes-256-cbc -k myPassphrase42 -in a -out b", `openssl enc -aes-256-cbc -k ${marker} -in a -out b`],
				["openssl enc -aes-256-cbc -kmyPassphrase42 -in a -out b", `openssl enc -aes-256-cbc -k${marker} -in a -out b`],
				["openssl enc -aes-256-cbc -ek myPassphrase42 -in a -out b", `openssl enc -aes-256-cbc -ek ${marker} -in a -out b`],
				["openssl enc -aes-256-cbc -ekmyPassphrase42 -in a -out b", `openssl enc -aes-256-cbc -ek${marker} -in a -out b`],
				["echo ok && openssl enc -aes-256-cbc -k 'myPassphrase42' -in a -out b", `echo ok && openssl enc -aes-256-cbc -k ${marker} -in a -out b`],
				["vault login hvs.vaultServiceToken123", `vault login ${marker}`],
				["vault login hvb.batchToken123", `vault login ${marker}`],
				["vault login hvr.recoveryToken123", `vault login ${marker}`],
				["pulumi config set --secret dbPassword myPulumiSecret", `pulumi config set --secret dbPassword ${marker}`],
				["pulumi config set --secret=dbPassword myPulumiSecret", `pulumi config set --secret=dbPassword ${marker}`],
				["pulumi config set --secret dbPassword 'my secret value'", `pulumi config set --secret dbPassword ${marker}`],
			];
			for (const [input, expected] of cases) {
				const redacted = redactCommandSecrets(input);
				expect(redacted, input).toBe(expected);
				expect(redacted, input).not.toContain("myPassphrase42");
				expect(redacted, input).not.toContain("vaultServiceToken123");
				expect(redacted, input).not.toContain("batchToken123");
				expect(redacted, input).not.toContain("recoveryToken123");
				expect(redacted, input).not.toContain("myPulumiSecret");
				expect(redacted, input).not.toContain("my secret value");
				expect(redactCommandSecrets(redacted), `idempotent: ${input}`).toBe(redacted);
			}
			for (const safe of [
				"curl -k https://example.com",
				"openssl x509 -in a.pem -text",
				"openssl enc -in a -out b",
				"openssl enc -kfile /tmp/pass -in a -out b",
				"openssl req -new -key key.pem",
				"pulumi config get db:password",
			]) {
				expect(redactCommandSecrets(safe), safe).toBe(safe);
			}
		});
	});

	describe("redactCommandSecrets known token prefixes", () => {
		it("redacts common provider token prefixes while leaving short words and variable-like text intact", () => {
			const tokens = [
				"glpat-abcdefghijklmnop1234567890",
				"npm_abcdefghijklmnop1234567890",
				"dckr_pat_abcdefghijklmnop1234567890",
				"dop_v1_abcdefghijklmnop1234567890",
				"sq0atp-abcdefghijklmnop1234567890",
				"SG.abcdefghijklmnop1234.abcdefghijklmnopqrstuvwxyz1234567890",
				"SG.abcdefghijklmnop1234567890",
				"hf_abcdefghijklmnop1234567890",
				"sk_live_abcdefghijklmnop1234567890",
				"sk_test_abcdefghijklmnop1234567890",
				"PMAK-abcdefghijklmnop1234567890",
				"lin_api_abcdefghijklmnop1234567890",
				"snyk_abcdefghijklmnop1234567890",
			];
			for (const token of tokens) {
				const input = `echo ${token}`;
				const redacted = redactCommandSecrets(input);
				expect(redacted, token).toBe("echo [REDACTED]");
				expect(redacted, token).not.toContain(token);
				expect(redactCommandSecrets(redacted), `idempotent: ${token}`).toBe(redacted);
			}

			for (const safe of [
				"SG.Example sentence with dots.",
				"SG.shortword",
				"npm_shortword",
				"npm_config_verify_deps_before_run=false pnpm test",
				"hf_shortword",
				"hf_cache_dir_should_stay_readable",
				"glpat-short",
				"dckr_pat_short",
				"dop_v1_short",
				"sq0atp-short",
				"sk_live_short",
				"sk_test_short",
				"PMAK-short",
				"lin_api_short",
				"snyk_short",
				"plain SG value and npm_ variable and hf_ prefix",
			]) {
				expect(redactCommandSecrets(safe), safe).toBe(safe);
			}
		});

		it("redacts escaped-quote secret values plus bare JWT, Google ya29., and AGE-SECRET-KEY tokens", () => {
			// Escaped quotes inside quoted secret values must not terminate matching early and leak the tail
			expect(redactCommandSecrets('API_KEY="abc\\"def_tail" echo ok')).toBe("API_KEY=[REDACTED] echo ok");
			expect(redactCommandSecrets('PASSWORD="p\\"q\\\\r_tail" ./run')).toBe("PASSWORD=[REDACTED] ./run");
			expect(redactCommandSecrets('cli --token="tok\\"en_tail" --region us-east-1')).toBe("cli --token=[REDACTED] --region us-east-1");
			expect(redactCommandSecrets('cli --password "pw\\"tail" --verbose')).toBe("cli --password=[REDACTED] --verbose");
			expect(redactCommandSecrets('curl -u "alice:p\\"w_tail" https://api.example.com')).toBe("curl -u [REDACTED] https://api.example.com");
			expect(redactCommandSecrets('npm config set //registry.npmjs.org/:_authToken "tok\\"tail"')).toBe(
				"npm config set //registry.npmjs.org/:_authToken [REDACTED]",
			);

			// Bare JWTs (including base64url signatures ending in `-`), Google OAuth `ya29.`, and Age private keys
			const jwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5-";
			expect(redactCommandSecrets(`got jwt ${jwt} ok`)).toBe("got jwt [REDACTED] ok");

			const ya29 = "ya29.a0AfH6SMBx1234567890_abcdef-xyz";
			expect(redactCommandSecrets(`token is ${ya29}.`)).toBe("token is [REDACTED].");

			const ageKey = "AGE-SECRET-KEY-1QQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQ";
			expect(redactCommandSecrets(`export KEY=${ageKey}`)).toBe("export KEY=[REDACTED]");
			expect(redactCommandSecrets(`raw ${ageKey} done`)).toBe("raw [REDACTED] done");

			// Safe non-secret strings remain intact
			expect(redactCommandSecrets("version 1.2.3 and foo.bar.baz stay readable")).toBe(
				"version 1.2.3 and foo.bar.baz stay readable",
			);
		});

		it("preserves review verdict PASS: prose and quoted Authorization: test titles while still redacting real pass/Authorization credentials", () => {
			const reviewProse = [
				"PASS: all 84 vitest cases pass; fresh probe passes on fix and fails on baseline 55eb7be69.",
				"Pass: keeps every locked/marked behavior intact, touches no other file.",
				"- Item 1 PASS: src/workflow/tasks/pool-scheduler.ts:1045 matches set semantics; fix passes.",
				"- Item 3 PASS: src/workflow/graph-render.ts:46 appends clipped blockReason.",
				'it("Authorization: only the sitting manager\'s ordinary-member hires are allowed", () => {})',
				"it('Proxy-Authorization: delegates cannot bypass approval when busy', () => {})",
			];
			for (const line of reviewProse) {
				expect(redactCommandSecrets(line), line).toBe(line);
			}

			// Real password keys and credentialed Authorization headers stay strictly redacted.
			expect(redactCommandSecrets("pass: hunter2")).toBe("pass: [REDACTED]");
			expect(redactCommandSecrets("db_pass: s3cr3t")).toBe("db_pass: [REDACTED]");
			expect(redactCommandSecrets("DB_PASS: s3cr3t")).toBe("DB_PASS: [REDACTED]");
			expect(redactCommandSecrets('{"PASS": "s3cr3t"}')).toBe('{"PASS": "[REDACTED]"}');
			expect(redactCommandSecrets("PASS=s3cr3t")).toBe("PASS=[REDACTED]");
			expect(redactCommandSecrets('headers = ["Authorization: Bearer tok_secret_12345"]')).toBe(
				'headers = ["Authorization: [REDACTED]"]',
			);
			expect(redactCommandSecrets('headers = ["Authorization: Digest username=\\"u\\", response=\\"sec_999\\""]')).toBe(
				'headers = ["Authorization: [REDACTED]"]',
			);
			expect(redactCommandSecrets('headers = ["Authorization: raw_secret_token_999"]')).toBe(
				'headers = ["Authorization: [REDACTED]"]',
			);
			expect(redactCommandSecrets('{"Authorization": "only the sitting manager"}')).toBe(
				'{"Authorization": "[REDACTED]"}',
			);
			expect(redactCommandSecrets(`headers = ["Cookie: a='sec_1'; b=sec_2"]`)).toBe(
				'headers = ["Cookie: [REDACTED]"]',
			);
		});

		it("preserves numeric *Tokens= assignments followed by CJK punctuation/text or slash separators while still redacting trailing secrets", () => {
			const cjkCases = [
				"costCount=4/tokens=6000\u540E raw=4/list=4",
				"costCount=4/costTokens=6000\uFF0Cpurge \u540E raw=4/list=4",
				"count=3\u3001inputTokens=100\u3001responseId=reply-1",
				"totalTokens=500\uFF0Camount>0",
				"totalTokens=400*100\uFF08full backfill\uFF09",
				"metrics backfill skipped; so totalTokens=12000. Let's verify",
				"effectiveTokens=100\u7684 reasoning \u9879",
				"costCount=4/tokens=6000/raw=4",
				"tokens: 6000\uFF0Ccost: 0.12",
				"inputTokens: 100\u3001outputTokens: 50",
			];
			for (const line of cjkCases) {
				expect(redactCommandSecrets(line), line).toBe(line);
			}
			// A real secret placed after a `/` separator on a numeric token counter is still redacted.
			expect(redactCommandSecrets("tokens=6000/api_key=super_secret_12345")).toBe("tokens=6000/api_key=[REDACTED]");
			// Real unquoted secrets followed by CJK text still redact the secret without swallowing the CJK prose.
			expect(redactCommandSecrets("API_KEY=my_real_secret\uFF0C\u8BF7\u52FF\u6CC4\u9732")).toBe(
				"API_KEY=[REDACTED]\uFF0C\u8BF7\u52FF\u6CC4\u9732",
			);
		});
	});
});
