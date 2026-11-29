import React, { useEffect, useId, useRef, useState } from 'react';
import { isRegistrationConfigured, type PublicChatSettings } from './settings';
import { registrationPolicy, renderRegistrationReply } from './registrationPolicy';
import type { FrozenGrantSnapshot } from './frozenGrant';
import type { RecoveryFact } from './recoveryFacts';

interface Props {
  saved: PublicChatSettings;
  targetKey: string;
  onSave(settings: PublicChatSettings): Promise<void>;
  onView(): Promise<PublicChatView>;
  onAction(input: Record<string, unknown>): Promise<{ ok?: boolean; reason?: string; result?: { status: string; reason?: string } }>;
}

export interface PublicChatView {
  available: boolean;
  historyAvailable?: boolean;
  starting: boolean;
  transportKind?: 'frozen_http' | 'session_http';
  liveConnected?: boolean;
  login?: { state: 'idle' | 'starting' | 'waiting' | 'confirmation_required' | 'authenticated' | 'cancelled' | 'failed' | 'expired';
    attemptId?: string; revision: number; qrDataUrl?: string; principalUid?: string; bindingRef?: string; reason?: string } | null;
  hold: boolean;
  singleTrial?: { captureId: string | null; busy: boolean; consumed: boolean };
  registration?: { dispatching: boolean; cooldownRemainingMs: number; settingsRevision: number | null;
    last: { requestId: string; state: string } | null; lastSkip: { reason: string; atMs: number } | null;
    counts: { attempts: number; succeeded: number; unknown: number } };
  grant: { grantId: string } | null;
  identity: { accountRecordId: string; roomId: string; principalUid: string | null; platformRoomId: string | null; qualified: boolean } | null;
  messages: Array<{ requestId: string; sourceKey: string; state: string; textDigest: string; createdAtMs: number;
    writeAttempted: boolean; executionEnded: boolean; senderProcessNonce: string; requestHash: string;
    helperPayloadHash: string; autoEvent: { rawId: string; rawType: string } | null;
    facts: RecoveryFact[]; factsRevision: number; factsDigest: string;
    conflicts: Array<{ reason: string; factId: string | null; controlId: string | null }>;
    terminalEvidence: { joinedAtMs: number; firstWriteAttemptAtMs: number | null } | null;
    recovery: { state: string; controlId: string | null }; grant: FrozenGrantSnapshot }>;
  controls: Array<{ id: string; kind: string; historicalState: string; adoptedInCurrentInstance: boolean }>;
}

function copySettings(settings: PublicChatSettings): PublicChatSettings {
  return { ...settings, drafts: { ...settings.drafts }, registration: { ...settings.registration } };
}

