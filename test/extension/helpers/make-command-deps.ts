import { runStewardCommand } from "../../../src/index.js";
import { stewardPaths } from "../../../src/project/paths.js";

/** /steward 命令冒烟替身收集到的「是否真的动过手」记录。 */
export interface CommandCalls {
	notify: string[];
	title: string[];
	attached: number;
	hired: number;
}

/** `runStewardCommand` 的 deps 形状（生产走同一份代码）。 */
export type CommandDeps = Parameters<typeof runStewardCommand>[1];

/**
 * 造一份 /steward 命令依赖替身：runtime 只实现命令层会碰到的字段，
 * 副作用统一记进 `calls`，供断言「该动的动、不该动的没动」。
 */
export function makeCmdDeps(dir: string): { deps: CommandDeps; calls: CommandCalls } {
	const calls: CommandCalls = { notify: [], title: [], attached: 0, hired: 0 };
	const deps = {
		focusSet: undefined as string | undefined,
		runtime: {
			_members: ["w1"],
			members() {
				return this._members;
			},
			lines: () => [{ name: "w1", codename: "阿岩", role: "worker", department: "docs", state: "idle" }],
			costReport: () => [],
			focus: undefined,
			focusOn(name?: string) {
				deps.focusSet = name;
				if (name === "重名") {
					return {
						ok: false,
						message: "代号「重名」有 2 个人在用（w1、w2）：请用内部 name，例如 /steward switch w1",
					};
				}
				return { ok: true, who: name ?? "boss" };
			},
			_focusSet: undefined,
			// 夹具显式 zh：本文件断言的中文命令文案与 mock 报错一律走中文回归（默认 en 另有覆盖）。
			config: { bossDelivery: "steer", language: "zh" },
			paths: stewardPaths(dir),
			blockedByDraft: () => undefined,
			getTaskText: () => "当前没有活跃的执行计划。",
			setTask(task: { title?: string }) {
				calls.title.push(task as unknown as string);
			},
			async hire() {
				calls.hired++;
				return { ok: true, message: "hired" };
			},
			async fire() {
				return { ok: true, message: "fired" };
			},
		},
		ui: {
			enter: () => {},
			attach() {
				calls.attached++;
			},
			exit: () => {},
			refresh: () => {},
		},
		ctx: {
			cwd: dir,
			ui: {
				notify(text: string) {
					calls.notify.push(text);
				},
				confirm: async () => true,
			},
		},
		resetAll: () => {},
	};
	return { deps: deps as unknown as CommandDeps, calls };
}
