import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('deployer store publication', () => {
  it('records immutable version digests, permits rollback and rejects conflicting bytes before publication', () => {
    const root = mkdtempSync(join(tmpdir(), 'store-publish-'));
    const source = join(root, 'source');
    const target = join(root, 'stable');
    const pin = join(root, 'pin');
    const script = resolve('../../tools/store-publication/publish.mjs');
    const hash = (value: string) => createHash('sha256').update(value).digest('hex');
    const prepare = (version: string, marker: string) => {
      const greeting = `---\ngreeting ${marker}\n`;
      const sales = `---\nsales ${marker}\n`;
      mkdirSync(join(source, 'greeting'), { recursive: true });
      mkdirSync(join(source, 'sales-guide'), { recursive: true });
      writeFileSync(join(source, 'greeting/SKILL.md'), greeting);
      writeFileSync(join(source, 'sales-guide/SKILL.md'), sales);
      const manifest = JSON.stringify({ bundleVersion: version, skills: [
        { id: 'store-greeting', name: 'store-greeting', path: 'greeting/SKILL.md', version, sha256: hash(greeting) },
        { id: 'store-sales-guide', name: 'store-sales-guide', path: 'sales-guide/SKILL.md', version, sha256: hash(sales) },
      ] });
      writeFileSync(join(source, 'manifest.json'), manifest);
      return hash(manifest);
    };
    const publish = () => execFileSync(process.execPath, [script, source, target, pin], { encoding: 'utf8' });
    try {
      const first = prepare('1.0.0', 'first');
      publish();
      publish();
      const second = prepare('2.0.0', 'second');
      publish();
      expect(readFileSync(join(pin, 'manifest.sha256'), 'utf8')).toBe(`${second}\n`);
      prepare('1.0.0', 'first');
      publish();
      expect(readFileSync(join(pin, 'manifest.sha256'), 'utf8')).toBe(`${first}\n`);
      expect(readFileSync(join(pin, 'versions/2.0.0'), 'utf8')).toBe(`${second}\n`);
      prepare('1.0.0', 'conflict');
      const rejected = spawnSync(process.execPath, [script, source, target, pin], { encoding: 'utf8' });
      expect(rejected.status).toBe(1);
      expect(rejected.stderr).toContain('already has a different or invalid digest');
      expect(hash(readFileSync(join(target, 'manifest.json'), 'utf8'))).toBe(first);
      expect(readFileSync(join(target, 'greeting/SKILL.md'), 'utf8')).toContain('first');
      expect(readFileSync(join(pin, 'manifest.sha256'), 'utf8')).toBe(`${first}\n`);
      mkdirSync(join(pin, '.publish-lock'));
      expect(spawnSync(process.execPath, [script, source, target, pin]).status).toBe(1);
      expect(readFileSync(join(pin, 'manifest.sha256'), 'utf8')).toBe(`${first}\n`);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
