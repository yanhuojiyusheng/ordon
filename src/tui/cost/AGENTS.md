# src/tui/cost

负责 `/steward cost` 的只读全屏成本与 Token 追踪分析窗口：复用 `view/canvas.ts` 与 `view/palette.ts`，按 6 个页签展示团队花费、成员排行、工具与沟通边、缓存与压缩税、回合明细流水及目标树，非交互环境或传 `--plain` 时回退纯文本报表。

## 职责与入口

- [types.ts](types.ts)：定义 6 页签（`overview`/`agents`/`tools`/`cache`/`turns`/`goals`）、排序键、参数解析与快照类型。
- [model.ts](model.ts)：`parseCostArgs()`、`buildCostSnapshot()`（合并实时用量、`metrics.jsonl` 与 `token-trace.jsonl`，含已离职成员）、目标树归并 `buildCostGoalRows()`、`turnRecordKey()` 与纯文本渲染。
- [render.ts](render.ts)：在 `Canvas` 绘制 6 个页签、详情弹窗与帮助浮层。
- [controller.ts](controller.ts)：`CostOverlayController` 挂载全屏 overlay（键盘 `1`–`6`/`Tab`/`s`/`Enter`/`h` 与鼠标滚轮），响应 `dialog.ts` 挂起/恢复；非交互环境返回 `false` 退回纯文本。
- [index.ts](index.ts)：汇总对外导出。

## 开发规范与硬约束

- **身份展示与 M13 脱敏口径**：主列表与排行仅展示成员**中文代号**（隐藏内部英文 ID 与 `taskId`，按显示列安全截断保对齐）；仅回车打开的详情弹窗保留完整 ID 与 `taskId`，且单回合详情严禁打印未脱敏工具参数或原始 shell 命令。
- **只读与自愈**：数据读取异常必须交由 `../fault.ts` 兜底渲染并保持脏标等待下帧自愈，绝不向 `pi-tui` 抛异常。
