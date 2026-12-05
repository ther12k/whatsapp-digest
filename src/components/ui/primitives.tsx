import { useRef, type ButtonHTMLAttributes, type CSSProperties, type HTMLAttributes, type InputHTMLAttributes, type ReactNode } from 'react';
import { ChevronDown, Inbox } from 'lucide-react';
import { cn } from '@/utils/cn';
import { clamp, escapeRe } from '@/lib/utils';
import { useClickOutside } from '@/lib/hooks';

/* ---------------- Button ---------------- */
type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: 'primary' | 'ink' | 'secondary' | 'ghost' | 'soft' | 'danger';
  size?: 'sm' | 'md' | 'lg';
  icon?: ReactNode;
  iconRight?: ReactNode;
};
const VARIANTS: Record<NonNullable<ButtonProps['variant']>, string> = {
  primary: 'bg-primary text-primary-fg shadow-sm hover:brightness-110',
  ink: 'bg-ink text-bg shadow-sm hover:opacity-90',
  secondary: 'bg-card border border-line text-ink shadow-sm hover:border-line-strong hover:bg-card-2',
  ghost: 'text-ink-2 hover:bg-card-2 hover:text-ink',
  soft: 'bg-primary-soft text-primary-ink hover:bg-primary-soft-2',
  danger: 'bg-card border border-line text-bad hover:border-bad/50 hover:bg-bad/5',
};
const SIZES: Record<NonNullable<ButtonProps['size']>, string> = {
  sm: 'h-8 px-3 text-[13px] gap-1.5',
  md: 'h-10 px-4 text-sm gap-2',
  lg: 'h-11 px-5 text-sm gap-2',
};
export function Button({ variant = 'secondary', size = 'md', icon, iconRight, className, children, type = 'button', ...rest }: ButtonProps) {
  return (
    <button
      type={type}
      className={cn(
        'inline-flex select-none items-center justify-center whitespace-nowrap rounded-lg font-medium transition-all duration-150 active:scale-[0.98] disabled:pointer-events-none disabled:opacity-50 [&_svg]:shrink-0',
        SIZES[size],
        VARIANTS[variant],
        className,
      )}
      {...rest}
    >
      {icon}
      {children}
      {iconRight}
    </button>
  );
}

/* ---------------- Card ---------------- */
export function Card({ className, children, ...rest }: HTMLAttributes<HTMLDivElement>) {
  return (
    <div className={cn('rounded-2xl border border-line bg-card shadow-card', className)} {...rest}>
      {children}
    </div>
  );
}
export function CardLabel({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn('mono-label', className)}>{children}</div>;
}

/* ---------------- Badge ---------------- */
export type BadgeTone = 'soft' | 'outline' | 'ok' | 'warn' | 'bad' | 'ink' | 'muted' | 'solid';
const TONES: Record<BadgeTone, string> = {
  soft: 'bg-primary-soft text-primary-ink border-transparent',
  outline: 'bg-card text-ink-2 border-line',
  ok: 'bg-ok/10 text-ok border-transparent',
  warn: 'bg-warn/12 text-warn border-transparent',
  bad: 'bg-bad/10 text-bad border-transparent',
  ink: 'bg-ink text-bg border-transparent',
  muted: 'bg-card-2 text-ink-3 border-line',
  solid: 'bg-primary text-primary-fg border-transparent',
};
export function Badge({ tone = 'outline', dot, pulse, className, children, title }: { tone?: BadgeTone; dot?: boolean; pulse?: boolean; className?: string; children: ReactNode; title?: string }) {
  return (
    <span title={title} className={cn('inline-flex items-center gap-1.5 whitespace-nowrap rounded-md border px-2 py-0.5 font-mono text-[11px] font-medium uppercase tracking-[0.08em]', TONES[tone], className)}>
      {dot && <span className={cn('h-1.5 w-1.5 rounded-full bg-current', pulse && 'dot-pulse')} />}
      {children}
    </span>
  );
}

/* ---------------- Kbd ---------------- */
export function Kbd({ children }: { children: ReactNode }) {
  return <kbd className="inline-flex h-5 items-center rounded border border-line bg-card-2 px-1.5 font-mono text-[10px] text-ink-3">{children}</kbd>;
}

