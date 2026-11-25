/** Role of a team member. `boss` is the single top-level coordinator. */
export type Role = "boss" | "manager" | "worker";

/**
 * Lifecycle state of a member.
 *
 * - `idle`    — hired, no active run
 * - `running` — active run, tokens or tool output flowing
 * - `waiting` — active run, blocked on a human approval
 * - `stuck`   — active run, silent past the stall threshold
 * - `dead`    — process/session gone without a clean finish
 */
export type MemberState = "idle" | "running" | "waiting" | "stuck" | "dead";

export interface Member {
	name: string;
	role: Role;
	department: string;
	hiredAt: string;
	/** Session file that carries this member's transcript across runs. */
	sessionFile: string;
	/** Rack process currently hosting this member, if any. */
	rack?: string;
}

export interface Department {
	name: string;
	/** Member name of the department head. */
	manager: string;
	members: string[];
}

export interface Team {
	version: 1;
	createdAt: string;
	/** Absolute path of the project root this team belongs to. */
	root: string;
	departments: Department[];
	members: Record<string, Member>;
}

export interface MemberStatus {
	name: string;
	state: MemberState;
	/** Epoch ms of the last observed token or tool event. */
	lastEventAt: number;
	/** Epoch ms when the current run started. */
	runStartedAt?: number;
	/** Human-readable current activity, e.g. `bash: pnpm test`. */
	currentTool?: string;
	/** Last assistant text, truncated. */
	lastText?: string;
	taskId?: string;
	/** Set when state is `stuck` or `dead`. */
	note?: string;
}

export interface StewardConfig {
	/** Sessions hosted per rack process. */
	rackSize: number;
	/** Hard cap on total team size. */
	maxTeamSize: number;
	/** Fractional growth that always needs approval, e.g. 0.3 for +30%. */
	growthApprovalThreshold: number;
	/** Absolute size above which hiring needs approval. */
	absoluteApprovalThreshold: number;
	/** Approval prompt timeout in ms; on expiry the boss may self-approve small growth. */
	approvalTimeoutMs: number;
	/** A run with no events for this long and no active tool is considered stuck. */
	stallTimeoutMs: number;
}

export const DEFAULT_CONFIG: StewardConfig = {
	rackSize: 6,
	maxTeamSize: 30,
	growthApprovalThreshold: 0.3,
	absoluteApprovalThreshold: 8,
	approvalTimeoutMs: 300_000,
	stallTimeoutMs: 120_000,
};
