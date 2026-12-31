/**
 * Lightweight, zero-dependency, strip-types-safe JSON Schema subset validator for structured workflow
 * deliverables (`create_wf` node `outputSchema` + `deliver({ data })`).
 *
 * Supported keywords: `type`, `properties`, `required`, `additionalProperties`, `items`, `enum`,
 * `const`, `oneOf`, and optional `description`. Unsupported keywords (e.g. `pattern`, `format`,
 * `$ref`, `allOf`, `anyOf`, numeric bounds) are rejected loudly at `create_wf` compile time.
 */

import { redactCommandSecrets } from "./report.ts";

export type OutputSchemaObject = Record<string, unknown>;

export const OUTPUT_SCHEMA_MAX_CHARS = 8_000;
export const OUTPUT_SCHEMA_MAX_DEPTH = 8;
export const DELIVERABLE_DATA_MAX_CHARS = 16_000;
const MAX_VALIDATION_ERRORS = 8;

const ALLOWED_SCHEMA_KEYS = new Set([
	"type",
	"properties",
	"required",
	"additionalProperties",
	"items",
	"enum",
	"const",
	"oneOf",
	"description",
]);

const ALLOWED_SCHEMA_TYPES = new Set(["object", "array", "string", "number", "integer", "boolean", "null"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function validateSchemaNode(raw: unknown, path: string, depth: number): string | undefined {
	if (depth > OUTPUT_SCHEMA_MAX_DEPTH) {
		return `${path}: exceeds maximum nesting depth (${OUTPUT_SCHEMA_MAX_DEPTH})`;
	}
	if (!isPlainObject(raw)) {
		return `${path}: schema must be a JSON object`;
	}
	for (const key of Object.keys(raw)) {
		if (!ALLOWED_SCHEMA_KEYS.has(key)) {
			return `${path}.${key}: unsupported JSON Schema keyword (allowed: ${[...ALLOWED_SCHEMA_KEYS].join(", ")})`;
		}
	}
	if (raw.description !== undefined && typeof raw.description !== "string") {
		return `${path}.description: must be a string`;
	}
	if (raw.type !== undefined) {
		if (typeof raw.type !== "string" || !ALLOWED_SCHEMA_TYPES.has(raw.type)) {
			return `${path}.type: must be one of ${[...ALLOWED_SCHEMA_TYPES].join(" | ")}`;
		}
	}
	if (raw.properties !== undefined) {
		if (!isPlainObject(raw.properties)) {
			return `${path}.properties: must be an object`;
		}
		for (const [propKey, propSchema] of Object.entries(raw.properties)) {
			const err = validateSchemaNode(propSchema, `${path}.properties.${propKey}`, depth + 1);
			if (err) return err;
		}
	}
	if (raw.required !== undefined) {
		if (!Array.isArray(raw.required) || !raw.required.every((item) => typeof item === "string" && item.length > 0)) {
			return `${path}.required: must be an array of non-empty strings`;
		}
	}
	if (raw.additionalProperties !== undefined) {
		if (typeof raw.additionalProperties !== "boolean") {
			const err = validateSchemaNode(raw.additionalProperties, `${path}.additionalProperties`, depth + 1);
			if (err) return err;
		}
	}
	if (raw.items !== undefined) {
		const err = validateSchemaNode(raw.items, `${path}.items`, depth + 1);
		if (err) return err;
	}
	if (raw.enum !== undefined) {
		if (!Array.isArray(raw.enum) || raw.enum.length === 0) {
			return `${path}.enum: must be a non-empty array`;
		}
	}
	if (raw.oneOf !== undefined) {
		if (!Array.isArray(raw.oneOf) || raw.oneOf.length === 0) {
			return `${path}.oneOf: must be a non-empty array of schemas`;
		}
		for (let i = 0; i < raw.oneOf.length; i += 1) {
			const err = validateSchemaNode(raw.oneOf[i], `${path}.oneOf[${i}]`, depth + 1);
			if (err) return err;
		}
	}
	return undefined;
}

/** Validate an `outputSchema` declared on a workflow node (must be an object-rooted JSON Schema subset). */
export function validateOutputSchemaDefinition(
	raw: unknown,
): { ok: true; schema: OutputSchemaObject } | { ok: false; error: string } {
	if (!isPlainObject(raw)) {
		return { ok: false, error: "outputSchema must be a JSON object with type: \"object\"." };
	}
	if (raw.type !== "object") {
		return { ok: false, error: 'outputSchema root must specify type: "object".' };
	}
	const err = validateSchemaNode(raw, "outputSchema", 0);
	if (err) return { ok: false, error: err };
	let serialized: string;
	try {
		serialized = JSON.stringify(raw);
	} catch {
		return { ok: false, error: "outputSchema must be JSON-serializable." };
	}
	if (serialized.length > OUTPUT_SCHEMA_MAX_CHARS) {
		return {
			ok: false,
			error: `outputSchema exceeds ${OUTPUT_SCHEMA_MAX_CHARS} characters (got ${serialized.length}).`,
		};
	}
	return { ok: true, schema: JSON.parse(serialized) as OutputSchemaObject };
}

function deepEqualJson(a: unknown, b: unknown): boolean {
	if (Object.is(a, b)) return true;
	if (typeof a !== typeof b || a === null || b === null) return false;
	if (Array.isArray(a) && Array.isArray(b)) {
		if (a.length !== b.length) return false;
		for (let i = 0; i < a.length; i += 1) {
			if (!deepEqualJson(a[i], b[i])) return false;
		}
		return true;
	}
	if (isPlainObject(a) && isPlainObject(b)) {
		const keysA = Object.keys(a);
		const keysB = Object.keys(b);
		if (keysA.length !== keysB.length) return false;
		for (const k of keysA) {
			if (!Object.hasOwn(b, k) || !deepEqualJson(a[k], b[k])) return false;
		}
		return true;
	}
	return false;
}

function matchesSchemaType(value: unknown, expectedType: string): boolean {
	switch (expectedType) {
		case "null":
			return value === null;
		case "boolean":
			return typeof value === "boolean";
		case "string":
			return typeof value === "string";
		case "number":
			return typeof value === "number" && Number.isFinite(value);
		case "integer":
			return typeof value === "number" && Number.isInteger(value);
		case "array":
			return Array.isArray(value);
		case "object":
			return isPlainObject(value);
		default:
			return false;
	}
}

function validateValueAgainstSchema(
	schema: OutputSchemaObject,
	value: unknown,
	path: string,
	errors: string[],
	depth: number,
): void {
	if (errors.length >= MAX_VALIDATION_ERRORS) return;
	if (depth > OUTPUT_SCHEMA_MAX_DEPTH + 4) {
		errors.push(`${path}: value nesting too deep`);
		return;
	}
	if (Object.hasOwn(schema, "const") && schema.const !== undefined) {
		if (!deepEqualJson(value, schema.const)) {
			errors.push(`${path}: expected ${JSON.stringify(schema.const)}`);
		}
	}
	if (Array.isArray(schema.enum)) {
		if (!schema.enum.some((candidate) => deepEqualJson(value, candidate))) {
			errors.push(`${path}: expected one of ${JSON.stringify(schema.enum)}`);
		}
	}
	if (typeof schema.type === "string") {
		if (!matchesSchemaType(value, schema.type)) {
			const got = value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
			errors.push(`${path}: expected ${schema.type}, got ${got}`);
			return;
		}
	}
	if (Array.isArray(schema.oneOf)) {
		let matches = 0;
		for (const branch of schema.oneOf) {
			if (!isPlainObject(branch)) continue;
			const branchErrors: string[] = [];
			validateValueAgainstSchema(branch, value, path, branchErrors, depth + 1);
			if (branchErrors.length === 0) matches += 1;
		}
		if (matches !== 1) {
			errors.push(
				matches === 0
					? `${path}: value does not match any branch of oneOf`
					: `${path}: value matches ${matches} branches of oneOf (expected exactly 1)`,
			);
			return;
		}
	}
	if (Array.isArray(value) && isPlainObject(schema.items)) {
		for (let i = 0; i < value.length; i += 1) {
			validateValueAgainstSchema(schema.items, value[i], `${path}[${i}]`, errors, depth + 1);
			if (errors.length >= MAX_VALIDATION_ERRORS) return;
		}
	}
	if (isPlainObject(value)) {
		const props = isPlainObject(schema.properties) ? schema.properties : undefined;
		if (Array.isArray(schema.required)) {
			for (const reqKey of schema.required) {
				if (typeof reqKey !== "string") continue;
				if (!Object.hasOwn(value, reqKey) || value[reqKey] === undefined) {
					errors.push(`${path}.${reqKey}: missing required property`);
					if (errors.length >= MAX_VALIDATION_ERRORS) return;
				}
			}
		}
		for (const [k, v] of Object.entries(value)) {
			if (props && Object.hasOwn(props, k)) {
				const propSchema = props[k];
				if (isPlainObject(propSchema)) {
					validateValueAgainstSchema(propSchema, v, `${path}.${k}`, errors, depth + 1);
				}
			} else if (schema.additionalProperties === false) {
				errors.push(`${path}.${k}: unexpected additional property`);
			} else if (isPlainObject(schema.additionalProperties)) {
				validateValueAgainstSchema(schema.additionalProperties, v, `${path}.${k}`, errors, depth + 1);
			}
			if (errors.length >= MAX_VALIDATION_ERRORS) return;
		}
	}
}

function sanitizeAndRedactJson(value: unknown, depth: number): unknown {
	if (depth > OUTPUT_SCHEMA_MAX_DEPTH + 4) return undefined;
	if (value === null || typeof value === "boolean") return value;
	if (typeof value === "number") return Number.isFinite(value) ? value : null;
	if (typeof value === "string") return redactCommandSecrets(value);
	if (Array.isArray(value)) {
		return value.map((item) => sanitizeAndRedactJson(item, depth + 1));
	}
	if (isPlainObject(value)) {
		// Null prototype keeps every own key intact: `JSON.parse` produces keys like `__proto__` as own properties, but
		// storing them into a plain `{}` (`out[k] = v`) would hit the prototype setter and silently drop the key.
		const out = Object.create(null) as Record<string, unknown>;
		for (const [k, v] of Object.entries(value)) {
			if (v === undefined) continue;
			out[k] = sanitizeAndRedactJson(v, depth + 1);
		}
		return out;
	}
	return undefined;
}

/** Recursively sanitize and M13-redact a structured `deliver.data` object, enforcing the byte cap. */
export function normalizeStructuredDeliverableData(
	raw: unknown,
): { ok: true; data: Record<string, unknown> | undefined } | { ok: false; error: string } {
	if (raw === undefined) return { ok: true, data: undefined };
	if (!isPlainObject(raw)) {
		return { ok: false, error: "deliver.data must be a JSON object." };
	}
	const redacted = sanitizeAndRedactJson(raw, 0);
	if (!isPlainObject(redacted)) {
		return { ok: false, error: "deliver.data must be a JSON object." };
	}
	let serialized: string;
	try {
		serialized = JSON.stringify(redacted);
	} catch {
		return { ok: false, error: "deliver.data must be JSON-serializable." };
	}
	if (serialized.length > DELIVERABLE_DATA_MAX_CHARS) {
		return {
			ok: false,
			error: `deliver.data exceeds ${DELIVERABLE_DATA_MAX_CHARS} characters (got ${serialized.length}).`,
		};
	}
	return { ok: true, data: JSON.parse(serialized) as Record<string, unknown> };
}

/** Validate a normalized `deliver.data` payload against a declared `outputSchema`. */
export function validateOutputData(
	schema: OutputSchemaObject,
	data: unknown,
): { ok: true; data: Record<string, unknown> } | { ok: false; errors: string[] } {
	if (!isPlainObject(data)) {
		return {
			ok: false,
			errors: ["data: missing required structured JSON object matching [OUTPUT SCHEMA]"],
		};
	}
	const errors: string[] = [];
	validateValueAgainstSchema(schema, data, "data", errors, 0);
	if (errors.length > 0) return { ok: false, errors };
	return { ok: true, data };
}

/** Render the compact task-prompt block telling an assigned member the required `deliver({ data })` schema. */
export function formatOutputSchemaPromptBlock(schema: OutputSchemaObject): string {
	const json = JSON.stringify(schema);
	return [
		"[OUTPUT SCHEMA — required in deliver({ summary, data })]",
		"Include a JSON object in `deliver({ ..., data: { ... } })` strictly matching this schema:",
		json,
	].join("\n");
}
