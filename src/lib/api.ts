// Typed client for the WhatsApp Digest backend (Bun + Elysia, same origin).
// Every call sends the session cookie (credentials: 'include').
// No data is invented here: every function returns exactly what /api/* returns.

export class ApiError extends Error {
  status: number;
  code?: string;
  body?: unknown;
  constructor(status: number, message: string, code?: string, body?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

async function apiFetch<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      ...init,
      credentials: 'include',
      headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
    });
  } catch (err) {
    throw new ApiError(0, err instanceof Error ? err.message : 'Network error — is the backend running?');
  }
  const text = await res.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  if (!res.ok) {
    const b = (body ?? {}) as { error?: string; message?: string };
    throw new ApiError(res.status, b.message ?? `Request failed (${res.status})`, b.error, body);
  }
  return body as T;
}

// ---------------------------------------------------------------------------
// Types — mirror server/src/app.ts responses exactly.
// ---------------------------------------------------------------------------

export type AuthStatus = { setup_required: boolean; authenticated: boolean };

export type Health = {
  status: string;
  version: string;
  schema_version: number;
  gowa: { connected: boolean | null };
};

export type ApiChat = {
  jid: string;
  name: string;
  is_group: boolean;
  message_count: number;
  last_message_time: string | null;
  earliest_message_time: string | null;
  backfill_done: boolean;
  sync_status: string | null;
  sync_updated_at: string | null;
  inclusion: string;
};

export type ApiMessage = {
  id: string;
  chat_jid: string;
  /** The sender's JID for a synced row. NULL for an imported one — an
   *  export carries no JID — so read it as `string | null`. */
  sender_jid: string | null;
  sender_name: string | null;
  timestamp: string;
  content: string | null;
  media_type: string;
  filename: string | null;
  file_length: number | null;
  /** 'downloaded' once the file itself is stored; null / 'expired' / 'failed' otherwise. */
  media_fetch_state?: string | null;
  /** Stored byte count when a file exists. */
  media_bytes?: number | null;
  [key: string]: unknown;
};

export type ApiMediaItem = {
  message_id: string;
  chat_jid: string;
  chat_name: string | null;
  media_type: string;
  filename: string | null;
  timestamp: string;
  sender_name: string | null;
  fetch_state: string;
  bytes: number;
  mime: string | null;
  error: string | null;
  /** Voice notes are listed only in v1 — no file, no transcription. */
  voice_note: boolean;
  can_open: boolean;
  file_url: string | null;
};

export type ApiMediaList = {
  items: ApiMediaItem[];
  /** By stored row state. `pending` = never attempted. */
  counts: { downloaded: number; expired: number; failed: number; pending: number };
  /** Files a sync or "fetch all" will still try (never attempted + failed). */
  to_fetch: number;
  /** Settings → Privacy → "Store media bodies". */
  storage_enabled: boolean;
  /** True while a background bulk fetch is running on the server. */
  fetch_running: boolean;
};

export type ApiMediaFetchAll = {
  ok: boolean;
  started: boolean;
  running: boolean;
  pending: number;
  fetch_running: boolean;
  error?: string;
  message?: string;
};

export type ApiMediaFetchOne = {
  ok: boolean;
  state: 'downloaded' | 'expired' | 'failed' | 'missing' | 'skipped';
  error: string | null;
  attempted: number;
  remaining: number;
  downloaded: number;
  expired: number;
  failed: number;
  fetch_running: boolean;
  message?: string;
};

export type ApiChatDetail = {
  jid: string;
  name: string;
  is_group: boolean;
  message_count: number;
  last_message_time: string | null;
  earliest_message_time: string | null;
  backfill_done: boolean;
  inclusion: string;
  participants: { sender_jid: string; sender_name: string | null }[];
  sync_state: Record<string, unknown> | null;
  months: { period: string; message_count: number }[];
};

export type ApiMessagesPage = {
  chat_jid: string;
  total: number;
  messages: ApiMessage[];
  next_cursor: string | null;
  prev_cursor: string | null;
};

export type ApiSearchResult = {
  query: string;
  messages: (ApiMessage & { snippet?: string | null; rank?: number })[];
  sections: Record<string, unknown>[];
  total: number;
};

