/**
 * 复习会话组件
 *
 * 卡片式题目展示，支持：
 * - 显示/隐藏答案切换（展开动画）
 * - 评分按钮：重来 / 困难 / 良好 / 简单（FSRS 四档，quality 0/3/4/5），展示配色与 FSRS 间隔预演
 * - 复习进度指示器
 * - 复习完成统计（对勾描画动画 + 本次复习数、通过率）
 * - 键盘流：空格/回车翻面，1-4 评分，→ 跳过（高频操作免鼠标）
 *
 * 🆕 2026-01 新增；2026-07 复习体验改造
 */

import React, { useState, useCallback, useMemo, useEffect, useRef } from 'react';
import { cn } from '@/lib/utils';
import { MarkdownRenderer } from '@/features/chat/components/renderers';
import { DsButton } from '@/components/ui/DsButton';
import { Progress } from '@/components/ui/shad/Progress';
import { Badge } from '@/components/ui/shad/Badge';
import { Card } from '@/components/ui/shad/Card';
import { Textarea } from '@/components/ui/shad/Textarea';
import { ScrollArea } from '@/components/ui/scroll-area';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import {
  X,
  Eye,
  ArrowCounterClockwise,
  Clock,
  CheckCircle,
  SmileySad,
  Smiley,
  Timer,
  Lightning,
  Target,
  ArrowRight,
  SkipForward,
  WarningCircle,
} from '@phosphor-icons/react';
import { useTranslation } from 'react-i18next';
import {
  useReviewPlanStore,
  type ReviewPlan,
  type ReviewQuality,
  type ReviewSessionQuestion,
} from '@/stores/reviewPlanStore';
import { getReviewQuestionTypeMeta } from '@/components/review/reviewQuestionTypeMeta';
import {
  REVIEW_QUALITY_BY_KEY,
  REVIEW_RATING_QUALITY,
  formatReviewInterval,
  reviewIntervalLabels,
  type ReviewRatingKey,
} from '@/components/review/reviewRatingPreview';
import { getErrorMessage } from '@/utils/errorUtils';
import { controlOwnsActivation } from '@/utils/keyboard';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';
import { useEventRegistry } from '@/hooks/useEventRegistry';
import { QuestionMaterialView } from '@/components/QuestionMaterialView';
import { QuestionImagesSection } from '@/components/question-bank/QuestionImages';
import { normalizeQuestionImageRole } from '@/api/questionBankApi';
import { loadQuestionImageUrls, QUESTION_IMAGE_LOAD_ERROR } from '@/components/questionImageLoader';
import {
  parseMatchingData,
  parseOrderingData,
  parseNumericData,
  formatNumericAnswer,
} from '@/components/question-types/structured';

const QuestionHistoryView = React.lazy(() => import('@/components/QuestionHistoryView'));

// ============================================================================
// 类型定义
// ============================================================================

interface ReviewSessionProps {
  className?: string;
  /**
   * 本视图所属题目集。传入后组件只渲染/操作属于该题目集的会话；
   * 会话属于其他题目集时显示内联提示（多窗口隔离）。不传时行为同旧版（跟随全局会话）。
   */
  examId?: string;
  /**
   * 宿主窗口/标签页是否处于激活态。false 时不注册全局键盘监听，
   * 避免后台窗口的评分快捷键(1-4)与前台做题快捷键互扰。不传视为激活。
   */
  isActive?: boolean;
  onClose?: () => void;
  onComplete?: (stats: SessionStats) => void;
  /** 宿主已渲染统一顶栏返回按钮时，省略进度条左侧重复的关闭按钮 */
  hideExitButton?: boolean;
}

interface SessionStats {
  completed: number;
  correct: number;
  accuracy: number;
  totalTime: number;
}

interface RatingButtonProps {
  /** 按作答对错给出的建议评分：加描边强调，空格 / 回车即选它 */
  suggested?: boolean;
  ratingKey: ReviewRatingKey;
  quality: ReviewQuality;
  label: string;
  sublabel: string;
  icon: React.ReactNode;
  color: string;
  onClick: () => void;
  disabled?: boolean;
  /** 键盘快捷键角标（如 "1"） */
  shortcutKey?: string;
}

// ============================================================================
// 评分：FSRS 四档（D2）。优先读取后端随计划返回的真实 FSRS 间隔预演，
// 缺失时按当前计划进度给出 FSRS 对齐的下次复习间隔提示。
// ============================================================================

const EDITABLE_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT']);
const EDITABLE_ANCESTOR_SELECTOR = [
  '[contenteditable=""]',
  '[contenteditable="true"]',
  '[contenteditable="plaintext-only"]',
  '[contenteditable]:not([contenteditable="false"])',
  '[role="textbox"]',
].join(', ');

function isEditableElement(target: EventTarget | null): boolean {
  if (!target || typeof (target as HTMLElement).tagName !== 'string') return false;
  const el = target as HTMLElement;
  if (EDITABLE_TAGS.has(el.tagName) || el.isContentEditable) return true;
  return typeof el.closest === 'function' && Boolean(el.closest(EDITABLE_ANCESTOR_SELECTOR));
}

function resolveReviewIntervals(
  t: (key: string, options: { count: number }) => string,
  plan: ReviewPlan,
): Record<ReviewRatingKey, string> {
  if (plan.rating_previews) {
    return reviewIntervalLabels(t, plan);
  }
  if (plan.repetitions <= 0 || plan.status === 'new' || plan.interval_days <= 0) {
    return {
      again: formatReviewInterval(t, 1),
      hard: formatReviewInterval(t, 6),
      good: formatReviewInterval(t, 10),
      easy: formatReviewInterval(t, 4 * 1440),
    };
  }
  const baseDays = Math.max(1, plan.interval_days);
  const hardDays = Math.max(1, Math.round(baseDays * 1.2));
  const goodDays = Math.max(hardDays + 1, Math.round(baseDays * 2.2));
  const easyDays = Math.max(goodDays + 1, Math.round(baseDays * 3.2));
  return {
    again: formatReviewInterval(t, 10),
    hard: formatReviewInterval(t, hardDays * 1440),
    good: formatReviewInterval(t, goodDays * 1440),
    easy: formatReviewInterval(t, easyDays * 1440),
  };
}

// ============================================================================
// 选择题选项
// ============================================================================

