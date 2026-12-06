import 'fake-indexeddb/auto';
/** 生成一份虚构的 v0.1.2 交换文件，供官方 validate.mjs 校验（不是用户数据）。 */
import { writeFileSync } from 'node:fs';
import { MoneyDB, loadAll } from '../src/db';
import { buildExchange } from '../src/lib/lifeos';
import { addCashflow, createAccount, recordBalance, voidCashflow } from '../src/lib/repo';

const T0 = new Date('2026-11-01T10:00:00+08:00').getTime();
const DAY = 86400_000;
const HOUR = 3600_000;
const NOW = T0 + 3 * DAY;

const d = new MoneyDB(`sample-${Date.now()}`);
await d.open();
const a = await createAccount({ name: '虚构储蓄卡', categoryId: 'bank', currency: 'CNY', balance: '1000' }, d, T0);
await createAccount({ name: '虚构美股', categoryId: 'stock', currency: 'USD', balance: '20.5' }, d, T0 + HOUR);
await recordBalance(a.id, { balance: '880.2' }, d, T0 + DAY);
await recordBalance(a.id, { balance: '880.2' }, d, T0 + DAY + HOUR); // 变化额 0 → direction none
await createAccount({ name: '虚构币', categoryId: 'exchange', currency: 'USDT', balance: '12.5' }, d, T0);
const lunch = await addCashflow({ direction: 'expense', amount: '35.5', currency: 'CNY', title: '虚构午饭', occurredAt: T0 + DAY }, d, T0 + DAY);
await addCashflow({ direction: 'income', amount: '100', currency: 'CNY', title: '虚构收入', occurredAt: T0 + DAY }, d, T0 + DAY);
await voidCashflow(lunch.id, d, NOW); // 尚未进台账，本批不会发出 void

const first = buildExchange(
  await loadAll(d),
  {
    scopes: ['daily_total_snapshot', 'balance_change', 'cashflow_event'],
    includeNames: false,
    dateFrom: null,
    dateTo: null,
    grantedAt: NOW - 1000,
    deviceId: '0b1a2c3d-0000-4000-8000-00000000aa03',
    exportId: '7e0c0001-0000-4000-8000-00000000bb03',
    synthetic: true,
    timezone: 'Asia/Shanghai',
  },
  {},
  NOW,
);
await voidCashflow(lunch.id, d, NOW); // already voided
const out = process.argv[2] || '/tmp/money-where-exchange-v0.1.2-sample.json';
writeFileSync(out, JSON.stringify(first.file, null, 2));
console.log(`wrote ${out} records=${first.file.records.length} skipped=${first.skipped.length} protocol=${first.file.manifest.protocolVersion}`);
await d.delete();
