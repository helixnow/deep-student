/**
 * 组卷生成器组件
 * 
 * 功能：
 * - 组卷配置面板（题型选择、数量设置、难度筛选）
 * - 预览生成的试卷
 * - 保存试卷并导出 PDF / Word / Markdown
 */

import React, { useState, useCallback, useMemo, useEffect, useRef } from 'react';
import { cn } from '@/utils/cn';
import { usePracticeRequestScope } from './usePracticeRequestScope';
import { MarkdownRenderer } from '@/features/chat/components/renderers';
import { LatexText } from '@/components/LatexText';
import { DsButton } from '@/components/ui/DsButton';
import { QuestionMaterialView } from '@/components/QuestionMaterialView';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/shad/Card';
import { Badge } from '@/components/ui/shad/Badge';
import { Input } from '@/components/ui/shad/Input';
import { Label } from '@/components/ui/shad/Label';
import { Switch } from '@/components/ui/shad/Switch';
import { ScrollArea } from '@/components/ui/shad/ScrollArea';
import {
  FileText,
  Download,
  Eye,
  GearSix,
  Target,
  Tag,
  CircleNotch,
  DownloadSimple,
  Printer,
  CaretDown,
  CaretUp,
  CheckCircle,
} from '@phosphor-icons/react';
import { invoke } from '@tauri-apps/api/core';
import {
  useQuestionBankStore,
  PaperConfig,
  PaperExportFormat,
  GeneratedPaper,
  Question,
  PRACTICE_QUESTION_TYPES,
} from '@/stores/questionBankStore';
import { useTranslation } from 'react-i18next';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { getErrorMessage } from '@/utils/errorUtils';
import { findTypeShortages } from './paperValidation';
import { paperAnswer } from './paperDocument';
import { formatAnswerMathMarkdown } from './practiceAnswerText';
import { registerBackHandler, BACK_PRIORITY } from '@/app/navigation/androidBackCoordinator';

interface PaperGeneratorProps {
  examId: string;
  availableTags?: string[];
  onGenerate?: (paper: GeneratedPaper) => void;
  /** 宿主标签页是否活跃：保活隐藏（display:none）的实例不注册 Android 返回键 handler */
  isActive?: boolean;
  /** 嵌入 PracticeLauncher / PaperLibrary 等自带顶栏的容器时省略内部重复标题与重复返回按钮 */
  embedded?: boolean;
  className?: string;
}

// 组卷可配置的题型（含 2026-07 新增 true_false/numeric/matching/ordering）
const QUESTION_TYPE_KEYS = PRACTICE_QUESTION_TYPES.filter((key) => key !== 'other');

const DIFFICULTY_KEYS = ['easy', 'medium', 'hard', 'very_hard'] as const;

const EXPORT_FORMAT_KEYS: Array<{ key: PaperExportFormat; icon: React.ReactNode; available: boolean }> = [
  { key: 'preview', icon: <Eye size={16} />, available: true },
  { key: 'pdf', icon: <DownloadSimple size={16} />, available: true },
  { key: 'word', icon: <FileText size={16} />, available: true },
  { key: 'markdown', icon: <FileText size={16} />, available: true },
];

