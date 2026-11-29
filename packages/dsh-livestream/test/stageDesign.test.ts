import { describe, expect, it } from 'vitest';
import {
  ASSET_LIMITS, CALLOUT_PLACEHOLDER, calloutText, characterSlotOf, defaultStageDesign, effectiveBrand,
  parseRect, parseStageDesignForm, parseStageDesignSnapshot, stageDesignDefaults,
  subtitleOverlapRatio, type AssetRef, type StageDesignSnapshot,
} from '../src/shared/stageDesign';

const validSnapshot = (): StageDesignSnapshot => ({
  version: 1,
  revision: 3,
  look: 'plain',
  brand: { roomTitle: '小鱼的房间', displayName: '小鱼', waitingTitle: '马上回来', callout: `弹幕里叫「${CALLOUT_PLACEHOLDER}」哦` },
  assets: {
    background: { id: 'a'.repeat(32), type: 'image/png' },
    waitingCover: null,
    idle: { id: 'b'.repeat(32), type: 'video/webm' },
    speaking: null,
  },
  layout: { main: { x: 0, y: 0, w: 1, h: 1 }, pc: { x: 0.72, y: 0.62, w: 0.26, h: 0.26 }, pcEnabled: true },
});

describe('舞台设计契约', () => {
  it('解析完整快照并保留 revision', () => {
    const parsed = parseStageDesignSnapshot(validSnapshot());
    expect(parsed).toEqual(validSnapshot());
  });

  it('拒绝未知字段、错误版本和非安全 revision', () => {
    expect(parseStageDesignSnapshot({ ...validSnapshot(), extra: 1 })).toBeNull();
    expect(parseStageDesignSnapshot({ ...validSnapshot(), version: 2 })).toBeNull();
    expect(parseStageDesignSnapshot({ ...validSnapshot(), revision: -1 })).toBeNull();
    expect(parseStageDesignSnapshot({ ...validSnapshot(), revision: 1.5 })).toBeNull();
    expect(parseStageDesignSnapshot(null)).toBeNull();
  });

  it('拒绝越界、无限和非正宽高的布局矩形', () => {
    expect(parseRect({ x: 0, y: 0, w: 0, h: 1 })).toBeNull();
    expect(parseRect({ x: 0.5, y: 0.5, w: 0.6, h: 0.2 })).toBeNull();
    expect(parseRect({ x: 0, y: 0, w: Number.NaN, h: 1 })).toBeNull();
    expect(parseRect({ x: -0.2, y: 0, w: 1.2, h: 1 })).toBeNull();
    // 边界内的合法值四舍五入到 6 位小数
    expect(parseRect({ x: 0.1, y: 0.1, w: 0.1234567, h: 0.8 })).toEqual({ x: 0.1, y: 0.1, w: 0.123457, h: 0.8 });
  });

  it('角色槽收视频、背景槽拒绝视频，ID 只认服务端格式', () => {
    const snapshot = validSnapshot();
    snapshot.assets.background = { id: 'c'.repeat(32), type: 'video/mp4' };
    expect(parseStageDesignSnapshot(snapshot)).toBeNull();
    snapshot.assets.background = { id: '../escape', type: 'image/png' };
    expect(parseStageDesignSnapshot(snapshot)).toBeNull();
    snapshot.assets.background = { id: 'd'.repeat(32), type: 'image/webp' };
    expect(parseStageDesignSnapshot(snapshot)).not.toBeNull();
  });

  it('解析保存表单：槽位意图要么是 keep/clear，要么引用唯一文件名', () => {
    const form = parseStageDesignForm({
      look: 'pack',
      brand: { roomTitle: '', displayName: '', waitingTitle: '', callout: '' },
      slots: { background: 'keep', waitingCover: 'clear', idle: { name: 'file-idle' }, speaking: 'keep' },
      layout: { main: { x: 0, y: 0, w: 1, h: 1 }, pc: { x: 0.72, y: 0.62, w: 0.26, h: 0.26 }, pcEnabled: false },
    });
    expect(form?.slots).toEqual({ background: 'keep', waitingCover: 'clear', idle: { name: 'file-idle' }, speaking: 'keep' });
    const dup = parseStageDesignForm({
      look: 'pack',
      brand: { roomTitle: '', displayName: '', waitingTitle: '', callout: '' },
      slots: { background: { name: 'same' }, waitingCover: { name: 'same' }, idle: 'keep', speaking: 'keep' },
      layout: { main: { x: 0, y: 0, w: 1, h: 1 }, pc: { x: 0.72, y: 0.62, w: 0.26, h: 0.26 }, pcEnabled: false },
    });
    expect(dup).toBeNull();
    expect(parseStageDesignForm({ ...validSnapshot(), slots: { background: 'replace', waitingCover: 'keep', idle: 'keep', speaking: 'keep' } })).toBeNull();
  });

  it('拒绝超长和带孤立代理对的品牌文本', () => {
    const form = parseStageDesignForm({
      look: 'pack',
      brand: { roomTitle: '', displayName: '名'.repeat(33), waitingTitle: '', callout: '' },
      slots: { background: 'keep', waitingCover: 'keep', idle: 'keep', speaking: 'keep' },
      layout: { main: { x: 0, y: 0, w: 1, h: 1 }, pc: { x: 0.72, y: 0.62, w: 0.26, h: 0.26 }, pcEnabled: false },
    });
    expect(form).toBeNull();
    const lone = parseStageDesignForm({
      look: 'pack',
      brand: { roomTitle: '\ud800', displayName: '', waitingTitle: '', callout: '' },
      slots: { background: 'keep', waitingCover: 'keep', idle: 'keep', speaking: 'keep' },
      layout: { main: { x: 0, y: 0, w: 1, h: 1 }, pc: { x: 0.72, y: 0.62, w: 0.26, h: 0.26 }, pcEnabled: false },
    });
    expect(lone).toBeNull();
  });

  it('默认快照：角色包外观、空槽、主画布铺满、PC 层默认关闭', () => {
    const design = defaultStageDesign();
    expect(design.revision).toBe(0);
    expect(design.look).toBe('pack');
    expect(Object.values(design.assets).every((slot) => slot === null)).toBe(true);
    expect(design.layout.main).toEqual({ x: 0, y: 0, w: 1, h: 1 });
    expect(design.layout.pcEnabled).toBe(false);
    expect(parseStageDesignSnapshot(design)).toEqual(design);
  });

  it('展示默认值跟角色包名走，空品牌字段全部落回默认', () => {
    expect(stageDesignDefaults('大肥鱼')).toEqual({ roomTitle: '大肥鱼的直播间', displayName: '大肥鱼', waitingTitle: '直播马上开始', callout: '弹幕里叫「大肥鱼」，她会回你哦' });
    const brand = effectiveBrand(defaultStageDesign(), '大肥鱼');
    expect(brand).toEqual(stageDesignDefaults('大肥鱼'));
  });

  it('自定义显示名替换默认房间标题和呼叫提示里的名字，自定义文案原样保留', () => {
    const design = defaultStageDesign();
    design.brand.displayName = '小鱼';
    const brand = effectiveBrand(design, '大肥鱼');
    expect(brand.displayName).toBe('小鱼');
    expect(brand.roomTitle).toBe('小鱼的直播间');
    expect(brand.callout).toBe('弹幕里叫「小鱼」，她会回你哦');
    design.brand.roomTitle = '深夜食堂';
    design.brand.callout = `点「${CALLOUT_PLACEHOLDER}」两次${CALLOUT_PLACEHOLDER}`;
    const custom = effectiveBrand(design, '大肥鱼');
    expect(custom.roomTitle).toBe('深夜食堂');
    expect(custom.callout).toBe('点「小鱼」两次小鱼');
  });

  it('PC 层与字幕区的重叠比例用于编辑器提示', () => {
    const pc = { x: 0.72, y: 0.62, w: 0.26, h: 0.26 };
    // 默认字幕位（画布 580,720,760,330 → 0.302,0.667,0.396,0.306）：不相交
    expect(subtitleOverlapRatio(pc, [{ x: 0.302, y: 0.667, w: 0.396, h: 0.306 }])).toBe(0);
    // 完全压住字幕：比例 1
    expect(subtitleOverlapRatio(pc, [pc])).toBe(1);
    expect(subtitleOverlapRatio(pc, [])).toBe(0);
    expect(ASSET_LIMITS.requestBytes).toBeGreaterThan(ASSET_LIMITS.videoBytes * 2);
  });
});

