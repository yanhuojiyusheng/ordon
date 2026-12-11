import { appendFileSync, writeFileSync } from "node:fs";
import { expect, it } from "vitest";
import { freshProject } from "../helpers/fixture.js";
import {
	readTokenTrace,
	tokenTraceCacheStats,
	type TokenTraceRecord,
} from "../../src/workflow/token-trace.js";

const makeRec = (ts: number, name: string): TokenTraceRecord => ({
	version: 1,
	kind: "turn",
	ts,
	agent: { name, codename: name, role: "worker", department: "core" },
	model: { provider: "openai", id: "gpt-5.4" },
	trigger: { kind: "task_assign", from: "boss" },
	action: {
		stopReason: "toolUse",
		textChars: 30,
		thinkingChars: 0,
		toolCalls: [{ name: "talk", argsChars: 120, target: "r1" }],
	},
	usage: { input: 200, cacheRead: 800, cacheWrite: 0, output: 100, total: 1100, cost: 0.02 },
	compression: { kind: "none" },
	durationMs: 600,
});

it("token trace read cache: an unchanged snapshot is served from the parse cache without the trace lock, and any append/rotation is visible immediately", () => {
	const { paths } = freshProject("token-trace-read-cache");
	writeFileSync(paths.tokenTrace, `${JSON.stringify(makeRec(1, "w1"))}\n`, "utf8");
	const base = tokenTraceCacheStats();

	const first = readTokenTrace(paths);
	expect(first.length, `first read should parse the single cached generation, actual ${first.length}`).toBe(1);
	const afterFirst = tokenTraceCacheStats();
	expect(
		afterFirst.misses - base.misses === 1 && afterFirst.hits === base.hits && afterFirst.lockSkips === base.lockSkips,
		`the first read must be a miss on the locked path, actual ${JSON.stringify(afterFirst)} vs ${JSON.stringify(base)}`,
	).toBeTruthy();

	const second = readTokenTrace(paths, { limit: 1 });
	expect(second.length === 1 && second[0]!.ts === 1, "a cache hit must return the same records").toBeTruthy();
	const afterSecond = tokenTraceCacheStats();
	expect(
		afterSecond.hits - afterFirst.hits === 1 && afterSecond.lockSkips - afterFirst.lockSkips === 1,
		`an unchanged file must hit the cache and skip the trace lock, actual ${JSON.stringify(afterSecond)}`,
	).toBeTruthy();

	// An append changes size => the fingerprint invalidates even the lock-skip fast path, so the new record must be visible at once.
	appendFileSync(paths.tokenTrace, `${JSON.stringify(makeRec(2, "w1"))}\n`, "utf8");
	const third = readTokenTrace(paths);
	expect(
		third.length === 2 && third[third.length - 1]!.ts === 2,
		`an appended record must invalidate the cached snapshot: ${JSON.stringify(third.map((r) => r.ts))}`,
	).toBeTruthy();
	expect(
		tokenTraceCacheStats().misses - afterSecond.misses >= 1,
		"the changed file must re-read and re-parse instead of serving the stale cache",
	).toBeTruthy();
});

it("token trace read cache: the rotated `.1` generation takes part in the fast-path fingerprint (both files must stay unchanged)", () => {
	const { paths } = freshProject("token-trace-read-cache-rotated");
	writeFileSync(`${paths.tokenTrace}.1`, `${JSON.stringify(makeRec(1, "old"))}\n`, "utf8");
	writeFileSync(paths.tokenTrace, `${JSON.stringify(makeRec(2, "new"))}\n`, "utf8");

	expect(readTokenTrace(paths).map((r) => r.ts), "precondition: both generations are read oldest first").toEqual([1, 2]);
	const before = tokenTraceCacheStats();
	expect(readTokenTrace(paths).map((r) => r.ts)).toEqual([1, 2]);
	const after = tokenTraceCacheStats();
	expect(
		after.hits - before.hits >= 2 && after.lockSkips > before.lockSkips,
		`both cached files should be served without a re-read/lock, actual ${JSON.stringify(after)}`,
	).toBeTruthy();

	// Rotating only the `.1` side (exact rotation shape: old main becomes `.1`, main is recreated) must invalidate.
	writeFileSync(`${paths.tokenTrace}.1`, `${JSON.stringify(makeRec(2, "new"))}\n`, "utf8");
	writeFileSync(paths.tokenTrace, "", "utf8");
	const rotated = readTokenTrace(paths);
	expect(
		rotated.length === 1 && rotated[0]!.ts === 2,
		`after rotation the current generation must be read, actual ${JSON.stringify(rotated.map((r) => r.ts))}`,
	).toBeTruthy();
});
