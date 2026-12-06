import { beforeEach, describe, expect, it } from 'vitest';
import { loadAll, type MoneyDB } from '../src/db';
import { accountStateAt, buildIndex, dailySnapshots, holdingsAt, totalsByCurrency } from '../src/lib/calc';
import { fromScaled } from '../src/lib/decimal';
import { archiveAccount, createAccount, recordBalance, updateAccount } from '../src/lib/repo';
import { dayKey, endOfDay } from '../src/lib/time';
import { DAY, freshDb, HOUR, T0 } from './helpers';

let d: MoneyDB;
beforeEach(async () => {
  d = await freshDb();
});

async function index() {
  const a = await loadAll(d);
  return buildIndex(a.accounts, a.balanceRecords, a.accountEvents);
}
const cny = (ix: Awaited<ReturnType<typeof index>>, t: number) => {
  const x = totalsByCurrency(holdingsAt(ix, t)).find((c) => c.currency === 'CNY');
  return x ? fromScaled(x.total) : null;
};

describe('余额历史记录', () => {
  it('每次修改都保留记录，记录不被覆盖', async () => {
    const a = await createAccount({ name: '虚构银行卡', categoryId: 'bank', currency: 'CNY', balance: '1000' }, d, T0);
    await recordBalance(a.id, { balance: '1500' }, d, T0 + DAY);
    await recordBalance(a.id, { balance: '1200.5' }, d, T0 + 2 * DAY);
    const recs = await d.balanceRecords.where('accountId').equals(a.id).sortBy('recordedAt');
    expect(recs.map((r) => [r.balance, r.delta])).toEqual([
      ['1000', '1000'],
      ['1500', '500'],
      ['1200.5', '-299.5'],
    ]);
    expect(new Set(recs.map((r) => r.id)).size).toBe(3);
  });

  it('按任意时间点查询历史总资产', async () => {
    const a = await createAccount({ name: '虚构银行卡', categoryId: 'bank', currency: 'CNY', balance: '1000' }, d, T0);
    const b = await createAccount({ name: '虚构微信', categoryId: 'wechat', currency: 'CNY', balance: '200' }, d, T0 + DAY);
    await recordBalance(a.id, { balance: '800' }, d, T0 + 2 * DAY);
    await recordBalance(b.id, { balance: '250.25' }, d, T0 + 3 * DAY);
    const ix = await index();
    expect(cny(ix, T0 - 1)).toBe(null);
    expect(cny(ix, T0)).toBe('1000');
    expect(cny(ix, T0 + DAY + HOUR)).toBe('1200');
    expect(cny(ix, T0 + 2 * DAY + HOUR)).toBe('1000');
    expect(cny(ix, T0 + 3 * DAY + HOUR)).toBe('1050.25');
  });

  it('已删除（归档）账户：删除前的历史仍计入，删除后不计入', async () => {
    const a = await createAccount({ name: '虚构交易所', categoryId: 'exchange', currency: 'CNY', balance: '300' }, d, T0);
    await createAccount({ name: '虚构现金', categoryId: 'cash', currency: 'CNY', balance: '100' }, d, T0);
    await archiveAccount(a.id, d, T0 + DAY);
    const ix = await index();
    expect(cny(ix, T0 + HOUR)).toBe('400');
    expect(cny(ix, T0 + DAY + HOUR)).toBe('100');
  });

  it('历史时点的分类按当时分类计算', async () => {
    const a = await createAccount({ name: '虚构账户', categoryId: 'fund', currency: 'CNY', balance: '100' }, d, T0);
    await updateAccount(a.id, { categoryId: 'stock' }, d, T0 + DAY);
    const ix = await index();
    const acc = (await d.accounts.get(a.id))!;
    expect(accountStateAt(ix, acc, T0 + HOUR).categoryId).toBe('fund');
    expect(accountStateAt(ix, acc, T0 + DAY + HOUR).categoryId).toBe('stock');
  });

  it('每日快照（日终）由历史重建，多币种分开', async () => {
    const a = await createAccount({ name: '虚构银行卡', categoryId: 'bank', currency: 'CNY', balance: '100' }, d, T0);
    await createAccount({ name: '虚构美元卡', categoryId: 'bank', currency: 'USD', balance: '10' }, d, T0 + DAY);
    await recordBalance(a.id, { balance: '150' }, d, T0 + DAY + HOUR);
    await recordBalance(a.id, { balance: '120' }, d, T0 + DAY + 2 * HOUR); // 同日两次，取日终值
    const ix = await index();
    const snaps = dailySnapshots(ix, dayKey(T0), dayKey(T0 + 2 * DAY));
    expect(snaps.map((s) => s.day)).toEqual(['2026-11-01', '2026-11-02', '2026-11-03']);
    expect(snaps[0].asOf).toBe(endOfDay('2026-11-01'));
    expect(snaps.map((s) => s.totals.map((t) => `${t.currency}:${fromScaled(t.total)}`))).toEqual([
      ['CNY:100'],
      ['CNY:120', 'USD:10'],
      ['CNY:120', 'USD:10'],
    ]);
  });

  it('回填的历史余额正确插入时间线', async () => {
    const a = await createAccount({ name: '虚构', categoryId: 'cash', currency: 'CNY', balance: '10', recordedAt: T0 - 5 * DAY }, d, T0);
    await recordBalance(a.id, { balance: '50', recordedAt: T0 - 2 * DAY }, d, T0);
    const ix = await index();
    expect(cny(ix, T0 - 4 * DAY)).toBe('10');
    expect(cny(ix, T0 - DAY)).toBe('50');
  });
});
