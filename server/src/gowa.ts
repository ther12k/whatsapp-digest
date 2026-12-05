// GOWA client — the ONLY WhatsApp access in this app.
//
// Design doc §3.3 source contract: reads are limited, and this module
// exposes exactly these:
//   1. Connection status  GET /app/status
//   2. List chats         GET /chats
//   3. Get chat messages  GET /chat/:chat_jid/messages
//   4. Group info         GET /group/info?group_jid=...
//   5. Group participants GET /group/participants?group_jid=...
//   6. Media download     GET /message/:id/download?phone=<chat_jid>
//                         then GET <base>/<statics path> for the bytes
//
// Read 6 is a deliberate, recorded design change: GOWA auto-downloads
// media into its OWN container storage, but only the gateway can ask
// WhatsApp for a file the digest sync does not hold. The call pulls
// bytes, never sends, never pairs, never mutates a group. It is the
// only route in this file that touches message media.
//
// GOWA v9.12.0 (aldinokemal/go-whatsapp-web-multidevice) wraps most
// responses as { code, message, results } — sometimes with data nested
// one level deeper ({ results: { data: [...] } }). unwrap() handles
// both shapes. When GOWA is unreachable, every call throws
// GowaUnavailable — callers must return source_unavailable and must
// never invent messages.
import type { AppConfig } from "./config";

export class GowaUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GowaUnavailable";
  }
}

export interface GowaStatus {
  isLoggedIn: boolean;
  isConnected: boolean;
  raw: unknown;
}

export interface GowaChat {
  jid: string;
  name: string;
  isGroup: boolean;
  lastMessageTime?: string | null;
}

export interface GowaMessage {
  /** GOWA message id — the dedup key in our messages table. */
  id: string;
  chatJid: string;
  senderJid: string | null;
  senderName: string | null;
  content: string;
  mediaType: string;
  filename: string | null;
  fileLength: number;
  isFromMe: boolean;
  /** ISO 8601 timestamp with offset, as stored. */
  timestamp: string;
}

export interface GowaGroupInfo {
  jid: string;
  name: string | null;
  raw: unknown;
}

export interface GowaParticipant {
  jid: string;
  name: string | null;
}

const FETCH_TIMEOUT_MS = 10_000;
/** Ceiling for ONE gateway call: longer than the ~30 s the gateway needs
 *  to report a source-expired file, shorter than a reverse-proxy read
 *  timeout, so a single file never hangs a request. */
const MAX_GATEWAY_CALL_MS = 45_000;

function unwrap(body: unknown): unknown {
  if (body !== null && typeof body === "object") {
    const o = body as Record<string, unknown>;
    if ("results" in o) {
      const r = o.results;
      if (r !== null && typeof r === "object" && "data" in (r as Record<string, unknown>)) {
        return (r as Record<string, unknown>).data;
      }
      return r;
    }
    if ("data" in o) return o.data;
  }
  return body;
}

function asString(v: unknown): string | null {
  return typeof v === "string" && v !== "" ? v : null;
}

function pick(obj: Record<string, unknown>, ...keys: string[]): unknown {
  for (const k of keys) {
    if (k in obj && obj[k] !== undefined && obj[k] !== null) return obj[k];
  }
  return undefined;
}

/** GOWA timestamps arrive as ISO strings, unix seconds, or unix
 *  milliseconds depending on the endpoint. Normalise to ISO 8601
 *  with a +07:00 offset (the format our store already uses). */
function normaliseTimestamp(v: unknown): string | null {
  if (typeof v === "string" && v !== "") {
    const d = new Date(v);
    if (!Number.isNaN(d.getTime())) return toJakartaIso(d);
    return null;
  }
  if (typeof v === "number" && v > 0) {
    const ms = v < 1e12 ? v * 1000 : v;
    return toJakartaIso(new Date(ms));
  }
  return null;
}

function toJakartaIso(d: Date): string {
  // Format in Asia/Jakarta with an explicit +07:00 suffix.
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Jakarta",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "00";
  return `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}:${get("second")}+07:00`;
}

export class GowaClient {
  private baseUrl: string;
  private authHeader: string | undefined;

  constructor(config: Pick<AppConfig, "gowaBaseUrl" | "gowaBasicAuth">) {
    this.baseUrl = config.gowaBaseUrl.replace(/\/+$/, "");
    if (config.gowaBasicAuth) {
      this.authHeader = `Basic ${Buffer.from(config.gowaBasicAuth, "utf8").toString("base64")}`;
    }
  }

