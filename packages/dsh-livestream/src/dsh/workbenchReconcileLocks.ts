import { spawnSync } from 'node:child_process';
import { closeSync, constants, fstatSync, lstatSync, openSync, realpathSync } from 'node:fs';
import { dirname } from 'node:path';

/** Existing Darwin BSD locks only. Writer exclusion still requires a managed supervisor. */
export function acquireReconcileLocks(installationPath: string, voicePath: string): { verify: () => void; release: () => void } {
  if (process.platform !== 'darwin') throw new Error('reconciliation locks require Darwin');
  const locks: { path: string; fd: number; dev: bigint; ino: bigint }[] = [];
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    for (const lock of locks.reverse()) closeSync(lock.fd);
  };
  const verify = () => {
    if (released) throw new Error('locks already released');
    for (const lock of locks) {
      const fd = fstatSync(lock.fd, { bigint: true }); const path = lstatSync(lock.path, { bigint: true });
      const dir = lstatSync(dirname(lock.path), { bigint: true });
      if (!dir.isDirectory() || dir.uid !== BigInt(process.getuid!()) || (dir.mode & 0o022n) !== 0n
        || realpathSync(dirname(lock.path)) !== dirname(lock.path) || !fd.isFile() || !path.isFile() || fd.nlink !== 1n
        || fd.uid !== BigInt(process.getuid!()) || (fd.mode & 0o077n) !== 0n || fd.dev !== lock.dev || fd.ino !== lock.ino
        || path.dev !== lock.dev || path.ino !== lock.ino || path.uid !== fd.uid || path.mode !== fd.mode || path.nlink !== fd.nlink) throw new Error('lock identity unverifiable');
    }
  };
  try {
    for (const path of [installationPath, voicePath]) {
      if (realpathSync(dirname(path)) !== dirname(path)) throw new Error('lock directory not canonical');
      const fd = openSync(path, constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const info = fstatSync(fd, { bigint: true });
      locks.push({ path, fd, dev: info.dev, ino: info.ino });
      verify();
      const result = spawnSync('/usr/bin/lockf', ['-st', '0', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd], timeout: 3000 });
      if (result.error || result.status !== 0) throw new Error('lock busy or unavailable');
      verify();
    }
    return { verify, release };
  } catch (error) { release(); throw error; }
}
