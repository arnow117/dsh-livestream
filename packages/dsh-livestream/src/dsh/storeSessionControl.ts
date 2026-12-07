/** Host-owned v2 registration. Recovery is deliberately fail-closed until the
 * host can reconcile every previously persisted native session and output. */
import { randomUUID } from 'node:crypto';
import { mkdir, open } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import type { StoreBinding, StoreConfig } from './storeChannel';
import { StoreAdmissionRejected } from '../shared/storeAdmission';

type Coordinator = { close(): void; ownership(name: string): () => boolean };
type HostContext = { get?(name: string): any };
type Locks = { processLock: string; commitLock: string; expected: { process: { device: string; inode: string }; commit: { device: string; inode: string } }; businessDbPath?: string };

export function storeLocksFromEnv(env: NodeJS.ProcessEnv): Locks | null {
  try {
    const value: unknown = JSON.parse(env.DSH_STORE_LOCKS ?? 'null');
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const locks = value as Locks;
    const validId = (id: any) => id && typeof id.device === 'string' && /^\d+$/.test(id.device) && typeof id.inode === 'string' && /^\d+$/.test(id.inode);
    if (typeof locks.processLock !== 'string' || !isAbsolute(locks.processLock) || typeof locks.commitLock !== 'string' || !isAbsolute(locks.commitLock)
      || locks.processLock === locks.commitLock || !validId(locks.expected?.process) || !validId(locks.expected?.commit)
      || (locks.businessDbPath !== undefined && (typeof locks.businessDbPath !== 'string' || !isAbsolute(locks.businessDbPath)))) return null;
    return locks;
  } catch { return null; }
}

export class StoreSessionControl {
  private coordinator: Coordinator | null = null;
  private light = false;
  private pending: Promise<void> | null = null;
  private closed = false;
  private readonly runId = `live-${randomUUID()}`;
  private readonly active = new Map<string, StoreBinding>();
  constructor(private readonly config: StoreConfig | null | 'invalid', private readonly locks: Locks | null,
    private readonly testOnlyAllowUnverified = false, private readonly intentRoot?: string,
    private readonly lockConfigurationPresent = false) {}

  private async request(path: string, method: 'GET' | 'POST' | 'PUT', body?: unknown): Promise<any> {
    if (!this.config || this.config === 'invalid') throw new Error('store unavailable');
    const response = await fetch(new URL(path, this.config.url), { method, redirect: 'error', signal: AbortSignal.timeout(2000),
      headers: { authorization: `Bearer ${this.config.token}`, 'content-type': 'application/json', 'cache-control': 'no-store' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    if (!response.ok || !response.body) throw new Error('store control unavailable');
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > 65536) throw new Error('store control response too large');
        chunks.push(value);
      }
    } finally { await reader.cancel().catch(() => {}); }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  }

  async ready(ctx: HostContext): Promise<void> {
    if (this.closed) throw new Error('host closed');
    if (this.coordinator || this.light) return;
    if (this.pending) return this.pending;
    this.pending = this.start(ctx);
    try { await this.pending; } finally { this.pending = null; }
  }

  private async start(ctx: HostContext): Promise<void> {
    if (!this.config || this.config === 'invalid') throw new Error('store coordination configuration missing');
    if (!this.locks) {
      if (this.lockConfigurationPresent) throw new Error('store locks invalid');
      const control = await this.request('/v1/channel/session-control', 'GET');
      if (!control || control.protocolVersion !== 2 || Object.hasOwn(control, 'lockIdentifiers')
        || !(control.hostRunId === null || typeof control.hostRunId === 'string')
        || !Array.isArray(control.sessions) || !Object.hasOwn(control, 'sessionsNextCursor') || control.transition !== null) throw new Error('light store control unavailable');
      // Do not claim recovery of historical sessions. Light mode permits new
      // registrations even when the inventory is unconfirmed.
      const sync = await this.request('/v1/channel/session-control', 'PUT', { protocolVersion: 2, hostRunId: this.runId,
        expectedHostRunId: control.hostRunId, recoveryConfirmed: false, sessionKeys: [] });
      if (sync?.protocolVersion !== 2 || sync.hostRunId !== this.runId || sync.synchronized !== false || this.closed) throw new Error('host synchronization failed');
      this.light = true;
      return;
    }
    // The official Web profile creates ordinary native sessions independently
    // of this channel. Their presence alone is not evidence of a store session.
    // Require the inventory interfaces, but use the store's authoritative
    // registration and transition list to decide whether recovery is needed.
    const persistence = ctx.get?.('sessionPersistence');
    const sessions = ctx.get?.('sessions');
    if (typeof persistence?.list !== 'function' || typeof sessions?.list !== 'function') throw new Error('native inventory unavailable');
    const stored = await persistence.list();
    const live = sessions.list();
    if (!Array.isArray(stored) || !Array.isArray(live)) throw new Error('native inventory unavailable');
    const moduleUrl = new URL('../store-host/instance-coordination.mjs', import.meta.url).href;
    const { openHostCoordinator } = await import(/* @vite-ignore */ moduleUrl);
    const opened = await openHostCoordinator({ locks: this.locks, url: this.config.url, token: this.config.token,
      testOnlyAllowUnverified: this.testOnlyAllowUnverified && process.platform === 'darwin' });
    try {
      const control = opened.control;
      if (!Array.isArray(control.sessions) || !Object.hasOwn(control, 'sessionsNextCursor') || !Object.hasOwn(control, 'transition')) throw new Error('store control unavailable');
      // Repeat the inventory after acquiring the process lock. Ordinary Web
      // sessions may appear concurrently and have no store registration; a
      // prior registered session or pending transition above still blocks sync.
      const secondStored = await persistence.list();
      const secondLive = sessions.list();
      if (!Array.isArray(secondStored) || !Array.isArray(secondLive) || this.closed) throw new Error('native inventory unavailable');
      const emptyInventory = control.sessions.length === 0 && control.sessionsNextCursor === null && control.transition === null;
      const sync = await this.request('/v1/channel/session-control', 'PUT', { protocolVersion: 2, hostRunId: this.runId,
        expectedHostRunId: control.hostRunId, recoveryConfirmed: emptyInventory, sessionKeys: [] });
      // With retained store sessions we explicitly report recovery as unconfirmed.
      // Light binding permits a new session anyway; strict servers reject its
      // registration/use while unsynchronized. Never claim old sessions stopped.
      if (sync?.protocolVersion !== 2 || sync.hostRunId !== this.runId || sync.synchronized !== emptyInventory || this.closed) throw new Error('host synchronization failed');
      this.coordinator = opened.coordinator;
    } catch (error) { opened.coordinator.close(); throw error; }
  }

