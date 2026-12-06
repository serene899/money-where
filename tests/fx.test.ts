import { describe, expect, it } from 'vitest';
import type { FxRate } from '../src/db';
import { convertTotalsPartial, type CurrencyTotal } from '../src/lib/calc';
import { formatMoney, toScaled } from '../src/lib/decimal';
import {
  autoCrossRate,
  displayCurrencyOptions,
  divDecimal,
  effectiveFxRates,
  isAnchorRate,
  isUsdAnchoredStablecoin,
  parseFxAutoSetting,
  parseFxResponse,
  rateToDecimal,
  refreshAutoFxIfStale,
  shouldRefreshFx,
  type FxAutoData,
} from '../src/lib/fx';
import { getSetting } from '../src/lib/repo';
import { DAY, freshDb, T0 } from './helpers';

/** open.er-api /latest/USD 的真实形状 fixture（数值精简版） */
const FIXTURE = {
  result: 'success',
  base_code: 'USD',
  time_last_update_unix: 1762905600,
  rates: { USD: 1, CNY: 7.0, EUR: 0.92, HKD: 7.8, JPY: 150, GBP: 0.79, AUD: 1.52, CAD: 1.36, SGD: 1.34, KRW: 1380.5, CHF: 0.8834 },
};

const AUTO: FxAutoData = { fetchedAt: T0, base: 'USD', rates: parseFxResponse(FIXTURE)! };

function ctot(currency: string, total: string): CurrencyTotal {
  const v = toScaled(total);
  return { currency, total: v, assets: v > 0n ? v : 0n, liabilities: v < 0n ? v : 0n, accountCount: 1, byCategory: [] };
}
const manual = (currency: string, r: string, rateAt: number, quote = 'CNY'): FxRate => ({ id: `${currency}-${rateAt}`, currency, quote, rate: r, rateAt, source: 'test', createdAt: rateAt, updatedAt: rateAt });

describe('fx 数据解析（fixture）', () => {
  it('result=success 且含全量 rates → 规范成十进制字符串表', () => {
    const rates = parseFxResponse(FIXTURE);
    expect(rates).not.toBeNull();
    expect(rates!.USD).toBe('1');
    expect(rates!.CNY).toBe('7');
    expect(rates!.JPY).toBe('150');
    expect(rates!.KRW).toBe('1380.5');
  });
  it('异常响应一律 null（不更新、保留旧值）', () => {
    expect(parseFxResponse(null)).toBeNull();
    expect(parseFxResponse({ result: 'error', rates: FIXTURE.rates })).toBeNull();
    expect(parseFxResponse({ result: 'success' })).toBeNull();
    expect(parseFxResponse({ result: 'success', rates: { CNY: 7 } })).toBeNull(); // 缺 USD / 条目太少
  });
  it('汇率数值规范化：浮点先去指数、再四舍五入到 8 位', () => {
    expect(rateToDecimal(7)).toBe('7');
    expect(rateToDecimal(0.006612345678)).toBe('0.00661235');
    expect(rateToDecimal(' 7.25 ')).toBe('7.25');
    expect(rateToDecimal(0)).toBeNull();
    expect(rateToDecimal(-1)).toBeNull();
    expect(rateToDecimal('abc')).toBeNull();
    expect(rateToDecimal(undefined)).toBeNull();
  });
  it('settings 里的 fxAuto 快照要过形状校验', () => {
    expect(parseFxAutoSetting(AUTO)?.rates.CNY).toBe('7');
    expect(parseFxAutoSetting(null)).toBeNull();
    expect(parseFxAutoSetting({ fetchedAt: 'x', rates: { USD: '1' } })).toBeNull();
    expect(parseFxAutoSetting({ fetchedAt: T0, rates: { CNY: '7' } })).toBeNull(); // 缺 USD 锚
    expect(parseFxAutoSetting({ fetchedAt: T0, rates: { USD: '1', CNY: 'bad' } })?.rates.CNY).toBeUndefined();
  });
});

