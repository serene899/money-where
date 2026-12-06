import { describe, expect, it } from 'vitest';
import type { FxRate } from '../src/db';
import { convertTotalsPartial, type CurrencyTotal } from '../src/lib/calc';
import { compareDecimal, fromScaled, mulScaled, toScaled } from '../src/lib/decimal';
import { autoCrossRate, divDecimal, effectiveFxRates, effectiveFxRatesDetailed, fxRatesUpdatedAt, type FxAutoData } from '../src/lib/fx';
import { DAY, T0 } from './helpers';

/**
 * v0.9.2 专项：R-4（手动汇率跨显示币种生效）与 B-4（锚定条目不产生虚假时间戳）。
 * 核心构造照阶段审计 B-3：手填 USD→CNY = 7，自动交叉 USD→EUR = 0.92——
 * 显示 EUR 时必须按手填合成值（≈0.9633）折算，而不是被自动交叉静默顶掉。
 */
const AUTO: FxAutoData = {
  fetchedAt: T0,
  base: 'USD',
  rates: { USD: '1', CNY: '6.685071', EUR: '0.92', HKD: '7.8042', JPY: '149.83', GBP: '0.7891' },
};
const manual = (currency: string, r: string, rateAt: number, quote = 'CNY'): FxRate => ({ id: `${currency}-${quote}-${rateAt}`, currency, quote, rate: r, rateAt, source: '手动填写', createdAt: rateAt, updatedAt: rateAt });
function ctot(currency: string, total: string): CurrencyTotal {
  const v = toScaled(total);
  return { currency, total: v, assets: v > 0n ? v : 0n, liabilities: v < 0n ? v : 0n, accountCount: 1, byCategory: [] };
}
/** 手填合成期望值：手填 (cur→CNY) × 自动交叉 (CNY→display) */
function composedExpected(manualRate: string, display: string): string {
  return fromScaled(mulScaled(toScaled(manualRate), toScaled(divDecimal(AUTO.rates[display], AUTO.rates.CNY))));
}

describe('R-4：手填 USD→CNY 7 在六种显示币种下都按手填值折算', () => {
  const rows = [manual('USD', '7', T0 - DAY)];
  it('显示 CNY：直达对，手填 7 原样生效', () => {
    const eff = effectiveFxRates(rows, AUTO, 'CNY', ['USD']);
    expect(eff).toHaveLength(1);
    expect(eff[0].rate).toBe('7');
  });
  it.each(['EUR', 'JPY', 'HKD', 'GBP'])('显示 %s：经 CNY 两步合成，胜出自动交叉', (display) => {
    const eff = effectiveFxRates(rows, AUTO, display, ['USD']);
    const row = eff.find((r) => r.currency === 'USD');
    expect(row).toBeDefined();
    expect(row!.source).toBe('手动汇率');
    expect(row!.rate).toBe(composedExpected('7', display));
    expect(row!.rate).not.toBe(autoCrossRate(AUTO, 'USD', display)); // 不是自动交叉（审计 B-3 的静默顶掉）
  });
  it('显示 EUR 的具体数值：7 × (0.92 / 6.685071) ≈ 0.9633，而非自动的 0.92', () => {
    const eff = effectiveFxRates(rows, AUTO, 'EUR', ['USD']);
    const row = eff.find((r) => r.currency === 'USD')!;
    expect(compareDecimal(row.rate, '0.96')).toBeGreaterThan(0);
    expect(compareDecimal(row.rate, '0.97')).toBeLessThan(0);
    const p = convertTotalsPartial([ctot('USD', '100')], 'EUR', eff);
    expect(p.missing).toEqual([]);
    expect(compareDecimal(fromScaled(p.total), '96')).toBeGreaterThan(0); // 100 USD ≈ 96.33 EUR，不是 92
  });
  it('显示 USD： totals 里的 CNY 按手填反推 1/7 折算', () => {
    const eff = effectiveFxRates(rows, AUTO, 'USD', ['CNY']);
    const row = eff.find((r) => r.currency === 'CNY');
    expect(row).toBeDefined();
    expect(row!.source).toBe('手动汇率');
    expect(row!.rate).toBe('0.14285714'); // 1/7
  });
  it('手填与自动同为直达对时手填胜出（USD→EUR 手填 0.95 > 自动 0.92）', () => {
    const eff = effectiveFxRates([manual('USD', '0.95', T0 - DAY, 'EUR')], AUTO, 'EUR', ['USD']);
    expect(eff.find((r) => r.currency === 'USD')!.rate).toBe('0.95');
  });
  it('合成路径不绕过逐币种优先级：EUR 手填 (→CNY 7.6) 在显示 USD 时按合成值，而非自动交叉', () => {
    const rows2 = [...rows, manual('EUR', '7.6', T0 - DAY)];
    const eff = effectiveFxRates(rows2, AUTO, 'USD', ['EUR']);
    const row = eff.find((r) => r.currency === 'EUR')!;
    expect(row.source).toBe('手动汇率');
    // 合成：7.6 × (1/7)（CNY→USD 由手填 USD→CNY 反推）
    expect(row.rate).toBe(fromScaled(mulScaled(toScaled('7.6'), toScaled(divDecimal('1', '7')))));
    expect(row.rate).not.toBe(autoCrossRate(AUTO, 'EUR', 'USD'));
  });
});

