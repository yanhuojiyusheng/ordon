# Review Resolution Table

## The 21 Findings of the First Review Round

The review report is `pi-steward-review.md`, baseline `d54f599`, follow-up range `d54f599..028c517`.
Every row points to a **re-runnable** assertion; "went red" means a "deliberately break → assertion fails → revert" round was actually verified.
Review verdicts use the same vocabulary as `src/prompts/reviewer.md`: **`Accepted`** when there is no material defect, **`Changes Required`** for blocking findings. A `Changes Required` verdict is sent back with `rework_task`; after a clean review the reviewer submits `report({ taskId, kind: "done", text })` whose verdict line reads `Verdict: Accepted`, and the assigner closes the task with `finish_task`.

| ID | Conclusion | Evidence location (script + assertion name) | Went red |
| --- | --- | --- | --- |
| H1 | `Accepted` risk (user-adjudicated): read-only is a role convention, not filesystem enforcement | `scripts/check-docs.mjs` → `H1: README states “read-only is a convention, not a sandbox” and lists the consequences`, `H1: docs/DESIGN.md states the same read-only convention`, `H1: the role tool table in the docs matches ROLE_TOOLS (reviewer read-only includes bash; manager mirrors it with write/edit/board/worktree plus the root-repo guard)` | Deleting the risk section → red |
| H2 | Fixed: unified front-end authorization (`src/team/authz.ts:authorize`), every privilege escalation rejected | `pnpm unit` → `H2: a manager cannot fire members of another department (cross-department fire is denied)`, `H2: a manager cannot write handover notes to another department's members`, `H2: hiring into another department is denied, hiring into one's own department is allowed`, `H2: workers have no management permission, and a fired member's request is always denied`, `H2: a manager cannot fire themselves or another manager` | `authorize` allows directly → all 5 red |
| H3 | Fixed: firing bumps the generation (+1), and re-hiring the same name is a new session (`generation` / `retired`); stale-generation events are dropped in `onMemberEvent` | `pnpm unit` → `H3：解雇后同名重招是新人——代次+1、换新建 session 文件`, `H3：旧代次的事件不会进入新成员的面板状态（走真 runtime 的 onMemberEvent）` (feeding real events to `runtime.pool.eventHandlers`, no longer rewriting the predicate in tests); `pnpm probe:generation` (real rack, 4/4) | Generation pinned at 1 → red; deleting the generation filter in `src/workflow/runtime.ts` → red ("generation-1 events leaked onto the generation-2 panel"); predicate changed to `>=` → red; dropping even generation-less frames → red (protocol compatibility) |
| H4 | Fixed: three-valued terminal state done/unknown/failed, failures carry error and are no longer collapsed into done | `pnpm unit` → `H4：报告三态…`, `H4：宿主把「超时 / 报错 / 没正文」翻成三种结局`; `pnpm probe:terminal` (real rack, 8/8) | Timeout judged unknown → red |
| H5 | Fixed: `pi.on("input")` accepts only `source === "interactive"` | `pnpm unit` → `H5：/steward 聚焦时，扩展投递的回执不会被当成用户输入`, `H5：没有可接活的成员时，用户的话退回 boss` | Deleting the source check → red |
| M1 | Fixed: re-read the roster after approval and before persisting to re-verify (quota/duplicate name/applicant) | `pnpm unit` → `M1：两批并发招聘不会一起越过硬上限`, `M1：申请期间队伍被改过，批准时按当时的花名册复核` | Skipping the re-check → red |
| M2 | Fixed: clear cancels running and queued tasks and cleans up after rack exits | `pnpm unit` → `M2：clear 取消在跑和排队的任务，等 rack 退出再清理` | Waiting for tasks to finish naturally, or deleting the directory early → red |
| M3 | Fixed: running tasks that cannot be reconciled after a restart are marked `interrupted` | `pnpm unit` → `M3：重启后遗留的 running 标成 interrupted，不再被判 stuck` | hydrate reverted to idle → red |
| M4 | Fixed (evolved with the `Task + Plan` refactor): `Plan` is validated before persisting, invalid input causes zero pollution, and the Boss `PlanEntry` rolls back with branch switches | `pnpm unit` → `M4：先校验再落盘`, `M4：切树回退与 reload 恢复 Boss PlanEntry` | Invalid input persisted / no rollback on tree switch → red |
| M5 | Fixed: receipts now append `custom_message` without triggering the model; replies are sliced only by user turns | `pnpm unit` → `M5：回执走追加（不触发模型）；答复切片只认 user 轮`; `pnpm probe:reply` (real rack, 7/7: assistant message count unchanged within 3 seconds) | say reverted to sendUserMessage → probe red (1→2) |
| M6 | Fixed: `revision` + `tombstones` + `saveTeam` merged write | `pnpm unit` → `M6：旧花名册覆盖写入时，成员不会丢（合并 + revision）`; `scripts/check-docs.mjs` → `M6/M7: README explains the roster concurrency semantics` | Removing the union → red |
| M7 | Fixed: fire deduplicates globally first plus a pre-check, with zero side effects on failure | `pnpm unit` → `M7：fire 目标重复时零副作用` | No dedup / ignoring tombstones → red |
| M8 | Fixed: the manager is appointed by boss or designated in the same batch, workers no longer make themselves managers; reports go to the manager | `pnpm unit` → `M8：新建部门的工人不会自己当主管，部长到岗后上报才指过去`, `部门：多人进新部门必须带部长，单人可以先落位等补任` | Letting the first person into a department become manager → red; `applyHire` not appointing the same-batch manager in place → red |
| M9 | Fixed: panel rows and hint lines are clipped uniformly by display width (CJK counts as 2 cells) | `pnpm unit` → `M9：40 列下面板每一行都不超宽`, `M9：编辑器提示行也按宽度裁` | Left half not clipped → red (129 columns); hint not clipped → red |
| M10 | Fixed (evolved with the `Task + Plan` refactor): `/steward plan` opens the plan tab directly, with `--plain` falling back to the full plain-text step tree | `pnpm unit` → `M10：/steward plan 优先打开视图「执行计划」页签`; `scripts/check-docs.mjs` → `M4/M10: README states the “Task contract decoupled from Plan self-drive” and the “/steward plan” entry` | Not jumping to the plans tab / truncating steps → red |
| M11 | Fixed: the first management-tool receipt only reports "submitted", the handling conclusion is sent back to the initiator automatically; notes ride along with the next task | `pnpm unit` → `M11：被拒的派活只回「已提交」…`, `M11：被拒的派活结论里不出现「已派给」`, `M11：笔记真的随下一次任务带进去` | Receipt reverted to "assigned" / notes not concatenated into the prompt → red |
| M12 | Fixed: attach does not change the title; delivery uses the resolved mode; switch recognizes codenames and errors on duplicates | `pnpm unit` → `M12：/steward attach 不动任务标题`, `M12：/steward delivery 用解析后的模式`, `M12：/steward switch 认代号；代号重名时报错而不是猜人`; `scripts/check-docs.mjs` → `M12: README spells out the attach, delivery and switch behaviour` | Each of the four regressions went red once |
| M13 | Fixed: persistence keeps only the tool name (`currentToolName`), the injected block contains no live tools or arguments, and arguments stay in memory only | `pnpm unit` → `M13：status json 里不留命令原文，只留工具名`, `M13：注入块不泄漏工具参数与实时工具态`; `scripts/check-docs.mjs` → `M13: README explains on-disk redaction (status keeps only the tool name)` | Not stripping `currentTool` / injection fallback → red |
| M14 | Fixed (single-track Vitest): async failures are not swallowed; `forks` process isolation; the old runner is retired and the gate-table baseline is no higher than the measured count | `pnpm unit` → `M14：异步用例里的断言失败会被计入失败`, `文档口径：审批阈值的三要素与 README 描述一致`; `scripts/check-docs.mjs` → `M14: README spells out Vitest isolation and failure semantics`, `M14: the README approval notes match the real behaviour of approval.ts / hire.ts` | Not `await`ing → the deliberately throwing case turns red; `pool` reverted to the thread pool → gate red; gate-table baseline above the measured count → red |
| L1 | Fixed: README / package.json / `VERSION` agree in all three places; the e2e count reconciles with the script | `scripts/check-docs.mjs` → `L1: README version matches package.json / src/extension/steward.ts`, `L1: the e2e case count in README matches the script` | Writing v0.4.0 / writing 16 items → red |
| L2 | Fixed: `engines.node >= 22.19.0` | `scripts/check-docs.mjs` → `L2: engines.node is at least 22.19.0` | Reverting to `>=22` → red |

