/**
 * Regression: `-H/--header` credential headers were matched by a hardcoded narrow header-name list, so
 * credential-shaped headers like `X-Api-Token`, `X-Token` and `X-Auth` leaked short all-letter values in quoted
 * header context (`looksLikeInlineColonSecret` alone skips such values).
 */

import { expect, it } from "vitest";
import { redactCommandSecrets } from "../../src/workflow/report.ts";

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
