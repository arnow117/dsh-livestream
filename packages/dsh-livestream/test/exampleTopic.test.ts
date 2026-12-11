import { describe, expect, it, vi } from 'vitest';
import { topicText } from '../src/core/topicText';
import type { LiveChatEvent } from '../src/core/live';

function chat(id: string, origin: LiveChatEvent['origin']): LiveChatEvent {
  return { id, origin, kind: 'chat', platform: 'douyin', ts: 1, user: { id, name: id }, text: `消息 ${id}` };
}

function render(events: LiveChatEvent[], rehearsal = true, viewerCard = vi.fn(() => '真实观众记忆')) {
  const text = topicText({ kind: 'chat', id: 'topic', priority: 1, heat: 'quiet', createdAt: 1,
    picks: events.map((event) => ({ event, text: event.text, tags: [], score: 1 })) }, { rehearsal, viewerCard });
  return { text, viewerCard };
}

describe('example audience topic provenance', () => {
  it('labels an example even outside rehearsal and never looks up a real viewer card', () => {
    const { text, viewerCard } = render([chat('example-1', 'example')], false);
    expect(text).toContain('（示例观众）example-1');
    expect(text).not.toContain('真实只读观众');
    expect(viewerCard).not.toHaveBeenCalled();
  });

  it('keeps example, simulated and real labels distinct in a mixed rehearsal topic', () => {
    const { text, viewerCard } = render([chat('example-1', 'example'), chat('sim-1', 'simulated'), chat('real-1', 'platform')]);
    expect(text).toContain('（示例观众）example-1');
    expect(text).toContain('（模拟观众）sim-1');
    expect(text).toContain('（真实只读观众）real-1');
    expect(viewerCard).toHaveBeenCalledTimes(1);
    expect(viewerCard).toHaveBeenCalledWith({ id: 'real-1', name: 'real-1' });
  });
});

describe('example attention aggregation', () => {
  it('does not combine example and platform messages with the same viewer id', async () => {
    const { LiveAttention } = await import('../src/core/attention/attention');
    const attention = new LiveAttention(0);
    const example = { ...chat('example-event', 'example'), user: { id: 'same', name: '示例' }, text: '示例有什么好玩的？' };
    const real = { ...chat('real-event', 'platform'), user: { id: 'same', name: '真实' }, text: '真实观众今天好？' };
    attention.observe(example, false, 1);
    attention.observe(real, false, 2);
    const first = attention.next(3);
    expect(first?.kind).toBe('chat');
    if (first?.kind !== 'chat') throw new Error('expected chat');
    expect(first.picks[0].text).not.toMatch(/示例.*真实|真实.*示例/);
    expect(attention.next(4)?.kind).toBe('chat');
  });
});

describe('example trend provenance', () => {
  it('retains an example label when audience messages are promoted to a trend', async () => {
    const { LiveAttention } = await import('../src/core/attention/attention');
    const attention = new LiveAttention(0);
    for (let i = 0; i < 3; i++) {
      attention.observe({ ...chat(`example-${i}`, 'example'), text: '哈哈哈', emoteOnly: true }, false, i);
    }
    const topic = attention.next(10);
    expect(topic?.kind).toBe('trend');
    if (!topic) throw new Error('expected trend');
    expect(topicText(topic, { rehearsal: true })).toContain('示例');
  });
});