import { parseStagePreviewDraft, slotAcceptsType } from '../src/shared/stageDesign';

describe('预览草稿接收契约（防御性校验，REQ-023）', () => {
  const validDraft = () => ({
    version: 1,
    revision: 5,
    look: 'pack',
    brand: { roomTitle: '', displayName: '', waitingTitle: '', callout: '' },
    assets: {
      background: null,
      waitingCover: null,
      idle: null,
      speaking: null,
    },
    layout: { main: { x: 0, y: 0, w: 1, h: 1 }, pc: { x: 0.72, y: 0.62, w: 0.26, h: 0.26 }, pcEnabled: false },
  });

  it('合法草稿（本地素材引用 draft-<槽位>）通过并返回引用 id 集合', () => {
    const draft = validDraft();
    draft.assets.idle = { id: 'draft-idle-00000000-0000-4000-8000-000000000001', type: 'image/png' };
    const parsed = parseStagePreviewDraft(draft);
    expect(parsed?.localIds).toEqual(['draft-idle-00000000-0000-4000-8000-000000000001']);
    expect(parsed?.draft.look).toBe('pack');
  });

  it('拒绝：未知字段、错误版本、负/非整数 revision、缺槽位、多槽位', () => {
    expect(parseStagePreviewDraft({ ...validDraft(), extra: 1 })).toBeNull();
    expect(parseStagePreviewDraft({ ...validDraft(), version: 2 })).toBeNull();
    expect(parseStagePreviewDraft({ ...validDraft(), revision: -1 })).toBeNull();
    expect(parseStagePreviewDraft({ ...validDraft(), revision: 1.5 })).toBeNull();
    const missing = validDraft() as unknown as Record<string, unknown>;
    delete (missing.assets as Record<string, unknown>).idle;
    expect(parseStagePreviewDraft(missing)).toBeNull();
    expect(parseStagePreviewDraft(validDraft())).not.toBeNull();
  });

  it('素材 id 允许两种：服务端资产 id（保留已保存槽）与编辑器本地引用；拒绝路径穿越', () => {
    const saved = validDraft();
    saved.assets.idle = { id: 'a'.repeat(32), type: 'image/png' };
    const parsed = parseStagePreviewDraft(saved);
    expect(parsed?.localIds).toEqual([]); // 服务端 id 不算本地引用
    const path = validDraft();
    path.assets.idle = { id: 'draft-idle/../../x', type: 'image/png' };
    expect(parseStagePreviewDraft(path)).toBeNull();
    const escape = validDraft();
    escape.assets.idle = { id: 'draft-background/../draft-idle', type: 'image/png' };
    expect(parseStagePreviewDraft(escape)).toBeNull();
  });

  it('拒绝：槽位类型规则（背景/封面拒视频）与未知媒体类型', () => {
    const videoBg = validDraft();
    videoBg.assets.background = { id: 'draft-background-00000000-0000-4000-8000-000000000001', type: 'video/mp4' };
    expect(parseStagePreviewDraft(videoBg)).toBeNull();
    expect(slotAcceptsType('background', 'video/mp4')).toBe(false);
    expect(slotAcceptsType('idle', 'video/webm')).toBe(true);
    const badType = validDraft();
    badType.assets.idle = { id: 'draft-idle-00000000-0000-4000-8000-000000000001', type: 'application/json' as never };
    expect(parseStagePreviewDraft(badType)).toBeNull();
  });

  it('拒绝：非对象、缺 brand/layout、布局非法（完整形状校验在状态变更之前）', () => {
    expect(parseStagePreviewDraft(null)).toBeNull();
    expect(parseStagePreviewDraft('draft')).toBeNull();
    const noBrand = validDraft() as unknown as Record<string, unknown>;
    delete (noBrand as Record<string, unknown>).brand;
    expect(parseStagePreviewDraft(noBrand)).toBeNull();
    const badLayout = validDraft();
    badLayout.layout = { ...badDraftLayout(), main: { x: 0, y: 0, w: 2, h: 1 } };
    expect(parseStagePreviewDraft(badLayout)).toBeNull();
  });
});

