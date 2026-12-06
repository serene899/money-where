import { useMemo, useState } from 'react';
import { accountStateAt, buildIndex, convertTotalsPartial, dailySnapshots, displayAccountName, firstRecordDay, holdingsAt, totalsByCurrency, type ConvertedTotal } from '../lib/calc';
import { buildTrendPaths, trendStats } from '../lib/chart';
import { formatMoney, fromScaled } from '../lib/decimal';
import { dailyConvertedTotals, historicalFxRates } from '../lib/fx';
import { currentMonthKey, monthLabel } from '../lib/salaryPlan';
import { dayKey, formatDateTime, fromDatetimeLocal, startOfDay, toDatetimeLocal } from '../lib/time';
import type { AppData } from '../useData';
import { Card, EmptyState, inputCls } from '../ui';
import MonthlyReportPage from './MonthlyReport';
import { CategoryBars, TotalsView } from './Totals';

export default function History({ data }: { data: AppData }) {
  const [when, setWhen] = useState(toDatetimeLocal(Date.now()));
  const [reportOpen, setReportOpen] = useState(false);
  const ix = useMemo(() => buildIndex(data.accounts, data.balanceRecords, data.accountEvents), [data.accounts, data.balanceRecords, data.accountEvents]);
  let t = Date.now();
  try {
    t = fromDatetimeLocal(when);
  } catch {
    /* 保持现在 */
  }
  const totals = useMemo(() => totalsByCurrency(holdingsAt(ix, t)), [ix, t]);
  // R-5 方案甲（v0.9.2）：历史总额改用与总览同构的折算管线（手动 + 自动 + 稳定币锚定、部分折算），
  // 但汇率集按查询时点 t 冻结——手动行只取 rateAt ≤ t 的（今天新增的手填不影响历史查询）；
  // 自动汇率只存最新一份，历史日期也按最新自动汇率近似（已在下方说明中披露）。
  // 红线不变：不改历史原币数据、不改快照读时派生（D-6）。
  // v0.11.1 改动六起，下方快照卡的每日总值也走同一条 as-of 管线逐日折算（见 dailyConvertedTotals）。
  const histRates = useMemo(
    () => historicalFxRates(data.fxRates, data.fxAuto, data.baseCurrency, totals.map((x) => x.currency), t),
    [data.fxRates, data.fxAuto, data.baseCurrency, totals, t],
  );
  const converted = useMemo<ConvertedTotal | null>(() => {
    if (totals.length <= 1) return null;
    const p = convertTotalsPartial(totals, data.baseCurrency, histRates);
    return { ok: true, base: p.base, total: p.total, assets: p.assets, liabilities: p.liabilities, usedRates: p.usedRates, byCategory: p.byCategory, missing: p.missing };
  }, [totals, data.baseCurrency, histRates]);
  const histUsesApprox = !!converted?.ok && converted.usedRates.some((r) => r.source === '自动汇率' || r.source === '稳定币锚定');
  const accountsAt = useMemo(
    () =>
      data.accounts
        .map((a) => ({ a, s: accountStateAt(ix, a, t) }))
        .filter((x) => x.s.active)
        .sort((x, y) => x.a.currency.localeCompare(y.a.currency) || x.a.name.localeCompare(y.a.name)),
    [data.accounts, ix, t],
  );

  const first = firstRecordDay(data.balanceRecords);
  const today = dayKey(Date.now());
  const snaps = useMemo(() => {
    if (!first) return [];
    const from = dayKey(Math.max(startOfDay(first), Date.now() - 89 * 86400000));
    return dailySnapshots(ix, from < first ? first : from, today);
  }, [ix, first, today]);
  const currencies = [...new Set(snaps.flatMap((s) => s.totals.map((x) => x.currency)))];
  const [cur, setCur] = useState('');
  const c = currencies.includes(cur) ? cur : currencies[0];
  // v0.11.1 改动六：选择器是「显示币种」——每日总值 = 当日全部币种日终余额按当日冻结汇率
  // 折算到所选币种的合计（不再是旧口径的只取所选币种原生余额）。无价币种排除并在卡片脚注点名。
  const convertedSnaps = useMemo(() => (c ? dailyConvertedTotals(snaps, c, data.fxRates, data.fxAuto) : []), [snaps, c, data.fxRates, data.fxAuto]);
  const series = convertedSnaps.map((s) => ({ day: s.day, v: s.total }));
  const snapMissing = [...new Set(convertedSnaps.flatMap((s) => s.missing))];
  // 走势图统计（v0.9.0）：绘图坐标用数值，标注金额仍用定点 bigint 现场算，保证逐分精确
  const trend = trendStats(series.map((s) => ({ day: s.day, value: s.v === null ? null : Number(fromScaled(s.v)) })));
  const validBig = series.filter((s): s is { day: string; v: bigint } => s.v !== null);
  const firstBig = validBig[0];
  const lastBig = validBig[validBig.length - 1];

  // 月度报告入口（v0.13.0）：卡片进全屏报告页；无余额记录时也显示（计划侧数据不依赖余额记录）
  const reportCard = (
    <Card>
      <button type="button" data-report-card className="press block w-full text-left" onClick={() => setReportOpen(true)}>
        <span className="flex items-center justify-between">
          <span className="text-[15px] font-semibold">月度报告</span>
          <span className="text-faint" aria-hidden>
            ›
          </span>
        </span>
        <span className="mt-1.5 block text-[13px] leading-relaxed text-faint">{monthLabel(currentMonthKey())}的收入、支出、储蓄与月末资产，一页看完。</span>
      </button>
    </Card>
  );
  const reportPage = reportOpen ? <MonthlyReportPage data={data} onClose={() => setReportOpen(false)} /> : null;

  if (!first) {
    return (
      <div className="space-y-4">
        {reportCard}
        <EmptyState icon="↺" title="还没有历史可查">
          <p>先在「总览」添加账户并记下余额，之后就可以按任意时点查看总资产，以及每日日终快照。</p>
        </EmptyState>
        {reportPage}
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {reportCard}
      <Card>
        <h2 className="mb-2 font-semibold">查询历史资产</h2>
        <input type="datetime-local" className={inputCls} value={when} onChange={(e) => setWhen(e.target.value)} />
        <div className="mt-2 flex gap-2">
          {[0, 7, 30, 365].map((d) => (
            <button type="button" key={d} className="glass-chip press min-h-11 min-w-0 flex-1 rounded-full px-1 text-xs" onClick={() => setWhen(toDatetimeLocal(Date.now() - d * 86400000))}>
              {d === 0 ? '现在' : d === 365 ? '1 年前' : `${d} 天前`}
            </button>
          ))}
        </div>
        <div className="mt-4">
          <TotalsView totals={totals} converted={converted} data={data} title={`${formatDateTime(t)} 时的总资产`} />
        </div>
        {histUsesApprox && (
          <p className="mt-2 text-xs leading-relaxed text-faint">
            折算说明：手动汇率按查询时点取（之后新增的手填不影响这个结果）；自动汇率只保存最新一份，历史日期也按最新自动汇率近似折算；稳定币按 1:1 借用当时的美元汇率。
          </p>
        )}
        {totals.map((x) => (
          <div key={x.currency} className="mt-4">
            {totals.length > 1 && <p className="mb-1 text-xs text-sub">{x.currency} 分布</p>}
            <CategoryBars cats={x.byCategory} data={data} currency={x.currency} />
          </div>
        ))}
        {accountsAt.length > 0 && (
          <details className="mt-4">
            <summary className="min-h-11 cursor-pointer text-sm text-accent">当时各账户余额（{accountsAt.length}）</summary>
            <ul className="rows-inset mt-2 text-sm">
              {accountsAt.map(({ a, s }) => (
                <li key={a.id} className="flex items-baseline justify-between gap-3 py-2">
                  <span className="min-w-0 truncate">
                    {displayAccountName(a)} <span className="text-xs text-faint">{data.catName(s.categoryId)}</span>
                  </span>
                  <span className="tabular shrink-0 whitespace-nowrap">
                    {formatMoney(s.balance ?? '0', a.currency)} {a.currency}
                  </span>
                </li>
              ))}
            </ul>
          </details>
        )}
      </Card>

      <Card>
        <div className="mb-2 flex items-center justify-between">
          <h2 className="font-semibold">每日资产快照</h2>
          {currencies.length > 1 && (
            <select className="min-h-11 rounded-lg border border-sep bg-surface px-2 text-sm" value={c} onChange={(e) => setCur(e.target.value)}>
              {currencies.map((x) => (
                <option key={x}>{x}</option>
              ))}
            </select>
          )}
        </div>
        {!series.length ? (
          <p className="text-sm text-faint">暂无记录</p>
        ) : (
          <>
            {trend && trend.count >= 2 && firstBig && lastBig ? (
              <>
                <TrendChart series={series} first={firstBig} last={lastBig} currency={c} />
                <p className="mb-2 mt-1 text-xs text-faint">
                  {trend.firstDay} 起始 {formatMoney(firstBig.v, c)} {c} · 最近 {series.length} 天日终余额，仅展示记录事实，不做分析或评价。
                </p>
              </>
            ) : (
              <p className="mb-2 text-sm text-faint">数据还太少：有两天以上的记录后，这里会画出总资产走势曲线。</p>
            )}
            <ul className="rows-inset max-h-96 overflow-y-auto [-webkit-overflow-scrolling:touch] text-sm">
              {[...series].reverse().map((s) => (
                <li key={s.day} className="flex items-baseline justify-between gap-3 py-2">
                  <span className="shrink-0 text-sub">{s.day}</span>
                  <span className="tabular shrink-0 whitespace-nowrap">{s.v === null ? '—' : `${formatMoney(s.v, c)} ${c}`}</span>
                </li>
              ))}
            </ul>
            {(currencies.length > 1 || snapMissing.length > 0) && (
              <p className="mt-2 text-xs leading-relaxed text-faint">
                每日总值是全部资产按当日汇率折算为 {c} 的合计（手动汇率按当日冻结；自动汇率只保存最新一份，历史日期按最新自动汇率近似）。
                {snapMissing.length > 0 && <> {snapMissing.join('、')} 暂无价格，未计入。</>}
              </p>
            )}
          </>
        )}
      </Card>
      {reportPage}
    </div>
  );
}

/**
 * 总资产走势图（v0.9.0，Apple Health 风格）：平滑曲线 + 渐变填充 + 终点圆点，
 * 上方标注最新值与区间变化（金额一律由定点 bigint 格式化；变化 = 末日值 − 首日值，中性色只报事实）。
 * 数据沿用每日快照的读时派生（D-6 不变），但每日总值自 v0.11.1（改动六）起是跨币种折算口径：
 * 当日全部币种按当日冻结汇率折到所选显示币种求和（与上方「查询历史资产」的 R-5 管线同构），
 * 无价币种不计入并在卡片脚注点名——选择器是显示币种，不是按币种过滤。
 */
function TrendChart({ series, first, last, currency }: { series: { day: string; v: bigint | null }[]; first: { day: string; v: bigint }; last: { day: string; v: bigint }; currency: string }) {
  const numeric = series.map((s) => ({ day: s.day, value: s.v === null ? null : Number(fromScaled(s.v)) }));
  const paths = buildTrendPaths(numeric, 340, 120);
  const change = last.v - first.v;
  const changeText = change === 0n ? formatMoney(0n, currency) : change > 0n ? `+${formatMoney(change, currency)}` : formatMoney(change, currency);
  return (
    <div>
      <div className="mb-1 flex items-baseline justify-between gap-3">
        <p className="min-w-0 text-sm text-sub">
          最新 <span className="tabular text-[17px] font-semibold text-ink">{formatMoney(last.v, currency)}</span> {currency}
        </p>
        <p className="tabular shrink-0 text-sm text-sub">
          {changeText} <span className="text-xs text-faint">区间变化</span>
        </p>
      </div>
      <svg viewBox="0 0 340 120" className="h-28 w-full" preserveAspectRatio="none" aria-hidden>
        <defs>
          <linearGradient id="trend-fill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" style={{ stopColor: 'var(--accent)', stopOpacity: 0.25 }} />
            <stop offset="100%" style={{ stopColor: 'var(--accent)', stopOpacity: 0.02 }} />
          </linearGradient>
        </defs>
        {paths.area && <path d={paths.area} fill="url(#trend-fill)" stroke="none" />}
        {paths.line && <path d={paths.line} fill="none" style={{ stroke: 'var(--accent)' }} strokeWidth="2" strokeLinecap="round" vectorEffect="non-scaling-stroke" />}
        {paths.singles.map((p, i) => (
          <circle key={i} cx={p.x} cy={p.y} r="2.5" style={{ fill: 'var(--accent)' }} />
        ))}
        {paths.endPoint && <circle cx={paths.endPoint.x} cy={paths.endPoint.y} r="3" style={{ fill: 'var(--accent)', stroke: 'var(--surface)' }} strokeWidth="1.5" />}
      </svg>
    </div>
  );
}
