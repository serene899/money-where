import { beforeEach, describe, expect, it } from 'vitest';
import type { MoneyDB } from '../src/db';
import { addCategory, archiveAccount, createAccount, deleteCategory, recordBalance, restoreAccount, updateAccount, ValidationError } from '../src/lib/repo';
import { currentHoldings, totalsByCurrency } from '../src/lib/calc';
import { freshDb, HOUR, T0 } from './helpers';

let d: MoneyDB;
beforeEach(async () => {
  d = await freshDb();
});

describe('账户新增', () => {
  it('初始化 9 个内置分类', async () => {
    const cats = await d.categories.orderBy('order').toArray();
    expect(cats.map((c) => c.name)).toEqual(['现金', '银行卡', '微信', '支付宝', '数字人民币', '基金', '股票', '交易所', '其他']);
  });

  it('新增账户包含全部字段，并写入初始余额记录和创建事件', async () => {
    const a = await createAccount({ name: '测试银行储蓄卡', categoryId: 'bank', currency: 'cny', balance: '12,345.67', note: '虚构' }, d, T0);
    expect(a).toMatchObject({ name: '测试银行储蓄卡', categoryId: 'bank', currency: 'CNY', balance: '12345.67', note: '虚构', balanceUpdatedAt: T0, archivedAt: null });
    const recs = await d.balanceRecords.where('accountId').equals(a.id).toArray();
    expect(recs).toHaveLength(1);
    expect(recs[0]).toMatchObject({ kind: 'initial', balance: '12345.67', previousBalance: '0', delta: '12345.67' });
    const evs = await d.accountEvents.where('accountId').equals(a.id).toArray();
    expect(evs.map((e) => e.type)).toEqual(['create']);
  });

  it('非法输入被拒绝', async () => {
    await expect(createAccount({ name: '  ', categoryId: 'cash', currency: 'CNY', balance: '1' }, d)).rejects.toBeInstanceOf(ValidationError);
    await expect(createAccount({ name: 'A', categoryId: 'cash', currency: 'CNY', balance: '1.2.3' }, d)).rejects.toBeInstanceOf(ValidationError);
    await expect(createAccount({ name: 'A', categoryId: 'cash', currency: 'CNY', balance: '1.123456789' }, d)).rejects.toBeInstanceOf(ValidationError);
    await expect(createAccount({ name: 'A', categoryId: 'cash', currency: '人民币', balance: '1' }, d)).rejects.toBeInstanceOf(ValidationError);
    await expect(createAccount({ name: 'A', categoryId: 'nope', currency: 'CNY', balance: '1' }, d)).rejects.toBeInstanceOf(ValidationError);
    expect(await d.accounts.count()).toBe(0);
    expect(await d.balanceRecords.count()).toBe(0);
  });

  it('支持自定义分类', async () => {
    const c = await addCategory('公积金', d);
    const a = await createAccount({ name: '虚构公积金', categoryId: c.id, currency: 'CNY', balance: '5000' }, d);
    expect(a.categoryId).toBe(c.id);
    await expect(addCategory('公积金', d)).rejects.toThrow('分类已存在');
    // v0.5.0 起删除改为「先转移后删除」：使用中的分类可删，账户改归「其他」；内置分类也可删
    const moved = await deleteCategory(c.id, d);
    expect(moved.moved).toBe(1);
    expect((await d.accounts.get(a.id))!.categoryId).toBe('other');
    await deleteCategory('cash', d);
    expect(await d.categories.get('cash')).toBeUndefined();
    const unused = await addCategory('临时', d);
    await deleteCategory(unused.id, d);
    expect(await d.categories.get(unused.id)).toBeUndefined();
  });
});

