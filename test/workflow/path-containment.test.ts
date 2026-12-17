import { describe, expect, it } from "vitest";
import { isPathWithinRoot } from "../../src/workflow/acceptance-runner.js";

describe("isPathWithinRoot", () => {
	it("handles POSIX containment and rejects escapes", () => {
		expect(isPathWithinRoot("/repo", "/repo")).toBe(true);
		expect(isPathWithinRoot("/repo", "/repo/a")).toBe(true);
		expect(isPathWithinRoot("/repo", "/repo/a/b/c.ts")).toBe(true);
		expect(isPathWithinRoot("/repo", "/repo/a/../b")).toBe(true);
		expect(isPathWithinRoot("/repo", "/repo-other/a")).toBe(false);
		expect(isPathWithinRoot("/repo", "/repo/..")).toBe(false);
		expect(isPathWithinRoot("/repo", "/repo/../escape")).toBe(false);
		expect(isPathWithinRoot("/repo", "/etc/passwd")).toBe(false);
		expect(isPathWithinRoot("/", "/etc/passwd")).toBe(true);
	});

	it("handles win32 backslash paths identically", () => {
		expect(isPathWithinRoot("C:\\repo", "C:\\repo")).toBe(true);
		expect(isPathWithinRoot("C:\\repo", "C:\\repo\\package.json")).toBe(true);
		expect(isPathWithinRoot("C:\\repo", "C:\\repo\\src\\nested\\file.ts")).toBe(true);
		expect(isPathWithinRoot("C:\\repo", "c:\\repo\\src\\file.ts")).toBe(true);
		expect(isPathWithinRoot("C:\\repo", "C:\\repo\\src\\..\\other.ts")).toBe(true);
		expect(isPathWithinRoot("C:\\repo", "C:\\repo-other\\file.ts")).toBe(false);
		expect(isPathWithinRoot("C:\\repo", "C:\\repo\\..")).toBe(false);
		expect(isPathWithinRoot("C:\\repo", "C:\\repo\\..\\escape.ts")).toBe(false);
		expect(isPathWithinRoot("C:\\repo", "C:\\repo\\..\\repo-other\\file.ts")).toBe(false);
		expect(isPathWithinRoot("C:\\repo", "D:\\repo\\file.ts")).toBe(false);
		expect(isPathWithinRoot("C:\\repo", "C:\\Windows\\System32")).toBe(false);
	});

	it("handles win32 forward-slash and UNC paths", () => {
		expect(isPathWithinRoot("C:/repo", "C:/repo/src/file.ts")).toBe(true);
		expect(isPathWithinRoot("C:/repo", "C:/repo/../escape.ts")).toBe(false);
		expect(isPathWithinRoot("\\\\server\\share\\repo", "\\\\server\\share\\repo\\child.ts")).toBe(true);
		expect(isPathWithinRoot("\\\\server\\share\\repo", "\\\\server\\share\\repo\\..\\escape.ts")).toBe(false);
		expect(isPathWithinRoot("\\\\server\\share\\repo", "\\\\server\\share\\repo-other\\child.ts")).toBe(false);
	});
});
