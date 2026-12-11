/**
 * 工资分配计划（v0.12.0，第一阶段）：按月制定「工资怎么安排」，只存计划与月度实际汇总，
 * 不是收支流水（所有者明确不做逐笔收支；实际 = 每月对着记账 App 抄一次的分类总数）。
 *
 * 存储：settings 键 `salaryPlan.<YYYY-MM>`，值即计划对象（结构化存储）。
 * ——不新增 Dexie 表、不升 DB 版本；settings 本就在整库备份范围内，导出/导入/撤销导入自动覆盖；
 * 计划是「安排」不是「事实」，不进入 LIFEOS 事实导出（lifeos.ts 不感知本模块）。
 * 金额一律十进制字符串 + decimal.ts 定点运算。
 * 工资口径基准币种固定 CNY；v0.13.12 起每个分配项目可带可选 currency（缺省 = CNY），
 * 跨币种合计先按有效汇率折成 CNY 再加，缺汇率的外币不静默计入。
 */
import { db as defaultDb, type FxRate, type MoneyDB } from '../db';
import { findRate } from './calc';
import { addDecimals, compareDecimal, fromScaled, mulScaled, normalizeDecimal, subDecimals, toScaled } from './decimal';
import { newId } from './id';
import { getSetting, setSetting, ValidationError } from './repo';

export const SALARY_PLAN_KEY_PREFIX = 'salaryPlan.';
export const SALARY_PLAN_CURRENCY = 'CNY';

export interface PlanItem {
  id: string;
  name: string;
  /** 计划金额（十进制字符串） */
  planned: string;
  /** 实际金额（月末手填的汇总数）；未填为 null */
  actual: string | null;
  /**
   * 该项金额币种（v0.13.12，可选）。缺省 / 非法 / 'CNY' → 按 CNY。
   * 旧计划没有此字段时仍按 CNY；落库时 CNY 省略该字段，保持旧形状。
   */
  currency?: string;
}

export interface SalaryPlan {
  /** 'YYYY-MM'（本地时区月份） */
  month: string;
  /** 工资金额（十进制字符串，CNY） */
  salary: string;
  items: PlanItem[];
  createdAt: number;
  updatedAt: number;
}

export function salaryPlanKey(month: string): string {
  return `${SALARY_PLAN_KEY_PREFIX}${month}`;
}

export function isValidMonthKey(month: string): boolean {
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(month);
}

