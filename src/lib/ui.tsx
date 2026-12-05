import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from 'react';
import { uid } from './utils';

export type Toast = { id: string; title: string; detail?: string };
export type ExhibitSibling = { code: string; gid: string; section?: string };
export type ExhibitState = {
  gid: string;
  code?: string;
  variant: 'dialog' | 'drawer';
  digestLabel?: string;
  siblings?: ExhibitSibling[];
} | null;

type OpenExhibitOpts = {
  code?: string;
  variant?: 'dialog' | 'drawer';
  digestLabel?: string;
  siblings?: ExhibitSibling[];
};

type UI = {
  toasts: Toast[];
  toast: (title: string, detail?: string) => void;
  dismiss: (id: string) => void;
  exhibit: ExhibitState;
  openExhibit: (gid: string, opts?: OpenExhibitOpts) => void;
  closeExhibit: () => void;
  paletteOpen: boolean;
  setPalette: (open: boolean) => void;
  notesOpen: boolean;
  setNotes: (open: boolean) => void;
};

const Ctx = createContext<UI | null>(null);

export function UIProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [exhibit, setExhibit] = useState<ExhibitState>(null);
  const [paletteOpen, setPalette] = useState(false);
  const [notesOpen, setNotes] = useState(false);
  const timers = useRef<number[]>([]);

  const dismiss = useCallback((id: string) => setToasts((t) => t.filter((x) => x.id !== id)), []);
  const toast = useCallback(
    (title: string, detail?: string) => {
      const id = uid();
      setToasts((t) => [...t.slice(-2), { id, title, detail }]);
      timers.current.push(window.setTimeout(() => dismiss(id), 4400));
    },
    [dismiss],
  );
  const openExhibit = useCallback(
    (gid: string, opts?: OpenExhibitOpts) =>
      setExhibit({
        gid,
        code: opts?.code,
        variant: opts?.variant ?? 'dialog',
        digestLabel: opts?.digestLabel,
        siblings: opts?.siblings,
      }),
    [],
  );
  const closeExhibit = useCallback(() => setExhibit(null), []);

  const value = useMemo<UI>(
    () => ({ toasts, toast, dismiss, exhibit, openExhibit, closeExhibit, paletteOpen, setPalette, notesOpen, setNotes }),
    [toasts, toast, dismiss, exhibit, openExhibit, closeExhibit, paletteOpen, notesOpen],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useUI(): UI {
  const c = useContext(Ctx);
  if (!c) throw new Error('UIProvider missing');
  return c;
}
