/**
 * Redaction gaps in `redactCommandSecrets`: colon-separated credential headers (`Cookie: …`, `X-Api-Key: …`, `Authorization: …`)
 * and command-line credentials (`curl -u user:pass`, `mysql -p<password>`) used to pass through verbatim.
 *
 * Every positive case also keeps the surrounding legitimate text, and the negative cases pin that ordinary prose and port/path
 * flags are not damaged by the new rules.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { hireMembers, saveTeam } from "../../src/team/team.ts";
import { redactCommandSecrets, renderReport, summarizeReceipt } from "../../src/workflow/report.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { writeTaskLedger } from "../../src/workflow/task-store.ts";
import { freshProject, trackRuntime } from "../helpers/fixture.ts";
import { runtimeInternals } from "./_ledger-fixture.ts";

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
					reportPath: join(paths.projectRoot, ".pi/steward", "seed-report.md"),
					createdAt: Date.now(),
					generation: 1,
				},
			],
		]),
	);
	const bossInbox: string[] = [];
	const rt = new StewardRuntime({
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
