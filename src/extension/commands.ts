import { existsSync, readFileSync, statSync } from "node:fs";
import {
	resolveConfigScopePath,
	type ConfigPatch,
	type ConfigScope,
} from "../project/config.js";
import {
	assertNamedTeam,
	createTeamDir,
	DEFAULT_TEAM,
	deleteTeamState,
	listTeamNames,
	normalizeTeamName,
	projectTmpDir,
	stewardPaths,
	teamExists,
	wipeStewardState,
	worktreeArtifacts,
	writeActiveTeam,
} from "../project/paths.js";
import { clearProjectTmpDir } from "../project/tmp-cleanup.js";
import { pickLang, type StewardLanguage } from "../i18n/index.js";
import { departmentLabel, numberedRoster } from "../team/department.js";
import { loadTeam, writeJsonAtomic } from "../team/team.js";
import { DEFAULT_CONFIG, type Role, type StewardConfig } from "../team/types.js";
import { withDialogGuard } from "../tui/dialog.js";
import {
	formatSettingsSummary,
	openStewardSettingsDialog,
	parseSettingCliAssignment,
	scopeShortLabel,
	type AvailableModelOption,
	type StewardSettingsBridge,
} from "../tui/settings.js";
import type { MessageZh } from "../workflow/message-zh.js";
import type { StewardRuntime } from "../workflow/runtime.js";
import { readTasks } from "../workflow/task-journal.js";
import { loadWorktrees, pruneStaleWorktreeArtifacts, pruneStaleWorktreeLocks, pruneTeamOrphanBranches, removeWorktree, resolveMergeTarget } from "../workflow/worktree.js";
import type { StewardCommandDeps } from "./steward.js";

/** 命令层文案：按当前界面语言取一份（`zh` 侧逐字保留既有中文，en 为默认）。 */
function tr(lang: StewardLanguage, en: string, zh: string): string {
	return pickLang(lang, { en, zh });
}

/** 命令回显文案：后端回执若带 `messageZh`（人侧中文原文），zh 界面逐字回显中文原文，en 或无中文原文时用 `message`。
 * `messageZh` 只允许命令路径读取：工具 `execute()` 路径已由 `stripMessageZh` 剥离。 */
function humanText(lang: StewardLanguage, res: { message: string } & MessageZh): string {
	return pickLang(lang, { en: res.message, zh: res.messageZh ?? res.message });
}

/** 当前界面语言（未配置即 en）；每次调用现算，热切换即时生效，不缓存。 */
function langOf(deps: StewardCommandDeps): StewardLanguage {
	// 夹具可能整个没有 config 字段（只测命令路径），因此不能直接喂 fullConfigOf。
	const cfg: { language?: StewardLanguage } | undefined = deps.runtime.config;
	return cfg?.language === "zh" ? "zh" : "en";
}

/** `/steward hire` 的参数用法：**唯一一份**，命令入口与参数报错共用（不要在 steward.ts 再写一遍）。 */
const HIRE_USAGE_ZH =
	'用法：/steward hire <name>[:codename] ... [--部门 d | --部门 "带空格的名称"]（成员参数一律写在 --部门 之前：裸写与等号形式都不认后面的游离词；带空格的部门名请用引号）';

/** hire 用法（双语）。CLI 路径一律显式传当前语言。 */
export function hireUsage(lang: StewardLanguage = "en"): string {
	return pickLang(lang, {
		en: 'Usage: /steward hire <name>[:codename] ... [--dept d | --dept "name with spaces"] (member args go before --dept: bare and `=` forms reject any trailing word; quote department names that contain spaces)',
		zh: HIRE_USAGE_ZH,
	});
}

/** 命令行参数写错时的可读错误：调用方包成 notify，而不是当成招人失败。 */
export class HireArgsError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "HireArgsError";
	}
}

/** 部门命令的参数语法错误（引号没闭合、引号里只有空白、引号后面还有游离词）。
 * 与 `HireArgsError` 分开：hire 的文案带完整用法说明，部门命令的用法文案各自在 handler 里。 */
export class DeptArgsError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "DeptArgsError";
	}
}

/**
 * 从 `args[start]` 读一个可能带空格的部门名（只读、不写任何状态）。
 *
 * `parseStewardCommand()` 按空白切 token，**不替用户去引号**，所以 `"AI Infra"` 会作为
 * `"AI` / `Infra"` 两个 token 出现。这里按引号把跨 token 的整段名字拼回来；裸写只取
 * 这一个 token（部门命令里同段还有别的参数，不能贪吃）。
 *
 * 返回的 `next` 是本参数之后第一个**未消费** token 的下标，调用方据此取说明或成员名。
 * 语法错误一律抛 `DeptArgsError`：这样的输入不该被当成部门名去查花名册，更不该发起写操作。
 */
export function readQuotedDeptName(
	flag: string,
	args: readonly string[],
	start: number,
	lang: StewardLanguage = "zh",
): { value: string; next: number; quoted: boolean } {
	const head = args[start] ?? "";
	const quote = head[0] === '"' || head[0] === "'" ? head[0] : "";
	const done = (value: string, next: number): { value: string; next: number; quoted: boolean } => {
		const trimmed = value.trim();
		if (!trimmed) throw new DeptArgsError(tr(lang, `${flag}: the quoted name is blank; a department name cannot be empty`, `${flag} 的引号里只有空白，部门名不能是空的`));
		return { value: trimmed, next, quoted: true };
	};
	if (!quote) return { value: head.trim(), next: start + 1, quoted: false };
	// 整段名字都在这一个 token 里（`"AI Infra"` 这种）。
	const inline = head.slice(1);
	if (inline.endsWith(quote)) return done(inline.slice(0, -1), start + 1);
	const parts = [inline];
	for (let j = start + 1; j < args.length; j++) {
		const raw = args[j] ?? "";
		if (raw.endsWith(quote)) return done([...parts, raw.slice(0, -1)].join(" "), j + 1);
		parts.push(raw);
	}
	throw new DeptArgsError(tr(lang, `${flag}: unclosed quote`, `${flag} 的引号没有闭合`));
}

/** `--dept` / `--部门` 的两种写法：裸写一个 token，或 `--dept=…` 等号形式。 */
const DEPT_FLAG = /^(?:--部门|--dept)$/;
const DEPT_INLINE = /^(?:--部门|--dept)=([\s\S]*)$/;

/**
 * 解析 `recall --dept <部门名>` 的部门名（`rest` 已去掉子命令首词）。
 *
 * 三种写法：`--dept AI Infra`（历史可用：后续所有 token 都是部门名，按单空格拼回）、
 * `--dept "AI Infra"` / `--dept='AI Infra'`（引号形式，跨 token 拼回、引号后不许再有游离词）、
 * `--dept=AI Infra` / `--dept="AI Infra"`（等号形式，值部分与裸写同一套规则）。
 * 返回 `undefined` 表示没写 `--dept`（不是整部门召回）。
 */
export function parseRecallDepartment(rest: readonly string[], lang: StewardLanguage = "zh"): string | undefined {
	let index = -1;
	let inline: string | undefined;
	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i] ?? "";
		if (DEPT_FLAG.test(arg)) {
			index = i;
			break;
		}
		const match = DEPT_INLINE.exec(arg);
		if (match) {
			index = i;
			inline = match[1] ?? "";
			break;
		}
	}
	if (index < 0) return undefined;
	const flag = "--dept";
	// 等号形式把值当成第一个 token，跨 token 与引号的读法与裸写一致。
	const tokens = inline === undefined ? rest.slice(index + 1) : [inline, ...rest.slice(index + 1)];
	const head = tokens[0] ?? "";
	if (head[0] === '"' || head[0] === "'") {
		const read = readQuotedDeptName(flag, tokens, 0, lang);
		const tail = tokens.slice(read.next).filter(Boolean);
		if (tail.length > 0) {
			throw new DeptArgsError(
				tr(
					lang,
					`Department name "${read.value}" is followed by "${tail.join(" ")}"; remove it or move the closing quote to the end of the name`,
					`部门名「${read.value}」的引号后面还有「${tail.join(" ")}」，请去掉或把引号括到名字结尾`,
				),
			);
		}
		return read.value;
	}
	// 裸写/等号裸值：历史语义是后续所有 token 都算部门名（`--dept AI Infra`）。
	const name = tokens.join(" ").trim();
	if (!name) throw new DeptArgsError(tr(lang, "recall --dept needs a department name", "recall --dept 后面要写部门名"));
	return name;
}

/**
 * 解析 `/steward hire w1:阿岩 w2:小满 --部门 docs`。
 *
 * 部门名允许空格（`assertDepartmentName()` 只拒空/换行/制表符/超 24 字），但
 * `/steward` 这一路按空白切参数（`parseStewardCommand()` 用 `text.split(/\s+/)`），
 * 所以 `--部门 AI Infra` 的 `Infra` 分不出是「名字后半截」还是「下一个成员」——
 * 旧实现把它当成员招进了花名册（宋禾 P1 的幽灵成员 `Infra` / `extra`）。
 *
 * 选 B：裸写多个词直接报错、花名册零新增，只接受两种无歧义写法——
 * ① 单个词的部门名，且**成员参数写在它前面**（`hire w1:阿岩 --部门 docs`）；
 * ② 用引号把整段名字括起来（`--部门 "AI Infra"`，引号原样留在 token 里，按引号跨 token 拼回）。
 * 等号形式（`--部门=docs`）同样只取一个 token 作部门名；它**不是**边界凭证——
 * `--部门=AI Infra`、`--部门=docs w1:阿岩` 里后面的词同样归属未知，必须报错。
 * 裸写与等号后面都不允许再跟游离词（同一个 `assertBareBoundary` 把关）：
 * `Infra` 之类被静默当成员招进花名册是宋禾 P1 的幽灵成员。
 * 不做 A 的「join 到下个 `-` 开头 token」：成员参数如果写在 `--部门 docs w1:阿岩`
 * 后面没有 `-` 可停，会被整段吞进部门名，等于换一类静默错。
 */
