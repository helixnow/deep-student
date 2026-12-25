/**
 * RemoteScreencastViewport — remote CDP screencast canvas, input forwarding,
 * IME composition bridge, and gesture-verified remote session bridge hook.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Globe } from '@phosphor-icons/react';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { getErrorMessage } from '@/utils/errorUtils';
import {
  browserApi,
  useBrowserSessionStore,
  type BrowserControlMode,
  type BrowserRemoteInputEvent,
  type BrowserScreencastFrame,
  type BrowserSurfaceHostMode,
} from '@/features/browser';
import { nextSurfaceSequence } from './domSurfaceOcclusion';

export const IME_TRAILING_ENTER_GUARD_MS = 80;
export const REMOTE_POINTER_MOVE_THROTTLE_MS = 60;

export function pointerButtonName(button: number): 'left' | 'middle' | 'right' {
  if (button === 1) return 'middle';
  if (button === 2) return 'right';
  return 'left';
}

export function eventModifiers(event: {
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
}): string[] {
  const mods: string[] = [];
  if (event.altKey) mods.push('Alt');
  if (event.ctrlKey) mods.push('Control');
  if (event.metaKey) mods.push('Meta');
  if (event.shiftKey) mods.push('Shift');
  return mods;
}

/**
 * Maps client pointer coordinates inside an `object-fit: contain` canvas box to
 * frame pixel coordinates. Returns `null` for letterbox regions or invalid inputs.
 */
export function mapScreencastPointerCoords(
  clientX: number,
  clientY: number,
  frameWidth: number,
  frameHeight: number,
  rect: Pick<DOMRectReadOnly, 'left' | 'top' | 'width' | 'height'>,
): { x: number; y: number } | null {
  if (!Number.isFinite(clientX) || !Number.isFinite(clientY)) return null;
  if (frameWidth <= 0 || frameHeight <= 0) return null;
  if (rect.width <= 0 || rect.height <= 0) return null;
  const scale = Math.min(rect.width / frameWidth, rect.height / frameHeight);
  if (!Number.isFinite(scale) || scale <= 0) return null;
  const renderedW = frameWidth * scale;
  const renderedH = frameHeight * scale;
  const offsetX = rect.left + (rect.width - renderedW) / 2;
  const offsetY = rect.top + (rect.height - renderedH) / 2;
  if (
    clientX < offsetX ||
    clientX > offsetX + renderedW ||
    clientY < offsetY ||
    clientY > offsetY + renderedH
  ) {
    return null;
  }
  const x = Math.round(((clientX - offsetX) / renderedW) * frameWidth);
  const y = Math.round(((clientY - offsetY) / renderedH) * frameHeight);
  return {
    x: Math.max(0, Math.min(frameWidth, x)),
    y: Math.max(0, Math.min(frameHeight, y)),
  };
}

export interface RemoteScreencastViewportProps {
  frame: BrowserScreencastFrame | null;
  controlMode: BrowserControlMode;
  onRemoteInput: (event: BrowserRemoteInputEvent) => void;
  onFrameAck?: (frame: BrowserScreencastFrame) => void;
  onViewportResize?: (width: number, height: number) => void;
  onAutoTakeOver?: () => void;
}

