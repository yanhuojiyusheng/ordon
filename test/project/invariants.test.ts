import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import { SUBCOMMAND_LIST } from "../../src/extension/command-help.js";
import {
	captureLoadedRuntimeIdentity,
	formatRuntimeDriftNotice,
	inspectRuntimeVersion,
	LOADED_RUNTIME_IDENTITY,
} from "../../src/project/runtime-version.js";
import { clipDisplay, displayWidth } from "../../src/workflow/status.js";
import { buildCapabilitiesSnapshot, formatCapabilitiesText } from "../../src/workflow/wf-snapshot.js";
import { freshTemplateRepo, trackTempDir } from "../helpers/fixture.ts";
import { scanLockCallbacks } from "../helpers/lock-callback-guard.js";
import { readOrdonSubcommands } from "../helpers/ordon-subcommands.js";

/** Repository root (this file lives in `test/project/`). */
const ROOT = fileURLToPath(new URL("../../", import.meta.url));

/**
 * Fail-closed registry of every `with*Lock` call site (file → call count). Adding or removing a call site without
 * updating this table turns the gate red; each registered callback is then proven synchronous by `scanLockCallbacks`.
 */
const REGISTERED_LOCK_CALL_SITES: Readonly<Record<string, number>> = {
	"extension/commands.ts": 1,
	"project/config.ts": 2,
	"project/crash-log.ts": 1,
	"project/paths.ts": 2,
	"project/tmp-cleanup.ts": 1,
	"team/approval.ts": 1,
	"team/team.ts": 2,
	"tui/view/feed.ts": 3,
	"workflow/bg-tasks.ts": 4,
	"workflow/delivery/boss-buffer.ts": 4,
	"workflow/facts.ts": 2,
	"workflow/graph-store.ts": 3,
	"workflow/handover.ts": 6,
	"workflow/member-profile.ts": 7,
	"workflow/metrics.ts": 2,
	"workflow/ops-counters.ts": 1,
	"workflow/pause-controller.ts": 2,
	"workflow/report.ts": 1,
	"workflow/roster/hiring.ts": 3,
	"workflow/roster/recall.ts": 1,
	"workflow/roster/transfer.ts": 1,
	"workflow/runtime-delivery.ts": 3,
	"workflow/runtime-notes.ts": 1,
	"workflow/runtime-roster.ts": 1,
	"workflow/runtime.ts": 1,
	"workflow/task-history.ts": 5,
	"workflow/task-journal.ts": 1,
	"workflow/task-store.ts": 1,
	"workflow/tasks/pool-scheduler.ts": 6,
	"workflow/token-trace.ts": 1,
	"workflow/usage-accounting.ts": 6,
	"workflow/verification-store.ts": 3,
	"workflow/worktree/lifecycle.ts": 4,
	"workflow/worktree/locks.ts": 2,
	"workflow/worktree/records.ts": 2,
};

it("L3: display width matches pi-tui (emoji, variation selectors, and ANSI are not counted separately)", () => {
	for (const text of ["中", "🎉", "👨‍👩‍👧", "1️⃣", "\x1b[31m红\x1b[0m", "e\u0301"]) {
		expect(displayWidth(text), `width must match the terminal: ${JSON.stringify(text)}`).toBe(visibleWidth(text));
	}
	expect(clipDisplay("中文字很长的预览", 5).length, "length cap after clipping").toBe(3);
	expect(displayWidth(clipDisplay("中文字很长的预览", 5)), "total width after clipping must not exceed the limit").toBe(5);
});

