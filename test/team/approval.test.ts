import { afterEach, expect, it, vi } from "vitest";
import * as __load0 from "../../src/extension/steward.ts";
import { stewardPaths } from "../../src/project/paths.ts";
import * as __load1 from "../../src/team/approval.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import * as runtimeModule from "../../src/workflow/runtime.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { DEFAULT_CONFIG } from "../../src/team/types.ts";
import { spawnProbe } from "../helpers/child-probe.ts";

import type { ChildProcess } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import {
	tmpdir,
} from "node:os";
import {
	dirname,
	join,
} from "node:path";
import { fileURLToPath } from "node:url";

// Three behaviours of the first-time teaming approval (contract: processable after a restart, still blocking after a rejection, released once the hire is approved).
/** Bounded wait for the child process to write `ready` (12s cap, matching the old runner's waitForChildFile). */
async function waitForFile(path: string, child: ChildProcess): Promise<void> {
	const deadline = Date.now() + 12_000;
	while (Date.now() < deadline) {
		if (existsSync(path)) return;
		if (child.exitCode !== null || child.signalCode !== null) throw new Error(`child exited early (${child.exitCode ?? child.signalCode}) and never wrote ${path}`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	throw new Error(`timed out waiting for the child process to write ${path}`);
}

/** The rest of this file's cases bring their own `try/finally`; these two miss it, so `afterEach` deletes them after registering. */
const leftoverDirs: string[] = [];
const trackTemp = (dir: string): string => {
	leftoverDirs.push(dir);
	return dir;
};
afterEach(() => {
	for (const dir of leftoverDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});


/** Seed a legacy pending approval request on disk (new hires within maxTeamSize are admitted directly). */
let seededCounter = 0;
function seedPending(
	paths: ReturnType<typeof stewardPaths>,
	members: __load1.HireRequestMember[],
	opts: Partial<Pick<__load1.HireRequest, "id" | "first" | "reason" | "requestedAt">> = {},
): __load1.HireRequest {
	const request: __load1.HireRequest = {
		version: 1,
		id: opts.id ?? `hire-seeded-${++seededCounter}`,
		kind: "hire",
		status: "pending",
		requestedAt: opts.requestedAt ?? Date.now(),
		reason: opts.reason ?? "first hire requires user approval",
		first: opts.first ?? true,
		members,
	};
	__load1.saveApproval(paths, request);
	return request;
}

it("Gate: while an empty team is pending approval or unfinished subordinate tasks remain, the Boss root task finish_task(done) is blocked", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-fin-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	const missing = await runtime.finishTask("boss", "t-missing", { outcome: "done" });
	expect(!missing.ok, "a non-existent root task must not be closed").toBeTruthy();
	const rootTask = await runtime.createTask("boss", "tidy up the repo docs");
	seedPending(paths, [{ name: "w1", codename: "Sam", role: "worker", department: "" }]);
	expect(runtime.pendingApproval(), "a legacy pending approval request should be recognized").toBeTruthy();
	const whilePending = await runtime.finishTask("boss", rootTask.taskId, { outcome: "done" });
	expect(!whilePending.ok && /user approval/.test(whilePending.message), `the root task must not be closed while approval is pending: ${whilePending.message}`).toBeTruthy();
	await runtime.approveHire();
	const closed = await runtime.finishTask("boss", rootTask.taskId, { outcome: "done" });
	expect(closed.ok, `after approval and with no open child tasks the root task should close: ${closed.message}`).toBeTruthy();
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

it("Approval: a corrupt file is reported, its bytes are backed up, and a later hire replaces it with a fresh request", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-approval-corrupt-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const corrupt = '{"kind":"hire","status":"pending",';
	writeFileSync(paths.approval, corrupt);
	const warnings: string[] = [];
	const { loadApproval, reconcileApproval } = __load1;
	try {
		expect(reconcileApproval(paths, DEFAULT_CONFIG, warnings), "a corrupt request must be treated as no request").toBe(undefined);
		expect(warnings.length, `the corruption must be reported: ${warnings.join(" | ")}`).toBe(1);
		expect(warnings[0], "the warning must name the backup copy").toMatch(/approval request unreadable; bad bytes backed up at .*approval\.json\.corrupt-/);
		const quarantined = readdirSync(dirname(paths.approval)).filter((name) => name.startsWith("approval.json.corrupt-"));
		expect(quarantined.length, "exactly one backup copy should be kept").toBe(1);
		expect(quarantined[0], "the copy is named after the content hash").toMatch(/approval\.json\.corrupt-[0-9a-f]{8}$/);
		expect(readFileSync(join(dirname(paths.approval), quarantined[0]!), "utf8"), "the corrupt bytes must survive for diagnosis").toBe(corrupt);
		expect(existsSync(paths.approval), "the original is never moved, so a concurrent writer's request cannot be stolen").toBe(true);
		expect(readFileSync(paths.approval, "utf8"), "the unreadable bytes stay at the original path until a writer replaces them").toBe(corrupt);

		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			writeFileSync(paths.approval, '{"broken":');
			expect(loadApproval(paths), "a caller without a warning sink still gets no request").toBe(undefined);
			expect(warn, "the default path must not swallow the warning").toHaveBeenCalledTimes(1);
			expect(String(warn.mock.calls[0]?.[0]), "the stderr fallback names the corruption").toMatch(/approval request unreadable/);
		} finally {
			warn.mockRestore();
		}

		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		try {
			seedPending(paths, [{ name: "after-corrupt", role: "worker", department: "" }]);
			expect(runtime.pendingApproval()?.members[0]?.name, "a fresh request replaces the corrupt file and carries the new member").toBe("after-corrupt");
			const approved = await runtime.approveHire();
			expect(approved.ok, `the fresh request should approve cleanly: ${approved.message}`).toBe(true);
			const hired = await runtime.hire([{ name: "direct-after-corrupt", role: "worker", department: "" }]);
			expect(hired.status, `subsequent hires within maxTeamSize admit directly: ${hired.message}`).toBe("admitted");
		} finally {
			runtime.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("Approval: the first batch is persisted and still pending after a restart", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-approval-a-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const seeded = seedPending(paths, [{ name: "a1", codename: "Sam", role: "worker", department: "docs" }]);
	const first = new StewardRuntime({
		cwd: dir,
		deliverToBoss: () => {},
	});
	const pending = first.pendingApproval()!;
	expect(pending && pending.first && pending.id === seeded.id, "a persisted first-batch request should remain pending").toBeTruthy();
	expect(pending.members.length === 1 && pending.members[0]!.name === "a1", "the request must carry the full member list").toBeTruthy();
	// Really written to disk (a restart trusts files only)
	expect(existsSync(paths.approval), `the request should be persisted to ${paths.approval}`).toBeTruthy();
	const raw = JSON.parse(readFileSync(paths.approval, "utf8"));
	expect(raw.status, `the persisted status should be pending, got ${raw.status}`).toBe("pending");
	first.stop();

	const { default: install } = __load0;
	type Handler = (event: unknown, ctx: unknown) => unknown;
	const handlers = new Map<string, Handler>();
	const api = {
		on: (name: string, handler: Handler) => {
			handlers.set(name, handler);
		},
		registerCommand() {},
		registerTool() {},
	};
	install(api as unknown as Parameters<typeof install>[0]);
	const restored: string[] = [];
	const ctx = {
		cwd: dir,
		hasUI: true,
		ui: {
			select: async (title: string, choices: string[]) => {
				restored.push(title);
				return choices[0];
			},
			notify() {},
		},
		sessionManager: { getBranch: () => [] },
	};
	await handlers.get("session_start")!({ type: "session_start", reason: "startup" }, ctx);
	await new Promise((resolve) => setImmediate(resolve));
	expect(restored.length === 1 && restored[0]!.includes(pending.id), "after restart the same request should open automatically").toBeTruthy();
	expect(loadTeam(paths).members.a1, "after approval the member should be on the roster").toBeTruthy();
	expect(JSON.parse(readFileSync(paths.approval, "utf8")).status, "the persisted status should be updated to approved").toBe("approved");
	await handlers.get("session_shutdown")!({ type: "session_shutdown" }, ctx);
	rmSync(dir, { recursive: true, force: true });
});

it("Approval: cross-process submission and decision are serialized on the same batch", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-approval-process-"));
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	const { paths } = runtime;
	async function compete(action: string, contender: () => Promise<void>) {
		const ready = join(paths.root, `${action}-ready`);
		const release = join(paths.root, `${action}-release`);
		const probe = spawnProbe(fileURLToPath(new URL("./probes/approval-race.ts", import.meta.url)), {
			args: [dir, ready, release, action],
		});
		try {
			await waitForFile(ready, probe.child);
			await contender();
		} finally {
			writeFileSync(release, "release");
			expect((await probe.done).code, `the child process failed to save ${action}`).toBe(0);
		}
	}
	try {
		await compete("submit", async () => {
			await runtime.hire([{ name: "second", role: "worker" }]);
			expect(!existsSync(paths.approval), "while the first batch is being written, another process must not add a request").toBeTruthy();
		});
		const request = runtime.pendingApproval()!;
		expect(request?.members[0]!.name, "the first batch was saved with its member list intact").toBe("first");
		await compete("reject", async () => {
			expect(!(await runtime.approveHire(request.id)).ok, "while the rejection is being written, another process must not approve the same batch").toBeTruthy();
		});
		const rejected = JSON.parse(readFileSync(paths.approval, "utf8"));
		expect(rejected.id === request.id && rejected.status === "rejected" && Object.keys(loadTeam(paths).members).length === 0, "the terminal state must match the roster").toBeTruthy();
		seedPending(paths, [{ name: "later", role: "worker", department: "" }]);
		const next = runtime.pendingApproval()!;
		expect(next && next.id !== request.id, "a new batch request should be created").toBeTruthy();
		expect(!runtime.rejectHire("stale dialog", request.id).ok && !(await runtime.approveHire(request.id)).ok, "neither a stale approval nor a stale rejection may act on the new request").toBeTruthy();
		expect(runtime.pendingApproval()?.id, "a stale decision must not affect the new request").toBe(next.id);
		await compete("approve", async () => {
			expect(loadTeam(paths).members.later?.hireRequestId, "before the approved terminal state is persisted, the roster already records the approved batch").toBe(next.id);
			expect(!runtime.rejectHire("concurrent rejection", next.id).ok, "once the roster is committed, another process must not overwrite that batch's terminal state").toBeTruthy();
		});
		expect(runtime.pendingApproval() === undefined && runtime.lastRequest?.status === "approved" && runtime.lastRequest?.id === next.id, "the approved terminal state matches the admitted batch").toBeTruthy();
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("Approval: legacy requests without version converge by name + hire time, and member field changes no longer stay pending forever", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-approval-legacy-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	seedPending(paths, [{ name: "legacy1", codename: "Sam", role: "worker", department: "docs" }]);
	expect(runtime.pendingApproval(), "the legacy batch should start pending approval").toBeTruthy();
	// Simulate a pre-upgrade old request: no version and no hireRequestId; the member is already on the roster, but codename/role/department were changed later.
	const legacy = JSON.parse(readFileSync(paths.approval, "utf8"));
	delete legacy.version;
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "legacy1", codename: "Sam", role: "worker", department: "docs" }]);
	team.members.legacy1!.codename = "Sam A";
	team.members.legacy1!.role = "reviewer";
	team.members.legacy1!.department = "quality";
	saveTeam(paths, team);
	writeFileSync(paths.approval, JSON.stringify(legacy, null, 2));
	const restarted = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	expect(restarted.pendingApproval(), "a legacy request should converge once the roster and hire time match; it must not stay pending forever").toBe(undefined);
	expect(JSON.parse(readFileSync(paths.approval, "utf8")).status, "after convergence approved should be persisted").toBe("approved");
	runtime.stop();
	restarted.stop();
	rmSync(dir, { recursive: true, force: true });
});

it("Approval: reconciling a legacy request does not mistake a same-name member re-hired into a new batch for this batch already admitted", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-approval-legacy-rehire-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	let restarted;
	try {
		seedPending(paths, [{ name: "rehire", codename: "Rex", role: "worker", department: "docs" }]);
		// A pre-upgrade old request: no version; the member with the same name in the roster was re-registered elsewhere (in a new batch).
		const legacy = JSON.parse(readFileSync(paths.approval, "utf8"));
		delete legacy.version;
		expect(legacy.status, "precondition: this batch should first be persisted as a pending request").toBe("pending");
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "rehire", codename: "Ria", role: "worker", department: "quality" }]);
		// The new code always writes a batch number when approving: the join time is later than this request, but the batch number belongs elsewhere.
		team.members.rehire!.hireRequestId = "hire-other-batch";
		saveTeam(paths, team);
		writeFileSync(paths.approval, JSON.stringify(legacy, null, 2));
		restarted = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
		const pending = restarted.pendingApproval();
		expect(pending, "a same-name member re-admitted elsewhere must not make the legacy request converge to approved").not.toBe(undefined);
		expect(pending!.id === legacy.id && pending!.status === "pending", `this batch should still be pending: ${JSON.stringify(pending)}`).toBeTruthy();
		expect(JSON.parse(readFileSync(paths.approval, "utf8")).status, "the legacy request on disk must not be changed to approved automatically").toBe("pending");
	} finally {
		restarted?.stop();
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("Approval: changes another instance makes to the approval file are visible on disk read; a request with no department is approved as direct to boss", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-appr2-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const a = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	seedPending(paths, [{ name: "w1", codename: "Yan", role: "worker", department: "" }]);
	expect(a.pendingApproval(), "the seeded batch should be pending on disk").toBeTruthy();
	// Hand-edit the approval file to approved (simulating another instance or the user approving it): the old implementation only read the in-memory cache and hung forever.
	const file = JSON.parse(readFileSync(paths.approval, "utf8"));
	file.status = "approved";
	file.decidedAt = Date.now();
	writeFileSync(paths.approval, JSON.stringify(file, null, 2));
	const b = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	expect(b.pendingApproval(), "the disk says approved, so this instance must not still see a pending request").toBe(undefined);
	expect(!/pending request opens the approval panel/i.test(b.firstBatchBlock() ?? ""), "after approval the pending-approval panel must not be mentioned again (but an empty roster still requires hiring)").toBeTruthy();
	// When the persisted request has no department, approving falls back to "directly under boss" and must not be rejected wholesale by general.
	const bare = JSON.parse(readFileSync(paths.approval, "utf8"));
	for (const member of bare.members) delete member.department;
	bare.status = "pending";
	writeFileSync(paths.approval, JSON.stringify(bare, null, 2));
	const c = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	const approved = await c.approveHire();
	expect(approved.ok, `a request with no department should be approvable: ${approved.message}`).toBeTruthy();
	expect(loadTeam(paths).members.w1!.department, "no department = direct to boss").toBe("");
	expect(b.firstBatchBlock(), "after another instance approves and admits, this instance should refresh the roster and unblock immediately").toBe(undefined);
	a.stop();
	b.stop();
	c.stop();
	rmSync(dir, { recursive: true, force: true });
});

it("Approval: recheck the first-batch flag against the current roster and restore the approved terminal state", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-approval-first-"));
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	const { paths } = runtime;
	try {
		seedPending(paths, [{ name: "candidate", role: "worker", department: "" }]);
		const original = runtime.pendingApproval()!;
		expect(original?.first, "the request submitted on an empty team is the first batch").toBeTruthy();
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "prior", role: "worker", department: "" }]);
		saveTeam(paths, team);
		const pending = runtime.pendingApproval();
		expect(pending?.id === original!.id && !pending!.first && !pending.reason.includes("first hire"), "after the roster changed the request should show as non-first-batch").toBeTruthy();

		expect((await runtime.approveHire(original.id)).ok, "the user can still approve the same submitted batch").toBeTruthy();
		const approved = JSON.parse(readFileSync(paths.approval, "utf8"));
		expect(approved.status === "approved" && !approved.first && !approved.reason.includes("first hire"), "approval should persist the first-batch flag and reason from the roster at submission time").toBeTruthy();
		writeFileSync(paths.approval, JSON.stringify(original));
		expect(runtime.pendingApproval() === undefined && runtime.lastRequest?.status === "approved" && !runtime.lastRequest?.first, "when restoring the terminal state from the roster, members from the same batch must not skew the first-batch flag").toBeTruthy();

		delete approved.decidedAt;
		writeFileSync(paths.approval, JSON.stringify(approved));
		const { loadApproval } = __load1;
		expect(loadApproval(paths), "a record missing the decision time must not count as a valid approval").toBe(undefined);
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("Approval: after a rejection, implementation and dispatch stay blocked and the team stays empty", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-approval-b-")));
	const paths = stewardPaths(dir);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	runtime.start();
	runtime.setTask("tidy up the repo docs");
	const rootTask = await runtime.createTask("boss", "tidy up the repo docs");
	expect(rootTask.taskId, "the Boss should be able to create its own root task").toBeTruthy();
	seedPending(paths, [{ name: "a1", codename: "Sam", role: "worker", department: "docs" }]);
	expect(runtime.pendingApproval(), "there should be a request waiting for approval").toBeTruthy();

	// While awaiting approval: file edits, dispatches and wrap-ups are all blocked (only read-only research is let through).
	const blocked = runtime.blockedFromEditing() ?? "";
	expect(/user approval/i.test(blocked), `while approval is pending, edits should be blocked with a reason: ${blocked}`).toBeTruthy();
	expect(/team is not formed|first members/i.test(blocked) || /user to handle the approval/i.test(blocked), `the block message should point at team-formation approval: ${blocked}`).toBeTruthy();
	expect(runtime.blockedByDraft(), "while approval is pending, talk/hire must be blocked too").not.toBe(undefined);
	let talked = false;
	try {
		await runtime.talk("a1", "start working");
		talked = true;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		expect(/unknown member/.test(message), `dispatching now only yields "no such member": ${message}`).toBeTruthy();
	}
	expect(!talked, "dispatching into an empty team must not succeed").toBeTruthy();

	// The user rejects: a terminal state, still blocking.
	const rejected = runtime.rejectHire("this staffing plan does not fit");
	expect(rejected.ok, `rejection should succeed, got: ${rejected.message}`).toBeTruthy();
	expect(runtime.pendingApproval(), "after rejection there should be no pending request").toBe(undefined);
	expect(JSON.parse(readFileSync(paths.approval, "utf8")).status, "the persisted status should be updated to rejected").toBe("rejected");
	expect(runtime.blockedFromEditing(), "edits must still be blocked after a rejection").not.toBe(undefined);
	expect(Object.keys(runtime.team.members).length, "after rejection the team should still be empty").toBe(0);
	const again = await runtime.hire([{ name: "a1", codename: "Sam", role: "worker", department: "docs" }]);
	expect(again.ok && again.status === "admitted" && !runtime.pendingApproval(), "a subsequent hire within maxTeamSize admits directly").toBeTruthy();
	expect(Object.keys(runtime.team.members).length, "after direct admission the team has 1 member").toBe(1);
	runtime.stop();
});

