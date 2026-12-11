import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// fs 故障注入（仅本文件生效）：目录 fsync EIO、清单文件 fsync EIO、清单首次读取返回过期内容。
// 全部走 passthrough，未命中注入条件时是真实文件系统。
const mockFault = vi.hoisted(() => ({
  dirEio: false,
  fileThrowOnCount: -1,
  fileCount: 0,
  manifestStaleFirst: null as null | { v1: Buffer; v2: Buffer },
  manifestReads: 0,
}));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const wrapped = { ...actual } as typeof actual;
  wrapped.fsyncSync = ((fd: number) => {
    const st = actual.fstatSync(fd);
    if (mockFault.dirEio && !st.isFile()) throw Object.assign(new Error('inject EIO on dir fsync'), { code: 'EIO' });
    if (mockFault.fileThrowOnCount >= 0 && st.isFile()) {
      mockFault.fileCount += 1;
      if (mockFault.fileCount === mockFault.fileThrowOnCount) throw Object.assign(new Error('inject EIO on manifest fsync'), { code: 'EIO' });
    }
    return actual.fsyncSync(fd);
  }) as typeof actual.fsyncSync;
  wrapped.readFileSync = ((...args: unknown[]) => {
    if (mockFault.manifestStaleFirst && typeof args[0] === 'number') {
      mockFault.manifestReads += 1;
      return mockFault.manifestReads === 1 ? mockFault.manifestStaleFirst.v1 : mockFault.manifestStaleFirst.v2;
    }
    return actual.readFileSync(args[0] as Parameters<typeof actual.readFileSync>[0], args[1] as Parameters<typeof actual.readFileSync>[1]);
  }) as typeof actual.readFileSync;
  return wrapped;
});
import { mkdtempSync, readFileSync, existsSync, readdirSync, rmSync, writeFileSync, mkdirSync, symlinkSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  StageDesignConflict, StageDesignUnavailable, StageDesignStore,
  detectAssetType, parseStageDesignUpload,
} from '../src/dsh/stageDesign';
import { defaultStageDesign, parseStageDesignForm, type StageDesignForm } from '../src/shared/stageDesign';

