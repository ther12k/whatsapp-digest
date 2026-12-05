import { useState } from 'react';
import { ArrowUpRight } from 'lucide-react';
import { cn } from '@/utils/cn';
import type { Digest } from '@/data/digests';
import { TODAY, WEEKDAYS, fmtDay, fmtDayShort, pad } from '@/lib/utils';

/* ---------------- Sparkline ---------------- */
export function Sparkline({ values, className }: { values: number[]; className?: string }) {
  const w = 104;
  const h = 28;
  const max = Math.max(1, ...values);
  const min = Math.min(...values);
  const span = Math.max(1, max - min);
  const pts = values.map((v, i) => [(i / Math.max(1, values.length - 1)) * (w - 6) + 3, h - 4 - ((v - min) / span) * (h - 8)]);
  const d = pts.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
  const area = pts.length ? `${d} L${pts[pts.length - 1][0].toFixed(1)},${h} L${pts[0][0].toFixed(1)},${h} Z` : '';
  const last = pts[pts.length - 1];
  return (
    <svg viewBox={`0 0 ${w} ${h}`} className={cn('h-7 w-24 overflow-visible', className)} preserveAspectRatio="none" aria-hidden>
      {area && <path d={area} className="fill-primary/12" />}
      <path d={d} fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinejoin="round" strokeLinecap="round" className="text-primary" />
      {last && <circle cx={last[0]} cy={last[1]} r="2.4" className="fill-primary" />}
    </svg>
  );
}

