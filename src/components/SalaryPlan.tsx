import { useEffect, useMemo, useRef, useState } from 'react';
import { formatMoney, normalizeDecimal, percent, toScaled } from '../lib/decimal';
import { newId } from '../lib/id';
import {
  copyFromPrevious,
  createEmptyPlan,
  currentMonthKey,
  loadPlan,
  monthLabel,
  planSummary,
  previousMonth,
  SALARY_PLAN_CURRENCY,
  savePlan,
  shiftMonth,
  type SalaryPlan,
} from '../lib/salaryPlan';
import { Btn, Card, inputCls } from '../ui';

/** 汇总计算容忍编辑中的半截输入（如刚清空的 ''）：非法金额按 0 算，只影响显示，不落库 */
function safeAmount(v: string | null): string {
  if (v === null) return '0';
  return normalizeDecimal(v) ?? '0';
}
function safePlan(p: SalaryPlan): SalaryPlan {
  return {
    ...p,
    salary: safeAmount(p.salary),
    items: p.items.map((it) => ({ ...it, planned: safeAmount(it.planned), actual: it.actual === null || it.actual.trim() === '' ? null : safeAmount(it.actual) })),
  };
}

/**
 * 工资分配计划页（v0.12.0）：全屏覆盖层，不占底部 tab。
 * 编辑即保存：每次改动先更新本地草稿，金额全部合法（实际可空）时立即落库；
 * 非法半截输入不落库，失焦时还原为上次保存值——库里永远只有规范金额。
 */
