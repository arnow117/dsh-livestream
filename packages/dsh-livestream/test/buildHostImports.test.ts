import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import {
  assertHostImportsDeclared,
  assertLiteralDynamicSpecifiers,
  collectImportSpecifiers,
  isUrlLikeSpecifier,
  packageOfSpecifier,
} from '../build-host-imports.mjs';

/** 插件源码与产物里的宿主包必须都在 peerDependencies 里声明（FEAT-018 AC-06 返修）。 */
const MANIFEST = JSON.parse(readFileSync(resolve('package.json'), 'utf8'));

let root = '';
afterEach(() => { if (root) { rmSync(root, { recursive: true, force: true }); root = ''; } });

function scratch(): string {
  root = mkdtempSync(join(realpathSync(tmpdir()), 'dsh-host-imports-'));
  return root;
}

/** 一个宿主端产物目录。 */
function writeOutput(files: Record<string, string>): string {
  const out = join(scratch(), 'out');
  for (const [name, source] of Object.entries(files)) {
    const file = join(out, name);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, source);
  }
  return out;
}

/** 一个插件源码目录。 */
function writeSource(files: Record<string, string>): string {
  const source = join(scratch(), 'src');
  for (const [name, text] of Object.entries(files)) {
    const file = join(source, name);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, text);
  }
  return source;
}

it('宿主端产物里的动态 import 说明符也要核对声明', async () => {
  const out = writeOutput({ 'index.js': 'const load = () => import("@deepseek-ai/dsh-llm");\n' });
  await expect(assertHostImportsDeclared(out, { peerDependencies: {} })).rejects.toThrow(/未声明的宿主包：@deepseek-ai\/dsh-llm/);
  await expect(assertHostImportsDeclared(out, { peerDependencies: { '@deepseek-ai/dsh-llm': '0.2.2-rc.1' } })).resolves.toBeUndefined();
});

it('浏览器产物不查宿主包声明', async () => {
  const out = writeOutput({ 'client.js': 'import { jsx } from "@deepseek-ai/dsh-client-ui-layout";\n' });
  await expect(assertHostImportsDeclared(out, { peerDependencies: {} })).resolves.toBeUndefined();
});

it('按名字拼出来的说明符过不了形状检查', async () => {
  const source = writeSource({ 'a.ts': "const sdk = (name: string) => import('@deepseek-ai/' + name);\n" });
  await expect(assertLiteralDynamicSpecifiers(source)).rejects.toThrow(/动态 import 说明符不是字面量/);
});

it('字面量说明符带类型断言照样是字面量', async () => {
  const source = writeSource({ 'a.ts': "const sdk = () => import('@deepseek-ai/dsh-llm' as string);\n" });
  await expect(assertLiteralDynamicSpecifiers(source)).resolves.toBeUndefined();
});

it('文件 URL 一类的说明符放行', async () => {
  const source = writeSource({
    'a.ts': "const a = await import(/* @vite-ignore */ moduleUrl);\nconst b = await import(/* @vite-ignore */ pathToFileURL(loaderPath).href);\n",
  });
  await expect(assertLiteralDynamicSpecifiers(source)).resolves.toBeUndefined();
  expect(isUrlLikeSpecifier('moduleUrl')).toBe(true);
  expect(isUrlLikeSpecifier('pathToFileURL(loaderPath).href')).toBe(true);
  expect(isUrlLikeSpecifier("'@deepseek-ai/' + name")).toBe(false);
});

it('说明符归到包：作用域包取两段，其余取一段', () => {
  expect(packageOfSpecifier('@deepseek-ai/dsh-llm')).toBe('@deepseek-ai/dsh-llm');
  expect(packageOfSpecifier('schemastery')).toBe('schemastery');
});

it('私有登记用到的十项宿主 SDK 都在 peerDependencies 里声明', () => {
  const source = readFileSync(resolve('src/dsh/registrationPrivate.ts'), 'utf8');
  const { literals } = collectImportSpecifiers(source);
  const hostPackages = [...new Set(literals.filter((item) => item.startsWith('@deepseek-ai/')).map((item) => packageOfSpecifier(item)))].sort();
  expect(hostPackages).toEqual([
    '@deepseek-ai/cordis',
    '@deepseek-ai/dsh-agent',
    '@deepseek-ai/dsh-agent-loop',
    '@deepseek-ai/dsh-llm',
    '@deepseek-ai/dsh-session',
    '@deepseek-ai/dsh-session-projection',
    '@deepseek-ai/dsh-system-prompt',
    '@deepseek-ai/dsh-tool-executor-native',
    '@deepseek-ai/dsh-tools',
    '@deepseek-ai/dsh-typert-protocol',
  ]);
  for (const name of hostPackages) expect(Object.keys(MANIFEST.peerDependencies)).toContain(name);
});

it('插件源码里的宿主包都在 peerDependencies 里声明', async () => {
  const source = resolve('src');
  const declared = new Set(Object.keys(MANIFEST.peerDependencies ?? {}));
  const missing: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) { await walk(full); continue; }
      if (!/\.(ts|tsx|mjs|js)$/.test(entry.name)) continue;
      const { literals } = collectImportSpecifiers(readFileSync(full, 'utf8'));
      for (const specifier of literals) {
        if (specifier.startsWith('.') || specifier.startsWith('node:')) continue;
        const name = packageOfSpecifier(specifier);
        if (!name.startsWith('@deepseek-ai/')) continue;
        if (!declared.has(name)) missing.push(`${full}: ${name}`);
      }
    }
  };
  await walk(source);
  expect(missing).toEqual([]);
});
