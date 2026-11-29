import { describe, expect, it, afterEach } from 'vitest';
import { arrange, designRectPx, designRegions, forcedEditorMode, gameRect, widgetDesignOf } from '../src/stage/layout';
import { defaultStageDesign, designInstanceKey, type StageDesignLayout, type WidgetDesign } from '../src/shared/stageDesign';
import type { TemplateManifest } from '../src/stage/protocol';

const canvas: [number, number] = [1920, 1080];

const template = (): TemplateManifest => ({
  format: 1, id: 'default', name: '海边小屋', canvas, theme: {},
  widgets: [
    { type: 'status', x: 40, y: 30, options: { room: true } },
    { type: 'subtitle', x: 580, y: 720, w: 760, h: 330 },
    { type: 'game', x: 480, y: 96, w: 1400, h: 788 },
    { type: 'scene', x: 0, y: 0, w: 1920, h: 1080 },
  ],
});

describe('舞台设计投影框', () => {
  it('默认布局逐像素等同旧布局：主画布铺满、缩放 1、无偏移、无 PC 层', () => {
    const { main, pc } = designRegions(defaultStageDesign().layout, canvas);
    expect(main).toEqual({ x: 0, y: 0, w: 1920, h: 1080, fit: 1, fitX: 0, fitY: 0 });
    expect(pc).toBeNull();
    // 原布局路径不受影响：gameRect 仍给 OBS 原始画布坐标（模板没写 layouts 时借默认 video 框）
    expect(gameRect(template())).toEqual({ x: 384, y: 86, w: 1152, h: 648 });
  });

  it('主画布区按归一化值取像素框，整组等比适配并居中', () => {
    const layout: StageDesignLayout = {
      main: { x: 0.1, y: 0.2, w: 0.5, h: 0.5 },
      pc: { x: 0.72, y: 0.62, w: 0.26, h: 0.26 },
      pcEnabled: true,
    };
    const { main, pc } = designRegions(layout, canvas);
    expect(main).toMatchObject({ x: 192, y: 216, w: 960, h: 540 });
    // 960×540 容 1920×1080：等比 0.5、居中
    expect(main.fit).toBeCloseTo(0.5);
    expect(main.fitX).toBeCloseTo(0);
    expect(main.fitY).toBeCloseTo(0);
    expect(pc).toEqual({ x: 1382, y: 670, w: 499, h: 281 });
  });

  it('比例不同的主画布区整组等比缩放并留边居中（不拉伸、不裁切模板排布）', () => {
    const layout: StageDesignLayout = {
      main: { x: 0, y: 0, w: 1, h: 0.5 },
      pc: { x: 0.72, y: 0.62, w: 0.26, h: 0.26 },
      pcEnabled: false,
    };
    const { main, pc } = designRegions(layout, canvas);
    expect(main.w).toBe(1920);
    expect(main.h).toBe(540);
    // 高度受限：fit = 0.5，横向留边居中
    expect(main.fit).toBeCloseTo(0.5);
    // 内容组缩到 960×540，横向留边居中
    expect(main.fitX).toBeCloseTo(480);
    expect(main.fitY).toBeCloseTo(0);
    expect(pc).toBeNull();
  });

  it('像素框四舍五入到整数画布坐标', () => {
    expect(designRectPx({ x: 0.1, y: 0.1, w: 0.265, h: 0.265 }, canvas)).toEqual({ x: 192, y: 108, w: 509, h: 286 });
  });

  it('窗口游戏锁传铺满布局时回到旧几何（OBS 外部画面对齐）', () => {
    const locked = { main: { x: 0, y: 0, w: 1, h: 1 }, pc: defaultStageDesign().layout.pc, pcEnabled: false };
    const { main, pc } = designRegions(locked, canvas);
    expect(main.fit).toBe(1);
    expect(pc).toBeNull();
    // 模板挂件照常按布局摆：锁不影响挂件排布本身
    const slots = arrange(template(), 'chat').map((slot) => slot.type);
    expect(slots).toContain('subtitle');
    expect(slots).toContain('scene');
  });
});

