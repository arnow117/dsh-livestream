import { afterEach, describe, expect, it, vi } from 'vitest';
import { get } from 'node:http';
import { StageServer } from '../src/body/server';
import { Stage } from '../src/body/stage';
import { BiliVideos } from '../src/body/biliVideo';
import { biliApiHost, biliCdnTarget, fetchBiliTarget, trustedBiliTarget } from '../src/shared/biliTarget';

afterEach(() => vi.restoreAllMocks());
describe('Bilibili URL and initial signing failures', () => {
  it('rejects untrusted URLs, credentials, ports and lookalike domains', () => {
    for (const url of ['http://b23.tv/abc', 'https://b23.tv.evil.test/abc', 'https://user@b23.tv/abc', 'https://b23.tv:444/abc', 'https://127.0.0.1/x', 'https://evil.test/BV1rP411P7S6']) expect(trustedBiliTarget(url)).toBe(false);
    for (const url of ['https://b23.tv/abc', 'https://www.bilibili.com/video/BV1rP411P7S6', 'https://a.bilivideo.com/a', 'https://a.bilivideo.cn/a', 'https://a.hdslb.com/a']) expect(trustedBiliTarget(url)).toBe(true);
  });
  it('checks every redirect before fetching it', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 302, headers: { location: 'https://evil.test/BV1rP411P7S6' } }));
    await expect(fetchBiliTarget('https://b23.tv/abc', {})).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][1]?.redirect).toBe('manual');
  });
  it('checks the stage proxy target and each redirect without contacting an untrusted host', async () => {
    let source = 'http://127.0.0.1:1/private';
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:1/private' } }));
    const server = new StageServer({ port: 0, token: 'test', packageDir: process.cwd(), packs: {} as any, stage: new Stage(), current: () => ({ character: '', template: '' }), media: { source: () => source, report: () => {} } });
    const request = () => new Promise<number>((resolve, reject) => get(new URL('/video?token=test&id=1', server.url), (res) => { res.resume(); res.on('end', () => resolve(res.statusCode!)); }).on('error', reject));
    try {
      await server.start();
      expect(await request()).toBe(502);
      expect(fetch).not.toHaveBeenCalled();
      source = 'https://a.bilivideo.com/clip';
      expect(await request()).toBe(502);
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally { server.stop(); }
  });
  it('follows trusted relative redirects with a bounded hop count', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: '/next' } })).mockResolvedValueOnce(new Response('ok'));
    const result = await fetchBiliTarget('https://a.bilivideo.com/old', {});
    expect(result.url).toBe('https://a.bilivideo.com/next');
    expect(result.response.ok).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(2);
    fetch.mockReset().mockResolvedValue(new Response(null, { status: 302, headers: { location: '/loop' } }));
    await expect(fetchBiliTarget('https://a.bilivideo.com/old', {})).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(6);
  });
  it.each([
    'https://evil.test/video/BV1rP411P7S6',
    'http://www.bilibili.com/video/av123456?p=2',
  ])('rejects the untrusted short-link destination %s', async (location) => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 302, headers: { location } }));
    expect(await new BiliVideos(async () => '').resolve('https://b23.tv/abc')).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it.each([
    ['av123456', { aid: 123456, part: 2 }],
    ['BV1rP411P7S6', { bvid: 'BV1rP411P7S6', part: 2 }],
  ])('resolves a canonical %s redirect without loading the video page', async (id, expected) => {
    const shortLink = 'https://b23.tv/abc';
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (input === shortLink) return new Response(null, { status: 302, headers: { location: `https://www.bilibili.com/video/${id}?p=2` } });
      throw new Error('Video page unavailable');
    });
    expect(await new BiliVideos(async () => '').resolve(shortLink)).toEqual(expected);
    expect(fetch.mock.calls.map(([url, init]) => [url, init?.redirect])).toEqual([[shortLink, 'manual']]);
  });
  it('preserves authenticated playback with trusted HTTPS media', async () => {
    const requests: Array<{ url: URL; cookie: string; range: string }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const headers = new Headers(init?.headers);
      requests.push({ url, cookie: headers.get('cookie') ?? '', range: headers.get('range') ?? '' });
      if (url.pathname.endsWith('/spi')) return Response.json({ code: 0, data: { b_3: 'anonymous-id' } });
      if (url.pathname.endsWith('/nav')) return Response.json({ code: 0, data: { isLogin: true, mid: 1, wbi_img: { img_url: 'https://i.hdslb.com/aaaa.png', sub_url: 'https://i.hdslb.com/bbbb.png' } } });
      if (url.pathname.endsWith('/playurl')) return Response.json({ code: 0, data: { durl: [{ url: 'https://cdn.bilivideo.com/clip' }] } });
      return new Response('ab', { status: 206 });
    });
    const videos = new BiliVideos(async () => 'SESSDATA=fixture');
    expect(await videos.playUrl('BV1rP411P7S6', 1)).toBe('https://cdn.bilivideo.com/clip');
    expect(requests.find((request) => request.url.pathname.endsWith('/playurl'))?.cookie).toContain('SESSDATA=fixture');
    expect(requests.at(-1)).toMatchObject({ cookie: '', range: 'bytes=0-1' });
  });
  it('returns unavailable and retries after an initial signing failure', async () => {
    let fail = true;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith('/spi')) return Response.json({ code: 0, data: { b_3: 'anon' } });
      if (path.endsWith('/nav')) return Response.json(fail ? { code: -1 } : { code: -101, data: { wbi_img: { img_url: 'https://i.hdslb.com/aaaa.png', sub_url: 'https://i.hdslb.com/bbbb.png' } } });
      if (path.endsWith('/type')) return Response.json({ code: 0, data: { result: [] } });
      return Response.json({ code: 0, data: { durl: [] } });
    });
    const videos = new BiliVideos(async () => '');
    expect(await videos.search('cat')).toBeNull();
    expect(await videos.playUrl('BV1rP411P7S6', 1)).toBeNull();
    fail = false;
    expect(await videos.search('cat')).toEqual({ hits: [] });
  });
  it('reuses each concurrent search signing session while another initialization is pending', async () => {
    let releaseFirstNav!: () => void;
    let releaseSecondSpi!: () => void;
    const firstNav = new Promise<void>((resolve) => { releaseFirstNav = resolve; });
    const secondSpi = new Promise<void>((resolve) => { releaseSecondSpi = resolve; });
    let spiCalls = 0;
    const navCookies: Array<string | null> = [];
    const searches: Array<{ keyword: string | null; cookie: string | null }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const cookie = new Headers(init?.headers).get('cookie');
      if (url.pathname.endsWith('/spi')) {
        spiCalls += 1;
        const call = spiCalls;
        if (call === 2) await secondSpi;
        if (call > 2) return new Response(null, { status: 503 });
        return Response.json({ data: { b_3: `session-${call}` } });
      }
      if (url.pathname.endsWith('/nav')) {
        navCookies.push(cookie);
        if (cookie === 'buvid3=session-1') await firstNav;
        return Response.json({ code: -101, data: { wbi_img: { img_url: 'https://i.hdslb.com/aaaa.png', sub_url: 'https://i.hdslb.com/bbbb.png' } } });
      }
      if (url.pathname.endsWith('/type') && url.searchParams.has('w_rid')) {
        const keyword = url.searchParams.get('keyword');
        searches.push({ keyword, cookie });
        return Response.json({ code: 0, data: { result: [{ bvid: 'BV1rP411P7S6', title: keyword }] } });
      }
      throw new Error(`Unexpected request: ${url.pathname}`);
    });
    const scope = () => ({ signal: new AbortController().signal, assertCurrent() {} });
    const videos = new BiliVideos(async () => '');
    const first = videos.search('first', {}, scope());
    let second: ReturnType<BiliVideos['search']> | undefined;
    try {
      await vi.waitFor(() => expect(navCookies).toEqual(['buvid3=session-1']));
      second = videos.search('second', {}, scope());
      await vi.waitFor(() => expect(spiCalls).toBe(2));
      releaseFirstNav();
      expect(await first).toMatchObject({ hits: [{ title: 'first' }] });
      expect(spiCalls).toBe(2);
      expect(searches).toEqual([{ keyword: 'first', cookie: 'buvid3=session-1' }]);
      releaseSecondSpi();
      expect(await second).toMatchObject({ hits: [{ title: 'second' }] });
      expect(searches.at(-1)).toEqual({ keyword: 'second', cookie: 'buvid3=session-2' });
      expect(spiCalls).toBe(2);
    } finally {
      releaseFirstNav();
      releaseSecondSpi();
      await Promise.all([first, second]);
    }
  });
});

