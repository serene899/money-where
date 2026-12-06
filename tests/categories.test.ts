import { describe, expect, it } from 'vitest';
import { ensureBuiltinCategories } from '../src/db';
import { archiveAccount, createAccount, deleteCategory, renameCategory } from '../src/lib/repo';
import { freshDb, HOUR, T0 } from './helpers';

describe('分类可编辑（v0.5.0：改名/删除/转移）', () => {
  it('删除未被使用的内置分类成功，重启补种（ensure）后不复活', async () => {
    const d = await freshDb();
    expect(await d.categories.get('wechat')).toBeTruthy();
    const r = await deleteCategory('wechat', d, T0);
    expect(r.moved).toBe(0);
    expect(await d.categories.get('wechat')).toBeUndefined();
    await ensureBuiltinCategories(d); // 模拟 App 重启时 main.tsx 的补种调用
    expect(await d.categories.get('wechat')).toBeUndefined(); // 墓碑生效，不复活
    expect(await d.categories.get('alipay')).toBeTruthy(); // 其他内置不受影响
  });

  it('删除使用中的分类：账户（含已归档）改归「其他」并逐个留 category_change 事件', async () => {
    const d = await freshDb();
    const a = await createAccount({ name: '虚构微信零钱', categoryId: 'wechat', currency: 'CNY', balance: '10' }, d, T0);
    const b = await createAccount({ name: '虚构微信旧账户', categoryId: 'wechat', currency: 'CNY', balance: '20' }, d, T0);
    await archiveAccount(b.id, d, T0 + HOUR);
    const r = await deleteCategory('wechat', d, T0 + 2 * HOUR);
    expect(r.moved).toBe(2);
    expect((await d.accounts.get(a.id))!.categoryId).toBe('other');
    expect((await d.accounts.get(b.id))!.categoryId).toBe('other');
    const evs = (await d.accountEvents.where('type').equals('category_change').toArray()).filter((e) => e.from === 'wechat' && e.to === 'other');
    expect(evs.map((e) => e.accountId).sort()).toEqual([a.id, b.id].sort());
    expect(await d.categories.get('wechat')).toBeUndefined();
  });

  it('删除「其他」被拒且分类保留', async () => {
    const d = await freshDb();
    await expect(deleteCategory('other', d)).rejects.toThrow('「其他」分类不能删除');
    expect(await d.categories.get('other')).toBeTruthy();
  });

  it('内置分类可改名', async () => {
    const d = await freshDb();
    await renameCategory('wechat', '微信钱包', d, T0);
    expect((await d.categories.get('wechat'))!.name).toBe('微信钱包');
  });
});