## Acceptance Cross-Check for This Round's Goals

| Goal | Evidence |
| --- | --- |
| First-team hire approval (no time limit, still pending after restart, keeps blocking after rejection, released after approval) | `pnpm unit` → `审批：首批申请落盘，重启后仍然待处理`, `审批：拒绝后继续拦截实施与派活，团队保持为空`, `审批：批准入册后 boss 可以亲自执行计划里的任何环节`. `pnpm e2e` → `首批雇佣自动弹窗，批准前无人入册`, `选择同意后审批和入册批次持久化`. |
| Standing departments, manager appointment, Boss-direct status and report routing | `pnpm unit` → `部门：只有 boss 能建部，且建部必须带在岗部长`, `部门：多人进新部门必须带部长，单人可以先落位等补任`, `部门：跨任务保存，老数据里的 general 迁成「直属 boss」`, `部门：部长管本部门，兜底部门 general 已经不存在`, `部门：部长不能靠「往新部门招人」凭空造部门（越权扩权）`, `部门：部长离任后部门留着空缺，补任时旧部长降回工人`, `部门：成员提示词首行写清部门归属或 boss 直属身份`; `pnpm unit` → `回执路由：manager 派的回 manager，boss 派的回 boss，派活人没了退回 boss` |
| Persisting while the manager seat is vacant, and ordered handoff on reappointment | `pnpm unit` → `交接：部长离任后，发给它部门的回执与汇报先落盘，不丢`, `交接：补任部长后按到达顺序交付，跨重启仍有效`, `交接：部长离任后成员汇报进交接档，不是掉进空洞` |
| Appointment on department creation/reappointment (persistence does not roll back, session identity is rebound) | `pnpm unit` → `部门：建部/补任经 runtime 落盘后角色不丢，身份也重绑到会话` |
| Recalling a member alone while the original department is not restored means Boss-direct | `pnpm unit` → `暂离：部门解散后单独召回普通成员，成员直属 boss，不重建空部门` |
| Individual/department temporary leave, task stopping, archive paths, recall and the 30-minute expiry | `pnpm unit` → `暂离：解雇会停活、归档现场并给出归档路径与召回窗口`, `暂离：30 分钟窗口按实际时间算，逾期自动离职且召回被拒`, `暂离：解散中文部门整批暂离并返回归档路径，整部门召回恢复部长`, `暂离：召回只校验在岗硬上限（不重新走审批），超额直接拒`, `暂离：重启后过期的暂离自动离职（start() 按实际时间清理）` |
| Terminal UI (Pi footer kept, single-line status bar, boss plan box, narrow windows) | `pnpm e2e` → `Pi 原生页脚可见，无附加状态行`, `面板不再常驻成员名单`, `switch 后面板展开该成员的实时窗口`. `pnpm unit` → `面板：不再常驻成员名单，异常成员在状态条右侧计数；/steward status 仍给完整名单`, `计划框：boss 有计划时挂在状态条上方，标题 + 三态步骤，最多 9 行`. |
| Documentation matches prompts | `pnpm check:docs` → `UI: no full-screen frame, no footer takeover; the status line states the counterpart, headcount and running count`, `Furlough/recall: archived content, the 30-minute window and the merge-write reverse markers are all documented` |

