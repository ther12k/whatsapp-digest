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
  sender_jid: string;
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
  can_open: boolean;
  file_url: string | null;
};

export type ApiMediaList = {
  items: ApiMediaItem[];
  counts: { downloaded: number; expired: number; failed: number; pending: number };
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

export type ApiDigests = {
  windows: Record<string, unknown>[];
  months: {
    chat_jid: string;
    period: string;
    message_count: number;
    digest_status: string;
    digest_ui_label: string;
    window_id: string | null;
  }[];
  generation: string;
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
    apiFetch<{ settings: ApiSettings; ignored: string[] }>('/api/settings', {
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
  mediaFetch: () => apiFetch<{ ok: boolean; attempted: number; downloaded: number; expired: number; failed: number }>(
    '/api/media/fetch',
    { method: 'POST', body: '{}' },
  ),
  /** Save one stored media file. Authenticated fetch + blob, same as exports. */
  downloadMedia: (id: string, fallbackName: string) =>
    downloadFile(`/api/media/${encodeURIComponent(id)}/file?download=1`, fallbackName),
  /** Open one stored media file inline in a new tab (image / video / pdf). */
  mediaObjectUrl: (id: string) => objectUrlFor(`/api/media/${encodeURIComponent(id)}/file`),
};

/** Fetch an authenticated file and hand back an object URL the browser
 *  can render. The URL carries the session, so a plain <img src> cannot. */
export async function objectUrlFor(path: string): Promise<{ url: string; revoke: () => void }> {
  const res = await fetch(path, { credentials: 'include' });
  if (!res.ok) {
    throw new ApiError(res.status, res.status === 401 ? 'Login required.' : `File unavailable (${res.status})`);
  }
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  return { url, revoke: () => URL.revokeObjectURL(url) };
}
