import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowSquareOut, CircleNotch, FilmStrip, Play, Waveform } from '@phosphor-icons/react';
import { invoke } from '@tauri-apps/api/core';
import { DsButton } from '@/components/ui/DsButton';
import { base64ToBlob, estimateBase64Size } from '@/utils/base64FileUtils';
import { resolveChatPreviewSource } from '@/utils/sourceWindowId';
import {
  getMediaStreamUrl, claimPlayback, releasePlayback, resolveAudioMimeType, resolveVideoMimeType,
} from '@/features/learning-hub';
import { dispatchOpenMediaRef } from '@/features/learning-hub/apps/views/media/mediaRefEvents';
import { formatMediaRefTimestamp } from '@/features/learning-hub/apps/views/media/mediaRefTime';
import type { FilePreview } from '../hooks/useFilePreviewsFromRefs';
import { ComposerResourceName } from './input-bar/ComposerResourceName';

// Multiple clips may stay mounted. Only short clips can fall back to a full
// base64 transfer. Large recordings are opened in the dedicated reader.
const INLINE_CLIP_LIMIT = 8 * 1024 * 1024;

// Message rows are virtualized. Retain a pause point only while the source
// message is alive. Never store the clip itself or overwrite study progress.
const pausePoints = new WeakMap<object, Map<string, number>>();

interface InlineMediaPreviewProps {
  preview: FilePreview;
  kind: 'audio' | 'video';
  label: string;
  owner: object;
}

async function readClip(preview: FilePreview, mime: string, signal: AbortSignal): Promise<string | Blob | null> {
  const path = await invoke<string | null>('vfs_get_file_blob_path', { id: preview.sourceId });
  if (signal.aborted) return null;
  if (path) {
    const url = await getMediaStreamUrl(path, mime);
    if (url) return url;
  }
  if (signal.aborted || (preview.size ?? 0) > INLINE_CLIP_LIMIT) return null;
  const result = await invoke<{ found: boolean; content: string | null }>('vfs_get_attachment_content', {
    attachmentId: preview.sourceId,
    maxBytes: INLINE_CLIP_LIMIT,
  });
  if (signal.aborted || !result.found || !result.content || estimateBase64Size(result.content) > INLINE_CLIP_LIMIT) {
    return null;
  }
  return base64ToBlob(result.content, mime);
}

