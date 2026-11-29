import React, { useState } from 'react';
import type { WorkbenchAction, WorkbenchView } from '../shared/workbench';

const stateText: Record<string, string> = {
  ready: '已就绪', not_ready: '未就绪', unknown: '状态未确认',
  stopped: '已停止', starting: '启动中', running: '运行中', stopping: '停止中',
  failed: '失败', missing: '缺失', preparing: '准备中', settled: '已结束',
};
const label = (state: string) => stateText[state] ?? state;

/** 弹幕段的真实状态（由 Console 用房间控制与订阅状态算出）。 */
export interface DanmakuSegmentView {
  label: string;
  detail: string | null;
  connected: boolean;
  failed: boolean;
  connecting: boolean;
  connectDisabled?: boolean;
}

/** 本地舞台段的真实状态。 */
export interface StageSegmentView {
  onAir: boolean;
  preparing: boolean;
  startable: boolean;
  stageUrl: string;
}

export function WorkbenchPanel({ view, roomSavedId, voiceLabel, danmaku, stage, locateRoom, onDanmakuAction, onEndShow, refresh, disabled, onBusyChange }: {
  view: WorkbenchView;
  /** 已保存的抖音房间号（空串表示还没保存） */
  roomSavedId: string;
  /** 声音段的实际状态文案（待准备/已就绪/已过期/待核对） */
  voiceLabel: string;
  danmaku: DanmakuSegmentView;
  stage: StageSegmentView;
  locateRoom: () => void;
  onDanmakuAction: (kind: 'connect' | 'disconnect') => void;
  onEndShow: () => void;
  refresh: () => Promise<void>;
  disabled: boolean;
  onBusyChange: (busy: boolean) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [pending, setPending] = useState<'room' | 'voice' | null>(null);
  const action = async (value: WorkbenchAction): Promise<boolean> => {
    setBusy(true); onBusyChange(true); setMessage('');
    setPending(value === 'check-room' ? 'room' : value === 'check-voice' || value === 'prepare-voice' ? 'voice' : null);
    try {
      const response = await fetch('/api/dsh-livestream/workbench', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: value }) });
      const result = await response.json().catch(() => ({ error: `HTTP ${response.status}` }));
      if (!response.ok || result.ok === false) throw new Error(result.error || `HTTP ${response.status}`);
      await refresh();
      return true;
    } catch (error) { setMessage((error as Error).message || '操作失败'); return false; }
    finally { setBusy(false); onBusyChange(false); setPending(null); }
  };
  // 准备声音：先把独占语音服务跑起来，紧接着用当前配置真实试音，段上直接看到「已就绪」。
  const voiceAction = () => (async () => {
    if (!voiceRunning && !(await action('prepare-voice'))) return;
    await action('check-voice');
  })();
  const locked = disabled || busy;
  const voiceRunning = view.services.voice.state === 'running';
  const roomChecked = view.room.state === 'ready' && !!view.room.roomId;
  const roomLabel = !roomSavedId ? '未保存' : roomChecked ? '已核对' : view.room.state === 'unknown' ? '待核对' : view.room.reason ? '未就绪' : '已保存 · 待核对';
  const stageLabel = !roomSavedId ? '待保存房间' : stage.onAir ? '已开始' : stage.preparing ? '正在准备' : stage.startable ? '可开始' : '待准备';
  return <section className="dl-workbench" aria-labelledby="workbench-title">
    <h2 id="workbench-title">直播台准备</h2>
    {/* DEC-006 四段自检状态条：桌面横排，窄屏折行；每段是当前真实状态和此刻能做的事。 */}
    <div className="dl-checkline" aria-label="直播自检状态">
      <div className="dl-seg">
        <span className="dl-seg-name">房间</span>
        <strong>{pending === 'room' ? '检查中' : roomLabel}</strong>
        {view.room.reason && roomSavedId && <p className="dl-hint">{view.room.reason}</p>}
        <div className="dl-row">
          {!roomSavedId
            ? <button type="button" disabled={locked} onClick={locateRoom}>去填写房间号</button>
            : <>
              <button type="button" disabled={locked} onClick={() => void action('check-room')}>{roomChecked ? '重新检查房间' : '检查房间'}</button>
              <a className="dl-seg-link" href={`https://live.douyin.com/${roomSavedId}`} target="_blank" rel="noreferrer">打开抖音直播间</a>
            </>}
        </div>
      </div>
      <div className="dl-seg">
        <span className="dl-seg-name">声音</span>
        <strong>{pending === 'voice' ? '检查中' : voiceLabel}</strong>
        {view.voice.reason && view.voice.state !== 'ready' && <p className="dl-hint">{view.voice.reason}</p>}
        <div className="dl-row">
          <button type="button" disabled={locked} onClick={() => void voiceAction()}>{voiceRunning ? '重查声音' : '准备声音'}</button>
        </div>
      </div>
      <div className="dl-seg">
        <span className="dl-seg-name">本地舞台</span>
        <strong>{stageLabel}</strong>
        {!roomSavedId && <p className="dl-hint">先在下方保存抖音房间号</p>}
        {roomSavedId && !stage.onAir && stage.startable && <p className="dl-hint">点上方「开始本地舞台」（会自动准备声音）</p>}
        <div className="dl-row">
          {stage.onAir && <>
            {stage.stageUrl && <a className="dl-seg-link" href={stage.stageUrl} target="_blank" rel="noreferrer">打开舞台</a>}
            <button type="button" disabled={locked} onClick={onEndShow}>结束</button>
          </>}
        </div>
      </div>
      <div className="dl-seg">
        <span className="dl-seg-name">弹幕</span>
        <strong>{danmaku.label}</strong>
        {danmaku.detail && <p className="dl-hint">{danmaku.detail}</p>}
        <div className="dl-row">
          {danmaku.connected || danmaku.connecting
            ? <button type="button" disabled={locked} onClick={() => onDanmakuAction('disconnect')}>{danmaku.connecting ? '取消连接' : '断开订阅'}</button>
            : <button type="button" disabled={locked || !roomSavedId || danmaku.connectDisabled} onClick={() => onDanmakuAction('connect')}>{danmaku.failed ? '重试连接' : '连接弹幕'}</button>}
        </div>
      </div>
    </div>
    <details><summary>安装、资源与原操作详情</summary>
      <p>安装版本：{view.candidate?.version ?? '未安装'} · {view.candidate?.id ?? '请先运行安装入口'}</p>
      {Object.values(view.services).map((service) => <p key={service.id}>{service.id === 'collector' ? '采集服务' : '语音服务'}：{label(service.state)} {service.version ?? ''} {service.reason ?? ''} {service.nextStep ?? ''}</p>)}
      {view.assets.map((asset) => <p key={asset.id}>{asset.id === 'browser' ? '浏览器' : '语音模型'}：{label(asset.state)} {asset.reason ?? ''} {asset.nextStep ?? ''}</p>)}
      {view.operations.map((operation) => <p key={operation.opId}>原操作 {operation.kind}：{label(operation.state)} {operation.detail ?? ''}</p>)}
      <div className="dl-row">
        <button type="button" disabled={locked} onClick={() => void action('prepare')}>检查安装资源</button>
        <button type="button" disabled={locked} onClick={() => void action('stop-services')}>停止服务</button>
      </div>
    </details>
    {message && <p role="status">{message}</p>}
  </section>;
}
