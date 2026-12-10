/**
 * 完整备份导出 / 恢复。
 * - 文件为 JSON，带 app 标识与 schemaVersion；
 * - 恢复前校验 + 预览；支持「合并」与「覆盖」两种模式；
 * - 以记录 ID 去重，同一文件重复导入结果不变（幂等）。
 */
import { ALL_TABLES, ensureBuiltinCategoriesWithin, loadAll, type AllData, type MoneyDB, type TableName, db as defaultDb } from '../db';
import { compareDecimal, isValidDecimal } from './decimal';
import { shaJcs } from './jcs';
import { APP_VERSION } from './lifeos';
import { EXCHANGE_CREDENTIALS_PREFIX } from './exchanges/sync';
import { getSetting, recomputeAllAccountsWithin, setSetting } from './repo';
import { toIsoWithOffset } from './time';

export const BACKUP_APP = 'lifeos.money-where';
export const BACKUP_KIND = 'full-backup';
export const BACKUP_SCHEMA_VERSION = 1;
/** 备份生成时的数据库版本（Dexie verno；v0.9.2 时为 2）。只作识别用，schemaVersion 仍保持 1 以便旧版 App 恢复新备份 */
export const BACKUP_DB_VERSION = 2;
/** 导入前自动备份在 settings 中的键：只留最近 1 份；导出备份时剔除（避免备份套备份） */
export const PRE_IMPORT_SNAPSHOT_KEY = 'preImportSnapshot';
export const LAST_BACKUP_AT_KEY = 'lastBackupAt';
export const BACKUP_REMINDER_SNOOZE_KEY = 'backupReminderSnoozedUntil';

export interface BackupFile {
  app: typeof BACKUP_APP;
  kind: typeof BACKUP_KIND;
  schemaVersion: number;
  exportedAt: string;
  exportedAtMs: number;
  counts: Record<TableName, number>;
  data: AllData;
  /** 生成备份的 App 版本（v0.9.2 起；旧备份无此字段） */
  appVersion?: string;
  /** 生成备份时的数据库版本（v0.9.2 起；旧备份无此字段） */
  dbVersion?: number;
  /** 完整性校验（v0.9.2 起）：对 { schemaVersion, exportedAtMs, counts, data } 的 JCS 规范化 SHA-256；旧备份无此字段 */
  checksum?: string;
}

/** checksum 的计算口径：只覆盖内容字段，不含 app/kind 与版本识别字段本身 */
function backupChecksumOf(parts: { schemaVersion: number; exportedAtMs: number; counts: unknown; data: unknown }): string {
  return shaJcs({ schemaVersion: parts.schemaVersion, exportedAtMs: parts.exportedAtMs, counts: parts.counts, data: parts.data });
}

export function buildBackup(data: AllData, now = Date.now()): BackupFile {
  const counts = Object.fromEntries(ALL_TABLES.map((t) => [t, data[t].length])) as Record<TableName, number>;
  const base: Omit<BackupFile, 'checksum'> = { app: BACKUP_APP, kind: BACKUP_KIND, schemaVersion: BACKUP_SCHEMA_VERSION, exportedAt: toIsoWithOffset(now), exportedAtMs: now, counts, data, appVersion: APP_VERSION, dbVersion: BACKUP_DB_VERSION };
  return { ...base, checksum: backupChecksumOf(base) };
}

export async function exportBackup(d: MoneyDB = defaultDb, now = Date.now()): Promise<BackupFile> {
  const data = await loadAll(d);
  // 导入前自动备份不随导出走（否则撤销快照会被写进每一份新备份、层层套娃）；
  // 交易所凭证是本机密钥，绝不进任何备份文件（v0.10.0）：按 `exchange.credentials.` 前缀
  // 整体剔除，覆盖全部已接入与未来平台——持仓缓存/同步状态无敏感信息，可随备份走。
  data.settings = data.settings.filter((s) => s.key !== PRE_IMPORT_SNAPSHOT_KEY && !s.key.startsWith(EXCHANGE_CREDENTIALS_PREFIX));
  return buildBackup(data, now);
}

export function backupFileName(now = Date.now()): string {
  return `钱在哪-备份-${toIsoWithOffset(now).slice(0, 19).replace(/[:T]/g, '-')}.json`;
}

