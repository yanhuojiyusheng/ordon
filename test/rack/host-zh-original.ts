/**
 * Verbatim snapshot of the human-visible Chinese text of `src/rack/host.ts` at commit `e594474`
 * (the last revision before the Phase 4 bilingual migration). It is the zh ground truth: the zh
 * halves of `HOST_HUMAN_TEXT` must reproduce these fragments word for word.
 *
 * The snapshot is inlined as source on purpose — the test must not shell out to `git show`
 * (shallow clones, npm tarballs and rewritten history would all break it, and every run paid
 * for a subprocess). Fragments are kept in the original extraction order and separated by a
 * newline, so `ZH_ORIGINAL.includes(fragment)` is a verbatim check.
 */
export const ZH_ORIGINAL = [
	"在编译期没有启用 TypeScript 擦除支持",
	"（",
	"）",
	"，无法直接运行 rack 源码；请改用官方 Node.js ≥22.19.0 / 24.x（或发行版的完整构建），或改用 tsc 编译后的 rack.js 运行",
	" 无法启动：",
	"在编译期没有启用 TypeScript 擦除支持（node_use_amaro=false）",
	"（cwd: ",
	")（cwd: ",
	"（崩溃日志：",
	": 连续 ",
	" 次重拉失败，不再自动重试",
	" 收到无法解析的协议帧（",
	"前台尚未注册成员 RPC 处理器",
	"请求执行异常：",
	" 未确认退出",
	"成员 ",
	" 的隔离目录 ",
	" 不可用，但旧会话释放失败：",
	"存在但 git worktree 元数据已失效",
	"已不存在",
	"：拒绝回落到项目主目录 ",
	" 启动会话（避免误写根主分支），请重建 worktree 后重新 setMemberDir 再派活",
	" 的任务已停止",
].join("\n");
