/**
 * 自动汇率（v0.8.0）：打开 App 时从公开接口拉一份以 USD 为基准的全量汇率，
 * 存进 settings（key `fxAuto`），12 小时内不重复拉；失败保留旧值、不打扰用户。
 *
 * 隐私边界：这个请求和基金净值一样只发公共数据请求——不带任何用户信息、
 * 账户名、金额。换算全程 scaled BigInt 十进制，禁止浮点算钱。
 *
 * 口径：rate(A→B) = rates[B] / rates[A]（rates 为 USD 基准表）。
 * 用户手动填写的汇率（fxRates 表）永远优先于自动汇率（见 effectiveFxRates）。
 * 加密计价（BTC/ETH 等）不在公开汇率表内：不自动折算，靠手动汇率或不计入总额。
 * 例外（v0.8.2）：USDT/USDC/DAI/FDUSD/TUSD 是与美元 1:1 锚定的稳定币，
 * 没有手动/直接自动汇率时借用 USD 的有效汇率折算（见 effectiveFxRates 的锚定分支）。
 */
import { db as defaultDb, type FxRate, type MoneyDB } from '../db';
import { convertTotalsPartial, type DailySnapshot } from './calc';
import { fromScaled, isCryptoCurrency, mulScaled, normalizeDecimal, toScaled } from './decimal';
import { getSetting, setSetting } from './repo';

export const FX_AUTO_KEY = 'fxAuto';
export const DISPLAY_CURRENCY_KEY = 'displayCurrency';
/** 自动汇率刷新间隔：12 小时 */
export const FX_REFRESH_INTERVAL_MS = 12 * 3600_000;

const FX_API = 'https://open.er-api.com/v6/latest/USD';
const FACTOR = 10n ** 8n;

export interface FxAutoData {
  /** 拉取时间（ms） */
  fetchedAt: number;
  /** 基准币种（接口固定 USD） */
  base: 'USD';
  /** 1 USD = rates[X] 单位 X；十进制字符串，≤8 位小数 */
  rates: Record<string, string>;
}

/** BigInt 除法，四舍五入（远离零），与 funds.ts 同口径 */
function divRound(num: bigint, den: bigint): bigint {
  if (den === 0n) return 0n;
  const neg = num < 0n !== den < 0n;
  const an = num < 0n ? -num : num;
  const ad = den < 0n ? -den : den;
  let q = an / ad;
  if ((an % ad) * 2n >= ad) q += 1n;
  return neg ? -q : q;
}

/** 十进制字符串除法（scaled）：a / b，四舍五入到 8 位 */
export function divDecimal(a: string, b: string): string {
  const den = toScaled(b);
  if (den === 0n) throw new Error('除数不能为 0');
  return fromScaled(divRound(toScaled(a) * FACTOR, den));
}

/**
 * 把接口给的汇率数（JSON number 或字符串）规范成 ≤8 位小数的十进制字符串。
 * 接口浮点数先 toFixed(10) 去指数记法，再按字符串四舍五入到 8 位（scaled 上限）；
 * 结果 ≤0 或格式不对返回 null。
 */
export function rateToDecimal(v: unknown): string | null {
  let s: string;
  if (typeof v === 'number') {
    if (!Number.isFinite(v) || v <= 0) return null;
    s = v.toFixed(10);
  } else if (typeof v === 'string') {
    s = v.trim();
  } else {
    return null;
  }
  if (!/^\d+(\.\d+)?$/.test(s)) return null;
  const [intPart, frac = ''] = s.split('.');
  const digits9 = (frac + '000000000').slice(0, 9);
  let scaled = BigInt(intPart) * FACTOR + BigInt(digits9) / 10n;
  if (BigInt(digits9) % 10n >= 5n) scaled += 1n;
  if (scaled <= 0n) return null;
  return fromScaled(scaled);
}

/** 解析 open.er-api 的 /latest/USD 响应；结构不对返回 null（只挑 result=success 且含 USD 的） */
export function parseFxResponse(json: unknown): Record<string, string> | null {
  const root = json as { result?: unknown; rates?: unknown } | null;
  if (!root || root.result !== 'success' || typeof root.rates !== 'object' || root.rates === null) return null;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(root.rates as Record<string, unknown>)) {
    const code = k.trim().toUpperCase();
    if (!/^[A-Z0-9]{2,10}$/.test(code)) continue;
    const r = rateToDecimal(v);
    if (r !== null) out[code] = r;
  }
  if (!out.USD || Object.keys(out).length < 10) return null;
  return out;
}

