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

it('accepts an ordinary today question as current weather without changing other date or location checks', () => {
  const turns = new QueryTurns();
  turns.remember('today', [{ participant: 'a', text: '北京今天的天气怎么样？' }]);
  const today = turns.begin({}, 1, 's', 'e', new AbortController().signal, [{ id: 'today' }]);
  expect(turns.authorizesWeather(today, '北京')).toBe(true);
  expect(turns.authorizesWeather(today, '上海')).toBe(false);
  expect(turns.authorizesWeather(today, '北京', '2026-12-06')).toBe(false);
  turns.remember('afternoon', [{ participant: 'a', text: '北京今天下午天气怎么样？' }]);
  const afternoon = turns.begin({}, 2, 's', 'e', new AbortController().signal, [{ id: 'afternoon' }]);
  expect(turns.authorizesWeather(afternoon, '北京')).toBe(false);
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

  it('resolves both legal original-text params of the same mention to one admin anchor', () => {
    // P2(4)：原句「帮我查查北京市朝阳区的天气吧」的两种合法参数（截短「朝阳区」与全称
    // 「北京市朝阳区」）必须解析到同一行政锚（叶名 朝阳区 + 原文限定 北京市）；
    // 修复前截短参数经裸名提及把正文「帮我查查北京市」并成限定栈，落到澄清。
    const turns = new QueryTurns();
    turns.remember('question', [{ participant: 'a', text: '帮我查查北京市朝阳区的天气吧' }]);
    const lease = turns.begin({}, 1, 's', 'e', new AbortController().signal, [{ id: 'question' }]);
    expect(turns.weatherLocationFor(lease, '北京市朝阳区')).toEqual({ effective: '朝阳区', parent: ['北京市'] });
    expect(turns.weatherLocationFor(lease, '朝阳区')).toEqual({ effective: '朝阳区', parent: ['北京市'] });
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

describe('review round 3: full and truncated legal params resolve identically (P2-4)', () => {
  // 复审裁决：原句的两种合法参数（全称/截短）必须解析到同一行政锚；不得用固定主干字数
  // （≤4 或 5 字回退）区分——限定前缀与市级单元一律按真实行政区划名单核对，
  // 「查查长春市」这类正文片段不得并成限定栈，合成市名不得被拆成限定。
  function turnsFor(text: string) {
    const turns = new QueryTurns();
    turns.remember('question', [{ participant: 'a', text }]);
    const lease = turns.begin({}, 1, 's', 'e', new AbortController().signal, [{ id: 'question' }]);
    return { turns, lease };
  }

  const samples: Array<[string, string, string, { effective: string; parent: string[] }]> = [
    // [原句, 全称参数, 截短参数, 两参数的一致输出]
    ['帮我查查北京市朝阳区的天气吧', '北京市朝阳区', '朝阳区', { effective: '朝阳区', parent: ['北京市'] }],
    ['帮我查查长春市朝阳区的天气吧', '长春市朝阳区', '朝阳区', { effective: '朝阳区', parent: ['长春市'] }],
    ['帮我查查哈尔滨市道里区的天气吧', '哈尔滨市道里区', '道里区', { effective: '道里区', parent: ['哈尔滨市'] }],
    ['帮我查查呼和浩特市新城区的天气吧', '呼和浩特市新城区', '新城区', { effective: '新城区', parent: ['呼和浩特市'] }],
    ['吉林省长春市朝阳区现在天气', '吉林省长春市朝阳区', '朝阳区', { effective: '朝阳区', parent: ['吉林省', '长春市'] }],
    ['新疆维吾尔自治区乌鲁木齐市天山区的天气', '新疆维吾尔自治区乌鲁木齐市天山区', '天山区', { effective: '天山区', parent: ['新疆维吾尔自治区', '乌鲁木齐市'] }],
    // 自治州前缀（州字层级）+ 县级市叶名：第五轮按盟/州/旗拆解——叶级为县级市，限定栈保留省+州
    ['云南省迪庆藏族自治州香格里拉市的天气', '云南省迪庆藏族自治州香格里拉市', '香格里拉市', { effective: '香格里拉市', parent: ['云南省', '迪庆藏族自治州'] }],
    // 五字合成市名：不是真实行政区名 → 不得拆成市级限定，整名落叶级，两参数一致
    ['内蒙古自治区乌兰浩特新市东城区的天气', '内蒙古自治区乌兰浩特新市东城区', '东城区', { effective: '乌兰浩特新市东城区', parent: ['内蒙古自治区'] }],
  ];

  it('resolves full and truncated params of the same mention to one admin anchor', () => {
    for (const [text, full, truncated, expected] of samples) {
      const { turns, lease } = turnsFor(text);
      expect(turns.weatherLocationFor(lease, full), `${text} 全称参数`).toEqual(expected);
      expect(turns.weatherLocationFor(lease, truncated), `${text} 截短参数`).toEqual(expected);
    }
  });

  it('does not fabricate qualifiers from non-admin prefixes and keeps ambiguity rejection', () => {
    // 不可辨识歧义反例：合成市名前缀不是行政区 → 不产生限定栈（天气层按无上级限定澄清，
    // 区字叶名没有原文限定时不查证），也不把正文并进解析
    const { turns, lease } = turnsFor('梦中市幸福区的天气');
    expect(turns.weatherLocationFor(lease, '幸福区')).toEqual({ effective: '幸福区', parent: [] });
    // 正文片段里的干净提及仍按行政区边界提取（「我去过北京市朝阳区」的提及从「北京市」起头），
    // 正文前缀不并入限定；带层级字后缀的参数没有干净提及（正文片段「查查长春市朝阳区」不是提及）→ 拒绝授权
    const turns2 = turnsFor('我去过北京市朝阳区，天气怎么样');
    expect(turns2.turns.weatherLocationFor(turns2.lease, '朝阳区')).toEqual({ effective: '朝阳区', parent: ['北京市'] });
    const turns3 = turnsFor('帮我查查长春市朝阳区的天气吧');
    expect(turns3.turns.weatherLocationFor(turns3.lease, '查查长春市朝阳区')).toBeNull();
  });
});

describe('review round 4: municipality alias qualifiers, league+banner chains and body-glued params', () => {
  // 第四轮复审 r4-mention 反例。名单驱动，不针对具体字符串硬编码：
  // - 直辖市简称（北京朝阳区）是合法限定前缀：截短参数（朝阳区）必须保留原文的市级限定；
  // - 盟+旗链（锡林郭勒盟正蓝旗）按第五轮复审拆解为盟级限定 + 旗级叶（旗叶在盟/省限定下不再歧义）；
  // - 城市单独出现时，「查查哈尔滨市」这类正文黏着真实行政区边界的参数不是提及——拒绝授权；
  //   恰好等于行政区名本身的参数（哈尔滨市）仍是干净提及，照常授权。
  function turnsFor(text: string) {
    const turns = new QueryTurns();
    turns.remember('question', [{ participant: 'a', text }]);
    const lease = turns.begin({}, 1, 's', 'e', new AbortController().signal, [{ id: 'question' }]);
    return { turns, lease };
  }

  it('keeps the municipality qualifier from a short-alias mention for the truncated param', () => {
    const { turns, lease } = turnsFor('帮我查查北京朝阳区的天气吧');
    expect(turns.weatherLocationFor(lease, '北京朝阳区')).toEqual({ effective: '朝阳区', parent: ['北京市'] });
    expect(turns.weatherLocationFor(lease, '朝阳区')).toEqual({ effective: '朝阳区', parent: ['北京市'] });
    // 对照：全称原文的两种合法参数（既有正例不回退）
    const full = turnsFor('帮我查查北京市朝阳区的天气吧');
    expect(full.turns.weatherLocationFor(full.lease, '朝阳区')).toEqual({ effective: '朝阳区', parent: ['北京市'] });
  });

  it('decomposes league+banner and prefecture+county-level-city chains consistently', () => {
    // 第五轮复审（P2-4）：盟+旗、自治州+县级市整链不再是「整体当地名」——拆解为地级限定 + 单层叶，
    // 正确归属交由限定栈核对（正蓝旗在 [内蒙古自治区, 锡林郭勒盟] 限定下唯一）。
    const league = turnsFor('帮我查查内蒙古自治区锡林郭勒盟正蓝旗的天气吧');
    expect(league.turns.weatherLocationFor(league.lease, '内蒙古自治区锡林郭勒盟正蓝旗')).toEqual({ effective: '正蓝旗', parent: ['内蒙古自治区', '锡林郭勒盟'] });
    expect(league.turns.weatherLocationFor(league.lease, '锡林郭勒盟正蓝旗')).toEqual({ effective: '正蓝旗', parent: ['内蒙古自治区', '锡林郭勒盟'] });
    expect(league.turns.weatherLocationFor(league.lease, '正蓝旗')).toEqual({ effective: '正蓝旗', parent: ['内蒙古自治区', '锡林郭勒盟'] });
    const countyCity = turnsFor('云南省迪庆藏族自治州香格里拉市的天气如何');
    expect(countyCity.turns.weatherLocationFor(countyCity.lease, '云南省迪庆藏族自治州香格里拉市')).toEqual({ effective: '香格里拉市', parent: ['云南省', '迪庆藏族自治州'] });
    expect(countyCity.turns.weatherLocationFor(countyCity.lease, '香格里拉市')).toEqual({ effective: '香格里拉市', parent: ['云南省', '迪庆藏族自治州'] });
    // 跨省错配写法维持既有行为：限定栈原样保留（矛盾交由地理编码归属核对裁决）
    const mismatched = turnsFor('帮我查查吉林省哈尔滨市道里区的天气吧');
    expect(mismatched.turns.weatherLocationFor(mismatched.lease, '道里区')).toEqual({ effective: '道里区', parent: ['吉林省', '哈尔滨市'] });
  });

  it('does not authorize a body-glued param when the city appears alone, while the bare city stays authorized', () => {
    const { turns, lease } = turnsFor('帮我查查哈尔滨市的天气吧');
    // 正文黏着行政区边界（查查哈尔滨市）不是干净提及，带层级字后缀的参数必须逐字提及 → 拒绝
    expect(turns.weatherLocationFor(lease, '查查哈尔滨市')).toBeNull();
    // 恰好等于行政区名本身的参数是干净提及：城市单独出现照常授权（无上级限定）
    expect(turns.weatherLocationFor(lease, '哈尔滨市')).toEqual({ effective: '哈尔滨市', parent: [] });
    // 既有歧义防护不回退：正文片段「查查长春市朝阳区」仍拒绝
    const glued = turnsFor('帮我查查长春市朝阳区的天气吧');
    expect(glued.turns.weatherLocationFor(glued.lease, '查查长春市朝阳区')).toBeNull();
    expect(glued.turns.weatherLocationFor(glued.lease, '朝阳区')).toEqual({ effective: '朝阳区', parent: ['长春市'] });
  });
});

// ── 第五轮复审修正（P2-4）：无层级字后缀地名、盟旗拆解与限定归属 ──

describe('review round 5: unsuffixed locality, league/banner decomposition and attribution', () => {
  /** 构造一个带单条可信输入的当轮租约。 */
  function turnsFor(text: string): { turns: InstanceType<typeof QueryTurns>; lease: ReturnType<QueryTurns['begin']> } {
    const turns = new QueryTurns();
    const signal = new AbortController();
    turns.remember('q', [{ participant: 'a', text }]);
    const lease = turns.begin({}, 1, 's', 'e', signal.signal, [{ id: 'q' }]);
    return { turns, lease };
  }

  it('keeps the province qualifier for unsuffixed locality mentions (辽宁省朝阳/河北省石家庄)', () => {
    // 全称：省名 + 无后缀短地名是同一处提及，叶级地名归属到原文省名，不落回全国同名歧义
    const liaoning = turnsFor('辽宁省朝阳天气怎么样');
    expect(liaoning.turns.weatherLocationFor(liaoning.lease, '辽宁省朝阳')).toEqual({ effective: '朝阳', parent: ['辽宁省'] });
    expect(liaoning.turns.weatherLocationFor(liaoning.lease, '朝阳')).toEqual({ effective: '朝阳', parent: ['辽宁省'] });
    const hebei = turnsFor('河北省石家庄天气怎么样');
    expect(hebei.turns.weatherLocationFor(hebei.lease, '河北省石家庄')).toEqual({ effective: '石家庄', parent: ['河北省'] });
    expect(hebei.turns.weatherLocationFor(hebei.lease, '石家庄')).toEqual({ effective: '石家庄', parent: ['河北省'] });
    // 自治区全称与简称都成立：短名（内蒙古包头）与全称前缀（内蒙古自治区包头）同一归属
    const shortRegion = turnsFor('内蒙古包头天气怎么样');
    expect(shortRegion.turns.weatherLocationFor(shortRegion.lease, '内蒙古包头')).toEqual({ effective: '包头', parent: ['内蒙古自治区'] });
    expect(shortRegion.turns.weatherLocationFor(shortRegion.lease, '包头')).toEqual({ effective: '包头', parent: ['内蒙古自治区'] });
    const fullRegion = turnsFor('内蒙古自治区包头天气怎么样');
    expect(fullRegion.turns.weatherLocationFor(fullRegion.lease, '内蒙古自治区包头')).toEqual({ effective: '包头', parent: ['内蒙古自治区'] });
  });

  it('splits league/banner and autonomous-prefecture mentions into qualifier + leaf', () => {
    // 盟 + 旗：整体不再是当地名，按盟/旗拆解并保留省级与盟级限定（正确归属）
    const league = turnsFor('帮我查查内蒙古自治区锡林郭勒盟正蓝旗的天气吧');
    expect(league.turns.weatherLocationFor(league.lease, '锡林郭勒盟正蓝旗')).toEqual({ effective: '正蓝旗', parent: ['内蒙古自治区', '锡林郭勒盟'] });
    expect(league.turns.weatherLocationFor(league.lease, '内蒙古自治区锡林郭勒盟正蓝旗')).toEqual({ effective: '正蓝旗', parent: ['内蒙古自治区', '锡林郭勒盟'] });
    expect(league.turns.weatherLocationFor(league.lease, '正蓝旗')).toEqual({ effective: '正蓝旗', parent: ['内蒙古自治区', '锡林郭勒盟'] });
    // 盟旗整体写法不带省级前缀时，盟级限定仍在
    const leagueOnly = turnsFor('锡林郭勒盟正蓝旗天气怎么样');
    expect(leagueOnly.turns.weatherLocationFor(leagueOnly.lease, '锡林郭勒盟正蓝旗')).toEqual({ effective: '正蓝旗', parent: ['锡林郭勒盟'] });
    // 自治州 + 市同形拆解
    const prefecture = turnsFor('云南省迪庆藏族自治州香格里拉市的天气如何');
    expect(prefecture.turns.weatherLocationFor(prefecture.lease, '迪庆藏族自治州香格里拉市')).toEqual({ effective: '香格里拉市', parent: ['云南省', '迪庆藏族自治州'] });
    expect(prefecture.turns.weatherLocationFor(prefecture.lease, '香格里拉市')).toEqual({ effective: '香格里拉市', parent: ['云南省', '迪庆藏族自治州'] });
  });

  it('keeps existing suffixed and ambiguous behavior while the unsuffixed short-leaf rule lands', () => {
    // 同名异地：原文限定栈决定叶名归属（长春市朝阳区 ≠ 北京市朝阳区；既有行为保留）
    const changchun = turnsFor('帮我查查长春市朝阳区的天气吧');
    expect(changchun.turns.weatherLocationFor(changchun.lease, '朝阳区')).toEqual({ effective: '朝阳区', parent: ['长春市'] });
    const beijing = turnsFor('帮我查查北京市朝阳区的天气吧');
    expect(beijing.turns.weatherLocationFor(beijing.lease, '朝阳区')).toEqual({ effective: '朝阳区', parent: ['北京市'] });
    // 无省名的裸短地名维持既有歧义路径（geo 层裁决澄清），授权层不发明限定
    const bare = turnsFor('朝阳天气怎么样');
    expect(bare.turns.weatherLocationFor(bare.lease, '朝阳')).toEqual({ effective: '朝阳', parent: [] });
    // 带层级字后缀的参数仍要求逐字干净提及；正文黏着的参数照旧拒绝
    const harbin = turnsFor('帮我查查哈尔滨市的天气吧');
    expect(harbin.turns.weatherLocationFor(harbin.lease, '查查哈尔滨市')).toBeNull();
    expect(harbin.turns.weatherLocationFor(harbin.lease, '哈尔滨市')).toEqual({ effective: '哈尔滨市', parent: [] });
  });

  it('does not turn question leftovers into locality leaves for anchored spans', () => {
    // 锚定跨度里的无后缀「叶」必须像地名：问句词（天气/现在/附近…）、指代字、超长残留不成立
    const stops = turnsFor('辽宁省天气怎么样');
    expect(stops.turns.weatherLocationFor(stops.lease, '辽宁省天气')).toBeNull();
    const demonstrative = turnsFor('辽宁省这天气怎么样');
    expect(demonstrative.turns.weatherLocationFor(demonstrative.lease, '辽宁省这')).toBeNull();
    const leftover = turnsFor('辽宁省有什么好玩的地方吗');
    expect(leftover.turns.weatherLocationFor(leftover.lease, '辽宁省有什么好玩的')).toBeNull();
  });
});

it('attributes weather dates and forecast intent to the weather question, not a route or its background', () => {
  const turns = new QueryTurns();
  const check = (id: string, text: string, date?: string) => {
    turns.remember(id, [{ participant: 'a', text }]);
    const lease = turns.begin({}, 1, id, 'e', new AbortController().signal, [{ id }]);
    let missing = false;
    const result = turns.weatherLocationFor(lease, '包头', date, () => { missing = true; });
    return { lease, result, missing };
  };
  const routeDate = check('route', '请问2026-12-11如何最快到店？还想问包头现在几度？', '2026-12-11');
  expect(routeDate.result).toBeNull();
  expect(routeDate.missing).toBe(false);
  expect(turns.authorizesWeather(routeDate.lease, '包头')).toBe(true);
  const comma = check('comma', '2026-12-11如何到店，包头现在几度？', '2026-12-11');
  expect(comma.result).toBeNull();
  expect(turns.authorizesWeather(comma.lease, '包头')).toBe(true);
  const unseparated = check('unseparated', '2026-12-11如何最快到店包头现在几度', '2026-12-11');
  expect(unseparated.result).toBeNull();
  expect(turns.authorizesWeather(unseparated.lease, '包头')).toBe(true);
  const locationFirst = check('location-first', '包头2026-12-11如何到店现在几度', '2026-12-11');
  expect(locationFirst.result).toBeNull();
  const walk = check('walk', '2026-12-11去商场怎么走包头现在几度', '2026-12-11');
  expect(walk.result).toBeNull();
  const come = check('come', '2026-12-11我怎么来门店包头现在几度', '2026-12-11');
  expect(come.result).toBeNull();
  const transit = check('transit', '2026-12-11坐地铁去门店包头现在几度', '2026-12-11');
  expect(transit.result).toBeNull();
  const followup = check('same-message-followup', '包头天气，明天呢');
  expect(followup.result).toBeNull();
  expect(followup.missing).toBe(true);
  const sentenceFollowup = check('sentence-followup', '包头天气？明天呢？');
  expect(sentenceFollowup.result).toBeNull();
  expect(sentenceFollowup.missing).toBe(true);
  const explicitFollowup = check('explicit-followup', '包头天气，2026-12-11呢', '2026-12-11');
  expect(explicitFollowup.result).not.toBeNull();
  const background = check('background', '天气预报说今天下午城区会有一场很大的暴雨我该如何尽快到店？包头现在几度？');
  expect(background.result).not.toBeNull();
  expect(background.missing).toBe(false);
  const rain = check('rain', '请问包头明天会下雨吗？我还想问如何最快到店？');
  expect(rain.result).toBeNull();
  expect(rain.missing).toBe(true);
  const forecast = check('forecast', '请问包头2026-12-11的天气热不热我还想问如何最快到店？', '2026-12-11');
  expect(forecast.result).not.toBeNull();
});


describe('positive attribution of weather time', () => {
  const check = (text: string, date?: string) => {
    const turns = new QueryTurns();
    turns.remember('q', [{ participant: 'a', text }]);
    const lease = turns.begin({}, 1, 's', 'e', new AbortController().signal, [{ id: 'q' }]);
    return turns.authorizesWeather(lease, '包头', date);
  };
  it.each([
    '2026-12-11开车到机场需几小时包头现在几度',
    '2026-12-11在剧院看演出包头现在几度',
    '2026-12-11考试几点开始包头现在几度',
    '包头2026-12-11开会现在几度',
    '2026-12-11在博物馆办展览包头现在几度',
  ])('does not attribute another predicate date in %s', (text) => {
    expect(check(text, '2026-12-11')).toBe(false);
    expect(check(text)).toBe(true);
  });
  it.each([
    '2026-12-11包头天气如何', '包头2026-12-11的天气如何',
    '包头天气2026-12-11怎么样', '包头天气，2026-12-11呢',
    '包头2026-12-11天气怎样', '2026-12-11包头天气会下雨吗',
  ])('accepts directly combined weather date %s', (text) => {
    expect(check(text, '2026-12-11')).toBe(true);
    expect(check(text)).toBe(false);
  });
  it('does not guess between interwoven weather times or borrow another participant', () => {
    expect(check('包头2026-12-11天气现在几度', '2026-12-11')).toBe(false);
    expect(check('包头2026-12-11天气现在几度')).toBe(false);
    expect(check('包头2026-12-11天气现在包头几度', '2026-12-11')).toBe(false);
    expect(check('包头2026-12-11天气后天几度', '2026-12-11')).toBe(false);
    expect(check('包头2026-12-11天气明天能下雨吗', '2026-12-11')).toBe(false);
    expect(check('2026-12-10参加演出包头2026-12-11天气', '2026-12-11')).toBe(false);
    expect(check('2026-12-11天气预报说要开会包头天气怎么样', '2026-12-11')).toBe(false);
    expect(check('2026-12-11包头天气预报节目开播包头天气如何', '2026-12-11')).toBe(false);
    expect(check('2026-12-11包头天气预报节目开播？包头天气如何', '2026-12-11')).toBe(false);
    expect(check('包头2026-12-11天气包头2026-12-12天气', '2026-12-11')).toBe(false);
    const turns = new QueryTurns();
    const agent = {};
    turns.remember('q', [{ participant: 'a', text: '包头天气预报' }]);
    const first = turns.begin(agent, 1, 's', 'e', new AbortController().signal, [{ id: 'q' }]);
    turns.observeReply(first, '请提供日期'); turns.finishTurn(first);
    turns.remember('other', [{ participant: 'b', text: '2026-12-11' }]);
    const other = turns.begin(agent, 2, 's', 'e', new AbortController().signal, [{ id: 'other' }]);
    expect(turns.authorizesWeather(other, '包头', '2026-12-11')).toBe(false);
    turns.remember('own', [{ participant: 'a', text: '2026-12-11' }]);
    const own = turns.begin(agent, 3, 's', 'e', new AbortController().signal, [{ id: 'own' }]);
    expect(turns.authorizesWeather(own, '包头', '2026-12-11')).toBe(true);
  });
});


it('accepts a front date with the original qualified location for a truncated parameter', () => {
  const turns = new QueryTurns();
  turns.remember('q', [{ participant: 'a', text: '2026-12-11北京市朝阳区天气如何' }]);
  const lease = turns.begin({}, 1, 's', 'e', new AbortController().signal, [{ id: 'q' }]);
  expect(turns.weatherLocationFor(lease, '朝阳区', '2026-12-11')).toEqual({ effective: '朝阳区', parent: ['北京市'] });
});

describe('weather date boundaries and normalized clarification', () => {
  function setup(text: string) {
    const turns = new QueryTurns();
    turns.remember('q', [{ participant: 'a', text }]);
    const lease = turns.begin({}, 1, 's', 'e', new AbortController().signal, [{ id: 'q' }]);
    return { turns, lease };
  }
  it.each([
    '我去机场的车订在2026-12-11包头天气怎么样',
    '我订票的时间是2026-12-11包头天气怎么样',
    '会议定在2026-12-11包头天气怎么样',
    '我在剧院看演出2026-12-11包头天气怎么样',
  ])('does not treat another predicate prefix as a weather date: %s', (text) => {
    const { turns, lease } = setup(text);
    expect(turns.authorizesWeather(lease, '包头', '2026-12-11')).toBe(false);
  });
  it.each([
    '包头2026-12-11会不会下雨', '包头2026-12-11气温最高多少度',
    '2026-12-11包头天气怎么样', '请问2026-12-11包头天气怎么样',
    '麻烦帮我查一下2026-12-11包头天气如何',
  ])('accepts an anchored weather question: %s', (text) => {
    const { turns, lease } = setup(text);
    expect(turns.authorizesWeather(lease, '包头', '2026-12-11')).toBe(true);
  });
  it('does not allow a different viewer to supply a punctuated date', () => {
    const turns = new QueryTurns(); const agent = {};
    turns.remember('q', [{ participant: 'a', text: '包头明天天气如何' }]);
    const first = turns.begin(agent, 1, 's', 'e', new AbortController().signal, [{ id: 'q' }]);
    expect(turns.claim(first)).toBe(true); turns.noteClarified(first); turns.finishTurn(first);
    turns.remember('a', [{ participant: 'b', text: '2026-12-11。' }]);
    const second = turns.begin(agent, 2, 's', 'e', new AbortController().signal, [{ id: 'a' }]);
    expect(turns.authorizesWeather(second, '包头', '2026-12-11')).toBe(false);
  });
  it('does not treat an earlier other predicate as a clarified weather date', () => {
    const turns = new QueryTurns(); const agent = {};
    turns.remember('q', [{ participant: 'a', text: '车订在2026-12-11天气怎么样' }]);
    const first = turns.begin(agent, 1, 's', 'e', new AbortController().signal, [{ id: 'q' }]);
    turns.observeReply(first, '请提供地点'); turns.finishTurn(first);
    turns.remember('a', [{ participant: 'a', text: '包头' }]);
    const second = turns.begin(agent, 2, 's', 'e', new AbortController().signal, [{ id: 'a' }]);
    expect(turns.authorizesWeather(second, '包头', '2026-12-11')).toBe(false);
  });
  it.each(['2026-12-11', '2026-12-11。', ' 2026-12-11！ '])('normalizes a same-participant date supplement: %s', (answer) => {
    const turns = new QueryTurns(); const agent = {};
    turns.remember('q', [{ participant: 'a', text: '包头明天天气如何' }]);
    const first = turns.begin(agent, 1, 's', 'e', new AbortController().signal, [{ id: 'q' }]);
    expect(turns.claim(first)).toBe(true); turns.noteClarified(first); turns.finishTurn(first);
    turns.remember('a', [{ participant: 'a', text: answer }]);
    const second = turns.begin(agent, 2, 's', 'e', new AbortController().signal, [{ id: 'a' }]);
    expect(turns.authorizesWeather(second, '包头', '2026-12-11')).toBe(true);
  });
});

describe('one weather question and its attributed time', () => {
  const date = '2026-12-11';
  function setup(text: string) {
    const turns = new QueryTurns();
    turns.remember('q', [{ participant: 'a', text }]);
    const lease = turns.begin({}, 1, 's', 'e', new AbortController().signal, [{ id: 'q' }]);
    return { turns, lease };
  }
  it.each([
    '包头天气怎么样？2026-12-11，从地铁站怎么到店？',
    '包头天气怎么样？2026-12-11，我还想问当天从地铁站怎么到店？',
    '包头天气怎么样？2026-12-11，去博物馆看展？',
    '包头天气，2026-12-11，会议什么时候开始？',
  ])('does not borrow a date followed by an independent predicate: %s', (text) => {
    const { turns, lease } = setup(text);
    expect(turns.authorizesWeather(lease, '包头', date)).toBe(false);
  });
  it.each([
    '包头天气，2026-12-11 呢？',
    '包头天气怎么样？2026-12-11呢？',
    '包头，2026-12-11天气预报。接待台在哪里？',
    '包头2026-12-11最高气温是多少？接待台在哪里？',
  ])('accepts a directly attributed or elliptical weather date: %s', (text) => {
    const { turns, lease } = setup(text);
    expect(turns.authorizesWeather(lease, '包头', date)).toBe(true);
  });
  it.each(['包头 2026-12-11。', '包头2026-12-11', '2026-12-11。'])('accepts the same participant’s verified supplement %s', (text) => {
    const turns = new QueryTurns(); const agent = {};
    turns.remember('q', [{ participant: 'a', text: '包头明天天气如何' }]);
    const first = turns.begin(agent, 1, 's', 'e', new AbortController().signal, [{ id: 'q' }]);
    expect(turns.claim(first)).toBe(true); turns.noteClarified(first); turns.finishTurn(first);
    turns.remember('a', [{ participant: 'a', text }]);
    const second = turns.begin(agent, 2, 's', 'e', new AbortController().signal, [{ id: 'a' }]);
    expect(turns.authorizesWeather(second, '包头', date)).toBe(true);
  });
  it('retains a weather clarification before an independent request', () => {
    const turns = new QueryTurns(); const agent = {};
    turns.remember('q', [{ participant: 'a', text: '请问明天的天气热不热我还想问小熊猫吃什么？' }]);
    const first = turns.begin(agent, 1, 's', 'e', new AbortController().signal, [{ id: 'q' }]);
    expect(turns.claim(first)).toBe(true); turns.noteClarified(first); turns.finishTurn(first);
    turns.remember('a', [{ participant: 'a', text: '包头 2026-12-11。' }]);
    const second = turns.begin(agent, 2, 's', 'e', new AbortController().signal, [{ id: 'a' }]);
    expect(turns.authorizesWeather(second, '包头', date)).toBe(true);
  });
  it('does not accept a different participant’s location-date supplement', () => {
    const turns = new QueryTurns(); const agent = {};
    turns.remember('q', [{ participant: 'a', text: '包头明天天气如何' }]);
    const first = turns.begin(agent, 1, 's', 'e', new AbortController().signal, [{ id: 'q' }]);
    expect(turns.claim(first)).toBe(true); turns.noteClarified(first); turns.finishTurn(first);
    turns.remember('a', [{ participant: 'b', text: '包头 2026-12-11。' }]);
    const second = turns.begin(agent, 2, 's', 'e', new AbortController().signal, [{ id: 'a' }]);
    expect(turns.authorizesWeather(second, '包头', date)).toBe(false);
  });
});
