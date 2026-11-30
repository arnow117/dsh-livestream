import { assertBiliCurrent } from './biliOperations';

const BILI_DOMAINS = ['b23.tv', 'bilibili.com', 'bilivideo.com', 'bilivideo.cn', 'hdslb.com'];

/** Only HTTPS Bilibili-owned names on the standard port may be contacted. */
export function trustedBiliTarget(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.port
      && BILI_DOMAINS.some((domain) => url.hostname === domain || url.hostname.endsWith(`.${domain}`));
  } catch { return false; }
}

/** Follow only a bounded chain of individually validated redirects. */
export interface BiliRequestScope {
  signal: AbortSignal;
  assertCurrent: () => void;
}

export function checkBiliScope(scope?: BiliRequestScope): void {
  assertBiliCurrent();
  scope?.signal.throwIfAborted();
  scope?.assertCurrent();
}

export async function fetchBiliTarget(input: string, init: RequestInit, allowed: (url: string) => boolean = trustedBiliTarget, options?: { scope?: BiliRequestScope; stopAt?: (url: string) => boolean }): Promise<{ response: Response; url: string }> {
  let url = input;
  for (let hop = 0; hop <= 5; hop++) {
    if (!trustedBiliTarget(url) || !allowed(url)) throw new Error('不受信任的 B 站地址');
    checkBiliScope(options?.scope);
    const signal = options?.scope ? AbortSignal.any([options.scope.signal, ...(init.signal ? [init.signal] : [])]) : init.signal;
    const response = await fetch(url, { ...init, signal, redirect: 'manual' });
    checkBiliScope(options?.scope);
    if (![301, 302, 303, 307, 308].includes(response.status)) return { response, url };
    const location = response.headers.get('location');
    void response.body?.cancel();
    if (!location || hop === 5) throw new Error('B 站重定向无效或过多');
    url = new URL(location, url).href;
    if (!trustedBiliTarget(url) || !allowed(url)) throw new Error('不受信任的 B 站地址');
    checkBiliScope(options?.scope);
    if (options?.stopAt?.(url)) return { response, url };
  }
  throw new Error('B 站重定向过多');
}

/** API requests retain their original host, including on redirects. */
export function biliApiHost(host: 'api.bilibili.com' | 'api.live.bilibili.com'): (url: string) => boolean {
  return (value) => new URL(value).hostname === host;
}

/** Media and subtitle files are served from Bilibili's CDN domains. */
export function biliCdnTarget(value: string): boolean {
  const host = new URL(value).hostname;
  return ['bilivideo.com', 'bilivideo.cn', 'hdslb.com'].some((domain) => host === domain || host.endsWith(`.${domain}`));
}
