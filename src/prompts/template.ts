import { readFileSync } from "node:fs";
import { DEFAULT_CONFIG } from "../team/types.js";

export function readPromptTemplate(path: string): string {
	return readFileSync(new URL(path, import.meta.url), "utf8").replace(/\r\n/g, "\n").trimEnd();
}

const ORG_AXIOMS_TEMPLATE = readPromptTemplate("./org-axioms.md");
const WF_CONTROLS_TEMPLATE = readPromptTemplate("./wf-controls.md");

/**
 * Statically compose an orchestration role prompt (`boss.md` or `manager.md`) by expanding the shared
 * `{{orgAxioms}}` and `{{wfControls}}` SSOT partials at module load time (prefix-cache safe, zero drift).
 */
export function composeOrgPrompt(
	path: string,
	vars: { goalScope: "root" | "parent"; singleShortcutScope: string },
): string {
	const orgAxioms = ORG_AXIOMS_TEMPLATE.replaceAll("{{goalScope}}", () => vars.goalScope);
	const wfControls = WF_CONTROLS_TEMPLATE.replaceAll("{{singleShortcutScope}}", () => vars.singleShortcutScope);
	return readPromptTemplate(path)
		.replaceAll("{{orgAxioms}}", () => orgAxioms)
		.replaceAll("{{wfControls}}", () => wfControls);
}

/**
 * Substitute the configurable direct-report span threshold into `org-axioms.md` (which keeps the span rule on
 * its own bullet so disabling it with `<= 0` removes only that rule while preserving every other org axiom).
 */
export function applyDirectSpanThreshold(text: string, threshold = DEFAULT_CONFIG.directSpanRemindThreshold): string {
	const span = Math.floor(threshold);
	if (span <= 0) return text.replace(/^- \*\*Before hiring or dispatching\*\*:[^\n]*\n?/m, "");
	return text.replace(/\d+\+ direct reports/, `${span}+ direct reports`);
}