export type ApiDigestMonth = {
  chat_jid: string;
  chat_name: string | null;
  period: string;
  message_count: number;
  digest_status: 'open' | 'closed' | 'not-yet-generated' | string;
  digest_ui_label: string;
  window_id: string | null;
  /** Window version (1 for the first build, +1 per rebuild); null if none. */
  version: number | null;
  sections: number;
  citations: number;
  /** Section headings in order — enough for a jump list without the body. */
  headings: string[];
  model: string | null;
  provider: string | null;
  /** For a chunked month: how many chunk summaries fed the stored digest,
   *  and which model(s) wrote them. 0 for a single-call month. */
  chunk_summaries: number;
  chunk_models: string[];
  generated_at: string | null;
  /** False when a run would be refused; `blocked_reason` says why. */
  can_generate: boolean;
  blocked_reason: string | null;
};

export type ApiDigestGeneration = {
  configured: boolean;
  problem: string | null;
  enabled: boolean;
  base_url: string;
  primary: string;
  submodel: string;
  fallbacks: string[];
  /** Label used for model ids with no vendor/ prefix (DIGEST_MODEL_PROVIDER). */
  provider: string;
  /** Where each value came from: an env var, the app setting, or the default. */
  sources: { orchestrator: 'env' | 'app' | 'default'; subagent: 'env' | 'app' | 'default'; fallbacks: 'env' | 'app' | 'default'; baseUrl: 'env' | 'app' | 'default' };
  api_key_present: boolean;
  running: boolean;
  running_period: string | null;
  last_run: {
    job_id: string;
    status: string;
    period: string | null;
    model: string | null;
    provider: string | null;
    finished_at: string | null;
    error: string | null;
  } | null;
};

export type ApiDigestSection = {
  id: string;
  position: number;
  heading: string;
  body_md: string;
  kind: string;
  citations: { message_id: string; code: string; excerpt: string | null }[];
};

export type ApiDigestDetail = {
  window: {
    id: string;
    chat_jid: string;
    chat_name: string | null;
    period_start: string;
    period_end: string;
    status: string;
    message_count: number;
    version: number;
    updated_at: string;
    closed_at: string | null;
  };
  sections: ApiDigestSection[];
  provenance: {
    provider: string | null;
    model: string | null;
    prompt_version: string | null;
    input_message_count: number;
    generated_at: string | null;
  } | null;
  /** Per-chunk model attribution (chunked months only). The digest text is
   *  the synthesis pass; these say which model wrote each chunk summary
   *  feeding it, so mixed-model runs stay auditable. */
  chunks: {
    chunk_index: number | null;
    chunk_start: string | null;
    chunk_end: string | null;
    provider: string | null;
    model: string | null;
    usage_prompt_tokens: number | null;
    usage_completion_tokens: number | null;
  }[];
};

export type ApiDigests = {
  windows: Record<string, unknown>[];
  months: ApiDigestMonth[];
  /** message_id → every stored exhibit that cites it (empty when none do). */
  citation_index: Record<string, { code: string; section: string; title: string; window_id: string; period: string }[]>;
  /** What the server would call today. An object, never a bare "ok". */
  generation: ApiDigestGeneration;
  generation_state: string;
};

export type ApiDigestProbe = {
  candidates: {
    role: 'primary' | 'submodel';
    provider: string;
    model: string;
    ok: boolean;
    detail: string;
    latencyMs: number;
    promptTokens: number | null;
    completionTokens: number | null;
  }[];
};

/** One chat-export import run as stored (counts only; no message bodies). */
export type ApiImportRun = {
  id: string;
  /** The chat's stored (already masked) name, so runs can be told apart. */
  chat_name: string | null;
  /** The span a run covered: one month, or `first..last`. Empty when nothing was imported. */
  period: string;
  status: string;
  parsed_messages: number;
  imported: number;
  duplicates: number;
  system_lines: number;
  parked_lines: number;
  media_matched: number;
  media_unmatched: number;
  notes: string | null;
  created_at: string;
  finished_at: string | null;
  items: { run_id: string; kind: string; line: number | null; detail: string }[];
};

/** What POST /api/import/chat returns for one upload. An import is its own
 *  chat: there is no cross-source count, because nothing is ever merged
 *  with a chat the GOWA sync collects. */
export type ApiImportReport = {
  ok: boolean;
  run_id: string;
  chat_jid_hash: string;
  chat_name: string;
  /** The month filter that was asked for, or null when every month was imported. */
  period: string | null;
  /** Each month the rows fall in, with how many rows each contributed. */
  months: { month: string; messages: number }[];
  parsed: number;
  imported: number;
  duplicates: number;
  system_lines: number;
  /** The lines counted as notifications, to open the export at. What they
   *  said is never part of a report. */
  system: { line: number }[];
  /** Where a line was refused and why. Its text is never part of a report. */
  parked: { line: number; reason: string }[];
  media: { matched: number; stored: number; unmatched: { filename: string; bytes: number }[] };
  notes: string[];
};

