/**
 * 公开归档的路径泄露守卫（FEAT-023 T005）。
 *
 * 构建产物里的 source map 会记录每个源码文件的位置。构建目录与源码树不在同一处时，
 * 这些相对路径会跳出构建目录再折回构建机的绝对目录，把工作站的用户目录写进产物。
 *
 * 守卫查两件事（只查自有内容）：
 *   1. source map 的 sources 必须是相对路径，且解析后仍在归档根内；
 *   2. 自有内容里不得出现用户目录片段（绝对写法，或经 ../ 折回的嵌入写法）。
 *
 * 上游固定内容（assets.json 里按摘要固定的那几棵树）不在扫描范围：它们的字节由
 * treeSha256 固定，其中的 /Users/<示例> 是上游文档里的正当代码示例，不能算作泄露。
 */
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';

/** 二进制成员：按字节读会出乱码，路径片段扫描只看文本成员。 */
const BINARY_EXTENSIONS = new Set([
  '.webm', '.mp3', '.wav', '.m4a', '.mp4', '.ogg', '.jpg', '.jpeg', '.png', '.gif',
  '.ico', '.webp', '.ttf', '.otf', '.woff', '.woff2', '.zip', '.gz', '.tgz', '.tar',
  '.wasm', '.node', '.dylib', '.so', '.dll', '.exe', '.bin', '.dat',
]);

/** 归档成员里属于上游固定内容的根目录（按 assets.json 的清单推出）。 */
export function pinnedRootsFrom(assets) {
  const roots = new Set();
  for (const component of assets?.components ?? []) {
    if (typeof component.bundle === 'string') roots.add(component.bundle);
    if (typeof component.archive === 'string') roots.add(path.posix.dirname(component.archive));
  }
  return [...roots].filter(Boolean);
}

/**
 * 用户目录片段：/Users/<名>/ 与 /home/<名>/。
 *
 * 前面的边界只排除单词字符与连字符，因此嵌入相对写法（../../../../Users/<名>/…）
 * 也会命中；而 someUsers/x 这种没有斜杠的写法不会命中。
 */
const HOME_FRAGMENT = /(?:^|[^\w-])\/(?:Users|home)\/([A-Za-z0-9._-]+)(?:\/|$)/g;

/** 文档里常见的示例用户名，不当作泄露。 */
const PLACEHOLDER_USERS = new Set([
  'owner', 'user', 'users', 'username', 'yourname', 'your-name', 'your_name',
  'name', 'example', 'examples', 'someone', 'somebody', 'me', 'foo', 'bar',
  'test', 'testing', 'tmp', 'temp', 'dev', 'developer', 'ci', 'runner',
]);

/**
 * 文本里的用户目录片段。
 *
 * 绝对写法（/Users/<名>/…）与经 ../ 折回的嵌入写法（…/../Users/<名>/…）都算命中：
 * 后者的片段本身就带着 /Users/<名>/，正则不区分前��写法。
 */
export function homeFragmentHits(text) {
  const hits = [];
  for (const match of text.matchAll(HOME_FRAGMENT)) {
    if (!PLACEHOLDER_USERS.has(match[1])) hits.push(match[1]);
  }
  return hits;
}

function isPinned(member, pinnedRoots) {
  return pinnedRoots.some((root) => member === root || member.startsWith(`${root}/`));
}

async function* walk(root, prefix = '') {
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const member = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) yield* walk(full, member);
    else if (entry.isFile()) yield { member, full };
  }
}

function isBinaryMember(member) {
  return BINARY_EXTENSIONS.has(path.posix.extname(member).toLowerCase());
}

/**
 * 一个 source map 的 sources 是否越出归档根。
 *
 * @param {string[]} sources source map 的 sources 数组
 * @param {string} mapDirectory map 成员在归档内的目录
 * @returns {Array<{ kind: string, detail: string }>}
 */
