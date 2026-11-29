import { describe, expect, it } from 'vitest';
import { QueryTurns } from '../src/dsh/queryTurns';

describe('query turn ownership', () => {
  it('retains an invalidated query lease when the same turn takes another step after an epoch change', () => {
    const turns = new QueryTurns();
    const agent = {};
    const signal = new AbortController().signal;
    turns.remember('query', [{ participant: 'owner', text: '北京天气如何' }]);
    const old = turns.begin(agent, 1, 's', 'old-epoch', signal, [{ id: 'query' }]);
    expect(turns.claim(old)).toBe(true);
    turns.invalidateAll();
    const continuation = turns.begin(agent, 1, 's', 'new-epoch', new AbortController().signal, []);
    expect(continuation).toBe(old);
    expect(turns.forTurn('s', 1)).toBe(old);
    expect(continuation.called).toBe(true);
    expect(continuation.valid()).toBe(false);
    const next = turns.begin(agent, 2, 's', 'new-epoch', new AbortController().signal, []);
    expect(next.valid()).toBe(true);
    expect(next).not.toBe(old);
  });

  it('binds input to the actual agent, turn, epoch and signal, and enforces one remote call', () => {
    const turns = new QueryTurns();
    const agent = {};
    const signal = new AbortController();
    turns.remember('message-a', [{ participant: 'a', text: '北京天气' }]);
    const lease = turns.begin(agent, 5, 'session', 'epoch', signal.signal, [{ id: 'message-a' }]);
    expect(lease.inputs).toEqual([{ participant: 'a', text: '北京天气' }]);
    expect(turns.find(agent, signal.signal)).toBe(lease);
    expect(turns.find({}, signal.signal)).toBeUndefined();
    expect(turns.find(agent, new AbortController().signal)).toBeUndefined();
    expect(turns.claim(lease)).toBe(true);
    expect(turns.claim(lease)).toBe(false);
    signal.abort();
    expect(lease.valid()).toBe(false);
  });

  it('does not borrow a location from another participant or an unrelated input', () => {
    const turns = new QueryTurns();
    const signal = new AbortController();
    turns.remember('message', [{ participant: 'a', text: '天气怎样' }, { participant: 'b', text: '我在北京' }]);
    const lease = turns.begin({}, 1, 's', 'e', signal.signal, [{ id: 'message' }]);
    expect(turns.authorizesWeather(lease, '北京')).toBe(false);
  });
});

it('accepts a city-only clarification only from the participant who asked and only in the same epoch', () => {
  const turns = new QueryTurns();
  const agent = {};
  const signal1 = new AbortController();
  turns.remember('q', [{ participant: 'a', text: '天气如何' }]);
  const question = turns.begin(agent, 1, 's', 'e', signal1.signal, [{ id: 'q' }]);
  turns.observeReply(question, '请问是哪个城市？');
  turns.finishTurn(question);
  turns.remember('b', [{ participant: 'b', text: '北京' }]);
  const other = turns.begin(agent, 2, 's', 'e', new AbortController().signal, [{ id: 'b' }]);
  expect(turns.authorizesWeather(other, '北京')).toBe(false);
  turns.remember('a', [{ participant: 'a', text: '北京' }]);
  const same = turns.begin(agent, 3, 's', 'e', new AbortController().signal, [{ id: 'a' }]);
  expect(turns.authorizesWeather(same, '北京')).toBe(true);
  turns.invalidateAll();
  turns.remember('new', [{ participant: 'a', text: '北京' }]);
  const nextEpoch = turns.begin(agent, 4, 's', 'new', new AbortController().signal, [{ id: 'new' }]);
  expect(turns.authorizesWeather(nextEpoch, '北京')).toBe(false);
});

it('does not send a public-search query that was not in the current trusted input', () => {
  const turns = new QueryTurns();
  turns.remember('q', [{ participant: 'a', text: 'OBS Studio 许可证是什么' }]);
  const lease = turns.begin({}, 1, 's', 'e', new AbortController().signal, [{ id: 'q' }]);
  expect(turns.authorizesSearch(lease, 'OBS Studio 许可证')).toBe(true);
  expect(turns.authorizesSearch(lease, '另一个人的私有问题')).toBe(false);
});

