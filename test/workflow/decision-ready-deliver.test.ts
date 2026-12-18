import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { createDeliverTool } from "../../src/tools/member/deliver.ts";
import { formatAcceptanceCard } from "../../src/workflow/acceptance.ts";
import {
	extractDeliverableDecisionBrief,
	formatDeliverableReceiptBody,
	normalizeDeliverableFields,
	validateDeliverable,
	type DeliverableFields,
} from "../../src/workflow/deliverable.ts";
import { readTaskLedger, writeTaskLedger, type UnifiedTaskRecord } from "../../src/workflow/task-store.ts";
import { formatDeliverWorktreeDiffDetailed } from "../../src/workflow/worktree-show.ts";

const tmpDirs: string[] = [];
afterEach(() => {
	for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("structured deliver: normalizes rootCause, verification items with reproducedBeforeFix, risks[], remainingIssues, and conclusion-first receipts", () => {
	const raw = {
		summary: "Settle task usage before auto-archive while preserving shared turn totals.",
		rootCause: "Auto-archive deleted the task row before the usage bucket settled.",
		approach: "Long investigation notes that belong in the deliverable file only. ".repeat(25),
		changes: "src/workflow/tasks/settlement.ts:120 settle usage pre-archive",
		verification: [
			{
				name: "Concurrent review usage regression",
				result: "passed" as const,
				reproducedBeforeFix: true,
				detail: "3/3 cases",
			},
			{
				name: "TypeScript typecheck",
				result: "passed" as const,
			},
		],
		risks: [] as string[],
		remainingIssues: ["Document archive-order invariant in docs/DESIGN.md"],
	};

	const checked = validateDeliverable(raw, { version: 1 });
	expect(checked.ok).toBe(true);
	if (!checked.ok) return;

	// Normalization is idempotent
	expect(normalizeDeliverableFields(checked.fields)).toEqual(checked.fields);
	expect(checked.fields.rootCause).toBe(raw.rootCause);
	expect(checked.fields.noKnownRisks).toBe(true);
	expect(checked.fields.verificationItems).toHaveLength(2);
	expect(checked.fields.verificationItems?.[0]?.reproducedBeforeFix).toBe(true);
	expect(checked.body).toContain("## Root Cause");
	expect(checked.body).toContain("reproduced before fix");
	expect(checked.body).toContain("## Remaining Issues");

	// Compact decision brief excludes verbose approach prose while keeping core decision signals
	const brief = extractDeliverableDecisionBrief(checked.fields);
	expect(brief).toBeDefined();
	expect(brief?.summary).toContain("Settle task usage before auto-archive");
	expect(brief?.rootCause).toContain("Auto-archive deleted the task row");
	expect(brief?.verification?.[0]?.reproducedBeforeFix).toBe(true);
	expect(brief?.noKnownRisks).toBe(true);
	expect(brief?.remainingIssues).toEqual(["Document archive-order invariant in docs/DESIGN.md"]);
	expect(JSON.stringify(brief)).not.toContain("Long investigation notes");

	// Long deliverable (>1000 chars) emits conclusion-first receipt without approach prose
	expect(checked.inline).toBe(false);
	const receipt = formatDeliverableReceiptBody({
		fields: checked.fields,
		body: checked.body,
		version: 1,
		displayPath: ".pi/steward/teams/default/members/chen/deliverables/t-123.v1.md",
	});
	expect(receipt.inline).toBe(false);
	expect(receipt.text).toContain("Summary: Settle task usage before auto-archive");
	expect(receipt.text).toContain("Root cause: Auto-archive deleted the task row");
	expect(receipt.text).toContain("reproduced before fix");
	expect(receipt.text).toContain("Risks: None known");
	expect(receipt.text).toContain("Remaining issues: - Document archive-order invariant");
	expect(receipt.text).not.toContain("Long investigation notes");
});

it("createDeliverTool forwards structured rootCause, verification array, risks[], and remainingIssues via host RPC", async () => {
	let capturedFields: DeliverableFields | undefined;
	const tool = createDeliverTool(
		1,
		"worker",
		() => true,
		() => [{ taskId: "t-123", state: "active", deliverableVersion: 0, reworkCount: 0 }],
		undefined,
		async (req) => {
			if (req.kind === "deliver") {
				capturedFields = req.fields;
				return { ok: true, text: "ok", details: { version: 1, bodyChars: req.body.length, inline: true } };
			}
			return { ok: false, text: "unexpected" };
		},
	);

	const res = await tool.execute(
		"call-1",
		{
			summary: "Fixed concurrent usage settlement before auto-archive.",
			rootCause: "Auto-archive deleted task row before settling usage.",
			verification: [{ name: "Usage regression", result: "passed", reproducedBeforeFix: true }],
			risks: [],
			remainingIssues: ["Follow-up doc note"],
		},
		undefined as never,
		undefined as never,
		undefined as never,
	);
	expect(res.details.status).toBe("delivered");
	expect(capturedFields?.rootCause).toBe("Auto-archive deleted task row before settling usage.");
	expect(capturedFields?.verificationItems?.[0]?.reproducedBeforeFix).toBe(true);
	expect(capturedFields?.noKnownRisks).toBe(true);
	expect(capturedFields?.remainingIssues).toContain("Follow-up doc note");
});

it("formatAcceptanceCard surfaces root cause, fix, categorized diff, repro signal, checks, review, drift, risks, and follow-ups at a glance", () => {
	const card = formatAcceptanceCard({
		taskId: "t-123",
		title: "Fix usage loss on archive",
		target: "chen",
		targetLabel: "Chen",
		version: 2,
		hasWorktree: true,
		diffStat: {
			files: 3,
			added: 79,
			deleted: 2,
			byCategory: [
				{ category: "source", files: 1, added: 43, deleted: 1 },
				{ category: "tests", files: 1, added: 35, deleted: 0 },
				{ category: "docs", files: 1, added: 1, deleted: 1 },
			],
		},
		decision: {
			summary: "Settle task usage before auto-archive and keep shared turn totals.",
			rootCause: "Auto-archive deleted task row before usage bucket settled.",
			verification: [
				{ name: "Concurrent usage regression", result: "passed", reproducedBeforeFix: true },
			],
			noKnownRisks: true,
			remainingIssues: ["Add invariant note to docs/DESIGN.md"],
		},
		state: {
			forVersion: 2,
			stage: "ready",
			checks: [
				{
					command: "pnpm typecheck",
					ok: true,
					exitCode: 0,
					durationMs: 900,
					summary: [{ name: "TypeScript", status: "PASS" }],
				},
			],
			reviewDecision: "required",
			reviewer: "yu",
			startedAt: 1,
			updatedAt: 2,
		},
		driftText: "none",
		reviewerLabel: "Yu",
		deliverableRelPath: ".pi/steward/teams/default/members/chen/deliverables/t-123.v2.md",
	});

	expect(card).toContain("[ACCEPT] t-123 · Fix usage loss on archive (Chen · v2)");
	expect(card).toContain("Root cause");
	expect(card).toContain("Auto-archive deleted task row before usage bucket settled.");
	expect(card).toContain("Fix");
	expect(card).toContain("Settle task usage before auto-archive");
	expect(card).toContain("3 files +79/-2");
	expect(card).toContain("Source  1 file   +43/-1");
	expect(card).toContain("Tests   1 file   +35/-0");
	expect(card).toContain("Docs    1 file   +1/-1");
	expect(card).toContain("Repro");
	expect(card).toContain("reproduced before fix (Concurrent usage regression)");
	expect(card).toContain("Verify");
	expect(card).toContain("TypeScript");
	expect(card).toContain("approved by Yu");
	expect(card).toContain("Drift");
	expect(card).toContain("Risks");
	expect(card).toContain("None known");
	expect(card).toContain("Follow-up");
	expect(card).toContain("Add invariant note to docs/DESIGN.md");
	expect(card).toContain("Ready to merge");
	expect(card).toContain('finish_task({ taskId: "t-123", merge: true })');
});

it("formatDeliverWorktreeDiffDetailed populates byCategory stats and tasks.json round-trips deliverableDecision + byCategory", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-decision-card-"));
	tmpDirs.push(dir);
	execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
	execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
	execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
	mkdirSync(join(dir, "src"), { recursive: true });
	mkdirSync(join(dir, "test"), { recursive: true });
	mkdirSync(join(dir, "docs"), { recursive: true });
	writeFileSync(join(dir, "src", "app.ts"), "export const v = 1;\n");
	writeFileSync(join(dir, "test", "app.test.ts"), "export const t = 1;\n");
	writeFileSync(join(dir, "docs", "guide.md"), "# Guide\n");
	execFileSync("git", ["add", "."], { cwd: dir });
	execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
	const baseSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();

	// Modify source, tests, and docs
	writeFileSync(join(dir, "src", "app.ts"), "export const v = 2;\nexport const extra = true;\n");
	writeFileSync(join(dir, "test", "app.test.ts"), "export const t = 2;\nexport const check = true;\n");
	writeFileSync(join(dir, "docs", "guide.md"), "# Guide\nUpdated.\n");

	const diffRes = formatDeliverWorktreeDiffDetailed({
		taskId: "t-cat",
		root: dir,
		branch: "steward/t-cat",
		base: "main",
		baseCommit: baseSha,
		path: dir,
		owner: "chen",
		createdAt: Date.now(),
	});
	expect(diffRes?.stat?.files).toBe(3);
	expect(diffRes?.stat?.byCategory).toEqual([
		{ category: "source", files: 1, added: 2, deleted: 1 },
		{ category: "tests", files: 1, added: 2, deleted: 1 },
		{ category: "docs", files: 1, added: 1, deleted: 0 },
	]);

	// Round-trip through tasks.json
	const paths = stewardPaths(dir);
	const rec: UnifiedTaskRecord = {
		taskId: "t-cat",
		assigner: "boss",
		assignerLabel: "boss",
		target: "chen",
		state: "pending_review",
		text: "Fix app",
		reportPath: join(dir, "report.md"),
		createdAt: Date.now(),
		deliverableDiffStat: diffRes?.stat,
		deliverableDecision: {
			summary: "Updated app value.",
			rootCause: "Old default was 1.",
			verification: [{ name: "app test", result: "passed", reproducedBeforeFix: true }],
			noKnownRisks: true,
			remainingIssues: ["Clean up legacy flag"],
		},
	};
	writeTaskLedger(paths, new Map([[rec.taskId, rec]]));
	const loaded = readTaskLedger(paths).get("t-cat");
	expect(loaded?.deliverableDiffStat?.byCategory).toEqual(diffRes?.stat?.byCategory);
	expect(loaded?.deliverableDecision).toEqual(rec.deliverableDecision);
});
