/**
 * Shared string-enum schema helper for model-facing tool parameters.
 *
 * Zero heavy dependencies so strip-types rack modules can import it directly.
 */

import { Type, type TEnum } from "typebox";

/**
 * Standard JSON Schema string enum (`{ type: "string", enum: [...] }`).
 *
 * TypeBox 1.x `Type.Enum([...])` omits `type: "string"`, which causes OpenAPI 3.0 sanitizers
 * and Jinja tool-prompt templates that branch on `param.type` to drop or untype enum fields.
 */
export function stringEnum<const T extends readonly string[]>(
	values: T,
	options?: { description?: string },
): TEnum<[...T]> {
	return {
		...Type.Enum([...values], options),
		type: "string",
	} as unknown as TEnum<[...T]>;
}
