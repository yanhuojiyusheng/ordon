import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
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

it("authoritative version: a leftover v1 on disk is never overwritten and a first-ever submission lands on v2 without pretending to be a rework", async () => {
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
			// The ledger records no committed deliverable, so this is still a *first* submission: the allocated v2 must not be mistaken for a
			// rework round that owes a `reworkResponse`, and the leftover file stays untouched.
			expect(reply.ok, `a first submission over a leftover v1 must land on v2 without a reworkResponse: ${reply.text}`).toBe(true);
			expect(reply.details?.version, "the stored version is the authoritative v2, not the member's stale v0/v1").toBe(2);
			expect(reply.text, "no rework may be demanded for a first submission").not.toMatch(/reworkResponse/i);
			const v2 = memberDeliverableFile(paths, "w1", taskId, 2, 1);
			expect(readFileSync(v2, "utf8")).toContain("second attempt");
			expect(readFileSync(orphanPath, "utf8")).toBe("ORPHAN-BODY");
			expect(readTaskLedger(paths).get(taskId)?.deliverableVersion).toBe(2);
			// A *second* submission is a real rework round now (v2 is committed): it must demand `reworkResponse`.
			// `expectedVersion` names the version to write, so the next round asks for v3.
			const rework = await rt.handleMemberRpc("w1", {
				kind: "deliver",
				requestId: "r-orphan-rework",
				generation: 1,
				taskId,
				fields: { summary: "next round" },
				body: "next round",
				expectedVersion: 3,
			} satisfies DeliverRequest);
			expect(rework.ok, `a second submission must demand a reworkResponse: ${rework.text}`).toBe(false);
			expect(rework.text).toMatch(/reworkResponse/i);
			expect(existsSync(memberDeliverableFile(paths, "w1", taskId, 3, 1))).toBe(false);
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

it("same digest at the ledger's next expectedVersion is a new round, never a replay of the committed version", async () => {
	// A retry from a stale `[TASKS]` view carries `expectedVersion <= committedVersion`; a submission naming the *next* version is a deliberate
	// next round even when its content is byte-identical (e.g. a rework round that forgot `reworkResponse`), so it must reach the v2+ validation
	// instead of being silently answered with the committed v1 as `replayed`.
	const taskId = "t-dup-ahead";
	await deliverProject(
		"deliver-authority-ahead-version",
		(paths) => seedTask(paths, taskId, { state: "active", deliverableVersion: 0 }),
		async ({ rt, paths }) => {
			const first = await rt.handleMemberRpc("w1", {
				kind: "deliver",
				requestId: "r-ahead-1",
				generation: 1,
				taskId,
				fields: { summary: "body one" },
				body: "body one",
				expectedVersion: 1,
			} satisfies DeliverRequest);
			expect(first.ok, first.text).toBe(true);
			expect(first.details?.version).toBe(1);

			const ahead = await rt.handleMemberRpc("w1", {
				kind: "deliver",
				requestId: "r-ahead-2",
				generation: 1,
				taskId,
				fields: { summary: "body one" },
				body: "body one",
				expectedVersion: 2,
			} satisfies DeliverRequest);
			expect(ahead.ok, `a next-version submission must not be replayed as the committed v1: ${ahead.text}`).toBe(false);
			expect(ahead.text).toMatch(/reworkResponse/i);
			expect(ahead.details?.replayed, "an ahead expectedVersion is not a retry").toBeUndefined();
			expect(readTaskLedger(paths).get(taskId)?.deliverableVersion, "the committed version must stay v1").toBe(1);
			const versioned = readdirSync(memberDeliverablesDir(paths, "w1", 1, undefined)).filter(
				(name) => name.includes(taskId) && /\.v\d+\.md$/.test(name),
			);
			expect(versioned.sort()).toEqual([`${taskId}.v1.md`]);
		},
	);
});

it("same digest at the next expectedVersion with a matching reworkResponse lands as a new version, while the stale retry still replays", async () => {
	const taskId = "t-dup-ahead-rework";
	const v2Payload = {
		kind: "deliver",
		generation: 1,
		taskId,
		fields: { summary: "body two", reworkResponse: "answered the rework item" },
		body: "body two",
		expectedVersion: 2,
	} as const;
	await deliverProject(
		"deliver-authority-ahead-rework",
		(paths) => seedTask(paths, taskId, { state: "active", deliverableVersion: 0, reworkCount: 1 }),
		async ({ rt, paths }) => {
			const first = await rt.handleMemberRpc("w1", {
				kind: "deliver",
				requestId: "r-ahead-rework-1",
				generation: 1,
				taskId,
				fields: { summary: "body one", reworkResponse: "answered the first item" },
				body: "body one",
				expectedVersion: 1,
			} satisfies DeliverRequest);
			expect(first.ok, first.text).toBe(true);
			expect(first.details?.version).toBe(1);

			const second = await rt.handleMemberRpc("w1", { ...v2Payload, requestId: "r-ahead-rework-2" });
			expect(second.ok, second.text).toBe(true);
			expect(second.details?.version).toBe(2);

			// The genuine stale retry (expectedVersion at the committed version) still replays v2.
			const retry = await rt.handleMemberRpc("w1", { ...v2Payload, requestId: "r-ahead-rework-3" });
			expect(retry.ok, retry.text).toBe(true);
			expect(retry.details?.version, "the stale retry hangs on the committed v2").toBe(2);
			expect(readTaskLedger(paths).get(taskId)?.deliverableVersion).toBe(2);

			// Naming v3 with the identical content is a deliberate next round: it must allocate v3 instead of replaying v2.
			const third = await rt.handleMemberRpc("w1", { ...v2Payload, requestId: "r-ahead-rework-4", expectedVersion: 3 });
			expect(third.ok, third.text).toBe(true);
			expect(third.details?.replayed, "an ahead expectedVersion is a new round, not a replay").toBeUndefined();
			expect(third.details?.version, "the next round lands on v3").toBe(3);
			expect(readTaskLedger(paths).get(taskId)?.deliverableVersion).toBe(3);
			const versioned = readdirSync(memberDeliverablesDir(paths, "w1", 1, undefined)).filter(
				(name) => name.includes(taskId) && /\.v\d+\.md$/.test(name),
			);
			expect(versioned.sort()).toEqual([`${taskId}.v1.md`, `${taskId}.v2.md`, `${taskId}.v3.md`]);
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

it("durable idempotency: a restarted host still recognizes the identical retry and never writes a second version", async () => {
	// The ledger digest is the durable key: the in-memory reply cache (200 entries, empty after a restart) is only the fast path.
	// Red/green: before the digest existed this identical stale-view retry allocated `prevVersion + 1` and wrote a duplicate v2.
	const taskId = "t-dup-durable";
	const payload = {
		kind: "deliver",
		generation: 1,
		taskId,
		fields: { summary: "durable body" },
		body: "durable body",
		expectedVersion: 1,
	} as const;
	await deliverProject(
		"deliver-authority-durable",
		(paths) => seedTask(paths, taskId, { state: "active", deliverableVersion: 0 }),
		async ({ rt, paths }) => {
			const first = await rt.handleMemberRpc("w1", { ...payload, requestId: "r-durable-1" });
			expect(first.ok, first.text).toBe(true);
			expect(first.details?.version).toBe(1);
			expect(readTaskLedger(paths).get(taskId)?.deliverableDigest, "the ledger must carry the content digest").toMatch(/^[0-9a-f]{64}$/);

			// A fresh host process: new cache, same ledger and same deliverable directory.
			const restarted = new StewardRuntime({
				cwd: paths.projectRoot,
				sessionId: "sess-durable-restarted",
				idleCoalesceMs: 0,
				deliverToBoss: () => {},
				onWarning: () => {},
			});
			trackRuntime(restarted);
			restarted.start();
			try {
				const replay = await restarted.handleMemberRpc("w1", { ...payload, requestId: "r-durable-2" });
				expect(replay.ok, `a restarted host must not refuse the retry: ${replay.text}`).toBe(true);
				expect(replay.details?.replayed, "the retry must be recognized as a replay").toBe(true);
				expect(replay.details?.version, "the replay hangs on the committed version").toBe(1);
				expect(replay.text).toMatch(/already committed/i);
				expect(readTaskLedger(paths).get(taskId)?.deliverableVersion, "no second version may be allocated").toBe(1);
				const versioned = readdirSync(memberDeliverablesDir(paths, "w1", 1, undefined)).filter(
					(name) => name.includes(taskId) && /\.v\d+\.md$/.test(name),
				);
				expect(versioned.sort(), `exactly one versioned file: ${versioned.join(", ")}`).toEqual([`${taskId}.v1.md`]);
			} finally {
				restarted.stop();
			}
		},
	);
});

it("version allocation: a directory squatting on v1 never deadlocks the member on EEXIST", async () => {
	// Red/green: the scan used to skip non-regular entries, so every retry re-selected the occupied v1 path and failed with EEXIST forever.
	const taskId = "t-squat-dir";
	await deliverProject(
		"deliver-authority-squat",
		(paths) => seedTask(paths, taskId, { state: "active" }),
		async ({ rt, paths }) => {
			const squat = memberDeliverableFile(paths, "w1", taskId, 1, 1);
			mkdirSync(squat, { recursive: true });
			const blocked = await rt.handleMemberRpc("w1", {
				kind: "deliver",
				requestId: "r-squat-1",
				generation: 1,
				taskId,
				fields: { summary: "squat body" },
				body: "squat body",
				expectedVersion: 1,
			});
			expect(blocked.text, `the allocation must advance past the occupied v1 instead of retrying it: ${blocked.text}`).not.toMatch(
				/already exists on disk/i,
			);
			// First submission over the squat: v2 is allocated and written, and no reworkResponse is invented for a first round.
			expect(blocked.ok, `a first submission over the squat must land on v2: ${blocked.text}`).toBe(true);
			expect(blocked.details?.version).toBe(2);
			expect(statSync(squat).isDirectory(), "the placeholder must never be removed or overwritten").toBe(true);
			expect(existsSync(memberDeliverableFile(paths, "w1", taskId, 2, 1)).valueOf(), "v2 must exist").toBe(true);
			// The *next* submission is a genuine rework round: without `reworkResponse` it is refused and nothing is written.
			const blockedRework = await rt.handleMemberRpc("w1", {
				kind: "deliver",
				requestId: "r-squat-2",
				generation: 1,
				taskId,
				fields: { summary: "squat body again" },
				body: "squat body again",
				expectedVersion: 3,
			});
			expect(blockedRework.ok, `the rework round must demand a reworkResponse: ${blockedRework.text}`).toBe(false);
			expect(blockedRework.text).toMatch(/reworkResponse/i);
			const next = await rt.handleMemberRpc("w1", {
				kind: "deliver",
				requestId: "r-squat-3",
				generation: 1,
				taskId,
				fields: { summary: "squat body again", reworkResponse: "the occupied v1 is a directory, not a deliverable" },
				body: "squat body again",
				expectedVersion: 3,
			});
			expect(next.ok, `the rework after refreshing must land on v3: ${next.text}`).toBe(true);
			expect(next.details?.version).toBe(3);
			expect(existsSync(memberDeliverableFile(paths, "w1", taskId, 3, 1)).valueOf(), "v3 must exist").toBe(true);
		},
	);
});

it("durable idempotency after v2: a restarted host replays the identical rework payload and never allocates v3", async () => {
	// The review's exact reproduction: v1 -> v2 (with `reworkResponse`, expectedVersion 1) -> restart/eviction -> the same old request arrives
	// again. Its digest equals the committed v2, so the committed version is replayed; before the durable key it became a duplicate v3.
	const taskId = "t-dup-v2";
	const v2Payload = {
		kind: "deliver",
		generation: 1,
		taskId,
		fields: { summary: "reworked body", reworkResponse: "addressed the single rework item" },
		body: "reworked body",
		expectedVersion: 2,
	} as const;
	await deliverProject(
		"deliver-authority-durable-v2",
		(paths) => seedTask(paths, taskId, { state: "active", deliverableVersion: 0, reworkCount: 1 }),
		async ({ rt, paths }) => {
			const first = await rt.handleMemberRpc("w1", {
				kind: "deliver",
				requestId: "r-v2-1",
				generation: 1,
				taskId,
				fields: { summary: "first body", reworkResponse: "initial rework answer" },
				body: "first body",
				expectedVersion: 1,
			});
			expect(first.ok, first.text).toBe(true);
			const second = await rt.handleMemberRpc("w1", { ...v2Payload, requestId: "r-v2-2" });
			expect(second.ok, `the rework must commit: ${second.text}`).toBe(true);
			expect(second.details?.version).toBe(2);

			const restarted = new StewardRuntime({
				cwd: paths.projectRoot,
				sessionId: "sess-durable-v2-restarted",
				idleCoalesceMs: 0,
				deliverToBoss: () => {},
				onWarning: () => {},
			});
			trackRuntime(restarted);
			restarted.start();
			try {
				const replay = await restarted.handleMemberRpc("w1", { ...v2Payload, requestId: "r-v2-3" });
				expect(replay.ok, `the stale old request must be replayed: ${replay.text}`).toBe(true);
				expect(replay.details?.replayed).toBe(true);
				expect(replay.details?.version, "the replay hangs on v2, never v3").toBe(2);
				expect(readTaskLedger(paths).get(taskId)?.deliverableVersion).toBe(2);
				const versioned = readdirSync(memberDeliverablesDir(paths, "w1", 1, undefined)).filter(
					(name) => name.includes(taskId) && /\.v\d+\.md$/.test(name),
				);
				expect(versioned.sort(), `v1 and v2 only: ${versioned.join(", ")}`).toEqual([`${taskId}.v1.md`, `${taskId}.v2.md`]);
			} finally {
				restarted.stop();
			}
		},
	);
});

it("digest replay: a committed digest whose pointer file disappeared is refused, never reported as Delivered", async () => {
	// Red/green: the replay branch trusted the ledger digest alone, so a deleted `.v1.md` still answered `ok + replayed + v1`.
	const taskId = "t-replay-missing";
	const payload = { kind: "deliver", generation: 1, taskId, fields: { summary: "gone" }, body: "gone", expectedVersion: 0 } as const;
	await deliverProject(
		"deliver-authority-replay-missing",
		(paths) => seedTask(paths, taskId, { state: "active" }),
		async ({ rt, paths }) => {
			const first = await rt.handleMemberRpc("w1", { ...payload, requestId: "r-miss-1" });
			expect(first.ok, first.text).toBe(true);
			const v1 = memberDeliverableFile(paths, "w1", taskId, 1, 1);
			expect(existsSync(v1)).toBe(true);
			rmSync(v1, { force: true });
			// Same process, identical payload, fresh requestId: the in-memory cache must not shortcut either.
			const replay = await rt.handleMemberRpc("w1", { ...payload, requestId: "r-miss-2" });
			expect(replay.ok, `a missing pointer must not be replayed as Delivered: ${replay.text}`).toBe(false);
			expect(replay.text).not.toContain("Delivered v1");
			expect(replay.text).toMatch(/missing/i);
			expect(readTaskLedger(paths).get(taskId)?.deliverableVersion).toBe(1);
			expect(existsSync(v1), "nothing may be recreated by the refusal").toBe(false);
			expect(existsSync(memberDeliverableFile(paths, "w1", taskId, 2, 1)), "no duplicate version may be allocated").toBe(false);
		},
	);
});

it("digest replay after restart: the recovered ledger row is re-verified against the file and a missing pointer is refused", async () => {
	const taskId = "t-replay-missing-restart";
	const payload = { kind: "deliver", generation: 1, taskId, fields: { summary: "gone" }, body: "gone", expectedVersion: 0 } as const;
	const { dir, paths, team } = freshProject("deliver-authority-replay-missing-restart");
	hireMembers(team, paths, [{ name: "w1", codename: "Lin", role: "worker", department: "" }]);
	seedTask(paths, taskId, { state: "active" });
	saveTeam(paths, team);
	const rt1 = new StewardRuntime({ cwd: dir, sessionId: "sess-replay-1", idleCoalesceMs: 0, deliverToBoss: () => {}, onWarning: () => {} });
	trackRuntime(rt1);
	rt1.start();
	try {
		const first = await rt1.handleMemberRpc("w1", { ...payload, requestId: "r-rs-1" });
		expect(first.ok, first.text).toBe(true);
	} finally {
		rt1.stop();
	}
	const v1 = memberDeliverableFile(paths, "w1", taskId, 1, 1);
	expect(existsSync(v1)).toBe(true);
	rmSync(v1, { force: true });
	const rt2 = new StewardRuntime({ cwd: dir, sessionId: "sess-replay-2", idleCoalesceMs: 0, deliverToBoss: () => {}, onWarning: () => {} });
	trackRuntime(rt2);
	rt2.start();
	try {
		// Fresh process and empty reply cache: only the durable ledger row can answer, and it must re-check the pointer.
		const replay = await rt2.handleMemberRpc("w1", { ...payload, requestId: "r-rs-2" });
		expect(replay.ok, `a restarted host must refuse a replay whose file is gone: ${replay.text}`).toBe(false);
		expect(replay.text).not.toContain("Delivered v1");
		expect(existsSync(memberDeliverableFile(paths, "w1", taskId, 2, 1))).toBe(false);
	} finally {
		rt2.stop();
	}
});

it("legacy row without digest: a stale retry is refused as unverifiable while the authoritative next submission still lands", async () => {
	// Red/green: `rec.deliverableDigest === digest` was false for a legacy row (undefined), so a stale retry was treated as a new round.
	const taskId = "t-legacy-nodigest";
	await deliverProject(
		"deliver-authority-legacy-nodigest",
		(paths) => {
			const v2 = memberDeliverableFile(paths, "w1", taskId, 2, 1);
			mkdirSync(join(v2, ".."), { recursive: true });
			writeFileSync(v2, "LEGACY-V2-BODY", "utf8");
			seedTask(paths, taskId, {
				state: "pending_review",
				deliverableVersion: 2,
				deliverablePath: v2,
				reworkCount: 1,
			});
		},
		async ({ rt, paths }) => {
			const stale = await rt.handleMemberRpc("w1", {
				kind: "deliver",
				requestId: "r-legacy-1",
				generation: 1,
				taskId,
				fields: { summary: "stale retry", reworkResponse: "already answered" },
				body: "stale retry",
				expectedVersion: 1,
			} satisfies DeliverRequest);
			expect(stale.ok, `a legacy row cannot verify a retry, so nothing may be written: ${stale.text}`).toBe(false);
			expect(stale.text).toMatch(/no content digest/i);
			expect(readTaskLedger(paths).get(taskId)?.deliverableVersion).toBe(2);
			expect(existsSync(memberDeliverableFile(paths, "w1", taskId, 3, 1)), "no duplicate version may be allocated").toBe(false);
			// The legitimate next submission from a refreshed view (expectedVersion === committedVersion) is unaffected.
			const next = await rt.handleMemberRpc("w1", {
				kind: "deliver",
				requestId: "r-legacy-2",
				generation: 1,
				taskId,
				fields: { summary: "next round", reworkResponse: "addresses the rework item" },
				body: "next round",
				expectedVersion: 3,
			} satisfies DeliverRequest);
			expect(next.ok, `the authoritative next submission must still land: ${next.text}`).toBe(true);
			expect(next.details?.version).toBe(3);
		},
	);
});

it("receipt recovery: a committed deliverable whose receipt never left is re-notified exactly once by the replay", async () => {
	const taskId = "t-receipt-recovery";
	const payload = { kind: "deliver", generation: 1, taskId, fields: { summary: "recover me" }, body: "recover me", expectedVersion: 0 } as const;
	const receipts: string[] = [];
	const { dir, paths, team } = freshProject("deliver-authority-receipt-recovery");
	hireMembers(team, paths, [{ name: "w1", codename: "Lin", role: "worker", department: "" }]);
	seedTask(paths, taskId, { state: "active" });
	saveTeam(paths, team);
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "sess-receipt-recovery",
		idleCoalesceMs: 0,
		deliverToBoss: (text: string) => {
			receipts.push(text);
		},
		onWarning: () => {},
	});
	trackRuntime(rt);
	rt.start();
	try {
		const first = await rt.handleMemberRpc("w1", { ...payload, requestId: "r-rec-1" });
		expect(first.ok, first.text).toBe(true);
		expect(receipts.length, "the normal commit must route one receipt").toBe(1);
		expect(readTaskLedger(paths).get(taskId)?.deliverableReceiptPending, "a routed receipt clears the marker").toBeUndefined();
		// Simulate the crash window: committed ledger row, receipt not routed (process died between commit and notification).
		const row = readTaskLedger(paths).get(taskId)!;
		row.deliverableReceiptPending = true;
		writeTaskLedger(paths, new Map([[taskId, row]]));
		receipts.length = 0;
		const replay = await rt.handleMemberRpc("w1", { ...payload, requestId: "r-rec-2" });
		expect(replay.ok, replay.text).toBe(true);
		expect(replay.details?.replayed, "the committed version is replayed, not rewritten").toBe(true);
		expect(receipts.length, "the interrupted receipt must be recovered exactly once").toBe(1);
		expect(receipts[0]).toContain("receipt recovered");
		expect(receipts[0]).toContain("[deliver v1 from Lin]");
		expect(receipts[0]).toContain("submitted for acceptance");
		expect(readTaskLedger(paths).get(taskId)?.deliverableReceiptPending, "the recovered receipt clears the marker").toBeUndefined();
		// A further identical replay must not notify again.
		const again = await rt.handleMemberRpc("w1", { ...payload, requestId: "r-rec-3" });
		expect(again.ok, again.text).toBe(true);
		expect(again.details?.version).toBe(1);
		expect(receipts.length, "no duplicate notification may be sent").toBe(1);
		expect(existsSync(memberDeliverableFile(paths, "w1", taskId, 2, 1))).toBe(false);
	} finally {
		rt.stop();
	}
});

it("stale-view retry of an older body: a differing digest with expectedVersion behind the committed version is refused, the fresh next version still lands", async () => {
	// Same class as the legacy-row gap: v1 (body A) and v2 (body B) are committed, then a stale retry of body A arrives with `expectedVersion` 1.
	// Its digest differs from v2's, so allocating "the next version" would persist a third copy of body A.
	const taskId = "t-stale-body";
	const bodyA = { summary: "body A", body: "body A" } as const;
	await deliverProject(
		"deliver-authority-stale-body",
		(paths) => seedTask(paths, taskId, { state: "active" }),
		async ({ rt, paths }) => {
			const v1 = await rt.handleMemberRpc("w1", {
				kind: "deliver",
				requestId: "r-stale-1",
				generation: 1,
				taskId,
				fields: { summary: bodyA.summary },
				body: bodyA.body,
				expectedVersion: 0,
			} satisfies DeliverRequest);
			expect(v1.ok, v1.text).toBe(true);
			const v2 = await rt.handleMemberRpc("w1", {
				kind: "deliver",
				requestId: "r-stale-2",
				generation: 1,
				taskId,
				fields: { summary: "body B", reworkResponse: "addresses the rework item" },
				body: "body B",
				expectedVersion: 2,
			} satisfies DeliverRequest);
			expect(v2.ok, v2.text).toBe(true);
			expect(v2.details?.version).toBe(2);
			const staleRetry = await rt.handleMemberRpc("w1", {
				kind: "deliver",
				requestId: "r-stale-3",
				generation: 1,
				taskId,
				fields: { summary: bodyA.summary, reworkResponse: "already answered" },
				body: bodyA.body,
				expectedVersion: 1,
			} satisfies DeliverRequest);
			expect(staleRetry.ok, `a stale retry of an older body must not be persisted again: ${staleRetry.text}`).toBe(false);
			expect(staleRetry.text).toMatch(/differs from the committed version/i);
			expect(staleRetry.text, "host refusals must not name the internal expectedVersion wire field").not.toContain("expectedVersion");
			expect(existsSync(memberDeliverableFile(paths, "w1", taskId, 3, 1)), "no duplicate copy of an older body may land").toBe(false);
			expect(readTaskLedger(paths).get(taskId)?.deliverableVersion).toBe(2);
			// The deliberate next submission from a refreshed view is untouched by this guard.
			const next = await rt.handleMemberRpc("w1", {
				kind: "deliver",
				requestId: "r-stale-4",
				generation: 1,
				taskId,
				fields: { summary: "body C", reworkResponse: "second round" },
				body: "body C",
				expectedVersion: 3,
			} satisfies DeliverRequest);
			expect(next.ok, next.text).toBe(true);
			expect(next.details?.version).toBe(3);
		},
	);
});

it("pointer integrity: a committed path replaced by a symlink is refused instead of reported as Delivered", async () => {
	// Red/green: `statSync` follows links, so pointing the recorded path at any regular file looked "intact" and answered "Delivered v1".
	const taskId = "t-symlink-pointer";
	const payload = { summary: "linked body" } as const;
	await deliverProject(
		"deliver-authority-symlink-pointer",
		(paths) => seedTask(paths, taskId, { state: "active", deliverableVersion: 0 }),
		async ({ rt, paths }) => {
			const commit = await rt.handleMemberRpc("w1", {
				kind: "deliver",
				requestId: "r-link-1",
				generation: 1,
				taskId,
				fields: payload,
				body: "linked body",
				expectedVersion: 1,
			} satisfies DeliverRequest);
			expect(commit.ok, commit.text).toBe(true);
			const committed = memberDeliverableFile(paths, "w1", taskId, 1, 1);
			const decoy = join(paths.projectRoot, "decoy-deliverable.md");
			writeFileSync(decoy, readFileSync(committed, "utf8"), "utf8");
			rmSync(committed);
			symlinkSync(decoy, committed);
			const retry = await rt.handleMemberRpc("w1", {
				kind: "deliver",
				requestId: "r-link-2",
				generation: 1,
				taskId,
				fields: payload,
				body: "linked body",
				expectedVersion: 1,
			} satisfies DeliverRequest);
			expect(retry.ok, `a symlinked pointer must never answer Delivered: ${retry.text}`).toBe(false);
			expect(retry.text, `the refusal must name the link: ${retry.text}`).toMatch(/symbolic link/i);
			expect(existsSync(memberDeliverableFile(paths, "w1", taskId, 2, 1)), "no new version may be allocated").toBe(false);
		},
	);
});

it("pointer integrity: a committed file rewritten in place no longer verifies as the committed submission", async () => {
	// Red/green: the recorded digest came from the ledger alone, so a same-named file with different bytes still replayed as "Delivered v1".
	const taskId = "t-tampered-pointer";
	const payload = { summary: "original body" } as const;
	await deliverProject(
		"deliver-authority-tampered-pointer",
		(paths) => seedTask(paths, taskId, { state: "active", deliverableVersion: 0 }),
		async ({ rt, paths }) => {
			const commit = await rt.handleMemberRpc("w1", {
				kind: "deliver",
				requestId: "r-tamper-1",
				generation: 1,
				taskId,
				fields: payload,
				body: "original body",
				expectedVersion: 1,
			} satisfies DeliverRequest);
			expect(commit.ok, commit.text).toBe(true);
			const committed = memberDeliverableFile(paths, "w1", taskId, 1, 1);
			writeFileSync(committed, `${readFileSync(committed, "utf8")}\nTAMPERED-CONTENT\n`, "utf8");
			const retry = await rt.handleMemberRpc("w1", {
				kind: "deliver",
				requestId: "r-tamper-2",
				generation: 1,
				taskId,
				fields: payload,
				body: "original body",
				expectedVersion: 1,
			} satisfies DeliverRequest);
			expect(retry.ok, `a rewritten pointer must never answer Delivered: ${retry.text}`).toBe(false);
			expect(retry.text, `the refusal must name the content mismatch: ${retry.text}`).toMatch(/no longer carries the committed content/i);
			expect(existsSync(memberDeliverableFile(paths, "w1", taskId, 2, 1)), "no new version may be allocated").toBe(false);
		},
	);
});

it("legacy row without digest: an identical retry at the committed version is still refused, so no duplicate version is written", async () => {
	// Red/green: a legacy row cannot prove content equality, so even `expectedVersion === committedVersion` with the same body must fail closed.
	const taskId = "t-legacy-same-version";
	await deliverProject(
		"deliver-authority-legacy-same-version",
		(paths) => {
			const v2 = memberDeliverableFile(paths, "w1", taskId, 2, 1);
			mkdirSync(join(v2, ".."), { recursive: true });
			writeFileSync(v2, "LEGACY-V2-BODY", "utf8");
			seedTask(paths, taskId, { state: "pending_review", deliverableVersion: 2, deliverablePath: v2, reworkCount: 1 });
		},
		async ({ rt, paths }) => {
			const retry = await rt.handleMemberRpc("w1", {
				kind: "deliver",
				requestId: "r-legacy-same-1",
				generation: 1,
				taskId,
				fields: { summary: "LEGACY-V2-BODY", reworkResponse: "already answered" },
				body: "LEGACY-V2-BODY",
				expectedVersion: 2,
			} satisfies DeliverRequest);
			expect(retry.ok, `an unverifiable legacy retry must be refused: ${retry.text}`).toBe(false);
			expect(existsSync(memberDeliverableFile(paths, "w1", taskId, 3, 1)), "no duplicate version may be allocated").toBe(false);
			expect(readTaskLedger(paths).get(taskId)?.deliverableVersion).toBe(2);
		},
	);
});

it("pending_review guard: an already reported-done pending_review task cannot be overwritten without reworkResponse even when deliverableVersion is 0", async () => {
	const taskId = "t-reported-pending";
	await deliverProject(
		"deliver-authority-reported-pending",
		(paths) => seedTask(paths, taskId, { state: "pending_review", reportedDone: true, lastReportText: "earlier done report" }),
		async ({ rt, paths }) => {
			const hijack = await rt.handleMemberRpc("w1", {
				kind: "deliver",
				requestId: "r-hijack-1",
				generation: 1,
				taskId,
				fields: { summary: "unrelated review verdict" },
				body: "unrelated review verdict",
				expectedVersion: 1,
			} satisfies DeliverRequest);
			expect(hijack.ok, `must refuse overwriting a reported-done pending_review task without reworkResponse: ${hijack.text}`).toBe(false);
			expect(hijack.text).toMatch(/reworkResponse/i);
			expect(existsSync(memberDeliverableFile(paths, "w1", taskId, 1, 1))).toBe(false);
			expect(readTaskLedger(paths).get(taskId)?.lastReportText).toBe("earlier done report");
		},
	);
});
