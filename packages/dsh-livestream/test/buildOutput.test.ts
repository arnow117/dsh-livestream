import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';

const faults = vi.hoisted(() => ({ failRemoval: false }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    rm: async (...args: Parameters<typeof actual.rm>) => {
      if (faults.failRemoval) throw new Error('injected output removal failure');
      return actual.rm(...args);
    },
  };
});

import { removePreviousOutputFixture } from '../build-output.mjs';

const roots: string[] = [];
const execFileAsync = promisify(execFile);
const files = [
  { name: 'registration-native', bytes: 'binary fixture', mode: 0o500 },
  { name: 'NOTICE.md', bytes: 'notice fixture', mode: 0o400 },
  { name: 'UPSTREAM-LICENSE', bytes: 'license fixture', mode: 0o400 },
];
const descriptors = files.map(({ name, bytes, mode }) => ({
  name,
  size: Buffer.byteLength(bytes),
  sha256: createHash('sha256').update(bytes).digest('hex'),
  mode,
}));

async function fixture() {
  const root = await fs.mkdtemp(join(tmpdir(), 'build-output-'));
  roots.push(root);
  const output = join(root, 'output');
  const native = join(output, 'nativeCli');
  await fs.mkdir(native, { recursive: true });
  for (const item of files) {
    const file = join(native, item.name);
    await fs.writeFile(file, item.bytes);
    await fs.chmod(file, item.mode);
  }
  await fs.chmod(native, 0o500);
  await fs.writeFile(join(output, 'sentinel'), 'keep');
  return { root, output, native };
}

async function assertUnchanged(output: string, native: string) {
  expect(await fs.readFile(join(output, 'sentinel'), 'utf8')).toBe('keep');
  expect((await fs.stat(native)).mode & 0o7777).toBe(0o500);
}

afterEach(async () => {
  faults.failRemoval = false;
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) {
    await fs.chmod(join(root, 'output/nativeCli'), 0o700).catch(() => {});
    await fs.rm(root, { recursive: true, force: true });
  }
});

describe('previous native output removal', () => {
  it('removes an exact read-only fixture and allows a fresh output', async () => {
    const { output } = await fixture();
    await removePreviousOutputFixture(output, descriptors);
    await expect(fs.stat(output)).rejects.toMatchObject({ code: 'ENOENT' });
    await removePreviousOutputFixture(output, descriptors);
  });

  it('rejects unexpected members without changing output', async () => {
    const { output, native } = await fixture();
    await fs.chmod(native, 0o700);
    await fs.writeFile(join(native, 'unexpected'), 'extra');
    await fs.chmod(native, 0o500);
    await expect(removePreviousOutputFixture(output, descriptors)).rejects.toThrow('members changed');
    await assertUnchanged(output, native);
  });

  it('rejects a FIFO promptly without changing output', async () => {
    const { output, native } = await fixture();
    const target = join(native, 'NOTICE.md');
    await fs.chmod(native, 0o700);
    await fs.unlink(target);
    await execFileAsync('mkfifo', [target], { timeout: 2_000 });
    await fs.chmod(target, 0o400);
    await fs.chmod(native, 0o500);

    // A subprocess timeout also bounds the regression where opening the FIFO blocks.
    const helperUrl = new URL('../build-output.mjs', import.meta.url).href;
    const script = `
      const { removePreviousOutputFixture } = await import(process.argv[1]);
      await removePreviousOutputFixture(process.argv[2], JSON.parse(process.argv[3]));
    `;
    await expect(execFileAsync(process.execPath, [
      '--input-type=module', '-e', script, helperUrl, output, JSON.stringify(descriptors),
    ], { timeout: 2_000 })).rejects.toMatchObject({
      code: 1,
      killed: false,
      stderr: expect.stringContaining('previous native asset is not a regular file'),
    });
    await assertUnchanged(output, native);
  });

  it('rejects altered bytes, file mode and hard links', async () => {
    for (const variant of ['bytes', 'mode', 'link']) {
      const { output, native, root } = await fixture();
      const target = join(native, 'NOTICE.md');
      await fs.chmod(native, 0o700);
      if (variant === 'bytes') {
        await fs.chmod(target, 0o600);
        await fs.writeFile(target, 'wrong content!');
        await fs.chmod(target, 0o400);
      } else if (variant === 'mode') {
        await fs.chmod(target, 0o600);
      } else {
        await fs.link(target, join(root, 'alias'));
      }
      await fs.chmod(native, 0o500);
      await expect(removePreviousOutputFixture(output, descriptors)).rejects.toThrow();
      await assertUnchanged(output, native);
    }
  });

  it('rejects symlinked member and noncanonical directory', async () => {
    const { output, native, root } = await fixture();
    await fs.chmod(native, 0o700);
    await fs.unlink(join(native, 'NOTICE.md'));
    await fs.symlink(join(native, 'UPSTREAM-LICENSE'), join(native, 'NOTICE.md'));
    await fs.chmod(native, 0o500);
    await expect(removePreviousOutputFixture(output, descriptors)).rejects.toThrow();
    await assertUnchanged(output, native);
    await fs.symlink(output, join(root, 'alias'));
    await expect(removePreviousOutputFixture(join(root, 'alias'), descriptors)).rejects.toThrow();
    await assertUnchanged(output, native);
  });

  it('rejects a different owner in the finite identity simulation', async () => {
    const { output, native } = await fixture();
    vi.spyOn(process, 'getuid').mockReturnValue(process.getuid() + 1);
    await expect(removePreviousOutputFixture(output, descriptors)).rejects.toThrow('not owned output');
    await assertUnchanged(output, native);
  });

  it('restores directory permissions when removal fails', async () => {
    const { output, native } = await fixture();
    faults.failRemoval = true;
    await expect(removePreviousOutputFixture(output, descriptors)).rejects.toThrow('injected output removal failure');
    await assertUnchanged(output, native);
  });
});
