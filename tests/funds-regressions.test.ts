import { describe, expect, it, vi } from 'vitest';
import type { FundHolding, MoneyDB } from '../src/db';
import { compareDecimal } from '../src/lib/decimal';
import { applyPositionChange, applyQuotes, fundValue, healDuplicateAfterEdit, syncFundHoldings, type FundQuote } from '../src/lib/funds';
import { archiveAccount, createAccount } from '../src/lib/repo';
import { DAY, freshDb, T0 } from './helpers';

/**
 * v0.9.2 回归：B-6（自愈合并只合一笔）、B-7（减仓按市值落账与份额×净值脱节）、
 * B-8（已归档账户持仓仍被净值同步）。每个 Bug 一组独立构造，均来自阶段审计的复现。
 */

let seq = 0;
function rawHolding(accountId: string, patch: Partial<FundHolding> = {}): FundHolding {
  seq += 1;
  return {
    id: `raw-h-${seq}`,
    accountId,
    code: '161725',
    name: '招商中证白酒指数(LOF)A',
    shares: '100',
    costAmount: '',
    boughtAt: '',
    channel: '支付宝',
    lastNav: '1',
    lastNavDate: '2026-10-30',
    lastChgPct: '0',
    lastValue: '100',
    lastSyncedAt: T0,
    createdAt: T0,
    updatedAt: T0,
    ...patch,
  };
}

describe('B-6：自愈合并处理同键的全部重复持仓', () => {
  it('同 (账户, 代码, 渠道) 有 3 笔时，一次自愈后只剩 1 笔（旧实现合完还剩 2 笔）', async () => {
    const d: MoneyDB = await freshDb();
    const acc = await createAccount({ name: '虚构自愈账户', categoryId: 'fund', currency: 'CNY', balance: '0' }, d, T0);
    const h1 = rawHolding(acc.id, { shares: '100', lastValue: '100' });
    const h2 = rawHolding(acc.id, { shares: '200', lastValue: '200' });
    const h3 = rawHolding(acc.id, { shares: '300', lastValue: '300' });
    await d.fundHoldings.bulkPut([h1, h2, h3]);
    const r = await healDuplicateAfterEdit(h1.id, d, T0 + DAY);
    expect(r.merged).toBe(true);
    const left = await d.fundHoldings.toArray();
    expect(left).toHaveLength(1);
    expect(left[0].id).toBe(h1.id);
    expect(left[0].shares).toBe('600'); // 100+200+300
    expect(left[0].lastValue).toBe('600'); // 合并份额 × 净值 1
    expect((await d.accounts.get(acc.id))!.balance).toBe('600');
  });

  it('不同渠道的同代码持仓不被误合', async () => {
    const d: MoneyDB = await freshDb();
    const acc = await createAccount({ name: '虚构自愈账户2', categoryId: 'fund', currency: 'CNY', balance: '0' }, d, T0);
    const h1 = rawHolding(acc.id, { channel: '支付宝' });
    const h2 = rawHolding(acc.id, { channel: '理财通' });
    await d.fundHoldings.bulkPut([h1, h2]);
    const r = await healDuplicateAfterEdit(h1.id, d, T0 + DAY);
    expect(r.merged).toBe(false);
    expect(await d.fundHoldings.count()).toBe(2);
  });
});

