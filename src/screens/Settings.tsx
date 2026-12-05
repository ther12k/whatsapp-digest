import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { ArrowUpRight, BookOpen, Check, Download, KeyRound, Lock, LogOut, Palette, Plug, RefreshCw, Save, ShieldCheck, SlidersHorizontal, Upload } from 'lucide-react';
import { cn } from '@/utils/cn';
import { navigate } from '@/lib/router';
import { api, type ApiDigestProbe } from '@/lib/api';
import { useStore } from '@/lib/store';
import { useUI } from '@/lib/ui';
import { useLive } from '@/lib/live';
import { PageHeader, ThemePanel } from '@/components/layout/Topbar';
import { Badge, Button, Card, CardLabel, Input, ParticipantAvatar, Segmented, Select, SettingRow, Switch } from '@/components/ui/primitives';
import { Note } from '@/components/ui/overlay';
import { CHUNK_SIZES, GAP_POLICIES, LANGUAGES, MEDIA_WINDOWS, MODELS, MODEL_SUGGESTIONS, RETENTIONS, SEAL_POLICIES, TIMEZONES, WEEK_STARTS } from '@/data/settings';
import { ChatImportPanel } from './ChatImport';

type Tab = 'general' | 'appearance' | 'digest' | 'import' | 'privacy' | 'connection' | 'export' | 'account';
const TABS: Array<{ id: Tab; label: string; icon: ReactNode }> = [
  { id: 'general', label: 'General', icon: <SlidersHorizontal size={15} /> },
  { id: 'appearance', label: 'Appearance', icon: <Palette size={15} /> },
  { id: 'digest', label: 'Digest policy', icon: <BookOpen size={15} /> },
  { id: 'import', label: 'Chat import', icon: <Upload size={15} /> },
  { id: 'privacy', label: 'Privacy & data', icon: <ShieldCheck size={15} /> },
  { id: 'connection', label: 'Connection', icon: <Plug size={15} /> },
  { id: 'export', label: 'Export & backup', icon: <Download size={15} /> },
  { id: 'account', label: 'Account', icon: <KeyRound size={15} /> },
];
const TITLES: Record<Tab, [string, string]> = {
  general: ['General preferences', 'The basics that shape your workspace.'],
  appearance: ['Appearance', 'Theme, accent, and ledger density saved on this device.'],
  digest: ['Digest policy', 'What gets summarized, when windows close, and how gaps are handled.'],
  import: ['Chat import', 'Load a phone text export plus its media — the path for a number that never touches GOWA.'],
  privacy: ['Privacy & data', 'What stays local, what is hashed, and what is never exported.'],
  connection: ['Connection', 'How this workspace talks to WhatsApp — read-only, always.'],
  export: ['Export & backup', 'Review message exports before sharing. Database backups contain unredacted data.'],
  account: ['Account & session', 'Admin password, backups, and signing out.'],
};

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
function monthLabel(period: string): string {
  const [y, m] = period.split('-');
  const name = MONTH_NAMES[Number(m) - 1] ?? m;
  return `${name} ${y}`;
}

