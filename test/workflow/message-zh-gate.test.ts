import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import { createDeptTool } from "../../src/tools/boss/dept.ts";
import { createWorktreeTool } from "../../src/tools/boss/worktree.ts";
import type { StewardRuntime } from "../../src/workflow/runtime.ts";

// Gate: `messageZh` is the Chinese original read by the `/steward` command path; the model may only see the English `message`.
// Here the runtime is stubbed so every receipt carries `messageZh`, then the boss-side dept / worktree tools are run,
// asserting that the whole JSON returned to the model contains neither the `messageZh` key nor that Chinese original.
const ZH = "已把 2 名成员调到研发部（中文原文样例）";
const receipt = (extra: Record<string, unknown> = {}) => ({ ok: true, message: "English receipt.", messageZh: ZH, ...extra });

function stubRuntime(): StewardRuntime {
	const stub = {
		blockedFromEditing: () => undefined,
		team: undefined,
		createDepartment: async () => receipt({ department: "研发部" }),
		moveMembers: async () => receipt({ moved: ["w1"] }),
		appointManager: async () => receipt(),
		dissolveEmptyDepartment: async () => receipt({ department: "研发部" }),
		inspectWorktree: () => receipt({ diff: "diff --git a/x b/x" }),
		settleWorktree: async () => receipt(),
		pruneWorktrees: () => receipt({ prunedIds: [], prunedBranches: [], keptOrphanBranches: [] }),
	};
	return stub as unknown as StewardRuntime;
}

const ctx = { cwd: "/tmp/message-zh-gate", hasUI: false, ui: { notify: () => {} } } as unknown as ExtensionContext;

function assertNoLeak(label: string, result: unknown): void {
	const json = JSON.stringify(result);
	expect(json.includes("messageZh"), `the JSON returned by ${label} must not contain messageZh: ${json}`).toBe(false);
	expect(json.includes(ZH), `the JSON returned by ${label} must not contain the Chinese original: ${json}`).toBe(false);
}

it("dept tool: create/move/lead/dissolve results carry no messageZh", async () => {
	const tool = createDeptTool(() => stubRuntime());
	// biome-ignore lint/suspicious/noExplicitAny: ToolDefinition's execute parameter types are inferred by typebox; the test feeds arbitrary parameters
	const run = async (params: Record<string, unknown>) => (tool as any).execute("call-1", params, undefined, undefined, ctx);
	assertNoLeak("dept create", await run({ action: "create", name: "研发部", manager: "m1", members: ["w1", "w2"] }));
	assertNoLeak("dept move", await run({ action: "move", department: "研发部", members: ["w1"] }));
	assertNoLeak("dept lead", await run({ action: "lead", department: "研发部", manager: "m1" }));
	assertNoLeak("dept dissolve", await run({ action: "dissolve", department: "研发部" }));
});

it("worktree tool: show/merge/drop/prune results carry no messageZh", async () => {
	const tool = createWorktreeTool(() => stubRuntime());
	// biome-ignore lint/suspicious/noExplicitAny: same as above
	const run = async (params: Record<string, unknown>) => (tool as any).execute("call-2", params, undefined, undefined, ctx);
	assertNoLeak("worktree show", await run({ action: "show", taskId: "t-1" }));
	assertNoLeak("worktree merge", await run({ action: "merge", taskId: "t-1" }));
	assertNoLeak("worktree drop", await run({ action: "drop", taskId: "t-1" }));
	assertNoLeak("worktree prune", await run({ action: "prune", dryRun: true }));
});
