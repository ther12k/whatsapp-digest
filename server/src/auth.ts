// Server-side auth: admin password, signed session cookies, login
// rate limiting. Sessions live in SQLite (table `sessions`); the
// cookie only carries a signed token, the row is the authority.
//
// Cookie format:  <token>.<hmac>  where hmac = HMAC-SHA256(
// APP_SESSION_SECRET, token ). httpOnly, SameSite=Lax, Path=/.
// The token itself is never stored — only its SHA-256.
//
// Rate limit: 5 failed logins per 15 minutes per IP, then 429 until
// the window passes. A successful login clears that IP's failures.
//
// The first admin password is set by the operator on first run via
// POST /api/auth/setup. There is no default password anywhere.
import type { Database } from "bun:sqlite";
import { createHmac, createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { AppConfig } from "./config";
import { nowIso } from "./db";

export const SESSION_COOKIE = "wd_session";
export const MAX_LOGIN_FAILURES = 5;
export const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const ADMIN_PASSWORD_KEY = "admin_password_hash";
const MIN_PASSWORD_LENGTH = 8;

export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function signToken(token: string, secret: string): string {
  return createHmac("sha256", secret).update(token, "utf8").digest("hex");
}

export function makeSessionCookieValue(token: string, secret: string): string {
  return `${token}.${signToken(token, secret)}`;
}

/** Verify a cookie value and return the token, or null. */
export function parseSessionCookie(value: string | undefined, secret: string): string | null {
  if (!value) return null;
  const dot = value.lastIndexOf(".");
  if (dot <= 0) return null;
  const token = value.slice(0, dot);
  const sig = value.slice(dot + 1);
  const expected = signToken(token, secret);
  const a = Buffer.from(sig, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  return token;
}

export interface Session {
  id: string;
  expiresAt: string;
  ip: string | null;
}

export function isAdminSetup(db: Database): boolean {
  const row = db.query("SELECT value FROM auth_settings WHERE key = ?").get(ADMIN_PASSWORD_KEY) as
    | { value: string }
    | null;
  return row !== null;
}

export async function setAdminPassword(db: Database, password: string): Promise<void> {
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new Error(`Password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
  }
  const hash = await Bun.password.hash(password);
  db.query(
    "INSERT INTO auth_settings (key, value, updated_at) VALUES (?, ?, ?) " +
      "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
  ).run(ADMIN_PASSWORD_KEY, hash, nowIso());
}

export async function verifyAdminPassword(db: Database, password: string): Promise<boolean> {
  const row = db.query("SELECT value FROM auth_settings WHERE key = ?").get(ADMIN_PASSWORD_KEY) as
    | { value: string }
    | null;
  if (!row) return false;
  return Bun.password.verify(password, row.value);
}

/** Create a session row and return the raw token for the cookie. */
export function createSession(db: Database, config: AppConfig, ip: string | null): string {
  const token = randomBytes(32).toString("hex");
  const expiresAt = new Date(Date.now() + config.sessionTtlSeconds * 1000).toISOString();
  db.query("INSERT INTO sessions (id, created_at, expires_at, last_seen_at, ip) VALUES (?, ?, ?, ?, ?)").run(
    hashToken(token),
    nowIso(),
    expiresAt,
    nowIso(),
    ip,
  );
  return token;
}

/** Look up a session by token. Expired rows are deleted lazily. */
export function getSession(db: Database, token: string): Session | null {
  const row = db.query("SELECT id, expires_at AS expiresAt, ip FROM sessions WHERE id = ?").get(hashToken(token)) as
    | Session
    | null;
  if (!row) return null;
  if (new Date(row.expiresAt).getTime() <= Date.now()) {
    db.query("DELETE FROM sessions WHERE id = ?").run(row.id);
    return null;
  }
  db.query("UPDATE sessions SET last_seen_at = ? WHERE id = ?").run(nowIso(), row.id);
  return row;
}

export function deleteSession(db: Database, token: string): void {
  db.query("DELETE FROM sessions WHERE id = ?").run(hashToken(token));
}

/** Record a login attempt; returns the number of failures from this
 *  IP inside the current 15-minute window (after recording). */
export function recordLoginAttempt(db: Database, ip: string, success: boolean): number {
  db.query("INSERT INTO login_attempts (ip, attempted_at, success) VALUES (?, ?, ?)").run(
    ip,
    nowIso(),
    success ? 1 : 0,
  );
  if (success) {
    db.query("DELETE FROM login_attempts WHERE ip = ?").run(ip);
    return 0;
  }
  const windowStart = new Date(Date.now() - LOGIN_WINDOW_MS).toISOString();
  const row = db
    .query("SELECT COUNT(*) AS c FROM login_attempts WHERE ip = ? AND success = 0 AND attempted_at >= ?")
    .get(ip, windowStart) as { c: number };
  return row.c;
}

export function loginFailuresInWindow(db: Database, ip: string): number {
  const windowStart = new Date(Date.now() - LOGIN_WINDOW_MS).toISOString();
  const row = db
    .query("SELECT COUNT(*) AS c FROM login_attempts WHERE ip = ? AND success = 0 AND attempted_at >= ?")
    .get(ip, windowStart) as { c: number };
  return row.c;
}

export function isLoginLockedOut(db: Database, ip: string): boolean {
  return loginFailuresInWindow(db, ip) >= MAX_LOGIN_FAILURES;
}
