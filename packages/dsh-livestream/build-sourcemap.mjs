// Source map 的 sources 必须是可分发标识。
//
// esbuild 把每个源码写成相对「source map 所在目录」的路径。隔离构建把产物写到
// 源码树之外时，这条相对路径会向上跳出构建目录、再折回源码的绝对路径，于是
// 构建工作站的目录（/Users/<user>/...）被写进产物。
//
// 这里按固定锚点重算标识：自有源码用插件包根相对路径（src/...），依赖用
// node_modules 逻辑路径（node_modules/<包名>/...，与 npm 安装后的形态一致）。
// mappings 按下标引用 sources，sourcesContent 也按下标对齐，所以只改 sources
// 的字符串不影响映射可用性。
//
// 改写只替换顶层 "sources": [...] 数组本身，其余字节原样保留。
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import path from 'node:path';

/** 插件包里构建产物的目录；发布流水线把它装配成 <插件根>/lib。 */
export const LIB_DIR = 'lib';

const NODE_MODULES = '/node_modules/';

function toPosix(value) {
  return value.split(path.sep).join('/');
}

/** 解析出 map 里 sources 指向的绝对路径。 */
function absoluteSource(mapDirectory, source) {
  return path.resolve(mapDirectory, source);
}

function realPath(target) {
  // 解析真实路径：macOS 的 /var → /private/var 等符号链接会让相对比较失真。
  // 文件可能尚未落盘，所以先解析最深的已存在祖先再拼回剩余段。
  let current = path.resolve(target);
  const trailing = [];
  for (;;) {
    try {
      return path.join(realpathSync(current), ...trailing);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(target);
      trailing.unshift(path.basename(current));
      current = parent;
    }
  }
}

/** 依赖的包名、版本与包内路径：pnpm 虚拟仓库目录名形如 <包名>@<版本>。 */
function dependencyCoordinates(absolutePath) {
  const match = /[/\\]\.pnpm[/\\]([^/\\]+)[/\\]node_modules[/\\](.+)$/.exec(absolutePath);
  if (!match) return null;
  const [, storeKey, tail] = match;
  const separator = storeKey.lastIndexOf('@');
  if (separator <= 0) return null;
  const name = storeKey.slice(0, separator).replace('+', '/');
  const version = storeKey.slice(separator + 1);
  // tail 以包名开头，去掉它才是包内路径。
  const rest = tail.startsWith(`${name}/`) ? tail.slice(name.length + 1) : tail;
  return { name, version, rest };
}

/**
 * 源码绝对路径 → 可分发标识。
 *
 * 包内源码用包根相对路径（src/...）；依赖用 node_modules 逻辑路径
 * （node_modules/<包名>/...），去掉 pnpm 虚拟仓库的 .pnpm/<包>@<版本> 层级。
 * 两种标识都只依赖仓库结构，不含构建机路径。
 */
export function canonicalSourceId(absolutePath, packageRoot) {
  // 两端都取真实路径：macOS 的 /var → /private/var 等符号链接会让相对比较失真。
  const realSource = realPath(absolutePath);
  const realPackageRoot = realPath(packageRoot);
  const relative = path.relative(realPackageRoot, realSource);
  if (relative && !relative.startsWith('..') && !path.isAbsolute(relative)) {
    return toPosix(relative);
  }
  const index = realSource.lastIndexOf(NODE_MODULES);
  if (index >= 0) {
    const tail = realSource.slice(index + NODE_MODULES.length);
    if (tail && !tail.startsWith('.')) return `node_modules/${tail}`;
  }
  throw new Error(
    `源码既不在插件包内也不在 node_modules 里，无法给出可分发标识：${realSource}`,
  );
}

/** 同一个可分发标识对应不同源码时，用带版本的标识区分。 */
function versionedSourceId(absolutePath) {
  const coordinates = dependencyCoordinates(absolutePath);
  if (!coordinates) return null;
  return `node_modules/${coordinates.name}@${coordinates.version}/${coordinates.rest}`;
}

/**
 * 把一个 source map 的 sources 改写成可分发标识。
 *
 * @param {string} text source map 原文
 * @param {object} options
 * @param {string} options.mapDirectory map 文件所在目录（物理路径）
 * @param {string} options.packageRoot 插件包根目录
 * @param {string} options.logicalDirectory map 在插件包内的目录（如 lib、lib/chunks）
 * @returns {string} 改写后的 source map 原文
 */