export default function SalaryPlanPage({ onClose }: { onClose: () => void }) {
  const [month, setMonth] = useState(() => currentMonthKey());
  const [draft, setDraft] = useState<SalaryPlan | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [prevExists, setPrevExists] = useState(false);
  const savedRef = useRef<SalaryPlan | null>(null);

  // 打开时锁住底层滚动（与 Sheet 同习惯）
  useEffect(() => {
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prev;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    setLoaded(false);
    void (async () => {
      const [plan, prev] = await Promise.all([loadPlan(month), loadPlan(previousMonth(month))]);
      if (cancelled) return;
      savedRef.current = plan;
      setDraft(plan);
      setPrevExists(prev !== null);
      setLoaded(true);
    })();
    return () => {
      cancelled = true;
    };
  }, [month]);

  /** 草稿金额全部合法 → 返回可落库的计划；否则 null（还在编辑中，先不存） */
  function cleanForSave(p: SalaryPlan): SalaryPlan | null {
    if (normalizeDecimal(p.salary) === null) return null;
    for (const it of p.items) {
      if (normalizeDecimal(it.planned) === null) return null;
      if (it.actual !== null && it.actual.trim() !== '' && normalizeDecimal(it.actual) === null) return null;
    }
    return p;
  }

  function update(next: SalaryPlan) {
    setDraft(next);
    const clean = cleanForSave(next);
    if (clean) {
      void savePlan(clean)
        .then((saved) => {
          savedRef.current = saved;
        })
        .catch(() => undefined);
    }
  }

  /** 失焦修复：非法金额还原为上次保存值（实际还原为已存值或空），再走 update 落库 */
  function repairOnBlur() {
    if (!draft) return;
    const saved = savedRef.current;
    const fix = (v: string, fallback: string) => (normalizeDecimal(v) === null ? fallback : v);
    const repaired: SalaryPlan = {
      ...draft,
      salary: fix(draft.salary, saved?.salary ?? '0'),
      items: draft.items.map((it) => {
        const s = saved?.items.find((x) => x.id === it.id);
        return {
          ...it,
          planned: fix(it.planned, s?.planned ?? '0'),
          actual: it.actual === null || it.actual.trim() === '' ? it.actual : normalizeDecimal(it.actual) === null ? (s?.actual ?? null) : it.actual,
        };
      }),
    };
    update(repaired);
  }

  async function createDefault() {
    const plan = createEmptyPlan(month);
    setDraft(plan);
    savedRef.current = await savePlan(plan).catch(() => plan);
  }

  async function copyPrev() {
    const plan = await copyFromPrevious(month).catch(() => null);
    if (!plan) return;
    setDraft(plan);
    savedRef.current = await savePlan(plan).catch(() => plan);
  }

  const summary = useMemo(() => (draft ? planSummary(safePlan(draft)) : null), [draft]);
  const allocatedPct = useMemo(() => {
    if (!draft || !summary) return '0.0';
    return percent(toScaled(summary.plannedTotal), toScaled(safeAmount(draft.salary)));
  }, [draft, summary]);

  return (
    <div
      data-salary-plan-page
      data-plan-month={month}
      className="fixed inset-0 z-40 overflow-y-auto [-webkit-overflow-scrolling:touch]"
      style={{ backgroundColor: 'var(--app-bg)', backgroundImage: 'var(--glow)', backgroundRepeat: 'no-repeat', backgroundPosition: 'top center' }}
      role="dialog"
      aria-label="工资分配计划"
    >
      <div className="mx-auto max-w-lg px-4 pb-[calc(env(safe-area-inset-bottom)+32px)]">
        <header className="glass-head pt-safe sticky top-0 z-10 -mx-4 px-4">
          <div className="flex items-center gap-2 pb-2 pt-3">
            <button type="button" data-plan-close onClick={onClose} aria-label="返回" className="press flex min-h-11 min-w-11 items-center justify-center rounded-full bg-surface2 text-xl leading-none text-sub">
              ‹
            </button>
            <h2 className="flex-1 text-[17px] font-semibold">工资分配计划</h2>
          </div>
          <div className="flex items-center justify-between pb-3">
            <button type="button" data-plan-prev-month onClick={() => setMonth((m) => shiftMonth(m, -1))} aria-label="上个月" className="press flex min-h-11 min-w-11 items-center justify-center rounded-full bg-surface2 text-lg leading-none text-sub">
              ‹
            </button>
            <p className="text-[15px] font-semibold">{monthLabel(month)}</p>
            <button type="button" data-plan-next-month onClick={() => setMonth((m) => shiftMonth(m, 1))} aria-label="下个月" className="press flex min-h-11 min-w-11 items-center justify-center rounded-full bg-surface2 text-lg leading-none text-sub">
              ›
            </button>
          </div>
        </header>

        {!loaded ? (
          <p className="py-16 text-center text-faint">加载中…</p>
        ) : !draft || !summary ? (
          <Card className="px-6 py-8 text-center">
            <p className="text-[15px] font-medium text-sub">{monthLabel(month)}还没有工资分配计划</p>
            <p className="mx-auto mt-1.5 max-w-xs text-xs leading-relaxed text-faint">把这个月的工资按用途分好：先计划，再对照实际。项目和金额都由你定，不设固定比例。</p>
            <div className="mt-5 space-y-2.5">
              <Btn data-plan-new className="w-full" onClick={() => void createDefault()}>
                用默认项目新建
              </Btn>
              {prevExists && (
                <Btn data-plan-copy-prev kind="light" className="w-full" onClick={() => void copyPrev()}>
                  复制上月计划
                </Btn>
              )}
            </div>
          </Card>
        ) : (
          <div className="space-y-5 pt-1">
            {/* 汇总：未分配余额做大数字（借鉴 Actual Budget 的 to be budgeted）；超额分配红字明示 */}
            <Card>
              <p className="text-[13px] font-medium text-sub">未分配余额</p>
              <p data-plan-unallocated className={`font-display tabular mt-1 text-[34px] font-bold leading-none ${summary.overAllocated ? 'text-danger' : ''}`}>
                {formatMoney(summary.unallocated, SALARY_PLAN_CURRENCY)}
                <span className="ml-1.5 text-[15px] font-medium text-sub">CNY</span>
              </p>
              {summary.overAllocated && <p className="mt-1.5 text-xs font-medium text-danger">已超额分配：计划合计超过了工资。</p>}
              <div className="mt-3 space-y-1 text-[13px] text-sub">
                <p className="tabular flex justify-between">
                  <span>计划合计</span>
                  <span>
                    {formatMoney(summary.plannedTotal, SALARY_PLAN_CURRENCY)} CNY · 已分配 {allocatedPct}%
                  </span>
                </p>
                <p className="tabular flex justify-between">
                  <span>实际合计</span>
                  <span>
                    {formatMoney(summary.actualTotal, SALARY_PLAN_CURRENCY)} CNY
                    {!summary.hasAllActuals && <span className="text-faint">（已填 {draft.items.filter((i) => i.actual !== null).length}/{draft.items.length} 项）</span>}
                  </span>
                </p>
                {summary.totalDiff !== null && (
                  <p className="tabular flex justify-between">
                    <span>计划与实际差额</span>
                    <span className={summary.totalDiff.startsWith('-') ? 'text-danger' : 'text-accent'}>
                      {summary.totalDiff.startsWith('-') ? '超支 ' : '结余 '}
                      {formatMoney(summary.totalDiff.replace('-', ''), SALARY_PLAN_CURRENCY)} CNY
                    </span>
                  </p>
                )}
              </div>
            </Card>

            <Card>
              <label className="block">
                <span className="mb-1.5 block text-[13px] font-medium text-sub">本月工资（CNY）</span>
                <input
                  data-plan-salary-input
                  className={inputCls}
                  inputMode="decimal"
                  placeholder="0.00"
                  value={draft.salary}
                  onChange={(e) => update({ ...draft, salary: e.target.value })}
                  onBlur={repairOnBlur}
                />
              </label>
              <p className="mt-2 text-xs leading-relaxed text-faint">工资到账后填这个月的实际到手金额即可；下面的分配都按它来算。</p>
            </Card>

            <div className="space-y-3">
              {draft.items.map((it, idx) => {
                const s = summary.items[idx];
                return (
                  <Card key={it.id} className="p-4">
                    <div data-plan-item data-item-id={it.id}>
                      <div className="flex items-center gap-2">
                        <input
                          data-item-name
                          className="min-h-11 min-w-0 flex-1 rounded-[10px] border border-transparent bg-transparent px-2 text-[15px] font-medium text-ink outline-none focus:border-accent"
                          placeholder="项目名称"
                          value={it.name}
                          onChange={(e) => update({ ...draft, items: draft.items.map((x) => (x.id === it.id ? { ...x, name: e.target.value } : x)) })}
                        />
                        <button
                          type="button"
                          data-item-delete
                          aria-label={`删除项目${it.name || ''}`}
                          className="press flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-full bg-surface2 text-base leading-none text-faint"
                          onClick={() => update({ ...draft, items: draft.items.filter((x) => x.id !== it.id) })}
                        >
                          ×
                        </button>
                      </div>
                      <div className="mt-2.5 flex gap-2.5">
                        <label className="min-w-0 flex-1">
                          <span className="mb-1 block text-xs text-faint">计划</span>
                          <input
                            data-item-planned
                            className={inputCls}
                            inputMode="decimal"
                            placeholder="0.00"
                            value={it.planned}
                            onChange={(e) => update({ ...draft, items: draft.items.map((x) => (x.id === it.id ? { ...x, planned: e.target.value } : x)) })}
                            onBlur={repairOnBlur}
                          />
                        </label>
                        <label className="min-w-0 flex-1">
                          <span className="mb-1 block text-xs text-faint">实际（月末填）</span>
                          <input
                            data-item-actual
                            className={inputCls}
                            inputMode="decimal"
                            placeholder="未填"
                            value={it.actual ?? ''}
                            onChange={(e) => update({ ...draft, items: draft.items.map((x) => (x.id === it.id ? { ...x, actual: e.target.value === '' ? null : e.target.value } : x)) })}
                            onBlur={repairOnBlur}
                          />
                        </label>
                      </div>
                      {s?.diff !== null && s !== undefined && (
                        <p data-item-diff className={`tabular mt-2 text-xs ${s.over ? 'text-danger' : 'text-accent'}`}>
                          {s.over ? `超支 ${formatMoney(s.diff.replace('-', ''), SALARY_PLAN_CURRENCY)} CNY` : `结余 ${formatMoney(s.diff, SALARY_PLAN_CURRENCY)} CNY`}
                        </p>
                      )}
                      {s?.over && s.overAmount && (
                        <p data-item-over-hint className="mt-1 text-xs leading-relaxed text-faint">
                          超出 {formatMoney(s.overAmount, SALARY_PLAN_CURRENCY)} CNY，可从未分配余额或其他项结余中调剂。
                        </p>
                      )}
                    </div>
                  </Card>
                );
              })}
            </div>

            <Btn data-plan-add-item kind="light" className="w-full" onClick={() => update({ ...draft, items: [...draft.items, { id: newId(), name: '', planned: '0', actual: null }] })}>
              ＋ 添加项目
            </Btn>
            <p className="px-1 text-center text-xs leading-relaxed text-faint">计划按月独立保存，不自动结转到下个月；实际金额是月度汇总，不是逐笔记录。</p>
          </div>
        )}
      </div>
    </div>
  );
}
