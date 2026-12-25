import {
	AWK_COMMAND_NAMES,
	decodeAwkEscapes,
	parseSedScript,
	resolveAwkLongOption,
} from "../../workflow/shell-lex.ts";
import { type ResolvedOptionTarget, matchLongOptionPrefix } from "./shell-scan.ts";

export { decodeAwkEscapes, parseSedScript };

/** Whether any sed command in the script executes shell text (`e` command or `s///e` flag). */
export function sedScriptRunsCommandText(script: string): boolean {
	return parseSedScript(script).runsShellCommand;
}

const SED_SHORT_OPTS_WITH_ARG = new Set(["e", "f", "l"]);

const PERL_SHORT_OPTS_WITH_ARG = new Set(["e", "E", "F", "I", "M", "m"]);

const SED_LONG_OPTS_WITH_ARG = new Set(["--expression", "--file", "--line-length"]);

/** Parse sed/perl options enough to detect in-place edits without misreading option arguments as flags. */
interface SedScriptSource {
	text: string;
	index: number;
	prefixLength: number;
}

export function parseSedPerlArgs(
	cmd: "sed" | "perl",
	rest: string[],
): {
	inPlace: boolean;
	operands: string[];
	operandIndices: number[];
	programProvided: boolean;
	programFromFile: boolean;
	scripts: SedScriptSource[];
} {
	let inPlace = false;
	let programProvided = false;
	let programFromFile = false;
	let endOpts = false;
	const operands: string[] = [];
	const operandIndices: number[] = [];
	const scripts: SedScriptSource[] = [];
	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i]!;
		if (endOpts) {
			operands.push(arg);
			operandIndices.push(i);
			continue;
		}
		if (arg === "--") {
			endOpts = true;
			continue;
		}
		if (arg.startsWith("--")) {
			const sedInPlace =
				arg === "--in-place" ||
				arg.startsWith("--in-place=") ||
				(cmd === "sed" && matchLongOptionPrefix(arg, "--in-place", 3).matched);
			if (sedInPlace) inPlace = true;
			if (cmd === "sed" && arg === "--expression") {
				programProvided = true;
				const script = rest[i + 1];
				if (script !== undefined) {
					scripts.push({ text: script, index: i + 1, prefixLength: 0 });
					i += 1;
				}
				continue;
			}
			if (cmd === "sed" && arg.startsWith("--expression=")) {
				programProvided = true;
				scripts.push({
					text: arg.slice("--expression=".length),
					index: i,
					prefixLength: "--expression=".length,
				});
				continue;
			}
			if (cmd === "sed" && (arg === "--file" || arg.startsWith("--file="))) {
				programProvided = true;
				programFromFile = true;
				if (arg === "--file" && i + 1 < rest.length) i += 1;
				continue;
			}
			if (
				!sedInPlace &&
				cmd === "sed" &&
				SED_LONG_OPTS_WITH_ARG.has(arg) &&
				i + 1 < rest.length
			)
				i += 1;
			continue;
		}
		if (!arg.startsWith("-") || arg === "-") {
			// GNU sed permutes options after the script, while Perl stops option parsing at the first operand.
			if (cmd === "perl") endOpts = true;
			operands.push(arg);
			operandIndices.push(i);
			continue;
		}
		for (let j = 1; j < arg.length; j++) {
			const opt = arg[j]!;
			if (opt === "i") {
				inPlace = true;
				// -i may carry an attached backup suffix (e.g. -i.bak or -pi.bak); the rest of the token is not options.
				break;
			}
			const takesArg =
				cmd === "sed"
					? SED_SHORT_OPTS_WITH_ARG.has(opt)
					: PERL_SHORT_OPTS_WITH_ARG.has(opt);
			if (takesArg) {
				if (opt === "e" || opt === "E" || (cmd === "sed" && opt === "f"))
					programProvided = true;
				if (cmd === "sed" && opt === "f") programFromFile = true;
				if (cmd === "sed" && opt === "e") {
					const attached = arg.slice(j + 1);
					if (attached) {
						scripts.push({ text: attached, index: i, prefixLength: j + 1 });
					} else if (i + 1 < rest.length) {
						scripts.push({ text: rest[i + 1]!, index: i + 1, prefixLength: 0 });
						i += 1;
					}
					break;
				}
				if (j === arg.length - 1) i += 1;
				break;
			}
			// These Perl options take only an attached optional argument; the remainder of the cluster is not flags.
			if (
				cmd === "perl" &&
				(opt === "x" ||
					opt === "l" ||
					opt === "0" ||
					opt === "C" ||
					opt === "d" ||
					opt === "D" ||
					opt === "V")
			) {
				break;
			}
		}
	}
	if (cmd === "sed" && !programProvided && operands.length > 0) {
		scripts.push({ text: operands[0]!, index: operandIndices[0]!, prefixLength: 0 });
	}
	return { inPlace, operands, operandIndices, programProvided, programFromFile, scripts };
}

