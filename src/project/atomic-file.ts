import { chmodSync, closeSync, linkSync, lstatSync, mkdirSync, openSync, renameSync, rmSync, statSync } from "node:fs";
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
function createOwnedTempFd(tmp: string, mode?: number): { path: string; fd: number } {
	try {
		return { path: tmp, fd: openSync(tmp, "wx", mode) };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		// EEXIST → lstat 之间还有竞态窗口：占位的残留 tmp 可能恰好被并发方（崩溃残留清理、另一个 Steward
		// 收尾、外部手工清理）删掉。用 `throwIfNoEntry: false` 读「现在还在不在」，不用「读不到就抛」：
		// 已消失 = 占位不再属于任何一方，按残留分支安全降级到私有随机名继续写，而不是让整次原子写盘失败。
		const occupied = lstatSync(tmp, { throwIfNoEntry: false });
		if (occupied && !occupied.isFile()) throw error;
		const privateTmp = `${tmp}.${randomBytes(4).toString("hex")}`;
		return { path: privateTmp, fd: openSync(privateTmp, "wx", mode) };
	}
}

function createOwnedTemp(tmp: string, mode?: number): string {
	const owned = createOwnedTempFd(tmp, mode);
	closeSync(owned.fd);
	return owned.path;
}

/**
 * 独占创建目标文件：只在目标不存在时发布；返回 false 表示目标已存在（绝不覆盖）。
 *
 * 临时文件与 `replaceFileAtomic` 共用 `createOwnedTemp` 的归属判定：本次独占创建/随机私有名
 * 才是自己的 tmp，失败时只删这一份；同目录里别人留下的同名普通 tmp 原样保留。目标已存在时
 * 用只读 stat 直接返回 false，不建目录/不建 tmp；存在检查后并发发布的目标由 `link` 的 EEXIST
 * 兜底，本次 tmp 仍用默认 umask，不继承并发胜者权限，写入回调抛错也不会碰目标。
 */
export function writeFileAtomicIfAbsent(target: string, write: (ownedTmp: string, fd: number) => void): boolean {
	// 先只读 stat 目标：已存在就直接返回 false，不建目录/不建 tmp。
	// 否则 0400 的已有模板会被 createOwnedTemp 继承成不可写 tmp，第二次 open 写入报 EACCES；
	// 只读目录里已有模板也会因为后续 mkdir/写 tmp 而误报失败。存在检查之后目标才被别人发布时，
	// 本次 tmp 仍用默认 umask（不继承并发胜者权限），最终由 link 的 EEXIST 返回 false。
	if (statSync(target, { throwIfNoEntry: false })) return false;
	mkdirSync(dirname(target), { recursive: true });
	const owned = createOwnedTempFd(`${target}.${process.pid}.tmp`);
	let openFd: number | undefined = owned.fd;
	// 独占创建返回的 fd 自带宽写权限，不受 umask/ACL 的 0444 等最终 mode 限制；
	// 用它写完后关闭，再 link 发布。回调抛错时仅关闭仍打开的 fd + 只删本次 owned tmp，绝不二次关闭 fd。
	try {
		write(owned.path, openFd);
		const fdToClose = openFd;
		openFd = undefined;
		closeSync(fdToClose);
		try {
			linkSync(owned.path, target);
			return true;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
			throw error;
		}
	} finally {
		if (openFd !== undefined) {
			try {
				closeSync(openFd);
			} catch {
				// 关闭失败不阻断 tmp 清理。
			}
		}
		try {
			rmSync(owned.path, { force: true });
		} catch {
			// 清理只删本次 owned tmp；失败不改变目标是否已创建的结论。
		}
	}
}

/**
 * 把「独占创建同目录临时文件 → 写入 → rename 到位」包起来。
 *
 * - 清理依据：临时路径由本次 `O_EXCL` 创建（或随机私有名）拥有，失败时只删这一份，不碰别人的文件；
 *   回调里已经写完 tmp、又在补读/追加/钩子处抛错，同样会清掉，别让 `*.tmp` 越积越脏。
 * - 目标换成目录、权限不足、跨设备等 rename 失败：原错误原样抛出，旧目标内容不动。
 * - 权限：目标已存在时沿用它的 mode；目标不存在时以本次 `O_EXCL` 创建出来的 inode 实际 mode
 *   为权威（父目录的 POSIX 默认 ACL 可能让它不是简单的 umask 结果，例如 other::--- 得到 0640）。
 *   只有写阶段实际缺 owner 写位时才临时补 `0o200`，写完立刻恢复权威 mode 再 rename；原本 owner
 *   可写的正常路径不做任何 chmod，避免无谓改动 ACL mask。group/other 读写位不放大。
 */
export function replaceFileAtomic(tmp: string, target: string, write: (ownedTmp: string) => void): void {
	mkdirSync(dirname(target), { recursive: true });
	const existing = statSync(target, { throwIfNoEntry: false });
	// 已有目标用它的 mode；缺失目标不传 mode，让内核 O_EXCL 按 umask/默认 ACL 生成实际 mode。
	const owned = createOwnedTemp(tmp, existing ? existing.mode & 0o777 : undefined);
	try {
		const currentMode = statSync(owned).mode & 0o777;
		// 缺失目标以 O_EXCL inode 实际 mode 为最终权威；已有目标仍回到原 target mode。
		const finalMode = existing ? existing.mode & 0o777 : currentMode;
		const writeMode = finalMode | 0o200;
		let chmodFailed = false;
		if (currentMode !== writeMode) {
			try {
				chmodSync(owned, writeMode);
			} catch {
				chmodFailed = true;
				// FUSE/CIFS 等不支持或拒绝 POSIX chmod 时不提前中止，交由后续写入判定实际可写性。
			}
		}
		write(owned);
		// 需要恢复只读 finalMode 时执行恢复；不支持 chmod 的文件系统忽略恢复失败，保留本次原子落盘。
		if (!chmodFailed && writeMode !== finalMode) {
			try {
				chmodSync(owned, finalMode);
			} catch {
				// 元数据恢复失败不得推翻已成功写入的原子文件。
			}
		}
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
