/**
 * 错题本视图 - 简洁风格
 */

import React, { useState, useMemo, useCallback, useEffect } from 'react';
import { cn } from '@/utils/cn';
import { CustomScrollArea } from './custom-scroll-area';
import { DsButton } from '@/components/ui/DsButton';
import { coarseHitClassFor28, coarseHitClassFor32 } from '@/components/ui/coarseHit';
import { Input } from '@/components/ui/shad/Input';
import {
  BookOpen,
  Cards,
  Check,
  MagnifyingGlass,
  Play,
  X,
  CaretRight as CaretRight,
  Trash as Trash,
  ArrowsClockwise as ArrowClockwise,
  Lightning as Lightning,
  Trophy as Award,
} from '@phosphor-icons/react';
import { SegmentedControl } from '@/components/ui/SegmentedControl';
import { getReviewQuestionTypeMeta } from '@/components/review/reviewQuestionTypeMeta';
import { ERROR_CAUSE_STYLE, getErrorCauses } from '@/components/review/errorCauses';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { generateCardsFromText } from '@/features/anki/generateCardsFromText';
import { CardMathText } from '@/features/flashcards/cardMathPreview';
import { useMotionPresence } from '@/hooks/useMotionPresence';
import { practiceAnswerText } from '@/components/practice/practiceAnswerText';
import { getErrorMessage } from '@/utils/errorUtils';
import { useTranslation, Trans } from 'react-i18next';
import type { Question, QuestionBankStats, Difficulty } from '@/api/questionBankApi';
import './ReviewQuestionsView.css';

/** 错题排序方式：默认（题目顺序）/ 错误次数 / 最近错误 */
type ReviewSortBy = 'default' | 'errors' | 'recent';

/** 把选中的错题整理成制卡素材：题干 + 我的答案 + 正确答案 + 解析 */
function buildCardSourceFromQuestions(
  questions: Question[],
  labels: {
    question: string;
    myAnswer: string;
    correctAnswer: string;
    explanation: string;
    noAnswer: string;
  },
): string {
  return questions
    .map((question, index) => {
      const lines = [
        `${index + 1}. ${labels.question}: ${question.content || question.ocrText || ''}`.trim(),
        `${labels.myAnswer}: ${question.userAnswer?.trim() || labels.noAnswer}`,
        `${labels.correctAnswer}: ${question.answer?.trim() || ''}`.trim(),
      ];
      if (question.explanation?.trim()) {
        lines.push(`${labels.explanation}: ${question.explanation.trim()}`);
      }
      return lines.join('\n');
    })
    .join('\n\n');
}

export interface ReviewQuestionsViewProps {
  /** 所有题目（组件内部会过滤出 review 状态的） */
  questions: Question[];
  /** 统计信息 */
  stats?: QuestionBankStats;
  /** 点击题目进入练习 */
  onQuestionClick?: (index: number) => void;
  /** 开始复习（进入 review_first 练习模式） */
  onStartReview?: () => void;
  /** 重置题目进度（将 review 状态重置为 new） */
  onResetProgress?: (questionIds: string[]) => Promise<void>;
  /** 删除题目 */
  onDelete?: (questionIds: string[]) => Promise<void>;
  className?: string;
}

const DIFFICULTY_CONFIG: Record<Difficulty, { color: string }> = {
  easy: { color: 'text-success' },
  medium: { color: 'text-warning' },
  hard: { color: 'text-destructive/80' },
  very_hard: { color: 'text-destructive' },
};

const DIFFICULTY_ORDER: readonly Difficulty[] = ['easy', 'medium', 'hard', 'very_hard'];

/** 展开错题对比时，将客观题选项字母或结构化作答还原为学生易读文本 */
function formatMistakeAnswerDisplay(
  question: Question,
  raw: string | null | undefined,
  trueFalseLabels: { true: string; false: string },
): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return '';
  if (question.questionType === 'true_false' && (trimmed === 'true' || trimmed === 'false')) {
    return trueFalseLabels[trimmed];
  }
  if (question.options && question.options.length > 0) {
    const normalizedKeys = trimmed
      .toUpperCase()
      .replace(/[,，\s]+/g, '')
      .split('');
    const matched = question.options.filter((opt) =>
      normalizedKeys.includes(opt.key.toUpperCase()),
    );
    if (matched.length > 0 && matched.length === normalizedKeys.length) {
      return matched.map((opt) => `${opt.key}. ${opt.content}`).join('\n');
    }
  }
  return practiceAnswerText(question, trimmed);
}

/**
 * 错题统计行（纯字阶数值 + 同行开始复习动作，零彩色圆点，难度胶囊支持点击筛选）
 */
