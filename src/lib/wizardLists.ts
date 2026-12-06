/**
 * 向导选项清单可编辑（v0.8.3）：交易所平台/子账户/持仓币种、数字人民币银行、银行卡银行/卡类型。
 *
 * 模式照分类管理（v0.5.0）：出厂默认清单保留在代码常量里，用户调整存 settings
 * （key = `wizardList.<listId>`，值 = { added, renamed, deleted }），有效清单 = 出厂（应用改名/墓碑）+ 用户新增。
 * settings 随完整备份一起导出/恢复（backup 的 ALL_TABLES 含 settings），词表会自然跟着备份走。
 *
 * 口径：
 * - 改名/删除只影响以后新建账户的选项与拼名；已建账户的名字是当时的历史文本，绝不联动修改。
 * - 用户用「自定义…」输入的新值在账户保存成功后自动记入清单（rememberWizardListValue），下次直接可选。
 * - 基金渠道（支付宝/理财通/其他）是持仓合并键的一部分，不在此列、永远写死，不可编辑。
 */
import { db as defaultDb, type MoneyDB } from '../db';
import { newId } from './id';
import { getSetting, setSetting, ValidationError } from './repo';

export type WizardListId = 'exchangePlatforms' | 'exchangeSubs' | 'exchangeCoins' | 'ecnyBanks' | 'cardBanks' | 'cardTypes';

export interface WizardListBuiltin {
  id: string;
  name: string;
}

export interface WizardListItem {
  id: string;
  name: string;
  builtin: boolean;
}

/** 用户对一份清单的全部调整（存 settings 的形状） */
export interface WizardListOverride {
  /** 用户新增项 */
  added: { id: string; name: string }[];
  /** 内置项 id → 新名 */
  renamed: Record<string, string>;
  /** 内置项 id 墓碑（已删除的内置项） */
  deleted: string[];
}

export const WIZARD_LIST_IDS: WizardListId[] = ['exchangePlatforms', 'exchangeSubs', 'exchangeCoins', 'ecnyBanks', 'cardBanks', 'cardTypes'];

/** 清单的人读名（编辑 Sheet 标题等用） */
export const WIZARD_LIST_TITLES: Record<WizardListId, string> = {
  exchangePlatforms: '交易所',
  exchangeSubs: '子账户',
  exchangeCoins: '持仓币种',
  ecnyBanks: '钱包银行',
  cardBanks: '银行',
  cardTypes: '卡类型',
};

/**
 * 出厂默认清单。交易所平台的 id 沿用历史 preset id（binance/okx/…），name 是拼名用的短名
 * （旧版 chip 上「币安 Binance」是展示 label，拼名与 platform 字段一直用短名「币安」）；
 * 其余清单 id = 出厂名本身（天然唯一），改名以 id 为键、不会跟丢。
 */
export const WIZARD_LIST_DEFS: Record<WizardListId, { builtins: WizardListBuiltin[] }> = {
  exchangePlatforms: {
    builtins: [
      { id: 'binance', name: '币安' },
      { id: 'okx', name: 'OKX' },
      { id: 'gate', name: 'Gate.io' },
      { id: 'coinbase', name: 'Coinbase' },
      { id: 'bybit', name: 'Bybit' },
      { id: 'bitget', name: 'Bitget' },
      { id: 'kraken', name: 'Kraken' },
      { id: 'htx', name: 'HTX' },
      { id: 'kucoin', name: 'KuCoin' },
      { id: 'mexc', name: 'MEXC' },
    ],
  },
  exchangeSubs: {
    builtins: [
      { id: '现货', name: '现货' },
      // v0.10.0：OKX 统一（交易）账户的子账户标签，OKX 只读同步建户拼名用
      { id: '交易账户', name: '交易账户' },
      { id: '合约', name: '合约' },
      { id: '资金', name: '资金' },
      { id: '策略', name: '策略' },
    ],
  },
  exchangeCoins: {
    builtins: [
      { id: 'USDT', name: 'USDT' },
      { id: 'BTC', name: 'BTC' },
      { id: 'ETH', name: 'ETH' },
      { id: 'USDC', name: 'USDC' },
      { id: 'SOL', name: 'SOL' },
      { id: 'BNB', name: 'BNB' },
    ],
  },
  ecnyBanks: {
    builtins: ['工商银行', '农业银行', '中国银行', '建设银行', '交通银行', '邮储银行', '招商银行', '兴业银行', '微众银行', '网商银行'].map((n) => ({ id: n, name: n })),
  },
  // 银行卡发卡行（与数字人民币运营机构是两套独立列表，不要混用）
  cardBanks: {
    builtins: ['工商银行', '农业银行', '中国银行', '建设银行', '交通银行', '邮储银行', '招商银行', '兴业银行', '平安银行', '浦发银行', '中信银行', '光大银行', '民生银行', '广发银行', '华夏银行'].map((n) => ({ id: n, name: n })),
  },
  cardTypes: {
    builtins: [
      { id: '借记卡', name: '借记卡' },
      { id: '信用卡', name: '信用卡' },
    ],
  },
};

export function wizardListKey(listId: WizardListId): string {
  return `wizardList.${listId}`;
}

/** 值的归一：去首尾空白；持仓币种是代码，统一大写（与旧版自定义币种行为一致） */
export function normalizeWizardListValue(listId: WizardListId, raw: string): string {
  const s = (raw ?? '').trim();
  return listId === 'exchangeCoins' ? s.toUpperCase() : s;
}

