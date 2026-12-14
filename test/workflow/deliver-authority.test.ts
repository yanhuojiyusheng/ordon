import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { expect, it } from "vitest";
import { memberDeliverableFile, memberDeliverablesDir, type StewardPaths } from "../../src/project/paths.ts";
import type { MemberRpcPayload } from "../../src/rack/rack-protocol.ts";
import { hireMembers, saveTeam } from "../../src/team/team.ts";
import type { Team } from "../../src/team/types.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import type { QueuedTask } from "../../src/workflow/runtime-types.ts";
import { describeForeignDeliveries } from "../../src/workflow/runtime-tasks.ts";
import { type UnifiedTaskRecord, readTaskLedger, writeTaskLedger } from "../../src/workflow/task-store.ts";
import { freshProject, trackRuntime } from "../helpers/fixture.ts";
import { queuedTaskOf, runtimeInternals } from "./_ledger-fixture.ts";

type DeliverRequest = Extract<MemberRpcPayload, { kind: "deliver" }>;

function seedTask(paths: StewardPaths, taskId: string, overrides: Partial<UnifiedTaskRecord> = {}): UnifiedTaskRecord {
	const rec: UnifiedTaskRecord = {
		taskId,
		target: "w1",
		assigner: "boss",
		assignerLabel: "boss",
		text: "seed goal",
		state: "pending_review",
		reportPath: join(paths.projectRoot, ".pi/steward", "seed-report.md"),
		createdAt: Date.now(),
		generation: 1,
		...overrides,
	};
	writeTaskLedger(paths, new Map([[taskId, rec]]));
	return rec;
}

/**
 * One project per test: hire `w1`, optionally mutate the roster and seed the ledger, then run the body against a started
 * runtime. `deliver` is exercised through the same host-side entry the rack RPC reaches (`handleMemberRpc`).
 */
async function deliverProject(
	label: string,
	seed: (paths: StewardPaths, team: Team) => void,
	body: (ctx: { rt: StewardRuntime; paths: StewardPaths; team: Team }) => Promise<void>,
): Promise<void> {
	const { dir, paths, team } = freshProject(label);
	hireMembers(team, paths, [{ name: "w1", codename: "Lin", role: "worker", department: "" }]);
	seed(paths, team);
	saveTeam(paths, team);
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: `sess-${label}`,
		idleCoalesceMs: 0,
		deliverToBoss: () => {},
		onWarning: () => {},
	});
	trackRuntime(rt);
	try {
		rt.start();
		await body({ rt, paths, team });
	} finally {
		rt.stop();
	}
}

it("authoritative version: an orphan vN on disk is never overwritten and forces the rework rules of the real next version", async () => {
	const taskId = "t-auth-1";
	await deliverProject(
		"deliver-authority-orphan",
		(paths) => seedTask(paths, taskId),
		async ({ rt, paths }) => {
			const orphanPath = memberDeliverableFile(paths, "w1", taskId, 1, 1);
			mkdirSync(join(orphanPath, ".."), { recursive: true });
			writeFileSync(orphanPath, "ORPHAN-BODY", "utf8");
			// The member believes the task is still at v0 (`expectedVersion` 0) — the ledger says so, but a v1 file already sits on disk.
			const reply = await rt.handleMemberRpc("w1", {
				kind: "deliver",
				requestId: "r-orphan",
				generation: 1,
				taskId,
				fields: { summary: "second attempt" },
				body: "second attempt",
				expectedVersion: 0,
			} satisfies DeliverRequest);
			expect(reply.ok, "an orphan v1 must make the stored next version v2, and v2 requires a reworkResponse").toBe(false);
			expect(reply.text).toContain("v2");
			expect(reply.text).toMatch(/rework/i);
			// Nothing was recorded: the orphan is untouched and no v2 file appeared.
			expect(readFileSync(orphanPath, "utf8")).toBe("ORPHAN-BODY");
			expect(existsSync(memberDeliverableFile(paths, "w1", taskId, 2, 1))).toBe(false);
		},
	);
});

