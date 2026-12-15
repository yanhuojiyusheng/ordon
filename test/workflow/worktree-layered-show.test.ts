import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import type { MemberRpcPayload } from "../../src/rack/rack-protocol.ts";
import { createDepartment } from "../../src/team/department.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { createWorktreeTool } from "../../src/tools/boss/worktree.ts";
import { createMemberWorktreeTool } from "../../src/tools/member/worktree.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import {
	classifyWorktreeFile,
	formatDeliverWorktreeDiff,
	normalizeWorktreeShowFiles,
	normalizeWorktreeShowInclude,
	WORKTREE_SHOW_EXPLICIT_FILE_LINE_CHARS,
} from "../../src/workflow/worktree.ts";

const tmpDirs: string[] = [];
afterEach(() => {
	for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const TOOL_CTX = {} as ExtensionToolContext;

function textOf(result: { content: ReadonlyArray<{ type: string; text?: string }> }): string {
	return result.content
		.filter((part): part is { type: "text"; text: string } => part.type === "text" && typeof part.text === "string")
		.map((part) => part.text)
		.join("\n");
}

function initGitRepo(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tmpDirs.push(dir);
	const git = (args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });
	git(["init", "-b", "master"]);
	git(["config", "user.email", "test@example.com"]);
	git(["config", "user.name", "Tester"]);
	mkdirSync(join(dir, "src/workflow"), { recursive: true });
	mkdirSync(join(dir, "test/workflow"), { recursive: true });
	mkdirSync(join(dir, "docs"), { recursive: true });
	writeFileSync(join(dir, "src/workflow/status.ts"), "export const status = 'init';\n", "utf8");
	writeFileSync(join(dir, "src/workflow/runtime.ts"), "export const runtime = 'init';\n", "utf8");
	writeFileSync(join(dir, "test/workflow/status.test.ts"), "export const testInit = true;\n", "utf8");
	writeFileSync(join(dir, "package.json"), '{\n  "name": "demo",\n  "version": "1.0.0"\n}\n', "utf8");
	writeFileSync(join(dir, "README.md"), "# Demo\n\nInitial docs.\n", "utf8");
	writeFileSync(join(dir, "docs/DESIGN.md"), "# Design\n\nInitial design.\n", "utf8");
	writeFileSync(join(dir, ".gitignore"), ".pi/\n", "utf8");
	git(["add", "."]);
	git(["commit", "-m", "initial"]);
	return dir;
}

it("worktree show helpers: classify files into source/tests/config/docs/other and reject unsafe path filters", () => {
	expect(classifyWorktreeFile("src/workflow/status.ts")).toBe("source");
	expect(classifyWorktreeFile("src/prompts/boss.md")).toBe("source");
	expect(classifyWorktreeFile("scripts/check-docs.mjs")).toBe("source");
	expect(classifyWorktreeFile("test/workflow/status.test.ts")).toBe("tests");
	expect(classifyWorktreeFile("src/utils/foo.spec.ts")).toBe("tests");
	expect(classifyWorktreeFile("tests/e2e/run_smoke.py")).toBe("tests");
	expect(classifyWorktreeFile("package.json")).toBe("config");
	expect(classifyWorktreeFile("tsconfig.test.json")).toBe("config");
	expect(classifyWorktreeFile("vitest.config.ts")).toBe("config");
	expect(classifyWorktreeFile(".github/workflows/ci.yml")).toBe("config");
	expect(classifyWorktreeFile("biome.json")).toBe("config");
	expect(classifyWorktreeFile("README.md")).toBe("docs");
	expect(classifyWorktreeFile("docs/DESIGN.md")).toBe("docs");
	expect(classifyWorktreeFile("src/AGENTS.md")).toBe("docs");
	expect(classifyWorktreeFile("CHANGELOG.md")).toBe("docs");
	expect(classifyWorktreeFile("assets/banner.png")).toBe("other");
	expect(classifyWorktreeFile("notes.txt")).toBe("other");

	expect(normalizeWorktreeShowFiles(["./src/a.ts", "src\\b.ts", "src/a.ts"])).toEqual({
		ok: true,
		files: ["src/a.ts", "src/b.ts"],
	});
	expect(normalizeWorktreeShowFiles(["../escape.ts"]).ok).toBe(false);
	expect(normalizeWorktreeShowFiles(["/etc/passwd"]).ok).toBe(false);
	expect(normalizeWorktreeShowFiles([".pi/steward/tasks.json"]).ok).toBe(false);
	expect(normalizeWorktreeShowFiles(["   "]).ok).toBe(false);

	expect(normalizeWorktreeShowInclude(["docs", "source", "docs"])).toEqual({
		ok: true,
		categories: ["docs", "source"],
	});
	expect(normalizeWorktreeShowInclude(["unknown"]).ok).toBe(false);
	expect(normalizeWorktreeShowInclude([]).ok).toBe(false);
});

it("worktree show (boss): orders source before docs, clips huge README lines without starving code, and supports summary/files/include/pagination", async () => {
	const dir = initGitRepo("steward-wt-layered-");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "Aria", role: "worker", department: "" },
		{ name: "w2", codename: "Bram", role: "worker", department: "" },
	]);
	saveTeam(paths, team);

	const rt = new StewardRuntime({ cwd: dir, sessionId: "sess-wt-layered", deliverToBoss: () => true });
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.runTask = () => new Promise(() => {});

	try {
		rt.start();
		const t1 = await rt.createTask("w1", "Layered review task", undefined, undefined, { isolate: true });
		const t2 = await rt.createTask("w2", "Second task for batch filter", undefined, undefined, { isolate: true });
		for (let i = 0; i < 40 && (!rt.worktreeOf(t1.taskId) || !rt.worktreeOf(t2.taskId)); i += 1) {
			await new Promise((r) => setTimeout(r, 15));
		}
		const wt1 = rt.worktreeOf(t1.taskId)!;
		const wt2 = rt.worktreeOf(t2.taskId)!;
		expect(wt1).toBeDefined();
		expect(wt2).toBeDefined();

		// Put a massive 10,000-char single line in README.md + changes across source, tests, config, docs, and other
		writeFileSync(join(wt1.path, "README.md"), `# Demo\n\n${"long-readme-word ".repeat(650)}\n`, "utf8");
		writeFileSync(join(wt1.path, "docs/DESIGN.md"), "# Design\n\nAdded architecture notes.\n", "utf8");
		writeFileSync(join(wt1.path, "package.json"), '{\n  "name": "demo",\n  "version": "1.1.0"\n}\n', "utf8");
		writeFileSync(
			join(wt1.path, "src/workflow/status.ts"),
			[
				"export const status = 'ready';",
				"// secret check: ghp_1234567890abcdef1234567890abcdef1234",
				...Array.from({ length: 30 }, (_, i) => `export const line${i + 1} = ${i + 1};`),
			].join("\n") + "\n",
			"utf8",
		);
		writeFileSync(
			join(wt1.path, "test/workflow/status.test.ts"),
			Array.from({ length: 25 }, (_, i) => `export const check${i + 1} = ${i + 1};`).join("\n") + "\n",
			"utf8",
		);
		writeFileSync(join(wt1.path, "extra.txt"), "untracked misc note\n", "utf8");

		// Also edit t2 only in docs to verify batch `include` filtering
		writeFileSync(join(wt2.path, "README.md"), "# Demo\n\nDoc only edit.\n", "utf8");

		const bossTool = createWorktreeTool(() => rt);

		// 1) detail="summary": grouped SOURCE -> TESTS -> CONFIG -> DOCS -> OTHER without patch hunks
		const summaryRes = await bossTool.execute("s1", { action: "show", taskId: t1.taskId, detail: "summary" }, undefined, undefined, TOOL_CTX);
		expect(summaryRes.isError).toBe(false);
		const summaryText = textOf(summaryRes);
		expect(summaryText).toContain("6 file(s)");
		expect(summaryText).toContain("SOURCE (1)");
		expect(summaryText).toContain("TESTS (1)");
		expect(summaryText).toContain("CONFIG (1)");
		expect(summaryText).toContain("DOCS (2)");
		expect(summaryText).toContain("OTHER (1)");
		expect(summaryText).toContain("src/workflow/status.ts");
		expect(summaryText).toContain("extra.txt");
		expect(summaryText).toContain("[new]");
		expect(summaryText).not.toContain("diff --git");
		// Priority order in summary: SOURCE < TESTS < CONFIG < DOCS < OTHER
		expect(summaryText.indexOf("SOURCE (1)")).toBeLessThan(summaryText.indexOf("TESTS (1)"));
		expect(summaryText.indexOf("TESTS (1)")).toBeLessThan(summaryText.indexOf("CONFIG (1)"));
		expect(summaryText.indexOf("CONFIG (1)")).toBeLessThan(summaryText.indexOf("DOCS (2)"));
		expect(summaryText.indexOf("DOCS (2)")).toBeLessThan(summaryText.indexOf("OTHER (1)"));

		// 2) Default full show: source diff appears FIRST, README long line is clipped (never starving source), and secrets are M13-redacted
		const fullRes = await bossTool.execute("s2", { action: "show", taskId: t1.taskId }, undefined, undefined, TOOL_CTX);
		expect(fullRes.isError).toBe(false);
		const fullText = textOf(fullRes);
		const srcDiffIdx = fullText.indexOf("diff --git a/src/workflow/status.ts");
		const testDiffIdx = fullText.indexOf("diff --git a/test/workflow/status.test.ts");
		const cfgDiffIdx = fullText.indexOf("diff --git a/package.json");
		const docDiffIdx = fullText.indexOf("diff --git a/README.md");
		expect(srcDiffIdx).toBeGreaterThan(-1);
		expect(testDiffIdx).toBeGreaterThan(srcDiffIdx);
		expect(cfgDiffIdx).toBeGreaterThan(testDiffIdx);
		expect(docDiffIdx).toBeGreaterThan(cfgDiffIdx);
		expect(fullText, "huge README line must be clipped in multi-file view").toContain('pass files: ["README.md"]');
		expect(fullText, "M13 redaction must mask secrets in worktree show diff").not.toContain(
			"ghp_1234567890abcdef1234567890abcdef1234",
		);

		// 3) Drill-down by explicit `files`: only README.md returned with extended single-line allowance, and untouched paths flagged
		const fileRes = await bossTool.execute(
			"s3",
			{ action: "show", taskId: t1.taskId, files: ["README.md", "src/workflow/runtime.ts"] },
			undefined,
			undefined,
			TOOL_CTX,
		);
		expect(fileRes.isError).toBe(false);
		const fileText = textOf(fileRes);
		expect(fileText).toContain("diff --git a/README.md");
		expect(fileText).not.toContain("diff --git a/src/workflow/status.ts");
		expect(fileText).toContain("not modified in this worktree: src/workflow/runtime.ts");
		// Explicit single-file drilldown allows much longer lines than multi-file view (4000 chars vs 500 chars)
		const readmePlusLine = fileText.split("\n").find((l) => l.startsWith("+long-readme-word ")) ?? "";
		expect(readmePlusLine.length).toBeGreaterThanOrEqual(WORKTREE_SHOW_EXPLICIT_FILE_LINE_CHARS);

		// 4) Filter by `include: ["source"]` + line pagination `offset`/`limit`
		const page1 = await bossTool.execute(
			"s4",
			{ action: "show", taskId: t1.taskId, include: ["source"], offset: 0, limit: 15 },
			undefined,
			undefined,
			TOOL_CTX,
		);
		expect(page1.isError).toBe(false);
		const page1Text = textOf(page1);
		expect(page1Text).toContain("1/6 file(s) matched (include=source)");
		expect(page1Text).not.toContain("diff --git a/test/");
		expect(page1Text).not.toContain("diff --git a/README.md");
		expect(page1Text).toContain("showing lines 1-15 of");
		expect(page1Text).toContain('include: ["source"], offset: 15, limit: 15');

		const page2 = await bossTool.execute(
			"s5",
			{ action: "show", taskId: t1.taskId, include: ["source"], offset: 15, limit: 50 },
			undefined,
			undefined,
			TOOL_CTX,
		);
		expect(page2.isError).toBe(false);
		const page2Text = textOf(page2);
		expect(page2Text).toContain("export const line30 = 30;");
		expect(page2Text).toContain("end of diff");

		const pastEnd = await bossTool.execute(
			"s6",
			{ action: "show", taskId: t1.taskId, include: ["source"], offset: 9999, limit: 20 },
			undefined,
			undefined,
			TOOL_CTX,
		);
		expect(pastEnd.isError).toBe(false);
		expect(textOf(pastEnd)).toContain("past the end of the diff");

		// 5) Batch show supports `include` while rejecting `files`/`offset`/`limit`, and rejects `summary` + `offset`/`limit`
		const batchSource = await bossTool.execute(
			"s7",
			{ action: "show", taskIds: [t1.taskId, t2.taskId], include: ["source"] },
			undefined,
			undefined,
			TOOL_CTX,
		);
		expect(batchSource.isError).toBe(false);
		const batchText = textOf(batchSource);
		expect(batchText).toContain("Batch worktree show: 2/2 ok (detail=summary)");
		expect(batchText).toContain("1/6 file(s) matched (include=source)");
		expect(batchText).toContain("0/1 file(s) matched (include=source)");

		const badBatch = await bossTool.execute(
			"s8",
			{ action: "show", taskIds: [t1.taskId, t2.taskId], files: ["README.md"] },
			undefined,
			undefined,
			TOOL_CTX,
		);
		expect(badBatch.isError).toBe(true);
		expect(textOf(badBatch)).toContain("only supported with single taskId");

		const badSummaryPage = await bossTool.execute(
			"s9",
			{ action: "show", taskId: t1.taskId, detail: "summary", offset: 0, limit: 50 },
			undefined,
			undefined,
			TOOL_CTX,
		);
		expect(badSummaryPage.isError).toBe(true);
		expect(textOf(badSummaryPage)).toContain('cannot combine detail="summary"');

		const badNonShow = await bossTool.execute(
			"s10",
			{ action: "merge", taskId: t1.taskId, include: ["source"] },
			undefined,
			undefined,
			TOOL_CTX,
		);
		expect(badNonShow.isError).toBe(true);
		expect(textOf(badNonShow)).toContain('only supported with action: "show"');

		// 6) `formatDeliverWorktreeDiff` over 4KB cap includes grouped categories + `include: ["source"]` hint
		const deliverPreview = formatDeliverWorktreeDiff(wt1);
		expect(deliverPreview).toBeDefined();
		expect(deliverPreview).toContain("SOURCE (1)");
		expect(deliverPreview).toContain("DOCS (2)");
		expect(deliverPreview).toContain(`worktree({ action: "show", taskId: "${t1.taskId}", include: ["source"] })`);
	} finally {
		await rt.stopAndWait();
	}
});

