# src/tui

负责用户与 Steward 的终端交互。这里放输入界面、计划确认对话框，以及任务进度和成员活动的展示。

## 文件与约定

- [ui.ts](ui.ts) 管理编辑器和上方面板。概览按部门列出成员，名单最多 12 行，包含部门标题和省略提示。编号与 `/steward status` 和数字 `switch` 一致。状态条、成员行与聚焦头仅展示成员中文代号（隐藏内部英文 ID），绿色人名后显示职位和状态，右侧淡色预览按显示列向左滚动（空闲/历史恢复直接静止在末帧），预览在进入缓冲前已合并换行和空白。窄屏优先留姓名和状态。聚焦时显示固定 8 行实时日志，保留成员原始换行、缩进和最近的工具调用。工具参数只留内存。Pi 原生页脚独立保留。
- [frame.ts](frame.ts) 只留 `rule(width, left, right)`：画那一条 `─ label ─── right ─`。
- [focus-log.ts](focus-log.ts) 处理成员日志的换行和滚动（`FOCUS_WINDOW_ROWS` 固定行数，否则 alt-screen 每帧重排会闪）。
- [dialog.ts](dialog.ts) 收集计划确认、修改或取消，以及雇佣的同意、拒绝或暂缓，并统一通过 `registerDialogGuard` 在弹窗期间挂起全屏视图。无交互界面时计划返回 `refine`，雇佣保持待批。
- [view/](view/AGENTS.md) 实现 `/steward view` 终端全屏可视化指挥室（boss 置顶、部门分栏与配色、成员实时状态/输出、正交消息箭头动画、任务面板、时间线与详情页）。
- [cost/](cost/AGENTS.md) 实现 `/steward cost` 全屏 5 页签成本与 Token 追踪分析窗口（`--plain` 与非交互终端回退纯文本）。
- 修改渲染时按终端显示列裁切，覆盖中文和窄终端。退出 steward 模式时卸载界面组件并恢复原编辑器。
