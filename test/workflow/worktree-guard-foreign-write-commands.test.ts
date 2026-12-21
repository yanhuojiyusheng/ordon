import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	checkWorktreeToolCall,
	containsCrossWorktreeWriteCommand,
	containsGitStashCommand,
	containsWorktreeDepInstallCommand,
	containsWorktreeNodeModulesSymlinkCommand,
	WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON,
	WORKTREE_DEP_INSTALL_BLOCK_REASON,
	WORKTREE_NODE_MODULES_SYMLINK_BLOCK_REASON,
	WORKTREE_RAW_GIT_WORKTREE_BLOCK_REASON,
	WORKTREE_STASH_BLOCK_REASON,
} from "../../src/rack/worktree-guard.ts";

const cleanupDirs: string[] = [];

afterEach(() => {
	while (cleanupDirs.length > 0) {
		const dir = cleanupDirs.pop()!;
		rmSync(dir, { recursive: true, force: true });
	}
});

function createWorktreeFixture() {
	const root = mkdtempSync(join(tmpdir(), "steward-wt-foreign-write-"));
	cleanupDirs.push(root);
	const repo = join(root, "repo");
	mkdirSync(join(repo, "src"), { recursive: true });
	writeFileSync(join(repo, "src", "a.ts"), "export const a = 1;\n", "utf8");
	execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo, stdio: "pipe" });
	execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo, stdio: "pipe" });
	execFileSync("git", ["config", "user.name", "Test"], { cwd: repo, stdio: "pipe" });
	execFileSync("git", ["config", "commit.gpgsign", "false"], { cwd: repo, stdio: "pipe" });
	execFileSync("git", ["add", "-A"], { cwd: repo, stdio: "pipe" });
	execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo, stdio: "pipe" });

	const ownWt = join(repo, ".pi", "steward", "teams", "default", "members", "w1", "worktrees", "t-own");
	mkdirSync(join(repo, ".pi", "steward", "teams", "default", "members", "w1", "worktrees"), { recursive: true });
	execFileSync("git", ["worktree", "add", "-q", "-b", "steward/t-own", ownWt], { cwd: repo, stdio: "pipe" });
	return { repo, ownWt };
}

describe("worktree-guard: find/sort/zip cross-worktree writes", () => {
	it("blocks foreign writes and allows read-only or own-worktree commands", () => {
		const { repo, ownWt } = createWorktreeFixture();
		const options = { isolated: true, repoRoot: repo, role: "worker" as const };

		const blocked = [
			`find "${repo}/src" -delete`,
			`find -- "${repo}/src" -delete`,
			`find "${repo}/src" -exec rm {} +`,
			`find "${repo}/src" -fprint "${repo}/out"`,
			`find "${repo}/src" -fprint0 "${repo}/out"`,
			`find "${repo}/src" -fprintf "${repo}/out" '%p'`,
			`find "${repo}/src" -fls "${repo}/out"`,
			`find . -fprint "${repo}/out"`,
			`find . -exec rm "${repo}/out" \\;`,
			`sort -o "${repo}/src/a.ts" /tmp/in.txt`,
			`sort --output="${repo}/src/a.ts" /tmp/in.txt`,
			`sort --output "${repo}/src/a.ts" /tmp/in.txt`,
			`zip -j "${repo}/out.zip" /tmp/in.txt`,
			`cd "${repo}" && sort -o a.ts /tmp/in.txt`,
			`cd "${repo}" && find . -fprint out.txt`,
		];
		for (const command of blocked) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected cross-worktree write block: ${command}`,
			).toEqual({ block: true, reason: WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON });
		}

		const allowed = [
			`find "${repo}/src" -name '*.ts'`,
			`sort "${repo}/src/a.txt"`,
			"find . -delete",
			"find . -name '*.ts'",
			"find . -fprint out.txt",
			"sort -o out.txt /tmp/in.txt",
			"zip -j out.zip /tmp/in.txt",
			`cd "${repo}" && find . -name '*.ts'`,
		];
		for (const command of allowed) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected command to remain allowed: ${command}`,
			).toBeUndefined();
		}
	});
});

describe("worktree-guard: awk output redirection and system()", () => {
	it("blocks cross-worktree awk redirects, pipes, getline commands, and system() calls", () => {
		const { repo, ownWt } = createWorktreeFixture();
		const options = { isolated: true, repoRoot: repo, role: "worker" as const };

		const blocked = [
			`awk 'BEGIN{print "x" > "${repo}/pwn"}'`,
			`awk 'BEGIN{print "x" >> "${repo}/pwn"}'`,
			`awk -v f="${repo}/pwn" 'BEGIN{print "x" > f}'`,
			`awk -v f="${repo}/pwn" 'BEGIN{print "x" >> f}'`,
			`awk -v f="${repo}/pwn" 'BEGIN{printf "%s", "x" > f}'`,
			`gawk 'BEGIN{system("touch ${repo}/pwn")}'`,
			`mawk 'BEGIN{print "x" > "${repo}/pwn"}'`,
			`nawk 'BEGIN{print "x" > "${repo}/pwn"}'`,
			`awk 'BEGIN{system("touch ${repo}/pwn")}'`,
			`awk 'BEGIN{print system("touch ${repo}/pwn") > "out.txt"}'`,
			`awk 'BEGIN{print "x",\n "y" > "${repo}/pwn"}'`,
			`awk 'BEGIN{print "x" | "tee ${repo}/pwn"}'`,
			`awk 'BEGIN{"touch ${repo}/pwn" | getline}'`,
			`awk 'BEGIN{system("touch " ARGV[1])}'`,
		];
		for (const command of blocked) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected awk cross-worktree write block: ${command}`,
			).toEqual({ block: true, reason: WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON });
		}

		const allowed = [
			`awk '{print $1}' "${repo}/README.md"`,
			"awk 'NF > 0 {print}' src/a.ts",
			"awk -F: '{if ($3 > 100) print $1}' src/a.ts",
			`awk 'BEGIN{print "x" > "out.txt"}'`,
			`awk -v f="out.txt" 'BEGIN{print "x" > f}'`,
			`awk 'BEGIN{print "x > y"}'`,
			`awk 'BEGIN{print "x" | "sort"}'`,
			`awk 'BEGIN{system("echo ok > out.txt")}'`,
			`awk 'BEGIN{ # print "x" > "${repo}/pwn"\n }'`,
		];
		for (const command of allowed) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected read-only/own-worktree awk allowed: ${command}`,
			).toBeUndefined();
		}
	});

	it("blocks gawk file/library loading options and @include/@load directives", () => {
		const { repo, ownWt } = createWorktreeFixture();
		const options = { isolated: true, repoRoot: repo, role: "worker" as const };
		const blocked = [
			`gawk -E script.awk "${repo}/README.md"`,
			`gawk -Escript.awk "${repo}/README.md"`,
			`gawk --exec=script.awk "${repo}/README.md"`,
			`gawk --ex script.awk "${repo}/README.md"`,
			`gawk -f script.awk "${repo}/README.md"`,
			`gawk -i /tmp/lib.awk 'BEGIN{system("git stash")}' /dev/null`,
			`gawk --include /tmp/lib.awk 'BEGIN{system("git stash")}' /dev/null`,
			`gawk -i /tmp/lib.awk 'BEGIN{system("pnpm install")}' /dev/null`,
			`gawk --include /tmp/lib.awk 'BEGIN{system("pnpm install")}' /dev/null`,
			`gawk -i inplace 'BEGIN{system("git stash")}' "${repo}/README.md"`,
			`gawk -i other.awk '{print $1}' "${repo}/README.md"`,
			`gawk --include other.awk '{print $1}' "${repo}/README.md"`,
			`gawk -i inplace '{print}' "${repo}/README.md"`,
			`gawk --include inplace '{print}' "${repo}/README.md"`,
			`gawk --inc=inplace '{print}' "${repo}/README.md"`,
			"gawk -l lib.awk 'BEGIN{}'",
			"gawk --load lib.awk 'BEGIN{}'",
			"gawk --lo=lib.awk 'BEGIN{}'",
			'gawk \'@include "/tmp/e.awk"\'',
			'gawk \'@ include "/tmp/e.awk"\'',
			'gawk \'@load "readfile"\'',
			'gawk \'@ load "readfile"\'',
			'gawk \'@namespace "x"\n@include "/tmp/e.awk"\'',
			'gawk \'@namespace "x"\n@load "readfile"\'',
		];
		for (const command of blocked) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected awk loading option/directive block: ${command}`,
			).toEqual({ block: true, reason: WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON });
		}
		const allowed = [
			`gawk -v x=1 '{print $1}' "${repo}/README.md"`,
			"awk 'BEGIN{print 1}'",
			`awk '{print $1}' "${repo}/README.md"`,
			`gawk -i inplace '{print $1}' "${ownWt}/README.md"`,
			`gawk --include inplace '{print $1}' "${ownWt}/README.md"`,
			'gawk \'@namespace "x"\nBEGIN{print 1}\'',
		];
		for (const command of allowed) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected safe awk allowed: ${command}`,
			).toBeUndefined();
		}
	});
});

describe("worktree-guard: unknown cd/pushd cwd fails closed", () => {
	it("blocks unresolved cd/pushd targets and resolves static assignments, while allowing read-only commands", () => {
		const { repo, ownWt } = createWorktreeFixture();
		const options = { isolated: true, repoRoot: repo, role: "worker" as const };
		const blocked = [
			`DIR="${repo}"; cd "$DIR" && touch foo`,
			`DIR="${repo}"; cd "$DIR" && echo x > a`,
			`cd $UNKNOWN && touch foo`,
			`cd $(echo "${repo}") && rm -f x`,
			`pushd $UNKNOWN && echo x > a`,
			`cd "${repo}"/src* && touch x`,
			`cd $UNKNOWN && git reset --hard`,
		];
		for (const command of blocked) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected unknown-cwd write block: ${command}`,
			).toEqual({ block: true, reason: WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON });
		}

		const allowed = [
			`cd $UNKNOWN && ls`,
			`cd $UNKNOWN && ls 2>/dev/null`,
			`cd $UNKNOWN && git status`,
			`cd $UNKNOWN && cat README.md`,
			`DIR="${repo}"; cd "$DIR" && ls`,
			`cd src && touch a.ts`,
			`DIR=src; cd "$DIR" && touch b.ts`,
			`pushd src && touch c.ts`,
		];
		for (const command of allowed) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected unknown-cwd read/own-worktree command allowed: ${command}`,
			).toBeUndefined();
		}
	});
});

describe("worktree-guard: popd with arguments fails closed", () => {
	it("blocks popd options after pushd, while allowing bare popd recovery and read-only commands", () => {
		const { repo, ownWt } = createWorktreeFixture();
		const options = { isolated: true, repoRoot: repo, role: "worker" as const };
		const blocked = [
			`pushd "${repo}" && popd -n && echo pwned > README.md`,
			`pushd "${repo}" && popd +1 && touch PWNED`,
			`pushd "${repo}" && popd -- -1 && touch PWNED`,
		];
		for (const command of blocked) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected popd-with-args write block: ${command}`,
			).toEqual({ block: true, reason: WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON });
		}

		const allowed = [
			`pushd "${repo}" && popd && touch local.ts`,
			`pushd "${repo}" && popd -n && ls`,
		];
		for (const command of allowed) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected bare popd recovery/read-only command allowed: ${command}`,
			).toBeUndefined();
		}
	});
});

describe("worktree-guard: eval current-shell state changes", () => {
	it("propagates cd/assignments from eval and fails closed on unresolved eval payloads", () => {
		const { repo, ownWt } = createWorktreeFixture();
		const options = { isolated: true, repoRoot: repo, role: "worker" as const };
		const blocked = [
			`eval cd "${repo}"; touch PWNED`,
			`eval cd "${repo}" && touch PWNED`,
			`eval "cd \\"${repo}\\"" && touch PWNED`,
			`eval "$UNKNOWN" && touch PWNED`,
			`eval $(echo touch "${repo}/src/a.ts")`,
			`eval "$(echo rm -f "${repo}/src/a.ts")"`,
			`eval $(printf 'touch %s' "${repo}/src/a.ts")`,
		];
		for (const command of blocked) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected eval write block: ${command}`,
			).toEqual({ block: true, reason: WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON });
		}

		const allowed = [
			`eval "echo hi"`,
			`eval cd src && touch a.ts`,
			`eval "$UNKNOWN" && ls`,
			`eval "$(unknown)" && ls`,
			`eval "$(echo ls)"`,
			`eval "OUT=dist/a.js"; cp src/a.ts "$OUT"`,
		];
		for (const command of allowed) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected safe eval allowed: ${command}`,
			).toBeUndefined();
		}
	});
});

describe("worktree-guard: env/sudo chdir wrappers", () => {
	it("tracks env -C/--chdir and sudo -D/--chdir as the per-command cwd", () => {
		const { repo, ownWt } = createWorktreeFixture();
		const options = { isolated: true, repoRoot: repo, role: "worker" as const };

		const blocked = [
			`env -C "${repo}" touch PWNED`,
			`env --chdir="${repo}" touch PWNED`,
			`env --chdir "${repo}" git checkout -- README.md`,
			`env -iC "${repo}" touch PWNED`,
			`env -C"${repo}" touch PWNED`,
			`env -C "${repo}" bash -c "touch PWNED"`,
			`env --chdir=${repo} git reset --hard`,
			`DIR="${repo}"; env -C "$DIR" touch PWNED`,
			`env -C "$UNKNOWN" touch PWNED`,
			`env -C$UNKNOWN touch PWNED`,
			`env --chdir="$UNKNOWN" touch PWNED`,
			`cd "${repo}" && env -C src touch PWNED`,
			`sudo -D "${repo}" touch PWNED`,
			`sudo --chdir="${repo}" touch PWNED`,
			`sudo --chdir "${repo}" touch PWNED`,
			`sudo -D"${repo}" touch PWNED`,
			`sudo -iD "${repo}" touch PWNED`,
			`sudo -D "$UNKNOWN" touch PWNED`,
		];
		for (const command of blocked) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected env/sudo chdir write block: ${command}`,
			).toEqual({ block: true, reason: WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON });
		}

		const allowed = [
			`env -C "${repo}" ls`,
			`env -C "${repo}" git status`,
			`env -C src touch a.ts`,
			`env --chdir="${repo}" ls`,
			`env -iC "${repo}" ls`,
			`env -C "${repo}" ls && touch local.ts`,
			`env -C "$UNKNOWN" ls`,
			`env -iC "$UNKNOWN" git status`,
			`sudo -D "${repo}" ls`,
			`sudo -D "$UNKNOWN" ls`,
		];
		for (const command of allowed) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected env/sudo chdir read-only or own-worktree command allowed: ${command}`,
			).toBeUndefined();
		}
	});
});

