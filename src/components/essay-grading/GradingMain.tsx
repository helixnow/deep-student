import React, { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ArrowClockwise,
  ChatCircle,
  CircleNotch,
  Copy,
  DotsThree,
  Download,
  GearSix,
  Notebook,
  PencilSimple,
  Plus,
} from '@phosphor-icons/react';
import { InputPanel } from './InputPanel';
import { InputSummaryBar } from './InputSummaryBar';
import { ResultPanel } from './ResultPanel';
import { InlineSettingsPanel } from './InlineSettingsPanel';
import { useMobileSubviewChrome } from '@/components/layout/MobileSubviewChromeContext';
import { DsButton } from '@/components/ui/DsButton';
import {
  AppMenu,
  AppMenuContent,
  AppMenuItem,
  AppMenuLabel,
  AppMenuSeparator,
  AppMenuTrigger,
} from '@/components/ui/app-menu';
import { useWbSysSize } from '@/features/workbench/apps/system/useWbSysSize';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { useEventRegistry } from '@/hooks/useEventRegistry';
import { HorizontalResizable, VerticalResizable } from '../shared/Resizable';
import { registerBackHandler, BACK_PRIORITY } from '@/app/navigation/androidBackCoordinator';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';
import type { GradingErrorKind, GradingMode, ModelInfo } from '@/essay-grading/essayGradingApi';
import { inferGradingPhase, type GradingPhase } from '@/essay-grading/gradingPhase';
import { getModeDisplayName } from '@/essay-grading/modeI18n';
import { parseStreamingContent } from '@/essay-grading/streamingMarkerParser';
import type { EssayTextStats } from '@/essay-grading/textStats';
import type { SuggestionChange } from '@/essay-grading/suggestionAnchors';
import type { UploadedImage } from '../EssayGradingWorkbench';
import {
  computeStaleRubricInfo,
  fingerprintGradingResult,
  hydrateGradedRubricMeta,
  maxScoresDiffer,
  mergeAvailableRubricModes,
  resolveInitialGradedRubric,
  resolveRubricMetaById,
  type GradedRubricMeta,
} from './rubricResultContext';
import { cn } from '@/utils/cn';
import './EssayGradingResponsive.css';

interface GradingMainProps {
  // Input Panel Props
  inputText: string;
  setInputText: (text: string) => void;
  // 批阅模式
  modeId: string;
  setModeId: (id: string) => void;
  modes: GradingMode[];
  // 模型选择
  modelId: string;
  setModelId: (id: string) => void;
  models: ModelInfo[];
  // 旧版兼容
  essayType: string;
  setEssayType: (type: string) => void;
  gradeLevel: string;
  setGradeLevel: (level: string) => void;
  isGrading: boolean;
  onFilesDropped: (files: File[]) => void;
  ocrMaxFiles: number;
  customPrompt: string;
  setCustomPrompt: (prompt: string) => void;
  showPromptEditor: boolean;
  setShowPromptEditor: (show: boolean) => void;
  onSavePrompt: () => void;
  onRestoreDefaultPrompt: () => void;
  onClear: () => void;
  onGrade: () => void;
  onCancelGrading: () => void;
  inputCharCount: number;
  inputTextStats: EssayTextStats;

  // Image Props
  uploadedImages: UploadedImage[];
  onRemoveImage: (imageId: string) => void;
  /** OCR 失败图片的单图重试（点按失败缩略图触发） */
  onRetryImageOcr?: (imageId: string) => void;
  // Topic Metadata Props
  topicText: string;
  setTopicText: (text: string) => void;
  topicImages: UploadedImage[];
  onTopicFilesDropped: (files: File[]) => void;
  onRemoveTopicImage: (imageId: string) => void;

  // Result Panel Props
  gradingResult: string;
  resultCharCount: number;
  onCopyResult: () => void;
  onExportResult: () => void;
  /** 错误信息 */
  error?: string | null;
  /** 错误分类 */
  errorKind?: GradingErrorKind | null;
  /** 跳转到模型设置页 */
  onOpenModelSettings?: () => void;
  /** 是否可以重试 */
  canRetry?: boolean;
  /** 重试回调 */
  onRetry?: () => void;
  /** 评分缺失时的强制重新批改回调 */
  onRegrade?: () => void;
  /** 本轮提交的原始作文文本（用于批注视图原文核验） */
  originalText?: string | null;
  isPartialResult?: boolean;
  /** 采纳批改建议：应用一处修改到原文（前后文锚定） */
  onApplySuggestion?: (change: SuggestionChange) => void;
  /** 撤销已采纳的建议（反向锚定替换） */
  onUndoSuggestion?: (change: SuggestionChange) => void;
  /** 已采纳建议的稳定 key 集合（详情卡据此渲染已采纳态） */
  appliedSuggestionKeys?: ReadonlySet<string>;
  /** 把当前轮批改结果存为笔记 */
  onSaveAsNote?: () => void;
  /** 把批改结果送进制卡链路 */
  onGenerateCards?: () => void;
  isGeneratingCards?: boolean;
  onSaveMistakes?: (options?: { includeSuggestions?: boolean }) => void;
  isSavingMistakes?: boolean;
  mistakesFeedback?: { tone: 'success' | 'info'; message: string; onOpen?: () => void } | null;
  onDismissMistakesFeedback?: () => void;

