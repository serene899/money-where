import { describe, expect, it } from 'vitest';
import type { FxRate } from '../src/db';
import { convertTotalsPartial, type CurrencyTotal } from '../src/lib/calc';
import { fromScaled, toScaled } from '../src/lib/decimal';
import { effectiveFxRates, historicalFxRates, type FxAutoData } from '../src/lib/fx';
import { DAY, T0 } from './helpers';

/**
 * v0.9.2 专项：R-5 方案甲（历史页与总览同构折算、汇率集按 asOf 冻结）。
 * B-5 复现构造：CNY 100 + USDT 50——旧历史页用 convertTotals（全有全无、只认手动行）
 * 得出「无总额」，总览却有 ≈434.25；方案甲后两页今日口径结论一致。
 */
const AUTO: FxAutoData = { fetchedAt: T0, base: 'USD', rates: { USD: '1', CNY: '6.685071', EUR: '0.92' } };
const manual = (currency: string, r: string, rateAt: number, quote = 'CNY'): FxRate => ({ id: `${currency}-${rateAt}`, currency, quote, rate: r, rateAt, source: '手动填写', createdAt: rateAt, updatedAt: rateAt });
function ctot(currency: string, total: string): CurrencyTotal {
  const v = toScaled(total);
  return { currency, total: v, assets: v > 0n ? v : 0n, liabilities: v < 0n ? v : 0n, accountCount: 1, byCategory: [] };
}
const TOTALS = [ctot('CNY', '100'), ctot('USDT', '50')];
const CURS = ['CNY', 'USDT'];

describe('R-5 方案甲：历史总额与总览同构（治 B-5）', () => {
  it('CNY 100 + USDT 50：总览与历史页（今日口径）给出同一个总额 434.25355', () => {
    const overview = convertTotalsPartial(TOTALS, 'CNY', effectiveFxRates([], AUTO, 'CNY', CURS));
    expect(fromScaled(overview.total)).toBe('434.25355'); // 100 + 50 × 6.685071
    const history = convertTotalsPartial(TOTALS, 'CNY', historicalFxRates([], AUTO, 'CNY', CURS, T0));
    expect(fromScaled(history.total)).toBe('434.25355');
    expect(history.missing).toEqual([]); // USDT 不再被历史页排除
  });

  it('历史日期查询不被今天新增的手动汇率行影响（先记结果 → 改今天汇率 → 重查不变）', () => {
    const asOf = T0 - 30 * DAY;
    const before = convertTotalsPartial(TOTALS, 'CNY', historicalFxRates([], AUTO, 'CNY', CURS, asOf));
    // 今天新增一条 USD→CNY 手填 7（rateAt = 今天）
    const after = convertTotalsPartial(TOTALS, 'CNY', historicalFxRates([manual('USD', '7', T0)], AUTO, 'CNY', CURS, asOf));
    expect(fromScaled(after.total)).toBe(fromScaled(before.total));
    expect(after.usedRates.map((r) => r.id)).toEqual(before.usedRates.map((r) => r.id));
  });

  it('锚定借 asOf 时点的 USD 手动行：过去有手填 7 时 USDT 按 7 折算', () => {
    const rows = [manual('USD', '7', T0 - 10 * DAY)];
    const asOf = T0 - 5 * DAY;
    const p = convertTotalsPartial(TOTALS, 'CNY', historicalFxRates(rows, AUTO, 'CNY', CURS, asOf));
    expect(fromScaled(p.total)).toBe('450'); // 100 + 50 × 7
  });

  it('手动行按 asOf 冻结：同一币种新旧两条手填，历史日期只用当时那条', () => {
    const rows = [manual('USD', '6', T0 - 20 * DAY), manual('USD', '7', T0)];
    const totals = [ctot('CNY', '100'), ctot('USD', '10')];
    const past = convertTotalsPartial(totals, 'CNY', historicalFxRates(rows, AUTO, 'CNY', ['CNY', 'USD'], T0 - 5 * DAY));
    expect(fromScaled(past.total)).toBe('160'); // 100 + 10 × 6（当时的手填）
    const now = convertTotalsPartial(totals, 'CNY', historicalFxRates(rows, AUTO, 'CNY', ['CNY', 'USD'], T0));
    expect(fromScaled(now.total)).toBe('170'); // 100 + 10 × 7（今天的手填）
  });

  it('无任何汇率来源时与总览一样部分折算并点名缺失，不编造', () => {
    const p = convertTotalsPartial(TOTALS, 'CNY', historicalFxRates([], null, 'CNY', CURS, T0));
    expect(fromScaled(p.total)).toBe('100');
    expect(p.missing).toEqual(['USDT']);
  });
});