export function Settings({ params }: { params: Record<string, string> }) {
  const store = useStore();
  const live = useLive();
  const { toast } = useUI();
  const [tab, setTab] = useState<Tab>(TABS.some((t) => t.id === params.tab) ? (params.tab as Tab) : 'general');
  const [testing, setTesting] = useState(false);
  const [currentPw, setCurrentPw] = useState('');
  const [newPw, setNewPw] = useState('');
  const [confirmPw, setConfirmPw] = useState('');
  const [pwBusy, setPwBusy] = useState(false);
  const [pwMsg, setPwMsg] = useState<string | null>(null);
  const [exportBusy, setExportBusy] = useState(false);
  const [exportChatId, setExportChatId] = useState('');
  const [exportMonth, setExportMonth] = useState('202611');
  const [exportFormat, setExportFormat] = useState<'json' | 'md'>('md');
  const [probeBusy, setProbeBusy] = useState(false);
  const [probe, setProbe] = useState<ApiDigestProbe['candidates'] | null>(null);

  // Months present in the live store (from /api/digests), newest first.
  const exportMonths = useMemo(() => {
    const seen = new Map<string, number>();
    for (const m of live.digestsApi?.months ?? []) {
      seen.set(m.period, (seen.get(m.period) ?? 0) + m.message_count);
    }
    return [...seen.entries()]
      .sort((a, b) => b[0].localeCompare(a[0]))
      .map(([period, count]) => ({ value: period.replace('-', ''), label: `${monthLabel(period)} (${count} messages)` }));
  }, [live.digestsApi]);
  const exportChatJid = live.chatJidById.get(exportChatId || 'm2mpd') ?? live.chatJidById.get(live.chats[0]?.id ?? '') ?? '';

  const runExport = async (kind: 'chat' | 'month' | 'backup') => {
    setExportBusy(true);
    try {
      const name =
        kind === 'chat'
          ? await api.exportChat(exportChatJid, exportFormat)
          : kind === 'month'
            ? await api.exportMonth(exportMonth, exportFormat)
            : await api.downloadBackup();
      toast('Export downloaded', name);
    } catch (err) {
      toast('Export failed', err instanceof Error ? err.message : 'Could not reach the server.');
    } finally {
      setExportBusy(false);
    }
  };

  useEffect(() => {
    if (TABS.some((t) => t.id === params.tab)) setTab(params.tab as Tab);
  }, [params.tab]);

  // ⌘S / Ctrl+S saves dirty settings.
  useEffect(() => {
    const onKey = async (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        if (store.dirty) {
          const ok = await store.save();
          toast(ok ? 'Settings saved' : 'Settings could not be saved', ok ? 'Stored in history.db — applies to future syncs and digest builds' : store.settingsError ?? 'Could not reach the server.');
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [store, toast]);

  const s = store.settings;
  const set = (patch: Partial<typeof s>) => store.updateSettings(patch);
  const gen = live.digestsApi?.generation ?? null;

  /** One tiny call per configured model. Refused server-side while
   *  generation is off, so this cannot spend on a half-set workspace. */
  const runProbe = async () => {
    setProbeBusy(true);
    try {
      // Save first: the probe reads the stored settings, not this form.
      const ok = store.dirty ? await store.save() : true;
      if (!ok) {
        toast('Settings not saved', store.settingsError ?? 'Could not save the model settings before testing.');
        return;
      }
      const res = await live.probeModels();
      setProbe(res.candidates);
      const okCount = res.candidates.filter((c) => c.ok).length;
      toast(
        `${okCount} of ${res.candidates.length} model(s) answered`,
        res.candidates.map((c) => `${c.model}: ${c.ok ? 'ok' : c.detail.slice(0, 80)}`).join(' · '),
      );
      await live.refresh();
    } catch (err) {
      toast('Model test failed', err instanceof Error ? err.message : 'Could not reach the server.');
    } finally {
      setProbeBusy(false);
    }
  };
  const chunkIdx = Math.max(0, CHUNK_SIZES.indexOf(`${s.chunkDays} days`));

  const switchTab = (next: Tab) => {
    setTab(next);
    navigate('settings', { tab: next });
  };

  const testHandshake = async () => {
    setTesting(true);
    try {
      await live.refresh();
      const g = live.health?.gowa;
      toast(
        g?.connected === true ? 'GOWA connected' : g?.connected === false ? 'GOWA reachable, session logged out' : 'GOWA unreachable',
        g?.connected === true
          ? 'The gateway is read-only; sync runs on demand'
          : 'Sync is paused until the session is reconnected by QR re-scan — stored history is untouched',
      );
    } catch {
      toast('Health check failed', 'Could not reach /api/health');
    } finally {
      setTesting(false);
    }
  };

  const changePw = async () => {
    setPwMsg(null);
    if (newPw.length < 8) {
      setPwMsg('New password must be at least 8 characters.');
      return;
    }
    if (newPw !== confirmPw) {
      setPwMsg('New passwords do not match.');
      return;
    }
    setPwBusy(true);
    const ok = await live.changePassword(currentPw, newPw);
    setPwBusy(false);
    if (ok) {
      setCurrentPw('');
      setNewPw('');
      setConfirmPw('');
      setPwMsg('Password changed. Other sessions were signed out.');
    } else {
      setPwMsg('Current password is wrong, or the change failed.');
    }
  };

  return (
    <div className="flex min-h-full flex-col">
      <PageHeader
        file="07 / Workspace control"
        title="Settings & policy"
        subtitle="Control how history is stored, what gets summarized, and how your workspace behaves."
        actions={
          <>
            <Button disabled={!store.dirty} onClick={store.discard}>
              Discard
            </Button>
            {store.dirty ? (
              <Button
                variant="primary"
                icon={<Save size={14} />}
                onClick={async () => {
                  const ok = await store.save();
                  toast(ok ? 'Settings saved' : 'Settings could not be saved', ok ? 'Stored in history.db — applies to future syncs and digest builds' : store.settingsError ?? 'Could not reach the server.');
                }}
              >
                Save changes
              </Button>
            ) : (
              <Button variant="primary" icon={<Check size={14} />} disabled className="opacity-75">
                All changes saved
              </Button>
            )}
          </>
        }
      />

      <div className="grid flex-1 grid-cols-12 items-start gap-5">
        <Card className="col-span-3 p-3">
          <CardLabel className="px-3 pb-2 pt-2">Preferences</CardLabel>
          <ul className="space-y-0.5">
            {TABS.map((t) => (
              <li key={t.id}>
                <button
                  type="button"
                  onClick={() => switchTab(t.id)}
                  className={cn(
                    'flex h-10 w-full items-center gap-3 rounded-xl px-3 text-left text-sm transition-colors',
                    tab === t.id ? 'bg-primary-soft font-medium text-primary-ink' : 'text-ink-2 hover:bg-card-2 hover:text-ink',
                  )}
                >
                  <span className={tab === t.id ? 'text-primary' : 'text-ink-3'}>{t.icon}</span>
                  <span className="flex-1">{t.label}</span>
                  {tab === t.id && <span className="text-primary">›</span>}
                </button>
              </li>
            ))}
          </ul>
          <div className="mx-3 mt-3 border-t border-line pt-3">
            <div className="flex items-center gap-2 text-xs font-medium text-ink">
              <span className="dot-pulse h-1.5 w-1.5 rounded-full bg-ok" /> Workspace healthy
            </div>
            <div className="mt-1 text-[11px] leading-relaxed text-ink-3">Settings apply to future syncs and digest builds.</div>
          </div>
        </Card>

        <Card className="ledger-pad col-span-9 px-7 py-6">
          <div className="pb-4">
            <h2 className="text-lg font-semibold text-ink">{TITLES[tab][0]}</h2>
            <p className="text-[13px] text-ink-3">{TITLES[tab][1]}</p>
          </div>

          {tab === 'general' && (
            <div className="divide-y divide-line">
              <SettingRow label="Workspace name" description="A private label for this archive. It is not shared with WhatsApp.">
                <Input value={s.workspaceName} onChange={(e) => set({ workspaceName: e.target.value })} className="w-[220px]" />
              </SettingRow>
              <SettingRow label="Timezone" description="Monthly windows and filing times use this timezone.">
                <Select value={s.timezone} onChange={(v) => set({ timezone: v })} options={TIMEZONES.map((t) => ({ value: t, label: t }))} className="w-[180px]" />
              </SettingRow>
              <SettingRow label="Week starts on" description="Used in coverage calendars and activity views.">
                <Select value={s.weekStartsOn} onChange={(v) => set({ weekStartsOn: v })} options={WEEK_STARTS.map((t) => ({ value: t, label: t }))} className="w-[180px]" />
              </SettingRow>
              <SettingRow label="Daily digest time" description="Not yet connected — no scheduler runs in this prototype, so this time changes nothing on a server.">
                <Input type="time" value={s.dailyDigestTime} onChange={(e) => set({ dailyDigestTime: e.target.value })} className="w-[160px]" />
              </SettingRow>
              <SettingRow label="Interface language" description="The language used for labels and generated summaries.">
                <Select value={s.interfaceLanguage} onChange={(v) => set({ interfaceLanguage: v })} options={LANGUAGES.map((t) => ({ value: t, label: t }))} className="w-[180px]" />
              </SettingRow>
              <SettingRow label="Activity notifications" description="Get notified when a digest is sealed or a job needs attention.">
                <Switch checked={s.activityNotifications} onChange={(v) => set({ activityNotifications: v })} />
              </SettingRow>
            </div>
          )}

          {tab === 'appearance' && (
            <div className="divide-y divide-line">
              <div className="grid grid-cols-12 items-start gap-6 py-4">
                <div className="col-span-6">
                  <ThemePanel className="w-full" />
                </div>
                <div className="col-span-6 rounded-2xl border border-primary/20 bg-gradient-to-br from-hero-a to-hero-b p-4">
                  <div className="mono-label text-primary-ink">Live surface preview</div>
                  <div className="mt-2 font-serif text-xl font-semibold text-ink">
                    November <em className="font-normal text-primary-ink">2026</em>
                  </div>
                  <div className="mt-3 flex items-center gap-2.5 rounded-xl border border-line bg-card p-3 shadow-xs">
                    {live.participants[0] && <ParticipantAvatar id={live.participants[0].id} size={28} />}
                    <div className="min-w-0 flex-1 text-xs">
                      <div className="font-semibold text-ink">Preview message</div>
                      <div className="truncate text-ink-2">Your messages appear here.</div>
                    </div>
                    <Badge tone="soft">4 Nov</Badge>
                  </div>
                </div>
              </div>
              <SettingRow label="Ledger density" description="Adjust card padding and chat stream spacing across the workspace.">
                <Segmented
                  size="sm"
                  value={s.density}
                  onChange={(v) => set({ density: v })}
                  items={[
                    { value: 'comfortable', label: 'Comfortable' },
                    { value: 'compact', label: 'Compact' },
                  ]}
                />
              </SettingRow>
              <SettingRow label="Reduce motion" description="Turns off transitions and pulses across the workspace.">
                <Switch checked={s.reduceMotion} onChange={(v) => set({ reduceMotion: v })} />
              </SettingRow>
              <div className="py-4">
                <Note>
                  Theme and accent apply instantly and are stored on this device (<span className="code">localStorage</span>) as a per-device display preference. Density and motion preferences are saved to the server with the rest of your settings.
                </Note>
              </div>
            </div>
          )}

          {tab === 'digest' && (
            <div className="divide-y divide-line">
              {store.settingsRejected.length > 0 && (
                <div className="py-4">
                  <Note tone="warn">
                    <span className="font-medium">Not saved:</span>{' '}
                    {store.settingsRejected.map((line, i) => (
                      <span key={line}>
                        {i > 0 && '; '}
                        {line}
                      </span>
                    ))}
                    . The field kept its previous value.
                  </Note>
                </div>
              )}
              <div className="py-4">
                <Note tone={gen?.configured ? 'ok' : 'info'}>
                  {gen
                    ? gen.configured
                      ? `Generation is ready: ${gen.primary}${gen.submodel ? ` (subagent ${gen.submodel})` : ''}${gen.fallbacks.length ? `, fallback ${gen.fallbacks.join(', ')}` : ''} via ${gen.base_url}, provider ${gen.provider}. ` +
                        (Object.values(gen.sources).includes('env')
                          ? 'These fields win over the server environment — a DIGEST_* env var applies only while the matching field here is empty.'
                          : 'Applied on the next run — no redeploy.')
                      : `Generation is not ready: ${gen.problem}`
                    : 'Generation settings have not loaded yet.'}
                  {gen && !gen.api_key_present && ' The API key is a server environment variable (DIGEST_API_KEY); it is never stored in this database or sent to the browser.'}
                </Note>
              </div>
              <SettingRow label="Generation enabled" description="Off by default. Nothing runs and no message text leaves this server until this is on.">
                <Switch checked={s.digestGenerationEnabled} onChange={(v) => set({ digestGenerationEnabled: v })} />
              </SettingRow>
              <SettingRow label="API base URL" description="OpenAI-compatible endpoint, restricted to allowlisted https hosts (loopback http allowed for local stubs). The API key comes from the server environment.">
                <Input value={s.digestApiBaseUrl} onChange={(e) => set({ digestApiBaseUrl: e.target.value })} className="w-[320px]" placeholder="https://…/v1" />
              </SettingRow>
              <SettingRow label="Orchestrator model" description={`Writes the final digest. Provider prefix comes from the model id (e.g. glm/glm-5.4).${gen ? ` Source: ${gen.sources.orchestrator}.` : ''}`}>
                <Input list="digest-models" value={s.digestPrimaryModel} onChange={(e) => set({ digestPrimaryModel: e.target.value })} className="w-[260px]" placeholder="glm/glm-5.4" />
              </SettingRow>
              <SettingRow label="Subagent model" description={`Writes the per-chunk summaries when a month is too large for one call.${gen ? ` Source: ${gen.sources.subagent}.` : ''}`}>
                <Input list="digest-models" value={s.digestSubmodelModel} onChange={(e) => set({ digestSubmodelModel: e.target.value })} className="w-[260px]" placeholder="ccs/gpt-6-luna" />
              </SettingRow>
              <SettingRow label="Fallback models" description={`Comma-separated, tried in order when the orchestrator is rate-limited or fails.${gen ? ` Source: ${gen.sources.fallbacks}.` : ''}`}>
                <Input list="digest-models" value={s.digestFallbackModels} onChange={(e) => set({ digestFallbackModels: e.target.value })} className="w-[260px]" placeholder="ccs/gpt-6-luna" />
              </SettingRow>
              <datalist id="digest-models">
                {MODEL_SUGGESTIONS.map((m) => <option key={m} value={m} />)}
              </datalist>
              <div className="flex flex-wrap items-center justify-between gap-3 py-4">
                <div className="min-w-0 text-[13px] leading-relaxed text-ink-3">
                  {gen?.last_run
                    ? `Last run: ${gen.last_run.status} · ${gen.last_run.period ?? '—'} · ${gen.last_run.model ?? 'no model recorded'}${gen.last_run.error ? ` · ${gen.last_run.error}` : ''}`
                    : 'No digest run has happened yet.'}
                </div>
                <Button
                  icon={probeBusy ? <RefreshCw size={13} className="spin" /> : <Plug size={13} />}
                  disabled={probeBusy || !gen?.configured}
                  title={gen?.configured ? 'One tiny call per configured model — costs a few tokens, stores nothing' : gen?.problem ?? 'Not configured'}
                  onClick={() => void runProbe()}
                >
                  {probeBusy ? 'Testing…' : 'Test models'}
                </Button>
              </div>
              {probe && (
                <div className="space-y-1.5 pb-4">
                  {probe.map((c) => (
                    <div key={`${c.role}-${c.model}`} className="flex flex-wrap items-center gap-2 rounded-lg border border-line bg-card-2/70 px-3 py-2 text-xs">
                      <Badge tone={c.ok ? 'ok' : 'bad'}>{c.ok ? 'answered' : 'failed'}</Badge>
                      <span className="code font-medium text-ink">{c.model}</span>
                      <span className="text-ink-3">{c.role} · {c.provider} · {c.latencyMs} ms{c.promptTokens !== null ? ` · ${c.promptTokens}+${c.completionTokens ?? 0} tokens` : ''}</span>
                      <span className="min-w-0 flex-1 truncate text-ink-2" title={c.detail}>{c.detail}</span>
                    </div>
                  ))}
                </div>
              )}
              <SettingRow label="Chunk size" description="Day-window chunks per build. Hash-matched chunks are reused on rebuild.">
                <Select value={CHUNK_SIZES[chunkIdx]} onChange={(v) => set({ chunkDays: Number(v.split(' ')[0]) })} options={CHUNK_SIZES.map((t) => ({ value: t, label: t }))} className="w-[180px]" />
              </SettingRow>
              <SettingRow label="Sealing policy" description="Sealed windows are immutable; a correction creates a new window version.">
                <Select value={s.sealPolicy} onChange={(v) => set({ sealPolicy: v })} options={SEAL_POLICIES} className="w-[260px]" />
              </SettingRow>
              <SettingRow label="Citations required" description="Every claim in a digest must resolve to a stored message exhibit.">
                <Switch checked={s.citationsRequired} onChange={(v) => set({ citationsRequired: v })} />
              </SettingRow>
              <SettingRow label="Coverage gaps" description="What happens when no messages were stored for a range of days.">
                <Select value={s.gapPolicy} onChange={(v) => set({ gapPolicy: v })} options={GAP_POLICIES} className="w-[260px]" />
              </SettingRow>
              <SettingRow label="Policy version label" description="A label for this policy set. The model that actually wrote a digest is recorded per digest in model_provenance.">
                <Select value={s.modelVersion} onChange={(v) => set({ modelVersion: v })} options={MODELS.map((m) => ({ value: m, label: `Policy ${m}` }))} className="w-[160px]" />
              </SettingRow>
            </div>
          )}

          {tab === 'import' && <ChatImportPanel />}

          {tab === 'privacy' && (
            <div className="divide-y divide-line">
              <SettingRow label="Hash identifiers" description="Phone numbers and JIDs are stored as hashes. Always on.">
                <Badge tone="soft">
                  <Lock size={10} /> enforced
                </Badge>
              </SettingRow>
              <SettingRow label="Store media bodies" description="Fetch media files into the local store and serve them behind login. Turning it off stops new downloads; files already stored stay on disk.">
                <Switch checked={s.storeMediaBodies} onChange={(v) => set({ storeMediaBodies: v })} />
              </SettingRow>
              <SettingRow label="Media fetch window" description={`Not enforced in v1 — files are fetched by each sync and on demand. ${live.media ? `${live.media.counts.downloaded} stored · ${live.media.to_fetch} to fetch · ${live.media.counts.expired} expired at source` : 'No files stored yet.'}`}>
                <Select value={s.mediaFetchWindow} onChange={(v) => set({ mediaFetchWindow: v })} options={MEDIA_WINDOWS} className="w-[180px]" />
              </SettingRow>
              <SettingRow label="Exports include message bodies" description="Markdown exports cite exhibits by id and hash. Off keeps bodies out of exported files.">
                <Switch checked={s.exportIncludesBodies} onChange={(v) => set({ exportIncludesBodies: v })} />
              </SettingRow>
              <SettingRow label="Retention" description="Raw history is append-mostly and never rewritten.">
                <Select value={s.retention} onChange={(v) => set({ retention: v })} options={RETENTIONS} className="w-[260px]" />
              </SettingRow>
              <div className="py-4">
                <Note>
                  Policy exclusions live in{' '}
                  <button type="button" onClick={() => navigate('data', { table: 'policy_exclusions' })} className="code inline-flex items-center gap-0.5 font-medium text-primary-ink hover:underline">
                    policy_exclusions <ArrowUpRight size={11} />
                  </button>{' '}
                  in history.db on the server. Nothing in this workspace sends, pairs, or changes a group.
                </Note>
              </div>
            </div>
          )}

          {tab === 'connection' && (
            <div className="divide-y divide-line">
              <div className="py-4">
                <Note>
                  Live status from GET /api/health. The gateway is read-only; sync runs on demand from the Sync &amp; jobs screen. There is no scheduler configured.
                </Note>
              </div>
              <div className="py-4">
                <div className="flex items-center justify-between rounded-xl border border-line bg-card-2 px-4 py-3">
                  <div className="flex items-center gap-3">
                    <span className="flex h-9 w-9 items-center justify-center rounded-lg bg-primary-soft text-primary-ink">
                      <Plug size={16} />
                    </span>
                    <div>
                      <div className="text-sm font-medium text-ink">GOWA gateway</div>
                      <div className="text-xs text-ink-3">
                        {live.health?.gowa
                          ? live.health.gowa.connected === true
                            ? 'connected'
                            : live.health.gowa.connected === false
                              ? 'reachable, session logged out'
                              : 'unreachable'
                          : 'Status unknown'}
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <Button size="sm" icon={<RefreshCw size={12} className={testing ? 'spin' : undefined} />} disabled={testing} onClick={testHandshake}>
                      Verify read-only
                    </Button>
                    <Badge tone={live.health?.gowa.connected === true ? 'ok' : live.health?.gowa.connected === false ? 'warn' : 'muted'}>
                      {live.health?.gowa.connected === true ? 'connected' : live.health?.gowa.connected === false ? 'logged out' : 'not connected'}
                    </Badge>
                  </div>
                </div>
              </div>
              <SettingRow label="Rate window" description="Calls allowed per window before jobs pause at a checkpoint.">
                <Select value={String(s.gowaRateCalls)} onChange={(v) => set({ gowaRateCalls: Number(v) })} options={[3, 5, 10].map((n) => ({ value: String(n), label: `${n} calls` }))} className="w-[140px]" />
              </SettingRow>
              <SettingRow label="Pause on rate limit" description="Pause running jobs instead of failing them when the window is exhausted.">
                <Switch checked={s.pauseOnRateLimit} onChange={(v) => set({ pauseOnRateLimit: v })} />
              </SettingRow>
              <div className="py-4">
                <CardLabel className="mb-2">Allowed calls (6)</CardLabel>
                <ul className="grid grid-cols-3 gap-2">
                  {['Status', 'Chat list', 'Messages', 'Group info', 'Participants', 'Media download'].map((c) => (
                    <li key={c} className="flex items-center gap-1.5 rounded-lg border border-line px-2.5 py-2 text-xs text-ink-2">
                      <Check size={12} className="text-primary" /> {c}
                    </li>
                  ))}
                </ul>
                <CardLabel className="mt-4 mb-2">Blocked by policy (never exposed)</CardLabel>
                <ul className="grid grid-cols-3 gap-2">
                  {['Sending', 'Pairing', 'Group changes'].map((c) => (
                    <li key={c} className="flex items-center gap-1.5 rounded-lg border border-dashed border-line-strong px-2.5 py-2 text-xs text-ink-3 line-through">
                      <Lock size={12} /> {c}
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          )}

          {tab === 'export' && (
            <div className="divide-y divide-line">
              <div className="py-4">
                <Note>
                  Chat and month exports mask some passcodes and tokens as <span className="code">[REDACTED]</span>.
                  Masking is not exhaustive, and JID hashes are pseudonyms, not anonymization. Review exports before
                  sharing. Database backups are full, unredacted copies containing messages and authentication data.
                </Note>
              </div>
              <SettingRow label="Format" description="JSON for machines, Markdown for reading. Both carry the same masked messages.">
                <Segmented
                  size="sm"
                  value={exportFormat}
                  onChange={(v) => setExportFormat(v as 'json' | 'md')}
                  items={[
                    { value: 'json', label: 'JSON' },
                    { value: 'md', label: 'Markdown' },
                  ]}
                />
              </SettingRow>
              <SettingRow label="Export one chat" description="All stored messages in that chat, oldest first.">
                <div className="flex items-center gap-2">
                  <Select
                    value={exportChatId || 'm2mpd'}
                    onChange={(v) => setExportChatId(v)}
                    options={live.chats.map((c) => ({ value: c.id, label: `${c.name} (${c.messageCount} messages)` }))}
                    className="w-[240px]"
                  />
                  <Button size="sm" variant="primary" icon={<Download size={13} />} disabled={exportBusy || !exportChatJid} onClick={() => runExport('chat')}>
                    Download
                  </Button>
                </div>
              </SettingRow>
              <SettingRow label="Export one month" description="All stored messages in that Jakarta calendar month, across every chat.">
                <div className="flex items-center gap-2">
                  <Select
                    value={exportMonth}
                    onChange={(v) => setExportMonth(v)}
                    options={exportMonths.length ? exportMonths : [{ value: '202611', label: 'November 2026' }]}
                    className="w-[240px]"
                  />
                  <Button size="sm" variant="primary" icon={<Download size={13} />} disabled={exportBusy} onClick={() => runExport('month')}>
                    Download
                  </Button>
                </div>
              </SettingRow>
              <SettingRow label="Download database backup" description="A fresh, consistent copy of history.db (VACUUM INTO — never the live file). Database only; media files are not inside the .db.">
                <Button size="sm" icon={<Download size={13} />} disabled={exportBusy} onClick={() => runExport('backup')}>
                  Download backup
                </Button>
              </SettingRow>
              <div className="py-4">
                <Note>
                  A dated backup is also taken automatically when the server starts, if none exists for today yet. A
                  daily scheduled backup still needs approval — see the runbook.
                </Note>
              </div>
            </div>
          )}

          {tab === 'account' && (
            <div className="divide-y divide-line">
              <SettingRow label="Change admin password" description="Current password required. Changing it signs out every other session.">
                <div className="flex flex-col gap-2">
                  <Input type="password" value={currentPw} onChange={(e) => setCurrentPw(e.target.value)} placeholder="Current password" className="w-[240px]" />
                  <Input type="password" value={newPw} onChange={(e) => setNewPw(e.target.value)} placeholder="New password (min 8 characters)" className="w-[240px]" />
                  <Input type="password" value={confirmPw} onChange={(e) => setConfirmPw(e.target.value)} placeholder="Confirm new password" className="w-[240px]" />
                  {pwMsg && <div className="text-xs text-ink-2">{pwMsg}</div>}
                  <div>
                    <Button size="sm" variant="primary" icon={<KeyRound size={13} />} disabled={pwBusy} onClick={changePw}>
                      {pwBusy ? 'Changing…' : 'Change password'}
                    </Button>
                  </div>
                </div>
              </SettingRow>
              <SettingRow label="Database backup" description="Takes a dated copy of the server database (database only — media files are not inside the .db).">
                <div className="flex items-center gap-2">
                  <Button
                    size="sm"
                    icon={<RefreshCw size={13} />}
                    onClick={async () => {
                      const res = await live.runBackup();
                      toast(res.ok ? 'Backup created' : 'Backup failed', res.message);
                    }}
                  >
                    Run backup now
                  </Button>
                  <Button
                    size="sm"
                    icon={<Download size={13} />}
                    disabled={exportBusy}
                    onClick={() => runExport('backup')}
                  >
                    Download backup
                  </Button>
                </div>
              </SettingRow>
              <SettingRow label="Sign out" description="Clears the session on the server. You will need the admin password to sign in again.">
                <Button
                  size="sm"
                  variant="danger"
                  icon={<LogOut size={13} />}
                  onClick={async () => {
                    await live.logout();
                  }}
                >
                  Sign out
                </Button>
              </SettingRow>
              <div className="py-4">
                <Note>
                  Session: server-side, 7 days, HttpOnly cookie. The admin password is stored only as a hash on the server — it is never shown here and cannot be recovered, only changed while signed in.
                </Note>
              </div>
            </div>
          )}

          <div className="mt-6 border-t border-line pt-4 text-[11px] text-ink-3">Live server · read-only ledger · schema v{live.schemaApi?.schema_version ?? '—'} · {live.total.all} stored messages</div>
        </Card>
      </div>

      {store.dirty && (
        <div className="anim-up fixed bottom-6 left-[264px] right-6 z-40 flex items-center justify-between gap-4 rounded-2xl border border-line bg-card px-5 py-3 shadow-pop">
          <div className="text-sm">
            <span className="font-medium text-ink">Unsaved changes</span>
            <span className="text-ink-3"> · apply to future syncs and digest builds once saved (⌘S)</span>
          </div>
          <div className="flex shrink-0 gap-2">
            <Button variant="ghost" onClick={store.discard}>
              Discard
            </Button>
            <Button
              variant="primary"
              icon={<Save size={14} />}
              onClick={async () => {
                const ok = await store.save();
                toast(ok ? 'Settings saved' : 'Settings could not be saved', ok ? 'Stored in history.db — applies to future syncs and digest builds' : store.settingsError ?? 'Could not reach the server.');
              }}
            >
              Save changes
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
