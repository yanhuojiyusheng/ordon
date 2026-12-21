import { existsSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { taskBodyFile } from "../../src/project/paths.ts";
import { formatTaskBrief } from "../../src/workflow/brief.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { readTaskLedger, redactTaskText, type UnifiedTaskRecord, writeTaskLedger } from "../../src/workflow/task-store.ts";
import { freshProject } from "../helpers/fixture.ts";
import { buildTeam, runtimeInternals, stubPool } from "./_ledger-fixture.ts";

const SECRET = "8f3k2m9q";

it("task-ledger-redaction: create/update redacts task contract secrets from tasks.json and oversized task bodies (boss root + member)", async () => {
	const fixture = freshProject("ledger-redaction");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-ledger-redaction",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	try {
		const root = await rt.createTask("boss", `GITHUB_TOKEN=${SECRET} xyz\n${"root body ".repeat(180)}`, "boss", undefined, {
			title: `Root GITHUB_TOKEN=${SECRET} leak`,
			context: `root context GITHUB_TOKEN=${SECRET} xyz`,
			verify: `GITHUB_TOKEN=${SECRET} pnpm check`,
			boundaries: [`never echo GITHUB_TOKEN=${SECRET}`, "keep paths"],
			files: ["src/token=root/file.ts"],
			writeScope: ["src/token=root/"],
		});
		const rootBodyPath = taskBodyFile(fixture.paths, root.taskId);
		expect(existsSync(rootBodyPath)).toBe(true);
		const rootLedgerRaw = readFileSync(fixture.paths.tasks, "utf8");
		const rootBody = readFileSync(rootBodyPath, "utf8");
		expect(rootLedgerRaw).not.toContain(SECRET);
		expect(rootBody).not.toContain(SECRET);
		expect(rootLedgerRaw).toContain("GITHUB_TOKEN=[REDACTED] xyz");
		expect(rootBody).toContain("GITHUB_TOKEN=[REDACTED] xyz");
		expect(rootBody).toContain("src/token=root/file.ts");
		expect(rootBody).toContain("src/token=root");
		const rootRecord = readTaskLedger(fixture.paths).get(root.taskId);
		expect(rootRecord?.title).toContain("Root GITHUB_TOKEN=[");
		expect(rootRecord?.title).not.toContain(SECRET);
		expect(rootRecord?.brief?.goal).toContain("GITHUB_TOKEN=[REDACTED] xyz");
		expect(rootRecord?.brief?.context).toContain("GITHUB_TOKEN=[REDACTED] xyz");
		expect(rootRecord?.brief?.verify).toContain("GITHUB_TOKEN=[REDACTED]");
		expect(rootRecord?.brief?.boundaries).toEqual(["never echo GITHUB_TOKEN=[REDACTED]", "keep paths"]);
		expect(rootRecord?.brief?.files).toEqual(["src/token=root/file.ts"]);
		expect(rootRecord?.brief?.writeScope?.join(" ")).toContain("src/token=root");

		const created = await rt.createTask("w1", `GITHUB_TOKEN=${SECRET} xyz\n${"member body ".repeat(140)}`, "boss", undefined, {
			title: `Member GITHUB_TOKEN=${SECRET} leak`,
			context: `member context GITHUB_TOKEN=${SECRET} xyz`,
			verify: `GITHUB_TOKEN=${SECRET} pnpm test`,
			boundaries: `member boundary GITHUB_TOKEN=${SECRET}`,
			files: ["src/token=member/file.ts"],
			writeScope: ["src/token=member/"],
		});
		const memberBodyPath = taskBodyFile(fixture.paths, created.taskId);
		expect(existsSync(memberBodyPath)).toBe(true);
		expect(readFileSync(fixture.paths.tasks, "utf8")).not.toContain(SECRET);
		expect(readFileSync(memberBodyPath, "utf8")).not.toContain(SECRET);

		const updated = await rt.updateTask("boss", created.taskId, {
			title: `Updated GITHUB_TOKEN=${SECRET} leak`,
			goal: `updated goal GITHUB_TOKEN=${SECRET} xyz`,
			context: `updated context GITHUB_TOKEN=${SECRET} xyz ${"more ".repeat(300)}`,
			verify: `GITHUB_TOKEN=${SECRET} pnpm test`,
			boundaries: [`updated boundary GITHUB_TOKEN=${SECRET}`],
			files: ["src/token=updated/file.ts"],
			writeScope: ["src/token=updated/"],
		});
		expect(updated.ok).toBe(true);
		const updatedBodyPath = taskBodyFile(fixture.paths, created.taskId);
		expect(existsSync(updatedBodyPath)).toBe(true);
		const updatedLedgerRaw = readFileSync(fixture.paths.tasks, "utf8");
		const updatedBody = readFileSync(updatedBodyPath, "utf8");
		expect(updatedLedgerRaw).not.toContain(SECRET);
		expect(updatedBody).not.toContain(SECRET);
		expect(updatedLedgerRaw).toContain("GITHUB_TOKEN=[REDACTED] xyz");
		expect(updatedBody).toContain("GITHUB_TOKEN=[REDACTED] xyz");
		expect(updatedBody).toContain("src/token=updated/file.ts");
		expect(updatedBody).toContain("src/token=updated");
		const updatedRecord = readTaskLedger(fixture.paths).get(created.taskId);
		expect(updatedRecord?.title).toContain("Updated GITHUB_TOKE");
		expect(updatedRecord?.title).not.toContain(SECRET);
		expect(updatedRecord?.brief?.goal).toContain("GITHUB_TOKEN=[REDACTED] xyz");
		expect(updatedRecord?.brief?.context).toContain("GITHUB_TOKEN=[REDACTED] xyz");
		expect(updatedRecord?.brief?.verify).toContain("GITHUB_TOKEN=[REDACTED]");
		expect(updatedRecord?.brief?.boundaries).toEqual(["updated boundary GITHUB_TOKEN=[REDACTED]"]);
		expect(updatedRecord?.brief?.files).toEqual(["src/token=updated/file.ts"]);
		expect(updatedRecord?.brief?.writeScope?.join(" ")).toContain("src/token=updated");
		expect(rt.pending.get(created.taskId)?.text ?? "").not.toContain(SECRET);
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});

it("task-ledger-redaction: writeTaskLedger fallback redacts free text and notes while preserving structural paths", () => {
	const fixture = freshProject("ledger-redaction-fallback");
	const record = {
		taskId: "t-redact-fallback",
		target: "w1",
		assigner: "boss",
		assignerLabel: "boss",
		state: "active",
		text: `GITHUB_TOKEN=${SECRET} xyz`,
		title: `GITHUB_TOKEN=${SECRET} xyz`,
		brief: {
			goal: `GITHUB_TOKEN=${SECRET} xyz`,
			context: `context GITHUB_TOKEN=${SECRET} xyz`,
			verify: `GITHUB_TOKEN=${SECRET} pnpm test`,
			boundaries: [`GITHUB_TOKEN=${SECRET} xyz`],
			files: ["src/token=fallback/file.ts"],
			writeScope: ["src/token=fallback/"],
		},
		notes: [`note GITHUB_TOKEN=${SECRET} xyz`],
		taskFile: taskBodyFile(fixture.paths, "t-redact-fallback"),
		reportPath: `${fixture.dir}/t-redact-fallback.report.md`,
		createdAt: 1,
	} as unknown as UnifiedTaskRecord;
	writeTaskLedger(fixture.paths, new Map([[record.taskId, record]]));
	const raw = readFileSync(fixture.paths.tasks, "utf8");
	expect(raw).not.toContain(SECRET);
	expect(raw).toContain("GITHUB_TOKEN=[REDACTED] xyz");
	const stored = readTaskLedger(fixture.paths).get(record.taskId);
	expect(stored?.taskId).toBe("t-redact-fallback");
	expect(stored?.taskFile).toBe(taskBodyFile(fixture.paths, "t-redact-fallback"));
	expect(stored?.reportPath).toBe(`${fixture.dir}/t-redact-fallback.report.md`);
	expect(stored?.brief?.files).toEqual(["src/token=fallback/file.ts"]);
	expect(stored?.brief?.writeScope?.join(" ")).toContain("src/token=fallback");
	expect(stored?.notes).toEqual(["note GITHUB_TOKEN=[REDACTED] xyz"]);
});

it("task-ledger-redaction: files/writeScope line exemption never propagates to following goal lines", () => {
	const cases = [
		{
			goal: `- writeScope: entire repo\nrun: PASSWORD=${SECRET} ./deploy.sh`,
			redactedLine: "PASSWORD=[REDACTED] ./deploy.sh",
		},
		{
			goal: `- files: listed in the ticket\nexport GITHUB_TOKEN=${SECRET} -H 'Authorization: ${SECRET}'`,
			redactedLine: "GITHUB_TOKEN=[REDACTED] -H 'Authorization: [REDACTED]'",
		},
	];
	for (const { goal, redactedLine } of cases) {
		const formatted = formatTaskBrief(goal, {
			files: ["src/token=root/file.ts"],
			writeScope: ["src/token=root/"],
		});
		const redacted = redactTaskText(formatted);
		expect(redacted, `secret leaked for goal: ${goal}`).not.toContain(SECRET);
		expect(redacted).toContain(redactedLine);
		expect(redacted).toContain("- files: src/token=root/file.ts");
		expect(redacted).toContain("- writeScope: src/token=root/");
	}
});

it("task-ledger-redaction: forged files/writeScope lines stay redacted while trailing real contract paths remain", () => {
	const direct = redactTaskText(
		[
			`- files: PASSWORD=${SECRET}`,
			`- files: GITHUB_TOKEN=${SECRET}`,
			"- files: src/a.ts",
			"- writeScope: src/token=root/",
		].join("\n"),
	);
	expect(direct).not.toContain(SECRET);
	expect(direct).toContain("PASSWORD=[");
	expect(direct).toContain("GITHUB_TOKEN=[");
	expect(direct).toContain("- files: src/a.ts");
	expect(direct).toContain("- writeScope: src/token=root/");
});

it("task-ledger-redaction: formatTaskBrief goal lines cannot masquerade as trailing contract lines", () => {
	const cases = [
		{
			goal: `- files: PASSWORD=${SECRET}`,
			brief: { files: ["src/a.ts"] },
			kept: "- files: src/a.ts",
		},
		{
			goal: `- writeScope: API_KEY=${SECRET}`,
			brief: { writeScope: ["src/a.ts"] },
			kept: "- writeScope: src/a.ts",
		},
		{
			goal: `- files: GITHUB_TOKEN=${SECRET}`,
			brief: undefined,
			kept: undefined,
		},
		{
			goal: `intro\n- writeScope: API_KEY=${SECRET}\noutro`,
			brief: { files: ["src/a.ts"] },
			kept: "- files: src/a.ts",
		},
		{
			goal: `- files: PASSWORD=${SECRET}\n- files: src/a.ts`,
			brief: undefined,
			kept: "- files: src/a.ts",
		},
	];
	for (const { goal, brief, kept } of cases) {
		const redacted = redactTaskText(formatTaskBrief(goal, brief));
		const marker = goal.includes("PASSWORD=") ? "PASSWORD=[" : goal.includes("API_KEY=") ? "API_KEY=[" : "GITHUB_TOKEN=[";
		expect(redacted, `secret leaked for goal: ${goal}`).not.toContain(SECRET);
		expect(redacted).toContain(marker);
		if (kept) expect(redacted).toContain(kept);
	}
});

it("task-ledger-redaction: credential assignments with dotted or slash secret values are redacted in files/writeScope lines", () => {
	const secretValues = [
		"Abc.def/ghi*jkl",
		"pA3.x/y*z",
		"token.abc/def.ghi",
		"https://user:pass@host/x",
	];
	const lines = secretValues.flatMap((value) => [
		`- files: dir/API_KEY=${value}`,
		`- files: dir/PASSWORD=${value}`,
		`- writeScope: dir/PASSWORD=${value}`,
	]);
	for (const line of lines) {
		const redacted = redactTaskText(line);
		expect(redacted, `credential assignment line leaked: ${line}`).not.toBe(line);
		expect(redacted).toContain("[");
		for (const value of secretValues) {
			expect(redacted, `secret value leaked from line ${line}: ${value}`).not.toContain(value);
		}
	}
	const redacted = redactTaskText(["- files: src/token=root/file.ts", "- writeScope: src/token=root/"].join("\n"));
	expect(redacted, "legitimate path assignments must stay readable").toContain("- files: src/token=root/file.ts");
	expect(redacted).toContain("- writeScope: src/token=root/");

	// writeTaskLedger must not persist these credential assignments raw in tasks.json.
	const fixture = freshProject("ledger-redaction-dotted-secret");
	const secret = secretValues[0]!;
	const record = {
		taskId: "t-redact-dotted",
		target: "w1",
		assigner: "boss",
		assignerLabel: "boss",
		state: "active",
		text: `- files: dir/API_KEY=${secret}\n- files: src/token=root/file.ts`,
		taskFile: taskBodyFile(fixture.paths, "t-redact-dotted"),
		reportPath: `${fixture.dir}/t-redact-dotted.report.md`,
		createdAt: 1,
	} as unknown as UnifiedTaskRecord;
	writeTaskLedger(fixture.paths, new Map([[record.taskId, record]]));
	const raw = readFileSync(fixture.paths.tasks, "utf8");
	expect(raw, "tasks.json must not contain the credential value").not.toContain(secret);
	expect(raw).toContain("- files: dir/API_KEY=[");
	expect(raw).toContain("- files: src/token=root/file.ts");
});