  // Round Props
  /** 显示用的轮次号：新会话没有轮次时是「即将开始的第 1 轮」，不能拿来判断是否已有结果 */
  currentRound: number;
  /** 当前显示的是已完成的一轮（有历史结果可看） */
  hasGradedRound?: boolean;
  /** 可选：显式指定产生当前批改结果的评分标准元信息（未传时自动追踪并从评分块推断） */
  gradedRubricId?: string | null;
  gradedRubricName?: string | null;
  gradedMaxScore?: number | null;

  // 模式管理
  onModesChange?: () => void;
  /** OS 宿主提供外部设置标签时，设置在所有窗口宽度下都替换完整主区 */
  settingsAsPage?: boolean;
  /** ★ 标签页保活：当前是否为活跃标签页；非活跃（display:none 驻留）实例不注册返回键。未传视为活跃 */
  isActive?: boolean;
  /** 移动端统一顶栏标题（由宿主会话标题提供） */
  sessionTitle?: string;
  /** 移动端统一顶栏「引用到对话」回调 */
  onInjectToChat?: () => void;
  isInjectingToChat?: boolean;
  roundNavigation?: {
    currentIndex: number;
    total: number;
    onPrev: () => void;
    onNext: () => void;
    onSelect?: (index: number) => void;
  };
}

/** 主区宽度 ≤ 560px 时退回上下单栏堆叠，避免桌面窄分屏（440–560px）左右挤压正文与评语 */
const NARROW_LAYOUT_THRESHOLD = 760;

