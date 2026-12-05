import { createContext, useContext, useEffect, useMemo, useReducer, useRef, type ReactNode } from 'react';
import { DEFAULT_SETTINGS, type Settings } from '@/data/settings';
import { api } from './api';
import { useLive } from './live';
import { pad } from './utils';

/* ---------- Wall clock (display only) ---------- */
const MOUNT = Date.now();
const BASE_SEC = 16 * 3600 + 41 * 60 + 52;
function nowTotal(): number {
  return BASE_SEC + Math.floor((Date.now() - MOUNT) / 1000);
}
export function nowClock(): string {
  const s = nowTotal();
  return `${pad(Math.floor(s / 3600) % 24)}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}`;
}
export function nowShort(): string {
  return nowClock().slice(0, 5);
}
export function elapsedSince(hms: string): string {
  const [h, m, s] = hms.split(':').map(Number);
  const d = Math.max(0, nowTotal() - (h * 3600 + m * 60 + s));
  return `${pad(Math.floor(d / 60))}:${pad(d % 60)}`;
}

// Digest versions as reported by the backend: no digest has been generated
// for either month (see /api/digests — generation: not_configured). The
// monthly digest readers show an empty state until generation exists.
export type DigestInfo = {
  nov: { version: string };
  dec: { version: string; covered: number; onFile: number; chunks: number };
};

type State = {
  settings: Settings;
  saved: Settings;
  digest: DigestInfo;
  /** True once settings were loaded from /api/settings. */
  settingsLoaded: boolean;
  /** Last server save failure, if any. */
  settingsError: string | null;
  /** One line per key the server refused, with the reason. */
  settingsRejected: string[];
};

type Action =
  | { type: 'SETTINGS'; patch: Partial<Settings> }
  | { type: 'SAVE'; saved: Settings; rejected: string[] }
  | { type: 'LOAD'; saved: Settings }
  | { type: 'SAVE_ERROR'; error: string }
  | { type: 'DISCARD' };

// Settings live ONLY in history.db (app_settings, migration 0007),
// read/written through GET/PUT /api/settings. The old browser copy
// (localStorage key wad.settings.v1) is retired: it drifted per device
// and vanished on a new browser. Defaults apply until the server copy
// loads; a failed load keeps defaults and reports settingsError.
// Theme + accent are the one exception — a pre-login, per-device
// display preference kept in localStorage by theme.tsx, not workspace
// data or policy.
function init(): State {
  return {
    settings: DEFAULT_SETTINGS,
    saved: DEFAULT_SETTINGS,
    settingsLoaded: false,
    settingsError: null,
    settingsRejected: [],
    digest: { nov: { version: 'not generated' }, dec: { version: 'not generated', covered: 0, onFile: 15, chunks: 0 } },
  };
}

function reducer(s: State, a: Action): State {
  switch (a.type) {
    case 'SETTINGS':
      return { ...s, settings: { ...s.settings, ...a.patch } };
    case 'SAVE':
      return { ...s, saved: a.saved, settings: a.saved, settingsError: null, settingsRejected: a.rejected };
    case 'LOAD':
      return { ...s, saved: a.saved, settings: a.saved, settingsLoaded: true, settingsError: null, settingsRejected: [] };
    case 'SAVE_ERROR':
      return { ...s, settingsError: a.error };
    case 'DISCARD':
      return { ...s, settings: s.saved, settingsRejected: [] };
    default:
      return s;
  }
}

type Store = State & {
  dirty: boolean;
  updateSettings: (patch: Partial<Settings>) => void;
  /** Persist the working copy to /api/settings. Returns false on failure. */
  save: () => Promise<boolean>;
  discard: () => void;
};

const Ctx = createContext<Store | null>(null);

export function StoreProvider({ children }: { children: ReactNode }) {
  const [s, dispatch] = useReducer(reducer, undefined, init);
  const live = useLive();
  const loadedRef = useRef(false);

  // Load the server copy once the session is authed. Before that the
  // defaults stand in; the settings screen shows them as-is.
  useEffect(() => {
    if (live.authState !== 'authed' || loadedRef.current) return;
    loadedRef.current = true;
    api
      .settings()
      .then((res) => {
        dispatch({ type: 'LOAD', saved: { ...DEFAULT_SETTINGS, ...(res.settings as Partial<Settings>) } });
      })
      .catch((err) => {
        loadedRef.current = false;
        dispatch({ type: 'SAVE_ERROR', error: err instanceof Error ? err.message : 'Could not load settings.' });
      });
  }, [live.authState]);

  // Honour "Reduce motion" and "Density" preferences everywhere.
  useEffect(() => {
    document.documentElement.dataset.motion = s.settings.reduceMotion ? 'reduce' : '';
    document.documentElement.dataset.density = s.settings.density;
  }, [s.settings.reduceMotion, s.settings.density]);

  const store = useMemo<Store>(
    () => ({
      ...s,
      dirty: JSON.stringify(s.settings) !== JSON.stringify(s.saved),
      updateSettings: (patch) => dispatch({ type: 'SETTINGS', patch }),
      save: async () => {
        try {
          // Send ONLY what changed. PUT stores exactly the keys it receives,
          // so sending the whole object used to save the digest fields at
          // whatever the form displayed — silently pinning the built-in
          // defaults (or a stale value) over a matching DIGEST_* env var.
          const patch: Record<string, string | number | boolean> = {};
          for (const key of Object.keys(s.settings) as (keyof Settings)[]) {
            if (JSON.stringify(s.settings[key]) !== JSON.stringify(s.saved[key])) {
              patch[key] = s.settings[key] as string | number | boolean;
            }
          }
          if (Object.keys(patch).length === 0) {
            dispatch({ type: 'SAVE', saved: s.saved, rejected: [] });
            return true;
          }
          const res = await api.saveSettings(patch);
          const rejected = (res.rejected ?? []).map((r) => `${r.key}: ${r.reason}`);
          dispatch({ type: 'SAVE', saved: { ...DEFAULT_SETTINGS, ...(res.settings as Partial<Settings>) }, rejected });
          return true;
        } catch (err) {
          dispatch({ type: 'SAVE_ERROR', error: err instanceof Error ? err.message : 'Could not save settings.' });
          return false;
        }
      },
      discard: () => dispatch({ type: 'DISCARD' }),
    }),
    [s],
  );

  return <Ctx.Provider value={store}>{children}</Ctx.Provider>;
}

export function useStore(): Store {
  const c = useContext(Ctx);
  if (!c) throw new Error('StoreProvider missing');
  return c;
}
