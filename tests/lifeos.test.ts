import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { loadAll, type MoneyDB } from '../src/db';
import { jcs, sha256Hex } from '../src/lib/jcs';
import { buildExchange, contentHash, simulateImport, type ExchangeOptions, type ExchangeRecord } from '../src/lib/lifeos';
import { addCashflow, archiveAccount, createAccount, recordBalance, updateAccount, voidCashflow } from '../src/lib/repo';
import { DAY, freshDb, HOUR, T0 } from './helpers';

const PROGRAM = '/workspace/lifeos/program';
const hasProgram = existsSync(`${PROGRAM}/03-lifeos-exchange-v0.1.schema.json`) && existsSync(`${PROGRAM}/exchange/tooling/exlib.mjs`);

let d: MoneyDB;
const NOW = T0 + 3 * DAY; // 2026-11-04 10:00 +08:00
const OPTS: ExchangeOptions = {
  scopes: ['daily_total_snapshot', 'balance_change', 'cashflow_event'],
  includeNames: false,
  dateFrom: null,
  dateTo: null,
  grantedAt: NOW - 1000,
  deviceId: '0b1a2c3d-0000-4000-8000-00000000aa03',
  exportId: '7e0c0001-0000-4000-8000-00000000bb03',
  synthetic: true,
  timezone: 'Asia/Shanghai',
};
let lunchId = '';

beforeEach(async () => {
  d = await freshDb();
  const a = await createAccount({ name: '虚构储蓄卡', categoryId: 'bank', currency: 'CNY', balance: '1000' }, d, T0);
  const b = await createAccount({ name: '虚构美股', categoryId: 'stock', currency: 'USD', balance: '20.5' }, d, T0 + HOUR);
  await recordBalance(a.id, { balance: '880.2' }, d, T0 + DAY);
  await updateAccount(b.id, { categoryId: 'fund' }, d, T0 + DAY);
  await archiveAccount(b.id, d, T0 + 2 * DAY);
  const lunch = await addCashflow({ direction: 'expense', amount: '35.5', currency: 'CNY', title: '虚构午饭', occurredAt: T0 + DAY }, d, T0 + DAY);
  lunchId = lunch.id;
  await addCashflow({ direction: 'income', amount: '100', currency: 'CNY', title: '虚构收入', occurredAt: T0 + DAY }, d, T0 + DAY);
});

describe('JCS / SHA-256 与参考工具一致', () => {
  it('SHA-256 与 Node crypto 相同', () => {
    for (const s of ['', 'abc', '钱在哪', 'x'.repeat(1000)]) expect(sha256Hex(s)).toBe(createHash('sha256').update(s, 'utf8').digest('hex'));
  });
  it.skipIf(!hasProgram)('重算协议官方示例 example-03 的 contentHash 与 checksum 完全一致', () => {
    const ex = JSON.parse(readFileSync(`${PROGRAM}/exchange/examples/example-03-money-where.json`, 'utf8'));
    for (const r of ex.records) expect(contentHash(r)).toBe(r.contentHash);
    expect(sha256Hex(jcs(ex.records))).toBe(ex.manifest.checksum.value);
  });
});

