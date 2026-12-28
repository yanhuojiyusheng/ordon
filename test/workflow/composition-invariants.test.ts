/**
 * Cross-mechanism composition invariant suite (`test/workflow/composition-invariants.test.ts`).
 *
 * Guards the seams where multiple legal runtime mechanisms interact:
 * 1. Read-only purity & `preview ≡ execute` equivalence (zero disk mutation on previews/reads;
 *    transfer preview rework hints === live `create_wf({ wfId })` dispatchability; settlement preview === actual quiescence).
 * 2. Legal state → Doctor no-op & repair idempotency (`doctor(legal) = 0 findings`, `fix(fix(S)) = fix(S)`).
 * 3. Restart / reload durability & Host ≡ Rack parity (`transfer → reload`, `pause → restart → resume`).
 * 4. Partial failure → byte-identical rollback → clean reload (multi-worktree transfer mid-batch failure).
 * 5. End-to-end composed chains (`snapshot → run + Explorer → hold → release → merge`;
 *    `loop block → update_wf(extendCycles) → awaiting_settlement → update_wf(append check) → finish_wf(merge)`).
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { pauseStateFile, stewardPaths, type StewardPaths } from "../../src/project/paths.ts";
import { readMemberTasksFromDisk } from "../../src/rack/member-tasks.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { createDeptTool } from "../../src/tools/boss/dept.ts";
import { createWorktreeTool } from "../../src/tools/boss/worktree.ts";
import type { DeliverableVerdict } from "../../src/workflow/deliverable.ts";
import { mutateWorkflowLedger, readWorkflowLedgerStrict } from "../../src/workflow/graph-store.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { inspectRuntimeStateForHost, reconcileRuntimeStateForHost } from "../../src/workflow/state-reconcile.ts";
import { readTaskVerification } from "../../src/workflow/verification-store.ts";
import type { GetWfJsonSnapshot } from "../../src/workflow/wf-snapshot.ts";
import { headTreeOf } from "../../src/workflow/worktree.ts";
import { freshTemplateRepo, trackRuntime } from "../helpers/fixture.ts";

// ---------------------------------------------------------------------------
// Reusable Oracles & Harness Helpers
// ---------------------------------------------------------------------------

function sha256File(filePath: string): string | null {
	if (!existsSync(filePath)) return null;
	return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function canonicalizeJson(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(canonicalizeJson);
	if (value && typeof value === "object") {
		const sorted: Record<string, unknown> = {};
		for (const key of Object.keys(value as Record<string, unknown>).sort()) {
			const v = (value as Record<string, unknown>)[key];
			if (v !== undefined) sorted[key] = canonicalizeJson(v);
		}
		return sorted;
	}
	return value;
}

function sha256TeamNormalized(filePath: string): string | null {
	if (!existsSync(filePath)) return null;
	const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>;
	delete parsed.revision;
	return createHash("sha256").update(JSON.stringify(canonicalizeJson(parsed))).digest("hex");
}

/**
 * Byte-level digest of all core Steward durable ledgers (`team.json`, `workflows.json`,
 * `tasks.json`, `pause.json`, and every `worktree-index/*.json`).
 * Pass `{ ignoreTeamRevision: true }` for rollback assertions where `saveTeamNow` intentionally
 * increments `team.revision` monotonically to invalidate Rack caches while restoring all team content.
 */
function captureStateDigest(
	paths: StewardPaths,
	options?: { ignoreTeamRevision?: boolean },
): Record<string, string | null> {
	const out: Record<string, string | null> = {
		"team.json": options?.ignoreTeamRevision ? sha256TeamNormalized(paths.team) : sha256File(paths.team),
		"workflows.json": sha256File(join(paths.root, "workflows.json")),
		"tasks.json": sha256File(join(paths.root, "tasks.json")),
		"pause.json": sha256File(pauseStateFile(paths)),
	};
	const wtIndexDir = join(paths.root, "worktree-index");
	if (existsSync(wtIndexDir)) {
		const files = readdirSync(wtIndexDir).filter((f) => f.endsWith(".json")).sort();
		for (const f of files) {
			out[`worktree-index/${f}`] = sha256File(join(wtIndexDir, f));
		}
	}
	return out;
}

function runtimeHostOf(rt: StewardRuntime): Parameters<typeof inspectRuntimeStateForHost>[0] {
	return (rt as unknown as { host: Parameters<typeof inspectRuntimeStateForHost>[0] }).host;
}

function runtimeHooksOf(rt: StewardRuntime): Parameters<typeof reconcileRuntimeStateForHost>[1] {
	return (
		rt as unknown as { workflowEngineHooks(): Parameters<typeof reconcileRuntimeStateForHost>[1] }
	).workflowEngineHooks();
}

/**
 * Oracle: asserts that a legal runtime state has zero Doctor findings, and running
 * `doctor --fix` twice in a row leaves every durable ledger byte-for-byte unchanged.
 */
