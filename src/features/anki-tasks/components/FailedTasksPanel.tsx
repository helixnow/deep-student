/**
 * 制卡任务 — 失败分段面板（内联，非弹窗）
 *
 * 展开会话且存在失败口径任务（Failed / Truncated / Cancelled）时渲染：
 * 拉取 get_document_tasks，醒目展示每个分段的 error_message（后端已写入
 * 但此前前端从未展示），并提供逐段重试与一键全部重试。
 */
import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowCounterClockwise, CircleNotch, WarningCircle } from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import { getErrorMessage } from '@/utils/errorUtils';
import { debugLog } from '@/debug-panel/debugMasterSwitch';
import {
  listFailedDocumentTasks,
  type DocumentTaskSummary,
} from '@/features/anki/taskControl';

const COLLAPSED_COUNT = 4;

export const FailedTasksPanel: React.FC<{
  documentId: string;
  failedCount: number;
  lastUpdated: string;
  retryRevision: number;
  busy: boolean;
  /** 与行内操作共用锁。未指定 taskId 表示重试当前所有失败段。 */
  retrying: { taskId?: string } | null;
  onRetry: (taskId?: string) => void;
}> = ({ documentId, failedCount, lastUpdated, retryRevision, busy, retrying, onRetry }) => {
  const { t } = useTranslation('anki');
  const descriptionId = React.useId();
  const [tasks, setTasks] = useState<DocumentTaskSummary[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const [showAll, setShowAll] = useState(false);

  // 旧失败段恢复与新分段失败可能恰好抵消。同样的数量也要看更新时间，
  // 每次重试结束后再读取一次。仅这一轮 effect 可以提交结果。
  useEffect(() => {
    let current = true;
    setLoading(true);
    setLoadError(null);
    listFailedDocumentTasks(documentId)
      .then(failed => {
        if (current) setTasks(failed);
      })
      .catch((err: unknown) => {
        if (!current) return;
        debugLog.error('[AnkiTasks] loadFailedTasks failed:', err);
        setLoadError(getErrorMessage(err));
      })
      .finally(() => {
        if (current) setLoading(false);
      });
    return () => { current = false; };
  }, [documentId, failedCount, lastUpdated, retryRevision, reload]);

  const statusLabel = (status: string): string => {
    if (status === 'Truncated') return t('tasks.statusTruncated');
    if (status === 'Cancelled') return t('tasks.statusCancelled');
    return t('taskDashboard.statusFailed');
  };

  if (loading && tasks === null && !loadError) {
    return (
      <div className="wb-at-failed-panel">
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <CircleNotch size={13} className="animate-spin" />
          {t('tasks.loadingFailures')}
        </div>
      </div>
    );
  }

  if (loadError && (!tasks || tasks.length === 0)) {
    return (
      <div className="wb-at-failed-panel" role="alert">
        <div className="flex items-center gap-2">
          <WarningCircle size={15} weight="fill" className="text-destructive flex-shrink-0" />
          <span className="text-xs text-destructive flex-1 min-w-0 break-words">
            {loadError}
          </span>
          <DsButton
            size="sm"
            variant="ghost"
            onClick={() => setReload(value => value + 1)}
            disabled={loading || busy}
            className="h-6 text-xs flex-shrink-0"
          >
            {loading
              ? <CircleNotch size={12} className="animate-spin" />
              : <ArrowCounterClockwise size={12} />}
            {t('taskDashboard.retry')}
          </DsButton>
        </div>
      </div>
    );
  }

  if (!tasks || tasks.length === 0) return null;

  const visible = showAll ? tasks : tasks.slice(0, COLLAPSED_COUNT);
  const hiddenCount = tasks.length - visible.length;

  return (
    <div className="wb-at-failed-panel" role="alert">
      {loadError && (
        <div className="mb-1.5 flex items-center gap-2">
          <WarningCircle size={14} weight="fill" className="text-destructive flex-shrink-0" />
          <span className="text-xs text-destructive flex-1 min-w-0 break-words">
            {loadError}
          </span>
          <DsButton
            size="sm"
            variant="ghost"
            onClick={() => setReload(value => value + 1)}
            disabled={loading || busy}
            className="h-6 text-xs flex-shrink-0"
          >
            {loading
              ? <CircleNotch size={12} className="animate-spin" />
              : <ArrowCounterClockwise size={12} />}
            {t('taskDashboard.retry')}
          </DsButton>
        </div>
      )}
      <div className="flex items-center gap-2">
        <WarningCircle size={15} weight="fill" className="text-warning flex-shrink-0" />
        <span className="text-xs font-medium text-warning flex-1 min-w-0">
          {t('tasks.failedPanelTitle', { count: tasks.length })}
        </span>
        <DsButton
          size="sm"
          variant="ghost"
          onClick={() => onRetry()}
          disabled={busy || loading}
          className="h-6 text-xs flex-shrink-0"
        >
          {retrying && retrying.taskId === undefined
            ? <CircleNotch size={12} className="animate-spin" />
            : <ArrowCounterClockwise size={12} />}
          {t('tasks.retryAll')}
        </DsButton>
      </div>

      <div className="mt-1.5 space-y-1">
        {visible.map((task, index) => (
          <div key={task.id} className="wb-at-failed-item">
            <div id={`${descriptionId}-${index}`} className="wb-at-failed-info">
              <span className="wb-at-failed-seg">
                {t('tasks.segmentLabel', { index: task.segment_index + 1 })}
              </span>
              <span className="wb-at-failed-status">{statusLabel(task.status)}</span>
              <span className="wb-at-failed-msg">
                {task.error_message?.trim() || t('tasks.noErrorMessage')}
              </span>
            </div>
            <DsButton
              size="sm"
              variant="ghost"
              onClick={() => onRetry(task.id)}
              disabled={busy || loading}
              iconOnly
              aria-describedby={`${descriptionId}-${index}`}
              className="h-6 w-6 p-0 flex-shrink-0"
              aria-label={t('taskDashboard.retryFailed')}
            >
              {retrying?.taskId === task.id
                ? <CircleNotch size={11} className="animate-spin" />
                : <ArrowCounterClockwise size={11} />}
            </DsButton>
          </div>
        ))}
      </div>

      {hiddenCount > 0 && (
        <DsButton
          size="sm"
          variant="ghost"
          onClick={() => setShowAll(true)}
          className="mt-1 h-6 w-full justify-center text-xs text-muted-foreground/60 hover:text-muted-foreground"
        >
          {t('tasks.showMoreFailures', { count: hiddenCount })}
        </DsButton>
      )}
    </div>
  );
};
