// Single-store rule: nothing in src/data/* is a copy of archive data.
// Messages, chats, participants, jobs and the logbook all come from
// /api/* (history.db) through src/lib/live.tsx. This barrel exports
// only types, pure helpers, the schema register description, the
// settings option lists, and CITED — the exhibit index derived from
// the digest placeholders (no archive rows are bundled).
export * from './participants';
export * from './chats';
export * from './messages';
export * from './digests';
export * from './jobs';
export * from './logbook';
export * from './schema';
export * from './settings';

import { DIGESTS, citationIndex } from './digests';

/** gid → every exhibit code that cites it, across both digests. */
export const CITED: Record<string, { code: string; section: string; title: string; digest: 'nov' | 'dec' }[]> = {};
for (const d of DIGESTS) {
  const idx = citationIndex(d);
  for (const [gid, list] of Object.entries(idx)) (CITED[gid] ||= []).push(...list.map((x) => ({ ...x, digest: d.id })));
}
