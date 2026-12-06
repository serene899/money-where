import { MoneyDB } from '../src/db';

let n = 0;
/** 每个测试使用独立的内存 IndexedDB 数据库（fake-indexeddb） */
export async function freshDb(): Promise<MoneyDB> {
  const d = new MoneyDB(`test-db-${Date.now()}-${n++}`);
  await d.open();
  return d;
}

/** 固定的虚构时间：2026-11-01 10:00 (+08:00) */
export const T0 = new Date('2026-11-01T10:00:00+08:00').getTime();
export const HOUR = 3600_000;
export const DAY = 86400_000;
