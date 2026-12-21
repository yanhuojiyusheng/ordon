import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { RackNotSentError } from "../../src/rack/host.ts";
import { bossBufferFile } from "../../src/project/paths.ts";
import { hireMembers, saveTeam } from "../../src/team/team.ts";
import { handoverFile } from "../../src/workflow/handover.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { freshProject } from "../helpers/fixture.ts";

/**
 * M13 redaction red line: talk text is model/user content, so every persisted or delivered copy must be redacted
 * (recipient session, boss-buffer.json, handover.json), exactly like report/deliver.
 */

const TOKEN_SUFFIX_36 = "abcdefghijklmnopqrstuvwxyz0123456789";
const GHP = `ghp_${TOKEN_SUFFIX_36}`;
const TALK_TEXT = `please check GITHUB_TOKEN=${GHP} before retry`;
const REDACTED_MARK = "[REDACTED]";

function stubRuntimePool(runtime: StewardRuntime): void {
	runtime.tracker.hydrate();
	runtime.pool.setMemberDir = async () => {};
	runtime.pool.releaseMemberDir = async () => {};
	runtime.pool.setContext = async () => {};
	runtime.pool.abort = async () => {};
	runtime.pool.say = async () => {};
}

describe("talk text redaction (M13)", () => {
	it("redacts secrets in the recipient session, the persisted boss buffer and the handover book", async () => {
		const { dir, paths, team } = freshProject("talk-redaction");
		hireMembers(team, paths, [
			{ name: "w1", codename: "Wendy", role: "worker", department: "" },
			{ name: "m1", codename: "Mia", role: "manager", department: "ops" },
			{ name: "w2", codename: "Wally", role: "worker", department: "ops", manager: "m1" },
		]);
		saveTeam(paths, team);

		const inserted: Array<{ target: string; text: string }> = [];
		const runtime = new StewardRuntime({
			cwd: dir,
			deliverToBoss: () => false,
		});
		try {
			stubRuntimePool(runtime);
			runtime.pool.insert = async (target, text) => {
				inserted.push({ target, text });
				if (target === "m1") throw new RackNotSentError("manager rack offline");
				return "";
			};

			// 1) boss -> member talk: the recipient session receives the redacted text.
			const toMember = await runtime.sendTalk("boss", "w1", TALK_TEXT);
			expect(toMember.ok, toMember.message).toBe(true);
			expect(inserted.some((entry) => entry.target === "w1"), "the member session must have been inserted").toBe(true);
			for (const entry of inserted) {
				expect(entry.text, `inserted talk text to ${entry.target} must not carry the plaintext token`).not.toContain(TOKEN_SUFFIX_36);
			}
			expect(inserted[0]?.text).toContain(REDACTED_MARK);

			// 2) member -> boss talk: the persisted boss buffer must be redacted.
			const toBoss = await runtime.sendTalk("w1", "boss", TALK_TEXT);
			expect(toBoss.ok, toBoss.message).toBe(true);
			expect(runtime.persistBossBuffer(), "the undelivered boss copy must be persisted").toBe(1);
			const bufferPath = bossBufferFile(paths);
			expect(existsSync(bufferPath)).toBe(true);
			const bufferJson = readFileSync(bufferPath, "utf8");
			expect(bufferJson, "boss-buffer.json must not contain the plaintext token").not.toContain(TOKEN_SUFFIX_36);
			expect(bufferJson).toContain(REDACTED_MARK);

			// 3) member -> manager talk whose delivery is not sent: the department handover book must be redacted.
			const toManager = await runtime.sendTalk("w2", "m1", TALK_TEXT);
			expect(toManager.ok, toManager.message).toBe(true);
			const handoverPath = handoverFile(paths);
			expect(existsSync(handoverPath), "the unsent manager message must land in handover.json").toBe(true);
			const handoverJson = readFileSync(handoverPath, "utf8");
			expect(handoverJson, "handover.json must not contain the plaintext token").not.toContain(TOKEN_SUFFIX_36);
			expect(handoverJson).toContain(REDACTED_MARK);
		} finally {
			runtime.stop();
		}
	});
});
