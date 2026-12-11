import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createWeatherSource } from '../src/body/weather';

it('uses one verified region for a current station and a dated forecast', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-weather-test-'));
  const urls: string[] = [];
  const now = Date.parse('2026-11-11T04:00:00Z');
  const geo = [{
    name: '北京市', category: 'boundary', type: 'administrative',
    address: { city: '北京市', country_code: 'cn' },
    lat: '40.0', lon: '116.5', boundingbox: ['39', '41', '115', '118'],
    geojson: { type: 'Polygon', coordinates: [[[115, 39], [118, 39], [118, 41], [115, 41], [115, 39]]] },
  }];
  const stations = [
    { icaoId: 'ZBAA', name: 'Beijing Intl', lat: 40.1, lon: 116.6, temp: 0, obsTime: now / 1000 - 60, wdir: 'VRB' },
    { icaoId: 'ZBAD', name: 'Older', lat: 40.2, lon: 116.4, temp: 5, obsTime: now / 1000 - 3600 },
  ];
  const forecast = { properties: { meta: { updated_at: '2026-11-11T00:00:00Z', units: { air_temperature: 'celsius' } }, timeseries: [{ time: '2026-11-11T04:00:00Z', data: { instant: { details: { air_temperature: 8 } } } }] } };
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    urls.push(url.href);
    expect(init?.method).toBe('GET');
    expect(init?.redirect).toBe('error');
    const headers = new Headers(init?.headers);
    expect(headers.has('authorization')).toBe(false);
    expect(headers.has('cookie')).toBe(false);
    if (url.hostname === 'nominatim.openstreetmap.org') return Response.json(geo);
    if (url.hostname === 'aviationweather.gov') return Response.json(stations);
    if (url.hostname === 'api.met.no') return Response.json(forecast);
    throw new Error('unexpected fixture request');
  };
  try {
    const weather = createWeatherSource({ cacheFile: join(dir, 'weather-cache-v1.json'), fetchImpl: fakeFetch, now: () => now });
    const current = await weather.query({ kind: 'weather', location: '北京' }, new AbortController().signal);
    expect(current.status).toBe('evidence');
    expect(current.evidenceText).toContain('0℃');
    expect(current.sources.some((source) => source.providerTime.kind === 'observed')).toBe(true);
    const dated = await weather.query({ kind: 'weather', location: '北京', date: '2026-11-11' }, new AbortController().signal);
    expect(dated.status).toBe('evidence');
    expect(dated.evidenceText).toContain('8');
    expect(dated.sources.some((source) => source.providerTime.kind === 'forecast')).toBe(true);
    expect(urls).toHaveLength(3);
    expect(urls.filter((url) => url.includes('nominatim'))).toHaveLength(1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('resolves a bare city abbreviation and autonomous-region forms to the same verified boundary', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-weather-accept-'));
  const now = Date.parse('2026-11-28T04:00:00Z');
  const urls: string[] = [];
  // 现场反馈（包头）：裸简称命中的首行是火车站（非行政区），须被可信匹配排除
  const geo = [
    {
      name: '包头', category: 'railway', type: 'station',
      address: { state: '内蒙古自治区', city: '昆都仑区', country_code: 'cn' },
      lat: '40.6', lon: '109.9', boundingbox: ['40.5', '40.7', '109.8', '110.0'],
    },
    {
      name: '包头市', category: 'boundary', type: 'administrative',
      address: { state: '内蒙古自治区', city: '包头市', country_code: 'cn' },
      lat: '40.6', lon: '110.0', boundingbox: ['40', '41', '109', '111'],
      geojson: { type: 'Polygon', coordinates: [[[109, 40], [111, 40], [111, 41], [109, 41], [109, 40]]] },
    },
  ];
  const stations = [
    { icaoId: 'ZBUT', name: 'Baotou', lat: 40.6, lon: 110.0, temp: 9, obsTime: now / 1000 - 60 },
  ];
  const fakeFetch: typeof fetch = async (input) => {
    const url = new URL(String(input));
    urls.push(url.href);
    if (url.hostname === 'nominatim.openstreetmap.org') return Response.json(geo);
    if (url.hostname === 'aviationweather.gov') return Response.json(stations);
    throw new Error('unexpected fixture request');
  };
  try {
    const weather = createWeatherSource({ cacheFile: join(dir, 'weather-cache-v1.json'), fetchImpl: fakeFetch, now: () => now });
    for (const location of ['包头', '包头市', '内蒙古自治区包头市', '内蒙古包头市']) {
      const current = await weather.query({ kind: 'weather', location }, new AbortController().signal);
      expect(current.status, location).toBe('evidence');
      expect(current.evidenceText, location).toContain('9℃');
      expect(current.evidenceText, location).toContain('Baotou');
    }
    expect(urls.filter((url) => url.includes('nominatim'))).toHaveLength(4);
    expect(urls.filter((url) => url.includes('aviationweather'))).toHaveLength(1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('clarifies an ambiguous bare abbreviation using only geocoder evidence and without weather providers', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-weather-ambig-'));
  const urls: string[] = [];
  const geo = [
    {
      name: '朝阳市', category: 'boundary', type: 'administrative',
      address: { state: '辽宁省', city: '朝阳市', country_code: 'cn' },
      lat: '41.5', lon: '120.4', boundingbox: ['41', '42', '119', '121'],
      geojson: { type: 'Polygon', coordinates: [[[119, 41], [121, 41], [121, 42], [119, 42], [119, 41]]] },
    },
    {
      name: '朝阳区', category: 'boundary', type: 'administrative',
      address: { city: '朝阳区', country_code: 'cn' },
      lat: '39.9', lon: '116.4', boundingbox: ['39', '41', '116', '117'],
    },
    {
      name: '朝阳县', category: 'boundary', type: 'administrative',
      address: { state: '辽宁省', city: '朝阳市', country_code: 'cn' },
      lat: '41.5', lon: '120.0', boundingbox: ['41', '42', '119', '121'],
    },
  ];
  const fakeFetch: typeof fetch = async (input) => {
    const url = new URL(String(input));
    urls.push(url.href);
    if (url.hostname === 'nominatim.openstreetmap.org') return Response.json(geo);
    throw new Error('unexpected fixture request');
  };
  try {
    const weather = createWeatherSource({ cacheFile: join(dir, 'weather-cache-v1.json'), fetchImpl: fakeFetch });
    const current = await weather.query({ kind: 'weather', location: '朝阳' }, new AbortController().signal);
    expect(current.status).toBe('needs_clarification');
    expect(current.limitation).toContain('无法唯一确认');
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain('nominatim');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('selects the correct same-name district when parent stack disambiguates same-province cities', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-weather-parent-'));
    const urls: string[] = [];
    const geo = [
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
    const stations = [{ icaoId: 'ZBSJ', name: 'Shijiazhuang', lat: 38.05, lon: 114.48, temp: 6, obsTime: Math.floor(Date.now() / 1000) - 60 }];
    const fakeFetch: typeof fetch = async (input) => {
      const url = new URL(String(input));
      urls.push(url.href);
      if (url.hostname === 'nominatim.openstreetmap.org') return Response.json(geo);
      if (url.hostname === 'aviationweather.gov') return Response.json(stations);
      throw new Error('unexpected fixture request');
    };
    try {
      const weather = createWeatherSource({ cacheFile: join(dir, 'weather-cache-v1.json'), fetchImpl: fakeFetch });
      const current = await weather.query({ kind: 'weather', location: '新华区', parent: ['河北省', '石家庄市'] }, new AbortController().signal);
      expect(current.status, current.limitation).toBe('evidence');
      expect(current.evidenceText).toContain('Shijiazhuang');
      const noParent = await weather.query({ kind: 'weather', location: '新华区' }, new AbortController().signal);
      expect(noParent.status).toBe('needs_clarification');
      expect(urls.filter((url) => url.includes('aviationweather'))).toHaveLength(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('clarifies a bare district that lacks a province anchor in the geocoder data', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-weather-baredistrict-'));
  const urls: string[] = [];
  const geo = [{
    name: '海淀区', category: 'boundary', type: 'administrative',
    address: { city: '海淀区', country_code: 'cn' },
    lat: '39.9', lon: '116.3', boundingbox: ['39', '41', '116', '117'],
  }];
  const fakeFetch: typeof fetch = async (input) => {
    const url = new URL(String(input));
    urls.push(url.href);
    if (url.hostname === 'nominatim.openstreetmap.org') return Response.json(geo);
    throw new Error('unexpected fixture request');
  };
  try {
    const weather = createWeatherSource({ cacheFile: join(dir, 'weather-cache-v1.json'), fetchImpl: fakeFetch });
    const current = await weather.query({ kind: 'weather', location: '海淀' }, new AbortController().signal);
    expect(current.status).toBe('needs_clarification');
    expect(current.limitation).toContain('无法唯一确认');
    expect(urls).toHaveLength(1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it.each([
  {
    name: 'outside polygon', lat: '39.5', lon: '115.5',
    coordinates: [[[116, 40], [117, 40], [117, 41], [116, 41], [116, 40]]],
  },
  {
    name: 'inside a polygon hole', lat: '40.5', lon: '116.5',
    coordinates: [
      [[115, 39], [118, 39], [118, 41], [115, 41], [115, 39]],
      [[116, 40], [117, 40], [117, 41], [116, 41], [116, 40]],
    ],
  },
  {
    name: 'rounded onto boundary', lat: '40.000049', lon: '116.000049',
    coordinates: [[[116, 40], [117, 40], [117, 41], [116, 41], [116, 40]]],
  },
] as const)('does not query MET when the rounded center is $name', async ({ lat, lon, coordinates }) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-weather-pip-'));
  const urls: string[] = [];
  const fakeFetch: typeof fetch = async (input) => {
    const url = String(input);
    urls.push(url);
    if (!url.startsWith('https://nominatim.openstreetmap.org/')) throw new Error('unexpected forecast request');
    return Response.json([{
      name: '北京市', category: 'boundary', type: 'administrative',
      address: { city: '北京市', country_code: 'cn' }, lat, lon,
      boundingbox: ['39', '41', '115', '118'], geojson: { type: 'Polygon', coordinates },
    }]);
  };
  try {
    const weather = createWeatherSource({ cacheFile: join(dir, 'weather-cache-v1.json'), fetchImpl: fakeFetch });
    const result = await weather.query({ kind: 'weather', location: '北京', date: '2026-11-11' }, new AbortController().signal);
    expect(result.status).toBe('limited');
    expect(result.limitation).toContain('坐标');
    expect(urls).toHaveLength(1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('reuses a 304-confirmed forecast for three hours without changing source data times', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-weather-304-'));
  let now = Date.parse('2026-11-11T04:00:00Z');
  const methods: string[] = [];
  const geo = [{
    name: '北京市', category: 'boundary', type: 'administrative',
    address: { city: '北京市', country_code: 'cn' },
    lat: '40.0', lon: '116.5', boundingbox: ['39', '41', '115', '118'],
    geojson: { type: 'Polygon', coordinates: [[[115, 39], [118, 39], [118, 41], [115, 41], [115, 39]]] },
  }];
  const forecast = { properties: { meta: { updated_at: '2026-11-11T00:00:00Z', units: { air_temperature: 'celsius' } }, timeseries: [{ time: '2026-11-11T04:00:00Z', data: { instant: { details: { air_temperature: 8 } } } }] } };
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    methods.push(url.hostname);
    if (url.hostname === 'nominatim.openstreetmap.org') return Response.json(geo);
    if (methods.filter((name) => name === 'api.met.no').length === 1) {
      return Response.json(forecast, { headers: { 'last-modified': 'Wed, 11 Nov 2026 00:00:00 GMT' } });
    }
    expect(new Headers(init?.headers).get('if-modified-since')).toBe('Wed, 11 Nov 2026 00:00:00 GMT');
    return new Response(null, { status: 304 });
  };
  try {
    const weather = createWeatherSource({ cacheFile: join(dir, 'weather-cache-v1.json'), fetchImpl: fakeFetch, now: () => now });
    const request = { kind: 'weather', location: '北京', date: '2026-11-11' } as const;
    const first = await weather.query(request, new AbortController().signal);
    now += 3 * 60 * 60 * 1000 + 1;
    const validated = await weather.query(request, new AbortController().signal);
    const again = await weather.query(request, new AbortController().signal);
    expect(first.status).toBe('evidence');
    expect(validated).toEqual(first);
    expect(again).toEqual(first);
    expect(methods).toEqual(['nominatim.openstreetmap.org', 'api.met.no', 'api.met.no']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('uses a one-hour negative cache for an unrecognized administrative location', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-weather-negative-'));
  let now = Date.parse('2026-11-11T04:00:00Z');
  let calls = 0;
  const fakeFetch: typeof fetch = async () => { calls++; return Response.json([]); };
  try {
    const weather = createWeatherSource({ cacheFile: join(dir, 'weather-cache-v1.json'), fetchImpl: fakeFetch, now: () => now });
    const request = { kind: 'weather', location: '北京' } as const;
    expect((await weather.query(request, new AbortController().signal)).status).toBe('needs_clarification');
    expect((await weather.query(request, new AbortController().signal)).status).toBe('needs_clarification');
    expect(calls).toBe(1);
    now += 60 * 60 * 1000 + 1;
    expect((await weather.query(request, new AbortController().signal)).status).toBe('needs_clarification');
    expect(calls).toBe(2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('does not commit an aborted geocoder response or launch a second source request', async () => {
  const { runReadOnlyQuery } = await import('../src/body/readOnlyQuery');
  const { access } = await import('node:fs/promises');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-weather-abort-'));
  const cacheFile = join(dir, 'weather-cache-v1.json');
  let release!: (response: Response) => void;
  let calls = 0;
  const fakeFetch: typeof fetch = () => { calls++; return new Promise((resolve) => { release = resolve; }); };
  try {
    const weather = createWeatherSource({ cacheFile, fetchImpl: fakeFetch });
    const controller = new AbortController();
    const pending = runReadOnlyQuery({ kind: 'weather', location: '北京' }, 'fake', controller.signal, fakeFetch, weather);
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    controller.abort();
    expect((await pending).status).toBe('cancelled');
    expect((await runReadOnlyQuery({ kind: 'public_search', query: 'OBS' }, 'fake', new AbortController().signal, fakeFetch)).status).toBe('busy');
    release(Response.json([]));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls).toBe(1);
    await expect(access(cacheFile)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it.each(['entry capacity', 'byte capacity'])('does not request an uncachable forecast when %s is exhausted', async (capacity) => {
  const { WeatherCache } = await import('../src/body/weatherCache');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-weather-capacity-'));
  const cacheFile = join(dir, 'weather-cache-v1.json');
  const now = Date.parse('2026-11-11T04:00:00Z');
  const signal = new AbortController().signal;
  const geoUrl = new URL('https://nominatim.openstreetmap.org/search');
  for (const [key, value] of Object.entries({ format: 'jsonv2', q: '北京', countrycodes: 'cn', addressdetails: '1', limit: '3', 'accept-language': 'zh-CN', polygon_geojson: '1' })) geoUrl.searchParams.set(key, value);
  const geo = [{
    name: '北京市', category: 'boundary', type: 'administrative',
    address: { city: '北京市', country_code: 'cn' }, lat: '40', lon: '116.5',
    boundingbox: ['39', '41', '115', '118'],
    geojson: { type: 'Polygon', coordinates: [[[115, 39], [118, 39], [118, 41], [115, 41], [115, 39]]] },
  }];
  let requests = 0;
  try {
    const cache = new WeatherCache(cacheFile, () => now);
    await cache.put('geo', { url: geoUrl.href, data: geo, retrievedAt: new Date(now).toISOString(), validUntil: now + 100_000 }, signal);
    const count = capacity === 'entry capacity' ? 8 : 3;
    for (let index = 0; index < count; index++) {
      const data = { properties: { meta: { updated_at: '2026-11-11T00:00:00Z', units: {} }, timeseries: [] }, padding: capacity === 'byte capacity' ? 'x'.repeat(1_048_000) : '' };
      await cache.put('forecast', { url: `https://api.met.no/other/${index}`, data, retrievedAt: new Date(now).toISOString(), validUntil: now + 100_000 }, signal);
    }
    const weather = createWeatherSource({ cacheFile, now: () => now, fetchImpl: async () => { requests++; return Response.json({}); } });
    const request = { kind: 'weather', location: '北京', date: '2026-11-11' } as const;
    expect((await weather.query(request, signal)).status).toBe('limited');
    expect((await weather.query(request, signal)).status).toBe('limited');
    expect(requests).toBe(0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('selects the latest valid station inside the complete polygon and ignores holes and boundaries', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-weather-stations-'));
  const now = Date.parse('2026-11-11T04:00:00Z');
  const geo = [{
    name: '北京市', category: 'boundary', type: 'administrative',
    address: { state: '北京市', country_code: 'cn' }, lat: '40', lon: '116',
    boundingbox: ['39', '41', '115', '118'],
    geojson: { type: 'Polygon', coordinates: [
      [[115, 39], [118, 39], [118, 41], [115, 41], [115, 39]],
      [[116.2, 40.2], [116.4, 40.2], [116.4, 40.4], [116.2, 40.4], [116.2, 40.2]],
    ] },
  }];
  const obs = now / 1000 - 60;
  const stations = [
    { icaoId: 'ZBAD', name: 'B station', lat: 40.1, lon: 116.6, temp: 9, obsTime: obs },
    { icaoId: 'ZBAA', name: 'A station', lat: 40.1, lon: 116.5, temp: 0, obsTime: obs, wdir: 'VRB' },
    { icaoId: 'ZBAA', name: 'A station', lat: 40.1, lon: 116.5, temp: -1, obsTime: obs - 3600 },
    { icaoId: 'ZHOL', name: 'Hole', lat: 40.3, lon: 116.3, temp: 77, obsTime: obs },
    { icaoId: 'ZBDY', name: 'Boundary', lat: 39, lon: 116, temp: 77, obsTime: obs },
    { icaoId: 'ZOUT', name: 'Outside', lat: 42, lon: 116, temp: 77, obsTime: obs },
    { icaoId: 'ZOLD', name: 'Old', lat: 40, lon: 116, temp: 77, obsTime: obs - 3 * 3600 },
  ];
  try {
    const weather = createWeatherSource({
      cacheFile: join(dir, 'weather-cache-v1.json'), now: () => now,
      fetchImpl: async (input) => new URL(String(input)).hostname === 'nominatim.openstreetmap.org' ? Response.json(geo) : Response.json(stations),
    });
    const result = await weather.query({ kind: 'weather', location: '北京' }, new AbortController().signal);
    expect(result.status).toBe('evidence');
    expect(result.evidenceText).toContain('ZBAA');
    expect(result.evidenceText).toContain('0℃');
    expect(result.evidenceText).not.toContain('77');
    expect(result.evidenceText).toContain('不代表全市或全区平均');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('returns limited for conflicting temperatures from the same station and instant', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-weather-conflict-'));
  const now = Date.parse('2026-11-11T04:00:00Z');
  const geo = [{
    name: '北京市', category: 'boundary', type: 'administrative', address: { city: '北京市', country_code: 'cn' },
    lat: '40', lon: '116', boundingbox: ['39', '41', '115', '118'],
    geojson: { type: 'Polygon', coordinates: [[[115, 39], [118, 39], [118, 41], [115, 41], [115, 39]]] },
  }];
  const observation = { icaoId: 'ZBAA', name: 'A station', lat: 40, lon: 116, temp: 0, obsTime: now / 1000 };
  try {
    const weather = createWeatherSource({
      cacheFile: join(dir, 'weather-cache-v1.json'), now: () => now,
      fetchImpl: async (input) => new URL(String(input)).hostname === 'nominatim.openstreetmap.org'
        ? Response.json(geo) : Response.json([observation, { ...observation, temp: 1 }]),
    });
    const result = await weather.query({ kind: 'weather', location: '北京' }, new AbortController().signal);
    expect(result.status).toBe('limited');
    expect(result.limitation).toContain('冲突');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('does not match a district merely because its parent city matches', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-weather-identity-'));
  let calls = 0;
  try {
    const weather = createWeatherSource({
      cacheFile: join(dir, 'weather-cache-v1.json'),
      fetchImpl: async () => {
        calls++;
        return Response.json([{ name: '朝阳区', category: 'boundary', type: 'administrative', address: { city: '北京市', country_code: 'cn' } }]);
      },
    });
    const result = await weather.query({ kind: 'weather', location: '北京' }, new AbortController().signal);
    expect(result.status).toBe('needs_clarification');
    expect(calls).toBe(1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('holds the shared busy state while an aborted geocoder body ignores cancellation', async () => {
  const { runReadOnlyQuery } = await import('../src/body/readOnlyQuery');
  const { access } = await import('node:fs/promises');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-weather-body-abort-'));
  const cacheFile = join(dir, 'weather-cache-v1.json');
  let release!: () => void;
  let calls = 0;
  const fakeFetch: typeof fetch = async () => {
    calls++;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        return new Promise<void>((resolve) => {
          release = () => { controller.enqueue(new TextEncoder().encode('[]')); controller.close(); resolve(); };
        });
      },
    });
    return new Response(stream, { headers: { 'content-type': 'application/json' } });
  };
  try {
    const weather = createWeatherSource({ cacheFile, fetchImpl: fakeFetch });
    const controller = new AbortController();
    const pending = runReadOnlyQuery({ kind: 'weather', location: '北京' }, 'fake', controller.signal, fakeFetch, weather);
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    controller.abort();
    expect((await pending).status).toBe('cancelled');
    expect((await runReadOnlyQuery({ kind: 'public_search', query: 'OBS' }, 'fake', new AbortController().signal, fakeFetch)).status).toBe('busy');
    release();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls).toBe(1);
    await expect(access(cacheFile)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('rechecks observation age when reusing a still-fresh station response', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-weather-stale-'));
  let now = Date.parse('2026-11-11T04:00:00Z');
  let calls = 0;
  const geo = [{
    name: '北京市', category: 'boundary', type: 'administrative', address: { city: '北京市', country_code: 'cn' },
    lat: '40', lon: '116', boundingbox: ['39', '41', '115', '118'],
    geojson: { type: 'Polygon', coordinates: [[[115, 39], [118, 39], [118, 41], [115, 41], [115, 39]]] },
  }];
  const observation = { icaoId: 'ZBAA', name: 'A station', lat: 40, lon: 116, temp: 0, obsTime: (now - 2 * 60 * 60 * 1000 + 60_000) / 1000 };
  try {
    const weather = createWeatherSource({ cacheFile: join(dir, 'weather-cache-v1.json'), now: () => now, fetchImpl: async (input) => {
      calls++;
      return new URL(String(input)).hostname === 'nominatim.openstreetmap.org' ? Response.json(geo) : Response.json([observation]);
    } });
    const request = { kind: 'weather', location: '北京' } as const;
    expect((await weather.query(request, new AbortController().signal)).status).toBe('evidence');
    now += 120_000;
    expect((await weather.query(request, new AbortController().signal)).status).toBe('limited');
    expect(calls).toBe(2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it.each(['missing unit', 'missing date coverage', 'bad timestamp', '304 without cache'])('returns limited for %s without substituting another source', async (mode) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-weather-forecast-invalid-'));
  const calls: string[] = [];
  const geo = [{
    name: '北京市', category: 'boundary', type: 'administrative', address: { city: '北京市', country_code: 'cn' },
    lat: '40', lon: '116', boundingbox: ['39', '41', '115', '118'],
    geojson: { type: 'Polygon', coordinates: [[[115, 39], [118, 39], [118, 41], [115, 41], [115, 39]]] },
  }];
  try {
    const weather = createWeatherSource({ cacheFile: join(dir, 'weather-cache-v1.json'), fetchImpl: async (input) => {
      const host = new URL(String(input)).hostname;
      calls.push(host);
      if (host === 'nominatim.openstreetmap.org') return Response.json(geo);
      if (mode === '304 without cache') return new Response(null, { status: 304 });
      return Response.json({ properties: { meta: { updated_at: mode === 'bad timestamp' ? '2026-02-30T00:00:00Z' : '2026-11-11T00:00:00Z', units: mode === 'missing unit' ? {} : { air_temperature: 'celsius' } }, timeseries: [{ time: mode === 'missing date coverage' ? '2026-11-12T04:00:00Z' : '2026-11-11T04:00:00Z', data: { instant: { details: { air_temperature: 5 } } } }] } });
    } });
    const result = await weather.query({ kind: 'weather', location: '北京', date: '2026-11-11' }, new AbortController().signal);
    expect(result.status).toBe('limited');
    expect(calls).toEqual(['nominatim.openstreetmap.org', 'api.met.no']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it.each(['http://geo.example.com/search', 'https://127.0.0.1/search', 'https://localhost/search', 'https://geo.internal/search', 'https://user:password@geo.example.org/search', 'https://geo.example.org/search?token=secret'])('rejects invalid owner geocoder %s without a request', async (geocoderUrl) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-weather-geocoder-config-'));
  const fetchImpl = vi.fn();
  const codes: string[] = [];
  try {
    const weather = createWeatherSource({ cacheFile: join(dir, 'weather-cache-v1.json'), geocoderUrl, fetchImpl, onDiagnostic: (code) => codes.push(code) });
    expect((await weather.query({ kind: 'weather', location: '北京' }, new AbortController().signal)).status).toBe('limited');
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(codes).toContain('geocoder_config_invalid');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('rejects malformed UTF-8 from the geocoder without retry or fallback', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-weather-utf8-'));
  const codes: string[] = [];
  const fetchImpl = vi.fn(async () => new Response(new Uint8Array([0xff])));
  try {
    const weather = createWeatherSource({ cacheFile: join(dir, 'weather-cache-v1.json'), fetchImpl, onDiagnostic: (code) => codes.push(code) });
    expect((await weather.query({ kind: 'weather', location: '北京' }, new AbortController().signal)).status).toBe('limited');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(codes).toContain('source_invalid_json');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('holds shared busy until the late response body finishes cancellation', async () => {
  const { runReadOnlyQuery } = await import('../src/body/readOnlyQuery');
  const { access } = await import('node:fs/promises');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-weather-late-response-'));
  const cacheFile = join(dir, 'weather-cache-v1.json');
  let resolveFetch!: (response: Response) => void;
  let releaseCancel: (() => void) | undefined;
  let calls = 0;
  const fakeFetch: typeof fetch = () => {
    calls++;
    return new Promise((resolve) => { resolveFetch = resolve; });
  };
  try {
    const weather = createWeatherSource({ cacheFile, fetchImpl: fakeFetch });
    const controller = new AbortController();
    const pending = runReadOnlyQuery({ kind: 'weather', location: '北京' }, 'fake', controller.signal, fakeFetch, weather);
    await vi.waitFor(() => expect(resolveFetch).toBeTypeOf('function'));
    controller.abort();
    expect((await pending).status).toBe('cancelled');
    const body = new ReadableStream<Uint8Array>({ cancel: () => new Promise<void>((resolve) => { releaseCancel = resolve; }) });
    resolveFetch(new Response(body));
    await vi.waitFor(() => expect(releaseCancel).toBeTypeOf('function'));
    expect((await runReadOnlyQuery({ kind: 'public_search', query: 'OBS' }, 'fake', new AbortController().signal, fakeFetch)).status).toBe('busy');
    releaseCancel!();
    await vi.waitFor(async () => {
      const result = await runReadOnlyQuery({ kind: 'public_search', query: 'OBS' }, 'fake', new AbortController().signal, async () => new Response(null, { status: 503 }));
      expect(result.status).not.toBe('busy');
    });
    expect(calls).toBe(1);
    await expect(access(cacheFile)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    releaseCancel?.();
    await rm(dir, { recursive: true, force: true });
  }
});

it.each(['http error', 'oversized header'])('cancels unread response bodies on %s', async (mode) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-weather-response-cleanup-'));
  let cancelled = false;
  const fakeFetch: typeof fetch = async () => new Response(new ReadableStream({
    cancel() { cancelled = true; },
  }), mode === 'http error' ? { status: 503 } : { headers: { 'content-length': String(1024 * 1024 + 1) } });
  try {
    const weather = createWeatherSource({ cacheFile: join(dir, 'weather-cache-v1.json'), fetchImpl: fakeFetch });
    expect((await weather.query({ kind: 'weather', location: '北京' }, new AbortController().signal)).status).toBe('limited');
    expect(cancelled).toBe(true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('distinguishes an upstream source failure from a valid empty observation area', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-weather-failure-classes-'));
  const baotou = [{
    name: '包头市', category: 'boundary', type: 'administrative',
    address: { state: '内蒙古自治区', country_code: 'cn' },
    lat: '40.6', lon: '109.8', boundingbox: ['40', '42', '109', '111'],
    geojson: { type: 'Polygon', coordinates: [[[109, 40], [111, 40], [111, 42], [109, 42], [109, 40]]] },
  }];
  try {
    const failing = createWeatherSource({ cacheFile: join(dir, 'failure.json'), fetchImpl: async (input) =>
      new URL(String(input)).hostname === 'nominatim.openstreetmap.org' ? Response.json(baotou)
        : new Response(null, { status: 503 }) });
    const failed = await failing.query({ kind: 'weather', location: '包头' }, new AbortController().signal);
    expect(failed.status, failed.limitation).toBe('limited');
    expect(failed.limitation).toBe('天气来源暂时不可用，请稍后再试。');

    const vacant = createWeatherSource({ cacheFile: join(dir, 'empty.json'), fetchImpl: async (input) =>
      new URL(String(input)).hostname === 'nominatim.openstreetmap.org' ? Response.json(baotou)
        : Response.json([]) });
    const empty = await vacant.query({ kind: 'weather', location: '包头' }, new AbortController().signal);
    expect(empty.status, empty.limitation).toBe('limited');
    expect(empty.limitation).toBe('区域内没有可确认时间的气温观测站。');
    expect(empty.sources).toHaveLength(0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it.each(['outside', 'hole', 'boundary'])('filters a bbox station in %s using the multipolygon', async (excluded) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-weather-multipolygon-'));
  const now = Date.parse('2026-11-11T04:00:00Z');
  const geo = [{
    name: '上海市', category: 'boundary', type: 'administrative', addresstype: 'state',
    address: { state: '上海市', country_code: 'cn' }, lat: '31', lon: '121',
    boundingbox: ['30', '33', '120', '123'],
    geojson: { type: 'MultiPolygon', coordinates: [
      [[[120, 30], [121, 30], [121, 31], [120, 31], [120, 30]]],
      [
        [[121, 31], [123, 31], [123, 33], [121, 33], [121, 31]],
        [[121.2, 31.2], [121.4, 31.2], [121.4, 31.4], [121.2, 31.4], [121.2, 31.2]],
      ],
    ] },
  }];
  const stamp = now / 1000 - 30;
  const station = (icaoId: string, lat: number, lon: number, obsTime = stamp) => ({ icaoId, name: icaoId, lat, lon, temp: 8, obsTime });
  const rows = [
    ...(excluded === 'outside' ? [station('ZA01', 30.5, 122.5, stamp + 10)] : []),
    ...(excluded === 'hole' ? [station('ZA02', 31.3, 121.3, stamp + 10)] : []),
    ...(excluded === 'boundary' ? [station('ZA03', 31, 122, stamp + 10)] : []),
    station('ZBBB', 31.5, 121.5),
    station('ZAAA', 30.5, 120.5),
    station('ZAAA', 30.5, 120.5),
  ];
  try {
    const weather = createWeatherSource({ cacheFile: join(dir, 'cache.json'), now: () => now, fetchImpl: async (input) =>
      new URL(String(input)).hostname === 'nominatim.openstreetmap.org' ? Response.json(geo) : Response.json(rows) });
    const result = await weather.query({ kind: 'weather', location: '上海' }, new AbortController().signal);
    expect(result.status).toBe('evidence');
    expect(result.evidenceText).toContain('ZAAA');
    expect(result.evidenceText).not.toContain('ZA01');
    expect(result.evidenceText).not.toContain('ZA02');
    expect(result.evidenceText).not.toContain('ZA03');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it.each(['expired', 'future', 'missing'])('rejects observations with %s observation time', async (mode) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-weather-time-'));
  const now = Date.parse('2026-11-11T04:00:00Z');
  const geo = [{ name: '北京市', category: 'boundary', type: 'administrative', address: { city: '北京市', country_code: 'cn' },
    lat: '40', lon: '116', boundingbox: ['39', '41', '115', '118'],
    geojson: { type: 'Polygon', coordinates: [[[115, 39], [118, 39], [118, 41], [115, 41], [115, 39]]] } }];
  const obsTime = mode === 'expired' ? now / 1000 - 7201 : mode === 'future' ? now / 1000 + 301 : undefined;
  try {
    const weather = createWeatherSource({ cacheFile: join(dir, 'cache.json'), now: () => now, fetchImpl: async (input) =>
      new URL(String(input)).hostname === 'nominatim.openstreetmap.org' ? Response.json(geo)
        : Response.json([{ icaoId: 'ZBAA', name: 'station', lat: 40, lon: 116, temp: 0, obsTime }]) });
    expect((await weather.query({ kind: 'weather', location: '北京' }, new AbortController().signal)).status).toBe('limited');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it.each(['wrong province', 'wrong leaf', 'ambiguous'])('rejects administrative identity with %s', async (mode) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-weather-identity-'));
  let calls = 0;
  const match = { name: '朝阳市', category: 'boundary', type: 'administrative', address: { state: '辽宁省', country_code: 'cn' } };
  const rows = mode === 'ambiguous' ? [match, match] : [{ ...match,
    name: mode === 'wrong leaf' ? '沈阳市' : match.name,
    address: { ...match.address, state: mode === 'wrong province' ? '吉林省' : match.address.state },
  }];
  try {
    const weather = createWeatherSource({ cacheFile: join(dir, 'cache.json'), fetchImpl: async () => { calls++; return Response.json(rows); } });
    expect((await weather.query({ kind: 'weather', location: '辽宁省朝阳市' }, new AbortController().signal)).status).toBe('needs_clarification');
    expect(calls).toBe(1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('selects forecast points by Shanghai date across UTC midnight', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-weather-shanghai-date-'));
  const geo = [{ name: '北京市', category: 'boundary', type: 'administrative', address: { city: '北京市', country_code: 'cn' },
    lat: '40', lon: '116', boundingbox: ['39', '41', '115', '118'],
    geojson: { type: 'Polygon', coordinates: [[[115, 39], [118, 39], [118, 41], [115, 41], [115, 39]]] } }];
  const point = (time: string, temperature: number) => ({ time, data: { instant: { details: { air_temperature: temperature } } } });
  const forecast = { properties: { meta: { updated_at: '2026-11-10T12:00:00Z', units: { air_temperature: 'celsius' } }, timeseries: [
    point('2026-11-10T15:00:00Z', 1), point('2026-11-10T16:00:00Z', 2), point('2026-11-11T15:00:00Z', 3), point('2026-11-11T16:00:00Z', 4),
  ] } };
  try {
    const weather = createWeatherSource({ cacheFile: join(dir, 'cache.json'), fetchImpl: async (input) =>
      new URL(String(input)).hostname === 'nominatim.openstreetmap.org' ? Response.json(geo) : Response.json(forecast) });
    const result = await weather.query({ kind: 'weather', location: '北京', date: '2026-11-11' }, new AbortController().signal);
    expect(result.status).toBe('evidence');
    expect(result.evidenceText).toContain('2026-11-10T16:00:00.000Z');
    expect(result.evidenceText).toContain('2026-11-11T15:00:00.000Z');
    expect(result.evidenceText).not.toContain('2026-11-10T15:00:00.000Z');
    expect(result.evidenceText).not.toContain('2026-11-11T16:00:00.000Z');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it.each([
  { label: 'date-only', value: '2026-11-11' },
  { label: 'without zone', value: '2026-11-11T04:00:00' },
  { label: 'normalized invalid date', value: '2026-02-30T04:00:00Z' },
])('does not invent an absolute MET time for $label', async ({ value }) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-weather-absolute-time-'));
  const geo = [{ name: '北京市', category: 'boundary', type: 'administrative',
    address: { city: '北京市', country_code: 'cn' }, lat: '40', lon: '116',
    boundingbox: ['39', '41', '115', '118'],
    geojson: { type: 'Polygon', coordinates: [[[115, 39], [118, 39], [118, 41], [115, 41], [115, 39]]] } }];
  const point = (time: string) => ({ time, data: { instant: { details: { air_temperature: 8 } } } });
  try {
    for (const field of ['meta', 'point'] as const) {
      const weather = createWeatherSource({
        cacheFile: join(dir, `${field}.json`),
        fetchImpl: async (input) => new URL(String(input)).hostname === 'nominatim.openstreetmap.org'
          ? Response.json(geo)
          : Response.json({ properties: {
            meta: { updated_at: field === 'meta' ? value : '2026-11-11T00:00:00Z', units: { air_temperature: 'celsius' } },
            timeseries: [point(field === 'point' ? value : '2026-11-11T04:00:00Z')],
          } }),
      });
      const result = await weather.query({ kind: 'weather', location: '北京', date: '2026-11-11' }, new AbortController().signal);
      expect(result.status).toBe('limited');
      expect(result.sources).toEqual([]);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('refuses 304 revalidation when the cached MET update time lacks a zone', async () => {
  const { WeatherCache } = await import('../src/body/weatherCache');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-weather-304-time-'));
  const cacheFile = join(dir, 'cache.json');
  const now = Date.parse('2026-11-11T04:00:00Z');
  const signal = new AbortController().signal;
  const geoUrl = new URL('https://nominatim.openstreetmap.org/search');
  for (const [key, value] of Object.entries({ format: 'jsonv2', q: '北京', countrycodes: 'cn', addressdetails: '1', limit: '3', 'accept-language': 'zh-CN', polygon_geojson: '1' })) geoUrl.searchParams.set(key, value);
  const geo = [{ name: '北京市', category: 'boundary', type: 'administrative',
    address: { city: '北京市', country_code: 'cn' }, lat: '40', lon: '116',
    boundingbox: ['39', '41', '115', '118'],
    geojson: { type: 'Polygon', coordinates: [[[115, 39], [118, 39], [118, 41], [115, 41], [115, 39]]] } }];
  const forecastUrl = 'https://api.met.no/weatherapi/locationforecast/2.0/compact?lat=40.0000&lon=116.0000';
  const retrievedAt = new Date(now - 4 * 60 * 60 * 1000).toISOString();
  const codes: string[] = [];
  let calls = 0;
  try {
    const cache = new WeatherCache(cacheFile, () => now);
    await cache.put('geo', { url: geoUrl.href, data: geo, retrievedAt, validUntil: now + 100_000 }, signal);
    await cache.put('forecast', { url: forecastUrl, retrievedAt, validUntil: now - 1,
      data: { properties: { meta: { updated_at: '2026-11-11T00:00:00', units: { air_temperature: 'celsius' } }, timeseries: [] } },
      lastModified: 'Wed, 11 Nov 2026 00:00:00 GMT' }, signal);
    const weather = createWeatherSource({ cacheFile, now: () => now, onDiagnostic: (code) => codes.push(code),
      fetchImpl: async () => { calls++; return new Response(null, { status: 304 }); } });
    const result = await weather.query({ kind: 'weather', location: '北京', date: '2026-11-11' }, signal);
    expect(result.status).toBe('limited');
    expect(result.sources).toEqual([]);
    expect(codes).toContain('invalid_not_modified');
    expect(calls).toBe(1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

describe('review round 2: trusted uniqueness and unified parsing', () => {
  const now = Date.parse('2026-11-28T06:00:00Z');

  function boundary(name: string, address: Record<string, unknown>, bbox: string[], coordinates: number[][][]) {
    return {
      name, category: 'boundary', type: 'administrative', address: { country_code: 'cn', ...address },
      lat: bbox[0], lon: bbox[2], boundingbox: bbox,
      geojson: { type: 'Polygon', coordinates },
    };
  }

  async function evidenceFor(location: string, geo: unknown[], urls: string[], station: { lat: number; lon: number } = { lat: 40.6, lon: 110.0 }) {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-weather-r2-'));
    const stations = [{ icaoId: 'ZBTS', name: 'Fixture', lat: station.lat, lon: station.lon, temp: 7, obsTime: now / 1000 - 60 }];
    const fakeFetch: typeof fetch = async (input) => {
      const url = new URL(String(input));
      urls.push(url.href);
      if (url.hostname === 'nominatim.openstreetmap.org') return Response.json(geo);
      if (url.hostname === 'aviationweather.gov') return Response.json(stations);
      throw new Error('unexpected fixture request');
    };
    try {
      const weather = createWeatherSource({ cacheFile: join(dir, 'weather-cache-v1.json'), fetchImpl: fakeFetch, now: () => now });
      return await weather.query({ kind: 'weather', location }, new AbortController().signal);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  it('keeps a same-name district lacking a province anchor as unresolved ambiguity (no silent filtering)', async () => {
    const urls: string[] = [];
    const geo = [
      boundary('朝阳区', { city: '朝阳区' }, ['39', '41', '116', '117'], [[[116, 39], [117, 39], [117, 41], [116, 41], [116, 39]]]),
      boundary('朝阳区', { state: '吉林省', city: '长春市' }, ['43', '44', '125', '126'], [[[125, 43], [126, 43], [126, 44], [125, 44], [125, 43]]]),
    ];
    const current = await evidenceFor('朝阳区', geo, urls);
    expect(current.status).toBe('needs_clarification');
    expect(current.limitation).toContain('无法唯一确认');
    expect(urls.filter((url) => url.includes('aviationweather'))).toHaveLength(0);
  });

  it('clarifies municipality districts whose rows cannot prove the queried municipality', async () => {
    const urls: string[] = [];
    // city=本名、缺 state 的区行无法证明属于哪个直辖市；另一行已锚定吉林省（裁决为异地，不构成歧义）
    const geo = [
      boundary('朝阳区', { city: '朝阳区' }, ['39', '41', '116', '117'], [[[116, 39], [117, 39], [117, 41], [116, 41], [116, 39]]]),
      boundary('朝阳区', { state: '吉林省', city: '长春市' }, ['43', '44', '125', '126'], [[[125, 43], [126, 43], [126, 44], [125, 44], [125, 43]]]),
    ];
    const current = await evidenceFor('北京市朝阳区', geo, urls);
    expect(current.status).toBe('needs_clarification');
    expect(urls.filter((url) => url.includes('aviationweather'))).toHaveLength(0);
  });

  it('does not answer a district question with province-level evidence when only the province row is returned', async () => {
    const urls: string[] = [];
    const geo = [boundary('辽宁省', { state: '辽宁省' }, ['38', '44', '118', '126'], [[[118, 38], [126, 38], [126, 44], [118, 44], [118, 38]]])];
    const current = await evidenceFor('辽宁省朝阳市', geo, urls);
    expect(current.status).toBe('needs_clarification');
    expect(urls.filter((url) => url.includes('aviationweather'))).toHaveLength(0);
  });

  it('resolves municipality full names under both observed anchor shapes', async () => {
    const urls: string[] = [];
    const cityAnchor = boundary('北京市', { city: '北京市' }, ['39', '41', '115', '118'], [[[115, 39], [118, 39], [118, 41], [115, 41], [115, 39]]]);
    const current = await evidenceFor('北京市', [cityAnchor], urls, { lat: 40.0, lon: 116.5 });
    expect(current.status).toBe('evidence');
    const zhejiangUrls: string[] = [];
    const stateAnchor = boundary('北京市', { state: '北京市', city: '北京市' }, ['39', '41', '115', '118'], [[[115, 39], [118, 39], [118, 41], [115, 41], [115, 39]]]);
    const byState = await evidenceFor('北京市', [stateAnchor], zhejiangUrls, { lat: 40.0, lon: 116.5 });
    expect(byState.status).toBe('evidence');
  });

  it('resolves real district names that contain a level character inside', async () => {
    const urls: string[] = [];
    const geo = [boundary('沙市区', { state: '湖北省', city: '荆州市' }, ['30', '31', '112', '113'], [[[112, 30], [113, 30], [113, 31], [112, 31], [112, 30]]])];
    const current = await evidenceFor('湖北省沙市区', geo, urls, { lat: 30.5, lon: 112.5 });
    expect(current.status).toBe('evidence');
    expect(current.evidenceText).toContain('7℃');
  });

  it('accepts province forms with an unsuffixed locality and a bare province name', async () => {
    const urls: string[] = [];
    const shijiazhuang = boundary('石家庄市', { state: '河北省', city: '石家庄市' }, ['37', '39', '113', '115'], [[[113, 37], [115, 37], [115, 39], [113, 39], [113, 37]]]);
    const current = await evidenceFor('河北省石家庄', [shijiazhuang], urls, { lat: 38.0, lon: 114.5 });
    expect(current.status).toBe('evidence');
    const zhejiangUrls: string[] = [];
    const zhejiang = boundary('浙江省', { state: '浙江省' }, ['27', '32', '118', '123'], [[[118, 27], [123, 27], [123, 32], [118, 32], [118, 27]]]);
    const province = await evidenceFor('浙江省', [zhejiang], zhejiangUrls, { lat: 30.0, lon: 120.0 });
    expect(province.status).toBe('evidence');
  });

  it('clarifies a leaf name shared by two state-anchored districts', async () => {
    const urls: string[] = [];
    const geo = [
      boundary('市中区', { state: '四川省', city: '乐山市' }, ['29', '30', '103', '104'], [[[103, 29], [104, 29], [104, 30], [103, 30], [103, 29]]]),
      boundary('市中区', { state: '山东省', city: '济南市' }, ['36', '37', '116', '117'], [[[116, 36], [117, 36], [117, 37], [116, 37], [116, 36]]]),
    ];
    const current = await evidenceFor('市中区', geo, urls);
    expect(current.status).toBe('needs_clarification');
    expect(current.limitation).toContain('无法唯一确认');
  });
});

describe('real captured municipality-district geocoder rows (2026-12-03 probe)', () => {
  // 2026-12-03 实测 nominatim.openstreetmap.org/search（生产同一 UA 与参数：format=jsonv2、
  // countrycodes=cn、addressdetails=1、limit=3、accept-language=zh-CN；生产另带 polygon_geojson=1，
  // 本处省略 place_id/osm_id 等来源元数据）。第六轮复审 RAW_CAPTURE 逐行核实的真实形状
  // （第六轮纠正，取代早期「address 逐字保留」的说法——address 不逐字保留，见各行注释）：
  // - q=朝阳区 返回 3 行，几何类型混合：北京市朝阳区 boundary 行是 MultiPolygon，长春市
  //   朝阳区 boundary 行是 Polygon，长春「朝阳区」place/city 行是 node Point——解析代码必须
  //   同时接受 Polygon 与 MultiPolygon（polygonOf 两种都吃），点行按类别排除出边界候选。
  // - address 不逐字保留、且各行形状异构：北京市行 address 无 state（唯一省级锚是
  //   ISO3166-2-lvl4=CN-BJ）；长春 boundary 行 address 带 district=朝阳区 + postcode=130000
  //   （本文件夹具省略这两个字段）；长春 place/city 行 address 是 city=朝阳区 + district=绿园区
  //   （区划字段与行名不一致，正是 address 不可作为归属依据的实证）。归属判定只依赖查询
  //   限定链 + 行锚（state/ISO 代码）+ 几何包含，不依赖 address 的地名逐字值。
  // - 修复前：北京市行对限定「北京市」缺 state/city 锚被判明确矛盾（city=朝阳区），三行全部
  //   排除 → needs_clarification，真实问句「北京市朝阳区」无法解析。
  const REAL_NOW = Date.parse('2026-12-03T06:00:00Z');
  /** 北京市朝阳区（真实捕获：address 缺 state、唯一省级锚 CN-BJ，本夹具逐字保留该 address 形状；
   * 真实捕获几何为 MultiPolygon，此处按 bbox 内合成 Polygon 标注为测试几何）。 */
  const BEIJING_CHAOYANG = (geojson = true) => ({
    name: '朝阳区', category: 'boundary', type: 'administrative',
    address: { city: '朝阳区', 'ISO3166-2-lvl4': 'CN-BJ', country: '中国', country_code: 'cn' },
    lat: '39.9204498', lon: '116.4369109',
    boundingbox: ['39.8089821', '40.1101399', '116.3447169', '116.6392727'],
    ...(geojson ? { geojson: { type: 'Polygon', coordinates: [[[116.35, 39.82], [116.63, 39.82], [116.63, 40.10], [116.35, 40.10], [116.35, 39.82]]] } } : {}),
  });
  /**
   * 长春市朝阳区（原始回放行，boundary/administrative + state=吉林省 + ISO3166-2-lvl4=CN-JL；
   * 真实捕获几何是 Polygon——第六轮复审 RAW_CAPTURE 纠正：MultiPolygon 是北京市行，长春行
   * 不是。真实行 address 另带 district=朝阳区 + postcode=130000，本夹具省略这两个字段
   * （address 不逐字保留；归属判定不依赖它们）。几何按 bbox 内合成 Polygon 标注为测试几何，
   * 仅用于观测站命中，不冒称真实边界）。
   */
  const CHANGCHUN_CHAOYANG_CITY = {
    name: '朝阳区', category: 'boundary', type: 'administrative',
    address: { state: '吉林省', city: '长春市', 'ISO3166-2-lvl4': 'CN-JL', country: '中国', country_code: 'cn' },
    lat: '43.6773148', lon: '125.3061704', boundingbox: ['43.4385313', '43.8963907', '125.1089742', '125.3817179'],
    geojson: { type: 'Polygon', coordinates: [[[125.20, 43.55], [125.35, 43.55], [125.35, 43.80], [125.20, 43.80], [125.20, 43.55]]] },
  };
  /**
   * 长春朝阳区 place/city 点（原始回放行：2026-12-03 捕获里 q=朝阳区 的第三行是
   * place/city 的 node 点（Point 几何），不是 boundary/administrative 行——不得改写成
   * boundary/administrative 再冒称「真实三条形状」。真实行 address 是 city=朝阳区 +
   * district=绿园区 + postcode=130000（第六轮复审 RAW_CAPTURE 逐字核实），本夹具只保留
   * state/city/代码三键——区划字段与行名不一致（city=朝阳区 而 district=绿园区）正是
   * address 地名不可作为归属依据的实证；该行按类别排除出边界候选，address 差异不影响判定）。
   */
  const CHANGCHUN_CHAOYANG_PLACE = {
    name: '朝阳区', category: 'place', type: 'city',
    address: { state: '吉林省', city: '朝阳区', 'ISO3166-2-lvl4': 'CN-JL', country: '中国', country_code: 'cn' },
    lat: '43.8477471', lon: '125.2705444', boundingbox: ['43.6877471', '44.0077471', '125.1105444', '125.4305444'],
    geojson: { type: 'Point', coordinates: [125.2705444, 43.8477471] },
  };
  /** 合成边界行（非捕获形状）：把 place/city 点改写成 boundary/administrative 的假想行，
   * 仅用于「自指 city 锚核对不了市级限定」的行为边界，测试名与注释明确标注合成。 */
  const SYNTHETIC_CHANGCHUN_CHAOYANG_SELF_BOUNDARY = {
    name: '朝阳区', category: 'boundary', type: 'administrative',
    address: { state: '吉林省', city: '朝阳区', 'ISO3166-2-lvl4': 'CN-JL', country: '中国', country_code: 'cn' },
    lat: '43.82', lon: '125.35', boundingbox: ['43.80', '43.85', '125.30', '125.40'],
  };

  async function queryCaptured(location: string, parents: string[], geo: unknown[], stations: unknown[] = [
    { icaoId: 'ZBAA', name: 'Fixture', lat: 40.0, lon: 116.5, temp: 7.5, obsTime: REAL_NOW / 1000 - 60 },
  ], urls: string[] = []) {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-weather-real-'));
    const fakeFetch: typeof fetch = async (input) => {
      const url = new URL(String(input));
      urls.push(url.href);
      if (url.hostname === 'nominatim.openstreetmap.org') return Response.json(geo);
      if (url.hostname === 'aviationweather.gov') return Response.json(stations);
      throw new Error('unexpected fixture request');
    };
    try {
      const weather = createWeatherSource({ cacheFile: join(dir, 'weather-cache-v1.json'), fetchImpl: fakeFetch, now: () => REAL_NOW });
      return await weather.query(parents.length ? { kind: 'weather', location, parent: parents } : { kind: 'weather', location }, new AbortController().signal);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  it('resolves the captured Beijing row whose only province anchor is the CN-BJ code', async () => {
    const urls: string[] = [];
    const current = await queryCaptured('朝阳区', ['北京市'], [BEIJING_CHAOYANG()], undefined, urls);
    expect(current.status, current.limitation).toBe('evidence');
    expect(current.evidenceText).toContain('7.5');
    expect(urls.filter((url) => url.includes('aviationweather'))).toHaveLength(1);
  });

  it('resolves the real three-row leaf response with the municipality parent stack', async () => {
    const urls: string[] = [];
    // 原始回放形状：q=朝阳区（limit=3）= 北京市 boundary 行 + 长春 boundary 行 + 长春 place/city 点；
    // 限定「北京市」唯一采信北京市行（另两行按锚/类别排除），观测站照常进入北京市边界
    const current = await queryCaptured('朝阳区', ['北京市'], [BEIJING_CHAOYANG(), CHANGCHUN_CHAOYANG_CITY, CHANGCHUN_CHAOYANG_PLACE], undefined, urls);
    expect(current.status, current.limitation).toBe('evidence');
    expect(current.evidenceText).toContain('7.5');
    expect(urls.filter((url) => url.includes('aviationweather'))).toHaveLength(1);
  });

  it('still clarifies the same captured shape when the row lacks the municipality code', async () => {
    const urls: string[] = [];
    // 缺锚边界不降：无 ISO 代码的 city=本名行仍无法证明所属直辖市
    const { address: { 'ISO3166-2-lvl4': _code, ...withoutCode }, ...row } = BEIJING_CHAOYANG(false);
    void _code;
    const current = await queryCaptured('朝阳区', ['北京市'], [{ ...row, address: withoutCode }], [], urls);
    expect(current.status).toBe('needs_clarification');
    expect(urls.filter((url) => url.includes('aviationweather'))).toHaveLength(0);
  });

  it('excludes a row whose municipality code names a different municipality', async () => {
    const urls: string[] = [];
    // 异地区码反例：代码指向上海市而限定是北京市 → 明确矛盾，不采信
    const row = BEIJING_CHAOYANG(false);
    const wrong = { ...row, address: { ...row.address, 'ISO3166-2-lvl4': 'CN-SH' } };
    const current = await queryCaptured('朝阳区', ['北京市'], [wrong], [], urls);
    expect(current.status).toBe('needs_clarification');
    expect(urls.filter((url) => url.includes('aviationweather'))).toHaveLength(0);
  });

  it('ignores a municipality code that conflicts with the row state anchor', async () => {
    const urls: string[] = [];
    // 冲突反例：代码 CN-BJ 与行上 state=河北省 矛盾 → 代码不采信，state 判定异地
    const row = BEIJING_CHAOYANG(false);
    const conflicting = { ...row, address: { ...row.address, state: '河北省' } };
    const current = await queryCaptured('朝阳区', ['北京市'], [conflicting], [], urls);
    expect(current.status).toBe('needs_clarification');
    expect(urls.filter((url) => url.includes('aviationweather'))).toHaveLength(0);
  });

  it('replays the real captured three-row response with the Changchun parent stack: the place/city point is not a boundary candidate', async () => {
    // 限定吉林省长春市后，仅长春市的行政边界可用于观测；同名城市点不能提供边界。
    const urls: string[] = [];
    const current = await queryCaptured('朝阳区', ['吉林省', '长春市'],
      [BEIJING_CHAOYANG(false), CHANGCHUN_CHAOYANG_CITY, CHANGCHUN_CHAOYANG_PLACE],
      [{ icaoId: 'ZYCC', name: 'Changchun Fixture', lat: 43.68, lon: 125.31, temp: 4.2, obsTime: REAL_NOW / 1000 - 60 }], urls);
    expect(current.status, current.limitation).toBe('evidence');
    expect(current.evidenceText).toContain('4.2');
    expect(urls.filter((url) => url.includes('aviationweather'))).toHaveLength(1);
    // 对照（不回退）：只回放两行真实 boundary 形状（去掉 place/city 点）时结论不变
    const withoutPlace = await queryCaptured('朝阳区', ['吉林省', '长春市'],
      [BEIJING_CHAOYANG(false), CHANGCHUN_CHAOYANG_CITY],
      [{ icaoId: 'ZYCC', name: 'Changchun Fixture', lat: 43.68, lon: 125.31, temp: 4.2, obsTime: REAL_NOW / 1000 - 60 }]);
    expect(withoutPlace.status, withoutPlace.limitation).toBe('evidence');
    expect(withoutPlace.evidenceText).toContain('4.2');
  });

  it('clarifies a synthetic self-named boundary sibling beside the Changchun row (fabricated shape, not a capture)', async () => {
    // 合成边界（明确标注非捕获形状）：把 place/city 点改写成 boundary/administrative 的
    // 自指 city 行是「未知」行——市级限定核对不了，整个问题澄清、观测请求为零，
    // 不得以省锚 state=吉林省 把它当明确异地排除（第三轮复审裁决的行为边界保留）。
    const urls: string[] = [];
    const changchunStation = { icaoId: 'ZYCC', name: 'Changchun Fixture', lat: 43.68, lon: 125.31, temp: 4.2, obsTime: REAL_NOW / 1000 - 60 };
    const current = await queryCaptured('朝阳区', ['吉林省', '长春市'],
      [BEIJING_CHAOYANG(false), CHANGCHUN_CHAOYANG_CITY, SYNTHETIC_CHANGCHUN_CHAOYANG_SELF_BOUNDARY],
      [changchunStation], urls);
    expect(current.status, current.limitation).toBe('needs_clarification');
    expect(urls.filter((url) => url.includes('aviationweather'))).toHaveLength(0);
    // 对照：只有长春市行（city=长春市 核对通过）时仍唯一采信（正例不回退）
    const alone = await queryCaptured('朝阳区', ['吉林省', '长春市'],
      [CHANGCHUN_CHAOYANG_CITY],
      [changchunStation]);
    expect(alone.status, alone.limitation).toBe('evidence');
    expect(alone.evidenceText).toContain('4.2');
  });

  it('reports limited without fabricating when the real region has no stations', async () => {
    // 真实区域无观测站点：如实 limited，不编造观测值
    const current = await queryCaptured('朝阳区', ['北京市'], [BEIJING_CHAOYANG()], []);
    expect(current.status).toBe('limited');
    expect(current.limitation).toContain('没有可确认时间的气温观测站');
    expect(current.evidenceText).toBe('');
  });
});

describe('review round 3: geocoder conflict/unknown row verdicts (memory-probe repro)', () => {
  // 三个内存探针反例：修复前三种形状都错误返回 evidence。边界要求：冲突（行自身归属锚矛盾）、
  // 未知（同名行无任何可用归属锚）、明确异地（锚指向另一行政区）三种裁决保持区分；
  // 有效北京行 + 未知同名行必须澄清且观测请求为零；只有明确吉林行才允许唯一采信北京行。
  const REAL_NOW = Date.parse('2026-12-03T06:00:00Z');
  const STATION = { icaoId: 'ZBAA', name: 'Fixture', lat: 40.0, lon: 116.5, temp: 7.5, obsTime: REAL_NOW / 1000 - 60 };
  /** 生产实测形状的北京市朝阳区行（city 为本名、唯一省级锚是 ISO3166-2-lvl4=CN-BJ）。 */
  const BEIJING_ROW = {
    name: '朝阳区', category: 'boundary', type: 'administrative',
    address: { city: '朝阳区', 'ISO3166-2-lvl4': 'CN-BJ', country: '中国', country_code: 'cn' },
    lat: '39.92', lon: '116.43', boundingbox: ['39.8', '40.1', '116.3', '116.6'],
    geojson: { type: 'Polygon', coordinates: [[[116.35, 39.82], [116.6, 39.82], [116.6, 40.1], [116.35, 40.1], [116.35, 39.82]]] },
  };

  async function queryProbe(rows: unknown[], location: string, parents: string[], stations: unknown[] = [STATION]) {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-weather-probe-'));
    const urls: string[] = [];
    const fakeFetch: typeof fetch = async (input) => {
      const url = new URL(String(input));
      urls.push(url.href);
      if (url.hostname === 'nominatim.openstreetmap.org') return Response.json(rows);
      if (url.hostname === 'aviationweather.gov') return Response.json(stations);
      throw new Error('unexpected fixture request');
    };
    try {
      const weather = createWeatherSource({ cacheFile: join(dir, 'weather-cache-v1.json'), fetchImpl: fakeFetch, now: () => REAL_NOW });
      const request: any = { kind: 'weather', location };
      if (parents.length) request.parent = parents;
      return { result: await weather.query(request, new AbortController().signal), urls };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  const observationCount = (urls: string[]) => urls.filter((url) => url.includes('aviationweather')).length;

  it('treats a row with contradictory province codes (CN-JL + CN-BJ) as conflicted, never evidence', async () => {
    // 探针 1：同一行 lvl4=CN-JL、lvl6=CN-BJ——行自身省级行政区划代码矛盾，不得取 CN-BJ 采信
    const conflicted = {
      name: '朝阳区', category: 'boundary', type: 'administrative',
      address: { city: '朝阳区', 'ISO3166-2-lvl4': 'CN-JL', 'ISO3166-2-lvl6': 'CN-BJ', country_code: 'cn' },
      lat: '40', lon: '116.5', boundingbox: ['39.9', '40.1', '116.4', '116.6'],
    };
    const { result, urls } = await queryProbe([conflicted], '朝阳区', ['北京市']);
    expect(result.status, JSON.stringify(result)).toBe('needs_clarification');
    expect(observationCount(urls)).toBe(0);
    // 与有效北京行并存时同样不得采信（冲突行不同于明确异地行，不因它自动放弃澄清）
    const { result: withValid, urls: urls2 } = await queryProbe([BEIJING_ROW, conflicted], '朝阳区', ['北京市']);
    expect(withValid.status, JSON.stringify(withValid)).toBe('needs_clarification');
    expect(observationCount(urls2)).toBe(0);
  });

  it('treats a row whose city contradicts its municipality code (city=北京市 + CN-SH) as conflicted', async () => {
    // 探针 2：同一行 city=北京市 与 lvl4=CN-SH——市级锚与直辖市代码矛盾，不得按 city=北京市 采信
    const conflicted = {
      name: '朝阳区', category: 'boundary', type: 'administrative',
      address: { city: '北京市', 'ISO3166-2-lvl4': 'CN-SH', country_code: 'cn' },
      lat: '40', lon: '116.5', boundingbox: ['39.9', '40.1', '116.4', '116.6'],
    };
    const { result, urls } = await queryProbe([conflicted], '朝阳区', ['北京市']);
    expect(result.status, JSON.stringify(result)).toBe('needs_clarification');
    expect(observationCount(urls)).toBe(0);
    // 直辖市本行形状（name=北京市）配异地区码：按市名直接查询时同样不得返回 evidence
    const municipalityRow = {
      name: '北京市', category: 'boundary', type: 'administrative',
      address: { city: '北京市', 'ISO3166-2-lvl4': 'CN-SH', country_code: 'cn' },
      lat: '40', lon: '116.5', boundingbox: ['39.9', '40.1', '116.4', '116.6'],
      geojson: BEIJING_ROW.geojson,
    };
    const { result: byMunicipality, urls: urls3 } = await queryProbe([municipalityRow], '北京市', ['北京市']);
    expect(byMunicipality.status, JSON.stringify(byMunicipality)).toBe('needs_clarification');
    expect(observationCount(urls3)).toBe(0);
  });

  it('clarifies on a valid Beijing row beside an anchorless same-name row, with zero observation requests', async () => {
    // 探针 3：有效北京行旁另一同名行 city=朝阳区 且无其他锚——未知同名，必须澄清，观测请求零
    const unknownRow = {
      name: '朝阳区', category: 'boundary', type: 'administrative',
      address: { city: '朝阳区', country_code: 'cn' },
      lat: '30', lon: '120', boundingbox: ['29.9', '30.1', '119.9', '120.1'],
    };
    const { result, urls } = await queryProbe([BEIJING_ROW, unknownRow], '朝阳区', ['北京市']);
    expect(result.status, JSON.stringify(result)).toBe('needs_clarification');
    expect(observationCount(urls)).toBe(0);
    // 对照：同一形状换成明确吉林行（state=吉林省）才唯一采信北京行（既有边界不回退）
    const jilinRow = { ...unknownRow, address: { ...unknownRow.address, state: '吉林省', city: '长春市', 'ISO3166-2-lvl4': 'CN-JL' } };
    const { result: unique, urls: urls2 } = await queryProbe([BEIJING_ROW, jilinRow], '朝阳区', ['北京市']);
    expect(unique.status, JSON.stringify(unique)).toBe('evidence');
    expect(unique.evidenceText).toContain('7.5');
    expect(observationCount(urls2)).toBe(1);
  });
});

describe('review round 3 fix: geocoder qualifier-level verdicts (P2-3 ruling)', () => {
  // 分别验证候选边界的归属状态。
  // 冲突（行自身归属锚互相矛盾）、未知（同名行核对不了限定）、明确异地（锚完整指向别处）
  // 三态必须按限定层级区分，且不再「以省锚排除」市级限定核对不了的行。
  const REAL_NOW = Date.parse('2026-12-03T06:00:00Z');
  const STATION = { icaoId: 'ZBAA', name: 'Fixture', lat: 40.0, lon: 116.5, temp: 7.5, obsTime: REAL_NOW / 1000 - 60 };
  const row = (name: string, address: object, geojson = false) => ({
    name, category: 'boundary', type: 'administrative',
    address: { country_code: 'cn', ...address }, lat: '40', lon: '116.6',
    boundingbox: ['39.4', '40.2', '116.3', '116.9'],
    ...(geojson ? { geojson: { type: 'Polygon', coordinates: [[[116.3, 39.4], [116.9, 39.4], [116.9, 40.2], [116.3, 40.2], [116.3, 39.4]]] } } : {}),
  });

  async function queryRows(rows: unknown[], location: string, parents: string[], stations: unknown[] = [STATION]) {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-weather-r3-'));
    const urls: string[] = [];
    const fakeFetch: typeof fetch = async (input) => {
      const url = new URL(String(input));
      urls.push(url.href);
      if (url.hostname === 'nominatim.openstreetmap.org') return Response.json(rows);
      if (url.hostname === 'aviationweather.gov') return Response.json(stations);
      throw new Error('unexpected fixture request');
    };
    try {
      const weather = createWeatherSource({ cacheFile: join(dir, 'weather-cache-v1.json'), fetchImpl: fakeFetch, now: () => REAL_NOW });
      const request: any = { kind: 'weather', location };
      if (parents.length) request.parent = parents;
      return { result: await weather.query(request, new AbortController().signal), urls };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  const observationCount = (urls: string[]) => urls.filter((url) => url.includes('aviationweather')).length;

  it('treats a same-name row whose state matches the province but cannot verify the city as unknown', async () => {
    // 复审裁决 3a（partial-parent 探针）：有效长春市朝阳区行旁的同名行 state=吉林省、city 为本名
    // （市级限定核对不了）→「未知」，整问澄清且观测请求为零——不得以省锚把它当明确异地排除。
    const valid = row('朝阳区', { state: '吉林省', city: '长春市' }, true);
    const selfNamed = row('朝阳区', { state: '吉林省', city: '朝阳区' });
    const { result, urls } = await queryRows([valid, selfNamed], '朝阳区', ['吉林省', '长春市']);
    expect(result.status, JSON.stringify(result)).toBe('needs_clarification');
    expect(observationCount(urls), '未知同名行必须阻断采信，观测为零').toBe(0);
    // 对照：没有未知同名行时有效行照常唯一采信（正例不回退）
    const { result: alone, urls: aloneUrls } = await queryRows([valid], '朝阳区', ['吉林省', '长春市']);
    expect(alone.status, JSON.stringify(alone)).toBe('evidence');
    expect(alone.evidenceText).toContain('7.5');
    expect(observationCount(aloneUrls)).toBe(1);
  });

  it('treats a row whose province anchor cannot contain the asked city as unknown beside a valid row', async () => {
    // 同族边界：state=吉林省 + city=吉林市（同为已知地级但明确不是长春市）→ 行锚明确指向
    // 另一地级 → 明确异地排除；旁置有效行唯一采信（排除行不算未消解歧义）。
    const valid = row('朝阳区', { state: '吉林省', city: '长春市' }, true);
    const otherCity = row('朝阳区', { state: '吉林省', city: '吉林市' });
    const { result, urls } = await queryRows([valid, otherCity], '朝阳区', ['吉林省', '长春市']);
    expect(result.status, JSON.stringify(result)).toBe('evidence');
    expect(result.evidenceText).toContain('7.5');
    expect(observationCount(urls)).toBe(1);
  });

  it('treats city=北京市 beside a CN-JL province code as conflicted, never adoptable', async () => {
    // 复审裁决 3b（non-municipal-code 探针）：city=北京市 与 lvl4=CN-JL 同行——市级锚与省级
    // 代码矛盾，整行不可信；无论单独出现还是旁置有效行，都不得以 city=北京市 采信。
    const conflicted = row('朝阳区', { city: '北京市', 'ISO3166-2-lvl4': 'CN-JL' });
    const { result, urls } = await queryRows([conflicted], '北京市朝阳区', []);
    expect(result.status, JSON.stringify(result)).toBe('needs_clarification');
    expect(observationCount(urls)).toBe(0);
    const validBeijing = row('朝阳区', { city: '朝阳区', 'ISO3166-2-lvl4': 'CN-BJ' }, true);
    const { result: beside, urls: besideUrls } = await queryRows([validBeijing, conflicted], '北京市朝阳区', []);
    expect(beside.status, JSON.stringify(beside)).toBe('needs_clarification');
    expect(observationCount(besideUrls)).toBe(0);
  });

  it('excludes a same-name row that clearly belongs to another municipality under a parentless query', async () => {
    // 复审裁决 3c（known-different-municipality 探针）：无 parent 查询「北京市朝阳区」时，
    // 行自身锚一致、只明确属于另一直辖市（CN-SH）的同名行按「明确异地」排除——不再按冲突
    // 拖入澄清：有效北京行旁置时唯一采信。
    const beijing = row('朝阳区', { city: '朝阳区', 'ISO3166-2-lvl4': 'CN-BJ' }, true);
    const shanghai = row('朝阳区', { city: '朝阳区', 'ISO3166-2-lvl4': 'CN-SH' });
    const { result, urls } = await queryRows([beijing, shanghai], '北京市朝阳区', []);
    expect(result.status, JSON.stringify(result)).toBe('evidence');
    expect(result.evidenceText).toContain('7.5');
    expect(observationCount(urls)).toBe(1);
    // 单独出现的异地行：无匹配也无未消解歧义 → 仍澄清（不放宽为可采信）
    const { result: alone, urls: aloneUrls } = await queryRows([shanghai], '北京市朝阳区', []);
    expect(alone.status, JSON.stringify(alone)).toBe('needs_clarification');
    expect(observationCount(aloneUrls)).toBe(0);
    // 行自身矛盾（city=北京市 + CN-SH）仍按冲突处理，不得因排除语义被采信或放行
    const selfContradictory = row('朝阳区', { city: '北京市', 'ISO3166-2-lvl4': 'CN-SH' });
    const { result: conflicted, urls: conflictedUrls } = await queryRows([beijing, selfContradictory], '北京市朝阳区', []);
    expect(conflicted.status, JSON.stringify(conflicted)).toBe('needs_clarification');
    expect(observationCount(conflictedUrls)).toBe(0);
  });

  it('keeps the province-contained row matched when only a city qualifier is asked', async () => {
    // 反向核对按容纳关系放宽（与 3a 同族）：只问「长春市朝阳区」（无省限定）时，
    // 行上 state=吉林省 / 代码 CN-JL 容纳长春市 → 唯一采信；明确异地的北京行被排除。
    const changchun = row('朝阳区', { state: '吉林省', city: '长春市', 'ISO3166-2-lvl4': 'CN-JL' }, true);
    const beijing = row('朝阳区', { city: '朝阳区', 'ISO3166-2-lvl4': 'CN-BJ' });
    const { result, urls } = await queryRows([beijing, changchun], '朝阳区', ['长春市']);
    expect(result.status, JSON.stringify(result)).toBe('evidence');
    expect(result.evidenceText).toContain('7.5');
    expect(observationCount(urls)).toBe(1);
  });
});

describe('review round 4: inline attribution conflicts, unknown rows and region aliases', () => {
  // 第四轮复审 r4-geocoder 反例形状（受控行，几何为测试合成）：
  // - 行自身 state/city 跨省矛盾（state=北京市 + city=长春市，有无省级代码一致处理）：
  //   数据不可信 → 澄清，AWC 为零（不得采信 state 侧证据化）；
  // - 同名行里「无法映射省级的未知 state」不得当明确异地排除：与正确长春行并存时须澄清；
  // - 自治区全称/简称（内蒙古 ↔ 内蒙古自治区）按名单归一：任一侧简称都不产生矛盾或漏配。
  const NOW = Date.parse('2026-12-03T08:00:00Z');
  const row = (name: string, address: Record<string, unknown>, lon: string, lat = '40') => ({
    name, category: 'boundary', type: 'administrative', address: { ...address, country_code: 'cn' },
    lat, lon,
    boundingbox: [String(Number(lat) - 0.4), String(Number(lat) + 0.4), String(Number(lon) - 0.2), String(Number(lon) + 0.2)],
    geojson: { type: 'Polygon', coordinates: [[[Number(lon) - 0.2, Number(lat) - 0.4], [Number(lon) + 0.2, Number(lat) - 0.4], [Number(lon) + 0.2, Number(lat) + 0.4], [Number(lon) - 0.2, Number(lat) + 0.4], [Number(lon) - 0.2, Number(lat) - 0.4]]] },
  });
  const station = { icaoId: 'ZBAA', name: 'Fixture', lat: 40, lon: 116.5, temp: 7.5, obsTime: NOW / 1000 - 60 };

  async function queryRows(location: string, parents: string[], geo: unknown[], stations: unknown[] = [station]) {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-weather-r4-'));
    const urls: string[] = [];
    const fakeFetch: typeof fetch = async (input) => {
      const url = new URL(String(input));
      urls.push(url.href);
      if (url.hostname === 'nominatim.openstreetmap.org') return Response.json(geo);
      if (url.hostname === 'aviationweather.gov') return Response.json(stations);
      throw new Error('unexpected fixture request');
    };
    try {
      const weather = createWeatherSource({ cacheFile: join(dir, 'cache.json'), fetchImpl: fakeFetch, now: () => NOW });
      return {
        result: await weather.query(parents.length ? { kind: 'weather', location, parent: parents } : { kind: 'weather', location }, new AbortController().signal),
        awc: urls.filter((url) => url.includes('aviationweather')).length,
      };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  it('does not evidence a row whose state and city anchors cross provinces, with or without the code', async () => {
    // state=北京市 + city=长春市 的行自身矛盾（长春市属吉林省）：无论是否带 CN-BJ 都不能证据化
    const conflicting = { state: '北京市', city: '长春市' };
    const withCode = await queryRows('朝阳区', ['北京市'], [row('朝阳区', { ...conflicting, 'ISO3166-2-lvl4': 'CN-BJ' }, '116.5')]);
    expect(withCode.result.status, withCode.result.limitation).toBe('needs_clarification');
    expect(withCode.awc).toBe(0);
    const withoutCode = await queryRows('朝阳区', ['北京市'], [row('朝阳区', conflicting, '116.5')]);
    expect(withoutCode.result.status, withoutCode.result.limitation).toBe('needs_clarification');
    expect(withoutCode.awc).toBe(0);
    // 直查（无限定栈）：同一矛盾行同样不能证据化
    const direct = await queryRows('北京市朝阳区', [], [row('朝阳区', { ...conflicting, 'ISO3166-2-lvl4': 'CN-BJ' }, '116.5')]);
    expect(direct.result.status, direct.result.limitation).toBe('needs_clarification');
    expect(direct.awc).toBe(0);
  });

  it('clarifies when an unknown-state same-name row sits beside the correct Changchun row', async () => {
    // 正确长春行（吉林省/长春市）旁的未知 state 同名行不得被排除：无法核对 ≠ 明确异地，
    // 整个问题澄清、AWC 为零；对照：单独的正确行仍唯一采信（正例不回退）。
    const good = row('朝阳区', { state: '吉林省', city: '长春市' }, '125.3', '43.85');
    const changchunStation = { icaoId: 'ZYCC', name: 'Changchun Fixture', lat: 43.85, lon: 125.3, temp: 4.2, obsTime: NOW / 1000 - 60 };
    const unknown = row('朝阳区', { state: '未知州名' }, '117.5', '43.85');
    const both = await queryRows('朝阳区', ['长春市'], [good, unknown]);
    expect(both.result.status, both.result.limitation).toBe('needs_clarification');
    expect(both.awc).toBe(0);
    const alone = await queryRows('朝阳区', ['长春市'], [good], [changchunStation]);
    expect(alone.result.status, alone.result.limitation).toBe('evidence');
    expect(alone.awc).toBe(1);
    // 已知异地（明确另一省）维持既有区分：可排除，正确行唯一时仍采信
    const elsewhere = row('朝阳区', { state: '黑龙江省', city: '哈尔滨市' }, '126.6', '43.85');
    const withElsewhere = await queryRows('朝阳区', ['长春市'], [good, elsewhere], [changchunStation]);
    expect(withElsewhere.result.status, withElsewhere.result.limitation).toBe('evidence');
  });

  it('normalizes autonomous-region full and short names on both query and data sides', async () => {
    // 内蒙古（简称）× 内蒙古自治区（全称）双向归一 + CN-NM 代码一致：都按同一省级锚采信
    const fullQuery = await queryRows('昆都仑区', ['内蒙古自治区', '包头市'], [row('昆都仑区', { state: '内蒙古自治区', city: '包头市', 'ISO3166-2-lvl4': 'CN-NM' }, '116.5')]);
    expect(fullQuery.result.status, fullQuery.result.limitation).toBe('evidence');
    expect(fullQuery.awc).toBe(1);
    const shortQuery = await queryRows('昆都仑区', ['内蒙古', '包头市'], [row('昆都仑区', { state: '内蒙古自治区', city: '包头市', 'ISO3166-2-lvl4': 'CN-NM' }, '116.5')]);
    expect(shortQuery.result.status, shortQuery.result.limitation).toBe('evidence');
    expect(shortQuery.awc).toBe(1);
    const shortData = await queryRows('昆都仑区', ['内蒙古自治区', '包头市'], [row('昆都仑区', { state: '内蒙古', city: '包头市', 'ISO3166-2-lvl4': 'CN-NM' }, '116.5')]);
    expect(shortData.result.status, shortData.result.limitation).toBe('evidence');
    expect(shortData.awc).toBe(1);
    // 跨省代码矛盾（city=北京市 行带 CN-JL）维持行自身矛盾：澄清
    const crossProvince = await queryRows('朝阳区', ['北京市'], [row('朝阳区', { city: '北京市', 'ISO3166-2-lvl4': 'CN-JL' }, '116.5')]);
    expect(crossProvince.result.status).toBe('needs_clarification');
    expect(crossProvince.awc).toBe(0);
  });
});

// ── 第五轮复审修正（P2-4 地理编码）：行名自身归属矛盾、盟旗行归属、无后缀叶名的限定核对 ──

describe('review round 5: row-name attribution conflicts, league/banner rows and unsuffixed leaf qualifiers', () => {
  const NOW = Date.parse('2026-12-03T09:00:00Z');
  const row = (name: string, address: Record<string, unknown>, lon: string, lat = '40') => ({
    name, category: 'boundary', type: 'administrative', address: { ...address, country_code: 'cn' },
    lat, lon,
    boundingbox: [String(Number(lat) - 0.4), String(Number(lat) + 0.4), String(Number(lon) - 0.2), String(Number(lon) + 0.2)],
    geojson: { type: 'Polygon', coordinates: [[[Number(lon) - 0.2, Number(lat) - 0.4], [Number(lon) + 0.2, Number(lat) - 0.4], [Number(lon) + 0.2, Number(lat) + 0.4], [Number(lon) - 0.2, Number(lat) + 0.4], [Number(lon) - 0.2, Number(lat) - 0.4]]] },
  });
  const station = { icaoId: 'ZBAA', name: 'Fixture', lat: 40, lon: 116.5, temp: 7.5, obsTime: NOW / 1000 - 60 };

  async function queryRows(location: string, parents: string[], geo: unknown[], stations: unknown[] = [station]) {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-weather-r5-geo-'));
    const urls: string[] = [];
    const fakeFetch: typeof fetch = async (input) => {
      const url = new URL(String(input));
      urls.push(url.href);
      if (url.hostname === 'nominatim.openstreetmap.org') return Response.json(geo);
      if (url.hostname === 'aviationweather.gov') return Response.json(stations);
      throw new Error('unexpected fixture request');
    };
    try {
      const weather = createWeatherSource({ cacheFile: join(dir, 'cache.json'), fetchImpl: fakeFetch, now: () => NOW });
      return {
        result: await weather.query(parents.length ? { kind: 'weather', location, parent: parents } : { kind: 'weather', location }, new AbortController().signal),
        awc: urls.filter((url) => url.includes('aviationweather')).length,
      };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  it('does not evidence a row whose own name belongs to another province than its anchors', async () => {
    // r5 反例（self-named prefecture）：行本名是已知地级（长春市属吉林省），锚却说
    // state=北京市 / CN-BJ——自指 city 豁免不再掩盖行名与省锚的矛盾：不能产 evidence。
    const conflicting = { state: '北京市', city: '长春市', 'ISO3166-2-lvl4': 'CN-BJ' };
    const withCode = await queryRows('长春市', [], [row('长春市', conflicting, '116.5')]);
    expect(withCode.result.status, withCode.result.limitation).toBe('needs_clarification');
    expect(withCode.awc).toBe(0);
    const withoutCode = await queryRows('长春市', [], [row('长春市', { state: '北京市', city: '长春市' }, '116.5')]);
    expect(withoutCode.result.status, withoutCode.result.limitation).toBe('needs_clarification');
    expect(withoutCode.awc).toBe(0);
    // 对照（不回退）：锚一致的真实长春行（state=吉林省、CN-JL、city 自指）照常采信
    const consistent = await queryRows('长春市', [], [row('长春市', { state: '吉林省', city: '长春市', 'ISO3166-2-lvl4': 'CN-JL' }, '125.3', '43.8')],
      [{ icaoId: 'ZYCC', name: 'Changchun Fixture', lat: 43.8, lon: 125.3, temp: 4.2, obsTime: NOW / 1000 - 60 }]);
    expect(consistent.result.status, consistent.result.limitation).toBe('evidence');
    expect(consistent.awc).toBe(1);
  });

  it('resolves a league/banner row through the league qualifier from the decomposed mention', async () => {
    // 正蓝旗的 state 和 city 应分别匹配内蒙古自治区和锡林郭勒盟。
    const banner = await queryRows('正蓝旗', ['内蒙古自治区', '锡林郭勒盟'],
      [row('正蓝旗', { state: '内蒙古自治区', city: '锡林郭勒盟', 'ISO3166-2-lvl4': 'CN-NM' }, '116.5')],
      [{ icaoId: 'ZBLQ', name: 'Luan Fixture', lat: 40.1, lon: 116.6, temp: 5, obsTime: NOW / 1000 - 100 }]);
    expect(banner.result.status, banner.result.limitation).toBe('evidence');
    expect(banner.awc).toBe(1);
    // 盟级限定核对不了的行（city 是另一已知地级）不因省级锚容纳而放行：未知 → 澄清
    const otherCity = await queryRows('正蓝旗', ['内蒙古自治区', '锡林郭勒盟'],
      [row('正蓝旗', { state: '内蒙古自治区', city: '包头市', 'ISO3166-2-lvl4': 'CN-NM' }, '116.5')]);
    expect(otherCity.result.status, otherCity.result.limitation).toBe('needs_clarification');
    expect(otherCity.awc).toBe(0);
  });

  it('attributes an unsuffixed leaf to the province qualifier from the original text', async () => {
    // r5 反例（unsuffixed）：授权层拆解后的请求是 无后缀叶名 + 原文省限定——
    // 「辽宁省朝阳」查 朝阳：辽宁省的朝阳市行采信，北京市朝阳区行按省级代码明确排除。
    const geo = [
      row('朝阳市', { state: '辽宁省', city: '朝阳市', 'ISO3166-2-lvl4': 'CN-LN' }, '120.45', '41.57'),
      row('朝阳区', { city: '朝阳区', 'ISO3166-2-lvl4': 'CN-BJ' }, '116.5'),
    ];
    const attributed = await queryRows('朝阳', ['辽宁省'], geo,
      [{ icaoId: 'ZYID', name: 'Chaoyang Fixture', lat: 41.57, lon: 120.45, temp: -3, obsTime: NOW / 1000 - 100 }]);
    expect(attributed.result.status, attributed.result.limitation).toBe('evidence');
    expect(attributed.result.evidenceText).toContain('-3');
    expect(attributed.awc).toBe(1);
    // 无省限定时同名歧义维持澄清（geo 唯一性裁决，不因短叶规则放宽）
    const ambiguous = await queryRows('朝阳', [], geo,
      [{ icaoId: 'ZYID', name: 'Chaoyang Fixture', lat: 41.57, lon: 120.45, temp: -3, obsTime: NOW / 1000 - 100 }]);
    expect(ambiguous.result.status, ambiguous.result.limitation).toBe('needs_clarification');
    expect(ambiguous.awc).toBe(0);
  });
});
