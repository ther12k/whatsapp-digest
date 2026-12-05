// App settings — the single store for workspace settings (migration 0007).
//
// The frontend used to persist these in browser localStorage
// (wad.settings.v1): a second copy that drifted per device and was lost
// on a new browser. Settings now live only in history.db (app_settings)
// and are read/written through GET/PUT /api/settings. Defaults below
// mirror the frontend's DEFAULT_SETTINGS in src/data/settings.ts —
// keep the two in sync when a key is added or removed.
import type { Database } from "bun:sqlite";

export type Settings = {
  workspaceName: string;
  timezone: string;
  weekStartsOn: string;
  dailyDigestTime: string;
  interfaceLanguage: string;
  activityNotifications: boolean;
  reduceMotion: boolean;
  density: "comfortable" | "compact";
  chunkDays: number;
  sealPolicy: string;
  citationsRequired: boolean;
  gapPolicy: string;
  modelVersion: string;
  hashIdentifiers: boolean;
  storeMediaBodies: boolean;
  mediaFetchWindow: string;
  exportIncludesBodies: boolean;
  retention: string;
  gowaRateCalls: number;
  pauseOnRateLimit: boolean;
};

export const DEFAULT_SETTINGS: Settings = {
  workspaceName: "WhatsApp Digest workspace",
  timezone: "Asia/Jakarta",
  weekStartsOn: "Monday",
  dailyDigestTime: "06:00",
  interfaceLanguage: "English",
  activityNotifications: true,
  reduceMotion: false,
  density: "comfortable",
  chunkDays: 5,
  sealPolicy: "seal-on-close",
  citationsRequired: true,
  gapPolicy: "document",
  modelVersion: "v3",
  hashIdentifiers: true,
  storeMediaBodies: true,
  mediaFetchWindow: "off-peak",
  exportIncludesBodies: false,
  retention: "keep-all",
  gowaRateCalls: 5,
  pauseOnRateLimit: true,
};

const KEYS = Object.keys(DEFAULT_SETTINGS) as (keyof Settings)[];

function isValidValue(key: keyof Settings, value: unknown): boolean {
  const d = DEFAULT_SETTINGS[key];
  if (key === "density") return value === "comfortable" || value === "compact";
  if (typeof d === "boolean") return typeof value === "boolean";
  if (typeof d === "number") return typeof value === "number" && Number.isFinite(value);
  if (typeof d === "string") return typeof value === "string";
  return false;
}

/** Merged settings: stored overrides on top of defaults. Unknown stored keys are ignored. */
export function getSettings(db: Database): Settings {
  const out: Settings = { ...DEFAULT_SETTINGS };
  try {
    const rows = db.query("SELECT key, value FROM app_settings").all() as { key: string; value: string }[];
    for (const row of rows) {
      if (!(KEYS as string[]).includes(row.key)) continue;
      try {
        const parsed: unknown = JSON.parse(row.value);
        const key = row.key as keyof Settings;
        if (isValidValue(key, parsed)) (out as Record<string, unknown>)[key] = parsed;
      } catch {
        // Corrupt stored value: fall back to the default for that key.
      }
    }
  } catch {
    // Table not yet migrated (pre-0007 database): defaults only.
    return out;
  }
  return out;
}

/**
 * Store a partial settings update. Only known keys with the right JSON
 * type are accepted; anything else is reported back as ignored.
 * Returns the merged settings plus the ignored keys.
 */
export function putSettings(
  db: Database,
  patch: Record<string, unknown>,
): { settings: Settings; ignored: string[] } {
  const ignored: string[] = [];
  const now = new Date().toISOString();
  for (const [key, value] of Object.entries(patch)) {
    if (!(KEYS as string[]).includes(key) || !isValidValue(key as keyof Settings, value)) {
      ignored.push(key);
      continue;
    }
    db.query(
      "INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
    ).run(key, JSON.stringify(value), now);
  }
  return { settings: getSettings(db), ignored };
}
