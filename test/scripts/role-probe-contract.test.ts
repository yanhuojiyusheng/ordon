/**
 * Regression pin for the role probe's v3 contract.
 *
 * scripts/role-probe.mjs used to hardcode the retired v1 task tools (get_task/create_task/update_task/rework_task/finish_task),
 * so its first four assertions could never pass, while the v3 management tools (create_wf/pool/update_wf/finish_wf/get_wf)
 * were never checked for leaking into non-manager roles. The probe must derive its expected/forbidden tool sets from the
 * single authoritative ROLE_TOOLS table, stay runnable offline (`--selfcheck`), and cover every microkernel role
 * (boss foreground + the four rack member roles).
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ROLE_PREAMBLES } from "../../src/rack/member-cwd.js";
import { ROLE_TOOLS } from "../../src/rack/rack-protocol.js";

const root = fileURLToPath(new URL("../..", import.meta.url));
const probePath = join(root, "scripts/role-probe.mjs");
const source = readFileSync(probePath, "utf8");
const RETIRED_V1_TOOLS = ["create_task", "update_task", "rework_task", "finish_task", "get_task"];
const MEMBER_ROLES = ["manager", "worker", "reviewer", "explorer"] as const;

describe("role-probe v3 contract", () => {
	it("the probe drops the retired v1 task tools and derives its contract from ROLE_TOOLS", () => {
		for (const tool of RETIRED_V1_TOOLS) {
			expect(source, `role-probe.mjs still hardcodes the retired v1 tool ${tool}`).not.toMatch(
				new RegExp(`\\b${tool}\\b`),
			);
		}
		expect(source, "role-probe.mjs must read the authoritative table from src/rack/rack-protocol.ts").toContain(
			"rack-protocol.ts",
		);
		expect(source, "role-probe.mjs must derive its expectations from ROLE_TOOLS").toContain("ROLE_TOOLS");
	});

	it("the offline self-check passes and covers every microkernel role (boss foreground plus the rack member roles)", () => {
		expect(source, "role-probe.mjs must expose an offline --selfcheck path").toContain("--selfcheck");
		const output = execFileSync(process.execPath, [probePath, "--selfcheck"], {
			encoding: "utf8",
			timeout: 60_000,
			cwd: root,
		});
		expect(output).toContain("all checks passed");
		expect(output).not.toMatch(/^FAIL\b/m);
		// The microkernel's five roles split into the foreground boss and the four rack member roles ROLE_TOOLS declares.
		expect(Object.keys(ROLE_PREAMBLES).sort()).toEqual(["boss", ...MEMBER_ROLES].sort());
		expect(Object.keys(ROLE_TOOLS).sort()).toEqual([...MEMBER_ROLES].sort());
		expect(output).toContain("five microkernel roles");
		for (const role of MEMBER_ROLES) {
			expect(output, `the self-check must derive the ${role} contract`).toContain(
				`role ${role} derives its v3 contract from ROLE_TOOLS`,
			);
		}
		for (const role of ["reviewer", "explorer"] as const) {
			expect(output, `the self-check must prove ${role}'s forbidden set guards management tools`).toContain(
				`role ${role} derived forbidden set guards the v3 management tools and writes`,
			);
		}
	});

	it("ROLE_TOOLS keeps the v3 management tools on manager only so the probe's leak detection has real targets", () => {
		const management = [
			"board",
			"hire",
			"fire",
			"dept",
			"pool",
			"create_wf",
			"update_wf",
			"finish_wf",
			"note",
		];
		for (const tool of management) {
			expect(ROLE_TOOLS.manager, `manager must own ${tool}`).toContain(tool);
		}
		for (const role of ["worker", "reviewer", "explorer"] as const) {
			expect(ROLE_TOOLS[role], `${role} keeps the read-only task query get_wf`).toContain("get_wf");
			expect(ROLE_TOOLS[role], `${role} owns tailored leaf bg_task`).toContain("bg_task");
			for (const tool of [...management, ...(role === "worker" ? [] : ["worktree"])]) {
				expect(ROLE_TOOLS[role], `${role} must not own ${tool}`).not.toContain(tool);
			}
		}
		for (const role of ["reviewer", "explorer"] as const) {
			for (const tool of ["write", "edit"]) {
				expect(ROLE_TOOLS[role], `${role} must not own ${tool}`).not.toContain(tool);
			}
		}
	});
});
