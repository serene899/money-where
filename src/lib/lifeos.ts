/**
 * LIFEOS 数据交换协议 草案 v0.1 —— 钱在哪 → 人生K线图（单向、用户授权、文件交换）。
 * 协议文件：/workspace/lifeos/program/03-LIFEOS数据交换协议-草案v0.1.2.md（草案 v0.1.2，待创始人与审核批准）。
 *
 * 原则：
 *  - 只输出事实（fact 层），绝不输出评分；manifest.scoringPolicy = facts-never-produce-scores；
 *  - 每条记录 sensitivity = sensitive；
 *  - 不用负数：余额变化用 direction（increase / decrease / none）表示；value=0 时必须为 none（v0.1.2 X13）；
 *  - 只能由用户点击导出生成文件（consent.transport = file），App 不做任何上传；
 *  - 去重键 = (sourceApp, sourceRecordId)；内容变化时 sourceRevision +1（修订台账保存在本机）。
 */
import type { AllData } from '../db';
import { buildIndex, dailySnapshots, firstRecordDay, sortRecords, type CurrencyTotal } from './calc';
import { fromScaled, normalizeDecimal, subDecimals, toScaled } from './decimal';
import { shaJcs } from './jcs';
import { dayKey, endOfDay, startOfDay } from './time';

export const LIFEOS_SOURCE = 'lifeos.money-where' as const;
export const EXCHANGE_FORMAT = 'lifeos-exchange' as const;
export const PROTOCOL_VERSION = '0.1.2' as const;
export const APP_VERSION = '0.13.11';

export type LifeosScope = 'daily_total_snapshot' | 'balance_change' | 'cashflow_event';
export const LIFEOS_SCOPES: { scope: LifeosScope; label: string; desc: string }[] = [
  { scope: 'daily_total_snapshot', label: '每日总资产快照', desc: '每个已结束的日子，各币种日终净资产（x-asset-snapshot-amount，含分类构成）' },
  { scope: 'balance_change', label: '账户余额变化', desc: '每次余额修改的变化额与方向（x-balance-change-amount，含账户类别）' },
  { scope: 'cashflow_event', label: '收入和支出事件', desc: '支出 → spendAmount，收入 → x-income-amount；作废的记录以撤回(void)发送' },
];

export interface ExchangeOptions {
  scopes: LifeosScope[];
  /** 包含账户名称、收支事项名称（默认不包含） */
  includeNames: boolean;
  dateFrom: string | null;
  dateTo: string | null;
  /** 用户确认授权的时刻 */
  grantedAt: number;
  /** 本机安装 ID（UUID，小写） */
  deviceId: string;
  /** 本次导出批次 ID（UUID，小写） */
  exportId: string;
  /** 是否为虚构测试数据 */
  synthetic: boolean;
  timezone?: string;
}

/** 修订台账：sourceRecordId -> { contentHash, revision } */
export type RevisionLedger = Record<string, { h: string; r: number }>;

type Attr = string | number | boolean | string[];
export interface FactData {
  metricKey: string;
  value: number;
  unit: 'currency';
  currency?: string;
  assetCode?: string;
  direction?: 'increase' | 'decrease' | 'none';
  note?: string;
  attributes?: Record<string, Attr>;
}
export interface ExchangeRecord {
  sourceApp: typeof LIFEOS_SOURCE;
  sourceDeviceId: string;
  sourceRecordId: string;
  sourceRecordType: string;
  sourceRevision: number;
  sourceUpdatedAt?: string;
  op: 'write' | 'void';
  occurredAt: string;
  tz: string;
  layer: 'fact';
  dimensionHint: 'finance';
  sensitivity: 'sensitive';
  data?: FactData;
  reason?: string;
  contentHash: string;
}
export interface ExchangeFile {
  container: 'plain';
  manifest: {
    format: typeof EXCHANGE_FORMAT;
    protocolVersion: typeof PROTOCOL_VERSION;
    sourceApp: typeof LIFEOS_SOURCE;
    appVersion: string;
    exportId: string;
    exportedAt: string;
    exportDeviceId: string;
    timezone: string;
    synthetic: boolean;
    scoringPolicy: 'facts-never-produce-scores';
    consent: { grantedBy: 'user'; grantedAt: string; transport: 'file'; layers: ['fact']; dateFrom?: string; dateTo?: string };
    counts: { records: number; writes: number; voids: number };
    checksum: { alg: 'SHA-256'; canonicalization: 'RFC8785-JCS'; value: string };
  };
  records: ExchangeRecord[];
}
export interface ExchangeResult {
  file: ExchangeFile;
  fileName: string;
  /** 未能按 v0.1 表达而跳过的数据（不静默丢弃，向用户展示） */
  skipped: { sourceRecordId: string; reason: string }[];
  /** 导出后应保存的修订台账 */
  ledger: RevisionLedger;
}