describe('交叉汇率与统一总资产（v0.8.0）', () => {
  it('rate(A→B) = rates[B]/rates[A]，scaled 运算无浮点', () => {
    expect(autoCrossRate(AUTO, 'USD', 'CNY')).toBe('7');
    expect(autoCrossRate(AUTO, 'CNY', 'CNY')).toBe('1');
    expect(autoCrossRate(AUTO, 'CNY', 'USD')).toBe('0.14285714');
    expect(autoCrossRate(AUTO, 'BTC', 'CNY')).toBeNull(); // 加密不在公开汇率表内
    expect(autoCrossRate(null, 'USD', 'CNY')).toBeNull();
    expect(divDecimal('700', '7')).toBe('100');
  });
  it('用户实景：CNY 310.68 + USD 0.98（USD→CNY 7.0）→ 统一总额 317.54 CNY，只有一个数', () => {
    const eff = effectiveFxRates([], AUTO, 'CNY', ['CNY', 'USD']);
    const p = convertTotalsPartial([ctot('CNY', '310.68'), ctot('USD', '0.98')], 'CNY', eff);
    expect(formatMoney(p.total, 'CNY')).toBe('317.54'); // 310.68 + 0.98×7 = 310.68 + 6.86
    expect(p.missing).toEqual([]);
    expect(p.usedRates).toHaveLength(1);
    expect(p.usedRates[0].source).toBe('自动汇率');
  });
  it('切换显示币种为 USD：CNY 700 = 100 USD（700/7 整除到分），再加 USD 0.98 → 100.98', () => {
    const eff = effectiveFxRates([], AUTO, 'USD', ['CNY', 'USD']);
    const p = convertTotalsPartial([ctot('CNY', '700'), ctot('USD', '0.98')], 'USD', eff);
    expect(formatMoney(p.total, 'USD')).toBe('100.98'); // 700×(1/7) 显示取整到分 = 100.00，再 + 0.98
    expect(p.missing).toEqual([]);
  });
  it('手动汇率优先于自动汇率（同币种对有手动时，自动完全不参与）', () => {
    const eff = effectiveFxRates([manual('USD', '7.5', T0 - DAY)], AUTO, 'CNY', ['CNY', 'USD']);
    expect(eff).toHaveLength(1);
    expect(eff[0].rate).toBe('7.5'); // 不是自动的 7
    const p = convertTotalsPartial([ctot('USD', '0.98')], 'CNY', eff);
    expect(formatMoney(p.total, 'CNY')).toBe('7.35'); // 0.98 × 7.5
  });
  it('无汇率币种（加密计价）排除出总额并点名，其余照常折算', () => {
    const eff = effectiveFxRates([], AUTO, 'CNY', ['CNY', 'USD', 'BTC']);
    const p = convertTotalsPartial([ctot('CNY', '310.68'), ctot('USD', '0.98'), ctot('BTC', '0.5')], 'CNY', eff);
    expect(formatMoney(p.total, 'CNY')).toBe('317.54'); // BTC 的 0.5 不计入
    expect(p.missing).toEqual(['BTC']);
  });
  it('借记为负的账户折算后仍是负债口径', () => {
    const eff = effectiveFxRates([], AUTO, 'CNY', ['CNY', 'USD']);
    const p = convertTotalsPartial([ctot('CNY', '1000'), ctot('USD', '-10')], 'CNY', eff);
    expect(formatMoney(p.total, 'CNY')).toBe('930.00'); // 1000 − 10×7
    expect(formatMoney(p.liabilities, 'CNY')).toBe('-70.00');
  });
});

describe('自动汇率刷新（12 小时节流，失败静默保留旧值）', () => {
  const fetchOk = (counter: { n: number }) =>
    (async () => {
      counter.n += 1;
      return { ok: true, json: async () => FIXTURE } as unknown as Response;
    }) as unknown as typeof fetch;

  it('从未拉过 → 拉取并存 settings；12h 内不再拉；过期再拉', async () => {
    const d = await freshDb();
    const counter = { n: 0 };
    expect(await refreshAutoFxIfStale(d, T0, fetchOk(counter))).toBe(true);
    expect(counter.n).toBe(1);
    const saved = parseFxAutoSetting(await getSetting('fxAuto', null, d));
    expect(saved?.fetchedAt).toBe(T0);
    expect(saved?.rates.CNY).toBe('7');
    expect(await refreshAutoFxIfStale(d, T0 + 11 * 3600_000, fetchOk(counter))).toBe(false);
    expect(counter.n).toBe(1);
    expect(await refreshAutoFxIfStale(d, T0 + 13 * 3600_000, fetchOk(counter))).toBe(true);
    expect(counter.n).toBe(2);
  });
  it('拉取失败 → 返回 false 且不写坏已有值', async () => {
    const d = await freshDb();
    const boom = (async () => {
      throw new Error('network');
    }) as unknown as typeof fetch;
    expect(await refreshAutoFxIfStale(d, T0, boom)).toBe(false);
    expect(await getSetting('fxAuto', null, d)).toBeNull();
    expect(shouldRefreshFx(null, T0)).toBe(true);
    expect(shouldRefreshFx(AUTO, T0 + 3600_000)).toBe(false);
  });
});

