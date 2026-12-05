// Media file access in the reader: open the stored file, or download it.
//
// The bytes live behind the session at GET /api/media/:id/file, which is a
// same-origin route — so the browser attaches the session cookie itself.
// That is why this file uses plain URLs (an <img src>, a <video src>,
// window.open, an <a download>) instead of reading bytes in JS: the calls
// stay synchronous inside the click handler, so no popup blocker or
// "automatic download" rule can intervene, and a 6 MB video never has to
// be held in memory. Without a session the same URL answers 401.
//
// A row whose file is not stored says so instead of showing a broken image:
//   'downloaded' → Open / Download
//   'failed'     → Retry (every sync and "fetch all" also retries)
//   'expired'    → WhatsApp refused the original and the gateway then
//                  timed out waiting for the phone to re-upload it. Manual
//                  retry only: one attempt costs the gateway ~30 s.
//   null/pending → Fetch file
//   voice note   → listed only in v1: no file, no transcription
import { useEffect, useState } from 'react';
import { Download, ExternalLink, FileText, Film, Image as ImageIcon, Loader2, Mic, RefreshCw, TriangleAlert } from 'lucide-react';
import { mediaFileUrl } from '@/lib/api';
import { useLive } from '@/lib/live';
import { useUI } from '@/lib/ui';
import { Dialog } from '@/components/ui/overlay';
import { Button } from '@/components/ui/primitives';
import { fmtBytes, type Message } from '@/data';
import { cn } from '@/utils/cn';

/** Voice notes (WhatsApp `audio` / `ptt`) are listed only — no file, no transcription. */
export function isVoiceNote(m: Pick<Message, 'mediaType'>): boolean {
  return m.mediaType === 'audio' || m.mediaType === 'ptt';
}

export function mediaStateLabel(m: Message): string {
  if (isVoiceNote(m)) return 'Voice note · listed only in v1, not transcribed';
  if (m.mediaFetchState === 'downloaded') return 'File stored in the app';
  if (m.mediaFetchState === 'expired') return 'Expired at the WhatsApp source';
  if (m.mediaFetchState === 'failed') return 'Download failed — retry available';
  return 'File not downloaded yet';
}

export function canOpenMedia(m: Message): boolean {
  return m.mediaType !== '' && !isVoiceNote(m) && m.mediaFetchState === 'downloaded';
}

/** Open inline in a new tab (image, video, PDF). Synchronous on purpose. */
export function openMediaFile(m: Message): void {
  if (!canOpenMedia(m)) return;
  window.open(mediaFileUrl(m.gid), '_blank', 'noopener,noreferrer');
}

/** Save the original file. A same-origin anchor with `download` keeps the
 *  click's user gesture. */
