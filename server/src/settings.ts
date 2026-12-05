// App settings — the single store for workspace settings (migration 0007).
//
// The frontend used to persist these in browser localStorage
// (wad.settings.v1): a second copy that drifted per device and was lost
// on a new browser. Settings now live only in history.db (app_settings)
// and are read/written through GET/PUT /api/settings. Defaults below
// mirror the frontend's DEFAULT_SETTINGS in src/data/settings.ts —
// keep the two in sync when a key is added or removed.
import type { Database } from "bun:sqlite";

/** The decided digest stack. One copy on the server: DEFAULT_SETTINGS and
 *  llm.ts both read these, so the built-in default cannot drift between
 *  the settings API and generation. Resolution order for every digest
 *  field: the app setting (settable at runtime) wins, then the
 *  environment, then these values. */
export const DIGEST_MODEL_DEFAULTS = {
  orchestrator: "glm/glm-5.4",
  subagent: "ccs/gpt-6-luna",
  fallbacks: "ccs/gpt-6-luna",
  provider: "9router",
  baseUrl: "https://9router.halotec.my.id/v1",
} as const;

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
  digestApiBaseUrl: DIGEST_MODEL_DEFAULTS.baseUrl,
  digestPrimaryModel: DIGEST_MODEL_DEFAULTS.orchestrator,
  digestSubmodelModel: DIGEST_MODEL_DEFAULTS.subagent,
  digestFallbackModels: DIGEST_MODEL_DEFAULTS.fallbacks,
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
  "digestSubmodelModel",
  "digestFallbackModels",
]);

/** The digest endpoint receives the API key and the month's message
 *  text, so its base URL is restricted: https to an allowlisted host,
 *  or plain http to loopback only (local stubs). DIGEST_ALLOWED_API_HOSTS
 *  is the COMPLETE list of allowed remote hosts — it replaces the default
 *  `9router.halotec.my.id`, it does not add to it. */
const DEFAULT_ALLOWED_API_HOST = "9router.halotec.my.id";

export function apiUrlAllowed(raw: string): { ok: boolean; reason: string | null } {
  const value = raw.trim();
  if (value === "") return { ok: true, reason: null }; // empty falls back to env / default
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, reason: "not a valid URL" };
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return { ok: false, reason: `unsupported scheme ${url.protocol.replace(/:$/, "")}` };
  }
  const host = url.hostname.toLowerCase();
  const loopback = host === "127.0.0.1" || host === "localhost" || host === "::1";
  if (url.protocol !== "https:" && !loopback) {
    return { ok: false, reason: "the API key would travel over plain HTTP to a non-loopback host" };
  }
  const allowRaw = (process.env.DIGEST_ALLOWED_API_HOSTS ?? "").trim() || DEFAULT_ALLOWED_API_HOST;
  const allowed = allowRaw
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter((h) => h !== "");
  if (!loopback && !allowed.includes(host)) {
    return { ok: false, reason: `host ${host} is not in the allowed API hosts (DIGEST_ALLOWED_API_HOSTS)` };
  }
  return { ok: true, reason: null };
}

function isValidValue(key: keyof Settings, value: unknown): boolean {
  const d = DEFAULT_SETTINGS[key];
  if (key === "density") return value === "comfortable" || value === "compact";
  if (typeof d === "boolean") return typeof value === "boolean";
  if (typeof d === "number") return typeof value === "number" && Number.isFinite(value);
  if (typeof d === "string") {
    if (typeof value !== "string") return false;
    if (NO_SECRET_KEYS.has(key) && looksLikeSecret(value)) return false;
    if (key === "digestApiBaseUrl" && value !== "" && !apiUrlAllowed(value).ok) return false;
    return true;
  }
  return false;
}

/** The stored JSON value of one key, WITHOUT validity filtering — for
 *  spotting a stored value that the policy now refuses (storedSettings
 *  would silently omit it, and callers must not mistake that for unset). */