export const RemoteScreencastViewport: React.FC<RemoteScreencastViewportProps> = ({
  frame,
  controlMode,
  onRemoteInput,
  onFrameAck,
  onViewportResize,
  onAutoTakeOver,
}) => {
  const { t } = useTranslation('workbench');
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const imeInputRef = useRef<HTMLInputElement | null>(null);
  const isComposingRef = useRef(false);
  const lastMoveAtRef = useRef(0);
  const lastCompositionRef = useRef<{ text: string; at: number } | null>(null);
  const pendingFrameRef = useRef<BrowserScreencastFrame | null>(null);
  const paintRafRef = useRef<number | null>(null);
  const resizeRafRef = useRef<number | null>(null);
  const lastReportedSizeRef = useRef('');
  const [imeAnchor, setImeAnchor] = useState<{ left: number; top: number }>({ left: 0, top: 0 });

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport || !onViewportResize || typeof ResizeObserver !== 'function') return;
    const notifySize = () => {
      const rect = viewport.getBoundingClientRect();
      const width = Math.round(rect.width);
      const height = Math.round(rect.height);
      if (width <= 0 || height <= 0) return;
      const key = `${width}x${height}`;
      if (key === lastReportedSizeRef.current) return;
      lastReportedSizeRef.current = key;
      onViewportResize(width, height);
    };
    const observer = new ResizeObserver(() => {
      if (resizeRafRef.current != null) return;
      resizeRafRef.current = requestAnimationFrame(() => {
        resizeRafRef.current = null;
        notifySize();
      });
    });
    observer.observe(viewport);
    notifySize();
    return () => {
      observer.disconnect();
      if (resizeRafRef.current != null) cancelAnimationFrame(resizeRafRef.current);
      resizeRafRef.current = null;
    };
  }, [onViewportResize]);

  useEffect(() => {
    if (!frame) return;
    pendingFrameRef.current = frame;
    let cancelled = false;
    const decodeAndPaint = () => {
      const targetFrame = pendingFrameRef.current;
      if (!targetFrame || cancelled) return;
      const canvas = canvasRef.current;
      if (!canvas) return;
      const img = new Image();
      img.onload = () => {
        if (cancelled) return;
        if (paintRafRef.current != null) cancelAnimationFrame(paintRafRef.current);
        paintRafRef.current = requestAnimationFrame(() => {
          paintRafRef.current = null;
          if (cancelled || !canvasRef.current) return;
          const targetCanvas = canvasRef.current;
          if (
            targetCanvas.width !== targetFrame.width ||
            targetCanvas.height !== targetFrame.height
          ) {
            targetCanvas.width = targetFrame.width;
            targetCanvas.height = targetFrame.height;
          }
          const ctx = targetCanvas.getContext('2d');
          if (ctx) {
            ctx.drawImage(img, 0, 0, targetFrame.width, targetFrame.height);
          }
          onFrameAck?.(targetFrame);
        });
      };
      img.src = `data:${targetFrame.mimeType};base64,${targetFrame.data}`;
    };
    decodeAndPaint();
    return () => {
      cancelled = true;
      if (paintRafRef.current != null) cancelAnimationFrame(paintRafRef.current);
      paintRafRef.current = null;
    };
  }, [frame, onFrameAck]);

  const mapPointerCoords = useCallback(
    (clientX: number, clientY: number): { x: number; y: number } | null => {
      if (!frame || !canvasRef.current) return null;
      return mapScreencastPointerCoords(
        clientX,
        clientY,
        frame.width,
        frame.height,
        canvasRef.current.getBoundingClientRect(),
      );
    },
    [frame],
  );

  const handleViewportFocus = useCallback((event: React.FocusEvent<HTMLDivElement>) => {
    if (event.target === event.currentTarget && imeInputRef.current) {
      imeInputRef.current.focus({ preventScroll: true });
    }
  }, []);

  const dragStart = useRef<{ x: number; y: number } | null>(null);
  const handlePointerDown = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      event.preventDefault();
      if (viewportRef.current) {
        const vpRect = viewportRef.current.getBoundingClientRect();
        if (vpRect.width > 0 && vpRect.height > 0) {
          setImeAnchor({
            left: Math.max(0, Math.min(vpRect.width - 2, Math.round(event.clientX - vpRect.left))),
            top: Math.max(0, Math.min(vpRect.height - 2, Math.round(event.clientY - vpRect.top))),
          });
        }
      }
      if (imeInputRef.current) {
        imeInputRef.current.focus({ preventScroll: true });
      } else {
        event.currentTarget.focus();
      }
      const coords = mapPointerCoords(event.clientX, event.clientY);
      if (!coords) return;
      if (controlMode === 'agent') {
        onAutoTakeOver?.();
      }
      dragStart.current = event.button === 0 ? coords : null;
      onRemoteInput({
        type: 'mousePressed',
        x: coords.x,
        y: coords.y,
        button: pointerButtonName(event.button),
        buttons: event.buttons,
        clickCount: Math.max(1, event.detail || 1),
        modifiers: eventModifiers(event),
      });
    },
    [controlMode, mapPointerCoords, onAutoTakeOver, onRemoteInput],
  );

  const handlePointerMove = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      const now = Date.now();
      if (now - lastMoveAtRef.current < REMOTE_POINTER_MOVE_THROTTLE_MS) return;
      const coords = mapPointerCoords(event.clientX, event.clientY);
      if (!coords) return;
      lastMoveAtRef.current = now;
      onRemoteInput({
        type: 'mouseMoved',
        x: coords.x,
        y: coords.y,
        ...(event.buttons ? { buttons: event.buttons } : {}),
        ...(dragStart.current && event.buttons & 1 ? { button: 'left' as const } : {}),
        modifiers: eventModifiers(event),
      });
    },
    [mapPointerCoords, onRemoteInput],
  );

  const handlePointerUp = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      const coords = mapPointerCoords(event.clientX, event.clientY);
      const origin = dragStart.current;
      dragStart.current = null;
      if (!coords) return;
      // A short or slow-network drag can end between throttled move frames.
      if (
        event.button === 0 &&
        origin &&
        Math.hypot(coords.x - origin.x, coords.y - origin.y) > 3
      ) {
        onRemoteInput({
          type: 'mouseMoved',
          ...coords,
          button: 'left',
          buttons: 1,
          modifiers: eventModifiers(event),
        });
      }
      onRemoteInput({
        type: 'mouseReleased',
        x: coords.x,
        y: coords.y,
        button: pointerButtonName(event.button),
        clickCount: Math.max(1, event.detail || 1),
        modifiers: eventModifiers(event),
      });
    },
    [mapPointerCoords, onRemoteInput],
  );

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const onNativeWheel = (event: WheelEvent) => {
      const coords = mapPointerCoords(event.clientX, event.clientY);
      if (!coords) return;
      event.preventDefault();
      onRemoteInput({
        type: 'mouseWheel',
        x: coords.x,
        y: coords.y,
        deltaX: Math.round(event.deltaX),
        deltaY: Math.round(event.deltaY),
        modifiers: eventModifiers(event),
      });
    };
    viewport.addEventListener('wheel', onNativeWheel, { passive: false });
    return () => {
      viewport.removeEventListener('wheel', onNativeWheel);
    };
  }, [mapPointerCoords, onRemoteInput]);

  const handleCompositionStart = useCallback(() => {
    isComposingRef.current = true;
  }, []);

  const handleCompositionEnd = useCallback(
    (event: React.CompositionEvent<HTMLDivElement>) => {
      isComposingRef.current = false;
      const input = imeInputRef.current;
      const text = event.data || input?.value || '';
      if (input) input.value = '';
      lastCompositionRef.current = { text, at: Date.now() };
      if (!text) return;
      onRemoteInput({ type: 'insertText', text });
    },
    [onRemoteInput],
  );

  const handleImeChange = useCallback(
    (event: React.ChangeEvent<HTMLInputElement>) => {
      const nativeEvent = event.nativeEvent as InputEvent;
      if (isComposingRef.current || nativeEvent.isComposing) return;
      const text = event.currentTarget.value;
      event.currentTarget.value = '';
      if (!text) return;
      const recent = lastCompositionRef.current;
      if (
        recent &&
        recent.text === text &&
        Date.now() - recent.at < IME_TRAILING_ENTER_GUARD_MS
      ) {
        return;
      }
      onRemoteInput({ type: 'insertText', text });
    },
    [onRemoteInput],
  );

  const handlePaste = useCallback(
    (event: React.ClipboardEvent<HTMLElement>) => {
      const text = event.clipboardData?.getData('text/plain');
      if (!text) return;
      event.preventDefault();
      onRemoteInput({ type: 'insertText', text });
    },
    [onRemoteInput],
  );

  const isTrailingCompositionEnter = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Enter') return false;
    const recent = lastCompositionRef.current;
    return recent !== null && Date.now() - recent.at < IME_TRAILING_ENTER_GUARD_MS;
  }, []);

  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (
        isComposingRef.current ||
        event.nativeEvent.isComposing ||
        event.key === 'Process' ||
        event.keyCode === 229 ||
        event.key === 'Unidentified'
      ) {
        return;
      }
      if (isTrailingCompositionEnter(event)) {
        event.preventDefault();
        return;
      }
      // 允许本机 Cmd/Ctrl+V 触发浏览器原生 paste 事件，由 handlePaste 转发剪贴板文本
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'v') {
        return;
      }
      const modifiers = eventModifiers(event);
      const isPrintable =
        event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey;
      event.preventDefault();
      if (isPrintable) {
        onRemoteInput({ type: 'insertText', text: event.key });
        return;
      }
      onRemoteInput({ type: 'keyDown', key: event.key, modifiers });
    },
    [isTrailingCompositionEnter, onRemoteInput],
  );

  const handleKeyUp = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (
        isComposingRef.current ||
        event.nativeEvent.isComposing ||
        event.key === 'Process' ||
        event.keyCode === 229 ||
        event.key === 'Unidentified'
      ) {
        return;
      }
      if (isTrailingCompositionEnter(event)) {
        event.preventDefault();
        return;
      }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'v') {
        return;
      }
      const isPrintable =
        event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey;
      if (isPrintable) return;
      event.preventDefault();
      onRemoteInput({ type: 'keyUp', key: event.key, modifiers: eventModifiers(event) });
    },
    [isTrailingCompositionEnter, onRemoteInput],
  );

  return (
    <div
      ref={viewportRef}
      className="wb-browser-remote-viewport"
      role="application"
      tabIndex={0}
      aria-label={t('browser.remoteViewportHint')}
      data-wb-browser-remote-viewport
      onFocus={handleViewportFocus}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onCompositionStart={handleCompositionStart}
      onCompositionEnd={handleCompositionEnd}
      onKeyDown={handleKeyDown}
      onKeyUp={handleKeyUp}
      onPaste={handlePaste}
      onContextMenu={(event) => event.preventDefault()}
    >
      <input
        ref={imeInputRef}
        type="text"
        className="wb-browser-ime-input"
        style={{ left: `${imeAnchor.left}px`, top: `${imeAnchor.top}px` }}
        aria-label={t('browser.remoteViewportHint')}
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="off"
        spellCheck={false}
        tabIndex={-1}
        onChange={handleImeChange}
        onPaste={handlePaste}
      />
      {frame ? (
        <canvas
          ref={canvasRef}
          width={frame.width}
          height={frame.height}
          className="wb-browser-remote-canvas wb-browser-remote-image"
          aria-label={t('browser.remoteViewportHint')}
          data-wb-browser-remote-canvas
        />
      ) : (
        <div className="wb-browser-remote-placeholder" role="status">
          <Globe size={24} weight="duotone" aria-hidden className="wb-browser-empty-icon" />
          <span className="wb-browser-empty-title">{t('browser.remoteConnecting')}</span>
        </div>
      )}
    </div>
  );
};