describe('public search equivalent matching', () => {
  function setup(text: string) {
    const turns = new QueryTurns();
    turns.remember('question', [{ participant: 'a', text }]);
    const lease = turns.begin({}, 1, 's', 'e', new AbortController().signal, [{ id: 'question' }]);
    return { turns, lease };
  }

  it.each([
    ['case differences', 'OBS Studio许可证是什么', 'obs studio许可证'],
    ['case differences', 'obs studio许可证是什么', 'OBS Studio许可证'],
    ['extra or repeated whitespace', 'OBS  Studio  许可证是什么', 'OBS  Studio 许可证'],
    ['extra or repeated whitespace', 'OBS Studio 许可证是什么', 'OBS Studio  许可证'],
    ['leading and trailing whitespace', '  OBS Studio许可证是什么　', 'OBS Studio许可证'],
    ['Chinese or English punctuation', 'OBS Studio，许可证是什么？', 'OBS Studio许可证是什么'],
    ['Chinese or English punctuation', 'OBS Studio,许可证是什么?', 'OBS Studio许可证是什么'],
    ['fullwidth or halfwidth punctuation', 'OBS Studio（许可证）是什么', 'OBS Studio许可证是什么'],
    ['fullwidth or halfwidth punctuation', 'OBS Studio！许可证是什么', 'OBS Studio许可证'],
  ] as const)('accepts a question variant with %s', (_label, text, query) => {
    const { turns, lease } = setup(text);
    expect(turns.authorizesSearch(lease, query)).toBe(true);
  });

  it.each([
    ['a paraphrase', 'OBS Studio许可证是什么', 'OBS的授权协议是什么'],
    ['words added to the original question', 'OBS Studio许可证是什么', 'OBS Studio许可证是什么啊'],
    ['words added to the original question', 'OBS Studio许可证是什么', '免费的OBS Studio许可证是什么'],
    ['a different question', 'OBS Studio许可证是什么', '今天北京天气怎么样'],
    ['an empty query', 'OBS Studio许可证是什么', ''],
    ['a whitespace-only query', 'OBS Studio许可证是什么', '   '],
    ['a punctuation-only query', 'OBS Studio许可证是什么', '？！！'],
    ['omitting whitespace present in the original', 'OBS Studio 许可证是什么', 'OBS Studio许可证'],
  ] as const)('still rejects %s', (_label, text, query) => {
    const { turns, lease } = setup(text);
    expect(turns.authorizesSearch(lease, query)).toBe(false);
  });
});

it('requires an explicit matching date instead of treating a relative or dated forecast as current weather', () => {
  const turns = new QueryTurns();
  turns.remember('relative', [{ participant: 'a', text: '北京明天天气如何' }]);
  const relative = turns.begin({}, 1, 's', 'e', new AbortController().signal, [{ id: 'relative' }]);
  expect(turns.authorizesWeather(relative, '北京')).toBe(false);
  turns.remember('dated', [{ participant: 'a', text: '北京 2026-11-12 天气预报' }]);
  const dated = turns.begin({}, 2, 's', 'e', new AbortController().signal, [{ id: 'dated' }]);
  expect(turns.authorizesWeather(dated, '北京')).toBe(false);
  expect(turns.authorizesWeather(dated, '北京', '2026-11-12')).toBe(true);
  expect(turns.authorizesWeather(dated, '北京', '2026-11-13')).toBe(false);
});

