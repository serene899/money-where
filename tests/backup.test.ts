import { beforeEach, describe, expect, it } from 'vitest';
import { loadAll, type MoneyDB } from '../src/db';
import { applyImport, decodeBackupBytes, exportBackup, parseBackup, previewImport, TRUNCATED_CHECKSUM_WARNING } from '../src/lib/backup';
import { addCashflow, addCategory, archiveAccount, createAccount, recordBalance, setFxRate, setSetting, updateAccount } from '../src/lib/repo';
import { DAY, freshDb, T0 } from './helpers';

let src: MoneyDB;
async function seed(d: MoneyDB) {
  const cat = await addCategory('虚构公积金', d, T0);
  const a = await createAccount({ name: '虚构银行卡', categoryId: 'bank', currency: 'CNY', balance: '1000.01' }, d, T0);
  const b = await createAccount({ name: '虚构美元账户', categoryId: 'stock', currency: 'USD', balance: '50' }, d, T0);
  const c = await createAccount({ name: '虚构公积金账户', categoryId: cat.id, currency: 'CNY', balance: '300' }, d, T0);
  await recordBalance(a.id, { balance: '900' }, d, T0 + DAY);
  await updateAccount(b.id, { note: '测试备注' }, d, T0 + DAY);
  await archiveAccount(c.id, d, T0 + 2 * DAY);
  await setFxRate({ currency: 'USD', quote: 'CNY', rate: '7.1', rateAt: T0 }, d, T0);
  await addCashflow({ direction: 'income', amount: '88.8', currency: 'CNY', title: '虚构收入', occurredAt: T0 }, d, T0);
  await setSetting('baseCurrency', 'CNY', d, T0);
  return { a, b, c };
}
const strip = (x: Awaited<ReturnType<typeof loadAll>>) => JSON.parse(JSON.stringify(x));

beforeEach(async () => {
  src = await freshDb();
  await seed(src);
});

describe('导出', () => {
  it('完整备份包含所有表、版本与计数', async () => {
    const b = await exportBackup(src, T0);
    expect(b.app).toBe('lifeos.money-where');
    expect(b.kind).toBe('full-backup');
    expect(b.schemaVersion).toBe(1);
    expect(b.exportedAt).toMatch(/\+08:00$/);
    expect(b.counts).toMatchObject({ categories: 10, accounts: 3, balanceRecords: 4, cashflows: 1, fxRates: 1, settings: 1 });
    expect(b.counts.accountEvents).toBe(5); // 3 create + note_change + archive
  });
});

