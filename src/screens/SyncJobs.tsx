// Sync & jobs — LIVE. Data comes from GET /api/jobs (digest_jobs rows,
// sync_state checkpoints, worker leases, recent ops) and POST /api/sync/run.
// There is no scheduler and no digest generation yet (generation:
// not_configured), so an empty jobs table is the honest state — not a demo.
import { useMemo, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Check,
  Database,
  Lock,
  RefreshCw,
  Server,
  ShieldCheck,
  Terminal,
  TriangleAlert,
  Zap,
} from 'lucide-react';
import { cn } from '@/utils/cn';
import { navigate } from '@/lib/router';
import { useStore } from '@/lib/store';
import { useUI } from '@/lib/ui';
import { useLive } from '@/lib/live';
import { PageHeader } from '@/components/layout/Topbar';
import { Badge, Button, Card, CardLabel, Segmented, SegmentedBar } from '@/components/ui/primitives';
import { Drawer, Note } from '@/components/ui/overlay';
import { shortHash } from '@/lib/utils';

type JobStatus = 'queued' | 'running' | 'paused' | 'done' | 'failed';
type Tab = 'all' | JobStatus;

type LiveJob = {
  id: string;
  window_id: string | null;
  kind: string;
  status: string;
  attempt: number;
  max_attempts: number;
  next_retry_at: string | null;
  error_code: string | null;
  error_detail: string | null;
  started_at: string | null;
  finished_at: string | null;
  created_at: string;
};

const CHUNK_RANGES = ['Days 1–5', 'Days 6–10', 'Days 11–15', 'Days 16–20', 'Days 21–25', 'Days 26–31'];

const ALLOWED_CALLS = [
  ['GET /status', 'Status', 'Session health & connection state'],
  ['GET /chats', 'Chat list', 'Tracked chats from the local store'],
  ['GET /messages', 'Messages', 'Incremental cursor + 24h overlap'],
  ['GET /group-info', 'Group info', 'Group metadata and subject'],
  ['GET /participants', 'Participants', 'Senders derived from stored messages'],
  ['GET /message/:id/download', 'Media download', 'Pulls a stored message’s media; the bytes then come from the gateway’s static route'],
];
const BLOCKED_CALLS = [
  ['POST /send', 'Sending', 'Outbound messages, replies, or reactions'],
  ['POST /pair', 'Pairing', 'QR/phone device linking or session writes'],
  ['PATCH /group', 'Group changes', 'Subject, icon, invite, or member edits'],
];

function asStatus(s: string): JobStatus {
  if (s === 'running' || s === 'paused' || s === 'done' || s === 'failed' || s === 'queued') return s;
  return 'queued';
}

