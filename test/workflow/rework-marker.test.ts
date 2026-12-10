import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { REWORK_SECTION_MARKER } from "../../src/workflow/brief.ts";

// 复审 P2②：返工段标记此前是散落的中文字面量（`[最新返工要求]`），现在抽成常量。
// 这条锁住「值只允许英文一套」+「两处消费点都用常量拼」，防止有人改回字面量或分叉出第二个写法。
// 纯注释里提到旧标记名不算违规（Phase 8 才清注释），所以负断言只看代码行。
function codeLines(source: string): string[] {
	return source.split("\n").filter((line) => {
		const trimmed = line.trim();
		return !trimmed.startsWith("//") && !trimmed.startsWith("*") && !trimmed.startsWith("/**");
	});
}

it("返工段标记只有英文一套：常量为 LATEST REWORK，两处消费点都用常量拼", () => {
	expect(REWORK_SECTION_MARKER, `返工段标记必须仍是英文常量：${REWORK_SECTION_MARKER}`).toBe("LATEST REWORK");
	for (const rel of ["../../src/workflow/runtime-tasks.ts", "../../src/workflow/inject.ts"]) {
		const source = readFileSync(new URL(rel, import.meta.url), "utf8");
		expect(source.includes("[${REWORK_SECTION_MARKER}]"), `${rel} 必须用常量拼标记，不得写死字面量`).toBe(true);
		const offenders = codeLines(source).filter((line) => line.includes("[最新返工要求]"));
		expect(offenders.length, `${rel} 代码行不得再出现中文标记字面量：${offenders.join(" / ")}`).toBe(0);
	}
});
