import Dexie, { type Table } from 'dexie';

export interface Category {
  id: string;
  name: string;
  builtin: boolean;
  order: number;
  createdAt: number;
  updatedAt: number;
}

export interface Account {
  id: string;
  name: string;
  categoryId: string;
  currency: string; // ISO 4217 或自定义代码，如 CNY / USD / USDT
  /** 当前余额（十进制字符串），由余额历史派生，等于最新一条记录的余额 */
  balance: string;
  /** 余额最后更新时间（最新一条余额记录的生效时间） */
  balanceUpdatedAt: number;
  note: string;
  createdAt: number;
  /** 账户信息最后修改时间（名称/分类/备注/余额任一变化） */
  updatedAt: number;
  /** 归档（删除）时间；null 表示正常。删除=归档，历史记录永不删除 */
  archivedAt: number | null;
  /**
   * 所属平台（v0.8.3，仅交易所账户有意义，如 OKX、Nevertheless）：一等字段。
   * 此前平台归属只能从合成名「交易所 · {平台} · …」解析，手填名/股票路径建的账户无从区分；
   * 改为字段后总览可按平台分组。非索引可选字段，旧数据缺失即「未标注」，无需 Dexie 升版
   * （与 boughtAt/planCycle 同先例）；旧版本 App 读到它会直接忽略，天然可回滚。
   */
  platform?: string;
  /**
   * 同步来源（v0.10.0，可选）：取值 = 交易所适配器 id（即平台名，如 'OKX'），表示该账户由
   * 该平台的只读同步托管——余额只由同步更新、详情里锁定手动「更新余额」。仅同步新建的账户
   * 带此标记；用户自建的同名账户永远没有，同步据此区分所有权、绝不接管手动账户。
   * 非索引可选字段，无需 Dexie 升版（同 platform 先例）。
   */
  syncSource?: string;
}

export type BalanceRecordKind = 'initial' | 'update';

/** 余额变化记录：不可变，只增不改 */
export interface BalanceRecord {
  id: string;
  accountId: string;
  currency: string;
  balance: string; // 变化后余额
  previousBalance: string; // 该时间点之前的余额（初始记录为 0）
  delta: string;
  kind: BalanceRecordKind;
  /** 余额生效时间（可回填过去时间） */
  recordedAt: number;
  /** 实际录入时间 */
  createdAt: number;
  note: string;
}

export type AccountEventType = 'create' | 'rename' | 'category_change' | 'note_change' | 'archive' | 'restore';

/** 账户变化事件：不可变 */
export interface AccountEvent {
  id: string;
  accountId: string;
  type: AccountEventType;
  from: string | null;
  to: string | null;
  at: number;
}

export interface Cashflow {
  id: string;
  direction: 'income' | 'expense';
  amount: string; // 正数
  currency: string;
  title: string;
  accountId: string | null;
  note: string;
  occurredAt: number;
  createdAt: number;
  updatedAt: number;
  voidedAt: number | null;
}

/** 汇率：1 单位 currency = rate 单位 quote，换算时间 rateAt */
export interface FxRate {
  id: string;
  currency: string;
  quote: string;
  rate: string;
  rateAt: number;
  source: string;
  createdAt: number;
  updatedAt: number;
}

export interface Setting {
  key: string;
  value: unknown;
  updatedAt: number;
}

export type FundChannel = '支付宝' | '理财通' | '其他';

/**
 * 基金持仓（v0.5.0）：只存「代码 + 持有份额」这类本机事实；
 * 净值是天天基金的公开数据，按需联网查询，不落库为历史（只有落账后的余额记录进历史）。
 * 金额/份额/净值一律十进制字符串；'' 表示尚未同步/未填写。
 */
export interface FundHolding {
  id: string;
  accountId: string;
  /** 6 位基金代码 */
  code: string;
  name: string;
  /** 持有份额（十进制字符串） */
  shares: string;
  /** 累计成本金额（十进制字符串），'' 表示未填 */
  costAmount: string;
  /** 买入日期 YYYY-MM-DD，'' 表示未填（v0.6.0；仅记录，暂不参与计算。非索引字段，无需 Dexie 升版） */
  boughtAt: string;
  channel: FundChannel;
  /** 定投周期（v0.7.0，非索引字段，无需 Dexie 升版）：'' 不开启 / 'weekday' 每个工作日 / 'weekly' 每周 / 'monthly' 每月。旧数据可能缺失，读取时按未开启处理 */
  planCycle?: '' | 'weekday' | 'weekly' | 'monthly';
  /** 定投日：weekly 时 1–7（周一..周日，ISO），monthly 时 1–28，weekday 时不用；0/缺失表示未设置 */
  planDay?: number;
  /** 每期定投金额（十进制字符串），'' 表示未设置 */
  planAmount?: string;
  /** 计划设置/最近修改日期 YYYY-MM-DD，'' 表示未设置 */
  planSetAt?: string;
  /** 已自动落账的最后一个计划日 YYYY-MM-DD，'' 表示尚无（到期自动落账以此为界，绝不重记） */
  planLastApplied?: string;
  /** 最近一次官方单位净值，'' 表示未同步 */
  lastNav: string;
  /** 最近一次官方净值日期 YYYY-MM-DD，'' 表示未同步 */
  lastNavDate: string;
  /** 最近一次官方日涨幅 %（原始字符串，如 '0.32'/'-0.76'），'' 表示未知（货币基金等） */
  lastChgPct: string;
  /** 最近一次同步的市值 = shares × lastNav，'' 表示未同步 */
  lastValue: string;
  /** 最近一次成功同步时间，0 表示从未同步 */
  lastSyncedAt: number;
  createdAt: number;
  updatedAt: number;
}

