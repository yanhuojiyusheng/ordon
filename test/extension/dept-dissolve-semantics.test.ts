/**
 * Contract gate for the CLI/tool `dept dissolve` split (task #9):
 * the CLI only offers `dept suspend` (whole-department temporary leave), while `dissolve` is a model-side
 * tool action that only retires an empty-shell department. The old CLI `dissolve` alias silently ran
 * `suspendDepartment`, so one word meant two actions; it was removed and must stay removed.
 */
import { describe, expect, it } from "vitest";
import { handleDeptCommand } from "../../src/extension/commands.js";
import { formatSubcommandHelp } from "../../src/extension/command-help.js";
import { createDeptTool } from "../../src/tools/boss/dept.js";
import { createMemberDeptTool } from "../../src/tools/member/dept.js";
import type { EmitMemberEvent } from "../../src/tools/member/request.js";
import type { CommandDeps } from "./helpers/make-command-deps.js";

const cjk = /[\u4e00-\u9fff]/;

/** Minimal department line shape accepted by `runtime.departmentLines()` (the confirm copy only reads name/parent/members). */
type DeptLine = { name: string; parent?: string; depth?: number; manager: string; members: string[]; vacancy: boolean };

/** Minimal command deps: counts suspendDepartment calls and records confirm dialogs instead of touching disk. */
function makeDeps(language: "en" | "zh", opts: { departments?: DeptLine[] } = {}) {
	const notes: Array<{ msg: string; level?: string }> = [];
	const confirms: Array<{ title: string; body: string }> = [];
	let suspends = 0;
	const runtime: Record<string, unknown> = {
		config: { bossDelivery: "auto", language },
		suspendDepartment: async (department: string) => {
			suspends += 1;
			return { ok: true, message: `suspended ${department}`, messageZh: `已整部门暂离「${department}」` };
		},
	};
	if (opts.departments) runtime.departmentLines = () => opts.departments;
	const deps = {
		ctx: {
			ui: {
				notify: (msg: string, level?: string) => notes.push({ msg, level }),
				confirm: async (title: string, body: string) => {
					confirms.push({ title, body });
					return true;
				},
			},
		},
		runtime,
	};
	return { deps: deps as unknown as CommandDeps, notes, confirms, count: () => suspends };
}

