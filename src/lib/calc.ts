/**
 * 纯计算函数（无 IO），便于测试。
 * 规则：
 *  - 金额以 BigInt（10^8 精度）累加，无浮点误差；
 *  - 不同币种绝不直接相加，只按币种分别合计；
 *  - 只有当每个非基准币种都有用户提供的汇率（含换算时间）时，才给出折算总额。
 */
import type { Account, AccountEvent, BalanceRecord, FxRate } from '../db';
import { mulScaled, percent, subDecimals, toScaled } from './decimal';
import { dayKey, daysBetween, endOfDay } from './time';

export interface Holding {
  accountId: string;
  categoryId: string;
  currency: string;
  balance: string;
}

export interface CategoryTotal {
  categoryId: string;
  total: bigint; // 净额
  assets: bigint; // 正余额之和
  share: string; // 占该币种资产（正余额）百分比，1 位小数
  accountCount: number;
}

export interface CurrencyTotal {
  currency: string;
  total: bigint; // 净额 = 资产 - 负债
  assets: bigint;
  liabilities: bigint; // 负余额之和（负数）
  accountCount: number;
  byCategory: CategoryTotal[];
}

export function totalsByCurrency(holdings: Holding[]): CurrencyTotal[] {
  const map = new Map<string, { total: bigint; assets: bigint; liabilities: bigint; n: number; cats: Map<string, { total: bigint; assets: bigint; n: number }> }>();
  for (const h of holdings) {
    const v = toScaled(h.balance);
    let c = map.get(h.currency);
    if (!c) map.set(h.currency, (c = { total: 0n, assets: 0n, liabilities: 0n, n: 0, cats: new Map() }));
    c.total += v;
    if (v > 0n) c.assets += v;
    else c.liabilities += v;
    c.n += 1;
    let k = c.cats.get(h.categoryId);
    if (!k) c.cats.set(h.categoryId, (k = { total: 0n, assets: 0n, n: 0 }));
    k.total += v;
    if (v > 0n) k.assets += v;
    k.n += 1;
  }
  return [...map.entries()]
    .map(([currency, c]) => ({
      currency,
      total: c.total,
      assets: c.assets,
      liabilities: c.liabilities,
      accountCount: c.n,
      byCategory: [...c.cats.entries()]
        .map(([categoryId, k]) => ({ categoryId, total: k.total, assets: k.assets, accountCount: k.n, share: percent(k.assets, c.assets) }))
        .sort((a, b) => (b.assets > a.assets ? 1 : b.assets < a.assets ? -1 : 0)),
    }))
    .sort((a, b) => (a.currency === 'CNY' ? -1 : b.currency === 'CNY' ? 1 : a.currency.localeCompare(b.currency)));
}

/** 找到 asOf 时刻之前最新的汇率（1 currency = rate quote） */
export function findRate(rates: FxRate[], currency: string, quote: string, asOf = Number.POSITIVE_INFINITY): FxRate | undefined {
  let best: FxRate | undefined;
  for (const r of rates) {
    if (r.currency !== currency || r.quote !== quote || r.rateAt > asOf) continue;
    if (!best || r.rateAt > best.rateAt || (r.rateAt === best.rateAt && r.updatedAt > best.updatedAt)) best = r;
  }
  return best;
}

export type ConvertedTotal =
  | { ok: true; base: string; total: bigint; assets: bigint; liabilities: bigint; usedRates: FxRate[]; byCategory: CategoryTotal[]; missing?: string[] }
  | { ok: false; base: string; missing: string[] };

export interface PartialConvertedTotal {
  base: string;
  /** 只含可折算币种的合计（基准币种恒可折算） */
  total: bigint;
  assets: bigint;
  liabilities: bigint;
  usedRates: FxRate[];
  /** 无可用汇率、未被计入合计的币种 */
  missing: string[];
  byCategory: CategoryTotal[];
}

/**
 * 部分折算（v0.8.0 统一总资产）：能折算的币种都折算进 base 合计，
 * 缺汇率的币种（如加密计价）不计入、并在 missing 里点名——不再像 convertTotals 那样一缺全无。
 */
