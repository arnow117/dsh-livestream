import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

describe('agent query tool entry feedback and clarify continuation', () => {
  let dir: string;
  let runtime: typeof import('../src/dsh/runtime');
  const env = { ...process.env };
  const tools = new Map<string, any>();
  const baotou = [{
    name: '包头市', category: 'boundary', type: 'administrative',
    address: { state: '内蒙古自治区', city: '包头市', country_code: 'cn' },
    lat: '40.6', lon: '110.0', boundingbox: ['40', '41', '109', '111'],
    geojson: { type: 'Polygon', coordinates: [[[109, 40], [111, 40], [111, 41], [109, 41], [109, 40]]] },
  }];
  const chaoyangCity = {
    name: '朝阳市', category: 'boundary', type: 'administrative', address: { state: '辽宁省', city: '朝阳市', country_code: 'cn' },
    lat: '41.5', lon: '120.4', boundingbox: ['41', '42', '119', '121'],
    geojson: { type: 'Polygon', coordinates: [[[119, 41], [121, 41], [121, 42], [119, 42], [119, 41]]] },
  };
  const chaoyangBeijing = {
    name: '朝阳区', category: 'boundary', type: 'administrative', address: { city: '朝阳区', country_code: 'cn' },
    lat: '39.9', lon: '116.4', boundingbox: ['39', '41', '116', '117'],
  };
  let ambiguousChaoyang = true;
  let chaoyangAdversarial = false;
  let avwx_calls = 0;
  const xinhuaRows = [
    {
      name: '新华区', category: 'boundary', type: 'administrative',
      address: { state: '河北省', city: '石家庄市', country_code: 'cn' },
      lat: '38.05', lon: '114.48', boundingbox: ['38', '39', '114', '115'],
      geojson: { type: 'Polygon', coordinates: [[[114, 38], [115, 38], [115, 39], [114, 39], [114, 38]]] },
    },
    {
      name: '新华区', category: 'boundary', type: 'administrative',
      address: { state: '河北省', city: '沧州市', country_code: 'cn' },
      lat: '38.3', lon: '116.85', boundingbox: ['38', '39', '116', '117'],
    },
  ];
  const geocoderQueries: string[] = [];
  const changchunOnly = [{
    name: '朝阳区', category: 'boundary', type: 'administrative',
    address: { state: '吉林省', city: '长春市', country_code: 'cn' },
    lat: '43.8', lon: '125.3', boundingbox: ['43', '45', '125', '126'],
    geojson: { type: 'Polygon', coordinates: [[[125, 43], [126, 43], [126, 45], [125, 45], [125, 43]]] },
  }];
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'agent-query-gate-'));
    await mkdir(join(dir, 'dsh-livestream'), { recursive: true });
    await writeFile(join(dir, 'dsh-livestream', 'settings.json'), JSON.stringify({ stagePort: 0 }));
    process.env.DSH_HOME = dir;
    delete process.env.DSH_LIVESTREAM_LOCAL_REHEARSAL;
    process.env.GLM_CODING_PLAN_API_KEY = 'fixture-key';
    // weatherSource 在模块加载时捕获 fetch：必须先打桩再导入 runtime
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.hostname === 'nominatim.openstreetmap.org') {
        const q = url.searchParams.get('q') ?? '';
        geocoderQueries.push(q);
        if (q === '北京市') return Response.json([{
          name: '北京市', category: 'boundary', type: 'administrative',
          address: { state: '北京市', city: '北京市', country_code: 'cn' },
          lat: '39.9', lon: '116.4', boundingbox: ['39', '41', '116', '117'],
          geojson: { type: 'Polygon', coordinates: [[[116, 39], [117, 39], [117, 41], [116, 41], [116, 39]]] },
        }]);
        if (q === '北京市朝阳区') return Response.json(changchunOnly);
        if (q === '新华区') return Response.json(xinhuaRows);
        if (q.includes('朝阳')) {
          if (chaoyangAdversarial && q === '朝阳区') return Response.json(changchunOnly);
          return Response.json(ambiguousChaoyang ? [chaoyangCity, chaoyangBeijing] : [chaoyangCity]);
        }
        return Response.json(baotou);
      }
      if (url.hostname === 'aviationweather.gov') {
        avwx_calls++;
        const bbox = (url.searchParams.get('bbox') ?? '').split(',').map(Number);
        const chaoyang = bbox[2] > 42 || bbox[0] > 40;
        const xinhua = bbox[1] > 113 && bbox[1] < 116;
        const beijing = bbox[1] >= 116 && bbox[1] < 117 && bbox[0] < 40;
        const station = beijing ? { icaoId: 'ZBAA', name: 'Beijing fixture', lat: 39.9, lon: 116.4, temp: 5 }
          : chaoyang ? { icaoId: 'ZYCY', name: 'Chaoyang', lat: 41.5, lon: 120.5, temp: 4 }
          : xinhua ? { icaoId: 'ZBSJ', name: 'Shijiazhuang', lat: 38.05, lon: 114.48, temp: 6 }
          : { icaoId: 'ZBTS', name: 'Fixture', lat: 40.6, lon: 110.0, temp: 9 };
        return Response.json([{ ...station, obsTime: Math.floor(Date.now() / 1000) - 60 }]);
      }
      throw new Error('unexpected external request');
    });
    runtime = await import('../src/dsh/runtime');
    const agent = await import('../src/dsh/agent');
    agent.apply({
      effect(effect: () => () => void) { effect(); },
      tools: { register(tool: any) { tools.set(tool.name, tool); return () => tools.delete(tool.name); } },
      systemPrompt: { variable: () => () => {}, getSectionOrder: () => '', section: () => {}, assemble: async () => ({ sections: [] }) },
    });
    runtime.show.setPlatform('douyin');
    runtime.updateSettings({ livePlatform: 'douyin', readOnlyQueries: { weather: true, publicSearch: true } });
    runtime.show.goLive('live');
  });
  afterAll(async () => {
    runtime.show.dispose();
    vi.unstubAllGlobals();
    process.env = env;
    await rm(dir, { recursive: true, force: true });
  });

  it('gives distinct accurate guidance for grammar and authorization failures', async () => {
    const { queryTurns } = await import('../src/dsh/queryTurns');
    const agent = { session: { id: 'live' } };
    const signal = new AbortController().signal;
    queryTurns.remember('m1', [{ participant: 'a', text: '包头今天天气怎么样' }]);
    queryTurns.begin(agent, 1, 'live', runtime.show.stage.outputEpoch!, signal, [{ id: 'm1' }]);
    const weather = tools.get('weather_lookup');
    expect(await weather.execute({ location: '朝阳，辽宁' }, { agent, signal })).toContain('请写明确的地点');
    queryTurns.remember('m2', [{ participant: 'a', text: '随便聊聊' }]);
    const idle = queryTurns.begin(agent, 2, 'live', runtime.show.stage.outputEpoch!, new AbortController().signal, [{ id: 'm2' }]);
    expect(await weather.execute({ location: '北京' }, { agent, signal: idle.callerSignal })).toContain('必须逐字来自当前提问');
    queryTurns.remember('m2b', [{ participant: 'a', text: '吉林省现在几度' }]);
    const truncated = queryTurns.begin(agent, 6, 'live', runtime.show.stage.outputEpoch!, new AbortController().signal, [{ id: 'm2b' }]);
    expect(await weather.execute({ location: '朝阳区' }, { agent, signal: truncated.callerSignal })).toContain('必须逐字来自当前提问');
  });

  it('qualifies leaf-only queries with the original mention so same-name rows in other provinces cannot answer', async () => {
    chaoyangAdversarial = true;
    const { queryTurns } = await import('../src/dsh/queryTurns');
    const agent = { session: { id: 'live' } };
    const weather = tools.get('weather_lookup');
    const first = new AbortController();
    queryTurns.remember('m6', [{ participant: 'a', text: '北京市朝阳区天气如何' }]);
    queryTurns.begin(agent, 7, 'live', runtime.show.stage.outputEpoch!, first.signal, [{ id: 'm6' }]);
    // 地理编码只返回长春市朝阳区（异地有锚行）：叶名只查被原文限定为「北京市朝阳区」，
    // 限定后与异地行归属冲突 → 澄清，绝不给出长春的观测证据
    const clarified = JSON.parse((String(await weather.execute({ location: '朝阳区' }, { agent, signal: first.signal })).split('\n').slice(1).join('\n')));
    expect(clarified.status).toBe('needs_clarification');
    expect(geocoderQueries.at(-1)).toBe('朝阳区');
    // 异地行（长春）不触发天气源：归属冲突在地理编码结果核对处终止
    const avwxAfterClarify = avwx_calls;
    expect(avwxAfterClarify).toBe(0);
    queryTurns.finishTurn(queryTurns.forTurn('live', 7)!);
    ambiguousChaoyang = false;
    const second = new AbortController();
    queryTurns.remember('m7', [{ participant: 'a', text: '辽宁省朝阳市' }]);
    queryTurns.begin(agent, 8, 'live', runtime.show.stage.outputEpoch!, second.signal, [{ id: 'm7' }]);
    const answered = JSON.parse((String(await weather.execute({ location: '朝阳市' }, { agent, signal: second.signal })).split('\n').slice(1).join('\n')));
    // 叶名只查带原文父级限定「辽宁省」：地理编码仍用叶名本身，归属核对在匹配层完成
    expect(geocoderQueries.at(-1)).toBe('朝阳市');
    expect(answered.status, JSON.stringify(answered).slice(0, 300)).toBe('evidence');
    expect(answered.evidenceText).toContain('4℃');
    // 两级限定栈：「河北省石家庄市新华区」查「新华区」→ geocoder 新华区 + parent [河北省, 石家庄市]
    const third = new AbortController();
    queryTurns.remember('m8', [{ participant: 'a', text: '河北省石家庄市新华区现在几度' }]);
    queryTurns.begin(agent, 9, 'live', runtime.show.stage.outputEpoch!, third.signal, [{ id: 'm8' }]);
    const shijiazhuang = JSON.parse((String(await weather.execute({ location: '新华区' }, { agent, signal: third.signal })).split('\n').slice(1).join('\n')));
    expect(shijiazhuang.status).toBe('evidence');
    expect(shijiazhuang.evidenceText).toContain('6℃');
  });
  it('resolves accepted bare and region forms and continues after a geocoder clarification', async () => {
    chaoyangAdversarial = false;
    const { queryTurns } = await import('../src/dsh/queryTurns');
    const agent = { session: { id: 'live' } };
    const weather = tools.get('weather_lookup');
    const first = new AbortController();
    queryTurns.remember('m3', [{ participant: 'a', text: '朝阳区天气如何' }]);
    const lease1 = queryTurns.begin(agent, 3, 'live', runtime.show.stage.outputEpoch!, first.signal, [{ id: 'm3' }]);
    const clarified = JSON.parse((String(await weather.execute({ location: '朝阳区' }, { agent, signal: first.signal })).split('\n').slice(1).join('\n')));
    expect(clarified.status).toBe('needs_clarification');
    // 回合结束时由会话监视调用 finishTurn；查询以澄清结束后，同一观众补充原文名称可接续
    queryTurns.finishTurn(lease1);
    ambiguousChaoyang = false;
    const second = new AbortController();
    queryTurns.remember('m4', [{ participant: 'a', text: '辽宁省朝阳市' }]);
    queryTurns.begin(agent, 4, 'live', runtime.show.stage.outputEpoch!, second.signal, [{ id: 'm4' }]);
    const answered = JSON.parse((String(await weather.execute({ location: '辽宁省朝阳市' }, { agent, signal: second.signal })).split('\n').slice(1).join('\n')));
    expect(answered.status).toBe('evidence');
    expect(answered.evidenceText).toContain('4℃');
    const third = new AbortController();
    queryTurns.remember('m5', [{ participant: 'a', text: '内蒙古包头市现在天气怎么样' }]);
    queryTurns.begin(agent, 5, 'live', runtime.show.stage.outputEpoch!, third.signal, [{ id: 'm5' }]);
    const accepted = JSON.parse((String(await weather.execute({ location: '内蒙古包头市' }, { agent, signal: third.signal })).split('\n').slice(1).join('\n')));
    expect(accepted.status).toBe('evidence');
    expect(accepted.evidenceText).toContain('9℃');
  });

  it('runs the normal Beijing today question through the weather source', async () => {
    const { queryTurns } = await import('../src/dsh/queryTurns');
    const agent = { session: { id: 'live' } };
    const signal = new AbortController().signal;
    queryTurns.remember('beijing-today', [{ participant: 'a', text: '北京今天的天气怎么样？' }]);
    queryTurns.begin(agent, 10, 'live', runtime.show.stage.outputEpoch!, signal, [{ id: 'beijing-today' }]);
    const before = avwx_calls;
    const result = JSON.parse(String(await tools.get('weather_lookup').execute({ location: '北京' }, { agent, signal })).split('\n').slice(1).join('\n'));
    expect(geocoderQueries.at(-1)).toBe('北京市');
    expect(avwx_calls).toBe(before + 1);
    expect(result.status).toBe('evidence');
    expect(result.evidenceText).toContain('5℃');
    expect(result.sources.some((source: { name: string }) => source.name.includes('NOAA'))).toBe(true);
  });

});
