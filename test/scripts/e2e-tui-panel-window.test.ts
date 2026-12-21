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

// Drives the real `panel_window()` against the shapes production renders: the focus block is `│ ` rows between the
// `╭─` header and the status bar (`src/tui/ui.ts:714/739-740`), whose filler width varies with the terminal width and
// can be as narrow as 15 columns at 120 columns, while a body row may itself contain a long run of `─`.
const probe = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("e2e_tui", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

HEADER = "╭─ ● Quinn · worker/docs · running"

def frame(fill, body_rows=None):
    rows = body_rows or ["▸ the sentence being written"] + ["  finished line"] * 6 + ["│"]
    lines = [HEADER, *[f"│ {row}" if not row.startswith("│") else row for row in rows]]
    bar = "├─ steward · talking to Quinn · 1 member · 1 running " + "─" * fill + " esc interrupt ─"
    return "\\n".join([*lines, bar])

body_with_dashes = ["▸ before " + "─" * 24 + " after", *["  filler"] * 7]
legacy = "\\n".join([
    HEADER,
    "┃ ▸ legacy rails row",
    "┃ another",
    "├─ steward · talking to Quinn · 1 member · 1 running " + "─" * 15 + " esc interrupt ─",
])
no_bar = "\\n".join([HEADER, "│ ▸ text without a status bar"])
zh_bar = "\\n".join([
    HEADER,
    *["│   row" for _ in range(8)],
    "\u251c\u2500 steward · \u5bf9\u8bdd\u5bf9\u8c61 Quinn · 1 \u4eba · 1 \u8fd0\u884c " + "─" * 15 + " esc \u4e2d\u65ad ─",
])

print(json.dumps({
    "narrow_fill": mod.panel_window(frame(15)),
    "min_fill": mod.panel_window(frame(1)),
    "dashes_body": mod.panel_window(frame(15, body_with_dashes)),
    "zh_bar": mod.panel_window(zh_bar),
    "legacy_rails": mod.panel_window(legacy),
    "no_bar": mod.panel_window(no_bar),
    "content": mod.window_content(mod.panel_window(frame(15, body_with_dashes))),
}))
`;

type PanelResult = {
	narrow_fill: string[] | null;
	min_fill: string[] | null;
	dashes_body: string[] | null;
	zh_bar: string[] | null;
	legacy_rails: string[] | null;
	no_bar: string[] | null;
	content: string[];
};

const panel = () =>
	JSON.parse(runPython(["-c", probe, scriptPath])) as PanelResult;

describe("e2e-tui.py panel_window status bar recognition", () => {
	it("finds the 8-row window when the status bar filler is narrow (120 columns)", () => {
		const got = panel();
		expect(got.narrow_fill).toHaveLength(8);
		expect(got.narrow_fill?.[0]).toBe("▸ the sentence being written");
		expect(got.min_fill).toHaveLength(8);
	});

	it("does not end the window early when a body row carries a long dash run", () => {
		const got = panel();
		expect(got.dashes_body).toHaveLength(8);
		expect(got.dashes_body?.[0]).toContain("─".repeat(24));
		expect(got.content[0]).toContain("─".repeat(24));
	});

	it("recognizes the localized zh status bar too", () => {
		expect(panel().zh_bar).toHaveLength(8);
	});

	it("still rejects legacy `┃` rails and frames without a status bar", () => {
		const got = panel();
		expect(got.legacy_rails).toBeNull();
		expect(got.no_bar).toBeNull();
	});
});
