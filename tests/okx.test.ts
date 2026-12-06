import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { currentHoldings, totalsByCurrency } from '../src/lib/calc';
import { exportBackup, parseBackup } from '../src/lib/backup';
import { positionDirectionLabel } from '../src/lib/exchanges';
import { OKX_READONLY_PATHS, okxAdapter, okxDecimal, okxSign, okxTimestamp, parseOkxFundingBalances, parseOkxPositions, parseOkxTradingBalances } from '../src/lib/exchanges/okx';
import {
  applyExchangeBalances,
  deleteExchangeCredentials,
  exchangeCredentialsKey,
  exchangePositionsKey,
  exchangeSyncStateKey,
  parseExchangePositionsCache,
  parseExchangeSyncState,
  parseStoredCredentials,
  saveExchangeCredentials,
  shouldAutoSyncExchange,
  syncExchange,
} from '../src/lib/exchanges/sync';
import { archiveAccount, createAccount, getSetting, restoreAccount, setSetting } from '../src/lib/repo';
import { DAY, freshDb, HOUR, T0 } from './helpers';

// ---------- 合成 fixture（虚构数据，与真实 OKX 响应同构） ----------
const TRADING = {
  code: '0',
  msg: '',
  data: [
    {
      totalEq: '240.75',
      details: [
        { ccy: 'USDT', eq: '200.5', availBal: '150.25', frozenBal: '50.25' },
        { ccy: 'BTC', eq: '0.005', availBal: '0.005', frozenBal: '0' },
        { ccy: 'ETH', eq: '0', availBal: '0', frozenBal: '0' },
      ],
    },
  ],
};
const FUNDING = { code: '0', msg: '', data: [{ ccy: 'USDC', bal: '50', availBal: '50', frozenBal: '0' }] };
const POSITIONS = {
  code: '0',
  msg: '',
  data: [
    { instId: 'BTC-USDT-SWAP', instType: 'SWAP', posSide: 'long', pos: '2.5', avgPx: '67000.5', markPx: '68000.25', upl: '12.34', lever: '10', mgnMode: 'isolated', ccy: 'USDT' },
    { instId: 'ETH-USDT-SWAP', instType: 'SWAP', posSide: 'short', pos: '0', avgPx: '3000', markPx: '3100', upl: '0', lever: '5', mgnMode: 'cross', ccy: 'USDT' },
  ],
};

interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
}

function fakeOkxFetch(bodies: Record<string, unknown>, status = 200) {
  const calls: RecordedCall[] = [];
  const fn = async (input: unknown, init?: { method?: string; headers?: Record<string, string> }) => {
    const url = String(input);
    calls.push({ url, method: init?.method ?? 'GET', headers: init?.headers ?? {} });
    const body = bodies[new URL(url).pathname];
    if (body === undefined) return new Response(JSON.stringify({ code: '404', msg: 'not found' }), { status: 404 });
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  };
  return { fn: fn as unknown as typeof fetch, calls };
}

const ALL_OK = { '/api/v5/account/balance': TRADING, '/api/v5/asset/balances': FUNDING, '/api/v5/account/positions': POSITIONS };
const CREDS = { apiKey: 'test-api-key-1234', secret: 'test-secret-abcdef', passphrase: 'test-passphrase' };

describe('OKX 签名', () => {
  it('官方文档示例输入（secret/时间戳/路径均为 OKX 文档原文）→ 与独立 Node crypto 实现一致，并固定期望值', async () => {
    const secret = '22582BD0CFF14C41EDBF1AB98506286D'; // OKX 官方文档中的示例 SecretKey
    const ts = '2020-12-08T09:08:57.715Z'; // OKX 官方文档中的示例时间戳
    const path = '/api/v5/account/balance?ccy=BTC'; // OKX 官方文档签名示例的 requestPath
    const expected = createHmac('sha256', secret).update(`${ts}GET${path}`).digest('base64');
    // 期望值由独立实现（Node crypto）对官方示例输入算出并固定于此，防止两边同错
    expect(expected).toBe('HiZhvSfMtWJA3uUIVXV3a/bSXNPCWvYFXoGCVS8V4zY=');
    await expect(okxSign(secret, ts, 'GET', path)).resolves.toBe(expected);
  });

  it('另一组输入与 Node crypto 交叉验证一致', async () => {
    const expected = createHmac('sha256', 'another-secret').update('2026-01-01T00:00:00.000ZGET/api/v5/account/positions').digest('base64');
    await expect(okxSign('another-secret', '2026-01-01T00:00:00.000Z', 'GET', '/api/v5/account/positions')).resolves.toBe(expected);
  });

  it('时间戳格式为 ISO8601 UTC 带毫秒', () => {
    expect(okxTimestamp(T0)).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(okxTimestamp(T0)).toBe(new Date(T0).toISOString());
  });
});