const ReviewStatsCard: React.FC<{
  reviewQuestions: Question[];
  totalQuestions: number;
  stats?: QuestionBankStats;
  difficultyFilter?: Difficulty | 'all';
  onDifficultyToggle?: (difficulty: Difficulty) => void;
  onStartReview?: () => void;
}> = ({ reviewQuestions, stats, difficultyFilter = 'all', onDifficultyToggle, onStartReview }) => {
  const { t } = useTranslation(['review', 'practice']);
  const reviewCount = reviewQuestions.length;
  const totalAttempts = reviewQuestions.reduce((sum, q) => sum + (q.attemptCount || 0), 0);
  const avgAttempts = reviewCount > 0 ? (totalAttempts / reviewCount).toFixed(1) : '0';

  const byDifficulty = useMemo(() => {
    const counts: Record<string, number> = { easy: 0, medium: 0, hard: 0, very_hard: 0, unknown: 0 };
    reviewQuestions.forEach((q) => {
      const diff = q.difficulty || 'unknown';
      counts[diff] = (counts[diff] || 0) + 1;
    });
    return counts;
  }, [reviewQuestions]);

  const masteredCount = stats?.mastered || 0;
  const progressPercent = (masteredCount + reviewCount) > 0
    ? (masteredCount / (masteredCount + reviewCount)) * 100
    : 100;

  return (
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 text-sm">
      <div className="flex flex-wrap items-baseline gap-x-3.5 gap-y-1">
        <div className="inline-flex items-baseline gap-1">
          <span className="font-mono font-semibold tabular-nums text-foreground">{reviewCount}</span>
          <span className="text-muted-foreground">{t('review:questions.toReview')}</span>
        </div>

        <div className="inline-flex items-baseline gap-1">
          <span className="font-mono font-semibold tabular-nums text-foreground">{masteredCount}</span>
          <span className="text-muted-foreground">{t('review:questions.mastered')}</span>
        </div>

        <div className="hidden text-muted-foreground sm:inline-flex sm:items-baseline">
          <Trans
            i18nKey="review:questions.avgAttempts"
            values={{ count: avgAttempts }}
            components={{ bold: <span className="font-mono font-semibold tabular-nums text-foreground" /> }}
          />
        </div>

        <div className="inline-flex items-baseline gap-1">
          <span className="font-mono font-semibold tabular-nums text-foreground">{Math.round(progressPercent)}%</span>
          <span className="text-muted-foreground">{t('review:questions.masteryRate')}</span>
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-2">
        {reviewCount > 0 && (
          <div className="hidden md:flex items-center gap-1 font-mono text-xs tabular-nums">
            {DIFFICULTY_ORDER.map((diff) => {
              const count = byDifficulty[diff] ?? 0;
              const active = difficultyFilter === diff;
              if (count <= 0 && !active) return null;
              return (
                <DsButton
                  key={diff}
                  variant="ghost"
                  size="sm"
                  aria-pressed={active}
                  onClick={() => onDifficultyToggle?.(diff)}
                  className={cn(
                    '!h-7 !min-h-0 !px-2 !py-0 !rounded-pill gap-1 text-xs transition-colors motion-reduce:transition-none',
                    coarseHitClassFor28,
                    DIFFICULTY_CONFIG[diff].color,
                    active ? 'bg-foreground/[0.08] ring-1 ring-border font-semibold' : 'hover:bg-foreground/[0.04]',
                  )}
                >
                  <span className="font-sans text-xs">{t(`review:questions.difficulty.${diff}`)}</span>
                  <span>{count}</span>
                </DsButton>
              );
            })}
          </div>
        )}

        {onStartReview && (
          <DsButton
            variant="ghost"
            size="sm"
            onClick={onStartReview}
            className={cn(
              '!h-8 !min-h-0 shrink-0 gap-1.5 rounded-lg bg-primary/10 !px-3 text-sm font-medium text-primary hover:bg-primary/15',
              coarseHitClassFor32,
            )}
          >
            <Lightning size={14} />
            {t('review:questions.startReview', { count: reviewQuestions.length })}
          </DsButton>
        )}
      </div>
    </div>
  );
};

/**
 * 错题卡片
 *
 * 行点击内联展开「我的答案 vs 正确答案」对比 + 快速重做入口（无弹窗）。
 */
