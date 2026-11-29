import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runOwnerJourney } from './e2e/owner-journey';

describe('SDK fixture path prerequisites', () => {
  for (const scenario of ['missing', 'empty'] as const) {
    it(`rejects ${scenario} SDK root before either consumer creates resources`, async () => {
      const fixtureRoot = process.env.DSH_PUBLIC_CHAT_FIXTURE_ROOT;
      if (!fixtureRoot) throw new Error('isolated fixture root required');
      const root = mkdtempSync(join(fixtureRoot, 'sdk-path-'));
      const home = join(root, 'home');
      const dataDir = join(home, 'dsh-livestream');
      const settings = join(dataDir, 'settings.json');
      mkdirSync(dataDir, { recursive: true });
      writeFileSync(settings, 'sentinel');
      const env = { ...process.env, DSH_HOME: home, DSH_PUBLIC_CHAT_VITEST_CACHE: join(root, 'cache') };
      if (scenario === 'missing') delete env.DSH_SDK_FIXTURE_ROOT;
      else env.DSH_SDK_FIXTURE_ROOT = '';
      const previous = process.env.DSH_SDK_FIXTURE_ROOT;
      try {
        const child = spawnSync(process.execPath, [
          resolve('node_modules/vitest/vitest.mjs'), 'run', '--config',
          'test/publicChat/vitest.public-chat.config.ts', '--configLoader', 'runner',
          '--maxWorkers', '1', '--minWorkers', '1', '--no-file-parallelism', '--retry', '0',
          '--no-cache', 'test/publicChat/hostSettingsSdk.case.ts',
        ], { cwd: process.cwd(), env, encoding: 'utf8', timeout: 10000 });
        expect(child.error).toBeUndefined();
        expect(child.signal).toBeNull();
        expect(child.status).not.toBeNull();
        expect(child.status).not.toBe(0);
        expect(child.stdout + child.stderr).toContain('task-owned SDK fixture paths required');
        expect(readFileSync(settings, 'utf8')).toBe('sentinel');
        expect(readdirSync(dataDir)).toEqual(['settings.json']);

        if (scenario === 'missing') delete process.env.DSH_SDK_FIXTURE_ROOT;
        else process.env.DSH_SDK_FIXTURE_ROOT = '';
        const journeyRoot = join(root, 'journey');
        await expect(runOwnerJourney({ root: journeyRoot, fixtureRoot: journeyRoot } as Parameters<typeof runOwnerJourney>[0]))
          .rejects.toThrow('task-owned SDK fixture paths required');
        expect(readFileSync(settings, 'utf8')).toBe('sentinel');
        expect(readdirSync(dataDir)).toEqual(['settings.json']);
        expect(readdirSync(root).sort()).toEqual(['home']);
      } finally {
        if (previous === undefined) delete process.env.DSH_SDK_FIXTURE_ROOT;
        else process.env.DSH_SDK_FIXTURE_ROOT = previous;
        rmSync(root, { recursive: true, force: true });
      }
    });
  }
});
