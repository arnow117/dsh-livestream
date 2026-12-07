import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

describe('platform-specific persona', () => {
  it('keeps the existing Bili persona and adds a read-only local Douyin persona', () => {
    const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8');
    const bili = patch.slice(patch.indexOf('id: preset-dsh-livestream\n'), patch.indexOf('id: preset-dsh-livestream-douyin'));
    const douyin = patch.slice(patch.indexOf('id: preset-dsh-livestream-douyin'), patch.length);
    expect(bili).toContain('你正在 B 站直播间当主播');
    expect(douyin).toContain('抖音只读接入 / 本地舞台');
    expect(douyin).toContain('查询工具实际可用时');
    expect(douyin).not.toContain('仅可用 show_stats');
    expect(douyin).toContain('没有账号操作');
    expect(douyin).not.toContain('view_profile');
    expect(douyin).not.toContain('dsh-game/agent');
  });
});
