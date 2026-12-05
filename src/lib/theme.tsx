import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';

export type Mode = 'light' | 'dark' | 'system';
export type Accent = 'lime' | 'ocean' | 'violet';
type ThemeState = { mode: Mode; accent: Accent };

const KEY = 'wad.theme.v1';
const MODES: Mode[] = ['light', 'dark', 'system'];
const ACCENTS: Accent[] = ['lime', 'ocean', 'violet'];

function systemDark(): boolean {
  return typeof window !== 'undefined' && !!window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
}

function load(): ThemeState {
  let state: ThemeState = { mode: 'system', accent: 'lime' };
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) {
      const p = JSON.parse(raw);
      if (MODES.includes(p.mode) && ACCENTS.includes(p.accent)) state = { mode: p.mode, accent: p.accent };
    }
  } catch {
    /* storage unavailable — defaults apply */
  }
  // Apply before first paint to avoid a flash.
  const el = document.documentElement;
  el.dataset.theme = state.mode === 'system' ? (systemDark() ? 'dark' : 'light') : state.mode;
  el.dataset.accent = state.accent;
  return state;
}

type ThemeCtx = ThemeState & {
  resolved: 'light' | 'dark';
  setMode: (m: Mode) => void;
  setAccent: (a: Accent) => void;
};

const Ctx = createContext<ThemeCtx | null>(null);

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<ThemeState>(load);
  const [sysDark, setSysDark] = useState(systemDark);

  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const on = (e: MediaQueryListEvent) => setSysDark(e.matches);
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, []);

  const resolved: 'light' | 'dark' = state.mode === 'system' ? (sysDark ? 'dark' : 'light') : state.mode;

  useEffect(() => {
    const el = document.documentElement;
    el.dataset.theme = resolved;
    el.dataset.accent = state.accent;
    try {
      localStorage.setItem(KEY, JSON.stringify(state));
    } catch {
      /* ignore */
    }
  }, [resolved, state]);

  const value = useMemo<ThemeCtx>(
    () => ({
      ...state,
      resolved,
      setMode: (mode) => setState((s) => ({ ...s, mode })),
      setAccent: (accent) => setState((s) => ({ ...s, accent })),
    }),
    [state, resolved],
  );

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useTheme(): ThemeCtx {
  const c = useContext(Ctx);
  if (!c) throw new Error('ThemeProvider missing');
  return c;
}
