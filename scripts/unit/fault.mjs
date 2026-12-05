import { assert, check, load, statusModule } from "./lib/context.mjs";

const { errorScreenLines, summarizeTuiError } = await load("tui/fault.js");
const { clipDisplay, displayWidth } = statusModule;

/** 造一个带多行堆栈的 Error，模拟真实读取失败的 `error.stack`。 */
const stackedError = () => {
	const err = new Error("loadHandover failed: /repo/.pi/steward/teams/1205/handover.json 解析失败");
	err.stack = [
		`${err.name}: ${err.message}`,
		"    at loadHandover (/repo/src/team/handover.ts:42:11)",
		"    at StewardViewComponent.render (/repo/src/tui/view/view.ts:298:9)",
		"    at Timeout._onTimeout (/repo/node_modules/@earendil-works/pi-tui/dist/index.js:1:1)",
	].join("\n");
	return err;
};

await check("fault：多行堆栈只留首行 message，不带 at 帧", () => {
	const text = summarizeTuiError(stackedError());
	assert(text === `Error: ${stackedError().message}`, `应为 name: message 单行，实际 ${text}`);
	assert(!/\n/.test(text) && !text.includes("at loadHandover"), `堆栈不得混进摘要：${text}`);
	// 保留原始 message（含绝对路径）供排障，不做脱敏。
	assert(text.includes("/repo/.pi/steward/teams/1205/handover.json"), `应保留原始 message：${text}`);
	// 摘要本身必须是可直接写进单元格的安全文本。
	assert(!text.includes("\u001b") && !text.includes("\t"), `摘要不得含控制字符：${text}`);
});

await check("fault：纯字符串取原串，多行字符串同样只留首行", () => {
	assert(summarizeTuiError("磁盘已满") === "磁盘已满", "纯字符串应原样返回");
	const multi = "readState failed\n    at readState (/repo/src/team/state.ts:12:5)\n    at /repo/src/tui/view/view.ts:1:1";
	assert(summarizeTuiError(multi) === "readState failed", `纯字符串也应只留首行：${summarizeTuiError(multi)}`);
});

await check("fault：undefined / null / 对象与非空字符串不走 JSON.stringify，出固定兜底文案", () => {
	for (const value of [undefined, null, {}, { code: "EACCES" }, 42, true, Symbol("boom"), () => {}]) {
		const text = summarizeTuiError(value);
		assert(text === "未知错误", `${String(value)} 应落到固定兜底文案，实际 ${text}`);
	}
	// 空字符串 / 只有堆栈帧的字符串同样走兜底，不能返回空串（否则错误屏只剩标题）。
	assert(summarizeTuiError("") === "未知错误", "空字符串应落到兜底文案");
	assert(summarizeTuiError("   \n\t  ") === "未知错误", "纯空白应落到兜底文案");
	assert(summarizeTuiError(new Error("")) === "Error:", "Error 保留 name: message 形态");
});

await check("fault：超宽 message 用宽感知裁剪并带省略号，落在给定列宽内", () => {
	const long = `读取失败：${"x".repeat(400)}`;
	const clipped = summarizeTuiError(long, 40);
	assert(clipped.endsWith("…"), `超宽摘要应以省略号结尾：${clipped.slice(-8)}`);
	assert(displayWidth(clipped) <= 40, `裁剪后不得超过 40 列，实际 ${displayWidth(clipped)}`);
	assert(clipDisplay(long, 40) === clipped, "应与 clipDisplay 结果一致（复用既有宽感知裁剪）");
	// 窄终端下不补 ANSI reset 之类的转义，保证可直接写单元格。
	assert(!clipped.includes("\u001b"), "裁剪结果不得含 ANSI 序列");
	// 未超宽时原样保留，不无脑加省略号。
	assert(summarizeTuiError("boom", 40) === "boom", "未超宽不应被裁剪");
	// 宽字符（CJK）也要按显示列裁，不能按码点裁。
	const cjk = "错".repeat(60);
	const cjkClipped = summarizeTuiError(cjk, 20);
	assert(displayWidth(cjkClipped) <= 20 && cjkClipped.endsWith("…"), `宽字符裁剪应按显示列：${displayWidth(cjkClipped)}`);
});

await check("fault：错误屏按终端尺寸铺满，标题/原因居中且不越界", () => {
	const lines = errorScreenLines(80, 24, "steward 视图读取团队数据失败 · 按 Esc 关闭", "原因: boom");
	assert(lines.length === 24, `行数应等于终端高度，实际 ${lines.length}`);
	assert(lines.every((line) => displayWidth(line) <= 80), "每行不得超过终端宽度");
	const text = lines.join("\n");
	assert(text.includes("steward 视图读取团队数据失败") && text.includes("原因: boom"), "标题与原因都应可见");
	// 退化输入不抛：0/负宽高、超宽标题、带控制字符的原因。
	const degenerate = errorScreenLines(0, 0, "标题", "原\t因\u0007");
	assert(degenerate.length === 1, "宽高为 0 时至少保留 1 行");
	const wide = errorScreenLines(10, 3, "很长的标题很长的标题很长的标题", undefined);
	assert(wide.length === 3 && wide.every((line) => displayWidth(line) <= 10), "超宽标题应被裁到列宽内");
	assert(wide.some((line) => line.includes("…")), "超宽标题应带省略号");
});
