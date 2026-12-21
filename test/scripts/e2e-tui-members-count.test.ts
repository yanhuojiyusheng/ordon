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

// Drives the real status-bar member counter against the copy production renders
// (`src/tui/ui.ts:722`): en `no members` / `1 member` / `N members`, zh the numeric counter with its Chinese unit.
const probe = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("e2e_tui", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

lines = {
    "en_none": "── steward · talking to boss [1/3] · no members · 1 running ──── esc interrupt ─",
    "en_singular": "── steward · talking to boss [1/3] · 1 member · 1 running ──── esc interrupt ─",
    "en_plural": "── steward · talking to boss [1/3] · 3 members · 1 running ──── esc interrupt ─",
    "en_joint_singular": "├─ steward · talking to Quinn · 1 member · 0 running ──── esc exit ─",
    "zh_plural": "── steward · \u5bf9\u8bdd\u5bf9\u8c61 boss [1/3] · 3 \u4eba · 1 \u8fd0\u884c ──── esc \u4e2d\u65ad ─",
    "zh_singular": "── steward · \u5bf9\u8bdd\u5bf9\u8c61 boss [1/3] · 1 \u4eba · 1 \u8fd0\u884c ──── esc \u4e2d\u65ad ─",
    "member_in_body": "Quinn finished 1 member",
    "no_counter": "── steward · talking to boss [1/3] · 1 running ──── esc interrupt ─",
}
print(json.dumps({
    key: {
        "regex": bool(mod.STATUS_MEMBERS_COUNT.search(line)),
        "count": mod.members_count_of(line),
        "status_bar": bool(mod.STATUS_BAR_LINE.match(line)),
    }
    for key, line in lines.items()
}))
`;

describe("e2e-tui.py status-bar member counter", () => {
	type Hit = { regex: boolean; count: number | null; status_bar: boolean };
	const hits = () =>
		JSON.parse(runPython(["-c", probe, scriptPath])) as Record<string, Hit>;

	it("parses en 0/1/N and zh N member counts", () => {
		const out = hits();
		expect(out.en_none).toMatchObject({ regex: true, count: 0 });
		expect(out.en_singular).toMatchObject({ regex: true, count: 1 });
		expect(out.en_plural).toMatchObject({ regex: true, count: 3 });
		expect(out.en_joint_singular).toMatchObject({ regex: true, count: 1 });
		expect(out.zh_plural).toMatchObject({ regex: true, count: 3 });
		expect(out.zh_singular).toMatchObject({ regex: true, count: 1 });
	});

	it("does not treat free text or a counter-less status bar as a member count", () => {
		const out = hits();
		expect(out.member_in_body).toMatchObject({ regex: true, count: 1 });
		expect(out.member_in_body?.status_bar).toBe(false);
		// Only status-bar lines count: the body hit above is not a status bar line.
		expect(out.no_counter).toMatchObject({ regex: false, count: null, status_bar: true });
	});
});
