/**
 * 本机舞台控制通道（REQ-023 / FEAT-020-T002）：controller 的绑定、命令过滤、
 * 回执失效边界与宿主侧失效源。全部用假 links（不发网络、不碰 Stage 实例）。
 */
import { describe, expect, it } from 'vitest';
import { LocalStageController, LocalStageError, localStageFailure } from '../src/dsh/localStage';
import { Stage } from '../src/body/stage';
import type { LocalStageCommandEvent, LocalStageState } from '../src/shared/localStage';

interface Fixture {
  controller: LocalStageController;
  sent: LocalStageCommandEvent[];
  addWatcher(watcherId: string): void;
  dropWatcher(watcherId: string): void;
  setOnAir(value: boolean): void;
  attach(watcherId?: string): { bindingId: string; reportToken: string; sessionToken: string };
  /** 同窗口续接：用 attach 返回的会话凭证把绑定换到新 watcher（宽限内有效） */
  reattach(watcherId: string, overrides?: Partial<{ bindingId: string; sessionToken: string }>): { bindingId: string; reportToken: string };
  /** 每条命令都带最新的 expectedRevision（受理会涨版本） */
  send(action: unknown, overrides?: Record<string, unknown>): { ok: true; accepted: true; seq: number };
  expectCommandError(action: unknown, overrides: Record<string, unknown>, message: RegExp): void;
  report(seq: number, reportSeq: number, state: Record<string, unknown>): void;
  now(): number;
  advance(ms: number): void;
}

const ORIGIN = 'http://127.0.0.1:7391';

function makeFixture(): Fixture {
  const watchable = new Set(['w-1']);
  let onAir = false;
  let clock = 1_000_000;
  let seq = 0;
  const sent: LocalStageCommandEvent[] = [];
  const controller = new LocalStageController({
    isWatchable: (watcherId) => watchable.has(watcherId),
    sendToWatcher: (_watcherId, event) => {
      sent.push(event);
      return true;
    },
    isOnAir: () => onAir,
  }, () => clock);
  let bound: { bindingId: string; reportToken: string; sessionToken: string } | null = null;
  let fixtureReportSeq = 1; // fixture attach 的首条确认回执占用 1
  return {
    controller,
    sent,
    addWatcher: (watcherId) => { watchable.add(watcherId); },
    dropWatcher: (watcherId) => { watchable.delete(watcherId); },
    setOnAir: (value) => { onAir = value; },
    attach(watcherId = 'w-1') {
      const token = controller.issueOpenCredential();
      bound = controller.attach({ openToken: token, watcherId }, ORIGIN);
      // 舞台首条状态回执 = 窗口就绪确认（此后宿主才开放控制）
      controller.report({ reportToken: bound.reportToken, bindingId: bound.bindingId, seq: 0, reportSeq: 1, state: observed({}) });
      return bound;
    },
    reattach(watcherId, overrides = {}) {
      if (!bound) throw new Error('fixture: attach first');
      fixtureReportSeq += 1;
      const rebound = controller.reattach(
        { bindingId: overrides.bindingId ?? bound.bindingId, sessionToken: overrides.sessionToken ?? bound.sessionToken, watcherId },
        ORIGIN,
      );
      bound = { ...bound, bindingId: rebound.bindingId, reportToken: rebound.reportToken };
      // 重载后的首条状态回执 = 重新就绪确认
      controller.report({ reportToken: rebound.reportToken, bindingId: rebound.bindingId, seq: 0, reportSeq: fixtureReportSeq, state: observed({}) });
      return rebound;
    },
    send(action, overrides = {}) {
      seq += 1;
      const view = controller.view();
      return controller.command({ bindingId: view.bindingId, expectedRevision: view.revision, requestId: `r-${seq}`, action, ...overrides });
    },
    expectCommandError(action, overrides, message) {
      const view = controller.view();
      expect(() => controller.command({ bindingId: view.bindingId, expectedRevision: view.revision, requestId: `r-err-${++seq}`, action, ...overrides })).toThrow(message);
    },
    report(commandSeq, _reportSeqIgnored, state) {
      if (!bound) throw new Error('fixture: attach first');
      fixtureReportSeq += 1; // attach 的首条确认已用 1；这里自动单调分配，测试只关心 seq 与状态
      controller.report({ reportToken: bound.reportToken, bindingId: bound.bindingId, seq: commandSeq, reportSeq: fixtureReportSeq, state: observed(state) });
    },
    expectReportError(seq, _reportSeqIgnored, state) {
      if (!bound) throw new Error('fixture: attach first');
      fixtureReportSeq += 1;
      expect(() => controller.report({ reportToken: bound!.reportToken, bindingId: bound!.bindingId, seq, reportSeq: fixtureReportSeq, state: observed(state) })).toThrow(/未知命令/);
    },
    reportRaw(body: Record<string, unknown>) { controller.report(body); },
    tokens() { if (!bound) throw new Error('fixture: attach first'); return { bindingId: bound.bindingId, reportToken: bound.reportToken }; },
    now: () => clock,
    advance: (ms) => { clock += ms; },
  };
}