export function downloadMediaFile(m: Message): void {
  if (!canOpenMedia(m)) return;
  const a = document.createElement('a');
  a.href = mediaFileUrl(m.gid, true);
  a.download = m.filename || m.gid;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

const actionClass =
  'inline-flex items-center gap-1 rounded-md border border-line bg-card px-2 py-1 text-[11px] font-medium text-ink-2 transition-colors hover:border-primary/40 hover:text-primary-ink disabled:cursor-not-allowed disabled:opacity-60';

/** Fetch (or retry) exactly one file. Synchronous server-side and bounded,
 *  so it answers well inside the reverse-proxy timeout. */
export function FetchMediaButton({ m, label = 'Fetch file' }: { m: Message; label?: string }) {
  const live = useLive();
  const { toast } = useUI();
  const [busy, setBusy] = useState(false);
  const disabled = busy || live.media?.storage_enabled === false;

  const run = async () => {
    setBusy(true);
    try {
      const r = await live.fetchMediaOne(m.gid);
      if (r.state === 'downloaded') toast('File stored', 'The file is now stored in the app. Open or download it from the message.');
      else if (r.state === 'expired') {
        toast('Expired at the source', 'The gateway could not get WhatsApp to re-upload this file. Retry when the phone is back online.');
      } else toast('File not fetched', r.message ?? r.error ?? 'The gateway did not return the file.');
    } catch (err) {
      toast('File not fetched', err instanceof Error ? err.message : 'The gateway did not return the file.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <button type="button" onClick={() => void run()} disabled={disabled} className={actionClass}>
      {busy ? <Loader2 size={11} className="spin" /> : <RefreshCw size={11} />}
      {busy ? 'Fetching…' : label}
    </button>
  );
}

/** The actions that make sense for one row's current state. */
export function MediaActions({ m, refreshKey }: { m: Message; refreshKey?: string }) {
  const live = useLive();
  if (isVoiceNote(m)) return null;
  const open = canOpenMedia(m);
  if (open) {
    return (
      <span className="mt-1.5 flex flex-wrap items-center gap-1.5" key={refreshKey}>
        <button type="button" onClick={() => openMediaFile(m)} className={actionClass}>
          <ExternalLink size={11} /> Open
        </button>
        <button type="button" onClick={() => downloadMediaFile(m)} className={actionClass}>
          <Download size={11} /> Download
        </button>
      </span>
    );
  }
  if (live.media?.storage_enabled === false) {
    return <span className="mt-1 block text-[11px] text-ink-3">Media storage is off — Settings → Privacy.</span>;
  }
  return (
    <span className="mt-1.5 flex flex-wrap items-center gap-1.5" key={refreshKey}>
      <FetchMediaButton m={m} label={m.mediaFetchState === 'expired' || m.mediaFetchState === 'failed' ? 'Retry' : 'Fetch file'} />
    </span>
  );
}

/** One media row in the chat reader: icon, name, size, state, actions. */
export function MediaFileCard({ m, showActions = true }: { m: Message; showActions?: boolean }) {
  const Icon = isVoiceNote(m) ? Mic : m.mediaType === 'image' ? ImageIcon : m.mediaType === 'video' ? Film : FileText;
  return (
    <div className="mt-1.5 flex items-start gap-2.5 rounded-xl border border-line bg-card-2/80 px-3 py-2.5">
      <span className="mt-0.5 text-primary">
        <Icon size={16} />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block break-all text-[13px] font-medium leading-snug text-ink">{m.filename || 'Unnamed media'}</span>
        <span className="mt-0.5 block text-[11px] leading-relaxed text-ink-3">
          {mediaStateLabel(m)} · {fmtBytes(m.fileLength)}
        </span>
        {/* Inside the lightbox the footer owns the actions; the card is details. */}
        {showActions && <MediaActions m={m} refreshKey={m.mediaFetchState ?? 'none'} />}
      </span>
    </div>
  );
}

/** Lightbox for one media item. Reads the message from the live index by id,
 *  so a fetch started from here updates what is shown without reopening. */
export function MediaLightbox({ gid, onClose }: { gid: string; onClose: () => void }) {
  const live = useLive();
  const m = live.messageIndex.get(gid);
  const item = live.media?.items.find((i) => i.message_id === gid);
  // Two different failures look alike in the DOM: the bytes are gone
  // (storage problem, a sync will re-fetch) or the browser cannot decode
  // them (file is whatever WhatsApp stored). Probe the URL to tell them
  // apart instead of blaming storage for a codec.
  const [failure, setFailure] = useState<'none' | 'unreadable' | 'undecodable'>('none');
  useEffect(() => setFailure('none'), [gid]);
  const onMediaError = () => {
    void fetch(mediaFileUrl(gid), { credentials: 'include' })
      .then((r) => setFailure(r.ok ? 'undecodable' : 'unreadable'))
      .catch(() => setFailure('unreadable'));
  };

  if (!m) return null;
  const open = canOpenMedia(m);
  const voice = isVoiceNote(m);
  const explain = (() => {
    if (voice) return 'Voice notes are listed only in v1 — no file is fetched and nothing is transcribed.';
    if (open) return null;
    if (m.mediaFetchState === 'expired') {
      return 'WhatsApp no longer serves the original, and the gateway timed out waiting for the phone to re-upload it. No file is stored. Retry when the phone is back online.';
    }
    if (m.mediaFetchState === 'failed') {
      return item?.error
        ? `The last download attempt failed: ${item.error}`
        : 'The last download attempt failed. Retry fetches this one file.';
    }
    return live.media?.storage_enabled === false
      ? 'Media storage is off — Settings → Privacy → Store media bodies.'
      : 'This file has not been downloaded yet. Fetch it here, or run a sync.';
  })();

  return (
    <Dialog open onClose={onClose} title={m.filename || 'Media file'} subtitle={`${mediaStateLabel(m)} · ${fmtBytes(m.fileLength)}`} width={720}>
      <div className="space-y-3">
        {open && m.mediaType === 'image' && (
          <img
            src={mediaFileUrl(gid)}
            alt={m.filename || 'Stored image'}
            onError={onMediaError}
            className={cn('max-h-[62vh] w-full rounded-xl border border-line object-contain', failure !== 'none' && 'hidden')}
          />
        )}
        {open && m.mediaType === 'video' && (
          <video src={mediaFileUrl(gid)} controls onError={onMediaError} className={cn('max-h-[62vh] w-full rounded-xl border border-line bg-black', failure !== 'none' && 'hidden')} />
        )}
        {failure !== 'none' && (
          <div className="flex items-start gap-2 rounded-xl border border-bad/30 bg-bad/8 px-4 py-3 text-sm text-ink">
            <TriangleAlert size={14} className="mt-0.5 shrink-0 text-bad" />
            {failure === 'unreadable'
              ? 'The row says this file is stored, but the server could not read it. It is counted as missing and a sync will fetch it again.'
              : 'The stored file cannot be previewed in this browser (the format or codec is not supported here). Download it to open it with a local app.'}
          </div>
        )}
        {!open && (
          <div className="rounded-xl border border-dashed border-line-strong bg-card-2 px-4 py-5 text-sm leading-relaxed text-ink-2">{explain}</div>
        )}
        {/* When a file is stored, the footer owns Open/Download so they are
            not rendered twice. When it is not, the card keeps its single
            action (Fetch file / Retry) — that is the only way out. */}
        <MediaFileCard m={m} showActions={!open} />
        <div className="flex flex-wrap justify-end gap-2 pt-1">
          {open && (
            <>
              <Button size="sm" icon={<ExternalLink size={13} />} onClick={() => openMediaFile(m)}>
                Open
              </Button>
              <Button size="sm" icon={<Download size={13} />} onClick={() => downloadMediaFile(m)}>
                Download
              </Button>
            </>
          )}
          <Button size="sm" onClick={onClose}>
            Close
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