export function convertTotalsPartial(totals: CurrencyTotal[], base: string, rates: FxRate[], asOf?: number): PartialConvertedTotal {
  const missing: string[] = [];
  const used: FxRate[] = [];
  const factors = new Map<string, bigint>();
  const included = new Set<string>();
  for (const t of totals) {
    if (t.currency === base) {
      included.add(t.currency);
      continue;
    }
    const r = findRate(rates, t.currency, base, asOf);
    if (!r) missing.push(t.currency);
    else {
      used.push(r);
      factors.set(t.currency, toScaled(r.rate));
      included.add(t.currency);
    }
  }
  const conv = (cur: string, v: bigint) => (cur === base ? v : mulScaled(v, factors.get(cur)!));
  let total = 0n, assets = 0n, liabilities = 0n;
  const cats = new Map<string, { total: bigint; assets: bigint; n: number }>();
  for (const t of totals) {
    if (!included.has(t.currency)) continue;
    total += conv(t.currency, t.total);
    assets += conv(t.currency, t.assets);
    liabilities += conv(t.currency, t.liabilities);
    for (const c of t.byCategory) {
      let k = cats.get(c.categoryId);
      if (!k) cats.set(c.categoryId, (k = { total: 0n, assets: 0n, n: 0 }));
      k.total += conv(t.currency, c.total);
      k.assets += conv(t.currency, c.assets);
      k.n += c.accountCount;
    }
  }
  const byCategory = [...cats.entries()]
    .map(([categoryId, k]) => ({ categoryId, total: k.total, assets: k.assets, accountCount: k.n, share: percent(k.assets, assets) }))
    .sort((a, b) => (b.assets > a.assets ? 1 : b.assets < a.assets ? -1 : 0));
  return { base, total, assets, liabilities, usedRates: used, missing, byCategory };
}

/** 全量折算：任一币种缺汇率就整体不给（历史页的「当时总额」口径）；实现收敛到部分折算之上 */
export function convertTotals(totals: CurrencyTotal[], base: string, rates: FxRate[], asOf?: number): ConvertedTotal {
  const p = convertTotalsPartial(totals, base, rates, asOf);
  if (p.missing.length) return { ok: false, base, missing: p.missing };
  return { ok: true, base, total: p.total, assets: p.assets, liabilities: p.liabilities, usedRates: p.usedRates, byCategory: p.byCategory };
}

/**
 * 从交易所账户的存储名解析平台名：向导拼名格式「交易所 · {平台} · {子账户} · {币种}」取第二段；
 * 不是这个格式（手填名、只有标的的「SPDR S&P 500」等）返回 null（无平台信息）。
 */
export function exchangePlatformOf(name: string): string | null {
  const parts = name.split(' · ').map((s) => s.trim());
  if (parts.length >= 2 && parts[0] === '交易所' && parts[1]) return parts[1];
  return null;
}

/**
 * 交易所向导保存时的最终账户名（v0.8.2，纯函数）：
 * 已选平台（预设 short 或自定义）且最终名称里不含平台名时，以合成名
 * 「交易所 · {平台} · {子账户 || '现货'} · {币种 || 当前币种}」为准保存——
 * 防止拼名 effect 因三项不齐 / 名称框被手改而静默不发生、平台被无声丢弃
 * （所有者真机实测：自定义平台 Nevertheless + 名称随手填「1」→ 账户名只剩「1」）。
 * 名称已包含平台名（用户有意改名）或未选平台时，尊重原输入不覆盖。
 */
export function resolveExchangeAccountName(input: { name: string; platform: string; sub: string; coin: string; currency: string }): string {
  const name = input.name.trim();
  const platform = input.platform.trim();
  if (!platform || name.includes(platform)) return name;
  const sub = input.sub.trim() || '现货';
  const coin = input.coin.trim() || input.currency.trim().toUpperCase();
  return ['交易所', platform, sub, coin].filter(Boolean).join(' · ');
}

/**
 * 账户名展示层规则（v0.8.1 修订，仅展示，存储名/备份/导出一律不动）：
 * 所有者口径——交易所账户要一眼看出「是哪个交易所的」，平台名打头：
 * 存储名能解析出平台时展示「{平台} · {其余段}」（如「交易所 · OKX · 现货 · BTC」→「OKX · 现货 · BTC」）；
 * 解析不出平台时原样显示存储名，不加任何前缀（v0.8.0 的「交易所 · 」补前缀规则就此废止）。
 * 非交易所分类一律原样。
 */
export function displayAccountName(account: Pick<Account, 'name' | 'categoryId'>): string {
  if (account.categoryId !== 'exchange') return account.name;
  const platform = exchangePlatformOf(account.name);
  if (!platform) return account.name;
  const rest = account.name.split(' · ').map((s) => s.trim()).slice(2);
  return [platform, ...rest].join(' · ');
}

/**
 * 账户的所属平台（v0.8.3）：一等字段 platform 优先（用户在向导选中/编辑表单标注的权威值），
 * 字段为空时回退到从合成名解析（存量账户、备份恢复的老数据）；都没有 → null（未标注）。
 * 注意：向导建成后用户又改了账户名，名字解析可能与字段不一致——此时以字段为准（字段是用户明确标注的）。
 */
export function accountPlatformOf(account: Pick<Account, 'name' | 'platform'>): string | null {
  const p = account.platform?.trim();
  if (p) return p;
  return exchangePlatformOf(account.name);
}

