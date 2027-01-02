import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth, type TUI } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import { runOrdonCommand, type OrdonCommandDeps } from "../../src/extension/ordon.js";
import { BgOverlayComponent, BgOverlayController, bgOverlayHeight, renderBgOverlayLines, type BgOverlayHostBridge } from "../../src/tui/bg-overlay.js";
import { OrdonPanel } from "../../src/tui/ui.js";
import { createPalette } from "../../src/tui/view/palette.js";
import { AcceptanceRunner, formatRunDisplayId } from "../../src/workflow/acceptance-runner.js";
import { BgTaskManager, type BgTaskView } from "../../src/workflow/bg-tasks.js";
import { GateQueue } from "../../src/workflow/gate-queue.js";
import type { OrdonRuntime } from "../../src/workflow/runtime.js";
import { freshProject } from "../helpers/fixture.js";
import { fakeTheme } from "./_view-helpers.js";

function makeBgTask(overrides: Partial<BgTaskView> & Pick<BgTaskView, "id" | "owner" | "command" | "status">): BgTaskView {
	return {
		dir: "/tmp/demo",
		dirLabel: "root",
		startedAt: 100_000,
		lastOutputAt: 105_000,
		taintedByMerge: false,
		taintReasons: [],
		logFile: "/tmp/demo/bg.log",
		logTruncated: false,
		...overrides,
	};
}

function makeFakeTui(rows = 30): { tui: TUI; renders: number } {
	const box = { renders: 0 };
	const tui = {
		terminal: { rows, columns: 120 },
		requestRender: () => {
			box.renders += 1;
		},
	} as unknown as TUI;
	return {
		tui,
		get renders() {
			return box.renders;
		},
	};
}

describe("tui/ui statusBar background count", () => {
	function makePanel(bgRunning: number, lang: "en" | "zh"): OrdonPanel {
		const fakeRuntime = {
			lines: () => [
				{ name: "w1", codename: "W1", role: "worker", department: "", state: "idle" },
				{ name: "w2", codename: "W2", role: "worker", department: "", state: "idle" },
			],
			focus: undefined,
			currentTask: undefined,
			paths: { teamName: "1222" },
			bossActivePlan: () => undefined,
			bgTasks: { runningCountAll: () => bgRunning },
		} as unknown as OrdonRuntime;
		const theme = fakeTheme("dark") as unknown as Theme;
		return new OrdonPanel(fakeRuntime, theme, () => false, () => lang);
	}

	it("hides background task count when 0 and displays it right after running count when > 0", () => {
		const zeroZh = stripTerminalSequences(makePanel(0, "zh").render(90).join("\n"));
		expect(zeroZh).toContain("0 运行");
		expect(zeroZh).not.toContain("后台");

		const activeZh = stripTerminalSequences(makePanel(2, "zh").render(90).join("\n"));
		expect(activeZh).toContain("0 运行 · 2 后台");

		const zeroEn = stripTerminalSequences(makePanel(0, "en").render(90).join("\n"));
		expect(zeroEn).toContain("0 running");
		expect(zeroEn).not.toContain(" bg");

		const activeEn = stripTerminalSequences(makePanel(3, "en").render(90).join("\n"));
		expect(activeEn).toContain("0 running · 3 bg");
	});
});