// ---------- 校验 ----------
type Check = (r: Record<string, unknown>) => string | null;
const str = (k: string): Check => (r) => (typeof r[k] === 'string' ? null : `${k} 应为字符串`);
const nestr = (k: string): Check => (r) => (typeof r[k] === 'string' && (r[k] as string).length > 0 ? null : `${k} 不能为空`);
const num = (k: string): Check => (r) => (typeof r[k] === 'number' && Number.isFinite(r[k]) ? null : `${k} 应为数字时间戳`);
const numOrNull = (k: string): Check => (r) => (r[k] === null || (typeof r[k] === 'number' && Number.isFinite(r[k])) ? null : `${k} 应为数字或 null`);
const strOrNull = (k: string): Check => (r) => (r[k] === null || typeof r[k] === 'string' ? null : `${k} 应为字符串或 null`);
/** 可选字符串：字段缺失（旧备份）或为字符串均可 */
const strOpt = (k: string): Check => (r) => (r[k] === undefined || typeof r[k] === 'string' ? null : `${k} 应为字符串`);
const dec = (k: string): Check => (r) => (typeof r[k] === 'string' && isValidDecimal(r[k] as string) ? null : `${k} 不是合法金额`);
const bool = (k: string): Check => (r) => (typeof r[k] === 'boolean' ? null : `${k} 应为布尔值`);
const oneOf = (k: string, vals: string[]): Check => (r) => (vals.includes(r[k] as string) ? null : `${k} 取值不合法`);
/** 可空金额：'' 表示未填写/未同步，否则必须是合法金额 */
const decOrEmpty = (k: string): Check => (r) => (typeof r[k] === 'string' && ((r[k] as string) === '' || isValidDecimal(r[k] as string)) ? null : `${k} 不是合法金额`);
const fundCode = (k: string): Check => (r) => (typeof r[k] === 'string' && /^\d{6}$/.test(r[k] as string) ? null : `${k} 应为 6 位数字基金代码`);
/** 日期或空：'' 表示未同步，否则 YYYY-MM-DD */
const dayOrEmpty = (k: string): Check => (r) => (typeof r[k] === 'string' && ((r[k] as string) === '' || /^\d{4}-\d{2}-\d{2}$/.test(r[k] as string)) ? null : `${k} 应为 YYYY-MM-DD 或空`);
/** 可选日期：字段缺失（旧备份）、'' 或 YYYY-MM-DD 均可 */
const dayOrEmptyOpt = (k: string): Check => (r) => (r[k] === undefined || (typeof r[k] === 'string' && ((r[k] as string) === '' || /^\d{4}-\d{2}-\d{2}$/.test(r[k] as string))) ? null : `${k} 应为 YYYY-MM-DD 或空`);
/** 涨跌幅 % 或空：'' 表示未知，否则为合法十进制（如 '0.32'/'-0.76'） */
const pctOrEmpty = decOrEmpty;
/** 可选定投周期（v0.7.0）：字段缺失（旧备份）、''、'weekday'、'weekly'、'monthly' 均可 */
const planCycleOpt = (k: string): Check => (r) => (r[k] === undefined || r[k] === '' || r[k] === 'weekday' || r[k] === 'weekly' || r[k] === 'monthly' ? null : `${k} 取值不合法`);
/** 可选定投日：字段缺失可，否则须为 0–28 的整数 */
const planDayOpt = (k: string): Check => (r) => (r[k] === undefined || (typeof r[k] === 'number' && Number.isInteger(r[k]) && (r[k] as number) >= 0 && (r[k] as number) <= 28) ? null : `${k} 应为 0–28 的整数`);
/** 可选金额：字段缺失、'' 或合法金额 */
const decOrEmptyOpt = (k: string): Check => (r) => (r[k] === undefined || (typeof r[k] === 'string' && ((r[k] as string) === '' || isValidDecimal(r[k] as string))) ? null : `${k} 不是合法金额`);

