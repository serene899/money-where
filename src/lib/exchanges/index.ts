/**
 * 交易所适配器注册表（多交易所架构入口）。
 * 新增一家交易所 = 在 exchanges/ 下新增适配器文件 + 在这里注册一行；
 * 引擎（sync.ts）与 UI 都只认这份注册表。
 *
 * PLANNED_EXCHANGES 只是 UI 占位（禁用态「后续接入」）：每家所的接口、签名、浏览器跨域
 * 支持都不同，必须逐所实测验证（尤其跨域）通过后才能写适配器启用——验证不过的如实
 * 标注，绝不用第三方代理绕行（见设计说明「多交易所架构与逐所接入清单」）。
 */
import { okxAdapter } from './okx';
import type { ExchangeAdapter } from './types';

export const EXCHANGE_ADAPTERS: ExchangeAdapter[] = [okxAdapter];

export function exchangeAdapterById(id: string): ExchangeAdapter | undefined {
  return EXCHANGE_ADAPTERS.find((a) => a.id === id);
}

/** 尚未接入的平台（id 与向导平台词表的名字一致，接入时即为适配器 id） */
export const PLANNED_EXCHANGES: { id: string; displayName: string }[] = [
  { id: '币安', displayName: '币安 Binance' },
  { id: 'Gate.io', displayName: 'Gate.io' },
  { id: 'Kraken', displayName: 'Kraken' },
  { id: 'Bybit', displayName: 'Bybit' },
];

export * from './types';
