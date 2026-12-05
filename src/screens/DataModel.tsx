import { useEffect, useMemo, useState } from 'react';
import { ArrowLeft, ArrowRight, Braces, Boxes, ChevronRight, Copy, Database, Layers, Plus, Search, ShieldCheck, Table2, X } from 'lucide-react';
import { cn } from '@/utils/cn';
import { useStore } from '@/lib/store';
import { useUI } from '@/lib/ui';
import { PageHeader } from '@/components/layout/Topbar';
import { Badge, Button, Card, CardLabel, Highlight, Input, Segmented } from '@/components/ui/primitives';
import { Dialog, Drawer, Note } from '@/components/ui/overlay';
import { LAYERS, PIPELINE, TABLE_COUNT, schemaSql, type Layer, type TableDef } from '@/data';
import { useLive } from '@/lib/live';
import type { ApiDigests } from '@/lib/api';
import { shortHash } from '@/lib/utils';

const TAG: Record<string, 'soft' | 'ok' | 'outline'> = { live: 'ok', new: 'soft', control: 'outline' };

/** Maps foreign-key column names to their referenced table in the 20-table register. */
const FK_TARGETS: Record<string, string> = {
  chat_id: 'chats',
  message_id: 'messages',
  window_id: 'digest_windows',
  section_id: 'digest_sections',
  job_id: 'digest_jobs',
  chunk_id: 'digest_chunks',
  lease_id: 'worker_leases',
};

