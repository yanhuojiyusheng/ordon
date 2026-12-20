import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
	CLONE_SEED_TYPE,
	buildCompactedCloneSeed,
	distillRoleSwitchSessionFile,
	distillSessionFileForContextMode,
	extractCloneKnowledge,
	finalizeCloneSeedSessionFile,
	parseSessionJsonlEntries,
	readPendingCloneCompaction,
	resolveActiveBranchEntries,
	writeCloneSeedSessionFile,
} from "../../src/workflow/clone-seed.ts";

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
