import { beforeEach, describe, expect, it } from 'vitest';
import { loadAll, type FxRate, type MoneyDB } from '../src/db';
import { buildIndex, convertTotalsPartial, dailySnapshots, holdingsAt, totalsByCurrency } from '../src/lib/calc';
import { fromScaled } from '../src/lib/decimal';
import { dailyConvertedTotals, effectiveFxRates } from '../src/lib/fx';
import { createAccount, recordBalance } from '../src/lib/repo';
import { dayKey, startOfDay } from '../src/lib/time';
import { DAY, freshDb, HOUR } from './helpers';

/**
 * v0.11.1 改动六专项：每日资产快照的选择器是「显示币种（折算）」而非「按币种过滤」。
 * 旧口径下选 CNY 只显示原生人民币账户之和（所有者真机：290.45，而总资产折人民币约 655）。
 * 新口径：每日总值 = 当日各币种日终余额经 as-of 当日冻结汇率（R-5 管线）折算到所选币种求和；
 * 无价币种（BTC）排除并点名；今日一行与总览总资产严格相等。
 *
 * 夹具（锚在真实今天，保证「今日」断言成立）：
 * - CNY 现金：100 → 200 → 300；USDT 交易所：10 → 20 → 30；BTC 交易所：0.01 → 0.02 → 0.03（无价）
 * - 手动 USD→CNY 逐日不同：前天 7.0、昨天 7.2、今天 7.5（USDT 经稳定币锚定借当日 USD 行）
 * 手算期望（选 CNY）：前天 100+10×7.0=170；昨天 200+20×7.2=344；今天 300+30×7.5=525。
 * 若误用今日汇率回算历史，前天会变成 175——170 这条断言同时锁死 as-of 冻结。
 */
let d: MoneyDB;
beforeEach(async () => {
  d = await freshDb();
});

const manual = (r: string, rateAt: number): FxRate => ({ id: `USD-${rateAt}`, currency: 'USD', quote: 'CNY', rate: r, rateAt, source: '手动填写', createdAt: rateAt, updatedAt: rateAt });

async function fixture() {
  const tNow = Date.now();
  const noon = (daysAgo: number) => startOfDay(dayKey(tNow - daysAgo * DAY)) + 12 * HOUR;
  const cny = await createAccount({ name: '虚构现金', categoryId: 'cash', currency: 'CNY', balance: '100' }, d, noon(2));
  const usdt = await createAccount({ name: '虚构交易所 USDT', categoryId: 'exchange', currency: 'USDT', balance: '10' }, d, noon(2));
  const btc = await createAccount({ name: '虚构交易所 BTC', categoryId: 'exchange', currency: 'BTC', balance: '0.01' }, d, noon(2));
  await recordBalance(cny.id, { balance: '200' }, d, noon(1));
  await recordBalance(usdt.id, { balance: '20' }, d, noon(1));
  await recordBalance(btc.id, { balance: '0.02' }, d, noon(1));
  await recordBalance(cny.id, { balance: '300' }, d, tNow - 1000);
  await recordBalance(usdt.id, { balance: '30' }, d, tNow - 1000);
  await recordBalance(btc.id, { balance: '0.03' }, d, tNow - 1000);
  const rows = [manual('7', noon(2)), manual('7.2', noon(1)), manual('7.5', tNow - 2000)];
  const a = await loadAll(d);
  const ix = buildIndex(a.accounts, a.balanceRecords, a.accountEvents);
  const snaps = dailySnapshots(ix, dayKey(tNow - 2 * DAY), dayKey(tNow));
  return { tNow, rows, ix, snaps };
}

describe('改动六：每日快照按显示币种折算（非过滤）', () => {
  it('选 CNY：每日总值是全部币种按当日冻结汇率折算的合计，不是原生人民币之和', async () => {
    const { rows, snaps } = await fixture();
    expect(snaps).toHaveLength(3);
    // 旧过滤口径下今天只会是原生 CNY 的 300——先确认快照原生口径确实如此，证明夹具能区分两种语义
    expect(fromScaled(snaps[2].totals.find((x) => x.currency === 'CNY')!.total)).toBe('300');
    const pts = dailyConvertedTotals(snaps, 'CNY', rows, null);
    expect(pts.map((p) => (p.total === null ? null : fromScaled(p.total)))).toEqual(['170', '344', '525']);
    expect(pts.map((p) => p.missing)).toEqual([['BTC'], ['BTC'], ['BTC']]);
  });

  it('选 USD：同一批日终余额全部折成美元（CNY 走当日手动行的反向合成）', async () => {
    const { rows, snaps } = await fixture();
    const pts = dailyConvertedTotals(snaps, 'USD', rows, null);
    expect(Number(fromScaled(pts[0].total!))).toBeCloseTo(100 / 7 + 10, 3); // 24.2857…
    expect(Number(fromScaled(pts[1].total!))).toBeCloseTo(200 / 7.2 + 20, 3); // 47.7777…
    expect(Number(fromScaled(pts[2].total!))).toBeCloseTo(300 / 7.5 + 30, 3); // 70
    expect(pts.map((p) => p.missing)).toEqual([['BTC'], ['BTC'], ['BTC']]);
  });

  it('今日快照（选 CNY）与总览总资产严格相等（同夹具、同管线，零残差）', async () => {
    const { tNow, rows, ix, snaps } = await fixture();
    const pts = dailyConvertedTotals(snaps, 'CNY', rows, null);
    const overview = convertTotalsPartial(
      totalsByCurrency(holdingsAt(ix, tNow)),
      'CNY',
      effectiveFxRates(rows, null, 'CNY', ['CNY', 'USDT', 'BTC']),
    );
    expect(overview.missing).toEqual(['BTC']);
    expect(pts[2].total).toBe(overview.total);
    expect(fromScaled(pts[2].total!)).toBe('525');
  });

  it('当日只有无价币种时总值为 null（保持曲线断点/列表「—」，不显示假 0）', async () => {
    const btcOnly = await createAccount({ name: '虚构纯 BTC', categoryId: 'exchange', currency: 'BTC', balance: '1' }, d, Date.now() - 1000);
    expect(btcOnly.currency).toBe('BTC');
    const a = await loadAll(d);
    const ix = buildIndex(a.accounts, a.balanceRecords, a.accountEvents);
    const snaps = dailySnapshots(ix, dayKey(Date.now()), dayKey(Date.now()));
    const pts = dailyConvertedTotals(snaps, 'CNY', [], null);
    expect(pts).toHaveLength(1);
    expect(pts[0].total).toBeNull();
    expect(pts[0].missing).toEqual(['BTC']);
  });
});