## Previous Round's Closing Gates (measured 2026-11-27)

| Command | Result |
| --- | --- |
| `pnpm typecheck` | exit 0 |
| `pnpm unit` | 132 tests all passing (0 FAIL) |
| `pnpm check:docs` | 23 checks all passing |
| `pnpm e2e --budget 340` | 28 PASS / 0 FAIL |
| `pnpm probe:roles` | 7 PASS |
| `pnpm probe:insert` | 4 PASS |
| `pnpm probe:generation` | 5 PASS |
| `pnpm probe:terminal` | 8 PASS |
| `pnpm probe:reply` | 7 PASS |
| `python3 scripts/probe-flicker.py` | Panel row count constant at 9 across 40 frames → no flicker, PASS |
| `npm pack --dry-run` | succeeded (21 files, 100.5 kB) |
| `git status` | clean |

> The table only records commands and numbers actually run on 2026-11-27 and is not rewritten; the `pnpm e2e --budget 340` row used a manual explicit flag at the time (`scripts/e2e-tui.py` defaults `--budget` to 180).
>
> Nightly automation came later: `.github/workflows/nightly.yml` was introduced by `619bd94` (2026-11-30), running `pnpm e2e` daily at 18:23 UTC (02:23 Beijing time) (without `--budget`, using the script default of 180 seconds), with an additional manual `workflow_dispatch` trigger; it runs only on the default branch and is skipped when there is no `OPENAI_API_KEY` repository secret. It therefore cannot serve as a reproduction method for the 340-second row above.
>
> Probes introduced after that day are not merged into the table either: `pnpm probe:bili` (`scripts/bili-probe.mjs`) was introduced by `9b09b51` (2026-11-30) and currently reports 3 PASS (bili-loaded / bili-absent / unrelated-extension), which is not a 11-27 measurement.