export type ApiJobs = {
  jobs: Record<string, unknown>[];
  sync_state: Record<string, unknown>[];
  leases: Record<string, unknown>[];
  recent_ops: Record<string, unknown>[];
};

export type ApiSchemaTable = {
  name: string;
  columns: { name: string; type: string; pk: boolean }[];
  rows: number;
};
export type ApiSchema = { schema_version: number; tables: ApiSchemaTable[] };

export type ApiSettings = Record<string, string | number | boolean>;

// ---------------------------------------------------------------------------
// Downloads (authenticated file responses — fetch with the session cookie,
// then save the blob; a plain <a href> would not carry the cookie
// cross-origin and would land on the login screen).
// ---------------------------------------------------------------------------

async function downloadFile(path: string, fallbackName: string): Promise<string> {
  let res: Response;
  try {
    res = await fetch(path, { credentials: 'include' });
  } catch (err) {
    throw new ApiError(0, err instanceof Error ? err.message : 'Network error — is the backend running?');
  }
  if (!res.ok) {
    let msg = `Download failed (${res.status})`;
    try {
      const b = (await res.json()) as { message?: string };
      if (b.message) msg = b.message;
    } catch {
      /* keep default */
    }
    throw new ApiError(res.status, msg);
  }
  const blob = await res.blob();
  const cd = res.headers.get('content-disposition') ?? '';
  const m = /filename="([^"]+)"/.exec(cd);
  const name = m?.[1] ?? fallbackName;
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 5000);
  return name;
}

// ---------------------------------------------------------------------------
// Endpoints
// ---------------------------------------------------------------------------

