import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { runStewardCommand } from "../../src/index.js";
import { stewardPaths } from "../../src/project/paths.js";
import type { CommandDeps } from "./helpers/make-command-deps.js";

/**
 * #38 rework (reviewer round 6): the worktree command path used to surface English-only prechecks and receipts in zh mode.
 * The nested-squash precheck (`commands.ts` merge branch) dropped `resolveMergeTarget.reasonZh`, and `team clear --force` /
 * `team delete --force` embedded `discardAllWorktrees().message` / `removeWorktree().reason` straight into Chinese templates.
 * These cases pin the language-aware copy on the command path; all Chinese text is written as escapes to stay CJK-clean.
 */

type Notice = { text: string; level?: string };
type BilingualReceipt = { ok: boolean; message: string; messageZh?: string };

/** The command layer only touches a handful of runtime methods, so each case fakes the exact deps shape it needs. */
const runCmd = (args: string, deps: unknown): Promise<void> => runStewardCommand(args, deps as CommandDeps);

const NESTED_TARGET_ZH = "\u5d4c\u5957\u90e8\u95e8\u76ee\u6807";
const SQUASH_REFUSED_ZH = "\u4e0d\u652f\u6301 squash";
const RESIDENT_ZH = "\u6210\u5458\u9a7b\u7559";
const CLEAR_FAILED_ZH = "\u9694\u79bb\u76ee\u5f55\u88ab\u5360\u7528";

const baseDeps = (cfg: { cwd: string; language: "zh" | "en"; worktreeList?: unknown[]; notes: Notice[] }) => ({
	runtime: {
		members: () => [],
		lines: () => [],
		costReport: () => [],
		focus: undefined,
		focusOn: () => ({ ok: true, who: "boss" }),
		config: { bossDelivery: "auto", language: cfg.language },
		paths: stewardPaths(cfg.cwd),
		blockedByDraft: () => undefined,
		getTaskText: () => "no active plan",
		setTask: () => {},
		hire: async () => ({ ok: true, message: "" }),
		fire: async () => ({ ok: true, message: "" }),
		worktreeList: () => cfg.worktreeList ?? [],
		stopAndWait: async () => {},
		inspectWorktree: () => ({ ok: false, message: "" }),
		mergeWorktree: (): BilingualReceipt => ({ ok: false, message: "" }),
		discardWorktree: (): BilingualReceipt => ({ ok: false, message: "" }),
		discardAllWorktrees: (): BilingualReceipt & { dropped: number; failed: string[] } => ({
			ok: true,
			dropped: 0,
			failed: [],
			message: "",
		}),
	},
	ui: { enter() {}, attach() {}, exit() {}, refresh() {} },
	ctx: { cwd: cfg.cwd, ui: { notify: (text: string, level?: string) => cfg.notes.push({ text, level }), confirm: async () => true } },
	resetAll: () => {},
	reviewPendingHire: async () => {},
});

it("/steward worktree merge precheck speaks Chinese when the UI language is zh", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-cmd-merge-zh-"));
	// parentPath outside the root canonicalises to a nested (department) target, which refuses an explicit squash before any Git work.
	const record = { taskId: "t-1", root: dir, path: join(dir, "isolated"), branch: "steward/t-1", base: "main", parentPath: join(dir, "dept-eng") };
	try {
		const zhNotes: Notice[] = [];
		await runCmd("worktree merge t-1 --squash", baseDeps({ cwd: dir, language: "zh", worktreeList: [record], notes: zhNotes }));
		const zhText = zhNotes.find((n) => n.text.includes(NESTED_TARGET_ZH))?.text;
		expect(zhText, `zh precheck must render the Chinese original instead of English: ${JSON.stringify(zhNotes)}`).toContain(
			SQUASH_REFUSED_ZH,
		);
		expect(zhText ?? "", "zh precheck must not degrade to the English half").not.toContain("nested department targets");

		const enNotes: Notice[] = [];
		await runCmd("worktree merge t-1 --squash", baseDeps({ cwd: dir, language: "en", worktreeList: [record], notes: enNotes }));
		expect(enNotes.some((n) => n.text.includes("nested department targets") && n.level === "warning")).toBe(true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("/steward worktree drop echoes the receipt's Chinese original in zh mode", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-cmd-drop-zh-"));
	const record = { taskId: "t-2", root: dir, path: join(dir, "isolated"), branch: "steward/t-2", base: "main" };
	try {
		for (const [language, want] of [
			["zh", RESIDENT_ZH],
			["en", "members are still resident"],
		] as const) {
			const notes: Notice[] = [];
			const deps = baseDeps({ cwd: dir, language, worktreeList: [record], notes });
			deps.runtime.discardWorktree = () => ({
				ok: false,
				message: "t-2: members are still resident",
				messageZh: "t-2\uff1a\u4ecd\u6709\u6210\u5458\u9a7b\u7559\u8be5\u5de5\u4f5c\u6811",
			});
			await runCmd("worktree drop t-2", deps);
			const text = notes.at(-1)?.text ?? "";
			expect(text, `${language} drop must echo the language-appropriate receipt: ${JSON.stringify(notes)}`).toContain(want);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("/steward team clear --force reports the discard receipt in zh and not the English half", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-cmd-clear-zh-"));
	const paths = stewardPaths(dir);
	mkdirSync(join(paths.root, "worktrees", "t-1"), { recursive: true });
	try {
		const notes: Notice[] = [];
		const deps = baseDeps({ cwd: dir, language: "zh", notes });
		deps.runtime.discardAllWorktrees = () => ({
			ok: false,
			dropped: 0,
			failed: ["t-1"],
			message: "the isolated directory is busy",
			messageZh: CLEAR_FAILED_ZH,
		});
		deps.runtime.stopAndWait = async () => {};
		await runCmd("team clear --force", deps);
		const text = notes.at(-1)?.text ?? "";
		expect(text, `zh clear must embed the Chinese receipt: ${JSON.stringify(notes)}`).toContain(CLEAR_FAILED_ZH);
		expect(text, "zh clear must not leak the English half into the Chinese template").not.toContain("is busy");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