## Handling Results of the `df68bb6` Review

Cross-checked item by item against `pi-steward-review-df68bb6.md`. Unit tests in the table below can be re-run with `pnpm unit`, and real terminal cases with `pnpm e2e --budget 340`.

| ID | Conclusion and acceptance evidence |
| --- | --- |
| P1-1 | Fixed. Only the sitting manager may hire executors, reviewers or planners for this department. Applicant identity, generation and role are re-checked before approval. See `Authorization: only the sitting manager's ordinary-member hires are accepted, and the requester is rechecked before approval`. |
| P1-2 | Fixed. Re-hiring the same name clears the old conversion record and creates a new generation and session, and the enrolment reply uses the saved roster. Re-checked by re-reading from disk; see `花名册：同名重聘与重复暂离保存后只有一个有效身份`. |
| P1-3 | Fixed. Recall and repeated temporary leave are adjudicated by roster revision, the monotonic generation counter is preserved, and a stale snapshot cannot add a member back to the active roster. See the same-name rehire and repeated-leave unit tests. |
| P1-4 | Fixed. Approval saves the roster and terminal state under this application's ID, then refreshes the UI. On startup, terminal state can be completed from the batch marker. Unit tests simulate interruption during persistence and refresh; real terminal runs verify that the application and enrolment batch agree. |
| P1-5 | Fixed. A handoff entry is removed only after the rack confirmation message is written into the member session. Failed retries keep the original order, and already received entries are deduplicated. See `交接：补任部长后按到达顺序交付，跨重启仍有效`. The real rack probe also verified plain `followUp` replies and handoff re-delivery. |
| P1-6 | Fixed. A merge from the wrong branch is rejected and the worktree is kept. See `worktree：拒绝错分支合并，建树重试保留原 checkout`. |
| P1-7 | Fixed. A member takes the next task only after finishing the previous one and restoring the directory, and each task is settled separately. See `worktree：同成员连续接活串行换目录，运行中不能合并或丢弃`. |
| P1-8 | Fixed. A request is authorized by the member name and generation bound by the rack, and the handling conclusion is sent back to the original initiating session. See `请求归属：同请求号的结论分别回到各自发起人` and the manager-request authorization unit test. |
| P1-9 | Fixed. When a member is idle its role is rebound while keeping the original session and session file. The real rack probe checked history before rebinding and delivery after rebinding. |
| P1-10 | Fixed. When a task is pending, the member is still bound to a worktree, or another front end and the rack still hold the checkout lock, merge and discard are both rejected; the rack holds the lock itself, so a front-end exit cannot let another instance clean up a directory in use. See `worktree：同成员连续接活串行换目录，运行中不能合并或丢弃` and `worktree：其他前台不能清理运行中或尚未退出 rack 的隔离目录`. |
| P2-1 | Fixed. Application creation, re-check, enrolment and approval terminal state complete under the same cross-process state lock; an enrolled batch cannot be changed back to `pending` or overwritten as `rejected` by another process. When a quota or member conflict makes the re-check fail, the terminal state and reason are persisted. See `审批：跨进程提交和决定在同一批次上串行`, `M1：两批并发招聘不会一起越过硬上限` and `M1：申请期间队伍被改过，批准时按当时的花名册复核（额度/重名）`. |
| P2-2 | Fixed. Department creation saves a single department record, recomputes indexes from the final member table, and whole-department temporary leave uses the current affiliation. See `部门：只有 boss 能建部，且建部必须带在岗部长` and `部门：建部/补任经 runtime 落盘后角色不丢，身份也重绑到会话`. |
| P2-3 | Fixed. Proactive reporting finds the superior by the current roster, and task receipts keep the assigner's identity and department. After reappointment, events carrying an old recipient are still delivered to the current manager. See `交接：部长离任后成员汇报进交接档，不是掉进空洞`. |
| P2-4 | Fixed. When the department already has a sitting manager, the former manager is recalled as an ordinary member and authorization follows the current-manager index. The manager-hire unit test covers replacing the person, recalling, and re-checking the old application. |
| P2-5 | Fixed. Temporary leave first cancels in-flight tasks, then asks the rack to stop activity. A late result arriving before the abort returns is neither reported nor receipted. See `暂离：晚到的任务结算不写报告也不回执`. |
| P2-6 | Fixed. Accumulated usage of same-generation members is written to the latest roster, ignoring stale generations and rolled-back cumulative values. See `花名册：用量事件更新实际落盘的同代成员`. |
| P2-7 | Fixed. The preview covers committed, staged, unstaged and untracked changes, and marks truncation. See `worktree：预览所有改动，重启恢复索引并保护清理现场`. |
| P2-8 | Fixed. Task ID, worktree tracking paths and baseline are persisted, and Git is reconciled and the index restored after restart. `clear` keeps the pending-acceptance site. See the worktree preview and restore unit tests. |
| P2-9 | Fixed (evolved with the `Task + Plan` refactor). During empty-team bootstrap the read-only sandbox intercepts write commands, and the Boss `PlanEntry` is restored across branch switches and reloads. See `门禁：真钩子端到端 —— 草案期 bash 被改写成沙箱命令、write 被拦` and `M4：切树回退与 reload 恢复 Boss PlanEntry`. |
| P2-10 | Fixed (evolved with the `Task + Plan` refactor). `/steward plan` goes directly to the plan tab in the interactive terminal, and `--plain` prints the full step tree. See `M10：/steward plan 优先打开视图「执行计划」页签`. |
| E2E-1 | Fixed. Each test specifies an independent `--session-dir` and collects only this project's JSONL. Receipts must correspond to the task ID returned by the `talk` tool and the completion report. |
| E2E-2 | Fixed. Compares the position of the first `propose_plan`, the `steward-plan` record after user confirmation, and the first `hire`. In this actual session they are at lines 16, 18 and 20. |

