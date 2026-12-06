/**
 * 股票代码 → 名称查询（v0.6.0，仅用于「添加账户 · 股票向导」自动带出名称，不做股价同步）。
 *
 * 数据源：东方财富 suggest 接口。该接口没有 CORS 头，浏览器 fetch 读不到，
 * 但它支持 JSONP（cb 参数），用动态 <script> + 唯一 window 回调加载。
 * 隐私边界：只把用户输入的股票代码发给该接口，别无其他数据。
 */

export interface StockSuggestion {
  /** 股票代码，如 '600519' / '00700' */
  code: string;
  /** 股票名称，如 '贵州茅台' */
  name: string;
  /** 市场/板块名（SecurityTypeName），如 '沪A' / '深A' / '港股' */
  market: string;
  /** 分类（Classify），如 'AStock' / 'HKStock' */
  classify: string;
  /** 行情 ID（QuoteID），如 '1.600519' / '116.00700' */
  quoteId: string;
}

interface SuggestRow {
  Code?: unknown;
  Name?: unknown;
  Classify?: unknown;
  SecurityTypeName?: unknown;
  QuoteID?: unknown;
}

/**
 * 解析 suggest 接口返回的 JSON（纯函数，可单测）。
 * 取数规则：优先 Classify==='AStock' 的第一条有效结果，其次任意有名称的第一条；都没有则 null。
 */
export function parseStockSuggestion(json: unknown): StockSuggestion | null {
  const data = (json as { QuotationCodeTable?: { Data?: unknown } } | null)?.QuotationCodeTable?.Data;
  if (!Array.isArray(data)) return null;
  const rows = data.filter((r): r is SuggestRow => !!r && typeof r === 'object');
  const toSuggestion = (r: SuggestRow): StockSuggestion | null => {
    const code = typeof r.Code === 'string' ? r.Code.trim() : typeof r.Code === 'number' ? String(r.Code) : '';
    const name = typeof r.Name === 'string' ? r.Name.trim() : '';
    if (!code || !name) return null;
    return {
      code,
      name,
      market: typeof r.SecurityTypeName === 'string' ? r.SecurityTypeName : '',
      classify: typeof r.Classify === 'string' ? r.Classify : '',
      quoteId: typeof r.QuoteID === 'string' ? r.QuoteID : '',
    };
  };
  for (const r of rows) {
    if (r.Classify === 'AStock') {
      const s = toSuggestion(r);
      if (s) return s;
    }
  }
  for (const r of rows) {
    const s = toSuggestion(r);
    if (s) return s;
  }
  return null;
}

/** 是否港股：市场名含「港」，或行情 ID 为港交所市场（116.） */
export function isHongKongStock(s: StockSuggestion): boolean {
  return s.market.includes('港') || s.quoteId.startsWith('116.');
}

const SUGGEST_API = 'https://searchapi.eastmoney.com/api/suggest/get';
const SUGGEST_TOKEN = 'D43BF722C8E33BDC906FB84D85E326E8';

let cbSeq = 0;

/**
 * JSONP 查询股票名称：动态插入 <script>，以唯一 window 回调收数据。
 * 查不到、网络失败或超时（默认 10s）时返回 null（调用方据此提示但不阻止手填）；结束时清理 script 与回调。
 */
export function fetchStockSuggestion(code: string, timeoutMs = 10_000): Promise<StockSuggestion | null> {
  const input = (code ?? '').trim();
  if (!input) return Promise.resolve(null);
  return new Promise((resolve) => {
    const cbName = `__mw_suggest_${Date.now()}_${++cbSeq}`;
    const w = window as unknown as Record<string, unknown>;
    const script = document.createElement('script');
    let done = false;
    const cleanup = () => {
      delete w[cbName];
      script.remove();
    };
    const finish = (v: StockSuggestion | null) => {
      if (done) return;
      done = true;
      window.clearTimeout(timer);
      cleanup();
      resolve(v);
    };
    const timer = window.setTimeout(() => finish(null), timeoutMs);
    w[cbName] = (data: unknown) => {
      try {
        finish(parseStockSuggestion(data));
      } catch {
        finish(null);
      }
    };
    script.onerror = () => finish(null);
    script.src = `${SUGGEST_API}?input=${encodeURIComponent(input)}&type=14&token=${SUGGEST_TOKEN}&cb=${cbName}`;
    document.head.appendChild(script);
  });
}
