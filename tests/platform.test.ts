import { describe, expect, it } from 'vitest';
import type { Account } from '../src/db';
import { backfillAccountPlatforms, PLATFORM_BACKFILL_KEY } from '../src/lib/platform';
import { freshDb, T0 } from './helpers';

function acc(id: string, name: string, extra: Partial<Account> = {}): Account {
  return {
    id,
    name,
    categoryId: 'exchange',
    currency: 'USD',
    balance: '1',
    balanceUpdatedAt: 100,
    note: '',
    archivedAt: null,
    createdAt: 1,
    updatedAt: 1,
    ...extra,
  };
}

describe('backfillAccountPlatforms（v0.8.3 存量回填）', () => {
  it('合成名解析回填、无平台名不回填、非交易所不动、已有字段不覆盖', async () => {
    const db = await freshDb();
    await db.accounts.bulkAdd([
      acc('a1', '交易所 · OKX · 现货 · BTC'),
      acc('a2', 'Hyperliquid'),
      acc('a3', '交易所 · Nevertheless · 现货 · USD'),
      acc('a4', '工资卡', { categoryId: 'bank' }),
      acc('a5', '交易所 · 币安 · 合约 · USDT', { platform: '手动标注' }),
    ]);
    const n = await backfillAccountPlatforms(db, T0);
    expect(n).toBe(2);
    expect((await db.accounts.get('a1'))!.platform).toBe('OKX');
    expect((await db.accounts.get('a2'))!.platform).toBeUndefined();
    expect((await db.accounts.get('a3'))!.platform).toBe('Nevertheless');
    expect((await db.accounts.get('a4'))!.platform).toBeUndefined();
    expect((await db.accounts.get('a5'))!.platform).toBe('手动标注');
    expect((await db.settings.get(PLATFORM_BACKFILL_KEY))?.value).toBe(true);
    db.close();
  });

  it('幂等且只跑一次：只写 platform，不动名字/余额/updatedAt；标记在则尊重用户之后的清空', async () => {
    const db = await freshDb();
    await db.accounts.add(acc('a1', '交易所 · OKX · 现货 · BTC'));
    await backfillAccountPlatforms(db, T0);
    const after1 = (await db.accounts.get('a1'))!;
    expect(after1.platform).toBe('OKX');
    expect(after1.name).toBe('交易所 · OKX · 现货 · BTC');
    expect(after1.balance).toBe('1');
    expect(after1.updatedAt).toBe(1);
    // 用户后来手动清空了 platform：标记已在，迁移不再回填
    await db.accounts.put({ ...after1, platform: undefined });
    const n2 = await backfillAccountPlatforms(db, T0 + 1000);
    expect(n2).toBe(0);
    expect((await db.accounts.get('a1'))!.platform).toBeUndefined();
    db.close();
  });
});
