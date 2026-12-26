import React, { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ArrowClockwise,
  BookOpen,
  Cards,
  CaretLeft,
  CaretRight,
  Check,
  CircleNotch,
  Copy,
  DotsThree,
  Download,
  FileText,
  ListChecks,
  Notebook,
  NotePencil,
  Pen,
  SlidersHorizontal,
  WarningCircle,
  X,
} from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import {
  AppMenu,
  AppMenuContent,
  AppMenuItem,
  AppMenuLabel,
  AppMenuSeparator,
  AppMenuTrigger,
} from '@/components/ui/app-menu';
import { coarseHitClassFor24, coarseHitClassFor28, coarseHitClassFor32 } from '@/components/ui/coarseHit';
import { ScrollArea } from '@/components/ui/shad/ScrollArea';
import { Checkbox } from '@/components/ui/shad/Checkbox';
import { Label } from '@/components/ui/shad/Label';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/shad/Tooltip';
import { cn } from '@/utils/cn';
import { GradingStreamRenderer, type SectionTab } from '../../essay-grading/GradingStreamRenderer';
import type { GradingErrorKind } from '../../essay-grading/essayGradingApi';
import { inferGradingPhase } from '../../essay-grading/gradingPhase';
import {
  hasInlineMarkers,
  parseGradingResult,
  removeSectionTags,
} from '../../essay-grading/streamingMarkerParser';
import type { SuggestionChange } from '../../essay-grading/suggestionAnchors';
import { classifyEssayMistakeItems } from './essayMistakeClassifier';
import { ModelEssayView } from './ModelEssayView';
import { PolishSectionView } from './PolishSectionView';
import {
  EssayRubricResultContext,
  formatStaleRubricBannerMessage,
  type StaleRubricInfo,
} from './rubricResultContext';
import { SentenceDetailView, groupOfMarker } from './SentenceDetailView';
import { isSuggestionErr } from './StreamingAnnotatedText';

type MarkerFilter = 'all' | 'errors' | 'suggestions' | 'highlights';

interface ResultPanelProps {
  gradingResult: string;
  isGrading: boolean;
  charCount: number;
  onCopyResult: () => void | boolean | Promise<void | boolean>;
  onExportResult: () => void;
  currentRound: number;
  /** 错误信息 */
  error?: string | null;
  /** 错误分类（缺密钥/无模型/鉴权失败时展示模型设置跳转按钮） */
  errorKind?: GradingErrorKind | null;
  /** 是否已配置可用模型（无模型错误态提供直达设置入口） */
  hasConfiguredModels?: boolean;
  /** 跳转到模型设置页 */
  onOpenModelSettings?: () => void;
  /** 是否可以重试 */
  canRetry?: boolean;
  onRetry?: () => void;
  isPartialResult?: boolean;
  /** 应用批注中的修改建议到输入区（由 Workbench 提供，前后文锚定） */
  onApplySuggestion?: (change: SuggestionChange) => void;
  /** 撤销已采纳的建议 */
  onUndoSuggestion?: (change: SuggestionChange) => void;
  /** 已采纳建议的稳定 key 集合 */
  appliedSuggestionKeys?: ReadonlySet<string>;
  /** 把当前轮批改结果存为笔记 */
  onSaveAsNote?: () => void;
  /** 把批改结果送进制卡链路（由 Workbench 提供） */
  onGenerateCards?: () => void;
  isGeneratingCards?: boolean;
  /** 错误点入错题本 */
  onSaveMistakes?: (options?: { includeSuggestions?: boolean }) => void;
  isSavingMistakes?: boolean;
  mistakesFeedback?: { tone: 'success' | 'info'; message: string; onOpen?: () => void } | null;
  onDismissMistakesFeedback?: () => void;
  roundNavigation?: {
    currentIndex: number;
    total: number;
    onPrev: () => void;
    onNext: () => void;
    onSelect?: (index: number) => void;
  };
  /** 原文收起时轮次切换只能在结果区进行：各断点都显示前后翻页 */
  navigateRoundsInHeader?: boolean;
  /** 移动端已由全局 UnifiedMobileHeader 统一收纳轮次与低频操作，主视图切换条只保留单行标签 */
  compactMobileChrome?: boolean;
  /** 当前批阅模式 ID：评分卡里预置模式的维度名按界面语言显示（仅展示） */
  gradingModeId?: string | null;
  /** 学生提交的原始作文文本：用于校验并区分模型私自插入的未提交文本 */
  originalText?: string | null;
  /** 评分缺失时强制重新批改回调 */
  onRegrade?: () => void;
  /** 当前展示的结果与用户新选评分标准不一致时的过期状态信息 */
  staleRubric?: StaleRubricInfo | null;
  /** 按新选择的评分标准重新批改 */
  onRegradeWithSelectedRubric?: () => void;
  /** 是否允许一键重新批改（有正文或原图） */
  canRegradeWithSelectedRubric?: boolean;
}

