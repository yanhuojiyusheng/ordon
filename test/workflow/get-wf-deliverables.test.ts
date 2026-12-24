import { symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { readMemberTasksFromDisk } from "../../src/rack/member-tasks.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { createGetWfTool } from "../../src/tools/boss/get-wf.ts";
import type { GraphWorkflowRecord } from "../../src/workflow/graph-model.ts";
import { mutateWorkflowLedger, ownWorkflow, readWorkflowLedger } from "../../src/workflow/graph-store.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { TaskStore } from "../../src/workflow/task-store.ts";
import type { GetWfJsonSnapshot } from "../../src/workflow/wf-snapshot.ts";
import * as wt from "../../src/workflow/worktree.ts";
import { contentText, freshRepo, TOOL_CTX, trackRuntime } from "./_worktree-fixture.ts";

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