export function parseHireArgs(
	args: string[],
	lang: StewardLanguage = "zh",
): Array<{ name: string; codename?: string; role: Role; department?: string }> {
	const DASH = /^(?:--部门|--dept)$/;
	const INLINE = /^(?:--部门|--dept)=(.*)$/;
	const out: Array<{ name: string; codename?: string; role: Role; department?: string }> = [];
	let department = "";
	// 单独用布尔记「部门名是否已指定」：`department === ""` 是「还没写」还是「写了个空的」，
	// 靠值判断会漏掉后者，重复指定就会静默覆盖前一个（`--部门 a --部门 b` 只认 b）。
	let departmentSet = false;
	const assertSingleDepartment = (flag: string): void => {
		if (departmentSet) {
			throw new HireArgsError(
				tr(
					lang,
					`Department name given twice: already "${department}", cannot repeat ${flag} (a repeat silently drops the first one)`,
					`部门名只能指定一次：已经写了「${department}」，不能再写 ${flag}（重复指定会静默丢掉前一个）`,
				),
			);
		}
	};
	/**
	 * 从 start 处读一个部门名。裸写与等号形式都只取这一个 token；引号形式按引号跨 token 拼回。
	 * 返回 `quoted` 只为选报错文案：引号只让部门名能带空格，**不是**边界凭证——
	 * 闭合引号之后的裸词归属同样未知（`--部门 "AI" Infra`），一样要拦下来。
	 */
	const readDepartment = (flag: string, start: number, head: string): { value: string; next: number; quoted: boolean } => {
		// 后面直接跟另一个选项（`--部门 --dept` / `--部门=--dept`）时绝不能把选项当部门名。
		if (head.startsWith("-") && !(head[0] === '"' || head[0] === "'")) {
			throw new HireArgsError(tr(lang, `${flag} needs a department name (not another option)`, `${flag} 后面要写部门名（不是另一个选项）`));
		}
		// 引号形式：parseStewardCommand 不替用户去引号，`"` 会原样留在 token 里，
		// 这里按引号把跨 token 的整段名字拼回来——这是命令行里唯一能带空格的写法。
		const quote = head[0] === '"' || head[0] === "'" ? head[0] : "";
		if (quote) {
			const quoted = (value: string, next: number): { value: string; next: number; quoted: boolean } => {
				const trimmed = value.trim();
				if (!trimmed) throw new HireArgsError(tr(lang, `${flag}: the quoted name is blank; a department name cannot be empty`, `${flag} 的引号里只有空白，部门名不能是空的`));
				return { value: trimmed, next, quoted: true };
			};
			// 整段名字都在这一个 token 里（`--部门 "AI"` 这种）。
			if (head.length > 1 && head.endsWith(quote)) return quoted(head.slice(1, -1), start + 1);
			const parts = [head.slice(1)];
			for (let j = start + 1; j < args.length; j++) {
				const raw = args[j] ?? "";
				if (raw.endsWith(quote)) return quoted([...parts, raw.slice(0, -1)].join(" "), j + 1);
				parts.push(raw);
			}
			throw new HireArgsError(tr(lang, `${flag}: unclosed quote`, `${flag} 的引号没有闭合`));
		}
		return { value: head.trim(), next: start + 1, quoted: false };
	};
	/**
	 * 边界不明：后面的词可能是名字后半截、也可能是下一个成员，再往下吃就会招进
	 * 幽灵成员（宋禾 P1），所以裸写、等号、引号三种形式一律报错并给出合法写法。
	 */
	const assertBareBoundary = (flag: string, read: { value: string; next: number; quoted: boolean }, head: string): void => {
		const extra = args[read.next];
		if (extra === undefined || extra.startsWith("-")) return;
		if (read.quoted) {
			throw new HireArgsError(
				tr(
					lang,
					`Department name "${read.value}" is followed by "${extra}", which would be taken as a new member. Put member args before ${flag}: ${flag} "${read.value}"`,
					`部门名「${read.value}」的引号后面还有「${extra}」，会被当成新成员。请把成员参数写在 ${flag} 之前：${flag} "${read.value}"`,
				),
			);
		}
		throw new HireArgsError(
			tr(
				lang,
				`Department name "${[head, extra].join(" ")}…" contains a space, so the next word would be taken as a new member. Put member args before ${flag}, or quote the whole name: ${flag} "…"`,
				`部门名「${[head, extra].join(" ")}…」带空格，后面的词会被当成新成员。请把成员参数写在 ${flag} 之前，或把名字用引号括起来：${flag} "…"`,
			),
		);
	};
	for (let i = 0; i < args.length; i++) {
		const arg = args[i] ?? "";
		const inline = INLINE.exec(arg);
		if (inline) {
			// 等号形式只省掉「读下一个 token」这一跳，边界判定与裸写完全一致：
			// 部门名到空白结束，但后面的游离词仍归属未知（`--部门=AI Infra` / `--部门=docs w1:阿岩`），必须报错。
			const flag = arg.slice(0, arg.indexOf("="));
			assertSingleDepartment(flag);
			const head = inline[1] ?? "";
			if (!head.trim()) throw new HireArgsError(tr(lang, `${flag}= needs a department name`, `${flag} 等号后面要写部门名`));
			const read = readDepartment(flag, i, head);
			if (!read.value) throw new HireArgsError(tr(lang, `Department name after ${flag} cannot be empty`, `${flag} 后面的部门名不能是空的`));
			assertBareBoundary(flag, read, head);
			department = read.value;
			departmentSet = true;
			i = read.next - 1;
			continue;
		}
		if (DASH.test(arg)) {
			assertSingleDepartment(arg);
			const head = args[i + 1];
			if (head === undefined) throw new HireArgsError(tr(lang, `${arg} needs a department name`, `${arg} 后面要写部门名`));
			const rid = readDepartment(arg, i + 1, head);
			if (!rid.value) throw new HireArgsError(tr(lang, `Department name after ${arg} cannot be empty`, `${arg} 后面的部门名不能是空的`));
			assertBareBoundary(arg, rid, head);
			department = rid.value;
			departmentSet = true;
			i = rid.next - 1;
			continue;
		}
		const [name, codename] = arg.split(":");
		if (!name) continue;
		out.push({ name, codename: codename || undefined, role: "worker" });
	}
	return out.map((entry) => ({ ...entry, department }));
}

export function renderRoster(
	rows: ReturnType<StewardRuntime["lines"]>,
	focus?: string,
	departments?: ReadonlyArray<{ name: string; parent?: string; depth?: number }>,
	lang: StewardLanguage = "en",
): string[] {
	const metaByDept = new Map((departments ?? []).map((d) => [d.name, d]));
	const hasHierarchy = Boolean(departments?.some((d) => (d.depth ?? 1) > 1 || Boolean(d.parent)));
	const order = hasHierarchy ? departments?.map((d) => d.name) : undefined;
	return [...numberedRoster(rows, order)].flatMap(([department, group]) => {
		const meta = department ? metaByDept.get(department) : undefined;
		const depth = department ? Math.max(1, meta?.depth ?? 1) : 0;
		const indent = depth > 1 ? "  ".repeat(depth - 1) : "";
		const heading = depth > 1 && meta?.parent
			? tr(lang, `${indent}└─ "${department}" department (under ${meta.parent})`, `${indent}└─ 「${department}」部门（隶属 ${meta.parent}）`)
			: `${indent}${departmentLabel({ department }, lang)}`;
		return [
			heading,
			...group.map(({ member, number }) => {
				const marker = member.name === focus ? "▸ " : "  ";
				const tool = member.currentTool ? ` · ${member.currentTool}` : "";
				return `${indent}${marker}${number}. ${member.codename}(${member.name}) · ${member.role} · ${member.state}${tool}`;
			}),
		];
	});
}

const PARENT_FLAG = /^(?:--parent|--父部门)$/;
const PARENT_INLINE = /^(?:--parent|--父部门)=([\s\S]*)$/;

