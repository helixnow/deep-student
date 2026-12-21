/**
 * Chat V2 - 题目集引用徽章组件
 *
 * 在消息正文中渲染题目集引用的可点击徽章
 * 参照 MindmapCitationBadge 标准实现
 *
 * 支持：
 * - 点击跳转到 Learning Hub 打开对应题目集
 * - 显示题目集名称或 ID
 */

import React, { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { DsButton } from '@/components/ui/DsButton';
import { BookOpen } from '@phosphor-icons/react';
import { registerEventEntries } from '@/hooks/useEventRegistry';
import { QBANK_FOCUS_EVENT } from '@/events/examQuestionFocus';
import { getWorkbenchHostBridge } from '@/shared/workbenchHost';
import { CHAT_PANEL_PDF_FOCUS_SCOPE } from '../pages/chatPdfFocus';

// ============================================================================
// 类型定义
// ============================================================================

export interface QbankCitationBadgeProps {
  /** 题目集 session ID */
  sessionId: string;
  /**
   * 稳定定位 ID（issue 491）：`q_*` 题目或 `qgroup_*` 题组。
   * 引用格式 `[题目集:exam_1#q_xxx:名称]`；旧引用无此字段时行为不变。
   */
  targetId?: string;
  /** 显示标题 */
  title?: string;
  /** 点击回调（覆盖默认跳转） */
  onClick?: () => void;
  /** 自定义类名 */
  className?: string;
}

// ============================================================================
// 组件实现
// ============================================================================

const FOCUS_RETRY_DELAYS_MS = [250, 600, 1200, 2000, 3200, 5000];

// 聊天附件面板和桌面题库工作区各只有一个当前题目。第二次点击（包括另一枚徽章）取代上一次定位。
let cancelPendingFocus: (() => void) | undefined;

function focusInsideExam(sessionId: string, targetId: string, targetScopeId: string | undefined, onTimeout: () => void) {
  const isGroup = targetId.startsWith('qgroup_') || targetId.startsWith('g_');
  const timers: number[] = [];
  const cancel = () => {
    timers.forEach(timer => window.clearTimeout(timer));
    dispose();
    if (cancelPendingFocus === cancel) cancelPendingFocus = undefined;
  };
  cancelPendingFocus = cancel;
  const dispose = registerEventEntries([
    { target: 'window', type: 'CHAT_OPEN_ATTACHMENT_PREVIEW', listener: cancel },
    { target: 'document', type: 'pdf-ref:open', listener: cancel },
    { target: 'document', type: 'media-ref:open', listener: cancel },
  ]);
  for (const delay of FOCUS_RETRY_DELAYS_MS) {
    timers.push(window.setTimeout(() => {
      window.dispatchEvent(new CustomEvent(QBANK_FOCUS_EVENT, {
        detail: {
          ...(isGroup ? { groupId: targetId } : { questionId: targetId }),
          targetResourceId: sessionId,
          targetScopeId,
          acknowledge: (result: { handled: boolean }) => {
            if (result.handled) cancel();
          },
        },
      }));
    }, delay));
  }
  timers.push(window.setTimeout(() => {
    cancel();
    onTimeout();
  }, FOCUS_RETRY_DELAYS_MS[FOCUS_RETRY_DELAYS_MS.length - 1] + 500));
  return cancel;
}

export const QbankCitationBadge: React.FC<QbankCitationBadgeProps> = ({
  sessionId,
  targetId,
  title,
  onClick,
  className,
}) => {
  const { t } = useTranslation('chatV2');

  const cancelRef = useRef<(() => void) | undefined>(undefined);
  const [failed, setFailed] = useState(false);
  const label = t('qbankCitation.openQbank', {
    title: [title || sessionId, targetId].filter(Boolean).join(' · '),
  });

  useLayoutEffect(() => {
    setFailed(false);
    return () => cancelRef.current?.();
  }, [sessionId, targetId]);

  const handleClick = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    cancelPendingFocus?.();
    setFailed(false);
    if (onClick) {
      onClick();
      return;
    }

    // 工作台和聊天页都监听附件预览，题库走桌面宿主时只打开一次。
    const host = getWorkbenchHostBridge();
    const inWorkbench = host?.isEnabled();
    const displayTitle = title || t('qbankCitation.qbank');
    if (inWorkbench) {
      const opened = host.launch({
        typeId: 'exam', instanceKey: sessionId, payload: { title: displayTitle }, reason: 'api',
      });
      if (!opened) {
        setFailed(true);
        return;
      }
    } else {
      window.dispatchEvent(new CustomEvent('CHAT_OPEN_ATTACHMENT_PREVIEW', {
        detail: { id: sessionId, type: 'exam', title: displayTitle },
      }));
    }

    if (targetId) {
      cancelRef.current = focusInsideExam(
        sessionId, targetId, inWorkbench ? undefined : CHAT_PANEL_PDF_FOCUS_SCOPE,
        () => setFailed(true),
      );
    }
  }, [sessionId, targetId, title, onClick, t]);

  return (
    <>
      <DsButton
        variant="ghost"
        size="sm"
        onClick={handleClick}
        className={cn(
          '!inline-flex !h-auto max-w-[calc(100%-0.25rem)] !px-1.5 !py-0.5 mx-0.5',
          'items-center gap-1 align-middle',
          'bg-success/10 hover:bg-success/20',
          'text-success',
          'text-sm font-medium',
          'border border-success/20 hover:border-success/40',
          className
        )}
        title={label}
        aria-label={label}
      >
        <BookOpen size={12} aria-hidden className="shrink-0" />
        <span className="min-w-0 max-w-[150px] whitespace-normal [overflow-wrap:anywhere]">
          {title || t('qbankCitation.qbank')}
        </span>
      </DsButton>
      {failed && (
        <span role="status" className="mx-1 text-xs text-destructive [overflow-wrap:anywhere]">
          {t(targetId ? 'learningHub:exam.controlHints.questionNotFound' : 'learningHub:error.loadFailedRetry')}
        </span>
      )}
    </>
  );
};

export default QbankCitationBadge;