/** 当前月份键（本地时区） */
export function currentMonthKey(now = Date.now()): string {
  const d = new Date(now);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

/** 月份加减（纯函数，跨年安全）：shiftMonth('2026-12', 1) = '2027-01' */
export function shiftMonth(month: string, delta: number): string {
  const [y, m] = month.split('-').map(Number);
  const total = y * 12 + (m - 1) + delta;
  const ny = Math.floor(total / 12);
  const nm = (total % 12) + 1;
  return `${ny}-${String(nm).padStart(2, '0')}`;
}

export function previousMonth(month: string): string {
  return shiftMonth(month, -1);
}

/** 'YYYY-MM' → '2026年11月'（展示用） */
export function monthLabel(month: string): string {
  const [y, m] = month.split('-').map(Number);
  return `${y}年${m}月`;
}

/** 币种代码是否可接受（与账户币种同口径：2–10 位字母数字） */
export function isPlanCurrencyCode(v: string): boolean {
  return /^[A-Z0-9]{2,10}$/.test(v);
}

/** 项目有效币种：缺省 / 非法 → CNY */
export function itemCurrency(it: Pick<PlanItem, 'currency'>): string {
  const c = (it.currency ?? '').trim().toUpperCase();
  return c && isPlanCurrencyCode(c) ? c : SALARY_PLAN_CURRENCY;
}

/** 规范化可选币种：CNY / 缺省 → undefined（落库时省略） */
export function normalizeItemCurrency(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const c = raw.trim().toUpperCase();
  if (!isPlanCurrencyCode(c) || c === SALARY_PLAN_CURRENCY) return undefined;
  return c;
}

/** 把金额折成 CNY；本币直接返回；缺汇率 → null（调用方记入 missing，不静默当 0） */
export function amountToCny(amount: string, currency: string, rates: FxRate[]): string | null {
  if (currency === SALARY_PLAN_CURRENCY) return amount;
  const r = findRate(rates, currency, SALARY_PLAN_CURRENCY);
  if (!r) return null;
  return fromScaled(mulScaled(toScaled(amount), toScaled(r.rate)));
}

/** 默认六个分配项目（方案第三节模板）：计划 0、实际未填，顺序即展示顺序 */
export function defaultPlanItems(): PlanItem[] {
  return ['房租及物业费', '日常生活开支', '储蓄计划', '投资预算', '应急备用资金', '其他固定支出'].map((name) => ({
    id: newId(),
    name,
    planned: '0',
    actual: null,
  }));
}

/** 一份空白计划（工资 0 + 默认项目），不落库 */
export function createEmptyPlan(month: string, now = Date.now()): SalaryPlan {
  return { month, salary: '0', items: defaultPlanItems(), createdAt: now, updatedAt: now };
}

function requireAmount(v: string, label: string): string {
  const n = normalizeDecimal(String(v ?? ''));
  if (n === null) throw new ValidationError(`${label}格式不正确（最多 8 位小数）`);
  return n;
}

function cleanItem(it: PlanItem): PlanItem {
  const currency = normalizeItemCurrency(it.currency);
  return {
    id: it.id || newId(),
    name: it.name,
    planned: requireAmount(it.planned, '计划金额'),
    actual: it.actual === null || String(it.actual).trim() === '' ? null : requireAmount(it.actual, '实际金额'),
    ...(currency ? { currency } : {}),
  };
}

/**
 * 防御性解析 settings 里存的计划值：结构或金额不合法 → null（视为无计划）。
 * settings 的 value 在备份导入时只校验 key/updatedAt 形状，value 本身不校验，故读取必须自校验，
 * 坏数据宁可当作没有，也不能算出错误金额。
 * v0.13.12：items[].currency 可选；缺省/非法按 CNY，不拒整份计划。
 */
export function parseSalaryPlan(value: unknown): SalaryPlan | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  if (typeof v.month !== 'string' || !isValidMonthKey(v.month)) return null;
  if (typeof v.salary !== 'string' || normalizeDecimal(v.salary) === null) return null;
  if (!Array.isArray(v.items)) return null;
  const items: PlanItem[] = [];
  for (const raw of v.items) {
    if (!raw || typeof raw !== 'object') return null;
    const it = raw as Record<string, unknown>;
    if (typeof it.id !== 'string' || !it.id) return null;
    if (typeof it.name !== 'string') return null;
    if (typeof it.planned !== 'string' || normalizeDecimal(it.planned) === null) return null;
    if (it.actual !== null && (typeof it.actual !== 'string' || normalizeDecimal(it.actual as string) === null)) return null;
    const currency = normalizeItemCurrency(it.currency);
    items.push({
      id: it.id,
      name: it.name,
      planned: normalizeDecimal(it.planned)!,
      actual: it.actual === null ? null : normalizeDecimal(it.actual as string)!,
      ...(currency ? { currency } : {}),
    });
  }
  return {
    month: v.month,
    salary: normalizeDecimal(v.salary)!,
    items,
    createdAt: typeof v.createdAt === 'number' ? v.createdAt : 0,
    updatedAt: typeof v.updatedAt === 'number' ? v.updatedAt : 0,
  };
}

/** 读取某月计划；无计划或数据不合法 → null。解析出的月份与键不一致时也视为无（防串月） */
export async function loadPlan(month: string, d: MoneyDB = defaultDb): Promise<SalaryPlan | null> {
  const plan = parseSalaryPlan(await getSetting<unknown>(salaryPlanKey(month), null, d));
  return plan && plan.month === month ? plan : null;
}

/** 保存计划：金额落库前统一规范化，actual 的空串视为未填（null）；updatedAt 刷新；CNY 不写 currency 字段 */
export async function savePlan(plan: SalaryPlan, d: MoneyDB = defaultDb, now = Date.now()): Promise<SalaryPlan> {
  if (!isValidMonthKey(plan.month)) throw new ValidationError('月份格式不正确');
  const clean: SalaryPlan = {
    month: plan.month,
    salary: requireAmount(plan.salary, '工资金额'),
    items: plan.items.map(cleanItem),
    createdAt: plan.createdAt || now,
    updatedAt: now,
  };
  await setSetting(salaryPlanKey(clean.month), clean, d, now);
  return clean;
}

/** 已有计划的月份列表（升序，如 ['2026-10', '2026-11']） */
export async function listPlanMonths(d: MoneyDB = defaultDb): Promise<string[]> {
  const all = await d.settings.toArray();
  return all
    .map((s) => s.key)
    .filter((k) => k.startsWith(SALARY_PLAN_KEY_PREFIX))
    .map((k) => k.slice(SALARY_PLAN_KEY_PREFIX.length))
    .filter(isValidMonthKey)
    .sort();
}

/**
 * 以「上月计划」为模板生成本月计划（不落库，由调用方 savePlan）：
 * 工资与各项计划金额/币种照抄、实际全部清空（本月还没发生）、项目换新 id（两月互不相干）。
 * 上月无计划 → null。
 */
export async function copyFromPrevious(month: string, d: MoneyDB = defaultDb, now = Date.now()): Promise<SalaryPlan | null> {
  const prev = await loadPlan(previousMonth(month), d);
  if (!prev) return null;
  return {
    month,
    salary: prev.salary,
    items: prev.items.map((it) => {
      const currency = normalizeItemCurrency(it.currency);
      return {
        id: newId(),
        name: it.name,
        planned: it.planned,
        actual: null,
        ...(currency ? { currency } : {}),
      };
    }),
    createdAt: now,
    updatedAt: now,
  };
}

