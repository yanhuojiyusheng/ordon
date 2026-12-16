import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { loadConfig, patchConfigFile } from "../../src/project/config.js";
import { stewardPaths } from "../../src/project/paths.js";
import { hireMembers, saveTeam } from "../../src/team/team.js";
import { parseSettingCliAssignment } from "../../src/tui/settings.js";
import {
	detectReviewerEscalation,
	detectWorkerDisagreement,
	evaluateAutoReworkEscalation,
	formatAcceptanceCard,
	normalizeTaskAcceptanceLenient,
	normalizeTaskAcceptanceStrict,
	resolveEffectiveAutoRework,
} from "../../src/workflow/acceptance.js";
import { onLinkedReviewSettledForAcceptanceForHost } from "../../src/workflow/acceptance-pipeline.js";
import { parseReviewVerdict, renderDeliverableBody } from "../../src/workflow/deliverable.js";
import { StewardRuntime } from "../../src/workflow/runtime.js";
import type { AssignedTaskRecord, QueuedTask, RuntimeHost } from "../../src/workflow/runtime-types.js";
import { rollbackInsertForHost, type ReviewPreLinkRollback } from "../../src/workflow/tasks/dispatch.js";
import { readTaskLedger, writeTaskLedger } from "../../src/workflow/task-store.js";

const tmpDirs: string[] = [];
const runtimes: StewardRuntime[] = [];

afterEach(async () => {
	while (runtimes.length > 0) {
		const rt = runtimes.pop()!;
		try {
			await rt.stopAndWait();
		} catch {
			// Ignore teardown errors.
		}
	}
	while (tmpDirs.length > 0) {
		const dir = tmpDirs.pop()!;
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {
			// Ignore cleanup errors.
		}
	}
});

function gitIn(dir: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
}

function freshGitRepo(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), `${prefix}-`));
	tmpDirs.push(dir);
	gitIn(dir, "init", "-b", "master");
	gitIn(dir, "config", "user.name", "Test User");
	gitIn(dir, "config", "user.email", "test@example.com");
	mkdirSync(join(dir, "src"), { recursive: true });
	writeFileSync(join(dir, "README.md"), "# Demo\n", "utf8");
	writeFileSync(join(dir, "src", "store.ts"), "export const version = 1;\n", "utf8");
	writeFileSync(join(dir, "src", "other.ts"), "export const other = 1;\n", "utf8");
	gitIn(dir, "add", ".");
	gitIn(dir, "commit", "-m", "init");
	return dir;
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

async function waitUntil(pred: () => boolean, timeoutMs = 10_000, label = "condition"): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (pred()) return;
		await new Promise((r) => setTimeout(r, 25));
	}
	throw new Error(`Timed out waiting for ${label}`);
}

function createHarness(
	dir: string,
	sessionId: string,
	members: Array<{ name: string; codename: string; role: "worker" | "reviewer" }>,
	options: { existingTeam?: boolean } = {},
) {
	const bossMessages: string[] = [];
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId,
		idleCoalesceMs: 0,
		deliverToBoss: (text) => {
			bossMessages.push(text);
			return true;
		},
	});
	runtimes.push(rt);
	if (!options.existingTeam) {
		hireMembers(
			rt.team,
			rt.paths,
			members.map((m) => ({ ...m, department: "" })),
		);
		saveTeam(rt.paths, rt.team);
	}
	rt.reload();

	const turnQueues = new Map<
		string,
		Array<{ prompt: string; gate: ReturnType<typeof deferred<{ status: "done" | "failed"; text: string; error?: string }>> }>
	>();
	const boundDirs = new Map<string, string>();
	const promptsByMember = new Map<string, string[]>();

	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.releaseMemberDir = async () => {};
	rt.pool.setMemberDir = async (name, cwd) => {
		if (cwd) boundDirs.set(name, cwd);
	};
	rt.pool.runTask = async (name, prompt) => {
		const list = promptsByMember.get(name) ?? [];
		list.push(prompt);
		promptsByMember.set(name, list);
		const gate = deferred<{ status: "done" | "failed"; text: string; error?: string }>();
		const q = turnQueues.get(name) ?? [];
		q.push({ prompt, gate });
		turnQueues.set(name, q);
		return await gate.promise;
	};
	rt.start();

	const takeTurn = (name: string) => {
		const q = turnQueues.get(name);
		if (!q || q.length === 0) return undefined;
		return q.shift();
	};
	const hasTurn = (name: string) => (turnQueues.get(name)?.length ?? 0) > 0;

	return { rt, bossMessages, boundDirs, promptsByMember, takeTurn, hasTurn };
}

it("pure autoRework normalization, defaults, escalation guardrails, and card rendering", () => {
	expect(
		normalizeTaskAcceptanceStrict({
			checks: ["echo ok"],
			autoRework: { maxRounds: 3, on: ["check_failed", "changes_required", "gaps_found"] },
		}),
	).toEqual({
		checks: ["echo ok"],
		autoRework: { maxRounds: 3, on: ["check_failed", "changes_required", "gaps_found"] },
	});
	expect(normalizeTaskAcceptanceStrict({ autoRework: false })).toEqual({ autoRework: false });
	expect(normalizeTaskAcceptanceStrict({ autoRework: { maxRounds: 0 } })).toEqual({ autoRework: false });
	expect(() => normalizeTaskAcceptanceStrict({ autoRework: { maxRounds: 6 } })).toThrow(/between 0 and 5/);
	expect(() => normalizeTaskAcceptanceStrict({ autoRework: { maxRounds: 2, on: ["bogus"] } })).toThrow(/must be one of/);
	expect(normalizeTaskAcceptanceLenient({ autoRework: { maxRounds: 9, on: ["changes_required", "bad"] } })).toEqual({
		autoRework: { maxRounds: 5, on: ["changes_required"] },
	});

	// Default ON (2 rounds) when omitted; superior can disable via false or project config 0.
	expect(resolveEffectiveAutoRework(undefined, undefined)).toEqual({
		maxRounds: 2,
		on: ["check_failed", "changes_required"],
	});
	expect(resolveEffectiveAutoRework({ autoRework: false }, undefined)).toEqual({ maxRounds: 0, on: [] });
	expect(
		resolveEffectiveAutoRework(undefined, {
			defaultReview: "optional",
			exemptDocsOnly: true,
			exemptMaxLines: 20,
			exemptMaxFiles: 2,
			defaultAutoReworkMaxRounds: 0,
		}),
	).toEqual({ maxRounds: 0, on: [] });

	// Reviewer Escalate: parses as changes_required (blocking merge) AND triggers immediate escalation.
	expect(parseReviewVerdict("Escalate: architecture decision required on shared lock")).toBe("changes_required");
	expect(detectReviewerEscalation("Escalate: needs architecture decision")).toBe("explicit Escalate marker");
	expect(detectReviewerEscalation("Changes Required: this needs an architecture decision before editing")).toBe(
		"architecture decision",
	);
	expect(detectReviewerEscalation("Changes Required: fixing this requires scope change outside module")).toBe(
		"scope or requirement change",
	);
	expect(detectReviewerEscalation("Changes Required: cross-department dependency on billing")).toBe(
		"cross-department dependency",
	);
	expect(detectReviewerEscalation("Changes Required: missing null check on line 42")).toBeUndefined();
	expect(detectWorkerDisagreement("I disagree with the reviewer; this needs boss decision.")).toBe(true);
	expect(detectWorkerDisagreement("Added the null check and regression test.")).toBe(false);

	const policy = { maxRounds: 2, on: ["check_failed", "changes_required"] as Array<"check_failed" | "changes_required"> };
	expect(
		evaluateAutoReworkEscalation({
			trigger: "changes_required",
			policy,
			usedRounds: 0,
			reviewText: "Changes Required: handle empty input on line 12",
		}),
	).toEqual({ allow: true });
	expect(
		evaluateAutoReworkEscalation({
			trigger: "changes_required",
			policy,
			usedRounds: 2,
			reviewText: "Changes Required: still broken",
		}),
	).toEqual({ allow: false, reason: "auto-rework limit reached (2/2)" });
	expect(
		evaluateAutoReworkEscalation({
			trigger: "check_failed",
			policy,
			usedRounds: 0,
			outOfScopeFiles: ["src/other.ts"],
		}),
	).toEqual({ allow: false, reason: "out-of-scope edits outside writeScope (src/other.ts)" });
	expect(
		evaluateAutoReworkEscalation({
			trigger: "check_failed",
			policy,
			usedRounds: 1,
			currentSignature: "check_failed:tsc:TS2322",
			lastSignature: "check_failed:tsc:TS2322",
		}),
	).toEqual({ allow: false, reason: "repeated identical failure across consecutive auto-rework rounds" });
	expect(
		evaluateAutoReworkEscalation({
			trigger: "check_failed",
			policy,
			usedRounds: 1,
			currentSignature: "check_failed:tsc:TS2322",
			lastSignature: "check_failed:tsc:TS1005",
			workerReworkResponse: "I disagree: fixing this requires an architecture decision and a scope change.",
		}),
	).toEqual({ allow: false, reason: "disagreement or escalation flagged between worker and reviewer" });
	expect(
		evaluateAutoReworkEscalation({
			trigger: "check_failed",
			policy,
			usedRounds: 1,
			currentSignature: "check_failed:tsc:TS2322",
			lastSignature: "check_failed:tsc:TS1005",
		}),
	).toEqual({ allow: true });

	const resolvedCard = formatAcceptanceCard({
		taskId: "t-ar-1",
		target: "hai",
		targetLabel: "Hai",
		version: 2,
		hasWorktree: true,
		state: {
			forVersion: 2,
			stage: "ready",
			checks: [],
			reviewDecision: "required",
			reviewer: "yu",
			autoReworkCount: 1,
			startedAt: 1,
			updatedAt: 2,
		},
		driftText: "none",
		reviewerLabel: "Yu",
	});
	expect(resolvedCard).toContain("Auto-rework");
	expect(resolvedCard).toContain("1 round resolved");

	const escalatedCard = formatAcceptanceCard({
		taskId: "t-ar-2",
		target: "hai",
		targetLabel: "Hai",
		version: 2,
		hasWorktree: true,
		state: {
			forVersion: 2,
			stage: "blocked",
			checks: [],
			reviewDecision: "required",
			reviewer: "yu",
			autoReworkCount: 2,
			autoReworkEscalationReason: "auto-rework limit reached (2/2)",
			blockReason: "changes_required by Yu: still missing check",
			startedAt: 1,
			updatedAt: 2,
		},
		driftText: "none",
		reviewerLabel: "Yu",
	});
	expect(escalatedCard).toContain("Auto-rework");
	expect(escalatedCard).toContain("2 rounds attempted");
	expect(escalatedCard).toContain("Escalated");
	expect(escalatedCard).toContain("auto-rework limit reached (2/2)");
});

