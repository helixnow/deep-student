import React, { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CheckCircle } from '@phosphor-icons/react';
import { dstu } from '@/dstu';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { DsButton } from '@/components/ui/DsButton';
import { getErrorMessage } from '@/utils/errorUtils';
import { learningPropsFromMetadata, localCalendarDate, readNoteLearningProps } from '../noteLearningProps';
import { NOTE_REVIEW_INTERVALS, rescheduleNoteReview } from '../noteReviewSchedule';

export interface NotesReviewCheckinBannerProps {
  noteId?: string;
  /** 兼容旧版组合只读布尔值；当用户主动进入阅读模式（readingMode）或传入 onCheckin 时不阻断复习打卡 */
  effectiveReadOnly?: boolean;
  /** 外部/系统级只读锁定（如回收站预览、无写权限归档、宿主同步锁） */
  readOnly?: boolean;
  /** 用户主动切换的沉浸阅读模式（阅读模式下复习打卡应保持可见可用） */
  readingMode?: boolean;
  /** 显式宿主写锁定标记 */
  locked?: boolean;
  focusMode: boolean;
  /** Optional suppression flag (e.g. when a higher-priority top banner is active). */
  hidden?: boolean;
  /** 可选自定义复习打卡处理器；默认调用 rescheduleNoteReview 更新元数据 */
  onCheckin?: (days: number | null) => void | Promise<string | null | void>;
  /** Reports whether this note currently has a due review checkin eligible for display. */
  onDueChange?: (due: boolean) => void;
}

function isLegacyUserReadingModeActive(noteId?: string): boolean {
  if (!noteId || typeof document === 'undefined') return false;
  try {
    const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
      ? CSS.escape(noteId)
      : noteId.replace(/"/g, '\\"');
    return document.querySelector(`[data-note-id="${escaped}"] button[aria-pressed="true"]`) !== null;
  } catch {
    return false;
  }
}

export const NotesReviewCheckinBanner: React.FC<NotesReviewCheckinBannerProps> = ({
  noteId,
  effectiveReadOnly = false,
  readOnly,
  readingMode,
  locked = false,
  focusMode,
  hidden = false,
  onCheckin,
  onDueChange,
}) => {
  const { t } = useTranslation(['notes']);
  const [noteReviewDate, setNoteReviewDate] = useState<string | null>(null);
  const [reviewRescheduling, setReviewRescheduling] = useState(false);

  const isSystemWriteLocked = Boolean(
    locked
    || readOnly === true
    || (!onCheckin
      && readOnly === undefined
      && readingMode === undefined
      && effectiveReadOnly
      && !isLegacyUserReadingModeActive(noteId)),
  );

  useEffect(() => {
    let active = true;
    setNoteReviewDate(null);
    if (!noteId || typeof dstu?.get !== 'function') return () => { active = false; };
    void dstu
      .get(`/${noteId}`)
      .then((res) => {
        if (!active || !res?.ok || !res.value) return;
        const { reviewDate } = readNoteLearningProps(learningPropsFromMetadata(res.value.metadata));
        setNoteReviewDate(reviewDate ?? null);
      })
      .catch(() => {});
    return () => { active = false; };
  }, [noteId]);

  const handleCompleteNoteReview = useCallback(
    (days: number | null) => {
      if (!noteId || reviewRescheduling || isSystemWriteLocked) return;
      setReviewRescheduling(true);
      const task = onCheckin
        ? Promise.resolve(onCheckin(days))
        : rescheduleNoteReview(noteId, days);
      void task
        .then((result) => {
          const nextDate = typeof result === 'string'
            ? result
            : result === null
              ? null
              : days === null
                ? null
                : undefined;
          if (nextDate !== undefined) {
            setNoteReviewDate(nextDate);
          } else {
            setNoteReviewDate(null);
          }
          if (!onCheckin) {
            showGlobalNotification(
              'success',
              nextDate
                ? t('notes:learning.review_done.scheduled', {
                    defaultValue: '已安排下次复习：{{date}}',
                    date: nextDate,
                  })
                : t('notes:learning.review_done.cleared', { defaultValue: '已标记为掌握' }),
            );
          }
        })
        .catch((error: unknown) => {
          showGlobalNotification(
            'error',
            t('notes:learning.review_done.failed', {
              defaultValue: '更新复习计划失败：{{error}}',
              error: getErrorMessage(error),
            }),
          );
        })
        .finally(() => {
          setReviewRescheduling(false);
        });
    },
    [noteId, reviewRescheduling, isSystemWriteLocked, onCheckin, t],
  );

  const todayCalendarDate = localCalendarDate();
  const isNoteReviewDue = Boolean(noteReviewDate && noteReviewDate <= todayCalendarDate);
  const effectiveDue = Boolean(noteId && isNoteReviewDue && !isSystemWriteLocked && !focusMode);

  useEffect(() => {
    onDueChange?.(effectiveDue);
  }, [effectiveDue, onDueChange]);

  useEffect(() => () => {
    onDueChange?.(false);
  }, [onDueChange]);

  if (!effectiveDue || hidden) {
    return null;
  }

  return (
    <div
      className="notes-banner"
      role="status"
      data-testid="notes-review-checkin-bar"
    >
      <div className="notes-column notes-banner-row">
        <CheckCircle size={14} className="shrink-0 text-primary" aria-hidden="true" />
        <span className="text-xs text-foreground">
          {noteReviewDate && noteReviewDate < todayCalendarDate
            ? t('notes:learning.review_due_overdue', {
                defaultValue: '已到期复习（{{date}}）· 完成本次复习：',
                date: noteReviewDate,
              })
            : t('notes:learning.review_due_today', {
                defaultValue: '今日待复习 · 完成本次复习：',
              })}
        </span>
        <div className="ml-auto flex flex-wrap items-center gap-1">
          {NOTE_REVIEW_INTERVALS.map((days) => (
            <DsButton
              key={days}
              variant="ghost"
              size="sm"
              disabled={reviewRescheduling}
              className="px-2 text-xs text-foreground hover:bg-muted"
              data-testid={`notes-review-checkin-${days}d`}
              onClick={() => handleCompleteNoteReview(days)}
            >
              {t(`notes:learning.review_done.d${days}`, { defaultValue: `${days}天` })}
            </DsButton>
          ))}
          <DsButton
            variant="ghost"
            size="sm"
            disabled={reviewRescheduling}
            className="px-2 text-xs text-muted-foreground hover:text-foreground"
            data-testid="notes-review-checkin-mastered"
            onClick={() => handleCompleteNoteReview(null)}
          >
            {t('notes:learning.review_done.mastered', { defaultValue: '已掌握' })}
          </DsButton>
        </div>
      </div>
    </div>
  );
};