const SCHEMA: Record<TableName, { key: string; checks: Check[] }> = {
  categories: { key: 'id', checks: [nestr('id'), nestr('name'), bool('builtin'), num('order'), num('createdAt'), num('updatedAt')] },
  accounts: { key: 'id', checks: [nestr('id'), nestr('name'), nestr('categoryId'), nestr('currency'), dec('balance'), num('balanceUpdatedAt'), str('note'), num('createdAt'), num('updatedAt'), numOrNull('archivedAt'), strOpt('platform'), strOpt('syncSource')] },
  balanceRecords: { key: 'id', checks: [nestr('id'), nestr('accountId'), nestr('currency'), dec('balance'), dec('previousBalance'), dec('delta'), oneOf('kind', ['initial', 'update']), num('recordedAt'), num('createdAt'), str('note')] },
  accountEvents: { key: 'id', checks: [nestr('id'), nestr('accountId'), oneOf('type', ['create', 'rename', 'category_change', 'note_change', 'archive', 'restore']), strOrNull('from'), strOrNull('to'), num('at')] },
  cashflows: { key: 'id', checks: [nestr('id'), oneOf('direction', ['income', 'expense']), dec('amount'), nestr('currency'), str('title'), strOrNull('accountId'), str('note'), num('occurredAt'), num('createdAt'), num('updatedAt'), numOrNull('voidedAt')] },
  fxRates: { key: 'id', checks: [nestr('id'), nestr('currency'), nestr('quote'), dec('rate'), num('rateAt'), str('source'), num('createdAt'), num('updatedAt')] },
  settings: { key: 'key', checks: [nestr('key'), num('updatedAt')] },
  fundHoldings: {
    key: 'id',
    checks: [
      nestr('id'),
      nestr('accountId'),
      fundCode('code'),
      str('name'),
      dec('shares'),
      decOrEmpty('costAmount'),
      dayOrEmptyOpt('boughtAt'),
      planCycleOpt('planCycle'),
      planDayOpt('planDay'),
      decOrEmptyOpt('planAmount'),
      dayOrEmptyOpt('planSetAt'),
      dayOrEmptyOpt('planLastApplied'),
      oneOf('channel', ['支付宝', '理财通', '其他']),
      decOrEmpty('lastNav'),
      dayOrEmpty('lastNavDate'),
      pctOrEmpty('lastChgPct'),
      decOrEmpty('lastValue'),
      num('lastSyncedAt'),
      num('createdAt'),
      num('updatedAt'),
    ],
  },
};

/** 可变表：同 ID 冲突时取 updatedAt 较新者；其余为不可变表：已存在则保留本地 */
const MUTABLE: TableName[] = ['categories', 'accounts', 'cashflows', 'fxRates', 'settings', 'fundHoldings'];

export type ParseResult = { ok: true; backup: BackupFile; hasChecksum: boolean; warnings: string[] } | { ok: false; errors: string[] };

/** x.y.z 形式的版本比较：a > b 返回正数（只比较数字段，非数字段按 0） */
function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map((x) => parseInt(x, 10) || 0);
  const pb = b.split('.').map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/**
 * 读取备份文件内容（v0.13.10）：走 arrayBuffer，按 BOM 识别编码——
 * UTF-16 LE（FF FE）/ UTF-16 BE（FE FF）（iOS「文件」/「文本编辑」另存时偶见），否则按 UTF-8（UTF-8 BOM 一并去掉）。
 * 只做解码，不改内容。
 */
export function decodeBackupBytes(buf: ArrayBuffer): string {
  const b = new Uint8Array(buf);
  if (b.length >= 2 && b[0] === 0xff && b[1] === 0xfe) return new TextDecoder('utf-16le').decode(b.subarray(2));
  if (b.length >= 2 && b[0] === 0xfe && b[1] === 0xff) return new TextDecoder('utf-16be').decode(b.subarray(2));
  return new TextDecoder('utf-8').decode(b).replace(/^﻿/, '');
}

export async function readBackupFileText(file: Blob): Promise<string> {
  return decodeBackupBytes(await file.arrayBuffer());
}

/**
 * v0.13.10：粘贴备份时，iOS 文本框/剪贴板偶发把结尾截断，停在未闭合的 checksum 值里
 * （如末尾是 `, "checksum": "`）。只针对这一种截断做修复：去掉这段不完整的末尾 checksum 属性，
 * 补上根对象的 `}`。其他任何截断一律不修。修复后的内容等同于「没有 checksum 的备份」。
 */
const TRUNCATED_CHECKSUM_TAIL = /,\s*"checksum"\s*:\s*"[0-9a-fA-F]*\s*$/;