export async function handleDeptCommand(rest: string[], deps: StewardCommandDeps): Promise<void> {
	const { runtime, ctx } = deps;
	const lang = langOf(deps);
	const action = rest[0] ?? "";
	if (!action) {
		const depts = runtime.departmentLines();
		const direct = runtime.directMembers();
		const lines = depts.map((d) => {
			const depth = Math.max(1, d.depth ?? 1);
			const prefix = depth > 1 ? `${"  ".repeat(depth - 1)}└─ ` : "";
			const parentTag = d.parent ? tr(lang, ` (under ${d.parent})`, `（隶属 ${d.parent}）`) : "";
			const leadText = d.vacancy
				? tr(
					lang,
					`(manager vacancy; fill it with /steward dept lead ${d.name} <member>)`,
					`（部长空缺，用 /steward dept lead ${d.name} <成员> 补任）`,
				)
				: tr(lang, `manager ${d.manager}`, `部长 ${d.manager}`);
			const sep = pickLang(lang, { en: ", ", zh: "、" });
			const list = d.members.join(sep) || tr(lang, "(no members)", "（无成员）");
			return tr(
				lang,
				`${prefix}"${d.name}"${parentTag}· ${leadText} · ${list}`,
				`${prefix}「${d.name}」${parentTag}· ${leadText} · ${list}`,
			);
		});
		const directList = direct.length
			? direct.map((n) => `${runtime.codenameOf(n)}(${n})`).join(pickLang(lang, { en: ", ", zh: "、" }))
			: tr(lang, "(none)", "（无）");
		lines.push(tr(lang, `Boss direct · ${directList}`, `boss 直属 · ${directList}`));
		ctx.ui.notify(lines.join("\n"), "info");
		return;
	}
	if (action === "move") {
		const usage = tr(
			lang,
			'Usage: /steward dept move <dept|direct> <member...> (quote department names that contain spaces: /steward dept move "AI Infra" w1 w2)',
			'用法：/steward dept move <部门名|direct> <成员名...>（带空格的部门名请用引号：/steward dept move "AI Infra" w1 w2）',
		);
		let target: string;
		let members: string[];
		try {
			const read = readQuotedDeptName("move", rest, 1, lang);
			target = read.value;
			members = rest.slice(read.next).map((token) => token.trim()).filter(Boolean);
		} catch (error) {
			ctx.ui.notify(`${(error as Error).message}\n${usage}`, "warning");
			return;
		}
		if (!target || members.length === 0) {
			ctx.ui.notify(usage, "warning");
			return;
		}
		if (typeof runtime.moveMembers !== "function") {
			ctx.ui.notify(tr(lang, "This runtime does not support moving department members", "当前运行时不支持部门成员调动"), "error");
			return;
		}
		const result = await runtime.moveMembers(target, members);
		ctx.ui.notify(humanText(lang, result), result.ok ? "info" : "error");
		return;
	}
	if (action === "suspend" || action === "dissolve") {
		const usage = tr(
			lang,
			`Usage: /steward dept ${action} <dept> [note] (quote department names that contain spaces: /steward dept ${action} "AI Infra" [note])`,
			`用法：/steward dept ${action} <部门名> [说明]（带空格的部门名请用引号：/steward dept ${action} "AI Infra" [说明]）`,
		);
		// 部门名带空格时必须用引号：裸写的第二个词是「说明」还是名字后半截分不出来，
		// 旧实现只取首个 token，`dept suspend AI Infra` 会去找名为 `AI` 的部门、
		// `dept suspend "AI Infra"` 会去找名为 `"AI` 的部门 —— 两种都只会得到「没有部门」。
		let name: string;
		let note: string;
		try {
			const read = readQuotedDeptName(action, rest, 1, lang);
			name = read.value;
			note = rest.slice(read.next).join(" ").trim();
		} catch (error) {
			ctx.ui.notify(`${(error as Error).message}\n${usage}`, "warning");
			return;
		}
		if (!name) {
			ctx.ui.notify(usage, "warning");
			return;
		}
		const ok = await ctx.ui.confirm(
			tr(lang, `Dissolve "${name}"`, `解散「${name}」`),
			tr(
				lang,
				"Every member of this department steps away together (their current work pauses and their workspaces are archived); the whole department can be recalled within 30 minutes. Continue?",
				"整部门成员会一起暂离（手上的活停下、现场归档），30 分钟内可以整部门召回。继续？",
			),
		);
		if (!ok) {
			ctx.ui.notify(tr(lang, "Cancelled", "已取消"), "info");
			return;
		}
		const result = await runtime.suspendDepartment(name, note);
		ctx.ui.notify(humanText(lang, result), result.ok ? "info" : "error");
		return;
	}
	if (action === "new" || action === "lead") {
		const usage = action === "new"
			? tr(
				lang,
				'Usage: /steward dept new <dept> <member> [--parent <parent dept>] (quote department names that contain spaces: /steward dept new "AI Infra" <member>)',
				'用法：/steward dept new <部门名> <成员名> [--parent <父部门>]（带空格的部门名请用引号：/steward dept new "AI Infra" <成员名>）',
			)
			: tr(
				lang,
				'Usage: /steward dept lead <dept> <member> (quote department names that contain spaces: /steward dept lead "AI Infra" <member>)',
				'用法：/steward dept lead <部门名> <成员名>（带空格的部门名请用引号：/steward dept lead "AI Infra" <成员名>）',
			);
		let name: string;
		let who: string | undefined;
		let parent: string | undefined;
		try {
			const read = readQuotedDeptName(action, rest, 1, lang);
			name = read.value;
			const tail = rest.slice(read.next).filter((token) => token !== "");
			const positional: string[] = [];
			for (let i = 0; i < tail.length; i += 1) {
				const token = tail[i]!;
				if (action === "new" && PARENT_FLAG.test(token)) {
					if (i + 1 >= tail.length) throw new DeptArgsError(tr(lang, "--parent needs a parent department name", "--parent 后面要写父部门名"));
					const parsed = readQuotedDeptName("--parent", tail, i + 1, lang);
					parent = parsed.value;
					i = parsed.next - 1;
					continue;
				}
				const inlineMatch = action === "new" ? PARENT_INLINE.exec(token) : null;
				if (inlineMatch) {
					const first = inlineMatch[1] ?? "";
					if (!first) throw new DeptArgsError(tr(lang, "--parent= needs a parent department name", "--parent= 后面要写父部门名"));
					const parsed = readQuotedDeptName("--parent", [first, ...tail.slice(i + 1)], 0, lang);
					parent = parsed.value;
					i += parsed.next - 1;
					continue;
				}
				positional.push(token);
			}
			// 成员名只认一个 token：多出来的词归属未知（可能是部门名后半截、也可能是笔误的第二个成员），
			// 旧实现只取 `rest[2]`，`dept new AI Infra d2` 会拿 `Infra` 当部长去查花名册。
			if (positional.length > 1) {
				throw new DeptArgsError(
					tr(
						lang,
						`Only one member name: the extra words in "${positional.join(" ")}" are ambiguous; quote department names that contain spaces`,
						`成员名只写一个：「${positional.join(" ")}」里多出来的词归属未知，带空格的部门名请用引号`,
					),
				);
			}
			who = positional[0];
		} catch (error) {
			ctx.ui.notify(`${(error as Error).message}\n${usage}`, "warning");
			return;
		}
		if (!name || !who) {
			ctx.ui.notify(usage, "warning");
			return;
		}
		const result = action === "new"
			? await runtime.createDepartment(name, who, parent ? { parent } : undefined)
			: await runtime.appointManager(name, who);
		ctx.ui.notify(humanText(lang, result), result.ok ? "info" : "error");
		return;
	}
	ctx.ui.notify(
		tr(
			lang,
			`Unknown subcommand: dept ${action} (use new / move / lead / suspend, or no argument for the list)`,
			`不认识的子命令：dept ${action}（用 new / move / lead / suspend，或不带参数看列表）`,
		),
		"warning",
	);
}

export async function handleRecallCommand(rest: string[], restText: string, deps: StewardCommandDeps): Promise<void> {
	const { runtime, ctx } = deps;
	const lang = langOf(deps);
	const deptUsage = tr(
		lang,
		'Usage: /steward recall --dept <dept> (quote department names that contain spaces: /steward recall --dept "AI Infra"; --dept="AI Infra" also works)',
		"用法：/steward recall --dept <部门名>（带空格的部门名请用引号：/steward recall --dept \"AI Infra\"，也可写 --dept=\"AI Infra\"）",
	);
	let deptName: string | undefined;
	try {
		deptName = parseRecallDepartment(rest, lang);
	} catch (error) {
		ctx.ui.notify(`${(error as Error).message}\n${deptUsage}`, "warning");
		return;
	}
	if (deptName !== undefined) {
		const name = deptName;
		if (!name) {
			ctx.ui.notify(deptUsage, "warning");
			return;
		}
		const result = await runtime.recall(name, { department: true });
		ctx.ui.notify(humanText(lang, result), result.ok ? "info" : "error");
		return;
	}
	const target = restText.trim();
	if (!target) {
		const list = runtime.recalls();
		if (list.length === 0) {
			ctx.ui.notify(
				tr(
					lang,
					"No members to recall (the away window is 30 minutes; expired ones have already left)",
					"没有待召回的成员（暂离窗口 30 分钟，过期的已自动离职）",
				),
				"info",
			);
			return;
		}
		const now = Date.now();
		ctx.ui.notify(
			list
				.map((entry) => {
					const left = Math.max(0, Math.round((entry.deadline - now) / 60000));
					const where = entry.department || tr(lang, "Boss direct", "boss 直属");
					const why = entry.reason === "suspend"
						? tr(lang, "department dissolved", "部门解散")
						: tr(lang, "individual dismissal", "个人解雇");
					return tr(
						lang,
						`${entry.codename}(${entry.name}) · ${where} · ${why} · ${left} min left`,
						`${entry.codename}(${entry.name}) · ${where} · ${why} · 还剩 ${left} 分钟`,
					);
				})
				.join("\n"),
			"info",
		);
		return;
	}
	const result = await runtime.recall(target);
	ctx.ui.notify(humanText(lang, result), result.ok ? "info" : "error");
}

