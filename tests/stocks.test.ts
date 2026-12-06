import { describe, expect, it } from 'vitest';
import { isHongKongStock, parseStockSuggestion } from '../src/lib/stocks';

// fixture 按东方财富 suggest 接口真实返回结构构造
const A_STOCK = {
  QuotationCodeTable: {
    Data: [
      { Code: '600519', Name: '贵州茅台', Classify: 'AStock', SecurityTypeName: '沪A', QuoteID: '1.600519', UnifiedCode: '600519', InnerCode: '1000000001' },
    ],
  },
};

const MIXED = {
  QuotationCodeTable: {
    Data: [
      { Code: '000300', Name: '沪深300', Classify: 'Index', SecurityTypeName: '指数', QuoteID: '1.000300' },
      { Code: '600519', Name: '贵州茅台', Classify: 'AStock', SecurityTypeName: '沪A', QuoteID: '1.600519' },
    ],
  },
};

const HK_STOCK = {
  QuotationCodeTable: {
    Data: [{ Code: '00700', Name: '腾讯控股', Classify: 'HKStock', SecurityTypeName: '港股', QuoteID: '116.00700' }],
  },
};

describe('股票 suggest 解析', () => {
  it('A股：解析出代码/名称/市场', () => {
    expect(parseStockSuggestion(A_STOCK)).toEqual({ code: '600519', name: '贵州茅台', market: '沪A', classify: 'AStock', quoteId: '1.600519' });
  });

  it('多条结果时优先 AStock，而不是第一条', () => {
    const s = parseStockSuggestion(MIXED);
    expect(s?.code).toBe('600519');
    expect(s?.name).toBe('贵州茅台');
  });

  it('港股：解析成功且识别为港股（币种应为 HKD）', () => {
    const s = parseStockSuggestion(HK_STOCK);
    expect(s).toMatchObject({ code: '00700', name: '腾讯控股', market: '港股', classify: 'HKStock' });
    expect(s && isHongKongStock(s)).toBe(true);
    const a = parseStockSuggestion(A_STOCK);
    expect(a && isHongKongStock(a)).toBe(false);
  });

  it('无结果 / 结构异常 → null', () => {
    expect(parseStockSuggestion({ QuotationCodeTable: { Data: [] } })).toBeNull();
    expect(parseStockSuggestion({ QuotationCodeTable: {} })).toBeNull();
    expect(parseStockSuggestion({})).toBeNull();
    expect(parseStockSuggestion(null)).toBeNull();
    expect(parseStockSuggestion('oops')).toBeNull();
    expect(parseStockSuggestion({ QuotationCodeTable: { Data: [{ Code: '600519' }] } })).toBeNull();
  });
});