it("authoritative version: with the reworkResponse supplied the real v2 lands next to the untouched orphan and the ledger points at it", async () => {
	const taskId = "t-auth-2";
	await deliverProject(
		"deliver-authority-rework",
		(paths) => seedTask(paths, taskId),
		async ({ rt, paths }) => {
			const orphanPath = memberDeliverableFile(paths, "w1", taskId, 1, 1);
			mkdirSync(join(orphanPath, ".."), { recursive: true });
			writeFileSync(orphanPath, "ORPHAN-BODY", "utf8");
			const reply = await rt.handleMemberRpc("w1", {
				kind: "deliver",
				requestId: "r-rework",
				generation: 1,
				taskId,
				fields: { summary: "reworked", reworkResponse: "addressed every item" },
				body: "reworked",
				expectedVersion: 1,
			} satisfies DeliverRequest);
			expect(reply.ok, reply.text).toBe(true);
			// The member's stale `expectedVersion` must not be echoed as the stored version: the host's authoritative number is reported.
			expect(reply.text).toContain("Delivered v2");
			const v2 = memberDeliverableFile(paths, "w1", taskId, 2, 1);
			expect(readFileSync(v2, "utf8")).toContain("reworked");
			expect(readFileSync(orphanPath, "utf8")).toBe("ORPHAN-BODY");
		},
	);
});

it("version concurrency: simultaneous deliveries never overwrite each other and every accepted body is persisted whole", async () => {
	const taskId = "t-auth-3";
	const alpha = "alpha".repeat(40);
	const beta = "beta".repeat(40);
	await deliverProject(
		"deliver-authority-concurrent",
		(paths) => seedTask(paths, taskId),
		async ({ rt, paths }) => {
			const replies = await Promise.all([
				rt.handleMemberRpc("w1", {
					kind: "deliver",
					requestId: "r-conc-0",
					generation: 1,
					taskId,
					fields: { summary: alpha },
					body: alpha,
				} satisfies DeliverRequest),
				rt.handleMemberRpc("w1", {
					kind: "deliver",
					requestId: "r-conc-1",
					generation: 1,
					taskId,
					fields: { summary: beta },
					body: beta,
				} satisfies DeliverRequest),
			]);
			const accepted = replies.filter((reply) => reply.ok);
			expect(accepted.length, replies.map((r) => r.text).join(" | ")).toBeGreaterThan(0);
			const dirPath = memberDeliverablesDir(paths, "w1", 1, undefined);
			const files = readdirSync(dirPath).filter((f) => /^t-auth-3\.v\d+\.md$/.test(f));
			// Every accepted body is persisted whole in its own immutable version: no file is a half-written mix of both writers.
			for (const reply of accepted) {
				const version = Number(/v(\d+)/.exec(reply.text)?.[1] ?? 0);
				const body = readFileSync(memberDeliverableFile(paths, "w1", taskId, version, 1), "utf8");
				expect(body.includes(alpha) || body.includes(beta)).toBe(true);
			}
			expect(files.length).toBe(accepted.length);
		},
	);
});

it("ledger failure: an unpersistable ledger must not claim success and must not leave a deliverable behind", async () => {
	const taskId = "t-auth-4";
	await deliverProject(
		"deliver-authority-ledger",
		(paths) => seedTask(paths, taskId),
		async ({ rt, paths }) => {
			// The ledger path becomes unreadable (a directory): the mutation cannot be persisted, so nothing may be claimed.
			rmSync(paths.tasks, { force: true });
			mkdirSync(paths.tasks, { recursive: true });
			const reply = await rt.handleMemberRpc("w1", {
				kind: "deliver",
				requestId: "r-ledger",
				generation: 1,
				taskId,
				fields: { summary: "should not land" },
				body: "should not land",
			} satisfies DeliverRequest);
			expect(reply.ok).toBe(false);
			expect(reply.text).not.toContain("Delivered");
			expect(existsSync(memberDeliverableFile(paths, "w1", taskId, 1, 1))).toBe(false);
		},
	);
});

