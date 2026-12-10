import { describe, expect, it } from "vitest";
import { errorScreenLines, summarizeTuiError } from "../../src/tui/fault.ts";
import { clipDisplay, displayWidth } from "../../src/workflow/status.ts";

/** Build an Error with a multi-line stack, mimicking a real read failure's `error.stack`. */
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

/**
 * Language contract: `summarizeTuiError`'s `lang` parameter defaults to `zh`, only for compatibility with call sites
 * that have not migrated yet (`view/**` and `cost/**` will pass `config.language` explicitly in their own batches);
 * tests always pass a language explicitly, so a change to the default cannot turn assertions falsely green.
 */
const inZh = (error: unknown, maxCols = 200) => summarizeTuiError(error, maxCols, "zh");
const inEn = (error: unknown, maxCols = 200) => summarizeTuiError(error, maxCols, "en");

describe("fault：错误摘要与错误屏", () => {
	it("fault：不传 lang 时默认英文（未配置语言的线上路径）", () => {
		// The default must match `DEFAULT_CONFIG.language`: when the language is `undefined`, the fixed fallback copy is English.
		expect(summarizeTuiError(undefined), "默认应出英文兜底").toBe("unknown error");
		expect(summarizeTuiError({ code: "EACCES" }), "对象同样走英文兜底").toBe("unknown error");
	});

	it("fault：多行堆栈只留首行 message，不带 at 帧", () => {
		const text = inZh(stackedError());
		expect(text, `应为 name: message 单行，实际 ${text}`).toBe(`Error: ${stackedError().message}`);
		expect(!/\n/.test(text) && !text.includes("at loadHandover"), `堆栈不得混进摘要：${text}`).toBeTruthy();
		// Keep the original message (including absolute paths) for troubleshooting; no redaction here.
		expect(text.includes("/repo/.pi/steward/teams/1205/handover.json"), `应保留原始 message：${text}`).toBeTruthy();
		// The summary itself must be text that is safe to write straight into a cell.
		expect(!text.includes("\u001b") && !text.includes("\t"), `摘要不得含控制字符：${text}`).toBeTruthy();
	});

	it("fault：纯字符串取原串，多行字符串同样只留首行", () => {
		expect(inZh("磁盘已满"), "纯字符串应原样返回").toBe("磁盘已满");
		const multi = "readState failed\n    at readState (/repo/src/team/state.ts:12:5)\n    at /repo/src/tui/view/view.ts:1:1";
		expect(inZh(multi), `纯字符串也应只留首行：${inZh(multi)}`).toBe("readState failed");
	});

	it("fault：undefined / null / 对象与非空字符串不走 JSON.stringify，出固定兜底文案", () => {
		for (const value of [undefined, null, {}, { code: "EACCES" }, 42, true, Symbol("boom"), () => {}]) {
			const text = inZh(value);
			expect(text, `${String(value)} 应落到固定兜底文案，实际 ${text}`).toBe("未知错误");
		}
		// An empty string, or a string of stack frames only, goes through the same fallback — never return an empty string (the error screen would be left with just the title).
		expect(inZh(""), "空字符串应落到兜底文案").toBe("未知错误");
		expect(inZh("   \n\t  "), "纯空白应落到兜底文案").toBe("未知错误");
		expect(inZh(new Error("")), "Error 保留 name: message 形态").toBe("Error:");
	});

	it("fault：en 下兜底文案走英文，message 原文不翻译", () => {
		for (const value of [undefined, null, {}, 42]) {
			const text = inEn(value);
			expect(text, `${String(value)} 的英文兜底文案，实际 ${text}`).toBe("unknown error");
		}
		expect(inEn(""), "空字符串同样走英文兜底").toBe("unknown error");
		// The message is the user's own data (paths and Chinese errors included): pick copy, never translate it.
		expect(inEn("磁盘已满"), "message 原样透传").toBe("磁盘已满");
		expect(inEn(new Error("")), "Error 形态与语言无关").toBe("Error:");
	});

	it("fault：超宽 message 用宽感知裁剪并带省略号，落在给定列宽内", () => {
		const long = `读取失败：${"x".repeat(400)}`;
		const clipped = inZh(long, 40);
		expect(clipped.endsWith("…"), `超宽摘要应以省略号结尾：${clipped.slice(-8)}`).toBe(true);
		expect(displayWidth(clipped), `裁剪后不得超过 40 列，实际 ${displayWidth(clipped)}`).toBeLessThanOrEqual(40);
		expect(clipDisplay(long, 40), "应与 clipDisplay 结果一致（复用既有宽感知裁剪）").toBe(clipped);
		// Do not append escapes such as an ANSI reset on narrow terminals, so the text stays safe to write into a cell.
		expect(clipped.includes("\u001b"), "裁剪结果不得含 ANSI 序列").toBe(false);
		// When it does not overflow, keep it as-is instead of blindly appending an ellipsis.
		expect(inZh("boom", 40), "未超宽不应被裁剪").toBe("boom");
		// Wide characters (CJK) must be clipped by display column too, not by code point.
		const cjk = "错".repeat(60);
		const cjkClipped = inZh(cjk, 20);
		expect(displayWidth(cjkClipped) <= 20 && cjkClipped.endsWith("…"), `宽字符裁剪应按显示列：${displayWidth(cjkClipped)}`).toBe(true);
	});

	it("fault：错误屏按终端尺寸铺满，标题/原因居中且不越界", () => {
		const lines = errorScreenLines(80, 24, "steward 视图读取团队数据失败 · 按 Esc 关闭", "原因: boom");
		expect(lines.length, `行数应等于终端高度，实际 ${lines.length}`).toBe(24);
		expect(lines.every((line) => displayWidth(line) <= 80), "每行不得超过终端宽度").toBe(true);
		const text = lines.join("\n");
		expect(text.includes("steward 视图读取团队数据失败") && text.includes("原因: boom"), "标题与原因都应可见").toBe(true);
		// Degenerate input must not throw: 0/negative width and height, an over-wide title, a reason containing control characters.
		const degenerate = errorScreenLines(0, 0, "标题", "原\t因\u0007");
		expect(degenerate.length, "宽高为 0 时至少保留 1 行").toBe(1);
		const wide = errorScreenLines(10, 3, "很长的标题很长的标题很长的标题", undefined);
		expect(wide.length === 3 && wide.every((line) => displayWidth(line) <= 10), "超宽标题应被裁到列宽内").toBe(true);
		expect(wide.some((line) => line.includes("…")), "超宽标题应带省略号").toBe(true);
	});
});
