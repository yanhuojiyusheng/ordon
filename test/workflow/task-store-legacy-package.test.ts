/**
 * Domain B (`task-ledger-persist`): read/write boundaries of the legacy package assigned-tasks.json.
 *
 * Split out of the former `scripts/unit/task-ledger-persist.mjs`; case titles are preserved verbatim.
 * Shared fixtures live in `_ledger-fixture.ts`, cross-process probes in `_ledger-probes/*.probe.ts`.
 */

import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { expect, it } from "vitest";
import { reportFile } from "../../src/project/paths.ts";
import type { DiskTaskRecord } from "../../src/rack/member-tasks.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import {
	readTaskLedger,
	TaskStore,
	writeTaskLedger,
} from "../../src/workflow/task-store.ts";
import { freshProject } from "../helpers/fixture.ts";
import {
	buildTeam,
	expectDefined,
	firstText,
	ledgerRecord,
	readLedgerOnBothSides,
	seedLedger,
	sha256,
	stubPool,
} from "./_ledger-fixture.ts";

/** The three "cannot parse a structure" classes for the legacy package: 0 bytes / broken JSON / wrong version (record-level invalidity is covered by L2). */
it("task-ledger-persist/L1-旧包0 字节：主账本照常加载、旧包字节分毫不动、诊断点名原因与路径", async () => {
	const fixture = freshProject("legacy-zero");
	const paths = fixture.paths;
	seedLedger(paths, [ledgerRecord(paths, "t-main")]);
	writeFileSync(paths.assignedTasks, "");
	const before = expectDefined(
		sha256(paths.assignedTasks),
		"前置：before 必须存在",
	);
	const faults: string[] = [];
	const map = readTaskLedger(paths, {
		onLegacyFault: (message) => faults.push(message),
	});
	expect(
		map.has("t-main"),
		`主账本必须照常加载：${JSON.stringify([...map.keys()])}`,
	).toBeTruthy();
	expect(
		map.size,
		`坏旧包不得凭空多出记录：${JSON.stringify([...map.keys()])}`,
	).toBe(1);
	expect(sha256(paths.assignedTasks), "坏旧包字节不得被改写").toBe(before);
	expect(
		faults.length === 1 &&
			expectDefined(faults[0], "前置：faults[0] 必须存在").includes("0 bytes") &&
			expectDefined(faults[0], "前置：faults[0] 必须存在").includes(
				paths.assignedTasks,
			),
		`诊断必须点名「0 字节」与旧包路径：${JSON.stringify(faults)}`,
	).toBeTruthy();
});
it("task-ledger-persist/L1-旧包JSON 解析失败：主账本照常加载、旧包字节分毫不动、诊断点名原因与路径", async () => {
	const fixture = freshProject("legacy-badjson");
	const paths = fixture.paths;
	seedLedger(paths, [ledgerRecord(paths, "t-main")]);
	writeFileSync(paths.assignedTasks, '{ "version": 1, "tasks": [');
	const before = sha256(paths.assignedTasks);
	const faults: string[] = [];
	const map = readTaskLedger(paths, {
		onLegacyFault: (message) => faults.push(message),
	});
	expect(
		map.has("t-main"),
		`主账本必须照常加载：${JSON.stringify([...map.keys()])}`,
	).toBeTruthy();
	expect(
		map.size,
		`坏旧包不得凭空多出记录：${JSON.stringify([...map.keys()])}`,
	).toBe(1);
	expect(sha256(paths.assignedTasks), "坏旧包字节不得被改写").toBe(before);
	expect(
		faults.length === 1 &&
			expectDefined(faults[0], "前置：faults[0] 必须存在").includes(
				"JSON parse failed",
			) &&
			expectDefined(faults[0], "前置：faults[0] 必须存在").includes(
				paths.assignedTasks,
			),
		`诊断必须点名「JSON 解析失败」与旧包路径：${JSON.stringify(faults)}`,
	).toBeTruthy();
});
it("task-ledger-persist/L1-旧包version 不是 1：主账本照常加载、旧包字节分毫不动、诊断点名原因与路径", async () => {
	const fixture = freshProject("legacy-badversion");
	const paths = fixture.paths;
	seedLedger(paths, [ledgerRecord(paths, "t-main")]);
	writeFileSync(paths.assignedTasks, JSON.stringify({ version: 2, tasks: [] }));
	const before = sha256(paths.assignedTasks);
	const faults: string[] = [];
	const map = readTaskLedger(paths, {
		onLegacyFault: (message) => faults.push(message),
	});
	expect(
		map.has("t-main"),
		`主账本必须照常加载：${JSON.stringify([...map.keys()])}`,
	).toBeTruthy();
	expect(
		map.size,
		`坏旧包不得凭空多出记录：${JSON.stringify([...map.keys()])}`,
	).toBe(1);
	expect(sha256(paths.assignedTasks), "坏旧包字节不得被改写").toBe(before);
	expect(
		faults.length === 1 &&
			expectDefined(faults[0], "前置：faults[0] 必须存在").includes(
				"version is not 1",
			) &&
			expectDefined(faults[0], "前置：faults[0] 必须存在").includes(
				paths.assignedTasks,
			),
		`诊断必须点名「version 不是 1」与旧包路径：${JSON.stringify(faults)}`,
	).toBeTruthy();
});
it("task-ledger-persist/L2-旧包记录非法（缺 taskId/target）：合法记录照常合并、诊断点名第几条，旧包字节保留", async () => {
	const fixture = freshProject("legacy-bad-records");
	const paths = fixture.paths;
	seedLedger(paths, [ledgerRecord(paths, "t-main")]);
	writeFileSync(
		paths.assignedTasks,
		JSON.stringify({
			version: 1,
			tasks: [
				ledgerRecord(paths, "t-ok"),
				{ target: "w1", text: "没有 taskId" },
				{ taskId: "t-no-target" },
			],
		}),
	);
	const before = sha256(paths.assignedTasks);
	const faults: string[] = [];
	const map = readTaskLedger(paths, {
		onLegacyFault: (message) => faults.push(message),
	});
	expect(
		map.has("t-main") && map.has("t-ok"),
		`主账本与合法旧记录都要在：${JSON.stringify([...map.keys()])}`,
	).toBeTruthy();
	expect(map.get("t-ok")?.state, "合并来的旧记录必须照常进主表").toBe("active");
	expect(
		sha256(paths.assignedTasks),
		"记录非法不等于整包可删，字节必须保留",
	).toBe(before);
	expect(
		faults.length === 1 &&
			expectDefined(faults[0], "前置：faults[0] 必须存在").includes(
				"record #2 is missing taskId",
			) &&
			expectDefined(faults[0], "前置：faults[0] 必须存在").includes(
				"record #3 (taskId=t-no-target) is missing target",
			),
		`诊断必须点名第几条缺什么：${JSON.stringify(faults)}`,
	).toBeTruthy();
});
it("task-ledger-persist/L3-写侧：坏旧包不得被 rmSync 删掉（字节保留 + 告警），主账本照常落盘", async () => {
	const fixture = freshProject("legacy-write-broken");
	const paths = fixture.paths;
	writeFileSync(paths.assignedTasks, '{ "version": 1, "tasks": [');
	const before = sha256(paths.assignedTasks);
	const faults: string[] = [];
	writeTaskLedger(paths, new Map([["t-main", ledgerRecord(paths, "t-main")]]), {
		onLegacyFault: (message) => faults.push(message),
	});
	expect(
		existsSync(paths.assignedTasks),
		"读不出来的旧包绝不能删：删掉就等于用户旧工单永久消失",
	).toBeTruthy();
	expect(sha256(paths.assignedTasks), "坏旧包字节必须原样保留").toBe(before);
	expect(
		faults.length === 1 &&
			expectDefined(faults[0], "前置：faults[0] 必须存在").includes(
				"JSON parse failed",
			),
		`写侧也必须给诊断：${JSON.stringify(faults)}`,
	).toBeTruthy();
	const parsed = JSON.parse(readFileSync(paths.tasks, "utf8")) as {
		version?: number;
		tasks?: readonly DiskTaskRecord[];
	};
	expect(
		parsed.version === 2 &&
			(parsed.tasks ?? []).some((rec) => rec.taskId === "t-main"),
		"主账本必须照常写成 v2",
	).toBeTruthy();
});
it("task-ledger-persist/L4-写侧：合法旧包但有记录没进本次主表时不得删（不完整合并）", async () => {
	const fixture = freshProject("legacy-write-unmerged");
	const paths = fixture.paths;
	writeFileSync(
		paths.assignedTasks,
		JSON.stringify({ version: 1, tasks: [ledgerRecord(paths, "t-legacy")] }),
	);
	const before = sha256(paths.assignedTasks);
	const faults: string[] = [];
	writeTaskLedger(paths, new Map([["t-main", ledgerRecord(paths, "t-main")]]), {
		onLegacyFault: (message) => faults.push(message),
	});
	expect(
		existsSync(paths.assignedTasks),
		"旧包记录没进主表就删 = 丢活，必须保留",
	).toBeTruthy();
	expect(sha256(paths.assignedTasks), "保留的旧包字节不得改动").toBe(before);
	expect(
		faults.length === 1 &&
			expectDefined(faults[0], "前置：faults[0] 必须存在").includes(
				"did not make it into the main ledger",
			) &&
			expectDefined(faults[0], "前置：faults[0] 必须存在").includes("t-legacy"),
		`诊断必须点名没合并进去的记录：${JSON.stringify(faults)}`,
	).toBeTruthy();
});
it("task-ledger-persist/L5-合法旧包：照常合并进主表、无告警，并在写盘后清理旧文件", async () => {
	const fixture = freshProject("legacy-write-ok");
	const paths = fixture.paths;
	writeFileSync(
		paths.assignedTasks,
		JSON.stringify({ version: 1, tasks: [ledgerRecord(paths, "t-old")] }),
	);
	const faults: string[] = [];
	const map = readTaskLedger(paths, {
		onLegacyFault: (message) => faults.push(message),
	});
	expect(
		map.has("t-old"),
		`合法旧包必须合并：${JSON.stringify([...map.keys()])}`,
	).toBeTruthy();
	expect(faults.length, `合法旧包不得告警：${JSON.stringify(faults)}`).toBe(0);
	writeTaskLedger(paths, map, {
		onLegacyFault: (message) => faults.push(message),
	});
	expect(
		!existsSync(paths.assignedTasks),
		"解析成功且完整合并后必须清理旧文件",
	).toBeTruthy();
	expect(
		faults.length,
		`清理旧文件不得产生告警：${JSON.stringify(faults)}`,
	).toBe(0);
});
it("task-ledger-persist/L6-v2 记录缺省字段（无 text/title/brief）是合法格式：只 normalize 不报错也不告警", async () => {
	const fixture = freshProject("ledger-v2-defaults");
	const paths = fixture.paths;
	const minimal = ledgerRecord(paths, "t-min");
	delete (minimal as { text?: string }).text;
	writeFileSync(paths.tasks, JSON.stringify({ version: 2, tasks: [minimal] }));
	const faults: string[] = [];
	const map = readTaskLedger(paths, {
		onLegacyFault: (message) => faults.push(message),
	});
	expect(
		map.get("t-min")?.text,
		`缺 text 必须收口成空串：${JSON.stringify(map.get("t-min")?.text)}`,
	).toBe("");
	expect(faults.length, `缺省字段不是损坏：${JSON.stringify(faults)}`).toBe(0);
});
it("task-ledger-persist/L7-TaskStore：坏旧包告警只报一次、不改写字节，且不把主账本判成「读不出来」", async () => {
	const fixture = freshProject("legacy-store-warn");
	const paths = fixture.paths;
	seedLedger(paths, [ledgerRecord(paths, "t-keep")]);
	writeFileSync(paths.assignedTasks, '{ "version": 1, "tasks": [');
	const before = sha256(paths.assignedTasks);
	const warnings: string[] = [];
	const store = new TaskStore(paths, {
		onReadFault: (message) => warnings.push(message),
	});
	store.load();
	store.reload(true);
	store.reload(true);
	expect(
		store.readFault,
		"旧包坏不是「整本账读不出来」：readFault 必须为空",
	).toBe(undefined);
	expect(store.records.has("t-keep"), "主账本记录必须照常进内存").toBeTruthy();
	expect(
		warnings.length,
		`同一份坏旧包只告警一次：${JSON.stringify(warnings)}`,
	).toBe(1);
	expect(
		expectDefined(warnings[0], "前置：warnings[0] 必须存在").includes(
			"assigned-tasks.json",
		) &&
			expectDefined(warnings[0], "前置：warnings[0] 必须存在").includes(
				paths.assignedTasks,
			),
		`告警必须点名旧包：${warnings[0]}`,
	).toBeTruthy();
	expect(sha256(paths.assignedTasks), "告警路径同样不得改写旧包字节").toBe(
		before,
	);
});
it("task-ledger-persist/L8-读后有意移除（停活/结单）：map 里不再有该旧记录时仍按已合并清理旧包，且不告警", async () => {
	const fixture = freshProject("legacy-after-read");
	const paths = fixture.paths;
	writeFileSync(
		paths.assignedTasks,
		JSON.stringify({ version: 1, tasks: [ledgerRecord(paths, "t-old")] }),
	);
	const warnings: string[] = [];
	const store = new TaskStore(paths, {
		onReadFault: (message) => warnings.push(message),
	});
	store.load();
	expect(
		store.records.has("t-old"),
		`前置：旧包记录必须已合并进内存：${JSON.stringify([...store.records.keys()])}`,
	).toBeTruthy();
	// The record obtained in this same read is deliberately deleted by the callback (equivalent to a whole-table write-back after a fire or settle).
	store.mutate((tasks, markDirty) => {
		tasks.delete("t-old");
		markDirty();
	});
	expect(
		!existsSync(paths.assignedTasks),
		"读清楚过的旧包在有意移除记录后仍应被清理",
	).toBeTruthy();
	expect(
		warnings.length,
		`合法旧包清理不得告警：${JSON.stringify(warnings)}`,
	).toBe(0);
});
it("task-ledger-persist/G1-损坏账本必须显式标注：冷态不冒充空闲、热态标旧快照、修复后退回正常块且 get_task 仍可辨认", async () => {
	const fixture = freshProject("ledger-corrupt-hint");
	buildTeam(fixture);
	const bossId = "t-boss-root";
	const memberId = "t-w1-live";
	seedLedger(fixture.paths, [
		{
			taskId: bossId,
			target: "boss",
			assigner: "boss",
			assignerLabel: "boss",
			text: "根任务：清点仓库",
			state: "active",
			reportPath: reportFile(fixture.paths, bossId),
			createdAt: 1,
		},
		{
			taskId: memberId,
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			text: "成员工单：核对账本",
			state: "active",
			reportPath: reportFile(fixture.paths, memberId),
			createdAt: 2,
		},
	]);
	const rt = new StewardRuntime({
		cwd: fixture.dir,
		sessionId: "sess-corrupt-hot",
		deliverToBoss: () => {},
	});
	stubPool(rt);
	let cold;
	try {
		// Hot-state baseline: the normal read branch is unchanged.
		const before = expectDefined(rt.stewardState(), "前置：before 必须存在");
		expect(before?.state.includes(`[TASKS`), "正常态应带任务区").toBeTruthy();
		expect(
			!expectDefined(before.state, "前置：before 必须存在").includes(
				"账本损坏",
			) && !before.state.includes("ledger=corrupt"),
			"正常态不得出现损坏标注",
		).toBeTruthy();
		expect(
			rt.memberContextOf("w1")?.state.includes("成员工单：核对账本"),
			"正常态成员块应带工单",
		).toBeTruthy();
		// Hot-state corruption: the last successful snapshot is still in memory => mark it stale, and never claim idle/zero tasks.
		writeFileSync(fixture.paths.tasks, "");
		const hot = expectDefined(rt.stewardState(), "前置：hot 必须存在");
		expect(
			hot?.state.includes("ledger=corrupt"),
			`热态 header 必须标注：${hot?.state.split("\n")[0]}`,
		).toBeTruthy();
		expect(
			hot.state.includes("Task ledger is corrupt") && hot.state.includes("possibly stale"),
			"热态必须说明是旧快照",
		).toBeTruthy();
		expect(!hot.state.includes("No tasks for now"), "热态不得冒充空闲").toBeTruthy();
		const hotMember = expectDefined(
			rt.memberContextOf("w1"),
			"前置：hotMember 必须存在",
		);
		expect(
			hotMember?.state.includes("ledger=corrupt"),
			"成员块 header 必须标注",
		).toBeTruthy();
		expect(
			hotMember.state.includes("Task ledger is corrupt") &&
				!hotMember.state.includes("No tasks for now"),
			"成员块热态必须标明账本损坏且不冒充空闲",
		).toBeTruthy();
		expect(
			rt.getTaskText({ taskId: bossId }).includes("Task ledger is corrupt"),
			"get_task 仍须明确区分损坏",
		).toBeTruthy();
		// Repairing the ledger: the notice clears immediately and the normal block returns (the cache anchor re-anchors naturally as the scope changes).
		seedLedger(fixture.paths, [
			{
				taskId: bossId,
				target: "boss",
				assigner: "boss",
				assignerLabel: "boss",
				text: "根任务：清点仓库",
				state: "active",
				reportPath: reportFile(fixture.paths, bossId),
				createdAt: 1,
			},
			{
				taskId: memberId,
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "成员工单：核对账本",
				state: "active",
				reportPath: reportFile(fixture.paths, memberId),
				createdAt: 2,
			},
		]);
		const repaired = expectDefined(
			rt.stewardState(),
			"前置：repaired 必须存在",
		);
		expect(
			!repaired?.state.includes("账本损坏") &&
				!repaired.state.includes("ledger=corrupt"),
			"修复后必须清提示",
		).toBeTruthy();
		expect(
			!rt.memberContextOf("w1")?.state.includes("ledger=corrupt"),
			"修复后成员块必须清提示",
		).toBeTruthy();
		expect(
			!rt.getTaskText({ taskId: bossId }).includes("Task ledger is corrupt"),
			"修复后 get_task 回到正常正文",
		).toBeTruthy();
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
	// Cold state (another process, no successful snapshot at all): must not claim idle or zero tasks.
	writeFileSync(fixture.paths.tasks, "");
	cold = new StewardRuntime({
		cwd: fixture.dir,
		sessionId: "sess-corrupt-cold",
		deliverToBoss: () => {},
	});
	stubPool(cold);
	try {
		const state = expectDefined(cold.stewardState(), "前置：state 必须存在");
		expect(
			state?.state.includes("ledger=corrupt"),
			"冷态 header 必须标注",
		).toBeTruthy();
		expect(
			state.state.includes("Task ledger is corrupt") &&
				state.state.includes("zero tasks"),
			"冷态必须明确不可读",
		).toBeTruthy();
		expect(
			!state.state.includes("No tasks for now"),
			"冷态不得冒充空闲",
		).toBeTruthy();
		const member = expectDefined(
			cold.memberContextOf("w1"),
			"前置：member 必须存在",
		);
		expect(
			member?.state.includes("ledger=corrupt") &&
				member.state.includes("Task ledger is corrupt"),
			"冷态成员块必须明确不可读",
		).toBeTruthy();
		expect(
			!member.state.includes("No tasks for now"),
			"冷态成员块不得冒充空闲",
		).toBeTruthy();
	} finally {
		await cold.stopAndWait();
		cold.stop();
	}
});
it("task-ledger-persist/F6-文件角色三场景：只主格式 / 只旧包（有效+非法）/ 两者同存 —— 有效单两侧可见、旧包非法行两侧各告警一次", async () => {
	// (1) Main format `tasks.json` only: a normal ledger, both sides list it, and no legacy-package diagnostic appears.
	const mainOnly = await readLedgerOnBothSides("roles-main-only", {
		tasksText: `${JSON.stringify(
			{
				version: 2,
				tasks: [
					{
						taskId: "t-main",
						target: "w1",
						state: "active",
						text: "主账本工单",
					},
				],
			},
			null,
			2,
		)}\n`,
	});
	expect(
		!mainOnly.rackText.startsWith(mainOnly.prefix),
		`只主格式 rack 侧不得报坏：${mainOnly.rackText}`,
	).toBeTruthy();
	expect(
		mainOnly.rackText.includes("- t-main [active]"),
		`rack 侧必须列出主账本工单：${mainOnly.rackText}`,
	).toBeTruthy();
	expect(
		firstText(mainOnly.bossRes.content).includes("t-main"),
		`前台必须列出主账本工单：${firstText(mainOnly.bossRes.content)}`,
	).toBeTruthy();
	expect(
		mainOnly.warnings.every(
			(message) => !message.includes("assigned-tasks.json"),
		),
		`只主格式不得出现旧包诊断：${JSON.stringify(mainOnly.warnings)}`,
	).toBeTruthy();

	// (2) Legacy package only: one valid row + two illegal rows. The legacy package is fault-tolerant: valid rows are visible, illegal rows go to diagnostics, the whole package is never reported broken.
	const legacyOnly = await readLedgerOnBothSides("roles-legacy-only", {
		assignedText: `${JSON.stringify(
			{
				version: 1,
				tasks: [
					{
						taskId: "t-legacy-ok",
						target: "w1",
						state: "active",
						text: "旧包有效工单",
					},
					{ taskId: "t-bad-target", state: "active", text: "旧包缺 target" },
					{
						taskId: "t-bad-state",
						target: "w1",
						state: "donee",
						text: "旧包坏 state",
					},
				],
			},
			null,
			2,
		)}\n`,
	});
	expect(
		!legacyOnly.rackText.startsWith(legacyOnly.prefix),
		`旧包记录级非法不得整包报坏：${legacyOnly.rackText}`,
	).toBeTruthy();
	expect(
		legacyOnly.rackText.includes("- t-legacy-ok [active]"),
		`旧包有效行必须两侧可见（rack）：${legacyOnly.rackText}`,
	).toBeTruthy();
	expect(
		legacyOnly.rackText.includes("[LEDGER DIAGNOSTICS]") &&
			legacyOnly.rackText.includes("could not be fully merged") &&
			legacyOnly.rackText.includes("2 invalid record(s)") &&
			legacyOnly.rackText.includes("t-bad-target") &&
			legacyOnly.rackText.includes("t-bad-state"),
		`rack 侧旧包诊断必须一条点名两条非法行：${legacyOnly.rackText}`,
	).toBeTruthy();
	// Diagnostics are appended at the end only: valid orders must precede them and never be hidden.
	expect(
		legacyOnly.rackText.indexOf("- t-legacy-ok"),
		`旧包诊断不得遮住有效工单：${legacyOnly.rackText}`,
	).toBeLessThan(legacyOnly.rackText.indexOf("[LEDGER DIAGNOSTICS]"));
	expect(
		legacyOnly.bossRes.isError,
		`旧包非法行不得让前台 get_task 失败：${JSON.stringify(legacyOnly.bossRes)}`,
	).not.toBe(true);
	expect(
		firstText(legacyOnly.bossRes.content).includes("t-legacy-ok"),
		`旧包有效行必须两侧可见（前台）：${firstText(legacyOnly.bossRes.content)}`,
	).toBeTruthy();
	const legacyFaults = legacyOnly.warnings.filter((message) =>
		message.includes("assigned-tasks.json"),
	);
	expect(
		legacyFaults.length === 1 &&
			expectDefined(legacyFaults[0], "前置：legacyFaults[0] 必须存在").includes(
				"could not be fully merged",
			) &&
			expectDefined(legacyFaults[0], "前置：legacyFaults[0] 必须存在").includes(
				"t-bad-target",
			) &&
			expectDefined(legacyFaults[0], "前置：legacyFaults[0] 必须存在").includes(
				"t-bad-state",
			),
		`前台对旧包非法行必须点名且只告警一次（去重）：${JSON.stringify(legacyOnly.warnings)}`,
	).toBeTruthy();

	// (3) Both present: main ledger v2 is the source of truth (not overridden by the legacy package), valid package-only rows still fill in visibly, and illegal rows stay in diagnostics.
	const both = await readLedgerOnBothSides("roles-both", {
		tasksText: `${JSON.stringify(
			{
				version: 2,
				tasks: [
					{
						taskId: "t-main",
						target: "w1",
						state: "active",
						text: "主账本正文（真相源）",
					},
				],
			},
			null,
			2,
		)}\n`,
		assignedText: `${JSON.stringify(
			{
				version: 1,
				tasks: [
					{
						taskId: "t-main",
						target: "w1",
						state: "active",
						text: "旧包残留正文",
					},
					{
						taskId: "t-legacy-only",
						target: "w1",
						state: "active",
						text: "旧包独有工单",
					},
					{ taskId: "t-bad-target", state: "active", text: "旧包缺 target" },
				],
			},
			null,
			2,
		)}\n`,
	});
	expect(
		!both.rackText.startsWith(both.prefix),
		`两者同存 rack 侧不得报坏：${both.rackText}`,
	).toBeTruthy();
	expect(
		both.rackText.includes("- t-main [active]"),
		`两者同存 rack 侧必须列出主账本工单：${both.rackText}`,
	).toBeTruthy();
	expect(
		both.rackText.includes("- t-legacy-only [active]"),
		`两者同存 rack 侧必须列出旧包独有工单：${both.rackText}`,
	).toBeTruthy();
	expect(
		both.rackText.includes("could not be fully merged") &&
			both.rackText.includes("t-bad-target"),
		`两者同存 rack 侧仍须给旧包非法行诊断：${both.rackText}`,
	).toBeTruthy();
	expect(
		both.bossRes.isError,
		`两者同存前台 get_task 不得失败：${JSON.stringify(both.bossRes)}`,
	).not.toBe(true);
	expect(
		firstText(both.bossRes.content).includes("t-main") &&
			firstText(both.bossRes.content).includes("t-legacy-only"),
		`两者同存前台必须同时列出主账本与旧包独有工单：${firstText(both.bossRes.content)}`,
	).toBeTruthy();
	const bothFaults = both.warnings.filter((message) =>
		message.includes("assigned-tasks.json"),
	);
	expect(
		bothFaults.length === 1 &&
			expectDefined(bothFaults[0], "前置：bothFaults[0] 必须存在").includes(
				"t-bad-target",
			),
		`两者同存前台仍须对旧包非法行告警一次：${JSON.stringify(both.warnings)}`,
	).toBeTruthy();
	// Package-only rows must appear in both sides' receipts (v2's override precedence is covered by the write cases in E7/E8; this only locks read visibility).
	expect(
		both.rackText.includes("t-legacy-only"),
		`旧包独有行必须在 rack 回执内：${both.rackText}`,
	).toBeTruthy();
});
it("task-ledger-persist/G2-损坏账本必须显式标注：冷态不冒充空闲、热态标旧快照、曾读空不误报冷启动、修复后退回正常块且 get_task 仍可辨认", async () => {
	const fixture = freshProject("ledger-corrupt-hint");
	buildTeam(fixture);
	const bossId = "t-boss-root";
	const memberId = "t-w1-live";
	const seedTwo = () =>
		seedLedger(fixture.paths, [
			{
				taskId: bossId,
				target: "boss",
				assigner: "boss",
				assignerLabel: "boss",
				text: "根任务：清点仓库",
				state: "active",
				reportPath: reportFile(fixture.paths, bossId),
				createdAt: 1,
			},
			{
				taskId: memberId,
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "成员工单：核对账本",
				state: "active",
				reportPath: reportFile(fixture.paths, memberId),
				createdAt: 2,
			},
		]);
	seedTwo();
	const rb = new StewardRuntime({
		cwd: fixture.dir,
		sessionId: "sess-corrupt-hot",
		deliverToBoss: () => {},
	});
	stubPool(rb);
	try {
		const before = expectDefined(rb.stewardState(), "前置：before 必须存在");
		expect(before?.state.includes("[TASKS"), "正常态应带任务区").toBeTruthy();
		expect(
			!expectDefined(before.state, "前置：before 必须存在").includes(
				"账本损坏",
			) && !before.state.includes("ledger=corrupt"),
			"正常态不得出现损坏标注",
		).toBeTruthy();
		expect(
			rb.memberContextOf("w1")?.state.includes("成员工单：核对账本"),
			"正常态成员块应带工单",
		).toBeTruthy();
		writeFileSync(fixture.paths.tasks, "");
		const hot = expectDefined(rb.stewardState(), "前置：hot 必须存在");
		expect(
			hot?.state.includes("ledger=corrupt"),
			`热态 header 必须标注：${hot?.state.split("\n")[0]}`,
		).toBeTruthy();
		expect(
			expectDefined(hot.state, "前置：hot 必须存在").includes("Task ledger is corrupt") &&
				expectDefined(hot.state, "前置：hot 必须存在").includes("possibly stale"),
			"热态必须说明是旧快照",
		).toBeTruthy();
		expect(
			!expectDefined(hot.state, "前置：hot 必须存在").includes("No tasks for now"),
			"热态不得冒充空闲",
		).toBeTruthy();
		expect(
			!/\[STEWARD ACTIVE[^\]]*\btasks=\d/.test(
				expectDefined(hot, "前置：hot 必须存在").state,
			),
			"故障态 boss header 不得给不可靠的任务计数",
		).toBeTruthy();
		const hotMember = expectDefined(
			rb.memberContextOf("w1"),
			"前置：hotMember 必须存在",
		);
		expect(
			hotMember?.state.includes("ledger=corrupt"),
			"成员块 header 必须标注",
		).toBeTruthy();
		expect(
			!/\[TASKS[^\]]*\bactive=\d/.test(
				expectDefined(hotMember, "前置：hotMember 必须存在").state,
			),
			"故障态成员 header 不得给不可靠的计数",
		).toBeTruthy();
		expect(
			expectDefined(hotMember.state, "前置：hotMember 必须存在").includes(
				"Task ledger is corrupt",
			) && !hotMember.state.includes("No tasks for now"),
			"成员块热态必须标明账本损坏且不冒充空闲",
		).toBeTruthy();
		let pushed: { name: string; ctx?: { state: string } | null } | undefined;
		rb.pool.setContext = async (name, ctx) => {
			pushed = { name, ctx };
		};
		await rb.syncMemberContext("w1");
		expect(
			pushed?.name === "w1" && pushed?.ctx?.state.includes("ledger=corrupt"),
			"rack setContext 必须拿到标注块",
		).toBeTruthy();
		expect(
			rb.getTaskText({ taskId: bossId }).includes("Task ledger is corrupt"),
			"get_task 仍须明确区分损坏",
		).toBeTruthy();
		const again = expectDefined(rb.stewardState(), "前置：again 必须存在");
		expect(again?.scope, "连续故障 scope 必须稳定").toBe(
			expectDefined(hot, "前置：hot 必须存在").scope,
		);
		expect(again.state, "连续故障 state 必须稳定").toBe(hot.state);
		expect(
			readFileSync(fixture.paths.tasks).length,
			"展示损坏不得改动账本原文件",
		).toBe(0);
		// After a normal finish: the root order is settled and the ledger only holds member orders => the closing block; a later bad read must not be hidden by the closing early exit.
		seedLedger(fixture.paths, [
			{
				taskId: memberId,
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "成员工单：核对账本",
				state: "active",
				reportPath: reportFile(fixture.paths, memberId),
				createdAt: 2,
			},
		]);
		rb.finish();
		expect(
			rb.stewardState()?.state.includes("WRAPPING UP"),
			"前置：正常 finish 后应进入收尾块",
		).toBeTruthy();
		writeFileSync(fixture.paths.tasks, "");
		const finishedFault = expectDefined(
			rb.stewardState(),
			"前置：finishedFault 必须存在",
		);
		expect(
			finishedFault?.state.includes("ledger=corrupt"),
			"finish 后读坏也必须标注",
		).toBeTruthy();
		expect(
			finishedFault.state.includes("Task ledger is corrupt") &&
				!finishedFault.state.includes("WRAPPING UP"),
			"收尾早退不得遮蔽损坏告警",
		).toBeTruthy();
		expect(
			finishedFault.state.includes("the last successful read saw no tasks") ||
				finishedFault.state.includes("possibly stale"),
			"收尾后读坏需给出明确旧态提示",
		).toBeTruthy();
		seedTwo();
		const repaired = expectDefined(
			rb.stewardState(),
			"前置：repaired 必须存在",
		);
		expect(
			!repaired?.state.includes("账本损坏") &&
				!repaired.state.includes("ledger=corrupt"),
			"修复后必须清提示",
		).toBeTruthy();
		expect(
			!rb.memberContextOf("w1")?.state.includes("ledger=corrupt"),
			"修复后成员块必须清提示",
		).toBeTruthy();
		expect(
			!rb.getTaskText({ taskId: bossId }).includes("Task ledger is corrupt"),
			"修复后 get_task 回到正常正文",
		).toBeTruthy();
	} finally {
		await rb.stopAndWait();
		rb.stop();
	}
	const emptyFixture = freshProject("ledger-corrupt-hot-empty");
	buildTeam(emptyFixture);
	const re = new StewardRuntime({
		cwd: emptyFixture.dir,
		sessionId: "sess-corrupt-hot-empty",
		deliverToBoss: () => {},
	});
	stubPool(re);
	try {
		const baseline = re.stewardState();
		expect(baseline, "前置：空账本应能正常出块").not.toBe(undefined);
		writeFileSync(emptyFixture.paths.tasks, "");
		const hotEmpty = expectDefined(
			re.stewardState(),
			"前置：hotEmpty 必须存在",
		);
		expect(
			hotEmpty?.state.includes("ledger=corrupt"),
			"曾读空/热态也必须标注",
		).toBeTruthy();
		expect(
			hotEmpty.state.includes("the last successful read saw no tasks") &&
				!hotEmpty.state.includes("no task can be read"),
			"曾读空不得误报冷启动",
		).toBeTruthy();
		expect(
			!hotEmpty.state.includes("No tasks for now"),
			"曾读空不得冒充空闲",
		).toBeTruthy();
		expect(
			!/\[STEWARD ACTIVE[^\]]*\btasks=\d/.test(hotEmpty.state),
			"曾读空 boss header 不得给 0 计数",
		).toBeTruthy();
		const hotEmptyMember = expectDefined(
			re.memberContextOf("w1"),
			"前置：hotEmptyMember 必须存在",
		);
		expect(
			hotEmptyMember?.state.includes("the last successful read saw no tasks"),
			"成员块曾读空不得误报冷启动",
		).toBeTruthy();
		expect(
			!/\[TASKS[^\]]*\bactive=\d/.test(hotEmptyMember.state),
			"成员块曾读空不得给 0 计数",
		).toBeTruthy();
		rmSync(emptyFixture.paths.tasks, { force: true });
		expect(
			!re.stewardState()?.state.includes("账本损坏"),
			"修复后 boss 块清提示",
		).toBeTruthy();
		expect(
			re.memberContextOf("w1")?.state.includes("No tasks for now"),
			"修复后成员块恢复空闲提示",
		).toBeTruthy();
	} finally {
		await re.stopAndWait();
		re.stop();
	}
	const coldFixture = freshProject("ledger-corrupt-cold");
	buildTeam(coldFixture);
	writeFileSync(coldFixture.paths.tasks, "");
	const rc = new StewardRuntime({
		cwd: coldFixture.dir,
		sessionId: "sess-corrupt-cold",
		deliverToBoss: () => {},
	});
	stubPool(rc);
	try {
		const state = expectDefined(rc.stewardState(), "前置：state 必须存在");
		expect(
			state?.state.includes("ledger=corrupt"),
			"冷态 header 必须标注",
		).toBeTruthy();
		expect(
			expectDefined(state.state, "前置：state 必须存在").includes(
				"Task ledger is corrupt",
			) &&
				expectDefined(state.state, "前置：state 必须存在").includes(
					"zero tasks",
				),
			"冷态必须明确不可读",
		).toBeTruthy();
		expect(
			!state.state.includes("No tasks for now"),
			"冷态不得冒充空闲",
		).toBeTruthy();
		const member = expectDefined(
			rc.memberContextOf("w1"),
			"前置：member 必须存在",
		);
		expect(
			member?.state.includes("ledger=corrupt") &&
				member.state.includes("Task ledger is corrupt"),
			"冷态成员块必须明确不可读",
		).toBeTruthy();
		expect(
			!member.state.includes("No tasks for now"),
			"冷态成员块不得冒充空闲",
		).toBeTruthy();
	} finally {
		await rc.stopAndWait();
		rc.stop();
	}
});
it("task-ledger-persist/F7-主账本坏 + 旧包有效：仍以主账本为准整份报坏（旧包容错不得掩盖主格式损坏）", async () => {
	const side = await readLedgerOnBothSides("roles-broken-main", {
		tasksText: `{ "version": 2, "tasks": [ { "taskId": "t-main", "target": "w1", } ] }\n`,
		assignedText: `${JSON.stringify(
			{
				version: 1,
				tasks: [
					{
						taskId: "t-legacy-ok",
						target: "w1",
						state: "active",
						text: "旧包有效工单",
					},
				],
			},
			null,
			2,
		)}\n`,
	});
	// Main ledger is broken JSON => both sides must report the whole thing broken and name the reason; valid package rows must not mask the corruption as "usable".
	expect(
		side.warnings.some(
			(message) =>
				message.includes("Task ledger is corrupt") && message.includes("JSON parse failed"),
		),
		`前台必须报主账本坏 JSON：${JSON.stringify(side.warnings)}`,
	).toBeTruthy();
	expect(
		side.bossRes.isError,
		`前台 boss get_task 必须标失败：${JSON.stringify(side.bossRes)}`,
	).toBe(true);
	expect(
		side.rackText.startsWith(side.prefix) &&
			side.rackText.includes("JSON parse failed"),
		`rack 侧必须对主账本坏 JSON 整份报坏：${side.rackText}`,
	).toBeTruthy();
});
