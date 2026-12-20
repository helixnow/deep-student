import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { X } from '@phosphor-icons/react';
import { readFile } from '@tauri-apps/plugin-fs';
import { DsButton } from '@/components/ui/DsButton';
import { isLectureAudioAsset, parseMediaRefHref, type MediaRefTarget } from '@/components/crepe/plugins/mediaRef/protocol';
import { NotesAPI } from '@/utils/notesApi';

export function lectureTarget(element: EventTarget | null): MediaRefTarget | null {
  if (!(element instanceof Element)) return null;
  const link = element.closest('a[href], [data-media-ref-id]');
  if (!link) return null;
  const ref = parseMediaRefHref(link.getAttribute('href')) ?? {
    resourceId: link.getAttribute('data-media-ref-id') ?? '',
    seconds: Number(link.getAttribute('data-media-ref-seconds')),
  };
  return isLectureAudioAsset(ref.resourceId) && Number.isFinite(ref.seconds) && ref.seconds >= 0 ? ref : null;
}

/** Keep the note and its scroll position visible while listening to a local attachment. */
export function NoteLecturePlayback({ target, onClose }: { target: MediaRefTarget; onClose: () => void }) {
  const { t } = useTranslation('notes');
  const audio = useRef<HTMLAudioElement>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const player = audio.current;
    if (!player) return;
    let url = '';
    let closed = false;
    setFailed(false);
    void (async () => {
      const path = await NotesAPI.resolveAssetPath(target.resourceId);
      if (closed) return;
      const bytes = await readFile(path);
      if (closed) return;
      // Earlier versions saved Chromium's WebM/Opus data as .ogg.
      const webm = bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3;
      const ext = target.resourceId.split('.').pop()?.toLowerCase();
      const type = webm ? 'audio/webm' : ext === 'm4a' ? 'audio/mp4' : ext === 'mp3' ? 'audio/mpeg' : 'audio/' + ext;
      url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type }));
      player.src = url;
      // Browsers can require another gesture after an asynchronous attachment read.
      // Native controls stay available if autoplay is denied.
      await player.play().catch(() => {});
    })().catch(() => { if (!closed) setFailed(true); });
    return () => {
      closed = true;
      player.pause();
      player.removeAttribute('src');
      player.load();
      if (url) URL.revokeObjectURL(url);
    };
  }, [target.resourceId]);

  useEffect(() => {
    const player = audio.current;
    if (!player?.readyState) return;
    player.currentTime = target.seconds;
    void player.play().catch(() => {});
  }, [target]);

  return (
    <div className="notes-column flex w-full shrink-0 items-center gap-2 py-1.5">
      <audio
        ref={audio}
        controls
        className={failed ? 'hidden' : 'h-11 min-w-0 flex-1'}
        aria-label={t('lectureRecorder.playback')}
        onLoadedMetadata={(event) => { event.currentTarget.currentTime = target.seconds; }}
        onError={() => setFailed(true)}
      />
      {failed && <span role="alert" className="min-w-0 flex-1 text-sm text-destructive">{t('lectureRecorder.playbackError')}</span>}
      <DsButton variant="ghost" size="sm" iconOnly aria-label={t('lectureRecorder.closePlayback')} onClick={onClose}>
        <X size={16} aria-hidden="true" />
      </DsButton>
    </div>
  );
}