/** 保存配置只写宿主设置；资格与授权需要单独的主人操作。 */
export function PublicChatSettingsPanel({ saved, targetKey, onSave, onView, onAction }: Props) {
  const [draft, setDraft] = useState(() => copySettings(saved));
  const [dirty, setDirty] = useState(false);
  const [pending, setPending] = useState(false);
  const [pendingKind, setPendingKind] = useState<string | null>(null);
  const [message, setMessage] = useState('');
  const sequence = useRef(0);
  const actionPending = useRef(false);
  const viewSequence = useRef(0);
  const currentTarget = useRef(targetKey);
  currentTarget.current = targetKey;
  const request = useRef<{ text: string; id: string } | null>(null);
  const [view, setView] = useState<PublicChatView | null>(null);
  const prefix = useId();

  useEffect(() => {
    if (!dirty && !pending) setDraft(copySettings(saved));
  }, [saved, dirty, pending]);

  useEffect(() => {
    ++viewSequence.current;
    request.current = null;
    setView(null);
  }, [targetKey]);

  useEffect(() => {
    let active = true;
    const refresh = async () => {
      if (actionPending.current) return;
      const revision = ++viewSequence.current;
      const target = currentTarget.current;
      try {
        const next = await onView();
        if (active && target === currentTarget.current && !actionPending.current && revision === viewSequence.current) setView(next);
      } catch {
        if (active && target === currentTarget.current && revision === viewSequence.current) setMessage('公屏状态读取失败');
      }
    };
    void refresh();
    const timer = window.setInterval(() => void refresh(), 1000);
    return () => { active = false; window.clearInterval(timer); };
  }, [onView]);

  async function act(action: string, fields: Record<string, unknown> = {}) {
    if (actionPending.current || pending) return;
    actionPending.current = true;
    ++viewSequence.current;
    const target = currentTarget.current;
    setPending(true);
    setPendingKind(action);
    try {
      let input: Record<string, unknown> = { action, ...fields };
      if (action === 'send') {
        if (!request.current || request.current.text !== draft.drafts.manual) {
          request.current = { text: draft.drafts.manual, id: crypto.randomUUID() };
        }
        input = { action, requestId: request.current.id, text: draft.drafts.manual };
      }
      const result = await onAction(input);
      const next = await onView();
      if (target !== currentTarget.current) return;
      setView(next);
      setMessage(result.ok === false ? `操作未完成：${result.reason ?? '暂不可用'}`
        : result.result?.status === 'rejected' ? `发送未受理：${result.result.reason ?? '不可用'}`
        : action === 'send' ? '已提交，等待实际请求结果' : '操作已完成，请核对状态');
    } catch {
      if (target === currentTarget.current) setMessage('操作未完成，请核对状态；草稿仍保留');
    } finally {
      actionPending.current = false;
      setPendingKind(null);
      setPending(false);
    }
  }

  async function cancelSingleTrial() {
    if (pendingKind !== 'authorize-single') {
      await act('revoke');
      return;
    }
    const target = currentTarget.current;
    try {
      const result = await onAction({ action: 'revoke' });
      if (target === currentTarget.current) {
        setMessage(result.ok === false ? '撤权未完成，请核对状态' : '已请求撤权，请核对原操作');
      }
    } catch {
      if (target === currentTarget.current) setMessage('撤权未完成，请核对原操作');
    }
  }

  async function enableReplies() {
    if (actionPending.current || pending) return;
    actionPending.current = true;
    ++viewSequence.current;
    const target = currentTarget.current;
    setPending(true);
    try {
      const attached = await onAction({ action: 'maintain' });
      if (attached.ok === false) {
        if (target === currentTarget.current) setMessage(`直播房间尚未就绪：${attached.reason ?? '暂不可用'}`);
        return;
      }
      let connected: PublicChatView | null = null;
      for (let attempt = 0; attempt < 20 && target === currentTarget.current; attempt++) {
        connected = await onView();
        if (connected.identity?.platformRoomId) break;
        await new Promise<void>((resolve) => window.setTimeout(resolve, 250));
      }
      if (target !== currentTarget.current) return;
      if (!connected?.identity?.platformRoomId) {
        setMessage('等待直播房间证明，请稍后重试');
        return;
      }
      const checked = await onAction({ action: 'qualify' });
      if (checked.ok === false) {
        if (target === currentTarget.current) setMessage(`账号核查未完成：${checked.reason ?? '暂不可用'}`);
        return;
      }
      const authorized = await onAction({ action: 'authorize' });
      const next = await onView();
      if (target !== currentTarget.current) return;
      setView(next);
      setMessage(authorized.ok === false ? `未开启回复：${authorized.reason ?? '暂不可用'}` : '本次公屏回复已开启');
    } catch {
      if (target === currentTarget.current) setMessage('未能开启回复，请核对状态');
    } finally {
      actionPending.current = false;
      setPending(false);
    }
  }

  async function save() {
    if (pending) return;
    const current = ++sequence.current;
    const target = currentTarget.current;
    const value = copySettings(draft);
    setPending(true);
    setMessage('正在保存公屏设置');
    try {
      await onSave(value);
      if (sequence.current === current && target === currentTarget.current) {
        setDirty(false);
        setMessage('设置已保存；尚未核查或授权发送');
      }
    } catch {
      if (sequence.current === current && target === currentTarget.current) setMessage('保存失败，草稿仍保留');
    } finally {
      if (sequence.current === current) setPending(false);
    }
  }

  const switches = [
    ['enabled', '启用公屏发送'],
    ['reply', '允许当前公屏事件的 Agent 回复'],
    ['welcome', '欢迎观众进场'],
    ['thanks', '感谢礼物'],
  ] as const;

  return (
    <section className="dl-field dl-public-chat" aria-labelledby={`${prefix}-title`}>
      <h3 id={`${prefix}-title`}>公屏文字</h3>
      <p className="dl-hint">保存不会登录、连接或授权发送。发送账号和房间由受信部署及当前房间决定。</p>
      {switches.map(([key, label]) => (
        <label key={key}>
          <input
            type="checkbox"
            checked={draft[key]}
            disabled={pending}
            onChange={(event) => {
              setDraft((previous) => ({ ...previous, [key]: event.target.checked }));
              setDirty(true);
            }}
          />
          {' '}{label}
        </label>
      ))}
      <label htmlFor={`${prefix}-manual`}>手动文字草稿</label>
      <textarea
        id={`${prefix}-manual`}
        value={draft.drafts.manual}
        disabled={pending}
        onChange={(event) => {
          setDraft((previous) => ({ ...previous, drafts: { manual: event.target.value } }));
          setDirty(true);
        }}
      />
      <button type="button" disabled={pending || !dirty} onClick={() => void save()}>保存公屏设置</button>
      {registrationPolicy.shareUrl === '' ? (
        <div className="dl-field" aria-labelledby={`${prefix}-registration-title`}>
          <h4 id={`${prefix}-registration-title`}>报名链接回复（本构建不可用）</h4>
          <p className="dl-hint">公开版不提供报名链接回复：本构建未内置固定报名入口，也不支持自定义链接；不会自动回复报名问询，也不会发送空文案或示例、占位链接。</p>
        </div>
      ) : (
      <div className="dl-field" aria-labelledby={`${prefix}-registration-title`}>
        <h4 id={`${prefix}-registration-title`}>报名链接回复（独立开关，默认关闭）</h4>
        <p className="dl-hint">观众明确询问报名/登记入口时，对该事件自动回复一次固定文案；同一房间每次开始发送后冷却 60 秒，冷却内与忙/限流时直接跳过，不排队补发。</p>
        <p className="dl-hint">固定文案原样包含完整链接，不插入观众信息、不改短链：<code style={{ overflowWrap: 'anywhere' }}>{renderRegistrationReply()}</code></p>
        <label>
          <input
            type="checkbox"
            checked={isRegistrationConfigured(draft.registration)}
            disabled={pending}
            onChange={(event) => {
              // 打开即按唯一固定策略补齐入口；关闭只停用开关，保留原入口数据，重新打开无需再配置。
              setDraft((previous) => ({ ...previous, registration: event.target.checked
                ? { enabled: true, shareUrl: registrationPolicy.shareUrl }
                : { enabled: false, shareUrl: previous.registration.shareUrl } }));
              setDirty(true);
            }}
          />
          {' '}对当前直播间的报名问询回复固定链接（仍需单独核查与授权发送）
        </label>
        <p className="dl-hint">开关打开即使用唯一固定问卷链接，无需另行配置入口。保存只更新配置；开关或总开关变化后，请重新核查发送账号和房间，再授权登记回复。登记单条试用最多回复一条。登记持续授权按冷却规则处理后续新问询。普通公屏授权只用于普通回复。</p>
        {view?.registration && <p>登记状态：{view.registration.dispatching ? '原请求发送中，暂不能修改登记设置' : view.registration.cooldownRemainingMs > 0 && isRegistrationConfigured(draft.registration) ? `冷却中，约剩 ${Math.ceil(view.registration.cooldownRemainingMs / 1000)} 秒` : isRegistrationConfigured(draft.registration) ? '已配置，等待核查、授权与真实问询' : '未配置或已关闭'}；登记发送 {view.registration.counts.attempts} 次（接口成功回执 {view.registration.counts.succeeded}，结果未知 {view.registration.counts.unknown}）</p>}
        {view?.registration?.lastSkip && <p>最近登记跳过：{view.registration.lastSkip.reason}</p>}
        {view?.registration?.last && <p>最近登记原请求：{view.registration.last.requestId} / {view.registration.last.state === 'api_reported_success' ? '接口返回成功码，观众未核对' : view.registration.last.state === 'unknown' ? '结果未知，需核对原请求' : view.registration.last.state}</p>}
      </div>
      )}

      <p>发送服务：{view?.available ? '已装配' : '不可用'}</p>
      <p>历史：{view?.historyAvailable ? '可读取' : '不可用'}</p>
      {view?.transportKind === 'session_http' ? <>
        <p>发送账号：{view.login?.principalUid ?? '尚未登录'}；房间：{view.identity?.roomId ?? '等待读取'}</p>
        <p>登录状态：{view.login?.state === 'waiting' ? '请使用本人手机扫码' : view.login?.state === 'confirmation_required' ? '请核对账号和房间' :
          view.login?.state === 'authenticated' ? (view.identity?.platformRoomId ? '已确认，直播连接已就绪' : '账号已确认，等待直播连接') :
          view.login?.state === 'starting' ? '正在准备二维码' : view.login?.state === 'failed' || view.login?.state === 'expired' ? '登录未完成，请重试' : '尚未登录'}</p>
        {view.login?.state === 'waiting' && view.login.qrDataUrl && <img src={view.login.qrDataUrl} alt="使用本人手机扫描登录二维码" />}
        <div className="dl-row">
          <button type="button" disabled={pending || view.starting || ['starting', 'waiting', 'confirmation_required', 'authenticated'].includes(view.login?.state ?? '')}
            onClick={() => void act('login-start')}>登录发送账号</button>
          {view.login?.attemptId && ['starting', 'waiting', 'confirmation_required', 'authenticated'].includes(view.login.state) &&
            <button type="button" disabled={pending} onClick={() => void act('login-cancel', { attemptId: view.login!.attemptId, revision: view.login!.revision })}>
              {view.login.state === 'authenticated' ? '退出发送账号' : '取消登录'}
            </button>}
          {view.login?.state === 'confirmation_required' && view.login.bindingRef &&
            <button type="button" disabled={pending} onClick={() => void act('confirm-session', { bindingRef: view.login!.bindingRef })}>确认账号和房间</button>}
          <button type="button" disabled={pending || !saved.enabled || view.login?.state !== 'authenticated' || !view.liveConnected || !!view.hold || !!view.singleTrial?.busy}
            onClick={() => void enableReplies()}>开启本次公屏回复</button>
        </div>
        <div className="dl-row">
          <button type="button" disabled={pending || !saved.enabled || view.login?.state !== 'authenticated' || !view.liveConnected || !!view.singleTrial?.busy}
            onClick={() => void act('maintain')}>准备直播房间</button>
          <button type="button" disabled={pending || !view.available || !saved.enabled || !!view.singleTrial?.busy || !!view.hold}
            onClick={() => void act('qualify')}>核查资格</button>
          <button type="button" disabled={pending || !view.singleTrial?.captureId || !!view.hold || !!view.singleTrial?.busy}
            onClick={() => void act('authorize-single', { operationId: view.singleTrial!.captureId })}>单条试用（普通回复，本次至多提交1条）</button>
          {(() => {
            const registrationView = view.registration;
            if (!isRegistrationConfigured(saved.registration) || registrationView?.settingsRevision == null) return null;
            return <>
              <button type="button" disabled={pending || !view.singleTrial?.captureId || !!view.hold || !!view.singleTrial?.busy}
                onClick={() => void act('authorize-single', { operationId: view.singleTrial!.captureId,
                  mode: 'registration', settingsRevision: registrationView.settingsRevision })}>登记单条试用（固定回复，本次至多1条）</button>
              <button type="button" disabled={pending || !view.available || !saved.enabled || !!view.hold}
                onClick={() => void act('authorize', { mode: 'registration', settingsRevision: registrationView.settingsRevision })}>登记持续授权（固定回复）</button>
            </>;
          })()}
        </div>
        <p>单条试用：{view.singleTrial?.busy ? (view.singleTrial.consumed ? '额度已占用' : '授权处理中或可用') :
          view.singleTrial?.consumed ? '上次额度已占用，请查看原请求' : '未启动'}</p>
      </> : <>
        <p>本地账号记录：{view?.identity?.accountRecordId ?? '未配置'}</p>
        <p>真实 UID：{view?.identity?.principalUid ?? '未核实'}；固定房间：{view?.identity?.roomId ?? '未核实'}；内部房间：{view?.identity?.platformRoomId ?? '未核实'}</p>
        <div className="dl-row">
          <button type="button" disabled={pending || !saved.enabled} onClick={() => void act('maintain')}>维护发送材料</button>
          <button type="button" disabled={pending || !view?.available || !saved.enabled} onClick={() => void act('qualify')}>核查资格</button>
          <button type="button" disabled={pending || !view?.identity?.qualified || !!view?.hold} onClick={() => void act('authorize')}>明确授权（普通回复）</button>
        </div>
      </>}
      <p>资格：{view?.identity?.qualified ? '已核查' : '未核查'}；授权：{view?.grant ? '已授权' : '未授权'}；暂停：{view?.hold ? '是' : '否'}</p>
      <div className="dl-row">
        <button type="button" disabled={(pending && pendingKind !== 'authorize-single') || !view?.available}
          onClick={() => void cancelSingleTrial()}>撤权</button>
        <button type="button" disabled={pending || !view?.grant || !!view?.hold || (!!view?.singleTrial?.consumed && !!view?.singleTrial?.busy) || !draft.drafts.manual} onClick={() => void act('send')}>发送这条文字</button>
      </div>
      {view?.messages.map((item) => <p key={item.requestId}>请求 {item.requestId}：{item.state === 'api_reported_success'
        ? '接口返回成功码，观众未核对' : item.state === 'unknown' ? '结果未知，需核对原请求' : item.state}</p>)}
      {view?.messages.filter((item) => item.state === 'unknown').map((item) => (
        <RecoveryEntry key={item.requestId} item={item} disabled={pending} act={act} />
      ))}
      {view?.controls.map((control) => <div key={control.id} className="dl-field">
        <p>控制 {control.id}：{control.kind} / {control.historicalState}；当前实例{control.adoptedInCurrentInstance ? '已采用' : '未采用'}</p>
        <button type="button" disabled={pending} onClick={() => void act('reconcile-control', { controlId: control.id })}>按原控制编号核对或采用</button>
      </div>)}
      <p aria-live="polite">{message}</p>
    </section>
  );
}

