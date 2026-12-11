import { describe, expect, it } from 'vitest';
import type { MoneyDB } from '../src/db';
import { applyImport, exportBackup, parseBackup } from '../src/lib/backup';
import {
  copyFromPrevious,
  createEmptyPlan,
  defaultPlanItems,
  listPlanMonths,
  loadPlan,
  parseSalaryPlan,
  planSummary,
  SALARY_PLAN_KEY_PREFIX,
  salaryPlanKey,
  savePlan,
  shiftMonth,
  type SalaryPlan,
} from '../src/lib/salaryPlan';
import { freshDb, T0 } from './helpers';

const plan = (partial: Partial<SalaryPlan>): SalaryPlan => ({
  month: '2026-11',
  salary: '5000',
  items: [],
  createdAt: T0,
  updatedAt: T0,
  ...partial,
});
const item = (id: string, planned: string, actual: string | null = null) => ({ id, name: id, planned, actual });

describe('planSummary 数学（定点，绝不浮点）', () => {
  it('合计与未分配：工资 5000，计划 410+2000+300 → 未分配 2290', () => {
    const s = planSummary(plan({ items: [item('a', '410'), item('b', '2000'), item('c', '300')] }));
    expect(s.plannedTotal).toBe('2710');
    expect(s.unallocated).toBe('2290');
    expect(s.overAllocated).toBe(false);
  });

  it('小数精度：0.1 + 0.2 = 0.3（不是 0.30000000000000004）', () => {
    const s = planSummary(plan({ salary: '0.3', items: [item('a', '0.1'), item('b', '0.2')] }));
    expect(s.plannedTotal).toBe('0.3');
    expect(s.unallocated).toBe('0');
  });

  it('超额分配：未分配为负并标记 overAllocated', () => {
    const s = planSummary(plan({ salary: '1000', items: [item('a', '1200.50')] }));
    expect(s.unallocated).toBe('-200.5');
    expect(s.overAllocated).toBe(true);
  });

  it('实际部分为空：actualTotal 只算已填项，hasAllActuals=false，totalDiff=null，未填项 diff=null', () => {
    const s = planSummary(plan({ items: [item('a', '410', '400'), item('b', '2000', null)] }));
    expect(s.actualTotal).toBe('400');
    expect(s.hasAllActuals).toBe(false);
    expect(s.totalDiff).toBeNull();
    expect(s.items[0]).toMatchObject({ diff: '10', over: false, overAmount: null });
    expect(s.items[1]).toMatchObject({ diff: null, over: false, overAmount: null });
  });

  it('实际填全：diff = 计划 − 实际；超支项 over 且给出超出额；totalDiff 为总差额', () => {
    const s = planSummary(plan({ items: [item('a', '410', '455.5'), item('b', '2000', '1800')] }));
    expect(s.hasAllActuals).toBe(true);
    expect(s.actualTotal).toBe('2255.5');
    expect(s.totalDiff).toBe('154.5');
    expect(s.items[0]).toMatchObject({ diff: '-45.5', over: true, overAmount: '45.5' });
    expect(s.items[1]).toMatchObject({ diff: '200', over: false, overAmount: null });
  });

  it('空项目列表：合计为 0，未分配 = 工资，hasAllActuals=true', () => {
    const s = planSummary(plan({ salary: '3000', items: [] }));
    expect(s.plannedTotal).toBe('0');
    expect(s.actualTotal).toBe('0');
    expect(s.unallocated).toBe('3000');
    expect(s.hasAllActuals).toBe(true);
    expect(s.totalDiff).toBe('0');
  });
});

describe('月份工具与默认模板', () => {
  it('shiftMonth 跨年', () => {
    expect(shiftMonth('2026-12', 1)).toBe('2027-01');
    expect(shiftMonth('2026-01', -1)).toBe('2025-12');
    expect(shiftMonth('2026-11', -1)).toBe('2026-10');
  });

  it('默认六项：名称与方案一致，计划 0、实际未填、id 互不相同', () => {
    const items = defaultPlanItems();
    expect(items.map((i) => i.name)).toEqual(['房租及物业费', '日常生活开支', '储蓄计划', '投资预算', '应急备用资金', '其他固定支出']);
    expect(items.every((i) => i.planned === '0' && i.actual === null)).toBe(true);
    expect(new Set(items.map((i) => i.id)).size).toBe(6);
  });
});