async function assertDoctorCleanAndIdempotent(rt: StewardRuntime, paths: StewardPaths, label: string): Promise<void> {
	const host = runtimeHostOf(rt);
	const hooks = runtimeHooksOf(rt);
	const beforeDigest = captureStateDigest(paths);

	const inspected = inspectRuntimeStateForHost(host);
	expect(
		inspected.findings,
		`${label}: doctor inspect should report 0 findings on legal state`,
	).toEqual([]);

	const pass1 = await reconcileRuntimeStateForHost(host, hooks, { apply: true });
	expect(pass1.after.findings, `${label}: doctor --fix pass 1 findings`).toEqual([]);
	expect(captureStateDigest(paths), `${label}: doctor --fix pass 1 must not mutate legal state`).toEqual(beforeDigest);

	const pass2 = await reconcileRuntimeStateForHost(host, hooks, { apply: true });
	expect(pass2.after.findings, `${label}: doctor --fix pass 2 findings`).toEqual([]);
	expect(captureStateDigest(paths), `${label}: doctor --fix pass 2 must be idempotent`).toEqual(beforeDigest);
}

/** Oracle: asserts Host and Rack return identical structured `section: "templates"` JSON views. */
function assertHostRackTemplatesParity(
	rt: StewardRuntime,
	paths: StewardPaths,
	actor: string,
	role: string,
): GetWfJsonSnapshot {
	const hostSnap = JSON.parse(rt.getWfText(actor, { section: "templates", format: "json" })) as GetWfJsonSnapshot;
	const rackSnap = JSON.parse(
		readMemberTasksFromDisk(paths.root, actor, role, undefined, undefined, "templates", undefined, undefined, "json"),
	) as GetWfJsonSnapshot;
	expect(hostSnap.templates, `Host vs Rack templates parity for ${actor}`).toEqual(rackSnap.templates);
	return hostSnap;
}

async function waitFor(predicate: () => boolean, timeoutMs = 8_000, label = "condition"): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((r) => setTimeout(r, 20));
	}
	throw new Error(`Timed out waiting for: ${label}`);
}

function git(cwd: string, args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

interface ControlledRuntime {
	rt: StewardRuntime;
	deliverAs: (member: string, taskId: string, summary: string, verdict?: DeliverableVerdict) => void;
	releaseMember: (member: string, status?: "done" | "failed") => void;
	waitForRunning: (member: string) => Promise<void>;
}

function attachControlledPool(rt: StewardRuntime): ControlledRuntime {
	const gates = new Map<string, (outcome: { status: "done" | "failed"; text: string; error?: string }) => void>();
	const activeMembers = new Set<string>();

	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setContext = async () => {};
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => ({ confirmed: true });
	rt.pool.resetExplorerContext = async () => ({ ok: true, chars: 0, fellBack: false, skipped: true });
	rt.pool.resetMemberContext = async () => ({ ok: true, mode: "fresh", chars: 0, skipped: true });
	rt.pool.abort = async (member: string) => {
		const gate = gates.get(member);
		if (gate) {
			gates.delete(member);
			activeMembers.delete(member);
			gate({ status: "failed", text: "", error: "aborted" });
		}
	};
	rt.pool.runTask = async (member: string, _prompt: string, _timeoutMs?: number, signal?: AbortSignal) => {
		activeMembers.add(member);
		return await new Promise<{ status: "done" | "failed"; text: string; error?: string }>((resolve) => {
			const finish = (outcome: { status: "done" | "failed"; text: string; error?: string }) => {
				if (gates.get(member) === finish) gates.delete(member);
				activeMembers.delete(member);
				resolve(outcome);
			};
			gates.set(member, finish);
			const onAbort = () => finish({ status: "failed", text: "", error: "aborted" });
			if (signal?.aborted) onAbort();
			else signal?.addEventListener("abort", onAbort, { once: true });
		});
	};

	const deliverAs = (memberName: string, taskId: string, summary: string, verdict?: DeliverableVerdict): void => {
		const sender = rt.reload().members[memberName]!;
		const nextVer = (rt.assignedTasks.get(taskId)?.deliverableVersion ?? 0) + 1;
		const out = (
			rt as unknown as {
				delivery: {
					deliverDeliverable: (
						m: typeof sender,
						ev: {
							kind: "deliver";
							generation: number;
							taskId: string;
							expectedVersion?: number;
							fields: { summary: string; verdict?: DeliverableVerdict };
						},
					) => { ok: boolean; text?: string };
				};
			}
		).delivery.deliverDeliverable(sender, {
			kind: "deliver",
			generation: sender.generation ?? 1,
			taskId,
			expectedVersion: nextVer,
			fields: { summary, ...(verdict ? { verdict } : {}) },
		});
		expect(out.ok, out.text).toBe(true);
		const gate = gates.get(memberName);
		if (gate) {
			gates.delete(memberName);
			activeMembers.delete(memberName);
			gate({ status: "done", text: summary });
		}
	};

	const releaseMember = (memberName: string, status: "done" | "failed" = "done"): void => {
		const gate = gates.get(memberName);
		if (gate) {
			gates.delete(memberName);
			activeMembers.delete(memberName);
			gate({ status, text: status === "done" ? "done" : "failed", ...(status === "failed" ? { error: "failed" } : {}) });
		}
	};

	const waitForRunning = (memberName: string): Promise<void> =>
		waitFor(() => activeMembers.has(memberName), 8_000, `member ${memberName} running`);

	return { rt, deliverAs, releaseMember, waitForRunning };
}

function makeRuntime(dir: string, sessionId = "sess-inv"): ControlledRuntime {
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId,
		deliverToBoss: () => true,
		idleCoalesceMs: 0,
		useConfigNotifyCoalesce: false,
	});
	trackRuntime(rt);
	return attachControlledPool(rt);
}

// ---------------------------------------------------------------------------
// Pillar 1: Read-Only Purity & Preview ≡ Execute Equivalence
// ---------------------------------------------------------------------------

describe("composition invariants: Pillar 1 — read-only purity & preview ≡ execute", () => {
	it("all preview and read-only query surfaces leave durable ledgers 100% byte-identical", async () => {
		const dir = freshTemplateRepo("inv-readonly-purity");
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "an", codename: "An", role: "worker", department: "" },
			{ name: "exp1", codename: "Scout", role: "explorer", department: "" },
			{ name: "m1", codename: "Mia", role: "manager", department: "runtime" },
		]);
		saveTeam(paths, team);

		const ctrl = makeRuntime(dir);
		const { rt } = ctrl;
		const wf = await rt.createWf("boss", { target: "an", goal: "Initial change", writeScope: ["a.ts"] });
		expect(wf.ok && wf.wfId, wf.message).toBeTruthy();
		await ctrl.waitForRunning("an");
		await waitFor(() => Boolean(rt.worktreeOf(wf.wfId!)), 5_000, "wt ready");

		const digestBefore = captureStateDigest(paths);

		// Execute every read-only / preview operation back-to-back.
		const createPrev = await rt.createWf("boss", {
			nodes: {
				w: { target: "an", goal: "Preview only", writeScope: ["b.ts"] },
				r: { target: "exp1", independent: true, goal: "Review" },
			},
			edges: "w -> r",
			preview: true,
		});
		expect(createPrev.ok && createPrev.preview).toBe(true);

		const updatePrev = await rt.updateWf("boss", {
			wfId: wf.wfId!,
			nodes: { check: { run: ["echo ok"] } },
			addEdges: ["step -> check"],
			preview: true,
		});
		expect(updatePrev.ok, updatePrev.message).toBe(true);
		expect(updatePrev.message).toMatch(/preview/i);

		const transferPrev = await rt.transferToDepartment({
			department: "runtime",
			members: ["an"],
			workflows: [wf.wfId!],
			preview: true,
		});
		expect(transferPrev.ok && transferPrev.preview).toBe(true);

		rt.getWfText("boss", { section: "templates" });
		rt.getWfText("boss", { section: "templates", format: "json" });
		rt.getWfText("boss", { section: "decisions", detail: "compact" });
		rt.getWfText("boss", { section: "ready", format: "json" });
		rt.inspectWorktree(wf.wfId!, { detail: "summary" });
		inspectRuntimeStateForHost(runtimeHostOf(rt));
		assertHostRackTemplatesParity(rt, paths, "m1", "manager");

		expect(captureStateDigest(paths), "read-only/preview operations must not mutate any ledger").toEqual(digestBefore);
	});

	it.each([
		{
			label: "awaiting_settlement + boss-direct peer (no move) -> executable without rebind",
			wfStatus: "awaiting_settlement" as const,
			nodeTarget: "an",
			moveMembers: [] as string[],
			expectRebindWarning: false,
			expectReworkOk: true,
		},
		{
			label: "awaiting_settlement + receiving manager self-target -> warns & refuses live rework",
			wfStatus: "awaiting_settlement" as const,
			nodeTarget: "m1",
			moveMembers: [] as string[],
			expectRebindWarning: true,
			expectReworkOk: false,
		},
		{
			label: "blocked + receiving manager self-target -> warns & refuses live rework",
			wfStatus: "blocked" as const,
			nodeTarget: "m1",
			moveMembers: [] as string[],
			expectRebindWarning: true,
			expectReworkOk: false,
		},
		{
			label: "awaiting_settlement + cross-dept worker (not moved) -> warns & refuses live rework",
			wfStatus: "awaiting_settlement" as const,
			nodeTarget: "w_ops",
			moveMembers: [] as string[],
			expectRebindWarning: true,
			expectReworkOk: false,
		},
		{
			label: "awaiting_settlement + cross-dept worker (moved along) -> no warning & succeeds",
			wfStatus: "awaiting_settlement" as const,
			nodeTarget: "w_ops",
			moveMembers: ["w_ops"],
			expectRebindWarning: false,
			expectReworkOk: true,
		},
		{
			label: "awaiting_settlement + redundant target manager in members -> no false demotion warning",
			wfStatus: "awaiting_settlement" as const,
			nodeTarget: "an",
			moveMembers: ["m1"],
			expectRebindWarning: false,
			expectReworkOk: true,
		},
	])(
		"transfer preview rework-rebind hint ≡ live manager create_wf({ wfId }) ($label)",
		async ({ wfStatus, nodeTarget, moveMembers, expectRebindWarning, expectReworkOk }) => {
			const dir = freshTemplateRepo("inv-transfer-rework-matrix");
			const paths = stewardPaths(dir);
			const ctrl = makeRuntime(dir);
			const { rt } = ctrl;

			const hired = await rt.hire([
				{ name: "an", codename: "An", role: "worker", department: "" },
				{ name: "m1", codename: "Mia", role: "manager", department: "runtime" },
				{ name: "m2", codename: "OpsLead", role: "manager", department: "ops" },
				{ name: "w_ops", codename: "OpsW", role: "worker", department: "ops" },
			]);
			expect(hired.ok, hired.message).toBe(true);

			const wf = await rt.createWf("boss", {
				target: nodeTarget,
				goal: "Initial round",
				...(nodeTarget === "w_ops" ? { overrideManager: true } : {}),
			});
			expect(wf.ok && wf.wfId, wf.message).toBeTruthy();
			await ctrl.waitForRunning(nodeTarget);
			// Release turn before forcing workflow into target settlement/blocked state so no live task remains.
			const stepTaskId = readWorkflowLedgerStrict(paths).workflows[wf.wfId!]!.nodes.step!.taskId!;
			ctrl.deliverAs(nodeTarget, stepTaskId, "done round 1");
			await waitFor(() => !rt.assignedTasks.has(stepTaskId), 5_000, "step task settled");
			mutateWorkflowLedger(paths, (ledger, markDirty) => {
				const live = ledger.workflows[wf.wfId!];
				if (!live) return;
				live.status = wfStatus;
				live.nodes.step!.state = wfStatus === "blocked" ? "blocked" : "done";
				if (wfStatus === "blocked") live.nodes.step!.blockReason = "simulated block";
				markDirty();
			});

			const preview = await rt.transferToDepartment({
				department: "runtime",
				...(moveMembers.length > 0 ? { members: moveMembers } : {}),
				workflows: [wf.wfId!],
				preview: true,
			});
			expect(preview.ok, preview.message).toBe(true);
			expect(preview.message.includes("Rework targets requiring rebind")).toBe(expectRebindWarning);

			const transferred = await rt.transferToDepartment({
				department: "runtime",
				...(moveMembers.length > 0 ? { members: moveMembers } : {}),
				workflows: [wf.wfId!],
			});
			expect(transferred.ok, transferred.message).toBe(true);

			const rework = await rt.createWf("m1", { wfId: wf.wfId!, context: "Round 2" });
			expect(rework.ok, rework.message).toBe(expectReworkOk);
		},
	);

	it.each([
		{
			label: "read-only explorer -> preview automatic ≡ auto-archives on deliver",
			target: "exp1",
			readOnly: true,
			expectedSettlement: "automatic" as const,
		},
		{
			label: "isolated worker write -> preview manual ≡ waits in awaiting_settlement",
			target: "an",
			readOnly: false,
			expectedSettlement: "manual" as const,
		},
	])(
		"create_wf preview settlement mode ≡ actual quiescence outcome ($label)",
		async ({ target, readOnly, expectedSettlement }) => {
			const dir = freshTemplateRepo("inv-settlement-preview-parity");
			const paths = stewardPaths(dir);
			const ctrl = makeRuntime(dir);
			const { rt } = ctrl;

			await rt.hire([
				{ name: "an", codename: "An", role: "worker", department: "" },
				{ name: "exp1", codename: "Scout", role: "explorer", department: "" },
			]);

			const req = {
				target,
				goal: readOnly ? "Inspect codebase" : "Edit file",
				...(readOnly ? { independent: true } : { writeScope: ["src.ts"] }),
			};
			const prev = await rt.createWf("boss", { ...req, preview: true });
			expect(prev.ok && prev.preview, prev.message).toBe(true);
			expect(prev.message).toContain(`Settlement: ${expectedSettlement}`);

			const launched = await rt.createWf("boss", req);
			expect(launched.ok && launched.wfId, launched.message).toBeTruthy();
			await ctrl.waitForRunning(target);
			const taskId = readWorkflowLedgerStrict(paths).workflows[launched.wfId!]!.nodes.step!.taskId!;
			ctrl.deliverAs(target, taskId, "completed", readOnly ? "pass" : undefined);

			if (expectedSettlement === "automatic") {
				await waitFor(
					() => !readWorkflowLedgerStrict(paths).workflows[launched.wfId!] && !rt.assignedTasks.has(taskId),
					5_000,
					"auto-archived and step task closed",
				);
			} else {
				await waitFor(
					() =>
						readWorkflowLedgerStrict(paths).workflows[launched.wfId!]?.status === "awaiting_settlement" &&
						!rt.assignedTasks.has(taskId),
					5_000,
					"awaiting_settlement and step task closed",
				);
			}
			await assertDoctorCleanAndIdempotent(rt, paths, `post-quiescence (${expectedSettlement})`);
		},
	);
});

