import { useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  Bell,
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  CircleHelp,
  Database,
  GitFork,
  LayoutGrid,
  Lock,
  LogOut,
  MessageCircle,
  Monitor,
  Moon,
  Palette,
  RefreshCw,
  Search,
  ShieldAlert,
  SlidersHorizontal,
  Sparkles,
  Sun,
  Zap,
} from 'lucide-react';
import { cn } from '@/utils/cn';
import { navigate, type Page } from '@/lib/router';
import { useStore } from '@/lib/store';
import { useUI } from '@/lib/ui';
import { useLive } from '@/lib/live';
import { useTheme, type Accent } from '@/lib/theme';
import { relDay } from '@/lib/utils';
import { Badge, Button, Highlight, Kbd, Popover } from '@/components/ui/primitives';
import { Dialog } from '@/components/ui/overlay';
import { kindLabel } from '@/data/messages';

export const PAGE_TITLES: Record<Page, string> = {
  overview: 'Overview',
  chats: 'Chats',
  digests: 'Digests',
  search: 'Search',
  sync: 'Sync & jobs',
  data: 'Data model',
  settings: 'Settings & policy',
};

export const PAGE_ICONS: Record<Page, typeof LayoutGrid> = {
  overview: LayoutGrid,
  chats: MessageCircle,
  digests: BookOpen,
  search: Search,
  sync: GitFork,
  data: Database,
  settings: SlidersHorizontal,
};

/* ---------------- Theme panel (shared by topbar popover + settings) ---------------- */
export const ACCENTS: { id: Accent; label: string; swatch: string }[] = [
  { id: 'lime', label: 'Lime', swatch: '#6da52a' },
  { id: 'ocean', label: 'Ocean', swatch: '#2f93bd' },
  { id: 'violet', label: 'Violet', swatch: '#7f68d9' },
];

export function ThemePanel({ className }: { className?: string }) {
  const { mode, setMode, accent, setAccent, resolved } = useTheme();
  return (
    <div className={cn('w-[272px] space-y-4', className)}>
      <div>
        <div className="mono-label mb-2">Theme</div>
        <div className="grid grid-cols-3 gap-1 rounded-xl border border-line bg-card p-1">
          {(
            [
              ['light', 'Light', Sun],
              ['dark', 'Dark', Moon],
              ['system', 'System', Monitor],
            ] as const
          ).map(([id, label, Icon]) => (
            <button
              key={id}
              type="button"
              onClick={() => setMode(id)}
              className={cn(
                'flex h-9 items-center justify-center gap-1.5 rounded-lg text-[13px] font-medium transition-all',
                mode === id ? 'bg-primary text-primary-fg shadow-sm' : 'text-ink-2 hover:bg-card-2 hover:text-ink',
              )}
            >
              <Icon size={14} />
              {label}
            </button>
          ))}
        </div>
      </div>
      <div>
        <div className="mono-label mb-2">Accent</div>
        <div className="grid grid-cols-3 gap-2">
          {ACCENTS.map((a) => {
            const on = accent === a.id;
            return (
              <button
                key={a.id}
                type="button"
                onClick={() => setAccent(a.id)}
                className={cn(
                  'flex h-9 items-center justify-center gap-2 rounded-xl border text-[13px] font-medium transition-all',
                  on ? 'border-primary bg-primary-soft text-primary-ink ring-1 ring-primary/35' : 'border-line bg-card text-ink-2 hover:border-line-strong',
                )}
              >
                <span className="flex h-4 w-4 items-center justify-center rounded-full text-white" style={{ background: a.swatch }}>
                  {on && <Check size={10} strokeWidth={3} />}
                </span>
                {a.label}
              </button>
            );
          })}
        </div>
      </div>
      <p className="text-xs leading-relaxed text-ink-3">
        Applies instantly. “System” follows your OS setting (currently <span className="font-medium text-ink-2">{resolved}</span>).
      </p>
    </div>
  );
}

