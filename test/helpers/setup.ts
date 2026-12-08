import { delimiter, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * 全局 setupFile：宿主隔离先于任何用例执行。
 *
 * 单测默认不读用户真实的 `~/.pi/steward/config.json`、不写全局崩溃日志、不继承 Rack
 * 递归守卫变量（成员会话里跑测试时扩展入口会被静默早退，造成假红），也关掉后台临时目录清扫；
 * 同时把本仓库根加入 `GIT_CEILING_DIRECTORIES`，防止外部将 `TMPDIR` 设在仓内时非 git 临时夹具
 * 向上穿透继承宿主 `.git`，把测试分支/worktree 泄漏进主仓。
 * 需要验证对应行为的用例自己显式覆写环境变量，别依赖宿主默认值。
 */
process.env.PI_STEWARD_GLOBAL_CONFIG = "";
process.env.PI_STEWARD_CRASH_LOG = "none";
process.env.PI_STEWARD_DISABLE_TMP_CLEANUP = "1";
delete process.env.PI_STEWARD_IN_RACK;

const repoRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const existingCeiling = (process.env.GIT_CEILING_DIRECTORIES ?? "")
	.split(delimiter)
	.map((entry) => entry.trim())
	.filter(Boolean);
if (!existingCeiling.includes(repoRoot)) {
	process.env.GIT_CEILING_DIRECTORIES = [...existingCeiling, repoRoot].join(delimiter);
}