describe('parseSalaryPlan 防御性解析', () => {
  it('合法值可解析，金额被规范化', () => {
    const p = parseSalaryPlan({ month: '2026-11', salary: '5000.00', items: [{ id: 'x', name: '房租', planned: '410.0', actual: null }], createdAt: 1, updatedAt: 2 });
    expect(p).toMatchObject({ month: '2026-11', salary: '5000', items: [{ planned: '410', actual: null }] });
  });

  it('结构或金额不合法 → null（坏数据不当计划用）', () => {
    expect(parseSalaryPlan(null)).toBeNull();
    expect(parseSalaryPlan('x')).toBeNull();
    expect(parseSalaryPlan({ month: '2026-13', salary: '1', items: [] })).toBeNull();
    expect(parseSalaryPlan({ month: '2026-11', salary: 'abc', items: [] })).toBeNull();
    expect(parseSalaryPlan({ month: '2026-11', salary: '1', items: [{ id: 'x', name: 'n', planned: 'oops', actual: null }] })).toBeNull();
    expect(parseSalaryPlan({ month: '2026-11', salary: '1', items: [{ id: 'x', name: 'n', planned: '1', actual: 'oops' }] })).toBeNull();
  });
});

describe('存储往返（settings，不动 DB 结构）', () => {
  it('savePlan → loadPlan 一致；金额规范化、actual 空串转 null、updatedAt 刷新', async () => {
    const d: MoneyDB = await freshDb();
    const saved = await savePlan(plan({ salary: '5000.00', items: [item('a', '410.0', ''), item('b', '2000', '1800.50')] }), d, T0);
    expect(saved.salary).toBe('5000');
    expect(saved.items[0].actual).toBeNull();
    expect(saved.items[1].actual).toBe('1800.5');
    const loaded = await loadPlan('2026-11', d);
    expect(loaded).toEqual(saved);
    expect(await loadPlan('2026-10', d)).toBeNull();
  });

  it('listPlanMonths 只列 salaryPlan 键的月份，升序', async () => {
    const d = await freshDb();
    await savePlan(plan({ month: '2026-11' }), d, T0);
    await savePlan(plan({ month: '2026-09' }), d, T0);
    expect(await listPlanMonths(d)).toEqual(['2026-09', '2026-11']);
    expect(salaryPlanKey('2026-11')).toBe(`${SALARY_PLAN_KEY_PREFIX}2026-11`);
  });

  it('copyFromPrevious：工资与计划照抄、实际清空、换新 id；上月无计划 → null', async () => {
    const d = await freshDb();
    await savePlan(plan({ month: '2026-10', salary: '4800', items: [item('old-id', '410', '400')] }), d, T0);
    const copied = await copyFromPrevious('2026-11', d, T0 + 1000);
    expect(copied).not.toBeNull();
    expect(copied!.month).toBe('2026-11');
    expect(copied!.salary).toBe('4800');
    expect(copied!.items).toHaveLength(1);
    expect(copied!.items[0]).toMatchObject({ name: 'old-id', planned: '410', actual: null });
    expect(copied!.items[0].id).not.toBe('old-id');
    // 复制只是生成草稿，不落库
    expect(await loadPlan('2026-11', d)).toBeNull();
    expect(await copyFromPrevious('2026-09', d)).toBeNull();
  });

  it('createEmptyPlan：默认项目 + 工资 0', () => {
    const p = createEmptyPlan('2026-11', T0);
    expect(p.salary).toBe('0');
    expect(p.items).toHaveLength(6);
  });
});

describe('备份包含与恢复', () => {
  it('导出的备份 settings 中带 salaryPlan 键；导入到新库后计划可读', async () => {
    const src = await freshDb();
    await savePlan(plan({ salary: '5000', items: [item('a', '410', '400')] }), src, T0);
    const backup = await exportBackup(src, T0);
    const row = backup.data.settings.find((s) => s.key === salaryPlanKey('2026-11'));
    expect(row).toBeTruthy();
    expect(parseSalaryPlan(row!.value)).toMatchObject({ month: '2026-11', salary: '5000' });

    const parsed = parseBackup(JSON.stringify(backup));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const dst = await freshDb();
    await applyImport(parsed.backup, 'replace', dst);
    const restored = await loadPlan('2026-11', dst);
    expect(restored).toMatchObject({ salary: '5000', items: [{ planned: '410', actual: '400' }] });
  });
});

