/**
 * 月度财务报告（v0.13.0，第三阶段）：全部由现有数据派生，不新增任何采集、不改 DB。
 *
 * 口径（评审与方案第四节）：
 *  - 收入/支出/储蓄来自当月工资分配计划（salaryPlan.ts）的月度实际——月度汇总数，不是逐笔记账流水；
 *    支出分类按项目名称关键词自动归类（见 classifyPlanItem），报告页内明示这一口径。
 *  - 资产侧来自余额记录派生的每日快照与时点查询（calc.ts），折算走历史页同一条管线
 *    （fx.ts 的 dailyConvertedTotals / historicalFxRates），不同币种永不直接相加。
 *  - 计划与实际差异直接引用 planSummary，与计划页数字必然一致。
 * 金额一律十进制字符串 + decimal.ts 定点运算，禁止浮点。
 */
import type { Account, FxRate } from '../db';
import { accountStateAt, displayAccountName, type DailySnapshot, type HistoryIndex } from './calc';
import { addDecimals, percent, subDecimals, toScaled } from './decimal';
import { amountToCny, itemCurrency, planSummary, type PlanSummary, type SalaryPlan } from './salaryPlan';
import { dayKey } from './time';

export type PlanItemClass = 'consumption' | 'savings' | 'emergency' | 'investment';

export const PLAN_ITEM_CLASS_LABELS: Record<PlanItemClass, string> = {
  consumption: '消费',
  savings: '储蓄',
  emergency: '应急',
  investment: '投资',
};

/**
 * 按项目名称关键词归类（顺序即优先级）：
 * 含「储蓄」或「存」→ 储蓄类；含「应急」或「备用」→ 应急类；含「投资」→ 投资类；其余 → 消费类。
 */
export function classifyPlanItem(name: string): PlanItemClass {
  if (name.includes('储蓄') || name.includes('存')) return 'savings';
  if (name.includes('应急') || name.includes('备用')) return 'emergency';
  if (name.includes('投资')) return 'investment';
  return 'consumption';
}

export interface ReportItemRow {
  id: string;
  name: string;
  cls: PlanItemClass;
  planned: string;
  /** 实际（月末手填的汇总数）；未填为 null，不当 0 冒充 */
  actual: string | null;
  /** 该项币种（缺省 CNY） */
  currency: string;
  /** 实际占工资百分比（1 位小数，按折成 CNY 的实际）；实际未填、缺汇率或工资为 0 时为 null */
  shareOfSalary: string | null;
}

export interface PlanReportSummary {
  salary: string;
  items: ReportItemRow[];
  /** 本月总支出 = 消费类已填实际合计 */
  expenseTotal: string;
  /** 本月储蓄 = 储蓄类 + 应急类已填实际合计 */
  savingsTotal: string;
  /** 本月投入投资 = 投资类已填实际合计 */
  investmentTotal: string;
  /** 全部已填实际合计（与 planSummary.actualTotal 同值） */
  actualTotal: string;
  /** 本月结余参考 = 工资 − 全部已填实际合计 */
  balanceReference: string;
  /** 已填实际的项目数 / 项目总数（未填齐时界面据此诚实标注） */
  filledCount: number;
  itemCount: number;
  hasAllActuals: boolean;
  /** 计划与实际差异：与计划页共用同一个 planSummary，数字必然一致 */
  summary: PlanSummary;
}

/** 计划侧月度汇总（纯函数）。未填的实际不计入任何合计，合计均为「已填部分合计」（折成 CNY）。 */
export function summarizePlanReport(plan: SalaryPlan, rates: FxRate[] = []): PlanReportSummary {
  const summary = planSummary(plan, rates);
  const classTotal = (cls: PlanItemClass) => {
    const parts: string[] = [];
    for (const it of plan.items) {
      if (it.actual === null || classifyPlanItem(it.name) !== cls) continue;
      const v = amountToCny(it.actual, itemCurrency(it), rates);
      if (v !== null) parts.push(v);
    }
    return addDecimals(...parts);
  };
  const salaryScaled = toScaled(plan.salary);
  return {
    salary: plan.salary,
    items: plan.items.map((it) => {
      const actualCny = it.actual === null ? null : amountToCny(it.actual, itemCurrency(it), rates);
      return {
        id: it.id,
        name: it.name,
        cls: classifyPlanItem(it.name),
        planned: it.planned,
        actual: it.actual,
        currency: itemCurrency(it),
        shareOfSalary: actualCny === null || salaryScaled === 0n ? null : percent(toScaled(actualCny), salaryScaled),
      };
    }),
    expenseTotal: classTotal('consumption'),
    savingsTotal: addDecimals(classTotal('savings'), classTotal('emergency')),
    investmentTotal: classTotal('investment'),
    actualTotal: summary.actualTotal,
    balanceReference: subDecimals(plan.salary, summary.actualTotal),
    filledCount: plan.items.filter((it) => it.actual !== null).length,
    itemCount: plan.items.length,
    hasAllActuals: summary.hasAllActuals,
    summary,
  };
}

