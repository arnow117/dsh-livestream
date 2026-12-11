import { copyFile, cp, mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { digestTree, writeJsonAtomic } from './lib.mjs';

export async function assemblePluginRoot(source, out) {
  const pluginRoot = join(out, 'plugin-root');
  const builtLib = join(pluginRoot, 'lib');
  await mkdir(builtLib, { recursive: true });
  for (const entry of await readdir(out, { withFileTypes: true })) {
    if (entry.name === 'plugin-root' || entry.name.startsWith('plugin-root.manifest')) continue;
    if (entry.isDirectory()) await cp(join(out, entry.name), join(builtLib, entry.name), { recursive: true });
    else if (entry.isFile()) await copyFile(join(out, entry.name), join(builtLib, entry.name));
    else throw new Error(`构建产物里有特殊文件：${entry.name}`);
  }
  for (const name of ['package.json', 'LICENSE', 'README.md', 'cordis.patch.yml']) await copyFile(join(source, name), join(pluginRoot, name));
  for (const name of ['assets', 'stage']) await cp(join(source, name), join(pluginRoot, name), { recursive: true, verbatimSymlinks: false });
  const manifestPath = join(out, 'plugin-root.manifest.json');
  const digests = await digestTree(pluginRoot);
  await writeJsonAtomic(manifestPath, { schemaVersion: 1, pluginRoot: digests });
  return { pluginRoot, manifestPath, digests };
}
