import { useEffect, useRef, useState, type ComponentType } from 'react';
import { useData } from './useData';
import { syncFundHoldings } from './lib/funds';
import { refreshAutoFxIfStale } from './lib/fx';
import { EXCHANGE_ADAPTERS } from './lib/exchanges';
import { exchangeCredentialsKey, exchangeSyncStateKey, parseExchangeSyncState, parseStoredCredentials, shouldAutoSyncExchange, syncExchange } from './lib/exchanges/sync';
import { backfillAccountPlatforms } from './lib/platform';
import { ToastHost } from './ui';
import Overview from './components/Overview';
import History from './components/History';
import Settings from './components/Settings';

type Tab = 'overview' | 'history' | 'settings';

// 底栏图标（v0.12.1）：统一描边（1.9）的线条 SVG，stroke=currentColor 跟随选中态着色。
// 旧版用字体字形（◎/↺/⚙），其中 ⚙ 在 iOS 上渲染成金属质感的实心齿轮图，与其余线条图标
// 风格不一致且糊成一团——改为同粗细线条路径后三者视觉重量一致（齿轮/回转箭头为 Feather 式线条路径）。
function OverviewIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <circle cx="12" cy="12" r="8.5" />
      <circle cx="12" cy="12" r="1.7" fill="currentColor" stroke="none" />
    </svg>
  );
}
function HistoryIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <polyline points="1 4 1 10 7 10" />
      <path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10" />
    </svg>
  );
}
function SettingsIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z" />
    </svg>
  );
}

const TABS: { id: Tab; label: string; Icon: ComponentType<{ className?: string }> }[] = [
  { id: 'overview', label: '总览', Icon: OverviewIcon },
  { id: 'history', label: '历史', Icon: HistoryIcon },
  { id: 'settings', label: '数据', Icon: SettingsIcon },
];

export default function App() {
  const [tab, setTab] = useState<Tab>('overview');
  const data = useData();
  // 打开 App 时静默同步一次基金净值（有持仓才联网；失败不打扰，数据经 useLiveQuery 自动刷新）
  const syncedRef = useRef(false);
  useEffect(() => {
    if (!data || syncedRef.current || data.fundHoldings.length === 0) return;
    syncedRef.current = true;
    void syncFundHoldings().catch(() => undefined);
  }, [data]);
  // 打开 App 时刷新自动汇率（12 小时节流在 lib/fx 内；纯公共数据请求，失败静默保留旧值）
  const fxRef = useRef(false);
  useEffect(() => {
    if (fxRef.current) return;
    fxRef.current = true;
    void refreshAutoFxIfStale().catch(() => undefined);
  }, []);
  // 打开 App 时自动同步交易所（v0.10.0）：遍历已注册适配器，仅对已填只读凭证且距上次尝试
  // 超过 60 秒的平台同步；与基金同步并列、互不阻塞；失败只记状态（数据页可见），不改动已有数据
  const exchangeSyncRef = useRef(false);
  useEffect(() => {
    if (!data || exchangeSyncRef.current) return;
    const due = EXCHANGE_ADAPTERS.filter((adapter) => {
      if (!parseStoredCredentials(data.settings.find((s) => s.key === exchangeCredentialsKey(adapter.id))?.value, adapter)) return false;
      return shouldAutoSyncExchange(parseExchangeSyncState(data.settings.find((s) => s.key === exchangeSyncStateKey(adapter.id))?.value));
    });
    if (!due.length) return;
    exchangeSyncRef.current = true;
    for (const adapter of due) void syncExchange(adapter).catch(() => undefined);
  }, [data]);
  // 存量交易所账户的平台字段回填（v0.8.3，一次性惰性迁移；settings 标记保证只跑一次，失败下次再试）
  const platformRef = useRef(false);
  useEffect(() => {
    if (!data || platformRef.current) return;
    platformRef.current = true;
    void backfillAccountPlatforms().catch(() => undefined);
  }, [data]);

  return (
    <div className="native-shell">
      <ToastHost />
      <main key={tab} className="native-content">
        <div className="mx-auto max-w-lg px-4 py-6">
          {tab !== 'overview' && <h1 className="large-title mb-4">{tab === 'history' ? '历史' : '数据'}</h1>}
        {!data ? (
          <p className="py-20 text-center text-faint">加载中…</p>
        ) : tab === 'overview' ? (
          <Overview
            data={data}
            onGoBackup={() => {
              setTab('settings');
              // 切到数据页后滚动到备份区（等新页挂载完成）
              setTimeout(() => document.getElementById('backup-section')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 80);
            }}
          />
        ) : tab === 'history' ? (
          <History data={data} />
        ) : (
          <Settings data={data} />
        )}
        </div>
      </main>
      <nav className="native-bar" aria-label="主导航">
        {TABS.map(({ id, Icon, label }) => (
          <button key={id} type="button" data-nav-tab={id} onClick={() => setTab(id)}
            aria-current={tab === id ? 'page' : undefined}>
            <Icon className="h-6 w-6" />
            <span>{label}</span>
          </button>
        ))}
      </nav>
    </div>
  );
}
