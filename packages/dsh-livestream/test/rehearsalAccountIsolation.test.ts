import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * FEAT-023 T001 · AC-01：本机彩排期间的后台账号活动隔离。
 *
 * 私信收件箱轮询（src/dsh/runtime.ts）是唯一的账号后台读入口。正式 B 站场次照常读；
 * 本机彩排场次一个账号字节都不读；轮询发起之后换了场，迟到结果不投给新场。
 *
 * 用例按原反例（彩排场次跨 90 秒周期仍读账号）写成，另配正式场正例。
 */
describe('rehearsal isolates background account activity (FEAT-023 T001)', () => {
  let dir: string;
  let runtime: typeof import('../src/dsh/runtime');
  const previous = { ...process.env };

  /** 一个完整轮询周期：收件箱定时器的间隔就是 90 秒 */
  const ONE_CYCLE_MS = 90_000;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dsh-rehearsal-isolation-'));
    process.env.DSH_HOME = dir;
    process.env.DSH_LIVESTREAM_TTS_BACKEND = 'macos';
    delete process.env.DSH_LIVESTREAM_LOCAL_REHEARSAL;
    // 定时器要在 runtime 装载前就换成假时钟，才能跨过 90 秒周期
    vi.useFakeTimers();
    runtime = await import('../src/dsh/runtime');
  });

  afterAll(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    process.env = previous;
    await rm(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    vi.restoreAllMocks();
    if (runtime.show.isOnAir) runtime.show.endLiveImmediately();
    runtime.setRehearsalHost(false);
    runtime.updateSettings({ livePlatform: 'bilibili' });
  });

  it('does not read the account inbox during a rehearsal session', async () => {
    const read = vi.spyOn(runtime.social, 'newSince').mockResolvedValue([]);
    const notify = vi.spyOn(runtime.show, 'notifyInbox').mockImplementation(() => {});

    runtime.show.goLive('rehearsal-session', undefined, undefined, { rehearsal: true });
    expect(runtime.show.isOnAir).toBe(true);
    expect(runtime.show.isRehearsal).toBe(true);

    await vi.advanceTimersByTimeAsync(ONE_CYCLE_MS + 5_000);

    expect(read).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it('does not read the account inbox while the host runs in rehearsal mode', async () => {
    const read = vi.spyOn(runtime.social, 'newSince').mockResolvedValue([]);
    runtime.show.goLive('rehearsal-host-session', undefined, undefined, {});
    runtime.setRehearsalHost(true);

    await vi.advanceTimersByTimeAsync(ONE_CYCLE_MS + 5_000);

    expect(read).not.toHaveBeenCalled();
  });

  it('still reads and delivers the inbox during a formal Bilibili session', async () => {
    const read = vi.spyOn(runtime.social, 'newSince').mockResolvedValue(['观众发来一条私信']);
    const notify = vi.spyOn(runtime.show, 'notifyInbox').mockImplementation(() => {});

    runtime.show.goLive('formal-session', undefined, undefined, {});
    expect(runtime.show.isRehearsal).toBe(false);

    await vi.advanceTimersByTimeAsync(ONE_CYCLE_MS + 5_000);

    expect(read).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(['观众发来一条私信']);
  });

  it('drops an inbox result that arrives after the session changed', async () => {
    const notify = vi.spyOn(runtime.show, 'notifyInbox').mockImplementation(() => {});
    let deliver: (lines: string[]) => void = () => {};
    const read = vi.spyOn(runtime.social, 'newSince')
      .mockImplementation(() => new Promise<string[]>((resolve) => { deliver = resolve; }));

    runtime.show.goLive('formal-session-a', undefined, undefined, {});
    await vi.advanceTimersByTimeAsync(ONE_CYCLE_MS + 5_000);
    expect(read).toHaveBeenCalledTimes(1);

    // 换场：上一场收尾，下一场开播
    runtime.show.endLiveImmediately();
    runtime.show.goLive('formal-session-b', undefined, undefined, {});
    deliver(['上一场的迟到私信']);
    await vi.advanceTimersByTimeAsync(5_000);

    expect(notify).not.toHaveBeenCalled();
  });

  it('keeps the formal session readable after a rehearsal session ended', async () => {
    const read = vi.spyOn(runtime.social, 'newSince').mockResolvedValue(['正式场的私信']);
    const notify = vi.spyOn(runtime.show, 'notifyInbox').mockImplementation(() => {});

    runtime.show.goLive('rehearsal-session', undefined, undefined, { rehearsal: true });
    await vi.advanceTimersByTimeAsync(ONE_CYCLE_MS + 5_000);
    expect(read).not.toHaveBeenCalled();

    runtime.show.endLiveImmediately();
    expect(runtime.show.isRehearsal).toBe(false);
    runtime.show.goLive('formal-session', undefined, undefined, {});
    await vi.advanceTimersByTimeAsync(ONE_CYCLE_MS + 5_000);

    expect(read).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(['正式场的私信']);
  });

  it('recomputes the session mode when a rehearsal session is replaced by a formal one', async () => {
    const read = vi.spyOn(runtime.social, 'newSince').mockResolvedValue(['正式场的私信']);
    const notify = vi.spyOn(runtime.show, 'notifyInbox').mockImplementation(() => {});

    runtime.show.goLive('rehearsal-session', undefined, undefined, { rehearsal: true });
    expect(runtime.show.isRehearsal).toBe(true);
    // 换主持：上一场还在播就换成正式场
    runtime.show.goLive('formal-session', undefined, undefined, {});
    expect(runtime.show.isRehearsal).toBe(false);

    await vi.advanceTimersByTimeAsync(ONE_CYCLE_MS + 5_000);

    expect(read).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(['正式场的私信']);
  });
});
