/**
 * 交易所账户「所属平台」存量回填（v0.8.3，一次性惰性迁移）。
 *
 * 背景：v0.8.3 起平台归属是一等字段 Account.platform；存量交易所账户没有这个字段，
 * 其中向导建的账户名字是合成名「交易所 · {平台} · {子账户} · {币种}」，平台信息其实在名里——
 * 首次打开新版时把能从名字解析出的平台回填进字段，解析不出的（手填名/股票路径）保持未标注，
 * 等用户在编辑表单里补。迁移只写 platform 一个字段：不动名字、余额、历史、updatedAt。
 * settings 标记位保证只跑一次；函数本身幂等（已有 platform 的跳过、标记在则直接返回）。
 * 回滚：platform 是可选附加字段，旧版本 App 读到会直接忽略，无需反向迁移。
 */
import { db as defaultDb, type MoneyDB } from '../db';
import { exchangePlatformOf } from './calc';

export const PLATFORM_BACKFILL_KEY = 'platformBackfilledV1';

/** 回填存量交易所账户的 platform 字段；返回实际回填的账户数（标记已在时返回 0）。 */
export async function backfillAccountPlatforms(d: MoneyDB = defaultDb, now = Date.now()): Promise<number> {
  if (await d.settings.get(PLATFORM_BACKFILL_KEY)) return 0;
  let filled = 0;
  await d.transaction('rw', [d.accounts, d.settings], async () => {
    const accounts = await d.accounts.where('categoryId').equals('exchange').toArray();
    for (const a of accounts) {
      if (a.platform && a.platform.trim()) continue;
      const p = exchangePlatformOf(a.name);
      if (p) {
        await d.accounts.put({ ...a, platform: p });
        filled++;
      }
    }
    await d.settings.put({ key: PLATFORM_BACKFILL_KEY, value: true, updatedAt: now });
  });
  return filled;
}