export const GradingMain: React.FC<GradingMainProps> = ({
  inputText,
  setInputText,
  modeId,
  setModeId,
  modes,
  modelId,
  setModelId,
  models,
  essayType,
  setEssayType,
  gradeLevel,
  setGradeLevel,
  isGrading,
  onFilesDropped,
  ocrMaxFiles,
  customPrompt,
  setCustomPrompt,
  showPromptEditor,
  setShowPromptEditor,
  onSavePrompt,
  onRestoreDefaultPrompt,
  onClear,
  onGrade,
  onCancelGrading,
  inputCharCount,
  inputTextStats,
  uploadedImages,
  onRemoveImage,
  onRetryImageOcr,
  topicText,
  setTopicText,
  topicImages,
  onTopicFilesDropped,
  onRemoveTopicImage,
  gradingResult,
  resultCharCount,
  onCopyResult,
  onExportResult,
  error,
  errorKind,
  onOpenModelSettings,
  canRetry,
  onRetry,
  onRegrade,
  originalText,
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
  currentRound,
  hasGradedRound = false,
  gradedRubricId,
  gradedRubricName,
  gradedMaxScore,
  onModesChange,
  settingsAsPage = false,
  isActive,
  sessionTitle,
  onInjectToChat,
  isInjectingToChat = false,
  roundNavigation,
}) => {
  // 容器级断点：工作台可能运行在 workbench 窗口里（窗口远窄于视口），
  // viewport media query 在那里恒等于"桌面大屏"会把三栏挤成一条（O18 同款问题），
  // 故以工作台自身宽度分级：compact(<640) 走移动布局。
  // 同时兼顾视口断点（与 TranslationMain 同口径）：移动壳视口 <768，
  // 而 compact 阈值是 640——640~767 的视口若只看容器分级会误走桌面
  // 分栏 + 设置整页替换且不注册返回键，故两者取并集。
  // 桌面视口（≥768）下 viewport 分支恒为 false，行为不变。
  const { t } = useTranslation(['essay_grading', 'common', 'learningHub']);
  const { ref: layoutRef, sizeClass } = useWbSysSize();
  const { isSmallScreen: viewportIsSmallScreen } = useBreakpoint();
  const isSmallScreen = sizeClass === 'compact' || viewportIsSmallScreen;
  const useSettingsPage = settingsAsPage || !isSmallScreen;

  // 左右 / 上下分栏：与翻译工作台同一口径——非小屏默认左右，仅当主区
  // 实测窄于阈值时退回上下。此前要求容器 ≥880(wide) 才左右，
  // 浮窗扣掉资源侧栏后常年落在 medium，被迫上下分栏。
  const mainAreaRef = React.useRef<HTMLDivElement>(null);
  const [mainAreaWidth, setMainAreaWidth] = React.useState(0);

  useEffect(() => {
    const el = mainAreaRef.current;
    if (!el || isSmallScreen || typeof ResizeObserver === 'undefined') return;

    const updateWidth = () => setMainAreaWidth(el.clientWidth);
    updateWidth();

    const ro = new ResizeObserver(updateWidth);
    ro.observe(el);
    return () => ro.disconnect();
  }, [isSmallScreen]);

  // 未测得宽度前（首帧）以容器分级兜底，避免闪一帧上下布局；容器 ≤ 560px 必走单栏堆叠
  const isSplit = !isSmallScreen
    && (mainAreaWidth > 0 ? mainAreaWidth > NARROW_LAYOUT_THRESHOLD : true);
  // 批改结果区是否"有内容可看"：无内容时折叠为占位条，把高度让给输入区
  const resultActive = isGrading || Boolean(gradingResult) || Boolean(error) || hasGradedRound;
  // 结果优先：有结果后原文收成摘要条，点「编辑原文」才展开；每次开始批改重新收起
  const [inputExpanded, setInputExpanded] = React.useState(false);
  const [customRubricRequestNonce, setCustomRubricRequestNonce] = React.useState(0);
  const handleOpenCustomRubric = React.useCallback(() => {
    setCustomRubricRequestNonce((n) => n + 1);
    setShowPromptEditor(true);
  }, [setShowPromptEditor]);
  useEffect(() => {
    if (isGrading) setInputExpanded(false);
  }, [isGrading]);
  const inputCollapsed = resultActive && !inputExpanded;
  const expandInput = React.useCallback(() => setInputExpanded(true), []);
  const collapseInput = React.useCallback(() => setInputExpanded(false), []);
  const canGrade = (inputText ?? '').trim().length > 0 || uploadedImages.length > 0;
  const allAvailableModes = React.useMemo(
    () => mergeAvailableRubricModes(modes),
    // modeId ensures newly created local custom rubrics resolve before async mode reload finishes
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [modes, modeId],
  );
  const currentMode = allAvailableModes.find((mode) => mode.id === modeId) ?? modes.find((mode) => mode.id === modeId);
  const modeName = currentMode ? getModeDisplayName(currentMode, t) : undefined;
  const modelName = (models.find((model) => model.id === modelId) ?? models.find((model) => model.is_default))?.name;
  const inputRef = React.useRef<HTMLTextAreaElement>(null);
  const resultRef = React.useRef<HTMLDivElement>(null);
  const expandButtonRef = React.useRef<HTMLButtonElement>(null);
  const previousExpandedRef = React.useRef(inputExpanded);
  // 展开和收起会卸载触发按钮；只在用户切换时把焦点交给新视图，避免历史加载时抢焦点。
  React.useLayoutEffect(() => {
    if (previousExpandedRef.current === inputExpanded) return;
    previousExpandedRef.current = inputExpanded;
    if (isActive === false || showPromptEditor || (!inputExpanded && isGrading)) return;
    const target = inputExpanded ? inputRef.current : expandButtonRef.current;
    target?.focus({ preventScroll: true });
  }, [inputExpanded, isActive, showPromptEditor, isGrading]);

  // S3-02: 追踪产生当前展示批改结果的评分标准，切换标准后立即提示结果过期并提供一键重批
  const selectedRubric = React.useMemo(
    () => resolveRubricMetaById(modeId, allAvailableModes, t),
    [modeId, allAvailableModes, t],
  );
  const resultFingerprint = React.useMemo(
    () => (isGrading ? '' : fingerprintGradingResult(gradingResult)),
    [isGrading, gradingResult],
  );
  const parsedResultScore = React.useMemo(
    () => (!isGrading && resultFingerprint ? parseStreamingContent(gradingResult, true).score : null),
    [isGrading, resultFingerprint, gradingResult],
  );
  const resultRubricCacheRef = React.useRef<Map<string, GradedRubricMeta>>(new Map());
  const wasGradingRef = React.useRef(isGrading);
  const preGradingFingerprintRef = React.useRef('');
  const activeGradingRubricRef = React.useRef<GradedRubricMeta | null>(null);
  const [trackedResultRubric, setTrackedResultRubric] = React.useState<{
    fingerprint: string;
    meta: GradedRubricMeta;
  } | null>(null);

  useEffect(() => {
    const wasGrading = wasGradingRef.current;
    wasGradingRef.current = isGrading;

    if (isGrading) {
      if (!wasGrading) {
        preGradingFingerprintRef.current = fingerprintGradingResult(gradingResult);
      }
      activeGradingRubricRef.current = {
        id: selectedRubric.id,
        name: selectedRubric.name,
        maxScore: selectedRubric.maxScore,
      };
      return;
    }

    if (!resultFingerprint) {
      activeGradingRubricRef.current = null;
      setTrackedResultRubric(null);
      return;
    }

    if (wasGrading && activeGradingRubricRef.current) {
      const runRubric = activeGradingRubricRef.current;
      activeGradingRubricRef.current = null;
      const unchangedResult = resultFingerprint === preGradingFingerprintRef.current;
      const scoreConflictsWithRun =
        parsedResultScore != null &&
        maxScoresDiffer(parsedResultScore.maxTotal, runRubric.maxScore);
      if (!(unchangedResult && (Boolean(error) || scoreConflictsWithRun))) {
        const completedMeta: GradedRubricMeta = {
          id: runRubric.id,
          name: runRubric.name,
          maxScore: runRubric.maxScore ?? parsedResultScore?.maxTotal ?? null,
        };
        resultRubricCacheRef.current.set(resultFingerprint, completedMeta);
        setTrackedResultRubric({ fingerprint: resultFingerprint, meta: completedMeta });
        return;
      }
    }

    const cached = resultRubricCacheRef.current.get(resultFingerprint);
    if (cached) {
      setTrackedResultRubric((prev) =>
        prev && prev.fingerprint === resultFingerprint && prev.meta === cached
          ? prev
          : { fingerprint: resultFingerprint, meta: cached },
      );
      return;
    }

    const initialMeta = resolveInitialGradedRubric({
      parsedScore: parsedResultScore,
      selectedRubric,
      modes: allAvailableModes,
      t,
    });
    resultRubricCacheRef.current.set(resultFingerprint, initialMeta);
    setTrackedResultRubric({ fingerprint: resultFingerprint, meta: initialMeta });
  }, [isGrading, resultFingerprint, gradingResult, parsedResultScore, selectedRubric, allAvailableModes, error, t]);

  const resolvedGradedRubric = React.useMemo<GradedRubricMeta | null>(() => {
    if (isGrading || !resultFingerprint) return null;
    if (gradedRubricId !== undefined || gradedRubricName !== undefined || gradedMaxScore !== undefined) {
      const baseFromId = gradedRubricId ? resolveRubricMetaById(gradedRubricId, allAvailableModes, t) : null;
      return {
        id: gradedRubricId ?? null,
        name: gradedRubricName ?? baseFromId?.name ?? selectedRubric.name,
        maxScore: gradedMaxScore ?? baseFromId?.maxScore ?? parsedResultScore?.maxTotal ?? null,
      };
    }
    const rawMeta =
      trackedResultRubric && trackedResultRubric.fingerprint === resultFingerprint
        ? trackedResultRubric.meta
        : resultRubricCacheRef.current.get(resultFingerprint) ??
          resolveInitialGradedRubric({
            parsedScore: parsedResultScore,
            selectedRubric,
            modes: allAvailableModes,
            t,
          });
    return hydrateGradedRubricMeta(rawMeta, allAvailableModes, t);
  }, [
    isGrading,
    resultFingerprint,
    gradedRubricId,
    gradedRubricName,
    gradedMaxScore,
    trackedResultRubric,
    parsedResultScore,
    selectedRubric,
    allAvailableModes,
    t,
  ]);

  const staleRubric = React.useMemo(
    () =>
      computeStaleRubricInfo({
        hasResult: Boolean(resultFingerprint),
        isGrading,
        graded: resolvedGradedRubric,
        selected: selectedRubric,
      }),
    [resultFingerprint, isGrading, resolvedGradedRubric, selectedRubric],
  );

  // 批改结果/评分卡应按产生该结果的真实标准渲染（避免旧雅思 9 分制误套新 25 分制的得分率/及格徽章）
  const resultGradingModeId = staleRubric ? staleRubric.graded.id : (resolvedGradedRubric?.id ?? modeId);
  const handleRegradeWithSelectedRubric = React.useCallback(() => {
    if (onRegrade) {
      onRegrade();
    } else {
      onGrade();
    }
  }, [onRegrade, onGrade]);

  const handleRegradeFromSettings = React.useCallback(() => {
    setShowPromptEditor(false);
    handleRegradeWithSelectedRubric();
  }, [setShowPromptEditor, handleRegradeWithSelectedRubric]);

  // 批改中阶段推断（供 InputPanel 锁定提示条显示阶段进度）
  const gradingPhase = React.useMemo<GradingPhase | undefined>(
    () => (isGrading ? inferGradingPhase(gradingResult) : undefined),
    [isGrading, gradingResult]
  );

  // 移动端设置区展开时注册 Android 返回键（返回 = 收起内联设置区块）。
  // 桌面端设置是独立整页视图（标签页语义），不属于 overlay，不劫持返回键。
  // ★ 标签页保活：TabPanelContainer 用 display:none 驻留非活跃实例，
  //   其设置区若曾展开会持续注册返回键并吞掉活跃标签页的返回操作，故 isActive gate。
  useEffect(() => {
    if (isActive === false || useSettingsPage || !showPromptEditor) return;
    return registerBackHandler(() => {
      setShowPromptEditor(false);
      return true;
    }, BACK_PRIORITY.overlay);
  }, [isActive, useSettingsPage, showPromptEditor, setShowPromptEditor]);

  // 小屏互斥编辑原文子态：Android 返回键先收起编辑回到分数报告，再退出作文页
  useEffect(() => {
    if (isActive === false || !isSmallScreen || showPromptEditor || !resultActive || !inputExpanded) return;
    return registerBackHandler(() => {
      setInputExpanded(false);
      return true;
    }, BACK_PRIORITY.overlay);
  }, [isActive, isSmallScreen, showPromptEditor, resultActive, inputExpanded]);

  const mobileLengthLabel = React.useMemo(
    () =>
      inputTextStats.englishWords >= inputTextStats.hanChars
        ? t('essay_grading:input_summary.word_count', { count: inputTextStats.englishWords })
        : t('essay_grading:input_summary.han_count', { count: inputTextStats.hanChars }),
    [inputTextStats.englishWords, inputTextStats.hanChars, t],
  );
  const mobileRoundLabel = React.useMemo(() => {
    if (!resultActive || currentRound <= 0) return null;
    if (roundNavigation && roundNavigation.total > 1) {
      return t('essay_grading:round.label_fraction', {
        current: currentRound,
        total: Math.max(roundNavigation.total, currentRound),
      });
    }
    return t('essay_grading:round.label', { number: currentRound });
  }, [currentRound, resultActive, roundNavigation, t]);
  const mobileSubtitle = React.useMemo(
    () => [modeName, mobileLengthLabel, mobileRoundLabel].filter(Boolean).join(' · '),
    [mobileLengthLabel, mobileRoundLabel, modeName],
  );

  const handleMobileBack = React.useCallback(() => {
    if (showPromptEditor) {
      setShowPromptEditor(false);
      return;
    }
    if (resultActive && inputExpanded) {
      setInputExpanded(false);
      return;
    }
    window.dispatchEvent(new CustomEvent('learning-hub:mobile-reset'));
  }, [inputExpanded, resultActive, setShowPromptEditor, showPromptEditor]);

  const mobileHeaderRightActions = React.useMemo(() => {
    const hasResultText = Boolean(gradingResult);
    const hasMultipleRounds = Boolean(roundNavigation && roundNavigation.total > 1);
    return (
      <>
        {onInjectToChat && (
          <DsButton
            type="button"
            variant="ghost"
            size="icon"
            iconOnly
            onClick={onInjectToChat}
            disabled={isInjectingToChat}
            aria-label={t('learningHub:contextMenu.referenceToChat', { defaultValue: '引用到对话' })}
            title={t('learningHub:contextMenu.referenceToChat', { defaultValue: '引用到对话' })}
          >
            <ChatCircle size={20} />
          </DsButton>
        )}
        <AppMenu>
          <AppMenuTrigger asChild>
            <DsButton
              type="button"
              variant="ghost"
              size="icon"
              iconOnly
              data-testid="essay-mobile-header-more"
              aria-label={t('common:more', { defaultValue: '更多' })}
              title={t('common:more', { defaultValue: '更多' })}
            >
              <DotsThree size={22} weight="bold" />
            </DsButton>
          </AppMenuTrigger>
          <AppMenuContent align="end" width={204}>
            {resultActive && (
              <>
                <AppMenuItem
                  icon={<PencilSimple size={15} />}
                  onClick={() => setInputExpanded((prev) => !prev)}
                >
                  {inputExpanded
                    ? t('essay_grading:input_summary.collapse')
                    : isGrading
                      ? t('essay_grading:input_summary.view')
                      : t('essay_grading:input_summary.edit')}
                </AppMenuItem>
                {isGrading ? (
                  <AppMenuItem
                    icon={<CircleNotch size={15} className="animate-spin motion-reduce:animate-none" />}
                    onClick={onCancelGrading}
                  >
                    {t('essay_grading:actions.cancel_grading')}
                  </AppMenuItem>
                ) : (
                  <AppMenuItem
                    icon={<ArrowClockwise size={15} />}
                    disabled={!canGrade}
                    onClick={onGrade}
                  >
                    {t('essay_grading:input_summary.regrade')}
                  </AppMenuItem>
                )}
                <AppMenuSeparator />
              </>
            )}
            {hasMultipleRounds && roundNavigation && (
              <>
                <AppMenuLabel>{t('essay_grading:round_navigation.title')}</AppMenuLabel>
                {Array.from({ length: roundNavigation.total }, (_, idx) => (
                  <AppMenuItem
                    key={idx}
                    checked={idx === roundNavigation.currentIndex}
                    disabled={isGrading}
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
            {hasResultText && (
              <>
                <AppMenuItem icon={<Copy size={15} />} onClick={onCopyResult}>
                  {t('essay_grading:result_section.copy')}
                </AppMenuItem>
                {onSaveAsNote && !isGrading && (
                  <AppMenuItem icon={<Notebook size={15} />} onClick={onSaveAsNote}>
                    {t('essay_grading:result_section.save_as_note')}
                  </AppMenuItem>
                )}
                <AppMenuItem icon={<Download size={15} />} onClick={onExportResult}>
                  {t('essay_grading:result_section.export')}
                </AppMenuItem>
                <AppMenuSeparator />
              </>
            )}
            {!isGrading && (
              <AppMenuItem icon={<Plus size={15} />} onClick={handleOpenCustomRubric}>
                {t('essay_grading:mode.manage_custom_rubric')}
              </AppMenuItem>
            )}
            <AppMenuItem
              icon={<GearSix size={15} />}
              checked={showPromptEditor}
              onClick={() => setShowPromptEditor(!showPromptEditor)}
            >
              {t('essay_grading:settings.title')}
            </AppMenuItem>
          </AppMenuContent>
        </AppMenu>
      </>
    );
  }, [
    canGrade,
    gradingResult,
    handleOpenCustomRubric,
    inputExpanded,
    isGrading,
    isInjectingToChat,
    onCancelGrading,
    onCopyResult,
    onExportResult,
    onGrade,
    onInjectToChat,
    onSaveAsNote,
    resultActive,
    roundNavigation,
    setShowPromptEditor,
    showPromptEditor,
    t,
  ]);

  const hasMobileSubviewHost = useMobileSubviewChrome(
    {
      title: showPromptEditor
        ? t('essay_grading:settings.title')
        : (sessionTitle || t('essay_grading:page_title')),
      subtitle: showPromptEditor ? undefined : (mobileSubtitle || undefined),
      onBack: handleMobileBack,
      rightActions: mobileHeaderRightActions,
    },
    viewportIsSmallScreen && isActive !== false,
  );
  const useShellMobileHeader = viewportIsSmallScreen && hasMobileSubviewHost;

  // 桌面 / 窄屏兜底 Esc：InlineSettingsPanel 在 document 冒泡阶段优先处理内部子表单
  // （自定义标准 / 编辑模式）并 preventDefault；此处监听 window 冒泡兜底，确保按分层顺序关闭设置页。
  useEventRegistry(
    isActive !== false && showPromptEditor
      ? [
          {
            target: 'window',
            type: 'keydown',
            listener: (rawEvent) => {
              const event = rawEvent as KeyboardEvent;
              if (event.key !== 'Escape' || event.defaultPrevented || isComposingKeyEvent(event)) {
                return;
              }
              if (layoutRef.current?.closest('[inert]')) return;
              event.preventDefault();
              event.stopPropagation();
              setShowPromptEditor(false);
            },
          },
        ]
      : [],
    [isActive, showPromptEditor, setShowPromptEditor, layoutRef],
  );

  // ========== 共享面板（各断点复用同一份 props，状态源唯一：showPromptEditor） ==========
  const inputPanel = (
    <InputPanel
      ref={inputRef}
      inputText={inputText}
      setInputText={setInputText}
      modeId={modeId}
      setModeId={setModeId}
      modes={modes}
      modelId={modelId}
      setModelId={setModelId}
      models={models}
      essayType={essayType}
      setEssayType={setEssayType}
      gradeLevel={gradeLevel}
      setGradeLevel={setGradeLevel}
      isGrading={isGrading}
      gradingPhase={gradingPhase}
      onFilesDropped={onFilesDropped}
      ocrMaxFiles={ocrMaxFiles}
      customPrompt={customPrompt}
      setCustomPrompt={setCustomPrompt}
      showPromptEditor={showPromptEditor}
      setShowPromptEditor={setShowPromptEditor}
      onSavePrompt={onSavePrompt}
      onRestoreDefaultPrompt={onRestoreDefaultPrompt}
      onClear={onClear}
      onGrade={onGrade}
      onCancelGrading={onCancelGrading}
      charCount={inputCharCount}
      textStats={inputTextStats}
      currentRound={currentRound}
      roundNavigation={roundNavigation}
      // 移动壳视口（<768）不给页内设置入口：宿主移动顶栏（learning-hub
      // rightActions 更多菜单 → 设置，经 essay:openSettings 事件）已提供，页内
      // 保留会形成重复次级入口。仅看视口不看容器 compact——桌面窄容器
      // （分屏/浮窗）没有移动顶栏，页内按钮仍是唯一入口
      onOpenSettings={settingsAsPage || viewportIsSmallScreen ? undefined : () => setShowPromptEditor(!showPromptEditor)}
      onOpenCustomRubric={handleOpenCustomRubric}
      uploadedImages={uploadedImages}
      onRemoveImage={onRemoveImage}
      onRetryImageOcr={onRetryImageOcr}
      topicText={topicText}
      setTopicText={setTopicText}
      topicImages={topicImages}
      onTopicFilesDropped={onTopicFilesDropped}
      onRemoveTopicImage={onRemoveTopicImage}
      onCollapse={resultActive ? collapseInput : undefined}
    />
  );

  const inputSummaryBar = (
    <InputSummaryBar
      modeName={modeName}
      modelName={modelName}
      textStats={inputTextStats}
      isGrading={isGrading}
      canGrade={canGrade}
      expandButtonRef={expandButtonRef}
      onExpand={expandInput}
      onGrade={onGrade}
      onCancelGrading={onCancelGrading}
      onOpenCustomRubric={handleOpenCustomRubric}
    />
  );

  const resultPanel = (
    <ResultPanel
      ref={resultRef}
      gradingResult={gradingResult}
      isGrading={isGrading}
      charCount={resultCharCount}
      onCopyResult={onCopyResult}
      onExportResult={onExportResult}
      error={error}
      errorKind={errorKind}
      hasConfiguredModels={models.length > 0}
      onOpenModelSettings={onOpenModelSettings}
      canRetry={canRetry}
      onRetry={onRetry}
      onRegrade={onRegrade}
      originalText={originalText ?? inputText}
      isPartialResult={isPartialResult}
      onApplySuggestion={onApplySuggestion}
      onUndoSuggestion={onUndoSuggestion}
      appliedSuggestionKeys={appliedSuggestionKeys}
      onSaveAsNote={onSaveAsNote}
      onGenerateCards={onGenerateCards}
      isGeneratingCards={isGeneratingCards}
      onSaveMistakes={onSaveMistakes}
      isSavingMistakes={isSavingMistakes}
      mistakesFeedback={mistakesFeedback}
      onDismissMistakesFeedback={onDismissMistakesFeedback}
      currentRound={currentRound}
      roundNavigation={roundNavigation}
      navigateRoundsInHeader={inputCollapsed}
      compactMobileChrome={useShellMobileHeader}
      gradingModeId={resultGradingModeId}
      staleRubric={showPromptEditor ? null : staleRubric}
      onRegradeWithSelectedRubric={handleRegradeWithSelectedRubric}
      canRegradeWithSelectedRubric={canGrade}
    />
  );

  const settingsPanel = (
    <InlineSettingsPanel
      isOpen={showPromptEditor}
      onClose={() => setShowPromptEditor(false)}
      // 仅移动壳视口隐藏自绘标题行（宿主顶栏提供 chrome 与设置开关）；
      // 桌面窄容器（分屏/浮窗）没有移动顶栏，标题行 X 仍是可见退出路径
      mobileFullscreen={!useSettingsPage && viewportIsSmallScreen}
      isActive={isActive}
      modeId={modeId}
      setModeId={setModeId}
      modes={modes}
      modelId={modelId}
      setModelId={setModelId}
      models={models}
      customPrompt={customPrompt}
      setCustomPrompt={setCustomPrompt}
      onSavePrompt={onSavePrompt}
      onRestoreDefaultPrompt={onRestoreDefaultPrompt}
      isGrading={isGrading}
      onModesChange={onModesChange}
      essayType={essayType}
      setEssayType={setEssayType}
      gradeLevel={gradeLevel}
      setGradeLevel={setGradeLevel}
      customRubricRequestNonce={customRubricRequestNonce}
      staleRubric={showPromptEditor ? staleRubric : null}
      onRegradeWithSelectedRubric={handleRegradeFromSettings}
      canRegradeWithSelectedRubric={canGrade}
    />
  );

  // ========== 设置区 ==========
  // 移动端：主分栏上方高度过渡展开的内联区块，推挤内容而非遮挡。
  // 关闭态经 visibility 过渡转为 hidden，退出焦点链与无障碍树。
  const mobileSettingsSection = (
    <div
      className={cn(
        'shrink-0 overflow-hidden bg-background',
        'transition-[height,visibility] duration-[var(--panel-open-dur,250ms)] ease-[var(--panel-ease,ease-out)] motion-reduce:transition-none',
        showPromptEditor ? 'visible h-[min(60dvh,420px)] border-b border-border/40' : 'invisible h-0',
      )}
      aria-hidden={!showPromptEditor}
    >
      {/* 内层固定高度：高度过渡期间内容不回流 */}
      <div className="h-[min(60dvh,420px)]">{settingsPanel}</div>
    </div>
  );

  // 桌面端：设置以独立整页视图占满主区（由侧边栏"批改设置"标签或设置按钮进入），
  // 不再使用右侧滑入列；批改主界面保持挂载（display:none），保留分栏比例与滚动位置。
  const desktopSettingsPage = (
    <div
      className={cn(
        'flex-1 min-h-0 overflow-hidden bg-background',
        showPromptEditor ? 'ui-rise-in' : 'hidden',
      )}
      aria-hidden={!showPromptEditor}
    >
      <div className="mx-auto h-full min-h-0 w-full max-w-3xl">
        {settingsPanel}
      </div>
    </div>
  );

  // ========== 统一布局：所有断点共用一个结构 ==========
  // 小屏：设置区块在上（高度过渡）+ 上下分栏；
  // 非小屏：设置打开时整页视图替换主分栏（主分栏保持挂载）。
  return (
    <div
      ref={layoutRef}
      data-essay-layout={isSplit ? 'split' : 'stack'}
      className="essay-grading-root flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-background"
    >
      {/* 两个面板共用阶段播报，完成、取消和失败沿用工作台通知。 */}
      <span className="sr-only" role="status" aria-live="polite">
        {gradingPhase && t(`essay_grading:progress.phase_${gradingPhase}`)}
      </span>
      {!useSettingsPage && mobileSettingsSection}
      {useSettingsPage && desktopSettingsPage}

      <div className={cn('flex flex-1 min-h-0', useSettingsPage && showPromptEditor && 'hidden')}>
        <div ref={mainAreaRef} className="flex-1 min-w-0 h-full">
          {!resultActive ? (
            /* 尚无批改内容：输入区直接占满单页画布，去掉冗余底部占位分割栏 */
            <div className="flex h-full min-h-0 flex-col bg-background">
              <div className="flex-1 min-h-0 [&>*]:!h-full [&>*]:!min-h-0 [&>*]:!basis-auto [&>*]:!flex-none">
                {inputPanel}
              </div>
              <span className="sr-only">{t('essay_grading:result_empty.title')}</span>
            </div>
          ) : inputCollapsed ? (
            <div className="flex h-full min-h-0 flex-col bg-background">
              {!useShellMobileHeader && inputSummaryBar}
              <div className="flex flex-1 min-h-0">{resultPanel}</div>
            </div>
          ) : isSmallScreen ? (
            /* 小屏/360px 点击「编辑原文」互斥切换为纯编辑视图，避免与分数报告上下叠压 */
            <div
              data-testid="essay-mobile-edit-view"
              className="flex h-full min-h-0 flex-col bg-background [&>*]:!h-full [&>*]:!min-h-0 [&>*]:!basis-auto [&>*]:!flex-none"
            >
              {inputPanel}
            </div>
          ) : isSplit ? (
            <HorizontalResizable
              initial={0.5}
              minLeft={0.3}
              minRight={0.3}
              className="bg-background"
              left={inputPanel}
              right={resultPanel}
            />
          ) : (
            /* 小屏固定 40/60 上下堆叠不可拖（fixed 模式无手柄）；桌面窄容器仍可拖 */
            <VerticalResizable
              fixed={isSmallScreen}
              initial={isSmallScreen ? 0.4 : 0.45}
              minTop={isSmallScreen ? 0.2 : 0.25}
              minBottom={isSmallScreen ? 0.3 : 0.35}
              className="bg-background"
              top={inputPanel}
              bottom={resultPanel}
            />
          )}
        </div>
      </div>
    </div>
  );
};
