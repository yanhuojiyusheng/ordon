import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../..", import.meta.url));
const scriptPath = join(root, "scripts/e2e-tui.py");

const runPython = (args: string[]) =>
	execFileSync("python3", ["-B", ...args], {
		encoding: "utf8",
		timeout: 20_000,
		env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
	});

// Drives the real `/steward cost` row matcher against the shapes production renders:
// `fmtTok` (src/tui/cost/render-format.ts:36-67) compacts at >= 10k (`45.7k`, `1.23M`, `2.5B`, `1.00T`) and the
// row ends with the `fmtUsd` cost column (`$1.23`), so the wait regex and the assertion must both see both columns.
const probe = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("e2e_tui", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

names = mod.cost_row_names({"w1": {"codename": "Quinn"}, "boss": {"codename": "boss"}})
pattern = mod.cost_row_pattern(names)
rows = {
    "boss_compact": " boss(front desk)    45.7k tok    31%            out 12.3k        $1.23",
    "member_compact": " Quinn               12.3k tok    22%  ####        out 4.5k         $0.42",
    "plain_int": " Quinn                 9999 tok    18%  ##          out 1234         $0.012",
    "mega": " Quinn                1.23M tok    55%  #######     out 100.0k       $12.3",
    "giga": " Quinn                2.50B tok    55%  #######     out 1.00M        $0.50",
    "tera": " Quinn                1.00T tok    55%  #######     out 1.00B        $100.0",
    "no_cost_column": " Quinn               45.7k tok    31%  ####        out 12.3k",
    "old_uncompacted_only": " Quinn               45789 tok    31%  out 12.3k       $1.23",
}
print(json.dumps({
    "names": names,
    "hits": {key: (m.groupdict() if (m := pattern.search(row)) else None) for key, row in rows.items()},
    "old_rejects_compact": not bool(mod.re.search(r"Quinn\\s+(\\d+)\\s+tok", rows["member_compact"])),
}))
`;

describe("e2e-tui.py /steward cost row contract", () => {
	let out: {
		hits: Record<string, { who: string; tok: string; cost: string } | null>;
		old_rejects_compact: boolean;
	};

	beforeAll(() => {
		out = JSON.parse(runPython(["-c", probe, scriptPath]));
	});

	it("matches every compact fmtTok magnitude with the cost column on the same row", () => {
		expect(out.hits.boss_compact).toEqual({
			who: "boss(front desk)",
			tok: "45.7k",
			cost: "$1.23",
		});
		expect(out.hits.member_compact).toEqual({
			who: "Quinn",
			tok: "12.3k",
			cost: "$0.42",
		});
		expect(out.hits.mega).toMatchObject({ tok: "1.23M", cost: "$12.3" });
		expect(out.hits.giga).toMatchObject({ tok: "2.50B", cost: "$0.50" });
		expect(out.hits.tera).toMatchObject({ tok: "1.00T", cost: "$100.0" });
	});

	it("keeps the exact integer form under 10k", () => {
		expect(out.hits.plain_int).toMatchObject({ tok: "9999", cost: "$0.012" });
	});

	it("requires the cost column instead of only the token count", () => {
		expect(out.hits.no_cost_column).toBeNull();
		expect(out.old_rejects_compact).toBe(true);
	});

	it("keeps the pre-compact regex regression visible", () => {
		// The old assertion pattern only accepted bare digits, so it could never hit a real compact row.
		expect(out.hits.old_uncompacted_only).toMatchObject({ tok: "45789", cost: "$1.23" });
	});
});
