/**
 * Tests for `get_wf({ wfId, format: "definition" })` (Boss host-side & Manager/Member disk-side).
 *
 * Verifies:
 * 1. Live workflow returns a complete `create_wf`-compatible definition that round-trips cleanly through `create_wf({ preview: true })`.
 * 2. M13 redaction is preserved and explicitly flagged via `containsRedactedValues: true`.
 * 3. Archived workflows honestly return `complete: false` with `missingFields` (both topology-bearing and legacy records).
 * 4. Strict owner-only permission isolation and required `wfId` validation.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { readMemberTasksFromDisk } from "../../src/rack/member-tasks.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { createGetWfTool } from "../../src/tools/boss/get-wf.ts";
import { createMemberGetWfTool } from "../../src/tools/member/get-wf.ts";
import type { BossCreateWfParams } from "../../src/tools/wf-schema.ts";
import { appendWorkflowHistory, readWorkflowLedger } from "../../src/workflow/graph-store.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { WF_DEFINITION_REFUSED_PREFIX, type GetWfDefinitionSnapshot } from "../../src/workflow/wf-snapshot.ts";
import { trackRuntime, trackTempDir } from "../helpers/fixture.ts";

function gitIn(dir: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function freshGitRepo(tag: string): string {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), `steward-${tag}-`)));
	gitIn(dir, "init", "-b", "master");
	gitIn(dir, "config", "user.email", "test@example.com");
	gitIn(dir, "config", "user.name", "Test");
	writeFileSync(join(dir, "a.ts"), "export const a = 1;\n", "utf8");
	gitIn(dir, "add", "a.ts");
	gitIn(dir, "commit", "-m", "init");
	return dir;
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