describe("tui/bg-overlay half-screen renderer and keyboard interaction", () => {
	const tasks: BgTaskView[] = [
		makeBgTask({
			id: "bg-2",
			owner: "boss",
			command: "pnpm vitest run test/tui/bg-overlay.test.ts --reporter=verbose",
			label: "tui tests",
			status: "running",
			startedAt: 100_000,
			dirLabel: "root",
		}),
		makeBgTask({
			id: "bg-1",
			owner: "m1",
			command: "npm run build",
			status: "passed",
			startedAt: 90_000,
			finishedAt: 98_000,
			exitCode: 0,
			dirLabel: "dept:eng",
		}),
	];

	it("renders split left task list and right full-command header + live output within exact dimensions", () => {
		const palette = createPalette(fakeTheme("dark"), false, "zh");
		const lines = renderBgOverlayLines(100, bgOverlayHeight(36), palette, {
			tasks,
			selectedId: "bg-2",
			focus: "list",
			listScroll: 0,
			outputScroll: 0,
			followBottom: true,
			output: {
				lines: ["RUN v4.1.12", "Authorization: Bearer sk-secret-token-1234567890", "✓ 1 passed"],
				totalLines: 3,
				truncated: false,
			},
			ownerLabel: (o) => (o === "boss" ? "boss" : "阿离"),
			now: 112_000,
			lang: "zh",
		});

		expect(lines).toHaveLength(18);
		for (const line of lines) {
			expect(visibleWidth(line)).toBe(100);
		}
		const plain = stripTerminalSequences(lines.join("\n"));
		expect(plain.startsWith("┌")).toBe(true);
		expect(plain).not.toContain("╭");
		expect(plain).toContain("后台任务 · 1 运行中 · 共 2 项");
		expect(plain).toContain("bg-2 · boss");
		expect(plain).toContain("bg-1 · 阿离");
		expect(plain).toContain("$ pnpm vitest run test/tui/bg-overlay.test.ts --reporter=verbose");
		expect(plain).toContain("✓ 1 passed");
		expect(plain).toContain("↑↓ 切换任务 · Enter/→ 查看输出 · Esc 关闭");
		// M13 redaction: never leak secrets onto canvas.
		expect(plain).not.toContain("sk-secret-token-1234567890");
	});

	it("renders empty state cleanly and falls back to single-pane on narrow terminals", () => {
		const palette = createPalette(fakeTheme("dark"), false, "en");
		const emptyLines = renderBgOverlayLines(80, 12, palette, {
			tasks: [],
			selectedId: undefined,
			focus: "list",
			listScroll: 0,
			outputScroll: 0,
			followBottom: true,
			output: { lines: [], totalLines: 0, truncated: false },
			ownerLabel: (o) => o,
			now: 112_000,
			lang: "en",
		});
		expect(emptyLines).toHaveLength(12);
		expect(stripTerminalSequences(emptyLines.join("\n"))).toContain("No running or recent background tasks.");

		// Narrow width (< 60 cols): list focus shows tasks; output focus shows full command + output.
		const narrowList = stripTerminalSequences(
			renderBgOverlayLines(50, 12, palette, {
				tasks,
				selectedId: "bg-2",
				focus: "list",
				listScroll: 0,
				outputScroll: 0,
				followBottom: true,
				output: { lines: ["hello narrow"], totalLines: 1, truncated: false },
				ownerLabel: (o) => o,
				now: 112_000,
				lang: "en",
			}).join("\n"),
		);
		expect(narrowList).toContain("bg-2 · boss");
		expect(narrowList).not.toContain("hello narrow");

		const narrowOut = stripTerminalSequences(
			renderBgOverlayLines(50, 12, palette, {
				tasks,
				selectedId: "bg-2",
				focus: "output",
				listScroll: 0,
				outputScroll: 0,
				followBottom: true,
				output: { lines: ["hello narrow"], totalLines: 1, truncated: false },
				ownerLabel: (o) => o,
				now: 112_000,
				lang: "en",
			}).join("\n"),
		);
		expect(narrowOut).toContain("$ pnpm vitest");
		expect(narrowOut).toContain("hello narrow");
	});

	it("supports ↑/↓ task switch, Enter/→ output focus, ↑/↓/g/G scrolling, ←/Esc back to list, and Esc close", () => {
		const fake = makeFakeTui(24);
		let closed = 0;
		const outputById: Record<string, string[]> = {
			"bg-2": Array.from({ length: 30 }, (_, i) => `line-${i + 1}`),
			"bg-1": ["build ok"],
		};
		const bridge: BgOverlayHostBridge = {
			getCtx: () => undefined,
			getTasks: () => tasks,
			readOutput: (id) => {
				const lines = outputById[id] ?? [];
				return { lines, totalLines: lines.length, truncated: false };
			},
			ownerLabel: (o) => (o === "boss" ? "boss" : "Ali"),
			getViewConfig: () => ({ language: "en" }),
			getLanguage: () => "en",
		};

		const comp = new BgOverlayComponent(fake.tui, fakeTheme("dark"), bridge, () => {
			closed += 1;
		});
		try {
			// Initial render: list focus on bg-2, auto-followed to bottom (line-30 visible).
			let plain = stripTerminalSequences(comp.render(100).join("\n"));
			expect(comp.currentFocus).toBe("list");
			expect(comp.currentSelectedId).toBe("bg-2");
			expect(plain).toContain("line-30");

			// Down arrow switches to bg-1.
			comp.handleInput("\x1b[B");
			expect(comp.currentSelectedId).toBe("bg-1");
			plain = stripTerminalSequences(comp.render(100).join("\n"));
			expect(plain).toContain("$ npm run build");
			expect(plain).toContain("build ok");

			// Up arrow switches back to bg-2.
			comp.handleInput("\x1b[A");
			expect(comp.currentSelectedId).toBe("bg-2");
			comp.render(100);

			// Right arrow enters output focus.
			comp.handleInput("\x1b[C");
			expect(comp.currentFocus).toBe("output");
			plain = stripTerminalSequences(comp.render(100).join("\n"));
			expect(plain).toContain("←/Esc back to list");

			// `g` scrolls to top (line-1 visible, line-30 scrolled out).
			comp.handleInput("g");
			plain = stripTerminalSequences(comp.render(100).join("\n"));
			expect(plain).toContain("line-1");
			expect(plain).not.toContain("line-30");

			// `G` scrolls back to bottom.
			comp.handleInput("G");
			plain = stripTerminalSequences(comp.render(100).join("\n"));
			expect(plain).toContain("line-30");

			// Left arrow returns to task list without closing.
			comp.handleInput("\x1b[D");
			expect(comp.currentFocus).toBe("list");
			expect(closed).toBe(0);

			// Enter also enters output focus, and Esc returns to task list first (does NOT close yet).
			comp.handleInput("\r");
			expect(comp.currentFocus).toBe("output");
			comp.handleInput("\x1b");
			expect(comp.currentFocus).toBe("list");
			expect(closed).toBe(0);

			// Esc while in list focus closes the overlay.
			comp.handleInput("\x1b");
			expect(closed).toBe(1);
		} finally {
			comp.dispose();
		}
	});

	it("BgOverlayController mounts a 50% bottom-anchored overlay and suspends/resumes cleanly", () => {
		let mountedOptions: Record<string, unknown> | undefined;
		let mountedDone: (() => void) | undefined;
		let openCalls = 0;
		const fakeCtx = {
			hasUI: true,
			mode: "tui",
			ui: {
				custom: (
					factory: (tui: TUI, theme: unknown, kb: unknown, done: () => void) => BgOverlayComponent,
					opts: { overlay?: boolean; overlayOptions?: () => Record<string, unknown> },
				) => {
					openCalls += 1;
					mountedOptions = opts.overlayOptions?.();
					return new Promise<void>((resolve) => {
						mountedDone = resolve;
						const comp = factory(makeFakeTui(30).tui, fakeTheme("dark"), {}, resolve);
						comp.render(100);
					});
				},
			},
		} as unknown as ExtensionContext;

		const bridge: BgOverlayHostBridge = {
			getCtx: () => fakeCtx,
			getTasks: () => tasks,
			readOutput: () => ({ lines: ["ok"], totalLines: 1, truncated: false }),
			ownerLabel: (o) => o,
			getViewConfig: () => ({ language: "en" }),
		};

		const ctrl = new BgOverlayController(bridge);
		expect(ctrl.open(fakeCtx, "bg-1")).toBe(true);
		expect(openCalls).toBe(1);
		expect(mountedOptions).toEqual({
			width: "100%",
			maxHeight: "50%",
			anchor: "bottom-center",
			margin: 0,
		});

		ctrl.suspend();
		expect(ctrl.isOpen).toBe(true);
		ctrl.resume();
		expect(openCalls).toBe(2);
		ctrl.close();
		mountedDone?.();

		// Non-TUI context returns false so caller falls back to plain text.
		const nonTuiCtx = { hasUI: false, mode: "print", ui: {} } as unknown as ExtensionContext;
		expect(ctrl.open(nonTuiCtx)).toBe(false);
	});
});

