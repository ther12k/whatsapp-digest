import { useEffect, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { X, Check, Info, RefreshCw } from 'lucide-react';
import { cn } from '@/utils/cn';
import { useUI } from '@/lib/ui';

function useEsc(open: boolean, onClose: () => void) {
  useEffect(() => {
    if (!open) return;
    const k = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', k, true);
    return () => window.removeEventListener('keydown', k, true);
  }, [open, onClose]);
}

/* ---------------- Dialog ---------------- */
export function Dialog({ open, onClose, title, subtitle, children, footer, width = 560, className }: { open: boolean; onClose: () => void; title: ReactNode; subtitle?: ReactNode; children: ReactNode; footer?: ReactNode; width?: number; className?: string }) {
  useEsc(open, onClose);
  if (!open) return null;
  return createPortal(
    <div className="fixed inset-0 z-[80] flex items-center justify-center p-6">
      <div className="anim-fade absolute inset-0 bg-black/45 backdrop-blur-[2px]" onClick={onClose} />
      <div role="dialog" aria-modal="true" className={cn('anim-pop relative flex max-h-[90vh] w-full flex-col rounded-2xl border border-line bg-card shadow-pop', className)} style={{ maxWidth: width }}>
        <div className="flex items-start justify-between gap-4 px-6 pt-5 pb-4">
          <div>
            <div className="text-base font-semibold text-ink">{title}</div>
            {subtitle && <div className="mt-0.5 text-[13px] text-ink-3">{subtitle}</div>}
          </div>
          <button type="button" onClick={onClose} aria-label="Close" className="-mr-2 -mt-1 rounded-lg p-1.5 text-ink-3 transition-colors hover:bg-card-2 hover:text-ink">
            <X size={18} />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto border-t border-line px-6 py-5">{children}</div>
        {footer && <div className="flex items-center justify-end gap-2 border-t border-line px-6 py-4">{footer}</div>}
      </div>
    </div>,
    document.body,
  );
}

/* ---------------- Drawer ---------------- */
export function Drawer({ open, onClose, title, subtitle, children, footer, width = 460 }: { open: boolean; onClose: () => void; title: ReactNode; subtitle?: ReactNode; children: ReactNode; footer?: ReactNode; width?: number }) {
  useEsc(open, onClose);
  if (!open) return null;
  return createPortal(
    <div className="fixed inset-0 z-[80]">
      <div className="anim-fade absolute inset-0 bg-black/35" onClick={onClose} />
      <aside role="dialog" aria-modal="true" className="anim-drawer absolute inset-y-0 right-0 flex w-full flex-col border-l border-line bg-card shadow-pop" style={{ maxWidth: width }}>
        <div className="flex items-start justify-between gap-4 px-6 pt-5 pb-4">
          <div>
            <div className="text-base font-semibold text-ink">{title}</div>
            {subtitle && <div className="mt-0.5 text-[13px] text-ink-3">{subtitle}</div>}
          </div>
          <button type="button" onClick={onClose} aria-label="Close" className="-mr-2 -mt-1 rounded-lg p-1.5 text-ink-3 transition-colors hover:bg-card-2 hover:text-ink">
            <X size={18} />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto border-t border-line px-6 py-5">{children}</div>
        {footer && <div className="flex items-center justify-end gap-2 border-t border-line bg-card px-6 py-4">{footer}</div>}
      </aside>
    </div>,
    document.body,
  );
}

/* ---------------- Toasts ---------------- */
export function ToastHost() {
  const { toasts, dismiss } = useUI();
  if (!toasts.length) return null;
  return createPortal(
    <div className="pointer-events-none fixed bottom-6 right-6 z-[90] flex w-[380px] max-w-[calc(100vw-32px)] flex-col gap-2">
      {toasts.map((t) => (
        <div key={t.id} className="anim-up pointer-events-auto flex items-start gap-3 rounded-xl border border-line bg-card px-4 py-3 shadow-pop">
          <span className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-primary-soft text-primary-ink">
            {t.title.toLowerCase().includes('pull') || t.title.toLowerCase().includes('rebuild') ? <RefreshCw size={13} /> : <Check size={13} />}
          </span>
          <div className="min-w-0 flex-1">
            <div className="text-[13px] font-medium text-ink">{t.title}</div>
            {t.detail && <div className="mt-0.5 text-xs text-ink-3">{t.detail}</div>}
          </div>
          <button type="button" onClick={() => dismiss(t.id)} aria-label="Dismiss" className="-mr-1 rounded p-0.5 text-ink-3 hover:text-ink">
            <X size={14} />
          </button>
        </div>
      ))}
    </div>,
    document.body,
  );
}

/* ---------------- Info note ---------------- */
export function Note({ children, tone = 'info', className }: { children: ReactNode; tone?: 'info' | 'ok' | 'warn'; className?: string }) {
  return (
    <div className={cn('flex items-start gap-2.5 rounded-xl border px-3.5 py-3 text-[13px] leading-relaxed', tone === 'info' && 'border-line bg-card-2 text-ink-2', tone === 'ok' && 'border-primary/25 bg-primary-soft/60 text-primary-ink', tone === 'warn' && 'border-warn/30 bg-warn/8 text-ink-2', className)}>
      <span className={cn('mt-0.5 shrink-0', tone === 'ok' ? 'text-primary' : 'text-ink-3')}>{tone === 'warn' ? <Info size={15} /> : <Info size={15} />}</span>
      <div className="min-w-0">{children}</div>
    </div>
  );
}
