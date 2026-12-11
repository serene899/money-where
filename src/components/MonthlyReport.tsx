import { useEffect, useMemo, useState } from 'react';
import { buildIndex, convertTotalsPartial, dailySnapshots, displayAccountName, firstRecordDay, holdingsAt, totalsByCurrency, type DailySnapshot } from '../lib/calc';
import { formatMoney } from '../lib/decimal';
import { dailyConvertedTotals, effectiveFxRates, historicalFxRates } from '../lib/fx';
import {
  monthEndAccountBalances,
  monthLastDay,
  monthLookbackDay,
  pickMonthEndpoints,
  PLAN_ITEM_CLASS_LABELS,
  summarizePlanReport,
} from '../lib/monthlyReport';
import { currentMonthKey, itemCurrency, monthLabel, parseSalaryPlan, SALARY_PLAN_CURRENCY, salaryPlanKey, shiftMonth } from '../lib/salaryPlan';
import { dayKey, endOfDay } from '../lib/time';
import type { AppData } from '../useData';
import { Card } from '../ui';

/** 折算总值展示：bigint（scaled）→ 带币种金额；null（无可折算币种）显示「—」 */
function convText(v: bigint | null, currency: string): string {
  return v === null ? '—' : `${formatMoney(v, currency)} ${currency}`;
}

/** 带符号的资产变化：正数加 +，负数由 formatMoney 自带 −，零不加符号（与走势图同口径，只报事实） */
function signedConv(v: bigint, currency: string): string {
  if (v > 0n) return `+${formatMoney(v, currency)} ${currency}`;
  return `${formatMoney(v, currency)} ${currency}`;
}

/**
 * 月度财务报告页（v0.13.0，第三阶段）：全屏覆盖层，形态与工资分配计划页一致。
 * 全部数字由现有数据派生：计划侧读 data.settings 里的当月工资分配计划（与总览卡片同一读法，
 * 等价于 salaryPlan.loadPlan 的存储来源）；资产侧由余额记录派生每日快照 + 时点查询，
 * 折算走历史页同一条管线。本页只读，不写任何数据。
 */
