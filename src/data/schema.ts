export type TableDef = {
  name: string;
  rows: string;
  note: string;
  columns: Array<[string, string]>;
  keys?: string;
};

export type Layer = {
  id: 'raw' | 'pipeline' | 'ops';
  name: string;
  tag: string;
  tagTone: 'live' | 'new' | 'control';
  subtitle: string;
  footer: string;
  tables: TableDef[];
};

/** 23 registered tables in 3 layers (schema v3 register + migrations 0006–0008). Row counts shown in the UI always come from GET /api/schema, never from this file. */
export const LAYERS: Layer[] = [
  {
    id: 'raw', name: 'Raw history', tag: 'Live · GOWA-history', tagTone: 'live',
    subtitle: '7 tables · source of truth', footer: 'append-mostly · never rewritten',
    tables: [
      { name: 'accounts', rows: 'per account', note: 'The WhatsApp account bound to this workspace.', columns: [['id', 'text pk'], ['phone_hash', 'text'], ['display_name', 'text'], ['gowa_session', 'text'], ['created_at', 'integer']], keys: 'id' },
      { name: 'chats', rows: 'live', note: 'Tracked groups and direct chats.', columns: [['id', 'text pk (hashed JID)'], ['kind', 'group | direct'], ['name', 'text'], ['participants_count', 'integer'], ['window_start', 'text'], ['policy', 'text']], keys: 'id' },
      { name: 'participants', rows: 'per chat', note: 'Members per chat; identifiers are hashed.', columns: [['chat_id', 'text fk'], ['jid_hash', 'text'], ['display_name', 'text'], ['initials', 'text'], ['first_seen', 'text'], ['last_seen', 'text']], keys: 'chat_id, jid_hash' },
      { name: 'messages', rows: 'dedup by id', note: 'Stored exactly as received; never edited.', columns: [['id', 'text pk'], ['chat_id', 'text fk'], ['sender_jid_hash', 'text'], ['ts', 'text'], ['kind', 'text | photo | media'], ['body', 'text null'], ['media_hash', 'text null'], ['content_hash', 'text'], ['chunk', 'integer'], ['created_at', 'integer']], keys: 'id' },
      { name: 'media', rows: 'file state', note: 'Stored media files (migration 0008): fetch_state, byte count, mime and the on-disk path. Files live under data/media, never inside the .db.', columns: [['message_id', 'text pk'], ['mime', 'text'], ['local_path', 'text'], ['downloaded_at', 'text'], ['fetch_state', 'text'], ['error', 'text'], ['bytes', 'integer']], keys: 'message_id' },
      { name: 'sync_state', rows: 'per chat', note: 'Pull checkpoint per chat.', columns: [['chat_id', 'text pk'], ['last_cursor', 'text'], ['last_pull_at', 'integer'], ['lease_id', 'text null'], ['overlap_hours', 'integer default 24']], keys: 'chat_id' },
      { name: 'messages_fts', rows: 'FTS5 index', note: 'Local full-text index over stored message text.', columns: [['body', 'text indexed'], ['message_id', 'text unindexed']], keys: 'content = messages' },
    ],
  },
  {
    id: 'pipeline', name: 'Digest pipeline', tag: 'New in v3', tagTone: 'new',
    subtitle: '7 tables · derived & leased', footer: 'idempotent · checkpointed',
    tables: [
      { name: 'digest_windows', rows: 'per chat-month', note: 'One row per chat-month.', columns: [['id', 'text pk'], ['chat_id', 'text fk'], ['month_start', 'text'], ['tz', 'text'], ['status', 'open | sealed'], ['sealed_at', 'integer null'], ['current_version', 'text']], keys: 'id' },
      { name: 'digest_sections', rows: 'per window', note: 'Ordered sections per window version.', columns: [['id', 'text pk'], ['window_id', 'text fk'], ['version', 'text'], ['no', 'text'], ['title', 'text'], ['body_md', 'text']], keys: 'id' },
      { name: 'digest_citations', rows: 'section → msg ids', note: 'Exhibit links from a section to stored messages.', columns: [['id', 'text pk'], ['section_id', 'text fk'], ['code', 'text'], ['message_id', 'text fk'], ['span', 'text null']], keys: 'id' },
      { name: 'digest_jobs', rows: 'leased', note: 'Build and rebuild jobs with lease + try count.', columns: [['id', 'text pk'], ['window_id', 'text fk'], ['kind', 'text'], ['lease_id', 'text null'], ['try', 'integer'], ['state', 'running | paused | done | failed'], ['progress', 'real']], keys: 'id' },
      { name: 'digest_chunks', rows: 'hash-dedup', note: 'Day-window chunks per build (5-day windows).', columns: [['id', 'text pk'], ['job_id', 'text fk'], ['chunk_no', 'integer'], ['day_from', 'text'], ['day_to', 'text'], ['input_hash', 'text'], ['state', 'text']], keys: 'id' },
      { name: 'job_message_ledger', rows: 'overlap ≥ 24h', note: 'Which messages a job consumed.', columns: [['job_id', 'text fk'], ['message_id', 'text fk'], ['consumed_at', 'integer']], keys: 'job_id, message_id' },
      { name: 'chunk_summaries', rows: 'intermediate', note: 'Per-chunk model output, reused when input hash matches.', columns: [['id', 'text pk'], ['chunk_id', 'text fk'], ['model', 'text'], ['prompt_version', 'text'], ['output', 'text'], ['tokens', 'integer']], keys: 'id' },
    ],
  },
  {
    id: 'ops', name: 'Ops & policy', tag: 'Control', tagTone: 'control',
    subtitle: '9 tables · local controls', footer: 'hashed identifiers · local only',
    tables: [
      { name: 'worker_leases', rows: 'per worker', note: 'One lease per worker; expires and renews.', columns: [['id', 'text pk'], ['worker', 'text'], ['acquired_at', 'integer'], ['expires_at', 'integer'], ['heartbeat_at', 'integer']], keys: 'id' },
      { name: 'inventory_snapshots', rows: 'per chat', note: 'Chat inventory checks.', columns: [['id', 'text pk'], ['chat_id', 'text fk'], ['seen_at', 'integer'], ['miss_count', 'integer']], keys: 'id' },
      { name: 'reconciliation_runs', rows: 'not run', note: 'Ledger hash checks per digest window (migration 0004). No reconciliation run has happened — the table is empty.', columns: [['id', 'text pk'], ['window_id', 'text fk'], ['chunks_ok', 'integer'], ['chunks_total', 'integer'], ['ran_at', 'integer'], ['result', 'text']], keys: 'id' },
      { name: 'policy_exclusions', rows: 'local only', note: 'Chats or ranges never summarized.', columns: [['id', 'text pk'], ['chat_id', 'text fk'], ['rule', 'text'], ['reason', 'text'], ['created_at', 'integer']], keys: 'id' },
      { name: 'model_provenance', rows: 'per digest', note: 'Model and prompt used for each digest version.', columns: [['id', 'text pk'], ['window_id', 'text fk'], ['version', 'text'], ['model', 'text'], ['prompt_version', 'text'], ['created_at', 'integer']], keys: 'id' },
      { name: 'ops_log', rows: 'hashed JIDs', note: 'Append-only operations log (the Logbook).', columns: [['id', 'text pk'], ['ts', 'integer'], ['kind', 'text'], ['title', 'text'], ['detail', 'text'], ['actor', 'text']], keys: 'id' },
      { name: 'app_settings', rows: 'key/value', note: 'Workspace settings (migration 0007) — the single store for settings; the old browser localStorage copy is retired.', columns: [['key', 'text pk'], ['value', 'text (JSON)'], ['updated_at', 'text']], keys: 'key' },
      { name: 'auth_settings', rows: '1 row', note: 'Admin password hash (migration 0006). Never exported, never in a backup download note.', columns: [['key', 'text pk'], ['value', 'text'], ['updated_at', 'text']], keys: 'key' },
      { name: 'sessions', rows: 'active', note: 'Server-side sessions (migration 0006); the cookie only carries a signed token.', columns: [['id', 'text pk'], ['created_at', 'text'], ['expires_at', 'text'], ['last_seen_at', 'text'], ['ip', 'text']], keys: 'id' },
    ],
  },
];

export const PIPELINE = [
  { id: 'gowa', label: 'GOWA source', sub: 'read-only · 6 calls' },
  { id: 'raw', label: 'Raw history', sub: '7 tables' },
  { id: 'pipeline', label: 'Digest pipeline', sub: '7 tables · leased' },
  { id: 'output', label: 'Cited output', sub: '2 windows · 7 sections' },
];

export const TABLE_COUNT = LAYERS.reduce((n, l) => n + l.tables.length, 0);

export function schemaSql(): string {
  const lines: string[] = ['-- WhatsApp Digest · schema v3 · SQLite (WAL) / libSQL', '-- Generated from the schema register', ''];
  for (const layer of LAYERS) {
    lines.push(`-- ${layer.name} (${layer.subtitle})`);
    for (const t of layer.tables) {
      const cols = t.columns.map(([n, ty]) => `  ${n} ${ty.replace(/ \(.*\)/, '')}`).join(',\n');
      lines.push(`CREATE TABLE IF NOT EXISTS ${t.name} (`, cols, ');', '');
    }
  }
  lines.push('CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(body, message_id UNINDEXED, content=messages);', '');
  return lines.join('\n');
}
