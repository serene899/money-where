/**
 * OKX 适配器（多交易所架构的第一个适配器，见 exchanges/types.ts）。
 *
 * 本文件只负责 OKX 这一家：REST 签名、三个只读端点、响应解析、错误码→人话映射。
 * 落账/防接管/缓存/时机等平台无关逻辑在 exchanges/sync.ts，不要往这里放。
 *
 * 传输：浏览器直连 www.okx.com（OKX 对本站 Origin 回显 CORS 头、预检放行自有请求头，
 * 已在真实 Chrome 页面环境实测可读响应）；不经任何第三方代理。
 * 签名：Base64(HMAC-SHA256(secret, timestamp + method + requestPath + body))，WebCrypto 实现。
 */
import { compareDecimal, fromScaled } from '../decimal';
import { ExchangeSyncError, type ExchangeAdapter, type ExchangeBalance, type ExchangePosition, type ExchangeSnapshot } from './types';

export const OKX_API_BASE = 'https://www.okx.com';

/** 端点白名单：本适配器只允许请求这三个只读端点（测试会断言源码不含其它交易类路径） */
export const OKX_PATH_TRADING_BALANCE = '/api/v5/account/balance';
export const OKX_PATH_FUNDING_BALANCES = '/api/v5/asset/balances';
export const OKX_PATH_POSITIONS = '/api/v5/account/positions';
export const OKX_READONLY_PATHS = [OKX_PATH_TRADING_BALANCE, OKX_PATH_FUNDING_BALANCES, OKX_PATH_POSITIONS] as const;

/** OKX 交易账户（统一账户）的子账户标签；资金账户沿用既有标签「资金」 */
export const OKX_TRADING_SUB = '交易账户';
export const OKX_FUNDING_SUB = '资金';

// ---------- 签名 ----------

/** OKX 要求的时间戳：ISO8601 UTC 带毫秒，如 2020-12-08T09:08:57.715Z */
export function okxTimestamp(now: number): string {
  return new Date(now).toISOString();
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  return btoa(bin);
}

/**
 * OKX REST 签名：Base64(HMAC-SHA256(secret, timestamp + method + requestPath + body))。
 * 用 WebCrypto subtle（浏览器与 Node 18+ 都有）；secret 只作 HMAC 密钥导入，不出现在任何输出里。
 */
export async function okxSign(secret: string, timestamp: string, method: string, requestPath: string, body = ''): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(`${timestamp}${method}${requestPath}${body}`));
  return bytesToBase64(new Uint8Array(sig));
}

// ---------- 金额归一 ----------

/**
 * OKX 金额归一：OKX 返回的十进制字符串小数位可能超过本机 8 位定点精度，
 * 先按字符串四舍五入（远离零）到 8 位再走本机十进制口径；非法值返回 null（该行跳过）。
 */
export function okxDecimal(v: unknown): string | null {
  if (typeof v !== 'string' && typeof v !== 'number') return null;
  const s = String(v).trim();
  if (!/^-?\d+(\.\d+)?$/.test(s)) return null;
  const neg = s.startsWith('-');
  const body = neg ? s.slice(1) : s;
  const [intPart, frac = ''] = body.split('.');
  let scaled = BigInt(intPart || '0') * 100_000_000n + BigInt(frac.slice(0, 8).padEnd(8, '0') || '0');
  if (frac.length > 8 && frac[8] >= '5') scaled += 1n;
  return fromScaled(neg ? -scaled : scaled);
}

function ccyOf(v: unknown): string {
  return typeof v === 'string' ? v.trim().toUpperCase() : '';
}

// ---------- 响应解析（OKX 原始形状 → 归一形状） ----------

export interface OkxTradingBalance {
  ccy: string;
  /** 币种权益（已含持仓未实现盈亏）——落账口径 */
  eq: string;
  availBal: string;
  frozenBal: string;
}

export interface OkxFundingBalance {
  ccy: string;
  /** 资金账户余额——落账口径 */
  bal: string;
  availBal: string;
  frozenBal: string;
}

/** 解析交易账户余额：响应 data 是账户数组，每个账户的 details[] 才是分币种明细 */
export function parseOkxTradingBalances(data: unknown): OkxTradingBalance[] {
  const out: OkxTradingBalance[] = [];
  if (!Array.isArray(data)) return out;
  for (const item of data) {
    const details = (item as { details?: unknown } | null)?.details;
    if (!Array.isArray(details)) continue;
    for (const d of details) {
      const r = d as Record<string, unknown>;
      const ccy = ccyOf(r.ccy);
      const eq = okxDecimal(r.eq);
      if (!ccy || eq === null) continue;
      out.push({ ccy, eq, availBal: okxDecimal(r.availBal) ?? '0', frozenBal: okxDecimal(r.frozenBal) ?? '0' });
    }
  }
  return out;
}

/** 解析资金账户余额：响应 data 直接是分币种数组 */
export function parseOkxFundingBalances(data: unknown): OkxFundingBalance[] {
  const out: OkxFundingBalance[] = [];
  if (!Array.isArray(data)) return out;
  for (const d of data) {
    const r = d as Record<string, unknown>;
    const ccy = ccyOf(r.ccy);
    const bal = okxDecimal(r.bal);
    if (!ccy || bal === null) continue;
    out.push({ ccy, bal, availBal: okxDecimal(r.availBal) ?? '0', frozenBal: okxDecimal(r.frozenBal) ?? '0' });
  }
  return out;
}

