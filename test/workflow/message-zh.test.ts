import { expect, it } from "vitest";
import { stripMessageZh, stripMessageZhList } from "../../src/workflow/message-zh.ts";

it("stripMessageZh: strips only the Chinese original, keeping the English receipt and the other fields intact", () => {
	const receipt = { ok: true, message: "Moved 2 members to Team A.", messageZh: "已把 2 名成员调到 A 组。", moved: 2 };
	const stripped = stripMessageZh(receipt);
	expect("messageZh" in stripped, `no messageZh may remain after stripping: ${JSON.stringify(stripped)}`).toBe(false);
	expect(JSON.stringify(stripped).includes("messageZh"), "the serialized form must not contain messageZh").toBe(false);
	expect(stripped.message, "the English receipt must be kept verbatim").toBe(receipt.message);
	expect(stripped.ok, "ok must not be dropped").toBe(true);
	expect(stripped.moved, "the other fields must not be dropped").toBe(2);
	expect("messageZh" in receipt, "stripping must shallow-copy and never mutate the original object").toBe(true);
});

it("stripMessageZhList: strips each item of a batch result", () => {
	const items = [
		{ taskId: "t-1", message: "dropped", messageZh: "已丢弃" },
		{ taskId: "t-2", message: "dropped", messageZh: "已丢弃" },
	];
	const stripped = stripMessageZhList(items);
	expect(stripped.length).toBe(2);
	expect(stripped.some((item) => JSON.stringify(item).includes("messageZh")), `a list item still carries messageZh: ${JSON.stringify(stripped)}`).toBe(false);
	expect(stripped.map((item) => item.taskId).join(","), "list order and fields must not change").toBe("t-1,t-2");
});