/* ---------------- Day bars ---------------- */
export function DayBars({
  data,
  className,
  height = 108,
  onSelectDay,
}: {
  data: { day: string; count: number }[];
  className?: string;
  height?: number;
  onSelectDay?: (day: string) => void;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const max = Math.max(1, ...data.map((d) => d.count));
  let maxIdx = 0;
  data.forEach((d, i) => {
    if (d.count >= data[maxIdx].count) maxIdx = i;
  });

  return (
    <div className={cn('relative flex items-end gap-1.5 pt-7', className)} style={{ height }}>
      {data.map((d, i) => {
        const isHover = hover === i;
        const isPeakIdle = hover === null && i === maxIdx;
        const on = isHover || isPeakIdle;
        const barPct = Math.max(12, Math.round((d.count / max) * 100));
        return (
          <button
            key={d.day}
            type="button"
            onMouseEnter={() => setHover(i)}
            onMouseLeave={() => setHover(null)}
            onFocus={() => setHover(i)}
            onBlur={() => setHover(null)}
            onClick={() => onSelectDay?.(d.day)}
            className="group relative flex h-full flex-1 items-end focus:outline-none"
            aria-label={`${d.count} messages on ${fmtDayShort(d.day)}`}
          >
            {isHover && (
              <span className="anim-fade pointer-events-none absolute -top-6 left-1/2 z-20 inline-flex -translate-x-1/2 items-center gap-1 whitespace-nowrap rounded-md bg-ink px-2 py-0.5 font-mono text-[10px] font-medium tabular text-bg shadow-sm">
                {d.count} · {fmtDayShort(d.day)}
                {onSelectDay && <ArrowUpRight size={10} className="opacity-75" />}
              </span>
            )}
            {isPeakIdle && (
              <span className="pointer-events-none absolute -top-6 left-1/2 z-10 -translate-x-1/2 whitespace-nowrap rounded-md bg-primary px-1.5 py-0.5 font-mono text-[10px] font-semibold tabular text-primary-fg shadow-sm">
                {d.count}
              </span>
            )}
            <span
              className={cn(
                'grow-y w-full rounded-t-[4px] transition-all duration-150',
                on ? 'bg-primary shadow-xs' : 'bg-primary-soft-2/85 group-hover:bg-primary/65',
              )}
              style={{ height: `${barPct}%`, animationDelay: `${i * 18}ms` }}
            />
          </button>
        );
      })}
    </div>
  );
}

/* ---------------- Coverage calendar ---------------- */
export function CoverageGrid({
  digest,
  counts,
  weekStartsOn = 'Monday',
  onSelectDay,
  onSelectGap,
}: {
  digest: Digest;
  counts: Record<string, number>;
  weekStartsOn?: string;
  onSelectDay?: (day: string) => void;
  onSelectGap?: () => void;
}) {
  const coverage = digest.coverage;
  const mondayFirst = weekStartsOn === 'Monday';
  const headers = mondayFirst ? [...WEEKDAYS.slice(1), WEEKDAYS[0]] : WEEKDAYS;
  const lead = mondayFirst ? (coverage.firstWeekday + 6) % 7 : coverage.firstWeekday;

  const [hovered, setHovered] = useState<{ day: string; d: number; n: number; gap: boolean; future: boolean } | null>(null);
  const cells: Array<{ d: number; day: string; n: number } | null> = [];
  for (let i = 0; i < lead; i++) cells.push(null);
  for (let d = 1; d <= coverage.daysInMonth; d++) {
    const day = `${coverage.daysInMonth === 30 ? '2026-11' : '2026-12'}-${pad(d)}`;
    cells.push({ d, day, n: counts[day] ?? 0 });
  }
  const todayN = Number(TODAY.slice(-2));

  return (
    <div>
      <div className="grid grid-cols-7 gap-1">
        {headers.map((w) => (
          <div key={w} className="mono-label pb-1 text-center text-[9px]">
            {w[0]}
          </div>
        ))}
        {cells.map((c, i) => {
          if (!c) return <span key={'e' + i} />;
          const gap = coverage.gapDays.includes(c.d);
          const stored = c.n > 0;
          const future = digest.status === 'open' && c.d > todayN;
          const clickable = (stored && !!onSelectDay) || (gap && !!onSelectGap);
          return (
            <button
              key={c.day}
              type="button"
              disabled={!clickable}
              onMouseEnter={() => setHovered({ ...c, gap, future })}
              onMouseLeave={() => setHovered(null)}
              onFocus={() => setHovered({ ...c, gap, future })}
              onBlur={() => setHovered(null)}
              onClick={() => {
                if (gap) onSelectGap?.();
                else if (stored) onSelectDay?.(c.day);
              }}
              aria-label={`${fmtDayShort(c.day)} · ${gap ? 'coverage gap' : stored ? `${c.n} messages` : future ? 'outside open window' : 'no messages'}`}
              className={cn(
                'relative flex aspect-square w-full items-center justify-center rounded-[5px] border font-mono text-[9px] tabular transition-all',
                gap
                  ? 'border-bad/45 bg-bad/16 text-bad hover:scale-110 hover:border-bad'
                  : stored
                    ? 'border-primary/45 bg-primary/75 text-primary-fg hover:scale-110 hover:bg-primary'
                    : 'border-line bg-card-2 text-ink-3/60',
                !clickable && 'cursor-default',
                digest.status === 'open' && c.d === todayN && 'ring-2 ring-primary ring-offset-1 ring-offset-card',
              )}
            >
              <span className={cn('opacity-0 transition-opacity', hovered?.day === c.day && 'opacity-100')}>{c.d}</span>
            </button>
          );
        })}
      </div>

      <div className="mt-2.5 flex min-h-[26px] items-center justify-between rounded-lg border border-line bg-card-2/80 px-2.5 py-1 text-[11px]">
        {hovered ? (
          <>
            <span className="font-medium text-ink">{fmtDay(hovered.day, true)}</span>
            <span className={cn('font-mono text-[10px] tabular', hovered.gap ? 'text-bad' : hovered.n > 0 ? 'text-primary-ink' : 'text-ink-3')}>
              {hovered.gap ? 'gap · open chat ↗' : hovered.n > 0 ? `${hovered.n} msg${hovered.n > 1 ? 's' : ''} · open ↗` : hovered.future ? 'outside window' : '0 stored'}
            </span>
          </>
        ) : (
          <>
            <span className="text-ink-3">Hover or click a day</span>
            <span className="font-mono text-[10px] text-ink-3">jumps to chat</span>
          </>
        )}
      </div>
    </div>
  );
}

/* ---------------- Compact 34-day Chat Timeline Scrubber (1 Nov – 4 Dec) ---------------- */
export function TimelineScrubber({
  counts,
  month,
  activeDay,
  onSelectDay,
  onSelectGap,
}: {
  counts: Record<string, number>;
  month: 'all' | '2026-11' | '2026-12';
  activeDay?: string | null;
  onSelectDay: (day: string) => void;
  onSelectGap: () => void;
}) {
  const [tip, setTip] = useState<string | null>(null);
  const slots: Array<{ day: string; count: number; gap?: boolean; sep?: boolean }> = [];
  if (month === 'all' || month === '2026-11') {
    for (let d = 1; d <= 30; d++) {
      const day = `2026-11-${pad(d)}`;
      slots.push({ day, count: counts[day] ?? 0, gap: d <= 3 });
    }
  }
  if (month === 'all' || month === '2026-12') {
    for (let d = 1; d <= 4; d++) {
      const day = `2026-12-${pad(d)}`;
      slots.push({ day, count: counts[day] ?? 0, sep: d === 1 && month === 'all' });
    }
  }
  const max = Math.max(1, ...slots.map((s) => s.count));

  return (
    <div className="flex items-center gap-3 border-b border-line bg-card/85 px-5 py-1.5">
      <span className="mono-label shrink-0 text-[10px]">
        {month === '2026-11' ? '1–30 Nov' : month === '2026-12' ? '1–4 Dec' : '1 Nov — 4 Dec'}
      </span>
      <div className="flex h-5 flex-1 items-end gap-[3px]">
        {slots.map((s) => {
          const pctH = s.gap ? 55 : s.count > 0 ? Math.max(24, Math.round((s.count / max) * 100)) : 16;
          const isAct = activeDay === s.day || (s.gap && activeDay === 'gap-2026-11');
          return (
            <button
              key={s.day}
              type="button"
              onMouseEnter={() => setTip(s.gap ? 'coverage gap' : `${fmtDayShort(s.day)} · ${s.count} stored`)}
              onMouseLeave={() => setTip(null)}
              onFocus={() => setTip(s.gap ? 'coverage gap' : `${fmtDayShort(s.day)} · ${s.count} stored`)}
              onBlur={() => setTip(null)}
              onClick={() => (s.gap ? onSelectGap() : s.count > 0 ? onSelectDay(s.day) : undefined)}
              aria-label={s.gap ? `${fmtDayShort(s.day)} coverage gap` : `${fmtDayShort(s.day)} · ${s.count} messages`}
              className={cn('group flex h-full flex-1 items-end focus:outline-none', s.sep && 'ml-1.5 border-l border-line-strong pl-1.5')}
            >
              <span
                className={cn(
                  'w-full rounded-[2px] transition-all duration-150',
                  s.gap
                    ? 'bg-bad/45 group-hover:bg-bad'
                    : isAct
                      ? 'bg-primary ring-1 ring-primary'
                      : s.count > 0
                        ? 'bg-primary-soft-2 group-hover:bg-primary'
                        : 'bg-line',
                )}
                style={{ height: `${pctH}%` }}
              />
            </button>
          );
        })}
      </div>
      <span className="w-[152px] shrink-0 text-right font-mono text-[10px] tabular text-ink-3">
        {tip ?? (month === '2026-12' ? '4 active days · 0 gaps' : '3 gap · 31 stored days')}
      </span>
    </div>
  );
}
