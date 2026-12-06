/**
 * 多交易所只读同步 · 平台无关引擎（见 exchanges/types.ts 的架构说明）。
 *
 * 本文件只依赖 ExchangeAdapter 接口，不认识任何一家交易所的接口细节：
 * - 凭证按平台分键存本机 settings：`exchange.credentials.<平台id>`（导出备份按前缀剔除）；
 * - 落账只认 Account.syncSource === 适配器 id 的账户为同步所有，同名手动账户绝不接管；
 * - 持仓只缓存最近一次快照 `exchange.positionsCache.<平台id>`，永不落账；
 * - 同步状态 `exchange.syncState.<平台id>`；适配器拉全快照成功后才写库，失败只记错误。
 */
import { db as defaultDb, type MoneyDB } from '../../db';
import { compareDecimal } from '../decimal';
import { createAccount, getSetting, recordBalance, setSetting } from '../repo';
import { ExchangeSyncError, type ExchangeAdapter, type ExchangeBalance, type ExchangePosition } from './types';

export const EXCHANGE_CREDENTIALS_PREFIX = 'exchange.credentials.';
export const EXCHANGE_POSITIONS_PREFIX = 'exchange.positionsCache.';
export const EXCHANGE_SYNC_STATE_PREFIX = 'exchange.syncState.';
export const exchangeCredentialsKey = (platformId: string): string => `${EXCHANGE_CREDENTIALS_PREFIX}${platformId}`;
export const exchangePositionsKey = (platformId: string): string => `${EXCHANGE_POSITIONS_PREFIX}${platformId}`;
export const exchangeSyncStateKey = (platformId: string): string => `${EXCHANGE_SYNC_STATE_PREFIX}${platformId}`;

/** App 打开时自动同步的节流：距上次尝试超过 60 秒才再同步 */
export const EXCHANGE_AUTO_SYNC_INTERVAL_MS = 60_000;

// ---------- 凭证（按平台分键） ----------

export interface StoredExchangeCredentials {
  /** 字段键 → 值（键集合 = 适配器 credentialFields 的 key） */
  values: Record<string, string>;
  createdAt: number;
}

/** 防御性解析：适配器声明的每个字段都必须是非空字符串，否则视为未配置（绝不让脏值进请求头） */
export function parseStoredCredentials(v: unknown, adapter: ExchangeAdapter): StoredExchangeCredentials | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  const raw = (o.values && typeof o.values === 'object' ? o.values : {}) as Record<string, unknown>;
  const values: Record<string, string> = {};
  for (const f of adapter.credentialFields) {
    const val = raw[f.key];
    if (typeof val !== 'string' || !val) return null;
    values[f.key] = val;
  }
  return { values, createdAt: typeof o.createdAt === 'number' && Number.isFinite(o.createdAt) ? o.createdAt : 0 };
}

export async function getStoredCredentials(adapter: ExchangeAdapter, d: MoneyDB = defaultDb): Promise<StoredExchangeCredentials | null> {
  return parseStoredCredentials(await getSetting(exchangeCredentialsKey(adapter.id), null, d), adapter);
}

export async function saveExchangeCredentials(adapter: ExchangeAdapter, values: Record<string, string>, d: MoneyDB = defaultDb, now = Date.now()): Promise<StoredExchangeCredentials> {
  const clean: Record<string, string> = {};
  for (const f of adapter.credentialFields) {
    const val = (values[f.key] ?? '').trim();
    if (!val) throw new Error(`${f.label} 还没有填写`);
    clean[f.key] = val;
  }
  const stored: StoredExchangeCredentials = { values: clean, createdAt: now };
  await setSetting(exchangeCredentialsKey(adapter.id), stored, d, now);
  return stored;
}

/** 删除某平台凭证：连同其持仓缓存与同步状态一并清掉，不留残影（已同步的账户与历史保留） */
export async function deleteExchangeCredentials(adapter: ExchangeAdapter, d: MoneyDB = defaultDb): Promise<void> {
  await d.settings.bulkDelete([exchangeCredentialsKey(adapter.id), exchangePositionsKey(adapter.id), exchangeSyncStateKey(adapter.id)]);
}

