/**
 * Contract gate for the CLI/tool `dept dissolve` boundary:
 * the CLI `/ordon dept dissolve` permanently dissolves either an empty or occupied department (firing any members,
 * archiving their workspaces, and deleting its board), while the model-side `dept({ action: "dissolve" })` tool
 * only retires empty-shell departments.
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

/** Minimal command deps: counts dissolveDepartment calls and records confirm dialogs instead of touching disk. */
function makeDeps(language: "en" | "zh", opts: { departments?: DeptLine[] } = {}) {
	const notes: Array<{ msg: string; level?: string }> = [];
	const confirms: Array<{ title: string; body: string }> = [];
	let dissolves = 0;
	const runtime: Record<string, unknown> = {
		config: { bossDelivery: "auto", language },
		dissolveDepartment: async (department: string) => {
			dissolves += 1;
			return { ok: true, message: `dissolved ${department}`, messageZh: `已解散「${department}」` };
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
	return { deps: deps as unknown as CommandDeps, notes, confirms, count: () => dissolves };
}

describe("CLI dept dissolve semantics", () => {
	it("rejects the removed `dept suspend` subcommand with zero side effects and points at dissolve", async () => {
		for (const language of ["en", "zh"] as const) {
			const { deps, notes, count } = makeDeps(language);
			await handleDeptCommand(["suspend", "ops"], deps);
			const out = notes.at(-1);
			expect(count(), `dept suspend must not call dissolveDepartment (${language})`).toBe(0);
			expect(out?.level, `dept suspend must warn instead of acting (${language})`).toBe("warning");
			expect(out?.msg, `warning must list dissolve (${language})`).toContain("dissolve");
		}
	});

	it("dissolves a whole department through `dept dissolve`", async () => {
		const { deps, notes, count } = makeDeps("en");
		await handleDeptCommand(["dissolve", "ops", "phase closed"], deps);
		expect(count(), "dept dissolve must call dissolveDepartment").toBe(1);
		expect(notes.at(-1)?.msg, "dept dissolve must echo the backend receipt").toBe("dissolved ops");
	});

	it("warns before dissolving a memberless department and spells out board deletion", async () => {
		for (const language of ["en", "zh"] as const) {
			const { deps, confirms, count } = makeDeps(language, {
				departments: [{ name: "ops", manager: "", members: [], vacancy: true }],
			});
			await handleDeptCommand(["dissolve", "ops"], deps);
			expect(count(), `the memberless department must still be retired after confirmation (${language})`).toBe(1);
			const confirm = confirms[0];
			expect(confirm, `a confirmation dialog must be opened (${language})`).toBeDefined();
			if (language === "zh") {
				expect(confirm?.title.includes("解散空部门「ops」"), `zh title must say dissolve empty department: ${confirm?.title}`).toBe(true);
				expect(
					confirm?.body.includes("没有成员") && confirm?.body.includes("永久解散") && confirm?.body.includes("删除部门看板"),
					`zh body must state the irreversible dissolve and board deletion: ${confirm?.body}`,
				).toBe(true);
			} else {
				expect(confirm?.title.includes("Dissolve empty department"), `en title must say dissolve empty department: ${confirm?.title}`).toBe(true);
				expect(
					confirm?.body.includes("has no members") && confirm?.body.includes("permanently dissolves") && confirm?.body.includes("deletes its department board"),
					`en body must state the irreversible dissolve and board deletion: ${confirm?.body}`,
				).toBe(true);
				expect(cjk.test(confirm?.body ?? ""), `en body must not contain Chinese: ${confirm?.body}`).toBe(false);
			}
		}
	});

	it("tells the user that dissolving a parent re-parents its sub-departments and fires occupied members permanently", async () => {
		const { deps, confirms, count } = makeDeps("en", {
			departments: [
				{ name: "ops", manager: "m1", members: ["m1", "w1"], vacancy: false },
				{ name: "sub", parent: "ops", depth: 2, manager: "s1", members: ["s1"], vacancy: false },
			],
		});
		await handleDeptCommand(["dissolve", "ops"], deps);
		expect(count(), "a department with members must be dissolved through dissolveDepartment").toBe(1);
		const confirm = confirms[0];
		expect(confirm?.title, `an occupied department uses the dissolve title: ${confirm?.title}`).toContain('Dissolve "ops"');
		expect(
			confirm?.body.includes("permanently dissolves") && confirm?.body.includes("1 sub-department(s)"),
			`the confirm body must warn about permanent dissolution and sub-department reparenting: ${confirm?.body}`,
		).toBe(true);
	});
});

describe("help and tool descriptions document permanent dissolution cleanly", () => {
	it("CLI help documents `dept dissolve` as permanent dissolution and never advertises suspend or recall", () => {
		const en = formatSubcommandHelp("dept") ?? "";
		const zh = formatSubcommandHelp("dept", "zh") ?? "";
		expect(en.includes("dept suspend"), `en help must not advertise dept suspend: ${en}`).toBe(false);
		expect(zh.includes("dept suspend"), `zh help must not advertise dept suspend: ${zh}`).toBe(false);
		expect(en.includes("permanently dissolve") && en.includes("/ordon dept dissolve"), `en help must state permanent dissolve: ${en}`).toBe(true);
		expect(zh.includes("永久解散") && zh.includes("/ordon dept dissolve"), `zh help must state permanent dissolve: ${zh}`).toBe(true);
	});

	it("model-side dept tools describe dissolve as empty-shell only and point occupied dissolution at CLI dissolve", () => {
		const boss = createDeptTool((() => ({})) as unknown as Parameters<typeof createDeptTool>[0]);
		const action = (boss.parameters.properties.action as unknown as { description?: string }).description ?? "";
		expect(action.includes("empty-shell") && action.includes("CLI /ordon dept dissolve"), `boss dept action must state the boundary: ${action}`).toBe(true);
		const member = createMemberDeptTool(1, (() => false) as unknown as EmitMemberEvent, undefined);
		const memberAction = (member.parameters.properties.action as unknown as { description?: string }).description ?? "";
		expect(memberAction.includes("empty-shell") && memberAction.includes("CLI /ordon dept dissolve"), `member dept action must state the boundary: ${memberAction}`).toBe(true);
	});
});
