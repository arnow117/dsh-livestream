/**
 * 舞台服务器：插件自己开一个端口（DSH 网页版和桌面版都能用），OBS 的浏览器源直接打开它。
 *
 *   GET  /?token=…                 舞台页（按当前模板摆好挂件）
 *   GET  /stage.js /stage.css       舞台页的代码（插件包 lib/）
 *   GET  /characters/<id>/<file>   角色包、/templates/<id>/<file> 模板（见 packs.ts）
 *   GET  /events?token=…           舞台事件流（SSE）
 *   POST /said?id=…&token=…        舞台念完一句
 *   GET  /video?id=…&token=…       正在放的视频（转发 B 站 CDN，带它要的 Referer，支持 Range）
 *   POST /media?id=…&state=…&token=…  视频开始放、放完、放不出来
 *
 * 所有请求都要带 token（OBS 里填的地址自带），只监听本机。
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { extname, join, normalize, sep } from 'node:path';
import { Readable } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { LOCAL_STAGE_BODY_LIMIT, parseLocalStageAttachBody, parseLocalStageOriginHeader, parseLocalStageReattachBody, parseLocalStageReportBody, type LocalStageAttachBody, type LocalStageReattachBody, type LocalStageReportBody } from '../shared/localStage';
import type { StageDesignSnapshot } from '../shared/stageDesign';
import type { AssetType } from '../shared/stageDesign';
import { MANAGED_STAGE_PROTOCOL, OWNED_OUTPUT_PROTOCOL, type StageEvent } from '../stage/protocol';
import type { Packs } from './packs';
import type { Stage } from './stage';
import { biliCdnTarget, fetchBiliTarget } from '../shared/biliTarget';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webm': 'video/webm',
  '.mp4': 'video/mp4',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.mp3': 'audio/mpeg',
};

export interface StageServerOptions {
  port: number;
  token: string;
  /** 插件包目录（有 lib/、stage/） */
  packageDir: string;
  packs: Packs;
  stage: Stage;
  /** 现在用哪个角色、哪个模板 */
  current(): { character: string; template: string };
  /** 主人保存的舞台设计（REQ-023）：hello 里带给新连上的舞台页 */
  design?: () => StageDesignSnapshot;
  /**
   * 舞台素材：ID 在当前提交的清单内才给文件路径和类型；未知或撤下的 ID 拒绝。
   * 舞台 token 只读：这套接口不提供任何写入。
   */
  designAsset?: { resolve(id: string): { file: string; type: AssetType } | null };
  /** 舞台上放的视频：id → CDN 地址；舞台的回执 */
  media?: {
    source(id: string): string | null;
    report(id: string, state: 'playing' | 'ended' | 'error', positionSec?: number, detail?: string): void;
  };
  /**
   * 本机舞台控制（REQ-023 / FEAT-020-T002）：宿主进程内控制实例。
   * attach 校验（单次打开凭证、精确 Stage origin、当前有效正式 watcher、单绑定）在实例里做；
   * reattach 校验（窗口会话凭证、单绑定、原 watcher 已离线）续接同窗口刷新后的绑定；
   * report 匹配当前绑定并按 reportSeq 单调发布。
   */
  localStage?: {
    attach(input: LocalStageAttachBody, expectedOrigin: string): { bindingId: string; reportToken: string; sessionToken: string };
    reattach(input: LocalStageReattachBody, expectedOrigin: string): { bindingId: string; reportToken: string };
    report(input: LocalStageReportBody): { ok: true };
  };
  log?(level: 'info' | 'warn', message: string): void;
}

export class StageServer {
  private server: Server | null = null;

  /** 舞台页代码的版本：lib/stage.js 的修改时间。插件更新、DSH 重启后变，开着的舞台页（OBS）看到就自己刷新 */
  private readonly build: string;

  constructor(private readonly options: StageServerOptions) {
    const script = join(options.packageDir, 'lib', 'stage.js');
    this.build = existsSync(script) ? String(Math.round(statSync(script).mtimeMs)) : '';
  }