// ---------------------------------------------------------------------------
// Pillar 2 & 3: Legal Transitions → Doctor No-Op, Restart Durability & Host≡Rack
// ---------------------------------------------------------------------------

describe("composition invariants: Pillars 2 & 3 — doctor no-op, idempotency, reload & Host≡Rack", () => {
	it("manager replacement (m1 -> m2) stays doctor-clean across reload and preserves Host≡Rack parity", async () => {
		const dir = freshTemplateRepo("inv-mgr-replace-doctor-reload");
		const paths = stewardPaths(dir);
		const ctrl1 = makeRuntime(dir, "sess-1");
		const { rt: rt1 } = ctrl1;

		await rt1.hire([
			{ name: "m1", codename: "Mia", role: "manager", department: "runtime" },
			{ name: "m2", codename: "Noah", role: "worker", department: "runtime" },
			{ name: "an", codename: "An", role: "worker", department: "runtime" },
		]);

		const wf = await rt1.createWf("m1", { target: "an", goal: "Build fix", writeScope: ["a.ts"] });
		expect(wf.ok && wf.wfId, wf.message).toBeTruthy();
		await ctrl1.waitForRunning("an");

		const deptTool = createDeptTool(() => rt1);
		const appointed = await deptTool.execute(
			"lead-m2",
			{ action: "lead", department: "runtime", manager: "m2" },
			undefined,
			undefined,
			{} as never,
		);
		expect(appointed.isError).toBeFalsy();
		expect(rt1.assignedTasksOf("an").find((t) => t.workflowId === wf.wfId)?.assigner).toBe("m2");

		await assertDoctorCleanAndIdempotent(rt1, paths, "after m1->m2 replacement");
		assertHostRackTemplatesParity(rt1, paths, "m2", "manager");

		// Simulate process restart: stop rt1 and open fresh rt2 on the same directory.
		await rt1.stopAndWait();
		const ctrl2 = makeRuntime(dir, "sess-2");
		const { rt: rt2 } = ctrl2;
		runtimeHostOf(rt2).reloadAssignedTasks();
		expect(loadTeam(paths).departments.find((d) => d.name === "runtime")?.manager).toBe("m2");
		expect(rt2.assignedTasksOf("an").find((t) => t.workflowId === wf.wfId)?.assigner).toBe("m2");
		await assertDoctorCleanAndIdempotent(rt2, paths, "after reload post manager replacement");
		assertHostRackTemplatesParity(rt2, paths, "m2", "manager");
	});

	it("pause → restart → resume preserves pause.json SSOT, blocks dispatch while paused, and stays doctor-clean", async () => {
		const dir = freshTemplateRepo("inv-pause-restart-resume");
		const paths = stewardPaths(dir);
		const ctrl1 = makeRuntime(dir, "sess-pause-1");
		const { rt: rt1 } = ctrl1;
		rt1.start();

		await rt1.hire([{ name: "an", codename: "An", role: "worker", department: "" }]);
		const wf = await rt1.createWf("boss", { target: "an", goal: "Long task", writeScope: ["p.ts"] });
		expect(wf.ok && wf.wfId, wf.message).toBeTruthy();
		await ctrl1.waitForRunning("an");

		const paused = await rt1.pauseWork("invariant pause check");
		expect(paused.ok && rt1.isPaused, paused.message).toBe(true);
		expect(existsSync(pauseStateFile(paths))).toBe(true);
		await rt1.stopAndWait();

		// Fresh foreground process must observe pause.json on disk and refuse new workflows until resumed.
		const ctrl2 = makeRuntime(dir, "sess-pause-2");
		const { rt: rt2 } = ctrl2;
		rt2.start();
		expect(rt2.isPaused).toBe(true);
		const blocked = await rt2.createWf("boss", { target: "an", goal: "Blocked while paused" });
		expect(blocked.ok).toBe(false);
		expect(blocked.code).toBe("PAUSED");

		const resumed = await rt2.resumeWork();
		expect(resumed.ok, resumed.message).toBe(true);
		expect(rt2.isPaused).toBe(false);
		expect(existsSync(pauseStateFile(paths))).toBe(false);
		await assertDoctorCleanAndIdempotent(rt2, paths, "after pause->restart->resume");
	});

	it("doctor repair of cross-ledger drift is strictly idempotent: fix(fix(S)) === fix(S)", async () => {
		const dir = freshTemplateRepo("inv-doctor-idempotent");
		const paths = stewardPaths(dir);
		const ctrl = makeRuntime(dir);
		const { rt } = ctrl;

		await rt.hire([
			{ name: "an", codename: "An", role: "worker", department: "runtime" },
			{ name: "m1", codename: "Mia", role: "manager", department: "runtime" },
		]);
		const deptInit = rt.ensureDepartmentWorktree("runtime", { owner: "m1", assigner: "boss" });
		expect(deptInit.ok, deptInit.message).toBe(true);

		const wf = await rt.createWf("boss", {
			target: "an",
			goal: "Patch x.ts",
			writeScope: ["x.ts"],
			overrideManager: true,
		});
		expect(wf.ok && wf.wfId, wf.message).toBeTruthy();
		await ctrl.waitForRunning("an");
		await waitFor(() => Boolean(rt.worktreeOf(wf.wfId!)), 5_000, "wt ready");

		// Inject simulated mid-transfer crash drift: workflow owner moved to m1/runtime while worktree + task still say boss.
		mutateWorkflowLedger(paths, (ledger, markDirty) => {
			const live = ledger.workflows[wf.wfId!]!;
			live.owner = "m1";
			live.ownerDepartment = "runtime";
			markDirty();
		});

		const host = runtimeHostOf(rt);
		const hooks = runtimeHooksOf(rt);
		const before = inspectRuntimeStateForHost(host);
		expect(before.findings.some((f) => f.code === "WORKFLOW_OWNERSHIP_DRIFT")).toBe(true);

		const fix1 = await reconcileRuntimeStateForHost(host, hooks, { apply: true });
		expect(fix1.applied).toBe(true);
		expect(fix1.after.findings).toEqual([]);
		const digestAfterFix1 = captureStateDigest(paths);

		const fix2 = await reconcileRuntimeStateForHost(host, hooks, { apply: true });
		expect(fix2.applied).toBe(false);
		expect(fix2.after.findings).toEqual([]);
		expect(captureStateDigest(paths), "fix(fix(S)) must be byte-identical to fix(S)").toEqual(digestAfterFix1);
	});
});

