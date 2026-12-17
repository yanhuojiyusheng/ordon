import { expect, it } from "vitest";
import { hireMembers, saveTeam } from "../../src/team/team.js";
import { createTalkTool } from "../../src/tools/boss/talk.js";
import { StewardRuntime } from "../../src/workflow/runtime.js";
import { freshProject, trackRuntime } from "../helpers/fixture.js";

function setupBossTalk(tag: string) {
	const { dir, paths, team } = freshProject(tag);
	hireMembers(team, paths, [{ name: "w1", codename: "Al", role: "worker", department: "core" }]);
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, sessionId: `sess-${tag}`, deliverToBoss: () => {} });
	trackRuntime(runtime);
	const inserted: string[] = [];
	const pool = runtime.pool as unknown as {
		insert: (member: string, text: string) => Promise<void>;
	};
	pool.insert = async (_member: string, text: string) => {
		inserted.push(text);
	};
	return { runtime, inserted };
}

function textOf(result: { content: ReadonlyArray<{ type: string; text?: string }> }): string {
	return result.content.map((item) => (item.type === "text" ? (item.text ?? "") : "")).join("\n");
}

it("boss talk trims a padded target before the gate and sendTalk", async () => {
	const { runtime, inserted } = setupBossTalk("boss-talk-trim");
	const talk = createTalkTool(() => runtime);
	const ctx = {} as Parameters<typeof talk.execute>[4];

	const result = await talk.execute("trim-talk", { target: "  w1  ", text: "quick question" }, undefined, undefined, ctx);
	expect(result.isError, textOf(result)).not.toBe(true);
	expect(result.details).toMatchObject({ status: "sent", target: "w1", codename: "Al" });
	expect(inserted.some((text) => text.includes("quick question")), "the message must reach the trimmed member").toBe(true);
});

it("boss talk rejects a whitespace-only target with an explicit error and sends nothing", async () => {
	const { runtime, inserted } = setupBossTalk("boss-talk-blank");
	const talk = createTalkTool(() => runtime);
	const ctx = {} as Parameters<typeof talk.execute>[4];

	const result = await talk.execute("blank-talk", { target: "   ", text: "quick question" }, undefined, undefined, ctx);
	expect(result.isError).toBe(true);
	expect(textOf(result)).toBe("talk target cannot be empty");
	expect(result.details).toEqual({ ok: false, status: "blocked" });
	expect(inserted, "a blank target must not deliver any message").toEqual([]);
});
