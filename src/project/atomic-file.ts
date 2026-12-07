import { closeSync, lstatSync, mkdirSync, openSync, renameSync, rmSync, statSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname } from "node:path";

/**
 * 独占创建临时文件：`openSync(path, "wx")` 是 `O_CREAT|O_EXCL`，由内核原子地「创建或报 EEXIST」，
 * 成功即证明该路径由本次调用拥有——不靠「写前 `existsSync` 为 false」那种会被并发抢先的判断。
 * 绝不接管别人的路径。同名 tmp 已被占时用 `lstatSync`（不跟读符号链接）区分两种情形：
 * 普通文件是上一条崩溃留下的残留，改用私有随机名继续写、不接管它；目录/符号链接等异常占位
 * 不是我们留下的痕迹，直接按写盘失败抛出（此时目标与占位都不动）。
 * 常见文件系统（ext4/xfs/apfs/ntfs/windows）都保证 O_EXCL 语义；老旧网络文件系统（如 NFSv2）
 * 可能让 O_EXCL 退化成普通创建，那种部署下并发同名写会退化为「后到者覆盖」。
 */
function createOwnedTemp(tmp: string, mode?: number): string {
	try {
		closeSync(openSync(tmp, "wx", mode));
		return tmp;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		if (!lstatSync(tmp).isFile()) throw error;
		const privateTmp = `${tmp}.${randomBytes(4).toString("hex")}`;
		closeSync(openSync(privateTmp, "wx", mode));
		return privateTmp;
	}
}

/**
 * 把「独占创建同目录临时文件 → 写入 → rename 到位」包起来。
 *
 * - 清理依据：临时路径由本次 `O_EXCL` 创建（或随机私有名）拥有，失败时只删这一份，不碰别人的文件；
 *   回调里已经写完 tmp、又在补读/追加/钩子处抛错，同样会清掉，别让 `*.tmp` 越积越脏。
 * - 目标换成目录、权限不足、跨设备等 rename 失败：原错误原样抛出，旧目标内容不动。
 * - 权限：目标已存在时直接按它的 mode 建临时文件（私有正文在 chmod 之前也不会以更宽的 umask
 *   权限躺在盘上），目标不存在则沿用旧的 umask 语义；`writeTempFileKeepingMode` 之后仍会按同样
 *   的 mode chmod 一次兜底。
 */
export function replaceFileAtomic(tmp: string, target: string, write: (ownedTmp: string) => void): void {
	mkdirSync(dirname(target), { recursive: true });
	// 一次 stat 取 mode（不存在时返回 undefined，不抛错）：写入过程中的临时文件不得比目标更宽。
	const existing = statSync(target, { throwIfNoEntry: false });
	const owned = createOwnedTemp(tmp, existing ? existing.mode & 0o777 : undefined);
	try {
		write(owned);
		renameSync(owned, target);
	} catch (error) {
		try {
			rmSync(owned, { force: true });
		} catch {
			// 清理是尽力而为：保留原始写盘错误。
		}
		throw error;
	}
}