describe('OKX 金额归一与响应解析', () => {
  it('okxDecimal：超 8 位小数四舍五入到 8 位，非法值返回 null', () => {
    expect(okxDecimal('200.5')).toBe('200.5');
    expect(okxDecimal('1.234567891')).toBe('1.23456789');
    expect(okxDecimal('0.000000001')).toBe('0');
    expect(okxDecimal('0.000000015')).toBe('0.00000002');
    expect(okxDecimal('-12.34567895')).toBe('-12.34567895'); // 恰好 8 位，不进位
    expect(okxDecimal('-12.345678959')).toBe('-12.34567896'); // 第 9 位为 9，远离零进位
    expect(okxDecimal('abc')).toBeNull();
    expect(okxDecimal('')).toBeNull();
    expect(okxDecimal(undefined)).toBeNull();
  });

  it('parseOkxTradingBalances：取 details 的 eq/availBal/frozenBal，币种大写', () => {
    const rows = parseOkxTradingBalances(TRADING.data);
    expect(rows).toHaveLength(3);
    expect(rows[0]).toEqual({ ccy: 'USDT', eq: '200.5', availBal: '150.25', frozenBal: '50.25' });
    expect(parseOkxTradingBalances(null)).toEqual([]);
    expect(parseOkxTradingBalances([{ details: 'x' }])).toEqual([]);
  });

  it('parseOkxFundingBalances 与 parseOkxPositions：持仓量为 0 的行被过滤', () => {
    expect(parseOkxFundingBalances(FUNDING.data)).toEqual([{ ccy: 'USDC', bal: '50', availBal: '50', frozenBal: '0' }]);
    const pos = parseOkxPositions(POSITIONS.data);
    expect(pos).toHaveLength(1);
    expect(pos[0]).toMatchObject({ instId: 'BTC-USDT-SWAP', posSide: 'long', pos: '2.5', upl: '12.34', lever: '10', mgnMode: 'isolated', ccy: 'USDT' });
  });

  it('positionDirectionLabel：long/short 直读，net 看符号', () => {
    expect(positionDirectionLabel({ posSide: 'long', pos: '2.5' })).toBe('多');
    expect(positionDirectionLabel({ posSide: 'short', pos: '-2.5' })).toBe('空');
    expect(positionDirectionLabel({ posSide: 'net', pos: '-1' })).toBe('空');
    expect(positionDirectionLabel({ posSide: 'net', pos: '1' })).toBe('多');
  });
});

