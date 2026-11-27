# pi-steward 设计定稿（v0.5）

本文件是这一轮讨论的结论汇总，按它实现。改动一律 commit 到本地，**不 push**。

## 一句话定位

前台 pi 会话就是用户的"中间人"：用户只跟 boss 说话，boss 管一个层级化的团队（部门 + 主管 + 成员），成员跑在子进程里，产物落 `.pi/steward/`。

## 角色（按工具集区分，不靠 prompt 自律）

| 角色 | 工具集 | 职责 |
| --- | --- | --- |
| boss | 前台会话，全套工具 | 评估难度、组建团队、拆活、派活、验收；**不强制拦截**，但"亲自动手"必须可见 |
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

三层：`boss → manager → worker/reviewer/planner`。扁平模式保留（部门只是标签，不招 manager 时成员直接对 boss）。manager 能派活但只能派给本部门成员；越界派活报错并在面板提示。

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

进入 steward 模式时，通过 `context_with_system` 在请求尾部注入一段状态块（`role:"custom"`、`display:false`，每次请求重放、不持久化）：

```
[STEWARD ACTIVE task=… team=0 running=0 planned=no]
<objective>…</objective>
[TEAM]
（还没有成员）
[NOW]
草案期：hire / talk 被拦着，write / edit 也被拦。bash 还能用：命令一律套进只读沙箱跑…
先把情况和资料摸清（先调研），然后出编制计划——要谁、各干什么、分几步、怎么验收——调 propose_plan。
```

首轮要求 boss 先调研再出编制计划（招谁、干什么、怎么验收）再动手。**草案确认之前，`write`/`edit` 一律被拦**（`runtime.blockedFromEditing()`，`tool_call` 钩子经 `draftToolGate()` 返回 `block`）；`bash` 走 `runtime.shellGate()`：沙箱可用时**每一条**命令都换成**只读沙箱**跑（`bwrap --ro-bind / /`，整个文件系统只读、`/tmp` 换 tmpfs），调研照常出结果但写不动文件。为什么不再靠黑名单：`find`/`fd`/`rg`/`sort`/`less`/`git grep` 每个都带能写文件或执行命令的开关（`fd -x`、`rg --pre`、`find -fls`、`sort -oFILE`、`less -o`、`git grep -O`），而且审计已实测打穿 —— 沙箱不可用时**退回严格白名单**（`isReadOnlyCommand()`，只放行明显只读命令，其余一律拦）。`powershell` 在 Windows 上没有 bwrap，只走白名单那一档。计划确认之后，boss 可以自己干低风险小任务（草案里 `members` 为空 + 步骤 `owner: boss`），这时自干不再亮红灯、不进报告计数；确认过计划后仍保留计数的是「计划外的零散动作」。

实现见 `src/workflow/inject.ts` 的 `buildStewardContext()` / `escapePromptPayload()`，注入点在 `src/extension/steward.ts` 的 `context_with_system` 处理器。
状态块形状：

```
[STEWARD ACTIVE task=… team=N running=M planned=yes]
<objective>…</objective>
[TEAM]
- 阿岩(w1) · worker/docs · running · 正在 edit · t-2026…(改 README 的错字)
[BOARD]
<board>…</board>
[NOW]
现在没有人干活：要么 talk 派活，要么收尾并调 finish。
```

计划允许 `members` 为空：`[TEAM]` 段只写「（还没有成员）」，`[NOW]` 直接说「这一单由你自己做完」——
不再催招人（`planIsSoloOnly()` 管这条判断）。

## 命名

- `name`：稳定 ASCII id（文件目录名、会话文件名），如 `w1` / `docs`。
- `codename`：用户与 boss 真正叫出口的名字（阿岩 / 小满 / 老陈）。必须像人名，岗位名（worker/docs/fixer/dev）直接打回。
- 面板与对话里一律用 codename；文件系统一律用 name。

## 批量招人/开除

