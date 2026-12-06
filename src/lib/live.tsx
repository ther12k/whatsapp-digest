// Live data layer: the frontend's single source of truth for real backend data.
//
// Replaces the bundled sample data in src/data/* (chats, messages, participants,
// jobs, logbook, schema) with rows fetched from /api/* after login. The UI keeps
// stable UI identifiers derived from live data; names, counts, message bodies,
// and timestamps come from the server, never from the bundle.
//
// Honest gaps, stated in the UI where they appear:
// - participants: the DB `participants` table is EMPTY (0 rows). Senders shown
//   here are derived from stored messages (sender_jid / sender_name per row).
// - digests: `digest_windows` holds only the months an operator actually
//   generated. /api/digests reports every other month as not-yet-generated
//   and says what the server would call (and why it cannot) in
//   `generation`. The reader renders stored sections only — never an
//   invented summary.
// - jobs: `digest_jobs` holds real sync and digest runs only.
// - media: only files a sync or a manual fetch actually stored have a row.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  api,
  ApiError,
  type ApiChat,
  type ApiDigestDetail,
  type ApiDigestProbe,
  type ApiDigests,
  type ApiJobs,
  type ApiMediaFetchAll,
  type ApiMediaFetchOne,
  type ApiMediaList,
  type ApiMessage,
  type ApiSchema,
  type Health,
} from './api';
import type { Chat } from '@/data/chats';
import type { Message } from '@/data/messages';
import type { Participant } from '@/data/participants';
import type { LogEvent } from '@/data/logbook';
import { shortHash } from './utils';

// ---------------------------------------------------------------------------
// Stable UI id mapping derived from live JIDs, not bundled identifiers.
// ---------------------------------------------------------------------------

function chatIdFor(apiChat: ApiChat): string {
  if (apiChat.is_group) return 'm2mpd';
  return `d-${apiChat.jid.split('@')[0]}`;
}

function senderIdFor(jid: string): string {
  return `p-u${shortHash(jid).slice(0, 6)}`;
}

function hueFor(jid: string): number {
  let h = 0;
  for (const ch of jid) h = (h * 31 + ch.charCodeAt(0)) % 360;
  return h;
}

function initialsFor(name: string): string {
  const parts = name.replace(/[^A-Za-z0-9 ]/g, ' ').split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return name.replace(/[^A-Za-z0-9]/g, '').slice(0, 2).toUpperCase() || '??';
}

/** What a message's sender is known by — a Map key and a hash input, so
 *  never null. A synced row carries its JID. An imported row cannot: an
 *  export has none. Any row without one is known by the name stored for
 *  it (a bare number is already hashed at import), and a row with no name
 *  either — "You:" when no self name was given, or a line with no usable
 *  sender — joins every other unnamed one. */
function senderKeyFor(row: ApiMessage): string {
  if (row.sender_jid) return row.sender_jid;
  const name = (row.sender_name ?? '').trim();
  return name ? `name:${name}` : 'name:unnamed';
}

function senderNameFor(row: ApiMessage): string {
  const name = (row.sender_name ?? '').trim();
  if (name) return name;
  // A synced row with no stored name shows the number part of its JID, as
  // it always has. A row with neither has nothing else to show.
  return row.sender_jid ? row.sender_jid.split('@')[0] : 'Unknown';
}

// ---------------------------------------------------------------------------
// Row mapping: API row -> frontend Message (same shape as src/data/messages).
// ---------------------------------------------------------------------------

function mapMessage(row: ApiMessage, chatId: string): Message {
  const ts = row.timestamp ?? '';
  const day = ts.slice(0, 10);
  const dnum = Number(day.slice(8, 10)) || 1;
  const mediaType = row.media_type ?? '';
  const senderKey = senderKeyFor(row);
  return {
    gid: row.id,
    chatId,
    senderId: senderIdFor(senderKey),
    senderJid: senderKey,
    senderName: senderNameFor(row),
    day,
    time: ts.slice(11, 16),
    kind: mediaType === 'image' ? 'photo' : mediaType ? 'media' : 'text',
    body: row.content ? row.content : null,
    mediaType,
    filename: row.filename ?? '',
    fileLength: row.file_length ?? 0,
    mediaFetchState: row.media_fetch_state ?? null,
    hash: shortHash(`${chatId}:${row.id}`),
    chunk: Math.min(6, Math.floor((dnum - 1) / 5) + 1),
    month: day.startsWith('2026-11') ? '2026-11' : '2026-12',
  };
}

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