/** 答案是否只由选项键组成（"B" / "AC" / "A, C"）；整句式答案不当成选项高亮 */
function parseChoiceAnswer(answer: string | undefined, keys: Set<string>): Set<string> {
  const raw = (answer ?? '').trim().toUpperCase();
  if (!raw) return new Set();
  if (keys.has(raw)) return new Set([raw]);
  const letters = [...raw.replace(/[\s,，、;；]+/g, '')];
  return letters.length > 0 && letters.every((ch) => keys.has(ch)) ? new Set(letters) : new Set();
}

const normalizeOptionKey = (key: string) => key.trim().toUpperCase();

/**
 * 选择题选项：翻面前可点选作答（先答再看，答案会记进复习记录），翻面后标出正确项与选错的项。
 * 题干里不一定写了选项，不列就只剩题干和一个「B」。
 */
const ReviewOptionList: React.FC<{
  options: Array<{ key: string; content: string }>;
  correctKeys: Set<string>;
  selected: string[];
  revealed: boolean;
  onToggle: (key: string) => void;
  correctLabel: string;
}> = ({ options, correctKeys, selected, revealed, onToggle, correctLabel }) => (
  <ul className="mt-3 space-y-1.5" data-testid="review-options">
    {options.map((option) => {
      const key = normalizeOptionKey(option.key);
      const isSelected = selected.includes(key);
      const isCorrect = revealed && correctKeys.has(key);
      const isWrongPick = revealed && correctKeys.size > 0 && isSelected && !isCorrect;
      return (
        <li key={option.key}>
          <DsButton
            type="button"
            variant="ghost"
            disabled={revealed}
            aria-pressed={isSelected}
            onClick={() => onToggle(key)}
            data-correct={isCorrect || undefined}
            data-wrong={isWrongPick || undefined}
            className={cn(
              '!h-auto flex w-full items-start !justify-start gap-2 !whitespace-normal rounded-md border px-3 py-2 text-left text-sm font-normal transition-colors',
              !revealed && 'cursor-pointer hover:bg-[var(--interactive-hover)]',
              revealed && 'disabled:!cursor-default disabled:!opacity-100',
              isCorrect
                ? 'border-success/40 bg-success/5'
                : isWrongPick
                  ? 'border-destructive/40 bg-destructive/5'
                  : isSelected
                    ? 'border-primary bg-primary/10'
                    : 'border-border/60',
            )}
          >
            <span className={cn('shrink-0 font-medium tabular-nums', isSelected && !revealed ? 'text-primary' : 'text-muted-foreground')}>{option.key}.</span>
            <div className="min-w-0 flex-1 prose prose-sm dark:prose-invert max-w-none">
              <MarkdownRenderer content={option.content} />
            </div>
            {isCorrect && <CheckCircle size={16} weight="fill" className="mt-0.5 shrink-0 text-success" aria-label={correctLabel} />}
            {isWrongPick && <X size={16} weight="bold" className="mt-0.5 shrink-0 text-destructive" aria-hidden="true" />}
          </DsButton>
        </li>
      );
    })}
  </ul>
);

// ============================================================================
// 结构化题型答案降级显示（matching/ordering/numeric）
//
// 复习会话是"回忆-对照"流，不做交互作答；对结构化新题型把 structured_data
// 渲染成可读的答案对照（配对列表 / 正确顺序 / 数值±容差），
// 数据缺失或解析失败时回退 Markdown answer 文本。
// 完整交互作答组件由答题界面（QuestionBankEditor 侧）提供，此处仅降级展示。
// ============================================================================