describe('分项币种（v0.13.12）', () => {
  it('旧计划无 currency 字段：解析后按 CNY，落库仍不写 currency', async () => {
    const d: MoneyDB = await freshDb();
    const raw = {
      month: '2026-11',
      salary: '5000',
      items: [{ id: 'a', name: '房租', planned: '410', actual: null }],
      createdAt: T0,
      updatedAt: T0,
    };
    const p = parseSalaryPlan(raw)!;
    expect(p.items[0].currency).toBeUndefined();
    const saved = await savePlan(p, d, T0);
    expect(saved.items[0].currency).toBeUndefined();
    const row = await d.settings.get(salaryPlanKey('2026-11'));
    expect((row!.value as SalaryPlan).items[0]).toEqual({ id: 'a', name: '房租', planned: '410', actual: null });
  });

  it('非法 / CNY currency 归一为缺省；合法外币保留大写', () => {
    const p = parseSalaryPlan({
      month: '2026-11',
      salary: '5000',
      items: [
        { id: 'a', name: '房租', planned: '410', actual: null, currency: 'cny' },
        { id: 'b', name: 'GPT', planned: '20', actual: null, currency: 'usd' },
        { id: 'c', name: '坏', planned: '1', actual: null, currency: '!' },
      ],
      createdAt: 1,
      updatedAt: 2,
    })!;
    expect(p.items[0].currency).toBeUndefined();
    expect(p.items[1].currency).toBe('USD');
    expect(p.items[2].currency).toBeUndefined();
  });

  it('纯 CNY 计划：planSummary 数字与无 currency 时完全一致', () => {
    const base = plan({ items: [item('a', '410'), item('b', '2000', '1800')] });
    const withExplicit = {
      ...base,
      items: base.items.map((it) => ({ ...it, currency: undefined as string | undefined })),
    };
    expect(planSummary(base)).toEqual(planSummary(withExplicit));
    expect(planSummary(base).missingCurrencies).toEqual([]);
  });

  it('跨币种：有汇率时折成 CNY 再合计；缺汇率不静默计入', () => {
    const p = plan({
      salary: '1000',
      items: [
        { id: 'a', name: '房租', planned: '500', actual: null },
        { id: 'b', name: 'GPT', planned: '20', actual: '20', currency: 'USD' },
      ],
    });
    const rates = [
      {
        id: 'r1',
        currency: 'USD',
        quote: 'CNY',
        rate: '7',
        rateAt: T0,
        source: '测试',
        createdAt: T0,
        updatedAt: T0,
      },
    ];
    const s = planSummary(p, rates);
    // 500 CNY + 20*7 = 640
    expect(s.plannedTotal).toBe('640');
    expect(s.actualTotal).toBe('140');
    expect(s.unallocated).toBe('360');
    expect(s.missingCurrencies).toEqual([]);
    // 单项差额仍按本币
    expect(s.items[1]).toMatchObject({ diff: '0', over: false });

    const missing = planSummary(p, []);
    expect(missing.plannedTotal).toBe('500'); // 只有 CNY 计入
    expect(missing.actualTotal).toBe('0');
    expect(missing.missingCurrencies).toEqual(['USD']);
  });

  it('复制上月计划时带上币种、清空实际', async () => {
    const d: MoneyDB = await freshDb();
    await savePlan(
      plan({
        month: '2026-10',
        items: [{ id: 'old', name: 'GPT', planned: '20', actual: '20', currency: 'USD' }],
      }),
      d,
      T0,
    );
    const copied = await copyFromPrevious('2026-11', d, T0 + 1);
    expect(copied!.items[0]).toMatchObject({ name: 'GPT', planned: '20', actual: null, currency: 'USD' });
    expect(copied!.items[0].id).not.toBe('old');
  });
});