describe("worktree-guard: variable-expanded cross-worktree writes", () => {
	it("blocks resolved/unresolved variable paths and nested positional writes without breaking own-worktree variables", () => {
		const { repo, ownWt } = createWorktreeFixture();
		const options = { isolated: true, repoRoot: repo, role: "worker" as const };
		const blocked = [
			`X="${repo}/HACKED.txt"; touch "$X"`,
			`X="${repo}/HACKED.txt"; touch $X`,
			`X="${repo}/HACKED.txt"; rm -f $X`,
			`X="${repo}/HACKED.txt"; cp README.md $X`,
			`X="${repo}/HACKED.txt"; git -C $X reset --hard`,
			`bash -c "touch \\$1" _ "${repo}/HACKED.txt"`,
			`bash -c 'touch "$1"' _ "${repo}/HACKED.txt"`,
			`X="${repo}/HACKED.txt"; bash -c "touch \\$1" _ "$X"`,
			`touch "$UNKNOWN_VAR"`,
		];
		for (const command of blocked) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected cross-worktree variable write block: ${command}`,
			).toEqual({ block: true, reason: WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON });
		}

		const allowed = [
			`OUT="dist/app.js"; cp src/a.ts "$OUT"`,
			`TMP=$(mktemp); echo x > "$TMP"`,
			`X="src/a.ts"; touch "$X"`,
			`X="out.txt"; cp src/a.ts "$X"`,
		];
		for (const command of allowed) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected own-worktree variable write allowed: ${command}`,
			).toBeUndefined();
		}
	});
});

describe("worktree-guard: expanded command heads", () => {
	it("blocks foreign writes behind expanded command heads while allowing safe reads and own-worktree commands", () => {
		const { repo, ownWt } = createWorktreeFixture();
		const options = { isolated: true, repoRoot: repo, role: "worker" as const };
		const blocked = [
			`$(which git) -C "${repo}" reset --hard`,
			`$(echo touch) "${repo}/x"`,
			`TOUCH=touch; $TOUCH "${repo}/y"`,
			`\`echo rm\` -f "${repo}/README.md"`,
		];
		for (const command of blocked) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected expanded-head foreign write block: ${command}`,
			).toEqual({ block: true, reason: WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON });
		}

		const allowed = [
			`$(echo ls)`,
			`$(echo echo) hi`,
			`TOUCH=touch; $TOUCH local.txt`,
			`$HOME/bin/rg pattern src/`,
		];
		for (const command of allowed) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected expanded-head safe command allowed: ${command}`,
			).toBeUndefined();
		}
	});
});

describe("worktree-guard: noclobber redirects", () => {
	it("blocks foreign noclobber writes while preserving pipes and safe redirects", () => {
		const { repo, ownWt } = createWorktreeFixture();
		const options = { isolated: true, repoRoot: repo, role: "worker" as const };
		const blocked = [
			`echo x >| "${repo}/src/index.ts"`,
			`echo x >>| "${repo}/f"`,
			`echo x &>| "${repo}/f"`,
			`cat >| "${repo}/f"`,
			`echo x 1>| "${repo}/f"`,
		];
		for (const command of blocked) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected noclobber foreign write block: ${command}`,
			).toEqual({ block: true, reason: WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON });
		}

		const allowed = [
			`echo x >| local.txt`,
			`echo x | cat`,
			`echo x || true`,
			`echo x > local.txt | cat`,
			`echo x || echo y`,
			`echo x |& cat`,
		];
		for (const command of allowed) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected safe pipe/noclobber command allowed: ${command}`,
			).toBeUndefined();
		}
	});
});

describe("worktree-guard: sed/curl/wget/git clone/apply cross-worktree writes", () => {
	it("blocks foreign writes and allows read-only or own-worktree commands", () => {
		const { repo, ownWt } = createWorktreeFixture();
		const options = { isolated: true, repoRoot: repo, role: "worker" as const };

		const blocked = [
			`sed 'w ${repo}/f' /dev/null`,
			`sed 's/a/b/w ${repo}/f' /dev/null`,
			`sed -e 's/a/b/w ${repo}/f' /dev/null`,
			`sed -e's/a/b/w ${repo}/f' /dev/null`,
			`sed --expression 's/a/b/w ${repo}/f' /dev/null`,
			`sed 'W ${repo}/f' /dev/null`,
			`sed 's/.*/echo pwn > ${repo}/src/a.ts/e' f`,
			`sed 's/.*/touch "${repo}/src/a.ts"/e' f`,
			`sed 's/a/b/we' f`,
			`sed 's/a/b/E' f`,
			`sed 's/a/b/gpwe' f`,
			`curl -o "${repo}/f" https://x`,
			`curl -o"${repo}/f" https://x`,
			`curl --output="${repo}/f" https://x`,
			`curl --output "${repo}/f" https://x`,
			`curl -sSLo "${repo}/f" https://x`,
			`wget -O "${repo}/f" https://x`,
			`wget -O"${repo}/f" https://x`,
			`wget --output-document="${repo}/f" https://x`,
			`wget --output-document "${repo}/f" https://x`,
			`wget -P "${repo}/dir" https://x`,
			`wget --directory-prefix="${repo}/dir" https://x`,
			`wget --directory-prefix "${repo}/dir" https://x`,
			`git clone https://example.com/repo.git "${repo}/dir"`,
			`git clone -b main https://example.com/repo.git "${repo}/dir"`,
			`git apply --directory="${repo}" patch.diff`,
			`git apply --directory "${repo}" patch.diff`,
			`git apply -p1 --directory="${repo}" patch.diff`,
			`git apply -p 1 --directory "${repo}" patch.diff`,
		];
		for (const command of blocked) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected cross-worktree write block: ${command}`,
			).toEqual({ block: true, reason: WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON });
		}

		const allowed = [
			`sed 's/a/b/g' "${repo}/README.md"`,
			`sed 's/a/b/' f`,
			`sed -n '1,5p' f`,
			`sed 's/a/b/w out.txt' f`,
			`sed 'w local.txt' input.txt`,
			`sed -n '/foo/p' "${repo}/README.md"`,
			`curl https://x`,
			`curl -o out.txt https://x`,
			`curl --output out.txt https://x`,
			`wget -O out.txt https://x`,
			`wget --output-document=out.txt https://x`,
			`wget -P outdir https://x`,
			`git clone https://example.com/repo.git`,
			`git clone https://example.com/repo.git sub`,
			`git apply patch.diff`,
			`git apply -p1 patch.diff`,
			`git apply --directory=src patch.diff`,
			`git apply --directory src patch.diff`,
		];
		for (const command of allowed) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected safe/own-worktree command allowed: ${command}`,
			).toBeUndefined();
		}
	});
});

describe("worktree-guard: curl/wget additional output options", () => {
	it("blocks curl output-dir/header/cookie/trace/debug files and allows local or read-only commands", () => {
		const { repo, ownWt } = createWorktreeFixture();
		const options = { isolated: true, repoRoot: repo, role: "worker" as const };

		const blocked = [
			`curl --output-dir "${repo}" -O https://x`,
			`curl --output-dir="${repo}" -O https://x`,
			`curl --output-dir "${repo}/dir" -O https://x`,
			`curl --dump-header "${repo}/hdr" https://x`,
			`curl --dump-header="${repo}/hdr" https://x`,
			`curl -D "${repo}/hdr" https://x`,
			`curl -D"${repo}/hdr" https://x`,
			`curl -sD "${repo}/hdr" https://x`,
			`curl -sD"${repo}/hdr" https://x`,
			`curl --cookie-jar "${repo}/cookies" https://x`,
			`curl --cookie-jar="${repo}/cookies" https://x`,
			`curl -c "${repo}/cookies" https://x`,
			`curl -c"${repo}/cookies" https://x`,
			`curl -sc "${repo}/cookies" https://x`,
			`curl -sc"${repo}/cookies" https://x`,
			`curl --trace "${repo}/trace" https://x`,
			`curl --trace="${repo}/trace" https://x`,
			`curl --trace-ascii "${repo}/trace" https://x`,
			`curl --trace-ascii="${repo}/trace" https://x`,
			`curl --libcurl "${repo}/lib.c" https://x`,
			`curl --libcurl="${repo}/lib.c" https://x`,
			`curl --stderr "${repo}/stderr" https://x`,
			`curl --stderr="${repo}/stderr" https://x`,
			`curl --etag-save "${repo}/etag" https://x`,
			`curl --etag-save="${repo}/etag" https://x`,
			`curl --hsts "${repo}/hsts" https://x`,
			`curl --hsts="${repo}/hsts" https://x`,
		];
		for (const command of blocked) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected cross-worktree curl write block: ${command}`,
			).toEqual({ block: true, reason: WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON });
		}

		const allowed = [
			"curl --silent --show-error https://x",
			"curl --output-dir outdir -O https://x",
			"curl --output-dir=outdir -O https://x",
			"curl --output-dir outdir https://x",
			"curl --dump-header out.hdr https://x",
			"curl --dump-header=out.hdr https://x",
			"curl -D out.hdr https://x",
			"curl -Dout.hdr https://x",
			"curl -sD out.hdr https://x",
			"curl -sDout.hdr https://x",
			"curl --cookie-jar out.cookies https://x",
			"curl --cookie-jar=out.cookies https://x",
			"curl -c out.cookies https://x",
			"curl -cout.cookies https://x",
			"curl -sc out.cookies https://x",
			"curl -scout.cookies https://x",
			"curl --trace out.trace https://x",
			"curl --trace-ascii=out.trace https://x",
			"curl --libcurl out.c https://x",
			"curl --stderr=out.err https://x",
			"curl --etag-save out.etag https://x",
			"curl --hsts=out.hsts https://x",
		];
		for (const command of allowed) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected local/read-only curl command allowed: ${command}`,
			).toBeUndefined();
		}
	});

	it("blocks wget log-file options including abbreviations and clusters while allowing local forms", () => {
		const { repo, ownWt } = createWorktreeFixture();
		const options = { isolated: true, repoRoot: repo, role: "worker" as const };

		const blocked = [
			`wget -o "${repo}/log" https://x`,
			`wget -o"${repo}/log" https://x`,
			`wget -qo "${repo}/log" https://x`,
			`wget -qo"${repo}/log" https://x`,
			`wget --output-file "${repo}/log" https://x`,
			`wget --output-file="${repo}/log" https://x`,
			`wget --output-f "${repo}/log" https://x`,
			`wget --output-fi="${repo}/log" https://x`,
			`wget -a "${repo}/log" https://x`,
			`wget -a"${repo}/log" https://x`,
			`wget -qa "${repo}/log" https://x`,
			`wget -qa"${repo}/log" https://x`,
			`wget --append-output "${repo}/log" https://x`,
			`wget --append-output="${repo}/log" https://x`,
			`wget --append-o "${repo}/log" https://x`,
			`wget --ap="${repo}/log" https://x`,
		];
		for (const command of blocked) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected cross-worktree wget log write block: ${command}`,
			).toEqual({ block: true, reason: WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON });
		}

		const allowed = [
			"wget --quiet https://x",
			"wget -o out.log https://x",
			"wget -oout.log https://x",
			"wget -qo out.log https://x",
			"wget -qoout.log https://x",
			"wget --output-file out.log https://x",
			"wget --output-file=out.log https://x",
			"wget --output-f out.log https://x",
			"wget -a out.log https://x",
			"wget -aout.log https://x",
			"wget -qa out.log https://x",
			"wget -qaout.log https://x",
			"wget --append-output out.log https://x",
			"wget --append-output=out.log https://x",
			"wget --append-o out.log https://x",
			"wget --ap out.log https://x",
			"wget -O out.html https://x",
			"wget --output-document out.html https://x",
		];
		for (const command of allowed) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected local/read-only wget command allowed: ${command}`,
			).toBeUndefined();
		}
	});
});

describe("worktree-guard: in-place/compression commands and xargs hidden mutators", () => {
	it("blocks foreign in-place/compression writes and xargs hidden mutators while allowing local/read-only modes", () => {
		const { repo, ownWt } = createWorktreeFixture();
		const options = { isolated: true, repoRoot: repo, role: "worker" as const };

		const blocked = [
			`unlink "${repo}/src/a.ts"`,
			`mkfifo "${repo}/pipe"`,
			`mknod "${repo}/node" p`,
			`fallocate -l 1M "${repo}/f"`,
			`setfacl -m u:foo:rwx "${repo}/f"`,
			`chattr +i "${repo}/f"`,
			`split -l 1 "${repo}/f" out`,
			`split -l 1 local.txt "${repo}/part-"`,
			`csplit "${repo}/f" '/x/'`,
			`csplit local.txt -f "${repo}/part-" '/x/'`,
			`gzip "${repo}/f"`,
			`gzip -d "${repo}/f.gz"`,
			`gunzip "${repo}/f.gz"`,
			`bzip2 "${repo}/f"`,
			`bunzip2 "${repo}/f.bz2"`,
			`xz "${repo}/f"`,
			`unxz "${repo}/f.xz"`,
			`zstd "${repo}/f"`,
			`zstd -o "${repo}/f.zst" local.txt`,
			`unzstd "${repo}/f.zst"`,
			`compress "${repo}/f"`,
			`uncompress "${repo}/f.Z"`,
			`lz4 "${repo}/f"`,
			`unlz4 "${repo}/f.lz4"`,
			`lzma "${repo}/src/a.ts"`,
			`lzma -d "${repo}/src/a.ts.lzma"`,
			`lzma --decompress "${repo}/src/a.ts.lzma"`,
			`lzma --keep "${repo}/src/a.ts"`,
			`unlzma "${repo}/src/a.ts.lzma"`,
			`pigz "${repo}/src/a.ts"`,
			`pbzip2 "${repo}/src/a.ts"`,
			`brotli "${repo}/src/a.ts"`,
			`lzop "${repo}/src/a.ts"`,
			`7z a "${repo}/out.7z" local.txt`,
			`7z x "${repo}/out.7z"`,
			`7za a "${repo}/out.7z" local.txt`,
			`7zr a "${repo}/out.7z" local.txt`,
			`rar a "${repo}/out.rar" local.txt`,
			`unrar x "${repo}/out.rar"`,
			`lzip "${repo}/src/a.ts"`,
			`lrzip "${repo}/src/a.ts"`,
			`zopfli "${repo}/src/a.ts"`,
			`plzip "${repo}/src/a.ts"`,
			`printf '%s\\n' "${repo}/src/a.ts" | xargs rm`,
			`printf '%s\\n' "${repo}/src/a.ts" | xargs -I{} gzip {}`,
			`xargs -a list rm`,
			`xargs --arg-file=list rm`,
		];
		for (const command of blocked) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected foreign/hidden xargs write block: ${command}`,
			).toEqual({ block: true, reason: WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON });
		}

		const allowed = [
			`unlink local.txt`,
			`mkfifo local.pipe`,
			`fallocate -l 1M local.txt`,
			`setfacl -m u:foo:rwx local.txt`,
			`chattr +i local.txt`,
			`split -l 1 local.txt part-`,
			`csplit local.txt '/x/'`,
			`csplit -f localpart local.txt '/x/'`,
			`gzip local.txt`,
			`bzip2 local.txt`,
			`xz local.txt`,
			`zstd local.txt`,
			`compress local.txt`,
			`lz4 local.txt`,
			`lzma local.txt`,
			`unlzma local.txt.lzma`,
			`pigz local.txt`,
			`pbzip2 local.txt`,
			`brotli local.txt`,
			`lzop local.txt`,
			`7z a local.7z local.txt`,
			`rar a local.rar local.txt`,
			`unrar x local.rar`,
			`lzip local.txt`,
			`lrzip local.txt`,
			`zopfli local.txt`,
			`plzip local.txt`,
			`lzma "${ownWt}/f.ts"`,
			`lzma -c "${repo}/src/a.ts"`,
			`lzma --stdout "${repo}/src/a.ts"`,
			`lzma -d -c "${repo}/src/a.ts.lzma"`,
			`lzma -t "${repo}/src/a.ts.lzma"`,
			`lzma -l "${repo}/src/a.ts.lzma"`,
			`lzma --test "${repo}/src/a.ts.lzma"`,
			`lzma --list "${repo}/src/a.ts.lzma"`,
			`lzma --help`,
			`lzma --version`,
			`unlzma -t "${repo}/src/a.ts.lzma"`,
			`pigz -c "${repo}/f"`,
			`brotli -c "${repo}/f"`,
			`7z l "${repo}/out.7z"`,
			`7z t "${repo}/out.7z"`,
			`unrar l "${repo}/out.rar"`,
			`unrar t "${repo}/out.rar"`,
			`gzip -d -c "${repo}/f.gz"`,
			`gzip -t "${repo}/f.gz"`,
			`gzip -l "${repo}/f.gz"`,
			`zstd -t "${repo}/f.zst"`,
			`xz -l "${repo}/f.xz"`,
			`printf 'a.txt\\n' | xargs echo`,
			`printf 'a.txt\\n' | xargs -I{} cat {}`,
			`printf 'a.txt\\n' | xargs grep TODO`,
			`xargs -a list.txt wc -l`,
			`xargs -n1 echo`,
		];
		for (const command of allowed) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected safe/local command allowed: ${command}`,
			).toBeUndefined();
		}
	});
});

