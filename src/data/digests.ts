import type { Message } from './messages';
import { fmtBytes } from './messages';
import type { DigestInfo } from '@/lib/store';

export type Citation = { code: string; gid: string };
export type Section = { no: string; title: string; paragraphs?: string[]; bullets?: string[]; citations: Citation[] };
export type DigestId = 'nov' | 'dec';

export type Digest = {
  id: DigestId;
  month: string;
  year: number;
  status: 'sealed' | 'open';
  version: string;
  windowRange: string;
  coverageStarts: string;
  chunksDone: number;
  chunksTotal: number;
  lastRebuilt: string;
  sealedAt?: string;
  summary: string;
  stats: {
    onFile: number;
    range: string;
    textMedia: number;
    textMediaSub: string;
    participants: number;
    participantsSub: string;
    gaps: number;
    gapsSub: string;
  };
  coverage: { daysInMonth: number; storedDays: number; gapDays: number[]; firstWeekday: number };
  sections: Section[];
};

export const DIGEST_BANNER = 'Digest not yet generated. No message excerpts are bundled with this application.';

const emptyStats = {
  onFile: 0,
  range: 'No data loaded',
  textMedia: 0,
  textMediaSub: 'No data loaded',
  participants: 0,
  participantsSub: 'No data loaded',
  gaps: 0,
  gapsSub: 'Not assessed',
};

// Placeholder windows only: no archive-derived summaries or message IDs are bundled.
export const DIGESTS: Digest[] = [
  {
    id: 'nov', month: 'November', year: 2026, status: 'sealed', version: 'not generated',
    windowRange: '1–30 Nov 2026', coverageStarts: 'Not available', chunksDone: 0, chunksTotal: 0,
    lastRebuilt: 'Not generated', summary: 'No digest has been generated for this window.',
    stats: { ...emptyStats }, coverage: { daysInMonth: 30, storedDays: 0, gapDays: [], firstWeekday: 0 }, sections: [],
  },
  {
    id: 'dec', month: 'December', year: 2026, status: 'open', version: 'not generated',
    windowRange: '1–31 Dec 2026', coverageStarts: 'Not available', chunksDone: 0, chunksTotal: 0,
    lastRebuilt: 'Not generated', summary: 'No digest has been generated for this window.',
    stats: { ...emptyStats }, coverage: { daysInMonth: 31, storedDays: 0, gapDays: [], firstWeekday: 2 }, sections: [],
  },
];

export function getDigest(id: DigestId, info: DigestInfo): Digest {
  const base = DIGESTS.find((d) => d.id === id) ?? DIGESTS[0];
  return { ...base, version: id === 'nov' ? info.nov.version : info.dec.version };
}

export function digestCitationCount(d: Digest): number {
  return d.sections.reduce((n, s) => n + s.citations.length, 0);
}

export function citationIndex(d: Digest): Record<string, { code: string; section: string; title: string }[]> {
  const out: Record<string, { code: string; section: string; title: string }[]> = {};
  for (const s of d.sections) for (const cit of s.citations) (out[cit.gid] ||= []).push({ code: cit.code, section: s.no, title: s.title });
  return out;
}

export type VersionRecord = {
  version: string;
  at: string;
  note: string;
  chunks: string;
  citations: number;
  model: string;
  prompt: string;
  hash: string;
  current?: boolean;
};

export const VERSION_HISTORY: Record<DigestId, VersionRecord[]> = { nov: [], dec: [] };

/** Markdown export of the available digest sections and referenced messages. */
export function digestMarkdown(
  d: Digest,
  lookup: (gid: string) => Message | undefined,
  nameOf: (m: Message) => string,
  opts?: { includeBodies?: boolean; timezone?: string; modelVersion?: string },
): string {
  const includeBodies = opts?.includeBodies ?? true;
  const tz = opts?.timezone ?? 'Asia/Jakarta';
  const strip = (s: string) => s.replace(/\[\[(E-\d+)\]\]/g, '[$1]');
  const lines: string[] = [
    `# ${d.month} ${d.year} — Digest`, '', `> ${DIGEST_BANNER}`, '', `> ${d.summary}`, '',
    '| Field | Value |', '|---|---|',
    `| Digest status | ${d.version} |`,
    `| Window | ${d.windowRange} · ${tz} |`,
    `| Messages on file | ${d.stats.onFile} (${d.stats.range}) |`,
    `| Coverage starts | ${d.coverageStarts} |`,
    `| Export policy | ${includeBodies ? 'message text included; review before sharing' : 'message text omitted'} |`, '',
  ];
  for (const s of d.sections) {
    lines.push(`## ${s.no} ${s.title}`, '');
    for (const p of s.paragraphs ?? []) lines.push(strip(p), '');
    for (const b of s.bullets ?? []) lines.push(`- ${strip(b)}`);
    lines.push('');
  }
  lines.push('## Exhibits', '');
  const seen = new Set<string>();
  for (const s of d.sections) {
    for (const cit of s.citations) {
      if (seen.has(cit.gid)) continue;
      seen.add(cit.gid);
      const m = lookup(cit.gid);
      if (!m) continue;
      const mediaNote = m.mediaType ? ` · ${m.mediaType}: ${m.filename} (${fmtBytes(m.fileLength)})` : '';
      const bodyNote = !includeBodies ? '_omitted by privacy policy_' : m.body ? `“${m.body}”` : '_no text in stored row_';
      lines.push(`- **${cit.code}** · ${m.gid} · ${nameOf(m)} · ${m.day} ${m.time} — ${bodyNote}${mediaNote}`);
    }
  }
  lines.push('');
  return lines.join('\n');
}
