import { describe, expect, it } from 'vitest';
import { getSetting } from '../src/lib/repo';
import {
  deleteWizardListItem,
  effectiveWizardList,
  getWizardListOverride,
  isWizardListDirty,
  parseWizardListOverride,
  rememberWizardListValue,
  renameWizardListItem,
  resetWizardList,
  WIZARD_LIST_DEFS,
  WIZARD_LIST_IDS,
  wizardListKey,
} from '../src/lib/wizardLists';
import { freshDb } from './helpers';

describe('出厂清单与有效清单（v0.8.3）', () => {
  it('无调整时有效清单 = 出厂清单（平台短名与历史拼名口径一致）', () => {
    const empty = parseWizardListOverride(null);
    expect(effectiveWizardList('exchangePlatforms', empty).map((i) => i.name)).toEqual(['币安', 'OKX', 'Gate.io', 'Coinbase', 'Bybit', 'Bitget', 'Kraken', 'HTX', 'KuCoin', 'MEXC']);
    // v0.10.0：子账户出厂清单新增「交易账户」（OKX 同步拼名用），插在「现货」之后
    expect(effectiveWizardList('exchangeSubs', empty).map((i) => i.name)).toEqual(['现货', '交易账户', '合约', '资金', '策略']);
    expect(effectiveWizardList('cardTypes', empty).map((i) => i.name)).toEqual(['借记卡', '信用卡']);
    expect(isWizardListDirty(empty)).toBe(false);
  });
  it('坏数据解析回退为空调整', () => {
    expect(parseWizardListOverride('x')).toEqual({ added: [], renamed: {}, deleted: [] });
    expect(parseWizardListOverride({ added: [{ id: 1, name: 'x' }], renamed: { a: 2 }, deleted: [3] })).toEqual({ added: [], renamed: {}, deleted: [] });
  });
});

describe('记住自定义值', () => {
  it('新值入清单且重新读取设置后仍在（持久化）', async () => {
    const db = await freshDb();
    await rememberWizardListValue('exchangePlatforms', 'Nevertheless', db);
    const o = await getWizardListOverride('exchangePlatforms', db);
    expect(effectiveWizardList('exchangePlatforms', o).map((i) => i.name)).toContain('Nevertheless');
    // 模拟重启：直接从 settings 原始值再解析
    const raw = await getSetting(wizardListKey('exchangePlatforms'), null, db);
    expect(effectiveWizardList('exchangePlatforms', parseWizardListOverride(raw)).some((i) => i.name === 'Nevertheless')).toBe(true);
    db.close();
  });
  it('已在清单里的值不重复记；币种归一为大写', async () => {
    const db = await freshDb();
    await rememberWizardListValue('exchangeCoins', 'doge', db);
    await rememberWizardListValue('exchangeCoins', 'DOGE', db);
    await rememberWizardListValue('exchangeCoins', 'USDT', db);
    const o = await getWizardListOverride('exchangeCoins', db);
    const names = effectiveWizardList('exchangeCoins', o).map((i) => i.name);
    expect(names.filter((n) => n === 'DOGE')).toHaveLength(1);
    expect(o.added).toHaveLength(1);
    expect(isWizardListDirty(o)).toBe(true);
    db.close();
  });
  it('记住一个被删内置项的出厂名 = 复活它，而不是新增重复项', async () => {
    const db = await freshDb();
    await deleteWizardListItem('exchangeSubs', '策略', db);
    expect(effectiveWizardList('exchangeSubs', await getWizardListOverride('exchangeSubs', db)).map((i) => i.name)).not.toContain('策略');
    await rememberWizardListValue('exchangeSubs', '策略', db);
    const o = await getWizardListOverride('exchangeSubs', db);
    expect(effectiveWizardList('exchangeSubs', o).map((i) => i.name)).toContain('策略');
    expect(o.added).toHaveLength(0);
    db.close();
  });
});

describe('改名', () => {
  it('改名内置项后有效清单用新名，且改名记录以 id 为键持久', async () => {
    const db = await freshDb();
    const name = await renameWizardListItem('cardBanks', '招商银行', '招行', db);
    expect(name).toBe('招行');
    const o = await getWizardListOverride('cardBanks', db);
    expect(o.renamed).toEqual({ 招商银行: '招行' });
    expect(effectiveWizardList('cardBanks', o).map((i) => i.name)).toContain('招行');
    // 改回出厂名 = 清掉改名记录
    await renameWizardListItem('cardBanks', '招商银行', '招商银行', db);
    expect((await getWizardListOverride('cardBanks', db)).renamed).toEqual({});
    db.close();
  });
  it('改名与已有项重名会被拒', async () => {
    const db = await freshDb();
    await expect(renameWizardListItem('exchangeSubs', '现货', '合约', db)).rejects.toThrow(/同名/);
    db.close();
  });
  it('改名用户新增项', async () => {
    const db = await freshDb();
    await rememberWizardListValue('exchangePlatforms', 'Nevertheless', db);
    const item = effectiveWizardList('exchangePlatforms', await getWizardListOverride('exchangePlatforms', db)).find((i) => i.name === 'Nevertheless')!;
    await renameWizardListItem('exchangePlatforms', item.id, 'Never', db);
    const names = effectiveWizardList('exchangePlatforms', await getWizardListOverride('exchangePlatforms', db)).map((i) => i.name);
    expect(names).toContain('Never');
    expect(names).not.toContain('Nevertheless');
    db.close();
  });
});

describe('删除与恢复默认', () => {
  it('删除内置项后不再出现且墓碑持久；恢复默认后全部还原', async () => {
    const db = await freshDb();
    await deleteWizardListItem('exchangePlatforms', 'kraken', db);
    let o = await getWizardListOverride('exchangePlatforms', db);
    expect(o.deleted).toEqual(['kraken']);
    expect(effectiveWizardList('exchangePlatforms', o).map((i) => i.name)).not.toContain('Kraken');
    await resetWizardList('exchangePlatforms', db);
    o = await getWizardListOverride('exchangePlatforms', db);
    expect(o).toEqual({ added: [], renamed: {}, deleted: [] });
    expect(effectiveWizardList('exchangePlatforms', o)).toHaveLength(WIZARD_LIST_DEFS.exchangePlatforms.builtins.length);
    db.close();
  });
  it('删除用户新增项直接移除，不留墓碑', async () => {
    const db = await freshDb();
    await rememberWizardListValue('ecnyBanks', '某银行', db);
    const item = effectiveWizardList('ecnyBanks', await getWizardListOverride('ecnyBanks', db)).find((i) => i.name === '某银行')!;
    await deleteWizardListItem('ecnyBanks', item.id, db);
    const o = await getWizardListOverride('ecnyBanks', db);
    expect(o.added).toHaveLength(0);
    expect(o.deleted).toHaveLength(0);
    db.close();
  });
});

describe('基金渠道不在可编辑范围', () => {
  it('清单 id 集合就是简报定的六份，不含基金渠道（渠道是持仓合并键，永远写死）', () => {
    expect(WIZARD_LIST_IDS).toEqual(['exchangePlatforms', 'exchangeSubs', 'exchangeCoins', 'ecnyBanks', 'cardBanks', 'cardTypes']);
    expect(WIZARD_LIST_IDS.join()).not.toMatch(/channel/);
  });
});
