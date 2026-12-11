import { isIP } from 'node:net';
import booleanPointInPolygon from '@turf/boolean-point-in-polygon';
import { WeatherCache, type WeatherCacheEntry, type WeatherCacheKind } from './weatherCache';
import type { QueryRequest, QueryResult, QuerySource, WeatherQueryContext } from '../shared/readOnlyQuery';
import {
  ISO_PROVINCE_NAMES,
  PROVINCE_CODE_SHAPE,
  REGION_ALIASES,
  adminLevelOf,
  normalizedProvinceName,
  provinceOfAdminName,
} from './adminDivisions';

/** 行上省级 state 锚的归一：能映射到已知省级行政区（含自治区简称）时返回全称，未知名返回 null（不可核对）。 */
function knownStateProvince(state: unknown): string | null {
  if (typeof state !== 'string' || !state) return null;
  const normalized = normalizedProvinceName(state);
  return normalized !== null && provinceOfAdminName(normalized) === normalized ? normalized : null;
}

const GEO_DEFAULT = 'https://nominatim.openstreetmap.org/search';
const AWC = 'https://aviationweather.gov/api/data/metar';
const MET = 'https://api.met.no/weatherapi/locationforecast/2.0/compact';
const USER_AGENT = 'dsh-livestream/0.0.1 (https://github.com/arnow117/dsh-livestream)';
const MAX_BYTES = 1024 * 1024;
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

type WeatherRequest = Extract<QueryRequest, { kind: 'weather' }>;
type Area = { lat: number; lon: number; bbox: [number, number, number, number]; geometry: any };
interface WeatherOptions {
  cacheFile: string;
  geocoderUrl?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  onDiagnostic?: (code: string) => void;
}

/** 五个省级自治区的全称与通用简称；匹配时仍以地理编码数据自身的 state 字段为准。 */
const AUTONOMOUS_REGIONS = REGION_ALIASES;
const HAN_ONLY = /^[\u4e00-\u9fff]+$/;
/** 结尾的一个层级字（含多字后缀）；「州」也是常见城市名用字（杭州、苏州），只在结尾作为层级字。 */
const LEAF_SUFFIX = /(?:自治县|自治旗|自治州|[市县区盟旗州])$/;

/** 行自身归属锚互相矛盾（代码对代码、代码对 state/city）的裁决值：与「未知」「明确异地」三者保持区分。 */
const CODE_CONFLICT = Symbol('municipality-code-conflict');

/**
 * 行上可信且无冲突的省级行政代码锚（2026-12-03 生产实测：北京市朝阳区行缺 state、city 为本名，
 * ISO3166-2-lvl4=CN-BJ 是该行唯一的省级归属锚；长春市朝阳区行带 state=吉林省 + CN-JL）。
 * - 恰有一个已映射省级代码、且不与行上其余省级形状代码或已有 state/省级名字面 city 锚矛盾
 *   → 返回该省级行政区名（直辖市或省/自治区，第三轮复审 3b：代码表扩展到全部省级）；
 * - 行自身锚互相矛盾（多个互斥省级代码、并存未映射的省级形状代码、代码与 state 不一致、
 *   代码与省级名字面 city 锚不一致——如 city=北京市 + CN-JL，或 state=北京市 + city=长春市
 *   的跨省自相矛盾行，第四轮复审 r4-geocoder 反例）→ 返回 CODE_CONFLICT：
 *   该行数据不可信，任何分支不得采信；
 * - 没有省级代码或代码不可解析 → 返回 null：维持既有锚核对，不据此放宽。
 * city 与行本名相同的自指锚不参与矛盾判定（生产实测直辖市/区县行的 city 常为本名）；
 * city 为代码省级的下级归属（provinceOfAdminName(city) === 代码省级，如长春市 + CN-JL）
 * 不是矛盾（复审 3b 裁决的边界）；state 按自治区全称/简称归一后比对（内蒙古 ↔ 内蒙古自治区）。
 */
