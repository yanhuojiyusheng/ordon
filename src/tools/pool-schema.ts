/**
 * Shared TypeBox schema for the first-class `pool` tool (Boss and sitting Manager isomorphic).
 *
 * Zero heavy dependencies so strip-types rack modules can import it safely.
 */

import { Type, type Static } from "typebox";

export const poolHireMemberSchema = Type.Object({
	name: Type.String({
		minLength: 1,
		description: "Stable ASCII id for the newly hired pool member",
	}),
	codename: Type.Optional(
		Type.String({
			description: "Natural human name (never a role title)",
		}),
	),
	persona: Type.Optional(
		Type.String({
			description: "Optional short style/expertise note written to agents/<name>.md",
		}),
	),
	model: Type.Optional(
		Type.String({
			description: "Optional model override (provider/id or id:thinking)",
		}),
	),
	thinkingLevel: Type.Optional(
		Type.Union(
			[
				Type.Literal("off"),
				Type.Literal("minimal"),
				Type.Literal("low"),
				Type.Literal("medium"),
				Type.Literal("high"),
				Type.Literal("xhigh"),
			],
			{ description: "Optional reasoning level override" },
		),
	),
	cloneFrom: Type.Optional(
		Type.String({
			description: 'Optional: clone read-only research knowledge from "boss"/"self" or an in-scope member',
		}),
	),
	cloneFocus: Type.Optional(
		Type.String({
			description: "Optional focus hint (<=300 chars) if cloneFrom triggers compaction",
		}),
	),
});

export type PoolHireMemberInput = Static<typeof poolHireMemberSchema>;

export const poolParametersSchema = Type.Object({
	action: Type.Union(
		[
			Type.Literal("create"),
			Type.Literal("add"),
			Type.Literal("remove"),
			Type.Literal("dissolve"),
			Type.Literal("list"),
		],
		{
			description:
				"create: form a homogeneous worker or reviewer pool (no manager, no sub-departments); add: add/hire members into a pool (idle arrivals immediately claim queued pool tasks); remove: move members back to direct individuals; dissolve: disband a pool with no queued tasks; list: inspect pools, capacity, and queue depth in your tier.",
		},
	),
	name: Type.Optional(
		Type.String({
			minLength: 1,
			description: "Pool name (1–32 ASCII letters/digits/._-; required for create/add/remove/dissolve)",
		}),
	),
	role: Type.Optional(
		Type.Union([Type.Literal("worker"), Type.Literal("reviewer")], {
			description: 'Homogeneous leaf role of the pool ("worker" | "reviewer"; required for create)',
		}),
	),
	members: Type.Optional(
		Type.Array(Type.String({ minLength: 1 }), {
			description: "Existing in-scope member names/codenames to include (create/add) or detach (remove)",
		}),
	),
	hire: Type.Optional(
		Type.Array(poolHireMemberSchema, {
			description: "New members to hire directly into this pool (create/add; role and temporary flag inherited from the pool)",
		}),
	),
	temporary: Type.Optional(
		Type.Boolean({
			description:
				"Optional (create only): temporary pool whose members are all temporary and auto-release once all pool tasks and worktrees settle",
		}),
	),
	releaseMembers: Type.Optional(
		Type.Boolean({
			description:
				"Optional (dissolve only): when true on a temporary pool, also release idle members with no open tasks or unmerged worktrees",
		}),
	),
});

export type PoolToolParams = Static<typeof poolParametersSchema>;