  async register(sessionId: string, binding: StoreBinding): Promise<void> {
    this.assertOpen();
    const result = await this.request('/v1/channel/sessions', 'POST', { protocolVersion: 2, hostRunId: this.runId,
      sessionKey: sessionId, bindingId: binding.bindingId, bindingRevision: binding.bindingRevision });
    if (result?.sessionKey !== sessionId || result.status !== 'creating') throw new Error('registration failed');
    this.assertOpen();
  }

  async activate(sessionId: string, binding: StoreBinding): Promise<void> {
    this.assertOpen();
    const result = await this.request(`/v1/channel/sessions/${encodeURIComponent(sessionId)}/status`, 'PUT',
      { protocolVersion: 2, hostRunId: this.runId, status: 'active' });
    if (result?.sessionKey !== sessionId || result.status !== 'active') throw new Error('activation failed');
    this.assertOpen();
    this.active.set(sessionId, binding);
  }

  isActive(sessionId: string, binding: StoreBinding): boolean {
    const saved = this.active.get(sessionId);
    return (!!this.coordinator || this.light) && !this.closed && !!saved && saved.endpointId === binding.endpointId
      && saved.storeId === binding.storeId && saved.bindingId === binding.bindingId && saved.bindingRevision === binding.bindingRevision;
  }

  isLightActive(sessionId: string, binding: StoreBinding): boolean {
    return this.light && this.isActive(sessionId, binding);
  }

  /** Commit the native inbox mutation under the store's instance commit lock.
   * The intent is durable before authorization; it deliberately contains no input. */
  async admit(sessionId: string, binding: StoreBinding, messageId: string, epoch: string, generation: number,
    current: () => boolean, commit: () => unknown): Promise<void> {
    this.assertOpen();
    if (this.light) {
      const actual = await this.request('/v1/channel/binding', 'GET');
      if (!this.isLightActive(sessionId, binding) || !current() || actual?.status !== 'bound'
        || actual.endpointId !== binding.endpointId || actual.channel !== binding.channel || actual.storeId !== binding.storeId
        || actual.bindingId !== binding.bindingId || actual.bindingRevision !== binding.bindingRevision
        || actual.skillBundleVersion !== binding.skillBundleVersion) throw new StoreAdmissionRejected();
      await commit();
      return;
    }
    if (!this.intentRoot || !this.config || this.config === 'invalid' || !this.coordinator) throw new Error('admission unavailable');
    const coordinator = this.coordinator;
    const identity = { operationId: randomUUID(), hostRunId: this.runId, sessionKey: sessionId,
      bindingId: binding.bindingId, bindingRevision: binding.bindingRevision, phase: 'turn_admission' };
    const moduleUrl = new URL('../store-host/instance-coordination.mjs', import.meta.url).href;
    const { consumeWithAuthorization } = await import(/* @vite-ignore */ moduleUrl);
    await consumeWithAuthorization({ coordinator, url: this.config.url, token: this.config.token, identity,
      prepare: async () => {
        const directory = join(this.intentRoot!, 'store-operation-intents');
        await mkdir(directory, { recursive: true, mode: 0o700 });
        const parent = await open(this.intentRoot!, 'r');
        try { await parent.sync(); } finally { await parent.close(); }
        const file = await open(join(directory, `${identity.operationId}.json`), 'wx', 0o600);
        try {
          await file.writeFile(JSON.stringify({ ...identity, messageId, epoch, generation }));
          await file.sync();
        } finally { await file.close(); }
        const dir = await open(directory, 'r');
        try { await dir.sync(); } finally { await dir.close(); }
      },
      checkLocal: () => this.coordinator === coordinator && this.isActive(sessionId, binding) && current(),
      commit,
    });
  }

  assertOpen(): void {
    if (this.closed || (!this.light && (!this.coordinator || !this.coordinator.ownership('process')()))) throw new Error('host unavailable');
  }

  close(): void { this.closed = true; this.active.clear(); this.coordinator?.close(); this.coordinator = null; this.light = false; }
}
