import React, { useEffect, useRef, useState } from 'react';
import { DEFAULT_LIVE_PERSONA } from '../shared/operations';
import type { LiveProduct, OperationsSave, OperationsView } from '../shared/operations';
import type { SessionContextStateView } from '../shared/sessionContext';

type Active = { sessionId: string; script: OperationsView['script']; productId: string | null } | null;
type StoreItem = LiveProduct & { productId: string; priceFen: number | null; onSale: boolean; editUrl: string | null };
type ResponseView = { ok: boolean; operations: OperationsView; active: Active; catalog?: { status: 'local' | 'bound' | 'unavailable'; storeId?: string; bindingId?: string; bindingRevision?: number }; selectionAvailable?: boolean; error?: string;
  plan?: { ids: string[]; currentId: string | null }; sessionContext?: SessionContextStateView;
  nativeSession?: { status: 'none' | 'unverified' | 'verified'; sessionId?: string; cwd?: string };
  roles?: { status: 'available' | 'unavailable'; greetingAvailable?: boolean; salesAvailable?: boolean; greetingLoaded: boolean; salesLoaded: boolean };
};

function roleStatus(available: boolean, loaded: boolean | undefined): string {
  if (!available) return '不可用';
  return loaded ? '已加载' : '可用，尚未加载';
}

