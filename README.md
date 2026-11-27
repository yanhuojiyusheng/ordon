# pi-steward

给 [pi](https://pi.dev) 用的多智能体协同插件：前台会话就是 boss，手下是一支跑在子进程里的团队。

Status: **v0.5.0** — 层级化团队（boss → 部长 → worker/reviewer/planner）、成员带代号、批量招人开除、共享黑板、每轮状态注入、**单行状态条**界面（不画整屏框、不接管页脚）、`/steward <任意文字>` 发起任务、`/steward cost` 看花费，以及 **编制计划门控**：先 `propose_plan` 交计划并由用户确认，才允许招人派活。状态目录在 `.pi/steward/`。

## Install

```bash
pi install ./pi-steward        # 或：pi -e ./pi-steward
```

## 用法

```bash
/steward 修复 README 里的错字   # 首词未命中子命令时，整串作为新任务
/steward start                  # 只进模式，不给任务
/steward init                   # 生成 .pi/steward/agents/boss.md（可改）
/steward                        # 等同 attach：挂上面板，不动当前任务
                                 # （attach 不会再清掉上沿的任务标题；要换任务用 /steward <新任务>）
/steward status                 # 一行一个成员（代号 · 角色/部门 · 状态 · 当前工具）
/steward hire w1:阿岩 --部门 docs  # 手册招人；boss 自己也能用 hire 工具批量招（草案确认后）
/steward fire w1                # 开除；会话文件保留作审计，同名再招是新人（代次+1）
/steward cost                   # 每成员累计 token 与费用
/steward delivery steer|queue   # 成员回执怎么回到 boss：立即插进当前回合 / 等这轮跑完（默认 steer）
                                 # 参数写错只提示当前值与用法，不会把半截词写进配置
/steward clear                  # 清空本目录的全部 steward 状态（团队/会话/报告/笔记/黑板/计划），需确认
/steward switch 小满(name)       # 换成直接跟某个成员说话（UI 变绿、标题跟着换）；认代号，也认内部 name
                                 # 代号重名时报错并让你改用 name（不会替你挑人）
/steward switch boss            # 切回老板
/steward plan                   # 看当前草案 / 已确认计划的完整正文（计划太长时看这个）
/steward worktree               # 并行写任务的隔离 checkout：list / show <taskId> / merge <taskId> / drop <taskId>
/steward exit                   # 退出模式（esc 也行，随时按随时退）
```

进入模式后所有输入都直接给 boss。退出后 boss 仍然在线、后台活继续跑完，报告照写。

## 先调研、再计划、确认后动手

boss 接到任务后先调研并提交编制计划。空团队的首次任务按下面的顺序开始。

```
/steward 修复 README 里的错字
  ↓ 草案期：write / edit、hire / talk 被硬拦；bash 一律套只读沙箱跑（能调研、写不动文件）（先调研）
propose_plan({ members:[{name:"w1",codename:"阿岩",responsibility:"改 README"}],
               steps:[{title:"改错字",owner:"w1",done:"recieve → receive"}],
               acceptance:"diff 只有一行" })
  ↓ 弹框
┏ 编制计划 · 待确认 ━━━━━━━━━━━━━━━━━━━━━━━━┓
┃ 成员（1）：阿岩(w1) · worker/boss 直属     ┃
┃ 计划（1 步）：1. 改错字  @w1               ┃
┗━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━┛
  ❯ 确认开工   继续聊（Esc）   取消
  ↓ 确认后写 .pi/steward/plan.md
  ↓ hire 提交首批雇佣申请（落盘 approval.json，无时限）
  ↓ 用户 /steward approve 批准 → 成员入册
  ↓ 入册后按计划执行（boss 也可以亲自干）
```

- **计划只给 boss 看**：`planContext()` 进的是 boss 每轮的注入块；成员收到的仍然只是 `talk` 派给它的那段话。
- **硬拦而不是软提示**：草案期里 `hire` / `talk` 直接返回「先调 propose_plan」，`write` / `edit` 以及**会写文件的** `bash` / `powershell` 命令被 `tool_call` 钩子 `block`（`runtime.blockedFromEditing()`）——
  只拦招人和派活是漏的：只想清楚了要做什么的 boss 会顺手改文件。
- **bash 交给内核，不靠字符串黑名单**：调研全靠 `bash`（`git log`、`git diff`、`rg`、`ls`、`pnpm typecheck`），一刀切会把调研也堵死。`runtime.shellGate()` 只有一种判法：
  沙箱可用 → **每一条** shell 命令都换成只读沙箱（Linux 的 `bwrap --ro-bind / /`）跑：整个文件系统挂只读、`/tmp` 换 tmpfs，命令照常出结果但写不动任何东西。
  白名单（`src/workflow/readonly.ts` 的 `isReadOnlyCommand()`）**不做快速通道**：它只认命令名和常见参数，认不出 `git grep -O'cmd'`、`less -o FILE`、`rg --pre`、`fd -x`、`find -fls`、`sort -oFILE` 这些藏在参数里的写/执行能力（审计就是拿这些打穿的），为毫秒级开销留一条旁路不值得。
  沙箱不可用（非 Linux / 没装 bwrap / 容器禁 user namespace）→ **退回严格白名单**：只放行明显只读命令（`isReadOnlyCommand()`），其余一律拦。降级是安全的，不会因为没沙箱就敞开门。
- **必须组建团队**。花名册为空时，计划列出首批拟聘成员和分工。计划确认后用 `hire` 申请首次雇佣，成员入册后再实施；**审批没有时限**，切会话、重启 Pi 都不影响，用户回来批了才算数。已有团队跨任务复用，新增成员按阈值审批。
- **boss 可以亲自执行**。计划步骤可指定 `owner: "boss"`，boss 可以亲自调研、修改、审查和验证。已有团队且本次任务由 boss 负责时，计划可以填写 `members: []`。确认后执行计划内步骤不会触发 `runtime.shouldWarnSelfEdit()` 对应的提示和计数。
- **Esc = 继续聊**（不是取消）：草案留在会话 entry 与 `.pi/steward/plan.draft.md` 里，改完再交一次即可。
- **取消是终态**：点「取消」后改文件 / hire / talk **仍然被拦**（不是回到「什么都没发生」的 idle）。
  要重新开工得再交一份新草案；草案正文留在 `plan.draft.md` 里，方便说「刚才那版改成 X」。
- **计划太长看不全**：审批框装不下时会多一行提示；`/steward plan` 打印完整草案与已确认计划
  （走 notify，可滚动，不受终端高度截断）。
- 草案同时写进会话的 `custom` entry（`customType: "steward-plan"`），压缩或切树之后还能恢复。

## 直接跟成员说话

`/steward switch <name>` 之后，输入框里的每一句都直接派给那个人（`talk` 的同一套链路：taskId、报告、回执都不变），boss 不再经手。边框由 accent 变绿、上沿标题变成 `steward › 阿岩(w1)`，一眼能看出这句话给谁。

成员之间**只能靠 talk 互通**：worker 没有 talk 工具，只能 `report` 给上级；manager 才有 `talk` 派活给本部门。想绕开层级就直接 switch 过去说。

## 状态块只留一份

`[STEWARD ACTIVE …]` 钉在对话最前面（系统提示之后），一个 run 内冻结、下个 run 重放新状态——不会每个请求都在历史中段多出一份。成员吐字时面板虚影随之刷新（16ms 节流）。

## 回执怎么回来

成员干完活会以 `[reply from 小满] (task …, report …)` 回到**派它干活的那个人**：boss 派的就是 boss 对话，
manager 派的就回到这个 manager 的会话（头行写「汇总后上报 boss」，以 followUp 投进去 —— 主管空闲时会当场醒来汇总，不会只躺着不醒），再由主管汇总后上报。越级直报 boss 只留给
`reviewer` / `planner`（`report({ to: "boss" })`）；派活人中途被开除时回执退回 boss，不悬空。默认 `steer`：**立刻插进当前回合**，
boss 干活时也能当场看到，不会变成一行 `Follow-up: …` 排队提示。想让它更安静就切 `queue`：

```bash
/steward delivery queue   # 等 boss 这一轮结束再给（写进 .pi/steward/config.json，重启仍生效）
/steward delivery         # 不带参数：只打印当前值
```

## 并行写：每个任务一份 checkout

两个写任务同时跑在同一个目录里，会互相踩对方的半成品 diff。所以**并行**写任务会各占一份临时 git worktree：

```
/steward 把 README 和 docs 一起改   →  boss 派出两个 worker（A 先到，B 后来）
  ↓ B 出发时 A 还在写 → B 自动进隔离目录（A 已经开工，仍留在主目录）
worker A：主目录
worker B：.pi/steward/worktrees/t-…/（分支 steward/t-…，从当前分支切出）
  ↓ B 完工，回执里带一行 [worktree] 改动在 xxx，等 boss 验收
/steward worktree show <taskId>     # 验收：看相对基线的 diff 摘要
/steward worktree merge <taskId>    # 合回当前分支，成功后删 worktree 与临时分支
/steward worktree drop <taskId>     # 改动不要了：删 worktree 与分支
```

- **先到的那单留在主目录**：隔离是「后来者让路」——第二个写任务出发时才建 checkout，
  已经在跑的那个不会因为「有人后来」被搬走（搬走会让它正在改的文件凭空消失）。

- **只在并行时才隔离**：只有一个写任务、或者非 git 仓库 / detached HEAD，一律在主目录跑 ——
  多一份 checkout 会让成员看不见 boss 刚提交的东西，没必要。
- **不静默覆盖**：手工建 worktree 时主目录有未提交改动就直接拒绝（不会替你 stash 或覆盖）；并行派活时允许主目录已有改动（第一个写者改的），worktree 从 HEAD 切出，那些改动不会被带走。
- **冲突保留现场**：`merge` 冲突时不 abort，worktree、临时分支与主目录里的冲突标记都留着，
  `merge` 返回里列出冲突文件，由你（或 boss）决定怎么解。
- **审查不隔离**：reviewer 只读、manager 没有 `write/edit`，给它们开 checkout 只是多一堆要清的目录。

## 界面

```
─ steward · 对话对象 boss · 2 人 · 1 运行 ────────────────── esc 退出 ─
  ● 阿岩(w1) · edit README.md · 正在核对第二段…
   … 原生聊天区（表格、代码块、工具调用都还是 pi 原生渲染）…
   ↑15k ↓1.6k R21k CH45.0% $0.048 1.9%/500k (auto)            (magpie)
```

- **不画整屏框、也不接管 footer**：status 行贴在编辑器上方（`setWidget(…, {placement:"aboveEditor"})`），
  pi 自己的页脚（路径/分支/token/上下文/模型）始终露着 —— 早先那一版用整屏 overlay + `setFooter`
  把屏幕包成粗框，页脚就看不见了。聊天区一行不改（逐条消息加竖线会破坏 markdown）。
- 第一行固定是「对话对象 · 团队人数 · 运行数」。任务名在 `setStatus` 那一行（`steward · N 成员 · … · <任务>`）。
- boss 视图在状态条之外最多再加两行运行成员（每行一个：成员 + 当前工具 + 最新一句），
  更多就写 `… 另有 N 人在跑`，完整名单用 `/steward status`。
- 切到某个成员（`/steward switch <name>`）时状态条跟着变，下面铺他的实时日志：固定 8 行、内容往上滚，
  正在写的那一行用 `▸` 标出来。
- 窄窗口（< 60 列）只留状态条那一行：先保住「在跟谁说话、几个人在动」。编辑器换成 accent 边框。
- `esc` **无条件**退出模式，正在跑的活不受影响。
- boss 在没有已确认计划的情况下进行零散修改时，状态行会显示 `! boss 亲自动手：edit README.md`，15 秒后消失。

## 角色（工具集是硬限制，不靠 prompt 自律）

| 角色 | 工具集 | 职责 |
| --- | --- | --- |
| boss | 前台会话，全套工具 | 调研、出编制计划、组建团队、亲自执行或派活、验收交付 |
| manager（部长） | read/grep/find/ls/bash + hire/fire/talk/note/report（**没有 write/edit**） | 带一个部门；只能派活给本部门成员；向上汇报 |
| worker | read/write/edit/grep/find/bash/ls/report | 干活 |
| reviewer | read/grep/find/ls/bash/report | 只读 + 跑测试，**没有写权限** |
| planner | read/grep/find/ls/report | 只读出计划 |

- manager 保留 `bash` 是为了跑测试/看仓库（和 reviewer 同理），但**没有 write/edit**——真要改文件只能派给 worker。

### 只读是约定，不是沙箱（已接受的风险）

`reviewer` 与 `manager` 的工具白名单里**有 `bash`**，而 `bash` 能跑 `printf >> file`、`git checkout`、`rm`——所以「只读」只是**角色约定**（工具表 + prompt），**不是文件系统层面的强制**。任何能让它们跑起命令的提示词注入，都可能让它们改到文件。

我们**故意**保留 `bash`：审查需要跑测试、看 git 历史、读构建产物，去掉它审查就只剩看代码。接受这个风险的后果与建议：

- 后果一：守规矩的 reviewer 不会改文件；不守规矩的（被注入、被自己的好胜心驱使）能改。
- 后果二：多个成员同时跑在**同一个工作目录**里，误改会直接影响别人和你的仓库。
- 建议：跑不可信的活（外部仓库、陌生 prompt）时放进容器/一次性 clone；重要分支先提交再派活，出事能用 `git diff` 看清并回滚。
- 想收紧时改 `src/rack/rack-protocol.ts` 的 `ROLE_TOOLS`（reviewer/manager 去掉 `bash`）——代价是审查只能读、不能跑测试。
- `reviewer` / `planner` 可以用 `report({ to: "boss" })` 越级上报，不经部长。
- 对话与面板里称呼成员一律用 codename；`name` 只出现在文件系统路径里（`.pi/steward/sessions/<name>.jsonl`）。
- 审查是**选审**：boss 派活时决定要不要 reviewer；没审就在报告里写一句「没审，因为…」。
- 部门是**常驻编制**，不是一次任务的分组：成员归属跨任务保留，部门成员由部长管理，部长空缺时部门进入「待补任」状态（离任期间的回执与汇报按部门落盘，补任或召回后按序交接）。

## 落盘脱敏：status 里只有工具名（M13）

`.pi/steward/status/<name>.json` 是明文文件，所以落盘前会剥掉两类东西：

- `currentTool`（人话版，含参数，例如 `bash export TOKEN=… && curl …`）→ 只留 `currentToolName`（`bash`）；
- `lastText` / `recent`（模型原文）→ 全部丢掉。

内存里那份不剥，面板与 `/steward` 状态里照样看得到人话；只有**磁盘**和**每轮注入块**里没有参数。
理由：`bash export TOKEN=…` 等于把密钥写进仓库；注入块每轮都进模型上下文，参数里的用户内容会一路跟着走。

## 命名

每个成员两个名字：

- `name`：稳定 ASCII id（`w1` / `docs`），用于目录与会话文件名。
- `codename`：真正叫出口的人名（阿岩 / 小满 / 老陈）。岗位名（`docs` / `worker` / `fixer` / `dev` 及带 `bot`/数字后缀的变体）**会被打回**。

面板与对话里一律用 codename，文件系统一律用 name。

## 批量招人 / 开除

```jsonc
hire({ members: [
  { name: "w1", codename: "阿岩", role: "worker",   department: "docs" },
  { name: "w2", codename: "小满", role: "reviewer", department: "docs" }
]})
fire({ names: ["w1", "w2"] })
```

- 审批按**批次总量**算一次：3→6 人只批 1 次，申请里列出整批人，一次决定。
- `department` **留空 = 直属 boss**（不进任何部门）。进一个还不存在的部门时，这一批里要么
  只有一个人（它先落位，部长等 boss 补任），要么带一名 `role: "manager"` 的部长。
- 任何一个名字重复、代号是岗位名、或超硬上限（默认 30）都会**整批拒绝**，不做半批。

### 部门

部门跨任务常驻，只有 boss 能建，且**建部必须带部长**（部长必须是已在岗的成员）：

```
/steward dept                          # 列部门 + 直属 boss 的成员
/steward dept new docs 阿管             # 建部「docs」，阿管任部长（同时升为 manager）
/steward dept lead docs 阿贰            # 部长离任后补任
```

- 部门的成员由部长管理（派活、开除、写笔记都限本部门）；**不在任何部门 = 直属 boss**，
  部长管不到它们，它们也没有管理权。
- 部长离任后部门留着但「部长空缺」（`/steward dept` 会标出来）：空缺期间发给他的主动汇报和
  他派出去的活的回执都按部门存进 `.pi/steward/handover.json`（回执上会写「存到哪个部门、哪条 id」），
  补任后按到达顺序交给新部长；重启后照样有效，交完即清。
- 员工提示词首行写明归属（`你是「docs」部门的成员。` / `你是 boss 直属的成员。`）。
- 老花名册里的兜底部门 `general` 会在加载时迁成「直属 boss」（`migrateDirect()`）。

### 暂离、解散与召回

`fire` **不是销毁**，是暂离：人停手、任务停、现场写进归档，30 分钟内可以召回。

```
/steward fire 阿岩              # 暂离一个人；返回归档文件路径
/steward dept suspend docs      # 整个部门暂离；返回 dept-docs-<时间>.md
/steward recall                 # 看还有谁在召回窗口里（剩几分钟）
/steward recall 阿岩            # 召回一个人（恢复原 role/部门/代号/会话文件）
/steward recall --dept docs     # 整个部门召回
```

- 归档写在 `.pi/steward/archive/`：每个成员一份，列出**停下时手上的活**（running / 排队 / 已出报告 + 报告摘要）、
  会话文件与召回截止时间。解散部门时多一份整部门清单。
- 运行中与排队中的任务在暂离那一刻就停（`stopMemberWork()`），不再有新回执。
- **30 分钟按实际时间算**，截止点随项目保存（`team.json` 的 `recalls`）；逾期自动离职，归档与历史报告仍可查。
- 召回**只校验在岗人数硬上限**（默认 30），不再走审批；恢复的是同一个人：原代号、原角色、原部门、
  同一份会话文件（接着上次的记忆）。单独召回时原部门已解散的话，人回「直属 boss」。
- 整部门召回时部长一并回来；部长在那 30 分钟里已被彻底注销的，`/steward dept lead <部门> <成员>` 补任。

## boss 用的工具

| 工具 | 作用 |
| --- | --- |
| `hire({ members: [...] })` | 批量招人；整批只审批一次。需要审批时先落一份待处理申请（`/steward approve` / `reject`），入册后才放行实施 |
| `fire({ names: [...] })` | 批量暂离（不是销毁）：任务立刻停、现场写进 `.pi/steward/archive/`，30 分钟内可 `/steward recall`；逾期才真离职 |
| `talk({ target, text, needReply? })` | 派活。**立刻返回 taskId 不阻塞**；报告写到 `.pi/steward/reports/<taskId>.md`，结果以 `[reply from <codename>]` 回到派活人（boss 派的回对话，manager 派的回主管会话） |
| `note({ name, content })` | 写交接笔记到 `.pi/steward/notes/<name>.md` |
| `board({ content? })` | 读写共享黑板 `.pi/steward/board.md`（不传就读） |

成员侧另有 `report({ text, to? })`：默认交给直属上级；`to: "boss"` 只有 `reviewer` / `planner` 能真越级，其他角色照样逐级走。

## 状态注入（仿 pi-goal-x）

`context_with_system` 将 `display:false` 的状态消息放在对话开头，供 boss 读取。状态消息不落盘。

```
[STEWARD ACTIVE team=2 running=0 planned=yes]
<objective>
修复 README 里的错字
</objective>
[TEAM]
- 阿岩(w1) · worker/docs · idle
- 小满(w2) · reviewer/docs · idle
[BOARD]
<board>
# 目标 …
</board>
[NOW]
按已确认的计划亲自执行或用 talk 派活，完成并验收后调用 finish。
```

有任务且花名册为空时，`[NOW]` 会提示 boss 在编制计划中列出首批拟聘成员。计划确认后仍为空时，会提示按计划申请首次雇佣；申请提交后提示「正在等用户批准，现在只做调研」。已有团队时，boss 按已确认的计划亲自执行或派活。用户任务会被 `<objective>` 包裹并转义 `& < >`，防止任务文本提前闭合标签。

## 架构

- **前台即 boss**：不为 boss 另开 session。`before_agent_start` 在模式内把 `agents/boss.md` 追加进系统提示，退出即恢复。
- **rack 子进程**：每 `rackSize`（默认 6）个成员共享一个 `pi` 子进程，每个成员是进程内一个 `AgentSession`（实测每 session 约 +13MB PSS，而独立进程约 193MB）。进程存活时多个成员并发干活。
- **崩溃自愈**：rack 被 kill 后成员 `dead → idle`，进程自动重拉、按 session 文件重放（含角色与专属 prompt），未跑完的活重试同一 taskId（不重复跑）。
- **招人审批**：增幅 >30% 或总数 >8 需要用户批准。需要审批时 `hire` 不弹框，而是把申请写到 `.pi/steward/approval.json` 并立刻返回；用户 `/steward approve` 通过、`/steward reject` 拒绝。**没有超时**——人不在电脑前、切了会话、重启了 Pi，申请都还在，回来批了才算数。「≤30% 且总数 ≤8」的小额度仍直接入册（没有任何要人等的东西）。
- **插入而不是排队**：派活走 `streamingBehavior:"followUp"`。成员正在跑上一轮时，新活插进它当前回合的队列，当前回合一结束就接着做，不会干等到前一条任务整条跑完；成员空闲时立刻开跑。每条活的答复按「它投递之后那段消息」切出来（`scripts/insert-probe.mjs` 实测：连发两条，各拿各的答复，不会共用最后一段文本）。
- **初始团队必须审批**：队伍从 0 到 N 是最该让人点头的一次，不算小额度、不会自动通过。等审批期间只剩三件事可做：只读调研（命令进只读沙箱）、修订并重交编制计划、处理审批；实施、派活、`finish` 都被拦着。批准入册后，boss 可以亲自执行计划里的任何环节。
- **双时钟卡死判定**：有工具在跑就以工具为准；无工具时 token 静默 >120s 判 `stuck`，面板显示并在 boss 侧告警一次，不自动杀。
- **状态语义**：`dead`（×）只表示「这个人的进程/会话现在真没了」（rack 崩溃的一瞬、投递就抛的那一次），重连成功即回 `idle`；**一轮任务失败（超时/报错/无正文）只等于这一轮失败**，成员回 `idle`，原因写在 note 里——他不会因为一次超时就变成「死人」，也不会因此拒绝接活。重启后磁盘上的 `running`/`stuck`/`waiting`/`dead` 一律归 `interrupted`（没有活可对账），不会跨重启挂着红 ×。

## 布局

```
.pi/steward/
  agents/boss.md        # boss 人设（可改）
  board.md              # 共享黑板：boss 写，成员只读（每次派活自动带上）
  team.json             # departments + members 双表（含 usage/cost 累计；revision 防覆盖、tombstones 记解雇）
  status/<name>.json    # 每成员状态
  reports/<task-id>.md  # 每任务报告（含「boss 亲自动手: N 次」）
  notes/<name>.md       # 交接笔记
  handover.json         # 部长空缺期间攒下的汇报与回执，补任后按序交付
  sessions/<name>.jsonl # 会话 transcript（不入 git）；同名重招的新人是 <name>.2.jsonl
  config.json           # 可选：覆盖 rackSize/maxTeamSize/阈值/超时
```

一个项目目录一套 `.pi/steward/`；两个 boss 之间不共享状态。

审查报告逐项怎么结案的，见 [`docs/REVIEW-RESOLUTION.md`](docs/REVIEW-RESOLUTION.md)：21 行，每行一个编号、结论、点名的可复跑断言；`pnpm check:docs` 会校验这张表不缺点、也不点不存在的断言。

## Develop

```bash
pnpm install
pnpm typecheck      # tsc --noEmit
pnpm unit           # 纯逻辑自检（codename 校验、批量增删、批次审批、黑板、注入块、角色工具集）
                    # 每条用例都被 await，异步失败照样计入失败；跑完还会对账
                    # 「源码注册了几条 vs 实际跑了几条」，差一条就红。
                    # 构建目录按运行隔离（并发跑互不干扰）；PI_UNIT_SELF_FAIL=1 可看
                    # 那条故意失败的自我验证用例。
pnpm probe:roles    # 真起 rack 子进程，断言 reviewer 拿不到 write、planner 只读、manager 能派活
pnpm e2e            # tmux 里真跑一遍闭环
pnpm dev            # pi -e .
```

`pnpm e2e` 在临时目录写一个带错字的 README，用 tmux 起真 TUI，然后断言 28 项：**首批组队等用户批准**（`/steward approve`）、不带 `start` 也能进模式、**状态条写清对话对象/人数/运行数**、**不再画整屏粗框**、**Pi 原生页脚可见**、**窄窗口（56 列）状态条仍在且不超宽**、任务名仍可见、招了人且都有代号、出现 running、esc 立刻退出模式但没杀掉 pi、退出后任务跑完（报告 `status: done`）、`[reply from <代号>]` 回到对话且不漏内部 name、先出编制计划再招人、`/steward cost` 打印 token 与费用、switch 后状态条与实时窗口跟着变、README 真的改对了。任一不满足退出码为 1。

## Roadmap

- [ ] `/steward log` / `pause` / `tell`
- [ ] reviewer 必审模式（现在是选审）
- [ ] 跨部门路由（现在越界派活会报错）
