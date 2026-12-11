import { beforeEach, describe, expect, it } from 'vitest';
import { loadAll, type MoneyDB } from '../src/db';
import {
  applyImportWithSnapshot,
  exportBackup,
  parseBackup,
  parsePreImportSnapshot,
  PRE_IMPORT_SNAPSHOT_KEY,
  previewImportDetails,
  shouldShowBackupReminder,
  undoLastImport,
  type BackupFile,
} from '../src/lib/backup';
import { getSetting } from '../src/lib/repo';
import { addCategory, createAccount, recordBalance, setFxRate, setSetting } from '../src/lib/repo';
import { DAY, freshDb, T0 } from './helpers';

/**
 * v0.9.2 备份安全专项（所有者验收口径）：
 * 篡改四类（内容改/记录删/金额改/版本异常）必须被拒；无 checksum 的旧备份放行但标注；
 * 导入 → 撤销导入后逐表逐行与导入前深比对一致；导出不携带撤销快照。
 */
let src: MoneyDB;
async function seed(d: MoneyDB) {
  const cat = await addCategory('虚构公积金', d, T0);
  const a = await createAccount({ name: '虚构银行卡', categoryId: 'bank', currency: 'CNY', balance: '1000.01' }, d, T0);
  await createAccount({ name: '虚构美元账户', categoryId: 'stock', currency: 'USD', balance: '50' }, d, T0);
  await createAccount({ name: '虚构公积金账户', categoryId: cat.id, currency: 'CNY', balance: '300' }, d, T0);
  await recordBalance(a.id, { balance: '900' }, d, T0 + DAY);
  await setFxRate({ currency: 'USD', quote: 'CNY', rate: '7.1', rateAt: T0 }, d, T0);
  await setSetting('baseCurrency', 'CNY', d, T0);
  return { a };
}
const strip = (x: Awaited<ReturnType<typeof loadAll>>) => JSON.parse(JSON.stringify(x));
const tampered = async (fn: (b: BackupFile) => void) => {
  const b = structuredClone(await exportBackup(src, T0));
  fn(b);
  return parseBackup(JSON.stringify(b));
};

beforeEach(async () => {
  src = await freshDb();
  await seed(src);
});

describe('完整性校验与版本识别（第一批 1/3、B-1、B-2）', () => {
  it('新导出的备份带 checksum / appVersion / dbVersion，未改动时校验通过', async () => {
    const b = await exportBackup(src, T0);
    expect(b.checksum).toMatch(/^[0-9a-f]{64}$/);
    expect(b.appVersion).toBe('0.13.12');
    expect(b.dbVersion).toBe(2);
    expect(b.schemaVersion).toBe(1); // 不升：保旧版 App 恢复新备份的兼容
    const p = parseBackup(JSON.stringify(b));
    expect(p.ok).toBe(true);
    if (p.ok) {
      expect(p.hasChecksum).toBe(true);
      expect(p.warnings).toEqual([]);
    }
  });

  it('篡改一：内容被改（账户名）→ checksum 不符，拒绝', async () => {
    const p = await tampered((b) => {
      b.data.accounts[0].name = '被改过的名字';
    });
    expect(p.ok).toBe(false);
    if (!p.ok) expect(p.errors.join()).toContain('完整性校验失败');
  });

  it('篡改二：记录被删（删一条余额记录）→ 拒绝（counts 与 checksum 双重发现）', async () => {
    const p = await tampered((b) => {
      b.data.balanceRecords.splice(0, 1);
    });
    expect(p.ok).toBe(false);
    if (!p.ok) expect(p.errors.join()).toMatch(/计数不一致|完整性校验失败/);
  });

  it('篡改三：金额被改（余额 900 → 999999）→ checksum 不符，拒绝', async () => {
    const p = await tampered((b) => {
      b.data.accounts[0].balance = '999999';
    });
    expect(p.ok).toBe(false);
    if (!p.ok) expect(p.errors.join()).toContain('完整性校验失败');
  });

  it('篡改四：版本异常（schemaVersion 改成 2）→ 明确拒绝；0 / -1 / 0.5 同样拒绝（B-2）', async () => {
    for (const v of [2, 0, -1, 0.5]) {
      const p = await tampered((b) => {
        b.schemaVersion = v;
      });
      expect(p.ok).toBe(false);
      if (!p.ok) expect(p.errors.join()).toContain('备份版本异常');
    }
  });

  it('B-1：只改 counts（声明行数与实际不符）→ 拒绝', async () => {
    const p = await tampered((b) => {
      b.counts.accounts += 1;
    });
    expect(p.ok).toBe(false);
    if (!p.ok) expect(p.errors.join()).toContain('计数不一致');
  });

  it('旧备份（无 checksum / appVersion / dbVersion）放行，但标注无校验信息', async () => {
    const b = structuredClone(await exportBackup(src, T0)) as unknown as Record<string, unknown>;
    delete b.checksum;
    delete b.appVersion;
    delete b.dbVersion;
    const p = parseBackup(JSON.stringify(b));
    expect(p.ok).toBe(true);
    if (p.ok) expect(p.hasChecksum).toBe(false);
  });

  it('未来版本备份给出明确警告（dbVersion 更高 / appVersion 更高），不静默', async () => {
    const p1 = await tampered((b) => {
      b.dbVersion = 99; // dbVersion 不在 checksum 覆盖范围内，可直接改
    });
    expect(p1.ok).toBe(true);
    if (p1.ok) expect(p1.warnings.join()).toContain('dbVersion 99');
    const p2 = await tampered((b) => {
      b.appVersion = '9.9.9';
    });
    expect(p2.ok).toBe(true);
    if (p2.ok) expect(p2.warnings.join()).toContain('v9.9.9');
  });
});

