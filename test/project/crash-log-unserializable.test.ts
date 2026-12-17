import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { logRuntimeWarning } from "../../src/extension/steward.js";
import { appendCrashLog, formatErrorDetail } from "../../src/project/crash-log.js";

function crashProbeFunction(): string {
	return "probe";
}

const toJsonUndefined = {
	toJSON: () => undefined,
	toString: () => "tojson-undefined-sentinel",
};

it("crash-log: formatErrorDetail always returns a string for Symbol/function/undefined/toJSON-undefined values", () => {
	expect(formatErrorDetail(new Error("boom"))).toContain("Error: boom");
	expect(formatErrorDetail({ code: "E_FAIL", retry: false })).toBe('{"code":"E_FAIL","retry":false}');
	expect(formatErrorDetail("  plain  ")).toBe("plain");

	const symbolDetail = formatErrorDetail(Symbol("symbol-boom"));
	expect(typeof symbolDetail).toBe("string");
	expect(symbolDetail).toContain("Symbol(symbol-boom)");

	const functionDetail = formatErrorDetail(crashProbeFunction);
	expect(typeof functionDetail).toBe("string");
	expect(functionDetail).toContain("crashProbeFunction");

	const undefinedDetail = formatErrorDetail(undefined);
	expect(typeof undefinedDetail).toBe("string");
	expect(undefinedDetail).toBe("undefined");

	const toJsonDetail = formatErrorDetail(toJsonUndefined);
	expect(typeof toJsonDetail).toBe("string");
	expect(toJsonDetail).toBe("tojson-undefined-sentinel");

	const bigintDetail = formatErrorDetail(BigInt(10));
	expect(typeof bigintDetail).toBe("string");
	expect(bigintDetail).toBe("10");
});

it("crash-log: appendCrashLog and logRuntimeWarning keep entries for Symbol/function/toJSON-undefined errors", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-crashlog-unserializable-"));
	try {
		const cases: { label: string; error: unknown; expected: string }[] = [
			{ label: "symbol", error: Symbol("symbol-boom"), expected: "Symbol(symbol-boom)" },
			{ label: "function", error: crashProbeFunction, expected: "crashProbeFunction" },
			{ label: "tojson", error: toJsonUndefined, expected: "tojson-undefined-sentinel" },
		];
		for (const item of cases) {
			const crashFile = join(dir, `append-${item.label}.log`);
			const written = appendCrashLog(
				{ source: "runtime", summary: `append ${item.label}`, error: item.error },
				{ path: crashFile },
			);
			expect(written, `appendCrashLog must keep the ${item.label} entry`).toBe(crashFile);
			const crashContent = readFileSync(crashFile, "utf8");
			expect(crashContent).toContain(`append ${item.label}`);
			expect(crashContent).toContain(item.expected);

			const warningFile = join(dir, `warning-${item.label}.log`);
			const warningWritten = logRuntimeWarning(
				{ projectRoot: dir, teamName: "demo" },
				`warning ${item.label}`,
				{ error: item.error, path: warningFile },
			);
			expect(warningWritten, `logRuntimeWarning must keep the ${item.label} entry`).toBe(warningFile);
			const warningContent = readFileSync(warningFile, "utf8");
			expect(warningContent).toContain(`warning ${item.label}`);
			expect(warningContent).toContain(item.expected);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
