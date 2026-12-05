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
  // Digest generation (model/provider). The API key is NEVER here: it is
  // read from the process environment (DIGEST_API_KEY / OPENAI_API_KEY).
  digestGenerationEnabled: boolean;
  digestApiBaseUrl: string;
  digestPrimaryModel: string;
  /** Submodel: writes the per-chunk summaries when a month is chunked. */
  digestSubmodelModel: string;
  /** Comma-separated, tried in order after the primary model. */
  digestFallbackModels: string;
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
  // Off by default: sending message text to an endpoint is a deliberate
  // operator decision, never a default. The defaults name the decided
  // stack (9Router; GLM 5.4 orchestrator, Luna fallback) but nothing runs
  // until the switch is on and a key exists in the environment.
  digestGenerationEnabled: false,
  digestApiBaseUrl: "https://9router.halotec.my.id/v1",
  digestPrimaryModel: "glm/glm-5.4",
  digestSubmodelModel: "ccs/gpt-6-luna",
  digestFallbackModels: "ccs/gpt-6-luna",
  hashIdentifiers: true,
  storeMediaBodies: true,
  mediaFetchWindow: "off-peak",
  exportIncludesBodies: false,
  retention: "keep-all",
  gowaRateCalls: 5,
  pauseOnRateLimit: true,
};

const KEYS = Object.keys(DEFAULT_SETTINGS) as (keyof Settings)[];

/** A value that looks like a credential must never be stored in
 *  app_settings (the API key belongs in the server environment only). */
export function looksLikeSecret(value: string): boolean {
  return /^(sk[-_]|ak-|Bearer\s)|[A-Za-z0-9_-]{40,}/.test(value.trim());
}

/** Keys whose value is a URL or a model id — rejected when it is a
 *  credential pasted into the wrong field by mistake. */
const NO_SECRET_KEYS = new Set<keyof Settings>([
  "digestApiBaseUrl",
  "digestPrimaryModel",
  "digestFallbackModels",
]);

function isValidValue(key: keyof Settings, value: unknown): boolean {
  const d = DEFAULT_SETTINGS[key];
  if (key === "density") return value === "comfortable" || value === "compact";
  if (typeof d === "boolean") return typeof value === "boolean";
  if (typeof d === "number") return typeof value === "number" && Number.isFinite(value);
  if (typeof d === "string") {
    if (typeof value !== "string") return false;
    if (NO_SECRET_KEYS.has(key) && looksLikeSecret(value)) return false;
    if (key === "digestApiBaseUrl" && value !== "" && !/^https?:\/\/[^\s]+$/i.test(value)) return false;
    return true;
  }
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
