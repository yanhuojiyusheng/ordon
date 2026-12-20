import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { agentFile, stewardPaths } from "../../src/project/paths.ts";
import { writeMemberPersona } from "../../src/prompts/roles.ts";
import { loadApproval, saveApproval, type HireRequest } from "../../src/team/approval.ts";
import { ensureDirs } from "../../src/team/team.ts";

const SECRET_TOKEN = "ghp_1234567890abcdef";
const SECRET_PASSWORD = "hunter2-secret";

it("saveApproval redacts credentials in request text before writing approval.json", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-approval-redact-"));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const request: HireRequest = {
			version: 1,
			id: "hire-redact",
			kind: "hire",
			status: "pending",
			requestedAt: Date.now(),
			reason: `deploy with GITHUB_TOKEN=${SECRET_TOKEN}`,
			reasonZh: `使用 password=${SECRET_PASSWORD} 登录`,
			note: `Authorization: Bearer ${SECRET_TOKEN}`,
			first: true,
			members: [
				{
					name: "alice",
					role: "worker",
					department: "",
					persona: `Run curl -H "Authorization: Bearer ${SECRET_TOKEN}" and keep this sentence.`,
					cloneFocus: `api_key=${SECRET_PASSWORD}`,
				},
			],
		};

		saveApproval(paths, request);

		const raw = readFileSync(paths.approval, "utf8");
		expect(raw).not.toContain(SECRET_TOKEN);
		expect(raw).not.toContain(SECRET_PASSWORD);
		expect(raw).toContain("[REDACTED]");
		expect(raw).toContain("keep this sentence.");
		const persisted = loadApproval(paths);
		expect(persisted?.reason).toContain("[REDACTED]");
		expect(persisted?.reasonZh).toContain("[REDACTED]");
		expect(persisted?.note).toContain("[REDACTED]");
		expect(persisted?.members[0]?.persona).toContain("keep this sentence.");
		expect(persisted?.members[0]?.persona).toContain("[REDACTED]");
		expect(persisted?.members[0]?.cloneFocus).toContain("[REDACTED]");

		// The in-memory object is left untouched; only the persisted copy is redacted.
		expect(request.reason).toContain(SECRET_TOKEN);
		expect(request.members[0]?.persona).toContain(SECRET_TOKEN);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("writeMemberPersona redacts credentials before writing agents/<name>.md", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-persona-redact-"));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		writeMemberPersona(paths, "alice", `Use GITHUB_TOKEN=${SECRET_TOKEN} when deploying.\nKeep ordinary text unchanged.`);

		const raw = readFileSync(agentFile(paths, "alice"), "utf8");
		expect(raw).not.toContain(SECRET_TOKEN);
		expect(raw).toContain("[REDACTED]");
		expect(raw).toContain("Keep ordinary text unchanged.");
		expect(raw.endsWith("\n")).toBe(true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
