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
const DRAG_THRESHOLD = 8; // px：超过才算拖动（小于此值走普通点按 click）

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

  // ---- 底栏滑动药丸（v0.12.1 改版，替代 v0.11.0 的液态玻璃透镜）：
  // 所有者真机反馈透镜「好丑」——凸出的半透明泡泡透出下层账户内容、左缘溢出栏体、克隆图标
  // 与本体并存的机制也绕。整体删除透镜（泡泡/彩虹光晕/克隆图标/拉伸倾斜形变全删），改为
  // 人生K线图同款的栏内滑动药丸：实色柔和青底（--tab-pill 不透明）、位于当前 tab 身后，
  // 点按切换时弹簧滑动，横向拖动时 1:1 跟随手指、松手就近吸附切换。
  // v0.13.3：栏体升级为悬浮玻璃胶囊（玻璃层由 .glass-pill::before 承载，药丸升级为带 rim
  // 高光的玻璃透镜、滑动曲线换 --ease-spring）；拖动后 350ms 点击抑制（防拖动尾巴误触）不动。
  const barRef = useRef<HTMLDivElement>(null);
  const [segW, setSegW] = useState(0);
  const [dragX, setDragXState] = useState<number | null>(null);
  const dragXRef = useRef<number | null>(null);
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
  const dragging = dragX !== null;
  const pillX = dragX ?? tabIdx * step;
  // 药丸当前所在 tab：静止时是选中项，拖动时按药丸位置就近取整（e2e 与 data-pill-tab 依赖此口径）
  const pillIdx = segW > 0 && step > 0 ? Math.min(TABS.length - 1, Math.max(0, Math.round(pillX / step))) : tabIdx;
  const pillTab = TABS[pillIdx];

  function setDragX(v: number | null) {
    dragXRef.current = v;
    setDragXState(v);
  }

  function onNavPointerDown(e: React.PointerEvent) {
    if (!segW || e.button > 0) return;
    const d = { startX: e.clientX, baseX: TABS.findIndex((t) => t.id === tabRef.current) * step, moved: false };
    const maxX = (TABS.length - 1) * step;
    const move = (ev: PointerEvent) => {
      const dx = ev.clientX - d.startX;
      if (Math.abs(dx) > DRAG_THRESHOLD) d.moved = true;
      setDragX(Math.min(Math.max(d.baseX + dx, 0), maxX));
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      const cur = dragXRef.current;
      setDragX(null);
      if (d.moved && cur !== null && step > 0) {
        // 拖动过：吞掉紧随其后的 click，就近吸附切换
        suppressClickAt.current = Date.now();
        const target = Math.min(TABS.length - 1, Math.max(0, Math.round(cur / step)));
        if (TABS[target].id !== tabRef.current) setTab(TABS[target].id);
      }
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  }

  function onTabClick(id: Tab) {
    if (Date.now() - suppressClickAt.current < 350) return; // 刚拖动过，这次 click 是拖动的尾巴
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
      <nav className="fixed inset-x-4 bottom-[calc(env(safe-area-inset-bottom)+12px)] z-30">
        <div ref={barRef} className="glass-pill relative mx-auto flex max-w-lg gap-1 rounded-full p-1.5" style={{ touchAction: 'none' }} onPointerDown={onNavPointerDown}>
          {/* 滑动药丸（v0.12.1）：栏内实色药丸（高 50px、宽 = 单 tab 宽 −12、--tab-pill 不透明底），
              位于当前 tab 的图标+文字身后；transform 驱动位置：拖动时无过渡 1:1 跟手，
              静止/点按切换时弹簧曲线滑过去。pointer-events-none 不挡点按。 */}
          <div
            aria-hidden
            data-tab-pill
            data-pill-tab={pillTab.id}
            className="tab-pill pointer-events-none absolute z-0"
            style={{
              left: NAV_PAD + 6,
              width: segW ? segW - 12 : undefined,
              opacity: segW ? 1 : 0,
              transform: `translateX(${pillX}px)`,
              transition: dragging ? 'none' : 'transform 0.34s cubic-bezier(0.32, 0.72, 0.24, 1)',
            }}
          />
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
                className={`press relative z-10 flex min-h-[54px] flex-1 flex-col items-center justify-center gap-0.5 rounded-full text-[11px] [transition-timing-function:var(--ease-spring)] ${activeTab ? 'font-semibold text-accent' : 'text-sub'}`}
              >
                <Icon className="h-6 w-6" />
                <span>{t.label}</span>
              </button>
            );
          })}
        </div>
      </nav>
    </div>
  );
}