export function handleDeliveryCommand(want: string, deps: StewardCommandDeps): void {
	const { runtime, ctx } = deps;
	const lang = langOf(deps);
	if (want !== "auto" && want !== "steer" && want !== "queue") {
		const bad = want ? tr(lang, `"${want}" is not a valid mode; `, `「${want}」不是合法模式；`) : "";
		ctx.ui.notify(
			tr(
				lang,
				`${bad}current delivery mode: ${runtime.config.bossDelivery} (usage: /steward delivery auto|steer|queue)`,
				`${bad}当前回执方式：${runtime.config.bossDelivery}（用法：/steward delivery auto|steer|queue）`,
			),
			"info",
		);
		return;
	}
	const path = runtime.paths.config;
	let raw: Record<string, unknown> = {};
	try {
		const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(tr(lang, "the config must be a JSON object", "配置必须是 JSON 对象"));
		raw = parsed as Record<string, unknown>;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
			ctx.ui.notify(
				tr(lang, `Cannot read ${path}: ${(error as Error).message}`, `无法读取 ${path}：${(error as Error).message}`),
				"error",
			);
			return;
		}
	}
	try {
		writeJsonAtomic(path, { ...raw, bossDelivery: want });
	} catch (error) {
		ctx.ui.notify(
			tr(lang, `Failed to write the delivery mode: ${(error as Error).message}`, `回执方式写入失败：${(error as Error).message}`),
			"error",
		);
		return;
	}
	(runtime.config as { bossDelivery: string }).bossDelivery = want;
	ctx.ui.notify(
		want === "auto"
			? tr(lang, "Delivery set to auto: normal completions queue into a summary; failures and blockers are injected immediately", "回执改成 auto：正常完工排队汇总，失败与阻塞告警立刻插入")
			: want === "steer"
				? tr(lang, "Delivery set to steer: injected immediately even while boss is working (seen on the spot)", "回执改成 steer：boss 干活时也会立刻插入（当场看到）")
				: tr(lang, "Delivery set to queue: delivered after boss's current turn (no longer a follow-up prompt)", "回执改成 queue：等 boss 这一轮结束再给（不再是 Follow-up 提示）"),
		"info",
	);
}

function collectAvailableModels(ctx: StewardCommandDeps["ctx"]): AvailableModelOption[] {
	const registry = ctx.modelRegistry as
		| {
				getAvailable?: () => readonly { provider?: unknown; id?: unknown }[];
				getAll?: () => readonly { provider?: unknown; id?: unknown }[];
		  }
		| undefined;
	const raw = registry?.getAvailable?.() ?? registry?.getAll?.() ?? [];
	const out: AvailableModelOption[] = [];
	for (const item of raw) {
		if (typeof item?.provider === "string" && item.provider && typeof item?.id === "string" && item.id) {
			out.push({ provider: item.provider, id: item.id });
		}
	}
	return out;
}

function fullConfigOf(partial: StewardCommandDeps["runtime"]["config"]): StewardConfig {
	return {
		...DEFAULT_CONFIG,
		...partial,
		language: partial.language === "zh" || partial.language === "en" ? partial.language : DEFAULT_CONFIG.language,
		bossDelivery:
			partial.bossDelivery === "steer" || partial.bossDelivery === "queue" || partial.bossDelivery === "auto"
				? partial.bossDelivery
				: DEFAULT_CONFIG.bossDelivery,
		memberCompaction: {
			...DEFAULT_CONFIG.memberCompaction,
			...(partial.memberCompaction ?? {}),
		},
	};
}

export async function handleSettingsCommand(rest: string[], deps: StewardCommandDeps): Promise<void> {
	const { runtime, ctx } = deps;
	const isNamedTeam = (runtime.paths.teamName ?? DEFAULT_TEAM) !== DEFAULT_TEAM;
	const availableScopes: ConfigScope[] = isNamedTeam ? ["team", "project", "global"] : ["project", "team", "global"];
	const defaultScope: ConfigScope = isNamedTeam ? "team" : "project";
	const currentLang = () => fullConfigOf(runtime.config).language;

	const applyHotPatch = (patch: ConfigPatch, scope: ConfigScope, label?: string): { ok: boolean; message: string } => {
		if (typeof runtime.updateConfig !== "function") {
			const lang = currentLang();
			return {
				ok: false,
				message: lang === "zh" ? "当前运行时不支持热更新配置" : "Runtime does not support hot config updates",
			};
		}
		try {
			const res = runtime.updateConfig(patch, { scope });
			const lang = res.config.language ?? currentLang();
			deps.onConfigUpdated?.({ codemodeChanged: res.codemodeChanged });
			const scopeName = scopeShortLabel(res.scope, lang);
			if (lang === "zh") {
				const memberNote = res.dirtyMembers > 0 ? ` · ${res.dirtyMembers} 名在岗成员将在下次派活平滑同步` : "";
				const bossNote = res.codemodeChanged ? " · Boss codemode 已即时热切换" : "";
				const prefix = label ? `${label}` : "配置已更新";
				return {
					ok: true,
					message: `已保存并热生效（${scopeName}）：${prefix}${memberNote}${bossNote}`,
				};
			}
			const memberNote = res.dirtyMembers > 0 ? ` · ${res.dirtyMembers} member(s) will sync on next turn` : "";
			const bossNote = res.codemodeChanged ? " · Boss codemode toggled live" : "";
			const prefix = label ? `${label}` : "Settings updated";
			return {
				ok: true,
				message: `Saved & hot-applied (${scopeName}): ${prefix}${memberNote}${bossNote}`,
			};
		} catch (error) {
			const lang = currentLang();
			return {
				ok: false,
				message:
					lang === "zh"
						? `保存配置失败：${(error as Error).message}`
						: `Failed to save settings: ${(error as Error).message}`,
			};
		}
	};

	const head = (rest[0] ?? "").toLowerCase();
	if (head === "--plain" || head === "plain" || head === "list" || head === "show") {
		const path = resolveConfigScopePath(runtime.paths, defaultScope);
		const text = formatSettingsSummary(fullConfigOf(runtime.config), path);
		ctx.ui.notify(text, "info");
		if (ctx.hasUI === false) process.stderr.write(`${text}\n`);
		return;
	}

	if (head === "set") {
		let scope: ConfigScope = defaultScope;
		const positional: string[] = [];
		for (const token of rest.slice(1)) {
			if (token === "--global" || token === "-g") {
				scope = "global";
			} else if (token === "--project" || token === "-p") {
				scope = "project";
			} else if (token === "--team" || token === "-t") {
				scope = "team";
			} else {
				positional.push(token);
			}
		}
		const [keyRaw = "", ...valParts] = positional;
		const parsed = parseSettingCliAssignment(keyRaw, valParts.join(" "), currentLang());
		if (!parsed.ok) {
			ctx.ui.notify(parsed.message, "warning");
			return;
		}
		const applied = applyHotPatch(parsed.patch, scope, parsed.display);
		ctx.ui.notify(applied.message, applied.ok ? "info" : "error");
		return;
	}

	if (rest.length > 0) {
		const lang = currentLang();
		ctx.ui.notify(
			lang === "zh"
				? "用法：/steward settings（交互面板）| /steward settings --plain | /steward settings set <key> <value> [--global|--project|--team]"
				: "Usage: /steward settings (interactive) | /steward settings --plain | /steward settings set <key> <value> [--global|--project|--team]",
			"warning",
		);
		return;
	}

	const bridge: StewardSettingsBridge = {
		getConfig: () => fullConfigOf(runtime.config),
		getAvailableScopes: () => availableScopes,
		getInitialScope: () => defaultScope,
		describeScope: (scope, lang) => {
			const effectiveLang = lang ?? currentLang();
			const shortName = scopeShortLabel(scope, effectiveLang);
			try {
				return `${shortName} (${resolveConfigScopePath(runtime.paths, scope)})`;
			} catch {
				return shortName;
			}
		},
		getAvailableModels: () => collectAvailableModels(ctx),
		applyPatch: (patch, scope) => {
			const res = applyHotPatch(patch, scope);
			return { ...res, config: fullConfigOf(runtime.config) };
		},
	};

	const opened = await openStewardSettingsDialog(ctx as unknown as Parameters<typeof openStewardSettingsDialog>[0], bridge);
	if (!opened) {
		const path = resolveConfigScopePath(runtime.paths, defaultScope);
		const text = formatSettingsSummary(fullConfigOf(runtime.config), path);
		ctx.ui.notify(text, "info");
		if (ctx.hasUI === false) process.stderr.write(`${text}\n`);
	}
}