export default function MonthlyReportPage({ data, onClose }: { data: AppData; onClose: () => void }) {
  const [month, setMonth] = useState(() => currentMonthKey());

  // 打开时锁住底层滚动（与计划页/Sheet 同习惯）
  useEffect(() => {
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prev;
    };
  }, []);

  const plan = useMemo(() => {
    const p = parseSalaryPlan(data.settings.find((s) => s.key === salaryPlanKey(month))?.value);
    return p && p.month === month ? p : null;
  }, [data.settings, month]);
  const planCnyRates = useMemo(() => {
    const needed = plan ? plan.items.map(itemCurrency) : [];
    return effectiveFxRates(data.fxRates, data.fxAuto, SALARY_PLAN_CURRENCY, needed);
  }, [plan, data.fxRates, data.fxAuto]);
  const report = useMemo(() => (plan ? summarizePlanReport(plan, planCnyRates) : null), [plan, planCnyRates]);

  const ix = useMemo(() => buildIndex(data.accounts, data.balanceRecords, data.accountEvents), [data.accounts, data.balanceRecords, data.accountEvents]);

  // 资产侧：生成 [回退下限, min(月末, 今天)] 的每日快照 → 取月初/月末 → 同管线折算到基准币种
  const assets = useMemo(() => {
    const firstRec = firstRecordDay(data.balanceRecords);
    if (!firstRec) return null;
    const today = dayKey(Date.now());
    const last = monthLastDay(month);
    const toDay = last < today ? last : today;
    const lookback = monthLookbackDay(month);
    const fromDay = lookback > firstRec ? lookback : firstRec;
    if (toDay < fromDay) return { start: null, end: null, startConv: null as bigint | null, endConv: null as bigint | null, change: null as bigint | null, missing: [] as string[] };
    const snaps = dailySnapshots(ix, fromDay, toDay);
    const { start, end } = pickMonthEndpoints(snaps, month);
    const chosen = [start, end].filter((s): s is DailySnapshot => s !== null);
    const conv = dailyConvertedTotals(chosen, data.baseCurrency, data.fxRates, data.fxAuto);
    const convOf = (s: DailySnapshot | null) => {
      if (!s) return null;
      const p = conv.find((c) => c.day === s.day);
      return p ? p.total : null;
    };
    const startConv = convOf(start);
    const endConv = convOf(end);
    const missing = [...new Set(conv.flatMap((c) => c.missing))];
    return {
      start,
      end,
      startConv,
      endConv,
      change: startConv !== null && endConv !== null ? endConv - startConv : null,
      missing,
    };
  }, [ix, month, data.balanceRecords, data.fxRates, data.fxAuto, data.baseCurrency]);

  // 各账户余额（月末时点，与月末快照同一天）；附折算合计行（同一管线，历史页口径）
  const endT = assets?.end ? endOfDay(assets.end.day) : null;
  const accountRows = useMemo(() => (endT === null ? [] : monthEndAccountBalances(ix, data.accounts, endT)), [ix, data.accounts, endT]);
  const accountsConverted = useMemo(() => {
    if (endT === null) return null;
    const totals = totalsByCurrency(holdingsAt(ix, endT));
    if (!totals.length) return null;
    if (totals.length === 1 && totals[0].currency === data.baseCurrency) return null;
    const rates = historicalFxRates(data.fxRates, data.fxAuto, data.baseCurrency, totals.map((x) => x.currency), endT);
    return convertTotalsPartial(totals, data.baseCurrency, rates);
  }, [ix, endT, data.fxRates, data.fxAuto, data.baseCurrency]);

  const partialNote = report && !report.hasAllActuals ? `实际已填 ${report.filledCount}/${report.itemCount} 项，数字为已填部分合计` : null;

  return (
    <div
      data-monthly-report-page
      data-report-month={month}
      className="fixed inset-0 z-40 overflow-y-auto [-webkit-overflow-scrolling:touch]"
      style={{ backgroundColor: 'var(--app-bg)', backgroundImage: 'var(--glow)', backgroundRepeat: 'no-repeat', backgroundPosition: 'top center' }}
      role="dialog"
      aria-label="月度财务报告"
    >
      <div className="mx-auto max-w-lg px-4 pb-[calc(env(safe-area-inset-bottom)+32px)]">
        <header className="glass-head pt-safe sticky top-0 z-10 -mx-4 px-4">
          <div className="flex items-center gap-2 pb-2 pt-3">
            <button type="button" data-report-close onClick={onClose} aria-label="返回" className="press flex min-h-11 min-w-11 items-center justify-center rounded-full bg-surface2 text-xl leading-none text-sub">
              ‹
            </button>
            <h2 className="flex-1 text-[17px] font-semibold">月度财务报告</h2>
          </div>
          <div className="flex items-center justify-between pb-3">
            <button type="button" data-report-prev-month onClick={() => setMonth((m) => shiftMonth(m, -1))} aria-label="上个月" className="press flex min-h-11 min-w-11 items-center justify-center rounded-full bg-surface2 text-lg leading-none text-sub">
              ‹
            </button>
            <p className="text-[15px] font-semibold">{monthLabel(month)}</p>
            <button type="button" data-report-next-month onClick={() => setMonth((m) => shiftMonth(m, 1))} aria-label="下个月" className="press flex min-h-11 min-w-11 items-center justify-center rounded-full bg-surface2 text-lg leading-none text-sub">
              ›
            </button>
          </div>
        </header>

        <div className="space-y-5 pt-1">
          {/* —— 收入与计划差异 —— */}
          {report ? (
            <>
              <Card>
                <p className="text-[13px] font-medium text-sub">本月总收入</p>
                <p data-report-income className="font-display tabular mt-1 text-[34px] font-bold leading-none">
                  {formatMoney(report.salary, SALARY_PLAN_CURRENCY)}
                  <span className="ml-1.5 text-[15px] font-medium text-sub">CNY</span>
                </p>
                <p className="mt-2 text-xs leading-relaxed text-faint">来自当月工资分配计划。</p>
                <div className="mt-3 space-y-1 text-[13px] text-sub">
                  <p className="tabular flex justify-between">
                    <span>计划合计</span>
                    <span data-report-planned-total>{formatMoney(report.summary.plannedTotal, SALARY_PLAN_CURRENCY)} CNY</span>
                  </p>
                  <p className="tabular flex justify-between">
                    <span>实际合计</span>
                    <span data-report-actual-total>{formatMoney(report.summary.actualTotal, SALARY_PLAN_CURRENCY)} CNY</span>
                  </p>
                  {report.summary.totalDiff !== null && (
                    <p className="tabular flex justify-between">
                      <span>计划与实际差额</span>
                      <span data-report-total-diff className={report.summary.totalDiff.startsWith('-') ? 'text-loss' : 'text-income'}>
                        {report.summary.totalDiff.startsWith('-') ? '超支 ' : '结余 '}
                        {formatMoney(report.summary.totalDiff.replace('-', ''), SALARY_PLAN_CURRENCY)} CNY
                      </span>
                    </p>
                  )}
                  <p className="tabular flex justify-between">
                    <span>未分配余额</span>
                    <span data-report-unallocated className={report.summary.overAllocated ? 'font-medium text-danger' : ''}>
                      {formatMoney(report.summary.unallocated, SALARY_PLAN_CURRENCY)} CNY
                    </span>
                  </p>
                </div>
                {partialNote && <p className="mt-2 text-xs leading-relaxed text-faint">{partialNote}。</p>}
              </Card>

              {/* —— 支出与分类 —— */}
              <Card>
                <p className="text-[13px] font-medium text-sub">本月总支出（消费类）</p>
                <p data-report-expense className="font-display tabular mt-1 text-[28px] font-bold leading-none">
                  {formatMoney(report.expenseTotal, SALARY_PLAN_CURRENCY)}
                  <span className="ml-1.5 text-[15px] font-medium text-sub">CNY</span>
                </p>
                <ul className="rows-inset mt-3 text-sm">
                  {report.items.map((it) => (
                    <li key={it.id} className="flex items-baseline justify-between gap-3 py-2">
                      <span className="min-w-0 truncate">
                        {it.name || '未命名项目'} <span className="ml-1 rounded-full bg-surface2 px-1.5 py-0.5 text-[11px] text-sub">{PLAN_ITEM_CLASS_LABELS[it.cls]}</span>
                      </span>
                      <span className="tabular shrink-0 whitespace-nowrap">
                        {it.actual === null ? <span className="text-faint">未填</span> : `${formatMoney(it.actual, it.currency)} ${it.currency}`}
                        {it.shareOfSalary !== null && <span className="ml-1.5 text-xs text-faint">占工资 {it.shareOfSalary}%</span>}
                      </span>
                    </li>
                  ))}
                </ul>
                <div className="mt-3 space-y-1 text-[13px] text-sub">
                  <p className="tabular flex justify-between">
                    <span>本月储蓄（储蓄＋应急）</span>
                    <span data-report-savings>{formatMoney(report.savingsTotal, SALARY_PLAN_CURRENCY)} CNY</span>
                  </p>
                  <p className="tabular flex justify-between">
                    <span>本月投入投资</span>
                    <span data-report-investment>{formatMoney(report.investmentTotal, SALARY_PLAN_CURRENCY)} CNY</span>
                  </p>
                  <p className="tabular flex justify-between">
                    <span>本月结余参考（工资 − 全部实际）</span>
                    <span data-report-balance-ref>{formatMoney(report.balanceReference, SALARY_PLAN_CURRENCY)} CNY</span>
                  </p>
                </div>
                {partialNote && <p className="mt-2 text-xs leading-relaxed text-faint">{partialNote}。</p>}
                <p className="mt-2 text-xs leading-relaxed text-faint">支出与分类来自工资分配计划中手动填写的月度实际（按项目名称自动归类），不是逐笔记账流水。</p>
              </Card>
            </>
          ) : (
            <Card className="px-6 py-8 text-center" >
              <div data-report-no-plan>
                <p className="text-[15px] font-medium text-sub">{monthLabel(month)}未记录工资计划</p>
                <p className="mx-auto mt-1.5 max-w-xs text-xs leading-relaxed text-faint">这个月没有工资分配计划，所以没有收入、支出与储蓄数据；下方的资产部分照常按记录生成。可以到总览的「本月工资分配」里为这个月补一份计划。</p>
              </div>
            </Card>
          )}

          {/* —— 月度资产（月初/月末 + 校验对照） —— */}
          <Card>
            <div data-report-assets>
              <h3 className="text-[15px] font-semibold">月初 / 月末资产</h3>
              {!assets || (!assets.start && !assets.end) ? (
                <p className="mt-2 text-sm text-faint">这个月还没有资产记录，记下余额后这里会给出月初与月末的对照。</p>
              ) : (
                <>
                  {[
                    { label: '月初资产', snap: assets.start, conv: assets.startConv },
                    { label: '月末资产', snap: assets.end, conv: assets.endConv },
                  ].map(({ label, snap, conv }) =>
                    snap ? (
                      <div key={label} className="mt-3">
                        <p className="tabular flex items-baseline justify-between text-sm">
                          <span className="text-sub">
                            {label} <span className="text-xs text-faint">（{snap.day}）</span>
                          </span>
                          <span className="shrink-0 font-semibold">{convText(conv, data.baseCurrency)}</span>
                        </p>
                        <ul className="mt-1 space-y-0.5">
                          {snap.totals.map((x) => (
                            <li key={x.currency} className="tabular flex justify-between text-xs text-faint">
                              <span>{x.currency}</span>
                              <span>
                                {formatMoney(x.total, x.currency)} {x.currency}
                              </span>
                            </li>
                          ))}
                        </ul>
                      </div>
                    ) : (
                      <p key={label} className="mt-3 text-sm text-faint">
                        {label}：无数据
                      </p>
                    ),
                  )}
                  {assets.change !== null && (
                    <p className="tabular mt-3 flex justify-between border-t border-sep pt-2 text-sm">
                      <span className="text-sub">本月资产变化（月末 − 月初）</span>
                      <span data-report-asset-change className="shrink-0 font-semibold">{signedConv(assets.change, data.baseCurrency)}</span>
                    </p>
                  )}
                  {report && assets.change !== null && (
                    <p className="tabular mt-1.5 flex justify-between text-sm">
                      <span className="text-sub">对照：本月储蓄（计划实际）</span>
                      <span className="shrink-0">{formatMoney(report.savingsTotal, SALARY_PLAN_CURRENCY)} CNY</span>
                    </p>
                  )}
                  {assets.missing.length > 0 && <p className="mt-2 text-xs leading-relaxed text-faint">{assets.missing.join('、')} 暂无价格，未计入折算。</p>}
                  <p className="mt-2 text-xs leading-relaxed text-faint">
                    折算口径与每日快照一致：手动汇率按当日冻结，自动汇率只保存最新一份、历史日期按最新自动汇率近似。资产变化与本月储蓄两者口径不同，对不上属正常（投资涨跌、计划外收支都会造成差异），这里只并列呈现、不判对错。
                  </p>
                </>
              )}
            </div>
          </Card>

          {/* —— 各账户余额（月末时点） —— */}
          {assets?.end && (
            <Card>
              <h3 className="text-[15px] font-semibold">各账户余额</h3>
              <p className="mt-0.5 text-xs text-faint">月末时点（{assets.end.day}），每账户取当日之前最后一条余额记录。</p>
              {accountRows.length === 0 ? (
                <p className="mt-2 text-sm text-faint">月末时点没有在册账户。</p>
              ) : (
                <ul data-report-accounts className="rows-inset mt-2 text-sm">
                  {accountRows.map(({ account: a, balance, categoryId }) => (
                    <li key={a.id} data-report-account-row className="flex items-baseline justify-between gap-3 py-2">
                      <span className="min-w-0 truncate">
                        {displayAccountName(a)} <span className="text-xs text-faint">{data.catName(categoryId)}</span>
                      </span>
                      <span className="tabular shrink-0 whitespace-nowrap">
                        {formatMoney(balance, a.currency)} {a.currency}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
              {accountsConverted && (
                <p className="tabular mt-2 flex justify-between text-[13px] text-sub">
                  <span>折算合计</span>
                  <span>
                    ≈ {formatMoney(accountsConverted.total, data.baseCurrency)} {data.baseCurrency}
                    {accountsConverted.missing.length > 0 && <span className="ml-1 text-xs text-faint">（{accountsConverted.missing.join('、')} 未计入）</span>}
                  </span>
                </p>
              )}
            </Card>
          )}
        </div>
      </div>
    </div>
  );
}
