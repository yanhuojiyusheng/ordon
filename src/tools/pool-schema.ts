/**
 * Shared TypeBox schema for the first-class `pool` tool (Boss and sitting Manager isomorphic).
 *
 * Strictly operates on already-seated members; hiring new members into a pool goes through `hire({ pools })`.
 * Zero heavy dependencies so strip-types rack modules can import it safely.
 */

import { Type, type Static } from "typebox";
import { stringEnum } from "./string-enum.ts";

export const poolParametersSchema = Type.Object({
	action: stringEnum(["create", "add", "remove", "dissolve", "list"], {
		description:
			"create=new pool from seated members, add=add seated members, remove=detach members, dissolve=disband empty queue, list=inspect pools (role, lifecycle, context policy, capacity, and temporary release refs/conditions; to hire new members into a pool, use hire({ pools }))",
	}),
	name: Type.Optional(
		Type.String({ minLength: 1, description: "Pool name (1-32 ASCII chars; required for create/add/remove/dissolve; optional filter on list)" }),
	),
	role: Type.Optional(stringEnum(["worker", "reviewer", "explorer"], { description: "create: homogeneous leaf role" })),
	members: Type.Optional(
		Type.Array(Type.String({ minLength: 1 }), { description: "Existing in-scope member names/codenames (create/add/remove)" }),
	),
	temporary: Type.Optional(
		Type.Boolean({
			description:
				"create: temporary pool whose members auto-release individually when idle and dissolve the pool once empty (omit for reusable pools)",
		}),
	),
	releaseMembers: Type.Optional(Type.Boolean({ description: "dissolve (temporary pool): also release idle members" })),
});

export type PoolToolParams = Static<typeof poolParametersSchema>;

export function poolToolDocs(scope: "boss" | "member"): { description: string; promptSnippet: string } {
	const where = scope === "boss" ? "in the boss direct tier" : "inside your department";
	const snippetTarget = scope === "boss" ? "seated homogeneous pools" : "seated department pools";
	return {
		description: `[model-only] Manage homogeneous worker/reviewer/explorer pools of seated members ${where} (create/add/remove/dissolve/list; to hire new members into a pool, use hire({ pools })). Workflows targeting a pool via create_wf auto-claim an idle member or queue FIFO.`,
		promptSnippet: `Manage ${snippetTarget} (create/add/remove/dissolve/list; use hire({ pools }) to hire).`,
	};
}
