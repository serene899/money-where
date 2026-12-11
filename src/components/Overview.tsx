import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import type { Account, FundHolding } from '../db';
import { BACKUP_REMINDER_SNOOZE_KEY, LAST_BACKUP_AT_KEY, shouldShowBackupReminder } from '../lib/backup';
import { clusterExchangeAccounts, COLLAPSED_PLATFORMS_KEY, convertTotalsPartial, currentHoldings, displayAccountName, groupExchangeAccountsByPlatform, parseCollapsedPlatforms, platformClusterTotal, stripPlatformPrefix, totalsByCurrency } from '../lib/calc';
import { categoryIcon } from '../lib/categoryIcon';
import { formatAmountRounded, formatMoney, percent, toScaled } from '../lib/decimal';
import { currentMonthKey, monthLabel, parseSalaryPlan, planSummary, salaryPlanKey, SALARY_PLAN_CURRENCY, itemCurrency } from '../lib/salaryPlan';
import { displayCurrencyOptions, effectiveFxRatesDetailed, fxRatesUpdatedAt, isAnchorRate } from '../lib/fx';
import { getLastQuotes, holdingTodayProfit, overviewHoldingRows, summarizeTodayProfit } from '../lib/funds';
import { setSetting } from '../lib/repo';
import { dayKey, relativeTime } from '../lib/time';
import type { AppData } from '../useData';
import { Btn, Card, EmptyState, Sheet } from '../ui';
import { AccountDetailSheet, AccountFormSheet } from './AccountForms';
import SalaryPlanPage from './SalaryPlan';
import { CategoryBars, TotalsView } from './Totals';

/** 盈亏色（v0.13.11，顺确认）：赚/涨 = 绿（--income）、亏/跌 = 饱和大红（--loss）；取整到分后为零 → 中性色 */
function profitCls(amount: string): string {
  if (formatAmountRounded(amount) === '0.00') return 'text-faint';
  if (amount.startsWith('-')) return 'text-loss';
  return 'text-income';
}
function signedProfit(amount: string): string {
  const r = formatAmountRounded(amount);
  if (r === '0.00') return '0.00';
  return amount.startsWith('-') ? r : `+${r}`;
}
/** 带 ¥ 的收益显示：取整后为零时只显示 ¥0.00，不带正负号 */
function signedYuan(amount: string): string {
  const r = formatAmountRounded(amount);
  if (r === '0.00') return '¥0.00';
  return amount.startsWith('-') ? `-¥${r.slice(1)}` : `+¥${r}`;
}

