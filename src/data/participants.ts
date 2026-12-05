export type Participant = {
  id: string;
  name: string;
  initials: string;
  hue: number;
  /** Archive-wide message total (Nov + Dec), from history.db. */
  total?: number;
  /** Real per-month totals from history.db. */
  nov?: number;
  dec?: number;
  /** Real sender JID from history.db. */
  jid?: string;
  role?: string;
  handle?: string;
};

// No static sender register is bundled anymore: participants are
// derived from stored messages (GET /api/chats + message rows) through
// src/lib/live.tsx. The old 7-sender PARTICIPANTS / PARTICIPANT_MAP /
// ARCHIVE snapshot froze the Nov/Dec 2026 counts and drifted as soon
// as sync added messages.
