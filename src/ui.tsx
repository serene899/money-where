import { useEffect, useRef, useState, type ButtonHTMLAttributes, type PointerEvent as PE, type ReactNode } from 'react';

/* 分类色：低饱和、克制（v0.2.0 调低饱和度，避免廉价感） */
export const CAT_COLORS = ['#d70015', '#3b6ea5', '#5b8c5a', '#8a6d3b', '#a15c5c', '#6b6fa3', '#7a5c8f', '#4f7d7a', '#8c8577', '#5c7a99', '#767676', '#946b54'];

export function Sheet({ open, title, onClose, children }: { open: boolean; title: string; onClose: () => void; children: ReactNode }) {
  const [dragY, setDragY] = useState(0);
  const [dragging, setDragging] = useState(false);
  const dragYRef = useRef(0);
  const dragRef = useRef<{ startY: number; lastY: number; lastT: number; active: boolean; vel: number } | null>(null);

  useEffect(() => {
    if (!open) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prev;
    };
  }, [open]);
  useEffect(() => {
    if (!open) {
      dragYRef.current = 0;
      setDragY(0);
      setDragging(false);
    }
  }, [open]);
  if (!open) return null;

  const onHandlePointerDown = (e: PE) => {
    if (e.button > 0) return;
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
    dragRef.current = { startY: e.clientY, lastY: e.clientY, lastT: performance.now(), active: true, vel: 0 };
    setDragging(true);
  };
  const onHandlePointerMove = (e: PE) => {
    const d = dragRef.current;
    if (!d?.active) return;
    const now = performance.now();
    const dy = Math.max(0, e.clientY - d.startY);
    const dt = Math.max(1, now - d.lastT);
    d.vel = (e.clientY - d.lastY) / dt;
    d.lastY = e.clientY;
    d.lastT = now;
    dragYRef.current = dy;
    setDragY(dy);
  };
  const endDrag = () => {
    const d = dragRef.current;
    if (!d?.active) return;
    d.active = false;
    setDragging(false);
    const dy = dragYRef.current;
    if (dy > 120 || d.vel > 0.65) {
      setDragY(Math.max(dy, 280));
      window.setTimeout(() => onClose(), 180);
    } else {
      dragYRef.current = 0;
      setDragY(0);
    }
  };

  return (
    <div
      className="sheet-overlay fixed inset-0 z-40 flex items-end justify-center bg-black/40"
      style={{ background: `rgba(0,0,0,${0.4 * Math.max(0.2, 1 - dragY / 420)})` }}
      onClick={onClose}
    >
      <div
        className="sheet-panel sheet-glass pb-safe max-h-[92vh] w-full max-w-lg overflow-y-auto [-webkit-overflow-scrolling:touch] rounded-t-[32px]"
        style={{
          transform: dragY ? `translateY(${dragY}px)` : undefined,
          transition: dragging ? 'none' : 'transform 0.38s cubic-bezier(0.32, 0.72, 0.24, 1)',
        }}
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-label={title}
      >
        <div
          className="sheet-glass-head sticky top-0 z-10 border-b border-sep px-5 pb-3.5"
          style={{ touchAction: 'none' }}
          onPointerDown={onHandlePointerDown}
          onPointerMove={onHandlePointerMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
        >
          <div className="mx-auto mb-2.5 mt-2 h-[5px] w-9 rounded-full bg-faint/50" aria-hidden />
          <div className="flex items-center justify-between">
            <h2 className="line-clamp-2 min-w-0 flex-1 pr-2 text-[17px] font-semibold">{title}</h2>
            <button className="press flex min-h-11 min-w-11 items-center justify-center rounded-full bg-surface2 text-xl leading-none text-sub" onClick={onClose} aria-label="关闭">
              ×
            </button>
          </div>
        </div>
        <div className="px-5 py-4">{children}</div>
      </div>
    </div>
  );
}

