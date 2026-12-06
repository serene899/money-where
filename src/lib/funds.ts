/**
 * 基金持仓与净值同步（v0.5.0）。
 *
 * 隐私边界（本 App 唯一的网络出口）：只把基金代码（公开信息）发给天天基金的公开行情接口，
 * 份额、金额、账户名永远不离开本机。断网/接口失败时不改动任何数据。
 *
 * 记账原则：只有「官方净值」会落账为余额记录（备注「净值同步 日期」）；
 * 盘中估算净值只用于页面展示，绝不写入数据库、绝不产生余额记录。
 * 货币基金（万份收益模型）不支持自动同步：添加时拦截，同步时跳过。
 */
import { db as defaultDb, type Account, type FundChannel, type FundHolding, type MoneyDB } from '../db';
import { addDecimals, compareDecimal, fromScaled, isValidDecimal, mulScaled, normalizeDecimal, roundToCents, subDecimals, toScaled } from './decimal';
import { newId } from './id';
import { recordBalance, ValidationError } from './repo';
import { dayKey, daysBetween } from './time';

export const FUND_CHANNELS: FundChannel[] = ['支付宝', '理财通', '其他'];

/** 天天基金批量行情：一只基金的官方净值 + 盘中估算（估算字段常为 null） */
export interface FundQuote {
  code: string;
  name: string;
  /** 官方净值日期 YYYY-MM-DD（PDATE） */
  navDate: string;
  /** 官方单位净值（NAV），十进制字符串 */
  nav: string;
  /** 官方日涨幅 %（NAVCHGRT）原始字符串，如 '0.32'/'-0.76'；货币基金等无此值时为 null */
  navChgPct: string | null;
  /** 盘中估算净值（GSZ），非交易时段/无估值时为 null */
  estNav: string | null;
  /** 盘中估算涨幅 %（GSZZL），同上 */
  estChgPct: string | null;
  /** 估算时间（GZTIME），同上 */
  estTime: string | null;
}

/** 货币基金识别：名称含「货币」（其收益按万份收益计算，单位净值不适用） */
export function isMoneyFund(name: string): boolean {
  return (name ?? '').includes('货币');
}

// ---------- 纯计算（全部走 BigInt 缩放，禁止浮点算钱） ----------

/** 市值 = 份额 × 单位净值 */
export function fundValue(shares: string, nav: string): string {
  return fromScaled(mulScaled(toScaled(shares), toScaled(nav)));
}

/**
 * 除法（十进制字符串进出）：result = a / b，scaled BigInt 计算、四舍五入（远离零）到 8 位。
 * 实现：(a×10^8) / b —— a、b 先各自转 scaled 再做 divRound(toScaled(a) × 10^8, toScaled(b))。
 */
export function divScaled(a: string, b: string): string {
  const den = toScaled(b);
  if (den === 0n) throw new Error('除数不能为 0');
  return fromScaled(divRound(toScaled(a) * FACTOR, den));
}

/** 份额折算（v0.7.0 添加基金简化）：持有金额 / 单位净值 = 持有份额 */
export function sharesFromAmount(amount: string, nav: string): string {
  return divScaled(amount, nav);
}

const FACTOR = 10n ** 8n;

/** BigInt 除法，四舍五入（远离零） */
function divRound(num: bigint, den: bigint): bigint {
  if (den === 0n) return 0n;
  const neg = num < 0n !== den < 0n;
  const an = num < 0n ? -num : num;
  const ad = den < 0n ? -den : den;
  let q = an / ad;
  if ((an % ad) * 2n >= ad) q += 1n;
  return neg ? -q : q;
}

/**
 * 官方今日收益：今日市值 × 涨幅% / (100 + 涨幅%）。
 * 原理：今日市值 = 昨日市值 × (1 + pct/100)，故今日收益 = 市值 − 市值/(1+pct/100)。
 */
export function fundValueProfit(value: string, pct: string): string {
  const v = toScaled(value);
  const p = toScaled(pct);
  return fromScaled(divRound(v * p, 100n * FACTOR + p));
}

/** 官方今日收益（由份额与净值算） */
export function fundDayProfit(shares: string, nav: string, pct: string): string {
  return fundValueProfit(fundValue(shares, nav), pct);
}

/** 盘中估算收益（仅展示）= 份额 × (估算净值 − 官方净值) */
export function fundEstProfit(shares: string, nav: string, estNav: string): string {
  return fromScaled(mulScaled(toScaled(shares), toScaled(estNav) - toScaled(nav)));
}

// ---------- 行情获取（唯一网络出口，只发送基金代码） ----------

const API = 'https://fundmobapi.eastmoney.com/FundMNewApi/FundMNFInfo';

function parsePct(v: unknown): string | null {
  if (typeof v !== 'string' && typeof v !== 'number') return null;
  const s = String(v).trim();
  if (s === '' || s === '--') return null;
  return isValidDecimal(s) ? normalizeDecimal(s) : null;
}

function parseNavStr(v: unknown): string | null {
  if (typeof v !== 'string' && typeof v !== 'number') return null;
  const s = String(v).trim();
  return isValidDecimal(s) ? normalizeDecimal(s) : null;
}