export function OperationsConsole({ voice, stageDesign, stage, initialTab = 'script', hidden = false }: { voice?: React.ReactNode; stageDesign?: React.ReactNode; stage?: React.ReactNode; initialTab?: 'script' | 'products' | 'voice' | 'stage'; hidden?: boolean }) {
  const [view, setView] = useState<ResponseView | null>(null);
  const [script, setScript] = useState('');
  const [opening, setOpening] = useState('');
  const [persona, setPersona] = useState('');
  const [items, setItems] = useState<LiveProduct[]>([]);
  const [tab, setTab] = useState<'script' | 'products' | 'voice' | 'stage'>(initialTab);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [showIds, setShowIds] = useState<string[]>([]);
  const [currentId, setCurrentId] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [readState, setReadState] = useState<'loading' | 'ready' | 'error'>('loading');
  const mounted = useRef(false);
  const readSequence = useRef(0);
  const readController = useRef<AbortController | null>(null);
  const reading = useRef(true);
  const saving = useRef(false);
  const scriptDirty = useRef(false);
  const productsDirty = useRef(false);
  const showDirty = useRef(false);
  const bindingKey = useRef<string | null>(null);
  useEffect(() => setTab(initialTab), [initialTab]);

  const load = async () => {
    if (saving.current) return;
    const sequence = ++readSequence.current;
    readController.current?.abort();
    const controller = new AbortController();
    readController.current = controller;
    reading.current = true;
    setReadState('loading');
    setView(null);
    setMessage('');
    try {
      const response = await fetch('/api/dsh-livestream/operations', { signal: controller.signal });
      const result = await response.json() as ResponseView;
      if (!response.ok || !result.ok) throw new Error(result.error || '读取运营资料失败');
      if (!mounted.current || sequence !== readSequence.current || controller.signal.aborted) return;
      setView(result);
      const nextKey = result.catalog?.status === 'bound' ? `${result.catalog.bindingId}:${result.catalog.bindingRevision}` : result.catalog?.status === 'local' ? 'local' : null;
      const bindingChanged = nextKey !== null && bindingKey.current !== null && nextKey !== bindingKey.current;
      if (bindingChanged) showDirty.current = false;
      if (!showDirty.current && result.catalog?.status !== 'unavailable') {
        setShowIds(result.plan?.ids ?? []); setCurrentId(result.plan?.currentId ?? '');
      }
      if (nextKey !== null) bindingKey.current = nextKey;
      if (!scriptDirty.current) { setScript(result.operations.script.text); setOpening(result.operations.script.opening ?? ''); setPersona(result.operations.script.persona ?? ''); }
      if (result.catalog && result.catalog.status !== 'local') { productsDirty.current = false; setItems(result.operations.products.items); }
      else if (!productsDirty.current) setItems(result.operations.products.items);
      setReadState('ready');
      if (bindingChanged) setMessage('门店绑定已变化，原选品草稿已清除，请重新选择。');
      else if (scriptDirty.current || productsDirty.current || showDirty.current) setMessage('已重新读取，未保存草稿已保留，请核对后保存。');
    } catch (error) {
      if (!mounted.current || sequence !== readSequence.current || controller.signal.aborted) return;
      setReadState('error');
      setMessage((error as Error).message || '读取运营资料失败');
    } finally {
      if (mounted.current && sequence === readSequence.current) reading.current = false;
    }
  };
  useEffect(() => {
    mounted.current = true;
    void load();
    const refresh = () => { if (document.visibilityState === 'visible') void load(); };
    const beforeUnload = (event: BeforeUnloadEvent) => { if (showDirty.current || scriptDirty.current || productsDirty.current) { event.preventDefault(); event.returnValue = ''; } };
    window.addEventListener('beforeunload', beforeUnload);
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => { mounted.current = false; readSequence.current++; readController.current?.abort(); window.removeEventListener('beforeunload', beforeUnload); window.removeEventListener('focus', refresh); document.removeEventListener('visibilitychange', refresh); };
  }, []);
  const save = async (body: OperationsSave) => {
    if (saving.current || reading.current || readState !== 'ready') return;
    saving.current = true;
    setBusy(true); setMessage('');
    try {
      const response = await fetch('/api/dsh-livestream/operations', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      const result = await response.json() as ResponseView;
      if (!response.ok || !result.ok) throw new Error(result.error || '保存失败');
      if (!mounted.current) return;
      setView((previous) => previous ? {
        ...result,
        operations: {
          script: body.domain === 'script' ? result.operations.script : previous.operations.script,
          products: body.domain === 'products' ? result.operations.products : previous.operations.products,
        },
      } : result);
      if (body.domain === 'script') scriptDirty.current = false;
      else productsDirty.current = false;
      setMessage('已保存。');
    } catch (error) {
      if (mounted.current) setMessage((error as Error).message || '保存失败');
    } finally {
      saving.current = false;
      if (mounted.current) setBusy(false);
    }
  };
  const saveShowProducts = async () => {
    if (!view?.catalog || view.catalog.status !== 'bound' || busy || saving.current || reading.current) return;
    saving.current = true;
    setBusy(true); setMessage('');
    try {
      const key = `${view.catalog.bindingId}:${view.catalog.bindingRevision}`;
      const response = await fetch('/api/dsh-livestream/operations', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ domain: 'show-products', ids: showIds, currentId: currentId || null, key, revision: view.operations.products.revision }) });
      const result = await response.json() as ResponseView;
      if (!response.ok || !result.ok) throw new Error(result.error || '选品保存失败');
      showDirty.current = false;
      if (!mounted.current) return;
      setView((previous) => previous ? { ...previous, ...result } : result);
      setShowIds(result.plan?.ids ?? showIds); setCurrentId(result.plan ? result.plan.currentId ?? '' : currentId);
      setMessage('本场选品已保存。');
    } catch (error) { if (mounted.current) setMessage((error as Error).message || '选品保存失败'); }
    finally { saving.current = false; if (mounted.current) setBusy(false); }
  };
  const locked = busy || readState !== 'ready' || !view;
  const change = (index: number, patch: Partial<LiveProduct>) => {
    if (reading.current || saving.current) return;
    productsDirty.current = true;
    setItems((old) => old.map((item, i) => i === index ? { ...item, ...patch } : item));
  };
  const selected = items.find((item) => item.id === selectedId) ?? items[0];
  const selectedIndex = selected ? items.findIndex((item) => item.id === selected.id) : -1;
  const roles = view?.roles;
  const bundleAvailable = roles?.status === 'available';
  return <section className="dl-operations" aria-labelledby="operations-title" style={hidden ? { display: 'none' } : undefined}>
    <nav className="dl-operations-nav" aria-label="运营内容"><h2 id="operations-title">运营后台</h2>
      {([['script', '直播话术'], ['products', '商品列表'], ['voice', '我的音色'], ['stage', '舞台与互动']] as const).map(([id, title]) => <button key={id} onClick={() => setTab(id)} aria-pressed={tab === id}>{title}</button>)}
    </nav>
    <div className="dl-operations-content">
    {readState === 'loading' && <p role="status">正在读取运营资料…</p>}
    {view?.catalog && <div className="dl-editor-card dl-store-status" aria-label="门店与会话状态"><h2>门店与会话</h2>
      <p>当前门店：{view.catalog.status === 'bound' ? view.catalog.storeId : view.catalog.status === 'local' ? '未绑定' : '不可用'}</p>
      <p>迎宾岗位：{roleStatus(roles?.greetingAvailable ?? bundleAvailable, roles?.greetingLoaded)}；导购岗位：{roleStatus(roles?.salesAvailable ?? bundleAvailable, roles?.salesLoaded)}</p>
      <p>下场工作目录：{view.sessionContext?.saved?.config.enabled && view.sessionContext.saved.config.cwd ? view.sessionContext.saved.config.cwd : '默认工作区'}</p>
      <p>实际会话目录：{view.nativeSession?.status === 'verified' ? view.nativeSession.cwd : view.nativeSession?.status === 'unverified' ? '待核实' : '尚无会话'}</p>
    </div>}
    {tab === 'script' ? <div className="dl-editor-card">
      <h2>直播话术</h2><p className="dl-hint">保存后下一场生效；当前场继续使用开播时的版本。</p>
      <div className="dl-version-row"><div><span>本场使用</span><strong>{view?.active ? `话术 v${view.active.script.revision}` : '未开场'}</strong></div><div><span>下一场使用</span><strong>话术 v{view?.operations.script.revision ?? '—'}</strong></div></div>
      {view?.active && <details><summary>查看本场话术</summary><p>人设：{view.active.script.persona?.trim() ? view.active.script.persona : '默认鲸鱼娘'}</p><p>开场白：{view.active.script.opening || '未设置（由 Agent 生成）'}</p><p>话术：{view.active.script.text || '未设置'}</p></details>}
      <label>基础人设<textarea aria-label="下一场基础人设" rows={5} value={persona} placeholder={DEFAULT_LIVE_PERSONA} maxLength={2000} disabled={locked} onChange={(event) => { if (!reading.current && !saving.current) { scriptDirty.current = true; setPersona(event.target.value); } }} /></label>
      <p className="dl-hint">描述角色身份、性格和说话方式。留空使用默认鲸鱼娘，保存后下一场生效。</p>
      <details><summary>查看默认人设</summary><p>{DEFAULT_LIVE_PERSONA}</p></details>
      <label>开场白<textarea aria-label="下一场开场白" rows={3} value={opening} maxLength={200} disabled={locked} onChange={(event) => { if (!reading.current && !saving.current) { scriptDirty.current = true; setOpening(event.target.value); } }} /></label>
      <p className="dl-hint">填写后新场开头按原文播报；留空由 Agent 生成。</p>
      <label>给直播 Agent 的话术<textarea aria-label="下一场话术" rows={8} value={script} maxLength={12000} disabled={locked} onChange={(event) => { if (!reading.current && !saving.current) { scriptDirty.current = true; setScript(event.target.value); } }} /></label>
      <p className="dl-hint">可填开场、重点话题、表达方式和收尾。</p>
      <div className="dl-row"><button className="dl-primary" disabled={locked} onClick={() => { if (view) void save({ domain: 'script', expectedRevision: view.operations.script.revision, text: script, opening, persona }); }}>保存给下一场</button>
      <button disabled={locked} onClick={() => { if (view && !reading.current && !saving.current) { setScript(view.operations.script.text); setOpening(view.operations.script.opening ?? ''); setPersona(view.operations.script.persona ?? ''); scriptDirty.current = false; setMessage('已恢复已保存话术。'); } }}>恢复已保存</button></div>
    </div> : tab === 'products' && !view ? <div className="dl-editor-card"><h2>商品列表</h2><p>{readState === 'loading' ? '正在读取商品资料…' : '商品资料读取失败，请重新读取。'}</p></div> : tab === 'products' && view?.catalog?.status !== 'local' && view?.catalog ? <div className="dl-editor-card">
      <h2>商品列表</h2>
      {view.catalog.status === 'unavailable' ? <p role="status">门店商品暂不可用，请重新读取。</p> : <>
        <p className="dl-hint">门店线上商品 · 版本 {view.operations.products.revision} · 已选 {showIds.length} 款</p>
        {view.operations.products.items.length === 0 ? <p className="dl-hint">门店暂无线上商品，请在门店后台添加后重新读取。</p> :
        <ul className="dl-store-products">{(view.operations.products.items as StoreItem[]).map((item) => <li key={item.id}>
          <label className="dl-store-product-choice"><input type="checkbox" checked={showIds.includes(item.id)} disabled={busy} onChange={(event) => {
            const checked = event.target.checked;
            showDirty.current = true;
            setShowIds((ids) => checked ? [...ids, item.id] : ids.filter((id) => id !== item.id));
            if (!checked && currentId === item.id) setCurrentId('');
            setMessage('本场选品有未保存的修改。');
          }} /><span><strong>{item.name}</strong><span className="dl-store-product-meta">规格 {item.id} · {item.details || '暂无详情'}</span></span></label>
          {item.editUrl && <a className="dl-store-product-edit" href={item.editUrl} target="_blank" rel="noopener noreferrer" aria-label={`在门店后台编辑 ${item.name}（新窗口）`}>门店后台编辑 ↗</a>}
        </li>)}</ul>}
        <label>当前讲解款 <select value={currentId} disabled={busy} onChange={(event) => { showDirty.current = true; setCurrentId(event.target.value); setMessage('本场选品有未保存的修改。'); }}>
          <option value="">未选择</option>{view.operations.products.items.filter((item) => showIds.includes(item.id)).map((item) => <option key={item.id} value={item.id}>{item.name}（{item.id}）</option>)}
        </select></label>
        <div className="dl-row"><button className="dl-primary" disabled={busy} onClick={() => void saveShowProducts()}>{busy ? '正在保存…' : '保存本场选品'}</button>
        <button disabled={busy} onClick={() => void load()}>重新读取</button>
        {showDirty.current && <button disabled={busy} onClick={() => { setShowIds(view.plan?.ids ?? []); setCurrentId(view.plan?.currentId ?? ''); showDirty.current = false; setMessage('已恢复上次读取的选品。'); }}>放弃未保存选品</button>}</div>
      </>}
      {view.catalog.status === 'unavailable' && <button disabled={busy} onClick={() => void load()}>重新读取</button>}
    </div> : tab === 'products' ? <div className="dl-editor-card">
      <div className="dl-editor-heading"><div><h2>商品列表</h2><p className="dl-hint">保存后的下一次查询使用新资料。资料缺项时 Agent 会说明。</p></div>
      <button disabled={locked || items.length >= 50} onClick={() => { if (!reading.current && !saving.current) { const item = { id: crypto.randomUUID(), name: '', aliases: [], details: '' }; productsDirty.current = true; setItems((old) => [...old, item]); setSelectedId(item.id); } }}>新增商品</button></div>
      <div className="dl-catalog-grid"><nav className="dl-catalog-list" aria-label="商品">
        {items.map((item, i) => <button key={item.id} aria-pressed={selected?.id === item.id} onClick={() => setSelectedId(item.id)}>{item.name || `未命名商品 ${i + 1}`}</button>)}
      </nav>
      {selected ? <fieldset className="dl-product-editor" disabled={locked}><legend>编辑商品</legend>
        <label>名称<input maxLength={100} value={selected.name} onChange={(event) => change(selectedIndex, { name: event.target.value })} /></label>
        <label>常用叫法（逗号分隔）<input value={selected.aliases.join(',')} onChange={(event) => change(selectedIndex, { aliases: event.target.value.split(',') })} /></label>
        <label>商品详情<textarea rows={7} maxLength={8000} value={selected.details} onChange={(event) => change(selectedIndex, { details: event.target.value })} /></label>
        <button onClick={() => { if (!reading.current && !saving.current) { productsDirty.current = true; setItems((old) => old.filter((item) => item.id !== selected.id)); setSelectedId(null); } }}>删除商品</button>
      </fieldset> : <p className="dl-hint">暂无商品，请新增商品。</p>}</div>
      <div className="dl-row"><button className="dl-primary" disabled={locked} onClick={() => { if (view) void save({ domain: 'products', expectedRevision: view.operations.products.revision, items: items.map((item) => ({ ...item, aliases: item.aliases.map((alias) => alias.trim()).filter(Boolean) })) }); }}>保存商品</button></div>
    </div> : tab === 'voice' ? <div className="dl-editor-card">{voice ?? <p>音色库随工作台安装后可用。</p>}</div> : <div className="dl-editor-card">{stageDesign}{stage}</div>}
    {message && <p role="status">{message} {(readState === 'error' || message.includes('刷新')) && <button disabled={busy} onClick={() => void load()}>重新读取</button>}</p>}
    {message.includes('草稿已保留') && view && <details>
      <summary>查看当前已保存内容</summary>
      {scriptDirty.current && <><p>已保存人设：{view.operations.script.persona?.trim() ? view.operations.script.persona : '默认鲸鱼娘'}</p><p>已保存开场白：{view.operations.script.opening || '（空）'}</p><p>已保存话术：{view.operations.script.text || '（空）'}</p></>}
      {productsDirty.current && <ul>{view.operations.products.items.map((item) => <li key={item.id}>{item.name}（{item.aliases.join('、') || '无常用叫法'}）：{item.details || '（无详情）'}</li>)}</ul>}
    </details>}
    </div>
  </section>;
}