function municipalityCodeAnchor(row: any): string | null | typeof CODE_CONFLICT {
  const address = row?.address;
  if (!address || typeof address !== 'object') return null;
  const values = new Set<string>();
  for (const [key, value] of Object.entries(address)) {
    if (!/^ISO3166-2/i.test(key) || typeof value !== 'string') continue;
    values.add(value.trim().toUpperCase());
  }
  const mappedNames = new Set<string>();
  for (const value of values) {
    const name = ISO_PROVINCE_NAMES[value];
    if (name) mappedNames.add(name);
  }
  if (mappedNames.size > 1) return CODE_CONFLICT;
  if (mappedNames.size === 1) {
    const [name] = [...mappedNames];
    const [code] = [...values].filter((value) => ISO_PROVINCE_NAMES[value] === name);
    for (const value of values) {
      // 并存另一个省级行政区划代码（如 CN-JL 与 CN-BJ 同行，或未映射的省级形状代码）→ 行自身矛盾，不取其一采信
      if (value !== code && PROVINCE_CODE_SHAPE.test(value)) return CODE_CONFLICT;
    }
    // 行本名自身是已知行政区（如行名「长春市」属吉林省）而可信代码指向另一省级（CN-BJ）：
    // 自指 city 豁免不掩盖行名归属与代码锚的矛盾（第五轮复审 r5 反例）→ 行不可信
    const nameProvince = provinceOfAdminName(row?.name);
    if (nameProvince !== null && nameProvince !== name) return CODE_CONFLICT;
    const state: unknown = address.state;
    const city: unknown = address.city;
    const stateProvince = knownStateProvince(state);
    if (stateProvince !== null && stateProvince !== name) return CODE_CONFLICT;
    if (typeof city === 'string' && city !== '' && city !== name && city !== row.name) {
      // 已知行政区 city 锚必须归属代码省级：跨省（city=长春市 + CN-BJ、city=北京市 + CN-JL）
      // 是行自身矛盾；未知层级名的 city 维持既有核对不据此放宽
      const cityProvince = provinceOfAdminName(city);
      if (cityProvince !== null && cityProvince !== name) return CODE_CONFLICT;
      const cityLevel = adminLevelOf(city);
      if (cityLevel !== null && cityLevel !== 'prefecture') return CODE_CONFLICT;
    }
    return name;
  }
  return null;
}

/**
 * 行自身 state/city 归属锚的跨省矛盾（无代码行同样适用，第四轮复审 r4-geocoder
 * conflicting-prefecture-no-code 反例）：state 与 city 都能映射到已知省级行政区且互不一致
 * （state=北京市 + city=长春市）→ 该行数据不可信。city 为行本名的自指锚不参与判定；
 * 单侧未知（无法映射省级）不是矛盾，交由逐级核对按「未知」处理。
 */
function rowSelfContradiction(row: any): boolean {
  const address = row?.address;
  if (!address || typeof address !== 'object') return false;
  const state = address.state;
  const city = address.city;
  const stateProvince = knownStateProvince(state);
  // 行本名是已知行政区（行名「长春市」属吉林省）而 state 锚指向另一省级（state=北京市）：
  // 行名自身归属与 state 矛盾（第五轮复审 r5 反例），无论 city 形状与有无代码都不可信
  const nameProvince = provinceOfAdminName(row?.name);
  if (nameProvince !== null && stateProvince !== null && nameProvince !== stateProvince) return true;
  if (typeof city !== 'string' || !city || city === row?.name) return false;
  const cityProvince = provinceOfAdminName(city);
  return stateProvince !== null && cityProvince !== null && stateProvince !== cityProvince;
}

export interface ParsedWeatherLocation {
  kind: 'municipality' | 'province' | 'region' | 'bare';
  /** municipality/province 的前缀名；region 的全称+简称集合；bare 的本名。 */
  readonly names: readonly string[];
  /** municipality 的区县、province/region 的本地名；bare 无。 */
  readonly leaf?: string;
}

/**
 * 本地名字面约束：纯汉字即可（沙市区、津市市等真实地名内含层级用字）。
 * 多级链（如「包头市昆区」）不再靠字面启发式拒绝——它们在数据集里没有对应的单层行政区，
 * 由精确等值匹配 + 唯一性/未消解歧义裁决，终点是澄清而不是误归因。
 */
function isLeafName(name: string): boolean {
  return /^[\u4e00-\u9fff]{1,13}$/.test(name);
}

/**
 * 入口与来源匹配共用的唯一解析器。支持：直辖市（可带区县）、省级（可只写省，本地名可省写层级字）、
 * 自治区全称/简称 + 叶名、裸城市简称。其余（多级链、含标点、非汉字）不受支持。
 */
