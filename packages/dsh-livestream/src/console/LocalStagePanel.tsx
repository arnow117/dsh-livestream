/**
 * 直播台「本机音视频」与「本地试播」卡片（REQ-023 / FEAT-020-T002）：
 * 紧邻「主题」卡片放在 dl-monitor 内。设备启停、选择麦克风、本机监听、全部停止和
 * 本地试播都从直播台发起；独立舞台窗口负责出画、出声与浏览器设备授权。
 * 入口整合后连接状态与打开句柄由预览旁的唯一控制器持有（useLocalStageController），
 * 这里只复用其连接状态；卡片可将焦点移到预览旁的唯一「打开舞台」入口。
 * 命令带 expectedRevision 做乐观并发。
 */
import React, { useEffect, useRef, useState } from 'react';
import { localStageApi, type LocalStageController } from './LocalStageWindow';
import type { LocalStageAction, LocalStageState, LocalStageTrialState } from '../shared/localStage';

const DEVICE_TEXT: Record<string, string> = { off: '未开始', starting: '等待授权', on: '已开启', error: '可重试' };
const MONITOR_TEXT: Record<string, string> = { off: '关闭', 'needs-audio-unlock': '等舞台解锁', on: '已开启', error: '错误' };
const TRIAL_TEXT: Record<LocalStageTrialState, string> = { idle: '未开始', loading: '加载中', video: '视频示例播放中', game: '游戏示例播放中', error: '失败' };