describe('导入前自动备份与撤销（第一批 2）', () => {
  it('往返：导入后数据变了，撤销导入后逐表逐行与导入前深比对一致，快照被清除', async () => {
    const dst = await freshDb();
    await createAccount({ name: '导入前已有账户', categoryId: 'cash', currency: 'CNY', balance: '42' }, dst, T0);
    await setSetting('baseCurrency', 'CNY', dst, T0);
    const before = strip(await loadAll(dst));

    const backup = await exportBackup(src, T0);
    await applyImportWithSnapshot(backup, 'merge', '虚构备份文件.json', dst, T0 + DAY);
    const mid = strip(await loadAll(dst));
    expect(mid).not.toEqual(before); // 导入确实改变了数据
    const snap = parsePreImportSnapshot(await getSetting(PRE_IMPORT_SNAPSHOT_KEY, null, dst));
    expect(snap).not.toBeNull();
    expect(snap!.sourceName).toBe('虚构备份文件.json');

    const undone = await undoLastImport(dst);
    expect(undone.sourceName).toBe('虚构备份文件.json');
    expect(strip(await loadAll(dst))).toEqual(before); // 逐表逐行一致
    expect(await getSetting(PRE_IMPORT_SNAPSHOT_KEY, null, dst)).toBeNull(); // 快照已清除
  });

  it('覆盖模式导入同样可撤销', async () => {
    const dst = await freshDb();
    await createAccount({ name: '将被覆盖的账户', categoryId: 'cash', currency: 'CNY', balance: '7' }, dst, T0);
    const before = strip(await loadAll(dst));
    await applyImportWithSnapshot(await exportBackup(src, T0), 'replace', 'x.json', dst, T0 + DAY);
    expect((await loadAll(dst)).accounts.some((a) => a.name === '将被覆盖的账户')).toBe(false);
    await undoLastImport(dst);
    expect(strip(await loadAll(dst))).toEqual(before);
  });

  it('没有快照时撤销报错，不改动数据', async () => {
    const dst = await freshDb();
    await createAccount({ name: '原样账户', categoryId: 'cash', currency: 'CNY', balance: '7' }, dst, T0);
    const before = strip(await loadAll(dst));
    await expect(undoLastImport(dst)).rejects.toThrow('没有可撤销的导入');
    expect(strip(await loadAll(dst))).toEqual(before);
  });

  it('导出备份不携带撤销快照（防套娃）', async () => {
    const dst = await freshDb();
    await applyImportWithSnapshot(await exportBackup(src, T0), 'merge', 'x.json', dst, T0 + DAY);
    expect(parsePreImportSnapshot(await getSetting(PRE_IMPORT_SNAPSHOT_KEY, null, dst))).not.toBeNull();
    const out = await exportBackup(dst, T0 + 2 * DAY);
    expect(out.data.settings.some((s) => s.key === PRE_IMPORT_SNAPSHOT_KEY)).toBe(false);
    expect(parseBackup(JSON.stringify(out)).ok).toBe(true);
  });

  it('导入中途失败：整笔回滚且不留下撤销快照（第一批 5 的回归锁定）', async () => {
    const bad = structuredClone(await exportBackup(src, T0));
    bad.data.accounts.push({ ...bad.data.accounts[0] }); // 重复主键：bulkAdd 中途必然失败
    const dst = await freshDb();
    await createAccount({ name: '导入前已有账户', categoryId: 'cash', currency: 'CNY', balance: '42' }, dst, T0);
    const before = strip(await loadAll(dst));
    await expect(applyImportWithSnapshot(bad, 'replace', 'bad.json', dst, T0 + DAY)).rejects.toThrow();
    expect(strip(await loadAll(dst))).toEqual(before);
    expect(await getSetting(PRE_IMPORT_SNAPSHOT_KEY, null, dst)).toBeNull();
  });
});

