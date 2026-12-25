/**
 * useRemoteScreencastBridge — stateful remote CDP screencast bridge hook.
 *
 * Keeps gesture-verified pointer sequencing, screencast frame acknowledgements,
 * viewport resize bounds syncing, and reconnect workflows decoupled from the
 * purely presentational `RemoteScreencastViewport` canvas component.
 */
import type React from 'react';
import { useCallback, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { getErrorMessage } from '@/utils/errorUtils';
import {
  browserApi,
  useBrowserSessionStore,
  type BrowserRemoteInputEvent,
  type BrowserScreencastFrame,
  type BrowserSurfaceHostMode,
} from '@/features/browser';
import { nextSurfaceSequence } from './domSurfaceOcclusion';

export interface RemoteScreencastBridgeOptions {
  sessionId: string | null;
  activeTabId: string | null;
  currentUrl: string;
  sendRemoteInput: (event: BrowserRemoteInputEvent) => Promise<void>;
  reconnectRemote: () => Promise<void>;
  hostMode: BrowserSurfaceHostMode | null;
  documentRevision: number;
  pageGenerationRef: React.RefObject<number>;
}

export function useRemoteScreencastBridge({
  sessionId,
  activeTabId,
  currentUrl,
  sendRemoteInput,
  reconnectRemote,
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
        const generation = pageGenerationRef.current;
        pointerSequenceRef.current = {
          pending: sendRemoteInput(event).then(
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
          return sendRemoteInput(event).then(
            () => true,
            () => false,
          );
        });
        if (event.type === 'mouseReleased') pointerSequenceRef.current = null;
        return;
      }
      void sendRemoteInput(event).catch(() => undefined);
    },
    [activeTabId, currentUrl, documentRevision, pageGenerationRef, sendRemoteInput, sessionId],
  );

  const handleRemoteFrameAck = useCallback(
    (frame: BrowserScreencastFrame) => {
      if (!sessionId) return;
      void browserApi.ackScreencastFrame(
        sessionId,
        frame.timestamp,
        frame.sessionId,
        frame.frameSeq,
      );
    },
    [sessionId],
  );

  const handleRemoteViewportResize = useCallback(
    (width: number, height: number) => {
      if (!sessionId || hostMode !== 'remote') return;
      void browserApi
        .setSurfaceBounds(
          sessionId,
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
    [hostMode, sessionId],
  );

  const handleReconnectRemote = useCallback(() => {
    if (reconnectingRemote || !sessionId) return;
    setReconnectingRemote(true);
    void reconnectRemote()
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
  }, [reconnectRemote, reconnectingRemote, sessionId, t]);

  return {
    reconnectingRemote,
    handleRemoteInput,
    handleRemoteFrameAck,
    handleRemoteViewportResize,
    handleReconnectRemote,
  };
}