describe('挂件覆盖值按模板/模式/实例区分', () => {
  const rect = (x: number, y: number): WidgetDesign => ({ rect: { x, y, w: 0.2, h: 0.2 }, base: { x, y, w: 0.2, h: 0.2 } });

  /** 和 default 模板同类：基础布局里放两个告示板（历史类型键会把它们叠到同一位置） */
  const twoBoards = (): TemplateManifest => ({
    format: 1, id: 'default', name: '双告示', canvas, theme: {},
    widgets: [
      { type: 'board', x: 40, y: 112, w: 420, h: 370 },
      { type: 'board', x: 1400, y: 112, w: 420, h: 370 },
      { type: 'scene', x: 0, y: 0, w: 1920, h: 1080 },
    ],
  });

  /** 游戏布局重摆角色的模板（default 模板的游戏位：1690,530 scale .36；游戏画面与点单栏是布局专属槽） */
  const gameTemplate = (): TemplateManifest => ({
    format: 1, id: 'default', name: '海边小屋', canvas, theme: {},
    widgets: [
      { type: 'character', x: 700, y: 40, w: 520 },
      { type: 'scene', x: 0, y: 0, w: 1920, h: 1080 },
    ],
    layouts: { game: [{ type: 'character', x: 1690, y: 530, scale: 0.36 }, { type: 'game', x: 480, y: 96, w: 1400, h: 788 }, { type: 'orders', x: 40, y: 112, w: 420, h: 420 }] },
  });

  it('arrange 给基础挂件标出「该类型第一个实例」和类型键归属模式；布局专属槽按提供它的模式标', () => {
    const slots = arrange(twoBoards(), 'chat');
    const boards = slots.filter((s) => s.type === 'board');
    expect(boards.map((s) => s.firstOfType)).toEqual([true, false]);
    expect(boards.map((s) => s.legacyMode)).toEqual(['chat', 'chat']);
    // 布局专属（video）槽位是本类型唯一实例：参与历史类型键兜底，归属 video 模式
    const videoSlot = arrange(twoBoards(), 'chat').find((s) => s.key.startsWith('video-'));
    expect(videoSlot?.firstOfType).toBe(true);
    expect(videoSlot?.legacyMode).toBe('video');
    // 基础挂件即便在其他布局里被重摆，类型键仍归属 chat
    const gameSlots = arrange(gameTemplate(), 'game');
    expect(gameSlots.find((s) => s.key === 'character-0')?.legacyMode).toBe('chat');
  });

  it('实例键优先于历史类型键；历史类型键只在该类型第一个实例、且只在归属模式生效', () => {
    const layout = {
      ...defaultStageDesign().layout,
      widgets: { board: rect(0.01, 0.02) },
    };
    const slots = arrange(twoBoards(), 'chat');
    // 第一个告示板：类型键兜底生效（chat 归属）
    expect(widgetDesignOf(layout, 'default', 'chat', slots[0])).toEqual(rect(0.01, 0.02));
    // 第二个告示板：历史类型键不再套用（旧行为会把两块叠在一起），也没有实例键 → 无覆盖
    expect(widgetDesignOf(layout, 'default', 'chat', slots[1])).toBeUndefined();
    // 历史 chat 类型键不再广播到游戏布局（旧行为会把聊天的位置套进游戏）
    expect(widgetDesignOf(layout, 'default', 'game', slots[0])).toBeUndefined();
    // 实例键精确命中：第一个告示板的实例值优先于历史类型键
    const firstMoved = { ...layout, instances: { [designInstanceKey('default', 'chat', 'board-0')]: rect(0.3, 0.3) } };
    expect(widgetDesignOf(firstMoved, 'default', 'chat', slots[0])).toEqual(rect(0.3, 0.3));
    // 两块告示板各自拖到各自的位置（编辑器按实例写入）：不再叠在一起
    const bothMoved = {
      ...layout,
      instances: {
        [designInstanceKey('default', 'chat', 'board-0')]: rect(0.3, 0.3),
        [designInstanceKey('default', 'chat', 'board-1')]: rect(0.5, 0.5),
      },
    };
    expect(widgetDesignOf(bothMoved, 'default', 'chat', slots[0])).toEqual(rect(0.3, 0.3));
    expect(widgetDesignOf(bothMoved, 'default', 'chat', slots[1])).toEqual(rect(0.5, 0.5));
  });

  it('旧类型键按槽位归属照顾：视频槽落在 video 模式，游戏/点单槽落在 game 模式，角色只管聊天布局', () => {
    const layout = {
      ...defaultStageDesign().layout,
      widgets: { character: rect(0.05, 0.05), video: rect(0.1, 0.1), game: rect(0.15, 0.15), orders: rect(0.2, 0.2) },
    };
    const chatSlots = arrange(gameTemplate(), 'chat');
    const gameSlots = arrange(gameTemplate(), 'game');
    // 聊天布局：旧角色位置生效
    expect(widgetDesignOf(layout, 'default', 'chat', chatSlots[0])).toEqual(rect(0.05, 0.05));
    // 游戏布局：角色保持模板原位（1690,530 scale .36），不被聊天拖拽广播
    expect(widgetDesignOf(layout, 'default', 'game', gameSlots[0])).toBeUndefined();
    expect(gameSlots[0]).toMatchObject({ x: 1690, y: 530, scale: 0.36, key: 'character-0' });
    // 视频布局：视频槽是布局专属槽（default 模板没有基础 video 挂件），旧视频位置落在它身上
    const videoSlots = arrange(gameTemplate(), 'video');
    const videoSlot = videoSlots.find((s) => s.type === 'video')!;
    expect(videoSlot.firstOfType).toBe(true);
    expect(widgetDesignOf(layout, 'default', 'video', videoSlot)).toEqual(rect(0.1, 0.1));
    // 游戏布局：游戏画面和点单栏都在 game 槽上接住旧数据
    const gameSlot = gameSlots.find((s) => s.type === 'game')!;
    const ordersSlot = gameSlots.find((s) => s.type === 'orders')!;
    expect(gameSlot.firstOfType).toBe(true);
    expect(widgetDesignOf(layout, 'default', 'game', gameSlot)).toEqual(rect(0.15, 0.15));
    expect(widgetDesignOf(layout, 'default', 'game', ordersSlot)).toEqual(rect(0.2, 0.2));
    // 点单栏在聊天布局是隐藏槽（不可见），旧 game 归属键不在聊天模式生效
    const chatOrders = chatSlots.find((s) => s.type === 'orders')!;
    expect(widgetDesignOf(layout, 'default', 'chat', chatOrders)).toBeUndefined();
  });

  it('切换布局模式不互相覆盖：聊天布局的拖拽不动游戏布局的原位（1690,530 scale .36）', () => {
    const layout = {
      ...defaultStageDesign().layout,
      instances: { [designInstanceKey('default', 'chat', 'character-0')]: rect(0.05, 0.05) },
    };
    const chatSlots = arrange(gameTemplate(), 'chat');
    const gameSlots = arrange(gameTemplate(), 'game');
    // 聊天布局里拖过的角色：聊天模式用拖拽值
    expect(widgetDesignOf(layout, 'default', 'chat', chatSlots[0])).toEqual(rect(0.05, 0.05));
    // 切到游戏布局：实例键按模式区分，角色保持模板原位（无覆盖 → 模板 placement 1690,530 scale .36）
    expect(widgetDesignOf(layout, 'default', 'game', gameSlots[0])).toBeUndefined();
    expect(gameSlots[0]).toMatchObject({ x: 1690, y: 530, scale: 0.36, key: 'character-0' });
    // 游戏布局里的拖拽写到自己的模式键，互不干扰
    const both = { ...layout, instances: { ...layout.instances, [designInstanceKey('default', 'game', 'character-0')]: rect(0.6, 0.6) } };
    expect(widgetDesignOf(both, 'default', 'game', gameSlots[0])).toEqual(rect(0.6, 0.6));
    expect(widgetDesignOf(both, 'default', 'chat', chatSlots[0])).toEqual(rect(0.05, 0.05));
  });

  it('换模板不带走别的模板覆盖值', () => {
    const a = arrange({ ...template(), id: 'default' }, 'chat');
    const b = arrange({ ...template(), id: 'sunset' }, 'chat');
    const layout = { ...defaultStageDesign().layout, instances: { [designInstanceKey('default', 'chat', 'subtitle-1')]: rect(0.2, 0.2) } };
    expect(widgetDesignOf(layout, 'default', 'chat', a[1])).toEqual(rect(0.2, 0.2));
    expect(widgetDesignOf(layout, 'sunset', 'chat', b[1])).toBeUndefined();
  });

  it('character 槽按角色覆盖默认摆位：命中的角色用覆盖值，其他角色保持模板默认（大肥鱼等不受影响）', () => {
    const t = gameTemplate();
    t.layouts = {
      game: [{ type: 'character', x: 1690, y: 530, scale: 0.36, characters: { 'demo-character': { x: 1568, y: 615, scale: 0.3 } } }, { type: 'game', x: 480, y: 96, w: 1400, h: 788 }],
    };
    // 全身骨骼包命中：用覆盖位
    const chief = arrange(t, 'game', 'demo-character').find((s) => s.type === 'character')!;
    expect(chief).toMatchObject({ x: 1568, y: 615, scale: 0.3, key: 'character-0' });
    // 覆盖映射不漏到槽位上
    expect((chief as unknown as Record<string, unknown>).characters).toBeUndefined();
    // 其他角色（大肥鱼等）：模板默认原位不动
    const fish = arrange(t, 'game', 'dafeiyu').find((s) => s.type === 'character')!;
    expect(fish).toMatchObject({ x: 1690, y: 530, scale: 0.36 });
    // 不带角色（未选角/旧调用方）：默认原位
    const none = arrange(t, 'game').find((s) => s.type === 'character')!;
    expect(none).toMatchObject({ x: 1690, y: 530, scale: 0.36 });
    // 覆盖只作用于命中的布局模式：聊天布局仍用基础挂件位
    const chatChief = arrange(t, 'chat', 'demo-character').find((s) => s.type === 'character')!;
    expect(chatChief).toMatchObject({ x: 700, y: 40, w: 520 });
    // 覆盖表里没有的键不影响：逐项合并（只写 scale 时 x/y 保留条目值）
    t.layouts = { game: [{ type: 'character', x: 1690, y: 530, scale: 0.36, characters: { 'demo-character': { scale: 0.3 } } }] };
    const partial = arrange(t, 'game', 'demo-character').find((s) => s.type === 'character')!;
    expect(partial).toMatchObject({ x: 1690, y: 530, scale: 0.3 });
  });
});

describe('编辑器布局模式参数解析', () => {
  const stubLocation = (search: string) => { (globalThis as { location?: unknown }).location = { search } as Location; };
  afterEach(() => { delete (globalThis as { location?: unknown }).location; });

  it('?mode= 三种模式（含 chat）都显式解析；无效值与缺省返回 null', () => {
    stubLocation('?preview=1&mode=chat');
    expect(forcedEditorMode()).toBe('chat');
    stubLocation('?preview=1&mode=video');
    expect(forcedEditorMode()).toBe('video');
    stubLocation('?preview=1&mode=game');
    expect(forcedEditorMode()).toBe('game');
    stubLocation('?preview=1');
    expect(forcedEditorMode()).toBeNull();
    stubLocation('?preview=1&mode=waiting');
    expect(forcedEditorMode()).toBeNull();
  });
});
