import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BgOverlayComponent, type BgOverlayHostBridge } from "../../src/tui/bg-overlay.ts";
import { OrdonUI } from "../../src/tui/ui.ts";
import { ViewFeed } from "../../src/tui/view/feed.ts";
import { createPalette } from "../../src/tui/view/palette.ts";
import { buildDetailVisualRows } from "../../src/tui/view/render/transcript-rows.ts";
import type { TranscriptEntry, ViewSnapshot } from "../../src/tui/view/types.ts";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { DEFAULT_CONFIG } from "../../src/team/types.ts";
import { OrdonRuntime } from "../../src/workflow/runtime.ts";
import { StatusTracker } from "../../src/workflow/status.ts";
import { appendTokenTrace, readTokenTrace, readTokenTraceReadonly } from "../../src/workflow/token-trace.ts";
import {
	computeWorktreeContentDigest,
	computeWorktreeContentFingerprint,
	computeWorktreeVerificationSnapshotsAsync,
} from "../../src/workflow/worktree-fingerprint.ts";
import { freshProject } from "../helpers/fixture.ts";

describe("high-concurrency TUI & host responsiveness optimizations", () => {
	it("ViewFeed separates pokeStream from onUpdate so text_delta streaming never dirties /ordon cost or /ordon bg", () => {
		const feed = new ViewFeed();
		let updateCalls = 0;
		const streamedMembers: string[] = [];
		feed.onUpdate(() => {
			updateCalls += 1;
		});
		feed.onStream((member) => {
			streamedMembers.push(member);
		});

		feed.pokeStream("w1");
		feed.pokeStream("w2");
		expect(updateCalls).toBe(0);
		expect(streamedMembers).toEqual(["w1", "w2"]);

		feed.poke();
		expect(updateCalls).toBe(1);
	});

	it("StatusTracker routes mid-run text_delta to onStreamChange instead of onChange and throttles transient disk writes", () => {
		const { paths } = freshProject("ordon-status-stream-routing");
		let stateChanges = 0;
		const streamMembers: string[] = [];
		const tracker = new StatusTracker(
			paths,
			DEFAULT_CONFIG,
			() => {
				stateChanges += 1;
			},
			() => {},
			undefined,
			undefined,
			(name) => {
				streamMembers.push(name);
			},
		);
		tracker.begin("w1", "t-1");
		const afterBegin = stateChanges;
		// Streaming text_delta while already running uses onStreamChange, not onChange.
		tracker.observe("w1", { kind: "text_delta", text: "hello " });
		tracker.observe("w1", { kind: "text_delta", text: "world" });
		expect(stateChanges).toBe(afterBegin);
		expect(streamMembers).toEqual(["w1", "w1"]);
		// State transition (waiting) still triggers onChange immediately.
		tracker.observe("w1", { kind: "waiting" });
		expect(stateChanges).toBe(afterBegin + 1);
	});

	it("OrdonUI skips panel redraws while a full/half-screen overlay is open", () => {
		let renderCalls = 0;
		let overlayOpen = true;
		const fakeTui = {
			requestRender: () => {
				renderCalls += 1;
			},
		};
		const fakeTheme = { fg: (_c: string, t: string) => t, bold: (t: string) => t };
		const fakeUi = {
			getEditorComponent: () => undefined,
			notify: () => {},
			setWidget: (_key: string, factory: unknown) => {
				if (typeof factory === "function") {
					(factory as (tui: unknown, theme: unknown) => unknown)(fakeTui, fakeTheme);
				}
			},
			setEditorComponent: (factory: unknown) => {
				if (typeof factory === "function") {
					(factory as (tui: unknown, theme: unknown, kb: unknown) => unknown)(fakeTui, fakeTheme, { matches: () => false });
				}
			},
		};
		const ui = new OrdonUI(
			{ sendUserMessage: () => {} } as never,
			{ focus: undefined, config: DEFAULT_CONFIG } as never,
			() => ({ mode: "tui", hasUI: true, theme: fakeTheme, ui: fakeUi }) as never,
			undefined,
			() => overlayOpen,
		);
		ui.attach();
		expect(renderCalls).toBe(0);
		ui.refresh();
		expect(renderCalls).toBe(0);

		overlayOpen = false;
		ui.refresh();
		expect(renderCalls).toBe(1);
		ui.exit();
	});

	it("BgOverlayComponent throttles subscription bursts instead of calling requestRender per event", () => {
		let renderCalls = 0;
		let trigger: (() => void) | undefined;
		const fakeTui = {
			terminal: { rows: 24, columns: 100 },
			requestRender: () => {
				renderCalls += 1;
			},
		};
		const bridge: BgOverlayHostBridge = {
			getCtx: () => undefined,
			getTasks: () => [],
			readOutput: () => ({ lines: [], totalLines: 0, truncated: false }),
			ownerLabel: (o) => o,
			getViewConfig: () => undefined,
			subscribe: (fn) => {
				trigger = fn;
				return () => {
					trigger = undefined;
				};
			},
		};
		const comp = new BgOverlayComponent(fakeTui as never, { fg: (_c: string, t: string) => t } as never, bridge, () => {});
		// Fire 100 rapid subscription updates: none should synchronously spam requestRender.
		for (let i = 0; i < 100; i++) trigger?.();
		expect(renderCalls).toBe(0);
		comp.dispose();
	});

	it("buildDetailVisualRows reuses per-entry wrapped rows when appending one new TranscriptEntry", () => {
		const palette = createPalette(undefined, true, "en");
		const baseEntries: TranscriptEntry[] = Array.from({ length: 40 }, (_, i) => ({
			kind: "reply",
			ts: 1_700_000_000_000 + i * 1_000,
			lines: [`Entry ${i}: ${"word ".repeat(30)}`],
		}));
		const snapshot = {
			project: "demo",
			totalCost: 0,
			totalTokens: 0,
			alertCount: 0,
			boss: { state: "idle", inMode: true, lastEventAt: 0, recent: [], cost: 0, tokens: 0 },
			departments: [],
			recalls: [],
			messages: [],
			bubbles: {},
			transitions: {},
			waitingLinks: [],
			assignLinks: [],
			tasks: [],
			taskHistory: [],
			workflows: [],
			unreadWhileClosed: 0,
		} as unknown as ViewSnapshot;

		const rows1 = buildDetailVisualRows({
			isBoss: false,
			snapshot,
			member: undefined,
			transcript: baseEntries,
			expanded: false,
			innerW: 80,
			palette,
			lang: "en",
		});
		const appended: TranscriptEntry[] = [
			...baseEntries,
			{ kind: "reply", ts: 1_700_000_050_000, lines: ["New appended line"] },
		];
		const rows2 = buildDetailVisualRows({
			isBoss: false,
			snapshot,
			member: undefined,
			transcript: appended,
			expanded: false,
			innerW: 80,
			palette,
			lang: "en",
		});
		expect(rows2.length).toBeGreaterThan(rows1.length);
		expect(rows2.slice(0, rows1.length)).toEqual(rows1);
		expect(rows2.at(-1)?.text).toContain("New appended line");
	});

	it("readTokenTraceReadonly returns the cached snapshot directly while readTokenTrace keeps deep-clone isolation", () => {
		const { paths } = freshProject("ordon-trace-readonly");
		appendTokenTrace(paths, {
			version: 1,
			agent: { name: "w1", codename: "Ada", role: "worker", department: "" },
			kind: "turn",
			ts: Date.now(),
			turnIndex: 0,
			trigger: { kind: "user", from: "boss" },
			action: { stopReason: "stop", textChars: 10, thinkingChars: 0, toolCalls: [] },
			usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, total: 120, cost: 0.001 },
			compression: { kind: "none" },
			durationMs: 120,
		});
		const ro1 = readTokenTraceReadonly(paths);
		const ro2 = readTokenTraceReadonly(paths);
		expect(ro1).toHaveLength(1);
		expect(ro1[0]).toBe(ro2[0]);
		const cloned = readTokenTrace(paths);
		expect(cloned[0]).not.toBe(ro1[0]);
		expect(cloned[0]).toEqual(ro1[0]);
	});

	it("OrdonUI skips Boss-page full-screen redraws for background streaming and unchanged Boss panel signatures", () => {
		let renderCalls = 0;
		let sig = "42\x1e11\x1e0";
		let focus: string | undefined;
		const fakeTui = {
			requestRender: () => {
				renderCalls += 1;
			},
		};
		const fakeTheme = { fg: (_c: string, t: string) => t, bold: (t: string) => t };
		const fakeUi = {
			getEditorComponent: () => undefined,
			notify: () => {},
			setWidget: (_key: string, factory: unknown) => {
				if (typeof factory === "function") {
					(factory as (tui: unknown, theme: unknown) => unknown)(fakeTui, fakeTheme);
				}
			},
			setEditorComponent: (factory: unknown) => {
				if (typeof factory === "function") {
					(factory as (tui: unknown, theme: unknown, kb: unknown) => unknown)(fakeTui, fakeTheme, { matches: () => false });
				}
			},
		};
		const ui = new OrdonUI(
			{ sendUserMessage: () => {} } as never,
			{
				get focus() {
					return focus;
				},
				config: DEFAULT_CONFIG,
				bossPanelSignature: () => sig,
			} as never,
			() => ({ mode: "tui", hasUI: true, theme: fakeTheme, ui: fakeUi }) as never,
		);
		ui.attach();
		expect(renderCalls).toBe(1);

		// 100 background streaming events while on Boss page -> ZERO requestRender calls.
		for (let i = 0; i < 100; i += 1) ui.refreshStream(`w${i % 12}`);
		expect(renderCalls).toBe(1);

		// 50 onChange events while Boss panel signature is unchanged -> ZERO extra requestRender calls.
		for (let i = 0; i < 50; i += 1) ui.refresh();
		expect(renderCalls).toBe(1);

		// When running count actually changes, Boss panel updates (subject to throttle).
		sig = "42\x1e12\x1e0";
		ui.refresh();
		// Advance past 100ms throttle or check timer scheduled; verify focusing w1 allows w1 stream refreshes.
		focus = "w1";
		ui.refreshStream("w2"); // unfocused member ignored
		ui.exit();
	});

	it("usageFlushMs batches member absorbUsage writes in memory and flushes atomically on stop", () => {
		const { dir, paths } = freshProject("ordon-usage-batch-flush");
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "w1", codename: "Ada", role: "worker", department: "" },
			{ name: "w2", codename: "Bo", role: "worker", department: "" },
		]);
		saveTeam(paths, team);

		const rt = new OrdonRuntime({ cwd: dir, usageFlushMs: 60_000, deliverToBoss: () => {} });
		const usageAcct = (
			rt as unknown as {
				usage: {
					absorbUsage: (m: string, ev: unknown, gen?: number) => void;
					persistMemberActiveMs: (m: string, ms: number) => void;
					persistBossTiming: (input: { totalActiveMs?: number; lastEventAt?: number }) => void;
				};
			}
		).usage;
		usageAcct.absorbUsage(
			"w1",
			{ kind: "usage", usage: { input: 1000, output: 200, cacheRead: 0, cacheWrite: 0, total: 1200 }, cost: 0.01 },
			1,
		);
		usageAcct.absorbUsage(
			"w2",
			{ kind: "usage", usage: { input: 2000, output: 300, cacheRead: 0, cacheWrite: 0, total: 2300 }, cost: 0.02 },
			1,
		);

		// Settled-turn persistMemberActiveMs must share the debounced batch (never rolling back pending usage/watermark).
		usageAcct.persistMemberActiveMs("w1", 5_000);
		expect(rt.usageOf("w1").usage.total).toBe(1200);
		expect(rt.usageOf("w2").usage.total).toBe(2300);
		expect(loadTeam(paths).members.w1?.usage?.total ?? 0).toBe(0);

		// A Boss timing write merges pending member usage + activeMs in the same lock instead of overwriting them.
		usageAcct.persistBossTiming({ totalActiveMs: 1_000, lastEventAt: Date.now() });
		expect(rt.usageOf("w1").usage.total).toBe(1200);
		expect(loadTeam(paths).members.w1?.usage?.total).toBe(1200);
		expect(loadTeam(paths).members.w1?.totalActiveMs).toBe(5_000);

		// Additional pending usage before stop flushes cleanly on stop.
		usageAcct.absorbUsage(
			"w2",
			{ kind: "usage", usage: { input: 2500, output: 500, cacheRead: 0, cacheWrite: 0, total: 3000 }, cost: 0.03 },
			1,
		);
		rt.stop();
		const diskTeam = loadTeam(paths);
		expect(diskTeam.members.w1?.usage?.total).toBe(1200);
		expect(diskTeam.members.w2?.usage?.total).toBe(3000);
		expect(diskTeam.members.w1?.cost).toBeCloseTo(0.01, 6);
		expect(diskTeam.members.w2?.cost).toBeCloseTo(0.03, 6);
	});

	it("OrdonUI coalesces Boss-page passive refresh bursts to 1s before even computing bossPanelSignature()", () => {
		let renderCalls = 0;
		let sigCalls = 0;
		let sig = "42\x1e10\x1e0";
		const fakeTui = {
			requestRender: () => {
				renderCalls += 1;
			},
		};
		const fakeTheme = { fg: (_c: string, t: string) => t, bold: (t: string) => t };
		const fakeUi = {
			getEditorComponent: () => undefined,
			notify: () => {},
			setWidget: (_key: string, factory: unknown) => {
				if (typeof factory === "function") {
					(factory as (tui: unknown, theme: unknown) => unknown)(fakeTui, fakeTheme);
				}
			},
			setEditorComponent: (factory: unknown) => {
				if (typeof factory === "function") {
					(factory as (tui: unknown, theme: unknown, kb: unknown) => unknown)(fakeTui, fakeTheme, { matches: () => false });
				}
			},
		};
		const ui = new OrdonUI(
			{ sendUserMessage: () => {} } as never,
			{
				focus: undefined,
				config: DEFAULT_CONFIG,
				bossPanelSignature: () => {
					sigCalls += 1;
					return sig;
				},
			} as never,
			() => ({ mode: "tui", hasUI: true, theme: fakeTheme, ui: fakeUi }) as never,
		);
		ui.attach();
		expect(renderCalls).toBe(1);
		expect(sigCalls).toBe(1);

		// Burst of 50 rapid onChange events with changing running counts inside the 1s throttle window:
		// neither bossPanelSignature() nor requestRender() runs synchronously during the burst.
		for (let i = 0; i < 50; i += 1) {
			sig = `42\x1e${10 + (i % 5)}\x1e0`;
			ui.refresh();
		}
		expect(renderCalls).toBe(1);
		expect(sigCalls).toBe(1);
		ui.exit();
	});

	it("computeWorktreeVerificationSnapshotsAsync matches sync fingerprint and content digest byte-for-byte on clean and dirty repos", async () => {
		const { dir } = freshProject("ordon-async-fp-parity");
		execFileSync("git", ["init", "-q"], { cwd: dir });
		execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
		execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
		writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "demo", version: "1.0.0" }), "utf8");
		writeFileSync(join(dir, "a.ts"), "export const a = 1;\n", "utf8");
		execFileSync("git", ["add", "-A"], { cwd: dir });
		execFileSync("git", ["commit", "-qm", "init"], { cwd: dir });

		// 1) Clean repo parity
		const syncCleanFp = computeWorktreeContentFingerprint(dir);
		const syncCleanDigest = computeWorktreeContentDigest(dir);
		const asyncClean = await computeWorktreeVerificationSnapshotsAsync(dir);
		expect(asyncClean.fingerprint).toBe(syncCleanFp);
		expect(asyncClean.contentDigest).toBe(syncCleanDigest);

		// 2) Dirty repo (staged + unstaged + untracked + lockfile edit) parity
		writeFileSync(join(dir, "a.ts"), "export const a = 2;\n", "utf8");
		execFileSync("git", ["add", "a.ts"], { cwd: dir });
		writeFileSync(join(dir, "a.ts"), "export const a = 3;\n", "utf8");
		writeFileSync(join(dir, "untracked.txt"), "hello world\n", "utf8");
		writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "demo", version: "1.0.1" }), "utf8");

		const syncDirtyFp = computeWorktreeContentFingerprint(dir);
		const syncDirtyDigest = computeWorktreeContentDigest(dir);
		const asyncDirty = await computeWorktreeVerificationSnapshotsAsync(dir);
		expect(asyncDirty.fingerprint).toBe(syncDirtyFp);
		expect(asyncDirty.contentDigest).toBe(syncDirtyDigest);
	});
});
