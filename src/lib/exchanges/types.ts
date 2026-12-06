/**
 * 多交易所只读同步 · 通用接口（v0.10.0，所有者明确批准并修订「不接交易所」边界后的可选功能）。
 *
 * 架构：同步引擎（lib/exchanges/sync.ts）完全平台无关——落账、防接管、持仓缓存、同步时机
 * 只依赖本文件的 ExchangeAdapter 接口；每家交易所是一个适配器（第一个是 exchanges/okx.ts），
 * 负责该所的签名、只读端点、响应解析与错误文案映射。新增一家 = 新增一个适配器文件并注册，
 * 引擎与 UI 都不用改。
 *
 * 安全底线（所有适配器共同遵守，引擎层强制）：
 * - 只读：适配器只能请求自家的只读端点，永远不下单、不划转、不提币；
 * - 凭证只进该所要求的鉴权请求头，不进请求体、不打日志；只存本机 settings 的
 *   `exchange.credentials.<平台id>` 键，导出备份时按前缀整体剔除（见 lib/backup.ts）；
 * - 持仓只展示、只缓存最近一次快照，绝不落账（余额权益已含未实现盈亏，落账即重复计算）；
 * - 同步失败绝不改动已有数据（适配器拉全快照成功后引擎才落账）。
 */

/** 适配器声明的凭证字段（各所不同：OKX 三项，多数所两项） */
export interface ExchangeCredentialField {
  /** 存储键，如 'apiKey' / 'secret' / 'passphrase' */
  key: string;
  /** 表单标签，如「API Key」 */
  label: string;
  /** 是否用密码框输入（secret/passphrase 类为 true） */
  secret: boolean;
  placeholder: string;
}

/** 归一后的余额一行：引擎据此落账，平台无关 */
export interface ExchangeBalance {
  /** 子账户标签（拼名第三段），如 OKX 的「交易账户」/「资金」 */
  sub: string;
  /** 币种代码（大写） */
  ccy: string;
  /** 落账余额（适配器已归一到本机十进制字符串口径） */
  balance: string;
}

/** 归一后的持仓一行：只展示，不落账 */
export interface ExchangePosition {
  instId: string;
  instType: string;
  /** long / short / net（双向持仓为 long|short，单向为 net） */
  posSide: string;
  /** 持仓量（合约张数或币量，按品种而定，原样展示） */
  pos: string;
  avgPx: string;
  markPx: string;
  /** 未实现盈亏（计价币种 ccy） */
  upl: string;
  lever: string;
  /** cross 全仓 / isolated 逐仓（各所叫法不同时由适配器归一到这组值） */
  mgnMode: string;
  ccy: string;
}

export interface ExchangeSnapshot {
  balances: ExchangeBalance[];
  positions: ExchangePosition[];
}

export type ExchangeErrorKind = 'auth' | 'network' | 'api';

/** 适配器抛出的同步错误：message 必须是给用户看的人话（适配器负责映射该所的错误码） */
export class ExchangeSyncError extends Error {
  kind: ExchangeErrorKind;
  constructor(kind: ExchangeErrorKind, message: string) {
    super(message);
    this.kind = kind;
  }
}

export interface ExchangeAdapter {
  /**
   * 平台 id：与账户 platform 字段、Account.syncSource 字段的取值完全一致（如 'OKX'），
   * 也与向导平台词表里的名字一致——拼名、分组、所有权判定都以它为准。
   */
  id: string;
  displayName: string;
  /** 该所需要的凭证字段定义（顺序即表单顺序） */
  credentialFields: ExchangeCredentialField[];
  /** 在该所创建只读 Key 的步骤提示（UI 原样展示；必须包含「只勾读取」的警告口径） */
  setupSteps: string[];
  /**
   * 拉取一次完整快照（余额 + 持仓）：全部成功才返回，任一失败抛 ExchangeSyncError。
   * creds 为用户填入的凭证值（键 = credentialFields 的 key）；只允许只读请求。
   */
  fetchSnapshot(creds: Record<string, string>, fetchFn: typeof fetch, now: number): Promise<ExchangeSnapshot>;
}

/** 持仓方向的人读标签：双向持仓看 posSide，单向（net）看持仓量符号 */
export function positionDirectionLabel(p: Pick<ExchangePosition, 'posSide' | 'pos'>): '多' | '空' {
  if (p.posSide === 'long') return '多';
  if (p.posSide === 'short') return '空';
  return p.pos.startsWith('-') ? '空' : '多';
}
