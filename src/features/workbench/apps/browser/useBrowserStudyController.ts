/**
 * useBrowserStudyController — headless study & content-capture controller hook.
 *
 * Composes `useBrowserContextActions` and `useBrowserVideoCompanion`, and owns:
 * - Extract page markdown to clipboard
 * - Save page to VFS, BibTeX copy, and paper PDF auto-fetch & import
 * - Completed download import to VFS
 */
import type React from 'react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { copyTextToClipboard } from '@/utils/clipboardUtils';
import { getErrorMessage } from '@/utils/errorUtils';
import { browserApi, useBrowserSessionStore } from '@/features/browser';
import {
  BROWSER_LEARNING_ASK_AI_EVENT,
  parseContextMenuLearningPayload,
  useBrowserContextActions,
} from './useBrowserContextActions';
import { useBrowserVideoCompanion } from './useBrowserVideoCompanion';

export { BROWSER_LEARNING_ASK_AI_EVENT, parseContextMenuLearningPayload };

export interface BrowserStudyControllerOptions {
  windowId: string;
  sessionId: string | null;
  activeTabId: string | null;
  currentUrl: string;
  title: string;
  loading: boolean;
  navigate: (url: string, opts?: { forceUserControl?: boolean }) => Promise<void>;
  gatesDisabled: boolean;
  isVisible: boolean;
  activeWindowRef: React.RefObject<boolean>;
  pageGenerationRef: React.RefObject<number>;
}

export function useBrowserStudyController({
  windowId,
  sessionId,
  activeTabId,
  currentUrl,
  title,
  loading,
  navigate,
  gatesDisabled,
  isVisible,
  activeWindowRef,
  pageGenerationRef,
}: BrowserStudyControllerOptions) {
  const { t } = useTranslation('workbench');

  const pendingDownloadNotice = useBrowserSessionStore((s) => s.pendingDownloadNotice);
  const dismissDownloadNotice = useBrowserSessionStore((s) => s.dismissDownloadNotice);

  const [extracting, setExtracting] = useState(false);
  const [savingPage, setSavingPage] = useState(false);
  const [importingDownload, setImportingDownload] = useState(false);

  const autoImportPdfPendingRef = useRef<{
    sessionId: string;
    tabId: string | null;
    sourceUrl: string;
    url: string;
    requestedAt: number;
    previousId?: string;
  } | null>(null);

  useBrowserContextActions({
    windowId,
    sessionId,
    currentUrl,
    title,
    gatesDisabled,
  });

  const videoCompanion = useBrowserVideoCompanion({
    sessionId,
    activeTabId,
    currentUrl,
    title,
    loading,
    gatesDisabled,
    isVisible,
    activeWindowRef,
    pageGenerationRef,
  });

  const handleExtractContent = useCallback(() => {
    if (gatesDisabled || loading || !sessionId || extracting) return;
    const page = pageGenerationRef.current;
    setExtracting(true);
    void browserApi
      .extractContent(sessionId)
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
  }, [extracting, gatesDisabled, loading, pageGenerationRef, sessionId, t]);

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
    if (gatesDisabled || loading || !sessionId || savingPage) return;
    const targetSessionId = sessionId;
    const page = pageGenerationRef.current;
    setSavingPage(true);
    void browserApi
      .savePageToVfs(targetSessionId, undefined, () => page === pageGenerationRef.current)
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
                if (page !== pageGenerationRef.current || !activeWindowRef.current) {
                  showGlobalNotification('warning', t('common:cancelled'));
                  return;
                }
                const request = {
                  sessionId: targetSessionId,
                  tabId: activeTabId,
                  sourceUrl: currentUrl,
                  url: pdfUrl.split('#')[0]!,
                  requestedAt: Date.now(),
                  previousId: useBrowserSessionStore.getState().pendingDownloadNotice?.downloadId,
                };
                autoImportPdfPendingRef.current = request;
                showGlobalNotification(
                  'info',
                  t('browser.fetchingPaperPdf', { defaultValue: '正在拉取论文 PDF…' }),
                );
                void navigate(downloadTriggerUrl, { forceUserControl: true }).catch(
                  (err: unknown) => {
                    if (autoImportPdfPendingRef.current === request) {
                      autoImportPdfPendingRef.current = null;
                    }
                    showGlobalNotification('error', getErrorMessage(err));
                  },
                );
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
  }, [
    activeTabId,
    activeWindowRef,
    copyBibtexWithNotification,
    currentUrl,
    gatesDisabled,
    loading,
    navigate,
    pageGenerationRef,
    savingPage,
    sessionId,
    t,
  ]);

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

  // Focus is held in a ref. Recheck on each commit, including a focus-only update.
  useLayoutEffect(() => {
    const request = autoImportPdfPendingRef.current;
    if (!request) return;
    if (sessionId !== request.sessionId || activeTabId !== request.tabId || !activeWindowRef.current || gatesDisabled ||
        (currentUrl !== request.sourceUrl && currentUrl.split('#')[0] !== request.url)) {
      autoImportPdfPendingRef.current = null;
    }
  });

  // 当「拉取论文 PDF」触发 PDF 下载完成时，自动导入学习空间
  useEffect(() => {
    const request = autoImportPdfPendingRef.current;
    if (
      !request ||
      importingDownload ||
      !pendingDownloadNotice ||
      pendingDownloadNotice.downloadId === request.previousId ||
      pendingDownloadNotice.extension !== '.pdf' ||
      pendingDownloadNotice.browserSessionId !== request.sessionId ||
      (pendingDownloadNotice.url && pendingDownloadNotice.url.split('#')[0] !== request.url)
    ) {
      return;
    }
    // The URL alone cannot distinguish a prior transfer of the same paper.
    let cancelled = false;
    void browserApi.listDownloads(request.sessionId).then((rows) => {
      if (cancelled || autoImportPdfPendingRef.current !== request) return;
      autoImportPdfPendingRef.current = null;
      if (!activeWindowRef.current || useBrowserSessionStore.getState().pendingDownloadNotice !== pendingDownloadNotice) return;
      const [match, duplicate] = rows.filter((row) => row.browserSessionId === request.sessionId &&
        row.state !== 'failed' && Date.parse(row.startedAt) >= request.requestedAt && row.url.split('#')[0] === request.url);
      if (match && !duplicate && match.id === pendingDownloadNotice.downloadId && match.state === 'completed') {
        handleImportDownload();
      }
    }).catch(() => {
      if (!cancelled && autoImportPdfPendingRef.current === request) autoImportPdfPendingRef.current = null;
    });
    return () => {
      cancelled = true;
      if (autoImportPdfPendingRef.current === request &&
          useBrowserSessionStore.getState().pendingDownloadNotice !== pendingDownloadNotice) {
        autoImportPdfPendingRef.current = null;
      }
    };
  }, [activeWindowRef, handleImportDownload, importingDownload, pendingDownloadNotice]);

  return {
    extracting,
    savingPage,
    importingDownload,
    capturingVideoMoment: videoCompanion.capturingVideoMoment,
    handleExtractContent,
    handleSavePage,
    handleImportDownload,
    handleCaptureVideoMoment: videoCompanion.handleCaptureVideoMoment,
    handleSetVideoPlaybackRate: videoCompanion.handleSetVideoPlaybackRate,
  };
}
