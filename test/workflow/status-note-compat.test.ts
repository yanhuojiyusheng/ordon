import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { DEFAULT_CONFIG } from "../../src/team/types.ts";
import type { MemberStatus } from "../../src/team/types.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam, setStatus } from "../../src/team/team.ts";
import {
	LEGACY_NOTE_DEAD,
	LEGACY_NOTE_INTERRUPTED,
	LEGACY_NOTE_PAUSED,
	LEGACY_NOTE_STOPPED,
	NOTE_CANCELLED,
	NOTE_DEAD,
	NOTE_INTERRUPTED,
	NOTE_PAUSED,
	NOTE_EN_ALIASES,
	NOTE_STOPPED,
	StatusTracker,
	redactStatus,
	safeStatusNote,
} from "../../src/workflow/status.ts";

const NOTE_CASES: Array<[label: string, note: string]> = [
	["新英文 stopped", NOTE_STOPPED],
	["新英文 paused", NOTE_PAUSED],
	["新英文 interrupted", NOTE_INTERRUPTED],
	["新英文 dead", NOTE_DEAD],
	["新英文 cancelled", NOTE_CANCELLED],
	["旧中文 已停止", LEGACY_NOTE_STOPPED],
	["旧中文 已暂停", LEGACY_NOTE_PAUSED],
	["旧中文 上一轮中断", LEGACY_NOTE_INTERRUPTED],
	["旧中文 成员进程已中断", LEGACY_NOTE_DEAD],
	...NOTE_EN_ALIASES.map((note): [string, string] => [`其它批英文写法 ${note}`, note]),
];

function freshTracker(tag: string, seed?: MemberStatus): { dir: string; tracker: StatusTracker } {
	const dir = mkdtempSync(join(tmpdir(), `steward-note-${tag}-`));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "阿一", role: "worker", department: "" }]);
	saveTeam(paths, team);
	if (seed) setStatus(paths, seed);
	const tracker = new StatusTracker(
		paths,
		{ ...DEFAULT_CONFIG, stallTimeoutMs: 60_000 },
		() => {},
		() => {},
	);
	return { dir, tracker };
}

it("状态备注白名单双向保留：新英文常量与 Phase5 前旧中文条目都放行，redactStatus 都不丢 note", () => {
	for (const [label, note] of NOTE_CASES) {
		expect(safeStatusNote(note), `${label} 必须仍被白名单放行`).toBe(note);
		const redacted = redactStatus({
			name: "w1",
			state: "idle",
			lastEventAt: 1,
			currentTool: "bash: export TOKEN=…",
			lastText: "模型原文",
			note,
		});
		expect(redacted.note, `${label} 不得被 redactStatus 静默丢掉`).toBe(note);
		expect("currentTool" in redacted, `${label}：脱敏仍要丢掉 currentTool`).toBe(false);
		expect("lastText" in redacted, `${label}：脱敏仍要丢掉 lastText`).toBe(false);
	}
	expect(safeStatusNote("cancelled by user"), "未知文案仍要拒绝").toBeUndefined();
	expect(safeStatusNote("last task failed"), "既有英文摘要继续放行").toBe("last task failed");
	// The producer `runtime-tasks.ts:2149/:4776` writes the literal "cancelled"; this pins the literal once so the constant cannot drift from the producer.
	const cancelled = "cancelled";
	expect(safeStatusNote(cancelled), "生产者的 cancelled 字面量必须放行（否则 finish 会兜底 last task failed 并丢 note）").toBe(cancelled);
	expect(redactStatus({ name: "w1", state: "idle", lastEventAt: 1, note: cancelled }).note, "cancelled 经 redactStatus 必须原样保留").toBe(cancelled);
});

it("状态备注生产者切英文：markPaused/markDead/中断折价/停止 都写英文常量，旧中文仍能被读取清空", () => {
	const live = freshTracker("prod");
	try {
		const tracker = live.tracker;
		tracker.begin("w1");
		const paused = tracker.markPaused("w1");
		expect(paused.note, `markPaused 应写英文常量，实际 ${JSON.stringify(paused.note)}`).toBe(NOTE_PAUSED);
		tracker.begin("w1");
		expect(tracker.get("w1")?.note, "begin 应清掉旧 note").toBeUndefined();
		tracker.markDead("w1");
		expect(tracker.get("w1")?.note, `markDead 应写英文常量，实际 ${JSON.stringify(tracker.get("w1")?.note)}`).toBe(NOTE_DEAD);
	} finally {
		rmSync(live.dir, { recursive: true, force: true });
	}

	// Interrupted discount: a legacy running entry becomes interrupted through hydrate, writing the English diagnostic copy.
	const legacyRunning = freshTracker("hydrate", {
		name: "w1",
		state: "running",
		lastEventAt: Date.now() - 600_000,
		runStartedAt: Date.now() - 600_000,
		currentTool: "bash",
	});
	try {
		const tracker = legacyRunning.tracker;
		const status = tracker.get("w1");
		expect(status?.state, "前置：盘上的遗留 running 应被读回").toBe("running");
		tracker.hydrate();
		expect(tracker.get("w1")?.state, "遗留 running 应变 interrupted").toBe("interrupted");
		expect(tracker.get("w1")?.note, `中断文案应走英文常量，实际 ${JSON.stringify(tracker.get("w1")?.note)}`).toBe(NOTE_INTERRUPTED);
	} finally {
		rmSync(legacyRunning.dir, { recursive: true, force: true });
	}

	// finish: an explicit note goes through the allowlist; the sessionStopped branch clears paused/interrupted/dead leftovers together (recognizing both old and new copy).
	const stops = freshTracker("stop");
	try {
		const tracker = stops.tracker;
		const paths = stewardPaths(stops.dir);
		for (const stale of [LEGACY_NOTE_PAUSED, LEGACY_NOTE_INTERRUPTED, LEGACY_NOTE_DEAD, NOTE_PAUSED, NOTE_INTERRUPTED, NOTE_DEAD]) {
			setStatus(paths, { name: "w1", state: "interrupted", lastEventAt: Date.now(), note: stale });
			tracker.drop("w1");
			tracker.hydrate();
			expect(tracker.get("w1")?.note, `前置：盘上的 ${stale} 应被读回`).toBe(stale);
			tracker.finish("w1", undefined, true);
			const after = tracker.get("w1");
			expect(after?.state, `${stale}：sessionStopped 分支应收成 idle`).toBe("idle");
			expect(after?.note, `${stale}：暂停/中断/死亡残留必须清掉（新旧文案都认）`).toBeUndefined();
		}
		tracker.begin("w1");
		tracker.finish("w1", NOTE_CANCELLED, true);
		expect(tracker.get("w1")?.note, `cancelled 经 finish 必须原样保留（不得兜底 last task failed）`).toBe(NOTE_CANCELLED);
		tracker.begin("w1");
		tracker.finish("w1", NOTE_STOPPED, true);
		expect(tracker.get("w1")?.note, `stop 后 note 应为 ${NOTE_STOPPED}`).toBe(NOTE_STOPPED);
		expect(tracker.get("w1")?.state, "stop 后应为 idle").toBe("idle");
	} finally {
		rmSync(stops.dir, { recursive: true, force: true });
	}
});
