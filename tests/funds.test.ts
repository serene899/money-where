import { describe, expect, it } from 'vitest';
import { loadAll, type FundHolding, type MoneyDB } from '../src/db';
import { applyImport, exportBackup, parseBackup } from '../src/lib/backup';
import { formatMoney, isCryptoCurrency, roundToCents } from '../src/lib/decimal';
import {
  addFundHolding,
  addOrMergeHolding,
  applyDuePlans,
  applyPositionChange,
  applyQuotes,
  createFundHolding,
  deleteFundHolding,
  divScaled,
  duePlanDates,
  fetchFundQuotes,
  findHoldingByCodeChannel,
  fundDayProfit,
  fundEstProfit,
  fundValue,
  fundValueProfit,
  healDuplicateAfterEdit,
  holdingGain,
  overviewHoldingRows,
  planOf,
  rebalanceFundAccounts,
  resolveQuantityPatch,
  sharesFromAmount,
  summarizeHoldingGain,
  summarizeTodayProfit,
  syncFundHoldings,
  updateFundHolding,
  type FundQuote,
} from '../src/lib/funds';
import { dayKey } from '../src/lib/time';
import { archiveAccount, createAccount } from '../src/lib/repo';
import { DAY, freshDb, HOUR, T0 } from './helpers';

const QUOTE_161725: FundQuote = {
  code: '161725',
  name: '招商中证白酒指数(LOF)A',
  navDate: '2026-11-12',
  nav: '0.5681',
  navChgPct: '0.32',
  estNav: null,
  estChgPct: null,
  estTime: null,
};

async function seedFundAccount(d: MoneyDB) {
  const acc = await createAccount({ name: '虚构支付宝基金', categoryId: 'fund', currency: 'CNY', balance: '0' }, d, T0);
  const h = await addFundHolding({ accountId: acc.id, code: '161725', shares: '1000', costAmount: '600', channel: '支付宝' }, d, T0);
  return { acc, h };
}

describe('估值与收益计算（BigInt 缩放，无浮点误差）', () => {
  it('市值 = 份额 × 净值', () => {
    expect(fundValue('1000', '0.5681')).toBe('568.1');
    expect(fundValue('1234.56', '1.3841')).toBe('1708.754496');
    expect(fundValue('0.01', '0.0001')).toBe('0.000001');
  });

  it('官方今日收益 = 市值 × 涨幅/(100+涨幅)', () => {
    const p = fundDayProfit('1000', '0.5681', '0.32');
    expect(Math.abs(Number(p) - 1.81)).toBeLessThan(0.01);
    expect(fundValueProfit('568.1', '0.32')).toBe(p);
    const loss = fundValueProfit('568.1', '-0.76');
    expect(loss.startsWith('-')).toBe(true);
    expect(Math.abs(Number(loss) + 4.35)).toBeLessThan(0.01);
    expect(fundValueProfit('568.1', '0')).toBe('0');
  });

  it('盘中估算收益 = 份额 × (估算净值 − 官方净值)', () => {
    expect(fundEstProfit('1000', '0.5681', '0.5700')).toBe('1.9');
    expect(fundEstProfit('1000', '0.5681', '0.5600')).toBe('-8.1');
  });
});

describe('fetchFundQuotes（注入假 fetch，只解析不真联网）', () => {
  const payload = {
    Datas: [
      { FCODE: '161725', SHORTNAME: '招商中证白酒指数(LOF)A', PDATE: '2026-11-12', NAV: '0.5681', ACCNAV: '2.2842', NAVCHGRT: '0.32', GSZ: null, GSZZL: null, GZTIME: null },
      { FCODE: '005827', SHORTNAME: '易方达蓝筹精选混合', PDATE: '2026-11-12', NAV: '1.3841', NAVCHGRT: '-0.76', GSZ: null, GSZZL: null, GZTIME: null },
      { FCODE: '000198', SHORTNAME: '天弘余额宝货币', PDATE: '2026-11-12', NAV: '0.2125', NAVCHGRT: '--', GSZ: null, GSZZL: null, GZTIME: null },
    ],
    ErrCode: 0,
    Success: true,
    TotalCount: 3,
  };
  const fakeFetch = (async (url: string) => {
    expect(url).toContain('fundmobapi.eastmoney.com');
    expect(url).toContain('Fcodes=161725,005827,000198');
    return { ok: true, status: 200, json: async () => payload };
  }) as unknown as typeof fetch;

  it('解析官方净值/涨幅，货币基金涨幅为 null', async () => {
    const m = await fetchFundQuotes(['161725', '005827', '000198'], fakeFetch);
    expect(m.get('161725')).toMatchObject({ name: '招商中证白酒指数(LOF)A', nav: '0.5681', navDate: '2026-11-12', navChgPct: '0.32', estNav: null });
    expect(m.get('005827')!.navChgPct).toBe('-0.76');
    expect(m.get('000198')!.navChgPct).toBeNull();
  });

  it('接口 Success=false 时抛错', async () => {
    const bad = (async () => ({ ok: true, status: 200, json: async () => ({ Success: false, ErrCode: 1 }) })) as unknown as typeof fetch;
    await expect(fetchFundQuotes(['161725'], bad)).rejects.toThrow();
  });
});

describe('applyQuotes 落账与幂等', () => {
  it('官方净值落账为余额记录（净值同步），重复应用不重复落账', async () => {
    const d = await freshDb();
    const { acc } = await seedFundAccount(d);
    const holdings = await d.fundHoldings.toArray();
    const quotes = new Map([['161725', QUOTE_161725]]);
    const r1 = await applyQuotes(d, holdings, quotes, T0 + DAY);
    expect(r1.updatedHoldings).toBe(1);
    expect(r1.updatedAccounts).toEqual([acc.id]);
    expect(r1.skipped).toEqual([]);
    const saved = (await d.fundHoldings.toArray())[0];
    expect(saved).toMatchObject({ name: '招商中证白酒指数(LOF)A', lastNav: '0.5681', lastNavDate: '2026-11-12', lastChgPct: '0.32', lastValue: '568.1' });
    expect((await d.accounts.get(acc.id))!.balance).toBe('568.1');
    const recs = await d.balanceRecords.where('accountId').equals(acc.id).toArray();
    expect(recs).toHaveLength(2); // 初始 + 净值同步
    const sync = recs.find((r) => r.kind === 'update')!;
    expect(sync.balance).toBe('568.1');
    expect(sync.note).toBe('净值同步 2026-11-12');

    // 幂等：同一行情再跑一次，不产生新记录
    const r2 = await applyQuotes(d, await d.fundHoldings.toArray(), quotes, T0 + 2 * DAY);
    expect(r2.updatedAccounts).toEqual([]);
    expect(await d.balanceRecords.where('accountId').equals(acc.id).count()).toBe(2);
    expect((await d.accounts.get(acc.id))!.balance).toBe('568.1');
  });

  it('同账户多只持仓：余额为市值之和', async () => {
    const d = await freshDb();
    const { acc } = await seedFundAccount(d);
    await addFundHolding({ accountId: acc.id, code: '005827', shares: '100', channel: '理财通' }, d, T0);
    const quotes = new Map<string, FundQuote>([
      ['161725', QUOTE_161725],
      ['005827', { code: '005827', name: '易方达蓝筹精选混合', navDate: '2026-11-12', nav: '1.3841', navChgPct: '-0.76', estNav: null, estChgPct: null, estTime: null }],
    ]);
    await applyQuotes(d, await d.fundHoldings.toArray(), quotes, T0 + DAY);
    expect((await d.accounts.get(acc.id))!.balance).toBe('706.51'); // 568.10 + 138.41
  });

  it('疑似货币基金（本地名非货币、官方名是货币）：不改名、不接管，上报 suspects（v0.8.1，Bug-3）', async () => {
    // 旧行为会把持仓静默改名为官方货币名，从此其市值脱离余额且用户无从修正——本用例锁死新行为
    const d = await freshDb();
    const acc = await createAccount({ name: '虚构余额宝', categoryId: 'alipay', currency: 'CNY', balance: '100' }, d, T0);
    await addFundHolding({ accountId: acc.id, code: '000198', shares: '500', channel: '支付宝' }, d, T0); // name 暂为代码
    const quotes = new Map<string, FundQuote>([
      ['000198', { code: '000198', name: '天弘余额宝货币', navDate: '2026-11-12', nav: '0.2125', navChgPct: null, estNav: null, estChgPct: null, estTime: null }],
    ]);
    const r = await applyQuotes(d, await d.fundHoldings.toArray(), quotes, T0 + DAY);
    expect(r.suspects).toEqual(['000198']);
    expect(r.skipped).toEqual([]);
    expect(r.updatedHoldings).toBe(0);
    expect((await d.fundHoldings.toArray())[0].lastValue).toBe('');
    expect((await d.fundHoldings.toArray())[0].name).toBe('000198'); // 不再被静默改名
    expect((await d.accounts.get(acc.id))!.balance).toBe('100'); // 余额不被清零、不被接管
    expect(await d.balanceRecords.where('accountId').equals(acc.id).count()).toBe(1); // 只有初始记录
  });

  it('无行情的代码不改动持仓', async () => {
    const d = await freshDb();
    await seedFundAccount(d);
    const r = await applyQuotes(d, await d.fundHoldings.toArray(), new Map(), T0 + DAY);
    expect(r.updatedHoldings).toBe(0);
    expect((await d.fundHoldings.toArray())[0].lastValue).toBe('');
  });
});