describe('账户修改', () => {
  it('修改名称/分类/备注会记录事件，币种不变', async () => {
    const a = await createAccount({ name: '旧名', categoryId: 'wechat', currency: 'CNY', balance: '100' }, d, T0);
    const b = await updateAccount(a.id, { name: '新名', categoryId: 'alipay', note: '备注' }, d, T0 + HOUR);
    expect(b).toMatchObject({ name: '新名', categoryId: 'alipay', note: '备注', currency: 'CNY', balance: '100', updatedAt: T0 + HOUR });
    const types = (await d.accountEvents.where('accountId').equals(a.id).toArray()).map((e) => e.type).sort();
    expect(types).toEqual(['category_change', 'create', 'note_change', 'rename']);
    // 无变化不产生事件
    await updateAccount(a.id, { name: '新名' }, d, T0 + 2 * HOUR);
    expect(await d.accountEvents.where('accountId').equals(a.id).count()).toBe(4);
  });

  it('修改余额追加不可变记录，并更新当前余额与最后更新时间', async () => {
    const a = await createAccount({ name: '虚构支付宝', categoryId: 'alipay', currency: 'CNY', balance: '100.10' }, d, T0);
    const r = await recordBalance(a.id, { balance: '80.05', note: '消费' }, d, T0 + HOUR);
    expect(r).toMatchObject({ previousBalance: '100.1', delta: '-20.05', balance: '80.05', kind: 'update' });
    const acc = (await d.accounts.get(a.id))!;
    expect(acc.balance).toBe('80.05');
    expect(acc.balanceUpdatedAt).toBe(T0 + HOUR);
    expect(await d.balanceRecords.where('accountId').equals(a.id).count()).toBe(2);
  });

  it('回填过去时间的余额不会覆盖最新余额', async () => {
    const a = await createAccount({ name: '虚构现金', categoryId: 'cash', currency: 'CNY', balance: '10' }, d, T0);
    await recordBalance(a.id, { balance: '30' }, d, T0 + 2 * HOUR);
    const back = await recordBalance(a.id, { balance: '20', recordedAt: T0 + HOUR }, d, T0 + 3 * HOUR);
    expect(back.previousBalance).toBe('10');
    const acc = (await d.accounts.get(a.id))!;
    expect(acc.balance).toBe('30');
    expect(acc.balanceUpdatedAt).toBe(T0 + 2 * HOUR);
  });

  it('不允许未来时间', async () => {
    const a = await createAccount({ name: 'X', categoryId: 'cash', currency: 'CNY', balance: '1' }, d, T0);
    await expect(recordBalance(a.id, { balance: '2', recordedAt: T0 + 10 * HOUR }, d, T0)).rejects.toThrow('不能晚于现在');
  });
});

describe('账户删除（归档）', () => {
  it('删除后不计入总资产，但账户与历史记录全部保留，可恢复', async () => {
    const a = await createAccount({ name: '虚构股票账户', categoryId: 'stock', currency: 'CNY', balance: '1000' }, d, T0);
    const b = await createAccount({ name: '虚构基金', categoryId: 'fund', currency: 'CNY', balance: '500' }, d, T0);
    await recordBalance(a.id, { balance: '1200' }, d, T0 + HOUR);
    await archiveAccount(a.id, d, T0 + 2 * HOUR);

    const accs = await d.accounts.toArray();
    expect(accs).toHaveLength(2);
    expect(accs.find((x) => x.id === a.id)!.archivedAt).toBe(T0 + 2 * HOUR);
    expect(await d.balanceRecords.where('accountId').equals(a.id).count()).toBe(2);
    expect(fromTotal(accs)).toBe(50000000000n); // 500.00

    await expect(recordBalance(a.id, { balance: '1' }, d, T0 + 3 * HOUR)).rejects.toThrow('归档');
    await restoreAccount(a.id, d, T0 + 4 * HOUR);
    expect(fromTotal(await d.accounts.toArray())).toBe(170000000000n); // 1700.00
    const types = (await d.accountEvents.where('accountId').equals(a.id).sortBy('at')).map((e) => e.type);
    expect(types).toEqual(['create', 'archive', 'restore']);
    expect(b.id).toBeTruthy();
  });
});

