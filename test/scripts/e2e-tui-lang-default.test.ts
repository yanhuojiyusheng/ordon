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

// The script's module contract pins the run directory to en (`DEFAULT_CONFIG.language = "en"`, E2E_LANG = "en"),
// so a bare `pnpm e2e` must parse `--lang` to en as well; only an explicit `--lang zh` switches to Chinese.
const probe = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("e2e_tui", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

parser = mod.build_parser()
help_text = parser.format_help()
print(json.dumps({
    "default_lang": parser.parse_args([]).lang,
    "explicit_zh": parser.parse_args(["--lang", "zh"]).lang,
    "explicit_en": parser.parse_args(["--lang", "en"]).lang,
    "module_lang": mod.E2E_LANG,
    "help_mentions_default_en": "default en" in help_text,
    "help_mentions_default_zh": "default zh" in help_text,
}))
`;

describe("e2e-tui.py --lang default", () => {
	const parsed = () =>
		JSON.parse(runPython(["-c", probe, scriptPath])) as Record<string, unknown>;

	it("defaults --lang to en, matching the module contract and DEFAULT_CONFIG", () => {
		const out = parsed();
		expect(out.default_lang).toBe("en");
		expect(out.default_lang).toBe(out.module_lang);
	});

	it("still honors an explicit --lang zh", () => {
		expect(parsed().explicit_zh).toBe("zh");
		expect(parsed().explicit_en).toBe("en");
	});

	it("advertises the en default in --help", () => {
		const out = parsed();
		expect(out.help_mentions_default_en).toBe(true);
		expect(out.help_mentions_default_zh).toBe(false);
	});
});
