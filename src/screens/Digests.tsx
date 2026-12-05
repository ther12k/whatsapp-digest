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
  DIGESTS,
  DIGEST_BANNER,
  VERSION_HISTORY,
  digestCitationCount,
  digestMarkdown,
  getDigest,
  type Digest,
  type DigestId,
  type VersionRecord,
} from '@/data';
import { useLive } from '@/lib/live';
import { api } from '@/lib/api';
import { fmtDayShort, shortHash } from '@/lib/utils';

export function Digests({ params }: { params: Record<string, string> }) {
  const store = useStore();
  const live = useLive();
  const MESSAGE_INDEX = live.messageIndex;
  const PARTICIPANT_MAP = live.participantMap;
  const perDay = live.perDay;
  const { toast, openExhibit, paletteOpen, notesOpen, exhibit } = useUI();
  const [view, setView] = useState<'list' | 'reader'>(params.month ? 'reader' : 'list');
  const [id, setId] = useState<DigestId>(params.month === 'nov' ? 'nov' : 'dec');
  const d = useMemo(() => getDigest(id, store.digest), [id, store.digest]);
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
      d.sections.flatMap((s) =>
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
    const els = d.sections.map((s) => document.getElementById('sec-' + s.no)).filter((x): x is HTMLElement => !!x);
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
        const idx = d.sections.findIndex((s) => s.no === active);
        const nextIdx = e.key === 'j' ? Math.min(d.sections.length - 1, idx + 1) : Math.max(0, idx - 1);
        const target = d.sections[nextIdx];
        if (target) {
          setActive(target.no);
          document.getElementById('sec-' + target.no)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [view, history, mdOpen, paletteOpen, notesOpen, exhibit, active, d.sections]);

  const buildMd = (includeBodies = store.saved.exportIncludesBodies) =>
    digestMarkdown(
      d,
      (gid) => MESSAGE_INDEX.get(gid),
      (m) => PARTICIPANT_MAP.get(m.senderId)?.name ?? 'Unknown',
      {
        includeBodies,
        timezone: store.saved.timezone,
        modelVersion: store.saved.modelVersion,
      },
    );

  const downloadMd = (includeBodies = store.saved.exportIncludesBodies) => {
    const md = buildMd(includeBodies);
    const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${d.month.toLowerCase()}-${d.year}-${d.version}-digest.md`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1500);
    toast('Markdown exported', `${d.month} ${d.year} · ${d.version} · ${digestCitationCount(d)} exhibits`);
  };

  const copyMd = (includeBodies = store.saved.exportIncludesBodies) => {
    const md = buildMd(includeBodies);
    navigator.clipboard
      ?.writeText(md)
      .then(() => toast('Markdown copied', `${d.month} ${d.year} · ${d.version}`))
      .catch(() => toast('Clipboard unavailable', 'Use Download .md to save'));
  };

  if (view === 'list') return <ListView decVersion={store.digest.dec.version} tz={store.saved.timezone} onOpen={(m) => navigate('digests', { month: m })} />;
  const monthApi = live.digestsApi?.months.find((m) => m.period === (id === 'nov' ? '2026-11' : '2026-12'));
  if (!d.sections.length) {
    return (
      <div className="space-y-5">
        <Button icon={<ArrowLeft size={14} />} onClick={() => navigate('digests', { view: 'list' })}>All digests</Button>
        <Card className="p-7">
          <CardLabel>{d.month} {d.year}</CardLabel>
          <h1 className="mt-3 font-serif text-3xl font-semibold">Digest unavailable</h1>
          <p className="mt-3 text-sm text-ink-2">
            {monthApi?.message_count ?? 0} stored messages. No digest content is bundled; generation is {live.digestsApi?.generation ?? 'not_configured'}.
          </p>
          <p className="mt-2 text-sm text-ink-3">Use the month export on the digests page to download stored messages. Review it before sharing.</p>
        </Card>
      </div>
    );
  }
  return (
    <Reader
      d={d} dec={store.digest.dec} tz={store.saved.timezone} modelVersion={store.saved.modelVersion}
      weekStartsOn={store.saved.weekStartsOn} building={false} active={active} setActive={setActive}
      counts={counts} history={history} setHistory={setHistory} mdOpen={mdOpen} setMdOpen={setMdOpen}
      mdBodies={mdBodies} setMdBodies={setMdBodies} mdPreview={buildMd(mdBodies)}
      onSwitch={(m) => navigate('digests', { month: m })} onBack={() => navigate('digests', { view: 'list' })}
      onExport={() => downloadMd()} onDownloadPreview={() => downloadMd(mdBodies)} onCopyPreview={() => copyMd(mdBodies)}
      onRebuild={() => toast('Digest generation not configured', 'No model is connected on the server.')}
      onCite={(gid, code) => openExhibit(gid, { code, digestLabel: `${d.month} ${d.year}`, siblings: allExhibits })}
    />
  );
}

/* ---------------- List ---------------- */
function ListView({ decVersion, tz, onOpen }: { decVersion: string; tz: string; onOpen: (id: DigestId) => void }) {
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
  return (
    <div>
      <PageHeader file="03 / Monthly readers" title="Digests" subtitle="Monthly digests and message exports. No digest has been generated." />
      <div className="grid grid-cols-2 gap-5">
        {DIGESTS.map((base) => {
          const isNov = base.id === 'nov';
          const monthApi = live.digestsApi?.months.find((m) => m.period === (isNov ? '2026-11' : '2026-12'));
          const msgCount = monthApi?.message_count ?? (isNov ? live.total.nov : live.total.dec);
          const statusLabel = monthApi?.digest_ui_label ?? 'Not yet generated';
          return (
            <Card key={base.id} className={cn('ledger-pad relative overflow-hidden border-primary/20 bg-gradient-to-br from-hero-a to-hero-b p-7')}>
              <div className="hero-grid absolute inset-0 opacity-60" />
              <div className="relative">
                <div className="flex items-start justify-between">
                  <CardLabel className="text-primary-ink">{isNov ? 'Case file · Closed month' : 'Case file · Open month'}</CardLabel>
                  {!isNov && (
                    <Badge tone="ok" dot pulse>
                      open
                    </Badge>
                  )}
                  {isNov && <span className="stamp text-[18px]">Sealed</span>}
                </div>
                <h2 className="mt-3 font-serif text-[30px] font-semibold leading-tight tracking-tight text-ink">
                  {base.month} <em className="font-normal text-primary-ink">{base.year}</em>
                </h2>
                <p className="mt-2 text-[14px] leading-relaxed text-ink-2">{base.summary}</p>
                <div className="mt-4 flex flex-wrap gap-1.5">
                  <Badge tone="outline" className="bg-card/70">digest {isNov ? 'not generated' : decVersion}</Badge>
                  <Badge tone="outline" className="bg-card/70">{msgCount} messages{isNov ? '' : ' so far'}</Badge>
                  
                  <Badge tone="outline" className="bg-card/70">{tz}</Badge>
                  <Badge tone="outline" className="bg-card/70">server: {statusLabel}</Badge>
                </div>
                <div className="mt-5 flex items-center justify-between">
                  <span className="text-xs text-ink-2">Digest not yet generated</span>
                  <Button variant={isNov ? 'ink' : 'primary'} iconRight={<ArrowLeft size={14} className="rotate-180" />} onClick={() => onOpen(base.id)}>
                    Open reader
                  </Button>
                </div>
              </div>
            </Card>
          );
        })}
      </div>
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
          Every section cites exhibits that resolve to real stored messages, and clicking an exhibit opens that exact message in Chats. No model summary has been generated for either month.
        </div>
      </Card>
    </div>
  );
}

/* ---------------- Reader ---------------- */
function Reader(props: {
  d: Digest;
  dec: { version: string; covered: number; onFile: number; chunks: number };
  tz: string;
  modelVersion: string;
  weekStartsOn: string;
  building: boolean;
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
    dec,
    tz,
    modelVersion,
    weekStartsOn,
    building,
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
  const onFile = sealed ? live.total.nov : dec.onFile;
  const jump = (no: string) => {
    setActive(no);
    document.getElementById('sec-' + no)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  const versions: VersionRecord[] = useMemo(() => {
    const base: VersionRecord[] = VERSION_HISTORY[d.id].map((v) => ({ ...v, current: false }));
    if (d.id === 'dec') {
      const cur = Number((d.version.split('.')[1] ?? ''));
      for (let n = 5; n <= cur; n++) {
        base.unshift({
          version: `v1.${n}`,
          at: 'Today',
          note: n === cur ? `Rebuilt · ${dec.covered} messages covered · ${dec.chunks} of 6 chunks` : 'Rebuilt · intermediate version',
          chunks: `${dec.chunks} / 6 processed`,
          citations: digestCitationCount(d),
          model: `model-${modelVersion}`,
          prompt: 'p3.2',
          hash: `dec26_${shortHash(`v1.${n}:${dec.covered}`)}`,
        });
      }
    }
    const last = base[0];
    if (last) last.current = true;
    return base;
  }, [d, dec.covered, dec.chunks, modelVersion]);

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
            <Badge tone="outline" className="bg-card/65">Model not connected</Badge>
            <Badge tone="outline" className="bg-card/65">{d.version}</Badge>
            <Badge tone="outline" className="bg-card/65">{digestCitationCount(d)} exhibits</Badge>
            {!sealed && building && <Badge tone="outline" className="bg-card/65">rebuild in progress</Badge>}
          </div>
        </div>
      </div>

      {/* Meta strip */}
      <Card className="grid grid-cols-5 divide-x divide-line overflow-hidden">
        <Cell label={`Window · ${tz}`} value={d.windowRange} />
        <Cell label="Messages in index" value={`${onFile} stored`} sub="no generated digest" />
        <Cell label="Coverage starts" value={d.coverageStarts} />
        <Cell label="Digest status" value="Not generated" sub="no model summary has run" />
        <Cell label="Last rebuilt" value="—" sub="digest not yet generated" />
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
        <span><span className="font-semibold text-ink">{DIGEST_BANNER}</span> Every claim below cites a real stored message — open an exhibit to read it in Chats.</span>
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
            <span className="font-medium text-ink">Real stored messages.</span> All {live.total.all} messages are shown with their real text, sender, and timestamp. {live.media?.counts.downloaded ?? 0} of the {live.total.media} media items have their file stored and openable in the app{live.media && live.media.counts.expired > 0 ? `; ${live.media.counts.expired} expired at the WhatsApp source and cannot be recovered` : ''}.
          </Note>
        </div>
      </div>

      {/* Version history drawer with model_provenance */}
      <Drawer open={history} onClose={() => setHistory(false)} title="Version history & provenance" subtitle={`${d.month} ${d.year} · ${d.version} is current`} width={500}>
        <ol className="relative space-y-4 border-l border-line pl-5">
          {!sealed && building && (
            <li className="relative rounded-xl border border-primary/25 bg-primary-soft/40 p-3.5">
              <span className="spin absolute -left-[27px] top-4 h-3 w-3 rounded-full border-2 border-primary border-t-transparent bg-card" />
              <div className="flex items-center justify-between">
                <span className="font-mono text-sm font-semibold text-ink">{nextVersionLabel(d.version)}</span>
                <Badge tone="soft" dot>
                  building
                </Badge>
              </div>
              <div className="mt-0.5 text-[13px] text-ink-2">Rebuild in progress · will cover {dec.onFile} stored messages</div>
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
                <span className="rounded bg-card px-1.5 py-0.5">{v.model} · {v.prompt}</span>
                <span className="rounded bg-card px-1.5 py-0.5">{v.chunks}</span>
                <span className="rounded bg-card px-1.5 py-0.5">{v.citations} exhibits</span>
                <span className="rounded bg-card px-1.5 py-0.5">sha {v.hash}</span>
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
        subtitle={`${d.version} · 7 sections · ${digestCitationCount(d)} exhibits`}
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

const nextVersionLabel = (v: string) => {
  const m = /^v(\d+)\.(\d+)$/.exec(v);
  return m ? `v${m[1]}.${Number(m[2]) + 1}` : v;
};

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