export type AuthState = 'loading' | 'setup' | 'login' | 'authed';
export type SyncResult =
  | { ok: true; [k: string]: unknown }
  | { ok: false; error: string; message: string };

type LiveValue = {
  authState: AuthState;
  authError: string | null;
  login: (password: string) => Promise<boolean>;
  setup: (password: string) => Promise<boolean>;
  logout: () => Promise<void>;
  changePassword: (current: string, next: string) => Promise<boolean>;
  /** True once the first authed data load finished. */
  ready: boolean;
  loadError: string | null;
  refresh: () => Promise<void>;
  // Live archive data (empty until loaded — never bundled sample data).
  chats: Chat[];
  chatMap: Map<string, Chat>;
  chatJidById: Map<string, string>;
  messages: Message[];
  messagesByChat: Record<string, Message[]>;
  messageIndex: Map<string, Message>;
  participants: Participant[];
  participantMap: Map<string, Participant>;
  total: { all: number; nov: number; dec: number; text: number; media: number; participants: number };
  perDay: (month?: '2026-11' | '2026-12' | 'all') => { day: string; count: number }[];
  /** message_id → stored exhibits that cite it, from /api/digests. Empty
   *  until a digest actually exists in history.db. */
  cited: Record<string, { code: string; section: string; title: string; digest: 'nov' | 'dec'; window_id: string; period: string }[]>;
  log: LogEvent[];
  health: Health | null;
  digestsApi: ApiDigests | null;
  /** Stored digest body for one window, loaded on demand by the reader. */
  digestDetail: ApiDigestDetail | null;
  digestDetailError: string | null;
  /** Load (or reload) one window's stored sections. */
  loadDigest: (windowId: string | null) => Promise<void>;
  /** Start a generation run and follow it until it finishes. */
  generateDigest: (chatJid: string, period: string) => Promise<void>;
  /** One tiny model call per configured model (measured, nothing stored). */
  probeModels: () => Promise<ApiDigestProbe>;
  /** True while a digest run is going (server-side), so the UI can disable buttons. */
  digestBusy: boolean;
  jobsApi: ApiJobs | null;
  schemaApi: ApiSchema | null;
  starred: Set<string>;
  /** Stored media files: per-message state and totals from /api/media. */
  media: ApiMediaList | null;
  /** Start the bulk media fetch. It runs on the server; this returns at once. */
  fetchMediaAll: () => Promise<ApiMediaFetchAll>;
  /** Fetch one media file (synchronous, bounded) and refresh its row. */
  fetchMediaOne: (gid: string) => Promise<ApiMediaFetchOne>;
  toggleStar: (gid: string) => Promise<void>;
  searchApi: (q: string, opts?: { chat?: string; type?: string }) => Promise<{ messages: Message[]; sections: Record<string, unknown>[]; total: number }>;
  syncing: boolean;
  lastSync: string;
  runSync: () => Promise<SyncResult>;
  runBackup: () => Promise<{ ok: boolean; message: string }>;
};

const Ctx = createContext<LiveValue | null>(null);

function opsLogToEvents(ops: Record<string, unknown>[]): LogEvent[] {
  return ops.map((o, i) => {
    const at = String(o.at ?? '');
    const event = String(o.event ?? 'ops_log');
    let detail = '';
    try {
      const d = typeof o.detail === 'string' ? JSON.parse(o.detail) : o.detail;
      detail = typeof d === 'object' && d !== null ? (d.file ? `Backup file ${d.file}` : JSON.stringify(d)) : String(o.detail ?? '');
    } catch {
      detail = String(o.detail ?? '');
    }
    const kind: LogEvent['kind'] = event.startsWith('digest') ? 'digest' : event.startsWith('auth') ? 'sync' : 'sync';
    return {
      id: String(o.id ?? `ops-${i}`),
      day: at.slice(0, 10),
      time: at.slice(11, 16),
      title: event.replace(/_/g, ' '),
      detail: detail || event,
      kind,
      tone: o.level === 'error' ? 'bad' : o.level === 'warn' ? 'warn' : 'ok',
    };
  });
}

