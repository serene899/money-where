/**
 * 数据完整性自检（v0.9.2）：只读、只报告不修复。用现有纯函数复核六类不变量，
 * 每条问题带定位信息（账户名/记录 ID/持仓代码），供用户在数据页查看；
 * 导入成功后自动跑一次，有问题在导入结果里提示。
 */
import type { AllData } from '../db';
import { deriveCurrent, rechainRecords } from './calc';
import { addDecimals, compareDecimal, isValidDecimal, roundToCents } from './decimal';
import { parseFxAutoSetting } from './fx';
import { formatDateTime } from './time';

export interface SelfCheckIssue {
  kind: 'duplicate-holding' | 'balance-chain' | 'record-chain' | 'orphan' | 'fund-sum' | 'amount-format' | 'fx-rate' | 'settings';
  message: string;
}

const MAX_ISSUES = 100;

/** 安全比较：任一侧不是合法金额时返回 null（格式问题由 amount-format 类单独报告，自检本身绝不因坏数据抛错） */
function safeCompare(a: string, b: string): number | null {
  if (!isValidDecimal(a) || !isValidDecimal(b)) return null;
  return compareDecimal(a, b);
}

export function runSelfCheck(data: AllData): SelfCheckIssue[] {
  const issues: SelfCheckIssue[] = [];
  const push = (kind: SelfCheckIssue['kind'], message: string) => {
    if (issues.length < MAX_ISSUES) issues.push({ kind, message });
  };
  const accById = new Map(data.accounts.map((a) => [a.id, a]));
  const catIds = new Set(data.categories.map((c) => c.id));

  // 1) 同键重复持仓：(accountId, code, channel) 应唯一（合并键）
  const holdingKeys = new Map<string, number>();
  for (const h of data.fundHoldings) {
    const k = `${h.accountId}|${h.code}|${h.channel}`;
    holdingKeys.set(k, (holdingKeys.get(k) ?? 0) + 1);
  }
  for (const [k, n] of holdingKeys) {
    if (n <= 1) continue;
    const [accountId, code, channel] = k.split('|');
    push('duplicate-holding', `重复持仓：账户「${accById.get(accountId)?.name ?? accountId}」的基金 ${code}（${channel}）有 ${n} 笔，应合并为一笔`);
  }

  // 2) 账户余额/更新时间与记录链推导不一致；3) 记录链自身不自洽（rechain 后字段会变）
  const recordsByAccount = new Map<string, typeof data.balanceRecords>();
  for (const r of data.balanceRecords) recordsByAccount.set(r.accountId, [...(recordsByAccount.get(r.accountId) ?? []), r]);
  for (const a of data.accounts) {
    const recs = recordsByAccount.get(a.id) ?? [];
    const derived = deriveCurrent(recs);
    if (!derived) {
      const c = safeCompare(a.balance, '0');
      if (c !== null && c !== 0) push('balance-chain', `账户「${a.name}」没有任何余额记录，但余额为 ${a.balance} ${a.currency}`);
      continue;
    }
    const c = safeCompare(derived.balance, a.balance);
    if (c !== null && c !== 0)
      push('balance-chain', `账户「${a.name}」余额与记录链不一致：账户记 ${a.balance}，按记录推导应为 ${derived.balance}`);
    else if (derived.balanceUpdatedAt !== a.balanceUpdatedAt)
      push('balance-chain', `账户「${a.name}」的余额更新时间与记录链不一致：账户记 ${formatDateTime(a.balanceUpdatedAt)}，按记录推导应为 ${formatDateTime(derived.balanceUpdatedAt)}`);
    let rechained: Map<string, (typeof recs)[number]> | null = null;
    try {
      rechained = new Map(rechainRecords(recs).map((r) => [r.id, r]));
    } catch {
      push('record-chain', `账户「${a.name}」的余额记录链无法重算（可能含非法金额）`);
    }
    if (rechained) {
      let broken = 0;
      for (const r of recs) {
        const rr = rechained.get(r.id);
        if (rr && (rr.previousBalance !== r.previousBalance || rr.delta !== r.delta)) broken++;
      }
      if (broken > 0) push('record-chain', `账户「${a.name}」有 ${broken} 条余额记录的前值/增减与链条不自洽`);
    }
  }

  // 4) 孤儿引用：持仓/记录/事件指向不存在的账户；账户指向不存在的分类
  for (const h of data.fundHoldings) if (!accById.has(h.accountId)) push('orphan', `基金持仓 ${h.code}（${h.id}）引用了不存在的账户 ${h.accountId}`);
  for (const r of data.balanceRecords) if (!accById.has(r.accountId)) push('orphan', `余额记录 ${r.id} 引用了不存在的账户 ${r.accountId}`);
  for (const e of data.accountEvents) if (!accById.has(e.accountId)) push('orphan', `账户事件 ${e.id} 引用了不存在的账户 ${e.accountId}`);
  for (const a of data.accounts) if (!catIds.has(a.categoryId)) push('orphan', `账户「${a.name}」引用了不存在的分类 ${a.categoryId}`);

  // 5) 基金接管账户：余额应等于本账户持仓市值合计（与 rebalanceFundAccounts 同一接管口径）
  const holdingsByAccount = new Map<string, typeof data.fundHoldings>();
  for (const h of data.fundHoldings) holdingsByAccount.set(h.accountId, [...(holdingsByAccount.get(h.accountId) ?? []), h]);
  for (const a of data.accounts) {
    if (a.archivedAt !== null || a.currency !== 'CNY') continue;
    const mine = holdingsByAccount.get(a.id) ?? [];
    if (!mine.length || !mine.some((h) => h.lastValue !== '')) continue;
    if (!isValidDecimal(a.balance) || mine.some((h) => h.lastValue !== '' && !isValidDecimal(h.lastValue))) continue; // 非法金额由 amount-format 类报告
    let sum = '0';
    for (const h of mine) sum = addDecimals(sum, h.lastValue === '' ? '0' : h.lastValue);
    const expected = roundToCents(sum);
    if (compareDecimal(roundToCents(a.balance), expected) !== 0)
      push('fund-sum', `基金账户「${a.name}」余额 ${a.balance} 与持仓市值合计 ${expected} 不一致`);
  }

  // 6) 非法金额格式（账户余额、记录、持仓、收支）与汇率行异常
  const badAmount = (where: string, v: string) => {
    if (!isValidDecimal(v)) push('amount-format', `${where} 不是合法金额：${JSON.stringify(v)}`);
  };
  for (const a of data.accounts) badAmount(`账户「${a.name}」余额`, a.balance);
  for (const r of data.balanceRecords) {
    badAmount(`余额记录 ${r.id} 的 balance`, r.balance);
    badAmount(`余额记录 ${r.id} 的 previousBalance`, r.previousBalance);
    badAmount(`余额记录 ${r.id} 的 delta`, r.delta);
  }
  for (const h of data.fundHoldings) {
    badAmount(`持仓 ${h.code} 的份额`, h.shares);
    if (h.costAmount !== '') badAmount(`持仓 ${h.code} 的成本`, h.costAmount);
    if (h.lastNav !== '') badAmount(`持仓 ${h.code} 的净值`, h.lastNav);
    if (h.lastValue !== '') badAmount(`持仓 ${h.code} 的市值`, h.lastValue);
  }
  for (const c of data.cashflows) badAmount(`收支记录 ${c.id} 的金额`, c.amount);
  for (const r of data.fxRates) {
    if (!isValidDecimal(r.rate) || compareDecimal(r.rate, '0') <= 0) push('fx-rate', `汇率行 ${r.currency} → ${r.quote} 的汇率异常：${JSON.stringify(r.rate)}`);
  }

  // 7) 关键 settings 键格式：基准/显示币种应为币种代码；自动汇率快照应可解析
  for (const key of ['baseCurrency', 'displayCurrency']) {
    const v = data.settings.find((s) => s.key === key)?.value;
    if (v !== undefined && (typeof v !== 'string' || !/^[A-Z0-9]{2,10}$/.test(v))) push('settings', `设置 ${key} 的值异常：${JSON.stringify(v)}`);
  }
  const fxAutoRow = data.settings.find((s) => s.key === 'fxAuto');
  if (fxAutoRow && parseFxAutoSetting(fxAutoRow.value) === null) push('settings', '自动汇率快照（fxAuto）格式异常，将被忽略');

  return issues;
}