const HASH_EXCLUDE = new Set(['contentHash', 'sourceRevision', 'sourceUpdatedAt', 'sourceDeviceId', 'ext']);
export function contentHash(r: Record<string, unknown>): string {
  const c: Record<string, unknown> = {};
  for (const k of Object.keys(r)) if (!HASH_EXCLUDE.has(k)) c[k] = r[k];
  return shaJcs(c);
}

const utc = (ms: number) => new Date(ms).toISOString();

let isoSet: Set<string> | null = null;
export function isIso4217(code: string): boolean {
  if (!/^[A-Z]{3}$/.test(code)) return false;
  if (!isoSet) {
    const f = (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf;
    isoSet = new Set(f ? f('currency') : ['CNY', 'USD', 'HKD', 'EUR', 'JPY', 'GBP', 'TWD', 'MOP', 'SGD', 'AUD', 'CAD', 'CHF', 'KRW']);
  }
  return isoSet.has(code);
}

/** 金额 → 协议数值：必须非负。法定货币最多 2 位小数，资产代码最多 8 位（X12）。 */
function toProtocolAmount(dec: string, maxDp: number): { value: number; cents?: number } | { error: string } {
  const n = normalizeDecimal(dec);
  if (n === null) return { error: '金额格式不正确' };
  if (n.startsWith('-')) return { error: '金额为负（协议禁止负数）' };
  const frac = n.split('.')[1] ?? '';
  if (frac.length > maxDp) return { error: `金额 ${n} 超过 ${maxDp} 位小数（协议 X12），未导出` };
  const value = Number(n);
  const f = 10 ** maxDp;
  if (Math.round(value * f) / f !== value) return { error: `金额 ${n} 无法用协议规定的浮点数精确表达，未导出` };
  return maxDp === 2 ? { value, cents: Number(toScaled(n) / 1000000n) } : { value };
}

function unitFields(code: string): { currency: string } | { assetCode: string } {
  return isIso4217(code) ? { currency: code } : { assetCode: code };
}

function catAssetsAttr(t: CurrencyTotal, catName: (id: string) => string): string[] {
  return t.byCategory
    .filter((c) => c.assets > 0n)
    .slice(0, 20)
    .map((c) => `${catName(c.categoryId)}=${fromScaled(c.assets)}`.slice(0, 100));
}

export function exchangeFileName(f: ExchangeFile): string {
  return `lifeos-exchange_${f.manifest.sourceApp}_${f.manifest.exportedAt.slice(0, 10)}_${f.manifest.exportId.slice(0, 8)}.json`;
}

export function buildExchange(data: AllData, opts: ExchangeOptions, ledgerIn: RevisionLedger = {}, now = Date.now()): ExchangeResult {
  if (!opts.scopes.length) throw new Error('未授权任何数据类别，无法导出');
  if (!opts.grantedAt) throw new Error('缺少用户授权时间');
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  if (!uuid.test(opts.deviceId) || !uuid.test(opts.exportId)) throw new Error('设备 ID / 导出 ID 必须是小写 UUID');
  const tz = opts.timezone ?? (Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai');
  const inRange = (day: string) => (!opts.dateFrom || day >= opts.dateFrom) && (!opts.dateTo || day <= opts.dateTo);
  const catName = (id: string) => data.categories.find((c) => c.id === id)?.name ?? '未知分类';
  const accById = new Map(data.accounts.map((a) => [a.id, a]));
  const ix = buildIndex(data.accounts, data.balanceRecords, data.accountEvents);
  const has = (s: LifeosScope) => opts.scopes.includes(s);
  const skipped: ExchangeResult['skipped'] = [];
  const ledger: RevisionLedger = { ...ledgerIn };
  const records: ExchangeRecord[] = [];

  const push = (r: Omit<ExchangeRecord, 'contentHash' | 'sourceRevision' | 'sourceDeviceId' | 'sourceApp' | 'tz' | 'layer' | 'dimensionHint' | 'sensitivity'>) => {
    const base = { sourceApp: LIFEOS_SOURCE, sourceDeviceId: opts.deviceId, tz, layer: 'fact' as const, dimensionHint: 'finance' as const, sensitivity: 'sensitive' as const, ...r };
    const h = contentHash(base as unknown as Record<string, unknown>);
    const prev = ledger[r.sourceRecordId];
    const rev = !prev ? 1 : prev.h === h ? prev.r : prev.r + 1;
    ledger[r.sourceRecordId] = { h, r: rev };
    records.push({ ...base, sourceRevision: rev, contentHash: h });
  };

  if (has('daily_total_snapshot')) {
    const first = firstRecordDay(data.balanceRecords);
    const yesterday = dayKey(startOfDay(dayKey(now)) - 1); // 昨天：只导出已结束的日子
    if (first) {
      const from = opts.dateFrom && opts.dateFrom > first ? opts.dateFrom : first;
      const to = opts.dateTo && opts.dateTo < yesterday ? opts.dateTo : yesterday;
      if (from <= to) {
        for (const s of dailySnapshots(ix, from, to)) {
          for (const t of s.totals) {
            const id = `snapshot-${s.day}-${t.currency}`;
            const amt = toProtocolAmount(fromScaled(t.total), isIso4217(t.currency) ? 2 : 8);
            if ('error' in amt) {
              skipped.push({ sourceRecordId: id, reason: t.total < 0n ? '当日净资产为负，x-asset-snapshot-amount 不允许负数也没有 direction，未导出' : amt.error });
              continue;
            }
            const attributes: Record<string, Attr> = { accountCount: t.accountCount, assetsAmount: fromScaled(t.assets), liabilitiesAmount: fromScaled(-t.liabilities) };
            if (isIso4217(t.currency) && amt.cents !== undefined) attributes.amountCents = amt.cents;
            const cats = catAssetsAttr(t, catName);
            if (cats.length) attributes.categoryAssets = cats;
            push({
              sourceRecordId: id,
              sourceRecordType: 'dailySnapshot',
              op: 'write',
              occurredAt: utc(endOfDay(s.day) - 59_999), // 当地 23:59:00
              sourceUpdatedAt: utc(now),
              data: { metricKey: 'x-asset-snapshot-amount', value: amt.value, unit: 'currency', ...unitFields(t.currency), attributes },
            });
          }
        }
      }
    }
  }

  if (has('balance_change')) {
    for (const [accountId, recs] of ix.recordsByAccount) {
      const a = accById.get(accountId);
      let prev = '0';
      for (const r of sortRecords(recs)) {
        const delta = subDecimals(r.balance, prev);
        prev = r.balance;
        const day = dayKey(r.recordedAt);
        if (!inRange(day)) continue;
        const zero = delta === '0';
        const neg = delta.startsWith('-');
        const maxDp = isIso4217(r.currency) ? 2 : 8;
        const amt = zero ? { value: 0, cents: 0 } : toProtocolAmount(neg ? delta.slice(1) : delta, maxDp);
        if ('error' in amt) {
          skipped.push({ sourceRecordId: r.id, reason: amt.error });
          continue;
        }
        const cat = a ? catAtTime(data, a.id, r.recordedAt) ?? a.categoryId : '';
        const attributes: Record<string, Attr> = { accountCategory: catName(cat), changeKind: r.kind, accountRef: accountId };
        if (isIso4217(r.currency) && amt.cents !== undefined) attributes.amountCents = amt.cents;
        if (opts.includeNames && a) attributes.accountName = a.name.slice(0, 200);
        push({
          sourceRecordId: r.id,
          sourceRecordType: 'balanceChange',
          op: 'write',
          occurredAt: utc(r.recordedAt),
          sourceUpdatedAt: utc(r.createdAt),
          data: { metricKey: 'x-balance-change-amount', value: amt.value, unit: 'currency', ...unitFields(r.currency), direction: zero ? 'none' : neg ? 'decrease' : 'increase', attributes },
        });
      }
    }
  }

  if (has('cashflow_event')) {
    for (const c of [...data.cashflows].sort((x, y) => x.occurredAt - y.occurredAt || x.id.localeCompare(y.id))) {
      if (!inRange(dayKey(c.occurredAt))) continue;
      const type = c.direction === 'expense' ? 'expense' : 'income';
      if (c.voidedAt) {
        // 只有之前导出过（台账里有）才需要发送撤回墓碑
        if (ledger[c.id]) push({ sourceRecordId: c.id, sourceRecordType: type, op: 'void', occurredAt: utc(c.occurredAt), reason: '用户在钱在哪中作废了这条记录', sourceUpdatedAt: utc(c.updatedAt) });
        continue;
      }
      const amt = toProtocolAmount(c.amount, type === 'expense' || isIso4217(c.currency) ? 2 : 8);
      if ('error' in amt) {
        skipped.push({ sourceRecordId: c.id, reason: amt.error });
        continue;
      }
      if (type === 'expense' && !isIso4217(c.currency)) {
        skipped.push({ sourceRecordId: c.id, reason: `支出币种 ${c.currency} 不是 ISO 4217 法定货币，spendAmount 不接受，未导出` });
        continue;
      }
      if (type === 'expense' && amt.value > 10_000_000) {
        skipped.push({ sourceRecordId: c.id, reason: '单笔支出超过 10,000,000（spendAmount 上限），未导出' });
        continue;
      }
      const attributes: Record<string, Attr> = {};
      if (isIso4217(c.currency) && amt.cents !== undefined) attributes.amountCents = amt.cents;
      const acc = c.accountId ? accById.get(c.accountId) : undefined;
      if (acc) attributes.accountCategory = catName(acc.categoryId);
      if (opts.includeNames && acc) attributes.accountName = acc.name.slice(0, 200);
      push({
        sourceRecordId: c.id,
        sourceRecordType: type,
        op: 'write',
        occurredAt: utc(c.occurredAt),
        sourceUpdatedAt: utc(c.updatedAt),
        data: {
          metricKey: type === 'expense' ? 'spendAmount' : 'x-income-amount',
          value: amt.value,
          unit: 'currency',
          ...(type === 'expense' ? { currency: c.currency } : unitFields(c.currency)),
          ...(opts.includeNames && c.title ? { note: c.title.slice(0, 200) } : {}),
          ...(Object.keys(attributes).length ? { attributes } : {}),
        },
      });
    }
  }

  // 去掉 undefined 字段，保证 JSON 与哈希一致
  const clean = JSON.parse(JSON.stringify(records)) as ExchangeRecord[];
  const consent: ExchangeFile['manifest']['consent'] = { grantedBy: 'user', grantedAt: utc(opts.grantedAt), transport: 'file', layers: ['fact'] };
  if (opts.dateFrom) consent.dateFrom = opts.dateFrom;
  if (opts.dateTo) consent.dateTo = opts.dateTo;
  const file: ExchangeFile = {
    container: 'plain',
    manifest: {
      format: EXCHANGE_FORMAT,
      protocolVersion: PROTOCOL_VERSION,
      sourceApp: LIFEOS_SOURCE,
      appVersion: APP_VERSION,
      exportId: opts.exportId,
      exportedAt: utc(now),
      exportDeviceId: opts.deviceId,
      timezone: tz,
      synthetic: opts.synthetic,
      scoringPolicy: 'facts-never-produce-scores',
      consent,
      counts: { records: clean.length, writes: clean.filter((r) => r.op === 'write').length, voids: clean.filter((r) => r.op === 'void').length },
      checksum: { alg: 'SHA-256', canonicalization: 'RFC8785-JCS', value: shaJcs(clean) },
    },
    records: clean,
  };
  return { file, fileName: exchangeFileName(file), skipped, ledger };
}

function catAtTime(data: AllData, accountId: string, t: number): string | null {
  let cat: string | null = null;
  let first: string | null = null;
  for (const e of [...data.accountEvents].filter((x) => x.accountId === accountId).sort((a, b) => a.at - b.at)) {
    if ((e.type === 'create' || e.type === 'category_change') && e.to) {
      if (first === null) first = e.to;
      if (e.at <= t) cat = e.to;
    }
  }
  return cat ?? first;
}

/** 接收方去重参考实现（与协议第 6 节一致）：按 (sourceApp, sourceRecordId) 去重 */
export function simulateImport(ledger: Map<string, ExchangeRecord>, file: ExchangeFile): { added: number; revised: number; skipped: number; stale: number; voided: number } {
  const res = { added: 0, revised: 0, skipped: 0, stale: 0, voided: 0 };
  for (const r of file.records) {
    const key = `${r.sourceApp}|${r.sourceRecordId}`;
    const ex = ledger.get(key);
    if (!ex) res.added++;
    else if (ex.contentHash === r.contentHash) {
      res.skipped++;
      continue;
    } else if (r.sourceRevision < ex.sourceRevision) {
      res.stale++;
      continue;
    } else if (r.op === 'void') res.voided++;
    else res.revised++;
    ledger.set(key, r);
  }
  return res;
}
