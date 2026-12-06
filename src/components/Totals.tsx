import { useEffect, useRef, useState } from 'react';
import type { ConvertedTotal, CurrencyTotal, CategoryTotal } from '../lib/calc';
import { formatMoney } from '../lib/decimal';
import { interpolateScaled } from '../lib/motion';
import { formatDateTime } from '../lib/time';
import type { AppData } from '../useData';

/** 各币种分别合计；有汇率时额外显示折算总额。总资产数字是页面视觉主角。 */
/** 总览统一 hero（v0.8.0）：一个折算后的大数；传入 hero 时走此口径（历史页仍用旧 converted 口径） */
export interface TotalsHeroProps {
  /** 显示币种（settings 持久化，与资产分布卡共用） */
  display: string;
  currencies: string[];
  onDisplayChange: (currency: string) => void;
  /** 可折算账户折算后的合计 / 负债合计（显示币种，scaled） */
  total: bigint;
  liabilities: bigint;
  /** 无可用汇率、未计入总额的币种（如加密计价） */
  missing: string[];
  /** 实际用到的汇率中最新的一条 rateAt（无折算发生时 null） */
  updatedAt: number | null;
  /** 本次折算中按 1:1 美元锚定计入的稳定币（v0.8.2；空/缺省时不显示披露行） */
  anchored?: string[];
}

/** 总资产大数字的 count-up 动画（v0.9.0）：首次挂载从 0 滚到真实值，之后每次数值变化都从旧值滚到新值。
 *  纯显示动画：中间帧是 interpolateScaled 的近似帧，结束帧精确等于真实总额；
 *  prefers-reduced-motion 时直接跳变。 */
function HeroAmount({ value, currency, fontSize }: { value: bigint; currency: string; fontSize?: number }) {
  const [display, setDisplay] = useState(0n);
  const fromRef = useRef(0n);
  const rafRef = useRef(0);
  useEffect(() => {
    const from = fromRef.current;
    const to = value;
    fromRef.current = value;
    if (from === to) {
      setDisplay(to);
      return;
    }
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      setDisplay(to);
      return;
    }
    const DUR = 800;
    const start = performance.now();
    cancelAnimationFrame(rafRef.current);
    const tick = (now: number) => {
      const t = (now - start) / DUR;
      if (t >= 1) {
        setDisplay(to);
        return;
      }
      setDisplay(interpolateScaled(from, to, t));
      rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafRef.current);
  }, [value]);
  return (
    <span className="font-display tabular font-bold leading-none" style={{ fontSize: fontSize ?? 46 }}>
      {formatMoney(display, currency)}
    </span>
  );
}

