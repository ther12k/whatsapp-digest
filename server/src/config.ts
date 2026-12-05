// Environment + configuration for the WhatsApp Digest backend.
//
// Bun loads a `.env` file in the working directory automatically; values
// below can also come from the real environment (deployment, systemd,
// container). No secret is ever given a default value.
import { randomBytes } from "node:crypto";
import { join } from "node:path";

export interface AppConfig {
  /** Port the HTTP server listens on. */
  port: number;
  /** 'development' | 'production' | 'test' — from NODE_ENV. */
  env: string;
  /** SQLite file. Default: server/data/history.db (a COPY of the live
   *  history store — the live ~/workspace/gowa-history/history.db is
   *  never opened in place). */
  dbPath: string;
  /** Directory for dated database backups (VACUUM INTO copies). */
  backupDir: string;
  /** GOWA gateway base URL (read-only WhatsApp source). */
  gowaBaseUrl: string;
  /** Optional GOWA Basic Auth credential, "user:password". Only used
   *  when GOWA requires auth (e.g. behind the ther12k subdomain). */
  gowaBasicAuth: string | undefined;
  /** Secret used to sign session cookies. REQUIRED in production —
   *  the server refuses to start without it there. In dev/test an
   *  ephemeral secret is generated and loudly warned about. */
  sessionSecret: string;
  sessionSecretIsEphemeral: boolean;
  /** Session lifetime in seconds (default 7 days). */
  sessionTtlSeconds: number;
  /** Directory holding the built frontend (repo root dist/). Served
   *  statically in prod; if absent the server answers 503 for pages. */
  frontendDir: string;
}

function mustReadEnv(name: string): string | undefined {
  const v = process.env[name];
  return v !== undefined && v !== "" ? v : undefined;
}

export function loadConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  const env = (process.env.NODE_ENV ?? "development").toLowerCase();
  const isProd = env === "production";

  let sessionSecret = mustReadEnv("APP_SESSION_SECRET");
  let sessionSecretIsEphemeral = false;
  if (!sessionSecret) {
    if (isProd) {
      throw new Error(
        "APP_SESSION_SECRET is not set. Refusing to start in production without a session secret. " +
          "Set APP_SESSION_SECRET in the environment (never in the repo) and restart.",
      );
    }
    sessionSecret = randomBytes(32).toString("hex");
    sessionSecretIsEphemeral = true;
    console.warn(
      "[config] WARNING: APP_SESSION_SECRET is not set — using an ephemeral secret. " +
        "All sessions will be invalidated on restart. Set APP_SESSION_SECRET for real use.",
    );
  }

  const serverDir = join(import.meta.dir, "..");
  const config: AppConfig = {
    port: Number(mustReadEnv("APP_PORT") ?? 3002),
    env,
    dbPath: mustReadEnv("DB_PATH") ?? join(serverDir, "data", "history.db"),
    backupDir: mustReadEnv("BACKUP_DIR") ?? join(serverDir, "backups"),
    gowaBaseUrl: mustReadEnv("GOWA_BASE_URL") ?? "http://127.0.0.1:3001",
    gowaBasicAuth: mustReadEnv("GOWA_BASIC_AUTH"),
    sessionSecret,
    sessionSecretIsEphemeral,
    sessionTtlSeconds: Number(mustReadEnv("SESSION_TTL_SECONDS") ?? 7 * 24 * 3600),
    frontendDir: mustReadEnv("FRONTEND_DIR") ?? join(serverDir, "..", "dist"),
  };
  return { ...config, ...overrides };
}