function repairTruncatedChecksumTail(text: string): string | null {
  if (!TRUNCATED_CHECKSUM_TAIL.test(text)) return null;
  return text.replace(TRUNCATED_CHECKSUM_TAIL, '\n}');
}

export const TRUNCATED_CHECKSUM_WARNING = '备份结尾的完整性校验（checksum）被截断，已忽略；其余内容已完整读取并校验（行数计数仍会核对）。请尽量改用「选择备份文件」导入原始文件。';

export function parseBackup(input: string | unknown): ParseResult {
  let obj: unknown = input;
  let checksumTailCut = false;
  if (typeof input === 'string') {
    // iOS「分享/存到文件」有时会在 JSON 前写入 UTF-8 BOM；不剥掉会让 JSON.parse 直接失败，
    // 表现成「选了文件却上传不上去 / 无法导入」。顺带去掉首尾空白。
    const text = input.replace(/^﻿/, '').trim();
    if (!text) return { ok: false, errors: ['文件内容为空'] };
    try {
      obj = JSON.parse(text);
    } catch {
      const repaired = repairTruncatedChecksumTail(text);
      let parsed = false;
      if (repaired !== null) {
        try {
          obj = JSON.parse(repaired);
          parsed = true;
          checksumTailCut = true;
        } catch {
          parsed = false;
        }
      }
      if (!parsed) return { ok: false, errors: ['文件不是合法的 JSON（若刚从另一枚主屏幕图标导出，请用「选择备份文件」再试，或确认选的是 .json 完整备份）'] };
    }
  }
  const errors: string[] = [];
  const warnings: string[] = [];
  if (checksumTailCut) warnings.push(TRUNCATED_CHECKSUM_WARNING);
  const o = obj as Partial<BackupFile> | null;
  if (!o || typeof o !== 'object') return { ok: false, errors: ['文件内容为空'] };
  if (o.app !== BACKUP_APP) errors.push('不是「钱在哪」的备份文件（app 标识不符）');
  if (o.kind !== BACKUP_KIND) errors.push('不是完整备份文件（kind 不符；LIFEOS 事实导出文件不能用于恢复）');
  // B-2（v0.9.2）：schemaVersion 必须是整数且恰好等于当前支持值——0/-1/0.5/未来值一律拒绝。
  // 注意 schemaVersion 本身不升级（保持 1），这是为了让旧版 App 也能恢复新版导出的备份。
  if (typeof o.schemaVersion !== 'number' || !Number.isInteger(o.schemaVersion) || o.schemaVersion !== BACKUP_SCHEMA_VERSION)
    errors.push(`备份版本异常：schemaVersion 应为整数 ${BACKUP_SCHEMA_VERSION}，文件为 ${String(o.schemaVersion)}`);
  if (!o.data || typeof o.data !== 'object') errors.push('缺少 data');
  if (errors.length) return { ok: false, errors };
  // 版本识别（v0.9.2）：来自更高版本的备份不直接拒绝，但必须明确警告
  if (typeof o.dbVersion === 'number' && o.dbVersion > BACKUP_DB_VERSION)
    warnings.push(`此备份由更高数据库版本生成（dbVersion ${o.dbVersion}，当前 ${BACKUP_DB_VERSION}），可能包含当前版本不认识的数据，导入前请确认。`);
  if (typeof o.appVersion === 'string' && compareVersions(o.appVersion, APP_VERSION) > 0)
    warnings.push(`此备份由更新版本的「钱在哪」（v${o.appVersion}）生成，当前为 v${APP_VERSION}，导入前请确认。`);
  const data = o.data as AllData;
  // v0.13.10：checksum 必须按文件里的原样内容计算。下面会给旧持仓补默认字段（planCycle 等），
  // 若先补再算，导出时这些字段本来就缺失的合法备份会被误判为「checksum 不符」。
  const dataAsInFile: unknown = structuredClone(o.data);
  // v0.5.0 之前的旧备份没有 fundHoldings 表：按空数组处理，仍可恢复
  if ((data as unknown as Record<string, unknown>).fundHoldings === undefined) data.fundHoldings = [];
  // v0.6.0 之前的持仓没有 boughtAt 字段：补默认 ''，保证恢复后结构一致
  // v0.7.0 之前的持仓没有定投计划字段：补默认（未开启），同理
  if (Array.isArray(data.fundHoldings))
    data.fundHoldings.forEach((h) => {
      if (h && typeof h === 'object') {
        h.boughtAt ??= '';
        h.planCycle ??= '';
        h.planDay ??= 0;
        h.planAmount ??= '';
        h.planSetAt ??= '';
        h.planLastApplied ??= '';
      }
    });
  for (const t of ALL_TABLES) {
    const rows = (data as unknown as Record<string, unknown>)[t];
    if (!Array.isArray(rows)) {
      errors.push(`缺少表 ${t}`);
      continue;
    }
    const seen = new Set<string>();
    rows.forEach((row, i) => {
      if (!row || typeof row !== 'object') return void errors.push(`${t}[${i}] 不是对象`);
      for (const c of SCHEMA[t].checks) {
        const e = c(row as Record<string, unknown>);
        if (e) errors.push(`${t}[${i}]: ${e}`);
      }
      const k = (row as Record<string, unknown>)[SCHEMA[t].key] as string;
      if (seen.has(k)) errors.push(`${t}: 文件内 ID 重复 ${k}`);
      seen.add(k);
    });
  }
  if (!errors.length) {
    const accIds = new Set(data.accounts.map((a) => a.id));
    const catIds = new Set(data.categories.map((c) => c.id));
    data.accounts.forEach((a) => {
      if (!catIds.has(a.categoryId)) errors.push(`账户 ${a.name} 引用了不存在的分类`);
    });
    data.balanceRecords.forEach((r) => {
      if (!accIds.has(r.accountId)) errors.push(`余额记录 ${r.id} 引用了不存在的账户`);
    });
    data.accountEvents.forEach((e) => {
      if (!accIds.has(e.accountId)) errors.push(`账户事件 ${e.id} 引用了不存在的账户`);
    });
    data.fundHoldings.forEach((h) => {
      if (!accIds.has(h.accountId)) errors.push(`基金持仓 ${h.id} 引用了不存在的账户`);
    });
  }
  if (errors.length) return { ok: false, errors: errors.slice(0, 50) };
  // B-1（v0.9.2）：counts 以前只写不验——现在逐表核对声明行数与实际行数，记录被删/被加都会被发现。
  // fundHoldings 是 v0.5.0 才有的表：更早的备份 counts 里没有这一项，缺项放行；其余表缺项视为不完整。
  const counts = (o as { counts?: unknown }).counts;
  if (!counts || typeof counts !== 'object') {
    errors.push('备份缺少 counts 计数，无法校验完整性');
  } else {
    for (const t of ALL_TABLES) {
      const declared = (counts as Record<string, unknown>)[t];
      if (declared === undefined) {
        if (t !== 'fundHoldings') errors.push(`备份计数缺少 ${t} 表`);
        continue;
      }
      if (typeof declared !== 'number' || declared !== data[t].length)
        errors.push(`备份计数不一致：${t} 声明 ${String(declared)} 行，实际 ${data[t].length} 行（文件可能被改动）`);
    }
  }
  if (errors.length) return { ok: false, errors: errors.slice(0, 50) };
  // 完整性校验（v0.9.2）：结构与计数都通过后再验 checksum——内容被改、金额被改都会在这里被发现。
  // 旧备份没有 checksum 字段：放行，但调用方必须明确标注「无校验信息（旧版备份）」。
  let hasChecksum = false;
  if ((o as { checksum?: unknown }).checksum !== undefined) {
    if (typeof o.checksum !== 'string') {
      errors.push('checksum 字段格式异常');
    } else {
      hasChecksum = true;
      const expected = backupChecksumOf({ schemaVersion: o.schemaVersion as number, exportedAtMs: o.exportedAtMs as number, counts: o.counts, data: dataAsInFile });
      // 兼容：若 checksum 是在补默认字段之后算出的，与补全后的内容比对也能对上；两者都不符才拒绝。
      const expectedNormalized = backupChecksumOf({ schemaVersion: o.schemaVersion as number, exportedAtMs: o.exportedAtMs as number, counts: o.counts, data: o.data });
      if (expected !== o.checksum && expectedNormalized !== o.checksum) errors.push('完整性校验失败：文件内容与导出时不一致，可能已被修改或损坏（checksum 不符）');
    }
  }
  if (errors.length) return { ok: false, errors: errors.slice(0, 50) };
  return { ok: true, backup: o as BackupFile, hasChecksum, warnings };
}

