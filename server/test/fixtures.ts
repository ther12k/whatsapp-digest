// All identifiers, message text, and credential-shaped values below are
// fictional test data. Nothing is copied from a real WhatsApp history.
import type { Database } from "bun:sqlite";
import { join } from "node:path";
import type { AppConfig } from "../src/config";

export const GROUP_JID = "synthetic-group@g.us";
export const DIRECT_JID = "synthetic-contact@s.whatsapp.net";
const ALICE_JID = "synthetic-alice@s.whatsapp.net";
const BOB_JID = "synthetic-bob@s.whatsapp.net";

export function testConfig(dir: string, overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    port: 0,
    env: "test",
    dbPath: join(dir, "test.db"),
    backupDir: join(dir, "backups"),
    gowaBaseUrl: "http://127.0.0.1:1",
    gowaBasicAuth: undefined,
    sessionSecret: "synthetic-test-session-signing-key-not-a-real-secret",
    sessionSecretIsEphemeral: false,
    sessionTtlSeconds: 3600,
    frontendDir: join(dir, "no-frontend"),
    ...overrides,
  };
}

interface FixtureMessage {
  id: string;
  senderJid: string;
  senderName: string;
  timestamp: string;
  content: string | null;
  mediaType?: string;
  filename?: string;
  fileLength?: number;
}

// Eight group messages across two months, with one tied timestamp across
// a pagination boundary; one direct-chat message tests chat isolation.
// Message 04 carries a bare phone number as its display name: WhatsApp
// shows the raw number until a push name is set, and exports must hash
// it instead of printing it.
const GROUP_MESSAGES: FixtureMessage[] = [
  { id: "synthetic-group-01", senderJid: ALICE_JID, senderName: "Synthetic Alice", timestamp: "2024-11-01T09:00:00+07:00", content: "fixtureterm: synthetic project note." },
  { id: "synthetic-group-02", senderJid: BOB_JID, senderName: "Synthetic Bob", timestamp: "2024-11-02T09:00:00+07:00", content: "Synthetic invite\nMeeting ID: 000 0000 0000\nPasscode: FAKE-PASSCODE-FIXTURE\nhttps://example.invalid/join?pwd=FAKE-URL-PASSCODE" },
  { id: "synthetic-group-03", senderJid: ALICE_JID, senderName: "Synthetic Alice", timestamp: "2024-11-03T09:00:00+07:00", content: "Synthetic message three." },
  { id: "synthetic-group-04", senderJid: BOB_JID, senderName: "628123456789", timestamp: "2024-11-04T09:00:00+07:00", content: "fixtureterm: synthetic status." },
  { id: "synthetic-group-05", senderJid: ALICE_JID, senderName: "Synthetic Alice", timestamp: "2024-12-01T09:00:00+07:00", content: "Synthetic December update." },
  { id: "synthetic-group-06", senderJid: BOB_JID, senderName: "Synthetic Bob", timestamp: "2024-12-01T09:00:00+07:00", content: "Synthetic message with the same timestamp." },
  { id: "synthetic-group-07", senderJid: ALICE_JID, senderName: "Synthetic Alice", timestamp: "2024-12-03T09:00:00+07:00", content: "Synthetic token: FAKE-TOKEN-VALUE" },
  { id: "synthetic-group-08", senderJid: BOB_JID, senderName: "Synthetic Bob", timestamp: "2024-12-04T09:00:00+07:00", content: null, mediaType: "image", filename: "synthetic-image.png", fileLength: 42 },
];

export function seedSmokeFixture(db: Database): void {
  db.transaction(() => {
    db.query("INSERT INTO accounts (jid, name, device, is_connected) VALUES (?, ?, 'main', 1)")
      .run("synthetic-account@s.whatsapp.net", "Synthetic account");
    db.query(
      `INSERT INTO chats (jid, name, is_group, earliest_message_time, last_message_time, backfill_done)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(GROUP_JID, "Synthetic group", 1, "2024-11-01T09:00:00+07:00", "2024-12-04T09:00:00+07:00", 1);
    db.query(
      `INSERT INTO chats (jid, name, is_group, earliest_message_time, last_message_time, backfill_done)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(DIRECT_JID, "Synthetic direct chat", 0, "2024-11-05T09:00:00+07:00", "2024-11-05T09:00:00+07:00", 0);
    db.query("INSERT INTO sync_state (chat_jid, status, oldest_fetched_id) VALUES (?, 'done', ?)")
      .run(GROUP_JID, "synthetic-group-01");
    db.query("INSERT INTO sync_state (chat_jid, status, oldest_fetched_id) VALUES (?, 'done', ?)")
      .run(DIRECT_JID, "synthetic-direct-01");
    const insert = db.query(
      `INSERT INTO messages
       (id, chat_jid, sender_jid, sender_name, timestamp, content, media_type, filename, file_length, source_account)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'Synthetic account')`,
    );
    const add = (chatJid: string, m: FixtureMessage) => insert.run(
      m.id, chatJid, m.senderJid, m.senderName, m.timestamp, m.content,
      m.mediaType ?? "", m.filename ?? null, m.fileLength ?? 0,
    );
    for (const message of GROUP_MESSAGES) add(GROUP_JID, message);
    add(DIRECT_JID, {
      id: "synthetic-direct-01",
      senderJid: "synthetic-casey@s.whatsapp.net",
      senderName: "Synthetic Casey",
      timestamp: "2024-11-05T09:00:00+07:00",
      content: "fixtureterm: synthetic direct-chat note.",
    });
  })();
}
