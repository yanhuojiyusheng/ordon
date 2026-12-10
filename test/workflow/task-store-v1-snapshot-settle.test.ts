/**
 * Domain B (`task-ledger-persist`): the v1 legacy snapshot's state semantics and finish settlement.
 *
 * Split out of the former `scripts/unit/task-ledger-persist.mjs`; case titles are preserved verbatim.
 * Shared fixtures live in `_ledger-fixture.ts`, cross-process probes in `_ledger-probes/*.probe.ts`.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { reportFile } from "../../src/project/paths.ts";
import { readMemberTasksFromDisk } from "../../src/rack/member-tasks.ts";
import { loadTeam } from "../../src/team/team.ts";
import { buildMemberState } from "../../src/workflow/inject.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { readTaskLedger, TaskStore } from "../../src/workflow/task-store.ts";
import { spawnProbe } from "../helpers/child-probe.ts";
import { freshProject } from "../helpers/fixture.ts";
import {
	buildTeam,
	expectDefined,
	firstText,
	ledgerHeader,
	memberOf,
	openSnapshotFront,
	probeScript,
	readLedgerOnBothSides,
	runtimeInternals,
	seedLedger,
	snapshotLegacyPackage,
	snapshotV1Ledger,
	snapshotV2Ledger,
	stopSnapshotFront,
	stubPool,
	tasksInternals,
} from "./_ledger-fixture.ts";

it("task-ledger-persist/F8-旧包权威边界四态：A 已删 / 旧包被修复 / 旧包新增未迁入行 / 同存诊断 —— 每态同时断言前台与 rack，写后再读不复活也不丢未迁入行", async () => {
	const fixture = freshProject("legacy-authority");
	buildTeam(fixture);
	const rackView = () =>
		readMemberTasksFromDisk(fixture.paths.root, "w1", "worker");

	// Start of the same disk snapshot: the v2 main table holds only t-live, and the v2 header already records {t-del,t-live} (= the state after the foreground's finish removed t-del),
	// both t-del and t-live are still in the legacy package (= a retained legacy package that was never cleared).
	const deletedId = "t-del";
	const liveId = "t-live";
	const newId = "t-new";
	const liveTasks = [
		{ taskId: liveId, target: "w1", state: "active", text: "在活工单" },
	];
	const legacyPair = [
		{
			taskId: deletedId,
			target: "w1",
			state: "active",
			text: "已结单工单的旧包残留",
		},
		{ taskId: liveId, target: "w1", state: "active", text: "旧包副本" },
	];
	writeFileSync(
		fixture.paths.tasks,
		snapshotV2Ledger(liveTasks, [deletedId, liveId]),
		"utf8",
	);
	writeFileSync(
		fixture.paths.assignedTasks,
		snapshotLegacyPackage(legacyPair),
		"utf8",
	);

	// ---- State 1: A(t-del) is deleted while the legacy package is still retained → the foreground must not list it and the rack must not resurrect it.
	const front1 = await openSnapshotFront(fixture.dir, "sess-auth-1");
	expect(
		!front1.text.includes(deletedId),
		`态① 前台不得列出已结单的 t-del：${front1.text}`,
	).toBeTruthy();
	expect(
		front1.text.includes(liveId),
		`态① 前台必须列出在活工单：${front1.text}`,
	).toBeTruthy();
	const rack1 = rackView();
	expect(
		rack1.includes(liveId),
		`态① rack 必须列出在活工单：${rack1}`,
	).toBeTruthy();
	expect(
		!rack1.includes(deletedId),
		`态① rack 侧不得从保留旧包复活已删除的 t-del：${rack1}`,
	).toBeTruthy();
	await stopSnapshotFront(front1);

	// ---- State (2): the legacy package breaks halfway through a read and is read again after the user fixed it => "cannot read" is reported once, and once fixed neither side revives t-del.
	writeFileSync(
		fixture.paths.assignedTasks,
		'{ "version": 1, "tasks": [ { "taskId": "t-del", "tar',
		"utf8",
	);
	const front2a = await openSnapshotFront(fixture.dir, "sess-auth-2a");
	expect(
		front2a.warnings.some(
			(message) =>
				message.includes("assigned-tasks.json") && message.includes("cannot be read"),
		),
		`态② 旧包坏掉必须报「读不出来」诊断：${JSON.stringify(front2a.warnings)}`,
	).toBeTruthy();
	expect(
		!front2a.text.includes(deletedId),
		`态② 旧包坏掉时前台也不得列出 t-del：${front2a.text}`,
	).toBeTruthy();
	const rack2a = rackView();
	expect(
		!rack2a.includes(deletedId),
		`态② 旧包坏掉时 rack 也不得列出 t-del：${rack2a}`,
	).toBeTruthy();
	expect(
		rack2a.includes("[LEDGER DIAGNOSTICS]") && rack2a.includes("cannot be read"),
		`态② rack 侧仍须给旧包坏掉诊断：${rack2a}`,
	).toBeTruthy();
	await stopSnapshotFront(front2a);

	writeFileSync(
		fixture.paths.assignedTasks,
		snapshotLegacyPackage(legacyPair),
		"utf8",
	);
	const front2b = await openSnapshotFront(fixture.dir, "sess-auth-2b");
	expect(
		front2b.warnings.every((message) => !message.includes("cannot be read")),
		`态② 旧包修好后不得再报读不出来：${JSON.stringify(front2b.warnings)}`,
	).toBeTruthy();
	expect(
		!front2b.text.includes(deletedId),
		`态② 旧包修好后前台仍不得列出 t-del：${front2b.text}`,
	).toBeTruthy();
	const rack2b = rackView();
	expect(
		!rack2b.includes(deletedId),
		`态② 旧包修好后 rack 仍不得复活 t-del：${rack2b}`,
	).toBeTruthy();
	expect(
		rack2b.includes(liveId),
		`态② 旧包修好后 rack 仍须列出在活工单：${rack2b}`,
	).toBeTruthy();
	await stopSnapshotFront(front2b);

	// ---- State (3): the legacy package gains one row never migrated, t-new => both sides must migrate it (the package only fills rows outside the known list).
	writeFileSync(
		fixture.paths.assignedTasks,
		snapshotLegacyPackage([
			...legacyPair,
			{ taskId: newId, target: "w1", state: "active", text: "未迁入新行" },
		]),
		"utf8",
	);
	const front3 = await openSnapshotFront(fixture.dir, "sess-auth-3");
	expect(
		front3.text.includes(newId),
		`态③ 前台必须迁入未记账的 t-new：${front3.text}`,
	).toBeTruthy();
	expect(
		!front3.text.includes(deletedId),
		`态③ 前台仍不得列出 t-del：${front3.text}`,
	).toBeTruthy();
	const rack3 = rackView();
	expect(
		rack3.includes(newId),
		`态③ rack 必须迁入未记账的 t-new：${rack3}`,
	).toBeTruthy();
	expect(
		!rack3.includes(deletedId),
		`态③ rack 仍不得复活 t-del：${rack3}`,
	).toBeTruthy();
	await stopSnapshotFront(front3);

	// ---- State (4): main format and legacy package coexist with illegal package rows => valid rows visible on both sides plus one diagnostic each, and t-del still does not revive.
	writeFileSync(
		fixture.paths.assignedTasks,
		snapshotLegacyPackage([
			...legacyPair,
			{ taskId: newId, target: "w1", state: "active", text: "未迁入新行" },
			{ taskId: "t-bad", state: "active", text: "缺 target 的非法行" },
		]),
		"utf8",
	);
	const front4 = await openSnapshotFront(fixture.dir, "sess-auth-4");
	expect(
		front4.text.includes(newId),
		`态④ 前台必须列出有效行 t-new：${front4.text}`,
	).toBeTruthy();
	expect(
		!front4.text.includes(deletedId),
		`态④ 前台仍不得列出 t-del：${front4.text}`,
	).toBeTruthy();
	const legacyFaults = front4.warnings.filter((message) =>
		message.includes("assigned-tasks.json"),
	);
	expect(
		legacyFaults.length === 1 &&
			expectDefined(legacyFaults[0], "前置：legacyFaults[0] 必须存在").includes(
				"t-bad",
			),
		`态④ 前台对旧包非法行必须点名且只告警一次：${JSON.stringify(front4.warnings)}`,
	).toBeTruthy();
	const rack4 = rackView();
	expect(
		rack4.includes(newId),
		`态④ rack 必须列出有效行 t-new：${rack4}`,
	).toBeTruthy();
	expect(
		!rack4.includes(deletedId),
		`态④ rack 仍不得复活 t-del：${rack4}`,
	).toBeTruthy();
	expect(
		rack4.includes("could not be fully merged") && rack4.includes("t-bad"),
		`态④ rack 侧仍须给旧包非法行诊断：${rack4}`,
	).toBeTruthy();

	// ---- Read after the write side (simulating a restart): after the foreground persists (including the migrated list) the same legacy package is put back by hand,
	// and both the restarted foreground and the rack must "not revive t-del, not lose the just-migrated t-new".
	const mutation = front4.rt.taskStore.mutate((tasks, markDirty) => {
		const live = tasks.get(liveId);
		if (live) live.title = "写侧改动";
		markDirty();
	});
	expect(
		mutation.applied,
		`态④ 写侧必须落盘成功：${JSON.stringify(mutation)}`,
	).toBe(true);
	const written = JSON.parse(readFileSync(fixture.paths.tasks, "utf8"));
	expect(
		Array.isArray(written.legacyMigrated) &&
			written.legacyMigrated.includes(deletedId),
		`写侧必须把有证据的已删单 t-del 落进名单（t-new 没有迁移证据不得盖章）：${JSON.stringify(written.legacyMigrated)}`,
	).toBeTruthy();
	expect(
		Array.isArray(written.legacyUnverified) &&
			written.legacyUnverified.includes(newId),
		`没有迁移证据的 t-new 必须记进无凭据名单：${JSON.stringify(written.legacyUnverified)}`,
	).toBeTruthy();
	expect(
		!written.legacyMigrated?.includes(newId),
		`无凭据孤儿不得进已迁移名单：${JSON.stringify(written.legacyMigrated)}`,
	).toBeTruthy();
	await stopSnapshotFront(front4);

	// Put the legacy package back by hand (simulating "the package was not cleaned up / was restored"): t-del on the migrated list still must not revive.
	writeFileSync(
		fixture.paths.assignedTasks,
		snapshotLegacyPackage([
			...legacyPair,
			{ taskId: newId, target: "w1", state: "active", text: "未迁入新行" },
		]),
		"utf8",
	);
	const front5 = await openSnapshotFront(fixture.dir, "sess-auth-5");
	expect(
		!front5.text.includes(deletedId),
		`重启后前台不得复活 t-del：${front5.text}`,
	).toBeTruthy();
	expect(
		front5.text.includes(newId),
		`重启后前台不得丢掉 t-new：${front5.text}`,
	).toBeTruthy();
	const rack5 = rackView();
	expect(
		!rack5.includes(deletedId),
		`重启后 rack 不得复活 t-del：${rack5}`,
	).toBeTruthy();
	expect(
		rack5.includes(newId),
		`重启后 rack 不得丢掉 t-new：${rack5}`,
	).toBeTruthy();
	await stopSnapshotFront(front5);
});
it("task-ledger-persist/G1-v1 主快照带合法 state（active/queued/pending_review）：两侧必须同口径照旧保留，不得被归一成 active", async () => {
	const side = await readLedgerOnBothSides("v1-legal-states", {
		tasksText: snapshotV1Ledger([
			{ taskId: "t-v1-active", target: "w1", state: "active", text: "在跑" },
			{ taskId: "t-v1-queued", target: "w1", state: "queued", text: "排队" },
			{
				taskId: "t-v1-review",
				target: "w1",
				state: "pending_review",
				text: "待验收",
			},
		]),
	});
	expect(
		!side.rackText.startsWith(side.prefix),
		`G1 v1 合法 state 不得报坏：${side.rackText}`,
	).toBeTruthy();
	expect(
		side.rackText.includes("- t-v1-queued [queued]"),
		`G1 rack 必须照旧保留 queued：${side.rackText}`,
	).toBeTruthy();
	expect(
		side.rackText.includes("- t-v1-review [pending_review]"),
		`G1 rack 必须照旧保留 pending_review：${side.rackText}`,
	).toBeTruthy();
	expect(
		side.warnings.every((message) => !message.includes("tasks.json")),
		`G1 合法 v1 快照不得有诊断告警：${JSON.stringify(side.warnings)}`,
	).toBeTruthy();
	expect(
		side.warnings.length,
		`G1 合法 v1 快照不得有告警：${JSON.stringify(side.warnings)}`,
	).toBe(0);
	// Foreground: a v1 snapshot's queued / pending_review must appear exactly as the rack sees it (never lifted to active).
	expect(
		firstText(side.bossRes.content).includes("t-v1-queued") &&
			firstText(side.bossRes.content).includes("[queued]"),
		`G1 前台必须照旧保留 queued：[${firstText(side.bossRes.content)}]`,
	).toBeTruthy();
	expect(
		firstText(side.bossRes.content).includes("t-v1-review") &&
			firstText(side.bossRes.content).includes("[pending_review]"),
		`G1 前台必须照旧保留 pending_review：[${firstText(side.bossRes.content)}]`,
	).toBeTruthy();
	expect(
		side.bossRes.isError,
		`G1 前台不得报坏：${JSON.stringify(side.bossRes)}`,
	).not.toBe(true);
});
it("task-ledger-persist/G2-v1 主快照单条 state 非法：按迁移兼容逐行容错（跳过该行 + 一次诊断），不得整份报坏、不得把该行当 active", async () => {
	const side = await readLedgerOnBothSides("v1-bad-state", {
		tasksText: snapshotV1Ledger([
			{ taskId: "t-v1-good", target: "w1", state: "active", text: "好的行" },
			{ taskId: "t-v1-bad", target: "w1", state: "donee", text: "手改坏状态" },
			{ taskId: "t-v1-num", target: "w1", state: 3, text: "状态写成数字" },
		]),
	});
	expect(
		!side.rackText.startsWith(side.prefix),
		`G2 v1 单条非法 state 不得整份报坏：${side.rackText}`,
	).toBeTruthy();
	expect(
		side.rackText.includes("- t-v1-good [active]"),
		`G2 rack 必须照常列出合法行：${side.rackText}`,
	).toBeTruthy();
	expect(
		!side.rackText.includes("- t-v1-bad ["),
		`G2 rack 不得把非法 state 行当 active 列出：${side.rackText}`,
	).toBeTruthy();
	expect(
		!side.rackText.includes("- t-v1-num ["),
		`G2 rack 不得把非字符串 state 行列出：${side.rackText}`,
	).toBeTruthy();
	expect(
		side.rackText.includes("2 record(s)") &&
			side.rackText.includes("t-v1-bad") &&
			side.rackText.includes("t-v1-num"),
		`G2 rack 诊断必须一条点名两条非法行：${side.rackText}`,
	).toBeTruthy();
	const faults = side.warnings.filter((message) =>
		message.includes("tasks.json"),
	);
	expect(
		faults.length === 1 &&
			expectDefined(faults[0], "前置：faults[0] 必须存在").includes(
				"t-v1-bad",
			) &&
			expectDefined(faults[0], "前置：faults[0] 必须存在").includes("t-v1-num"),
		`G2 前台必须点名两条非法行且只告警一次：${JSON.stringify(side.warnings)}`,
	).toBeTruthy();
	expect(
		side.bossRes.isError,
		`G2 前台不得整份报坏：${JSON.stringify(side.bossRes)}`,
	).not.toBe(true);
	expect(
		firstText(side.bossRes.content).includes("t-v1-good"),
		`G2 前台必须列出合法行：${firstText(side.bossRes.content)}`,
	).toBeTruthy();
	expect(
		!firstText(side.bossRes.content).includes("t-v1-bad") &&
			!firstText(side.bossRes.content).includes("t-v1-num"),
		`G2 前台不得列出非法 state 行：${firstText(side.bossRes.content)}`,
	).toBeTruthy();
});
it("task-ledger-persist/G3-v1 主快照缺省 state：两侧都归一为 active 且可见", async () => {
	const side = await readLedgerOnBothSides("v1-missing-state", {
		tasksText: snapshotV1Ledger([
			{ taskId: "t-v1-nostate", target: "w1", text: "旧快照没有 state" },
		]),
	});
	expect(
		!side.rackText.startsWith(side.prefix),
		`G3 v1 缺省 state 不得报坏：${side.rackText}`,
	).toBeTruthy();
	expect(
		side.rackText.includes("- t-v1-nostate [active]"),
		`G3 rack 必须归一为 active：${side.rackText}`,
	).toBeTruthy();
	expect(
		side.bossRes.isError,
		`G3 前台不得报坏：${JSON.stringify(side.bossRes)}`,
	).not.toBe(true);
	expect(
		firstText(side.bossRes.content).includes("t-v1-nostate"),
		`G3 前台必须列出该行：${firstText(side.bossRes.content)}`,
	).toBeTruthy();
	expect(
		side.warnings.length,
		`G3 缺省 state 属兼容，不得告警：${JSON.stringify(side.warnings)}`,
	).toBe(0);
});
// ---------------------------------------------------------------- F9/F9b: assertions on both sides for review P2 (foreground `settledTaskIds` + rack mirror)

// Review P2 (owned by Xiao Xi: `settledTaskIds` prevents resurrection on the read side; this case adds the rack mirror and a post-write re-read): assertions independent of the implementer's M9 cases.
// This case is red at baseline 3933738 (both sides list `t-closed` again) and green on P2 (1ab6111 + rack mirror).
it("task-ledger-persist/F9-复核 P2 无头升级：v2 头无 legacyMigrated 时，结单/停活历史里的旧包残留首读不得复活，合法行照常迁入、主账本权威，写盘后再读两侧口径一致（前台+rack）", async () => {
	const fixture = freshProject("legacy-headless");
	buildTeam(fixture);
	const rackView = () =>
		readMemberTasksFromDisk(fixture.paths.root, "w1", "worker");
	// Synthesized scene of the old normal path: main ledger v2 written successfully, the legacy cleanup failure swallowed, history recorded settle/fire, and the v2 header does **not** carry legacyMigrated.
	const closedId = "t-closed";
	const stoppedId = "t-stopped";
	const liveId = "t-live";
	const legitId = "t-legit";
	const noCreatedId = "t-nocreated";
	const closedAt = 1_712_000_000_000;
	const stoppedAt = 1_713_000_000_000;
	const liveAt = 1_711_000_000_000;
	const legitAt = 1_714_000_000_000;

	writeFileSync(
		fixture.paths.tasks,
		snapshotV2Ledger([
			{
				taskId: liveId,
				target: "w1",
				state: "active",
				text: "在活工单",
				createdAt: liveAt,
			},
		]),
		"utf8",
	);
	writeFileSync(
		fixture.paths.assignedTasks,
		snapshotLegacyPackage([
			{
				taskId: closedId,
				target: "w1",
				state: "active",
				text: "已结单工单的旧包残留",
				createdAt: closedAt,
			},
			{
				taskId: stoppedId,
				target: "w1",
				state: "active",
				text: "已停活工单的旧包残留",
				createdAt: stoppedAt,
			},
			{
				taskId: liveId,
				target: "w1",
				state: "active",
				text: "旧包副本",
				createdAt: liveAt,
			},
			{
				taskId: legitId,
				target: "w1",
				state: "active",
				text: "从未迁入过的合法新行",
				createdAt: legitAt,
			},
			{
				taskId: noCreatedId,
				target: "w1",
				state: "active",
				text: "缺 createdAt 的戳",
			},
		]),
		"utf8",
	);
	// History: `t-closed` (done), `t-stopped` (stopped), the old done of `t-live` (the main ledger is still authoritative),
	// plus `t-legit`'s `outcome:"active"` and `t-nocreated`'s row missing outcome (non-terminal/malformed, no evidence).
	mkdirSync(dirname(fixture.paths.taskHistory), { recursive: true });
	const historyLine = (rec: Record<string, unknown>) =>
		`${JSON.stringify({ version: 1, assigner: "boss", assignerLabel: "boss", target: "w1", targetLabel: "阿岩", department: "修复部", text: "", durationMs: 1, closedBy: "boss", closedByLabel: "boss", ...rec })}\n`;
	writeFileSync(
		fixture.paths.taskHistory,
		historyLine({
			taskId: closedId,
			outcome: "done",
			createdAt: closedAt,
			finishedAt: closedAt + 60_000,
		}) +
			historyLine({
				taskId: stoppedId,
				outcome: "stopped",
				createdAt: stoppedAt,
				finishedAt: stoppedAt + 60_000,
			}) +
			historyLine({
				taskId: liveId,
				outcome: "done",
				createdAt: liveAt,
				finishedAt: liveAt + 60_000,
			}) +
			// Non-terminal/malformed history rows (`t-legit` outcome:"active", `t-nocreated` missing outcome) must not hide a valid legacy order.
			historyLine({
				taskId: legitId,
				outcome: "active",
				createdAt: legitAt,
				finishedAt: legitAt + 60_000,
			}) +
			historyLine({ taskId: noCreatedId }),
		"utf8",
	);

	const assertBothSides = async (sessionId: string, label: string) => {
		const front = await openSnapshotFront(fixture.dir, sessionId);
		try {
			for (const id of [closedId, stoppedId]) {
				expect(
					!front.text.includes(id),
					`${label}前台不得复活历史已结单/停活的 ${id}：${front.text}`,
				).toBeTruthy();
				expect(
					!rackView().includes(id),
					`${label}rack 不得复活历史已结单/停活的 ${id}：${rackView()}`,
				).toBeTruthy();
			}
			for (const id of [liveId, legitId, noCreatedId]) {
				expect(
					front.text.includes(id),
					`${label}前台不得隐藏合法行 ${id}：${front.text}`,
				).toBeTruthy();
				expect(
					rackView().includes(id),
					`${label}rack 不得隐藏合法行 ${id}：${rackView()}`,
				).toBeTruthy();
			}
		} finally {
			await stopSnapshotFront(front);
		}
	};

	// (c) First read, no foreground write has happened yet: neither side may revive.
	await assertBothSides("sess-headless-1", "首读");
	// The read side only interprets, never deletes the package: the legacy bytes must stay verbatim for the write side to clean up in one go.
	expect(
		existsSync(fixture.paths.assignedTasks),
		"首读不得删除保留的旧包",
	).toBeTruthy();
	// (c) One foreground write (carrying read credentials) on the same snapshot, then read again: neither side revives, unmigrated rows still migrate and are recorded as migrated.
	const store = new TaskStore(fixture.paths);
	store.load();
	store.mutate((tasks, markDirty) => {
		const rec = tasks.get(liveId);
		if (rec) rec.title = "写后复读";
		markDirty();
	});
	expect(
		existsSync(fixture.paths.assignedTasks),
		"旧包里还有没有迁移证据的合法旧行（t-legit/t-nocreated）时，旧包必须保留（唯一修复依据）",
	).toBeTruthy();
	expect(
		ledgerHeader(fixture.paths).legacyMigrated?.includes(closedId),
		"写盘后已终结旧行必须记进已迁移名单",
	).toBeTruthy();
	expect(
		ledgerHeader(fixture.paths).legacyUnverified?.includes(legitId),
		`无迁移证据的 t-legit 必须记进无凭据名单：${JSON.stringify(ledgerHeader(fixture.paths).legacyUnverified)}`,
	).toBeTruthy();
	await assertBothSides("sess-headless-2", "写后");
});
	// The 500-line compaction blind spot: once the settle record has been trimmed from history the read side has no recognizable evidence left — the only behaviour is "fall back to never-migrated, visible",
	// neither hiding it nor deleting the package (losing work is worse than listing one extra row). P2's comment and implementation follow that rule, and this case locks it as the contract.
it("task-ledger-persist/F9b-复核 P2 500 行压缩盲区：结单记录被压缩裁掉后两侧都退回可见，不隐去也不删旧包", async () => {
	const fixture = freshProject("legacy-trimmed");
	buildTeam(fixture);
	const trimmedId = "t-trimmed";
	writeFileSync(fixture.paths.tasks, snapshotV2Ledger([]), "utf8");
	writeFileSync(
		fixture.paths.assignedTasks,
		snapshotLegacyPackage([
			{
				taskId: trimmedId,
				target: "w1",
				state: "active",
				text: "历史被裁掉的已结单残留",
				createdAt: 1_710_000_000_000,
			},
		]),
		"utf8",
	);
	// History holds only 600 unrelated rows: `t-trimmed`'s settle record was trimmed by `MAX_TASK_HISTORY` long ago.
	mkdirSync(dirname(fixture.paths.taskHistory), { recursive: true });
	const fillers = [];
	for (let i = 0; i < 600; i += 1) {
		fillers.push(
			`${JSON.stringify({ version: 1, taskId: `t-filler-${i}`, assigner: "boss", assignerLabel: "boss", target: "w1", targetLabel: "阿岩", department: "修复部", text: "", outcome: "done", createdAt: i, finishedAt: i + 1, durationMs: 1, closedBy: "boss", closedByLabel: "boss" })}\n`,
		);
	}
	writeFileSync(fixture.paths.taskHistory, fillers.join(""), "utf8");

	const front = await openSnapshotFront(fixture.dir, "sess-headless-2");
	try {
		expect(
			front.text.includes(trimmedId),
			`无证据时前台必须退回可见：${front.text}`,
		).toBeTruthy();
		expect(
			readMemberTasksFromDisk(fixture.paths.root, "w1", "worker").includes(
				trimmedId,
			),
			"无证据时 rack 必须退回可见",
		).toBeTruthy();
	} finally {
		await stopSnapshotFront(front);
	}
	expect(
		existsSync(fixture.paths.assignedTasks),
		"盲区路径不得删除旧包",
	).toBeTruthy();
});
it("task-ledger-persist/S1-真多进程并发写：3 个进程各自 TaskStore.mutate 插入 8 行、父进程同时读改自己的行，盘上三条前缀全在、无覆盖写、无复活", async () => {
	const fixture = freshProject("cross-process-mutate");
	buildTeam(fixture);
	const paths = fixture.paths;
	const baseId = "t-base";
	const store = new TaskStore(paths);
	store.mutate((tasks, markDirty) => {
		tasks.set(baseId, {
			taskId: baseId,
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			text: "父进程的基线工单",
			state: "active",
			reportPath: reportFile(paths, baseId),
			createdAt: 1000,
		});
		markDirty();
	});
	const prefixes = ["p1", "p2", "p3"];
	const count = 8;
	const doneFiles = prefixes.map((prefix) =>
		join(fixture.dir, `done-${prefix}`),
	);
	// The probe is started via spawnProbe (running src sources under strip-types); the child is registered with the fixture's afterEach cleanup.
	const children = prefixes.map((prefix, index) => {
		const probe = spawnProbe(probeScript("mutate-rows.probe.ts"), {
			args: [
				fixture.dir,
				prefix,
				String(count),
				expectDefined(doneFiles[index], "前置：done 文件路径必须存在"),
			],
			cwd: fixture.dir,
		});
		const exit = probe.done.then(
			(result) => result.code ?? `signal:${result.signal}`,
		);
		return { child: probe.child, exit };
	});
	// The parent repeatedly reads and rewrites its own row in the same window: every write must rest on the latest state inside the lock and never overwrite a row the child just inserted.
	for (let round = 0; round < 12; round += 1) {
		store.mutate((tasks, markDirty) => {
			const rec = tasks.get(baseId);
			if (rec) rec.title = `父进程第 ${round} 轮`;
			markDirty();
		});
		await new Promise((resolve) => setTimeout(resolve, 3));
	}
	// The child must exit within the time limit: it retries when the lock is unavailable, and hanging would drag the whole domain to the case timeout.
	const exits = (await Promise.race([
		Promise.all(children.map((entry) => entry.exit)),
		new Promise((resolve) => setTimeout(() => resolve("timeout"), 40_000)),
	])) as (number | string)[] | "timeout";
	if (exits === "timeout") {
		for (const entry of children) entry.child.kill("SIGKILL");
		expect(false, "子进程 40s 内未退出（锁重试卡死或子进程泄漏）").toBeTruthy();
	}
	const exitCodes: (number | string)[] = exits === "timeout" ? [] : exits;
	expect(
		exitCodes.every((code) => code === 0),
		`子进程必须全部成功退出：${JSON.stringify(exitCodes)}`,
	).toBeTruthy();
	const final = readTaskLedger(paths);
	for (const prefix of prefixes) {
		const rows = [...final.keys()].filter((taskId) =>
			taskId.startsWith(`${prefix}-`),
		);
		expect(
			rows.length,
			`子进程 ${prefix} 的 ${count} 行必须一行不丢：${JSON.stringify(rows)}`,
		).toBe(count);
	}
	expect(final.has(baseId), "父进程那一行不得被子进程覆盖掉").toBeTruthy();
	expect(
		final.size,
		`盘上只能有 ${count * prefixes.length + 1} 行：${final.size}`,
	).toBe(count * prefixes.length + 1);
});
it("task-ledger-persist/L1-未起跑旧交卷不得误清新一轮排队或已起跑的 run", async () => {
	const fixture = freshProject("ledger-settle-unstarted-guard");
	buildTeam(fixture);
	const taskId = "t-20261208010000-unstarted-guard";
	const reportPath = reportFile(fixture.paths, taskId);
	seedLedger(fixture.paths, [
		{
			taskId,
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			text: "新一轮排队中",
			state: "active",
			reportPath,
			createdAt: 1,
			generation: 1,
			reportedDone: true,
			lastReportText: "旧轮交卷",
			run: {
				sessionId: "sess-unstarted-guard",
				sender: "boss",
				generation: 1,
				acceptedAt: 200,
			},
		},
	]);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-unstarted-guard",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const stalePending = {
		taskId,
		target: "w1",
		assigner: "boss",
		text: "旧排队轮",
		generation: 1,
		acceptedAt: 100,
		cancellation: new AbortController(),
	};
	const newerQueuedPending = {
		taskId,
		target: "w1",
		assigner: "boss",
		text: "新排队轮",
		generation: 1,
		acceptedAt: 200,
		cancellation: new AbortController(),
	};
	try {
		rt.pending.set(taskId, newerQueuedPending);
		tasksInternals(rt.tasks).settleDeliveredReport({
			taskId,
			pending: stalePending,
			reportPath,
			startedAt: 100,
			cleanupWarning: undefined,
		});
		const afterQueued = readTaskLedger(fixture.paths).get(taskId);
		expect(
			afterQueued?.run?.acceptedAt,
			`旧未起跑轮结算不得清掉同名工单新排队轮的 run：${JSON.stringify(afterQueued?.run)}`,
		).toBe(200);

		// If the new round has already started (run.started written), an old unstarted round certainly must not clear it.
		rt.tasks.mutateAssignedTasks((tasks, markDirty) => {
			const rec = tasks.get(taskId);
			if (rec?.run) rec.run.started = { at: 300 };
			markDirty();
		});
		rt.pending.delete(taskId);
		tasksInternals(rt.tasks).settleDeliveredReport({
			taskId,
			pending: stalePending,
			reportPath,
			startedAt: 100,
			cleanupWarning: undefined,
		});
		const afterStarted = readTaskLedger(fixture.paths).get(taskId);
		expect(
			afterStarted?.run?.started?.at,
			`旧未起跑轮结算不得清掉已起跑新一轮的 run：${JSON.stringify(afterStarted?.run)}`,
		).toBe(300);
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/L2-reconcilePublishedRuns 不得把未报完或他会话的在途任务提前推成 pending_review", async () => {
	const fixture = freshProject("ledger-reconcile-guard");
	buildTeam(fixture);
	const tUnreported = "t-20261208010001-unreported";
	const tOtherSession = "t-20261208010002-other-sess";
	const r1 = reportFile(fixture.paths, tUnreported);
	const r2 = reportFile(fixture.paths, tOtherSession);
	const oldStart = Date.now() - 10_000;
	seedLedger(fixture.paths, [
		{
			taskId: tUnreported,
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			text: "尚未 report(done) 的在途单",
			state: "active",
			reportPath: r1,
			createdAt: 1,
			generation: 1,
			reportedDone: false,
			run: {
				sessionId: "sess-a",
				sender: "boss",
				generation: 1,
				acceptedAt: oldStart - 100,
				started: { at: oldStart },
			},
		},
		{
			taskId: tOtherSession,
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			text: "另一会话正在收尾的单",
			state: "active",
			reportPath: r2,
			createdAt: 1,
			generation: 1,
			reportedDone: true,
			run: {
				sessionId: "sess-b",
				sender: "boss",
				generation: 1,
				acceptedAt: oldStart - 100,
				started: { at: oldStart },
			},
		},
	]);
	writeFileSync(r1, "# stale/manual report\n", "utf8");
	writeFileSync(r2, "# other session report\n", "utf8");
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-a",
			deliverToBoss: () => {},
			onWarning: () => {},
		}),
	);
	stubPool(rt);
	try {
		rt.resumeTasks();
		const after = readTaskLedger(fixture.paths);
		expect(
			after.get(tUnreported)?.state === "active" &&
				Boolean(after.get(tUnreported)?.run),
			`未 reportedDone 的行不得被提前推成 pending_review 或清 run：${JSON.stringify(after.get(tUnreported))}`,
		).toBeTruthy();
		expect(
			after.get(tOtherSession)?.state === "active" &&
				after.get(tOtherSession)?.run?.sessionId === "sess-b",
			`另一会话的 run 不得被本会话 resumeTasks 越权清空：${JSON.stringify(after.get(tOtherSession))}`,
		).toBeTruthy();
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/L3-update_task 返工落地后账本读坏：识别 TaskStore.readFault 并回报「账本重读失败」", async () => {
	const fixture = freshProject("ledger-update-reload-fault");
	buildTeam(fixture);
	const taskId = "t-20261208010003-reload-fault";
	seedLedger(fixture.paths, [
		{
			taskId,
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			text: "待验收旧契约",
			state: "pending_review",
			reportPath: reportFile(fixture.paths, taskId),
			createdAt: 1,
			generation: 1,
			reportedDone: true,
		},
	]);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-update-fault",
			deliverToBoss: () => {},
			onWarning: () => {},
		}),
	);
	stubPool(rt);
	// Break tasks.json right after reworkTask has just settled, verifying updateTask is no longer fooled by the swallowing reloadAssignedTasks.
	const origRework = rt.tasks.reworkTask.bind(rt.tasks);
	rt.tasks.reworkTask = async (...args) => {
		const res = await origRework(...args);
		writeFileSync(fixture.paths.tasks, "{broken", "utf8");
		return res;
	};
	try {
		const updated = await rt.updateTask("boss", taskId, { goal: "修订后契约" });
		expect(
			updated.ok && updated.message.includes("ledger re-read failed"),
			`返工后账本损坏必须显式回报账本重读失败：${JSON.stringify(updated)}`,
		).toBeTruthy();
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/L4-成员状态块在账本损坏时只标 ledger=corrupt，不附带陈旧的 queued/review 计数", async () => {
	const fixture = freshProject("member-state-corrupt-header");
	buildTeam(fixture);
	const team = loadTeam(fixture.paths);
	const res = buildMemberState({
		team,
		member: memberOf(team, "w1"),
		statuses: [],
		tasks: [
			{
				taskId: "t-stale-queued",
				assigner: "boss",
				assignerLabel: "boss",
				text: "排队任务",
				state: "queued",
			},
			{
				taskId: "t-stale-review",
				assigner: "boss",
				assignerLabel: "boss",
				text: "待验收任务",
				state: "pending_review",
			},
		],
		tasksReadFault: true,
		ledgerLoadedOnce: true,
	});
	const header = res.state.split("\n")[0] ?? "";
	expect(
		header.includes("ledger=corrupt"),
		`账本损坏必须标 ledger=corrupt：${header}`,
	).toBeTruthy();
	expect(
		!header.includes("queued=") && !header.includes("review="),
		`账本损坏时头行不得继续带陈旧 queued/review 计数：${header}`,
	).toBeTruthy();
});