describe("CLI dept dissolve semantics", () => {
	it("no longer accepts `dept dissolve`: zero side effects, a warning that names `suspend` and the model-side empty-shell dissolve", async () => {
		for (const language of ["en", "zh"] as const) {
			const { deps, notes, count } = makeDeps(language);
			await handleDeptCommand(["dissolve", "ops"], deps);
			const out = notes.at(-1);
			expect(count(), `dept dissolve must not call suspendDepartment (${language})`).toBe(0);
			expect(out?.level, `dept dissolve must warn instead of acting (${language})`).toBe("warning");
			if (language === "zh") {
				expect(out?.msg.includes("没有 `dept dissolve`") && out?.msg.includes("/steward dept suspend"), `zh warning must point at suspend: ${out?.msg}`).toBe(true);
			} else {
				expect(out?.msg.includes("no `dept dissolve`") && out?.msg.includes("/steward dept suspend") && !cjk.test(out?.msg ?? ""), `en warning must point at suspend and carry no CJK: ${out?.msg}`).toBe(true);
			}
		}
	});

	it("still suspends a whole department through `dept suspend`", async () => {
		const { deps, notes, count } = makeDeps("en");
		await handleDeptCommand(["suspend", "ops", "phase closed"], deps);
		expect(count(), "dept suspend must still call suspendDepartment").toBe(1);
		expect(notes.at(-1)?.msg, "dept suspend must echo the backend receipt").toBe("suspended ops");
	});

	it("warns before dissolving a memberless department: no recall promise, and the board deletion is spelled out", async () => {
		for (const language of ["en", "zh"] as const) {
			const { deps, confirms, count } = makeDeps(language, {
				departments: [{ name: "ops", manager: "", members: [], vacancy: true }],
			});
			await handleDeptCommand(["suspend", "ops"], deps);
			expect(count(), `the memberless department must still be retired after confirmation (${language})`).toBe(1);
			const confirm = confirms[0];
			expect(confirm, `a confirmation dialog must be opened (${language})`).toBeDefined();
			if (language === "zh") {
				expect(confirm?.title.includes("解散空部门「ops」"), `zh title must say dissolve, not suspend: ${confirm?.title}`).toBe(true);
				expect(
					confirm?.body.includes("没有成员") && confirm?.body.includes("不可召回") && confirm?.body.includes("部门看板会被删除"),
					`zh body must state the irreversible dissolve and board deletion: ${confirm?.body}`,
				).toBe(true);
				expect(confirm?.body.includes("30 分钟内可以整部门召回"), `zh body must not promise a recall: ${confirm?.body}`).toBe(false);
			} else {
				expect(confirm?.title.includes("Dissolve empty department"), `en title must say dissolve, not suspend: ${confirm?.title}`).toBe(true);
				expect(
					confirm?.body.includes("has no members") && confirm?.body.includes("no recall") && confirm?.body.includes("department board is deleted"),
					`en body must state the irreversible dissolve and board deletion: ${confirm?.body}`,
				).toBe(true);
				expect(confirm?.body.includes("recalled within 30 minutes"), `en body must not promise a recall: ${confirm?.body}`).toBe(false);
				expect(cjk.test(confirm?.body ?? ""), `en body must not contain Chinese: ${confirm?.body}`).toBe(false);
			}
		}
	});

	it("tells the user that suspending a parent re-parents its sub-departments and a recall will not restore the hierarchy", async () => {
		const { deps, confirms, count } = makeDeps("en", {
			departments: [
				{ name: "ops", manager: "m1", members: ["m1", "w1"], vacancy: false },
				{ name: "sub", parent: "ops", depth: 2, manager: "s1", members: ["s1"], vacancy: false },
			],
		});
		await handleDeptCommand(["suspend", "ops"], deps);
		expect(count(), "a department with members must still be suspended through suspendDepartment").toBe(1);
		const confirm = confirms[0];
		expect(confirm?.title, `a live department keeps the suspend title: ${confirm?.title}`).toContain('Suspend "ops"');
		expect(
			confirm?.body.includes("1 sub-department(s)") && confirm?.body.includes("will not restore the original hierarchy"),
			`the confirm body must warn about the permanent hierarchy change: ${confirm?.body}`,
		).toBe(true);
	});
});

describe("help and tool descriptions keep the two actions apart", () => {
	it("CLI help documents suspend as temporary leave and never advertises the removed dissolve alias", () => {
		const en = formatSubcommandHelp("dept") ?? "";
		const zh = formatSubcommandHelp("dept", "zh") ?? "";
		expect(en.includes("alias dissolve"), `en help must not advertise the removed alias: ${en}`).toBe(false);
		expect(zh.includes("别名 dissolve"), `zh help must not advertise the removed alias: ${zh}`).toBe(false);
		expect(en.includes("temporary leave") && en.includes("CLI has no `dissolve` subcommand"), `en help must state the boundary: ${en}`).toBe(true);
		expect(zh.includes("整部门暂离") && zh.includes("CLI 没有 `dissolve`"), `zh help must state the boundary: ${zh}`).toBe(true);
	});

	it("model-side dept tools describe dissolve as empty-shell only and point live leave at the CLI suspend", () => {
		const boss = createDeptTool((() => ({})) as unknown as Parameters<typeof createDeptTool>[0]);
		const action = (boss.parameters.properties.action as unknown as { description?: string }).description ?? "";
		expect(action.includes("empty-shell") && action.includes("CLI-only /steward dept suspend"), `boss dept action must state the boundary: ${action}`).toBe(true);
		const member = createMemberDeptTool(1, (() => false) as unknown as EmitMemberEvent, undefined);
		const memberAction = (member.parameters.properties.action as unknown as { description?: string }).description ?? "";
		expect(memberAction.includes("empty-shell") && memberAction.includes("CLI-only /steward dept suspend"), `member dept action must state the boundary: ${memberAction}`).toBe(true);
	});
});