export function parseWeatherLocation(location: string): ParsedWeatherLocation | null {
  if (typeof location !== 'string') return null;
  const municipality = /^(北京|上海|天津|重庆)市?([\u4e00-\u9fff]{1,13})?$/.exec(location);
  if (municipality && (!municipality[2] || isLeafName(municipality[2]))) {
    return { kind: 'municipality', names: [`${municipality[1]}市`], ...(municipality[2] ? { leaf: municipality[2] } : {}) };
  }
  const province = /^([\u4e00-\u9fff]{2,8}省)([\u4e00-\u9fff]{1,13})?$/.exec(location);
  if (province && (!province[2] || isLeafName(province[2]))) {
    return { kind: 'province', names: [province[1]], ...(province[2] ? { leaf: province[2] } : {}) };
  }
  for (const [full, short] of AUTONOMOUS_REGIONS) {
    const rest = location.startsWith(full) ? location.slice(full.length) : location.startsWith(short) ? location.slice(short.length) : null;
    if (rest && isLeafName(rest)) return { kind: 'region', names: [full, short], leaf: rest };
  }
  if (/^[\u4e00-\u9fff]{2,12}$/.test(location) && !location.endsWith('省') && isLeafName(location)) {
    return { kind: 'bare', names: [location], leaf: location };
  }
  return null;
}

export function isSupportedWeatherLocation(location: string): boolean {
  return parseWeatherLocation(location) !== null;
}

function configuredGeocoder(value: string | undefined): string {
  const url = new URL(value === undefined ? GEO_DEFAULT : value);
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/search'
    || isIP(host) || !host.includes('.') || host === 'localhost'
    || ['.localhost', '.local', '.internal', '.invalid', '.test', '.example', '.onion', '.home.arpa'].some((part) => host.endsWith(part))
    || ['example.com', 'example.org', 'example.net'].includes(host)) throw new Error('geocoder_config_invalid');
  return url.href;
}

function boundedStructure(value: unknown): boolean {
  const stack: Array<{ value: unknown; depth: number }> = [{ value, depth: 0 }];
  let count = 0;
  while (stack.length) {
    const item = stack.pop()!;
    if (++count > 250_000 || item.depth > 20) return false;
    if (item.value && typeof item.value === 'object') {
      for (const child of Object.values(item.value)) stack.push({ value: child, depth: item.depth + 1 });
    }
  }
  return true;
}

/** 叶名候选行政区名：只做数据集精确等值匹配，不做模糊或推断。 */
function localityCandidates(leaf: string): string[] {
  return [leaf, ...['市', '县', '区', '盟', '旗', '州'].map((suffix) => leaf + suffix)];
}

/** 该查询的候选行政区名。带叶名时只认叶名候选：省/自治区前缀只用于归属校验，不扩大匹配面。 */
function locationNameCandidates(parsed: ParsedWeatherLocation): string[] {
  if (parsed.leaf) return localityCandidates(parsed.leaf);
  return [...parsed.names];
}

function municipalityAnchor(row: any, city: string, codeAnchor?: string | null): boolean {
  return [row.address?.city, row.address?.state].includes(city) || codeAnchor === city;
}

/**
 * 单个父级限定与行的归属锚是否一致：「河北省」对 state、「石家庄市」对 city 或 state
 * （「北京市朝阳区」的直辖市行两种形状都可能）、「内蒙古自治区」对全称/简称别名。
 */
function qualifierMatchesRow(row: any, parent: string): boolean {
  const region = AUTONOMOUS_REGIONS.find(([full, short]) => parent === full || parent === short);
  if (region) return [region[0], region[1]].includes(row.address?.state);
  return [row.address?.city, row.address?.state].includes(parent);
}

/** 父级限定栈与行的归属锚是否全部一致。 */
function rowMatchesParent(row: any, parents: string[]): boolean {
  return parents.every((parent) => qualifierMatchesRow(row, parent));
}

/**
 * 同一次逐级判定区分四种结果：matched（全部限定一致）、excluded（任一限定明确不符）、
 * unanchored（缺归属锚、无法核对）、conflicted（行自身归属锚互相矛盾，整行不可信）。
 * 候选裁决由调用方汇总：matched 唯一且无 unanchored/conflicted 才采信。
 */
