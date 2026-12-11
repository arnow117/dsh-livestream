import { afterEach, expect, it, vi } from 'vitest';
import { BiliVideos } from '../src/body/biliVideo';
import { fetchBiliTarget } from '../src/shared/biliTarget';

afterEach(() => vi.restoreAllMocks());

it('stops a retired initialization and permits an independent new caller to retry', async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const paths: string[] = [];
  let first = true;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const path = new URL(String(input)).pathname;
    paths.push(path);
    if (path.endsWith('/spi')) {
      if (first) { first = false; await held; }
      return Response.json({ data: { b_3: 'fixture' } });
    }
    if (path.endsWith('/nav')) return Response.json({ data: { wbi_img: { img_url: 'https://i.hdslb.com/a.png', sub_url: 'https://i.hdslb.com/b.png' } } });
    return Response.json({ code: 0, data: { result: [] } });
  });
  const videos = new BiliVideos(async () => '');
  let valid = true;
  const controller = new AbortController();
  const old = videos.search('old', {}, { signal: controller.signal, assertCurrent: () => { if (!valid) throw new Error('retired'); } });
  await vi.waitFor(() => expect(paths).toEqual(['/x/frontend/finger/spi']));
  valid = false;
  controller.abort();
  const next = videos.search('new', {}, { signal: new AbortController().signal, assertCurrent: () => {} });
  expect(await next).toEqual({ hits: [] });
  release();
  expect(await old).toBeNull();
  expect(paths.filter((path) => path.endsWith('/spi'))).toHaveLength(2);
  expect(paths.filter((path) => path.endsWith('/nav'))).toHaveLength(1);
  expect(paths.filter((path) => path.endsWith('/type'))).toHaveLength(1);
});

it('extracts a canonical video redirect without fetching the video page', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 302, headers: { location: 'https://www.bilibili.com/video/BV1rP411P7S6?p=2' } }));
  expect(await new BiliVideos(async () => '').resolve('https://b23.tv/abc')).toEqual({ bvid: 'BV1rP411P7S6', part: 2 });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('does not follow a redirect after its caller becomes invalid', async () => {
  let valid = true;
  const signal = new AbortController().signal;
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
    expect(init?.signal).toBeDefined();
    valid = false;
    return new Response(null, { status: 302, headers: { location: '/next' } });
  });
  await expect(fetchBiliTarget('https://api.bilibili.com/start', {}, undefined, { scope: { signal, assertCurrent: () => { if (!valid) throw new Error('retired'); } } })).rejects.toThrow('retired');
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('reuses a completed session for later callers', async () => {
  const paths: string[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const path = new URL(String(input)).pathname;
    paths.push(path);
    if (path.endsWith('/spi')) return Response.json({ data: { b_3: 'fixture' } });
    if (path.endsWith('/nav')) return Response.json({ data: { wbi_img: { img_url: 'https://i.hdslb.com/a.png', sub_url: 'https://i.hdslb.com/b.png' } } });
    return Response.json({ code: 0, data: { result: [] } });
  });
  const videos = new BiliVideos(async () => '');
  const scope = () => ({ signal: new AbortController().signal, assertCurrent: () => {} });
  expect(await videos.search('first', {}, scope())).toEqual({ hits: [] });
  expect(await videos.search('second', {}, scope())).toEqual({ hits: [] });
  expect(paths.filter((path) => path.endsWith('/spi'))).toHaveLength(1);
  expect(paths.filter((path) => path.endsWith('/nav'))).toHaveLength(1);
});