it("config and settings CLI persist acceptance.defaultAutoReworkMaxRounds (default 2)", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-ar-cfg-"));
	tmpDirs.push(dir);
	const prevGlobal = process.env.PI_STEWARD_GLOBAL_CONFIG;
	process.env.PI_STEWARD_GLOBAL_CONFIG = "none";
	try {
		const paths = stewardPaths(dir);
		expect(loadConfig(paths).acceptance.defaultAutoReworkMaxRounds).toBe(2);

		const offRes = parseSettingCliAssignment("acceptance.defaultAutoReworkMaxRounds", "off");
		expect(offRes.ok).toBe(true);
		if (offRes.ok) patchConfigFile(paths.config, offRes.patch);
		expect(loadConfig(paths).acceptance.defaultAutoReworkMaxRounds).toBe(0);

		const threeRes = parseSettingCliAssignment("acceptance.defaultAutoReworkMaxRounds", "3");
		expect(threeRes.ok).toBe(true);
		if (threeRes.ok) patchConfigFile(paths.config, threeRes.patch);
		expect(loadConfig(paths).acceptance.defaultAutoReworkMaxRounds).toBe(3);

		expect(parseSettingCliAssignment("acceptance.defaultAutoReworkMaxRounds", "6").ok).toBe(false);
	} finally {
		if (prevGlobal === undefined) delete process.env.PI_STEWARD_GLOBAL_CONFIG;
		else process.env.PI_STEWARD_GLOBAL_CONFIG = prevGlobal;
	}
});

it("E2E review auto-rework loop: changes_required reworks worker without waking Boss, re-dispatches same reviewer, and wakes Boss once on approval", async () => {
	const dir = freshGitRepo("steward-ar-review");
	const { rt, bossMessages, boundDirs, promptsByMember, takeTurn, hasTurn } = createHarness(dir, "boss-ar-review", [
		{ name: "hai", codename: "Hai", role: "worker" },
		{ name: "yu", codename: "Yu", role: "reviewer" },
		{ name: "lin", codename: "Lin", role: "reviewer" },
	]);

	// Note: autoRework omitted -> defaults to ON (2 rounds)!
	const task = await rt.createTask("hai", "Implement store version 2", undefined, undefined, {
		isolate: true,
		acceptance: {
			checks: ["node -e 'const fs=require(\"fs\"); if (!fs.readFileSync(\"src/store.ts\",\"utf8\").includes(\"version = 2\")) process.exit(1)'"],
			review: "required",
			reviewer: "yu",
		},
	});

	// Round 1: Worker delivers v1 with version = 2 (check passes), reviewer yu requests changes.
	await waitUntil(() => hasTurn("hai"), 5_000, "hai v1 turn");
	const haiTurn1 = takeTurn("hai")!;
	const wtDir = boundDirs.get("hai")!;
	writeFileSync(join(wtDir, "src", "store.ts"), "export const version = 2;\n", "utf8");
	await rt.handleMemberRpc("hai", {
		kind: "deliver",
		requestId: "ar-del-v1",
		generation: 1,
		taskId: task.taskId,
		fields: { summary: "Updated version to 2" },
		body: renderDeliverableBody({ summary: "Updated version to 2" }),
	});
	haiTurn1.gate.resolve({ status: "done", text: "done v1" });

	await waitUntil(() => hasTurn("yu"), 8_000, "yu review v1");
	const yuTurn1 = takeTurn("yu")!;
	const review1Id = readTaskLedger(rt.paths).get(task.taskId)!.acceptanceState!.reviewTaskId!;
	const rev1Fields = {
		summary: "Changes Required: export versionLabel constant in src/store.ts",
		risks: "P1: src/store.ts:1 missing versionLabel export expected by callers.",
	};
	await rt.handleMemberRpc("yu", {
		kind: "deliver",
		requestId: "ar-rev-v1",
		generation: 1,
		taskId: review1Id,
		fields: rev1Fields,
		body: renderDeliverableBody(rev1Fields),
	});
	yuTurn1.gate.resolve({ status: "done", text: "changes required" });

	// Worker must automatically receive rework turn WITHOUT waking Boss!
	await waitUntil(() => hasTurn("hai"), 8_000, "hai auto-rework turn");
	expect(bossMessages).toEqual([]);
	const haiTurn2 = takeTurn("hai")!;
	const reworkText1 = readTaskLedger(rt.paths).get(task.taskId)?.lastReworkText ?? "";
	expect(reworkText1).toContain("[Auto-rework 1/2");
	expect(reworkText1).toContain("versionLabel");

	// Worker fixes the review finding and delivers v2 with reworkResponse.
	writeFileSync(join(wtDir, "src", "store.ts"), 'export const version = 2;\nexport const versionLabel = "v2";\n', "utf8");
	const v2Fields = {
		summary: "Added versionLabel export",
		reworkResponse: "Exported versionLabel in src/store.ts as requested by Yu.",
	};
	const delV2Res = await rt.handleMemberRpc("hai", {
		kind: "deliver",
		requestId: "ar-del-v2",
		generation: 1,
		taskId: task.taskId,
		expectedVersion: 2,
		fields: v2Fields,
		body: renderDeliverableBody(v2Fields),
	});
	expect(delV2Res.ok).toBe(true);
	haiTurn2.gate.resolve({ status: "done", text: "done v2" });

	// Reviewer yu is automatically re-dispatched for v2 with re-review context!
	await waitUntil(
		() => hasTurn("yu"),
		8_000,
		`yu re-review v2 (state=${JSON.stringify(readTaskLedger(rt.paths).get(task.taskId)?.acceptanceState)} boss=${JSON.stringify(bossMessages)})`,
	);
	const yuTurn2 = takeTurn("yu")!;
	const review2Id = readTaskLedger(rt.paths).get(task.taskId)!.acceptanceState!.reviewTaskId!;
	expect(readTaskLedger(rt.paths).get(review2Id)?.text ?? "").toContain("automated rework round 1");
	expect(promptsByMember.get("lin") ?? []).toEqual([]);
	const rev2Fields = { summary: "Accepted: versionLabel added and verified." };
	await rt.handleMemberRpc("yu", {
		kind: "deliver",
		requestId: "ar-rev-v2",
		generation: 1,
		taskId: review2Id,
		fields: rev2Fields,
		body: renderDeliverableBody(rev2Fields),
	});
	yuTurn2.gate.resolve({ status: "done", text: "accepted" });

	// Boss wakes ONCE with a single crisp [ACCEPT] card showing Auto-rework resolved!
	await waitUntil(() => bossMessages.some((m) => m.includes("[ACCEPT]")), 8_000, "final [ACCEPT]");
	expect(bossMessages).toHaveLength(1);
	expect(bossMessages[0]).toContain("[ACCEPT]");
	expect(bossMessages[0]).toContain("Auto-rework");
	expect(bossMessages[0]).toContain("1 round resolved");
	expect(bossMessages[0]).toContain("approved by Yu");
	expect(bossMessages[0]).toContain("Ready to merge");
});