describe('OKX 同步落账（经通用引擎，合成 fixture）', () => {
  it('首次同步：按币种新建同步账户（交易账户用 eq、资金账户用 bal），零余额不建户，持仓只缓存不落账', async () => {
    const db = await freshDb();
    await saveExchangeCredentials(okxAdapter, CREDS, db, T0);
    const { fn, calls } = fakeOkxFetch(ALL_OK);
    const r = await syncExchange(okxAdapter, db, fn, T0);
    expect(r).toMatchObject({ ok: true, created: 3, updated: 0, positions: 1 });

    const accounts = await db.accounts.toArray();
    expect(accounts.map((a) => a.name).sort()).toEqual(['交易所 · OKX · 交易账户 · BTC', '交易所 · OKX · 交易账户 · USDT', '交易所 · OKX · 资金 · USDC'].sort());
    const usdt = accounts.find((a) => a.currency === 'USDT')!;
    expect(usdt).toMatchObject({ categoryId: 'exchange', platform: 'OKX', syncSource: 'OKX', balance: '200.5' });
    // 持仓未实现盈亏 12.34 没有变成任何账户余额：总资产口径不重复计算
    const totals = totalsByCurrency(currentHoldings(accounts));
    expect(totals.find((t) => t.currency === 'USDT')!.total.toString()).toBe('20050000000');
    // 持仓缓存已写入，同步状态已记录（按平台分键）
    const cache = parseExchangePositionsCache(await getSetting(exchangePositionsKey('OKX'), null, db));
    expect(cache?.positions).toHaveLength(1);
    const state = parseExchangeSyncState(await getSetting(exchangeSyncStateKey('OKX'), null, db));
    expect(state).toMatchObject({ lastOkAt: T0, lastError: null, positionCount: 1 });
    // 请求侧：全部 GET、只打白名单端点、凭证只在请求头、secret 不出现于 URL
    expect(calls).toHaveLength(3);
    for (const c of calls) {
      expect(c.method).toBe('GET');
      expect(OKX_READONLY_PATHS).toContain(new URL(c.url).pathname);
      expect(c.headers['OK-ACCESS-KEY']).toBe(CREDS.apiKey);
      expect(c.headers['OK-ACCESS-PASSPHRASE']).toBe(CREDS.passphrase);
      expect(c.headers['OK-ACCESS-SIGN']).toBeTruthy();
      expect(c.url).not.toContain(CREDS.secret);
    }
  });

  it('再次同步：余额变化走 recordBalance 并注明来源；币种消失归零；无变化不产生新记录', async () => {
    const db = await freshDb();
    await saveExchangeCredentials(okxAdapter, CREDS, db, T0);
    await syncExchange(okxAdapter, db, fakeOkxFetch(ALL_OK).fn, T0);
    const changed = {
      ...ALL_OK,
      '/api/v5/account/balance': { code: '0', msg: '', data: [{ totalEq: '150', details: [{ ccy: 'USDT', eq: '150', availBal: '150', frozenBal: '0' }] }] },
    };
    const r2 = await syncExchange(okxAdapter, db, fakeOkxFetch(changed).fn, T0 + HOUR);
    expect(r2).toMatchObject({ ok: true, created: 0, updated: 2, zeroed: 1 });
    const accounts = await db.accounts.toArray();
    expect(accounts.find((a) => a.currency === 'USDT')!.balance).toBe('150');
    expect(accounts.find((a) => a.currency === 'BTC')!.balance).toBe('0'); // 归零不删户
    const usdtRecs = await db.balanceRecords.where('accountId').equals(accounts.find((a) => a.currency === 'USDT')!.id).toArray();
    expect(usdtRecs).toHaveLength(2);
    expect(usdtRecs.some((x) => x.note === 'OKX 同步' && x.balance === '150')).toBe(true);
    // 第三次同数据同步：零写入
    const before = (await db.balanceRecords.toArray()).length;
    const r3 = await syncExchange(okxAdapter, db, fakeOkxFetch(changed).fn, T0 + 2 * HOUR);
    expect(r3).toMatchObject({ ok: true, updated: 0, created: 0 });
    expect((await db.balanceRecords.toArray()).length).toBe(before);
  });

  it('同名手动账户绝不被接管：跳过并记入 conflicts，其余币种照常同步', async () => {
    const db = await freshDb();
    const manual = await createAccount({ name: '交易所 · OKX · 交易账户 · USDT', categoryId: 'exchange', currency: 'USDT', balance: '999', platform: 'OKX' }, db, T0);
    expect(manual.syncSource).toBeUndefined();
    await saveExchangeCredentials(okxAdapter, CREDS, db, T0);
    const r = await syncExchange(okxAdapter, db, fakeOkxFetch(ALL_OK).fn, T0 + HOUR);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.conflicts).toEqual(['交易所 · OKX · 交易账户 · USDT']);
    const after = await db.accounts.get(manual.id);
    expect(after!.balance).toBe('999');
    expect(after!.syncSource).toBeUndefined();
    // BTC / USDC 仍被同步建户
    expect((await db.accounts.toArray()).filter((a) => a.syncSource === 'OKX').map((a) => a.currency).sort()).toEqual(['BTC', 'USDC']);
  });

  it('同步失败（401）：不改动任何已有数据，只记录错误状态', async () => {
    const db = await freshDb();
    await saveExchangeCredentials(okxAdapter, CREDS, db, T0);
    await syncExchange(okxAdapter, db, fakeOkxFetch(ALL_OK).fn, T0);
    const accountsBefore = JSON.stringify(await db.accounts.toArray());
    const cacheBefore = await getSetting(exchangePositionsKey('OKX'), null, db);
    const r = await syncExchange(okxAdapter, db, fakeOkxFetch(ALL_OK, 401).fn, T0 + HOUR);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain('密钥无效或权限不足');
    expect(JSON.stringify(await db.accounts.toArray())).toBe(accountsBefore);
    expect(await getSetting(exchangePositionsKey('OKX'), null, db)).toEqual(cacheBefore);
    const state = parseExchangeSyncState(await getSetting(exchangeSyncStateKey('OKX'), null, db));
    expect(state?.lastOkAt).toBe(T0);
    expect(state?.lastError).toContain('密钥');
  });

  it('已归档的同步账户不被复活、不被归零', async () => {
    const db = await freshDb();
    await saveExchangeCredentials(okxAdapter, CREDS, db, T0);
    await syncExchange(okxAdapter, db, fakeOkxFetch(ALL_OK).fn, T0);
    const btc = (await db.accounts.toArray()).find((a) => a.currency === 'BTC')!;
    await archiveAccount(btc.id, db, T0 + HOUR);
    const changed = { ...ALL_OK, '/api/v5/account/balance': { code: '0', msg: '', data: [{ totalEq: '0', details: [] }] } };
    await syncExchange(okxAdapter, db, fakeOkxFetch(changed).fn, T0 + 2 * HOUR);
    const after = await db.accounts.get(btc.id);
    expect(after!.archivedAt).not.toBeNull();
    expect(after!.balance).toBe('0.005');
  });

  it('已删除的同步账户：快照仍返回该币种新余额也不复活、不重建、不落账；恢复后同步恢复更新（v0.11.1 锁定）', async () => {
    const db = await freshDb();
    await saveExchangeCredentials(okxAdapter, CREDS, db, T0);
    await syncExchange(okxAdapter, db, fakeOkxFetch(ALL_OK).fn, T0);
    const usdt = (await db.accounts.toArray()).find((a) => a.name === '交易所 · OKX · 交易账户 · USDT')!;
    expect(usdt.balance).toBe('200.5');
    await archiveAccount(usdt.id, db, T0 + HOUR);
    const recordsBefore = (await db.balanceRecords.where('accountId').equals(usdt.id).toArray()).length;
    // 交易所那边 USDT 还在、且余额变了：同步不许把用户删掉的账户复活，也不许另建同名新账户
    const changedTrading = {
      ...TRADING,
      data: [{ totalEq: '999', details: [
        { ccy: 'USDT', eq: '999', availBal: '999', frozenBal: '0' },
        { ccy: 'BTC', eq: '0.005', availBal: '0.005', frozenBal: '0' },
        { ccy: 'ETH', eq: '0', availBal: '0', frozenBal: '0' },
      ] }],
    };
    const r = await syncExchange(okxAdapter, db, fakeOkxFetch({ ...ALL_OK, '/api/v5/account/balance': changedTrading }).fn, T0 + 2 * HOUR);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.created).toBe(0);
    const sameName = (await db.accounts.toArray()).filter((a) => a.name === '交易所 · OKX · 交易账户 · USDT');
    expect(sameName).toHaveLength(1); // 没有重建同名新账户
    const after = await db.accounts.get(usdt.id);
    expect(after!.archivedAt).not.toBeNull(); // 没被复活
    expect(after!.balance).toBe('200.5'); // 余额没被新快照改动
    expect((await db.balanceRecords.where('accountId').equals(usdt.id).toArray()).length).toBe(recordsBefore); // 没有新落账记录
    // 用户在「已删除账户」里恢复后，下一次同步恢复正常更新
    await restoreAccount(usdt.id, db, T0 + 3 * HOUR);
    const r2 = await syncExchange(okxAdapter, db, fakeOkxFetch({ ...ALL_OK, '/api/v5/account/balance': changedTrading }).fn, T0 + 4 * HOUR);
    expect(r2.ok).toBe(true);
    const restored = await db.accounts.get(usdt.id);
    expect(restored!.archivedAt).toBeNull();
    expect(restored!.balance).toBe('999');
  });

  it('applyExchangeBalances 可独立调用（纯落账）：同 (子账户,币种) 的交易/资金账户互不串扰', async () => {
    const db = await freshDb();
    const snap = await okxAdapter.fetchSnapshot(CREDS, fakeOkxFetch(ALL_OK).fn, T0);
    const r = await applyExchangeBalances(db, okxAdapter, snap.balances, T0);
    expect(r.created).toBe(3);
    const r2 = await applyExchangeBalances(db, okxAdapter, snap.balances, T0 + DAY);
    expect(r2).toMatchObject({ created: 0, updated: 0 });
  });
});