// ---------- 持仓缓存与同步状态 ----------

export interface ExchangePositionsCache {
  /** 同步成功时间（ms） */
  at: number;
  positions: ExchangePosition[];
}

export function parseExchangePositionsCache(v: unknown): ExchangePositionsCache | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  if (typeof o.at !== 'number' || !Number.isFinite(o.at) || !Array.isArray(o.positions)) return null;
  return { at: o.at, positions: o.positions as ExchangePosition[] };
}

export interface ExchangeSyncState {
  lastAttemptAt: number;
  /** 最近一次成功同步时间，0 = 从未成功 */
  lastOkAt: number;
  /** 最近一次失败的人话原因（成功后清空） */
  lastError: string | null;
  createdAccounts: number;
  updatedAccounts: number;
  positionCount: number;
  /** 因同名手动账户存在而跳过的账户名 */
  conflicts: string[];
}

export function parseExchangeSyncState(v: unknown): ExchangeSyncState | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  const num = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? x : 0);
  return {
    lastAttemptAt: num(o.lastAttemptAt),
    lastOkAt: num(o.lastOkAt),
    lastError: typeof o.lastError === 'string' && o.lastError ? o.lastError : null,
    createdAccounts: num(o.createdAccounts),
    updatedAccounts: num(o.updatedAccounts),
    positionCount: num(o.positionCount),
    conflicts: Array.isArray(o.conflicts) ? (o.conflicts as unknown[]).filter((x): x is string => typeof x === 'string') : [],
  };
}

/** App 打开时是否该自动同步：从未同步过，或距上次尝试已超过节流间隔 */
export function shouldAutoSyncExchange(state: ExchangeSyncState | null, now = Date.now()): boolean {
  if (!state) return true;
  return now - Math.max(state.lastAttemptAt, state.lastOkAt) > EXCHANGE_AUTO_SYNC_INTERVAL_MS;
}

// ---------- 余额落账 ----------

/** 同步账户的拼名（沿用既有规则：交易所 · 平台 · 子账户 · 币种） */
export function exchangeAccountName(platformId: string, sub: string, ccy: string): string {
  return ['交易所', platformId, sub, ccy].join(' · ');
}

/** 从同步账户反推 (子账户|币种) 键：币种以账户 currency 字段为准，子账户取拼名第三段并校验平台段 */
export function exchangeAccountKey(account: { name: string; currency: string }, platformId: string): string | null {
  const parts = account.name.split(' · ').map((s) => s.trim());
  if (parts.length < 4 || parts[0] !== '交易所' || parts[1] !== platformId || !parts[2]) return null;
  return `${parts[2]}|${account.currency.toUpperCase()}`;
}

export interface ExchangeApplyResult {
  created: number;
  /** 余额发生变化（含归零）的账户数 */
  updated: number;
  zeroed: number;
  /** 同名手动账户挡路、被跳过的账户名 */
  conflicts: string[];
}

/**
 * 把一个平台的一次快照余额落到账户上（纯写库逻辑，网络无关，便于测试）：
 * - 只认 syncSource === 适配器 id 的账户为同步所有；同名手动账户绝不接管，跳过并记入 conflicts；
 * - 余额没变的账户不产生新记录；该平台不再返回的币种，其同步账户余额归零（不删账户）；
 * - 已被用户归档的同步账户不碰（不复活、不归零）。归零/更新的记录备注「{平台} 同步」。
 */
