import { Check, Lock, ShieldCheck, Sparkles } from 'lucide-react';
import { useUI } from '@/lib/ui';
import { useLive } from '@/lib/live';
import { Badge, Button, CardLabel, Kbd } from '@/components/ui/primitives';
import { Dialog } from '@/components/ui/overlay';
import { TABLE_COUNT } from '@/data';

const SHORTCUTS: Array<[string, string[]]> = [
  ['Search workspace & actions', ['⌘K']],
  ['Jump to File 01 – File 07', ['1', '…', '7']],
  ['Previous / next exhibit in viewer', ['←', '→']],
  ['Previous / next match in chat search', ['⇧↵', '↵']],
  ['Open ledger reference & shortcuts', ['?']],
  ['Close any dialog, drawer, or popover', ['Esc']],
];

const RECONCILIATION = [
  ['Live archive', 'Chats, messages, search, jobs and schema are fetched from the server API after login.'],
  ['Digest not yet generated', 'No message excerpts or archive-specific topic indexes are bundled with the application.'],
  ['Jobs are live rows', 'Sync and job status come from the server; digest generation and scheduling are not configured.'],
  ['Media metadata', 'Stored message rows may include attachment metadata; the database backup does not include media files.'],
];

export function DesignNotesDialog() {
  const { notesOpen, setNotes } = useUI();
  const live = useLive();
  const TOTAL = live.total;
  return (
    <Dialog
      open={notesOpen}
      onClose={() => setNotes(false)}
      width={640}
      title={
        <span className="inline-flex items-center gap-2">
          <span>Ledger reference & design notes</span>
          <Badge tone="soft">§4 UI/UX</Badge>
        </span>
      }
      subtitle="Read-only invariants, keyboard shortcuts, and source-of-truth reconciliation."
      footer={
        <Button variant="primary" onClick={() => setNotes(false)}>
          Done
        </Button>
      }
    >
      <div className="space-y-5">
        <div className="grid grid-cols-3 gap-2.5">
          {[
            ['Archive ledger', `${TOTAL.all} msgs (${TOTAL.nov} Nov · ${TOTAL.dec} Dec)`],
            ['Content split', `${TOTAL.text} text-only · ${TOTAL.media} media · ${TOTAL.participants} senders`],
            ['Schema & gateway', `${TABLE_COUNT} SQLite tables · 5 read-only calls`],
          ].map(([k, v]) => (
            <div key={k} className="rounded-xl border border-line bg-card-2 p-3">
              <div className="mono-label">{k}</div>
              <div className="mt-1 text-xs font-medium text-ink">{v}</div>
            </div>
          ))}
        </div>

        <div>
          <CardLabel className="mb-2">Keyboard navigation</CardLabel>
          <div className="grid grid-cols-2 gap-x-6 gap-y-2 rounded-xl border border-line bg-card-2/60 px-4 py-3">
            {SHORTCUTS.map(([label, keys]) => (
              <div key={label} className="flex items-center justify-between gap-2 text-xs text-ink-2">
                <span className="truncate">{label}</span>
                <span className="inline-flex shrink-0 items-center gap-1">
                  {keys.map((k) => (
                    <Kbd key={k}>{k}</Kbd>
                  ))}
                </span>
              </div>
            ))}
          </div>
        </div>

        <div>
          <CardLabel className="mb-2 flex items-center gap-1.5">
            <Sparkles size={12} className="text-primary" /> Source-of-truth & data rules
          </CardLabel>
          <ul className="space-y-2.5">
            {RECONCILIATION.map(([head, body]) => (
              <li key={head} className="rounded-xl border border-line bg-card px-3.5 py-2.5">
                <div className="flex items-center gap-2 text-[13px] font-medium text-ink">
                  <Check size={13} className="shrink-0 text-ok" />
                  {head}
                </div>
                <p className="mt-0.5 pl-5 text-xs leading-relaxed text-ink-3">{body}</p>
              </li>
            ))}
          </ul>
        </div>

        <div className="flex items-center justify-between rounded-xl border border-primary/20 bg-primary-soft/50 px-3.5 py-2.5 text-xs text-primary-ink">
          <span className="inline-flex items-center gap-1.5 font-medium">
            <Lock size={12} /> Strict read-only WhatsApp posture — no sending, pairing, or group mutations.
          </span>
          <span className="inline-flex items-center gap-1 font-mono text-[10px]">
            <ShieldCheck size={12} /> {live.total.all} real messages
          </span>
        </div>
      </div>
    </Dialog>
  );
}
