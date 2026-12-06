import { useState, type ReactNode } from 'react';
import { formatMoney } from '../lib/decimal';
import { EXCHANGE_ADAPTERS, PLANNED_EXCHANGES, positionDirectionLabel, type ExchangeAdapter } from '../lib/exchanges';
import {
  deleteExchangeCredentials,
  exchangeCredentialsKey,
  exchangePositionsKey,
  exchangeSyncStateKey,
  parseExchangePositionsCache,
  parseExchangeSyncState,
  parseStoredCredentials,
  saveExchangeCredentials,
  syncExchange,
  type ExchangePositionsCache,
} from '../lib/exchanges/sync';
import { formatDateTime } from '../lib/time';
import type { AppData } from '../useData';
import { Btn, Card, ErrorText, errMsg, Field, inputCls, toast } from '../ui';

/** 与 Settings.tsx 同款的小节标题（该组件未导出，这里按相同视觉规格本地实现，避免循环引用） */
function SectionHead({ glyph, bg, children }: { glyph: string; bg: string; children: ReactNode }) {
  return (
    <div className="flex items-center gap-2.5">
      <span aria-hidden className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-sm font-semibold text-white" style={{ background: bg }}>
        {glyph}
      </span>
      <h2 className="font-semibold">{children}</h2>
    </div>
  );
}

/**
 * 交易所持仓列表（只展示）：数据来自最近一次同步快照，权益里已含未实现盈亏，
 * 所以这里只看、不落账、不计入任何总资产。账户详情与数据页同步面板共用。
 */
export function ExchangePositionsList({ cache }: { cache: ExchangePositionsCache | null }) {
  if (!cache) return <p className="text-sm text-faint">尚未同步过，暂无持仓数据。</p>;
  if (cache.positions.length === 0) return <p className="text-sm text-sub">当前无持仓（{formatDateTime(cache.at)} 同步）。</p>;
  return (
    <ul className="rows-inset text-sm">
      {cache.positions.map((p) => {
        const dir = positionDirectionLabel(p);
        const uplNeg = p.upl.startsWith('-');
        const uplZero = p.upl === '0';
        return (
          <li key={`${p.instId}-${p.posSide}`} className="py-2">
            <div className="flex min-w-0 items-baseline justify-between gap-3">
              <span className="min-w-0 truncate font-medium">
                {p.instId}
                <span className={`ml-2 text-xs font-semibold ${dir === '多' ? 'text-accent' : 'text-danger'}`}>{dir}</span>
                {p.lever && <span className="ml-1.5 text-xs text-faint">{p.lever}x{p.mgnMode === 'cross' ? ' 全仓' : p.mgnMode === 'isolated' ? ' 逐仓' : ''}</span>}
              </span>
              <span className={`tabular shrink-0 font-medium ${uplZero ? 'text-faint' : uplNeg ? 'text-danger' : 'text-accent'}`}>
                {uplZero || uplNeg ? '' : '+'}
                {formatMoney(p.upl, p.ccy || 'USDT')} <span className="text-xs font-normal text-faint">{p.ccy}</span>
              </span>
            </div>
            <p className="tabular mt-0.5 text-xs leading-relaxed text-faint">
              数量 {p.pos}
              {(p.instType === 'SWAP' || p.instType === 'FUTURES') && ' 张'}
              {p.avgPx && ` · 开仓均价 ${formatMoney(p.avgPx, p.ccy || 'USDT')}`}
              {p.markPx && ` · 标记价 ${formatMoney(p.markPx, p.ccy || 'USDT')}`}
              {' · 未实现盈亏'}
            </p>
          </li>
        );
      })}
    </ul>
  );
}

