import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { readTaskDeliverableFile } from "../../src/tui/view/index.js";
import { freshProject } from "../helpers/fixture.js";

const MAX_BYTES = 64 * 1024;
const MARKER = "… [truncated for display]";
const HEADER = "# Deliverable: t-1 (v1)\n\n";

function writeDeliverable(body: string): { dir: string; filePath: string } {
	const { dir, paths } = freshProject("deliverable-truncation");
	const delDir = join(paths.members, "w1", "deliverables");
	mkdirSync(delDir, { recursive: true });
	const filePath = join(delDir, "t-1.v1.md");
	writeFileSync(filePath, body, "utf8");
	return { dir, filePath };
}

function bodyBytes(lines: string[]): number {
	const withoutMarker = lines.filter((line) => line !== MARKER).join("\n");
	return Buffer.byteLength(withoutMarker, "utf8");
}

it("deliverable read truncates multibyte UTF-8 by byte limit and never emits a pseudo-truncation marker", () => {
	// 40_000 two-byte characters = 80_000 bytes, but only ~40_026 UTF-16 code units (< 65_536):
	// the byte cap must still cut the body instead of keeping it whole with a pseudo marker.
	const { dir, filePath } = writeDeliverable(`${HEADER}${"é".repeat(40_000)}\nEND_MARKER`);
	const view = readTaskDeliverableFile({ taskId: "t-1", deliverablePath: filePath, deliverableVersion: 1 }, dir);
	expect(view).toBeDefined();
	const lines = view?.lines ?? [];
	const joined = lines.join("\n");
	expect(joined, "content past the byte cap must be dropped").not.toContain("END_MARKER");
	expect(joined, "truncation must not corrupt a multibyte character").not.toContain("\uFFFD");
	expect(lines.filter((line) => line === MARKER).length, "exactly one truncation marker").toBe(1);
	expect(lines[lines.length - 1], "the truncation marker is the final line").toBe(MARKER);
	expect(bodyBytes(lines), "the retained body must stay within the byte cap").toBeLessThanOrEqual(MAX_BYTES);
	expect(joined.length, "the whole 40k-character body must not be kept").toBeLessThan(40_000);
	expect(joined.match(/é/g)?.length ?? 0, "most of the multibyte body is retained").toBeGreaterThan(20_000);
});

it("deliverable read cuts cleanly when the byte cap lands mid-character", () => {
	const headerBytes = Buffer.byteLength(HEADER, "utf8");
	// Three-byte characters: 65_536 - 26 is not a multiple of 3, so the cap lands inside a character.
	const filler = "€".repeat(Math.ceil((MAX_BYTES - headerBytes) / 3) + 10);
	const { dir, filePath } = writeDeliverable(`${HEADER}${filler}\nEND_MARKER`);
	const view = readTaskDeliverableFile({ taskId: "t-1", deliverablePath: filePath, deliverableVersion: 1 }, dir);
	const lines = view?.lines ?? [];
	const joined = lines.join("\n");
	expect(joined).not.toContain("END_MARKER");
	expect(joined, "no replacement character at a split UTF-8 boundary").not.toContain("\uFFFD");
	expect(lines.filter((line) => line === MARKER).length).toBe(1);
	expect(bodyBytes(lines)).toBeLessThanOrEqual(MAX_BYTES);
});

it("deliverable read keeps a file at the byte limit intact without any truncation marker", () => {
	const tail = "\nEND_OK";
	const filler = "a".repeat(MAX_BYTES - HEADER.length - tail.length);
	const { dir, filePath } = writeDeliverable(`${HEADER}${filler}${tail}`);
	expect(Buffer.byteLength(`${HEADER}${filler}${tail}`, "utf8")).toBe(MAX_BYTES);
	const view = readTaskDeliverableFile({ taskId: "t-1", deliverablePath: filePath, deliverableVersion: 1 }, dir);
	const joined = view?.lines.join("\n") ?? "";
	expect(joined).toContain("END_OK");
	expect(view?.lines.some((line) => line === MARKER), "an at-limit file is not truncated").toBe(false);
});

it("deliverable read keeps small multibyte content intact", () => {
	const { dir, filePath } = writeDeliverable(`${HEADER}${"é".repeat(1000)}\nTAIL_OK`);
	const view = readTaskDeliverableFile({ taskId: "t-1", deliverablePath: filePath, deliverableVersion: 1 }, dir);
	const joined = view?.lines.join("\n") ?? "";
	expect(joined).toContain("TAIL_OK");
	expect(joined).toContain("é".repeat(1000));
	expect(view?.lines.some((line) => line === MARKER)).toBe(false);
});

it("deliverable read truncates oversized ASCII content once", () => {
	const { dir, filePath } = writeDeliverable(`${HEADER}${"a".repeat(70_000)}\nEND_MARKER`);
	const view = readTaskDeliverableFile({ taskId: "t-1", deliverablePath: filePath, deliverableVersion: 1 }, dir);
	const lines = view?.lines ?? [];
	const joined = lines.join("\n");
	expect(joined).not.toContain("END_MARKER");
	expect(lines.filter((line) => line === MARKER).length).toBe(1);
	expect(bodyBytes(lines)).toBeLessThanOrEqual(MAX_BYTES);
});
