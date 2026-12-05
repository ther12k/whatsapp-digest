// Single-store rule: nothing in src/data/* is a copy of archive data.
// Messages, chats, participants, jobs, the logbook and every digest body
// come from /api/* (history.db) through src/lib/live.tsx. This barrel
// exports only types, pure helpers, the schema register description, and
// the settings option lists. There is no bundled digest content and no
// bundled exhibit index: an exhibit exists only where a stored digest
// cites a stored message (`/api/digests` → citation_index).
export * from './participants';
export * from './chats';
export * from './messages';
export * from './digests';
export * from './jobs';
export * from './logbook';
export * from './schema';
export * from './settings';