/** 单个平台的同步面板：凭证表单由适配器 credentialFields 驱动，各所字段不同也无需改这里 */
function AdapterPanel({ adapter, data }: { adapter: ExchangeAdapter; data: AppData }) {
  const creds = parseStoredCredentials(data.settings.find((s) => s.key === exchangeCredentialsKey(adapter.id))?.value, adapter);
  const state = parseExchangeSyncState(data.settings.find((s) => s.key === exchangeSyncStateKey(adapter.id))?.value);
  const cache = parseExchangePositionsCache(data.settings.find((s) => s.key === exchangePositionsKey(adapter.id))?.value);
  const [values, setValues] = useState<Record<string, string>>({});
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  async function runSync() {
    setBusy(true);
    setErr(null);
    try {
      const r = await syncExchange(adapter);
      if (r.ok) toast(`${adapter.displayName} 同步完成：新建 ${r.created} 个、更新 ${r.updated} 个账户，持仓 ${r.positions} 笔`);
      else setErr(r.error);
    } catch (e) {
      setErr(errMsg(e));
    } finally {
      setBusy(false);
    }
  }

  async function saveAndSync() {
    setBusy(true);
    setErr(null);
    try {
      await saveExchangeCredentials(adapter, values);
      setValues({});
      const r = await syncExchange(adapter);
      if (r.ok) toast(`已连接 ${adapter.displayName} 并同步：新建 ${r.created} 个、更新 ${r.updated} 个账户，持仓 ${r.positions} 笔`);
      else setErr(`凭证已保存，但首次同步失败：${r.error}`);
    } catch (e) {
      setErr(errMsg(e));
    } finally {
      setBusy(false);
    }
  }

  const staleError = state?.lastError && (state.lastOkAt === 0 || state.lastAttemptAt > state.lastOkAt) ? state.lastError : null;
  const firstFieldValue = creds ? creds.values[adapter.credentialFields[0].key] : '';
  const formComplete = adapter.credentialFields.every((f) => (values[f.key] ?? '').trim());

  return (
    <div>
      {!creds ? (
        <div className="mt-3">
          <div className="rounded-xl bg-surface2 p-3 text-sm leading-relaxed">
            <p className="font-medium">先在 {adapter.displayName} 创建一个只读 API Key：</p>
            <ol className="mt-1.5 list-decimal space-y-1 pl-5 text-sub">
              {adapter.setupSteps.map((s) => (
                <li key={s}>{s}</li>
              ))}
            </ol>
          </div>
          <p className="mt-2 rounded-xl bg-warnsoft px-3 py-2.5 text-xs leading-relaxed">
            密钥只保存在这台设备的浏览器里，用来在本机给请求签名；不会上传到任何服务器，也不会进入备份导出文件。但能打开这台设备浏览器的人仍可能接触到它，请给设备设置锁屏密码，并只使用只读密钥。
          </p>
          <div className="mt-3">
            {adapter.credentialFields.map((f) => (
              <Field key={f.key} label={f.label}>
                <input
                  className={inputCls}
                  type={f.secret ? 'password' : 'text'}
                  value={values[f.key] ?? ''}
                  onChange={(e) => setValues((v) => ({ ...v, [f.key]: e.target.value }))}
                  autoComplete="off"
                  autoCapitalize="off"
                  placeholder={f.placeholder}
                />
              </Field>
            ))}
          </div>
          <ErrorText msg={err} />
          <Btn className="w-full" disabled={busy || !formComplete} onClick={saveAndSync}>
            {busy ? '正在连接并同步…' : '保存凭证并同步'}
          </Btn>
        </div>
      ) : (
        <div className="mt-3">
          <p className="text-sm">
            已连接 {adapter.displayName}（{adapter.credentialFields[0].label} 末 4 位 ••••<span className="tabular">{firstFieldValue.slice(-4)}</span>）
            {creds.createdAt > 0 && <span className="text-xs text-faint"> · 添加于 {formatDateTime(creds.createdAt)}</span>}
          </p>
          {state && state.lastOkAt > 0 ? (
            <p className="mt-1 text-xs leading-relaxed text-faint">
              上次同步 {formatDateTime(state.lastOkAt)}：新建 {state.createdAccounts} 个、更新 {state.updatedAccounts} 个账户，持仓 {state.positionCount} 笔。
            </p>
          ) : (
            <p className="mt-1 text-xs text-faint">尚未成功同步过。</p>
          )}
          {state && state.conflicts.length > 0 && (
            <p className="mt-2 rounded-lg bg-warnsoft px-2 py-1.5 text-xs leading-relaxed">
              ⚠ 以下账户名与手动账户重名，本次同步已跳过、没有接管：{state.conflicts.join('；')}。如需同步，请先给手动账户改个名字。
            </p>
          )}
          {staleError && (
            <p className="mt-2 rounded-lg bg-warnsoft px-2 py-1.5 text-xs leading-relaxed">
              ⚠ 同步失败：{staleError}
              {state && state.lastOkAt > 0 ? `当前显示的是 ${formatDateTime(state.lastOkAt)} 同步到的数据。` : ''}
            </p>
          )}
          <ErrorText msg={err} />
          <div className="mt-3 grid grid-cols-2 gap-2">
            <Btn disabled={busy} onClick={runSync}>
              {busy ? '同步中…' : '立即同步'}
            </Btn>
            {confirmDelete ? (
              <Btn
                kind="danger"
                disabled={busy}
                onClick={async () => {
                  await deleteExchangeCredentials(adapter);
                  setConfirmDelete(false);
                  toast(`已删除 ${adapter.displayName} 凭证与持仓缓存（已同步的账户和历史保留）`);
                }}
              >
                确认删除凭证
              </Btn>
            ) : (
              <Btn kind="light" className="text-danger" onClick={() => setConfirmDelete(true)}>
                删除凭证
              </Btn>
            )}
          </div>
          <div className="mt-4 border-t border-sep pt-3">
            <p className="mb-1 text-sm font-medium">{adapter.displayName} 持仓（只展示，不计入总资产）</p>
            <ExchangePositionsList cache={cache} />
          </div>
        </div>
      )}
    </div>
  );
}

