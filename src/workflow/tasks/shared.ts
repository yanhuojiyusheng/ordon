import type { NotPromise } from "../../project/lock.js";
import type { TaskLifecycleState } from "../inject.js";
import type { AssignedTaskRecord } from "../runtime-types.js";
import type { TaskStoreMutateOptions, TaskStoreMutation } from "../task-store.js";

/** Signature of `TaskController.mutateAssignedTasks` passed into extracted lifecycle modules. */
export type MutateAssignedTasksFn = <T>(
	mutate: (tasks: Map<string, AssignedTaskRecord>, markDirty: () => void) => T & NotPromise<T>,
	options?: Omit<TaskStoreMutateOptions<T>, "closing">,
) => TaskStoreMutation<T>;

/** Raised inside the ledger lock when ownership no longer allows the write: caught outside the lock and turned into a refusal. */
export class OwnershipRefused extends Error {
	readonly reason: string;

	constructor(reason: string) {
		super(reason);
		this.reason = reason;
		this.name = "OwnershipRefused";
	}
}

/**
 * Raised when the locked write finds the row gone although the caller demanded one (`requireExistingRow`): another front-end
 * settled this ticket between the caller's filter and this write, so the snapshot must never be rebuilt into a ghost row.
 */
export class RowVanished extends Error {
	readonly taskId: string;

	constructor(taskId: string) {
		super(`the task is no longer on the ledger (possibly settled by another front-end); ${taskId} was not enqueued`);
		this.taskId = taskId;
		this.name = "RowVanished";
	}
}

/** Row states allowed in a dispatch start window: `queued` while a write task waits, `active` otherwise. */
export const START_STATES = ["active", "queued"] as const satisfies readonly TaskLifecycleState[];

/**
 * Verdict of the pre-start ledger credential: `delivered` means the row already carries `report(done)` (the member's own live turn reported
 * before this round dequeued). The dispatch must not re-run it — the delivered body settles through the delivery path — while a `stale` row
 * means another front-end settled or reassigned the ticket and this round must not start at all.
 */
export type StartGate = { kind: "stale"; reason: string } | { kind: "delivered" } | undefined;
