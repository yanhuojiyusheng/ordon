/**
  * Shared non-test fixtures for `view-*.test.ts`: fake theme, team snapshot, fake clock.
 *
  * Only cross-file reusable pieces live here; one-off local helpers stay in their own test file.
 */

import { vi } from "vitest";
import type { TUI } from "@earendil-works/pi-tui";
import type { Team } from "../../src/team/types.js";
import type { RenderState } from "../../src/tui/view/render.js";
import type { SnapshotSource } from "../../src/tui/view/snapshot.js";
import type { StewardViewComponent } from "../../src/tui/view/view.js";

export type { RenderState, TUI, SnapshotSource, Team };

/** Test throat: narrow a structured fake payload to product types in one place instead of typing every field. */
export function dev<T>(value: unknown): T {
	return value as unknown as T;
}

/** Indexed access: under `noUncheckedIndexedAccess`, narrow "the i-th array item" to a definite element. */
export function nth<T>(items: readonly T[], index: number): T {
	return items[index] as T;
}

/** First/last item: the tests assert "first row / last row" a lot, avoiding `noUncheckedIndexedAccess` noise. */
export function first<T>(items: readonly T[]): T {
	return items[0] as T;
}

export function last<T>(items: readonly T[]): T {
	return items[items.length - 1] as T;
}

/** Read-only peek at private fields / internal state: `peek<{ tasksCursor: number }>(comp).tasksCursor`. */
export function peek<T>(target: unknown): T {
	return target as unknown as T;
}

/** randomUUID output shape: `xxxxxxxx-xxxx-...` (8-4-4-4-12 hex). */
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The theme shape the component actually accepts (the test only uses `appearance` / `getFgAnsi` / `getColorMode`). */
export type ViewTheme = ConstructorParameters<typeof StewardViewComponent>[1];

export function fakeTheme(appearance = "dark"): ViewTheme {
	const map: Record<string, string> = {
		accent: "\x1b[38;2;90;170;255m",
		success: "\x1b[38;2;80;210;130m",
		warning: "\x1b[38;2;240;190;70m",
		error: "\x1b[38;2;240;90;90m",
		muted: "\x1b[38;2;140;145;160m",
		dim: "\x1b[38;2;100;105;120m",
		text: "\x1b[38;2;230;235;245m",
		borderMuted: "\x1b[38;2;75;80;95m",
		mdLink: "\x1b[38;2;160;140;255m",
		customMessageLabel: "\x1b[38;2;195;130;255m",
	};
	return {
		appearance,
		getColorMode: () => "truecolor",
		getFgAnsi: (token: string) => map[token] ?? "",
	} as unknown as ViewTheme;
}

interface FakeUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	total: number;
}

interface FakeMember {
	name: string;
	codename: string;
	role: string;
	department: string;
	hiredAt: string;
	sessionFile: string;
	generation: number;
	cost: number;
	usage: FakeUsage;
}

interface FakeDepartment {
	name: string;
	manager: string;
	members: string[];
}

export interface FakeTeam {
	version: number;
	createdAt: string;
	root: string;
	departments: FakeDepartment[];
	members: Record<string, FakeMember>;
}

