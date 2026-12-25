import { symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { readMemberTasksFromDisk } from "../../src/rack/member-tasks.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { createGetWfTool } from "../../src/tools/boss/get-wf.ts";
import { createMemberGetWfTool } from "../../src/tools/member/get-wf.ts";
import type { BossCreateWfParams } from "../../src/tools/wf-schema.ts";
import type { GraphWorkflowRecord } from "../../src/workflow/graph-model.ts";
import { appendWorkflowHistory, mutateWorkflowLedger, ownWorkflow, readWorkflowLedger } from "../../src/workflow/graph-store.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { TaskStore } from "../../src/workflow/task-store.ts";
import { type GetWfDefinitionSnapshot, type GetWfJsonSnapshot, WF_DEFINITION_REFUSED_PREFIX } from "../../src/workflow/wf-snapshot.ts";
import * as wt from "../../src/workflow/worktree.ts";
import { freshTemplateRepo, trackRuntime } from "../helpers/fixture.ts";
import { contentText, freshRepo, TOOL_CTX } from "./_worktree-fixture.ts";

describe("get-wf-definition", () => {
	/**
	 * Tests for `get_wf({ wfId, format: "definition" })` (Boss host-side & Manager/Member disk-side).
	 *
	 * Verifies:
	 * 1. Live workflow returns a complete `create_wf`-compatible definition that round-trips cleanly through `create_wf({ preview: true })`.
	 * 2. M13 redaction is preserved and explicitly flagged via `containsRedactedValues: true`.
	 * 3. Archived workflows honestly return `complete: false` with `missingFields` (both topology-bearing and legacy records).
	 * 4. Strict owner-only permission isolation and required `wfId` validation.
	 */

	function freshGitRepo(tag: string): string {
		return freshTemplateRepo(tag, { branch: "master", files: { "a.ts": "export const a = 1;\n" }, userName: "Test", userEmail: "test@example.com" });
	}

	async function waitFor(predicate: () => boolean, timeoutMs = 5_000, label = "condition"): Promise<void> {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			if (predicate()) return;
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		throw new Error(`Timed out waiting for: ${label}`);
	}

	it("reads a live workflow definition that round-trips cleanly into create_wf({ preview: true }), and flags M13 redacted values explicitly", async () => {
		const dir = freshGitRepo("wf-def-live");
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "lin", codename: "Lin", role: "worker", department: "" },
			{ name: "mei", codename: "Mei", role: "reviewer", department: "" },
		]);
		saveTeam(paths, team);

		const rt = new StewardRuntime({
			cwd: dir,
			sessionId: "sess-wf-def-live",
			idleCoalesceMs: 0,
			deliverToBoss: () => true,
		});
		trackRuntime(rt);
		rt.pool.say = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.setMemberDir = async () => {};
		rt.pool.releaseMemberDir = async () => {};
		const holdGates: Array<() => void> = [];
		rt.pool.runTask = async () =>
			await new Promise<{ status: "done" | "failed"; text: string }>((resolve) => {
				holdGates.push(() => resolve({ status: "done", text: "done" }));
			});

		try {
			// 1) Normal multi-step workflow with writeScope shorthand, { run } gate, reviewer, and bounded loop
			const created = await rt.createWf("boss", {
				name: "Pipeline A",
				nodes: {
					work: { target: "lin", goal: "Update a.ts", writeScope: ["a.ts#a", "src/"], files: ["a.ts"] },
					gate: { run: ["echo check"], integration: "on-overlap" },
					eval: { target: "mei", goal: "Evaluate diff", readOnly: true },
				},
				edges: [
					"work -> gate",
					"gate -> eval",
					"eval -> work (fail, max=2, pipe=full)",
				],
			});
			expect(created.ok, created.message).toBe(true);
			const wfId = created.wfId!;

			const bossTool = createGetWfTool(() => rt);
			const res = await bossTool.execute("tc-def-live", { wfId, format: "definition" }, undefined, undefined, {} as never);
			expect(res.isError).toBeFalsy();
			const snap = JSON.parse(res.content[0]?.type === "text" ? res.content[0].text : "") as GetWfDefinitionSnapshot;
			expect(res.structuredContent).toEqual(snap);
			expect(snap.schemaVersion).toBe(1);
			expect(snap.wfId).toBe(wfId);
			expect(snap.source).toBe("live");
			expect(snap.complete).toBe(true);
			expect(snap.containsRedactedValues).toBeUndefined();
			expect(snap.definition.name).toBe("Pipeline A");
			expect(snap.definition.nodes.work).toMatchObject({
				target: "lin",
				goal: "Update a.ts",
				writeScope: ["a.ts#a", "src/"],
				files: ["a.ts"],
			});
			expect(snap.definition.nodes.gate).toEqual({ run: ["echo check"], integration: "on-overlap" });
			expect(snap.definition.nodes.eval).toMatchObject({ target: "mei", goal: "Evaluate diff", readOnly: true });
			expect(snap.definition.edges).toEqual([
				"work -> gate (always)",
				"gate -> eval (pass)",
				"eval -> work (fail, max=2, pipe=full)",
			]);
			expect(snap.definition.output).toBe("eval");

			// Round-trip directly into create_wf({ preview: true, ...definition })!
			const roundTrip = await rt.createWf("boss", {
				preview: true,
				...(snap.definition as BossCreateWfParams),
			});
			expect(roundTrip.ok, roundTrip.message).toBe(true);
			expect(roundTrip.message).toContain("Validation: OK");
			expect(roundTrip.message).toContain("Loops: eval -> work (fail, max=2)");

			// 2) Workflow containing a redacted secret flags `containsRedactedValues: true` and never leaks raw secret
			const secretWf = await rt.createWf("boss", {
				target: "lin",
				goal: "Use Authorization: Bearer supersecretvalue12345 to verify",
				readOnly: true,
			});
			expect(secretWf.ok, secretWf.message).toBe(true);
			const secretDef = await bossTool.execute(
				"tc-def-secret",
				{ wfId: secretWf.wfId, format: "definition" },
				undefined,
				undefined,
				{} as never,
			);
			expect(secretDef.isError).toBeFalsy();
			const secretText = secretDef.content[0]?.type === "text" ? secretDef.content[0].text : "";
			expect(secretText).not.toContain("supersecretvalue12345");
			const secretSnap = JSON.parse(secretText) as GetWfDefinitionSnapshot;
			expect(secretSnap.containsRedactedValues).toBe(true);
			expect(secretSnap.definition.nodes.step?.goal).toContain("[REDACTED]");
		} finally {
			for (const fn of holdGates) fn();
		}
	});

	it("honestly marks archived workflow definitions incomplete with missingFields, enforces owner-only access, and requires wfId", async () => {
		const dir = freshGitRepo("wf-def-archived-auth");
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "lin", codename: "Lin", role: "worker", department: "" },
			{ name: "rmgr", codename: "RMgr", role: "manager", department: "runtime" },
			{ name: "rw1", codename: "RW1", role: "worker", department: "runtime" },
		]);
		saveTeam(paths, team);

		const rt = new StewardRuntime({
			cwd: dir,
			sessionId: "sess-wf-def-archived",
			idleCoalesceMs: 0,
			deliverToBoss: () => true,
		});
		trackRuntime(rt);
		rt.pool.say = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.setMemberDir = async () => {};
		rt.pool.releaseMemberDir = async () => {};
		const holdGates: Array<() => void> = [];
		rt.pool.runTask = async (member) => {
			if (member === "lin") return { status: "done", text: "Auto-completed read-only check." };
			return await new Promise<{ status: "done" | "failed"; text: string }>((resolve) => {
				holdGates.push(() => resolve({ status: "done", text: "done" }));
			});
		};

		try {
			// 1) Newly auto-completed read-only workflow lands in workflow-history.jsonl with full template topology (`complete: true`)
			const autoWf = await rt.createWf("boss", { target: "lin", goal: "Quick read-only audit", title: "Audit", readOnly: true });
			expect(autoWf.ok, autoWf.message).toBe(true);
			const autoId = autoWf.wfId!;
			await waitFor(() => !readWorkflowLedger(paths).workflows[autoId], 5_000, "autoId archived");

			const bossTool = createGetWfTool(() => rt);
			const archRes = await bossTool.execute("tc-def-arch", { wfId: autoId, format: "definition" }, undefined, undefined, {} as never);
			expect(archRes.isError).toBeFalsy();
			const archSnap = JSON.parse(archRes.content[0]?.type === "text" ? archRes.content[0].text : "") as GetWfDefinitionSnapshot;
			expect(archSnap.source).toBe("archived");
			expect(archSnap.complete).toBe(true);
			expect(archSnap.missingFields).toBeUndefined();
			expect(archSnap.definition.nodes.step).toMatchObject({ target: "lin", goal: "Quick read-only audit", title: "Audit", readOnly: true });
			expect(archSnap.definition.output).toBe("step");

			// 1b) Legacy skeleton-only archived record (topology without `goal`) honestly reports complete: false + missingFields
			appendWorkflowHistory(paths, {
				version: 3,
				id: "wf-legacy-skel",
				name: "Skeleton workflow",
				owner: "boss",
				ownerDepartment: "",
				round: 1,
				reworkCount: 0,
				contributors: [],
				status: "completed",
				nodeCount: 1,
				edgeCount: 0,
				createdAt: Date.now() - 10_000,
				finishedAt: Date.now() - 5_000,
				nodeSummary: [{ id: "step", kind: "agent", state: "done", activations: 1 }],
				topology: {
					entryNodes: ["step"],
					outputNodes: ["step"],
					nodes: { step: { target: "lin", title: "OldAudit", readOnly: true } },
					edges: [],
				},
			});
			const skelRes = await bossTool.execute("tc-def-skel", { wfId: "wf-legacy-skel", format: "definition" }, undefined, undefined, {} as never);
			expect(skelRes.isError).toBeFalsy();
			const skelSnap = JSON.parse(skelRes.content[0]?.type === "text" ? skelRes.content[0].text : "") as GetWfDefinitionSnapshot;
			expect(skelSnap.source).toBe("archived");
			expect(skelSnap.complete).toBe(false);
			expect(skelSnap.missingFields).toEqual(expect.arrayContaining(["goal", "writeScope", "files", "context"]));

			// 2) Legacy archived record without topology explicitly reports complete: false + missing ["nodes", "edges", "output"]
			appendWorkflowHistory(paths, {
				version: 3,
				id: "wf-legacy01",
				name: "Old workflow",
				owner: "boss",
				ownerDepartment: "",
				round: 1,
				reworkCount: 0,
				contributors: [],
				status: "completed",
				nodeCount: 1,
				edgeCount: 0,
				createdAt: Date.now() - 10_000,
				finishedAt: Date.now() - 5_000,
				nodeSummary: [{ id: "step", kind: "agent", state: "done", activations: 1 }],
			});
			const legRes = await bossTool.execute("tc-def-legacy", { wfId: "wf-legacy01", format: "definition" }, undefined, undefined, {} as never);
			expect(legRes.isError).toBeFalsy();
			const legSnap = JSON.parse(legRes.content[0]?.type === "text" ? legRes.content[0].text : "") as GetWfDefinitionSnapshot;
			expect(legSnap.source).toBe("archived");
			expect(legSnap.complete).toBe(false);
			expect(legSnap.missingFields).toEqual(["nodes", "edges", "output"]);

			// 3) Missing wfId is refused fail-closed on both Boss and Manager
			const noIdBoss = await bossTool.execute("tc-def-noid", { format: "definition" }, undefined, undefined, {} as never);
			expect(noIdBoss.isError).toBe(true);
			expect(noIdBoss.details).toMatchObject({ ok: false, format: "definition" });
			expect(noIdBoss.structuredContent).toBeUndefined();

			// 4) Owner-only isolation on disk-side Manager & Leaf Member:
			const mgrWf = await rt.createWf("rmgr", { target: "rw1", goal: "Dept secret goal", readOnly: true });
			expect(mgrWf.ok, mgrWf.message).toBe(true);
			const mgrWfId = mgrWf.wfId!;

			const mgrTool = createMemberGetWfTool((wfId, section, filter, format) =>
				readMemberTasksFromDisk(paths.root, "rmgr", "manager", wfId, 1, section, filter, undefined, format),
			);
			const mgrOwn = await mgrTool.execute("tc-mgr-def-own", { wfId: mgrWfId, format: "definition" }, undefined, undefined, {} as never);
			expect(mgrOwn.isError).toBeFalsy();
			const mgrSnap = JSON.parse(mgrOwn.content[0]?.type === "text" ? mgrOwn.content[0].text : "") as GetWfDefinitionSnapshot;
			expect(mgrSnap.complete).toBe(true);
			expect(mgrSnap.definition.nodes.step?.goal).toBe("Dept secret goal");

			// Manager cannot read Boss's archived workflow definition (must actually read archive and refuse, not "not found")
			const mgrBoss = await mgrTool.execute("tc-mgr-def-boss", { wfId: autoId, format: "definition" }, undefined, undefined, {} as never);
			expect(mgrBoss.isError).toBe(true);
			const mgrBossText = mgrBoss.content[0]?.type === "text" ? mgrBoss.content[0].text : "";
			expect(mgrBossText.startsWith(WF_DEFINITION_REFUSED_PREFIX)).toBe(true);

			// Manager reading its own newly archived workflow definition via Rack disk path returns complete: true with full template fields
			await waitFor(() => holdGates.length > 0, 5_000, "rw1 turn started");
			for (const fn of holdGates) fn();
			holdGates.length = 0;
			await waitFor(() => !readWorkflowLedger(paths).workflows[mgrWfId], 5_000, "mgrWfId archived");
			const mgrArchRes = await mgrTool.execute("tc-mgr-def-own-archived", { wfId: mgrWfId, format: "definition" }, undefined, undefined, {} as never);
			expect(mgrArchRes.isError).toBeFalsy();
			const mgrArchSnap = JSON.parse(mgrArchRes.content[0]?.type === "text" ? mgrArchRes.content[0].text : "") as GetWfDefinitionSnapshot;
			expect(mgrArchSnap.source).toBe("archived");
			expect(mgrArchSnap.wfId).toBe(mgrWfId);
			expect(mgrArchSnap.complete).toBe(true);
			expect(mgrArchSnap.missingFields).toBeUndefined();
			expect(mgrArchSnap.definition.nodes.step?.goal).toBeTruthy();

			// Participating leaf worker rw1 CANNOT read the archived workflow definition either (owner-only!)
			const leafTool = createMemberGetWfTool((wfId, section, filter, format) =>
				readMemberTasksFromDisk(paths.root, "rw1", "worker", wfId, 1, section, filter, undefined, format),
			);
			const leafDenied = await leafTool.execute("tc-leaf-def", { wfId: mgrWfId, format: "definition" }, undefined, undefined, {} as never);
			expect(leafDenied.isError).toBe(true);
			expect(leafDenied.details).toMatchObject({ ok: false, format: "definition" });
			const leafDeniedText = leafDenied.content[0]?.type === "text" ? leafDenied.content[0].text : "";
			expect(leafDeniedText.startsWith(WF_DEFINITION_REFUSED_PREFIX)).toBe(true);
		} finally {
			for (const fn of holdGates) fn();
		}
	});
});