export function TotalsView({ totals, converted, title = '总资产', hero }: { totals: CurrencyTotal[]; converted?: ConvertedTotal | null; data: AppData; title?: string; hero?: TotalsHeroProps }) {
  if (hero) {
    const detail = totals.map((t) => `${formatMoney(t.total, t.currency)} ${t.currency}`).join(' · ');
    const sole = totals.length === 1 ? totals[0] : undefined;
    const showDetail = totals.length > 1 || (sole !== undefined && sole.currency !== hero.display);
    // v0.9.3：展开 hero 恒为完整形态（大数字 46px、次级信息全量常显），不再随滚动形变——
    // 滚动收起改由 Overview 的独立紧凑条交叉淡入承担（方案甲），滚动路径零布局变化。
    return (
      <div>
        <div className="flex items-center justify-between gap-3">
          <p className="text-[13px] font-medium text-sub">{title}</p>
          <select
            aria-label="显示币种"
            className="min-h-11 rounded-lg border border-sep bg-surface px-2 text-sm text-ink"
            value={hero.display}
            onChange={(e) => hero.onDisplayChange(e.target.value)}
          >
            {hero.currencies.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </div>
        <div className="mt-1.5 flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <HeroAmount value={hero.total} currency={hero.display} />
          <span className="text-[15px] font-medium text-sub">{hero.display}</span>
          {hero.liabilities < 0n && <span className="text-xs text-faint">（含负债 {formatMoney(hero.liabilities, hero.display)}）</span>}
        </div>
        {/* 次级信息（原币种明细/汇率时间/锚定披露/未折算）：常显，一个不删 */}
        <div>
          {showDetail && <p className="tabular mt-2 text-xs text-faint">{detail}</p>}
          {hero.updatedAt !== null && <p className="mt-1 text-xs text-faint">汇率更新于 {formatDateTime(hero.updatedAt)}</p>}
          {hero.anchored && hero.anchored.length > 0 && <p className="mt-1 text-xs text-faint">{hero.anchored.join('、')} 等稳定币按 1:1 美元折算</p>}
          {hero.missing.length > 0 && (
            <p className="mt-2 text-sm leading-relaxed text-sub">
              未折算：{hero.missing.join('、')} 缺少可用汇率，未计入总额；可在「数据 → 汇率」中手动填写汇率。
            </p>
          )}
        </div>
      </div>
    );
  }
  if (!totals.length) return <p className="text-faint">暂无资产记录</p>;
  const multi = totals.length > 1;
  return (
    <div>
      <p className="text-[13px] font-medium text-sub">{title}{multi ? ' · 按币种分别合计' : ''}</p>
      <div className="mt-1.5 space-y-1.5">
        {totals.map((t) => (
          <div key={t.currency} className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <span className={`font-display tabular font-bold ${multi ? 'text-[34px] leading-none' : 'text-[46px] leading-none'}`}>{formatMoney(t.total, t.currency)}</span>
            <span className="text-[15px] font-medium text-sub">{t.currency}</span>
            {t.liabilities < 0n && <span className="text-xs text-faint">（含负债 {formatMoney(t.liabilities, t.currency)}）</span>}
          </div>
        ))}
      </div>
      {multi && converted && (
        <div className="mt-4 border-t border-sep pt-3 text-sm">
          {converted.ok ? (
            <>
              <p className="text-sub">
                折合 <b className="tabular text-[17px] text-ink">{formatMoney(converted.total, converted.base)}</b> {converted.base}
              </p>
              <ul className="mt-1.5 space-y-0.5 text-xs leading-relaxed text-faint">
                {converted.usedRates.map((r) => (
                  <li key={r.id}>
                    {/* rateAt=0 的合成条目（如无自动汇率时的稳定币锚定）没有真实时间，不显示日期，避免出现 1970-01-01（B-4） */}
                    汇率 1 {r.currency} = {r.rate} {r.quote}（{r.rateAt > 0 ? `${formatDateTime(r.rateAt)}，` : ''}{r.source}）
                  </li>
                ))}
              </ul>
              {converted.missing && converted.missing.length > 0 && (
                <p className="mt-1.5 text-xs leading-relaxed text-faint">未计入：{converted.missing.join('、')}（无可用汇率，未计入折算总额）</p>
              )}
            </>
          ) : (
            <p className="leading-relaxed text-sub">
              未折算总额：缺少 {converted.missing.join('、')} → {converted.base} 的汇率。可在「数据 → 汇率」中手动填写汇率和换算时间。
            </p>
          )}
        </div>
      )}
    </div>
  );
}

/** 分类占比：一条细占比条 + 分隔线列表，不堆卡片 */
export function CategoryBars({ cats, data, currency }: { cats: CategoryTotal[]; data: AppData; currency: string }) {
  const positive = cats.filter((c) => c.assets > 0n);
  if (!positive.length) return null;
  return (
    <div>
      <div className="flex h-2 w-full overflow-hidden rounded-full bg-surface2">
        {positive.map((c) => (
          <div key={c.categoryId} style={{ width: `${c.share}%`, background: data.catColor(c.categoryId) }} />
        ))}
      </div>
      <ul className="rows-inset mt-1 [--rows-inset:20px]">
        {cats.map((c) => (
          <li key={c.categoryId} className="flex min-h-11 min-w-0 items-center gap-2.5 py-2 text-sm">
            <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: data.catColor(c.categoryId) }} />
            <span className="min-w-0 flex-1 truncate">
              {data.catName(c.categoryId)} <span className="text-xs text-faint">{c.accountCount} 个账户</span>
            </span>
            <span className="tabular shrink-0 whitespace-nowrap text-right font-medium">
              {formatMoney(c.total, currency)} <span className="text-xs font-normal text-faint">{currency}</span>
            </span>
            <span className="tabular w-12 shrink-0 text-right text-sub">{c.share}%</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
