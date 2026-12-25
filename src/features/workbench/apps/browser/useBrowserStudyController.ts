/**
 * useBrowserStudyController — headless study & capture controller hook.
 *
 * Composes `useBrowserContextActions` and `useBrowserVideoCompanion`, and owns:
 * - Page generation staleness guard (region picker / snapshot / video reset)
 * - Frozen-frame region picker capture, resolve, note/flashcard/AI handoff
 * - Extract content, save page to VFS, BibTeX copy, paper PDF auto-fetch & import
 * - Local/intranet origin authorization grant workflow
 * - Idle viewport snapshot caching for zero-flicker embedded occlusion standin
 */
import type React from 'react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { useEventRegistry } from '@/hooks/useEventRegistry';
import { enqueueBrowserChatHandoff } from '@/shared/browserChatHandoff';
import { copyTextToClipboard } from '@/utils/clipboardUtils';
import { getErrorMessage } from '@/utils/errorUtils';
import {
  browserApi,
  useBrowserSessionStore,
  type BrowserLocalAccessScope,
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
import {
  BROWSER_LEARNING_ASK_AI_EVENT,
  ensureChatSurfaceOpenForHandoff,
  parseContextMenuLearningPayload,
  useBrowserContextActions,
} from './useBrowserContextActions';
import { useBrowserVideoCompanion } from './useBrowserVideoCompanion';

export { BROWSER_LEARNING_ASK_AI_EVENT, parseContextMenuLearningPayload };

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

export interface BrowserStudySessionSlice {
  sessionId: string | null;
  activeTabId: string | null;
  currentUrl: string;
  title: string;
  loading: boolean;
  screencastFrame: BrowserScreencastFrame | null;
  navigate: (url: string, opts?: { forceUserControl?: boolean }) => Promise<void>;
  reload: () => Promise<void>;
  clearError: () => void;
}

export interface BrowserStudyControllerOptions {
  windowId: string;
  session: BrowserStudySessionSlice;
  hostMode: BrowserSurfaceHostMode | null;
  domOccluded: boolean;
  browserOverlayOpen: boolean;
  gatesDisabled: boolean;
  isActive: boolean;
  isVisible: boolean;
  activeWindowRef: React.RefObject<boolean>;
  pageGenerationRef: React.MutableRefObject<number>;
  regionPickerState: RegionPickerState;
  setRegionPickerState: React.Dispatch<React.SetStateAction<RegionPickerState>>;
}

export function useBrowserStudyController({
  windowId,
  session,
  hostMode,
  domOccluded,
  browserOverlayOpen,
  gatesDisabled,
  isActive,
  isVisible,
  activeWindowRef,
  pageGenerationRef,
  regionPickerState,
  setRegionPickerState,
}: BrowserStudyControllerOptions) {
  const { t } = useTranslation('workbench');

  const pendingDownloadNotice = useBrowserSessionStore((s) => s.pendingDownloadNotice);
  const dismissDownloadNotice = useBrowserSessionStore((s) => s.dismissDownloadNotice);
  const pendingLocalOriginPrompt = useBrowserSessionStore((s) => s.pendingLocalOriginPrompt);
  const dismissLocalOriginPrompt = useBrowserSessionStore((s) => s.dismissLocalOriginPrompt);
  const setActiveVideo = useBrowserSessionStore((s) => s.setActiveVideo);
  const setCachedSurfaceSnapshotUrl = useBrowserSessionStore(
    (s) => s.setCachedSurfaceSnapshotUrl,
  );

  const [capturingRegion, setCapturingRegion] = useState(false);
  const [extracting, setExtracting] = useState(false);
  const [savingPage, setSavingPage] = useState(false);
  const [importingDownload, setImportingDownload] = useState(false);
  const [grantingLocalAccess, setGrantingLocalAccess] = useState(false);

  const autoImportPdfPendingRef = useRef<{
    sessionId: string;
    tabId: string | null;
    url: string;
    previousId?: string;
  } | null>(null);

  useLayoutEffect(() => {
    // Frozen pixels and live region metadata must come from the same page.
    // The URL alone is insufficient when two tabs show the same lesson.
    if (pageGenerationRef.current > 0) {
      setRegionPickerState((prev) =>
        prev.open ? { ...prev, open: false, imageDataUrl: null } : prev,
      );
      setCapturingRegion(false);
      setCachedSurfaceSnapshotUrl(null);
      setActiveVideo(null);
    }
    return () => {
      pageGenerationRef.current += 1;
    };
  }, [
    pageGenerationRef,
    session.activeTabId,
    session.currentUrl,
    session.sessionId,
    setActiveVideo,
    setCachedSurfaceSnapshotUrl,
    setRegionPickerState,
  ]);

  useBrowserContextActions({
    windowId,
    sessionId: session.sessionId,
    currentUrl: session.currentUrl,
    title: session.title,
    gatesDisabled,
  });

  const videoCompanion = useBrowserVideoCompanion({
    sessionId: session.sessionId,
    activeTabId: session.activeTabId,
    currentUrl: session.currentUrl,
    title: session.title,
    loading: session.loading,
    gatesDisabled,
    isVisible,
    activeWindowRef,
    pageGenerationRef,
  });

  const handleExtractContent = useCallback(() => {
    if (gatesDisabled || session.loading || !session.sessionId || extracting) return;
    const page = pageGenerationRef.current;
    setExtracting(true);
    void browserApi
      .extractContent(session.sessionId)
      .then(async (result) => {
        if (page !== pageGenerationRef.current) return;
        if (!result.markdown.trim()) throw new Error(t('common:empty'));
        const copied = await copyTextToClipboard(result.markdown);
        if (!copied) {
          throw new Error('Clipboard copy failed');
        }
        showGlobalNotification(
          'success',
          result.truncated
            ? t('browser.extractSuccessTruncated', {
                defaultValue: '已复制网页正文（内容较长已节选）',
              })
            : t('browser.extractSuccess'),
        );
      })
      .catch((err: unknown) => {
        showGlobalNotification(
          'error',
          t('browser.extractFailed', { error: getErrorMessage(err) }),
        );
      })
      .finally(() => {
        setExtracting(false);
      });
  }, [extracting, gatesDisabled, pageGenerationRef, session.loading, session.sessionId, t]);

  const copyBibtexWithNotification = useCallback(
    (bibtex: string) => {
      void copyTextToClipboard(bibtex).then((copied) => {
        showGlobalNotification(
          copied ? 'success' : 'error',
          copied
            ? t('browser.copyBibtexSuccess', { defaultValue: '已复制 BibTeX 引用' })
            : t('browser.copyBibtexFailed', { defaultValue: '复制 BibTeX 失败' }),
        );
      });
    },
    [t],
  );

  const handleSavePage = useCallback(() => {
    if (gatesDisabled || session.loading || !session.sessionId || savingPage) return;
    const sessionId = session.sessionId;
    const page = pageGenerationRef.current;
    setSavingPage(true);
    void browserApi
      .savePageToVfs(sessionId, undefined, () => page === pageGenerationRef.current)
      .then((result) => {
        if (!result.ok) {
          throw new Error(
            result.error ||
              t('browser.savePageFailedGeneric', { defaultValue: '未能保存当前网页' }),
          );
        }
        const message = result.path
          ? t('browser.savePageSuccessWithPath', {
              path: result.path,
              defaultValue: '已存入学习空间：{{path}}',
            })
          : t('browser.savePageSuccess', { defaultValue: '已存入学习空间' });
        const pdfUrl = result.pdfUrl?.trim();
        const bibtex = result.bibtex?.trim();
        if (pdfUrl && /^https?:\/\//i.test(pdfUrl)) {
          const downloadTriggerUrl = pdfUrl.includes('#')
            ? `${pdfUrl}&__ds_download=1`
            : `${pdfUrl}#__ds_download=1`;
          showGlobalNotification('success', message, undefined, {
            action: {
              label: t('browser.fetchPaperPdf', { defaultValue: '拉取论文 PDF' }),
              onClick: () => {
                if (page !== pageGenerationRef.current) {
                  showGlobalNotification('warning', t('common:cancelled'));
                  return;
                }
                const request = {
                  sessionId,
                  tabId: session.activeTabId,
                  url: pdfUrl.split('#')[0]!,
                  previousId: useBrowserSessionStore.getState().pendingDownloadNotice?.downloadId,
                };
                autoImportPdfPendingRef.current = request;
                showGlobalNotification(
                  'info',
                  t('browser.fetchingPaperPdf', { defaultValue: '正在拉取论文 PDF…' }),
                );
                void session
                  .navigate(downloadTriggerUrl, { forceUserControl: true })
                  .catch((err: unknown) => {
                    if (autoImportPdfPendingRef.current === request) {
                      autoImportPdfPendingRef.current = null;
                    }
                    showGlobalNotification('error', getErrorMessage(err));
                  });
              },
            },
          });
          if (bibtex) {
            showGlobalNotification(
              'info',
              t('browser.bibtexReadyHint', { defaultValue: '已同时提取论文引用信息' }),
              undefined,
              {
                action: {
                  label: t('browser.copyBibtex', { defaultValue: '复制 BibTeX' }),
                  onClick: () => copyBibtexWithNotification(bibtex),
                },
              },
            );
          }
        } else if (bibtex) {
          showGlobalNotification('success', message, undefined, {
            action: {
              label: t('browser.copyBibtex', { defaultValue: '复制 BibTeX' }),
              onClick: () => copyBibtexWithNotification(bibtex),
            },
          });
        } else {
          showGlobalNotification('success', message);
        }
      })
      .catch((err: unknown) => {
        showGlobalNotification(
          'error',
          t('browser.savePageFailed', {
            error: getErrorMessage(err),
            defaultValue: '存入学习空间失败：{{error}}',
          }),
        );
      })
      .finally(() => {
        setSavingPage(false);
      });
  }, [copyBibtexWithNotification, gatesDisabled, pageGenerationRef, savingPage, session, t]);

  const handleImportDownload = useCallback(() => {
    const notice = pendingDownloadNotice;
    if (gatesDisabled || !notice || importingDownload) return;
    setImportingDownload(true);
    void browserApi
      .importDownloadToVfs(notice.downloadId)
      .then((result) => {
        if (!result.ok) {
          throw new Error(
            result.error ||
              t('browser.importDownloadFailedGeneric', { defaultValue: '未能导入已下载文档' }),
          );
        }
        if (useBrowserSessionStore.getState().pendingDownloadNotice === notice) {
          dismissDownloadNotice();
        }
        showGlobalNotification(
          'success',
          result.path
            ? t('browser.importDownloadSuccessWithPath', {
                filename: notice.filename,
                path: result.path,
                defaultValue: '已导入学习空间：{{path}}',
              })
            : t('browser.importDownloadSuccess', {
                filename: notice.filename,
                defaultValue: '已将 {{filename}} 存入学习空间',
              }),
        );
      })
      .catch((err: unknown) => {
        showGlobalNotification(
          'error',
          t('browser.importDownloadFailed', {
            error: getErrorMessage(err),
            defaultValue: '导入学习空间失败：{{error}}',
          }),
        );
      })
      .finally(() => {
        setImportingDownload(false);
      });
  }, [dismissDownloadNotice, gatesDisabled, importingDownload, pendingDownloadNotice, t]);

  const handleGrantLocalOrigin = useCallback(
    (scope: BrowserLocalAccessScope) => {
      const prompt = pendingLocalOriginPrompt;
      if (!prompt || grantingLocalAccess) return;
      setGrantingLocalAccess(true);
      void browserApi
        .grantLocalAccess(prompt.origin, scope)
        .then(async (result) => {
          if (!result.ok) {
            throw new Error(
              result.error ||
                t('browser.localAccess.grantFailedGeneric', { defaultValue: '本地访问授权失败' }),
            );
          }
          if (useBrowserSessionStore.getState().pendingLocalOriginPrompt !== prompt) return;
          dismissLocalOriginPrompt();
          session.clearError();
          showGlobalNotification(
            'success',
            scope === 'session'
              ? t('browser.localAccess.grantedSession', {
                  origin: prompt.origin,
                  defaultValue: '已在本次会话允许访问 {{origin}}',
                })
              : t('browser.localAccess.grantedOnce', {
                  origin: prompt.origin,
                  defaultValue: '已允许本次访问 {{origin}}',
                }),
          );
          if (prompt.url) {
            await session.navigate(prompt.url, { forceUserControl: true }).catch(() => undefined);
          } else {
            await session.reload().catch(() => undefined);
          }
        })
        .catch((err: unknown) => {
          showGlobalNotification(
            'error',
            t('browser.localAccess.grantFailed', {
              error: getErrorMessage(err),
              defaultValue: '授权失败：{{error}}',
            }),
          );
        })
        .finally(() => {
          setGrantingLocalAccess(false);
        });
    },
    [dismissLocalOriginPrompt, grantingLocalAccess, pendingLocalOriginPrompt, session, t],
  );

  const handleStartRegionPicker = useCallback(() => {
    if (gatesDisabled || !session.sessionId || capturingRegion || regionPickerState.open) return;
    if (hostMode === 'remote' && session.screencastFrame) {
      const frame = session.screencastFrame;
      setRegionPickerState({
        open: true,
        imageDataUrl: `data:${frame.mimeType};base64,${frame.data}`,
        width: frame.width,
        height: frame.height,
      });
      return;
    }
    const generation = pageGenerationRef.current;
    setCapturingRegion(true);
    void browserApi
      .captureViewportSnapshot(session.sessionId)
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
    session.screencastFrame,
    session.sessionId,
    setCachedSurfaceSnapshotUrl,
    setRegionPickerState,
    t,
  ]);

  const handleResolveRegionCapture = useCallback(
    async (rect: BrowserPointPromptRect) => {
      if (!session.sessionId) return null;
      return browserApi.captureRegion(session.sessionId, rect);
    },
    [session.sessionId],
  );

  const handleRegionSaveToNote = useCallback(
    async (payload: BrowserPointPromptPayload): Promise<boolean> => {
      const res = await saveBrowserExcerptAsNote({
        semanticMarkdown: payload.semanticMarkdown,
        rawTexList: payload.rawTexList,
        imageDataUrl: payload.imageDataUrl,
        pageUrl: payload.pageUrl || session.currentUrl,
        pageTitle: payload.pageTitle || session.title,
      });
      return res.ok;
    },
    [session.currentUrl, session.title],
  );

  const handleRegionCreateFlashcard = useCallback(
    (payload: BrowserPointPromptPayload) =>
      createBrowserFlashcardAndEnqueue({
        semanticMarkdown: payload.semanticMarkdown,
        rawTexList: payload.rawTexList,
        imageDataUrl: payload.imageDataUrl,
        pageUrl: payload.pageUrl || session.currentUrl,
        pageTitle: payload.pageTitle || session.title,
      }),
    [session.currentUrl, session.title],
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
        browserSessionId: session.sessionId,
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
    [session.sessionId, setRegionPickerState, t],
  );

  // 当「拉取论文 PDF」触发 PDF 下载完成时，自动导入学习空间
  useEffect(() => {
    const request = autoImportPdfPendingRef.current;
    if (!request) return;
    if (session.sessionId !== request.sessionId || session.activeTabId !== request.tabId) {
      autoImportPdfPendingRef.current = null;
      return;
    }
    if (
      importingDownload ||
      !pendingDownloadNotice ||
      pendingDownloadNotice.downloadId === request.previousId
    ) {
      return;
    }
    if (
      pendingDownloadNotice.extension === '.pdf' &&
      pendingDownloadNotice.url?.split('#')[0] === request.url
    ) {
      autoImportPdfPendingRef.current = null;
      handleImportDownload();
    }
  }, [
    handleImportDownload,
    importingDownload,
    pendingDownloadNotice,
    session.activeTabId,
    session.sessionId,
  ]);

  // 页面稳定后在浏览器空闲期缓存视口静帧，供模态框/浮层遮挡时零闪烁替身显示
  useEffect(() => {
    if (
      gatesDisabled ||
      !session.sessionId ||
      session.loading ||
      hostMode !== 'embedded' ||
      browserOverlayOpen ||
      domOccluded ||
      typeof window === 'undefined' ||
      typeof window.requestIdleCallback !== 'function'
    ) {
      return undefined;
    }
    const targetSessionId = session.sessionId;
    let cancelled = false;
    const idleId = window.requestIdleCallback(
      () => {
        void browserApi
          .captureViewportSnapshot(targetSessionId)
          .then((shot) => {
            if (!cancelled && shot.ok && shot.dataUrl) {
              setCachedSurfaceSnapshotUrl(shot.dataUrl);
            }
          })
          .catch(() => undefined);
      },
      { timeout: 800 },
    );
    return () => {
      cancelled = true;
      if (typeof window.cancelIdleCallback === 'function') {
        window.cancelIdleCallback(idleId);
      }
    };
  }, [
    browserOverlayOpen,
    domOccluded,
    gatesDisabled,
    hostMode,
    session.activeTabId,
    session.currentUrl,
    session.loading,
    session.sessionId,
    setCachedSurfaceSnapshotUrl,
  ]);

  useEventRegistry(
    isActive && !gatesDisabled && Boolean(session.sessionId)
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
    [gatesDisabled, handleStartRegionPicker, isActive, session.sessionId],
  );

  return {
    capturingRegion,
    extracting,
    savingPage,
    importingDownload,
    grantingLocalAccess,
    capturingVideoMoment: videoCompanion.capturingVideoMoment,
    handleExtractContent,
    handleSavePage,
    handleImportDownload,
    handleGrantLocalOrigin,
    handleStartRegionPicker,
    handleResolveRegionCapture,
    handleRegionSaveToNote,
    handleRegionCreateFlashcard,
    handleCancelRegionPicker,
    handleConfirmRegionPicker,
    handleCaptureVideoMoment: videoCompanion.handleCaptureVideoMoment,
    handleSetVideoPlaybackRate: videoCompanion.handleSetVideoPlaybackRate,
  };
}
