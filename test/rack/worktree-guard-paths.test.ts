import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkWorktreeToolCall, findWriteScopeViolationPath, formatDeliveredFrozenBlockReason, isManagerRootRepoWritePath, isReadOnlyTaskAllowedWritePath, isWorktreeNodeModulesWritePath, isWorktreeOutOfBoundsWritePath, READONLY_TASK_WRITE_BLOCK_REASON, resolveWorktreeBinDirs, rewriteWorktreeBashEnv, WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON, WORKTREE_NODE_MODULES_WRITE_BLOCK_REASON, WORKTREE_OUTSIDE_WRITE_BLOCK_REASON } from "../../src/rack/worktree-guard.ts";
import { copyTemplateRepoInto } from "../helpers/fixture.ts";

describe("worktree-guard-dangling-symlink", () => {
	/**
	 * A symlink's target is resolved by the kernel relative to the link's own parent directory, and a *dangling* link
	 * (target does not exist yet) still redirects a later `write`/`edit` to wherever it points. The guards must
	 * canonicalize through dangling links and judge `ln -s` targets from the link's parent directory, otherwise a link
	 * created inside a worktree can land writes in the main repository.
	 */

	const cleanupDirs: string[] = [];

	afterEach(() => {
		while (cleanupDirs.length > 0) rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
	});

	function createWorktreeFixture() {
		const root = mkdtempSync(join(tmpdir(), "steward-wt-dangling-"));
		cleanupDirs.push(root);
		const repo = join(root, "repo");
		copyTemplateRepoInto(repo, { branch: "master", files: { "src/a.ts": "export const a = 1;\n" }, userName: "Test", userEmail: "test@example.com" });

		const wt = join(repo, ".pi", "steward", "teams", "default", "members", "w1", "worktrees", "t-own");
		mkdirSync(join(repo, ".pi", "steward", "teams", "default", "members", "w1", "worktrees"), {
			recursive: true,
		});
		execFileSync("git", ["worktree", "add", "-b", "steward/t-own", wt], { cwd: repo, stdio: "pipe" });
		mkdirSync(join(wt, "src"), { recursive: true });
		return { root, repo, wt };
	}

	describe("worktree-guard: dangling symlink resolution", () => {
		it("blocks a write through a dangling symlink whose target lands in the main repo", () => {
			const { repo, wt } = createWorktreeFixture();
			const link = join(wt, "src", "link");
			// Relative target resolved from the link's parent (`<wt>/src`): eight levels up is the repo root.
			symlinkSync(`${"../".repeat(8)}src/newfile.ts`, link);
			expect(isWorktreeOutOfBoundsWritePath(link, wt, true, repo)).toBe(true);
			const verdict = checkWorktreeToolCall({ toolName: "write", input: { path: link } }, wt, {
				isolated: true,
				repoRoot: repo,
				role: "worker",
			});
			expect(verdict?.reason).toBe(WORKTREE_OUTSIDE_WRITE_BLOCK_REASON);
		});

		it("blocks writeScope and readOnly escapes that only appear after following a dangling link", () => {
			const { repo, wt } = createWorktreeFixture();
			// Dangling link that stays inside the worktree but leaves the writeScope file.
			const inWtLink = join(wt, "src", "in-wt-link.ts");
			symlinkSync("unscoped.ts", inWtLink);
			const scopeVerdict = checkWorktreeToolCall(
				{ toolName: "write", input: { path: inWtLink } },
				wt,
				{ isolated: true, repoRoot: repo, role: "worker", writeScope: ["src/a.ts"] },
			);
			expect(scopeVerdict?.reason).toContain("unscoped.ts");

			// Dangling link under the read-only task scratch directory pointing back at main-repo sources.
			const tmpDir = join(wt, ".pi", "steward", "tmp", "a", "b");
			mkdirSync(tmpDir, { recursive: true });
			const roLink = join(tmpDir, "link");
			symlinkSync(`${"../".repeat(12)}src/newfile.ts`, roLink);
			const roVerdict = checkWorktreeToolCall({ toolName: "write", input: { path: roLink } }, wt, {
				isolated: true,
				repoRoot: repo,
				role: "worker",
				readOnlyTask: true,
			});
			expect(roVerdict?.reason).toBe(READONLY_TASK_WRITE_BLOCK_REASON);
		});

		it("still allows writes through a symlink chain that resolves inside the worktree", () => {
			const { repo, wt } = createWorktreeFixture();
			const inner = join(wt, "src", "real.ts");
			writeFileSync(inner, "export const real = 1;\n", "utf8");
			const link = join(wt, "src", "alias.ts");
			symlinkSync("real.ts", link);
			expect(
				checkWorktreeToolCall({ toolName: "write", input: { path: link } }, wt, {
					isolated: true,
					repoRoot: repo,
					role: "worker",
				}),
			).toBeUndefined();
		});
	});

	describe("worktree-guard: ln -s targets resolve from the link's parent directory", () => {
		it("blocks a symbolic target that lands in the main repo only when resolved from the link directory", () => {
			const { repo, wt } = createWorktreeFixture();
			const opts = { isolated: true, repoRoot: repo, role: "worker" };
			// From the cwd this target escapes above the repo; from `src/` (the link's parent) it lands in `<repo>/src/newfile.ts`.
			const deepTarget = `${"../".repeat(9)}src/newfile.ts`;
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command: `ln -s ${deepTarget} src/link2` } }, wt, opts)
					?.reason,
			).toBe(WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON);
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command: `ln -s -t src ${deepTarget}` } }, wt, opts)?.reason,
			).toBe(WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON);
			expect(
				checkWorktreeToolCall(
					{ toolName: "bash", input: { command: `ln -s --target-directory=src ${deepTarget}` } },
					wt,
					opts,
				)?.reason,
			).toBe(WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON);
		});

		it("allows a symbolic target that really stays inside the worktree and keeps blocking foreign targets", () => {
			const { repo, wt } = createWorktreeFixture();
			const opts = { isolated: true, repoRoot: repo, role: "worker" };
			// `../a.ts` from the link directory `<wt>/src` is `<wt>/a.ts`, inside the worktree (it is NOT `<repo>/a.ts`).
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command: "ln -s ../a.ts src/ok-link" } }, wt, opts),
			).toBeUndefined();
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command: "ln -s ../a.ts ." } }, wt, opts)?.reason,
			).toBe(WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON);
			expect(
				checkWorktreeToolCall(
					{ toolName: "bash", input: { command: `ln -s ${join(repo, "src", "a.ts")} src/abs-link` } },
					wt,
					opts,
				)?.reason,
			).toBe(WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON);
			// Hard links keep resolving their source from the cwd.
			expect(
				checkWorktreeToolCall(
					{ toolName: "bash", input: { command: `ln ${"../".repeat(8)}src/a.ts src/hard-link` } },
					wt,
					opts,
				)?.reason,
			).toBe(WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON);
		});

		it("blocks symlink/.. chains that resolve into the main repo before dotdot collapse, plus ln -sr and existing-dir destinations", () => {
			const { repo, wt } = createWorktreeFixture();
			const opts = { isolated: true, repoRoot: repo, role: "worker" };

			// 1) Symlink + `..` traversal: `d1/.../d6/up -> ../../../../../..` (worktree root), then `esc -> up/../../../../../../../src/pwn.ts`.
			// Lexical `path.resolve` would collapse `up/..` inside `d1..d6` before following `up`, hiding the escape into `<repo>/src/pwn.ts`.
			const deepDir = join(wt, "d1", "d2", "d3", "d4", "d5", "d6");
			mkdirSync(deepDir, { recursive: true });
			symlinkSync("../../../../../..", join(deepDir, "up"));
			const escLink = join(deepDir, "esc");
			symlinkSync(`up/${"../".repeat(7)}src/pwn.ts`, escLink);
			expect(isWorktreeOutOfBoundsWritePath(escLink, wt, true, repo)).toBe(true);
			expect(
				checkWorktreeToolCall({ toolName: "write", input: { path: "d1/d2/d3/d4/d5/d6/esc" } }, wt, opts)?.reason,
			).toBe(WORKTREE_OUTSIDE_WRITE_BLOCK_REASON);

			// 2) `ln -sr` (`--relative`) resolves TARGET relative to cwd, not the deep link directory.
			expect(
				checkWorktreeToolCall(
					{ toolName: "bash", input: { command: `ln -sr ${"../".repeat(7)}src/pwn.ts d1/d2/d3/d4/d5/d6/link` } },
					wt,
					opts,
				)?.reason,
			).toBe(WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON);

			// 3) `ln -s TARGET EXISTING_DIR` and 3+ operands create links INSIDE the directory, not its dirname.
			const targetFromSrc = `${"../".repeat(8)}src/pwn.ts`;
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command: `ln -s ${targetFromSrc} src` } }, wt, opts)?.reason,
			).toBe(WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON);
			expect(
				checkWorktreeToolCall(
					{ toolName: "bash", input: { command: `ln -s ${targetFromSrc} ${targetFromSrc}2 src` } },
					wt,
					opts,
				)?.reason,
			).toBe(WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON);
		});
	});
});