function formatBytesCompact(bytes: number): string {
	if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
	if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${bytes} B`;
}

/**
 * `/steward clear`：纯粹的临时文件清理工具（只清空 `.pi/steward/tmp/`，不碰任何团队数据）。
 * 清空团队状态归口至 `/steward team clear [名称] [--force]`。
 */
export function handleClearCommand(rest: string[], deps: StewardCommandDeps): void {
	const { ctx } = deps;
	const lang = langOf(deps);
	const extra = rest.filter((arg) => arg !== "tmp" && arg !== "--tmp");
	if (extra.length > 0) {
		ctx.ui.notify(
			tr(
				lang,
				"/steward clear only cleans the project temp directory .pi/steward/tmp/ (no team data is touched); to wipe a team use /steward team clear [name] [--force]",
				"/steward clear 仅用于清理项目临时目录 .pi/steward/tmp/（不碰任何团队数据）；如需清空团队请用 /steward team clear [名称] [--force]",
			),
			"warning",
		);
		return;
	}
	const tmpDir = projectTmpDir(ctx.cwd);
	const result = clearProjectTmpDir(tmpDir);
	if (result.removed.length === 0 && result.errors === 0) {
		ctx.ui.notify(tr(lang, `Temp directory ${tmpDir} is already empty; nothing to clean`, `临时目录 ${tmpDir} 已是空的，无需清理`), "info");
		return;
	}
	const errNote = result.errors > 0
		? tr(lang, ` (${result.errors} item(s) failed to clean)`, `（另有 ${result.errors} 项清理失败）`)
		: "";
	ctx.ui.notify(
		tr(
			lang,
			`Cleaned temp directory ${tmpDir}: removed ${result.removed.length} item(s), freed ${formatBytesCompact(result.freedBytes)}${errNote}`,
			`已清理临时目录 ${tmpDir}：删除 ${result.removed.length} 项，释放 ${formatBytesCompact(result.freedBytes)}${errNote}`,
		),
		result.errors > 0 ? "warning" : "info",
	);
}

/** 清空指定团队（默认当前激活团队）的全部状态与日志，绝不误删项目级配置或其他团队。 */
export async function handleTeamClearCommand(rest: string[], deps: StewardCommandDeps): Promise<void> {
	const { runtime, ctx } = deps;
	const lang = langOf(deps);
	const force = rest.some((arg) => arg === "--force" || arg === "-f" || arg === "force");
	const explicitRaw = rest.find((arg) => !arg.startsWith("-") && arg !== "force");
	const currentTeam = deps.currentTeam?.() ?? runtime.paths.teamName ?? DEFAULT_TEAM;
	let teamName = currentTeam;
	if (explicitRaw) {
		try {
			teamName = normalizeTeamName(explicitRaw);
		} catch (error) {
			ctx.ui.notify((error as Error).message, "error");
			return;
		}
		if (!teamExists(ctx.cwd, teamName)) {
			ctx.ui.notify(tr(lang, `Team "${teamName}" does not exist`, `团队「${teamName}」不存在`), "warning");
			return;
		}
	}
	const isCurrent = teamName === currentTeam;
	const root = stewardPaths(ctx.cwd, teamName).root;
	const hasOtherTeams = listTeamNames(ctx.cwd).some((name) => name !== teamName);
	if (!existsSync(root)) {
		ctx.ui.notify(tr(lang, `Nothing to clear (${root} does not exist)`, `没有可清的状态（${root} 不存在）`), "info");
		return;
	}
	const previewArtifacts = (artifacts: string[]) => {
		const head = artifacts.slice(0, 10);
		const more = artifacts.length > head.length
			? tr(lang, `\n… ${artifacts.length - head.length} more (${artifacts.length} total)`, `\n… 另有 ${artifacts.length - head.length} 项（共 ${artifacts.length} 项）`)
			: "";
		return `${head.join("\n")}${more}`;
	};
	const clearCmdHint = teamName === currentTeam ? "/steward team clear --force" : `/steward team clear ${teamName} --force`;
	const retainWorktrees = () => {
		if (force) return false;
		const artifacts = worktreeArtifacts(ctx.cwd, teamName);
		if (!artifacts.length) return false;
		ctx.ui.notify(
			tr(
				lang,
				`Isolated worktrees awaiting review (${artifacts.length} total):\n${previewArtifacts(artifacts)}\n\nInspect them with /steward worktree list, drop them in bulk with /steward worktree drop --all, or force-clean them together with ${clearCmdHint}.`,
				`有待验收的隔离目录（共 ${artifacts.length} 项）：\n${previewArtifacts(artifacts)}\n\n可先用 /steward worktree list 查看、/steward worktree drop --all 批量丢弃，或直接用 ${clearCmdHint} 连同隔离目录一并强制清理。`,
			),
			"warning",
		);
		return true;
	};
	if (retainWorktrees()) return;
	const pendingArtifacts = force ? worktreeArtifacts(ctx.cwd, teamName) : [];
	const scopeHint =
		teamName !== DEFAULT_TEAM
			? tr(lang, `team "${teamName}" (other teams are untouched)`, `团队「${teamName}」（不影响其他团队）`)
			: hasOtherTeams
				? tr(lang, "the default team (named teams and project config are kept)", "默认团队（保留其他命名团队与项目配置）")
				: tr(lang, "the current team", "当前团队");
	const stopNote = isCurrent ? tr(lang, "stop all member tasks and ", "停止所有成员任务并") : "";
	const wipeList = tr(
		lang,
		"team members, session records, logs, reports, notes, the board, the task ledger and plans",
		"团队成员、会话记录、日志、报告、笔记、黑板、任务账本与计划",
	);
	const confirmBody = force && pendingArtifacts.length > 0
		? tr(
			lang,
			`Will ${stopNote}force-discard ${pendingArtifacts.length} isolated worktree/index item(s) and temp branches of ${scopeHint} (unmerged changes will be lost), then wipe ${root}: ${wipeList}.`,
			`将${stopNote}强制丢弃${scopeHint}的 ${pendingArtifacts.length} 项隔离目录/索引及临时分支（未合并改动会丢失），然后清空 ${root}：${wipeList}。`,
		)
		: tr(
			lang,
			`Will ${stopNote}wipe ${root} of ${scopeHint}: ${wipeList}.`,
			`将${stopNote}清空${scopeHint}的 ${root}：${wipeList}。`,
		);
	const ok = await withDialogGuard(() =>
		ctx.ui.confirm(
			force && pendingArtifacts.length > 0
				? tr(lang, `Force-wipe team "${teamName}" and its isolated worktrees?`, `强制清空团队「${teamName}」与隔离目录？`)
				: tr(lang, `Wipe the settings of team "${teamName}"?`, `清空团队「${teamName}」设定？`),
			confirmBody,
		),
	);
	if (!ok) {
		ctx.ui.notify(tr(lang, "Cancelled; nothing was deleted", "已取消，什么都没删"), "info");
		return;
	}
	if (retainWorktrees()) return;
	if (isCurrent) {
		try {
			await runtime.stopAndWait();
			let droppedNote = "";
			if (force && worktreeArtifacts(ctx.cwd, teamName).length > 0) {
				const dropped = runtime.discardAllWorktrees({ force: true });
				if (!dropped.ok) {
					ctx.ui.notify(tr(lang, `Cleanup failed: ${dropped.message}`, `清理失败：${dropped.message}`), "error");
					return;
				}
				if (dropped.dropped > 0) {
					droppedNote = tr(lang, ` (including ${dropped.dropped} isolated worktree/index item(s))`, `（含 ${dropped.dropped} 项隔离目录/索引）`);
				}
			}
			const { removed } = wipeStewardState(ctx.cwd, teamName);
			const branchClean = pruneTeamOrphanBranches(ctx.cwd, teamName, { force });
			const branchNote = formatTeamBranchCleanupNote(branchClean, lang);
			deps.writePlanEntry?.({ task: undefined, bossPlan: null });
			ctx.ui.notify(
				removed.length > 0 || branchNote
					? tr(
						lang,
						`Wiped team "${teamName}"${removed.length > 0 ? `: ${removed.join(", ")}` : ""}${droppedNote}${branchNote}`,
						`已清空团队「${teamName}」${removed.length > 0 ? `：${removed.join("、")}` : ""}${droppedNote}${branchNote}`,
					)
					: tr(lang, "Nothing to clear", "没有可清的状态"),
				"info",
			);
		} catch (error) {
			ctx.ui.notify(tr(lang, `Cleanup failed: ${(error as Error).message}`, `清理失败：${(error as Error).message}`), "error");
		} finally {
			// `stopAndWait()` 已经把 RackPool 标成 closed，此时再 discard 失败或抛错若直接 return，
			// runtime 会挂在已关闭的池上（之后任何 /steward 命令都抛 rack pool is closed）。
			// 复位必须无条件执行：下一轮命令会按需重建 runtime 与 rack 池。
			deps.resetAll();
		}
		return;
	}
	try {
		let droppedNote = "";
		if (force && worktreeArtifacts(ctx.cwd, teamName).length > 0) {
			const records = loadWorktrees(ctx.cwd, teamName);
			for (const record of records) {
				const rm = removeWorktree(record, { force: true, teamName });
				if (!rm.ok) {
					ctx.ui.notify(
						tr(
							lang,
							`Cleanup failed: could not remove isolated worktree ${record.taskId} (${rm.reason ?? "unknown error"})`,
							`清理失败：移除隔离目录 ${record.taskId} 失败（${rm.reason ?? "未知错误"}）`,
						),
						"error",
					);
					return;
				}
			}
			pruneStaleWorktreeArtifacts(ctx.cwd, teamName);
			pruneStaleWorktreeLocks(ctx.cwd, { teamName });
			if (records.length > 0) {
				droppedNote = tr(lang, ` (including ${records.length} isolated worktree(s))`, `（含 ${records.length} 项隔离目录）`);
			}
		}
		const { removed } = wipeStewardState(ctx.cwd, teamName);
		const branchClean = pruneTeamOrphanBranches(ctx.cwd, teamName, { force });
		const branchNote = formatTeamBranchCleanupNote(branchClean, lang);
		ctx.ui.notify(
			removed.length > 0 || branchNote
				? tr(
					lang,
					`Wiped team "${teamName}"${removed.length > 0 ? `: ${removed.join(", ")}` : ""}${droppedNote}${branchNote}`,
					`已清空团队「${teamName}」${removed.length > 0 ? `：${removed.join("、")}` : ""}${droppedNote}${branchNote}`,
				)
				: tr(lang, "Nothing to clear", "没有可清的状态"),
			"info",
		);
	} catch (error) {
		ctx.ui.notify(tr(lang, `Cleanup failed: ${(error as Error).message}`, `清理失败：${(error as Error).message}`), "error");
	}
}

function formatTeamBranchCleanupNote(
	res: ReturnType<typeof pruneTeamOrphanBranches>,
	lang: StewardLanguage = "en",
): string {
	const prunedCount = res.prunedMerged.length + res.prunedSquashed.length + res.prunedForced.length;
	const parts: string[] = [];
	if (prunedCount > 0) parts.push(tr(lang, `pruned ${prunedCount} temp branch(es)`, `已清 ${prunedCount} 条临时分支`));
	if (res.kept.length > 0) parts.push(tr(lang, `kept ${res.kept.length} unmerged temp branch(es)`, `保留 ${res.kept.length} 条未合入临时分支`));
	return parts.length > 0 ? ` (${parts.join(pickLang(lang, { en: ", ", zh: "，" }))})` : "";
}

const TEAM_USAGE_ZH = [
	"用法：",
	"  /steward team                             列出全部团队（* 表示当前激活）",
	"  /steward team create <名称> [--stay]      新建独立团队并立即切换（加 --stay 仅创建不切换）",
	"  /steward team use <名称>                  切换到指定团队（自动暂停原团队运行中任务）",
	"  /steward team clear [名称] [--force]      清空指定团队（默认当前团队）状态与日志（--force 强删隔离目录）",
	"  /steward team delete <名称> [--force]     删除命名团队（不可删 default；--force 强删隔离目录）",
].join("\n");

const TEAM_USAGE_EN = [
	"Usage:",
	"  /steward team                             list all teams (* marks the active one)",
	"  /steward team create <name> [--stay]      create a separate team and switch to it (--stay only creates)",
	"  /steward team use <name>                  switch to a team (pauses the previous team's running tasks)",
	"  /steward team clear [name] [--force]      wipe a team (default: current) state and logs (--force drops isolated worktrees)",
	"  /steward team delete <name> [--force]     delete a named team (default is undeletable; --force drops isolated worktrees)",
].join("\n");

/** team 用法（双语）；`zh` 侧逐字保留既有中文。 */
function teamUsage(lang: StewardLanguage): string {
	return pickLang(lang, { en: TEAM_USAGE_EN, zh: TEAM_USAGE_ZH });
}

/** 兼容旧的无参引用（中文用法，供其它模块串行批接线前使用）。 */
export const TEAM_USAGE = TEAM_USAGE_ZH;

function teamLogSummary(paths: ReturnType<typeof stewardPaths>, lang: StewardLanguage = "en"): string {
	let bytes = 0;
	let files = 0;
	for (const file of [paths.metrics, paths.taskHistory, paths.timeline, paths.tokenTrace]) {
		if (!existsSync(file)) continue;
		try {
			bytes += statSync(file).size;
			files += 1;
		} catch {
			// 忽略并发轮转
		}
	}
	if (files === 0) return tr(lang, "no logs yet", "暂无日志");
	const kb = bytes >= 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${bytes} B`;
	return tr(lang, `${files} log file(s) (${kb})`, `${files} 份日志 (${kb})`);
}