/** Coverage facts computed from live messages only (first/last, media days). */
function coverageEvents(messages: Message[]): LogEvent[] {
  if (messages.length === 0) return [];
  const sorted = [...messages].sort((a, b) => (a.day + a.time).localeCompare(b.day + b.time));
  const first = sorted[0];
  const last = sorted[sorted.length - 1];
  const mediaByDay = new Map<string, Message[]>();
  for (const m of messages) if (m.mediaType !== '') (mediaByDay.get(m.day) ?? mediaByDay.set(m.day, []).get(m.day)!).push(m);
  const events: LogEvent[] = [
    {
      id: 'cov-last', day: last.day, time: last.time, title: 'Last stored message',
      detail: `${last.senderName} · ${last.day} · archive holds ${messages.length} messages.`, kind: 'coverage',
    },
  ];
  for (const [day, list] of [...mediaByDay.entries()].sort((a, b) => b[0].localeCompare(a[0]))) {
    const kinds = [...new Set(list.map((m) => m.mediaType))].join(' + ');
    const stored = list.filter((m) => m.mediaFetchState === 'downloaded').length;
    events.push({
      id: `cov-media-${day}`, day, time: list[0].time,
      title: `${list.length} ${kinds} recorded`,
      detail: `${list[0].senderName} · ${day} · media attachments · ${stored} of ${list.length} files stored.`, kind: 'media',
    });
  }
  const novFirst = sorted.find((m) => m.month === '2026-11');
  const decFirst = sorted.find((m) => m.month === '2026-12');
  if (decFirst) events.push({ id: 'cov-dec', day: decFirst.day, time: decFirst.time, title: 'Coverage starts for December', detail: `First December message · ${decFirst.senderName}.`, kind: 'coverage' });
  if (novFirst) events.push({ id: 'cov-nov', day: novFirst.day, time: novFirst.time, title: 'Coverage starts for November', detail: 'First stored message in this window.', kind: 'coverage' });
  void first;
  return events.sort((a, b) => (b.day + b.time).localeCompare(a.day + a.time));
}

