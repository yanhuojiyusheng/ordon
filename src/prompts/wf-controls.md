- **Plan → Graph → Adapt**: Plan first (`plan` ≥3 steps; `preview: true` for complex graphs). Default to `{ nodes, edges }` (no `owner`/`boss`) — auto-pipes on `wt/<wfId>` (0 wakeups); dispatch ready work on idle capacity before `wait()`:
  1. **Check/eval**: `work -> check` (`{ run }`), `work -> eval`, `work -> check -> eval`.
  2. **Fail-back**: `"{check, eval} -> work (fail, max=2, failFast|drain)"` (slow: `bg_task`).
  3. **Parallel/join**: Disjoint subgraphs → parallel `wfId`s in one call (disjoint `writeScope`/depts); `"{a, b} -> synth"` / `{ join: "all"|"any"|K, cancelRest?, onFail? }`; `nodes` target `<dept>`/`<pool>` (`independent`).
  4. **Shortcut**: `{ target, goal }` only for {{singleShortcutScope}}.
- **Adapt mid-flight**: `update_wf` amends nodes/`refs`/`edges`/`extendCycles` or `target` (on repeated failure, split or escalate `target` to `<dept>` keeping `wt/<wfId>`); `wfId` reworks; `fromWfId` clones; `presets`+`use`; `<wfId>[/node|#id]` refs.
