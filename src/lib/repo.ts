/** 数据操作层：所有写操作都在事务中完成，并记录不可变的历史。 */
import { db as defaultDb, DELETED_BUILTINS_KEY, getDeletedBuiltinCategoryIds, type Account, type AccountEvent, type BalanceRecord, type Cashflow, type Category, type FxRate, type MoneyDB } from '../db';
import { normalizeDecimal } from './decimal';
import { deriveCurrent, rechainRecords, sortRecords } from './calc';
import { newId } from './id';

export class ValidationError extends Error {}

export const COMMON_CURRENCIES = ['CNY', 'USD', 'HKD', 'EUR', 'JPY', 'GBP', 'USDT', 'BTC', 'ETH'];

export function normalizeCurrency(c: string): string {
  const s = (c ?? '').trim().toUpperCase();
  if (!/^[A-Z0-9]{2,10}$/.test(s)) throw new ValidationError('币种代码需为 2–10 位字母或数字，例如 CNY、USD、USDT');
  return s;
}

function requireDecimal(v: string, label = '金额'): string {
  const n = normalizeDecimal(String(v ?? ''));
  if (n === null) throw new ValidationError(`${label}格式不正确（最多 8 位小数）`);
  return n;
}

function requireName(v: string, label = '名称', max = 40): string {
  const s = (v ?? '').trim();
  if (!s) throw new ValidationError(`${label}不能为空`);
  if (s.length > max) throw new ValidationError(`${label}最多 ${max} 个字`);
  return s;
}

async function requireCategory(d: MoneyDB, id: string): Promise<Category> {
  const c = await d.categories.get(id);
  if (!c) throw new ValidationError('分类不存在');
  return c;
}

export interface NewAccountInput {
  name: string;
  categoryId: string;
  currency: string;
  balance: string;
  note?: string;
  /** 初始余额的生效时间，默认现在 */
  recordedAt?: number;
  /** 所属平台（v0.8.3，交易所向导选中平台时写入）；空/缺省 = 不标注 */
  platform?: string;
  /** 同步来源（v0.10.0，取值 = 适配器 id，如 'OKX'）：由交易所同步建户时写入，标记该账户归同步托管 */
  syncSource?: string;
}

export async function createAccount(input: NewAccountInput, d: MoneyDB = defaultDb, now = Date.now()): Promise<Account> {
  const name = requireName(input.name, '账户名称');
  const currency = normalizeCurrency(input.currency);
  const balance = requireDecimal(input.balance, '余额');
  const recordedAt = input.recordedAt ?? now;
  const platform = (input.platform ?? '').trim();
  return d.transaction('rw', [d.accounts, d.balanceRecords, d.accountEvents, d.categories], async () => {
    await requireCategory(d, input.categoryId);
    const account: Account = {
      id: newId(),
      name,
      categoryId: input.categoryId,
      currency,
      balance,
      balanceUpdatedAt: recordedAt,
      note: (input.note ?? '').trim(),
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      // 平台标注只在非空时落字段（缺省即未标注，备份/导出形状与旧版一致）
      ...(platform ? { platform } : {}),
      // 同步来源同理：只有同步建的账户才落字段
      ...(input.syncSource ? { syncSource: input.syncSource } : {}),
    };
    await d.accounts.add(account);
    await d.balanceRecords.add({
      id: newId(),
      accountId: account.id,
      currency,
      balance,
      previousBalance: '0',
      delta: balance,
      kind: 'initial',
      recordedAt,
      createdAt: now,
      note: '初始余额',
    });
    await d.accountEvents.add({ id: newId(), accountId: account.id, type: 'create', from: null, to: input.categoryId, at: Math.min(now, recordedAt) });
    return account;
  });
}

export interface AccountPatch {
  name?: string;
  categoryId?: string;
  note?: string;
  /** 所属平台（v0.8.3）：传空字符串 = 清除标注；不产生账户事件（标注是归类信息，不是账户史实） */
  platform?: string;
}

