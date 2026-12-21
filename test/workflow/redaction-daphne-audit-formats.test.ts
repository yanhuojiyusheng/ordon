/**
 * Regression test (Daphne audit D2): M13 redaction must mask the credential shapes that used to survive into
 * `tasks.json` and every state file because `redactCommandSecrets` is the single redaction funnel:
 * - single-quoted header keys (`{'Authorization': '…'}`, `'Proxy-Authorization': '…'`, `{'Cookie': '…'}`, `{'Set-Cookie': '…'}`);
 * - raw cookie assignments (`COOKIE=<raw>`, `export COOKIE=<raw>`, `SESSION_COOKIE=<raw>`);
 * - Azure storage `AccountKey=<base64>==`;
 * - Slack incoming webhook URLs (`https://hooks.slack.com/services/T…/B…/…`).
 * Every positive case also keeps surrounding text and stays idempotent, and the negative controls pin that
 * cookie-jar paths and ordinary prose are not damaged.
 */

import { expect, it } from "vitest";
import { redactCommandSecrets } from "../../src/workflow/report.ts";

const SINGLE_QUOTED_TOKEN = "tok-sq-918273645";
const DIGEST_RESPONSE = "dig-resp-884422";
const SINGLE_QUOTED_COOKIE = "sid=cookie-sq-551199";
const SET_COOKIE_VALUE = "sid=setcookie-sq-773311; Path=/";
const RAW_COOKIE = "rawcookie-1122334455";
const RAW_SESSION_COOKIE = "rawsessioncookie-6677889900";
const AZURE_ACCOUNT_KEY = "AbCdEf0123456789+/XyZ==";
const SLACK_WEBHOOK_PATH = "T024BE7LD/B024BE7LD/abcdefghijklmnopqrstuvwx";

it("masks single-quoted credential headers in object/dict literals while keeping the keys readable", () => {
	const cases: Array<[string, string, string]> = [
		[`{'Authorization': 'Bearer ${SINGLE_QUOTED_TOKEN}'}`, SINGLE_QUOTED_TOKEN, "Authorization"],
		[`{'Authorization': 'Digest username="u", response="${DIGEST_RESPONSE}"'}`, DIGEST_RESPONSE, "Authorization"],
		[`{'Proxy-Authorization': 'Digest username="u", response="${DIGEST_RESPONSE}"'}`, DIGEST_RESPONSE, "Proxy-Authorization"],
		[`{'Cookie': '${SINGLE_QUOTED_COOKIE}'}`, SINGLE_QUOTED_COOKIE, "Cookie"],
		[`{'Set-Cookie': '${SET_COOKIE_VALUE}'}`, SET_COOKIE_VALUE, "Set-Cookie"],
		[`'X-Api-Key': '${SINGLE_QUOTED_TOKEN}'`, SINGLE_QUOTED_TOKEN, "X-Api-Key"],
	];
	for (const [input, secret, keyLabel] of cases) {
		const redacted = redactCommandSecrets(input);
		expect(redacted, `secret leaked for ${input}: ${redacted}`).not.toContain(secret);
		expect(redacted, `surrounding object must stay readable: ${redacted}`).toContain(keyLabel);
		expect(redactCommandSecrets(redacted), `idempotent: ${input}`).toBe(redacted);
	}
});

it("masks raw cookie assignments (COOKIE=, export COOKIE=, SESSION_COOKIE=) and keeps cookie-jar paths readable", () => {
	for (const input of [
		`COOKIE=${RAW_COOKIE}`,
		`export COOKIE=${RAW_COOKIE}`,
		`SESSION_COOKIE=${RAW_SESSION_COOKIE}`,
		`export SESSION_COOKIE='${RAW_SESSION_COOKIE}'`,
	]) {
		const redacted = redactCommandSecrets(input);
		expect(redacted, `raw cookie assignment leaked: ${redacted}`).not.toContain(RAW_COOKIE);
		expect(redacted, `raw session cookie assignment leaked: ${redacted}`).not.toContain(RAW_SESSION_COOKIE);
		expect(redacted, `the assignment name stays readable: ${redacted}`).toMatch(/^(?:export )?(?:COOKIE|SESSION_COOKIE)=/);
		expect(redactCommandSecrets(redacted), `idempotent: ${input}`).toBe(redacted);
	}

	for (const safe of [
		"curl -b /path/to/cookies.txt https://example.com",
		"curl --cookie /path/to/cookies.txt https://example.com",
		"curl --cookie=/path/to/cookies.txt https://example.com",
		"the cookie: keep this text",
		"cookie_policy: strict",
	]) {
		expect(redactCommandSecrets(safe), safe).toBe(safe);
	}
});

it("masks Azure storage AccountKey values in connection strings and assignments", () => {
	const connection =
		`DefaultEndpointsProtocol=https;AccountName=acct;AccountKey=${AZURE_ACCOUNT_KEY};EndpointSuffix=core.windows.net`;
	const redacted = redactCommandSecrets(connection);
	expect(redacted, `Azure AccountKey leaked: ${redacted}`).not.toContain(AZURE_ACCOUNT_KEY);
	expect(redacted, `the non-secret connection fields stay readable: ${redacted}`).toContain("AccountName=acct");
	expect(redacted).toContain("EndpointSuffix=core.windows.net");
	expect(redactCommandSecrets(redacted), "idempotent").toBe(redacted);

	const assignment = redactCommandSecrets(`AccountKey=${AZURE_ACCOUNT_KEY}`);
	expect(assignment).not.toContain(AZURE_ACCOUNT_KEY);
	expect(assignment).toContain("AccountKey=");
	expect(redactCommandSecrets(assignment), "idempotent").toBe(assignment);
});

it("masks Slack webhook URL credentials while keeping the host and surrounding prose", () => {
	const input = `post to https://hooks.slack.com/services/${SLACK_WEBHOOK_PATH} when done`;
	const redacted = redactCommandSecrets(input);
	expect(redacted, `Slack webhook token leaked: ${redacted}`).not.toContain(SLACK_WEBHOOK_PATH);
	expect(redacted, `the surrounding prose stays readable: ${redacted}`).toContain("post to ");
	expect(redacted).toContain("when done");
	expect(redactCommandSecrets(redacted), "idempotent").toBe(redacted);
	expect(redacted).toContain("https://hooks.slack.com/services/");
});
