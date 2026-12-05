// WhatsApp chat-export (.txt) parser — pure, no I/O, no database.
//
// The export is the phone's "Export chat → Without media" file. WhatsApp
// has used more than one line format over the years, and Android and iOS
// differ. Every supported form is listed below; anything that does not
// match is PARKED in `unparsed` with its line number and text, never
// guessed at.
//
//   Android, bracketed, dotted time (most common today):
//     [1/11/24, 09.00.12] Alice: body
//   Android, unbracketed, comma time:
//     1/11/24, 09.00 - Alice: body
//   iOS, bracketed, colon time (24h or 12h):
//     [01/11/2024, 09:00:12] Alice: body
//     [11/01/2024, 9:00:12 AM] Alice: body
//   System lines have no "sender: " and are reported separately.
//
// A line that does not start with a timestamp CONTINUES the previous
// message (multi-line messages). With no previous message it is parked.
//
// AMBIGUITY RULE: `d/m/yy` cannot say whether it is day- or month-first,
// and a 12-hour clock without AM/PM cannot say which half of the day it
// is. A three-part field (>12) or an AM/PM marker resolves it; otherwise
// the date is read day-first (what WhatsApp's Android export writes in
// most locales), a 12-hour value below 13 is read as 24-hour, and the
// parse result carries a note saying so. The import form takes the month
// from the operator, so a wrong guess shows up as an import report the
// operator can refuse before anything is stored.
import { isValidPeriod } from "./digest";

export interface ParsedMedia {
  /** Marker as written: image / video / audio / document / sticker / gif. */
  kind: string;
  /** `IMG-20261101-WA0001.jpg`, `document.pdf` … when the export names it. */
  filename: string | null;
  /** Text after the marker, e.g. "(file attached)". */
  suffix: string | null;
}

export interface ParsedMessage {
  /** ISO 8601 with the Jakarta offset, e.g. 2026-11-01T09:00:12+07:00. */
  timestamp: string;
  /** Display name exactly as the export wrote it; null for "You". */
  senderName: string | null;
  /** True when the line began "You: " (the exporting phone's owner). */
  fromMe: boolean;
  /** Body with the media marker removed; "" when the message was media only. */
  content: string;
  /** Media marker, when the export had one. */
  media: ParsedMedia | null;
}

export interface ParkedLine {
  /** 1-based line number in the uploaded file. */
  line: number;
  reason: string;
  /** Bounded copy of the line (never stored as a message). */
  text: string;
}

export interface SystemLine {
  line: number;
  timestamp: string;
  text: string;
}

export interface ParseResult {
  messages: ParsedMessage[];
  system: SystemLine[];
  unparsed: ParkedLine[];
  /** Format decisions worth showing in the import report. */
  notes: string[];
}

interface Stamp {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const BRACKET = /^\[([^\]]{6,32})\]\s?(.*)$/;
const DASH = /^(\d{1,2}[/.]\d{1,2}[/.]\d{2,4}),?\s+(\d{1,2}[.:]\d{2}(?:[.:]\d{2})?(?:\s*[AaPp][Mm])?)\s+-\s+(.*)$/;