export interface TablePreview {
  incoming: number;
  added: number;
  identical: number;
  updated: number; // 合并时将被文件中较新版本覆盖
  keptLocal: number; // 冲突但保留本地
}
export type ImportPreview = Record<TableName, TablePreview>;

const same = (a: unknown, b: unknown) => JSON.stringify(sortKeys(a)) === JSON.stringify(sortKeys(b));
function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, sortKeys((v as Record<string, unknown>)[k])]));
  return v;
}

export async function previewImport(backup: BackupFile, d: MoneyDB = defaultDb): Promise<ImportPreview> {
  const local = await loadAll(d);
  const out = {} as ImportPreview;
  for (const t of ALL_TABLES) {
    const key = SCHEMA[t].key;
    const map = new Map((local[t] as unknown as Record<string, unknown>[]).map((r) => [r[key] as string, r]));
    const p: TablePreview = { incoming: 0, added: 0, identical: 0, updated: 0, keptLocal: 0 };
    for (const row of backup.data[t] as unknown as Record<string, unknown>[]) {
      p.incoming++;
      const ex = map.get(row[key] as string);
      if (!ex) p.added++;
      else if (same(ex, row)) p.identical++;
      else if (MUTABLE.includes(t) && (row.updatedAt as number) > (ex.updatedAt as number)) p.updated++;
      else p.keptLocal++;
    }
    out[t] = p;
  }
  return out;
}

