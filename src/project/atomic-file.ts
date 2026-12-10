import { chmodSync, closeSync, linkSync, lstatSync, mkdirSync, openSync, renameSync, rmSync, statSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname } from "node:path";

/**
 * Create a temp file exclusively: `openSync(path, "wx")` is `O_CREAT|O_EXCL`, so the kernel atomically "creates or
 * reports EEXIST", and success proves this path belongs to this call — no pre-write `existsSync` check that a concurrent
 * writer could win. Never take over someone else's path. When a same-named tmp is occupied, `lstatSync` (which does not
 * follow symlinks) distinguishes two cases: a regular file is leftover from an earlier crash, so switch to a private
 * random name and keep writing without taking it over; a directory/symlink or other odd occupant is not a trace we left,
 * so fail as a write error (neither target nor occupant is touched).
 * Common filesystems (ext4/xfs/apfs/ntfs/windows) guarantee O_EXCL semantics; old network filesystems (e.g. NFSv2)
 * may degrade O_EXCL to a plain create, where concurrent same-name writes degrade to "last writer wins".
 */
function createOwnedTempFd(tmp: string, mode?: number): { path: string; fd: number } {
	try {
		return { path: tmp, fd: openSync(tmp, "wx", mode) };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		// There is still a race window between EEXIST and lstat: the leftover tmp holding the name could just have been
		// removed by a concurrent party (leftover cleanup, another Steward finishing up, manual cleanup). Read "does it still
		// exist now" with `throwIfNoEntry: false` rather than "throw when unreadable": gone = the occupant belongs to
		// nobody any more, so safely degrade to the private random-name branch instead of failing the whole atomic write.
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
 * Create the target file exclusively: publish only when the target does not exist; returns false when the target
 * already exists (never overwritten).
 *
 * The temp file shares `createOwnedTemp`'s ownership rule with `replaceFileAtomic`: only a tmp this call created
 * exclusively (or under its private random name) is ours, and on failure only that one is deleted; a same-named regular
 * tmp left by someone else in the same directory is kept as-is. When the target exists, a read-only stat returns false
 * immediately without creating directories or a tmp; if the target is published concurrently after the existence check,
 * the `link` EEXIST fallback catches it, this tmp still uses the default umask and does not inherit the winner's
 * permissions, and a throw from the write callback does not touch the target either.
 */
export function writeFileAtomicIfAbsent(target: string, write: (ownedTmp: string, fd: number) => void): boolean {
	// Read-only stat of the target first: if it exists, return false without creating directories or a tmp.
	// Otherwise an existing 0400 template would be inherited by createOwnedTemp as an unwritable tmp and the second open
	// for writing would fail with EACCES; an existing template in a read-only directory would also be misreported as a
	// failure by the subsequent mkdir/tmp write. If the target is published by someone else after this existence check,
	// this tmp still uses the default umask (not the winner's permissions) and `link` EEXIST ultimately returns false.
	if (statSync(target, { throwIfNoEntry: false })) return false;
	mkdirSync(dirname(target), { recursive: true });
	const owned = createOwnedTempFd(`${target}.${process.pid}.tmp`);
	let openFd: number | undefined = owned.fd;
	// The fd returned by exclusive creation has full write permission and is not limited by the final mode (0444 etc.)
	// imposed by umask/ACL; write through it, close it, then publish with link. If the callback throws, only close the
	// still-open fd and delete this call's owned tmp — never close the fd twice.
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
				// A close failure must not block tmp cleanup.
			}
		}
		try {
			rmSync(owned.path, { force: true });
		} catch {
			// Cleanup deletes only this call's owned tmp; failure does not change whether the target was created.
		}
	}
}

/**
 * Wrap "create a same-directory temp file exclusively → write → rename into place".
 *
 * - Cleanup basis: the temp path is owned by this call's `O_EXCL` creation (or private random name), so on failure only
 *   that one is deleted, never someone else's file; when the callback already wrote the tmp and then throws in a
 *   re-read/append/hook, it is cleaned up too, so `*.tmp` files cannot pile up.
 * - Rename failures (target replaced by a directory, insufficient permission, cross-device): the original error is
 *   rethrown and the old target content is untouched.
 * - Permissions: an existing target keeps its mode; for a missing target the actual mode of the inode created by this
 *   `O_EXCL` call is authoritative (the parent's POSIX default ACL may make it more than a plain umask result, e.g.
 *   other::--- yields 0640). Only when owner write is actually missing for the write phase is `0o200` added
 *   temporarily, and the authoritative mode is restored right after the write, before rename; the normal owner-writable
 *   path does no chmod at all, avoiding pointless ACL mask changes. group/other read-write bits are never widened.
 */
export function replaceFileAtomic(tmp: string, target: string, write: (ownedTmp: string) => void): void {
	mkdirSync(dirname(target), { recursive: true });
	const existing = statSync(target, { throwIfNoEntry: false });
	// An existing target keeps its mode; a missing target passes no mode, letting the kernel O_EXCL generate the actual
	// mode from umask/default ACL.
	const owned = createOwnedTemp(tmp, existing ? existing.mode & 0o777 : undefined);
	try {
		const currentMode = statSync(owned).mode & 0o777;
		// A missing target uses the actual O_EXCL inode mode as final authority; an existing target goes back to the
		// original target mode.
		const finalMode = existing ? existing.mode & 0o777 : currentMode;
		const writeMode = finalMode | 0o200;
		let chmodFailed = false;
		if (currentMode !== writeMode) {
			try {
				chmodSync(owned, writeMode);
			} catch {
				chmodFailed = true;
				// When POSIX chmod is unsupported or refused (FUSE/CIFS etc.), do not abort early; the following write decides
				// whether it is actually writable.
			}
		}
		write(owned);
		// Restore the read-only finalMode when needed; filesystems without chmod support ignore the restore failure and
		// keep this atomic write.
		if (!chmodFailed && writeMode !== finalMode) {
			try {
				chmodSync(owned, finalMode);
			} catch {
				// A metadata restore failure must not overturn an already successful atomic file write.
			}
		}
		renameSync(owned, target);
	} catch (error) {
		try {
			rmSync(owned, { force: true });
		} catch {
			// Cleanup is best-effort: the original disk-write error is kept.
		}
		throw error;
	}
}