describe('持仓增删改', () => {
  it('添加时带行情立即定价并落账', async () => {
    const d = await freshDb();
    const acc = await createAccount({ name: '虚构理财通基金', categoryId: 'fund', currency: 'CNY', balance: '0' }, d, T0);
    const h = await addFundHolding({ accountId: acc.id, code: '161725', shares: '1000', channel: '理财通' }, d, T0 + HOUR, QUOTE_161725);
    expect(h.lastValue).toBe('568.1');
    expect((await d.accounts.get(acc.id))!.balance).toBe('568.1');
  });

  it('改份额按最近净值重算市值与账户余额；删持仓后余额归零', async () => {
    const d = await freshDb();
    const { acc, h } = await seedFundAccount(d);
    await applyQuotes(d, await d.fundHoldings.toArray(), new Map([['161725', QUOTE_161725]]), T0 + DAY);
    const updated = await updateFundHolding(h.id, { shares: '2000' }, d, T0 + 2 * DAY);
    expect(updated.lastValue).toBe('1136.2');
    expect((await d.accounts.get(acc.id))!.balance).toBe('1136.2');
    await deleteFundHolding(h.id, d, T0 + 3 * DAY);
    expect(await d.fundHoldings.count()).toBe(0);
    expect((await d.accounts.get(acc.id))!.balance).toBe('0');
  });

  it('非法代码/份额被拒绝；货币基金带行情添加被拒绝', async () => {
    const d = await freshDb();
    const acc = await createAccount({ name: '虚构基金账户', categoryId: 'fund', currency: 'CNY', balance: '0' }, d, T0);
    await expect(addFundHolding({ accountId: acc.id, code: '123', shares: '10', channel: '支付宝' }, d, T0)).rejects.toThrow('6 位数字');
    await expect(addFundHolding({ accountId: acc.id, code: '161725', shares: '0', channel: '支付宝' }, d, T0)).rejects.toThrow('大于 0');
    const moneyQuote: FundQuote = { code: '000198', name: '天弘余额宝货币', navDate: '2026-11-12', nav: '0.2125', navChgPct: null, estNav: null, estChgPct: null, estTime: null };
    await expect(addFundHolding({ accountId: acc.id, code: '000198', shares: '10', channel: '支付宝' }, d, T0, moneyQuote)).rejects.toThrow('货币基金');
  });
});

describe('syncFundHoldings', () => {
  it('没有持仓时直接返回 ok，不联网', async () => {
    const d = await freshDb();
    const r = await syncFundHoldings(d, T0);
    expect(r).toMatchObject({ ok: true, updatedAccounts: 0, updatedHoldings: 0 });
  });
});

describe('今日收益汇总（展示口径）', () => {
  const base: FundHolding = {
    id: 'x', accountId: 'a', code: '161725', name: '招商中证白酒指数(LOF)A', shares: '1000', costAmount: '', boughtAt: '', channel: '支付宝',
    lastNav: '0.5681', lastNavDate: '2026-11-12', lastChgPct: '0.32', lastValue: '568.1', lastSyncedAt: T0, createdAt: T0, updatedAt: T0,
  };
  it('有今日官方涨幅 → 已确认口径', () => {
    const s = summarizeTodayProfit([base], new Map(), '2026-11-12');
    expect(s?.kind).toBe('official');
    expect(Math.abs(Number(s!.amount) - 1.81)).toBeLessThan(0.01);
  });
  it('官方净值不是今天 → 用盘中估算口径', () => {
    const stale = { ...base, lastNavDate: '2026-11-11' };
    const quotes = new Map<string, FundQuote>([['161725', { ...QUOTE_161725, estNav: '0.5700', estChgPct: '0.33', estTime: '2026-11-12 10:00' }]]);
    const s = summarizeTodayProfit([stale], quotes, '2026-11-12');
    expect(s).toMatchObject({ kind: 'estimate', amount: '1.9', estTime: '2026-11-12 10:00' });
  });
  it('都没有 → null', () => {
    expect(summarizeTodayProfit([{ ...base, lastNavDate: '2026-11-11' }], new Map(), '2026-11-12')).toBeNull();
    expect(summarizeTodayProfit([], new Map(), '2026-11-12')).toBeNull();
  });
});

describe('备份：基金持仓', () => {
  it('含持仓的备份可往返恢复', async () => {
    const src = await freshDb();
    await seedFundAccount(src);
    await applyQuotes(src, await src.fundHoldings.toArray(), new Map([['161725', QUOTE_161725]]), T0 + DAY);
    const backup = await exportBackup(src, T0);
    expect(backup.counts.fundHoldings).toBe(1);
    const parsed = parseBackup(JSON.stringify(backup));
    expect(parsed.ok).toBe(true);
    const dst = await freshDb();
    if (parsed.ok) await applyImport(parsed.backup, 'replace', dst);
    expect(await dst.fundHoldings.toArray()).toEqual(await src.fundHoldings.toArray());
    expect((await loadAll(dst)).fundHoldings).toHaveLength(1);
  });

  it('旧备份（无 fundHoldings 键）仍可恢复', async () => {
    const src = await freshDb();
    await createAccount({ name: '虚构老账户', categoryId: 'bank', currency: 'CNY', balance: '42' }, src, T0);
    const legacy = structuredClone(await exportBackup(src, T0)) as unknown as Record<string, unknown>;
    delete (legacy.data as Record<string, unknown>).fundHoldings;
    delete (legacy.counts as Record<string, unknown>).fundHoldings;
    delete legacy.checksum; // 真实的旧备份没有 checksum 字段（v0.9.2 才有）
    const parsed = parseBackup(JSON.stringify(legacy));
    expect(parsed.ok).toBe(true);
    const dst = await freshDb();
    if (parsed.ok) await applyImport(parsed.backup, 'replace', dst);
    expect(await dst.fundHoldings.count()).toBe(0);
    expect((await dst.accounts.toArray())[0].balance).toBe('42');
  });

  it('createFundHolding 落 boughtAt，备份往返后仍保留', async () => {
    const src = await freshDb();
    const acc = await createAccount({ name: '虚构向导基金', categoryId: 'fund', currency: 'CNY', balance: '0' }, src, T0);
    const h = await createFundHolding(acc.id, { code: '161725', shares: '1000', channel: '支付宝', boughtAt: '2026-10-01' }, src, T0, QUOTE_161725);
    expect(h.boughtAt).toBe('2026-10-01');
    expect(h.lastValue).toBe('568.1');
    const backup = await exportBackup(src, T0);
    expect(backup.data.fundHoldings[0].boughtAt).toBe('2026-10-01');
    const parsed = parseBackup(JSON.stringify(backup));
    expect(parsed.ok).toBe(true);
    const dst = await freshDb();
    if (parsed.ok) await applyImport(parsed.backup, 'replace', dst);
    expect((await dst.fundHoldings.toArray())[0].boughtAt).toBe('2026-10-01');
  });

  it('旧备份的持仓没有 boughtAt 时按空补全，仍可恢复', async () => {
    const src = await freshDb();
    await seedFundAccount(src);
    const legacy = structuredClone(await exportBackup(src, T0)) as unknown as { data: { fundHoldings: Record<string, unknown>[] } };
    delete legacy.data.fundHoldings[0].boughtAt;
    const parsed = parseBackup(JSON.stringify(legacy));
    expect(parsed.ok).toBe(true);
    const dst = await freshDb();
    if (parsed.ok) await applyImport(parsed.backup, 'replace', dst);
    expect((await dst.fundHoldings.toArray())[0].boughtAt).toBe('');
  });

  it('编辑持仓可修改/清除 boughtAt', async () => {
    const src = await freshDb();
    const { h } = await seedFundAccount(src);
    expect(h.boughtAt).toBe('');
    const edited = await updateFundHolding(h.id, { boughtAt: '2026-09-15' }, src, T0 + HOUR);
    expect(edited.boughtAt).toBe('2026-09-15');
    const cleared = await updateFundHolding(h.id, { boughtAt: '' }, src, T0 + 2 * HOUR);
    expect(cleared.boughtAt).toBe('');
  });

  it('买入日期格式非法时拒绝', async () => {
    const src = await freshDb();
    const acc = await createAccount({ name: '虚构向导基金', categoryId: 'fund', currency: 'CNY', balance: '0' }, src, T0);
    await expect(createFundHolding(acc.id, { code: '161725', shares: '10', channel: '支付宝', boughtAt: '2026/10/01' }, src, T0)).rejects.toThrow('买入日期');
  });

  it('持仓字段非法（代码非 6 位）时拒绝备份', async () => {
    const src = await freshDb();
    await seedFundAccount(src);
    const bad = structuredClone(await exportBackup(src, T0));
    bad.data.fundHoldings[0].code = '123';
    expect(parseBackup(bad).ok).toBe(false);
    const bad2 = structuredClone(await exportBackup(src, T0));
    bad2.data.fundHoldings[0].accountId = 'missing-account';
    expect(parseBackup(bad2).ok).toBe(false);
  });
});