function classifyRow(row: any, parsed: ParsedWeatherLocation, parents?: string[]): 'matched' | 'excluded' | 'unanchored' | 'conflicted' {
  if (!row || row.category !== 'boundary' || row.type !== 'administrative' || row.address?.country_code !== 'cn') return 'excluded';
  if (!locationNameCandidates(parsed).includes(row.name)) return 'excluded';
  const code = municipalityCodeAnchor(row);
  if (code === CODE_CONFLICT || rowSelfContradiction(row)) return 'conflicted';
  const codeAnchor = code;
  const state: unknown = row.address?.state;
  const hasState = typeof state === 'string' && !!state;
  // 行上 state 锚的省级归一：能映射到已知省级（含自治区简称）才是「明确锚」；
  // 未知名（第四轮复审 r4-geocoder unknown-state 反例）不可核对，只能当「未知」，
  // 不得在任何方向当作明确矛盾排除（同名正确行旁的未知行须澄清而非采信唯一）。
  const stateProvince = hasState ? knownStateProvince(state) : null;
  // city 与行本名相同的自指锚不携带独立归属信息（生产实测直辖市/区县行 city 常为本名）：
  // 它既不能证明限定一致，也不能据此判矛盾（2026-12-03 探针：同名 city=本名 行是「未知」不是「异地」）
  const city: unknown = row.address?.city;
  const hasCityAnchor = typeof city === 'string' && !!city && city !== row.name;
  const municipality = parsed.kind === 'municipality';
  if (parents?.length) {
    // 同一次逐级核对区分三种结果（第三轮复审裁决：按限定层级区分「明确矛盾」与「无法核对」，
    // 不再「有锚不匹配即矛盾」地以省锚排除市级限定）：
    // matched = 全部限定被行上已有锚核对通过（省限定核对 state/代码、市限定核对 city、
    //           直辖市限定可由行上可信且无冲突的 ISO3166-2 代码核对）
    // excluded = 有与本限定同层级（或省级代码）明确不符的锚（限定是省但 state 是另一省级单位、
    //            限定是市但 city 是另一已知市、可信省级代码容纳不了该限定）
    // unanchored = 该限定缺本级锚、且上级锚可能容纳它（如 state=吉林省 缺 city 对「长春市」）
    //              →「未知」，须澄清，不据省锚排除
    let anyContradicted = false;
    let anyUnverifiable = false;
    for (const parent of parents) {
      if (qualifierMatchesRow(row, parent) || codeAnchor === parent) continue;
      const level = adminLevelOf(parent);
      const parentProvince = provinceOfAdminName(parent);
      if (level === 'prefecture') {
        // 地级限定：行上市级已知名（另一地级/省级名）明确不符 → 矛盾；否则看上级锚：
        // state/代码与限定所属省不符 → 矛盾；所属省一致或缺上级锚 → 无法核对（未知）
        const cityLevel = hasCityAnchor ? adminLevelOf(city) : null;
        if (cityLevel !== null && city !== parent) anyContradicted = true;
        else if (parentProvince !== null && ((stateProvince !== null && stateProvince !== parentProvince)
          || (codeAnchor !== null && codeAnchor !== parentProvince))) anyContradicted = true;
        else anyUnverifiable = true;
      } else if (level === 'municipality') {
        // 直辖市限定：state/代码是同级省级锚、city 锚是已知行政区名，明确不符即矛盾
        if ((stateProvince !== null && stateProvince !== parent) || (codeAnchor !== null && codeAnchor !== parent)
          || (hasCityAnchor && city !== parent && adminLevelOf(city) !== null)) anyContradicted = true;
        else anyUnverifiable = true;
      } else if (level === 'province') {
        // 省/自治区限定：state 与代码都是同级锚，明确不符即矛盾；已知行政区 city 锚
        // 归属另一省也矛盾（如 city=长春市 行对「湖北省」限定）；其余无法核对
        if ((stateProvince !== null && stateProvince !== parent) || (codeAnchor !== null && codeAnchor !== parent)
          || (hasCityAnchor && city !== parent && provinceOfAdminName(city) !== null && provinceOfAdminName(city) !== parent)) anyContradicted = true;
        else anyUnverifiable = true;
      } else {
        // 未知层级限定（正常解析不会产生）：无法区分容纳与矛盾，保守按矛盾处理（fail-closed）
        anyContradicted = true;
      }
    }
    if (anyContradicted) return 'excluded';
    if (anyUnverifiable) return 'unanchored';
    // 反向核对：行上已有省级锚（state/可信代码）须与某限定一致，或已知容纳全部限定
    // （复审 3：只问「长春市朝阳区」时 state=吉林省/CN-JL 容纳长春市 → 一致，不排除；
    //   第四轮复审：限定栈是自治区简称「内蒙古」时按别名归一比对，不得当明确矛盾排除）
    const containsAllParents = (provinceName: string) => parents.every((parent) => {
      if (parent === provinceName) return true;
      const parentProvince = provinceOfAdminName(parent);
      return parentProvince !== null && parentProvince === provinceName;
    });
    if (stateProvince !== null && !parents.includes(state as string) && !containsAllParents(stateProvince)) return 'excluded';
    if (codeAnchor && !parents.includes(codeAnchor) && !containsAllParents(codeAnchor)) return 'excluded';
    return 'matched';
  }
  switch (parsed.kind) {
    case 'municipality':
      // 可信代码指向别的直辖市：行自身锚一致、只是明确属于另一直辖市 →「明确异地」排除
      // （复审 3c：不再按行内矛盾拖入澄清；行自身矛盾由 municipalityCodeAnchor 的 CODE_CONFLICT 承担）
      if (codeAnchor && codeAnchor !== parsed.names[0]) return 'excluded';
      if (!parsed.leaf) return municipalityAnchor(row, parsed.names[0], codeAnchor) && row.name === parsed.names[0] ? 'matched' : 'unanchored';
      return municipalityAnchor(row, parsed.names[0], codeAnchor) ? 'matched' : 'unanchored';
    case 'province':
      if (!parsed.leaf) return state === parsed.names[0] && row.name === parsed.names[0] ? 'matched' : 'excluded';
      return state === parsed.names[0] ? 'matched' : 'excluded';
    case 'region':
      return hasState && parsed.names.includes(state as string) ? 'matched' : 'excluded';
    case 'bare':
      return hasState && state !== row.name ? 'matched' : 'unanchored';
  }
}