describe("worktree-guard-hardlink-passthrough", () => {
	/**
	 * Without a bind mount (bwrap unavailable or `readonlySandbox: false`) a worktree can still reach the main repo's files
	 * through hardlinks. Two ordinary commands create them: `rsync --link-dest=<mainRepo>` and `git clone --local`
	 * (the default for a local path source, which hardlinks the source repository's object files). Writing through the
	 * resulting link mutates the main repository directly, so the static guard must refuse these usages.
	 */

	const cleanupDirs: string[] = [];

	afterEach(() => {
		while (cleanupDirs.length > 0) rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
	});

	function createWorktreeFixture() {
		const root = mkdtempSync(join(tmpdir(), "steward-wt-hardlink-"));
		cleanupDirs.push(root);
		const repo = join(root, "repo");
		copyTemplateRepoInto(repo, { branch: "master", files: { "src/a.ts": "export const a = 1;\n" }, userName: "Test", userEmail: "test@example.com" });

		const ownWt = join(repo, ".pi", "steward", "teams", "default", "members", "w1", "worktrees", "t-own");
		const siblingWt = join(repo, ".pi", "steward", "teams", "default", "members", "w2", "worktrees", "t-sib");
		mkdirSync(join(repo, ".pi", "steward", "teams", "default", "members", "w1", "worktrees"), {
			recursive: true,
		});
		mkdirSync(join(repo, ".pi", "steward", "teams", "default", "members", "w2", "worktrees"), {
			recursive: true,
		});
		execFileSync("git", ["worktree", "add", "-b", "steward/t-own", ownWt], { cwd: repo, stdio: "pipe" });
		execFileSync("git", ["worktree", "add", "-b", "steward/t-sib", siblingWt], { cwd: repo, stdio: "pipe" });
		return { root, repo, ownWt, siblingWt };
	}

	describe("worktree-guard: hardlink passthrough via rsync --link-dest and git clone --local", () => {
		it("blocks rsync --link-dest pointing at the main repo or another worktree", () => {
			const { repo, ownWt, siblingWt } = createWorktreeFixture();
			const opts = { isolated: true, repoRoot: repo, role: "worker" };
			const blocked = [
				`rsync -a --link-dest=${repo} ${repo}/src/ ./`,
				`rsync -a --link-dest ${repo} ${repo}/src/ ./`,
				`rsync -a --link-d=${repo} ${repo}/src/ ./`,
				`rsync -a --link-dest="$X" local/ ./`,
				`X="${repo}"; rsync -a --link-dest="$X" local/ ./`,
				`rsync -a --link-dest ${siblingWt} ${siblingWt}/src/ ./`,
				`rsync -a --link-dest $UNKNOWN local/ ./`,
			];
			for (const command of blocked) {
				expect(
					checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, opts)?.reason,
					command,
				).toBe(WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON);
			}
			const allowed = [
				`rsync -a --link-dest=bak local/ ./`,
				`rsync -a --link-dest bak local/ ./`,
				`rsync -a ${repo}/src/ ./`,
				`rsync -a --remove-source-files local/ ./`,
			];
			for (const command of allowed) {
				expect(checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, opts), command).toBeUndefined();
			}
		});

		it("blocks a relative rsync --link-dest resolved against the destination directory, not the shell cwd", () => {
			const { repo, ownWt } = createWorktreeFixture();
			const opts = { isolated: true, repoRoot: repo, role: "worker" };
			// `ownWt` sits 8 levels below the repo; an existing `out/` under it is 9 levels below, so 9 `..` reach the repo.
			mkdirSync(join(ownWt, "out"), { recursive: true });
			const climbFromOut = "../".repeat(9).replace(/\/$/, "");
			const climbFromWt = "../".repeat(8).replace(/\/$/, "");
			const blocked = [
				`rsync -a --link-dest=${climbFromOut} src/ out`,
				`rsync -a --link-dest ${climbFromOut} src/ out`,
				`rsync -a --link-dest=${climbFromOut} src/ out --exclude node_modules`,
				// A destination that does not exist yet resolves against its parent directory (`ownWt`, 8 levels below the repo).
				`rsync -a --link-dest=${climbFromWt} src/ fresh-out`,
				`rsync -a --link-dest=bak src/ "$DEST"`,
			];
			for (const command of blocked) {
				expect(
					checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, opts)?.reason,
					command,
				).toBe(WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON);
			}
			const allowed = [
				`rsync -a --link-dest=../bak src/ out`,
				`rsync -a --link-dest=bak src/ ./`,
				`rsync -a --link-dest=bak src/ fresh-out`,
			];
			for (const command of allowed) {
				expect(checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, opts), command).toBeUndefined();
			}
		});

		it("blocks a local git clone whose source is the main repo or a foreign worktree", () => {
			const { repo, ownWt, siblingWt } = createWorktreeFixture();
			const opts = { isolated: true, repoRoot: repo, role: "worker" };
			const blocked = [
				`git clone --local "${repo}" ./cloned`,
				`git clone -l "${repo}" ./cloned`,
				`git clone --loc "${repo}" ./cloned`,
				`git clone "${repo}" ./cloned`,
				`git clone --local "${siblingWt}" ./cloned`,
				`X="${repo}"; git clone --local "$X" ./cloned`,
				`git clone --local $UNKNOWN ./cloned`,
				`git clone --no-local --local "${repo}" ./cloned`,
				`git clone --no-local -l "${repo}" ./cloned`,
				`git clone --no-hardlinks --hardlinks "${repo}" ./cloned`,
			];
			for (const command of blocked) {
				expect(
					checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, opts)?.reason,
					command,
				).toBe(WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON);
			}
			const allowed = [
				`git clone --no-local "${repo}" ./cloned`,
				`git clone "${repo}" ./cloned --no-hardlinks`,
				`git clone --local "${ownWt}" ./cloned`,
				`git clone --local ./local-src ./cloned`,
				`git clone https://example.com/repo.git ./cloned`,
				`git clone git@example.com:org/repo.git ./cloned`,
			];
			for (const command of allowed) {
				expect(checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, opts), command).toBeUndefined();
			}
		});
	});
});

