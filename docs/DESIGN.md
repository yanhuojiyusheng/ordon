# pi-steward 设计定稿（v0.5）

本文件是这一轮讨论的结论汇总，按它实现。改动一律 commit 到本地，**不 push**。

## 一句话定位

前台 pi 会话就是 boss。boss 必须组建并管理团队，也可以亲自承担各环节的工作。用户通常与 boss 交流，也可以直接与成员交流。成员会话在子进程里运行，团队状态和报告存放在 `.pi/steward/`。

## 角色（按工具集区分，不靠 prompt 自律）

| 角色 | 工具集 | 职责 |
| --- | --- | --- |
| boss | 前台会话，全套工具 | 调研、组建团队、亲自执行或分工派活，验收并交付 |
| manager（部长） | read/grep/find/ls/bash + talk/hire/fire/note/report（**无 write/edit**） | 部门负责人：收 boss 的活、拆给本部门成员、向上汇报 |
| worker | read/write/edit/grep/find/bash/ls + report | 干活 |
| reviewer | read/grep/find/ls/bash + report | 只读 + 跑测试，**不能改文件**；可选审查，必说明理由 |
| planner | read/grep/find/ls + report | 只读出计划；**可越级上报**给 boss（绕过 manager） |

规则：
- **回执逐级回**：谁派的活，回执先回给谁（`replyRoute()` 按 `PendingTask.assigner` 算）——
  boss 派的回到 `[reply from X]` 对话；manager 派的回到该主管会话（`pool.insert`，followUp：主管空闲时当场醒来汇总），由它汇总后上报。
  派活人中途被开除时退回 boss，不留悬空回执。
- **只读是约定，不是沙箱（已接受风险）**：reviewer / manager 的白名单里有 `bash`，而 `bash` 能改文件，所以工具表只表达「按职责不该改」，不构成强制隔离。审查需要跑测试，所以这个口子故意留着；跑不可信代码时用一次性 clone / 容器，重要分支先提交再用 `git diff` 兜底。
- 越级上报（`report({ to: "boss", text })`）只给 reviewer / planner；其他角色填了 `to: "boss"` 也照样逐级（`canEscalate`）。
- 审查是**选审**：boss 派活时决定要不要 reviewer，不要就在报告里写一句"没审，因为…"。

## 层级

三层：`boss → 部长 → worker/reviewer/planner`。**部门必须有部长**，部长由 boss 建部时指定（`/steward dept new <部门> <部长>`），
只能管本部门成员；越界派活报错并在面板提示。部门及成员归属跨任务保存（`team.json` 的 `departments`），
**不在任何部门 = 直属 boss**（`department: ""`）：它们直报 boss，也没有管理权。

- **只有 boss 能建部、换部长**：部长凭空造部门就是扩权。建部必须带一名**已在岗**的成员当部长
  （`createDepartment()` 会拒「没有成员」）。
- **部长离任**：部门留着但进入「部长空缺」（`vacancies()` / `/steward dept` 会标出来），
  boss 用 `/steward dept lead <部门> <成员>` 补任，或后续 `suspend` 解散。空缺期间成员的上报回落到 boss，
  面向该部门的汇报与回执先按部门落盘，补任后按序交接（见 `src/workflow/handover.ts`）。
- **交接为什么落盘而不是退回 boss**：一份「改完了，diff 在这儿」的回执退给 boss 也算不丢，但新部长上任时
  手上什么都没有，只能重问一遍。`fire()` 在删人之前先记下「这个部门的部长离任了」（判据是成员自己的
  `department` + 该部门 `manager` 是否等于他，只看后者会被合并写后的空索引骗过），之后 `deliverReceipt()` /
  `deliverReport()` 找不到收件人就 `push()` 进 `handover.json`；`appointManager()` 补任时 `drain()` 按
  `at` 顺序取走、逐条 `pool.insert` 交给新部长，交完即清（重启后照样有效）。
- **老数据迁移**：`general` 曾是兜底部门，既表示「默认分组」又表示「没有部门」。加载时
  `migrateDirect()` 把它迁成直属 boss，之后层级不再含糊。

## 并行写与隔离

同一目录里的多个写任务会互相踩对方的半成品 diff，所以**并行**写任务各占一份临时 git worktree（`src/workflow/worktree.ts`）：