  private async get(path: string, timeoutMs = FETCH_TIMEOUT_MS): Promise<unknown> {
    const url = `${this.baseUrl}${path}`;
    const res = await this.fetchRaw(url, timeoutMs);
    if (!res.ok) {
      throw new GowaUnavailable(`GOWA ${path} answered HTTP ${res.status}`);
    }
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      throw new GowaUnavailable(`GOWA ${path} did not return JSON`);
    }
    return unwrap(body);
  }

  /** Fetch with the configured Basic Auth; network errors become
   *  GowaUnavailable so callers can answer source_unavailable. */
  private async fetchRaw(url: string, timeoutMs: number): Promise<Response> {
    try {
      return await fetch(url, {
        headers: this.authHeader ? { Authorization: this.authHeader } : {},
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new GowaUnavailable(
        `GOWA unreachable at ${this.baseUrl}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /** 1. Connection status. */
  async status(timeoutMs = FETCH_TIMEOUT_MS): Promise<GowaStatus> {
    const data = await this.get("/app/status", timeoutMs);
    const o = (data !== null && typeof data === "object" ? (data as Record<string, unknown>) : {}) as Record<
      string,
      unknown
    >;
    const loggedIn =
      pick(o, "is_logged_in", "isLoggedIn", "logged_in") === true ||
      (typeof o.status === "string" && /connected|online/i.test(o.status));
    const connected =
      pick(o, "is_connected", "isConnected", "connected") === true || loggedIn;
    return { isLoggedIn: loggedIn, isConnected: connected, raw: data };
  }

  /** 2. List chats. */
  async listChats(): Promise<GowaChat[]> {
    const data = await this.get("/chats");
    if (!Array.isArray(data)) return [];
    return data
      .map((c): GowaChat | null => {
        if (c === null || typeof c !== "object") return null;
        const o = c as Record<string, unknown>;
        const jid = asString(pick(o, "jid", "JID", "id", "ID"));
        if (!jid) return null;
        const name = asString(pick(o, "name", "Name", "subject", "Subject")) ?? jid;
        const isGroup =
          pick(o, "is_group", "isGroup") === true || jid.endsWith("@g.us");
        return {
          jid,
          name,
          isGroup,
          lastMessageTime: normaliseTimestamp(pick(o, "last_message_time", "lastMessageTime", "updated_at")),
        };
      })
      .filter((c): c is GowaChat => c !== null);
  }

  /** 3. Get chat messages (newest first, as GOWA returns them). */
  async getChatMessages(chatJid: string, limit = 100): Promise<GowaMessage[]> {
    const data = await this.get(
      `/chat/${encodeURIComponent(chatJid)}/messages?limit=${Math.min(Math.max(limit, 1), 500)}`,
    );
    if (!Array.isArray(data)) return [];
    const out: GowaMessage[] = [];
    for (const raw of data) {
      const m = mapMessage(raw, chatJid);
      if (m) out.push(m);
    }
    return out;
  }

  /** 4. Group info. */
  async groupInfo(groupJid: string): Promise<GowaGroupInfo> {
    const data = await this.get(`/group/info?group_jid=${encodeURIComponent(groupJid)}`);
    const o = (data !== null && typeof data === "object" ? (data as Record<string, unknown>) : {}) as Record<
      string,
      unknown
    >;
    return {
      jid: groupJid,
      name: asString(pick(o, "name", "Name", "subject", "Subject")),
      raw: data,
    };
  }

  /** 5. Group participants. */
  async groupParticipants(groupJid: string): Promise<GowaParticipant[]> {
    const data = await this.get(`/group/participants?group_jid=${encodeURIComponent(groupJid)}`);
    if (!Array.isArray(data)) return [];
    return data
      .map((p): GowaParticipant | null => {
        if (p === null || typeof p !== "object") return null;
        const o = p as Record<string, unknown>;
        const jid = asString(pick(o, "jid", "JID", "id", "ID", "phone", "Phone"));
        if (!jid) return null;
        return {
          jid,
          name: asString(pick(o, "name", "Name", "push_name", "pushName", "notify", "Notify")),
        };
      })
      .filter((p): p is GowaParticipant => p !== null);
  }

  /**
   * 6. Media download (recorded design change — see the header).
   *
   * GOWA answers 200 with `{ results: { file_path, file_url, filename,
   * file_size } }` after it has pulled the media from WhatsApp. The
   * bytes themselves are served from GOWA's static route, which is
   * behind the same Basic Auth. Two calls, one file.
   *
   * `budgetMs` covers BOTH calls. A file WhatsApp no longer serves makes
   * the gateway wait a fixed ~30 s for the phone to re-upload it before
   * answering 410/403, so the first call gets most of the budget; the
   * second (the byte fetch, fast and local) gets what is left.
   *
   * The bytes are always fetched from THIS client's configured base URL.
   * GOWA reports an absolute `file_url`, but its host is whatever the
   * gateway was configured with — the credentials here belong to the
   * configured gateway only, so only the path is taken from the answer.
   */
  async downloadMedia(
    messageId: string,
    chatJid: string,
    budgetMs = 60_000,
  ): Promise<{ bytes: Uint8Array; filename: string | null; mime: string | null; size: number }> {
    const startedAt = Date.now();
    const path = `/message/${encodeURIComponent(messageId)}/download?phone=${encodeURIComponent(chatJid)}`;
    const res = await this.fetchRaw(`${this.baseUrl}${path}`, Math.min(budgetMs, MAX_GATEWAY_CALL_MS));
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      throw new GowaUnavailable("GOWA media download did not return JSON");
    }
    const o = (body !== null && typeof body === "object" ? (body as Record<string, unknown>) : {}) as Record<
      string,
      unknown
    >;
    const code = asString(pick(o, "code"));
    const results = unwrap(body);
    const r = (results !== null && typeof results === "object" ? (results as Record<string, unknown>) : {}) as Record<
      string,
      unknown
    >;
    if (!res.ok || (code && code !== "SUCCESS")) {
      const message = asString(pick(o, "message")) ?? `HTTP ${res.status}`;
      if (/status code (410|403)|timed out waiting for the phone/i.test(message)) {
        throw new GowaMediaExpired(message);
      }
      throw new GowaUnavailable(`GOWA media download failed: ${message}`);
    }
    const fileUrl = asString(pick(r, "file_url", "fileUrl", "url"));
    const filePath = asString(pick(r, "file_path", "filePath", "path"));
    const filename = asString(pick(r, "filename", "file_name", "fileName"));
    const mime = asString(pick(r, "mime", "content_type", "contentType"));
    const absolute = this.staticUrl(fileUrl, filePath);
    if (!absolute) {
      throw new GowaUnavailable("GOWA media download returned no file_url or file_path");
    }
    const remainingMs = budgetMs - (Date.now() - startedAt);
    if (remainingMs <= 0) {
      throw new GowaUnavailable("GOWA media download ran out of its time budget");
    }
    const fileRes = await this.fetchRaw(absolute, remainingMs);
    if (!fileRes.ok) {
      throw new GowaUnavailable(`GOWA media file answered HTTP ${fileRes.status}`);
    }
    // A JSON/plain body here means the static route answered with an
    // error page, not the file. Never store that as media.
    const ctype = (fileRes.headers.get("content-type") ?? "").toLowerCase();
    if (ctype.startsWith("application/json") || ctype.startsWith("text/")) {
      throw new GowaUnavailable("GOWA media file answered with a non-file content type");
    }
    const bytes = new Uint8Array(await fileRes.arrayBuffer());
    return { bytes, filename, mime, size: bytes.byteLength };
  }

  /** Resolve the static file to THIS gateway. Only the path is taken
   *  from GOWA's answer; the host is never trusted with our credentials. */
  private staticUrl(fileUrl: string | null, filePath: string | null): string | null {
    if (fileUrl) {
      try {
        const u = new URL(fileUrl);
        if (u.pathname.startsWith("/")) return `${this.baseUrl}${u.pathname}${u.search}`;
      } catch {
        // Not an absolute URL (e.g. "/statics/..."): fall through to the path.
      }
      if (fileUrl.startsWith("/")) return `${this.baseUrl}${fileUrl}`;
    }
    if (filePath) return `${this.baseUrl}/${filePath.replace(/^\/+/, "")}`;
    return null;
  }
}

/** The media is gone at the source (WhatsApp answered 410/403 and the
 *  gateway could not re-upload it). Not retryable. */
export class GowaMediaExpired extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GowaMediaExpired";
  }
}

/** Map one GOWA message object to our stored shape. GOWA's wire
 *  shape varies by version/endpoint, so the mapper tries the common
 *  field names and drops rows it cannot anchor (no id, chat, or
 *  timestamp) rather than inventing values. */
export function mapMessage(raw: unknown, fallbackChatJid: string): GowaMessage | null {
  if (raw === null || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const id = asString(pick(o, "id", "ID", "message_id", "messageId", "key_id", "KeyID"));
  if (!id) return null;
  const chatJid = asString(pick(o, "chat_jid", "chatJid", "ChatJID", "chat", "Chat", "jid", "JID")) ?? fallbackChatJid;
  const timestamp =
    normaliseTimestamp(pick(o, "timestamp", "Timestamp", "time", "Time", "created_at", "sent_at")) ?? null;
  if (!timestamp) return null;

  const senderJid = asString(pick(o, "sender_jid", "senderJid", "sender", "Sender", "from", "From", "participant"));
  const senderName = asString(
    pick(o, "sender_name", "senderName", "push_name", "pushName", "notify", "Notify", "sender_push_name"),
  );
  // Text lives in several possible keys; media messages carry a
  // caption instead of body text.
  const content =
    asString(pick(o, "content", "Content", "text", "Text", "body", "Body", "caption", "Caption", "message", "Message")) ??
    "";
  const mediaType = (
    asString(pick(o, "media_type", "mediaType", "MediaType", "type", "Type")) ?? ""
  ).toLowerCase();
  const filename = asString(pick(o, "filename", "file_name", "fileName", "FileName"));
  const fileLength = Number(pick(o, "file_length", "fileLength", "size", "Size") ?? 0) || 0;
  const isFromMe = pick(o, "is_from_me", "isFromMe", "from_me", "fromMe") === true;

  return {
    id,
    chatJid,
    senderJid,
    senderName,
    content,
    mediaType,
    filename,
    fileLength,
    isFromMe,
    timestamp,
  };
}
