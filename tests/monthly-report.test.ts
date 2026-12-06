import { describe, expect, it } from 'vitest';
import type { Account, AccountEvent, BalanceRecord } from '../src/db';
import { buildIndex, type CurrencyTotal, type DailySnapshot } from '../src/lib/calc';
import { toScaled } from '../src/lib/decimal';
import {
  classifyPlanItem,
  monthEndAccountBalances,
  monthLastDay,
  pickMonthEndpoints,
  summarizePlanReport,
} from '../src/lib/monthlyReport';
import type { SalaryPlan } from '../src/lib/salaryPlan';
import { endOfDay } from '../src/lib/time';
import { T0 } from './helpers';

describe('classifyPlanItem 按名称关键词归类', () => {
  it('默认六项的归类', () => {
    expect(classifyPlanItem('房租及物业费')).toBe('consumption');
    expect(classifyPlanItem('日常生活开支')).toBe('consumption');
    expect(classifyPlanItem('储蓄计划')).toBe('savings');
    expect(classifyPlanItem('投资预算')).toBe('investment');
    expect(classifyPlanItem('应急备用资金')).toBe('emergency');
    expect(classifyPlanItem('其他固定支出')).toBe('consumption');
  });

  it('含「存」归储蓄、含「备用」归应急，空名归消费', () => {
    expect(classifyPlanItem('银行存款')).toBe('savings');
    expect(classifyPlanItem('备用金')).toBe('emergency');
    expect(classifyPlanItem('应急钱')).toBe('emergency');
    expect(classifyPlanItem('')).toBe('consumption');
  });
});

const plan = (partial: Partial<SalaryPlan>): SalaryPlan => ({
  month: '2026-11',
  salary: '5000',
  items: [],
  createdAt: T0,
  updatedAt: T0,
  ...partial,
});
const item = (id: string, name: string, planned: string, actual: string | null = null) => ({ id, name, planned, actual });

describe('summarizePlanReport 分类汇总', () => {
  const p = plan({
    items: [
      item('rent', '房租及物业费', '1500', '1500'),
      item('life', '日常生活开支', '1000', '1200.5'),
      item('save', '储蓄计划', '800', '800'),
      item('emg', '应急备用资金', '200', null),
      item('inv', '投资预算', '500', '300'),
    ],
  });
  const r = summarizePlanReport(p);

  it('总支出 = 消费类已填实际合计（储蓄/投资不算支出）', () => {
    expect(r.expenseTotal).toBe('2700.5');
  });

  it('本月储蓄 = 储蓄类 + 应急类；未填的应急不计入', () => {
    expect(r.savingsTotal).toBe('800');
  });

  it('投资类单列；全部实际与 planSummary 一致；结余参考 = 工资 − 全部实际', () => {
    expect(r.investmentTotal).toBe('300');
    expect(r.actualTotal).toBe('3800.5');
    expect(r.balanceReference).toBe('1199.5');
    expect(r.summary.plannedTotal).toBe('4000');
    expect(r.summary.actualTotal).toBe(r.actualTotal);
    expect(r.summary.unallocated).toBe('1000');
  });

  it('部分未填：计数诚实、总差额不冒充结论（null）', () => {
    expect(r.filledCount).toBe(4);
    expect(r.itemCount).toBe(5);
    expect(r.hasAllActuals).toBe(false);
    expect(r.summary.totalDiff).toBeNull();
  });

  it('占工资比：已填项给出，未填项为 null', () => {
    expect(r.items.find((i) => i.id === 'rent')?.shareOfSalary).toBe('30.0');
    expect(r.items.find((i) => i.id === 'emg')?.shareOfSalary).toBeNull();
    expect(r.items.find((i) => i.id === 'emg')?.cls).toBe('emergency');
  });

  it('全部填齐时总差额出现，储蓄含应急', () => {
    const full = summarizePlanReport(
      plan({
        items: [
          item('rent', '房租及物业费', '1500', '1500'),
          item('save', '储蓄计划', '800', '800'),
          item('emg', '应急备用资金', '200', '200'),
          item('inv', '投资预算', '500', '300'),
        ],
      }),
    );
    expect(full.hasAllActuals).toBe(true);
    expect(full.savingsTotal).toBe('1000');
    expect(full.summary.totalDiff).toBe('200'); // 计划 3000 − 实际 2800
  });

  it('定点精度：0.1 + 0.2 的消费实际合计恰为 0.3', () => {
    const r2 = summarizePlanReport(
      plan({
        salary: '1',
        items: [item('a', '吃喝', '0', '0.1'), item('b', '交通', '0', '0.2')],
      }),
    );
    expect(r2.expenseTotal).toBe('0.3');
    expect(r2.balanceReference).toBe('0.7');
  });

  it('无计划月份在汇总层无对应物：空项目计划合计为 0', () => {
    const r3 = summarizePlanReport(plan({ salary: '0', items: [] }));
    expect(r3.expenseTotal).toBe('0');
    expect(r3.actualTotal).toBe('0');
    expect(r3.itemCount).toBe(0);
  });
});

describe('月份日期边界', () => {
  it('monthLastDay：跨年与闰年', () => {
    expect(monthLastDay('2026-11')).toBe('2026-11-30');
    expect(monthLastDay('2026-12')).toBe('2026-12-31');
    expect(monthLastDay('2027-01')).toBe('2027-01-31');
    expect(monthLastDay('2026-02')).toBe('2026-02-28');
    expect(monthLastDay('2028-02')).toBe('2028-02-29');
  });
});

