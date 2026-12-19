import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../..", import.meta.url));
const read = (file: string) => readFileSync(join(root, file), "utf8");
const runPython = (file: string, ...args: string[]) =>
	execFileSync("python3", ["-B", join(root, file), ...args], {
		encoding: "utf8",
		timeout: 20_000,
		env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
	});

describe("direct-hire probe compatibility", () => {
	it("the e2e driver leaves the approval wait behind and uses direct roster enlistment", () => {
		const source = read("scripts/e2e-tui.py");
		expect(source).toContain("def await_direct_hire(");
		expect(source).toContain(
			"first-batch hire joins the roster directly without an approval dialog",
		);
		expect(source).toContain(
			"the directly admitted roster batch is persisted without an approval request",
		);
		for (const legacy of [
			"def await_hire_approval(",
			"def approved_batch(",
			"def send_enter(",
			"APPROVAL_ENTER_DELAY",
			"APPROVAL_ADMIT_TIMEOUT",
		]) {
			expect(source).not.toContain(legacy);
		}
	});

	it("both tmux probes wait for direct roster enrollment instead of approval helpers", () => {
		for (const file of [
			"scripts/probe-switch.py",
			"scripts/probe-flicker.py",
		]) {
			const source = read(file);
			expect(source).toContain("def direct_hire_admitted(");
			expect(source).toContain("direct hire enters the roster");
			for (const legacy of [
				"approval_prompt_visible",
				"approved_batch",
				"read_approval",
				"request_id",
				'"Enter"',
			]) {
				expect(source, `${file} still references ${legacy}`).not.toContain(
					legacy,
				);
			}
		}
	});

	it("the e2e preflight and selfcheck, including the fake-tmux direct-hire driver checks, pass", () => {
		expect(runPython("scripts/e2e-tui.py", "--preflight")).toContain(
			"registered 29 checks (expected 29)",
		);
		const output = runPython("scripts/e2e-tui.py", "--selfcheck");
		expect(output).toContain(
			"drive layer: direct roster enlistment is detected without sending Enter or showing a dialog",
		);
		expect(output).toContain(
			"drive layer: a stale approval dialog is recorded but judged not-admitted (negative control)",
		);
		expect(output).toMatch(/69\/69 checks passed/);
	});

	it("both tmux probe offline self-tests pass with the direct-hire criteria", () => {
		for (const file of [
			"scripts/probe-switch.py",
			"scripts/probe-flicker.py",
		]) {
			const output = runPython(file, "--self-test");
			expect(output).toContain("a populated roster counts as direct admission");
			expect(output).toContain("all checks passed");
		}
	});
});