export function rawStoredSetting(db: Database, key: keyof Settings): unknown {
  try {
    const row = db.query("SELECT value FROM app_settings WHERE key = ?").get(key) as { value: string } | null;
    if (!row) return undefined;
    return JSON.parse(row.value) as unknown;
  } catch {
    return undefined;
  }
}

/** Only what is explicitly stored in app_settings (valid values only).
 *  getSettings merges DEFAULT_SETTINGS, so its output cannot tell "the
 *  operator saved this" from "nobody touched it" — callers that need that
 *  distinction (model-config source audit) read the stored rows directly. */
export function storedSettings(db: Database): Partial<Settings> {
  const out: Partial<Settings> = {};
  try {
    const rows = db.query("SELECT key, value FROM app_settings").all() as { key: string; value: string }[];
    for (const row of rows) {
      if (!(KEYS as string[]).includes(row.key)) continue;
      try {
        const parsed: unknown = JSON.parse(row.value);
        const key = row.key as keyof Settings;
        if (isValidValue(key, parsed)) (out as Record<string, unknown>)[key] = parsed;
      } catch {
        // Corrupt stored value: treat as not stored.
      }
    }
  } catch {
    // Table not yet migrated (pre-0007 database): nothing stored.
  }
  return out;
}

/** Merged settings: stored overrides on top of defaults. Unknown stored keys are ignored. */
export function getSettings(db: Database): Settings {
  return { ...DEFAULT_SETTINGS, ...storedSettings(db) };
}

/** The four digest fields where env/defaults can apply. */
export type DigestField = "digestApiBaseUrl" | "digestPrimaryModel" | "digestSubmodelModel" | "digestFallbackModels";

/** Settings whose digest fields show the value generation would REALLY
 *  use, not the built-in default standing in for an unstored field. The
 *  Settings screen must never display a model that differs from the one
 *  the next run would call (or save that value over an env var). */
export function effectiveSettings(
  merged: Settings,
  effective: { baseUrl: string; primary: string; submodel: string; fallbacks: string[] },
): Settings {
  return {
    ...merged,
    digestApiBaseUrl: effective.baseUrl,
    digestPrimaryModel: effective.primary,
    digestSubmodelModel: effective.submodel,
    digestFallbackModels: effective.fallbacks.join(", "),
  };
}

/** Why a known key was refused, for the settings screen. */
function rejectionReason(key: keyof Settings, value: unknown): string {
  if (key === "digestApiBaseUrl" && typeof value === "string") {
    const policy = apiUrlAllowed(value);
    return policy.reason ?? "not allowed";
  }
  if (NO_SECRET_KEYS.has(key) && typeof value === "string" && looksLikeSecret(value)) {
    return "that looks like a credential; the API key belongs in the server environment, not in a setting";
  }
  const d = DEFAULT_SETTINGS[key];
  return typeof d === "boolean"
    ? "expected true or false"
    : typeof d === "number"
      ? "expected a number"
      : key === "density"
        ? 'expected "comfortable" or "compact"'
        : "expected a text value";
}

/**
 * Store a partial settings update. Only known keys with the right JSON
 * type and an allowed value are accepted. Two reports come back so the
 * caller can be precise:
 *   ignored  — unknown key, or the wrong JSON type
 *   rejected — a known key whose value policy refused (with a reason)
 * Returns the merged settings.
 */
export function putSettings(
  db: Database,
  patch: Record<string, unknown>,
): { settings: Settings; ignored: string[]; rejected: { key: string; reason: string }[] } {
  const ignored: string[] = [];
  const rejected: { key: string; reason: string }[] = [];
  const now = new Date().toISOString();
  for (const [key, value] of Object.entries(patch)) {
    if (!(KEYS as string[]).includes(key)) {
      ignored.push(key);
      continue;
    }
    if (!isValidValue(key as keyof Settings, value)) {
      rejected.push({ key, reason: rejectionReason(key as keyof Settings, value) });
      continue;
    }
    db.query(
      "INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
    ).run(key, JSON.stringify(value), now);
  }
  return { settings: getSettings(db), ignored, rejected };
}
