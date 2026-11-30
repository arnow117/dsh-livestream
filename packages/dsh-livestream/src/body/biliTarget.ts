import { assertBiliCurrent } from '../shared/biliOperations';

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
export async function fetchBiliTarget(input: string, init: RequestInit): Promise<{ response: Response; url: string }> {
  let url = input;
  for (let hop = 0; hop <= 5; hop++) {
    if (!trustedBiliTarget(url)) throw new Error('不受信任的 B 站地址');
    assertBiliCurrent();
    const response = await fetch(url, { ...init, redirect: 'manual' });
    assertBiliCurrent();
    if (![301, 302, 303, 307, 308].includes(response.status)) return { response, url };
    const location = response.headers.get('location');
    void response.body?.cancel();
    if (!location || hop === 5) throw new Error('B 站重定向无效或过多');
    url = new URL(location, url).href;
  }
  throw new Error('B 站重定向过多');
}
