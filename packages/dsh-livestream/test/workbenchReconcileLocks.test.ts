import { closeSync, constants, mkdtempSync, openSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { acquireReconcileLocks } from '../src/dsh/workbenchReconcileLocks';

it.skipIf(process.platform !== 'darwin')('holds both existing BSD locks, rejects contention and detects replaced identities', () => {
  const dir = mkdtempSync('/private/tmp/reconcile-lock-');
  try {
    const installation = join(dir, 'installation.lock'); const voice = join(dir, 'service.lock');
    writeFileSync(installation, '', { mode: 0o600 }); writeFileSync(voice, '', { mode: 0o600 });
    const lease = acquireReconcileLocks(installation, voice);
    try {
      for (const path of [installation, voice]) {
        const fd = openSync(path, constants.O_RDWR);
        try { expect(spawnSync('/usr/bin/lockf', ['-st', '0', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd] }).status).not.toBe(0); }
        finally { closeSync(fd); }
      }
      expect(() => acquireReconcileLocks(installation, voice)).toThrow('busy');
      unlinkSync(voice); writeFileSync(voice, '', { mode: 0o600 });
      expect(lease.verify).toThrow('identity');
    } finally { lease.release(); }
    const lease2 = acquireReconcileLocks(installation, voice); lease2.release();
    rmSync(voice);
    expect(() => acquireReconcileLocks(installation, voice)).toThrow();
    const fd = openSync(installation, constants.O_RDWR);
    try { expect(spawnSync('/usr/bin/lockf', ['-st', '0', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd] }).status).toBe(0); }
    finally { closeSync(fd); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it.skipIf(process.platform !== 'darwin')('releases installation lock when the voice lock is busy', () => {
  const dir = mkdtempSync('/private/tmp/reconcile-lock-');
  try {
    const installation = join(dir, 'installation.lock'); const voice = join(dir, 'service.lock');
    writeFileSync(installation, '', { mode: 0o600 }); writeFileSync(voice, '', { mode: 0o600 });
    const voiceFd = openSync(voice, constants.O_RDWR);
    try {
      expect(spawnSync('/usr/bin/lockf', ['-st', '0', '3'], { stdio: ['ignore', 'ignore', 'ignore', voiceFd] }).status).toBe(0);
      expect(() => acquireReconcileLocks(installation, voice)).toThrow('busy');
      const fd = openSync(installation, constants.O_RDWR);
      try { expect(spawnSync('/usr/bin/lockf', ['-st', '0', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd] }).status).toBe(0); }
      finally { closeSync(fd); }
    } finally { closeSync(voiceFd); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