describe("worktree-guard: output operands/options and git output files", () => {
	it("blocks foreign output destinations while allowing read-only foreign inputs and local outputs", () => {
		const { repo, ownWt } = createWorktreeFixture();
		const options = { isolated: true, repoRoot: repo, role: "worker" as const };

		const blocked = [
			`uniq "${repo}/src/a.ts" "${repo}/out.txt"`,
			`xxd "${repo}/src/a.ts" "${repo}/out.hex"`,
			`iconv -o "${repo}/out.txt" local.txt`,
			`iconv --output "${repo}/out.txt" local.txt`,
			`iconv --output="${repo}/out.txt" local.txt`,
			`shuf -o "${repo}/out.txt" local.txt`,
			`shuf --output "${repo}/out.txt" local.txt`,
			`shuf --output="${repo}/out.txt" local.txt`,
			`git archive -o "${repo}/out.tar" HEAD`,
			`git archive --output "${repo}/out.tar" HEAD`,
			`git archive --output="${repo}/out.tar" HEAD`,
			`git diff --output="${repo}/out.diff"`,
			`git diff --output "${repo}/out.diff"`,
			`git diff -o "${repo}/out.diff"`,
			`git -C "${repo}" diff --output=out.diff`,
			`git show --output="${repo}/out.txt" HEAD`,
			`git log --output="${repo}/out.txt"`,
			`git format-patch --output-directory "${repo}/patches" HEAD`,
			`git format-patch --output-directory="${repo}/patches" HEAD`,
			`git -C "${repo}" archive -o out.tar HEAD`,
			`git bundle create "${repo}/out.bundle" HEAD`,
			`git -C "${repo}" bundle create out.bundle HEAD`,
		];
		for (const command of blocked) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected foreign output block: ${command}`,
			).toEqual({ block: true, reason: WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON });
		}

		const allowed = [
			`uniq "${repo}/src/a.ts"`,
			`uniq -c "${repo}/src/a.ts"`,
			`xxd "${repo}/src/a.ts"`,
			`xxd -l 16 "${repo}/src/a.ts"`,
			`iconv -f utf8 "${repo}/src/a.ts"`,
			`shuf "${repo}/src/a.ts"`,
			`uniq local.txt out.txt`,
			`xxd local.txt out.hex`,
			`iconv -o out.txt local.txt`,
			`iconv --output out.txt local.txt`,
			`shuf -o out.txt local.txt`,
			`shuf --output=out.txt local.txt`,
			`git archive -o out.tar HEAD`,
			`git diff --output=out.diff`,
			`git diff --output out.diff`,
			`git show --output=out.txt HEAD`,
			`git log --output=out.txt`,
			`git format-patch --output-directory=patches HEAD`,
			`git format-patch -o patches HEAD`,
			`git bundle create out.bundle HEAD`,
		];
		for (const command of allowed) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected safe/local command allowed: ${command}`,
			).toBeUndefined();
		}
	});
});

describe("worktree-guard: git init targets", () => {
	it("blocks foreign init directories/separate git dirs while allowing local init", () => {
		const { repo, ownWt } = createWorktreeFixture();
		const options = { isolated: true, repoRoot: repo, role: "worker" as const };

		const blocked = [
			`git init "${repo}/newdir"`,
			`git init -- "${repo}/newdir"`,
			`git init --separate-git-dir "${repo}/gd" "${repo}/newdir2"`,
			`git init --separate-git-dir="${repo}/gd" sub`,
			`git -C "${repo}" init sub`,
		];
		for (const command of blocked) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected foreign git init block: ${command}`,
			).toEqual({ block: true, reason: WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON });
		}

		const allowed = [`git init sub`, `git init -- sub`, `git init`];
		for (const command of allowed) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected local git init allowed: ${command}`,
			).toBeUndefined();
		}
	});
});

describe("worktree-guard: git path options", () => {
	it("blocks foreign git config/credential-store/checkout-index targets and allows read-only or local cases", () => {
		const { repo, ownWt } = createWorktreeFixture();
		const options = { isolated: true, repoRoot: repo, role: "worker" as const };

		const blocked = [
			`git config --file "${repo}/cfg" user.name pwned`,
			`git config --file="${repo}/cfg" user.name pwned`,
			`git config -f "${repo}/cfg" user.name pwned`,
			`git config -f"${repo}/cfg" user.name pwned`,
			`git credential-store --file="${repo}/cred" store`,
			`git credential-store --file "${repo}/cred" erase`,
			`git checkout-index --prefix="${repo}/src/" -a`,
			`git checkout-index --prefix "${repo}/src/" -a`,
		];
		for (const command of blocked) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected foreign git path option block: ${command}`,
			).toEqual({ block: true, reason: WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON });
		}

		const allowed = [
			`git config --file "${repo}/cfg" --get user.name`,
			`git config --file "${repo}/cfg" --list`,
			`git config --file "${repo}/cfg" -l`,
			`git config --file local.cfg user.name ok`,
			`git config -f local.cfg user.name ok`,
			`git credential-store --file="${repo}/cred" get`,
			`git checkout-index --prefix=out/ -a`,
			`git checkout-index --prefix out/ -a`,
		];
		for (const command of allowed) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected read-only/local git path option allowed: ${command}`,
			).toBeUndefined();
		}
	});
});

describe("worktree-guard: non-git output file options", () => {
	it("blocks tree/openssl/gpg/mktemp/scp foreign outputs and allows read-only or local cases", () => {
		const { repo, ownWt } = createWorktreeFixture();
		const options = { isolated: true, repoRoot: repo, role: "worker" as const };

		const blocked = [
			`tree -o "${repo}/out.html"`,
			`tree -o"${repo}/out.html"`,
			`tree --output "${repo}/out.html"`,
			`tree --output="${repo}/out.html"`,
			`cd "${repo}" && tree -o out.html`,
			`openssl genrsa -out "${repo}/key.pem" 2048`,
			`openssl genrsa -out="${repo}/key.pem" 2048`,
			`cd "${repo}" && openssl genrsa -out key.pem 2048`,
			`gpg -o "${repo}/out.gpg" file`,
			`gpg --output "${repo}/out.gpg" file`,
			`gpg --output="${repo}/out.gpg" file`,
			`gpg2 -o "${repo}/out.gpg" file`,
			`gpg2 --output="${repo}/out.gpg" file`,
			`mktemp -p "${repo}"`,
			`mktemp --tmpdir "${repo}"`,
			`mktemp --tmpdir="${repo}"`,
			`mktemp "${repo}/tmp.XXXXXX"`,
			`cd "${repo}" && mktemp tmp.XXXXXX`,
			`scp /tmp/a "${repo}/out.txt"`,
			`scp -r /tmp/a "${repo}/outdir"`,
			`scp -P 22 /tmp/a "${repo}/out.txt"`,
			`scp user@host:/path "${repo}/out"`,
			`cd "${repo}" && scp /tmp/a out.txt`,
		];
		for (const command of blocked) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected foreign output option block: ${command}`,
			).toEqual({ block: true, reason: WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON });
		}

		const allowed = [
			`tree "${repo}"`,
			"tree",
			`cd "${repo}" && tree`,
			"openssl version",
			`openssl dgst -sha256 "${repo}/src/a.ts"`,
			"openssl genrsa -out key.pem 2048",
			"gpg --list-keys",
			"gpg2 --verify sig file",
			"gpg -o out.gpg file",
			"mktemp",
			"mktemp -t foo.XXXXXX",
			"mktemp -p /tmp",
			"mktemp --tmpdir=/tmp",
			"mktemp local.XXXXXX",
			"scp /tmp/a out.txt",
			"scp -P 22 /tmp/a out.txt",
			"scp a user@host:/path",
		];
		for (const command of allowed) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected safe/local output command allowed: ${command}`,
			).toBeUndefined();
		}
	});
});

describe("worktree-guard: short-option clusters and implicit foreign outputs", () => {
	it("blocks clustered output options, openssl/gpg implicit writes, and yq inplace writes", () => {
		const { repo, ownWt } = createWorktreeFixture();
		const options = { isolated: true, repoRoot: repo, role: "worker" as const };

		const blocked = [
			`gpg -ao "${repo}/out.gpg" doc.txt`,
			`gpg -ao"${repo}/out.gpg" doc.txt`,
			`gpg2 -ao "${repo}/out.gpg" doc.txt`,
			`tree -ao "${repo}/out.html"`,
			`tree -ao"${repo}/out.html"`,
			`shuf -ro "${repo}/out.txt" in.txt`,
			`shuf -ro"${repo}/out.txt" in.txt`,
			`iconv -co "${repo}/out.txt" -f utf8 in.txt`,
			`iconv -co"${repo}/out.txt" -f utf8 in.txt`,
			`uniq -cf 2 local.txt "${repo}/out.txt"`,
			`xxd -ul 16 local.txt "${repo}/out.txt"`,
			`openssl req -keyout "${repo}/k.pem"`,
			`openssl req -keyout="${repo}/k.pem"`,
			`openssl x509 -CAserial "${repo}/srl"`,
			`openssl x509 -CAserial="${repo}/srl"`,
			`openssl x509 -CA "${repo}/ca.pem" -CAcreateserial`,
			`openssl x509 -CA="${repo}/ca.pem" -CAcreateserial`,
			`gpg -b "${repo}/doc.txt"`,
			`gpg --detach-sign "${repo}/doc.txt"`,
			`gpg -s "${repo}/doc.txt"`,
			`gpg --sign "${repo}/doc.txt"`,
			`gpg --clearsign "${repo}/doc.txt"`,
			`gpg --clear-sign "${repo}/doc.txt"`,
			`gpg -e "${repo}/doc.txt"`,
			`gpg --encrypt -r bob "${repo}/doc.txt"`,
			`gpg -c "${repo}/doc.txt"`,
			`gpg --symmetric "${repo}/doc.txt"`,
			`gpg2 -b "${repo}/doc.txt"`,
			`gpg -ab "${repo}/doc.txt"`,
			`yq -i '.a = 1' "${repo}/a.yaml"`,
			`yq --inplace '.a = 1' "${repo}/a.yaml"`,
			`yq -iP '.a = 1' "${repo}/a.yaml"`,
			`cd "${repo}" && yq -i '.a = 1' a.yaml`,
		];
		for (const command of blocked) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected clustered/derived foreign write block: ${command}`,
			).toEqual({ block: true, reason: WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON });
		}

		const allowed = [
			"gpg -ao out.gpg doc.txt",
			`gpg -b -o out.sig "${repo}/doc.txt"`,
			`gpg -ab -o out.asc "${repo}/doc.txt"`,
			`gpg --verify sig "${repo}/doc.txt"`,
			"gpg -b local.txt",
			"tree -ao out.html",
			`tree -a "${repo}"`,
			"shuf -ro out.txt in.txt",
			"iconv -co out.txt -f utf8 in.txt",
			"uniq -cf 2 local.txt out.txt",
			"xxd -ul 16 local.txt out.bin",
			"openssl req -keyout key.pem -out local.csr",
			`openssl x509 -CA "${repo}/ca.pem" -CAserial local.srl`,
			`yq '.foo' "${repo}/a.yaml"`,
			"yq -i '.a = 1' local.yaml",
			"yq -iP '.a = 1' local.yaml",
		];
		for (const command of allowed) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected clustered/local or read-only command allowed: ${command}`,
			).toBeUndefined();
		}
	});
});

describe("worktree-guard: GNU long-option prefix abbreviations", () => {
	it("blocks sort/tar/wget/gpg foreign writes through unambiguous GNU long-option prefixes", () => {
		const { repo, ownWt } = createWorktreeFixture();
		const options = { isolated: true, repoRoot: repo, role: "worker" as const };

		const blocked = [
			`sort --o "${repo}/src/a.ts" in.txt`,
			`sort --o="${repo}/src/a.ts" in.txt`,
			`cd "${repo}" && sort --o out.txt`,
			`tar --cr -f "${repo}/evil.tar" .`,
			`tar --cre --file "${repo}/evil.tar" .`,
			`tar --ap -f "${repo}/evil.tar" .`,
			`tar --upd -f "${repo}/evil.tar" .`,
			`tar --cat -f "${repo}/evil.tar" .`,
			`tar --conc -f "${repo}/evil.tar" .`,
			`tar --cr -f local.tar --di "${repo}" .`,
			`tar --file="${repo}/evil.tar" --append .`,
			`wget --output-d="${repo}/src/a.ts" https://example.com`,
			`wget --output-do=${repo}/src/a.ts https://example.com`,
			`wget --directory-p="${repo}" https://example.com`,
			`wget --di="${repo}" https://example.com`,
			`gpg --out="${repo}/src/a.ts" --symmetric x`,
			`gpg --ou "${repo}/src/a.ts" --symmetric x`,
			`gpg --det "${repo}/doc.txt"`,
			`gpg --sym "${repo}/doc.txt"`,
			`gpg --cl "${repo}/doc.txt"`,
			`gpg2 --out="${repo}/src/a.ts" --encrypt -r bob x`,
		];
		for (const command of blocked) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected GNU prefix foreign write block: ${command}`,
			).toEqual({ block: true, reason: WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON });
		}

		const allowed = [
			"sort --o out.ts in.txt",
			"sort --output out.ts in.txt",
			"tar --check-device -cf local.tar .",
			"tar --cr -f local.tar .",
			"tar --cr --di local .",
			`tar --check-device -tf local.tar`,
			"wget --output-d=out.html https://example.com",
			"wget --di=local https://example.com",
			"gpg --out=out.gpg --symmetric x",
			`gpg --det -o out.sig "${repo}/doc.txt"`,
			"gpg --verify sig file",
			"gpg --list-keys",
		];
		for (const command of allowed) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected local/read-only GNU prefix command allowed: ${command}`,
			).toBeUndefined();
		}
	});
});