it("E2E acceptance restart: a review rejection reserved for auto-rework redispatches the worker instead of re-reviewing the rejected version", async () => {
	const dir = freshGitRepo("steward-ar-restart");
	const sessionId = "boss-ar-restart";
	const { rt, boundDirs, takeTurn, hasTurn } = createHarness(dir, sessionId, [
		{ name: "hai", codename: "Hai", role: "worker" },
		{ name: "yu", codename: "Yu", role: "reviewer" },
		{ name: "lin", codename: "Lin", role: "reviewer" },
	]);

	// v1 is delivered review-exempt so no review is in flight; we then seed the exact crash window of an auto-rework reserved
	// by a rejected linked review (review row already auto-closed, subject stage still `verifying` with the reserved round).
	const task = await rt.createTask("hai", "Implement store version 2", undefined, undefined, {
		isolate: true,
		acceptance: { checks: ["node -e \"process.exit(0)\""], review: "none" },
	});
	await waitUntil(() => hasTurn("hai"), 5_000, "hai v1 turn");
	const haiTurn1 = takeTurn("hai")!;
	const wtDir = boundDirs.get("hai")!;
	writeFileSync(join(wtDir, "src", "store.ts"), "export const version = 2;\n", "utf8");
	await rt.handleMemberRpc("hai", {
		kind: "deliver",
		requestId: "rst-del-v1",
		generation: 1,
		taskId: task.taskId,
		fields: { summary: "Updated version to 2" },
		body: renderDeliverableBody({ summary: "Updated version to 2" }),
	});
	haiTurn1.gate.resolve({ status: "done", text: "done v1" });
	await waitUntil(
		() => readTaskLedger(rt.paths).get(task.taskId)?.acceptanceState?.stage === "ready",
		8_000,
		"v1 acceptance ready",
	);
	await rt.stopAndWait();

	const crashedAt = Date.now();
	const ledger = readTaskLedger(rt.paths);
	const subject = ledger.get(task.taskId)!;
	const reviewSummary = "Changes Required: export versionLabel constant in src/store.ts";
	const rejectedReviewTaskId = "t-review-crashed-before-rework";
	subject.acceptance = { review: "required", reviewer: "yu" };
	subject.reviewVerdict = {
		status: "changes_required",
		reviewer: "yu",
		reviewerLabel: "Yu",
		reviewTaskId: rejectedReviewTaskId,
		forVersion: 1,
		summary: reviewSummary,
		reportPath: `members/reviewer-yu/deliverables/${rejectedReviewTaskId}.v1.md`,
		at: crashedAt,
	};
	subject.autoRework = {
		count: 1,
		lastSignature: `changes_required:yu:${reviewSummary.replace(/\s+/g, " ").trim().toLowerCase()}`,
		preferredReviewer: "yu",
	};
	subject.acceptanceState = {
		...subject.acceptanceState!,
		stage: "verifying",
		reviewDecision: "required",
		reviewTaskId: rejectedReviewTaskId,
		reviewer: "yu",
		autoReworkCount: 1,
		updatedAt: crashedAt,
	};
	writeTaskLedger(rt.paths, ledger);

	// A restarted runtime must resume the reserved auto-rework for the same round, never dispatch a fresh review of v1.
	const restarted = createHarness(dir, sessionId, [], { existingTeam: true });
	await waitUntil(() => restarted.hasTurn("hai"), 8_000, "restarted hai auto-rework turn");
	const afterRecovery = readTaskLedger(restarted.rt.paths);
	expect([...afterRecovery.values()].filter((r) => r.reviewOf === task.taskId)).toEqual([]);
	expect(restarted.hasTurn("yu")).toBe(false);
	expect(restarted.hasTurn("lin")).toBe(false);
	expect(restarted.bossMessages).toEqual([]);
	const recovered = afterRecovery.get(task.taskId)!;
	expect(recovered.state).toBe("active");
	expect(recovered.autoRework?.count).toBe(1);
	expect(recovered.lastReworkText ?? "").toContain("[Auto-rework 1/2");
	expect(recovered.lastReworkText ?? "").toContain("versionLabel");

	// The resumed round continues like the live path: v2 goes back to the reviewer and can be accepted.
	const haiTurn2 = restarted.takeTurn("hai")!;
	writeFileSync(
		join(restarted.boundDirs.get("hai")!, "src", "store.ts"),
		'export const version = 2;\nexport const versionLabel = "v2";\n',
		"utf8",
	);
	const v2Fields = { summary: "Added versionLabel export", reworkResponse: "Exported versionLabel in src/store.ts." };
	const delV2 = await restarted.rt.handleMemberRpc("hai", {
		kind: "deliver",
		requestId: "rst-del-v2",
		generation: 1,
		taskId: task.taskId,
		expectedVersion: 2,
		fields: v2Fields,
		body: renderDeliverableBody(v2Fields),
	});
	expect(delV2.ok, delV2.text).toBe(true);
	haiTurn2.gate.resolve({ status: "done", text: "done v2" });
	await waitUntil(() => restarted.hasTurn("yu"), 8_000, "yu re-review v2 after recovery");
	const yuTurn = restarted.takeTurn("yu")!;
	const reviewId = readTaskLedger(restarted.rt.paths).get(task.taskId)!.acceptanceState!.reviewTaskId!;
	expect(reviewId).not.toBe(rejectedReviewTaskId);
	expect(readTaskLedger(restarted.rt.paths).get(reviewId)?.text ?? "").toContain("automated rework round 1");
	await restarted.rt.handleMemberRpc("yu", {
		kind: "deliver",
		requestId: "rst-rev-v2",
		generation: 1,
		taskId: reviewId,
		fields: { summary: "Accepted: versionLabel added and verified." },
		body: renderDeliverableBody({ summary: "Accepted: versionLabel added and verified." }),
	});
	yuTurn.gate.resolve({ status: "done", text: "accepted" });
	await waitUntil(
		() => restarted.bossMessages.some((m) => m.includes("[ACCEPT]")),
		8_000,
		"final [ACCEPT] after recovery",
	);
});

it("E2E acceptance restart: a check_failed rework after a manual rework writes an explicit reservation marker and recovers without double-counting", async () => {
	const dir = freshGitRepo("steward-ar-check-restart");
	const sessionId = "boss-ar-check-restart";
	const checkCmd =
		"node -e 'const fs=require(\"fs\"); if (!fs.readFileSync(\"src/store.ts\",\"utf8\").includes(\"version = 2\")) { console.error(\"ERR_VERSION_MISMATCH\"); process.exit(1); }'";
	const { rt, boundDirs, takeTurn, hasTurn } = createHarness(dir, sessionId, [{ name: "hai", codename: "Hai", role: "worker" }]);

	const task = await rt.createTask("hai", "Set version to 2", undefined, undefined, {
		isolate: true,
		acceptance: { checks: [checkCmd], review: "none", autoRework: { maxRounds: 2, on: ["check_failed"] } },
	});
	await waitUntil(() => hasTurn("hai"), 5_000, "hai v1 turn");
	const haiTurn1 = takeTurn("hai")!;
	writeFileSync(join(boundDirs.get("hai")!, "src", "store.ts"), "export const version = 2;\n", "utf8");
	await rt.handleMemberRpc("hai", {
		kind: "deliver",
		requestId: "chk-rst-v1",
		generation: 1,
		taskId: task.taskId,
		fields: { summary: "Updated version to 2" },
		body: renderDeliverableBody({ summary: "Updated version to 2" }),
	});
	haiTurn1.gate.resolve({ status: "done", text: "done v1" });
	await waitUntil(
		() => readTaskLedger(rt.paths).get(task.taskId)?.acceptanceState?.stage === "ready",
		8_000,
		"v1 acceptance ready",
	);

	// First rework is manual: reworkCount becomes 1 while autoRework is cleared, so the first auto reservation has equal counters.
	const manual = await rt.reworkTask("boss", task.taskId, "Manual polish before acceptance");
	expect(manual.ok, manual.message).toBe(true);
	await waitUntil(() => hasTurn("hai"), 5_000, "hai manual rework turn");
	const haiTurn2 = takeTurn("hai")!;
	writeFileSync(join(boundDirs.get("hai")!, "src", "store.ts"), "export const version = 99;\n", "utf8");
	// Freeze at the exact crash window: the check runner persists the failed check + reservation, then its awaited dispatch never lands.
	const internals = rt as unknown as { tasks: { reworkTask: () => Promise<unknown> } };
	internals.tasks.reworkTask = () => new Promise(() => {});
	const v2Fields = { summary: "Manual rework v2", reworkResponse: "Applied manual polish." };
	const delV2 = await rt.handleMemberRpc("hai", {
		kind: "deliver",
		requestId: "chk-rst-v2",
		generation: 1,
		taskId: task.taskId,
		expectedVersion: 2,
		fields: v2Fields,
		body: renderDeliverableBody(v2Fields),
	});
	expect(delV2.ok, delV2.text).toBe(true);
	haiTurn2.gate.resolve({ status: "done", text: "done v2" });
	await waitUntil(() => {
		const st = readTaskLedger(rt.paths).get(task.taskId)?.acceptanceState;
		return (
			st?.stage === "verifying" &&
			st.pendingAutoRework?.trigger === "check_failed" &&
			st.pendingAutoRework.round === 1 &&
			st.checks.some((c) => !c.ok)
		);
	}, 8_000, "reserved check auto-rework marker");
	const reserved = readTaskLedger(rt.paths).get(task.taskId)!;
	expect(reserved.reworkCount, "only the manual rework has been delivered").toBe(1);
	expect(reserved.autoRework?.count, "the first auto round equals the total rework count after a manual rework").toBe(1);
	expect(reserved.acceptanceState?.autoReworkCount).toBe(1);
	expect(reserved.acceptanceState?.pendingAutoRework, "the reservation is persisted as an explicit per-version marker").toEqual({
		trigger: "check_failed",
		round: 1,
	});
	await rt.stopAndWait();

	const restarted = createHarness(dir, sessionId, [], { existingTeam: true });
	await waitUntil(() => restarted.hasTurn("hai"), 8_000, "restarted hai check auto-rework turn");
	const recovered = readTaskLedger(restarted.rt.paths).get(task.taskId)!;
	expect(restarted.bossMessages).toEqual([]);
	expect(recovered.state).toBe("active");
	expect(recovered.autoRework?.count, "recovery must reuse the reserved round instead of counting it again").toBe(1);
	expect(recovered.reworkCount, "rework_task must advance reworkCount exactly once more").toBe(2);
	expect(recovered.acceptanceState).toBeUndefined();
	expect(recovered.lastReworkText ?? "").toContain("[Auto-rework 1/2");
	expect(recovered.lastReworkText ?? "").toContain("ERR_VERSION_MISMATCH");
});