- 判定（`needsIsolation()`）：非 git 仓库或 detached HEAD → 不隔离；只有一个写任务 → 不隔离；两者都不满足才建。
- 建（`createWorktree()`）：从当前分支切出 `steward/<taskId>` 到 `.pi/steward/worktrees/<taskId>`。手工调用（`/steward worktree`）时主目录有已跟踪文件的未提交改动就直接拒绝（不 stash、不覆盖）；并行派活时带 `allowDirty`，因为第一个写者可能已经把主目录改脏了——那时拒绝只会把后来者也塞回主目录抢同一批文件。worktree 从 HEAD 切出，主目录里未提交的改动不会被带走，合并冲突交给 git 判并留现场。
- 跑：成员 session 的 `cwd` 换成 worktree（`RackProcess.setDir()`；`rack.ts` 发现 cwd 变了就重建 session）。
- 验收：`mergeWorktree()` 先把 worktree 里的改动落成一次提交，再在主目录 `git merge --no-ff`；成功后 `removeWorktree()` 删目录与分支。
- 冲突：**不 abort**，worktree、分支与主目录里的冲突标记都保留，`conflicting` 列出冲突文件给回执。
- 入口：boss 的 `/steward worktree list|show|merge|drop`。
- 回执投递：回给主管的回执走 `pool.insert`（followUp），空闲主管会立刻醒来汇总；`pool.say` 只写不醒，用它会让人误以为回执丢了。

为什么不是「写任务就隔离」：多一份 checkout 有代价（成员看不到主目录的新提交、多一份要清理的目录），单人/串行时它只降低效率。

## 团队初始化（仿 /goal）

进入 steward 模式后，`context_with_system` 将状态块放在对话开头。状态块是 `display:false` 的 `custom` 消息，随请求重放。

```
[STEWARD ACTIVE team=0 running=0 planned=no]
<objective>
…
</objective>
[NOW]
草案期：hire / talk 被拦着，write / edit 也被拦。bash 还能用：命令一律套进只读沙箱跑…
团队为空：把首批拟聘成员和各自职责写入编制计划，等用户确认后再申请组队。
```

首轮要求 boss 先调研再出编制计划（招谁、干什么、怎么验收）再动手。**草案确认之前，`write`/`edit` 一律被拦**（`runtime.blockedFromEditing()`，`tool_call` 钩子经 `draftToolGate()` 返回 `block`）；`bash` 走 `runtime.shellGate()`：沙箱可用时**每一条**命令都换成**只读沙箱**跑（`bwrap --ro-bind / /`，整个文件系统只读、`/tmp` 换 tmpfs），调研照常出结果但写不动文件。为什么不再靠黑名单：`find`/`fd`/`rg`/`sort`/`less`/`git grep` 每个都带能写文件或执行命令的开关（`fd -x`、`rg --pre`、`find -fls`、`sort -oFILE`、`less -o`、`git grep -O`），而且审计已实测打穿 —— 沙箱不可用时**退回严格白名单**（`isReadOnlyCommand()`，只放行明显只读命令，其余一律拦）。`powershell` 在 Windows 上没有 bwrap，只走白名单那一档。

**必须组建团队**。花名册为空时，计划列出首批拟聘成员。计划确认后，首次雇佣另行审批，成员入册后再实施。已有团队跨任务复用，扩编按阈值审批。**boss 可以亲自执行**任何环节的工作，也可以在确认范围内自行处理发现的问题。已有团队且本次步骤都由 boss 承担时，计划可以写 `members: []`，负责人仍写 `boss`。

实现见 `src/workflow/inject.ts` 的 `buildStewardContext()` / `escapePromptPayload()`，注入点在 `src/extension/steward.ts` 的 `context_with_system` 处理器。
状态块形状：

```
[STEWARD ACTIVE team=1 running=0 planned=yes]
<objective>
…
</objective>
[TEAM]
- 阿岩(w1) · worker/docs · idle
[BOARD]
<board>
…
</board>
[NOW]
按已确认的计划亲自执行或用 talk 派活，完成并验收后调用 finish。
```

`[NOW]` 根据花名册和计划确认状态给出下一步。已确认计划而花名册为空时，提示先完成首次雇佣。

## 命名

