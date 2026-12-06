import { describe, expect, it } from 'vitest';
import type { FxRate } from '../src/db';
import type { Account } from '../src/db';
import { accountPlatformOf, clusterExchangeAccounts, convertTotals, convertTotalsPartial, displayAccountName, findRate, groupExchangeAccountsByPlatform, parseCollapsedPlatforms, platformClusterTotal, rechainRecords, resolveExchangeAccountName, stripPlatformPrefix, totalsByCurrency, type Holding } from '../src/lib/calc';
import { addDecimals, formatAmount, fromScaled, normalizeDecimal, percent, toScaled } from '../src/lib/decimal';

const h = (balance: string, currency = 'CNY', categoryId = 'bank', accountId = Math.random().toString()): Holding => ({ accountId, balance, currency, categoryId });
const rate = (currency: string, r: string, rateAt: number, quote = 'CNY'): FxRate => ({ id: `${currency}-${rateAt}`, currency, quote, rate: r, rateAt, source: 'test', createdAt: rateAt, updatedAt: rateAt });

describe('十进制精确计算', () => {
  it('0.1 + 0.2 精确等于 0.3', () => {
    expect(addDecimals('0.1', '0.2')).toBe('0.3');
    expect(0.1 + 0.2).not.toBe(0.3); // 对照：浮点会出错
  });
  it('大额与 8 位小数不丢精度', () => {
    expect(addDecimals('99999999999999.99', '0.01')).toBe('100000000000000');
    expect(addDecimals('0.00000001', '0.00000002')).toBe('0.00000003');
    expect(fromScaled(toScaled('-12.5'))).toBe('-12.5');
  });
  it('输入规范化', () => {
    expect(normalizeDecimal(' 1,234.50 ')).toBe('1234.5');
    expect(normalizeDecimal('１')).toBe(null);
    expect(normalizeDecimal('.5')).toBe('0.5');
    expect(normalizeDecimal('-0')).toBe('0');
    expect(normalizeDecimal('00012')).toBe('12');
    expect(normalizeDecimal('abc')).toBe(null);
    expect(normalizeDecimal('1e5')).toBe(null);
  });
  it('格式化与百分比', () => {
    expect(formatAmount('1234567.5')).toBe('1,234,567.50');
    expect(formatAmount('-0.00012345')).toBe('-0.00012345');
    expect(percent(1n, 3n)).toBe('33.3');
    expect(percent(2n, 3n)).toBe('66.7');
    expect(percent(0n, 0n)).toBe('0.0');
  });
});

describe('总资产计算', () => {
  it('同币种精确合计，多账户', () => {
    const t = totalsByCurrency([h('0.1'), h('0.2'), h('1000.07', 'CNY', 'wechat'), h('3.33', 'CNY', 'alipay')]);
    expect(t).toHaveLength(1);
    expect(fromScaled(t[0].total)).toBe('1003.7');
    expect(t[0].accountCount).toBe(4);
  });

  it('不同币种绝不直接相加', () => {
    const t = totalsByCurrency([h('100'), h('100', 'USD'), h('0.5', 'BTC', 'exchange')]);
    expect(t.map((x) => [x.currency, fromScaled(x.total)])).toEqual([
      ['CNY', '100'],
      ['BTC', '0.5'],
      ['USD', '100'],
    ]);
  });

  it('缺少汇率时不给出折算总额', () => {
    const t = totalsByCurrency([h('100'), h('100', 'USD'), h('10', 'HKD')]);
    const c = convertTotals(t, 'CNY', [rate('USD', '7.1', 1000)]);
    expect(c.ok).toBe(false);
    if (!c.ok) expect(c.missing).toEqual(['HKD']);
  });

  it('提供汇率和换算时间后折算精确', () => {
    const t = totalsByCurrency([h('100.01'), h('100.5', 'USD', 'stock'), h('10', 'HKD', 'cash')]);
    const c = convertTotals(t, 'CNY', [rate('USD', '7.1234', 1000), rate('HKD', '0.9123', 1000)]);
    expect(c.ok).toBe(true);
    if (c.ok) {
      // 100.01 + 100.5*7.1234 (=715.9017) + 10*0.9123 (=9.123) = 825.0347
      expect(fromScaled(c.total)).toBe('825.0347');
      expect(c.usedRates.map((r) => r.currency).sort()).toEqual(['HKD', 'USD']);
    }
  });

  it('按时间选择当时有效的汇率', () => {
    const rates = [rate('USD', '7.0', 1000), rate('USD', '7.2', 2000)];
    expect(findRate(rates, 'USD', 'CNY', 1500)!.rate).toBe('7.0');
    expect(findRate(rates, 'USD', 'CNY', 2500)!.rate).toBe('7.2');
    expect(findRate(rates, 'USD', 'CNY', 500)).toBeUndefined();
  });

  it('分类占比与负债（负余额）', () => {
    const t = totalsByCurrency([h('300', 'CNY', 'bank'), h('100', 'CNY', 'wechat'), h('-50', 'CNY', 'other')]);
    const c = t[0];
    expect(fromScaled(c.total)).toBe('350');
    expect(fromScaled(c.assets)).toBe('400');
    expect(fromScaled(c.liabilities)).toBe('-50');
    expect(Object.fromEntries(c.byCategory.map((x) => [x.categoryId, x.share]))).toEqual({ bank: '75.0', wechat: '25.0', other: '0.0' });
  });

  it('空数据总额为空列表', () => {
    expect(totalsByCurrency([])).toEqual([]);
  });
});