it("E2E acceptance restart: a previous auto-reworked version with an unreserved current failure stays blocked", async () => {
	const dir = freshGitRepo("steward-ar-check-unreserved");
	const sessionId = "boss-ar-check-unreserved";
	const checkCmd =
		"node -e 'const fs=require(\"fs\"); if (!fs.readFileSync(\"src/store.ts\",\"utf8\").includes(\"version = 2\")) { console.error(\"ERR_RESERVATION_MISSING\"); process.exit(1); }'";
	const { rt, boundDirs, takeTurn, hasTurn } = createHarness(dir, sessionId, [{ name: "hai", codename: "Hai", role: "worker" }]);

	const task = await rt.createTask("hai", "Set version to 2", undefined, undefined, {
		isolate: true,
		acceptance: { checks: [checkCmd], review: "none", autoRework: { maxRounds: 2, on: ["check_failed"] } },
	});
	await waitUntil(() => hasTurn("hai"), 5_000, "hai v1 turn");
	const haiTurn1 = takeTurn("hai")!;
	writeFileSync(join(boundDirs.get("hai")!, "src", "store.ts"), "export const version = 99;\n", "utf8");
	await rt.handleMemberRpc("hai", {
		kind: "deliver",
		requestId: "chk-unres-v1",
		generation: 1,
		taskId: task.taskId,
		fields: { summary: "Attempt 1" },
		body: renderDeliverableBody({ summary: "Attempt 1" }),
	});
	haiTurn1.gate.resolve({ status: "done", text: "done v1" });
	await waitUntil(() => hasTurn("hai"), 8_000, "hai auto-rework round 1");
	const haiTurn2 = takeTurn("hai")!;
	const beforeV2 = readTaskLedger(rt.paths).get(task.taskId)!;
	expect(beforeV2.autoRework?.count).toBe(1);
	expect(beforeV2.reworkCount).toBe(1);

	// Freeze after the next failed check is persisted but before the (non-reserved) escalation decision runs.
	const internals = rt as unknown as {
		acceptanceRunner: { runChecks: (options: unknown) => Promise<unknown> };
	};
	const originalRunChecks = internals.acceptanceRunner.runChecks.bind(internals.acceptanceRunner);
	internals.acceptanceRunner.runChecks = async (options) => {
		await originalRunChecks(options);
		return new Promise(() => {});
	};
	writeFileSync(join(boundDirs.get("hai")!, "src", "store.ts"), "export const version = 99;\n", "utf8");
	const v2Fields = { summary: "Attempt 2", reworkResponse: "Retried without fixing the version." };
	const delV2 = await rt.handleMemberRpc("hai", {
		kind: "deliver",
		requestId: "chk-unres-v2",
		generation: 1,
		taskId: task.taskId,
		expectedVersion: 2,
		fields: v2Fields,
		body: renderDeliverableBody(v2Fields),
	});
	expect(delV2.ok, delV2.text).toBe(true);
	haiTurn2.gate.resolve({ status: "done", text: "done v2" });
	await waitUntil(() => {
		const st = readTaskLedger(rt.paths).get(task.taskId)?.acceptanceState;
		return st?.stage === "verifying" && st.checks.some((c) => !c.ok);
	}, 8_000, "persisted unreserved failed check");
	const unreserved = readTaskLedger(rt.paths).get(task.taskId)!;
	expect(unreserved.acceptanceState?.pendingAutoRework, "no round was reserved for this failed check").toBeUndefined();
	expect(unreserved.acceptanceState?.autoReworkCount, "the previous version's auto round is still recorded").toBe(1);
	expect(unreserved.reworkCount).toBe(1);
	await rt.stopAndWait();

	const restarted = createHarness(dir, sessionId, [], { existingTeam: true });
	await waitUntil(
		() => restarted.bossMessages.some((m) => m.includes("[ACCEPT BLOCKED]") && m.includes(task.taskId)),
		8_000,
		"unreserved failed check blocked card",
	);
	const recovered = readTaskLedger(restarted.rt.paths).get(task.taskId)!;
	expect(recovered.state).toBe("pending_review");
	expect(recovered.acceptanceState?.stage).toBe("blocked");
	expect(recovered.acceptanceState?.blockReason ?? "").toContain("check failed:");
	expect(recovered.acceptanceState?.pendingAutoRework).toBeUndefined();
	expect(recovered.autoRework?.count, "blocking must not consume another auto round").toBe(1);
	expect(recovered.reworkCount).toBe(1);
	expect(restarted.hasTurn("hai"), "an unreserved failed check must not dispatch auto-rework").toBe(false);
});

