/**
 * useBrowserRegionPicker — frozen-frame capture, region crop/resolve,
 * note/flashcard/chat handoff, page-change staleness reset, and Cmd/Ctrl+Shift+C
 * shortcut registration for browser region picking.
 */
import type React from 'react';
import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { useEventRegistry } from '@/hooks/useEventRegistry';
import { enqueueBrowserChatHandoff } from '@/shared/browserChatHandoff';
import { getErrorMessage } from '@/utils/errorUtils';
import {
  browserApi,
  useBrowserSessionStore,
  type BrowserScreencastFrame,
  type BrowserSurfaceHostMode,
} from '@/features/browser';
import type {
  BrowserPointPromptPayload,
  BrowserPointPromptRect,
} from './BrowserRegionPickerOverlay';
import {
  createBrowserFlashcardAndEnqueue,
  saveBrowserExcerptAsNote,
} from './browserStudyActions';
import { ensureChatSurfaceOpenForHandoff } from './useBrowserContextActions';

export interface RegionPickerState {
  open: boolean;
  imageDataUrl: string | null;
  width: number;
  height: number;
}

export const INITIAL_REGION_PICKER_STATE: RegionPickerState = {
  open: false,
  imageDataUrl: null,
  width: 1280,
  height: 720,
};

export interface BrowserRegionPickerOptions {
  sessionId: string | null;
  activeTabId: string | null;
  currentUrl: string;
  title: string;
  screencastFrame: BrowserScreencastFrame | null;
  hostMode: BrowserSurfaceHostMode | null;
  gatesDisabled: boolean;
  isActive: boolean;
  pageGenerationRef: React.RefObject<number>;
  regionPickerState: RegionPickerState;
  setRegionPickerState: React.Dispatch<React.SetStateAction<RegionPickerState>>;
}