/** 编辑账户基本信息（名称/分类/备注）。币种创建后不可改，避免历史金额单位混乱。 */
export async function updateAccount(id: string, patch: AccountPatch, d: MoneyDB = defaultDb, now = Date.now()): Promise<Account> {
  return d.transaction('rw', [d.accounts, d.accountEvents, d.categories], async () => {
    const a = await d.accounts.get(id);
    if (!a) throw new ValidationError('账户不存在');
    const next: Account = { ...a };
    const events: AccountEvent[] = [];
    let metaChanged = false;
    if (patch.name !== undefined) {
      const name = requireName(patch.name, '账户名称');
      if (name !== a.name) {
        events.push({ id: newId(), accountId: id, type: 'rename', from: a.name, to: name, at: now });
        next.name = name;
      }
    }
    if (patch.categoryId !== undefined && patch.categoryId !== a.categoryId) {
      await requireCategory(d, patch.categoryId);
      events.push({ id: newId(), accountId: id, type: 'category_change', from: a.categoryId, to: patch.categoryId, at: now });
      next.categoryId = patch.categoryId;
    }
    if (patch.note !== undefined) {
      const note = patch.note.trim();
      if (note !== a.note) {
        events.push({ id: newId(), accountId: id, type: 'note_change', from: a.note, to: note, at: now });
        next.note = note;
      }
    }
    if (patch.platform !== undefined) {
      const p = patch.platform.trim();
      if (p !== (a.platform ?? '')) {
        metaChanged = true;
        if (p) next.platform = p;
        else delete next.platform;
      }
    }
    if (events.length || metaChanged) {
      next.updatedAt = now;
      if (events.length) await d.accountEvents.bulkAdd(events);
      await d.accounts.put(next);
    }
    return next;
  });
}

export interface BalanceInput {
  balance: string;
  recordedAt?: number;
  note?: string;
}

/** 修改余额：追加一条不可变记录，再由全部记录派生当前余额。 */
export async function recordBalance(accountId: string, input: BalanceInput, d: MoneyDB = defaultDb, now = Date.now()): Promise<BalanceRecord> {
  const balance = requireDecimal(input.balance, '余额');
  const recordedAt = input.recordedAt ?? now;
  if (recordedAt > now + 60_000) throw new ValidationError('生效时间不能晚于现在');
  return d.transaction('rw', [d.accounts, d.balanceRecords], async () => {
    const a = await d.accounts.get(accountId);
    if (!a) throw new ValidationError('账户不存在');
    if (a.archivedAt !== null) throw new ValidationError('账户已删除（归档），请先恢复');
    const existing = sortRecords(await d.balanceRecords.where('accountId').equals(accountId).toArray());
    const draft: BalanceRecord = {
      id: newId(),
      accountId,
      currency: a.currency,
      balance,
      previousBalance: '0', // 占位，下方 rechain 按相邻关系算出真值
      delta: balance,
      kind: 'update',
      recordedAt,
      createdAt: now,
      note: (input.note ?? '').trim(),
    };
    // v0.8.1（Bug-1）：先把新记录并入全链按相邻关系重算 previousBalance/delta，再落库——
    // 补录过去时间时，后继记录的派生字段随之修正，不再出现增减列对不上。
    // previousBalance/delta 是派生字段（由 balance 序列唯一决定），重算不动 balance/时间/备注，记录事实不被篡改。
    const rechained = rechainRecords([...existing, draft]);
    const rec = rechained.find((r) => r.id === draft.id)!;
    await d.balanceRecords.add(rec);
    const existingById = new Map(existing.map((e) => [e.id, e]));
    for (const r of rechained) {
      if (r.id === rec.id) continue;
      const before = existingById.get(r.id);
      if (before && (before.previousBalance !== r.previousBalance || before.delta !== r.delta)) await d.balanceRecords.put(r);
    }
    const cur = deriveCurrent(rechained)!;
    await d.accounts.put({ ...a, ...cur, updatedAt: now });
    return rec;
  });
}

