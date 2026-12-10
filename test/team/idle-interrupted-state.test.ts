import { rmSync } from "node:fs";
import { expect, it } from "vitest";
import { StewardRuntime } from "../../src/workflow/runtime.js";
import { getStatus, setStatus } from "../../src/team/team.js";
import { writeTaskLedger } from "../../src/workflow/task-store.js";
import { freshProject } from "../helpers/fixture.js";
import { hireApproved } from "../helpers/team-factory.js";

it("handleRackCrash：原本 idle 且无在途工单的成员不标 dead，只标记真正有活被打断的成员", async () => {
	const { dir, paths } = freshProject("rack-crash-idle-stays-idle");
	const vizSummaries: string[] = [];
	const runtime = new StewardRuntime({
		cwd: dir,
		deliverToBoss: () => {},
		onViz: (event) => {
			if (event.kind === "message" && event.summary) vizSummaries.push(event.summary);
		},
	});
	try {
		await hireApproved(runtime, [
			{ name: "chen", codename: "老陈", role: "reviewer" },
			{ name: "yan", codename: "阿岩", role: "worker" },
		]);
		runtime.start();
		// 老陈已完成任务处于 idle；阿岩正在跑任务
		runtime.tracker.finish("chen", undefined, true);
		runtime.tracker.begin("yan", "t-yan-active");

		(runtime as unknown as { handleRackCrash(members: string[]): void }).handleRackCrash(["chen", "yan"]);

		expect(runtime.tracker.get("chen")?.state).toBe("idle");
		expect(runtime.tracker.get("chen")?.note).toBeUndefined();
		expect(getStatus(paths, "chen")?.state).toBe("idle");

		expect(runtime.tracker.get("yan")?.state).toBe("dead");
		expect(getStatus(paths, "yan")?.state).toBe("dead");
		expect(vizSummaries.some((s) => s.includes("阿岩") && !s.includes("老陈"))).toBe(true);
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("resumeWork 与 resumeTasks：将无在途工单的崩溃遗留 interrupted 成员复位为 idle 并清空中断文案，保留仍有在途活的成员", async () => {
	const { dir, paths } = freshProject("resume-clears-idle-interrupted");
	const rt1 = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	try {
		await hireApproved(rt1, [
			{ name: "chen", codename: "老陈", role: "reviewer" },
			{ name: "lu", codename: "小陆", role: "worker" },
			{ name: "yan", codename: "阿岩", role: "worker" },
		]);
	} finally {
		rt1.stop();
	}

	const now = Date.now();
	// 伪造崩溃重启前的遗留状态：
	// - 老陈：无任何工单，状态为 interrupted
	// - 小陆：仅有一条已交卷 pending_review 工单（不算在途），状态为 interrupted
	// - 阿岩：有一条 active 在途工单（未绑定 sessionId），状态为 interrupted
	setStatus(paths, { name: "chen", state: "interrupted", lastEventAt: now - 60_000, note: "上一轮中断（进程重启，无法对账）" });
	setStatus(paths, { name: "lu", state: "interrupted", lastEventAt: now - 60_000, note: "上一轮中断（进程重启，无法对账）" });
	setStatus(paths, { name: "yan", state: "interrupted", taskId: "t-yan-run", lastEventAt: now - 60_000, note: "上一轮中断（进程重启，无法对账）" });

	writeTaskLedger(
		paths,
		new Map([
			[
				"t-lu-pr",
				{
					taskId: "t-lu-pr",
					target: "lu",
					assigner: "boss",
					assignerLabel: "boss",
					text: "已交卷待验收",
					state: "pending_review",
					reportedDone: true,
					generation: 1,
					createdAt: now - 120_000,
					reportPath: `${paths.reports}/t-lu-pr.md`,
				},
			],
			[
				"t-yan-run",
				{
					taskId: "t-yan-run",
					target: "yan",
					assigner: "boss",
					assignerLabel: "boss",
					text: "仍在途工单",
					state: "active",
					generation: 1,
					createdAt: now - 120_000,
					reportPath: `${paths.reports}/t-yan-run.md`,
				},
			],
		]),
	);

	const rt2 = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	try {
		rt2.start();
		// 1) 无暂停任务早退路径的 resumeWork：老陈与小陆（无在途工单）应复位为 idle 且清空旧中断文案；阿岩仍有 active 工单保持 interrupted
		const res = await rt2.resumeWork();
		expect(res.ok).toBe(true);
		expect(res.message).toContain("reset 2 leftover interrupted member(s) with no in-flight task back to idle");

		expect(rt2.tracker.get("chen")?.state).toBe("idle");
		expect(rt2.tracker.get("chen")?.note).toBeUndefined();
		expect(getStatus(paths, "chen")?.state).toBe("idle");
		expect(getStatus(paths, "chen")?.note).toBeUndefined();

		expect(rt2.tracker.get("lu")?.state).toBe("idle");
		expect(rt2.tracker.get("lu")?.note).toBeUndefined();

		expect(rt2.tracker.get("yan")?.state).toBe("interrupted");
		expect(rt2.tracker.get("yan")?.note).toBe("上一轮中断（进程重启，无法对账）");

		// 2) resumeTasks 自动恢复路径：若老陈再次落成无任务遗留 interrupted，调用 resumeTasks 也应复位为 idle
		setStatus(paths, { name: "chen", state: "interrupted", lastEventAt: now, note: "上一轮中断（进程重启，无法对账）" });
		rt2.tracker.drop("chen");
		rt2.tracker.hydrate();
		expect(rt2.tracker.get("chen")?.state).toBe("interrupted");
		rt2.resumeTasks([]);
		expect(rt2.tracker.get("chen")?.state).toBe("idle");
		expect(rt2.tracker.get("chen")?.note).toBeUndefined();
	} finally {
		rt2.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});
