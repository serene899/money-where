import { useEffect, useState, type ReactNode } from 'react';
import { loadAll, type Account, type Category } from '../db';
import {
  applyImportWithSnapshot,
  backupFileName,
  exportBackup,
  parseBackup,
  parsePreImportSnapshot,
  readBackupFileText,
  PRE_IMPORT_SNAPSHOT_KEY,
  previewImport,
  previewImportDetails,
  undoLastImport,
  type BackupFile,
  type ImportDetails,
  type ImportMode,
  type ImportPreview,
} from '../lib/backup';
import { displayAccountName } from '../lib/calc';
import { formatMoney } from '../lib/decimal';
import { effectiveFxRatesDetailed, isUsdAnchoredStablecoin } from '../lib/fx';
import { runSelfCheck, type SelfCheckIssue } from '../lib/selfcheck';
import { APP_VERSION, buildExchange, LIFEOS_SCOPES, type LifeosScope, type RevisionLedger } from '../lib/lifeos';
import { newId } from '../lib/id';
import { deleteFxRate, getSetting, setFxRate, setSetting } from '../lib/repo';
import { formatDateTime, fromDatetimeLocal, toDatetimeLocal } from '../lib/time';
import type { AppData } from '../useData';
import { Btn, Card, downloadText, ErrorText, errMsg, Field, GroupTitle, inputCls, shareText, toast } from '../ui';
import { AccountDetailSheet, CategoryEditSheet, CurrencyInput } from './AccountForms';
import ExchangeSyncSection from './ExchangeSync';

/** v0.13.11 数据页瘦身：不再用「彩色图标块 + 卡内粗标题」，分组标题只保留卡片外的小号灰字 GroupTitle（iOS 设置式），
 *  一个分组只出现一次标题。 */

/**
 * 可展开说明（v0.13.11）：长段说明默认收起成一行「说明 ›」，点开才展开。
 * 文案本身不删，只是默认不铺满屏幕。
 */
function Explain({ label = '说明', children, className = '' }: { label?: string; children: ReactNode; className?: string }) {
  return (
    <details data-explain className={`group ${className}`}>
      <summary className="press flex min-h-11 cursor-pointer list-none items-center justify-between gap-3 text-[15px] text-ink [&::-webkit-details-marker]:hidden">
        <span>{label}</span>
        <span
          aria-hidden
          className="inline-block shrink-0 text-[17px] leading-none text-faint transition-transform duration-200 group-open:rotate-90"
        >
          ›
        </span>
      </summary>
      <div className="space-y-2 pb-3 text-xs leading-relaxed text-sub">{children}</div>
    </details>
  );
}

/** iOS 设置式行：左侧短标签，右侧值 / ›；整行可点（用在按钮或 label 内） */
const rowCls = 'press flex min-h-12 w-full min-w-0 items-center justify-between gap-3 py-1.5 text-left text-[15px]';

function Chevron() {
  return <span aria-hidden className="shrink-0 text-[17px] leading-none text-faint">›</span>;
}

const TABLE_LABEL: Record<string, string> = {
  categories: '分类',
  accounts: '账户',
  balanceRecords: '余额记录',
  accountEvents: '账户变更',
  cashflows: '收支',
  fxRates: '汇率',
  settings: '设置',
  fundHoldings: '基金持仓',
};

function FileActions({ file, onDone, onExported }: { file: { name: string; text: string }; onDone: () => void; onExported?: () => void }) {
  return (
    <div className="mt-3 rounded-xl bg-accentsoft p-3">
      <p className="break-all text-sm text-ink">已生成：{file.name}</p>
      <div className="mt-2 grid grid-cols-2 gap-2">
        <Btn
          onClick={() => {
            downloadText(file.name, file.text);
            onExported?.(); // R-7（v0.9.2）：「上次备份」记在真正触发下载/分享时，而不是生成文件时
          }}
        >
          下载文件
        </Btn>
        <Btn
          kind="light"
          onClick={async () => {
            if (!(await shareText(file.name, file.text))) toast('此浏览器不支持分享文件，请用“下载文件”');
            else onExported?.(); // 系统分享面板已调起即视为已导出（系统不回传最终是否保存）
          }}
        >
          分享 / 存到文件
        </Btn>
      </div>
      <button className="mt-2 min-h-11 text-xs text-sub" onClick={onDone}>
        完成
      </button>
    </div>
  );
}

/** 自检结果展示（数据自检区与导入后自动自检共用）：只报告，不自动修复 */
function SelfCheckResult({ issues }: { issues: SelfCheckIssue[] }) {
  if (!issues.length) return <p className="mt-2 text-sm text-sub">✓ 数据自检通过：未发现问题。</p>;
  return (
    <div className="mt-2 rounded-xl bg-warnsoft p-3 text-sm">
      <p className="font-medium">数据自检发现 {issues.length} 个问题（只报告，不会自动修改数据）：</p>
      <ul className="mt-1.5 space-y-1 text-xs leading-relaxed text-sub">
        {issues.slice(0, 10).map((i, idx) => (
          <li key={idx}>• {i.message}</li>
        ))}
        {issues.length > 10 && <li>• 还有 {issues.length - 10} 个问题未列出</li>}
      </ul>
    </div>
  );
}