export default function ExchangeSyncSection({ data }: { data: AppData }) {
  // 默认选中第一个已连接的平台（都没有则第一个可用平台）
  const connectedId = EXCHANGE_ADAPTERS.find((a) => parseStoredCredentials(data.settings.find((s) => s.key === exchangeCredentialsKey(a.id))?.value, a))?.id;
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = EXCHANGE_ADAPTERS.find((a) => a.id === (selectedId ?? connectedId)) ?? EXCHANGE_ADAPTERS[0];

  return (
    <Card>
      <SectionHead glyph="⇅" bg="#3b6ea5">交易所同步</SectionHead>
      <p className="mt-1 text-sm leading-relaxed text-sub">
        可选功能：在交易所自建<strong>只读</strong> API 密钥、填进来后，打开 App 时自动把该所的账户余额同步进来，合约持仓只展示、不重复计入总资产。本 App 永远不会下单、划转或提币。
      </p>
      <div className="mt-3 flex flex-wrap gap-2">
        {EXCHANGE_ADAPTERS.map((a) => {
          const connected = !!parseStoredCredentials(data.settings.find((s) => s.key === exchangeCredentialsKey(a.id))?.value, a);
          return (
            <button
              key={a.id}
              type="button"
              onClick={() => setSelectedId(a.id)}
              className={`press min-h-11 rounded-full px-3.5 text-sm ${selected?.id === a.id ? 'btn-primary text-white' : 'glass-chip text-ink'}`}
            >
              {a.displayName}
              {connected && <span className="ml-1 text-xs opacity-80">· 已连接</span>}
            </button>
          );
        })}
        {PLANNED_EXCHANGES.map((p) => (
          <span key={p.id} className="flex min-h-11 cursor-not-allowed items-center rounded-full border border-dashed border-sep px-3.5 text-sm text-faint" title="该平台尚未接入">
            {p.displayName}
            <span className="ml-1 text-xs">· 后续接入</span>
          </span>
        ))}
      </div>
      {selected && <AdapterPanel key={selected.id} adapter={selected} data={data} />}
    </Card>
  );
}
