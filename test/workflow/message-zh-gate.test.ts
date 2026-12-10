import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import { createDeptTool } from "../../src/tools/boss/dept.ts";
import { createWorktreeTool } from "../../src/tools/boss/worktree.ts";
import type { StewardRuntime } from "../../src/workflow/runtime.ts";

// 门禁：`messageZh` 是给 `/steward` 命令路径读的中文原文，模型只能看到英文 `message`。
// 这里把 runtime 打桩成「每条回执都带 messageZh」，再跑 boss 侧 dept / worktree 工具，
// 断言工具返回给模型的整份 JSON 里既没有 `messageZh` 这个键、也没有那段中文原文。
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
	expect(json.includes("messageZh"), `${label} 的返回 JSON 不得出现 messageZh：${json}`).toBe(false);
	expect(json.includes(ZH), `${label} 的返回 JSON 不得包含中文原文：${json}`).toBe(false);
}

it("dept 工具：create/move/lead/dissolve 的返回不含 messageZh", async () => {
	const tool = createDeptTool(() => stubRuntime());
	// biome-ignore lint/suspicious/noExplicitAny: ToolDefinition 的 execute 参数类型由 typebox 推断，测试里按任意参数喂
	const run = async (params: Record<string, unknown>) => (tool as any).execute("call-1", params, undefined, undefined, ctx);
	assertNoLeak("dept create", await run({ action: "create", name: "研发部", manager: "m1", members: ["w1", "w2"] }));
	assertNoLeak("dept move", await run({ action: "move", department: "研发部", members: ["w1"] }));
	assertNoLeak("dept lead", await run({ action: "lead", department: "研发部", manager: "m1" }));
	assertNoLeak("dept dissolve", await run({ action: "dissolve", department: "研发部" }));
});

it("worktree 工具：show/merge/drop/prune 的返回不含 messageZh", async () => {
	const tool = createWorktreeTool(() => stubRuntime());
	// biome-ignore lint/suspicious/noExplicitAny: 同上
	const run = async (params: Record<string, unknown>) => (tool as any).execute("call-2", params, undefined, undefined, ctx);
	assertNoLeak("worktree show", await run({ action: "show", taskId: "t-1" }));
	assertNoLeak("worktree merge", await run({ action: "merge", taskId: "t-1" }));
	assertNoLeak("worktree drop", await run({ action: "drop", taskId: "t-1" }));
	assertNoLeak("worktree prune", await run({ action: "prune", dryRun: true }));
});
