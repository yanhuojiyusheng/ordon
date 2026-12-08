import * as __load2 from "../../src/project/config.js";
import * as __load17 from "../../src/project/paths.js";
import { stewardPaths } from "../../src/project/paths.js";
import * as __load3 from "../../src/prompts/roles.js";
import { rolePrompt } from "../../src/prompts/roles.js";
import * as __load13 from "../../src/rack/member-tasks.js";
import * as __load8 from "../../src/rack/rack-protocol.js";
import * as __load5 from "../../src/team/authz.js";
import { applyHire, authorize } from "../../src/team/authz.js";
import * as __load0 from "../../src/team/department.js";
import { alignDepartments, appointManager, checkDepartments, createDepartment, departmentBy as departmentByLike, departmentLabel, departmentOf, membersOf, migrateDirect, moveInto, vacancies } from "../../src/team/department.js";
import * as __load1 from "../../src/team/team.js";
import { ensureDirs, fireMembers, hireMembers, loadTeam, saveTeam } from "../../src/team/team.js";
import * as __load4 from "../../src/team/types.js";
import * as __load14 from "../../src/tools/boss/board.js";
import * as __load15 from "../../src/tools/boss/create-task.js";
import * as __load9 from "../../src/tools/boss/dept.js";
import * as __load16 from "../../src/tools/boss/talk.js";
import * as __load10 from "../../src/tools/member/index.js";
import * as __load11 from "../../src/tools/member/report.js";
import * as __load6 from "../../src/workflow/handover.js";
import * as __load7 from "../../src/workflow/inject.js";
import * as runtimeModule from "../../src/workflow/runtime.js";
import { StewardRuntime, upOf as upOfLike } from "../../src/workflow/runtime.js";
import * as __load18 from "../../src/workflow/suspend.js";
import * as __load12 from "../../src/workflow/task-store.js";
import type { Department, Member, Team } from "../../src/team/types.js";
export type { Department, Member, Team };
import type { AssignedTaskRecord } from "../../src/workflow/runtime-types.js";
export type { AssignedTaskRecord };
import { freshProject } from "../helpers/fixture.js";
import { fixtureTeam, hireApproved } from "../helpers/team-factory.js";

/** 用例里手工记录的回调事件/回执（字段按各用例实际读取的键放宽，只补类型不改断言）。 */
export type LoggedEvent = {
	kind?: string;
	requestId?: string;
	generation?: number;
	action?: string;
	members?: string[];
	manager?: string;
	status?: string;
	tasks?: string[];
	escalate?: boolean;
	severity?: string;
	text?: string;
	department?: string;
	board?: string;
	target?: string;
	streaming?: boolean;
	actor?: string;
	name?: string;
	who?: string;
	mode?: string;
	urgent?: string;
	delivery?: string;
};
/** 成员身份（bindRole 的第 4 个实参，用例只读这几个键）。 */
export type MemberIdentity = { codename?: string; up?: string; department?: string; parentDepartment?: string; model?: string };
/** runtime 的内部件在 TS 里标成 private，但用例按旧行为直接驱动它们：只放宽结构类型，不改行为。 */
export type RuntimeInternals = {
	delivery: {
		replyToManager: (actor: Member | undefined, text: string) => Promise<void> | void;
		handleMemberDept: (member: Member | Record<string, unknown>, event: LoggedEvent | undefined) => Promise<void> | void;
		handleMemberBoard: (
			member: Member | Record<string, unknown>,
			event: LoggedEvent | Record<string, unknown>,
		) => Promise<void> | void;
		deliverReport: (member: Member | Record<string, unknown>, report: Record<string, unknown>) => Promise<void> | void;
		deliverMemberDirect: (name: string, text: string, options?: Record<string, unknown>) => Promise<void> | void;
	};
	tasks: {
		mutateAssignedTasks: (
			edit: (tasks: Map<string, AssignedTaskRecord>, markDirty: (name?: string) => unknown) => unknown,
			options?: { strict?: boolean },
		) => unknown;
	};
	followUpBatcher: { enqueue: (who: string, item: Record<string, unknown>) => void };
	pending: Map<string, Record<string, unknown>>;
	waitBarriers: {
		arm(who: string, ids: string[]): void;
		intercept(who: string, item: Record<string, unknown>): void;
		has(who: string): boolean;
	};
	/** 用例既装桩也直接驱动这几个槽位（bindRole 的原始实现会被包一层再放回去）。 */
	pool: {
		eventHandlers: Array<(member: string, event: Record<string, unknown>) => void>;
		bindRole: (member: string, role: string, prompt?: string, identity?: MemberIdentity) => unknown;
		rebindRole: (member: string, role?: string) => unknown;
		markRoleDirty: (member: string) => unknown;
		rebind: (member: string) => unknown;
		setContext: (member: string, context: unknown) => unknown;
		insert: (who: string, text: string, deliveryId?: string, streaming?: "steer" | "followUp") => unknown;
		say: (member: string, text: string, options?: { spawn?: boolean }) => unknown;
		abort: (member: string) => unknown;
		[key: string]: unknown;
	};
	steerBatcher: {
		count(who: string): number;
		has(who: string): boolean;
		enqueue(who: string, item: Record<string, unknown>): void;
	};
	tracker: { begin(member: string, taskId?: string): void; finish(member: string): void };
	usageTracker: {
		activatePrimary(taskId: string, context: Record<string, unknown>, snapshot: unknown): void;
		consumeTask(
			member: string,
			generation: number,
			taskId: string,
			snapshot: unknown,
		): { meta?: Record<string, unknown> } | undefined;
	};
};
export const inner = (runtime: unknown): RuntimeInternals => runtime as unknown as RuntimeInternals;
/** 工具调用的最小结果形状（断言只读 isError/details/content）。 */
export type ToolCallResult = { isError?: boolean; details?: Record<string, unknown>; content?: unknown };
/** 工具 execute 真实签名带 5 个位置参数（id/params/signal/onUpdate/ctx）；用例只关心前两个。 */
export const runTool = <T = ToolCallResult,>(
	tool: unknown,
	id: string,
	params: unknown,
	...extra: unknown[]
): Promise<T> => (tool as { execute: (...args: unknown[]) => Promise<T> }).execute(id, params, extra[0], extra[1], extra[2]);
/** 取判定结果的失败原因（旧写法直接读 `.reason`，这里补 union 收窄）。 */
export const reasonOf = (result: { ok: boolean; reason?: string }): string => result.reason ?? "";
/** 取判定结果的回执文案（旧写法直接读 `.message`）。 */
export const msgOf = (result: { ok: boolean; message?: string }): string => result.message ?? "";
/** 取工具结果的文本内容（content 条目可能是图片块）。 */
export const textOf = (result: { content?: unknown }): string =>
	((result.content ?? []) as Array<{ text?: string }>).map((item) => item.text ?? "").join("");