/* ---------------- Topbar ---------------- */
export function Topbar({ page }: { page: Page }) {
  const { setPalette, setNotes, toast } = useUI();
  const live = useLive();
  const [gowa, setGowa] = useState(false);
  const [bell, setBell] = useState(false);
  const [theme, setTheme] = useState(false);
  const [help, setHelp] = useState(false);
  const { resolved } = useTheme();
  const dark = resolved === 'dark';
  const latest = live.log.slice(0, 5);
  const pulling = live.syncing;
  const gowaState = live.health?.gowa;

  return (
    <header className="relative z-40 flex h-16 shrink-0 items-center gap-2.5 border-b border-line bg-bg/90 px-6 backdrop-blur">
      <nav className="flex items-center gap-2 text-sm" aria-label="Breadcrumb">
        <button type="button" onClick={() => navigate('overview')} className="text-ink-3 transition-colors hover:text-ink">
          Workspace
        </button>
        <ChevronRight size={14} className="text-ink-3" />
        <span className="font-medium text-ink">{PAGE_TITLES[page]}</span>
      </nav>
      <div className="flex-1" />

      <button
        type="button"
        onClick={() => setPalette(true)}
        className="flex h-9 w-[236px] items-center gap-2 rounded-full border border-line bg-card px-3.5 text-[13px] text-ink-3 shadow-xs transition-all hover:border-line-strong hover:text-ink-2"
      >
        <Search size={14} />
        <span className="flex-1 text-left">Search archive...</span>
        <Kbd>⌘K</Kbd>
      </button>

      <Popover
        open={gowa}
        onClose={() => setGowa(false)}
        width={304}
        trigger={
          <button
            type="button"
            onClick={() => setGowa((v) => !v)}
            className="flex h-9 items-center gap-2 rounded-full border border-line bg-card px-3.5 text-[13px] font-medium text-ink shadow-xs transition-colors hover:border-line-strong"
          >
            <span className={cn('h-2 w-2 rounded-full', gowaState?.connected === true ? 'bg-ok' : gowaState?.connected === false ? 'bg-warn' : 'bg-ink-3')} />
            {gowaState?.connected === true ? 'GOWA connected' : gowaState?.connected === false ? 'GOWA logged out' : 'GOWA not connected'}
            <ChevronDown size={13} className="text-ink-3" />
          </button>
        }
      >
        <div className="flex items-center justify-between">
          <div className="text-sm font-semibold text-ink">GOWA gateway</div>
          <Badge tone={gowaState?.connected === true ? 'ok' : gowaState?.connected === false ? 'warn' : 'muted'}>
            {gowaState?.connected === true ? 'Connected' : gowaState?.connected === false ? 'Logged out' : 'Not connected'}
          </Badge>
        </div>
        <div className="mt-1 text-xs text-ink-3">
          {gowaState
            ? `Live status from /api/health · ${gowaState.connected === true ? 'session connected, read-only' : gowaState.connected === false ? 'gateway answers but the WhatsApp session is logged out — sync paused' : 'gateway unreachable — sync paused'}`
            : 'Read-only design · status unknown'}
        </div>
        <div className="mt-3 text-[11px] font-medium uppercase tracking-wide text-ink-3">Read-only scope in the design</div>
        <ul className="mt-1.5 space-y-1.5">
          {['Status', 'Chat list', 'Messages', 'Group info', 'Participants', 'Media download'].map((c) => (
            <li key={c} className="flex items-center gap-2 text-[13px] text-ink-2">
              <span className="flex h-4 w-4 items-center justify-center rounded-full bg-card-2 text-ink-3">
                <Check size={10} />
              </span>
              {c}
            </li>
          ))}
        </ul>
        <div className="mt-3 flex items-center gap-2 rounded-lg bg-card-2 px-3 py-2 text-xs text-ink-2">
          <Lock size={12} className="text-ink-3" /> No write operations exposed
        </div>
        <button type="button" onClick={() => { setGowa(false); navigate('settings', { tab: 'connection' }); }} className="mt-3 text-xs font-medium text-primary-ink hover:underline">
          Connection settings ›
        </button>
      </Popover>

      <Popover
        open={bell}
        onClose={() => setBell(false)}
        width={344}
        trigger={
          <button type="button" aria-label="Notifications" onClick={() => setBell((v) => !v)} className="relative flex h-9 w-9 items-center justify-center rounded-lg text-ink-2 transition-colors hover:bg-card-2 hover:text-ink">
            <Bell size={17} />
            {latest.some((l) => l.day === '2026-12-04' && l.tone === 'ok') && <span className="absolute right-2 top-2 h-1.5 w-1.5 rounded-full bg-primary" />}
          </button>
        }
      >
        <div className="flex items-center justify-between">
          <div className="text-sm font-semibold text-ink">Activity</div>
          <span className="mono-label">ops_log · latest</span>
        </div>
        <ul className="mt-3 space-y-2.5">
          {latest.map((l) => (
            <li key={l.id}>
              <button
                type="button"
                onClick={() => {
                  setBell(false);
                  navigate(l.kind === 'digest' || l.kind === 'seal' ? 'digests' : l.kind === 'coverage' ? 'chats' : 'sync');
                }}
                className="flex w-full gap-2.5 rounded-lg p-1 text-left transition-colors hover:bg-card-2"
              >
                <span className={cn('mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full', l.tone === 'ok' ? 'bg-ok' : l.tone === 'warn' ? 'bg-warn' : 'bg-ink-3')} />
                <span className="min-w-0 flex-1">
                  <span className="block text-[13px] font-medium leading-snug text-ink">{l.title}</span>
                  <span className="block text-xs leading-snug text-ink-3">{l.detail}</span>
                </span>
                <span className="shrink-0 text-right font-mono text-[10px] tabular text-ink-3">
                  {l.time}
                  <br />
                  {relDay(l.day)}
                </span>
              </button>
            </li>
          ))}
        </ul>
        <button type="button" onClick={() => { setBell(false); navigate('sync'); }} className="mt-3 flex w-full items-center justify-between border-t border-line pt-3 text-xs font-medium text-primary-ink hover:underline">
          View all activity <ChevronRight size={13} />
        </button>
      </Popover>

      <Popover
        open={theme}
        onClose={() => setTheme(false)}
        width={304}
        className="bg-card-2/95 backdrop-blur"
        trigger={
          <button type="button" aria-label="Theme" onClick={() => setTheme((v) => !v)} className="flex h-9 w-9 items-center justify-center rounded-lg text-ink-2 transition-colors hover:bg-card-2 hover:text-ink">
            {dark ? <Moon size={17} /> : <Sun size={17} />}
          </button>
        }
      >
        <ThemePanel />
      </Popover>

      <Popover
        open={help}
        onClose={() => setHelp(false)}
        width={324}
        trigger={
          <button type="button" aria-label="Help" onClick={() => setHelp((v) => !v)} className="flex h-9 w-9 items-center justify-center rounded-lg text-ink-2 transition-colors hover:bg-card-2 hover:text-ink">
            <CircleHelp size={17} />
          </button>
        }
      >
        <div className="text-sm font-semibold text-ink">Read-only ledger</div>
        <ul className="mt-2 space-y-1.5 text-[13px] text-ink-2">
          <li className="flex gap-2"><Lock size={13} className="mt-0.5 shrink-0 text-ink-3" /> No sending, pairing, or group changes</li>
          <li className="flex gap-2"><Database size={13} className="mt-0.5 shrink-0 text-ink-3" /> Messages are stored exactly as received</li>
          <li className="flex gap-2"><Palette size={13} className="mt-0.5 shrink-0 text-ink-3" /> Every digest claim cites an exhibit</li>
        </ul>
        <div className="mono-label mt-4 mb-1.5">Shortcuts</div>
        <div className="space-y-1 text-xs text-ink-2">
          <div className="flex items-center justify-between"><span>Search workspace</span><Kbd>⌘K</Kbd></div>
          <div className="flex items-center justify-between"><span>Jump to File 01–07</span><span className="inline-flex gap-1"><Kbd>1</Kbd>–<Kbd>7</Kbd></span></div>
          <div className="flex items-center justify-between"><span>Ledger reference</span><Kbd>?</Kbd></div>
        </div>
        <button
          type="button"
          onClick={() => {
            setHelp(false);
            setNotes(true);
          }}
          className="mt-3 flex w-full items-center justify-between border-t border-line pt-3 text-xs font-medium text-primary-ink hover:underline"
        >
          <span className="inline-flex items-center gap-1.5"><Sparkles size={12} /> Design & data notes</span>
          <ChevronRight size={13} />
        </button>
      </Popover>

      <span className="mx-0.5 h-5 w-px bg-line" aria-hidden />

      <Button
        variant="primary"
        icon={<RefreshCw size={14} className={pulling ? 'spin' : undefined} />}
        disabled={pulling}
        onClick={async () => {
          const res = await live.runSync();
          if (res.ok) toast('Sync finished', 'Live archive refreshed from GOWA');
          else if (res.error === 'source_unavailable') toast('Sync paused — source unavailable', res.message);
          else toast('Sync failed', res.message);
        }}
      >
        {pulling ? 'Pulling…' : 'Pull latest'}
      </Button>
      <button
        type="button"
        aria-label="Sign out"
        title="Sign out"
        onClick={() => void live.logout()}
        className="flex h-9 w-9 items-center justify-center rounded-lg text-ink-2 transition-colors hover:bg-card-2 hover:text-ink"
      >
        <LogOut size={17} />
      </button>
    </header>
  );
}