export function InlineMediaPreview({ preview, kind, label, owner }: InlineMediaPreviewProps) {
  const { t } = useTranslation('learningHub');
  const Icon = kind === 'audio' ? Waveform : FilmStrip;
  const media = useRef<HTMLMediaElement | null>(null);
  const [source, setSource] = useState<string | Blob | null>(null);
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(false);
  const request = useRef<AbortController | null>(null);
  const saved = useRef(pausePoints.get(owner)?.get(preview.sourceId) ?? 0);
  const wantPlay = useRef(false);

  const latestOwner = useRef(owner);
  latestOwner.current = owner;
  const remember = useCallback((el: HTMLMediaElement) => {
    if (el.readyState < HTMLMediaElement.HAVE_METADATA) return;
    saved.current = el.ended ? 0 : el.currentTime;
    const message = latestOwner.current;
    if (!pausePoints.has(message)) pausePoints.set(message, new Map());
    pausePoints.get(message)?.set(preview.sourceId, saved.current);
  }, [preview.sourceId]);

  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => {
    const el = media.current;
    if (!el || !source) return;
    // Create and revoke in the same committed effect. A row can disappear
    // before React commits an async read, or StrictMode can replay the effect.
    const url = typeof source === 'string' ? source : URL.createObjectURL(source);
    el.src = url;
    return () => {
      remember(el);
      releasePlayback(el);
      el.pause();
      el.removeAttribute('src');
      el.load();
      if (typeof source !== 'string') URL.revokeObjectURL(url);
    };
  }, [source, remember]);

  const play = async () => {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setLoading(true);
    setError(false);
    try {
      const mime = kind === 'audio'
        ? resolveAudioMimeType(preview.mimeType, preview.name)
        : resolveVideoMimeType(preview.mimeType, preview.name);
      const src = await readClip(preview, mime, controller.signal);
      if (controller.signal.aborted) return;
      if (!src) {
        setError(true);
        return;
      }
      wantPlay.current = true;
      setSource(src);
    } catch {
      if (!controller.signal.aborted) setError(true);
    } finally {
      if (!controller.signal.aborted) setLoading(false);
      if (request.current === controller) request.current = null;
    }
  };

  const openReader = (event: React.MouseEvent<HTMLButtonElement>) => {
    request.current?.abort();
    request.current = null;
    wantPlay.current = false;
    setLoading(false);
    if (media.current) {
      remember(media.current);
      media.current.pause();
    }
    setSource(null);
    dispatchOpenMediaRef(preview.sourceId, saved.current, undefined, resolveChatPreviewSource(event.currentTarget));
  };

  const controls = {
    'aria-label': label, controls: true,
    ref: (el: HTMLMediaElement | null) => { media.current = el; },
    onPlay: (event: React.SyntheticEvent<HTMLMediaElement>) => claimPlayback(event.currentTarget),
    onPause: (event: React.SyntheticEvent<HTMLMediaElement>) => {
      releasePlayback(event.currentTarget);
      remember(event.currentTarget);
    },
    onEnded: (event: React.SyntheticEvent<HTMLMediaElement>) => remember(event.currentTarget),
    onSeeked: (event: React.SyntheticEvent<HTMLMediaElement>) => remember(event.currentTarget),
    onLoadedMetadata: (event: React.SyntheticEvent<HTMLMediaElement>) => {
      const el = event.currentTarget;
      if (saved.current > 0 && saved.current < el.duration) el.currentTime = saved.current;
      if (wantPlay.current) {
        wantPlay.current = false;
        // WebViews may require another tap. Native controls remain available.
        void el.play().catch(() => {});
      }
    },
    onError: () => { setSource(null); setError(true); },
  };
  return (
    <div className="w-80 min-w-0 max-w-full rounded-xl bg-muted/40 px-3 py-2 text-start">
      <div className="flex min-w-0 items-center gap-2" title={label}>
        <Icon size={18} aria-hidden className="shrink-0 text-muted-foreground" />
        <ComposerResourceName name={label} className="min-w-0 text-sm font-medium" />
      </div>
      <div className="mt-1 flex min-w-0 flex-wrap items-center gap-x-2">
        {!source && !error && (
          <DsButton variant="ghost" size="sm" onClick={play} disabled={loading}
            aria-busy={loading}
            aria-label={t('mediaPreview.play') + ' · ' + label}
            className="shrink-0 gap-1.5 !px-1 tabular-nums">
            {loading
              ? <CircleNotch size={16} className="animate-spin motion-reduce:animate-none" />
              : <Play size={16} weight="fill" />}
            {saved.current > 0 ? formatMediaRefTimestamp(saved.current) : t('mediaPreview.play')}
          </DsButton>
        )}
        <DsButton variant="ghost" size="sm" onClick={openReader}
          className="ms-auto min-w-0 max-w-full gap-1 !whitespace-normal !px-1 text-xs text-muted-foreground hover:text-foreground">
          {t('mediaTranscript.openInStudio')}
          <ArrowSquareOut size={14} className="shrink-0" aria-hidden />
        </DsButton>
      </div>
      {/* Reserve the player's final geometry as soon as playback is requested. */}
      {(loading || source) && (
        <div className={kind === 'video'
          ? 'mt-1 aspect-video w-full overflow-hidden rounded-md bg-muted'
          : 'mt-1 h-10 w-full'}>
          {source && (kind === 'video'
            ? <video {...controls} playsInline className="block h-full w-full bg-black object-contain" />
            : <audio {...controls} className="block h-full w-full" />)}
        </div>
      )}
      {error && (
        <p role="status" className="mt-1 text-xs text-muted-foreground">
          {t((preview.size ?? 0) > INLINE_CLIP_LIMIT ? 'file.previewTooLarge' : 'file.mediaRenderFailed')}
        </p>
      )}
    </div>
  );
}