it("E2E check_failed auto-rework resolves on fix and early-stops on repeated identical failure", async () => {
	const dir = freshGitRepo("steward-ar-check");
	const { rt, bossMessages, boundDirs, takeTurn, hasTurn } = createHarness(dir, "boss-ar-check", [
		{ name: "hai", codename: "Hai", role: "worker" },
		{ name: "mu", codename: "Mu", role: "worker" },
	]);

	// 1. Happy check_failed recovery: v1 fails check -> auto-rework -> v2 fixes -> [ACCEPT]
	const tRecover = await rt.createTask("hai", "Set version to 2", undefined, undefined, {
		isolate: true,
		acceptance: {
			checks: ["node -e 'const fs=require(\"fs\"); if (!fs.readFileSync(\"src/store.ts\",\"utf8\").includes(\"version = 2\")) { console.error(\"ERR_VERSION_MISMATCH\"); process.exit(1); }'"],
			review: "none",
		},
	});
	await waitUntil(() => hasTurn("hai"), 5_000, "hai v1");
	const haiT1 = takeTurn("hai")!;
	const haiWt = boundDirs.get("hai")!;
	writeFileSync(join(haiWt, "src", "store.ts"), "export const version = 99;\n", "utf8");
	await rt.handleMemberRpc("hai", {
		kind: "deliver",
		requestId: "chk-v1",
		generation: 1,
		taskId: tRecover.taskId,
		fields: { summary: "Attempt 1" },
		body: renderDeliverableBody({ summary: "Attempt 1" }),
	});
	haiT1.gate.resolve({ status: "done", text: "done" });

	await waitUntil(() => hasTurn("hai"), 8_000, "hai auto-rework on check failure");
	expect(bossMessages).toEqual([]);
	const haiT2 = takeTurn("hai")!;
	const chkReworkText = readTaskLedger(rt.paths).get(tRecover.taskId)?.lastReworkText ?? "";
	expect(chkReworkText).toContain("[Auto-rework 1/2");
	expect(chkReworkText).toContain("ERR_VERSION_MISMATCH");

	writeFileSync(join(haiWt, "src", "store.ts"), "export const version = 2;\n", "utf8");
	const fixFields = { summary: "Fixed version to 2", reworkResponse: "Updated version constant to 2." };
	await rt.handleMemberRpc("hai", {
		kind: "deliver",
		requestId: "chk-v2",
		generation: 1,
		taskId: tRecover.taskId,
		expectedVersion: 2,
		fields: fixFields,
		body: renderDeliverableBody(fixFields),
	});
	haiT2.gate.resolve({ status: "done", text: "fixed" });

	await waitUntil(() => bossMessages.some((m) => m.includes(tRecover.taskId)), 8_000, "tRecover [ACCEPT]");
	expect(bossMessages.find((m) => m.includes(tRecover.taskId))).toContain("1 round resolved");

	// 2. Duplicate failure early-stop: v1 fails with ERR_STUCK -> auto-rework 1/3 -> v2 fails identically -> immediate [ACCEPT BLOCKED]!
	const tStuck = await rt.createTask("mu", "Stuck check task", undefined, undefined, {
		isolate: true,
		acceptance: {
			checks: ["node -e 'console.error(\"ERR_STUCK_IDENTICAL\"); process.exit(1)'"],
			review: "none",
			autoRework: { maxRounds: 3, on: ["check_failed"] },
		},
	});
	await waitUntil(() => hasTurn("mu"), 5_000, "mu v1");
	const muT1 = takeTurn("mu")!;
	await rt.handleMemberRpc("mu", {
		kind: "deliver",
		requestId: "stuck-v1",
		generation: 1,
		taskId: tStuck.taskId,
		fields: { summary: "Attempt 1" },
		body: renderDeliverableBody({ summary: "Attempt 1" }),
	});
	muT1.gate.resolve({ status: "done", text: "done" });

	await waitUntil(() => hasTurn("mu"), 8_000, "mu auto-rework 1");
	const muT2 = takeTurn("mu")!;
	const stuckV2 = { summary: "Attempt 2", reworkResponse: "Retried without changing failing assertion." };
	await rt.handleMemberRpc("mu", {
		kind: "deliver",
		requestId: "stuck-v2",
		generation: 1,
		taskId: tStuck.taskId,
		expectedVersion: 2,
		fields: stuckV2,
		body: renderDeliverableBody(stuckV2),
	});
	muT2.gate.resolve({ status: "done", text: "done" });

	await waitUntil(() => bossMessages.some((m) => m.includes("[ACCEPT BLOCKED]") && m.includes(tStuck.taskId)), 8_000, "stuck blocked");
	const blocked = bossMessages.find((m) => m.includes("[ACCEPT BLOCKED]") && m.includes(tStuck.taskId))!;
	expect(blocked).toContain("repeated identical failure");
	expect(hasTurn("mu")).toBe(false);
});

it("E2E guardrails escalate immediately on reviewer Escalate:, worker disagreement, and out-of-scope writeScope edits", async () => {
	const dir = freshGitRepo("steward-ar-guardrails");
	const { rt, bossMessages, boundDirs, takeTurn, hasTurn } = createHarness(dir, "boss-ar-guardrails", [
		{ name: "hai", codename: "Hai", role: "worker" },
		{ name: "mu", codename: "Mu", role: "worker" },
		{ name: "yu", codename: "Yu", role: "reviewer" },
	]);

	// Guardrail 1: Reviewer leads with `Escalate:` -> immediate [ACCEPT BLOCKED], zero auto-rework!
	const tEsc = await rt.createTask("hai", "Implement feature needing arch call", undefined, undefined, {
		isolate: true,
		acceptance: { review: "required", reviewer: "yu", autoRework: { maxRounds: 2 } },
	});
	await waitUntil(() => hasTurn("hai"), 5_000, "hai start");
	const haiT1 = takeTurn("hai")!;
	writeFileSync(join(boundDirs.get("hai")!, "src", "store.ts"), "export const version = 3;\n", "utf8");
	await rt.handleMemberRpc("hai", {
		kind: "deliver",
		requestId: "esc-v1",
		generation: 1,
		taskId: tEsc.taskId,
		fields: { summary: "Version 3" },
		body: renderDeliverableBody({ summary: "Version 3" }),
	});
	haiT1.gate.resolve({ status: "done", text: "done" });

	await waitUntil(() => hasTurn("yu"), 8_000, "yu review esc");
	const yuT1 = takeTurn("yu")!;
	const revEscId = readTaskLedger(rt.paths).get(tEsc.taskId)!.acceptanceState!.reviewTaskId!;
	const escFields = { summary: "Escalate: architecture decision required before merging v3 schema" };
	await rt.handleMemberRpc("yu", {
		kind: "deliver",
		requestId: "esc-rev-1",
		generation: 1,
		taskId: revEscId,
		fields: escFields,
		body: renderDeliverableBody(escFields),
	});
	yuT1.gate.resolve({ status: "done", text: "escalate" });

	await waitUntil(() => bossMessages.some((m) => m.includes("[ACCEPT BLOCKED]") && m.includes(tEsc.taskId)), 8_000, "esc blocked");
	const escCard = bossMessages.find((m) => m.includes("[ACCEPT BLOCKED]") && m.includes(tEsc.taskId))!;
	expect(escCard).toContain("Escalated");
	expect(escCard).toContain("explicit Escalate marker");
	expect(hasTurn("hai")).toBe(false);

	// Guardrail 2: Worker disagreement in v2 reworkResponse + subsequent review rejection -> immediate [ACCEPT BLOCKED] even with budget left!
	const tDisagree = await rt.createTask("mu", "Feature with disagreement", undefined, undefined, {
		isolate: true,
		acceptance: {
			review: "required",
			reviewer: "yu",
			autoRework: { maxRounds: 3, on: ["changes_required"] },
		},
	});
	await waitUntil(() => hasTurn("mu"), 5_000, "mu start");
	const muT1 = takeTurn("mu")!;
	writeFileSync(join(boundDirs.get("mu")!, "src", "store.ts"), "export const version = 4;\n", "utf8");
	await rt.handleMemberRpc("mu", {
		kind: "deliver",
		requestId: "dis-v1",
		generation: 1,
		taskId: tDisagree.taskId,
		fields: { summary: "Version 4" },
		body: renderDeliverableBody({ summary: "Version 4" }),
	});
	muT1.gate.resolve({ status: "done", text: "done" });

	await waitUntil(() => hasTurn("yu"), 8_000, "yu review dis v1");
	const yuDis1 = takeTurn("yu")!;
	const revDis1Id = readTaskLedger(rt.paths).get(tDisagree.taskId)!.acceptanceState!.reviewTaskId!;
	await rt.handleMemberRpc("yu", {
		kind: "deliver",
		requestId: "dis-rev-1",
		generation: 1,
		taskId: revDis1Id,
		fields: { summary: "Changes Required: rename version to schemaVersion" },
		body: renderDeliverableBody({ summary: "Changes Required: rename version to schemaVersion" }),
	});
	yuDis1.gate.resolve({ status: "done", text: "changes required" });

	await waitUntil(() => hasTurn("mu"), 8_000, "mu auto-rework 1");
	const muT2 = takeTurn("mu")!;
	const disV2Fields = {
		summary: "Kept version export name",
		reworkResponse: "I disagree: renaming version to schemaVersion is a breaking scope change and needs boss decision.",
	};
	await rt.handleMemberRpc("mu", {
		kind: "deliver",
		requestId: "dis-v2",
		generation: 1,
		taskId: tDisagree.taskId,
		expectedVersion: 2,
		fields: disV2Fields,
		body: renderDeliverableBody(disV2Fields),
	});
	muT2.gate.resolve({ status: "done", text: "done v2" });

	await waitUntil(() => hasTurn("yu"), 8_000, "yu review dis v2");
	const yuDis2 = takeTurn("yu")!;
	const revDis2Id = readTaskLedger(rt.paths).get(tDisagree.taskId)!.acceptanceState!.reviewTaskId!;
	await rt.handleMemberRpc("yu", {
		kind: "deliver",
		requestId: "dis-rev-2",
		generation: 1,
		taskId: revDis2Id,
		fields: { summary: "Changes Required: still using version instead of schemaVersion" },
		body: renderDeliverableBody({ summary: "Changes Required: still using version instead of schemaVersion" }),
	});
	yuDis2.gate.resolve({ status: "done", text: "changes required again" });

	await waitUntil(() => bossMessages.some((m) => m.includes("[ACCEPT BLOCKED]") && m.includes(tDisagree.taskId)), 8_000, "disagree blocked");
	const disCard = bossMessages.find((m) => m.includes("[ACCEPT BLOCKED]") && m.includes(tDisagree.taskId))!;
	expect(disCard).toContain("Escalated");
	expect(disCard).toContain("disagreement or escalation flagged between worker and reviewer");
	expect(hasTurn("mu")).toBe(false);
});