export const api = {
  health: () => apiFetch<Health>('/api/health'),
  authStatus: () => apiFetch<AuthStatus>('/api/auth/status'),
  setup: (password: string) =>
    apiFetch<{ ok: boolean; message?: string }>('/api/auth/setup', {
      method: 'POST',
      body: JSON.stringify({ password }),
    }),
  login: (password: string) =>
    apiFetch<{ ok: boolean }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ password }),
    }),
  logout: () => apiFetch<{ ok: boolean }>('/api/auth/logout', { method: 'POST', body: '{}' }),
  changePassword: (current_password: string, new_password: string) =>
    apiFetch<{ ok: boolean }>('/api/auth/change-password', {
      method: 'POST',
      body: JSON.stringify({ current_password, new_password }),
    }),
  chats: () => apiFetch<{ chats: ApiChat[] }>('/api/chats'),
  chat: (jid: string) => apiFetch<ApiChatDetail>(`/api/chats/${encodeURIComponent(jid)}`),
  messages: (jid: string, params?: { limit?: number; cursor?: string; direction?: 'after' | 'before'; sender?: string; q?: string; view?: string }) => {
    const qs = new URLSearchParams();
    if (params?.limit) qs.set('limit', String(params.limit));
    if (params?.cursor) qs.set('cursor', params.cursor);
    if (params?.direction) qs.set('direction', params.direction);
    if (params?.sender) qs.set('sender', params.sender);
    if (params?.q) qs.set('q', params.q);
    if (params?.view) qs.set('view', params.view);
    const suffix = qs.toString() ? `?${qs}` : '';
    return apiFetch<ApiMessagesPage>(`/api/chats/${encodeURIComponent(jid)}/messages${suffix}`);
  },
  search: (q: string, opts?: { chat?: string; type?: string }) => {
    const qs = new URLSearchParams({ q });
    if (opts?.chat) qs.set('chat', opts.chat);
    if (opts?.type) qs.set('type', opts.type);
    return apiFetch<ApiSearchResult>(`/api/search?${qs}`);
  },
  digests: () => apiFetch<ApiDigests>('/api/digests'),
  /** Stored digest body: sections in order, citations resolved to message ids. */
  digest: (windowId: string) => apiFetch<ApiDigestDetail>(`/api/digests/${encodeURIComponent(windowId)}`),
  /** Start a generation run; it runs on the server and this returns at once. */
  digestGenerate: (chat_jid: string, period: string) =>
    apiFetch<Record<string, unknown>>('/api/digests/generate', {
      method: 'POST',
      body: JSON.stringify({ chat_jid, period }),
    }),
  /** One tiny model call per configured model; nothing is stored. */
  digestProbe: () => apiFetch<ApiDigestProbe>('/api/digests/probe', { method: 'POST', body: '{}' }),

  // Chat-export importer (the main-number-safe path). Multipart, so it
  // cannot use apiFetch — that sets `content-type: application/json`.
  importChat: async (form: FormData): Promise<ApiImportReport> => {
    let res: Response;
    try {
      res = await fetch('/api/import/chat', { method: 'POST', body: form, credentials: 'include' });
    } catch (err) {
      throw new ApiError(0, err instanceof Error ? err.message : 'Network error — is the backend running?');
    }
    const text = await res.text();
    let body: unknown = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = text;
    }
    if (res.status === 413) {
      // The server (Bun) refuses the request before the app sees it, so
      // there is no message to read. The way out is a smaller upload: a
      // re-import of the same export only adds the files still missing.
      throw new ApiError(
        413,
        'This upload is too large for one request (about 128 MB). Attach fewer media files and upload the same export again — a re-import only adds the files that are still missing.',
      );
    }
    if (!res.ok) {
      const b = (body ?? {}) as { error?: string; message?: string };
      throw new ApiError(res.status, b.message ?? `Import failed (${res.status})`, b.error, body);
    }
    return body as ApiImportReport;
  },
  importRuns: () => apiFetch<{ runs: ApiImportRun[] }>('/api/import/runs'),
  /** Server-built Markdown of a stored digest (masked like every export). */
  digestMarkdown: (windowId: string, includeBodies: boolean) =>
    downloadFile(
      `/api/digests/${encodeURIComponent(windowId)}?format=md${includeBodies ? '&bodies=1' : ''}`,
      'digest.md',
    ),
  jobs: () => apiFetch<ApiJobs>('/api/jobs'),
  syncRun: () => apiFetch<Record<string, unknown>>('/api/sync/run', { method: 'POST', body: '{}' }),
  backup: (reason?: string) =>
    apiFetch<Record<string, unknown>>('/api/backup', {
      method: 'POST',
      body: JSON.stringify({ reason: reason ?? 'manual' }),
    }),
  schema: () => apiFetch<ApiSchema>('/api/schema'),
  settings: () => apiFetch<{ settings: ApiSettings }>('/api/settings'),
  saveSettings: (patch: Partial<ApiSettings>) =>
    apiFetch<{ settings: ApiSettings; ignored: string[]; rejected: { key: string; reason: string }[] }>('/api/settings', {
      method: 'PUT',
      body: JSON.stringify(patch),
    }),
  exportChat: (jid: string, format: 'json' | 'md') =>
    downloadFile(`/api/export/chat/${encodeURIComponent(jid)}?format=${format}`, `chat.${format}`),
  exportMonth: (yyyymm: string, format: 'json' | 'md') =>
    downloadFile(`/api/export/month/${yyyymm}?format=${format}`, `month-${yyyymm}.${format}`),
  downloadBackup: () => downloadFile('/api/export/backup', 'history-backup.db'),
  star: (id: string, starred: boolean) =>
    apiFetch<{ ok: boolean; message_id: string; starred: boolean }>(`/api/messages/${encodeURIComponent(id)}/star`, {
      method: 'POST',
      body: JSON.stringify({ starred }),
    }),
  media: () => apiFetch<ApiMediaList>('/api/media'),
  /** Start the bulk fetch; it runs on the server and this returns at once. */
  mediaFetchAll: () => apiFetch<ApiMediaFetchAll>('/api/media/fetch', { method: 'POST', body: '{}' }),
  /** Fetch one file synchronously (bounded server-side to fit the proxy timeout). */
  mediaFetchOne: (id: string) =>
    apiFetch<ApiMediaFetchOne>(`/api/media/${encodeURIComponent(id)}/fetch`, { method: 'POST', body: '{}' }),
};

/**
 * URL of a stored media file. It is a same-origin API route, so the
 * browser attaches the session cookie by itself — <img src>, <video src>,
 * window.open and an <a download> all work without reading the bytes in JS.
 * Without a session the server answers 401, so the URL is not shareable.
 */
export function mediaFileUrl(messageId: string, download = false): string {
  return `/api/media/${encodeURIComponent(messageId)}/file${download ? '?download=1' : ''}`;
}
