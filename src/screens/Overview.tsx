import { useMemo, useState } from 'react';
import { api } from '@/lib/api';
import { ArrowRight, ArrowUpRight, BookOpen, CheckCircle2, Clock, Database, Download, MessageCircle, RefreshCw, ShieldAlert } from 'lucide-react';
import { cn } from '@/utils/cn';
import { navigate } from '@/lib/router';
import { useCountUp } from '@/lib/hooks';
import { useStore } from '@/lib/store';
import { useUI } from '@/lib/ui';
import { PageHeader } from '@/components/layout/Topbar';
import { Badge, Button, Card, CardLabel, ChatAvatar, ParticipantAvatar, Popover } from '@/components/ui/primitives';
import { DayBars, Sparkline } from '@/components/shared/Charts';
import { type DigestId, type LogEvent } from '@/data';
import { useLive } from '@/lib/live';
import { fmtDayShort, pct, relDay } from '@/lib/utils';

/** Decorative hero bars (height %) — paired with the subtle "11" November watermark. */
const BARS = [14, 22, 18, 30, 26, 40, 34, 48, 42, 56, 50, 64, 58, 72, 66, 80, 74, 88];

export function Overview() {
  const store = useStore();
  const live = useLive();
  const { total: TOTAL, participants: PARTICIPANTS } = live;
  const perDay = live.perDay;
  const { toast } = useUI();
  const [tab, setTab] = useState<'all' | 'open' | 'sealed'>('all');
  const [logFilter, setLogFilter] = useState<'all' | 'sync' | 'digest'>('all');
  const [membersOpen, setMembersOpen] = useState(false);

  const days = useMemo(() => perDay('all').slice(-14), [perDay]);
  const spark = useMemo(() => perDay('all').slice(-10).map((d) => d.count), [perDay]);
  const coveredPct = pct(TOTAL.nov, TOTAL.all);
  const novPctNum = TOTAL.all ? (TOTAL.nov / TOTAL.all) * 100 : 0;
  const decPctNum = TOTAL.all ? (TOTAL.dec / TOTAL.all) * 100 : 0;
  const novDays = useMemo(() => live.messages.filter((m) => m.month === '2026-11'), [live.messages]);
  const novRange = novDays.length ? `${fmtDayShort(novDays[0].day)} – ${fmtDayShort(novDays[novDays.length - 1].day)}` : '—';
  const lastMsg = live.messages.length ? live.messages[live.messages.length - 1] : null;
  const gapLabel = live.messages.length && live.messages[0].day.endsWith('-04') ? 'coverage gap' : '—';
  const groupCount = live.chats.filter((c) => c.kind === 'group').length;
  const directCount = live.chats.filter((c) => c.kind === 'direct').length;

  // Real state only: a month's digest line reflects the stored window when
  // one exists, and says "not generated" otherwise.
  const monthRow = (period: string) => {
    const groupJid = live.chatJidById.get(live.chats.find((c) => c.kind === 'group')?.id ?? '');
    const rows = live.digestsApi?.months ?? [];
    return rows.find((m) => m.period === period && m.chat_jid === groupJid) ?? rows.find((m) => m.period === period) ?? null;
  };
  const novRow = monthRow('2026-11');
  const decRow = monthRow('2026-12');
  const digestLine = (row: typeof novRow) =>
    row?.window_id
      ? `v${row.sections} sections · ${row.citations} citations · ${row.model ?? 'model not recorded'}`
      : 'Digest not yet generated';

  const digests = [
    {
      id: 'nov' as DigestId,
      title: 'November 2026',
      status: 'sealed' as const,
      version: novRow?.window_id ? `${novRow.sections} sections` : 'not generated',
      msgs: TOTAL.nov,
      citations: novRow?.citations ?? 0,
      when: digestLine(novRow),
      mono: 'NOV',
    },
    {
      id: 'dec' as DigestId,
      title: 'December 2026',
      status: 'open' as const,
      version: decRow?.window_id ? `${decRow.sections} sections` : 'not generated',
      msgs: TOTAL.dec,
      citations: decRow?.citations ?? 0,
      when: digestLine(decRow),
      mono: 'DEC',
    },
  ];
  const list = digests.filter((d) => tab === 'all' || d.status === tab);

  const log = useMemo(() => {
    const filtered = live.log.filter((l) => {
      if (logFilter === 'all') return true;
      if (logFilter === 'digest') return l.kind === 'digest' || l.kind === 'seal';
      return l.kind === 'sync' || l.kind === 'lease' || l.kind === 'media' || l.kind === 'coverage';
    });
    return filtered.slice(0, 6);
  }, [live.log, logFilter]);

  // The export is built server-side from the stored digest, so a card can
  // never export a summary that does not exist.
  const quickExport = async (e: React.MouseEvent, id: DigestId) => {
    e.stopPropagation();
    const row = id === 'nov' ? novRow : decRow;
    if (!row?.window_id) {
      toast('No digest to export', `No summary has been generated for ${row?.period ?? (id === 'nov' ? '2026-11' : '2026-12')}.`);
      return;
    }
    try {
      const name = await api.digestMarkdown(row.window_id, store.saved.exportIncludesBodies);
      toast('Markdown exported', name);
    } catch (err) {
      toast('Export failed', err instanceof Error ? err.message : 'Could not reach the server.');
    }
  };

  const openLogTarget = (l: LogEvent) => {
    if (l.kind === 'seal') navigate('digests', { month: 'nov' });
    else if (l.kind === 'digest') navigate('digests', { month: 'dec' });
    else if (l.kind === 'coverage') navigate('chats', { chat: 'm2mpd', day: l.day });
    else navigate('sync');
  };

  return (
    <div>
      <PageHeader
        file="01 / Ledger summary"
        title="Overview"
        subtitle="A clear view of what's saved, summarized, and still in motion."
        actions={
          <>
            <Button icon={<BookOpen size={14} />} onClick={() => navigate('digests', { month: 'dec' })}>
              December reader
            </Button>
            <Button
              variant="primary"
              icon={<RefreshCw size={14} />}
              disabled={live.syncing}
              onClick={async () => {
                const res = await live.runSync();
                if (res.ok) toast('Sync finished', 'Live archive refreshed from GOWA');
                else if (res.error === 'source_unavailable') toast('Sync paused — source unavailable', res.message);
                else toast('Sync failed', res.message);
              }}
            >
              {live.syncing ? 'Syncing…' : 'Refresh archive'}
            </Button>
          </>
        }
      />

      <div className="grid grid-cols-12 gap-5">
        {/* Hero */}
        <Card className="relative col-span-7 border-primary/20 bg-gradient-to-br from-hero-a to-hero-b shadow-card">
          <div className="pointer-events-none absolute inset-0 overflow-hidden rounded-2xl" aria-hidden>
            <div className="hero-grid absolute inset-0 opacity-70" />
            {/* Editorial "11" watermark + rising ledger bars */}
            <div className="absolute inset-y-0 right-0 w-[45%] select-none px-5">
              <div className="absolute -bottom-5 right-5 font-serif text-[168px] font-semibold leading-none tracking-tighter text-primary-ink opacity-[0.09]">
                11
              </div>
              <div className="relative flex h-full w-full items-end gap-[6px] opacity-[0.2]">
                {BARS.map((h, i) => (
                  <span key={i} className="grow-y w-full rounded-t-[3px] bg-primary-ink" style={{ height: `${h}%`, animationDelay: `${i * 22}ms` }} />
                ))}
              </div>
            </div>
          </div>

          <div className="ledger-pad relative flex h-full flex-col justify-between p-7">
            <div>
              <CardLabel className="flex items-center gap-2 text-primary-ink">
                <span className="h-1.5 w-1.5 rounded-full bg-primary" />
                November window
              </CardLabel>
              <h2 className="mt-4 font-serif text-[42px] font-semibold leading-[1.04] tracking-tight text-ink">
                November,
                <br />
                in full context.
              </h2>
              <p className="mt-4 max-w-[430px] text-[15px] leading-relaxed text-ink-2">
                {TOTAL.nov} stored messages from {TOTAL.participants} senders, {novRange}. Digest generation is not configured.
              </p>
            </div>

            <div className="mt-7 flex flex-wrap items-center gap-5">
              <Button variant="ink" size="lg" iconRight={<ArrowRight size={16} />} onClick={() => navigate('digests', { month: 'nov' })}>
                Open November digest
              </Button>
              <Popover
                open={membersOpen}
                onClose={() => setMembersOpen(false)}
                align="left"
                side="top"
                width={300}
                trigger={
                  <button
                    type="button"
                    onClick={() => setMembersOpen((v) => !v)}
                    className="group flex items-center gap-3 rounded-xl px-1.5 py-1 text-left transition-colors hover:bg-card/45"
                    title="Inspect participants"
                  >
                    <span className="flex -space-x-1.5">
                      {PARTICIPANTS.slice(0, 3).map((p) => (
                        <ParticipantAvatar key={p.id} id={p.id} size={30} className="ring-2 ring-hero-a" />
                      ))}
                      {PARTICIPANTS.length > 3 && <span className="flex h-[30px] items-center rounded-lg border border-primary/25 bg-card/85 px-2 font-mono text-[11px] font-medium text-primary-ink ring-2 ring-hero-a transition-colors group-hover:bg-card">
                        +{PARTICIPANTS.length - 3}
                      </span>}
                    </span>
                    <span className="text-xs leading-tight text-ink-2">
                      <span className="font-medium text-ink group-hover:underline">{TOTAL.participants} participants</span>
                      <br />
                      {TOTAL.nov} messages
                    </span>
                  </button>
                }
              >
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-ink">{TOTAL.participants} senders</span>
                  <span className="mono-label text-[10px]">{TOTAL.all} archive msgs</span>
                </div>
                <div className="mt-2.5 flex flex-wrap gap-1.5">
                  {PARTICIPANTS.map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => {
                        setMembersOpen(false);
                        navigate('chats', { chat: 'm2mpd', sender: p.id });
                      }}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-card-2/80 px-2 py-1 text-xs text-ink-2 transition-colors hover:border-primary/40 hover:bg-primary-soft/60 hover:text-primary-ink"
                    >
                      <ParticipantAvatar id={p.id} size={18} />
                      <span>{p.name}</span>
                      {p.total !== undefined && <span className="font-mono text-[10px] text-ink-3">{p.total}</span>}
                    </button>
                  ))}
                </div>
              </Popover>
            </div>
          </div>
        </Card>

        {/* Archive health */}
        <Card className="ledger-pad col-span-5 flex flex-col p-6">
          <div className="flex items-start justify-between">
            <CardLabel>Archive health</CardLabel>
            <Badge tone="ok" dot pulse>
              All systems normal
            </Badge>
          </div>
          <div className="mt-4 flex items-end justify-between">
            <div className="flex items-baseline gap-1">
              <span className="text-[40px] font-semibold leading-none tabular text-ink">{TOTAL.nov}</span>
              <span className="text-xl tabular text-ink-3">/{TOTAL.all}</span>
            </div>
            <div className="text-right">
              <div className="text-sm font-semibold tabular text-ink">{coveredPct}</div>
              <div className="mono-label">of archive</div>
            </div>
          </div>
          <div className="mt-1 flex items-center justify-between text-[12px] text-ink-2">
            <span>messages stored in November</span>
            <span className="font-mono text-[11px] tabular text-ink-3">+{TOTAL.dec} Dec open</span>
          </div>

          {/* Two-segment 58/72 + 14/72 window coverage bar */}
          <div className="mt-2.5 flex h-2.5 w-full overflow-hidden rounded-full bg-line p-[1px]">
            <button
              type="button"
              onClick={() => navigate('digests', { month: 'nov' })}
              title={`November 2026 · ${TOTAL.nov} messages (${novPctNum.toFixed(1)}%)`}
              className="h-full rounded-l-full bg-primary transition-all hover:brightness-110"
              style={{ width: `${novPctNum}%` }}
              aria-label={`Open November digest (${TOTAL.nov} messages)`}
            />
            <button
              type="button"
              onClick={() => navigate('digests', { month: 'dec' })}
              title={`December 2026 · ${TOTAL.dec} messages · open · ${digestLine(decRow)} (${decPctNum.toFixed(1)}%)`}
              className="relative ml-0.5 h-full rounded-r-full bg-primary-soft-2 transition-all hover:bg-primary/65"
              style={{ width: `${decPctNum}%` }}
              aria-label={`Open December digest (${TOTAL.dec} messages)`}
            >
              <span className="stripes absolute inset-0 opacity-70" />
            </button>
          </div>

          <div className="mt-5 flex items-center justify-between">
            <CardLabel>Message activity · last 14 stored days</CardLabel>
            <span className="mono-label">
              {fmtDayShort(days[0]?.day ?? '')} — {fmtDayShort(days[days.length - 1]?.day ?? '')}
            </span>
          </div>
          <DayBars data={days} className="mt-1" onSelectDay={(day) => navigate('chats', { chat: 'm2mpd', day })} />
          <div className="mt-auto flex items-center justify-between border-t border-line pt-4 text-[13px]">
            <span className="inline-flex items-center gap-1.5 text-ink-2">
              <Clock size={14} className="text-ink-3" /> Sync <span className="font-medium text-ink">{live.lastSync}</span>
            </span>
            <button type="button" onClick={() => navigate('sync')} className="inline-flex items-center gap-1 font-medium text-primary-ink hover:underline">
              Details <ArrowUpRight size={13} />
            </button>
          </div>
        </Card>
      </div>

      {/* Stat cards */}
      <div className="mt-5 grid grid-cols-4 gap-5">
        <StatCard icon={<MessageCircle size={16} />} label="Chats tracked" value={live.chats.length} sub={`${groupCount} group · ${directCount} direct · directs hold 0 messages`} onClick={() => navigate('chats')}>
          <div className="flex items-center gap-1">
            {live.chats.slice(0, 3).map((c) => (
              <ChatAvatar key={c.id} id={c.id} size={24} />
            ))}
            <span className="flex h-6 items-center rounded-md border border-line bg-card-2 px-1.5 font-mono text-[10px] text-ink-3">+2</span>
          </div>
        </StatCard>
        <StatCard icon={<Database size={16} />} label="Messages stored" value={TOTAL.all} sub={`${TOTAL.text} text · ${TOTAL.media} media`} onClick={() => navigate('chats')}>
          <div className="flex items-center justify-between">
            <span className="inline-flex items-center gap-1 text-xs font-medium text-primary-ink">
              <ArrowUpRight size={12} /> Last stored · {lastMsg ? `${fmtDayShort(lastMsg.day)} ${lastMsg.time}` : '—'}
            </span>
            <Sparkline values={spark} />
          </div>
        </StatCard>
        <StatCard icon={<BookOpen size={16} />} label="Digest windows" value={live.digestsApi?.months.length ?? 2} sub="Nov · Dec — digest not yet generated" onClick={() => navigate('digests', { view: 'list' })}>
          <div className="flex gap-1.5">
            <Badge tone="muted">Not yet generated</Badge>
            <Badge tone="outline">Topic index only</Badge>
          </div>
        </StatCard>
        <StatCard icon={<ShieldAlert size={16} />} label="Coverage gap" value={1} sub={`${gapLabel} · unrecoverable`} onClick={() => navigate('digests', { month: 'nov', sec: '07' })}>
          <div className="inline-flex items-center gap-1.5 text-xs text-ink-2">
            <CheckCircle2 size={13} className="text-ok" /> Documented, never inferred
          </div>
        </StatCard>
      </div>

      <div className="mt-5 grid grid-cols-12 gap-5">
        {/* Recent digests */}
        <Card className="ledger-pad col-span-7 flex flex-col p-6">
          <div className="flex items-start justify-between">
            <div>
              <div className="text-base font-semibold text-ink">Recent digests</div>
              <div className="text-[13px] text-ink-3">Monthly digests and exports from stored history — no digest generated yet.</div>
            </div>
            <button type="button" onClick={() => navigate('digests', { view: 'list' })} className="inline-flex items-center gap-1 text-[13px] font-medium text-primary-ink hover:underline">
              View all digests <ArrowUpRight size={13} />
            </button>
          </div>

          <div className="mt-4 flex items-center gap-5 border-b border-line">
            {(
              [
                ['all', 'All', 2],
                ['open', 'Open', 1],
                ['sealed', 'Sealed', 1],
              ] as const
            ).map(([id, label, count]) => {
              const on = tab === id;
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => setTab(id)}
                  className={cn(
                    'relative -mb-px inline-flex items-center gap-1.5 border-b-2 pb-2.5 text-[13px] font-medium transition-colors',
                    on ? 'border-primary text-ink' : 'border-transparent text-ink-3 hover:text-ink-2',
                  )}
                >
                  <span>{label}</span>
                  <span className={cn('font-mono text-[11px] tabular', on ? 'text-primary-ink' : 'text-ink-3')}>{count}</span>
                </button>
              );
            })}
          </div>

          <ul className="divide-y divide-line">
            {list.map((d) => (
              <li key={d.id}>
                <div
                  role="button"
                  tabIndex={0}
                  onClick={() => navigate('digests', { month: d.id })}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      navigate('digests', { month: d.id });
                    }
                  }}
                  className="group flex w-full cursor-pointer items-center gap-4 rounded-xl px-2 py-3.5 text-left transition-colors hover:bg-card-2/60"
                >
                  <span className={cn('flex h-11 w-11 shrink-0 items-center justify-center rounded-xl font-mono text-[11px] font-semibold', d.status === 'sealed' ? 'bg-primary-soft text-primary-ink' : 'border border-line bg-card-2 text-ink-2')}>
                    {d.mono}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex flex-wrap items-center gap-2">
                      <span className="text-[15px] font-medium text-ink">{d.title}</span>
                      <Badge tone={d.status === 'sealed' ? 'soft' : 'ok'} dot pulse={d.status === 'open'}>
                        {d.status}
                      </Badge>
                      <span className="font-mono text-[11px] text-ink-3">{d.version}</span>
                      <span className="font-mono text-[11px] text-ink-3">· {d.citations} exhibits</span>
                    </span>
                    <span className="mt-0.5 block truncate text-[13px] text-ink-3">
                      {d.msgs} messages · {d.when}
                    </span>
                  </span>
                  <button
                    type="button"
                    onClick={(e) => quickExport(e, d.id)}
                    title={`Export ${d.title} Markdown`}
                    className="rounded-lg border border-transparent p-2 text-ink-3 opacity-0 transition-all hover:border-line hover:bg-card hover:text-ink group-hover:opacity-100"
                  >
                    <Download size={14} />
                  </button>
                  <ArrowRight size={16} className="shrink-0 text-ink-3 transition-transform group-hover:translate-x-0.5 group-hover:text-primary" />
                </div>
              </li>
            ))}
          </ul>
        </Card>

        {/* Logbook */}
        <Card className="ledger-pad col-span-5 flex flex-col p-6">
          <div className="flex items-start justify-between gap-2">
            <div>
              <div className="text-base font-semibold text-ink">Logbook</div>
              <div className="mono-label mt-0.5">ops_log · latest events</div>
            </div>
            <div className="flex items-center gap-1">
              {(
                [
                  ['all', 'All'],
                  ['sync', 'Sync'],
                  ['digest', 'Digest'],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => setLogFilter(id)}
                  className={cn(
                    'rounded-md px-2 py-1 font-mono text-[10px] uppercase tracking-[0.08em] transition-colors',
                    logFilter === id ? 'bg-primary-soft font-medium text-primary-ink' : 'text-ink-3 hover:bg-card-2 hover:text-ink-2',
                  )}
                >
                  {label}
                </button>
              ))}
              <button type="button" onClick={() => navigate('sync')} aria-label="View activity" className="ml-0.5 rounded-lg p-1.5 text-ink-3 transition-colors hover:bg-card-2 hover:text-ink">
                <ArrowUpRight size={15} />
              </button>
            </div>
          </div>
          <ul className="mt-3 space-y-1">
            {log.map((l) => (
              <li key={l.id}>
                <button
                  type="button"
                  onClick={() => openLogTarget(l)}
                  className="group flex w-full items-start gap-3 rounded-xl px-2.5 py-2 text-left transition-colors hover:bg-card-2/75"
                >
                  <span className={cn('mt-1.5 h-2 w-2 shrink-0 rounded-full', l.tone === 'ok' ? 'bg-ok' : l.tone === 'warn' ? 'bg-warn' : 'bg-ink-3')} />
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-1.5 text-[13px] font-medium leading-snug text-ink group-hover:text-primary-ink">
                      <span className="truncate">{l.title}</span>
                      <ArrowUpRight size={12} className="shrink-0 text-primary opacity-0 transition-opacity group-hover:opacity-100" />
                    </span>
                    <span className="block truncate text-xs leading-snug text-ink-3">{l.detail}</span>
                  </span>
                  <span className="shrink-0 text-right font-mono text-[10px] tabular leading-tight text-ink-3">
                    {relDay(l.day)}
                    <br />
                    {l.time}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </Card>
      </div>
    </div>
  );
}

function StatCard({ icon, label, value, sub, children, onClick }: { icon: React.ReactNode; label: string; value: number; sub: string; children?: React.ReactNode; onClick: () => void }) {
  const shown = useCountUp(value);
  return (
    <button
      type="button"
      onClick={onClick}
      className="ledger-pad group rounded-2xl border border-line bg-card p-5 text-left shadow-card transition-all duration-200 hover:-translate-y-0.5 hover:border-line-strong hover:shadow-pop"
    >
      <div className="flex items-center justify-between">
        <span className="text-[13px] font-medium text-ink-2">{label}</span>
        <span className="text-ink-3 transition-colors group-hover:text-primary">{icon}</span>
      </div>
      <div className="mt-3 text-[32px] font-semibold leading-none tabular text-ink">{shown}</div>
      <div className="mt-1.5 text-xs text-ink-3">{sub}</div>
      <div className="mt-3 min-h-[28px]">{children}</div>
    </button>
  );
}
