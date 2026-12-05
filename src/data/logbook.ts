export type LogKind = 'sync' | 'digest' | 'media' | 'lease' | 'seal' | 'coverage';

export type LogEvent = {
  id: string;
  day: string;
  time: string;
  title: string;
  detail: string;
  kind: LogKind;
  tone?: 'ok' | 'info' | 'warn' | 'bad';
};

// No static log is bundled anymore: the logbook is built from live
// ops_log rows (GET /api/jobs) plus coverage facts computed from live
// messages, through src/lib/live.tsx. The frozen INITIAL_LOG snapshot
// was retired in the single-store pass (Dec 2026).