export function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="mb-4 block">
      <span className="mb-1.5 block text-[13px] font-medium text-sub">{label}</span>
      {children}
      {hint && <span className="mt-1 block text-xs text-faint">{hint}</span>}
    </label>
  );
}

export const inputCls = 'w-full min-h-12 min-w-0 max-w-full rounded-[12px] border border-sep bg-surface2/60 px-3 py-2 text-ink outline-none transition-shadow focus:border-accent focus:shadow-[0_0_0_4px_var(--focus-ring)] disabled:opacity-50';

export function Btn({ kind = 'primary', className = '', ...p }: ButtonHTMLAttributes<HTMLButtonElement> & { kind?: 'primary' | 'ghost' | 'danger' | 'light' }) {
  const k = {
    primary: 'btn-primary text-white disabled:opacity-40',
    ghost: 'bg-transparent text-accent active:bg-accentsoft',
    danger: 'btn-danger text-white disabled:opacity-40',
    light: 'bg-surface2 text-ink active:opacity-70',
  }[kind];
  return <button {...p} className={`press min-h-12 rounded-[14px] px-4 py-2 text-[15px] font-medium ${k} ${className}`} />;
}

/** 分组容器：Liquid Glass 卡片 —— 半透明白 + 模糊 + 高光边 + 柔和分层阴影 */
export function Card({ children, className = '' }: { children: ReactNode; className?: string }) {
  return <section className={`glass-card overflow-hidden rounded-[22px] p-4 ${className}`}>{children}</section>;
}

/** 数据页分组标题（iOS 设置风格的小号灰字） */
export function GroupTitle({ children }: { children: ReactNode }) {
  return <h2 className="px-1 pt-2 text-[13px] font-medium tracking-wide text-sub">{children}</h2>;
}

export function EmptyState({ icon, title, children, action }: { icon?: string; title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <Card className="px-6 py-8 text-center">
      {icon && <p className="text-[44px] leading-none text-faint opacity-70 [filter:grayscale(1)]" aria-hidden>{icon}</p>}
      <p className={`${icon ? 'mt-3' : ''} text-[15px] font-medium text-sub`}>{title}</p>
      {children && <div className="mx-auto mt-1.5 max-w-xs text-xs leading-relaxed text-faint">{children}</div>}
      {action}
    </Card>
  );
}

export function ErrorText({ msg }: { msg: string | null }) {
  if (!msg) return null;
  return <p className="mb-3 rounded-xl bg-dangersoft px-3 py-2 text-sm text-danger">{msg}</p>;
}

let toastSetter: ((m: string | null) => void) | null = null;
export function toast(msg: string) {
  toastSetter?.(msg);
}
export function ToastHost() {
  const [msg, setMsg] = useState<string | null>(null);
  useEffect(() => {
    toastSetter = setMsg;
    return () => {
      toastSetter = null;
    };
  }, []);
  useEffect(() => {
    if (!msg) return;
    const t = setTimeout(() => setMsg(null), 2200);
    return () => clearTimeout(t);
  }, [msg]);
  if (!msg) return null;
  return (
    <div className="pointer-events-none fixed inset-x-0 top-0 z-50 flex justify-center pt-safe">
      <div className="toast-glass mt-3 rounded-full px-4 py-2 text-sm">{msg}</div>
    </div>
  );
}

export function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** 生成文件并下载（iOS Safari 会弹出下载/存储到“文件”） */
export function downloadText(filename: string, text: string, mime = 'application/json') {
  const blob = new Blob([text], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** 系统分享（iPhone 上可“存储到文件”/AirDrop）；不支持时返回 false */
export async function shareText(filename: string, text: string, mime = 'application/json'): Promise<boolean> {
  const file = new File([text], filename, { type: mime });
  const nav = navigator as Navigator & { canShare?: (d: ShareData) => boolean };
  if (nav.share && nav.canShare && nav.canShare({ files: [file] })) {
    try {
      await nav.share({ files: [file], title: filename });
      return true;
    } catch {
      return true; // 用户取消
    }
  }
  return false;
}