export function sourceMapViolations(sources, mapDirectory) {
  const violations = [];
  for (const source of sources) {
    if (typeof source !== 'string') continue;
    if (path.posix.isAbsolute(source)) {
      violations.push({ kind: 'map-absolute-source', detail: source });
      continue;
    }
    const resolved = path.posix.normalize(path.posix.join(mapDirectory, source));
    if (resolved.startsWith('..')) {
      violations.push({ kind: 'map-escaping-source', detail: source });
      continue;
    }
    // 解析后仍在归档内，却带着用户目录片段：嵌入相对路径的机器路径。
    for (const user of homeFragmentHits(source)) {
      violations.push({ kind: 'map-home-path', detail: `${source}（用户目录片段 /${user}/）` });
    }
  }
  return violations;
}

/**
 * 扫描已解包的归档目录。
 *
 * @param {string} root 已解包的归档根目录
 * @param {object} options
 * @param {string[]} options.pinnedRoots 上游固定内容的根目录（不扫描）
 * @returns {Promise<Array<{ member: string, kind: string, detail: string }>>}
 */
export async function scanTree(root, { pinnedRoots = [] } = {}) {
  const findings = [];
  for await (const { member, full } of walk(root)) {
    if (isPinned(member, pinnedRoots)) continue;
    if (isBinaryMember(member)) continue;
    const text = await readFile(full, 'utf8');
    if (member.endsWith('.map')) {
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        findings.push({ member, kind: 'map-unreadable', detail: 'source map 不是合法 JSON' });
        continue;
      }
      const mapDirectory = path.posix.dirname(member);
      for (const violation of sourceMapViolations(parsed.sources ?? [], mapDirectory)) {
        findings.push({ member, ...violation });
      }
      continue;
    }
    for (const user of homeFragmentHits(text)) {
      findings.push({ member, kind: 'home-path', detail: `用户目录片段 /${user}/` });
    }
  }
  return findings;
}

/** 解包归档到临时目录并扫描。 */
export async function scanArchive(archive, { pinnedRoots = [] } = {}) {
  const target = await mkdtemp(path.join(tmpdir(), 'dsh-archive-scan-'));
  try {
    await extractArchive(archive, target);
    return await scanTree(target, { pinnedRoots });
  } finally {
    await rm(target, { recursive: true, force: true });
  }
}

function extractArchive(archive, target) {
  return new Promise((resolve, reject) => {
    const child = spawn('/usr/bin/tar', ['-xzf', archive, '-C', target], { stdio: 'ignore' });
    child.once('error', reject);
    child.once('close', (code) => (code === 0
      ? resolve()
      : reject(new Error(`解包归档失败：exit ${code}`))));
  });
}

/** 读归档里的 assets.json；读不到时按「无固定内容」处理，扫描更严。 */
export async function readArchiveAssets(archive) {
  try {
    return JSON.parse(await readMember(archive, 'assets.json'));
  } catch {
    return null;
  }
}

function readMember(archive, member) {
  return new Promise((resolve, reject) => {
    const child = spawn('/usr/bin/tar', ['-xOf', archive, `./${member}`], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const chunks = [];
    child.stdout.on('data', (chunk) => chunks.push(chunk));
    child.once('error', reject);
    child.once('close', (code) => {
      if (code !== 0) reject(new Error(`归档缺少 ${member}`));
      else resolve(Buffer.concat(chunks).toString('utf8'));
    });
  });
}

/**
 * 扫描归档并断言没有路径泄露。
 *
 * @param {string} archive 归档路径
 * @returns {Promise<{ findings: number, pinnedRoots: string[] }>}
 */
export async function assertNoPathLeaks(archive) {
  const assets = await readArchiveAssets(archive);
  const pinnedRoots = pinnedRootsFrom(assets);
  const findings = await scanArchive(archive, { pinnedRoots });
  if (findings.length) {
    const detail = findings.slice(0, 20)
      .map((finding) => `  ${finding.member}（${finding.kind}）：${finding.detail}`)
      .join('\n');
    throw new Error(`归档含路径泄露，共 ${findings.length} 处：\n${detail}`);
  }
  return { findings: 0, pinnedRoots };
}
