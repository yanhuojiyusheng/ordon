import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { readBoard, readDepartmentBoard, writeBoard, writeDepartmentBoard } from "../../src/team/team.ts";
import { applyBoardMutation, BOARD_WRITE_MAX_CHARS } from "../../src/workflow/board-edit.ts";
import { redactCommandSecrets } from "../../src/workflow/report.ts";
import { freshProject } from "../helpers/fixture.ts";

it("writeBoard redacts credentials before they hit disk (API_KEY / token / Bearer / JSON)", () => {
	const { paths } = freshProject("board-redact-root");
	const secretValues = [
		"sk-boardrootsecret123456",
		"tok_board_secret_value_9f8e7d",
		"bearer_board_secret_abcdef123456",
		"json_board_secret_qwerty",
	];
	const content = [
		"# Goal",
		"API_KEY=sk-boardrootsecret123456",
		"TOKEN: tok_board_secret_value_9f8e7d",
		"Authorization: Bearer bearer_board_secret_abcdef123456",
		'{"token": "json_board_secret_qwerty"}',
		"- keep this plain line",
	].join("\n");
	writeBoard(paths, content);
	const onDisk = readFileSync(paths.board, "utf8");
	for (const secret of secretValues) {
		expect(onDisk, `raw secret ${secret} must never reach the board file`).not.toContain(secret);
	}
	expect(onDisk).toContain("[REDACTED]");
	expect(onDisk).toContain("- keep this plain line");
	expect(readBoard(paths)).toBe(onDisk);
});

it("writeDepartmentBoard redacts credentials before they hit disk", () => {
	const { paths } = freshProject("board-redact-dept");
	const content = [
		"## dept plan",
		"API_KEY=sk-deptsecret123456",
		"token: dept_secret_token_123456",
		"Bearer dept_bearer_secret_abcdef123456",
		'{"api_key": "dept_json_secret_abcdef"}',
	].join("\n");
	const file = writeDepartmentBoard(paths, "R&D", content);
	const onDisk = readFileSync(file, "utf8");
	for (const secret of [
		"sk-deptsecret123456",
		"dept_secret_token_123456",
		"dept_bearer_secret_abcdef123456",
		"dept_json_secret_abcdef",
	]) {
		expect(onDisk, `raw secret ${secret} must never reach the department board file`).not.toContain(secret);
	}
	expect(onDisk).toContain("[REDACTED]");
	expect(readDepartmentBoard(paths, "R&D")).toBe(onDisk);
});

it("applyBoardMutation redacts the returned next content and measures the redacted length against the cap", () => {
	const mutated = applyBoardMutation("", { content: "API_KEY=sk-mutatedsecret123456\nplain" });
	expect(mutated.ok).toBe(true);
	if (!mutated.ok) return;
	expect(mutated.next).not.toContain("sk-mutatedsecret123456");
	expect(mutated.next).toBe(redactCommandSecrets("API_KEY=sk-mutatedsecret123456\nplain"));

	// A board that fits before redaction but grows past the cap once `[REDACTED]` is substituted must be refused,
	// because the bytes actually written are the redacted ones.
	const nearCap = `${"a".repeat(BOARD_WRITE_MAX_CHARS - 12)}\nAPI_KEY=x`;
	expect(nearCap.length).toBeLessThanOrEqual(BOARD_WRITE_MAX_CHARS);
	expect(redactCommandSecrets(nearCap).length).toBeGreaterThan(BOARD_WRITE_MAX_CHARS);
	const refused = applyBoardMutation("", { content: nearCap });
	expect(refused.ok).toBe(false);
	if (!refused.ok) {
		expect(refused.message).toContain(`${BOARD_WRITE_MAX_CHARS}-character limit`);
	}
});
