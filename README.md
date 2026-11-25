# pi-steward

给 [pi](https://pi.dev) 用的多智能体协同插件：前台会话就是 boss，手下是一支跑在子进程里的团队。

Status: **v0.2** — 前台 pi 会话即 boss，通过 `hire` / `fire` / `talk` / `note` 四个工具管理一个进程内 session 团队，`/steward start` 进入 boss 全屏，底部面板实时显示成员状态，完工后落盘报告。

## Install

```bash
pi install ./pi-steward        # 或：pi -e ./pi-steward
```

## 用法

```bash
/steward init                      # 生成 .steward/agents/boss.md（可改）
/steward start 修复 README 里的错字   # 进入 boss 全屏并把任务交给它
/steward                          # 等同 attach：重新挂上面板
/steward status                   # 一行一个成员
/steward hire w1 backend          # 手册招人（boss 自己也能用 hire 工具招）
/steward fire w1                  # 开除；session 文件保留
/steward exit                     # 退出模式（esc 也行；有人干活时 esc 会被拦）
```

进入模式后所有输入都直接给 boss。退出后 boss 仍然在线，只是不再显示面板。

**模式内 boss 不亲自改文件**：`write` / `edit` / `bash` / `powershell` 会被 `tool_call` 钩子拦下并提示改用 `talk` 派活；`read` / `grep` / `find` / `ls` 不拦，派活前后要看文件、验收结果。这样「派活给 worker」是默认路径，而不是靠 prompt 求 boss 配合。

有人正在干活时 `esc` 会被吞掉（横幅提示「有人在跑」），要强行退出用 `/steward exit`。

## 三个工具（boss 用）

| 工具 | 作用 |
| --- | --- |
| `hire({name, role?, department?})` | 招人。默认 worker，工具集只有 read/write/edit/grep/find/bash/ls（pi 里没有 `glob`，对应工具名是 `find`） |
| `fire({name})` | 开除。会话文件保留，同名再招能续上 |
| `talk({target, text, needReply?})` | 派活。**立刻返回 taskId 不阻塞**；完工后报告写到 `.steward/reports/<taskId>.md`，结果以 `[reply from <name>]` 回到 boss 对话 |
| `note({name, content})` | 写交接笔记到 `.steward/notes/<name>.md` |

## 架构

- **前台即 boss**：不为 boss 另开 session。`before_agent_start` 在模式内把 `boss.md` 追加进系统提示，退出即恢复。
- **rack 子进程**：每 `rackSize`（默认 6）个成员共享一个 `pi` 子进程，每个成员是进程内一个 `AgentSession`（实测每 session 约 +13MB PSS，而独立进程约 193MB）。进程存活时多个成员并发干活。
- **崩溃自愈**：rack 被 kill 后成员状态 `dead → idle`，进程自动重拉、按 session 文件重放，未跑完的活重试同一 taskId。
- **招人审批**：增幅 >30% 或总数 >8 弹 `ctx.ui.confirm`（300s 超时）；超时只在「≤30% 且总数 ≤8」的小额度时自批；总数到 30 硬拒。
- **串行排队**：同一个成员身上连派两条不会撞 `Agent is already processing`，后一条排队等前一条跑完；完工报告按 taskId 各一份。
- **双时钟卡死判定**：有工具在跑就以工具为准；无工具时 token 静默 >120s 判 `stuck`，面板显示并在 boss 侧告警一次，不自动杀。

## 布局

```
.steward/
  agents/boss.md      # boss 人设（可改）
  team.json           # departments + members 双表
  status/<name>.json  # 每成员状态
  reports/<task-id>.md# 每任务报告
  notes/<name>.md     # 交接笔记
  sessions/<name>.jsonl # 会话 transcript（不入 git）
  config.json         # 可选：覆盖 rackSize/maxTeamSize/阈值/超时
```

跑两个以上的 boss 之间不共享状态；一个项目目录一套 `.steward/`。

## Develop

```bash
pnpm install
pnpm typecheck
pnpm dev           # pi -e .
pnpm e2e           # 在伪终端里真跑一遍 `/steward start 修复 README 里的错字`，逐项断言闭环
```

`pnpm e2e` 会新建临时目录、写一个带错字的 README、用真 TUI 跑一遍，然后检查：进了 boss 全屏、招了人、成员跑过工具、报告 status: done、`[reply from …]` 回到对话、README 真的改对了。任一不满足退出码为 1。

## Roadmap

- [ ] reviewer / audit 角色，审批与执行分离
- [ ] 部门主管层级与跨部门路由
- [ ] worktree 隔离（并行改同一仓库）
- [ ] 成本统计

## License

MIT
