import { useEffect, useMemo, useState } from 'react';
import { ArrowUpRight, BookOpen, Database, FileText, Filter, Image, MessageCircle, Search as SearchIcon, Sparkles, X } from 'lucide-react';
import { cn } from '@/utils/cn';
import { navigate } from '@/lib/router';
import { useUI } from '@/lib/ui';
import { PageHeader } from '@/components/layout/Topbar';
import { Badge, Card, CardLabel, EmptyState, Highlight, Kbd, ParticipantAvatar, Segmented, Select } from '@/components/ui/primitives';
import { fmtBytes, kindLabel, type Message } from '@/data';
import { mediaStateLabel } from '@/components/shared/MediaFile';
import { useLive } from '@/lib/live';
import type { ApiDigestMonth } from '@/lib/api';
import { fmtDay } from '@/lib/utils';

type FilterTab = 'all' | 'messages' | 'media' | 'digests' | 'documents';
type MonthScope = 'all' | '2026-11' | '2026-12';

const SUGGESTIONS = ['meeting', 'update', 'project', 'document'];

export function Search({ params }: { params: Record<string, string> }) {
  const { openExhibit } = useUI();
  const live = useLive();
  const { chats: CHATS, participantMap: PARTICIPANT_MAP, digestsApi } = live;
  const [q, setQ] = useState(params.q ?? 'OCR');
  const [filter, setFilter] = useState<FilterTab>('all');
  const [chat, setChat] = useState('all');
  const [month, setMonth] = useState<MonthScope>('all');
  const [citedOnly, setCitedOnly] = useState(false);
  const [selIdx, setSelIdx] = useState(0);
  const [apiMessages, setApiMessages] = useState<Message[]>([]);
  const [searching, setSearching] = useState(false);

  // Live search: GET /api/search (FTS5 over stored messages), debounced.
  useEffect(() => {
    const query = q.trim();
    if (!query) {
      setApiMessages([]);
      return;
    }
    setSearching(true);
    const t = window.setTimeout(() => {
      live
        .searchApi(query, { chat })
        .then((res) => setApiMessages(res.messages))
        .catch(() => setApiMessages([]))
        .finally(() => setSearching(false));
    }, 300);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q, chat]);

  const computed = useMemo(() => {
    const terms = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const hit = (s: string) => {
      const l = s.toLowerCase();
      return terms.every((t) => l.includes(t));
    };
    const score = (s: string) => terms.reduce((n, t) => n + (s.toLowerCase().split(t).length - 1), 0);
    if (!terms.length) return { textMsgs: [], mediaMsgs: [], docMsgs: [], allMsgs: [], sections: [], log: [] };

    // Messages arrive ranked from the API (FTS5 bm25); apply the UI's
    // month / cited-only filters client-side — the API has no month param.
    const inScope = (m: Message) =>
      (month === 'all' || m.month === month) &&
      (!citedOnly || !!(live.cited[m.gid]?.length));

    const allMsgs = apiMessages
      .filter(inScope)
      .map((m) => ({ m, score: score(m.body ?? '') * 3 + (hit(m.gid) ? 2 : 1) }))
      .sort((a, b) => b.score - a.score);

    const textMsgs = allMsgs.filter((x) => x.m.kind === 'text');
    const mediaMsgs = allMsgs.filter((x) => x.m.kind !== 'text');
    const docMsgs = allMsgs.filter((x) => x.m.mediaType === 'document');

    // Stored digest sections come from the server response, not the bundle.
    // A section is only shown when a digest actually exists and the query
    // matches its heading or body; nothing is synthesised.
    const storedSections = ((digestsApi?.months ?? []) as ApiDigestMonth[])
      .filter((m) => m.window_id !== null && m.sections > 0)
      .filter((m) => month === 'all' || m.period === month)
      .flatMap((m) =>
        (m.headings ?? []).map((heading, i) => ({
          digestLabel: `${m.period} · ${m.chat_name ?? 'chat'}`,
          no: String(i + 1).padStart(2, '0'),
          title: heading,
          window_id: m.window_id,
          period: m.period,
          citations: m.citations,
        })),
      )
      .filter((x) => (!citedOnly || x.citations > 0) && hit(x.title))
      .map((x) => ({ ...x, score: score(x.title) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, 6);
    const sections = storedSections;

    const log = citedOnly
      ? []
      : live.log
          .filter((l) => (month === 'all' || l.day.startsWith(month)) && hit(l.title + ' ' + l.detail))
          .slice(0, 5);

    return { textMsgs, mediaMsgs, docMsgs, allMsgs, sections, log };
  }, [q, chat, month, citedOnly, live.log, apiMessages, live.cited, digestsApi]);

  const visibleMessages =
    filter === 'all' ? computed.allMsgs : filter === 'messages' ? computed.textMsgs : filter === 'media' ? computed.mediaMsgs : filter === 'documents' ? computed.docMsgs : [];
  const visibleSections = filter === 'all' || filter === 'digests' ? computed.sections : [];
  const visibleLog = filter === 'all' ? computed.log : [];
  const storedSectionTotal = (digestsApi?.months ?? []).reduce((n, m) => n + m.sections, 0);

  useEffect(() => {
    setSelIdx(0);
  }, [q, filter, chat, month, citedOnly]);

  const activeMsgIdx = Math.min(selIdx, Math.max(0, visibleMessages.length - 1));

  const counts = {
    all: computed.allMsgs.length + computed.sections.length + computed.log.length,
    messages: computed.textMsgs.length,
    media: computed.mediaMsgs.length,
    digests: computed.sections.length,
    documents: computed.docMsgs.length,
  };
  const shownTotal = visibleMessages.length + visibleSections.length + visibleLog.length;

  const onInputKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown' && visibleMessages.length > 0) {
      e.preventDefault();
      setSelIdx(Math.min(visibleMessages.length - 1, activeMsgIdx + 1));
    } else if (e.key === 'ArrowUp' && visibleMessages.length > 0) {
      e.preventDefault();
      setSelIdx(Math.max(0, activeMsgIdx - 1));
    } else if (e.key === 'Enter') {
      const target = visibleMessages[activeMsgIdx];
      if (target) {
        if (e.metaKey || e.ctrlKey) {
          navigate('chats', { chat: target.m.chatId, msg: target.m.gid });
        } else {
          openExhibit(target.m.gid, { code: live.cited[target.m.gid]?.[0]?.code, variant: 'drawer' });
        }
      } else if (visibleSections[0]) {
        navigate('digests', { month: visibleSections[0].period === '2026-11' ? 'nov' : 'dec', sec: visibleSections[0].no });
      }
    }
  };

  return (
    <div>
      <PageHeader file="04 / Archive query" title="Search" subtitle="Find the message, decision, or media behind any conversation." />

      <Card className="ledger-pad p-5">
        <div className="flex h-13 items-center gap-3 rounded-xl border border-primary/40 bg-primary-soft/25 px-4 transition-all focus-within:border-primary focus-within:bg-primary-soft/35 focus-within:ring-2 focus-within:ring-primary/15">
          <SearchIcon size={19} className="text-ink-3" />
          <input
            autoFocus
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={onInputKey}
            placeholder="Search stored messages, digest sections, exhibits (E-104), or hashes…"
            className="flex-1 bg-transparent text-[16px] text-ink outline-none placeholder:text-ink-3"
          />
          {q && (
            <button type="button" aria-label="Clear" onClick={() => setQ('')} className="rounded-lg p-1.5 text-ink-3 hover:bg-card hover:text-ink">
              <X size={16} />
            </button>
          )}
        </div>

        <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <Segmented
              size="sm"
              value={filter}
              onChange={setFilter}
              items={[
                { value: 'all', label: 'All', icon: <Filter size={12} />, count: q ? counts.all : undefined },
                { value: 'messages', label: 'Messages', icon: <MessageCircle size={12} />, count: q ? counts.messages : undefined },
                { value: 'media', label: 'Media', icon: <Image size={12} />, count: q ? counts.media : undefined },
                { value: 'digests', label: 'Digests', icon: <BookOpen size={12} />, count: q ? counts.digests : undefined },
                { value: 'documents', label: 'Documents', icon: <FileText size={12} />, count: q ? counts.documents : undefined },
              ]}
            />
            <button
              type="button"
              onClick={() => setCitedOnly((v) => !v)}
              className={cn(
                'inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition-colors',
                citedOnly ? 'border-primary/40 bg-primary-soft text-primary-ink' : 'border-line bg-card text-ink-2 hover:border-line-strong hover:text-ink',
              )}
            >
              <Sparkles size={12} className={citedOnly ? 'text-primary' : 'text-ink-3'} />
              Cited only
            </button>
          </div>

          <div className="flex items-center gap-2.5">
            <div className="flex items-center gap-2">
              <CardLabel>Chat</CardLabel>
              <Select size="sm" value={chat} onChange={setChat} className="w-[156px]" options={[{ value: 'all', label: 'All chats' }, ...CHATS.map((c) => ({ value: c.id, label: c.name }))]} />
            </div>
            <div className="flex items-center gap-2">
              <CardLabel>Window</CardLabel>
              <Select
                size="sm"
                value={month}
                onChange={(v) => setMonth(v as MonthScope)}
                className="w-[136px]"
                options={[
                  { value: 'all', label: 'All months' },
                  { value: '2026-11', label: `Nov 2026 (${live.total.nov})` },
                  { value: '2026-12', label: `Dec 2026 (${live.total.dec})` },
                ]}
              />
            </div>
          </div>
        </div>

        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-line/70 pt-3">
          <div className="flex flex-wrap items-center gap-1.5">
            <CardLabel className="mr-1 text-[10px]">Queries</CardLabel>
            {SUGGESTIONS.map((s) => (
              <button
                key={s}
                type="button"
                onClick={() => {
                  setFilter('all');
                  setQ(s);
                }}
                className={cn(
                  'rounded-full border px-2.5 py-0.5 font-mono text-[11px] transition-colors',
                  q.toLowerCase() === s.toLowerCase() ? 'border-primary/40 bg-primary-soft text-primary-ink' : 'border-line bg-card text-ink-2 hover:border-line-strong hover:text-ink',
                )}
              >
                {s}
              </button>
            ))}
          </div>
          {visibleMessages.length > 0 && (
            <span className="inline-flex items-center gap-1.5 text-[11px] text-ink-3">
              <Kbd>↑</Kbd><Kbd>↓</Kbd> select · <Kbd>↵</Kbd> exhibit · <Kbd>⌘↵</Kbd> chat
            </span>
          )}
        </div>
      </Card>

      {q && (
        <div className="mt-5 flex items-center justify-between">
          <div className="text-[15px] text-ink">
            <span className="font-semibold tabular">{shownTotal}</span> result{shownTotal === 1 ? '' : 's'} for <span className="font-semibold text-primary-ink">“{q}”</span>
            {citedOnly && <span className="ml-2 text-xs text-ink-3">(cited exhibits only)</span>}
          </div>
          <CardLabel>{searching ? 'Searching live index…' : 'Sorted by relevance · FTS5'}</CardLabel>
        </div>
      )}

      {!q ? (
        <div className="mt-5 grid grid-cols-3 gap-5">
          {[
            ['messages_fts', `${live.total.text} messages with text · ${live.total.all} stored rows`, `Search the real stored message text — including the long Daily Stand Up reports — or match any of the ${live.total.all} rows by message id, sender, filename, kind, or exhibit code.`],
            ['digest_sections', `${storedSectionTotal} stored sections`, storedSectionTotal === 0 ? 'No digest has been generated yet, so there is nothing to cross-search here.' : 'Cross-search the sections of stored digests.'],
            ['ops_log', `${live.log.length} archive events`, 'Coverage and media facts recorded from the stored archive itself — first/last messages and media days.'],
          ].map(([tbl, sub, desc]) => (
            <Card key={tbl} className="p-5">
              <div className="flex items-center gap-2">
                <Database size={14} className="text-primary" />
                <span className="code text-sm font-semibold text-ink">{tbl}</span>
              </div>
              <div className="mono-label mt-1">{sub}</div>
              <p className="mt-2 text-xs leading-relaxed text-ink-3">{desc}</p>
            </Card>
          ))}
        </div>
      ) : shownTotal === 0 ? (
        <Card className="mt-4">
          <EmptyState
            icon={<SearchIcon />}
            title={`Nothing matches “${q}”`}
            description={
              filter === 'documents'
                ? `${live.messages.filter((m) => m.mediaType === 'document').length} documents are in the loaded messages. Try a different search.`
                : 'Try another query pill, turn off Cited only, or broaden the chat/window scope.'
            }
            action={
              <button
                type="button"
                onClick={() => {
                  setFilter('all');
                  setChat('all');
                  setMonth('all');
                  setCitedOnly(false);
                  setQ('OCR');
                }}
                className="text-sm font-medium text-primary-ink hover:underline"
              >
                Reset to “OCR”
              </button>
            }
          />
        </Card>
      ) : (
        <div className="mt-4 space-y-5">
          {visibleMessages.length > 0 && (
            <div>
              <CardLabel className="mb-2.5">Messages &amp; media ({visibleMessages.length})</CardLabel>
              <Card className="overflow-hidden">
                <ul className="divide-y divide-line">
                  {visibleMessages.map(({ m }, idx) => {
                    const p = PARTICIPANT_MAP.get(m.senderId);
                    const cited = live.cited[m.gid] ?? [];
                    const first = cited[0];
                    const isFocused = idx === activeMsgIdx;
                    return (
                      <li
                        key={m.gid}
                        onMouseEnter={() => setSelIdx(idx)}
                        onClick={() => openExhibit(m.gid, { code: first?.code, variant: 'drawer' })}
                        className={cn(
                          'group flex cursor-pointer items-start gap-4 px-6 py-4 transition-colors',
                          isFocused ? 'bg-primary-soft/35' : 'hover:bg-card-2/60',
                        )}
                      >
                        <ParticipantAvatar id={m.senderId} size={36} />
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px]">
                            <span className="font-semibold text-ink">
                              <Highlight text={p?.name ?? 'Unknown'} query={q} />
                            </span>
                            <span className="text-ink-3">in group chat</span>
                            <span className="text-ink-3">·</span>
                            <span className="text-ink-3">{fmtDay(m.day, false)} · {m.time}</span>
                            <Badge tone="soft">{kindLabel(m)}</Badge>
                          </div>
                          <div className="mt-1 text-[15px] leading-relaxed text-ink">
                            {m.body ? (
                              <span className="whitespace-pre-wrap"><Highlight text={m.body} query={q} /></span>
                            ) : (
                              <span className="text-ink-2">
                                {kindLabel(m)} attachment · <span className="font-medium text-ink"><Highlight text={m.filename} query={q} /></span> · {fmtBytes(m.fileLength)} — {mediaStateLabel(m)}
                              </span>
                            )}
                          </div>
                          <div className="mt-2 flex flex-wrap items-center gap-5 text-[13px]">
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                navigate('chats', { chat: m.chatId, msg: m.gid });
                              }}
                              className="inline-flex items-center gap-1.5 font-medium text-ink-2 hover:text-primary-ink"
                            >
                              <MessageCircle size={13} className="text-primary" /> View in chat
                            </button>
                            {first && (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  navigate('digests', { month: first.digest, sec: first.section });
                                }}
                                className="inline-flex items-center gap-1.5 font-medium text-ink-2 hover:text-primary-ink"
                              >
                                <BookOpen size={13} className="text-primary" /> {first.digest === 'nov' ? 'November' : 'December'} digest
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                openExhibit(m.gid, { code: first?.code, variant: 'drawer' });
                              }}
                              className="font-mono text-xs text-ink-3 hover:text-primary-ink"
                            >
                              Exhibit {m.gid}{first ? ` · ${first.code}` : ''}
                            </button>
                          </div>
                        </div>
                        <ArrowUpRight size={16} className={cn('mt-1 shrink-0 transition-colors', isFocused ? 'text-primary' : 'text-ink-3 group-hover:text-primary')} />
                      </li>
                    );
                  })}
                </ul>
              </Card>
            </div>
          )}

          {visibleSections.length > 0 && (
            <div>
              <CardLabel className="mb-2.5">Digest sections ({visibleSections.length})</CardLabel>
              <Card className="overflow-hidden">
                <ul className="divide-y divide-line">
                  {visibleSections.map((x, i) => (
                    <li
                      key={i}
                      onClick={() => navigate('digests', { month: x.period === '2026-11' ? 'nov' : 'dec', sec: x.no })}
                      className="group flex cursor-pointer items-start gap-4 px-6 py-4 transition-colors hover:bg-card-2/60"
                    >
                      <span className={cn('mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg', x.period === '2026-11' ? 'bg-primary-soft text-primary-ink' : 'border border-line bg-card-2 text-ink-2')}>
                        <BookOpen size={16} />
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2 text-[13px]">
                          <span className="font-semibold text-ink">{x.digestLabel}</span>
                          <Badge tone="muted">{x.no} {x.title}</Badge>
                          <Badge tone="soft">{x.citations} citations</Badge>
                        </div>
                        <div className="mt-1 text-[15px] leading-relaxed text-ink">
                          <Highlight text={x.title} query={q} />
                        </div>
                      </div>
                      <ArrowUpRight size={16} className="mt-1 shrink-0 text-ink-3 transition-colors group-hover:text-primary" />
                    </li>
                  ))}
                </ul>
              </Card>
            </div>
          )}

          {visibleLog.length > 0 && (
            <div>
              <CardLabel className="mb-2.5">Ops log ({visibleLog.length})</CardLabel>
              <Card className="overflow-hidden">
                <ul className="divide-y divide-line">
                  {visibleLog.map((l) => (
                    <li key={l.id} onClick={() => navigate('sync')} className="group flex cursor-pointer items-center gap-4 px-6 py-3 transition-colors hover:bg-card-2/60">
                      <span className={cn('h-2 w-2 shrink-0 rounded-full', l.tone === 'ok' ? 'bg-ok' : l.tone === 'warn' ? 'bg-warn' : 'bg-ink-3')} />
                      <div className="min-w-0 flex-1 text-[14px] text-ink">
                        <Highlight text={`${l.title} — ${l.detail}`} query={q} />
                      </div>
                      <span className="font-mono text-[11px] tabular text-ink-3">
                        {fmtDay(l.day, false)} · {l.time}
                      </span>
                    </li>
                  ))}
                </ul>
              </Card>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
