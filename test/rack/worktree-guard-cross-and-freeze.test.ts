import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	checkWorktreeToolCall,
	containsCrossWorktreeWriteCommand,
	containsIsolatedGitCommitCommand,
	formatDeliveredFrozenBlockReason,
	WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON,
	WORKTREE_DELIVERED_FROZEN_BLOCK_REASON,
	WORKTREE_RAW_GIT_WORKTREE_BLOCK_REASON,
	WORKTREE_SANDBOX_GIT_COMMIT_BLOCK_REASON,
	worktreeTaskIdFromCwd,
} from "../../src/rack/worktree-guard.ts";
import { copyTemplateRepoInto } from "../helpers/fixture.ts";

const cleanupDirs: string[] = [];

afterEach(() => {
	while (cleanupDirs.length > 0) {
		const dir = cleanupDirs.pop()!;
		rmSync(dir, { recursive: true, force: true });
	}
});

function createWorktreeFixture() {
	const root = mkdtempSync(join(tmpdir(), "ordon-wt-guard-"));
	cleanupDirs.push(root);
	const repo = join(root, "repo");
	copyTemplateRepoInto(repo, { branch: "master", files: { "README.md": "base\n" }, userName: "Test", userEmail: "test@example.com" });

	const ordonBase = join(repo, ".pi", "ordon", "teams", "default");
	const ownWt = join(ordonBase, "members", "w1", "worktrees", "t-own");
	const siblingWt = join(ordonBase, "members", "w2", "worktrees", "t-sib");
	const deptWt = join(ordonBase, "departments", "dept-u-abc123", "worktree");
	mkdirSync(join(ordonBase, "members", "w1", "worktrees"), { recursive: true });
	mkdirSync(join(ordonBase, "members", "w2", "worktrees"), { recursive: true });
	mkdirSync(join(ordonBase, "departments", "dept-u-abc123"), { recursive: true });
	execFileSync("git", ["worktree", "add", "-b", "ordon/t-own", ownWt], { cwd: repo, stdio: "pipe" });
	execFileSync("git", ["worktree", "add", "-b", "ordon/t-sib", siblingWt], { cwd: repo, stdio: "pipe" });
	execFileSync("git", ["worktree", "add", "-b", "ordon/dept-u-abc123", deptWt], { cwd: repo, stdio: "pipe" });

	return { root, repo, ownWt, siblingWt, deptWt };
}