it('retains a location only for the same participant’s bounded date clarification', () => {
  const turns = new QueryTurns();
  const agent = {};
  turns.remember('question', [{ participant: 'a', text: '北京天气预报' }]);
  const question = turns.begin(agent, 1, 's', 'e', new AbortController().signal, [{ id: 'question' }]);
  turns.observeReply(question, '请明确查询日期。');
  turns.finishTurn(question);
  turns.remember('date', [{ participant: 'a', text: '2026-11-12' }]);
  const clarification = turns.begin(agent, 2, 's', 'e', new AbortController().signal, [{ id: 'date' }]);
  expect(turns.authorizesWeather(clarification, '北京', '2026-11-12')).toBe(true);
  turns.remember('other', [{ participant: 'b', text: '2026-11-12' }]);
  const other = turns.begin(agent, 3, 's', 'e', new AbortController().signal, [{ id: 'other' }]);
  expect(turns.authorizesWeather(other, '北京')).toBe(false);
});

it('accepts the fully specified location from the same participant after clarification', () => {
  const turns = new QueryTurns();
  const agent = {};
  turns.remember('question', [{ participant: 'a', text: '朝阳天气如何' }]);
  const question = turns.begin(agent, 1, 's', 'e', new AbortController().signal, [{ id: 'question' }]);
  turns.observeReply(question, '请一次写全省和市，例如辽宁省朝阳市。');
  turns.finishTurn(question);
  turns.remember('answer', [{ participant: 'a', text: '辽宁省朝阳市' }]);
  const answer = turns.begin(agent, 2, 's', 'e', new AbortController().signal, [{ id: 'answer' }]);
  expect(turns.authorizesWeather(answer, '辽宁省朝阳市')).toBe(true);
  turns.remember('other', [{ participant: 'b', text: '辽宁省朝阳市' }]);
  const other = turns.begin(agent, 3, 's', 'e', new AbortController().signal, [{ id: 'other' }]);
  expect(turns.authorizesWeather(other, '辽宁省朝阳市')).toBe(false);
});

it('keeps the date and unresolved future intent with the same participant through clarification', () => {
  const turns = new QueryTurns();
  const agent = {};
  turns.remember('question', [{ participant: 'a', text: '2026-11-12天气如何' }]);
  const question = turns.begin(agent, 1, 's', 'e', new AbortController().signal, [{ id: 'question' }]);
  turns.observeReply(question, '请问是哪个城市？');
  turns.finishTurn(question);
  turns.remember('answer', [{ participant: 'a', text: '北京' }]);
  const answer = turns.begin(agent, 2, 's', 'e', new AbortController().signal, [{ id: 'answer' }]);
  expect(turns.authorizesWeather(answer, '北京', '2026-11-12')).toBe(true);
  expect(turns.authorizesWeather(answer, '北京')).toBe(false);
  turns.remember('other', [{ participant: 'b', text: '北京' }]);
  const other = turns.begin(agent, 3, 's', 'e', new AbortController().signal, [{ id: 'other' }]);
  expect(turns.authorizesWeather(other, '北京', '2026-11-12')).toBe(false);
});

it('retains one participant’s location across a second explicit clarification', () => {
  const turns = new QueryTurns();
  const agent = {};
  turns.remember('question', [{ participant: 'a', text: '明天天气如何' }]);
  const question = turns.begin(agent, 1, 's', 'e', new AbortController().signal, [{ id: 'question' }]);
  turns.observeReply(question, '请问是哪个城市？');
  turns.finishTurn(question);
  turns.remember('city', [{ participant: 'a', text: '北京' }]);
  const city = turns.begin(agent, 2, 's', 'e', new AbortController().signal, [{ id: 'city' }]);
  turns.observeReply(city, '请提供明确日期。');
  turns.finishTurn(city);
  turns.remember('other-date', [{ participant: 'b', text: '2026-11-12' }]);
  const other = turns.begin(agent, 3, 's', 'e', new AbortController().signal, [{ id: 'other-date' }]);
  expect(turns.authorizesWeather(other, '北京', '2026-11-12')).toBe(false);
  turns.remember('date', [{ participant: 'a', text: '2026-11-12' }]);
  const date = turns.begin(agent, 4, 's', 'e', new AbortController().signal, [{ id: 'date' }]);
  expect(turns.authorizesWeather(date, '北京', '2026-11-12')).toBe(true);
  turns.invalidateAll();
  turns.remember('new-date', [{ participant: 'a', text: '2026-11-12' }]);
  const newEpoch = turns.begin(agent, 5, 's', 'new', new AbortController().signal, [{ id: 'new-date' }]);
  expect(turns.authorizesWeather(newEpoch, '北京', '2026-11-12')).toBe(false);
});