export const must = <T,>(value: T | undefined, message: string): T => {
	if (value === undefined) throw new Error(message);
	return value;
};
/** 按部门名取部门索引（旧用 `.departments.find(...)`，这里补齐可能为空的类型）。 */
/** 按位置取部门索引（旧写法 `team.departments[0]`，这里补下标可能为空的类型）。 */
export const deptAt = (team: Team, index: number): Department => must(team.departments[index], `缺少第 ${index} 个部门`);
/** 按部门名取部门索引（旧写法 `.departments.find(...)`，这里补可能为空的类型）。 */
export const findDept = (team: Team, name: string): Department => {
	const dept = team.departments.find((item) => item.name === name);
	if (!dept) throw new Error(`花名册里没有部门 ${name}`);
	return dept;
};
/** 按成员名取花名册条目（旧用 `memberOf(team, "x")`，这里补齐下标可能为空的类型）。 */
export const memberOf = (team: Team, name: string): Member => {
	const member = team.members[name];
	if (!member) throw new Error(`花名册里没有成员 ${name}`);
	return member;
};
export const __ctx = { StewardRuntime, freshProject, hireMembers, loadTeam, saveTeam };

import {
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import {
	tmpdir,
} from "node:os";
import {
	join,
} from "node:path";
export {
	__load0,
	__load1,
	__load2,
	__load3,
	__load4,
	__load5,
	__load6,
	__load7,
	__load8,
	__load9,
	__load10,
	__load11,
	__load12,
	__load13,
	__load14,
	__load15,
	__load16,
	__load17,
	__load18,
	runtimeModule,
	StewardRuntime,
	upOfLike,
	stewardPaths,
	rolePrompt,
	applyHire,
	authorize,
	alignDepartments,
	appointManager,
	checkDepartments,
	createDepartment,
	departmentByLike,
	departmentLabel,
	departmentOf,
	membersOf,
	migrateDirect,
	moveInto,
	vacancies,
	ensureDirs,
	fireMembers,
	hireMembers,
	loadTeam,
	saveTeam,
	mkdtempSync,
	rmSync,
	writeFileSync,
	tmpdir,
	join,
	freshProject,
	fixtureTeam,
	hireApproved,
};