it("rehire: a new generation cannot deliver the predecessor's task and is not shown it in [TASKS], while the row stays acceptable upstream", async () => {
	const taskId = "t-auth-5";
	await deliverProject(
		"deliver-authority-rehire",
		(paths, team) => {
			seedTask(paths, taskId);
			// Same name, new generation: the predecessor's row must stay acceptable upstream but invisible to the newcomer.
			const predecessor = team.members.w1;
			expect(predecessor).toBeDefined();
			if (predecessor) predecessor.generation = 2;
		},
		async ({ rt, paths }) => {
			const stale = await rt.handleMemberRpc("w1", {
				kind: "deliver",
				requestId: "r-stale",
				generation: 1,
				taskId,
				fields: { summary: "from the old generation" },
				body: "from the old generation",
			} satisfies DeliverRequest);
			expect(stale.ok).toBe(false);
			expect(stale.text).toMatch(/stale/i);
			const newcomer = await rt.handleMemberRpc("w1", {
				kind: "deliver",
				requestId: "r-newcomer",
				generation: 2,
				taskId,
				fields: { summary: "from the newcomer" },
				body: "from the newcomer",
			} satisfies DeliverRequest);
			expect(newcomer.ok).toBe(false);
			expect(newcomer.text).toContain("generation 1");
			// Nothing was written for the newcomer's attempt and the predecessor's row is untouched (still pending_review in the ledger,
			// so the superior can accept it by task id).
			expect(existsSync(memberDeliverableFile(paths, "w1", taskId, 1, 2))).toBe(false);
			const ctx = rt.memberContextOf("w1");
			expect(Object.keys(ctx?.taskScopeEntries ?? {})).not.toContain(taskId);
			expect(JSON.stringify(ctx ?? null)).not.toContain(taskId);
		},
	);
});

it("duplicate resubmission: an identical deliver retried with a fresh requestId returns the committed version and never writes a second one", async () => {
	// Red/green for the rework P1: an "unknown" cancellation (aborted session / wait timeout) may already have persisted, and a blind retry with a
	// new requestId used to create v2 next to v1 (a duplicate version, and a ledger baseline that no longer matches the disk).
	const taskId = "t-dup-1";
	await deliverProject(
		"deliver-authority-duplicate",
		(paths) => seedTask(paths, taskId, { state: "active" }),
		async ({ rt, paths }) => {
			const payload = {
				kind: "deliver",
				generation: 1,
				taskId,
				fields: { summary: "identical body" },
				body: "identical body",
				expectedVersion: 0,
			} as const;
			const first = await rt.handleMemberRpc("w1", { ...payload, requestId: "r-dup-1" });
			expect(first.ok, first.text).toBe(true);
			expect(first.text).toContain("Delivered v1");

			const retry = await rt.handleMemberRpc("w1", { ...payload, requestId: "r-dup-2" });
			expect(retry.ok, `a retry after an unknown cancellation must not read as a rejection: ${retry.text}`).toBe(true);
			expect(retry.text, "the retry must be answered with the committed reply, not a new version").toBe(first.text);
			expect(retry.details?.version).toBe(1);

			const files = readdirSync(memberDeliverablesDir(paths, "w1", 1, undefined));
			expect(files.sort(), `exactly one versioned file must exist: ${files.join(", ")}`).toEqual([
				basename(memberDeliverableFile(paths, "w1", taskId, 1, 1)),
			]);
			expect(readTaskLedger(paths).get(taskId)?.deliverableVersion).toBe(1);
		},
	);
});

it("cross-task delivery: a deliver for another task is recorded on the running job, so its turn-end receipt cannot claim that body", async () => {
	// Evidence trail for the "receipt bound to the pending_review task" report: the member delivered the *active* task inside a run that belonged
	// to another job; nothing was mis-bound in the ledger, but the turn-end receipt for that job carried this body. The run now records the foreign
	// delivery, and `describeForeignDeliveries` renders it for the receipt note.
	const activeId = "t-cross-active";
	const jobId = "t-cross-job";
	await deliverProject(
		"deliver-authority-cross-task",
		(paths) => seedTask(paths, activeId, { state: "active" }),
		async ({ rt }) => {
			const job = queuedTaskOf({
				taskId: jobId,
				target: "w1",
				assigner: "boss",
				text: "running job",
				cancellation: new AbortController(),
			});
			const pending = runtimeInternals(rt).pending as unknown as Map<string, QueuedTask>;
			pending.set(jobId, job);
			const reply = await rt.handleMemberRpc("w1", {
				kind: "deliver",
				requestId: "r-cross",
				generation: 1,
				taskId: activeId,
				fields: { summary: "review verdict" },
				body: "review verdict",
				expectedVersion: 0,
			} satisfies DeliverRequest);
			expect(reply.ok, reply.text).toBe(true);
			expect(job.foreignDeliveries, "the running job must record the cross-task delivery").toEqual([
				{ taskId: activeId, version: 1 },
			]);
			expect(describeForeignDeliveries(job.foreignDeliveries ?? [])).toBe(`task ${activeId} (v1)`);
		},
	);
});