// ---------- v0.7.0：金额口径 / 加仓减仓 / 定投自动落账 / 持有收益 ----------

describe('divScaled 与份额折算（A：添加基金简化）', () => {
  it('金额 / 净值 = 份额，scaled BigInt 四舍五入', () => {
    expect(divScaled('568.10', '0.5681')).toBe('1000');
    expect(divScaled('100', '3')).toBe('33.33333333');
    expect(divScaled('1', '6')).toBe('0.16666667');
    expect(divScaled('56.81', '0.5681')).toBe('100');
    expect(sharesFromAmount('568.10', '0.5681')).toBe('1000');
    expect(() => divScaled('1', '0')).toThrow();
  });

  it('金额口径建仓：份额按净值折算、市值=所填金额、余额落账', async () => {
    const d = await freshDb();
    const acc = await createAccount({ name: '虚构金额建仓', categoryId: 'fund', currency: 'CNY', balance: '568.1' }, d, T0);
    const h = await addFundHolding({ accountId: acc.id, code: '161725', amount: '568.10', channel: '支付宝' }, d, T0, QUOTE_161725);
    expect(h.shares).toBe('1000');
    expect(h.lastValue).toBe('568.1');
    expect((await d.accounts.get(acc.id))!.balance).toBe('568.1');
  });

  it('成本推导：收益 → 成本 = 金额 − 收益；显式成本优先；都空为未知', async () => {
    const d = await freshDb();
    const mk = async (name: string) => createAccount({ name, categoryId: 'fund', currency: 'CNY', balance: '0' }, d, T0);
    const a1 = await mk('推导成本');
    const h1 = await addFundHolding({ accountId: a1.id, code: '161725', amount: '568.10', profit: '31.90', channel: '支付宝' }, d, T0, QUOTE_161725);
    expect(h1.costAmount).toBe('536.2');
    const a2 = await mk('显式成本优先');
    const h2 = await addFundHolding({ accountId: a2.id, code: '161725', amount: '568.10', profit: '31.90', costAmount: '500', channel: '理财通' }, d, T0, QUOTE_161725);
    expect(h2.costAmount).toBe('500');
    const a3 = await mk('成本未知');
    const h3 = await addFundHolding({ accountId: a3.id, code: '161725', amount: '568.10', channel: '其他' }, d, T0, QUOTE_161725);
    expect(h3.costAmount).toBe('');
  });

  it('金额口径无净值时拒绝；收益大于金额时拒绝', async () => {
    const d = await freshDb();
    const acc = await createAccount({ name: '虚构无净值', categoryId: 'fund', currency: 'CNY', balance: '0' }, d, T0);
    await expect(addFundHolding({ accountId: acc.id, code: '161725', amount: '100', channel: '支付宝' }, d, T0)).rejects.toThrow('净值');
    await expect(addFundHolding({ accountId: acc.id, code: '161725', amount: '100', profit: '120', channel: '支付宝' }, d, T0, QUOTE_161725)).rejects.toThrow('不能大于');
  });
});

describe('加仓 / 减仓（B：按金额，applyPositionChange）', () => {
  async function seeded(d: MoneyDB, costAmount = '600') {
    const acc = await createAccount({ name: '虚构加减仓', categoryId: 'fund', currency: 'CNY', balance: '0' }, d, T0);
    const h = await addFundHolding({ accountId: acc.id, code: '161725', shares: '1000', costAmount, channel: '支付宝' }, d, T0);
    await applyQuotes(d, await d.fundHoldings.toArray(), new Map([['161725', QUOTE_161725]]), T0 + DAY);
    return { acc, h };
  }
  const lastNote = async (d: MoneyDB, accountId: string) => {
    const recs = await d.balanceRecords.where('accountId').equals(accountId).toArray();
    return recs.sort((a, b) => a.recordedAt - b.recordedAt || a.createdAt - b.createdAt).at(-1)?.note;
  };

  it('加仓：份额 += 金额/净值，成本 += 金额，市值 += 金额，落账 note「加仓」', async () => {
    const d = await freshDb();
    const { acc, h } = await seeded(d);
    const r = await applyPositionChange(h.id, { amount: '56.81', direction: 'add', note: '加仓' }, d, T0 + 2 * DAY);
    expect(r.deltaShares).toBe('100');
    expect(r.cleared).toBe(false);
    expect(r.holding.shares).toBe('1100');
    expect(r.holding.costAmount).toBe('656.81');
    expect(r.holding.lastValue).toBe('624.91');
    expect((await d.accounts.get(acc.id))!.balance).toBe('624.91');
    expect(await lastNote(d, acc.id)).toBe('加仓');
  });

  it('减仓：成本按剩余份额比例扣减，落账 note「减仓」', async () => {
    const d = await freshDb();
    const { acc, h } = await seeded(d);
    const r = await applyPositionChange(h.id, { amount: '56.81', direction: 'reduce', note: '减仓' }, d, T0 + 2 * DAY);
    expect(r.holding.shares).toBe('900');
    expect(r.holding.costAmount).toBe('540'); // 600 × 900/1000
    expect(r.holding.lastValue).toBe('511.29');
    expect((await d.accounts.get(acc.id))!.balance).toBe('511.29');
    expect(await lastNote(d, acc.id)).toBe('减仓');
  });

  it('减仓金额 ≥ 市值视为清仓：份额 0、成本 0、余额 0', async () => {
    const d = await freshDb();
    const { acc, h } = await seeded(d);
    const r = await applyPositionChange(h.id, { amount: '600', direction: 'reduce', note: '减仓' }, d, T0 + 2 * DAY);
    expect(r.cleared).toBe(true);
    expect(r.holding.shares).toBe('0');
    expect(r.holding.costAmount).toBe('0');
    expect(r.holding.lastValue).toBe('0');
    expect((await d.accounts.get(acc.id))!.balance).toBe('0');
  });

  it('成本未知时加仓后仍未知；无净值时拒绝按金额操作', async () => {
    const d = await freshDb();
    const { h } = await seeded(d, '');
    const r = await applyPositionChange(h.id, { amount: '56.81', direction: 'add', note: '加仓' }, d, T0 + 2 * DAY);
    expect(r.holding.costAmount).toBe('');
    const d2 = await freshDb();
    const acc2 = await createAccount({ name: '虚构未同步', categoryId: 'fund', currency: 'CNY', balance: '0' }, d2, T0);
    const h2 = await addFundHolding({ accountId: acc2.id, code: '161725', shares: '100', channel: '支付宝' }, d2, T0);
    await expect(applyPositionChange(h2.id, { amount: '10', direction: 'add', note: '加仓' }, d2, T0)).rejects.toThrow('尚无可用净值');
  });
});

