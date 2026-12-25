import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { bossCloneEntries } from "../../src/extension/steward.ts";
import { buildCompactedCloneSeed, CLONE_SEED_TYPE, distillRoleSwitchSessionFile, distillSessionFileForContextMode, estimateTextTokens, extractCloneKnowledge, finalizeCloneSeedSessionFile, parseSessionJsonlEntries, readPendingCloneCompaction, resolveActiveBranchEntries, scrubInjectedText, writeCloneSeedSessionFile } from "../../src/workflow/clone-seed.ts";

describe("clone-seed-budget", () => {
	const meta = {
		sourceName: "w1",
		sourceCodename: "Abe",
		sourceRole: "worker",
		targetName: "w2",
		targetCodename: "Bo",
		targetRole: "worker",
	};

	function manyReadEntries(count: number): unknown[] {
		const toolCalls = [];
		const results: unknown[] = [];
		for (let i = 0; i < count; i += 1) {
			const callId = `read-${i}`;
			toolCalls.push({
				type: "toolCall",
				id: callId,
				name: "read",
				arguments: { path: `src/generated/file-${String(i).padStart(3, "0")}.ts` },
			});
			results.push({
				type: "message",
				message: {
					role: "toolResult",
					toolCallId: callId,
					content: [{ type: "text", text: `export const value${i} = "${"x".repeat(80)}";` }],
					isError: false,
				},
			});
		}
		return [
			{
				type: "message",
				message: {
					role: "assistant",
					content: toolCalls,
				},
			},
			...results,
		];
	}

	it("clone-seed/budget: 500 folded read paths stay inside small fallback and compaction char budgets", () => {
		const inlineTokenLimit = 1_000;
		const summaryInputTokenCap = 1_200;
		const entries = manyReadEntries(500);
		const knowledge = extractCloneKnowledge(entries, meta, { inlineTokenLimit, summaryInputTokenCap });

		expect(knowledge.needsCompaction, "500 reads should exceed the small inline token limit").toBe(true);
		expect(knowledge.overflowPaths.length).toBeGreaterThan(400);
		expect(knowledge.seedText).toContain("### read src/generated/file-499.ts");
		expect(knowledge.seedText.length, "the fallback seed must stay within inlineTokenLimit * 4 chars").toBeLessThanOrEqual(
			inlineTokenLimit * 4,
		);
		expect(estimateTextTokens(knowledge.seedText)).toBeLessThanOrEqual(inlineTokenLimit);
		expect(knowledge.seedText).toContain(`(${knowledge.overflowPaths.length} folded for budget; read on demand)`);
		expect(knowledge.seedText).toContain("more paths not listed; read on demand");

		const compactionInput = knowledge.compactionInputText ?? "";
		expect(compactionInput.length, "compaction input must stay within summaryInputTokenCap * 4 chars").toBeGreaterThan(0);
		expect(compactionInput.length).toBeLessThanOrEqual(summaryInputTokenCap * 4);
		expect(estimateTextTokens(compactionInput)).toBeLessThanOrEqual(summaryInputTokenCap);
		expect(compactionInput).toContain(`(${knowledge.compactionOverflowPaths.length} folded for budget; read on demand)`);
		expect(compactionInput).toContain("more paths not listed; read on demand");
	});

	it("clone-seed/budget: compacted output summarizes 500 overflow labels inside the carried inlineTokenLimit budget", () => {
		const inlineTokenLimit = 1_000;
		const summaryInputTokenCap = 1_200;
		const dir = mkdtempSync(join(tmpdir(), "clone-seed-budget-"));
		try {
			const entries = manyReadEntries(500);
			const knowledge = extractCloneKnowledge(entries, meta, { inlineTokenLimit, summaryInputTokenCap });
			const file = join(dir, "clone-budget.jsonl");
			writeCloneSeedSessionFile(file, dir, undefined, knowledge, meta);
			const pending = readPendingCloneCompaction(file);
			expect(pending, "an over-budget seed should persist a pending compaction marker").toBeTruthy();
			expect(pending!.meta.inlineTokenLimit, "the pending marker must carry the effective inline token limit").toBe(
				inlineTokenLimit,
			);
			expect(pending!.overflowPaths.length).toBeGreaterThan(400);

			const compacted = buildCompactedCloneSeed(
				"compacted summary: core interfaces.",
				pending!.meta,
				pending!.overflowPaths,
			);
			expect(compacted).toContain("compacted summary: core interfaces.");
			expect(compacted.length, "the compacted seed must stay within inlineTokenLimit * 4 chars").toBeLessThanOrEqual(
				inlineTokenLimit * 4,
			);
			expect(compacted).toContain(`(${pending!.overflowPaths.length} not fed to compaction; read on demand)`);
			expect(compacted).toContain("more paths not listed; read on demand");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("clone-seed-path-normalization", () => {
	type Entry = Record<string, unknown>;

	const meta = {
		sourceName: "boss",
		sourceCodename: "boss",
		sourceRole: "boss" as const,
		targetName: "rev1",
		targetCodename: "Reviewer",
		targetRole: "reviewer" as const,
	};

	let seq = 0;
	function sessionEntry(cwd: string): Entry {
		seq += 1;
		return { type: "session", version: 3, id: `sess-${seq}`, timestamp: "2026-12-11T00:00:00Z", cwd };
	}

	function toolCall(id: string, parentId: string | null, name: string, args: Record<string, unknown>): Entry {
		seq += 1;
		return {
			type: "message",
			id,
			parentId,
			timestamp: "2026-12-11T00:00:00Z",
			message: {
				role: "assistant",
				content: [{ type: "text", text: `preparing ${name}` }, { type: "toolCall", id: `c-${id}`, name, arguments: args }],
			},
		};
	}

	function toolResult(id: string, parentId: string, callId: string, text: string, isError = false): Entry {
		seq += 1;
		return {
			type: "message",
			id,
			parentId,
			timestamp: "2026-12-11T00:00:00Z",
			message: { role: "toolResult", toolCallId: `c-${callId}`, content: [{ type: "text", text }], isError },
		};
	}

	it("clone-seed/paths: the boss adapter joins Pi's separate header and entries before invalidating reads", () => {
		const entries = [
			toolCall("e1", null, "read", { path: "/repo/src/a.ts" }),
			toolResult("e2", "e1", "e1", "STALE_BOSS_READ"),
			toolCall("e3", "e2", "edit", { path: "src/a.ts" }),
			toolResult("e4", "e3", "e3", "edited ok"),
		];
		const manager = SessionManager.inMemory("/repo");
		for (const entry of entries) manager.appendMessage(entry.message as Parameters<SessionManager["appendMessage"]>[0]);
		expect(extractCloneKnowledge(manager.getEntries(), meta).readCount).toBe(1);
		const knowledge = extractCloneKnowledge(bossCloneEntries(manager), meta);
		expect(knowledge.readCount).toBe(0);
		expect(knowledge.seedText).not.toContain("STALE_BOSS_READ");
		expect(bossCloneEntries({ getEntries: () => entries })).toEqual(entries);
	});

	it("clone-seed/paths: an absolute read and a repository-relative write of the same file pair up", () => {
		const entries: Entry[] = [
			sessionEntry("/repo"),
			toolCall("e1", null, "read", { path: "/repo/src/a.ts" }),
			toolResult("e2", "e1", "e1", "STALE_CONTENT_OF_A"),
			toolCall("e3", "e2", "edit", { path: "src/a.ts", oldText: "x", newText: "y" }),
			toolResult("e4", "e3", "e3", "edited ok"),
		];

		const knowledge = extractCloneKnowledge(entries, meta);
		expect(knowledge.readCount, `the stale pre-write read must be invalidated: ${JSON.stringify(knowledge.mutatedPaths)}`).toBe(0);
		expect(knowledge.mutatedPaths.includes("src/a.ts"), `the mutated path must be recorded repo-relative: ${JSON.stringify(knowledge.mutatedPaths)}`).toBe(true);
		expect(knowledge.seedText.includes("STALE_CONTENT_OF_A"), "stale pre-write content must not leak into the seed").toBe(false);
	});

	it("clone-seed/paths: Windows separators and trailing slashes normalize to the same repository-relative path", () => {
		const entries: Entry[] = [
			sessionEntry("C:\\repo"),
			toolCall("w1", null, "read", { path: "C:\\repo\\src\\b.ts\\" }),
			toolResult("w2", "w1", "w1", "STALE_CONTENT_OF_B"),
			toolCall("w3", "w2", "write", { path: "src\\b.ts", content: "new" }),
			toolResult("w4", "w3", "w3", "written ok"),
		];

		const knowledge = extractCloneKnowledge(entries, meta);
		expect(knowledge.readCount, `the Windows absolute read must be invalidated by the relative write: ${JSON.stringify(knowledge.mutatedPaths)}`).toBe(0);
		expect(knowledge.mutatedPaths.includes("src/b.ts"), `mutatedPaths must use forward slashes and no trailing slash: ${JSON.stringify(knowledge.mutatedPaths)}`).toBe(true);
		expect(knowledge.seedText.includes("STALE_CONTENT_OF_B"), "stale content must not leak into the seed").toBe(false);
	});

	it("clone-seed/paths: a worktree session base relativizes its own absolute paths and keeps outside paths absolute", () => {
		const worktree = "/ws/.pi/steward/teams/fix/worktrees/wt1";
		const entries: Entry[] = [
			sessionEntry(worktree),
			toolCall("t1", null, "read", { path: `${worktree}/src/c.ts` }),
			toolResult("t2", "t1", "t1", "STALE_CONTENT_OF_C"),
			toolCall("t3", "t2", "edit", { path: "src/c.ts", oldText: "x", newText: "y" }),
			toolResult("t4", "t3", "t3", "edited ok"),
			toolCall("t5", "t4", "read", { path: "/elsewhere/src/d.ts" }),
			toolResult("t6", "t5", "t5", "OUTSIDE_CONTENT_OF_D"),
		];

		const knowledge = extractCloneKnowledge(entries, meta);
		expect(knowledge.readCount, `only the outside read survives: ${JSON.stringify(knowledge.mutatedPaths)}`).toBe(1);
		expect(knowledge.seedText.includes("OUTSIDE_CONTENT_OF_D"), "the outside read is still inherited").toBe(true);
		expect(knowledge.seedText.includes("read /elsewhere/src/d.ts"), "paths outside the session base keep their absolute label").toBe(true);
		expect(knowledge.seedText.includes("STALE_CONTENT_OF_C"), "the worktree read must be invalidated by the relative write").toBe(false);
	});

	it("clone-seed/paths: a read after the write is still kept, and its normalized path clears the mutated marker", () => {
		const entries: Entry[] = [
			sessionEntry("/repo"),
			toolCall("r1", null, "read", { path: "/repo/src/a.ts" }),
			toolResult("r2", "r1", "r1", "STALE_CONTENT_OF_A"),
			toolCall("r3", "r2", "edit", { path: "src/a.ts", oldText: "x", newText: "y" }),
			toolResult("r4", "r3", "r3", "edited ok"),
			toolCall("r5", "r4", "read", { path: "src/a.ts" }),
			toolResult("r6", "r5", "r5", "FRESH_CONTENT_OF_A"),
		];

		const knowledge = extractCloneKnowledge(entries, meta);
		expect(knowledge.readCount, `the post-write read must survive: ${JSON.stringify(knowledge.mutatedPaths)}`).toBe(1);
		expect(knowledge.seedText.includes("FRESH_CONTENT_OF_A"), "the post-write read body must be inherited").toBe(true);
		expect(knowledge.seedText.includes("STALE_CONTENT_OF_A"), "the pre-write read body must not survive").toBe(false);
		expect(knowledge.mutatedPaths.length, `a fresh read supersedes the mutated marker: ${JSON.stringify(knowledge.mutatedPaths)}`).toBe(0);
	});

	it("clone-seed/paths: a ../ read resolved against the base pairs with an absolute write outside it", () => {
		const entries: Entry[] = [
			sessionEntry("/repo"),
			toolCall("o1", null, "read", { path: "../other/x.ts" }),
			toolResult("o2", "o1", "o1", "STALE_CONTENT_OF_X"),
			toolCall("o3", "o2", "edit", { path: "/other/x.ts", oldText: "x", newText: "y" }),
			toolResult("o4", "o3", "o3", "edited ok"),
		];

		const knowledge = extractCloneKnowledge(entries, meta);
		expect(knowledge.readCount, `the ../ read must pair with the absolute write: ${JSON.stringify(knowledge.mutatedPaths)}`).toBe(0);
		expect(knowledge.mutatedPaths.includes("/other/x.ts"), `the outside mutation is recorded at its canonical absolute path: ${JSON.stringify(knowledge.mutatedPaths)}`).toBe(true);
		expect(knowledge.seedText.includes("STALE_CONTENT_OF_X"), "the stale pre-write read must not leak").toBe(false);
	});

	it("clone-seed/paths: an in-base absolute read keeps its original raw label", () => {
		const entries: Entry[] = [
			sessionEntry("/repo"),
			toolCall("l1", null, "read", { path: "/repo/src/c.ts" }),
			toolResult("l2", "l1", "l1", "CONTENT_OF_C"),
		];

		const knowledge = extractCloneKnowledge(entries, meta);
		expect(knowledge.readCount).toBe(1);
		expect(knowledge.seedText.includes("### read /repo/src/c.ts"), "the label must keep the raw absolute argument, not the repo-relative display path").toBe(true);
		expect(knowledge.seedText.includes("### read src/c.ts"), "the label must not be rewritten to the display spelling").toBe(false);
	});

	it("clone-seed/paths: a base-outside relative read resolves to a stable absolute file when inherited under another base", () => {
		const entries: Entry[] = [
			sessionEntry("/repo"),
			toolCall("i1", null, "read", { path: "../shared/z.ts" }),
			toolResult("i2", "i1", "i1", "STALE_CONTENT_OF_Z"),
			toolCall("i3", "i2", "read", { path: "/shared/z.ts" }),
			toolResult("i4", "i3", "i3", "FRESH_CONTENT_OF_Z"),
		];

		const knowledge = extractCloneKnowledge(entries, meta);
		expect(knowledge.readCount, `only the post-write read survives: ${JSON.stringify(knowledge.mutatedPaths)}`).toBe(1);
		expect(knowledge.seedText.includes("FRESH_CONTENT_OF_Z")).toBe(true);
		expect(knowledge.seedText.includes("STALE_CONTENT_OF_Z"), "the ../ read and the absolute read are the same file").toBe(false);
		expect(knowledge.seedText.includes("### read /shared/z.ts"), "the fresh absolute read keeps its own raw label").toBe(true);
	});

	it("clone-seed/paths: the displayed mutation path is derived from the comparison key (stable across spelling swings)", () => {
		const entries: Entry[] = [
			sessionEntry("/repo"),
			toolCall("d1", null, "write", { path: "../repo/src/a.ts", content: "x" }),
			toolResult("d2", "d1", "d1", "written ok"),
			toolCall("d3", "d2", "write", { path: "../other/x.ts", content: "x" }),
			toolResult("d4", "d3", "d3", "written ok"),
			toolCall("d5", "d4", "write", { path: "/elsewhere/y.ts", content: "x" }),
			toolResult("d6", "d5", "d5", "written ok"),
			toolCall("d7", "d6", "edit", { path: "src/a.ts", oldText: "x", newText: "y" }),
			toolResult("d8", "d7", "d7", "edited ok"),
		];

		const knowledge = extractCloneKnowledge(entries, meta);
		expect(knowledge.mutatedPaths, `inside-base paths display repo-relative, outside-base absolute: ${JSON.stringify(knowledge.mutatedPaths)}`).toEqual([
			"src/a.ts",
			"/other/x.ts",
			"/elsewhere/y.ts",
		]);
		expect(knowledge.mutatedPaths.length, "re-spelling the same file must not add a second entry").toBe(3);
	});

	it("clone-seed/paths: a resumed session's later reads/writes use the then-current session header base", () => {
		const entries: Entry[] = [
			sessionEntry("/a"),
			toolCall("m1", null, "read", { path: "/a/src/x.ts" }),
			toolResult("m2", "m1", "m1", "CONTENT_OF_A_X"),
			sessionEntry("/b"),
			toolCall("m3", "m2", "read", { path: "/b/src/x.ts" }),
			toolResult("m4", "m3", "m3", "STALE_CONTENT_OF_B_X"),
			toolCall("m5", "m4", "write", { path: "src/x.ts", content: "new" }),
			toolResult("m6", "m5", "m5", "written ok"),
		];

		const knowledge = extractCloneKnowledge(entries, meta);
		expect(knowledge.readCount, `the /b read must be invalidated, the /a read kept: ${JSON.stringify(knowledge.mutatedPaths)}`).toBe(1);
		expect(knowledge.seedText.includes("CONTENT_OF_A_X"), "the /a file is unaffected by the write under /b").toBe(true);
		expect(knowledge.seedText.includes("STALE_CONTENT_OF_B_X"), "the /b stale read must not leak").toBe(false);
		expect(knowledge.mutatedPaths).toEqual(["src/x.ts"]);
	});

	it("clone-seed/paths: an UNC session base pairs a relative read with an absolute write", () => {
		const entries: Entry[] = [
			sessionEntry("//srv/share/repo"),
			toolCall("v1", null, "read", { path: "a.ts" }),
			toolResult("v2", "v1", "v1", "STALE_U1_CONTENT"),
			toolCall("v3", "v2", "write", { path: "//srv/share/repo/a.ts", content: "new" }),
			toolResult("v4", "v3", "v3", "written ok"),
		];
		const knowledge = extractCloneKnowledge(entries, meta);
		expect(knowledge.readCount, "the relative UNC read must be invalidated by the absolute write").toBe(0);
		expect(knowledge.seedText.includes("STALE_U1_CONTENT"), "the stale UNC read must not leak").toBe(false);
		expect(knowledge.mutatedPaths).toEqual(["a.ts"]);
	});

	it("clone-seed/paths: an UNC session base pairs an absolute read with a relative write", () => {
		const entries: Entry[] = [
			sessionEntry("//srv/share/repo"),
			toolCall("v5", null, "read", { path: "//srv/share/repo/a.ts" }),
			toolResult("v6", "v5", "v5", "STALE_U2_CONTENT"),
			toolCall("v7", "v6", "write", { path: "a.ts", content: "new" }),
			toolResult("v8", "v7", "v7", "written ok"),
		];
		const knowledge = extractCloneKnowledge(entries, meta);
		expect(knowledge.readCount, "the absolute UNC read must be invalidated by the relative write").toBe(0);
		expect(knowledge.seedText.includes("STALE_U2_CONTENT"), "the stale UNC read must not leak").toBe(false);
		expect(knowledge.mutatedPaths).toEqual(["a.ts"]);
	});

	it("clone-seed/paths: a POSIX base treats a doubled-slash in-base path as the same file", () => {
		const entries: Entry[] = [
			sessionEntry("/repo"),
			toolCall("v9", null, "read", { path: "//repo/src/a.ts" }),
			toolResult("v10", "v9", "v9", "STALE_U3_CONTENT"),
			toolCall("v11", "v10", "write", { path: "src/a.ts", content: "new" }),
			toolResult("v12", "v11", "v11", "written ok"),
		];
		const knowledge = extractCloneKnowledge(entries, meta);
		expect(knowledge.readCount, "the doubled-slash read must be invalidated by the relative write").toBe(0);
		expect(knowledge.seedText.includes("STALE_U3_CONTENT"), "the stale doubled-slash read must not leak").toBe(false);
		expect(knowledge.mutatedPaths, "both spellings share one repo-relative display").toEqual(["src/a.ts"]);
	});

	it("clone-seed/paths: an UNC session base canonicalizes backslash and dotted spellings of the same file", () => {
		const entries: Entry[] = [
			sessionEntry("//srv/share/repo"),
			toolCall("v13", null, "read", { path: "a.ts" }),
			toolResult("v14", "v13", "v13", "STALE_U6_CONTENT"),
			toolCall("v15", "v14", "write", { path: "\\\\srv\\share\\repo\\a.ts", content: "new" }),
			toolResult("v16", "v15", "v15", "written ok"),
			toolCall("v17", "v16", "edit", { path: "//srv/share/repo/./a.ts/", oldText: "new", newText: "newer" }),
			toolResult("v18", "v17", "v17", "edited ok"),
		];
		const knowledge = extractCloneKnowledge(entries, meta);
		expect(knowledge.readCount, "the UNC read must be invalidated by the backslash write").toBe(0);
		expect(knowledge.seedText.includes("STALE_U6_CONTENT"), "the stale UNC read must not leak").toBe(false);
		expect(knowledge.mutatedPaths, "backslash, dotted and trailing-slash spellings collapse to one display").toEqual(["a.ts"]);
	});

	function baseEqualWrite(path: string): Entry[] {
		return [
			sessionEntry("/repo"),
			toolCall("b1", null, "write", { path, content: "x" }),
			toolResult("b2", "b1", "b1", "written ok"),
		];
	}

	it("clone-seed/paths: a mutation path equal to the absolute session base renders its absolute display", () => {
		const knowledge = extractCloneKnowledge(baseEqualWrite("/repo"), meta);
		expect(knowledge.mutatedPaths, "a base-equal mutation must keep a non-empty display").toEqual(["/repo"]);
		expect(knowledge.seedText.includes("\n- \n"), "the seed must not contain an empty mutated-path bullet").toBe(false);
	});

	it("clone-seed/paths: a `./` mutation path at the session base renders its absolute display", () => {
		const knowledge = extractCloneKnowledge(baseEqualWrite("./"), meta);
		expect(knowledge.mutatedPaths, "a `./` mutation must keep a non-empty display").toEqual(["/repo"]);
		expect(knowledge.seedText.includes("\n- \n"), "the seed must not contain an empty mutated-path bullet").toBe(false);
	});

	it("clone-seed/paths: a session-base path with a trailing slash renders its absolute display", () => {
		const knowledge = extractCloneKnowledge(baseEqualWrite("/repo/"), meta);
		expect(knowledge.mutatedPaths, "a trailing-slash mutation must keep a non-empty display").toEqual(["/repo"]);
		expect(knowledge.seedText.includes("\n- \n"), "the seed must not contain an empty mutated-path bullet").toBe(false);
	});

	it("clone-seed/paths: an outside-base UNC path keeps its `//` marker and pairs read with write", () => {
		const entries: Entry[] = [
			sessionEntry("/repo"),
			toolCall("u1", null, "read", { path: "//srv/share/x.ts" }),
			toolResult("u2", "u1", "u1", "STALE_UNC_CONTENT"),
			toolCall("u3", "u2", "write", { path: "//srv/share/x.ts", content: "new" }),
			toolResult("u4", "u3", "u3", "written ok"),
		];
		const knowledge = extractCloneKnowledge(entries, meta);
		expect(knowledge.readCount, "the UNC read must be invalidated by the UNC write").toBe(0);
		expect(knowledge.seedText.includes("STALE_UNC_CONTENT"), "the stale UNC read must not leak").toBe(false);
		expect(knowledge.mutatedPaths, "the UNC display keeps both slashes").toEqual(["//srv/share/x.ts"]);
	});

	it("clone-seed/paths: UNC path spellings with `.` and trailing slash canonicalize to one display", () => {
		const entries: Entry[] = [
			sessionEntry("/repo"),
			toolCall("u5", null, "write", { path: "//srv/share/./x.ts", content: "a" }),
			toolResult("u6", "u5", "u5", "written ok"),
			toolCall("u7", "u6", "edit", { path: "//srv/share/x.ts/", oldText: "a", newText: "b" }),
			toolResult("u8", "u7", "u7", "edited ok"),
		];
		const knowledge = extractCloneKnowledge(entries, meta);
		expect(knowledge.mutatedPaths.length, "two spellings of one UNC file must collapse to one entry").toBe(1);
		expect(knowledge.mutatedPaths).toEqual(["//srv/share/x.ts"]);
	});
});

describe("clone-seed-redaction", () => {
	const dirs: string[] = [];
	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	function freshDir(): string {
		const dir = mkdtempSync(join(tmpdir(), "clone-seed-redact-"));
		dirs.push(dir);
		return dir;
	}

	const meta = {
		sourceName: "w1",
		sourceCodename: "An",
		sourceRole: "worker",
		targetName: "w2",
		targetCodename: "Bo",
		targetRole: "worker",
	};

	function sourceEntries(dir: string, readBody: string, conclusion: string): unknown[] {
		return [
			{ type: "session", version: 3, id: "sess-redact", timestamp: "2026-12-20T00:00:00.000Z", cwd: dir },
			{ type: "message", id: "u1", parentId: null, message: { role: "user", content: "investigate config" } },
			{
				type: "message",
				id: "a1",
				parentId: "u1",
				message: {
					role: "assistant",
					content: [
						{ type: "toolCall", id: "tc-read", name: "read", arguments: { path: "src/config.ts" } },
						{ type: "text", text: `Conclusion: ${conclusion}` },
					],
				},
			},
			{
				type: "message",
				id: "tr1",
				parentId: "a1",
				message: {
					role: "toolResult",
					toolCallId: "tc-read",
					toolName: "read",
					content: [{ type: "text", text: readBody }],
					isError: false,
				},
			},
		];
	}

	function expectRedacted(text: string, rawSecrets: readonly string[]): void {
		expect(text).toContain("[REDACTED]");
		for (const secret of rawSecrets) expect(text).not.toContain(secret);
	}

	it("clone-seed/redact: clone seedText and new session JSONL never persist raw read/assistant secrets", () => {
		const dir = freshDir();
		const rawSecrets = [
			"sk-clone-read-secret-1234567890",
			"clone-read-password-9876543210",
			"sk-clone-conclusion-secret-1234567890",
			"clone-conclusion-password-9876543210",
		];
		const readBody = `export const config = { API_KEY=${rawSecrets[0]}, DB_PASSWORD=${rawSecrets[1]} };`;
		const conclusion = `API_KEY=${rawSecrets[2]} and DB_PASSWORD=${rawSecrets[3]}`;
		const entries = sourceEntries(dir, readBody, conclusion);

		const knowledge = extractCloneKnowledge(entries, meta);
		expect(knowledge.empty).toBe(false);
		expectRedacted(knowledge.seedText, rawSecrets);

		const targetFile = join(dir, "clone.jsonl");
		writeCloneSeedSessionFile(targetFile, dir, undefined, knowledge, meta);
		const fileText = readFileSync(targetFile, "utf8");
		expectRedacted(fileText, rawSecrets);
		expect(fileText).toContain("src/config.ts");

		// The write path itself must redact even if a caller supplies an unredacted seed.
		const directSecret = "sk-direct-write-secret-1122334455";
		const directFile = join(dir, "direct.jsonl");
		writeCloneSeedSessionFile(
			directFile,
			dir,
			undefined,
			{ ...knowledge, seedText: `${knowledge.seedText}\nAPI_KEY=${directSecret}` },
			meta,
		);
		expectRedacted(readFileSync(directFile, "utf8"), [directSecret]);
	});

	it("clone-seed/redact: role-switch seedText and appended JSONL seed never persist raw read/assistant secrets", () => {
		const dir = freshDir();
		const rawSecrets = [
			"sk-switch-read-secret-1234567890",
			"switch-read-password-9876543210",
			"sk-switch-conclusion-secret-1234567890",
			"switch-conclusion-password-9876543210",
		];
		const readBody = `export const config = { API_KEY=${rawSecrets[0]}, DB_PASSWORD=${rawSecrets[1]} };`;
		const conclusion = `API_KEY=${rawSecrets[2]} and DB_PASSWORD=${rawSecrets[3]}`;
		const entries = sourceEntries(dir, readBody, conclusion);
		const sessionFile = join(dir, "role-switch.jsonl");
		writeFileSync(sessionFile, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`, "utf8");

		const knowledge = distillRoleSwitchSessionFile(sessionFile, { ...meta, targetRole: "manager" });
		expect(knowledge?.empty).toBe(false);
		expectRedacted(knowledge?.seedText ?? "", rawSecrets);

		const lines = readFileSync(sessionFile, "utf8").split(/\r?\n/).filter(Boolean);
		const appended = lines.slice(entries.length).join("\n");
		expect(appended.length).toBeGreaterThan(0);
		expectRedacted(appended, rawSecrets);

		const active = resolveActiveBranchEntries(parseSessionJsonlEntries(sessionFile));
		const activeText = JSON.stringify(active);
		expect(activeText).toContain(CLONE_SEED_TYPE);
		expectRedacted(activeText, rawSecrets);
	});

	it("clone-seed/redact: oversized compaction input, pending marker, and finalized compacted seed are redacted", () => {
		const dir = freshDir();
		const rawSecrets = [
			"sk-compaction-read-secret-1234567890",
			"compaction-read-password-9876543210",
			"sk-compaction-summary-secret-1234567890",
		] as const;
		const readBody = `export const big = "${"x".repeat(3_600)}";\nAPI_KEY=${rawSecrets[0]}\nDB_PASSWORD=${rawSecrets[1]}`;
		const entries = sourceEntries(dir, readBody, "large config needs compaction");
		const knowledge = extractCloneKnowledge(entries, meta, { inlineTokenLimit: 1_000, summaryInputTokenCap: 1_200 });
		expect(knowledge.needsCompaction).toBe(true);
		expect(knowledge.compactionInputText).toBeTruthy();
		expectRedacted(knowledge.compactionInputText ?? "", [rawSecrets[0], rawSecrets[1]]);

		const sessionFile = join(dir, "compact.jsonl");
		writeCloneSeedSessionFile(sessionFile, dir, undefined, knowledge, meta);
		expectRedacted(readFileSync(sessionFile, "utf8"), [rawSecrets[0], rawSecrets[1]]);
		const pending = readPendingCloneCompaction(sessionFile);
		expect(pending).toBeTruthy();
		expectRedacted(pending?.compactionInputText ?? "", [rawSecrets[0], rawSecrets[1]]);

		const compacted = buildCompactedCloneSeed(`final summary API_KEY=${rawSecrets[2]}`, pending!.meta, pending!.overflowPaths);
		expectRedacted(compacted, [rawSecrets[2]]);
		finalizeCloneSeedSessionFile(sessionFile, dir, compacted, pending!.meta, {
			compacted: true,
			estimatedTokens: pending!.estimatedTokens,
		});
		expectRedacted(readFileSync(sessionFile, "utf8"), [rawSecrets[0], rawSecrets[1], rawSecrets[2]]);
	});

	it("clone-seed/redact: pending compaction meta.cloneFocus is redacted on write and read without mutating caller meta", () => {
		const dir = freshDir();
		const focusSecret = "focus_secret_token_123456";
		const cloneFocus = `Check API_KEY=${focusSecret} before cloning`;
		const focusMeta = { ...meta, cloneFocus };
		const readBody = `export const big = "${"x".repeat(3_600)}";\nAPI_KEY=${focusSecret}`;
		const entries = sourceEntries(dir, readBody, "large config needs compaction");
		const knowledge = extractCloneKnowledge(entries, focusMeta, { inlineTokenLimit: 1_000, summaryInputTokenCap: 1_200 });
		expect(knowledge.needsCompaction).toBe(true);

		const cloneFile = join(dir, "focus-clone.jsonl");
		writeCloneSeedSessionFile(cloneFile, dir, undefined, knowledge, focusMeta);
		expectRedacted(readFileSync(cloneFile, "utf8"), [focusSecret]);
		const clonePending = readPendingCloneCompaction(cloneFile);
		expect(clonePending?.meta.cloneFocus).toContain("[REDACTED]");
		expect(clonePending?.meta.cloneFocus).not.toContain(focusSecret);

		const roleFile = join(dir, "focus-role.jsonl");
		writeFileSync(roleFile, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`, "utf8");
		const roleKnowledge = distillRoleSwitchSessionFile(roleFile, focusMeta, {
			inlineTokenLimit: 1_000,
			summaryInputTokenCap: 1_200,
		});
		expect(roleKnowledge?.needsCompaction).toBe(true);
		const roleLines = readFileSync(roleFile, "utf8").split("\n").filter(Boolean);
		expectRedacted(roleLines.slice(entries.length).join("\n"), [focusSecret]);
		const rolePending = readPendingCloneCompaction(roleFile);
		expect(rolePending?.meta.cloneFocus).toContain("[REDACTED]");
		expect(rolePending?.meta.cloneFocus).not.toContain(focusSecret);

		const distillFile = join(dir, "focus-distill.jsonl");
		writeFileSync(distillFile, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`, "utf8");
		const distillKnowledge = distillSessionFileForContextMode(distillFile, focusMeta, {
			inlineTokenLimit: 1_000,
			summaryInputTokenCap: 1_200,
		});
		expect(distillKnowledge?.needsCompaction).toBe(true);
		const distillLines = readFileSync(distillFile, "utf8").split("\n").filter(Boolean);
		expectRedacted(distillLines.slice(entries.length).join("\n"), [focusSecret]);
		const distillPending = readPendingCloneCompaction(distillFile);
		expect(distillPending?.meta.cloneFocus).toContain("[REDACTED]");
		expect(distillPending?.meta.cloneFocus).not.toContain(focusSecret);

		expect(focusMeta.cloneFocus).toBe(cloneFocus);
	});
});

describe("clone-seed-scrub", () => {
	it("clone-seed/scrub: an inline mention of the injection header must not truncate the body", () => {
		// A session body may discuss the status block itself; the header only opens a real block when it starts a line.
		const raw = [
			"The tail block opens with [STEWARD ACTIVE role=worker] in prose, with no closing tag on this line.",
			"Important body line that must survive the scrub.",
			"Another important body line.",
		].join("\n");
		const out = scrubInjectedText(raw);
		expect(out.includes("The tail block opens with"), "the line that carries the inline mention must be kept").toBe(true);
		expect(out.includes("Important body line that must survive the scrub."), "text after the inline mention must not be truncated").toBe(true);
		expect(out.includes("Another important body line."), "the rest of the body must not be truncated").toBe(true);
	});

	it("clone-seed/scrub: an unterminated header line still opens a block only at line start", () => {
		const raw = "We only write [STEWARD ACTIVE without brackets in prose.\nBody after the bare mention must stay.\n";
		const out = scrubInjectedText(raw);
		expect(out.includes("Body after the bare mention must stay."), "a bare inline header fragment must not swallow the rest").toBe(true);

		// A genuine trailing block (header at line start, no closing tag) is stripped to end of text.
		const trailing = "Prefix body kept.\n[STEWARD ACTIVE team=2 tasks=1]\n[TEAM]\n[BOARD]\nleak";
		const scrubbed = scrubInjectedText(trailing);
		expect(scrubbed.includes("Prefix body kept."), "content before the trailing block must be kept").toBe(true);
		expect(scrubbed.includes("[STEWARD ACTIVE") || scrubbed.includes("[TEAM]"), `the trailing block must be stripped: ${JSON.stringify(scrubbed)}`).toBe(false);
	});

	it("clone-seed/scrub: a closed injection block at line start is stripped while text after it survives", () => {
		const raw = "Before block.\n[STEWARD ACTIVE paused=yes]\n[TEAM]\n[BOARD] hidden payload\n[/STEWARD ACTIVE]\nAfter block.";
		const out = scrubInjectedText(raw);
		expect(out.includes("Before block."), "text before the block must be kept").toBe(true);
		expect(out.includes("After block."), "text after the closing tag must be kept").toBe(true);
		expect(out.includes("hidden payload") || out.includes("[TEAM]"), `the block body must be stripped: ${JSON.stringify(out)}`).toBe(false);
	});

	it("clone-seed/scrub: a CRLF injection block is recognized at line start and stripped", () => {
		const raw = "Keep this.\r\n[STEWARD ACTIVE team=1]\r\n[TEAM] payload\r\n";
		const out = scrubInjectedText(raw);
		expect(out, `the CRLF block must be stripped to its prefix: ${JSON.stringify(out)}`).toBe("Keep this.");
	});
});
