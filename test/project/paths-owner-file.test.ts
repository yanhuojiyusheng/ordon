import { expect, it } from "vitest";
import { basename, join } from "node:path";
import { bossBufferOwnerFile, stewardPaths } from "../../src/project/paths.ts";

const paths = stewardPaths("/tmp/steward-owner-file-probe");
const ownerName = (sessionId: string) => basename(bossBufferOwnerFile(paths, sessionId));

/** The truncated result must not contain a lone `%`: that would mean a `%XX` escape got sliced in half. */
const hasTornEscape = (name: string) => /%(?![0-9A-Fa-f]{2})/.test(name);

it("paths/bossBufferOwnerFile: short sessionId keeps the original file name fully compatible", () => {
	const ids = ["sess-pause-old", "sess-pause-new", "9f1c0f5a-7f7c-4f2a-9b7e-3e2d1c0b9a88", "a", "sess with space", "会话/含中文"];
	for (const id of ids) {
		// Compatibility contract = the old implementation's `encodeURIComponent(id).slice(0, 120)`.
		const legacy = `boss-buffer.owner-${encodeURIComponent(id).slice(0, 120)}.json`;
		expect(ownerName(id), `${id} should keep landing on the legacy file name`).toBe(legacy);
		expect(hasTornEscape(ownerName(id)), `${id} should not tear an escape sequence`).toBe(false);
	}
	// The boundary value of exactly 120 encoded chars stays fully compatible.
	const exactly120 = "s".repeat(120);
	expect(ownerName(exactly120)).toBe(`boss-buffer.owner-${exactly120}.json`);
	expect(join(paths.root, ownerName(exactly120))).toBe(bossBufferOwnerFile(paths, exactly120));
});

it("paths/bossBufferOwnerFile: truncates long multi-byte ids on %XX boundaries without tearing escape sequences", () => {
	// 101 x's followed by a CJK char: encoded, `%E4%B8%AD` straddles the 103-char cut point (the internal prefix budget).
	const long = `${"x".repeat(101)}${"中".repeat(30)}${"y".repeat(50)}`;
	expect(encodeURIComponent(long).length, "precondition: encoded length must exceed 120").toBeGreaterThan(120);
	const name = ownerName(long);
	expect(hasTornEscape(name), `no half escape sequence may remain after truncation: ${name}`).toBe(false);
	expect(name.startsWith("boss-buffer.owner-")).toBe(true);
	expect(name.endsWith(".json")).toBe(true);
	// The cut point backs off before the `%`, so the encoded segment in the file name still decodes reversibly.
	expect(() => decodeURIComponent(name.slice("boss-buffer.owner-".length, -".json".length).split("-").slice(0, -1).join("-"))).not.toThrow();

	// Same for an all-CJK long id: each CJK char takes 9 encoded chars, so the cut must land on a whole triplet boundary.
	const chinese = "会".repeat(40);
	expect(hasTornEscape(ownerName(chinese)), `a ${chinese.length}-char CJK id should not tear escapes`).toBe(false);
});

it("paths/bossBufferOwnerFile: distinct long sessionIds sharing the first 120 chars no longer collide", () => {
	const shared = "s".repeat(130);
	const a = `${shared}-alpha`;
	const b = `${shared}-beta`;
	expect(ownerName(a), "owner file for session A").not.toBe(ownerName(b));
	expect(bossBufferOwnerFile(paths, a)).not.toBe(bossBufferOwnerFile(paths, b));

	// Negative control: the legacy `encodeURIComponent(id).slice(0, 120)` really does collapse c and d onto one file,
	// so the assertion below cannot pass vacuously (it compares two different inputs that the old code made equal).
	const prefix = "p".repeat(120);
	const c = `${prefix}z`;
	const d = `${prefix}Z`;
	const legacyOwnerName = (id: string) => `boss-buffer.owner-${encodeURIComponent(id).slice(0, 120)}.json`;
	expect(legacyOwnerName(c), "negative control: the legacy truncation must collide on these two ids").toBe(legacyOwnerName(d));
	expect(ownerName(c), `the fix must keep distinct ids apart: ${c.slice(-1)} vs ${d.slice(-1)}`).not.toBe(ownerName(d));

	// Stable across a fresh paths object (a restart must find the same owner file): two different inputs, same result.
	const freshPaths = stewardPaths("/tmp/steward-owner-file-probe");
	expect(bossBufferOwnerFile(freshPaths, a), "the name must not depend on the paths object identity").toBe(bossBufferOwnerFile(paths, a));
});

it("paths/bossBufferOwnerFile: file name length is bounded and stays under the per-component limit", () => {
	const cases = [`${"x".repeat(400)}`, `${"会".repeat(80)}`, `${"x".repeat(101)}${"中".repeat(30)}`, "9".repeat(2000)];
	for (const id of cases) {
		const name = ownerName(id);
		// 18 = the "boss-buffer.owner-" prefix, 5 = the ".json" suffix; the encoded middle segment is at most 120.
		expect(name.length, `${name} length should be bounded`).toBeLessThanOrEqual(18 + 120 + 5);
		expect(Buffer.byteLength(name, "utf8"), "must not exceed the 255-byte file name limit").toBeLessThanOrEqual(255);
		expect(name.includes("/"), "must not contain a path separator").toBe(false);
	}
});
