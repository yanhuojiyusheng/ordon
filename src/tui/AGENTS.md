# src/tui

负责用户与 Steward 的终端交互。这里放输入界面、计划确认对话框，以及任务进度和成员活动的展示。

## 文件与约定

- [ui.ts](ui.ts) 管理输入、成员面板和页脚。[frame.ts](frame.ts) 绘制边框。[focus-log.ts](focus-log.ts) 处理成员日志的换行和滚动。
- [dialog.ts](dialog.ts) 收集计划确认、修改或取消的选择。无交互界面时返回 `refine`。
- 修改渲染时按终端显示列裁切，覆盖中文和窄终端。退出 steward 模式时卸载界面组件并恢复原编辑器。
