export const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** Scenario "today" for the prototype clock: the archive's last pull day. */
export const TODAY = '2026-12-04';

export function pad(n: number, w = 2): string {
  return String(n).padStart(w, '0');
}

/** Stable 8-hex fingerprint (FNV-1a). Used for display-only ledger hashes. */
export function shortHash(s: string): string {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function shuffle<T>(arr: T[], rnd: () => number): T[] {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

export function dayToDate(day: string): Date {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(y, (m || 1) - 1, d || 1);
}
export function iso(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
export function fmtDay(day: string, weekday = true): string {
  const dt = dayToDate(day);
  const base = `${dt.getDate()} ${MONTHS[dt.getMonth()]} ${dt.getFullYear()}`;
  return weekday ? `${WEEKDAYS[dt.getDay()]}, ${base}` : base;
}
export function fmtDayShort(day: string): string {
  const dt = dayToDate(day);
  return `${dt.getDate()} ${MONTHS[dt.getMonth()]}`;
}
export function relDay(day: string): string {
  if (day === TODAY) return 'Today';
  const d = dayToDate(day);
  d.setDate(d.getDate() + 1);
  if (iso(d) === TODAY) return 'Yesterday';
  return fmtDayShort(day);
}
export function monthKey(day: string): string {
  return day.slice(0, 7);
}
export function fmtMonthKey(key: string): string {
  const [y, m] = key.split('-').map(Number);
  return `${MONTHS[m - 1]} ${y}`;
}
export function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n));
}
export function pct(n: number, d: number): string {
  return d ? `${((n / d) * 100).toFixed(1)}%` : '0.0%';
}
export function uid(): string {
  return Math.random().toString(36).slice(2, 10);
}
export function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}
