import { useState } from 'react';
import { Lock } from 'lucide-react';
import type { Citation } from '@/data/digests';
import { kindLabel } from '@/data';
import { useLive } from '@/lib/live';
import { fmtDayShort } from '@/lib/utils';

/** Renders digest prose, turning [[E-104]] markers into clickable exhibit chips with hover previews. */
export function DigestRich({ text, citations, onCite }: { text: string; citations: Citation[]; onCite: (code: string) => void }) {
  const parts = text.split(/(\[\[E-\d+\]\])/g);
  return (
    <>
      {parts.map((p, i) => {
        const m = /^\[\[(E-\d+)\]\]$/.exec(p);
        if (!m) return <span key={i}>{p}</span>;
        const cit = citations.find((c) => c.code === m[1]);
        return <ExhibitChip key={i} code={m[1]} gid={cit?.gid} onCite={onCite} />;
      })}
    </>
  );
}

function ExhibitChip({ code, gid, onCite }: { code: string; gid?: string; onCite: (code: string) => void }) {
  const [open, setOpen] = useState(false);
  const live = useLive();
  const msg = gid ? live.messageIndex.get(gid) : undefined;
  const sender = msg ? live.participantMap.get(msg.senderId) : undefined;

  return (
    <span
      className="relative mx-0.5 inline-block align-baseline"
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
    >
      <button
        type="button"
        disabled={!gid}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onClick={() => onCite(code)}
        className="inline-flex -translate-y-[1px] items-center gap-1 rounded-md border border-primary/20 bg-primary-soft px-1.5 py-px font-mono text-[11px] font-medium text-primary-ink transition-all hover:border-primary/45 hover:bg-primary-soft-2 disabled:opacity-50"
        aria-label={`Open exhibit ${code}`}
      >
        {code}
      </button>

      {open && msg && (
        <span
          role="tooltip"
          className="anim-pop pointer-events-none absolute bottom-full left-1/2 z-40 mb-2 block w-[290px] -translate-x-1/2 rounded-xl border border-line bg-card p-3 text-left shadow-pop"
        >
          <span className="flex items-center justify-between gap-2 text-xs">
            <span className="font-semibold text-ink">{sender?.name ?? 'Unknown'}</span>
            <span className="font-mono text-[10px] text-ink-3">
              {code} · {msg.gid} · {fmtDayShort(msg.day)} {msg.time}
            </span>
          </span>
          {msg.body ? (
            <span className="mt-1.5 block border-l-2 border-primary pl-2 text-[12px] leading-snug text-ink-2">
              “{msg.body}”
            </span>
          ) : (
            <span className="mt-1.5 flex items-center gap-1.5 rounded-md bg-card-2 px-2 py-1.5 text-[11px] leading-snug text-ink-3">
              <Lock size={11} className="shrink-0" />
              <span>{kindLabel(msg)} in ledger · sha {msg.hash}</span>
            </span>
          )}
          <span className="mt-1.5 block font-mono text-[10px] uppercase tracking-[0.1em] text-primary-ink">
            Click to inspect exhibit →
          </span>
        </span>
      )}
    </span>
  );
}
