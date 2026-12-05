// Media file access in the reader: open the stored file, or download it.
//
// The bytes live behind the session (GET /api/media/:id/file), so a plain
// <img src> cannot load them — every fetch here goes through api.ts with
// credentials and becomes an object URL. A row whose file is not stored
// says so honestly instead of showing a broken image:
//   'downloaded' → Open / Download
//   'expired'    → "Source expired" (WhatsApp no longer re-uploads it)
//   'failed'     → "Download failed" + retry
//   null/pending → "Not yet downloaded" + fetch button
import { useEffect, useState } from 'react';
import { Download, ExternalLink, FileText, Film, Image as ImageIcon, Loader2, RefreshCw, TriangleAlert } from 'lucide-react';
import { api, ApiError, objectUrlFor } from '@/lib/api';
import { Dialog } from '@/components/ui/overlay';
import { Button } from '@/components/ui/primitives';
import { fmtBytes, type Message } from '@/data';
import { cn } from '@/utils/cn';

export function mediaStateLabel(m: Message): string {
  if (m.mediaFetchState === 'downloaded') return 'File stored in the app';
  if (m.mediaFetchState === 'expired') return 'File expired at the source — not recoverable';
  if (m.mediaFetchState === 'failed') return 'Download failed — retry available';
  return 'File not downloaded yet';
}

export function canOpenMedia(m: Message): boolean {
  return m.mediaType !== '' && m.mediaFetchState === 'downloaded';
}

/** Open the stored file inline (image/video preview, PDF in a new tab). */
export async function openMediaFile(m: Message): Promise<void> {
  if (!canOpenMedia(m)) throw new ApiError(404, 'No stored file for this media item.');
  const { url } = await objectUrlFor(`/api/media/${encodeURIComponent(m.gid)}/file`);
  window.open(url, '_blank', 'noopener,noreferrer');
}

export async function downloadMediaFile(m: Message): Promise<string> {
  if (!canOpenMedia(m)) throw new ApiError(404, 'No stored file for this media item.');
  return api.downloadMedia(m.gid, m.filename || `${m.gid}`);
}

/** One media row in the chat reader: icon, name, size, state, actions. */
export function MediaFileCard({ m, compact = false }: { m: Message; compact?: boolean }) {
  const [busy, setBusy] = useState<'open' | 'download' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const open = canOpenMedia(m);
  const Icon = m.mediaType === 'image' ? ImageIcon : m.mediaType === 'video' ? Film : FileText;

  const run = async (kind: 'open' | 'download') => {
    setBusy(kind);
    setError(null);
    try {
      if (kind === 'open') await openMediaFile(m);
      else await downloadMediaFile(m);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'File unavailable.');
    } finally {
      setBusy(null);
    }
  };

  return (
    <div
      className={cn(
        'mt-1.5 flex items-start gap-2.5 rounded-xl border border-line bg-card-2/80 px-3 py-2.5',
        compact && 'mt-0',
      )}
    >
      <span className="mt-0.5 text-primary">
        <Icon size={16} />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block break-all text-[13px] font-medium leading-snug text-ink">{m.filename || 'Unnamed media'}</span>
        <span className="mt-0.5 block text-[11px] leading-relaxed text-ink-3">
          {mediaStateLabel(m)} · {fmtBytes(m.fileLength)}
        </span>
        {error && (
          <span className="mt-1 flex items-center gap-1 text-[11px] text-bad">
            <TriangleAlert size={11} /> {error}
          </span>
        )}
        {(open || m.mediaFetchState === 'failed') && (
          <span className="mt-1.5 flex flex-wrap items-center gap-1.5">
            {open && (
              <button
                type="button"
                onClick={() => void run('open')}
                disabled={busy !== null}
                className="inline-flex items-center gap-1 rounded-md border border-line bg-card px-2 py-1 text-[11px] font-medium text-ink-2 transition-colors hover:border-primary/40 hover:text-primary-ink disabled:opacity-60"
              >
                {busy === 'open' ? <Loader2 size={11} className="spin" /> : <ExternalLink size={11} />} Open
              </button>
            )}
            {open && (
              <button
                type="button"
                onClick={() => void run('download')}
                disabled={busy !== null}
                className="inline-flex items-center gap-1 rounded-md border border-line bg-card px-2 py-1 text-[11px] font-medium text-ink-2 transition-colors hover:border-primary/40 hover:text-primary-ink disabled:opacity-60"
              >
                {busy === 'download' ? <Loader2 size={11} className="spin" /> : <Download size={11} />} Download
              </button>
            )}
            {m.mediaFetchState === 'failed' && <RetryFetch messageId={m.gid} />}
          </span>
        )}
      </span>
    </div>
  );
}

