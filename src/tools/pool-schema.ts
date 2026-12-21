/**
 * Shared TypeBox schema for the first-class `pool` tool (Boss and sitting Manager isomorphic).
 *
 * Zero heavy dependencies so strip-types rack modules can import it safely.
 */

import { Type, type Static } from "typebox";

export const poolHireMemberSchema = Type.Object({
	name: Type.String({ minLength: 1 }),
	codename: Type.Optional(Type.String()),
	persona: Type.Optional(Type.String()),
	model: Type.Optional(Type.String()),
	thinkingLevel: Type.Optional(Type.Enum(["off", "minimal", "low", "medium", "high", "xhigh"])),
	cloneFrom: Type.Optional(Type.String()),
	cloneFocus: Type.Optional(Type.String()),
});

export type PoolHireMemberInput = Static<typeof poolHireMemberSchema>;

export const poolParametersSchema = Type.Object({
	action: Type.Enum(["create", "add", "remove", "dissolve", "list"], {
		description: "create=new pool, add=add/hire members, remove=detach members, dissolve=disband empty queue, list=inspect pools",
	}),
	name: Type.Optional(Type.String({ minLength: 1, description: "Pool name (1-32 ASCII chars; create/add/remove/dissolve)" })),
	role: Type.Optional(Type.Enum(["worker", "reviewer", "explorer"], { description: "create: homogeneous leaf role" })),
	members: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: "Existing in-scope member names/codenames" })),
	hire: Type.Optional(
		Type.Array(poolHireMemberSchema, { description: "create/add: new members to hire directly (inherits role/temporary)" }),
	),
	temporary: Type.Optional(Type.Boolean({ description: "create: temporary pool that auto-releases once drained" })),
	releaseMembers: Type.Optional(Type.Boolean({ description: "dissolve (temporary pool): also release idle members" })),
});

export type PoolToolParams = Static<typeof poolParametersSchema>;