/** 批量查询行情（一次请求全部代码）。网络异常/接口返回失败时抛错，由调用方兜底。 */
export async function fetchFundQuotes(codes: string[], fetchFn: typeof fetch = fetch): Promise<Map<string, FundQuote>> {
  const uniq = [...new Set(codes.map((c) => c.trim()).filter((c) => /^\d{6}$/.test(c)))];
  const out = new Map<string, FundQuote>();
  if (!uniq.length) return out;
  const url =
    `${API}?pageIndex=1&pageSize=${uniq.length}&plat=Android&appType=ttjj&product=EFund&Version=6.3.8` +
    `&deviceid=qianzainar-web&Fcodes=${uniq.join(',')}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 12_000);
  let json: unknown;
  try {
    const res = await fetchFn(url, { signal: ctrl.signal });
    if (!res.ok) throw new Error(`行情接口 HTTP ${res.status}`);
    json = await res.json();
  } finally {
    clearTimeout(timer);
  }
  const root = json as { Success?: boolean; ErrCode?: number; Datas?: unknown } | null;
  if (!root || root.Success !== true || !Array.isArray(root.Datas)) throw new Error('行情接口返回异常');
  for (const raw of root.Datas as Record<string, unknown>[]) {
    const code = typeof raw.FCODE === 'string' ? raw.FCODE : '';
    const nav = parseNavStr(raw.NAV);
    const navDate = typeof raw.PDATE === 'string' ? raw.PDATE : '';
    if (!/^\d{6}$/.test(code) || nav === null || !/^\d{4}-\d{2}-\d{2}$/.test(navDate)) continue;
    out.set(code, {
      code,
      name: typeof raw.SHORTNAME === 'string' ? raw.SHORTNAME : '',
      navDate,
      nav,
      navChgPct: parsePct(raw.NAVCHGRT),
      estNav: parseNavStr(raw.GSZ),
      estChgPct: parsePct(raw.GSZZL),
      estTime: typeof raw.GZTIME === 'string' && raw.GZTIME ? raw.GZTIME : null,
    });
  }
  return out;
}

// ---------- 今日收益汇总（纯展示，不落账） ----------

export interface HoldingProfit {
  amount: string;
  kind: 'official' | 'estimate';
}

/** 单只持仓的今日收益：官方口径（净值日期为今天且有涨幅）优先，其次盘中估算；都没有则 null */
export function holdingTodayProfit(h: FundHolding, quote: FundQuote | undefined, today: string): HoldingProfit | null {
  if (isMoneyFund(h.name)) return null;
  if (h.lastNavDate === today && h.lastChgPct !== '' && h.lastValue !== '') {
    return { amount: fundValueProfit(h.lastValue, h.lastChgPct), kind: 'official' };
  }
  if (quote && quote.estNav !== null) {
    return { amount: fundEstProfit(h.shares, quote.nav, quote.estNav), kind: 'estimate' };
  }
  return null;
}

export interface TodayProfitSummary {
  /** 官方与估算的合计（两者都有时为两者之和，不丢任何一部分） */
  amount: string;
  /** official = 只有已确认；estimate = 只有估算；mixed = 两者都有（UI 必须分开标注） */
  kind: 'official' | 'estimate' | 'mixed';
  /** 已确认（官方净值）部分；无则 null */
  officialAmount: string | null;
  /** 盘中估算部分；无则 null */
  estimateAmount: string | null;
  /** 估算口径时的估算时间 */
  estTime: string | null;
}

/**
 * 汇总一组持仓的今日收益（v0.8.1 口径修正，Bug-4）：
 * 官方部分与估算部分**分别**汇总、都保留。旧实现两者并存时只报官方、静默丢弃估算却标「已确认」；
 * 现在 kind='mixed'，UI 分开显示「已确认 X · 估算 Y」——标注必须覆盖所报数字的全部来源。
 */
export function summarizeTodayProfit(holdings: FundHolding[], quotes: Map<string, FundQuote>, today: string): TodayProfitSummary | null {
  let officialSum: string | null = null;
  let estSum: string | null = null;
  let estTime: string | null = null;
  for (const h of holdings) {
    const p = holdingTodayProfit(h, quotes.get(h.code), today);
    if (!p) continue;
    if (p.kind === 'official') officialSum = officialSum === null ? p.amount : addDecimals(officialSum, p.amount);
    else {
      estSum = estSum === null ? p.amount : addDecimals(estSum, p.amount);
      const t = quotes.get(h.code)?.estTime ?? null;
      if (t && (!estTime || t > estTime)) estTime = t;
    }
  }
  if (officialSum !== null && estSum !== null) return { amount: addDecimals(officialSum, estSum), kind: 'mixed', officialAmount: officialSum, estimateAmount: estSum, estTime };
  if (officialSum !== null) return { amount: officialSum, kind: 'official', officialAmount: officialSum, estimateAmount: null, estTime: null };
  if (estSum !== null) return { amount: estSum, kind: 'estimate', officialAmount: null, estimateAmount: estSum, estTime };
  return null;
}

/**
 * 总览账户行下方要展开的持仓明细（v0.7.2，纯展示判定）：
 * - 无持仓 → null（不展开）；
 * - 恰 1 只且账户名与基金名完全相同 → null（总览一行已完全清楚，避免同名重复两行）；
 * - 其余返回按市值降序的持仓副本（未同步市值的排最后），无论持仓从详情还是向导添加都一样展开。
 */
export function overviewHoldingRows(accountName: string, holdings: FundHolding[]): FundHolding[] | null {
  if (holdings.length === 0) return null;
  if (holdings.length === 1 && holdings[0].name === accountName) return null;
  return [...holdings].sort((x, y) => {
    if (x.lastValue === '' && y.lastValue === '') return 0;
    if (x.lastValue === '') return 1;
    if (y.lastValue === '') return -1;
    return compareDecimal(y.lastValue, x.lastValue);
  });
}

/** 最近一次成功同步拿到的行情（内存缓存，仅供页面展示盘中估算；不落库） */
let lastQuotesCache: Map<string, FundQuote> = new Map();
export function getLastQuotes(): Map<string, FundQuote> {
  return lastQuotesCache;
}

// ---------- 同步落账 ----------

export interface ApplyQuotesResult {
  updatedHoldings: number;
  updatedAccounts: string[];
  /** 被跳过的货币基金代码（本地名已是货币基金） */
  skipped: string[];
  /**
   * 本次同步新发现「疑似货币基金」的代码（v0.8.1，Bug-3）：本地名不是货币基金、
   * 但官方名是——不再静默改名接管（旧行为会让它的市值从此脱离余额且用户无从修正），
   * 保持原名与原市值不动，由 UI 明确告知用户手动维护。
   */
  suspects: string[];
}

/**
 * 把行情应用到持仓并落账（可测的纯 DB 逻辑，不含网络）：
 * - 更新每只持仓的 name/lastNav/lastNavDate/lastChgPct/lastValue（货币基金跳过；无行情的持仓不动）；
 * - 有持仓的账户余额 = Σ 该账户持仓 lastValue（未同步过的持仓按 0 计；货币基金按其手动维护的
 *   lastValue 计入、但永不被净值覆盖，见 rebalanceFundAccounts），变化时经 recordBalance 落一条
 *   「净值同步 <最大净值日期>」记录。同一行情重复应用不会重复落账（余额相等即跳过）。
 */
export async function applyQuotes(d: MoneyDB, holdings: FundHolding[], quotes: Map<string, FundQuote>, now = Date.now()): Promise<ApplyQuotesResult> {
  // B-8（v0.9.2）：已归档账户的持仓不参与净值同步——行本身也不再更新（账户不存在按已归档处理）。
  // 只改归档过滤，不动定投机制（applyDuePlans 是独立路径，不经这里）。
  const accs = new Map((await d.accounts.toArray()).map((a) => [a.id, a]));
  holdings = holdings.filter((h) => accs.get(h.accountId)?.archivedAt === null);
  const skipped: string[] = [];
  const suspects: string[] = [];
  const changed: FundHolding[] = [];
  for (const h of holdings) {
    const q = quotes.get(h.code);
    if (isMoneyFund(h.name)) {
      // 本地已按货币基金记账：不自动同步净值，市值由用户手动维护（lastValue 原样保留并计入余额）
      skipped.push(h.code);
      continue;
    }
    if (q && isMoneyFund(q.name)) {
      // 疑似货币基金：不改名、不动净值与市值，只上报给 UI 明示（v0.8.1，Bug-3：废除旧「改名即改命」行为）
      suspects.push(h.code);
      continue;
    }
    if (!q) continue;
    changed.push({
      ...h,
      name: q.name || h.name,
      lastNav: q.nav,
      lastNavDate: q.navDate,
      lastChgPct: q.navChgPct ?? '',
      // 市值是「钱」：份额×净值派生后一律取整到分（份额在 8 位精度折算时会带回亿分级尘屑，如 9.22999997）
      lastValue: roundToCents(fundValue(h.shares, q.nav)),
      lastSyncedAt: now,
      updatedAt: now,
    });
  }
  if (changed.length) {
    await d.transaction('rw', d.fundHoldings, async () => {
      for (const h of changed) await d.fundHoldings.put(h);
    });
  }
  const updatedAccounts = await rebalanceFundAccounts(d, holdings.map((h) => h.accountId), now);
  return { updatedHoldings: changed.length, updatedAccounts, skipped, suspects };
}

/**
 * 按持仓市值重算账户余额：余额 = Σ 本账户全部持仓的 lastValue（未同步持仓按 0 计），
 * 与现余额不同才经 recordBalance 落账（备注「净值同步 日期」）。归档/不存在的账户跳过。
 *
 * v0.8.1 口径（Bug-3 / Bug-5）：
 * - 货币基金持仓的 lastValue **计入**余额（它是用户手动维护的金额，钱不能从统计里消失），
 *   但净值同步永不覆盖它（货币基金没有可用净值）；用户在持仓里改「当前金额」→ 余额随之变；
 * - 非 CNY 账户一律不接管：基金净值是人民币口径，把 CNY 市值写进外币账户就是币种污染（Bug-5）；
 * - 接管条件：有任一持仓已带市值（普通持仓同步后、或货币持仓已填金额）、或该账户在 zeroIfEmpty 中
 *   （刚删掉最后一只持仓时，余额应按剩余持仓归零）。全部持仓都还没有市值时不接管——
 *   否则一次没拿到行情的同步就会把用户手填的余额清零（疑似货币基金的持仓正是这种状态）。
 *   接管一旦成立，未同步持仓仍按 0 计入求和（与旧口径一致）。
 */
export async function rebalanceFundAccounts(d: MoneyDB, accountIds: Iterable<string>, now = Date.now(), zeroIfEmpty: Iterable<string> = [], noteOverride?: string): Promise<string[]> {
  const updated: string[] = [];
  const zeroSet = new Set(zeroIfEmpty);
  const all = await d.fundHoldings.toArray();
  for (const accountId of new Set(accountIds)) {
    const acc = await d.accounts.get(accountId);
    if (!acc || acc.archivedAt !== null) continue;
    if (acc.currency !== 'CNY') continue; // 币种护栏（Bug-5）：人民币市值绝不写进外币账户
    const mineAll = all.filter((h) => h.accountId === accountId);
    const nonMoney = mineAll.filter((h) => !isMoneyFund(h.name));
    const anyWithValue = mineAll.some((h) => h.lastValue !== '');
    if (!anyWithValue && !zeroSet.has(accountId)) continue;
    let sum = '0';
    let maxDate = '';
    for (const h of mineAll) {
      // 未同步过的持仓尚无市值，按 0 计入；首次同步成功后即被真实净值覆盖
      sum = addDecimals(sum, h.lastValue === '' ? '0' : h.lastValue);
    }
    for (const h of nonMoney) {
      if (h.lastNavDate > maxDate) maxDate = h.lastNavDate;
    }
    // 余额是「钱」：一律到分。分精度下与现余额相等 → 不写历史记录（防折算尘屑刷出 -0.00000003 的假记录）
    const sumCents = roundToCents(sum);
    if (compareDecimal(roundToCents(acc.balance), sumCents) !== 0) {
      await recordBalance(accountId, { balance: sumCents, recordedAt: now, note: noteOverride ?? (maxDate ? `净值同步 ${maxDate}` : '净值同步') }, d, now);
      updated.push(accountId);
    } else if (compareDecimal(acc.balance, sumCents) !== 0) {
      // 分精度无变化、但全精度有存量尘埃（如 9.22999997）：静默把账户余额规范化到分，不写历史
      await d.accounts.put({ ...acc, balance: sumCents });
    }
    // 持仓市值的存量尘埃一并静默规范化到分（不产生历史，下次同步的求和天然干净）
    for (const h of mineAll) {
      if (h.lastValue !== '' && roundToCents(h.lastValue) !== h.lastValue) {
        await d.fundHoldings.put({ ...h, lastValue: roundToCents(h.lastValue) });
      }
    }
  }
  return updated;
}

export interface FundSyncResult {
  ok: boolean;
  updatedHoldings: number;
  updatedAccounts: number;
  /** 接口未返回行情的代码（代码错误或接口暂缺） */
  failedCodes: string[];
  /** 被跳过的货币基金代码 */
  skipped: string[];
  /** 本轮新发现「疑似货币基金」的代码（本地名非货币、官方名是货币；未改名未接管，待用户手动维护） */
  suspects: string[];
  /** 本轮定投自动落账的期数（v0.7.0） */
  planApplied: number;
  quotes: Map<string, FundQuote>;
  at: number;
}

/**
 * 一键同步：批量拉行情 → applyQuotes → 定投到期自动落账（applyDuePlans）。
 * 整体失败时不改动任何数据，返回 ok=false（不抛错）；定投落账失败不影响净值同步结果。
 */
export async function syncFundHoldings(d: MoneyDB = defaultDb, now = Date.now()): Promise<FundSyncResult> {
  const base: FundSyncResult = { ok: true, updatedHoldings: 0, updatedAccounts: 0, failedCodes: [], skipped: [], suspects: [], planApplied: 0, quotes: new Map(), at: now };
  let holdings: FundHolding[];
  try {
    const allHoldings = await d.fundHoldings.toArray();
    // B-8（v0.9.2）：已归档账户的持仓在拉行情前就排除——代码不请求、failedCodes/skipped 也不包含它们
    const accs = new Map((await d.accounts.toArray()).map((a) => [a.id, a]));
    holdings = allHoldings.filter((h) => accs.get(h.accountId)?.archivedAt === null);
  } catch {
    return { ...base, ok: false };
  }
  if (!holdings.length) {
    // 全部持仓都在已归档账户下：净值同步无事可做，但定投落账路径保持原样运行（B-8 只改归档过滤，不动定投机制）
    let planApplied = 0;
    try {
      planApplied = (await applyDuePlans(d, now)).applied;
    } catch {
      /* 同主路径口径：定投异常不连累同步结果 */
    }
    return { ...base, planApplied };
  }
  let quotes: Map<string, FundQuote>;
  try {
    quotes = await fetchFundQuotes(holdings.map((h) => h.code));
  } catch {
    return { ...base, ok: false };
  }
  lastQuotesCache = quotes;
  const failedCodes = [...new Set(holdings.map((h) => h.code))].filter((c) => !quotes.has(c));
  try {
    const r = await applyQuotes(d, holdings, quotes, now);
    let planApplied = 0;
    try {
      planApplied = (await applyDuePlans(d, now)).applied;
    } catch {
      /* 定投落账异常不连累净值同步；下次同步会按 planLastApplied 继续补 */
    }
    return { ok: true, updatedHoldings: r.updatedHoldings, updatedAccounts: r.updatedAccounts.length, failedCodes, skipped: r.skipped, suspects: r.suspects, planApplied, quotes, at: now };
  } catch {
    return { ...base, ok: false, quotes };
  }
}

// ---------- 持仓增删改 ----------

function requireCode(v: string): string {
  const s = (v ?? '').trim();
  if (!/^\d{6}$/.test(s)) throw new ValidationError('基金代码应为 6 位数字');
  return s;
}

function requireShares(v: string): string {
  const n = normalizeDecimal(String(v ?? ''));
  if (n === null) throw new ValidationError('持有份额格式不正确（最多 8 位小数）');
  if (compareDecimal(n, '0') <= 0) throw new ValidationError('持有份额需大于 0');
  return n;
}

/** 买入日期：'' 表示未填，否则必须为 YYYY-MM-DD（仅记录用） */
function optionalBoughtAt(v: string | undefined): string {
  const s = (v ?? '').trim();
  if (s === '') return '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new ValidationError('买入日期格式不正确');
  return s;
}

function optionalCost(v: string | undefined): string {
  const s = (v ?? '').trim();
  if (s === '') return '';
  const n = normalizeDecimal(s);
  if (n === null) throw new ValidationError('成本金额格式不正确（最多 8 位小数）');
  if (compareDecimal(n, '0') < 0) throw new ValidationError('成本金额不能为负');
  return n;
}

/** 市值直填（v0.7.3 C：无净值时按金额改总量）：允许 0，不允许负；金额一律到分 */
function requireLastValue(v: string): string {
  const n = normalizeDecimal((v ?? '').trim());
  if (n === null) throw new ValidationError('当前金额格式不正确（最多 8 位小数）');
  if (compareDecimal(n, '0') < 0) throw new ValidationError('当前金额不能为负');
  return roundToCents(n);
}

function requireChannel(v: string): FundChannel {
  if (!FUND_CHANNELS.includes(v as FundChannel)) throw new ValidationError('购买渠道不正确');
  return v as FundChannel;
}

/**
 * 币种护栏（v0.8.1，Bug-5）：基金净值按人民币计价，持仓只能记在 CNY 账户里。
 * 否则人民币市值会被原样写进外币账户余额、按错币种计入总资产。在数据层立护栏，不只靠 UI。
 */
export function requireFundAccountCurrency(acc: Account): void {
  if (acc.currency !== 'CNY') {
    throw new ValidationError(`基金持仓只能记在人民币（CNY）账户里：基金净值按人民币计价，记到 ${acc.currency} 账户会把金额算错币种。请先新建一个人民币基金账户。`);
  }
}

export interface NewFundHoldingInput {
  accountId: string;
  code: string;
  name?: string;
  /** 持有份额（旧口径 / 无净值兜底）。与 amount 二选一：两者都给且有净值时以 amount 折算为准 */
  shares?: string;
  /**
   * 持有金额（v0.7.0 新口径，学养基宝：填金额不找份额）：份额 = 金额 / 最新官方净值，
   * 市值直接记为该金额（用户在渠道 App 里看到的数）。无净值时不能只给 amount。
   */
  amount?: string;
  /** 持有收益（可选，与 amount 搭配）：成本 = 金额 − 收益，只用于推导成本、不单独存储 */
  profit?: string;
  costAmount?: string;
  /** 买入日期 YYYY-MM-DD（可选，仅记录） */
  boughtAt?: string;
  channel: FundChannel;
}

/** 金额/成本入参解析（新建与合并共用，保证两边校验与成本推导口径完全一致） */
function parseAmountAndCost(input: { amount?: string; profit?: string; costAmount?: string }): { amount: string; hasAmount: boolean; costAmount: string } {
  const amount = (input.amount ?? '').trim();
  const hasAmount = amount !== '';
  if (hasAmount && normalizeDecimal(amount) === null) throw new ValidationError('持有金额格式不正确（最多 8 位小数）');
  if (hasAmount && compareDecimal(amount, '0') <= 0) throw new ValidationError('持有金额需大于 0');
  // 成本推导：costAmount 优先；否则 成本 = 金额 − 持有收益；都空 = 未知
  let costAmount = optionalCost(input.costAmount);
  const profitIn = (input.profit ?? '').trim();
  if (costAmount === '' && profitIn !== '' && hasAmount) {
    if (normalizeDecimal(profitIn) === null) throw new ValidationError('持有收益格式不正确（最多 8 位小数）');
    const derived = subDecimals(amount, profitIn);
    if (compareDecimal(derived, '0') < 0) throw new ValidationError('持有收益不能大于持有金额');
    costAmount = derived;
  }
  return { amount, hasAmount, costAmount };
}

/**
 * 新增持仓。传入 quote 时立即按官方净值定价并重算所属账户余额；
 * 不传 quote（离线保存）时只记录份额，净值在下次同步时补全。
 * v0.7.0：可按「持有金额」录入——份额由最新净值折算，成本由金额−收益推导（costAmount 优先）。
 */
export async function addFundHolding(input: NewFundHoldingInput, d: MoneyDB = defaultDb, now = Date.now(), quote?: FundQuote): Promise<FundHolding> {
  const code = requireCode(input.code);
  const { amount, hasAmount, costAmount } = parseAmountAndCost(input);
  const boughtAt = optionalBoughtAt(input.boughtAt);
  const channel = requireChannel(input.channel);
  const acc = await d.accounts.get(input.accountId);
  if (!acc) throw new ValidationError('账户不存在');
  requireFundAccountCurrency(acc);
  if (quote && quote.code !== code) throw new ValidationError('行情代码与持仓代码不一致');
  if (quote && isMoneyFund(quote.name)) throw new ValidationError('货币基金的收益算法不同，暂不支持自动同步');
  let shares: string;
  let lastValue: string;
  if (hasAmount) {
    if (!quote) throw new ValidationError('暂时拉不到这只基金的净值，无法按金额折算份额；请稍后重试，或改填持有份额');
    shares = sharesFromAmount(amount, quote.nav);
    if (compareDecimal(shares, '0') <= 0) throw new ValidationError('按净值折算的份额过小，请改填持有份额');
    lastValue = roundToCents(amount);
  } else {
    shares = requireShares(input.shares ?? '');
    lastValue = quote ? roundToCents(fundValue(shares, quote.nav)) : '';
  }
  const h: FundHolding = {
    id: newId(),
    accountId: input.accountId,
    code,
    name: quote?.name || (input.name ?? '').trim() || code,
    shares,
    costAmount,
    boughtAt,
    channel,
    planCycle: '',
    planDay: 0,
    planAmount: '',
    planSetAt: '',
    planLastApplied: '',
    lastNav: quote ? quote.nav : '',
    lastNavDate: quote ? quote.navDate : '',
    lastChgPct: quote ? (quote.navChgPct ?? '') : '',
    lastValue,
    lastSyncedAt: quote ? now : 0,
    createdAt: now,
    updatedAt: now,
  };
  await d.fundHoldings.add(h);
  if (quote) await rebalanceFundAccounts(d, [h.accountId], now);
  return h;
}

/** createFundHolding 的入参（accountId 单独传）：「添加账户 · 基金向导」与账户内添加持仓共用同一实现 */
export interface CreateFundHoldingInput {
  code: string;
  name?: string;
  shares?: string;
  amount?: string;
  profit?: string;
  costAmount?: string;
  /** 买入日期 YYYY-MM-DD（可选，仅记录） */
  boughtAt?: string;
  channel: FundChannel;
}

/**
 * 创建持仓的统一入口（内部即 addFundHolding，避免两处实现）：
 * 传入 quote 时立即按官方净值定价并重算账户余额；不传（离线）时只记录份额，下次同步补全。
 */
export async function createFundHolding(accountId: string, input: CreateFundHoldingInput, d: MoneyDB = defaultDb, now = Date.now(), quote?: FundQuote): Promise<FundHolding> {
  return addFundHolding({ accountId, ...input }, d, now, quote);
}

// ---------- 同基金同渠道自动合并（v0.7.3） ----------

export interface AddOrMergeHoldingResult {
  holding: FundHolding;
  /** true = 合并进了已有持仓（同 code 同 channel），false = 新建了一只持仓 */
  merged: boolean;
}

/**
 * 添加基金的统一落点：同一账户内 (code, channel) 已有持仓时**合并**而不是再建一只——
 * 同一只基金在同一渠道分批买入（买入日期不同）本来就是一笔持仓（理财通/支付宝也是这样显示的）；
 * 渠道不同才分开。无已有持仓时与 addFundHolding 完全一致。
 *
 * 合并口径：
 * - 份额：已有 + 本次增量。增量可按金额经净值折算（行情优先，其次已有持仓的 lastNav，
 *   与 applyPositionChange 的加仓口径一致），或直接按份额入参；
 * - 成本：两边都有值才相加，任一为空则结果为空（成本未知不编造）；
 * - 市值：按合并后份额 × 净值（行情或 lastNav）重算；无任何净值时保留已有市值
 *   （份额口径的增量没有可计量的市值，下次同步会按真实净值校正）；
 * - boughtAt：取两者最早的非空值（一笔持仓的「最早买入」）；名称以最新行情名为准；
 * - plan* 定投计划字段保留已有持仓的，不动；余额经 rebalanceFundAccounts 以 note「加仓」落账，
 *   让用户在历史里看得懂这笔是买入而不是净值涨跌。
 */
export async function addOrMergeHolding(accountId: string, input: CreateFundHoldingInput, d: MoneyDB = defaultDb, now = Date.now(), quote?: FundQuote): Promise<AddOrMergeHoldingResult> {
  const code = requireCode(input.code);
  const channel = requireChannel(input.channel);
  const all = await d.fundHoldings.where('accountId').equals(accountId).toArray();
  const existing = all.find((h) => h.code === code && h.channel === channel);
  if (!existing) {
    const h = await addFundHolding({ accountId, ...input }, d, now, quote);
    return { holding: h, merged: false };
  }

  if (quote && quote.code !== code) throw new ValidationError('行情代码与持仓代码不一致');
  if (quote && isMoneyFund(quote.name)) throw new ValidationError('货币基金的收益算法不同，暂不支持自动同步');
  const targetAcc = await d.accounts.get(accountId);
  if (!targetAcc) throw new ValidationError('账户不存在');
  requireFundAccountCurrency(targetAcc); // 合并路径同样过币种护栏（Bug-5）
  const { amount, hasAmount, costAmount: inCost } = parseAmountAndCost(input);
  const inBoughtAt = optionalBoughtAt(input.boughtAt);
  const nav = quote ? quote.nav : existing.lastNav;

  // 本次份额增量
  let deltaShares: string;
  if (hasAmount) {
    if (!nav || compareDecimal(nav, '0') <= 0) throw new ValidationError('暂时拉不到这只基金的净值，无法按金额折算份额；请稍后重试，或改填持有份额');
    deltaShares = sharesFromAmount(amount, nav);
    if (compareDecimal(deltaShares, '0') <= 0) throw new ValidationError('按净值折算的份额过小，请改填持有份额');
  } else {
    deltaShares = requireShares(input.shares ?? '');
  }
  const shares = addDecimals(existing.shares, deltaShares);
  const merged: FundHolding = {
    ...existing,
    name: quote?.name || existing.name,
    shares,
    costAmount: existing.costAmount !== '' && inCost !== '' ? addDecimals(existing.costAmount, inCost) : '',
    boughtAt: existing.boughtAt && inBoughtAt ? (existing.boughtAt < inBoughtAt ? existing.boughtAt : inBoughtAt) : existing.boughtAt || inBoughtAt,
    lastNav: quote ? quote.nav : existing.lastNav,
    lastNavDate: quote ? quote.navDate : existing.lastNavDate,
    lastChgPct: quote ? (quote.navChgPct ?? '') : existing.lastChgPct,
    lastValue: nav ? roundToCents(fundValue(shares, nav)) : existing.lastValue,
    lastSyncedAt: quote ? now : existing.lastSyncedAt,
    updatedAt: now,
  };
  await d.fundHoldings.put(merged);
  await rebalanceFundAccounts(d, [accountId], now, [], '加仓');
  return { holding: merged, merged: true };
}

/**
 * 全局按 (code, channel) 找一笔已有持仓（跳过已归档账户的持仓）：
 * 「添加账户 · 基金向导」保存前查重用——命中就并入那笔持仓，不再重复建账户。
 * 多个账户有同 code+channel（历史遗留）时取创建最早的一笔。
 */
export async function findHoldingByCodeChannel(code: string, channel: FundChannel, d: MoneyDB = defaultDb): Promise<{ holding: FundHolding; account: Account } | null> {
  const c = requireCode(code);
  const ch = requireChannel(channel);
  const matches = (await d.fundHoldings.where('code').equals(c).toArray())
    .filter((h) => h.channel === ch)
    .sort((a, b) => a.createdAt - b.createdAt);
  for (const h of matches) {
    const acc = await d.accounts.get(h.accountId);
    if (acc && acc.archivedAt === null) return { holding: h, account: acc };
  }
  return null;
}

export interface HealDuplicateResult {
  merged: boolean;
  holding?: FundHolding;
}

/**
 * 存量自愈（v0.8.0）：编辑持仓保存后调用。若被编辑持仓的 (accountId, code, channel)
 * 与同账户另一笔持仓撞键（多半是把渠道改成了与另一笔一致），把另一笔并入本笔
 * （本笔为存续方），而不是留两笔同基金同渠道持仓。
 * 合并口径与 addOrMergeHolding 一致：份额相加；成本两边都有才相加、任一空则空；
 * boughtAt 取最早；市值按合并份额 × 净值（任一笔的 lastNav）重算，无净值时市值相加；
 * 本笔没有定投计划而被并持仓有时继承其计划（计划属于这笔持仓本身，不因合并丢失）；
 * 余额经 rebalanceFundAccounts 以 note「加仓」落账。无撞键时什么都不动。
 */
export async function healDuplicateAfterEdit(editedId: string, d: MoneyDB = defaultDb, now = Date.now()): Promise<HealDuplicateResult> {
  const h = await d.fundHoldings.get(editedId);
  if (!h) return { merged: false };
  const all = await d.fundHoldings.where('accountId').equals(h.accountId).toArray();
  // B-6（v0.9.2）：旧实现用 find 只合第一笔重复——同键有 3 笔时合完还剩 2 笔。
  // 改为把同键的全部重复持仓逐笔并入被编辑持仓（合并口径不变），最后只落账一次。
  const others = all.filter((o) => o.id !== h.id && o.code === h.code && o.channel === h.channel);
  if (!others.length) return { merged: false };
  let merged: FundHolding = { ...h };
  for (const other of others) {
    const shares = addDecimals(merged.shares, other.shares);
    const nav = merged.lastNav || other.lastNav;
    const lastValue = nav
      ? roundToCents(fundValue(shares, nav))
      : merged.lastValue !== '' && other.lastValue !== ''
        ? addDecimals(merged.lastValue, other.lastValue)
        : merged.lastValue || other.lastValue;
    const inheritPlan =
      planOf(merged).cycle === '' && planOf(other).cycle !== ''
        ? { planCycle: other.planCycle, planDay: other.planDay, planAmount: other.planAmount, planSetAt: other.planSetAt, planLastApplied: other.planLastApplied }
        : {};
    merged = {
      ...merged,
      shares,
      costAmount: merged.costAmount !== '' && other.costAmount !== '' ? addDecimals(merged.costAmount, other.costAmount) : '',
      boughtAt: merged.boughtAt && other.boughtAt ? (merged.boughtAt < other.boughtAt ? merged.boughtAt : other.boughtAt) : merged.boughtAt || other.boughtAt,
      lastNav: nav,
      lastNavDate: merged.lastNav ? merged.lastNavDate : other.lastNavDate,
      lastChgPct: merged.lastNav ? merged.lastChgPct : other.lastChgPct,
      lastValue,
      lastSyncedAt: Math.max(merged.lastSyncedAt, other.lastSyncedAt),
      ...inheritPlan,
      updatedAt: now,
    };
  }
  await d.fundHoldings.put(merged);
  for (const other of others) await d.fundHoldings.delete(other.id);
  await rebalanceFundAccounts(d, [h.accountId], now, [], '加仓');
  return { merged: true, holding: merged };
}

/** 定投计划（v0.7.0）：归一化后的计划视图，旧数据缺字段时按未开启处理 */
export interface FundPlan {
  cycle: '' | 'weekday' | 'weekly' | 'monthly';
  /** weekly 1–7（周一..周日）；monthly 1–28；weekday 不用 */
  day: number;
  /** 每期金额，'' = 未设置 */
  amount: string;
  setAt: string;
  lastApplied: string;
}

export function planOf(h: FundHolding): FundPlan {
  const cycle = h.planCycle === 'weekday' || h.planCycle === 'weekly' || h.planCycle === 'monthly' ? h.planCycle : '';
  return {
    cycle,
    day: typeof h.planDay === 'number' && Number.isInteger(h.planDay) ? h.planDay : 0,
    amount: typeof h.planAmount === 'string' ? h.planAmount : '',
    setAt: typeof h.planSetAt === 'string' ? h.planSetAt : '',
    lastApplied: typeof h.planLastApplied === 'string' ? h.planLastApplied : '',
  };
}

/** 校验并归一化一个定投计划入参（cycle='' 表示关闭/清除，day/amount 随之清空） */
function normalizePlanInput(p: { cycle: '' | 'weekday' | 'weekly' | 'monthly'; day: number; amount: string }): FundPlan {
  if (p.cycle === '') return { cycle: '', day: 0, amount: '', setAt: '', lastApplied: '' };
  if (p.cycle !== 'weekday' && p.cycle !== 'weekly' && p.cycle !== 'monthly') throw new ValidationError('定投周期不正确');
  if (p.cycle === 'weekly' && (!Number.isInteger(p.day) || p.day < 1 || p.day > 7)) throw new ValidationError('请选择每周的定投日（周一至周日）');
  if (p.cycle === 'monthly' && (!Number.isInteger(p.day) || p.day < 1 || p.day > 28)) throw new ValidationError('每月的定投日应为 1–28 日');
  const amt = (p.amount ?? '').trim();
  if (normalizeDecimal(amt) === null || compareDecimal(amt, '0') <= 0) throw new ValidationError('每期定投金额需大于 0');
  return { cycle: p.cycle, day: p.cycle === 'weekday' ? 0 : p.day, amount: normalizeDecimal(amt)!, setAt: '', lastApplied: '' };
}

export interface FundHoldingPatch {
  shares?: string;
  /**
   * 直接指定市值（v0.7.3 C）：无净值时按金额改总量用；
   * 与 shares 同时给出时以本字段为准（金额为源时份额是折算值，市值记用户填的金额，避免折算尘屑）。
   */
  lastValue?: string;
  costAmount?: string;
  /** 买入日期 YYYY-MM-DD，'' 表示清除 */
  boughtAt?: string;
  channel?: FundChannel;
  accountId?: string;
  /**
   * 定投计划（v0.7.0）：内容变化时 planSetAt 重置为今天，planLastApplied 保持不变
   * （已落账的日期绝不因改计划而重记）；cycle='' 清空全部计划字段。
   */
  plan?: { cycle: '' | 'weekday' | 'weekly' | 'monthly'; day: number; amount: string };
}

/** 编辑持仓：改份额后按最近净值重算市值，并重算受影响账户的余额。 */
export async function updateFundHolding(id: string, patch: FundHoldingPatch, d: MoneyDB = defaultDb, now = Date.now()): Promise<FundHolding> {
  const h = await d.fundHoldings.get(id);
  if (!h) throw new ValidationError('持仓不存在');
  const next: FundHolding = { ...h };
  const affected = new Set<string>();
  if (patch.accountId !== undefined && patch.accountId !== h.accountId) {
    const acc = await d.accounts.get(patch.accountId);
    if (!acc) throw new ValidationError('账户不存在');
    requireFundAccountCurrency(acc); // 移仓目标同样过币种护栏（Bug-5）
    affected.add(h.accountId);
    affected.add(patch.accountId);
    next.accountId = patch.accountId;
  }
  if (patch.channel !== undefined) next.channel = requireChannel(patch.channel);
  if (patch.costAmount !== undefined) next.costAmount = optionalCost(patch.costAmount);
  if (patch.boughtAt !== undefined) next.boughtAt = optionalBoughtAt(patch.boughtAt);
  if (patch.shares !== undefined) {
    next.shares = requireShares(patch.shares);
    // 按最近一次官方净值重算市值（到分）；从未同步过则保持未同步。
    // patch.lastValue 同时给出时以它为准（金额为源的保存路径，见 resolveQuantityPatch）。
    next.lastValue = patch.lastValue !== undefined ? requireLastValue(patch.lastValue) : next.lastNav ? roundToCents(fundValue(next.shares, next.lastNav)) : '';
    affected.add(next.accountId);
  } else if (patch.lastValue !== undefined) {
    // 只改市值（无净值时按金额改总量）：份额保持原值，账户余额按新市值重算
    next.lastValue = requireLastValue(patch.lastValue);
    affected.add(next.accountId);
  }
  if (patch.plan !== undefined) {
    const cur = planOf(h);
    const np = normalizePlanInput(patch.plan);
    const changed = np.cycle !== cur.cycle || np.day !== cur.day || np.amount !== cur.amount;
    if (np.cycle === '') {
      next.planCycle = '';
      next.planDay = 0;
      next.planAmount = '';
      next.planSetAt = '';
      next.planLastApplied = '';
    } else if (changed) {
      next.planCycle = np.cycle;
      next.planDay = np.day;
      next.planAmount = np.amount;
      next.planSetAt = dayKey(now);
      next.planLastApplied = cur.lastApplied;
    }
  }
  next.updatedAt = now;
  await d.fundHoldings.put(next);
  if (affected.size) await rebalanceFundAccounts(d, affected, now);
  return next;
}

export interface QuantityEdit {
  amount: string;
  shares: string;
  /** 用户最后编辑的字段；null = 没动过数量区 */
  lastEdited: 'amount' | 'shares' | null;
}

/**
 * 持仓编辑「当前金额 ⇄ 持有份额」联动的保存口径（v0.7.3 C）：以最后编辑的字段为源。
 * - 有净值、金额为源：份额 = 金额 / 净值折算，市值直接记用户填的金额（与金额口径建仓一致，
 *   避免「金额→份额→市值」二次折算的尘屑，如 1000 元变回 999.99999999）；
 * - 有净值、份额为源或未编辑：按份额保存，市值由 updateFundHolding 按 份额 × 净值 重算；
 * - 无净值（从未同步成功）：份额不可改；金额被编辑过才把金额直接落为市值，份额保持原值。
 * 入参金额/份额须为调用方已校验过的合法十进制（金额 > 0 的校验在 Sheet 与 updateFundHolding 处）。
 */
export function resolveQuantityPatch(h: FundHolding, edit: QuantityEdit): { shares?: string; lastValue?: string } {
  if (h.lastNav) {
    if (edit.lastEdited === 'amount') return { shares: sharesFromAmount(edit.amount, h.lastNav), lastValue: normalizeDecimal(edit.amount)! };
    return { shares: edit.shares };
  }
  if (edit.lastEdited === 'amount') return { lastValue: normalizeDecimal(edit.amount)! };
  return {};
}

/** 删除持仓，并把所属账户余额按剩余持仓重算（删掉最后一只普通持仓时归零；货币持仓删除不接管余额）。 */
export async function deleteFundHolding(id: string, d: MoneyDB = defaultDb, now = Date.now()): Promise<void> {
  const h = await d.fundHoldings.get(id);
  if (!h) throw new ValidationError('持仓不存在');
  await d.fundHoldings.delete(id);
  await rebalanceFundAccounts(d, [h.accountId], now, isMoneyFund(h.name) ? [] : [h.accountId]);
}

// ---------- 加仓 / 减仓（v0.7.0，按金额操作） ----------

export interface PositionChangeResult {
  holding: FundHolding;
  /** 本次折算出的份额变化（正数） */
  deltaShares: string;
  /** 采用的净值 */
  nav: string;
  /** 减仓是否清仓（份额归零） */
  cleared: boolean;
}

/**
 * 按金额加仓/减仓（B 与定投自动落账共用同一条记账路径）：
 * - 份额变化 = 金额 / 净值（净值优先取本次会话行情，其次持仓 lastNav；都没有则报错）；
 * - 加仓：份额 += Δ；成本已知时 += 金额，未知保持未知；市值 += 金额（精确记账，不用份额×净值反推）；
 * - 减仓：份额 −= Δ（Δ ≥ 份额视为清仓：份额 0、成本记 '0'）；成本已知时按剩余份额比例扣减；
 *   市值以份额为准重算 = 剩余份额 × 净值（v0.9.2，B-7：保证金额/份额/净值三者恒等）；
 * - 账户余额经 rebalanceFundAccounts 落一条 note 指定的记录（如「加仓」「减仓」「定投 2026-11-13」）。
 */
export async function applyPositionChange(
  holdingId: string,
  change: { amount: string; direction: 'add' | 'reduce'; note: string },
  d: MoneyDB = defaultDb,
  now = Date.now(),
): Promise<PositionChangeResult> {
  const h = await d.fundHoldings.get(holdingId);
  if (!h) throw new ValidationError('持仓不存在');
  if (isMoneyFund(h.name)) throw new ValidationError('货币基金不支持加仓/减仓');
  const ownerAcc = await d.accounts.get(h.accountId);
  if (ownerAcc) requireFundAccountCurrency(ownerAcc); // 币种护栏（Bug-5）：存量污染账户不再继续写入
  const amount = (change.amount ?? '').trim();
  if (normalizeDecimal(amount) === null || compareDecimal(amount, '0') <= 0) throw new ValidationError('金额需大于 0');
  const q = lastQuotesCache.get(h.code);
  const quoteNav = q && !isMoneyFund(q.name) ? q.nav : '';
  const nav = quoteNav || h.lastNav;
  if (!nav || compareDecimal(nav, '0') <= 0) throw new ValidationError('尚无可用净值，无法按金额换算份额；请先同步净值，或直接修改份额');
  const deltaShares = sharesFromAmount(amount, nav);
  if (compareDecimal(deltaShares, '0') <= 0) throw new ValidationError('金额太小，折算份额不足');

  const next: FundHolding = { ...h };
  let cleared = false;
  if (change.direction === 'add') {
    next.shares = addDecimals(h.shares, deltaShares);
    next.costAmount = h.costAmount === '' ? '' : addDecimals(h.costAmount, amount);
    next.lastValue = h.lastValue === '' ? fundValue(next.shares, nav) : addDecimals(h.lastValue, amount);
  } else {
    if (compareDecimal(deltaShares, h.shares) >= 0) {
      cleared = true;
      next.shares = '0';
      next.costAmount = '0';
      next.lastValue = '0';
    } else {
      next.shares = subDecimals(h.shares, deltaShares);
      // 成本按比例扣减：新成本 = 原成本 × 剩余份额 / 原份额
      next.costAmount = h.costAmount === '' ? '' : fromScaled(divRound(toScaled(h.costAmount) * toScaled(next.shares), toScaled(h.shares)));
      // B-7（v0.9.2）：减仓以份额为准落账——市值恒等于剩余份额 × 净值（下方统一取整到分）。
      // 旧实现按「市值 − 金额」落账：当存量 lastValue 已与份额×净值脱节（如手工改过市值）时，
      // 减仓后会继续脱节（审计构造：份额 100、净值 2、市值被改成 150，减 100 元后旧实现剩 50，恒等值应为 100）。
      next.lastValue = fundValue(next.shares, nav);
    }
  }
  if (next.lastValue !== '') next.lastValue = roundToCents(next.lastValue); // 市值是钱：一律到分
  if (quoteNav) {
    next.lastNav = q!.nav;
    next.lastNavDate = q!.navDate;
    next.lastChgPct = q!.navChgPct ?? '';
    next.lastSyncedAt = now;
  }
  next.updatedAt = now;
  await d.fundHoldings.put(next);
  await rebalanceFundAccounts(d, [h.accountId], now, cleared && !isMoneyFund(h.name) ? [h.accountId] : [], change.note);
  return { holding: next, deltaShares, nav, cleared };
}

// ---------- 定投计划：到期自动落账（v0.7.0，用户口径：设定后全自动，不提醒不确认） ----------

/** 'YYYY-MM-DD' 的 ISO 星期：周一=1 … 周日=7 */
function isoWeekday(day: string): number {
  const [y, m, dd] = day.split('-').map(Number);
  return ((new Date(y, m - 1, dd).getDay() + 6) % 7) + 1;
}

function isPlanDay(plan: FundPlan, day: string): boolean {
  if (plan.cycle === 'weekday') return isoWeekday(day) <= 5;
  if (plan.cycle === 'weekly') return isoWeekday(day) === plan.day;
  if (plan.cycle === 'monthly') return Number(day.slice(8, 10)) === plan.day;
  return false;
}

/**
 * 到期未落账的计划日（纯函数）：(planLastApplied, today] ∩ [planSetAt, today] 内的全部计划日，升序。
 * weekday 跳过周六日；weekly 按 ISO 星期；monthly 按 planDay（≤28，无月末问题）。
 */
export function duePlanDates(h: FundHolding, today: string): string[] {
  const plan = planOf(h);
  if (!plan.cycle || !plan.setAt || !plan.amount || compareDecimal(plan.amount, '0') <= 0) return [];
  if (plan.setAt > today) return [];
  return daysBetween(plan.setAt, today).filter((day) => day > plan.lastApplied && isPlanDay(plan, day));
}

export interface ApplyDuePlansResult {
  /** 本轮自动落账的期数合计 */
  applied: number;
  /** 有落账发生的账户 */
  accounts: string[];
}

/**
 * 定投自动落账：在净值同步之后执行。逐持仓按 duePlanDates 升序逐期落账——
 * 每期份额 = planAmount / 该持仓最新官方净值（lastNav），成本已知时 += planAmount，
 * 市值 += planAmount，并推进 planLastApplied；无可用净值的持仓本轮跳过、下次同步再补。
 * 同一账户多期/多持仓合并为一条余额记录：单期「定投 {日期}」，多期「定投补记 ×{N} 期」。
 * 幂等：planLastApplied 已覆盖的日期绝不重记，重复调用不产生新记录。
 * 注意诚实边界：本地应用没有后台进程，只在打开 App 同步时补记；补记按补记时点最新净值折算。
 */
export async function applyDuePlans(d: MoneyDB = defaultDb, now = Date.now()): Promise<ApplyDuePlansResult> {
  const today = dayKey(now);
  const holdings = await d.fundHoldings.toArray();
  const accounts = await d.accounts.toArray();
  const accById = new Map(accounts.map((a) => [a.id, a]));
  const perAccount = new Map<string, { count: number; lastDate: string }>();
  let applied = 0;
  for (const h of holdings) {
    if (isMoneyFund(h.name)) continue;
    const acc = accById.get(h.accountId);
    if (!acc || acc.archivedAt !== null) continue;
    const plan = planOf(h);
    const due = duePlanDates(h, today);
    if (!due.length) continue;
    if (!h.lastNav || compareDecimal(h.lastNav, '0') <= 0) continue; // 无可用净值：本轮跳过，下次再补
    let cur: FundHolding = { ...h };
    for (const date of due) {
      const delta = sharesFromAmount(plan.amount, cur.lastNav);
      if (compareDecimal(delta, '0') <= 0) break;
      const newShares = addDecimals(cur.shares, delta);
      cur = {
        ...cur,
        shares: newShares,
        costAmount: cur.costAmount === '' ? '' : addDecimals(cur.costAmount, plan.amount),
        lastValue: cur.lastValue === '' ? roundToCents(fundValue(newShares, cur.lastNav)) : roundToCents(addDecimals(cur.lastValue, plan.amount)),
        planLastApplied: date,
        updatedAt: now,
      };
      await d.fundHoldings.put(cur);
      applied++;
      const agg = perAccount.get(h.accountId) ?? { count: 0, lastDate: '' };
      agg.count++;
      agg.lastDate = date;
      perAccount.set(h.accountId, agg);
    }
  }
  const touched: string[] = [];
  for (const [accountId, agg] of perAccount) {
    const note = agg.count === 1 ? `定投 ${agg.lastDate}` : `定投补记 ×${agg.count} 期`;
    const upd = await rebalanceFundAccounts(d, [accountId], now, [], note);
    if (upd.length) touched.push(accountId);
  }
  return { applied, accounts: touched };
}

/** 定投计划的人读描述，如「定投：每个工作日 ¥100」「定投：每周三 ¥100」「定投：每月 5 日 ¥100」；未开启返回 '' */
export function planSummaryText(h: FundHolding): string {
  const p = planOf(h);
  if (!p.cycle || !p.amount) return '';
  const amt = `¥${p.amount}`;
  if (p.cycle === 'weekday') return `定投：每个工作日 ${amt}`;
  if (p.cycle === 'weekly') return `定投：每${['周一', '周二', '周三', '周四', '周五', '周六', '周日'][p.day - 1] ?? ''} ${amt}`;
  return `定投：每月 ${p.day} 日 ${amt}`;
}

// ---------- 持有收益（v0.7.0，成本已知时展示） ----------

export interface HoldingGain {
  /** 持有收益金额 = 市值 − 成本 */
  amount: string;
  /** 持有收益率 %（2 位小数展示用字符串）；成本为 0 时为 null */
  pct: string | null;
}

/** 单只持仓的持有收益：成本未知或尚无市值时返回 null */
export function holdingGain(h: FundHolding): HoldingGain | null {
  if (h.costAmount === '' || h.lastValue === '') return null;
  const amount = subDecimals(h.lastValue, h.costAmount);
  if (compareDecimal(h.costAmount, '0') <= 0) return { amount, pct: null };
  const pct = fromScaled(divRound(toScaled(amount) * 100n * FACTOR, toScaled(h.costAmount)));
  return { amount, pct };
}

/** 持有收益合计：只统计成本已知的持仓；一只都没有时返回 null */
export function summarizeHoldingGain(holdings: FundHolding[]): HoldingGain | null {
  let sum: string | null = null;
  let costSum = '0';
  for (const h of holdings) {
    const g = holdingGain(h);
    if (!g) continue;
    sum = sum === null ? g.amount : addDecimals(sum, g.amount);
    costSum = addDecimals(costSum, h.costAmount);
  }
  if (sum === null) return null;
  const pct = compareDecimal(costSum, '0') > 0 ? fromScaled(divRound(toScaled(sum) * 100n * FACTOR, toScaled(costSum))) : null;
  return { amount: sum, pct };
}