/** 'YYYY-MM' → 当月第一天 'YYYY-MM-01' */
export function monthFirstDay(month: string): string {
  return `${month}-01`;
}

/** 'YYYY-MM' → 当月最后一天 'YYYY-MM-DD'（本地日历，跨年/闰年安全） */
export function monthLastDay(month: string): string {
  const [y, m] = month.split('-').map(Number);
  const last = new Date(y, m, 0).getDate();
  return `${month}-${String(last).padStart(2, '0')}`;
}

/** 快照生成的起始日下限：当月 1 日往前推 366 天（月初回退取数的搜索边界，避免无限往前生成快照） */
export function monthLookbackDay(month: string): string {
  const [y, m] = month.split('-').map(Number);
  const d = new Date(y, m - 1, 1);
  d.setDate(d.getDate() - 366);
  return dayKey(d.getTime());
}

export interface MonthAssetEndpoints {
  /** 月初快照（实际所用日期见 day，可能为回退日） */
  start: DailySnapshot | null;
  /** 月末快照（实际所用日期见 day，可能为月内回退日） */
  end: DailySnapshot | null;
}

/**
 * 月初/月末取数（纯函数；入参 snaps 须覆盖当月及月前一段，内部按日排序后取舍）：
 *  - 月初 = 当月 1 日的快照；1 日无数据（totals 为空）→ 回退到 1 日之前最近一个有数据的日子；再没有 → null。
 *  - 月末 = 当月最后一日的快照；无数据 → 回退到当月内最近一个有数据的日子；月内一天数据都没有 → null。
 * 「有数据」= 当日日终至少有一个在册账户持有余额（快照 totals 非空，与每日快照卡同口径）。
 */
export function pickMonthEndpoints(snaps: DailySnapshot[], month: string): MonthAssetEndpoints {
  const first = monthFirstDay(month);
  const last = monthLastDay(month);
  const sorted = [...snaps].sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
  const has = (s: DailySnapshot) => s.totals.length > 0;
  let start: DailySnapshot | null = null;
  const onFirst = sorted.find((s) => s.day === first);
  if (onFirst && has(onFirst)) {
    start = onFirst;
  } else {
    const before = sorted.filter((s) => s.day < first && has(s));
    start = before.length ? before[before.length - 1] : null;
  }
  let end: DailySnapshot | null = null;
  const onLast = sorted.find((s) => s.day === last);
  if (onLast && has(onLast)) {
    end = onLast;
  } else {
    const within = sorted.filter((s) => s.day >= first && s.day <= last && has(s));
    end = within.length ? within[within.length - 1] : null;
  }
  return { start, end };
}

export interface MonthEndAccountBalance {
  account: Account;
  /** t 时点余额（该账户 t 之前最后一条余额记录） */
  balance: string;
  /** t 时点所属分类 */
  categoryId: string;
}

/**
 * 月末时点各账户余额（纯函数，基于余额记录派生）：每账户取 t（含）之前最后一条余额记录；
 * t 时已归档的账户不列——与历史页「当时各账户余额」完全同口径，底层共用 calc.accountStateAt。
 * 排序与历史页一致：先币种、后显示名。各账户按原生币种列示，不在此折算。
 */
export function monthEndAccountBalances(ix: HistoryIndex, accounts: Account[], t: number): MonthEndAccountBalance[] {
  return accounts
    .map((a) => ({ account: a, s: accountStateAt(ix, a, t) }))
    .filter((x) => x.s.active && x.s.balance !== null)
    .map((x) => ({ account: x.account, balance: x.s.balance!, categoryId: x.s.categoryId }))
    .sort((x, y) => x.account.currency.localeCompare(y.account.currency) || displayAccountName(x.account).localeCompare(displayAccountName(y.account)));
}
