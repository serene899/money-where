import { useMemo, useRef, useState, type FormEvent } from 'react';
import { db, type Account, type FundChannel, type FundHolding } from '../db';
import { compareDecimal, formatAmount, formatAmountRounded, normalizeDecimal } from '../lib/decimal';
import {
  addOrMergeHolding,
  applyPositionChange,
  deleteFundHolding,
  fundValue,
  getLastQuotes,
  healDuplicateAfterEdit,
  holdingGain,
  holdingTodayProfit,
  isMoneyFund,
  planOf,
  planSummaryText,
  resolveQuantityPatch,
  sharesFromAmount,
  summarizeHoldingGain,
  summarizeTodayProfit,
  syncFundHoldings,
  updateFundHolding,
} from '../lib/funds';
import { dayKey, formatDateTime, relativeTime } from '../lib/time';
import type { AppData } from '../useData';
import { Btn, ErrorText, errMsg, Field, inputCls, Sheet, toast } from '../ui';
import { ChannelPicker, FundEntryForm, type FundEntryApi } from './FundEntryForm';

/** 盈亏色（v0.13.11，顺确认）：赚/涨 = 绿（--income）、亏/跌 = 饱和大红（--loss）；取整到分后为零 → 中性色 */
function profitCls(amount: string): string {
  if (formatAmountRounded(amount) === '0.00') return 'text-faint';
  if (amount.startsWith('-')) return 'text-loss';
  return 'text-income';
}
function signed(amount: string): string {
  // 收益是派生统计，展示时四舍五入到分；取整后为零只显示 0.00，不带正负号
  const r = formatAmountRounded(amount);
  if (r === '0.00') return '0.00';
  return amount.startsWith('-') ? r : `+${r}`;
}
/** 百分比展示：四舍五入到 2 位、带符号，如 +3.25%（走 decimal 舍入，不用浮点） */
function signedPct(pct: string): string {
  if (pct === '0') return '0.00%';
  return pct.startsWith('-') ? `${formatAmountRounded(pct)}%` : `+${formatAmountRounded(pct)}%`;
}

function AddFundSheet({ account, siblings, onClose }: { account: Account; siblings: FundHolding[]; onClose: () => void }) {
  const entryRef = useRef<FundEntryApi | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [channelOk, setChannelOk] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setErr(null);
    const api = entryRef.current;
    if (!api) return;
    const v = api.value;
    const code = v.code.trim();
    if (!/^\d{6}$/.test(code)) return setErr('基金代码应为 6 位数字');
    if (!v.channel) return setErr('请先选择购买渠道：在哪个平台买的就选哪个');
    const channel = v.channel;
    setBusy(true);
    try {
      let quote = v.quote;
      let status = v.lookup;
      if (!quote && status !== 'failed') {
        const r = await api.runLookup(code);
        quote = r.quote;
        status = r.status;
      }
      if (status === 'money') return setErr('货币基金的收益算法不同，暂不支持自动同步，可以先在总览手动记账');
      if (status === 'notfound') return setErr('没查到这只基金，请检查代码');
      if (quote) {
        // 同基金同渠道已有持仓 → 自动合并（分批买入是一笔持仓），不重复建
        const r = await addOrMergeHolding(account.id, { code, amount: v.amount, profit: v.profit, costAmount: v.cost, boughtAt: v.boughtAt, channel }, db, Date.now(), quote);
        toast(r.merged ? '已合并到已有持仓（同基金同渠道不重复建）' : '已添加，净值已同步');
      } else {
        // 断网兜底：按份额离线保存，下次联网同步时补全净值
        const r = await addOrMergeHolding(account.id, { code, shares: v.shares, costAmount: v.cost, boughtAt: v.boughtAt, channel }, db, Date.now());
        toast(r.merged ? '已合并到已有持仓（同基金同渠道不重复建）' : '已保存，下次联网打开时自动补全净值');
      }
      onClose();
    } catch (e2) {
      setErr(errMsg(e2));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Sheet open title="添加基金" onClose={onClose}>
      <form onSubmit={submit}>
        <FundEntryForm
          apiRef={entryRef}
          onValueChange={(v) => setChannelOk(v.channel !== null)}
          channelsForCode={(code) => [...new Set(siblings.filter((h) => h.code === code).map((h) => h.channel))]}
        />
        <p className="mb-3 text-xs leading-relaxed text-faint">添加后打开 App 会自动按每日官方净值更新这个账户的余额；只把基金代码发给天天基金查价格，份额和金额只存本机。</p>
        <ErrorText msg={err} />
        <Btn className="w-full" disabled={busy || !channelOk}>
          {busy ? '正在查询…' : '添加持仓'}
        </Btn>
      </form>
    </Sheet>
  );
}