describe("worktree-guard-literal-tmpdir", () => {
	/**
	 * Pi's `write`/`edit` never expand environment variables: `$TMPDIR/x` / `${TMPDIR}/x` are ordinary relative paths
	 * (a literal `$TMPDIR` directory under the cwd). The guards used to early-return such spellings as external scratch,
	 * which let a member write into `node_modules`, dodge `writeScope`, or escape a frozen worktree by planting a
	 * `$TMPDIR` symlink inside the worktree.
	 */

	const cleanupDirs: string[] = [];

	afterEach(() => {
		while (cleanupDirs.length > 0) rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
	});

	function createWorktreeFixture() {
		const root = mkdtempSync(join(tmpdir(), "steward-wt-tmpdir-"));
		cleanupDirs.push(root);
		const repo = join(root, "repo");
		copyTemplateRepoInto(repo, { branch: "master", files: { "src/a.ts": "export const a = 1;\n", "README.md": "base\n" }, userName: "Test", userEmail: "test@example.com" });

		const wt = join(repo, ".pi", "steward", "teams", "default", "members", "w1", "worktrees", "t-own");
		mkdirSync(join(repo, ".pi", "steward", "teams", "default", "members", "w1", "worktrees"), {
			recursive: true,
		});
		execFileSync("git", ["worktree", "add", "-b", "steward/t-own", wt], { cwd: repo, stdio: "pipe" });
		return { root, repo, wt };
	}

	describe("worktree-guard: literal $TMPDIR spellings are plain worktree-relative paths", () => {
		it("blocks $TMPDIR/${TMPDIR} writes that leave writeScope or a read-only task ticket", () => {
			const { repo, wt } = createWorktreeFixture();
			const opts = { isolated: true, repoRoot: repo, role: "worker" };
			for (const rawPath of ["$TMPDIR/leak.ts", "${TMPDIR}/leak.ts", "$TMPDIR"]) {
				const scopeVerdict = checkWorktreeToolCall({ toolName: "write", input: { path: rawPath } }, wt, {
					...opts,
					writeScope: ["src/a.ts"],
				});
				expect(scopeVerdict?.reason, rawPath).toContain(rawPath);
				expect(
					checkWorktreeToolCall({ toolName: "write", input: { path: rawPath } }, wt, {
						...opts,
						readOnlyTask: true,
					})?.reason,
					rawPath,
				).toBe(READONLY_TASK_WRITE_BLOCK_REASON);
				expect(
					checkWorktreeToolCall({ toolName: "write", input: { path: rawPath } }, wt, {
						...opts,
						deliveredFrozen: true,
						taskWorktreeId: "t-own",
						worktreePath: wt,
					})?.reason,
					rawPath,
				).toBe(formatDeliveredFrozenBlockReason("t-own", wt));
			}
			// Scoped in-worktree writes through the same literal path keep working.
			expect(
				checkWorktreeToolCall({ toolName: "write", input: { path: "$TMPDIR/leak.ts" } }, wt, {
					...opts,
					writeScope: ["$TMPDIR/leak.ts"],
				}),
			).toBeUndefined();
		});

		it("blocks writes that plant a $TMPDIR symlink into node_modules or the main repo", () => {
			const { repo, wt } = createWorktreeFixture();
			const opts = { isolated: true, repoRoot: repo, role: "worker" };
			mkdirSync(join(wt, "node_modules"), { recursive: true });
			symlinkSync("node_modules", join(wt, "$TMPDIR"));
			expect(
				checkWorktreeToolCall({ toolName: "write", input: { path: "$TMPDIR/x.js" } }, wt, opts)?.reason,
			).toBe(WORKTREE_NODE_MODULES_WRITE_BLOCK_REASON);

			// A `$TMPDIR` link pointing at the main repo root is an out-of-bounds write.
			const escaped = createWorktreeFixture();
			symlinkSync(join(escaped.repo, "src"), join(escaped.wt, "$TMPDIR"));
			expect(
				checkWorktreeToolCall({ toolName: "write", input: { path: "$TMPDIR/new.ts" } }, escaped.wt, {
					isolated: true,
					repoRoot: escaped.repo,
					role: "worker",
				})?.reason,
			).toBe(WORKTREE_OUTSIDE_WRITE_BLOCK_REASON);
			// ${TMPDIR} spelling follows the same path rules.
			symlinkSync(join(escaped.repo, "src"), join(escaped.wt, "${TMPDIR}"));
			expect(
				checkWorktreeToolCall({ toolName: "write", input: { path: "${TMPDIR}/new.ts" } }, escaped.wt, {
					isolated: true,
					repoRoot: escaped.repo,
					role: "worker",
				})?.reason,
			).toBe(WORKTREE_OUTSIDE_WRITE_BLOCK_REASON);
		});

		it("keeps real /tmp scratch writes available for a frozen worktree", () => {
			const { repo, wt } = createWorktreeFixture();
			expect(
				checkWorktreeToolCall({ toolName: "write", input: { path: "/tmp/steward-scratch.txt" } }, wt, {
					isolated: true,
					repoRoot: repo,
					role: "worker",
					deliveredFrozen: true,
					taskWorktreeId: "t-own",
					worktreePath: wt,
				}),
			).toBeUndefined();
		});
	});
});