describe("worktree-guard: cross-worktree bash mutation protection", () => {
	it("blocks mutating git and file commands aimed at department worktrees, sibling worktrees, or main repo", () => {
		const { repo, ownWt, siblingWt, deptWt } = createWorktreeFixture();
		const blockedCommands = [
			`git -C "${deptWt}" merge --no-ff HEAD`,
			`git -C "${deptWt}" reset --hard HEAD~1`,
			`cd "${deptWt}" && git reset --hard HEAD`,
			`cd "${deptWt}" && git checkout -- README.md`,
			`cd "${deptWt}" && rm -f README.md`,
			`git --work-tree="${deptWt}" checkout -- README.md`,
			`GIT_WORK_TREE="${deptWt}" git reset --hard`,
			`git -C "${repo}" commit --allow-empty -m hijack`,
			`git -C "${siblingWt}" reset --hard HEAD`,
			`git worktree remove "${deptWt}"`,
			`git worktree prune`,
			`flock /tmp/l git -C "${repo}" reset --hard`,
			`setsid git -C "${repo}" reset --hard`,
			`script -qc 'git -C "${repo}" reset --hard' /dev/null`,
			`taskset -c 0 git -C "${repo}" reset --hard`,
			`flock /tmp/l touch "${repo}/src/index.ts"`,
			`script -qc 'touch "${repo}/src/index.ts"' /dev/null`,
			`flock /tmp/l git worktree prune`,
			`setsid git worktree prune`,
			`rm -f "${deptWt}/README.md"`,
			`cp README.md "${repo}/README.md"`,
			`mv README.md "${siblingWt}/README.md"`,
			`cp -t"${deptWt}" README.md`,
			`cp -t="${deptWt}" README.md`,
			`cp -vt "${deptWt}" README.md`,
			`cp -rt "${repo}/src" README.md`,
			`cp -vrt"${deptWt}" README.md`,
			`cp -S .bak -vt "${deptWt}" README.md`,
			`mv -t"${deptWt}" README.md`,
			`install -t"${deptWt}" README.md`,
			`install -vt "${deptWt}" README.md`,
			`install -m 0644 -vt "${deptWt}" README.md`,
			`ln -t"${deptWt}" -s README.md`,
			`ln -sft "${deptWt}" README.md`,
			`cp --target-dir="${deptWt}" README.md`,
			`mv --target-dir="${deptWt}" README.md`,
			`install --target-dir="${deptWt}" README.md`,
			`ln --target-dir="${deptWt}" -s README.md`,
			`patch -d"${deptWt}" -p1`,
			`patch -d="${deptWt}" -p1`,
			`patch -Nd "${deptWt}"`,
			`patch -Np 1 -d "${deptWt}"`,
			`patch --dir="${deptWt}" -p1`,
			`sed -i 's/base/hack/' "${deptWt}/README.md"`,
			`sed --in-pl 's/base/hack/' "${deptWt}/README.md"`,
			`sed --in-p 's/base/hack/' "${repo}/README.md"`,
			`sed --in 's/base/hack/' "${repo}/README.md"`,
			`sed --i 's/base/hack/' "${repo}/README.md"`,
			`sed --in-pl=.bak 's/base/hack/' "${deptWt}/README.md"`,
			`sed -Ei 's/base/hack/' "${deptWt}/README.md"`,
			`sed -ni 's/base/hack/p' "${deptWt}/README.md"`,
			`sed -ri 's/base/hack/' "${deptWt}/README.md"`,
			`sed 's/base/hack/' -i "${deptWt}/README.md"`,
			`perl -pi -e 's/base/hack/' "${deptWt}/README.md"`,
			`perl -pie 's/base/hack/' "${deptWt}/README.md"`,
			`perl -Mstrict -pi -e 's/base/hack/' "${deptWt}/README.md"`,
			`cd "${repo}" && sed -ni 's/base/hack/p' README.md`,
			`cd "${repo}" && sed --in-pl 's/base/hack/' README.md`,
			`git -c alias.bb='!git -C "${repo}" reset --hard' bb`,
			`git -c alias.bb='!touch "${repo}/src/index.ts"' bb`,
			`git -c alias.bb='!git -C "${deptWt}" checkout -- README.md' bb`,
			`git -C "${repo}" -c alias.bb='!touch src/index.ts' bb`,
			`git -c alias.a='bb' -c alias.bb='!touch "${repo}/src/index.ts"' a`,
			`tar -C "${repo}" -xf /tmp/a.tar`,
			`tar -C"${repo}" -xf /tmp/a.tar`,
			`tar --directory "${repo}" -xf /tmp/a.tar`,
			`tar --directory="${repo}" -xf /tmp/a.tar`,
			`tar --dir "${deptWt}" -xf /tmp/a.tar`,
			`tar -C "${deptWt}" -cf /tmp/out.tar .`,
			`tar xCf "${repo}/src" evil.tar`,
			`tar cCf "${deptWt}" out.tar`,
			`cd "${repo}" && tar xf evil.tar`,
			`unzip -d "${repo}/foo" /tmp/a.zip`,
			`unzip -d"${repo}/foo" /tmp/a.zip`,
			`unzip -d="${repo}/foo" /tmp/a.zip`,
			`dd if=/dev/zero of="${repo}/src/index.ts"`,
			`awk -i inplace '{print}' "${repo}/README.md"`,
			`awk -iinplace '{print}' "${repo}/README.md"`,
			`gawk --include inplace '{print}' "${deptWt}/README.md"`,
			`gawk --include=inplace '{print}' "${deptWt}/README.md"`,
			`gawk --include othermod '{print}' "${deptWt}/README.md"`,
			`gawk --inc othermod '{print}' "${deptWt}/README.md"`,
			`gawk --inc inplace '{print}' "${repo}/README.md"`,
			`gawk --incl inplace '{print}' "${deptWt}/README.md"`,
			`gawk --inc=inplace '{print}' "${repo}/README.md"`,
			`gawk --i inplace '{print}' "${repo}/README.md"`,
			`gawk --in inplace '{print}' "${repo}/README.md"`,
			`gawk --i=inplace '{print}' "${repo}/README.md"`,
			`gawk --in=inplace '{print}' "${repo}/README.md"`,
			`cd "${deptWt}" && awk -i inplace '{print}' README.md`,
			`patch -d "${deptWt}" -p1`,
			`echo hack > "${deptWt}/README.md"`,
			`echo hack>"${repo}/README.md"`,
			`cd "${deptWt}" && echo hack > stray.txt`,
		];
		for (const command of blockedCommands) {
			expect(
				containsCrossWorktreeWriteCommand(command, ownWt, repo),
				`expected cross-worktree command to be flagged: ${command}`,
			).toBe(true);
			const res = checkWorktreeToolCall(
				{ toolName: "bash", input: { command } },
				ownWt,
				{ isolated: true, repoRoot: repo, role: "worker" },
			);
			expect(res, `expected checkWorktreeToolCall to block: ${command}`).toEqual({
				block: true,
				reason: WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON,
			});
		}
	});

	it("allows read-only cross-worktree inspection, own-worktree edits, and scratch paths", () => {
		const { root, repo, ownWt, deptWt } = createWorktreeFixture();
		const outsideScratch = join(root, "scratch-out.txt");
		const allowedCommands = [
			`git -C "${deptWt}" status`,
			`git -C "${deptWt}" log -n 5 --oneline`,
			`git -C "${deptWt}" diff HEAD~1`,
			`git -C "${deptWt}" show HEAD`,
			`git -C "${deptWt}" branch --list`,
			`git -C "${deptWt}" rev-parse HEAD`,
			`git worktree list`,
			`cd "${deptWt}" && git status`,
			`cd "${deptWt}" && rg base README.md`,
			`cat "${deptWt}/README.md"`,
			`rg '>' "${repo}/README.md"`,
			`git merge --no-ff ordon/t-sib`,
			`git reset --hard HEAD`,
			`git commit --allow-empty -m local-ok`,
			`echo ok > ./local.txt`,
			`flock /tmp/l git -C "${ownWt}" reset --hard`,
			`setsid touch "${ownWt}/local.txt"`,
			`script -qc 'touch "${ownWt}/local.txt"' /dev/null`,
			`taskset -c 0 git status`,
			`script -qc 'git status' /dev/null`,
			`flock /tmp/l git worktree list`,
			`sed -i 's/base/local/' README.md`,
			`cp -t"${ownWt}" README.md`,
			`cp -vt "${ownWt}" README.md`,
			`cp -rt "${ownWt}/src" README.md`,
			`cp -S .bak -vt "${ownWt}" README.md`,
			`cp -S -vt "${deptWt}" README.md`,
			`mv --target-dir="${ownWt}" README.md`,
			`install -t"${ownWt}" README.md`,
			`install -vt "${ownWt}" README.md`,
			`install -m 0644 -vt "${ownWt}" README.md`,
			`ln -t"${ownWt}" -s README.md`,
			`ln -sft "${ownWt}" README.md`,
			`patch -d"${ownWt}" -p1`,
			`patch -Nd "${ownWt}"`,
			`patch -B -Nd "${deptWt}"`,
			`cp -T "${deptWt}/README.md" README.md`,
			`perl -pi -e 's/base/local/' README.md`,
			`sed -n '1p' "${deptWt}/README.md"`,
			`sed -e 's/i/j/' "${deptWt}/README.md"`,
			`sed --expression='s/base/hack/' "${deptWt}/README.md"`,
			`sed --expression 's/base/hack/' "${deptWt}/README.md"`,
			`perl -ne 'print' "${deptWt}/README.md"`,
			`perl -e 'print "i"' "${deptWt}/README.md"`,
			`cd "${repo}" && sed -n '1p' README.md`,
			`cd "${repo}" && sed -e 's/i/j/' README.md`,
			`git -c alias.st='!git status' st`,
			`git -c alias.bb='!git -C "${ownWt}" status' bb`,
			`git -c alias.bb='!git status' bb`,
			`git -c alias.bb='!git -C "${deptWt}" status' bb`,
			`tar -C "${repo}" -tf /tmp/a.tar`,
			`tar -C "${deptWt}" --list -f /tmp/a.tar`,
			`tar -C "${ownWt}" -xf /tmp/a.tar`,
			`tar tCf "${repo}" evil.tar`,
			`tar tf /tmp/a.tar`,
			`tar xCf "${ownWt}" evil.tar`,
			`cd "${repo}" && tar tCf "${deptWt}" evil.tar`,
			`unzip -l "${deptWt}/a.zip"`,
			`unzip -l -d "${repo}/foo" /tmp/a.zip`,
			`unzip -d "${ownWt}/foo" /tmp/a.zip`,
			`dd if=/dev/zero of="${ownWt}/out.bin"`,
			`awk -i inplace '{print}' "${ownWt}/README.md"`,
			`awk -v x="${repo}/foo" '{print}' "${ownWt}/README.md"`,
			`awk '{print}' "${deptWt}/README.md"`,
			`cd "${repo}" && tar -tf /tmp/a.tar`,
			`cd "${repo}" && unzip -l /tmp/a.zip`,
			`echo note > "${repo}/.pi/ordon/tmp/note.md"`,
			`echo scratch > "${outsideScratch}"`,
		];
		for (const command of allowedCommands) {
			expect(
				containsCrossWorktreeWriteCommand(command, ownWt, repo),
				`expected command to be allowed: ${command}`,
			).toBe(false);
			const res = checkWorktreeToolCall(
				{ toolName: "bash", input: { command } },
				ownWt,
				{ isolated: true, repoRoot: repo, role: "worker" },
			);
			expect(res, `expected checkWorktreeToolCall to pass: ${command}`).toBeUndefined();
		}
	});

	it("resolves configured repository aliases before checking foreign targets", () => {
		const { repo, ownWt } = createWorktreeFixture();
		execFileSync("git", ["-C", repo, "config", "alias.bb", `!git -C "${repo}" reset --hard`], { stdio: "pipe" });
		execFileSync("git", ["-C", repo, "config", "alias.st", "!git status"], { stdio: "pipe" });
		expect(containsCrossWorktreeWriteCommand("git bb", ownWt, repo)).toBe(true);
		expect(containsCrossWorktreeWriteCommand("git st", ownWt, repo)).toBe(false);
	});

	it("blocks raw git worktree mutations wrapped in unknown launchers outside isolation", () => {
		const { repo, ownWt } = createWorktreeFixture();
		for (const command of [
			`flock /tmp/l git worktree prune`,
			`setsid git worktree prune`,
			`script -qc 'git worktree prune' /dev/null`,
			`taskset -c 0 git worktree prune`,
		]) {
			const res = checkWorktreeToolCall(
				{ toolName: "bash", input: { command } },
				ownWt,
				{ isolated: false, repoRoot: repo, role: "worker" },
			);
			expect(res, `expected non-isolated raw git worktree mutation to block: ${command}`).toEqual({
				block: true,
				reason: WORKTREE_RAW_GIT_WORKTREE_BLOCK_REASON,
			});
		}
		for (const command of [
			`flock /tmp/l git worktree list`,
			`flock /tmp/l git -C "${ownWt}" reset --hard`,
			`script -qc 'git status' /dev/null`,
		]) {
			expect(
				checkWorktreeToolCall(
					{ toolName: "bash", input: { command } },
					ownWt,
					{ isolated: false, repoRoot: repo, role: "worker" },
				),
				`expected non-isolated safe command to pass: ${command}`,
			).toBeUndefined();
		}
	});

	it("allows quoted heredoc probe scripts mentioning guarded commands while blocking foreign redirects and unquoted substitutions", () => {
		const { repo, ownWt } = createWorktreeFixture();
		const allowedHeredoc = [
			`cat > "${repo}/.pi/ordon/tmp/probe.ts" <<'EOF'`,
			`// test fixture strings that look like shell commands`,
			`const cmds = [`,
			`  "ln -s ${repo}/node_modules node_modules",`,
			`  "git worktree add /tmp/x",`,
			`  "pnpm install",`,
			`  "rm -rf ${repo}/README.md",`,
			`];`,
			`EOF`,
		].join("\n");
		expect(
			checkWorktreeToolCall(
				{ toolName: "bash", input: { command: allowedHeredoc } },
				ownWt,
				{ isolated: true, repoRoot: repo, role: "worker" },
			),
		).toBeUndefined();

		// Redirecting the heredoc itself to a foreign repository file stays blocked.
		const foreignRedirect = `cat > "${repo}/evil.ts" <<'EOF'\nconsole.log("hi");\nEOF`;
		expect(
			checkWorktreeToolCall(
				{ toolName: "bash", input: { command: foreignRedirect } },
				ownWt,
				{ isolated: true, repoRoot: repo, role: "worker" },
			)?.block,
		).toBe(true);

		// Unquoted heredoc command substitution targeting a foreign path stays blocked.
		const unquotedSub = `cat > local.txt <<EOF\n$(rm -f "${repo}/README.md")\nEOF`;
		expect(
			checkWorktreeToolCall(
				{ toolName: "bash", input: { command: unquotedSub } },
				ownWt,
				{ isolated: true, repoRoot: repo, role: "worker" },
			)?.block,
		).toBe(true);

		// Shell reading its script from a heredoc still fails closed.
		const stdinShell = `bash <<'EOF'\nrm -f "${repo}/README.md"\nEOF`;
		expect(
			checkWorktreeToolCall(
				{ toolName: "bash", input: { command: stdinShell } },
				ownWt,
				{ isolated: true, repoRoot: repo, role: "worker" },
			)?.block,
		).toBe(true);
	});
});

