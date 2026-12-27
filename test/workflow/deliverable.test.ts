import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { memberDeliverableFile, memberDeliverablesDir, stewardPaths } from "../../src/project/paths.ts";
import {
	DELIVERABLE_INLINE_MAX_CHARS,
	DELIVERABLE_MAX_CHARS,
	extractDeliverableDecisionBrief,
	extractDeliverableItemFromMarkdown,
	extractDeliverableItemsFromMarkdown,
	formatDeliverableReceiptBody,
	listDeliverableVersions,
	nextDeliverableVersion,
	renderDeliverableBody,
	renderDeliverableDocument,
	validateDeliverable,
	writeDeliverableAtomic,
} from "../../src/workflow/deliverable.ts";
import { appendTaskHistory, readTaskHistory } from "../../src/workflow/task-history.ts";
import { readTaskLedger, writeTaskLedger } from "../../src/workflow/task-store.ts";

const tmpDirs: string[] = [];
afterEach(() => {
	for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("deliverable: allows optional fields to be omitted on v1 and skips blank sections in rendered markdown", () => {
	const minimal = validateDeliverable({ summary: "Accepted: clean diff and all tests pass." }, { version: 1 });
	expect(minimal.ok).toBe(true);
	if (!minimal.ok) return;
	expect(minimal.body).toBe("## Summary\n\nAccepted: clean diff and all tests pass.");
	expect(minimal.inline).toBe(true);

	const partial = validateDeliverable(
		{
			summary: "Fixed null guard in parser.",
			problem: "   \u200b  ",
			changes: "- src/parser.ts:42 guard empty token",
			verification: "pnpm unit (12/12 passed)",
			risks: "",
		},
		{ version: 1 },
	);
	expect(partial.ok).toBe(true);
	if (!partial.ok) return;
	expect(partial.body).toContain("## Summary");
	expect(partial.body).toContain("## Changes");
	expect(partial.body).toContain("## Verification");
	expect(partial.body).not.toContain("## Problem");
	expect(partial.body).not.toContain("## Approach");
	expect(partial.body).not.toContain("## Risks");
});

it("deliverable: rejects empty/invisible summary and requires reworkResponse on v2+", () => {
	expect(validateDeliverable({ summary: "   \u200b\t\n" }, { version: 1 }).ok).toBe(false);

	const missingRework = validateDeliverable(
		{ summary: "Addressed feedback.", changes: "- src/a.ts:10 updated" },
		{ version: 2 },
	);
	expect(missingRework.ok).toBe(false);
	if (!missingRework.ok) {
		expect(missingRework.error).toContain("reworkResponse");
	}

	const withRework = validateDeliverable(
		{
			summary: "Addressed both review findings.",
			reworkResponse: "1. Added edge test for empty input.\n2. Fixed lock release order.",
		},
		{ version: 2 },
	);
	expect(withRework.ok).toBe(true);
	if (withRework.ok) {
		expect(withRework.body).toContain("## Rework Response");
	}
});

it("deliverable: enforces 8,000-char body cap (excluding metadata header) and 1,000-char inline receipt threshold", () => {
	expect(DELIVERABLE_MAX_CHARS).toBe(8_000);
	expect(DELIVERABLE_INLINE_MAX_CHARS).toBe(1_000);

	const prefixLen = "## Summary\n\n".length;
	const exactMax = validateDeliverable({ summary: "a".repeat(DELIVERABLE_MAX_CHARS - prefixLen) }, { version: 1 });
	expect(exactMax.ok).toBe(true);
	if (exactMax.ok) {
		expect(exactMax.bodyChars).toBe(DELIVERABLE_MAX_CHARS);
		expect(exactMax.inline).toBe(false);
		const doc = renderDeliverableDocument(exactMax.fields, {
			taskId: "t-cap",
			title: "Cap check",
			version: 1,
			authorName: "w1",
			authorCodename: "Lin",
			authorRole: "worker",
		});
		expect(doc.length).toBeGreaterThan(DELIVERABLE_MAX_CHARS);
	}

	const overMax = validateDeliverable({ summary: "a".repeat(DELIVERABLE_MAX_CHARS - prefixLen + 1) }, { version: 1 });
	expect(overMax.ok).toBe(false);
	if (!overMax.ok) {
		expect(overMax.error).toContain("8000");
	}

	// <= 1000 chars: inline receipt with no path pointer
	const shortBody = renderDeliverableBody({ summary: "Short fix.", verification: "pnpm unit passed" });
	expect(shortBody.length).toBeLessThanOrEqual(DELIVERABLE_INLINE_MAX_CHARS);
	const inlineReceipt = formatDeliverableReceiptBody({
		fields: { summary: "Short fix.", verification: "pnpm unit passed" },
		body: shortBody,
		version: 1,
		displayPath: ".pi/steward/teams/default/members/w1/deliverables/t-1.v1.md",
	});
	expect(inlineReceipt.inline).toBe(true);
	expect(inlineReceipt.text).toBe(shortBody);
	expect(inlineReceipt.text).not.toContain("Deliverable v1:");

	// > 1000 chars: compact summary + explicit path pointer
	const longFields = {
		summary: "Implemented full cache-preserving refactor across worker and reviewer paths.",
		reworkResponse: "Fixed the symlink escape edge case pointed out in v1 review.",
		changes: "x".repeat(1_200),
		verification: "pnpm check (211/211 test files passed)",
	};
	const longBody = renderDeliverableBody(longFields);
	expect(longBody.length).toBeGreaterThan(DELIVERABLE_INLINE_MAX_CHARS);
	const pointerReceipt = formatDeliverableReceiptBody({
		fields: longFields,
		body: longBody,
		version: 2,
		displayPath: ".pi/steward/teams/default/members/w1/deliverables/t-1.v2.md",
	});
	expect(pointerReceipt.inline).toBe(false);
	expect(pointerReceipt.text).toContain("Summary: Implemented full cache-preserving refactor");
	expect(pointerReceipt.text).toContain("Verification: pnpm check (211/211 test files passed)");
	expect(pointerReceipt.text).toContain("Rework response: Fixed the symlink escape edge case");
	expect(pointerReceipt.text).toContain("Deliverable v2: .pi/steward/teams/default/members/w1/deliverables/t-1.v2.md (read for full details)");
});

it("deliverable: writes immutable v1/v2 versions atomically and round-trips metadata in tasks.json and task-history.jsonl", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-deliverable-"));
	tmpDirs.push(dir);
	const paths = stewardPaths(dir);
	const delDir = memberDeliverablesDir(paths, "w1", 1);

	expect(nextDeliverableVersion(delDir, "t-1")).toBe(1);
	const v1Path = memberDeliverableFile(paths, "w1", "t-1", 1, 1);
	const v1Doc = renderDeliverableDocument(
		{ summary: "Initial pass", verification: "pnpm unit" },
		{
			taskId: "t-1",
			title: "Refactor paths",
			version: 1,
			authorName: "w1",
			authorCodename: "Lin",
			authorRole: "worker",
			worktreeBranch: "steward/t-1",
			worktreePath: join(paths.members, "w1", "worktrees", "t-1"),
		},
	);
	writeDeliverableAtomic(v1Path, v1Doc);
	expect(existsSync(v1Path)).toBe(true);
	expect(readdirSync(delDir).filter((n) => n.endsWith(".tmp"))).toEqual([]);
	expect(nextDeliverableVersion(delDir, "t-1")).toBe(2);

	const v2Path = memberDeliverableFile(paths, "w1", "t-1", 2, 1);
	const v2Doc = renderDeliverableDocument(
		{ summary: "Rework pass", reworkResponse: "Added missing edge test" },
		{
			taskId: "t-1",
			title: "Refactor paths",
			version: 2,
			previousVersion: 1,
			previousPath: v1Path,
			authorName: "w1",
			authorCodename: "Lin",
			authorRole: "worker",
		},
	);
	writeDeliverableAtomic(v2Path, v2Doc);
	expect(listDeliverableVersions(delDir, "t-1")).toEqual([
		{ version: 1, file: v1Path, isFile: true },
		{ version: 2, file: v2Path, isFile: true },
	]);
	expect(nextDeliverableVersion(delDir, "t-1", 1)).toBe(3);

	// A directory squatting on the next version counts as occupied (`isFile: false`) so allocation advances instead of retrying EEXIST forever.
	const squat = memberDeliverableFile(paths, "w1", "t-1", 3, 1);
	mkdirSync(squat, { recursive: true });
	expect(nextDeliverableVersion(delDir, "t-1")).toBe(4);
	expect(listDeliverableVersions(delDir, "t-1").at(-1), "the placeholder occupies v3 but is no file baseline").toEqual({
		version: 3,
		file: squat,
			isFile: false,
	});
	expect(readFileSync(v1Path, "utf8")).toContain("Initial pass");
	expect(readFileSync(v2Path, "utf8")).toContain(`supersedes v1: ${v1Path}`);

	// Round-trip in tasks.json
	const ledger = new Map([
		[
			"t-1",
			{
				taskId: "t-1",
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "Refactor paths",
				state: "pending_review" as const,
				reportPath: v2Path,
				deliverableVersion: 2,
				deliverablePath: v2Path,
				createdAt: 1000,
				generation: 1,
			},
		],
	]);
	writeTaskLedger(paths, ledger);
	const loaded = readTaskLedger(paths).get("t-1");
	expect(loaded?.deliverableVersion).toBe(2);
	expect(loaded?.deliverablePath).toBe(v2Path);

	// Round-trip in task-history.jsonl
	appendTaskHistory(paths, {
		version: 1,
		taskId: "t-1",
		assigner: "boss",
		assignerLabel: "boss",
		target: "w1",
		targetLabel: "Lin",
		department: "",
		text: "Refactor paths",
		outcome: "done",
		createdAt: 1000,
		finishedAt: 2000,
		durationMs: 1000,
		closedBy: "boss",
		closedByLabel: "boss",
		reportPath: v2Path,
		deliverableVersion: 2,
		deliverablePath: v2Path,
	});
	const hist = readTaskHistory(paths).find((h) => h.taskId === "t-1");
	expect(hist?.deliverableVersion).toBe(2);
	expect(hist?.deliverablePath).toBe(v2Path);
});

it("deliverable M13 redaction: masks secrets across validation, document rendering, receipts, and task history", () => {
	const secretKey = "sk-liveSecretToken123456";
	const checked = validateDeliverable(
		{
			summary: `Verified endpoint with Bearer superSecretBearer999`,
			verification: `API_KEY=${secretKey} pnpm unit --token mySecretFlagVal`,
		},
		{ version: 1 },
	);
	expect(checked.ok).toBe(true);
	if (!checked.ok) return;
	expect(checked.body).not.toContain(secretKey);
	expect(checked.body).not.toContain("superSecretBearer999");
	expect(checked.body).not.toContain("mySecretFlagVal");
	expect(checked.body).toContain("[REDACTED]");

	const doc = renderDeliverableDocument(
		{
			summary: "Completed verification",
			verification: `OPENAI_API_KEY=${secretKey} pnpm test`,
		},
		{
			taskId: "t-redact",
			title: `Deploy with TOKEN=${secretKey}`,
			version: 1,
			authorName: "w1",
			authorCodename: "Lin",
			authorRole: "worker",
			planMarkdown: `> Note with Bearer planNoteSecret123\n\nProgress: 1/2\n\n- [x] Run --api-key planStepSecret456\n- [ ] Verify`,
		},
	);
	expect(doc).not.toContain(secretKey);
	expect(doc).not.toContain("planNoteSecret123");
	expect(doc).not.toContain("planStepSecret456");
	expect(doc).toContain("TOKEN=[REDACTED]");
	expect(doc).toContain("OPENAI_API_KEY=[REDACTED]");
	expect(doc).toContain("Bearer [REDACTED]");
	expect(doc).toContain("--api-key=[REDACTED]");

	const receipt = formatDeliverableReceiptBody({
		fields: {
			summary: "Long deliverable",
			verification: `GITHUB_TOKEN=ghp_1234567890abcdef pnpm check`,
			changes: "x".repeat(1_200),
		},
		body: `## Summary\n\nLong deliverable\n\n## Verification\n\nGITHUB_TOKEN=ghp_1234567890abcdef pnpm check\n\n## Changes\n\n${"x".repeat(1_200)}`,
		version: 1,
		displayPath: "members/w1/deliverables/t-redact.v1.md",
	});
	expect(receipt.text).not.toContain("ghp_1234567890abcdef");
	expect(receipt.text).toContain("GITHUB_TOKEN=[REDACTED]");

	// task-history.jsonl redacts title, plan.note, and plan.steps[].title as well
	const dir = mkdtempSync(join(tmpdir(), "steward-history-redact-"));
	tmpDirs.push(dir);
	const paths = stewardPaths(dir);
	appendTaskHistory(paths, {
		version: 1,
		taskId: "t-hist-redact",
		assigner: "boss",
		assignerLabel: "boss",
		target: "w1",
		targetLabel: "Lin",
		department: "",
		title: `KEY=${secretKey}`,
		text: "Task body",
		outcome: "done",
		createdAt: 1000,
		finishedAt: 2000,
		durationMs: 1000,
		closedBy: "boss",
		closedByLabel: "boss",
		plan: {
			note: "Auth header Bearer histPlanNoteSecret789",
			steps: [
				{ title: "Export SECRET_KEY=histStepSecret111", status: "done" },
				{ title: "Run regression suite", status: "done" },
			],
			updatedAt: 1500,
			revision: 1,
		},
	});
	const rawHistory = readFileSync(paths.taskHistory, "utf8");
	expect(rawHistory).not.toContain(secretKey);
	expect(rawHistory).not.toContain("histPlanNoteSecret789");
	expect(rawHistory).not.toContain("histStepSecret111");
	const parsedHistory = readTaskHistory(paths);
	expect(parsedHistory[0]?.title).toBe("KEY=[REDACTED]");
	expect(parsedHistory[0]?.plan?.note).toContain("Bearer [REDACTED]");
	expect(parsedHistory[0]?.plan?.steps[0]?.title).toContain("SECRET_KEY=[REDACTED]");
});

it("deliverable addressable items: validates, redacts, renders ## Items, extracts safely across fenced code & {#id} anchors, and indexes receipts/briefs", () => {
	// Duplicate (case-insensitive), bad ID, and empty body are rejected fail-closed.
	expect(
		validateDeliverable({
			summary: "Review findings",
			items: [
				{ id: "finding-a", body: "First issue" },
				{ id: "Finding-A", body: "Duplicate id" },
			],
		}).ok,
	).toBe(false);
	expect(
		validateDeliverable({
			summary: "Review findings",
			items: [{ id: "bad id!", body: "Invalid id chars" }],
		}).ok,
	).toBe(false);
	expect(
		validateDeliverable({
			summary: "Review findings",
			items: [{ id: "finding-a", body: "   " }],
		}).ok,
	).toBe(false);

	// Valid items render canonically, redact secrets, populate DecisionBrief.items, and survive Markdown round-trip.
	const checked = validateDeliverable({
		summary: "Three independent findings",
		verdict: "fail",
		items: [
			{
				id: "finding-a",
				title: "Lifecycle leak",
				body: "Steps:\n```md\n### [not-a-fragment]\ninside code fence\n```\nRepro with TOKEN=sk-itemSecret999999",
			},
			{
				id: "chapter-3",
				title: "Third chapter notes",
				body: "Concrete domain-agnostic details for chapter 3.",
			},
		],
	});
	expect(checked.ok).toBe(true);
	if (!checked.ok) return;
	expect(checked.body).toContain("## Items");
	expect(checked.body).toContain("### [finding-a] Lifecycle leak");
	expect(checked.body).toContain("### [chapter-3] Third chapter notes");
	expect(checked.body).not.toContain("sk-itemSecret999999");
	expect(checked.body).toContain("TOKEN=[REDACTED]");

	const doc = renderDeliverableDocument(checked.fields, {
		taskId: "t-items",
		version: 1,
		authorName: "r1",
		authorCodename: "Lin",
		authorRole: "reviewer",
	});
	const extracted = extractDeliverableItemsFromMarkdown(doc);
	expect(extracted.map((i) => i.id)).toEqual(["finding-a", "chapter-3"]);
	const fragA = extractDeliverableItemFromMarkdown(doc, "finding-a");
	expect(fragA?.title).toBe("Lifecycle leak");
	expect(fragA?.body).toContain("### [not-a-fragment]");
	expect(fragA?.body).toContain("inside code fence");
	expect(fragA?.body).not.toContain("chapter 3");

	// Also extracts manual `{#id}` anchor headings.
	const manualMd = "## Notes\n\n### Component Auth {#comp-auth}\n\nAuth boundary details.\n\n### Next {#comp-db}\n\nDB pool details.\n";
	expect(extractDeliverableItemFromMarkdown(manualMd, "comp-auth")).toEqual({
		id: "comp-auth",
		title: "Component Auth",
		body: "Auth boundary details.",
	});

	// DecisionBrief and long-body receipt surface compact fragment index.
	const brief = extractDeliverableDecisionBrief(checked.fields);
	expect(brief?.items?.map((i) => ({ id: i.id, title: i.title }))).toEqual([
		{ id: "finding-a", title: "Lifecycle leak" },
		{ id: "chapter-3", title: "Third chapter notes" },
	]);
	const longReceipt = formatDeliverableReceiptBody({
		fields: {
			...checked.fields,
			changes: "x".repeat(1_100),
		},
		body: `${checked.body}\n\n${"x".repeat(1_100)}`,
		version: 1,
		displayPath: "members/r1/deliverables/t-items.v1.md",
	});
	expect(longReceipt.inline).toBe(false);
	expect(longReceipt.text).toContain("Items: #finding-a (Lifecycle leak), #chapter-3 (Third chapter notes)");
});