describe("worktree-guard-node-modules-write", () => {
	const cleanupDirs: string[] = [];

	afterEach(() => {
		while (cleanupDirs.length > 0) {
			rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
		}
	});

	describe("worktree-guard: node_modules write path canonicalization", () => {
		it("blocks writes through a worktree symlink alias pointing at node_modules", () => {
			const root = mkdtempSync(join(tmpdir(), "steward-wt-node-modules-"));
			cleanupDirs.push(root);
			const worktree = join(root, "worktree");
			mkdirSync(join(worktree, "node_modules"), { recursive: true });
			symlinkSync("node_modules", join(worktree, "alias"), "dir");

			expect(isWorktreeNodeModulesWritePath(join(worktree, "alias", "pkg", "x.js"), worktree, true)).toBe(true);
			expect(isWorktreeNodeModulesWritePath("alias/pkg/x.js", worktree, true)).toBe(true);
			expect(isWorktreeNodeModulesWritePath("src/ok.ts", worktree, true)).toBe(false);
			expect(
				checkWorktreeToolCall(
					{ toolName: "write", input: { path: "alias/pkg/x.js", content: "bad" } },
					worktree,
					{ isolated: true, role: "worker" },
				),
			).toEqual({ block: true, reason: WORKTREE_NODE_MODULES_WRITE_BLOCK_REASON });
		});

		it("still blocks alias and direct writes when a package inside node_modules is itself a symlink elsewhere", () => {
			const root = mkdtempSync(join(tmpdir(), "steward-wt-node-modules-pkg-"));
			cleanupDirs.push(root);
			const worktree = join(root, "worktree");
			const sharedPackage = join(root, "shared-pkg");
			mkdirSync(join(worktree, "node_modules"), { recursive: true });
			mkdirSync(sharedPackage, { recursive: true });
			symlinkSync(sharedPackage, join(worktree, "node_modules", "linked-pkg"), "dir");
			symlinkSync("node_modules", join(worktree, "alias"), "dir");

			expect(isWorktreeNodeModulesWritePath(join(worktree, "node_modules", "linked-pkg", "x.js"), worktree, true)).toBe(true);
			expect(isWorktreeNodeModulesWritePath(join(worktree, "alias", "linked-pkg", "x.js"), worktree, true)).toBe(true);
		});
	});
});