/* ---------------- Page header ---------------- */
export function PageHeader({ file, title, subtitle, actions, compact }: { file: string; title: string; subtitle?: string; actions?: ReactNode; compact?: boolean }) {
  return (
    <div className={cn('flex items-end justify-between gap-6', compact ? 'mb-4' : 'mb-6')}>
      <div className="min-w-0">
        <div className="mono-label flex items-center gap-3">
          <span className="h-px w-5 bg-ink-3" />
          File {file}
        </div>
        <h1 className={cn('font-semibold tracking-tight text-ink', compact ? 'mt-1 text-2xl' : 'mt-1.5 text-[32px] leading-tight')}>{title}</h1>
        {subtitle && <p className="mt-1 text-[15px] text-ink-2">{subtitle}</p>}
      </div>
      {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
    </div>
  );
}

/* ---------------- Command palette ---------------- */
type Cmd = { id: string; group: string; label: string; hint?: string; kbd?: string; icon: ReactNode; run: () => void };

export function CommandPalette() {
  const { paletteOpen, setPalette, openExhibit, setNotes, toast } = useUI();
  const store = useStore();
  const live = useLive();
  const { mode, setMode, accent, setAccent } = useTheme();
  const [q, setQ] = useState('');
  const [idx, setIdx] = useState(0);

  useEffect(() => {
    if (!paletteOpen) {
      setQ('');
      setIdx(0);
    }
  }, [paletteOpen]);

  const items = useMemo<Cmd[]>(() => {
    const pageKeys = Object.keys(PAGE_TITLES) as Page[];
    const pages: Cmd[] = pageKeys.map((p, i) => ({
      id: 'p-' + p,
      group: 'Pages',
      label: PAGE_TITLES[p],
      hint:
        p === 'overview'
          ? 'File 01 · Ledger summary'
          : p === 'chats'
            ? `File 02 · ${live.total.all} stored messages`
            : p === 'digests'
              ? 'File 03 · Nov sealed · Dec open'
              : p === 'search'
                ? 'File 04 · Archive FTS5 query'
                : p === 'sync'
                  ? 'File 05 · Live jobs & sync'
                  : p === 'data'
                    ? 'File 06 · 20 SQLite tables'
                    : 'File 07 · Policy & connection',
      kbd: String(i + 1),
      icon: (() => {
        const I = PAGE_ICONS[p];
        return <I size={16} />;
      })(),
      run: () => navigate(p),
    }));

    const actions: Cmd[] = [
      {
        id: 'act-nov',
        group: 'Quick actions',
        label: 'Open November 2026 sealed digest',
        hint: `${live.total.nov} messages · digest not generated`,
        icon: <BookOpen size={16} />,
        run: () => navigate('digests', { month: 'nov' }),
      },
      {
        id: 'act-dec',
        group: 'Quick actions',
        label: 'Open December 2026 live digest',
        hint: `${store.digest.dec.version} · ${live.total.dec} messages on file`,
        icon: <BookOpen size={16} />,
        run: () => navigate('digests', { month: 'dec' }),
      },
      {
        id: 'act-pull',
        group: 'Quick actions',
        label: 'Pull latest incremental sync',
        hint: 'GOWA read-only · on-demand sync',
        icon: <Zap size={16} />,
        run: async () => {
          const res = await live.runSync();
          if (res.ok) toast('Sync finished', 'Live archive refreshed from GOWA');
          else if (res.error === 'source_unavailable') toast('Sync paused — source unavailable', res.message);
          else toast('Sync failed', res.message);
        },
      },
      {
        id: 'act-rebuild',
        group: 'Quick actions',
        label: 'Rebuild December open digest',
        hint: 'Not configured — no model connected',
        icon: <RefreshCw size={16} />,
        run: () => {
          toast('Digest generation not configured', 'No model is connected on the server, so no digest was generated');
        },
      },
      {
        id: 'act-gap',
        group: 'Quick actions',
        label: 'Inspect coverage gap in Chats',
        hint: 'Documented, never inferred',
        icon: <ShieldAlert size={16} />,
        run: () => navigate('chats', { chat: 'm2mpd', gap: 'nov' }),
      },
      {
        id: 'act-notes',
        group: 'Quick actions',
        label: 'Open design & data reconciliation notes',
        hint: 'Shortcuts & §4 UI/UX checklist',
        kbd: '?',
        icon: <Sparkles size={16} />,
        run: () => setNotes(true),
      },
    ];

    // Only stored digest sections are listed: an ungenerated month has no
    // sections to jump to, so it contributes nothing here.
    const sections: Cmd[] = (live.digestsApi?.months ?? [])
      .filter((m) => m.window_id !== null && m.sections > 0)
      .flatMap((m) =>
        (m.headings ?? []).map((heading, i) => ({
          id: `sec-${m.chat_jid}-${m.period}-${i + 1}`,
          group: 'Digest sections',
          label: `${m.period} · ${String(i + 1).padStart(2, '0')} ${heading}`,
          hint: `${m.digest_ui_label} · ${m.chat_name ?? 'chat'}`,
          icon: <BookOpen size={16} />,
          run: () => navigate('digests', { month: m.period === '2026-11' ? 'nov' : 'dec', sec: String(i + 1).padStart(2, '0') }),
        })),
      );

    const theme: Cmd[] = [
      ...(['light', 'dark', 'system'] as const).map((m) => ({
        id: 't-' + m,
        group: 'Theme',
        label: `Theme: ${m[0].toUpperCase() + m.slice(1)}`,
        hint: mode === m ? 'active' : undefined,
        icon: <Sun size={16} />,
        run: () => setMode(m),
      })),
      ...ACCENTS.map((a) => ({
        id: 'a-' + a.id,
        group: 'Theme',
        label: `Accent: ${a.label}`,
        hint: accent === a.id ? 'active' : undefined,
        icon: <Palette size={16} />,
        run: () => setAccent(a.id),
      })),
    ];

    const needle = q.trim().toLowerCase();
    const msgs: Cmd[] = live.messages.map((m) => ({
      id: 'm-' + m.gid,
      group: 'Stored messages',
      label: m.body ?? m.filename ?? m.gid,
      hint: `${m.senderName} · ${relDay(m.day)} ${m.time} · ${kindLabel(m)} · ${m.gid}`,
      icon: <MessageCircle size={16} />,
      run: () => openExhibit(m.gid, { variant: 'dialog' }),
    }));

    if (!needle) return [...pages, ...actions.slice(0, 4), ...theme];
    const all = [...pages, ...actions, ...sections, ...msgs, ...theme];
    return all.filter((c) => (c.label + ' ' + (c.hint ?? '') + ' ' + c.group).toLowerCase().includes(needle));
  }, [q, mode, accent, store, openExhibit, setMode, setAccent, setNotes, toast]);

  useEffect(() => setIdx(0), [q]);
  const active = Math.min(idx, Math.max(0, items.length - 1));

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setIdx(Math.min(items.length - 1, active + 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setIdx(Math.max(0, active - 1));
    } else if (e.key === 'Enter' && items[active]) {
      items[active].run();
      setPalette(false);
    }
  };

  let lastGroup = '';
  return (
    <Dialog open={paletteOpen} onClose={() => setPalette(false)} width={640} title="Search workspace" subtitle="Jump to a page, run a read-only sync, switch theme, or open a stored message.">
      <div className="-mt-1">
        <div className="flex h-12 items-center gap-3 rounded-xl border border-primary/50 bg-primary-soft/40 px-4 ring-2 ring-primary/15">
          <Search size={16} className="text-ink-3" />
          <input
            autoFocus
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={onKey}
            placeholder="Type a page, section, message text, sender, or theme…"
            className="flex-1 bg-transparent text-sm text-ink outline-none placeholder:text-ink-3"
          />
          <Kbd>ESC</Kbd>
        </div>
        <div className="mt-3 max-h-[50vh] overflow-y-auto pr-1">
          {items.length === 0 && <div className="px-2 py-8 text-center text-sm text-ink-3">No matches for “{q}”.</div>}
          {items.map((c, i) => {
            const showGroup = c.group !== lastGroup;
            lastGroup = c.group;
            return (
              <div key={c.id}>
                {showGroup && <div className="mono-label mb-1 mt-3 first:mt-1">{c.group}</div>}
                <button
                  type="button"
                  onMouseEnter={() => setIdx(i)}
                  onClick={() => {
                    c.run();
                    setPalette(false);
                  }}
                  className={cn(
                    'flex w-full items-center gap-3 rounded-xl px-3 py-2 text-left transition-colors',
                    i === active ? 'bg-primary-soft text-primary-ink' : 'text-ink-2 hover:bg-card-2',
                  )}
                >
                  <span className={cn('flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border', i === active ? 'border-primary/30 bg-card text-primary' : 'border-line bg-card-2 text-ink-3')}>
                    {c.icon}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium text-ink">
                      <Highlight text={c.label} query={q} />
                    </span>
                    {c.hint && (
                      <span className="block truncate text-xs text-ink-3">
                        <Highlight text={c.hint} query={q} />
                      </span>
                    )}
                  </span>
                  {c.kbd && <Kbd>{c.kbd}</Kbd>}
                  <ChevronRight size={14} className={cn('shrink-0 transition-opacity', i === active ? 'text-primary opacity-100' : 'opacity-35')} />
                </button>
              </div>
            );
          })}
        </div>
        <div className="mt-3 flex items-center justify-between border-t border-line pt-3 text-[11px] text-ink-3">
          <span className="inline-flex items-center gap-2">
            <span className="inline-flex items-center gap-1"><Kbd>↑</Kbd><Kbd>↓</Kbd> navigate</span>
            <span>·</span>
            <span className="inline-flex items-center gap-1"><Kbd>↵</Kbd> open</span>
          </span>
          <span className="mono-label">{items.length} commands</span>
        </div>
      </div>
    </Dialog>
  );
}
