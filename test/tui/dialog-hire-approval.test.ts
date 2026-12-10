/**
 * 雇佣审批弹窗的语言口径：默认 `en`（与 `DEFAULT_CONFIG.language` 一致），
 * 显式传 `"zh"` 时与迁移前逐字一致。
 *
 * 唯一生产调用点（`src/extension/steward.ts`）尚未把 `config.language` 接进来，
 * 所以这里的「不传第 4 参」正是线上未配置语言时的真实输出，必须整体英文。
 */
import { expect, it } from "vitest";
import type { HireRequest } from "../../src/team/approval.js";
import { hireApprovalDialog } from "../../src/tui/dialog.js";

const request = (): HireRequest => ({
	id: "req-7",
	kind: "hire",
	status: "pending",
	requestedAt: 1,
	reason: "single batch exceeds 30% of team size",
	first: false,
	members: [
		{ name: "w1", codename: "阿岩", role: "worker", department: "核心组" },
		{ name: "w2", role: "manager", department: "体验", parentDepartment: "核心组", cloneFrom: "w1" },
		{ name: "w3", role: "reviewer", department: "" },
	],
});

/** 假宿主界面：记下标题与按钮，返回指定选项（不传就不选＝Esc 暂缓）。 */
const fakeCtx = (pick?: string) => {
	const seen: { title: string; options: string[] } = { title: "", options: [] };
	const ctx = {
		hasUI: true,
		ui: {
			select: async (title: string, options: string[]) => {
				seen.title = title;
				seen.options = options;
				return pick;
			},
		},
	} as unknown as Parameters<typeof hireApprovalDialog>[0];
	return { ctx, seen };
};

it("审批弹窗：不传语言时全程英文（含默认 en 的线上路径）", async () => {
	const { ctx, seen } = fakeCtx();
	const decision = await hireApprovalDialog(ctx, request(), new AbortController().signal);
	expect(decision, "Esc 暂缓应返回 undefined").toBe(undefined);
	const lines = seen.title.split("\n");
	expect(lines[0], `标题应为英文：${seen.title}`).toBe("Hire approval · req-7");
	expect(lines[1], "审批理由原文照旧透传").toBe("single batch exceeds 30% of team size");
	expect(lines[2], `成员行（ascii 括号 + 英文部门）：${lines[2]}`).toBe("阿岩 (w1) · worker · Member of \"核心组\"");
	expect(lines[3], `嵌套部门 + 克隆来源：${lines[3]}`).toBe("w2 (w2) · manager · 核心组/Member of \"体验\" · cloned from w1");
	expect(lines[4], `空部门写 Boss direct，不能留空：${lines[4]}`).toBe("w3 (w3) · reviewer · Boss direct");
	expect(lines[5], `暂缓提示：${lines[5]}`).toBe("Esc to defer · reopen with /steward status");
	expect(seen.options, `按钮也应英文：${JSON.stringify(seen.options)}`).toEqual(["Approve hire", "Refuse hire"]);
});

it("审批弹窗：显式 zh 与迁移前逐字一致", async () => {
	const { ctx, seen } = fakeCtx("同意雇佣");
	const decision = await hireApprovalDialog(ctx, request(), new AbortController().signal, "zh");
	expect(decision, "点同意应返回 true").toBe(true);
	const lines = seen.title.split("\n");
	expect(lines[0], `标题：${seen.title}`).toBe("雇佣审批 · req-7");
	expect(lines[2], `成员行（全角括号 + 中文部门）：${lines[2]}`).toBe("阿岩（w1） · worker · 「核心组」部门");
	expect(lines[3], `嵌套部门 + 克隆来源：${lines[3]}`).toBe("w2（w2） · manager · 核心组/「体验」部门 · 克隆自 w1");
	expect(lines[4], `空部门写 boss 直属：${lines[4]}`).toBe("w3（w3） · reviewer · boss 直属");
	expect(lines[5], `暂缓提示：${lines[5]}`).toBe("Esc 暂缓 · /steward status 可重新打开");
	expect(seen.options, `按钮：${JSON.stringify(seen.options)}`).toEqual(["同意雇佣", "拒绝雇佣"]);
});