describe('B-7：减仓以份额为准落账（金额/份额/净值恒等）', () => {
  async function desynced(d: MoneyDB) {
    const acc = await createAccount({ name: '虚构脱节账户', categoryId: 'fund', currency: 'CNY', balance: '0' }, d, T0);
    // 审计构造：份额 100、净值 2，但市值被手工改成 150（与份额×净值=200 脱节）
    const h = rawHolding(acc.id, { shares: '100', lastNav: '2', lastValue: '150', costAmount: '180' });
    await d.fundHoldings.put(h);
    return { acc, h };
  }

  it('脱节存量减仓 100 元（净值 2 → 减 50 份）：剩余市值 = 50 份 × 2 = 100（旧实现按市值−金额得 50）', async () => {
    const d = await freshDb();
    const { h } = await desynced(d);
    const r = await applyPositionChange(h.id, { amount: '100', direction: 'reduce', note: '减仓' }, d, T0 + DAY);
    expect(r.holding.shares).toBe('50');
    expect(r.holding.lastValue).toBe('100');
    // 恒等式：市值 === 剩余份额 × 净值（到分）
    expect(compareDecimal(r.holding.lastValue, fundValue(r.holding.shares, '2'))).toBe(0);
  });

  it('正常存量减仓后恒等式同样成立', async () => {
    const d = await freshDb();
    const acc = await createAccount({ name: '虚构正常账户', categoryId: 'fund', currency: 'CNY', balance: '0' }, d, T0);
    const h = rawHolding(acc.id, { shares: '100', lastNav: '2', lastValue: '200', costAmount: '180' });
    await d.fundHoldings.put(h);
    const r = await applyPositionChange(h.id, { amount: '50', direction: 'reduce', note: '减仓' }, d, T0 + DAY);
    expect(r.holding.shares).toBe('75');
    expect(r.holding.lastValue).toBe('150'); // 75 × 2
    expect(r.holding.costAmount).toBe('135'); // 180 × 75/100
  });

  it('清仓：份额 0、成本 0、市值 0', async () => {
    const d = await freshDb();
    const { acc, h } = await desynced(d);
    const r = await applyPositionChange(h.id, { amount: '500', direction: 'reduce', note: '减仓' }, d, T0 + DAY);
    expect(r.cleared).toBe(true);
    expect(r.holding.shares).toBe('0');
    expect(r.holding.costAmount).toBe('0');
    expect(r.holding.lastValue).toBe('0');
    expect((await d.accounts.get(acc.id))!.balance).toBe('0');
  });
});

describe('B-8：已归档账户的持仓不参与净值同步', () => {
  const quote: FundQuote = { code: '161725', name: '招商中证白酒指数(LOF)A', navDate: '2026-11-02', nav: '3', navChgPct: '1.5', estNav: null, estChgPct: null, estTime: null };

  it('applyQuotes：归档账户的持仓行一字不变，未归档的正常更新', async () => {
    const d = await freshDb();
    const live = await createAccount({ name: '虚构在用基金', categoryId: 'fund', currency: 'CNY', balance: '0' }, d, T0);
    const dead = await createAccount({ name: '虚构归档基金', categoryId: 'fund', currency: 'CNY', balance: '0' }, d, T0);
    const hLive = rawHolding(live.id, { shares: '100', lastNav: '1', lastValue: '100' });
    const hDead = rawHolding(dead.id, { shares: '100', lastNav: '1', lastValue: '100' });
    await d.fundHoldings.bulkPut([hLive, hDead]);
    await archiveAccount(dead.id, d, T0 + DAY);
    const before = await d.fundHoldings.get(hDead.id);
    const r = await applyQuotes(d, await d.fundHoldings.toArray(), new Map([['161725', quote]]), T0 + 2 * DAY);
    expect(r.updatedHoldings).toBe(1); // 只有未归档的那只
    const afterDead = await d.fundHoldings.get(hDead.id);
    expect(afterDead).toEqual(before); // 行本身不再更新：净值/市值/时间戳全不动
    const afterLive = await d.fundHoldings.get(hLive.id);
    expect(afterLive!.lastNav).toBe('3');
    expect(afterLive!.lastValue).toBe('300');
  });

  it('syncFundHoldings：归档账户的基金代码不出现在 failedCodes 中', async () => {
    const d = await freshDb();
    const dead = await createAccount({ name: '虚构归档基金2', categoryId: 'fund', currency: 'CNY', balance: '0' }, d, T0);
    await d.fundHoldings.put(rawHolding(dead.id, { code: '999999', name: '虚构不存在基金', shares: '10', lastNav: '', lastValue: '' }));
    await archiveAccount(dead.id, d, T0 + DAY);
    const fetchStub = vi.fn(async () => ({ ok: true, json: async () => ({ Datas: [], ErrCode: 0, Success: true, TotalCount: 0 }) }) as unknown as Response);
    vi.stubGlobal('fetch', fetchStub);
    try {
      const r = await syncFundHoldings(d, T0 + 2 * DAY);
      expect(r.ok).toBe(true);
      expect(r.failedCodes).toEqual([]); // 归档账户的代码根本不参与同步
      expect(fetchStub).not.toHaveBeenCalled(); // 没有可同步持仓时不发请求
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
