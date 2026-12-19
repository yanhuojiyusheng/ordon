import { expect, it } from "vitest";
import { type ClosingTurnSeal, sealDeliveredTurn, shouldDeferAndSealDoneReport } from "../../src/rack/rack-protocol.ts";

it("rack-protocol seal: an active delivery still seals when a queued rework is waiting for activation", () => {
	const openTasks = [
		{ taskId: "t-active", state: "active" },
		{ taskId: "t-queued", state: "queued" },
	];
	expect(
		shouldDeferAndSealDoneReport({ busy: true, escalate: false, taskId: "t-active", openTasks }),
		"a queued rework is only activated after the turn settles, so report(done) must still defer and seal",
	).toBe(true);

	const seal: ClosingTurnSeal = { generation: 1 };
	expect(
		sealDeliveredTurn(seal, 1, "t-active", { busy: true, openTasks }),
		"a queued rework must not prevent the RPC deliver from sealing the closing turn",
	).toBe(true);
	expect(seal.doneSealedTaskId).toBe("t-active");
});

it("rack-protocol seal: another active or unstated-state task keeps the turn open", () => {
	expect(
		shouldDeferAndSealDoneReport({
			busy: true,
			escalate: false,
			taskId: "t-1",
			openTasks: [
				{ taskId: "t-1", state: "active" },
				{ taskId: "t-2", state: "active" },
			],
		}),
	).toBe(false);

	const seal: ClosingTurnSeal = { generation: 1 };
	expect(
		sealDeliveredTurn(seal, 1, "t-1", {
			busy: true,
			openTasks: [
				{ taskId: "t-1", state: "active" },
				{ taskId: "t-2" },
			],
		}),
	).toBe(false);
	expect(seal.doneSealedTaskId).toBeUndefined();
});
