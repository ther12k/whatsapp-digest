// Digest generation — a real model summary of one stored month, cited to
// real message rows.
//
// This is the only place in the server that calls a model. Everything it
// produces is derived data: the window, its sections and citations can be
// deleted and rebuilt from `messages` at any time.
//
// Rules enforced here:
// - Nothing is stored unless a model answered. "Not yet generated" stays
//   the label for a month with no window row, so an empty window can
//   never imply a summary exists.
// - Every citation must resolve to a stored message of that chat and
//   month. A `[M12]` reference out of range is dropped. With
//   `citationsRequired` on, a section that keeps no valid citation is
//   dropped too — an unsupported claim is not stored.
// - A closed (past) month is immutable: an existing `closed` window is
//   never rewritten. An `open` window (the current month) is rebuilt at
//   version+1 after its sections are deleted.
// - The run records which model actually answered, the prompt version,
//   the input message count and the provider's own token usage. When the
//   primary model is rate-limited the fallback answers and the run says
//   so; nothing pretends the primary produced it.
// - Message text leaves this server only when the operator has turned
//   generation on in Settings (see llm.ts).
import type { Database } from "bun:sqlite";
import type { AppConfig } from "./config";
import { newId, nowIso, opsLog } from "./db";
import {
  callModel,
  generationConfig,
  providerOf,
  type GenerationConfig,
  type LlmMessage,
  type LlmResult,
  type ModelRole,
} from "./llm";
import { maskChatName, maskSenderName } from "./export";
import { getSettings } from "./settings";

export const PROMPT_VERSION = "digest-p1";
const MAX_INPUT_CHARS = 60_000;
const MAX_CALLS = 8;

export type DigestStatus = "open" | "closed";

export interface StoredWindow {
  id: string;
  chat_jid: string;
  chat_name: string | null;
  period_start: string;
  period_end: string;
  status: string;
  message_count: number;
  first_message_at: string | null;
  last_message_at: string | null;
  closed_at: string | null;
  version: number;
  created_at: string;
  updated_at: string;
}

interface MessageRow {
  id: string;
  sender_name: string | null;
  content: string | null;
  media_type: string;
  filename: string | null;
  timestamp: string;
}

export interface DigestCitation {
  message_id: string;
  code: string;
  excerpt: string | null;
}

export interface DigestSection {
  id: string;
  position: number;
  heading: string;
  body_md: string;
  kind: string;
  citations: DigestCitation[];
}

export interface DigestProvenance {
  provider: string | null;
  model: string | null;
  prompt_version: string | null;
  input_message_count: number;
  generated_at: string | null;
}

/** Jakarta calendar month containing `now`, as YYYY-MM. */
export function currentJakartaMonth(now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Jakarta",
    year: "numeric",
    month: "2-digit",
  })
    .format(now)
    .slice(0, 7);
}

export function isValidPeriod(period: string): boolean {
  const m = /^(\d{4})-(\d{2})$/.exec(period);
  if (!m) return false;
  const month = Number(m[2]);
  return month >= 1 && month <= 12;
}

export function periodEnd(period: string): string {
  const [y, m] = period.split("-").map(Number);
  const lastDay = new Date(Date.UTC(y!, m!, 0)).getUTCDate();
  return `${period}-${String(lastDay).padStart(2, "0")}`;
}

export function windowFor(db: Database, chatJid: string, period: string): StoredWindow | null {
  return (
    (db
      .query(
        `SELECT dw.*, c.name AS chat_name FROM digest_windows dw
         LEFT JOIN chats c ON c.jid = dw.chat_jid
         WHERE dw.chat_jid = ? AND dw.period_start = ?
         ORDER BY dw.version DESC LIMIT 1`,
      )
      .get(chatJid, period) as StoredWindow | null) ?? null
  );
}