/** 拉取自动汇率（唯一网络出口之一：纯公共数据请求）。失败抛错，由调用方兜底。 */
export async function fetchAutoFx(fetchFn: typeof fetch = fetch, now = Date.now()): Promise<FxAutoData> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 12_000);
  let json: unknown;
  try {
    const res = await fetchFn(FX_API, { signal: ctrl.signal });
    if (!res.ok) throw new Error(`汇率接口 HTTP ${res.status}`);
    json = await res.json();
  } finally {
    clearTimeout(timer);
  }
  const rates = parseFxResponse(json);
  if (!rates) throw new Error('汇率接口返回异常');
  return { fetchedAt: now, base: 'USD', rates };
}

/** 校验 settings 里存的 fxAuto（备份恢复/旧数据都可能不合规，不合规按没有处理） */
export function parseFxAutoSetting(value: unknown): FxAutoData | null {
  const v = value as { fetchedAt?: unknown; rates?: unknown } | null;
  if (!v || typeof v !== 'object') return null;
  if (typeof v.fetchedAt !== 'number' || !Number.isFinite(v.fetchedAt) || v.fetchedAt <= 0) return null;
  if (typeof v.rates !== 'object' || v.rates === null) return null;
  const rates: Record<string, string> = {};
  for (const [k, raw] of Object.entries(v.rates as Record<string, unknown>)) {
    if (typeof raw !== 'string') continue;
    const n = normalizeDecimal(raw);
    if (n !== null) rates[k.toUpperCase()] = n;
  }
  if (!rates.USD) return null;
  return { fetchedAt: v.fetchedAt, base: 'USD', rates };
}

/** 是否该刷新自动汇率：从未拉过、或距上次已超过 12 小时 */
export function shouldRefreshFx(auto: FxAutoData | null, now = Date.now()): boolean {
  return !auto || now - auto.fetchedAt >= FX_REFRESH_INTERVAL_MS;
}

/**
 * 打开 App 时调用：过期才拉新汇率并存 settings；任何失败都静默（保留旧值、不打扰用户）。
 * 返回 true 表示本次成功刷新。
 */
export async function refreshAutoFxIfStale(d: MoneyDB = defaultDb, now = Date.now(), fetchFn: typeof fetch = fetch): Promise<boolean> {
  const cur = parseFxAutoSetting(await getSetting<unknown>(FX_AUTO_KEY, null, d));
  if (!shouldRefreshFx(cur, now)) return false;
  try {
    const data = await fetchAutoFx(fetchFn, now);
    await setSetting(FX_AUTO_KEY, data, d, now);
    return true;
  } catch {
    return false;
  }
}

/** 自动汇率的交叉汇率：1 单位 from = ? 单位 to（rates[to] / rates[from]）；缺任一币种返回 null */
export function autoCrossRate(auto: FxAutoData | null, from: string, to: string): string | null {
  if (!auto) return null;
  if (from === to) return '1';
  const rf = auto.rates[from];
  const rt = auto.rates[to];
  if (!rf || !rt) return null;
  try {
    return divDecimal(rt, rf);
  } catch {
    return null;
  }
}

/** 与美元 1:1 锚定的稳定币：公开汇率表不收录，但其设计锚就是 1 币 = 1 USD */
export const USD_ANCHORED_STABLECOINS: ReadonlySet<string> = new Set(['USDT', 'USDC', 'DAI', 'FDUSD', 'TUSD']);

export function isUsdAnchoredStablecoin(currency: string): boolean {
  return USD_ANCHORED_STABLECOINS.has((currency ?? '').trim().toUpperCase());
}

/** 有效汇率条目是否来自稳定币锚定（id 前缀 `anchor-`；UI 据此做披露） */
export function isAnchorRate(r: FxRate): boolean {
  return r.id.startsWith('anchor-');
}

/** 手动汇率无法应用时的明确提示（R-4）：点名币种与原因，禁止静默回退 */
export interface FxNotice {
  currency: string;
  message: string;
}

