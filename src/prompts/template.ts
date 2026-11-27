import { readFileSync } from "node:fs";

export function readPromptTemplate(path: string): string {
	return readFileSync(new URL(path, import.meta.url), "utf8").replace(/\r\n/g, "\n").trimEnd();
}
