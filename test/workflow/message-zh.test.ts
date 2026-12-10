import { expect, it } from "vitest";
import { stripMessageZh, stripMessageZhList } from "../../src/workflow/message-zh.ts";

it("stripMessageZh：只剥中文原文，英文回执与其余字段原样保留", () => {
	const receipt = { ok: true, message: "Moved 2 members to Team A.", messageZh: "已把 2 名成员调到 A 组。", moved: 2 };
	const stripped = stripMessageZh(receipt);
	expect("messageZh" in stripped, `剥离后不得残留 messageZh：${JSON.stringify(stripped)}`).toBe(false);
	expect(JSON.stringify(stripped).includes("messageZh"), "序列化后不得出现 messageZh 字样").toBe(false);
	expect(stripped.message, "英文回执必须逐字保留").toBe(receipt.message);
	expect(stripped.ok, "ok 不得被吃").toBe(true);
	expect(stripped.moved, "其余字段不得被吃").toBe(2);
	expect("messageZh" in receipt, "剥离必须浅拷贝，不得改原对象").toBe(true);
});

it("stripMessageZhList：批量结果逐项剥离", () => {
	const items = [
		{ taskId: "t-1", message: "dropped", messageZh: "已丢弃" },
		{ taskId: "t-2", message: "dropped", messageZh: "已丢弃" },
	];
	const stripped = stripMessageZhList(items);
	expect(stripped.length).toBe(2);
	expect(stripped.some((item) => JSON.stringify(item).includes("messageZh")), `列表项残留 messageZh：${JSON.stringify(stripped)}`).toBe(false);
	expect(stripped.map((item) => item.taskId).join(","), "列表顺序与字段不得变").toBe("t-1,t-2");
});
