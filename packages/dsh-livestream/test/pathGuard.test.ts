import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertNoPathLeaks,
  homeFragmentHits,
  pinnedRootsFrom,
  scanArchive,
  scanTree,
  sourceMapViolations,
} from '../../../release/pipeline/path-guard.mjs';

const created: string[] = [];

afterEach(() => {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** 造一个目录树：{相对路径: 内容}。 */
function tree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'path-guard-'));
  created.push(root);
  for (const [name, content] of Object.entries(files)) {
    const target = join(root, name);
    mkdirSync(join(target, '..'), { recursive: true });
    writeFileSync(target, content);
  }
  return root;
}

/** 造一个归档：{相对路径: 内容}，另附可选的 assets.json。 */
function archive(files: Record<string, string>): string {
  const root = tree(files);
  const output = join(mkdtempSync(join(tmpdir(), 'path-guard-tar-')), 'candidate.tar.gz');
  created.push(join(output, '..'));
  execFileSync('/usr/bin/tar', ['-czf', output, '-C', root, '.']);
  return output;
}

function sourceMap(sources: string[]): string {
  return JSON.stringify({ version: 3, sources, sourcesContent: [], mappings: '', names: [] });
}

const ASSETS = {
  components: [
    { id: 'collector', bundle: 'vendor/collector', treeSha256: 'a'.repeat(64) },
    { id: 'voice-cli', bundle: 'vendor/yovoice', treeSha256: 'b'.repeat(64) },
    { id: 'voice-engine', archive: 'engine/audio-v0.9.1.tar.gz' },
  ],
};

describe('归档路径泄露守卫', () => {
  it('识别用户目录片段的绝对写法', () => {
    expect(homeFragmentHits('const home = "/Users/alice/studio";')).toEqual(['alice']);
  });

  it('识别用户目录片段的嵌入相对写法', () => {
    expect(homeFragmentHits('"../../../../Users/alice/studio/packages/x.ts"')).toEqual(['alice']);
    expect(homeFragmentHits('"../../home/build/studio/packages/x.ts"')).toEqual(['build']);
  });

  it('不把正当的代码示例算成机器路径', () => {
    expect(homeFragmentHits('const dir = "/Users/owner/materials";')).toEqual([]);
    expect(homeFragmentHits('const dir = "/home/user/materials";')).toEqual([]);
  });

  it('source map 的 sources 越出归档根即判泄露', () => {
    const violations = sourceMapViolations(
      ['../../../../Users/alice/studio/packages/x.ts'],
      'plugin/lib',
    );
    expect(violations.map((item) => item.kind)).toEqual(['map-escaping-source']);
  });

  it('source map 的 sources 是绝对路径即判泄露', () => {
    const violations = sourceMapViolations(['/Users/alice/studio/x.ts'], 'plugin/lib');
    expect(violations.map((item) => item.kind)).toEqual(['map-absolute-source']);
  });

  it('source map 的 sources 仍留在归档根内即通过', () => {
    expect(sourceMapViolations(['../src/dsh/agent.ts'], 'plugin/lib')).toEqual([]);
    expect(sourceMapViolations(['../../node_modules/ws/lib/constants.js'], 'plugin/lib/chunks')).toEqual([]);
  });

  it('扫出自有内容里的机器路径', async () => {
    const root = tree({
      'plugin/lib/agent.js': 'const home = "/Users/alice/studio";\n',
      'plugin/lib/agent.js.map': sourceMap(['../src/dsh/agent.ts']),
    });
    const findings = await scanTree(root);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ member: 'plugin/lib/agent.js', kind: 'home-path' });
  });

  it('按 assets.json 的摘要固定内容定界，上游示例不误判', () => {
    expect(pinnedRootsFrom(ASSETS)).toEqual(['vendor/collector', 'vendor/yovoice', 'engine']);
  });

  it('上游固定内容里的正当示例不算泄露', async () => {
    const root = tree({
      'vendor/collector/node_modules/@types/node/process.d.ts': 'const p = "/Users/upstream/work";\n',
      'vendor/collector/node_modules/playwright-core/lib/coreBundle.js': 'const p = "/home/pwuser";\n',
      'plugin/lib/agent.js.map': sourceMap(['../src/dsh/agent.ts']),
    });
    const findings = await scanTree(root, { pinnedRoots: pinnedRootsFrom(ASSETS) });
    expect(findings).toEqual([]);
  });

  it('实际归档守卫拦下带机器路径的归档', async () => {
    const path = archive({
      'assets.json': JSON.stringify(ASSETS),
      'plugin/lib/agent.js.map': sourceMap(['../../../../Users/alice/studio/packages/x.ts']),
    });
    await expect(assertNoPathLeaks(path)).rejects.toThrow(/归档含路径泄露/);
  });

  it('实际归档守卫放行干净的归档', async () => {
    const path = archive({
      'assets.json': JSON.stringify(ASSETS),
      'plugin/lib/agent.js.map': sourceMap(['../src/dsh/agent.ts']),
      'plugin/lib/agent.js': 'export const agent = 1;\n',
      'vendor/collector/node_modules/@types/node/process.d.ts': 'const p = "/Users/upstream/work";\n',
    });
    const findings = await scanArchive(path, { pinnedRoots: pinnedRootsFrom(ASSETS) });
    expect(findings).toEqual([]);
    await expect(assertNoPathLeaks(path)).resolves.toMatchObject({ findings: 0 });
  });

  it('归档自带 assets.json 时守卫自己定界', async () => {
    const path = archive({
      'assets.json': JSON.stringify(ASSETS),
      'vendor/collector/node_modules/@types/node/process.d.ts': 'const p = "/Users/upstream/work";\n',
    });
    await expect(assertNoPathLeaks(path)).resolves.toMatchObject({ findings: 0 });
  });
});