function RecoveryEntry({ item, disabled, act }: {
  item: PublicChatView['messages'][number]; disabled: boolean;
  act(action: string, fields?: Record<string, unknown>): Promise<void>;
}) {
  const [note, setNote] = useState('');
  const [uid, setUid] = useState('');
  const [room, setRoom] = useState('');
  const [platformRoom, setPlatformRoom] = useState('');
  const [digest, setDigest] = useState('');
  const [observedAt, setObservedAt] = useState('');
  const [strength, setStrength] = useState<'direct' | 'indirect'>('direct');
  const prefix = useId();
  return <section className="dl-field" aria-labelledby={`${prefix}-title`}>
    <h4 id={`${prefix}-title`}>核对原请求 {item.requestId}</h4>
    <p>来源编号：{item.sourceKey}；原直播：{item.grant.liveEpoch}；内容摘要：{item.textDigest}</p>
    <FullBinding item={item} />
    <p>原主体 UID：{item.grant.principalUid}；房间：{item.grant.roomId}；内部房间：{item.grant.platformRoomId}</p>
    <p>写入尝试：{item.writeAttempted ? '是' : '未确认'}；原执行结束：{item.executionEnded ? '有记录' : '未确认'}；核对：{item.recovery.state}；控制编号：{item.recovery.controlId ?? '无'}</p>
    <label htmlFor={`${prefix}-note`}>备注或未看到</label>
    <input id={`${prefix}-note`} value={note} disabled={disabled} onChange={(event) => setNote(event.target.value)} />
    <button type="button" disabled={disabled || !note} onClick={() => void act('record-fact', { requestId: item.requestId,
      fact: { kind: 'note', note } })}>记录备注</button>
    <p>正面观察需逐项核对原账号、两个房间、内容摘要和观察时间；间接观察不会解除暂停。</p>
    <label htmlFor={`${prefix}-uid`}>观察到的 UID</label><input id={`${prefix}-uid`} value={uid} onChange={(event) => setUid(event.target.value)} disabled={disabled} />
    <label htmlFor={`${prefix}-room`}>观察到的房间</label><input id={`${prefix}-room`} value={room} onChange={(event) => setRoom(event.target.value)} disabled={disabled} />
    <label htmlFor={`${prefix}-platform-room`}>观察到的内部房间</label><input id={`${prefix}-platform-room`} value={platformRoom} onChange={(event) => setPlatformRoom(event.target.value)} disabled={disabled} />
    <label htmlFor={`${prefix}-digest`}>观察到的内容摘要</label><input id={`${prefix}-digest`} value={digest} onChange={(event) => setDigest(event.target.value)} disabled={disabled} />
    <label htmlFor={`${prefix}-time`}>观察时间（毫秒）</label><input id={`${prefix}-time`} value={observedAt} onChange={(event) => setObservedAt(event.target.value)} disabled={disabled} inputMode="numeric" />
    <label htmlFor={`${prefix}-strength`}>观察来源</label><select id={`${prefix}-strength`} value={strength} disabled={disabled}
      onChange={(event) => setStrength(event.target.value as 'direct' | 'indirect')}>
      <option value="direct">本人直接观察</option><option value="indirect">间接观察</option>
    </select>
    <button type="button" disabled={disabled || !uid || !room || !platformRoom || !digest || !/^\d+$/.test(observedAt)}
      onClick={() => void act('record-fact', { requestId: item.requestId, fact: { kind: 'positive_observation',
        attributionStrength: strength, observedAtMs: Number(observedAt), textDigest: digest, principalUid: uid,
        roomId: room, platformRoomId: platformRoom } })}>记录正面观察</button>
    <button type="button" disabled={disabled} onClick={() => void act('reconcile-message', { requestId: item.requestId })}>按原请求核对</button>
  </section>;
}