export function LocalStagePanel({ controller, onAir, stageAvailable }: { controller: LocalStageController; onAir: boolean; stageAvailable: boolean }) {
  const state = controller.state;
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const activeRef = useRef(true);
  useEffect(() => () => { activeRef.current = false; }, []);

  if (!state) {
    return (
      <>
        <Style />
        <section className="dls-card" aria-label="本机音视频">
          {controller.stateError
            ? <p className="dls-error" role="alert">读取本机音视频状态失败：{controller.stateError}。正在重试…</p>
            : <p className="dls-hint">正在读取本机音视频状态…</p>}
        </section>
      </>
    );
  }

  const bound = !!state.bindingId;
  const trialBusy = state.pending?.action.kind.startsWith('trial-');

  const command = async (action: LocalStageAction) => {
    if (!bound) return;
    setBusy(true);
    setError('');
    // 乐观并发：状态投影每秒刷新，动作间隙可能落后。409「状态已更新」时拉取最新状态重试一次；
    // 绑定已换/已断则如实报错（重试只对同一绑定做一次）。
    const send = async (revision: number) => localStageApi('POST', {
      bindingId: state.bindingId,
      expectedRevision: revision,
      requestId: crypto.randomUUID(),
      action,
    });
    try {
      try {
        await send(state.revision);
      } catch (reason) {
        if (!/状态已更新/.test((reason as Error).message)) throw reason;
        const fresh = await localStageApi<{ localStage: LocalStageState }>('GET');
        if (!activeRef.current) throw reason;
        if (fresh.localStage.bindingId !== state.bindingId) throw reason;
        await send(fresh.localStage.revision);
      }
    } catch (reason) {
      const message = (reason as Error)?.name === 'TimeoutError'
        ? '操作结果未确认（响应超时）：可重试或先全部停止'
        : (reason as Error).message;
      setError(message);
    } finally {
      setBusy(false);
    }
  };

  const device = (label: string, phase: 'off' | 'starting' | 'on' | 'error', reason: string | undefined, onStart: () => void, onStop: () => void, disabled: boolean, extra?: React.ReactNode) => (
    <div className="dls-device" data-state={phase}>
      <span className="dls-device-name">{label}</span>
      <em className={`dls-state dls-state-${phase}`}>{DEVICE_TEXT[phase]}</em>
      {phase === 'off' && <button disabled={busy || disabled} onClick={onStart}>开启</button>}
      {phase === 'on' && <button disabled={busy} onClick={onStop}>停止</button>}
      {phase === 'starting' && <><span className="dls-hint">在舞台窗口处理浏览器的询问…</span><button disabled={busy} onClick={onStop}>取消</button></>}
      {phase === 'error' && <><button disabled={busy || disabled} onClick={onStart}>重试</button>{reason && <span className="dls-error" role="alert">{reason}</span>}</>}
      {extra}
    </div>
  );

  const trialControls = (
    <div className="dls-row">
      <button disabled={busy || !bound || !state.ready || onAir || trialBusy} onClick={() => void command({ kind: 'trial-video' })}>视频布局</button>
      <button disabled={busy || !bound || !state.ready || onAir || trialBusy} onClick={() => void command({ kind: 'trial-game' })}>游戏布局</button>
      <button disabled={busy || !bound || state.trial.state === 'idle'} onClick={() => void command({ kind: 'trial-exit' })}>退出试播</button>
      <em className={`dls-state dls-trial-${state.trial.state}`}>{TRIAL_TEXT[state.trial.state]}</em>
      {state.trial.reason && <span className="dls-error" role="alert">{state.trial.reason}</span>}
    </div>
  );

  return (
    <>
      <Style />
      <section className="dls-card" aria-label="本机音视频">
        <div className="dls-head">
          <h3>本机音视频</h3>
          <em className={bound ? 'dls-bound' : 'dls-unbound'}>{bound ? '可控舞台已连接' : '未连接可控舞台'}</em>
        </div>
        {!bound && (stageAvailable
          ? <button className="dls-locate" type="button" onClick={() => {
            const entry = document.getElementById('local-stage-entry');
            entry?.scrollIntoView({ block: 'center' });
            entry?.focus({ preventScroll: true });
          }}>前往打开舞台</button>
          : <p className="dls-hint">舞台地址暂不可用，请检查连接后重试。</p>)}
        {bound && !state.ready && <p className="dls-hint" role="status">舞台窗口连接中：等它回一次状态后即可操作（设备与试播暂时不可用）…</p>}
        {bound && (
          <>
            {device('摄像头', state.camera, state.reason ?? undefined, () => void command({ kind: 'camera-on' }), () => void command({ kind: 'camera-off' }), !state.ready)}
            <div className="dls-device" data-state={state.mic}>
              <span className="dls-device-name">麦克风</span>
              <em className={`dls-state dls-state-${state.mic}`}>{DEVICE_TEXT[state.mic]}</em>
              <select
                aria-label="选择麦克风"
                value={state.micOptions.selected}
                disabled={busy || !state.ready || state.mic === 'starting' || state.mic === 'on'}
                onChange={(e) => {
                  // 选中当前项不算操作（React 对同一值也发 change 事件）
                  if (e.target.value === state.micOptions.selected) return;
                  void command({ kind: 'mic-select', key: e.target.value });
                }}
              >
                {state.micOptions.items.map((item) => <option key={item.key} value={item.key}>{item.label}</option>)}
              </select>
              {state.mic === 'off' && <button disabled={busy || !state.ready || state.camera !== 'on'} onClick={() => void command({ kind: 'mic-on' })}>开启</button>}
              {state.mic === 'on' && <button disabled={busy} onClick={() => void command({ kind: 'mic-off' })}>关闭</button>}
              {state.mic === 'starting' && <span className="dls-hint">在舞台窗口处理浏览器的询问…</span>}
              {state.mic === 'error' && <button disabled={busy || !state.ready || state.camera !== 'on'} onClick={() => void command({ kind: 'mic-on' })}>重试</button>}
              {/* 选中麦失效后的显式重选确认（P1-6）：重选门是独立投影（micOptions.needsReselect），
                  不寄生全局 reason——并发试播失败改写 reason 时入口不得消失；投影已回落默认项，
                  select 同值不再发 change，必须给独立确认入口（只剩默认项时也能恢复） */}
              {state.micOptions.needsReselect && (
                <button disabled={busy || !state.ready} onClick={() => void command({ kind: 'mic-select', key: 'default' })}>确认使用默认麦克风</button>
              )}
              {state.mic === 'error' && state.reason && <span className="dls-error" role="alert">{state.reason}</span>}
              {state.mic === 'off' && state.camera !== 'on' && <span className="dls-hint">先开摄像头再开麦克风</span>}
              {state.mic === 'on' && (
                <span className="dls-row dls-monitor">
                  <em className={`dls-state dls-state-${state.monitor}`}>监听{MONITOR_TEXT[state.monitor]}</em>
                  {state.monitor === 'off' && <button disabled={busy || !state.ready} onClick={() => void command({ kind: 'monitor-on' })}>开监听</button>}
                  {state.monitor === 'on' && <button disabled={busy || !state.ready} onClick={() => void command({ kind: 'monitor-off' })}>关监听</button>}
                  {state.monitor === 'needs-audio-unlock' && <span className="dls-hint">浏览器拦住了出声：到舞台窗口点「开启声音」。</span>}
                </span>
              )}
            </div>
            {(state.camera !== 'off' || state.mic !== 'off' || state.pending) && (
              <div className="dls-row">
                <button disabled={busy || !state.ready} onClick={() => void command({ kind: 'stop-all' })}>全部停止</button>
                {state.pending && <span className="dls-hint" role="status">{state.pending.reason}</span>}
              </div>
            )}
            {state.reason && <p className="dls-hint" role="status">{state.reason}</p>}
            <p className="dls-hint">画面和声音只在舞台窗口显示，不进入直播推流，也不会被保存。</p>
          </>
        )}
        {controller.stateError && <p className="dls-error" role="alert">{controller.stateError}</p>}
        {error && <p className="dls-error" role="alert">{error}</p>}
      </section>
      <section className="dls-card" aria-label="本地试播">
        <div className="dls-head"><h3>本地试播</h3></div>
        {trialControls}
        <p className="dls-hint">这里用本地示例检查布局；实际窗口游戏由 OBS 捕获游戏窗口并合成。试播在独立舞台窗口进行，只有未开播时可用。</p>
        {!bound && <p className="dls-hint">连接可控舞台后可试播。</p>}
        {onAir && <p className="dls-hint">开播后不能试播。</p>}
      </section>
    </>
  );
}