export type ImportMode = 'merge' | 'replace';

export async function applyImport(backup: BackupFile, mode: ImportMode, d: MoneyDB = defaultDb): Promise<ImportPreview> {
  const preview = await previewImport(backup, d);
  const tables = ALL_TABLES.map((t) => d.table(t));
  // v0.8.1（Bug-2）：主体写入与导入后的两步修正（补内置分类、按记录重算账户余额+理顺记录链）
  // 全部收进同一个事务——任一步失败整笔回滚，不再留下「已导入但未重算」的中间状态；
  // 本函数 resolve 后调用方才提示恢复完成（现状即如此）。
  await d.transaction('rw', tables, async () => {
    if (mode === 'replace') {
      for (const t of ALL_TABLES) {
        await d.table(t).clear();
        await d.table(t).bulkAdd(backup.data[t] as unknown[]);
      }
    } else {
      for (const t of ALL_TABLES) {
        const key = SCHEMA[t].key;
        const table = d.table(t);
        for (const row of backup.data[t] as unknown as Record<string, unknown>[]) {
          const ex = (await table.get(row[key] as string)) as Record<string, unknown> | undefined;
          if (!ex) await table.add(row);
          else if (MUTABLE.includes(t) && (row.updatedAt as number) > (ex.updatedAt as number)) await table.put(row);
        }
      }
    }
    await ensureBuiltinCategoriesWithin(d);
    await recomputeAllAccountsWithin(d);
  });
  return preview;
}

export interface ImportDetails {
  /** 覆盖（replace）模式下将从本机消失的行数（本机有、备份里没有），逐表 */
  disappearing: Record<TableName, number>;
  /** 将被更新的账户余额对照（当前值 → 导入文件中的值），最多列前 8 个 */
  balanceChanges: { accountId: string; name: string; currency: string; before: string; after: string }[];
  /** 余额将变化的账户总数 */
  balanceChangeCount: number;
}

/** 恢复预览补全（v0.9.2）：在 previewImport 的计数之外，补「覆盖会丢什么」与「哪些账户余额会变」 */
export async function previewImportDetails(backup: BackupFile, mode: ImportMode, d: MoneyDB = defaultDb): Promise<ImportDetails> {
  const local = await loadAll(d);
  const disappearing = {} as Record<TableName, number>;
  for (const t of ALL_TABLES) {
    const key = SCHEMA[t].key;
    const incomingKeys = new Set((backup.data[t] as unknown as Record<string, unknown>[]).map((r) => r[key] as string));
    disappearing[t] = (local[t] as unknown as Record<string, unknown>[]).filter((r) => !incomingKeys.has(r[key] as string)).length;
  }
  const changes: ImportDetails['balanceChanges'] = [];
  for (const row of backup.data.accounts) {
    const ex = local.accounts.find((a) => a.id === row.id);
    if (!ex) continue;
    const after = mode === 'replace' ? row.balance : row.updatedAt > ex.updatedAt ? row.balance : ex.balance;
    if (compareDecimal(after, ex.balance) !== 0) changes.push({ accountId: row.id, name: ex.name, currency: ex.currency, before: ex.balance, after });
  }
  return { disappearing, balanceChanges: changes.slice(0, 8), balanceChangeCount: changes.length };
}

