import { expect, it } from "vitest";
import { basename, join } from "node:path";
import { bossBufferOwnerFile, stewardPaths } from "../../src/project/paths.ts";

const paths = stewardPaths("/tmp/steward-owner-file-probe");
const ownerName = (sessionId: string) => basename(bossBufferOwnerFile(paths, sessionId));

/** The truncated result must not contain a lone `%`: that would mean a `%XX` escape got sliced in half. */
const hasTornEscape = (name: string) => /%(?![0-9A-Fa-f]{2})/.test(name);

it("paths/bossBufferOwnerFile：短 sessionId 保持原文件名完全兼容", () => {
	const ids = ["sess-pause-old", "sess-pause-new", "9f1c0f5a-7f7c-4f2a-9b7e-3e2d1c0b9a88", "a", "sess with space", "会话/含中文"];
	for (const id of ids) {
		// Compatibility contract = the old implementation's `encodeURIComponent(id).slice(0, 120)`.
		const legacy = `boss-buffer.owner-${encodeURIComponent(id).slice(0, 120)}.json`;
		expect(ownerName(id), `${id} 应继续落在旧文件名`).toBe(legacy);
		expect(hasTornEscape(ownerName(id)), `${id} 不应撕裂转义序列`).toBe(false);
	}
	// The boundary value of exactly 120 encoded chars stays fully compatible.
	const exactly120 = "s".repeat(120);
	expect(ownerName(exactly120)).toBe(`boss-buffer.owner-${exactly120}.json`);
	expect(join(paths.root, ownerName(exactly120))).toBe(bossBufferOwnerFile(paths, exactly120));
});

it("paths/bossBufferOwnerFile：超长且多字节时按 %XX 边界截断，绝不撕裂转义序列", () => {
	// 101 x's followed by a CJK char: encoded, `%E4%B8%AD` straddles the 103-char cut point (the internal prefix budget).
	const long = `${"x".repeat(101)}${"中".repeat(30)}${"y".repeat(50)}`;
	expect(encodeURIComponent(long).length, "前置条件：编码后必须超过 120").toBeGreaterThan(120);
	const name = ownerName(long);
	expect(hasTornEscape(name), `截断后不得残留半截转义：${name}`).toBe(false);
	expect(name.startsWith("boss-buffer.owner-")).toBe(true);
	expect(name.endsWith(".json")).toBe(true);
	// The cut point backs off before the `%`, so the encoded segment in the file name still decodes reversibly.
	expect(() => decodeURIComponent(name.slice("boss-buffer.owner-".length, -".json".length).split("-").slice(0, -1).join("-"))).not.toThrow();

	// Same for an all-CJK long id: each CJK char takes 9 encoded chars, so the cut must land on a whole triplet boundary.
	const chinese = "会".repeat(40);
	expect(hasTornEscape(ownerName(chinese)), `${chinese.length} 字中文 id 不应撕裂转义`).toBe(false);
});

it("paths/bossBufferOwnerFile：共享前 120 字符的不同长 sessionId 不再碰撞", () => {
	const shared = "s".repeat(130);
	const a = `${shared}-alpha`;
	const b = `${shared}-beta`;
	expect(ownerName(a), "A 会话 owner 文件").not.toBe(ownerName(b));
	expect(bossBufferOwnerFile(paths, a)).not.toBe(bossBufferOwnerFile(paths, b));

	// The first 120 encoded chars are identical and only the tails differ (the old implementation collapsed them into one file).
	const prefix = "p".repeat(120);
	const c = `${prefix}z`;
	const d = `${prefix}Z`;
	expect(encodeURIComponent(c).slice(0, 120)).toBe(encodeURIComponent(d).slice(0, 120));
	expect(ownerName(c)).not.toBe(ownerName(d));

	// The same input must be stable and reproducible (otherwise a restart cannot find its own owner file).
	expect(bossBufferOwnerFile(paths, a)).toBe(bossBufferOwnerFile(paths, a));
});

it("paths/bossBufferOwnerFile：文件名总长受控且不超单个路径分量上限", () => {
	const cases = [`${"x".repeat(400)}`, `${"会".repeat(80)}`, `${"x".repeat(101)}${"中".repeat(30)}`, "9".repeat(2000)];
	for (const id of cases) {
		const name = ownerName(id);
		// 18 = the "boss-buffer.owner-" prefix, 5 = the ".json" suffix; the encoded middle segment is at most 120.
		expect(name.length, `${name} 长度应可控`).toBeLessThanOrEqual(18 + 120 + 5);
		expect(Buffer.byteLength(name, "utf8"), "不得超过文件名 255 字节上限").toBeLessThanOrEqual(255);
		expect(name.includes("/"), "不得包含路径分隔符").toBe(false);
	}
});