describe('账户名展示层（v0.8.1：交易所平台名打头，仅展示不改存储）', () => {
  it('交易所分类 + 向导拼名 → 平台名打头，其余段跟随', () => {
    expect(displayAccountName({ name: '交易所 · OKX · 现货 · BTC', categoryId: 'exchange' })).toBe('OKX · 现货 · BTC');
    expect(displayAccountName({ name: '交易所 · 币安 · 现货 · ETH', categoryId: 'exchange' })).toBe('币安 · 现货 · ETH');
    expect(displayAccountName({ name: '交易所 · OKX', categoryId: 'exchange' })).toBe('OKX');
  });
  it('交易所分类 + 解析不出平台（只有标的/手填名）→ 原样，不加任何前缀', () => {
    expect(displayAccountName({ name: 'SPDR S&P 500', categoryId: 'exchange' })).toBe('SPDR S&P 500');
    expect(displayAccountName({ name: '我的交易所账户', categoryId: 'exchange' })).toBe('我的交易所账户');
  });
  it('非交易所分类 → 一律原样（哪怕名字里带交易所字样）', () => {
    expect(displayAccountName({ name: '招商中证白酒指数(LOF)A', categoryId: 'fund' })).toBe('招商中证白酒指数(LOF)A');
    expect(displayAccountName({ name: '交易所零钱', categoryId: 'cash' })).toBe('交易所零钱');
    expect(displayAccountName({ name: '交易所 · 工商银行', categoryId: 'ecny' })).toBe('交易所 · 工商银行');
  });
});

describe('交易所向导最终账户名（v0.8.2：平台不被静默丢弃）', () => {
  it('所有者复现：自定义平台 Nevertheless + 名称随手填「1」+ 子账户未选 → 合成名兜底，平台在名里', () => {
    expect(resolveExchangeAccountName({ name: '1', platform: 'Nevertheless', sub: '', coin: 'USDT', currency: 'CNY' })).toBe('交易所 · Nevertheless · 现货 · USDT');
  });
  it('名称为空 + 已选平台 → 直接合成（子账户默认现货）', () => {
    expect(resolveExchangeAccountName({ name: '', platform: 'OKX', sub: '', coin: 'BTC', currency: 'CNY' })).toBe('交易所 · OKX · 现货 · BTC');
  });
  it('币种未选时用当前币种兜底；子账户选了合约就用合约', () => {
    expect(resolveExchangeAccountName({ name: 'x', platform: 'Kraken', sub: '合约', coin: '', currency: 'usd' })).toBe('交易所 · Kraken · 合约 · USD');
  });
  it('名称已包含平台名（用户有意改名）→ 尊重原输入，不覆盖', () => {
    expect(resolveExchangeAccountName({ name: '我的 OKX 小号', platform: 'OKX', sub: '现货', coin: 'BTC', currency: 'CNY' })).toBe('我的 OKX 小号');
    expect(resolveExchangeAccountName({ name: '交易所 · OKX · 现货 · BTC', platform: 'OKX', sub: '现货', coin: 'BTC', currency: 'CNY' })).toBe('交易所 · OKX · 现货 · BTC');
  });
  it('未选平台 → 原样返回（不合成）', () => {
    expect(resolveExchangeAccountName({ name: '随便记记', platform: '', sub: '现货', coin: 'BTC', currency: 'CNY' })).toBe('随便记记');
    expect(resolveExchangeAccountName({ name: '  ', platform: '', sub: '', coin: '', currency: 'CNY' })).toBe('');
  });
});

