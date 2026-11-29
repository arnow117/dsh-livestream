import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { encodeSpeech } from './audioProcess';
import type { Speech } from './tts';
import { DEFAULT_YOVOICE_VOICE } from '../shared/ttsSettings';

const DEFAULT_VOICE = DEFAULT_YOVOICE_VOICE;
const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'timed_out']);
const REQUEST_TIMEOUT_MS = 10_000;
const CLEANUP_TIMEOUT_MS = 20_000;
const POLL_MS = 250;
const MAX_AUDIO_BYTES = 64 * 1024 * 1024;
export const MAX_REFERENCE_BYTES = 20 * 1024 * 1024;

type Job = { requestId: string; status: string; downloadPath?: string };
export interface YovoiceJobJournal {
  begin: (requestId: string) => string;
  settle: (opId: string, terminal: string) => void;
  unknown: (opId: string) => void;
}

type QueueEntry = { signal: AbortSignal; start: () => void; reject: (reason: unknown) => void; abort: () => void };

/** 上游忙：一次只处理一个任务，繁忙时返回 409。这不是终态失败，换个时间可重试。 */
export class YovoiceBusyError extends Error {
  readonly busy = true;
  constructor(message: string) {
    super(message);
    this.name = 'YovoiceBusyError';
  }
}

/** 上传参考音色后返回的上游记录。 */
export interface YovoiceReferenceVoice {
  id: string;
  name: string;
  durationSec: number | null;
}

export interface YovoiceJobRecord {
  requestId: string;
  model: string;
  voice: string;
  referenceId: string | null;
  terminal: string | null;
  at: number;
}

export interface YovoiceClientStatus {
  instanceId: string;
  busy: boolean;
  blocked: boolean;
  queued: number;
  model: string;
  voice: string;
  lastJob: YovoiceJobRecord | null;
}

export class YovoiceClient {
  private readonly base: URL;
  private queue: QueueEntry[] = [];
  private active = false;
  private activeAbort: AbortController | null = null;
  private blocked = false;
  private readonly instanceId = randomBytes(8).toString('hex');
  private lastJob: YovoiceJobRecord | null = null;
  private idleWaiters: Array<() => void> = [];
  private jobJournal: YovoiceJobJournal | null = null;

  setJobJournal(journal: YovoiceJobJournal | null): void { this.jobJournal = journal; }

  constructor(url: string, private readonly token: string, private readonly model = 'voxcpm2-q8', private readonly voice = DEFAULT_VOICE) {
    if (!url || !token) throw new Error('yovoice 需要 YOVOICE_URL 和 YOVOICE_API_TOKEN');
    try {
      this.base = new URL(url);
      if (!['http:', 'https:'].includes(this.base.protocol) || this.base.username || this.base.password || this.base.search || this.base.hash || this.base.pathname !== '/') throw new Error();
    } catch {
      throw new Error('YOVOICE_URL 必须是没有路径或凭据的 HTTP(S) 地址');
    }
  }

  get id(): string { return this.instanceId; }

  /** 队列与终态的当前事实：工作台用它判断「当前队列可接单」。 */
  status(): YovoiceClientStatus {
    return {
      instanceId: this.instanceId,
      busy: this.active,
      blocked: this.blocked,
      queued: this.queue.length,
      model: this.model,
      voice: this.voice,
      lastJob: this.lastJob ? { ...this.lastJob } : null,
    };
  }

  /**
   * 取消本实例在途与排队的任务。收尾用：只影响自己这个实例的队列，
   * 不动别的实例，也不替别人的任务取消。
   */
  async cancelAll(reason: string): Promise<void> {
    this.activeAbort?.abort(new Error(reason));
    const queued = [...this.queue];
    this.queue = [];
    for (const entry of queued) {
      entry.signal.removeEventListener('abort', entry.abort);
      entry.reject(new Error(reason));
    }
    if (this.active) await new Promise<void>((resolve) => this.idleWaiters.push(resolve));
  }

  synthesize(text: string, signal: AbortSignal, model = this.model, voice = this.voice, referenceId?: string | null): Promise<Speech> {
    return this.enqueue(signal, (queuedSignal) => this.runJob(text, queuedSignal, model, voice, referenceId ?? null));
  }

  private enqueue<T>(signal: AbortSignal, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (signal.aborted) return Promise.reject(signal.reason);
    signal = AbortSignal.any([signal, AbortSignal.timeout(90_000)]);
    return new Promise((resolve, reject) => {
      const entry: QueueEntry = {
        signal,
        reject,
        abort: () => {
          this.queue = this.queue.filter((item) => item !== entry);
          reject(signal.reason);
        },
        start: () => {
          const activeAbort = new AbortController();
          this.activeAbort = activeAbort;
          const activeSignal = AbortSignal.any([signal, activeAbort.signal]);
          void work(activeSignal).then(resolve, reject).finally(() => {
            if (this.activeAbort === activeAbort) this.activeAbort = null;
            this.active = false;
            this.drain();
            if (!this.active) { for (const resolve of this.idleWaiters.splice(0)) resolve(); }
          });
        },
      };
      signal.addEventListener('abort', entry.abort, { once: true });
      this.queue.push(entry);
      this.drain();
    });
  }