export async function applyExchangeBalances(d: MoneyDB, adapter: ExchangeAdapter, balances: ExchangeBalance[], now = Date.now()): Promise<ExchangeApplyResult> {
  const note = `${adapter.id} 同步`;
  const accounts = await d.accounts.toArray();
  const owned = accounts.filter((a) => a.syncSource === adapter.id);
  const ownedByKey = new Map<string, (typeof owned)[number]>();
  for (const a of owned) {
    const k = exchangeAccountKey(a, adapter.id);
    if (k && !ownedByKey.has(k)) ownedByKey.set(k, a);
  }
  const targets = new Map<string, { sub: string; ccy: string; balance: string }>();
  for (const b of balances) targets.set(`${b.sub}|${b.ccy}`, { sub: b.sub, ccy: b.ccy, balance: b.balance });

  let created = 0;
  let updated = 0;
  let zeroed = 0;
  const conflicts: string[] = [];

  for (const tgt of targets.values()) {
    const key = `${tgt.sub}|${tgt.ccy}`;
    const own = ownedByKey.get(key);
    if (own) {
      if (own.archivedAt !== null) continue;
      if (compareDecimal(own.balance, tgt.balance) !== 0) {
        await recordBalance(own.id, { balance: tgt.balance, note }, d, now);
        updated++;
        if (tgt.balance === '0') zeroed++;
      }
      continue;
    }
    if (compareDecimal(tgt.balance, '0') === 0) continue; // 零余额不新建账户
    const name = exchangeAccountName(adapter.id, tgt.sub, tgt.ccy);
    if (accounts.some((a) => a.name === name && a.syncSource !== adapter.id)) {
      conflicts.push(name); // 手动账户占着同名：跳过，不接管
      continue;
    }
    const acc = await createAccount({ name, categoryId: 'exchange', currency: tgt.ccy, balance: tgt.balance, platform: adapter.id, syncSource: adapter.id }, d, now);
    accounts.push(acc);
    ownedByKey.set(key, acc);
    created++;
  }

  // 该平台已不再返回的币种：同步账户余额归零（账户保留，日后该币种回来会再同步）
  for (const a of owned) {
    const k = exchangeAccountKey(a, adapter.id);
    if (!k || targets.has(k) || a.archivedAt !== null) continue;
    if (compareDecimal(a.balance, '0') !== 0) {
      await recordBalance(a.id, { balance: '0', note }, d, now);
      updated++;
      zeroed++;
    }
  }
  return { created, updated, zeroed, conflicts };
}

// ---------- 同步编排 ----------

export type ExchangeSyncResult = ({ ok: true } & ExchangeApplyResult & { positions: number }) | { ok: false; error: string };

/**
 * 完整同步一个平台：读凭证 → 适配器拉快照 → 落账 → 缓存持仓 → 记状态。
 * 失败时只更新该平台同步状态里的错误信息，账户与持仓缓存一概不动。
 */
export async function syncExchange(adapter: ExchangeAdapter, d: MoneyDB = defaultDb, fetchFn: typeof fetch = fetch, now = Date.now()): Promise<ExchangeSyncResult> {
  const creds = await getStoredCredentials(adapter, d);
  if (!creds) return { ok: false, error: `还没有填写 ${adapter.displayName} 的凭证` };
  const prev = parseExchangeSyncState(await getSetting(exchangeSyncStateKey(adapter.id), null, d));
  try {
    const snap = await adapter.fetchSnapshot(creds.values, fetchFn, now);
    const applied = await applyExchangeBalances(d, adapter, snap.balances, now);
    const cache: ExchangePositionsCache = { at: now, positions: snap.positions };
    await setSetting(exchangePositionsKey(adapter.id), cache, d, now);
    const state: ExchangeSyncState = {
      lastAttemptAt: now,
      lastOkAt: now,
      lastError: null,
      createdAccounts: applied.created,
      updatedAccounts: applied.updated,
      positionCount: snap.positions.length,
      conflicts: applied.conflicts,
    };
    await setSetting(exchangeSyncStateKey(adapter.id), state, d, now);
    return { ok: true, ...applied, positions: snap.positions.length };
  } catch (e) {
    const message = e instanceof ExchangeSyncError ? e.message : `同步失败，请稍后重试；已有数据未改动`;
    const state: ExchangeSyncState = {
      lastAttemptAt: now,
      lastOkAt: prev?.lastOkAt ?? 0,
      lastError: message,
      createdAccounts: prev?.createdAccounts ?? 0,
      updatedAccounts: prev?.updatedAccounts ?? 0,
      positionCount: prev?.positionCount ?? 0,
      conflicts: prev?.conflicts ?? [],
    };
    await setSetting(exchangeSyncStateKey(adapter.id), state, d, now).catch(() => undefined);
    return { ok: false, error: message };
  }
}