describe('定投计划（C：到期自动落账，无确认制）', () => {
  const planBase: FundHolding = {
    id: 'p', accountId: 'a', code: '161725', name: '招商中证白酒指数(LOF)A', shares: '1000', costAmount: '600', boughtAt: '', channel: '支付宝',
    lastNav: '0.5681', lastNavDate: '2026-11-12', lastChgPct: '0.32', lastValue: '568.1', lastSyncedAt: T0, createdAt: T0, updatedAt: T0,
    planCycle: '', planDay: 0, planAmount: '', planSetAt: '', planLastApplied: '',
  };
  // 2026-11-02 周一、11-04 周三、11-06 周五、11-09 周一、11-11 周三、11-13 周五、11-15 周日
  it('duePlanDates：weekly 跨周枚举计划日', () => {
    const h = { ...planBase, planCycle: 'weekly' as const, planDay: 3, planAmount: '56.81', planSetAt: '2026-11-02' };
    expect(duePlanDates(h, '2026-11-15')).toEqual(['2026-11-04', '2026-11-11']);
  });
  it('duePlanDates：weekday 跳过周六日（跨周末）', () => {
    const h = { ...planBase, planCycle: 'weekday' as const, planDay: 0, planAmount: '10', planSetAt: '2026-11-06' };
    expect(duePlanDates(h, '2026-11-10')).toEqual(['2026-11-06', '2026-11-09', '2026-11-10']);
  });
  it('duePlanDates：monthly 跨月；planSetAt 当天恰为计划日则含当天', () => {
    const m = { ...planBase, planCycle: 'monthly' as const, planDay: 15, planAmount: '10', planSetAt: '2026-10-15' };
    expect(duePlanDates(m, '2026-11-16')).toEqual(['2026-10-15', '2026-11-15']);
    const w = { ...planBase, planCycle: 'weekly' as const, planDay: 1, planAmount: '10', planSetAt: '2026-11-02' };
    expect(duePlanDates(w, '2026-11-02')).toEqual(['2026-11-02']);
  });
  it('duePlanDates：planLastApplied 之后才算（已落账日期不再出现）；未开启为空', () => {
    const h = { ...planBase, planCycle: 'weekly' as const, planDay: 3, planAmount: '56.81', planSetAt: '2026-11-02', planLastApplied: '2026-11-04' };
    expect(duePlanDates(h, '2026-11-15')).toEqual(['2026-11-11']);
    expect(duePlanDates(planBase, '2026-11-15')).toEqual([]);
    expect(duePlanDates({ ...h, planLastApplied: '2026-11-11' }, '2026-11-15')).toEqual([]);
  });

  async function planSeeded(d: MoneyDB) {
    const acc = await createAccount({ name: '虚构定投', categoryId: 'fund', currency: 'CNY', balance: '0' }, d, T0);
    const h = await addFundHolding({ accountId: acc.id, code: '161725', shares: '1000', costAmount: '600', channel: '支付宝' }, d, T0, QUOTE_161725);
    return { acc, h };
  }
  const NOON_1112 = new Date('2026-11-12T12:00:00+08:00').getTime(); // 周四中午

  it('applyDuePlans：多期补记合并为一条「定投补记 ×2 期」，且幂等', async () => {
    const d = await freshDb();
    const { acc, h } = await planSeeded(d);
    await d.fundHoldings.put({ ...(await d.fundHoldings.get(h.id))!, planCycle: 'weekly', planDay: 3, planAmount: '56.81', planSetAt: '2026-11-02', planLastApplied: '' });
    const before = (await d.balanceRecords.where('accountId').equals(acc.id).toArray()).length;
    const r = await applyDuePlans(d, NOON_1112);
    expect(r.applied).toBe(2); // 11-04、11-11 两期
    const after = (await d.fundHoldings.get(h.id))!;
    expect(after.shares).toBe('1200'); // 每期 56.81 / 0.5681 = 100 份
    expect(after.costAmount).toBe('713.62'); // 600 + 56.81×2
    expect(after.lastValue).toBe('681.72'); // 568.1 + 56.81×2
    expect(after.planLastApplied).toBe('2026-11-11');
    expect((await d.accounts.get(acc.id))!.balance).toBe('681.72');
    const recs = await d.balanceRecords.where('accountId').equals(acc.id).toArray();
    expect(recs.length).toBe(before + 1);
    expect(recs.sort((a, b) => a.recordedAt - b.recordedAt).at(-1)?.note).toBe('定投补记 ×2 期');
    // 幂等：重复调用不重复落账
    const r2 = await applyDuePlans(d, NOON_1112 + HOUR);
    expect(r2.applied).toBe(0);
    expect((await d.accounts.get(acc.id))!.balance).toBe('681.72');
    expect((await d.balanceRecords.where('accountId').equals(acc.id).toArray()).length).toBe(before + 1);
  });

  it('applyDuePlans：单期 note 为「定投 {日期}」；无可用净值跳过本轮', async () => {
    const d = await freshDb();
    const { acc, h } = await planSeeded(d);
    await d.fundHoldings.put({ ...(await d.fundHoldings.get(h.id))!, planCycle: 'weekly', planDay: 4, planAmount: '56.81', planSetAt: '2026-11-12', planLastApplied: '' });
    const r = await applyDuePlans(d, NOON_1112); // 11-12 周四，恰为计划日
    expect(r.applied).toBe(1);
    const recs = await d.balanceRecords.where('accountId').equals(acc.id).toArray();
    expect(recs.sort((a, b) => a.recordedAt - b.recordedAt).at(-1)?.note).toBe('定投 2026-11-12');
    // 无净值：新持仓从未同步 → 跳过且不推进 planLastApplied
    const d2 = await freshDb();
    const acc2 = await createAccount({ name: '虚构定投无净值', categoryId: 'fund', currency: 'CNY', balance: '0' }, d2, T0);
    const h2 = await addFundHolding({ accountId: acc2.id, code: '161725', shares: '100', channel: '支付宝' }, d2, T0);
    await d2.fundHoldings.put({ ...(await d2.fundHoldings.get(h2.id))!, planCycle: 'weekday', planDay: 0, planAmount: '10', planSetAt: '2026-11-02', planLastApplied: '' });
    const r2 = await applyDuePlans(d2, NOON_1112);
    expect(r2.applied).toBe(0);
    expect((await d2.fundHoldings.get(h2.id))!.planLastApplied ?? '').toBe('');
  });

  it('改计划：planSetAt 更新为今天、planLastApplied 保留；删计划清空全部字段', async () => {
    const d = await freshDb();
    const { h } = await planSeeded(d);
    await d.fundHoldings.put({ ...(await d.fundHoldings.get(h.id))!, planCycle: 'weekly', planDay: 3, planAmount: '56.81', planSetAt: '2026-11-02', planLastApplied: '2026-11-04' });
    const edited = await updateFundHolding(h.id, { plan: { cycle: 'monthly', day: 5, amount: '100' } }, d, NOON_1112);
    expect(planOf(edited)).toMatchObject({ cycle: 'monthly', day: 5, amount: '100', lastApplied: '2026-11-04' });
    expect(edited.planSetAt).toBe(dayKey(NOON_1112));
    const cleared = await updateFundHolding(h.id, { plan: { cycle: '', day: 0, amount: '' } }, d, NOON_1112);
    expect(planOf(cleared)).toEqual({ cycle: '', day: 0, amount: '', setAt: '', lastApplied: '' });
  });

  it('定投字段备份往返；旧备份缺计划字段按未开启补全', async () => {
    const src = await freshDb();
    const { h } = await planSeeded(src);
    await src.fundHoldings.put({ ...(await src.fundHoldings.get(h.id))!, planCycle: 'weekday', planDay: 0, planAmount: '100', planSetAt: '2026-11-10', planLastApplied: '2026-11-11' });
    const backup = await exportBackup(src, T0);
    const parsed = parseBackup(JSON.stringify(backup));
    expect(parsed.ok).toBe(true);
    const dst = await freshDb();
    if (parsed.ok) await applyImport(parsed.backup, 'replace', dst);
    expect(await dst.fundHoldings.toArray()).toEqual(await src.fundHoldings.toArray());
    // 旧备份：删掉计划字段（同时删 checksum——真实旧备份没有这个字段；带 checksum 删字段属于篡改、应被拒）
    const legacy = structuredClone(backup) as unknown as { data: { fundHoldings: Record<string, unknown>[] } } & Record<string, unknown>;
    for (const k of ['planCycle', 'planDay', 'planAmount', 'planSetAt', 'planLastApplied']) delete legacy.data.fundHoldings[0][k];
    delete legacy.checksum;
    const parsed2 = parseBackup(JSON.stringify(legacy));
    expect(parsed2.ok).toBe(true);
    const dst2 = await freshDb();
    if (parsed2.ok) await applyImport(parsed2.backup, 'replace', dst2);
    expect(planOf((await dst2.fundHoldings.toArray())[0])).toEqual({ cycle: '', day: 0, amount: '', setAt: '', lastApplied: '' });
  });
});