describe('交易所分组平台聚拢排序（v0.8.1）', () => {
  const acc = (id: string, name: string) => ({ id, name });
  it('同平台相邻：OKX 的 BTC/ETH 挨在一起，币安 ETH 在后', () => {
    // 入参顺序模拟组内既有排序（最近更新在前）：OKX-ETH、币安-ETH、OKX-BTC
    const input = [acc('1', '交易所 · OKX · 现货 · ETH'), acc('2', '交易所 · 币安 · 现货 · ETH'), acc('3', '交易所 · OKX · 现货 · BTC')];
    expect(groupExchangeAccountsByPlatform(input).map((a) => a.id)).toEqual(['1', '3', '2']);
  });
  it('平台组顺序按首次出现；组内保持原相对顺序（稳定）', () => {
    const input = [acc('1', '交易所 · 币安 · 现货 · ETH'), acc('2', '交易所 · OKX · 现货 · BTC'), acc('3', '交易所 · 币安 · 现货 · BTC'), acc('4', '交易所 · OKX · 现货 · ETH')];
    expect(groupExchangeAccountsByPlatform(input).map((a) => a.id)).toEqual(['1', '3', '2', '4']);
  });
  it('无平台信息的账户各自成组、保持原相对位置，不被合并到别的组', () => {
    const input = [acc('1', '交易所 · OKX · 现货 · BTC'), acc('2', 'SPDR S&P 500'), acc('3', '交易所 · OKX · 现货 · ETH')];
    expect(groupExchangeAccountsByPlatform(input).map((a) => a.id)).toEqual(['1', '3', '2']);
    const input2 = [acc('1', 'SPDR S&P 500'), acc('2', '交易所 · OKX · 现货 · BTC')];
    expect(groupExchangeAccountsByPlatform(input2).map((a) => a.id)).toEqual(['1', '2']);
  });
  it('空列表与单账户原样', () => {
    expect(groupExchangeAccountsByPlatform([])).toEqual([]);
    expect(groupExchangeAccountsByPlatform([acc('1', '交易所 · OKX · 现货 · BTC')]).map((a) => a.id)).toEqual(['1']);
  });
});

describe('记录链重算 rechainRecords（v0.8.1，Bug-1）', () => {
  const rec = (id: string, balance: string, previousBalance: string, delta: string, recordedAt: number, createdAt = recordedAt) => ({
    id, accountId: 'a', currency: 'CNY', balance, previousBalance, delta, kind: 'update' as const, recordedAt, createdAt, note: '',
  });
  it('补录中间值后，后继记录的 previousBalance/delta 按相邻关系修正', () => {
    // 链条现状（补录 1100 后未重算的坏状态）：第三条还写着 prev 1000 / Δ200
    const input = [rec('1', '1000', '0', '1000', 100), rec('3', '1200', '1000', '200', 300), rec('2', '1100', '1000', '100', 200)];
    const out = rechainRecords(input);
    expect(out.map((r) => [r.balance, r.previousBalance, r.delta])).toEqual([
      ['1000', '0', '1000'],
      ['1100', '1000', '100'],
      ['1200', '1100', '100'],
    ]);
  });
  it('已正确的记录保持原对象引用（调用方据此只回写变化的）', () => {
    const good = rec('1', '1000', '0', '1000', 100);
    const bad = rec('2', '1200', '999', '201', 200);
    const out = rechainRecords([good, bad]);
    expect(out[0]).toBe(good);
    expect(out[1]).not.toBe(bad);
    expect(out[1]).toMatchObject({ previousBalance: '1000', delta: '200' });
  });
  it('balance/recordedAt/note 等事实字段一概不动', () => {
    const r = rec('1', '-500', '0', '-500', 100);
    const out = rechainRecords([r]);
    expect(out[0]).toBe(r); // 负余额首条：prev 0、Δ-500 本就正确
  });
});

