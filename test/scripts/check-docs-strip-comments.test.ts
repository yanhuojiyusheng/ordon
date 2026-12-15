import { describe, expect, it } from "vitest";
import { blankCommentsAndStrings, stripComments } from "../../scripts/check-docs-lib.mjs";

describe("stripComments literal handling", () => {
	it("keeps // and /* inside single/double-quoted strings instead of treating them as comments", () => {
		const fixture = [
			'const url = "https://example.invalid/a /* still string */";',
			"const pair = 'x // y /* z */';",
			'const real = 1; // trailing comment',
			"/* block comment */",
		].join("\n");
		expect(stripComments(fixture)).toBe(
			[
				'const url = "https://example.invalid/a /* still string */";',
				"const pair = 'x // y /* z */';",
				"const real = 1;                    ",
				"                   ",
			].join("\n"),
		);
	});

	it("keeps // and /* inside template bodies while still stripping comments inside ${...} interpolations", () => {
		const fixture = [
			"const tpl = `a // not a comment",
			"/* also text */ ${value /* real comment */}",
			"tail /* text */`;",
			"// real line comment",
		].join("\n");
		expect(stripComments(fixture)).toBe(
			[
				"const tpl = `a // not a comment",
				"/* also text */ ${value                   }",
				"tail /* text */`;",
				"                    ",
			].join("\n"),
		);
	});

	it("handles escaped quotes and nested templates without mis-reading comment openers", () => {
		const fixture = [
			'const a = "escaped \\" // still string";',
			"const b = `outer ${`inner // text` /* c */} end`;",
		].join("\n");
		expect(stripComments(fixture)).toBe(
			[
				'const a = "escaped \\" // still string";',
				"const b = `outer ${`inner // text`        } end`;",
			].join("\n"),
		);
	});

	it("preserves literals and template interpolations byte-for-byte when there are no comments", () => {
		const fixture = [
			'const url = "https://example.invalid/a b";',
			"const pair = 'x // y';",
			"const tpl = `head ${value} tail ${`inner ${other}`}`;",
			"const escaped = `back\\`tick ${pair} /* text */`;",
		].join("\n");
		expect(stripComments(fixture)).toBe(fixture);
	});

	it("preserves the existing maskStrings mode: bodies blanked, interpolation code scanned, delimiters kept", () => {
		const fixture = 'const a = "https://x /* y */"; const b = `head ${code /* c */} tail`;\n// gone';
		expect(blankCommentsAndStrings(fixture)).toBe(
			'const a = "                 "; const b = `       code              `;\n       ',
		);
	});
});