interface ResolvedRate {
  rate: string;
  rateAt: number;
  source: 'manual' | 'auto' | 'anchor';
  /** manual 且为直达对（可把该币种对的全部历史手动行交给 findRate 按 asOf 取最新） */
  direct?: boolean;
  /** manual 合成/反推路径的说明（披露用） */
  via?: string;
}

/** 取某 (currency → quote) 的最新手动行（rateAt 最大，其次 updatedAt，与 findRate 同口径） */
function latestManual(manual: FxRate[], currency: string, quote: string): FxRate | undefined {
  let best: FxRate | undefined;
  for (const r of manual) {
    if (r.currency !== currency || r.quote !== quote) continue;
    if (!best || r.rateAt > best.rateAt || (r.rateAt === best.rateAt && r.updatedAt > best.updatedAt)) best = r;
  }
  return best;
}

/** Q → base 的单步解析（合成的第二腿）：直达手动 → 反向手动 → 自动交叉，不再递归合成 */
function simpleRateToBase(manual: FxRate[], auto: FxAutoData | null, from: string, base: string): { rate: string; rateAt: number } | null {
  const direct = latestManual(manual, from, base);
  if (direct) return { rate: direct.rate, rateAt: direct.rateAt };
  const inverse = latestManual(manual, base, from);
  if (inverse) {
    try {
      return { rate: divDecimal('1', inverse.rate), rateAt: inverse.rateAt };
    } catch {
      /* 继续尝试自动交叉 */
    }
  }
  const cross = autoCrossRate(auto, from, base);
  if (cross !== null && auto) return { rate: cross, rateAt: auto.fetchedAt };
  return null;
}

/**
 * 手动汇率解析（v0.9.2，R-4）：手动行按 (currency → 保存时的基准币种) 存储，
 * 显示币种不同时按三条路径依次尝试，保证手填值在任何显示币种下都生效——
 * ① 直达对 (cur → base)；② 反向对 (base → cur) 取倒数；③ 两步合成 (cur → Q 手动 × Q → base 单步解析)。
 * 三条都失败返回 null（调用方据此生成明确提示，绝不静默当作没填过）。
 */
function resolveManualRate(manual: FxRate[], auto: FxAutoData | null, cur: string, base: string): ResolvedRate | null {
  const direct = latestManual(manual, cur, base);
  if (direct) return { rate: direct.rate, rateAt: direct.rateAt, source: 'manual', direct: true };
  const inverse = latestManual(manual, base, cur);
  if (inverse) {
    try {
      return { rate: divDecimal('1', inverse.rate), rateAt: inverse.rateAt, source: 'manual', via: `由手填汇率 1 ${base} = ${inverse.rate} ${cur} 反推` };
    } catch {
      /* 继续尝试两步合成 */
    }
  }
  const quotes = [...new Set(manual.filter((r) => r.currency === cur).map((r) => r.quote))].filter((q) => q !== base && q !== cur);
  for (const q of quotes) {
    const leg1 = latestManual(manual, cur, q)!;
    const leg2 = simpleRateToBase(manual, auto, q, base);
    if (!leg2) continue;
    try {
      const rate = fromScaled(mulScaled(toScaled(leg1.rate), toScaled(leg2.rate)));
      return { rate, rateAt: Math.min(leg1.rateAt, leg2.rateAt), source: 'manual', via: `经 ${q} 换算（手填 1 ${cur} = ${leg1.rate} ${q}）` };
    } catch {
      continue;
    }
  }
  return null;
}

export interface EffectiveFxOptions {
  /**
   * 历史口径（R-5 方案甲）：锚定借用 USD 时只认直达的 USD 手动行（调用方已按 asOf 过滤），
   * 没有时才退到最新自动交叉汇率（自动汇率只存最新一份，属已披露的近似）。
   */
  anchorUsdManualRowOnly?: boolean;
}