export function CurrentProduct() {
  const [view, setView] = useState<ResponseView | null>(null);
  const [message, setMessage] = useState('');
  const sequence = useRef(0);
  useEffect(() => {
    let mounted = true;
    const load = async () => {
      const seq = ++sequence.current;
      setView(null);
      try {
        const response = await fetch('/api/dsh-livestream/operations', { cache: 'no-store' });
        const value = await response.json() as ResponseView;
        if (!response.ok || !value.ok) throw new Error('读取商品失败');
        if (mounted && seq === sequence.current) { setView(value); setMessage(value.catalog?.status === 'unavailable' ? '门店商品不可用' : ''); }
      } catch { if (mounted && seq === sequence.current) setMessage('读取商品失败'); }
    };
    const refresh = () => { if (document.visibilityState === 'visible') void load(); };
    void load(); window.addEventListener('focus', refresh); document.addEventListener('visibilitychange', refresh);
    return () => { mounted = false; sequence.current++; window.removeEventListener('focus', refresh); document.removeEventListener('visibilitychange', refresh); };
  }, []);
  const choose = async (id: string) => {
    const seq = ++sequence.current;
    try {
      const response = await fetch('/api/dsh-livestream/operations', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ domain: 'current-product', id: id || null }) });
      const result = await response.json() as ResponseView;
      if (!response.ok || !result.ok) throw new Error(result.error || '选择失败');
      if (seq === sequence.current) { setView(result); setMessage('当前讲解商品已更新'); }
    } catch (error) { if (seq === sequence.current) { setView(null); setMessage((error as Error).message); } }
  };
  const selected = view?.active?.productId;
  return <div className="dl-field"><label>当前讲解商品 <select disabled={!view?.active || view.catalog?.status === 'unavailable' || view.selectionAvailable === false} value={view?.operations.products.items.some((item) => item.id === selected) ? selected! : ''} onChange={(event) => void choose(event.target.value)}>
    <option value="">未选择</option>{view?.operations.products.items.filter((item) => !view.plan || view.plan.ids.includes(item.id)).map((item) => <option key={item.id} value={item.id}>{item.name}（{item.id}）</option>)}
  </select></label><p>用于理解“这款”，明确名称和常用叫法优先。</p>{message && <p role="status">{message}</p>}</div>;
}