describe('恢复', () => {
  it('覆盖恢复到空库：数据完全一致（往返）', async () => {
    const json = JSON.stringify(await exportBackup(src, T0));
    const p = parseBackup(json);
    expect(p.ok).toBe(true);
    const dst = await freshDb();
    if (p.ok) await applyImport(p.backup, 'replace', dst);
    expect(strip(await loadAll(dst))).toEqual(strip(await loadAll(src)));
  });

  it('合并导入幂等：重复导入同一文件不产生重复', async () => {
    const backup = await exportBackup(src, T0);
    const dst = await freshDb();
    await createAccount({ name: '目标库已有账户', categoryId: 'cash', currency: 'CNY', balance: '1' }, dst, T0);
    const p1 = await previewImport(backup, dst);
    expect(p1.accounts).toMatchObject({ incoming: 3, added: 3 });
    expect(p1.categories).toMatchObject({ incoming: 10, added: 1 }); // 9 个内置分类 ID 相同
    await applyImport(backup, 'merge', dst);
    const after1 = strip(await loadAll(dst));
    const p2 = await previewImport(backup, dst);
    expect(p2.accounts).toMatchObject({ added: 0, identical: 3 });
    expect(p2.balanceRecords).toMatchObject({ added: 0, identical: 4 });
    await applyImport(backup, 'merge', dst);
    expect(strip(await loadAll(dst))).toEqual(after1);
    expect(after1.accounts).toHaveLength(4);
    expect(after1.balanceRecords).toHaveLength(5);
  });

  it('合并时同 ID 记录取更新时间较新的版本，不可变的历史记录保留本地', async () => {
    const backup = await exportBackup(src, T0);
    const dst = await freshDb();
    await applyImport(backup, 'replace', dst);
    const acc = backup.data.accounts.find((x) => x.name === '虚构银行卡')!;
    await updateAccount(acc.id, { name: '本地改名' }, dst, T0 + 10 * DAY); // 本地更新
    await applyImport(backup, 'merge', dst); // 旧文件
    expect((await dst.accounts.get(acc.id))!.name).toBe('本地改名');
    const newer = structuredClone(backup);
    newer.data.accounts.find((x) => x.id === acc.id)!.name = '文件更新';
    newer.data.accounts.find((x) => x.id === acc.id)!.updatedAt = T0 + 20 * DAY;
    newer.data.balanceRecords[0].balance = '123456'; // 不可变记录被篡改也不会覆盖本地
    const p = await previewImport(newer, dst);
    expect(p.accounts.updated).toBe(1);
    await applyImport(newer, 'merge', dst);
    expect((await dst.accounts.get(acc.id))!.name).toBe('文件更新');
    expect((await dst.balanceRecords.get(backup.data.balanceRecords[0].id))!.balance).toBe(backup.data.balanceRecords[0].balance);
  });

  it('导入后当前余额由历史重新推导', async () => {
    const backup = structuredClone(await exportBackup(src, T0));
    const acc = backup.data.accounts.find((x) => x.name === '虚构银行卡')!;
    acc.balance = '999999'; // 与历史不一致的派生字段
    const dst = await freshDb();
    await applyImport(backup, 'replace', dst);
    expect((await dst.accounts.get(acc.id))!.balance).toBe('900');
  });

  it('容忍 UTF-8 BOM 与首尾空白（iOS 分享文件常见）', async () => {
    const raw = JSON.stringify(await exportBackup(src, T0));
    const bommed = '\uFEFF' + raw + '\n';
    const p = parseBackup(bommed);
    expect(p.ok).toBe(true);
    if (p.ok) expect(p.backup.app).toBe('lifeos.money-where');
  });

  it('拒绝非法或不匹配的文件', async () => {
    expect(parseBackup('not json').ok).toBe(false);
    expect(parseBackup({ app: 'other' }).ok).toBe(false);
    const b = structuredClone(await exportBackup(src, T0));
    b.schemaVersion = 99;
    expect(parseBackup(b).ok).toBe(false);
    const c = structuredClone(await exportBackup(src, T0));
    c.data.balanceRecords[0].balance = '1.2.3';
    const r = parseBackup(c);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.join()).toContain('不是合法金额');
    const e = structuredClone(await exportBackup(src, T0));
    e.data.balanceRecords[0].accountId = 'missing';
    expect(parseBackup(e).ok).toBe(false);
    const f = structuredClone(await exportBackup(src, T0));
    f.data.accounts.push({ ...f.data.accounts[0] });
    expect(parseBackup(f).ok).toBe(false);
  });
});

describe('导入全程单事务（v0.8.1，Bug-2 回归）', () => {
  it('导入中途失败 → 整笔回滚，目标库保持导入前状态一字不变', async () => {
    const backup = structuredClone(await exportBackup(src, T0));
    // 绕过 parseBackup 直接构造「写到一半必然失败」的备份：accounts 里有重复主键，bulkAdd 中途抛错
    backup.data.accounts.push({ ...backup.data.accounts[0] });
    const dst = await freshDb();
    await createAccount({ name: '导入前已有账户', categoryId: 'cash', currency: 'CNY', balance: '42' }, dst, T0);
    const before = strip(await loadAll(dst));
    await expect(applyImport(backup, 'replace', dst)).rejects.toThrow();
    expect(strip(await loadAll(dst))).toEqual(before); // 主体写入与修正同事务：失败即全回滚
  });

  it('合并模式中途失败同样回滚', async () => {
    const backup = structuredClone(await exportBackup(src, T0));
    // 绕过 parse 层：塞一行缺主键的账户，合并写入走到它时必然失败（前面的分类等表此时已写入，必须靠事务回滚）
    backup.data.accounts.push({ ...backup.data.accounts[0], id: undefined as never });
    const dst = await freshDb();
    await createAccount({ name: '导入前已有账户', categoryId: 'cash', currency: 'CNY', balance: '42' }, dst, T0);
    const before = strip(await loadAll(dst));
    await expect(applyImport(backup, 'merge', dst)).rejects.toThrow();
    expect(strip(await loadAll(dst))).toEqual(before);
  });

  it('导入的两步修正与主体写入同事务完成：缺失的内置分类被补回、派生余额按记录重算', async () => {
    const backup = structuredClone(await exportBackup(src, T0));
    // 备份里删掉内置分类「微信」（无账户引用它），且把一个账户的派生余额改坏
    backup.data.categories = backup.data.categories.filter((c) => c.id !== 'wechat');
    const acc = backup.data.accounts.find((x) => x.name === '虚构银行卡')!;
    acc.balance = '888888';
    const dst = await freshDb();
    await applyImport(backup, 'replace', dst);
    // 修正一：内置分类在同一事务内补回（旧实现在事务外，失败时会缺失）
    expect((await dst.categories.get('wechat'))?.name).toBe('微信');
    // 修正二：余额按余额记录重算（虚构银行卡最终记录为 900）
    expect((await dst.accounts.get(acc.id))!.balance).toBe('900');
  });
});