// ---------------------------------------------------------------------------
// Pillar 4: Partial Failure → Byte-Identical Rollback → Clean Reload
// ---------------------------------------------------------------------------

describe("composition invariants: Pillar 4 — partial failure → complete rollback → reload", () => {
	it("mid-batch multi-worktree transfer failure restores all 4 ledgers byte-for-byte and reloads cleanly", async () => {
		const dir = freshTemplateRepo("inv-partial-rollback-reload");
		const paths = stewardPaths(dir);
		const ctrl1 = makeRuntime(dir, "sess-rb-1");
		const { rt: rt1 } = ctrl1;

		await rt1.hire([
			{ name: "an", codename: "An", role: "worker", department: "" },
			{ name: "bo", codename: "Bo", role: "worker", department: "" },
			{ name: "m1", codename: "Mia", role: "manager", department: "runtime" },
		]);
		// Pre-initialize runtime dept worktree so the pre-lock step doesn't add a new dept index file during the failure probe.
		expect(rt1.ensureDepartmentWorktree("runtime", { owner: "m1", assigner: "boss" }).ok).toBe(true);

		const wfA = await rt1.createWf("boss", { target: "an", goal: "Task A", writeScope: ["a.ts"] });
		const wfB = await rt1.createWf("boss", { target: "bo", goal: "Task B", writeScope: ["b.ts"] });
		expect(wfA.ok && wfA.wfId && wfB.ok && wfB.wfId).toBeTruthy();
		await ctrl1.waitForRunning("an");
		await ctrl1.waitForRunning("bo");
		await waitFor(() => Boolean(rt1.worktreeOf(wfA.wfId!)) && Boolean(rt1.worktreeOf(wfB.wfId!)), 5_000, "both wts ready");

		const teamBefore = loadTeam(paths);
		const revisionBefore = teamBefore.revision ?? 0;
		const digestBefore = captureStateDigest(paths, { ignoreTeamRevision: true });

		const origWorktreeOf = rt1.worktreeOf.bind(rt1);
		let wfBLookups = 0;
		rt1.worktreeOf = ((id: string) => {
			const rec = origWorktreeOf(id);
			if (id === wfB.wfId && rec) {
				wfBLookups += 1;
				if (wfBLookups >= 2) return { ...rec, taskId: "wf-missing-index-sim" };
			}
			return rec;
		}) as typeof rt1.worktreeOf;

		const failed = await rt1.transferToDepartment({
			department: "runtime",
			members: ["an", "bo"],
			workflows: [wfA.wfId!, wfB.wfId!],
		});
		rt1.worktreeOf = origWorktreeOf;

		expect(failed.ok).toBe(false);
		expect(failed.message).toContain("Transfer rolled back");
		const teamAfter = loadTeam(paths);
		expect({ ...teamAfter, revision: undefined }).toEqual({ ...teamBefore, revision: undefined });
		expect(
			captureStateDigest(paths, { ignoreTeamRevision: true }),
			"all ledgers & worktree indexes must restore pre-transfer content on rollback",
		).toEqual(digestBefore);
		expect(teamAfter.revision ?? 0, "team.revision must advance monotonically on rollback write").toBeGreaterThan(
			revisionBefore,
		);

		// Reload fresh runtime and confirm zero drift.
		await rt1.stopAndWait();
		const ctrl2 = makeRuntime(dir, "sess-rb-2");
		await assertDoctorCleanAndIdempotent(ctrl2.rt, paths, "reloaded after transfer rollback");
	});
});