describe('R-4：手填汇率无法应用时给明确提示，绝不静默回退', () => {
  const rows = [manual('USD', '7', T0 - DAY)];
  it('无自动汇率、显示 EUR：USD 无任何可用汇率 + 提示点名 USD 与缺失的 CNY→EUR', () => {
    const { rates, notices } = effectiveFxRatesDetailed(rows, null, 'EUR', ['USD']);
    expect(rates.find((r) => r.currency === 'USD')).toBeUndefined();
    expect(notices).toHaveLength(1);
    expect(notices[0].currency).toBe('USD');
    expect(notices[0].message).toContain('CNY');
    expect(notices[0].message).toContain('EUR');
    expect(notices[0].message).toContain('没用上你的手填值');
  });
  it('自动汇率缺 CNY（合成第二腿断裂）：暂按自动折算，但提示仍出现', () => {
    const noCny: FxAutoData = { fetchedAt: T0, base: 'USD', rates: { USD: '1', EUR: '0.92' } };
    const { rates, notices } = effectiveFxRatesDetailed(rows, noCny, 'EUR', ['USD']);
    expect(rates.find((r) => r.currency === 'USD')!.rate).toBe('0.92'); // 自动兜底
    expect(notices).toHaveLength(1);
    expect(notices[0].currency).toBe('USD');
  });
  it('手填可正常应用时不产生提示', () => {
    const { notices } = effectiveFxRatesDetailed(rows, AUTO, 'EUR', ['USD']);
    expect(notices).toEqual([]);
    const direct = effectiveFxRatesDetailed(rows, AUTO, 'CNY', ['USD']);
    expect(direct.notices).toEqual([]);
  });
});

describe('B-4：锚定条目不产生虚假的「汇率更新于」时间', () => {
  it('无自动汇率 + 显示 USD：USDT 锚定条目存在，但 fxRatesUpdatedAt 为 null（旧实现算出 0 → 1970-01-01）', () => {
    const eff = effectiveFxRates([], null, 'USD', ['USDT']);
    const anchor = eff.find((r) => r.currency === 'USDT');
    expect(anchor).toBeDefined();
    expect(anchor!.rate).toBe('1');
    const p = convertTotalsPartial([ctot('USDT', '2000')], 'USD', eff);
    expect(fxRatesUpdatedAt(p.usedRates)).toBeNull();
  });
  it('锚定与真实汇率并存时，时间取真实汇率的（自动拉取时间）', () => {
    const eff = effectiveFxRates([], AUTO, 'CNY', ['USD', 'USDT']);
    const p = convertTotalsPartial([ctot('USD', '10'), ctot('USDT', '20')], 'CNY', eff);
    expect(fxRatesUpdatedAt(p.usedRates)).toBe(T0);
  });
  it('只有手动汇率时取手动行的 rateAt', () => {
    const eff = effectiveFxRates([manual('USD', '7', T0 - DAY)], null, 'CNY', ['USD']);
    const p = convertTotalsPartial([ctot('USD', '10')], 'CNY', eff);
    expect(fxRatesUpdatedAt(p.usedRates)).toBe(T0 - DAY);
  });
});
