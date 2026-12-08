/**
 * 全局 setupFile：宿主隔离先于任何用例执行。
 *
 * 单测默认不读用户真实的 `~/.pi/steward/config.json`、不写全局崩溃日志、不继承 Rack
 * 递归守卫变量（成员会话里跑测试时扩展入口会被静默早退，造成假红），也关掉后台临时目录清扫。
 * 需要验证对应行为的用例自己显式覆写环境变量，别依赖宿主默认值。
 */
process.env.PI_STEWARD_GLOBAL_CONFIG = "";
process.env.PI_STEWARD_CRASH_LOG = "none";
process.env.PI_STEWARD_DISABLE_TMP_CLEANUP = "1";
delete process.env.PI_STEWARD_IN_RACK;