// ---------------------------------------------------------------------------
// Pillar 5: End-to-End Composed Chains
// ---------------------------------------------------------------------------

describe("composition invariants: Pillar 5 — composed lifecycle chains", () => {
	it("snapshot → ({ run } + Explorer verify) → hold → release → merge lands exact verified treeSha cleanly", async () => {
		const dir = freshTemplateRepo("inv-snapshot-verify-merge");
		const paths = stewardPaths(dir);
		const ctrl = makeRuntime(dir);
		const { rt } = ctrl;

		await rt.hire([
			{ name: "m1", codename: "Mia", role: "manager", department: "eng" },
			{ name: "exp1", codename: "Lens", role: "explorer", department: "" },
		]);
		const deptInit = rt.ensureDepartmentWorktree("eng", { owner: "m1", assigner: "boss" });
		expect(deptInit.ok, deptInit.message).toBe(true);
		const deptWt = deptInit.ok ? deptInit.record : undefined;
		expect(deptWt).toBeDefined();

		writeFileSync(join(deptWt!.path, "verified-feature.txt"), "hello-verified\n", "utf8");
		git(deptWt!.path, ["add", "verified-feature.txt"]);
		git(deptWt!.path, ["commit", "-m", "feat: verified feature\n\nSteward-Unit: wf-u1"]);

		const wtTool = createWorktreeTool(() => rt);
		const snap = await wtTool.execute(
			"create-snap",
			{ action: "snapshot", id: deptWt!.taskId, strategy: "linear", units: ["wf-u1"] },
			undefined,
			undefined,
			{} as never,
		);
		expect(snap.isError, JSON.stringify(snap.content)).toBeFalsy();
		const snapId = (snap.details as { snapshotId: string }).snapshotId;
		const snapTree = (snap.details as { resultTree: string }).resultTree;

		// Run a 2-node `{ run, snapshotId } -> Explorer({ snapshotId })` verification workflow.
		const verifyWf = await rt.createWf("boss", {
			nodes: {
				check: { run: ["test -f verified-feature.txt"], snapshotId: snapId },
				inspect: { target: "exp1", independent: true, snapshotId: snapId, goal: "Verify snapshot" },
			},
			edges: "check -> inspect",
		});
		expect(verifyWf.ok && verifyWf.wfId, verifyWf.message).toBeTruthy();
		await ctrl.waitForRunning("exp1");

		// While Explorer holds the snapshot, both drop AND merge --snapshotId MUST be refused.
		const dropHeld = await wtTool.execute("drop-held", { action: "drop", id: snapId }, undefined, undefined, {} as never);
		expect(dropHeld.isError).toBe(true);
		const mergeHeld = await wtTool.execute(
			"merge-held",
			{ action: "merge", snapshotId: snapId },
			undefined,
			undefined,
			{} as never,
		);
		expect(mergeHeld.isError).toBe(true);

		// Explorer delivers pass -> auto-completes, releases hold without deleting snap, records both host & reviewer attestations.
		const inspectTaskId = readWorkflowLedgerStrict(paths).workflows[verifyWf.wfId!]!.nodes.inspect!.taskId!;
		ctrl.deliverAs("exp1", inspectTaskId, "Snapshot verified", "pass");
		await waitFor(() => !readWorkflowLedgerStrict(paths).workflows[verifyWf.wfId!], 5_000, "verify wf archived");
		expect(rt.worktreeOf(snapId)).toBeDefined();

		const ver = readTaskVerification(paths, snapId);
		expect(ver.entries.some((e) => e.source === "host" && e.ok && e.fingerprint === `git:${snapTree}`)).toBe(true);
		expect(ver.entries.some((e) => e.source === "reviewer" && e.ok && e.fingerprint === `git:${snapTree}`)).toBe(true);

		// Atomic merge via verified snapshotId lands exact treeSha and cleans up snap-*.
		const merged = await wtTool.execute(
			"merge-snap",
			{ action: "merge", snapshotId: snapId, keepWorktree: true },
			undefined,
			undefined,
			{} as never,
		);
		expect(merged.isError, JSON.stringify(merged.content)).toBeFalsy();
		expect(headTreeOf(dir)).toBe(snapTree);
		expect(existsSync(join(dir, "verified-feature.txt"))).toBe(true);
		expect(rt.worktreeOf(snapId)).toBeUndefined();

		await assertDoctorCleanAndIdempotent(rt, paths, "after snapshot->verify->merge");
	});

	it("loop block → update_wf(extendCycles) → awaiting_settlement → update_wf(append check) → finish_wf(merge) leaves zero orphans", async () => {
		const dir = freshTemplateRepo("inv-update-retry-settle");
		const paths = stewardPaths(dir);
		const ctrl = makeRuntime(dir);
		const { rt } = ctrl;

		await rt.hire([
			{ name: "an", codename: "An", role: "worker", department: "" },
			{ name: "rev", codename: "Rev", role: "reviewer", department: "" },
		]);

		const created = await rt.createWf("boss", {
			nodes: {
				fix: { target: "an", goal: "Write result.txt", writeScope: ["result.txt"] },
				review: { target: "rev", goal: "Review result.txt" },
			},
			edges: ["fix -> review", "review -> fix (fail, max=1)"],
		});
		expect(created.ok && created.wfId, created.message).toBeTruthy();
		const wfId = created.wfId!;

		// Attempt 1: fix writes v1, review fails -> consumes max=1 and re-enters fix.
		await ctrl.waitForRunning("an");
		const wtPath = rt.worktreeOf(wfId)!.path;
		writeFileSync(join(wtPath, "result.txt"), "v1\n", "utf8");
		ctrl.deliverAs("an", readWorkflowLedgerStrict(paths).workflows[wfId]!.nodes.fix!.taskId!, "wrote v1");

		await ctrl.waitForRunning("rev");
		ctrl.deliverAs("rev", readWorkflowLedgerStrict(paths).workflows[wfId]!.nodes.review!.taskId!, "needs v2", "fail");

		// Attempt 2: fix writes v2, review fails again -> loop budget exhausted -> workflow becomes blocked!
		await ctrl.waitForRunning("an");
		writeFileSync(join(wtPath, "result.txt"), "v2\n", "utf8");
		ctrl.deliverAs("an", readWorkflowLedgerStrict(paths).workflows[wfId]!.nodes.fix!.taskId!, "wrote v2");

		await ctrl.waitForRunning("rev");
		ctrl.deliverAs("rev", readWorkflowLedgerStrict(paths).workflows[wfId]!.nodes.review!.taskId!, "needs v3", "fail");

		await waitFor(() => readWorkflowLedgerStrict(paths).workflows[wfId]?.status === "blocked", 5_000, "loop blocked");

		// Extend loop budget by 1 -> auto-resumes fix -> writes v3 -> review passes -> awaiting_settlement.
		const extended = await rt.updateWf("boss", { wfId, extendCycles: 1 });
		expect(extended.ok, extended.message).toBe(true);

		await ctrl.waitForRunning("an");
		writeFileSync(join(wtPath, "result.txt"), "v3\n", "utf8");
		ctrl.deliverAs("an", readWorkflowLedgerStrict(paths).workflows[wfId]!.nodes.fix!.taskId!, "wrote v3");

		await ctrl.waitForRunning("rev");
		ctrl.deliverAs("rev", readWorkflowLedgerStrict(paths).workflows[wfId]!.nodes.review!.taskId!, "v3 looks great", "pass");

		await waitFor(
			() => readWorkflowLedgerStrict(paths).workflows[wfId]?.status === "awaiting_settlement",
			5_000,
			"awaiting_settlement after extendCycles",
		);

		// Evolve awaiting_settlement workflow by appending a 0-token `{ run }` check -> runs on existing wt/<wfId> -> returns to awaiting_settlement!
		const evolved = await rt.updateWf("boss", {
			wfId,
			nodes: { check: { run: ["grep -q v3 result.txt"] } },
			addEdges: ["review -> check (pass)"],
		});
		expect(evolved.ok, evolved.message).toBe(true);
		await waitFor(
			() =>
				readWorkflowLedgerStrict(paths).workflows[wfId]?.status === "awaiting_settlement" &&
				readWorkflowLedgerStrict(paths).workflows[wfId]?.nodes.check?.state === "passed",
			5_000,
			"appended check passed",
		);

		// Settle and merge into main -> zero orphan tasks, file landed, doctor clean & idempotent!
		const finished = await rt.finishWf("boss", { wfId, merge: true, summary: "Verified v3" });
		expect(finished.ok, finished.message).toBe(true);
		expect(readFileSync(join(dir, "result.txt"), "utf8")).toBe("v3\n");
		expect([...rt.assignedTasks.values()].filter((t) => t.workflowId === wfId)).toHaveLength(0);

		await assertDoctorCleanAndIdempotent(rt, paths, "after extendCycles->evolve->finish_wf(merge)");
	});
});