const bindingLabels: Array<[keyof FrozenGrantSnapshot, string]> = [
  ['version', '协议'], ['transportKind', '传输'], ['buildDigest', '构建摘要'],
  ['instanceId', '发送实例'], ['senderProcessNonce', '发送进程'], ['senderConnectionGeneration', '发送连接代次'],
  ['authorizationId', '授权控制'], ['grantId', '授权编号'], ['captureId', '采证控制'],
  ['qualificationDigest', '资格摘要'], ['qualificationRevision', '资格版本'], ['identityEpoch', '身份代次'],
  ['accountRecordId', '本地账号记录'], ['principalUid', '原主体 UID'], ['roomId', '固定房间'],
  ['platformRoomId', '内部房间'], ['helperProcessNonce', 'helper 进程'], ['authContextId', '认证上下文'],
  ['authContextRevision', '认证上下文版本'], ['materialDigest', '材料摘要'],
  ['rawSourceSessionId', '原始来源会话'], ['rawSourceConnectionGeneration', '原始来源连接代次'],
  ['rawBrowserContextId', '原始浏览器上下文'], ['roomBindingProofDigest', '房间证明摘要'],
  ['inputConnectionGeneration', '输入连接代次'], ['liveEpoch', '原直播'],
  ['liveEpochStartedAtMs', '原直播开始时间'], ['authorizedAtMs', '授权时间'],
];