const ct = (currency: string, total: string): CurrencyTotal => ({
  currency,
  total: toScaled(total),
  assets: toScaled(total),
  liabilities: 0n,
  accountCount: 1,
  byCategory: [],
});
const snap = (day: string, withData = true): DailySnapshot => ({ day, asOf: endOfDay(day), totals: withData ? [ct('CNY', '100')] : [] });

describe('pickMonthEndpoints 月初/月末取数', () => {
  it('1 日与月末都有数据时直接取当日', () => {
    const { start, end } = pickMonthEndpoints([snap('2026-11-01'), snap('2026-11-15'), snap('2026-11-30')], '2026-11');
    expect(start?.day).toBe('2026-11-01');
    expect(end?.day).toBe('2026-11-30');
  });

  it('1 日无数据 → 回退到 1 日前最近一日', () => {
    const { start } = pickMonthEndpoints([snap('2026-10-28'), snap('2026-10-30'), snap('2026-11-01', false), snap('2026-11-20')], '2026-11');
    expect(start?.day).toBe('2026-10-30');
  });

  it('月末无数据 → 回退到月内最近一日（不取下月数据）', () => {
    const { end } = pickMonthEndpoints([snap('2026-11-01'), snap('2026-11-15'), snap('2026-11-30', false), snap('2026-12-02')], '2026-11');
    expect(end?.day).toBe('2026-11-15');
  });

  it('月内与月前都没有数据 → 双 null', () => {
    const { start, end } = pickMonthEndpoints([snap('2026-12-02')], '2026-11');
    expect(start).toBeNull();
    expect(end).toBeNull();
    expect(pickMonthEndpoints([], '2026-11')).toEqual({ start: null, end: null });
  });

  it('跨年：2027-01 的月初回退到 2026-12-31', () => {
    const { start, end } = pickMonthEndpoints([snap('2026-12-31'), snap('2027-01-15')], '2027-01');
    expect(start?.day).toBe('2026-12-31');
    expect(end?.day).toBe('2027-01-15');
  });
});

const at = (y: number, m: number, d: number) => new Date(y, m - 1, d, 12, 0, 0, 0).getTime();
const account = (id: string, currency: string, categoryId = 'cash'): Account => ({
  id,
  name: id,
  categoryId,
  currency,
  balance: '0',
  balanceUpdatedAt: 0,
  note: '',
  createdAt: T0,
  updatedAt: T0,
  archivedAt: null,
});
const record = (id: string, accountId: string, currency: string, balance: string, t: number): BalanceRecord => ({
  id,
  accountId,
  currency,
  balance,
  previousBalance: '0',
  delta: balance,
  kind: 'update',
  recordedAt: t,
  createdAt: t,
  note: '',
});
const event = (id: string, accountId: string, type: AccountEvent['type'], t: number, to: string | null = null): AccountEvent => ({
  id,
  accountId,
  type,
  from: null,
  to,
  at: t,
});

describe('monthEndAccountBalances 月末时点余额', () => {
  const accounts = [account('A', 'CNY'), account('B', 'CNY', 'bank'), account('C', 'USD'), account('D', 'USD', 'exchange'), account('E', 'CNY')];
  const records = [
    record('r1', 'A', 'CNY', '100', at(2026, 11, 5)),
    record('r2', 'A', 'CNY', '250.5', at(2026, 11, 20)),
    record('r3', 'B', 'CNY', '500', at(2026, 11, 2)),
    record('r4', 'C', 'USD', '40', at(2026, 12, 5)),
    record('r5', 'D', 'USD', '40', at(2026, 11, 15)),
    record('r6', 'E', 'CNY', '10', at(2026, 11, 3)),
  ];
  const events = [
    event('e1', 'A', 'create', at(2026, 11, 1), 'cash'),
    event('e2', 'B', 'create', at(2026, 11, 1), 'bank'),
    event('e3', 'B', 'archive', at(2026, 11, 10)),
    event('e4', 'C', 'create', at(2026, 12, 1), 'cash'),
    event('e5', 'D', 'create', at(2026, 11, 1), 'exchange'),
    event('e6', 'E', 'create', at(2026, 11, 1), 'cash'),
    event('e7', 'E', 'archive', at(2026, 11, 5)),
    event('e8', 'E', 'restore', at(2026, 11, 6)),
  ];
  const ix = buildIndex(accounts, records, events);
  const rows = monthEndAccountBalances(ix, accounts, endOfDay('2026-11-30'));

  it('取月末前最后一条记录；归档中的与月末后才建的账户不列', () => {
    const byId = new Map(rows.map((r) => [r.account.id, r.balance]));
    expect(byId.get('A')).toBe('250.5');
    expect(byId.has('B')).toBe(false); // 11-10 已归档
    expect(byId.has('C')).toBe(false); // 12 月才有第一条记录
    expect(byId.get('D')).toBe('40');
    expect(byId.get('E')).toBe('10'); // 归档后又恢复，月末在册
  });

  it('排序：先币种（CNY 在前）、后名称', () => {
    expect(rows.map((r) => r.account.id)).toEqual(['A', 'E', 'D']);
  });

  it('月初时点（11-01 日终）：尚无记录的账户不列', () => {
    const early = monthEndAccountBalances(ix, accounts, endOfDay('2026-11-01'));
    expect(early).toEqual([]);
  });
});
