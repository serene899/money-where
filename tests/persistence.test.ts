import { describe, expect, it } from 'vitest';
import { MoneyDB } from '../src/db';
import { archiveAccount, createAccount, recordBalance, updateAccount } from '../src/lib/repo';
import { T0, HOUR } from './helpers';

describe('本地持久化（模拟刷新：关闭后重开同一数据库）', () => {
  it('新增账户关闭再打开后，账户和初始余额仍在', async () => {
    const name = `persist-db-${Date.now()}-add`;
    const d1 = new MoneyDB(name);
    await d1.open();
    const a = await createAccount(
      { name: '虚构微信零钱', categoryId: 'wechat', currency: 'CNY', balance: '128.50', note: '刷新测试' },
      d1,
      T0,
    );
    const id = a.id;
    d1.close();

    const d2 = new MoneyDB(name);
    await d2.open();
    const acc = await d2.accounts.get(id);
    expect(acc).toMatchObject({
      name: '虚构微信零钱',
      balance: '128.5',
      currency: 'CNY',
      note: '刷新测试',
      archivedAt: null,
    });
    const recs = await d2.balanceRecords.where('accountId').equals(id).toArray();
    expect(recs).toHaveLength(1);
    expect(recs[0]).toMatchObject({ kind: 'initial', balance: '128.5' });
    d2.close();
  });

  it('编辑名称、更新余额、删除（归档）后重开，状态保持且历史仍在', async () => {
    const name = `persist-db-${Date.now()}-edit`;
    const d1 = new MoneyDB(name);
    await d1.open();
    const a = await createAccount({ name: '虚构招行储蓄卡', categoryId: 'bank', currency: 'CNY', balance: '5000' }, d1, T0);
    await updateAccount(a.id, { name: '虚构招行储蓄卡（已改名）' }, d1, T0 + HOUR);
    await recordBalance(a.id, { balance: '4800.25', note: '虚构支出' }, d1, T0 + 2 * HOUR);
    await archiveAccount(a.id, d1, T0 + 3 * HOUR);
    d1.close();

    const d2 = new MoneyDB(name);
    await d2.open();
    const acc = (await d2.accounts.get(a.id))!;
    expect(acc.name).toBe('虚构招行储蓄卡（已改名）');
    expect(acc.balance).toBe('4800.25');
    expect(acc.archivedAt).toBe(T0 + 3 * HOUR);
    expect(await d2.balanceRecords.where('accountId').equals(a.id).count()).toBe(2);
    expect((await d2.accountEvents.where('accountId').equals(a.id).toArray()).map((e) => e.type).sort()).toEqual([
      'archive',
      'create',
      'rename',
    ]);
    d2.close();
  });
});
