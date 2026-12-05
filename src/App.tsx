import { Component, useEffect, useRef, type ErrorInfo, type ReactNode } from 'react';
import { AlertTriangle, Sparkles } from 'lucide-react';
import { cn } from '@/utils/cn';
import { ThemeProvider } from '@/lib/theme';
import { UIProvider, useUI } from '@/lib/ui';
import { LiveProvider, useLive } from '@/lib/live';
import { StoreProvider } from '@/lib/store';
import { LoginGate } from '@/components/LoginGate';
import { navigate, PAGES, useRoute, type Page } from '@/lib/router';
import { Sidebar } from '@/components/layout/Sidebar';
import { Topbar, CommandPalette } from '@/components/layout/Topbar';
import { ToastHost } from '@/components/ui/overlay';
import { ExhibitHost } from '@/components/shared/ExhibitHost';
import { DesignNotesDialog } from '@/components/shared/DesignNotesDialog';
import { Overview } from '@/screens/Overview';
import { Chats } from '@/screens/Chats';
import { Digests } from '@/screens/Digests';
import { Search } from '@/screens/Search';
import { SyncJobs } from '@/screens/SyncJobs';
import { DataModel } from '@/screens/DataModel';
import { Settings } from '@/screens/Settings';

export default function App() {
  return (
    <ErrorBoundary>
      <ThemeProvider>
        <UIProvider>
          <LiveProvider>
            <StoreProvider>
              <Shell />
            </StoreProvider>
          </LiveProvider>
        </UIProvider>
      </ThemeProvider>
    </ErrorBoundary>
  );
}

const SCREENS: Record<Page, (props: { params: Record<string, string> }) => ReactNode> = {
  overview: Overview,
  chats: Chats,
  digests: Digests,
  search: Search,
  sync: SyncJobs,
  data: DataModel,
  settings: Settings,
};
const FULL_HEIGHT = new Set<Page>(['chats']);

function Shell() {
  const { page, params } = useRoute();
  const { paletteOpen, setPalette, exhibit, notesOpen, setNotes } = useUI();
  const live = useLive();
  const mainRef = useRef<HTMLElement>(null);

  useEffect(() => {
    mainRef.current?.scrollTo({ top: 0 });
  }, [page]);

  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPalette(!paletteOpen);
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey || paletteOpen || notesOpen || !!exhibit) return;
      const el = e.target as HTMLElement | null;
      const tag = el?.tagName?.toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || el?.isContentEditable) return;

      if (e.key === '?') {
        e.preventDefault();
        setNotes(true);
      } else if (e.key >= '1' && e.key <= '7') {
        const next = PAGES[Number(e.key) - 1];
        if (next) {
          e.preventDefault();
          navigate(next);
        }
      }
    };
    window.addEventListener('keydown', on);
    return () => window.removeEventListener('keydown', on);
  }, [paletteOpen, setPalette, exhibit, notesOpen, setNotes]);

  const Screen = SCREENS[page] ?? Overview;
  const fullHeight = FULL_HEIGHT.has(page);

  // Server-side auth gate: no stored message is shown before login.
  if (live.authState === 'loading') {
    return (
      <div className="flex h-screen items-center justify-center bg-bg text-ink">
        <div className="text-sm text-ink-3">Connecting to the ledger…</div>
      </div>
    );
  }
  if (live.authState !== 'authed') {
    return <LoginGate />;
  }
  if (!live.ready) {
    return (
      <div className="flex h-screen items-center justify-center bg-bg text-ink">
        <div className="text-sm text-ink-3">
          {live.loadError ? `Could not load the live archive: ${live.loadError}` : 'Loading live archive…'}
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-screen overflow-hidden bg-bg text-ink">
      <Sidebar page={page} />
      <div className="flex min-w-0 flex-1 flex-col">
        <Topbar page={page} />
        <main ref={mainRef} className="min-h-0 flex-1 overflow-y-auto">
          <div key={page} className={cn('anim-page p-7', fullHeight ? 'flex h-full flex-col pb-6' : 'pb-5')}>
            <ErrorBoundary key={page}>
              <Screen params={params} />
            </ErrorBoundary>
            {!fullHeight && (
              <footer className="mt-8 flex flex-wrap items-center justify-between gap-3 border-t border-line/80 pt-4 text-xs text-ink-3">
                <span>WhatsApp Digest · A private, read-only conversation ledger</span>
                <span className="inline-flex items-center gap-3">
                  <span className="inline-flex items-center gap-1.5">
                    <Sparkles size={12} className="text-primary" /> Live archive · {live.total.all} stored messages · {(live.digestsApi?.months ?? []).some((m) => m.sections > 0) ? `${(live.digestsApi?.months ?? []).filter((m) => m.sections > 0).length} digest(s) stored` : 'no digest generated yet'}
                  </span>
                  <span>·</span>
                  <button type="button" onClick={() => setNotes(true)} className="font-medium text-primary-ink hover:underline">
                    Design & data notes
                  </button>
                </span>
              </footer>
            )}
          </div>
        </main>
      </div>
      <ExhibitHost />
      <DesignNotesDialog />
      <CommandPalette />
      <ToastHost />
    </div>
  );
}

class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error(error, info);
  }
  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="flex min-h-[320px] items-center justify-center p-8">
        <div className="max-w-md rounded-2xl border border-line bg-card p-6 text-center shadow-card">
          <div className="mx-auto mb-3 flex h-10 w-10 items-center justify-center rounded-full bg-warn/10 text-warn">
            <AlertTriangle size={18} />
          </div>
          <div className="text-sm font-semibold text-ink">This panel hit an error</div>
          <p className="mt-1 text-[13px] text-ink-3">The ledger is untouched. Reload the panel to continue.</p>
          <button type="button" onClick={() => this.setState({ error: null })} className="mt-4 rounded-lg bg-primary px-3.5 py-2 text-sm font-medium text-primary-fg hover:brightness-110">
            Reload panel
          </button>
        </div>
      </div>
    );
  }
}