const WEEKDAY_LABELS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
type PlanCycle = '' | 'weekday' | 'weekly' | 'monthly';

function EditFundSheet({ holding, onClose }: { holding: FundHolding; onClose: () => void }) {
  // 当前金额 ⇄ 持有份额联动（v0.7.3 C）：用户对份额没概念、金额是必备项。
  // 有净值时改哪个另一个按净值实时换算，以「最后编辑的字段」为保存源（防互相覆盖打架）；
  // 无净值时份额框禁用，金额照样能改、直接落为市值（份额保持原值）。
  const qtyNav = holding.lastNav;
  const [qtyAmount, setQtyAmount] = useState(holding.lastValue);
  const [qtyShares, setQtyShares] = useState(holding.shares);
  const [qtyEdited, setQtyEdited] = useState<'amount' | 'shares' | null>(null);

  function onQtyAmount(v: string) {
    setQtyAmount(v);
    setQtyEdited('amount');
    const n = normalizeDecimal(v.trim());
    if (qtyNav && n !== null && compareDecimal(n, '0') > 0) {
      try {
        setQtyShares(sharesFromAmount(n, qtyNav));
      } catch {
        /* 折算失败保持原份额，保存时统一报错 */
      }
    }
  }
  function onQtyShares(v: string) {
    setQtyShares(v);
    setQtyEdited('shares');
    const n = normalizeDecimal(v.trim());
    if (qtyNav && n !== null && compareDecimal(n, '0') > 0) {
      try {
        setQtyAmount(fundValue(n, qtyNav));
      } catch {
        /* 同上 */
      }
    }
  }

  const [cost, setCost] = useState(holding.costAmount);
  const [boughtAt, setBoughtAt] = useState(holding.boughtAt);
  const [channel, setChannel] = useState<FundChannel>(holding.channel);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  // 定投计划
  const curPlan = planOf(holding);
  const [pCycle, setPCycle] = useState<PlanCycle>(curPlan.cycle);
  const [pDay, setPDay] = useState(curPlan.day || 1);
  const [pAmount, setPAmount] = useState(curPlan.amount);
  const [confirmingPlanDel, setConfirmingPlanDel] = useState(false);
  // 加仓 / 减仓
  const [posMode, setPosMode] = useState<'add' | 'reduce' | null>(null);
  const [posAmount, setPosAmount] = useState('');
  const [posErr, setPosErr] = useState<string | null>(null);
  const [posBusy, setPosBusy] = useState(false);

  const gain = holdingGain(holding);
  const planText = planSummaryText(holding);
  const posNav = getLastQuotes().get(holding.code)?.nav || holding.lastNav;
  let posDelta: string | null = null;
  if (posNav && posAmount.trim() !== '' && normalizeDecimal(posAmount.trim()) !== null) {
    try {
      posDelta = sharesFromAmount(posAmount.trim(), posNav);
    } catch {
      posDelta = null;
    }
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    setErr(null);
    // 数量区校验：以金额为源时金额必须合法且 > 0（份额交给 updateFundHolding 再验）
    if (qtyEdited === 'amount') {
      const n = normalizeDecimal(qtyAmount.trim());
      if (n === null || compareDecimal(n, '0') <= 0) return setErr('当前金额需大于 0');
    }
    setBusy(true);
    try {
      const qty = resolveQuantityPatch(holding, { amount: qtyAmount.trim(), shares: qtyShares.trim(), lastEdited: qtyEdited });
      await updateFundHolding(holding.id, { ...qty, costAmount: cost, boughtAt, channel, plan: { cycle: pCycle, day: pDay, amount: pAmount } });
      // 存量自愈（v0.8.0）：改渠道后与同账户另一笔同基金同渠道持仓撞键 → 保存后自动合并成一笔
      const heal = await healDuplicateAfterEdit(holding.id);
      toast(heal.merged ? '已与同基金同渠道持仓合并' : '已保存');
      onClose();
    } catch (e2) {
      setErr(errMsg(e2));
    } finally {
      setBusy(false);
    }
  }

  async function doPositionChange() {
    if (!posMode) return;
    setPosErr(null);
    setPosBusy(true);
    try {
      const r = await applyPositionChange(holding.id, { amount: posAmount, direction: posMode, note: posMode === 'add' ? '加仓' : '减仓' });
      toast(r.cleared ? '已清仓；不需要这条持仓时可直接删除' : posMode === 'add' ? '已加仓' : '已减仓');
      onClose();
    } catch (e2) {
      setPosErr(errMsg(e2));
    } finally {
      setPosBusy(false);
    }
  }

  return (
    <Sheet open title={holding.name} onClose={onClose}>
      <form onSubmit={submit}>
        <p className="mb-1 text-sm text-sub">
          代码 {holding.code} · 所属账户在添加时确定，不可更改
          {holding.lastNav && (
            <>
              {' '}· 净值 {holding.lastNav}（{holding.lastNavDate.slice(5)}）
            </>
          )}
        </p>
        {gain && (
          <p className="tabular mb-1 text-sm">
            持有收益 <span className={`font-semibold ${profitCls(gain.amount)}`}>{signed(gain.amount)}{gain.pct !== null ? `（${signedPct(gain.pct)}）` : ''}</span>
          </p>
        )}
        {planText && <p className="mb-1 text-sm text-sub">{planText} · 到期自动记账</p>}
        <div className="mb-3" />
        <Field label="当前金额（元）" hint={qtyNav ? `按净值 ${qtyNav} 换算，改金额份额自动跟着变` : '暂无净值：金额先按你填的记，同步到净值后按份额校准'}>
          <input className={`${inputCls} tabular`} inputMode="decimal" value={qtyAmount} onChange={(e) => onQtyAmount(e.target.value)} placeholder="如 5000" />
        </Field>
        <Field label="持有份额" hint={qtyNav ? `按净值 ${qtyNav} 换算，改份额金额自动跟着变` : '暂无净值，同步一次后可按份额改'}>
          <input className={`${inputCls} tabular`} inputMode="decimal" value={qtyShares} onChange={(e) => onQtyShares(e.target.value)} placeholder="如 1000" disabled={!qtyNav} required={!!qtyNav} />
        </Field>
        <Field label="购买渠道">
          <ChannelPicker value={channel} onChange={setChannel} />
        </Field>
        <Field label="成本金额（可选）" hint="支付宝不显示可留空；理财通能看到就填，持有收益按它算">
          <input className={`${inputCls} tabular`} inputMode="decimal" value={cost} onChange={(e) => setCost(e.target.value)} placeholder="可选" />
        </Field>
        <Field label="买入日期（可选）" hint="仅作记录，暂不参与收益计算">
          <input type="date" className={inputCls} value={boughtAt} onChange={(e) => setBoughtAt(e.target.value)} />
        </Field>

        <div className="mb-4 rounded-2xl border border-sep p-3.5">
          <p className="mb-2 text-[13px] font-medium text-sub">定投计划（到期自动记账，不用确认）</p>
          <div className="mb-3 flex flex-wrap gap-2">
            {([
              ['', '不开启'],
              ['weekday', '每个工作日'],
              ['weekly', '每周'],
              ['monthly', '每月'],
            ] as [PlanCycle, string][]).map(([c, label]) => (
              <button type="button" key={label} onClick={() => setPCycle(c)} className={`press min-h-11 rounded-full px-3.5 text-sm ${pCycle === c ? 'btn-primary text-white' : 'glass-chip text-ink'}`}>
                {label}
              </button>
            ))}
          </div>
          {pCycle === 'weekly' && (
            <div className="mb-3 flex flex-wrap gap-1.5">
              {WEEKDAY_LABELS.map((label, i) => (
                <button type="button" key={label} onClick={() => setPDay(i + 1)} className={`press min-h-11 rounded-full px-3 text-sm ${pDay === i + 1 ? 'btn-primary text-white' : 'glass-chip text-ink'}`}>
                  {label}
                </button>
              ))}
            </div>
          )}
          {pCycle === 'monthly' && (
            <label className="mb-3 flex items-center gap-2 text-sm text-sub">
              每月
              <select className={`${inputCls} tabular w-24`} value={pDay} onChange={(e) => setPDay(Number(e.target.value))}>
                {Array.from({ length: 28 }, (_, i) => i + 1).map((d) => (
                  <option key={d} value={d}>
                    {d} 日
                  </option>
                ))}
              </select>
            </label>
          )}
          {pCycle !== '' && (
            <Field label="每期金额（元）">
              <input className={`${inputCls} tabular`} inputMode="decimal" value={pAmount} onChange={(e) => setPAmount(e.target.value)} placeholder="如 100" />
            </Field>
          )}
          <p className="text-xs leading-relaxed text-faint">
            定投按你设的计划自动记账，规则说清：①到期后不会立刻记——在你下次打开 App 同步净值时才补记（本地应用没有后台进程，关着 App 时不会自己跑）；②补记的份额按补记当时的最新净值折算，不是每个定投日当天的净值，所以份额与平台逐日确认的实际份额会有差异（每期金额一致）；③自动记账默认平台已按计划扣款成功——若某期平台扣款失败、暂停申购或你已在平台停掉计划，请及时在这里关掉计划，或对多记的那期减仓修正，避免账和实际对不上。
          </p>
        </div>

        <ErrorText msg={err} />
        <Btn className="w-full" disabled={busy}>
          保存
        </Btn>
      </form>

      <div className="mt-4 rounded-2xl border border-sep p-3.5">
        <p className="mb-2 text-[13px] font-medium text-sub">按金额加仓 / 减仓</p>
        <div className="flex gap-2">
          <Btn kind="light" className="flex-1" onClick={() => { setPosMode(posMode === 'add' ? null : 'add'); setPosErr(null); }}>
            加仓
          </Btn>
          <Btn kind="light" className="flex-1" onClick={() => { setPosMode(posMode === 'reduce' ? null : 'reduce'); setPosErr(null); }}>
            减仓
          </Btn>
        </div>
        {posMode && (
          <div className="mt-3">
            <Field label={posMode === 'add' ? '加仓金额（元）' : '减仓金额（元）'} hint={posDelta && posNav ? `按净值 ${posNav} 折算 ≈ ${formatAmount(posDelta)} 份` : posNav ? '' : '尚无净值，请先同步一次净值'}>
              <input className={`${inputCls} tabular`} inputMode="decimal" value={posAmount} onChange={(e) => setPosAmount(e.target.value)} placeholder="如 100" />
            </Field>
            <ErrorText msg={posErr} />
            <Btn className="w-full" disabled={posBusy || !posAmount.trim()} onClick={doPositionChange}>
              {posBusy ? '记账中…' : posMode === 'add' ? '确认加仓' : '确认减仓'}
            </Btn>
          </div>
        )}
      </div>

      {curPlan.cycle !== '' &&
        (confirmingPlanDel ? (
          <div className="mt-4 rounded-xl border border-sep bg-dangersoft p-3">
            <p className="font-medium text-danger">删除这个定投计划？</p>
            <p className="mt-1 text-sm text-danger">只删计划本身；已经自动记上的份额和历史记录不会回滚。</p>
            <div className="mt-3 flex gap-2">
              <Btn kind="light" className="flex-1" onClick={() => setConfirmingPlanDel(false)}>
                取消
              </Btn>
              <Btn
                kind="danger"
                className="flex-1"
                onClick={async () => {
                  await updateFundHolding(holding.id, { plan: { cycle: '', day: 0, amount: '' } });
                  toast('定投计划已删除');
                  onClose();
                }}
              >
                确认删除计划
              </Btn>
            </div>
          </div>
        ) : (
          <Btn kind="light" className="mt-3 w-full text-danger" onClick={() => setConfirmingPlanDel(true)}>
            删除定投计划
          </Btn>
        ))}

      {confirming ? (
        <div className="mt-4 rounded-xl border border-sep bg-dangersoft p-3">
          <p className="font-medium text-danger">确认删除这只持仓？</p>
          <p className="mt-1 text-sm text-danger">删除后该账户余额会按剩余持仓重新计算；已落账的余额历史不会被改动。</p>
          <div className="mt-3 flex gap-2">
            <Btn kind="light" className="flex-1" onClick={() => setConfirming(false)}>
              取消
            </Btn>
            <Btn
              kind="danger"
              className="flex-1"
              onClick={async () => {
                await deleteFundHolding(holding.id);
                toast('已删除持仓');
                onClose();
              }}
            >
              确认删除
            </Btn>
          </div>
        </div>
      ) : (
        <Btn kind="light" className="mt-3 w-full text-danger" onClick={() => setConfirming(true)}>
          删除持仓
        </Btn>
      )}
    </Sheet>
  );
}