export async function handleTeamCommand(rest: string[], deps: StewardCommandDeps): Promise<void> {
	const { runtime, ctx } = deps;
	const lang = langOf(deps);
	const action = (rest[0] ?? "list").trim().toLowerCase();
	const current = deps.currentTeam?.() ?? runtime.paths.teamName ?? DEFAULT_TEAM;

	if (!rest[0] || action === "list" || action === "ls") {
		const names = listTeamNames(ctx.cwd);
		const lines = names.map((name) => {
			const paths = stewardPaths(ctx.cwd, name);
			const memberCount = existsSync(paths.team) ? Object.keys(loadTeam(paths).members).length : 0;
			const paused = readTasks(paths).length;
			const mark = name === current ? "*" : " ";
			const pausedTag = paused > 0
				? tr(lang, ` · ${paused} resumable`, ` · ${paused} 待恢复`)
				: "";
			return `${mark} ${name}  (${tr(lang, `${memberCount} member(s)`, `${memberCount} 人`)}${pausedTag} · ${teamLogSummary(paths, lang)})  logs: ${paths.logs}`;
		});
		ctx.ui.notify(
			[
				...lines,
				"",
				tr(
					lang,
					"Tip: /steward team create <name> | use <name> | clear [name] | delete <name>",
					"提示：/steward team create <名称> | use <名称> | clear [名称] | delete <名称>",
				),
			].join("\n"),
			"info",
		);
		return;
	}

	if (action === "clear" || action === "wipe" || action === "reset") {
		await handleTeamClearCommand(rest.slice(1), deps);
		deps.onExternalStateChange?.();
		return;
	}

	if (action === "create" || action === "new") {
		const args = rest.slice(1);
		const stay = args.includes("--stay");
		const rawName = args.find((arg) => !arg.startsWith("-"));
		if (!rawName) {
			ctx.ui.notify(teamUsage(lang), "warning");
			return;
		}
		let createdName: string;
		let createdPaths: ReturnType<typeof stewardPaths>;
		try {
			createdPaths = createTeamDir(ctx.cwd, rawName);
			createdName = createdPaths.teamName;
		} catch (error) {
			ctx.ui.notify(tr(lang, `Failed to create the team: ${(error as Error).message}`, `创建团队失败：${(error as Error).message}`), "error");
			return;
		}
		if (stay) {
			ctx.ui.notify(
				tr(
					lang,
					`Created team "${createdName}" (logs: ${createdPaths.logs}); still on "${current}"`,
					`已创建团队「${createdName}」（日志目录：${createdPaths.logs}），当前仍留在「${current}」`,
				),
				"info",
			);
			return;
		}
		if (deps.switchTeam) {
			const res = await deps.switchTeam(createdName);
			ctx.ui.notify(
				res.ok
					? tr(lang, `Created team "${createdName}"; ${res.message}`, `已创建团队「${createdName}」；${res.message}`)
					: tr(lang, `Created team "${createdName}" but the switch failed: ${res.message}`, `已创建团队「${createdName}」，但切换失败：${res.message}`),
				res.ok ? "info" : "error",
			);
			return;
		}
		writeActiveTeam(ctx.cwd, createdName);
		ctx.ui.notify(
			tr(lang, `Created and switched to team "${createdName}" (logs: ${createdPaths.logs})`, `已创建并切换到团队「${createdName}」（日志目录：${createdPaths.logs}）`),
			"info",
		);
		return;
	}

	if (action === "use" || action === "switch") {
		const rawName = rest[1];
		if (!rawName) {
			ctx.ui.notify(teamUsage(lang), "warning");
			return;
		}
		let target: string;
		try {
			target = normalizeTeamName(rawName);
		} catch (error) {
			ctx.ui.notify((error as Error).message, "error");
			return;
		}
		if (!teamExists(ctx.cwd, target)) {
			ctx.ui.notify(
			tr(lang, `Team "${target}" does not exist; create it with /steward team create ${target}`, `团队「${target}」不存在，可先用 /steward team create ${target} 创建`),
			"warning",
		);
			return;
		}
		if (deps.switchTeam) {
			const res = await deps.switchTeam(target);
			ctx.ui.notify(res.message, res.ok ? "info" : "error");
			return;
		}
		writeActiveTeam(ctx.cwd, target);
		ctx.ui.notify(tr(lang, `Switched to team "${target}"`, `已切换到团队「${target}」`), "info");
		return;
	}

	if (action === "delete" || action === "rm" || action === "remove") {
		const args = rest.slice(1);
		const force = args.some((arg) => arg === "--force" || arg === "-f");
		const rawName = args.find((arg) => !arg.startsWith("-"));
		if (!rawName) {
			ctx.ui.notify(teamUsage(lang), "warning");
			return;
		}
		let target: string;
		try {
			target = assertNamedTeam(rawName);
		} catch (error) {
			ctx.ui.notify(
				tr(
					lang,
					`${(error as Error).message} (to wipe default use /steward team clear default)`,
					`${(error as Error).message}（如需清空 default 请用 /steward team clear default）`,
				),
				"error",
			);
			return;
		}
		if (!teamExists(ctx.cwd, target)) {
			ctx.ui.notify(tr(lang, `Team "${target}" does not exist`, `团队「${target}」不存在`), "warning");
			return;
		}
		const artifacts = worktreeArtifacts(ctx.cwd, target);
		if (!force && artifacts.length > 0) {
			ctx.ui.notify(
				tr(
					lang,
					`Team "${target}" has ${artifacts.length} isolated worktree item(s) awaiting review; switch to that team to settle them first, or add --force.`,
					`团队「${target}」存在 ${artifacts.length} 项待处理隔离目录，请先切换到该团队验收/清理，或加 --force 强制删除。`,
				),
				"warning",
			);
			return;
		}
		const paths = stewardPaths(ctx.cwd, target);
		const ok = await withDialogGuard(() =>
			ctx.ui.confirm(
				force && artifacts.length > 0
					? tr(lang, `Force-delete team "${target}" and its isolated worktrees?`, `强制删除团队「${target}」及隔离目录？`)
					: tr(lang, `Delete team "${target}"?`, `删除团队「${target}」？`),
				tr(
					lang,
					`This permanently deletes ${paths.root} (that team's members, sessions, separate logs and task records${target === current ? "; you will be switched back to default" : ""}).`,
					`将永久删除 ${paths.root}（包含该团队的成员、会话、独立日志与任务记录${target === current ? "；删除后自动切回 default" : ""}）。`,
				),
			),
		);
		if (!ok) {
			ctx.ui.notify(tr(lang, "Cancelled; no team was deleted", "已取消，未删除任何团队"), "info");
			return;
		}
		try {
			if (target === current) {
				if (force && artifacts.length > 0) {
					const dropped = runtime.settleAllWorktrees
						? await runtime.settleAllWorktrees({ force: true })
						: runtime.discardAllWorktrees({ force: true });
					if (!dropped.ok) {
						ctx.ui.notify(
							tr(lang, `Failed to force-clean isolated worktrees: ${dropped.message}`, `强制清理隔离目录失败：${dropped.message}`),
							"error",
						);
						return;
					}
				}
				if (deps.switchTeam) {
					await deps.switchTeam(DEFAULT_TEAM, { skipPause: true });
				} else {
					await runtime.stopAndWait();
					deps.resetAll();
				}
			} else if (force && artifacts.length > 0) {
				const records = loadWorktrees(ctx.cwd, target);
				for (const record of records) {
					const removed = removeWorktree(record, { force: true, teamName: target });
					if (!removed.ok) {
						ctx.ui.notify(
							tr(
								lang,
								`Failed to force-clean isolated worktree ${record.taskId}: ${removed.reason ?? "unknown error"}`,
								`强制清理隔离目录 ${record.taskId} 失败：${removed.reason ?? "未知错误"}`,
							),
							"error",
						);
						return;
					}
				}
				pruneStaleWorktreeArtifacts(ctx.cwd, target);
				pruneStaleWorktreeLocks(ctx.cwd, { teamName: target });
			}
			deleteTeamState(ctx.cwd, target);
			const branchClean = pruneTeamOrphanBranches(ctx.cwd, target, { force });
			const branchNote = formatTeamBranchCleanupNote(branchClean, lang);
			ctx.ui.notify(
				target === current
					? tr(lang, `Deleted team "${target}"${branchNote}; switched back to "${DEFAULT_TEAM}"`, `已删除团队「${target}」${branchNote}，当前已切回「${DEFAULT_TEAM}」`)
					: tr(lang, `Deleted team "${target}"${branchNote}`, `已删除团队「${target}」${branchNote}`),
				"info",
			);
		} catch (error) {
			ctx.ui.notify(tr(lang, `Failed to delete the team: ${(error as Error).message}`, `删除团队失败：${(error as Error).message}`), "error");
		}
		return;
	}

	ctx.ui.notify(teamUsage(lang), "warning");
}