export function rewriteSourceMapText(text, { mapDirectory, packageRoot, logicalDirectory }) {
  const parsed = JSON.parse(text);
  if (!Array.isArray(parsed.sources)) {
    throw new Error('source map 缺少 sources 数组');
  }
  const absoluteSources = parsed.sources.map((source) => {
    if (typeof source !== 'string') {
      throw new Error('source map 的 sources 含有非字符串条目');
    }
    return realPath(absoluteSource(mapDirectory, source));
  });
  const identifiers = absoluteSources.map((absolute) => canonicalSourceId(absolute, packageRoot));

  // 同一个标识指向不同源码时（同名依赖的不同版本），改用带版本的标识。
  const byIdentifier = new Map();
  identifiers.forEach((identifier, index) => {
    const group = byIdentifier.get(identifier) ?? new Set();
    group.add(absoluteSources[index]);
    byIdentifier.set(identifier, group);
  });
  const resolved = identifiers.map((identifier, index) => {
    if (byIdentifier.get(identifier).size > 1) {
      const versioned = versionedSourceId(absoluteSources[index]);
      if (!versioned) {
        throw new Error(`source map 的可分发标识有重复且无法用版本区分：${identifier}`);
      }
      return versioned;
    }
    return identifier;
  });

  const rewritten = resolved.map((identifier) => path.posix.relative(logicalDirectory, identifier));
  if (JSON.stringify(rewritten) === JSON.stringify(parsed.sources)) return text;
  return replaceSourcesArray(text, rewritten);
}

/** 就地替换顶层的 "sources": [...] 数组，其余字节保持不变。 */
function replaceSourcesArray(text, sources) {
  const start = findTopLevelSourcesArray(text);
  const end = findArrayEnd(text, start);
  const serialized = `[${sources.map((source) => JSON.stringify(source)).join(', ')}]`;
  return text.slice(0, start) + serialized + text.slice(end + 1);
}

/** 找到顶层 "sources" 键对应数组的 '['。 */
function findTopLevelSourcesArray(text) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"') {
      const rest = text.slice(index + 1);
      if (depth === 1 && rest.startsWith('sources"')) {
        const colon = text.indexOf(':', index);
        const bracket = text.indexOf('[', colon);
        if (bracket < 0) throw new Error('source map 的 sources 字段不是数组');
        return bracket;
      }
      inString = true;
      continue;
    }
    if (character === '{' || character === '[') depth += 1;
    else if (character === '}' || character === ']') depth -= 1;
  }
  throw new Error('source map 缺少 sources 字段');
}

/** 找到与 start 处的 '[' 配对的 ']'，跳过字符串字面量里的括号。 */
function findArrayEnd(text, start) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const character = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"') {
      inString = true;
      continue;
    }
    if (character === '[') depth += 1;
    else if (character === ']') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  throw new Error('source map 的 sources 数组没有闭合');
}

/** 递归列出目录下的 .map 文件。 */
async function listSourceMaps(directory, prefix = '') {
  const found = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const child = path.join(directory, entry.name);
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) found.push(...await listSourceMaps(child, relative));
    else if (entry.name.endsWith('.map')) found.push(relative);
  }
  return found;
}

/**
 * 改写构建产物里的全部 source map。
 *
 * @param {object} options
 * @param {string} options.outDir 构建产物目录
 * @param {string} options.packageRoot 插件包根目录
 * @returns {Promise<{ rewritten: number, total: number }>}
 */
export async function rewriteSourceMaps({ outDir, packageRoot }) {
  const outputRoot = path.resolve(outDir);
  const maps = await listSourceMaps(outputRoot);
  let rewritten = 0;
  for (const relative of maps) {
    const file = path.join(outputRoot, relative);
    const text = await readFile(file, 'utf8');
    const updated = rewriteSourceMapText(text, {
      mapDirectory: path.dirname(file),
      packageRoot,
      logicalDirectory: path.posix.join(LIB_DIR, path.posix.dirname(relative)),
    });
    if (updated !== text) {
      await writeFile(file, updated);
      rewritten += 1;
    }
  }
  return { rewritten, total: maps.length };
}