export interface RemoteScreencastBridgeOptions {
  session: {
    sessionId: string | null;
    activeTabId: string | null;
    currentUrl: string;
    sendRemoteInput: (event: BrowserRemoteInputEvent) => Promise<void>;
    reconnectRemote: () => Promise<void>;
  };
  hostMode: BrowserSurfaceHostMode | null;
  documentRevision: number;
  pageGenerationRef: React.MutableRefObject<number>;
}

export function useRemoteScreencastBridge({
  session,
  hostMode,
  documentRevision,
  pageGenerationRef,
}: RemoteScreencastBridgeOptions) {
  const { t } = useTranslation('workbench');
  const [reconnectingRemote, setReconnectingRemote] = useState(false);

  // The host verifies a press before dispatch. Keep drag moves and release
  // behind that check, discard rejected gestures and never replay on a new tab.
  const pointerSequenceRef = useRef<{
    pending: Promise<boolean>;
    isCurrent: () => boolean;
  } | null>(null);

  const handleRemoteInput = useCallback(
    (event: BrowserRemoteInputEvent) => {
      if (event.type === 'mousePressed') {
        const { sessionId, activeTabId, currentUrl } = session;
        const generation = pageGenerationRef.current;
        pointerSequenceRef.current = {
          pending: session.sendRemoteInput(event).then(
            () => true,
            () => false,
          ),
          isCurrent: () => {
            const live = useBrowserSessionStore.getState();
            return (
              generation === pageGenerationRef.current &&
              live.sessionId === sessionId &&
              live.activeTabId === activeTabId &&
              live.currentUrl === currentUrl &&
              live.documentRevision === documentRevision
            );
          },
        };
        return;
      }
      const gesture = pointerSequenceRef.current;
      if (gesture && (event.type === 'mouseMoved' || event.type === 'mouseReleased')) {
        gesture.pending = gesture.pending.then(async (allowed) => {
          if (!allowed || !gesture.isCurrent()) return false;
          return session.sendRemoteInput(event).then(
            () => true,
            () => false,
          );
        });
        if (event.type === 'mouseReleased') pointerSequenceRef.current = null;
        return;
      }
      void session.sendRemoteInput(event).catch(() => undefined);
    },
    [documentRevision, pageGenerationRef, session],
  );

  const handleRemoteFrameAck = useCallback(
    (frame: BrowserScreencastFrame) => {
      if (!session.sessionId) return;
      void browserApi.ackScreencastFrame(
        session.sessionId,
        frame.timestamp,
        frame.sessionId,
        frame.frameSeq,
      );
    },
    [session.sessionId],
  );

  const handleRemoteViewportResize = useCallback(
    (width: number, height: number) => {
      if (!session.sessionId || hostMode !== 'remote') return;
      void browserApi
        .setSurfaceBounds(
          session.sessionId,
          {
            x: 0,
            y: 0,
            width,
            height,
            viewportWidth: width,
            viewportHeight: height,
          },
          nextSurfaceSequence(),
        )
        .catch(() => undefined);
    },
    [hostMode, session.sessionId],
  );

  const handleReconnectRemote = useCallback(() => {
    if (reconnectingRemote || !session.sessionId) return;
    setReconnectingRemote(true);
    void session
      .reconnectRemote()
      .then(() => {
        showGlobalNotification(
          'success',
          t('browser.remoteReconnected', { defaultValue: '已重新连接远程浏览器' }),
        );
      })
      .catch((err: unknown) => {
        showGlobalNotification('error', getErrorMessage(err));
      })
      .finally(() => {
        setReconnectingRemote(false);
      });
  }, [reconnectingRemote, session, t]);

  return {
    reconnectingRemote,
    handleRemoteInput,
    handleRemoteFrameAck,
    handleRemoteViewportResize,
    handleReconnectRemote,
  };
}