describe('补录历史余额：记录链重算（v0.8.1，Bug-1 回归）', () => {
  it('补录过去余额后，后继记录的 previousBalance/delta 被重算，当前余额不变、不新增多余记录', async () => {
    const a = await createAccount({ name: '虚构链条账户', categoryId: 'bank', currency: 'CNY', balance: '1000', recordedAt: T0 }, d, T0);
    await recordBalance(a.id, { balance: '1200', recordedAt: T0 + 2 * HOUR }, d, T0 + 2 * HOUR);
    // 补录一条生效时间在中间的记录（审计复现场景）
    const backfilled = await recordBalance(a.id, { balance: '1100', recordedAt: T0 + HOUR, note: '补录' }, d, T0 + 3 * HOUR);
    expect(backfilled).toMatchObject({ balance: '1100', previousBalance: '1000', delta: '100' });

    const recs = (await d.balanceRecords.where('accountId').equals(a.id).toArray()).sort((x, y) => x.recordedAt - y.recordedAt);
    expect(recs).toHaveLength(3); // 没有重复生成
    expect(recs.map((r) => [r.balance, r.previousBalance, r.delta])).toEqual([
      ['1000', '0', '1000'],
      ['1100', '1000', '100'],
      ['1200', '1100', '100'], // 修复前这里是 prev 1000 / Δ200
    ]);
    // 事实字段不被篡改：时间、备注、kind 原样
    expect(recs[2]).toMatchObject({ recordedAt: T0 + 2 * HOUR, kind: 'update' });
    expect(recs[1].note).toBe('补录');
    // 当前余额仍由最新一条记录派生，不被补录改动
    expect((await d.accounts.get(a.id))!.balance).toBe('1200');
    expect((await d.accounts.get(a.id))!.balanceUpdatedAt).toBe(T0 + 2 * HOUR);
  });

  it('多次乱序补录后整条链保持一致（每条 delta = 本条 − 相邻上一条）', async () => {
    const a = await createAccount({ name: '虚构乱序账户', categoryId: 'bank', currency: 'CNY', balance: '100', recordedAt: T0 }, d, T0);
    await recordBalance(a.id, { balance: '400', recordedAt: T0 + 3 * HOUR }, d, T0 + 3 * HOUR);
    await recordBalance(a.id, { balance: '250', recordedAt: T0 + HOUR }, d, T0 + 4 * HOUR);
    await recordBalance(a.id, { balance: '300', recordedAt: T0 + 2 * HOUR }, d, T0 + 5 * HOUR);
    const recs = (await d.balanceRecords.where('accountId').equals(a.id).toArray()).sort((x, y) => x.recordedAt - y.recordedAt || x.createdAt - y.createdAt);
    expect(recs.map((r) => [r.balance, r.previousBalance, r.delta])).toEqual([
      ['100', '0', '100'],
      ['250', '100', '150'],
      ['300', '250', '50'],
      ['400', '300', '100'],
    ]);
    expect((await d.accounts.get(a.id))!.balance).toBe('400');
  });

  it('补录到已有记录同一时刻：按稳定排序（recordedAt→createdAt→id）成链，不丢不重', async () => {
    const a = await createAccount({ name: '虚构同时刻账户', categoryId: 'bank', currency: 'CNY', balance: '100', recordedAt: T0 }, d, T0);
    await recordBalance(a.id, { balance: '150', recordedAt: T0 }, d, T0 + HOUR); // 与初始记录同一生效时间、更晚录入
    const recs = await d.balanceRecords.where('accountId').equals(a.id).toArray();
    expect(recs).toHaveLength(2);
    const second = recs.find((r) => r.kind === 'update')!;
    expect(second).toMatchObject({ previousBalance: '100', delta: '50' });
    expect((await d.accounts.get(a.id))!.balance).toBe('150');
  });
});

function fromTotal(accs: Parameters<typeof currentHoldings>[0]): bigint {
  const t = totalsByCurrency(currentHoldings(accs));
  return t.find((x) => x.currency === 'CNY')?.total ?? 0n;
}

describe('platform 字段的建户与编辑（v0.8.3）', () => {
  it('建户写入 platform（去空白）；不传则字段不存在', async () => {
    const a = await createAccount({ name: '交易所 · Nevertheless · 现货 · USD', categoryId: 'exchange', currency: 'USD', balance: '10', platform: ' Nevertheless ' }, d, T0);
    expect((await d.accounts.get(a.id))!.platform).toBe('Nevertheless');
    const b = await createAccount({ name: '现金钱包', categoryId: 'cash', currency: 'CNY', balance: '1' }, d, T0);
    expect((await d.accounts.get(b.id))!.platform).toBeUndefined();
  });
  it('编辑可设置与清空 platform，且不产生余额记录', async () => {
    const a = await createAccount({ name: 'Hyperliquid', categoryId: 'exchange', currency: 'USD', balance: '10' }, d, T0);
    await updateAccount(a.id, { platform: 'Hyperliquid' }, d, T0 + HOUR);
    expect((await d.accounts.get(a.id))!.platform).toBe('Hyperliquid');
    await updateAccount(a.id, { platform: '' }, d, T0 + 2 * HOUR);
    expect((await d.accounts.get(a.id))!.platform).toBeUndefined();
    expect(await d.balanceRecords.count()).toBe(1); // 只有建户首笔
  });
});