/** Parse the date/time part ("1/11/24, 09.00.12" / "11/01/2024, 9:00 AM"). */
function parseStamp(raw: string, notes: string[]): Stamp | null {
  const cleaned = raw.replace(/[\u202f\u00a0]/g, " ").trim();
  const m = /^(\d{1,2})[/.](\d{1,2})[/.](\d{2,4}),?\s+(\d{1,2})[.:](\d{2})(?:[.:](\d{2}))?(?:\s*([AaPp][Mm]))?$/.exec(cleaned);
  if (!m) return null;
  const first = Number(m[1]);
  const second = Number(m[2]);
  const year = Number(m[3]) < 100 ? 2000 + Number(m[3]) : Number(m[3]);
  let hour = Number(m[4]);
  const minute = Number(m[5]);
  const sec = m[6] ? Number(m[6]) : 0;
  const ampm = m[7];

  // Day-first when the first field cannot be a month, or when neither
  // field settles it (the documented default).
  let month: number;
  let day: number;
  if (first > 12) {
    day = first;
    month = second;
  } else if (second > 12) {
    month = first;
    day = second;
  } else {
    // Neither field settles it: day-first is the documented default, so
    // 1/11 means 1 November — and the report says the choice was made.
    day = first;
    month = second;
    notes.push("ambiguous d/m/yy date read day-first");
  }

  if (ampm) {
    const isPm = ampm.toLowerCase() === "pm";
    if (hour === 12) hour = isPm ? 12 : 0;
    else if (isPm) hour += 12;
  } else if (hour <= 12) {
    notes.push("12-hour time without AM/PM read as 24-hour");
  }

  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || sec > 59) return null;
  if (new Date(Date.UTC(year, month - 1, day)).getUTCDate() !== day) return null; // 31/02 etc.
  return { year, month, day, hour, minute, second: sec };
}