describe('platform 字段的备份往返（v0.8.3）', () => {
  it('导出→恢复保留 platform', async () => {
    const s2 = await freshDb();
    const a = await createAccount({ name: '交易所 · Nevertheless · 现货 · USD', categoryId: 'exchange', currency: 'USD', balance: '10', platform: 'Nevertheless' }, s2, T0);
    const json = JSON.stringify(await exportBackup(s2, T0));
    expect(json).toContain('"platform":"Nevertheless"');
    const p = parseBackup(json);
    expect(p.ok).toBe(true);
    const dst = await freshDb();
    if (p.ok) await applyImport(p.backup, 'replace', dst);
    expect((await dst.accounts.get(a.id))!.platform).toBe('Nevertheless');
  });
  it('旧备份（无 platform 字段）可正常校验与恢复', async () => {
    const s2 = await freshDb();
    const a = await createAccount({ name: '交易所 · OKX · 现货 · BTC', categoryId: 'exchange', currency: 'BTC', balance: '0.5', platform: 'OKX' }, s2, T0);
    const parsed = JSON.parse(JSON.stringify(await exportBackup(s2, T0))) as { data: { accounts: Record<string, unknown>[] } } & Record<string, unknown>;
    for (const row of parsed.data.accounts) delete row.platform;
    delete parsed.checksum; // 真实的旧备份没有 checksum 字段（v0.9.2 才有）；保留它再删字段属于篡改、应被拒
    const p = parseBackup(JSON.stringify(parsed));
    expect(p.ok).toBe(true);
    const dst = await freshDb();
    if (p.ok) await applyImport(p.backup, 'replace', dst);
    expect((await dst.accounts.get(a.id))!.platform).toBeUndefined();
  });
  it('platform 类型不对（数字）会被校验拦下', async () => {
    const s2 = await freshDb();
    await createAccount({ name: '交易所 · OKX · 现货 · BTC', categoryId: 'exchange', currency: 'BTC', balance: '0.5', platform: 'OKX' }, s2, T0);
    const parsed = JSON.parse(JSON.stringify(await exportBackup(s2, T0))) as { data: { accounts: Record<string, unknown>[] } };
    parsed.data.accounts[0].platform = 123;
    expect(parseBackup(JSON.stringify(parsed)).ok).toBe(false);
  });
});

