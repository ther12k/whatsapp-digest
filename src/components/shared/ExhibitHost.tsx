import { useEffect } from 'react';
import { ArrowLeft, ArrowRight, BookOpen, Check, Copy, Database, MessageCircle } from 'lucide-react';
import { navigate } from '@/lib/router';
import { useUI } from '@/lib/ui';
import { Badge, Button, Kbd, ParticipantAvatar } from '@/components/ui/primitives';
import { Dialog, Drawer } from '@/components/ui/overlay';
import { CITED, kindLabel } from '@/data';
import { useLive } from '@/lib/live';
import { AttachmentCard } from '@/screens/Chats';
import { TODAY, fmtDayShort } from '@/lib/utils';

export function ExhibitHost() {
  const { exhibit, openExhibit, closeExhibit, toast } = useUI();
  const live = useLive();
  const MESSAGE_INDEX = live.messageIndex;
  const PARTICIPANT_MAP = live.participantMap;
  const m = exhibit ? MESSAGE_INDEX.get(exhibit.gid) : undefined;
  const open = !!exhibit && !!m;
  const code = exhibit?.code;
  const siblings = exhibit?.siblings ?? [];
  const curIdx = siblings.length
    ? siblings.findIndex((s) => (code ? s.code === code : s.gid === exhibit?.gid))
    : -1;
  const hasNav = siblings.length > 1 && curIdx >= 0;

  const step = (delta: number) => {
    if (!hasNav || !exhibit) return;
    const next = siblings[(curIdx + delta + siblings.length) % siblings.length];
    openExhibit(next.gid, {
      code: next.code,
      variant: exhibit.variant,
      digestLabel: exhibit.digestLabel,
      siblings: exhibit.siblings,
    });
  };

  useEffect(() => {
    if (!open || !hasNav) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        step(-1);
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        step(1);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, hasNav, curIdx]);

  const curSection = curIdx >= 0 ? siblings[curIdx]?.section : undefined;
  const title = (
    <span className="inline-flex items-center gap-2.5">
      <span>{code ? `Exhibit ${code}` : `Exhibit ${exhibit?.gid ?? ''}`}</span>
      {hasNav && (
        <span className="rounded-md border border-line bg-card-2 px-2 py-0.5 font-mono text-[11px] font-normal tabular text-ink-3">
          {curIdx + 1} / {siblings.length}
        </span>
      )}
    </span>
  );
  const subtitle = curSection
    ? `Source message · preserved exactly as stored · ${exhibit?.digestLabel ?? ''} §${curSection}`
    : 'Source message · preserved exactly as stored';

  const viewInChat = () => {
    closeExhibit();
    if (m) navigate('chats', { chat: m.chatId, msg: m.gid });
  };
  const copyCitation = () => {
    if (!m) return;
    const who = PARTICIPANT_MAP.get(m.senderId)?.name ?? 'Unknown';
    const text = `${code ?? m.gid} · ${m.gid} · ${who} · ${fmtDayShort(m.day)} ${m.time} · sha ${m.hash}`;
    navigator.clipboard?.writeText(text).then(() => toast('Citation copied', text)).catch(() => toast('Clipboard unavailable', text));
  };

  const body = m && (
    <ExhibitContent
      gid={m.gid}
      code={code}
      onJumpSection={(digest, sec) => {
        closeExhibit();
        navigate('digests', { month: digest, sec });
      }}
    />
  );

  const footer = (
    <div className="flex w-full items-center justify-between gap-2">
      <div className="flex items-center gap-1.5">
        {hasNav ? (
          <>
            <Button size="sm" icon={<ArrowLeft size={13} />} onClick={() => step(-1)} title="Previous exhibit (←)">
              Prev
            </Button>
            <Button size="sm" iconRight={<ArrowRight size={13} />} onClick={() => step(1)} title="Next exhibit (→)">
              Next
            </Button>
          </>
        ) : (
          <Button size="sm" variant="ghost" icon={<Copy size={13} />} onClick={copyCitation}>
            Copy citation
          </Button>
        )}
      </div>
      <div className="flex items-center gap-2">
        {hasNav && (
          <Button size="sm" variant="ghost" icon={<Copy size={13} />} onClick={copyCitation}>
            Copy
          </Button>
        )}
        <Button variant="primary" icon={<MessageCircle size={14} />} onClick={viewInChat}>
          View in chat
        </Button>
        <Button onClick={closeExhibit}>Close</Button>
      </div>
    </div>
  );

  if (exhibit?.variant === 'drawer') {
    return (
      <Drawer open={open} onClose={closeExhibit} title={title} subtitle={subtitle} footer={footer}>
        {body}
      </Drawer>
    );
  }
  return (
    <Dialog open={open} onClose={closeExhibit} title={title} subtitle={subtitle} width={560} footer={footer}>
      {body}
    </Dialog>
  );
}

