import { mkdirSync, rmSync, writeFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { defaultStageDesign } from '../src/shared/stageDesign';

/**
 * REQ-023 显式改名与默认告示（用户验收明确项）：
 * 显式改名后默认抖音告示里的名字跟着当前显示名；保存过的自定义告示按原文保留。
 * 点名别名同步验证：显示名进 show.setNames，清掉自定义名后过期别名消失。
 */

const environment = { ...process.env };
let root = '';
let runtime: typeof import('../src/dsh/runtime');

beforeAll(async () => {
  // macOS tmpdir 本身是符号链接：取真实路径，目录安全检查才与 resolve 一致
  root = realpathSync(await (await import('node:fs/promises')).mkdtemp(join(tmpdir(), 'stage-board-')));
  const home = join(root, 'dsh-livestream');
  // 存储目录安全检查要求属主私有（无组/其他写位）
  mkdirSync(home, { recursive: true, mode: 0o700 });
  writeFileSync(join(home, 'settings.json'), JSON.stringify({
    livePlatform: 'douyin', douyinRoomId: '90071992547409931234', stagePort: 0,
  }));
  process.env.DSH_HOME = root;
  process.env.DSH_LIVESTREAM_LOCAL_REHEARSAL = '1';
  runtime = await import('../src/dsh/runtime');
}, 60_000);

afterAll(() => {
  runtime.show.dispose();
  process.env = environment;
  rmSync(root, { recursive: true, force: true });
});

/** 订阅一次舞台 board 广播：订阅时的最新状态回放（room/board/notice 都会重放）全部跳过，只等下一次新广播 */
function captureBoard(): Promise<string> {
  return new Promise((resolve) => {
    let replaying = true;
    let off: () => void = () => {};
    off = runtime.show.stage.subscribe((event) => {
      if (event.type !== 'board' || replaying) return;
      off();
      resolve(event.text);
    }, false);
    // subscribe 同步回放完才返回：之后的 board 才是新广播
    replaying = false;
  });
}

/** 保存一次只改显示名的设计 */
function saveAs(displayName: string, expectedRevision: number): void {
  runtime.stageDesignStore.save({
    expectedRevision, look: 'pack',
    brand: { roomTitle: '', displayName, waitingTitle: '', callout: '' },
    slots: { background: 'keep', waitingCover: 'keep', idle: 'keep', speaking: 'keep' },
    layout: { main: { x: 0, y: 0, w: 1, h: 1 }, pc: { x: 0.72, y: 0.62, w: 0.26, h: 0.26 }, pcEnabled: false },
  }, new Map());
}

describe('显式改名后的默认告示与点名别名', () => {
  it('默认告示按显示名替换角色包名，自定义告示按原文保留', async () => {
    // 初始：默认告示（settings.boardText 就是默认文本）里的名字是角色包名
    expect(runtime.settings.boardText).toBe(runtime.DEFAULT_BOARD);
    expect(runtime.packDisplayName()).toBe('大肥鱼');
    expect(runtime.substituteDefaultBoard(runtime.DOUYIN_BOARD)).toBe(runtime.DOUYIN_BOARD);

    // 显式改名保存 → 默认抖音告示里的名字跟着当前显示名
    saveAs('小鱼干', 0);
    const boardPromise = captureBoard();
    runtime.publishBoard();
    const defaultBoard = await boardPromise;
    expect(defaultBoard).toBe(runtime.DOUYIN_BOARD.split('大肥鱼').join('小鱼干'));
    expect(defaultBoard).toContain('和小鱼干聊聊天');
    expect(defaultBoard).not.toContain('大肥鱼');

    // 主人保存过自定义告示 → 原文保留，不做任何替换
    runtime.updateSettings({ boardText: '跟大肥鱼一起玩\n自定义的告示原文' });
    const customPromise = captureBoard();
    runtime.publishBoard();
    expect(await customPromise).toBe('跟大肥鱼一起玩\n自定义的告示原文');
    // 恢复默认告示后再次改名：默认路径继续跟显示名
    runtime.updateSettings({ boardText: runtime.DEFAULT_BOARD });
    saveAs('深海querida', 1);
    const secondPromise = captureBoard();
    runtime.publishBoard();
    expect(await secondPromise).toBe(runtime.DOUYIN_BOARD.split('大肥鱼').join('深海querida'));
  });

  it('显示名进点名别名（排在角色包名前），清掉后过期别名消失', () => {
    // 保存过「小鱼干」后：别名以显示名开头
    runtime.applyStageDesignNames();
    expect(runtime.show.status()).toBeDefined();
    const namesWithCustom = runtime.show.options.names;
    expect(namesWithCustom[0]).toBe('深海querida');
    expect(namesWithCustom.slice(1)).toEqual(['大肥鱼', '肥鱼', '鲸鱼娘', '鲸鱼', 'DeepSeek', 'deepseek', 'ds']);
    // 清掉显示名：只剩角色包别名，没有过期自定义名
    saveAs('', 2);
    runtime.applyStageDesignNames();
    expect(runtime.show.options.names).toEqual(['大肥鱼', '肥鱼', '鲸鱼娘', '鲸鱼', 'DeepSeek', 'deepseek', 'ds']);
    expect(runtime.show.options.names).not.toContain('小鱼干');
    expect(runtime.show.options.names).not.toContain('深海querida');
  });
});

describe('默认素材投影', () => {
  it('跟随真实清单；文件缺失和未启用包明确显示，简洁模式不依赖包素材', () => {
    const character = { id: 'fixture', name: '角色', renderer: 'clips', clips: { idle: 'idle.webm', talk: 'talk.webm' }, art: { waiting: 'art/wait.jpg' } } as Parameters<typeof runtime.slotDefaultProjection>[0];
    const template = { id: 'fixture', name: '模板' } as Parameters<typeof runtime.slotDefaultProjection>[1];
    const view = runtime.slotDefaultProjection(character, template, (_kind, _id, file) => file === 'talk.webm' ? null : file);
    expect(view.pack.background).toEqual({kind:'backdrop',label:'模板背景（模板）'});
    expect(view.pack.idle).toMatchObject({kind:'media',file:'idle.webm',type:'video/webm'});
    expect(view.pack.waitingCover).toMatchObject({kind:'media',file:'art/wait.jpg',type:'image/jpeg'});
    expect(view.pack.speaking).toMatchObject({kind:'none',label:expect.stringContaining('文件缺失')});
    expect(view.plain.idle.kind).toBe('plain');
    const empty = runtime.slotDefaultProjection(null, null, () => null);
    expect(empty.pack.idle).toMatchObject({kind:'none'});
    expect(empty.pack.background).toMatchObject({kind:'none'});
  });
});