describe('持有收益（D：成本已知才算）', () => {
  const base: FundHolding = {
    id: 'g', accountId: 'a', code: '161725', name: '招商中证白酒指数(LOF)A', shares: '1000', costAmount: '600', boughtAt: '', channel: '支付宝',
    lastNav: '0.5681', lastNavDate: '2026-11-12', lastChgPct: '0.32', lastValue: '568.1', lastSyncedAt: T0, createdAt: T0, updatedAt: T0,
  };
  it('持有收益 = 市值 − 成本，附收益率', () => {
    const g = holdingGain(base);
    expect(g?.amount).toBe('-31.9');
    expect(Math.abs(Number(g!.pct) + 5.3167)).toBeLessThan(0.001);
    const win = holdingGain({ ...base, lastValue: '660' });
    expect(win?.amount).toBe('60');
    expect(win?.pct).toBe('10');
  });
  it('成本未知或无市值 → null；汇总只计已知成本', () => {
    expect(holdingGain({ ...base, costAmount: '' })).toBeNull();
    expect(holdingGain({ ...base, lastValue: '' })).toBeNull();
    const s = summarizeHoldingGain([base, { ...base, id: 'g2', costAmount: '' }]);
    expect(s?.amount).toBe('-31.9');
    expect(summarizeHoldingGain([{ ...base, costAmount: '' }])).toBeNull();
  });
});

// ---------- v0.7.3：同基金同渠道自动合并 ----------

describe('同基金同渠道自动合并（v0.7.3：addOrMergeHolding / findHoldingByCodeChannel）', () => {
  const lastNote = async (d: MoneyDB, accountId: string) => {
    const recs = await d.balanceRecords.where('accountId').equals(accountId).toArray();
    return recs.sort((a, b) => a.recordedAt - b.recordedAt || a.createdAt - b.createdAt).at(-1)?.note;
  };

  it('同 code 同渠道（金额口径）：份额/成本相加、boughtAt 取最早、市值按合并后份额×净值、落账 note「加仓」、定投计划保留', async () => {
    const d = await freshDb();
    const acc = await createAccount({ name: '虚构分批买入', categoryId: 'fund', currency: 'CNY', balance: '0' }, d, T0);
    const h = await addFundHolding({ accountId: acc.id, code: '161725', shares: '1000', costAmount: '600', boughtAt: '2026-11-10', channel: '支付宝' }, d, T0 + HOUR, QUOTE_161725);
    expect((await d.accounts.get(acc.id))!.balance).toBe('568.1');
    // 给已有持仓挂上定投计划，合并后必须原样保留
    await d.fundHoldings.put({ ...(await d.fundHoldings.get(h.id))!, planCycle: 'weekly', planDay: 3, planAmount: '56.81', planSetAt: '2026-11-02', planLastApplied: '2026-11-04' });

    const r = await addOrMergeHolding(acc.id, { code: '161725', amount: '56.81', costAmount: '50', boughtAt: '2026-10-10', channel: '支付宝' }, d, T0 + DAY, QUOTE_161725);
    expect(r.merged).toBe(true);
    expect(r.holding.id).toBe(h.id);
    expect(await d.fundHoldings.count()).toBe(1); // 不新建第二只
    expect(r.holding.shares).toBe('1100'); // 1000 + 56.81/0.5681
    expect(r.holding.costAmount).toBe('650'); // 600 + 50
    expect(r.holding.boughtAt).toBe('2026-10-10'); // 取最早
    expect(r.holding.lastValue).toBe('624.91'); // 1100 × 0.5681
    expect(r.holding.name).toBe('招商中证白酒指数(LOF)A');
    expect(planOf(r.holding)).toMatchObject({ cycle: 'weekly', day: 3, amount: '56.81', lastApplied: '2026-11-04' });
    expect((await d.accounts.get(acc.id))!.balance).toBe('624.91');
    expect(await lastNote(d, acc.id)).toBe('加仓'); // 是买入不是净值涨跌
  });

  it('boughtAt 取最早（反向与空值）：已有更早则保留，已有为空则取本次', async () => {
    const d = await freshDb();
    const acc = await createAccount({ name: '虚构买入日期合并', categoryId: 'fund', currency: 'CNY', balance: '0' }, d, T0);
    await addFundHolding({ accountId: acc.id, code: '161725', shares: '100', boughtAt: '2026-10-10', channel: '支付宝' }, d, T0, QUOTE_161725);
    const r1 = await addOrMergeHolding(acc.id, { code: '161725', shares: '100', boughtAt: '2026-11-10', channel: '支付宝' }, d, T0 + HOUR, QUOTE_161725);
    expect(r1.holding.boughtAt).toBe('2026-10-10');
    const d2 = await freshDb();
    const acc2 = await createAccount({ name: '虚构买入日期合并2', categoryId: 'fund', currency: 'CNY', balance: '0' }, d2, T0);
    await addFundHolding({ accountId: acc2.id, code: '161725', shares: '100', channel: '支付宝' }, d2, T0, QUOTE_161725);
    const r2 = await addOrMergeHolding(acc2.id, { code: '161725', shares: '100', boughtAt: '2026-09-01', channel: '支付宝' }, d2, T0 + HOUR, QUOTE_161725);
    expect(r2.holding.boughtAt).toBe('2026-09-01');
  });

  it('同 code 不同渠道不合并：新建第二只持仓', async () => {
    const d = await freshDb();
    const acc = await createAccount({ name: '虚构双渠道', categoryId: 'fund', currency: 'CNY', balance: '0' }, d, T0);
    await addFundHolding({ accountId: acc.id, code: '161725', shares: '1000', channel: '支付宝' }, d, T0, QUOTE_161725);
    const r = await addOrMergeHolding(acc.id, { code: '161725', amount: '56.81', channel: '理财通' }, d, T0 + HOUR, QUOTE_161725);
    expect(r.merged).toBe(false);
    expect(await d.fundHoldings.count()).toBe(2);
    const channels = (await d.fundHoldings.toArray()).map((x) => x.channel).sort();
    expect(channels).toEqual(['支付宝', '理财通']);
  });

  it('成本一侧为空：合并后成本为空（未知不编造），两个方向都是', async () => {
    const d = await freshDb();
    const acc = await createAccount({ name: '虚构成本合并', categoryId: 'fund', currency: 'CNY', balance: '0' }, d, T0);
    await addFundHolding({ accountId: acc.id, code: '161725', shares: '1000', channel: '支付宝' }, d, T0, QUOTE_161725); // 已有成本未知
    const r1 = await addOrMergeHolding(acc.id, { code: '161725', amount: '56.81', costAmount: '50', channel: '支付宝' }, d, T0 + HOUR, QUOTE_161725);
    expect(r1.holding.costAmount).toBe('');
    const d2 = await freshDb();
    const acc2 = await createAccount({ name: '虚构成本合并2', categoryId: 'fund', currency: 'CNY', balance: '0' }, d2, T0);
    await addFundHolding({ accountId: acc2.id, code: '161725', shares: '1000', costAmount: '600', channel: '支付宝' }, d2, T0, QUOTE_161725); // 本次成本未知
    const r2 = await addOrMergeHolding(acc2.id, { code: '161725', amount: '56.81', channel: '支付宝' }, d2, T0 + HOUR, QUOTE_161725);
    expect(r2.holding.costAmount).toBe('');
  });

  it('份额口径合并（无行情）：份额相加，市值按已有 lastNav 重算；金额口径无行情时用已有 lastNav 折算', async () => {
    const d = await freshDb();
    const acc = await createAccount({ name: '虚构离线合并', categoryId: 'fund', currency: 'CNY', balance: '0' }, d, T0);
    await addFundHolding({ accountId: acc.id, code: '161725', shares: '1000', channel: '支付宝' }, d, T0, QUOTE_161725);
    const r1 = await addOrMergeHolding(acc.id, { code: '161725', shares: '100', channel: '支付宝' }, d, T0 + HOUR);
    expect(r1.merged).toBe(true);
    expect(r1.holding.shares).toBe('1100');
    expect(r1.holding.lastValue).toBe('624.91');
    const r2 = await addOrMergeHolding(acc.id, { code: '161725', amount: '56.81', channel: '支付宝' }, d, T0 + 2 * HOUR);
    expect(r2.holding.shares).toBe('1200'); // 56.81 / lastNav 0.5681 = 100
    expect((await d.accounts.get(acc.id))!.balance).toBe('681.72');
    expect(await lastNote(d, acc.id)).toBe('加仓');
  });

  it('无已有持仓时与新建一致（merged=false），且名称以行情为准', async () => {
    const d = await freshDb();
    const acc = await createAccount({ name: '虚构合并新建', categoryId: 'fund', currency: 'CNY', balance: '0' }, d, T0);
    const r = await addOrMergeHolding(acc.id, { code: '161725', shares: '1000', channel: '支付宝' }, d, T0, QUOTE_161725);
    expect(r.merged).toBe(false);
    expect(r.holding.lastValue).toBe('568.1');
    // 已有持仓是离线建的（名称暂为代码），合并带行情时名称被行情名补正
    const d2 = await freshDb();
    const acc2 = await createAccount({ name: '虚构合并补名', categoryId: 'fund', currency: 'CNY', balance: '0' }, d2, T0);
    const h2 = await addFundHolding({ accountId: acc2.id, code: '161725', shares: '100', channel: '支付宝' }, d2, T0);
    expect(h2.name).toBe('161725');
    const r2 = await addOrMergeHolding(acc2.id, { code: '161725', shares: '100', channel: '支付宝' }, d2, T0 + HOUR, QUOTE_161725);
    expect(r2.holding.name).toBe('招商中证白酒指数(LOF)A');
    expect(r2.holding.lastValue).toBe('113.62'); // 200 × 0.5681
  });

  it('findHoldingByCodeChannel：跨账户命中并带回所属账户；渠道不符/归档账户返回 null', async () => {
    const d = await freshDb();
    const acc = await createAccount({ name: '虚构已有基金', categoryId: 'fund', currency: 'CNY', balance: '0' }, d, T0);
    const h = await addFundHolding({ accountId: acc.id, code: '161725', shares: '100', channel: '理财通' }, d, T0, QUOTE_161725);
    const found = await findHoldingByCodeChannel('161725', '理财通', d);
    expect(found?.holding.id).toBe(h.id);
    expect(found?.account.id).toBe(acc.id);
    expect(found?.account.name).toBe('虚构已有基金');
    expect(await findHoldingByCodeChannel('161725', '支付宝', d)).toBeNull();
    expect(await findHoldingByCodeChannel('005827', '理财通', d)).toBeNull();
    await archiveAccount(acc.id, d, T0 + HOUR);
    expect(await findHoldingByCodeChannel('161725', '理财通', d)).toBeNull(); // 归档账户不作为合并目标
  });

  it('向导查重命中路径（funds 层）：对命中持仓所在账户再调 addOrMergeHolding 不产生新持仓/新账户余额外账户', async () => {
    const d = await freshDb();
    const acc = await createAccount({ name: '虚构向导命中', categoryId: 'fund', currency: 'CNY', balance: '568.1' }, d, T0);
    await addFundHolding({ accountId: acc.id, code: '161725', amount: '568.10', channel: '支付宝' }, d, T0, QUOTE_161725);
    const dup = await findHoldingByCodeChannel('161725', '支付宝', d);
    expect(dup).not.toBeNull();
    const r = await addOrMergeHolding(dup!.holding.accountId, { code: '161725', amount: '56.81', channel: '支付宝' }, d, T0 + HOUR, QUOTE_161725);
    expect(r.merged).toBe(true);
    expect(await d.accounts.count()).toBe(1);
    expect(await d.fundHoldings.count()).toBe(1);
    expect((await d.accounts.get(acc.id))!.balance).toBe('624.91');
  });
});