/** 删除账户 = 归档。账户与全部余额历史保留，可恢复；归档后不计入当前总资产。 */
export async function archiveAccount(id: string, d: MoneyDB = defaultDb, now = Date.now()): Promise<void> {
  await d.transaction('rw', [d.accounts, d.accountEvents], async () => {
    const a = await d.accounts.get(id);
    if (!a) throw new ValidationError('账户不存在');
    if (a.archivedAt !== null) return;
    await d.accounts.put({ ...a, archivedAt: now, updatedAt: now });
    await d.accountEvents.add({ id: newId(), accountId: id, type: 'archive', from: null, to: null, at: now });
  });
}

export async function restoreAccount(id: string, d: MoneyDB = defaultDb, now = Date.now()): Promise<void> {
  await d.transaction('rw', [d.accounts, d.accountEvents], async () => {
    const a = await d.accounts.get(id);
    if (!a) throw new ValidationError('账户不存在');
    if (a.archivedAt === null) return;
    await d.accounts.put({ ...a, archivedAt: null, updatedAt: now });
    await d.accountEvents.add({ id: newId(), accountId: id, type: 'restore', from: null, to: null, at: now });
  });
}

/**
 * 根据余额历史重算所有账户的派生字段的核心逻辑（不自带事务）：
 * 调用方若已在事务中（如备份导入），直接调用本函数可让重算与其它写入同事务成败（v0.8.1，Bug-2 修复）。
 * 顺带把每个账户的记录链 previousBalance/delta 理顺（v0.8.1，Bug-1 存量理顺，纯派生回写）。
 */
export async function recomputeAllAccountsWithin(d: MoneyDB = defaultDb): Promise<void> {
  const accounts = await d.accounts.toArray();
  for (const a of accounts) {
    const records = await d.balanceRecords.where('accountId').equals(a.id).toArray();
    const rechained = rechainRecords(records);
    const byId = new Map(records.map((r) => [r.id, r]));
    for (const r of rechained) {
      const before = byId.get(r.id);
      if (before && (before.previousBalance !== r.previousBalance || before.delta !== r.delta)) await d.balanceRecords.put(r);
    }
    const cur = deriveCurrent(rechained);
    if (cur && (cur.balance !== a.balance || cur.balanceUpdatedAt !== a.balanceUpdatedAt)) await d.accounts.put({ ...a, ...cur });
  }
}

/** 根据余额历史重算所有账户的派生字段（导入后调用） */
export async function recomputeAllAccounts(d: MoneyDB = defaultDb): Promise<void> {
  await d.transaction('rw', [d.accounts, d.balanceRecords], async () => {
    await recomputeAllAccountsWithin(d);
  });
}

// ---------- 分类 ----------
export async function addCategory(name: string, d: MoneyDB = defaultDb, now = Date.now()): Promise<Category> {
  const n = requireName(name, '分类名称', 20);
  const all = await d.categories.toArray();
  if (all.some((c) => c.name === n)) throw new ValidationError('分类已存在');
  const c: Category = { id: newId(), name: n, builtin: false, order: Math.max(0, ...all.map((x) => x.order)) + 1, createdAt: now, updatedAt: now };
  await d.categories.add(c);
  return c;
}

export async function renameCategory(id: string, name: string, d: MoneyDB = defaultDb, now = Date.now()): Promise<void> {
  const n = requireName(name, '分类名称', 20);
  const c = await requireCategory(d, id);
  const all = await d.categories.toArray();
  if (all.some((x) => x.name === n && x.id !== id)) throw new ValidationError('分类已存在');
  await d.categories.put({ ...c, name: n, updatedAt: now });
}

/**
 * 删除分类（v0.5.0 起改为「先转移后删除」，内置与自定义一视同仁）：
 * 一个事务内把所有引用该分类的账户（含已归档）改归「其他」，并逐个写入 category_change 事件
 * （from=旧分类，to=其他），再删除分类行。删除内置分类时记墓碑，防止 ensure 逻辑将其复活。
 * 「其他」分类本身禁止删除。注意：历史快照/构成按当前分类归属计算，删除后历史页的分类构成会随之变化。
 * 返回被转移的账户数。
 */