it("intentional resubmission: the same body at the ledger's next version still lands as a new version — the replay never spans versions", async () => {
	// The dedupe is keyed by the whole payload minus requestId, so every legitimate second round differs: `v2+` requires `reworkResponse` and the tool
	// derives `expectedVersion` from the `[TASKS]` view (`deliverableVersion + 1`). A same-body, same-expectedVersion call is therefore only possible
	// when the member's view is stale — exactly the ambiguous retry the replay exists for.
	const taskId = "t-dup-next";
	await deliverProject(
		"deliver-authority-next-version",
		(paths) => seedTask(paths, taskId, { state: "active" }),
		async ({ rt, paths }) => {
			const first = await rt.handleMemberRpc("w1", {
				kind: "deliver",
				requestId: "r-next-1",
				generation: 1,
				taskId,
				fields: { summary: "body one" },
				body: "body one",
				expectedVersion: 1,
			} satisfies DeliverRequest);
			expect(first.ok, first.text).toBe(true);
			expect(first.details?.version).toBe(1);

			const next = await rt.handleMemberRpc("w1", {
				kind: "deliver",
				requestId: "r-next-2",
				generation: 1,
				taskId,
				fields: { summary: "body one", reworkResponse: "addressed item 1" },
				body: "body one",
				expectedVersion: 2,
			} satisfies DeliverRequest);
			expect(next.ok, next.text).toBe(true);
			expect(next.details?.version, "an intentional next submission must be a new version, never the committed v1").toBe(2);
			const versioned = readdirSync(memberDeliverablesDir(paths, "w1", 1, undefined)).filter(
				(name) => name.includes(taskId) && /\.v\d+\.md$/.test(name),
			);
			expect(versioned.sort()).toEqual([`${taskId}.v1.md`, `${taskId}.v2.md`]);
			expect(readTaskLedger(paths).get(taskId)?.deliverableVersion).toBe(2);
		},
	);
});

it("conservative scope: a refused deliver is never replayed, so a retried refusal still reports the real blocker", async () => {
	// Only an ok reply with an authoritative version counts as committed. A refusal (here: a stale expectedVersion) must run again on retry instead of
	// being handed back as if it had been recorded.
	const taskId = "t-dup-refused";
	await deliverProject(
		"deliver-authority-refused-replay",
		(paths) => seedTask(paths, taskId, { state: "active", deliverableVersion: 1 }),
		async ({ rt, paths }) => {
			const payload = {
				kind: "deliver",
				generation: 1,
				taskId,
				fields: { summary: "settled body" },
				body: "settled body",
				expectedVersion: 2,
			} as const;
			const first = await rt.handleMemberRpc("w1", { ...payload, requestId: "r-refused-1" });
			expect(first.ok, "a v2 without reworkResponse must be refused").toBe(false);
			expect(first.text).toMatch(/reworkResponse/i);
			const second = await rt.handleMemberRpc("w1", { ...payload, requestId: "r-refused-2" });
			expect(second.ok, "a refusal must re-run, not be replayed as a success").toBe(false);
			expect(second.details?.delivered, "a refusal must never look like a recorded delivery").toBeUndefined();
			expect(second.text, "the retried refusal must still name the blocker").toMatch(/reworkResponse/i);
			expect(existsSync(memberDeliverableFile(paths, "w1", taskId, 1, 2)), "no version may be written by a refused deliver").toBe(false);
		},
	);
});
