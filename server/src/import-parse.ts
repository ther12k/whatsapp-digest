// WhatsApp chat-export (.txt) parser — pure, no I/O, no database.
//
// The export is the phone's "Export chat → Without media" file. WhatsApp
// has used more than one line format over the years, and Android and iOS
// differ. Every supported form is listed below; a line that starts like a
// timestamped message but does not parse is PARKED in `unparsed` with its
// line number, never guessed at.
//
//   Android, bracketed, dotted time (most common today):
//     [1/11/24, 09.00.12] Alice: body
//   Android, unbracketed, comma time:
//     1/11/24, 09.00 - Alice: body
//   iOS, bracketed, colon time (24h or 12h):
//     [01/11/2024, 09:00:12] Alice: body
//     [11/01/2024, 9:00:12 AM] Alice: body
//   iOS media: ‎<Media omitted>  /  ‎<attached: 00000001-PHOTO-2024-11-01-WA0001.jpg>
//   Android media: ‎image omitted, ‎video omitted, report.pdf • 2 pages omitted
//
// A line that does not start with a timestamp CONTINUES the previous
// message (multi-line messages). With no previous message it is parked.
//
// SENDER RULE: every message in an export is written "sender: body". A
// timestamped line WITHOUT that prefix is a notification (call, group
// change, deleted message, …) in whatever language the phone uses, so it
// is counted as a system line and never stored as a message. A separator
// that cannot be a sender (a name of 65 characters or more, an empty one)
// does not make a notification: the line stays a message without a sender,
// because a notification's text is never stored and a real message from
// someone with a long name must not be lost that way.
//
// DATE ORDER: `d/m/yy` cannot say whether it is day- or month-first. A
// date with one field above 12 settles itself. For the rest the order is
// the one the operator chose, else the one the file's own unambiguous
// dates indicate, else day-first — and the result says which applied.
// A 12-hour value without AM/PM is read as 24-hour (a phone on a 12-hour
// clock always prints AM/PM).
import { isValidPeriod } from "./digest";

export type DateOrder = "auto" | "dmy" | "mdy";

export interface ParsedMedia {
  /** Marker as written: image / video / audio / document / sticker / gif /
   *  ptt. `media` when iOS wrote `<Media omitted>` (type unknown) and
   *  `attached` when an iOS attachment's name does not say what it is. */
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
  /** 1-based line number of the message's first line in the uploaded file. */
  line: number;
}

/** A line the parser refused to place. The text is NOT carried: the
 *  operator has the export and the line number. */
export interface ParkedLine {
  line: number;
  reason: string;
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

export interface ParseOptions {
  /** `auto` (default): let the file's unambiguous dates decide. */
  dateOrder?: DateOrder;
}

interface Stamp {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

type ResolvedOrder = "dmy" | "mdy";

const BRACKET = /^\[([^\]]{6,40})\]\s?(.*)$/;
const DASH = /^(\d{1,2}[/.]\d{1,2}[/.]\d{2,4}),?\s+(\d{1,2}[.:]\d{2}(?:[.:]\d{2})?(?:\s*[AaPp][Mm])?)\s+-\s+(.*)$/;
const DATE_FIELDS = /^(\d{1,2})[/.](\d{1,2})[/.]\d{2,4}\b/;

/** The line shape of a timestamped message. Used only to park a line whose
 *  stamp failed to parse. Deliberately narrow: a normal continuation line
 *  may start with "[" (a checklist) or with a date ("12/11/24 is the
 *  deadline") and must stay part of its message. */
const STAMPED_BRACKET = /^\[\s*(?:\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}|\d{4}-\d{1,2}-\d{1,2})\b[^\]]{0,40}\]/;
const STAMPED_DASH = /^\d{1,2}[/.]\d{1,2}[/.]\d{2,4},?\s+\d{1,2}[.:]\d{2}/;

/** Date/time part ("1/11/24, 09.00.12" / "11/01/2024, 9:00 AM"). */
const STAMP = /^(\d{1,2})[/.](\d{1,2})[/.](\d{2,4}),?\s+(\d{1,2})[.:](\d{2})(?:[.:](\d{2}))?(?:\s*([AaPp][Mm]))?$/;