- `name`：稳定 ASCII id（文件目录名、会话文件名），如 `w1` / `docs`。
- `codename`：用户与 boss 真正叫出口的名字（阿岩 / 小满 / 老陈）。必须像人名，岗位名（worker/docs/fixer/dev）直接打回。
- 面板与对话里一律用 codename；文件系统一律用 name。

## 批量招人/开除

- `hire({ members: [{name, codename, role?, department?}, …] })` —— `department` 留空 = 直属 boss；
  进一个还不存在的部门时要么只招一个人（先落位，部长等补任），要么同批带 `role: "manager"` 的部长
  （`checkDepartments()` 把关）
- `fire({ names: [...] })`
- `/steward dept`、`/steward dept new <部门> <部长>`、`/steward dept lead <部门> <成员>`
- 审批：**按批次总量算一次阈值**（如 3→6，+100%），整批人一起批，一次决定。
- **初始团队（空团队第一批）一定审批**：团队组建是用户拍板的事。早期版本把空团队当"开张免审"，
  结果模型一个框都没弹就上线三个成员（用户实测反馈）。判定见 `src/team/hire.ts` 的 `current === 0` 分支。
- **审批是落盘的申请，不是弹框**：需要审批时 `hire()` 把申请写到 `.pi/steward/approval.json`
  （`src/team/approval.ts` 的 `HireRequest`：`pending` / `approved` / `rejected`）并立刻返回，
  用户用 `/steward approve` / `/steward reject` 处理。为什么不用 `ctx.ui.confirm`：那个框有 300s
  超时（人不在电脑前就变成默认拒绝）、只活在当前进程（Pi 一重启申请就没了）、也表达不了整批名单。
  现在**等多久都行**，切会话/重启都还在；只有 `approveHire()` 落地时才按当时的花名册复核额度与重名。
- 首批未入册时门禁分两半：`hireBlock()` 放行 `hire`（它正是"去申请组队"的动作），
  `blockedByDraft()` / `blockedFromEditing()` 继续拦 `talk`、写文件、`finish`。
- 硬上限仍然按人算，超了整批拒绝并说明。

## 暂离、解散与召回

`fire` 从「销毁」改成「暂离」，因为实测里用户最常想的是「先让这个人停手，等我确认完再说」，
而销毁意味着重新招人时记忆全丢、代号还得重挑。

- **暂离**（`fire`）：`collectArchive()` 先读**还没停**的现场（`pending` 里该成员的 running / 排队任务 +
  已出报告的摘要），`stopMemberWork()` 再 `pool.abort` 并清掉 `pending` / `writers` 里的在途登记，
  然后才 `fireMembers()`。顺序反了归档里就只剩「已停止」四个字，交接等于没写。
- **归档**：`src/workflow/suspend.ts` 写到 `.pi/steward/archive/<name>-<ISO>.md`，写出人、部门、代号、
  召回截止、会话文件、停下时手上的活、已出报告；整部门解散多写一份 `dept-<name>-<ISO>.md`。
- **召回窗口**：`Team.recalls: RecallEntry[]` 存整份 `Member` 快照 + `firedAt` / `deadline`。
  存快照而不是只存名字，是因为召回要恢复的是**同一个人**（原代号、原角色、原部门、同一份会话文件）；
  只留名字等于重招一个新人。截止点按实际时间算，随项目保存，重启后 `start()` 里 `expireRecalls()` 再判一次。
- **召回**（`recall()`）：只校验 `maxTeamSize` 硬上限，不走审批 —— 召回人数不会超过上限，再让用户点一次没有意义。
  单独召回时部门若已解散，人回「直属 boss」；整部门召回时**先按原部门名把部门壳子立起来**，再按「部长先、
  工人后」放人（`restoreMember()` 只有 manager 会重建部门，工人先恢复时他的部门「还不存在」就会被判成直属 boss，
  归属于是取决于名字排序 —— 审计用 worker `a1` + manager `z1` 复现过）。缺部长时提示 `/steward dept lead`。
- **召回即复任**：召回来的人若恢复了部长身份，`recall()` 当场把 `handover.json` 里该部门积压的消息按到达顺序
  投给他（`drainHandover()` → `pool.insert`）。只有补任才交等于「人回来了、活没交」，而交接本只有补任时会清。