export interface ParsedOptionOccurrence {
	kind: "short" | "long";
	name: string;
	value?: ResolvedOptionTarget;
}

export interface ParsedCommandArgs {
	options: ParsedOptionOccurrence[];
	positionals: ResolvedOptionTarget[];
}

export const AWK_COMMANDS: ReadonlySet<string> = AWK_COMMAND_NAMES;

const AWK_SHORT_OPTS_WITH_ARG = new Set(["F", "v", "f", "e", "E", "i", "l", "W"]);

const AWK_LONG_OPTS_WITH_ARG = new Set([
	"--field-separator",
	"--assign",
	"--file",
	"--source",
	"--include",
	"--load",
	"--exec",
]);

export interface ParsedAwkArgs {
	inPlace: boolean;
	operands: string[];
	programProvided: boolean;
	programFromFile: boolean;
	programs: string[];
	vars: Map<string, string>;
}

function isAwkInplaceLibrary(value: string | undefined): boolean {
	return Boolean(value && /(?:^|[\\/])inplace(?:\.awk)?$/i.test(value));
}

function recordAwkVar(vars: Map<string, string>, assignment: string): void {
	const eq = assignment.indexOf("=");
	if (eq <= 0) return;
	const name = assignment.slice(0, eq);
	if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return;
	vars.set(name, decodeAwkEscapes(assignment.slice(eq + 1)));
}

/** Parse awk options, source programs, `-v` assignments, and file operands. */
export function parseAwkArgs(rest: string[]): ParsedAwkArgs {
	let inPlace = false;
	let programProvided = false;
	let fileProgramProvided = false;
	let endOpts = false;
	const operands: string[] = [];
	const sourcePrograms: string[] = [];
	const vars = new Map<string, string>();
	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i]!;
		if (endOpts) {
			operands.push(arg);
			continue;
		}
		if (arg === "--") {
			endOpts = true;
			continue;
		}
		if (arg.startsWith("--")) {
			const eq = arg.indexOf("=");
			const name = eq >= 0 ? arg.slice(0, eq) : arg;
			const option = resolveAwkLongOption(name);
			if (!option) continue;
			const attachedValue = eq >= 0 ? arg.slice(eq + 1) : undefined;
			const takeValue = () => {
				if (attachedValue !== undefined) return attachedValue;
				if (i + 1 < rest.length) return rest[++i];
				return undefined;
			};
			if (option === "--source") {
				programProvided = true;
				const value = takeValue();
				if (value !== undefined) sourcePrograms.push(value);
				continue;
			}
			if (option === "--file" || option === "--exec" || option === "--include" || option === "--load") {
				const value = takeValue();
				if (option === "--include") {
					if (isAwkInplaceLibrary(value)) inPlace = true;
					else fileProgramProvided = true;
				} else {
					programProvided = true;
					fileProgramProvided = true;
				}
				continue;
			}
			if (option === "--assign") {
				const value = takeValue();
				if (value !== undefined) recordAwkVar(vars, value);
				continue;
			}
			if (AWK_LONG_OPTS_WITH_ARG.has(option) && eq < 0 && i + 1 < rest.length) i++;
			continue;
		}
		if (!arg.startsWith("-") || arg === "-") {
			operands.push(arg);
			continue;
		}
		for (let j = 1; j < arg.length; j++) {
			const opt = arg[j]!;
			const attached = arg.slice(j + 1);
			const takeValue = () => {
				if (attached) return attached.startsWith("=") ? attached.slice(1) : attached;
				if (i + 1 < rest.length) return rest[++i];
				return undefined;
			};
			if (opt === "i") {
				const value = takeValue();
				if (isAwkInplaceLibrary(value)) inPlace = true;
				else fileProgramProvided = true;
				break;
			}
			if (opt === "l") {
				programProvided = true;
				fileProgramProvided = true;
				takeValue();
				break;
			}
			if (opt === "v") {
				const value = takeValue();
				if (value !== undefined) recordAwkVar(vars, value);
				break;
			}
			if (opt === "e") {
				programProvided = true;
				const value = takeValue();
				if (value !== undefined) sourcePrograms.push(value);
				break;
			}
			if (opt === "f" || opt === "E") {
				programProvided = true;
				fileProgramProvided = true;
				if (!attached && i + 1 < rest.length) i++;
				break;
			}
			if (AWK_SHORT_OPTS_WITH_ARG.has(opt)) {
				if (j === arg.length - 1 && i + 1 < rest.length) i++;
				break;
			}
		}
	}
	const programs = [...sourcePrograms];
	if (!fileProgramProvided && sourcePrograms.length === 0 && operands.length > 0) {
		programs.push(operands[0]!);
	}
	return { inPlace, operands, programProvided, programFromFile: fileProgramProvided, programs, vars };
}
