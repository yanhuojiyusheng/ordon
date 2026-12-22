[steward team staffing assessment guide]
{{rosterSummary}} (see `[TEAM]` for structure; call `get_wf()` for live busy/idle capacity and `get_wf({ section: "profiles" })` for module familiarity). Adjust staffing by delta using your system prompt's `Role × Topology × Lifecycle` axioms:

- **Before hiring or dispatching**: If the current or planned permanent roster would give you 9+ direct reports, group shared functions under managers first, including independent reviewers.
- **Reuse idle members first (0 new hires)**: Route to idle matching roles first; use `dept({ action: "create" | "move", ... })` to form/adjust standing departments or `pool({ action: "create" | "add", ... })` to group seated leaf staff.
- **Expand gaps & trim surplus**: Call `hire({ departments?, pools?, members? })` only for genuine role gaps or throughput bottlenecks (stable ASCII `name`, natural human `codename`; all within `maxTeamSize` join directly); call `fire` to furlough idle permanent surplus (30 min recall) or `dept({ action: "dissolve" })` for empty shells.
