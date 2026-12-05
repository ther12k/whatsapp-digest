import { useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as RKeyboardEvent } from 'react';
import {
  ArrowRight,
  Calendar,
  CheckCheck,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Download,
  FileText,
  Film,
  Image,
  Loader2,
  Lock,
  Mic,
  Search,
  ShieldCheck,
  Star,
  Users,
  X,
} from 'lucide-react';
import { cn } from '@/utils/cn';
import { navigate } from '@/lib/router';
import { useUI } from '@/lib/ui';
import { useClickOutside } from '@/lib/hooks';
import { PageHeader } from '@/components/layout/Topbar';
import { Badge, Button, Card, CardLabel, ChatAvatar, EmptyState, Highlight, Input, ParticipantAvatar, Popover, Segmented, Select } from '@/components/ui/primitives';
import { TimelineScrubber } from '@/components/shared/Charts';
import { CITED, fmtBytes, kindLabel, type Message } from '@/data';
import { MediaFileCard, MediaLightbox, canOpenMedia, isVoiceNote, mediaStateLabel } from '@/components/shared/MediaFile';
import { mediaFileUrl } from '@/lib/api';
import { useLive } from '@/lib/live';
import { TODAY, fmtDay, fmtDayShort, relDay } from '@/lib/utils';

type Tab = 'all' | 'media' | 'cited' | 'starred';
type MonthF = 'all' | '2026-11' | '2026-12';

