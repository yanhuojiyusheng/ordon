import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { toRelativeIfInside } from "../../src/rack/member-cwd.ts";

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