export function DataModel({ params }: { params: Record<string, string> }) {
  const { toast } = useUI();
  const store = useStore();
  const live = useLive();
  // Real row counts from GET /api/schema override the static register's
  // descriptive labels where live counts are unavailable.
  const liveRows = useMemo(() => {
    const map = new Map<string, number>();
    for (const t of live.schemaApi?.tables ?? []) map.set(t.name, t.rows);
    return map;
  }, [live.schemaApi]);
  const schemaVersion = live.schemaApi?.schema_version ?? 7;
  const rowsLabel = (t: TableDef): string => {
    const rows = liveRows.get(t.name);
    if (rows === undefined) return t.rows;
    if (rows < 0) return 'FTS5 index';
    return `${rows} row${rows === 1 ? '' : 's'}`;
  };
  const layers = useMemo(
    () =>
      LAYERS.map((l) => ({
        ...l,
        tables: l.tables.map((t) => ({ ...t, rows: rowsLabel(t) })),
        subtitle: l.id === 'raw' ? `${l.tables.length} tables · source of truth` : l.subtitle,
      })),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [liveRows],
  );
  const ALL_TABLES_LIVE = layers.flatMap((l) => l.tables);
  const TABLE_BY_NAME_LIVE = new Map(ALL_TABLES_LIVE.map((t) => [t.name, t]));
  const [sel, setSel] = useState<TableDef | null>(params.table ? (TABLE_BY_NAME_LIVE.get(params.table) ?? null) : null);
  const [backStack, setBackStack] = useState<TableDef[]>([]);
  const [drawerTab, setDrawerTab] = useState<'schema' | 'rows'>('schema');
  const [newTable, setNewTable] = useState(false);
  const [filter, setFilter] = useState('');
  const [focusLayer, setFocusLayer] = useState<Layer['id'] | null>(null);
  const fl = filter.trim().toLowerCase();
  const match = (t: TableDef) => !fl || t.name.includes(fl) || t.note.toLowerCase().includes(fl) || t.rows.toLowerCase().includes(fl);

  useEffect(() => {
    if (params.table) {
      const found = TABLE_BY_NAME_LIVE.get(params.table);
      if (found) {
        setSel(found);
        setBackStack([]);
        setDrawerTab('rows');
      }
    }
  }, [params.table]);

  const copy = (text: string, label: string) => {
    navigator.clipboard?.writeText(text).then(() => toast(`${label} copied`, 'Clipboard')).catch(() => toast('Clipboard unavailable', 'Select the text manually'));
  };

  const sampleRows = useMemo(
    () => (sel ? buildSampleRows(sel.name, live, store.digest.dec.version) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sel, live.messages, live.jobsApi, live.digestsApi, live.log],
  );

  const jumpToTable = (targetName: string) => {
    const next = TABLE_BY_NAME_LIVE.get(targetName);
    if (!next || !sel) return;
    setBackStack((s) => [...s, sel]);
    setSel(next);
    setDrawerTab('schema');
  };

  const popBack = () => {
    const prev = backStack[backStack.length - 1];
    if (!prev) return;
    setBackStack((s) => s.slice(0, -1));
    setSel(prev);
  };

  const mapStageToLayer = (stageId: string): Layer['id'] | null => {
    if (stageId === 'raw') return 'raw';
    if (stageId === 'pipeline') return 'pipeline';
    if (stageId === 'output' || stageId === 'gowa') return 'ops';
    return null;
  };

  return (
    <div>
      <PageHeader
        file="06 / Schema register"
        title="Data model"
        subtitle="SQLite via bun:sqlite — the same database file the API serves. Row counts below are live from GET /api/schema."
        actions={
          <>
            <Badge tone="soft" className="h-10 gap-2 px-3">
              <span className="rounded bg-primary px-1.5 py-0.5 text-[10px] text-primary-fg">LIVE</span> API SCHEMA v{schemaVersion}
            </Badge>
            <Button variant="primary" icon={<Plus size={14} />} onClick={() => setNewTable(true)}>
              New table
            </Button>
          </>
        }
      />

      <div className="grid grid-cols-2 gap-5">
        {[
          { icon: <Table2 size={18} />, label: 'Registered tables', value: String(TABLE_COUNT), sub: `Across 3 layers · ${live.schemaApi?.tables.length ?? '—'} tables in the live DB` },
          { icon: <Boxes size={18} />, label: 'Schema version', value: `v${schemaVersion}`, sub: `Migrations 0001–000${schemaVersion} applied` },
          { icon: <Database size={18} />, label: 'Storage engine', value: 'WAL', sub: 'SQLite · libSQL' },
          { icon: <Braces size={18} />, label: 'Search index', value: 'FTS5', sub: 'Local full-text' },
        ].map((s) => (
          <Card key={s.label} className="ledger-pad flex items-center gap-4 p-5">
            <span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl bg-primary-soft text-primary-ink">{s.icon}</span>
            <div>
              <div className="text-[13px] text-ink-2">{s.label}</div>
              <div className="text-[28px] font-semibold leading-tight tabular text-ink">{s.value}</div>
              <div className="text-xs text-ink-3">{s.sub}</div>
            </div>
          </Card>
        ))}
      </div>

      {/* Interactive pipeline strip — live counts where the API reports them */}
      <Card className="mt-5 flex items-center justify-between px-5 py-3.5">
        {PIPELINE.map((p, i) => {
          const target = mapStageToLayer(p.id);
          const active = target && focusLayer === target;
          const Icon = p.id === 'output' ? ShieldCheck : p.id === 'pipeline' ? Layers : Database;
          const sub =
            p.id === 'output'
              ? `${live.digestsApi?.windows.length ?? 0} stored windows`
              : p.id === 'pipeline'
                ? `${live.jobsApi?.jobs.length ?? 0} jobs · ${live.schemaApi?.tables.length ?? 0} tables live`
                : p.sub;
          return (
            <div key={p.id} className="flex flex-1 items-center">
              <button
                type="button"
                onClick={() => target && setFocusLayer(focusLayer === target ? null : target)}
                className={cn(
                  'flex items-center gap-3 rounded-xl px-3 py-2 text-left transition-all',
                  active ? 'bg-primary-soft text-primary-ink ring-1 ring-primary/30' : 'hover:bg-card-2',
                )}
              >
                <span className={cn('flex h-9 w-9 items-center justify-center rounded-lg border', active ? 'border-primary/30 bg-card text-primary' : 'border-line bg-card-2 text-ink-2')}>
                  <Icon size={15} />
                </span>
                <div>
                  <div className="text-sm font-medium text-ink">{p.label}</div>
                  <div className="text-xs text-ink-3">{sub}</div>
                </div>
              </button>
              {i < PIPELINE.length - 1 && <ArrowRight size={16} className="mx-3 flex-1 text-ink-3" />}
            </div>
          );
        })}
      </Card>

      <div className="mt-5 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <Input
            leading={<Search size={14} />}
            placeholder="Filter tables by name, note or row count…"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            trailing={filter ? <button type="button" onClick={() => setFilter('')} className="text-ink-3 hover:text-ink"><X size={14} /></button> : null}
            className="w-[340px] [&_input]:h-9"
          />
          {focusLayer && (
            <button
              type="button"
              onClick={() => setFocusLayer(null)}
              className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-primary/30 bg-primary-soft px-3 text-xs font-medium text-primary-ink"
            >
              Layer: {layers.find((l) => l.id === focusLayer)?.name} <X size={12} />
            </button>
          )}
        </div>
        <div className="flex items-center gap-3">
          <span className="mono-label">
            {fl ? `${layers.reduce((n, l) => n + l.tables.filter(match).length, 0)} of ${TABLE_COUNT} tables` : `${TABLE_COUNT} tables · 3 layers · schema v${schemaVersion} (live)`}
          </span>
          <Button size="sm" icon={<Copy size={13} />} onClick={() => copy(schemaSql(), 'Full register schema SQL')}>
            Copy register SQL
          </Button>
        </div>
      </div>

      <div className="mt-4 grid grid-cols-3 gap-5">
        {layers.map((layer) => {
          const tables = layer.tables.filter(match);
          const dimmed = focusLayer !== null && focusLayer !== layer.id;
          return (
            <Card key={layer.id} className={cn('flex flex-col overflow-hidden transition-all', dimmed && 'opacity-50', focusLayer === layer.id && 'ring-2 ring-primary/35')}>
              <div className="border-b border-line px-5 py-4">
                <div className="flex items-center justify-between">
                  <div className="text-[15px] font-semibold text-ink">{layer.name}</div>
                  <Badge tone={TAG[layer.tagTone]}>{layer.tag}</Badge>
                </div>
                <div className="mt-0.5 text-xs text-ink-3">{layer.subtitle}</div>
              </div>
              <ul className="flex-1">
                {tables.length === 0 && <li className="px-5 py-6 text-center text-xs text-ink-3">No tables match “{filter}”.</li>}
                {tables.map((t) => (
                  <li key={t.name}>
                    <button
                      type="button"
                      onClick={() => {
                        setSel(t);
                        setBackStack([]);
                        setDrawerTab('schema');
                      }}
                      className="group flex w-full items-center gap-3 border-b border-line px-5 py-2.5 text-left transition-colors hover:bg-card-2/60"
                    >
                      <Table2 size={14} className="shrink-0 text-ink-3 group-hover:text-primary" />
                      <span className="code flex-1 text-[13px] text-ink">
                        <Highlight text={t.name} query={fl} />
                      </span>
                      <span className="text-xs text-ink-3">{t.rows}</span>
                      <ChevronRight size={13} className="text-ink-3 transition-transform group-hover:translate-x-0.5 group-hover:text-primary" />
                    </button>
                  </li>
                ))}
              </ul>
              <div className="mono-label px-5 py-3">{layer.footer}</div>
            </Card>
          );
        })}
      </div>

      <Drawer
        open={!!sel}
        onClose={() => {
          setSel(null);
          setBackStack([]);
        }}
        title={sel ? <span className="code">{sel.name}</span> : ''}
        subtitle={sel?.note}
        width={560}
        footer={
          <>
            <Button
              onClick={() => {
                setSel(null);
                setBackStack([]);
              }}
            >
              Close
            </Button>
            <Button
              variant="primary"
              icon={<Copy size={14} />}
              onClick={() => sel && copy(`CREATE TABLE ${sel.name} (\n${sel.columns.map(([n, t]) => `  ${n} ${t}`).join(',\n')}\n);`, `${sel.name} DDL`)}
            >
              Copy DDL
            </Button>
          </>
        }
      >
        {sel && (
          <div className="space-y-4">
            {backStack.length > 0 && (
              <button
                type="button"
                onClick={popBack}
                className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-card-2 px-2.5 py-1 text-xs font-medium text-primary-ink hover:border-primary/40"
              >
                <ArrowLeft size={12} /> Back to <span className="code">{backStack[backStack.length - 1].name}</span>
              </button>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone="outline">{sel.rows}</Badge>
                {sel.keys && <Badge tone="muted">keys · {sel.keys}</Badge>}
              </div>
              <Segmented
                size="sm"
                value={drawerTab}
                onChange={setDrawerTab}
                items={[
                  { value: 'schema', label: 'Columns & DDL', count: sel.columns.length },
                  { value: 'rows', label: 'Live rows', count: sampleRows?.rows.length ?? 0 },
                ]}
              />
            </div>

            {drawerTab === 'schema' ? (
              <>
                <div className="overflow-hidden rounded-xl border border-line">
                  <table className="w-full text-left text-[13px]">
                    <thead className="bg-card-2">
                      <tr className="mono-label">
                        <th className="px-3.5 py-2 font-medium">Column</th>
                        <th className="px-3.5 py-2 font-medium">Type &amp; relation</th>
                      </tr>
                    </thead>
                    <tbody>
                      {sel.columns.map(([n, t]) => {
                        const fkTarget = FK_TARGETS[n] && FK_TARGETS[n] !== sel.name ? FK_TARGETS[n] : undefined;
                        return (
                          <tr key={n} className="border-t border-line">
                            <td className="code px-3.5 py-2 font-medium text-ink">{n}</td>
                            <td className="px-3.5 py-2">
                              <span className="inline-flex flex-wrap items-center gap-2">
                                <span className="code text-ink-3">{t}</span>
                                {fkTarget && (
                                  <button
                                    type="button"
                                    onClick={() => jumpToTable(fkTarget)}
                                    className="code inline-flex items-center gap-1 rounded-md border border-primary/25 bg-primary-soft px-1.5 py-0.5 text-[11px] font-medium text-primary-ink transition-colors hover:bg-primary-soft-2"
                                  >
                                    → {fkTarget}
                                  </button>
                                )}
                              </span>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                <div className="code rounded-xl border border-line bg-code p-3.5 text-xs leading-relaxed text-ink-2">
                  <div>CREATE TABLE IF NOT EXISTS {sel.name} (</div>
                  {sel.columns.map(([n, t], idx) => (
                    <div key={n} className="pl-3">
                      {n} {t.replace(/ \(.*\)/, '')}
                      {idx < sel.columns.length - 1 ? ',' : ''}
                    </div>
                  ))}
                  <div>);</div>
                </div>
              </>
            ) : (
              sampleRows && (
                <div className="overflow-x-auto rounded-xl border border-line">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-card-2">
                      <tr className="mono-label">
                        {sampleRows.headers.map((h) => (
                          <th key={h} className="whitespace-nowrap px-3 py-2 font-medium">
                            {h}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {sampleRows.rows.map((r, i) => (
                        <tr key={i} className="border-t border-line">
                          {r.map((cell, j) => (
                            <td key={j} className="code max-w-[200px] truncate px-3 py-2 text-ink-2" title={cell}>
                              {cell}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )
            )}

            <Note>
              Append-mostly: rows are never rewritten. Identifiers that could reveal a phone number are stored as hashes; raw JIDs never leave the device.
            </Note>
          </div>
        )}
      </Drawer>

      <Dialog
        open={newTable}
        onClose={() => setNewTable(false)}
        title="Register a new table"
        subtitle={`Schema changes ship as migrations (v${schemaVersion} → v${schemaVersion + 1}), never as ad-hoc edits.`}
        width={520}
        footer={
          <>
            <Button onClick={() => setNewTable(false)}>Close</Button>
            <Button variant="primary" icon={<Copy size={14} />} onClick={() => copy(schemaSql(), 'Schema SQL')}>
              Copy schema SQL
            </Button>
          </>
        }
      >
        <div className="space-y-3 text-[13px] leading-relaxed text-ink-2">
          <p>
            This workspace is read-only against the register. New tables are added in code with a Bun SQLite migration and a <span className="code">model_provenance</span> entry, then appear here under their layer.
          </p>
          <div className="code rounded-xl border border-line bg-code p-3.5 text-xs text-ink-2">
            <div>-- schema v{schemaVersion} · {TABLE_COUNT} tables · 3 layers · live row counts from /api/schema</div>
            <div>PRAGMA journal_mode = WAL;</div>
            <div>PRAGMA foreign_keys = ON;</div>
            <div>CREATE VIRTUAL TABLE messages_fts USING fts5(body, message_id UNINDEXED, content=messages);</div>
          </div>
          <CardLabel>Current layers</CardLabel>
          <ul className="space-y-1.5">
            {layers.map((l) => (
              <li key={l.id} className="flex items-center justify-between rounded-lg bg-card-2 px-3 py-2">
                <span className="text-ink">{l.name}</span>
                <span className="mono-label">{l.tables.length} tables</span>
              </li>
            ))}
          </ul>
        </div>
      </Dialog>
    </div>
  );
}

/** Live sample rows: real rows from the API-backed archive where the
 *  backend exposes them; explicit "0 rows" where the table is empty.
 *  digest_sections / digest_citations rows come from the bundled topic
 *  index (labelled as such) because no digest is stored on the server. */
function buildSampleRows(
  table: string,
  live: {
    chats: { id: string; kind: string; name: string; participants?: number; stored: boolean; messageCount?: number }[];
    participants: { id: string; jid?: string; name: string; initials: string; nov?: number; dec?: number }[];
    messages: { gid: string; day: string; time: string; kind: string; hash: string; body: string | null; filename: string; mediaType: string; fileLength: number; senderName: string; month: string; chunk: number }[];
    jobsApi: { jobs: Record<string, unknown>[]; sync_state: Record<string, unknown>[]; leases: Record<string, unknown>[]; recent_ops: Record<string, unknown>[] } | null;
    digestsApi: ApiDigests | null;
    cited: Record<string, { code: string; section: string; title: string; period: string; window_id: string }[]>;
    log: { day: string; time: string; kind: string; title: string; detail: string }[];
  },
  _decVersion: string,
): { headers: string[]; rows: string[][] } {
  const CHATS = live.chats;
  const PARTICIPANTS = live.participants;
  const MESSAGES = live.messages;
  const MEDIA_MESSAGES = MESSAGES.filter((m) => m.mediaType !== '');
  const empty = (headers: string[]): { headers: string[]; rows: string[][] } => ({
    headers,
    rows: [headers.map((_, i) => (i === 0 ? '—' : i === 1 ? '0 rows in this database' : '—'))],
  });
  switch (table) {
    case 'accounts':
      return { headers: ['id', 'phone_hash', 'display_name', 'gowa_session'], rows: [['acc_01', shortHash('kira-jid'), 'Kira', 'gowa-ro-01']] };
    case 'chats':
      return {
        headers: ['id', 'kind', 'name', 'participants', 'stored'],
        rows: CHATS.map((c) => [c.id, c.kind, c.name, String(c.participants ?? 0), `${c.messageCount ?? 0} rows`]),
      };
    case 'participants':
      // The participants TABLE is empty (0 rows); senders below are derived
      // from stored messages, as in the Chats screen.
      return {
        headers: ['chat_id', 'sender_jid', 'display_name', 'initials', 'nov', 'dec'],
        rows:
          PARTICIPANTS.length === 0
            ? [['—', 'participants table is empty — senders are derived from messages', '—', '—', '0', '0']]
            : PARTICIPANTS.map((p) => ['m2mpd', p.jid ?? '—', p.name, p.initials, String(p.nov ?? 0), String(p.dec ?? 0)]),
      };
    case 'messages':
      return {
        headers: ['id', 'ts', 'kind', 'content_hash', 'body'],
        rows: MESSAGES.slice(0, 6).map((m) => [m.gid, `${m.day} ${m.time}`, m.kind, m.hash, m.body ?? `(media: ${m.filename})`]),
      };
    case 'media':
      // The media TABLE is empty (0 rows); media metadata lives on message rows.
      return {
        headers: ['id', 'message_id', 'type', 'filename', 'bytes', 'sender', 'window'],
        rows:
          MEDIA_MESSAGES.length === 0
            ? [['—', 'media table is empty — metadata lives on message rows', '—', '—', '0', '—', '—']]
            : MEDIA_MESSAGES.map((m, i) => [`med_0${i + 1}`, m.gid, m.mediaType, m.filename, String(m.fileLength), m.senderName, m.month]),
      };
    case 'sync_state':
      return {
        headers: ['chat_jid', 'status', 'oldest_fetched', 'last_batch', 'updated_at'],
        rows: (live.jobsApi?.sync_state ?? []).map((s) => [
          String(s.chat_jid ?? '—'),
          String(s.status ?? '—'),
          String(s.oldest_fetched_time ?? '—'),
          String(s.last_batch_count ?? 0),
          String(s.updated_at ?? '—'),
        ]),
      };
    case 'messages_fts':
      return {
        headers: ['message_id', 'indexed_body'],
        rows: MESSAGES.filter((m) => m.body).map((m) => [m.gid, m.body ?? '']),
      };
    case 'digest_windows':
      return {
        headers: ['id', 'month_start', 'tz', 'status', 'version'],
        rows:
          (live.digestsApi?.months ?? []).length === 0
            ? [['—', '—', 'Asia/Jakarta', 'no window stored', 'not generated']]
            : (live.digestsApi?.months ?? []).map((m) => [
                `win_${m.period.replace('-', '_')}`,
                `${m.period}-01`,
                'Asia/Jakarta',
                m.digest_status,
                m.window_id ? `v${m.sections} sections` : 'not generated',
              ]),
      };
    case 'digest_sections': {
      // Only stored sections. A month with no digest contributes no rows,
      // so this table shows an empty state instead of invented sections.
      const months = live.digestsApi?.months ?? [];
      if (!months.some((m) => m.sections > 0)) return empty(['window_id', 'no', 'title', 'citations']);
      return {
        headers: ['window_id', 'no', 'title', 'citations'],
        rows: months
          .filter((m) => m.sections > 0)
          .flatMap((m) =>
            (m.headings ?? []).map((h, i) => [
              `win_${m.period.replace('-', '_')}`,
              String(i + 1),
              h,
              String(m.citations),
            ]),
          ),
      };
    }
    case 'digest_citations': {
      // One row per (section, message) the store actually holds.
      const index = live.cited;
      const rows = Object.entries(index).flatMap(([gid, list]) =>
        list.map((c) => [c.code, c.period, c.section, gid]),
      );
      return rows.length === 0
        ? empty(['code', 'window', 'section', 'message_id'])
        : { headers: ['code', 'window', 'section', 'message_id'], rows: rows.slice(0, 40) };
    }
    case 'digest_jobs': {
      const jobs = (live.jobsApi?.jobs ?? []) as Record<string, unknown>[];
      return jobs.length === 0
        ? empty(['id', 'window_id', 'kind', 'state', 'try'])
        : {
            headers: ['id', 'window_id', 'kind', 'state', 'try'],
            rows: jobs.map((j) => [String(j.id), String(j.window_id ?? '—'), String(j.kind), String(j.status), String(j.attempt ?? 1)]),
          };
    }
    case 'digest_chunks':
      return {
        headers: ['chunk_no', 'window', 'days', 'msgs', 'state'],
        rows: [1, 2, 3, 4, 5, 6].map((n) => [
          String(n),
          'win_2026_11',
          `${(n - 1) * 5 + 1}–${Math.min(30, n * 5)}`,
          String(MESSAGES.filter((m) => m.month === '2026-11' && m.chunk === n).length),
          'not run',
        ]),
      };
    case 'job_message_ledger':
      return empty(['job_id', 'message_id', 'chunk', 'verified']);
    case 'chunk_summaries':
      return {
        headers: ['id', 'chunk_id', 'model', 'prompt_version', 'state'],
        rows: [1, 2, 3, 4, 5, 6].map((n) => [`cs_nov_${n}`, `c_nov_${n}`, 'not connected', '—', 'not generated']),
      };
    case 'worker_leases': {
      const leases = (live.jobsApi?.leases ?? []) as Record<string, unknown>[];
      return leases.length === 0
        ? empty(['scope', 'holder', 'acquired', 'expires'])
        : {
            headers: ['scope', 'holder', 'acquired', 'expires'],
            rows: leases.map((l) => [String(l.scope), String(l.holder_id), String(l.acquired_at ?? '—'), String(l.expires_at ?? '—')]),
          };
    }
    case 'inventory_snapshots':
      return empty(['chat_id', 'seen_at', 'miss_count', 'rule']);
    case 'reconciliation_runs':
      return empty(['id', 'window_id', 'chunks_ok', 'chunks_total', 'result']);
    case 'policy_exclusions':
      return empty(['id', 'scope', 'rule', 'reason']);
    case 'model_provenance':
      return {
        headers: ['window_id', 'version', 'model', 'prompt_version'],
        rows: [
          ['win_2026_11', 'not generated', 'not connected', '—'],
          ['win_2026_12', 'not generated', 'not connected', '—'],
        ],
      };
    case 'ops_log':
    default:
      return {
        headers: ['time', 'kind', 'title', 'actor'],
        rows: live.log.slice(0, 6).map((l) => [`${l.day} ${l.time}`, l.kind, l.title, 'server']),
      };
  }
}