/** 防御性解析 settings 里存的调整（坏数据一律回退为空调整，绝不让词表把 App 弄崩） */
export function parseWizardListOverride(v: unknown): WizardListOverride {
  const out: WizardListOverride = { added: [], renamed: {}, deleted: [] };
  if (!v || typeof v !== 'object') return out;
  const o = v as Record<string, unknown>;
  if (Array.isArray(o.added)) {
    for (const it of o.added) {
      if (it && typeof it === 'object' && typeof (it as { id?: unknown }).id === 'string' && typeof (it as { name?: unknown }).name === 'string' && (it as { name: string }).name.trim()) {
        out.added.push({ id: (it as { id: string }).id, name: (it as { name: string }).name });
      }
    }
  }
  if (o.renamed && typeof o.renamed === 'object' && !Array.isArray(o.renamed)) {
    for (const [k, val] of Object.entries(o.renamed as Record<string, unknown>)) {
      if (typeof val === 'string' && val.trim()) out.renamed[k] = val;
    }
  }
  if (Array.isArray(o.deleted)) {
    for (const x of o.deleted) if (typeof x === 'string' && x) out.deleted.push(x);
  }
  return out;
}

/** 有效清单 = 出厂（跳过墓碑、应用改名）+ 用户新增（保持出厂顺序在前、新增在后） */
export function effectiveWizardList(listId: WizardListId, override: WizardListOverride): WizardListItem[] {
  const deleted = new Set(override.deleted);
  const items: WizardListItem[] = [];
  for (const b of WIZARD_LIST_DEFS[listId].builtins) {
    if (deleted.has(b.id)) continue;
    items.push({ id: b.id, name: override.renamed[b.id] ?? b.name, builtin: true });
  }
  for (const a of override.added) items.push({ id: a.id, name: a.name, builtin: false });
  return items;
}

/** 是否有任何用户调整（决定「恢复默认清单」入口是否出现） */
export function isWizardListDirty(o: WizardListOverride): boolean {
  return o.added.length > 0 || o.deleted.length > 0 || Object.keys(o.renamed).length > 0;
}

export async function getWizardListOverride(listId: WizardListId, d: MoneyDB = defaultDb): Promise<WizardListOverride> {
  return parseWizardListOverride(await getSetting<unknown>(wizardListKey(listId), null, d));
}

async function saveWizardListOverride(listId: WizardListId, o: WizardListOverride, d: MoneyDB, now: number): Promise<void> {
  await setSetting(wizardListKey(listId), o, d, now);
}

/**
 * 把一个自定义值记入清单（账户保存成功后调用）：已在有效清单里 → 什么都不做；
 * 恰好是某个被删内置项的出厂名 → 复活它（移出墓碑），而不是再加一条重复的新增项。
 */
export async function rememberWizardListValue(listId: WizardListId, rawName: string, d: MoneyDB = defaultDb, now = Date.now()): Promise<void> {
  const name = normalizeWizardListValue(listId, rawName);
  if (!name) return;
  const o = await getWizardListOverride(listId, d);
  if (effectiveWizardList(listId, o).some((i) => i.name === name)) return;
  const builtin = WIZARD_LIST_DEFS[listId].builtins.find((b) => b.name === name);
  if (builtin && o.deleted.includes(builtin.id)) {
    o.deleted = o.deleted.filter((x) => x !== builtin.id);
    await saveWizardListOverride(listId, o, d, now);
    return;
  }
  if (!o.added.some((a) => a.name === name)) {
    o.added.push({ id: newId(), name });
    await saveWizardListOverride(listId, o, d, now);
  }
}

/** 改名一个选项；返回归一后的新名。改回出厂名 = 清掉改名记录。 */
export async function renameWizardListItem(listId: WizardListId, itemId: string, rawName: string, d: MoneyDB = defaultDb, now = Date.now()): Promise<string> {
  const name = normalizeWizardListValue(listId, rawName);
  if (!name) throw new ValidationError('名称不能为空');
  if (name.length > 20) throw new ValidationError('名称最多 20 个字');
  const o = await getWizardListOverride(listId, d);
  const eff = effectiveWizardList(listId, o);
  const item = eff.find((i) => i.id === itemId);
  if (!item) throw new ValidationError('选项不存在');
  if (eff.some((i) => i.id !== itemId && i.name === name)) throw new ValidationError('清单里已有同名选项');
  if (item.builtin) {
    const orig = WIZARD_LIST_DEFS[listId].builtins.find((b) => b.id === itemId)!.name;
    if (name === orig) delete o.renamed[itemId];
    else o.renamed[itemId] = name;
  } else {
    o.added = o.added.map((a) => (a.id === itemId ? { ...a, name } : a));
  }
  await saveWizardListOverride(listId, o, d, now);
  return name;
}

/** 删除一个选项：内置项记墓碑（并清掉它的改名记录），自建项直接从 added 移除。 */
export async function deleteWizardListItem(listId: WizardListId, itemId: string, d: MoneyDB = defaultDb, now = Date.now()): Promise<void> {
  const o = await getWizardListOverride(listId, d);
  const item = effectiveWizardList(listId, o).find((i) => i.id === itemId);
  if (!item) throw new ValidationError('选项不存在');
  if (item.builtin) {
    if (!o.deleted.includes(itemId)) o.deleted.push(itemId);
    delete o.renamed[itemId];
  } else {
    o.added = o.added.filter((a) => a.id !== itemId);
  }
  await saveWizardListOverride(listId, o, d, now);
}

/** 恢复默认清单：清掉这份清单的全部用户调整（直接删 settings 键） */
export async function resetWizardList(listId: WizardListId, d: MoneyDB = defaultDb): Promise<void> {
  await d.settings.delete(wizardListKey(listId));
}