const commandOf = (action: unknown, overrides: Record<string, unknown> = {}): unknown => ({
  bindingId: 'pending', expectedRevision: 0, requestId: 'r1', action, ...overrides,
});

describe('本机舞台控制通道', () => {
  it('未绑定时投影空绑定、设备全关与可行动原因', () => {
    const fx = makeFixture();
    const view = fx.controller.view();
    expect(view.bindingId).toBe('');
    expect(view.ready).toBe(false);
    expect(view.camera).toBe('off');
    expect(view.mic).toBe('off');
    expect(view.monitor).toBe('off');
    expect(view.trial.state).toBe('idle');
    expect(view.pending).toBeNull();
    expect(view.reason).toBeTruthy();
  });

  it('attach 单次凭证：成功一次后即消费，重复/过期/错误来源都拒绝', () => {
    const fx = makeFixture();
    const token = fx.controller.issueOpenCredential();
    const first = fx.controller.attach({ openToken: token, watcherId: 'w-1' }, ORIGIN);
    // 首条状态回执 = 就绪确认
    fx.controller.report({ reportToken: first.reportToken, bindingId: first.bindingId, seq: 0, reportSeq: 1, state: observed({}) });
    expect(first.bindingId).toBeTruthy();
    expect(first.reportToken).toBeTruthy();
    const view = fx.controller.view();
    expect(view.bindingId).toBe(first.bindingId);
    expect(view.ready).toBe(true);
    expect(view.reason).toBeNull();
    // attach 单次尝试即消费：凭证失效/冲突后滞留凭证不得随重连再试
    expect(() => fx.controller.attach({ openToken: token, watcherId: 'w-2' }, ORIGIN)).toThrow(LocalStageError);
    // 过期（60 秒后）
    const expired = fx.controller.issueOpenCredential();
    fx.advance(60_001);
    expect(() => fx.controller.attach({ openToken: expired, watcherId: 'w-1' }, ORIGIN)).toThrow(/过期/);
    // 与冲突路径：已有活跃绑定时 attach 409 且**该凭证也被消费**（滞留凭证不随原窗口离开后复活）
    fx.addWatcher('w-2');
    const conflictToken = fx.controller.issueOpenCredential();
    expect(() => fx.controller.attach({ openToken: conflictToken, watcherId: 'w-2' }, ORIGIN)).toThrow(/已有可控舞台窗口/);
    fx.dropWatcher('w-1');
    expect(() => fx.controller.attach({ openToken: conflictToken, watcherId: 'w-2' }, ORIGIN)).toThrow(/无效/);
  });

  it('已有活跃绑定时第二个窗口 attach 返回冲突；watcher 失效后旧绑定让位', () => {
    const fx = makeFixture();
    fx.attach('w-1');
    fx.addWatcher('w-2');
    const token = fx.controller.issueOpenCredential();
    expect(() => fx.controller.attach({ openToken: token, watcherId: 'w-2' }, ORIGIN)).toThrow(/已有可控舞台窗口/);
    fx.dropWatcher('w-1'); // 原 watcher 的 SSE 已断但离开事件还没送达
    const fresh = fx.controller.issueOpenCredential();
    const rebound = fx.controller.attach({ openToken: fresh, watcherId: 'w-2' }, ORIGIN);
    expect(fx.controller.view().bindingId).toBe(rebound.bindingId);
  });

  it('watcher 离开进入重连宽限：绑定保留但未就绪、命令暂不受理；到期无人续接才清绑定', () => {
    const fx = makeFixture();
    fx.attach();
    fx.send({ kind: 'camera-on' });
    expect(fx.controller.view().pending).not.toBeNull();
    fx.controller.watcherGone('w-1');
    // 宽限内：bindingId 保留（等重载窗口 reattach）、ready=false、设备投影如实复位、pending 不再展示
    const grace = fx.controller.view();
    expect(grace.bindingId).not.toBe('');
    expect(grace.ready).toBe(false);
    expect(grace.camera).toBe('off');
    expect(grace.pending).toBeNull();
    expect(grace.reason).toBeNull();
    // 宽限内命令不受理（窗口正在重连），也不给旧 watcher 发命令
    expect(() => fx.send({ kind: 'camera-off' })).toThrow(/重新连接/);
    expect(fx.sent.at(-1)?.action).toMatchObject({ kind: 'camera-on' });
    // 宽限内其他 watcher 离开不影响当前绑定
    fx.controller.watcherGone('w-other');
    expect(fx.controller.view().bindingId).not.toBe('');
    // 到期懒清：真关窗（无人 reattach）落回「已关闭或断开」
    fx.advance(8_001);
    const expired = fx.controller.view();
    expect(expired.bindingId).toBe('');
    expect(expired.ready).toBe(false);
    expect(expired.reason).toMatch(/重新打开/);
  });

  it('reattach 同窗口续接：同一 bindingId 换新 watcher 与回执凭证，设备复位、就绪由首条回执恢复', () => {
    const fx = makeFixture();
    const first = fx.attach();
    const sent = fx.send({ kind: 'camera-on' });
    fx.report(sent.seq, 2, { camera: 'on', mic: 'off', monitor: 'off', micOptions: { selected: 'default', items: [{ key: 'default', label: '默认麦克风' }] }, trial: { state: 'idle' } });
    expect(fx.controller.view().camera).toBe('on');
    fx.dropWatcher('w-1');
    fx.controller.watcherGone('w-1'); // 切换角色/手动刷新：旧 SSE 拆链进宽限
    fx.addWatcher('w-1b'); // 重载窗口的新 SSE 是新 watcher
    const rebound = fx.reattach('w-1b'); // 重载后的窗口带会话凭证回来（fixture 顺带补就绪回执）
    expect(rebound.bindingId).toBe(first.bindingId); // 同一绑定续接，直播台无感
    expect(rebound.reportToken).not.toBe(first.reportToken); // 回执凭证只在该窗口内存，重挂即换
    expect(fx.controller.view().ready).toBe(true);
    expect(fx.controller.view().camera).toBe('off'); // 设备状态复位（重载已释放采集轨）
    // 旧窗口内存里留存的旧回执凭证不再被接受
    expect(() => fx.reportRaw({ reportToken: first.reportToken, bindingId: first.bindingId, seq: 0, reportSeq: 99, state: observed({ camera: 'on' }) })).toThrow(/不匹配当前绑定/);
    // 续接后命令照常受理（新 watcher 收令）
    fx.send({ kind: 'camera-on' });
    expect(fx.sent.at(-1)).toMatchObject({ bindingId: rebound.bindingId, action: { kind: 'camera-on' } });
  });

  it('reattach 拒绝：会话无效 401、原 watcher 仍在线（复制标签页）409、宽限过期 401、坏 watcher 401', () => {
    const fx = makeFixture();
    const first = fx.attach();
    // 会话凭证或绑定号不匹配
    fx.dropWatcher('w-1');
    fx.controller.watcherGone('w-1');
    expect(() => fx.reattach('w-1', { sessionToken: 'wrong-token' })).toThrow(/舞台会话无效/);
    expect(() => fx.reattach('w-1', { bindingId: 'wrong-binding' })).toThrow(/舞台会话无效/);
    // 宽限过期（真关窗）后无可续接
    fx.advance(8_001);
    fx.controller.view();
    expect(() => fx.reattach('w-1')).toThrow(/舞台会话无效/);
    // 原 watcher 仍在线（复制标签页场景）：拒绝续接，绑定不被抢走
    fx.addWatcher('w-1');
    const second = fx.attach('w-1');
    expect(() => fx.reattach('w-2')).toThrow(/仍在线/);
    expect(fx.controller.view().bindingId).toBe(second.bindingId);
    // 新 watcher 无效（不是当前有效的正式 watcher）
    fx.dropWatcher('w-1');
    fx.controller.watcherGone('w-1');
    expect(() => fx.reattach('w-ghost')).toThrow(/不是当前有效的舞台窗口/);
  });

  it('命令白名单与形状：坏形状 400、旧绑定 409、revision 冲突 409', () => {
    const fx = makeFixture();
    fx.attach();
    const { bindingId, revision } = fx.controller.view();
    expect(() => fx.controller.command(commandOf({ kind: 'camera-boom' }, { bindingId }))).toThrow(/命令无效/);
    expect(() => fx.controller.command(commandOf({ kind: 'camera-on' }, { bindingId: 'stale' }))).toThrow(/没有对应的可控舞台窗口/);
    expect(() => fx.controller.command(commandOf({ kind: 'camera-on' }, { bindingId, expectedRevision: revision + 99 }))).toThrow(/状态已更新/);
    expect(() => fx.controller.command({ bindingId, requestId: 'r1' })).toThrow(/命令无效/);
  });

  it('受理命令只发当前 watcher、带递增 seq；pending 显示等待确认', () => {
    const fx = makeFixture();
    fx.attach();
    const bindingId = fx.controller.view().bindingId;
    const result = fx.send({ kind: 'camera-on' });
    expect(result.seq).toBe(1);
    expect(fx.sent).toHaveLength(1);
    expect(fx.sent[0]).toMatchObject({ type: 'local-stage-command', bindingId, seq: 1, action: { kind: 'camera-on' } });
    const pending = fx.controller.view().pending;
    expect(pending?.action.kind).toBe('camera-on');
    expect(pending?.reason).toMatch(/等待舞台窗口确认/);
    const second = fx.send({ kind: 'camera-off' });
    expect(second.seq).toBe(2);
    expect(fx.sent[1].seq).toBe(2);
  });

  it('相同 requestId 的同一命令复用结果（真实重放：revision 原样），不同命令拒绝', () => {
    const fx = makeFixture();
    fx.attach();
    const view = fx.controller.view();
    const body = commandOf({ kind: 'camera-on' }, { bindingId: view.bindingId, expectedRevision: view.revision });
    const first = fx.controller.command(body);
    // 真实重放：客户端重发同一请求体（revision 原样，不刷新）→ 仍复用结果
    const replay = fx.controller.command(body);
    expect(replay.seq).toBe(first.seq);
    expect(fx.sent).toHaveLength(1); // 不重发
    // 不同选麦键不复用旧结果（完整动作比对）
    fx.send({ kind: 'mic-select', key: 'default' });
    fx.send({ kind: 'mic-select', key: 'default' });
    expect(fx.sent.filter((event) => event.action.kind === 'mic-select')).toHaveLength(2);
    const conflict = commandOf({ kind: 'camera-off' }, { bindingId: view.bindingId, requestId: 'r1', expectedRevision: fx.controller.view().revision });
    expect(() => fx.controller.command(conflict)).toThrow(/requestId 已用于其他操作/);
  });

  it('未送达重试重走完整校验：旧 revision 409、约束失效 409；通过后以新命令号重发，已送达幂等不受 revision 影响', () => {
    // sendToWatcher 可控：制造「已受理但未送达」的记录，再让状态前进，验证重试不得绕过校验
    let deliver = false;
    const sent: LocalStageCommandEvent[] = [];
    const controller = new LocalStageController({
      isWatchable: () => true,
      sendToWatcher: (_watcherId, event) => { if (!deliver) return false; sent.push(event); return true; },
      isOnAir: () => false,
    });
    const opened = controller.issueOpenCredential();
    const bound = controller.attach({ openToken: opened, watcherId: 'w' }, ORIGIN);
    controller.report({ reportToken: bound.reportToken, bindingId: bound.bindingId, seq: 0, reportSeq: 1, state: observed({}) });
    const revisionBefore = controller.view().revision;
    const cameraBody = commandOf({ kind: 'camera-on' }, { bindingId: bound.bindingId, requestId: 'r1', expectedRevision: revisionBefore });
    expect(() => controller.command(cameraBody)).toThrow(/不再接收命令/); // 已受理、未送达（resolved 在案）
    // 状态前进：stop-all 成功送达 + 确认回执（revision 两次前进）
    deliver = true;
    const stop = controller.command(commandOf({ kind: 'stop-all' }, { bindingId: bound.bindingId, requestId: 'r-stop', expectedRevision: revisionBefore }));
    controller.report({ reportToken: bound.reportToken, bindingId: bound.bindingId, seq: stop.seq, reportSeq: 2, state: observed({}) });
    const revisionNow = controller.view().revision;
    expect(revisionNow).toBeGreaterThan(revisionBefore);
    // ① 未送达重试 + 旧 revision：409，不重发、不返回 202（已被取代的命令不得借重试再发出）
    expect(() => controller.command(cameraBody)).toThrow(/状态已更新/);
    expect(sent).toHaveLength(1);
    expect(sent[0].action.kind).toBe('stop-all');
    // ② 未送达重试 + 当前 revision 但业务约束已失效（受理时麦克风未开，重放时已在开启流程中）
    controller.report({ reportToken: bound.reportToken, bindingId: bound.bindingId, seq: stop.seq, reportSeq: 3, state: observed({ micOptions: { selected: 'default', items: [{ key: 'default', label: '默认麦克风' }, { key: 'k1', label: '麦克风一' }] } }) });
    deliver = false;
    const micBody = commandOf({ kind: 'mic-select', key: 'k1' }, { bindingId: bound.bindingId, requestId: 'r3', expectedRevision: controller.view().revision });
    expect(() => controller.command(micBody)).toThrow(/不再接收命令/); // 受理后送达失败（占用一个命令号）
    deliver = true;
    const withK1 = { selected: 'default', items: [{ key: 'default', label: '默认麦克风' }, { key: 'k1', label: '麦克风一' }] };
    controller.command(commandOf({ kind: 'camera-on' }, { bindingId: bound.bindingId, requestId: 'r-cam', expectedRevision: controller.view().revision }));
    const camSeq = sent.at(-1)!.seq;
    controller.report({ reportToken: bound.reportToken, bindingId: bound.bindingId, seq: camSeq, reportSeq: 4, state: observed({ camera: 'on', micOptions: withK1 }) });
    controller.command(commandOf({ kind: 'mic-on' }, { bindingId: bound.bindingId, requestId: 'r-mic', expectedRevision: controller.view().revision }));
    const micSeq = sent.at(-1)!.seq;
    controller.report({ reportToken: bound.reportToken, bindingId: bound.bindingId, seq: micSeq, reportSeq: 5, state: observed({ camera: 'on', mic: 'on', micOptions: withK1 }) });
    // 同 requestId 的未送达重放带**刷新后的 revision**（HTTP 层重试形态）：仍要走完整约束校验
    const micBodyFresh = commandOf({ kind: 'mic-select', key: 'k1' }, { bindingId: bound.bindingId, requestId: 'r3', expectedRevision: controller.view().revision });
    expect(() => controller.command(micBodyFresh)).toThrow(/先关闭麦克风再选择/);
    expect(sent.filter((event) => event.action.kind === 'mic-select')).toHaveLength(0); // 未送达的选麦不得借重试绕过约束
    // ③ 通过完整校验的重试：以**新命令号**重发（不沿用旧 seq），202 受理、pending 指向该命令
    const retry = controller.command(commandOf({ kind: 'camera-on' }, { bindingId: bound.bindingId, requestId: 'r1', expectedRevision: controller.view().revision }));
    expect(retry.seq).toBeGreaterThan(micSeq);
    expect(sent.at(-1)!.action.kind).toBe('camera-on');
    expect(sent.at(-1)!.seq).toBe(retry.seq);
    expect(controller.view().pending?.action).toEqual({ kind: 'camera-on' });
    expect(sent.filter((event) => event.action.kind === 'camera-on')).toHaveLength(2); // r-cam 与 r1 重发各一次
    // ④ 已送达后重放幂等返回原结果：revision 过期也照返（幂等语义优先）
    const replay = controller.command(commandOf({ kind: 'camera-on' }, { bindingId: bound.bindingId, requestId: 'r1', expectedRevision: 0 }));
    expect(replay.seq).toBe(retry.seq);
    expect(sent.filter((event) => event.action.kind === 'camera-on')).toHaveLength(2);
  });

  it('命令约束：先摄像头后麦克风、监听须开麦后、选麦只在关闭或等待授权之外', () => {
    const fx = makeFixture();
    fx.attach();
    fx.expectCommandError({ kind: 'mic-on' }, {}, /先开启摄像头/);
    fx.expectCommandError({ kind: 'monitor-on' }, {}, /先开启麦克风/);
    fx.send({ kind: 'camera-on' }); // seq 1
    fx.report(1, 1, { camera: 'on' });
    fx.send({ kind: 'mic-on' }); // seq 2
    fx.report(2, 2, { camera: 'on', mic: 'on' });
    fx.expectCommandError({ kind: 'mic-select', key: 'k9' }, {}, /已失效/); // 无效键先于状态校验
    fx.expectCommandError({ kind: 'mic-select', key: 'default' }, {}, /先关闭麦克风/);
    fx.send({ kind: 'mic-off' }); // seq 3
    fx.report(3, 3, { camera: 'on' });
    fx.expectCommandError({ kind: 'mic-select', key: 'k9' }, {}, /已失效/); // 不在当前有效集合
    expect(fx.send({ kind: 'mic-select', key: 'default' }).ok).toBe(true);
    // 开播后试播拒绝；未开播时试播可用，退出试播幂等
    fx.setOnAir(true);
    fx.expectCommandError({ kind: 'trial-video' }, {}, /开播后不能本地试播/);
    fx.setOnAir(false);
    expect(fx.send({ kind: 'trial-exit' }).ok).toBe(true);
    expect(fx.send({ kind: 'trial-video' }).ok).toBe(true);
  });

  it('回执按 reportSeq 单调发布：重复不覆盖、状态随新回执更新', () => {
    const fx = makeFixture();
    fx.attach();
    const { bindingId, reportToken } = fx.tokens();
    const raw = (reportSeq: number) => fx.reportRaw({ reportToken, bindingId, seq: 1, reportSeq, state: observed({ camera: 'on' }) });
    fx.send({ kind: 'camera-on' }); // seq 1
    raw(10);
    expect(fx.controller.view().camera).toBe('on');
    const revisionAfter = fx.controller.view().revision;
    raw(10); // 重复回执：幂等（不覆盖、不涨版本）
    expect(fx.controller.view().revision).toBe(revisionAfter);
    raw(11);
    expect(fx.controller.view().revision).toBe(revisionAfter + 1);
    expect(fx.controller.view().camera).toBe('on');
    // 错误凭证
    expect(() => fx.controller.report({ reportToken: 'forged', bindingId, seq: 1, reportSeq: 12, state: observed({ camera: 'on' }) })).toThrow(/不匹配当前绑定/);
  });

  it('回执失效边界：仅最新命令的观测被应用；未来命令号拒绝；试播失效后旧回执不恢复投影', () => {
    const fx = makeFixture();
    fx.attach();
    fx.send({ kind: 'camera-on' }); // seq 1
    fx.send({ kind: 'trial-video' }); // seq 2
    fx.controller.onOutputEpochChanged(); // 输出代次变化：试播清除并封边
    expect(fx.controller.view().trial.state).toBe('idle');
    fx.report(2, 2, { trial: { state: 'video' } }); // 旧命令（seq2 < seq2? 相等——封边仍在）的试播回执不得恢复投影
    expect(fx.controller.view().trial.state).toBe('idle');
    fx.expectReportError(99, 99, {});
    fx.send({ kind: 'trial-game' }); // 新命令解除封边
    fx.report(3, 3, { trial: { state: 'game' } });
    expect(fx.controller.view().trial.state).toBe('game');
  });

  it('回收原因在确认回执前不被普通成功回执清掉；回收总是发 stop-all', () => {
    const fx = makeFixture();
    fx.attach();
    fx.send({ kind: 'camera-on' });
    fx.report(1, 1, { camera: 'on' });
    fx.controller.reclaim('本机音视频层已在运营后台禁用，设备已回收');
    expect(fx.sent.at(-1)?.action.kind).toBe('stop-all');
    fx.report(2, 2, {}); // stop-all 确认回执（无错误）
    expect(fx.controller.view().reason).toMatch(/禁用/);
    fx.send({ kind: 'camera-on' }); // 新命令解除回收原因
    fx.report(3, 3, { camera: 'on' });
    expect(fx.controller.view().reason).toBeNull();
  });

  it('ready 门：就绪确认前命令 409；首条回执开放控制', () => {
    const bare = new LocalStageController({ isWatchable: () => true, sendToWatcher: () => true, isOnAir: () => false });
    const token = bare.issueOpenCredential();
    const bound = bare.attach({ openToken: token, watcherId: 'w-1' }, ORIGIN);
    const view = bare.view();
    expect(view.bindingId).toBe(bound.bindingId);
    expect(view.ready).toBe(false);
    expect(() => bare.command({ bindingId: bound.bindingId, expectedRevision: view.revision, requestId: 'r0', action: { kind: 'camera-on' } })).toThrow(/尚未就绪/);
    bare.report({ reportToken: bound.reportToken, bindingId: bound.bindingId, seq: 0, reportSeq: 1, state: observed({}) });
    expect(bare.view().ready).toBe(true);
    expect(bare.command({ bindingId: bound.bindingId, expectedRevision: bare.view().revision, requestId: 'r1', action: { kind: 'camera-on' } }).ok).toBe(true);
  });

  it('回执确认命令；旧操作号不清新 pending；全部停止压过挂起的授权', () => {
    const fx = makeFixture();
    fx.attach();
    fx.send({ kind: 'camera-on' }); // seq 1
    fx.report(1, 1, { camera: 'on' });
    fx.send({ kind: 'mic-on' }); // seq 2：麦克风授权挂起
    // 旧命令（seq1）的迟到回执不清掉 mic-on（seq2）的 pending
    fx.report(1, 2, { camera: 'on', mic: 'starting' });
    expect(fx.controller.view().pending?.action.kind).toBe('mic-on');
    // 当前命令回执清 pending
    fx.report(2, 3, { camera: 'on', mic: 'starting' });
    expect(fx.controller.view().pending).toBeNull();
    // 再次挂起授权后 stop-all：stop-all 本身也是待确认命令（pending 保留，不丢回执）；
    // 舞台回执前投影保持最后已确认状态（不显示成已停止）
    fx.send({ kind: 'mic-on' });
    expect(fx.controller.view().pending?.action.kind).toBe('mic-on');
    fx.send({ kind: 'camera-off' });
    fx.send({ kind: 'stop-all' });
    const view = fx.controller.view();
    expect(view.pending?.action.kind).toBe('stop-all');
    expect(view.camera).toBe('on');
    expect(fx.sent.at(-1)?.action.kind).toBe('stop-all');
    fx.report(5, 9, {}); // stop-all 确认回执（seq=最新）
    expect(fx.controller.view().pending).toBeNull();
  });

  it('超过 65 秒未确认：pending 保留并标「结果未确认」（不显示成已停止）', () => {
    const fx = makeFixture();
    fx.attach();
    fx.send({ kind: 'camera-on' });
    fx.advance(65_001);
    const pending = fx.controller.view().pending;
    expect(pending?.action.kind).toBe('camera-on');
    expect(pending?.reason).toMatch(/结果未确认/);
  });

  it('送达失败（watcher 没了）按 409 报告，主播重新打开', () => {
    // sendToWatcher 返回 false 模拟订阅已不存在（离开事件还没送达）
    const failing = new LocalStageController({
      isWatchable: () => true,
      sendToWatcher: () => false,
      isOnAir: () => false,
    });
    const opened = failing.issueOpenCredential();
    const bound = failing.attach({ openToken: opened, watcherId: 'w' }, ORIGIN);
    failing.report({ reportToken: bound.reportToken, bindingId: bound.bindingId, seq: 0, reportSeq: 1, state: observed({}) });
    const { bindingId, revision } = failing.view();
    expect(() => failing.command(commandOf({ kind: 'camera-on' }, { bindingId, expectedRevision: revision }))).toThrow(/不再接收命令/);
  });

  it('禁用/窗口接管回收：发 stop-all、状态复位、原因写投影；已全关时不重发', () => {
    const fx = makeFixture();
    fx.attach();
    fx.send({ kind: 'camera-on' });
    fx.report(1, 1, { camera: 'on' });
    fx.controller.reclaim('本机音视频层已在运营后台禁用，设备已回收'); // seq2
    expect(fx.controller.view().reason).toMatch(/等待舞台窗口确认/); // 在途：中性等待文案
    fx.report(2, 3, {}); // stop-all 确认回执（seq2）：完成态文案
    const view = fx.controller.view();
    expect(view.camera).toBe('off');
    expect(view.mic).toBe('off');
    expect(view.monitor).toBe('off');
    expect(view.reason).toMatch(/禁用/);
    expect(fx.sent.at(-1)?.action.kind).toBe('stop-all');
    fx.controller.reclaim('再收一次'); // 无条件重发（投影可能滞后于舞台在途启动）；舞台侧幂等
    expect(fx.sent.filter((event) => event.action.kind === 'stop-all')).toHaveLength(2);
    expect(fx.controller.view().reason).toMatch(/等待舞台窗口确认/);
    fx.report(3, 4, {}); // 第二次回收的确认回执（seq3 = 第二次 reclaim）
    expect(fx.controller.view().reason).toBe('再收一次');
  });

  it('输出代次变化与开播清除试播：投影同步、视图按 isOnAir 即时收敛', () => {
    const fx = makeFixture();
    fx.attach();
    fx.send({ kind: 'trial-game' });
    fx.report(1, 1, { trial: { state: 'game' } });
    expect(fx.controller.view().trial.state).toBe('game');
    fx.controller.onOutputEpochChanged();
    expect(fx.controller.view().trial.state).toBe('idle');
    // 回执带试播但宿主已开播：投影不显示
    fx.send({ kind: 'trial-video' });
    fx.setOnAir(true);
    expect(fx.controller.view().trial.state).toBe('idle');
    fx.setOnAir(false);
    fx.report(2, 2, { trial: { state: 'video' } });
    fx.setOnAir(true);
    expect(fx.controller.view().trial.state).toBe('idle');
  });

  it('localStageFailure 把 controller 错误映射成固定状态码', () => {
    const error = new LocalStageError(409, '冲突');
    expect(localStageFailure(error)).toEqual({ status: 409, error: '冲突' });
    expect(localStageFailure(new Error('其他'))).toBeNull();
  });

  it('选麦失效只影响麦克风；重试后 stop-all 收全部历史流', () => {
    const fx = makeFixture();
    fx.attach();
    fx.send({ kind: 'camera-on' });
    fx.report(1, 1, { camera: 'on' });
    // 选中麦失效（枚举剔除）：宿主按当前有效集合拒绝（只影响麦克风，摄像头不动）
    fx.expectCommandError({ kind: 'mic-select', key: 'gone' }, {}, /已失效/);
    expect(fx.controller.view().camera).toBe('on');
    // 舞台侧拒绝失效键（pcMedia 层）→ 宿主收到 camera 仍 on、mic error 的回执（seq=最新已下发命令）
    fx.report(1, 2, { camera: 'on', mic: 'error', reason: '所选麦克风已失效：请在直播台重新选择' });
    const view = fx.controller.view();
    expect(view.camera).toBe('on');
    expect(view.mic).toBe('error');
    expect(view.reason).toMatch(/重新选择/);
    // 重试开启摄像头成功（新流覆盖引用）→ stop-all：宿主投影复位、stop-all 确认语义保持
    fx.send({ kind: 'stop-all' }); // seq 2
    fx.report(2, 3, { camera: 'off', mic: 'off' });
    expect(fx.controller.view().camera).toBe('off');
  });

  it('Stage.sendToWatcher 只送匹配 watcher；onSpeakerLeave 只对出声订阅触发', () => {
    const stage = new Stage();
    const got: string[] = [];
    const otherGot: string[] = [];
    stage.subscribe((event) => { if (event.type === 'local-stage-command') got.push(event.bindingId); }, true, 'owned-live-v1', 'w-target');
    stage.subscribe((event) => { if (event.type === 'local-stage-command') otherGot.push(event.bindingId); }, true, 'owned-live-v1', 'w-other');
    expect(stage.sendToWatcher('w-target', { type: 'local-stage-command', bindingId: 'b1', seq: 1, action: { kind: 'camera-on' } })).toBe(true);
    expect(got).toEqual(['b1']);
    expect(otherGot).toEqual([]);
    expect(stage.sendToWatcher('w-missing', { type: 'local-stage-command', bindingId: 'b1', seq: 2, action: { kind: 'stop-all' } })).toBe(false);
    const leaves: string[] = [];
    stage.onSpeakerLeave((watcherId) => leaves.push(watcherId));
    // 预览（非出声）离开不触发
    const stopPreview = stage.subscribe(() => {}, false, 'owned-live-v1', 'w-preview');
    stopPreview();
    expect(leaves).toEqual([]);
    const stopTarget = stage.subscribe(() => {}, true, 'owned-live-v1', 'w-target');
    stopTarget();
    expect(leaves).toEqual(['w-target']);
  });
});

/** 组装合法的舞台观察状态（缺省全关 + 默认麦克风列表） */
function observed(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    camera: 'off', mic: 'off', monitor: 'off',
    micOptions: { selected: 'default', items: [{ key: 'default', label: '默认麦克风' }] },
    trial: { state: 'idle' },
    ...overrides,
  };
}

/** LocalStageState 的只读形状引用（防投影字段漂移） */
export type { LocalStageState };
