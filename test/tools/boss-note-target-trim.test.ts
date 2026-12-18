import { expect, it } from "vitest";
import { createNoteTool } from "../../src/tools/boss/note.js";
import { hireMembers, saveTeam } from "../../src/team/team.js";
import { StewardRuntime } from "../../src/workflow/runtime.js";
import { freshProject, trackRuntime } from "../helpers/fixture.js";

type Executable = { execute: (...args: unknown[]) => Promise<Record<string, unknown>> };
type NoteResult = { isError?: boolean; content: { type: "text"; text: string }[]; details: Record<string, unknown> };
const ctx = { cwd: "/tmp" } as never;
const call = async (tool: unknown, params: unknown) =>
	(await (tool as Executable).execute("call-1", params, undefined, undefined, ctx)) as NoteResult;
const text = (result: { content: { type: "text"; text: string }[] }) => result.content.map((part) => part.text).join("\n");

function fixture(tag: string) {
	const { dir, paths, team } = freshProject(`boss-note-${tag}`);
	hireMembers(team, paths, [{ name: "w1", codename: "Al", role: "worker", department: "core" }]);
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	trackRuntime(runtime);
	return { runtime };
}

it("boss note trims a padded target and writes the note to the resolved member", async () => {
	const { runtime } = fixture("padded");
	const note = createNoteTool(() => runtime);

	const prepend = await call(note, { target: "  w1  ", text: "padded prepend note" });
	expect(prepend.isError, text(prepend)).toBeUndefined();
	expect(runtime.readNotes("w1")).toContain("padded prepend note");

	const replace = await call(note, { target: "  Al  ", text: "padded replace note", mode: "replace" });
	expect(replace.isError, text(replace)).toBeUndefined();
	expect(runtime.readNotes("w1")).toContain("padded replace note");
});

it("boss note with a whitespace-only target returns an explicit error and writes nothing", async () => {
	const { runtime } = fixture("blank");
	const note = createNoteTool(() => runtime);

	const result = await call(note, { target: "   ", text: "must not land" });
	expect(result.isError).toBe(true);
	expect(result.details.ok).toBe(false);
	expect(text(result)).toBe("note target cannot be empty");
	expect(runtime.readNotes("w1")).toBeUndefined();
});