it("Approval: after approval and admission the boss can personally execute any step of the plan", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-approval-c-")));
	const paths = stewardPaths(dir);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => runtime.lines() });
	runtime.start();
	runtime.setTask("tidy up the repo docs");
	await runtime.createTask("boss", "tidy up the repo docs");
	seedPending(paths, [{ name: "a1", codename: "Sam", role: "worker", department: "docs" }]);
	const request = runtime.pendingApproval()!;
	const approved = await runtime.approveHire();
	expect(approved.ok, `approval should succeed: ${approved.message}`).toBeTruthy();
	expect(JSON.parse(readFileSync(paths.approval, "utf8")).status, "a UI refresh must not overwrite this approval's terminal state").toBe("approved");
	// Simulate exiting right after the roster was written but before the approval terminal state was written.
	writeFileSync(paths.approval, JSON.stringify(request));
	const restarted = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	expect(!restarted.pendingApproval() && restarted.lastRequest?.status === "approved" && restarted.lastRequest.first, "the approved terminal state and first-batch flag are restored from the admitted first batch").toBeTruthy();
	restarted.stop();
	// After registration: file writes are no longer blocked, and the "acting without a plan" reminder no longer lights up.
	expect(runtime.blockedFromEditing(), `after approval, edits should be unblocked: ${runtime.blockedFromEditing()}`).toBe(undefined);
	expect(!runtime.shouldWarnSelfEdit(), "with the plan confirmed, self-editing must not raise the selfEdit warning").toBeTruthy();
	expect(runtime.canEditFiles(), "after approval the boss should be able to execute personally").toBeTruthy();
	// Approving twice: no duplicate registration and no throw.
	const twice = await runtime.approveHire();
	expect(!twice.ok, "approving again with no pending request should be gently rejected").toBeTruthy();
	expect(Object.keys(runtime.team.members).length, "approving twice must not admit twice").toBe(1);
	runtime.stop();
});