// ---------- 导入前自动备份与撤销（v0.9.2） ----------

export interface PreImportSnapshot {
  /** 快照时间（ms） */
  at: number;
  /** 触发这次导入的备份文件名（用户所选文件；程序内调用时可为空串） */
  sourceName: string;
  /** 导入前的全库数据（settings 已剔除快照键本身，防嵌套） */
  data: AllData;
}

export function parsePreImportSnapshot(value: unknown): PreImportSnapshot | null {
  const v = value as PreImportSnapshot | null;
  if (!v || typeof v !== 'object') return null;
  if (typeof v.at !== 'number' || !Number.isFinite(v.at)) return null;
  if (!v.data || typeof v.data !== 'object') return null;
  for (const t of ALL_TABLES) if (!Array.isArray((v.data as unknown as Record<string, unknown>)[t])) return null;
  return { at: v.at, sourceName: typeof v.sourceName === 'string' ? v.sourceName : '', data: v.data };
}

/**
 * 带导入前快照的导入：先记下当前全库，导入成功后把快照写入 settings（只留最近 1 份）。
 * 快照在导入成功后才落盘——导入本身已是单事务（失败自动回滚、数据不变），此时无需快照；
 * 落盘失败不影响已完成的导入（本地单机场景，概率极低），撤销入口以快照存在为准。
 */
export async function applyImportWithSnapshot(backup: BackupFile, mode: ImportMode, sourceName: string, d: MoneyDB = defaultDb, now = Date.now()): Promise<ImportPreview> {
  const before = await loadAll(d);
  const snapshot: PreImportSnapshot = { at: now, sourceName, data: { ...before, settings: before.settings.filter((s) => s.key !== PRE_IMPORT_SNAPSHOT_KEY) } };
  const preview = await applyImport(backup, mode, d);
  await setSetting(PRE_IMPORT_SNAPSHOT_KEY, snapshot, d, now);
  return preview;
}

/** 撤销上次导入：用导入前快照整库覆盖恢复（与导入同一条 replace 路径、同一事务机制），成功后清除快照 */
export async function undoLastImport(d: MoneyDB = defaultDb): Promise<PreImportSnapshot> {
  const snapshot = parsePreImportSnapshot(await getSetting(PRE_IMPORT_SNAPSHOT_KEY, null, d));
  if (!snapshot) throw new Error('没有可撤销的导入（未找到导入前自动备份）');
  const counts = Object.fromEntries(ALL_TABLES.map((t) => [t, snapshot.data[t].length])) as Record<TableName, number>;
  const file: BackupFile = { app: BACKUP_APP, kind: BACKUP_KIND, schemaVersion: BACKUP_SCHEMA_VERSION, exportedAt: toIsoWithOffset(snapshot.at), exportedAtMs: snapshot.at, counts, data: snapshot.data };
  await applyImport(file, 'replace', d);
  await d.settings.delete(PRE_IMPORT_SNAPSHOT_KEY);
  return snapshot;
}

// ---------- 备份提醒（v0.9.2） ----------

/**
 * 备份提醒的触发判定（纯函数）：从未备份过 → 提醒；或距上次备份超过 30 天且其后有新记录 → 提醒。
 * 关闭横幅后 7 天内（snoozedUntil 未到）不出现；没有账户时不提醒（无数据可丢）。
 */
export function shouldShowBackupReminder(input: { hasAccounts: boolean; lastBackupAt: number | null; snoozedUntil: number | null; latestActivityAt: number | null }, now = Date.now()): boolean {
  if (!input.hasAccounts) return false;
  if (input.snoozedUntil !== null && now < input.snoozedUntil) return false;
  if (input.lastBackupAt === null) return true;
  if (now - input.lastBackupAt <= 30 * 86400_000) return false;
  return input.latestActivityAt !== null && input.latestActivityAt > input.lastBackupAt;
}