export const PaperGenerator: React.FC<PaperGeneratorProps> = ({
  examId,
  availableTags = [],
  onGenerate,
  isActive,
  embedded = false,
  className,
}) => {
  const { t } = useTranslation('practice');
  const beginRequest = usePracticeRequestScope(examId);
  
  // Store
  const {
    generatedPaper: storedGeneratedPaper,
    setGeneratedPaper,
    generatePaper,
    isLoadingPractice,
  } = useQuestionBankStore();
  const generatedPaper = storedGeneratedPaper?.exam_id === examId ? storedGeneratedPaper : null;
  
  // 配置状态
  const [title, setTitle] = useState(() => t('paper.defaultTitle'));
  const [typeSelection, setTypeSelection] = useState<Record<string, number>>({});
  const [selectedDifficulties, setSelectedDifficulties] = useState<string[]>([]);
  const [selectedTags, setSelectedTags] = useState<string[]>([]);
  const [shuffle, setShuffle] = useState(true);
  const [includeAnswers, setIncludeAnswers] = useState(true);
  const [includeExplanations, setIncludeExplanations] = useState(true);
  const [exportFormat, setExportFormat] = useState<PaperExportFormat>('preview');
  
  // UI 状态
  const [showPreview, setShowPreview] = useState(false);
  const [expandedQuestions, setExpandedQuestions] = useState<Set<string>>(new Set());
  const [exporting, setExporting] = useState(false);
  const exportingRef = useRef(false);

  // isActive === false：保活隐藏（display:none 标签页）的实例不注册返回键 handler，
  // 避免吞掉当前活跃视图的返回键（未传 isActive 的宿主行为不变）
  useEffect(() => {
    if (!showPreview || isActive === false) return;
    return registerBackHandler(() => {
      setShowPreview(false);
      return true;
    }, BACK_PRIORITY.overlay);
  }, [showPreview, isActive]);
  const [generationError, setGenerationError] = useState<string | null>(null);
  const [availableCounts, setAvailableCounts] = useState<Record<string, number> | null>(null);
  useEffect(() => {
    setShowPreview(false);
    setExpandedQuestions(new Set());
    setGenerationError(null);
    let cancelled = false;
    void Promise.resolve(invoke<Record<string, number> | undefined>('qbank_count_by_type', { examId }))
      .then((counts) => {
        if (!cancelled) setAvailableCounts(counts ?? null);
      })
      .catch(() => {
        if (!cancelled) setAvailableCounts(null);
      });
    return () => {
      cancelled = true;
    };
  }, [examId]);
  
  // 计算总题数
  const totalQuestions = useMemo(() => {
    return Object.values(typeSelection).reduce((a, b) => a + b, 0);
  }, [typeSelection]);
  
  // 更新题型数量
  const handleTypeChange = useCallback((key: string, value: number) => {
    setTypeSelection((prev) => ({
      ...prev,
      [key]: value,
    }));
  }, []);
  
  // 切换难度选择
  const toggleDifficulty = useCallback((key: string) => {
    setSelectedDifficulties((prev) =>
      prev.includes(key)
        ? prev.filter((d) => d !== key)
        : [...prev, key]
    );
  }, []);
  
  // 切换标签选择
  const toggleTag = useCallback((tag: string) => {
    setSelectedTags((prev) =>
      prev.includes(tag)
        ? prev.filter((t) => t !== tag)
        : [...prev, tag]
    );
  }, []);
  
  // 生成试卷
  const handleGenerate = useCallback(async () => {
    const isCurrent = beginRequest();
    // 题库余量校验：请求数 > 题库实际数量时，后端随机抽取会静默少抽，
    // 这里先拦下并提示用户调整后重试。统计失败时 availableByType 保持
    // null，跳过校验放行（保持旧行为兜底），避免误报“库存不足”阻断组卷。
    let availableByType: Record<string, number> | null = null;
    try {
      availableByType = await invoke<Record<string, number>>('qbank_count_by_type', { examId });
    } catch (err) {
      console.error('Failed to count questions by type, skip availability check:', err);
    }
    if (!isCurrent()) return;
    const shortages = availableByType
      ? findTypeShortages(typeSelection, availableByType)
      : [];
    if (shortages.length > 0) {
      const details = shortages
        .map(
          ({ questionType, requested, available }) =>
            `${t(`questionType.${questionType}`)} ${requested} > ${available}`,
        )
        .join(', ');
      const message = t('paper.insufficientQuestions', { details });
      setGenerationError(message);
      showGlobalNotification('warning', message);
      return;
    }

    const config: PaperConfig = {
      title,
      type_selection: typeSelection,
      difficulty_filter: selectedDifficulties.length > 0 ? selectedDifficulties : undefined,
      tags_filter: selectedTags.length > 0 ? selectedTags : undefined,
      shuffle,
      include_answers: includeAnswers,
      include_explanations: includeExplanations,
      export_format: exportFormat,
    };
    
    setGenerationError(null);
    try {
      const paper = await generatePaper(examId, config);
      if (!isCurrent() || useQuestionBankStore.getState().generatedPaper !== paper) return;
      setShowPreview(true);
      onGenerate?.(paper);
    } catch (err: unknown) {
      if (!isCurrent()) return;
      console.error('Failed to generate paper:', err);
      const message = getErrorMessage(err);
      setGenerationError(message);
      showGlobalNotification(
        'error',
        t('paper.generateFailed', { error: message }),
      );
    }
  }, [examId, title, typeSelection, selectedDifficulties, selectedTags, shuffle, includeAnswers, includeExplanations, exportFormat, generatePaper, onGenerate, t, beginRequest]);
  
  // Export the saved paper independently of generation.
  const handleExport = useCallback(async () => {
    if (!generatedPaper) return;
    if (exportFormat === 'preview') return;
    if (exportingRef.current) return;
    exportingRef.current = true;
    setExporting(true);
    try {
      const { exportPaperToFile } = await import('./paperExport');
      await exportPaperToFile(generatedPaper, { format: exportFormat, includeAnswers, includeExplanations });
    } catch (err: unknown) {
      console.error('Failed to export paper:', err);
      showGlobalNotification('error', getErrorMessage(err));
    } finally {
      exportingRef.current = false;
      setExporting(false);
    }
  }, [generatedPaper, exportFormat, includeAnswers, includeExplanations]);
  
  // 切换题目展开
  const toggleQuestion = useCallback((id: string) => {
    setExpandedQuestions((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  }, []);
  
  // 预览界面
  if (showPreview && generatedPaper) {
    return (
      <div className={cn('ui-rise-in space-y-4', className)}>
        <div className="mx-auto flex w-full max-w-[52rem] flex-col items-stretch gap-3 pb-2 sm:flex-row sm:items-center sm:justify-between">
          <div
            className="flex min-w-0 items-center gap-2 text-base font-semibold text-foreground"
            title={generatedPaper.title}
          >
            <FileText size={18} className="shrink-0 text-primary" />
            <span className="truncate">{generatedPaper.title}</span>
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Badge variant="secondary" className="font-mono tabular-nums">
              {generatedPaper.questions.length} {t('paper.questions')}
            </Badge>
            {!embedded && (
              <DsButton
                variant="outline"
                size="sm"
                onClick={() => setShowPreview(false)}
              >
                {t('paper.back')}
              </DsButton>
            )}
            {exportFormat !== 'preview' && (
              <DsButton
                size="sm"
                disabled={exporting}
                onClick={() => { void handleExport(); }}
              >
                {exporting
                  ? <CircleNotch size={16} className="mr-1 animate-spin motion-reduce:animate-none" />
                  : <Download size={16} className="mr-1" />}
                {exporting ? t('batch.exporting') : t('paper.export')}
              </DsButton>
            )}
          </div>
        </div>
        
        {/* 统一纸面预览阴影与单层细分割线 */}
        <ScrollArea
          className="max-h-[min(74vh,960px)]"
          viewportClassName="max-h-[min(74vh,960px)] pr-0 sm:pr-2"
          applyDefaultViewportClassName={false}
        >
          <div className="mx-auto max-w-[52rem] overflow-hidden rounded-xl border border-border/45 bg-card/50 shadow-sm divide-y divide-border/35">
            {generatedPaper.questions.map((question, idx) => (
              <div key={question.id} className="[content-visibility:auto] [contain-intrinsic-size:auto_72px]">
                <DsButton variant="ghost" size="sm" className="!w-full !text-left !p-4 !h-auto !rounded-none hover:bg-foreground/[0.03]" onClick={() => toggleQuestion(question.id)}>
                  <div className="flex w-full items-start gap-3">
                    <span className="flex-shrink-0 font-mono text-xs font-medium tabular-nums text-muted-foreground pt-0.5">
                      {idx + 1}.
                    </span>
                    <div className="flex-1 min-w-0">
                      <div className="text-sm text-foreground/90 leading-relaxed line-clamp-2">
                        <LatexText content={formatAnswerMathMarkdown(question.content)} />
                      </div>
                    </div>
                    {expandedQuestions.has(question.id) ? (
                      <CaretUp size={16} className="text-muted-foreground flex-shrink-0" />
                    ) : (
                      <CaretDown size={16} className="text-muted-foreground flex-shrink-0" />
                    )}
                  </div>
                </DsButton>
                
                {expandedQuestions.has(question.id) && (
                  <div className="ui-rise-in space-y-3 border-t border-border/30 bg-background/40 px-4 pb-4 pt-3">
                    {!!question.materials?.length && <QuestionMaterialView materials={question.materials} />}
                    {/* 选项 */}
                    {question.options && question.options.length > 0 && (
                      <div className="ml-0 space-y-2 sm:ml-6">
                        {question.options.map((opt) => (
                          <div key={opt.key} className="flex items-start gap-2 text-sm">
                            <span className="font-mono text-xs font-medium text-muted-foreground pt-0.5">{opt.key}.</span>
                            <LatexText content={formatAnswerMathMarkdown(opt.content)} className="min-w-0 flex-1" />
                          </div>
                        ))}
                      </div>
                    )}
                    
                    {/* 答案：扁平化无边框浅色块，避免卡片内套描边卡片 */}
                    {includeAnswers && paperAnswer(question).trim() && (
                      <div className="ml-0 rounded-lg bg-success/[0.06] px-3 py-2.5 sm:ml-6">
                        <div className="mb-1 flex items-center gap-1.5 text-xs font-medium text-success">
                          <CheckCircle size={15} />
                          {t('paper.answer')}
                        </div>
                        <div className="text-sm">
                          <MarkdownRenderer content={formatAnswerMathMarkdown(paperAnswer(question))} />
                        </div>
                      </div>
                    )}
                    
                    {/* 解析：扁平化无边框浅色块 */}
                    {includeExplanations && question.explanation && (
                      <div className="ml-0 rounded-lg bg-muted/40 px-3 py-2.5 sm:ml-6">
                        <div className="mb-1 text-xs font-medium text-foreground">
                          {t('paper.explanation')}
                        </div>
                        <div className="text-sm text-muted-foreground"><MarkdownRenderer content={question.explanation} /></div>
                      </div>
                    )}
                  </div>
                )}
              </div>
            ))}
          </div>
        </ScrollArea>
      </div>
    );
  }
  
  // 配置界面（与其余练习模式配置面板统一：透明背景、无边框、限宽收敛）
  return (
    <Card className={cn('mx-auto max-w-[52rem] bg-transparent border-transparent shadow-none', className)}>
      {!embedded && (
        <CardHeader className="px-0 pb-4 sm:px-6">
          <CardTitle className="flex items-center gap-2 text-base">
            <FileText size={18} className="text-primary" />
            {t('paper.title')}
          </CardTitle>
        </CardHeader>
      )}
      <CardContent className={cn('space-y-5 px-0 sm:px-6', embedded && 'pt-1')}>
        {/* 试卷标题 */}
        <div className="space-y-1.5">
          <Label>{t('paper.paperTitle')}</Label>
          <Input
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder={t('paper.titlePlaceholder')}
            className="text-base sm:text-sm"
          />
        </div>
        
        {/* 题型选择：双列紧凑栅格 + 题库余量提示 */}
        <div className="space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <Label className="flex items-center gap-1.5">
              <GearSix size={16} />
              {t('paper.typeSelection')}
            </Label>
            <div className="text-xs text-muted-foreground">
              {t('paper.totalSelected')}{' '}
              <span className="font-mono font-semibold text-foreground tabular-nums">{totalQuestions}</span>{' '}
              {t('paper.questions')}
            </div>
          </div>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            {QUESTION_TYPE_KEYS.map((key) => {
              const available = availableCounts?.[key];
              return (
                <div
                  key={key}
                  className="flex items-center justify-between gap-2 rounded-lg border border-border/40 bg-foreground/[0.02] px-3 py-1.5"
                >
                  <div className="flex min-w-0 items-baseline gap-1.5">
                    <span
                      className="min-w-0 break-words text-sm text-foreground"
                      title={t(`questionType.${key}`)}
                    >
                      {t(`questionType.${key}`)}
                    </span>
                    {available !== undefined && (
                      <span className="shrink-0 font-mono text-2xs tabular-nums text-muted-foreground">
                        /{available}
                      </span>
                    )}
                  </div>
                  <Input
                    type="number"
                    inputMode="numeric"
                    min={0}
                    max={available !== undefined ? available : undefined}
                    step={1}
                    value={typeSelection[key] ?? 0}
                    onChange={(e) =>
                      handleTypeChange(key, Math.max(0, Math.floor(Number(e.target.value) || 0)))
                    }
                    aria-label={t(`questionType.${key}`)}
                    className="h-8 min-w-0 max-w-20 shrink-0 text-right font-mono text-base sm:text-sm tabular-nums"
                  />
                </div>
              );
            })}
          </div>
        </div>
        
        {/* 难度筛选 */}
        <div className="space-y-2">
          <Label className="flex items-center gap-1.5">
            <Target size={16} />
            {t('paper.difficultyFilter')}
            <span className="text-muted-foreground text-xs">{t('paper.noRestriction')}</span>
          </Label>
          <div className="flex flex-wrap gap-1.5">
            {DIFFICULTY_KEYS.map((key) => (
              <DsButton
                key={key}
                variant="ghost" size="sm"
                onClick={() => toggleDifficulty(key)}
                className={cn(
                  '!h-auto !rounded-lg !px-3 !py-1.5 text-xs font-medium border',
                  selectedDifficulties.includes(key)
                    ? 'border-primary/45 bg-primary/[0.06] text-foreground'
                    : 'border-border/40 bg-foreground/[0.03] text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground'
                )}
              >
                {t(`difficultyLevel.${key}`)}
              </DsButton>
            ))}
          </div>
        </div>
        
        {/* 标签筛选 */}
        {availableTags.length > 0 && (
          <div className="space-y-2">
            <Label className="flex items-center gap-1.5">
              <Tag size={16} />
              {t('paper.tagsFilter')}
              <span className="text-muted-foreground text-xs">{t('paper.noRestriction')}</span>
            </Label>
            <div className="flex flex-wrap gap-1.5">
              {availableTags.map((tag) => (
                <DsButton
                  key={tag}
                  variant="ghost" size="sm"
                  onClick={() => toggleTag(tag)}
                  className={cn(
                    '!h-auto !rounded-md !px-2.5 !py-1 text-xs border',
                    selectedTags.includes(tag)
                      ? 'border-primary/45 bg-primary/10 text-primary'
                      : 'border-border/35 bg-muted/60 text-muted-foreground hover:bg-[var(--interactive-hover)]'
                  )}
                >
                  {tag}
                </DsButton>
              ))}
            </div>
          </div>
        )}
        
        {/* 其他选项 */}
        <div className="grid grid-cols-1 gap-2.5 rounded-lg border border-border/35 bg-foreground/[0.015] p-3 sm:grid-cols-3">
          <div className="flex items-center justify-between gap-2">
            <Label className="text-xs sm:text-sm">{t('paper.shuffle')}</Label>
            <Switch checked={shuffle} onCheckedChange={setShuffle} />
          </div>
          <div className="flex items-center justify-between gap-2">
            <Label className="text-xs sm:text-sm">{t('paper.includeAnswers')}</Label>
            <Switch checked={includeAnswers} onCheckedChange={setIncludeAnswers} />
          </div>
          <div className="flex items-center justify-between gap-2">
            <Label className="text-xs sm:text-sm">{t('paper.includeExplanations')}</Label>
            <Switch checked={includeExplanations} onCheckedChange={setIncludeExplanations} />
          </div>
        </div>
        
        {/* 导出格式 */}
        <div className="space-y-2">
          <Label>{t('paper.exportFormat')}</Label>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {EXPORT_FORMAT_KEYS.map(({ key, icon, available }) => (
              <DsButton
                key={key}
                variant="ghost" size="sm"
                disabled={!available}
                title={available ? undefined : t('paper.exportComingSoon')}
                onClick={() => setExportFormat(key)}
                className={cn(
                  '!flex !flex-col !items-center !gap-1 !p-2.5 !h-auto !rounded-lg border',
                  exportFormat === key
                    ? 'border-primary bg-primary/10 text-primary'
                    : 'border-border/50 hover:bg-[var(--interactive-hover)]',
                  !available && 'opacity-55',
                )}
              >
                {icon}
                <span className="text-xs">{t(`paper.format.${key}`)}</span>
                {!available && (
                  <Badge variant="secondary" className="px-1.5 py-0 text-2xs leading-4">
                    {t('paper.comingSoonBadge')}
                  </Badge>
                )}
              </DsButton>
            ))}
          </div>
        </div>

        {generationError && (
          <div
            role="alert"
            className="ui-rise-in flex items-start gap-2 rounded-md border border-destructive/25 bg-destructive/10 px-3 py-2 text-sm text-destructive"
          >
            <span>{t('paper.generateFailed', { error: generationError })}</span>
          </div>
        )}
        
        <DsButton
          onClick={handleGenerate}
          disabled={isLoadingPractice || totalQuestions === 0}
          className="h-9 w-full text-sm"
        >
          {isLoadingPractice ? (
            <>
              <CircleNotch size={18} className="mr-2 animate-spin motion-reduce:animate-none" />
              {t('paper.generating')}
            </>
          ) : (
            <>
              <FileText size={18} className="mr-2" />
              {t('paper.generate')}
            </>
          )}
        </DsButton>
      </CardContent>
    </Card>
  );
};

export default PaperGenerator;