/** 读取 structured_data 原始值（兼容对象与 JSON 字符串两种形态） */
const readStructuredData = (question: ReviewSessionQuestion): unknown => {
  const raw = question.structured_data;
  if (raw == null) return null;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    try {
      return JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  return raw;
};

/**
 * 渲染结构化题型的答案对照；不适用（非结构化题型 / 数据非法）时返回 null，
 * 由调用方回退 Markdown answer。
 */
const renderStructuredAnswer = (
  question: ReviewSessionQuestion,
  t: (key: string) => string
): React.ReactNode => {
  const raw = readStructuredData(question);

  if (question.question_type === 'matching') {
    const data = parseMatchingData(raw);
    if (!data || data.pairs.length === 0) return null;
    const leftMap = new Map(data.left.map((item) => [item.key, item.content]));
    const rightMap = new Map(data.right.map((item) => [item.key, item.content]));
    return (
      <ul className="space-y-1.5">
        {data.pairs.map((pair) => (
          <li
            key={`${pair.left}-${pair.right}`}
            className="flex flex-wrap items-center gap-1.5 text-sm"
          >
            <span className="rounded bg-muted/60 px-1.5 py-0.5">
              {leftMap.get(pair.left) || pair.left}
            </span>
            <ArrowRight size={12} className="shrink-0 text-muted-foreground" />
            <span className="rounded bg-muted/60 px-1.5 py-0.5">
              {rightMap.get(pair.right) || pair.right}
            </span>
          </li>
        ))}
      </ul>
    );
  }

  if (question.question_type === 'ordering') {
    const data = parseOrderingData(raw);
    if (!data || data.correct_order.length === 0) return null;
    const itemMap = new Map(data.items.map((item) => [item.key, item.content]));
    return (
      <ol className="space-y-1.5">
        {data.correct_order.map((key, index) => (
          <li key={key} className="flex items-center gap-2 text-sm">
            <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-success/15 text-xs font-semibold tabular-nums text-success">
              {index + 1}
            </span>
            <span>{itemMap.get(key) || key}</span>
          </li>
        ))}
      </ol>
    );
  }

  if (question.question_type === 'numeric') {
    const data = parseNumericData(raw);
    if (!data) return null;
    return (
      <p className="text-sm font-medium tabular-nums">
        {formatNumericAnswer(data)}
      </p>
    );
  }

  if (question.question_type === 'true_false') {
    // 判断题无 structured_data 也可降级：answer 文本直接展示即可
    const normalized = (question.answer || '').trim().toLowerCase();
    if (normalized === 'true' || normalized === 't' || normalized === '对' || normalized === '正确') {
      return <p className="text-sm font-medium">{t('review:structured.trueLabel')}</p>;
    }
    if (normalized === 'false' || normalized === 'f' || normalized === '错' || normalized === '错误') {
      return <p className="text-sm font-medium">{t('review:structured.falseLabel')}</p>;
    }
    return null;
  }

  return null;
};

// ============================================================================
// 评分按钮组件
// ============================================================================


const RatingButton: React.FC<RatingButtonProps> = ({
  ratingKey,
  label,
  sublabel,
  icon,
  color,
  onClick,
  disabled,
  shortcutKey,
  suggested,
}) => (
  <DsButton
    variant="ghost" size="sm"
    onClick={onClick}
    disabled={disabled}
    aria-keyshortcuts={shortcutKey}
    data-testid={`review-rating-${ratingKey}`}
    data-interval={sublabel || undefined}
    data-suggested={suggested || undefined}
    className={cn(
      'relative !p-2 !h-auto min-h-11 !rounded-md flex-col !items-center !gap-1',
      // 触屏拇指可达：coarse 指针放大到 ≥56px 命中高度（桌面不受影响）
      '[@media(pointer:coarse)]:!min-h-14',
      'border ui-press',
      'disabled:opacity-50 disabled:cursor-not-allowed',
      suggested && 'ring-2 ring-current ring-offset-1 ring-offset-background',
      color
    )}
  >
    {shortcutKey && (
      <kbd className="absolute top-1.5 right-1.5 hidden sm:inline-flex items-center justify-center min-w-[16px] h-4 px-1 rounded border border-current/30 text-2xs font-mono leading-none opacity-55">
        {shortcutKey}
      </kbd>
    )}
    <div className="text-current">{icon}</div>
    <span className="text-sm font-semibold">{label}</span>
    {sublabel ? (
      <span
        data-testid={`review-interval-${ratingKey}`}
        className="font-mono text-xs font-medium tabular-nums opacity-85"
      >
        {sublabel}
      </span>
    ) : null}
  </DsButton>
);

// ============================================================================
// 完成统计组件（内联庆祝态：对勾描画动画 + 统计摘要）
// ============================================================================

interface CompletionStatsProps {
  stats: SessionStats;
  onClose: () => void;
  onRestart?: () => void;
}

const CompletionStats: React.FC<CompletionStatsProps> = ({
  stats,
  onClose,
  onRestart,
}) => {
  const { t } = useTranslation(['review']);

  const formatTime = (seconds: number) => {
    const mins = Math.floor(seconds / 60);
    const secs = seconds % 60;
    return mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;
  };

  const performanceMessage = useMemo(() => {
    if (stats.accuracy >= 90) {
      return {
        title: t('review:complete.excellent'),
        message: t('review:complete.excellentMsg'),
      };
    }
    if (stats.accuracy >= 70) {
      return {
        title: t('review:complete.good'),
        message: t('review:complete.goodMsg'),
      };
    }
    if (stats.accuracy >= 50) {
      return {
        title: t('review:complete.keepGoing'),
        message: t('review:complete.keepGoingMsg'),
      };
    }
    return {
      title: t('review:complete.needsPractice'),
      message: t('review:complete.needsPracticeMsg'),
    };
  }, [stats.accuracy, t]);

  if (stats.completed === 0) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-4 text-center">
        <SkipForward size={32} className="text-muted-foreground" aria-hidden="true" />
        <h2 className="text-lg font-semibold">{t('review:complete.noneRated')}</h2>
        <p className="max-w-md text-sm text-muted-foreground">{t('review:complete.allSkipped')}</p>
        <DsButton onClick={onClose} className="mt-2 min-h-11">
          {t('review:complete.finish')}
        </DsButton>
      </div>
    );
  }

  return (
    <div className="ui-rise-in flex h-full min-h-0 flex-col items-center justify-center p-4 text-center">
      {/* 组件私有描画动画（无新增依赖 / 文件；reduced-motion 降级为直接终态） */}
      <style>{`
@keyframes rs-kf-draw { to { stroke-dashoffset: 0; } }
@media (prefers-reduced-motion: reduce) {
  .rs-draw { animation-duration: 0.01ms !important; animation-delay: 0ms !important; }
}
`}</style>

      {/* 对勾描画动画 */}
      <div className="relative mb-4 h-20 w-20" aria-hidden="true">
        <svg viewBox="0 0 64 64" className="h-full w-full">
          <circle
            cx="32" cy="32" r="26"
            fill="none"
            stroke="hsl(var(--success) / 0.15)"
            strokeWidth="4"
          />
          <circle
            cx="32" cy="32" r="26"
            fill="none"
            stroke="hsl(var(--success))"
            strokeWidth="4"
            strokeLinecap="round"
            strokeDasharray="163.4"
            strokeDashoffset="163.4"
            transform="rotate(-90 32 32)"
            className="rs-draw"
            style={{ animation: 'rs-kf-draw 600ms cubic-bezier(0.22, 1, 0.36, 1) 100ms forwards' }}
          />
          <path
            d="M21 33 L29 41 L44 24"
            fill="none"
            stroke="hsl(var(--success))"
            strokeWidth="5"
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeDasharray="40"
            strokeDashoffset="40"
            className="rs-draw"
            style={{ animation: 'rs-kf-draw 350ms cubic-bezier(0.22, 1, 0.36, 1) 600ms forwards' }}
          />
        </svg>
      </div>

      {/* 标题与 FSRS 排期反馈 */}
      <h2 className="text-lg font-semibold text-foreground mb-1">
        {performanceMessage.title}
      </h2>
      <p className="max-w-md text-sm text-muted-foreground mb-3">{performanceMessage.message}</p>
      <p
        data-testid="review-complete-schedule-note"
        className="mb-5 rounded-full border border-primary/20 bg-primary/5 px-3 py-1 text-xs text-primary"
      >
        {t('review:complete.scheduleNote', { count: stats.completed })}
      </p>

      {/* 统计卡片 */}
      <div className="grid grid-cols-3 gap-2 w-full max-w-md mb-5">
        <Card className="p-3 text-center bg-success/10 border-success/20">
          <CheckCircle size={16} className="text-success mx-auto mb-1" />
          <p className="text-lg font-semibold tabular-nums text-success">
            {stats.correct} / {stats.completed}
          </p>
          <p className="text-xs text-muted-foreground">
            {t('review:complete.correct')}
          </p>
        </Card>

        <Card className="p-3 text-center bg-primary/10 border-primary/20">
          <Target size={16} className="text-primary mx-auto mb-1" />
          <p className="text-lg font-semibold tabular-nums text-primary">
            {stats.accuracy}%
          </p>
          <p className="text-xs text-muted-foreground">
            {t('review:complete.accuracy')}
          </p>
        </Card>

        <Card className="p-3 text-center bg-muted/40 border-border/50">
          <Timer size={16} className="text-muted-foreground mx-auto mb-1" />
          <p className="text-lg font-semibold tabular-nums text-foreground">
            {formatTime(stats.totalTime)}
          </p>
          <p className="text-xs text-muted-foreground">
            {t('review:complete.time')}
          </p>
        </Card>
      </div>

      {/* 操作按钮 */}
      <div className="flex items-center gap-3">
        {onRestart && (
          <DsButton
            variant="ghost"
            onClick={onRestart}
            className="gap-2 [@media(pointer:coarse)]:!min-h-11"
          >
            <ArrowCounterClockwise size={16} />
            {t('review:complete.reviewAgain')}
          </DsButton>
        )}
        <DsButton onClick={onClose} className="gap-2 [@media(pointer:coarse)]:!min-h-11">
          {t('review:complete.finish')}
          <ArrowRight size={16} />
        </DsButton>
      </div>
    </div>
  );
};