describe('平台字段口径（v0.8.3）：accountPlatformOf / clusterExchangeAccounts / stripPlatformPrefix', () => {
  const ex = (id: string, name: string, platform?: string): Account => ({
    id,
    name,
    categoryId: 'exchange',
    currency: 'USD',
    balance: '1',
    balanceUpdatedAt: 1,
    note: '',
    archivedAt: null,
    createdAt: 1,
    updatedAt: 1,
    ...(platform ? { platform } : {}),
  });
  it('accountPlatformOf：字段优先，其次名字解析，都没有为 null', () => {
    expect(accountPlatformOf(ex('a', '交易所 · OKX · 现货 · BTC'))).toBe('OKX');
    expect(accountPlatformOf(ex('b', '随便的名字', 'Nevertheless'))).toBe('Nevertheless');
    expect(accountPlatformOf(ex('c', '交易所 · OKX · 现货 · BTC', '字段优先'))).toBe('字段优先');
    expect(accountPlatformOf(ex('d', 'Hyperliquid'))).toBeNull();
    expect(accountPlatformOf(ex('e', '任意账户', '   '))).toBeNull();
  });
  it('混合场景：3 个同平台（靠字段）+ 1 个未标注 → 两簇、显示小标题、簇内顺序稳定', () => {
    const list = [ex('h1', 'Hyperliquid', 'Hyperliquid'), ex('q', 'Invesco QQQ Trust', 'Hyperliquid'), ex('s', 'SPDR S&P 500', 'Hyperliquid'), ex('n', '没标注的账户')];
    const { clusters, showHeaders } = clusterExchangeAccounts(list);
    expect(showHeaders).toBe(true);
    expect(clusters.map((c) => c.key)).toEqual(['Hyperliquid', '']);
    expect(clusters[0].accounts.map((a) => a.id)).toEqual(['h1', 'q', 's']);
    expect(clusters[1].accounts.map((a) => a.id)).toEqual(['n']);
  });
  it('全组未标注 → 单簇、不显示小标题（保持旧外观）', () => {
    const { clusters, showHeaders } = clusterExchangeAccounts([ex('a', '甲'), ex('b', '乙')]);
    expect(clusters).toHaveLength(1);
    expect(clusters[0].key).toBe('');
    expect(showHeaders).toBe(false);
  });
  it('只有一个已标注账户 → 不显示小标题', () => {
    expect(clusterExchangeAccounts([ex('a', '甲', 'OKX')]).showHeaders).toBe(false);
  });
  it('stripPlatformPrefix：只剥与小标题重复的前缀', () => {
    expect(stripPlatformPrefix('OKX · 现货 · BTC', 'OKX')).toBe('现货 · BTC');
    expect(stripPlatformPrefix('Hyperliquid', 'Hyperliquid')).toBe('Hyperliquid');
    expect(stripPlatformPrefix('别的名字', 'OKX')).toBe('别的名字');
    expect(stripPlatformPrefix('现货 · BTC', '')).toBe('现货 · BTC');
  });
});

describe('平台簇合计与折叠状态（v0.11.0）', () => {
  const acct = (id: string, currency: string, balance: string): Pick<Account, 'id' | 'categoryId' | 'currency' | 'balance'> => ({ id, categoryId: 'exchange', currency, balance });

  it('簇合计 = 总览同款部分折算：CNY 直加、USD 按汇率折算（手动 7）', () => {
    const accounts = [acct('a', 'CNY', '100'), acct('b', 'CNY', '200.5'), acct('c', 'USD', '10')];
    const r = platformClusterTotal(accounts, 'CNY', [rate('USD', '7', 1000)]);
    expect(r.total).toBe(toScaled('370.5')); // 100 + 200.5 + 10×7
    expect(r.missing).toEqual([]);
  });

  it('无汇率币种（BTC）不计入合计、只进 missing 点名，与总览未折算口径一致', () => {
    const accounts = [acct('a', 'CNY', '100'), acct('b', 'BTC', '0.5'), acct('c', 'BTC', '0.25')];
    const r = platformClusterTotal(accounts, 'CNY', []);
    expect(r.total).toBe(toScaled('100'));
    expect(r.missing).toEqual(['BTC']);
  });

  it('全部簇合计之和 = 统一总资产（可折算部分）：与 convertTotalsPartial 同源不漂移', () => {
    const all = [acct('a', 'CNY', '100'), acct('b', 'USD', '10'), acct('c', 'USD', '5'), acct('d', 'CNY', '50'), acct('e', 'BTC', '1')];
    const rates = [rate('USD', '7', 1000)];
    const sum = platformClusterTotal([all[0], all[1], all[4]], 'CNY', rates).total + platformClusterTotal([all[2], all[3]], 'CNY', rates).total;
    const unified = convertTotalsPartial(totalsByCurrency(all.map((a) => ({ accountId: a.id, categoryId: a.categoryId, currency: a.currency, balance: a.balance }))), 'CNY', rates);
    expect(sum).toBe(unified.total);
  });

  it('负余额（负债）按净额计入，与总览净额口径一致', () => {
    const r = platformClusterTotal([acct('a', 'CNY', '100'), acct('b', 'CNY', '-30')], 'CNY', []);
    expect(r.total).toBe(toScaled('70'));
  });

  it('parseCollapsedPlatforms：只认字符串数组，其余回退空（默认全展开）', () => {
    expect(parseCollapsedPlatforms(['Kraken', ''])).toEqual(['Kraken', '']);
    expect(parseCollapsedPlatforms(undefined)).toEqual([]);
    expect(parseCollapsedPlatforms('Kraken')).toEqual([]);
    expect(parseCollapsedPlatforms(['OKX', 42, null, '币安'])).toEqual(['OKX', '币安']);
  });
});