/** 锚定借用的 USD → base 汇率：手动优先（口径见 EffectiveFxOptions），其次自动交叉；base 是 USD 时恒为 1 */
function usdRateForAnchor(manual: FxRate[], auto: FxAutoData | null, base: string, manualRowOnly: boolean): { rate: string; rateAt: number } | null {
  if (base === 'USD') return { rate: '1', rateAt: auto?.fetchedAt ?? 0 };
  if (manualRowOnly) {
    const row = latestManual(manual, 'USD', base);
    if (row) return { rate: row.rate, rateAt: row.rateAt };
  } else {
    const m = resolveManualRate(manual, auto, 'USD', base);
    if (m) return { rate: m.rate, rateAt: m.rateAt };
  }
  const cross = autoCrossRate(auto, 'USD', base);
  if (cross !== null && auto) return { rate: cross, rateAt: auto.fetchedAt };
  return null;
}

/** 逐币种解析有效汇率：手动（直达/反推/合成）> 自动交叉 > 稳定币锚定；手动存在但无法应用时产出 FxNotice */
function resolveCurrencyRate(
  manual: FxRate[],
  auto: FxAutoData | null,
  base: string,
  cur: string,
  opts: EffectiveFxOptions,
): { resolved: ResolvedRate | null; notice: FxNotice | null } {
  const manualRows = manual.filter((r) => r.currency === cur);
  const m = resolveManualRate(manual, auto, cur, base);
  if (m) return { resolved: m, notice: null };
  const cross = autoCrossRate(auto, cur, base);
  let resolved: ResolvedRate | null = null;
  if (cross !== null && auto) resolved = { rate: cross, rateAt: auto.fetchedAt, source: 'auto' };
  if (!resolved && isUsdAnchoredStablecoin(cur)) {
    const usd = usdRateForAnchor(manual, auto, base, !!opts.anchorUsdManualRowOnly);
    if (usd) resolved = { rate: usd.rate, rateAt: usd.rateAt, source: 'anchor' };
  }
  let notice: FxNotice | null = null;
  if (manualRows.length) {
    const row = manualRows.reduce((a, b) => (b.rateAt > a.rateAt || (b.rateAt === a.rateAt && b.updatedAt > a.updatedAt) ? b : a));
    const tail = resolved ? '这次已暂按其他汇率折算。' : '该币种这次未计入总额。';
    notice = {
      currency: cur,
      message: `你为 ${cur} 手填的汇率是按 ${row.quote} 记的（1 ${cur} = ${row.rate} ${row.quote}），换算到 ${base} 还需要 ${row.quote} → ${base} 的汇率，目前没有可用来源，所以没用上你的手填值。${tail}`,
    };
  }
  return { resolved, notice };
}

/**
 * 折算用的「有效汇率表」：逐币种决定来源，优先级恒为 手动 > 自动 > 锚定（v0.8.2 口径不变）。
 * v0.9.2（R-4）：手动不再只认直达对——反向对与经保存基准币种的两步合成同样算手动，
 * 手填值在任何显示币种下都生效；确实无法应用时通过 effectiveFxRatesDetailed 的 notices 明确点名。
 * 直达手动时把该币种对的全部历史行都交出去（findRate 按 asOf 取最新，与历史页口径一致）。
 */
export function effectiveFxRatesDetailed(manual: FxRate[], auto: FxAutoData | null, base: string, currencies: Iterable<string>, opts: EffectiveFxOptions = {}): { rates: FxRate[]; notices: FxNotice[] } {
  const rates: FxRate[] = [];
  const notices: FxNotice[] = [];
  for (const cur of new Set(currencies)) {
    if (cur === base) continue;
    const { resolved, notice } = resolveCurrencyRate(manual, auto, base, cur, opts);
    if (notice) notices.push(notice);
    if (!resolved) continue;
    if (resolved.source === 'manual' && resolved.direct) {
      rates.push(...manual.filter((r) => r.currency === cur && r.quote === base));
    } else if (resolved.source === 'manual') {
      rates.push({ id: `manual-x-${cur}-${base}`, currency: cur, quote: base, rate: resolved.rate, rateAt: resolved.rateAt, source: '手动汇率', createdAt: resolved.rateAt, updatedAt: resolved.rateAt });
    } else if (resolved.source === 'auto' && auto) {
      rates.push({ id: `auto-${cur}-${base}`, currency: cur, quote: base, rate: resolved.rate, rateAt: auto.fetchedAt, source: '自动汇率', createdAt: auto.fetchedAt, updatedAt: auto.fetchedAt });
    } else if (resolved.source === 'anchor') {
      rates.push({ id: `anchor-${cur}-${base}`, currency: cur, quote: base, rate: resolved.rate, rateAt: resolved.rateAt, source: '稳定币锚定', createdAt: resolved.rateAt, updatedAt: resolved.rateAt });
    }
  }
  return { rates, notices };
}