export async function deleteCategory(id: string, d: MoneyDB = defaultDb, now = Date.now()): Promise<{ moved: number }> {
  if (id === 'other') throw new ValidationError('「其他」分类不能删除');
  return d.transaction('rw', [d.categories, d.accounts, d.accountEvents, d.settings], async () => {
    const c = await requireCategory(d, id);
    if (!(await d.categories.get('other'))) throw new ValidationError('「其他」分类不存在，无法转移账户');
    const affected = await d.accounts.where('categoryId').equals(id).toArray();
    for (const a of affected) {
      await d.accounts.put({ ...a, categoryId: 'other', updatedAt: now });
      await d.accountEvents.add({ id: newId(), accountId: a.id, type: 'category_change', from: id, to: 'other', at: now });
    }
    await d.categories.delete(id);
    if (c.builtin) {
      const gone = await getDeletedBuiltinCategoryIds(d);
      if (!gone.includes(id)) await d.settings.put({ key: DELETED_BUILTINS_KEY, value: [...gone, id], updatedAt: now });
    }
    return { moved: affected.length };
  });
}

// ---------- 汇率 ----------
export async function setFxRate(input: { currency: string; quote: string; rate: string; rateAt: number; source?: string }, d: MoneyDB = defaultDb, now = Date.now()): Promise<FxRate> {
  const currency = normalizeCurrency(input.currency);
  const quote = normalizeCurrency(input.quote);
  if (currency === quote) throw new ValidationError('两个币种不能相同');
  const rate = requireDecimal(input.rate, '汇率');
  if (!(Number(rate) > 0)) throw new ValidationError('汇率必须大于 0');
  if (!Number.isFinite(input.rateAt)) throw new ValidationError('必须填写换算时间');
  const r: FxRate = { id: newId(), currency, quote, rate, rateAt: input.rateAt, source: (input.source ?? '用户手动输入').trim(), createdAt: now, updatedAt: now };
  await d.fxRates.add(r);
  return r;
}

export async function deleteFxRate(id: string, d: MoneyDB = defaultDb): Promise<void> {
  await d.fxRates.delete(id);
}

// ---------- 收支 ----------
export async function addCashflow(
  input: { direction: 'income' | 'expense'; amount: string; currency: string; title: string; occurredAt?: number; accountId?: string | null; note?: string },
  d: MoneyDB = defaultDb,
  now = Date.now(),
): Promise<Cashflow> {
  const amount = requireDecimal(input.amount, '金额');
  if (amount.startsWith('-') || amount === '0') throw new ValidationError('金额需为正数');
  if (input.direction !== 'income' && input.direction !== 'expense') throw new ValidationError('类型不正确');
  const c: Cashflow = {
    id: newId(),
    direction: input.direction,
    amount,
    currency: normalizeCurrency(input.currency),
    title: requireName(input.title, '事项', 40),
    accountId: input.accountId ?? null,
    note: (input.note ?? '').trim(),
    occurredAt: input.occurredAt ?? now,
    createdAt: now,
    updatedAt: now,
    voidedAt: null,
  };
  await d.cashflows.add(c);
  return c;
}

/** 作废收支记录（保留记录，标记作废） */
export async function voidCashflow(id: string, d: MoneyDB = defaultDb, now = Date.now()): Promise<void> {
  const c = await d.cashflows.get(id);
  if (!c) throw new ValidationError('记录不存在');
  await d.cashflows.put({ ...c, voidedAt: now, updatedAt: now });
}

// ---------- 设置 ----------
export async function getSetting<T>(key: string, fallback: T, d: MoneyDB = defaultDb): Promise<T> {
  const s = await d.settings.get(key);
  return s ? (s.value as T) : fallback;
}

export async function setSetting(key: string, value: unknown, d: MoneyDB = defaultDb, now = Date.now()): Promise<void> {
  await d.settings.put({ key, value, updatedAt: now });
}