/**
 * 账户详情里的「基金持仓」区块：
 * - 持仓入口只属于基金分类账户：非基金分类且无持仓的账户不渲染本区块（连入口都没有）；
 * - 已有持仓的账户（任何分类）照常显示完整区块，保证存量数据可达；
 * - 同步按钮触发全局净值同步；估算收益只展示、永不落账。
 */
export default function FundHoldingsSection({ data, account }: { data: AppData; account: Account }) {
  const holdings = useMemo(() => data.fundHoldings.filter((h) => h.accountId === account.id), [data.fundHoldings, account.id]);
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<FundHolding | null>(null);
  const [syncing, setSyncing] = useState(false);

  const isFundAccount = account.categoryId === 'fund';
  if (!isFundAccount && holdings.length === 0) return null;

  const today = dayKey(Date.now());
  const quotes = getLastQuotes();
  const summary = summarizeTodayProfit(holdings, quotes, today);
  const gainSummary = summarizeHoldingGain(holdings);
  const lastSync = holdings.reduce((m, h) => Math.max(m, h.lastSyncedAt), 0);

  async function doSync() {
    setSyncing(true);
    try {
      const r = await syncFundHoldings();
      if (!r.ok) toast('同步失败，请检查网络后重试');
      else if (r.suspects.length) toast(`已同步；${r.suspects.length} 只基金疑似货币基金（${r.suspects.join('、')}），未自动同步，它的金额会计入余额，请点开持仓手动维护金额`);
      else if (r.planApplied) toast(`净值已同步，定投自动记账 ${r.planApplied} 期`);
      else if (r.skipped.length) toast('已同步（货币基金不自动同步，金额按持仓里填的数计入余额）');
      else toast(r.updatedHoldings ? '净值已同步' : '已是最新净值');
    } finally {
      setSyncing(false);
    }
  }

  return (
    <section className="mb-4">
      <div className="mb-2 flex items-center justify-between gap-2">
        <h3 className="font-semibold">基金持仓（{holdings.length}）</h3>
        <button type="button" className="press glass-chip min-h-11 rounded-full px-3 text-xs text-accent disabled:opacity-50" onClick={doSync} disabled={syncing}>
          {syncing ? '同步中…' : '同步净值'}
        </button>
      </div>
      <div className="mb-2 flex flex-wrap items-baseline gap-x-3 gap-y-0.5 text-xs text-faint">
        {summary ? (
          summary.kind === 'mixed' ? (
            // 官方与估算并存：分开报、各自标注（v0.8.1，Bug-4）
            <span>
              今日收益 <span className={`tabular text-sm font-semibold ${profitCls(summary.officialAmount!)}`}>{signed(summary.officialAmount!)}</span>（已确认） · 估算{' '}
              <span className={`tabular text-sm font-semibold ${profitCls(summary.estimateAmount!)}`}>{signed(summary.estimateAmount!)}</span>
            </span>
          ) : (
            <span>
              今日收益（{summary.kind === 'official' ? '已确认' : '估算'}）{' '}
              <span className={`tabular text-sm font-semibold ${profitCls(summary.amount)}`}>{signed(summary.amount)}</span>
            </span>
          )
        ) : (
          <span>今日收益 —</span>
        )}
        {gainSummary && (
          <span>
            持有收益{' '}
            <span className={`tabular text-sm font-semibold ${profitCls(gainSummary.amount)}`}>
              {signed(gainSummary.amount)}
              {gainSummary.pct !== null ? `（${signedPct(gainSummary.pct)}）` : ''}
            </span>
          </span>
        )}
        <span>{lastSync ? `上次同步 ${relativeTime(lastSync)}` : '尚未同步'}</span>
      </div>
      {holdings.length > 0 && (
        <ul className="glass-card rows-inset mb-2 rounded-[22px] px-4">
          {holdings.map((h) => {
            const p = holdingTodayProfit(h, quotes.get(h.code), today);
            const g = holdingGain(h);
            const planText = planSummaryText(h);
            return (
              <li key={h.id}>
                <button type="button" className="press flex min-h-16 w-full min-w-0 flex-col justify-center py-2.5 text-left" onClick={() => setEditing(h)}>
                  <span className="flex w-full min-w-0 items-baseline gap-3">
                    <span className="min-w-0 flex-1 truncate text-[15px] font-medium">{h.name}</span>
                    <span className="tabular shrink-0 text-[15px] font-semibold">{h.lastValue ? formatAmountRounded(h.lastValue) : '—'}</span>
                  </span>
                  <span className="mt-1 flex w-full min-w-0 items-center gap-2">
                    <span className="glass-chip shrink-0 rounded-full px-2 py-0.5 text-[11px] leading-none text-sub">{h.channel}</span>
                    <span className="tabular min-w-0 flex-1 truncate text-xs text-faint">
                      {h.code} · 份额 {formatAmountRounded(h.shares)}
                      {isMoneyFund(h.name) ? ' · 货币基金：不自动同步，金额手动维护' : h.lastNav ? ` · ${h.lastNav}（${h.lastNavDate.slice(5)}）` : ' · 未同步'}
                    </span>
                    {/* 明确的编辑 affordance（v0.7.3）：整行可点之外再给一个看得见的入口，点击随整行一起打开持仓编辑（加仓/减仓/定投都在里面） */}
                    <span className="glass-chip shrink-0 rounded-full px-2 py-0.5 text-[11px] leading-none text-accent">编辑 ›</span>
                  </span>
                  {(p || g || planText) && (
                    <span className="mt-1 flex w-full min-w-0 flex-wrap items-baseline gap-x-3 gap-y-0.5">
                      <span className="min-w-0 flex-1 truncate text-xs text-accent">{planText ?? ''}</span>
                      <span className={`tabular shrink-0 text-xs ${p ? profitCls(p.amount) : 'text-faint'}`}>
                        {p ? `今日 ${signed(p.amount)}${p.kind === 'estimate' ? ' 估算' : ''}` : '今日 —'}
                      </span>
                      {g && (
                        <span className={`tabular shrink-0 text-xs ${profitCls(g.amount)}`}>
                          持有 {signed(g.amount)}
                          {g.pct !== null ? `（${signedPct(g.pct)}）` : ''}
                        </span>
                      )}
                    </span>
                  )}
                </button>
              </li>
            );
          })}
        </ul>
      )}
      <Btn kind="light" className="w-full" onClick={() => setAdding(true)}>
        添加基金
      </Btn>
      {holdings.some((h) => isMoneyFund(h.name)) && (
        <p className="mt-1.5 text-xs leading-relaxed text-faint">货币基金按万份收益计息、没有可用净值，不自动同步：它的金额会计入本账户余额，请点开持仓、用「当前金额」按平台显示的数字手动维护。</p>
      )}
      {lastSync > 0 && <p className="mt-1.5 text-xs text-faint">净值数据：天天基金（公开行情）· 同步于 {formatDateTime(lastSync)}</p>}
      {adding && <AddFundSheet account={account} siblings={holdings} onClose={() => setAdding(false)} />}
      {editing && <EditFundSheet key={editing.id} holding={editing} onClose={() => setEditing(null)} />}
    </section>
  );
}
