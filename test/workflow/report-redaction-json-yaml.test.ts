import { describe, expect, it } from "vitest";
import { redactCommandSecrets } from "../../src/workflow/report.ts";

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
});