function badDraftLayout() {
  return { main: { x: 0, y: 0, w: 1, h: 1 }, pc: { x: 0.72, y: 0.62, w: 0.26, h: 0.26 }, pcEnabled: false };
}


describe('独立挂件布局兼容与校验', () => {
  it('接受旧快照及包含多个挂件的新快照，拒绝未知挂件和非法矩形', () => {
    const legacy = validSnapshot();
    expect(parseStageDesignSnapshot(legacy)).toEqual(legacy);
    const item = { rect: { x: 0.1, y: 0.2, w: 0.3, h: 0.4 }, base: { x: 0.1, y: 0.2, w: 0.2, h: 0.3 } };
    const snapshot = { ...legacy, layout: { ...legacy.layout, widgets: { board: item, waiting: item, notice: item } } };
    expect(parseStageDesignSnapshot(snapshot)).toEqual(snapshot);
    expect(parseStageDesignSnapshot({ ...snapshot, layout: { ...snapshot.layout, widgets: { unknown: item } } })).toBeNull();
    expect(parseStageDesignSnapshot({ ...snapshot, layout: { ...snapshot.layout, widgets: { board: { ...item, rect: { x: 0.9, y: 0, w: 0.2, h: 0.2 } } } } })).toBeNull();
    expect(parseStageDesignSnapshot({ ...snapshot, layout: { ...snapshot.layout, widgets: { board: { ...item, extra: 1 } } } })).toBeNull();
  });

  it('接受按 模板|模式|实例 区分的覆盖值，历史数据不受影响', () => {
    const legacy = validSnapshot();
    const item = { rect: { x: 0.1, y: 0.2, w: 0.3, h: 0.4 }, base: { x: 0.1, y: 0.2, w: 0.2, h: 0.3 } };
    const withInstances = { ...legacy, layout: { ...legacy.layout, instances: { 'default|chat|board-2': item, 'default|game|character-4': item, 'my-template|video|video-video-0': item } } };
    expect(parseStageDesignSnapshot(withInstances)).toEqual(withInstances);
    // 只带 instances 的布局也合法
    expect(parseStageDesignSnapshot({ ...legacy, layout: { main: legacy.layout.main, pc: legacy.layout.pc, pcEnabled: true, instances: { 'default|chat|board-2': item } } })).not.toBeNull();
  });

  it('拒绝非法实例键（未知模式、缺模板、越界字符）和非法实例矩形', () => {
    const legacy = validSnapshot();
    const item = { rect: { x: 0.1, y: 0.2, w: 0.3, h: 0.4 }, base: { x: 0.1, y: 0.2, w: 0.2, h: 0.3 } };
    const layout = (instances: Record<string, unknown>) => ({ ...legacy, layout: { ...legacy.layout, instances } });
    expect(parseStageDesignSnapshot(layout({ 'default|waiting|board-2': item }))).toBeNull(); // 模式只能是 chat/video/game
    expect(parseStageDesignSnapshot(layout({ 'default|chat': item }))).toBeNull(); // 缺槽位键
    expect(parseStageDesignSnapshot(layout({ '|chat|board-2': item }))).toBeNull(); // 缺模板 id
    expect(parseStageDesignSnapshot(layout({ '../escape|chat|board-2': item }))).toBeNull();
    expect(parseStageDesignSnapshot(layout({ 'default|chat|board-2': { ...item, rect: { x: 0, y: 0, w: 0, h: 1 } } }))).toBeNull();
    expect(parseStageDesignSnapshot(layout({ 'default|chat|board-2': { ...item, extra: 1 } }))).toBeNull();
  });

  it('角色槽选择共用语义：发言且配了说话素材用说话槽，清空/缺失时跟随待机槽', () => {
    const custom = (id: string): AssetRef => ({ id, type: 'image/png' });
    expect(characterSlotOf({ background: null, waitingCover: null, idle: custom('a'.repeat(32)), speaking: custom('b'.repeat(32)) }, true)).toBe('speaking');
    expect(characterSlotOf({ background: null, waitingCover: null, idle: custom('a'.repeat(32)), speaking: null }, true)).toBe('idle');
    expect(characterSlotOf({ background: null, waitingCover: null, idle: null, speaking: custom('b'.repeat(32)) }, false)).toBe('idle');
  });
});
