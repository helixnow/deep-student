import { showGlobalNotification } from '@/components/UnifiedNotification';
import i18n from '@/i18n';
import { formatFailedImportSummary, resolveImportFormatOptions } from '../dragDropRouting';
import type { SidebarT } from './sidebarConstants';
import type { MarkdownResult } from './useMarkdownNoteImport';

type ImportFeedbackContext = {
  t: SidebarT;
  isMountedRef: { current: boolean };
  handleRefresh: () => Promise<void>;
};

// A failed reload does not undo a committed write. Reporting an import failure
// here would encourage users to repeat the write.
export async function refreshAfterImport({ t, isMountedRef, handleRefresh }: ImportFeedbackContext) {
  if (!isMountedRef.current) return;
  try {
    await handleRefresh();
  } catch {
    if (isMountedRef.current) showGlobalNotification('warning', t('error.refreshFailedRetry'));
  }
}

/** Retry holds only the failed inputs, bound to their original folder. */
export function markdownRetryOptions(
  retry: MarkdownResult['retry'],
  { t, isMountedRef, handleRefresh }: ImportFeedbackContext,
) {
  if (!retry) return undefined;
  let used = false;
  return {
    action: {
      label: t('error.retry'),
      onClick: async () => {
        if (used || !isMountedRef.current) return;
        used = true;
        const result = await retry();
        if (!isMountedRef.current) return;
        const success = result.importedNodes.length;
        if (result.failedCount) {
          const details = formatFailedImportSummary(result.failedDetails ?? [], resolveImportFormatOptions(t, i18n.language));
          showGlobalNotification(
            success ? 'warning' : 'error',
            t('finder.dragDrop.importPartial', { success, failed: result.failedCount }),
            t('finder.dragDrop.importFailedFiles', { names: details }),
            markdownRetryOptions(result.retry, { t, isMountedRef, handleRefresh }),
          );
        } else {
          showGlobalNotification('success', t('finder.markdownImport.success', { count: success }));
        }
        if (success) await refreshAfterImport({ t, isMountedRef, handleRefresh });
      },
    },
  };
}

export function notifyImportFailure(
  t: SidebarT,
  success: number,
  failed: number,
  details: string | undefined,
  retry: ReturnType<typeof markdownRetryOptions>,
) {
  const level = success ? 'warning' : 'error';
  const message = success
    ? t('finder.dragDrop.importPartial', { success, failed })
    : t('finder.dragDrop.importFailed');
  if (retry) showGlobalNotification(level, message, details, retry);
  else showGlobalNotification(level, message, details);
}