// ---------- v0.7.3 C：持仓编辑「当前金额 ⇄ 持有份额」联动 ----------

describe('持仓编辑数量联动（v0.7.3 C：resolveQuantityPatch / lastValue 直填）', () => {
  const navH: FundHolding = {
    id: 'q', accountId: 'a', code: '161725', name: '招商中证白酒指数(LOF)A', shares: '1000', costAmount: '600', boughtAt: '', channel: '支付宝',
    lastNav: '0.5681', lastNavDate: '2026-11-12', lastChgPct: '0.32', lastValue: '568.1', lastSyncedAt: T0, createdAt: T0, updatedAt: T0,
  };
  const noNavH: FundHolding = { ...navH, lastNav: '', lastNavDate: '', lastChgPct: '', lastValue: '', lastSyncedAt: 0 };

  it('金额→份额：有净值且金额为源时，份额按净值折算、市值直接记所填金额', () => {
    const p = resolveQuantityPatch(navH, { amount: '1000', shares: '1000', lastEdited: 'amount' });
    expect(p.lastValue).toBe('1000');
    expect(p.shares).toBe(sharesFromAmount('1000', '0.5681'));
    expect(Math.abs(Number(p.shares) - 1760.25)).toBeLessThan(0.01); // 1000 / 0.5681 ≈ 1,760.25
  });

  it('份额→金额方向：以份额为源（或未编辑）时只按份额保存，市值交给重算路径', () => {
    expect(resolveQuantityPatch(navH, { amount: '999', shares: '500', lastEdited: 'shares' })).toEqual({ shares: '500' });
    expect(resolveQuantityPatch(navH, { amount: '568.1', shares: '1000', lastEdited: null })).toEqual({ shares: '1000' });
  });

  it('无净值分支：金额被编辑 → 只落市值、份额不动；没动数量区 → 空 patch', () => {
    expect(resolveQuantityPatch(noNavH, { amount: '123.45', shares: '1000', lastEdited: 'amount' })).toEqual({ lastValue: '123.45' });
    expect(resolveQuantityPatch(noNavH, { amount: '', shares: '1000', lastEdited: null })).toEqual({});
    expect(resolveQuantityPatch(noNavH, { amount: '', shares: '2000', lastEdited: 'shares' })).toEqual({}); // 无净值时份额不可改
  });

  it('updateFundHolding 直填市值：无净值持仓按金额落账，账户余额随之重算', async () => {
    const d = await freshDb();
    const acc = await createAccount({ name: '虚构无净值改金额', categoryId: 'fund', currency: 'CNY', balance: '0' }, d, T0);
    const h = await addFundHolding({ accountId: acc.id, code: '161725', shares: '100', channel: '支付宝' }, d, T0);
    expect(h.lastValue).toBe('');
    const updated = await updateFundHolding(h.id, { lastValue: '123.45' }, d, T0 + HOUR);
    expect(updated.lastValue).toBe('123.45');
    expect(updated.shares).toBe('100'); // 份额保持原值
    expect((await d.accounts.get(acc.id))!.balance).toBe('123.45');
  });

  it('updateFundHolding 份额+市值同给：市值以直填为准，不被份额×净值覆盖（金额为源无尘屑）', async () => {
    const d = await freshDb();
    const acc = await createAccount({ name: '虚构金额为源', categoryId: 'fund', currency: 'CNY', balance: '0' }, d, T0);
    const h = await addFundHolding({ accountId: acc.id, code: '161725', shares: '1000', channel: '支付宝' }, d, T0, QUOTE_161725);
    const updated = await updateFundHolding(h.id, { shares: '2000', lastValue: '1000' }, d, T0 + HOUR);
    expect(updated.shares).toBe('2000');
    expect(updated.lastValue).toBe('1000'); // 不是 2000 × 0.5681 = 1136.2
    expect((await d.accounts.get(acc.id))!.balance).toBe('1000');
  });

  it('updateFundHolding 直填市值非法/负数被拒绝', async () => {
    const d = await freshDb();
    const acc = await createAccount({ name: '虚构市值非法', categoryId: 'fund', currency: 'CNY', balance: '0' }, d, T0);
    const h = await addFundHolding({ accountId: acc.id, code: '161725', shares: '100', channel: '支付宝' }, d, T0);
    await expect(updateFundHolding(h.id, { lastValue: 'abc' }, d, T0 + HOUR)).rejects.toThrow('格式不正确');
    await expect(updateFundHolding(h.id, { lastValue: '-1' }, d, T0 + HOUR)).rejects.toThrow('不能为负');
  });
});

// ---------- v0.7.3 D：金额一律到分（写入取整 / 同步防尘 / 显示口径与加密豁免） ----------