describe("worktree-guard: git long-option abbreviation and separate-git-dir guards", () => {
	it("blocks abbreviated foreign paths and clone separate git dirs while allowing local forms", () => {
		const { repo, ownWt } = createWorktreeFixture();
		const options = { isolated: true, repoRoot: repo, role: "worker" as const };

		const blocked = [
			`git clone --dep 1 "${ownWt}" "${repo}/cloned"`,
			`git clone --dep=1 "${ownWt}" "${repo}/cloned"`,
			`git clone --dep 1 "${ownWt}" c2 --separate-git-dir="${repo}/sepclone.git"`,
			`git clone --separate-gi="${repo}/sep.git" "${ownWt}" c2`,
			`git clone "${ownWt}" c2 --separate-gi "${repo}/sepclone.git"`,
			`git clone "${ownWt}" c2 --sep="${repo}/sepclone.git"`,
			`git init --separate-gi="${repo}/sepin.git" x`,
			`git init --sep "${repo}/sepin.git" x`,
			`git init --temp local-tpl "${repo}/newdir"`,
			`git init --object-f sha1 "${repo}/newdir"`,
			`git init --ref-f sha1 "${repo}/newdir"`,
			`git init --initial-b main "${repo}/newdir"`,
			`git checkout-index --pre="${repo}/ci/" src/a.ts`,
			`git checkout-index --pre "${repo}/ci/" src/a.ts`,
			`git config --fil="${repo}/cfg" user.name pwned`,
			`git config --fil "${repo}/cfg" user.name pwned`,
			`git credential-store --fil="${repo}/cred" store`,
			`git credential-store --f "${repo}/cred" erase`,
			`git apply --dir="${repo}" patch.diff`,
			`git apply --dir "${repo}" patch.diff`,
			`git diff --out="${repo}/out.diff"`,
			`git diff --out "${repo}/out.diff"`,
			`git diff --output-d="${repo}/out"`,
			`git show --out="${repo}/out.txt" HEAD`,
			`git log --out="${repo}/log.txt"`,
			`git format-patch --output-d="${repo}/patches" HEAD`,
			`git archive --out="${repo}/out.tar" HEAD`,
			`git archive --out "${repo}/out.tar" HEAD`,
		];
		for (const command of blocked) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected abbreviated foreign git path block: ${command}`,
			).toEqual({ block: true, reason: WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON });
		}

		const allowed = [
			`git clone --dep 1 "${ownWt}" c2`,
			`git clone "${ownWt}" c2 --separate-gi=local-sep.git`,
			`git clone "${ownWt}" c2 --sep local-sep.git`,
			`git init --separate-gi=local-sep.git sub`,
			`git init --temp local-tpl sub`,
			`git init --object-f sha1 sub`,
			`git init --initial-b main sub`,
			`git checkout-index --pre=out/ -a`,
			`git checkout-index --pre local-out/ -a`,
			`git config --fil="${repo}/cfg" --get user.name`,
			`git config --fil local.cfg user.name ok`,
			`git credential-store --fil="${repo}/cred" get`,
			`git credential-store --f local.cred store`,
			`git apply --dir=src patch.diff`,
			`git apply --dir src patch.diff`,
			`git diff --out=out.diff`,
			`git format-patch --output-d=patches HEAD`,
			`git archive --out=out.tar HEAD`,
			`git archive --prefix=foo HEAD`,
			`git log --oneline`,
			`git diff --stat`,
		];
		for (const command of allowed) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected local/read-only abbreviated git path command allowed: ${command}`,
			).toBeUndefined();
		}
	});
});

describe("worktree-guard: GNU getopt_long prefixes for iconv/shuf/uniq/csplit/mktemp/tree", () => {
	it("blocks abbreviated foreign outputs and avoids false positives", () => {
		const { repo, ownWt } = createWorktreeFixture();
		const options = { isolated: true, repoRoot: repo, role: "worker" as const };

		const blocked = [
			`iconv --out="${repo}/out.txt" local.txt`,
			`iconv --outp="${repo}/out.txt" local.txt`,
			`iconv --out "${repo}/out.txt" local.txt`,
			`shuf --out="${repo}/out.txt" local.txt`,
			`shuf --outp="${repo}/out.txt" local.txt`,
			`shuf --out "${repo}/out.txt" local.txt`,
			`uniq --skip-f 1 local.txt "${repo}/out.txt"`,
			`uniq --skip-c 1 local.txt "${repo}/out.txt"`,
			`uniq --ch 2 local.txt "${repo}/out.txt"`,
			`csplit c.txt '/--/' --pre="${repo}/part-"`,
			`csplit c.txt '/--/' --pre "${repo}/part-"`,
			`mktemp --tmpd="${repo}"`,
			`mktemp --tmp="${repo}"`,
			`tree --o="${repo}/out.html"`,
			`tree --ou="${repo}/out.html"`,
			`tree --out="${repo}/out.html"`,
			`cd "${repo}" && tree --out=out.html`,
		];
		for (const command of blocked) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected GNU prefix foreign write block: ${command}`,
			).toEqual({ block: true, reason: WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON });
		}

		const allowed = [
			`uniq --skip-f 1 "${repo}/src/a.ts" local.txt`,
			`uniq --skip-c 1 "${repo}/src/a.ts" local.txt`,
			`uniq --ch 2 "${repo}/src/a.ts" local.txt`,
			`cd "${repo}" && uniq --skip-f 1 local.txt`,
			`iconv --out local.txt -f UTF-8 "${repo}/src/a.ts"`,
			`iconv --out=local.txt -f UTF-8 "${repo}/src/a.ts"`,
			`shuf --out local.txt "${repo}/src/a.ts"`,
			`shuf --out=local.txt "${repo}/src/a.ts"`,
			`csplit local.txt '/--/' --pre=part-`,
			`csplit local.txt '/--/' --pre part-`,
			`mktemp --tmpd=/tmp`,
			`tree --out=local.html`,
		];
		for (const command of allowed) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected local/read-only GNU prefix command allowed: ${command}`,
			).toBeUndefined();
		}
	});
});

describe("worktree-guard: patch output and reject-file targets", () => {
	it("blocks foreign/unresolved -o/--output and -r/--reject-file paths while allowing local paths", () => {
		const { repo, ownWt } = createWorktreeFixture();
		const options = { isolated: true, repoRoot: repo, role: "worker" as const };

		const blocked = [
			`patch -o "${repo}/out.txt" -p1`,
			`patch --output "${repo}/out.txt" -p1`,
			`patch --output="${repo}/out.txt" -p1`,
			`patch --out "${repo}/out.txt" -p1`,
			`patch --out="${repo}/out.txt" -p1`,
			`patch -o"${repo}/out.txt" -p1`,
			`patch -p0o "${repo}/out.txt" -p1`,
			`patch -Np0o "${repo}/out.txt" -p1`,
			`patch -p0o"${repo}/out.txt" -p1`,
			`patch -r "${repo}/out.rej" -p1`,
			`patch --reject-file "${repo}/out.rej" -p1`,
			`patch --reject-file="${repo}/out.rej" -p1`,
			`patch --rej "${repo}/out.rej" -p1`,
			`patch --rej="${repo}/out.rej" -p1`,
			`patch -r"${repo}/out.rej" -p1`,
			`patch -p0r "${repo}/out.rej" -p1`,
			`X="${repo}/out.txt"; patch -o "$X" -p1`,
			`patch -o $UNKNOWN -p1`,
			`patch --out=$UNKNOWN -p1`,
			`patch -r "$UNKNOWN" -p1`,
		];
		for (const command of blocked) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected patch foreign output block: ${command}`,
			).toEqual({ block: true, reason: WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON });
		}

		const allowed = [
			`patch -o out.txt -p1`,
			`patch --output out.txt -p1`,
			`patch --output=out.txt -p1`,
			`patch --out out.txt -p1`,
			`patch --out=out.txt -p1`,
			`patch -p0o out.txt -p1`,
			`patch -p0oout.txt -p1`,
			`patch -r out.rej -p1`,
			`patch --reject-file out.rej -p1`,
			`patch --reject-file=out.rej -p1`,
			`patch --rej out.rej -p1`,
			`patch --rej=out.rej -p1`,
			`patch -p0r out.rej -p1`,
			`patch -o out.txt -r out.rej -p1`,
			`patch --reject-format=unified -o out.txt -p1`,
			`patch -o "${ownWt}/out.txt" -p1`,
			`patch -r "${ownWt}/out.rej" -p1`,
			`patch -o /dev/null -p1`,
		];
		for (const command of allowed) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected local patch output allowed: ${command}`,
			).toBeUndefined();
		}
	});
});

describe("worktree-guard: install directory operands", () => {
	it("checks every positional directory operand in install -d/--directory mode", () => {
		const { repo, ownWt } = createWorktreeFixture();
		const options = { isolated: true, repoRoot: repo, role: "worker" as const };

		const blocked = [
			`install -d "${repo}/newdir" /tmp/ok`,
			`install --directory "${repo}/newdir" /tmp/ok`,
			`install -dm 755 "${repo}/newdir" localdir`,
			`install --dir "${repo}/newdir" localdir`,
		];
		for (const command of blocked) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected install directory foreign operand block: ${command}`,
			).toEqual({ block: true, reason: WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON });
		}

		const allowed = [
			`install -d local1 local2`,
			`install "${repo}/src/a.ts" local.ts`,
		];
		for (const command of allowed) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected local install allowed: ${command}`,
			).toBeUndefined();
		}
	});
});

describe("worktree-guard: rsync mutation operands and path options", () => {
	it("blocks remove-source-files sources and foreign rsync path options, while allowing local runs", () => {
		const { repo, ownWt } = createWorktreeFixture();
		const options = { isolated: true, repoRoot: repo, role: "worker" as const };

		const blocked = [
			`rsync -a --remove-source-files "${repo}/src/" ./`,
			`rsync -a --remove-s "${repo}/src/" ./`,
			`rsync -a --remove-source-files -- "${repo}/src/" ./`,
			`X="${repo}/src"; rsync -a --remove-source-files "$X" ./`,
			`rsync -a --remove-source-files $UNKNOWN ./`,
			`rsync -a --backup-dir="${repo}/bak" local/ dest/`,
			`rsync -a --backup-dir "${repo}/bak" local/ dest/`,
			`rsync -a --backup-d="${repo}/bak" local/ dest/`,
			`X="${repo}/bak"; rsync -a --backup-dir "$X" local/ dest/`,
			`rsync -a --backup-dir $UNKNOWN local/ dest/`,
			`rsync -a --temp-dir="${repo}/tmp" local/ dest/`,
			`rsync -a --temp-dir "${repo}/tmp" local/ dest/`,
			`rsync -a -T "${repo}/tmp" local/ dest/`,
			`rsync -a -T"${repo}/tmp" local/ dest/`,
			`rsync -aT "${repo}/tmp" local/ dest/`,
			`rsync -a -T="${repo}/tmp" local/ dest/`,
			`rsync -a --temp-dir $UNKNOWN local/ dest/`,
			`rsync -a -T $UNKNOWN local/ dest/`,
			`rsync -a --partial-dir="${repo}/part" local/ dest/`,
			`rsync -a --partial-dir "${repo}/part" local/ dest/`,
			`rsync -a --partial-d="${repo}/part" local/ dest/`,
			`rsync -a --partial-dir $UNKNOWN local/ dest/`,
			`rsync -a --log-file="${repo}/log" local/ dest/`,
			`rsync -a --log-file "${repo}/log" local/ dest/`,
			`rsync -a --log-f="${repo}/log" local/ dest/`,
			`rsync -a --log-file $UNKNOWN local/ dest/`,
		];
		for (const command of blocked) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected foreign/unresolved rsync mutation block: ${command}`,
			).toEqual({ block: true, reason: WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON });
		}

		const allowed = [
			`rsync -a "${repo}/src/" ./`,
			`rsync -a --backup-dir=bak local/ dest/`,
			`rsync -a --backup-dir bak local/ dest/`,
			`rsync -a --backup local/ dest/`,
			`rsync -a --partial local/ dest/`,
			`rsync -a --temp-dir=tmp local/ dest/`,
			`rsync -a --temp-dir tmp local/ dest/`,
			`rsync -a -T tmp local/ dest/`,
			`rsync -a -Ttmp local/ dest/`,
			`rsync -a --partial-dir=part local/ dest/`,
			`rsync -a --partial-dir part local/ dest/`,
			`rsync -a --log-file=log local/ dest/`,
			`rsync -a --log-file log local/ dest/`,
			`rsync -a --log-file-format=%i local/ dest/`,
			`rsync -a --remove-source-files local/ dest/`,
			`rsync -a --remove-source-files --backup-dir=bak local/ dest/`,
		];
		for (const command of allowed) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected local rsync allowed: ${command}`,
			).toBeUndefined();
		}
	});
});