describe("BgTaskManager team-wide read APIs and /ordon bg command", () => {
	it("lists all owners' tasks, reads redacted live output, and routes /ordon bg to overlay or plain text", async () => {
		const { dir, paths } = freshProject("bg-overlay-cli-");
		let completed: string | undefined;
		const mgr = new BgTaskManager(paths, (ev) => {
			completed = ev.task.id;
		});

		const started = mgr.start({
			owner: "boss",
			command: `node -e "console.log('step-one'); console.log('Authorization: Bearer secret-tok-9999999999'); console.log('step-two')"`,
			label: "demo check",
			dir,
			dirLabel: "root",
		});
		expect(started.ok).toBe(true);
		const id = started.task!.id;

		// Wait for short command to finish.
		const deadline = Date.now() + 5_000;
		while (!completed && Date.now() < deadline) {
			await new Promise((r) => setTimeout(r, 25));
		}
		expect(completed).toBe(id);
		expect(mgr.runningCountAll()).toBe(0);
		expect(mgr.allTasks().map((t) => t.id)).toEqual([id]);

		const out = mgr.readOutputLines(id, 100);
		expect(out.lines.join("\n")).toContain("step-one");
		expect(out.lines.join("\n")).toContain("step-two");
		expect(out.lines.join("\n")).not.toContain("secret-tok-9999999999");

		// /ordon bg opens overlay when openBg returns true, and prints plain text on --plain or when id + lines are given.
		const openedIds: Array<string | undefined> = [];
		const notes: string[] = [];
		const deps = {
			runtime: {
				config: { language: "en" },
				codenameOf: (name: string) => name,
				bgTasks: mgr,
			},
			ui: { enter: () => {}, attach: () => {}, exit: () => {}, refresh: () => {} },
			ctx: {
				cwd: dir,
				hasUI: true,
				ui: {
					notify: (text: string) => notes.push(text),
					confirm: async () => true,
				},
			},
			resetAll: () => {},
			reviewPendingHire: async () => {},
			openBg: (initialId?: string) => {
				openedIds.push(initialId);
				return true;
			},
		} as unknown as OrdonCommandDeps;

		await runOrdonCommand("bg", deps);
		expect(openedIds).toEqual([undefined]);

		await runOrdonCommand(`bg ${id}`, deps);
		expect(openedIds).toEqual([undefined, id]);

		await runOrdonCommand("bg --plain", deps);
		expect(notes[0]).toContain("[BG TASKS 1 · 0 running]");
		expect(notes[0]).toContain(id);

		await runOrdonCommand(`bg ${id} 20`, deps);
		expect(notes[1]).toContain(`[BG TASK ${id}]`);
		expect(notes[1]).toContain("Owner: boss");
		expect(notes[1]).toContain("step-two");
		expect(notes[1]).not.toContain("secret-tok-9999999999");
	});

	it("readOutputLines strips log framing so silent tasks stay empty and output starts at real stdout/stderr", async () => {
		const { dir, paths } = freshProject("bg-overlay-framing-");
		let completed: string | undefined;
		const mgr = new BgTaskManager(paths, (ev) => {
			completed = ev.task.id;
		});
		const waitFor = async (id: string): Promise<void> => {
			const deadline = Date.now() + 5_000;
			while (completed !== id && Date.now() < deadline) {
				await new Promise((r) => setTimeout(r, 25));
			}
			expect(completed).toBe(id);
		};

		const silent = mgr.start({ owner: "boss", command: "true", dir, dirLabel: "root" });
		expect(silent.ok).toBe(true);
		await waitFor(silent.task!.id);
		const silentOut = mgr.readOutputLines(silent.task!.id, 100);
		expect(silentOut.lines).toEqual([]);
		expect(silentOut.totalLines).toBe(0);
		expect(silentOut.truncated).toBe(false);

		const noisy = mgr.start({ owner: "boss", command: "printf 'first\\nsecond\\n'", dir, dirLabel: "root" });
		expect(noisy.ok).toBe(true);
		await waitFor(noisy.task!.id);
		const noisyOut = mgr.readOutputLines(noisy.task!.id, 100);
		expect(noisyOut.lines).toEqual(["first", "second"]);
		expect(noisyOut.totalLines).toBe(2);

		// Multi-line commands write continuation lines into the header; only the exact `# started:` timestamp bounds it.
		const multi = mgr.start({ owner: "boss", command: "echo alpha\necho beta\necho gamma", dir, dirLabel: "root" });
		expect(multi.ok).toBe(true);
		await waitFor(multi.task!.id);
		expect(mgr.readOutputLines(multi.task!.id, 100).lines).toEqual(["alpha", "beta", "gamma"]);

		// A running task whose last line merely looks like a footer must keep that real output.
		const running = mgr.start({ owner: "boss", command: "echo '# finished: hello'; sleep 5", dir, dirLabel: "root" });
		expect(running.ok).toBe(true);
		const runningId = running.task!.id;
		try {
			const deadline = Date.now() + 5_000;
			let runningLines: string[] = [];
			while (Date.now() < deadline) {
				runningLines = mgr.readOutputLines(runningId, 100).lines;
				if (runningLines.includes("# finished: hello")) break;
				await new Promise((r) => setTimeout(r, 25));
			}
			expect(runningLines).toEqual(["# finished: hello"]);
		} finally {
			mgr.cancel("boss", runningId, "test cleanup");
		}
	});

	it("readOutputLines follows the rolling in-memory tail after the 2 MiB log cap while running and after settlement", async () => {
		const { dir, paths } = freshProject("bg-overlay-log-cap-");
		let completed: string | undefined;
		const mgr = new BgTaskManager(paths, (ev) => {
			completed = ev.task.id;
		});
		const total = 2400;
		const lastLinePrefix = `ROW-${String(total - 1).padStart(4, "0")}-`;
		const command = `node -e "for (let i = 0; i < ${total}; i++) console.log('ROW-' + String(i).padStart(4, '0') + '-' + 'x'.repeat(1000)); setTimeout(() => {}, 3000)"`;
		const started = mgr.start({ owner: "boss", command, dir, dirLabel: "root" });
		expect(started.ok, started.text).toBe(true);
		const id = started.task!.id;
		try {
			// Running: once the log cap trips, output must still advance to the newest rows.
			const runningDeadline = Date.now() + 10_000;
			let runningOut = mgr.readOutputLines(id, 100);
			while (Date.now() < runningDeadline) {
				runningOut = mgr.readOutputLines(id, 100);
				if (runningOut.lines.some((line) => line.startsWith(lastLinePrefix))) break;
				await new Promise((r) => setTimeout(r, 25));
			}
			expect(mgr.status("boss", id).task?.status).toBe("running");
			expect(mgr.status("boss", id).task?.logTruncated).toBe(true);
			expect(runningOut.lines.some((line) => line.startsWith(lastLinePrefix))).toBe(true);
			expect(runningOut.truncated).toBe(true);

			// Settled: the final rolling tail stays visible after the process exits.
			const settleDeadline = Date.now() + 10_000;
			while (completed !== id && Date.now() < settleDeadline) {
				await new Promise((r) => setTimeout(r, 25));
			}
			expect(completed).toBe(id);
			const settledOut = mgr.readOutputLines(id, 100);
			expect(settledOut.lines.some((line) => line.startsWith(lastLinePrefix))).toBe(true);
			expect(settledOut.truncated).toBe(true);
		} finally {
			mgr.cancelAll("test cleanup");
		}
	});

	it("readOutputLines caches parsed log lines by file stat across unchanged polls", async () => {
		const { dir, paths } = freshProject("bg-overlay-stat-cache-");
		let completed: string | undefined;
		const mgr = new BgTaskManager(paths, (ev) => {
			completed = ev.task.id;
		});
		const started = mgr.start({
			owner: "boss",
			command: `node -e "console.log('cached-line-1'); console.log('cached-line-2')"`,
			dir,
			dirLabel: "root",
		});
		expect(started.ok, started.text).toBe(true);
		const id = started.task!.id;
		try {
			const deadline = Date.now() + 5_000;
			while (completed !== id && Date.now() < deadline) {
				await new Promise((r) => setTimeout(r, 20));
			}
			const first = mgr.readOutputLines(id, 100);
			const second = mgr.readOutputLines(id, 100);
			expect(first.lines).toEqual(["cached-line-1", "cached-line-2"]);
			expect(second.lines).toBe(first.lines);
		} finally {
			mgr.cancelAll("test cleanup");
		}
	});

	it("renders queued bg_task position (#N), queue-wait placeholder, and host GateQueue pressure in /ordon bg", () => {
		const palette = createPalette(fakeTheme(), false, "en");
		const now = 1_700_000_010_000;
		const queuedTask: BgTaskView = {
			id: "bg-2",
			owner: "w1",
			command: "pnpm check",
			label: "full check",
			dir: "/repo/.pi/ordon/worktrees/wf-1",
			dirLabel: "wf:wf-1",
			taskId: "wf-1",
			status: "queued",
			enqueuedAt: now - 8_000,
			queuePosition: 2,
			startedAt: now - 8_000,
			lastOutputAt: now - 8_000,
			taintedByMerge: false,
			taintReasons: [],
			logFile: "/repo/.pi/ordon/logs/bg-tasks/bg-2.log",
			logTruncated: false,
		};
		const lines = renderBgOverlayLines(120, 14, palette, {
			tasks: [queuedTask],
			queueSnapshot: {
				runningCount: 2,
				queuedCount: 2,
				maxConcurrency: 4,
				throttled: true,
				lastSample: {
					cpuRatio: 0.88,
					availableMemRatio: 0.5,
					availableMemBytes: 4 * 1024 * 1024 * 1024,
					totalMemBytes: 8 * 1024 * 1024 * 1024,
					cpuCount: 8,
				},
			},
			selectedId: "bg-2",
			focus: "list",
			listScroll: 0,
			outputScroll: 0,
			followBottom: true,
			output: { lines: [], totalLines: 0, truncated: false },
			ownerLabel: (o) => (o === "w1" ? "Kai" : o),
			now,
			lang: "en",
		});
		const plain = lines.map((l) => stripTerminalSequences(l)).join("\n");
		expect(plain).toContain("1 queued");
		expect(plain).toContain("Q 2/4+2q · CPU 88% · Mem 4.0G");
		expect(plain).toContain("queued #2");
		expect(plain).toContain("queued in host execution queue");
	});

	it("surfaces queued, running, and recently finished workflow { run } gates in /ordon bg overlay and plain output", async () => {
		const { dir, paths } = freshProject("ordon-bg-run-gates");
		const gateQueue = new GateQueue({
			config: { maxConcurrency: 1, warmupMs: 0, pollMs: 50 },
		});
		const runner = new AcceptanceRunner({ gateQueue });
		expect(formatRunDisplayId("wf:wf-alpha:check")).toBe("wf-alpha/check");

		// Launch gate #1 (holds the sole GateQueue slot briefly while printing live output) and gate #2 (queues at #1).
		const run1Promise = runner.runChecks({
			paths,
			taskId: "wf:wf-alpha:check",
			version: 1,
			owner: "boss",
			cwd: dir,
			dirLabel: "wt/wf-alpha",
			label: "alpha check",
			checks: [`node -e 'console.log("alpha-live-line"); setTimeout(() => console.log("alpha-done"), 350)'`],
		});
		const run2Promise = runner.runChecks({
			paths,
			taskId: "wf:wf-beta:work_gate",
			version: 1,
			owner: "mgr",
			cwd: dir,
			dirLabel: "wt/wf-beta",
			checks: [`node -e 'console.log("beta-gate-ok")'`],
		});

		// Poll briefly until gate #1 has started and emitted its first line while gate #2 is queued at #1.
		const deadline = Date.now() + 5_000;
		let midViews: BgTaskView[] = [];
		let liveOut = { lines: [] as string[], totalLines: 0, truncated: false };
		while (Date.now() < deadline) {
			midViews = runner.listRunViews();
			liveOut = runner.readOutputLines("wf-alpha/check");
			const r1 = midViews.find((v) => v.id === "wf-alpha/check");
			const r2 = midViews.find((v) => v.id === "wf-beta/work_gate");
			if (r1?.status === "running" && r2?.status === "queued" && liveOut.lines.some((l) => l.includes("alpha-live-line"))) {
				break;
			}
			await new Promise((r) => setTimeout(r, 25));
		}

		const runningView = midViews.find((v) => v.id === "wf-alpha/check");
		const queuedView = midViews.find((v) => v.id === "wf-beta/work_gate");
		expect(runningView?.status).toBe("running");
		expect(runningView?.dirLabel).toBe("wt/wf-alpha");
		expect(queuedView?.status).toBe("queued");
		expect(queuedView?.queuePosition).toBe(1);
		expect(liveOut.lines.join("\n")).toContain("alpha-live-line");

		// Rendering /ordon bg with these views displays both running and queued { run } gates.
		const palette = createPalette(fakeTheme(), false, "en");
		const rendered = renderBgOverlayLines(120, 14, palette, {
			tasks: midViews,
			queueSnapshot: gateQueue.snapshot(),
			selectedId: "wf-beta/work_gate",
			focus: "list",
			listScroll: 0,
			outputScroll: 0,
			followBottom: true,
			output: runner.readOutputLines("wf-beta/work_gate"),
			ownerLabel: (o) => (o === "mgr" ? "Mira" : o),
			now: Date.now(),
			lang: "en",
		})
			.map((l) => stripTerminalSequences(l))
			.join("\n");
		expect(rendered).toContain("1 running");
		expect(rendered).toContain("1 queued");
		expect(rendered).toContain("wf-alpha/check");
		expect(rendered).toContain("wf-beta/work_gate");
		expect(rendered).toContain("queued #1");

		const [res1, res2] = await Promise.all([run1Promise, run2Promise]);
		expect(res1.ok).toBe(true);
		expect(res2.ok).toBe(true);

		// Completed { run } gates remain inspectable via listRunViews, readOutputLines, and statusPlain.
		const doneViews = runner.listRunViews();
		expect(doneViews.find((v) => v.id === "wf-alpha/check")?.status).toBe("passed");
		expect(doneViews.find((v) => v.id === "wf-beta/work_gate")?.status).toBe("passed");
		expect(runner.readOutputLines("wf-alpha/check").lines.join("\n")).toContain("alpha-done");
		const plainStatus = runner.statusPlain("wf-beta/work_gate", 20, (o) => (o === "mgr" ? "Mira" : o));
		expect(plainStatus.ok).toBe(true);
		expect(plainStatus.text).toContain("[wf-beta/work_gate] passed");
		expect(plainStatus.text).toContain("Owner: Mira");
		expect(plainStatus.text).toContain("beta-gate-ok");
	});

	it("suppresses redundant TUI redraws from unrelated viewFeed pokes, throttles suppressed probes to LIVE_CHANGE_POLL_MS, recovers after transient read errors, and refreshes on queue CPU/Mem telemetry changes", async () => {
		const fake = makeFakeTui(24);
		let onUpdateCb: (() => void) | undefined;
		let getTasksCalls = 0;
		let shouldThrow = false;
		let cpuRatio = 0.2;
		let pressureRunningCount = 0;
		let currentTasks: BgTaskView[] = [
			makeBgTask({
				id: "bg-1",
				owner: "boss",
				command: "pnpm check",
				status: "passed",
				startedAt: 90_000,
				finishedAt: 95_000,
				lastOutputAt: 95_000,
				exitCode: 0,
			}),
		];
		let currentLines = ["all good"];
		const bridge: BgOverlayHostBridge = {
			getCtx: () => undefined,
			getTasks: () => {
				getTasksCalls += 1;
				if (shouldThrow) throw new Error("transient disk read busy");
				return currentTasks;
			},
			getQueueSnapshot: () => ({
				runningCount: 0,
				queuedCount: 0,
				maxConcurrency: 4,
				pressureRunningCount,
				pressureQueuedCount: 0,
				throttled: false,
				lastSample: {
					cpuRatio,
					availableMemBytes: 8 * 1024 * 1024 * 1024,
					availableMemRatio: 0.5,
					totalMemBytes: 16 * 1024 * 1024 * 1024,
					cpuCount: 8,
				},
			}),
			readOutput: () => ({ lines: currentLines, totalLines: currentLines.length, truncated: false }),
			ownerLabel: (o) => o,
			getViewConfig: () => ({ language: "en" }),
			getLanguage: () => "en",
			subscribe: (cb) => {
				onUpdateCb = cb;
				return () => {
					onUpdateCb = undefined;
				};
			},
		};

		const comp = new BgOverlayComponent(fake.tui, fakeTheme("dark"), bridge, () => {});
		try {
			comp.render(100);
			expect(fake.renders).toBe(0);
			const callsAfterInitialRender = getTasksCalls;

			// Wait past 250ms after initial render, then fire a burst of 20 staggered pokes over ~120ms:
			// suppressed probes MUST update `lastProbeAt` and coalesce (at most 1-2 probes, never 20 unthrottled 0ms probes!).
			await new Promise((r) => setTimeout(r, 270));
			for (let i = 0; i < 20; i += 1) {
				onUpdateCb?.();
				await new Promise((r) => setTimeout(r, 5));
			}
			await new Promise((r) => setTimeout(r, 280));
			expect(fake.renders).toBe(0);
			expect(getTasksCalls - callsAfterInitialRender).toBeLessThanOrEqual(3);

			// Transient read fault renders error screen and clears `lastStateSig`, so recovery back to the original state still redraws!
			shouldThrow = true;
			const errScreen = comp.render(100).join("\n");
			expect(errScreen).toContain("Failed to read background tasks");
			shouldThrow = false;
			onUpdateCb?.();
			await new Promise((r) => setTimeout(r, 300));
			expect(fake.renders).toBe(1);
			comp.render(100);

			// Queue pressure CPU/Mem change while `pressureRunningCount > 0` triggers a redraw even when `tasks` did not change.
			pressureRunningCount = 2;
			onUpdateCb?.();
			await new Promise((r) => setTimeout(r, 300));
			expect(fake.renders).toBe(2);
			comp.render(100);

			cpuRatio = 0.75;
			onUpdateCb?.();
			await new Promise((r) => setTimeout(r, 300));
			expect(fake.renders).toBe(3);
			comp.render(100);

			// Actual output/task mutations trigger a coalesced redraw promptly.
			currentLines = ["all good", "new output line"];
			currentTasks = [{ ...currentTasks[0]!, lastOutputAt: 96_000 }];
			onUpdateCb?.();
			await new Promise((r) => setTimeout(r, 320));
			expect(fake.renders).toBe(4);
		} finally {
			comp.dispose();
		}
	});
});