export function effectiveFxRates(manual: FxRate[], auto: FxAutoData | null, base: string, currencies: Iterable<string>): FxRate[] {
  return effectiveFxRatesDetailed(manual, auto, base, currencies).rates;
}

/**
 * 历史折算的汇率集（v0.9.2，R-5 方案甲）：与总览同构的管线（手动 + 自动 + 锚定、部分折算），
 * 但手动行先按查询时点 asOf 冻结（rateAt > asOf 的行一律不用，未来的手填不影响过去）；
 * 锚定只借 asOf 时点的 USD 手动行，没有时退到最新自动汇率。
 * 自动汇率只存最新一份、无历史版本——历史日期也只能用最新自动汇率近似，此近似在界面与文档中如实披露。
 */
export function historicalFxRates(manual: FxRate[], auto: FxAutoData | null, base: string, currencies: Iterable<string>, asOf: number): FxRate[] {
  const past = manual.filter((r) => r.rateAt <= asOf);
  return effectiveFxRatesDetailed(past, auto, base, currencies, { anchorUsdManualRowOnly: true }).rates;
}

export interface DailyConvertedPoint {
  day: string;
  /** 折算后的当日总值（scaled）；当日没有任何可折算币种时为 null（曲线断点、列表显示「—」） */
  total: bigint | null;
  /** 当日因无汇率未计入总值的币种（逐日口径，界面汇总点名披露） */
  missing: string[];
}

/**
 * 每日快照的折算总值（v0.11.1，改动六）：快照卡的币种选择器是「显示币种」而不是「按币种过滤」。
 * 每日总值 = 当日各币种日终余额（dailySnapshots 的按币种分组，D-6 读时派生不变）
 * 经 as-of 当日冻结的汇率集（historicalFxRates，与 R-5 同一条管线）用部分折算折到 display 求和。
 * 过去日期严禁用今日汇率回算；无价币种（如 BTC/ETH）不计入并在 missing 里点名。
 * 今日一行的 asOf 是今日日终，冻结集与总览 as-of 现在等价，故选基准币种时与总览总资产严格一致。
 */
export function dailyConvertedTotals(snaps: DailySnapshot[], display: string, manual: FxRate[], auto: FxAutoData | null): DailyConvertedPoint[] {
  return snaps.map((s) => {
    if (!s.totals.length) return { day: s.day, total: null, missing: [] as string[] };
    const rates = historicalFxRates(manual, auto, display, s.totals.map((x) => x.currency), s.asOf);
    const p = convertTotalsPartial(s.totals, display, rates);
    const included = s.totals.length - p.missing.length;
    return { day: s.day, total: included > 0 ? p.total : null, missing: p.missing };
  });
}

/**
 * 「汇率更新于」的时间（v0.9.2，B-4）：只统计真实汇率（手动/自动）的 rateAt。
 * 锚定条目是借用关系、不产生自己的时间——尤其无自动汇率且显示 USD 时锚定条目 rateAt=0，
 * 旧实现会算出 0 并显示「汇率更新于 1970-01-01」；现在无真实汇率时间时返回 null，界面整行不显示。
 */
export function fxRatesUpdatedAt(rates: FxRate[]): number | null {
  let max: number | null = null;
  for (const r of rates) {
    if (isAnchorRate(r) || r.rateAt <= 0) continue;
    if (max === null || r.rateAt > max) max = r.rateAt;
  }
  return max;
}

/** 显示币种切换的候选：常用法币 + 账户中实际出现的法币（加密计价不进候选，它无法折算成法币总额的一部分时会被点名） */
export const COMMON_DISPLAY_CURRENCIES = ['CNY', 'USD', 'EUR', 'HKD', 'JPY', 'GBP'];

export function displayCurrencyOptions(present: Iterable<string>): string[] {
  const out = [...COMMON_DISPLAY_CURRENCIES];
  for (const c of present) {
    const u = (c ?? '').trim().toUpperCase();
    if (u && !out.includes(u) && !isCryptoCurrency(u)) out.push(u);
  }
  return out;
}
