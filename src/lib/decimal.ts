/**
 * 精确十进制金额工具。
 * 所有金额以「十进制字符串」存储，计算时转为 BigInt（固定 8 位小数精度），
 * 杜绝浮点误差（例如 0.1 + 0.2 = 0.30000000000000004）。
 */
export const SCALE = 8;
const FACTOR = 10n ** BigInt(SCALE);

export class DecimalError extends Error {}

/** 规范化用户输入：去空格、千分位逗号、全角符号。返回 null 表示非法。 */
export function normalizeDecimal(input: string): string | null {
  if (typeof input !== 'string') return null;
  let s = input.trim().replace(/[,，\s]/g, '').replace(/[－—]/g, '-').replace(/[．。]/g, '.');
  if (s.startsWith('+')) s = s.slice(1);
  if (!/^-?\d+(\.\d+)?$/.test(s) && !/^-?\.\d+$/.test(s)) return null;
  if (/^-?\./.test(s)) s = s.replace('.', '0.');
  const neg = s.startsWith('-');
  if (neg) s = s.slice(1);
  let [intPart, frac = ''] = s.split('.');
  if (frac.length > SCALE) return null;
  intPart = intPart.replace(/^0+(?=\d)/, '');
  frac = frac.replace(/0+$/, '');
  const body = frac ? `${intPart}.${frac}` : intPart;
  if (body === '0') return '0';
  return neg ? `-${body}` : body;
}

export function isValidDecimal(input: string): boolean {
  return normalizeDecimal(input) !== null;
}

/** 十进制字符串 -> 放大 10^8 的 BigInt */
export function toScaled(input: string): bigint {
  const n = normalizeDecimal(input);
  if (n === null) throw new DecimalError(`非法金额: ${input}`);
  const neg = n.startsWith('-');
  const s = neg ? n.slice(1) : n;
  const [i, f = ''] = s.split('.');
  const v = BigInt(i) * FACTOR + BigInt((f + '0'.repeat(SCALE)).slice(0, SCALE));
  return neg ? -v : v;
}

/** 放大 BigInt -> 规范十进制字符串（去尾零） */
export function fromScaled(v: bigint): string {
  const neg = v < 0n;
  const a = neg ? -v : v;
  const i = a / FACTOR;
  const f = (a % FACTOR).toString().padStart(SCALE, '0').replace(/0+$/, '');
  const body = f ? `${i}.${f}` : `${i}`;
  return neg && body !== '0' ? `-${body}` : body;
}

export function addDecimals(...values: string[]): string {
  return fromScaled(values.reduce((acc, v) => acc + toScaled(v), 0n));
}

export function subDecimals(a: string, b: string): string {
  return fromScaled(toScaled(a) - toScaled(b));
}

/** 乘法（用于汇率换算），四舍五入（远离零）到 8 位 */
export function mulScaled(a: bigint, b: bigint): bigint {
  const p = a * b;
  const neg = p < 0n;
  const ap = neg ? -p : p;
  let q = ap / FACTOR;
  if ((ap % FACTOR) * 2n >= FACTOR) q += 1n;
  return neg ? -q : q;
}

/** 百分比（保留 1 位小数，四舍五入），part/whole */
export function percent(part: bigint, whole: bigint): string {
  if (whole === 0n) return '0.0';
  const num = part * 1000n;
  const neg = (num < 0n) !== (whole < 0n);
  const an = num < 0n ? -num : num;
  const aw = whole < 0n ? -whole : whole;
  const pm = (an * 2n + aw) / (aw * 2n); // 千分比，四舍五入
  const s = `${pm / 10n}.${pm % 10n}`;
  return neg && pm !== 0n ? `-${s}` : s;
}

const CENT_SCALED = 1_000_000n; // 10^(SCALE-2)：一分钱的 scaled 值

/** 四舍五入（远离零）到分（2 位小数），scaled 层实现：钱的金额一律到分，派生金额落库前先过这里 */
export function roundToCentsScaled(v: bigint): bigint {
  const neg = v < 0n;
  const a = neg ? -v : v;
  let q = a / CENT_SCALED;
  if ((a % CENT_SCALED) * 2n >= CENT_SCALED) q += 1n;
  return (neg ? -q : q) * CENT_SCALED;
}

/** 四舍五入（远离零）到分（2 位小数）：如 9.22999997 → 9.23 */
export function roundToCents(value: string): string {
  return fromScaled(roundToCentsScaled(toScaled(value)));
}

/** 显示用：四舍五入（远离零）到 2 位小数再格式化。仅用于派生统计（如今日收益）的展示，不改变存储精度。 */
export function formatAmountRounded(value: string): string {
  return formatAmount(fromScaled(roundToCentsScaled(toScaled(value))));
}

/** 显示格式：千分位 + 至少 2 位小数（最多保留原有精度） */
export function formatAmount(value: string | bigint, minFrac = 2): string {
  const s = typeof value === 'bigint' ? fromScaled(value) : normalizeDecimal(value) ?? value;
  const neg = s.startsWith('-');
  const body = neg ? s.slice(1) : s;
  const [i, f = ''] = body.split('.');
  const intFmt = i.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const frac = f.padEnd(minFrac, '0');
  return `${neg ? '-' : ''}${intFmt}${frac ? '.' + frac : ''}`;
}

export function compareDecimal(a: string, b: string): number {
  const d = toScaled(a) - toScaled(b);
  return d === 0n ? 0 : d > 0n ? 1 : -1;
}

/** 加密货币币种：单位本身即计价标的，余额不按「分」取整（与交易所向导的币种预设一致） */
export const CRYPTO_CURRENCIES: ReadonlySet<string> = new Set(['USDT', 'BTC', 'ETH', 'USDC', 'SOL', 'BNB']);

export function isCryptoCurrency(currency: string): boolean {
  return CRYPTO_CURRENCIES.has((currency ?? '').trim().toUpperCase());
}

/** 金额显示的统一口径：法币一律 2 位（分）；加密货币保留全精度（0.005 BTC 取整到分就归零了） */
export function formatMoney(value: string | bigint, currency: string): string {
  if (isCryptoCurrency(currency)) return formatAmount(value);
  return formatAmountRounded(typeof value === 'bigint' ? fromScaled(value) : value);
}
