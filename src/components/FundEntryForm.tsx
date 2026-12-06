import { useEffect, useRef, useState, type MutableRefObject } from 'react';
import type { FundChannel } from '../db';
import { compareDecimal, formatAmount, normalizeDecimal, subDecimals } from '../lib/decimal';
import { fetchFundQuotes, FUND_CHANNELS, isMoneyFund, sharesFromAmount, type FundQuote } from '../lib/funds';
import { Field, inputCls } from '../ui';

/** 渠道可空（v0.8.0 必选防呆）：null = 还没选，三枚 chip 都是未选中样式 */
export function ChannelPicker({ value, onChange }: { value: FundChannel | null; onChange: (c: FundChannel) => void }) {
  return (
    <div className="flex gap-2">
      {FUND_CHANNELS.map((c) => (
        <button type="button" key={c} onClick={() => onChange(c)} className={`press min-h-11 flex-1 rounded-full px-3 text-sm ${value === c ? 'btn-primary text-white' : 'chip-option text-ink'}`}>
          {c}
        </button>
      ))}
    </div>
  );
}

export type FundEntryLookup = 'idle' | 'loading' | 'found' | 'notfound' | 'failed' | 'money';

/** 添加基金表单的当前值（金额口径）：父组件保存时从 apiRef 读取 */
export interface FundEntryValue {
  code: string;
  quote: FundQuote | null;
  lookup: FundEntryLookup;
  /** 持有金额（主口径） */
  amount: string;
  /** 持有收益（选填，与成本互推） */
  profit: string;
  /** 成本金额（选填，与收益互推） */
  cost: string;
  /** 持有份额（仅行情拉不到时的兜底口径） */
  shares: string;
  /** 购买渠道（v0.8.0 起必选）：null = 还没选，不许静默默认——默认错渠道正是同基金被拆成两笔的真凶 */
  channel: FundChannel | null;
  boughtAt: string;
}

export interface FundEntryApi {
  value: FundEntryValue;
  runLookup: (code: string) => Promise<{ status: FundEntryLookup; quote: FundQuote | null }>;
}

const decOk = (v: string) => v.trim() !== '' && normalizeDecimal(v.trim()) !== null;

/**
 * 添加基金共用表单（v0.7.0，学养基宝：填金额不找份额）：
 * 基金代码（6 位自动查名称+最新净值）→ 持有金额（必填，份额按净值折算并明示）
 * → 持有收益 / 成本金额（选填、互推：成本 = 金额 − 收益）→ 渠道 → 买入日期。
 * 行情拉不到（断网）时退回「持有份额」必填的旧路径，金额不参与。
 * 「添加账户 · 基金向导」与账户详情「添加基金」共用，逻辑只此一份。
 */