/** 可信匹配：该行是否就是查询所指的行政区。只认数据集自身的层级锚，不做推断。 */
function matchesLocation(row: any, parsed: ParsedWeatherLocation, parents?: string[]): boolean {
  return classifyRow(row, parsed, parents) === 'matched';
}
/** 区/旗这类重名率高的叶名单独出现时，必须有原文上级行政区限定才能查证。 */
function needsParentQualifier(parsed: ParsedWeatherLocation): boolean {
  return parsed.kind === 'bare' && !!parsed.leaf && /(?:自治区|旗|区)$/.test(parsed.leaf);
}

function geoArea(row: any): Area | null {
  if (!Array.isArray(row.boundingbox) || row.boundingbox.length !== 4) return null;
  const bbox = row.boundingbox.map(Number);
  const [south, north, west, east] = bbox;
  const lat = Number(row.lat);
  const lon = Number(row.lon);
  if (!bbox.every(Number.isFinite) || !Number.isFinite(lat) || !Number.isFinite(lon)
    || south < 18 || north > 54 || west < 73 || east > 135 || south >= north || west >= east
    || lat < south || lat > north || lon < west || lon > east) return null;
  const geometry = row.geojson;
  if (!geometry || !['Polygon', 'MultiPolygon'].includes(geometry.type) || !Array.isArray(geometry.coordinates)) return null;
  const polygons = geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.coordinates;
  if (!polygons.length || polygons.length > 10_000) return null;
  let points = 0;
  for (const polygon of polygons) {
    if (!Array.isArray(polygon) || !polygon.length || polygon.length > 10_000) return null;
    for (const ring of polygon) {
      if (!Array.isArray(ring) || ring.length < 4) return null;
      const first = ring[0];
      const last = ring.at(-1);
      if (!Array.isArray(first) || !Array.isArray(last) || first[0] !== last[0] || first[1] !== last[1]) return null;
      for (const point of ring) {
        if (++points > 50_000 || !Array.isArray(point) || point.length !== 2
          || !point.every((coordinate: unknown) => typeof coordinate === 'number' && Number.isFinite(coordinate))
          || point[0] < west - 1e-7 || point[0] > east + 1e-7 || point[1] < south - 1e-7 || point[1] > north + 1e-7) return null;
      }
    }
  }
  return { lat, lon, bbox: [south, north, west, east], geometry };
}

function inside(area: Area, lon: number, lat: number): boolean {
  return booleanPointInPolygon([lon, lat], area.geometry, { ignoreBoundary: true });
}

function source(name: string, url: string, retrievedAt: string, providerTime: QuerySource['providerTime']): QuerySource {
  return { name, title: null, url, retrievedAt, providerTime };
}

const unknownTime: QuerySource['providerTime'] = { kind: 'unknown', value: null, verbatim: null };
const limited = (message: string): QueryResult => ({ kind: 'weather', status: 'limited', evidenceText: '', sources: [], limitation: message });