- `hire({ members: [{name, codename, role?, department?}, …] })`
- `fire({ names: [...] })`
- 审批：**按批次总量算一次阈值**（如 3→6，+100%），弹一个框列出整批人，一次决定。
- **初始团队（空团队第一批）一定弹框**：团队组建是用户拍板的事。早期版本把空团队当"开张免审"，
  结果模型一个框都没弹就上线三个成员（用户实测反馈）。判定见 `src/team/hire.ts` 的 `current === 0` 分支。
- 硬上限仍然按人算，超了整批拒绝并说明。

## 界面

**整屏幕框**：上沿一行、左右两条竖线、下沿一行，把聊天区、编辑器、成员面板全包进去。

- **上沿**：`TUI.showOverlay` 画 `┏ steward · <任务> ━━━ esc 退出 ┓`（`width:"100%"`, `row:0`, `maxHeight:1`）。
  注意：**不能用 `setHeader`** —— header 是会话开头的横幅，聊天内容一滚就出可视区（实测裸 pty 里 `┏` 出现 0 次）；
  **也不能用 `setWidget`** —— widget 只能贴在编辑器上下，包不住聊天区。
- **两侧竖线**：两条 `width:1` 的 overlay（`col:0` / `col:"100%"`，`row:1` 起，高度 `rows-2`，`nonCapturing`）。
  为什么必须拆成三条窄 overlay：overlay 只覆盖它自己那几行，**压不住编辑器**——整块全屏 overlay 放到最上层，
  编辑器那几行仍然漏出来（实测）。窄条只盖 1 列，不挡输入也不抢焦点。
  实现：`src/tui/frame.ts` 的 `StewardFrame`（`mount/sync/clear`，按 `columns x rows` 签名重挂，窗口变化自动跟上）。
- **底部**：`setFooter` 常驻 `┗━ steward · N 成员 · M 运行中 ━━━ esc 退出 ┛` + 成员面板（codename / 部门 / 状态 / 当前工具）。
- **编辑器**：accent 边框（注意 `setCustomEditorComponent` 会覆盖 `borderColor`，需在 factory 里重设）。
- 退出模式时 `frame.clear()` 拆掉三条 overlay；`setFooter(undefined)` 还原底部。
- `esc` **无条件退出模式**，后台任务继续跑完，报告照旧写。

## 命令

- `/steward <任意文字>`：首词不是子命令就当任务，进入模式并派活。
- 子命令：`start` / `init` / `attach` / `exit` / `status` / `hire` / `fire` / `cost`。
- `/steward cost`：每个成员累计 token / 费用（usage 从 rack 的 `getSessionStats()` 透传上来；
  注意 pi 的 `cost` 是**一个美元数**，不是分项对象——早期实现按对象写入，导致 team.json 里全是 0）。

命令路由实现：`src/extension/steward.ts` 的 `SUBCOMMANDS` 白名单，首词命中才当子命令。

## 共享黑板

`.pi/steward/board.md`：boss 写目标 / 约束 / 进度，成员只读；每次派活自动把当前黑板带上。

## boss 权力边界

boss 的权力边界分两层：

- **计划前**：草案期 / 取消后拦 `write` / `edit`（`runtime.blockedFromEditing()`），`hire` / `talk` 同样被拦；`bash` 走 `shellGate()`——沙箱可用时全部套只读沙箱（`bwrap`）跑，沙箱不可用则只放行白名单（降级）。
- **计划后**：低风险小任务由 boss 自干（草案 `members: []`），不亮警示、不计数；无计划约束的零散动作仍然在面板亮一行 `! boss 亲自动手：edit README.md` 并进报告计数。
- 报告里带计数；提示词写明：用户是唯一权威，任何自认为不可逆的动作先问用户。

## 不在本轮范围

给每条聊天消息加左右竖线（会破坏 markdown，且 chatContainer 是私有字段）、`/steward log`、`/steward pause`、`/steward tell`、reviewer 自动必审。