  get url(): string {
    const address = this.server?.address();
    const port = address && typeof address !== 'string' && address.port > 0
      ? address.port
      : this.options.port;
    return `http://127.0.0.1:${port}/?token=${this.options.token}`;
  }

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      const server = createServer((req, res) => {
        this.handle(req, res).catch((err) => {
          this.options.log?.('warn', `舞台请求出错：${(err as Error).message}`);
          if (!res.headersSent) res.writeHead(500);
          res.end();
        });
      });
      server.requestTimeout = 0;
      server.once('error', reject);
      server.listen(this.options.port, '127.0.0.1', () => {
        server.off('error', reject);
        this.server = server;
        resolve();
      });
    });
  }

  stop(): void {
    this.server?.closeAllConnections();
    this.server?.close();
    this.server = null;
  }

  // ── 请求 ────────────────────────────────────────────

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.searchParams.get('token') !== this.options.token) {
      res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('舞台地址不对：请从 DSH 的直播控制台复制完整地址（带 token）。');
      return;
    }
    const path = url.pathname;
    if (req.method === 'POST' && path === '/stage-output/ack') {
      if (parseLocalStageOriginHeader(req.headers.origin) !== this.stageOrigin()) {
        res.writeHead(401, JSON_HEADERS); res.end(JSON.stringify({ ok: false })); return;
      }
      if (!/^application\/(?:[\w!#$%&'*^.~-]+\+)?json(?:\s*;.*)?$/i.test(String(req.headers['content-type'] ?? ''))) {
        res.writeHead(415, JSON_HEADERS); res.end(JSON.stringify({ ok: false })); return;
      }
      const body = await this.boundedJson(req);
      if (!body.ok) { res.writeHead(body.reason === 'oversize' ? 413 : 400, JSON_HEADERS); res.end(JSON.stringify({ ok: false })); return; }
      const ok = this.options.stage.acceptManagedReceipt(body.value);
      res.writeHead(ok ? 200 : 409, JSON_HEADERS); res.end(JSON.stringify({ ok })); return;
    }
    if (req.method === 'POST' && path === '/audio') {
      const result = url.searchParams.get('state');
      if (result === 'ended' || result === 'error') this.options.stage.audioResult(url.searchParams.get('id') ?? '', result, url.searchParams.get('watcher') ?? '');
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method === 'POST' && path === '/said') {
      if (url.searchParams.get('audio') === 'ended') this.options.stage.audioResult(url.searchParams.get('id') ?? '', 'ended', url.searchParams.get('watcher') ?? '');
      this.options.stage.said(url.searchParams.get('id') ?? '');
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method === 'POST' && path === '/media') {
      const state = url.searchParams.get('state');
      if (state === 'playing' || state === 'ended' || state === 'error') {
        if (state === 'error') this.options.log?.('warn', `舞台放视频出错：${(url.searchParams.get('detail') ?? '').slice(0, 200)}`);
        this.options.media?.report(url.searchParams.get('id') ?? '', state, Number(url.searchParams.get('at') ?? NaN), url.searchParams.get('detail') ?? undefined);
      }
      res.writeHead(204);
      res.end();
      return;
    }
    // ── 本机舞台控制（T002）：attach 单次绑定、report 专用回执；有界 JSON、固定错误码。
    // 来源以 HTTP Origin 头为准（缺失 / null / 与精确 Stage origin 不符一律 401），不在体内自报。
    if (req.method === 'POST' && (path === '/local-stage/attach' || path === '/local-stage/reattach' || path === '/local-stage/report')) {
      if (!this.options.localStage) {
        res.writeHead(404, JSON_HEADERS);
        res.end(JSON.stringify({ ok: false, error: '本机舞台控制未启用' }));
        return;
      }
      const origin = parseLocalStageOriginHeader(req.headers.origin);
      if (origin !== this.stageOrigin()) {
        res.writeHead(401, JSON_HEADERS);
        res.end(JSON.stringify({ ok: false, error: '请求来源不是本舞台：请在舞台窗口内操作' }));
        return;
      }
      if (!/^application\/(?:[\w!#$%&'*^.~-]+\+)?json(?:\s*;.*)?$/i.test(String(req.headers['content-type'] ?? ''))) {
        res.writeHead(415, JSON_HEADERS);
        res.end(JSON.stringify({ ok: false, error: '请求须为 application/json' }));
        return;
      }
      const body = await this.boundedJson(req);
      if (!body.ok) {
        res.writeHead(body.reason === 'oversize' ? 413 : 400, JSON_HEADERS);
        res.end(JSON.stringify({ ok: false, error: body.reason === 'oversize' ? '请求超过大小上限' : '请求无效' }));
        return;
      }
      try {
        if (path === '/local-stage/attach') {
          const input = parseLocalStageAttachBody(body.value);
          if (!input) {
            res.writeHead(400, JSON_HEADERS);
            res.end(JSON.stringify({ ok: false, error: 'attach 请求无效' }));
            return;
          }
          const result = this.options.localStage.attach(input, origin);
          res.writeHead(200, JSON_HEADERS);
          res.end(JSON.stringify({ ok: true, bindingId: result.bindingId, reportToken: result.reportToken, sessionToken: result.sessionToken }));
          return;
        }
        if (path === '/local-stage/reattach') {
          const input = parseLocalStageReattachBody(body.value);
          if (!input) {
            res.writeHead(400, JSON_HEADERS);
            res.end(JSON.stringify({ ok: false, error: 'reattach 请求无效' }));
            return;
          }
          const result = this.options.localStage.reattach(input, origin);
          res.writeHead(200, JSON_HEADERS);
          res.end(JSON.stringify({ ok: true, bindingId: result.bindingId, reportToken: result.reportToken }));
          return;
        }
        const input = parseLocalStageReportBody(body.value);
        if (!input) {
          res.writeHead(400, JSON_HEADERS);
          res.end(JSON.stringify({ ok: false, error: '回执无效' }));
          return;
        }
        this.options.localStage.report(input);
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({ ok: true }));
      } catch (error) {
        const status = (error as { status?: number }).status === 409 ? 409 : (error as { status?: number }).status === 401 ? 401 : 400;
        res.writeHead(status, JSON_HEADERS);
        res.end(JSON.stringify({ ok: false, error: ((error as Error).message || '请求失败').slice(0, 200) }));
      }
      return;
    }
    if (req.method !== 'GET') {
      res.writeHead(405);
      res.end();
      return;
    }
    if (path === '/events') return this.events(req, res, url);
    if (path === '/video') return this.video(req, res, url.searchParams.get('id') ?? '');
    // 随包试播素材（T002）：固定白名单、固定 MIME + nosniff，视频有界 Range
    if (path === '/local-stage-trial/video.webm') return this.trialAsset(res, 'video.webm', req.headers.range);
    if (path === '/local-stage-trial/game.html') return this.trialAsset(res, 'game.html');
    if (path.startsWith('/stage-design-assets/')) return this.designAsset(res, url, req.headers.range);
    if (path === '/' || path === '/index.html') return this.file(res, join(this.options.packageDir, 'stage', 'index.html'));
    if (path === '/stage.js') return this.file(res, join(this.options.packageDir, 'lib', 'stage.js'));
    if (path === '/stage.css') return this.file(res, join(this.options.packageDir, 'stage', 'stage.css'));
    const pack = /^\/(characters|templates)\/([\w-]{1,64})\/(.+)$/.exec(path);
    if (pack) {
      const dir = this.options.packs.dir(pack[1] as 'characters' | 'templates', pack[2]);
      if (dir) return this.file(res, join(dir, decodeURIComponent(pack[3])), dir);
    }
    res.writeHead(404);
    res.end();
  }

  private events(req: IncomingMessage, res: ServerResponse, url: URL): void {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
    });
    const send = (event: StageEvent) => res.write(`data: ${JSON.stringify(event)}\n\n`);
    const { character, template } = this.options.current();
    const c = this.options.packs.character(character);
    const t = this.options.packs.template(template);
    const watcherId = randomUUID();
    const managed = url.searchParams.get('outputProtocol') === OWNED_OUTPUT_PROTOCOL && url.searchParams.get('managedProtocol') === MANAGED_STAGE_PROTOCOL;
    if (c && t) send({
      v: 1, type: 'hello', character: c, template: t, build: this.build, outputEpoch: this.options.stage.outputEpoch,
      ...(this.options.design ? { design: this.options.design() } : {}),
      ...(url.searchParams.get('preview') !== '1' ? { watcherId } : {}), ...(managed ? { managedProtocol: MANAGED_STAGE_PROTOCOL } : {}), at: Date.now(),
    });
    // ?preview=1：控制台里的预览，静音、不回执
    const unsubscribe = this.options.stage.subscribe(send, url.searchParams.get('preview') !== '1', url.searchParams.get('outputProtocol') ?? undefined, watcherId, managed && c && t ? MANAGED_STAGE_PROTOCOL : undefined);
    const ping = setInterval(() => { if (managed) send({ v: 1, type: 'stage-heartbeat', watcherId, at: Date.now() }); else res.write(': ping\n\n'); }, 15_000);
    req.on('close', () => {
      clearInterval(ping);
      unsubscribe();
    });
  }

  /** attach/报文的精确 Stage origin（请求本身就只来自 loopback；origin 再逐字比对） */
  private stageOrigin(): string {
    const address = this.server?.address();
    const port = address && typeof address !== 'string' && address.port > 0 ? address.port : this.options.port;
    return `http://127.0.0.1:${port}`;
  }

  /** 有界 JSON 读取（本机舞台控制 attach/report）：区分超大与坏形状；超大时排空请求再回 413 */
  private boundedJson(req: IncomingMessage): Promise<{ ok: true; value: unknown } | { ok: false; reason: 'oversize' | 'invalid' }> {
    return new Promise((resolve) => {
      const chunks: Buffer[] = [];
      let size = 0;
      let oversize = false;
      req.on('data', (chunk: Buffer) => {
        size += chunk.byteLength;
        if (size > LOCAL_STAGE_BODY_LIMIT) {
          oversize = true;
          chunks.length = 0;
          return;
        }
        if (!oversize) chunks.push(chunk);
      });
      req.on('end', () => {
        if (oversize) return resolve({ ok: false, reason: 'oversize' });
        if (!chunks.length) return resolve({ ok: false, reason: 'invalid' });
        try { resolve({ ok: true, value: JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown }); }
        catch { resolve({ ok: false, reason: 'invalid' }); }
      });
      req.on('error', () => resolve({ ok: false, reason: 'invalid' }));
    });
  }

  /** 随包试播素材：只认两个固定文件名，从本包 assets/local-stage-trial/ 读常规文件 */
  private trialAsset(res: ServerResponse, name: 'video.webm' | 'game.html', rangeHeader?: string): void {
    const file = join(this.options.packageDir, 'assets', 'local-stage-trial', name);
    let bytes: Buffer;
    try {
      if (!statSync(file).isFile()) throw new Error('missing');
      bytes = readFileSync(file);
    } catch {
      res.writeHead(404, { 'x-content-type-options': 'nosniff' });
      res.end();
      return;
    }
    // 试播素材零脚本、零外部资源：CSP 兜底（HTML 内联样式仍可用）
    this.serveBoundedBytes(res, bytes, name === 'video.webm' ? 'video/webm' : 'text/html; charset=utf-8', rangeHeader,
      "default-src 'none'; style-src 'unsafe-inline'; img-src data:; script-src 'none'; connect-src 'none'; frame-ancestors *");
  }

  /** 固定 MIME + nosniff 的字节响应；带 Range 时回有界窗口（每次最多 RANGE_WINDOW 字节） */
  private serveBoundedBytes(res: ServerResponse, bytes: Buffer, contentType: string, rangeHeader?: string, contentSecurityPolicy?: string): void {
    const headers: Record<string, string> = {
      ...(contentSecurityPolicy ? { 'content-security-policy': contentSecurityPolicy } : {}),
      'content-type': contentType,
      'cache-control': 'no-store',
      'accept-ranges': 'bytes',
      'x-content-type-options': 'nosniff',
    };
    const range = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader ?? '');
    if (range && (range[1] || range[2])) {
      // 后缀形式 bytes=-N：最后 N 字节；否则起止区间（终点再夹有界窗口）
      const start = range[1] ? Number(range[1]) : Math.max(0, bytes.byteLength - Number(range[2]));
      const end = Math.min(bytes.byteLength - 1, start + RANGE_WINDOW - 1, range[1] && range[2] ? Number(range[2]) : bytes.byteLength - 1);
      if (!Number.isSafeInteger(start) || start < 0 || start >= bytes.byteLength || end < start) {
        res.writeHead(416, { ...headers, 'content-range': `bytes */${bytes.byteLength}` });
        res.end();
        return;
      }
      res.writeHead(206, { ...headers, 'content-range': `bytes ${start}-${end}/${bytes.byteLength}`, 'content-length': String(end - start + 1) });
      res.end(bytes.subarray(start, end + 1));
      return;
    }
    res.writeHead(200, { ...headers, 'content-length': String(bytes.byteLength) });
    res.end(bytes);
  }

  /** 转发视频：B 站 CDN 要 Referer；浏览器拖进度、OBS 边下边放都靠 Range */
  private async video(req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
    const source = this.options.media?.source(id);
    if (!source) {
      res.writeHead(404);
      res.end();
      return;
    }
    const abort = new AbortController();
    req.on('close', () => abort.abort());
    let upstream: Response;
    try {
      ({ response: upstream } = await fetchBiliTarget(source, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
          Referer: 'https://www.bilibili.com/',
          ...(req.headers.range ? { Range: req.headers.range } : {}),
        },
        signal: abort.signal,
      }, biliCdnTarget));
    } catch (err) {
      if (!abort.signal.aborted) this.options.log?.('warn', `视频取不到：${(err as Error).message}`);
      if (!res.headersSent) res.writeHead(502);
      res.end();
      return;
    }
    const headers: Record<string, string> = { 'content-type': upstream.headers.get('content-type') ?? 'video/mp4', 'accept-ranges': 'bytes', 'cache-control': 'no-store' };
    for (const name of ['content-length', 'content-range']) {
      const value = upstream.headers.get(name);
      if (value) headers[name] = value;
    }
    res.writeHead(upstream.status, headers);
    if (!upstream.body) return void res.end();
    Readable.fromWeb(upstream.body as import('node:stream/web').ReadableStream).on('error', () => res.destroy()).pipe(res);
  }

  private file(res: ServerResponse, file: string, within?: string): void {
    const resolved = normalize(file);
    // 只给包里或用户目录里的文件（防 ../ 跳出去）
    if (within && !resolved.startsWith(normalize(within) + sep)) {
      res.writeHead(403);
      res.end();
      return;
    }
    if (!existsSync(resolved) || !statSync(resolved).isFile()) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, {
      'content-type': TYPES[extname(resolved).toLowerCase()] ?? 'application/octet-stream',
      'cache-control': extname(resolved) === '.html' || extname(resolved) === '.js' ? 'no-store' : 'max-age=3600',
    });
    res.end(readFileSync(resolved));
  }

  /**
   * 主人上传的舞台素材：固定 MIME（类型来自保存时的签名判定）+ nosniff，不给目录、不给原文件名。
   * 视频支持有界字节 Range（每次最多回 RANGE_WINDOW 字节），拖进度、边下边播都够用。
   */
  private designAsset(res: ServerResponse, url: URL, rangeHeader: string | undefined): void {
    const id = /^\/stage-design-assets\/([\da-f]{32})$/.exec(url.pathname)?.[1];
    const asset = id ? this.options.designAsset?.resolve(id) : null;
    if (!asset) {
      res.writeHead(404);
      res.end();
      return;
    }
    let bytes: Buffer;
    try { bytes = readFileSync(asset.file); } catch {
      res.writeHead(404);
      res.end();
      return;
    }
    this.serveBoundedBytes(res, bytes, asset.type, rangeHeader);
  }
}

/** Range 响应的窗口上限：一次最多回 4 MiB，浏览器自己接着要 */
const RANGE_WINDOW = 4 * 1024 * 1024;

/** 本机舞台控制 attach/report 的 JSON 响应头（固定 application/json） */
const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };
