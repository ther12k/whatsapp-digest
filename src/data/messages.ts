import { pad } from '@/lib/utils';

// Message row shape — the TYPE only. No message rows are bundled here
// anymore: every message the UI shows comes from /api/* (history.db,
// the single store) through src/lib/live.tsx. The 72-row verbatim
// bundle that used to live in this file (RAW / MESSAGES / TOTAL /
// perDay) was retired in the single-store pass (Dec 2026): it was a
// second, frozen copy of the archive that drifted the moment sync
// added a message, and it shipped raw message text in the JS bundle.
export type Kind = 'text' | 'photo' | 'media';
export type MonthKey = '2026-11' | '2026-12';

export type Message = {
  /** Real WhatsApp message id from history.db. */
  gid: string;
  chatId: string;
  senderId: string;
  /** Sender key — a synced row's real JID from the server; an imported row
   *  has none, so its stored name stands in (see senderKeyFor). The UI
   *  never ships it in an export (hashed there). */
  senderJid: string;
  /** Real sender display name from the database. */
  senderName: string;
  day: string;
  time: string;
  kind: Kind;
  /** Verbatim message text, or null when the stored row has no text (media-only). */
  body: string | null;
  /** Raw media_type from the database: '' | document | image | video. */
  mediaType: string;
  filename: string;
  fileLength: number;
  /** Server-side file state: 'downloaded' when /api/media/:id/file serves
   *  the real bytes; null (no row yet), 'failed', or 'expired' (WhatsApp
   *  no longer lets GOWA re-upload the original). */
  mediaFetchState: string | null;
  hash: string;
  chunk: number;
  month: MonthKey;
};

export function kindLabel(m: Message): string {
  if (m.mediaType === 'document') return 'Document';
  if (m.mediaType === 'image') return 'Image';
  if (m.mediaType === 'video') return 'Video';
  if (m.mediaType === 'audio' || m.mediaType === 'ptt') return 'Voice note';
  return 'Text';
}

/** Human-readable file size for a media attachment. */
export function fmtBytes(n: number): string {
  if (!n) return '0 B';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

export { pad };