it('does not merge a second clarification from another participant or beyond the context bound', () => {
  for (const cityInput of [
    { participant: 'b', text: '北京' },
    { participant: 'a', text: `北京${'长'.repeat(2000)}` },
  ]) {
    const turns = new QueryTurns();
    const agent = {};
    turns.remember('question', [{ participant: 'a', text: '明天天气如何' }]);
    const question = turns.begin(agent, 1, 's', 'e', new AbortController().signal, [{ id: 'question' }]);
    turns.observeReply(question, '请问是哪个城市？');
    turns.finishTurn(question);
    turns.remember('city', [cityInput]);
    const city = turns.begin(agent, 2, 's', 'e', new AbortController().signal, [{ id: 'city' }]);
    turns.observeReply(city, '请提供明确日期。');
    turns.finishTurn(city);
    turns.remember('date', [{ participant: 'a', text: '2026-11-12' }]);
    const date = turns.begin(agent, 3, 's', 'e', new AbortController().signal, [{ id: 'date' }]);
    expect(turns.authorizesWeather(date, '北京', '2026-11-12')).toBe(false);
  }
});

it.each(['北京今晚天气如何', '北京明日天气如何', '北京今夜天气', '北京明晨天气', '北京明晚天气', '北京明早天气', '北京下月天气', '北京会下雨吗'])(
  'asks for an absolute date before querying %s as current weather',
  (text) => {
    const turns = new QueryTurns();
    turns.remember(text, [{ participant: 'a', text }]);
    const lease = turns.begin({}, 1, 's', 'e', new AbortController().signal, [{ id: text }]);
    expect(turns.authorizesWeather(lease, '北京')).toBe(false);
  },
);

it('continues to accept an unqualified current weather question', () => {
  const turns = new QueryTurns();
  turns.remember('question', [{ participant: 'a', text: '北京天气如何' }]);
  const question = turns.begin({}, 1, 's', 'e', new AbortController().signal, [{ id: 'question' }]);
  expect(turns.authorizesWeather(question, '北京')).toBe(true);
});

it('accepts one complete weather question beside unrelated input, without joining different participants', () => {
  const turns = new QueryTurns();
  turns.remember('mixed', [
    { participant: 'a', text: '北京现在几度' },
    { participant: 'b', text: '你好' },
  ]);
  const mixed = turns.begin({}, 1, 's', 'e', new AbortController().signal, [{ id: 'mixed' }]);
  expect(turns.authorizesWeather(mixed, '北京')).toBe(true);
  turns.remember('split', [
    { participant: 'a', text: '北京天气如何' },
    { participant: 'b', text: '2026-11-12天气如何' },
  ]);
  const split = turns.begin({}, 2, 's', 'e', new AbortController().signal, [{ id: 'split' }]);
  expect(turns.authorizesWeather(split, '北京', '2026-11-12')).toBe(false);
  turns.remember('conflict', [
    { participant: 'a', text: '北京 2026-11-12 天气' },
    { participant: 'b', text: '北京 2026-11-13 天气' },
  ]);
  const conflict = turns.begin({}, 3, 's', 'e', new AbortController().signal, [{ id: 'conflict' }]);
  expect(turns.authorizesWeather(conflict, '北京', '2026-11-12')).toBe(false);
});

