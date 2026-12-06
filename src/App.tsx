import { useEffect, useLayoutEffect, useRef, useState, type ComponentType } from 'react';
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

const NAV_PAD = 6; // p-1.5
const NAV_GAP = 4; // gap-1
const DRAG_THRESHOLD = 6; // px：超过才算拖动（小于此值走普通点按 click；对齐阅迹）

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

  // ---- 底栏对齐阅迹（v0.13.6）：悬浮玻璃胶囊 + 3D 液态指示块（拖动拉伸/倾斜、弹簧吸附）。
  // 各 Tab 文案/图标/主题青不变；保留 data-tab-pill / data-pill-tab / data-nav-tab 供 e2e。
  const barRef = useRef<HTMLDivElement>(null);
  const [segW, setSegW] = useState(0);
  const [drag, setDragState] = useState<{ x: number; stretch: number; skew: number } | null>(null);
  const dragRef = useRef<{ x: number; stretch: number; skew: number } | null>(null);
  const [pressed, setPressed] = useState(false);
  const tabRef = useRef(tab);
  tabRef.current = tab;
  const suppressClickAt = useRef(0);

  useLayoutEffect(() => {
    const el = barRef.current;
    if (!el) return;
    const measure = () => setSegW(Math.max(0, (el.clientWidth - NAV_PAD * 2 - NAV_GAP * (TABS.length - 1)) / TABS.length));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const step = segW + NAV_GAP;
  const tabIdx = TABS.findIndex((t) => t.id === tab);
  const dragging = drag !== null;
  const pillX = drag ? drag.x : tabIdx * step;
  const pillStretch = drag ? drag.stretch : 1;
  const pillSkew = drag ? drag.skew : 0;
  // 药丸当前所在 tab：静止时是选中项，拖动时按药丸位置就近取整（e2e 与 data-pill-tab 依赖此口径）
  const pillIdx = segW > 0 && step > 0 ? Math.min(TABS.length - 1, Math.max(0, Math.round(pillX / step))) : tabIdx;
  const pillTab = TABS[pillIdx];

  function setDrag(v: { x: number; stretch: number; skew: number } | null) {
    dragRef.current = v;
    setDragState(v);
  }

  function onNavPointerDown(e: React.PointerEvent) {
    if (!segW || e.button > 0) return;
    setPressed(true);
    const d = { startX: e.clientX, baseX: TABS.findIndex((t) => t.id === tabRef.current) * step, moved: false, lastX: e.clientX, lastT: performance.now(), skew: 0 };
    const maxX = (TABS.length - 1) * step;
    const move = (ev: PointerEvent) => {
      const dx = ev.clientX - d.startX;
      if (Math.abs(dx) > DRAG_THRESHOLD) d.moved = true;
      const now = performance.now();
      const vel = (ev.clientX - d.lastX) / Math.max(1, now - d.lastT);
      d.lastX = ev.clientX;
      d.lastT = now;
      d.skew = d.skew * 0.55 + Math.min(7, Math.max(-7, vel * 5)) * 0.45;
      const stretch = 1 + Math.min(1.5, Math.abs(dx) / step) * 0.13;
      setDrag({ x: Math.min(Math.max(d.baseX + dx, 0), maxX), stretch, skew: d.skew });
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      setPressed(false);
      const cur = dragRef.current;
      setDrag(null);
      if (d.moved && cur && step > 0) {
        suppressClickAt.current = Date.now();
        const target = Math.min(TABS.length - 1, Math.max(0, Math.round(cur.x / step)));
        if (TABS[target].id !== tabRef.current) setTab(TABS[target].id);
      }
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  }

  function onTabClick(id: Tab) {
    if (Date.now() - suppressClickAt.current < 350) return;
    setTab(id);
  }


  return (
    <div className="mx-auto flex min-h-full max-w-lg flex-col">
      <ToastHost />
      {/* 顶部标题栏已删除（v0.13.4，所有者反馈）：原 header.app-bar（h1「钱在哪」+「仅存本机」徽标）
          及其滚动态玻璃一并移除；它原本以 pt-safe 承担的刘海/灵动岛避让改由 main 的顶部内边距接管
          （见下 main 的 pt-[calc(env(safe-area-inset-top)+16px)]），三 Tab 共用同一 main，补偿只此一处。 */}
      <main className="flex-1 px-4 pb-[calc(env(safe-area-inset-bottom)+124px)] pt-[calc(env(safe-area-inset-top)+16px)]">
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
      </main>
      <nav
        className="fixed inset-x-0 z-40"
        style={{ bottom: 'calc(env(safe-area-inset-bottom) + 12px)' }}
        aria-label="主导航"
      >
        <div className="mx-auto max-w-lg px-4">
          <div
            ref={barRef}
            className="glass-pill glass-nav relative flex gap-1 rounded-[999px] p-1.5"
            style={{ touchAction: 'none' }}
            onPointerDown={onNavPointerDown}
          >
            <div
              aria-hidden
              data-tab-pill
              data-pill-tab={pillTab.id}
              data-testid="nav-pill"
              className="nav-pill-3d pointer-events-none absolute bottom-1.5 left-1.5 top-1.5 z-0 rounded-[999px]"
              style={{
                width: segW ? segW : undefined,
                opacity: segW ? 1 : 0,
                transform: `translateX(${pillX}px) scaleX(${dragging ? pillStretch : pressed ? 1.05 : 1}) scaleY(${dragging ? 1 - (pillStretch - 1) * 0.35 : pressed ? 1.03 : 1}) skewX(${pillSkew}deg)`,
                filter: dragging || pressed ? 'brightness(1.08)' : undefined,
                transition: dragging
                  ? 'none'
                  : pressed
                    ? 'transform 0.18s ease-out, filter 0.18s ease-out'
                    : 'transform 0.38s cubic-bezier(0.32, 0.72, 0.24, 1), filter 0.65s ease-out',
              }}
            >
              <span className="nav-pill-gloss" />
              <span className="nav-pill-caustic" />
            </div>
            {TABS.map((t) => {
              const activeTab = tab === t.id;
              const Icon = t.Icon;
              return (
                <button
                  key={t.id}
                  type="button"
                  data-nav-tab={t.id}
                  onClick={() => onTabClick(t.id)}
                  aria-current={activeTab ? 'page' : undefined}
                  className={`press relative z-10 flex min-h-[52px] flex-1 flex-col items-center justify-center gap-0.5 rounded-[999px] text-[11.5px] transition-colors ${activeTab ? 'font-semibold text-accent' : 'text-ink/62'}`}
                >
                  <Icon className="h-6 w-6" />
                  <span>{t.label}</span>
                </button>
              );
            })}
          </div>
        </div>
      </nav>
    </div>
  );
}
