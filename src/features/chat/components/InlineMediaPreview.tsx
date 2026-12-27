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

// A native resume supersedes older inline requests, just like a new play click.
let latestInlinePlay = 0;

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
  const control = useRef<HTMLButtonElement | HTMLMediaElement | null>(null);
  const transferFocus = useRef(false);
  // React detaches the outgoing ref before removing the button or player.
  const setControl = useCallback((next: HTMLButtonElement | HTMLMediaElement | null) => {
    const previous = control.current;
    control.current = next;
    if (!next) {
      transferFocus.current = !!previous && previous.ownerDocument.activeElement === previous;
    } else if (transferFocus.current) {
      transferFocus.current = false;
      const doc = next.ownerDocument;
      if (!doc.hidden && doc.activeElement === doc.body && window.getComputedStyle(next).visibility === 'visible') {
        next.focus({ preventScroll: true });
      }
    }
  }, []);
  const [source, setSource] = useState<string | Blob | null>(null);
  const [error, setError] = useState(false);
  const errorId = React.useId();
  const [loading, setLoading] = useState(false);
  const request = useRef<AbortController | null>(null);
  const saved = useRef(pausePoints.get(owner)?.get(preview.sourceId) ?? 0);
  const autoplayRequest = useRef<number | null>(null);
  // Keep the request id until its play event, which can arrive after another clip starts.
  const playback = useRef<number | 'playing' | null>(null);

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
    const el = control.current;
    if (!source || !(el instanceof HTMLMediaElement)) return;
    // Create and revoke in the same committed effect. A row can disappear
    // before React commits an async read, or StrictMode can replay the effect.
    let url = '';
    try {
      url = typeof source === 'string' ? source : URL.createObjectURL(source);
      el.src = url;
    } catch {
      if (url && typeof source !== 'string') URL.revokeObjectURL(url);
      setSource(null);
      setError(true);
      return;
    }
    return () => {
      playback.current = null;
      remember(el);
      releasePlayback(el);
      el.pause();
      el.removeAttribute('src');
      el.load();
      if (typeof source !== 'string') URL.revokeObjectURL(url);
    };
  }, [source, remember]);

  const play = async () => {
    if (request.current || loading) return;
    const controller = new AbortController();
    request.current = controller;
    autoplayRequest.current = ++latestInlinePlay;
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
    autoplayRequest.current = null;
    setLoading(false);
    const el = control.current;
    if (el instanceof HTMLMediaElement) {
      remember(el);
      el.pause();
    }
    setSource(null);
    dispatchOpenMediaRef(preview.sourceId, saved.current, undefined, resolveChatPreviewSource(event.currentTarget));
  };

  const action = error ? t('error.retry') : t('mediaPreview.play');
  const timestamp = saved.current > 0 ? formatMediaRefTimestamp(saved.current) : '';
  const actionLabel = timestamp ? action + ' ' + timestamp : action;
  const stop = (event: React.SyntheticEvent<HTMLMediaElement>) => {
    playback.current = null;
    releasePlayback(event.currentTarget);
    remember(event.currentTarget);
  };
  const controls = {
    'aria-label': label, controls: true, tabIndex: 0,
    ref: setControl,
    onPlay: (event: React.SyntheticEvent<HTMLMediaElement>) => {
      const el = event.currentTarget;
      const pending = playback.current;
      if (pending === 'playing') return;
      if (pending === null) {
        ++latestInlinePlay;
        autoplayRequest.current = null;
      } else if (pending !== latestInlinePlay) {
        playback.current = null;
        el.pause();
        return;
      }
      playback.current = 'playing';
      claimPlayback(el);
    },
    onPause: stop,
    onEnded: stop,
    onSeeked: (event: React.SyntheticEvent<HTMLMediaElement>) => remember(event.currentTarget),
    onLoadedMetadata: (event: React.SyntheticEvent<HTMLMediaElement>) => {
      const el = event.currentTarget;
      if (saved.current > 0 && saved.current < el.duration) el.currentTime = saved.current;
      const id = autoplayRequest.current;
      if (id === latestInlinePlay) {
        autoplayRequest.current = null;
        playback.current = id;
        // WebViews may require another tap. Native controls remain available.
        const clearPending = () => {
          if (playback.current === id) playback.current = null;
        };
        try {
          const result = el.play();
          // Older engines can return void even when a play event is queued.
          if (result === undefined && el.paused) clearPending();
          void result?.catch(clearPending);
        } catch {
          clearPending();
        }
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
      <div className="mt-1 flex min-w-0 flex-wrap items-center gap-x-2 [--m-press-scale:1]">
        {!source && (
          <DsButton ref={setControl} variant="ghost" size="sm" onClick={play} aria-disabled={loading}
            aria-busy={loading}
            aria-label={actionLabel + ' · ' + label}
            aria-describedby={error ? errorId : undefined}
            className="h-auto min-h-[var(--touch-target-size)] max-w-full gap-1.5 aria-disabled:cursor-not-allowed aria-disabled:opacity-40 !whitespace-normal !px-1 py-1 tabular-nums lg:h-auto lg:min-h-[var(--button-height-sm)]">
            {loading
              ? <CircleNotch size={16} className="animate-spin motion-reduce:animate-none" />
              : <Play size={16} weight="fill" />}
            {error ? actionLabel : timestamp || action}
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
          ? 'mt-1 aspect-video w-full overflow-hidden rounded-md bg-muted focus-within:ring-2 focus-within:ring-ring'
          : 'mt-1 h-10 w-full'}>
          {source && (kind === 'video'
            ? <video {...controls} playsInline className="block h-full w-full bg-black object-contain" />
            : <audio {...controls} className="block h-full w-full" />)}
        </div>
      )}
      {error && (
        <p id={errorId} role="status" className="mt-1 text-xs text-muted-foreground">
          {t((preview.size ?? 0) > INLINE_CLIP_LIMIT ? 'file.previewTooLarge' : 'file.mediaRenderFailed')}
        </p>
      )}
    </div>
  );
}