describe('稳定币锚定（v0.8.2：USDT 等按 1:1 美元借用 USD 有效汇率）', () => {
  it('锚定币种集合：USDT/USDC/DAI/FDUSD/TUSD 是，BTC/ETH/USD 不是', () => {
    for (const c of ['USDT', 'USDC', 'DAI', 'FDUSD', 'TUSD', 'usdt']) expect(isUsdAnchoredStablecoin(c)).toBe(true);
    for (const c of ['BTC', 'ETH', 'USD', 'CNY', '']) expect(isUsdAnchoredStablecoin(c)).toBe(false);
  });
  it('所有者实景：CNY 290.68 + USD 10,000.98 + USDT 2,000（USD→CNY 7.0）→ 总额 84,297.54，USDT 不再未折算', () => {
    const eff = effectiveFxRates([], AUTO, 'CNY', ['CNY', 'USD', 'USDT']);
    const anchor = eff.find((r) => r.currency === 'USDT');
    expect(anchor).toBeDefined();
    expect(anchor!.rate).toBe('7'); // 借用 USD 的自动汇率
    expect(isAnchorRate(anchor!)).toBe(true);
    const p = convertTotalsPartial([ctot('CNY', '290.68'), ctot('USD', '10000.98'), ctot('USDT', '2000')], 'CNY', eff);
    expect(formatMoney(p.total, 'CNY')).toBe('84,297.54'); // 290.68 + 12,000.98 × 7
    expect(p.missing).toEqual([]);
  });
  it('资产分布口径一致：交易所分类包含 USDT 账户的折算金额', () => {
    const usdt: CurrencyTotal = {
      currency: 'USDT',
      total: toScaled('2000'),
      assets: toScaled('2000'),
      liabilities: 0n,
      accountCount: 2,
      byCategory: [{ categoryId: 'exchange', total: toScaled('2000'), assets: toScaled('2000'), accountCount: 2, share: '0.0' }],
    };
    const eff = effectiveFxRates([], AUTO, 'CNY', ['USDT']);
    const p = convertTotalsPartial([usdt], 'CNY', eff);
    expect(p.byCategory).toHaveLength(1);
    expect(p.byCategory[0].categoryId).toBe('exchange');
    expect(p.byCategory[0].total).toBe(toScaled('14000')); // 2,000 × 7
    expect(p.byCategory[0].accountCount).toBe(2);
  });
  it('手动给 USDT 设汇率时锚定被覆盖（手动 > 锚定）', () => {
    const eff = effectiveFxRates([manual('USDT', '7.2', T0 - DAY)], AUTO, 'CNY', ['USDT']);
    expect(eff).toHaveLength(1);
    expect(eff[0].rate).toBe('7.2');
    expect(isAnchorRate(eff[0])).toBe(false);
    const p = convertTotalsPartial([ctot('USDT', '100')], 'CNY', eff);
    expect(formatMoney(p.total, 'CNY')).toBe('720.00');
  });
  it('锚定借用的 USD 汇率同样手动优先：手动 USD 7.5 时 USDT 也按 7.5', () => {
    const eff = effectiveFxRates([manual('USD', '7.5', T0 - DAY)], AUTO, 'CNY', ['USDT']);
    const anchor = eff.find((r) => r.currency === 'USDT');
    expect(anchor!.rate).toBe('7.5');
    expect(isAnchorRate(anchor!)).toBe(true);
  });
  it('显示币种切 USD：USDT 按 1:1 计入（200 USD + 2,000 USDT = 2,200）', () => {
    const eff = effectiveFxRates([], AUTO, 'USD', ['USD', 'USDT']);
    const anchor = eff.find((r) => r.currency === 'USDT');
    expect(anchor!.rate).toBe('1');
    const p = convertTotalsPartial([ctot('USD', '200'), ctot('USDT', '2000')], 'USD', eff);
    expect(formatMoney(p.total, 'USD')).toBe('2,200.00');
    expect(p.missing).toEqual([]);
  });
  it('USD 无任何汇率来源（无自动、无手动 USD）时 USDT 仍未折算，不编造价格', () => {
    const eff = effectiveFxRates([], null, 'CNY', ['USDT']);
    expect(eff).toHaveLength(0);
    const p = convertTotalsPartial([ctot('USDT', '2000')], 'CNY', eff);
    expect(p.missing).toEqual(['USDT']);
    expect(p.total).toBe(0n);
  });
  it('BTC/ETH 不锚定：有自动汇率表时仍未折算、继续点名', () => {
    const eff = effectiveFxRates([], AUTO, 'CNY', ['BTC', 'ETH']);
    expect(eff).toHaveLength(0);
    const p = convertTotalsPartial([ctot('BTC', '0.5'), ctot('ETH', '5')], 'CNY', eff);
    expect(p.missing).toEqual(['BTC', 'ETH']);
  });
});

describe('显示币种候选', () => {
  it('常用法币 + 账户实际出现的法币；加密计价不进候选', () => {
    expect(displayCurrencyOptions(['CNY', 'USD'])).toEqual(['CNY', 'USD', 'EUR', 'HKD', 'JPY', 'GBP']);
    expect(displayCurrencyOptions(['AUD', 'BTC'])).toEqual(['CNY', 'USD', 'EUR', 'HKD', 'JPY', 'GBP', 'AUD']);
  });
});
