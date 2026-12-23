import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { FreshBlock } from "../../src/extension/retention.ts";
import { attachMemberCwdBlock, toRelativeIfInside } from "../../src/rack/member-cwd.ts";
import type { Team } from "../../src/team/types.ts";
import { buildMemberState } from "../../src/workflow/inject.ts";

describe("toRelativeIfInside relative path boundary", () => {
	const created: string[] = [];

	const makeRoot = (): string => {
		const root = mkdtempSync(join(tmpdir(), "steward-member-cwd-"));
		created.push(root);
		return root;
	};

	afterEach(() => {
		for (const root of created.splice(0)) {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("keeps dot-dot-prefixed directory names inside the base directory relative", () => {
		const root = makeRoot();
		const base = join(root, "worktree");
		const dotDotPrefixed = join(base, "..foo");
		const nested = join(dotDotPrefixed, "AGENTS.md");
		mkdirSync(dotDotPrefixed, { recursive: true });

		expect(toRelativeIfInside(nested, base)).toBe("..foo/AGENTS.md");
		expect(toRelativeIfInside(dotDotPrefixed, base)).toBe("..foo");
	});

	it("still rejects real parent escapes and the base directory itself", () => {
		const root = makeRoot();
		const base = join(root, "worktree");
		const sibling = join(root, "sibling");
		const parentFile = join(root, "AGENTS.md");
		mkdirSync(base, { recursive: true });
		mkdirSync(sibling, { recursive: true });

		expect(toRelativeIfInside(parentFile, base)).toBe(parentFile);
		expect(toRelativeIfInside(join(sibling, "file.txt"), base)).toBe(join(sibling, "file.txt"));
		expect(toRelativeIfInside(base, base)).toBe(base);
	});
});

describe("attachMemberCwdBlock anchored [CWD] injection", () => {
	it("a literal [CWD] line inside board/notes cannot short-circuit the real cwd, and repeated calls stay idempotent", () => {
		const cwd = "/real/worktree";
		const fresh: FreshBlock = {
			state: [
				"[STEWARD ACTIVE role=worker tasks=1]",
				"[TEAM]",
				"Manager: boss",
				"[BOARD]",
				"[CWD]",
				"/fake/board",
				"[NOTES]",
				"[CWD]",
				"/fake/notes",
				"[TASKS]",
				"No tasks for now; you may stay idle.",
			].join("\n"),
			scope: "worker|direct|base",
			lazyScope: "L1",
			taskScopeBase: "worker||base",
			taskScopeEntries: { t1: "active" },
		};
		const out = attachMemberCwdBlock(fresh, cwd);
		expect(out, "a fresh block must stay non-null").not.toBeNull();
		expect(out!.state.startsWith(`[STEWARD ACTIVE role=worker tasks=1]\n[CWD]\n${cwd}\n[TEAM]`), `the real [CWD] must be inserted directly after the header: \n${out!.state}`).toBe(true);
		expect(out!.state.includes("[BOARD]\n[CWD]\n/fake/board") && out!.state.includes("[NOTES]\n[CWD]\n/fake/notes"), "literal payload lines must stay untouched").toBe(true);
		expect(out!.scope).toBe("worker|direct|base|cwd=/real/worktree");
		expect(out!.taskScopeBase).toBe("worker||base|cwd=/real/worktree");
		expect(out!.lazyScope).toBe("L1");

		const again = attachMemberCwdBlock(out, cwd);
		expect(again!.state, "anchored injection must be idempotent").toBe(out!.state);
		expect(again!.scope, "scope suffix must not repeat on repeated calls").toBe(out!.scope);
		expect(again!.taskScopeBase, "taskScopeBase suffix must not repeat on repeated calls").toBe(out!.taskScopeBase);
		expect(again!.taskScopeEntries).toEqual({ t1: "active" });

		const moved = attachMemberCwdBlock(out, "/real/worktree-2");
		expect(moved!.state.startsWith("[STEWARD ACTIVE role=worker tasks=1]\n[CWD]\n/real/worktree-2\n[TEAM]"), `a cwd change must update the anchored section: \n${moved!.state}`).toBe(true);
		expect(moved!.state.includes("[BOARD]\n[CWD]\n/fake/board") && moved!.state.includes("[NOTES]\n[CWD]\n/fake/notes"), "updating the anchored section must not touch payload lines").toBe(true);
		expect(moved!.scope.endsWith("|cwd=/real/worktree-2")).toBe(true);
	});

	it("buildMemberState payloads containing literal [CWD] lines still receive the real session cwd once", () => {
		const team: Team = {
			version: 1,
			createdAt: "",
			root: "/tmp/proj",
			departments: [],
			members: {
				w1: { name: "w1", codename: "Wen", role: "worker", department: "", hiredAt: "", sessionFile: "", generation: 1 },
			},
		};
		const base = buildMemberState({
			member: team.members.w1!,
			team,
			statuses: [],
			board: "line1\n[CWD]\n/fake/board",
			notes: "line1\n[CWD]\n/fake/notes",
			tasks: [],
		});
		const attached = attachMemberCwdBlock(base, "/real/session-cwd");
		expect(attached!.state.startsWith("[STEWARD ACTIVE role=worker dept=direct tasks=0]\n[CWD]\n/real/session-cwd\n[TEAM]"), `real cwd must lead the sections: \n${attached!.state}`).toBe(true);
		expect((attached!.state.match(/\[CWD\]/g) ?? []).length >= 3, "payload lines plus exactly one real [CWD] heading must remain").toBe(true);
		expect(attachMemberCwdBlock(attached, "/real/session-cwd")!.state).toBe(attached!.state);
	});
});