/** ISO with the fixed Jakarta offset the rest of the store uses. */
function iso(stamp: Stamp): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${stamp.year}-${pad(stamp.month)}-${pad(stamp.day)}T${pad(stamp.hour)}:${pad(stamp.minute)}:${pad(stamp.second)}+07:00`;
}

const MEDIA_MARKER = /^(image|video|audio|document|sticker|gif)\s+omitted\b\s*(.*)$/i;
const DOCUMENT_NAMED = /^([^\s•]+\.\w{2,5})\s*(?:•\s*(.*))?$/;
const ANGLE_ATTACHED = /^<([^>]{1,200})>\s*(.*)$/;

/** `image omitted` / `document.pdf • 2 pages omitted` … or null. */
function mediaFrom(body: string): ParsedMedia | null {
  const trimmed = body.trim().replace(/^[\u200e\u200f\ufeff]+/, "");
  const marker = MEDIA_MARKER.exec(trimmed);
  if (marker) {
    let suffix = marker[2]?.trim() || null;
    let filename: string | null = null;
    if (suffix) {
      const doc = DOCUMENT_NAMED.exec(suffix);
      if (doc) {
        filename = doc[1]!.trim();
        suffix = doc[2]?.trim() || null;
      }
    }
    return { kind: marker[1]!.toLowerCase(), filename, suffix };
  }
  const doc = DOCUMENT_NAMED.exec(trimmed);
  if (doc) return { kind: "document", filename: doc[1]!.trim(), suffix: doc[2]?.trim() || null };
  const angle = ANGLE_ATTACHED.exec(trimmed);
  if (angle) return { kind: "attached", filename: angle[1]!.trim(), suffix: angle[2]?.trim() || null };
  return null;
}

/** System/notification lines that are not messages. */
const SYSTEM_PATTERNS = [
  /^messages and calls are end-to-end encrypted/i,
  /^messages to this chat and calls are now/i,
  /^you (joined|created|changed|left|added|were added|removed|deleted)/i,
  /^.{1,120} (added|removed|joined|left|changed the (group|subject|icon))/i,
  /^this message was deleted/i,
  /^missed (voice|video) call$/i,
  /^(joined|left) using an invite link/i,
];

/** The fixed preamble at the top of every export. It carries no
 *  timestamp, so it cannot be a `system` row; recognising it as the known
 *  preamble is not a guess — nothing else is skipped this way. */
const KNOWN_PREAMBLE = /^(messages and calls are end-to-end encrypted|messages to this chat and calls are now)/i;

interface Pending {
  stamp: Stamp;
  senderName: string | null;
  fromMe: boolean;
  line: number;
  chunks: string[];
}

/** Parse one export file. Lines that do not fit are parked, never guessed. */
export function parseExport(text: string): ParseResult {
  const out: ParseResult = { messages: [], system: [], unparsed: [], notes: [] };
  const lines = text.replace(/^\ufeff/, "").replace(/\r\n?/g, "\n").split("\n");
  let pending: Pending | null = null;

  const flush = () => {
    if (!pending) return;
    const body = pending.chunks.join("\n").trim();
    const line = pending.line;
    const stamp = pending.stamp;
    const senderName = pending.senderName;
    const fromMe = pending.fromMe;
    pending = null;
    if (body === "") {
      out.unparsed.push({ line, reason: "message body was empty after parsing", text: "" });
      return;
    }
    const media = mediaFrom(body);
    out.messages.push({
      timestamp: iso(stamp),
      senderName,
      fromMe,
      content: media ? "" : body,
      media,
    });
  };

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    const lineNo = i + 1;
    if (raw.trim() === "") {
      if (pending) pending.chunks.push("");
      continue;
    }

    let stamp: Stamp | null = null;
    let rest = "";
    const bracketed = BRACKET.exec(raw);
    if (bracketed) {
      stamp = parseStamp(bracketed[1]!, out.notes);
      rest = bracketed[2] ?? "";
    }
    if (!stamp) {
      const dashed = DASH.exec(raw);
      if (dashed) {
        stamp = parseStamp(`${dashed[1]}, ${dashed[2]}`, out.notes);
        rest = dashed[3] ?? "";
      }
    }

    if (!stamp) {
      // A line that LOOKS like a timestamped line but whose date/time is
      // invalid must be parked. Treating it as a continuation would fold a
      // malformed line into the previous message — guessing at content.
      const looksStamped = raw.startsWith("[") || /^\d{1,2}[/.]\d{1,2}[/.]\d{2,4},?\s/.test(raw);
      if (looksStamped) {
        out.unparsed.push({
          line: lineNo,
          reason: "line starts like a timestamped message but the date/time is not valid",
          text: raw.slice(0, 300),
        });
        continue;
      }
      if (pending) {
        pending.chunks.push(raw);
      } else if (KNOWN_PREAMBLE.test(raw.trim())) {
        // The export's fixed header; noted, never stored as a message.
        out.notes.push("export preamble skipped (encryption notice)");
      } else {
        out.unparsed.push({
          line: lineNo,
          reason: "line does not start with a timestamp and has no message to continue",
          text: raw.slice(0, 300),
        });
      }
      continue;
    }
    if (stamp.year < 2000 || stamp.year > 2100) {
      out.unparsed.push({ line: lineNo, reason: "timestamp year out of range", text: raw.slice(0, 300) });
      continue;
    }

    flush();
    // "sender: body" — a sender name is short and is not a URL scheme.
    const sep = rest.indexOf(": ");
    let senderName: string | null = null;
    let body = rest;
    if (sep > 0 && sep <= 64) {
      const candidate = rest.slice(0, sep).trim();
      if (candidate.length > 0 && !/^https?$/i.test(candidate)) {
        senderName = candidate;
        body = rest.slice(sep + 2);
      }
    }
    const fromMe = senderName !== null && /^(you|anda|kamu)$/i.test(senderName);
    if (isSystemLine(body, senderName !== null)) {
      out.system.push({ line: lineNo, timestamp: iso(stamp), text: body.slice(0, 300) });
      continue;
    }
    pending = { stamp, senderName: fromMe ? null : senderName, fromMe, line: lineNo, chunks: [body] };
  }
  flush();
  // One note per kind is enough for the report.
  out.notes = [...new Set(out.notes)];
  return out;
}

function isSystemLine(body: string, hasSender: boolean): boolean {
  if (hasSender) return false;
  return SYSTEM_PATTERNS.some((re) => re.test(body));
}

/** Month periods (`YYYY-MM`) that appear in a parse result. */
export function periodsIn(result: ParseResult): string[] {
  const set = new Set<string>();
  for (const m of result.messages) {
    const p = m.timestamp.slice(0, 7);
    if (isValidPeriod(p)) set.add(p);
  }
  return [...set].sort();
}