describe("worktree-guard: post-deliver task worktree freeze", () => {
	it("extracts taskId only for isolated task worktrees (never department worktrees or main repo)", () => {
		const { repo, ownWt, deptWt } = createWorktreeFixture();
		expect(worktreeTaskIdFromCwd(ownWt)).toBe("t-own");
		expect(worktreeTaskIdFromCwd(join(repo, ".pi", "ordon", "worktrees", "t-legacy"))).toBe("t-legacy");
		expect(worktreeTaskIdFromCwd(deptWt)).toBeUndefined();
		expect(worktreeTaskIdFromCwd(repo)).toBeUndefined();
	});

	it("blocks writes and mutating shell commands while deliveredFrozen is true, and restores writes once unfrozen", () => {
		const { repo, ownWt } = createWorktreeFixture();
		const ownFrozenReason = formatDeliveredFrozenBlockReason("t-own", ownWt);
		expect(ownFrozenReason).toContain("taskId=t-own");
		expect(ownFrozenReason).toContain(`worktree=${ownWt}`);
		expect(ownFrozenReason).not.toContain("t-sib");

		// Frozen: write/edit inside own worktree and mutating git/shell commands are blocked.
		const frozenOptions = {
			isolated: true,
			repoRoot: repo,
			role: "worker",
			deliveredFrozen: true,
			taskWorktreeId: "t-own",
			worktreePath: ownWt,
		};
		expect(
			checkWorktreeToolCall(
				{ toolName: "write", input: { path: "README.md" } },
				ownWt,
				frozenOptions,
			),
		).toEqual({ block: true, reason: ownFrozenReason });

		expect(
			checkWorktreeToolCall(
				{ toolName: "edit", input: { path: join(ownWt, "README.md") } },
				ownWt,
				frozenOptions,
			),
		).toEqual({ block: true, reason: ownFrozenReason });

		// Direct guard callers without a session task identity keep the legacy reason (backward-compatible with existing tests).
		expect(
			checkWorktreeToolCall(
				{ toolName: "write", input: { path: "README.md" } },
				ownWt,
				{ isolated: true, repoRoot: repo, role: "worker", deliveredFrozen: true },
			),
		).toEqual({ block: true, reason: WORKTREE_DELIVERED_FROZEN_BLOCK_REASON });

		for (const command of [
			"git merge d882bdd1",
			"git reset --hard HEAD~1",
			"git commit --allow-empty -m post-deliver",
			"git checkout -b extra",
			"echo stray > README.md",
		]) {
			expect(
				checkWorktreeToolCall(
					{ toolName: "bash", input: { command } },
					ownWt,
					frozenOptions,
				),
				`expected frozen bash command to be blocked: ${command}`,
			).toEqual({ block: true, reason: ownFrozenReason });
		}

		// Frozen: read-only inspection and `.pi/ordon/tmp/` scratch notes stay allowed.
		for (const command of ["git status", "git diff", "git log -n 3", "cat README.md", "rg base"]) {
			expect(
				checkWorktreeToolCall(
					{ toolName: "bash", input: { command } },
					ownWt,
					{ isolated: true, repoRoot: repo, role: "worker", deliveredFrozen: true },
				),
				`expected frozen read-only command to pass: ${command}`,
			).toBeUndefined();
		}
		expect(
			checkWorktreeToolCall(
				{ toolName: "write", input: { path: join(repo, ".pi", "ordon", "tmp", "review-note.md") } },
				ownWt,
				{ isolated: true, repoRoot: repo, role: "worker", deliveredFrozen: true },
			),
		).toBeUndefined();

		// Unfrozen (after rework_task flips the task back to active): writes and git mutations work again.
		expect(
			checkWorktreeToolCall(
				{ toolName: "write", input: { path: "README.md" } },
				ownWt,
				{ isolated: true, repoRoot: repo, role: "worker", deliveredFrozen: false },
			),
		).toBeUndefined();
		expect(
			checkWorktreeToolCall(
				{ toolName: "bash", input: { command: "git commit --allow-empty -m rework" } },
				ownWt,
				{ isolated: true, repoRoot: repo, role: "worker", deliveredFrozen: false },
			),
		).toBeUndefined();
	});

	it("names the current session taskId and worktree path in frozen refusals without confusing sibling worktrees", () => {
		const { repo, ownWt, siblingWt } = createWorktreeFixture();
		const reason = formatDeliveredFrozenBlockReason("t-own", ownWt);
		expect(reason).toContain(WORKTREE_DELIVERED_FROZEN_BLOCK_REASON);
		expect(reason).toContain("taskId=t-own");
		expect(reason).toContain(`worktree=${ownWt}`);
		expect(reason).not.toContain("t-sib");
		expect(reason).not.toContain(siblingWt);

		const explicit = checkWorktreeToolCall(
			{ toolName: "write", input: { path: join(siblingWt, "README.md") } },
			ownWt,
			{
				isolated: true,
				repoRoot: repo,
				role: "worker",
				deliveredFrozen: true,
				taskWorktreeId: "t-own",
				worktreePath: ownWt,
			},
		);
		expect(explicit?.block).toBe(true);
		expect(explicit?.reason).toContain("taskId=t-own");
		expect(explicit?.reason).toContain(`worktree=${ownWt}`);
	});

	it("handles rsync -t/-m/-o/-g without false positives, blocks tar -f/--file archive writes to foreign paths, and catches gawk inplace.awk", () => {
		const root = mkdtempSync(join(tmpdir(), "pi-wt-guard-audit-"));
		const repo = join(root, "repo");
		const ownWt = join(repo, ".pi", "ordon", "teams", "default", "worktrees", "wf-1");
		mkdirSync(join(repo, "src"), { recursive: true });
		mkdirSync(ownWt, { recursive: true });
		try {
			// rsync -t means --times (not cp's --target-directory): reading from foreign repo into own worktree must be allowed.
			expect(containsCrossWorktreeWriteCommand(`rsync -rt ${repo}/src ./local`, ownWt, repo)).toBe(false);
			expect(containsCrossWorktreeWriteCommand(`rsync -avt ${repo}/src ./local`, ownWt, repo)).toBe(false);
			expect(containsCrossWorktreeWriteCommand(`rsync -t ./local ${repo}/src`, ownWt, repo)).toBe(true);
			expect(containsCrossWorktreeWriteCommand(`rsync -avt ./local ${repo}/src`, ownWt, repo)).toBe(true);

			// tar archive-creation modes (-c/-r/-u/-A/--create/--append/--update/--delete) write to -f/--file.
			expect(containsCrossWorktreeWriteCommand(`tar -cf ${repo}/out.tar .`, ownWt, repo)).toBe(true);
			expect(containsCrossWorktreeWriteCommand(`tar cf ${repo}/out.tar .`, ownWt, repo)).toBe(true);
			expect(containsCrossWorktreeWriteCommand(`tar --create --file=${repo}/out.tar .`, ownWt, repo)).toBe(true);
			expect(containsCrossWorktreeWriteCommand(`tar -cf - .`, ownWt, repo)).toBe(false);
			expect(containsCrossWorktreeWriteCommand(`tar -xf ${repo}/in.tar`, ownWt, repo)).toBe(false);
			expect(containsCrossWorktreeWriteCommand(`tar -tf ${repo}/in.tar`, ownWt, repo)).toBe(false);

			// gawk -i / --include also accepts inplace.awk and path forms; non-inplace libraries fail closed.
			expect(containsCrossWorktreeWriteCommand(`gawk -i inplace.awk '{print}' ${repo}/src/a.ts`, ownWt, repo)).toBe(true);
			expect(containsCrossWorktreeWriteCommand(`gawk --in=/usr/share/awk/inplace.awk '{print}' ${repo}/src/a.ts`, ownWt, repo)).toBe(true);
			expect(containsCrossWorktreeWriteCommand(`gawk -i other.awk '{print}' ${repo}/src/a.ts`, ownWt, repo)).toBe(true);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("intercepts direct git add/commit inside kernelWorktreeSandbox with worktree({ action: 'commit' }) guidance while sparing dry-runs and /tmp fixtures", () => {
		const { repo, ownWt, deptWt } = createWorktreeFixture();
		for (const cwd of [ownWt, deptWt]) {
			for (const cmd of [
				"git add README.md",
				'git commit -m "fix: bug"',
				"git cherry-pick HEAD",
				"git merge master",
				"git rebase master",
			]) {
				expect(containsIsolatedGitCommitCommand(cmd, cwd, repo), cmd).toBe(true);
				expect(
					checkWorktreeToolCall(
						{ toolName: "bash", input: { command: cmd } },
						cwd,
						{ isolated: true, repoRoot: repo, role: "worker", kernelWorktreeSandbox: true },
					),
					cmd,
				).toEqual({ block: true, reason: WORKTREE_SANDBOX_GIT_COMMIT_BLOCK_REASON });
			}
			for (const allowed of [
				"git status",
				"git diff",
				"git log -5 --oneline",
				"git add --dry-run .",
				"git add -n README.md",
				"git commit --dry-run",
				'git -C /tmp/unit-test-fixture add . && git -C /tmp/unit-test-fixture commit -m "init"',
				'cd /tmp/unit-test-fixture && git add . && git commit -m "init"',
			]) {
				expect(containsIsolatedGitCommitCommand(allowed, cwd, repo), allowed).toBe(false);
				expect(
					checkWorktreeToolCall(
						{ toolName: "bash", input: { command: allowed } },
						cwd,
						{ isolated: true, repoRoot: repo, role: "worker", kernelWorktreeSandbox: true },
					),
					allowed,
				).toBeUndefined();
			}
		}
		// Without kernelWorktreeSandbox (degraded non-bwrap platforms), local git commit inside own worktree stays allowed.
		expect(
			checkWorktreeToolCall(
				{ toolName: "bash", input: { command: 'git commit -m "local"' } },
				ownWt,
				{ isolated: true, repoRoot: repo, role: "worker", kernelWorktreeSandbox: false },
			),
		).toBeUndefined();
	});

	it("allows $ORDON_TMP_DIR scratch writes and read-only cross-worktree git archive to stdout while blocking tampering or foreign -o/--exec/--remote", () => {
		const repo = "/repo";
		const ownWt = "/repo/.pi/ordon/teams/pr/worktrees/wf-12345678";
		const deptWt = "/repo/.pi/ordon/teams/pr/departments/dept-wire/worktree";

		for (const allowed of [
			'mkdir -p "$ORDON_TMP_DIR/rowena-final-r9" && echo ok && ls -d "$ORDON_TMP_DIR/rowena-final-r9"',
			'rm -rf "$ORDON_TMP_DIR/rev10109x-10122" && mkdir -p "$ORDON_TMP_DIR/rev10109x-10122"',
			"mkdir -p /tmp/rev10109 && git -C /repo archive 9ff1ef72f | tar -x -C /tmp/rev10109",
			`WT=${deptWt}\nD=/tmp/rowena-t1\nrm -rf $D; mkdir -p $D\ngit -C $WT archive 23ab79c3e | tar -x -C $D`,
		]) {
			expect(containsCrossWorktreeWriteCommand(allowed, ownWt, repo), allowed).toBe(false);
		}

		for (const blocked of [
			'ORDON_TMP_DIR=/repo/src; mkdir -p "$ORDON_TMP_DIR/evil"',
			"git -C /repo archive -o /repo/leak.tar HEAD",
			"git -C /repo archive --output=/repo/leak.tar HEAD",
			"git -C /repo archive --remote=ssh://example.com/repo HEAD",
			"git -C /repo archive --exec=evil HEAD",
		]) {
			expect(containsCrossWorktreeWriteCommand(blocked, ownWt, repo), blocked).toBe(true);
		}
	});
});
