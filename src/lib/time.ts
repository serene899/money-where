/** 时间工具：内部统一存毫秒时间戳；对外输出带时区偏移的 ISO 8601。 */
const pad = (n: number, w = 2) => String(Math.abs(n)).padStart(w, '0');

/** 例：2026-11-11T09:30:00.000+08:00（使用设备本地时区） */
export function toIsoWithOffset(ms: number): string {
  const d = new Date(ms);
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    `T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}` +
    `${sign}${pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`
  );
}

/** 本地日期键 YYYY-MM-DD */
export function dayKey(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** 本地日的最后一毫秒 */
export function endOfDay(day: string): number {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(y, m - 1, d + 1, 0, 0, 0, 0).getTime() - 1;
}

export function startOfDay(day: string): number {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(y, m - 1, d, 0, 0, 0, 0).getTime();
}

/** 枚举 [from, to] 之间的本地日期 */
export function daysBetween(fromDay: string, toDay: string): string[] {
  const out: string[] = [];
  const [y, m, d] = fromDay.split('-').map(Number);
  const cur = new Date(y, m - 1, d);
  for (let i = 0; i < 20000; i++) {
    const k = dayKey(cur.getTime());
    if (k > toDay) break;
    out.push(k);
    cur.setDate(cur.getDate() + 1);
  }
  return out;
}

/** <input type="datetime-local"> 的值 */
export function toDatetimeLocal(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function fromDatetimeLocal(v: string): number {
  const t = new Date(v).getTime();
  if (Number.isNaN(t)) throw new Error('时间格式不正确');
  return t;
}

export function formatDateTime(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function relativeTime(ms: number, now = Date.now()): string {
  const diff = now - ms;
  const day = 86400000;
  if (diff < 60000) return '刚刚';
  if (diff < 3600000) return `${Math.floor(diff / 60000)} 分钟前`;
  if (diff < day) return `${Math.floor(diff / 3600000)} 小时前`;
  if (diff < 30 * day) return `${Math.floor(diff / day)} 天前`;
  return formatDateTime(ms).slice(0, 10);
}
