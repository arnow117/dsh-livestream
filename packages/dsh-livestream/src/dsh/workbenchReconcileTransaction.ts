import { randomBytes, createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * Transaction primitive for a future authenticated maintenance adapter.
 * The caller MUST hold both existing leases and verify writer silence throughout.
 * This module does not acquire locks or authenticate evidence and is not a CLI entry.
 */
export type TransactionHooks = {
  verify: () => void;
  beforeFileSync?: () => void;
  beforeRename?: () => void;
  beforeDirectorySync?: () => void;
};
export type TransactionResult = 'committed' | 'visible-durability-unconfirmed';
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

function readPrivateFile(path: string): { bytes: Buffer; dev: bigint; ino: bigint } {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const a = fstatSync(fd, { bigint: true }); const name = lstatSync(path, { bigint: true });
    if (!a.isFile() || !name.isFile() || a.nlink !== 1n || a.uid !== BigInt(process.getuid!()) || (a.mode & 0o077n) !== 0n
      || a.dev !== name.dev || a.ino !== name.ino || a.size > 32n * 1024n * 1024n) throw new Error('journal identity or permissions unverifiable');
    const bytes = readFileSync(fd); const b = fstatSync(fd, { bigint: true }); const after = lstatSync(path, { bigint: true });
    if (a.dev !== b.dev || a.ino !== b.ino || a.size !== b.size || a.mtimeNs !== b.mtimeNs || a.ctimeNs !== b.ctimeNs
      || a.dev !== after.dev || a.ino !== after.ino || a.mode !== after.mode || a.uid !== after.uid || a.nlink !== after.nlink
      || BigInt(bytes.length) !== a.size) throw new Error('journal changed during read');
    return { bytes, dev: a.dev, ino: a.ino };
  } finally { closeSync(fd); }
}
function syncDirectory(path: string, hooks: TransactionHooks): void {
  hooks.beforeDirectorySync?.();
  const fd = openSync(dirname(path), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

/** Commit only when the caller's guarded snapshot still matches. */
export function commitReconciliation(path: string, expected: Buffer, next: Buffer, hooks: TransactionHooks): TransactionResult {
  hooks.verify();
  const initial = readPrivateFile(path);
  if (!initial.bytes.equals(expected)) throw new Error('journal changed externally');
  const temporary = join(dirname(path), `.workbench-reconcile-${randomBytes(16).toString('hex')}.tmp`);
  let created = false; let renamed = false;
  try {
    const fd = openSync(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
    created = true;
    try { writeFileSync(fd, next); hooks.beforeFileSync?.(); fsyncSync(fd); } finally { closeSync(fd); }
    hooks.beforeRename?.(); hooks.verify();
    const current = readPrivateFile(path);
    if (current.dev !== initial.dev || current.ino !== initial.ino || !current.bytes.equals(expected)) throw new Error('journal changed externally');
    renameSync(temporary, path); renamed = true;
    try { syncDirectory(path, hooks); } catch { return 'visible-durability-unconfirmed'; }
    return 'committed';
  } finally {
    if (created && !renamed) { try { unlinkSync(temporary); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; } }
  }
}

/** Caller must authenticate the exact committed digest and group evidence before invoking. */
export function syncVisibleReconciliation(path: string, expectedDigest: string, hooks: TransactionHooks): void {
  if (!/^[a-f0-9]{64}$/.test(expectedDigest)) throw new Error('invalid expected digest');
  hooks.verify();
  const before = readPrivateFile(path);
  if (digest(before.bytes) !== expectedDigest) throw new Error('visible journal differs from authenticated commit');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const a = fstatSync(fd, { bigint: true }); const n = lstatSync(path, { bigint: true });
    if (!a.isFile() || a.nlink !== 1n || a.dev !== n.dev || a.ino !== n.ino || a.dev !== before.dev || a.ino !== before.ino || !readFileSync(fd).equals(before.bytes)) throw new Error('journal identity changed');
    fsyncSync(fd);
  } finally { closeSync(fd); }
  hooks.verify();
  const after = readPrivateFile(path);
  if (after.dev !== before.dev || after.ino !== before.ino || !after.bytes.equals(before.bytes)) throw new Error('journal changed during sync');
  syncDirectory(path, hooks);
}