describe("get-wf-deliverables", () => {
	function setupTeam(dir: string) {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "w1", codename: "Alice", role: "worker", department: "" },
			{ name: "m1", codename: "Lead", role: "manager", department: "eng" },
			{ name: "w2", codename: "Bob", role: "worker", department: "eng" },
		]);
		saveTeam(paths, team);
		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => true });
		trackRuntime(runtime);
		return { runtime, paths };
	}

	function seedActiveStep(
		dir: string,
		runtime: StewardRuntime,
		opts: { wfId: string; taskId: string; owner: string; ownerDepartment: string; member: string },
	): void {
		const member = runtime.reload().members[opts.member]!;
		const now = Date.now();
		const wtRec = wt.createWorktree({ root: dir, taskId: opts.wfId, assigner: opts.owner });
		writeFileSync(join(wtRec.path, `${opts.wfId}.ts`), `export const id = "${opts.wfId}";\n`, "utf8");
		const wf: GraphWorkflowRecord = {
			version: 3,
			id: opts.wfId,
			owner: opts.owner,
			ownerDepartment: opts.ownerDepartment,
			round: 1,
			reworkCount: 0,
			worktreeId: opts.wfId,
			contributors: [opts.member],
			entryNodes: ["work"],
			outputNodes: ["work"],
			isSingleShortcut: true,
			status: "running",
			nodes: {
				work: {
					id: "work",
					kind: "agent",
					target: opts.member,
					assignedMember: opts.member,
					taskId: opts.taskId,
					pipe: "summary",
					state: "running",
					activations: 1,
					updatedAt: now,
				},
			},
			nodeOrder: ["work"],
			edges: [],
			edgeStates: {},
			edgeSeq: 0,
			activitySeq: 1,
			createdAt: now,
			roundStartedAt: now,
			updatedAt: now,
		};
		mutateWorkflowLedger(runtime.paths, (ledger, markDirty) => {
			ledger.workflows[opts.wfId] = wf;
			markDirty();
		});
		const store = new TaskStore(runtime.paths);
		store.mutate((tasks, markDirty) => {
			tasks.set(opts.taskId, {
				taskId: opts.taskId,
				target: opts.member,
				generation: member.generation ?? 1,
				assigner: opts.owner,
				assignerLabel: opts.owner,
				reportPath: join(runtime.paths.members, opts.member, `${opts.taskId}.md`),
				state: "active",
				text: `work on ${opts.wfId}`,
				workflowId: opts.wfId,
				workflowNodeId: "work",
				workflowNodeKind: "work",
				worktreeId: opts.wfId,
				createdAt: now,
			});
			markDirty();
		});
	}

	describe("get_wf structured deliverable extraction and opt-in include=['deliverables']", () => {
		it("preserves structured deliverableBrief on workflow nodes, keeps default text/assigned JSON compact, exposes output.risks on ready JSON, and inlines bodies only with include=['deliverables']", async () => {
			const dir = freshRepo("wf-deliverables-boss");
			const { runtime } = setupTeam(dir);
			const bossGetWf = createGetWfTool(() => runtime);

			seedActiveStep(dir, runtime, {
				wfId: "wf-risks",
				taskId: "t-risks",
				owner: "boss",
				ownerDepartment: "",
				member: "w1",
			});

			const deepApproach = "DEEP_APPROACH_UNIQUE_SENTINEL: detailed architectural trade-off explanation.";
			const risksList = [
				"src/foo.ts:12 missing timeout guard on retry loop",
				"src/bar.ts:88 race when two callers flush concurrently",
				"src/baz.ts:41 unhandled ENOENT on empty cache dir",
			];
			const delivered = await runtime.handleMemberRpc("w1", {
				kind: "deliver",
				requestId: "del-1",
				generation: 1,
				taskId: "t-risks",
				fields: {
					summary: "Fixed the target bug and audited neighboring call sites.",
					rootCause: "Shared map was mutated without cloning.",
					changes: "src/foo.ts:10-25 cloned map before iteration.",
					verificationItems: [{ name: "pnpm unit", result: "passed", detail: "42/42" }],
					risks: risksList.map((r) => `- ${r}`).join("\n"),
					approach: deepApproach,
				},
				body: `## Summary\nFixed the target bug and audited neighboring call sites.\n\n## Approach\n${deepApproach}\n\n## Risks\n${risksList.map((r) => `- ${r}`).join("\n")}`,
			});
			expect(delivered.ok, delivered.text).toBe(true);
			await new Promise((r) => setTimeout(r, 30));

			// 1) Workflow node persisted structured deliverableBrief with all 3 risks.
			const liveWf = ownWorkflow(readWorkflowLedger(runtime.paths), "wf-risks");
			expect(liveWf?.status).toBe("awaiting_settlement");
			expect(liveWf?.nodes.work?.deliverableBrief?.risks).toEqual(risksList);
			expect(liveWf?.nodes.work?.deliverableBrief?.rootCause).toContain("Shared map");

			// 2) Default text overview (`assigned` / `ready`) stays compact: does NOT dump deepApproach body!
			const assignedText = contentText(await bossGetWf.execute("g1", { section: "assigned" }, undefined, undefined, TOOL_CTX));
			expect(assignedText).not.toContain("DEEP_APPROACH_UNIQUE_SENTINEL");
			const readyText = contentText(await bossGetWf.execute("g2", { section: "ready" }, undefined, undefined, TOOL_CTX));
			expect(readyText).toContain("3 risks");
			expect(readyText).not.toContain("DEEP_APPROACH_UNIQUE_SENTINEL");

			// 3) Default `assigned` JSON stays compact (no `output` unless ready/decisions/single/include).
			const assignedJson = JSON.parse(
				contentText(await bossGetWf.execute("g3", { section: "assigned", format: "json" }, undefined, undefined, TOOL_CTX)),
			) as GetWfJsonSnapshot;
			expect(assignedJson.workflows?.[0]?.output).toBeUndefined();

			// 4) `ready` JSON exposes structured `output.risks` / `rootCause` / `verification` for Codemode, WITHOUT full body!
			const readyJson = JSON.parse(
				contentText(await bossGetWf.execute("g4", { section: "ready", format: "json" }, undefined, undefined, TOOL_CTX)),
			) as GetWfJsonSnapshot;
			const wfEntry = readyJson.workflows?.find((w) => w.id === "wf-risks");
			expect(wfEntry?.output?.risks).toEqual(risksList);
			expect(wfEntry?.output?.rootCause).toContain("Shared map");
			expect(wfEntry?.output?.verification?.[0]?.name).toBe("pnpm unit");
			expect(wfEntry?.output?.sourceNodeId).toBe("work");
			expect("body" in (wfEntry?.output ?? {})).toBe(false);
			expect(wfEntry?.nodes?.[0]?.deliverableBody).toBeUndefined();

			// 5) Opt-in `include: ["deliverables"]` attaches full persisted Markdown body ONCE on `nodes[i].deliverableBody` (never duplicated on `output.body`)!
			const readyWithBodies = JSON.parse(
				contentText(
					await bossGetWf.execute(
						"g5",
						{ section: "ready", format: "json", include: ["deliverables"] },
						undefined,
						undefined,
						TOOL_CTX,
					),
				),
			) as GetWfJsonSnapshot;
			const wfWithBody = readyWithBodies.workflows?.find((w) => w.id === "wf-risks");
			expect("body" in (wfWithBody?.output ?? {})).toBe(false);
			expect(wfWithBody?.output?.sourceNodeId).toBe("work");
			expect(wfWithBody?.nodes?.[0]?.deliverableBody).toContain("DEEP_APPROACH_UNIQUE_SENTINEL");

			// 6) Single `get_wf({ wfId })` text mode shows concise `- risk:` lines directly, and inlines full body only with `include`.
			const singleText = contentText(await bossGetWf.execute("g6", { wfId: "wf-risks" }, undefined, undefined, TOOL_CTX));
			expect(singleText).toContain("- risk: src/foo.ts:12 missing timeout guard on retry loop");
			expect(singleText).not.toContain("DEEP_APPROACH_UNIQUE_SENTINEL");
			const singleWithBody = contentText(
				await bossGetWf.execute("g7", { wfId: "wf-risks", include: ["deliverables"] }, undefined, undefined, TOOL_CTX),
			);
			expect(singleWithBody).toContain("[DELIVERABLES]");
			expect(singleWithBody).toContain("DEEP_APPROACH_UNIQUE_SENTINEL");
		});

		it("enforces members-root containment on include=['deliverables'] and works isomorphically on Rack manager get_wf", async () => {
			const dir = freshRepo("wf-deliverables-rack");
			const { runtime, paths } = setupTeam(dir);
			const bossGetWf = createGetWfTool(() => runtime);

			seedActiveStep(dir, runtime, {
				wfId: "wf-eng-deliv",
				taskId: "t-eng-deliv",
				owner: "m1",
				ownerDepartment: "eng",
				member: "w2",
			});

			const delivered = await runtime.handleMemberRpc("w2", {
				kind: "deliver",
				requestId: "del-eng-1",
				generation: 1,
				taskId: "t-eng-deliv",
				fields: {
					summary: "Completed eng refactor.",
					risks: "- src/eng.ts:55 needs follow-up benchmark",
					approach: "ENG_APPROACH_BODY_TOKEN",
				},
				body: "## Summary\nCompleted eng refactor.\n\n## Approach\nENG_APPROACH_BODY_TOKEN",
			});
			expect(delivered.ok, delivered.text).toBe(true);
			await new Promise((r) => setTimeout(r, 30));

			// Rack manager `ready` JSON exposes output.risks without body; `include: ["deliverables"]` adds body.
			const rackReadyJson = JSON.parse(
				readMemberTasksFromDisk(paths.root, "m1", "manager", undefined, 1, "ready", undefined, undefined, "json"),
			) as GetWfJsonSnapshot;
			const engWf = rackReadyJson.workflows?.find((w) => w.id === "wf-eng-deliv");
			expect(engWf?.output?.risks).toEqual(["src/eng.ts:55 needs follow-up benchmark"]);
			expect("body" in (engWf?.output ?? {})).toBe(false);
			expect(engWf?.nodes?.[0]?.deliverableBody).toBeUndefined();

			const rackSingleWithBody = JSON.parse(
				readMemberTasksFromDisk(paths.root, "m1", "manager", "wf-eng-deliv", 1, undefined, undefined, undefined, "json", [
					"deliverables",
				]),
			) as GetWfJsonSnapshot;
			expect("body" in (rackSingleWithBody.workflow?.output ?? {})).toBe(false);
			expect(rackSingleWithBody.workflow?.nodes?.[0]?.deliverableBody).toContain("ENG_APPROACH_BODY_TOKEN");

			const rackSingleText = readMemberTasksFromDisk(paths.root, "m1", "manager", "wf-eng-deliv", 1);
			expect(rackSingleText).toContain("- risk: src/eng.ts:55 needs follow-up benchmark");
			expect(rackSingleText).not.toContain("ENG_APPROACH_BODY_TOKEN");

			// Security: a symlink escaping members/ at outputPath MUST NOT be read by include=['deliverables']!
			const outsideSecret = join(dir, "outside-secret.txt");
			writeFileSync(outsideSecret, "OUTSIDE_SECRET_DO_NOT_LEAK\n", "utf8");
			const escapeLink = join(paths.members, "escape-link.md");
			symlinkSync(outsideSecret, escapeLink);
			mutateWorkflowLedger(paths, (ledger, markDirty) => {
				const wf = ownWorkflow(ledger, "wf-eng-deliv");
				if (wf?.nodes.work) wf.nodes.work.outputPath = escapeLink;
				markDirty();
			});
			const bossChecked = JSON.parse(
				contentText(
					await bossGetWf.execute(
						"sec1",
						{ wfId: "wf-eng-deliv", format: "json", include: ["deliverables"] },
						undefined,
						undefined,
						TOOL_CTX,
					),
				),
			) as GetWfJsonSnapshot;
			expect(bossChecked.workflow?.nodes?.[0]?.deliverableBody).toBeUndefined();
			expect(JSON.stringify(bossChecked)).not.toContain("OUTSIDE_SECRET_DO_NOT_LEAK");
		});
	});
});