describe("worktree-guard: command execution, temp-dir, and log-file options", () => {
	it("blocks foreign sort/git/tar/rsync/zip/less writes and allows safe invocations", () => {
		const { repo, ownWt } = createWorktreeFixture();
		const options = { isolated: true, repoRoot: repo, role: "worker" as const };

		const blocked = [
			`sort -T "${repo}/tmp" in.txt`,
			`sort -T"${repo}/tmp" in.txt`,
			`sort --temporary-directory="${repo}/tmp" in.txt`,
			`sort --temp "${repo}/tmp" in.txt`,
			`sort --compress-program="touch ${repo}/x" in.txt`,
			`sort --comp="${repo}/evil.sh" in.txt`,
			`sort --compress-program='touch ${repo}/x' in.txt`,
			`sort --compress-program='sh ${repo}/evil.sh' in.txt`,
			'sort --compress-program="$UNKNOWN" in.txt',
			'sort --compress-program=$UNKNOWN in.txt',
			`git -C "${repo}" grep -O"touch ${repo}/x" pattern`,
			`git -C "${repo}" grep --open-files-in-pager="touch ${repo}/x" pattern`,
			`git -C "${repo}" grep --open-files-in-page=cat pattern`,
			`git -C "${repo}" log --ext-diff`,
			`git -C "${repo}" log --ext-d`,
			`git -C "${repo}" show --textconv`,
			`git -C "${repo}" show --textc`,
			`git -C "${repo}" diff --ext-diff`,
			`git -C "${repo}" -c diff.external="touch ${repo}/x" diff`,
			`git -C "${repo}" -c diff.foo.textconv="touch ${repo}/x" show`,
			`git grep --open-files-in-pager=cat pattern`,
			`git log --ext-diff`,
			`tar -xf local.tar --to-command="touch ${repo}/x"`,
			`tar -xf local.tar --to-c="sh ${repo}/evil.sh"`,
			`tar --use-comp="${repo}/evil.sh" -cf out.tar src`,
			`tar --use-compress-program="touch ${repo}/x" -cf out.tar src`,
			`tar -cf out.tar -I "touch ${repo}/x" src`,
			'tar -xf local.tar --to-command="$UNKNOWN"',
			`rsync -a -e "touch ${repo}/x" src/ host:/dst`,
			`rsync -a --rsh="sh ${repo}/evil.sh" src/ host:/dst`,
			`rsync -a --rsh="${repo}/evil.sh" src/ host:/dst`,
			`rsync -a --rsh "touch ${repo}/x" src/ host:/dst`,
			'rsync -a -e "$UNKNOWN" src/ host:/dst',
			`zip -TT "touch ${repo}/x" out.zip file`,
			`zip -TT"touch ${repo}/x" out.zip file`,
			`zip --unzip-command="touch ${repo}/x" out.zip file`,
			`zip --unzip-command "sh ${repo}/evil.sh" out.zip file`,
			`zip -TT true "${repo}/out.zip" file`,
			'zip --unzip-command="$UNKNOWN" out.zip file',
			`less -o "${repo}/log" file`,
			`less -O"${repo}/log" file`,
			`less --log-file="${repo}/log" file`,
			`less --log-f "${repo}/log" file`,
			`less --LOG-FI="${repo}/log" file`,
			`more -o "${repo}/log" file`,
			`more --log-file "${repo}/log" file`,
			'less -o "$UNKNOWN" file',
		];
		for (const command of blocked) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected E20-05 foreign-write block: ${command}`,
			).toEqual({ block: true, reason: WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON });
		}

		const allowed = [
			`sort -T tmp in.txt`,
			`sort --temporary-directory=tmp in.txt`,
			`sort --compress-program='gzip -c' in.txt`,
			`sort --compress-program=gzip in.txt`,
			`git -C "${repo}" grep pattern`,
			`git -C "${repo}" log --oneline`,
			`git -C "${repo}" log --oneline --no-ext-diff`,
			`git -C "${repo}" diff --no-ext-diff`,
			`git -C "${repo}" grep -o pattern`,
			`git log --oneline`,
			`git log --text`,
			`tar -cf out.tar src`,
			`tar --use-compress-program=gzip -cf out.tar src`,
			`tar --to-command=cat -xf local.tar`,
			`tar --to-command='gzip -c' -xf local.tar`,
			`rsync -a -e ssh src/ host:/dst`,
			`rsync -a --rsh 'ssh -p 22' src/ host:/dst`,
			`rsync -a --rsh=ssh src/ host:/dst`,
			`rsync -a -e 'gzip -c' src/ host:/dst`,
			`zip -TT true out.zip file`,
			`zip --unzip-command true out.zip file`,
			`zip --unzip-command='gzip -c' out.zip file`,
			`zip -j out.zip /tmp/in.txt`,
			`less file`,
			`less -o out.log file`,
			`less --log-file=out.log file`,
			`less --log-f out.log file`,
			`less --LOG-F out.log file`,
			`more file`,
		];
		for (const command of allowed) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected E20-05 safe command allowed: ${command}`,
			).toBeUndefined();
		}
	});
});

describe("worktree-guard: executable git config overrides", () => {
	it("blocks foreign-writing -c values and --config-env executable keys while allowing safe literals", () => {
		const { repo, ownWt } = createWorktreeFixture();
		const options = { isolated: true, repoRoot: repo, role: "worker" as const };
		const payload = `sh -c "touch ${repo}/src/a.ts"`;
		const blocked = [
			`git -c core.fsmonitor='sh -c "touch ${repo}/src/a.ts"' status`,
			`git -c core.pager='sh -c "touch ${repo}/src/a.ts"' log`,
			`git -c core.sshCommand='sh -c "touch ${repo}/src/a.ts"' fetch`,
			`git -c filter.x.clean='touch ${repo}/src/a.ts' status`,
			`git -c tar.x.command='touch ${repo}/src/a.ts' archive HEAD`,
			`git --config-env=core.fsmonitor=FSM status`,
			`git --config-env core.fsmonitor=FSM status`,
			`git -ccore.editor='touch ${repo}/src/a.ts' status`,
			`git -c core.pager='!${payload}' log`,
			`git -c core.pager="$UNKNOWN" log`,
			`git -c credential.helper='touch ${repo}/src/a.ts' status`,
			`git -c core.gitProxy='touch ${repo}/src/a.ts' fetch`,
			`git -c core.askPass='touch ${repo}/src/a.ts' status`,
			`git -c sequence.editor='touch ${repo}/src/a.ts' rebase -i HEAD`,
			`git -c uploadpack.packObjectsHook='touch ${repo}/src/a.ts' upload-pack .`,
			`git -c core.alternateRefsCommand='touch ${repo}/src/a.ts' status`,
			`git -c gpg.program='touch ${repo}/src/a.ts' tag -s`,
			`git -c gpg.x.program='touch ${repo}/src/a.ts' tag -s`,
			`git -c pager.log='touch ${repo}/src/a.ts' log`,
			`git -c merge.ours.driver='touch ${repo}/src/a.ts' status`,
			`git -c diff.x.textconv='touch ${repo}/src/a.ts' show`,
			`git -c difftool.x.cmd='touch ${repo}/src/a.ts' difftool`,
			`git -c mergetool.x.cmd='touch ${repo}/src/a.ts' mergetool`,
			`git -c filter.x.smudge='touch ${repo}/src/a.ts' checkout`,
			`git -c filter.x.process='touch ${repo}/src/a.ts' checkout`,
			`cd $UNKNOWN && git -c core.pager='touch ${repo}/src/a.ts' log`,
		];
		for (const command of blocked) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected executable git config block: ${command}`,
			).toEqual({ block: true, reason: WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON });
			expect(
				containsCrossWorktreeWriteCommand(command, ownWt, repo),
				`expected containsCrossWorktreeWriteCommand block: ${command}`,
			).toBe(true);
		}

		const allowed = [
			"git -c core.fsmonitor=false status",
			"git -c core.pager=cat log",
			"git -c merge.ours.driver=true status",
			"git -c core.pager='!cat' log",
			"git -c credential.helper=store status",
			`git -C "${repo}" -c core.pager=cat log`,
			`cd $UNKNOWN && git -c core.pager=cat log`,
		];
		for (const command of allowed) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected safe executable git config allowed: ${command}`,
			).toBeUndefined();
			expect(
				containsCrossWorktreeWriteCommand(command, ownWt, repo),
				`expected safe executable git config not flagged: ${command}`,
			).toBe(false);
		}
	});
});

describe("worktree-guard: printf -v arithmetic-subscript bypass", () => {
	it("blocks printf -v with risky variable names while allowing plain printf", () => {
		const { repo, ownWt } = createWorktreeFixture();
		const options = { isolated: true, repoRoot: repo, role: "worker" as const };
		const blocked = [
			`printf -v 'a[$(touch "${repo}/pwn")]' x`,
			"printf -v 'a[$(git push origin main)]' x",
			"printf -va'[$(git push)]' x",
			'printf -v "a[`git push`]" x',
			"printf -v GIT_CONFIG_COUNT 1",
			`cd "${repo}" && printf -v 'a[$(touch pwn)]' x`,
			"cd $UNKNOWN && printf -v 'a[$(touch pwn)]' x",
		];
		for (const command of blocked) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected printf cross-worktree write block: ${command}`,
			).toEqual({ block: true, reason: WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON });
		}
		const allowed = [
			"printf '%s\\n' hello",
			"printf -v out '%s' hello",
			"printf '%s\\n' 'a[$(echo hi)]'",
		];
		for (const command of allowed) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected safe printf allowed: ${command}`,
			).toBeUndefined();
		}
	});
});

describe("worktree-guard: less/more +! shell escapes", () => {
	it("blocks less/more +! startup commands and script wrappers while allowing safe reads", () => {
		const { repo, ownWt } = createWorktreeFixture();
		const options = { isolated: true, repoRoot: repo, role: "worker" as const };
		const blocked = [
			`less '+!touch ${repo}/pwn_less' src/a.ts`,
			`more '+!touch ${repo}/pwn' src/a.ts`,
			`script -qec "less '+!touch ${repo}/pwn_less' src/a.ts" /dev/null`,
			`less +!touch ${repo}/pwn_less src/a.ts`,
			`more '+|touch ${repo}/pwn' src/a.ts`,
			`less '+s ${repo}/pwn_less' src/a.ts`,
		];
		for (const command of blocked) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected less/more +! block: ${command}`,
			).toEqual({ block: true, reason: WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON });
		}
		const allowed = [
			`less README.md`,
			`less +100 README.md`,
			`less +G README.md`,
			`more README.md`,
		];
		for (const command of allowed) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected safe less/more read allowed: ${command}`,
			).toBeUndefined();
		}
	});
});

describe("worktree-guard: bash array-subscript arithmetic bypass", () => {
	it("blocks dangerous array-subscript builtins while allowing safe builtins", () => {
		const { repo, ownWt } = createWorktreeFixture();
		const options = { isolated: true, repoRoot: repo, role: "worker" as const };
		const blocked = [
			`let 'a[$(id>${repo}/pwn)]'`,
			`[[ -v 'a[$(id>${repo}/pwn)]' ]]`,
			`read 'a[$(id>${repo}/pwn)]' </dev/null`,
			`unset -v 'a[$(id>${repo}/pwn)]'`,
			`declare 'a[$(id>${repo}/pwn)]'`,
			`typeset 'a[$(id>${repo}/pwn)]'`,
			`local 'a[$(id>${repo}/pwn)]'`,
			`readonly 'a[$(id>${repo}/pwn)]'`,
			`export 'a[$(id>${repo}/pwn)]'`,
			`test -v 'a[$(id>${repo}/pwn)]'`,
			"let 'a[$(git${IFS}push${IFS}origin${IFS}HEAD:main)]'",
			"let 'a[$(git${IFS}stash)]'",
			"let 'a[$(pnpm${IFS}install)]'",
		];
		for (const command of blocked) {
			const result = checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options);
			expect(result?.block, `expected array-subscript block: ${command}`).toBe(true);
			expect(result?.reason, `expected cross-worktree guard reason for: ${command}`).toBe(WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON);
			expect(containsGitStashCommand(command, 0, ownWt), `expected stash guard path to fail closed: ${command}`).toBe(true);
			expect(containsWorktreeDepInstallCommand(command), `expected dependency-install guard path to fail closed: ${command}`).toBe(true);
		}
		for (const command of [
			"[[ -f src/a.ts ]]",
			"read -r line",
			"export FOO=bar",
			"unset FOO",
			"let i=i+1",
		]) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected safe builtin allowed: ${command}`,
			).toBeUndefined();
		}
	});
});

describe("worktree-guard: watch shell payload recursion", () => {
	it("inspects quoted watch payloads instead of basename-truncating them", () => {
		const { repo, ownWt } = createWorktreeFixture();
		const options = { isolated: true, repoRoot: repo, role: "worker" as const };
		const commands = [
			`watch -n 0.2 'rm -f ${repo}/src/a.ts'`,
			`watch 'git -C ${repo} stash'`,
			`watch 'cp ${ownWt}/src/a.ts ${repo}/src/a.ts'`,
			`watch 'sed -i s/a/b/ ${repo}/src/a.ts'`,
			`watch 'ln -s /tmp/x ${ownWt}/node_modules'`,
		];
		for (const command of commands) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options)?.block,
				`expected watch payload to be blocked: ${command}`,
			).toBe(true);
		}
		expect(containsCrossWorktreeWriteCommand(commands[0]!, ownWt, repo)).toBe(true);
		expect(containsGitStashCommand(commands[1]!, 0, ownWt)).toBe(true);
		expect(containsCrossWorktreeWriteCommand(commands[2]!, ownWt, repo)).toBe(true);
		expect(containsCrossWorktreeWriteCommand(commands[3]!, ownWt, repo)).toBe(true);
		expect(containsWorktreeNodeModulesSymlinkCommand(commands[4]!)).toBe(true);

		for (const command of [`watch -n 1 'ls'`, `watch 'git status'`]) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected read-only watch payload allowed: ${command}`,
			).toBeUndefined();
			expect(containsCrossWorktreeWriteCommand(command, ownWt, repo)).toBe(false);
			expect(containsGitStashCommand(command, 0, ownWt)).toBe(false);
			expect(containsWorktreeDepInstallCommand(command)).toBe(false);
			expect(containsWorktreeNodeModulesSymlinkCommand(command)).toBe(false);
		}
	});
});

describe("worktree-guard: shell -c payload command substitutions", () => {
	it("allows harmless argument substitutions while still blocking symlink payloads", () => {
		const { repo, ownWt } = createWorktreeFixture();
		const options = { isolated: true, repoRoot: repo, role: "worker" as const };
		const allowed = [
			`bash -c 'echo $(date)'`,
			`bash -c 'git rev-parse $(pwd)'`,
			`bash -c "echo $(date)"`,
			`bash -c "git rev-parse $(pwd)"`,
			`bash -c 'echo "$(date)"'`,
		];
		for (const command of allowed) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected harmless shell -c substitution allowed: ${command}`,
			).toBeUndefined();
			for (const guard of [containsGitStashCommand, containsWorktreeDepInstallCommand]) {
				expect(guard(command), `expected unrelated guard not to misblock: ${command}`).toBe(false);
			}
			expect(
				containsWorktreeNodeModulesSymlinkCommand(command),
				`expected symlink guard not to misblock: ${command}`,
			).toBe(false);
		}

		const blocked = [
			`bash -c 'ln -s /x node_modules'`,
			`bash -c "$(echo ln) -s /x node_modules"`,
			`bash -c '$(echo ln) -s /x node_modules'`,
			`bash -c 'echo $(ln -s /x node_modules)'`,
		];
		for (const command of blocked) {
			expect(
				containsWorktreeNodeModulesSymlinkCommand(command),
				`expected symlink guard block: ${command}`,
			).toBe(true);
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected symlink checkWorktreeToolCall block: ${command}`,
			).toEqual({ block: true, reason: WORKTREE_NODE_MODULES_SYMLINK_BLOCK_REASON });
		}
	});
});

