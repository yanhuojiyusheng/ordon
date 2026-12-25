import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { extractTaskGoal, resolveTaskGoal } from "../../src/workflow/brief.ts";

describe("e2e-tui-contract", () => {
	const root = fileURLToPath(new URL("../..", import.meta.url));
	const runPython = (args: string[]) =>
		execFileSync("python3", ["-B", ...args], {
			encoding: "utf8",
			timeout: 20_000,
			env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
		});

	// Drives the real `scripts/e2e-tui.py` helpers against v3 session fixtures:
	// boss root is `create_wf({ target: "boss" })` (details.isBossRoot) and boss dispatch is `create_wf`
	// (details carries wfId only — no taskId/target/codename), so the recipient comes from the tool call
	// arguments and the member task id is bound from the boss receipt in the same session.
	const probe = `
	import importlib.util, json, sys
	spec = importlib.util.spec_from_file_location("e2e_tui", sys.argv[1])
	mod = importlib.util.module_from_spec(spec)
	spec.loader.exec_module(mod)

	def call(name, call_id="", **arguments):
	    block = {"type": "toolCall", "name": name, "arguments": arguments}
	    if call_id:
	        block["id"] = call_id
	    return {"message": {"role": "assistant", "content": [block]}}

	def result(name, call_id, text="", **details):
	    message = {"role": "toolResult", "toolName": name, "toolCallId": call_id, "details": details}
	    if text:
	        message["content"] = [{"type": "text", "text": text}]
	    return {"message": message}

	roster = {"audit-member": {"codename": "Quinn"}}
	receipt = {"message": {"role": "user", "content": "[deliver v1 from Quinn] (task t-member) (submitted for acceptance to boss)\\n## Summary\\n\\nFixed typo."}}
	graph_flow = [
	    call("create_wf", "c1", target="boss", goal="fix the typo in the README"),
	    result("create_wf", "c1", text="Root workflow t-root created.", ok=True, wfId="t-root", wfIds=["t-root"], isBossRoot=True),
	    call("hire", "c2", members=[{"name": "audit-member", "role": "worker"}]),
	    result("hire", "c2", ok=True, status="admitted", requestId="hire-1"),
	    call("create_wf", "c3", nodes={"work": {"target": "audit-member", "goal": "fix the typo in the README"}}),
	    result("create_wf", "c3", text="[wf-demo] running\\n  ● work  audit-member · t-member", ok=True, wfId="wf-demo", wfIds=["wf-demo"], round=1),
	    receipt,
	]
	shortcut_flow = [
	    call("create_wf", "s1", target="Quinn", goal="fix the typo in the README"),
	    result("create_wf", "s1", text="Created wf-demo -> Quinn.", ok=True, wfId="wf-demo", wfIds=["wf-demo"], round=1),
	    receipt,
	]
	legacy_flow = [
	    call("create_task", "l1", target="boss", goal="fix the typo in the README"),
	    result("create_task", "l1", taskId="t-root", target="boss"),
	    call("create_task", "l2", target="audit-member", goal="fix the typo in the README"),
	    result("create_task", "l2", taskId="t-member", target="audit-member"),
	]
	print(json.dumps({
	    "root_v3": mod.root_task_before_hire(graph_flow)[0],
	    "root_v3_shortcut": mod.root_task_before_hire([call("create_wf", target="boss", goal="x"), call("hire", members=[])])[0],
	    "root_reversed": mod.root_task_before_hire([call("hire", members=[]), call("create_wf", target="boss", goal="x")])[0],
	    "root_only": mod.assignments(graph_flow[:2], roster),
	    "graph_first": mod.first_assignment(graph_flow, roster),
	    "graph_no_roster": mod.first_assignment(graph_flow),
	    "shortcut_first": mod.first_assignment(shortcut_flow),
	    "legacy_first": mod.first_assignment(legacy_flow),
	    "codename_lookup": mod.recipient_codename(roster, mod.first_assignment(graph_flow) or {}),
	    "notice_en": mod.delivered_notice_prefix("Quinn", "en"),
	    "notice_zh": mod.delivered_notice_prefix("Quinn", "zh"),
	    "notice_hit_en": mod.delivered_notice_seen("● Delivered to Quinn (taskId=t-member); the report will come back when done", "Quinn", "en"),
	    "notice_hit_zh": mod.delivered_notice_seen("● \u5df2\u9001\u7ed9 Quinn\uff08taskId=t-member\uff09\uff0c\u5b8c\u5de5\u540e\u62a5\u544a\u4f1a\u56de\u6765", "Quinn", "zh"),
	    "notice_old_lowercase": mod.delivered_notice_seen("● delivered to Quinn (taskId=t-member)", "Quinn", "en"),
	    "notice_wrong_bracket_zh": mod.delivered_notice_seen("● \u5df2\u9001\u7ed9 Quinn (taskId=t-member)", "Quinn", "zh"),
	    "notice_wrong_codename": mod.delivered_notice_seen("● Delivered to Max (taskId=t-member)", "Quinn", "en"),
	}))
	`;

	describe("e2e-tui.py v3 workflow contract", () => {
		it("recognizes the v3 create_wf root and member dispatch shapes", () => {
			const out = JSON.parse(
				runPython(["-c", probe, join(root, "scripts/e2e-tui.py")]),
			) as Record<string, unknown>;
			expect(out.root_v3).toBe(true);
			expect(out.root_v3_shortcut).toBe(true);
			expect(out.root_reversed).toBe(false);
			expect(out.root_only).toEqual([]);
			expect(out.graph_first).toEqual({
				taskId: "t-member",
				wfId: "wf-demo",
				target: "audit-member",
				codename: "Quinn",
			});
			expect((out.graph_no_roster as { taskId: string }).taskId).toBe("");
			expect(out.codename_lookup).toBe("Quinn");
			expect(out.shortcut_first).toEqual({
				taskId: "t-member",
				wfId: "wf-demo",
				target: "Quinn",
				codename: "Quinn",
			});
			expect(out.legacy_first).toEqual({
				taskId: "t-member",
				target: "audit-member",
				codename: "",
			});
		});

		it("matches the production delivered-assignment notice copy in both languages", () => {
			const out = JSON.parse(
				runPython(["-c", probe, join(root, "scripts/e2e-tui.py")]),
			) as Record<string, unknown>;
			expect(out.notice_en).toBe("Delivered to Quinn (taskId=");
			expect(out.notice_zh).toBe("\u5df2\u9001\u7ed9 Quinn\uff08taskId=");
			expect(out.notice_hit_en).toBe(true);
			expect(out.notice_hit_zh).toBe(true);
			expect(out.notice_old_lowercase).toBe(false);
			expect(out.notice_wrong_bracket_zh).toBe(false);
			expect(out.notice_wrong_codename).toBe(false);
		});

		it("selfcheck covers the v3 fixtures and stays green", () => {
			const output = runPython([join(root, "scripts/e2e-tui.py"), "--selfcheck"]);
			expect(output).toContain(
				"v3 create_wf(target=boss) before the first hire",
			);
			expect(output).toContain(
				"the first assignment skips self-built root tasks and takes the v3 create_wf member dispatch",
			);
			expect(output).toContain(
				"the cost view title row is derived from production and matches the runtime regex",
			);
			expect(output).toContain(
				"the view panel thinking indicator copy is derived from production in both languages",
			);
			expect(output).toMatch(/70\/70 checks passed/);
		});
	});

	// Root task title fixtures: the python script mirrors `resolveTaskGoal` / `extractTaskGoal`
	// (`src/workflow/brief.ts:1274/1296`) so the ledger title it screenshots never disagrees with the status bar.
	const titleRecords: Array<Record<string, unknown>> = [
		{
			taskId: "t-goal",
			goal: "goal from field",
			text: "text body\n- files: a",
			brief: { goal: "brief goal" },
		},
		{
			taskId: "t-brief",
			text: "raw text\n- writeScope: a",
			brief: { goal: "goal from brief" },
		},
		{
			taskId: "t-text",
			text: "legacy goal\n- writeScope: scripts/e2e-tui.py\n",
		},
		{ taskId: "t-goal-only", goal: "goal without text" },
		{
			taskId: "t-escaped",
			text: "do X\n\\- files: not a field\nline2\n- verify: y",
		},
	];

	const titleProbe = `
	import importlib.util, json, os, shutil, sys, tempfile
	spec = importlib.util.spec_from_file_location("e2e_tui", sys.argv[1])
	mod = importlib.util.module_from_spec(spec)
	spec.loader.exec_module(mod)
	records = json.loads(sys.argv[2])

	def ledger(rows):
	    work = tempfile.mkdtemp(prefix="e2e-title-")
	    try:
	        path = os.path.join(work, ".pi/steward/teams/default/tasks.json")
	        os.makedirs(os.path.dirname(path), exist_ok=True)
	        with open(path, "w", encoding="utf-8") as fh:
	            json.dump({"version": 2, "tasks": rows}, fh, ensure_ascii=False)
	        return {"title": mod.boss_task_title(work), "titles": mod.boss_root_titles(work)}
	    finally:
	        shutil.rmtree(work, ignore_errors=True)

	print(json.dumps({
	    "write_scope": mod.extract_task_goal("fix typo in README\\n- writeScope: scripts/e2e-tui.py, test/scripts/*e2e*"),
	    "escaped": mod.extract_task_goal("do X\\n\\\\- files: not a field\\nline2"),
	    "first_line_marker": mod.extract_task_goal("- files: x\\nbody"),
	    "goals": [ledger([{"target": "boss", "state": "active", **record}])["title"] for record in records],
	    "order": ledger([
	        {"taskId": "t-old", "target": "boss", "state": "done", "goal": "old goal"},
	        {"taskId": "t-live", "target": "boss", "state": "active", "text": "live goal\\n- writeScope: a"},
	    ])["titles"],
	}))
	`;

	describe("e2e-tui.py root task title extraction", () => {
		it("matches production for structured goals, writeScope tails and escaped continuations", () => {
			const out = JSON.parse(
				runPython([
					"-c",
					titleProbe,
					join(root, "scripts/e2e-tui.py"),
					JSON.stringify(titleRecords),
				]),
			) as {
				write_scope: string;
				escaped: string;
				first_line_marker: string;
				goals: string[];
				order: string[];
			};
			// Production references for the same fixtures.
			expect(extractTaskGoal("fix typo in README\n- writeScope: scripts/e2e-tui.py, test/scripts/*e2e*")).toBe("fix typo in README");
			expect(extractTaskGoal("do X\n\\- files: not a field\nline2")).toBe("do X\n- files: not a field\nline2");
			expect(extractTaskGoal("- files: x\nbody")).toBe("- files: x\nbody");
			expect(out.write_scope).toBe("fix typo in README");
			expect(out.escaped).toBe("do X\n- files: not a field\nline2");
			expect(out.first_line_marker).toBe("- files: x\nbody");
			expect(out.goals).toEqual(titleRecords.map((record) => resolveTaskGoal(record)));
			expect(out.goals).toEqual(["goal from field", "goal from brief", "legacy goal", "goal without text", "do X\n- files: not a field\nline2"]);
			expect(out.order).toEqual(["live goal", "old goal"]);
		});
	});
});

describe("e2e-tui-cost-format", () => {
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
});

describe("e2e-tui-lang-default", () => {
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
});

describe("e2e-tui-members-count", () => {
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
});

describe("e2e-tui-panel-window", () => {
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
});

describe("e2e-tui-window-content", () => {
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
});