export default function Overview({ data, onGoBackup }: { data: AppData; onGoBackup?: () => void }) {
  const [adding, setAdding] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const [planOpen, setPlanOpen] = useState(false);
  // 账户行长按操作菜单（v0.13.1）：长按账户行弹底部操作单（编辑/删除/取消）。
  // 手势与分类 chip、向导清单的长按是同一套（AccountForms 的 startPress/cancelPress）：
  // pointerdown 起 500ms 计时，滑动/移开/抬手取消，触发后置 longPressed 吞掉紧随其后的 click（不会误开详情）。
  const [menuAccount, setMenuAccount] = useState<Account | null>(null);
  /** 菜单里点「删除账户」时为 true：详情 Sheet 以删除确认态打开（initialMode='delete'） */
  const [openDelete, setOpenDelete] = useState(false);
  const rowPressTimer = useRef<number | null>(null);
  const rowLongPressed = useRef(false);
  function startRowPress(a: Account) {
    rowLongPressed.current = false;
    cancelRowPress();
    rowPressTimer.current = window.setTimeout(() => {
      rowLongPressed.current = true;
      setMenuAccount(a);
    }, 500);
  }
  function cancelRowPress() {
    if (rowPressTimer.current !== null) {
      window.clearTimeout(rowPressTimer.current);
      rowPressTimer.current = null;
    }
  }
  // 本月工资分配计划（v0.12.0）：计划存 settings，data.settings 响应式带出，卡片只读汇总、点击进计划页
  const planMonth = currentMonthKey();
  const currentPlan = useMemo(() => {
    const p = parseSalaryPlan(data.settings.find((s) => s.key === salaryPlanKey(planMonth))?.value);
    return p && p.month === planMonth ? p : null;
  }, [data.settings, planMonth]);
  const active = data.accounts.filter((a) => a.archivedAt === null);
  const totals = useMemo(() => totalsByCurrency(currentHoldings(data.accounts)), [data.accounts]);
  // 统一总资产（v0.8.0）：hero 与资产分布卡共用同一个「显示币种」（settings 持久化）。
  // 可折算的币种全部折成一个数：手动汇率优先、其余用自动汇率；无汇率的币种（如加密计价）排除并点名。
  const display = data.displayCurrency;
  const eff = useMemo(
    () => effectiveFxRatesDetailed(data.fxRates, data.fxAuto, display, totals.map((t) => t.currency)),
    [data.fxRates, data.fxAuto, display, totals],
  );
  const effRates = eff.rates;
  const planCnyRates = useMemo(() => {
    const needed = currentPlan ? currentPlan.items.map(itemCurrency) : [];
    return effectiveFxRatesDetailed(data.fxRates, data.fxAuto, SALARY_PLAN_CURRENCY, needed).rates;
  }, [currentPlan, data.fxRates, data.fxAuto]);
  const currentPlanSummary = useMemo(() => (currentPlan ? planSummary(currentPlan, planCnyRates) : null), [currentPlan, planCnyRates]);
  const unified = useMemo(() => convertTotalsPartial(totals, display, effRates), [totals, display, effRates]);
  const displayOptions = useMemo(() => displayCurrencyOptions([...totals.map((t) => t.currency), display]), [totals, display]);
  // B-4（v0.9.2）：汇率时间只统计真实汇率（手动/自动）；锚定条目不产生时间，无真实时间时整行不显示（不再出现 1970-01-01）
  const fxUpdatedAt = useMemo(() => fxRatesUpdatedAt(unified.usedRates), [unified]);
  // 本次折算实际用了锚定的稳定币（v0.8.2）：hero 里如实披露「按 1:1 美元折算」
  const anchoredCoins = useMemo(() => unified.usedRates.filter(isAnchorRate).map((r) => r.currency), [unified]);
  const lastUpdate = active.length ? Math.max(...active.map((a) => a.balanceUpdatedAt)) : null;
  // 基金今日收益汇总（仅展示）：有官方口径用官方（已确认），否则用盘中估算；无数据则整行不显示。
  // B-8（v0.9.2）：已归档账户的持仓不计入今日收益。
  const fundSummary = useMemo(() => {
    const archivedIds = new Set(data.accounts.filter((a) => a.archivedAt !== null).map((a) => a.id));
    const live = data.fundHoldings.filter((h) => !archivedIds.has(h.accountId));
    return live.length ? summarizeTodayProfit(live, getLastQuotes(), dayKey(Date.now())) : null;
  }, [data.fundHoldings, data.accounts]);
  // 备份提醒（v0.9.2）：从未备份，或距上次备份 >30 天且其后有新记录；关闭后 7 天内不再出现
  const showBackupReminder = useMemo(() => {
    const lastBackupAt = data.settings.find((s) => s.key === LAST_BACKUP_AT_KEY)?.value;
    const snoozedUntil = data.settings.find((s) => s.key === BACKUP_REMINDER_SNOOZE_KEY)?.value;
    const latestActivityAt = Math.max(0, ...data.balanceRecords.map((r) => r.recordedAt), ...data.accounts.map((a) => a.createdAt));
    return shouldShowBackupReminder({
      hasAccounts: data.accounts.length > 0,
      lastBackupAt: typeof lastBackupAt === 'number' ? lastBackupAt : null,
      snoozedUntil: typeof snoozedUntil === 'number' ? snoozedUntil : null,
      latestActivityAt: latestActivityAt > 0 ? latestActivityAt : null,
    });
  }, [data.settings, data.balanceRecords, data.accounts]);
  const open = data.accounts.find((a) => a.id === openId);
  // 紧凑条交叉淡入（v0.9.3，方案甲——替代 v0.9.0 的粘性折叠形变与 v0.9.1 的玻璃补丁）：
  // 展开 hero 回归普通流内元素、随页面滚走；紧凑条是独立的 fixed 层（实色不透明、无 backdrop-filter），
  // 滚动越过阈值带时只改 opacity/visibility 这两个合成器属性淡入淡出，滚动路径零布局变化。
  // 迟滞带（≥150 显示、≤120 隐藏，中点约 140）避免在单点阈值附近反复翻转；状态只在跨带时变化，
  // 不再像旧实现那样逐帧 setState 触发整树重渲染。
  const [compact, setCompact] = useState(false);
  const compactRef = useRef(false);
  useEffect(() => {
    let raf = 0;
    const apply = () => {
      const y = window.scrollY;
      const next = compactRef.current ? y > 120 : y >= 150;
      if (next !== compactRef.current) {
        compactRef.current = next;
        setCompact(next);
      }
    };
    const onScroll = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(apply);
    };
    apply();
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      window.removeEventListener('scroll', onScroll);
      cancelAnimationFrame(raf);
    };
  }, []);
  // 每个账户的基金持仓（总览逐只展开用；无论从详情还是向导添加都走同一份数据）
  const holdingsByAccount = useMemo(() => {
    const m = new Map<string, FundHolding[]>();
    for (const h of data.fundHoldings) m.set(h.accountId, [...(m.get(h.accountId) ?? []), h]);
    return m;
  }, [data.fundHoldings]);
  const today = dayKey(Date.now());
  const quotes = getLastQuotes();

  const groups = useMemo(() => {
    const m = new Map<string, Account[]>();
    for (const a of active) m.set(a.categoryId, [...(m.get(a.categoryId) ?? []), a]);
    return data.categories
      .filter((c) => m.has(c.id))
      .map((c) => {
        const sorted = m.get(c.id)!.sort((x, y) => y.balanceUpdatedAt - x.balanceUpdatedAt);
        // 交易所分组内再按平台聚拢：同平台账户相邻（v0.8.1）；其它分类顺序完全不动
        return { cat: c, accounts: c.id === 'exchange' ? groupExchangeAccountsByPlatform(sorted) : sorted };
      });
  }, [active, data.categories]);

  // 平台簇折叠（v0.11.0）：纯呈现状态，按平台名存 settings、重启保留；不参与任何金额计算
  const collapsedPlatforms = useMemo(
    () => parseCollapsedPlatforms(data.settings.find((s) => s.key === COLLAPSED_PLATFORMS_KEY)?.value),
    [data.settings],
  );
  function togglePlatform(key: string) {
    const next = collapsedPlatforms.includes(key) ? collapsedPlatforms.filter((k) => k !== key) : [...collapsedPlatforms, key];
    void setSetting(COLLAPSED_PLATFORMS_KEY, next);
  }

  // 账户行渲染（普通组与交易所平台分组共用；title 由调用方决定——带平台小标题时去掉重复的平台前缀）
  function renderAccountRow(a: Account, title: string) {
    const aHoldings = holdingsByAccount.get(a.id) ?? [];
    const rows = overviewHoldingRows(a.name, aHoldings);
    const icon = categoryIcon(a.categoryId, data.catName(a.categoryId), data.catColor(a.categoryId));
    return (
      <li key={a.id}>
        <button
          type="button"
          className="press no-callout flex min-h-16 w-full min-w-0 items-center gap-3 py-3 text-left"
          onPointerDown={() => startRowPress(a)}
          onPointerUp={cancelRowPress}
          onPointerLeave={cancelRowPress}
          onPointerMove={cancelRowPress}
          onContextMenu={(e) => e.preventDefault()}
          onClick={() => {
            if (rowLongPressed.current) {
              rowLongPressed.current = false;
              return;
            }
            setOpenDelete(false);
            setOpenId(a.id);
          }}
        >
          {/* 分类彩色图标瓦片（v0.9.0，iOS 设置风格）：内置分类走 CSS 双色，自定义分类用分类色 */}
          <span
            aria-hidden
            className={`flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-[8px] text-[15px] font-semibold text-white ${icon.tileClass ?? ''}`}
            style={icon.bg ? { background: icon.bg } : undefined}
          >
            {icon.glyph}
          </span>
          <div className="min-w-0 flex-1">
            <p className="truncate text-[15px] font-medium">{title}</p>
            <p className="mt-0.5 text-xs text-faint">
              {aHoldings.length > 0 ? `${aHoldings.length} 只基金 · ` : ''}更新于 {relativeTime(a.balanceUpdatedAt)}
            </p>
          </div>
          <div className="shrink-0 text-right">
            <p className={`tabular text-[15px] font-semibold ${a.balance.startsWith('-') ? 'text-expense' : ''}`}>{formatMoney(a.balance, a.currency)}</p>
            <p className="mt-0.5 text-xs text-faint">{a.currency}</p>
          </div>
          <span className="shrink-0 text-faint" aria-hidden>›</span>
        </button>
        {rows && (
          <div className="pl-[42px]">
            <div className="hairline" aria-hidden />
            <ul className="rows-inset pb-1.5">
              {rows.map((h) => {
                const p = holdingTodayProfit(h, quotes.get(h.code), today);
                return (
                  <li key={h.id}>
                    <button type="button" className="press no-callout flex min-h-11 w-full min-w-0 flex-col justify-center py-1.5 text-left" onClick={() => setOpenId(a.id)}>
                      <span className="flex w-full min-w-0 items-baseline gap-3">
                        <span className="min-w-0 flex-1 truncate text-sm">{h.name}</span>
                        <span className="tabular shrink-0 text-sm font-medium">{h.lastValue ? formatAmountRounded(h.lastValue) : '—'}</span>
                      </span>
                      {p && (
                        <span className={`tabular mt-0.5 self-end text-xs ${profitCls(p.amount)}`}>
                          今日 {signedProfit(p.amount)}
                          {p.kind === 'estimate' ? ' 估算' : ''}
                        </span>
                      )}
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>
        )}
      </li>
    );
  }

  return (
    <div className="space-y-6">
      {showBackupReminder && (
        <div className="glass-card flex items-center gap-2 rounded-[22px] px-4 py-3" role="alert">
          <button type="button" className="press min-w-0 flex-1 text-left text-sm leading-relaxed" onClick={onGoBackup}>
            数据只存在这台设备上，建议导出一份完整备份存好。
            <span className="text-accent">去备份 ›</span>
          </button>
          <button
            type="button"
            aria-label="关闭备份提醒"
            className="press flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-full text-lg text-faint"
            onClick={() => void setSetting(BACKUP_REMINDER_SNOOZE_KEY, Date.now() + 7 * 86400_000)}
          >
            ×
          </button>
        </div>
      )}
      {active.length > 0 && (
        <section className="-mx-1 rounded-[22px] px-3 py-2.5">
          <TotalsView
            totals={totals}
            data={data}
            hero={{
              display,
              currencies: displayOptions,
              onDisplayChange: (c) => void setSetting('displayCurrency', c),
              total: unified.total,
              liabilities: unified.liabilities,
              missing: unified.missing,
              updatedAt: fxUpdatedAt,
              anchored: anchoredCoins,
            }}
          />
          {/* 账户数/最近更新、汇率提示与基金今日收益：hero 次级信息，常显不删（v0.9.3 起不再随滚动收起） */}
          <div>
            {lastUpdate && <p className="mt-2.5 text-xs text-faint">{active.length} 个账户 · 最近更新 {relativeTime(lastUpdate)}</p>}
            {/* R-4（v0.9.2）：手填汇率确实无法应用时明确点名，不静默回退 */}
            {eff.notices.map((n) => (
              <p key={n.currency} className="mt-1 text-xs leading-relaxed text-sub">
                汇率提示：{n.message}
              </p>
            ))}
            {fundSummary && (
              <p className="mt-1 text-xs text-faint">
                {fundSummary.kind === 'mixed' ? (
                  // 官方与估算并存：分开报、各自标注，绝不把估算吞掉还标「已确认」（v0.8.1，Bug-4）
                  <>
                    基金今日{' '}
                    <span className={`tabular font-semibold ${profitCls(fundSummary.officialAmount!)}`}>{signedYuan(fundSummary.officialAmount!)}</span>
                    （已确认） · 估算{' '}
                    <span className={`tabular font-semibold ${profitCls(fundSummary.estimateAmount!)}`}>{signedYuan(fundSummary.estimateAmount!)}</span>
                  </>
                ) : (
                  <>
                    基金今日{' '}
                    <span className={`tabular font-semibold ${profitCls(fundSummary.amount)}`}>{signedYuan(fundSummary.amount)}</span>
                    （{fundSummary.kind === 'official' ? '已确认' : '估算'}）
                  </>
                )}
              </p>
            )}
          </div>
        </section>
      )}

      {/* 紧凑条（v0.9.3）：独立 fixed 层。内容 = 旧折叠终态（总资产标签 + 币种切换 + 28px 金额 + 币种 + 负债注记），
          底色实色不透明、无 backdrop-filter，任意滚动中间帧都不可能透出下方内容；显隐只由 compact 状态驱动。
          v0.13.4：标题栏删除后紧凑条上移至安全区下方 8px；显隐过渡优雅化——显示时 opacity + translateY(-8px→0)
          以 easeOutQuint 0.32s 轻轻落定，隐藏时 opacity + translateY(0→-8px) 0.22s 稍快收尾（隐藏静止位与
          显示起点同为 -8px，保证两态单属性对称过渡）、visibility 延迟到淡出结束才切换（不挡点按的
          pointerEvents 口径不变）。transform/opacity 只在状态切换时跑一次过渡，绝不逐帧随滚动改样式
          （v0.9.3 防闪烁定版结论）；系统减动效时 .compact-bar 的 transition 被媒体查询清零（index.css）。 */}
      {active.length > 0 && (
        <div
          data-compact-bar
          aria-hidden={!compact}
          className="compact-bar fixed inset-x-0 z-10"
          style={{
            top: 'calc(env(safe-area-inset-top) + 8px)',
            opacity: compact ? 1 : 0,
            visibility: compact ? 'visible' : 'hidden',
            pointerEvents: compact ? 'auto' : 'none',
            transform: compact ? 'translateY(0px)' : 'translateY(-8px)',
            transition: compact
              ? 'opacity 0.32s cubic-bezier(0.22, 1, 0.36, 1), transform 0.32s cubic-bezier(0.22, 1, 0.36, 1)'
              : 'opacity 0.22s cubic-bezier(0.5, 0, 0.75, 0), transform 0.22s cubic-bezier(0.5, 0, 0.75, 0), visibility 0s linear 0.22s',
          }}
        >
          <div className="mx-auto max-w-lg px-4">
            <section className="hero-solid -mx-1 rounded-[22px] px-3 py-2.5">
              <div className="flex items-center justify-between gap-3">
                <p className="text-[13px] font-medium text-sub">总资产</p>
                <select
                  aria-label="显示币种"
                  tabIndex={compact ? 0 : -1}
                  className="min-h-11 rounded-lg border border-sep bg-surface px-2 text-sm text-ink"
                  value={display}
                  onChange={(e) => void setSetting('displayCurrency', e.target.value)}
                >
                  {displayOptions.map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
              </div>
              <div className="mt-1.5 flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
                <span className="font-display tabular text-[28px] font-bold leading-none">{formatMoney(unified.total, display)}</span>
                <span className="text-[15px] font-medium text-sub">{display}</span>
                {unified.liabilities < 0n && <span className="text-xs text-faint">（含负债 {formatMoney(unified.liabilities, display)}）</span>}
              </div>
            </section>
          </div>
        </div>
      )}

      {/* 本月工资分配卡片（v0.12.0）：有计划显示工资/已分配/未分配，无计划给引导；点击进计划页（全屏覆盖层） */}
      <section className="glass-card overflow-hidden rounded-[22px]">
        <button type="button" data-salary-plan-card className="press block w-full p-4 text-left" onClick={() => setPlanOpen(true)}>
          <span className="flex items-center justify-between">
            <span className="text-[15px] font-semibold">本月工资分配</span>
            <span className="text-faint" aria-hidden>›</span>
          </span>
          {currentPlan && currentPlanSummary ? (
            <span className="tabular mt-1.5 block text-[13px] leading-relaxed text-sub">
              {monthLabel(planMonth)}工资 {formatMoney(currentPlan.salary, 'CNY')} CNY · 已分配 {formatMoney(currentPlanSummary.plannedTotal, 'CNY')}（{percent(toScaled(currentPlanSummary.plannedTotal), toScaled(currentPlan.salary))}%）
              <span className={`mt-0.5 block ${currentPlanSummary.overAllocated ? 'font-medium text-danger' : ''}`}>
                未分配 {formatMoney(currentPlanSummary.unallocated, 'CNY')} CNY{currentPlanSummary.overAllocated ? ' · 已超额分配' : ''}
              </span>
            </span>
          ) : (
            <span className="mt-1.5 block text-[13px] leading-relaxed text-faint">这个月的工资还没安排，点这里做一份分配计划。</span>
          )}
        </button>
      </section>

      {active.length === 0 ? (
        <EmptyState
          icon="👛"
          title="还没有账户"
          action={
            <Btn className="mt-5 w-full" onClick={() => setAdding(true)}>
              添加第一个账户
            </Btn>
          }
        >
          <p>把现金、银行卡、微信、支付宝、基金、股票等的余额手动记下来，就能看到总资产和每笔钱在哪。</p>
          <p className="mt-2 text-xs text-faint">数据只保存在这台设备，刷新页面后还在。不连接任何银行或支付账户。</p>
        </EmptyState>
      ) : (
        <>
          <Card>
            <div className="mb-3 flex items-center justify-between">
              <h2 className="text-[15px] font-semibold">资产分布</h2>
              <select
                aria-label="资产分布币种"
                className="min-h-11 rounded-lg border border-sep bg-surface px-2 text-sm text-ink"
                value={display}
                onChange={(e) => void setSetting('displayCurrency', e.target.value)}
              >
                {displayOptions.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </div>
            <CategoryBars cats={unified.byCategory} data={data} currency={display} />
          </Card>

          <div className="space-y-5">
            {groups.map(({ cat, accounts }) => (
              <section key={cat.id}>
                <h3 className="flex items-center gap-2 px-1 pb-1.5 text-[13px] font-medium text-sub">
                  <span className="h-2 w-2 rounded-full" style={{ background: data.catColor(cat.id) }} />
                  {cat.name}
                </h3>
                <ul className="glass-card rows-inset rounded-[22px] px-4 [--rows-inset:42px]">
                  {(() => {
                    // 交易所组（v0.8.3）：按平台聚类——需要区分时插入平台小标题行，行标题去掉重复的「平台 · 」前缀
                    // v0.11.0：小标题醒目化（首字母瓦片 + 15px semibold 主色 + 账户数 + 该平台合计）且整行可点折叠/展开；
                    // 合计走 platformClusterTotal（总览同款折算管线与同一汇率集），折叠时仍显示——一行看清这个所一共多少钱。
                    // v0.11.1：平台名改主题青（text-accent，与账户名的墨色拉开）+ 标题行加 --platform-band 极淡青底带，簇在视觉上成段；合计/账户数颜色不动。
                    const ex = cat.id === 'exchange' ? clusterExchangeAccounts(accounts) : null;
                    if (ex && ex.showHeaders) {
                      return ex.clusters.map((c) => {
                        const label = c.key === '' ? '未标注平台' : c.key;
                        const collapsed = collapsedPlatforms.includes(c.key);
                        const ct = platformClusterTotal(c.accounts, display, effRates);
                        return (
                          <Fragment key={c.key || 'none'}>
                            <li data-platform-header={label} className="pt-3">
                              <div
                                role="button"
                                tabIndex={0}
                                aria-expanded={!collapsed}
                                aria-label={`${label}：${collapsed ? '展开' : '折叠'}该平台账户`}
                                className="press flex w-full cursor-pointer select-none items-center gap-2.5 rounded-[10px] px-2.5 py-1.5"
                                style={{ background: 'var(--platform-band)' }}
                                onClick={() => togglePlatform(c.key)}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter' || e.key === ' ') {
                                    e.preventDefault();
                                    togglePlatform(c.key);
                                  }
                                }}
                              >
                                <span aria-hidden className="tile-exchange flex h-7 w-7 shrink-0 items-center justify-center rounded-[8px] text-[14px] font-semibold text-white">
                                  {label.charAt(0)}
                                </span>
                                <span className="min-w-0 truncate text-[15px] font-semibold text-accent">{label}</span>
                                <span className="shrink-0 text-xs text-faint">{c.accounts.length} 个账户</span>
                                <span className="ml-auto flex shrink-0 items-baseline gap-1.5">
                                  <span className="tabular text-[15px] font-semibold">{formatMoney(ct.total, display)}</span>
                                  <span className="text-xs text-faint">{display}</span>
                                  <span
                                    aria-hidden
                                    className="inline-block self-center text-[13px] leading-none text-faint transition-transform duration-200"
                                    style={{ transform: collapsed ? 'rotate(0deg)' : 'rotate(90deg)' }}
                                  >
                                    ›
                                  </span>
                                </span>
                              </div>
                              {ct.missing.length > 0 && <p className="pb-0.5 pl-[48px] pt-1 text-[11px] leading-tight text-faint">含未折算币种（{ct.missing.join('、')}）</p>}
                            </li>
                            {!collapsed && c.accounts.map((a) => renderAccountRow(a, stripPlatformPrefix(displayAccountName(a), c.key)))}
                          </Fragment>
                        );
                      });
                    }
                    return accounts.map((a) => renderAccountRow(a, displayAccountName(a)));
                  })()}
                </ul>
              </section>
            ))}
          </div>
        </>
      )}

      {active.length > 0 && (
        <button onClick={() => setAdding(true)} className="fab-glass press fixed bottom-[calc(env(safe-area-inset-bottom)+94px)] right-5 z-20 flex h-14 w-14 items-center justify-center rounded-full text-3xl text-white" aria-label="添加账户">
          +
        </button>
      )}
      {adding && <AccountFormSheet open data={data} onClose={() => setAdding(false)} />}
      {planOpen && <SalaryPlanPage data={data} onClose={() => setPlanOpen(false)} />}
      {/* 长按操作菜单（v0.13.1）：复用 Sheet 弹层；编辑 = 与点按行相同（开详情），删除 = 以删除确认态开详情（同一确认面板） */}
      {menuAccount && (
        <Sheet open title={displayAccountName(menuAccount)} onClose={() => setMenuAccount(null)}>
          <div data-row-menu className="space-y-2 pb-2">
            <Btn
              kind="light"
              className="w-full"
              data-row-menu-edit
              onClick={() => {
                const id = menuAccount.id;
                setMenuAccount(null);
                setOpenDelete(false);
                setOpenId(id);
              }}
            >
              编辑账户
            </Btn>
            <Btn
              kind="light"
              className="w-full text-danger"
              data-row-menu-delete
              onClick={() => {
                const id = menuAccount.id;
                setMenuAccount(null);
                setOpenDelete(true);
                setOpenId(id);
              }}
            >
              删除账户
            </Btn>
            <Btn kind="ghost" className="w-full" onClick={() => setMenuAccount(null)}>
              取消
            </Btn>
          </div>
        </Sheet>
      )}
      {open && (
        <AccountDetailSheet
          key={open.id}
          account={open}
          data={data}
          initialMode={openDelete ? 'delete' : 'view'}
          onClose={() => {
            setOpenId(null);
            setOpenDelete(false);
          }}
        />
      )}
    </div>
  );
}