describe('恢复预览补全（第一批 4）', () => {
  it('覆盖模式列出本机将消失的行数；余额对照列出将被更新的账户', async () => {
    const dst = await freshDb();
    const local = await createAccount({ name: '本机独有账户', categoryId: 'cash', currency: 'CNY', balance: '42' }, dst, T0);
    const backup = await exportBackup(src, T0);
    // 让备份里的「虚构银行卡」与本机同 ID 账户余额不同：直接在本机建一个同 ID 账户
    const shared = backup.data.accounts.find((a) => a.name === '虚构银行卡')!;
    await dst.accounts.put({ ...shared, balance: '1', updatedAt: T0 - DAY });
    const det = await previewImportDetails(backup, 'replace', dst);
    expect(det.disappearing.accounts).toBeGreaterThanOrEqual(1); // 本机独有账户将消失
    expect(det.balanceChangeCount).toBe(1);
    expect(det.balanceChanges[0]).toMatchObject({ name: '虚构银行卡', before: '1', after: shared.balance });
    expect(local.name).toBe('本机独有账户');
  });
});

describe('备份提醒判定（第一批 8）', () => {
  const base = { hasAccounts: true, lastBackupAt: null as number | null, snoozedUntil: null as number | null, latestActivityAt: T0 };
  it('从未备份 → 提醒', () => {
    expect(shouldShowBackupReminder(base, T0)).toBe(true);
  });
  it('关闭后 7 天内（snooze 未到）→ 不提醒', () => {
    expect(shouldShowBackupReminder({ ...base, snoozedUntil: T0 + 7 * DAY }, T0 + DAY)).toBe(false);
    expect(shouldShowBackupReminder({ ...base, snoozedUntil: T0 + 7 * DAY }, T0 + 8 * DAY)).toBe(true);
  });
  it('距上次备份 >30 天且其后有新记录 → 提醒；无新记录 → 不提醒', () => {
    expect(shouldShowBackupReminder({ ...base, lastBackupAt: T0, latestActivityAt: T0 + 31 * DAY }, T0 + 31 * DAY)).toBe(true);
    expect(shouldShowBackupReminder({ ...base, lastBackupAt: T0, latestActivityAt: T0 - DAY }, T0 + 31 * DAY)).toBe(false);
  });
  it('30 天内备份过 → 不提醒；没有账户 → 不提醒', () => {
    expect(shouldShowBackupReminder({ ...base, lastBackupAt: T0, latestActivityAt: T0 + 10 * DAY }, T0 + 10 * DAY)).toBe(false);
    expect(shouldShowBackupReminder({ ...base, hasAccounts: false }, T0)).toBe(false);
  });
});
