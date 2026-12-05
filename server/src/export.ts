// Exports — server-side, authenticated, from history.db only.
//
// Endpoints (all behind the session guard in app.ts):
//   GET /api/export/chat/:jid?format=json|md
//   GET /api/export/month/:yyyymm?format=json|md
//   GET /api/export/backup          (dated VACUUM INTO copy download)
//
// Chat and month exports read `messages` and `chats`, not authentication
// tables or the environment. JID fields are hashed, but hashes are only
// pseudonyms. Names, filenames, and message text can contain sensitive data.
// The backup endpoint returns a full database copy, including auth data.
//
// Masking rule (applied to chat and month export message bodies):
//   Some passcodes and tokens pasted into chat are replaced with [REDACTED]:
//     1. Labelled secrets — `passcode: <value>`, `pwd=...`,
//        `password: ...`, `token: ...`, `api-key=...`, `secret: ...`
//        (case-insensitive, label kept, value replaced).
//     2. Join-URL parameters — `?pwd=...`, `&pwd=...`, `?p=...`
//        (Teams), `signature=...` in any URL (Zoom invite signatures).
//     3. `Meeting ID:` lines are NOT masked (an ID alone joins
//        nothing without the passcode, which rule 1/2 removes).
//   Masking is not exhaustive and does not change the stored message.
//   Review exports for secrets and other sensitive data before sharing.
import type { Database } from "bun:sqlite";
import { sha256Hex } from "./db";

export const REDACTED = "[REDACTED]";

const LABELLED_SECRET =
  /(\b(?:passcode|pwd|password|passwd|token|api[-_ ]?key|secret)\b\s*[:=]\s*)([^\s,;]+)/gi;
const JOIN_URL_PARAM = /([?&](?:pwd|p|signature|token|api[-_]?key)=)([^&\s"']+)/gi;

/** Mask passcodes / tokens in message text. See the header for the rule. */
export function maskSecrets(text: string | null): string | null {
  if (text === null) return null;
  return text.replace(LABELLED_SECRET, `$1${REDACTED}`).replace(JOIN_URL_PARAM, `$1${REDACTED}`);
}

export type ExportMessage = {
  id: string;
  /** SHA-256 of the chat JID — a direct chat's JID is a phone number,
   *  so it is hashed like sender JIDs, never exported raw. */
  chat_jid_hash: string;
  sender_name: string | null;
  /** SHA-256 of the sender JID — never the raw phone-number JID. */
  sender_jid_hash: string | null;
  timestamp: string;
  content: string | null;
  media_type: string;
  filename: string | null;
  file_length: number | null;
};

export type ExportScope =
  | { type: "chat"; chat_jid_hash: string; chat_name: string }
  | { type: "month"; month: string };

function toExportMessage(row: Record<string, unknown>): ExportMessage {
  return {
    id: String(row.id),
    chat_jid_hash: sha256Hex(String(row.chat_jid)),
    sender_name: (row.sender_name as string | null) ?? null,
    sender_jid_hash: row.sender_jid ? sha256Hex(String(row.sender_jid)) : null,
    timestamp: String(row.timestamp),
    content: maskSecrets(row.content as string | null),
    media_type: String(row.media_type ?? ""),
    filename: (row.filename as string | null) ?? null,
    file_length: (row.file_length as number | null) ?? null,
  };
}

export function fetchChatMessages(db: Database, jid: string): ExportMessage[] {
  const rows = db
    .query("SELECT * FROM messages WHERE chat_jid = ? ORDER BY timestamp ASC, id ASC")
    .all(jid) as Record<string, unknown>[];
  return rows.map(toExportMessage);
}

export function fetchMonthMessages(db: Database, month: string): ExportMessage[] {
  // Stored timestamps carry a +07:00 offset, so the date part as
  // written IS the Jakarta wall date (db.ts jakartaMonth). A month is
  // therefore a plain prefix match on YYYY-MM.
  const rows = db
    .query("SELECT * FROM messages WHERE substr(timestamp, 1, 7) = ? ORDER BY timestamp ASC, id ASC")
    .all(month) as Record<string, unknown>[];
  return rows.map(toExportMessage);
}

export function buildJsonExport(scope: ExportScope, messages: ExportMessage[]): Record<string, unknown> {
  return {
    exported_at: new Date().toISOString(),
    source: "WhatsApp Digest — history.db (single store)",
    scope,
    message_count: messages.length,
    masking:
      "Some passcodes and tokens in message text are replaced with [REDACTED]. JID fields are SHA-256 hashes, which are pseudonyms. Other sensitive data may remain; review before sharing.",
    messages,
  };
}

export function buildMarkdownExport(scope: ExportScope, messages: ExportMessage[]): string {
  const title =
    scope.type === "chat"
      ? `# Chat export — ${scope.chat_name}`
      : `# Month export — ${scope.month}`;
  const lines: string[] = [
    title,
    "",
    `Exported ${new Date().toISOString()} from WhatsApp Digest (history.db).`,
    `Messages: ${messages.length}.`,
    "",
    "> Some passcodes and tokens in message text are replaced with `[REDACTED]`. JID fields are SHA-256 hashes, which are pseudonyms. Other sensitive data may remain; review before sharing.",
    "",
  ];
  if (scope.type === "chat") lines.push(`Chat: ${scope.chat_name}`, "");
  let day = "";
  for (const m of messages) {
    const d = m.timestamp.slice(0, 10);
    if (d !== day) {
      day = d;
      lines.push(`## ${day}`, "");
    }
    const time = m.timestamp.slice(11, 16);
    const media = m.media_type
      ? ` [${m.media_type}${m.filename ? `: ${m.filename}` : ""}${m.file_length ? ` (${m.file_length} bytes)` : ""} — metadata only]`
      : "";
    const body = m.content ? m.content.replace(/\n/g, "\n  ") : "_no text in stored row_";
    lines.push(`- **${time}** ${m.sender_name ?? "Unknown"}: ${body}${media}`);
  }
  lines.push("");
  return lines.join("\n");
}

/** Validate a `yyyymm` path param (e.g. 202611) into a `YYYY-MM` month, or null. */
export function parseMonthParam(yyyymm: string): string | null {
  const m = /^(\d{4})(\d{2})$/.exec(yyyymm);
  if (!m) return null;
  const month = Number(m[2]);
  if (month < 1 || month > 12) return null;
  return `${m[1]}-${m[2]}`;
}
