# src/tui

负责用户与 Steward 的终端交互。这里放输入界面、计划确认对话框，以及任务进度和成员活动的展示。

## 文件与约定

- [ui.ts](ui.ts) 管理输入与编辑器上方的状态面板：第一行固定「对话对象 · 人数 · 运行数」，boss 视图最多再加两行运行成员（`MAX_RUNNING_ROWS = 2`），切到成员时铺固定 8 行实时日志。**不画整屏框、不接管页脚** —— pi 原生页脚必须始终可见。
- [frame.ts](frame.ts) 只留 `rule(width, left, right)`：画那一条 `─ label ─── right ─`。
- [focus-log.ts](focus-log.ts) 处理成员日志的换行和滚动（`FOCUS_WINDOW_ROWS` 固定行数，否则 alt-screen 每帧重排会闪）。
- [dialog.ts](dialog.ts) 收集计划确认、修改或取消的选择。无交互界面时返回 `refine`。
- 修改渲染时按终端显示列裁切，覆盖中文和窄终端。退出 steward 模式时卸载界面组件并恢复原编辑器。