describe("get-wf-ready-task-queue", () => {
	function freshGitRepo(tag: string): string {
		return freshTemplateRepo(tag, { branch: "master", files: { "a.ts": "export const a = 1;\n" }, userName: "Test", userEmail: "test@example.com" });
	}

	async function waitFor(predicate: () => boolean, timeoutMs = 5_000, label = "condition"): Promise<void> {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			if (predicate()) return;
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		throw new Error(`Timed out waiting for: ${label}`);
	}

	it("get_wf({ section: 'ready' | 'decisions' }) keeps the task-level queue alongside the workflow summary", async () => {
		const dir = freshGitRepo("get-wf-ready-task-queue");
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "w1", codename: "Ada", role: "worker", department: "" },
			{ name: "w2", codename: "Bob", role: "worker", department: "" },
		]);
		saveTeam(paths, team);

		const rt = new StewardRuntime({
			cwd: dir,
			sessionId: "sess-get-wf-ready-task-queue",
			idleCoalesceMs: 0,
			deliverToBoss: () => true,
		});
		trackRuntime(rt);
		rt.pool.say = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.setMemberDir = async () => {};
		rt.pool.releaseMemberDir = async () => {};
		rt.pool.resetExplorerContext = async () => ({ ok: true, chars: 0, fellBack: false, skipped: true });
		rt.pool.resetMemberContext = async () => ({ ok: true, mode: "fresh", chars: 0, skipped: true });
		const started = new Set<string>();
		const gates = new Map<string, (outcome: { status: "done" | "failed"; text: string }) => void>();
		rt.pool.runTask = async (member, _prompt, _timeoutMs, signal) => {
			started.add(member);
			return await new Promise<{ status: "done" | "failed"; text: string }>((resolve) => {
				const gate = (outcome: { status: "done" | "failed"; text: string }) => {
					if (gates.get(member) === gate) gates.delete(member);
					resolve(outcome);
				};
				gates.set(member, gate);
				const onAbort = () => gate({ status: "failed", text: "aborted" });
				if (signal?.aborted) onAbort();
				else signal?.addEventListener("abort", onAbort, { once: true });
			});
		};

		try {
			// Direct (non-workflow) task delivered into pending_review.
			const direct = await rt.createTask("w2", "Deliver direct task for the ready queue", "boss", undefined, {
				title: "direct fix",
				readOnly: true,
			});
			await waitFor(() => started.has("w2"), 5_000, "w2 running");
			const sender = rt.reload().members.w2!;
			const delivered = await rt.handleMemberRpc("w2", {
				kind: "deliver",
				requestId: "req-direct-deliver",
				generation: sender.generation ?? 1,
				taskId: direct.taskId,
				fields: { summary: "Direct task ready for acceptance." },
				body: "### Summary\nDirect task ready for acceptance.",
				expectedVersion: 1,
			});
			expect(delivered.ok, delivered.text).toBe(true);

			// Without any workflow, both sections return the untouched task-level queue.
			expect(rt.getWfText("boss", { section: "ready" })).toBe(rt.getTaskText({ section: "ready" }));
			expect(rt.getWfText("boss", { section: "decisions" })).toBe(rt.getTaskText({ section: "decisions" }));

			// A running workflow coexists with the direct pending_review task.
			const wf = await rt.createWf("boss", { target: "w1", goal: "Keep the workflow running" });
			expect(wf.ok, wf.message).toBe(true);
			const wfId = wf.wfId!;
			await waitFor(() => started.has("w1"), 5_000, "w1 running");

			const ready = rt.getWfText("boss", { section: "ready" });
			expect(ready).toContain("[READY]");
			expect(ready).toContain("ACCEPT (1)");
			expect(ready).toContain(direct.taskId);
			expect(ready).toContain("IN PROGRESS (1)");
			expect(ready).toContain(wfId);
			expect(ready.match(/\[READY\]/g)?.length, "single [READY] header").toBe(1);
			expect(ready.match(/\[Capacity\]/g)?.length, "single [Capacity] footer").toBe(1);

			const decisions = rt.getWfText("boss", { section: "decisions" });
			expect(decisions).toContain("[DECISIONS]");
			expect(decisions).toContain("MERGE READY (1)");
			expect(decisions).toContain(direct.taskId);
			expect(decisions).toContain("IN PROGRESS (1)");
			expect(decisions).toContain(wfId);
			expect(decisions.match(/\[DECISIONS\]/g)?.length, "single [DECISIONS] header").toBe(1);
			expect(decisions.match(/\[Capacity\]/g)?.length, "single [Capacity] footer").toBe(1);
		} finally {
			for (const gate of [...gates.values()]) gate({ status: "done", text: "done" });
		}
	});
});
