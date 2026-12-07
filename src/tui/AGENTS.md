# src/tui

负责用户与 Steward 在终端中的所有前台交互：编辑框上方的单行状态条、Boss 计划框、成员聚焦实时窗、雇佣审批弹窗，以及 `/steward view` 与 `/steward cost` 两大只读全屏视图。

## 职责与入口

- [ui.ts](ui.ts)：管理编辑器与上方面板。底行恒为单行状态条（对话对象，Boss 有活跃计划时显示 `boss [k/N]`，以及人数、运行数、任务名、右侧 `⚠ N 异常` 与 `esc 中断/退出`）；Boss 有活跃计划时在状态条上方挂计划框（最多 9 行：标题 + 三态步骤），完整编号名单统一见 `/steward status`；聚焦成员时展示聚焦头、三态步骤树与固定 8 行实时日志（仅显示中文代号）；窄屏（< 60 列）仅留状态条。
- [frame.ts](frame.ts)：`segLine()` 按真实显示列先裁后上色，`GUTTER` 定义左侧导轨字符。
- [focus-log.ts](focus-log.ts)：成员日志按显示列折行并截取固定高度（`FOCUS_WINDOW_ROWS`），防止 alt-screen 逐帧重排闪烁。
- [dialog.ts](dialog.ts)：无时限雇佣审批弹窗，并通过 `registerDialogGuard` / `withDialogGuard` 在弹窗期间挂起/恢复全屏视图（无交互界面时保持待批）。
- [fault.ts](fault.ts)：将全屏视图读取异常压成可读摘要并渲染整屏错图兜底，数据恢复后下一帧自动自愈。
- [view/](view/AGENTS.md)：`/steward view` 只读全屏可视化指挥室。
- [cost/](cost/AGENTS.md)：`/steward cost` 只读全屏 6 页签成本与 Token 追踪分析窗口（`--plain` 与非交互终端回退纯文本）。

## 开发规范与硬约束

- **显示列与防闪烁**：所有文本截断必须按真实显示列处理（宽字符/emoji 计 2 列，先裁后上色），兼容窄终端；成员聚焦窗必须维持固定行数；绝不覆盖或隐藏 Pi 原生页脚。
- **弹窗守卫与异常隔离**：所有 `ctx.ui.custom` 确认弹窗必须经 `withDialogGuard` 挂起全屏视图；全屏 `render` 读取失败必须用 `fault.ts` 兜底，严禁向 `pi-tui` 渲染循环抛未捕获异常导致宿主退出。
- **M13 脱敏与退出清理**：工具参数只留内存不落盘；退出 steward 模式时必须卸载面板组件并恢复原生编辑器。