/** Ask the server to retry downloading one media file. */
function RetryFetch({ messageId }: { messageId: string }) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  return (
    <span className="inline-flex items-center gap-1.5">
      <button
        type="button"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          setMsg(null);
          try {
            const r = await api.mediaFetch();
            setMsg(r.downloaded > 0 ? 'Stored.' : 'Still unavailable at the source.');
            if (r.downloaded > 0) window.setTimeout(() => window.location.reload(), 600);
          } catch (err) {
            setMsg(err instanceof Error ? err.message : 'Retry failed.');
          } finally {
            setBusy(false);
          }
        }}
        className="inline-flex items-center gap-1 rounded-md border border-line bg-card px-2 py-1 text-[11px] font-medium text-ink-2 transition-colors hover:border-primary/40 hover:text-primary-ink disabled:opacity-60"
      >
        {busy ? <Loader2 size={11} className="spin" /> : <RefreshCw size={11} />} Retry
      </button>
      {msg && <span className="text-[10px] text-ink-3">{msg}</span>}
      <span className="sr-only">{messageId}</span>
    </span>
  );
}

/** Lightbox for one media item: the real file, or the honest reason it
 *  cannot be shown. Images and videos render inline; documents get the
 *  file card with Open/Download. */
export function MediaLightbox({ m, onClose }: { m: Message; onClose: () => void }) {
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const state = m.mediaFetchState;

  useEffect(() => {
    if (state !== 'downloaded') {
      setLoading(false);
      return;
    }
    let revoke: (() => void) | null = null;
    let cancelled = false;
    objectUrlFor(`/api/media/${encodeURIComponent(m.gid)}/file`)
      .then((r) => {
        if (cancelled) {
          r.revoke();
          return;
        }
        revoke = r.revoke;
        setUrl(r.url);
        setLoading(false);
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'File unavailable.');
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
      revoke?.();
    };
  }, [m.gid, state]);

  return (
    <Dialog open onClose={onClose} title={m.filename || 'Media file'} subtitle={`${mediaStateLabel(m)} · ${fmtBytes(m.fileLength)}`} width={720}>
      <div className="space-y-3">
        {loading && (
          <div className="flex items-center gap-2 text-sm text-ink-2">
            <Loader2 size={14} className="spin" /> Loading file…
          </div>
        )}
        {error && (
          <div className="rounded-xl border border-bad/30 bg-bad/8 px-4 py-3 text-sm text-ink">
            <TriangleAlert size={14} className="mr-1.5 inline text-bad" />
            {error}
          </div>
        )}
        {url && m.mediaType === 'image' && (
          <img src={url} alt={m.filename || 'Stored image'} className="max-h-[62vh] w-full rounded-xl border border-line object-contain" />
        )}
        {url && m.mediaType === 'video' && (
          <video src={url} controls className="max-h-[62vh] w-full rounded-xl border border-line bg-black" />
        )}
        {!url && !loading && m.mediaType !== 'image' && m.mediaType !== 'video' && (
          <div className="rounded-xl border border-dashed border-line-strong bg-card-2 px-4 py-5 text-sm leading-relaxed text-ink-2">
            {state === 'downloaded'
              ? 'Document stored in the app. Use Download to save the original file.'
              : state === 'expired'
                ? 'WhatsApp no longer lets the gateway re-upload this file, so it cannot be recovered. The message metadata is kept; no file is stored.'
                : state === 'failed'
                  ? 'The last download attempt failed. Use Retry in the message card.'
                  : 'This file has not been downloaded yet. Run a sync to fetch it.'}
          </div>
        )}
        <MediaFileCard m={m} compact />
        <div className="flex justify-end gap-2 pt-1">
          {canOpenMedia(m) && (
            <Button size="sm" icon={<Download size={13} />} onClick={() => void downloadMediaFile(m).catch(() => undefined)}>
              Download
            </Button>
          )}
          <Button size="sm" onClick={onClose}>
            Close
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
