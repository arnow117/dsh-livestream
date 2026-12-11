/**
 * publicChat 专用 runner：显式发现本目录的 .case.ts，不由普通测试配置发现。
 * 缓存路径可由 DSH_PUBLIC_CHAT_VITEST_CACHE 指定；Web 旅程使用独立配置。
 */
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const here = dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root: join(here, '..', '..'),
  // 缓存写入系统临时目录，不写包内受保护路径（vitest 3 顶层 cacheDir）。
  cacheDir: process.env.DSH_PUBLIC_CHAT_VITEST_CACHE ?? join(tmpdir(), 'dsh-public-chat-vitest-cache'),
  test: {
    include: ['test/publicChat/**/*.case.ts'],
    exclude: ['**/node_modules/**'],
    reporters: ['default'],
  },
});
