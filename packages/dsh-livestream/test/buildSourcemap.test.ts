import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { canonicalSourceId, rewriteSourceMaps, rewriteSourceMapText } from '../build-sourcemap.mjs';

const created: string[] = [];

afterEach(() => {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** 包在 workspace 里，构建产物写到包外的隔离目录（发布流水线的形态）。 */
function isolatedFixture(): { root: string; packageRoot: string; outDir: string } {
  const root = mkdtempSync(join(tmpdir(), 'sourcemap-'));
  created.push(root);
  const packageRoot = join(root, 'packages', 'dsh-livestream');
  const outDir = join(root, 'out');
  mkdirSync(join(packageRoot, 'src', 'dsh'), { recursive: true });
  mkdirSync(join(outDir, 'chunks'), { recursive: true });
  mkdirSync(join(root, 'node_modules', 'ws', 'lib'), { recursive: true });
  return { root, packageRoot, outDir };
}

/** 构建产物写在包内的 lib/（本地开发形态）。 */
function inPackageFixture(): { root: string; packageRoot: string; outDir: string } {
  const { root, packageRoot } = isolatedFixture();
  const outDir = join(packageRoot, 'lib');
  mkdirSync(outDir, { recursive: true });
  mkdirSync(join(outDir, 'chunks'), { recursive: true });
  return { root, packageRoot, outDir };
}

/** map 目录指向目标文件的相对路径，与 esbuild 的写法一致。 */
function fromMap(mapDirectory: string, target: string): string {
  return relative(mapDirectory, target);
}

function sourceMap(sources: string[], sourcesContent: string[] = []): string {
  return `${JSON.stringify({
    version: 3,
    sources,
    sourcesContent: sourcesContent.map((content, index) => content || `content-${index}`),
    mappings: 'AAAA',
    names: [],
  }, null, 2)}\n`;
}

describe('source map 的可分发标识', () => {
  it('把跳出构建目录的绝对路径折回包根相对路径', () => {
    const { root, packageRoot, outDir } = isolatedFixture();
    const own = join(packageRoot, 'src', 'dsh', 'agent.ts');
    writeFileSync(own, 'export const agent = 1;\n');
    const mapPath = join(outDir, 'index.js.map');
    // 隔离构建：map 在构建目录里，源码在包内，esbuild 写出跳出目录的相对路径。
    writeFileSync(mapPath, sourceMap([fromMap(outDir, own)]));

    const updated = rewriteSourceMapText(readFileSync(mapPath, 'utf8'), {
      mapDirectory: outDir,
      packageRoot,
      logicalDirectory: 'lib',
    });

    expect(JSON.parse(updated).sources).toEqual(['../src/dsh/agent.ts']);
    expect(updated).not.toContain(root);
  });

  it('把依赖折成 node_modules 逻辑路径', () => {
    const { root, packageRoot, outDir } = isolatedFixture();
    const dependency = join(root, 'node_modules', 'ws', 'lib', 'constants.js');
    writeFileSync(dependency, 'export const constants = 1;\n');
    const mapPath = join(outDir, 'chunks', 'chunk.js.map');
    writeFileSync(mapPath, sourceMap([fromMap(join(outDir, 'chunks'), dependency)]));

    const updated = rewriteSourceMapText(readFileSync(mapPath, 'utf8'), {
      mapDirectory: join(outDir, 'chunks'),
      packageRoot,
      logicalDirectory: 'lib/chunks',
    });

    expect(JSON.parse(updated).sources).toEqual(['../../node_modules/ws/lib/constants.js']);
  });

  it('保留 sourcesContent、mappings 与 names 的原字节', () => {
    const { packageRoot, outDir } = isolatedFixture();
    const own = join(packageRoot, 'src', 'dsh', 'agent.ts');
    writeFileSync(own, 'export const agent = 1;\n');
    const original = sourceMap([fromMap(outDir, own)], ['const body = 1;']);
    const updated = rewriteSourceMapText(original, {
      mapDirectory: outDir,
      packageRoot,
      logicalDirectory: 'lib',
    });
    const before = JSON.parse(original);
    const after = JSON.parse(updated);
    expect(after.sourcesContent).toEqual(before.sourcesContent);
    expect(after.mappings).toBe(before.mappings);
    expect(after.names).toEqual(before.names);
  });

  it('已经是可分发标识时保持字节不变', () => {
    const { packageRoot, outDir } = inPackageFixture();
    const own = join(packageRoot, 'src', 'dsh', 'agent.ts');
    writeFileSync(own, 'export const agent = 1;\n');
    const original = sourceMap(['../src/dsh/agent.ts']);
    const updated = rewriteSourceMapText(original, {
      mapDirectory: outDir,
      packageRoot,
      logicalDirectory: 'lib',
    });
    expect(updated).toBe(original);
  });

  it('无法归类的源码让构建失败，而不是写出构建机路径', () => {
    const { root, packageRoot, outDir } = isolatedFixture();
    const outside = join(root, 'elsewhere', 'thing.js');
    mkdirSync(join(root, 'elsewhere'), { recursive: true });
    writeFileSync(outside, 'export const thing = 1;\n');
    const original = sourceMap([fromMap(outDir, outside)]);
    expect(() => rewriteSourceMapText(original, {
      mapDirectory: outDir,
      packageRoot,
      logicalDirectory: 'lib',
    })).toThrow(/无法给出可分发标识/);
  });

  it('同名依赖的不同版本用版本区分', () => {
    const { root, packageRoot, outDir } = isolatedFixture();
    const store = join(root, 'node_modules', '.pnpm');
    const older = join(store, 'ws@8.18.2', 'node_modules', 'ws', 'lib', 'constants.js');
    const newer = join(store, 'ws@8.18.3', 'node_modules', 'ws', 'lib', 'constants.js');
    mkdirSync(join(older, '..'), { recursive: true });
    mkdirSync(join(newer, '..'), { recursive: true });
    writeFileSync(older, 'export const constants = 1;\n');
    writeFileSync(newer, 'export const constants = 2;\n');
    const mapPath = join(outDir, 'index.js.map');
    writeFileSync(mapPath, sourceMap([
      fromMap(outDir, older),
      fromMap(outDir, newer),
    ]));

    const updated = rewriteSourceMapText(readFileSync(mapPath, 'utf8'), {
      mapDirectory: outDir,
      packageRoot,
      logicalDirectory: 'lib',
    });

    expect(JSON.parse(updated).sources).toEqual([
      '../node_modules/ws@8.18.2/lib/constants.js',
      '../node_modules/ws@8.18.3/lib/constants.js',
    ]);
  });

  it('改写构建目录里的全部 source map', async () => {
    const { packageRoot, outDir } = isolatedFixture();
    const own = join(packageRoot, 'src', 'dsh', 'agent.ts');
    writeFileSync(own, 'export const agent = 1;\n');
    writeFileSync(join(outDir, 'index.js.map'), sourceMap([fromMap(outDir, own)]));
    writeFileSync(join(outDir, 'chunks', 'chunk.js.map'), sourceMap([
      fromMap(join(outDir, 'chunks'), own),
    ]));

    const result = await rewriteSourceMaps({ outDir, packageRoot });

    expect(result).toEqual({ rewritten: 2, total: 2 });
    expect(JSON.parse(readFileSync(join(outDir, 'index.js.map'), 'utf8')).sources)
      .toEqual(['../src/dsh/agent.ts']);
    expect(JSON.parse(readFileSync(join(outDir, 'chunks', 'chunk.js.map'), 'utf8')).sources)
      .toEqual(['../../src/dsh/agent.ts']);
  });

  it('可分发标识不含构建机目录', () => {
    const { root, packageRoot } = isolatedFixture();
    const own = join(packageRoot, 'src', 'dsh', 'agent.ts');
    expect(canonicalSourceId(own, packageRoot)).toBe('src/dsh/agent.ts');
    expect(canonicalSourceId(join(root, 'node_modules', 'ws', 'lib', 'x.js'), packageRoot))
      .toBe('node_modules/ws/lib/x.js');
  });
});