describe('金额一律到分（v0.7.3 D）', () => {
  it('roundToCents：四舍五入（远离零）到 2 位，scaled 精确无浮点误差', () => {
    expect(roundToCents('9.22999997')).toBe('9.23');
    expect(roundToCents('0.005')).toBe('0.01');
    expect(roundToCents('-0.005')).toBe('-0.01');
    expect(roundToCents('1.005')).toBe('1.01');
    expect(roundToCents('0.004')).toBe('0');
    expect(roundToCents('568.1')).toBe('568.1');
    expect(roundToCents('-31.9')).toBe('-31.9');
    expect(roundToCents('0')).toBe('0');
  });

  it('显示口径：法币 2 位、加密货币全精度（formatMoney / isCryptoCurrency）', () => {
    expect(isCryptoCurrency('BTC')).toBe(true);
    expect(isCryptoCurrency('usdt')).toBe(true);
    expect(isCryptoCurrency('CNY')).toBe(false);
    expect(formatMoney('9.22999997', 'CNY')).toBe('9.23');
    expect(formatMoney('0.005', 'BTC')).toBe('0.005'); // 取整到分会归零，加密必须保留全精度
    expect(formatMoney('9.22999997', 'USDT')).toBe('9.22999997'); // 稳定币在加密集合内，同样豁免
    expect(formatMoney('568.1', 'CNY')).toBe('568.10');
    expect(formatMoney('0', 'CNY')).toBe('0.00');
  });

  const QUOTE_GF: FundQuote = { code: '161725', name: '广发纳斯达克100ETF联接(QDII)A', navDate: '2026-11-12', nav: '7.7558', navChgPct: '0.1', estNav: null, estChgPct: null, estTime: null };

  it('同步防尘：9.23 按净值 7.7558 折算份额再同步，余额恰为 9.23 且零历史新增、重复同步幂等', async () => {
    const d = await freshDb();
    const acc = await createAccount({ name: '虚构广发纳指', categoryId: 'fund', currency: 'CNY', balance: '9.23' }, d, T0);
    const h = await addFundHolding({ accountId: acc.id, code: '161725', amount: '9.23', channel: '理财通' }, d, T0 + HOUR, QUOTE_GF);
    // 前提：份额是 8 位精度折算值（9.23 / 7.7558），份额×净值全精度反算会带尘屑
    expect(h.shares).toBe(sharesFromAmount('9.23', '7.7558'));
    expect(h.lastValue).toBe('9.23');
    const recCount = () => d.balanceRecords.where('accountId').equals(acc.id).count();
    const before = await recCount();
    const quotes = new Map([['161725', QUOTE_GF]]);
    await applyQuotes(d, await d.fundHoldings.toArray(), quotes, T0 + DAY);
    expect((await d.fundHoldings.get(h.id))!.lastValue).toBe('9.23'); // 不是 9.22999997
    expect((await d.accounts.get(acc.id))!.balance).toBe('9.23');
    expect(await recCount()).toBe(before); // 没有 -0.00000003 的假记录
    await applyQuotes(d, await d.fundHoldings.toArray(), quotes, T0 + 2 * DAY);
    expect(await recCount()).toBe(before); // 幂等
    expect((await d.accounts.get(acc.id))!.balance).toBe('9.23');
  });

  it('applyQuotes 写入即取整：份额×净值的派生市值落库为分精度', async () => {
    const d = await freshDb();
    const acc = await createAccount({ name: '虚构派生取整', categoryId: 'fund', currency: 'CNY', balance: '0' }, d, T0);
    const shares = sharesFromAmount('9.23', '7.7558');
    const h = await addFundHolding({ accountId: acc.id, code: '161725', shares, channel: '理财通' }, d, T0);
    expect(h.lastValue).toBe('');
    await applyQuotes(d, await d.fundHoldings.toArray(), new Map([['161725', QUOTE_GF]]), T0 + DAY);
    expect((await d.fundHoldings.get(h.id))!.lastValue).toBe('9.23');
    expect((await d.accounts.get(acc.id))!.balance).toBe('9.23');
  });

  it('存量尘埃静默规范化：余额/市值 9.22999997 经重算变 9.23，不写历史记录', async () => {
    const d = await freshDb();
    const acc = await createAccount({ name: '虚构存量尘埃', categoryId: 'fund', currency: 'CNY', balance: '9.22999997' }, d, T0);
    const h = await addFundHolding({ accountId: acc.id, code: '161725', shares: '1.19', channel: '理财通' }, d, T0);
    // 伪造存量尘埃（旧版本写入的全精度市值）
    await d.fundHoldings.put({ ...(await d.fundHoldings.get(h.id))!, lastNav: '7.7558', lastNavDate: '2026-11-12', lastValue: '9.22999997', lastSyncedAt: T0 });
    const before = await d.balanceRecords.where('accountId').equals(acc.id).count();
    const updated = await rebalanceFundAccounts(d, [acc.id], T0 + HOUR);
    expect(updated).toEqual([]); // 没有落账
    expect(await d.balanceRecords.where('accountId').equals(acc.id).count()).toBe(before);
    expect((await d.accounts.get(acc.id))!.balance).toBe('9.23');
    expect((await d.fundHoldings.get(h.id))!.lastValue).toBe('9.23');
  });
});

describe('总览持仓明细展开判定（v0.7.2：overviewHoldingRows）', () => {
  const mk = (partial: Partial<FundHolding>): FundHolding => ({
    id: 'h', accountId: 'a', code: '161725', name: '招商中证白酒指数(LOF)A', shares: '1000', costAmount: '', boughtAt: '', channel: '支付宝',
    lastNav: '', lastNavDate: '', lastChgPct: '', lastValue: '', lastSyncedAt: 0, createdAt: T0, updatedAt: T0, ...partial,
  });
  it('无持仓 → null（不展开）', () => {
    expect(overviewHoldingRows('某账户', [])).toBeNull();
  });
  it('恰 1 只且与账户同名 → null（避免同名重复两行）', () => {
    const h = mk({ lastValue: '568.1' });
    expect(overviewHoldingRows(h.name, [h])).toBeNull();
  });
  it('恰 1 只但账户名不同 → 展开该只', () => {
    const h = mk({ lastValue: '568.1' });
    const rows = overviewHoldingRows('支付宝基金', [h]);
    expect(rows?.map((r) => r.id)).toEqual(['h']);
  });
  it('多只 → 按市值降序，未同步市值的排最后，且不改原数组', () => {
    const a = mk({ id: 'a', name: '甲', lastValue: '300' });
    const b = mk({ id: 'b', name: '乙', lastValue: '' });
    const c = mk({ id: 'c', name: '丙', lastValue: '668.1' });
    const input = [a, b, c];
    const rows = overviewHoldingRows('基金账户', input);
    expect(rows?.map((r) => r.id)).toEqual(['c', 'a', 'b']);
    expect(input.map((r) => r.id)).toEqual(['a', 'b', 'c']);
  });
});

describe('存量自愈：编辑撞键自动合并（v0.8.0：healDuplicateAfterEdit）', () => {
  it('把一笔的渠道改成与另一笔一致后保存 → 两笔自动合并成一笔（份额/成本相加、boughtAt 取早）', async () => {
    const d = await freshDb();
    const { acc, h } = await seedFundAccount(d); // 161725 · 支付宝 · 1000 份 · 成本 600
    await updateFundHolding(h.id, { boughtAt: '2026-11-01' }, d, T0 + HOUR);
    const other = await addFundHolding({ accountId: acc.id, code: '161725', shares: '500', costAmount: '400', channel: '理财通', boughtAt: '2026-10-10' }, d, T0);
    expect(other.id).not.toBe(h.id);
    // 模拟用户在编辑页把渠道改成「理财通」并保存（updateFundHolding 落库后触发自愈）
    await updateFundHolding(h.id, { channel: '理财通' }, d, T0 + 2 * HOUR);
    const r = await healDuplicateAfterEdit(h.id, d, T0 + 3 * HOUR);
    expect(r.merged).toBe(true);
    const all = await d.fundHoldings.where('accountId').equals(acc.id).toArray();
    expect(all).toHaveLength(1);
    expect(all[0].id).toBe(h.id); // 被编辑的一笔是存续方
    expect(all[0].shares).toBe('1500');
    expect(all[0].costAmount).toBe('1000');
    expect(all[0].boughtAt).toBe('2026-10-10');
    expect(all[0].channel).toBe('理财通');
  });

  it('无撞键时什么都不动', async () => {
    const d = await freshDb();
    const { acc, h } = await seedFundAccount(d);
    const r = await healDuplicateAfterEdit(h.id, d, T0 + HOUR);
    expect(r.merged).toBe(false);
    expect(await d.fundHoldings.where('accountId').equals(acc.id).count()).toBe(1);
  });

  it('撞键且一笔成本未知 → 合并后成本仍未知；无净值时市值相加并回写账户余额', async () => {
    const d = await freshDb();
    const acc = await createAccount({ name: '虚构理财通基金', categoryId: 'fund', currency: 'CNY', balance: '0' }, d, T0);
    const a = await addFundHolding({ accountId: acc.id, code: '161725', shares: '1000', costAmount: '600', channel: '支付宝' }, d, T0);
    const b = await addFundHolding({ accountId: acc.id, code: '161725', shares: '500', channel: '理财通' }, d, T0);
    await d.fundHoldings.update(a.id, { lastValue: '568.1' });
    await d.fundHoldings.update(b.id, { lastValue: '284.05' });
    await updateFundHolding(a.id, { channel: '理财通' }, d, T0 + HOUR);
    const r = await healDuplicateAfterEdit(a.id, d, T0 + 2 * HOUR);
    expect(r.merged).toBe(true);
    expect(r.holding?.costAmount).toBe(''); // 任一笔未知 → 合并后仍未知，不编造
    expect(r.holding?.lastValue).toBe('852.15'); // 568.1 + 284.05
    expect((await d.accounts.get(acc.id))?.balance).toBe('852.15'); // 余额经「加仓」口径重算
  });
});

