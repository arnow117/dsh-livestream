import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { StageServer } from '../src/body/server';
import { Stage } from '../src/body/stage';
import { StageDesignStore } from '../src/dsh/stageDesign';
import type { Packs } from '../src/body/packs';
import { defaultStageDesign, type StageDesignForm } from '../src/shared/stageDesign';

/** 1×1 PNG 和最小 WebM 头 */
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0, 0x90, 0x77, 0x53, 0xde]);
const WEBM = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x97, 0x42, 0x86, 0x81, 0x01, 0x42, 0xf7, 0x81, 0x01, 0x42, 0xf2, 0x81, 0x04, 0x42, 0xf3, 0x81, 0x08, 0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d, 0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, ...Array(48).fill(0)]);

let root = '';
let server: StageServer;
let token = '';
let idleId = '';
let missingId = 'f'.repeat(32);

beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'stage-assets-')));
  const store = new StageDesignStore(root);
  const form: StageDesignForm & { expectedRevision: number } = {
    expectedRevision: 0, look: 'pack',
    brand: { roomTitle: '', displayName: '', waitingTitle: '', callout: '' },
    slots: { background: 'keep', waitingCover: 'keep', idle: { name: 'idle' }, speaking: 'keep' },
    layout: defaultStageDesign().layout,
  };
  const saved = store.save(form, new Map([['idle', WEBM]]));
  idleId = saved.assets.idle!.id;
  // 一个提交过但已撤下的 ID（等待封面保存后清空，制造「未知/撤下」反例）
  const withCover = store.save({
    ...form, expectedRevision: 1, slots: { background: 'keep', waitingCover: { name: 'cover' }, idle: 'keep', speaking: 'keep' },
  }, new Map([['cover', PNG]]));
  const coverId = withCover.assets.waitingCover!.id;
  const cleared = store.save({
    ...form, expectedRevision: 2, slots: { background: 'keep', waitingCover: 'clear', idle: 'keep', speaking: 'keep' },
  }, new Map());
  void cleared;
  missingId = coverId;
  const stage = new Stage();
  server = new StageServer({
    port: 0,
    token: 'design-token',
    packageDir: process.cwd(),
    packs: {} as Packs,
    stage,
    current: () => ({ character: '', template: '' }),
    design: () => store.view(),
    designAsset: { resolve: (id) => store.assetFile(id) },
  });
  await server.start();
  token = new URL(server.url).searchParams.get('token') ?? '';
}, 60_000);

afterAll(() => {
  server.stop();
  rmSync(root, { recursive: true, force: true });
});

const assetUrl = (id: string, withToken = true): string =>
  `http://127.0.0.1:${new URL(server.url).port}/stage-design-assets/${id}${withToken ? `?token=${encodeURIComponent(token)}` : ''}`;

describe('舞台素材读取边界', () => {
  it('清单内 ID + 舞台 token：固定 MIME、nosniff、支持有界 Range', async () => {
    const full = await fetch(assetUrl(idleId));
    expect(full.status).toBe(200);
    expect(full.headers.get('content-type')).toBe('video/webm');
    expect(full.headers.get('x-content-type-options')).toBe('nosniff');
    expect(full.headers.get('accept-ranges')).toBe('bytes');
    const bytes = new Uint8Array(await full.arrayBuffer());
    expect(bytes[0]).toBe(0x1a);
    const range = await fetch(assetUrl(idleId), { headers: { range: 'bytes=2-9' } });
    expect(range.status).toBe(206);
    expect(range.headers.get('content-range')).toBe(`bytes 2-9/${(await fetch(assetUrl(idleId))).headers.get('content-length')?.replace(/^.*$/, '') || bytes.byteLength}`);
    const slice = new Uint8Array(await range.arrayBuffer());
    expect(slice.byteLength).toBe(8);
    expect(slice[0]).toBe(WEBM[2]);
  });

  it('没有或错误的舞台 token 一律拒绝（401）', async () => {
    expect((await fetch(assetUrl(idleId, false))).status).toBe(401);
    expect((await fetch(assetUrl(idleId) + 'x')).status).toBe(401);
  });

  it('未知或撤下的 ID 404；非 GET 405；目录路径 404', async () => {
    expect((await fetch(assetUrl(missingId))).status).toBe(404);
    expect((await fetch(assetUrl('0'.repeat(32)))).status).toBe(404);
    expect((await fetch(assetUrl(idleId), { method: 'POST' })).status).toBe(405);
    const base = `http://127.0.0.1:${new URL(server.url).port}`;
    expect((await fetch(`${base}/stage-design-assets/?token=${token}`)).status).toBe(404);
    expect((await fetch(`${base}/stage-design-assets/../settings.json?token=${token}`)).status).toBe(404);
  });

  it('非法 Range 返回 416', async () => {
    const response = await fetch(assetUrl(idleId), { headers: { range: 'bytes=999999-' } });
    expect(response.status).toBe(416);
  });
});