export function SyncJobs() {
  const store = useStore();
  const live = useLive();
  const { toast } = useUI();
  const [tab, setTab] = useState<Tab>('all');
  const [sel, setSel] = useState<string | null>(null);
  const [reconOpen, setReconOpen] = useState(false);
  const [gowaOpen, setGowaOpen] = useState(false);
  const [reconMonth, setReconMonth] = useState<'2026-11' | '2026-12'>('2026-11');

  const jobs = ((live.jobsApi?.jobs ?? []) as unknown as LiveJob[]).map((j) => ({ ...j, status: asStatus(String(j.status ?? 'queued')) }));
  const syncState = (live.jobsApi?.sync_state ?? []) as Record<string, unknown>[];
  const leases = (live.jobsApi?.leases ?? []) as Record<string, unknown>[];
  const gowa = live.health?.gowa;

  const counts: Record<Tab, number> = {
    all: jobs.length,
    queued: jobs.filter((j) => j.status === 'queued').length,
    running: jobs.filter((j) => j.status === 'running').length,
    done: jobs.filter((j) => j.status === 'done').length,
    failed: jobs.filter((j) => j.status === 'failed').length,
    paused: jobs.filter((j) => j.status === 'paused').length,
  };
  const list = jobs.filter((j) => tab === 'all' || j.status === tab);
  const jobIdx = jobs.findIndex((j) => j.id === sel);
  const job = jobIdx >= 0 ? jobs[jobIdx] : null;

  const chunks = useMemo(() => {
    return Array.from({ length: 6 }).map((_, idx) => {
      const no = idx + 1;
      const msgs = live.messages.filter((m) => m.month === reconMonth && m.chunk === no);
      const inputHash = shortHash(`${reconMonth}:c${no}:${msgs.map((m) => m.hash).join(',')}`);
      return { no, range: CHUNK_RANGES[idx], count: msgs.length, inputHash, state: 'not run' as const };
    });
  }, [reconMonth, live.messages]);

  const runSync = async () => {
    const res = await live.runSync();
    if (res.ok) {
      // Messages are in; media files continue in a background run on the
      // server (one source-expired file costs the gateway ~30 s).
      const media = res.media as { remaining?: number; background?: boolean } | undefined;
      const remaining = Number(media?.remaining ?? 0);
      const fetched = Number(res.totalInserted ?? 0);
      toast(
        'Sync finished',
        media?.background === true
          ? `${fetched} new message${fetched === 1 ? '' : 's'} stored · fetching ${remaining} media file${remaining === 1 ? '' : 's'} in the background`
          : `${fetched} new message${fetched === 1 ? '' : 's'} stored`,
      );
    } else if (res.error === 'source_unavailable') toast('Sync paused — source unavailable', res.message);
    else toast('Sync failed', res.message);
  };

  const runBackup = async () => {
    const res = await live.runBackup();
    toast(res.ok ? 'Backup created' : 'Backup failed', res.message);
  };

  return (
    <div>
      <PageHeader
        file="05 / Machine room"
        title="Sync & jobs"
        subtitle="Live rows from /api/jobs. Sync runs on demand — no scheduler is configured. Digest generation is not configured, so no build jobs exist yet."
        actions={
          <>
            <Button icon={<Database size={14} />} onClick={runBackup}>
              Run backup
            </Button>
            <Button variant="primary" icon={<Zap size={14} />} disabled={live.syncing} onClick={runSync}>
              {live.syncing ? 'Syncing…' : 'Run sync'}
            </Button>
          </>
        }
      />

      <div role="note" className="mb-5 flex items-start gap-3 rounded-2xl border border-line bg-card-2/60 px-5 py-4 text-[14px] leading-relaxed text-ink-2">
        <ShieldCheck size={17} className="mt-0.5 shrink-0 text-primary" />
        <span>
          {!gowa || gowa.connected === null ? (
            <>
              <span className="font-semibold text-ink">Sync paused — GOWA source unavailable.</span> The gateway is unreachable, so no messages can be fetched. Stored history is untouched. Recovery is a manual QR re-scan on the gateway, outside this app.
            </>
          ) : gowa.connected === false ? (
            <>
              <span className="font-semibold text-ink">Sync paused — GOWA session disconnected.</span> The gateway answers but the WhatsApp session is logged out. Stored history is untouched. Recovery is a manual QR re-scan on the gateway, outside this app.
            </>
          ) : (
            <>
              <span className="font-semibold text-ink">Live job ledger.</span> Rows below are real <span className="code">digest_jobs</span> rows from the server database. There is no simulated job here: an empty table means no job has run yet.
            </>
          )}
        </span>
      </div>

      <div className="grid grid-cols-3 gap-5">
        <Card className="ledger-pad p-5">
          <div className="flex items-center justify-between">
            <CardLabel>Worker lease · live</CardLabel>
            <Server size={16} className="text-ink-3" />
          </div>
          <div className="mt-3 flex items-center justify-between gap-2">
            <span className="flex items-center gap-2 text-[15px] font-semibold text-ink">
              <span className={cn('h-2 w-2 rounded-full', leases.length > 0 ? 'bg-ok' : 'bg-ink-3')} />
              {leases.length > 0 ? `${leases.length} lease${leases.length === 1 ? '' : 's'} held` : 'No lease held'}
            </span>
            <span className="code text-[11px] text-ink-3">worker_leases · {leases.length} row{leases.length === 1 ? '' : 's'}</span>
          </div>
          <div className="mt-2 text-xs leading-relaxed text-ink-2">
            {leases.length > 0
              ? 'A worker currently holds a lease; it expires and renews on heartbeat.'
              : 'No worker is running right now, so no lease is held and nothing renews. A sync or digest build takes a lease while it runs.'}
          </div>
        </Card>

        <button
          type="button"
          onClick={() => setGowaOpen(true)}
          className="ledger-pad group rounded-2xl border border-line bg-card p-5 text-left shadow-card transition-all hover:-translate-y-0.5 hover:border-line-strong hover:shadow-pop"
        >
          <div className="flex items-center justify-between">
            <CardLabel>GOWA source</CardLabel>
            <span className="inline-flex items-center gap-1 text-xs font-medium text-primary-ink opacity-80 group-hover:opacity-100">
              Allowlist <ArrowRight size={13} />
            </span>
          </div>
          <div className="mt-3 text-[15px] font-semibold text-ink">
            {gowa?.connected === true ? 'Connected · read-only' : gowa?.connected === false ? 'Reachable · session logged out' : 'Unreachable'}
          </div>
          <div className="mt-2 text-xs leading-relaxed text-ink-2">
            {gowa ? `Session ${gowa.connected === true ? 'logged in' : gowa.connected === false ? 'logged out' : 'status unknown'}.` : 'Gateway status unknown.'} Read calls: status, chat list, messages, group info, participants, media download. No gateway session writes exist.
          </div>
          <div className="mt-3 inline-flex items-center gap-1.5 rounded-lg bg-card-2 px-2.5 py-1.5 text-xs text-ink-2">
            <Lock size={12} className="text-ink-3" /> No write operations exposed
          </div>
        </button>

        <button
          type="button"
          onClick={() => setReconOpen(true)}
          className="ledger-pad group rounded-2xl border border-line bg-card p-5 text-left shadow-card transition-all hover:-translate-y-0.5 hover:border-line-strong hover:shadow-pop"
        >
          <div className="flex items-center justify-between">
            <CardLabel>Reconciliation · live</CardLabel>
            <span className="inline-flex items-center gap-1 text-xs font-medium text-primary-ink opacity-80 group-hover:opacity-100">
              Inspect <ArrowRight size={13} />
            </span>
          </div>
          <div className="mt-3 text-[15px] font-semibold text-ink">
            <span className="text-[22px] tabular">Not run</span> <span className="text-sm font-normal text-ink-2">· no run recorded</span>
          </div>
          <div className="mt-2 text-xs text-ink-2">No reconciliation run is recorded in this database, so no chunk is claimed verified.</div>
          <SegmentedBar total={6} done={0} className="mt-3" />
        </button>
      </div>

      {/* Sync checkpoints — real sync_state rows */}
      {syncState.length > 0 && (
        <Card className="mt-5 overflow-hidden">
          <div className="border-b border-line px-5 py-3">
            <CardLabel>Sync checkpoints · sync_state</CardLabel>
          </div>
          <ul className="divide-y divide-line">
            {syncState.map((s) => (
              <li key={String(s.chat_jid)} className="flex flex-wrap items-center gap-x-6 gap-y-1 px-5 py-3 text-[13px]">
                <span className="font-medium text-ink">{String(s.chat_jid)}</span>
                <span className="text-ink-2">status <span className="code">{String(s.status ?? '—')}</span></span>
                <span className="text-ink-2">oldest fetched <span className="code">{String(s.oldest_fetched_time ?? '—')}</span></span>
                <span className="text-ink-2">last batch <span className="code">{String(s.last_batch_count ?? 0)}</span></span>
                <span className="text-ink-3">updated {String(s.updated_at ?? '—')}</span>
                {s.note ? <span className="w-full text-xs text-ink-3">{String(s.note)}</span> : null}
              </li>
            ))}
          </ul>
        </Card>
      )}

      <Card className="mt-5 overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-5 py-3">
          <Segmented
            value={tab}
            onChange={setTab}
            items={[
              { value: 'all', label: 'All jobs', count: counts.all },
              { value: 'queued', label: 'Queued', count: counts.queued },
              { value: 'running', label: 'Running', count: counts.running },
              { value: 'done', label: 'Done', count: counts.done },
              { value: 'failed', label: 'Failed', count: counts.failed },
              { value: 'paused', label: 'Paused', count: counts.paused },
            ]}
          />
          <button type="button" onClick={() => navigate('data')} className="inline-flex items-center gap-1.5 text-[13px] text-ink-2 hover:text-ink">
            <Database size={13} className="text-ink-3" /> Last sync <span className="font-medium text-ink">{live.lastSync}</span>
          </button>
        </div>
        {list.length === 0 ? (
          <div className="px-6 py-14 text-center">
            <div className="text-sm font-medium text-ink">{jobs.length === 0 ? 'No digest jobs recorded yet' : `No ${tab} jobs`}</div>
            <div className="mt-1 text-[13px] text-ink-3">
              {jobs.length === 0
                ? 'digest_jobs is empty in the server database. Digest generation is not configured, so no build has run. Run a sync to fetch new messages.'
                : 'Nothing in this state.'}
            </div>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[880px] text-left">
              <thead>
                <tr className="border-b border-line text-[11px] uppercase tracking-[0.12em] text-ink-3">
                  <th className="px-5 py-2.5 font-medium">Job</th>
                  <th className="px-4 py-2.5 font-medium">Window</th>
                  <th className="px-4 py-2.5 font-medium">Status</th>
                  <th className="px-4 py-2.5 font-medium">Attempt</th>
                  <th className="px-4 py-2.5 font-medium">Started</th>
                  <th className="px-5 py-2.5 text-right font-medium">Detail</th>
                </tr>
              </thead>
              <tbody>
                {list.map((j) => (
                  <tr
                    key={j.id}
                    onClick={() => setSel(j.id)}
                    className={cn(
                      'cursor-pointer border-b border-line transition-colors last:border-0 hover:bg-card-2/60',
                      sel === j.id && 'bg-primary-soft/35',
                    )}
                  >
                    <td className="px-5 py-4">
                      <div className="flex items-center gap-3">
                        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-line bg-card-2 text-ink-2">
                          {j.status === 'running' ? <RefreshCw size={15} className="spin" /> : j.status === 'failed' ? <TriangleAlert size={15} className="text-bad" /> : <Check size={15} className="text-ok" />}
                        </span>
                        <div className="min-w-0">
                          <div className="truncate text-sm font-medium text-ink">{j.kind}</div>
                          <div className="code text-[11px] text-ink-3">{j.id}</div>
                        </div>
                      </div>
                    </td>
                    <td className="px-4 py-4 text-[13px] text-ink-2">{j.window_id ?? '—'}</td>
                    <td className="px-4 py-4">
                      <StatusBadge status={j.status} />
                    </td>
                    <td className="px-4 py-4 font-mono text-xs tabular text-ink-2">
                      {j.attempt} / {j.max_attempts}
                    </td>
                    <td className="px-4 py-4 text-[13px] text-ink-2">{j.started_at ?? j.created_at}</td>
                    <td className="px-5 py-4 text-right">
                      <Button size="sm" onClick={(e) => { e.stopPropagation(); setSel(j.id); }}>
                        View
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {/* Job details drawer */}
      <Drawer
        open={!!job}
        onClose={() => setSel(null)}
        title="Job details"
        subtitle={job ? `${job.kind} · ${job.window_id ?? 'no window'}` : undefined}
        width={480}
        footer={
          job && (
            <div className="flex w-full items-center justify-between gap-2">
              <div className="flex items-center gap-1">
                <Button
                  size="sm"
                  icon={<ArrowLeft size={13} />}
                  disabled={jobs.length <= 1}
                  onClick={() => setSel(jobs[(jobIdx - 1 + jobs.length) % jobs.length].id)}
                  title="Previous job"
                >
                  Prev
                </Button>
                <Button
                  size="sm"
                  iconRight={<ArrowRight size={13} />}
                  disabled={jobs.length <= 1}
                  onClick={() => setSel(jobs[(jobIdx + 1) % jobs.length].id)}
                  title="Next job"
                >
                  Next
                </Button>
              </div>
              <Button onClick={() => setSel(null)}>Close</Button>
            </div>
          )
        }
      >
        {job && <JobDetail job={job} />}
      </Drawer>

      {/* GOWA Read-only Allowlist drawer */}
      <Drawer
        open={gowaOpen}
        onClose={() => setGowaOpen(false)}
        title="GOWA read-only allowlist"
        subtitle={`Gateway capability boundary · ${store.saved.gowaRateCalls} calls per window`}
        width={480}
        footer={
          <div className="flex w-full items-center justify-between">
            <Button variant="ghost" onClick={() => { setGowaOpen(false); navigate('settings', { tab: 'connection' }); }}>
              Connection settings
            </Button>
            <Button variant="primary" onClick={() => setGowaOpen(false)}>
              Done
            </Button>
          </div>
        }
      >
        <div className="space-y-5">
          <div>
            <CardLabel className="mb-2">Allowed read calls (5)</CardLabel>
            <div className="space-y-2">
              {ALLOWED_CALLS.map(([ep, label, desc]) => (
                <div key={ep} className="flex items-center justify-between gap-3 rounded-xl border border-line bg-card-2/70 px-3.5 py-2.5">
                  <div>
                    <div className="flex items-center gap-2 text-xs font-semibold text-ink">
                      <span className="code text-primary-ink">{ep}</span>
                      <span>· {label}</span>
                    </div>
                    <div className="mt-0.5 text-[11px] text-ink-3">{desc}</div>
                  </div>
                  <Badge tone="ok">allowed</Badge>
                </div>
              ))}
            </div>
          </div>

          <div>
            <CardLabel className="mb-2">Blocked write calls (never exposed)</CardLabel>
            <div className="space-y-2">
              {BLOCKED_CALLS.map(([ep, label, desc]) => (
                <div key={ep} className="flex items-center justify-between gap-3 rounded-xl border border-dashed border-line-strong bg-card px-3.5 py-2.5 opacity-80">
                  <div>
                    <div className="flex items-center gap-2 text-xs font-semibold text-ink-2 line-through">
                      <span className="code">{ep}</span>
                      <span>· {label}</span>
                    </div>
                    <div className="mt-0.5 text-[11px] text-ink-3">{desc}</div>
                  </div>
                  <Badge tone="bad">
                    <Lock size={10} /> blocked
                  </Badge>
                </div>
              ))}
            </div>
          </div>

          <Note tone="ok">
            The backend (Elysia 1.4) binds exclusively to the 5 <span className="code">GET</span> routes above for gateway reads. No write credentials or mutation handlers exist in the codebase.
          </Note>
        </div>
      </Drawer>

      {/* Chunk reconciliation drawer */}
      <Drawer
        open={reconOpen}
        onClose={() => setReconOpen(false)}
        title="Chunk reconciliation"
        subtitle="reconciliation_runs · no run recorded in this database"
        width={500}
        footer={
          <div className="flex w-full items-center justify-between">
            <span className="inline-flex items-center gap-1.5 text-xs font-medium text-ink-2">
              <ShieldCheck size={14} /> Not run — nothing is claimed verified
            </span>
            <Button variant="primary" onClick={() => setReconOpen(false)}>
              Done
            </Button>
          </div>
        }
      >
        <div className="space-y-4">
          <Segmented
            size="sm"
            value={reconMonth}
            onChange={setReconMonth}
            items={[
              { value: '2026-11', label: 'November 2026 (closed)', count: live.total.nov },
              { value: '2026-12', label: 'December 2026 (open)', count: live.total.dec },
            ]}
          />
          <div className="space-y-2">
            {chunks.map((c) => (
              <div key={c.no} className="flex items-center justify-between gap-3 rounded-xl border border-line bg-card-2/70 px-3.5 py-2.5">
                <div>
                  <div className="flex items-center gap-2 text-sm font-medium text-ink">
                    <span className="code text-xs text-primary-ink">Chunk {c.no}/6</span>
                    <span>· {c.range}</span>
                  </div>
                  <div className="code mt-0.5 text-[11px] text-ink-3">
                    input_hash {c.inputHash} · {c.count} msg{c.count === 1 ? '' : 's'}
                  </div>
                </div>
                <Badge tone="muted">not run</Badge>
              </div>
            ))}
          </div>
          <Note tone="ok">
            The counts above are the real stored messages per 5-day window; the state is “not run” for every chunk because no reconciliation has been recorded in this database.
          </Note>
        </div>
      </Drawer>
    </div>
  );
}

function StatusBadge({ status }: { status: JobStatus }) {
  if (status === 'running') return <Badge tone="soft" dot pulse>running</Badge>;
  if (status === 'queued') return <Badge tone="muted">queued</Badge>;
  if (status === 'paused') return <Badge tone="warn" dot>paused</Badge>;
  if (status === 'failed') return <Badge tone="bad" dot>failed</Badge>;
  return (
    <Badge tone="outline">
      <Check size={10} /> done
    </Badge>
  );
}

function JobDetail({ job }: { job: LiveJob & { status: JobStatus } }) {
  return (
    <div className="space-y-5">
      <div className="flex items-start justify-between gap-3">
        <div>
          <div className="code text-[11px] uppercase tracking-[0.14em] text-ink-3">Job {job.id}</div>
          <div className="mt-1 text-lg font-semibold text-ink">{job.kind}</div>
          <div className="code text-xs text-ink-3">window {job.window_id ?? '—'}</div>
        </div>
        <StatusBadge status={job.status} />
      </div>
      <div className="grid grid-cols-2 gap-2.5">
        {[
          ['Attempt', `${job.attempt} / ${job.max_attempts}`],
          ['Created', job.created_at],
          ['Started', job.started_at ?? '—'],
          ['Finished', job.finished_at ?? '—'],
          ['Next retry', job.next_retry_at ?? '—'],
          ['Error code', job.error_code ?? '—'],
        ].map(([k, v]) => (
          <div key={k} className="rounded-xl border border-line bg-card-2/80 px-3.5 py-3">
            <div className="text-xs text-ink-3">{k}</div>
            <div className="code mt-0.5 text-[13px] font-medium text-ink">{v}</div>
          </div>
        ))}
      </div>
      {job.error_detail && (
        <div className="flex items-start gap-2.5 rounded-xl border border-bad/30 bg-bad/8 px-3.5 py-3 text-[13px] text-ink-2">
          <TriangleAlert size={15} className="mt-0.5 shrink-0 text-bad" />
          <div>
            <span className="font-medium text-bad">Failed.</span> {job.error_detail}
          </div>
        </div>
      )}
      <div>
        <div className="mono-label mb-2 flex items-center gap-1.5">
          <Terminal size={12} /> Raw row · digest_jobs
        </div>
        <div className="code overflow-x-auto rounded-xl border border-line bg-code p-3.5 text-xs leading-relaxed text-ink-2">
          {JSON.stringify(job, null, 2)}
        </div>
      </div>
      <Note tone="ok">
        <span className="font-medium">Jobs are managed by the server.</span> There is no pause / resume / retry control in the API — a failed job is retried by the server up to its max attempts, or by running a new sync.
      </Note>
    </div>
  );
}