export function makeTeamFixture(deptCount = 3, perDept = 3): Team {
	const members: Record<string, FakeMember> = {
		d1: {
			name: "d1",
			codename: "Reviewer",
			role: "reviewer",
			department: "",
			hiredAt: "2026-01-01",
			sessionFile: "s0",
			generation: 1,
			cost: 0.05,
			usage: { input: 1000, output: 500, cacheRead: 0, cacheWrite: 0, total: 1500 },
		},
	};
	const departments: FakeDepartment[] = [];
	const deptNames = ["Frontend", "Backend", "Quality", "Platform", "Data", "Security"];
	for (let d = 0; d < deptCount; d++) {
		const dName = deptNames[d] ?? `Department ${d + 1}`;
		const mgrName = `m${d + 1}`;
		const deptMemberNames = [mgrName];
		members[mgrName] = {
			name: mgrName,
			codename: `Manager ${d + 1}`,
			role: "manager",
			department: dName,
			hiredAt: "2026-01-01",
			sessionFile: `sm${d}`,
			generation: 1,
			cost: 0.12,
			usage: { input: 2000, output: 1000, cacheRead: 0, cacheWrite: 0, total: 3000 },
		};
		for (let w = 1; w < perDept; w++) {
			const wName = `w${d + 1}_${w}`;
			deptMemberNames.push(wName);
			members[wName] = {
				name: wName,
				codename: `Member ${d + 1}-${w}`,
				role: w === perDept - 1 && d === 2 ? "reviewer" : "worker",
				department: dName,
				hiredAt: "2026-01-01",
				sessionFile: `sw${d}_${w}`,
				generation: 1,
				cost: 0.08,
				usage: { input: 1500, output: 600, cacheRead: 0, cacheWrite: 0, total: 2100 },
			};
		}
		departments.push({ name: dName, manager: mgrName, members: deptMemberNames });
	}
	return { version: 1, createdAt: "2026-01-01", root: "/tmp/demo-proj", departments, members } as unknown as Team;
}

export interface SnapshotOverrides {
	statuses?: Map<string, unknown>;
	draftPhase?: string;
	currentTask?: string;
	pendingApproval?: unknown;
	handoverCounts?: Map<string, unknown>;
	recalls?: unknown[];
	worktreeBranches?: Map<string, unknown>;
	pendingTasks?: Map<string, unknown>;
}

export function makeSnapshotSource(team: Team, overrides: SnapshotOverrides = {}): SnapshotSource {
	const statuses = overrides.statuses ?? new Map<string, unknown>();
	return {
		cwd: "/tmp/demo-proj",
		team,
		draftPhase: overrides.draftPhase ?? "confirmed",
		currentTask: overrides.currentTask ?? "Refactor the login module",
		pendingApproval: () => overrides.pendingApproval,
		statuses: () => statuses,
		handoverCounts: () => overrides.handoverCounts ?? new Map(),
		recalls: () => overrides.recalls ?? [],
		worktreeBranches: () => overrides.worktreeBranches ?? new Map(),
		pendingTasks: () => overrides.pendingTasks ?? new Map(),
		reload: () => {},
	} as unknown as SnapshotSource;
}

export interface MockClock {
	scheduled: Array<{ handle: ReturnType<typeof setTimeout>; ms: number | undefined }>;
	cleared: unknown[];
	tick: (ms: number) => void;
	restore: () => void;
}

/**
  * Fake clock: wraps `vi.useFakeTimers()`, recording every `setTimeout` schedule and `clearTimeout` cancellation, so
  * assertions about rate-limited retry intervals / dispose clearing timers can read the schedule table directly.
 */
export function useMockTimers({ now = 1000 }: { now?: number } = {}): MockClock {
	vi.useFakeTimers({ now });
	const realSetTimeout = globalThis.setTimeout;
	const realClearTimeout = globalThis.clearTimeout;
	const mockedSetTimeout = globalThis.setTimeout;
	const mockedClearTimeout = globalThis.clearTimeout;
	const scheduled: MockClock["scheduled"] = [];
	const cleared: unknown[] = [];
	globalThis.setTimeout = ((fn: () => void, ms?: number, ...rest: unknown[]) => {
		const handle = (mockedSetTimeout as unknown as (f: () => void, m?: number, ...r: unknown[]) => ReturnType<typeof setTimeout>)(fn, ms, ...rest);
		scheduled.push({ handle, ms });
		return handle;
	}) as typeof globalThis.setTimeout;
	globalThis.clearTimeout = ((handle: unknown) => {
		cleared.push(handle);
		return (mockedClearTimeout as unknown as (h: unknown) => void)(handle);
	}) as typeof globalThis.clearTimeout;
	return {
		scheduled,
		cleared,
		tick: (ms) => {
			vi.advanceTimersByTime(ms);
		},
		restore() {
			globalThis.setTimeout = realSetTimeout;
			globalThis.clearTimeout = realClearTimeout;
			vi.useRealTimers();
		},
	};
}