- **合并写的反向记号**（踩过的坑）：`mergeTeam()` 是并集语义，删除动作在合并时会被磁盘旧数据带回来。
  所以每个「显式消失」都必须留记号：`recalls`（谁被暂离）、`revived`（谁被召回，让墓碑让位）、
  `archived`（谁已逾期离职，不能被合并写复活）、`dissolvedDep`（哪个部门被解散）。少一个就会出现
  「召回后被再删一次」「过期的人又回来」「解散的部门又出现」。

## 界面

**没有整屏框，也不接管页脚**。用户是借着 pi 的原生页脚确认「我在哪个模式、花了多少 token、上下文还剩多少」的；
早先那一版用三条 overlay（上沿 + 左右竖线）加 `ctx.ui.setFooter()` 把屏幕包成粗框，页脚就被盖掉了 ——
边框本身不携带任何信息，代价却是丢掉全局状态，所以整块拆掉。

- **状态条**：`ctx.ui.setWidget("steward-panel", …, { placement: "aboveEditor" })`，第一行恒为
  `─ steward · 对话对象 <boss|代号(名)> · N 人 · M 运行 ───── esc 退出 ─`（`src/tui/frame.ts` 的 `rule()`；
  中文按 2 列算宽度，超宽先各留一半再裁）。
- **任务名**走 `ctx.ui.setStatus("steward", …)` 那一行（`steward · N 成员 · M 运行中 · 对话对象 X · <任务>`）：
  面板第一行塞不下它，而「这轮在干什么」是用户最常确认的东西。
- **boss 视图**：状态条之下最多 `MAX_RUNNING_ROWS = 2` 行运行成员（每行一个：代号 + 当前工具 + 最新一句），
  多出来的写 `… 另有 N 人在跑（/steward status 看全部）`。面板一旦变成名单就会把聊天区挤掉。
- **成员视图**（`/steward switch <name>`）：头部 `● 代号(名) · role/部门 · 状态 · 工具`，接着
  `FOCUS_WINDOW_ROWS = 8` 行实时日志（`focusWindow()` 往上滚，正在写的那行用 `▸ ` 标，首行带 `↑ N 行`），
  再一条分隔线与「其他人一行概览」。**固定行数**：行数一变 alt-screen 就要整屏重排，屏幕会闪。
- **窄窗口**（`< NARROW_COLUMNS = 60`）：只留状态条那一行 —— 先保住「在跟谁说话、几个人在动」。
- **编辑器**：accent 边框（`setEditorComponent`；注意自定义 editor 会覆盖 `borderColor`，要在 factory 里重设）。
- 退出模式：`setWidget(undefined)` + `setStatus(undefined)` + 还原原编辑器；不碰 footer（本来就没改过它）。
- `esc` **无条件退出模式**，后台任务继续跑完，报告照旧写。

## 命令

- `/steward <任意文字>` 在首词未命中子命令时进入模式并发起新任务。
- 子命令：`start` / `init` / `attach` / `exit` / `status` / `hire` / `fire` / `cost`。
- `/steward cost`：每个成员累计 token / 费用（usage 从 rack 的 `getSessionStats()` 透传上来；
  注意 pi 的 `cost` 是**一个美元数**，不是分项对象——早期实现按对象写入，导致 team.json 里全是 0）。

命令路由实现：`src/extension/steward.ts` 的 `SUBCOMMANDS` 白名单，首词命中才当子命令。

## 共享黑板

`.pi/steward/board.md`：boss 写目标 / 约束 / 进度，成员只读；每次派活自动把当前黑板带上。

## boss 权力边界

boss 的权力边界分两层：

- **计划前**：草案期 / 取消后拦 `write` / `edit`（`runtime.blockedFromEditing()`），`hire` / `talk` 同样被拦；`bash` 走 `shellGate()`——沙箱可用时全部套只读沙箱（`bwrap`）跑，沙箱不可用则只放行白名单（降级）。
- **计划后**。boss 可以亲自执行计划内的步骤。`shouldWarnSelfEdit()` 只在允许修改且没有已确认计划时触发面板提示和报告计数。
- 报告里带计数；提示词写明：用户是唯一权威，任何自认为不可逆的动作先问用户。

## 不在本轮范围

给每条聊天消息加左右竖线（会破坏 markdown，且 chatContainer 是私有字段）、`/steward log`、`/steward pause`、`/steward tell`、reviewer 自动必审。