function stripMatchingQuotes(value: string): string {
	if (
		value.length >= 2 &&
		((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))
	) {
		return value.slice(1, -1).trim();
	}
	return value.trim();
}

export function parseWorktreeMergeArgs(args: readonly string[], lang: StewardLanguage = "zh"): {
	taskId?: string;
	strategy?: "squash" | "no-ff";
	message?: string;
	error?: string;
} {
	let taskId: string | undefined;
	let strategy: "squash" | "no-ff" | undefined;
	let message: string | undefined;
	const setStrategy = (next: "squash" | "no-ff"): string | undefined => {
		// 两个旗标同时出现时以前是「后写的静默胜出」：用户以为拿到了三路合并，实际可能被压成单条。
		if (strategy && strategy !== next) {
		return tr(lang, "--squash and --no-ff are mutually exclusive; drop one of them", "--squash 与 --no-ff 只能二选一，不能同时指定（请去掉一个）");
	}
		strategy = next;
		return undefined;
	};
	// 旗标token（含 `--message=` 形式）：`-m` 后面跟着它们说明提交说明缺失，不能被当成消息文本。
	const isOptionToken = (value: string): boolean =>
		value === "--squash" || value === "--no-ff" || value === "-m" || value === "--message" || value.startsWith("--message=");
	for (let i = 0; i < args.length; i += 1) {
		const token = args[i]!;
		if (token === "--squash") {
			const conflict = setStrategy("squash");
			if (conflict) return { error: conflict };
			continue;
		}
		if (token === "--no-ff") {
			const conflict = setStrategy("no-ff");
			if (conflict) return { error: conflict };
			continue;
		}
		if (token === "-m" || token === "--message") {
			// `-m` 只吃紧跟的一个参数（含被引号括起来的多词消息）：以前它一路吞到下一个旗标，
			// 把 `-m msg t-xxx` 的 taskId 也吞成了提交说明，任务编号随之丢失。
			const first = args[i + 1];
			if (first === undefined || isOptionToken(first)) {
				return { error: tr(lang, "-m / --message needs a commit message (quote multi-word messages)", "-m / --message 需要提供提交说明（多词消息请用引号括起来）") };
			}
			let raw = args[++i]!;
			const quote = raw.startsWith('"') ? '"' : raw.startsWith("'") ? "'" : undefined;
			if (quote) {
				while (!(raw.length >= 2 && raw.endsWith(quote))) {
					const piece = args[i + 1];
					if (piece === undefined || isOptionToken(piece)) {
					return { error: tr(lang, `unclosed quote in -m / --message: ${raw}`, `-m / --message 的引号未闭合：${raw}`) };
				}
					raw += ` ${args[++i]!}`;
				}
			}
			const joined = stripMatchingQuotes(raw);
			if (!joined) return { error: tr(lang, "-m / --message needs a non-empty commit message", "-m / --message 需要提供非空提交说明") };
			message = joined;
			continue;
		}
		if (token.startsWith("--message=")) {
			const val = stripMatchingQuotes(token.slice("--message=".length));
			if (!val) return { error: tr(lang, "--message= needs a non-empty commit message", "--message= 需要提供非空提交说明") };
			message = val;
			continue;
		}
		if (token.startsWith("-")) {
			return {
				error: tr(
					lang,
					`Unknown merge option: ${token} (supported: --squash, --no-ff, -m <message>)`,
					`不认识的合并选项：${token}（支持 --squash、--no-ff、-m <提交说明>）`,
				),
			};
		}
		if (taskId) {
			return {
				error: tr(
					lang,
					`merge handles one task id at a time (got ${taskId} and ${token}); quote multi-word messages (-m "...")`,
					`merge 一次只能处理一个任务编号（收到 ${taskId} 与 ${token}）：多词提交说明请用引号括起来（-m "..."）`,
				),
			};
		}
		taskId = token;
	}
	return {
		...(taskId ? { taskId } : {}),
		...(strategy ? { strategy } : {}),
		...(message ? { message } : {}),
	};
}

export function parseWorktreeDropArgs(args: readonly string[], lang: StewardLanguage = "zh"): {
	taskId?: string;
	all?: boolean;
	force: boolean;
	error?: string;
} {
	let taskId: string | undefined;
	let all = false;
	let force = false;
	for (const token of args) {
		if (token === "--force") {
			force = true;
			continue;
		}
		if (token === "--all" || token === "all") {
			all = true;
			continue;
		}
		if (token.startsWith("-")) {
			return {
				force,
				all,
				error: tr(
					lang,
					`Usage: drop [--force] <taskId> or drop --all; unknown drop option: ${token}`,
					`用法：drop [--force] <taskId> 或 drop --all；不认识的丢弃选项：${token}`,
				),
			};
		}
		if (taskId) {
			return {
				force,
				all,
				error: tr(
					lang,
					`Usage: drop handles one task id at a time (got ${taskId} and ${token}); use drop --all for batches`,
					`用法：drop 一次只能丢弃一个任务编号（收到 ${taskId} 与 ${token}）；批量请用 drop --all`,
				),
			};
		}
		taskId = token;
	}
	if (all && taskId) {
		return {
			force,
			all,
			error: tr(lang, `Usage: --all cannot be combined with task id ${taskId}`, `用法：--all 不能与任务编号 ${taskId} 同时使用`),
		};
	}
	return { taskId, all, force };
}

export function parseWorktreePruneArgs(args: readonly string[], lang: StewardLanguage = "zh"): {
	allTeams: boolean;
	includeSquashed: boolean;
	dryRun: boolean;
	error?: string;
} {
	let allTeams = false;
	let includeSquashed = false;
	let dryRun = false;
	for (const token of args) {
		if (token === "--all-teams") {
			allTeams = true;
			continue;
		}
		if (token === "--include-squashed") {
			includeSquashed = true;
			continue;
		}
		if (token === "--dry-run") {
			dryRun = true;
			continue;
		}
		return {
			allTeams,
			includeSquashed,
			dryRun,
			error: tr(
				lang,
				`Usage: /steward worktree prune [--all-teams] [--include-squashed] [--dry-run]; unknown option: ${token}`,
				`用法：/steward worktree prune [--all-teams] [--include-squashed] [--dry-run]；不认识的选项：${token}`,
			),
		};
	}
	return { allTeams, includeSquashed, dryRun };
}