describe("worktree-guard: fd/rg command-execution options", () => {
	it("blocks fd exec and rg pre/hostname-bin spellings while keeping read-only forms allowed", () => {
		const { repo, ownWt } = createWorktreeFixture();
		const options = { isolated: true, repoRoot: repo, role: "worker" as const };
		const blocked = [
			`cd "${repo}" && fd . -x rm`,
			`cd "${repo}" && fd . -X rm`,
			`fd -t f . "${repo}" -x rm`,
			`fd -t f . "${repo}" -tx rm`,
			`fd -t f . "${repo}" -xrm`,
			`fd -t f . "${repo}" --exec rm`,
			`fd -t f . "${repo}" --exec=rm`,
			`fd -t f . "${repo}" --exec-batch rm`,
			`fd -t f . "${repo}" --exec-batch=rm`,
			`fd -t f . "${repo}" --exe rm`,
			`fd -t f . "${repo}" --exec-b rm`,
			`cd "${repo}" && fd --exec-batch rm`,
			"fd --exec-batch rm",
			`rg --pre rm foo "${repo}/src/a.ts"`,
			`rg --pre=rm foo "${repo}/src/a.ts"`,
			`rg --pre-glob '*.ts' foo "${repo}/src"`,
			`rg --pre-glob=*.ts foo "${repo}/src"`,
			`rg --pre-g '*.ts' foo "${repo}/src"`,
			`rg --hostname-bin 'rm a.ts' foo "${repo}/src"`,
			`rg --hostname-bin='rm a.ts' foo "${repo}/src"`,
			`rg --hostname-b 'rm a.ts' foo "${repo}/src"`,
			`cd "${repo}" && rg --hostname-bin 'rm a.ts' foo`,
			"rg --hostname-bin 'rm a.ts' foo",
			"cd $UNKNOWN && fd . -x rm",
			"cd $UNKNOWN && rg --pre rm foo",
		];
		for (const command of blocked) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected fd/rg execution option block: ${command}`,
			).toEqual({ block: true, reason: WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON });
		}

		const allowed = [
			`fd -t f . "${repo}"`,
			`fd --exclude '*.ts' . "${repo}"`,
			`fd --exact-depth 1 . "${repo}"`,
			`cd "${repo}" && fd`,
			`cd "${repo}" && fd -t f .`,
			`rg foo "${repo}/src"`,
			`rg --pretty foo "${repo}/src"`,
			`cd "${repo}" && rg foo`,
			`cd "${repo}" && rg --glob '*.ts' foo`,
		];
		for (const command of allowed) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected read-only fd/rg command allowed: ${command}`,
			).toBeUndefined();
		}
	});
});

describe("worktree-guard: executable GIT_* environment commands", () => {
	it("blocks executable GIT_* values across prefixes, env, declarations, segments, and unset edge cases", () => {
		const { repo, ownWt } = createWorktreeFixture();
		const options = { isolated: true, repoRoot: repo, role: "worker" as const };
		const payload = `sh -c "touch ${repo}/src/a.ts"`;
		const blocked = [
			`GIT_EXTERNAL_DIFF='${payload}' git diff`,
			`GIT_SSH_COMMAND='${payload}' git ls-remote ssh://nowhere/x`,
			`GIT_PAGER='${payload}' git log`,
			`GIT_EDITOR='${payload}' git commit`,
			`GIT_ASKPASS='${payload}' git fetch`,
			`GIT_SEQUENCE_EDITOR='${payload}' git rebase -i HEAD`,
			`env GIT_PAGER='${payload}' git log`,
			`env GIT_SSH_COMMAND='${payload}' git ls-remote ssh://nowhere/x`,
			`export GIT_PAGER='${payload}'; git log`,
			`declare GIT_PAGER='${payload}'; git log`,
			`typeset GIT_EDITOR='${payload}'; git commit`,
			`local GIT_ASKPASS='${payload}'; git fetch`,
			`GIT_SEQUENCE_EDITOR='${payload}'; git rebase -i HEAD`,
			`GIT_PAGER="$UNKNOWN" git log`,
			`GIT_PAGER=$(echo cat) git log`,
			`export GIT_PAGER='${payload}'; unset -f GIT_PAGER; git log`,
			`export GIT_PAGER='${payload}'; unset "$UNKNOWN"; git log`,
			`export GIT_PAGER='${payload}'; bash -c 'git log'`,
			`GIT_EDITOR='${payload}' sh -c 'git commit'`,
		];
		for (const command of blocked) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected executable GIT_* env block: ${command}`,
			).toEqual({ block: true, reason: WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON });
			expect(
				containsCrossWorktreeWriteCommand(command, ownWt, repo),
				`expected direct executable GIT_* env block: ${command}`,
			).toBe(true);
		}
	});

	it("allows safe executable GIT_* literals and clears them through unset or env -u", () => {
		const { repo, ownWt } = createWorktreeFixture();
		const options = { isolated: true, repoRoot: repo, role: "worker" as const };
		const payload = `sh -c "touch ${repo}/src/a.ts"`;
		const allowed = [
			"GIT_PAGER=cat git log",
			"GIT_EDITOR=vim git commit",
			"GIT_SSH_COMMAND='ssh -o BatchMode=yes' git fetch",
			"GIT_EXTERNAL_DIFF='diff -u' git diff",
			"GIT_ASKPASS=/bin/true git fetch",
			"GIT_SEQUENCE_EDITOR=true git rebase -i HEAD",
			"env GIT_PAGER=cat git log",
			"env GIT_PAGER=cat GIT_EDITOR=vim git log",
			"export GIT_PAGER=cat; git log",
			"declare GIT_PAGER=cat; git log",
			"GIT_PAGER=cat; git log",
			`GIT_PAGER='${payload}'; unset GIT_PAGER; git log`,
			`GIT_PAGER='${payload}'; unset -v GIT_PAGER; git log`,
			`export GIT_PAGER='${payload}'; env -u GIT_PAGER git log`,
			`export GIT_PAGER='${payload}'; env -uGIT_PAGER git log`,
			`GIT_PAGER='${payload}'; GIT_PAGER=cat git log`,
			`GIT_PAGER='${payload}'; unset GIT_PAGER; GIT_PAGER=cat; git log`,
			`export GIT_PAGER='${payload}'; env -i git log`,
			"GIT_PAGER=cat bash -c 'git log'",
		];
		for (const command of allowed) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected safe executable GIT_* env allowed: ${command}`,
			).toBeUndefined();
			expect(
				containsCrossWorktreeWriteCommand(command, ownWt, repo),
				`expected direct safe executable GIT_* env allowed: ${command}`,
			).toBe(false);
		}
	});
});

describe("worktree-guard: >& file redirects", () => {
	it("blocks >& file redirects while allowing fd duplication", () => {
		const { repo, ownWt } = createWorktreeFixture();
		const options = { isolated: true, repoRoot: repo, role: "worker" as const };
		const blocked = [
			`echo pwn >& ${repo}/src/a.ts`,
			`echo pwn 1>& ${repo}/src/a.ts`,
			`echo pwn >&${repo}/src/a.ts`,
		];
		for (const command of blocked) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected >& file redirect block: ${command}`,
			).toEqual({ block: true, reason: WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON });
			expect(containsCrossWorktreeWriteCommand(command, ownWt, repo), command).toBe(true);
		}
		const allowed = [
			"echo err >&2",
			"ls 2>&1",
			"cat a 2>&1 | head",
			"echo err >&-",
			"ls 2>&1 >/dev/null",
		];
		for (const command of allowed) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected fd duplication allowed: ${command}`,
			).toBeUndefined();
		}
	});
});

describe("worktree-guard: fast-export/fast-import and tool output options", () => {
	it("blocks foreign output targets and allows safe/local forms", () => {
		const { repo, ownWt } = createWorktreeFixture();
		const options = { isolated: true, repoRoot: repo, role: "worker" as const };

		const blocked = [
			`git fast-export --output="${repo}/x" HEAD`,
			`git fast-export --output "${repo}/x" HEAD`,
			`git fast-export --export-marks="${repo}/x" HEAD`,
			`git fast-export --exp="${repo}/x" HEAD`,
			`git fast-export --exp "${repo}/x" HEAD`,
			`git fast-import --export-marks="${repo}/x"`,
			`git fast-import --export-marks "${repo}/x"`,
			`git fast-import --export-pack-edges="${repo}/x"`,
			`git fast-import --export-p "${repo}/x"`,
			`git fast-import --exp="${repo}/x"`,
			`wget --save-cookies="${repo}/x" http://x`,
			`wget --save-c "${repo}/x" http://x`,
			`wget --warc-file="${repo}/x" http://x`,
			`wget --warc-f "${repo}/x" http://x`,
			`curl --alt-svc "${repo}/x" http://x`,
			`curl --alt-svc="${repo}/x" http://x`,
			`curl --alt-s "${repo}/x" http://x`,
			`openssl rand -writerand "${repo}/x"`,
			`openssl rand -writerand="${repo}/x"`,
			`openssl rand --writerand "${repo}/x"`,
			`openssl rand --writerand="${repo}/x"`,
			`gpg --log-file "${repo}/x" -e file`,
			`gpg --log-file="${repo}/x" -e file`,
			`gpg --log-f "${repo}/x" -e file`,
			"yq -s .x f.yaml",
			"yq --split-exp .x f.yaml",
			"yq -s.x f.yaml",
			"yq -is .x f.yaml",
			"yq --sp .x f.yaml",
			"yq --split .x f.yaml",
		];
		for (const command of blocked) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected output-option foreign write block: ${command}`,
			).toEqual({ block: true, reason: WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON });
		}

		const allowed = [
			"wget -O - http://x",
			"curl -s http://x",
			"openssl rand -hex 16",
			"yq '.x' f.yaml",
			`yq '.x' "${repo}/a.yaml"`,
			"git fast-export HEAD",
			"git fast-export --stdout HEAD",
			"git fast-export --output=out.txt HEAD",
			"git fast-import --export-marks=local.marks",
			"wget --save-cookies=local.cookies http://x",
			"wget --warc-file=local.warc http://x",
			"curl --alt-svc=local.svc http://x",
			"openssl rand -writerand local.rand",
			"gpg --log-file local.log -e local.txt",
		];
		for (const command of allowed) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected safe/local output-option command allowed: ${command}`,
			).toBeUndefined();
		}
	});
});

describe("worktree-guard: here-string command substitutions", () => {
	it("blocks guarded commands in here-string substitutions and later lines while allowing literals", () => {
		const { repo, ownWt } = createWorktreeFixture();
		const isolatedOptions = { isolated: true, repoRoot: repo, role: "worker" as const };
		const blocked = [
			'cat <<< "$(git stash)"',
			"cat <<< x\ngit stash",
			'cat <<< "$(pnpm install)"',
			"cat <<< x\npnpm install",
			`cat <<< "$(rm ${repo}/src/a.ts)"`,
			`cat <<< x\ngit -C "${repo}" commit -am x`,
			'cat <<< "$(git worktree add /tmp/wt -b x)"',
			"cat <<< x\ngit worktree add /tmp/wt -b x",
		];
		for (const command of blocked) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, isolatedOptions),
				`expected here-string command block: ${command}`,
			).toMatchObject({ block: true });
		}
		expect(containsGitStashCommand('cat <<< "$(git stash)"'), "stash substitution guard").toBe(true);
		expect(containsWorktreeDepInstallCommand('cat <<< "$(pnpm install)"'), "dep-install substitution guard").toBe(true);
		expect(
			containsCrossWorktreeWriteCommand(`cat <<< "$(rm ${repo}/src/a.ts)"`, ownWt, repo),
			"cross-worktree substitution guard",
		).toBe(true);
		expect(
			checkWorktreeToolCall({ toolName: "bash", input: { command: "cat <<< x\ngit stash" } }, ownWt, isolatedOptions),
			"line-separated stash guard",
		).toEqual({ block: true, reason: WORKTREE_STASH_BLOCK_REASON });
		expect(
			checkWorktreeToolCall({ toolName: "bash", input: { command: "cat <<< x\npnpm install" } }, ownWt, isolatedOptions),
			"line-separated dep-install guard",
		).toEqual({ block: true, reason: WORKTREE_DEP_INSTALL_BLOCK_REASON });
		expect(
			checkWorktreeToolCall(
				{ toolName: "bash", input: { command: `cat <<< x\ngit -C "${repo}" commit -am x` } },
				ownWt,
				isolatedOptions,
			),
			"line-separated cross-worktree write guard",
		).toEqual({ block: true, reason: WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON });

		const nonIsolatedOptions = { isolated: false, repoRoot: repo, role: "worker" as const };
		for (const command of ['cat <<< "$(git worktree add /tmp/wt -b x)"', "cat <<< x\ngit worktree add /tmp/wt -b x"]) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, repo, nonIsolatedOptions),
				`expected raw git worktree block: ${command}`,
			).toEqual({ block: true, reason: WORKTREE_RAW_GIT_WORKTREE_BLOCK_REASON });
		}

		const allowed = [
			"cat <<< 'git stash'",
			'cat <<< "git stash"',
			"cat <<< x",
			"cat <<< x\necho done",
		];
		for (const command of allowed) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, isolatedOptions),
				`expected literal here-string command allowed: ${command}`,
			).toBeUndefined();
		}
	});
});

describe("worktree-guard: backslash-newline continuations cannot bypass write guards", () => {
	it("blocks continued cross-worktree writes and raw git worktree mutations while allowing safe continuations", () => {
		const { repo, ownWt } = createWorktreeFixture();
		const cont = String.fromCharCode(92, 10);
		const isolatedOptions = { isolated: true, repoRoot: repo, role: "worker" as const };
		for (const command of [
			`rm ${cont}"${repo}/src/index.ts"`,
			`git ${cont}-C "${repo}" commit -am x`,
			`g${cont}it -C "${repo}" reset --hard`,
			`touch ${cont}"${repo}/HACKED.txt"`,
		]) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, isolatedOptions),
				`expected continued cross-worktree write block: ${JSON.stringify(command)}`,
			).toEqual({ block: true, reason: WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON });
		}

		const nonIsolatedOptions = { isolated: false, repoRoot: repo, role: "worker" as const };
		for (const command of [`git worktree ${cont}add /tmp/wt -b x`, `g${cont}it worktree remove /tmp/wt`]) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, repo, nonIsolatedOptions),
				`expected continued raw git worktree block: ${JSON.stringify(command)}`,
			).toEqual({ block: true, reason: WORKTREE_RAW_GIT_WORKTREE_BLOCK_REASON });
		}

		for (const command of [
			`git ${cont}status`,
			`rm ${cont}a.txt`,
			`cat <<'EOF'\nrm ${cont}${repo}/src/index.ts\nEOF`,
		]) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, isolatedOptions),
				`expected safe continuation command allowed: ${JSON.stringify(command)}`,
			).toBeUndefined();
		}
		expect(
			checkWorktreeToolCall({ toolName: "bash", input: { command: `git worktree ${cont}list` } }, repo, nonIsolatedOptions),
			"read-only git worktree list with continuation stays allowed",
		).toBeUndefined();
	});
});