export function Chats({ params }: { params: Record<string, string> }) {
  const { openExhibit } = useUI();
  const live = useLive();
  const { chats: CHATS, chatMap: CHAT_MAP, messagesByChat, messageIndex: MESSAGE_INDEX, participantMap: PARTICIPANT_MAP, participants: PARTICIPANTS, total: TOTAL } = live;
  const perDay = live.perDay;
  const MESSAGES = live.messages;
  const TEXT_COUNT = TOTAL.text;
  // Coverage gap, derived from live data: no stored message exists before
  const firstDay = MESSAGES.length ? MESSAGES[0].day : '';
  const lastDay = MESSAGES.length ? MESSAGES[MESSAGES.length - 1].day : '';
  const gapLabel = firstDay ? `before ${fmtDayShort(firstDay)}` : '—';
  const [chatId, setChatId] = useState<string>(params.chat && CHAT_MAP.has(params.chat) ? params.chat : 'm2mpd');
  const chat = CHAT_MAP.get(chatId) ?? CHATS[0];
  const [tab, setTab] = useState<Tab>('all');
  const [sender, setSender] = useState(params.sender && PARTICIPANT_MAP.has(params.sender) ? params.sender : 'all');
  const [month, setMonth] = useState<MonthF>(params.month === '2026-11' ? '2026-11' : params.month === '2026-12' ? '2026-12' : 'all');
  const [q, setQ] = useState('');
  const stars = live.starred;
  const [highlight, setHighlight] = useState<string | null>(null);
  const [flashDay, setFlashDay] = useState<string | null>(null);
  const [jumpOpen, setJumpOpen] = useState(false);
  const [rosterOpen, setRosterOpen] = useState(false);
  // Lightbox holds the message id, not the row: a fetch started inside it
  // must update what it shows, and rows are replaced on every refresh.
  const [lightbox, setLightbox] = useState<string | null>(null);
  const jumpRef = useRef<HTMLDivElement>(null);
  useClickOutside(jumpRef, () => setJumpOpen(false), jumpOpen);

  const chatMsgs = useMemo(() => messagesByChat[chatId] ?? [], [messagesByChat, chatId]);
  const allDayCountsMap = useMemo(() => Object.fromEntries(perDay('all').map((d) => [d.day, d.count])), []);

  const reset = () => {
    setTab('all');
    setSender('all');
    setMonth('all');
    setQ('');
  };

  // Sync month / sender / msg / day / gap deep links from URL params.
  useEffect(() => {
    if (params.chat && CHAT_MAP.has(params.chat)) setChatId(params.chat);
    if (params.month === '2026-11' || params.month === '2026-12') setMonth(params.month);
    if (params.sender && PARTICIPANT_MAP.has(params.sender)) setSender(params.sender);

    if (params.msg) {
      const m = MESSAGE_INDEX.get(params.msg);
      if (!m) return;
      setChatId(m.chatId);
      setTab('all');
      setSender('all');
      setMonth('all');
      setQ('');
      setHighlight(m.gid);
      const t1 = window.setTimeout(() => {
        document.getElementById('m-' + m.gid)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }, 120);
      const t2 = window.setTimeout(() => setHighlight(null), 3000);
      return () => {
        window.clearTimeout(t1);
        window.clearTimeout(t2);
      };
    }

    if (params.day) {
      setTab('all');
      setSender('all');
      setMonth('all');
      setQ('');
      setFlashDay(params.day);
      const t1 = window.setTimeout(() => {
        document.getElementById('day-' + params.day)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }, 120);
      const t2 = window.setTimeout(() => setFlashDay(null), 2400);
      return () => {
        window.clearTimeout(t1);
        window.clearTimeout(t2);
      };
    }

    if (params.gap === 'nov') {
      setTab('all');
      setSender('all');
      setMonth('all');
      setQ('');
      setFlashDay('gap-2026-11');
      const t1 = window.setTimeout(() => {
        document.getElementById('gap-2026-11')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }, 120);
      const t2 = window.setTimeout(() => setFlashDay(null), 2400);
      return () => {
        window.clearTimeout(t1);
        window.clearTimeout(t2);
      };
    }
  }, [params]);

  const terms = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const matchesQuery = (m: Message) => {
    if (!terms.length) return true;
    const cites = (CITED[m.gid] ?? []).map((c) => c.code).join(' ');
    const hay = ((m.body ?? '') + ' ' + m.filename + ' ' + m.senderName + ' ' + m.gid + ' ' + m.hash + ' ' + kindLabel(m) + ' ' + cites).toLowerCase();
    return terms.every((t) => hay.includes(t));
  };

  const inScope = useMemo(() => chatMsgs.filter((m) => month === 'all' || m.month === month), [chatMsgs, month]);
  const filtered = useMemo(
    () =>
      inScope.filter(
        (m) =>
          (sender === 'all' || m.senderId === sender) &&
          matchesQuery(m) &&
          (tab === 'cited' ? !!CITED[m.gid]?.length : tab === 'starred' ? stars.has(m.gid) : tab === 'media' ? m.kind !== 'text' : true),
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [inScope, sender, tab, stars, q],
  );

  const groups = useMemo(() => {
    const map = new Map<string, Message[]>();
    for (const m of filtered) (map.get(m.day) ?? map.set(m.day, []).get(m.day)!).push(m);
    return [...map.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([day, msgs]) => ({ day, msgs: msgs.sort((a, b) => a.time.localeCompare(b.time)) }));
  }, [filtered]);

  /* ---- in-chat search: jump between matches (↑/↓, Enter / Shift+Enter) ---- */
  const matches = useMemo(() => (q && tab !== 'media' ? filtered : []), [filtered, q, tab]);
  const [mi, setMi] = useState(0);
  useEffect(() => {
    setMi(0);
  }, [q, tab, sender, month]);
  useEffect(() => {
    const m = matches[mi];
    if (!m) return;
    setHighlight(m.gid);
    const t1 = window.setTimeout(() => {
      document.getElementById('m-' + m.gid)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 80);
    const t2 = window.setTimeout(() => setHighlight(null), 1700);
    return () => {
      window.clearTimeout(t1);
      window.clearTimeout(t2);
    };
  }, [mi, matches]);
  const stepMatch = (d: number) => {
    if (!matches.length) return;
    setMi((i) => (i + d + matches.length) % matches.length);
  };
  const onSearchKey = (e: RKeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      stepMatch(e.shiftKey ? -1 : 1);
    } else if (e.key === 'Escape') {
      setQ('');
    }
  };

  const dayCounts = chat.stored ? perDay(month === 'all' ? 'all' : month) : [];
  const counts = {
    all: inScope.length,
    media: inScope.filter((m) => m.kind !== 'text').length,
    cited: inScope.filter((m) => CITED[m.gid]?.length).length,
    starred: inScope.filter((m) => stars.has(m.gid)).length,
  };

  const jumpTo = (id: string) => {
    if (tab !== 'all') setTab('all');
    if (sender !== 'all') setSender('all');
    if (q) setQ('');
    setJumpOpen(false);
    setFlashDay(id.startsWith('day-') ? id.slice(4) : id);
    window.setTimeout(() => document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 90);
    window.setTimeout(() => setFlashDay(null), 2200);
  };
  const toggleStar = (gid: string) => void live.toggleStar(gid);
  const cite = (gid: string, code?: string) => openExhibit(gid, { code, variant: 'drawer' });

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader
        compact
        file="02 / Stored conversations"
        title="Chats"
        subtitle="Every stored message, readable in place — exactly as received, never edited."
        actions={
          <Badge tone="ok" dot>
            <Lock size={10} /> Read-only
          </Badge>
        }
      />

      <div className="flex min-h-0 flex-1 gap-5">
        {/* Chat list */}
        <Card className="flex w-[268px] shrink-0 flex-col overflow-hidden">
          <div className="flex items-center justify-between border-b border-line px-4 py-3">
            <span className="text-sm font-semibold text-ink">Chats</span>
            <span className="mono-label">
              {CHATS.filter((c) => c.kind === 'group').length} group · {CHATS.filter((c) => c.kind === 'direct').length} direct
            </span>
          </div>
          <ul className="min-h-0 flex-1 overflow-y-auto p-2">
            {CHATS.map((c) => {
              const on = c.id === chatId;
              const chatMessages = messagesByChat[c.id] ?? [];
              const last = chatMessages.length ? chatMessages[chatMessages.length - 1] : undefined;
              return (
                <li key={c.id}>
                  <button
                    type="button"
                    onClick={() => {
                      setChatId(c.id);
                      reset();
                    }}
                    className={cn(
                      'flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left transition-colors',
                      on ? 'bg-primary-soft' : 'hover:bg-card-2',
                    )}
                  >
                    <ChatAvatar id={c.id} size={36} />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className={cn('truncate text-sm', on ? 'font-semibold text-primary-ink' : 'font-medium text-ink')}>{c.name}</span>
                        {last ? (
                          <span className="shrink-0 font-mono text-[10px] text-ink-3">{fmtDayShort(last.day)}</span>
                        ) : (
                          <span className="shrink-0 rounded bg-card-2 px-1.5 py-px font-mono text-[9px] text-ink-3">0</span>
                        )}
                      </div>
                      <div className="truncate text-xs text-ink-3">
                        {c.kind === 'group'
                          ? `${c.participants ?? 0} participants · ${chatMessages.length} messages · ${firstDay ? `${fmtDayShort(firstDay)} — ${fmtDayShort(lastDay)}` : 'no stored messages'}`
                          : c.messageCount === 0
                            ? 'Empty · no messages stored, not backfilled'
                            : `Direct · stored only · ${c.messageCount} message${c.messageCount === 1 ? '' : 's'}`}
                      </div>
                    </div>
                  </button>
                </li>
              );
            })}
          </ul>
          <div className="flex items-center gap-1.5 border-t border-line px-4 py-2.5 text-[11px] text-ink-3">
            <ShieldCheck size={12} /> Tracking only — no pairing, no group changes
          </div>
        </Card>

        {/* Reader */}
        <Card className="flex min-w-0 flex-1 flex-col overflow-hidden">
          {!chat.stored ? (
            <div className="flex items-center justify-between border-b border-line px-5 py-3">
              <div className="flex items-center gap-3">
                <ChatAvatar id={chatId} size={38} />
                <div>
                  <div className="flex items-center gap-2">
                    <span className="text-[15px] font-semibold text-ink">{chat.name}</span>
                    <Badge tone="muted">Empty · not backfilled</Badge>
                  </div>
                  <div className="text-xs text-ink-3">Row exists in chats · no messages stored · excluded from digests</div>
                </div>
              </div>
              <Button size="sm" iconRight={<ArrowRight size={13} />} onClick={() => setChatId('m2mpd')}>
                Open group chat ({TOTAL.all})
              </Button>
            </div>
          ) : (
            <div className="flex items-center gap-3 border-b border-line px-5 py-3">
              <ChatAvatar id={chatId} size={38} />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="truncate text-[15px] font-semibold text-ink">{chat.name}</span>
                  <Popover
                    open={rosterOpen}
                    onClose={() => setRosterOpen(false)}
                    align="left"
                    width={310}
                    trigger={
                      <button
                        type="button"
                        onClick={() => setRosterOpen((v) => !v)}
                        className="inline-flex items-center gap-1.5 rounded-md border border-line bg-card-2 px-2 py-0.5 font-mono text-[11px] font-medium uppercase tracking-[0.08em] text-ink-2 transition-colors hover:border-line-strong hover:text-ink"
                      >
                        <Users size={11} />
                        Group · {PARTICIPANTS.length} participants
                      </button>
                    }
                  >
                    <div className="flex items-center justify-between">
                      <span className="text-sm font-semibold text-ink">Group roster</span>
                      <span className="mono-label">{PARTICIPANTS.length} senders · derived from stored messages</span>
                    </div>
                    <ul className="mt-2.5 max-h-[260px] space-y-1 overflow-y-auto pr-1">
                      {PARTICIPANTS.map((p) => (
                        <li key={p.id}>
                          <button
                            type="button"
                            onClick={() => {
                              setSender(sender === p.id ? 'all' : p.id);
                              setRosterOpen(false);
                            }}
                            className={cn(
                              'flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left text-xs transition-colors',
                              sender === p.id ? 'bg-primary-soft text-primary-ink' : 'hover:bg-card-2',
                            )}
                          >
                            <ParticipantAvatar id={p.id} size={24} />
                            <span className="min-w-0 flex-1">
                              <span className="block truncate font-medium text-ink">{p.name}</span>
                              <span className="block truncate text-[11px] text-ink-3">
                                {p.jid ? p.jid : 'Number redacted in prototype'} · Nov {p.nov ?? 0} · Dec {p.dec ?? 0}
                              </span>
                            </span>
                            {p.total !== undefined && <span className="font-mono text-[11px] tabular text-ink-3">{p.total} msgs</span>}
                            <ChevronRight size={12} className="text-ink-3" />
                          </button>
                        </li>
                      ))}
                    </ul>
                  </Popover>
                </div>
                <div className="truncate text-xs text-ink-3">
                  {TOTAL.all} messages stored · {firstDay ? `${fmtDayShort(firstDay)} — ${fmtDayShort(lastDay)}` : 'no stored messages'} · coverage gap {gapLabel}
                </div>
              </div>
              <Input
                leading={<Search />}
                placeholder="Search in chat…"
                value={q}
                onChange={(e) => setQ(e.target.value)}
                onKeyDown={onSearchKey}
                className="w-[240px] [&_input]:h-9 [&_input]:pr-24"
                trailing={
                  q ? (
                    <span className="flex items-center gap-0.5">
                      <span className="px-1 font-mono text-[11px] tabular text-ink-2">
                        {matches.length ? `${mi + 1}/${matches.length}` : '0/0'}
                      </span>
                      <button type="button" aria-label="Previous match" disabled={!matches.length} onClick={() => stepMatch(-1)} className="rounded p-1 text-ink-3 hover:bg-card-2 hover:text-ink disabled:opacity-40">
                        <ChevronUp size={14} />
                      </button>
                      <button type="button" aria-label="Next match" disabled={!matches.length} onClick={() => stepMatch(1)} className="rounded p-1 text-ink-3 hover:bg-card-2 hover:text-ink disabled:opacity-40">
                        <ChevronDown size={14} />
                      </button>
                      <button type="button" aria-label="Clear search" onClick={() => setQ('')} className="ml-0.5 rounded p-1 text-ink-3 hover:bg-card-2 hover:text-ink">
                        <X size={14} />
                      </button>
                    </span>
                  ) : null
                }
              />
              <div ref={jumpRef} className="relative">
                <Button icon={<Calendar size={14} />} className="h-9" onClick={() => setJumpOpen((v) => !v)}>
                  Jump to date
                </Button>
                {jumpOpen && (
                  <div className="anim-pop absolute right-0 top-full z-30 mt-2 w-[290px] rounded-xl border border-line bg-card p-2 shadow-pop">
                    <div className="mono-label px-2 pb-1.5 pt-1">Days with stored messages</div>
                    <ul className="max-h-[320px] overflow-y-auto">
                      {(month === 'all' || month === '2026-11') && (
                        <li>
                          <button type="button" onClick={() => jumpTo('gap-2026-11')} className="flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-left text-[13px] text-ink-2 hover:bg-card-2">
                            <span className="inline-flex items-center gap-2"><span className="h-1.5 w-1.5 rounded-full bg-bad" /> {gapLabel} · coverage gap</span>
                          </button>
                        </li>
                      )}
                      {dayCounts.map((d) => (
                        <li key={d.day}>
                          <button type="button" onClick={() => jumpTo('day-' + d.day)} className="flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-left text-[13px] text-ink-2 hover:bg-card-2">
                            <span>
                              {fmtDay(d.day)}
                              {d.day === TODAY && <span className="ml-2 rounded-full bg-primary-soft px-1.5 py-px font-mono text-[10px] text-primary-ink">today</span>}
                            </span>
                            <span className="font-mono text-[11px] tabular text-ink-3">{d.count}</span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            </div>
          )}

          {chat.stored && (
            <>
              <div className="flex items-center gap-2 border-b border-line bg-card-2/60 px-5 py-2.5">
                <Segmented
                  size="sm"
                  value={tab}
                  onChange={setTab}
                  items={[
                    { value: 'all', label: 'All', count: counts.all },
                    { value: 'media', label: 'Media', count: counts.media },
                    { value: 'cited', label: 'Cited', count: counts.cited },
                    { value: 'starred', label: 'Starred', count: counts.starred },
                  ]}
                />
                <Select
                  size="sm"
                  value={sender}
                  onChange={setSender}
                  className="w-[196px]"
                  options={[{ value: 'all', label: 'All senders (7)' }, ...PARTICIPANTS.map((p) => ({ value: p.id, label: p.total ? `${p.name} · ${p.total} in archive` : p.name }))]}
                />
                <div className="flex-1" />
                {sender !== 'all' && (
                  <button type="button" onClick={() => setSender('all')} className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full bg-primary-soft px-2.5 py-1 text-xs font-medium text-primary-ink hover:bg-primary-soft-2">
                    {PARTICIPANT_MAP.get(sender)?.name} <X size={12} />
                  </button>
                )}
                <Segmented
                  size="sm"
                  value={month}
                  onChange={setMonth}
                  items={[
                    { value: 'all', label: 'All' },
                    { value: '2026-11', label: 'Nov' },
                    { value: '2026-12', label: 'Dec' },
                  ]}
                />
              </div>

              {/* Compact 34-day Timeline Scrubber */}
              {tab !== 'media' && (
                <TimelineScrubber
                  counts={allDayCountsMap}
                  month={month}
                  activeDay={flashDay}
                  onSelectDay={(day) => jumpTo('day-' + day)}
                  onSelectGap={() => jumpTo('gap-2026-11')}
                />
              )}

              <div className="dot-grid min-h-0 flex-1 overflow-y-auto bg-bg/50 px-5 py-3">
                {tab === 'media' ? (
                  <MediaGrid msgs={filtered} onOpen={(m) => setLightbox(m.gid)} />
                ) : (
                  <>
                    {(month === 'all' || month === '2026-11') && tab === 'all' && sender === 'all' && !q && (
                      <div id="gap-2026-11" className={cn('my-3 flex items-center gap-3 scroll-mt-4', flashDay === 'gap-2026-11' && 'flash')}>
                        <span className="h-px flex-1 bg-line" />
                        <button
                          type="button"
                          onClick={() => navigate('digests', { month: 'nov', sec: '07' })}
                          className="inline-flex items-center gap-2 rounded-full border border-bad/30 bg-bad/8 px-3 py-1 text-[11px] text-ink-2 transition-colors hover:border-bad/55 hover:bg-bad/12"
                        >
                          <span className="h-1.5 w-1.5 rounded-full bg-bad" /> Coverage gap · {gapLabel} · documented, never inferred · §07 ↗
                        </button>
                        <span className="h-px flex-1 bg-line" />
                      </div>
                    )}
                    {groups.length === 0 ? (
                      <EmptyState icon={<Search />} title="Nothing matches these filters" description="Try another sender, a different month, or clear the search." action={<Button size="sm" onClick={reset}>Clear filters</Button>} />
                    ) : (
                      groups.map((g) => (
                        <div key={g.day}>
                          <div id={'day-' + g.day} className={cn('my-3 flex items-center gap-3 scroll-mt-4', flashDay === g.day && 'flash')}>
                            <span className="h-px flex-1 bg-line" />
                            <span className="inline-flex items-center gap-2 rounded-full border border-line bg-card px-3 py-1 font-mono text-[11px] uppercase tracking-[0.12em] text-ink-3 shadow-2xs">
                              {fmtDay(g.day)} · {g.msgs.length} message{g.msgs.length === 1 ? '' : 's'}
                            </span>
                            <span className="h-px flex-1 bg-line" />
                          </div>
                          <Rows msgs={g.msgs} query={q} stars={stars} onStar={toggleStar} onCite={cite} highlight={highlight} />
                        </div>
                      ))
                    )}
                  </>
                )}
              </div>
              <div className="flex items-center justify-between border-t border-line bg-card px-5 py-2.5 text-xs text-ink-3">
                <span className="inline-flex items-center gap-2">
                  <Lock size={12} /> Read-only ledger — no sending, pairing, or group changes from here.
                </span>
                <span className="mono-label">
                  {TEXT_COUNT} with text · {TOTAL.media} media attachments · {live.media?.counts.downloaded ?? 0} files stored
                </span>
              </div>
              {lightbox && <MediaLightbox key={lightbox} gid={lightbox} onClose={() => setLightbox(null)} />}
            </>
          )}

          {!chat.stored && (
            <div className="dot-grid flex flex-1 items-center justify-center bg-bg/40 p-8">
              <div className="w-full max-w-lg rounded-2xl border border-line bg-card p-6 shadow-card">
                <div className="flex items-center justify-between">
                  <CardLabel>No stored messages</CardLabel>
                  <Badge tone="muted">
                    <Lock size={10} /> empty · not backfilled
                  </Badge>
                </div>
                <h3 className="mt-2 text-base font-semibold text-ink">{chat.name} has no messages on file</h3>
                <p className="mt-1 text-[13px] leading-relaxed text-ink-3">
                  The chat row exists in <span className="code">chats</span> (discovered by sync) but no message was ever stored for it, so it is excluded from message storage and digests. The row is kept, not deleted — an empty chat is a fact worth recording.
                </p>
                <div className="mt-4 grid grid-cols-3 gap-2">
                  {[
                    ['Stored rows', '0 messages'],
                    ['Inclusion', chat.inclusion ?? 'stored_only'],
                    ['Last activity', chat.lastMessageTime ? fmtDayShort(chat.lastMessageTime.slice(0, 10)) : '—'],
                  ].map(([k, v]) => (
                    <div key={k} className="rounded-xl border border-line bg-card-2 px-3 py-2">
                      <div className="mono-label">{k}</div>
                      <div className="code mt-0.5 text-xs font-medium text-ink">{v}</div>
                    </div>
                  ))}
                </div>
                <div className="mt-5 flex items-center justify-end gap-2">
                  <Button size="sm" onClick={() => navigate('data', { table: 'messages' })}>
                    Inspect messages
                  </Button>
                  <Button size="sm" variant="primary" onClick={() => setChatId('m2mpd')}>
                    Back to group chat
                  </Button>
                </div>
              </div>
            </div>
          )}
        </Card>
      </div>
    </div>
  );
}

function Rows(props: {
  msgs: Message[];
  query: string;
  stars: Set<string>;
  onStar: (gid: string) => void;
  onCite: (gid: string, code?: string) => void;
  highlight: string | null;
}) {
  const { msgs, query, stars, onStar, onCite, highlight } = props;
  return (
    <>
      {msgs.map((m) => (
        <MessageBubble
          key={m.gid}
          m={m}
          query={query}
          starred={stars.has(m.gid)}
          onStar={onStar}
          onCite={onCite}
          highlight={highlight === m.gid}
        />
      ))}
    </>
  );
}

export function AttachmentCard({ m }: { m: Message }) {
  return <MediaFileCard m={m} />;
}

function MessageBubble({
  m,
  query,
  starred,
  onStar,
  onCite,
  highlight,
}: {
  m: Message;
  query: string;
  starred: boolean;
  onStar: (gid: string) => void;
  onCite: (gid: string, code?: string) => void;
  highlight: boolean;
}) {
  const { participantMap: PARTICIPANT_MAP } = useLive();
  const p = PARTICIPANT_MAP.get(m.senderId);
  const cited = CITED[m.gid] ?? [];

  return (
    <div id={'m-' + m.gid} className={cn('chat-row group anim-up flex items-end gap-2.5 py-1 scroll-mt-24', highlight && 'flash')}>
      <ParticipantAvatar id={m.senderId} size={30} />
      <div
        className={cn(
          'max-w-[74%] rounded-2xl rounded-bl-md border bg-card px-3.5 py-2.5 shadow-xs transition-colors group-hover:border-line-strong',
          highlight ? 'border-primary ring-2 ring-primary/25' : 'border-line',
        )}
      >
        <div className="flex items-baseline justify-between gap-4">
          <div className="flex items-baseline gap-2">
            <span className="sender text-[13px] font-semibold" style={{ '--h': p?.hue ?? 0 } as CSSProperties}>
              {p?.name ?? 'Unknown'}
            </span>
            <span className="font-mono text-[10px] tabular text-ink-3">
              {relDay(m.day)} · {m.time}
            </span>
          </div>
          <button
            type="button"
            onClick={() => onCite(m.gid, cited[0]?.code)}
            className="max-w-[130px] truncate font-mono text-[10px] text-ink-3 hover:text-primary-ink"
            title={`Inspect exhibit · ${m.gid}`}
          >
            {m.gid}
          </button>
        </div>

        {m.body && (
          <p className="mt-0.5 whitespace-pre-wrap break-words text-sm leading-relaxed text-ink">
            <Highlight text={m.body} query={query} />
          </p>
        )}
        {m.mediaType !== '' && <AttachmentCard m={m} />}

        <div className="mt-1.5 flex items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge tone="muted" className="px-1.5 py-0 text-[10px]">
              {kindLabel(m)}
            </Badge>
            {cited.slice(0, 4).map((c) => (
              <button
                key={c.code}
                type="button"
                onClick={() => onCite(m.gid, c.code)}
                title={`Open ${c.code} (${c.digest === 'nov' ? 'Nov' : 'Dec'} §${c.section} ${c.title})`}
                className="rounded-md bg-primary-soft px-1.5 py-px font-mono text-[10px] font-medium text-primary-ink transition-colors hover:bg-primary-soft-2"
              >
                {c.code}
              </button>
            ))}
          </div>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => onStar(m.gid)}
              aria-label={starred ? 'Unstar' : 'Star'}
              className={cn('rounded p-0.5 transition-all', starred ? 'text-warn' : 'text-ink-3 opacity-0 hover:text-ink group-hover:opacity-100')}
            >
              <Star size={13} className={starred ? 'fill-warn' : ''} />
            </button>
            <CheckCheck size={14} className="text-ink-3" />
          </div>
        </div>
      </div>
    </div>
  );
}

/** Thumbnail for a stored image. A plain same-origin src carries the
 *  session cookie, so no bytes are read in JS; a missing file falls back
 *  to the type icon instead of a broken image. */
function MediaThumb({ m }: { m: Message }) {
  const [broken, setBroken] = useState(false);
  useEffect(() => setBroken(false), [m.gid, m.mediaFetchState]);
  if (m.mediaType === 'image' && canOpenMedia(m) && !broken) {
    return <img src={mediaFileUrl(m.gid)} alt={m.filename} loading="lazy" onError={() => setBroken(true)} className="h-full w-full object-cover" />;
  }
  if (isVoiceNote(m)) return <Mic size={28} strokeWidth={1.5} />;
  return m.mediaType === 'image' ? <Image size={28} strokeWidth={1.5} /> : m.mediaType === 'video' ? <Film size={28} strokeWidth={1.5} /> : <FileText size={28} strokeWidth={1.5} />;
}

/** Start the bulk fetch. It runs on the server; the live layer polls
 *  /api/media while it is going, so this only has to ask. */
function FetchAllButton() {
  const live = useLive();
  const { toast } = useUI();
  const [busy, setBusy] = useState(false);
  const run = async () => {
    setBusy(true);
    try {
      const r = await live.fetchMediaAll();
      if (r.error) toast('Fetch not started', r.message ?? r.error);
      else if (!r.started && !r.running) toast('Nothing to fetch', 'Every media file is already stored, or expired at the source.');
    } catch (err) {
      toast('Fetch not started', err instanceof Error ? err.message : 'Could not start the media fetch.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <button
      type="button"
      onClick={() => void run()}
      disabled={busy}
      className="inline-flex items-center gap-1.5 rounded-md border border-line bg-card px-2 py-1 text-[11px] font-medium text-ink-2 transition-colors hover:border-primary/40 hover:text-primary-ink disabled:opacity-60"
    >
      {busy ? <Loader2 size={11} className="spin" /> : <Download size={11} />}
      Fetch {live.media?.to_fetch} file{live.media?.to_fetch === 1 ? '' : 's'}
    </button>
  );
}

function MediaGrid({ msgs, onOpen }: { msgs: Message[]; onOpen: (m: Message) => void }) {
  const live = useLive();
  const PARTICIPANT_MAP = live.participantMap;
  const nov = msgs.filter((m) => m.month === '2026-11').length;
  const dec = msgs.length - nov;
  const novMedia = live.messages.filter((m) => m.mediaType !== '' && m.month === '2026-11').length;
  const decMedia = live.messages.filter((m) => m.mediaType !== '' && m.month === '2026-12').length;
  const stored = msgs.filter(canOpenMedia).length;
  const expired = msgs.filter((m) => m.mediaFetchState === 'expired').length;
  return (
    <div className="mx-auto max-w-[880px]">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <span className="text-sm font-medium text-ink">
          {msgs.length} media object{msgs.length === 1 ? '' : 's'} · {nov} Nov · {dec} Dec
        </span>
        <span className="flex flex-wrap items-center gap-2">
          <span className="mono-label">
            {stored} of {msgs.length} files stored{expired > 0 ? ` · ${expired} expired at source` : ''}
          </span>
          {live.media?.fetch_running ? (
            <span className="inline-flex items-center gap-1.5 rounded-md border border-line bg-card px-2 py-1 text-[11px] font-medium text-ink-2">
              <Loader2 size={11} className="spin" /> Fetching files…
            </span>
          ) : live.media && live.media.to_fetch > 0 && live.media.storage_enabled ? (
            <FetchAllButton />
          ) : null}
        </span>
      </div>
      {msgs.length === 0 ? (
        <EmptyState icon={<Image />} title="No media for these filters" description={`The archive holds ${live.total.media} media items (${novMedia} Nov · ${decMedia} Dec); adjust the month or sender filter.`} />
      ) : (
        <div className="grid grid-cols-4 gap-3">
          {msgs.map((m) => {
            const cited = CITED[m.gid] ?? [];
            return (
              <button
                key={m.gid}
                type="button"
                onClick={() => onOpen(m)}
                className="group overflow-hidden rounded-xl border border-line bg-card text-left shadow-sm transition-all hover:-translate-y-0.5 hover:border-line-strong hover:shadow-pop"
              >
                <div className="dot-grid relative flex h-[108px] items-center justify-center overflow-hidden border-b border-line bg-card-2 text-ink-3 transition-colors group-hover:text-primary">
                  <MediaThumb m={m} />
                  <span className="code absolute bottom-2 left-2.5 max-w-[85%] truncate rounded bg-card/90 px-1.5 py-0.5 text-[10px] text-ink-3">{m.filename}</span>
                  {cited[0] && (
                    <span className="code absolute right-2 top-2 rounded bg-primary-soft px-1.5 py-0.5 text-[10px] font-medium text-primary-ink">
                      {cited[0].code}
                    </span>
                  )}
                </div>
                <div className="px-3 py-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-ink">{kindLabel(m)}</span>
                    <span className="text-[11px] tabular text-ink-3">{fmtBytes(m.fileLength)}</span>
                  </div>
                  <div className="mt-0.5 break-all text-[11px] leading-snug text-ink-2">{m.filename}</div>
                  <div className="mt-0.5 text-[11px] text-ink-2">
                    {fmtDayShort(m.day)} · {m.time} · {PARTICIPANT_MAP.get(m.senderId)?.name ?? ''}
                  </div>
                  <div className={cn('mt-0.5 text-[10px]', m.mediaFetchState === 'expired' ? 'text-bad' : 'text-ink-3')}>
                    {mediaStateLabel(m)}
                  </div>
                </div>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