export interface ExchangeCluster<T> {
  /** 平台名；'' = 未标注平台 */
  key: string;
  accounts: T[];
}

/**
 * 交易所分组内的平台聚类（v0.8.3，纯函数、稳定）：
 * 平台键 = accountPlatformOf（字段优先、名字解析兜底），无平台的账户同属「未标注」一簇；
 * 簇的顺序按各簇在入参（组内既有顺序：最近更新在前）中的首次出现决定，簇内保持入参相对顺序。
 * showHeaders（总览是否渲染平台小标题）的判定：存在已标注簇，且（簇数 ≥ 2 或某个已标注簇 ≥ 2 个账户）；
 * 全组都未标注、或全组只有一个已标注账户时为 false——保持 v0.8.2 以前的外观，不凭空多一行标题。
 */
export function clusterExchangeAccounts<T extends Pick<Account, 'id' | 'name' | 'platform'>>(accounts: T[]): { clusters: ExchangeCluster<T>[]; showHeaders: boolean } {
  const order: string[] = [];
  const groups = new Map<string, T[]>();
  for (const a of accounts) {
    const key = accountPlatformOf(a) ?? '';
    let g = groups.get(key);
    if (!g) {
      groups.set(key, (g = []));
      order.push(key);
    }
    g.push(a);
  }
  const clusters = order.map((key) => ({ key, accounts: groups.get(key)! }));
  const labeled = clusters.filter((c) => c.key !== '');
  const showHeaders = labeled.length > 0 && (clusters.length >= 2 || labeled.some((c) => c.accounts.length >= 2));
  return { clusters, showHeaders };
}

/**
 * 交易所分组内的平台聚拢排序（v0.8.1；v0.8.3 起平台键改用 accountPlatformOf，
 * 未标注账户同属一簇）：同一平台的账户相邻，簇间按首次出现排序，簇内保持入参相对顺序。
 * 只重排交易所分类分组内部，不改变其他分类的顺序（调用方负责只对交易所分组使用）。
 */
export function groupExchangeAccountsByPlatform<T extends Pick<Account, 'id' | 'name' | 'platform'>>(accounts: T[]): T[] {
  return clusterExchangeAccounts(accounts).clusters.flatMap((c) => c.accounts);
}

/** 平台簇折叠状态的 settings 键（v0.11.0）：值为已折叠平台名的数组（'' 表示未标注簇） */
export const COLLAPSED_PLATFORMS_KEY = 'ui.collapsedPlatforms';

/** 解析折叠平台名单：只接受字符串数组，其余一律视为空（设置被写坏时不炸、默认全展开） */
export function parseCollapsedPlatforms(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === 'string');
}

export interface ClusterConvertedTotal {
  /** 可折算部分按显示币种折算后的合计（scaled bigint，与总览统一总资产同一口径） */
  total: bigint;
  /** 簇内无可用汇率、未计入合计的币种（去重、保持出现顺序） */
  missing: string[];
}

/**
 * 平台簇合计（v0.11.0）：把簇内账户先按币种合计、再走总览同款部分折算
 * （totalsByCurrency + convertTotalsPartial，汇率集由调用方传总览正在用的 effRates——
 * 手动 > 自动 > 锚定的优先级已在 effectiveFxRatesDetailed 里定死，这里不另写换算）。
 * 与总览统一总资产严格同源：全部平台簇合计 + 其它分类合计 = 统一总资产（可折算部分）。
 * 缺汇率的币种（如 BTC/ETH 无价）不计入合计、只在 missing 里点名，与总览「未折算」口径一致。
 */
export function platformClusterTotal(accounts: Pick<Account, 'id' | 'categoryId' | 'currency' | 'balance'>[], base: string, rates: FxRate[]): ClusterConvertedTotal {
  const totals = totalsByCurrency(accounts.map((a) => ({ accountId: a.id, categoryId: a.categoryId, currency: a.currency, balance: a.balance })));
  const p = convertTotalsPartial(totals, base, rates);
  return { total: p.total, missing: p.missing };
}

/**
 * 带平台小标题时行标题的去重（v0.8.3）：小标题已经写了平台名，行标题若以「{平台} · 」开头就去掉，
 * 避免「Nevertheless / Nevertheless · 现货 · USDT」上下重复；行标题恰好只剩平台名时保留（不置空）。
 */
export function stripPlatformPrefix(display: string, platform: string): string {
  if (!platform) return display;
  if (display === platform) return display;
  const prefix = `${platform} · `;
  return display.startsWith(prefix) ? display.slice(prefix.length) : display;
}

/** 记录排序：按生效时间，其次录入时间，其次 id（稳定） */
export function sortRecords<T extends BalanceRecord>(records: T[]): T[] {
  return [...records].sort((a, b) => a.recordedAt - b.recordedAt || a.createdAt - b.createdAt || a.id.localeCompare(b.id));
}

