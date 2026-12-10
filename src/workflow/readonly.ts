import { accessSync, constants, lstatSync, realpathSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { execFileSync } from "node:child_process";

/**
 * 草案期（计划还没确认）要不要放行一条 bash 命令。
 *
 * 规则：**只读命令放行，写入命令拦。**
 *
 * 为什么要区分：boss 接到活的第一件事是调研（`git log`、`rg`、`pnpm typecheck`、
 * 看测试挂了没），这些全走 bash。整条 bash 一刀切拦掉，等于把调研的路也堵了，
 * 而提示词又写着「先调研」——文案和代码互相打脸。
 *
 * 判定故意保守：宁可误拦（让 model 换只读的方式），也不放行任何会改仓库的命令。
 * 具体做法：
 * - 先按 `&&`、`||`、`&`、`;`、`|`、换行 切成子命令，**每一段**都得是只读的；
 * - 命令段里出现重定向（`>` `>>`）、反引号、`$(...)` 一律不放行（会写文件或执行未知东西）；
 * - `git` 只放行只读子命令，`git commit/push/checkout/add/...` 全拦；
 * - `pnpm`/`npm`/`yarn` 只放行 `test`/`unit`/`typecheck`/`lint`/`check` 之类与
 *   `scripts/` 里的只读校验，`install`/`add`/`publish` 拦；
 * - 其余命令按 `READ_ONLY_COMMANDS` 白名单，黑名单（`WRITE_COMMANDS`）优先。
 */
const READ_ONLY_COMMANDS = new Set([
	// uniq [INPUT [OUTPUT]] 可写入第二个位置参数，降级白名单不放行。
	// man 也不放行：`-P`/`--pager` 与 `-H` 会把内容交给外部命令或浏览器执行，
	// 单看命令名判断不出参数语义（R-08）。
	"cat", "head", "tail", "less", "more", "wc", "sort", "cut", "tr", "diff", "comm",
	"ls", "pwd", "tree", "file", "stat", "du", "df", "realpath", "basename", "dirname",
	"grep", "rg", "ag", "fd", "find", "which", "whereis", "type",
	"git",
	"echo", "printf", "date", "whoami", "uname", "printenv",
	"pnpm", "npm", "yarn", "tsc", "jq", "yq",
]);

/** 出现即拦（写文件、改仓库、跑网络安装）。 */
const WRITE_COMMANDS = new Set([
	"rm", "rmdir", "mv", "cp", "dd", "mkdir", "touch", "chmod", "chown", "ln", "tee",
	"truncate", "shred", "install", "patch", "perl", "python", "python3",
	"sh", "bash", "zsh", "fish", "source", "eval", "exec",
	"curl", "wget", "ssh", "scp", "rsync", "docker", "kubectl",
]);

/** `git` 的只读子命令；表外一律拦（`commit`/`push`/`checkout`/`add`/`reset`/`stash`…）。 */
const GIT_READ_ONLY = new Set([
	"log", "status", "diff", "show", "rev-parse", "rev-list", "ls-files", "ls-tree",
	"blame", "describe", "shortlog", "cat-file", "name-rev", "for-each-ref",
	"count-objects", "grep", "worktree", "remote", "config", "tag", "branch",
]);

/** `git tag` / `git branch` / `git remote` 里只读的形态（后面的参数决定命运）。 */
const GIT_TAG_READ_ONLY = /^(--list|-l|-n\d*|--contains|--no-contains|--points-at|--sort|--format|--merged|--no-merged|=)/;
const GIT_BRANCH_READ_ONLY = /^(--list|-l|-a|-r|-v|-vv|--contains|--merged|--no-merged|--show-current|--format|--sort|=)/;

/** `git` 里只读的二级动作（`git worktree list` 只读，`git worktree add` 不是）。 */
const GIT_READ_ONLY_SUBCOMMANDS = new Set([
	"list", "show", "log", "status", "diff", "get", "describe", "ls", "cat-file", "rev-parse",
]);

/** `pnpm`/`npm`/`yarn`/`bun` 里只读的脚本与子命令。 */
const PACKAGE_READ_ONLY = new Set([
	"test", "unit", "typecheck", "lint", "check", "check:docs", "probe", "e2e", "list", "ls",
	"outdated", "why", "view", "info", "--version",
]);

/** 会被当作「只读」的包管理脚本前缀（`pnpm run check:docs` 之类）。 */
const PACKAGE_SCRIPT_PREFIX = /^(check|test|unit|lint|typecheck|probe|e2e)([:.].*)?$/;

/** 包管理器只读子命令中会触发写文件/改快照/安装副作用的危险标志。 */
const PACKAGE_WRITE_FLAGS = /^--(?:fix|fix-type|write|update|update-snapshots|updatesnapshot|autofix|apply|save|save-dev|save-optional|global|unsafe)(?:=|$)/i;
const PACKAGE_WRITE_SHORT_CHARS = ["w", "u", "D", "S", "g"] as const;

/** `git` 子命令之前允许的纯只读全局开关（严格拒绝 `-c`/`--config-env`/`--exec-path` 等可执行/改配置选项）。 */
const GIT_SAFE_GLOBAL_BOOL_FLAGS = new Set([
	"-P", "--no-pager", "-p", "--paginate", "--bare",
	"--no-replace-objects", "--literal-pathspecs", "--glob-pathspecs",
	"--noglob-pathspecs", "--icase-pathspecs", "--no-optional-locks",
]);
const GIT_SAFE_GLOBAL_VALUE_FLAGS = new Set(["-C", "--git-dir", "--work-tree"]);

/** `pnpm`/`npm`/`yarn`/`bun` 子命令之前允许的只读过滤/目录定位开关。 */
const PKG_SAFE_GLOBAL_BOOL_FLAGS = new Set([
	"-s", "--silent", "--if-present", "--no-color", "-r", "--recursive",
	"--parallel", "--stream", "--workspace-root", "--offline",
	"--config.verifyDepsBeforeRun=false",
]);
const PKG_SAFE_GLOBAL_VALUE_FLAGS = new Set(["-F", "--filter", "-C", "--dir", "--prefix", "--cwd", "--workspace"]);

/** `git config` 允许的只读动作开关（必须在 `--` 之前出现且不能混入写/删开关）。 */
const GIT_CONFIG_READ_ACTIONS = new Set(["--get", "--get-all", "--get-regexp", "--get-urlmatch", "--list", "-l"]);
const GIT_CONFIG_WRITE_FLAGS = /^--(?:add|unset|unset-all|replace-all|rename-section|remove-section|edit|fixed-value)(?:=|$)/;
const GIT_CONFIG_SAFE_LIST_FLAGS = new Set([
	"-l", "--list", "--show-origin", "--show-scope", "--null", "-z",
	"--includes", "--no-includes", "--global", "--local", "--system", "--worktree", "--name-only",
]);

/**
 * 引号感知的扫描结果。
 *
 * `ok=false`：引号没闭合（或末尾孤立反斜杠），shell 会把整段吃进引号里；
 * 这种情况一律保守拒绝，不猜「引号一直到结尾」。
 * `redirect`：**引号外**出现了 `<` / `>`（含 `<(...)` / `>(...)` 进程替换）。
 * `subst`：出现了会被 shell 执行的命令替换 —— 反引号或 `$(`，引号外与双引号内都算；
 * 单引号内的不算（POSIX 单引号不做任何展开）。
 */
type CommandScan = { ok: boolean; segments: string[]; redirect: boolean; subst: boolean };

/**
 * 按引号状态扫描一条命令，边扫边把「引号外」的连接符当分隔符。
 *
 * 为什么不能用 `/\|\||&&|[;&|\n]/` 盲扫：`git grep -e 'a|b'` 里的 `|` 是模式，
 * 不是管道；`git log --format='%s > %h'` 里的 `>` 是格式串，不是重定向。盲切
 * 会把这两条拆成两个都不只读的碎片（`git grep -e 'a` / `b'`），调研命令被误拦。
 *
 * 引号**外**的东西一样要判：`$(...)` 与反引号在双引号里照样由 shell 执行，
 * `<(...)` / `>(...)` 即使没引号也会跑命令。所以切分看引号外，危险字符的观察
 * 范围按 shell 的执行语义分三档（见 `redirect` / `subst`）。
 *
 * 反斜杠：单引号内按 POSIX 当字面量（只认 `'` 闭合），双引号内与引号外按常见语义
 * 「转义下一个字符」。
 */
function scanCommands(command: string): CommandScan {
	const segments: string[] = [];
	let current = "";
	let redirect = false;
	let subst = false;
	// 0 = 引号外，1 = 单引号内，2 = 双引号内。
	let quote = 0;
	// 追踪引号外花括号展开 `{a,b}` / `{a..z}`：仅当花括号内含未加引号的 `,` 或 `..` 时视作 brace expansion，
	// 避免误拦 `git show HEAD@{1}`，同时彻底拦截 `find . {-delete,-print}`、`sort {-o,pwned}`。
	const braceStack: boolean[] = [];
	for (let i = 0; i < command.length; i++) {
		const ch = command[i]!;
		const next = command[i + 1];
		if (quote === 1) {
			// POSIX 单引号内没有任何转义：反斜杠是字面量，第一个 `'` 就是闭合。
			// 之前把 `\'` 当转义，会让已闭合的单引号继续吞掉后面的连接符，切分跟 shell 不一致。
			current += ch;
			if (ch === "'") quote = 0;
			continue;
		}
		if (quote === 2) {
			if (ch === "\\" && next !== undefined) {
				// 双引号内 `\" \\ \$` 等是转义；被转义的字符原样进片段，不参与危险判定。
				current += ch + next;
				i++;
				continue;
			}
			// 双引号内 `$(...)`、`${...}` 参数展开与反引号都会由 shell 求值，必须拦。
			if (ch === "`" || (ch === "$" && (next === "(" || next === "{"))) subst = true;
			current += ch;
			if (ch === '"') quote = 0;
			continue;
		}
		if (ch === "\\" && next !== undefined) {
			// 引号外反斜杠转义（`a\|b`、`\;`）：被转义的连接符不是分隔符。
			current += ch + next;
			i++;
			continue;
		}
		if (ch === "'") {
			quote = 1;
			current += ch;
			continue;
		}
		if (ch === '"') {
			quote = 2;
			current += ch;
			continue;
		}
		if (ch === ">" || ch === "<") redirect = true;
		// 引号外拦截命令替换 `$(...)`/反引号、参数展开 `${...}`、ANSI-C 引号 `$'...'` 与本地化引号 `$""`。
		if (ch === "`" || (ch === "$" && (next === "(" || next === "{" || next === "'" || next === '"'))) subst = true;
		if (ch === "{") {
			braceStack.push(false);
		} else if (ch === "}" && braceStack.length > 0) {
			const hadExpand = braceStack.pop()!;
			if (hadExpand) {
				subst = true;
				if (braceStack.length > 0) braceStack[braceStack.length - 1] = true;
			}
		} else if (braceStack.length > 0 && (ch === "," || (ch === "." && next === "."))) {
			braceStack[braceStack.length - 1] = true;
		}
		if (ch === "|" || ch === "&" || ch === ";" || ch === "\n") {
			segments.push(current);
			current = "";
			continue;
		}
		current += ch;
	}
	// 末尾孤立反斜杠：shell 会等续行，保守拒绝。
	if (quote !== 0 || command.endsWith("\\")) return { ok: false, segments: [], redirect: false, subst: false };
	segments.push(current);
	return {
		ok: true,
		segments: segments.map((part) => part.trim()).filter(Boolean),
		redirect,
		subst,
	};
}

/**
 * 引号与反斜杠转义感知的 POSIX 词法切分器，替代脆弱的 `split(/\s+/)`。
 *
 * - 单引号内按 POSIX 全部视为字面量直至下一个 `'`；
 * - 双引号内处理 `\"`、`\\`、`\$`、`` \` `` 转义，其余保留原样；
 * - 引号外反斜杠转义下一个字符（如 `\-delete` → `-delete`）；
 * - 引号外处于词首的 `#` 视为注释起点并终止当前段解析；
 * - 引号未闭合或末尾孤立反斜杠返回 `undefined`（保守拒绝）。
 */
export function tokenizeReadOnlySegment(segment: string): string[] | undefined {
	const tokens: string[] = [];
	let current = "";
	let inToken = false;
	// 0 = 引号外，1 = 单引号内，2 = 双引号内。
	let quote = 0;
	for (let i = 0; i < segment.length; i++) {
		const ch = segment[i]!;
		const next = segment[i + 1];
		if (quote === 1) {
			if (ch === "'") {
				quote = 0;
			} else {
				current += ch;
			}
			continue;
		}
		if (quote === 2) {
			if (ch === "\\") {
				if (next === undefined) return undefined;
				if (next === '"' || next === "\\" || next === "$" || next === "`") {
					current += next;
				} else {
					current += ch + next;
				}
				i++;
				continue;
			}
			if (ch === '"') {
				quote = 0;
			} else {
				current += ch;
			}
			continue;
		}
		if (/\s/.test(ch)) {
			if (inToken) {
				tokens.push(current);
				current = "";
				inToken = false;
			}
			continue;
		}
		if (ch === "#" && !inToken) {
			// 引号外且位于词首的 `#` 开启注释，后面内容不会被 shell 执行。
			break;
		}
		if (ch === "'") {
			quote = 1;
			inToken = true;
			continue;
		}
		if (ch === '"') {
			quote = 2;
			inToken = true;
			continue;
		}
		if (ch === "\\") {
			if (next === undefined) return undefined;
			current += next;
			inToken = true;
			i++;
			continue;
		}
		current += ch;
		inToken = true;
	}
	if (quote !== 0) return undefined;
	if (inToken) tokens.push(current);
	return tokens;
}

/** 检测单个短选项或粘连短选项中是否含指定字母（如 `sort -uo out.txt` 含 `o`）。 */
function hasShortFlag(token: string, flagChar: string): boolean {
	return token.startsWith("-") && !token.startsWith("--") && token.length >= 2 && token.slice(1).includes(flagChar);
}

/** 单个子命令是否只读（引号外的重定向/命令替换已在 `scanCommands` 里拦过）。 */
function isReadOnlySegment(segment: string): boolean {
	const text = segment.trim();
	if (!text) return true;
	const words = tokenizeReadOnlySegment(text);
	if (!words) return false;
	if (words.length === 0) return true;
	// 支持 `sudo`/`nohup` 之类的前缀？不支持：带着前缀或路径限定的命令都不放行。
	const cmd = words[0]!.toLowerCase();
	if (!cmd || !/^[a-z0-9_.:+-]+$/.test(cmd)) return false;
	if (WRITE_COMMANDS.has(cmd)) return false;
	const args = words.slice(1);
	// `sed` / `awk` 一放行就等于放行任意文件写入与命令执行（`sed w out`、`sed 1e cmd`、
	// `awk system()`）：审计拿这三条打穿过这个门，所以整个类别一律不放行。
	if (cmd === "sed" || cmd === "awk") return false;
	// 这些「查询工具」都有能执行命令或写文件的开关，逐个点名封掉（所有参数均已去引号/反转义）：
	// - `find`：`-delete` / `-exec*` / `-ok*` / `-fprint*` / `-fls` / `-fprintf`
	// - `fd`：`-x` / `-X`（含粘连短参）/ `--exec` / `--exec-batch`
	// - `rg`：`--pre` / `--pre-glob` / `--hostname-bin`
	// - `sort`：`-o` / `-uo`（粘连短参）/ `-oFILE` / `--output=…`
	// - `tree`：`-o` / `-ao` / `--output`
	// - `file`：`-C` / `--compile`
	if (cmd === "find" && args.some((w) => /^-(?:delete|exec|execdir|execbatch|ok|okdir|fprint|fprintf|fls)/.test(w))) return false;
	if (cmd === "fd" && args.some((w) => hasShortFlag(w, "x") || hasShortFlag(w, "X") || w.startsWith("--exec"))) return false;
	if (cmd === "rg" && args.some((w) => w === "--pre" || w.startsWith("--pre=") || w === "--pre-glob" || w.startsWith("--pre-glob=") || w === "--hostname-bin" || w.startsWith("--hostname-bin="))) return false;
	if (cmd === "sort" && args.some((w) => hasShortFlag(w, "o") || w === "--output" || w.startsWith("--output="))) return false;
	if (cmd === "tree" && args.some((w) => hasShortFlag(w, "o") || w === "--output" || w.startsWith("--output="))) return false;
	if (cmd === "file" && args.some((w) => hasShortFlag(w, "C") || w === "--compile")) return false;
	// 通用「把输出写进文件」开关：`--output`、`--out` 之类跨工具都危险。
	if (args.some((w) => /^--(?:output|out)(?:=|$)/.test(w))) return false;
	if (cmd === "yq" && args.some((w) => hasShortFlag(w, "i") || w === "--inplace" || w === "--in-place")) return false;
	// `--in-place` / `--inplace` 跨工具均属原地写文件，继续全局封禁；
	// 短开关 `-i` 仅对原地改写工具（`yq`；`sed`/`perl`/`python` 已整类禁用）封禁，避免误拦 `grep -i` / `rg -i` / `git grep -i`。
	if (args.some((w) => w === "--in-place" || w === "--inplace" || w.startsWith("--in-place=") || w.startsWith("--inplace="))) return false;
	// 降级模式也要拦显式启用外部 diff / textconv 的 Git 命令。
	if (cmd === "git" && args.some((w) => /^--(?:output|ext-diff|textconv)(?:=|$)/.test(w))) return false;
	// `tsc` 只有 --noEmit 才是纯检查；直接 `tsc` 可能按 tsconfig 的 outDir 写文件。
	if (cmd === "tsc" && !args.includes("--noEmit")) return false;
	// 藏在参数里的「执行外部命令 / 写文件」开关，白名单档也一并挡掉（沙箱档本来就不用管）：
	// `git grep -O<cmd>` / `git grep --open-files-in-pager`、`less -o` / `--log-file`。
	if (args.some((w) => hasShortFlag(w, "O") || w.startsWith("--open-files-in-pager") || w.startsWith("--log-file") || w === "--LOG-FILE")) return false;
	if ((cmd === "less" || cmd === "more") && args.some((w) => hasShortFlag(w, "o"))) return false;
	if (cmd === "git") {
		let idx = 0;
		while (idx < args.length && args[idx]!.startsWith("-")) {
			const w = args[idx]!;
			if (GIT_SAFE_GLOBAL_BOOL_FLAGS.has(w)) {
				idx++;
				continue;
			}
			if (GIT_SAFE_GLOBAL_VALUE_FLAGS.has(w)) {
				if (idx + 1 >= args.length) return false;
				idx += 2;
				continue;
			}
			if (/^--(?:git-dir|work-tree)=.+/.test(w) || (w.startsWith("-C") && w.length > 2)) {
				idx++;
				continue;
			}
			// `-c` / `--config-env` / `--exec-path` 等未知全局选项一律拒绝。
			return false;
		}
		const sub = (args[idx] ?? "").toLowerCase();
		if (!GIT_READ_ONLY.has(sub)) return false;
		const rest = args.slice(idx + 1);
		// `git worktree add|remove|prune` 会动目录：只放行 list/show/…
		if (sub === "worktree") {
			const sub2 = (rest[0] ?? "list").toLowerCase();
			return GIT_READ_ONLY_SUBCOMMANDS.has(sub2);
		}
		// `git branch` / `git tag` / `git remote` / `git config` 既能查也能改：
		// 逐个参数看，只有「纯查询」形态才放行。
		if (sub === "branch") {
			if (rest.some((w) => !w.startsWith("-"))) return false;
			return rest.every((w) => GIT_BRANCH_READ_ONLY.test(w));
		}
		if (sub === "tag") {
			if (rest.some((w) => !w.startsWith("-"))) return false; // 带名字就是要打标签
			return rest.every((w) => GIT_TAG_READ_ONLY.test(w));
		}
		if (sub === "remote") {
			// 只放行 `git remote` / `git remote -v|--verbose`（严禁尾随 `add` 等写子命令） / `git remote show ...` / `git remote get-url ...`。
			if (rest.length === 0) return true;
			const first = rest[0] ?? "";
			if (first === "-v" || first === "--verbose") {
				return rest.every((w) => w === "-v" || w === "--verbose");
			}
			return first === "show" || first === "get-url";
		}
		if (sub === "config") {
			// 仅在 `--` 之前解析选项位，且禁止混入任何写/编辑/删除选项；
			// `--list`/`-l` 不允许带位置参数，避免 `git config -l key value` 或 `core.pager 'x # -l'` 绕过。
			let seenReadAction: string | undefined;
			let afterDoubleDash = false;
			const positionals: string[] = [];
			for (const w of rest) {
				if (!afterDoubleDash && w === "--") {
					afterDoubleDash = true;
					continue;
				}
				if (!afterDoubleDash && w.startsWith("-")) {
					if (GIT_CONFIG_WRITE_FLAGS.test(w) || hasShortFlag(w, "e")) return false;
					if (GIT_CONFIG_READ_ACTIONS.has(w)) {
						seenReadAction = w;
						continue;
					}
					if (!GIT_CONFIG_SAFE_LIST_FLAGS.has(w) && !w.startsWith("--type=") && w !== "--bool" && w !== "--int" && w !== "--path" && w !== "--default") {
						return false;
					}
					continue;
				}
				positionals.push(w);
			}
			if (!seenReadAction) return false;
			if (seenReadAction === "-l" || seenReadAction === "--list") {
				return positionals.length === 0;
			}
			// `--get` / `--get-all` / `--get-regexp` / `--get-urlmatch` 至少需要 1 个 key，最多 2 个参数（key + value_pattern）。
			return positionals.length >= 1 && positionals.length <= 2;
		}
		return true;
	}
	if (cmd === "pnpm" || cmd === "npm" || cmd === "yarn" || cmd === "bun") {
		let idx = 0;
		while (idx < args.length && args[idx]!.startsWith("-")) {
			const w = args[idx]!;
			if (PACKAGE_READ_ONLY.has(w.toLowerCase())) break;
			if (PKG_SAFE_GLOBAL_BOOL_FLAGS.has(w)) {
				idx++;
				continue;
			}
			if (PKG_SAFE_GLOBAL_VALUE_FLAGS.has(w)) {
				if (idx + 1 >= args.length) return false;
				idx += 2;
				continue;
			}
			if (/^--(?:filter|dir|prefix|cwd|workspace)=.+/.test(w)) {
				idx++;
				continue;
			}
			return false;
		}
		const script = (args[idx] ?? "").toLowerCase();
		const isRun = script === "run";
		const target = (isRun ? args[idx + 1] : script) ?? "";
		const targetLower = target.toLowerCase();
		if (!targetLower || (!PACKAGE_READ_ONLY.has(targetLower) && !PACKAGE_SCRIPT_PREFIX.test(targetLower))) return false;
		const restArgs = isRun ? args.slice(idx + 2) : args.slice(idx + 1);
		// 拦截 `pnpm lint --fix`、`pnpm check --write`、`npm test -- -u`、`npm test -- -vu`（粘连短参）等带写副作用标志的调用。
		const hasPkgWriteShort = (w: string): boolean => PACKAGE_WRITE_SHORT_CHARS.some((c) => hasShortFlag(w, c));
		if (restArgs.some((w) => PACKAGE_WRITE_FLAGS.test(w) || hasPkgWriteShort(w))) return false;
		return true;
	}
	// `node` / `npx` / `env` 都能执行任意东西：不在这张白名单里，一律不放行。
	if (["node", "npx", "env", "sudo", "xargs", "watch"].includes(cmd)) return false;
	if (!READ_ONLY_COMMANDS.has(cmd)) return false;
	return true;
}

/**
 * 草案期要不要放行这条 bash/powershell 命令。
 *
 * 返回 `true` 表示「这条是调研用的只读命令，让它跑」。
 */
export function isReadOnlyCommand(command: string): boolean {
	if (!command.trim()) return false;
	const scan = scanCommands(command);
	// 未闭合引号 / 末尾孤立反斜杠：shell 的语义说不清，保守拒绝。
	if (!scan.ok) return false;
	// 引号外的重定向（含 `<(...)`/`>(...)`、`cat < file`）与任何位置的命令替换
	// （双引号内的 `$(...)`、反引号也会被 shell 执行）：会写文件或跑未知命令，拦。
	if (scan.redirect || scan.subst) return false;
	if (scan.segments.length === 0) return false;
	return scan.segments.every((segment) => isReadOnlySegment(segment));
}

/**
 * 草案期拦截时给 model 看的原因：告诉它「只读的可以，写不行」，否则它只会一遍遍重试。
 */
export const READ_ONLY_HINT =
	"During the empty-team bootstrap research phase only read-only commands (git log / git diff / rg / ls, etc.) are allowed; run file-changing commands only after forming the first team via hire.";

/**
 * 在只读沙箱里跑一条命令（Linux + bubblewrap）。
 *
 * 为什么不能只靠 `isReadOnlyCommand()`：那是**字符串白名单**，而 `find`/`fd`/`rg`/`sort`/
 * `tree`/`file` 这类「查询工具」每个都带着能写文件或执行命令的开关，审计四轮从不同口子
 * 打进来（`fd -x`、`rg --pre`、`find -fls`、`sort -oFILE`…）。黑名单永远补不完，
 * 而且每补一次都要改文案、补测试。
 *
 * 干脆让内核替我们兜底：`bwrap --ro-bind / /` 把整个文件系统挂成只读，命令跑在里面
 * 写不动任何东西；`/tmp` 换成 tmpfs，免得 `sort -o /tmp/x` 打穿。调研要用的
 * `git log` / `rg` / `ls` / `pnpm typecheck` 在只读挂载下照常工作（实测 3.6s 跑完 typecheck）。
 *
 * 沙箱不可用（非 Linux、没装 bwrap、容器里不许建 user namespace）时返回 `undefined`，
 * 调用方回退到字符串白名单——降级要说出来，不能假装还安全。
 */
const NODE_MODULES_EPHEMERAL_SUBDIRS = [".vite-temp", ".vite", ".cache"] as const;
const MAX_NODE_MODULES_MOUNTS = 4;

let tmpOverlayVerdict: { bwrap: string; ok: boolean } | undefined;

/** 探测本机 bwrap 是否支持无特权 `--tmp-overlay`（bubblewrap >= 0.9 + 内核 unprivileged overlayfs）。 */
function supportsTmpOverlay(bwrap: string): boolean {
	if (tmpOverlayVerdict?.bwrap === bwrap) return tmpOverlayVerdict.ok;
	let ok = false;
	try {
		execFileSync(
			bwrap,
			[
				"--ro-bind", "/", "/",
				"--dev", "/dev",
				"--proc", "/proc",
				"--tmpfs", "/tmp",
				"--overlay-src", "/etc",
				"--tmp-overlay", "/etc",
				"--chdir", "/",
				"--die-with-parent",
				"--",
				"true",
			],
			{ stdio: "ignore", timeout: 5_000 },
		);
		ok = true;
	} catch {
		ok = false;
	}
	tmpOverlayVerdict = { bwrap, ok };
	return ok;
}

/** 收集与本条命令相关的项目目录（cwd 向上逐级 + 命令文本里显式引用的 worktree/子目录路径）。 */
function collectCandidateProjectDirs(target: string, command: string): string[] {
	const dirs: string[] = [];
	const seen = new Set<string>();
	const home = canonicalPath(homedir());
	const addDir = (candidate: string): void => {
		const abs = resolve(candidate);
		if (seen.has(abs)) return;
		seen.add(abs);
		dirs.push(abs);
	};

	let cursor = resolve(target);
	for (let depth = 0; depth < 6; depth += 1) {
		addDir(cursor);
		const parent = dirname(cursor);
		if (parent === cursor || parent === "/" || canonicalPath(parent) === home) break;
		cursor = parent;
	}

	// 兼容审查员在主仓 cwd 里执行 `cd <worktree> && pnpm unit` 或 `vitest --root <worktree>`。
	const rawTokens = command.match(/(?:'[^']*'|"[^"]*"|[^\s;|&<>()]+)/g) ?? [];
	for (const raw of rawTokens) {
		const cleaned = raw.replace(/^['"]|['"]$/g, "");
		if (!cleaned || cleaned.startsWith("-") || (!cleaned.includes("/") && cleaned !== ".")) continue;
		const resolved = resolve(target, cleaned);
		try {
			if (statSync(resolved).isDirectory()) addDir(resolved);
		} catch {
			// 非有效目录 token，忽略。
		}
	}
	return dirs;
}

/**
 * 为只读沙箱中的 `node_modules` 生成临时内存挂载参数：
 * - 优先使用 `--overlay-src <nm> --tmp-overlay <nm>`：整个 `node_modules` 保持底层只读、上层纯内存 tmpfs
 *   （命令结束即销毁，零落盘），同时解决 Vitest/Vite `.vite-temp`、Jest/ESLint `.cache` 等在新建 worktree
 *   尚未预建子目录时的 EROFS 报错；
 * - 旧版 bwrap 或内核不支持 `--tmp-overlay` 时，降级为对已存在的 `.vite-temp` / `.vite` / `.cache`
 *   真实子目录挂 `--tmpfs`（不存在的不强挂，避免 `--ro-bind / /` 下 `bwrap: Can't mkdir` 崩溃）。
 */
export function ephemeralNodeModulesMounts(
	target: string,
	command: string,
	options: { tmpfsCoversTmp: boolean; useTmpOverlay: boolean },
): string[] {
	const args: string[] = [];
	const mounted = new Set<string>();
	for (const dir of collectCandidateProjectDirs(target, command)) {
		if (mounted.size >= MAX_NODE_MODULES_MOUNTS) break;
		const nm = join(dir, "node_modules");
		let mountPath: string | undefined;
		try {
			const st = lstatSync(nm);
			if (st.isDirectory()) {
				mountPath = resolve(nm);
			} else if (st.isSymbolicLink()) {
				const real = canonicalPath(nm);
				if (statSync(real).isDirectory()) mountPath = real;
			}
		} catch {
			continue;
		}
		if (!mountPath) continue;
		if (options.tmpfsCoversTmp && isCoveredByTmpfs(mountPath)) continue;
		const key = canonicalPath(mountPath);
		if (mounted.has(key)) continue;
		mounted.add(key);

		if (options.useTmpOverlay) {
			args.push("--overlay-src", mountPath, "--tmp-overlay", mountPath);
			continue;
		}
		for (const sub of NODE_MODULES_EPHEMERAL_SUBDIRS) {
			const subPath = join(mountPath, sub);
			try {
				if (lstatSync(subPath).isDirectory()) {
					args.push("--tmpfs", subPath);
				}
			} catch {
				// 子目录不存在或为软链：跳过，避免 ro-bind 下 mkdir 失败。
			}
		}
	}
	return args;
}

export function sandboxCommand(
	command: string,
	cwd?: string,
	options?: { useTmpOverlay?: boolean },
): string[] | undefined {
	if (process.platform !== "linux") return undefined;
	const bwrap = findOnPath("bwrap");
	if (!bwrap) return undefined;
	const target = cwd ?? process.cwd();
	const tmpfsCoversTmp = !covered(target);
	const nmMounts =
		target === "/"
			? []
			: ephemeralNodeModulesMounts(target, command, {
					tmpfsCoversTmp,
					useTmpOverlay: options?.useTmpOverlay ?? supportsTmpOverlay(bwrap),
				});
	return [
		bwrap,
		"--ro-bind", "/", "/",
		"--dev", "/dev",
		"--proc", "/proc",
		// 显式 --chdir：不写的话 bwrap 会把 cwd 落在奇怪的地方（实测落到 $HOME），
		// 而「在项目目录里跑命令」是调研的前提。
		// `/tmp` 单独给一份可写 tmpfs：有些只读命令也要临时文件（`sort` 大输入、`git diff` 的
		// 临时对象），但写进 tmpfs 不落盘、也不碰仓库。工作目录本身在 /tmp 下面时不能盖掉它
		// （`--tmpfs /tmp` 会把 cwd 一起遮住，bwrap 直接失败），那种情况就不挂 tmpfs。
		// 判断要覆盖 `/tmp` 本身和 `TMPDIR` 指到的真实目录（macOS 下是 /var/folders/...），
		// 不能只匹配 `/tmp/` 前缀：cwd 正好是 `/tmp` 时那样会把它自己盖住。
		...(tmpfsCoversTmp ? ["--tmpfs", "/tmp"] : []),
		...nmMounts,
		"--chdir", target,
		"--die-with-parent",
		"--",
		// 优先使用 bash（避免 Ubuntu/Debian 下 /bin/sh 指向 dash 导致 pipefail / [[ ]] 语法报错），缺失时回退 sh。
		findOnPath("bash") ?? "sh", "-c", command,
	];
}

function canonicalPath(path: string): string {
	const abs = resolve(path);
	try {
		return realpathSync(abs);
	} catch {
		return abs;
	}
}

/** cwd（含经软链解析后的真实路径）是否落在会被 `--tmpfs /tmp` 遮住的目录里（含目录本身）。 */
export function isCoveredByTmpfs(target: string): boolean {
	const targets = new Set([resolve(target), canonicalPath(target)]);
	const tmpRoots = new Set(["/tmp", canonicalPath("/tmp"), resolve(tmpdir()), canonicalPath(tmpdir())]);
	for (const candidate of targets) {
		for (const root of tmpRoots) {
			const clean = root.replace(/\/+$/, "");
			if (candidate === clean || candidate.startsWith(`${clean}/`)) return true;
		}
	}
	return false;
}

function covered(target: string): boolean {
	return isCoveredByTmpfs(target);
}

/** 在 PATH 里找一个可执行文件（不引依赖，`which` 也要起进程，没必要）。 */
function findOnPath(binary: string): string | undefined {
	const raw = process.env.PATH ?? "";
	for (const dir of raw.split(":")) {
		if (!dir) continue;
		const candidate = `${dir}/${binary}`;
		try {
			accessSync(candidate, constants.X_OK);
			return candidate;
		} catch {
			// 这个目录没有，继续找。
		}
	}
	return undefined;
}

/**
 * 沙箱能不能用。
 *
 * 两种事实被塞进同一个缓存键就是 `e6c5bc2` 的病根，这里必须分开：
 * - 「**这台机器**有没有沙箱」——`bwrap` 装没装、容器里许不许建 user namespace。
 *   与 cwd 无关，可以缓存；键是 `bwrap` 的**绝对路径**（换 PATH / 换安装位置就重探）。
 * - 「**这个目录**能不能起沙箱」——cwd 是**会变的**（目录刚建、刚删、worktree 被清理）。
 *   这是「这一条跑不成」，不是「这台机器没沙箱」，**不写缓存**，每次只看 stat。
 *
 * 两个方向都曾经出事：坏目录先探（缓存 false）⇒ 整台机器永久降级到严格白名单；
 * 好目录先探（缓存 true）⇒ 目录被删之后 `sandboxCommand()` 仍拼出带坏 `--chdir` 的 argv，
 * 进沙箱才炸（`Command failed: /usr/bin/bwrap ... --chdir /tmp/...`）。
 *
 * 为什么不「只在 cwd 无关的失败上缓存 false」：`execFileSync` 失败时给不出原因，
 * bwrap 把 `setting up uid map` 和 `Can't chdir` 塞进同一条 message，靠 message 猜
 * 等于又造一个字符串判据。宁可固定用 `--chdir /` 探机器能力，让 cwd 走 stat。
 */
let sandboxVerdict: { bwrap: string; ok: boolean } | undefined;

export function sandboxAvailable(cwd?: string): boolean {
	// cwd 这一层单独判、且不写缓存：目录可能刚删/还没建，那是「这一条跑不成」，
	// 不是「这台机器没有沙箱」。只看 stat，不起进程。
	const target = cwd ?? process.cwd();
	try {
		// `isDirectory()` 只说明「这路径确实是个目录」，不说明「能进去」。
		// `chmod 000` 的目录照样 stat 得过（父目录可读就够了），但 bwrap 的
		// `--chdir` 要的是能真的切进去 —— 实测 `bwrap: Can't chdir to …: Permission denied`。
		// 放进来了就是把命令交给一个必然失败的沙箱：用户看到的是 bwrap 的报错，
		// 而不是「这个目录进不去」。R_OK|X_OK 与 `--chdir` 的需求对齐，同进程、不起子进程。
		if (!statSync(target).isDirectory()) return false;
		accessSync(target, constants.R_OK | constants.X_OK);
	} catch {
		return false;
	}

	const bwrap = findOnPath("bwrap");
	if (!bwrap) return false;
	if (sandboxVerdict?.bwrap === bwrap) return sandboxVerdict.ok;
	// 探针固定 `--chdir /`：机器能力与调用方 cwd 无关，别把易变的 cwd 掺进缓存键。
	const argv = sandboxCommand("true", "/");
	let ok = false;
	if (argv) {
		try {
			execFileSync(argv[0]!, argv.slice(1), { stdio: "ignore", timeout: 10_000 });
			ok = true;
		} catch {
			ok = false;
		}
	}
	sandboxVerdict = { bwrap, ok };
	return ok;
}

/**
 * 把 argv 拼回一条单行命令（每段单引号转义）。
 *
 * 只读沙箱要把 `bash -c "<原命令>"` 换成 `bwrap … -- sh -c "<原命令>"`，
 * argv 已经分好词了，拼回去必须逐段转义，否则原命令里的引号会被外层 shell 再解释。
 */
export function shellJoin(argv: string[]): string {
	return argv.map((part) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(part) ? part : `'${part.replace(/'/g, `'\\''`)}'`)).join(" ");
}

/**
 * 将 `tool_call` 中的 `bash` 命令原地包裹进 Linux `bwrap --ro-bind / /` 只读沙箱。
 * 沙箱不可用或未启用时返回 `false`，不改写原命令（由调用方按角色约定兜底）。
 */
export function rewriteReadOnlyBashToolCall(
	record: { toolName?: string; input?: Record<string, unknown>; args?: Record<string, unknown> },
	cwd: string,
	options: { enabled?: boolean; sandboxAvailable?: (dir: string) => boolean } = {},
): boolean {
	if (options.enabled === false) return false;
	if (record.toolName !== "bash") return false;
	const args = record.input ?? record.args;
	const command = typeof args?.command === "string" ? args.command : undefined;
	if (!args || !command?.trim()) return false;
	const checkSandbox = options.sandboxAvailable ?? sandboxAvailable;
	if (!checkSandbox(cwd)) return false;
	const argv = sandboxCommand(command, cwd);
	if (!argv) return false;
	args.command = shellJoin(argv);
	return true;
}