function FullBinding({ item }: { item: PublicChatView['messages'][number] }) {
  return <details style={{ overflowWrap: 'anywhere' }}>
    <summary>原请求完整绑定</summary>
    <dl>
      {bindingLabels.map(([key, label]) => <React.Fragment key={key}>
        <dt>{label}</dt><dd>{String(item.grant[key])}</dd>
      </React.Fragment>)}
      <dt>请求摘要</dt><dd>{item.requestHash}</dd>
      <dt>helper 载荷摘要</dt><dd>{item.helperPayloadHash}</dd>
      <dt>内容摘要</dt><dd>{item.textDigest}</dd>
    </dl>
    <p>原事件：{item.autoEvent ? item.autoEvent.rawType + ' / ' + item.autoEvent.rawId : '手动文字'}</p>
    <p>原请求创建时间：{item.createdAtMs}；首次写入时间：{item.terminalEvidence?.firstWriteAttemptAtMs ?? '未确认'}；原执行 joined 时间：{item.terminalEvidence?.joinedAtMs ?? '未确认'}</p>
    <p>事实版本：{item.factsRevision}；事实摘要：{item.factsDigest}</p>
    {item.facts.map((fact) => <p key={fact.factId}>
      事实 {fact.seq}：{fact.kind === 'note' ? '备注 ' + fact.note : fact.source + ' / ' + fact.attributionStrength + ' / 观察时间 ' + fact.observedAtMs}
    </p>)}
    {item.conflicts.map((conflict, index) => <p key={index}>
      冲突：{conflict.reason}；事实编号：{conflict.factId ?? '无'}；控制编号：{conflict.controlId ?? '无'}
    </p>)}
  </details>;
}
