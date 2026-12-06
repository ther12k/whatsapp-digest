// Chat-import panel (Settings → Chat import).
//
// This is the MAIN-number-safe path: the phone's "Export chat → Without
// media" .txt plus the media files downloaded separately, uploaded here.
// The panel never shows message bodies — only the countable report
// (imported / duplicates / parked lines / notification line numbers /
// matched and unmatched media) so an operator can see exactly what a run
// did before trusting it, and check the refused and skipped lines in the
// export itself.
//
// A re-import of the same export is expected and harmless: duplicates are
// reported, not stored. An import is its own chat: it never merges with a
// chat the GOWA sync collects, even under the same name.
import { useEffect, useMemo, useState } from 'react';
import { api, type ApiImportReport, type ApiImportRun } from '@/lib/api';
import { Badge, Button, Input, Select, SettingRow } from '@/components/ui/primitives';
import { Note } from '@/components/ui/overlay';
import { fmtMonthKey } from '@/lib/utils';

type DateOrder = 'auto' | 'dmy' | 'mdy';

export function ChatImportPanel() {
  const [chatName, setChatName] = useState('');
  const [dateOrder, setDateOrder] = useState<DateOrder>('auto');
  const [selfName, setSelfName] = useState('');
  const [textFile, setTextFile] = useState<File | null>(null);
  const [mediaFiles, setMediaFiles] = useState<File[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [report, setReport] = useState<ApiImportReport | null>(null);
  const [runs, setRuns] = useState<ApiImportRun[]>([]);

  const loadRuns = useMemo(
    () => async () => {
      try {
        const res = await api.importRuns();
        setRuns(res.runs);
      } catch {
        // The report list is informational; a failed load must not break the
        // form. The upload itself reports its own errors.
      }
    },
    [],
  );

  useEffect(() => {
    void loadRuns();
  }, [loadRuns]);

  const canSubmit = chatName.trim() !== '' && textFile !== null && !busy;

  async function submit() {
    if (!canSubmit || !textFile) return;
    setBusy(true);
    setError(null);
    setReport(null);
    try {
      const form = new FormData();
      form.set('chat_name', chatName.trim());
      form.set('date_order', dateOrder);
      if (selfName.trim() !== '') form.set('self_name', selfName.trim());
      form.set('file', textFile);
      for (const f of mediaFiles) form.append('media', f);
      const result = await api.importChat(form);
      setReport(result);
      void loadRuns();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The import failed.');
    } finally {
      setBusy(false);
    }
  }

  const covered = report ? report.months.map((m) => fmtMonthKey(m.month)).join(', ') : '';

  return (
    <div className="divide-y divide-line">
      <div className="py-4">
        <Note>
          Export the chat from the phone with <span className="code">Export chat → Without media</span>, then
          download the photos/docs separately and attach them here. Nothing is sent to WhatsApp: this path never
          pairs, never sends, and the number stays off the gateway. Every month the export covers is imported into
          one chat. A re-import of the same export stores nothing new — duplicates are counted, not added.
        </Note>
      </div>

      <SettingRow
        label="Chat name"
        description="The import is filed under this name, as its own chat: use the same name for every export of one chat, and a different name for each chat. A bare phone number is hashed like every other export."
      >
        <Input value={chatName} onChange={(e) => setChatName(e.target.value)} className="w-[260px]" placeholder="e.g. M2MPD Team" />
      </SettingRow>

      <SettingRow
        label="Date order"
        description="How to read a date like 3/4/24. Auto uses the dates in the file that can only be read one way; a phone set to US order writes month first."
      >
        <Select<DateOrder>
          value={dateOrder}
          onChange={setDateOrder}
          className="w-[220px]"
          options={[
            { value: 'auto', label: 'Auto-detect' },
            { value: 'dmy', label: 'Day first (3/4/24 = 4 March)' },
            { value: 'mdy', label: 'Month first (3/4/24 = 3 April)' },
          ]}
        />
      </SettingRow>

      <SettingRow label="Your name in the export" description={'Optional. Fills the "You:" lines so they read as a person, not "Unknown".'}>
        <Input value={selfName} onChange={(e) => setSelfName(e.target.value)} className="w-[220px]" placeholder="optional" />
      </SettingRow>

      <SettingRow label="Export file (.txt)" description="The text file the phone produced.">
        <input
          type="file"
          accept=".txt,text/plain"
          onChange={(e) => setTextFile(e.target.files?.[0] ?? null)}
          className="text-[13px] text-ink-2"
        />
      </SettingRow>

      <SettingRow
        label="Media files"
        description="Photos, video, audio, documents. Matched by name, then by order among files of the same kind. One upload is limited to about 128 MB: import the rest in a second upload of the same export, which only adds what is missing."
      >
        <input
          type="file"
          multiple
          onChange={(e) => setMediaFiles(Array.from(e.target.files ?? []))}
          className="text-[13px] text-ink-2"
        />
      </SettingRow>

      <div className="flex flex-wrap items-center justify-between gap-3 py-4">
        <div className="text-[13px] text-ink-3">
          {textFile ? `${textFile.name} · ${mediaFiles.length} media file(s)` : 'Choose a .txt export to begin.'}
        </div>
        <Button variant="primary" disabled={!canSubmit} onClick={() => void submit()}>
          {busy ? 'Importing…' : 'Import chat'}
        </Button>
      </div>

      {error && (
        <div className="py-4">
          <Note tone="warn">{error}</Note>
        </div>
      )}

      {report && (
        <div className="space-y-3 py-4">
          <Note tone={report.imported > 0 ? 'ok' : 'info'}>
            Imported {report.imported} of {report.parsed} parsed messages into {report.chat_name}
            {covered ? ` (${covered})` : ''}.
            {' '}
            {report.duplicates > 0
              ? `${report.duplicates} already present from an earlier import — not added again.`
              : 'No duplicates found.'}
          </Note>
          <div className="flex flex-wrap gap-2">
            <Badge tone="outline">{report.parsed} parsed</Badge>
            <Badge tone="outline">{report.imported} imported</Badge>
            <Badge tone="outline">{report.duplicates} duplicates</Badge>
            <Badge tone="outline">{report.system_lines} system lines</Badge>
            <Badge tone={report.parked.length > 0 ? 'warn' : 'outline'}>{report.parked.length} parked</Badge>
            <Badge tone="outline">{report.media.matched} media matched · {report.media.stored} stored</Badge>
            <Badge tone="outline">{report.media.unmatched.length} media unmatched</Badge>
          </div>
          {report.notes.length > 0 && (
            <Note tone={report.notes.some((n) => n.includes('synced from GOWA')) ? 'warn' : 'info'}>
              Parse notes: {report.notes.join('; ')}.
            </Note>
          )}
          {report.parked.length > 0 && (
            <div className="rounded-xl border border-line bg-card-2 p-3 text-[12px] leading-relaxed text-ink-2">
              <div className="mb-1 font-medium text-ink">Parked lines (never stored as messages)</div>
              <div className="mb-1">Open the export at these lines to see what was refused:</div>
              {report.parked.slice(0, 10).map((p, i) => (
                <div key={`${p.line}-${i}`}>
                  line {p.line}: {p.reason}
                </div>
              ))}
              {report.parked.length > 10 && <div>…and {report.parked.length - 10} more.</div>}
            </div>
          )}
          {report.system.length > 0 && (
            <div className="rounded-xl border border-line bg-card-2 p-3 text-[12px] leading-relaxed text-ink-2">
              <div className="mb-1 font-medium text-ink">Notification lines (counted, never stored as messages)</div>
              <div className="mb-1">Open the export at these lines to check what the phone wrote there:</div>
              <div>
                lines {report.system.slice(0, 50).map((s) => s.line).join(', ')}
                {report.system.length > 50 ? ` …and ${report.system.length - 50} more.` : ''}
              </div>
            </div>
          )}
          {report.media.unmatched.length > 0 && (
            <div className="rounded-xl border border-line bg-card-2 p-3 text-[12px] leading-relaxed text-ink-2">
              <div className="mb-1 font-medium text-ink">Unmatched media files (not attached to any message)</div>
              {report.media.unmatched.slice(0, 10).map((u, i) => (
                <div key={`${u.filename}-${i}`}>{u.filename} · {u.bytes} bytes</div>
              ))}
              {report.media.unmatched.length > 10 && <div>…and {report.media.unmatched.length - 10} more.</div>}
            </div>
          )}
        </div>
      )}

      {runs.length > 0 && (
        <div className="py-4">
          <div className="mb-2 text-[13px] font-medium text-ink">Recent imports</div>
          <div className="space-y-1.5 text-[12px] text-ink-2">
            {runs.slice(0, 8).map((r) => (
              <div key={r.id} className="flex flex-wrap items-center gap-2">
                <span className="text-ink">{r.chat_name ?? '—'}</span>
                <Badge tone="outline">{r.period || 'no rows'}</Badge>
                <Badge tone={r.status === 'done' ? 'ok' : 'muted'}>{r.status}</Badge>
                <span>{r.imported} imported · {r.duplicates} duplicates · {r.parked_lines} parked · {r.media_matched} media</span>
                <span className="text-ink-3">{String(r.created_at).slice(0, 16).replace('T', ' ')}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