/** 卡片样式：跟 DSH 的亮/暗变量走，dls- 前缀不与既有 dl- 类冲突 */
function Style() {
  return (
    <style>{`
.dls-card{border:1px solid var(--dl-line);border-radius:14px;background:var(--dl-surface);padding:10px 14px;margin-top:12px;display:grid;gap:8px}
.dls-head{display:flex;align-items:baseline;gap:10px}
.dls-head h3{margin:0;font-size:14px}
.dls-bound{color:var(--dl-ok,#2a8f6d);font-size:12px;font-style:normal}
.dls-unbound{color:var(--dl-warn,#b9822b);font-size:12px;font-style:normal}
.dls-row{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.dls-device{display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:4px 0;border-top:1px dashed var(--dl-line)}
.dls-device-name{min-width:52px;font-weight:600}
.dls-state{font-size:12px;font-style:normal;min-width:52px}
.dls-state-on,.dls-trial-video,.dls-trial-game{color:var(--dl-ok,#2a8f6d)}
.dls-state-starting,.dls-state-needs-audio-unlock,.dls-trial-loading{color:var(--dl-warn,#b9822b)}
.dls-state-error,.dls-trial-error,.dls-error{color:var(--dl-bad,#b3423f)}
.dls-error{font-size:12px}
.dls-hint{font-size:12px;opacity:.75;margin:0}
.dls-monitor{border:0;padding:0}
.dls-card button{cursor:pointer}
.dls-card .dls-locate{justify-self:start}
.dls-card button:disabled{cursor:not-allowed;opacity:.55}
    `}</style>
  );
}