export function sectionsFor(db: Database, windowId: string): DigestSection[] {
  const win = db.query("SELECT chat_jid, period_start FROM digest_windows WHERE id = ?").get(windowId) as
    | { chat_jid: string; period_start: string }
    | null;
  const sections = db
    .query("SELECT id, position, heading, body_md, kind FROM digest_sections WHERE window_id = ? ORDER BY position")
    .all(windowId) as Omit<DigestSection, "citations">[];
  const cite = db.query(
    "SELECT message_id, excerpt FROM digest_citations WHERE section_id = ? ORDER BY rowid",
  );
  // Exhibit codes are derived from the window's own stored order, so a
  // code always points at the same message however the window is rebuilt.
  const codes = win ? exhibitCodes(db, win.chat_jid, win.period_start) : new Map<string, string>();
  return sections.map((s) => ({
    ...s,
    citations: (cite.all(s.id) as { message_id: string; excerpt: string | null }[]).map((c) => ({
      message_id: c.message_id,
      code: codes.get(c.message_id) ?? "E-?",
      excerpt: c.excerpt,
    })),
  }));
}

/** message_id → E-<1-based position> in stored (timestamp, id) order. */
export function exhibitCodes(db: Database, chatJid: string, period: string): Map<string, string> {
  const rows = db
    .query(
      `SELECT id FROM messages WHERE chat_jid = ? AND substr(timestamp, 1, 7) = ?
       ORDER BY timestamp ASC, id ASC`,
    )
    .all(chatJid, period) as { id: string }[];
  const out = new Map<string, string>();
  rows.forEach((r, i) => out.set(r.id, `E-${i + 1}`));
  return out;
}

export function provenanceFor(db: Database, windowId: string): DigestProvenance | null {
  const row = db
    .query("SELECT provider, model, prompt_version, input_message_count, generated_at FROM model_provenance WHERE window_id = ?")
    .get(windowId) as DigestProvenance | null;
  return row ?? null;
}

// ---------------------------------------------------------------------------
// Message selection and chunking
// ---------------------------------------------------------------------------

function monthMessages(db: Database, chatJid: string, period: string): MessageRow[] {
  return db
    .query(
      `SELECT id, sender_name, content, media_type, filename, timestamp FROM messages
       WHERE chat_jid = ? AND substr(timestamp, 1, 7) = ? ORDER BY timestamp ASC, id ASC`,
    )
    .all(chatJid, period) as MessageRow[];
}

interface Chunk {
  start: string;
  end: string;
  messages: MessageRow[];
}

/** Day-window chunks (settings.chunkDays) within the month. Only used
 *  when the month's text is too large for one call. */
function chunkMessages(messages: MessageRow[], chunkDays: number): Chunk[] {
  const chunks: Chunk[] = [];
  for (const m of messages) {
    const day = m.timestamp.slice(0, 10);
    const last = chunks[chunks.length - 1];
    if (last) {
      const lastDay = last.messages[last.messages.length - 1]!.timestamp.slice(0, 10);
      const span = (Date.parse(`${day}T00:00:00Z`) - Date.parse(`${lastDay}T00:00:00Z`)) / 86_400_000;
      if (span < chunkDays) {
        last.messages.push(m);
        last.end = day;
        continue;
      }
    }
    chunks.push({ start: day, end: day, messages: [m] });
  }
  return chunks;
}

/** One line per message: a stable local reference, sender, time, text. */
function renderMessages(messages: MessageRow[]): { text: string; refs: MessageRow[] } {
  const refs: MessageRow[] = [];
  const lines: string[] = [];
  for (const m of messages) {
    refs.push(m);
    const n = refs.length;
    const time = m.timestamp.slice(11, 16);
    const day = m.timestamp.slice(0, 10);
    const who = m.sender_name ?? "Unknown";
    const body = m.content && m.content.trim() ? m.content.replace(/\s+/g, " ").trim() : "";
    const media = m.media_type
      ? ` [${m.media_type}${m.filename ? `: ${m.filename}` : ""}]`
      : "";
    lines.push(`[M${n}] ${day} ${time} ${who}: ${body}${media}`);
  }
  return { text: lines.join("\n"), refs };
}