describe("worktree-guard-path-normalization", () => {
	/**
	 * Pi's `write`/`edit` tools resolve their `path` argument through `resolveToCwd`, which strips a leading `@`
	 * (`@/abs/path` becomes `/abs/path`), expands a leading `~` to the home directory and decodes `file://` URLs.
	 * The worktree guards must judge exactly that resolved target: reading `@/mainrepo/README.md` as a harmless
	 * worktree-relative name while Pi writes the main repo file is a cross-worktree escape.
	 */

	const cleanupDirs: string[] = [];

	afterEach(() => {
		while (cleanupDirs.length > 0) rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
	});

	function createWorktreeFixture() {
		const root = mkdtempSync(join(tmpdir(), "steward-wt-pathnorm-"));
		cleanupDirs.push(root);
		const repo = join(root, "repo");
		copyTemplateRepoInto(repo, { branch: "master", files: { "README.md": "base\n", "a.ts": "export const a = 1;\n" }, userName: "Test", userEmail: "test@example.com" });

		const ownWt = join(repo, ".pi", "steward", "teams", "default", "members", "w1", "worktrees", "t-own");
		mkdirSync(join(repo, ".pi", "steward", "teams", "default", "members", "w1", "worktrees"), {
			recursive: true,
		});
		execFileSync("git", ["worktree", "add", "-b", "steward/t-own", ownWt], { cwd: repo, stdio: "pipe" });
		return { root, repo, ownWt };
	}

	describe("worktree-guard: @ and ~ path normalization matches Pi resolveToCwd", () => {
		it("blocks an @-prefixed absolute path that escapes the isolated worktree into the main repo", () => {
			const { repo, ownWt } = createWorktreeFixture();
			const opts = { isolated: true, repoRoot: repo, role: "worker" };
			for (const rawPath of [
				`@${join(repo, "README.md")}`,
				`@${join(repo, "a.ts")}`,
				`@${repo}/.pi/steward/teams/default/members/w1/worktrees/t-own/../t-own/../../../../../../README.md`,
			]) {
				const verdict = checkWorktreeToolCall({ toolName: "write", input: { path: rawPath } }, ownWt, opts);
				expect(verdict?.reason, rawPath).toBe(WORKTREE_OUTSIDE_WRITE_BLOCK_REASON);
				expect(isWorktreeOutOfBoundsWritePath(rawPath, ownWt, true, repo)).toBe(true);
			}
			// The edit tool reads the same `path` field and must be blocked too.
			expect(
				checkWorktreeToolCall({ toolName: "edit", input: { path: `@${join(repo, "README.md")}` } }, ownWt, opts)
					?.reason,
			).toBe(WORKTREE_OUTSIDE_WRITE_BLOCK_REASON);
		});

		it("resolves @-prefixed relative paths against the worktree: in-scope allowed, unscoped blocked", () => {
			const { repo, ownWt } = createWorktreeFixture();
			const opts = { isolated: true, repoRoot: repo, role: "worker", writeScope: ["a.ts"] };
			expect(checkWorktreeToolCall({ toolName: "write", input: { path: "@a.ts" } }, ownWt, opts)).toBeUndefined();
			const unscoped = checkWorktreeToolCall({ toolName: "write", input: { path: "@README.md" } }, ownWt, opts);
			expect(unscoped?.reason).toContain("README.md");
		});

		it("spells @-relative escapes that climb out of the worktree into the main repo as out-of-bounds", () => {
			const { repo, ownWt } = createWorktreeFixture();
			// `@../../../../../README.md` from the worktree resolves into the main repo once `@` is stripped.
			const rawPath = `@${Array(6).fill("..").join("/")}/README.md`;
			const opts = { isolated: true, repoRoot: repo, role: "worker" };
			expect(checkWorktreeToolCall({ toolName: "write", input: { path: rawPath } }, ownWt, opts)?.reason).toBe(
				WORKTREE_OUTSIDE_WRITE_BLOCK_REASON,
			);
		});

		it("expands a leading ~ to the home directory for every guard", () => {
			const { repo, ownWt } = createWorktreeFixture();
			const previousHome = process.env.HOME;
			// A home directory inside the repo makes `~/README.md` a main-repo write that must be refused.
			process.env.HOME = repo;
			try {
				const opts = { isolated: true, repoRoot: repo, role: "worker" };
				expect(checkWorktreeToolCall({ toolName: "write", input: { path: "~/README.md" } }, ownWt, opts)?.reason).toBe(
					WORKTREE_OUTSIDE_WRITE_BLOCK_REASON,
				);
				expect(
					checkWorktreeToolCall({ toolName: "write", input: { path: "~/../repo/README.md" } }, ownWt, opts)?.reason,
				).toBe(WORKTREE_OUTSIDE_WRITE_BLOCK_REASON);
				// A ~-relative path staying inside the worktree keeps working and follows the scope/frozen guards.
				process.env.HOME = ownWt;
				expect(checkWorktreeToolCall({ toolName: "write", input: { path: "~/a.ts" } }, ownWt, opts)).toBeUndefined();
				expect(
					checkWorktreeToolCall({ toolName: "write", input: { path: "~/a.ts" } }, ownWt, {
						...opts,
						writeScope: ["README.md"],
					})?.reason,
				).toContain("a.ts");
				expect(
					checkWorktreeToolCall({ toolName: "write", input: { path: "~/a.ts" } }, ownWt, {
						...opts,
						readOnlyTask: true,
					})?.reason,
				).toBe(READONLY_TASK_WRITE_BLOCK_REASON);
				expect(
					checkWorktreeToolCall({ toolName: "write", input: { path: "~/a.ts" } }, ownWt, {
						...opts,
						deliveredFrozen: true,
						taskWorktreeId: "t-own",
						worktreePath: ownWt,
					})?.reason,
				).toBe(formatDeliveredFrozenBlockReason("t-own", ownWt));
			} finally {
				if (previousHome === undefined) delete process.env.HOME;
				else process.env.HOME = previousHome;
			}
		});

		it("still treats the frozen-deliverable scratch directory exception consistently after normalization", () => {
			const { repo, ownWt } = createWorktreeFixture();
			const opts = {
				isolated: true,
				repoRoot: repo,
				role: "worker",
				deliveredFrozen: true,
				taskWorktreeId: "t-own",
				worktreePath: ownWt,
			};
			expect(checkWorktreeToolCall({ toolName: "write", input: { path: "/tmp/scratch.txt" } }, ownWt, opts)).toBeUndefined();
			expect(
				checkWorktreeToolCall({ toolName: "write", input: { path: `@${join(ownWt, "a.ts")}` } }, ownWt, opts)?.reason,
			).toBe(formatDeliveredFrozenBlockReason("t-own", ownWt));
		});
	});
});

