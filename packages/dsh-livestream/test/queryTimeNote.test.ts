import { describe, expect, it } from 'vitest';
import { queryTimeNote } from '../src/shared/readOnlyQuery';
import type { QueryResult, QuerySource } from '../src/shared/readOnlyQuery';

const unknownTime: QuerySource['providerTime'] = { kind: 'unknown', value: null, verbatim: null };
const observedTime = (value: string): QuerySource['providerTime'] => ({ kind: 'observed', value, verbatim: value });

const source = (name: string, providerTime: QuerySource['providerTime']): QuerySource =>
  ({ name, title: name, url: `https://example.com/${name}`, retrievedAt: '2026-11-28T06:00:00.000Z', providerTime });

const newsResult = (sources: QuerySource[]): QueryResult =>
  ({ kind: 'public_search', status: 'evidence', evidenceText: '摘录', sources });

describe('queryTimeNote', () => {
  it('states that all-unknown sources cannot support recency claims', () => {
    const note = queryTimeNote(newsResult([source('a', unknownTime), source('b', unknownTime), source('c', unknownTime)]));
    expect(note).toContain('3 条来源都没有可确认的发布时间');
    expect(note).toContain('retrievedAt 只是检索时间');
    expect(note).toContain('不得说成「最近」');
    expect(note).toContain('无法确认时效');
    expect(note).toContain('不是检索内容');
  });

  it('only grants timeliness to the dated entries when dates are mixed', () => {
    const note = queryTimeNote(newsResult([source('a', unknownTime), source('b', observedTime('2026-11-20T00:00:00Z'))]));
    expect(note).toContain('只有 1 条带有可确认的时间');
    expect(note).toContain('其余没有发布时间');
    expect(note).toContain('内容里提到');
  });

  it('describes an all-dated result without the recency prohibition', () => {
    const note = queryTimeNote(newsResult([source('a', observedTime('2026-11-20T00:00:00Z'))]));
    expect(note).toContain('都带有可确认的时间');
    expect(note).not.toContain('都没有可确认的发布时间');
  });

  it('returns no note for non-evidence or non-search results', () => {
    expect(queryTimeNote({ ...newsResult([source('a', unknownTime)]), status: 'limited', limitation: 'x' })).toBe('');
    expect(queryTimeNote({ ...newsResult([]), status: 'empty' })).toBe('');
    expect(queryTimeNote({ kind: 'weather', status: 'evidence', evidenceText: 'x', sources: [source('a', unknownTime)] })).toBe('');
    expect(queryTimeNote({ kind: 'weather', status: 'limited', evidenceText: '', sources: [], limitation: 'y' })).toBe('');
  });
});