describe('OKX 凭证与备份安全', () => {
  it('凭证存取与删除：按平台分键，删除后该平台三键全清', async () => {
    const db = await freshDb();
    await saveExchangeCredentials(okxAdapter, CREDS, db, T0);
    expect(exchangeCredentialsKey('OKX')).toBe('exchange.credentials.OKX');
    const stored = parseStoredCredentials(await getSetting(exchangeCredentialsKey('OKX'), null, db), okxAdapter);
    expect(stored?.values).toEqual(CREDS);
    expect(stored?.createdAt).toBe(T0);
    expect(parseStoredCredentials({ values: { apiKey: 'x' } }, okxAdapter)).toBeNull();
    expect(parseStoredCredentials(null, okxAdapter)).toBeNull();
    await deleteExchangeCredentials(okxAdapter, db);
    expect(await db.settings.get(exchangeCredentialsKey('OKX'))).toBeUndefined();
    expect(await db.settings.get(exchangePositionsKey('OKX'))).toBeUndefined();
    expect(await db.settings.get(exchangeSyncStateKey('OKX'))).toBeUndefined();
  });

  it('导出的完整备份里搜不到任何平台的凭证值（前缀剔除覆盖未来平台），且备份本身仍合法可解析', async () => {
    const db = await freshDb();
    await saveExchangeCredentials(okxAdapter, { apiKey: 'LEAK-CHECK-KEY-9f8e', secret: 'LEAK-CHECK-SECRET-7d6c', passphrase: 'LEAK-CHECK-PASS-5b4a' }, db, T0);
    // 模拟未来平台的凭证行：即使该平台还没写适配器，前缀规则也必须把它剔除
    await setSetting('exchange.credentials.币安', { values: { apiKey: 'FUTURE-KEY-1a2b', secret: 'FUTURE-SECRET-3c4d' }, createdAt: T0 }, db, T0);
    const backup = await exportBackup(db, T0);
    const text = JSON.stringify(backup);
    for (const leak of ['LEAK-CHECK-KEY-9f8e', 'LEAK-CHECK-SECRET-7d6c', 'LEAK-CHECK-PASS-5b4a', 'FUTURE-KEY-1a2b', 'FUTURE-SECRET-3c4d', 'exchange.credentials.']) {
      expect(text).not.toContain(leak);
    }
    expect(parseBackup(text).ok).toBe(true);
  });

  it('适配器与引擎源码纪律：只有 GET 白名单端点，不含下单/划转/提币路径与 POST', () => {
    const adapterSrc = readFileSync(new URL('../src/lib/exchanges/okx.ts', import.meta.url), 'utf8');
    const engineSrc = readFileSync(new URL('../src/lib/exchanges/sync.ts', import.meta.url), 'utf8');
    for (const src of [adapterSrc, engineSrc]) {
      expect(src).not.toContain("'POST'");
      expect(src).not.toContain('/api/v5/trade/');
      expect(src).not.toContain('asset/withdrawal');
      expect(src).not.toContain('asset/transfer');
    }
    expect([...OKX_READONLY_PATHS]).toEqual(['/api/v5/account/balance', '/api/v5/asset/balances', '/api/v5/account/positions']);
  });

  it('自动同步节流：无状态可同步；60 秒内不重复；超过 60 秒可同步', () => {
    expect(shouldAutoSyncExchange(null, T0)).toBe(true);
    const st = parseExchangeSyncState({ lastAttemptAt: T0, lastOkAt: T0, lastError: null });
    expect(shouldAutoSyncExchange(st, T0 + 30_000)).toBe(false);
    expect(shouldAutoSyncExchange(st, T0 + 61_000)).toBe(true);
  });
});