/** 解析持仓：只保留持仓量非零的行（OKX 对已平仓品种可能返回 pos=0 的残行） */
export function parseOkxPositions(data: unknown): ExchangePosition[] {
  const out: ExchangePosition[] = [];
  if (!Array.isArray(data)) return out;
  for (const d of data) {
    const r = d as Record<string, unknown>;
    const instId = typeof r.instId === 'string' ? r.instId.trim() : '';
    const pos = okxDecimal(r.pos);
    if (!instId || pos === null || compareDecimal(pos, '0') === 0) continue;
    out.push({
      instId,
      instType: typeof r.instType === 'string' ? r.instType : '',
      posSide: typeof r.posSide === 'string' ? r.posSide : '',
      pos,
      avgPx: okxDecimal(r.avgPx) ?? '',
      markPx: okxDecimal(r.markPx) ?? '',
      upl: okxDecimal(r.upl) ?? '0',
      lever: typeof r.lever === 'string' ? r.lever : '',
      mgnMode: typeof r.mgnMode === 'string' ? r.mgnMode : '',
      ccy: ccyOf(r.ccy),
    });
  }
  return out;
}

// ---------- 网络请求（只读白名单） ----------

/** OKX 的鉴权类错误码（密钥/签名/口令/时间戳问题） */
const OKX_AUTH_CODES = new Set(['50101', '50102', '50105', '50111', '50113', '50119']);

async function okxGet(creds: Record<string, string>, path: (typeof OKX_READONLY_PATHS)[number], fetchFn: typeof fetch, now: number): Promise<unknown> {
  const timestamp = okxTimestamp(now);
  const sign = await okxSign(creds.secret ?? '', timestamp, 'GET', path);
  let res: Response;
  try {
    res = await fetchFn(`${OKX_API_BASE}${path}`, {
      method: 'GET',
      headers: {
        'OK-ACCESS-KEY': creds.apiKey ?? '',
        'OK-ACCESS-SIGN': sign,
        'OK-ACCESS-TIMESTAMP': timestamp,
        'OK-ACCESS-PASSPHRASE': creds.passphrase ?? '',
        'Content-Type': 'application/json',
      },
    });
  } catch {
    throw new ExchangeSyncError('network', '网络连接失败，没能连上 OKX；已有数据未改动，检查网络后点「立即同步」重试');
  }
  interface OkxEnvelope {
    code?: unknown;
    msg?: unknown;
    data?: unknown;
  }
  let json: OkxEnvelope | null = null;
  try {
    json = (await res.json()) as OkxEnvelope;
  } catch {
    json = null;
  }
  const code = typeof json?.code === 'string' ? json.code : '';
  if (res.status === 401 || res.status === 403 || OKX_AUTH_CODES.has(code)) {
    const clockHint = code === '50102' ? '（也可能是本机时间不准，请确认设备时间已自动同步）' : '';
    throw new ExchangeSyncError('auth', `密钥无效或权限不足：请确认 API Key 未过期、状态正常，且创建时只勾选了「读取」权限${clockHint}（OKX 错误码 ${code || res.status}）`);
  }
  if (!res.ok || code !== '0' || !json) {
    const msg = typeof json?.msg === 'string' && json.msg ? json.msg : `HTTP ${res.status}`;
    throw new ExchangeSyncError('api', `OKX 接口返回异常（${msg}）；已有数据未改动，请稍后重试`);
  }
  return json.data;
}

// ---------- 适配器 ----------

export const okxAdapter: ExchangeAdapter = {
  id: 'OKX',
  displayName: 'OKX',
  credentialFields: [
    { key: 'apiKey', label: 'API Key', secret: false, placeholder: 'OKX 创建的 API Key' },
    { key: 'secret', label: 'Secret Key', secret: true, placeholder: '只在创建时显示一次的 Secret' },
    { key: 'passphrase', label: 'Passphrase', secret: true, placeholder: '创建 Key 时你自己设的口令' },
  ],
  setupSteps: [
    '打开 OKX App 或官网，进入「API 管理」→「创建 API Key」。',
    '权限只勾选「读取」，绝对不要勾「交易」和「提币」——只读密钥就算泄露也动不了你的钱。',
    '设置一个 Passphrase（口令）并记牢，创建后把 API Key、Secret Key、Passphrase 三样填到下面。',
  ],
  async fetchSnapshot(creds, fetchFn, now): Promise<ExchangeSnapshot> {
    const [tradingRaw, fundingRaw, positionsRaw] = await Promise.all([
      okxGet(creds, OKX_PATH_TRADING_BALANCE, fetchFn, now),
      okxGet(creds, OKX_PATH_FUNDING_BALANCES, fetchFn, now),
      okxGet(creds, OKX_PATH_POSITIONS, fetchFn, now),
    ]);
    const balances: ExchangeBalance[] = [
      ...parseOkxTradingBalances(tradingRaw).map((t) => ({ sub: OKX_TRADING_SUB, ccy: t.ccy, balance: t.eq })),
      ...parseOkxFundingBalances(fundingRaw).map((f) => ({ sub: OKX_FUNDING_SUB, ccy: f.ccy, balance: f.bal })),
    ];
    return { balances, positions: parseOkxPositions(positionsRaw) };
  },
};
