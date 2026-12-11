import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LiveShow } from '../src/body/show';
import { arrange, gameRect } from '../src/stage/layout';
import { topicText } from '../src/core/topicText';
import type { TemplateManifest } from '../src/stage/protocol';

const chat = (id: string, text: string) => ({ kind: 'chat' as const, id, platform: 'bilibili' as const, ts: Date.now(), user: { id: `u-${id}`, name: `观众${id}` }, text });

describe('game layout', () => {
  const t = {
    format: 1, id: 't', name: 't', canvas: [1920, 1080], theme: {},
    widgets: [{ type: 'chat', x: 40, y: 100, w: 480, h: 900 }, { type: 'subtitle', x: 600, y: 800, w: 700, h: 200 }],
    layouts: { video: [{ type: 'video', x: 560, y: 112, w: 1100, h: 619 }, { type: 'subtitle', x: 560, y: 747, w: 1100, h: 295 }] },
  } as unknown as TemplateManifest;

  it('borrows the video layout and puts the game where the video goes', () => {
    const game = arrange(t, 'game');
    expect(game.find((s) => s.type === 'game')).toMatchObject({ x: 560, y: 112, w: 1100, h: 619 });
    expect(game.find((s) => s.type === 'game')?.hidden).toBeFalsy();
    expect(game.find((s) => s.type === 'video')?.hidden).toBe(true);
    expect(game.find((s) => s.type === 'subtitle')).toMatchObject({ x: 560, y: 747 });
    expect(arrange(t, 'chat').find((s) => s.type === 'game')?.hidden).toBe(true);
    expect(gameRect(t)).toEqual({ x: 560, y: 112, w: 1100, h: 619 });
  });

  it('keeps the same keys across layouts so widgets glide', () => {
    const keys = (m: 'chat' | 'video' | 'game') => arrange(t, m).map((s) => s.key).sort();
    expect(keys('chat')).toEqual(keys('game'));
    expect(keys('video')).toEqual(keys('game'));
  });
});

describe('replies while playing', () => {
  it('asks for a short line while she plays', () => {
    const topic = { kind: 'chat' as const, picks: [{ event: chat('1', '挖到钻石了吗'), text: '挖到钻石了吗', sources: [{ id: '1', live: false }], tags: [], score: 1 }], id: 'c', priority: 10, heat: 'quiet' as const, createdAt: 0 };
    expect(topicText(topic, { inGame: true })).toContain('你正在玩游戏，');
    expect(topicText(topic, { inGame: true })).toContain('不超过 30 字');
    expect(topicText(topic, {})).toContain('不超过 60 字');
  });
});