// ============================================================================
// 主组件
// ============================================================================

export const ReviewSession: React.FC<ReviewSessionProps> = ({
  className,
  examId,
  isActive,
  onClose,
  onComplete,
  hideExitButton = false,
}) => {
  const { t } = useTranslation(['review', 'common']);

  // Store
  const {
    session,
    isProcessing,
    submitReview,
    skipCurrentQuestion,
    getCurrentItem,
    getSessionProgress,
    getSessionStats,
    startSession,
    endSession,
  } = useReviewPlanStore();

  // 本地状态：按「会话 + 索引 + 题号」绑定已翻面键，切题首帧同步隐藏答案（零闪烁、不提前拉答案图）
  const [revealedItemKey, setRevealedItemKey] = useState<string | null>(null);
  const [elapsedTime, setElapsedTime] = useState(0);
  // 退出改行内二次确认（无模态框）：首次点击进入待确认态，超时自动回退
  const [exitArmed, setExitArmed] = useState(false);
  const exitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const ratingInFlightRef = useRef(false);

  useEffect(() => () => {
    if (exitTimerRef.current) clearTimeout(exitTimerRef.current);
  }, []);

  // ★ 多窗口隔离：全局会话属于另一个题目集时，本窗口不渲染/不操作该会话
  const belongsToOtherExam =
    !!examId && session.isActive && !!session.examId && session.examId !== examId;

  // 当前题目
  const currentItem = getCurrentItem();
  const progress = getSessionProgress();
  const sessionStats = getSessionStats();

  // 先答再看：选择题点选、其它题型可先写下答案；翻面后按对错建议评分，作答随评分记进复习记录
  const [selectedKeys, setSelectedKeys] = useState<string[]>([]);
  const [draftAnswer, setDraftAnswer] = useState('');
  const [questionImageUrls, setQuestionImageUrls] = useState<Record<string, string>>({});
  const loadedQuestionIdRef = useRef<string | null>(null);
  const currentQuestion = currentItem?.question;
  const [reviewConflict, setReviewConflict] = useState<{
    item: NonNullable<typeof currentItem>;
    status: 'changed' | 'loading' | 'unavailable' | 'retry';
  } | null>(null);
  const conflictStatus = reviewConflict?.item === currentItem ? reviewConflict?.status : undefined;
  const currentItemKey = currentItem && currentQuestion
    ? `${session.startTime ?? 0}:${session.currentIndex}:${currentQuestion.id}`
    : null;
  const showAnswer = Boolean(currentItemKey && revealedItemKey === currentItemKey);
  const [historyItemKey, setHistoryItemKey] = useState<string | null>(null);
  const viewingHistory = showAnswer && historyItemKey === currentItemKey;
  const revealAnswer = useCallback(() => {
    if (currentItemKey) setRevealedItemKey(currentItemKey);
  }, [currentItemKey]);
  const visibleQuestionImages = useMemo(
    () =>
      (currentQuestion?.images ?? []).filter((image) => {
        const role = normalizeQuestionImageRole(image.role);
        return role !== 'source' && role !== 'answer';
      }),
    [currentQuestion?.images],
  );
  const visibleAnswerImages = useMemo(
    () =>
      (currentQuestion?.images ?? []).filter(
        (image) => normalizeQuestionImageRole(image.role) === 'answer',
      ),
    [currentQuestion?.images],
  );
  useEffect(() => {
    let cancelled = false;
    const questionId = currentQuestion?.id ?? null;
    if (loadedQuestionIdRef.current !== questionId) {
      loadedQuestionIdRef.current = questionId;
      setQuestionImageUrls({});
    }
    const imagesToLoad = showAnswer
      ? [...visibleQuestionImages, ...visibleAnswerImages]
      : visibleQuestionImages;
    if (imagesToLoad.length === 0) {
      setQuestionImageUrls({});
      return;
    }
    void loadQuestionImageUrls(imagesToLoad).then((next) => {
      if (!cancelled) setQuestionImageUrls(next);
    });
    return () => {
      cancelled = true;
    };
  }, [currentQuestion?.id, showAnswer, visibleAnswerImages, visibleQuestionImages]);
  const choiceOptions = currentQuestion?.options && currentQuestion.options.length > 0 ? currentQuestion.options : null;
  const correctKeys = useMemo(
    () => (choiceOptions
      ? parseChoiceAnswer(currentQuestion?.answer, new Set(choiceOptions.map((option) => normalizeOptionKey(option.key))))
      : new Set<string>()),
    [choiceOptions, currentQuestion?.answer],
  );
  const multiChoice = (currentQuestion?.question_type ?? '').includes('multiple') || correctKeys.size > 1;
  const answerVerdict: 'correct' | 'wrong' | null =
    showAnswer && selectedKeys.length > 0 && correctKeys.size > 0
      ? (selectedKeys.length === correctKeys.size && selectedKeys.every((key) => correctKeys.has(key)) ? 'correct' : 'wrong')
      : null;
  const suggestedQuality: ReviewQuality | null = answerVerdict === 'correct' ? REVIEW_RATING_QUALITY.good : answerVerdict === 'wrong' ? REVIEW_RATING_QUALITY.again : null;
  const userAnswer = selectedKeys.length > 0 ? [...selectedKeys].sort().join('') : draftAnswer.trim() || undefined;
  const toggleOption = useCallback((key: string) => {
    setSelectedKeys((prev) => {
      if (multiChoice) return prev.includes(key) ? prev.filter((item) => item !== key) : [...prev, key];
      return prev[0] === key ? [] : [key];
    });
  }, [multiChoice]);

  const isSessionComplete =
    session.isActive &&
    session.queue.length > 0 &&
    session.currentIndex >= session.queue.length;

  // 计时器（完成后冻结，避免完成页统计数字持续跳动）
  useEffect(() => {
    if (!session.isActive || !session.startTime || belongsToOtherExam) return;
    // 新会话开始（startTime 变化）时立即校正显示，不等 1s tick
    setElapsedTime(Math.floor((Date.now() - session.startTime) / 1000));
    if (isSessionComplete) return;

    const interval = setInterval(() => {
      setElapsedTime(Math.floor((Date.now() - session.startTime!) / 1000));
    }, 1000);

    return () => clearInterval(interval);
  }, [session.isActive, session.startTime, isSessionComplete, belongsToOtherExam]);

  // 重置作答草稿与已翻面键
  useEffect(() => {
    setRevealedItemKey(null);
    setReviewConflict(null);
    setSelectedKeys([]);
    setDraftAnswer('');
  }, [session.currentIndex, session.startTime, currentItem]);

  // 处理评分
  const handleRate = useCallback(
    async (quality: ReviewQuality) => {
      if (conflictStatus || isProcessing || !currentItem || ratingInFlightRef.current) return;
      ratingInFlightRef.current = true;

      try {
        await submitReview(quality, userAnswer);

        // Read latest state after async update to avoid stale closure values
        const latestSession = useReviewPlanStore.getState().session;

        // 检查是否完成
        if (latestSession.isActive && latestSession.startTime === session.startTime &&
          latestSession.completedCount === session.completedCount + 1 &&
          latestSession.results[session.completedCount]?.planId === currentItem.plan.id &&
          latestSession.currentIndex >= latestSession.queue.length) {
          const finalStats: SessionStats = {
            completed: latestSession.completedCount,
            correct: latestSession.correctCount,
            accuracy:
              latestSession.completedCount > 0
                ? Math.round(
                    (latestSession.correctCount / latestSession.completedCount) *
                      100
                  )
                : 0,
            totalTime: elapsedTime,
          };
          onComplete?.(finalStats);
        }
      } catch (err: unknown) {
        if (useReviewPlanStore.getState().getCurrentItem() !== currentItem) return;
        if (getErrorMessage(err).includes('REVIEW_CONFLICT')) {
          setReviewConflict({ item: currentItem, status: 'changed' });
          return;
        }
        console.error('Failed to submit review:', err);
        showGlobalNotification(
          'error',
          err instanceof Error && err.message
            ? err.message
            : t('review:session.submitFailed'),
          t('review:session.submitFailedTitle'),
        );
      } finally {
        ratingInFlightRef.current = false;
      }
    },
    [conflictStatus, isProcessing, currentItem, session.startTime, session.completedCount, submitReview, userAnswer, elapsedTime, onComplete, t]
  );

  const handleReload = async () => {
    if (!currentItem || conflictStatus === 'loading') return;
    setReviewConflict({ item: currentItem, status: 'loading' });
    try {
      const refreshed = await useReviewPlanStore.getState().reloadCurrentReview();
      if (!refreshed && useReviewPlanStore.getState().getCurrentItem() === currentItem) {
        setReviewConflict({ item: currentItem, status: 'unavailable' });
      }
    } catch {
      if (useReviewPlanStore.getState().getCurrentItem() === currentItem) {
        setReviewConflict({ item: currentItem, status: 'retry' });
      }
    }
  };

  // 处理跳过
  const handleSkip = useCallback(() => {
    skipCurrentQuestion();
  }, [skipCurrentQuestion]);

  // 键盘流：空格/回车翻面，1-4 评分，→ 跳过
  // ★ 多窗口隔离：会话属于其他题目集、或宿主窗口非激活时不注册全局键盘监听，避免按键互扰
  const handleKeyDown = useCallback((event: Event) => {
    if (!session.isActive || !currentItem || conflictStatus || belongsToOtherExam || isActive === false) return;
    const e = event as KeyboardEvent;
    // 输入法组合中、长按重复、或带修饰键（Ctrl/Meta/Alt）时不拦截
    if (e.defaultPrevented || e.repeat || isComposingKeyEvent(e) || controlOwnsActivation(e)) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    // 焦点或事件目标在 <input> / <textarea> / [contenteditable="true"] 等可编辑控件内时自动屏蔽
    if (
      isEditableElement(e.target) ||
      (typeof document !== 'undefined' && isEditableElement(document.activeElement))
    ) {
      return;
    }

    const isSpace = e.key === ' ' || e.key === 'Spacebar' || e.code === 'Space';

    if (!showAnswer) {
      if (isSpace || e.key === 'Enter') {
        e.preventDefault();
        revealAnswer();
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        handleSkip();
      } else if (choiceOptions && /^[a-z]$/i.test(e.key)) {
        // 选择题：按选项字母点选
        const key = e.key.toUpperCase();
        if (choiceOptions.some((option) => normalizeOptionKey(option.key) === key)) {
          e.preventDefault();
          toggleOption(key);
        }
      }
      return;
    }

    // 答案已显示：1-4 评分（映射 Again/Hard/Good/Easy）；
    // 空格/回车 = 建议评分（作答可判对错时），否则良好（Anki 同款高频路径：一路空格过卡）
    const qualityByKey = REVIEW_QUALITY_BY_KEY;
    if (e.key in qualityByKey) {
      e.preventDefault();
      void handleRate(qualityByKey[e.key]);
    } else if (isSpace || e.key === 'Enter') {
      e.preventDefault();
      void handleRate(suggestedQuality ?? REVIEW_RATING_QUALITY.good);
    }
  }, [session.isActive, currentItem, conflictStatus, showAnswer, revealAnswer, handleRate, handleSkip, belongsToOtherExam, isActive, choiceOptions, toggleOption, suggestedQuality]);

  useEventRegistry(
    session.isActive && currentItem && !viewingHistory && !belongsToOtherExam && isActive !== false
      ? [{ target: 'window', type: 'keydown', listener: handleKeyDown }]
      : [],
    [session.isActive, currentItem, viewingHistory, belongsToOtherExam, isActive, handleKeyDown],
  );

  const finishSession = useCallback(() => {
    endSession();
    onClose?.();
  }, [endSession, onClose]);

  // 完成页「再复习一次」：按 plan.id 去重保留最新计划状态重开会话（避免 Again 重入项重复）
  const handleRestart = useCallback(() => {
    if (session.queue.length === 0) return;
    const deduped = new Map<string, typeof session.queue[number]>();
    for (const item of session.queue) {
      deduped.set(item.plan.id, item);
    }
    startSession(Array.from(deduped.values()), session.examId ?? undefined);
  }, [session.queue, session.examId, startSession]);

  // 中途离开会丢弃剩余队列的本地进度；已提交的评分已持久化，
  // 用行内二次确认（点击一次进入待确认态，4s 后回退；再次点击真正退出）。
  const handleClose = useCallback(() => {
    const hasRemainingItems =
      session.isActive && session.currentIndex < session.queue.length;
    if (!hasRemainingItems) {
      finishSession();
      return;
    }
    if (!exitArmed) {
      setExitArmed(true);
      if (exitTimerRef.current) clearTimeout(exitTimerRef.current);
      exitTimerRef.current = setTimeout(() => setExitArmed(false), 4000);
      return;
    }
    if (exitTimerRef.current) clearTimeout(exitTimerRef.current);
    setExitArmed(false);
    finishSession();
  }, [exitArmed, finishSession, session.currentIndex, session.isActive, session.queue.length]);

  // 格式化时间
  const formatTime = (seconds: number) => {
    const mins = Math.floor(seconds / 60);
    const secs = seconds % 60;
    return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
  };


  // ★ 多窗口隔离：全局会话属于另一个题目集时显示内联提示，不接管该会话
  if (belongsToOtherExam) {
    return (
      <div
        className={cn(
          'flex h-full min-h-0 flex-col items-center justify-center gap-3 p-6 text-center',
          className
        )}
      >
        <div className="flex h-12 w-12 items-center justify-center rounded-full bg-warning/10">
          <WarningCircle size={24} className="text-warning" />
        </div>
        <p className="text-sm font-medium text-foreground">
          {t('review:session.otherExamTitle')}
        </p>
        <p className="max-w-sm text-xs text-muted-foreground">
          {t('review:session.otherExamDescription')}
        </p>
        {onClose && (
          <DsButton
            variant="ghost"
            size="sm"
            onClick={onClose}
            className="mt-1 [@media(pointer:coarse)]:!min-h-11"
          >
            {t('common:close')}
          </DsButton>
        )}
      </div>
    );
  }

  // 如果会话完成，显示统计
  if (isSessionComplete) {
    return (
      <div className={cn('h-full min-h-0 bg-background', className)}>
        <CompletionStats
          stats={{
            completed: session.completedCount,
            correct: session.correctCount,
            accuracy: sessionStats.accuracy,
            totalTime: elapsedTime,
          }}
          onClose={finishSession}
          onRestart={handleRestart}
        />
      </div>
    );
  }

  // 如果没有活动会话或没有题目（空态视觉引导）
  if (!session.isActive || !currentItem) {
    return (
      <div
        data-testid="review-session-empty"
        className={cn(
          'flex min-h-[60vh] flex-col items-center justify-center gap-3 p-6 text-center',
          className
        )}
      >
        <div className="flex h-12 w-12 items-center justify-center rounded-full bg-success/10">
          <CheckCircle size={28} weight="duotone" className="text-success" aria-hidden="true" />
        </div>
        <p className="text-base font-semibold text-foreground">
          {t('review:session.noItems')}
        </p>
        <p className="max-w-sm text-xs leading-relaxed text-muted-foreground">
          {t('review:session.noItemsHint')}
        </p>
        <DsButton
          variant="ghost"
          size="sm"
          onClick={handleClose}
          className="mt-2"
        >
          {t('common:close')}
        </DsButton>
      </div>
    );
  }

  const { plan, question } = currentItem;

  if (viewingHistory && question) {
    return (
      <div className={cn('relative h-full min-h-0', className)}>
        <React.Suspense fallback={<p className="p-4">{t('common:loading')}</p>}>
          <QuestionHistoryView
            questionId={question.id}
            open
            inline
            isActive={isActive}
            showJumpToQuestion={false}
            onOpenChange={() => setHistoryItemKey(null)}
          />
        </React.Suspense>
      </div>
    );
  }

  // 题型徽章（穷举映射，含 true_false/matching/ordering/numeric 新题型）
  const typeMeta = getReviewQuestionTypeMeta(question?.question_type);
  const TypeIcon = typeMeta.Icon;

  // 结构化题型的答案对照降级显示（不适用时为 null，回退 Markdown answer）
  const structuredAnswer = question ? renderStructuredAnswer(question, t) : null;

  // 四档评分的预估间隔（优先采用后端 FSRS rating_previews，缺省时按当前计划进度给出 FSRS 间隔提示）
  const intervalPreview = resolveReviewIntervals(t, plan);

  return (
    <div className={cn('flex flex-col h-full bg-background', className)}>
      {/* 顶部进度条：进度条全宽伸展，衔接左右计数与计时，消除多余留白 */}
      <div className={cn(
        'flex-shrink-0 flex items-center justify-between gap-3 px-4 border-b border-border/40',
        hideExitButton ? 'py-2' : 'py-2.5',
      )}>
        {hideExitButton ? null : exitArmed ? (
          <DsButton
            variant="ghost"
            size="sm"
            onClick={handleClose}
            title={t('review:session.exitDescription')}
            className="min-h-11 shrink-0 gap-1.5 border-warning/40 bg-warning/10 text-xs text-warning hover:bg-warning/15 hover:text-warning"
          >
            <WarningCircle size={14} />
            {t('review:session.exitConfirm')}
          </DsButton>
        ) : (
          <DsButton
            variant="ghost"
            iconOnly
            size="sm"
            onClick={handleClose}
            aria-label={t('review:session.exitTitle')}
            className="shrink-0"
          >
            <X size={20} />
          </DsButton>
        )}

        {/* 进度指示器（全宽填充，避免短条悬在中间） */}
        <div className="flex min-w-0 flex-1 items-center gap-3">
          <span className="shrink-0 font-mono text-xs font-medium tabular-nums text-muted-foreground">
            {progress.current} / {progress.total}
          </span>
          <div className="min-w-0 flex-1">
            <Progress
              value={(session.currentIndex / progress.total) * 100}
              className="h-1.5 rounded-full [&>.bar]:duration-300 [&>.bar]:ease-standard"
            />
          </div>
        </div>

        {/* 计时器：纯状态展示，避免无功能的伪按钮 */}
        <div
          role="timer"
          aria-label={`${t('review:complete.time')}: ${formatTime(elapsedTime)}`}
          className="flex shrink-0 items-center gap-1 rounded-lg px-1.5 font-mono text-xs text-muted-foreground tabular-nums"
        >
          <Clock size={15} aria-hidden="true" />
          <span>{formatTime(elapsedTime)}</span>
        </div>
      </div>

      {/* 卡片内容区：短题居中偏上留白自然，长题可平滑滚动 */}
      <ScrollArea className="min-h-0 flex-1" viewportClassName="h-full">
        <div className="flex min-h-full flex-col justify-center px-4 py-5 pb-10">
        <Card
          key={`${session.startTime ?? 0}-${session.currentIndex}`}
          className="ui-rise-in w-full max-w-2xl mx-auto rounded-2xl border border-border/60 bg-[color:var(--surface-elevated)]/75 p-5 shadow-none"
        >
          {/* 卡片内嵌元信息头：合并原独立灰条，减少顶栏叠层 */}
          <div className="mb-4 flex flex-wrap items-center justify-between gap-2 border-b border-border/40 pb-3">
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge
                variant="secondary"
                className={cn(
                  'rounded-md px-2 py-0.5 text-xs font-medium',
                  plan.is_difficult
                    ? 'bg-warning/15 text-warning'
                    : 'bg-primary/15 text-primary'
                )}
              >
                {plan.is_difficult
                  ? t('review:status.difficult')
                  : t(`review:status.${plan.status}`, plan.status)}
              </Badge>
              {question && (
                <Badge
                  variant="secondary"
                  className="gap-1 rounded-md bg-muted/70 px-2 py-0.5 text-xs text-muted-foreground"
                >
                  <TypeIcon size={12} />
                  {t(typeMeta.labelKey)}
                </Badge>
              )}
            </div>
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              {plan.status === 'new' && plan.interval_days === 0 && plan.total_reviews === 0 ? (
                <span>{t('review:firstStudy')}</span>
              ) : (
                <span className="tabular-nums">
                  {t('review:interval')}: {plan.interval_days}
                  {t('review:days')}
                </span>
              )}
              {plan.total_reviews > 0 && (
                <span className="tabular-nums">
                  · {t('review:totalReviews')}: {plan.total_reviews}
                  {t('review:times')}
                </span>
              )}
            </div>
          </div>

          {/* 题目内容 */}
          <div className="mb-1">
            <h3 className="text-xs font-medium text-muted-foreground mb-2">
              {t('review:card.question')}
            </h3>
            {question?.materials && question.materials.length > 0 && (
              <QuestionMaterialView
                materials={question.materials}
                mode="view"
                canRevealAnswer={showAnswer}
                className="mb-3"
              />
            )}
            <div className="prose prose-base dark:prose-invert max-w-none text-lg font-medium leading-relaxed text-foreground">
              <MarkdownRenderer
                content={question?.content || t('review:unknownQuestion')}
              />
            </div>
            {question?.images?.some(image => normalizeQuestionImageRole(image.role) !== 'answer') && (
              <div className="mt-3 space-y-2" data-testid="review-question-images">
                <QuestionImagesSection
                  key={question.id}
                  images={question.images}
                  imageUrls={questionImageUrls}
                  collapsedClassName="max-h-[420px]"
                  placeholderClassName="h-24"
                  iconSize={18}
                />
              </div>
            )}
            {choiceOptions ? (
              <ReviewOptionList
                options={choiceOptions}
                correctKeys={correctKeys}
                selected={selectedKeys}
                revealed={showAnswer}
                onToggle={toggleOption}
                correctLabel={t('review:card.correctOption', { defaultValue: '正确选项' })}
              />
            ) : !showAnswer ? (
              <Textarea
                value={draftAnswer}
                onChange={(event) => setDraftAnswer(event.target.value)}
                rows={4}
                aria-label={t('review:answerFirst.yourAnswer', { defaultValue: '你的答案' })}
                placeholder={t('review:answerFirst.placeholder', { defaultValue: '先写下你的答案再看（可选，会记进复习记录）' })}
                className="mt-4 min-h-[112px] w-full resize-none rounded-xl border border-border/60 bg-background/60 px-3.5 py-3 text-lg md:text-base [@media(pointer:coarse)]:text-lg leading-relaxed text-foreground placeholder:text-muted-foreground/70"
              />
            ) : draftAnswer.trim() ? (
              <div className="mt-4 rounded-xl border border-border/60 bg-background/50 px-3.5 py-3 text-sm" data-testid="review-your-answer">
                <h3 className="mb-1 text-xs font-medium text-muted-foreground">
                  {t('review:answerFirst.yourAnswer', { defaultValue: '你的答案' })}
                </h3>
                <p className="whitespace-pre-wrap break-words text-foreground">{draftAnswer.trim()}</p>
              </div>
            ) : null}
          </div>

          {/* 答案区域：grid-rows 技巧实现 0 → auto 高度的展开动画 */}
          <div
            className={cn(
              'grid transition-[grid-template-rows,opacity] duration-200 ease-standard motion-reduce:transition-none',
              showAnswer
                ? 'mt-4 grid-rows-[1fr] opacity-100 border-t border-border/50 pt-4'
                : 'grid-rows-[0fr] opacity-0'
            )}
          >
            <div className="min-h-0 overflow-hidden">
            {showAnswer && (
              <div className="ui-rise-in">
                {/* 答案（结构化题型优先渲染答案对照，否则回退 Markdown 文本） */}
                {(structuredAnswer || question?.answer || visibleAnswerImages.length > 0) && (
                  <div className="mb-4">
                    <h3 className="text-xs font-medium text-success mb-2">
                      {t('review:card.answer')}
                    </h3>
                    <div className="p-3.5 rounded-xl bg-success/5 border border-success/20 text-foreground">
                      {(structuredAnswer || question?.answer) && (
                        structuredAnswer ?? (
                          <MarkdownRenderer content={question?.answer || ''} />
                        )
                      )}
                      {visibleAnswerImages.length > 0 && (
                        <div className="mt-2.5 space-y-2" data-testid="review-answer-images">
                          {visibleAnswerImages.map((image) => {
                            const url = questionImageUrls[image.id];
                            if (url && url !== QUESTION_IMAGE_LOAD_ERROR) {
                              return (
                                <img
                                  key={image.id}
                                  src={url}
                                  alt={image.name}
                                  className="max-h-[420px] max-w-full rounded-lg border border-border/40 object-contain"
                                />
                              );
                            }
                            if (url === QUESTION_IMAGE_LOAD_ERROR) {
                              return (
                                <p key={image.id} className="text-xs text-destructive">
                                  {t('review:card.imageMissing', { defaultValue: '图片加载失败' })}
                                </p>
                              );
                            }
                            return null;
                          })}
                        </div>
                      )}
                    </div>
                  </div>
                )}

                {/* 解析 */}
                {question && (
                  <DsButton
                    variant="ghost"
                    size="sm"
                    className="mb-3 min-h-11 gap-1.5 text-primary"
                    onClick={() => setHistoryItemKey(currentItemKey)}
                  >
                    <Clock size={16} />
                    {t('review:history.open')}
                  </DsButton>
                )}
                {question?.explanation && (
                  <div>
                    <h3 className="text-xs font-medium text-primary mb-2">
                      {t('review:card.explanation')}
                    </h3>
                    <div className="p-3.5 rounded-xl bg-primary/5 border border-primary/20 text-muted-foreground text-sm">
                      <MarkdownRenderer
                        content={question.explanation}
                      />
                    </div>
                  </div>
                )}
              </div>
            )}
            </div>
          </div>
        </Card>
        </div>
      </ScrollArea>

      {/* 底部操作区（清晰主次层级 + 移动端手势导航安全区） */}
      <div className="flex-shrink-0 border-t border-border/45 bg-[color:var(--surface-elevated)]/65 px-4 py-3 pb-[calc(0.875rem+var(--mobile-safe-area-bottom,0px))]">
        {conflictStatus ? (
          <div className="mx-auto flex max-w-2xl flex-wrap items-center justify-end gap-3">
            <p role="alert" className="min-w-48 flex-1 text-sm leading-relaxed">
              {conflictStatus === 'unavailable'
                ? t('review:session.noLongerAvailable')
                : conflictStatus === 'retry'
                  ? t('review:session.reloadFailed')
                  : t('review:session.changedWhileOpen')}
            </p>
            <div className="flex items-center gap-2">
              <DsButton variant="ghost" className="min-h-11" onClick={handleSkip}>
                {t('review:session.skipChanged')}
              </DsButton>
              <DsButton className="min-h-11" disabled={conflictStatus === 'loading'} onClick={handleReload}>
                {t('review:session.reloadCurrent')}
              </DsButton>
            </div>
          </div>
        ) : !showAnswer ? (
          /* 显示答案主操作 + 跳过次操作 */
          <div className="mx-auto flex max-w-2xl items-center gap-3">
            <DsButton
              variant="ghost"
              onClick={handleSkip}
              className="min-h-12 shrink-0 gap-2 rounded-xl border-border/70 bg-background/50 px-4 text-muted-foreground hover:bg-muted/60 hover:text-foreground"
            >
              <SkipForward size={17} />
              {t('review:action.skip')}
            </DsButton>
            <DsButton
              variant="ghost"
              onClick={revealAnswer}
              className="min-h-12 flex-1 gap-2 rounded-xl border-primary/40 bg-primary/15 px-5 font-medium text-primary hover:bg-primary/25 hover:text-primary"
            >
              <Eye size={17} />
              {userAnswer
                ? t('review:action.checkAnswer', { defaultValue: '核对答案' })
                : t('review:action.showAnswer')}
              <kbd className="hidden sm:inline-flex items-center justify-center h-4 px-1.5 rounded border border-current/30 text-2xs font-mono leading-none opacity-60">
                {t('review:keyboard.space')}
              </kbd>
            </DsButton>
          </div>
        ) : (
          /* 评分按钮：Anki 配色（红/橙/绿/蓝）+ 预估间隔标签 */
          <div className="max-w-lg mx-auto">
            {answerVerdict && (
              <p
                role="status"
                data-testid="review-verdict"
                className={cn(
                  'mb-2 text-center text-sm font-medium',
                  answerVerdict === 'correct' ? 'text-success' : 'text-destructive',
                )}
              >
                {answerVerdict === 'correct'
                  ? t('review:answerFirst.correct', { rating: t('review:rating.good'), defaultValue: '答对了，建议「{{rating}}」' })
                  : t('review:answerFirst.wrong', {
                    picked: [...selectedKeys].sort().join(''),
                    answer: [...correctKeys].sort().join(''),
                    rating: t('review:rating.again'),
                    defaultValue: '你选了 {{picked}}，正确是 {{answer}}，建议「{{rating}}」',
                  })}
              </p>
            )}
            <p
              className="text-xs text-center text-muted-foreground mb-3"
              title={`${t('review:tips.ratingTitle')} ${t('review:tips.ratingDesc')}`}
            >
              {t('review:rating.prompt')}
              <span className="hidden sm:inline text-muted-foreground/60 ml-2">
                {t('review:keyboard.ratingHint')} · {suggestedQuality !== null
                  ? t('review:keyboard.spaceSuggested', { defaultValue: '空格 = 建议评分' })
                  : t('review:keyboard.spaceGood')}
              </span>
            </p>
            {/* 评分指南：首题翻面后展示一次完整说明，之后收进上方 title */}
            {session.completedCount === 0 && (
              <p className="text-xs text-center text-muted-foreground/70 mb-3 max-w-md mx-auto">
                {t('review:tips.ratingDesc')}
              </p>
            )}
            <div className="grid grid-cols-4 gap-2">
              <RatingButton
                ratingKey="again"
                quality={REVIEW_RATING_QUALITY.again}
                label={t('review:rating.again')}
                sublabel={intervalPreview.again}
                icon={<SmileySad size={18} />}
                color="border-destructive/50 bg-destructive/5 text-destructive hover:bg-destructive/10 hover:border-destructive"
                onClick={() => handleRate(REVIEW_RATING_QUALITY.again)}
                disabled={isProcessing}
                shortcutKey="1"
                suggested={suggestedQuality === REVIEW_RATING_QUALITY.again}
              />
              <RatingButton
                ratingKey="hard"
                quality={REVIEW_RATING_QUALITY.hard}
                label={t('review:rating.hard')}
                sublabel={intervalPreview.hard}
                icon={<Smiley size={18} />}
                color="border-warning/50 bg-warning/5 text-warning hover:bg-warning/10 hover:border-warning"
                onClick={() => handleRate(REVIEW_RATING_QUALITY.hard)}
                disabled={isProcessing}
                shortcutKey="2"
              />
              <RatingButton
                ratingKey="good"
                quality={REVIEW_RATING_QUALITY.good}
                label={t('review:rating.good')}
                sublabel={intervalPreview.good}
                icon={<CheckCircle size={18} />}
                color="border-success/50 bg-success/5 text-success hover:bg-success/10 hover:border-success"
                onClick={() => handleRate(REVIEW_RATING_QUALITY.good)}
                disabled={isProcessing}
                shortcutKey="3"
                suggested={suggestedQuality === REVIEW_RATING_QUALITY.good}
              />
              <RatingButton
                ratingKey="easy"
                quality={REVIEW_RATING_QUALITY.easy}
                label={t('review:rating.easy')}
                sublabel={intervalPreview.easy}
                icon={<Lightning size={18} />}
                color="border-info/50 bg-info/5 text-info hover:bg-info/10 hover:border-info"
                onClick={() => handleRate(REVIEW_RATING_QUALITY.easy)}
                disabled={isProcessing}
                shortcutKey="4"
              />
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

export default ReviewSession;