export interface PlanItemSummary {
  id: string;
  /** 差额 = 计划 − 实际；实际未填时为 null（本项币种口径） */
  diff: string | null;
  /** 实际超过计划（actual > planned） */
  over: boolean;
  /** 超出金额 = 实际 − 计划；未超出或未填实际时为 null（本项币种口径） */
  overAmount: string | null;
}

export interface PlanSummary {
  /** 计划合计 = Σ planned（折成 CNY；缺汇率的外币不计入） */
  plannedTotal: string;
  /** 实际合计 = Σ 已填的 actual（折成 CNY；未填项与缺汇率外币不计入） */
  actualTotal: string;
  /** 是否每一项都填了实际（无项目时为 true） */
  hasAllActuals: boolean;
  /** 未分配余额 = 工资 − 计划合计（借鉴 Actual Budget 的 "to be budgeted"；CNY） */
  unallocated: string;
  /** 是否超额分配（未分配余额为负） */
  overAllocated: boolean;
  /** 计划与实际总差额 = 计划合计 − 实际合计；实际未填全时为 null（半截数字不冒充结论） */
  totalDiff: string | null;
  items: PlanItemSummary[];
  /**
   * 因缺汇率未能折入 CNY 合计的外币（去重、大写）。
   * 纯 CNY 计划恒为 []，与 v0.13.11 及更早数字完全一致。
   */
  missingCurrencies: string[];
}

/**
 * 计划汇总（纯函数，全部走定点运算）。入参金额须为合法十进制字符串（loadPlan/savePlan 已保证）。
 * rates：折算到 CNY 用的有效汇率表（quote = CNY）；纯 CNY 计划可不传，走原口径、数字不变。
 */
export function planSummary(plan: SalaryPlan, rates: FxRate[] = []): PlanSummary {
  const allCny = plan.items.every((it) => itemCurrency(it) === SALARY_PLAN_CURRENCY);
  if (allCny) {
    const plannedTotal = addDecimals(...plan.items.map((it) => it.planned));
    const filled = plan.items.filter((it) => it.actual !== null);
    const actualTotal = addDecimals(...filled.map((it) => it.actual!));
    const hasAllActuals = filled.length === plan.items.length;
    const unallocated = subDecimals(plan.salary, plannedTotal);
    const items: PlanItemSummary[] = plan.items.map((it) => {
      if (it.actual === null) return { id: it.id, diff: null, over: false, overAmount: null };
      const over = compareDecimal(it.actual, it.planned) > 0;
      return {
        id: it.id,
        diff: subDecimals(it.planned, it.actual),
        over,
        overAmount: over ? subDecimals(it.actual, it.planned) : null,
      };
    });
    return {
      plannedTotal,
      actualTotal,
      hasAllActuals,
      unallocated,
      overAllocated: compareDecimal(unallocated, '0') < 0,
      totalDiff: hasAllActuals ? subDecimals(plannedTotal, actualTotal) : null,
      items,
      missingCurrencies: [],
    };
  }

  const missing = new Set<string>();
  const toCny = (amount: string, cur: string): string | null => {
    const v = amountToCny(amount, cur, rates);
    if (v === null) missing.add(cur);
    return v;
  };

  const plannedParts: string[] = [];
  for (const it of plan.items) {
    const v = toCny(it.planned, itemCurrency(it));
    if (v !== null) plannedParts.push(v);
  }
  const plannedTotal = addDecimals(...plannedParts);

  const filled = plan.items.filter((it) => it.actual !== null);
  const actualParts: string[] = [];
  for (const it of filled) {
    const v = toCny(it.actual!, itemCurrency(it));
    if (v !== null) actualParts.push(v);
  }
  const actualTotal = addDecimals(...actualParts);
  const hasAllActuals = filled.length === plan.items.length;
  const unallocated = subDecimals(plan.salary, plannedTotal);
  const items: PlanItemSummary[] = plan.items.map((it) => {
    if (it.actual === null) return { id: it.id, diff: null, over: false, overAmount: null };
    const over = compareDecimal(it.actual, it.planned) > 0;
    return {
      id: it.id,
      diff: subDecimals(it.planned, it.actual),
      over,
      overAmount: over ? subDecimals(it.actual, it.planned) : null,
    };
  });
  return {
    plannedTotal,
    actualTotal,
    hasAllActuals,
    unallocated,
    overAllocated: compareDecimal(unallocated, '0') < 0,
    totalDiff: hasAllActuals ? subDecimals(plannedTotal, actualTotal) : null,
    items,
    missingCurrencies: [...missing].sort(),
  };
}
