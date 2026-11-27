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
- **只读是约定，不是沙箱（已接受风险）**：reviewer / manager 的白名单里有 `bash`，而 `bash` 能改文件，所以工具表只表达「按职责不该改」，不构成强制隔离。审查需要跑测试，所以这个口子故意留着；跑不可信代码时用一次性 clone / 容器，重要分支先提交再用 `git diff` 兜底。
- reviewer / planner 可以越级上报（`report({ to: "boss", text })`），不经 manager。
- 审查是**选审**：boss 派活时决定要不要 reviewer，不要就在报告里写一句"没审，因为…"。

## 层级

三层：`boss → manager → worker/reviewer/planner`。扁平模式保留（部门只是标签，不招 manager 时成员直接对 boss）。manager 能派活但只能派给本部门成员；越界派活报错并在面板提示。

## 团队初始化（仿 /goal）

进入 steward 模式时，通过 `context_with_system` 在请求尾部注入一段状态块（`role:"custom"`、`display:false`，每次请求重放、不持久化）：

```
[STEWARD ACTIVE task=… team=0]
<objective>…</objective>
<team>（空）</team>
<next>先评估难度：如果任务需要改文件，必须先 hire 组建团队再 talk 派活。</next>
```

首轮要求 boss 先出编制计划（招谁、干什么、怎么验收）再动手。boss 亲自动手时（`write`/`edit`/`bash`/`powershell`）：
底框状态行亮 `! boss 亲自动手：edit README.md`（15 秒后消失），报告里记 `- boss 亲自动手: N 次`，下一轮注入的 `<next>` 点名。**不拦工具**。

实现见 `src/workflow/inject.ts` 的 `buildStewardContext()` / `escapePromptPayload()`，注入点在 `src/extension/steward.ts` 的 `context_with_system` 处理器。
状态块形状：

```
[STEWARD ACTIVE task=… team=N]
<objective>…</objective>
<team members=N running=M>- 阿岩(w1) · worker/docs · running 正在 edit README.md</team>
<board>…</board>
<next>…</next>
```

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

boss 可以做任何事（不拦工具），但"亲自动手"必须可见：

- 面板亮一行 `! boss 亲自动手：edit README.md`。
- 报告里带计数。
- 提示词写明：用户是唯一权威，任何自认为不可逆的动作先问用户。

## 不在本轮范围

给每条聊天消息加左右竖线（会破坏 markdown，且 chatContainer 是私有字段）、`/steward log`、`/steward pause`、`/steward tell`、reviewer 自动必审。