export interface HistoryIndex {
  accounts: Account[];
  recordsByAccount: Map<string, BalanceRecord[]>;
  eventsByAccount: Map<string, AccountEvent[]>;
}

export function buildIndex(accounts: Account[], records: BalanceRecord[], events: AccountEvent[]): HistoryIndex {
  const recordsByAccount = new Map<string, BalanceRecord[]>();
  for (const r of sortRecords(records)) {
    const l = recordsByAccount.get(r.accountId);
    if (l) l.push(r);
    else recordsByAccount.set(r.accountId, [r]);
  }
  const eventsByAccount = new Map<string, AccountEvent[]>();
  for (const e of [...events].sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))) {
    const l = eventsByAccount.get(e.accountId);
    if (l) l.push(e);
    else eventsByAccount.set(e.accountId, [e]);
  }
  return { accounts, recordsByAccount, eventsByAccount };
}

/** 某时刻账户状态：是否在册、余额、所属分类 */
export function accountStateAt(ix: HistoryIndex, account: Account, t: number): { active: boolean; balance: string | null; categoryId: string; record: BalanceRecord | null } {
  const recs = ix.recordsByAccount.get(account.id) ?? [];
  let record: BalanceRecord | null = null;
  for (const r of recs) {
    if (r.recordedAt <= t) record = r;
    else break;
  }
  const evs = ix.eventsByAccount.get(account.id) ?? [];
  let archived = false;
  let categoryId: string | null = null;
  let firstCategory: string | null = null;
  for (const e of evs) {
    if ((e.type === 'create' || e.type === 'category_change') && e.to && firstCategory === null) firstCategory = e.to;
    if (e.at > t) break;
    if (e.type === 'archive') archived = true;
    if (e.type === 'restore') archived = false;
    if ((e.type === 'create' || e.type === 'category_change') && e.to) categoryId = e.to;
  }
  return {
    active: record !== null && !archived,
    balance: record ? record.balance : null,
    categoryId: categoryId ?? firstCategory ?? account.categoryId,
    record,
  };
}

/** 某时刻的全部持仓（只含当时在册、且已有余额记录的账户） */
export function holdingsAt(ix: HistoryIndex, t: number): Holding[] {
  const out: Holding[] = [];
  for (const a of ix.accounts) {
    const s = accountStateAt(ix, a, t);
    if (s.active && s.balance !== null) out.push({ accountId: a.id, categoryId: s.categoryId, currency: a.currency, balance: s.balance });
  }
  return out;
}

/** 当前持仓（未归档账户的当前余额） */
export function currentHoldings(accounts: Account[]): Holding[] {
  return accounts
    .filter((a) => a.archivedAt === null)
    .map((a) => ({ accountId: a.id, categoryId: a.categoryId, currency: a.currency, balance: a.balance }));
}

export interface DailySnapshot {
  day: string;
  asOf: number; // 当日 23:59:59.999（本地）
  totals: CurrencyTotal[];
}

export function firstRecordDay(records: BalanceRecord[]): string | null {
  if (!records.length) return null;
  return dayKey(Math.min(...records.map((r) => r.recordedAt)));
}

/** 每日总资产快照（日终），由余额历史重建 */
export function dailySnapshots(ix: HistoryIndex, fromDay: string, toDay: string): DailySnapshot[] {
  return daysBetween(fromDay, toDay).map((day) => {
    const asOf = endOfDay(day);
    return { day, asOf, totals: totalsByCurrency(holdingsAt(ix, asOf)) };
  });
}

/**
 * 按排序后的相邻关系重算每条记录的 previousBalance / delta（v0.8.1，Bug-1 修复）：
 * previousBalance = 时间上紧邻的上一条记录的 balance（第一条为 '0'），delta = balance − previousBalance。
 * 这两个字段是纯派生值（由 balance 序列唯一决定），重算不改变任何用户录入的事实
 * （balance、recordedAt、note、kind 全部不动），与「记录不可变」不冲突。
 * 返回排序后的新数组；字段已正确的记录保持原对象引用，调用方可据此只回写变化的记录。
 */
export function rechainRecords<T extends BalanceRecord>(records: T[]): T[] {
  const sorted = sortRecords(records);
  let prev = '0';
  return sorted.map((r) => {
    const delta = subDecimals(r.balance, prev);
    const out = r.previousBalance === prev && r.delta === delta ? r : { ...r, previousBalance: prev, delta };
    prev = r.balance;
    return out;
  });
}

/** 由记录推导账户当前余额与最后更新时间 */
export function deriveCurrent(records: BalanceRecord[]): { balance: string; balanceUpdatedAt: number } | null {
  const s = sortRecords(records);
  const last = s[s.length - 1];
  return last ? { balance: last.balance, balanceUpdatedAt: last.recordedAt } : null;
}
