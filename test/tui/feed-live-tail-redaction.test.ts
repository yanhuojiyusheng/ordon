/**
 * Regression tests for the M13 redaction boundary on the boss live tail: a single text line longer than
 * `BOSS_LINE_MAX` whose credential header name straddles the 2000-char clip boundary must never expose
 * the raw secret through `bossSnapshot().liveTail` (clipping first turned `Cookie: <secret>` into
 * `okie: <secret>`, which no header rule matches).
 */

import { expect, it } from "vitest";
import { ViewFeed } from "../../src/tui/view/feed.ts";
import { redactCommandSecrets } from "../../src/workflow/report.ts";

const BOSS_LINE_MAX = 2_000;
const SNAPSHOT = { inMode: true, cost: 0, tokens: 0 } as const;

/**
 * Build a single >2000-char line whose last `BOSS_LINE_MAX` chars begin exactly at `tailStart`: the
 * credential header argument sits across the clip boundary with its name front cut away.
 */
function straddlingLine(credentialArg: string, tailStart: string): string {
	const prefix = "curl ";
	const cut = credentialArg.indexOf(tailStart);
	expect(
		cut,
		`tail start ${tailStart} must sit inside: ${credentialArg}`,
	).toBeGreaterThan(0);
	const trailingLen = BOSS_LINE_MAX + cut - credentialArg.length;
	expect(trailingLen).toBeGreaterThan(0);
	const line = `${prefix}${credentialArg}${"y".repeat(trailingLen)}`;
	expect(line.slice(-BOSS_LINE_MAX).startsWith(tailStart)).toBe(true);
	return line;
}

/** The already-redacted value part of a credential header (`[marker]` / `[marker]"`), derived from the shared redactor. */
function redactedHeaderValue(
	headerArg: string,
	headerName: string,
	secret: string,
): string {
	const redacted = redactCommandSecrets(headerArg);
	expect(
		redacted,
		`the intact header must be masked by the shared redactor: ${headerArg}`,
	).not.toContain(secret);
	const marker = redacted.slice(
		redacted.indexOf(`${headerName}: `) + `${headerName}: `.length,
	);
	expect(marker).not.toContain(secret);
	return marker;
}

const CASES = [
	{
		label: "Cookie",
		headerName: "Cookie",
		tailStart: "okie: ",
		secret: "cookie-payload-9f3a1c",
		credentialArg: (secret: string) => `-H "Cookie: ${secret}"`,
	},
	{
		label: "Authorization",
		headerName: "Authorization",
		tailStart: "thorization: Token ",
		secret: "auth-payload-4be72d",
		credentialArg: (secret: string) => `-H "Authorization: Token ${secret}"`,
	},
	{
		label: "X-Api-Key",
		headerName: "X-Api-Key",
		tailStart: "Key: ",
		secret: "apikey-payload-7c50fe",
		credentialArg: (secret: string) => `-H "X-Api-Key: ${secret}"`,
	},
] as const;

it("M13: a >2000-char boss live tail whose credential header is cut by the clip boundary stays redacted", () => {
	for (const testCase of CASES) {
		const arg = testCase.credentialArg(testCase.secret);
		const line = straddlingLine(arg, testCase.tailStart);

		const feed = new ViewFeed();
		feed.onBossTextDelta(line);
		const snapshot = feed.bossSnapshot(SNAPSHOT);
		const liveTail = snapshot.liveTail ?? "";
		expect(
			liveTail.length,
			"liveTail keeps the visible tail window",
		).toBeGreaterThan(0);
		expect(liveTail.length).toBeLessThanOrEqual(BOSS_LINE_MAX);
		expect(
			liveTail,
			`liveTail must never expose the raw ${testCase.label} secret`,
		).not.toContain(testCase.secret);
		expect(
			liveTail,
			`liveTail keeps the redaction marker for ${testCase.label}`,
		).toContain(redactedHeaderValue(arg, testCase.headerName, testCase.secret));
	}
});

it("M13: a credential split across deltas stays masked as a whole while streaming", () => {
	const feed = new ViewFeed();
	feed.onBossTextDelta('curl -H "Cookie: cookiePartValue');
	const mid = feed.bossSnapshot(SNAPSHOT).liveTail ?? "";
	expect(mid).not.toContain("cookiePartValue");
	feed.onBossTextDelta('AndContinuation"\n');
	const snapshot = feed.bossSnapshot(SNAPSHOT);
	const recent = snapshot.recent.join("\n");
	expect(recent).not.toContain("cookiePartValue");
	expect(recent).not.toContain("AndContinuation");
	expect(snapshot.liveTail ?? "").not.toContain("AndContinuation");
});

it("M13: the complete-line path and the streaming boundary keep redacting a long single line", () => {
	for (const testCase of CASES) {
		const arg = testCase.credentialArg(testCase.secret);
		const expected = redactedHeaderValue(
			arg,
			testCase.headerName,
			testCase.secret,
		);

		// Complete line path (newline terminated) must stay redacted.
		const completedFeed = new ViewFeed();
		completedFeed.onBossTextDelta(
			`${straddlingLine(arg, testCase.tailStart)}\n`,
		);
		const completed = completedFeed.bossSnapshot(SNAPSHOT);
		const recent = completed.recent.join("\n");
		expect(
			recent,
			`the completed ${testCase.label} line must be redacted`,
		).not.toContain(testCase.secret);
		expect(recent).toContain(expected);
		expect(completed.liveTail ?? "").not.toContain(testCase.secret);

		// Streaming across two deltas: no intermediate live tail may expose the secret.
		const streamed = straddlingLine(arg, testCase.tailStart);
		const splitAt = streamed.length - 12;
		const streamingFeed = new ViewFeed();
		streamingFeed.onBossTextDelta(streamed.slice(0, splitAt));
		expect(streamingFeed.bossSnapshot(SNAPSHOT).liveTail ?? "").not.toContain(
			testCase.secret,
		);
		streamingFeed.onBossTextDelta(streamed.slice(splitAt));
		const tail = streamingFeed.bossSnapshot(SNAPSHOT).liveTail ?? "";
		expect(
			tail,
			`the streamed ${testCase.label} tail must stay redacted`,
		).not.toContain(testCase.secret);
		expect(tail).toContain(expected);
	}
});
