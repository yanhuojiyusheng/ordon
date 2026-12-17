import { expect, it } from "vitest";
import { deliverBarrierReleaseForHost } from "../../src/workflow/delivery/wait-barriers.ts";
import type { ReceiptMeta } from "../../src/workflow/runtime-delivery.ts";
import type { RuntimeHost } from "../../src/workflow/runtime-types.ts";
import { formatBarrierBatch, type BufferedReceipt } from "../../src/workflow/wait-barrier.ts";

/** The release path only reads `team.members[owner].department` off the host, so a stub suffices here. */
const host = { team: { members: {} } } as unknown as RuntimeHost;

type Routed = { route: string; text: string; meta?: ReceiptMeta };

const hooksOf = (staleTaskIds: ReadonlySet<string>) => {
	const routed: Routed[] = [];
	const hooks = {
		filterLiveBarrierReceipts: (_owner: string, collected: readonly BufferedReceipt[]) => ({
			live: collected.filter((item) => item.taskId !== undefined && !staleTaskIds.has(item.taskId)),
			dropped: collected.filter((item) => item.taskId !== undefined && staleTaskIds.has(item.taskId)),
		}),
		barrierReceiptsDone: (collected: readonly BufferedReceipt[]): { taskId: string; version: number }[] =>
			collected.flatMap((item) =>
				item.taskId !== undefined && item.receiptVersion !== undefined
					? [{ taskId: item.taskId, version: item.receiptVersion }]
					: [],
			),
		routeReceipt: (route: string, text: string, meta?: ReceiptMeta) => {
			routed.push({ route, text, ...(meta ? { meta } : {}) });
			return "delivered" as const;
		},
	};
	return { hooks, routed };
};

// ---------------------------------------------------------------- stale-dropping must keep the wait-outcome header and progress payload
it("deliverBarrierRelease: stale-dropping a receipt keeps the timeout header and progress appendix instead of bare bodies", () => {
	// Red/green: with `filtered.dropped.length > 0` the release fell back to joining only the surviving receipt bodies, so the boss
	// lost the `formatBarrierBatch` header (wait outcome / counts / still-in-flight list) and the [IN-FLIGHT PROGRESS] appendix built
	// by releaseWaitBarrierForHost — the wait outcome was simply gone from the message.
	const keep: BufferedReceipt = { taskId: "t-keep", from: "steward", text: "T-KEEP is done", receiptVersion: 1 };
	const stale: BufferedReceipt = { taskId: "t-stale", from: "steward", text: "T-STALE body", receiptVersion: 1 };
	const header = formatBarrierBatch([keep, stale], { reason: "timeout", total: 3, remaining: ["t-live"] });
	const text = `${header}\n\n[IN-FLIGHT PROGRESS]\n- Alex(w1) · t-live · running`;
	const { hooks, routed } = hooksOf(new Set(["t-stale"]));
	const verdict = deliverBarrierReleaseForHost(host, hooks, { owner: "boss", text, collected: [keep, stale] }, "t-keep");
	expect(verdict).toBe("delivered");
	expect(routed, "exactly one routed release").toHaveLength(1);
	const sent = routed[0]!.text;
	expect(sent, "the wait-outcome header survives the drop").toContain("[steward wait timeout]");
	expect(sent, "the still-in-flight note survives the drop").toContain("still in flight: t-live");
	expect(sent, "the surviving receipt body is still carried").toContain("T-KEEP is done");
	expect(sent, "the stale body must not be delivered").not.toContain("T-STALE body");
	expect(sent, "the in-flight progress payload survives the drop").toContain("[IN-FLIGHT PROGRESS]");
	expect(sent, "the progress line survives the drop").toContain("t-live · running");
});

it("deliverBarrierRelease: a shrunk completed batch keeps the batch-receipt header and settles only surviving markers", () => {
	const receipts: BufferedReceipt[] = [
		{ taskId: "t-a", from: "steward", text: "A is done", receiptVersion: 1 },
		{ taskId: "t-b", from: "steward", text: "B is done", receiptVersion: 1 },
		{ taskId: "t-c", from: "steward", text: "C is done", receiptVersion: 1 },
	];
	const text = formatBarrierBatch(receipts, { reason: "completed", total: 3 });
	const { hooks, routed } = hooksOf(new Set(["t-a", "t-c"]));
	const verdict = deliverBarrierReleaseForHost(host, hooks, { owner: "boss", text, collected: receipts }, "t-a");
	expect(verdict).toBe("delivered");
	expect(routed).toHaveLength(1);
	const sent = routed[0]!.text;
	expect(sent, "the batch header survives dropping two of three receipts").toContain(
		"[steward batch receipt] all 3 awaited tasks completed",
	);
	expect(sent).toContain("B is done");
	expect(sent).not.toContain("A is done");
	expect(sent).not.toContain("C is done");
	// Only the surviving receipt's version may settle; the stale ones keep their markers for their own recovery.
	expect(routed[0]!.meta?.receiptsDone).toEqual([{ taskId: "t-b", version: 1 }]);
});

it("deliverBarrierRelease: an intact release text is passed through unchanged", () => {
	const a: BufferedReceipt = { taskId: "t-x", from: "steward", text: "X is done", receiptVersion: 1 };
	const b: BufferedReceipt = { taskId: "t-y", from: "steward", text: "Y is done", receiptVersion: 1 };
	const text = formatBarrierBatch([a, b], { reason: "completed", total: 2 });
	const { hooks, routed } = hooksOf(new Set());
	const verdict = deliverBarrierReleaseForHost(host, hooks, { owner: "boss", text, collected: [a, b] }, "t-x");
	expect(verdict).toBe("delivered");
	expect(routed).toHaveLength(1);
	expect(routed[0]!.text).toBe(text);
});