describe('今日收益汇总：官方+估算并存（v0.8.1，Bug-4 回归）', () => {
  const official: FundHolding = {
    id: 'o', accountId: 'a', code: '161725', name: '招商中证白酒指数(LOF)A', shares: '1000', costAmount: '', boughtAt: '', channel: '支付宝',
    lastNav: '0.5681', lastNavDate: '2026-11-12', lastChgPct: '0.32', lastValue: '568.1', lastSyncedAt: T0, createdAt: T0, updatedAt: T0,
  };
  const stale: FundHolding = { ...official, id: 'e', code: '008702', name: '华夏黄金ETF联接C', lastNav: '1.8354', lastNavDate: '2026-11-11', lastChgPct: '-2.40', lastValue: '1835.4' };
  it('两者并存 → kind=mixed，官方与估算两部分都保留、合计为两者之和（旧行为：估算被静默丢弃却标已确认）', () => {
    const quotes = new Map<string, FundQuote>([
      ['008702', { code: '008702', name: '华夏黄金ETF联接C', navDate: '2026-11-11', nav: '1.8354', navChgPct: '-2.40', estNav: '1.8400', estChgPct: '0.25', estTime: '2026-11-12 10:00' }],
    ]);
    const s = summarizeTodayProfit([official, stale], quotes, '2026-11-12');
    expect(s?.kind).toBe('mixed');
    expect(Math.abs(Number(s!.officialAmount) - 1.81)).toBeLessThan(0.01); // 568.1 × 0.32 / 100.32
    expect(s!.estimateAmount).toBe('4.6'); // 1000 × (1.8400 − 1.8354)
    expect(Math.abs(Number(s!.amount) - 6.41)).toBeLessThan(0.01); // 合计 = 两部分之和
    expect(s!.estTime).toBe('2026-11-12 10:00');
  });
  it('只有官方 → kind=official 且 estimateAmount 为 null；只有估算 → kind=estimate 且 officialAmount 为 null', () => {
    const so = summarizeTodayProfit([official], new Map(), '2026-11-12');
    expect(so).toMatchObject({ kind: 'official', estimateAmount: null });
    const quotes = new Map<string, FundQuote>([
      ['008702', { code: '008702', name: '华夏黄金ETF联接C', navDate: '2026-11-11', nav: '1.8354', navChgPct: '-2.40', estNav: '1.8400', estChgPct: '0.25', estTime: '2026-11-12 10:00' }],
    ]);
    const se = summarizeTodayProfit([stale], quotes, '2026-11-12');
    expect(se).toMatchObject({ kind: 'estimate', officialAmount: null, estimateAmount: '4.6' });
  });
});

/** 直接拼一笔持仓行（绕过 addFundHolding 的拦截，模拟存量数据） */
function rawHolding(partial: Partial<FundHolding> & { accountId: string }): FundHolding {
  return {
    id: 'raw-1', code: '000198', name: '天弘余额宝货币', shares: '500', costAmount: '', boughtAt: '', channel: '支付宝',
    planCycle: '', planDay: 0, planAmount: '', planSetAt: '', planLastApplied: '',
    lastNav: '', lastNavDate: '', lastChgPct: '', lastValue: '', lastSyncedAt: 0, createdAt: T0, updatedAt: T0,
    ...partial,
  };
}

describe('货币基金陷阱拆解（v0.8.1，Bug-3 回归）', () => {
  it('仅剩货币持仓时改「当前金额」→ 余额跟着变（旧行为：市值脱离余额、余额冻结无从修正）', async () => {
    const d = await freshDb();
    const acc = await createAccount({ name: '虚构货币基金账户', categoryId: 'fund', currency: 'CNY', balance: '500' }, d, T0);
    await d.fundHoldings.add(rawHolding({ accountId: acc.id, lastValue: '500' }));
    await updateFundHolding('raw-1', { lastValue: '800' }, d, T0 + HOUR);
    expect((await d.accounts.get(acc.id))!.balance).toBe('800');
  });

  it('混合账户：货币持仓的手动金额计入余额，且不被净值同步覆盖', async () => {
    const d = await freshDb();
    const { acc } = await seedFundAccount(d); // 白酒 1000 份（未同步）
    await d.fundHoldings.add(rawHolding({ accountId: acc.id, lastValue: '500' }));
    const quotes = new Map<string, FundQuote>([
      ['161725', QUOTE_161725],
      ['000198', { code: '000198', name: '天弘余额宝货币', navDate: '2026-11-12', nav: '0.2125', navChgPct: null, estNav: null, estChgPct: null, estTime: null }],
    ]);
    const r = await applyQuotes(d, await d.fundHoldings.toArray(), quotes, T0 + DAY);
    expect(r.skipped).toEqual(['000198']); // 本地已是货币名：跳过同步
    expect((await d.fundHoldings.get('raw-1'))!.lastValue).toBe('500'); // 手动金额不被覆盖
    expect((await d.accounts.get(acc.id))!.balance).toBe('1068.1'); // 568.1（白酒净值） + 500（货币手动金额），钱不再消失
  });

  it('只有货币持仓且金额未填时不接管：用户手动记的余额不被清零', async () => {
    const d = await freshDb();
    const acc = await createAccount({ name: '虚构货币基金账户', categoryId: 'fund', currency: 'CNY', balance: '500' }, d, T0);
    await d.fundHoldings.add(rawHolding({ accountId: acc.id, lastValue: '' }));
    const updated = await rebalanceFundAccounts(d, [acc.id], T0 + HOUR);
    expect(updated).toEqual([]);
    expect((await d.accounts.get(acc.id))!.balance).toBe('500');
  });
});

describe('持仓币种护栏（v0.8.1，Bug-5 回归）', () => {
  it('addFundHolding：往 USD 账户挂仓被拦截（带不带行情都拦）', async () => {
    const d = await freshDb();
    const usd = await createAccount({ name: '虚构美元基金账户', categoryId: 'fund', currency: 'USD', balance: '100' }, d, T0);
    await expect(addFundHolding({ accountId: usd.id, code: '161725', shares: '100', channel: '支付宝' }, d, T0)).rejects.toThrow('人民币');
    await expect(addFundHolding({ accountId: usd.id, code: '161725', shares: '100', channel: '支付宝' }, d, T0, QUOTE_161725)).rejects.toThrow('人民币');
    expect(await d.fundHoldings.count()).toBe(0);
  });

  it('addOrMergeHolding：存量污染账户的合并路径同样被拦截', async () => {
    const d = await freshDb();
    const usd = await createAccount({ name: '虚构美元基金账户', categoryId: 'fund', currency: 'USD', balance: '100' }, d, T0);
    await d.fundHoldings.add(rawHolding({ accountId: usd.id, code: '161725', name: '招商中证白酒指数(LOF)A', lastNav: '0.5681', lastValue: '150' }));
    await expect(addOrMergeHolding(usd.id, { code: '161725', shares: '100', channel: '支付宝' }, d, T0)).rejects.toThrow('人民币');
  });

  it('updateFundHolding：把持仓移仓到 USD 账户被拦截，持仓留在原账户', async () => {
    const d = await freshDb();
    const { acc, h } = await seedFundAccount(d);
    const usd = await createAccount({ name: '虚构美元账户', categoryId: 'fund', currency: 'USD', balance: '100' }, d, T0);
    await expect(updateFundHolding(h.id, { accountId: usd.id }, d, T0 + HOUR)).rejects.toThrow('人民币');
    expect((await d.fundHoldings.get(h.id))!.accountId).toBe(acc.id);
  });

  it('applyPositionChange：存量污染账户继续加仓被拦截', async () => {
    const d = await freshDb();
    const usd = await createAccount({ name: '虚构美元基金账户', categoryId: 'fund', currency: 'USD', balance: '100' }, d, T0);
    await d.fundHoldings.add(rawHolding({ accountId: usd.id, code: '161725', name: '招商中证白酒指数(LOF)A', lastNav: '0.5681', lastNavDate: '2026-11-12', lastValue: '150' }));
    await expect(applyPositionChange('raw-1', { amount: '10', direction: 'add', note: '加仓' }, d, T0)).rejects.toThrow('人民币');
  });

  it('rebalanceFundAccounts / 同步接管：人民币市值绝不写进 USD 账户余额', async () => {
    const d = await freshDb();
    const usd = await createAccount({ name: '虚构美元基金账户', categoryId: 'fund', currency: 'USD', balance: '100' }, d, T0);
    await d.fundHoldings.add(rawHolding({ accountId: usd.id, code: '161725', name: '招商中证白酒指数(LOF)A', lastValue: '150' }));
    const updated = await rebalanceFundAccounts(d, [usd.id], T0 + HOUR);
    expect(updated).toEqual([]);
    expect((await d.accounts.get(usd.id))!.balance).toBe('100'); // 修复前会被写成 150（按美元计入总资产）
    expect(await d.balanceRecords.where('accountId').equals(usd.id).count()).toBe(1); // 只有初始记录
  });
});
