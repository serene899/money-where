import { describe, expect, it } from 'vitest';
import { EXCHANGE_ADAPTERS, PLANNED_EXCHANGES, exchangeAdapterById, type ExchangeAdapter } from '../src/lib/exchanges';
import {
  applyExchangeBalances,
  exchangeAccountKey,
  exchangeAccountName,
  getStoredCredentials,
  saveExchangeCredentials,
  syncExchange,
} from '../src/lib/exchanges/sync';
import { createAccount } from '../src/lib/repo';
import { freshDb, HOUR, T0 } from './helpers';

/**
 * 多交易所架构的通用性证明：用一个虚构适配器（TESTEX，两项凭证、子账户「现货」）
 * 走完整引擎——建户/更新/归零/防接管/归档跳过/失败保数据都与平台无关地成立。
 * 新增真实平台时只需写适配器，这套引擎行为不应有任何变化。
 */
const stubAdapter: ExchangeAdapter = {
  id: 'TESTEX',
  displayName: '测试所',
  credentialFields: [
    { key: 'apiKey', label: 'API Key', secret: false, placeholder: '' },
    { key: 'secret', label: 'Secret Key', secret: true, placeholder: '' },
  ],
  setupSteps: [],
  async fetchSnapshot() {
    return {
      balances: [
        { sub: '现货', ccy: 'USDT', balance: '10' },
        { sub: '现货', ccy: 'DOGE', balance: '100' },
      ],
      positions: [{ instId: 'DOGE-USDT-SWAP', instType: 'SWAP', posSide: 'long', pos: '3', avgPx: '0.1', markPx: '0.12', upl: '0.6', lever: '3', mgnMode: 'cross', ccy: 'USDT' }],
    };
  },
};

describe('多交易所注册表', () => {
  it('本版只启用 OKX；币安/Gate.io/Kraken/Bybit 为未接入占位，不在适配器表里', () => {
    expect(EXCHANGE_ADAPTERS.map((a) => a.id)).toEqual(['OKX']);
    expect(exchangeAdapterById('OKX')?.displayName).toBe('OKX');
    expect(PLANNED_EXCHANGES.map((p) => p.id)).toEqual(['币安', 'Gate.io', 'Kraken', 'Bybit']);
    for (const p of PLANNED_EXCHANGES) expect(exchangeAdapterById(p.id)).toBeUndefined();
  });

  it('OKX 适配器声明三项凭证（apiKey/secret/passphrase）；拼名与反推键按平台 id 工作', () => {
    const okx = exchangeAdapterById('OKX')!;
    expect(okx.credentialFields.map((f) => f.key)).toEqual(['apiKey', 'secret', 'passphrase']);
    expect(exchangeAccountName('OKX', '交易账户', 'USDT')).toBe('交易所 · OKX · 交易账户 · USDT');
    expect(exchangeAccountKey({ name: '交易所 · OKX · 交易账户 · USDT', currency: 'USDT' }, 'OKX')).toBe('交易账户|USDT');
    expect(exchangeAccountKey({ name: '交易所 · OKX · 交易账户 · USDT', currency: 'USDT' }, '币安')).toBeNull();
    expect(exchangeAccountKey({ name: '我的小金库', currency: 'USDT' }, 'OKX')).toBeNull();
  });
});

describe('通用引擎（虚构适配器 TESTEX）', () => {
  it('两项凭证即可保存与同步：按适配器 id 建户、syncSource 与 platform 均为平台 id', async () => {
    const db = await freshDb();
    await saveExchangeCredentials(stubAdapter, { apiKey: 'k', secret: 's' }, db, T0);
    expect((await getStoredCredentials(stubAdapter, db))?.values).toEqual({ apiKey: 'k', secret: 's' });
    const r = await syncExchange(stubAdapter, db, fetch, T0);
    expect(r).toMatchObject({ ok: true, created: 2, positions: 1 });
    const accounts = await db.accounts.toArray();
    expect(accounts.map((a) => a.name).sort()).toEqual(['交易所 · TESTEX · 现货 · DOGE', '交易所 · TESTEX · 现货 · USDT']);
    for (const a of accounts) expect(a).toMatchObject({ syncSource: 'TESTEX', platform: 'TESTEX', categoryId: 'exchange' });
  });

  it('跨平台互不干扰：TESTEX 的归零不碰 OKX 的同步账户，防接管只认本平台所有权', async () => {
    const db = await freshDb();
    // 先有一个 OKX 同步账户（手动构造，模拟已同步状态）
    const okxAcc = await createAccount({ name: '交易所 · OKX · 交易账户 · USDT', categoryId: 'exchange', currency: 'USDT', balance: '500', platform: 'OKX', syncSource: 'OKX' }, db, T0);
    await saveExchangeCredentials(stubAdapter, { apiKey: 'k', secret: 's' }, db, T0);
    const r = await syncExchange(stubAdapter, db, fetch, T0 + HOUR);
    expect(r.ok).toBe(true);
    expect((await db.accounts.get(okxAcc.id))!.balance).toBe('500');
    // 再对 TESTEX 落一份空余额：只归零 TESTEX 自己的账户
    const zeroed = await applyExchangeBalances(db, stubAdapter, [], T0 + 2 * HOUR);
    expect(zeroed.zeroed).toBe(2);
    expect((await db.accounts.get(okxAcc.id))!.balance).toBe('500');
  });

  it('适配器抛错时引擎只记状态、不落账（错误文案由适配器提供）', async () => {
    const db = await freshDb();
    const failing: ExchangeAdapter = {
      ...stubAdapter,
      async fetchSnapshot() {
        throw new Error('适配器内部错误（不应直接示人）');
      },
    };
    await saveExchangeCredentials(failing, { apiKey: 'k', secret: 's' }, db, T0);
    const r = await syncExchange(failing, db, fetch, T0);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain('同步失败');
    expect(await db.accounts.toArray()).toHaveLength(0);
  });
});