it("E2E check_failed auto-rework escalates when the worker flags disagreement or scope/architecture needs", async () => {
	const dir = freshGitRepo("steward-ar-check-disagree");
	const { rt, bossMessages, boundDirs, takeTurn, hasTurn } = createHarness(dir, "boss-ar-check-disagree", [
		{ name: "hai", codename: "Hai", role: "worker" },
	]);
	const task = await rt.createTask("hai", "Keep check failing", undefined, undefined, {
		isolate: true,
		acceptance: {
			checks: [
				"node -e 'const fs=require(\"fs\"); console.error(fs.readFileSync(\"src/store.ts\",\"utf8\").trim()); process.exit(1)'",
			],
			review: "none",
			autoRework: { maxRounds: 3, on: ["check_failed"] },
		},
	});
	await waitUntil(() => hasTurn("hai"), 5_000, "hai v1");
	const haiT1 = takeTurn("hai")!;
	const haiWt = boundDirs.get("hai")!;
	writeFileSync(join(haiWt, "src", "store.ts"), "export const version = 100;\n", "utf8");
	await rt.handleMemberRpc("hai", {
		kind: "deliver",
		requestId: "chk-dis-v1",
		generation: 1,
		taskId: task.taskId,
		fields: { summary: "Attempt 1" },
		body: renderDeliverableBody({ summary: "Attempt 1" }),
	});
	haiT1.gate.resolve({ status: "done", text: "done v1" });

	// v1 fails -> auto-rework 1/3; worker returns a different failure but flags disagreement/architecture need.
	await waitUntil(() => hasTurn("hai"), 8_000, "hai auto-rework 1");
	const haiT2 = takeTurn("hai")!;
	writeFileSync(join(haiWt, "src", "store.ts"), "export const version = 101;\n", "utf8");
	const v2Fields = {
		summary: "Attempt 2",
		reworkResponse: "I disagree with this check: fixing it requires an architecture decision and a scope change.",
	};
	await rt.handleMemberRpc("hai", {
		kind: "deliver",
		requestId: "chk-dis-v2",
		generation: 1,
		taskId: task.taskId,
		expectedVersion: 2,
		fields: v2Fields,
		body: renderDeliverableBody(v2Fields),
	});
	haiT2.gate.resolve({ status: "done", text: "done v2" });

	await waitUntil(
		() => bossMessages.some((m) => m.includes("[ACCEPT BLOCKED]") && m.includes(task.taskId)),
		8_000,
		"check_failed disagreement escalation",
	);
	const blocked = bossMessages.find((m) => m.includes("[ACCEPT BLOCKED]") && m.includes(task.taskId))!;
	expect(blocked).toContain("disagreement or escalation flagged between worker and reviewer");
	expect(hasTurn("hai")).toBe(false);
});

it("E2E early linked-review approval settled before createReviewTask returns is not clobbered back to reviewing", async () => {
	const dir = freshGitRepo("steward-ar-early-ok");
	const { rt, bossMessages, boundDirs, takeTurn, hasTurn } = createHarness(dir, "boss-ar-early-ok", [
		{ name: "hai", codename: "Hai", role: "worker" },
		{ name: "yu", codename: "Yu", role: "reviewer" },
	]);
	const originalCreateTask = rt.createTask.bind(rt);
	const createdReviewIds: string[] = [];
	let settleEarly: ((reviewTaskId: string) => Promise<void>) | undefined;
	rt.createTask = async (target, text, assigner, source, brief, actorGeneration) => {
		const created = await originalCreateTask(target, text, assigner, source, brief, actorGeneration);
		if (brief?.reviewOf) {
			createdReviewIds.push(created.taskId);
			if (settleEarly) await settleEarly(created.taskId);
		}
		return created;
	};
	const task = await rt.createTask("hai", "Implement early review approval", undefined, undefined, {
		isolate: true,
		acceptance: { review: "required", reviewer: "yu", autoRework: { maxRounds: 2 } },
	});
	await waitUntil(() => hasTurn("hai"), 5_000, "hai start");
	const haiTurn = takeTurn("hai")!;
	writeFileSync(join(boundDirs.get("hai")!, "src", "store.ts"), "export const version = 5;\n", "utf8");
	const fields = { summary: "Version 5" };
	settleEarly = async (reviewTaskId) => {
		await waitUntil(() => hasTurn("yu"), 3_000, "yu review turn started");
		await rt.handleMemberRpc("yu", {
			kind: "deliver",
			requestId: "early-ok-review",
			generation: 1,
			taskId: reviewTaskId,
			fields: { summary: "Accepted: verified early" },
			body: renderDeliverableBody({ summary: "Accepted: verified early" }),
		});
	};
	await rt.handleMemberRpc("hai", {
		kind: "deliver",
		requestId: "early-ok-v1",
		generation: 1,
		taskId: task.taskId,
		fields,
		body: renderDeliverableBody(fields),
	});
	haiTurn.gate.resolve({ status: "done", text: "done v1" });

	await waitUntil(
		() =>
			readTaskLedger(rt.paths).get(task.taskId)?.acceptanceState?.stage === "ready" &&
			bossMessages.some((m) => m.includes("[ACCEPT]") && m.includes(task.taskId)),
		8_000,
		"early approval preserved",
	);
	const subject = readTaskLedger(rt.paths).get(task.taskId)!;
	// Without the pre-link, the early settlement was dropped and the subject hung at `reviewing` pointing at the settled review.
	expect(subject.acceptanceState?.stage).toBe("ready");
	expect(createdReviewIds).toHaveLength(1);
	expect(subject.acceptanceState?.reviewTaskId).toBe(createdReviewIds[0]);
	if (hasTurn("yu")) takeTurn("yu")!.gate.resolve({ status: "done", text: "accepted" });
});

it("E2E early linked-review failure settled before createReviewTask returns blocks instead of hanging in reviewing", async () => {
	const dir = freshGitRepo("steward-ar-early-fail");
	const { rt, bossMessages, boundDirs, takeTurn, hasTurn } = createHarness(dir, "boss-ar-early-fail", [
		{ name: "hai", codename: "Hai", role: "worker" },
		{ name: "yu", codename: "Yu", role: "reviewer" },
	]);
	const originalCreateTask = rt.createTask.bind(rt);
	const createdReviewIds: string[] = [];
	let settleEarly: ((reviewTaskId: string) => Promise<void>) | undefined;
	rt.createTask = async (target, text, assigner, source, brief, actorGeneration) => {
		const created = await originalCreateTask(target, text, assigner, source, brief, actorGeneration);
		if (brief?.reviewOf) {
			createdReviewIds.push(created.taskId);
			if (settleEarly) await settleEarly(created.taskId);
		}
		return created;
	};
	const task = await rt.createTask("hai", "Implement early review failure", undefined, undefined, {
		isolate: true,
		acceptance: { review: "required", reviewer: "yu", autoRework: { maxRounds: 2 } },
	});
	await waitUntil(() => hasTurn("hai"), 5_000, "hai start");
	const haiTurn = takeTurn("hai")!;
	writeFileSync(join(boundDirs.get("hai")!, "src", "store.ts"), "export const version = 6;\n", "utf8");
	const fields = { summary: "Version 6" };
	settleEarly = async () => {
		await waitUntil(() => hasTurn("yu"), 3_000, "yu review turn started");
		takeTurn("yu")!.gate.resolve({ status: "failed", text: "", error: "reviewer provider crashed" });
		await waitUntil(
			() => readTaskLedger(rt.paths).get(task.taskId)?.acceptanceState?.stage === "blocked",
			5_000,
			"early failure settlement applied before createReviewTask returns",
		);
	};
	await rt.handleMemberRpc("hai", {
		kind: "deliver",
		requestId: "early-fail-v1",
		generation: 1,
		taskId: task.taskId,
		fields,
		body: renderDeliverableBody(fields),
	});
	haiTurn.gate.resolve({ status: "done", text: "done v1" });

	await waitUntil(
		() =>
			readTaskLedger(rt.paths).get(task.taskId)?.acceptanceState?.stage === "blocked" &&
			bossMessages.some((m) => m.includes("[ACCEPT BLOCKED]") && m.includes(task.taskId)),
		8_000,
		"early failure blocked card",
	);
	const subject = readTaskLedger(rt.paths).get(task.taskId)!;
	expect(subject.acceptanceState?.stage).toBe("blocked");
	expect(subject.acceptanceState?.blockReason).toContain("reviewer failed: reviewer provider crashed");
	expect(subject.acceptanceState?.reviewTaskId).toBe(createdReviewIds[0]);
});

