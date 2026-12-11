import { expect, it } from "vitest";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { freshRepo, internals } from "./_worktree-fixture.ts";

/**
 * #46 (reviewer finding): `focusOn`/`memberTarget` used to return English only, so `commands.ts`'s `humanText` had no `messageZh`
 * to pick and zh users still saw English; `settleAllWorktrees` also dropped the coordinator's `failedZh`. Both halves are pinned
 * here at the runtime seam, before any command-layer copy.
 */
const runtime = (dir: string): StewardRuntime => new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });

it("focusOn's unknown-member refusal carries a Chinese original next to the English message", () => {
	const rt = runtime(freshRepo("rt-focuson-zh"));
	const results = [rt.focusOn("ghost"), rt.focusOn("codex")];
	for (const res of results) {
		expect(res.ok, "an unknown member must be refused").toBe(false);
		if (res.ok) continue;
		expect(res.message, "the English half stays").toContain("No such member");
		expect(res.messageZh, "the Chinese half must exist instead of being derived from English").toContain("\u6ca1\u6709\u8fd9\u4e2a\u6210\u5458");
	}
});

it("settleAllWorktrees forwards failedZh and messageZh from the coordinator", async () => {
	const rt = runtime(freshRepo("rt-settleall-zh"));
	const coord = internals(rt).worktrees;
	Object.assign(coord, {
		settleAllWorktrees: async () => ({
			ok: false,
			dropped: 0,
			droppedIds: [],
			failed: ["t-1: members are still resident"],
			failedZh: ["t-1\uff1a\u4ecd\u6709\u6210\u5458\u9a7b\u7559\u8be5\u5de5\u4f5c\u6811"],
			message: "dropped 0 items, but 1 items still failed to clean up",
			messageZh: "\u5df2\u4e22\u5f03 0 \u9879\uff0c\u4f46\u4ecd\u6709 1 \u9879\u6e05\u7406\u5931\u8d25",
		}),
	} satisfies Partial<typeof coord>);
	const res = await rt.settleAllWorktrees({ force: true });
	expect(res.ok).toBe(false);
	expect(res.failed, "the model-facing English array stays").toEqual(["t-1: members are still resident"]);
	expect(res.message).toBe("dropped 0 items, but 1 items still failed to clean up");
	expect(res.messageZh, "the batch receipt must stay bilingual").toBe("\u5df2\u4e22\u5f03 0 \u9879\uff0c\u4f46\u4ecd\u6709 1 \u9879\u6e05\u7406\u5931\u8d25");
	expect(res.failedZh, "the per-item Chinese failures must travel too").toEqual([
		"t-1\uff1a\u4ecd\u6709\u6210\u5458\u9a7b\u7559\u8be5\u5de5\u4f5c\u6811",
	]);
});
