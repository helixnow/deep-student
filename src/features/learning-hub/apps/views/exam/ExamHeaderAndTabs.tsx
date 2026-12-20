import React, { useState, useLayoutEffect, useCallback, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import {
  CircleNotch,
  CheckCircle,
  ArrowClockwise,
  Scan,
  Clock,
  Play,
  Pause,
  ArrowClockwise as RotateCw,
  Download,
  Plus,
  CaretDown,
  PencilSimple,
  BookOpen,
  Files,
  Table as TableIcon,
  Sparkle,
  DotsSixVertical,
  DotsThree,
  WarningCircle,
} from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import { coarseHitClassFor28, coarseHitClassFor32 } from '@/components/ui/coarseHit';
import { AppSelect, AppMenu, AppMenuTrigger, AppMenuContent, AppMenuItem, AppMenuSeparator } from '@/components/ui/app-menu';
import { QBankAgentDiffBar } from '@/components/practice/QBankAgentDiffBar';
import { cn } from '@/utils/cn';
import { formatTime } from '@/utils/formatUtils';
import { splitFilenameForMiddleEllipsis } from '@/utils/splitFilenameForMiddleEllipsis';
import type { PracticeMode, Question, QuestionBankStats } from '@/api/questionBankApi';
import type { GradingMode } from '@/api/practiceApi';
import type { PendingAuthoringDraftView, QbankGenerationTask } from '@/types/qbankGeneration';
import type { deriveQuestionExcerptMeta } from '../examQuestionInterop';
import {
  StatsSummary,
  type PendingDraftNavigation,
  type PendingViewNavigation,
  type SecondaryTabItem,
  type ViewMode,
} from './ExamViewPrimitives';

export interface ExamHeaderAndTabsProps {
  sessionId: string;
  readOnly: boolean;
  isSmallScreen: boolean;
  /** 容器实宽 <540px 时启用更紧凑的单行顶栏密度 */
  isCompactContainer?: boolean;
  useShellMobileHeader?: boolean;
  isLoading: boolean;
  hasQuestions: boolean;
  questionsCount: number;
  stats?: QuestionBankStats;
  viewMode: ViewMode;
  gradingMode: GradingMode;
  practiceMode: PracticeMode;
  modeOptions: Array<{ value: string; label: string }>;
  secondaryTabs: SecondaryTabItem[];
  sm2DueCount: number;
  isImportingSession: boolean;
  isResuming: boolean;
  resumeError: string | null;
  error: string | null;
  isAdvancedRuntimeTimer: boolean;
  advancedTimerRemaining: number | null;
  elapsedTime: number;
  isTimerRunning: boolean;
  onToggleTimer: () => void;
  activeQuestionId: string | null;
  activeDragQuestion: Question | null;
  activeDragQuestionIndex: number;
  activeDragQuestionMeta: ReturnType<typeof deriveQuestionExcerptMeta> | null;
  onQuestionDragStart: (event: React.DragEvent, question: Question, questionIndex?: number) => void;
  onRequestViewMode: (mode: ViewMode, afterViewChange?: () => void, changesPractice?: boolean) => boolean;
  onSelectMode: (value: string) => void;
  onResumeImport: () => void;
  onRetryQuestions: () => void;
  onOpenExport: () => void;
  onCreateQuestionEntry: () => void;
  onOpenAiGeneration: () => void;
  onOpenUploadEntry: () => void;
  onOpenCsvImport: () => void;
  onOpenImportAudit: () => void;
  pendingReviewExitView: PendingViewNavigation | null;
  onCancelReviewExit: () => void;
  onConfirmReviewExit: () => void;
  pendingPracticeExitView: PendingViewNavigation | null;
  onCancelPracticeExit: () => void;
  onConfirmPracticeExit: () => void;
  pendingDraftNavigation: PendingDraftNavigation | null;
  onCancelDiscardDraft: () => void;
  onConfirmDiscardDraft: () => void;
  activeGenerationTask: QbankGenerationTask | null;
  onOpenGenerationProgress: () => void;
  pendingAuthoringDrafts: PendingAuthoringDraftView[];
  confirmingDraftJobId: string | null;
  onConfirmPendingDraft: (draft: PendingAuthoringDraftView) => void;
  onReviewPendingDraft: (draft: PendingAuthoringDraftView) => void;
  onRevertQuestions: (targets: Question[]) => Promise<void>;
  onFocusQuestionById: (questionId: string) => void;
}

function ExamErrorDetails({ title, message }: { title: string; message: string }) {
  const file = message.match(/[\\/]([^\\/\n]+\.[\w]+)$/)?.[1];
  const parts = file && splitFilenameForMiddleEllipsis(file);
  return (
    <details open className="min-w-0 basis-full border-l-2 border-destructive/60 pl-2 text-sm text-foreground">
      <summary className="cursor-pointer font-medium [overflow-wrap:anywhere]">
        {title}
        {file && (
          <span className="flex min-w-0 text-xs text-muted-foreground" aria-hidden="true">
            <span className="min-w-0 truncate">{parts ? parts.head : file}</span>
            {parts && <span className="shrink-0 whitespace-pre">{parts.tail}</span>}
          </span>
        )}
      </summary>
      <p role="alert" tabIndex={0} className="mt-1 max-h-24 overflow-y-auto whitespace-pre-wrap [overflow-wrap:anywhere]">
        {message}
      </p>
    </details>
  );
}

export const ExamHeaderAndTabs: React.FC<ExamHeaderAndTabsProps> = ({
  sessionId,
  readOnly,
  isSmallScreen,
  isCompactContainer = false,
  useShellMobileHeader = false,
  isLoading,
  hasQuestions,
  questionsCount,
  stats,
  viewMode,
  gradingMode,
  practiceMode,
  modeOptions,
  secondaryTabs,
  sm2DueCount,
  isImportingSession,
  isResuming,
  resumeError,
  error,
  isAdvancedRuntimeTimer,
  advancedTimerRemaining,
  elapsedTime,
  isTimerRunning,
  onToggleTimer,
  activeQuestionId,
  activeDragQuestion,
  activeDragQuestionIndex,
  activeDragQuestionMeta,
  onQuestionDragStart,
  onRequestViewMode,
  onSelectMode,
  onResumeImport,
  onRetryQuestions,
  onOpenExport,
  onCreateQuestionEntry,
  onOpenAiGeneration,
  onOpenUploadEntry,
  onOpenCsvImport,
  onOpenImportAudit,
  pendingReviewExitView,
  onCancelReviewExit,
  onConfirmReviewExit,
  pendingPracticeExitView,
  onCancelPracticeExit,
  onConfirmPracticeExit,
  pendingDraftNavigation,
  onCancelDiscardDraft,
  onConfirmDiscardDraft,
  activeGenerationTask,
  onOpenGenerationProgress,
  pendingAuthoringDrafts,
  confirmingDraftJobId,
  onConfirmPendingDraft,
  onReviewPendingDraft,
  onRevertQuestions,
  onFocusQuestionById,
}) => {
  const { t } = useTranslation(['exam_sheet', 'common', 'learningHub', 'review']);

  // 当前是否处于「更多」菜单中的二级视图（用于菜单触发器的高亮与文案）
  const activeSecondaryTab = secondaryTabs.find((tab) => tab.mode === viewMode);

  // ========== Tab 栏滑动选中指示器 + 方向键可达 ==========
  const tabListRef = useRef<HTMLDivElement | null>(null);
  const [tabIndicator, setTabIndicator] = useState<{ left: number; top: number; width: number; height: number } | null>(null);

  // 顶部一级入口的激活归属：题库 / 试卷 / 做题(含启动台) / 更多(二级视图)
  const activeTopTab: 'list' | 'practice' | 'papers' | 'more' | null =
    (viewMode === 'list' || viewMode === 'browse') ? 'list'
      : (viewMode === 'practice' || viewMode === 'launcher') ? 'practice'
        : viewMode === 'papers' ? 'papers' : activeSecondaryTab ? 'more'
          : null;

  // 指示器几何测量：布局阶段同步测量避免首帧闪跳；
  // 标签文案（语言/二级视图标题）与容器尺寸变化时重测
  useLayoutEffect(() => {
    const list = tabListRef.current;
    if (!list) return;

    const measure = () => {
      const active = list.querySelector<HTMLElement>('[data-exam-tab][data-active="true"]');
      if (!active) {
        setTabIndicator(null);
        return;
      }
      // 用 rect 差值而非 offsetLeft：「更多」按钮嵌在 AppMenu 的 relative 包裹层里，
      // offsetLeft 相对的是包裹层而不是 Tab 列表
      const listRect = list.getBoundingClientRect();
      const activeRect = active.getBoundingClientRect();
      const next = {
        left: Math.round(activeRect.left - listRect.left + list.scrollLeft),
        top: Math.round(activeRect.top - listRect.top + list.scrollTop),
        width: Math.round(activeRect.width),
        height: Math.round(activeRect.height),
      };
      setTabIndicator((prev) => (
        prev && prev.left === next.left && prev.top === next.top
          && prev.width === next.width && prev.height === next.height
          ? prev
          : next
      ));
      if (activeRect.left < listRect.left) list.scrollLeft += activeRect.left - listRect.left;
      else if (activeRect.right > listRect.right) list.scrollLeft += activeRect.right - listRect.right;
    };

    measure();
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null;
    observer?.observe(list);
    list.querySelectorAll('[data-exam-tab]').forEach((tab) => observer?.observe(tab));
    window.addEventListener('resize', measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [activeTopTab, activeSecondaryTab?.label, hasQuestions, t, isLoading, isResuming]);

  // 方向键在一级 Tab 之间移动焦点（Home/End 跳到首尾）
  const handleTabListKeyDown = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    const list = tabListRef.current;
    if (!list) return;
    const tabs = Array.from(list.querySelectorAll<HTMLElement>('[data-exam-tab]'))
      .filter((el) => !el.hasAttribute('disabled'));
    if (tabs.length === 0) return;
    const current = document.activeElement instanceof HTMLElement
      ? tabs.indexOf(document.activeElement)
      : -1;
    if (current < 0) return;
    event.preventDefault();
    let next = current;
    if (event.key === 'ArrowLeft') next = (current - 1 + tabs.length) % tabs.length;
    else if (event.key === 'ArrowRight') next = (current + 1) % tabs.length;
    else if (event.key === 'Home') next = 0;
    else next = tabs.length - 1;
    tabs[next]?.focus();
  }, []);

  const showTaskOrDraftSlot = !readOnly && viewMode !== 'upload' && (hasQuestions || viewMode !== 'list');

  // 单一优先级横幅槽：confirm > error > interrupted import > task > draft（严禁多条横幅同时堆叠）
  const activeBanner: React.ReactNode = (() => {
    if (pendingReviewExitView !== null) {
      return (
        <div
          className="flex-shrink-0 border-b border-border/40 bg-muted/50 px-3 py-2 sm:px-4 ui-drop-in"
          role="alert"
          aria-label={t('review:session.exitTitle')}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0 flex-1">
              <WarningCircle size={14} className="shrink-0 text-warning" aria-hidden="true" />
              <div className="min-w-0 flex-1">
                <span className="text-xs font-medium text-foreground">{t('review:session.exitTitle')}</span>
                <span className="mx-1.5 text-muted-foreground/40">·</span>
                <span className="text-xs text-muted-foreground">{t('review:session.exitDescription')}</span>
              </div>
            </div>
            <div className="flex items-center justify-end gap-1.5 ml-auto">
              <DsButton variant="ghost" size="sm" className="!h-7 px-2.5 text-xs" onClick={onCancelReviewExit}>
                {t('common:cancel')}
              </DsButton>
              <DsButton variant="warning" size="sm" className="!h-7 px-2.5 text-xs" onClick={onConfirmReviewExit}>
                {t('review:session.exitConfirm')}
              </DsButton>
            </div>
          </div>
        </div>
      );
    }

    if (pendingPracticeExitView !== null) {
      return (
        <div
          className="flex-shrink-0 border-b border-border/40 bg-muted/50 px-3 py-2 sm:px-4 ui-drop-in"
          role="alert"
          aria-label={t('practice:session.exitTitle')}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0 flex-1">
              <WarningCircle size={14} className="shrink-0 text-warning" aria-hidden="true" />
              <div className="min-w-0 flex-1">
                <span className="text-xs font-medium text-foreground">{t('practice:session.exitTitle')}</span>
                <span className="mx-1.5 text-muted-foreground/40">·</span>
                <span className="text-xs text-muted-foreground">{t('practice:session.exitDescription')}</span>
              </div>
            </div>
            <div className="flex items-center justify-end gap-1.5 ml-auto">
              <DsButton variant="ghost" size="sm" className="!h-7 px-2.5 text-xs" onClick={onCancelPracticeExit}>
                {t('common:cancel')}
              </DsButton>
              <DsButton variant="warning" size="sm" className="!h-7 px-2.5 text-xs" onClick={onConfirmPracticeExit}>
                {t('practice:session.exitConfirm')}
              </DsButton>
            </div>
          </div>
        </div>
      );
    }

    if (pendingDraftNavigation !== null) {
      return (
        <div
          className="flex-shrink-0 border-b border-border/40 bg-muted/50 px-3 py-2 sm:px-4 ui-drop-in"
          role="alert"
          aria-label={t('editor.discardDraftTitle')}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0 flex-1">
              <WarningCircle size={14} className="shrink-0 text-destructive" aria-hidden="true" />
              <div className="min-w-0 flex-1">
                <span className="text-xs font-medium text-foreground">{t('editor.discardDraftTitle')}</span>
                <span className="mx-1.5 text-muted-foreground/40">·</span>
                <span className="text-xs text-muted-foreground">{t('editor.discardDraftDescription')}</span>
              </div>
            </div>
            <div className="flex items-center justify-end gap-1.5 ml-auto">
              <DsButton variant="ghost" size="sm" className="!h-7 px-2.5 text-xs" onClick={onCancelDiscardDraft}>
                {t('common:cancel')}
              </DsButton>
              <DsButton variant="danger" size="sm" className="!h-7 px-2.5 text-xs" onClick={onConfirmDiscardDraft}>
                {t('common:actions.discard')}
              </DsButton>
            </div>
          </div>
        </div>
      );
    }

    if (error) {
      return (
        <div className="flex flex-shrink-0 flex-wrap items-center justify-end gap-y-1.5 border-b border-border/40 bg-muted/50 px-3 py-2 sm:px-4">
          <ExamErrorDetails title={t('exam_sheet:errors.loadQuestionsFailed')} message={error} />
          <DsButton variant="ghost" size="sm" onClick={onRetryQuestions} disabled={isLoading} className="!h-auto min-h-7 max-w-full gap-1.5 !whitespace-normal px-2.5 text-xs">
            <ArrowClockwise size={13} />
            {t('common:actions.retry')}
          </DsButton>
        </div>
      );
    }

    if (isImportingSession) {
      return (
        <div className="flex-shrink-0 border-b border-border/40 bg-muted/50 px-3 py-2 sm:px-4">
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
            <div className="flex items-center gap-2 min-w-0">
              <WarningCircle size={14} className="shrink-0 text-warning" aria-hidden="true" />
              <span className="min-w-0 text-xs text-foreground/85 [overflow-wrap:anywhere]">
                {t('exam_sheet:uploader.import_interrupted', { count: questionsCount })}
              </span>
            </div>
            {resumeError && (
              <ExamErrorDetails title={t('exam_sheet:uploader.resume_failure_title')} message={resumeError} />
            )}
            <div className="ml-auto min-w-0 max-w-full">
              <DsButton
                variant="ghost"
                size="sm"
                onClick={onResumeImport}
                disabled={isResuming}
                className="!h-auto min-h-7 max-w-full gap-1.5 !whitespace-normal px-2.5 text-xs text-foreground hover:bg-foreground/[0.05]"
              >
                {isResuming ? (
                  <CircleNotch size={13} className="animate-spin motion-reduce:animate-none" />
                ) : (
                  <RotateCw size={13} />
                )}
                {isResuming
                  ? t('exam_sheet:uploader.resuming')
                  : t('exam_sheet:uploader.resume_import')
                }
              </DsButton>
            </div>
          </div>
        </div>
      );
    }

    if (showTaskOrDraftSlot && activeGenerationTask) {
      return (
        <div
          data-testid="exam-active-ai-generation-banner"
          className="flex flex-shrink-0 flex-wrap items-center gap-2 border-b border-primary/25 bg-primary/[0.06] px-3 py-2 sm:px-4"
          role="status"
        >
          <CircleNotch size={14} className="shrink-0 animate-spin motion-reduce:animate-none text-primary" aria-hidden="true" />
          <span className="min-w-0 flex-1 text-xs text-foreground">
            {t('exam_sheet:aiGeneration.backgroundRunningBanner', {
              defaultValue: 'AI 正在后台生成题目，完成后将提示您审阅并确认入库',
            })}
          </span>
          <DsButton
            size="sm"
            variant="ghost"
            className="h-9 sm:h-7 gap-1.5 px-2.5 text-xs bg-foreground/[0.04] hover:bg-foreground/[0.08]"
            onClick={onOpenGenerationProgress}
          >
            <Sparkle size={14} />
            <span>{t('exam_sheet:aiGeneration.viewProgress', { defaultValue: '查看进度' })}</span>
          </DsButton>
        </div>
      );
    }

    if (showTaskOrDraftSlot && pendingAuthoringDrafts.length > 0) {
      const primaryDraft = pendingAuthoringDrafts[0];
      const isAiDraft = primaryDraft.origin === 'ai_generation';
      const isConfirming = confirmingDraftJobId === primaryDraft.job_id;
      return (
        <div
          data-testid="exam-pending-drafts-banner"
          className="flex flex-shrink-0 flex-wrap items-center gap-2 border-b border-primary/25 bg-primary/[0.06] px-3 py-2 sm:px-4"
          role="status"
        >
          {isAiDraft ? (
            <Sparkle size={14} className="shrink-0 text-primary" aria-hidden="true" />
          ) : (
            <Scan size={14} className="shrink-0 text-primary" aria-hidden="true" />
          )}
          <span className="min-w-0 flex-1 text-xs text-foreground tabular-nums">
            {isAiDraft
              ? t('exam_sheet:aiGeneration.pendingDraftAttributed', {
                  count: primaryDraft.question_count,
                  source: primaryDraft.sourceLabel,
                  defaultValue: `有 ${primaryDraft.question_count} 道 AI 生成待确认题目（来源：${primaryDraft.sourceLabel}）`,
                })
              : t('exam_sheet:uploader.pendingDraftAttributed', {
                  count: primaryDraft.question_count,
                  source: primaryDraft.sourceLabel,
                  defaultValue: `有 ${primaryDraft.question_count} 道待确认题目（来源：${primaryDraft.sourceLabel}）`,
                })}
            {pendingAuthoringDrafts.length > 1
              ? ` · 共 ${pendingAuthoringDrafts.length} 批待确认`
              : ''}
          </span>
          <div className="flex items-center gap-1.5">
            <DsButton
              size="sm"
              variant="ghost"
              disabled={confirmingDraftJobId !== null}
              className="lg:h-7 gap-1.5 border-transparent bg-primary px-2.5 text-xs text-primary-foreground hover:bg-primary/90 hover:text-primary-foreground"
              onClick={() => onConfirmPendingDraft(primaryDraft)}
            >
              {isConfirming ? <CircleNotch size={13} className="animate-spin motion-reduce:animate-none" /> : <CheckCircle size={13} />}
              <span className="tabular-nums">
                {t('exam_sheet:aiGeneration.confirmImportNow', {
                  count: primaryDraft.question_count,
                  defaultValue: `确认入库 (${primaryDraft.question_count})`,
                })}
              </span>
            </DsButton>
            <DsButton
              size="sm"
              variant="ghost"
              disabled={isConfirming}
              className="h-9 sm:h-7 gap-1.5 px-2.5 text-xs bg-foreground/[0.04] hover:bg-foreground/[0.08]"
              onClick={() => onReviewPendingDraft(primaryDraft)}
            >
              <span>{t('exam_sheet:uploader.review_pending_draft', { defaultValue: '逐题审阅' })}</span>
            </DsButton>
          </div>
        </div>
      );
    }

    return null;
  })();

  const hideMobileOuterTabs =
    useShellMobileHeader && (viewMode === 'practice' || viewMode === 'browse');
  const showMobileImmediateDrillStrip =
    useShellMobileHeader && viewMode === 'practice' && gradingMode === 'immediate' && hasQuestions;
  // 窄容器（如 480–701px 学习桌面分屏）收起低频动作（导出 / 统计摘要）进「更多」菜单，保证单行不挤压
  const collapseSecondaryIntoMore = isSmallScreen && !useShellMobileHeader;
  const tabPadClass = isCompactContainer ? 'min-w-[44px] !px-1' : '!px-2.5';
  // A larger UI font leaves less room in the row, even at the same viewport width.
  const compactTabs = isCompactContainer && !useShellMobileHeader;
  const tabLabel = (label: string, Icon: typeof BookOpen) => compactTabs ? (
    <>
      <Icon size={18} aria-hidden="true" className="hidden @max-[16rem]/exam-tabs:block" />
      <span className="@max-[16rem]/exam-tabs:sr-only">{label}</span>
    </>
  ) : label;

  return (
    <>
      {showMobileImmediateDrillStrip && (
        <div className="flex h-9 flex-shrink-0 items-center justify-between gap-2 border-b border-border/35 bg-background px-3">
          <AppSelect
            value={practiceMode}
            onValueChange={onSelectMode}
            options={modeOptions}
            size="sm"
            variant="ghost"
            className="h-7 w-auto max-w-full flex-shrink-0 border-0 bg-foreground/[0.04] px-2 text-xs hover:bg-foreground/[0.07]"
          />
          <DsButton
            variant="ghost"
            size="sm"
            onClick={isAdvancedRuntimeTimer ? undefined : onToggleTimer}
            aria-disabled={isAdvancedRuntimeTimer || undefined}
            aria-label={
              isAdvancedRuntimeTimer
                ? t('learningHub:exam.timer.remaining')
                : isTimerRunning
                  ? t('learningHub:exam.timer.pause')
                  : t('learningHub:exam.timer.resume')
            }
            className={cn(
              'flex !h-7 !min-h-0 items-center gap-1.5 rounded-full bg-foreground/[0.04] !px-2.5 !py-0 font-mono text-xs tabular-nums transition-colors flex-shrink-0',
              coarseHitClassFor28,
              isAdvancedRuntimeTimer && advancedTimerRemaining != null && advancedTimerRemaining <= 60
                ? 'bg-destructive/[0.08] text-destructive hover:bg-destructive/[0.12]'
                : isAdvancedRuntimeTimer && advancedTimerRemaining != null && advancedTimerRemaining < 300
                  ? 'bg-warning/[0.08] text-warning hover:bg-warning/[0.12]'
                  : 'text-muted-foreground hover:text-foreground hover:bg-foreground/[0.07]',
            )}
            title={
              isAdvancedRuntimeTimer
                ? t('learningHub:exam.timer.remaining')
                : isTimerRunning
                  ? t('learningHub:exam.timer.pause')
                  : t('learningHub:exam.timer.resume')
            }
          >
            {isAdvancedRuntimeTimer ? (
              <Clock size={13} />
            ) : isTimerRunning ? (
              <Pause size={13} />
            ) : (
              <Play size={13} />
            )}
            <span className={cn('font-mono tabular-nums text-xs', !isAdvancedRuntimeTimer && !isTimerRunning && 'opacity-65')}>
              {formatTime(advancedTimerRemaining ?? elapsedTime)}
            </span>
          </DsButton>
        </div>
      )}

      {/* Tab 栏：收敛为干练单行 h-9 导航（text-sm 清晰字号）；移动端做题/看解析时让位给 UnifiedMobileHeader 返回键 */}
      {!hideMobileOuterTabs && (
      <div
        className={cn(
          'flex flex-shrink-0 items-center border-b border-border/35 bg-background',
          isCompactContainer ? 'h-11 px-2' : useShellMobileHeader ? 'h-10 px-2.5' : 'h-9 px-3',
        )}
      >
        <div className="flex h-full w-full min-w-0 flex-nowrap items-center justify-between gap-1.5">
          {/* 左侧一级 Tab；方向键在一级入口间移动焦点 */}
          <div
            ref={tabListRef}
            role="toolbar"
            aria-label={t('learningHub:exam.shell.primaryNav')}
            aria-orientation="horizontal"
            onKeyDown={handleTabListKeyDown}
            className="@container/exam-tabs relative -mx-1 flex h-full min-w-0 flex-1 flex-nowrap items-center gap-0.5 overflow-x-auto px-1 scrollbar-none"
          >
            {/* 滑动选中指示器（在按钮下层随激活项平移/变宽） */}
            {tabIndicator && (
              <span
                aria-hidden="true"
                className="pointer-events-none absolute z-0 rounded-md bg-foreground/[0.06] transition-[left,top,width,height] duration-200 ease-out motion-reduce:transition-none"
                style={{
                  left: tabIndicator.left,
                  top: tabIndicator.top,
                  width: tabIndicator.width,
                  height: tabIndicator.height,
                }}
              />
            )}
            <DsButton
              variant="ghost"
              size="sm"
              onClick={() => onRequestViewMode('list')}
              title={compactTabs ? t('learningHub:exam.tab.questionBank') : undefined}
              data-exam-tab=""
              data-active={activeTopTab === 'list' || undefined}
              aria-pressed={activeTopTab === 'list'}
              className={cn(
                'relative z-10 !min-h-0 !py-0 text-sm font-medium rounded-md transition-colors whitespace-nowrap flex-shrink-0 ui-press',
                useShellMobileHeader ? '!h-8' : '!h-7',
                tabPadClass,
                coarseHitClassFor32,
                activeTopTab === 'list'
                  ? 'text-foreground hover:bg-transparent'
                  : 'text-muted-foreground hover:text-foreground hover:bg-foreground/[0.035]'
              )}
            >
              {tabLabel(t('learningHub:exam.tab.questionBank'), BookOpen)}
            </DsButton>
            <DsButton
              variant="ghost"
              size="sm"
              onClick={() => onRequestViewMode('papers')}
              title={compactTabs ? t('practice:batch.papers') : undefined}
              data-exam-tab=""
              data-active={viewMode === 'papers' || undefined}
              aria-pressed={viewMode === 'papers'}
              className={cn(
                'relative z-10 !min-h-0 !py-0 text-sm font-medium rounded-md transition-colors whitespace-nowrap flex-shrink-0 ui-press',
                useShellMobileHeader ? '!h-8' : '!h-7',
                tabPadClass,
                coarseHitClassFor32,
                viewMode === 'papers'
                  ? 'text-foreground hover:bg-transparent'
                  : 'text-muted-foreground hover:text-foreground hover:bg-foreground/[0.035]'
              )}
            >
              {tabLabel(t('practice:batch.papers'), Files)}
            </DsButton>
            <DsButton
              variant="ghost"
              size="sm"
              onClick={() => {
                if (viewMode !== 'practice' && viewMode !== 'launcher') {
                  onRequestViewMode('launcher');
                }
              }}
              disabled={!hasQuestions}
              title={compactTabs ? t('learningHub:exam.tab.practice') : undefined}
              data-exam-tab=""
              data-active={activeTopTab === 'practice' || undefined}
              aria-pressed={activeTopTab === 'practice'}
              className={cn(
                'relative z-10 !min-h-0 !py-0 text-sm font-medium rounded-md transition-colors whitespace-nowrap flex-shrink-0 ui-press',
                useShellMobileHeader ? '!h-8' : '!h-7',
                tabPadClass,
                coarseHitClassFor32,
                activeTopTab === 'practice'
                  ? 'text-foreground hover:bg-transparent'
                  : 'text-muted-foreground hover:text-foreground hover:bg-foreground/[0.035]',
                !hasQuestions && 'opacity-50 cursor-not-allowed'
              )}
            >
              {tabLabel(t('learningHub:exam.tab.practice'), PencilSimple)}
            </DsButton>
            {/* 二级视图收纳进「更多」菜单：移动端已由 UnifiedMobileHeader 单一「更多」菜单承载，此处不重复渲染第二个「更多」按钮 */}
            {hasQuestions && !useShellMobileHeader && (
              <AppMenu>
                <AppMenuTrigger asChild>
                  <DsButton
                    variant="ghost"
                    size="sm"
                    data-exam-tab=""
                    data-active={activeTopTab === 'more' || undefined}
                    aria-pressed={activeTopTab === 'more'}
                    aria-label={t('learningHub:exam.tab.more')}
                    title={compactTabs ? activeSecondaryTab?.label ?? t('learningHub:exam.tab.more') : undefined}
                    className={cn(
                      'group relative z-10 !h-7 !min-h-0 !py-0 text-sm font-medium rounded-md transition-colors whitespace-nowrap flex-shrink-0 gap-1 ui-press',
                      tabPadClass,
                      coarseHitClassFor32,
                      isCompactContainer && '!gap-1',
                      activeTopTab === 'more'
                        ? 'text-foreground hover:bg-transparent'
                        : 'text-muted-foreground hover:text-foreground hover:bg-foreground/[0.035]'
                    )}
                  >
                    {isCompactContainer && !activeSecondaryTab
                      ? <DotsThree size={18} weight="bold" aria-hidden="true" />
                      : tabLabel(activeSecondaryTab?.label ?? t('learningHub:exam.tab.more'), DotsThree)}
                    {sm2DueCount > 0 && viewMode !== 'sm2' && (
                      <span
                        className="min-w-[18px] rounded-full bg-foreground/[0.06] px-1.5 py-px text-center font-mono text-2xs font-medium tabular-nums text-warning @max-[16rem]/exam-tabs:hidden"
                        aria-hidden="true"
                      >
                        {sm2DueCount > 99 ? '99+' : sm2DueCount}
                      </span>
                    )}
                    {(!isCompactContainer || activeSecondaryTab) && (
                      <CaretDown
                        size={12}
                        className="opacity-60 transition-transform duration-200 ease-out motion-reduce:transition-none group-aria-expanded:rotate-180 @max-[16rem]/exam-tabs:hidden"
                      />
                    )}
                  </DsButton>
                </AppMenuTrigger>
                <AppMenuContent align="start" width={180}>
                  {secondaryTabs.map(({ mode, label, icon: Icon, badge }) => (
                    <AppMenuItem
                      key={mode}
                      onClick={() => onRequestViewMode(mode)}
                      icon={<Icon size={16} />}
                      checked={viewMode === mode}
                      suffix={badge > 0 ? (
                        <span className="min-w-[18px] rounded-full bg-foreground/[0.06] px-1.5 py-px text-center font-mono text-2xs font-medium tabular-nums text-warning">
                          {badge > 99 ? '99+' : badge}
                        </span>
                      ) : undefined}
                    >
                      {label}
                    </AppMenuItem>
                  ))}
                  {collapseSecondaryIntoMore && (
                    <>
                      <AppMenuSeparator />
                      <AppMenuItem icon={<Download size={16} />} onClick={onOpenExport}>
                        {t('learningHub:exam.tab.export')}
                      </AppMenuItem>
                    </>
                  )}
                </AppMenuContent>
              </AppMenu>
            )}
            {hasQuestions && useShellMobileHeader && activeSecondaryTab && (
              <DsButton
                variant="ghost"
                size="sm"
                data-exam-tab=""
                data-active="true"
                aria-pressed="true"
                onClick={() => onRequestViewMode(activeSecondaryTab.mode)}
                className={cn(
                  'relative z-10 !h-8 sm:!h-7 !min-h-0 !px-2.5 !py-0 text-sm font-medium text-foreground rounded-md whitespace-nowrap flex-shrink-0 hover:bg-transparent',
                  coarseHitClassFor32,
                )}
              >
                {activeSecondaryTab.label}
              </DsButton>
            )}

            {viewMode === 'practice' && gradingMode === 'immediate' && hasQuestions && (
              <>
                <div className="w-px h-3.5 bg-border/45 mx-1 sm:mx-1.5 flex-shrink-0" />
                <AppSelect
                  value={practiceMode}
                  onValueChange={onSelectMode}
                  options={modeOptions}
                  size="sm"
                  variant="ghost"
                  className="h-7 w-auto max-w-full flex-shrink-0 border-0 bg-foreground/[0.04] px-2 text-xs hover:bg-foreground/[0.07]"
                />

                <DsButton
                  variant="ghost"
                  size="sm"
                  onClick={isAdvancedRuntimeTimer ? undefined : onToggleTimer}
                  aria-disabled={isAdvancedRuntimeTimer || undefined}
                  aria-label={
                    isAdvancedRuntimeTimer
                      ? t('learningHub:exam.timer.remaining')
                      : isTimerRunning
                        ? t('learningHub:exam.timer.pause')
                        : t('learningHub:exam.timer.resume')
                  }
                  className={cn(
                    'flex !h-7 !min-h-0 items-center gap-1.5 !px-2.5 !py-0 rounded-full bg-foreground/[0.04] transition-colors font-mono tabular-nums text-xs flex-shrink-0',
                    coarseHitClassFor28,
                    isAdvancedRuntimeTimer && advancedTimerRemaining != null && advancedTimerRemaining <= 60
                      ? 'bg-destructive/[0.08] text-destructive hover:bg-destructive/[0.12]'
                      : isAdvancedRuntimeTimer && advancedTimerRemaining != null && advancedTimerRemaining < 300
                        ? 'bg-warning/[0.08] text-warning hover:bg-warning/[0.12]'
                        : 'text-muted-foreground hover:text-foreground hover:bg-foreground/[0.07]'
                  )}
                  title={
                    isAdvancedRuntimeTimer
                      ? t('learningHub:exam.timer.remaining')
                      : isTimerRunning
                        ? t('learningHub:exam.timer.pause')
                        : t('learningHub:exam.timer.resume')
                  }
                >
                  {isAdvancedRuntimeTimer ? (
                    <Clock size={13} />
                  ) : isTimerRunning ? (
                    <Pause size={13} />
                  ) : (
                    <Play size={13} />
                  )}
                  <span className={cn('font-mono tabular-nums text-xs', !isAdvancedRuntimeTimer && !isTimerRunning && 'opacity-65')}>
                    {formatTime(advancedTimerRemaining ?? elapsedTime)}
                  </span>
                </DsButton>
              </>
            )}
          </div>

          {/* 右侧：统计摘要 + 导出 + 添加题目菜单（整卷练习或试卷预览激活时隐藏右侧二级操作噪点；窄容器收起统计与导出） */}
          {!(viewMode === 'practice' && gradingMode === 'on_submit') && viewMode !== 'papers' && (
            <div className="ml-auto flex flex-nowrap items-center justify-end gap-1.5 flex-shrink-0">
              {!isSmallScreen && hasQuestions && stats && <StatsSummary stats={stats} />}
              {!isSmallScreen &&
                (viewMode === 'practice' || viewMode === 'browse') &&
                activeDragQuestion &&
                activeDragQuestionMeta && (
                  <DsButton
                    type="button"
                    variant="ghost"
                    size="sm"
                    draggable
                    data-testid="exam-active-question-drag-pill"
                    onDragStart={(e) =>
                      onQuestionDragStart(e, activeDragQuestion, activeDragQuestionIndex)
                    }
                    title={t('exam_sheet:interop.dragQuestionHint', {
                      defaultValue: '将当前题目或错题拖入思维导图知识卡片',
                    })}
                    aria-label={t('exam_sheet:interop.dragQuestionHint', {
                      defaultValue: '将当前题目或错题拖入思维导图知识卡片',
                    })}
                    className={cn(
                      '!h-7 !min-h-0 cursor-grab gap-1 rounded-md border border-border/35 bg-card/60 !px-2 text-xs font-normal text-muted-foreground hover:bg-foreground/[0.04] hover:text-foreground active:cursor-grabbing',
                      coarseHitClassFor28,
                    )}
                  >
                    <DotsSixVertical size={13} aria-hidden="true" />
                    <span>
                      {t('exam_sheet:interop.dragQuestion', { defaultValue: '拖入导图' })}
                    </span>
                    <span className="font-mono text-xs tabular-nums text-foreground/85">
                      {activeDragQuestionMeta.questionLabel}
                    </span>
                  </DsButton>
                )}
              {hasQuestions && !useShellMobileHeader && !collapseSecondaryIntoMore && (
                <DsButton
                  variant="ghost"
                  size="sm"
                  onClick={onOpenExport}
                  aria-label={t('learningHub:exam.tab.export')}
                  title={t('learningHub:exam.tab.export')}
                  className={cn(
                    '!h-7 !min-h-0 gap-1.5 !px-2.5 text-sm font-medium text-muted-foreground hover:text-foreground hover:bg-foreground/[0.04] ui-press',
                    coarseHitClassFor32,
                  )}
                >
                  <Download size={14} />
                  <span>{t('learningHub:exam.tab.export')}</span>
                </DsButton>
              )}
              {!readOnly && (
                <AppMenu>
                  <AppMenuTrigger asChild>
                    <DsButton
                      variant="ghost"
                      size="sm"
                      aria-label={t('learningHub:exam.tab.addQuestion')}
                      title={t('learningHub:exam.tab.addQuestion')}
                      className={cn(
                        '!min-h-0 gap-1 text-sm font-medium rounded-md ui-press',
                        useShellMobileHeader ? '!h-8' : '!h-7',
                        isSmallScreen ? '!px-2' : '!px-2.5',
                        isCompactContainer && 'min-w-[44px]',
                        coarseHitClassFor32,
                        viewMode === 'upload'
                          ? 'bg-primary/12 text-primary hover:bg-primary/18'
                          : 'bg-foreground/[0.05] text-foreground hover:bg-foreground/[0.09]'
                      )}
                    >
                      <Plus size={14} />
                      {!isSmallScreen && <span>{t('learningHub:exam.tab.addQuestion')}</span>}
                      {!isCompactContainer && <CaretDown size={11} className="opacity-60" />}
                    </DsButton>
                  </AppMenuTrigger>
                  <AppMenuContent align="end" width={200}>
                    <AppMenuItem
                      onClick={onCreateQuestionEntry}
                      icon={<PencilSimple size={16} />}
                    >
                      {t('exam_sheet:questionBank.create.title')}
                    </AppMenuItem>
                    <AppMenuItem
                      onClick={onOpenAiGeneration}
                      icon={<Sparkle size={16} />}
                    >
                      {t('exam_sheet:aiGeneration.title')}
                    </AppMenuItem>
                    <AppMenuSeparator />
                    <AppMenuItem
                      onClick={onOpenUploadEntry}
                      icon={<Scan size={16} />}
                    >
                      {t('learningHub:exam.tab.add')}
                    </AppMenuItem>
                    <AppMenuItem
                      onClick={onOpenCsvImport}
                      icon={<TableIcon size={16} />}
                    >
                      {t('learningHub:exam.tab.importCsv')}
                    </AppMenuItem>
                    <AppMenuItem onClick={onOpenImportAudit} icon={<Scan size={16} />}>
                      {t('exam_sheet:uploader.audit_imports', { defaultValue: '导入记录与重解析复核' })}
                    </AppMenuItem>
                  </AppMenuContent>
                </AppMenu>
              )}
            </div>
          )}
        </div>
      </div>
      )}

      {activeBanner}

      {!readOnly && viewMode !== 'upload' && (
        <QBankAgentDiffBar
          examId={sessionId}
          activeQuestionId={activeQuestionId}
          onRevertQuestions={onRevertQuestions}
          onFocusQuestion={onFocusQuestionById}
        />
      )}
    </>
  );
};
