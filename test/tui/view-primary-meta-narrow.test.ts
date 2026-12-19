import { expect, it } from "vitest";
import { Canvas } from "../../src/tui/view/canvas.js";
import { drawPrimaryWithMeta } from "../../src/tui/view/render.js";

it("view/render: drawPrimaryWithMeta caps a tiny primary budget to avail so it never overwrites maxX or cells to its right", () => {
	const width = 12;
	const x = 4;
	for (const avail of [1, 2, 3]) {
		const maxX = x + avail;
		const canvas = new Canvas(width, 1);
		canvas.setCell(x - 1, 0, "|");
		for (let col = maxX; col < width; col += 1) canvas.setCell(col, 0, "#");
		drawPrimaryWithMeta(canvas, x, 0, maxX, "Long primary title", {}, "(meta)", {}, false);
		expect(canvas.getChar(x - 1, 0), `avail=${avail}: left separator stays intact`).toBe("|");
		expect(canvas.getChar(x, 0) !== " ", `avail=${avail}: the primary text still renders within its budget`).toBeTruthy();
		for (let col = maxX; col < width; col += 1) {
			expect(canvas.getChar(col, 0), `avail=${avail}: cell ${col} at/right of maxX must not be overwritten`).toBe("#");
		}
	}
});
