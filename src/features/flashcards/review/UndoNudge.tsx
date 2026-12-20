/** Brief rating feedback and follow-up actions shown beside the rating dock. */
import React from 'react';
import { useTranslation } from 'react-i18next';
import type { FsrsRating } from '../store/fsrsReviewStore';

/** 提示条自动隐藏时长；评「重来」带救援按钮时略延长以便点按 */
const NUDGE_TTL_MS = 8_000;
const AGAIN_NUDGE_TTL_MS = 11_000;

const RATING_LABEL_KEYS: Record<FsrsRating, string> = {
  1: 'session.again',
  2: 'session.hard',
  3: 'session.good',
  4: 'session.easy',
};

export interface UndoNudgeProps {
  /** 撤销栈栈顶回执 logId；变为新的非空值时显示提示条并重置 TTL */
  receiptId: string | null;
  /** 刚评的档位；外部 reconcile 剔除回执后可能缺失，此时显示通用文案 */
  rating: FsrsRating | null;
  /** 当前展示中的卡片 ID；切到另一张新卡且进入作答/翻面后立即隐藏上一张卡的旧评分提示 */
  currentCardId?: string | null;
  /** 刚评分的卡片 ID */
  ratedCardId?: string | null;
  /** 当前卡片是否已翻面 */
  flipped?: boolean;
  /** 评分后可用的附加操作（如评「重来」后回看课程片段） */
  secondaryAction?: React.ReactNode;
}

export const UndoNudge: React.FC<UndoNudgeProps> = ({
  receiptId,
  rating,
  currentCardId,
  ratedCardId,
  flipped = false,
  secondaryAction,
}) => {
  const { t } = useTranslation('flashcards');
  // 初始化为挂载时的栈顶：只对「挂载后新增的评分」弹提示，
  // 会话中途重挂载（如切 tab 回来）不重复打扰。
  const seenIdRef = React.useRef<string | null>(receiptId);
  const historyIdsRef = React.useRef<Set<string>>(
    receiptId ? new Set([receiptId]) : new Set(),
  );
  const [shownId, setShownId] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (receiptId === seenIdRef.current) return undefined;
    seenIdRef.current = receiptId;
    if (!receiptId) {
      historyIdsRef.current.clear();
      setShownId(null);
      return undefined;
    }
    // 撤销弹出栈顶暴露出更早评过的 logId 时，不应再当成刚打分重新弹出旧档位提示
    if (historyIdsRef.current.has(receiptId)) {
      setShownId(null);
      return undefined;
    }
    historyIdsRef.current.add(receiptId);
    setShownId(receiptId);
    const ttl = rating === 1 ? AGAIN_NUDGE_TTL_MS : NUDGE_TTL_MS;
    const timer = window.setTimeout(() => {
      setShownId((current) => (current === receiptId ? null : current));
    }, ttl);
    return () => window.clearTimeout(timer);
  }, [receiptId, rating]);

  const isPreviousCard = Boolean(currentCardId && ratedCardId && currentCardId !== ratedCardId);
  React.useEffect(() => {
    if (shownId && flipped && isPreviousCard) {
      setShownId(null);
    }
  }, [shownId, flipped, isPreviousCard]);

  if (!shownId || shownId !== receiptId || (flipped && isPreviousCard)) return null;

  const message = rating != null
    ? t('review.undoNudgeRated', {
        defaultValue: 'Rated {{rating}}',
        rating: t(RATING_LABEL_KEYS[rating]),
      })
    : t('review.undoNudgeGeneric', { defaultValue: 'Review recorded' });

  return (
    <div
      role="status"
      data-testid="fc-undo-nudge"
      className="wb-fc-undo-nudge flex flex-wrap items-center justify-center gap-1.5 rounded-2xl px-2.5 py-1 text-xs sm:rounded-full sm:py-0.5 sm:pl-3 sm:pr-1"
    >
      <span className="min-w-0 truncate">
        {isPreviousCard
          ? t('review.previousCardFeedback', { defaultValue: 'Previous card · {{feedback}}', feedback: message })
          : message}
      </span>
      {secondaryAction}
    </div>
  );
};
