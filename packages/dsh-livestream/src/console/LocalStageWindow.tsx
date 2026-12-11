/**
 * 直播台预览旁的唯一可控舞台入口（REQ-023 / FEAT-020-T002 主播入口整合）。
 * useLocalStageController 持有唯一一份「每秒状态轮询 + 打开窗口句柄」：预览旁的
 * 「打开舞台／回到舞台」和「本机音视频」设备卡共用同一控制器与连接状态。
 *
 * 打开保持用户手势内同步 window.open（防拦截）；同一时刻只允许一次打开在途（连续点击
 * 不产生多余窗口）；凭证签发失败或超时立即收尾空白窗口；绑定建立后入口只聚焦既有窗口，
 * 不再触发打开。关窗、连接中、已连接、打开失败的反馈都由当前状态与句柄现势推导，
 * 不残留旧提示；句柄随页面刷新丢失时不重开新窗口，只如实提示并刷新状态。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { LocalStageState } from '../shared/localStage';

/** owner 路由：GET 读状态投影，POST open 签发打开凭证，其余命令带 bindingId/expectedRevision */
export async function localStageApi<T>(path: 'GET' | 'POST', body?: unknown): Promise<T> {
  const res = await fetch('/api/dsh-livestream/local-stage', body === undefined
    ? { cache: 'no-store', signal: AbortSignal.timeout(10_000) }
    : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000) });
  const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
  if (!res.ok || data.ok === false) throw new Error(data.error ?? `HTTP ${res.status}`);
  return data as T;
}

/** 入口相位：closed 未打开、opening 打开在途、connecting 窗口已开未绑定、connected 已绑定、failed 上次打开失败 */
export type LocalStageEntryPhase = 'closed' | 'opening' | 'connecting' | 'connected' | 'failed';

export interface LocalStageController {
  /** 每秒刷新的宿主状态投影（GET /local-stage）；null = 尚未读到 */
  readonly state: LocalStageState | null;
  /** 轮询失败的可读原因（网络/HTTP） */
  readonly stateError: string;
  /** 由当前状态与句柄现势推导的入口相位 */
  readonly phase: LocalStageEntryPhase;
  /** 当前相位的唯一状态文案（关窗/断开用宿主权威 reason，失败用本次打开错误） */
  readonly statusText: string;
  /** 打开窗口句柄是否仍存活（回到舞台能否真正聚焦） */
  readonly handleAlive: boolean;
  /** 打开可控舞台（用户手势内调用）；同一时刻只允许一次在途，重复调用被忽略 */
  open(): void;
  /** 聚焦已打开的可控舞台窗口；句柄已失效时清句柄并立即刷新状态 */
  focus(): void;
}