export function useBrowserRegionPicker({
  sessionId,
  activeTabId,
  currentUrl,
  title,
  screencastFrame,
  hostMode,
  gatesDisabled,
  isActive,
  pageGenerationRef,
  regionPickerState,
  setRegionPickerState,
}: BrowserRegionPickerOptions) {
  const { t } = useTranslation('workbench');
  const setCachedSurfaceSnapshotUrl = useBrowserSessionStore(
    (s) => s.setCachedSurfaceSnapshotUrl,
  );
  const [capturingRegion, setCapturingRegion] = useState(false);

  const pageKey = `${sessionId ?? ''}\0${activeTabId ?? ''}\0${currentUrl}`;
  const prevPageKeyRef = useRef(pageKey);
  useLayoutEffect(() => {
    if (prevPageKeyRef.current !== pageKey) {
      prevPageKeyRef.current = pageKey;
      setRegionPickerState((prev) =>
        prev.open ? { ...prev, open: false, imageDataUrl: null } : prev,
      );
      setCapturingRegion(false);
    }
  }, [pageKey, setRegionPickerState]);

  const handleStartRegionPicker = useCallback(() => {
    if (gatesDisabled || !sessionId || capturingRegion || regionPickerState.open) return;
    if (hostMode === 'remote' && screencastFrame) {
      setRegionPickerState({
        open: true,
        imageDataUrl: `data:${screencastFrame.mimeType};base64,${screencastFrame.data}`,
        width: screencastFrame.width,
        height: screencastFrame.height,
      });
      return;
    }
    const generation = pageGenerationRef.current;
    setCapturingRegion(true);
    void browserApi
      .captureViewportSnapshot(sessionId)
      .then((shot) => {
        if (generation !== pageGenerationRef.current) return;
        if (!shot.ok || !shot.dataUrl) {
          throw new Error(
            t('browser.regionPicker.captureUnavailable', {
              defaultValue: '当前页面暂无法截取静帧',
            }),
          );
        }
        setCachedSurfaceSnapshotUrl(shot.dataUrl);
        setRegionPickerState({
          open: true,
          imageDataUrl: shot.dataUrl,
          width: shot.width,
          height: shot.height,
        });
      })
      .catch((err: unknown) => {
        if (generation === pageGenerationRef.current) {
          showGlobalNotification('error', getErrorMessage(err));
        }
      })
      .finally(() => {
        if (generation === pageGenerationRef.current) setCapturingRegion(false);
      });
  }, [
    capturingRegion,
    gatesDisabled,
    hostMode,
    pageGenerationRef,
    regionPickerState.open,
    screencastFrame,
    sessionId,
    setCachedSurfaceSnapshotUrl,
    setRegionPickerState,
    t,
  ]);

  const handleResolveRegionCapture = useCallback(
    async (rect: BrowserPointPromptRect) => {
      if (!sessionId) return null;
      return browserApi.captureRegion(sessionId, rect);
    },
    [sessionId],
  );

  const handleRegionSaveToNote = useCallback(
    async (payload: BrowserPointPromptPayload): Promise<boolean> => {
      const res = await saveBrowserExcerptAsNote({
        semanticMarkdown: payload.semanticMarkdown,
        rawTexList: payload.rawTexList,
        imageDataUrl: payload.imageDataUrl,
        pageUrl: payload.pageUrl || currentUrl,
        pageTitle: payload.pageTitle || title,
      });
      return res.ok;
    },
    [currentUrl, title],
  );

  const handleRegionCreateFlashcard = useCallback(
    (payload: BrowserPointPromptPayload) =>
      createBrowserFlashcardAndEnqueue({
        semanticMarkdown: payload.semanticMarkdown,
        rawTexList: payload.rawTexList,
        imageDataUrl: payload.imageDataUrl,
        pageUrl: payload.pageUrl || currentUrl,
        pageTitle: payload.pageTitle || title,
      }),
    [currentUrl, title],
  );

  const handleCancelRegionPicker = useCallback(() => {
    setRegionPickerState((prev) => ({ ...prev, open: false }));
  }, [setRegionPickerState]);

  const handleConfirmRegionPicker = useCallback(
    (payload: BrowserPointPromptPayload, alreadyAcknowledged: boolean) => {
      setRegionPickerState((prev) => ({ ...prev, open: false }));
      if (alreadyAcknowledged) {
        showGlobalNotification(
          'success',
          t('browser.regionPicker.sentSuccess', { defaultValue: '已将选区发送到对话' }),
        );
        return;
      }

      // 对话输入栏尚未挂载（冷启动/懒加载）时写入持久化待消费队列并唤起对话界面，
      // 由 useBrowserInputBridge 挂载后幂等排空并回执通知，彻底清零盲猜挂载延时重试。
      enqueueBrowserChatHandoff({
        handoffId: payload.handoffId,
        kind: 'point_prompt',
        browserSessionId: sessionId,
        selectionKind: payload.kind,
        pageUrl: payload.pageUrl,
        pageTitle: payload.pageTitle,
        rect: payload.rect,
        imageDataUrl: payload.imageDataUrl,
        viewportWidth: payload.viewportWidth,
        viewportHeight: payload.viewportHeight,
        capturedAt: payload.capturedAt,
        ...(payload.semanticMarkdown ? { semanticMarkdown: payload.semanticMarkdown } : {}),
        ...(payload.rawTexList ? { rawTexList: payload.rawTexList } : {}),
        ...(payload.codeBlocks ? { codeBlocks: payload.codeBlocks } : {}),
        ...(payload.nodeSummary !== undefined ? { nodeSummary: payload.nodeSummary } : {}),
        onConsumed: () => {
          showGlobalNotification(
            'success',
            t('browser.regionPicker.sentSuccess', { defaultValue: '已将选区发送到对话' }),
          );
        },
      });
      ensureChatSurfaceOpenForHandoff();
    },
    [sessionId, setRegionPickerState, t],
  );

  useEventRegistry(
    isActive && !gatesDisabled && Boolean(sessionId)
      ? [
          {
            target: 'window',
            type: 'keydown',
            listener: (rawEvent) => {
              const event = rawEvent as KeyboardEvent;
              if (event.isComposing || event.keyCode === 229) return;
              if (
                (event.metaKey || event.ctrlKey) &&
                event.shiftKey &&
                event.key.toLowerCase() === 'c'
              ) {
                event.preventDefault();
                handleStartRegionPicker();
              }
            },
          },
        ]
      : [],
    [gatesDisabled, handleStartRegionPicker, isActive, sessionId],
  );

  return {
    capturingRegion,
    handleStartRegionPicker,
    handleResolveRegionCapture,
    handleRegionSaveToNote,
    handleRegionCreateFlashcard,
    handleCancelRegionPicker,
    handleConfirmRegionPicker,
  };
}