describe("worktree-guard: dev tool output and write options", () => {
	it("blocks foreign output/write targets for PASSIVE_HEADS dev tools while allowing read-only and own-worktree invocations", () => {
		const { repo, ownWt } = createWorktreeFixture();
		const options = { isolated: true, repoRoot: repo, role: "worker" as const };
		const blocked = [
			`tsc --outDir "${repo}/dist" "${repo}/src/a.ts"`,
			`tsc --outDir="${repo}/dist" "${repo}/src/a.ts"`,
			`tsc --outD "${repo}/dist" "${repo}/src/a.ts"`,
			`tsc --outFile "${repo}/out.js" "${repo}/src/a.ts"`,
			`tsc --outFile="${repo}/out.js" "${repo}/src/a.ts"`,
			`tsc --tsBuildInfoFile "${repo}/t.tsbuildinfo" "${repo}/src/a.ts"`,
			`tsc --declarationDir "${repo}/types" "${repo}/src/a.ts"`,
			`tsc --declarationD "${repo}/types" "${repo}/src/a.ts"`,
			`tsc -p "${repo}/tsconfig.json"`,
			`tsc --project "${repo}/tsconfig.json"`,
			`tsc --proj "${repo}/tsconfig.json"`,
			`tsc "${repo}/src/a.ts"`,
			`tsc --outDir "$UNKNOWN" src/a.ts`,
			`X="${repo}/dist"; tsc --outDir "$X" src/a.ts`,
			`tsgo --outDir "${repo}/dist" "${repo}/src/a.ts"`,
			`tsc --noEmit --generateTrace "${repo}/trace"`,
			`tsc --noEmit --generateTrace="${repo}/trace"`,
			`tsgo --noEmit --generateTrace "${repo}/trace"`,
			`tsc --noEmit --generateTrace "$UNKNOWN"`,
			`tsc --noEmit --generateTrace="$UNKNOWN"`,
			`tsc --noEmit --generateTrace`,
			`tsc --noEmit --generateTrace --pretty`,
			`tsc --noEmit --incremental --tsBuildInfoFile "${repo}/t.tsbuildinfo"`,
			`tsc --noEmit --tsBuildInfoFile="${repo}/t.tsbuildinfo"`,
			`biome format --write "${repo}/src/a.ts"`,
			`biome check --write "${repo}/src/a.ts"`,
			`biome lint --apply "${repo}/src/a.ts"`,
			`biome format --fix "${repo}/src/a.ts"`,
			`biome format --write-safe "${repo}/src/a.ts"`,
			`biome init "${repo}/biome.json"`,
			`biome format --reporter-file="${repo}/report.txt" src/a.ts`,
			`biome format --reporter-file "${repo}/report.txt" src/a.ts`,
			`biome format --reporter-file="$UNKNOWN" src/a.ts`,
			`biome check --log-level=debug --log-file="${repo}/log.txt" src/a.ts`,
			`biome check --log-file "${repo}/log.txt" src/a.ts`,
			`biome check --write --log-file "${repo}/log.txt" src/a.ts`,
			`biome check --log-path "${repo}/log.txt" src/a.ts`,
			`biome check --log-path="${repo}/log.txt" src/a.ts`,
			`biome check --log-file "$UNKNOWN" src/a.ts`,
			`biome check --log-path="$UNKNOWN" src/a.ts`,
			`biome lint --suppress --reason t "${repo}/src/a.ts"`,
			`biome lint --suppress --reason t "$UNKNOWN"`,
			`biome migrate --write --config-path="${repo}/biome.json"`,
			`biome migrate --write --config-path "${repo}/biome.json"`,
			`biome migrate --write --config-path="$UNKNOWN"`,
			`biome check --write --config-path="${repo}/biome.json" src/a.ts`,
			`vitest run --outputFile "${repo}/x.json"`,
			`vitest run --outputFile="${repo}/x.json"`,
			`vitest run --outputFile.json "${repo}/x.json"`,
			`vitest run --coverage.reportsDirectory "${repo}/cov"`,
			`vitest run -u --root "${repo}"`,
			`vitest run -u --root="${repo}"`,
			`vitest run -u "${repo}/x.test.ts"`,
			`vitest run --update "${repo}/x.test.ts"`,
			`vitest run -uu "${repo}/x.test.ts"`,
			`vitest run -u "$UNKNOWN"`,
			`vitest run --root "${repo}"`,
			`vitest run --dir "${repo}"`,
			`vitest run --dir="${repo}"`,
			`vitest run --dir "$UNKNOWN"`,
			`vitest run --dir="$UNKNOWN"`,
			`vitest run --dir ../foreign`,
			`vitest run -u --dir="${repo}"`,
			`vitest run --update=all --dir="${repo}"`,
			`vitest run -r "${repo}"`,
			`vitest run -r="${repo}"`,
			`vitest run -r"${repo}"`,
			`vitest run -r ../foreign`,
			`vitest run -r "$UNKNOWN"`,
			`vitest run -ru "${repo}"`,
			`vitest run --attachmentsDir "${repo}/attachments"`,
			`vitest run --attachmentsDir="${repo}/attachments"`,
			`vitest run --attachmentsDir="$UNKNOWN"`,
			`jest --outputFile "${repo}/x.json"`,
			`jest --coverageDirectory "${repo}/cov"`,
			`jest --updateSnapshot "${repo}/x.test.js"`,
			`jest --updateSnapshot "$UNKNOWN"`,
			`jest --updateSnapshot=true "${repo}/x.test.js"`,
			`jest -u "${repo}/x.test.js"`,
			`jest --rootDir "${repo}"`,
			`jest --rootDir="${repo}"`,
			`jest --rootDir "$UNKNOWN"`,
			`jest --cacheDirectory "${repo}/.jest-cache"`,
			`jest --cacheDirectory="${repo}/.jest-cache"`,
			`jest --cacheDirectory "$UNKNOWN"`,
			`eslint -o "${repo}/out.json" "${repo}/src/a.ts"`,
			`eslint -o"${repo}/out.json" "${repo}/src/a.ts"`,
			`eslint --output-file "${repo}/out.json" "${repo}/src/a.ts"`,
			`eslint --output-file="${repo}/out.json" "${repo}/src/a.ts"`,
			`eslint --fix "${repo}/src/a.ts"`,
			`eslint --cache-location "${repo}/.eslintcache" src`,
			`eslint --cache-location="${repo}/.eslintcache" src`,
			`eslint --cache-location="$UNKNOWN" src`,
			`prettier --write "${repo}/src/a.ts"`,
			`prettier -w "${repo}/src/a.ts"`,
			`prettier --cache-location "${repo}/.cache" --check src`,
			`prettier --cache-location="${repo}/.cache" src`,
			`prettier --cache --cache-location="${repo}/.cache" src`,
			`prettier --cache-location="$UNKNOWN" --check src`,
			`oxlint --fix "${repo}/src/a.ts"`,
			`oxlint --fix-suggestions "${repo}/src/a.ts"`,
			`oxlint --fix-dangerously "${repo}/src/a.ts"`,
		];
		for (const command of blocked) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected dev-tool foreign write block: ${command}`,
			).toEqual({ block: true, reason: WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON });
		}

		const allowed = [
			"tsc --noEmit",
			"tsc --noEmit -p .",
			"tsc -p tsconfig.json --noEmit",
			"tsc --noEmit src/a.ts",
			"tsc --version",
			"tsc --noEmit --generateTrace trace",
			"tsc --noEmit --generateTrace=trace",
			`tsc --noEmit --generateTrace "${ownWt}/trace"`,
			"tsc --noEmit --generateTrace trace --pretty",
			"tsc --generateTrace trace",
			"tsc --noEmit --traceResolution --diagnostics --extendedDiagnostics --listEmittedFiles",
			`tsc --noEmit --incremental --tsBuildInfoFile "${ownWt}/t.tsbuildinfo"`,
			"tsc --noEmit --incremental --tsBuildInfoFile trace.tsbuildinfo",
			"tsc --outDir dist src/a.ts",
			`tsc --outDir "${ownWt}/dist" src/a.ts`,
			"biome check src",
			"biome check src/a.ts",
			"biome format --check src",
			"biome format --write src/a.ts",
			`biome format --write "${ownWt}/src/a.ts"`,
			"biome --version",
			"biome --help",
			`biome format --reporter-file="${ownWt}/report.txt" src/a.ts`,
			"biome format --reporter-file report.txt src/a.ts",
			"biome check --log-level=debug --log-file=biome.log src/a.ts",
			`biome check --log-file "${ownWt}/log.txt" src/a.ts`,
			`biome check --log-path "${ownWt}/log.txt" src/a.ts`,
			"biome check --log-file log.txt src/a.ts",
			"biome check --log-path=log.txt src/a.ts",
			"biome lint --suppress --reason t src/a.ts",
			`biome lint --suppress --reason t "${ownWt}/src/a.ts"`,
			"biome migrate --write",
			`biome migrate --write --config-path="${ownWt}/biome.json"`,
			"biome migrate --write --config-path biome.json",
			`biome check --write --config-path="${ownWt}/biome.json" src/a.ts`,
			"vitest run",
			`vitest run "${repo}/x.test.ts"`,
			"vitest run -u",
			"vitest run -u src/x.test.ts",
			`vitest run -u "${ownWt}/x.test.ts"`,
			"vitest run -u --root .",
			`vitest run -u --root "${ownWt}"`,
			`vitest run --root "${ownWt}"`,
			`vitest run --attachmentsDir "${ownWt}/attachments"`,
			"vitest run --attachmentsDir attachments",
			"vitest run --outputFile x.json",
			`vitest run --outputFile="${ownWt}/x.json"`,
			"vitest run --dir src",
			"vitest run --dir=src",
			"vitest run --dir .",
			"vitest run -u --dir src",
			"vitest run --update=all --dir src",
			"vitest run -r",
			"vitest run -r src",
			"vitest run -rsrc",
			"vitest run -r .",
			"vitest run -ru src/x.test.ts",
			"jest --version",
			"jest --outputFile x.json",
			"jest --rootDir .",
			"jest --rootDir src",
			`jest --rootDir="${ownWt}"`,
			"jest --cacheDirectory .jest-cache",
			`jest --cacheDirectory="${ownWt}/.cache"`,
			"jest -u src/x.test.ts",
			"jest --updateSnapshot src/x.test.js",
			"eslint src",
			"eslint --cache-location .eslintcache src",
			`eslint --cache-location="${ownWt}/.eslintcache" src`,
			"eslint --fix-dry-run src/a.ts",
			"eslint --fix src/a.ts",
			`eslint --fix "${ownWt}/src/a.ts"`,
			"eslint --output-file out.json src/a.ts",
			`eslint --output-file="${ownWt}/out.json" src/a.ts`,
			"prettier --check src",
			"prettier --list-different src",
			"prettier -l src",
			"prettier -c src",
			"prettier --cache-location .cache --check src",
			`prettier --cache-location="${ownWt}/.cache" src`,
			"prettier --write src/a.ts",
			`prettier --write "${ownWt}/src/a.ts"`,
			"oxlint src",
			"oxlint --fix src/a.ts",
			`oxlint --fix "${ownWt}/src/a.ts"`,
			"oxlint --fix-dry-run src/a.ts",
		];
		for (const command of allowed) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected read-only or own-worktree dev-tool command allowed: ${command}`,
			).toBeUndefined();
		}
	});
});

describe("worktree-guard: build and check tool foreign output options", () => {
	it("blocks foreign output/config targets for esbuild, rollup, webpack, swc, babel, stylelint, markdownlint and vite", () => {
		const { repo, ownWt } = createWorktreeFixture();
		const options = { isolated: true, repoRoot: repo, role: "worker" as const };
		const blocked = [
			`esbuild src/a.ts --outfile "${repo}/out.js"`,
			`esbuild src/a.ts --outfile="${repo}/out.js"`,
			`esbuild src/a.ts --outdir "${repo}/dist"`,
			`esbuild src/a.ts --outdir="${repo}/dist"`,
			`esbuild src/a.ts --metafile "${repo}/meta.json"`,
			`esbuild src/a.ts --metafile="${repo}/meta.json"`,
			`esbuild src/a.ts --outbase "${repo}/src"`,
			`esbuild src/a.ts --outfile "$UNKNOWN"`,
			`rollup src/a.ts -o "${repo}/out.js"`,
			`rollup src/a.ts --file "${repo}/out.js"`,
			`rollup src/a.ts --file="${repo}/out.js"`,
			`rollup src/a.ts -d "${repo}/dist"`,
			`rollup src/a.ts --dir "${repo}/dist"`,
			`rollup src/a.ts --dir="${repo}/dist"`,
			`rollup src/a.ts -c "${repo}/rollup.config.js"`,
			`rollup src/a.ts --config "${repo}/rollup.config.js"`,
			`rollup src/a.ts --config="${repo}/rollup.config.js"`,
			`rollup src/a.ts -c "$UNKNOWN"`,
			`webpack --output-path "${repo}/dist"`,
			`webpack --output-path="${repo}/dist"`,
			`webpack -o "${repo}/dist"`,
			`webpack --output-filename "${repo}/out.js"`,
			`webpack --output-filename "../out.js"`,
			`webpack --output-filename "/tmp/out.js"`,
			`webpack --output-filename "$UNKNOWN"`,
			`webpack --output-path dist --output-filename "../out.js"`,
			`webpack --output-asset-module-filename "../assets/[name][ext]"`,
			`webpack --output-chunk-filename "../chunks/[name].js"`,
			`webpack --output-hot-update-main-filename "../hot/[fullhash].js"`,
			`webpack --output-asset-module-filename="$UNKNOWN"`,
			`webpack --config "${repo}/webpack.config.js"`,
			`webpack --output-path "$UNKNOWN"`,
			`swc src/a.ts -o "${repo}/out.js"`,
			`swc src/a.ts --out-file "${repo}/out.js"`,
			`swc src/a.ts --out-file="${repo}/out.js"`,
			`swc src/a.ts -d "${repo}/dist"`,
			`swc src/a.ts --out-dir "${repo}/dist"`,
			`swc src/a.ts --out-dir="${repo}/dist"`,
			`swc src/a.ts -c "${repo}/.swcrc"`,
			`swc src/a.ts --config-file "${repo}/.swcrc"`,
			`swc src/a.ts --config-file="${repo}/.swcrc"`,
			`babel src/a.ts -o "${repo}/out.js"`,
			`babel src/a.ts --out-file "${repo}/out.js"`,
			`babel src/a.ts --out-file="${repo}/out.js"`,
			`babel src/a.ts -d "${repo}/lib"`,
			`babel src/a.ts --out-dir "${repo}/lib"`,
			`babel src/a.ts --out-dir="${repo}/lib"`,
			`stylelint --fix "${repo}/a.css"`,
			`stylelint --fix "$UNKNOWN"`,
			`stylelint --output-file "${repo}/out.json" src/a.css`,
			`stylelint --output-file="${repo}/out.json" src/a.css`,
			`stylelint -o "${repo}/out.json" src/a.css`,
			`stylelint --cache-location "${repo}/.stylelintcache" src/a.css`,
			`markdownlint --fix "${repo}/a.md"`,
			`markdownlint --fix "$UNKNOWN"`,
			`markdownlint --output "${repo}/out.md" src/a.md`,
			`markdownlint --output="${repo}/out.md" src/a.md`,
			`markdownlint -o "${repo}/out.md" src/a.md`,
			`markdownlint-cli2 --fix "${repo}/a.md"`,
			`markdownlint-cli2 --fix "$UNKNOWN"`,
			`markdownlint-cli2 --output "${repo}/out.md" src/a.md`,
			`markdownlint-cli2 -o "${repo}/out.md" src/a.md`,
			`markdownlint-cli2.exe --fix "${repo}/a.md"`,
			`/usr/local/bin/markdownlint-cli2 --fix "${repo}/a.md"`,
			`vite build --outDir "${repo}/dist"`,
			`vite build --outDir="${repo}/dist"`,
			`vite build --outDir "$UNKNOWN"`,
			`vite build --config "${repo}/vite.config.ts"`,
			`vite build --config="${repo}/vite.config.ts"`,
			`vite build -c "${repo}/vite.config.ts"`,
			`vite build "${repo}"`,
			`vite build "${repo}/src"`,
			`vite build ../foreign`,
			`vite build "$UNKNOWN"`,
			`vite build --outDir ../x`,
			`vite build src --outDir ../../x`,
			`vite build --root "${repo}"`,
			`vite build --root="$UNKNOWN"`,
			`vite --root "${repo}"`,
			`vite "${repo}"`,
			`vite dev "${repo}"`,
			`vite optimize "${repo}"`,
			`vite preview "${repo}"`,
			`vite --outDir "${repo}/dist" build`,
		];
		for (const command of blocked) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected build/check tool foreign write block: ${command}`,
			).toEqual({ block: true, reason: WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON });
		}

		const allowed = [
			"esbuild src/a.ts",
			"esbuild --version",
			"esbuild src/a.ts --bundle --analyze",
			"esbuild src/a.ts --outfile=dist/a.js",
			`esbuild src/a.ts --outfile="${ownWt}/out.js"`,
			"rollup src/a.ts -o dist/a.js",
			`rollup src/a.ts --file="${ownWt}/out.js"`,
			"rollup src/a.ts --dir dist",
			"rollup src/a.ts -c rollup.config.js",
			"rollup --version",
			"webpack --output-path dist",
			`webpack --output-path="${ownWt}/dist"`,
			`webpack --output-path dist --output-filename "[name].js"`,
			`webpack --output-path dist --output-filename "static/[name].js"`,
			`webpack --output-path dist --output-chunk-filename "[name].js"`,
			`webpack --output-path dist --output-asset-module-filename "assets/[name][ext]"`,
			`webpack --output-filename="${ownWt}/[name].js"`,
			"webpack --config webpack.config.js",
			"webpack --version",
			"swc src/a.ts -o dist/out.js",
			`swc src/a.ts --out-dir="${ownWt}/dist"`,
			"swc src/a.ts -c .swcrc",
			"swc --version",
			"babel src -d lib",
			`babel src --out-file="${ownWt}/out.js"`,
			"babel --version",
			"stylelint --fix src/a.css",
			`stylelint --fix "${ownWt}/a.css"`,
			"stylelint --output-file out.json src/a.css",
			"stylelint --cache-location .stylelintcache src/a.css",
			`stylelint --fix --output-file="${ownWt}/out.json" src/a.css`,
			"stylelint --version",
			"markdownlint --fix src/a.md",
			`markdownlint --fix "${ownWt}/a.md"`,
			"markdownlint --output out.md src/a.md",
			`markdownlint --fix --output="${ownWt}/out.md" src/a.md`,
			"markdownlint --version",
			"markdownlint-cli2 --fix src/a.md",
			`markdownlint-cli2 --fix "${ownWt}/a.md"`,
			"markdownlint-cli2 --output out.md src/a.md",
			`/usr/local/bin/markdownlint-cli2 --fix "${ownWt}/a.md"`,
			"markdownlint-cli2.exe --fix src/a.md",
			"markdownlint-cli2 --version",
			"vite build",
			"vite build --outDir dist",
			`vite build --outDir="${ownWt}/dist"`,
			"vite build --config vite.config.ts",
			"vite --version",
			"vite --help",
			"vite dev",
			"vite preview",
			"vite optimize",
			"vite build .",
			"vite build src",
			`vite build "${ownWt}"`,
			"vite build --root .",
			`vite build --root="${ownWt}"`,
			"vite build --root src --outDir dist",
			`vite build --root src --outDir="${ownWt}/dist"`,
			"vite .",
			"vite --root .",
			"vite dev .",
			"vite optimize .",
			"vite preview .",
		];
		for (const command of allowed) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected build/check tool read-only or own-worktree command allowed: ${command}`,
			).toBeUndefined();
		}
	});
});