describe('LIFEOS 交换文件 v0.1', () => {
  it('未授权不能导出', async () => {
    expect(() => buildExchange(({}) as never, { ...OPTS, scopes: [] }, {}, NOW)).toThrow('未授权');
  });

  it('信封字段符合协议', async () => {
    const { file, fileName } = buildExchange(await loadAll(d), OPTS, {}, NOW);
    expect(file.container).toBe('plain');
    expect(file.manifest).toMatchObject({
      format: 'lifeos-exchange',
      protocolVersion: '0.1.2',
      sourceApp: 'lifeos.money-where',
      appVersion: '0.13.11',
      scoringPolicy: 'facts-never-produce-scores',
      timezone: 'Asia/Shanghai',
      synthetic: true,
      consent: { grantedBy: 'user', transport: 'file', layers: ['fact'] },
      counts: { records: file.records.length, writes: file.records.length, voids: 0 },
    });
    expect(file.manifest.exportedAt).toMatch(/Z$/);
    expect(fileName).toBe('lifeos-exchange_lifeos.money-where_2026-11-04_7e0c0001.json');
  });

  it('每条记录：来源、敏感、事实层、UTC 时间、非负数值、余额减少用 direction 表示', async () => {
    const { file } = buildExchange(await loadAll(d), OPTS, {}, NOW);
    for (const r of file.records) {
      expect(r.sourceApp).toBe('lifeos.money-where');
      expect(r.sensitivity).toBe('sensitive');
      expect(r.layer).toBe('fact');
      expect(r.occurredAt).toMatch(/Z$/);
      expect(r.data!.value).toBeGreaterThanOrEqual(0);
      expect(r.contentHash).toBe(contentHash(r as unknown as Record<string, unknown>));
    }
    const json = JSON.stringify(file);
    expect(json).not.toMatch(/"value":-/);
    const dec = file.records.find((r) => r.sourceRecordType === 'balanceChange' && r.data!.direction === 'decrease')!;
    expect(dec.data).toMatchObject({ metricKey: 'x-balance-change-amount', value: 119.8, currency: 'CNY', direction: 'decrease' });
    const byType = file.records.reduce<Record<string, number>>((m, r) => ((m[r.data!.metricKey] = (m[r.data!.metricKey] ?? 0) + 1), m), {});
    // 快照：11-01 CNY+USD、11-02 CNY+USD、11-03 CNY（USD 账户 11-03 已删除）；今天 11-04 未结束不导出
    expect(byType).toEqual({ 'x-asset-snapshot-amount': 5, 'x-balance-change-amount': 3, spendAmount: 1, 'x-income-amount': 1 });
    const snap = file.records.find((r) => r.sourceRecordId === 'snapshot-2026-11-02-CNY')!;
    expect(snap.data!.value).toBe(880.2);
    expect(snap.occurredAt).toBe('2026-11-02T15:59:00.000Z');
  });

  it('绝不包含评分/评级字段', async () => {
    const json = JSON.stringify(buildExchange(await loadAll(d), OPTS, {}, NOW).file);
    expect(json).not.toMatch(/"[^"]*(score|rating|grade|rank|评分|评级)[^"]*"\s*:/i);
  });

  it('默认不含账户名称和收支事项名称', async () => {
    const json = JSON.stringify(buildExchange(await loadAll(d), OPTS, {}, NOW).file);
    expect(json).not.toContain('虚构储蓄卡');
    expect(json).not.toContain('虚构午饭');
    const named = JSON.stringify(buildExchange(await loadAll(d), { ...OPTS, includeNames: true }, {}, NOW).file);
    expect(named).toContain('虚构储蓄卡');
    expect(named).toContain('虚构午饭');
  });

  it('重复导出幂等：sourceRecordId、revision、contentHash 不变，接收方 0 新增', async () => {
    const r1 = buildExchange(await loadAll(d), OPTS, {}, NOW);
    const r2 = buildExchange(await loadAll(d), { ...OPTS, exportId: '7e0c0001-0000-4000-8000-00000000bb04' }, r1.ledger, NOW + HOUR);
    const key = (r: ExchangeRecord) => [r.sourceRecordId, r.sourceRevision, r.contentHash];
    expect(r2.file.records.map(key)).toEqual(r1.file.records.map(key));
    const recv = new Map<string, ExchangeRecord>();
    expect(simulateImport(recv, r1.file).added).toBe(r1.file.records.length);
    expect(simulateImport(recv, r2.file)).toEqual({ added: 0, revised: 0, skipped: r2.file.records.length, stale: 0, voided: 0 });
  });

  it('回填修正后 revision +1；旧文件被接收方判过期；作废的收支发送 void', async () => {
    const r1 = buildExchange(await loadAll(d), OPTS, {}, NOW);
    const acc = (await d.accounts.toArray()).find((x) => x.currency === 'CNY')!;
    await recordBalance(acc.id, { balance: '950', recordedAt: T0 + 2 * HOUR }, d, NOW);
    await voidCashflow(lunchId, d, NOW);
    const r2 = buildExchange(await loadAll(d), OPTS, r1.ledger, NOW + HOUR);
    const s1 = r2.file.records.find((r) => r.sourceRecordId === 'snapshot-2026-11-01-CNY')!;
    expect(s1.sourceRevision).toBe(2);
    expect(s1.data!.value).toBe(950);
    const v = r2.file.records.find((r) => r.sourceRecordId === lunchId)!;
    expect(v.op).toBe('void');
    expect(v.data).toBeUndefined();
    expect(r2.file.manifest.counts.voids).toBe(1);
    const recv = new Map<string, ExchangeRecord>();
    simulateImport(recv, r1.file);
    const res = simulateImport(recv, r2.file);
    expect(res.added).toBe(1); // 新回填的余额变化
    expect(res.voided).toBe(1);
    expect(res.revised).toBeGreaterThanOrEqual(2);
    expect(simulateImport(recv, r1.file).stale).toBeGreaterThanOrEqual(2);
  });

  it('无法按协议表达的数据会被跳过并列出原因（不静默丢弃）；0 变化用 direction=none；资产代码最多 8 位小数', async () => {
    const btc = await createAccount({ name: '虚构币', categoryId: 'exchange', currency: 'BTC', balance: '0.12345678', recordedAt: T0 }, d, T0);
    await createAccount({ name: '虚构信用卡', categoryId: 'other', currency: 'HKD', balance: '-10', recordedAt: T0 }, d, T0);
    await addCashflow({ direction: 'expense', amount: '5', currency: 'USDT', title: 'x', occurredAt: T0 }, d, T0);
    await recordBalance(btc.id, { balance: '0.12345678' }, d, T0 + HOUR); // 变化额 0
    const { file, skipped } = buildExchange(await loadAll(d), OPTS, {}, NOW);
    const btcChange = file.records.filter((r) => r.sourceRecordType === 'balanceChange' && r.data?.assetCode === 'BTC');
    expect(btcChange.some((r) => r.data!.value === 0.12345678 && r.data!.direction === 'increase')).toBe(true);
    expect(btcChange.some((r) => r.data!.value === 0 && r.data!.direction === 'none')).toBe(true);
    expect(file.records.some((r) => r.sourceRecordId === 'snapshot-2026-11-01-BTC' && r.data!.value === 0.12345678)).toBe(true);
    expect(skipped.some((s) => s.sourceRecordId === 'snapshot-2026-11-01-HKD' && s.reason.includes('净资产为负'))).toBe(true);
    expect(skipped.some((s) => s.reason.includes('ISO 4217'))).toBe(true);
    expect(file.records.some((r) => r.data?.currency === 'HKD' && r.data.direction === 'decrease' && r.data.value === 10)).toBe(true);
  });

  it('日期范围只导出范围内记录，并写入 consent', async () => {
    const { file } = buildExchange(await loadAll(d), { ...OPTS, dateFrom: '2026-11-02', dateTo: '2026-11-02' }, {}, NOW);
    expect(file.manifest.consent).toMatchObject({ dateFrom: '2026-11-02', dateTo: '2026-11-02' });
    expect(file.records.every((r) => r.occurredAt.startsWith('2026-11-01T16') || r.occurredAt.startsWith('2026-11-02'))).toBe(true);
  });

  it.skipIf(!hasProgram)('真实导出文件通过协议 Schema + 语义校验（官方 validate.mjs）', async () => {
    const acc = (await d.accounts.toArray()).find((x) => x.currency === 'CNY')!;
    await createAccount({ name: '虚构币', categoryId: 'exchange', currency: 'USDT', balance: '12.5', recordedAt: T0 }, d, T0);
    await recordBalance(acc.id, { balance: acc.balance, recordedAt: T0 + 3 * HOUR }, d, NOW); // 变化额 0 → direction none
    const r1 = buildExchange(await loadAll(d), OPTS, {}, NOW);
    await recordBalance(acc.id, { balance: '950', recordedAt: T0 + 2 * HOUR }, d, NOW);
    await voidCashflow(lunchId, d, NOW);
    const r2 = buildExchange(await loadAll(d), OPTS, r1.ledger, NOW + HOUR);
    const dir = mkdtempSync(join(tmpdir(), 'mw-ex-'));
    const f1 = join(dir, r1.fileName), f2 = join(dir, 'second-' + r2.fileName);
    writeFileSync(f1, JSON.stringify(r1.file, null, 2));
    writeFileSync(f2, JSON.stringify(r2.file, null, 2));
    const sample = '/tmp/money-where-exchange-v0.1.2-sample.json';
    writeFileSync(sample, JSON.stringify(r1.file, null, 2));
    const out = execFileSync('node', [`${PROGRAM}/exchange/tooling/validate.mjs`, f1, f2, sample], { encoding: 'utf8', cwd: `${PROGRAM}/exchange/tooling` });
    expect(out).toMatch(/PASS /);
    expect(out).not.toMatch(/^FAIL /m);
    // 反例：篡改金额后必须被拒
    const bad = structuredClone(r1.file);
    bad.records[0].data!.value = -1;
    const fb = join(dir, 'bad.json');
    writeFileSync(fb, JSON.stringify(bad));
    expect(() => execFileSync('node', [`${PROGRAM}/exchange/tooling/validate.mjs`, fb], { encoding: 'utf8', cwd: `${PROGRAM}/exchange/tooling`, stdio: 'pipe' })).toThrow();
  });
});