it("rollbackInsertForHost restores the exact pre-link stage and never clobbers a settled subject", () => {
	const makeReviewTask = (taskId: string, subjectTaskId: string) =>
		({
			taskId,
			target: "yu",
			assigner: "boss",
			state: "active",
			reviewOf: subjectTaskId,
			reviewOfVersion: 2,
			text: "review",
			reportPath: `/tmp/${taskId}.md`,
			createdAt: 1,
		}) as unknown as AssignedTaskRecord;
	const makeSubject = (acceptanceState: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
		({
			taskId: "t-rb-subj",
			target: "hai",
			assigner: "boss",
			state: "pending_review",
			deliverableVersion: 2,
			acceptanceState: { forVersion: 2, checks: [], reviewDecision: "required", startedAt: 1, updatedAt: 5, ...acceptanceState },
			...extra,
		}) as unknown as AssignedTaskRecord;
	const runRollback = (
		subject: AssignedTaskRecord,
		review: AssignedTaskRecord,
		snapshot: ReviewPreLinkRollback | undefined,
	) => {
		const tasks = new Map<string, AssignedTaskRecord>([
			[subject.taskId, subject],
			[review.taskId, review],
		]);
		const host = { pending: new Map(), concurrentTasks: new Set<string>() } as unknown as RuntimeHost;
		const pending = { cancellation: new AbortController() } as unknown as QueuedTask;
		const mutateAssignedTasks = ((fn: (map: typeof tasks, markDirty: () => void) => unknown) => ({
			applied: true,
			value: fn(tasks, () => {}),
		})) as unknown as Parameters<typeof rollbackInsertForHost>[1];
		rollbackInsertForHost(host, mutateAssignedTasks, review.taskId, pending, undefined, true, snapshot);
		return tasks;
	};

	// (a) waiting_reviewer with completed checks restores waiting_reviewer exactly (drainable), not verifying.
	const waitingSubject = makeSubject(
		{
			stage: "reviewing",
			reviewTaskId: "rev-rb-1",
			reviewer: "yu",
			checks: [{ command: "node -e 'process.exit(0)'", ok: true }],
			updatedAt: 9,
		},
		{ reviewStartedAt: 111, reviewFinishedAt: 222 },
	);
	const waitingTasks = runRollback(waitingSubject, makeReviewTask("rev-rb-1", "t-rb-subj"), {
		subjectTaskId: "t-rb-subj",
		stage: "waiting_reviewer",
		updatedAt: 5,
		reviewStartedAt: 111,
		reviewFinishedAt: 222,
	});
	expect(waitingTasks.has("rev-rb-1")).toBe(false);
	const waitingRestored = waitingTasks.get("t-rb-subj")!;
	expect(waitingRestored.acceptanceState?.stage).toBe("waiting_reviewer");
	expect(waitingRestored.acceptanceState?.reviewTaskId).toBeUndefined();
	expect(waitingRestored.acceptanceState?.reviewer).toBeUndefined();
	expect(waitingRestored.acceptanceState?.checks).toHaveLength(1);
	expect(waitingRestored.acceptanceState?.updatedAt).toBe(5);
	expect(waitingRestored.reviewStartedAt).toBe(111);
	expect(waitingRestored.reviewFinishedAt).toBe(222);

	// (b) verifying with empty checks restores verifying exactly and keeps a pre-existing reviewer.
	const verifyingSubject = makeSubject({ stage: "reviewing", reviewTaskId: "rev-rb-2", reviewer: "yu", updatedAt: 9 });
	const verifyingTasks = runRollback(verifyingSubject, makeReviewTask("rev-rb-2", "t-rb-subj"), {
		subjectTaskId: "t-rb-subj",
		stage: "verifying",
		reviewer: "lin",
		updatedAt: 3,
	});
	const verifyingRestored = verifyingTasks.get("t-rb-subj")!;
	expect(verifyingRestored.acceptanceState?.stage).toBe("verifying");
	expect(verifyingRestored.acceptanceState?.reviewTaskId).toBeUndefined();
	expect(verifyingRestored.acceptanceState?.reviewer).toBe("lin");
	expect(verifyingRestored.acceptanceState?.updatedAt).toBe(3);
	expect(verifyingRestored.reviewStartedAt).toBeUndefined();
	expect(verifyingRestored.reviewFinishedAt).toBeUndefined();

	// (c) a subject settled early (auto-rework re-entered verifying with reviewTaskId retained) is not clobbered by rollback.
	const autoReworkedSubject = makeSubject(
		{ stage: "verifying", reviewTaskId: "rev-rb-3", reviewer: "yu", autoReworkCount: 1, updatedAt: 42 },
		{ autoRework: { count: 1, lastSignature: "changes_required:yu:fix" }, reviewStartedAt: 300 },
	);
	const autoReworkedTasks = runRollback(autoReworkedSubject, makeReviewTask("rev-rb-3", "t-rb-subj"), {
		subjectTaskId: "t-rb-subj",
		stage: "waiting_reviewer",
		updatedAt: 5,
	});
	const autoReworkedAfter = autoReworkedTasks.get("t-rb-subj")!;
	expect(autoReworkedTasks.has("rev-rb-3")).toBe(false);
	expect(autoReworkedAfter.acceptanceState?.stage).toBe("verifying");
	expect(autoReworkedAfter.acceptanceState?.reviewTaskId).toBe("rev-rb-3");
	expect(autoReworkedAfter.acceptanceState?.autoReworkCount).toBe(1);
	expect(autoReworkedAfter.acceptanceState?.updatedAt).toBe(42);
	expect(autoReworkedAfter.autoRework?.count).toBe(1);
	expect(autoReworkedAfter.reviewStartedAt).toBe(300);

	// (d) a blocked (settled failed/no-verdict) subject is likewise untouched.
	const blockedSubject = makeSubject({
		stage: "blocked",
		reviewTaskId: "rev-rb-4",
		reviewer: "yu",
		blockReason: "reviewer failed: boom",
		updatedAt: 77,
	});
	const blockedTasks = runRollback(blockedSubject, makeReviewTask("rev-rb-4", "t-rb-subj"), {
		subjectTaskId: "t-rb-subj",
		stage: "verifying",
		updatedAt: 5,
	});
	expect(blockedTasks.has("rev-rb-4")).toBe(false);
	expect(blockedTasks.get("t-rb-subj")!.acceptanceState).toMatchObject({
		stage: "blocked",
		reviewTaskId: "rev-rb-4",
		blockReason: "reviewer failed: boom",
		updatedAt: 77,
	});
});

it("E2E failed review-task insertion rolls back to the exact waiting_reviewer stage and stays drainable", async () => {
	const dir = freshGitRepo("steward-ar-rollback-stage");
	const { rt, boundDirs, takeTurn, hasTurn } = createHarness(dir, "boss-ar-rollback-stage", [
		{ name: "hai", codename: "Hai", role: "worker" },
		{ name: "yu", codename: "Yu", role: "reviewer" },
	]);
	const originalCreateTask = rt.createTask.bind(rt);
	let reviewAttempts = 0;
	rt.createTask = async (target, text, assigner, source, brief, actorGeneration) => {
		if (brief?.reviewOf) reviewAttempts += 1;
		return await originalCreateTask(target, text, assigner, source, brief, actorGeneration);
	};
	// Keep yu busy so the acceptance review parks in waiting_reviewer after the checks pass.
	const busyTask = await rt.createTask("yu", "Audit unrelated module", undefined, undefined, { readOnly: true });
	await waitUntil(() => hasTurn("yu"), 5_000, "yu busy task");
	const busyTurn = takeTurn("yu")!;
	const task = await rt.createTask("hai", "Implement rollback stage task", undefined, undefined, {
		isolate: true,
		acceptance: {
			checks: ["node -e 'process.exit(0)'"],
			review: "required",
			reviewer: "yu",
			autoRework: false,
		},
	});
	await waitUntil(() => hasTurn("hai"), 5_000, "hai start");
	const haiTurn = takeTurn("hai")!;
	writeFileSync(join(boundDirs.get("hai")!, "src", "store.ts"), "export const version = 7;\n", "utf8");
	const fields = { summary: "Version 7" };
	await rt.handleMemberRpc("hai", {
		kind: "deliver",
		requestId: "rb-v1",
		generation: 1,
		taskId: task.taskId,
		fields,
		body: renderDeliverableBody(fields),
	});
	haiTurn.gate.resolve({ status: "done", text: "done" });
	await waitUntil(
		() => {
			const st = readTaskLedger(rt.paths).get(task.taskId)?.acceptanceState;
			return st?.stage === "waiting_reviewer" && st.checks.length === 1;
		},
		8_000,
		"waiting_reviewer with completed checks",
	);

	// Force the next review dispatch to throw after the ledger insert, exercising the real rollback wiring.
	const taskController = (rt as unknown as { tasks: { queueTask: (...args: unknown[]) => unknown } }).tasks;
	const originalQueueTask = taskController.queueTask.bind(taskController);
	let queueTaskThrows = 0;
	taskController.queueTask = () => {
		queueTaskThrows += 1;
		throw new Error("simulated queue failure");
	};
	busyTurn.gate.resolve({ status: "done", text: "audit done" });
	const finishedBusy = await rt.finishTask("boss", busyTask.taskId, { outcome: "done" });
	expect(finishedBusy.ok, finishedBusy.message).toBe(true);
	await waitUntil(() => queueTaskThrows === 1, 8_000, "review insertion attempted through queueTask");
	await waitUntil(
		() => {
			const st = readTaskLedger(rt.paths).get(task.taskId)?.acceptanceState;
			const reviewRows = [...rt.assignedTasks.values()].filter((r) => r.reviewOf === task.taskId);
			return st?.stage === "waiting_reviewer" && st.reviewTaskId === undefined && reviewRows.length === 0;
		},
		5_000,
		"rollback restored waiting_reviewer without a phantom review row",
	);
	const rolledBack = readTaskLedger(rt.paths).get(task.taskId)!;
	expect(rolledBack.acceptanceState?.stage).toBe("waiting_reviewer");
	expect(rolledBack.acceptanceState?.reviewTaskId).toBeUndefined();
	expect(rolledBack.acceptanceState?.checks).toHaveLength(1);
	expect(reviewAttempts).toBe(1);
	expect(hasTurn("yu")).toBe(false);

	// Restoring dispatch lets the next drain pick the restored waiting_reviewer up and dispatch the review normally.
	taskController.queueTask = originalQueueTask;
	(rt as unknown as { drainWaitingAcceptanceReviewers(): void }).drainWaitingAcceptanceReviewers();
	await waitUntil(
		() => readTaskLedger(rt.paths).get(task.taskId)?.acceptanceState?.stage === "reviewing" && hasTurn("yu"),
		8_000,
		"re-dispatch after rollback",
	);
	expect(reviewAttempts).toBe(2);
	const yuTurn = takeTurn("yu")!;
	const review2Id = readTaskLedger(rt.paths).get(task.taskId)!.acceptanceState!.reviewTaskId!;
	await rt.handleMemberRpc("yu", {
		kind: "deliver",
		requestId: "rb-review-accepted",
		generation: 1,
		taskId: review2Id,
		fields: { summary: "Accepted: verified after rollback" },
		body: renderDeliverableBody({ summary: "Accepted: verified after rollback" }),
	});
	yuTurn.gate.resolve({ status: "done", text: "accepted" });
	await waitUntil(
		() => readTaskLedger(rt.paths).get(task.taskId)?.acceptanceState?.stage === "ready",
		8_000,
		"redispatch review accepted",
	);
});

it("rejects stale linked review settlements and fails closed when automated rework dispatch is blocked by shutdown", async () => {
	const fakeAcceptanceHost = (options: { closing?: boolean; reviewTaskId?: string | null; stage?: "reviewing" | "verifying" | "waiting_reviewer" } = {}) => {
		const record = {
			taskId: "t-ar-fake",
			target: "hai",
			assigner: "boss",
			state: "pending_review",
			deliverableVersion: 2,
			acceptance: { review: "required", reviewer: "yu", autoRework: { maxRounds: 2, on: ["changes_required"] } },
			acceptanceState: {
				forVersion: 2,
				stage: options.stage ?? "reviewing",
				...(options.reviewTaskId === null ? {} : { reviewTaskId: options.reviewTaskId ?? "rev-current" }),
				reviewer: "yu",
				checks: [],
				reviewDecision: "required",
				startedAt: 1,
				updatedAt: 1,
			},
		} as unknown as AssignedTaskRecord;
		const tasks = new Map([[record.taskId, record]]);
		const cards: string[] = [];
		const reworkCalls: Array<{ from: string; taskId: string; text: string }> = [];
		const host = {
			cwd: tmpdir(),
			closing: options.closing === true,
			stopped: false,
			config: {
				acceptance: {
					defaultReview: "optional",
					exemptDocsOnly: true,
					exemptMaxLines: 20,
					exemptMaxFiles: 2,
					exemptGlobs: [],
					defaultAutoReworkMaxRounds: 2,
				},
			},
			assignedTasks: tasks,
			team: { members: {} },
			stoppingMembers: new Set<string>(),
			codenameOf: (name: string) => name,
			worktreeOf: () => undefined,
			homeWorktreeOf: () => undefined,
			mutateAssignedTasks: (fn: (taskMap: typeof tasks, markDirty: () => void) => unknown) => ({
				applied: true,
				value: fn(tasks, () => {}),
			}),
		} as unknown as RuntimeHost;
		const hooks = {
			resolveWorktreeDepartment: () => undefined,
			reworkTask: async (from: string, taskId: string, text: string) => {
				reworkCalls.push({ from, taskId, text });
				return { ok: true, taskId, target: "hai", codename: "Hai", message: "dispatched" };
			},
			announceToBoss: (text: string) => {
				cards.push(text);
				return true;
			},
			deliverReceipt: () => ({ delivered: true }),
			onChange: () => {},
		} as unknown as Parameters<typeof onLinkedReviewSettledForAcceptanceForHost>[1];
		return { host, hooks, record, cards, reworkCalls };
	};

	// Stale review for an older reviewTaskId must not mutate the current review or dispatch auto-rework.
	const stale = fakeAcceptanceHost({ reviewTaskId: "rev-newer" });
	const staleResult = onLinkedReviewSettledForAcceptanceForHost(stale.host, stale.hooks, {
		subjectTaskId: stale.record.taskId,
		reviewTaskId: "rev-older",
		reviewer: "yu",
		reviewerLabel: "Yu",
		verdictStatus: "changes_required",
		reviewSummary: "Changes Required: stale finding",
	});
	expect(staleResult).toBeUndefined();
	expect(stale.record.acceptanceState).toMatchObject({ stage: "reviewing", reviewTaskId: "rev-newer" });
	expect(stale.record.autoRework).toBeUndefined();
	expect(stale.reworkCalls).toEqual([]);

	// A stale review arriving while the next version is still verifying (no review pre-linked yet) is ignored too.
	const verifyingStale = fakeAcceptanceHost({ stage: "verifying", reviewTaskId: null });
	const verifyingStaleResult = onLinkedReviewSettledForAcceptanceForHost(verifyingStale.host, verifyingStale.hooks, {
		subjectTaskId: verifyingStale.record.taskId,
		reviewTaskId: "rev-older",
		reviewer: "yu",
		reviewerLabel: "Yu",
		verdictStatus: "changes_required",
		reviewSummary: "Changes Required: stale finding",
	});
	expect(verifyingStaleResult).toBeUndefined();
	expect(verifyingStale.record.acceptanceState?.stage).toBe("verifying");
	expect(verifyingStale.record.autoRework).toBeUndefined();
	expect(verifyingStale.reworkCalls).toEqual([]);

	// Restart recovery keeps skipAutoRework conservative: a matching changes_required goes to blocked, never auto-rework.
	const restart = fakeAcceptanceHost();
	const restartResult = onLinkedReviewSettledForAcceptanceForHost(restart.host, restart.hooks, {
		subjectTaskId: restart.record.taskId,
		reviewTaskId: "rev-current",
		reviewer: "yu",
		reviewerLabel: "Yu",
		verdictStatus: "changes_required",
		reviewSummary: "Changes Required: recovered review finding",
		skipAutoRework: true,
	});
	expect(restartResult?.autoReworked).toBeFalsy();
	expect(restartResult?.cardText).toContain("[ACCEPT BLOCKED]");
	expect(restart.record.acceptanceState?.stage).toBe("blocked");
	expect(restart.record.autoRework).toBeUndefined();
	expect(restart.reworkCalls).toEqual([]);

	// Matching fresh review auto-reworks normally.
	const fresh = fakeAcceptanceHost();
	const freshResult = onLinkedReviewSettledForAcceptanceForHost(fresh.host, fresh.hooks, {
		subjectTaskId: fresh.record.taskId,
		reviewTaskId: "rev-current",
		reviewer: "yu",
		reviewerLabel: "Yu",
		verdictStatus: "changes_required",
		reviewSummary: "Changes Required: missing null check",
	});
	expect(freshResult?.autoReworked).toBe(true);
	expect(fresh.record.acceptanceState?.stage).toBe("verifying");
	expect(fresh.record.acceptanceState?.reviewTaskId).toBe("rev-current");
	expect(fresh.record.autoRework?.count).toBe(1);
	await waitUntil(() => fresh.reworkCalls.length === 1, 2_000, "fresh auto-rework dispatch");

	// If shutdown blocks dispatch, the task must fail closed to blocked with an escalation reason and card.
	const closing = fakeAcceptanceHost({ closing: true });
	const closingResult = onLinkedReviewSettledForAcceptanceForHost(closing.host, closing.hooks, {
		subjectTaskId: closing.record.taskId,
		reviewTaskId: "rev-current",
		reviewer: "yu",
		reviewerLabel: "Yu",
		verdictStatus: "changes_required",
		reviewSummary: "Changes Required: missing null check",
	});
	expect(closingResult?.autoReworked).toBe(true);
	await waitUntil(() => closing.cards.length === 1, 2_000, "closing dispatch fallback card");
	expect(closing.record.acceptanceState?.stage).toBe("blocked");
	expect(closing.record.acceptanceState?.autoReworkEscalationReason).toContain("auto-rework dispatch failed");
	expect(closing.reworkCalls).toEqual([]);
});