export async function handleWorktreeCommand(rest: string[], deps: StewardCommandDeps): Promise<void> {
	const { runtime, ctx } = deps;
	const lang = langOf(deps);
	const action = rest[0];
	const mergeParsed = action === "merge" ? parseWorktreeMergeArgs(rest.slice(1), lang) : undefined;
	if (mergeParsed?.error) {
		ctx.ui.notify(mergeParsed.error, "warning");
		return;
	}
	const dropParsed = action === "drop" ? parseWorktreeDropArgs(rest.slice(1), lang) : undefined;
	if (dropParsed?.error) {
		ctx.ui.notify(dropParsed.error, "warning");
		return;
	}
	const pruneParsed = action === "prune" ? parseWorktreePruneArgs(rest.slice(1), lang) : undefined;
	if (pruneParsed?.error) {
		ctx.ui.notify(pruneParsed.error, "warning");
		return;
	}
	const taskId = action === "merge" ? mergeParsed?.taskId : action === "drop" ? dropParsed?.taskId : rest[1];
	if (!action || action === "list") {
		const records = runtime.worktreeList();
		ctx.ui.notify(
			records.length === 0
				? tr(
					lang,
					"No isolated tasks: temp worktrees are only created for parallel writes; serial runs and non-git repos stay in the main directory",
					"没有隔离中的任务：并行写才会建临时 worktree，串行/非 git 仓库一直在主目录跑",
				)
				: [
					tr(lang, `${records.length} isolated worktree(s):`, `共 ${records.length} 个隔离目录：`),
					...records.map((r) => tr(
						lang,
						`${r.taskId}  ${r.branch || "(no branch)"}  base ${r.base || "unknown"}  ${r.path}`,
						`${r.taskId}  ${r.branch || "(无分支)"}  基线 ${r.base || "未知"}  ${r.path}`,
					)),
					tr(
						lang,
						"Tip: handle one with /steward worktree show|merge|drop <taskId>; safely clean stale entries with /steward worktree prune [--all-teams] [--include-squashed] [--dry-run]; discard in bulk with /steward worktree drop --all",
						"提示：单条处理用 /steward worktree show|merge|drop <taskId>；安全清理失效项用 /steward worktree prune [--all-teams] [--include-squashed] [--dry-run]；批量丢弃用 /steward worktree drop --all",
					),
				].join("\n"),
			"info",
		);
		return;
	}
	if (action === "prune") {
		if (!runtime.pruneWorktrees) {
			ctx.ui.notify(tr(lang, "This runtime does not support worktree prune", "当前运行时不支持 worktree prune"), "warning");
			return;
		}
		const result = runtime.pruneWorktrees({
			pruneOrphanBranches: true,
			...(pruneParsed?.allTeams ? { allTeams: true } : {}),
			...(pruneParsed?.includeSquashed ? { includeSquashed: true } : {}),
			...(pruneParsed?.dryRun ? { dryRun: true } : {}),
		});
		ctx.ui.notify(humanText(lang, result), result.ok ? "info" : "warning");
		return;
	}
	if (action === "drop" && dropParsed?.all) {
		const teamName = deps.currentTeam?.() ?? runtime.paths.teamName;
		const records = runtime.worktreeList();
		const artifacts = worktreeArtifacts(ctx.cwd, teamName);
		if (records.length === 0 && artifacts.length === 0) {
			ctx.ui.notify(tr(lang, "No isolated worktrees to clean up", "没有待清理的隔离目录"), "info");
			return;
		}
		const count = Math.max(records.length, artifacts.length);
		const ok = await ctx.ui.confirm(
			tr(lang, "Discard all isolated worktrees", "批量丢弃隔离目录"),
			tr(
				lang,
				`This force-discards all ${count} isolated worktree/index item(s) and steward/* temp branches; unmerged changes will be lost. Continue?`,
				`将强制丢弃全部 ${count} 项隔离目录/索引及 steward/* 临时分支，未合并的改动会丢失。确认继续？`,
			),
		);
		if (!ok) {
			ctx.ui.notify(tr(lang, "Cancelled", "已取消"), "info");
			return;
		}
		const result = runtime.settleAllWorktrees
			? await runtime.settleAllWorktrees({ force: true })
			: runtime.discardAllWorktrees({ force: true });
		ctx.ui.notify(humanText(lang, result), result.ok ? "info" : "warning");
		return;
	}
	if (!taskId) {
		ctx.ui.notify(
			action === "merge"
				? tr(
					lang,
					'Usage: /steward worktree merge <taskId> [--squash|--no-ff] [-m "message"] (a task id is still required when only -m is given)',
					'用法：/steward worktree merge <taskId> [--squash|--no-ff] [-m "提交说明"]（只写 -m 说明时仍需任务编号）',
				)
				: tr(
					lang,
					"Usage: /steward worktree list | show <taskId> | merge <taskId> | drop [--force] <taskId> | drop --all | prune",
					"用法：/steward worktree list | show <taskId> | merge <taskId> | drop [--force] <taskId> | drop --all | prune",
				),
			"warning",
		);
		return;
	}
	if (action === "show") {
		const result = runtime.inspectWorktree(taskId);
		const m = humanText(lang, result);
		ctx.ui.notify(result.diff ? `${m}\n\n${result.diff}` : m, result.ok ? "info" : "error");
		return;
	}
	if (action === "merge" || action === "drop") {
		const force = action === "drop" && (dropParsed?.force ?? false);
		const strategy = mergeParsed?.strategy;
		const message = mergeParsed?.message;
		// 嵌套目标（合入部门主分支）固定走三路 --no-ff；在确认与任何 Git/目录变更前就拦住不适用的 squash。
		// 与实际 merge、boss 工具预检共用 resolveMergeTarget 的 canonical 判定，兼容旧记录 parentPath 指向根别名。
		const mergeRecord = action === "merge" ? runtime.worktreeList().find((record) => record.taskId === taskId) : undefined;
		const targetPlan = mergeRecord ? resolveMergeTarget(mergeRecord, strategy ? { strategy } : {}) : undefined;
		if (targetPlan && !targetPlan.ok) {
			ctx.ui.notify(targetPlan.reason, "warning");
			return;
		}
		const nestedTarget = targetPlan?.ok === true && targetPlan.plan.isNested;
		const verb =
			action === "merge"
				? tr(
					lang,
					`merge back into the registered base branch${
						strategy === "no-ff"
							? " (--no-ff keeps the branch merge commit)"
							: strategy === "squash"
								? " (--squash compacts into a single linear commit)"
								: nestedTarget
									? " (nested department targets default to a --no-ff three-way merge that preserves the base)"
									: " (root main branch defaults to squash — a single linear commit)"
					}`,
					`合并回登记的基线分支${
						strategy === "no-ff"
							? "（--no-ff 保留分支合并提交）"
							: strategy === "squash"
								? "（--squash 压缩为单条线性提交）"
								: nestedTarget
									? "（嵌套部门目标默认 --no-ff 三路合并保基线）"
									: "（根主分支默认 squash 线性单提交）"
					}`,
				)
				: tr(lang, "discard (the changes are no longer wanted)", "丢弃（改动不要了）");
		const ok = await ctx.ui.confirm(
			tr(lang, "Handle isolated task", "处理隔离任务"),
			tr(lang, `Task ${taskId}: ${verb}?`, `任务 ${taskId}：${verb}？`),
		);
		if (!ok) {
			ctx.ui.notify(tr(lang, "Cancelled", "已取消"), "info");
			return;
		}
		// 有安全入口时统一走它（预检通过后才释放部门主分支的驻留部长，失败自动重绑）；旧桩退回同步实现。
		const mergeOpts = {
			// CLI 是前台操作者，没有可用成员身份：`runtime.focus` 只是界面焦点，既可能是任意成员、也可能
			// 被切走，拿它当 requester 等于让任何人借焦点拿到「部长自合并」豁免。此处不传 requester，
			// 目标部门树的驻留判据按失败关闭处理；只有 runtime-delivery 的 member RPC（已验证代次、
			// 且成员会话同步等待回执）才可传本人身份豁免。
			...(strategy ? { strategy } : {}),
			...(message ? { message } : {}),
		};
		const result = runtime.settleWorktree
			? await runtime.settleWorktree(taskId, action, { force, ...(action === "merge" ? mergeOpts : {}) })
			: action === "merge" ? runtime.mergeWorktree(taskId, mergeOpts) : runtime.discardWorktree(taskId, { force });
		ctx.ui.notify(humanText(lang, result), result.ok ? "info" : "warning");
		return;
	}
	ctx.ui.notify(
		tr(lang, `Unknown subcommand: worktree ${action}`, `不认识的子命令：worktree ${action}`),
		"warning",
	);
}

export function handleSwitchCommand(restText: string, deps: StewardCommandDeps): void {
	const { runtime, ui, ctx } = deps;
	const lang = langOf(deps);
	const want = restText.trim();
	let target = want;
	if (!want) {
		const rows = runtime.lines();
		const current = runtime.focus;
		const who = rows.find((row) => row.name === current)?.codename ?? current ?? "boss";
		const body = renderRoster(rows, current, runtime.departmentLines?.(), lang);
		ctx.ui.notify(
			[
				tr(lang, `Talking to: ${who}`, `对话对象：${who}`),
				...body,
				tr(lang, "Usage: /steward switch <number|codename|name|boss>", "用法：/steward switch <编号|代号|name|boss>"),
			].join("\n"),
			"info",
		);
		return;
	}
	if (/^\d+$/.test(want) || want.startsWith("name:")) {
		const deptLines = runtime.departmentLines?.();
		const order = deptLines?.some((d) => (d.depth ?? 1) > 1 || Boolean(d.parent))
			? deptLines.map((d) => d.name)
			: undefined;
		const roster = [...numberedRoster(runtime.lines(), order).values()].flat();
		const exact = want.startsWith("name:");
		const selected = exact ? roster.find(({ member }) => member.name === want.slice(5)) : roster[Number(want) - 1];
		if (!selected) {
			ctx.ui.notify(
				exact
					? tr(lang, `No such member: ${want.slice(5)}`, `没有这个成员：${want.slice(5)}`)
					: tr(lang, `No member with number ${want}; run /steward status to see the current numbers.`, `没有编号 ${want} 的成员，用 /steward status 查看当前编号。`),
				"error",
			);
			return;
		}
		target = selected.member.name;
	}
	const result = runtime.focusOn(target);
	if (!result.ok) {
		ctx.ui.notify(result.message, "error");
		return;
	}
	ui.refresh();
	ctx.ui.notify(
		result.who === "boss"
			? tr(lang, "Back to boss: your input now goes straight to the boss", "回到 boss：之后输入直接给老板")
			: tr(
				lang,
				`You are now talking directly to ${result.who}; boss keeps collecting reports in the background. /steward switch boss goes back to the boss`,
				`现在直接和 ${result.who} 说话；boss 仍在后台收报告。/steward switch boss 回到老板`,
			),
		"info",
	);
}