describe('anonymous video request policy', () => {
  it('keeps API and CDN redirects in their respective target classes', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 302, headers: { location: 'https://cdn.bilivideo.com/next' } }));
    await expect(fetchBiliTarget('https://api.bilibili.com/start', {}, biliApiHost('api.bilibili.com'))).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(1);
    fetch.mockClear().mockResolvedValue(new Response(null, { status: 302, headers: { location: 'https://api.bilibili.com/next' } }));
    await expect(fetchBiliTarget('https://cdn.bilivideo.com/start', {}, biliCdnTarget)).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('preserves API request headers across permitted redirects and returns unavailable on rejected redirects', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/spi')) return Response.json({ data: { b_3: 'anon' } });
      if (url.pathname.endsWith('/nav')) return Response.json({ data: { wbi_img: { img_url: 'https://i.hdslb.com/aaaa.png', sub_url: 'https://i.hdslb.com/bbbb.png' } } });
      if (url.pathname.endsWith('/type')) return new Response(null, { status: 302, headers: { location: '/search-next' } });
      if (url.pathname === '/search-next') {
        expect(new Headers(init?.headers).get('cookie')).toContain('buvid3=anon');
        return new Response(null, { status: 302, headers: { location: 'https://cdn.bilivideo.com/not-api' } });
      }
      throw new Error('unexpected request');
    });
    expect(await new BiliVideos(async () => '').search('cat')).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(fetch.mock.calls.every(([, init]) => init?.redirect === 'manual')).toBe(true);
  });
  it('checks initialization, signed search, metadata and playback requests without implicit redirects', async () => {
    const requests: Array<{ url: URL; redirect: RequestRedirect | undefined }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      requests.push({ url, redirect: init?.redirect });
      if (url.pathname.endsWith('/spi')) return Response.json({ code: 0, data: { b_3: 'anon' } });
      if (url.pathname.endsWith('/nav')) return Response.json({ code: -101, data: { wbi_img: { img_url: 'https://i.hdslb.com/aaaa.png', sub_url: 'https://i.hdslb.com/bbbb.png' } } });
      if (url.pathname.endsWith('/type')) return Response.json({ code: 0, data: { result: [] } });
      if (url.pathname.endsWith('/view')) return Response.json({ code: 0, data: { bvid: 'BV1rP411P7S6', pages: [{ cid: 1, page: 1 }] } });
      if (url.pathname.endsWith('/tags')) return Response.json({ code: 0, data: [] });
      if (url.pathname.endsWith('/playurl')) return Response.json({ code: 0, data: { durl: [{ url: 'https://cdn.bilivideo.com/clip' }] } });
      return new Response('ab', { status: 206 });
    });
    const videos = new BiliVideos(async () => '');
    expect(await videos.search('cat')).toEqual({ hits: [] });
    expect((await videos.info({ bvid: 'BV1rP411P7S6' }))?.bvid).toBe('BV1rP411P7S6');
    expect(await videos.playUrl('BV1rP411P7S6', 1)).toBe('https://cdn.bilivideo.com/clip');
    expect(requests.map(({ url }) => url.pathname)).toEqual(expect.arrayContaining(['/x/frontend/finger/spi', '/x/web-interface/nav', '/x/web-interface/wbi/search/type', '/x/web-interface/view', '/x/tag/archive/tags', '/x/player/wbi/playurl', '/clip']));
    expect(requests.filter(({ url, redirect }) => url.protocol !== 'https:' || redirect !== 'manual' || (url.pathname === '/clip' ? url.hostname !== 'cdn.bilivideo.com' : url.hostname !== 'api.bilibili.com'))).toEqual([]);
  });
});