export const BUILTIN_CATEGORIES: { id: string; name: string }[] = [
  { id: 'cash', name: '现金' },
  { id: 'bank', name: '银行卡' },
  { id: 'wechat', name: '微信' },
  { id: 'alipay', name: '支付宝' },
  { id: 'ecny', name: '数字人民币' },
  { id: 'fund', name: '基金' },
  { id: 'stock', name: '股票' },
  { id: 'exchange', name: '交易所' },
  { id: 'other', name: '其他' },
];

export class MoneyDB extends Dexie {
  categories!: Table<Category, string>;
  accounts!: Table<Account, string>;
  balanceRecords!: Table<BalanceRecord, string>;
  accountEvents!: Table<AccountEvent, string>;
  cashflows!: Table<Cashflow, string>;
  fxRates!: Table<FxRate, string>;
  settings!: Table<Setting, string>;
  fundHoldings!: Table<FundHolding, string>;

  constructor(name = 'lifeos-money-where') {
    super(name);
    this.version(1).stores({
      categories: 'id, order',
      accounts: 'id, categoryId, currency, archivedAt, updatedAt',
      balanceRecords: 'id, accountId, recordedAt, [accountId+recordedAt]',
      accountEvents: 'id, accountId, at, type',
      cashflows: 'id, occurredAt, direction, currency',
      fxRates: 'id, currency, rateAt',
      settings: 'key',
    });
    // v2（v0.5.0）：新增基金持仓表；其余表结构与 v1 完全一致，旧数据由 Dexie 自动升级、零改动
    this.version(2).stores({
      categories: 'id, order',
      accounts: 'id, categoryId, currency, archivedAt, updatedAt',
      balanceRecords: 'id, accountId, recordedAt, [accountId+recordedAt]',
      accountEvents: 'id, accountId, at, type',
      cashflows: 'id, occurredAt, direction, currency',
      fxRates: 'id, currency, rateAt',
      settings: 'key',
      fundHoldings: 'id, accountId, code',
    });
    this.on('populate', (tx) => {
      const now = Date.now();
      tx.table('categories').bulkAdd(
        BUILTIN_CATEGORIES.map((c, i) => ({ ...c, builtin: true, order: i, createdAt: now, updatedAt: now })),
      );
    });
  }
}

export const db = new MoneyDB();

export const ALL_TABLES = ['categories', 'accounts', 'balanceRecords', 'accountEvents', 'cashflows', 'fxRates', 'settings', 'fundHoldings'] as const;
export type TableName = (typeof ALL_TABLES)[number];

export interface AllData {
  categories: Category[];
  accounts: Account[];
  balanceRecords: BalanceRecord[];
  accountEvents: AccountEvent[];
  cashflows: Cashflow[];
  fxRates: FxRate[];
  settings: Setting[];
  fundHoldings: FundHolding[];
}

export async function loadAll(d: MoneyDB = db): Promise<AllData> {
  const [categories, accounts, balanceRecords, accountEvents, cashflows, fxRates, settings, fundHoldings] = await Promise.all([
    d.categories.orderBy('order').toArray(),
    d.accounts.toArray(),
    d.balanceRecords.toArray(),
    d.accountEvents.toArray(),
    d.cashflows.toArray(),
    d.fxRates.toArray(),
    d.settings.toArray(),
    d.fundHoldings.toArray(),
  ]);
  return { categories, accounts, balanceRecords, accountEvents, cashflows, fxRates, settings, fundHoldings };
}

/**
 * 已删除内置分类的墓碑名单（settings 表）：用户删掉的内置分类（如「微信」）记在这里，
 * ensure 时跳过，保证删除在重启/导入备份后不被「补回内置分类」的逻辑复活。
 */
export const DELETED_BUILTINS_KEY = 'deletedBuiltinCategoryIds';

export async function getDeletedBuiltinCategoryIds(d: MoneyDB = db): Promise<string[]> {
  const s = await d.settings.get(DELETED_BUILTINS_KEY);
  return Array.isArray(s?.value) ? (s.value as unknown[]).filter((x): x is string => typeof x === 'string') : [];
}

/**
 * 补齐内置分类的核心逻辑（不自带事务）：调用方若已在事务中（如备份导入），
 * 直接调用本函数可让补分类与其它写入同事务成败（v0.8.1，Bug-2 修复）。
 * Dexie 不支持事务嵌套，带事务的入口是下面的 ensureBuiltinCategories。
 */
export async function ensureBuiltinCategoriesWithin(d: MoneyDB = db): Promise<void> {
  const now = Date.now();
  const gone = new Set(await getDeletedBuiltinCategoryIds(d));
  for (const [i, c] of BUILTIN_CATEGORIES.entries()) {
    if (gone.has(c.id)) continue; // 用户已删除，不复活
    if (!(await d.categories.get(c.id))) {
      await d.categories.add({ ...c, builtin: true, order: i, createdAt: now, updatedAt: now });
    }
  }
}

export async function ensureBuiltinCategories(d: MoneyDB = db): Promise<void> {
  await d.transaction('rw', [d.categories, d.settings], async () => {
    await ensureBuiltinCategoriesWithin(d);
  });
}
