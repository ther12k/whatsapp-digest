import { useEffect, useMemo, useState } from 'react';
import { ArrowLeft, ArrowUp, CalendarDays, Copy, Download, FileCode2, History, Info, Layers, Lock, MessageCircle, RefreshCw } from 'lucide-react';
import { cn } from '@/utils/cn';
import { navigate } from '@/lib/router';
import { useStore } from '@/lib/store';
import { useUI, type ExhibitSibling } from '@/lib/ui';
import { PageHeader } from '@/components/layout/Topbar';
import { Badge, Button, Card, CardLabel, Segmented, Switch } from '@/components/ui/primitives';
import { Drawer, Note } from '@/components/ui/overlay';
import { CoverageGrid } from '@/components/shared/Charts';
import { DigestRich } from '@/components/shared/DigestText';
import {
  digestBanner,
  digestCitationCount,
  digestFromApi,
  digestMarkdown,
  type Digest,
  type DigestId,
} from '@/data';
import { useLive } from '@/lib/live';
import { api, type ApiDigestGeneration, type ApiDigestMonth } from '@/lib/api';
import { fmtDayShort } from '@/lib/utils';

export function Digests({ params }: { params: Record<string, string> }) {
  const store = useStore();
  const live = useLive();
  const MESSAGE_INDEX = live.messageIndex;
  const PARTICIPANT_MAP = live.participantMap;
  const perDay = live.perDay;
  const { toast, openExhibit, paletteOpen, notesOpen, exhibit } = useUI();
  const [view, setView] = useState<'list' | 'reader'>(params.month ? 'reader' : 'list');
  const [id, setId] = useState<DigestId>(params.month === 'nov' ? 'nov' : 'dec');
  // Both readers are the M2MPD chat's months by default; the API tells us
  // which chat/month rows exist, and the reader renders only what is
  // stored. A month with no window is "not generated" — never a summary.
  const period = id === 'nov' ? '2026-11' : '2026-12';
  const monthApi = useMemo(() => {
    const rows = live.digestsApi?.months ?? [];
    const group = live.chats.find((c) => c.kind === 'group');
    const byGroup = rows.find((m) => m.period === period && m.chat_jid === live.chatJidById.get(group?.id ?? ''));
    return byGroup ?? rows.find((m) => m.period === period) ?? null;
  }, [live.digestsApi, live.chats, live.chatJidById, period]);
  const storedDays = useMemo(
    () => live.perDay(period as '2026-11' | '2026-12').map((x) => Number(x.day.slice(-2))),
    [live.perDay, period],
  );
  const d = useMemo<Digest | null>(
    () =>
      monthApi
        ? digestFromApi(id, monthApi, live.digestDetail, {
            counts: Object.fromEntries(live.perDay(period as '2026-11' | '2026-12').map((x) => [x.day, x.count])),
            storedDays,
          })
        : null,
    [monthApi, live.digestDetail, live.perDay, storedDays, id, period],
  );
  // Load the stored window body when the reader opens on a month that has one.
  useEffect(() => {
    if (view !== 'reader') return;
    void live.loadDigest(monthApi?.window_id ?? null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, monthApi?.window_id]);
  const [history, setHistory] = useState(false);
  const [mdOpen, setMdOpen] = useState(false);
  const [mdBodies, setMdBodies] = useState(store.saved.exportIncludesBodies);
  const [active, setActive] = useState('01');
  const counts = useMemo(() => Object.fromEntries(perDay(id === 'nov' ? '2026-11' : '2026-12').map((x) => [x.day, x.count])), [id]);

  useEffect(() => {
    setMdBodies(store.saved.exportIncludesBodies);
  }, [store.saved.exportIncludesBodies]);

  // All citations in reading order for ←/→ stepping inside ExhibitHost.
  const allExhibits = useMemo<ExhibitSibling[]>(
    () =>
      (d?.sections ?? []).flatMap((s) =>
        s.citations.map((c) => ({
          code: c.code,
          gid: c.gid,
          section: `${s.no} ${s.title}`,
        })),
      ),
    [d],
  );

  // Keep the reader in sync with the URL (month / view / section deep links), even on hash-only navigation.
  useEffect(() => {
    if (params.view === 'list') setView('list');
    else if (params.month) {
      setId(params.month === 'nov' ? 'nov' : 'dec');
      setView('reader');
    }
  }, [params]);

  const sec = params.sec ?? '';
  useEffect(() => {
    if (view !== 'reader' || !sec) return;
    const t = window.setTimeout(() => document.getElementById('sec-' + sec)?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 140);
    return () => window.clearTimeout(t);
  }, [params, view, id]);

  useEffect(() => {
    if (view !== 'reader') return;
    const els = (d?.sections ?? []).map((s) => document.getElementById('sec-' + s.no)).filter((x): x is HTMLElement => !!x);
    if (!els.length) return;
    const io = new IntersectionObserver(
      (entries) => {
        const vis = entries.filter((e) => e.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
        if (vis[0]) setActive(vis[0].target.id.slice(4));
      },
      { rootMargin: '-72px 0px -55% 0px' },
    );
    els.forEach((el) => io.observe(el));
    return () => io.disconnect();
  }, [d, view]);

  // Keyboard j / k section stepping when reading a digest.
  useEffect(() => {
    if (view !== 'reader' || history || mdOpen || paletteOpen || notesOpen || !!exhibit) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const el = e.target as HTMLElement | null;
      const tag = el?.tagName?.toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
      if (e.key === 'j' || e.key === 'k') {
        e.preventDefault();
        const list = d?.sections ?? [];
        const idx = list.findIndex((s) => s.no === active);
        const nextIdx = e.key === 'j' ? Math.min(list.length - 1, idx + 1) : Math.max(0, idx - 1);
        const target = list[nextIdx];
        if (target) {
          setActive(target.no);
          document.getElementById('sec-' + target.no)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [view, history, mdOpen, paletteOpen, notesOpen, exhibit, active, d]);

  // Preview text mirrors the server builder from the loaded detail, so what
  // you copy matches what the download contains. The download itself is
  // built server-side (masked, same rules as every export).
  const previewMd = (includeBodies: boolean): string =>
    d
      ? digestMarkdown(
          d,
          (gid) => MESSAGE_INDEX.get(gid),
          (m) => PARTICIPANT_MAP.get(m.senderId)?.name ?? 'Unknown',
          { includeBodies, timezone: store.saved.timezone, banner: digestBanner(d.sections.length > 0) },
        )
      : '';

  const downloadMd = async (includeBodies = store.saved.exportIncludesBodies) => {
    if (!d?.windowId) {
      toast('No digest to export', 'No summary has been generated for this month.');
      return;
    }
    try {
      const name = await api.digestMarkdown(d.windowId, includeBodies);
      toast('Markdown exported', name);
    } catch (err) {
      toast('Export failed', err instanceof Error ? err.message : 'Could not reach the server.');
    }
  };

  const copyMd = (includeBodies = store.saved.exportIncludesBodies) => {
    const md = previewMd(includeBodies);
    if (!md) {
      toast('No digest to copy', 'No summary has been generated for this month.');
      return;
    }
    navigator.clipboard
      ?.writeText(md)
      .then(() => toast('Markdown copied', `${d?.month} ${d?.year} · ${d?.version}`))
      .catch(() => toast('Clipboard unavailable', 'Use Download .md to save'));
  };

  if (view === 'list') {
    return (
      <ListView
        months={live.digestsApi?.months ?? []}
        generation={live.digestsApi?.generation ?? null}
        tz={store.saved.timezone}
        onOpen={(m) => navigate('digests', { month: m })}
      />
    );
  }
  const generation = live.digestsApi?.generation ?? null;
  if (!d || d.sections.length === 0) {
    return (
      <div className="space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <Button icon={<ArrowLeft size={14} />} onClick={() => navigate('digests', { view: 'list' })}>All digests</Button>
          <Segmented
            value={id}
            onChange={(v) => navigate('digests', { month: v })}
            items={[{ value: 'nov', label: 'Nov 2026' }, { value: 'dec', label: 'Dec 2026' }]}
          />
        </div>
        <Card className="p-7">
          <CardLabel>{d ? `${d.month} ${d.year}` : period}</CardLabel>
          <h1 className="mt-3 font-serif text-3xl font-semibold">Digest not yet generated</h1>
          <p className="mt-3 text-sm text-ink-2">
            {monthApi?.message_count ?? 0} stored messages in this month{monthApi?.chat_name ? ` (${monthApi.chat_name})` : ''}. No model summary exists for this month yet, so there is nothing to read here.
          </p>
          {live.digestDetailError && <p className="mt-2 text-sm text-bad">{live.digestDetailError}</p>}
          <GeneratePanel
            month={monthApi}
            generation={generation}
            busy={live.digestBusy}
            onGenerate={async () => {
              if (!monthApi) return;
              try {
                await live.generateDigest(monthApi.chat_jid, monthApi.period);
                const after = live.digestsApi?.months.find((m) => m.chat_jid === monthApi.chat_jid && m.period === monthApi.period);
                const last = live.digestsApi?.generation.last_run;
                toast(
                  after?.window_id ? 'Digest generated' : 'No digest stored',
                  after?.window_id
                    ? `${after.sections} section(s) · ${after.citations} citation(s) · ${after.model ?? 'model not recorded'}`
                    : last?.error ?? after?.blocked_reason ?? 'The run did not store a digest.',
                );
              } catch (err) {
                toast('Generation failed', err instanceof Error ? err.message : 'Could not reach the server.');
              }
            }}
          />
          <p className="mt-3 text-sm text-ink-3">A month export is still available on the digests list; review it before sharing.</p>
        </Card>
      </div>
    );
  }
  return (
    <Reader
      d={d} tz={store.saved.timezone}
      weekStartsOn={store.saved.weekStartsOn} active={active} setActive={setActive}
      counts={counts} history={history} setHistory={setHistory} mdOpen={mdOpen} setMdOpen={setMdOpen}
      mdBodies={mdBodies} setMdBodies={setMdBodies} mdPreview={previewMd(mdBodies)}
      generation={generation} busy={live.digestBusy}
      onSwitch={(m) => navigate('digests', { month: m })} onBack={() => navigate('digests', { view: 'list' })}
      onExport={() => void downloadMd()} onDownloadPreview={() => void downloadMd(mdBodies)} onCopyPreview={() => copyMd(mdBodies)}
      onRebuild={async () => {
        try {
          await live.generateDigest(d.chatJid, d.period);
          const after = live.digestsApi?.generation.last_run;
          toast(
            after?.status === 'succeeded' ? 'Digest rebuilt' : 'Rebuild did not store a digest',
            after?.status === 'succeeded'
              ? `${d.period} · version ${d.version} · ${after.model ?? 'model not recorded'}`
              : after?.error ?? 'The run failed.',
          );
        } catch (err) {
          toast('Rebuild failed', err instanceof Error ? err.message : 'Could not reach the server.');
        }
      }}
      onCite={(gid, code) => openExhibit(gid, { code, digestLabel: `${d.month} ${d.year}`, siblings: allExhibits })}
    />
  );
}

/** Generation controls for a month with no stored digest. Every state is
 *  spelled out: what would be called, and what blocks it. */
function GeneratePanel({
  month,
  generation,
  busy,
  onGenerate,
}: {
  month: { chat_jid: string; chat_name: string | null; period: string; message_count: number; can_generate: boolean; blocked_reason: string | null } | null | undefined;
  generation: { configured: boolean; problem: string | null; primary: string; submodel: string; fallbacks: string[]; api_key_present: boolean; base_url: string; running: boolean } | null;
  busy: boolean;
  onGenerate: () => Promise<void>;
}) {
  if (!month) return null;
  const blocked = month.blocked_reason ?? generation?.problem ?? null;
  const ready = month.can_generate && !!generation?.configured;
  return (
    <div className="mt-5 rounded-xl border border-line bg-card-2/70 p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="text-[13px] font-semibold text-ink">Generate this digest</div>
          <div className="mt-1 text-xs leading-relaxed text-ink-2">
            {generation
              ? `Orchestrator: ${generation.primary || 'none'}${generation.submodel ? ` · submodel: ${generation.submodel}` : ''}${generation.fallbacks.length ? ` · fallback: ${generation.fallbacks.join(', ')}` : ''}`
              : 'Generation settings not loaded.'}
          </div>
          {generation && (
            <div className="mt-1 text-xs text-ink-3">
              {generation.api_key_present ? 'API key present in the server environment.' : 'No API key in the server environment.'} {generation.base_url ? `Endpoint: ${generation.base_url}` : ''}
            </div>
          )}
          {blocked && <div className="mt-2 rounded-lg border border-warn/40 bg-warn/10 px-2.5 py-1.5 text-xs text-ink-2">{blocked}</div>}
        </div>
        <Button
          variant="primary"
          icon={<RefreshCw size={14} />}
          disabled={!ready || busy || generation?.running}
          title={!ready ? blocked ?? 'Generation is not ready' : 'Run the configured model over this month'}
          onClick={() => void onGenerate()}
        >
          {busy || generation?.running ? 'Generating…' : `Generate ${month.period}`}
        </Button>
      </div>
      <p className="mt-2 text-[11px] leading-relaxed text-ink-3">
        {month.message_count} stored message(s) will be sent to the endpoint above. Nothing is stored unless the model answers with a cited summary.
      </p>
    </div>
  );
}

/* ---------------- List ---------------- */
function ListView({
  months,
  generation,
  tz,
  onOpen,
}: {
  months: ApiDigestMonth[];
  generation: ApiDigestGeneration | null;
  tz: string;
  onOpen: (id: DigestId) => void;
}) {
  const live = useLive();
  const { toast } = useUI();
  const [exportFormat, setExportFormat] = useState<'json' | 'md'>('md');
  const [exportBusy, setExportBusy] = useState(false);
  const exportMonth = async (yyyymm: string) => {
    setExportBusy(true);
    try {
      const name = await api.exportMonth(yyyymm, exportFormat);
      toast('Export downloaded', name);
    } catch (err) {
      toast('Export failed', err instanceof Error ? err.message : 'Could not reach the server.');
    } finally {
      setExportBusy(false);
    }
  };
  const cards = (['nov', 'dec'] as DigestId[]).map((id) => {
    const period = id === 'nov' ? '2026-11' : '2026-12';
    const groupJid = live.chatJidById.get(live.chats.find((c) => c.kind === 'group')?.id ?? '');
    const row = months.find((m) => m.period === period && m.chat_jid === groupJid) ?? months.find((m) => m.period === period);
    return { id, period, row };
  });
  const anyDigest = months.some((m) => m.sections > 0);
  return (
    <div>
      <PageHeader
        file="03 / Monthly readers"
        title="Digests"
        subtitle={anyDigest ? 'Monthly digests generated from the stored messages.' : 'Monthly digests and message exports. No digest has been generated yet.'}
      />
      <div className="grid grid-cols-2 gap-5">
        {cards.map(({ id, period, row }) => {
          const hasDigest = !!row?.window_id;
          const month = row ? monthNameOf(row.period) : monthNameOf(period);
          const year = period.slice(0, 4);
          const chatLabel = row?.chat_name ?? 'M2MPD Team';
          return (
            <Card key={id} className="ledger-pad relative overflow-hidden border-primary/20 bg-gradient-to-br from-hero-a to-hero-b p-7">
              <div className="hero-grid absolute inset-0 opacity-60" />
              <div className="relative">
                <div className="flex items-start justify-between">
                  <CardLabel className="text-primary-ink">{id === 'nov' ? 'Past month' : 'Current month'}</CardLabel>
                  {id === 'nov' ? (
                    hasDigest ? <span className="stamp text-[18px]">Sealed</span> : <Badge tone="muted">not generated</Badge>
                  ) : (
                    <Badge tone="ok" dot pulse>open</Badge>
                  )}
                </div>
                <h2 className="mt-3 font-serif text-[30px] font-semibold leading-tight tracking-tight text-ink">
                  {month} <em className="font-normal text-primary-ink">{year}</em>
                </h2>
                <p className="mt-2 text-[14px] leading-relaxed text-ink-2">
                  {hasDigest
                    ? `${chatLabel} · ${row!.sections} section(s) citing ${row!.citations} stored message(s), written by ${row!.model ?? 'an unrecorded model'}` +
                      // A chunked month's facts came from chunk summaries that
                      // another model may have written; say so rather than
                      // attributing the whole digest to the synthesis model.
                      (row!.chunk_summaries > 0
                        ? ` from ${row!.chunk_summaries} chunk summaries written by ${row!.chunk_models.join(', ') || 'an unrecorded model'}.`
                        : '.')
                    : `No digest has been generated for ${chatLabel} in ${period}.`}
                </p>
                <div className="mt-4 flex flex-wrap gap-1.5">
                  <Badge tone="outline" className="bg-card/70">digest {hasDigest ? `v${row!.version ?? 1} · ${row!.sections} section${row!.sections === 1 ? '' : 's'}` : 'not generated'}</Badge>
                  <Badge tone="outline" className="bg-card/70">{row?.message_count ?? 0} messages</Badge>
                  <Badge tone="outline" className="bg-card/70">{tz}</Badge>
                  <Badge tone="outline" className="bg-card/70">server: {row?.digest_ui_label ?? 'Not yet generated'}</Badge>
                </div>
                <div className="mt-5 flex items-center justify-between">
                  <span className="text-xs text-ink-2">{hasDigest ? `Generated ${String(row!.generated_at).slice(0, 10)}` : 'Nothing to read yet'}</span>
                  <Button variant={id === 'nov' ? 'ink' : 'primary'} iconRight={<ArrowLeft size={14} className="rotate-180" />} onClick={() => onOpen(id)}>
                    {hasDigest ? 'Open reader' : 'Open month'}
                  </Button>
                </div>
              </div>
            </Card>
          );
        })}
      </div>
      {generation && (
        <Card className="mt-5 flex flex-wrap items-center gap-2 p-5 text-[13px] leading-relaxed text-ink-2">
          <span className="font-medium text-ink">Generation</span>
          <Badge tone={generation.configured ? 'ok' : 'muted'}>{generation.configured ? 'ready' : 'not configured'}</Badge>
          <span>
            {generation.configured
              ? `${generation.primary}${generation.submodel ? ` · submodel ${generation.submodel}` : ''}${generation.fallbacks.length ? ` · fallback ${generation.fallbacks.join(', ')}` : ''} via ${generation.base_url}`
              : generation.problem}
          </span>
          {generation.last_run && (
            <span className="text-ink-3">
              · last run {generation.last_run.status} ({generation.last_run.period ?? '—'}, {generation.last_run.model ?? 'no model recorded'})
            </span>
          )}
        </Card>
      )}
      <Card className="mt-5 flex flex-wrap items-center gap-3 p-5">
        <Download size={18} className="mt-0.5 shrink-0 text-primary" />
        <div className="min-w-0 flex-1 text-[13px] leading-relaxed text-ink-2">
          <span className="font-medium text-ink">Export a month</span> — the full stored month from history.db as JSON or
          Markdown (passcodes/tokens masked as <span className="code">[REDACTED]</span>, sender JIDs hashed). The same
          export lives in Settings → Export &amp; backup, with per-chat exports and the database backup download.
        </div>
        <Segmented
          size="sm"
          value={exportFormat}
          onChange={(v) => setExportFormat(v as 'json' | 'md')}
          items={[
            { value: 'json', label: 'JSON' },
            { value: 'md', label: 'Markdown' },
          ]}
        />
        <Button size="sm" variant="primary" icon={<Download size={13} />} disabled={exportBusy} onClick={() => exportMonth('202611')}>
          November 2026
        </Button>
        <Button size="sm" variant="primary" icon={<Download size={13} />} disabled={exportBusy} onClick={() => exportMonth('202612')}>
          December 2026
        </Button>
      </Card>
      <Card className="mt-5 flex items-start gap-3 p-5">
        <Layers size={18} className="mt-0.5 text-primary" />
        <div className="text-[13px] leading-relaxed text-ink-2">
          {anyDigest
            ? 'Every section of a stored digest cites exhibits that resolve to real stored messages; clicking an exhibit opens that exact message in Chats.'
            : 'A digest is generated on request from the stored messages and is labelled with the model that wrote it. No model summary exists for either month yet.'}
        </div>
      </Card>
    </div>
  );
}

function monthNameOf(period: string): string {
  const names = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  return names[Number(period.slice(5, 7)) - 1] ?? period;
}

/* ---------------- Reader ---------------- */
function Reader(props: {
  d: Digest;
  tz: string;
  weekStartsOn: string;
  generation: ApiDigestGeneration | null;
  busy: boolean;
  active: string;
  setActive: (s: string) => void;
  counts: Record<string, number>;
  history: boolean;
  setHistory: (v: boolean) => void;
  mdOpen: boolean;
  setMdOpen: (v: boolean) => void;
  mdBodies: boolean;
  setMdBodies: (v: boolean) => void;
  mdPreview: string;
  onSwitch: (id: DigestId) => void;
  onBack: () => void;
  onExport: () => void;
  onDownloadPreview: () => void;
  onCopyPreview: () => void;
  onRebuild: () => void;
  onCite: (gid: string, code: string) => void;
}) {
  const {
    d,
    tz,
    weekStartsOn,
    generation,
    busy,
    active,
    setActive,
    counts,
    history,
    setHistory,
    mdOpen,
    setMdOpen,
    mdBodies,
    setMdBodies,
    mdPreview,
    onSwitch,
    onBack,
    onExport,
    onDownloadPreview,
    onCopyPreview,
    onRebuild,
    onCite,
  } = props;
  const live = useLive();
  const sealed = d.status === 'sealed';
  const onFile = d.messageCount;
  const jump = (no: string) => {
    setActive(no);
    document.getElementById('sec-' + no)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  // No invented version history: the store holds one row per window, so
  // this shows that row and nothing else.
  const versions = useMemo(
    () =>
      d.generatedAt
        ? [
            {
              version: d.version,
              at: d.generatedAt.slice(0, 16).replace('T', ' '),
              note: `${d.sections.length} section(s) · ${d.citationCount} citation(s) · ${d.messageCount} input message(s)`,
              model: d.model ?? 'not recorded',
              provider: d.provider ?? 'not recorded',
              current: true,
            },
          ]
        : [],
    [d],
  );

  const toTop = () => document.querySelector('main')?.scrollTo({ top: 0, behavior: 'smooth' });

  return (
    <div className="space-y-5">
      <ReadingProgress onTop={toTop} />
      <div className="no-print flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-4">
          <button type="button" onClick={onBack} className="inline-flex items-center gap-1.5 text-sm text-ink-2 transition-colors hover:text-ink">
            <ArrowLeft size={15} /> All digests
          </button>
          <Segmented
            value={d.id}
            onChange={onSwitch}
            items={[
              {
                value: 'nov',
                label: (
                  <span className="inline-flex items-center gap-1.5">
                    <span>Nov 2026</span>
                    <span className="text-xs font-normal text-ink-3">Closed</span>
                  </span>
                ),
              },
              {
                value: 'dec',
                label: (
                  <span className="inline-flex items-center gap-1.5">
                    <span>Dec 2026</span>
                    <span className="text-xs font-normal text-ok">Open</span>
                  </span>
                ),
              },
            ]}
          />
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button icon={<MessageCircle size={14} />} onClick={() => navigate('chats', { chat: 'm2mpd', month: d.id === 'nov' ? '2026-11' : '2026-12' })}>
            Open chat
          </Button>
          <div className="inline-flex items-center">
            <Button icon={<Download size={14} />} onClick={onExport} className="rounded-r-none border-r-0">
              Export Markdown
            </Button>
            <Button
              icon={<FileCode2 size={14} />}
              onClick={() => setMdOpen(true)}
              title="Preview & configure Markdown export"
              aria-label="Preview Markdown"
              className="rounded-l-none px-2.5"
            />
          </div>
          <Button icon={<History size={14} />} onClick={() => setHistory(true)}>
            Version history
          </Button>
          <Button variant="primary" icon={<RefreshCw size={14} />} disabled={sealed} title={sealed ? 'Sealed digests are immutable' : 'Rebuild the open digest from stored messages'} onClick={onRebuild}>
            {sealed ? 'Closed month' : 'Rebuild'}
          </Button>
        </div>
      </div>

      {/* Hero */}
      <div className="ledger-pad relative overflow-hidden rounded-2xl border border-primary/25 bg-gradient-to-br from-hero-a to-hero-b p-7">
        <div className="hero-grid absolute inset-0 opacity-60" />
        {sealed && (
          <div className="absolute right-10 top-7 text-center">
            <div className="stamp">Sealed</div>
            <div className="mono-label mt-2 text-bad">{d.sealedAt} · {d.version} · reconciled</div>
          </div>
        )}
        <div className="relative">
          <div className="mono-label flex flex-wrap items-center gap-2 text-primary-ink">
            <span>Case file</span><span>/</span>
            <span className="inline-flex items-center gap-1.5">
              {!sealed && <span className="dot-pulse h-1.5 w-1.5 rounded-full bg-primary" />}
              {sealed ? 'Closed month' : 'Open month'}
            </span>
          </div>
          <h2 className="mt-3 font-serif text-[36px] font-semibold leading-tight tracking-tight text-ink">
            {d.month} <em className="font-normal text-primary-ink">{d.year}</em>
          </h2>
          <p className="mt-3 max-w-[650px] text-[15px] leading-relaxed text-ink-2">{d.summary}</p>
          <div className="mt-5 flex flex-wrap items-center gap-2">
            <Badge tone={sealed ? 'soft' : 'ok'} dot pulse={!sealed}>
              {sealed ? 'sealed' : 'open'}
            </Badge>
            <Badge tone="outline" className="bg-card/65">{tz}</Badge>
            <Badge tone="outline" className="bg-card/65">{d.model ?? 'model not recorded'}</Badge>
            <Badge tone="outline" className="bg-card/65">{d.version}</Badge>
            <Badge tone="outline" className="bg-card/65">{digestCitationCount(d)} exhibits</Badge>
            {(busy || generation?.running) && <Badge tone="outline" className="bg-card/65">generating…</Badge>}
          </div>
        </div>
      </div>

      {/* Meta strip */}
      <Card className="grid grid-cols-5 divide-x divide-line overflow-hidden">
        <Cell label={`Window · ${tz}`} value={d.windowRange} />
        <Cell label="Messages in index" value={`${onFile} stored`} sub={`${d.citationCount} cited by this digest`} />
        <Cell label="Coverage starts" value={d.coverageStarts} />
        <Cell
          label="Digest status"
          value={sealed ? 'Sealed' : 'Open'}
          sub={
            d.model
              ? `synthesised by ${d.model}` +
                (d.chunkSummaries > 0
                  ? ` from ${d.chunkSummaries} chunk summaries by ${d.chunkModels.join(', ') || 'an unrecorded model'}`
                  : '')
              : 'no model recorded'
          }
        />
        <Cell label="Last rebuilt" value={d.lastRebuilt} sub={d.provider ? `provider ${d.provider}` : 'provenance not recorded'} />
      </Card>

      {/* Stats strip */}
      <Card className="grid grid-cols-4 divide-x divide-line overflow-hidden">
        <Big label="Messages on file" value={d.stats.onFile} sub={d.stats.range} />
        <Big label="Text / media items" value={d.stats.textMedia} sub={d.stats.textMediaSub} />
        <Big label="Participants" value={d.stats.participants} sub={d.stats.participantsSub} />
        <Big label="Coverage gap" value={d.stats.gaps} sub={d.stats.gapsSub} />
      </Card>

      <div role="note" className="flex items-start gap-3 rounded-2xl border border-warn/40 bg-warn/10 px-5 py-4 text-[14px] leading-relaxed text-ink-2">
        <Info size={17} className="mt-0.5 shrink-0 text-warn" />
        <span><span className="font-semibold text-ink">{digestBanner(true)}</span> Open an exhibit to read the cited message in Chats.</span>
      </div>

      <div className="grid grid-cols-12 items-start gap-5">
        <div className="no-print sticky top-6 col-span-2">
          <div className="mb-2 flex items-center justify-between">
            <CardLabel>Jump to section</CardLabel>
            <span className="font-mono text-[10px] text-ink-3" title="Press j / k to step sections">j/k</span>
          </div>
          <ul className="space-y-0.5">
            {d.sections.map((s) => {
              const on = active === s.no;
              return (
                <li key={s.no}>
                  <button
                    type="button"
                    onClick={() => jump(s.no)}
                    className={cn(
                      'group flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[13px] transition-colors',
                      on ? 'bg-primary-soft font-medium text-primary-ink' : 'text-ink-2 hover:bg-card-2',
                    )}
                  >
                    <span className="font-mono text-[11px] text-ink-3">{s.no}</span>
                    <span className="flex-1 truncate">{s.title}</span>
                    <span className={cn('font-mono text-[10px] tabular transition-opacity', on ? 'text-primary-ink opacity-100' : 'text-ink-3 opacity-0 group-hover:opacity-100')}>
                      {s.citations.length}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        </div>

        <div className="col-span-7 space-y-4">
          {d.sections.map((s) => (
            <Card key={s.no} id={'sec-' + s.no} className="ledger-pad scroll-mt-4 p-6">
              <div className="flex items-center justify-between border-b border-line pb-4">
                <div className="flex items-center gap-3">
                  <span className="flex h-7 w-9 items-center justify-center rounded-md bg-primary-soft font-mono text-[11px] font-medium text-primary-ink">{s.no}</span>
                  <h3 className="text-lg font-semibold text-ink">{s.title}</h3>
                </div>
                <span className="mono-label">{s.citations.length} {s.citations.length === 1 ? 'citation' : 'citations'}</span>
              </div>
              <div className="mt-4 space-y-3 text-[15px] leading-relaxed text-ink-2">
                {s.paragraphs?.map((p, i) => (
                  <p key={i}>
                    <DigestRich text={p} citations={s.citations} onCite={(code) => { const c = s.citations.find((x) => x.code === code); if (c) onCite(c.gid, code); }} />
                  </p>
                ))}
                {s.bullets && (
                  <ul className="space-y-2.5">
                    {s.bullets.map((b, i) => (
                      <li key={i} className="flex gap-3">
                        <span className="mt-[11px] h-1.5 w-1.5 shrink-0 rounded-full bg-primary" />
                        <span>
                          <DigestRich text={b} citations={s.citations} onCite={(code) => { const c = s.citations.find((x) => x.code === code); if (c) onCite(c.gid, code); }} />
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              {s.citations.length > 0 && (
                <div className="mt-5 flex flex-wrap items-center gap-1.5 border-t border-line/70 pt-3">
                  <span className="mono-label mr-1 text-[10px]">Exhibits</span>
                  {s.citations.map((cit) => {
                    const m = live.messageIndex.get(cit.gid);
                    return (
                      <button
                        key={cit.code}
                        type="button"
                        onClick={() => onCite(cit.gid, cit.code)}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-card-2/80 px-2 py-0.5 font-mono text-[11px] text-ink-2 transition-colors hover:border-primary/40 hover:bg-primary-soft/60 hover:text-primary-ink"
                      >
                        <span className="font-medium text-primary-ink">{cit.code}</span>
                        <span className="text-ink-3">· {cit.gid}{m ? ` (${fmtDayShort(m.day)})` : ''}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </Card>
          ))}
        </div>

        <div className="sticky top-6 col-span-3 space-y-4">
          <Card className="p-5">
            <div className="flex items-center justify-between">
              <CardLabel>Coverage</CardLabel>
              <CalendarDays size={14} className="text-ink-3" />
            </div>
            <div className="mt-2 flex items-baseline gap-1.5">
              <span className="text-[28px] font-semibold leading-none tabular text-ink">{d.coverage.storedDays}</span>
              <span className="text-sm text-ink-3">/ {d.coverage.daysInMonth} days</span>
            </div>
            <div className="mt-3">
              <CoverageGrid
                digest={d}
                counts={counts}
                weekStartsOn={weekStartsOn}
                onSelectDay={(day) => navigate('chats', { chat: 'm2mpd', day })}
                onSelectGap={() => navigate('chats', { chat: 'm2mpd', gap: 'nov' })}
              />
            </div>
            <div className="mt-3 space-y-1.5 text-xs text-ink-2">
              <Legend className="border-primary/45 bg-primary/75" label="Stored & digested" />
              {d.coverage.gapDays.length > 0 && <Legend className="border-bad/45 bg-bad/16" label="Coverage gap · never inferred" />}
              <Legend className="border-line bg-card-2" label="Outside open window" />
            </div>
            <div className="mt-4 flex items-center justify-between border-t border-line pt-3">
              <span className="mono-label">Window status</span>
              <Badge tone={sealed ? 'soft' : 'ok'} dot pulse={!sealed}>
                {sealed ? 'sealed' : 'open'}
              </Badge>
            </div>
          </Card>
          <Card className="p-5">
            <div className="flex items-center gap-2 text-[13px] font-medium text-ink">
              <Lock size={14} className="text-primary" /> Read-only source
            </div>
            <p className="mt-1.5 text-xs leading-relaxed text-ink-3">Exhibits resolve to messages in the local store. Nothing is sent, paired, or changed on WhatsApp.</p>
          </Card>
          <Note>
            <span className="font-medium text-ink">Real stored messages.</span> All {live.total.all} messages are shown with their real text, sender, and timestamp. {live.media?.counts.downloaded ?? 0} of the {live.total.media} media items have their file stored and openable in the app{live.media && live.media.counts.expired > 0 ? `; ${live.media.counts.expired} expired at the WhatsApp source (manual retry only)` : ''}.
          </Note>
        </div>
      </div>

      {/* Version history drawer with model_provenance */}
      <Drawer open={history} onClose={() => setHistory(false)} title="Version history & provenance" subtitle={`${d.month} ${d.year} · ${d.version} is current`} width={500}>
        <ol className="relative space-y-4 border-l border-line pl-5">
          {(busy || generation?.running) && (
            <li className="relative rounded-xl border border-primary/25 bg-primary-soft/40 p-3.5">
              <span className="spin absolute -left-[27px] top-4 h-3 w-3 rounded-full border-2 border-primary border-t-transparent bg-card" />
              <div className="flex items-center justify-between">
                <span className="font-mono text-sm font-semibold text-ink">rebuilding</span>
                <Badge tone="soft" dot>running</Badge>
              </div>
              <div className="mt-0.5 text-[13px] text-ink-2">A run is in progress · it will replace this open window at version +1</div>
            </li>
          )}
          {versions.map((v) => (
            <li key={v.version} className="relative rounded-xl border border-line bg-card-2/60 p-3.5">
              <span className={cn('absolute -left-[27px] top-4 h-3 w-3 rounded-full border-2 border-card', v.current ? 'bg-primary' : 'bg-line-strong')} />
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="font-mono text-sm font-semibold text-ink">{v.version}</span>
                  {v.current && <Badge tone="soft">current</Badge>}
                </div>
                <span className="text-xs text-ink-3">{v.at}</span>
              </div>
              <div className="mt-1 text-[13px] text-ink-2">{v.note}</div>
              <div className="mt-2.5 flex flex-wrap gap-1.5 border-t border-line/70 pt-2 font-mono text-[10px] text-ink-3">
                <span className="rounded bg-card px-1.5 py-0.5">{v.model} · {v.provider}</span>
                <span className="rounded bg-card px-1.5 py-0.5">{d.messageCount} input messages</span>
                <span className="rounded bg-card px-1.5 py-0.5">{d.citationCount} exhibits</span>
                <span className="rounded bg-card px-1.5 py-0.5">{d.sections.length} sections</span>
              </div>
            </li>
          ))}
        </ol>
        <Note className="mt-6" tone="ok">
          <span className="inline-flex items-center gap-1.5 font-medium"><Info size={13} /> Versions are immutable.</span> Each build records a row in <span className="code">model_provenance</span>; sealed windows never change.
        </Note>
      </Drawer>

      {/* Markdown export & preview drawer */}
      <Drawer
        open={mdOpen}
        onClose={() => setMdOpen(false)}
        title={`Export Markdown · ${d.month} ${d.year}`}
        subtitle={`${d.version} · ${d.sections.length} sections · ${digestCitationCount(d)} exhibits`}
        width={580}
        footer={
          <div className="flex w-full items-center justify-between gap-2">
            <Button variant="ghost" icon={<Copy size={14} />} onClick={onCopyPreview}>
              Copy Markdown
            </Button>
            <div className="flex items-center gap-2">
              <Button onClick={() => setMdOpen(false)}>Close</Button>
              <Button variant="primary" icon={<Download size={14} />} onClick={onDownloadPreview}>
                Download .md
              </Button>
            </div>
          </div>
        }
      >
        <div className="space-y-4">
          <div className="flex items-center justify-between gap-4 rounded-xl border border-line bg-card-2/80 px-4 py-3">
            <div>
              <div className="text-xs font-semibold text-ink">Include verbatim message bodies</div>
              <div className="text-[11px] text-ink-3">
                Controlled by Privacy &amp; data policy. When off, exhibits export by <span className="code">gid</span> + <span className="code">sha</span> only.
              </div>
            </div>
            <Switch checked={mdBodies} onChange={setMdBodies} />
          </div>
          <pre className="code max-h-[62vh] overflow-auto whitespace-pre-wrap rounded-xl border border-line bg-code p-4 text-xs leading-relaxed text-ink-2">
            {mdPreview}
          </pre>
        </div>
      </Drawer>
    </div>
  );
}

function Cell({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="px-5 py-4">
      <div className="mono-label">{label}</div>
      <div className="mt-1.5 text-[15px] font-semibold text-ink">{value}</div>
      {sub && <div className="mt-0.5 text-xs text-ink-3">{sub}</div>}
    </div>
  );
}
function Big({ label, value, sub, title }: { label: string; value: number; sub: string; title?: string }) {
  return (
    <div className="px-6 py-5" title={title}>
      <div className="text-[34px] font-semibold leading-none tabular text-ink">{value}</div>
      <div className="mt-2 text-sm font-medium text-ink">{label}</div>
      <div className="mt-0.5 text-xs text-ink-3">{sub}</div>
    </div>
  );
}
function Legend({ className, label }: { className: string; label: string }) {
  return (
    <div className="flex items-center gap-2">
      <span className={cn('h-3 w-3 rounded-[3px] border', className)} />
      {label}
    </div>
  );
}

/** Thin reading-progress bar under the top bar + a back-to-top button once the reader is scrolled. */
function ReadingProgress({ onTop }: { onTop: () => void }) {
  const [p, setP] = useState(0);
  useEffect(() => {
    const main = document.querySelector('main');
    if (!main) return;
    let raf = 0;
    const on = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        const max = main.scrollHeight - main.clientHeight;
        setP(max > 0 ? Math.min(1, main.scrollTop / max) : 0);
      });
    };
    on();
    main.addEventListener('scroll', on, { passive: true });
    return () => {
      main.removeEventListener('scroll', on);
      cancelAnimationFrame(raf);
    };
  }, []);
  return (
    <>
      <div className="no-print pointer-events-none fixed left-[236px] right-0 top-16 z-30 h-[2.5px]">
        <div className="h-full bg-primary transition-[width] duration-150 ease-out" style={{ width: `${p * 100}%` }} />
      </div>
      <button
        type="button"
        onClick={onTop}
        aria-label="Back to top"
        className={cn(
          'no-print fixed bottom-6 left-[calc(236px+(100vw-236px)/2)] z-30 flex h-10 w-10 -translate-x-1/2 items-center justify-center rounded-full border border-line bg-card text-ink-2 shadow-pop transition-all duration-300 hover:border-line-strong hover:text-primary',
          p > 0.12 ? 'translate-y-0 opacity-100' : 'pointer-events-none translate-y-3 opacity-0',
        )}
      >
        <ArrowUp size={16} />
      </button>
    </>
  );
}
