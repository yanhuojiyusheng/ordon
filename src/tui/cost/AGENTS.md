# src/tui/cost

负责 `/steward cost` 的终端内全屏可视化成本与 Token 追踪分析窗口（只读）：复用 `view/canvas.ts` 与 `view/palette.ts`，按 5 个页签展示团队花费、成员排行、工具与沟通边、缓存命中与压缩税以及回合级明细流水。

## 文件与约定

- [types.ts](types.ts) 定义页签（`overview`/`agents`/`tools`/`cache`/`turns`）、排序键、命令参数解析结果与视图快照类型。
- [model.ts](model.ts) 实现 `parseCostArgs()`（支持 `--plain`、`detail` 与初始页签定位）、`buildCostSnapshot()`（合并实时会话用量、`metrics.jsonl` 与 `token-trace.jsonl`）及稳定流水键 `turnRecordKey()`。
- [render.ts](render.ts) 将 5 个页签与详情弹窗绘制到 `Canvas`：各列表与排行仅展示成员中文代号（隐藏英文 ID 与任务编号，按显示列安全截断保对齐），成员与单回合详情弹窗保留完整英文 ID、`taskId` 与触发/工具明细。
- [controller.ts](controller.ts) 的 `CostOverlayController` 挂载 `ctx.ui.custom` 全屏 overlay（支持 `1`–`5`/`Tab` 切页、`s` 排序、`Enter` 钻取详情、鼠标滚轮与点击），在确认弹窗期间自动 `suspend()` / `resume()`；非交互环境返回 `false` 由命令入口回退纯文本报表。
- [index.ts](index.ts) 汇总导出控制器、快照构建与渲染辅助函数。