export function PrivateRegistration() {
  const [registration, setRegistration] = useState<{ enabled: boolean; revision: number | null; state: string } | null>(null);
  const [status, setStatus] = useState('正在读取');
  const [values, setValues] = useState<Array<{ label: string; value: string }>>([]);
  useEffect(() => { let live = true; void fetch('/api/dsh-livestream/operations').then((response) => response.json()).then((result) => {
    if (live && result.registration) { setRegistration(result.registration); setStatus(result.registration.enabled ? '需重查授权' : '未启用'); }
  }).catch(() => { if (live) setStatus('状态不可用'); }); return () => { live = false; }; }, []);
  const toggle = async (enabled: boolean) => {
    setValues([]);
    try {
      const response = await fetch('/api/dsh-livestream/operations', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ domain: 'registration', expectedRevision: registration?.revision, enabled }) });
      const result = await response.json();
      if (!response.ok || !result.ok) throw new Error(result.error || '设置失败');
      setRegistration(result.registration); setStatus(enabled ? '需重查授权' : '未启用');
    } catch (error) { setStatus((error as Error).message); }
  };
  const query = async () => {
    setValues([]); setStatus('正在检查授权');
    try {
      const method = 'private-registration/turn';
      const response = await fetch(`/api/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'client-request', rpcId: crypto.randomUUID(), method, payload: { args: {} } }) });
      const result = await response.json();
      if (!response.ok || !result.result?.ok || result.result.value?.status !== 'ready' || !Array.isArray(result.result.value.projection)) { setStatus('不可用或授权需重查'); return; }
      setValues(result.result.value.projection); setStatus('已读取');
    } catch { setStatus('不可用或授权需重查'); }
  };
  return <section aria-label="私有登记"><p>私有登记：{status}</p>
    <label><input type="checkbox" checked={registration?.enabled ?? false} disabled={registration?.revision == null} onChange={(event) => void toggle(event.target.checked)} />启用登记查询</label>{' '}
    <button disabled={!registration?.enabled || registration.state !== 'recheck'} onClick={() => void query()}>查询私有登记</button>
    <p>需要先由维护者配置已授权的固定绑定；结果仅在此主人页面显示。不要向直播会话发送私人资料。</p>
    {values.map(({ label, value }) => <p key={label}>{label}：{value}</p>)}
  </section>;
}
