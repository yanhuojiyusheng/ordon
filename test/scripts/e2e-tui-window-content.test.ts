import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../..", import.meta.url));
const scriptPath = join(root, "scripts/e2e-tui.py");

const runPython = (args: string[]) =>
	execFileSync("python3", ["-B", ...args], {
		encoding: "utf8",
		timeout: 20_000,
		env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
	});

// Drives the real window-content filter against the copy production renders:
// `TEXT.thinking` (src/tui/ui.ts:52) is `… thinking (no output yet)` in en and the frozen Chinese copy in zh,
// and the scroll counter (src/tui/ui.ts:827-828) is `↑ N lines · <text>` in en and the frozen Chinese form in zh.
// The zh fixtures are written with \uXXXX escapes so the English comment/text scan stays clean.
const probe = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("e2e_tui", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

cases = {
    "fallback_en": ["  … thinking (no output yet)"],
    "fallback_zh": ["  \u2026 \u6b63\u5728\u601d\u8003\uff08\u8fd8\u6ca1\u6709\u8f93\u51fa\uff09"],
    "scroll_en": ["↑ 3 lines · the README typo is fixed"],
    "scroll_zh": ["↑ 3 \u884c · the README typo is fixed"],
    "scroll_only_en": ["↑ 3 lines"],
    "scroll_only_zh": ["↑ 3 \u884c"],
    "scroll_fallback_en": ["↑ 2 lines · … thinking (no output yet)"],
    "mixed": ["  … thinking (no output yet)", "↑ 12 lines · hello world", "▸ streaming the answer"],
    "plain_body": ["the README typo is fixed"],
    "plan_steps": ["✓ step one", "● step two"],
}
print(json.dumps({key: mod.window_content(rows) for key, rows in cases.items()}))
`;

const filterRows = () =>
	JSON.parse(runPython(["-c", probe, scriptPath])) as Record<string, string[]>;

describe("e2e-tui.py window content filter", () => {
	it("drops the fallback copy in both languages", () => {
		const got = filterRows();
		expect(got.fallback_en).toEqual([]);
		expect(got.fallback_zh).toEqual([]);
		expect(got.scroll_fallback_en).toEqual([]);
	});

	it("strips the scroll counter prefix in both languages while keeping the body", () => {
		const got = filterRows();
		expect(got.scroll_en).toEqual(["the README typo is fixed"]);
		expect(got.scroll_zh).toEqual(["the README typo is fixed"]);
	});

	it("drops a counter-only row and keeps real body/plan rows", () => {
		const got = filterRows();
		expect(got.scroll_only_en).toEqual([]);
		expect(got.scroll_only_zh).toEqual([]);
		expect(got.plain_body).toEqual(["the README typo is fixed"]);
		expect(got.plan_steps).toEqual([]);
		expect(got.mixed).toEqual(["hello world", "streaming the answer"]);
	});
});
