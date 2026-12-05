export type JobStatus = 'running' | 'paused' | 'done' | 'failed';

export type Job = {
  id: string;
  no: string;
  name: string;
  kind: string;
  chat: string;
  window: string;
  progress: number;
  status: JobStatus;
  try: number;
  started: string;
  duration: string;
  /** Progress per tick while running. */
  speed: number;
  log: string[];
  note: string;
  error?: string;
  doneToast?: string;
  onComplete?: 'bumpDec';
  chunksAfter?: number;
  live?: boolean;
  /** Jobs that must never be retried from the UI (sealed windows are immutable). */
  noRetry?: boolean;
  /** Started by the user from this UI (as opposed to the scheduler). */
  manual?: boolean;
};

// No demo jobs are bundled anymore: the Sync & Jobs screen reads real
// jobs from GET /api/jobs (digest_jobs, sync_state, worker_leases,
// ops_log in history.db) through src/lib/live.tsx. The simulated
// INITIAL_JOBS list was retired in the single-store pass (Dec 2026).

export const JOB_KIND_LABEL: Record<string, string> = {
  sync_state: 'Sync',
  digest_jobs: 'Digest',
  media: 'Media',
  reconciliation_runs: 'Reconciliation',
};
