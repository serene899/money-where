import { describe, expect, it } from 'vitest';
import type { AllData } from '../src/db';
import { runSelfCheck } from '../src/lib/selfcheck';
import { T0 } from './helpers';

/** v0.9.2 数据自检（第一批 6）：干净数据零问题；六类不变量逐个植入问题验证能报出并定位 */
function cleanData(): AllData {
  return {
    categories: [{ id: 'bank', name: '银行卡', builtin: true, order: 1, createdAt: T0, updatedAt: T0 }],
    accounts: [
      { id: 'a1', name: '虚构银行卡', categoryId: 'bank', currency: 'CNY', balance: '100', balanceUpdatedAt: T0, note: '', createdAt: T0, updatedAt: T0, archivedAt: null },
    ],
    balanceRecords: [
      { id: 'r1', accountId: 'a1', currency: 'CNY', balance: '100', previousBalance: '0', delta: '100', kind: 'initial', recordedAt: T0, createdAt: T0, note: '' },
    ],
    accountEvents: [{ id: 'e1', accountId: 'a1', type: 'create', from: null, to: null, at: T0 }],
    cashflows: [],
    fxRates: [{ id: 'f1', currency: 'USD', quote: 'CNY', rate: '7.1', rateAt: T0, source: '手动填写', createdAt: T0, updatedAt: T0 }],
    settings: [{ key: 'baseCurrency', value: 'CNY', updatedAt: T0 }],
    fundHoldings: [],
  };
}
const kinds = (d: AllData) => runSelfCheck(d).map((i) => i.kind);

describe('数据自检', () => {
  it('干净数据：零问题', () => {
    expect(runSelfCheck(cleanData())).toEqual([]);
  });

  it('同键重复持仓被报出（含代码与渠道定位）', () => {
    const d = cleanData();
    const h = {
      id: 'h1', accountId: 'a1', code: '161725', name: '虚构基金', shares: '10', costAmount: '', boughtAt: '', channel: '支付宝' as const,
      lastNav: '1', lastNavDate: '2026-11-01', lastChgPct: '0', lastValue: '10', lastSyncedAt: T0, createdAt: T0, updatedAt: T0,
    };
    d.fundHoldings = [h, { ...h, id: 'h2' }];
    const issues = runSelfCheck(d);
    expect(issues.some((i) => i.kind === 'duplicate-holding' && i.message.includes('161725'))).toBe(true);
  });

  it('账户余额与记录链不一致被报出', () => {
    const d = cleanData();
    d.accounts[0].balance = '999';
    expect(kinds(d)).toContain('balance-chain');
  });

  it('记录链自身不自洽（delta 被改）被报出', () => {
    const d = cleanData();
    d.balanceRecords[0].delta = '55';
    expect(kinds(d)).toContain('record-chain');
  });

  it('孤儿持仓 / 孤儿记录 / 账户引用不存在分类被报出', () => {
    const d = cleanData();
    d.fundHoldings = [
      { id: 'h9', accountId: 'missing', code: '161725', name: '虚构基金', shares: '10', costAmount: '', boughtAt: '', channel: '其他', lastNav: '', lastNavDate: '', lastChgPct: '', lastValue: '', lastSyncedAt: 0, createdAt: T0, updatedAt: T0 },
    ];
    d.balanceRecords.push({ id: 'r9', accountId: 'missing', currency: 'CNY', balance: '1', previousBalance: '0', delta: '1', kind: 'initial', recordedAt: T0, createdAt: T0, note: '' });
    d.accounts.push({ id: 'a2', name: '虚构孤儿账户', categoryId: 'nope', currency: 'CNY', balance: '0', balanceUpdatedAt: T0, note: '', createdAt: T0, updatedAt: T0, archivedAt: null });
    const ks = kinds(d);
    expect(ks.filter((k) => k === 'orphan').length).toBeGreaterThanOrEqual(3);
  });

  it('基金接管账户余额与持仓市值合计不一致被报出', () => {
    const d = cleanData();
    d.accounts[0].balance = '50';
    d.balanceRecords[0].balance = '50';
    d.balanceRecords[0].delta = '50';
    d.fundHoldings = [
      { id: 'h1', accountId: 'a1', code: '161725', name: '虚构基金', shares: '100', costAmount: '', boughtAt: '', channel: '支付宝', lastNav: '1', lastNavDate: '2026-11-01', lastChgPct: '0', lastValue: '100', lastSyncedAt: T0, createdAt: T0, updatedAt: T0 },
    ];
    expect(kinds(d)).toContain('fund-sum');
  });

  it('非法金额格式与异常汇率行被报出', () => {
    const d = cleanData();
    d.accounts[0].balance = '1.2.3';
    d.fxRates[0].rate = '0';
    const ks = kinds(d);
    expect(ks).toContain('amount-format');
    expect(ks).toContain('fx-rate');
  });

  it('关键 settings 异常（baseCurrency 非字符串 / fxAuto 损坏）被报出', () => {
    const d = cleanData();
    d.settings = [
      { key: 'baseCurrency', value: 42, updatedAt: T0 },
      { key: 'fxAuto', value: { broken: true }, updatedAt: T0 },
    ];
    const issues = runSelfCheck(d).filter((i) => i.kind === 'settings');
    expect(issues.length).toBe(2);
  });
});