function ExhibitContent({
  gid,
  code,
  onJumpSection,
}: {
  gid: string;
  code?: string;
  onJumpSection: (digest: 'nov' | 'dec', sec: string) => void;
}) {
  const live = useLive();
  const MESSAGE_INDEX = live.messageIndex;
  const PARTICIPANT_MAP = live.participantMap;
  const m = MESSAGE_INDEX.get(gid)!;
  const p = PARTICIPANT_MAP.get(m.senderId);
  const cited = CITED[gid] ?? [];

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-3 rounded-xl border border-primary/15 bg-primary-soft/50 px-4 py-3">
        <div className="flex items-center gap-3">
          <ParticipantAvatar id={m.senderId} size={36} />
          <div className="leading-tight">
            <div className="text-sm font-semibold text-ink">{p?.name ?? 'Unknown'}</div>
            <div className="code mt-0.5 text-[11px] text-ink-3">
              {fmtDayShort(m.day)} {m.day === TODAY ? '2026' : ''} · {m.time} 
            </div>
          </div>
        </div>
        <Badge tone="outline" className="bg-card/80">
          {kindLabel(m)}
        </Badge>
      </div>

      {m.body && (
        <blockquote className="whitespace-pre-wrap border-l-[3px] border-primary py-0.5 pl-4 text-[15px] leading-relaxed text-ink">
          “{m.body}”
        </blockquote>
      )}
      {m.mediaType !== '' && <AttachmentCard m={m} />}
      {!m.body && m.mediaType === '' && (
        <div className="rounded-xl border border-dashed border-line-strong bg-card-2 px-3.5 py-3 text-[13px] leading-relaxed text-ink-2">
          This stored row has no text.
        </div>
      )}

      <div className="grid grid-cols-3 gap-2">
        {[
          ['Message id', m.gid],
          ['Timestamp', `${m.day} ${m.time} WIB`],
          ['Record hash', `sha · ${m.hash}`],
        ].map(([k, v]) => (
          <div key={k} className="rounded-lg border border-line bg-card-2/70 px-3 py-2">
            <div className="mono-label">{k}</div>
            <div className="code mt-0.5 break-all text-xs text-ink">{v}</div>
          </div>
        ))}
      </div>

      {cited.length > 0 && (
        <div className="rounded-xl border border-line bg-card-2/50 px-3.5 py-2.5">
          <div className="mono-label mb-1.5">Cited in digest sections</div>
          <div className="flex flex-wrap gap-1.5">
            {cited.map((c) => (
              <button
                key={c.code + c.section}
                type="button"
                onClick={() => onJumpSection(c.digest, c.section)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-card px-2.5 py-1 text-xs text-ink-2 transition-colors hover:border-primary/40 hover:bg-primary-soft/50 hover:text-primary-ink"
              >
                <BookOpen size={11} className="text-primary" />
                <span className="font-mono font-medium text-primary-ink">{c.code}</span>
                <span className="text-ink-3">· {c.digest === 'nov' ? 'Nov' : 'Dec'} §{c.section} {c.title}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      <div className="flex items-center justify-between gap-3 pt-1">
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-ok">
          <Check size={14} /> Stored message · exactly as received
        </span>
        <span className="inline-flex items-center gap-2 text-xs text-ink-3">
          <span className="inline-flex items-center gap-1">
            <Database size={12} /> {code ? `Cited as ${code}` : 'Stored message'}
          </span>
          <span className="hidden items-center gap-1 sm:inline-flex">
            <Kbd>←</Kbd><Kbd>→</Kbd>
          </span>
        </span>
      </div>
    </div>
  );
}
