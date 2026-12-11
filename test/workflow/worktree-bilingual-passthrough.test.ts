import { join } from "node:path";
import { expect, it } from "vitest";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import * as wt from "../../src/workflow/worktree.ts";
import type { WorktreeRecord } from "../../src/workflow/worktree.ts";
import { freshRepo, internals } from "./_worktree-fixture.ts";

/**
 * #38 (reviewer round 5, observation P2 "lost reasonZh"): `worktree.ts:1638` and `runtime.ts:3080` used to forward only
 * `resolveMergeTarget`'s English `reason`, so the `/steward` command path and manual triage silently degraded to English.
 * These cases pin the bilingual halves on the failure seams: target resolution, the runtime merge wrapper, the runtime
 * sync wrapper, and the batch-cleanup wrapper (`discardAllWorktrees`, which used to drop `messageZh`/`failedZh` too).
 */

const record = (dir: string): WorktreeRecord =>
	({
		taskId: "t-bilingual",
		root: dir,
		path: join(dir, "isolated"),
		branch: "steward/t-bilingual",
		base: "main",
		// A parentPath that canonicalizes to the same root would look like a root target; this nested directory is what
		// makes `resolveMergeTarget` reject the explicit squash.
		parentPath: join(dir, "dept-eng"),
	}) as WorktreeRecord;

const runtime = (dir: string): StewardRuntime => new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });

/** Narrow seam: the coordinator methods the runtime wrappers call, so a stub can prove what the wrapper forwards. */
it("resolveMergeTarget's Chinese original survives the worktree.ts merge precheck (was dropped at worktree.ts:1638)", () => {
	const dir = freshRepo("wt-bilingual-worktree");
	const res = wt.mergeWorktree(record(dir), { targetDir: join(dir, "dept-eng"), strategy: "squash" });
	expect(res.ok, `a nested squash must be rejected before any git change: ${JSON.stringify(res)}`).toBe(false);
	expect(res.reason, "the English half stays").toBeTruthy();
	expect(res.reasonZh, "the pre-migration Chinese half must be forwarded, not dropped").toContain("\u5d4c\u5957\u90e8\u95e8\u76ee\u6807");
	expect(res.reasonZh, "the Chinese half must keep the same rejection semantics").toContain("\u4e0d\u652f\u6301 squash");
});

it("the runtime merge wrapper forwards both halves of a target-resolution failure (was dropped at runtime.ts:3080)", () => {
	const dir = freshRepo("wt-bilingual-runtime");
	const rt = runtime(dir);
	// Only the record lookup is stubbed: target resolution itself must reject the nested squash before any coordinator call.
	const coord = internals(rt).worktrees;
	Object.assign(coord, { worktreeOf: () => record(dir) } satisfies Partial<typeof coord>);
	const res = rt.mergeWorktree("t-bilingual", { targetDir: join(dir, "dept-eng"), strategy: "squash" });
	expect(res.ok, "the wrapper must refuse the nested squash").toBe(false);
	expect(res.message, "the English half stays").toBeTruthy();
	expect(res.messageZh, "the Chinese half must travel with the English one").toContain("\u5d4c\u5957\u90e8\u95e8\u76ee\u6807");
});

it("the runtime sync wrapper forwards the coordinator's Chinese failure reason", () => {
	const dir = freshRepo("wt-bilingual-sync");
	const rt = runtime(dir);
	const coord = internals(rt).worktrees;
	Object.assign(coord, {
		syncWorktree: () => ({ ok: false, message: "sync failed", messageZh: "\u540c\u6b65\u5931\u8d25\uff1a\u73b0\u573a\u5df2\u4fdd\u7559" }),
	} satisfies Partial<typeof coord>);
	const res = rt.syncWorktree("t-bilingual");
	expect(res.ok).toBe(false);
	expect(res.message).toBe("sync failed");
	expect(res.messageZh, "sync failures must not degrade to English").toBe("\u540c\u6b65\u5931\u8d25\uff1a\u73b0\u573a\u5df2\u4fdd\u7559");
});

it("runtime.discardAllWorktrees forwards both the message and the per-item failure Chinese originals", () => {
	const dir = freshRepo("wt-bilingual-drop");
	const rt = runtime(dir);
	const coord = internals(rt).worktrees;
	Object.assign(coord, {
		discardAllWorktrees: () => ({
			ok: false,
			dropped: 1,
			droppedIds: ["t-a"],
			failed: ["t-b: members are still resident"],
			failedZh: ["t-b\uff1a\u4ecd\u6709\u6210\u5458\u9a7b\u7559\u8be5\u5de5\u4f5c\u6811"],
			message: "dropped 1 items, but 1 items still failed to clean up",
			messageZh: "\u5df2\u4e22\u5f03 1 \u9879\uff0c\u4f46\u4ecd\u6709 1 \u9879\u6e05\u7406\u5931\u8d25",
		}),
	} satisfies Partial<typeof coord>);
	const res = rt.discardAllWorktrees({ force: true });
	expect(res.ok).toBe(false);
	expect(res.failed, "the model-facing English array stays").toEqual(["t-b: members are still resident"]);
	expect(res.message).toBe("dropped 1 items, but 1 items still failed to clean up");
	expect(res.messageZh, "the batch-cleanup receipt must stay bilingual instead of degrading to English").toBe(
		"\u5df2\u4e22\u5f03 1 \u9879\uff0c\u4f46\u4ecd\u6709 1 \u9879\u6e05\u7406\u5931\u8d25",
	);
	expect(res.failedZh, "the per-item Chinese failures must travel too").toEqual(["t-b\uff1a\u4ecd\u6709\u6210\u5458\u9a7b\u7559\u8be5\u5de5\u4f5c\u6811"]);
});