/** 错误/部分结果统一使用的细边框语义色条 */
const StatusBanner: React.FC<{
  tone: 'warning' | 'error';
  title: string;
  description?: string;
  children?: React.ReactNode;
}> = ({ tone, title, description, children }) => (
  <div
    className={cn(
      'mx-4 mt-3 rounded-md border px-3 py-2.5',
      tone === 'warning'
        ? 'border-warning/30 bg-warning/5'
        : 'border-destructive/30 bg-destructive/5',
    )}
  >
    <div className="flex items-start gap-2">
      <WarningCircle
        size={15}
        className={cn('mt-0.5 shrink-0', tone === 'warning' ? 'text-warning' : 'text-destructive')}
      />
      <div className="flex-1 min-w-0">
        <div
          className={cn(
            'text-sm font-medium',
            tone === 'warning' ? 'text-warning' : 'text-destructive',
          )}
        >
          {title}
        </div>
        {description && (
          <div className="text-xs text-muted-foreground mt-1 break-words leading-relaxed">
            {description}
          </div>
        )}
        {children}
      </div>
    </div>
  </div>
);

const SectionGeneratingPlaceholder: React.FC<{ label: string }> = ({ label }) => (
  <div className="flex items-center gap-2 px-4 py-3 rounded-md border border-border/30 bg-muted/10 text-sm text-muted-foreground">
    <CircleNotch size={14} className="animate-spin motion-reduce:animate-none" />
    <span>{label}</span>
  </div>
);

