/**
 * 宿主端产物的宿主包依赖检查（FEAT-018 AC-06 返修）。
 *
 * 正式安装是复制安装：安装件落到版本目录后没有包管理器补依赖，
 * 产物里写着的宿主包在安装件里解析不到——预设挂着的 agent 入口就起不来，
 * 宿主把预设标成 broken，原生会话创建随之失败。宿主提供的包必须写进
 * peerDependencies，由安装器按包管理器的做法把宿主正在用的那份挂回安装件。
 *
 * 两道检查（如实）：
 * - 声明检查看宿主端产物的 .js：静态 import 说明符（`import ... from` 与
 *   动态 `import(...)`）里的宿主包都必须在 peerDependencies 里声明过。
 *   控制台与舞台页是浏览器产物（React 由宿主外壳提供），不在范围内。
 * - 形状检查看插件源码：动态 import 的说明符必须是字面量。按名字拼出来的
 *   说明符（`import('@deepseek-ai/' + name)`）声明检查核对不了，标准安装里
 *   也必然解析不到：私有登记入口就是这样不挂载的（AC-06）。文件 URL 一类的
 *   说明符按 URL 形状放行。
 *
 * 声明检查只查“有没有声明”，不查宿主是否真的提供、声明范围是否被满足：
 * 那两件事由安装器在目标宿主上判定（见 release/workbench/install.mjs）。
 */
import { builtinModules } from 'node:module';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';

/** 浏览器产物：React 由宿主外壳提供，不查宿主包声明。 */
const BROWSER_ENTRIES = new Set(['client.js', 'stage.js']);

/**
 * 逐字拷贝的固定发件入口闭包（src/publicChat/dyhub/，.mjs）：它们是发件入口的
 * 本地源码与构建支撑，依赖的第三方包也不随安装件分发，不在本检查范围内。
 */
const VERBATIM_SOURCE_PREFIX = 'publicChat/dyhub/';

/** 静态 import：`import ... from 'x'`。 */
const STATIC_IMPORT = /(?:^|[\s;])import\s[^'"]*from\s*['"]([^'"]+)['"]/g;
/** 动态 import 的字面量说明符：`import('x')`。 */
const DYNAMIC_IMPORT = /(?:^|[^\w$])import\s*\(\s*(['"])((?:\\.|(?!\1)[^\\])*)\1\s*(?:as\s+[A-Za-z_$][\w$]*)?\s*\)/g;
/** 副作用 import：`import 'x'`。 */
const SIDE_EFFECT_IMPORT = /(?:^|[\s;])import\s+['"]([^'"]+)['"]/g;
/** 动态 import 的调用位置：`import(`。 */
const DYNAMIC_CALL = /\bimport\s*\(/g;
/**
 * 动态 import 的参数是单个字面量：`import('x')`。拼接出来的说明符不算。
 * 末尾的 TypeScript 类型断言（`import('x' as string)`）不改变说明符的字面量形状。
 */
const LITERAL_ARGUMENT = /^\s*(['"])((?:\\.|(?!\1)[^\\])*)\1\s*(?:as\s+[A-Za-z_$][\w$]*)?\s*\)/;

/** 注释不是说明符的一部分：先去掉再判断形状。 */
export function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:])\/\/[^\n]*/g, '$1 ');
}

/**
 * 说明符像不像文件路径或 URL：只有这一类允许用非字面量说明符。
 * 变量名带 Url/URL/Path/Href 后缀，或整个说明符是 .href 取值。
 */
export function isUrlLikeSpecifier(expression) {
  const text = expression.trim();
  if (!text) return false;
  if (/\.href\s*$/.test(text)) return true;
  return /[A-Za-z0-9_$]*(?:Url|URL|Path|Href)$/.test(text);
}

/** `import(` 之后的参数表达式：按括号配平取到对应的右括号。 */
function readArgumentExpression(text, start) {
  let depth = 0;
  for (let index = start; index < text.length; index += 1) {
    const character = text[index];
    if (character === '(') depth += 1;
    else if (character === ')') {
      if (depth === 0) return text.slice(start, index);
      depth -= 1;
    }
  }
  return text.slice(start);
}

/** 一个文件里的 import 说明符：字面量的与非字面量的分开报。 */
export function collectImportSpecifiers(source) {
  const text = stripComments(source);
  const literals = new Set();
  for (const match of text.matchAll(STATIC_IMPORT)) literals.add(match[1]);
  for (const match of text.matchAll(DYNAMIC_IMPORT)) literals.add(match[2]);
  for (const match of text.matchAll(SIDE_EFFECT_IMPORT)) literals.add(match[1]);
  const computed = [];
  for (const match of text.matchAll(DYNAMIC_CALL)) {
    const rest = text.slice(match.index + match[0].length);
    if (LITERAL_ARGUMENT.test(rest)) continue;
    computed.push(readArgumentExpression(rest, 0).trim());
  }
  return { literals: [...literals], computed };
}

/** 说明符属于哪个包：作用域包取前两段，其余取第一段。 */
export function packageOfSpecifier(specifier) {
  return specifier.startsWith('@') ? specifier.split('/').slice(0, 2).join('/') : specifier.split('/')[0];
}

/**
 * 宿主端产物的宿主包必须都在 peerDependencies 里声明。
 *
 * @param {string} outDir 宿主端产物目录
 * @param {object} manifest 插件的 package.json
 */
export async function assertHostImportsDeclared(outDir, manifest) {
  const declared = new Set(Object.keys(manifest.peerDependencies ?? {}));
  const specifiers = new Set();
  const walk = async (dir) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { await walk(full); continue; }
      if (!entry.isFile() || !entry.name.endsWith('.js')) continue;
      if (BROWSER_ENTRIES.has(entry.name)) continue;
      for (const specifier of collectImportSpecifiers(await readFile(full, 'utf8')).literals) specifiers.add(specifier);
    }
  };
  await walk(path.resolve(outDir));
  const builtins = new Set([...builtinModules, ...builtinModules.map((name) => `node:${name}`)]);
  const missing = [...specifiers]
    .filter((specifier) => !specifier.startsWith('.') && !builtins.has(specifier))
    .map((specifier) => packageOfSpecifier(specifier))
    .filter((name) => !declared.has(name));
  if (missing.length) {
    throw new Error(`宿主端产物引用了未声明的宿主包：${[...new Set(missing)].join('、')}；请写进 package.json 的 peerDependencies，由安装器挂回安装件`);
  }
}

/**
 * 插件源码里的动态 import 说明符必须是字面量。
 *
 * @param {string} sourceRoot 插件源码根
 */
export async function assertLiteralDynamicSpecifiers(sourceRoot) {
  const offenders = [];
  const walk = async (dir) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { await walk(full); continue; }
      if (!entry.isFile() || !/\.(ts|tsx|mjs|js)$/.test(entry.name)) continue;
      if (path.relative(sourceRoot, full).startsWith(VERBATIM_SOURCE_PREFIX)) continue;
      const { computed } = collectImportSpecifiers(await readFile(full, 'utf8'));
      for (const expression of computed) {
        if (isUrlLikeSpecifier(expression)) continue;
        offenders.push(`${path.relative(sourceRoot, full)}: ${expression}`);
      }
    }
  };
  await walk(path.resolve(sourceRoot));
  if (offenders.length) {
    throw new Error(`插件源码的动态 import 说明符不是字面量：${offenders.join('；')}；宿主包必须写进 package.json 的 peerDependencies，由安装器挂回安装件`);
  }
}