/* ---------------- Avatar ---------------- */
export function Avatar({ initials, hue, size = 32, className, round }: { initials: string; hue: number; size?: number; className?: string; round?: boolean }) {
  return (
    <span
      className={cn('avatar inline-flex shrink-0 select-none items-center justify-center font-mono font-medium', round ? 'rounded-full' : 'rounded-lg', className)}
      style={{ '--h': hue, width: size, height: size, fontSize: Math.max(10, Math.round(size * 0.36)) } as CSSProperties}
    >
      {initials}
    </span>
  );
}
// Avatars are derived deterministically from the id (initials + hue
// from a stable hash). No static participant/chat register is bundled
// anymore — the live rows in src/lib/live.tsx carry the real names,
// and these components only need a stable visual identity.
function derivedAvatar(id: string, prefix: string): { initials: string; hue: number } {
  const seg = id.replace(new RegExp(`^${prefix}-`), '');
  const initials = seg.replace(/[^A-Za-z0-9]/g, '').slice(0, 2).toUpperCase() || '??';
  let hue = 0;
  for (const ch of id) hue = (hue * 31 + ch.charCodeAt(0)) % 360;
  return { initials, hue };
}
export function ParticipantAvatar({ id, size = 32, className }: { id: string; size?: number; className?: string }) {
  const { initials, hue } = derivedAvatar(id, 'p');
  return <Avatar initials={initials} hue={hue} size={size} className={className} />;
}
export function ChatAvatar({ id, size = 32, className }: { id: string; size?: number; className?: string }) {
  const { initials, hue } = derivedAvatar(id, 'd');
  return <Avatar initials={initials} hue={hue} size={size} className={className} />;
}

/* ---------------- Progress ---------------- */
export function Progress({ value, tone = 'primary', height = 'h-2', className, striped }: { value: number; tone?: 'primary' | 'ok' | 'muted'; height?: string; className?: string; striped?: boolean }) {
  return (
    <div className={cn('w-full overflow-hidden rounded-full bg-line', height, className)}>
      <div className={cn('relative h-full overflow-hidden rounded-full transition-[width] duration-700 ease-out', tone === 'primary' ? 'bg-primary' : tone === 'ok' ? 'bg-ok' : 'bg-ink-3')} style={{ width: `${clamp(value, 0, 100)}%` }}>
        {striped && <span className="stripes absolute inset-0" />}
      </div>
    </div>
  );
}
export function SegmentedBar({ total, done, className }: { total: number; done: number; className?: string }) {
  return (
    <div className={cn('flex gap-1', className)}>
      {Array.from({ length: total }).map((_, i) => (
        <span key={i} className={cn('h-1.5 flex-1 rounded-full', i < done ? 'bg-primary' : 'bg-line')} />
      ))}
    </div>
  );
}

/* ---------------- Segmented ---------------- */
export type SegItem<T extends string> = { value: T; label: ReactNode; count?: number; icon?: ReactNode };
export function Segmented<T extends string>({ items, value, onChange, size = 'md', className }: { items: SegItem<T>[]; value: T; onChange: (v: T) => void; size?: 'sm' | 'md'; className?: string }) {
  return (
    <div className={cn('inline-flex items-center gap-0.5 rounded-xl border border-line bg-card-2 p-1', className)}>
      {items.map((it) => {
        const on = it.value === value;
        return (
          <button
            key={it.value}
            type="button"
            onClick={() => onChange(it.value)}
            className={cn(
              'inline-flex items-center gap-2 whitespace-nowrap rounded-lg font-medium transition-all duration-150',
              size === 'sm' ? 'h-7 px-2.5 text-xs' : 'h-8 px-3 text-[13px]',
              on ? 'bg-card text-primary-ink shadow-sm ring-1 ring-line' : 'text-ink-2 hover:text-ink',
            )}
          >
            {it.icon}
            <span>{it.label}</span>
            {it.count !== undefined && <span className={cn('rounded px-1.5 font-mono text-[11px] tabular', on ? 'bg-primary-soft text-primary-ink' : 'bg-line/70 text-ink-3')}>{it.count}</span>}
          </button>
        );
      })}
    </div>
  );
}

/* ---------------- Input ---------------- */
export function Input({ leading, trailing, className, ...rest }: InputHTMLAttributes<HTMLInputElement> & { leading?: ReactNode; trailing?: ReactNode }) {
  return (
    <div className={cn('relative flex items-center', className)}>
      {leading && <span className="pointer-events-none absolute left-3 flex items-center text-ink-3 [&_svg]:h-4 [&_svg]:w-4">{leading}</span>}
      <input
        className={cn(
          'h-10 w-full rounded-lg border border-line bg-card text-sm text-ink shadow-sm transition-colors placeholder:text-ink-3 hover:border-line-strong focus:border-primary focus:outline-none',
          leading ? 'pl-9' : 'pl-3',
          trailing ? 'pr-14' : 'pr-3',
        )}
        {...rest}
      />
      {trailing && <span className="absolute right-2.5 flex items-center gap-1">{trailing}</span>}
    </div>
  );
}