function BackupSection({ data }: { data: AppData }) {
  const [file, setFile] = useState<{ name: string; text: string } | null>(null);
  const [incoming, setIncoming] = useState<BackupFile | null>(null);
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [details, setDetails] = useState<ImportDetails | null>(null);
  const [hasChecksum, setHasChecksum] = useState(true);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [errors, setErrors] = useState<string[]>([]);
  const [mode, setMode] = useState<ImportMode>('merge');
  const [confirmReplace, setConfirmReplace] = useState(false);
  const [pickedName, setPickedName] = useState('');
  const [importCheck, setImportCheck] = useState<SelfCheckIssue[] | null>(null);
  const [confirmUndo, setConfirmUndo] = useState(false);
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasteText, setPasteText] = useState('');
  const snapshot = parsePreImportSnapshot(data.settings.find((s) => s.key === PRE_IMPORT_SNAPSHOT_KEY)?.value);
  const lastBackup = data.settings.find((s) => s.key === 'lastBackupAt')?.value as number | undefined;

  async function ingestBackupText(text: string, label: string) {
    setIncoming(null);
    setPreview(null);
    setDetails(null);
    setWarnings([]);
    setErrors([]);
    setImportCheck(null);
    setConfirmReplace(false);
    setPickedName(label);
    try {
      const r = parseBackup(text);
      if (!r.ok) return setErrors(r.errors);
      setIncoming(r.backup);
      setHasChecksum(r.hasChecksum);
      setWarnings(r.warnings);
      setPreview(await previewImport(r.backup));
      setDetails(await previewImportDetails(r.backup, mode));
    } catch (e) {
      setErrors([errMsg(e) || '读取备份失败']);
    }
  }

  return (
    <Card>
      <div id="backup-section" className="scroll-mt-24" />
      <ul className="rows-inset">
        <li>
          <button
            type="button"
            data-export-backup
            className={rowCls}
            onClick={async () => {
              const b = await exportBackup();
              setFile({ name: backupFileName(), text: JSON.stringify(b, null, 2) });
            }}
          >
            <span className="min-w-0 flex-1">导出完整备份（JSON）</span>
            {lastBackup && <span className="tabular shrink-0 text-xs text-faint">上次 {formatDateTime(lastBackup)}</span>}
            <Chevron />
          </button>
          {file && <div className="pb-3"><FileActions file={file} onDone={() => setFile(null)} onExported={() => void setSetting('lastBackupAt', Date.now())} /></div>}
        </li>
        <li>
          {/* v0.13.11：外观改成 iOS 设置式一行（左标签、右 ›），覆盖方式不变。v0.13.10：文件输入不再用 sr-only（clip 隐藏）藏在 label 里，而是透明（opacity:0）精确覆盖在「选择备份文件」按钮上，
              点击直接落在 input 本身——iOS 主屏幕独立 App 里经 label 转发/被裁剪的文件输入可能打不开或读不到文件。 */}
          <span className="relative block">
            <span aria-hidden className={rowCls}>
              <span className="min-w-0 flex-1">选择备份文件</span>
              <Chevron />
            </span>
            <input
              type="file"
              accept=".json,application/json,application/octet-stream,text/json,text/plain,text/*"
              aria-label="选择备份文件"
              className="absolute inset-0 z-10 block h-full w-full cursor-pointer opacity-0"
              onChange={async (e) => {
                const input = e.currentTarget;
                const f = input.files?.[0];
                if (!f) return;
                try {
                  // 先把整个文件读完，再清空 input（清空太早在部分 iOS 版本会让文件引用失效）
                  const text = await readBackupFileText(f);
                  await ingestBackupText(text, f.name);
                } catch (err) {
                  setPickedName(f.name);
                  setErrors([errMsg(err) || '无法读取所选文件']);
                } finally {
                  input.value = '';
                }
              }}
            />
          </span>
          {pickedName && <span className="block truncate pb-2 text-xs text-faint">已选择：{pickedName}</span>}
        </li>
        <li>
          <button
            type="button"
            data-paste-toggle
            aria-expanded={pasteOpen}
            className={rowCls}
            onClick={() => setPasteOpen((v) => !v)}
          >
            <span className="min-w-0 flex-1">粘贴备份 JSON</span>
            <span className="shrink-0 text-xs text-faint">{pasteOpen ? '收起' : '选文件不行时用'}</span>
            <span aria-hidden className="inline-block shrink-0 text-[17px] leading-none text-faint transition-transform duration-200" style={{ transform: pasteOpen ? 'rotate(90deg)' : 'rotate(0deg)' }}>›</span>
          </button>
        {pasteOpen && (
          <div className="mb-3 rounded-xl bg-surface2 p-3">
            <p className="text-xs text-sub">把备份文件用「文件」App 打开，全选复制后粘贴到下面（适合两个主屏幕图标之间互导失败时）。</p>
            <textarea
              className={`${inputCls} mt-2 min-h-28 font-mono text-xs`}
              placeholder='{"app":"lifeos.money-where","kind":"full-backup",...}'
              value={pasteText}
              onChange={(e) => setPasteText(e.target.value)}
            />
            <Btn
              className="mt-2 w-full"
              kind="light"
              onClick={() => void ingestBackupText(pasteText, '粘贴的备份')}
            >
              解析粘贴内容
            </Btn>
          </div>
        )}
        </li>
      </ul>
      <div className="space-y-3 empty:hidden [&>*]:mt-0">
        {errors.length > 0 && <ErrorText msg={`无法导入：${errors.slice(0, 5).join('；')}${errors.length > 5 ? ` 等 ${errors.length} 个问题` : ''}`} />}
        {incoming && preview && (
          <div className="rounded-xl bg-surface2 p-3 text-sm">
            <p>备份时间：{incoming.exportedAt}</p>
            <p className="mt-1 text-xs text-sub">
              格式版本 {incoming.schemaVersion} · 数据库版本 {incoming.dbVersion ?? '未知（旧版备份）'} · 生成于钱在哪 v{incoming.appVersion ?? '未知（旧版备份）'}
            </p>
            {hasChecksum ? (
              <p className="mt-1 text-xs text-sub">完整性校验：已通过（文件内容与导出时一致）。</p>
            ) : (
              <p className="mt-1 text-xs leading-relaxed text-sub">无校验信息（旧版备份）：这个文件生成时还没有完整性校验，无法确认内容是否被改动过，请确认文件来源可信再导入。</p>
            )}
            {warnings.map((w) => (
              <p key={w} className="mt-1 rounded-lg bg-warnsoft px-2 py-1.5 text-xs leading-relaxed">
                ⚠ {w}
              </p>
            ))}
            <div className="mt-2 -mx-1 overflow-x-auto">
            <table className="w-full min-w-[28rem] text-xs">
              <thead className="text-sub">
                <tr>
                  <th className="text-left">内容</th>
                  <th>文件中</th>
                  <th>新增</th>
                  <th>相同</th>
                  <th>将更新</th>
                  <th>保留本地</th>
                </tr>
              </thead>
              <tbody className="tabular text-center">
                {Object.entries(preview).map(([t, p]) => (
                  <tr key={t}>
                    <td className="text-left">{TABLE_LABEL[t]}</td>
                    <td>{p.incoming}</td>
                    <td>{p.added}</td>
                    <td>{p.identical}</td>
                    <td>{p.updated}</td>
                    <td>{p.keptLocal}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            </div>
            {details && mode === 'replace' && Object.values(details.disappearing).some((n) => n > 0) && (
              <div className="mt-3 rounded-lg bg-warnsoft px-2 py-1.5 text-xs leading-relaxed">
                <p className="font-medium">覆盖后，本机有而备份里没有的数据将消失：</p>
                <p>
                  {Object.entries(details.disappearing)
                    .filter(([, n]) => n > 0)
                    .map(([t, n]) => `${TABLE_LABEL[t]} ${n} 行`)
                    .join(' · ')}
                </p>
              </div>
            )}
            {details && details.balanceChangeCount > 0 && (
              <div className="mt-3 text-xs leading-relaxed">
                <p className="text-sub">导入后余额将变化的账户（共 {details.balanceChangeCount} 个）：</p>
                <ul className="mt-1 space-y-0.5">
                  {details.balanceChanges.map((c) => (
                    <li key={c.accountId} className="tabular">
                      {c.name}：{formatMoney(c.before, c.currency)} → {formatMoney(c.after, c.currency)} {c.currency}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            <div className="mt-3 grid grid-cols-2 gap-2">
              {(['merge', 'replace'] as const).map((m) => (
                <button
                  key={m}
                  onClick={() => {
                    setMode(m);
                    setConfirmReplace(false);
                    if (incoming) void previewImportDetails(incoming, m).then(setDetails);
                  }}
                  className={`min-h-12 rounded-xl border text-sm ${mode === m ? 'border-accent bg-accent text-white' : 'border-sep bg-surface'}`}
                >
                  {m === 'merge' ? '合并（推荐）' : '覆盖本机数据'}
                </button>
              ))}
            </div>
            <p className="mt-2 text-xs text-sub">
              {mode === 'merge'
                ? '合并：按 ID 去重，只新增本机没有的记录；同一账户取较新的版本；已有的余额历史不会被改动。重复导入同一文件不会产生重复。'
                : '覆盖：清空本机全部数据，完全替换为备份内容。建议先导出一份当前备份。'}
              导入前会自动把本机当前数据存一份，导入后可在下方撤销。
            </p>
            {mode === 'replace' && !confirmReplace ? (
              <Btn kind="danger" className="mt-3 w-full" onClick={() => setConfirmReplace(true)}>
                覆盖恢复…
              </Btn>
            ) : (
              <Btn
                kind={mode === 'replace' ? 'danger' : 'primary'}
                className="mt-3 w-full"
                onClick={async () => {
                  try {
                    await applyImportWithSnapshot(incoming, mode, pickedName);
                    toast(mode === 'merge' ? '合并完成' : '已覆盖恢复');
                    setIncoming(null);
                    setPreview(null);
                    setDetails(null);
                    // 导入成功后自动跑一次数据自检，有问题在结果里提示（只报告不修复）
                    setImportCheck(runSelfCheck(await loadAll()));
                  } catch (e) {
                    setErrors([errMsg(e)]);
                  }
                }}
              >
                {mode === 'replace' ? '确认清空本机并恢复' : '确认合并导入'}
              </Btn>
            )}
          </div>
        )}
        {importCheck && (
          <div className="mt-3">
            <p className="text-sm font-medium">导入完成</p>
            <SelfCheckResult issues={importCheck} />
          </div>
        )}
        {snapshot && (
          <div className="mt-4 border-t border-sep pt-4">
            <p className="text-sm font-medium">撤销上次导入</p>
            <p className="mt-1 text-xs leading-relaxed text-sub">
              上次导入前已自动备份本机数据（{formatDateTime(snapshot.at)}{snapshot.sourceName ? `，来源文件：${snapshot.sourceName}` : ''}）。撤销会把本机数据恢复到那次导入之前，撤销后这份自动备份会被清除。
            </p>
            {!confirmUndo ? (
              <Btn kind="light" className="mt-2 w-full" onClick={() => setConfirmUndo(true)}>
                撤销上次导入…
              </Btn>
            ) : (
              <Btn
                kind="danger"
                className="mt-2 w-full"
                onClick={async () => {
                  try {
                    await undoLastImport();
                    setConfirmUndo(false);
                    setImportCheck(null);
                    toast('已撤销上次导入');
                  } catch (e) {
                    setErrors([errMsg(e)]);
                  }
                }}
              >
                确认撤销，恢复到导入前
              </Btn>
            )}
          </div>
        )}
      </div>
      <ul className="rows-inset border-t border-sep">
        <li>
          <Explain label="备份说明">
            <p>数据只存在这台设备的浏览器里。建议每次大更新后导出一次完整备份，存到“文件”或 iCloud 云盘。备份文件带完整性校验，内容被改动后导入会被拒绝。选择之前导出的「钱在哪」备份 JSON；若选文件失败，可改用「粘贴备份 JSON」。</p>
            <p className="font-medium text-ink">主屏幕上有两枚「钱在哪」？</p>
            <p>
              iOS 会把不同时间添加的图标当成两个独立 App（数据互不相通）。请只保留一枚：先在<strong>有完整数据</strong>的那枚里导出备份 → 删掉主屏幕上两枚图标 → 用 Safari 打开
              https://serene899.github.io/money-where/ → 再「添加到主屏幕」一次 → 在新图标里导入刚才的备份。黑底「钱」字多半是旧图标；红色 ¥ 是新图标。
            </p>
            <p>危险操作提示：「覆盖恢复」在选择备份文件后的预览里，执行前需二次确认，会清空本机全部数据，请先导出一份当前备份。</p>
          </Explain>
        </li>
      </ul>
    </Card>
  );
}

function SelfCheckSection({ data }: { data: AppData }) {
  const [issues, setIssues] = useState<SelfCheckIssue[] | null>(null);
  return (
    <Card>
      <ul className="rows-inset">
        <li>
          <button
            type="button"
            data-run-selfcheck
            className={rowCls}
            onClick={() => {
              setIssues(runSelfCheck(data));
            }}
          >
            <span className="min-w-0 flex-1">运行数据自检</span>
            <Chevron />
          </button>
          {issues && <div className="pb-3"><SelfCheckResult issues={issues} /></div>}
        </li>
        <li>
          <Explain>
            <p>只读检查数据是否自洽：重复持仓、余额与记录链、持仓合计、孤儿引用、金额格式、汇率与关键设置。只报告问题，不会自动修改任何数据。</p>
          </Explain>
        </li>
      </ul>
    </Card>
  );
}

function LifeosSection({ data }: { data: AppData }) {
  const [scopes, setScopes] = useState<LifeosScope[]>([]);
  const [names, setNames] = useState(false);
  const [synthetic, setSynthetic] = useState(false);
  const [fromDay, setFromDay] = useState('');
  const [toDay, setToDay] = useState('');
  const [agree, setAgree] = useState(false);
  const [file, setFile] = useState<{ name: string; text: string } | null>(null);
  const [skipped, setSkipped] = useState<{ sourceRecordId: string; reason: string }[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const last = data.settings.find((s) => s.key === 'lifeosLastExport')?.value as { exportedAt: number; records: number } | undefined;
  return (
    <Card>
      <div className="mt-3 space-y-2">
        {LIFEOS_SCOPES.map((s) => (
          <label key={s.scope} className="flex min-h-11 items-start gap-3">
            <input type="checkbox" className="mt-1 h-5 w-5 accent-accent" checked={scopes.includes(s.scope)} onChange={(e) => { setAgree(false); setScopes(e.target.checked ? [...scopes, s.scope] : scopes.filter((x) => x !== s.scope)); }} />
            <span>
              <span className="block text-sm font-medium">{s.label}</span>
              <span className="block text-xs text-faint">{s.desc}</span>
            </span>
          </label>
        ))}
        <label className="flex min-h-11 items-start gap-3">
          <input type="checkbox" className="mt-1 h-5 w-5 accent-accent" checked={names} onChange={(e) => { setAgree(false); setNames(e.target.checked); }} />
          <span>
            <span className="block text-sm font-medium">包含账户名称和收支事项名称</span>
            <span className="block text-xs text-faint">默认不包含；只带账户类别和匿名账户 ID</span>
          </span>
        </label>
        <label className="flex min-h-11 items-start gap-3">
          <input type="checkbox" className="mt-1 h-5 w-5 accent-accent" checked={synthetic} onChange={(e) => setSynthetic(e.target.checked)} />
          <span>
            <span className="block text-sm font-medium">这些是虚构测试数据（synthetic）</span>
            <span className="block text-xs text-faint">仅演示/测试时勾选；真实数据不要勾选</span>
          </span>
        </label>
      </div>
      <div className="mt-2 grid grid-cols-2 gap-2">
        <Field label="开始日期（可选）">
          <input type="date" className={inputCls} value={fromDay} onChange={(e) => setFromDay(e.target.value)} />
        </Field>
        <Field label="结束日期（可选）">
          <input type="date" className={inputCls} value={toDay} onChange={(e) => setToDay(e.target.value)} />
        </Field>
      </div>
      <label className="flex min-h-11 items-start gap-3 rounded-xl bg-warnsoft p-3">
        <input type="checkbox" className="mt-1 h-5 w-5 accent-accent" checked={agree} disabled={!scopes.length} onChange={(e) => setAgree(e.target.checked)} />
        <span className="text-sm">我授权导出以上勾选的数据（敏感财务信息），用于 LIFEOS 人生K线图的财务事实层。</span>
      </label>
      <ErrorText msg={err} />
      <Btn
        className="mt-3 w-full"
        disabled={!agree || !scopes.length}
        onClick={async () => {
          try {
            setErr(null);
            const now = Date.now();
            let deviceId = await getSetting<string | null>('installId', null);
            if (!deviceId) {
              deviceId = newId().toLowerCase();
              await setSetting('installId', deviceId);
            }
            const ledger = await getSetting<RevisionLedger>('exchangeLedger', {});
            const res = buildExchange(
              await loadAll(),
              { scopes, includeNames: names, dateFrom: fromDay || null, dateTo: toDay || null, grantedAt: now, deviceId, exportId: newId().toLowerCase(), synthetic },
              ledger,
              now,
            );
            await setSetting('exchangeLedger', res.ledger);
            await setSetting('lifeosLastExport', { exportedAt: now, records: res.file.records.length, exportId: res.file.manifest.exportId });
            setSkipped(res.skipped);
            setFile({ name: res.fileName, text: JSON.stringify(res.file, null, 2) });
            toast(`已生成 ${res.file.records.length} 条记录`);
          } catch (e) {
            setErr(errMsg(e));
          }
        }}
      >
        生成交换文件
      </Btn>
      {file && <FileActions file={file} onDone={() => { setFile(null); setSkipped([]); }} />}
      {skipped.length > 0 && (
        <details className="mt-2 rounded-xl bg-surface2 p-3 text-xs text-sub">
          <summary className="cursor-pointer">{skipped.length} 条数据无法按协议 v0.1 表达，未写入文件（点开查看原因）</summary>
          <ul className="mt-2 space-y-1">
            {skipped.slice(0, 50).map((s) => (
              <li key={s.sourceRecordId}>• {s.reason}</li>
            ))}
          </ul>
        </details>
      )}
      {last && <p className="mt-2 text-xs text-faint">上次导出：{formatDateTime(last.exportedAt)}（{last.records} 条）</p>}
      <div className="mt-2 border-t border-sep">
        <Explain>
          <p>按《LIFEOS 数据交换协议 草案 v0.1.2》生成交换文件，由你手动保存并在人生K线图中导入；本 App 不会自动上传。只含财务事实，不含任何评分；每条记录标记为敏感。</p>
          <p>「资产类别变化」在 v0.1 中没有对应指标，暂以每条记录的账户类别和每日快照的分类构成体现。</p>
        </Explain>
      </div>
    </Card>
  );
}

function RatesSection({ data }: { data: AppData }) {
  const [currency, setCurrency] = useState('USD');
  const [rate, setRate] = useState('');
  const [when, setWhen] = useState(toDatetimeLocal(Date.now()));
  const [source, setSource] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const rates = [...data.fxRates].sort((a, b) => b.rateAt - a.rateAt);
  // 账户里实际出现的稳定币（v0.8.2）：与美元 1:1 锚定折算，只读展示；
  // 用户已为该币种手填过汇率时以手动为准（v0.9.2 起手填在任何显示币种下都生效），不再列锚定行。
  const anchoredPresent = [...new Set(data.accounts.filter((a) => a.archivedAt === null).map((a) => a.currency.toUpperCase()))].filter(
    (c) => isUsdAnchoredStablecoin(c) && !rates.some((r) => r.currency === c),
  );
  // R-4（v0.9.2）：按当前显示币种复核一遍——手填汇率确实无法应用的币种在这里明确点名，不静默
  const fxNotices = effectiveFxRatesDetailed(
    data.fxRates,
    data.fxAuto,
    data.displayCurrency,
    [...new Set([...data.fxRates.map((r) => r.currency), ...data.accounts.filter((a) => a.archivedAt === null).map((a) => a.currency.toUpperCase())])],
  ).notices;
  return (
    <Card>
      {fxNotices.map((n) => (
        <p key={n.currency} className="mt-2 rounded-lg bg-warnsoft px-2 py-1.5 text-xs leading-relaxed">
          ⚠ 汇率提示：{n.message}
        </p>
      ))}
      {data.fxAuto && <p className="text-xs text-faint">自动汇率更新于 {formatDateTime(data.fxAuto.fetchedAt)}（USD 基准，12 小时刷新一次）</p>}
      {anchoredPresent.length > 0 && (
        <ul className="rows-inset mt-3 text-sm">
          {anchoredPresent.map((c) => (
            <li key={c} className="flex min-w-0 items-center justify-between gap-3 py-2">
              <span className="min-w-0 flex-1">
                {c} ≈ USD（1:1 锚定）
                <span className="block truncate text-xs text-faint">稳定币按与美元 1:1 借用美元汇率折算计入总资产；想用别的汇率，在上方手动添加 {c} 的汇率即可覆盖。</span>
              </span>
            </li>
          ))}
        </ul>
      )}
      <Field label="折算基准币种">
        <CurrencyInput value={data.baseCurrency} onChange={(v) => { if (/^[A-Z0-9]{2,10}$/.test(v)) void setSetting('baseCurrency', v); }} />
      </Field>
      <div className="grid grid-cols-2 gap-2">
        <Field label="币种">
          <CurrencyInput value={currency} onChange={setCurrency} />
        </Field>
        <Field label={`1 ${currency || '?'} = ? ${data.baseCurrency}`}>
          <input className={`${inputCls} tabular`} inputMode="decimal" value={rate} onChange={(e) => setRate(e.target.value)} placeholder="如 7.1234" />
        </Field>
      </div>
      <Field label="换算时间">
        <input type="datetime-local" className={inputCls} value={when} onChange={(e) => setWhen(e.target.value)} />
      </Field>
      <Field label="来源（可选）">
        <input className={inputCls} value={source} onChange={(e) => setSource(e.target.value)} placeholder="如：银行牌价" />
      </Field>
      <ErrorText msg={err} />
      <Btn
        className="w-full"
        onClick={async () => {
          try {
            setErr(null);
            await setFxRate({ currency, quote: data.baseCurrency, rate, rateAt: fromDatetimeLocal(when), source: source || undefined });
            setRate('');
            toast('已保存汇率');
          } catch (e) {
            setErr(errMsg(e));
          }
        }}
      >
        保存汇率
      </Btn>
      {rates.length > 0 && (
        <ul className="rows-inset mt-3 text-sm">
          {rates.map((r) => (
            <li key={r.id} className="flex min-w-0 items-center justify-between gap-3 py-2">
              <span className="min-w-0 flex-1">
                1 {r.currency} = <b className="tabular">{r.rate}</b> {r.quote}
                <span className="block truncate text-xs text-faint">
                  {formatDateTime(r.rateAt)} · {r.source}
                </span>
              </span>
              {confirmId === r.id ? (
                <button className="min-h-11 rounded-lg bg-danger px-2 text-xs text-white" onClick={async () => { await deleteFxRate(r.id); setConfirmId(null); }}>
                  确认删除
                </button>
              ) : (
                <button className="min-h-11 px-2 text-xs text-faint" onClick={() => setConfirmId(r.id)}>
                  删除
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      <Explain className="mt-2 border-t border-sep">
        <p>总览的总资产会折算成一个数显示：每个币种优先用你手动填写的汇率。手填汇率按填写时记下的基准币种保存，切换显示币种时会自动换算过去用，所以在哪个显示币种下都生效；万一某个币种确实换算不了，这里和总览都会明确提示。其余币种用打开 App 时自动更新的公开汇率。</p>
        <p>BTC、ETH 等加密计价没有公开汇率，不会自动折算；USDT 等稳定币按与美元 1:1 锚定折算。</p>
      </Explain>
    </Card>
  );
}

function CategoriesSection({ data }: { data: AppData }) {
  const [editingCat, setEditingCat] = useState<Category | null>(null);
  const [deletingCat, setDeletingCat] = useState<Category | null>(null);
  const sheetCat = deletingCat ?? editingCat;
  return (
    <Card>
      <ul className="rows-inset text-sm [--rows-inset:40px]">
        {data.categories.map((c) => {
          const used = data.accounts.filter((a) => a.categoryId === c.id).length;
          return (
            <li key={c.id} className="flex min-h-12 items-center gap-3 py-1">
              <span aria-hidden className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-[13px] font-semibold text-white" style={{ background: data.catColor(c.id) }}>{c.name.slice(0, 1)}</span>
              <span className="min-w-0 flex-1 truncate">
                {c.name} {c.builtin && <span className="text-xs text-faint">内置</span>}
                {used > 0 && <span className="text-xs text-faint"> · {used} 个账户</span>}
              </span>
              <button type="button" className="min-h-11 shrink-0 px-2 text-accent" onClick={() => setEditingCat(c)}>
                改名
              </button>
              {c.id !== 'other' && (
                <button type="button" className="min-h-11 shrink-0 px-2 text-faint" onClick={() => setDeletingCat(c)}>
                  删除
                </button>
              )}
            </li>
          );
        })}
      </ul>
      {sheetCat && (
        <CategoryEditSheet
          key={sheetCat.id}
          data={data}
          category={sheetCat}
          startDeleting={!!deletingCat}
          onClose={() => {
            setEditingCat(null);
            setDeletingCat(null);
          }}
        />
      )}
      <Explain className="border-t border-sep">
        <p>全部分类（含内置）都可改名或删除。删除时，使用中的账户会自动改归「其他」，并留一条分类变更记录；「其他」本身不可删除。</p>
      </Explain>
    </Card>
  );
}

/** 已删除账户卡片的展开状态（settings 持久化，默认折叠——v0.11.1 瘦身：几十个已删账户不再平铺占屏） */
export const DELETED_ACCOUNTS_EXPANDED_KEY = 'ui.deletedAccountsExpanded';
const DELETED_PAGE_SIZE = 10;

function ArchivedSection({ data }: { data: AppData }) {
  const [open, setOpen] = useState<Account | null>(null);
  const [query, setQuery] = useState('');
  const [shown, setShown] = useState(DELETED_PAGE_SIZE);
  // 顺序保持 data.accounts 的存储顺序（现状语义，不另加排序）
  const archived = data.accounts.filter((a) => a.archivedAt !== null);
  const expanded = data.settings.find((s) => s.key === DELETED_ACCOUNTS_EXPANDED_KEY)?.value === true;
  const q = query.trim().toLowerCase();
  const filtered = q ? archived.filter((a) => displayAccountName(a).toLowerCase().includes(q)) : archived;
  const visible = filtered.slice(0, shown);
  const live = open ? data.accounts.find((a) => a.id === open.id) : undefined;
  const toggle = () => void setSetting(DELETED_ACCOUNTS_EXPANDED_KEY, !expanded);
  return (
    <Card>
      <div className="flex items-center gap-2.5">
        <button
          type="button"
          data-deleted-toggle
          aria-expanded={expanded}
          aria-label={`已删除账户（${archived.length}）：${expanded ? '收起' : '展开'}`}
          className="press flex min-w-0 flex-1 items-center gap-2.5 text-left"
          onClick={toggle}
        >
          <span className="min-w-0 flex-1 text-[15px]">已删除账户</span>
          <span className="tabular shrink-0 text-sub">{archived.length}</span>
          <span
            aria-hidden
            className="ml-auto inline-block shrink-0 text-[13px] leading-none text-faint transition-transform duration-200"
            style={{ transform: expanded ? 'rotate(90deg)' : 'rotate(0deg)' }}
          >
            ›
          </span>
        </button>
      </div>
      {expanded && <p className="pb-1 text-xs text-faint">删除的账户及其全部余额历史都保留在这里，可随时恢复。</p>}
      {expanded && archived.length === 0 && <p className="pb-2 text-sm text-faint">还没有已删除的账户。</p>}
      {expanded && archived.length > 0 && (
        <>
          <input
            data-deleted-search
            type="search"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setShown(DELETED_PAGE_SIZE);
            }}
            placeholder="搜索已删除账户"
            aria-label="搜索已删除账户"
            className={`${inputCls} mt-3`}
          />
          {q && (
            <p data-deleted-filter-count className="mt-2 text-xs text-faint">
              共 {archived.length} 个，显示 {filtered.length} 个
            </p>
          )}
          {filtered.length === 0 && <p className="mt-2 text-sm text-faint">没有匹配「{query.trim()}」的已删除账户。</p>}
          <ul data-deleted-list className="rows-inset mt-1 text-sm">
            {visible.map((a) => (
              <li key={a.id}>
                <button type="button" className="press flex w-full min-w-0 items-center gap-3 py-2 text-left" onClick={() => setOpen(a)}>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate">{displayAccountName(a)}</span>
                    <span className="block text-xs text-faint">删除于 {formatDateTime(a.archivedAt!)}</span>
                  </span>
                  <span className="flex shrink-0 items-center gap-0.5"><span className="text-accent">查看</span><span className="text-faint" aria-hidden>›</span></span>
                </button>
              </li>
            ))}
          </ul>
          {filtered.length > 0 && (
            <div className="mt-2 flex items-center justify-between gap-3">
              <span data-deleted-count className="text-xs text-faint">
                已显示 {visible.length} / 共 {filtered.length}
              </span>
              {visible.length < filtered.length && (
                <button type="button" data-deleted-more className="press min-h-11 shrink-0 px-2 text-sm text-accent" onClick={() => setShown((s) => s + DELETED_PAGE_SIZE)}>
                  显示更多
                </button>
              )}
            </div>
          )}
        </>
      )}
      {live && <AccountDetailSheet account={live} data={data} onClose={() => setOpen(null)} />}
    </Card>
  );
}

function StorageSection({ data }: { data: AppData }) {
  const [persisted, setPersisted] = useState<boolean | null>(null);
  const [usage, setUsage] = useState<string>('');
  useEffect(() => {
    navigator.storage?.persisted?.().then(setPersisted).catch(() => {});
    navigator.storage?.estimate?.().then((e) => setUsage(e.usage ? `${(e.usage / 1024).toFixed(0)} KB` : '')).catch(() => {});
  }, []);
  const lastBackup = data.settings.find((s) => s.key === 'lastBackupAt')?.value as number | undefined;
  return (
    <Card>
      <ul className="rows-inset text-[15px]">
        <li className="flex min-h-12 min-w-0 items-center justify-between gap-3 py-1.5">
          <span className="shrink-0">数据存储</span>
          <span className="min-w-0 truncate text-right text-sub">仅本机浏览器</span>
        </li>
        <li className="flex min-h-12 min-w-0 items-center justify-between gap-3 py-1.5">
          <span className="shrink-0">持久化存储</span>
          <span className="tabular min-w-0 truncate text-right text-sub">
            {persisted === null ? '未知' : persisted ? '已开启' : '未开启'}
            {usage && ` · 已用 ${usage}`}
          </span>
        </li>
        <li className="flex min-h-12 min-w-0 items-center justify-between gap-3 py-1.5">
          <span className="shrink-0">上次完整备份</span>
          <span className="tabular min-w-0 truncate text-right text-sub">{lastBackup ? formatDateTime(lastBackup) : '从未'}</span>
        </li>
        <li>
          <Explain label="隐私与注意事项">
            <p>• 所有数据仅保存在本设备浏览器的 IndexedDB，不上传任何服务器。</p>
            <p>• 不连接银行、微信、支付宝，也不需要任何账号密码；交易所为可选只读同步（见上方「交易所同步」，目前支持 OKX）：只有你自己填入只读 API 密钥后才会联网读取余额，密钥只存本机、绝不进入备份导出。</p>
            {persisted === false && <p>• 持久化存储未开启：建议添加到主屏幕使用，并定期备份。</p>}
            <p>• 请只保留一枚主屏幕图标；重复添加会产生另一份互不相通的数据。正式地址：https://serene899.github.io/money-where/</p>
          </Explain>
        </li>
      </ul>
      <p className="mt-3 text-center text-xs text-faint">钱在哪 v{APP_VERSION} · LIFEOS 项目 03</p>
    </Card>
  );
}

export default function Settings({ data }: { data: AppData }) {
  // v0.13.11：iOS 设置式分组——小号灰字分组标题紧贴下方卡片（6px），组与组之间留 28px
  return (
    <div className="space-y-7">
      <section className="space-y-1.5">
        <GroupTitle>备份与恢复</GroupTitle>
        <BackupSection data={data} />
      </section>
      <section className="space-y-1.5">
        <GroupTitle>数据自检</GroupTitle>
        <SelfCheckSection data={data} />
      </section>
      <section className="space-y-1.5">
        <GroupTitle>交易所同步</GroupTitle>
        <ExchangeSyncSection data={data} />
      </section>
      <section className="space-y-1.5">
        <GroupTitle>提供给「人生K线图」</GroupTitle>
        <LifeosSection data={data} />
      </section>
      <section className="space-y-1.5">
        <GroupTitle>汇率（用于折算总额）</GroupTitle>
        <RatesSection data={data} />
      </section>
      <section className="space-y-1.5">
        <GroupTitle>分类</GroupTitle>
        <CategoriesSection data={data} />
      </section>
      <ArchivedSection data={data} />
      <section className="space-y-1.5">
        <GroupTitle>本机存储与隐私</GroupTitle>
        <StorageSection data={data} />
      </section>
    </div>
  );
}
