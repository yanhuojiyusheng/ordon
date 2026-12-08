/**
 * `view-*.test.ts` 共用的非测试夹具：假主题、团队快照、假时钟。
 *
 * 只放跨文件复用的东西；单个测试内部的小工坊仍写在各测试文件里。
 */

import { vi } from "vitest";
import type { TUI } from "@earendil-works/pi-tui";
import type { Team } from "../../src/team/types.js";
import type { RenderState } from "../../src/tui/view/render.js";
import type { SnapshotSource } from "../../src/tui/view/snapshot.js";
import type { StewardViewComponent } from "../../src/tui/view/view.js";

export type { RenderState, TUI, SnapshotSource, Team };

/** 测试喉：把结构化假报文一次性收窄成产品类型，避免逐字段补类型。 */
export function dev<T>(value: unknown): T {
	return value as unknown as T;
}

/** 按位取项：`noUncheckedIndexedAccess` 下把「数组第 i 项」收窄成确定元素。 */
export function nth<T>(items: readonly T[], index: number): T {
	return items[index] as T;
}

/** 取首/末项：测试里大量「第一行/最后一行」断言，避免 `noUncheckedIndexedAccess` 噪音。 */
export function first<T>(items: readonly T[]): T {
	return items[0] as T;
}

export function last<T>(items: readonly T[]): T {
	return items[items.length - 1] as T;
}

/** 只读窥探私有字段/内部态：`peek<{ tasksCursor: number }>(comp).tasksCursor`。 */
export function peek<T>(target: unknown): T {
	return target as unknown as T;
}

/** randomUUID 输出形状：`xxxxxxxx-xxxx-…`（8-4-4-4-12 hex）。 */
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** 组件实际接受的主题形状（测试只用到 `appearance` / `getFgAnsi` / `getColorMode`）。 */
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
			codename: "小规",
			role: "planner",
			department: "",
			hiredAt: "2026-01-01",
			sessionFile: "s0",
			generation: 1,
			cost: 0.05,
			usage: { input: 1000, output: 500, cacheRead: 0, cacheWrite: 0, total: 1500 },
		},
	};
	const departments: FakeDepartment[] = [];
	const deptNames = ["前端部", "后端部", "质量部", "平台部", "数据部", "安全部"];
	for (let d = 0; d < deptCount; d++) {
		const dName = deptNames[d] ?? `部门${d + 1}`;
		const mgrName = `m${d + 1}`;
		const deptMemberNames = [mgrName];
		members[mgrName] = {
			name: mgrName,
			codename: `部长${d + 1}`,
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
				codename: `员工${d + 1}-${w}`,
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
		currentTask: overrides.currentTask ?? "重构登录模块",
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
 * 假时钟：包装 `vi.useFakeTimers()`，记下每次 `setTimeout` 排期与 `clearTimeout` 回收，
 * 让「限频重试间隔 / dispose 撤定时器」这类断言能直接看排期表。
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