/** Parse the date/time part. `state.ambiguous` records that the order
 *  decided a date neither field settled. */
function parseStamp(raw: string, order: ResolvedOrder, state: { ambiguous: boolean }): Stamp | null {
  const cleaned = raw.replace(/[\u202f\u00a0]/g, " ").trim();
  const m = STAMP.exec(cleaned);
  if (!m) return null;
  const first = Number(m[1]);
  const second = Number(m[2]);
  const year = Number(m[3]) < 100 ? 2000 + Number(m[3]) : Number(m[3]);
  let hour = Number(m[4]);
  const minute = Number(m[5]);
  const sec = m[6] ? Number(m[6]) : 0;
  const ampm = m[7];

  let month: number;
  let day: number;
  if (first > 12) {
    // Only a day can be above 12: the date settles itself.
    day = first;
    month = second;
  } else if (second > 12) {
    month = first;
    day = second;
  } else {
    day = order === "dmy" ? first : second;
    month = order === "dmy" ? second : first;
    state.ambiguous = true;
  }

  if (ampm) {
    const isPm = ampm.toLowerCase() === "pm";
    if (hour === 12) hour = isPm ? 12 : 0;
    else if (isPm) hour += 12;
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

/** iOS prefixes some lines (media above all) with a left-to-right mark,
 *  and writes it inside media markers too. It is formatting, not text. */
const DIRECTION_MARKS = /^[\u200e\u200f\ufeff]+|[\u200e\u200f\ufeff]+$/g;
function stripMarks(line: string): string {
  return line.replace(DIRECTION_MARKS, "");
}

const MEDIA_MARKER = /^(image|video|audio|document|sticker|gif)\s+omitted\b\s*(.*)$/i;
const IOS_MEDIA_OMITTED = /^<media omitted>$/i;
const IOS_ATTACHED = /^<\s*attached:\s*([^>]{1,200})>\s*(.*)$/i;
const DOCUMENT_NAMED = /^([^\s•<>\u200e\u200f]+\.[a-z0-9]{2,5})\s*(?:[•-]\s*)?(.*)$/i;
/** What an export writes after a document's name. Without one of these a
 *  bare "Schedule.xlsx" is a text message that looks like a file. */
const ATTACHMENT_PHRASE = /^(?:\(file attached\)|file attached|\d+ pages? omitted|\(\d+ pages?(?: omitted)?\))$/i;

/** The file classes media matching works in. */
export type MediaClass = "image" | "video" | "audio" | "document";

const EXTENSION_CLASS: Record<MediaClass, readonly string[]> = {
  image: ["jpg", "jpeg", "jfif", "png", "gif", "webp", "heic", "heif", "bmp", "avif", "tif", "tiff"],
  video: ["mp4", "mov", "3gp", "webm", "mkv", "m4v", "avi"],
  audio: ["mp3", "m4a", "aac", "ogg", "opus", "wav", "amr", "flac"],
  document: ["pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "csv", "txt", "zip", "rar", "7z", "apk", "epub", "vcf"],
};
const MIME_CLASS: [RegExp, MediaClass][] = [
  [/^image\//, "image"],
  [/^video\//, "video"],
  [/^audio\//, "audio"],
];

export function extensionOf(filename: string): string {
  const m = /\.([a-z0-9]{1,6})$/i.exec(filename);
  return m ? m[1]!.toLowerCase() : "";
}

export function classOfExtension(filename: string): MediaClass | null {
  const ext = extensionOf(filename);
  for (const cls of Object.keys(EXTENSION_CLASS) as MediaClass[]) {
    if (EXTENSION_CLASS[cls].includes(ext)) return cls;
  }
  return null;
}

/** `application/pdf` and `application/zip` are documents; other unknown
 *  types are not classified rather than guessed. */
export function classOfMime(mime: string | null): MediaClass | null {
  if (!mime) return null;
  for (const [re, cls] of MIME_CLASS) if (re.test(mime)) return cls;
  if (mime === "application/pdf" || mime === "application/zip") return "document";
  return null;
}

/** The class a placeholder's file must be in, or null when the export
 *  does not say (iOS `<Media omitted>`, an unnamed iOS attachment). */
export function classOfMedia(kind: string): MediaClass | null {
  const k = kind.toLowerCase();
  if (k === "image" || k === "sticker") return "image";
  if (k === "video" || k === "gif") return "video";
  if (k === "audio" || k === "ptt") return "audio";
  if (k === "document") return "document";
  return null;
}

/** iOS attachment names carry the type as a token. */
const IOS_KIND_TOKEN = /(?:^|[-_ ])(PHOTO|IMG|IMAGE|VIDEO|AUDIO|PTT|VOICE|STICKER|DOCUMENT|DOC)(?:[-_ .]|$)/i;

function iosKindOf(filename: string): string {
  const token = IOS_KIND_TOKEN.exec(filename)?.[1]?.toLowerCase();
  if (token === "photo" || token === "img" || token === "image") return "image";
  if (token === "video") return "video";
  if (token === "audio") return "audio";
  if (token === "ptt" || token === "voice") return "ptt";
  if (token === "sticker") return "sticker";
  if (token === "document" || token === "doc") return "document";
  return "attached";
}

/** The media marker a body starts with, or null for plain text. */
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
  if (IOS_MEDIA_OMITTED.test(trimmed)) return { kind: "media", filename: null, suffix: null };
  const attached = IOS_ATTACHED.exec(trimmed);
  if (attached) {
    const filename = attached[1]!.trim();
    return { kind: iosKindOf(filename), filename, suffix: attached[2]?.trim() || null };
  }
  const doc = DOCUMENT_NAMED.exec(trimmed);
  if (doc && doc[2] && ATTACHMENT_PHRASE.test(doc[2].trim())) {
    return { kind: "document", filename: doc[1]!.trim(), suffix: null };
  }
  return null;
}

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

/** The two date fields of a line that carries a full timestamp, or null
 *  when the line is not shaped like a timestamped message. */
function stampDateFields(line: string): [number, number] | null {
  const bracketed = BRACKET.exec(line);
  const dashed = bracketed ? null : DASH.exec(line);
  const raw = bracketed ? bracketed[1] : dashed ? `${dashed[1]}, ${dashed[2]}` : null;
  if (raw === null) return null;
  const m = DATE_FIELDS.exec(raw.trim());
  return m ? [Number(m[1]), Number(m[2])] : null;
}

/** Which order the ambiguous dates are read in, and what to tell the
 *  operator about it. */
function resolveDateOrder(lines: string[], requested: DateOrder): { order: ResolvedOrder; note: string | null } {
  let dmyOnly = 0;
  let mdyOnly = 0;
  for (const line of lines) {
    const fields = stampDateFields(line);
    if (!fields) continue;
    const [first, second] = fields;
    if (first > 12 && second <= 12) dmyOnly += 1;
    else if (second > 12 && first <= 12) mdyOnly += 1;
  }
  if (requested !== "auto") {
    // A date with a field above 12 is read as written whatever the order:
    // the choice applies to the other dates only. Stamps that contradict
    // it are a sign the choice may be wrong for those.
    const contradicting = requested === "dmy" ? mdyOnly : dmyOnly;
    const chosen = requested === "dmy" ? "day" : "month";
    const other = requested === "dmy" ? "month" : "day";
    return {
      order: requested,
      note:
        contradicting > 0
          ? `${contradicting} timestamp(s) in the file can only be ${other}-first: those settle themselves whatever order is chosen, so check that ${chosen}-first is right for the rest of the file`
          : null,
    };
  }
  if (mdyOnly > dmyOnly) {
    return dmyOnly > 0
      ? { order: "mdy", note: `the file mixes date orders (${mdyOnly} month-only, ${dmyOnly} day-only); ambiguous dates were read month-first` }
      : { order: "mdy", note: `dates read month-first: ${mdyOnly} timestamp(s) in the file can only be month-first` };
  }
  if (dmyOnly > 0) {
    return mdyOnly > 0
      ? { order: "dmy", note: `the file mixes date orders (${dmyOnly} day-only, ${mdyOnly} month-only); ambiguous dates were read day-first` }
      : { order: "dmy", note: `dates read day-first: ${dmyOnly} timestamp(s) in the file can only be day-first` };
  }
  // Nothing in the file settles it: day-first is the documented default,
  // and the caller's note says so only if an ambiguous date is met.
  return { order: "dmy", note: null };
}

/** Parse one export file. Lines that do not fit are parked, never guessed. */
export function parseExport(text: string, opts: ParseOptions = {}): ParseResult {
  const out: ParseResult = { messages: [], system: [], unparsed: [], notes: [] };
  const lines = text.replace(/\r\n?/g, "\n").split("\n").map(stripMarks);
  const resolved = resolveDateOrder(lines, opts.dateOrder ?? "auto");
  const state = { ambiguous: false };
  if (resolved.note) out.notes.push(resolved.note);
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
      out.unparsed.push({ line, reason: "message body was empty after parsing" });
      return;
    }
    const media = mediaFrom(body);
    out.messages.push({
      timestamp: iso(stamp),
      senderName,
      fromMe,
      content: media ? "" : body,
      media,
      line,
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
      stamp = parseStamp(bracketed[1]!, resolved.order, state);
      rest = bracketed[2] ?? "";
    }
    if (!stamp) {
      const dashed = DASH.exec(raw);
      if (dashed) {
        stamp = parseStamp(`${dashed[1]}, ${dashed[2]}`, resolved.order, state);
        rest = dashed[3] ?? "";
      }
    }

    if (!stamp) {
      if (STAMPED_BRACKET.test(raw) || STAMPED_DASH.test(raw)) {
        // Shaped like a timestamped message, but the date/time is not
        // valid. Folding it into the previous message would guess.
        out.unparsed.push({ line: lineNo, reason: "line starts like a timestamped message but its date/time is not valid" });
        continue;
      }
      if (pending) {
        pending.chunks.push(raw);
      } else if (KNOWN_PREAMBLE.test(raw.trim())) {
        out.notes.push("export preamble skipped (encryption notice)");
      } else {
        out.unparsed.push({
          line: lineNo,
          reason: "line does not start with a timestamp and has no message to continue",
        });
      }
      continue;
    }
    if (stamp.year < 2000 || stamp.year > 2100) {
      out.unparsed.push({ line: lineNo, reason: "timestamp year out of range" });
      continue;
    }

    flush();
    // "sender: body" — a sender name is short and is not a URL scheme.
    const sep = rest.indexOf(": ");
    let senderName: string | null = null;
    let body = rest;
    let hasSender = false;
    if (sep > 0 && sep <= 64) {
      const candidate = rest.slice(0, sep).trim();
      if (candidate.length > 0 && !/^https?$/i.test(candidate)) {
        senderName = candidate;
        body = rest.slice(sep + 2);
        hasSender = true;
      }
    } else if (sep === -1 && /^[^:]{1,64}:$/.test(rest)) {
      // "Name:" alone: the body starts on the next line.
      senderName = rest.slice(0, -1).trim();
      body = "";
      hasSender = true;
    }
    // A separator that is present but cannot be a sender — a name of 65
    // characters or more, an empty one, an "http:" in the body — leaves
    // the line a MESSAGE without a sender, whole. It is not treated as a
    // notification: notification text is never stored, so that would
    // delete a real message from someone with a long name.
    if (!hasSender && sep === -1) {
      // No "sender: " anywhere: a notification line, in any language.
      out.system.push({ line: lineNo, timestamp: iso(stamp), text: body.slice(0, 300) });
      continue;
    }
    const fromMe = hasSender && /^(you|anda|kamu)$/i.test(senderName!);
    pending = { stamp, senderName: fromMe ? null : senderName, fromMe, line: lineNo, chunks: [body] };
  }
  flush();
  // Only when nobody chose: an explicit order needs no warning that the
  // file could not confirm it.
  if (state.ambiguous && resolved.note === null && (opts.dateOrder ?? "auto") === "auto") {
    out.notes.push("dates read day-first: no date in the file settles the order (choose Month first if the phone writes m/d/y)");
  }
  // One note per kind is enough for the report.
  out.notes = [...new Set(out.notes)];
  return out;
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