it.each([
  ['北京当前天气', true],
  ['北京目前天气', true],
  ['北京前天天气', false],
  ['北京明天天气', false],
  ['北京当前天气和明天天气', false],
  ['北京目前天气和前天天气', false],
] as const)('keeps time intent distinct for %s', (text, allowed) => {
  const turns = new QueryTurns();
  turns.remember('question', [{ participant: 'a', text }]);
  const question = turns.begin({}, 1, 's', 'e', new AbortController().signal, [{ id: 'question' }]);
  expect(turns.authorizesWeather(question, '北京')).toBe(allowed);
});

describe('review round 2: original qualifier kept and clarify continuation', () => {
  function setup(text: string) {
    const turns = new QueryTurns();
    turns.remember('question', [{ participant: 'a', text }]);
    const lease = turns.begin({}, 1, 's', 'e', new AbortController().signal, [{ id: 'question' }]);
    return { turns, lease };
  }

  it.each([
    // [原文, 查询参数, 期望有效地点或 null]
    ['吉林省现在几度？', '吉林', '吉林省'],
    ['吉林省现在几度？', '吉林省', '吉林省'],
    ['杭州市有什么活动，天气如何', '杭州', '杭州市'],
    ['杭州市有什么活动，天气如何', '杭州市', '杭州市'],
    ['朝阳区天气如何', '朝阳区', '朝阳区'],
    ['河北省石家庄市新华区现在几度', '新华区', '新华区'],
    ['长春市朝阳区几度', '长春市', '朝阳区'],
    ['朝阳区天气如何', '朝阳', '朝阳区'],
    ['包头现在天气怎么样', '包头', '包头'],
    ['包头这座城市天气怎么样', '包头', '包头'],
    ['内蒙古自治区包头市天气如何', '内蒙古自治区包头市', '包头市'],
    // 原文提及更具体（省+市+叶）时，省/市级查询参数以原文叶级地点为准（主体替换）
    ['辽宁省朝阳市天气如何', '辽宁省', '朝阳市'],
    ['辽宁省朝阳市天气如何', '朝阳', '朝阳市'],
    ['辽宁省朝阳市天气如何', '朝阳市', '朝阳市'],
    ['辽宁省朝阳市天气如何', '辽宁省朝阳市', '朝阳市'],
    ['请问辽宁省朝阳市现在几度', '辽宁省', '朝阳市'],
    ['请问辽宁省朝阳市现在几度', '辽宁省朝阳市', '朝阳市'],
    ['吉林省长春市天气如何', '长春市', '长春市'],
    ['吉林省长春市天气如何', '吉林省', '长春市'],
    ['吉林省长春市天气如何', '吉林省长春市', '长春市'],
    // 原文提及含市级限定时，省级/市级查询参数均以叶级地点为准（主体替换）；
    // 「石家庄」查询本身与提及全等，直接以原词查证（数据集内石家庄市唯一）
    // 省名查询以省级行整名查证（省级答案：观测证据文本明确限定在站点附近，不代表全省）
    ['河北省石家庄现在几度', '河北省', '河北省'],
    ['河北省石家庄现在几度', '石家庄', '石家庄'],
    ['北京市朝阳区天气如何', '北京市', '朝阳区'],
    ['北京市朝阳区天气如何', '朝阳区', '朝阳区'],
    ['北京市朝阳区天气如何', '北京市朝阳区', '朝阳区'],
    ['大理白族自治州现在几度', '大理', '大理白族自治州'],
    ['大理白族自治州现在几度', '大理白族自治州', '大理白族自治州'],
    ['北京市外面几度', '北京市', '北京市'],
    ['辽宁省平均气温是多少', '辽宁省', '辽宁省'],
  ] as const)('resolves 「%s」→「%s」 to the qualified effective place', (text, location, effective) => {
    const { turns, lease } = setup(text);
    expect(turns.weatherLocationFor(lease, location)).toEqual(
      effective === null ? null : { effective, parent: expect.any(Array) });
  });

  it('keeps word-meaning symbols distinct between public-search query variants', () => {
    const { turns, lease } = setup('C++许可证怎么样');
    expect(turns.authorizesSearch(lease, 'C++许可证')).toBe(true);
    expect(turns.authorizesSearch(lease, 'C#许可证')).toBe(false);
    const sharp = setup('C#许可证怎么样');
    expect(sharp.turns.authorizesSearch(sharp.lease, 'C#许可证')).toBe(true);
    expect(sharp.turns.authorizesSearch(sharp.lease, 'C许可证')).toBe(false);
    const plain = setup('C许可证怎么样');
    expect(plain.turns.authorizesSearch(plain.lease, 'C#许可证')).toBe(false);
    expect(plain.turns.authorizesSearch(plain.lease, 'C许可证')).toBe(true);
    // 全角词义符号折叠到半角后同样保留
    const fullwidth = setup('C＃许可证怎么样');
    expect(fullwidth.turns.authorizesSearch(fullwidth.lease, 'C＃许可证')).toBe(true);
    expect(fullwidth.turns.authorizesSearch(fullwidth.lease, 'C#许可证')).toBe(true);
    expect(fullwidth.turns.authorizesSearch(fullwidth.lease, 'C许可证')).toBe(false);
    const plainFull = setup('C许可证怎么样');
    expect(plainFull.turns.authorizesSearch(plainFull.lease, 'C＃许可证')).toBe(false);
  });

  it('continues the authorization context after a consumed weather query ended in clarification', () => {
    const turns = new QueryTurns();
    const agent = {};
    turns.remember('question', [{ participant: 'a', text: '朝阳2026-11-29天气如何' }]);
    const question = turns.begin(agent, 1, 's', 'e', new AbortController().signal, [{ id: 'question' }]);
    expect(turns.authorizesWeather(question, '朝阳', '2026-11-29')).toBe(true);
    expect(turns.claim(question)).toBe(true);
    turns.noteClarified(question);
    turns.finishTurn(question);
    turns.remember('answer', [{ participant: 'a', text: '辽宁省朝阳市' }]);
    const answer = turns.begin(agent, 2, 's', 'e', new AbortController().signal, [{ id: 'answer' }]);
    expect(turns.authorizesWeather(answer, '辽宁省朝阳市', '2026-11-29')).toBe(true);
  });

  it('retracts a published clarification when its query is cancelled afterwards', () => {
    const turns = new QueryTurns();
    const agent = {};
    turns.remember('question', [{ participant: 'a', text: '朝阳2026-11-29天气如何' }]);
    const question = turns.begin(agent, 1, 's', 'e', new AbortController().signal, [{ id: 'question' }]);
    expect(turns.authorizesWeather(question, '朝阳', '2026-11-29')).toBe(true);
    expect(turns.claim(question)).toBe(true);
    turns.noteClarified(question);
    turns.finishTurn(question);
    turns.remember('answer', [{ participant: 'a', text: '辽宁省朝阳市' }]);
    const answer = turns.begin(agent, 2, 's', 'e', new AbortController().signal, [{ id: 'answer' }]);
    expect(turns.authorizesWeather(answer, '辽宁省朝阳市', '2026-11-29')).toBe(true);
    // 回合完成后取消该查询：已发布的澄清授权一并撤销
    turns.startQuery(question, 'q-1');
    expect(turns.cancel('s', 'q-1', 'e')?.alreadyCancelled).toBe(false);
    const after = turns.begin(agent, 3, 's', 'e', new AbortController().signal, [{ id: 'answer' }]);
    turns.remember('answer-2', [{ participant: 'a', text: '辽宁省朝阳市' }]);
    const afterLease = turns.begin(agent, 4, 's', 'e', new AbortController().signal, [{ id: 'answer-2' }]);
    expect(turns.authorizesWeather(afterLease, '辽宁省朝阳市', '2026-11-29')).toBe(false);
  });

  it('carries the context through a second clarification after a consumed query', () => {
    const turns = new QueryTurns();
    const agent = {};
    turns.remember('q1', [{ participant: 'a', text: '朝阳天气如何' }]);
    const first = turns.begin(agent, 1, 's', 'e', new AbortController().signal, [{ id: 'q1' }]);
    expect(turns.claim(first)).toBe(true);
    turns.noteClarified(first);
    turns.finishTurn(first);
    turns.remember('a1', [{ participant: 'a', text: '辽宁省朝阳市' }]);
    const second = turns.begin(agent, 2, 's', 'e', new AbortController().signal, [{ id: 'a1' }]);
    expect(turns.authorizesWeather(second, '辽宁省朝阳市')).toBe(true);
    expect(turns.claim(second)).toBe(true);
    turns.noteClarified(second);
    turns.finishTurn(second);
    turns.remember('a2', [{ participant: 'a', text: '2026-11-29' }]);
    const third = turns.begin(agent, 3, 's', 'e', new AbortController().signal, [{ id: 'a2' }]);
    expect(turns.authorizesWeather(third, '辽宁省朝阳市', '2026-11-29')).toBe(true);
    expect(turns.authorizesWeather(third, '朝阳')).toBe(false);
  });

  it('does not continue the context after a query that did not end in clarification', () => {
    const turns = new QueryTurns();
    const agent = {};
    turns.remember('question', [{ participant: 'a', text: '朝阳现在天气如何' }]);
    const question = turns.begin(agent, 1, 's', 'e', new AbortController().signal, [{ id: 'question' }]);
    expect(turns.claim(question)).toBe(true);
    turns.finishTurn(question);
    turns.remember('answer', [{ participant: 'a', text: '辽宁省朝阳市' }]);
    const answer = turns.begin(agent, 2, 's', 'e', new AbortController().signal, [{ id: 'answer' }]);
    expect(turns.authorizesWeather(answer, '辽宁省朝阳市')).toBe(false);
  });

  it('does not carry a clarified date into a later self-contained question from the same participant', () => {
    const turns = new QueryTurns();
    const agent = {};
    turns.remember('q1', [{ participant: 'a', text: '朝阳区 2026-11-29 天气如何' }]);
    const first = turns.begin(agent, 1, 's', 'e', new AbortController().signal, [{ id: 'q1' }]);
    expect(turns.claim(first)).toBe(true);
    turns.noteClarified(first);
    turns.finishTurn(first);
    turns.remember('q2', [{ participant: 'a', text: '北京市现在几度' }]);
    const second = turns.begin(agent, 2, 's', 'e', new AbortController().signal, [{ id: 'q2' }]);
    // 当前轮是完整问题：以本轮原文为准，不合并上一轮澄清上下文
    expect(turns.authorizesWeather(second, '北京市')).toBe(true);
    expect(turns.authorizesWeather(second, '北京市', '2026-11-29')).toBe(false);
  });

  it('does not publish clarification from an observeReply marker when the query succeeded', () => {
    const turns = new QueryTurns();
    const agent = {};
    turns.remember('question', [{ participant: 'a', text: '北京现在天气如何' }]);
    const question = turns.begin(agent, 1, 's', 'e', new AbortController().signal, [{ id: 'question' }]);
    // 模型先说了澄清式话术（observeReply 登记），随后同一租约的查询成功结束
    turns.observeReply(question, '请问是哪个城市？');
    expect(turns.claim(question)).toBe(true);
    turns.finishTurn(question);
    // 下一轮全新的完整提问正常授权；只补日期不继承上一轮地点
    turns.remember('answer', [{ participant: 'a', text: '北京现在天气如何' }]);
    const answer = turns.begin(agent, 2, 's', 'e', new AbortController().signal, [{ id: 'answer' }]);
    expect(turns.authorizesWeather(answer, '北京')).toBe(true);
    expect(turns.authorizesWeather(answer, '北京', '2026-11-29')).toBe(false);
    turns.remember('date-only', [{ participant: 'a', text: '2026-11-29' }]);
    const dateOnly = turns.begin(agent, 3, 's', 'e', new AbortController().signal, [{ id: 'date-only' }]);
    expect(turns.authorizesWeather(dateOnly, '北京', '2026-11-29')).toBe(false);
  });
});