export function FundEntryForm({
  apiRef,
  onFound,
  onValueChange,
  channelsForCode,
}: {
  apiRef: MutableRefObject<FundEntryApi | null>;
  onFound?: (q: FundQuote) => void;
  /** 表单值变化回调（父组件据此禁用/放行保存按钮，如渠道未选时禁用） */
  onValueChange?: (v: FundEntryValue) => void;
  /** 查某 code 在父组件目标范围内已有持仓的渠道（向导=全局、详情=本账户），用于跨渠道预警 */
  channelsForCode?: (code: string) => FundChannel[];
}) {
  const [code, setCode] = useState('');
  const [quote, setQuote] = useState<FundQuote | null>(null);
  const [lookup, setLookup] = useState<FundEntryLookup>('idle');
  const [amount, setAmount] = useState('');
  const [profit, setProfit] = useState('');
  const [cost, setCost] = useState('');
  const [shares, setShares] = useState('');
  const [channel, setChannel] = useState<FundChannel | null>(null);
  const [boughtAt, setBoughtAt] = useState('');
  const queried = useRef('');

  async function runLookup(c: string): Promise<{ status: FundEntryLookup; quote: FundQuote | null }> {
    setLookup('loading');
    try {
      const m = await fetchFundQuotes([c]);
      queried.current = c;
      const q = m.get(c) ?? null;
      if (!q) {
        setQuote(null);
        setLookup('notfound');
        return { status: 'notfound', quote: null };
      }
      setQuote(q);
      if (isMoneyFund(q.name)) {
        setLookup('money');
        return { status: 'money', quote: q };
      }
      setLookup('found');
      onFound?.(q);
      return { status: 'found', quote: q };
    } catch {
      queried.current = c;
      setQuote(null);
      setLookup('failed');
      return { status: 'failed', quote: null };
    }
  }

  function onCode(v: string) {
    const digits = v.replace(/\D/g, '').slice(0, 6);
    setCode(digits);
    if (digits.length === 6 && digits !== queried.current) void runLookup(digits);
  }

  // 收益 ↔ 成本互推：改一边、另一边按 成本 = 金额 − 收益 自动补齐（金额未填或格式不对时不动）
  function onAmount(v: string) {
    setAmount(v);
    if (!decOk(v)) return;
    if (decOk(profit)) setCost(subDecimals(v.trim(), profit.trim()));
    else if (decOk(cost)) setProfit(subDecimals(v.trim(), cost.trim()));
  }
  function onProfit(v: string) {
    setProfit(v);
    if (!decOk(amount)) return;
    if (v.trim() === '') setCost('');
    else if (decOk(v)) setCost(subDecimals(amount.trim(), v.trim()));
  }
  function onCost(v: string) {
    setCost(v);
    if (!decOk(amount)) return;
    if (v.trim() === '') setProfit('');
    else if (decOk(v)) setProfit(subDecimals(amount.trim(), v.trim()));
  }

  const value: FundEntryValue = { code, quote, lookup, amount, profit, cost, shares, channel, boughtAt };
  apiRef.current = { value, runLookup };
  useEffect(() => {
    onValueChange?.(value);
  });

  const fallback = lookup === 'failed';
  // 跨渠道预警：同 code 已有持仓，而本次还没选渠道、或选的与已有渠道都不一致——
  // 渠道不同会分开记（同基金同渠道才合并），先提醒、不阻止（用户可能真在两个平台都买了）
  const existingChannels = code.length === 6 && channelsForCode ? channelsForCode(code) : [];
  const channelConflict = existingChannels.length > 0 && (channel === null || !existingChannels.includes(channel));
  let derivedShares: string | null = null;
  if (quote && decOk(amount) && compareDecimal(amount.trim(), '0') > 0) {
    try {
      derivedShares = sharesFromAmount(amount.trim(), quote.nav);
    } catch {
      derivedShares = null;
    }
  }

  return (
    <>
      <Field label="基金代码" hint="输入 6 位代码后自动带出名称与最新净值（在支付宝/理财通的持仓详情里可以看到代码）">
        <input
          className={`${inputCls} tabular`}
          inputMode="numeric"
          maxLength={6}
          value={code}
          onChange={(e) => onCode(e.target.value)}
          onBlur={() => {
            if (code.length === 6 && code !== queried.current) void runLookup(code);
          }}
          placeholder="如 161725"
        />
      </Field>
      {lookup === 'loading' && <p className="-mt-2 mb-3 text-xs text-faint">正在查询基金…</p>}
      {lookup === 'found' && quote && (
        <p className="-mt-2 mb-3 text-sm text-sub">
          {quote.name} · 净值 {quote.nav}（{quote.navDate}）
        </p>
      )}
      {lookup === 'money' && <p className="-mt-2 mb-3 text-xs text-danger">货币基金的收益算法不同，暂不支持自动同步</p>}
      {lookup === 'notfound' && <p className="-mt-2 mb-3 text-xs text-danger">没查到这只基金，请检查代码</p>}
      {fallback && <p className="-mt-2 mb-3 text-xs text-faint">网络查询失败：可先按份额保存，联网后打开 App 会自动补全净值</p>}

      {fallback ? (
        <Field label="持有份额" hint="按持仓详情里的份额填；买入/卖出确认后回来改一下即可">
          <input className={`${inputCls} tabular`} inputMode="decimal" value={shares} onChange={(e) => setShares(e.target.value)} placeholder="如 1000" required />
        </Field>
      ) : (
        <Field label="持有金额" hint="就是你在支付宝/理财通里看到的这只基金现在的金额，不用找份额">
          <input className={`${inputCls} tabular`} inputMode="decimal" value={amount} onChange={(e) => onAmount(e.target.value)} placeholder="如 5000" required />
          {derivedShares && quote && <span className="tabular mt-1 block text-xs text-faint">按净值 {quote.nav} 折算 ≈ {formatAmount(derivedShares)} 份</span>}
        </Field>
      )}

      <div className="mb-1 grid grid-cols-2 gap-3">
        <label className="block">
          <span className="mb-1.5 block text-[13px] font-medium text-sub">持有收益（选填）</span>
          <input className={`${inputCls} tabular`} inputMode="decimal" value={profit} onChange={(e) => onProfit(e.target.value)} placeholder="选填" />
        </label>
        <label className="block">
          <span className="mb-1.5 block text-[13px] font-medium text-sub">成本金额（选填）</span>
          <input className={`${inputCls} tabular`} inputMode="decimal" value={cost} onChange={(e) => onCost(e.target.value)} placeholder="选填" />
        </label>
      </div>
      <p className="mb-4 text-xs leading-relaxed text-faint">收益与成本填任意一个，另一个自动按「成本 = 金额 − 收益」换算；都留空就是成本未知，不影响净值同步。支付宝不显示成本就留空，理财通能看到就填上。</p>

      <Field label="购买渠道" hint={channel === null ? '必选：在哪个平台买的就选哪个' : undefined}>
        <ChannelPicker value={channel} onChange={setChannel} />
      </Field>
      {channelConflict && (
        <p className="-mt-2 mb-3 text-xs leading-relaxed text-sub">已有一笔同基金在 {existingChannels.join('、')}，渠道不同会分开记；同一平台请选一致</p>
      )}
      <Field label="买入日期（可选）" hint="仅作记录，暂不参与收益计算">
        <input type="date" className={inputCls} value={boughtAt} onChange={(e) => setBoughtAt(e.target.value)} />
      </Field>
    </>
  );
}