  hold(): void { this.blocked = true; }

  private drain(): void {
    if (this.active) return;
    while (this.queue.length) {
      const entry = this.queue.shift()!;
      entry.signal.removeEventListener('abort', entry.abort);
      if (entry.signal.aborted) { entry.reject(entry.signal.reason); continue; }
      if (this.blocked) { entry.reject(new Error('yovoice 上一个任务的终态无法确认，已停止提交新任务')); continue; }
      this.active = true;
      entry.start();
      return;
    }
  }

  private async request(path: string, method: string, signal: AbortSignal, body?: unknown): Promise<Response> {
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);
    try {
      return await fetch(new URL(path, this.base), {
        method,
        headers: { Authorization: `Bearer ${this.token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
        redirect: 'error',
        signal: requestSignal,
      });
    } catch {
      if (signal.aborted) throw signal.reason;
      throw new Error(`yovoice ${method} 请求失败或超时`);
    }
  }

  /** 上传参考音色：POST /v1/voices?name=…，请求体是原始音频字节。 */
  async uploadReferenceVoice(name: string, audio: Uint8Array, signal: AbortSignal, commit?: (voice: YovoiceReferenceVoice, signal: AbortSignal) => Promise<void> | void): Promise<YovoiceReferenceVoice> {
    if (!name.trim()) throw new Error('音色名字无效');
    if (!audio.byteLength) throw new Error('录音内容为空');
    if (audio.byteLength > MAX_REFERENCE_BYTES) throw new Error('录音文件超过 20 MiB');
    return this.enqueue(signal, async (queuedSignal) => {
      const voice = await this.uploadReferenceVoiceNow(name, audio, queuedSignal);
      try { await commit?.(voice, queuedSignal); } catch (error) { this.blocked = true; throw error; }
      return voice;
    });
  }

  private async uploadReferenceVoiceNow(name: string, audio: Uint8Array, signal: AbortSignal): Promise<YovoiceReferenceVoice> {
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);
    let response: Response;
    try {
      response = await fetch(new URL(`/v1/voices?name=${encodeURIComponent(name.trim())}`, this.base), {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/octet-stream' },
        body: audio as unknown as BodyInit,
        redirect: 'error',
        signal: requestSignal,
      });
    } catch {
      this.blocked = true;
      if (signal.aborted) throw signal.reason;
      throw new Error('yovoice 参考音色上传失败或超时');
    }
    if (response.status === 413) throw new Error('录音文件超过上游限制');
    if (!response.ok) {
      if (response.status >= 500) this.blocked = true;
      throw new Error(`yovoice 参考音色上传失败 (HTTP ${response.status})`);
    }
    let body: {
      id?: unknown; name?: unknown; duration?: unknown;
    };
    try {
      body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await this.bytes(response, 64 * 1024, requestSignal)));
      if (typeof body.id !== 'string' || !body.id) throw new Error('bad id');
    } catch {
      this.blocked = true;
      throw new Error('yovoice 参考音色响应无效');
    }
    const duration = typeof body.duration === 'number' && Number.isFinite(body.duration) ? body.duration : null;
    return { id: body.id, name: typeof body.name === 'string' ? body.name : name.trim(), durationSec: duration };
  }

  private async bytes(response: Response, limit: number, signal: AbortSignal): Promise<Uint8Array> {
    if (Number(response.headers.get('content-length')) > limit) throw new Error('yovoice 响应过大');
    if (!response.body) throw new Error('yovoice 响应为空');
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        signal.throwIfAborted();
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > limit) throw new Error('yovoice 响应过大');
        chunks.push(value);
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
    return Buffer.concat(chunks);
  }

  private async job(response: Response, id: string, signal: AbortSignal): Promise<Job> {
    if (!response.ok) throw new Error(`yovoice 任务请求失败 (HTTP ${response.status})`);
    let result: Job;
    try { result = JSON.parse(new TextDecoder().decode(await this.bytes(response, 64 * 1024, signal))) as Job; }
    catch { throw new Error('yovoice 任务响应无效'); }
    if (result.requestId !== id || !['running', ...TERMINAL].includes(result.status)) throw new Error('yovoice 任务响应无效');
    return result;
  }

  private async cancelAndConfirm(path: string, id: string): Promise<string | null> {
    const signal = AbortSignal.timeout(CLEANUP_TIMEOUT_MS);
    try {
      let response = await this.request(path, 'DELETE', signal);
      if (response.status === 404) return null;
      let result = await this.job(response, id, signal);
      while (!TERMINAL.has(result.status)) {
        await delay(POLL_MS, undefined, { signal });
        response = await this.request(path, 'GET', signal);
        result = await this.job(response, id, signal);
      }
      return result.status;
    } catch {
      return null;
    }
  }

  private async runJob(text: string, signal: AbortSignal, model: string, voice: string, referenceId: string | null): Promise<Speech> {
    const id = randomBytes(16).toString('hex');
    const path = `/v1/jobs/${id}`;
    let mayExist = false;
    let terminal = false;
    let opId: string | null = null;
    const journal = this.jobJournal;
    try {
      signal.throwIfAborted();
      opId = journal?.begin(id) ?? null;
      // 提交不使用调用者的取消信号：等提交结果确定后再取消服务端任务。
      mayExist = true;
      // VoxCPM2 只在克隆模式读取参考音色；仅提供 voiceId 会被忽略。
      const payload = referenceId
        ? { text, modelId: model, voxMode: 'clone', voiceId: referenceId, seed: 42 }
        : { text, modelId: model, voxMode: 'design', voiceDescription: voice, seed: 42 };
      const response = await this.request(path, 'PUT', AbortSignal.timeout(REQUEST_TIMEOUT_MS), payload);
      if (response.status === 409) {
        // 上游一次只处理一个任务：忙时任务根本没有创建，不能当成未决任务去取消。
        mayExist = false;
        throw new YovoiceBusyError('yovoice 任务请求失败 (HTTP 409)');
      }
      if (response.status >= 400 && response.status < 500) mayExist = false;
      let result = await this.job(response, id, signal);
      terminal = TERMINAL.has(result.status);
      signal.throwIfAborted();
      while (!terminal) {
        await delay(POLL_MS, undefined, { signal });
        result = await this.job(await this.request(path, 'GET', signal), id, signal);
        terminal = TERMINAL.has(result.status);
      }
      this.lastJob = { requestId: id, model, voice, referenceId, terminal: result.status, at: Date.now() };
      if (opId) { journal?.settle(opId, result.status); opId = null; }
      if (result.status !== 'completed') throw new Error(`yovoice 任务结束: ${result.status}`);
      if (!result.downloadPath || !/^\/v1\/audio\/[A-Za-z0-9_-]+$/.test(result.downloadPath)) throw new Error('yovoice 音频下载地址无效');
      const audioSignal = AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);
      const audioResponse = await this.request(result.downloadPath, 'GET', audioSignal);
      if (!audioResponse.ok) throw new Error(`yovoice 音频下载失败 (HTTP ${audioResponse.status})`);
      const wav = await this.bytes(audioResponse, MAX_AUDIO_BYTES, audioSignal);
      const dir = await mkdtemp(join(tmpdir(), 'dsh-yovoice-tts-'));
      try {
        const input = join(dir, 'speech.wav');
        await writeFile(input, wav);
        return await encodeSpeech(input, join(dir, 'speech.mp3'), text, signal);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    } catch (error) {
      if (opId) {
        const result = mayExist && !terminal ? await this.cancelAndConfirm(path, id) : (!mayExist ? 'not-created' : null);
        try {
          if (result) journal?.settle(opId, result);
          else { this.blocked = true; journal?.unknown(opId); }
        } catch { this.blocked = true; }
      } else if (mayExist && !terminal && !(await this.cancelAndConfirm(path, id))) this.blocked = true;
      throw error;
    }
  }
}

let client: YovoiceClient | undefined;
let clientKey = '';
let endpointOverride: string | null = null;
let tokenOverride: string | null = null;
let jobJournal: YovoiceJobJournal | null = null;

export function setYovoiceJobJournal(journal: YovoiceJobJournal | null): void {
  jobJournal = journal;
  client?.setJobJournal(journal);
}

export async function cancelCurrentYovoice(reason: string): Promise<void> {
  await client?.cancelAll(reason);
}

/**
 * 工作台自己启动的语音服务地址与令牌（FEAT-018）。
 * 换实例时旧队列属于旧实例，不能带到新实例：这里清掉缓存的客户端。
 */
export function setYovoiceEndpoint(url: string | null, token: string | null): void {
  endpointOverride = url;
  tokenOverride = token;
  client = undefined;
  clientKey = '';
}

export function resetYovoiceClient(): void {
  client = undefined;
  clientKey = '';
}

/** 当前这一份语音客户端（工作台与宿主共用同一个队列）。 */
export function yovoiceClient(): YovoiceClient {
  const url = endpointOverride ?? process.env.YOVOICE_URL ?? '';
  const token = tokenOverride ?? process.env.YOVOICE_API_TOKEN ?? '';
  const model = process.env.DSH_LIVESTREAM_YOVOICE_MODEL?.trim() || 'voxcpm2-q8';
  const voice = process.env.DSH_LIVESTREAM_YOVOICE_VOICE?.trim() || DEFAULT_VOICE;
  const key = JSON.stringify([url, token, model, voice]);
  if (!client || clientKey !== key) {
    client = new YovoiceClient(url, token, model, voice);
    client.setJobJournal(jobJournal);
    clientKey = key;
  }
  return client;
}

export function synthesizeYovoice(text: string, signal: AbortSignal, model?: string, voice?: string, referenceId?: string | null): Promise<Speech> {
  const instance = yovoiceClient();
  return instance.synthesize(text, signal, model ?? instance.status().model, voice ?? instance.status().voice, referenceId ?? null);
}