it("L1: every subcommand appears in the README usage table, and wipe/reset are documented as legacy names for clear", () => {
	// Fail-closed extraction: a missing/renamed constant or an empty list throws here instead of vacuously passing.
	const subcommands = readOrdonSubcommands(join(ROOT, "src"));
	expect(subcommands.length, "SUBCOMMANDS must not shrink below the current value").toBeGreaterThanOrEqual(27);
	// The dispatch registry must stay identical to the help table's SSOT (a drift means a command that dispatches but
	// has no help entry, or a help entry that does not dispatch).
	expect([...subcommands].sort(), "SUBCOMMANDS (dispatch) must equal SUBCOMMAND_LIST (help registry)").toEqual([...SUBCOMMAND_LIST].sort());
	const readme = readFileSync(join(ROOT, "README.md"), "utf8");
	const missing = subcommands.filter((sub) => !readme.includes(`/ordon ${sub}`));
	expect(missing, `README is missing these subcommands: ${missing.join(", ")}`).toEqual([]);
	expect(readme.includes("/ordon wipe") && /legacy name/i.test(readme), "wipe/reset must be marked as legacy names for clear").toBeTruthy();
});

it("L4: every with*Lock call site passes a synchronous callback (fail-closed registry + AST scan)", () => {
	const lockSource = readFileSync(join(ROOT, "src/project/lock.ts"), "utf8");
	expect(lockSource.includes("run: () => T & NotPromise<T>"), "the signature should use NotPromise to reject async callbacks").toBeTruthy();
	expect(lockSource.includes("type NotPromise<T>"), "there must be a type utility that rejects thenables").toBeTruthy();

	const sites = scanLockCallbacks(join(ROOT, "src"));
	const perFile: Record<string, number> = {};
	for (const site of sites) perFile[site.file] = (perFile[site.file] ?? 0) + 1;
	// Fail-closed: anything the registry does not list must be registered
	// explicitly instead of silently dropping out of the guard.
	expect(perFile, "every with*Lock call site must be listed in REGISTERED_LOCK_CALL_SITES").toEqual(REGISTERED_LOCK_CALL_SITES);
	const problems = sites
		.filter((site) => site.problem)
		.map((site) => `${site.file}:${site.line} ${site.helper}(${site.callback}) → ${site.problem}`);
	expect(problems, `these lock callbacks are not provably synchronous: ${problems.join("; ")}`).toEqual([]);
}, 120_000);