export function createWeatherSource(options: WeatherOptions) {
  const now = options.now ?? Date.now;
  const fetchImpl = options.fetchImpl ?? fetch;
  const cache = new WeatherCache(options.cacheFile, now);
  const diagnose = (code: string) => { try { options.onDiagnostic?.(code); } catch { /* diagnostic must not affect queries */ } };
  let requests = 0;

  async function get(url: string, kind: WeatherCacheKind, signal: AbortSignal, lifetime: number | ((data: unknown) => number), context?: WeatherQueryContext): Promise<WeatherCacheEntry> {
    const existing = await cache.get(kind, url, signal);
    if (existing && existing.validUntil > now()) return existing;
    await cache.ensureCapacity(kind, url, signal);
    if (kind === 'geo') await cache.waitForGeo(signal);
    signal.throwIfAborted();
    if (++requests > 3) throw new Error('request_limit');
    // 外发前的授权接缝（第四轮复审 r4-two-requests 反例）：每个独立外发（地理编码/观测/预报）
    // 在实际 fetch 前复核当轮授权；该复核解析之后到 fetchImpl 调用之间没有任何其他 await，
    // 命中缓存的外发不发生、也不复核。授权方声明的保证边界见 executeQuery 的 verifyAuthorized。
    if (context?.authorizeRequest) {
      if (!(await context.authorizeRequest(kind, signal))) throw new Error('request_unauthorized');
    }
    // 授权接缝返回后、fetchImpl 前的信号复查（第五轮复审 P2-3）：授权等待期间的截止/取消
    // 到达时不以 aborted signal 调用 fetchImpl——未外发的请求就此收尾，并发槽随查询结束释放。
    signal.throwIfAborted();
    const headers: Record<string, string> = { 'User-Agent': USER_AGENT, Accept: 'application/json' };
    if (kind === 'forecast' && existing?.lastModified) headers['If-Modified-Since'] = existing.lastModified;
    const response = await fetchImpl(url, { method: 'GET', headers, redirect: 'error', signal });
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      signal.throwIfAborted();
      if (response.status === 304) {
        const properties = (existing?.data as any)?.properties;
        if (kind !== 'forecast' || !existing || !validTime(existing.retrievedAt)
          || !validTime(properties?.meta?.updated_at) || !Array.isArray(properties?.timeseries)) {
          throw new Error('invalid_not_modified');
        }
        const expires = Date.parse(response.headers.get('expires') ?? '');
        const validated = { ...existing, validUntil: Math.max(now() + 3 * HOUR, Number.isFinite(expires) ? expires : 0) };
        await cache.put(kind, validated, signal);
        return validated;
      }
      if (response.status === 204 && kind === 'current') {
        const empty = { url, data: [], retrievedAt: new Date(now()).toISOString(), validUntil: now() + (typeof lifetime === 'number' ? lifetime : lifetime([])) };
        await cache.put(kind, empty, signal);
        return empty;
      }
      if (!response.ok || Number(response.headers.get('content-length')) > MAX_BYTES || !response.body) throw new Error('source_response_failed');
      reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      while (true) {
        signal.throwIfAborted();
        const chunk = await reader.read();
        signal.throwIfAborted();
        if (chunk.done) break;
        size += chunk.value.byteLength;
        if (size > MAX_BYTES) throw new Error('source_too_large');
        chunks.push(chunk.value);
      }
      let data: unknown;
      try { data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))); }
      catch { throw new Error('source_invalid_json'); }
      if (!boundedStructure(data)) throw new Error('source_invalid_shape');
      if (kind === 'geo' && (!Array.isArray(data) || data.length > 3)) throw new Error('geo_invalid');
      if (kind === 'current' && (!Array.isArray(data) || data.length >= 400)) throw new Error('source_incomplete');
      if (kind === 'forecast') {
        const properties = (data as any)?.properties;
        if (!validTime(properties?.meta?.updated_at) || !properties?.meta?.units || !Array.isArray(properties?.timeseries)
          || properties.timeseries.length > 1000) throw new Error('source_invalid_shape');
      }
      const retrievedAt = new Date(now()).toISOString();
      const expires = Date.parse(response.headers.get('expires') ?? '');
      const ttl = typeof lifetime === 'number' ? lifetime : lifetime(data);
      const validUntil = Math.max(now() + ttl, Number.isFinite(expires) && kind === 'forecast' ? expires : 0);
      const lastModified = response.headers.get('last-modified');
      const entry = { url, data, retrievedAt, validUntil, ...(lastModified && lastModified.length <= 200 ? { lastModified } : {}) };
      if (ttl >= 0) await cache.put(kind, entry, signal);
      return entry;
    } finally {
      if (reader) {
        await reader.cancel().catch(() => {});
      } else if (response.body) {
        await response.body.cancel().catch(() => {});
      }
    }
  }

  async function query(request: WeatherRequest, signal: AbortSignal, context?: WeatherQueryContext): Promise<QueryResult> {
    requests = 0;
    try {
      const parsed = parseWeatherLocation(request.location);
      if (!parsed) return { ...limited('地点需要明确的行政区域：请写省或自治区加市或县（支持盟、旗、自治州），或常见城市简称。'), status: 'needs_clarification' };
      // 「朝阳区天气」这类重名率高的叶名，没有原文上级限定时不查证（同名异地风险无法排除）
      if (needsParentQualifier(parsed) && !request.parent?.length) {
        return { ...limited('无法唯一确认该地点对应的行政区域，请补充所属省级区域（如「朝阳区」改为「北京市朝阳区」）。'), status: 'needs_clarification' };
      }
      if (request.date && (!/^\d{4}-\d{2}-\d{2}$/.test(request.date) || !validTime(`${request.date}T00:00:00Z`)
        || new Date(`${request.date}T00:00:00Z`).toISOString().slice(0, 10) !== request.date)) return { ...limited('日期无效。'), status: 'needs_clarification' };
      const geoUrl = new URL(configuredGeocoder(options.geocoderUrl));
      for (const [key, value] of Object.entries({ format: 'jsonv2', q: request.location, countrycodes: 'cn', addressdetails: '1', limit: '3', 'accept-language': 'zh-CN', polygon_geojson: '1' })) geoUrl.searchParams.set(key, value);
      const resolveRows = (data: any[]): { matches: any[]; unresolved: any[] } => {
        const classes = data.map((row) => ({ row, verdict: classifyRow(row, parsed, request.parent?.length ? request.parent : undefined) }));
        const matches = classes.filter(({ verdict }) => verdict === 'matched').map(({ row }) => row);
        // 同名但「核对不了限定（未知）」或「归属锚自相矛盾（冲突）」的行一律保留为未消解歧义
        // （复审 3a：带限定栈时无法核对归属的行不因省锚「看起来排除」而放行——未知行须澄清；
        // 冲突行（数据不可信）既不采信也不当作明确异地放行——只有锚完整指向异地的行才可排除）
        const unresolved = classes.filter(({ verdict }) => verdict === 'unanchored' || verdict === 'conflicted').map(({ row }) => row);
        return { matches, unresolved };
      };
      const geoEntry = await get(geoUrl.href, 'geo', signal, (data) => {
        if (!Array.isArray(data) || data.length > 3) return -1;
        const { matches, unresolved } = resolveRows(data);
        if (matches.length !== 1 || unresolved.length > 0) return HOUR;
        return geoArea(matches[0]) ? 30 * DAY : -1;
      }, context);
      if (!Array.isArray(geoEntry.data) || geoEntry.data.length > 3) throw new Error('geo_invalid');
      const { matches, unresolved } = resolveRows(geoEntry.data);
      if (matches.length !== 1 || unresolved.length > 0) {
        return { ...limited('无法唯一确认该地点对应的单层市或县级行政区域，请按「省或自治区加市或县」或常见城市简称重写（如「朝阳」改为「辽宁省朝阳市」）。'), status: 'needs_clarification' };
      }
      const area = geoArea(matches[0]);
      if (!area) {
        diagnose('geo_invalid_geometry');
        return limited('行政区域边界资料不完整。');
      }
      const osm = source('OpenStreetMap contributors / ODbL', geoUrl.href, geoEntry.retrievedAt, unknownTime);
      const copyright = source('OpenStreetMap 版权 / ODbL', 'https://www.openstreetmap.org/copyright', geoEntry.retrievedAt, unknownTime);
      if (!request.date) {
        const [south, north, west, east] = area.bbox;
        const outward = (value: number, lower: boolean) => ((lower ? Math.floor(value * 1000) : Math.ceil(value * 1000)) / 1000).toFixed(3);
        const url = new URL(AWC);
        url.searchParams.set('bbox', [outward(south, true), outward(west, true), outward(north, false), outward(east, false)].join(','));
        url.searchParams.set('format', 'json');
        url.searchParams.set('hours', '2');
        const current = await get(url.href, 'current', signal, 5 * 60_000, context);
        if (!Array.isArray(current.data) || current.data.length >= 400) return limited('观测数据为空或不完整。');
        const rows = current.data.filter((row: any) => row && typeof row.icaoId === 'string' && /^[A-Z0-9]{4}$/.test(row.icaoId)
          && typeof row.name === 'string' && row.name.length > 0 && row.name.length <= 200
          && typeof row.temp === 'number' && Number.isFinite(row.temp) && Number.isInteger(row.obsTime)
          && typeof row.lat === 'number' && typeof row.lon === 'number' && Number.isFinite(row.lat) && Number.isFinite(row.lon)
          && row.obsTime * 1000 >= now() - 2 * HOUR && row.obsTime * 1000 <= now() + 5 * 60_000
          && inside(area, row.lon, row.lat));
        const unique = new Map<string, any>();
        for (const row of rows) {
          const key = `${row.icaoId}|${row.obsTime}`;
          const previous = unique.get(key);
          if (previous && previous.temp !== row.temp) return limited('同一站点同一时刻的气温数据冲突。');
          if (!previous) unique.set(key, row);
        }
        const selected = [...unique.values()].sort((a, b) => b.obsTime - a.obsTime || a.icaoId.localeCompare(b.icaoId))[0];
        if (!selected) return limited('区域内没有可确认时间的气温观测站。');
        const observed = new Date(selected.obsTime * 1000).toISOString();
        return {
          kind: 'weather', status: 'evidence',
          weatherTemperatures: { kind: 'observed', at: observed, celsius: selected.temp },
          evidenceText: `区域内 ${selected.name}（${selected.icaoId}，${selected.lat}, ${selected.lon}）附近在 ${observed} 的观测气温 ${selected.temp}℃。仅代表该站附近，不代表全市或全区平均。`,
          sources: [source('NOAA Aviation Weather Center', url.href, current.retrievedAt, { kind: 'observed', value: observed, verbatim: observed }), osm, copyright],
          limitation: '观测仅代表所标注的站点和时间。',
        };
      }
      const lat = Number(area.lat.toFixed(4));
      const lon = Number(area.lon.toFixed(4));
      if (!inside(area, lon, lat)) return limited('预报坐标不在所确认行政区域内部。');
      const url = new URL(MET);
      url.searchParams.set('lat', lat.toFixed(4));
      url.searchParams.set('lon', lon.toFixed(4));
      const forecast = await get(url.href, 'forecast', signal, 3 * HOUR, context);
      const properties = (forecast.data as any)?.properties;
      if (!validTime(properties?.meta?.updated_at) || properties?.meta?.units?.air_temperature !== 'celsius'
        || !Array.isArray(properties.timeseries) || properties.timeseries.length > 1000) return limited('预报来源缺少可确认的时间或单位。');
      const formatter = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' });
      const points = properties.timeseries.filter((point: any) => validTime(point?.time) && formatter.format(new Date(point.time)) === request.date
        && typeof point?.data?.instant?.details?.air_temperature === 'number' && Number.isFinite(point.data.instant.details.air_temperature));
      if (!points.length) return limited('该日期没有可确认的预报覆盖。');
      points.sort((a: any, b: any) => Date.parse(a.time) - Date.parse(b.time));
      const displayed = points.slice(0, 24);
      const first = new Date(displayed[0].time).toISOString();
      const text = displayed.map((point: any) => `${new Date(point.time).toISOString()}：${point.data.instant.details.air_temperature}℃`).join('；');
      return {
        kind: 'weather', status: 'evidence',
        weatherTemperatures: { kind: 'forecast', date: request.date, celsius: displayed.map((point: any) => point.data.instant.details.air_temperature) },
        evidenceText: `MET Norway 模型更新时间 ${properties.meta.updated_at}；${request.date} 仅列实际覆盖时点：${text}`,
        sources: [source('MET Norway / CC BY 4.0', url.href, forecast.retrievedAt, { kind: 'forecast', value: first, verbatim: first }), osm, copyright],
        limitation: '这是模式预报，仅列已有时点，不代表全天完整覆盖或实际观测。',
      };
    } catch (error) {
      if (signal.aborted) return { ...limited('查询已取消。'), status: 'cancelled' };
      const code = error instanceof Error && /^[a-z_]{1,60}$/.test(error.message) ? error.message : 'weather_failed';
      diagnose(code);
      // 上游访问/响应异常与「资料不足」分开表述：资料不足各路径有具体的 limited 文案
      // （如「区域内没有可确认时间的气温观测站。」），这里只代表来源暂时访问不了或响应无效。
      return limited('天气来源暂时不可用，请稍后再试。');
    }
  }
  return { query };
}

function validTime(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value)) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 19) === value.slice(0, 19);
}