export const ResultPanel = React.forwardRef<HTMLDivElement, ResultPanelProps>(({
  gradingResult,
  isGrading,
  charCount,
  onCopyResult,
  onExportResult,
  currentRound,
  error,
  errorKind,
  hasConfiguredModels,
  onOpenModelSettings,
  canRetry,
  onRetry,
  isPartialResult,
  onApplySuggestion,
  onUndoSuggestion,
  appliedSuggestionKeys,
  onSaveAsNote,
  onGenerateCards,
  isGeneratingCards,
  onSaveMistakes,
  isSavingMistakes,
  mistakesFeedback,
  onDismissMistakesFeedback,
  roundNavigation,
  navigateRoundsInHeader = false,
  compactMobileChrome = false,
  gradingModeId,
  originalText,
  onRegrade,
  staleRubric = null,
  onRegradeWithSelectedRubric,
  canRegradeWithSelectedRubric = true,
}, ref) => {
  const { t } = useTranslation(['essay_grading', 'common']);

  const [activeTab, setActiveTab] = useState<SectionTab>('overview');
  const [markerFilter, setMarkerFilter] = useState<MarkerFilter>('all');
  const [selectedMarkerIndex, setSelectedMarkerIndex] = useState<number | null>(null);
  const checkboxId = React.useId();
  const tabIdPrefix = React.useId();
  const tabRefs = useRef<Record<string, HTMLButtonElement | null>>({});

  // 复制成功就地反馈：图标切换为 Check，1.5s 后还原
  const [copied, setCopied] = useState(false);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
    };
  }, []);
  const handleCopy = useCallback(async () => {
    try {
      const ok = await onCopyResult();
      if (ok === false || !mountedRef.current) return;
      setCopied(true);
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = setTimeout(() => setCopied(false), 1500);
    } catch {
      // 错误通知由上层回调处理，此处不误报复制成功
    }
  }, [onCopyResult]);

  const gradingPhase = useMemo(
    () => (isGrading ? inferGradingPhase(gradingResult) : null),
    [isGrading, gradingResult],
  );

  // 首个字符返回前的冷静等待计时：避免学生面对空白流式区域误以为卡死
  const isWaitingFirstChunk = isGrading && charCount === 0;
  const [waitingSeconds, setWaitingSeconds] = useState(0);
  useEffect(() => {
    if (!isWaitingFirstChunk) {
      setWaitingSeconds(0);
      return;
    }
    setWaitingSeconds(0);
    const id = setInterval(() => {
      setWaitingSeconds((prev) => prev + 1);
    }, 1000);
    return () => clearInterval(id);
  }, [isWaitingFirstChunk]);

  // 解析主视图切换标签与句子批注统计（流式期间使用 deferred 内容降低重解析开销）
  const deferredResult = useDeferredValue(gradingResult);
  const parseTarget = isGrading ? deferredResult : gradingResult;
  // 总览与逐句页必须消费同一份原文校验结果，尤其是校验会补上前缀或插入项时。
  const parseResult = useMemo(
    () => parseGradingResult(parseTarget || '', !isGrading, originalText),
    [parseTarget, isGrading, originalText],
  );
  const strippedContent = useMemo(
    () => (gradingResult ? removeSectionTags(gradingResult) : ''),
    [gradingResult],
  );
  const effectiveHasInlineMarkers = useMemo(
    () =>
      hasInlineMarkers(strippedContent) ||
      parseResult.markers.some((m) => m.type !== 'text' && m.type !== 'pending'),
    [strippedContent, parseResult.markers],
  );
  const polishDetected = useMemo(() => /<section-polish/i.test(gradingResult), [gradingResult]);
  const modelEssayDetected = useMemo(() => /<section-model-essay/i.test(gradingResult), [gradingResult]);
  const hasPolish = parseResult.polishItems.length > 0;
  const hasModelEssay = Boolean(parseResult.modelEssay);
  const polishGenerating = isGrading && polishDetected && !hasPolish;
  const modelEssayGenerating = isGrading && modelEssayDetected && !hasModelEssay;

  const tabs = useMemo(() => {
    const list: { id: SectionTab; label: string; icon: React.ReactNode; show: boolean; generating?: boolean }[] = [
      { id: 'overview', label: t('essay_grading:sections.tab_overview'), icon: <FileText size={14} />, show: true },
      { id: 'details', label: t('essay_grading:sections.tab_details'), icon: <ListChecks size={14} />, show: isGrading || effectiveHasInlineMarkers },
      { id: 'polish', label: t('essay_grading:sections.tab_polish'), icon: <NotePencil size={14} />, show: polishDetected || hasPolish, generating: polishGenerating },
      { id: 'model_essay', label: t('essay_grading:sections.tab_model_essay'), icon: <BookOpen size={14} />, show: modelEssayDetected || hasModelEssay, generating: modelEssayGenerating },
    ];
    return list.filter((tab) => tab.show);
  }, [
    t,
    isGrading,
    effectiveHasInlineMarkers,
    polishDetected,
    hasPolish,
    polishGenerating,
    modelEssayDetected,
    hasModelEssay,
    modelEssayGenerating,
  ]);

  useEffect(() => {
    if (tabs.length > 0 && !tabs.some((tab) => tab.id === activeTab)) {
      setActiveTab('overview');
    }
  }, [tabs, activeTab]);

  useEffect(() => {
    setSelectedMarkerIndex(null);
    setMarkerFilter('all');
  }, [isGrading, currentRound]);

  useEffect(() => {
    if (selectedMarkerIndex != null && selectedMarkerIndex >= parseResult.markers.length) {
      setSelectedMarkerIndex(null);
    }
  }, [selectedMarkerIndex, parseResult.markers.length]);

  const filterCounts = useMemo(() => {
    let errors = 0;
    let suggestions = 0;
    let highlights = 0;
    for (const m of parseResult.markers) {
      const hasBody =
        m.type === 'replace'
          ? Boolean(m.oldText?.trim() || m.newText?.trim())
          : Boolean(m.content?.trim());
      if (!hasBody) continue;
      if (m.type === 'del' || (m.type === 'err' && !isSuggestionErr(m))) errors += 1;
      else if (m.type === 'ins' || m.type === 'replace' || m.type === 'note' || isSuggestionErr(m)) suggestions += 1;
      else if (m.type === 'good') highlights += 1;
    }
    return { all: errors + suggestions + highlights, errors, suggestions, highlights };
  }, [parseResult.markers]);

  // 总览没有分类筛选。回到逐句时保留兼容筛选，冲突时回到全部，不另选首项。
  const selectFromOverview = useCallback((index: number | null) => {
    const marker = index == null ? null : parseResult.markers[index];
    const group = marker ? groupOfMarker(marker) : null;
    if (group) setMarkerFilter(previous => previous === group ? previous : 'all');
    setSelectedMarkerIndex(group ? index : null);
  }, [parseResult.markers]);

  const handleFilterChange = useCallback((nextFilter: MarkerFilter) => {
    setMarkerFilter(nextFilter);
    const marker = selectedMarkerIndex == null ? null : parseResult.markers[selectedMarkerIndex];
    if (marker && nextFilter !== 'all' && nextFilter !== groupOfMarker(marker)) {
      setSelectedMarkerIndex(null);
    }
  }, [parseResult.markers, selectedMarkerIndex]);

  const showEmptyState = !gradingResult && !isGrading && !error;
  // 有结果后标题行并入分段 Tab 行，省出一整行给正文
  const headerInTabs = Boolean(gradingResult);
  // 无批改结果 / 批改进行中都没有可提炼的错点，按钮 disabled 并说明原因
  const generateCardsDisabledReason = isGrading
    ? t('essay_grading:make_cards.disabled_grading')
    : !gradingResult
      ? t('essay_grading:make_cards.disabled_no_result')
      : null;

  const [includeSuggestionsInMistakes, setIncludeSuggestionsInMistakes] = useState(false);
  useEffect(() => {
    setIncludeSuggestionsInMistakes(false);
  }, [gradingResult]);

  const mistakeClassification = useMemo(
    () => (gradingResult ? classifyEssayMistakeItems(gradingResult, originalText) : { errors: [], suggestions: [], all: [] }),
    [gradingResult, originalText],
  );
  const eligibleMistakeCount =
    mistakeClassification.errors.length +
    (includeSuggestionsInMistakes ? mistakeClassification.suggestions.length : 0);
  const saveMistakesDisabledReason = generateCardsDisabledReason
    ? generateCardsDisabledReason
    : eligibleMistakeCount === 0
      ? t('essay_grading:mistakes.none_available', { defaultValue: '暂无可入库错误点' })
      : null;

  const hasRoundPages = Boolean(roundNavigation && roundNavigation.total > 1);
  const roundButtonClass = cn(
    !navigateRoundsInHeader && 'md:hidden essay-round-nav-inline',
    coarseHitClassFor24,
    '!h-6 !w-6 text-muted-foreground/60 hover:text-foreground hover:bg-[var(--interactive-hover)] disabled:opacity-30',
  );
  const roundFraction = roundNavigation
    ? t('essay_grading:round.label_fraction', { current: currentRound, total: Math.max(roundNavigation.total, currentRound) })
    : '';
  const roundMeta = currentRound > 0 ? (
    <div className="flex items-center gap-0.5 shrink-0">
      {hasRoundPages && roundNavigation && (
        <DsButton
          variant="ghost"
          size="icon"
          iconOnly
          onClick={roundNavigation.onPrev}
          disabled={isGrading || roundNavigation.currentIndex <= 0}
          aria-label={t('common:aria.previous_round')}
          className={roundButtonClass}
        >
          <CaretLeft size={12} />
        </DsButton>
      )}
      <span className="text-xs text-muted-foreground/65 tabular-nums whitespace-nowrap">
        {hasRoundPages ? (
          navigateRoundsInHeader ? roundFraction : (
            <>
              <span className="essay-round-label-compact md:hidden">{roundFraction}</span>
              <span className="essay-round-label-wide hidden md:inline">{t('essay_grading:round.label', { number: currentRound })}</span>
            </>
          )
        ) : (
          t('essay_grading:round.label', { number: currentRound })
        )}
      </span>
      {hasRoundPages && roundNavigation && (
        <DsButton
          variant="ghost"
          size="icon"
          iconOnly
          onClick={roundNavigation.onNext}
          disabled={isGrading || roundNavigation.currentIndex >= roundNavigation.total - 1}
          aria-label={t('common:aria.next_round')}
          className={roundButtonClass}
        >
          <CaretRight size={12} />
        </DsButton>
      )}
    </div>
  ) : null;

  // 流式进度反馈：spinner + 阶段感文案 + 已生成字数
  const progressMeta = isGrading && gradingPhase ? (
    <div className="flex items-center gap-1.5 text-xs text-primary/80 min-w-0 truncate">
      <CircleNotch size={12} className="animate-spin motion-reduce:animate-none shrink-0" />
      <span className="truncate">{t(`essay_grading:progress.phase_${gradingPhase}`)}</span>
      {charCount > 0 && (
        <span className="text-muted-foreground/50 tabular-nums whitespace-nowrap">
          · {t('essay_grading:progress.chars_generated', { count: charCount })}
        </span>
      )}
    </div>
  ) : null;

  // 操作按钮 - 常显弱化，避免 hover 才可发现
  const resultActions = gradingResult ? (
    <div className="flex items-center gap-0.5 shrink-0">
      <Tooltip>
        <TooltipTrigger asChild>
          <DsButton
            variant="ghost"
            size="sm"
            iconOnly
            onClick={() => { void handleCopy(); }}
            className="text-muted-foreground/60 transition-colors duration-150 hover:bg-[var(--interactive-hover)] hover:text-foreground motion-reduce:transition-none"
            aria-label={t('essay_grading:result_section.copy')}
          >
            {copied ? <Check size={14} className="text-success" /> : <Copy size={14} />}
          </DsButton>
        </TooltipTrigger>
        <TooltipContent side="bottom">
          {copied ? t('essay_grading:result_section.copied_feedback') : t('essay_grading:result_section.copy')}
        </TooltipContent>
      </Tooltip>
      {onSaveAsNote && !isGrading && (
        <Tooltip>
          <TooltipTrigger asChild>
            <DsButton
              variant="ghost"
              size="sm"
              iconOnly
              onClick={onSaveAsNote}
              className="text-muted-foreground/60 transition-colors duration-150 hover:bg-[var(--interactive-hover)] hover:text-foreground motion-reduce:transition-none"
              aria-label={t('essay_grading:result_section.save_as_note')}
            >
              <Notebook size={14} />
            </DsButton>
          </TooltipTrigger>
          <TooltipContent side="bottom">
            {t('essay_grading:result_section.save_as_note')}
          </TooltipContent>
        </Tooltip>
      )}
      <Tooltip>
        <TooltipTrigger asChild>
          <DsButton
            variant="ghost"
            size="sm"
            iconOnly
            onClick={onExportResult}
            className="text-muted-foreground/60 transition-colors duration-150 hover:bg-[var(--interactive-hover)] hover:text-foreground motion-reduce:transition-none"
            aria-label={t('essay_grading:result_section.export')}
          >
            <Download size={14} />
          </DsButton>
        </TooltipTrigger>
        <TooltipContent side="bottom">
          {t('essay_grading:result_section.export')}
        </TooltipContent>
      </Tooltip>
    </div>
  ) : null;

  // 窄分屏容器（≤560px 且无移动端统一顶栏时）将结果操作收纳进单行更多菜单，避免折出第 4 层横条
  const narrowResultOverflowMenu = !compactMobileChrome && gradingResult ? (
    <div className="essay-result-overflow-menu hidden shrink-0 items-center">
      <AppMenu>
        <AppMenuTrigger asChild>
          <DsButton
            variant="ghost"
            size="icon"
            iconOnly
            aria-label={t('common:more', { defaultValue: '更多' })}
            className={cn(coarseHitClassFor28, '!h-7 !w-7 text-muted-foreground hover:text-foreground')}
          >
            <DotsThree size={18} weight="bold" />
          </DsButton>
        </AppMenuTrigger>
        <AppMenuContent align="end" width={196}>
          {hasRoundPages && roundNavigation && (
            <>
              <AppMenuLabel>{t('essay_grading:round_navigation.title')}</AppMenuLabel>
              {Array.from({ length: roundNavigation.total }, (_, idx) => (
                <AppMenuItem
                  key={idx}
                  checked={idx === roundNavigation.currentIndex}
                  onClick={() => {
                    if (roundNavigation.onSelect) {
                      roundNavigation.onSelect(idx);
                    } else if (idx < roundNavigation.currentIndex) {
                      roundNavigation.onPrev();
                    } else if (idx > roundNavigation.currentIndex) {
                      roundNavigation.onNext();
                    }
                  }}
                >
                  {t('essay_grading:round.label', { number: idx + 1 })}
                </AppMenuItem>
              ))}
              <AppMenuSeparator />
            </>
          )}
          <AppMenuItem
            icon={copied ? <Check size={14} className="text-success" /> : <Copy size={14} />}
            onClick={() => { void handleCopy(); }}
          >
            {t('essay_grading:result_section.copy')}
          </AppMenuItem>
          {onSaveAsNote && !isGrading && (
            <AppMenuItem icon={<Notebook size={14} />} onClick={onSaveAsNote}>
              {t('essay_grading:result_section.save_as_note')}
            </AppMenuItem>
          )}
          <AppMenuItem icon={<Download size={14} />} onClick={onExportResult}>
            {t('essay_grading:result_section.export')}
          </AppMenuItem>
        </AppMenuContent>
      </AppMenu>
    </div>
  ) : null;

  const banners = (
    <>
      {isPartialResult && gradingResult && !isGrading && !error && (
        <StatusBanner
          tone="warning"
          title={t('essay_grading:partial_result.label')}
          description={t('essay_grading:partial_result.hint')}
        />
      )}
      {/* 错误提示 - 细边框语义色条 */}
      {error && !isGrading && (() => {
        const showModelSettingsAction = Boolean(
          onOpenModelSettings &&
          (
            errorKind === 'api_key_missing' ||
            errorKind === 'model_not_found' ||
            errorKind === 'auth' ||
            hasConfiguredModels === false ||
            /api[\s_-]?key|密钥|模型|model|setting|设置/i.test(error)
          ),
        );
        return (
          <StatusBanner
            tone="error"
            title={t('essay_grading:errors.grading_failed')}
            description={error}
          >
            {(showModelSettingsAction || (canRetry && onRetry)) && (
              <div className="mt-2.5 flex flex-wrap items-center gap-2">
                {showModelSettingsAction && onOpenModelSettings && (
                  <DsButton
                    variant="default"
                    size="sm"
                    data-testid="essay-open-model-settings"
                    onClick={onOpenModelSettings}
                    className="gap-1.5 text-xs text-primary border border-primary/35 bg-primary/10 hover:bg-primary/15"
                  >
                    <SlidersHorizontal size={12} />
                    {t('essay_grading:actions.open_model_settings')}
                  </DsButton>
                )}
                {canRetry && onRetry && (
                  <DsButton
                    variant="default"
                    size="sm"
                    onClick={onRetry}
                    className="gap-1.5 text-xs text-foreground/80 hover:text-foreground border border-border/50 hover:bg-[var(--interactive-hover)]"
                  >
                    <ArrowClockwise size={12} />
                    {t('essay_grading:actions.retry')}
                  </DsButton>
                )}
              </div>
            )}
          </StatusBanner>
        );
      })()}
    </>
  );

  const activeStaleRubric = !isGrading && gradingResult ? staleRubric : null;
  const rubricContextValue = useMemo(
    () => ({ staleRubric: activeStaleRubric }),
    [activeStaleRubric],
  );
  const staleBannerMessage = useMemo(
    () => (activeStaleRubric ? formatStaleRubricBannerMessage(activeStaleRubric, t) : null),
    [activeStaleRubric, t],
  );
  const handleStaleRegrade = onRegradeWithSelectedRubric ?? onRegrade ?? onRetry;
  const showDetailsFilterBar = headerInTabs && activeTab === 'details' && filterCounts.all > 0;

  return (
    <div className="essay-result-pane essay-stream-root flex flex-col h-full min-h-0 flex-1 basis-1/2 min-w-0 overflow-x-hidden overflow-y-auto transition-all duration-200 motion-reduce:transition-none">
      {!headerInTabs ? (
        !compactMobileChrome ? (
          <div className="flex h-9 shrink-0 items-center justify-between border-b border-border/35 px-3 sm:px-4">
            <div className="flex items-center gap-3 min-w-0">
              <div className="flex items-center gap-2 text-sm text-foreground/70 shrink-0">
                <Pen size={14} />
                <span>{t('essay_grading:result_section.title')}</span>
              </div>
              {roundMeta}
              {progressMeta}
            </div>
          </div>
        ) : null
      ) : (
        <div
          data-testid="section-tab-row"
          data-essay-result-header
          className="essay-result-header flex h-9 shrink-0 flex-nowrap items-center justify-between gap-2 border-b border-border/30 px-2.5 sm:px-4"
        >
          {tabs.length > 1 ? (
            <div
              role="tablist"
              aria-label={t('essay_grading:result_section.title')}
              className="essay-result-tabs flex min-w-0 flex-1 items-center gap-1 overflow-x-auto scrollbar-none"
            >
              {tabs.map((tab, tabIdx) => {
                const isSelected = activeTab === tab.id;
                const tabDomId = `${tabIdPrefix}-tab-${tab.id}`;
                const panelDomId = `${tabIdPrefix}-panel-${tab.id}`;
                return (
                  <DsButton
                    key={tab.id}
                    ref={(el) => {
                      tabRefs.current[tab.id] = el;
                    }}
                    id={tabDomId}
                    type="button"
                    role="tab"
                    tabIndex={isSelected ? 0 : -1}
                    aria-selected={isSelected}
                    aria-controls={panelDomId}
                    variant="ghost"
                    size="sm"
                    onClick={() => setActiveTab(tab.id)}
                    onKeyDown={(event) => {
                      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                      let targetIdx: number | null = null;
                      if (event.key === 'ArrowRight') {
                        targetIdx = (tabIdx + 1) % tabs.length;
                      } else if (event.key === 'ArrowLeft') {
                        targetIdx = (tabIdx - 1 + tabs.length) % tabs.length;
                      } else if (event.key === 'Home') {
                        targetIdx = 0;
                      } else if (event.key === 'End') {
                        targetIdx = tabs.length - 1;
                      }
                      if (targetIdx === null) return;
                      event.preventDefault();
                      const nextTab = tabs[targetIdx];
                      if (!nextTab) return;
                      setActiveTab(nextTab.id);
                      tabRefs.current[nextTab.id]?.focus();
                    }}
                    className={cn(
                      coarseHitClassFor32,
                      'essay-result-tab-btn !h-7 !min-h-0 shrink-0 gap-1.5 rounded-md px-2.5 text-sm whitespace-nowrap transition-colors duration-150 motion-reduce:transition-none',
                      isSelected
                        ? 'bg-primary/10 font-medium text-primary hover:bg-primary/15 hover:text-primary'
                        : 'text-muted-foreground/75 hover:bg-[var(--interactive-hover)] hover:text-foreground',
                    )}
                  >
                    <span className="essay-result-tab-icon inline-flex shrink-0" aria-hidden="true">
                      {tab.icon}
                    </span>
                    <span className="truncate">{tab.label}</span>
                    {tab.generating && (
                      <CircleNotch size={11} className="animate-spin motion-reduce:animate-none text-muted-foreground/60" />
                    )}
                  </DsButton>
                );
              })}
            </div>
          ) : (
            <div className="flex min-w-0 flex-1 items-center gap-2 text-sm text-foreground/80">
              <FileText size={14} className="shrink-0 text-muted-foreground" />
              <span className="truncate">{t('essay_grading:sections.tab_overview')}</span>
            </div>
          )}

          {!compactMobileChrome && (
            <>
              <div className="essay-result-inline-actions flex min-w-0 shrink-0 items-center justify-end gap-2">
                {progressMeta}
                {roundMeta}
                {resultActions}
              </div>
              {narrowResultOverflowMenu}
            </>
          )}
        </div>
      )}

      {/* 句子筛选条：仅在「逐句详解」激活时单行紧凑展示，在批注总览/润色提升/参考范文下完全隐藏 */}
      {showDetailsFilterBar && (
        <div
          data-testid="essay-details-filter-bar"
          className="flex h-9 shrink-0 flex-nowrap items-center gap-1 overflow-x-auto border-b border-border/20 px-3 scrollbar-none sm:px-4"
        >
          {(['all', 'errors', 'suggestions', 'highlights'] as const).map((filter) => {
            const count = filterCounts[filter];
            const isSelected = markerFilter === filter;
            return (
              <DsButton
                key={filter}
                type="button"
                variant="ghost"
                size="sm"
                aria-pressed={isSelected}
                onClick={() => handleFilterChange(filter)}
                className={cn(
                  coarseHitClassFor28,
                  '!h-7 !min-h-0 shrink-0 gap-1 rounded-full px-2.5 text-xs tabular-nums whitespace-nowrap',
                  isSelected
                    ? 'bg-primary/10 font-medium text-primary hover:bg-primary/15 hover:text-primary'
                    : 'text-muted-foreground/70 hover:bg-[var(--interactive-hover)] hover:text-foreground',
                  count === 0 && !isSelected && 'opacity-45',
                )}
              >
                <span>{t(`essay_grading:legend.filter_${filter}`)}</span>
                <span className={cn(isSelected ? 'text-primary/80' : 'text-muted-foreground/50')}>
                  {count}
                </span>
              </DsButton>
            );
          })}
        </div>
      )}

      {/* S3-02: 评分标准变更后，在评分/结果区正上方展示高对比度过期提示条与一键重批入口 */}
      {activeStaleRubric && staleBannerMessage && (
        <div
          data-testid="essay-stale-rubric-banner"
          role="status"
          aria-live="polite"
          className="mx-3 mt-2.5 mb-1.5 sm:mx-4 shrink-0 rounded-lg border border-warning/45 bg-warning/10 px-3.5 py-2.5 shadow-sm"
        >
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <div className="flex min-w-0 grow basis-64 items-start gap-2">
              <WarningCircle
                size={16}
                weight="fill"
                className="mt-0.5 shrink-0 text-warning"
                aria-hidden="true"
              />
              <p className="min-w-0 text-xs sm:text-sm font-medium leading-relaxed text-foreground break-words">
                {staleBannerMessage}
              </p>
            </div>
            {handleStaleRegrade && (
              <DsButton
                type="button"
                variant="primary"
                size="sm"
                data-testid="essay-regrade-with-selected-rubric"
                onClick={handleStaleRegrade}
                disabled={!canRegradeWithSelectedRubric || isGrading}
                className="max-w-full !h-auto !whitespace-normal gap-1.5 px-3 py-2 text-xs font-medium shadow-sm"
              >
                <ArrowClockwise size={13} className="shrink-0" />
                {t('essay_grading:stale_rubric.regrade_cta', { defaultValue: '按新标准重新批改' })}
              </DsButton>
            )}
          </div>
        </div>
      )}

      {/* Content */}
      <EssayRubricResultContext.Provider value={rubricContextValue}>
        {headerInTabs && tabs.length > 1 && tabs
          .filter((tab) => tab.id !== activeTab)
          .map((tab) => (
            <div
              key={tab.id}
              role="tabpanel"
              id={`${tabIdPrefix}-panel-${tab.id}`}
              aria-labelledby={`${tabIdPrefix}-tab-${tab.id}`}
              hidden
            />
          ))}
        {/* 评分提示和保存反馈会换行。给批注保留阅读空间，放不下时由整个结果区滚动。 */}
        <div
          className="flex-1 min-h-[min(50%,12rem)] flex flex-col relative"
          aria-busy={isGrading}
          ref={ref}
          {...(headerInTabs && tabs.length > 1
            ? {
                role: 'tabpanel' as const,
                id: `${tabIdPrefix}-panel-${activeTab}`,
                'aria-labelledby': `${tabIdPrefix}-tab-${activeTab}`,
              }
            : {})}
        >
          {!headerInTabs && banners}

          {isWaitingFirstChunk ? (
            <div
              data-testid="essay-grading-waiting-card"
              className="flex-1 min-h-0 flex flex-col items-center justify-center gap-3 px-6 text-center select-none ui-rise-in motion-reduce:animate-none"
            >
              <CircleNotch size={20} className="animate-spin motion-reduce:animate-none text-primary" aria-hidden="true" />
              <div className="text-sm font-medium text-foreground/85">
                {gradingPhase ? t(`essay_grading:progress.phase_${gradingPhase}`) : t('essay_grading:progress.phase_annotating')}
              </div>
              <p className="text-xs text-muted-foreground/80 leading-relaxed max-w-xs">
                {waitingSeconds >= 8
                  ? t('essay_grading:progress.waiting_deep_hint')
                  : t('essay_grading:progress.waiting_calm_hint')}
              </p>
              {waitingSeconds > 0 && (
                <span aria-hidden="true" className="rounded-full border border-border/40 bg-muted/30 px-2.5 py-0.5 font-mono text-2xs tabular-nums text-muted-foreground">
                  {t('essay_grading:progress.elapsed_seconds', { seconds: waitingSeconds })}
                </span>
              )}
            </div>
          ) : showEmptyState ? (
            /* 空状态 - 未开始批改时的居中引导 */
            <div className="flex-1 min-h-0 flex flex-col items-center justify-center gap-3 px-6 text-center select-none">
              <Pen size={20} className="text-muted-foreground/50" aria-hidden="true" />
              <div className="text-sm text-muted-foreground/80">
                {t('essay_grading:result_empty.title')}
              </div>
              <div className="text-xs text-muted-foreground/50 leading-relaxed max-w-[260px]">
                {t('essay_grading:result_empty.description')}
              </div>
              <p className="text-xs text-muted-foreground">
                {t('essay_grading:empty_state.deliverables_hint')}
              </p>
            </div>
          ) : activeTab === 'overview' ? (
            <div className="flex-1 min-h-0 overflow-hidden">
              <GradingStreamRenderer
                content={gradingResult}
                preParsedResult={parseResult}
                activeMarkerIndex={selectedMarkerIndex}
                onMarkerSelect={selectFromOverview}
                isStreaming={isGrading}
                placeholder={error ? '' : t('essay_grading:result_section.placeholder')}
                showStats={false}
                charCount={charCount}
                viewMode="annotated"
                hideToolbar={true}
                hideStreamingIndicator={true}
                onApplySuggestion={onApplySuggestion}
                onUndoSuggestion={onUndoSuggestion}
                appliedSuggestionKeys={appliedSuggestionKeys}
                gradingModeId={gradingModeId}
                originalText={originalText}
                onRetry={onRegrade ?? onRetry}
                banner={headerInTabs ? banners : undefined}
              />
            </div>
          ) : activeTab === 'details' ? (
            <div className="flex flex-1 min-h-0 flex-col overflow-hidden">
              {headerInTabs && banners}
              {/* 从总览跳到逐句时，首帧就需要可滚动的视口来定位已选批注。 */}
              <ScrollArea
                nativeScrollbars
                className="flex-1 min-h-0"
                viewportClassName="h-full px-[max(1rem,calc((100%-52rem)/2))] pt-4 pb-16"
                applyDefaultViewportClassName={false}
              >
                <SentenceDetailView
                  markers={parseResult.markers}
                  markerFilter={markerFilter}
                  hideGroupJumpBar={true}
                  activeMarkerIndex={selectedMarkerIndex}
                  onMarkerSelect={setSelectedMarkerIndex}
                  onApplySuggestion={onApplySuggestion}
                  onUndoSuggestion={onUndoSuggestion}
                  appliedSuggestionKeys={appliedSuggestionKeys}
                />
              </ScrollArea>
            </div>
          ) : activeTab === 'polish' ? (
            <div className="flex flex-1 min-h-0 flex-col overflow-hidden">
              {headerInTabs && banners}
              <ScrollArea
                className="flex-1 min-h-0"
                viewportClassName="h-full px-[max(1rem,calc((100%-52rem)/2))] pt-4 pb-16"
                applyDefaultViewportClassName={false}
              >
                {polishGenerating ? (
                  <SectionGeneratingPlaceholder label={t('essay_grading:sections.generating_polish')} />
                ) : (
                  <PolishSectionView items={parseResult.polishItems} />
                )}
              </ScrollArea>
            </div>
          ) : (
            <div className="flex flex-1 min-h-0 flex-col overflow-hidden">
              {headerInTabs && banners}
              <ScrollArea
                className="flex-1 min-h-0"
                viewportClassName="h-full px-[max(1rem,calc((100%-52rem)/2))] pt-4 pb-16"
                applyDefaultViewportClassName={false}
              >
                {modelEssayGenerating ? (
                  <SectionGeneratingPlaceholder label={t('essay_grading:sections.generating_model_essay')} />
                ) : (
                  <ModelEssayView essay={parseResult.modelEssay ?? ''} />
                )}
              </ScrollArea>
            </div>
          )}
        </div>
      </EssayRubricResultContext.Provider>

      {/* 生成卡片与入错题本：收进底部紧凑操作条 */}
      {(onGenerateCards || onSaveMistakes) && !showEmptyState && (
        <div
          className="shrink-0 border-t border-border/25 px-3 py-1.5 sm:px-4"
          style={{ paddingBottom: 'calc(0.375rem + var(--wb-dock-clearance, 0px))' }}
        >
          {mistakesFeedback && (
            <div
              data-testid="essay-mistakes-feedback-banner"
              role="status"
              className={cn(
                'mb-1.5 flex items-center justify-between gap-2 rounded-md border px-2.5 py-1.5 text-xs',
                mistakesFeedback.tone === 'success'
                  ? 'border-success/30 bg-success/10 text-foreground'
                  : 'border-border/40 bg-muted/40 text-muted-foreground',
              )}
            >
              <span className="min-w-0 break-words">{mistakesFeedback.message}</span>
              {mistakesFeedback.onOpen && (
                <DsButton size="sm" variant="ghost" className="shrink-0 [@media(pointer:coarse)]:min-h-11" onClick={mistakesFeedback.onOpen}>
                  {t('essay_grading:mistakes.open')}
                </DsButton>
              )}
              {onDismissMistakesFeedback && (
                <DsButton
                  type="button"
                  variant="ghost"
                  size="icon"
                  iconOnly
                  onClick={onDismissMistakesFeedback}
                  aria-label={t('common:close', { defaultValue: '关闭' })}
                  className={cn(coarseHitClassFor24, '!h-5 !w-5 !min-h-0 !min-w-0 shrink-0 text-muted-foreground hover:text-foreground')}
                >
                  <X size={12} />
                </DsButton>
              )}
            </div>
          )}
          <div className="essay-result-footer-actions flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
            <div className="flex min-w-0 items-center gap-2">
              {onSaveMistakes && !isGrading && gradingResult && mistakeClassification.suggestions.length > 0 && (
                <div className="inline-flex items-center gap-1.5">
                  <Checkbox
                    id={checkboxId}
                    checked={includeSuggestionsInMistakes}
                    onCheckedChange={(checked) => setIncludeSuggestionsInMistakes(checked === true)}
                    data-testid="essay-include-suggestions-checkbox"
                  />
                  <Label
                    htmlFor={checkboxId}
                    className="cursor-pointer select-none text-xs text-muted-foreground hover:text-foreground"
                  >
                    {t('essay_grading:mistakes.include_suggestions', {
                      count: mistakeClassification.suggestions.length,
                      defaultValue: `同时收录改写建议 (${mistakeClassification.suggestions.length})`,
                    })}
                  </Label>
                </div>
              )}
              {onSaveMistakes && !isGrading && gradingResult && eligibleMistakeCount === 0 && (
                <span
                  data-testid="essay-mistakes-empty-hint"
                  className="text-2xs text-muted-foreground/80"
                >
                  {t('essay_grading:mistakes.none_available', { defaultValue: '暂无可入库错误点' })}
                </span>
              )}
            </div>
            <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-2">
              {onSaveMistakes && (
                <DsButton
                  variant="secondary"
                  size="sm"
                  data-testid="essay-save-mistakes-button"
                  onClick={() => onSaveMistakes({ includeSuggestions: includeSuggestionsInMistakes })}
                  disabled={Boolean(saveMistakesDisabledReason) || Boolean(isSavingMistakes)}
                  title={saveMistakesDisabledReason ?? undefined}
                >
                  <Notebook size={14} />
                  {isSavingMistakes
                    ? t('essay_grading:mistakes.running')
                    : t('essay_grading:mistakes.label')}
                </DsButton>
              )}
              {onGenerateCards && (
                <DsButton
                  variant="secondary"
                  size="sm"
                  onClick={onGenerateCards}
                  disabled={Boolean(generateCardsDisabledReason) || Boolean(isGeneratingCards)}
                  title={generateCardsDisabledReason ?? undefined}
                >
                  <Cards size={14} />
                  {isGeneratingCards
                    ? t('essay_grading:make_cards.running')
                    : t('essay_grading:make_cards.label')}
                </DsButton>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
});

ResultPanel.displayName = 'ResultPanel';