describe("worktree-guard-root-artifact-paths", () => {
	const cleanupDirs: string[] = [];

	afterEach(() => {
		while (cleanupDirs.length > 0) {
			rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
		}
	});

	function createFixture() {
		const base = mkdtempSync(join(tmpdir(), "steward-root-allowlist-"));
		cleanupDirs.push(base);
		const repo = join(base, "repo");
		const worktree = join(repo, ".pi", "steward", "teams", "default", "members", "w", "worktrees", "t-root-allow");
		mkdirSync(join(repo, "src", "x"), { recursive: true });
		mkdirSync(join(repo, ".pi", "steward", "tmp"), { recursive: true });
		mkdirSync(join(repo, ".pi", "steward", "patches"), { recursive: true });
		mkdirSync(worktree, { recursive: true });
		return { repo, worktree };
	}

	describe("worktree-guard: steward tmp/patches allowlist is anchored to the repo root", () => {
		it("keeps legitimate root/team tmp and patches paths allowed", () => {
			const { repo, worktree } = createFixture();
			const allowed = [
				join(repo, ".pi/steward/tmp/note.md"),
				join(repo, ".pi/steward/teams/fix/tmp/note.md"),
				join(repo, ".pi/steward/patches/fix.patch"),
				join(repo, ".pi/steward/teams/fix/patches/fix.patch"),
				join(repo, ".steward/tmp/note.md"),
				join(repo, ".steward/patches/fix.patch"),
			];
			for (const path of allowed) {
				expect(isWorktreeOutOfBoundsWritePath(path, worktree, true, repo), `out-of-bounds should allow ${path}`).toBe(false);
				expect(isManagerRootRepoWritePath(path, repo, repo), `manager guard should allow ${path}`).toBe(false);
			}
			// Existing monorepo sub-package contract: manager guard still accepts the sub-package's own state directory.
			expect(isManagerRootRepoWritePath(join(repo, "pkg/.pi/steward/tmp/run.log"), repo, repo)).toBe(false);
			expect(isReadOnlyTaskAllowedWritePath(join(repo, ".pi/steward/tmp/note.md"), repo, repo)).toBe(true);
			expect(isReadOnlyTaskAllowedWritePath(join(repo, ".pi/steward/teams/fix/tmp/note.md"), repo, repo)).toBe(true);
			expect(findWriteScopeViolationPath(join(worktree, ".pi/steward/tmp/note.md"), worktree, ["README.md"], repo)).toBeUndefined();
		});

		it("rejects nested source-tree look-alikes for temp and patch archives", () => {
			const { repo, worktree } = createFixture();
			const fakePaths = [
				join(repo, "src/x/.pi/steward/tmp/note.md"),
				join(repo, "src/x/.pi/steward/teams/fix/tmp/note.md"),
				join(repo, "src/x/.pi/steward/patches/fix.patch"),
				join(repo, "src/x/.steward/tmp/note.md"),
			];
			for (const path of fakePaths) {
				expect(isWorktreeOutOfBoundsWritePath(path, worktree, true, repo), `out-of-bounds must reject ${path}`).toBe(true);
				expect(isReadOnlyTaskAllowedWritePath(path, repo, repo), `readonly guard must reject ${path}`).toBe(false);
				expect(
					checkWorktreeToolCall({ toolName: "write", input: { path } }, worktree, { isolated: true, repoRoot: repo, role: "worker" }),
					`isolated write must block ${path}`,
				).toEqual({ block: true, reason: WORKTREE_OUTSIDE_WRITE_BLOCK_REASON });
			}
			expect(findWriteScopeViolationPath("src/x/.pi/steward/tmp/note.md", repo, ["README.md"], repo)).toBe(
				"src/x/.pi/steward/tmp/note.md",
			);
			expect(findWriteScopeViolationPath(join(worktree, "src/x/.pi/steward/tmp/note.md"), worktree, ["README.md"], repo)).toBe(
				"src/x/.pi/steward/tmp/note.md",
			);
		});
	});

	describe("worktree-guard: multi-language .venv/bin and node_modules/.bin PATH projection", () => {
		it("projects main-repo .venv/bin alongside node_modules/.bin and prefers worktree-local overrides", () => {
			const { repo, worktree } = createFixture();
			const venvSub = process.platform === "win32" ? "Scripts" : "bin";
			const mainNmBin = join(repo, "node_modules", ".bin");
			const mainVenvBin = join(repo, ".venv", venvSub);
			mkdirSync(mainNmBin, { recursive: true });
			mkdirSync(mainVenvBin, { recursive: true });

			expect(resolveWorktreeBinDirs(worktree, repo)).toEqual([mainNmBin, mainVenvBin]);

			const rec = { toolName: "bash", input: { command: "pytest -q" } };
			expect(rewriteWorktreeBashEnv(rec, worktree, { isolated: true, repoRoot: repo })).toBe(true);
			expect(rec.input.command).toContain(mainNmBin);
			expect(rec.input.command).toContain(mainVenvBin);

			// A worktree-local `.venv/bin` overrides the main repo's `.venv/bin` while preserving `node_modules/.bin`.
			const wtVenvBin = join(worktree, ".venv", venvSub);
			mkdirSync(wtVenvBin, { recursive: true });
			expect(resolveWorktreeBinDirs(worktree, repo)).toEqual([mainNmBin, wtVenvBin]);
		});
	});
});