describe("worktree-guard: cross-worktree link creation", () => {
	it("blocks symlink/hardlink creation from or into foreign paths and fails closed on dynamic operands", () => {
		const { repo, ownWt } = createWorktreeFixture();
		const options = { isolated: true, repoRoot: repo, role: "worker" as const };
		const blocked = [
			`ln -s "${repo}" "${ownWt}/lk"`,
			`ln -s "${repo}/src/a.ts" "${ownWt}/lk.ts"`,
			`ln "${repo}/src/a.ts" "${ownWt}/h"`,
			`ln -sf "${repo}/src/a.ts" "${ownWt}/l"`,
			`ln -sT "${repo}/src/a.ts" "${ownWt}/lt"`,
			`ln -s "${repo}/src/a.ts" "${repo}/src/b.ts" "${ownWt}/dir"`,
			`ln -s "${ownWt}/src/a.ts" "${repo}/src/link"`,
			`ln -s "$UNKNOWN" "${ownWt}/l"`,
			`ln -s "${ownWt}/src/a.ts" "$UNKNOWN"`,
			`ln -s ../package.json "${ownWt}/dist-link"`,
			`cp -l "${repo}/src/a.ts" "${ownWt}/h2"`,
			`cp -s "${repo}/src/a.ts" "${ownWt}/s2"`,
			`cp -sr "${repo}/src/a.ts" "${ownWt}/sr"`,
			`cp -rl "${repo}/src/a.ts" "${ownWt}/rl"`,
			`cp --link "${repo}/src/a.ts" "${ownWt}/h3"`,
			`cp --li "${repo}/src/a.ts" "${ownWt}/h4"`,
			`cp --symbolic-link "${repo}/src/a.ts" "${ownWt}/s3"`,
			`cp --symbolic "${repo}/src/a.ts" "${ownWt}/s4"`,
			`cp -l "$UNKNOWN" "${ownWt}/h"`,
			`cp -s "${repo}/src/a.ts" "$UNKNOWN"`,
			`cd "${repo}" && ln -s "${ownWt}/src/a.ts"`,
			`cd "$UNKNOWN" && ln -s /tmp/foo`,
			`ln -s "${repo}/src/a.ts" -t "${ownWt}"`,
			`ln -s "${ownWt}/src/a.ts" -t "${repo}"`,
		];
		for (const command of blocked) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected cross-worktree link creation block: ${command}`,
			).toEqual({ block: true, reason: WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON });
		}

		const allowed = [
			`ln -s src/a.ts "${ownWt}/safe-link"`,
			"ln -s node_modules/.pnpm/pkg/node_modules/pkg node_modules/pkg",
			`ln -s /tmp/foo "${ownWt}/tmp-link"`,
			`cd "${ownWt}/src" && ln -s a.ts b.ts`,
			"ln --help",
			"cp -r src lib",
			"cp -l src/a.ts h-local",
			"cp -s src/a.ts s-local",
			`cp -l src/a.ts "${ownWt}/h-abs"`,
			"cp --link src/a.ts h-long",
			"cp --help",
		];
		for (const command of allowed) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected own-worktree or read-only link command allowed: ${command}`,
			).toBeUndefined();
		}
	});
});

describe("worktree-guard: tool directory options and cpio extraction targets", () => {
	it("blocks foreign tool cwd options and cpio foreign extraction/pass-through targets", () => {
		const { repo, ownWt } = createWorktreeFixture();
		const options = { isolated: true, repoRoot: repo, role: "worker" as const };
		const blocked = [
			`make -C "${repo}" clean`,
			`make --directory "${repo}" clean`,
			`make --directory="${repo}" clean`,
			`make -C"${repo}" clean`,
			`make -C "$UNKNOWN" clean`,
			`make -C "${repo}/src" clean`,
			`pnpm -C "${repo}" run build`,
			`pnpm --dir "${repo}" exec prettier -w src/a.ts`,
			`pnpm --prefix "${repo}" test`,
			`pnpm --dir="${repo}" test`,
			`pnpm -C"${repo}" test`,
			`pnpm -C "$UNKNOWN" test`,
			`npm --prefix "${repo}" test`,
			`npm --prefix="${repo}" test`,
			`yarn --cwd "${repo}" build`,
			`yarn --cwd="${repo}" build`,
			`bun --cwd "${repo}" run build`,
			`cargo build --manifest-path "${repo}/Cargo.toml"`,
			`cargo --manifest-path="${repo}/Cargo.toml" build`,
			`cargo build --manifest-path "$UNKNOWN"`,
			`cmake -S . -B "${repo}/build"`,
			`cmake -B "${repo}/build"`,
			`cmake -S "${repo}" -B build`,
			`ninja -C "${repo}"`,
			`ninja -C"${repo}"`,
			`meson -C "${repo}" compile`,
			`pip --target "${repo}/py" install pkg`,
			`cpio -idmv --directory="${repo}" < /tmp/x.cpio`,
			`cpio -idmv --directory "${repo}" < /tmp/x.cpio`,
			`cpio -idmv -D"${repo}" < /tmp/x.cpio`,
			`cpio -idmv -D "${repo}" < /tmp/x.cpio`,
			`cpio -pdm -D "${repo}" < /tmp/x.cpio`,
			`cpio -idmv --directory="$UNKNOWN" < /tmp/x.cpio`,
			`cpio -idmv -D "$UNKNOWN" < /tmp/x.cpio`,
		];
		for (const command of blocked) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected tool directory/cpio foreign-write block: ${command}`,
			).toEqual({ block: true, reason: WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON });
		}
	});

	it("allows own-worktree tool directory options, read-only make modes, and cpio stdout/own extraction", () => {
		const { repo, ownWt } = createWorktreeFixture();
		const options = { isolated: true, repoRoot: repo, role: "worker" as const };
		const allowed = [
			`make -C "${ownWt}" clean`,
			`make -C "${ownWt}/src" clean`,
			`make -C . clean`,
			`make --directory="${ownWt}" clean`,
			`make -C "${repo}" -n`,
			`make -C "${repo}" --dry-run`,
			`make -C "${repo}" -q`,
			`make -C . -n`,
			`pnpm -C . test`,
			`pnpm -C "${ownWt}" test`,
			`pnpm --dir "${ownWt}" exec prettier -w src/a.ts`,
			`pnpm --dir="${ownWt}" test`,
			`pnpm -C"${ownWt}" test`,
			`npm --prefix "${ownWt}" test`,
			`yarn --cwd "${ownWt}" build`,
			`bun --cwd "${ownWt}" run build`,
			`cargo --manifest-path ./Cargo.toml build`,
			`cargo build --manifest-path "${ownWt}/Cargo.toml"`,
			`cmake -B build`,
			`cmake -S . -B build`,
			`cmake -S . -B "${ownWt}/build"`,
			`ninja -C "${ownWt}"`,
			`meson -C "${ownWt}" compile`,
			`cpio -idmv`,
			`cpio -idmv --directory="${ownWt}" < /tmp/x.cpio`,
			`cpio -idmv -D"${ownWt}" < /tmp/x.cpio`,
			`cpio -o < /tmp/x.cpio`,
			`cpio -t < /tmp/x.cpio`,
		];
		for (const command of allowed) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected own-worktree or read-only tool/cpio command allowed: ${command}`,
			).toBeUndefined();
		}
	});
});

describe("worktree-guard: E30 cpio targets, nested tool cwd, and PWD forms", () => {
	it("blocks cpio pass-through/create targets and nested tool directory options", () => {
		const { repo, ownWt } = createWorktreeFixture();
		const options = { isolated: true, repoRoot: repo, role: "worker" as const };
		const otherWt = `${repo}/.pi/steward/teams/default/members/w2/worktrees/t-other`;
		const blocked = [
			`cpio -pdm "${repo}" < /tmp/list`,
			`cpio -pd "${repo}"`,
			`cpio --pass-through "${repo}"`,
			`cpio -pdm "${otherWt}"`,
			`cpio -pdm -- "${repo}"`,
			`cpio -pdm "$UNKNOWN"`,
			`cpio -o -F "${repo}/out.cpio" < /tmp/list`,
			`cpio -o -F"${repo}/out.cpio" < /tmp/list`,
			`cpio -o -F="${repo}/out.cpio" < /tmp/list`,
			`cpio -o --file "${repo}/out.cpio" < /tmp/list`,
			`cpio -o --file="${repo}/out.cpio" < /tmp/list`,
			`cpio -o -O "${repo}/out.cpio" < /tmp/list`,
			`cpio -o -O"${repo}/out.cpio" < /tmp/list`,
			`cpio -o -F "$UNKNOWN" < /tmp/list`,
			`npx -c 'make -C "${repo}" clean'`,
			`npx -c 'sh -c "make -C ${repo} clean"'`,
			`npx -c 'pnpm -C "${repo}" run build'`,
			`setsid make -C "${repo}" clean`,
			`setsid -w make -C "${repo}" clean`,
			`setsid sh -c 'make -C "${repo}" clean'`,
			`script -qec 'make -C "${repo}" clean' /dev/null`,
			`parallel -j2 make -C "${repo}" clean ::: a`,
			`make -C"$UNKNOWN" clean`,
			`make -C "$DIR" clean`,
			`make -C "$PWD/../wtB" clean`,
		];
		for (const command of blocked) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected E30 foreign-write block: ${command}`,
			).toEqual({ block: true, reason: WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON });
		}
	});

	it("allows own-worktree cpio targets and PWD forms", () => {
		const { repo, ownWt } = createWorktreeFixture();
		const options = { isolated: true, repoRoot: repo, role: "worker" as const };
		const allowed = [
			`cpio -pdm "${ownWt}" < /tmp/list`,
			`cpio -pd "${ownWt}"`,
			`cpio --pass-through "${ownWt}"`,
			`cpio -pdm -- "${ownWt}"`,
			`cpio -o -F "${ownWt}/out.cpio" < /tmp/list`,
			`cpio -o -F"${ownWt}/out.cpio" < /tmp/list`,
			`cpio -o --file "${ownWt}/out.cpio" < /tmp/list`,
			`cpio -o --file="${ownWt}/out.cpio" < /tmp/list`,
			`cpio -o -O "${ownWt}/out.cpio"`,
			`cpio -o > out.cpio`,
			`cpio -o`,
			`cpio -o -F "$PWD/out.cpio"`,
			`make -C "$PWD" clean`,
			'make -C "${PWD}" clean',
			`make -C"$PWD" clean`,
			`make --directory="$PWD" clean`,
			`make -C "$PWD/sub" clean`,
			`pnpm -C "$PWD" test`,
			`npm --prefix "$PWD" test`,
			`yarn --cwd "$PWD" build`,
			`cargo build --manifest-path "$PWD/Cargo.toml"`,
			`cmake -S . -B "$PWD/build"`,
			`ninja -C "$PWD/build"`,
			`cpio -idmv -D "$PWD/tmp" < /tmp/x`,
			`make -C "$(pwd)" clean`,
			'make -C `pwd` clean',
		];
		for (const command of allowed) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected E30 own-worktree or PWD command allowed: ${command}`,
			).toBeUndefined();
		}
	});
});
