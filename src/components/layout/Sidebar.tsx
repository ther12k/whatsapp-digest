import { Activity, BookOpen, ChevronDown, ChevronRight, Database, GitFork, LayoutGrid, MessageCircle, Search, SlidersHorizontal } from 'lucide-react';
import { useState } from 'react';
import { cn } from '@/utils/cn';
import { navigate, type Page } from '@/lib/router';
import { useStore } from '@/lib/store';
import { useLive } from '@/lib/live';
import { Avatar, Popover } from '@/components/ui/primitives';

type Item = { page: Page; label: string; icon: typeof LayoutGrid; count?: number; live?: boolean; fileNo: string };
const GROUPS: Array<{ label: string; items: Item[] }> = [
  {
    label: 'Workspace',
    items: [
      { page: 'overview', label: 'Overview', icon: LayoutGrid, fileNo: '1' },
      { page: 'chats', label: 'Chats', icon: MessageCircle, fileNo: '2' },
      { page: 'digests', label: 'Digests', icon: BookOpen, fileNo: '3' },
      { page: 'search', label: 'Search', icon: Search, fileNo: '4' },
      { page: 'sync', label: 'Sync & jobs', icon: GitFork, live: true, fileNo: '5' },
    ],
  },
  {
    label: 'System',
    items: [
      { page: 'data', label: 'Data model', icon: Database, fileNo: '6' },
      { page: 'settings', label: 'Settings & policy', icon: SlidersHorizontal, fileNo: '7' },
    ],
  },
];

export function Logo() {
  return (
    <button
      type="button"
      onClick={() => navigate('overview')}
      className="flex w-full items-center gap-3 rounded-xl text-left transition-opacity hover:opacity-90"
    >
      <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-primary text-primary-fg shadow-sm">
        <svg viewBox="0 0 24 24" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M21 11.5a8.4 8.4 0 0 1-9 8.4 8.6 8.6 0 0 1-3.8-.9L3 21l1.9-5.2A8.4 8.4 0 1 1 21 11.5z" />
          <path d="M8 10h8M8 14h5" />
        </svg>
      </div>
      <div className="leading-tight">
        <div className="text-[15px] font-semibold tracking-tight text-ink">WhatsApp Digest</div>
        <div className="mono-label mt-0.5 tracking-[0.18em]">Conversation ledger</div>
      </div>
    </button>
  );
}