it("worktree show (manager & worker RPC): supports layered files/include/offset/limit and enforces batch/action guards", async () => {
	const dir = initGitRepo("steward-wt-layered-rpc-");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "eng-lead", codename: "Leo", role: "manager", department: "" }]);
	createDepartment(team, paths, { name: "eng", manager: "eng-lead" });
	hireMembers(team, paths, [
		{ name: "w1", codename: "Aria", role: "worker", department: "eng" },
		{ name: "w2", codename: "Bram", role: "worker", department: "eng" },
	]);
	saveTeam(paths, team);

	const rt = new StewardRuntime({ cwd: dir, sessionId: "sess-wt-layered-rpc", deliverToBoss: () => true });
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.runTask = () => new Promise(() => {});

	try {
		rt.start();
		const t1 = await rt.createTask("w1", "Eng task 1", "eng-lead", undefined, { isolate: true });
		await rt.createTask("w2", "Eng task 2", "eng-lead", undefined, { isolate: true });
		for (let i = 0; i < 40 && !rt.worktreeOf(t1.taskId); i += 1) {
			await new Promise((r) => setTimeout(r, 15));
		}
		const wt1 = rt.worktreeOf(t1.taskId)!;
		writeFileSync(join(wt1.path, "src/workflow/status.ts"), "export const status = 'manager-reviewed';\n", "utf8");
		writeFileSync(join(wt1.path, "README.md"), "# Demo\n\nUpdated readme.\n", "utf8");

		const rpcOf = (memberName: string) => (payload: MemberRpcPayload) => rt.handleMemberRpc(memberName, payload);
		const mgrTool = createMemberWorktreeTool(1, "manager", () => true, rpcOf("eng-lead"));
		const workerTool = createMemberWorktreeTool(1, "worker", () => true, rpcOf("w1"));

		// Manager drills into source only via RPC
		const mgrRes = await mgrTool.execute(
			"m1",
			{ action: "show", taskId: t1.taskId, include: ["source"], offset: 0, limit: 50 },
			undefined,
			undefined,
			TOOL_CTX,
		);
		expect(mgrRes.isError).toBeFalsy();
		const mgrText = textOf(mgrRes);
		expect(mgrText).toContain("src/workflow/status.ts");
		expect(mgrText).toContain("manager-reviewed");
		expect(mgrText).not.toContain("diff --git a/README.md");

		// Worker drills into a single file via RPC
		const workerRes = await workerTool.execute(
			"w1",
			{ action: "show", taskId: t1.taskId, files: ["README.md"] },
			undefined,
			undefined,
			TOOL_CTX,
		);
		expect(workerRes.isError).toBeFalsy();
		const workerText = textOf(workerRes);
		expect(workerText).toContain("diff --git a/README.md");
		expect(workerText).not.toContain("diff --git a/src/workflow/status.ts");

		// Worker tool rejects files on non-show action
		const workerRefused = await workerTool.execute(
			"w2",
			{ action: "drop", taskId: t1.taskId, files: ["README.md"] },
			undefined,
			undefined,
			TOOL_CTX,
		);
		expect(workerRefused.isError).toBe(true);
		expect(textOf(workerRefused)).toContain('only supported with action: "show"');
	} finally {
		await rt.stopAndWait();
	}
});
