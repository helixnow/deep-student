import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { CaretLeft, CaretRight, CircleNotch, Pause, Play, X } from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import { useFocusTrap } from '@/hooks/useFocusTrap';
import { registerEventEntries } from '@/hooks/useEventRegistry';
import { registerVisibilityGuardedBackHandler } from '@/platform/navigation/backHandlers';
import { Z_INDEX } from '@/config/zIndex';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';
import type { OfficeClient, OfficeInfo } from './officeClient';
import { OfficePartMenu } from './OfficeParts';
import { runSlideshow } from './officeSlideshow';

interface PresentationProps {
  client: OfficeClient;
  info: OfficeInfo;
  current: number;
  isActive?: boolean;
  onExit: (part: number) => void;
}

const actionClass = 'text-white/90 hover:bg-white/15 hover:text-white active:bg-white/20';

export function OfficePresentation({ client, info, current, isActive = true, onExit }: PresentationProps) {
  const { t } = useTranslation('learningHub');
  const root = useFocusTrap(isActive, { initialFocus: false });
  const stage = useRef<HTMLDivElement>(null);
  const image = useRef<HTMLImageElement>(null);
  const playback = useRef<ReturnType<typeof runSlideshow> | null>(null);
  const initial = useRef({ info, current });
  const exit = useRef(onExit);
  exit.current = onExit;
  const [part, setPart] = useState(current);
  const [ready, setReady] = useState(false);
  const [paused, setPaused] = useState(false);
  const [failed, setFailed] = useState(false);
  const count = info.parts.length;

  useEffect(() => {
    const dialog = root.current;
    if (!dialog || !stage.current || !image.current) return;
    const player = runSlideshow({
      client, ...initial.current, stage: stage.current, image: image.current,
      onFrame(value) { setReady(true); setPart(value); },
      onFailure() { setFailed(true); },
      onExit(value) { exit.current(value); },
    });
    playback.current = player;
    const unregisterBack = registerVisibilityGuardedBackHandler(root, () => {
      player.send({ action: 'stop' });
      return true;
    });
    let fullscreen = false;
    function visibilityChanged() {
      // The OS may take the window out of fullscreen while changing apps.
      // Keep the current slide in windowed mode when the user returns.
      if (document.hidden) fullscreen = false;
      else fullscreen = document.fullscreenElement === dialog;
      player.setHidden(document.hidden);
    }
    visibilityChanged();
    const unregister = registerEventEntries([
      { target: 'document', type: 'visibilitychange', listener: visibilityChanged },
      {
        target: 'document', type: 'fullscreenchange',
        listener: () => {
          if (document.fullscreenElement === dialog) fullscreen = true;
          else if (fullscreen && !document.hidden) player.send({ action: 'stop' });
        },
      },
    ]);
    // Keep the full-window stage usable in WebViews that refuse OS fullscreen.
    queueMicrotask(() => {
      if (playback.current !== player || document.hidden || dialog.hidden) return;
      dialog.focus({ preventScroll: true });
      void dialog.requestFullscreen?.().catch(() => {});
    });
    return () => {
      unregister();
      unregisterBack();
      playback.current = null;
      player.dispose();
      if (document.fullscreenElement === dialog) void document.exitFullscreen().catch(() => {});
    };
  }, [client, root]);

  useEffect(() => {
    if (!isActive) playback.current?.send({ action: 'stop' });
  }, [isActive]);

  const stop = () => playback.current?.send({ action: 'stop' });
  const advance = () => playback.current?.send({ action: 'next' });
  const previous = () => playback.current?.send({ action: 'previous' });
  const goTo = (index: number) => playback.current?.send({ action: 'goto', part: index });
  const togglePause = () => {
    playback.current?.send({ action: 'pause', paused: !paused });
    setPaused(!paused);
  };
  const keyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement;
    if (event.defaultPrevented || isComposingKeyEvent(event) || event.altKey || event.ctrlKey || event.metaKey
      || target.closest('[role="menu"]')) return;
    if (event.key === 'Escape') {
      stop();
    } else {
      if (!ready || failed) return;
      switch (event.key) {
        case ' ':
        case 'Enter':
          if (target.closest('button')) return;
          advance();
          break;
        case 'ArrowRight':
        case 'ArrowDown':
        case 'PageDown':
          advance();
          break;
        case 'ArrowLeft':
        case 'ArrowUp':
        case 'PageUp':
          previous();
          break;
        case 'Home': goTo(0); break;
        case 'End': goTo(count - 1); break;
        case 'p':
        case 'P': togglePause(); break;
        default: return;
      }
    }
    event.preventDefault();
    event.stopPropagation();
  };
  const pauseLabel = t(paused ? 'officeSlides.resume' : 'officeSlides.pause');
  const nextLabel = t('officeSlides.next');
  const previousLabel = t('officeSlides.previous');
  const exitLabel = t('officeSlides.exit');

  return createPortal(
    <div ref={root} role="dialog" aria-modal="true" aria-label={t('officeSlides.title')} tabIndex={-1}
      data-overlay-container="true" onKeyDown={keyDown} hidden={!isActive}
      className="@container fixed inset-0 flex min-h-0 min-w-0 flex-col overflow-hidden bg-black pt-[env(safe-area-inset-top)] pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)] text-white outline-none"
      style={{ zIndex: Z_INDEX.imageViewer, display: isActive ? undefined : 'none' }}>
      <div ref={stage} className="relative flex min-h-0 w-full flex-1 items-center justify-center overflow-hidden">
        <DsButton variant="ghost" onClick={advance} disabled={!ready || failed} style={{ scale: 'none' }}
          aria-label={t('officeSlides.advance')} aria-keyshortcuts="ArrowRight PageDown Space"
          className="absolute inset-0 !h-full w-full !rounded-none !border-0 !bg-transparent !p-0">
          <img ref={image} alt="" draggable={false} hidden={!ready || failed} className="h-full w-full object-contain" />
        </DsButton>
        {failed ? (
          <span role="alert" className="max-w-full text-center text-sm px-5">{t('officeSlides.failed')}</span>
        ) : !ready && (
          <span role="status">
            <CircleNotch size={24} className="animate-spin motion-reduce:animate-none" aria-hidden />
            <span className="sr-only">{t('docPreview.pptxLoading')}</span>
          </span>
        )}
      </div>
      <div className="flex shrink-0 items-center justify-center gap-1 pt-1 pb-[max(0.375rem,env(safe-area-inset-bottom))]">
        <div className="flex min-w-0 items-center gap-1" style={{ visibility: ready && !failed ? 'visible' : 'hidden' }}>
          <DsButton variant="ghost" size="icon" className={actionClass} aria-label={previousLabel}
            title={previousLabel} aria-keyshortcuts="ArrowLeft PageUp" onClick={previous}>
            <CaretLeft size={18} />
          </DsButton>
          <OfficePartMenu info={info} current={part} count={count} onSelect={goTo} />
          <DsButton variant="ghost" size="icon" className={actionClass} aria-label={nextLabel}
            title={nextLabel} onClick={advance}>
            <CaretRight size={18} />
          </DsButton>
          <DsButton variant="ghost" size="icon" className={actionClass} aria-label={pauseLabel}
            title={pauseLabel + ' (P)'} aria-keyshortcuts="P" onClick={togglePause}>
            {paused ? <Play size={16} weight="fill" /> : <Pause size={16} weight="fill" />}
          </DsButton>
        </div>
        <DsButton variant="ghost" size="icon" className={actionClass} aria-label={exitLabel}
          title={exitLabel + ' (Esc)'} aria-keyshortcuts="Escape" onClick={stop}>
          <X size={18} />
        </DsButton>
      </div>
    </div>,
    document.body,
  );
}