export function LiveProvider({ children }: { children: ReactNode }) {
  const [authState, setAuthState] = useState<AuthState>('loading');
  const [authError, setAuthError] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [chats, setChats] = useState<Chat[]>([]);
  const [chatJidById, setChatJidById] = useState<Map<string, string>>(new Map());
  const [messagesByChat, setMessagesByChat] = useState<Record<string, Message[]>>({});
  const [health, setHealth] = useState<Health | null>(null);
  const [digestsApi, setDigestsApi] = useState<ApiDigests | null>(null);
  const [digestDetail, setDigestDetail] = useState<ApiDigestDetail | null>(null);
  const [digestDetailError, setDigestDetailError] = useState<string | null>(null);
  const [digestBusy, setDigestBusy] = useState(false);
  const [jobsApi, setJobsApi] = useState<ApiJobs | null>(null);
  const [schemaApi, setSchemaApi] = useState<ApiSchema | null>(null);
  const [starred, setStarred] = useState<Set<string>>(new Set());
  const [media, setMedia] = useState<ApiMediaList | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [lastSync, setLastSync] = useState('No live sync connected');
  const loadedRef = useRef(false);

  const loadAll = useCallback(async () => {
    try {
      const [healthRes, chatsRes, digestsRes, jobsRes, schemaRes, mediaRes] = await Promise.all([
        api.health(),
        api.chats(),
        api.digests(),
        api.jobs(),
        api.schema(),
        api.media(),
      ]);
      setHealth(healthRes);
      setDigestsApi(digestsRes);
      setJobsApi(jobsRes);
      setSchemaApi(schemaRes);
      setMedia(mediaRes);
      const jidById = new Map<string, string>();
      const liveChats: Chat[] = chatsRes.chats.map((c) => {
        const id = chatIdFor(c);
        jidById.set(id, c.jid);
        return {
          id,
          name: c.name,
          kind: c.is_group ? 'group' : 'direct',
          initials: initialsFor(c.name),
          hue: c.is_group ? 96 : hueFor(c.jid),
          participants: undefined,
          stored: c.message_count > 0,
          messageCount: c.message_count,
          lastMessageTime: c.last_message_time,
          inclusion: c.inclusion,
        };
      });
      setChats(liveChats);
      setChatJidById(jidById);
      // Messages for every chat that holds any (limit 200 covers the archive).
      const byChat: Record<string, Message[]> = {};
      const starredSeed = new Set<string>();
      for (const c of chatsRes.chats) {
        if (c.message_count === 0) {
          byChat[chatIdFor(c)] = [];
          continue;
        }
        const page = await api.messages(c.jid, { limit: 200 });
        byChat[chatIdFor(c)] = page.messages.map((m) => mapMessage(m, chatIdFor(c)));
        const starredPage = await api.messages(c.jid, { limit: 200, view: 'starred' });
        for (const m of starredPage.messages) starredSeed.add(m.id);
      }
      // Participant counts come from the stored messages themselves
      // (participants table is empty in the DB).
      const groupId = liveChats.find((c) => c.kind === 'group')?.id;
      if (groupId && byChat[groupId]) {
        const senders = new Set(byChat[groupId].map((m) => m.senderJid));
        setChats((prev) => prev.map((c) => (c.id === groupId ? { ...c, participants: senders.size } : c)));
      }
      setMessagesByChat(byChat);
      setStarred(starredSeed);
      const syncState = (jobsRes.sync_state ?? []) as { chat_jid: string; updated_at?: string; status?: string }[];
      if (syncState.length > 0) {
        const s = syncState[0];
        setLastSync(s.updated_at ? `last checkpoint ${String(s.updated_at).slice(0, 16).replace('T', ' ')}` : String(s.status ?? ''));
      }
      setLoadError(null);
      setReady(true);
    } catch (err) {
      setLoadError(err instanceof ApiError ? err.message : 'Failed to load live archive data.');
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    api
      .authStatus()
      .then((s) => {
        if (cancelled) return;
        if (s.setup_required) setAuthState('setup');
        else if (s.authenticated) {
          setAuthState('authed');
          if (!loadedRef.current) {
            loadedRef.current = true;
            void loadAll();
          }
        } else setAuthState('login');
      })
      .catch((err) => {
        if (!cancelled) setLoadError(err instanceof ApiError ? err.message : 'Cannot reach the backend.');
      });
    return () => {
      cancelled = true;
    };
  }, [loadAll]);

  const login = useCallback(
    async (password: string) => {
      setAuthError(null);
      try {
        await api.login(password);
        setAuthState('authed');
        loadedRef.current = true;
        await loadAll();
        return true;
      } catch (err) {
        setAuthError(err instanceof ApiError ? err.message : 'Login failed.');
        return false;
      }
    },
    [loadAll],
  );

  const setup = useCallback(
    async (password: string) => {
      setAuthError(null);
      try {
        await api.setup(password);
        setAuthState('authed');
        loadedRef.current = true;
        await loadAll();
        return true;
      } catch (err) {
        setAuthError(err instanceof ApiError ? err.message : 'Setup failed.');
        return false;
      }
    },
    [loadAll],
  );

  const logout = useCallback(async () => {
    try {
      await api.logout();
    } catch {
      /* session already gone — still drop the UI state */
    }
    setAuthState('login');
    setReady(false);
    loadedRef.current = false;
    setChats([]);
    setMessagesByChat({});
  }, []);

  const changePassword = useCallback(async (current: string, next: string) => {
    try {
      await api.changePassword(current, next);
      return true;
    } catch {
      return false;
    }
  }, []);

  const refresh = useCallback(async () => {
    await loadAll();
  }, [loadAll]);

  const runSync = useCallback(async (): Promise<SyncResult> => {
    setSyncing(true);
    try {
      const res = await api.syncRun();
      await loadAll();
      return { ok: true, ...res };
    } catch (err) {
      if (err instanceof ApiError && err.status === 503) {
        return { ok: false, error: 'source_unavailable', message: err.message };
      }
      return { ok: false, error: 'sync_failed', message: err instanceof Error ? err.message : 'Sync failed.' };
    } finally {
      setSyncing(false);
    }
  }, [loadAll]);

  const runBackup = useCallback(async () => {
    try {
      const res = await api.backup('manual');
      return { ok: true, message: String(res.file ?? res.message ?? 'Backup created.') };
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : 'Backup failed.' };
    }
  }, []);

  /** Load one window's stored sections. A 404 means "no digest stored";
   *  that is reported as an error, never rendered as an empty summary. */
  const loadDigest = useCallback(async (windowId: string | null) => {
    if (!windowId) {
      setDigestDetail(null);
      setDigestDetailError(null);
      return;
    }
    try {
      const detail = await api.digest(windowId);
      setDigestDetail(detail);
      setDigestDetailError(null);
    } catch (err) {
      setDigestDetail(null);
      setDigestDetailError(err instanceof ApiError ? err.message : 'Could not load the stored digest.');
    }
  }, []);

  /** Start a generation run and follow it to completion. The run is on the
   *  server (several model calls can outlast the proxy read timeout), so
   *  this polls /api/digests exactly like the media fetch does. */
  const generateDigest = useCallback(
    async (chatJid: string, period: string) => {
      setDigestBusy(true);
      try {
        await api.digestGenerate(chatJid, period);
        for (let i = 0; i < 600; i++) {
          const listed = await api.digests();
          setDigestsApi(listed);
          const still = listed.generation.running;
          if (!still) {
            const month = listed.months.find((m) => m.chat_jid === chatJid && m.period === period);
            await loadDigest(month?.window_id ?? null);
            await loadAll();
            return;
          }
          await new Promise((r) => window.setTimeout(r, 2000));
        }
      } finally {
        setDigestBusy(false);
      }
    },
    [loadAll, loadDigest],
  );

  const probeModels = useCallback(async () => api.digestProbe(), []);

  const fetchMediaAll = useCallback(async () => {
    const res = await api.mediaFetchAll();
    // The run is on the server. Follow it here until it reports done, then
    // refresh once: message rows carry each file's state, so the reader, the
    // grid and the lightbox all need the reload. Polling from this call (not
    // only from the effect below) means a run that finishes in under one
    // interval still updates the UI — that is the normal case for a few files.
    setMedia(await api.media());
    if (res.running || res.started) {
      for (let i = 0; i < 240; i++) {
        await new Promise((r) => window.setTimeout(r, 1000));
        const listed = await api.media();
        setMedia(listed);
        if (!listed.fetch_running) break;
      }
    }
    await loadAll();
    return res;
  }, [loadAll]);

  const fetchMediaOne = useCallback(
    async (gid: string) => {
      const res = await api.mediaFetchOne(gid);
      setMedia(await api.media());
      // One row changed; the reader and the lightbox read mediaFetchState off
      // the message rows, so those need a refresh too.
      await loadAll();
      return res;
    },
    [loadAll],
  );

  // While a bulk fetch runs on the server, follow its progress and refresh
  // the message rows (which carry each file's state) once it ends.
  const fetchRunning = media?.fetch_running === true;
  useEffect(() => {
    if (!fetchRunning) return;
    let cancelled = false;
    let inFlight = false;
    const tick = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const res = await api.media();
        if (cancelled) return;
        setMedia(res);
        if (!res.fetch_running) await loadAll();
      } catch {
        // Transient — keep polling until the run reports that it is done.
      } finally {
        inFlight = false;
      }
    };
    const timer = window.setInterval(() => void tick(), 2500);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [fetchRunning, loadAll]);

  const toggleStar = useCallback(async (gid: string) => {
    const next = new Set(starred);
    const want = !next.has(gid);
    if (want) next.add(gid);
    else next.delete(gid);
    setStarred(next);
    try {
      await api.star(gid, want);
    } catch {
      setStarred(starred); // revert on failure
    }
  }, [starred]);

  const searchApi = useCallback(
    async (q: string, opts?: { chat?: string; type?: string }) => {
      const res = await api.search(q, opts?.chat && opts.chat !== 'all' ? { chat: chatJidById.get(opts.chat) ?? opts.chat, type: opts?.type } : { type: opts?.type });
      const chatId = opts?.chat && opts.chat !== 'all' ? opts.chat : undefined;
      return {
        messages: res.messages.map((m) => mapMessage(m, chatId ?? chatIdFor({ jid: m.chat_jid, is_group: false } as ApiChat))),
        sections: res.sections,
        total: res.total,
      };
    },
    [chatJidById],
  );

  // ---- derived values ------------------------------------------------------
  const messages = useMemo(() => Object.values(messagesByChat).flat().sort((a, b) => (a.day + a.time).localeCompare(b.day + b.time)), [messagesByChat]);
  const messageIndex = useMemo(() => new Map(messages.map((m) => [m.gid, m])), [messages]);
  const chatMap = useMemo(() => new Map(chats.map((c) => [c.id, c])), [chats]);

  const participants = useMemo<Participant[]>(() => {
    const byJid = new Map<string, { name: string; nov: number; dec: number; total: number }>();
    for (const m of messages) {
      const e = byJid.get(m.senderJid) ?? { name: m.senderName, nov: 0, dec: 0, total: 0 };
      e.total += 1;
      if (m.month === '2026-11') e.nov += 1;
      else e.dec += 1;
      byJid.set(m.senderJid, e);
    }
    return [...byJid.entries()]
      .map(([jid, e]) => ({
        id: senderIdFor(jid),
        name: e.name,
        initials: initialsFor(e.name),
        hue: hueFor(jid),
        total: e.total,
        nov: e.nov,
        dec: e.dec,
        jid,
      }))
      .sort((a, b) => (b.total ?? 0) - (a.total ?? 0));
  }, [messages]);
  const participantMap = useMemo(() => new Map(participants.map((p) => [p.id, p])), [participants]);

  const total = useMemo(() => {
    const nov = messages.filter((m) => m.month === '2026-11').length;
    const dec = messages.filter((m) => m.month === '2026-12').length;
    return {
      all: messages.length,
      nov,
      dec,
      text: messages.filter((m) => m.kind === 'text').length,
      media: messages.filter((m) => m.mediaType !== '').length,
      participants: participants.length,
    };
  }, [messages, participants]);

  const perDay = useCallback(
    (month: '2026-11' | '2026-12' | 'all' = 'all') => {
      const map = new Map<string, number>();
      for (const m of messages) {
        if (month !== 'all' && m.month !== month) continue;
        map.set(m.day, (map.get(m.day) ?? 0) + 1);
      }
      return [...map.entries()].map(([day, count]) => ({ day, count })).sort((a, b) => a.day.localeCompare(b.day));
    },
    [messages],
  );

  const log = useMemo<LogEvent[]>(() => {
    const ops = opsLogToEvents((jobsApi?.recent_ops ?? []) as Record<string, unknown>[]);
    const cov = coverageEvents(messages);
    const seen = new Set<string>();
    return [...ops, ...cov]
      .filter((e) => (seen.has(e.id) ? false : (seen.add(e.id), true)))
      .sort((a, b) => (b.day + b.time).localeCompare(a.day + a.time));
  }, [jobsApi, messages]);

  // Exhibit index from the store: a stored citation is the only way a
  // message becomes an exhibit. Months map to the two reader ids so a deep
  // link keeps working; any other month is labelled by its period.
  const cited = useMemo<LiveValue['cited']>(() => {
    const idx = digestsApi?.citation_index ?? {};
    const out: LiveValue['cited'] = {};
    for (const [gid, list] of Object.entries(idx)) {
      out[gid] = list.map((c) => ({
        code: c.code,
        section: c.section,
        title: c.title,
        digest: c.period === '2026-11' ? ('nov' as const) : ('dec' as const),
        window_id: c.window_id,
        period: c.period,
      }));
    }
    return out;
  }, [digestsApi]);

  const value: LiveValue = {
    authState, authError, login, setup, logout, changePassword,
    ready, loadError, refresh,
    chats, chatMap, chatJidById, messages, messagesByChat, messageIndex,
    participants, participantMap, total, perDay, cited, log,
    health, digestsApi, jobsApi, schemaApi,
    digestDetail, digestDetailError, loadDigest, generateDigest, probeModels, digestBusy,
    starred, toggleStar, searchApi,
    media, fetchMediaAll, fetchMediaOne,
    syncing, lastSync, runSync, runBackup,
  };

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useLive(): LiveValue {
  const c = useContext(Ctx);
  if (!c) throw new Error('LiveProvider missing');
  return c;
}
