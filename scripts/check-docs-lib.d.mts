/** Type surface of `scripts/check-docs-lib.mjs` for the Vitest gates under `test/scripts/`. */
export declare const MEMBER_ROLES: readonly string[];
export declare function stripComments(text: string): string;
export declare function blankCommentsAndStrings(text: string): string;
export declare function pythonCodeComments(text: string): { line: number; text: string }[];
export declare function codeComments(text: string, options?: { hash?: boolean; language?: "ts" | "python" }): { line: number; text: string }[];
export declare const ACTIVE_IT_MODIFIERS: readonly string[];
export declare const INACTIVE_IT_MODIFIERS: readonly string[];
export declare function itRegistrations(text: string): { modifiers: string[]; calls: number }[];
export declare function registrationTitles(text: string): string[];
export declare function countItRegistrations(text: string): number;
export declare function itRegistrationModifiers(text: string): string[];
export declare function countCheckRegistrations(text: string): number;
export declare function parseRoleTools(protocolText: string): Map<string, Set<string>>;
export declare function roleRowOf(docText: string, role: string): string;
export declare function docToolsOfRow(row: string): Set<string>;
export declare function toolSetDiff(codeTools: Set<string>, docTools: Set<string>): { missing: string[]; extra: string[] };
export declare function teamStatePathHits(text: string): string[];