const ReviewQuestionCard: React.FC<{
  question: Question;
  originalIndex: number;
  isSelected: boolean;
  isExpanded: boolean;
  onSelect: (selected: boolean) => void;
  onToggleExpand: () => void;
  onRedo?: () => void;
}> = ({ question, originalIndex, isSelected, isExpanded, onSelect, onToggleExpand, onRedo }) => {
  const { t } = useTranslation(['review', 'practice']);
  const presence = useMotionPresence(isExpanded, { exitMs: 200, enter: 'transition' });
  const attemptCount = question.attemptCount || 0;
  const correctCount = question.correctCount || 0;
  const errorRate = attemptCount > 0 ? ((attemptCount - correctCount) / attemptCount * 100).toFixed(0) : '100';
  const typeMeta = getReviewQuestionTypeMeta(question.questionType);
  const TypeIcon = typeMeta.Icon;
  const errorCauses = useMemo(() => getErrorCauses(question), [question]);
  
  // 格式化最后尝试时间
  const lastAttemptText = useMemo(() => {
    if (!question.lastAttemptAt) return t('review:questions.neverPracticed');
    const date = new Date(question.lastAttemptAt);
    const now = new Date();
    const diffMs = now.getTime() - date.getTime();
    const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));
    
    if (diffDays === 0) return t('review:questions.today');
    if (diffDays === 1) return t('review:questions.yesterday');
    if (diffDays < 7) return t('review:questions.daysAgo', { count: diffDays });
    if (diffDays < 30) return t('review:questions.weeksAgo', { count: Math.floor(diffDays / 7) });
    return t('review:questions.monthsAgo', { count: Math.floor(diffDays / 30) });
  }, [question.lastAttemptAt, t]);

  const [explanationExpanded, setExplanationExpanded] = useState(false);
  const trueFalseLabels = useMemo(
    () => ({ true: t('practice:batch.true'), false: t('practice:batch.false') }),
    [t],
  );
  const formattedUserAnswer = useMemo(
    () => formatMistakeAnswerDisplay(question, question.userAnswer, trueFalseLabels),
    [question, trueFalseLabels],
  );
  const formattedCorrectAnswer = useMemo(
    () => formatMistakeAnswerDisplay(question, question.answer, trueFalseLabels),
    [question, trueFalseLabels],
  );
  const hasUserAnswer = Boolean(formattedUserAnswer);
  const stemText = question.content || question.ocrText || '';
  const explanationText = question.explanation?.trim() || '';
  const isLongExplanation = explanationText.length > 220 || explanationText.split('\n').length > 4;

  return (
    <div
      className={cn(
        'rounded-lg border border-transparent transition-colors motion-reduce:transition-none',
        // 长列表渲染优化：视口外卡片跳过渲染（记忆上次尺寸避免滚动条跳动）
        '[content-visibility:auto] [contain-intrinsic-size:auto_52px]',
        isSelected && 'bg-warning/10 border-warning/25',
        !isSelected && isExpanded && 'bg-muted/35 border-border/45',
        !isSelected && !isExpanded && 'hover:bg-accent/70 hover:border-border/35'
      )}
    >
      <div className="group flex items-center gap-2 px-2 py-1.5 [@media(pointer:coarse)]:min-h-11">
        {/* 复选框：触控命中区 ≥44px（coarse 指针，含平板），视觉盒保持 16px */}
        <button
          type="button"
          role="checkbox"
          aria-checked={isSelected}
          aria-label={t('review:questions.selectQuestion', { label: question.questionLabel || `Q${originalIndex + 1}` })}
          className="flex h-6 w-6 shrink-0 items-center justify-center [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:w-11 [@media(pointer:coarse)]:-my-2 [@media(pointer:coarse)]:-ml-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-md"
          onClick={(e) => {
            e.stopPropagation();
            onSelect(!isSelected);
          }}
        >
          <span
            aria-hidden="true"
            className={cn(
              'flex h-4 w-4 items-center justify-center rounded-sm border transition-colors',
              isSelected
                ? 'border-warning bg-warning text-warning-foreground'
                : 'border-muted-foreground/40 text-transparent hover:border-warning'
            )}
          >
            {isSelected && <Check size={10} />}
          </span>
        </button>

        <button
          type="button"
          onClick={onToggleExpand}
          aria-expanded={isExpanded}
          className="flex min-w-0 flex-1 items-center gap-3 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-md"
        >
          {/* 题号 */}
          <span className="w-10 shrink-0 font-mono text-sm font-medium tabular-nums text-muted-foreground">
            {question.questionLabel || `Q${originalIndex + 1}`}
          </span>
          {/* 题型（穷举映射，含新题型；窄屏仅图标） */}
          <span
            className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground"
            title={t(typeMeta.labelKey)}
          >
            <TypeIcon size={13} />
            <span className="hidden md:inline">{t(typeMeta.labelKey)}</span>
          </span>
          {/* 难度指示器 */}
          {question.difficulty && (
            <span className={cn('shrink-0 text-xs font-medium', DIFFICULTY_CONFIG[question.difficulty].color)}>
              {t(`review:questions.difficulty.${question.difficulty}`)}
            </span>
          )}

          {/* 题目内容 */}
          <p className="rqv-math flex-1 truncate text-sm text-foreground/80">
            {stemText ? <CardMathText text={stemText} inline /> : t('review:questions.noContent')}
          </p>

          {/* 错因标签（首个；完整列表见展开明细） */}
          {errorCauses.length > 0 && (
            <span
              className={cn(
                'hidden sm:inline-flex shrink-0 items-center rounded-pill px-1.5 py-0.5 text-2xs font-medium',
                ERROR_CAUSE_STYLE[errorCauses[0]]
              )}
            >
              {t(`review:questions.errorCause.${errorCauses[0]}`)}
            </span>
          )}

          {/* 统计信息 */}
          <div className="flex shrink-0 items-center gap-3 font-mono text-xs tabular-nums text-muted-foreground">
            <span>{t('review:questions.attemptCount', { count: attemptCount })}</span>
            <span className="font-medium text-destructive">{errorRate}%</span>
            <span className="hidden font-sans sm:inline">{lastAttemptText}</span>
          </div>

          <CaretRight
            size={16}
            className={cn(
              'shrink-0 transition-transform duration-200 ease-standard motion-reduce:transition-none',
              isExpanded
                ? 'rotate-90 text-muted-foreground/60'
                : 'text-muted-foreground/0 group-hover:text-muted-foreground/60 [@media(pointer:coarse)]:text-muted-foreground/40'
            )}
          />
        </button>
      </div>

      {/* 内联展开：我的答案 vs 正确答案对比 + 快速重做（grid-rows 平滑展开/收起动画） */}
      {presence.mounted && (
        <div
          aria-hidden={presence.exiting ? true : undefined}
          className={cn(
            'grid transition-[grid-template-rows,opacity] duration-200 ease-standard motion-reduce:transition-none',
            presence.shown ? 'grid-rows-[1fr] opacity-100' : 'grid-rows-[0fr] opacity-0'
          )}
        >
          <div className="min-h-0 overflow-hidden">
            <div className="rqv-math px-2 pb-2.5 pt-0.5 sm:pl-[4.5rem]">
              {/* 错因标签完整列表（窄屏行内只显示首个，这里补全） */}
              {errorCauses.length > 0 && (
                <div className="mb-2 flex flex-wrap items-center gap-1.5">
                  {errorCauses.map((cause) => (
                    <span
                      key={cause}
                      className={cn(
                        'inline-flex items-center rounded-pill px-1.5 py-0.5 text-2xs font-medium',
                        ERROR_CAUSE_STYLE[cause]
                      )}
                    >
                      {t(`review:questions.errorCause.${cause}`)}
                    </span>
                  ))}
                </div>
              )}
              <div className="grid gap-4 border-t border-border/35 pt-2.5 sm:grid-cols-2">
                {/* 我的答案：仅对判定符号与标签着色，不铺满红底告警框 */}
                <div className="min-w-0 pl-0.5">
                  <p className="mb-1 flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                    <X size={12} weight="bold" className="text-destructive" />
                    {t('review:questions.myAnswer')}
                  </p>
                  <p className={cn(
                    'text-sm leading-relaxed break-words whitespace-pre-wrap',
                    hasUserAnswer ? 'text-foreground/90 underline decoration-destructive/45 decoration-wavy underline-offset-4' : 'italic text-muted-foreground'
                  )}>
                    {hasUserAnswer
                      ? <CardMathText text={formattedUserAnswer} />
                      : t('review:questions.noAnswerRecorded')}
                  </p>
                </div>
                {/* 正确答案：仅对判定符号与标签着色，不铺满绿底告警框 */}
                <div className="min-w-0 sm:border-l sm:border-border/35 sm:pl-4">
                  <p className="mb-1 flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                    <Check size={12} weight="bold" className="text-success" />
                    {t('review:questions.correctAnswer')}
                  </p>
                  <p className={cn(
                    'text-sm leading-relaxed break-words whitespace-pre-wrap',
                    formattedCorrectAnswer ? 'font-medium text-foreground' : 'italic text-muted-foreground'
                  )}>
                    {formattedCorrectAnswer
                      ? <CardMathText text={formattedCorrectAnswer} />
                      : t('review:questions.noContent')}
                  </p>
                </div>
              </div>

              {/* 解析（书页式 2px 左侧竖线引导 + 超长展开全文，替代蓝底告警框与静默截断） */}
              {explanationText && (
                <div className="mt-3 border-l-2 border-border/70 pl-3">
                  <p className="mb-1 text-xs font-medium text-muted-foreground">
                    {t('review:questions.explanation')}
                  </p>
                  <p
                    className={cn(
                      'text-sm leading-relaxed text-foreground/85 break-words whitespace-pre-wrap',
                      isLongExplanation && !explanationExpanded && 'line-clamp-4',
                    )}
                  >
                    <CardMathText text={explanationText} />
                  </p>
                  {isLongExplanation && (
                    <DsButton
                      variant="ghost"
                      size="sm"
                      onClick={(e) => {
                        e.stopPropagation();
                        setExplanationExpanded((prev) => !prev);
                      }}
                      className="mt-1 !px-1.5 text-xs font-medium text-muted-foreground hover:text-foreground"
                    >
                      {explanationExpanded
                        ? t('practice:editor.collapseExplanation')
                        : t('practice:editor.expandExplanation')}
                    </DsButton>
                  )}
                </div>
              )}

              {/* 快速重做入口 */}
              {onRedo && (
                <div className="mt-2 flex justify-end">
                  <DsButton
                    variant="warning"
                    size="sm"
                    onClick={onRedo}
                    className="gap-1.5 text-xs"
                  >
                    <ArrowClockwise size={13} />
                    {t('review:questions.redo')}
                  </DsButton>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

/**
 * 错题清空与整库掌握是两种状态。奖杯仅用于整库掌握。
 */
const EmptyState: React.FC<{
  hasPracticedAny: boolean;
  total: number;
  masteredCount: number;
  onPractice?: () => void;
}> = ({ hasPracticedAny, total, masteredCount, onPractice }) => {
  const allMastered = total > 0 && total === masteredCount;
  const { t } = useTranslation(['review', 'practice']);
  return (
    <div className="ui-rise-in motion-reduce:animate-none flex h-full flex-col items-center justify-center px-6 py-12 text-center">
      {allMastered ? (
        <Award size={26} className="mb-3 text-success/80" aria-hidden="true" />
      ) : (
        <BookOpen size={26} className="mb-3 text-muted-foreground/70" aria-hidden="true" />
      )}
      <h3 className="mb-1.5 text-sm font-medium text-foreground">
        {allMastered ? t('review:questions.emptyTitle')
          : hasPracticedAny ? t('practice:reviewView.caughtUpTitle') : t('practice:reviewView.noPracticeYetTitle')}
      </h3>
      {allMastered ? (
        <p className="max-w-sm text-sm text-muted-foreground">
          <Trans i18nKey="review:questions.emptyDesc" components={{ br: <br /> }} />
        </p>
      ) : (
        <p className="max-w-sm text-xs leading-relaxed text-muted-foreground">
          {hasPracticedAny
            ? t('practice:reviewView.caughtUpDesc', { count: masteredCount, total })
            : t('practice:reviewView.noPracticeYetDesc')}
        </p>
      )}
      {allMastered && (
        <span className="mt-3 inline-flex items-center gap-1.5 rounded-pill border border-success/25 bg-success/10 px-2.5 py-0.5 font-mono text-xs tabular-nums text-success">
          <Check size={12} weight="bold" aria-hidden="true" />
          {t('practice:reviewView.masteredBadge', { count: masteredCount })}
        </span>
      )}
      <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
        {!allMastered && onPractice && (
          <DsButton variant="primary" size="sm" onClick={onPractice}>
            <Play size={13} weight="fill" />
            {t(hasPracticedAny ? 'practice:reviewView.continuePractice' : 'practice:reviewView.startFirstPractice')}
          </DsButton>
        )}
        <DsButton
          variant="outline"
          size="sm"
          onClick={() => {
            void import('@/features/learning-hub/mistakeBook/mistakeBookNavigation')
              .then(({ openMistakeBook }) => openMistakeBook());
          }}
        >
          {t('review:questions.allMistakes')}
        </DsButton>
      </div>
    </div>
  );
};

export const ReviewQuestionsView: React.FC<ReviewQuestionsViewProps> = ({
  questions,
  stats,
  onQuestionClick,
  onStartReview,
  onResetProgress,
  onDelete,
  className,
}) => {
  const { t } = useTranslation(['review', 'practice', 'common']);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [isOperating, setIsOperating] = useState(false);
  // 展开中的错题（互斥展开：一次只看一题的答案对比）
  const [expandedId, setExpandedId] = useState<string | null>(null);
  // 排序方式：默认题目顺序 / 错误次数降序 / 最近错误在前
  const [sortBy, setSortBy] = useState<ReviewSortBy>('default');
  // 筛选状态：搜索词 + 难度筛选
  const [searchQuery, setSearchQuery] = useState('');
  const [difficultyFilter, setDifficultyFilter] = useState<Difficulty | 'all'>('all');
  // Keep the impact visible until the user confirms, cancels, or changes
  // the selection. A second tap in the original spot must not clear history.
  const [armedAction, setArmedAction] = useState<'delete' | 'reset' | null>(null);
  const disarm = useCallback(() => setArmedAction(null), []);

  // 过滤出需要复习的题目
  const reviewQuestions = useMemo(() => {
    return questions.filter(q => q.status === 'review');
  }, [questions]);

  // 错题集合变化时清理失效的选中项并撤销待确认态，避免对已移出列表的题目误操作
  useEffect(() => {
    const validIds = new Set(reviewQuestions.map((q) => q.id));
    setSelectedIds((prev) => {
      if (prev.size === 0) return prev;
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (validIds.has(id)) {
          next.add(id);
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    disarm();
  }, [reviewQuestions, disarm]);

  // 排序后的错题列表（默认保持题目原顺序；排序均为稳定排序）
  const sortedReviewQuestions = useMemo(() => {
    if (sortBy === 'default') return reviewQuestions;
    const list = [...reviewQuestions];
    if (sortBy === 'errors') {
      list.sort((a, b) => {
        const errA = (a.attemptCount || 0) - (a.correctCount || 0);
        const errB = (b.attemptCount || 0) - (b.correctCount || 0);
        return errB - errA;
      });
    } else {
      list.sort((a, b) => {
        const timeA = a.lastAttemptAt ? new Date(a.lastAttemptAt).getTime() : 0;
        const timeB = b.lastAttemptAt ? new Date(b.lastAttemptAt).getTime() : 0;
        return timeB - timeA;
      });
    }
    return list;
  }, [reviewQuestions, sortBy]);

  const trimmedSearch = searchQuery.trim().toLowerCase();
  const hasActiveFilters = Boolean(trimmedSearch || difficultyFilter !== 'all');

  const filteredReviewQuestions = useMemo(() => {
    if (!hasActiveFilters) return sortedReviewQuestions;
    return sortedReviewQuestions.filter((q) => {
      if (difficultyFilter !== 'all' && q.difficulty !== difficultyFilter) return false;
      if (trimmedSearch) {
        const stem = (q.content || q.ocrText || '').toLowerCase();
        const label = (q.questionLabel || '').toLowerCase();
        if (!stem.includes(trimmedSearch) && !label.includes(trimmedSearch)) return false;
      }
      return true;
    });
  }, [sortedReviewQuestions, hasActiveFilters, difficultyFilter, trimmedSearch]);

  const clearReviewFilters = useCallback(() => {
    setSearchQuery('');
    setDifficultyFilter('all');
  }, []);

  const handleDifficultyToggle = useCallback((difficulty: Difficulty) => {
    setDifficultyFilter((prev) => (prev === difficulty ? 'all' : difficulty));
  }, []);

  // 生成卡片：把选中的错题送进现有制卡链路（CardForge 批次任务）
  const [isGeneratingCards, setIsGeneratingCards] = useState(false);
  const selectedQuestions = useMemo(
    () => reviewQuestions.filter((q) => selectedIds.has(q.id)),
    [reviewQuestions, selectedIds],
  );
  const generateCardsDisabledReason = selectedQuestions.length === 0
    ? t('review:questions.generateCardsNeedSelection')
    : null;

  const handleGenerateCards = useCallback(async () => {
    if (selectedQuestions.length === 0 || isGeneratingCards) return;
    setIsGeneratingCards(true);
    try {
      const content = buildCardSourceFromQuestions(selectedQuestions, {
        question: t('review:questions.cardSource.question'),
        myAnswer: t('review:questions.myAnswer'),
        correctAnswer: t('review:questions.correctAnswer'),
        explanation: t('review:questions.explanation'),
        noAnswer: t('review:questions.noAnswerRecorded'),
      });
      await generateCardsFromText({
        content,
        deckName: t('review:questions.cardSource.deckName'),
        requirements: t('review:questions.cardSource.requirements'),
        maxCards: Math.max(selectedQuestions.length, 5),
        messages: {
          tooShort: t('review:questions.generateCardsTooShort'),
          started: t('review:questions.generateCardsStarted'),
          failed: t('review:questions.generateCardsFailed'),
          openTaskDashboard: t('review:questions.openTaskDashboard'),
        },
      });
    } finally {
      setIsGeneratingCards(false);
    }
  }, [selectedQuestions, isGeneratingCards, t]);

  // 获取原始索引映射
  const originalIndexMap = useMemo(() => {
    const map = new Map<string, number>();
    questions.forEach((q, idx) => map.set(q.id, idx));
    return map;
  }, [questions]);

  // 切换选择（选择集变化时撤销待确认态，避免确认数量与实际不一致）
  const toggleSelect = useCallback((id: string, selected: boolean) => {
    disarm();
    setSelectedIds(prev => {
      const next = new Set(prev);
      if (selected) {
        next.add(id);
      } else {
        next.delete(id);
      }
      return next;
    });
  }, [disarm]);

  // 全选/取消全选（在筛选激活时作用于当前可见错题列表）
  const allVisibleSelected = filteredReviewQuestions.length > 0
    && filteredReviewQuestions.every((q) => selectedIds.has(q.id));
  const toggleSelectAll = useCallback(() => {
    disarm();
    if (allVisibleSelected) {
      setSelectedIds((prev) => {
        if (!hasActiveFilters) return new Set();
        const next = new Set(prev);
        for (const q of filteredReviewQuestions) next.delete(q.id);
        return next;
      });
    } else {
      setSelectedIds((prev) => {
        const next = new Set(prev);
        for (const q of filteredReviewQuestions) next.add(q.id);
        return next;
      });
    }
  }, [allVisibleSelected, filteredReviewQuestions, hasActiveFilters, disarm]);

  // 重置选中题目进度（成功提示由宿主 onResetProgress 统一发出，避免重复弹出）
  const handleResetProgress = useCallback(async () => {
    const questionIds = selectedQuestions.map((q) => q.id);
    if (questionIds.length === 0 || !onResetProgress) return;
    disarm();
    setIsOperating(true);
    try {
      await onResetProgress(questionIds);
      setSelectedIds(new Set());
    } catch (err: unknown) {
      const alreadyNotified =
        err instanceof Error && (err as Error & { __notified?: boolean }).__notified === true;
      if (!alreadyNotified) {
        showGlobalNotification('error', `${t('practice:questionBank.resetFailed')}: ${getErrorMessage(err)}`);
      }
    } finally {
      setIsOperating(false);
    }
  }, [selectedQuestions, onResetProgress, disarm, t]);

  // 删除选中题目
  const handleDelete = useCallback(async () => {
    const questionIds = selectedQuestions.map((q) => q.id);
    if (questionIds.length === 0 || !onDelete) return;
    disarm();
    setIsOperating(true);
    try {
      await onDelete(questionIds);
      setSelectedIds(new Set());
      showGlobalNotification('success', t('practice:questionBank.deleteSuccess', { count: questionIds.length }));
    } catch (err: unknown) {
      showGlobalNotification('error', `${t('practice:questionBank.deleteFailed')}: ${getErrorMessage(err)}`);
    } finally {
      setIsOperating(false);
    }
  }, [selectedQuestions, onDelete, disarm, t]);

  // 快速重做：跳转到该题练习
  const handleRedoQuestion = useCallback((questionId: string) => {
    const originalIndex = originalIndexMap.get(questionId);
    if (originalIndex !== undefined) {
      onQuestionClick?.(originalIndex);
    }
  }, [originalIndexMap, onQuestionClick]);

  // 行点击：内联展开/收起答案对比
  const handleToggleExpand = useCallback((questionId: string) => {
    setExpandedId((prev) => (prev === questionId ? null : questionId));
  }, []);

  // 空状态
  if (reviewQuestions.length === 0) {
    const masteredCount = stats?.mastered ?? questions.filter((q) => q.status === 'mastered').length;
    const hasPracticedAny = masteredCount > 0 || (stats?.inProgress ?? 0) > 0 ||
      questions.some((q) => (q.attemptCount || 0) > 0 || q.status === 'in_progress');
    const next = questions.findIndex(q => q.status !== 'mastered');
    return (
      <EmptyState
        hasPracticedAny={hasPracticedAny}
        total={stats?.total ?? questions.length}
        masteredCount={masteredCount}
        onPractice={onQuestionClick && next >= 0 ? () => onQuestionClick(next) : undefined}
      />
    );
  }

  return (
    <div className={cn('flex flex-col h-full', className)}>
      {/* 顶栏减层：微指标与开始复习同行 + 排序/批量动作紧凑排布 */}
      <div className="flex-shrink-0 space-y-2 border-b border-border/35 px-3 py-2 sm:px-4">
        <ReviewStatsCard
          reviewQuestions={reviewQuestions}
          totalQuestions={questions.length}
          stats={stats}
          difficultyFilter={difficultyFilter}
          onDifficultyToggle={handleDifficultyToggle}
          onStartReview={onStartReview}
        />

        <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5">
          {/* 左侧：排序分段控制器 + 全选 */}
          <div className="flex flex-wrap items-center gap-1.5">
            <SegmentedControl<ReviewSortBy>
              ariaLabel={t('review:questions.sortLabel')}
              size="compact"
              className="!h-8 !items-center !gap-0.5 !rounded-lg !bg-muted/60 !p-0.5"
              itemClassName={cn(
                '!h-7 !min-h-0 !rounded-md !px-2.5 !py-0 !text-xs sm:!text-sm !font-medium whitespace-nowrap',
                coarseHitClassFor28,
              )}
              value={sortBy}
              onValueChange={setSortBy}
              options={[
                { value: 'default', label: t('review:questions.sortDefault') },
                { value: 'errors', label: t('review:questions.sortByErrors') },
                { value: 'recent', label: t('review:questions.sortByRecent') },
              ]}
            />
            <DsButton
              variant="ghost"
              size="sm"
              onClick={toggleSelectAll}
              disabled={filteredReviewQuestions.length === 0}
              className={cn(
                '!h-8 !min-h-0 !px-2 text-xs sm:text-sm text-muted-foreground hover:text-foreground hover:bg-[var(--interactive-hover)]',
                coarseHitClassFor32,
              )}
            >
              {allVisibleSelected ? t('review:questions.cancel') : t('review:questions.selectAll')}
            </DsButton>
          </div>

          {/* 右侧：生成卡片 + 跨题目集错题入口 + 选中批量操作 */}
          <div className="flex flex-wrap items-center gap-1.5">
            <DsButton
              variant="ghost"
              size="sm"
              onClick={() => void handleGenerateCards()}
              disabled={Boolean(generateCardsDisabledReason) || isGeneratingCards}
              title={generateCardsDisabledReason ?? undefined}
              aria-describedby={generateCardsDisabledReason ? 'review-generate-cards-reason' : undefined}
              className={cn(
                '!h-8 !min-h-0 gap-1 rounded-md bg-foreground/[0.04] !px-2.5 text-xs sm:text-sm hover:bg-foreground/[0.08]',
                coarseHitClassFor32,
              )}
            >
              <Cards size={14} />
              {isGeneratingCards
                ? t('review:questions.generateCardsRunning')
                : t('review:questions.generateCards', { count: selectedQuestions.length })}
            </DsButton>
            {generateCardsDisabledReason && (
              <span id="review-generate-cards-reason" className="sr-only">
                {generateCardsDisabledReason}
              </span>
            )}
            <DsButton
              variant="ghost"
              size="sm"
              className={cn(
                '!h-8 !min-h-0 shrink-0 !px-2 text-xs sm:text-sm text-muted-foreground hover:text-foreground',
                coarseHitClassFor32,
              )}
              onClick={() => {
                void import('@/features/learning-hub/mistakeBook/mistakeBookNavigation')
                  .then(({ openMistakeBook }) => openMistakeBook());
              }}
            >
              {t('review:questions.allMistakes')}
            </DsButton>

            {selectedQuestions.length > 0 && (
              <>
                <DsButton
                  variant="ghost"
                  size="sm"
                  onClick={() => setArmedAction('reset')}
                  disabled={isOperating || !onResetProgress}
                  aria-expanded={armedAction === 'reset'}
                  className={cn('!h-8 !min-h-0 !px-2 text-xs text-info hover:bg-info/10 disabled:opacity-50 sm:text-sm', coarseHitClassFor32)}
                >
                  <ArrowClockwise className="h-3.5 w-3.5" />
                  {t('review:questions.reset')}
                </DsButton>
                <DsButton
                  variant="ghost"
                  size="sm"
                  onClick={() => setArmedAction('delete')}
                  disabled={isOperating || !onDelete}
                  aria-expanded={armedAction === 'delete'}
                  className={cn('!h-8 !min-h-0 !px-2 text-xs text-destructive hover:bg-destructive/10 disabled:opacity-50 sm:text-sm', coarseHitClassFor32)}
                >
                  <Trash size={13} />
                  {t('review:questions.delete')}
                </DsButton>
              </>
            )}
          </div>
        </div>

        {armedAction && selectedQuestions.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 rounded-lg border border-warning/40 bg-warning/5 px-3 py-2">
            <p id="review-action-impact" role="status" className="min-w-0 flex-1 basis-64 text-xs leading-relaxed text-foreground">
              {t(armedAction === 'reset' ? 'practice:questionBank.confirmResetDescDetail' : 'practice:questionBank.confirmDeleteDesc',
                { count: selectedQuestions.length })}
            </p>
            <div className="ml-auto flex flex-wrap justify-end gap-2">
              <DsButton variant="ghost" size="sm" onClick={disarm} className={coarseHitClassFor32}>
                {t('common:actions.cancel')}
              </DsButton>
              <DsButton
                variant="danger" size="sm" aria-describedby="review-action-impact"
                disabled={isOperating || (armedAction === 'reset' ? !onResetProgress : !onDelete)}
                onClick={() => { if (armedAction === 'reset') void handleResetProgress(); else void handleDelete(); }}
                className={coarseHitClassFor32}
              >
                {t(armedAction === 'reset' ? 'review:questions.confirmReset' : 'review:questions.confirmDelete',
                  { count: selectedQuestions.length })}
              </DsButton>
            </div>
          </div>
        )}

        {/* 轻量错题检索条：支持关键词/题号过滤 + 一键清空筛选 */}
        {reviewQuestions.length >= 2 && (
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative min-w-0 flex-1 sm:max-w-xs">
              <MagnifyingGlass
                size={14}
                className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground/60"
                aria-hidden="true"
              />
              <Input
                type="search"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape' && searchQuery) {
                    e.preventDefault();
                    e.stopPropagation();
                    setSearchQuery('');
                  }
                }}
                placeholder={t('practice:reviewView.searchPlaceholder')}
                className="h-8 bg-muted/30 pl-8 pr-7 text-xs border-transparent focus:border-border focus:bg-muted/20 focus-visible:ring-0 focus-visible:ring-offset-0 sm:text-sm"
              />
              {searchQuery && (
                <DsButton
                  variant="ghost"
                  size="icon"
                  iconOnly
                  onClick={() => setSearchQuery('')}
                  aria-label={t('practice:reviewView.clearSearch')}
                  className="absolute right-0.5 top-1/2 -translate-y-1/2 !h-7 !w-7 text-muted-foreground hover:text-foreground"
                >
                  <X size={12} />
                </DsButton>
              )}
            </div>
            {hasActiveFilters && (
              <div className="flex items-center gap-1.5">
                <span className="font-mono text-2xs tabular-nums text-muted-foreground">
                  {t('practice:questionBank.filteredCount', { count: filteredReviewQuestions.length })}
                </span>
                <DsButton
                  variant="ghost"
                  size="sm"
                  onClick={clearReviewFilters}
                  className="!h-7 !px-2 text-xs text-primary hover:bg-primary/10 gap-1"
                >
                  <X size={12} />
                  {t('practice:reviewView.clearFilters')}
                </DsButton>
              </div>
            )}
          </div>
        )}
      </div>

      {/* 错题列表 - 紧凑布局 */}
      <CustomScrollArea className="flex-1" viewportClassName="px-4 pb-4">
        {filteredReviewQuestions.length === 0 ? (
          <div className="ui-rise-in motion-reduce:animate-none flex flex-col items-center justify-center py-14 text-center text-muted-foreground">
            <MagnifyingGlass size={26} className="mb-2.5 opacity-40" aria-hidden="true" />
            <p className="text-sm text-foreground/80">{t('practice:reviewView.noFilterMatch')}</p>
            <p className="mt-1 text-xs text-muted-foreground/75">{t('practice:reviewView.noFilterMatchHint')}</p>
            {hasActiveFilters && (
              <DsButton variant="outline" size="sm" className="mt-3.5" onClick={clearReviewFilters}>
                <X size={14} />
                {t('practice:reviewView.clearFilters')}
              </DsButton>
            )}
          </div>
        ) : (
          <div className="space-y-0.5 pt-1">
            {filteredReviewQuestions.map((q) => (
              <ReviewQuestionCard
                key={q.id}
                question={q}
                originalIndex={originalIndexMap.get(q.id) || 0}
                isSelected={selectedIds.has(q.id)}
                isExpanded={expandedId === q.id}
                onSelect={(selected) => toggleSelect(q.id, selected)}
                onToggleExpand={() => handleToggleExpand(q.id)}
                onRedo={onQuestionClick ? () => handleRedoQuestion(q.id) : undefined}
              />
            ))}
          </div>
        )}
      </CustomScrollArea>
    </div>
  );
};

export default ReviewQuestionsView;