/* ---------------- Select ---------------- */
export function Select<T extends string>({ value, onChange, options, className, size = 'md' }: { value: T; onChange: (v: T) => void; options: { value: T; label: string }[]; className?: string; size?: 'sm' | 'md' }) {
  return (
    <div className={cn('relative inline-flex', className)}>
      <select
        value={value}
        onChange={(e) => onChange(e.target.value as T)}
        className={cn(
          'w-full cursor-pointer appearance-none rounded-lg border border-line bg-card pr-8 text-ink shadow-sm transition-colors hover:border-line-strong focus:border-primary focus:outline-none',
          size === 'sm' ? 'h-8 pl-2.5 text-[13px]' : 'h-10 pl-3 text-sm',
        )}
      >
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
      <ChevronDown size={14} className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-ink-3" />
    </div>
  );
}

/* ---------------- Switch ---------------- */
export function Switch({ checked, onChange, disabled }: { checked: boolean; onChange: (v: boolean) => void; disabled?: boolean }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn('relative h-6 w-11 shrink-0 rounded-full transition-colors duration-200 disabled:opacity-50', checked ? 'bg-primary' : 'bg-line-strong')}
    >
      <span className={cn('absolute left-0.5 top-0.5 h-5 w-5 rounded-full bg-white shadow transition-transform duration-200', checked && 'translate-x-5')} />
    </button>
  );
}

/* ---------------- Highlight ---------------- */
export function Highlight({ text, query }: { text: string; query: string }) {
  const terms = query.trim().split(/\s+/).filter(Boolean).map(escapeRe);
  if (!terms.length) return <>{text}</>;
  const re = new RegExp(`(${terms.join('|')})`, 'ig');
  const test = new RegExp(`^(${terms.join('|')})$`, 'i');
  const parts = text.split(re);
  return (
    <>
      {parts.map((p, i) => (test.test(p) ? <mark key={i}>{p}</mark> : <span key={i}>{p}</span>))}
    </>
  );
}

/* ---------------- Empty state ---------------- */
export function EmptyState({ icon, title, description, action, className }: { icon?: ReactNode; title: string; description?: string; action?: ReactNode; className?: string }) {
  return (
    <div className={cn('flex flex-col items-center justify-center px-6 py-12 text-center', className)}>
      <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-2xl border border-dashed border-line-strong bg-card-2 text-ink-3 [&_svg]:h-5 [&_svg]:w-4">{icon ?? <Inbox />}</div>
      <div className="text-sm font-medium text-ink">{title}</div>
      {description && <p className="mt-1 max-w-sm text-[13px] leading-relaxed text-ink-3">{description}</p>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

/* ---------------- Popover ---------------- */
export function Popover({
  trigger,
  open,
  onClose,
  children,
  align = 'right',
  side = 'bottom',
  className,
  width = 300,
}: {
  trigger: ReactNode;
  open: boolean;
  onClose: () => void;
  children: ReactNode;
  align?: 'left' | 'right';
  side?: 'bottom' | 'top';
  className?: string;
  width?: number;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useClickOutside(ref, onClose, open);
  return (
    <div ref={ref} className="relative inline-flex">
      {trigger}
      {open && (
        <div
          className={cn(
            'anim-pop absolute z-[60] rounded-2xl border border-line bg-card p-4 shadow-pop',
            side === 'top' ? 'bottom-full mb-2' : 'top-full mt-2',
            align === 'right' ? 'right-0' : 'left-0',
            className,
          )}
          style={{ width, maxWidth: 'calc(100vw - 32px)' }}
        >
          {children}
        </div>
      )}
    </div>
  );
}

/* ---------------- Settings row ---------------- */
export function SettingRow({ label, description, children, disabled }: { label: string; description?: string; children: ReactNode; disabled?: boolean }) {
  return (
    <div className={cn('flex items-center justify-between gap-8 py-4', disabled && 'opacity-60')}>
      <div className="min-w-0">
        <div className="text-sm font-medium text-ink">{label}</div>
        {description && <div className="mt-0.5 text-[13px] text-ink-3">{description}</div>}
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  );
}
