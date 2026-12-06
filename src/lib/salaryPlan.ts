/**
 * 工资分配计划（v0.12.0，第一阶段）：按月制定「工资怎么安排」，只存计划与月度实际汇总，
 * 不是收支流水（所有者明确不做逐笔收支；实际 = 每月对着记账 App 抄一次的分类总数）。
 *
 * 存储：settings 键 `salaryPlan.<YYYY-MM>`，值即计划对象（结构化存储）。
 * ——不新增 Dexie 表、不升 DB 版本；settings 本就在整库备份范围内，导出/导入/撤销导入自动覆盖；
 * 计划是「安排」不是「事实」，不进入 LIFEOS 事实导出（lifeos.ts 不感知本模块）。
 * 金额一律十进制字符串 + decimal.ts 定点运算，币种固定 CNY（工资口径，不搞多币种）。
 */
import { db as defaultDb, type MoneyDB } from '../db';
import { addDecimals, compareDecimal, normalizeDecimal, subDecimals } from './decimal';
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

/**
 * 防御性解析 settings 里存的计划值：结构或金额不合法 → null（视为无计划）。
 * settings 的 value 在备份导入时只校验 key/updatedAt 形状，value 本身不校验，故读取必须自校验，
 * 坏数据宁可当作没有，也不能算出错误金额。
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
    items.push({
      id: it.id,
      name: it.name,
      planned: normalizeDecimal(it.planned)!,
      actual: it.actual === null ? null : normalizeDecimal(it.actual as string)!,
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

/** 保存计划：金额落库前统一规范化，actual 的空串视为未填（null）；updatedAt 刷新 */
export async function savePlan(plan: SalaryPlan, d: MoneyDB = defaultDb, now = Date.now()): Promise<SalaryPlan> {
  if (!isValidMonthKey(plan.month)) throw new ValidationError('月份格式不正确');
  const clean: SalaryPlan = {
    month: plan.month,
    salary: requireAmount(plan.salary, '工资金额'),
    items: plan.items.map((it) => ({
      id: it.id || newId(),
      name: it.name,
      planned: requireAmount(it.planned, '计划金额'),
      actual: it.actual === null || String(it.actual).trim() === '' ? null : requireAmount(it.actual, '实际金额'),
    })),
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
 * 工资与各项计划金额照抄、实际全部清空（本月还没发生）、项目换新 id（两月互不相干）。
 * 上月无计划 → null。
 */
export async function copyFromPrevious(month: string, d: MoneyDB = defaultDb, now = Date.now()): Promise<SalaryPlan | null> {
  const prev = await loadPlan(previousMonth(month), d);
  if (!prev) return null;
  return {
    month,
    salary: prev.salary,
    items: prev.items.map((it) => ({ id: newId(), name: it.name, planned: it.planned, actual: null })),
    createdAt: now,
    updatedAt: now,
  };
}

export interface PlanItemSummary {
  id: string;
  /** 差额 = 计划 − 实际；实际未填时为 null */
  diff: string | null;
  /** 实际超过计划（actual > planned） */
  over: boolean;
  /** 超出金额 = 实际 − 计划；未超出或未填实际时为 null */
  overAmount: string | null;
}

export interface PlanSummary {
  /** 计划合计 = Σ planned */
  plannedTotal: string;
  /** 实际合计 = Σ 已填的 actual（未填项不计入） */
  actualTotal: string;
  /** 是否每一项都填了实际（无项目时为 true） */
  hasAllActuals: boolean;
  /** 未分配余额 = 工资 − 计划合计（借鉴 Actual Budget 的 "to be budgeted"） */
  unallocated: string;
  /** 是否超额分配（未分配余额为负） */
  overAllocated: boolean;
  /** 计划与实际总差额 = 计划合计 − 实际合计；实际未填全时为 null（半截数字不冒充结论） */
  totalDiff: string | null;
  items: PlanItemSummary[];
}

/** 计划汇总（纯函数，全部走定点运算）。入参金额须为合法十进制字符串（loadPlan/savePlan 已保证）。 */
export function planSummary(plan: SalaryPlan): PlanSummary {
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
  };
}
