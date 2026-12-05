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
//
// Identifier rule (applied to every exported message):
//   - chat_jid / sender_jid are exported only as SHA-256 hashes.
//   - sender_name is exported as a SHA-256 hash when it is itself a bare
//     phone number (WhatsApp shows the raw number until a display name is
//     set, so `sender_name` can equal the number). The row then carries
//     `sender_name_masked: true`.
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

/** True when a display name is really a phone number (+62 822-…, 62822…). */
export function isBarePhoneNumber(value: string | null | undefined): boolean {
  if (!value) return false;
  const v = value.trim();
  if (!/^\+?[\d\s().-]+$/.test(v)) return false;
  const digits = v.replace(/\D/g, "");
  return digits.length >= 7 && digits.length <= 15;
}

/** A bare phone number is replaced by the SHA-256 of its digits, the same
 *  treatment JID fields get. Returns the masked value and whether it was
 *  masked, so callers can say so instead of implying a real name. */
export function maskPhoneName(name: string): { value: string; masked: boolean } {
  if (!isBarePhoneNumber(name)) return { value: name, masked: false };
  return { value: sha256Hex(name.trim().replace(/\D/g, "")), masked: true };
}

/** sender_name for exports: a bare phone number is hashed (see header). */
export function maskSenderName(name: string | null): string | null {
  if (name === null) return null;
  return maskPhoneName(name).value;
}

/** Chat display name for exports. A direct chat's name can be the raw
 *  phone number itself, so the same rule applies to the chat scope, the
 *  Markdown title and the download filename. */
export function maskChatName(name: string): { value: string; masked: boolean } {
  return maskPhoneName(name);
}

export type ExportMessage = {
  id: string;
  /** SHA-256 of the chat JID — a direct chat's JID is a phone number,
   *  so it is hashed like sender JIDs, never exported raw. */
  chat_jid_hash: string;
  /** Display name; a bare phone number becomes SHA-256 (see header). */
  sender_name: string | null;
  /** True when sender_name was a bare phone number and is now a hash. */
  sender_name_masked: boolean;
  /** SHA-256 of the sender JID — never the raw phone-number JID. */
  sender_jid_hash: string | null;
  timestamp: string;
  content: string | null;
  media_type: string;
  filename: string | null;
  file_length: number | null;
  /** True once the file itself is stored and served by the app. */
  media_downloaded: boolean;
};

export type ExportScope =
  | {
      type: "chat";
      chat_jid_hash: string;
      /** Display name; a bare phone number is already a SHA-256 hash. */
      chat_name: string;
      /** True when chat_name was a bare phone number and is now a hash. */
      chat_name_masked: boolean;
    }
  | { type: "month"; month: string };

function toExportMessage(row: Record<string, unknown>): ExportMessage {
  const rawName = (row.sender_name as string | null) ?? null;
  const masked = isBarePhoneNumber(rawName);
  const senderName = maskSenderName(rawName);
  const localPath = (row.media_path as string | null) ?? null;
  return {
    id: String(row.id),
    chat_jid_hash: sha256Hex(String(row.chat_jid)),
    sender_name: senderName,
    sender_name_masked: masked,
    sender_jid_hash: row.sender_jid ? sha256Hex(String(row.sender_jid)) : null,
    timestamp: String(row.timestamp),
    content: maskSecrets(row.content as string | null),
    media_type: String(row.media_type ?? ""),
    filename: (row.filename as string | null) ?? null,
    file_length: (row.file_length as number | null) ?? null,
    media_downloaded: localPath !== null && localPath !== "",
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
      "Some passcodes and tokens in message text are replaced with [REDACTED]. JID fields are SHA-256 hashes, which are pseudonyms; a sender_name that is a bare phone number is exported as a SHA-256 hash too (sender_name_masked: true). Other sensitive data may remain; review before sharing.",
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
    "> Some passcodes and tokens in message text are replaced with `[REDACTED]`. JID fields are SHA-256 hashes, which are pseudonyms; a sender name that is a bare phone number is shown as a SHA-256 hash too. Other sensitive data may remain; review before sharing.",
    "",
  ];
  if (scope.type === "chat") {
    lines.push(`Chat: ${scope.chat_name}`, "");
    if (scope.chat_name_masked) {
      lines.push("> The chat name is a bare phone number; it is shown as its SHA-256 hash.", "");
    }
  }
  let day = "";
  for (const m of messages) {
    const d = m.timestamp.slice(0, 10);
    if (d !== day) {
      day = d;
      lines.push(`## ${day}`, "");
    }
    const time = m.timestamp.slice(11, 16);
    const media = m.media_type
      ? ` [${m.media_type}${m.filename ? `: ${m.filename}` : ""}${m.file_length ? ` (${m.file_length} bytes)` : ""}${m.media_downloaded ? " — file stored in the app" : " — metadata only"}]`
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