export function Sidebar({ page }: { page: Page }) {
  const store = useStore();
  const live = useLive();
  const [ws, setWs] = useState(false);
  const running = (live.jobsApi?.jobs ?? []).filter((j) => String((j as Record<string, unknown>).status) === 'running').length;
  const chatCount = live.chats.length;
  // Stored digests only: a month with no window is not a digest.
  const digestCount = (live.digestsApi?.months ?? []).filter((m) => m.sections > 0).length;

  return (
    <aside className="flex h-screen w-[236px] shrink-0 flex-col border-r border-line bg-bg-soft">
      <div className="px-4 pt-5 pb-4">
        <Logo />
      </div>

      <div className="px-3">
        <Popover
          open={ws}
          onClose={() => setWs(false)}
          align="left"
          width={256}
          trigger={
            <button type="button" onClick={() => setWs((v) => !v)} className="flex w-full items-center gap-3 rounded-xl border border-line bg-card p-2.5 pr-3 text-left shadow-sm transition-colors hover:border-line-strong">
              <Avatar initials="M2" hue={96} size={30} />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5 text-[13px] font-semibold text-ink">
                  <span className="truncate">{store.saved.workspaceName}</span>
                  <ChevronDown size={13} className="shrink-0 text-ink-3" />
                </div>
                <div className="mono-label mt-0.5 tracking-[0.16em]">Personal archive</div>
              </div>
            </button>
          }
        >
          <div className="mono-label mb-2">Workspace</div>
          <div className="text-sm font-medium text-ink">{store.saved.workspaceName}</div>
          <div className="mt-1 text-xs text-ink-3">Personal archive · 1 workspace · local-first (SQLite WAL)</div>
          <div className="mt-3 grid grid-cols-3 gap-2 text-center">
            {[
              [String(chatCount), 'chats'],
              [String(live.total.all), 'messages'],
              [String(digestCount), 'digests'],
            ].map(([n, l]) => (
              <div key={l} className="rounded-lg bg-card-2 px-2 py-2">
                <div className="text-base font-semibold tabular text-ink">{n}</div>
                <div className="mono-label mt-0.5">{l}</div>
              </div>
            ))}
          </div>
          <button type="button" onClick={() => { setWs(false); navigate('settings', { tab: 'general' }); }} className="mt-3 text-xs font-medium text-primary-ink hover:underline">
            Workspace settings ›
          </button>
        </Popover>
      </div>

      <nav className="mt-5 flex-1 overflow-y-auto px-3 pb-3" aria-label="Primary">
        {GROUPS.map((g) => (
          <div key={g.label} className="mb-4">
            <div className="mono-label mb-1.5 px-3">{g.label}</div>
            <ul className="space-y-0.5">
              {g.items.map((it) => {
                const on = it.page === page;
                const Icon = it.icon;
                return (
                  <li key={it.page}>
                    <button
                      type="button"
                      onClick={() => navigate(it.page)}
                      title={`${it.label} (press ${it.fileNo})`}
                      className={cn(
                        'group relative flex h-10 w-full items-center gap-3 rounded-xl px-3 text-left text-sm transition-all',
                        on
                          ? 'bg-primary-soft font-medium text-primary-ink shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--primary)_18%,transparent)]'
                          : 'text-ink-2 hover:bg-card/80 hover:text-ink',
                      )}
                    >
                      <Icon size={17} className={cn('transition-colors', on ? 'text-primary' : 'text-ink-3 group-hover:text-ink-2')} />
                      <span className="flex-1 truncate">{it.label}</span>
                      {it.live ? (
                        <span className={cn('inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 font-mono text-[11px] tabular', on ? 'bg-card/80 text-primary-ink' : 'bg-primary-soft/80 text-primary-ink')}>
                          <span className={cn('h-1.5 w-1.5 rounded-full bg-ok', running > 0 && 'dot-pulse')} />
                          {running}
                        </span>
                      ) : (
                        (it.page === 'chats' ? chatCount : it.page === 'digests' ? digestCount : it.count) !== undefined && (
                          <span className={cn('rounded-full px-2 py-0.5 font-mono text-[11px] tabular', on ? 'bg-card/80 text-primary-ink' : 'text-ink-3')}>
                            {it.page === 'chats' ? chatCount : it.page === 'digests' ? digestCount : it.count}
                          </span>
                        )
                      )}
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
      </nav>

      <div className="px-3 pb-3">
        <div className="rounded-2xl border border-primary/20 bg-primary-soft/55 p-3.5 shadow-xs">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 text-[13px] font-medium text-primary-ink">
              <span className="dot-pulse h-2 w-2 rounded-full bg-ok" />
              Archive is healthy
            </div>
            <Activity size={15} className="text-primary" />
          </div>
          <div className="mt-1.5 text-xs leading-relaxed text-ink-2">
            {live.total.all} stored messages · {live.total.nov} Nov · {live.total.dec} Dec.
            <br />
            {digestCount === 0
              ? 'No digest generated yet.'
              : `${digestCount} digest${digestCount === 1 ? '' : 's'} stored · ${(live.digestsApi?.months ?? []).filter((m) => m.sections > 0).map((m) => `${m.period} ${m.digest_ui_label.toLowerCase()}`).join(', ')}.`}
          </div>
          <button
            type="button"
            onClick={() => navigate('sync')}
            className="mt-2.5 flex w-full items-center justify-between rounded-lg border-t border-primary/15 pt-2 text-xs font-medium text-primary-ink transition-opacity hover:opacity-80"
          >
            View activity <ChevronRight size={13} />
          </button>
        </div>
      </div>

      <div className="border-t border-line px-3 py-3">
        <button type="button" onClick={() => navigate('settings')} className="flex w-full items-center gap-3 rounded-xl px-2 py-1.5 text-left transition-colors hover:bg-card/80">
          <Avatar initials="KI" hue={268} size={32} round />
          <div className="min-w-0 flex-1 leading-tight">
            <div className="text-[13px] font-medium text-ink">Kira</div>
            <div className="mt-0.5 truncate text-[11px] text-ink-3">Workspace owner</div>
          </div>
          <SlidersHorizontal size={15} className="text-ink-3" />
        </button>
      </div>
    </aside>
  );
}