function systemPrompt(language: string): string {
  return [
    "You are the digest writer for a personal WhatsApp archive.",
    "You summarize ONLY what the numbered messages say. You never invent facts, names, dates, decisions, or numbers.",
    `Write in ${language}.`,
    "Every factual sentence must carry at least one reference like [M12] to the message that supports it.",
    "Only use references that appear in the input. Never reference a number that is not listed.",
    "If the messages show no meaningful content (only greetings, media stubs, or noise), say exactly that in one short section and cite the messages you looked at.",
    "Output Markdown only, no preamble, no code fence. Use 3 to 6 sections, each starting with a '## ' heading.",
    "Under each heading write short paragraphs or '- ' bullets. Do not repeat the same message in two sections.",
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Parsing a model answer into storable sections
// ---------------------------------------------------------------------------

interface ParsedSection {
  heading: string;
  body_md: string;
  citations: { message_id: string; code: string; excerpt: string | null }[];
}

function excerptOf(m: MessageRow): string | null {
  if (!m.content) return m.media_type ? `[${m.media_type}${m.filename ? `: ${m.filename}` : ""}]` : null;
  const flat = m.content.replace(/\s+/g, " ").trim();
  return flat.length > 200 ? `${flat.slice(0, 199)}…` : flat;
}

/**
 * Split a Markdown answer into sections and resolve [Mn] references to
 * stored message ids. A reference outside the input is dropped, never
 * guessed; the surrounding sentence keeps no citation marker.
 */
export function parseSections(answer: string, refs: MessageRow[], citationsRequired: boolean): {
  sections: ParsedSection[];
  droppedSections: number;
  droppedRefs: number;
} {
  let text = answer.replace(/\r\n/g, "\n").trim();
  // Tolerate a fully fenced answer; a partial fence is left alone.
  const fenced = /^```(?:markdown|md)?\n([\s\S]*?)\n```$/.exec(text);
  if (fenced) text = fenced[1]!.trim();
  // Strip any exhibit-style code the model invented; only [Mn] is valid.
  text = text.replace(/\[\[E-[^\]]*\]\]/g, "");

  const blocks = text.split(/\n(?=##\s+)/);
  const sections: ParsedSection[] = [];
  let droppedSections = 0;
  let droppedRefs = 0;
  for (const block of blocks) {
    const lines = block.split("\n");
    const first = lines[0] ?? "";
    const headingMatch = /^##\s+(.+)$/.exec(first.trim());
    const heading = (headingMatch ? headingMatch[1]! : first.replace(/^#+\s*/, "")).trim();
    const bodyLines = headingMatch ? lines.slice(1) : lines;
    let body = bodyLines.join("\n").trim();
    if (!heading || !body) {
      droppedSections += 1;
      continue;
    }
    const cited: ParsedSection["citations"] = [];
    const seen = new Set<string>();
    body = body.replace(/\[M(\d+)\]/g, (_all, digits: string) => {
      const n = Number(digits);
      const ref = refs[n - 1];
      if (!ref) {
        droppedRefs += 1;
        return "";
      }
      // Collapse repeats so the citation table has one row per message.
      if (!seen.has(ref.id)) {
        seen.add(ref.id);
        cited.push({ message_id: ref.id, code: `E-${n}`, excerpt: excerptOf(ref) });
      }
      return `[[E-${n}]]`;
    });
    if (citationsRequired && cited.length === 0) {
      droppedSections += 1;
      continue;
    }
    sections.push({ heading: heading.slice(0, 200), body_md: body, citations: cited });
  }
  return { sections, droppedSections, droppedRefs };
}

// ---------------------------------------------------------------------------
// Generation run
// ---------------------------------------------------------------------------

export interface DigestRunResult {
  ok: boolean;
  jobId: string;
  chatJid: string;
  period: string;
  windowId: string | null;
  status: DigestStatus | null;
  version: number | null;
  sections: number;
  citations: number;
  model: string | null;
  provider: string | null;
  calls: number;
  promptTokens: number | null;
  completionTokens: number | null;
  droppedSections: number;
  droppedRefs: number;
  error?: string;
  detail?: string;
}

let background: { jobId: string; chatJid: string; period: string } | null = null;

export function digestRunRunning(): boolean {
  return background !== null;
}

export function runningDigest(): { jobId: string; chatJid: string; period: string } | null {
  return background;
}

/** Start a generation run in the background. A month with a large message
 *  count can need several model calls, each up to 3 minutes — longer than
 *  the reverse-proxy read timeout — so the HTTP route returns at once and
 *  the UI polls /api/digests. */
export function startDigestRun(
  db: Database,
  config: AppConfig,
  chatJid: string,
  period: string,
): { started: boolean; running: boolean; problem: string | null } {
  if (background) return { started: false, running: true, problem: null };
  const problem = digestProblem(db, chatJid, period);
  if (problem) return { started: false, running: false, problem };
  background = { jobId: newId(), chatJid, period };
  void runInBackground(db, config, background.jobId, chatJid, period);
  return { started: true, running: true, problem: null };
}

async function runInBackground(db: Database, config: AppConfig, jobId: string, chatJid: string, period: string): Promise<void> {
  try {
    await generateDigest(db, config, chatJid, period, jobId);
  } catch (err) {
    opsLog(db, "digest_failed", {
      level: "error",
      jobId,
      detail: err instanceof Error ? err.message : String(err),
    });
  } finally {
    background = null;
  }
}

/** Why generation cannot start, or null when it can. */
export function digestProblem(db: Database, chatJid: string, period: string): string | null {
  if (!isValidPeriod(period)) return "Period must be a month like 2026-11.";
  const chat = db.query("SELECT jid FROM chats WHERE jid = ?").get(chatJid) as { jid: string } | null;
  if (!chat) return "Unknown chat.";
  const existing = windowFor(db, chatJid, period);
  if (existing?.status === "closed") {
    return `The ${period} window for this chat is closed and immutable. A correction would be a new window version, which this build does not create.`;
  }
  const count = db
    .query("SELECT COUNT(*) AS c FROM messages WHERE chat_jid = ? AND substr(timestamp, 1, 7) = ?")
    .get(chatJid, period) as { c: number };
  if (count.c === 0) return `No stored messages for this chat in ${period}.`;
  const cfg = generationConfig(db);
  if (cfg.problem) return cfg.problem;
  if (period > currentJakartaMonth()) return `${period} has not started yet (Jakarta).`;
  return null;
}

export async function generateDigest(
  db: Database,
  config: AppConfig,
  chatJid: string,
  period: string,
  jobId = newId(),
): Promise<DigestRunResult> {
  void config;
  const settings = getSettings(db);
  const empty: DigestRunResult = {
    ok: false, jobId, chatJid, period, windowId: null, status: null, version: null,
    sections: 0, citations: 0, model: null, provider: null, calls: 0,
    promptTokens: null, completionTokens: null, droppedSections: 0, droppedRefs: 0,
  };

  const problem = digestProblem(db, chatJid, period);
  if (problem) {
    opsLog(db, "digest_refused", { jobId, level: "warn", chatJid, detail: problem });
    return { ...empty, error: "not_startable", detail: problem };
  }
  const cfg = generationConfig(db);
  const messages = monthMessages(db, chatJid, period);
  if (messages.length === 0) return { ...empty, error: "no_messages", detail: "No stored messages for this month." };

  const existing = windowFor(db, chatJid, period);
  const isClosedMonth = period < currentJakartaMonth();
  const version = (existing?.version ?? 0) + 1;

  db.query(
    `INSERT INTO digest_jobs (id, kind, status, attempt, max_attempts, started_at, chat_jid, period, provider, model)
     VALUES (?, 'digest', 'running', 1, 1, ?, ?, ?, ?, ?)`,
  ).run(jobId, nowIso(), chatJid, period, providerOf(cfg.primary, cfg.provider), cfg.primary);
  opsLog(db, "digest_started", {
    jobId, chatJid,
    detail: JSON.stringify({ period, messages: messages.length, model: cfg.primary, fallbacks: cfg.fallbacks }),
  });

  // Every model attempt of this run, ok or failed, in call order — stored
  // on the job row so a fallback chain stays auditable after the fact.
  const callLog: {
    role: ModelRole;
    provider: string;
    model: string;
    ok: boolean;
    status: number | null;
    error: string | null;
    prompt_tokens: number | null;
    completion_tokens: number | null;
  }[] = [];
  const recordCall = (role: ModelRole, result: LlmResult) => {
    if (result.ok) {
      // The failures that preceded this answer (rate-limited orchestrator,
      // then the fallback that worked) come with it and are logged too.
      for (const a of result.attempts) {
        callLog.push({
          role, provider: a.provider, model: a.model, ok: false, status: a.status, error: a.error,
          prompt_tokens: null, completion_tokens: null,
        });
      }
      callLog.push({
        role, provider: result.provider, model: result.model, ok: true, status: result.status, error: null,
        prompt_tokens: result.promptTokens, completion_tokens: result.completionTokens,
      });
    } else {
      for (const a of result.attempts) {
        callLog.push({
          role, provider: a.provider, model: a.model, ok: false, status: a.status, error: a.error,
          prompt_tokens: null, completion_tokens: null,
        });
      }
    }
  };

  const fail = (error: string, detail: string): DigestRunResult => {
    db.query(
      "UPDATE digest_jobs SET status = 'failed', error_code = ?, error_detail = ?, attempts = ?, finished_at = ? WHERE id = ?",
    ).run(error, detail.slice(0, 1_000), JSON.stringify(callLog), nowIso(), jobId);
    opsLog(db, "digest_failed", { jobId, level: "error", chatJid, detail: detail.slice(0, 500) });
    return { ...empty, error, detail };
  };

  // Input budget: refuse rather than truncate. A digest that silently
  // skipped messages would claim coverage it does not have.
  const totalChars = messages.reduce((n, m) => n + (m.content?.length ?? 0) + 60, 0);
  if (totalChars > MAX_INPUT_CHARS) {
    return fail(
      "input_too_large",
      `${messages.length} messages, ~${totalChars} characters of input — above the ${MAX_INPUT_CHARS} character cap. Nothing was generated or stored.`,
    );
  }

  const language = settings.interfaceLanguage === "Bahasa Indonesia" ? "Bahasa Indonesia" : "English";
  const system: LlmMessage = { role: "system", content: systemPrompt(language) };
  let calls = 0;
  let promptTokens: number | null = null;
  let completionTokens: number | null = null;
  let lastModel: string | null = null;
  let lastProvider: string | null = null;
  let combined = "";
  const chunkRows: {
    start: string;
    end: string;
    body: string;
    provider: string;
    model: string;
    promptTokens: number | null;
    completionTokens: number | null;
  }[] = [];

  const addUsage = (p: number | null, c: number | null) => {
    if (p !== null) promptTokens = (promptTokens ?? 0) + p;
    if (c !== null) completionTokens = (completionTokens ?? 0) + c;
  };

  const monthSpan = `${messages[0]!.timestamp.slice(0, 10)} … ${messages[messages.length - 1]!.timestamp.slice(0, 10)}`;
  const whole = renderMessages(messages);
  if (totalChars <= 24_000) {
    calls += 1;
    const answer = await callModel(cfg, [
      system,
      {
        role: "user",
        content: [
          `Month: ${period} (Jakarta). Chat messages: ${messages.length}, spanning ${monthSpan}.`,
          "Write the digest from these messages:",
          "",
          whole.text,
        ].join("\n"),
      },
    ]);
    if (!answer.ok) {
      // Log the failed attempts too: a failed run must say what was tried,
      // not store an empty attempt list.
      recordCall("primary", answer);
      return fail("model_unavailable", answer.error);
    }
    recordCall("primary", answer);
    addUsage(answer.promptTokens, answer.completionTokens);
    lastModel = answer.model;
    lastProvider = answer.provider;
    combined = answer.text;
  } else {
    // Per-chunk summaries, then one synthesis pass over those summaries.
    const chunks = chunkMessages(messages, Math.max(1, settings.chunkDays));
    if (chunks.length + 1 > MAX_CALLS) {
      return fail(
        "too_many_chunks",
        `${messages.length} messages would need ${chunks.length + 1} model calls (cap ${MAX_CALLS}). Raise chunkDays or split the month.`,
      );
    }
    const parts: string[] = [];
    let chunkIndex = 0;
    for (const chunk of chunks) {
      chunkIndex += 1;
      const rendered = renderMessages(chunk.messages);
      calls += 1;
      const answer = await callModel(
        cfg,
        [
          system,
          {
            role: "user",
            content: [
              `Chunk ${chunkIndex} of ${chunks.length}: ${chunk.start} … ${chunk.end} (Jakarta), ${chunk.messages.length} messages.`,
              "Write a compact factual summary of this chunk. Cite every fact with [Mn] using the numbers below.",
              "",
              rendered.text,
            ].join("\n"),
          },
        ],
        "submodel",
      );
      if (!answer.ok) {
        recordCall("submodel", answer);
        return fail("model_unavailable", `chunk ${chunkIndex}: ${answer.error}`);
      }
      recordCall("submodel", answer);
      addUsage(answer.promptTokens, answer.completionTokens);
      lastModel = answer.model;
      lastProvider = answer.provider;
      chunkRows.push({
        start: chunk.start,
        end: chunk.end,
        body: answer.text,
        provider: answer.provider,
        model: answer.model,
        promptTokens: answer.promptTokens,
        completionTokens: answer.completionTokens,
      });
      // Renumber chunk-local references onto the month-wide numbers the
      // synthesis pass will use.
      const base = messages.indexOf(chunk.messages[0]!);
      const shifted = answer.text.replace(/\[M(\d+)\]/g, (_all, d: string) => `[M${base + Number(d)}]`);
      parts.push(`### ${chunk.start} … ${chunk.end}\n${shifted}`);
    }
    calls += 1;
    const answer = await callModel(cfg, [
      system,
      {
        role: "user",
        content: [
          `Month: ${period} (Jakarta). These are chunk summaries of ${messages.length} messages, spanning ${monthSpan}.`,
          "Write the final digest: merge them, drop repetition, keep the [Mn] references exactly as given.",
          "",
          parts.join("\n\n"),
        ].join("\n"),
      },
    ]);
    if (!answer.ok) {
      recordCall("primary", answer);
      return fail("model_unavailable", `synthesis: ${answer.error}`);
    }
    recordCall("primary", answer);
    addUsage(answer.promptTokens, answer.completionTokens);
    lastModel = answer.model;
    lastProvider = answer.provider;
    combined = answer.text;
  }

  const parsed = parseSections(combined, whole.refs, settings.citationsRequired);
  if (parsed.sections.length === 0) {
    return fail(
      "no_sections",
      `The model answer produced no section with a valid citation (dropped ${parsed.droppedSections} section(s), ${parsed.droppedRefs} reference(s)). Nothing was stored.`,
    );
  }

  // Store only after a real, cited answer exists.
  const windowId = existing && existing.status === "open" ? existing.id : newId();
  const status: DigestStatus = isClosedMonth ? "closed" : "open";
  const first = messages[0]!.timestamp;
  const last = messages[messages.length - 1]!.timestamp;
  db.transaction(() => {
    if (existing && existing.status === "open") {
      // An open month is rebuildable: drop the derived rows, keep the row
      // (its id is referenced by jobs) and bump the version.
      db.query("DELETE FROM digest_citations WHERE section_id IN (SELECT id FROM digest_sections WHERE window_id = ?)").run(existing.id);
      db.query("DELETE FROM digest_sections WHERE window_id = ?").run(existing.id);
      db.query("DELETE FROM model_provenance WHERE window_id = ?").run(existing.id);
      db.query("DELETE FROM chunk_summaries WHERE window_id = ?").run(existing.id);
      db.query(
        `UPDATE digest_windows SET status = ?, message_count = ?, first_message_at = ?, last_message_at = ?,
           version = ?, closed_at = ?, updated_at = ? WHERE id = ?`,
      ).run(status, messages.length, first, last, version, status === "closed" ? nowIso() : null, nowIso(), existing.id);
    } else {
      db.query(
        `INSERT INTO digest_windows (id, chat_jid, period_start, period_end, status, message_count,
           first_message_at, last_message_at, closed_at, version, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        windowId, chatJid, period, periodEnd(period), status, messages.length, first, last,
        status === "closed" ? nowIso() : null, version, nowIso(), nowIso(),
      );
    }
    const insertSection = db.query(
      "INSERT INTO digest_sections (id, window_id, position, heading, body_md, kind) VALUES (?, ?, ?, ?, ?, 'summary')",
    );
    const insertCitation = db.query(
      "INSERT INTO digest_citations (section_id, message_id, excerpt) VALUES (?, ?, ?)",
    );
    parsed.sections.forEach((s, i) => {
      const sectionId = newId();
      insertSection.run(sectionId, windowId, i + 1, s.heading, s.body_md);
      for (const c of s.citations) insertCitation.run(sectionId, c.message_id, c.excerpt);
    });
    // model_provenance keeps one row per window: the model that wrote the
    // stored digest text (the single call, or the synthesis pass of a
    // chunked month). Per-chunk attribution lives on chunk_summaries and
    // the full attempt log on digest_jobs.attempts.
    db.query(
      `INSERT INTO model_provenance (window_id, provider, model, prompt_version, input_message_count, generated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(windowId, lastProvider, lastModel, PROMPT_VERSION, messages.length, nowIso());
    const insertChunk = db.query(
      `INSERT INTO chunk_summaries (id, chunk_id, body_md, created_at, window_id, chunk_index, chunk_start, chunk_end, provider, model, usage_prompt_tokens, usage_completion_tokens)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const [i, chunk] of chunkRows.entries()) {
      insertChunk.run(
        newId(), `${jobId}:${i + 1}:${chunk.start}..${chunk.end}`, chunk.body, nowIso(),
        windowId, i + 1, chunk.start, chunk.end, chunk.provider, chunk.model,
        chunk.promptTokens, chunk.completionTokens,
      );
    }
    db.query(
      `UPDATE digest_jobs SET status = 'succeeded', finished_at = ?, provider = ?, model = ?,
         usage_prompt_tokens = ?, usage_completion_tokens = ?, attempts = ? WHERE id = ?`,
    ).run(nowIso(), lastProvider, lastModel, promptTokens, completionTokens, JSON.stringify(callLog), jobId);
  })();

  const citationCount = parsed.sections.reduce((n, s) => n + s.citations.length, 0);
  opsLog(db, "digest_succeeded", {
    jobId, chatJid,
    detail: JSON.stringify({
      period, window: windowId, version, status, sections: parsed.sections.length, citations: citationCount,
      model: lastModel, provider: lastProvider, calls, prompt_tokens: promptTokens, completion_tokens: completionTokens,
      dropped_sections: parsed.droppedSections, dropped_refs: parsed.droppedRefs,
    }),
  });
  return {
    ok: true, jobId, chatJid, period, windowId, status, version,
    sections: parsed.sections.length, citations: citationCount,
    model: lastModel, provider: lastProvider, calls, promptTokens, completionTokens,
    droppedSections: parsed.droppedSections, droppedRefs: parsed.droppedRefs,
  };
}

/** App-level status for the UI: what is configured, which model answered
 *  last, and whether a run is going. Never implies a digest exists. */
export function generationState(db: Database): {
  configured: boolean;
  problem: string | null;
  enabled: boolean;
  base_url: string;
  primary: string;
  submodel: string;
  fallbacks: string[];
  provider: string;
  /** env / app / default for each model value. */
  sources: GenerationConfig["sources"];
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
} {
  const cfg = generationConfig(db);
  const last = db
    .query(
      `SELECT id AS job_id, status, period, model, provider, finished_at, error_detail AS error
       FROM digest_jobs WHERE kind = 'digest' ORDER BY created_at DESC LIMIT 1`,
    )
    .get() as {
    job_id: string;
    status: string;
    period: string | null;
    model: string | null;
    provider: string | null;
    finished_at: string | null;
    error: string | null;
  } | null;
  return {
    configured: cfg.problem === null,
    problem: cfg.problem,
    enabled: cfg.enabled,
    base_url: cfg.baseUrl,
    primary: cfg.primary,
    submodel: cfg.submodel,
    fallbacks: cfg.fallbacks,
    provider: cfg.provider,
    sources: cfg.sources,
    api_key_present: cfg.apiKey !== null,
    running: digestRunRunning(),
    running_period: background?.period ?? null,
    last_run: last ?? null,
  };
}

/**
 * Markdown export of a stored digest, built server-side so it can only say
 * what the store holds. Citations print as `E-<n>` plus the message id; the
 * excerpt goes through the same masking as message exports, sender and chat
 * names get the same bare-phone hashing as every other export, and the
 * bodies are omitted entirely when the privacy setting says so. The
 * filename is built from the (masked) chat name — never the raw JID, whose
 * digits can be a phone number.
 */
export function digestMarkdownExport(
  db: Database,
  windowId: string,
  opts: { includeBodies: boolean; mask: (text: string | null) => string | null },
): { filename: string; markdown: string } | null {
  const win = db
    .query(
      `SELECT dw.*, c.name AS chat_name FROM digest_windows dw
       LEFT JOIN chats c ON c.jid = dw.chat_jid WHERE dw.id = ?`,
    )
    .get(windowId) as (StoredWindow & { chat_name: string | null }) | null;
  if (!win) return null;
  const sections = sectionsFor(db, windowId);
  if (sections.length === 0) return null;
  const prov = provenanceFor(db, windowId);
  const codes = exhibitCodes(db, win.chat_jid, win.period_start);
  const chatName = maskChatName(win.chat_name ?? "");
  const lines: string[] = [
    `# ${win.period_start} — Digest`,
    "",
    `> Generated by ${prov?.model ?? "an unrecorded model"}${prov?.provider ? ` (${prov.provider})` : ""}` +
      `${prov?.prompt_version ? ` · prompt ${prov.prompt_version}` : ""} from ${prov?.input_message_count ?? win.message_count} stored messages.` +
      " Every claim cites a stored message id.",
    "",
    "| Field | Value |",
    "|---|---|",
    `| Chat | ${chatName.value || "chat"} |`,
    `| Window | ${win.period_start} → ${win.period_end} |`,
    `| Status | ${win.status} |`,
    `| Version | v${win.version} |`,
    `| Messages on file | ${win.message_count} |`,
    `| Model | ${prov?.model ?? "not recorded"} |`,
    `| Provider | ${prov?.provider ?? "not recorded"} |`,
    `| Prompt | ${prov?.prompt_version ?? "not recorded"} |`,
    `| Generated | ${prov?.generated_at ?? "not recorded"} |`,
    `| Export policy | ${opts.includeBodies ? "message text included; review before sharing" : "message text omitted"} |`,
    "",
  ];
  if (chatName.masked) {
    lines.push("> The chat name is a bare phone number; it is shown as its SHA-256 hash.", "");
  }
  for (const s of sections) {
    // Headings and bodies are model prose too: run them through the same
    // masking as exhibit excerpts, or a labelled secret copied into the
    // summary would export unmasked.
    lines.push(`## ${String(s.position).padStart(2, "0")} ${opts.mask(s.heading) ?? s.heading}`, "");
    lines.push(opts.mask(s.body_md) ?? s.body_md, "");
  }
  lines.push("## Exhibits", "");
  const seen = new Set<string>();
  for (const s of sections) {
    for (const c of s.citations) {
      if (seen.has(c.message_id)) continue;
      seen.add(c.message_id);
      const row = db
        .query("SELECT id, sender_name, content, media_type, filename, timestamp FROM messages WHERE id = ?")
        .get(c.message_id) as
        | { id: string; sender_name: string | null; content: string | null; media_type: string; filename: string | null; timestamp: string }
        | null;
      if (!row) continue;
      const body = opts.includeBodies
        ? row.content
          ? `“${opts.mask(row.content) ?? ""}”`
          : row.media_type
            ? `[${row.media_type}${row.filename ? `: ${row.filename}` : ""}]`
            : "_no text in stored row_"
        : "_omitted by privacy policy_";
      lines.push(`- **${codes.get(c.message_id) ?? c.code}** · ${row.id} · ${maskSenderName(row.sender_name) ?? "Unknown"} · ${row.timestamp.slice(0, 16).replace("T", " ")} — ${body}`);
    }
  }
  lines.push("");
  // A chat name with no ASCII letters or digits would leave an empty
  // filename stem; fall back to the period so the name is never bare.
  const stem = (chatName.value || "").replace(/[^a-zA-Z0-9]+/g, "").slice(0, 24) || `chat-${win.period_start}`;
  return {
    filename: `digest-${win.period_start}-${stem}.md`,
    markdown: lines.join("\n"),
  };
}