describe("runtime-version introspection", () => {
	it("reports packaged non-git installs cleanly with zero drift noise", () => {
		const pkgDir = trackTempDir(mkdtempSync(join(tmpdir(), "ordon-rt-pkg-")));
		writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: "ordon", version: "1.2.3" }), "utf8");

		const id = captureLoadedRuntimeIdentity({ extensionRoot: pkgDir, loadedFrom: "dist" });
		expect(id.packageVersion).toBe("1.2.3");
		expect(id.loadedFrom).toBe("dist");
		expect(id.extensionRepoRoot).toBeUndefined();
		expect(id.loadedCommit).toBeUndefined();

		const snap = inspectRuntimeVersion(id, { fresh: true });
		expect(snap.drifted).toBe(false);
		expect(snap.summary).toBe("v1.2.3 (dist)");
		expect(formatRuntimeDriftNotice(snap)).toBeUndefined();

		const capText = formatCapabilitiesText(
			buildCapabilitiesSnapshot({ role: "boss", department: "", codemode: true, paused: false, runtime: snap }),
		);
		expect(capText).toContain("Runtime: v1.2.3 (dist)");
		expect(capText).not.toContain("Runtime drift:");
	});

	it("tracks ahead, behind, and diverged drift against the extension's own source checkout HEAD without prescriptive coaching", () => {
		const repoDir = freshTemplateRepo("runtime-version", {
			branch: "master",
			files: {
				"package.json": JSON.stringify({ name: "ordon", version: "0.9.0" }),
				"a.ts": "export const a = 1;\n",
			},
			userEmail: "test@example.com",
			userName: "Test",
			commitMessage: "init",
		});
		const git = (args: string[]) => execFileSync("git", args, { cwd: repoDir, encoding: "utf8" }).trim();
		const c0 = git(["rev-parse", "HEAD"]);

		// Capture at c1 so we can test ahead (+2), behind (-1), and diverged (+1/-1) cleanly.
		writeFileSync(join(repoDir, "a.ts"), "export const a = 2;\n", "utf8");
		git(["add", "a.ts"]);
		git(["commit", "-m", "c1"]);
		const c1 = git(["rev-parse", "HEAD"]);

		const loaded = captureLoadedRuntimeIdentity({ extensionRoot: repoDir, loadedFrom: "src" });
		expect(loaded.loadedCommit).toBe(c1);
		expect(loaded.loadedDirty).toBe(false);

		const sameSnap = inspectRuntimeVersion(loaded, { fresh: true });
		expect(sameSnap.drifted).toBe(false);
		expect(sameSnap.driftState).toBe("same");
		expect(sameSnap.aheadCommits).toBe(0);
		expect(sameSnap.behindCommits).toBe(0);
		expect(formatRuntimeDriftNotice(sameSnap)).toBeUndefined();

		// Advance 2 commits ahead of loadedCommit
		writeFileSync(join(repoDir, "a.ts"), "export const a = 3;\n", "utf8");
		git(["add", "a.ts"]);
		git(["commit", "-m", "c2"]);
		writeFileSync(join(repoDir, "a.ts"), "export const a = 4;\n", "utf8");
		git(["add", "a.ts"]);
		git(["commit", "-m", "c3"]);
		const c3 = git(["rev-parse", "HEAD"]);

		const aheadSnap = inspectRuntimeVersion(loaded, { fresh: true });
		expect(aheadSnap.drifted).toBe(true);
		expect(aheadSnap.driftState).toBe("ahead");
		expect(aheadSnap.aheadCommits).toBe(2);
		expect(aheadSnap.behindCommits).toBe(0);
		expect(aheadSnap.sourceHead).toBe(c3);
		const notice = formatRuntimeDriftNotice(aheadSnap)!;
		expect(notice).toContain(`[RUNTIME] loaded ${c1.slice(0, 8)} (v0.9.0, src)`);
		expect(notice).toContain(`source HEAD ${c3.slice(0, 8)}`);
		expect(notice).toContain("drift +2 commits");
		expect(notice.toLowerCase()).not.toContain("/reload");

		const capText = formatCapabilitiesText(
			buildCapabilitiesSnapshot({ role: "boss", department: "", codemode: true, paused: false, runtime: aheadSnap }),
		);
		expect(capText).toContain(`Runtime loaded: ${c1.slice(0, 8)} (v0.9.0, src)`);
		expect(capText).toContain(`Source HEAD:    ${c3.slice(0, 8)}`);
		expect(capText).toContain("Runtime drift:  +2 commits");

		// Rewind behind loadedCommit (back to c0)
		git(["reset", "--hard", c0]);
		const behindSnap = inspectRuntimeVersion(loaded, { fresh: true });
		expect(behindSnap.drifted).toBe(true);
		expect(behindSnap.driftState).toBe("behind");
		expect(behindSnap.aheadCommits).toBe(0);
		expect(behindSnap.behindCommits).toBe(1);

		// Diverge (+1/-1 from c1)
		writeFileSync(join(repoDir, "div.ts"), "export const d = 1;\n", "utf8");
		git(["add", "div.ts"]);
		git(["commit", "-m", "diverged"]);
		const divSnap = inspectRuntimeVersion(loaded, { fresh: true });
		expect(divSnap.drifted).toBe(true);
		expect(divSnap.driftState).toBe("diverged");
		expect(divSnap.aheadCommits).toBe(1);
		expect(divSnap.behindCommits).toBe(1);
		expect(formatRuntimeDriftNotice(divSnap)).toContain("drift +1/-1 commits");

		// Live module identity matches this repository's package.json version.
		const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string };
		expect(LOADED_RUNTIME_IDENTITY.packageVersion).toBe(pkg.version);

		// Packaged install nested under a parent `.git` repo (e.g. `$HOME/.git` dotfiles) must NOT walk upward.
		const nestedPkg = join(repoDir, "nested-install");
		mkdirSync(nestedPkg, { recursive: true });
		writeFileSync(join(nestedPkg, "package.json"), JSON.stringify({ name: "ordon", version: "0.9.9" }), "utf8");
		const nestedId = captureLoadedRuntimeIdentity({ extensionRoot: nestedPkg, loadedFrom: "dist" });
		expect(nestedId.extensionRepoRoot).toBeUndefined();
		expect(nestedId.loadedCommit).toBeUndefined();
	});

	it("honors stamped dist/project/build-meta.json commit identity and hot-reloads rebuilt dist modules across native V8 ESM cache", async () => {
		const repoDir = freshTemplateRepo("runtime-build-meta", {
			branch: "master",
			files: {
				"package.json": JSON.stringify({ name: "ordon-fixture", version: "0.9.2", type: "module" }),
				"a.ts": "export const a = 1;\n",
			},
			userEmail: "test@example.com",
			userName: "Test",
			commitMessage: "c0",
		});
		const git = (args: string[]) => execFileSync("git", args, { cwd: repoDir, encoding: "utf8" }).trim();
		const c0 = git(["rev-parse", "HEAD"]);

		// Simulate `pnpm build` stamping c0 into `dist/project/build-meta.json`, then advancing repo HEAD to c1 without rebuilding.
		mkdirSync(join(repoDir, "dist", "project"), { recursive: true });
		writeFileSync(
			join(repoDir, "dist", "project", "build-meta.json"),
			JSON.stringify({ buildId: "build-1", loadedCommit: c0, loadedDirty: false }),
			"utf8",
		);
		writeFileSync(join(repoDir, "dist", "sub.js"), 'export const VERSION_TAG = "gen-1";\n', "utf8");
		writeFileSync(
			join(repoDir, "dist", "index.js"),
			'import { VERSION_TAG } from "./sub.js";\nexport default function(box) { box.tag = VERSION_TAG; }\n',
			"utf8",
		);

		writeFileSync(join(repoDir, "a.ts"), "export const a = 2;\n", "utf8");
		git(["add", "a.ts"]);
		git(["commit", "-m", "c1"]);
		const c1 = git(["rev-parse", "HEAD"]);

		const distId = captureLoadedRuntimeIdentity({ extensionRoot: repoDir, loadedFrom: "dist" });
		expect(distId.loadedCommit).toBe(c0);
		expect(distId.loadedDirty).toBe(false);
		const driftSnap = inspectRuntimeVersion(distId, { fresh: true });
		expect(driftSnap.drifted).toBe(true);
		expect(driftSnap.driftState).toBe("ahead");
		expect(driftSnap.aheadCommits).toBe(1);
		expect(driftSnap.sourceHead).toBe(c1);

		// Verify `loadHotReloadableFactory` bypasses Node's native ESM cache when `buildId` advances on disk.
		const rootIndexHref = pathToFileURL(join(ROOT, "index.js")).href;
		const rootIndexMod = (await import(rootIndexHref)) as {
			loadHotReloadableFactory: (rootDir: string) => Promise<(pi: { tag?: string }) => Promise<void> | void>;
		};
		const f1 = await rootIndexMod.loadHotReloadableFactory(repoDir);
		const box1: { tag?: string } = {};
		await f1(box1);
		expect(box1.tag).toBe("gen-1");

		// Mutate nested `dist/sub.js` and bump `buildId` (simulating `pnpm build` followed by Pi `/reload`).
		writeFileSync(join(repoDir, "dist", "sub.js"), 'export const VERSION_TAG = "gen-2-reloaded";\n', "utf8");
		writeFileSync(
			join(repoDir, "dist", "project", "build-meta.json"),
			JSON.stringify({ buildId: "build-2", loadedCommit: c1, loadedDirty: false }),
			"utf8",
		);
		const f2 = await rootIndexMod.loadHotReloadableFactory(repoDir);
		const box2: { tag?: string } = {};
		await f2(box2);
		expect(box2.tag).toBe("gen-2-reloaded");
	});
});