## This Round's Closing Gates (measured 2026-11-28)

| Command or scenario | Result |
| --- | --- |
| `pnpm typecheck` | passed |
| `pnpm unit` | ≥ 954 tests all passing (normal environment; live counts per `pnpm unit` output) |
| `pnpm check:docs` | ≥ 23 checks all passing (live counts per `pnpm check:docs` output) |
| `pnpm e2e --budget 340` | ≥ 29 PASS / 0 FAIL |
| `pnpm probe:roles` | 7 checks passed |
| `git diff --check` | passed |
| Cross-process regression | When two real processes contend for the same approval batch, only one terminal state is written; after the front end is killed, the rack still holding the checkout lock prevents another instance from discarding the directory. |
| Standalone Pi terminal probe | After the first hire batch is Esc'd, a restart restores the original application and it can be approved. Approval-required expansion pops up automatically, and an explicit refusal saves the terminal state. 120-column and 56-column member lists keep the green member names and the native footer; dimmed output scrolls left and keeps the last frame. The approval probe runs in a separate temporary project; the end-to-end session comes from `/tmp/steward-e2e-u6nzsbbn` (this run). |
| Real rack probe | Rebind keeps the member session path and history, a plain `followUp` replies, handoff is confirmed only once it reaches the session, and retries with the same ID are deduplicated. |
| Review report follow-through (2026-11-28) | H1–H6, M1–M9, L1–L5 and L8 were fixed one by one, each in an independent commit; three stale e2e assertions (member-list line format, the `running` predicate, the cost notification box being overwritten) were switched to checks against real on-disk state, and all 29 checks are green. |

> Explicit skip policy in restricted environments: with root + no bwrap there are 3 explicit `SKIP`s (the bootstrap read-only sandbox without `bwrap`, `task-ledger-persist/I1` cannot produce `EACCES` under root, and `黑板：chmod 失败不能让已成功的写入变失败` does not report `EPERM` for `chmod` under root), and the summary line distinguishes passed from skipped (`N passed, M skipped (X total)`) instead of masquerading as `PASS`; on win32 the five POSIX-filename-dependent cases (`worktree：Git 仓库根路径保留尾随空格、换行和回车`, `worktree：前台退出后，尚未退出的 rack 仍占着 checkout`, `代码地图：非 Git 目录也读取含反斜杠的 POSIX 文件名`, `代码地图：-z 输出保留文件名里的反斜杠` and the `黑板：chmod 失败…` above) are likewise explicitly `SKIP`; normal environments pass everything.