export function useLocalStageController(): LocalStageController {
  const [state, setState] = useState<LocalStageState | null>(null);
  const [stateError, setStateError] = useState('');
  const [openBusy, setOpenBusy] = useState(false);
  const [openError, setOpenError] = useState('');
  const handleRef = useRef<Window | null>(null);
  const pollInFlight = useRef(false);
  const openInFlight = useRef(false);
  const activeRef = useRef(true);
  useEffect(() => () => { activeRef.current = false; }, []);

  const refresh = useCallback(async () => {
    if (pollInFlight.current) return;
    pollInFlight.current = true;
    try {
      const result = await localStageApi<{ localStage: LocalStageState }>('GET');
      if (activeRef.current) { setState(result.localStage); setStateError(''); }
    } catch (reason) {
      if (activeRef.current) setStateError((reason as Error).message || '读取本机音视频状态失败');
    } finally {
      pollInFlight.current = false;
    }
  }, []);

  // 状态沿直播台现有刷新节奏每秒读取（GET 是纯只读投影）；顺带做关窗检测：
  // 句柄死了就清掉并立即刷新，绑定随 SSE 拆链由服务端清除，入口回到「打开舞台」
  useEffect(() => {
    void refresh();
    const timer = setInterval(() => {
      if (handleRef.current?.closed) handleRef.current = null;
      void refresh();
    }, 1_000);
    return () => { activeRef.current = false; clearInterval(timer); };
  }, [refresh]);

  const open = useCallback(() => {
    if (openInFlight.current) return; // 连续点击：同一时刻只允许一次打开在途（同一窗口）
    // 点击时同步 window.open（保持在用户手势内，防拦截），签发成功后再断开 opener 并导航。
    // popup features：舞台是「单独的浏览器窗口」而非同窗口新标签（契约口径；用户手势内不被拦截）
    // 句柄仍存活但绑定已失效（如旧版本遗留的孤儿窗口）：复用同一窗口导航到新地址重绑，不产生多余窗口。
    const existing = handleRef.current;
    const reusable = !!existing && !existing.closed;
    const handle = reusable ? existing : window.open('about:blank', '_blank', 'popup,width=960,height=720');
    if (!handle) {
      setOpenError('弹窗被浏览器拦截：请允许弹窗后重试。');
      return;
    }
    handleRef.current = handle; // 唯一句柄：回到舞台聚焦与关窗检测都靠它
    openInFlight.current = true;
    setOpenBusy(true);
    setOpenError(''); // 新一次尝试开始，清除上一次失败提示
    void (async () => {
      try {
        const result = await localStageApi<{ url: string }>('POST', { action: 'open' });
        handle.opener = null; // 断开与直播台窗口的 opener 关联后再导航
        handle.location.href = result.url;
      } catch (reason) {
        if (!reusable) handle.close(); // 复用的既有窗口不关：签发失败只是导航不成，窗口留着可重试
        const error = reason as Error;
        setOpenError(error.name === 'TimeoutError' ? '打开凭证签发超时：请重试。' : (error.message || '打开失败：请重试。'));
      } finally {
        openInFlight.current = false;
        setOpenBusy(false);
      }
    })();
  }, []);

  const focus = useCallback(() => {
    const handle = handleRef.current;
    if (handle && !handle.closed) {
      handle.focus();
      return;
    }
    // 句柄已失效（关窗，或直播台页面刷新后丢失）：不重开新窗口，清句柄并立即取最新绑定状态
    if (handle) handleRef.current = null;
    void refresh();
  }, [refresh]);

  const handleAlive = !!handleRef.current && !handleRef.current.closed;
  const phase: LocalStageEntryPhase = openBusy ? 'opening'
    : state?.bindingId ? 'connected'
    : handleAlive ? 'connecting'
    : openError ? 'failed'
    : 'closed';
  const statusText = phase === 'opening' ? '正在打开可控舞台…'
    : phase === 'connecting' ? '舞台窗口连接中：等它绑定并回一次状态…'
    : phase === 'connected' ? (state!.ready ? '已连接' : '已连接：等舞台窗口就绪确认…')
    : phase === 'failed' ? openError
    : (state?.reason ?? '');

  return { state, stateError, phase, statusText, handleAlive, open, focus };
}

/**
 * 预览旁的唯一入口：未绑定显示「打开舞台」（默认打开并绑定可控舞台），
 * 已绑定显示「回到舞台」（聚焦同一窗口）。旁边一条状态文案反映关窗／连接中／已连接／失败。
 */
export function StageWindowEntry({ controller }: { controller: LocalStageController }) {
  const bound = !!controller.state?.bindingId;
  const title = bound
    ? (controller.handleAlive ? '聚焦已打开的可控舞台窗口' : '窗口句柄已随直播台页面刷新丢失：请在浏览器里直接切换到舞台窗口，或关闭它后从这里重新打开')
    : (controller.handleAlive ? '舞台窗口还开着但已不受控：点这里在原窗口重新绑定，不另开新窗口' : '打开一个可由直播台控制的独立舞台窗口（设备权限在那个窗口处理）');
  return (
    <span className="dl-stage-entry">
      <button
        type="button"
        id="local-stage-entry"
        className={bound ? 'dl-stage-focus' : ''}
        disabled={controller.phase === 'opening'}
        title={title}
        onClick={() => (bound ? controller.focus() : controller.open())}
      >{bound ? '回到舞台' : '打开舞台'}</button>
      {controller.statusText && <em className={`dl-stage-status dl-stage-${controller.phase}`}>{controller.statusText}</em>}
    </span>
  );
}
