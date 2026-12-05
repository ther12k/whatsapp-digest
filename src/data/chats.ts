export type Chat = {
  id: string;
  name: string;
  kind: 'group' | 'direct';
  initials: string;
  hue: number;
  participants?: number;
  /** True for a chat that has stored messages in the archive. */
  stored: boolean;
  /** Real fields from GET /api/chats (live layer sets these). */
  messageCount?: number;
  lastMessageTime?: string | null;
  /** 'included' or 'stored_only' from the server (policy_exclusions). */
  inclusion?: string;
};

// No static chat list is bundled anymore: the chat list comes from
// GET /api/chats (history.db) through src/lib/live.tsx. The old
// 5-chat CHATS / CHAT_MAP register was a frozen copy — the live store
// holds a different set — and avatar initials/hues are now derived
// from the live chat rows (see live.tsx) with a deterministic fallback
// in components/ui/primitives.tsx.