describe('结尾 checksum 被截断的修复 + 文件解码（v0.13.10）', () => {
  /** 模拟用户截图：粘贴内容停在 `"checksum": "`，校验码和结尾 } 都没进来 */
  const cutAtChecksumOpen = (raw: string) => {
    const i = raw.lastIndexOf('"checksum"');
    expect(i).toBeGreaterThan(0);
    return raw.slice(0, raw.indexOf('"', i + '"checksum"'.length) + 1);
  };

  it('停在 "checksum": " 的粘贴内容：可解析，按无校验信息处理并给出截断警告', async () => {
    const raw = JSON.stringify(await exportBackup(src, T0), null, 2);
    const cut = cutAtChecksumOpen(raw);
    expect(cut.endsWith('"checksum": "')).toBe(true);
    const p = parseBackup(cut);
    expect(p.ok).toBe(true);
    if (p.ok) {
      expect(p.hasChecksum).toBe(false);
      expect(p.warnings).toContain(TRUNCATED_CHECKSUM_WARNING);
      expect(p.backup.data.accounts.length).toBe(3);
    }
  });

  it('checksum 值只贴了一半（无闭合引号）也可解析', async () => {
    const raw = JSON.stringify(await exportBackup(src, T0), null, 2);
    const cut = cutAtChecksumOpen(raw) + 'ab12';
    const p = parseBackup(cut);
    expect(p.ok).toBe(true);
    if (p.ok) expect(p.hasChecksum).toBe(false);
  });

  it('其他截断不修复：数据中途截断、checksum 已闭合但缺 }', async () => {
    const raw = JSON.stringify(await exportBackup(src, T0), null, 2);
    expect(parseBackup(raw.slice(0, Math.floor(raw.length / 2))).ok).toBe(false);
    const i = raw.lastIndexOf('"checksum"');
    const noBrace = raw.slice(0, raw.lastIndexOf('}'));
    expect(noBrace.slice(i)).toMatch(/"checksum": "[0-9a-f]{64}"\s*$/);
    expect(parseBackup(noBrace).ok).toBe(false);
  });

  it('截断修复不放过被改过的内容：计数不一致仍拒绝', async () => {
    const b = structuredClone(await exportBackup(src, T0));
    b.counts.accounts += 1;
    const cut = cutAtChecksumOpen(JSON.stringify(b, null, 2));
    expect(parseBackup(cut).ok).toBe(false);
  });

  it('decodeBackupBytes：UTF-8 / UTF-8 BOM / UTF-16 LE BOM / UTF-16 BE BOM', async () => {
    const raw = JSON.stringify(await exportBackup(src, T0), null, 2);
    const utf8 = new TextEncoder().encode(raw);
    const utf8bom = new Uint8Array([0xef, 0xbb, 0xbf, ...utf8]);
    const le = new Uint8Array(2 + raw.length * 2);
    le[0] = 0xff;
    le[1] = 0xfe;
    const be = new Uint8Array(2 + raw.length * 2);
    be[0] = 0xfe;
    be[1] = 0xff;
    for (let i = 0; i < raw.length; i++) {
      const c = raw.charCodeAt(i);
      le[2 + i * 2] = c & 0xff;
      le[3 + i * 2] = c >> 8;
      be[2 + i * 2] = c >> 8;
      be[3 + i * 2] = c & 0xff;
    }
    for (const buf of [utf8, utf8bom, le, be]) {
      const text = decodeBackupBytes(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer);
      expect(text).toBe(raw);
      expect(parseBackup(text).ok).toBe(true);
    }
  });

  it('持仓缺少定投计划字段（导出原样）时，完整备份的 checksum 仍通过；被改动仍拒绝', async () => {
    const b = structuredClone(await exportBackup(src, T0));
    // 模拟用户真实备份：持仓没有 plan* 字段（记录在定投计划功能之前创建、之后未改过）
    const accId = b.data.accounts[0].id;
    b.data.fundHoldings.push({
      id: 'fh-legacy-1', accountId: accId, code: '161725', name: '虚构指数基金', shares: '100', costAmount: '100', boughtAt: '', channel: '支付宝',
      lastNav: '', lastNavDate: '', lastChgPct: '', lastValue: '', lastSyncedAt: 0, createdAt: T0, updatedAt: T0,
    } as unknown as (typeof b.data.fundHoldings)[number]);
    b.counts.fundHoldings = b.data.fundHoldings.length;
    const raw = JSON.stringify(b, null, 2);
    // 重新按原文计算 checksum（模拟导出端原样写出）
    const { shaJcs } = await import('../src/lib/jcs');
    const parsed = JSON.parse(raw);
    parsed.checksum = shaJcs({ schemaVersion: parsed.schemaVersion, exportedAtMs: parsed.exportedAtMs, counts: parsed.counts, data: parsed.data });
    const p = parseBackup(JSON.stringify(parsed, null, 2));
    expect(p.ok).toBe(true);
    if (p.ok) expect(p.hasChecksum).toBe(true);
    // 截断版同样通过（无 checksum）
    const i = raw.lastIndexOf('"checksum"');
    const cut = JSON.stringify(parsed, null, 2);
    const j = cut.indexOf('"', cut.indexOf('"checksum"') + 10) + 1;
    expect(i).toBeGreaterThan(0);
    const q = parseBackup(cut.slice(0, j));
    expect(q.ok).toBe(true);
    // 改了内容但保留旧 checksum → 仍然拒绝
    const tampered = structuredClone(parsed);
    tampered.data.accounts[0].note = '被改过';
    expect(parseBackup(JSON.stringify(tampered)).ok).toBe(false);
  });
});
