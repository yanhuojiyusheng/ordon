import { runStewardCommand } from "../../../src/index.js";
import { stewardPaths } from "../../../src/project/paths.js";

/** Records collected by the /steward command smoke double, telling whether it really did something. */
export interface CommandCalls {
	notify: string[];
	title: string[];
	attached: number;
	hired: number;
}

/** Shape of the `runStewardCommand` deps (production goes through the same code). */
export type CommandDeps = Parameters<typeof runStewardCommand>[1];

/**
 * Build a set of /steward command dependency doubles: the runtime only implements the fields the command
 * layer touches, and side effects all land in `calls` so assertions can check "what should move did move,
 * what should not move stayed put".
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
			lines: () => [{ name: "w1", codename: "Alex", role: "worker", department: "docs", state: "idle" }],
			costReport: () => [],
			focus: undefined,
			focusOn(name?: string) {
				deps.focusSet = name;
				if (name === "duplicate") {
					return {
						ok: false,
						message: 'codename "duplicate" is used by 2 members (w1, w2): use the internal name, e.g. /steward switch w1',
					};
				}
				return { ok: true, who: name ?? "boss" };
			},
			_focusSet: undefined,
			// Fixture pins zh explicitly: the Chinese command copy and mock errors asserted in this file go through the Chinese regression (the en default is covered elsewhere).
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