// 最小合法字节样本：真实签名头 + 填充
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0, 0x90, 0x77, 0x53, 0xde]);
const WEBP = new Uint8Array([...Buffer.from('RIFF\x24\x00\x00\x00WEBPVP8 '), ...Array(16).fill(0)]);
const WEBM = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x97, 0x42, 0x86, 0x81, 0x01, 0x42, 0xf7, 0x81, 0x01, 0x42, 0xf2, 0x81, 0x04, 0x42, 0xf3, 0x81, 0x08, 0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d, 0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, ...Array(48).fill(0)]);
const MP4 = new Uint8Array([0, 0, 0, 16, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0, 0, 0, 0, 24, 0x6d, 0x64, 0x61, 0x74, ...Array(16).fill(0)]);
const NOT_ASSET = new Uint8Array(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'));

let root = '';
let store: StageDesignStore;

const baseForm = (): StageDesignForm & { expectedRevision: number } => ({
  expectedRevision: 0,
  look: 'plain',
  brand: { roomTitle: '小鱼的房间', displayName: '小鱼', waitingTitle: '', callout: '' },
  slots: { background: 'keep', waitingCover: 'clear', idle: 'keep', speaking: 'keep' },
  layout: { main: { x: 0, y: 0, w: 1, h: 1 }, pc: { x: 0.72, y: 0.62, w: 0.26, h: 0.26 }, pcEnabled: true },
});

beforeEach(() => {
  // macOS 的 tmpdir 本身是符号链接：取真实路径，目录安全检查才与 resolve 一致
  root = realpathSync(mkdtempSync(join(tmpdir(), 'stage-design-store-')));
  store = new StageDesignStore(root);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('舞台设计存储', () => {
  it('新安装读默认设计，保存一次提交并递增 revision', () => {
    expect(store.view()).toEqual(defaultStageDesign());
    expect(store.failure()).toBeNull();
    const form = { ...baseForm(), slots: { ...baseForm().slots, idle: { name: 'file-idle' } } };
    const saved = store.save(form, new Map([['file-idle', WEBM]]));
    expect(saved.revision).toBe(1);
    expect(saved.look).toBe('plain');
    expect(saved.assets.idle?.type).toBe('video/webm');
    // 重开读回保存值
    const reopened = new StageDesignStore(root);
    expect(reopened.view().revision).toBe(1);
    expect(reopened.view().brand.displayName).toBe('小鱼');
    expect(reopened.view().assets.idle?.type).toBe('video/webm');
  });

  it('独立挂件位置保存后重开仍保留', () => {
    const form = baseForm();
    form.layout.widgets = { board: { rect: { x: 0.2, y: 0.1, w: 0.3, h: 0.4 }, base: { x: 0, y: 0, w: 0.2, h: 0.3 } } };
    const saved = store.save(form, new Map());
    expect(new StageDesignStore(root).view().layout).toEqual(saved.layout);
  });

  it('过期 revision 返回冲突，已发布快照不动', () => {
    store.save(baseForm(), new Map());
    const stale = { ...baseForm(), expectedRevision: 0 };
    expect(() => store.save(stale, new Map())).toThrow(StageDesignConflict);
    expect(store.view().revision).toBe(1);
    expect(new StageDesignStore(root).view().revision).toBe(1);
  });

  it('非法签名和空文件拒绝入库；背景槽拒绝视频', () => {
    const bad = { ...baseForm(), slots: { ...baseForm().slots, idle: { name: 'file-idle' } } };
    expect(() => store.save(bad, new Map([['file-idle', NOT_ASSET]]))).toThrow(/不是受支持的/);
    expect(() => store.save(bad, new Map())).toThrow(/缺失或为空/);
    expect(store.view().revision).toBe(0);
    const videoBg = { ...baseForm(), slots: { ...baseForm().slots, background: { name: 'file-bg' } } };
    expect(() => store.save(videoBg, new Map([['file-bg', MP4]]))).toThrow(/只接受图片/);
    // 提交前失败不残留资产文件
    expect(existsSync(join(root, 'stage-design-assets')) ? readdirSync(join(root, 'stage-design-assets')) : []).toEqual([]);
  });

  it('脚本或网页伪装成图片也被签名头拒绝', () => {
    const html = new Uint8Array(Buffer.from('<!doctype html><script>alert(1)</script>'));
    const form = { ...baseForm(), slots: { ...baseForm().slots, waitingCover: { name: 'file-cover' } } };
    expect(() => store.save(form, new Map([['file-cover', html]]))).toThrow(/不是受支持的/);
    expect(detectAssetType(NOT_ASSET)).toBeNull();
    expect(detectAssetType(PNG)).toBe('image/png');
    expect(detectAssetType(WEBP)).toBe('image/webp');
  });

  it('中途写入失败保留旧快照并可继续保存（模拟：锁被占）', () => {
    const first = store.save(baseForm(), new Map([['file-idle', PNG]]));
    expect(first.revision).toBe(1);
    mkdirSync(join(root, 'stage-design-assets'), { recursive: true });
    // 另一个独占者拿着锁：本次保存失败，已发布快照保持
    writeFileSync(join(root, '.stage-design-v1.lock'), '', { flag: 'wx' });
    expect(() => store.save({ ...baseForm(), expectedRevision: 1 }, new Map([['file-idle', PNG]]))).toThrow(StageDesignUnavailable);
    rmSync(join(root, '.stage-design-v1.lock'));
    const reopened = new StageDesignStore(root);
    expect(reopened.view().revision).toBe(1);
    const again = reopened.save({ ...baseForm(), expectedRevision: 1, slots: { ...baseForm().slots, idle: { name: 'file-idle' } } }, new Map([['file-idle', WEBM]]));
    expect(again.revision).toBe(2);
    expect(again.assets.idle?.type).toBe('video/webm');
  });

  it('损坏或未知版本的清单：按默认设计显示、拒绝写入、原文件保留', () => {
    const file = join(root, 'stage-design-v1.json');
    writeFileSync(file, '{ 损坏', { mode: 0o600 });
    const broken = new StageDesignStore(root);
    expect(broken.view()).toEqual(defaultStageDesign());
    expect(broken.failure()).toContain('损坏');
    expect(() => broken.save(baseForm(), new Map())).toThrow(StageDesignUnavailable);
    expect(readFileSync(file, 'utf8')).toBe('{ 损坏');
    writeFileSync(file, JSON.stringify({ ...defaultStageDesign(), version: 2 }), { mode: 0o600 });
    const unknown = new StageDesignStore(root);
    expect(unknown.failure()).toContain('不受支持');
  });

  it('提交后清理无引用旧资产；启动收拢上次残留', () => {
    const first = store.save({ ...baseForm(), slots: { ...baseForm().slots, idle: { name: 'f' } } }, new Map([['f', PNG]]));
    const oldId = first.assets.idle!.id;
    const second = store.save({ ...baseForm(), expectedRevision: 1, slots: { ...baseForm().slots, idle: { name: 'f' } } }, new Map([['f', WEBM]]));
    expect(existsSync(join(root, 'stage-design-assets', oldId))).toBe(false);
    const newId = second.assets.idle!.id;
    expect(existsSync(join(root, 'stage-design-assets', newId))).toBe(true);
    // 残留文件在下次实例启动时收拢
    writeFileSync(join(root, 'stage-design-assets', 'f'.repeat(32)), 'junk', { flag: 'wx' });
    new StageDesignStore(root);
    expect(existsSync(join(root, 'stage-design-assets', 'f'.repeat(32)))).toBe(false);
    expect(existsSync(join(root, 'stage-design-assets', newId))).toBe(true);
  });

  it('清单被换成符号链接或权限过宽时按不可安全读取处理', () => {
    store.save(baseForm(), new Map());
    rmSync(join(root, 'stage-design-v1.json'));
    symlinkSync('/etc/hostname', join(root, 'stage-design-v1.json'));
    const linked = new StageDesignStore(root);
    expect(linked.failure()).toContain('不可');
  });

  it('媒体类型按真实签名判定', () => {
    expect(detectAssetType(MP4)).toBe('video/mp4');
    expect(detectAssetType(new Uint8Array([1, 2, 3]))).toBeNull();
  });
});

describe('保存请求解析', () => {
  const boundary = 'dshstage';
  const part = (name: string, filename: string | null, body: Buffer | string): Buffer => {
    const head = filename === null
      ? `Content-Disposition: form-data; name="${name}"\r\n\r\n`
      : `Content-Disposition: form-data; name="${name}"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`;
    return Buffer.concat([Buffer.from(head), typeof body === 'string' ? Buffer.from(body) : Buffer.from(body), Buffer.from('\r\n')]);
  };
  const build = (parts: Buffer[], closing = '--\r\n'): Buffer => {
    const b = Buffer.from(`--${boundary}\r\n`);
    return Buffer.concat([b, ...parts.flatMap((p) => [Buffer.from(`--${boundary}\r\n`), p]), Buffer.from(`--${boundary}${closing}`)]);
  };

  it('design 部件加文件部件：表单可解析，文件按键取用；浏览器 FormData 带文件名的 design 也接受', () => {
    const form = parseStageDesignForm(baseForm());
    const design = JSON.stringify({ ...form, expectedRevision: 2 });
    const body = build([part('design', null, design), part('file-idle', 'idle.webm', Buffer.from(WEBM))]);
    const result = parseStageDesignUpload(`multipart/form-data; boundary=${boundary}`, new Uint8Array(body));
    expect(result).not.toBe('bad-content-type');
    expect(result).not.toBe('bad-multipart');
    if (typeof result === 'string') return;
    expect((result.form as { expectedRevision: number }).expectedRevision).toBe(2);
    expect(result.files.get('file-idle')).toEqual(WEBM);
    // 浏览器 FormData 的 design 部件带 filename="design.json"
    const browserBody = build([part('design', 'design.json', design)]);
    const browserResult = parseStageDesignUpload(`multipart/form-data; boundary=${boundary}`, new Uint8Array(browserBody));
    if (typeof browserResult === 'string') throw new Error(browserResult);
    expect((browserResult.form as { expectedRevision: number }).expectedRevision).toBe(2);
    expect(browserResult.files.size).toBe(0);
  });

  it('非 multipart、坏结构、重复部件名、空文件、坏 JSON、超限元数据都被拒绝', () => {
    const design = JSON.stringify(baseForm());
    expect(parseStageDesignUpload('application/json', new Uint8Array(Buffer.from(design)))).toBe('bad-content-type');
    expect(parseStageDesignUpload(`multipart/form-data; boundary=${boundary}`, new Uint8Array(Buffer.from('oops')))).toBe('bad-multipart');
    const dup = build([part('file-idle', 'a.png', Buffer.from(PNG)), part('file-idle', 'b.png', Buffer.from(PNG))]);
    expect(parseStageDesignUpload(`multipart/form-data; boundary=${boundary}`, new Uint8Array(dup))).toBe('bad-multipart');
    const empty = build([part('design', null, design), part('file-idle', 'a.png', Buffer.alloc(0))]);
    expect(parseStageDesignUpload(`multipart/form-data; boundary=${boundary}`, new Uint8Array(empty))).toBe('bad-multipart');
    const badJson = build([part('design', null, '{ 损坏')]);
    expect(parseStageDesignUpload(`multipart/form-data; boundary=${boundary}`, new Uint8Array(badJson))).toBe('bad-metadata');
    const huge = `x`.repeat(32 * 1024 + 1);
    const overMeta = build([part('design', null, huge)]);
    expect(parseStageDesignUpload(`multipart/form-data; boundary=${boundary}`, new Uint8Array(overMeta))).toBe('bad-metadata');
  });

  it('未知版本字段的表单 JSON 交给契约解析拒绝', () => {
    const design = JSON.stringify({ ...baseForm(), extra: true });
    const body = build([part('design', null, design)]);
    const result = parseStageDesignUpload(`multipart/form-data; boundary=${boundary}`, new Uint8Array(body));
    if (typeof result === 'string') throw new Error(`unexpected ${result}`);
    expect(result.form).toMatchObject({ extra: true });
  });
});

// ── 预验收返修回归（REQ-023 / FEAT-020）────────────────

describe('清单提交与启动清理的故障边界', () => {
  afterEach(() => {
    mockFault.dirEio = false;
    mockFault.fileThrowOnCount = -1;
    mockFault.fileCount = 0;
    mockFault.manifestStaleFirst = null;
    mockFault.manifestReads = 0;
  });

  it('P1-2 提交后目录 fsync EIO：rename 已达成提交，v2 素材保留且运行时/重开都是 v2', () => {
    const first = store.save({ ...baseForm(), slots: { ...baseForm().slots, idle: { name: 'f' } } }, new Map([['f', PNG]]));
    expect(first.revision).toBe(1);
    mockFault.dirEio = true;
    let second: ReturnType<StageDesignStore['save']> | undefined;
    expect(() => { second = store.save({ ...baseForm(), expectedRevision: 1, slots: { ...baseForm().slots, idle: { name: 'g' } } }, new Map([['g', WEBM]])); }).not.toThrow();
    mockFault.dirEio = false;
    expect(second?.revision).toBe(2);
    // v2 素材仍在磁盘上且运行时视图就是 v2
    const yId = second!.assets.idle!.id;
    expect(existsSync(join(root, 'stage-design-assets', yId))).toBe(true);
    expect(store.view().revision).toBe(2);
    expect(store.view().assets.idle?.id).toBe(yId);
    // 清单文件在磁盘上是 v2，重开读到 v2 且素材可解析
    expect(JSON.parse(readFileSync(join(root, 'stage-design-v1.json'), 'utf8')).revision).toBe(2);
    const reopened = new StageDesignStore(root);
    expect(reopened.view().revision).toBe(2);
    expect(reopened.assetFile(yId)?.type).toBe('video/webm');
  });

  it('P1-2 提交前清单 fsync EIO：保存失败、v1 与素材完好、本轮新文件清理', () => {
    const first = store.save({ ...baseForm(), slots: { ...baseForm().slots, idle: { name: 'f' } } }, new Map([['f', PNG]]));
    expect(first.revision).toBe(1);
    mockFault.fileThrowOnCount = 2; // 第 1 次文件 fsync 是素材，第 2 次是清单临时文件
    expect(() => store.save({ ...baseForm(), expectedRevision: 1, slots: { ...baseForm().slots, idle: { name: 'g' } } }, new Map([['g', WEBM]]))).toThrow(/EIO/);
    mockFault.fileThrowOnCount = -1;
    expect(store.view().revision).toBe(1);
    expect(new StageDesignStore(root).view().revision).toBe(1);
    const leftovers = existsSync(join(root, 'stage-design-assets')) ? readdirSync(join(root, 'stage-design-assets')) : [];
    expect(leftovers).toEqual([first.assets.idle!.id]);
    expect(existsSync(join(root, '.stage-design-v1.lock'))).toBe(false);
  });

  it('P1-3 启动清理以锁内重读清单为依据：构造时读到过期 v1 也不会删掉 v2 已提交素材', () => {
    // v1：等待封面 = X；v2：等待封面保留 X，待机新增 Y → 只有 v2 引用 Y
    const first = store.save({ ...baseForm(), slots: { ...baseForm().slots, waitingCover: { name: 'f' } } }, new Map([['f', PNG]]));
    const xId = first.assets.waitingCover!.id;
    const second = store.save({ ...baseForm(), expectedRevision: 1, slots: { ...baseForm().slots, idle: { name: 'g' } } }, new Map([['g', WEBM]]));
    const yId = second.assets.idle!.id;
    expect(yId).not.toBe(xId);
    // 新实例的首次清单读取被注入为过期 v1（引用只有 X），锁内重读返回磁盘 v2。
    // load 会校验读取字节与文件大小一致：v1 按 v2 的字节长度补齐（displayName 填空格）。
    const committedV2Buffer = readFileSync(join(root, 'stage-design-v1.json'));
    const v2Json = JSON.parse(committedV2Buffer.toString('utf8'));
    const v1Json = { ...v2Json, revision: 1, assets: { ...v2Json.assets, idle: null }, brand: { ...v2Json.brand, callout: '' } };
    let v1Text = JSON.stringify(v1Json, null, 2); // 磁盘清单是 2 空格缩进，同格式补齐
    let padLen = committedV2Buffer.length - Buffer.byteLength(v1Text);
    expect(padLen).toBeGreaterThanOrEqual(0);
    expect(v1Json.brand.callout.length + padLen).toBeLessThanOrEqual(160); // callout 上限内补齐
    // callout 长度线性决定总长（空格 1 字节/字符），按实际差值一次校正
    v1Json.brand = { ...v1Json.brand, callout: ' '.repeat(v1Json.brand.callout.length + padLen) };
    v1Text = JSON.stringify(v1Json, null, 2);
    const delta = committedV2Buffer.length - Buffer.byteLength(v1Text);
    if (delta !== 0) {
      const total = v1Json.brand.callout.length + delta;
      expect(total).toBeLessThanOrEqual(160);
      v1Json.brand = { ...v1Json.brand, callout: ' '.repeat(total) };
      v1Text = JSON.stringify(v1Json, null, 2);
    }
    expect(Buffer.byteLength(v1Text)).toBe(committedV2Buffer.length);
    const staleV1 = Buffer.from(v1Text);
    const committedV2 = Buffer.from(committedV2Buffer);
    mockFault.manifestStaleFirst = { v1: staleV1, v2: committedV2 };
    const racing = new StageDesignStore(root);
    mockFault.manifestStaleFirst = null;
    // 修复语义：racing 实例的内存视图已对齐锁内重读的 v2，Y 按引用保留
    expect(racing.view().revision).toBe(2);
    expect(racing.view().assets.idle?.id).toBe(yId);
    // Y（只有 v2 引用）保留、可读取；X 是 v2 主动替换掉的旧素材，按 v2 提交时的收拢已删除
    expect(existsSync(join(root, 'stage-design-assets', yId))).toBe(true);
    expect(racing.assetFile(yId)?.type).toBe('video/webm');
    expect(existsSync(join(root, 'stage-design-assets', xId))).toBe(false);
  });

  it('P2-5 截断的 EBML 签名与无 moov/mdat 的 MP4 被宿主拒绝', () => {
    const truncated = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, ...Array(16).fill(0)]);
    const ftypOnly = new Uint8Array([0, 0, 0, 16, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0]);
    expect(detectAssetType(truncated)).toBeNull();
    expect(detectAssetType(ftypOnly)).toBeNull();
    // 真实容器结构（EBML DocType + Segment、ftyp + mdat）仍然接受
    expect(detectAssetType(WEBM)).toBe('video/webm');
    expect(detectAssetType(MP4)).toBe('video/mp4');
    expect(() => store.save({ ...baseForm(), slots: { ...baseForm().slots, idle: { name: 'f' } } }, new Map([['f', truncated]]))).toThrow(/不是受支持的/);
    expect(store.view().revision).toBe(0);
  });
});
