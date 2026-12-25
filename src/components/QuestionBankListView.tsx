/**
 * 题目集列表视图
 * 
 * 简洁风格设计：
 * - 极简主义，内容优先
 * - 大量留白，清晰层级
 * - 微妙的 hover 效果
 * - 柔和的颜色系统
 */

import React, { useState, useMemo, useCallback, useEffect, useRef } from 'react';
import { cn } from '@/utils/cn';
import { ScrollArea } from '@/components/ui/shad/ScrollArea';
import { DsButton } from '@/components/ui/DsButton';
import { coarseHitClassFor24, coarseHitClassFor28 } from '@/components/ui/coarseHit';
import { AppSelect, type AppSelectOption } from '@/components/ui/app-menu';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/shad/Popover';
import { UiPresence } from '@/components/ui/UiPresence';
import { Input } from '@/components/ui/shad/Input';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import {
  MagnifyingGlass,
  Funnel,
  Check,
  CheckCircle,
  X,
  CaretDoubleLeft,
  CaretDoubleRight,
  CaretLeft,
  CaretRight,
  GridNine,
  List,
  Star,
  Play,
  Trash,
  ArrowClockwise,
  CheckSquare,
  SelectionInverse,
  ListChecks,
  PencilSimple,
  Eye,
  Warning,
  Image as ImageIcon,
  Plus,
  CircleNotch,
  Scan,
  Table as TableIcon,
  Sparkle,
  TreeStructure,
} from '@phosphor-icons/react';
import { ExamIcon } from '@/features/learning-hub/icons/ResourceIcons';
import { useTranslation } from 'react-i18next';
import type { Question, QuestionBankStats, QuestionStatus, Difficulty, QuestionType } from '@/api/questionBankApi';
import {
  extractGenerationTaskAttribution,
  type PendingAuthoringDraftView,
  type QbankGenerationTask,
} from '@/types/qbankGeneration';
import { QuestionInlineEditor } from './QuestionInlineEditor';
import { QuestionMaterialView, buildDisplayGroups, type QuestionDisplayGroup } from './QuestionMaterialView';
import { QuestionStructureManager } from './QuestionStructureManager';
import { QuestionPreviewSnippet } from './question-bank/QuestionPreviewSnippet';
import { UnifiedDragDropZone } from '@/components/shared/UnifiedDragDropZone';
import { Skeleton } from '@/components/ui/shad/Skeleton';
import { EXAM_DOCUMENT_TYPE, EXAM_IMAGE_TYPE } from './ExamSheetUploader';
import { getQuestionTypeMeta, QUESTION_TYPE_ORDER, type ExtendedQuestionType } from './questionTypeMeta';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';

export const QBANK_LIST_DEFAULT_PAGE_SIZE = 50;
export const QBANK_LIST_PAGE_SIZE_OPTIONS = [20, 50, 100] as const;
type QBankListPageSize = (typeof QBANK_LIST_PAGE_SIZE_OPTIONS)[number];

export interface QuestionBankListViewStateSnapshot {
  searchQuery: string;
  debouncedSearch: string;
  statusFilter: QuestionStatus | 'all';
  difficultyFilter: Difficulty | 'all';
  typeFilter: QuestionType | 'all';
  tagFilter: string | 'all';
  showFavoriteOnly: boolean;
  page: number;
  pageSize: number;
  scrollTop: number;
}

const QBANK_LIST_STATE_STORAGE_PREFIX = 'deepstudent.qbank.listViewState.v1:';
const qbankListViewStateMemory = new Map<string, QuestionBankListViewStateSnapshot>();

const DEFAULT_QBANK_LIST_VIEW_STATE: QuestionBankListViewStateSnapshot = {
  searchQuery: '',
  debouncedSearch: '',
  statusFilter: 'all',
  difficultyFilter: 'all',
  typeFilter: 'all',
  tagFilter: 'all',
  showFavoriteOnly: false,
  page: 1,
  pageSize: QBANK_LIST_DEFAULT_PAGE_SIZE,
  scrollTop: 0,
};

const VALID_QBANK_STATUS_FILTERS = new Set<QuestionStatus | 'all'>([
  'all',
  'new',
  'in_progress',
  'mastered',
  'review',
]);

const VALID_QBANK_DIFFICULTY_FILTERS = new Set<Difficulty | 'all'>([
  'all',
  'easy',
  'medium',
  'hard',
  'very_hard',
]);

function sanitizeQBankListViewState(raw: unknown): QuestionBankListViewStateSnapshot | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const searchQuery = typeof obj.searchQuery === 'string' ? obj.searchQuery : '';
  const debouncedSearch = typeof obj.debouncedSearch === 'string' ? obj.debouncedSearch : searchQuery;
  const statusFilter = typeof obj.statusFilter === 'string'
    && VALID_QBANK_STATUS_FILTERS.has(obj.statusFilter as QuestionStatus | 'all')
    ? (obj.statusFilter as QuestionStatus | 'all')
    : 'all';
  const difficultyFilter = typeof obj.difficultyFilter === 'string'
    && VALID_QBANK_DIFFICULTY_FILTERS.has(obj.difficultyFilter as Difficulty | 'all')
    ? (obj.difficultyFilter as Difficulty | 'all')
    : 'all';
  const typeFilter = typeof obj.typeFilter === 'string' && obj.typeFilter.trim()
    ? (obj.typeFilter as QuestionType | 'all')
    : 'all';
  const tagFilter = typeof obj.tagFilter === 'string' && obj.tagFilter.trim()
    ? obj.tagFilter
    : 'all';
  const showFavoriteOnly = obj.showFavoriteOnly === true;
  const page = typeof obj.page === 'number' && Number.isFinite(obj.page) && obj.page >= 1
    ? Math.trunc(obj.page)
    : 1;
  const rawPageSize = typeof obj.pageSize === 'number' && Number.isFinite(obj.pageSize)
    ? Math.trunc(obj.pageSize)
    : QBANK_LIST_DEFAULT_PAGE_SIZE;
  const pageSize = QBANK_LIST_PAGE_SIZE_OPTIONS.includes(rawPageSize as QBankListPageSize)
    ? rawPageSize
    : QBANK_LIST_DEFAULT_PAGE_SIZE;
  const scrollTop = typeof obj.scrollTop === 'number' && Number.isFinite(obj.scrollTop) && obj.scrollTop >= 0
    ? obj.scrollTop
    : 0;
  return {
    searchQuery,
    debouncedSearch,
    statusFilter,
    difficultyFilter,
    typeFilter,
    tagFilter,
    showFavoriteOnly,
    page,
    pageSize,
    scrollTop,
  };
}

function readPersistedQBankListViewState(examId?: string): QuestionBankListViewStateSnapshot {
  if (!examId) return { ...DEFAULT_QBANK_LIST_VIEW_STATE };
  const cached = qbankListViewStateMemory.get(examId);
  if (cached) return { ...cached };
  if (typeof window !== 'undefined') {
    try {
      const raw = window.sessionStorage.getItem(`${QBANK_LIST_STATE_STORAGE_PREFIX}${examId}`);
      if (raw) {
        const parsed = sanitizeQBankListViewState(JSON.parse(raw));
        if (parsed) {
          qbankListViewStateMemory.set(examId, parsed);
          return { ...parsed };
        }
      }
    } catch {
      // ignore storage errors
    }
  }
  return { ...DEFAULT_QBANK_LIST_VIEW_STATE };
}

function writePersistedQBankListViewState(
  examId: string | undefined,
  snapshot: QuestionBankListViewStateSnapshot,
): void {
  if (!examId) return;
  const sanitized = sanitizeQBankListViewState(snapshot) ?? { ...DEFAULT_QBANK_LIST_VIEW_STATE };
  qbankListViewStateMemory.set(examId, sanitized);
  if (typeof window !== 'undefined') {
    try {
      window.sessionStorage.setItem(
        `${QBANK_LIST_STATE_STORAGE_PREFIX}${examId}`,
        JSON.stringify(sanitized),
      );
    } catch {
      // ignore storage quota errors
    }
  }
}

export function clearQuestionBankListViewState(examId?: string): void {
  if (examId) {
    qbankListViewStateMemory.delete(examId);
    if (typeof window !== 'undefined') {
      try {
        window.sessionStorage.removeItem(`${QBANK_LIST_STATE_STORAGE_PREFIX}${examId}`);
      } catch { /* ignore */ }
    }
    return;
  }
  qbankListViewStateMemory.clear();
  if (typeof window !== 'undefined') {
    try {
      const keysToRemove: string[] = [];
      for (let i = 0; i < window.sessionStorage.length; i += 1) {
        const key = window.sessionStorage.key(i);
        if (key?.startsWith(QBANK_LIST_STATE_STORAGE_PREFIX)) {
          keysToRemove.push(key);
        }
      }
      for (const key of keysToRemove) {
        window.sessionStorage.removeItem(key);
      }
    } catch { /* ignore */ }
  }
}

export interface QuestionListFilters {
  search?: string;
  status?: QuestionStatus | 'all';
  difficulty?: Difficulty | 'all';
  isFavorite?: boolean;
  /** 题型筛选（可选，向后兼容新增） */
  questionType?: QuestionType | 'all';
}

export interface QuestionBankListViewProps {
  questions: Question[];
  stats?: QuestionBankStats;
  onQuestionClick?: (index: number) => void;
  /** 只读查看答案/解析（行 hover 快捷操作，index 为全量题目下标） */
  onViewAnswer?: (index: number) => void;
  /** 后端筛选回调（如果提供，则使用后端筛选而不是本地过滤） */
  onFilterChange?: (filters: QuestionListFilters) => void;
  /** 是否正在加载（后端筛选时使用） */
  isLoading?: boolean;
  /** 批量删除回调 */
  onDelete?: (questionIds: string[]) => Promise<void>;
  /** 批量重置进度回调 */
  onResetProgress?: (questionIds: string[]) => Promise<void>;
  /** 单题收藏切换回调（可选，行 hover 快捷操作） */
  onToggleFavorite?: (questionId: string) => Promise<void>;
  /**
   * 题组或筛选结果练习：传入完整范围的稳定 ID，点行时从该题开始。
   * 未提供时回退为跳转到组内第一题（顺序练习会自然连续经过同组成员）。
   */
  onStartGroupPractice?: (questionIds: string[], startQuestionId?: string) => void;
  /** 题组/材料结构变更后的宿主刷新回调（可选；组件同时派发 qbank:refresh） */
  onStructureChanged?: () => void | Promise<void>;
  /** 更新题目回调 */
  onUpdateQuestion?: (question: Question) => Promise<void>;
  /** 题目集 ID（用于内联创建新题目） */
  examId?: string;
  /** 创建新题目回调 */
  onCreateQuestion?: (question: Question) => Promise<void>;
  /** 空题目集时打开导入流程 */
  onUploadQuestions?: () => void;
  /** 空状态启动台拖入文件、携带文件进入识别导入 */
  onUploadFiles?: (files: File[]) => void;
  /** 空状态启动台打开 CSV 导入对话框 */
  onCsvImport?: () => void;
  /** 空状态启动台打开 AI 出题面板（只读模式不提供） */
  onAiGenerate?: () => void;
  /** 当前题目集待确认草稿列表（含来源归属，有草稿时绝不孤立显示“暂无题目”） */
  pendingDrafts?: PendingAuthoringDraftView[];
  /** 当前题目集正在后台运行的 AI 出题任务 */
  activeGenerationTask?: QbankGenerationTask | null;
  /** 正在一键确认入库的草稿 job_id */
  confirmingDraftJobId?: string | null;
  /** 打开逐题审阅（AI 草稿进 AI 出题审阅面板，识别导入进上传复核页） */
  onReviewPendingDraft?: (draft: PendingAuthoringDraftView) => void;
  /** 一键确认并将待确认草稿全部导入题库 */
  onConfirmPendingDraft?: (draft: PendingAuthoringDraftView) => void | Promise<void>;
  /** 打开正在运行的 AI 出题任务进度面板 */
  onOpenGenerationProgress?: () => void;
  /** 外部请求打开内联创建编辑器（值变化时触发一次） */
  createRequestKey?: number;
  /** Reports unsaved inline edits to an owning resource view. */
  onDraftDirtyChange?: (dirty: boolean) => void;
  /** Lets an owning resource view confirm a question jump that discards an inline edit. */
  onDraftNavigationRequested?: (index: number) => void;
  className?: string;
}

type PendingInlineEditorAction =
  | { kind: 'edit'; id: string | null }
  | { kind: 'question'; index: number }
  | { kind: 'callback'; run: () => void };

const STATUS_CONFIG: Record<QuestionStatus, { labelKey: string; color: string; dot: string }> = {
  new: { labelKey: 'questionBank.statusShort.new', color: 'text-muted-foreground', dot: 'bg-muted-foreground/35' },
  in_progress: { labelKey: 'questionBank.statusShort.inProgress', color: 'text-muted-foreground', dot: 'bg-primary' },
  mastered: { labelKey: 'questionBank.statusShort.mastered', color: 'text-muted-foreground', dot: 'bg-success' },
  review: { labelKey: 'questionBank.statusShort.review', color: 'text-muted-foreground', dot: 'bg-warning' },
};

const DIFFICULTY_CONFIG: Record<Difficulty, { labelKey: string; dot: string }> = {
  easy: { labelKey: 'questionBank.difficultyShort.easy', dot: 'bg-success/75' },
  medium: { labelKey: 'questionBank.difficultyShort.medium', dot: 'bg-warning/75' },
  hard: { labelKey: 'questionBank.difficultyShort.hard', dot: 'bg-warning' },
  very_hard: { labelKey: 'questionBank.difficultyShort.veryHard', dot: 'bg-destructive/80' },
};

const VIEW_TYPE_STORAGE_KEY = 'qbank.listView.viewType';

const readStoredViewType = (): 'grid' | 'list' => {
  try {
    const stored = window.localStorage.getItem(VIEW_TYPE_STORAGE_KEY);
    return stored === 'grid' ? 'grid' : 'list';
  } catch {
    return 'list';
  }
};

const HighlightText: React.FC<{ text: string; query?: string }> = ({ text, query }) => (
  <QuestionPreviewSnippet text={text} query={query} />
);

/** 列表进入 stagger：延迟随索引递增，封顶避免长列表尾部等待过久 */
const staggerStyle = (index: number): React.CSSProperties => ({
  animationDelay: `${Math.min(index, 16) * 24}ms`,
});

/** 行 hover 浮现的快捷操作（收藏 / 查看答案 / 编辑 / 删除二段式确认），桌面 hover 显示、触屏常显 */
const RowHoverActions: React.FC<{
  question: Question;
  /** true = 网格卡片（更小的按钮尺寸） */
  dense?: boolean;
  onViewAnswer?: () => void;
  onEdit?: () => void;
  onToggleFavorite?: () => void;
  favoriteLoading?: boolean;
  onDeleteAction?: () => void;
  deleteArmed?: boolean;
  deleteLoading?: boolean;
}> = ({ question, dense, onViewAnswer, onEdit, onToggleFavorite, favoriteLoading, onDeleteAction, deleteArmed, deleteLoading }) => {
  const { t } = useTranslation(['practice', 'exam_sheet', 'learningHub', 'common']);
  const iconSize = dense ? 12 : 14;
  const buttonClass = cn(
    dense ? '!w-5 !h-5' : '!w-6 !h-6',
    '!min-h-0 !min-w-0 !p-0 opacity-70 group-hover:opacity-100 focus-visible:opacity-100',
    coarseHitClassFor24,
    'hover:bg-[var(--interactive-hover)] text-muted-foreground hover:text-foreground'
  );
  return (
    <>
      {onToggleFavorite && (
        <DsButton
          variant="ghost" size="icon" iconOnly
          disabled={favoriteLoading}
          onClick={(e) => { e.stopPropagation(); onToggleFavorite(); }}
          className={cn(buttonClass, question.isFavorite && 'opacity-100 text-warning hover:text-warning')}
          title={question.isFavorite ? t('exam_sheet:questionBank.unfavorite') : t('exam_sheet:questionBank.favorite')}
          aria-label={question.isFavorite ? t('exam_sheet:questionBank.unfavorite') : t('exam_sheet:questionBank.favorite')}
        >
          {favoriteLoading
            ? <CircleNotch size={iconSize} className="animate-spin" />
            : <Star size={iconSize} weight={question.isFavorite ? 'fill' : 'regular'} className={question.isFavorite ? 'text-warning' : undefined} />}
        </DsButton>
      )}
      {onViewAnswer && (
        <DsButton
          variant="ghost" size="icon" iconOnly
          onClick={(e) => { e.stopPropagation(); onViewAnswer(); }}
          className={buttonClass}
          title={t('learningHub:exam.library.viewAnswer')}
          aria-label={t('learningHub:exam.library.viewAnswer')}
        >
          <Eye size={iconSize} />
        </DsButton>
      )}
      {onEdit && (
        <DsButton
          variant="ghost" size="icon" iconOnly
          onClick={(e) => { e.stopPropagation(); onEdit(); }}
          className={buttonClass}
          title={t('practice:questionBank.editQuestion')}
          aria-label={t('practice:questionBank.editQuestion')}
        >
          <PencilSimple size={iconSize} />
        </DsButton>
      )}
      {onDeleteAction && (
        deleteArmed ? (
          // 二段式确认：按钮变红，再次点击才执行；3 秒无操作自动复位
          <DsButton
            variant="danger" size="sm"
            disabled={deleteLoading}
            onClick={(e) => { e.stopPropagation(); onDeleteAction(); }}
            className={cn('!h-5 !min-h-0 !px-1.5 !py-0 text-2xs opacity-100', coarseHitClassFor24)}
            aria-label={t('learningHub:exam.library.confirmDeleteShort')}
          >
            {deleteLoading ? <CircleNotch size={10} className="animate-spin" /> : <Trash size={10} />}
            {t('learningHub:exam.library.confirmDeleteShort')}
          </DsButton>
        ) : (
          <DsButton
            variant="ghost" size="icon" iconOnly
            onClick={(e) => { e.stopPropagation(); onDeleteAction(); }}
            className={cn(buttonClass, 'hover:!text-destructive hover:!bg-destructive/10')}
            title={t('learningHub:exam.library.deleteQuestion')}
            aria-label={t('learningHub:exam.library.deleteQuestion')}
          >
            <Trash size={iconSize} />
          </DsButton>
        )
      )}
    </>
  );
};

interface RowActionProps {
  onViewAnswer?: () => void;
  onEdit?: () => void;
  onToggleFavorite?: () => void;
  favoriteLoading?: boolean;
  onDeleteAction?: () => void;
  deleteArmed?: boolean;
  deleteLoading?: boolean;
}

function LatestAnswerBadge({ question }: { question: Question }) {
  const { t } = useTranslation('practice');
  if (!question.attemptCount) return null;
  const status = question.lastPracticeStatus ?? (
    question.isCorrect == null ? 'pending' : question.isCorrect ? 'correct' : 'incorrect'
  );
  const label = t(`batch.result.${status}`);
  return (
    <span
      title={label}
      aria-label={label}
      className={cn(
        'inline-flex shrink-0 items-center justify-center rounded-full text-xs',
        status === 'correct' ? 'size-4 bg-success/15 text-success'
          : status === 'incorrect' ? 'size-4 bg-destructive/15 text-destructive'
          : 'bg-warning/10 px-1.5 py-0.5 text-warning',
      )}
    >
      {status === 'correct' ? <Check size={10} /> : status === 'incorrect' ? <X size={10} /> : label}
    </span>
  );
}

const QuestionGridCard: React.FC<{
  question: Question;
  index: number;
  /** 在筛选结果中的位置（用于 stagger 入场） */
  listIndex: number;
  /** 搜索命中高亮词 */
  highlight?: string;
  onClick: () => void;
  isEditMode?: boolean;
  isSelected?: boolean;
  onSelect?: (selected: boolean, shiftKey: boolean) => void;
} & RowActionProps> = ({ question, index, listIndex, highlight, onClick, onEdit, isEditMode, isSelected, onSelect, ...actionProps }) => {
  const { t } = useTranslation(['practice', 'learningHub']);
  const status = question.status || 'new';
  const typeMeta = getQuestionTypeMeta(question.questionType);
  
  return (
    <div
      role="button"
      tabIndex={0}
      data-agent-entity={`exam:${question.id}`}
      onClick={(e) => { if (isEditMode) { onSelect?.(!isSelected, e.shiftKey); } else { onClick(); } }}
      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); if (isEditMode) { onSelect?.(!isSelected, e.shiftKey); } else { onClick(); } } }}
      style={staggerStyle(listIndex)}
      className={cn(
        'ui-rise-in ui-press group relative flex flex-col p-4 rounded-xl text-left cursor-pointer',
        // 长列表渲染优化：视口外卡片跳过渲染（记忆上次尺寸避免滚动条跳动）
        '[content-visibility:auto] [contain-intrinsic-size:auto_150px]',
        'transition-[background-color,border-color,box-shadow,transform] duration-150 motion-reduce:transition-none motion-reduce:animate-none',
        'border border-border/40 bg-card/30 hover:border-border/75 hover:bg-foreground/[0.03] hover:shadow-soft',
        isSelected && 'ring-1 ring-primary/50 border-primary/40 bg-primary/[0.04]'
      )}
    >
      <div className="flex items-center justify-between mb-2">
        {isEditMode ? (
          <div className={cn(
            'w-4 h-4 rounded border flex items-center justify-center transition-colors',
            isSelected ? 'bg-primary border-primary text-primary-foreground' : 'border-muted-foreground/40'
          )}>
            {isSelected && <Check size={12} />}
          </div>
        ) : (
          <span className="font-mono text-xs font-medium tabular-nums text-muted-foreground">
            {question.questionLabel || `${index + 1}`}
          </span>
        )}
        <div className="flex items-center gap-1.5">
          {question.isFavorite && !actionProps.onToggleFavorite && (
            <Star size={13} className="fill-warning text-warning" />
          )}
          <LatestAnswerBadge question={question} />
          {/* hover 浮现快捷操作：收藏 / 编辑 / 删除（非编辑模式） */}
          {!isEditMode && (
            <RowHoverActions question={question} dense onEdit={onEdit} {...actionProps} />
          )}
        </div>
      </div>
      
      {question.images && question.images.length > 0 && (
        <div className="flex items-center gap-1 mb-1.5 font-mono text-xs tabular-nums text-muted-foreground">
          <ImageIcon size={12} />
          <span>{question.images.length}</span>
        </div>
      )}
      <p className="text-sm text-foreground/85 line-clamp-2 flex-1 mb-3 leading-relaxed">
        <HighlightText
          text={question.content || question.ocrText || t('practice:questionBank.noContent')}
          query={highlight}
        />
      </p>
      
      <div className="flex flex-wrap items-center gap-1.5 text-2xs text-muted-foreground">
        <span>{t(`practice:${STATUS_CONFIG[status].labelKey}`)}</span>
        {question.questionType && question.questionType !== 'other' && (
          <span className="rounded-md bg-foreground/[0.04] px-1.5 py-0.5 text-2xs text-muted-foreground">
            {t(typeMeta.labelKey)}
          </span>
        )}
        {question.difficulty && (
          <span className="rounded-md bg-foreground/[0.04] px-1.5 py-0.5 text-2xs text-muted-foreground">
            {t(`practice:${DIFFICULTY_CONFIG[question.difficulty].labelKey}`)}
          </span>
        )}
      </div>
      
      <CaretRight size={14} className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground/0 group-hover:text-muted-foreground/50 transition-colors" />
    </div>
  );
};

const QuestionListRow: React.FC<{
  question: Question;
  index: number;
  /** 在筛选结果中的位置（用于 stagger 入场） */
  listIndex: number;
  /** 搜索命中高亮词 */
  highlight?: string;
  onClick: () => void;
  isEditMode?: boolean;
  isSelected?: boolean;
  onSelect?: (selected: boolean, shiftKey: boolean) => void;
} & RowActionProps> = ({ question, index, listIndex, highlight, onClick, onEdit, isEditMode, isSelected, onSelect, ...actionProps }) => {
  const { t } = useTranslation(['practice', 'learningHub']);
  const typeMeta = getQuestionTypeMeta(question.questionType);
  
  return (
    <div
      role="button"
      tabIndex={0}
      data-agent-entity={`exam:${question.id}`}
      onClick={(e) => { if (isEditMode) { onSelect?.(!isSelected, e.shiftKey); } else { onClick(); } }}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          if (isEditMode) { onSelect?.(!isSelected, e.shiftKey); } else { onClick(); }
        }
      }}
      style={staggerStyle(listIndex)}
      className={cn(
        'ui-rise-in group flex w-full min-w-0 cursor-pointer items-center justify-start gap-2 @[460px]/qbank-list:gap-3.5 rounded-lg px-2.5 @[460px]/qbank-list:px-3 py-2.5 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none motion-reduce:animate-none',
        // 长列表渲染优化：视口外行跳过渲染（记忆上次尺寸避免滚动条跳动）
        '[content-visibility:auto] [contain-intrinsic-size:auto_44px]',
        !isSelected && 'hover:bg-foreground/[0.035]',
        isSelected && 'bg-primary/[0.06]'
      )}
    >
      {isEditMode ? (
        <div className={cn(
          'w-4 h-4 rounded border flex items-center justify-center transition-colors flex-shrink-0',
          isSelected ? 'bg-primary border-primary text-primary-foreground' : 'border-muted-foreground/40'
        )}>
          {isSelected && <Check size={12} />}
        </div>
      ) : (
        <span className="font-mono text-xs font-medium tabular-nums text-muted-foreground w-7 @[460px]/qbank-list:w-8 flex-shrink-0 text-left">
          {question.questionLabel || `${index + 1}`}
        </span>
      )}
      
      {question.images && question.images.length > 0 && (
        <ImageIcon size={14} className="flex-shrink-0 text-muted-foreground" />
      )}
      <span className="min-w-0 flex-1 text-sm truncate text-foreground/85 text-left">
        <HighlightText
          text={question.content || question.ocrText || t('practice:questionBank.noContent')}
          query={highlight}
        />
      </span>
      
      <div className="flex items-center gap-1 @[460px]/qbank-list:gap-1.5 flex-shrink-0">
        {question.questionType && question.questionType !== 'other' && (
          <span className="hidden @[560px]/qbank-list:inline-block rounded-md bg-foreground/[0.04] px-1.5 py-0.5 text-2xs text-muted-foreground">
            {t(typeMeta.labelKey)}
          </span>
        )}
        {question.difficulty && (
          <span className="hidden @[440px]/qbank-list:inline-block rounded-md bg-foreground/[0.04] px-1.5 py-0.5 text-2xs text-muted-foreground">
            {t(`practice:${DIFFICULTY_CONFIG[question.difficulty].labelKey}`)}
          </span>
        )}
        {question.isFavorite && (
          <Star
            size={13}
            weight="fill"
            className={cn('fill-warning text-warning', actionProps.onToggleFavorite && '@[500px]/qbank-list:hidden')}
          />
        )}
        <LatestAnswerBadge question={question} />
        {/* hover 浮现快捷操作：收藏 / 编辑 / 删除（窄容器隐藏行内 4 按钮，避免挤占题干可读宽度） */}
        {!isEditMode && (
          <div className="hidden @[500px]/qbank-list:contents">
            <RowHoverActions question={question} onEdit={onEdit} {...actionProps} />
          </div>
        )}
      </div>
      
      <CaretRight size={14} className="text-muted-foreground/0 group-hover:text-muted-foreground/50 transition-colors flex-shrink-0" />
    </div>
  );
};

/** 空状态启动台的动作卡 */
const LauncherCard: React.FC<{
  icon: React.ReactNode;
  title: string;
  desc: string;
  onClick: () => void;
}> = ({ icon, title, desc, onClick }) => (
  <DsButton
    variant="ghost"
    onClick={onClick}
    className={cn(
      'group !h-auto w-full min-w-0 !flex-col !items-start !justify-start gap-2.5 !rounded-xl !p-4 !whitespace-normal overflow-hidden border border-border/60 bg-card/40 text-left',
      'transition-[background-color,border-color,color,box-shadow] duration-200',
      'hover:border-primary/40 hover:bg-primary/5 hover:shadow-[var(--shadow-card)]'
    )}
  >
    <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground transition-colors group-hover:bg-primary/10 group-hover:text-primary">
      {icon}
    </div>
    <div className="w-full min-w-0 text-sm font-medium leading-snug whitespace-normal break-words">{title}</div>
    <div className="w-full min-w-0 text-xs leading-relaxed text-muted-foreground whitespace-normal break-words">{desc}</div>
  </DsButton>
);

export const QuestionBankListView: React.FC<QuestionBankListViewProps> = ({
  questions,
  stats,
  onQuestionClick,
  onViewAnswer,
  onFilterChange,
  isLoading = false,
  onDelete,
  onResetProgress,
  onToggleFavorite,
  onStartGroupPractice,
  onStructureChanged,
  onUpdateQuestion,
  examId,
  onCreateQuestion,
  onUploadQuestions,
  onUploadFiles,
  onCsvImport,
  onAiGenerate,
  pendingDrafts = [],
  activeGenerationTask = null,
  confirmingDraftJobId = null,
  onReviewPendingDraft,
  onConfirmPendingDraft,
  onOpenGenerationProgress,
  createRequestKey,
  onDraftDirtyChange,
  onDraftNavigationRequested,
  className,
}) => {
  const { t } = useTranslation(['practice', 'common', 'exam_sheet', 'learningHub']);
  // 会话级视图记忆（按 examId 隔离）：切到详情/练习/编辑后返回时恢复筛选、搜索、页码与滚动位置
  const initialPersistedRef = useRef<QuestionBankListViewStateSnapshot | null>(null);
  if (initialPersistedRef.current === null) {
    initialPersistedRef.current = readPersistedQBankListViewState(examId);
  }
  const initialPersisted = initialPersistedRef.current;

  // 视图偏好持久化：记住用户上次选择的卡片/列表视图
  const [viewType, setViewType] = useState<'grid' | 'list'>(readStoredViewType);
  const [searchQuery, setSearchQuery] = useState(() => initialPersisted.searchQuery);
  // 防抖后的搜索词：驱动本地过滤 / 后端请求 / 命中高亮
  const [debouncedSearch, setDebouncedSearch] = useState(() => initialPersisted.debouncedSearch);
  const debouncedSearchRef = useRef(debouncedSearch);
  debouncedSearchRef.current = debouncedSearch;
  const searchTimerRef = useRef<number | null>(null);
  const [statusFilter, setStatusFilter] = useState<QuestionStatus | 'all'>(() => initialPersisted.statusFilter);
  const [difficultyFilter, setDifficultyFilter] = useState<Difficulty | 'all'>(() => initialPersisted.difficultyFilter);
  const [typeFilter, setTypeFilter] = useState<QuestionType | 'all'>(() => initialPersisted.typeFilter);
  const [tagFilter, setTagFilter] = useState<string | 'all'>(() => initialPersisted.tagFilter);
  const [showFavoriteOnly, setShowFavoriteOnly] = useState(() => initialPersisted.showFavoriteOnly);
  const [page, setPage] = useState(() => initialPersisted.page);
  const [pageSize, setPageSize] = useState(() => initialPersisted.pageSize);
  const [pageJumpInput, setPageJumpInput] = useState(() => String(initialPersisted.page));
  const scrollViewportRef = useRef<HTMLDivElement | null>(null);
  const savedScrollTopRef = useRef<number>(initialPersisted.scrollTop);
  const scrollRestoredRef = useRef(false);
  const prevExamIdRef = useRef<string | undefined>(examId);

  // 编辑模式状态（批量操作）
  const [isEditMode, setIsEditMode] = useState(false);
  const [structureManagerOpen, setStructureManagerOpen] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [isOperating, setIsOperating] = useState(false);
  // shift 范围选择锚点（筛选结果内的索引）
  const lastSelectedIndexRef = useRef<number | null>(null);
  
  // 内联二次确认状态（吸底操作条内切换为确认态，不用模态框）
  const [confirmingBatch, setConfirmingBatch] = useState<'delete' | 'reset' | null>(null);

  // 行级快捷操作状态：待确认删除的行（二段式）+ 行内异步操作 loading
  const [armedDeleteId, setArmedDeleteId] = useState<string | null>(null);
  const [rowActionLoading, setRowActionLoading] = useState<string | null>(null);
  const armedDeleteTimerRef = useRef<number | null>(null);
  
  // 内联编辑状态（同时只有一个题目展开编辑）
  const [expandedEditId, setExpandedEditId] = useState<string | null>(null);
  const [inlineEditorDirty, setInlineEditorDirty] = useState(false);
  const [pendingEditorAction, setPendingEditorAction] = useState<PendingInlineEditorAction | null>(null);

  // 组件卸载时清理搜索防抖计时器
  useEffect(() => () => {
    if (searchTimerRef.current != null) {
      window.clearTimeout(searchTimerRef.current);
    }
    if (armedDeleteTimerRef.current != null) {
      window.clearTimeout(armedDeleteTimerRef.current);
    }
  }, []);
  
  // 支持批量操作
  const hasBatchOperations = !!(onDelete || onResetProgress);
  
  // 是否使用后端筛选模式
  const useBackendFilter = !!onFilterChange;
  
  // 预计算 question ID → 原始索引映射，避免渲染时 O(n²) findIndex
  const questionIndexMap = useMemo(() => {
    const map = new Map<string, number>();
    questions.forEach((q, i) => map.set(q.id, i));
    return map;
  }, [questions]);

  // issue 491：题组稳定成员（全量数据，不随当前筛选丢失组内其他子题）
  const groupMembersById = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const question of questions) {
      if (!question.groupId) continue;
      const members = map.get(question.groupId);
      if (members) members.push(question.id);
      else map.set(question.groupId, [question.id]);
    }
    return map;
  }, [questions]);

  const requestInlineEditorDiscard = useCallback((action: PendingInlineEditorAction): boolean => {
    if (expandedEditId && inlineEditorDirty) {
      setPendingEditorAction(action);
      return false;
    }
    return true;
  }, [expandedEditId, inlineEditorDirty]);

  // 本地过滤（仅在不使用后端筛选时）；搜索使用防抖后的关键词（同步匹配题干、题号与标签）
  const filteredQuestions = useMemo(() => {
    if (useBackendFilter) {
      return questions; // 后端筛选模式下，questions 已经是筛选后的结果
    }
    const normalizedSearch = debouncedSearch.trim().toLowerCase();
    return questions.filter(q => {
      // 搜索过滤
      if (normalizedSearch) {
        const content = (q.content || q.ocrText || '').toLowerCase();
        const label = (q.questionLabel || '').toLowerCase();
        const matchesTag = (q.tags ?? []).some((tag) => tag.toLowerCase().includes(normalizedSearch));
        if (!content.includes(normalizedSearch) && !label.includes(normalizedSearch) && !matchesTag) {
          return false;
        }
      }
      // 状态过滤
      if (statusFilter !== 'all' && q.status !== statusFilter) {
        return false;
      }
      // 难度过滤
      if (difficultyFilter !== 'all' && q.difficulty !== difficultyFilter) {
        return false;
      }
      // 题型过滤
      if (typeFilter !== 'all' && q.questionType !== typeFilter) {
        return false;
      }
      // 标签过滤
      if (tagFilter !== 'all' && !(q.tags ?? []).includes(tagFilter)) {
        return false;
      }
      // 收藏过滤
      if (showFavoriteOnly && !q.isFavorite) {
        return false;
      }
      return true;
    });
  }, [questions, debouncedSearch, statusFilter, difficultyFilter, typeFilter, tagFilter, showFavoriteOnly, useBackendFilter]);

  const effectivePageSize = pageSize > 0 ? pageSize : QBANK_LIST_DEFAULT_PAGE_SIZE;
  const pageCount = Math.max(1, Math.ceil(filteredQuestions.length / effectivePageSize));
  const safePage = filteredQuestions.length > 0 ? Math.min(page, pageCount) : page;

  const paginatedQuestions = useMemo(() => {
    if (useBackendFilter) return filteredQuestions;
    const start = (safePage - 1) * effectivePageSize;
    return filteredQuestions.slice(start, start + effectivePageSize);
  }, [useBackendFilter, filteredQuestions, safePage, effectivePageSize]);

  // 仅当结果集缩小且当前页越界时钳制页码；临时空数据刷新时不回弹第 1 页
  useEffect(() => {
    if (useBackendFilter || filteredQuestions.length === 0) return;
    if (page > pageCount) {
      setPage(pageCount);
    }
  }, [useBackendFilter, filteredQuestions.length, page, pageCount]);

  useEffect(() => {
    setPageJumpInput(String(safePage));
  }, [safePage]);

  // examId 切换（同一实例挂载切题库）时同步切换记忆态
  useEffect(() => {
    if (prevExamIdRef.current === examId) return;
    prevExamIdRef.current = examId;
    const restored = readPersistedQBankListViewState(examId);
    setSearchQuery(restored.searchQuery);
    setDebouncedSearch(restored.debouncedSearch);
    setStatusFilter(restored.statusFilter);
    setDifficultyFilter(restored.difficultyFilter);
    setTypeFilter(restored.typeFilter);
    setTagFilter(restored.tagFilter);
    setShowFavoriteOnly(restored.showFavoriteOnly);
    setPage(restored.page);
    setPageSize(restored.pageSize);
    setPageJumpInput(String(restored.page));
    savedScrollTopRef.current = restored.scrollTop;
    scrollRestoredRef.current = false;
  }, [examId]);

  const latestViewStateRef = useRef<QuestionBankListViewStateSnapshot>({
    searchQuery,
    debouncedSearch,
    statusFilter,
    difficultyFilter,
    typeFilter,
    tagFilter,
    showFavoriteOnly,
    page: safePage,
    pageSize: effectivePageSize,
    scrollTop: savedScrollTopRef.current,
  });
  latestViewStateRef.current = {
    searchQuery,
    debouncedSearch,
    statusFilter,
    difficultyFilter,
    typeFilter,
    tagFilter,
    showFavoriteOnly,
    page: safePage,
    pageSize: effectivePageSize,
    scrollTop: savedScrollTopRef.current,
  };

  // 持久化当前题目集的搜索 / 筛选 / 分页 / 滚动位置
  useEffect(() => {
    writePersistedQBankListViewState(examId, {
      ...latestViewStateRef.current,
      scrollTop: savedScrollTopRef.current,
    });
  }, [
    examId,
    searchQuery,
    debouncedSearch,
    statusFilter,
    difficultyFilter,
    typeFilter,
    tagFilter,
    showFavoriteOnly,
    safePage,
    effectivePageSize,
  ]);

  // 被动监听列表滚动位置，返回列表时自动恢复（未恢复前卸载不以 0 覆盖已存位置）
  const hasQuestions = questions.length > 0;
  useEffect(() => {
    const viewport = scrollViewportRef.current;
    if (!viewport || !examId) return;
    const onScroll = () => {
      savedScrollTopRef.current = viewport.scrollTop;
      writePersistedQBankListViewState(examId, {
        ...latestViewStateRef.current,
        scrollTop: viewport.scrollTop,
      });
    };
    viewport.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      viewport.removeEventListener('scroll', onScroll);
      if (scrollRestoredRef.current || viewport.scrollTop > 0) {
        savedScrollTopRef.current = viewport.scrollTop;
        writePersistedQBankListViewState(examId, {
          ...latestViewStateRef.current,
          scrollTop: viewport.scrollTop,
        });
      }
    };
  }, [examId, hasQuestions]);

  // 首次加载到题目后恢复上次停留的滚动位置
  useEffect(() => {
    if (scrollRestoredRef.current || questions.length === 0) return;
    const viewport = scrollViewportRef.current;
    if (!viewport) return;
    scrollRestoredRef.current = true;
    const targetScrollTop = savedScrollTopRef.current;
    if (targetScrollTop > 0) {
      viewport.scrollTop = targetScrollTop;
      if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
        window.requestAnimationFrame(() => {
          if (scrollViewportRef.current && savedScrollTopRef.current === targetScrollTop) {
            scrollViewportRef.current.scrollTop = targetScrollTop;
          }
        });
      }
    }
  }, [questions.length, paginatedQuestions.length]);

  const resetListScroll = useCallback(() => {
    savedScrollTopRef.current = 0;
    scrollRestoredRef.current = true;
    if (scrollViewportRef.current) {
      scrollViewportRef.current.scrollTop = 0;
    }
  }, []);

  // 展示分组：连续同组题只在第一题前渲染一次材料
  const displayGroups = useMemo(() => buildDisplayGroups(paginatedQuestions), [paginatedQuestions]);
  const displayGroupByStartIndex = useMemo(() => {
    const map = new Map<number, QuestionDisplayGroup>();
    for (const group of displayGroups) map.set(group.startIndex, group);
    return map;
  }, [displayGroups]);

  // ★ 修复：筛选结果变化后旧的 shift 范围选择锚点已失效（索引意义改变），
  // 保留会导致下一次 shift+点击按错误的区间批量选中
  useEffect(() => {
    lastSelectedIndexRef.current = null;
  }, [paginatedQuestions]);

  // 数据/筛选变化后行级待确认删除态复位，避免确认按钮落到错误的行
  useEffect(() => {
    setArmedDeleteId(null);
  }, [paginatedQuestions]);

  // 当前数据集中出现过的题型（数据驱动：仅展示实际存在的题型 chip；
  // 已激活的题型筛选即使计数归零也保留，避免筛选项凭空消失无法取消）
  const presentTypes = useMemo(() => {
    const present = new Set<string>();
    questions.forEach(q => { if (q.questionType) present.add(q.questionType); });
    if (typeFilter !== 'all') present.add(typeFilter);
    return QUESTION_TYPE_ORDER.filter(type => present.has(type)) as ExtendedQuestionType[];
  }, [questions, typeFilter]);

  const presentTags = useMemo(() => {
    const tags = new Set<string>();
    questions.forEach((q) => {
      q.tags?.forEach((tag) => {
        const trimmed = tag.trim();
        if (trimmed) tags.add(trimmed);
      });
    });
    if (tagFilter !== 'all') tags.add(tagFilter);
    return Array.from(tags).sort((a, b) => a.localeCompare(b));
  }, [questions, tagFilter]);

  const tagFilterOptions = useMemo<AppSelectOption[]>(
    () => [
      { value: 'all', label: t('practice:questionBank.allTags', { defaultValue: '全部标签' }) },
      ...presentTags.map((tag) => ({ value: tag, label: tag })),
    ],
    [presentTags, t],
  );

  const pageSizeOptions = useMemo<AppSelectOption[]>(
    () =>
      QBANK_LIST_PAGE_SIZE_OPTIONS.map((size) => ({
        value: String(size),
        label: t('practice:questionBank.pagination.pageSizeOption', {
          count: size,
          defaultValue: `${size} 题`,
        }),
      })),
    [t],
  );

  // 筛选变更时通知父组件（后端筛选模式）
  // ★ P1 修复：拆分为按维度的独立入口。原先搜索框/收藏按钮复用同一 handleFilterChange
  // 并把当前 statusFilter/difficultyFilter 原样传入，toggle-to-clear 判定恒成立，
  // 导致在搜索框输入任意字符就把已激活的状态/难度筛选悄悄重置为 all。
  const emitFilterChange = useCallback((
    search: string,
    status: QuestionStatus | 'all',
    difficulty: Difficulty | 'all',
    favorite: boolean,
    type: QuestionType | 'all' = 'all',
  ) => {
    if (onFilterChange) {
      onFilterChange({
        search: search || undefined,
        status,
        difficulty: difficulty === 'all' ? undefined : difficulty,
        isFavorite: favorite ? true : undefined,
        questionType: type === 'all' ? undefined : type,
      });
    }
  }, [onFilterChange]);

  // 后端筛选模式恢复已记忆筛选：仅当存在激活筛选时在挂载后同步一次
  const syncedRestoredBackendRef = useRef(false);
  useEffect(() => {
    if (!useBackendFilter || syncedRestoredBackendRef.current) return;
    syncedRestoredBackendRef.current = true;
    if (
      initialPersisted.debouncedSearch ||
      initialPersisted.statusFilter !== 'all' ||
      initialPersisted.difficultyFilter !== 'all' ||
      initialPersisted.typeFilter !== 'all' ||
      initialPersisted.showFavoriteOnly
    ) {
      emitFilterChange(
        initialPersisted.debouncedSearch,
        initialPersisted.statusFilter,
        initialPersisted.difficultyFilter,
        initialPersisted.showFavoriteOnly,
        initialPersisted.typeFilter,
      );
    }
  }, [useBackendFilter, emitFilterChange, initialPersisted]);

  // 搜索防抖：输入即时回显，250ms 静默后才触发过滤/后端请求，避免逐字请求竞态
  const applySearchChange = useCallback((newSearch: string) => {
    setSearchQuery(newSearch);
    if (searchTimerRef.current != null) {
      window.clearTimeout(searchTimerRef.current);
    }
    searchTimerRef.current = window.setTimeout(() => {
      searchTimerRef.current = null;
      const changed = newSearch !== debouncedSearchRef.current;
      debouncedSearchRef.current = newSearch;
      setDebouncedSearch(newSearch);
      if (changed) {
        setPage(1);
        resetListScroll();
      }
      emitFilterChange(newSearch, statusFilter, difficultyFilter, showFavoriteOnly, typeFilter);
    }, 250);
  }, [emitFilterChange, resetListScroll, statusFilter, difficultyFilter, showFavoriteOnly, typeFilter]);

  const handleSearchChange = useCallback((newSearch: string) => {
    const apply = () => applySearchChange(newSearch);
    if (!requestInlineEditorDiscard({ kind: 'callback', run: apply })) return;
    apply();
  }, [applySearchChange, requestInlineEditorDiscard]);

  // 清空按钮：立即生效，不等防抖
  const handleSearchClear = useCallback(() => {
    if (searchTimerRef.current != null) {
      window.clearTimeout(searchTimerRef.current);
      searchTimerRef.current = null;
    }
    setSearchQuery('');
    setDebouncedSearch('');
    setPage(1);
    resetListScroll();
    emitFilterChange('', statusFilter, difficultyFilter, showFavoriteOnly, typeFilter);
  }, [emitFilterChange, resetListScroll, statusFilter, difficultyFilter, showFavoriteOnly, typeFilter]);

  // toggle-to-clear 只作用于用户点击的状态维度
  const applyStatusToggle = useCallback((newStatus: QuestionStatus | 'all') => {
    const finalStatus = (newStatus !== 'all' && newStatus === statusFilter) ? 'all' : newStatus;
    setStatusFilter(finalStatus);
    setPage(1);
    resetListScroll();
    emitFilterChange(searchQuery, finalStatus, difficultyFilter, showFavoriteOnly, typeFilter);
  }, [emitFilterChange, resetListScroll, searchQuery, statusFilter, difficultyFilter, showFavoriteOnly, typeFilter]);

  const handleStatusToggle = useCallback((newStatus: QuestionStatus | 'all') => {
    const apply = () => applyStatusToggle(newStatus);
    if (!requestInlineEditorDiscard({ kind: 'callback', run: apply })) return;
    apply();
  }, [applyStatusToggle, requestInlineEditorDiscard]);

  // toggle-to-clear 只作用于用户点击的难度维度
  const applyDifficultyToggle = useCallback((newDifficulty: Difficulty | 'all') => {
    const finalDifficulty = (newDifficulty !== 'all' && newDifficulty === difficultyFilter) ? 'all' : newDifficulty;
    setDifficultyFilter(finalDifficulty);
    setPage(1);
    resetListScroll();
    emitFilterChange(searchQuery, statusFilter, finalDifficulty, showFavoriteOnly, typeFilter);
  }, [emitFilterChange, resetListScroll, searchQuery, statusFilter, difficultyFilter, showFavoriteOnly, typeFilter]);

  const handleDifficultyToggle = useCallback((newDifficulty: Difficulty | 'all') => {
    const apply = () => applyDifficultyToggle(newDifficulty);
    if (!requestInlineEditorDiscard({ kind: 'callback', run: apply })) return;
    apply();
  }, [applyDifficultyToggle, requestInlineEditorDiscard]);

  const applyFavoriteToggle = useCallback(() => {
    const nextFavorite = !showFavoriteOnly;
    setShowFavoriteOnly(nextFavorite);
    setPage(1);
    resetListScroll();
    emitFilterChange(searchQuery, statusFilter, difficultyFilter, nextFavorite, typeFilter);
  }, [emitFilterChange, resetListScroll, searchQuery, statusFilter, difficultyFilter, showFavoriteOnly, typeFilter]);

  const handleFavoriteToggle = useCallback(() => {
    if (!requestInlineEditorDiscard({ kind: 'callback', run: applyFavoriteToggle })) return;
    applyFavoriteToggle();
  }, [applyFavoriteToggle, requestInlineEditorDiscard]);

  // toggle-to-clear 只作用于用户点击的题型维度
  const applyTypeToggle = useCallback((newType: QuestionType | 'all') => {
    const finalType = (newType !== 'all' && newType === typeFilter) ? 'all' : newType;
    setTypeFilter(finalType);
    setPage(1);
    resetListScroll();
    emitFilterChange(searchQuery, statusFilter, difficultyFilter, showFavoriteOnly, finalType);
  }, [emitFilterChange, resetListScroll, searchQuery, statusFilter, difficultyFilter, showFavoriteOnly, typeFilter]);

  const handleTypeToggle = useCallback((newType: QuestionType | 'all') => {
    const apply = () => applyTypeToggle(newType);
    if (!requestInlineEditorDiscard({ kind: 'callback', run: apply })) return;
    apply();
  }, [applyTypeToggle, requestInlineEditorDiscard]);

  const applyTagChange = useCallback((nextTag: string | 'all') => {
    const finalTag = nextTag === tagFilter && nextTag !== 'all' ? 'all' : nextTag;
    setTagFilter(finalTag);
    setPage(1);
    resetListScroll();
  }, [resetListScroll, tagFilter]);

  const handleTagChange = useCallback((nextTag: string | 'all') => {
    const apply = () => applyTagChange(nextTag);
    if (!requestInlineEditorDiscard({ kind: 'callback', run: apply })) return;
    apply();
  }, [applyTagChange, requestInlineEditorDiscard]);

  const applyPageChange = useCallback((nextPage: number) => {
    if (!Number.isFinite(nextPage)) return;
    const bounded = Math.min(pageCount, Math.max(1, Math.trunc(nextPage)));
    if (bounded === safePage) return;
    setPage(bounded);
    setPageJumpInput(String(bounded));
    resetListScroll();
  }, [pageCount, resetListScroll, safePage]);

  const handlePageChange = useCallback((nextPage: number) => {
    const apply = () => applyPageChange(nextPage);
    if (!requestInlineEditorDiscard({ kind: 'callback', run: apply })) return;
    apply();
  }, [applyPageChange, requestInlineEditorDiscard]);

  const applyPageSizeChange = useCallback((nextSize: number) => {
    if (!QBANK_LIST_PAGE_SIZE_OPTIONS.includes(nextSize as QBankListPageSize)) return;
    if (nextSize === effectivePageSize) return;
    setPageSize(nextSize);
    setPage(1);
    setPageJumpInput('1');
    resetListScroll();
  }, [effectivePageSize, resetListScroll]);

  const handlePageSizeChange = useCallback((nextSize: number) => {
    const apply = () => applyPageSizeChange(nextSize);
    if (!requestInlineEditorDiscard({ kind: 'callback', run: apply })) return;
    apply();
  }, [applyPageSizeChange, requestInlineEditorDiscard]);

  const handlePageJumpSubmit = useCallback(() => {
    const trimmed = pageJumpInput.trim();
    if (!trimmed) {
      setPageJumpInput(String(safePage));
      return;
    }
    const parsed = Number.parseInt(trimmed, 10);
    if (!Number.isFinite(parsed)) {
      setPageJumpInput(String(safePage));
      return;
    }
    const bounded = Math.min(pageCount, Math.max(1, parsed));
    setPageJumpInput(String(bounded));
    if (bounded !== safePage) {
      handlePageChange(bounded);
    }
  }, [handlePageChange, pageCount, pageJumpInput, safePage]);

  const hasActiveFilters = Boolean(
    searchQuery || statusFilter !== 'all' || difficultyFilter !== 'all' || typeFilter !== 'all' || tagFilter !== 'all' || showFavoriteOnly,
  );

  const applyClearFilters = useCallback(() => {
    if (searchTimerRef.current != null) {
      window.clearTimeout(searchTimerRef.current);
      searchTimerRef.current = null;
    }
    setSearchQuery('');
    setDebouncedSearch('');
    setStatusFilter('all');
    setDifficultyFilter('all');
    setTypeFilter('all');
    setTagFilter('all');
    setShowFavoriteOnly(false);
    setPage(1);
    setPageJumpInput('1');
    resetListScroll();
    emitFilterChange('', 'all', 'all', false, 'all');
  }, [emitFilterChange, resetListScroll]);

  const clearFilters = useCallback(() => {
    if (!requestInlineEditorDiscard({ kind: 'callback', run: applyClearFilters })) return;
    applyClearFilters();
  }, [applyClearFilters, requestInlineEditorDiscard]);

  const handleViewTypeChange = useCallback((nextViewType: 'grid' | 'list') => {
    if (nextViewType === viewType) return;
    const apply = () => {
      setViewType(nextViewType);
      try {
        window.localStorage.setItem(VIEW_TYPE_STORAGE_KEY, nextViewType);
      } catch {
        // localStorage 不可用时静默降级为会话内偏好
      }
    };
    if (!requestInlineEditorDiscard({ kind: 'callback', run: apply })) return;
    apply();
  }, [requestInlineEditorDiscard, viewType]);
  
  const practiceFiltered = !!onStartGroupPractice && filteredQuestions.length < questions.length;
  const handleQuestionClick = useCallback((index: number) => {
    // ★ 边界修复：筛选结果为空（或索引越界）时「开始做题」不再抛 TypeError
    const target = paginatedQuestions[index];
    if (!target) return;
    if (practiceFiltered && onStartGroupPractice) {
      // Include matches on other pages, keeping the selected row as the entry point.
      // The owning resource view guards unsaved edits on entry to group practice.
      const start = () => onStartGroupPractice(filteredQuestions.map(q => q.id), target.id);
      if (onDraftNavigationRequested || requestInlineEditorDiscard({ kind: 'callback', run: start })) start();
      return;
    }
    // 找到原始索引（使用预计算 Map，O(1) 查找）
    const originalIndex = questionIndexMap.get(target.id) ?? index;
    if (expandedEditId && inlineEditorDirty) {
      if (onDraftNavigationRequested) {
        onDraftNavigationRequested(originalIndex);
        return;
      }
      setPendingEditorAction({ kind: 'question', index: originalIndex });
      return;
    }
    onQuestionClick?.(originalIndex);
  }, [expandedEditId, inlineEditorDirty, onDraftNavigationRequested, onQuestionClick, paginatedQuestions,
    questionIndexMap, practiceFiltered, onStartGroupPractice, filteredQuestions, requestInlineEditorDiscard]);

  useEffect(() => {
    onDraftDirtyChange?.(inlineEditorDirty);
  }, [inlineEditorDirty, onDraftDirtyChange]);

  useEffect(() => () => onDraftDirtyChange?.(false), [onDraftDirtyChange]);
  
  // ★ 修复：题目列表变化（外部删除/筛选后刷新）时清理失效的选中 id，
  // 避免吸底操作条显示过期的选中数量、批量操作携带不存在的 id
  useEffect(() => {
    setSelectedIds(prev => {
      if (prev.size === 0) return prev;
      const validIds = new Set(questions.map(q => q.id));
      let changed = false;
      const next = new Set<string>();
      prev.forEach(id => {
        if (validIds.has(id)) {
          next.add(id);
        } else {
          changed = true;
        }
      });
      return changed ? next : prev;
    });
  }, [questions]);

  // 选中集合变化后，待确认的批量操作自动失效（防止确认条针对旧选择执行）
  useEffect(() => {
    if (selectedIds.size === 0) setConfirmingBatch(null);
  }, [selectedIds]);

  // 切换选中状态；shift+点击时以上次点击为锚点做范围选择
  const toggleSelect = useCallback((id: string, selected: boolean, shiftKey: boolean, listIndex: number) => {
    setSelectedIds(prev => {
      const next = new Set(prev);
      const anchor = lastSelectedIndexRef.current;
      if (shiftKey && anchor != null && anchor !== listIndex) {
        const [from, to] = anchor < listIndex ? [anchor, listIndex] : [listIndex, anchor];
        for (let i = from; i <= to; i++) {
          const q = paginatedQuestions[i];
          if (!q) continue;
          if (selected) {
            next.add(q.id);
          } else {
            next.delete(q.id);
          }
        }
      } else if (selected) {
        next.add(id);
      } else {
        next.delete(id);
      }
      return next;
    });
    lastSelectedIndexRef.current = listIndex;
  }, [paginatedQuestions]);
  
  // ★ 修复：全选判定改为「当前页可见筛选结果是否全部选中」，
  // 原先按 size 相等比较，在选中项包含筛选外题目时会误判
  const allFilteredSelected = paginatedQuestions.length > 0 && paginatedQuestions.every(q => selectedIds.has(q.id));

  // 全选/取消全选（作用于当前页可见筛选结果）
  const toggleSelectAll = useCallback(() => {
    if (allFilteredSelected) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(paginatedQuestions.map(q => q.id)));
    }
    lastSelectedIndexRef.current = null;
  }, [allFilteredSelected, paginatedQuestions]);

  // 反选（作用于当前页可见筛选结果）
  const invertSelection = useCallback(() => {
    setSelectedIds(prev => {
      const next = new Set<string>();
      paginatedQuestions.forEach(q => {
        if (!prev.has(q.id)) next.add(q.id);
      });
      return next;
    });
    lastSelectedIndexRef.current = null;
  }, [paginatedQuestions]);
  
  // 批量删除：第一次点击进入内联确认态，确认后执行
  const handleBatchDeleteClick = useCallback(() => {
    if (selectedIds.size === 0) return;
    setConfirmingBatch('delete');
  }, [selectedIds.size]);
  
  const handleBatchDeleteConfirm = useCallback(async () => {
    if (!onDelete || selectedIds.size === 0) return;
    setConfirmingBatch(null);
    setIsOperating(true);
    try {
      await onDelete(Array.from(selectedIds));
      showGlobalNotification('success', t('practice:questionBank.deleteSuccess', { count: selectedIds.size }));
      setSelectedIds(new Set());
      setIsEditMode(false);
    } catch (err: unknown) {
      console.error('[QuestionBankListView] handleBatchDelete failed:', err);
      showGlobalNotification('error', `${t('practice:questionBank.deleteFailed')}: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setIsOperating(false);
    }
  }, [onDelete, selectedIds, t]);
  
  // 批量重置进度：内联确认
  const handleBatchResetClick = useCallback(() => {
    if (selectedIds.size === 0) return;
    setConfirmingBatch('reset');
  }, [selectedIds.size]);
  
  const handleBatchResetConfirm = useCallback(async () => {
    if (!onResetProgress || selectedIds.size === 0) return;
    setConfirmingBatch(null);
    setIsOperating(true);
    try {
      await onResetProgress(Array.from(selectedIds));
      setSelectedIds(new Set());
    } catch (err: unknown) {
      console.error('[QuestionBankListView] handleBatchReset failed:', err);
      const alreadyNotified =
        err instanceof Error && (err as Error & { __notified?: boolean }).__notified === true;
      if (!alreadyNotified) {
        showGlobalNotification('error', `${t('practice:questionBank.resetFailed')}: ${err instanceof Error ? err.message : String(err)}`);
      }
    } finally {
      setIsOperating(false);
    }
  }, [onResetProgress, selectedIds, t]);
  
  // 退出编辑模式
  const exitEditMode = useCallback(() => {
    setIsEditMode(false);
    setSelectedIds(new Set());
    setConfirmingBatch(null);
    lastSelectedIndexRef.current = null;
  }, []);

  // 行级收藏切换（hover 快捷操作）
  const handleRowToggleFavorite = useCallback(async (questionId: string) => {
    if (!onToggleFavorite) return;
    setRowActionLoading(`favorite:${questionId}`);
    try {
      await onToggleFavorite(questionId);
    } catch (err: unknown) {
      console.error('[QuestionBankListView] toggle favorite failed:', err);
      showGlobalNotification('error', `${t('exam_sheet:questionBank.favoriteUpdateFailed')}: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setRowActionLoading(null);
    }
  }, [onToggleFavorite, t]);

  // 行级删除：二段式确认 —— 首次点击进入待确认态（按钮变红），
  // 3 秒无操作自动复位；再次点击才真正删除
  const handleRowDeleteAction = useCallback(async (questionId: string) => {
    if (!onDelete) return;
    if (armedDeleteId !== questionId) {
      setArmedDeleteId(questionId);
      if (armedDeleteTimerRef.current != null) {
        window.clearTimeout(armedDeleteTimerRef.current);
      }
      armedDeleteTimerRef.current = window.setTimeout(() => {
        armedDeleteTimerRef.current = null;
        setArmedDeleteId(null);
      }, 3000);
      return;
    }
    if (armedDeleteTimerRef.current != null) {
      window.clearTimeout(armedDeleteTimerRef.current);
      armedDeleteTimerRef.current = null;
    }
    setRowActionLoading(`delete:${questionId}`);
    try {
      await onDelete([questionId]);
      showGlobalNotification('success', t('practice:questionBank.deleteSuccess', { count: 1 }));
    } catch (err: unknown) {
      console.error('[QuestionBankListView] row delete failed:', err);
      showGlobalNotification('error', `${t('practice:questionBank.deleteFailed')}: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setRowActionLoading(null);
      setArmedDeleteId(null);
    }
  }, [onDelete, armedDeleteId, t]);

  // 放弃未保存草稿并继续被拦截的操作（内联确认条的「放弃并继续」）
  const confirmPendingEditorAction = useCallback(() => {
    const action = pendingEditorAction;
    setPendingEditorAction(null);
    setInlineEditorDirty(false);
    if (!action) return;
    if (action.kind === 'edit') {
      setExpandedEditId(action.id);
    } else if (action.kind === 'question') {
      setExpandedEditId(null);
      onQuestionClick?.(action.index);
    } else {
      setExpandedEditId(null);
      action.run();
    }
  }, [pendingEditorAction, onQuestionClick]);
  
  const requestInlineEditorTarget = useCallback((nextId: string | null) => {
    if (!requestInlineEditorDiscard({ kind: 'edit', id: nextId })) return;
    setExpandedEditId(nextId);
  }, [requestInlineEditorDiscard]);

  // 外部（Tab 栏「添加题目」菜单）请求打开内联创建编辑器。
  // 父级 requestViewMode 已统一处理草稿确认（确认后才递增 key），
  // 这里直接定位并复位内部编辑状态，不再走内部守卫，避免空态下弹不出二次确认
  const lastCreateRequestKeyRef = useRef(createRequestKey ?? 0);
  useEffect(() => {
    if (createRequestKey == null || createRequestKey === lastCreateRequestKeyRef.current) return;
    lastCreateRequestKeyRef.current = createRequestKey;
    if (examId && onCreateQuestion) {
      setPendingEditorAction(null);
      setInlineEditorDirty(false);
      setExpandedEditId('__new__');
    }
  }, [createRequestKey, examId, onCreateQuestion]);

  // 展开内联编辑
  const handleEditQuestion = useCallback((question: Question) => {
    requestInlineEditorTarget(expandedEditId === question.id ? null : question.id);
  }, [expandedEditId, requestInlineEditorTarget]);

  const closeInlineEditor = useCallback(() => {
    setExpandedEditId(null);
    setInlineEditorDirty(false);
  }, []);
  
  // 保存编辑（QuestionInlineEditor 内部已通过 onCancel 收起，此处仅负责回调）
  const handleSaveQuestion = useCallback(async (updatedQuestion: Question) => {
    if (onUpdateQuestion) {
      await onUpdateQuestion(updatedQuestion);
    }
  }, [onUpdateQuestion]);

  /**
   * 分组头部：材料每连续组只渲染一次；有稳定 groupId 时提供整组练习入口。
   * 独立题只在自身携带材料时渲染（无题组条）。
   */
  const renderGroupHeader = useCallback((group: QuestionDisplayGroup, listIndex: number) => {
    const hasGroup = Boolean(group.groupId);
    if (!hasGroup && group.materials.length === 0) return null;
    const memberIds = group.groupId
      ? (groupMembersById.get(group.groupId) ?? group.questionIds)
      : group.questionIds;
    return (
      <div className="space-y-1 pb-1">
        {hasGroup && (
          <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
            <ListChecks size={13} className="flex-shrink-0 text-primary" aria-hidden="true" />
            <span className="font-medium text-foreground">
              {group.label || t('practice:questionBank.structure.groupFallback', { defaultValue: '题组' })}
            </span>
            <span className="tabular-nums">
              {t('practice:questionBank.structure.questionCount', {
                count: memberIds.length,
                defaultValue: '{{count}} 道子题',
              })}
            </span>
            {memberIds.length > 1 && (
              <DsButton
                variant="ghost"
                size="sm"
                onClick={() => {
                  if (onStartGroupPractice) onStartGroupPractice(memberIds);
                  else handleQuestionClick(listIndex);
                }}
                className={cn('!h-auto !min-h-0 !px-1.5 !py-0.5 text-xs text-primary hover:bg-primary/10', coarseHitClassFor24)}
              >
                <Play size={11} weight="fill" className="mr-1" />
                {t('practice:questionBank.practiceGroup', { defaultValue: '练习本组' })}
              </DsButton>
            )}
          </div>
        )}
        {group.materials.length > 0 && (
          <QuestionMaterialView
            materials={group.materials}
            mode={onUpdateQuestion ? 'edit' : 'view'}
            compact
            onUpdated={() => {
              window.dispatchEvent(new CustomEvent('qbank:refresh', {
                detail: { source: 'user', action: 'update_material' },
              }));
            }}
          />
        )}
      </div>
    );
  }, [groupMembersById, handleQuestionClick, onStartGroupPractice, onUpdateQuestion, t]);
  
  const filterStripRef = useRef<HTMLDivElement>(null);
  const [filterScrollHints, setFilterScrollHints] = useState({ left: false, right: false });

  const updateFilterScrollHints = useCallback(() => {
    const el = filterStripRef.current;
    if (!el) return;
    const maxScrollLeft = el.scrollWidth - el.clientWidth;
    const left = el.scrollLeft > 2;
    const right = maxScrollLeft - el.scrollLeft > 2;
    setFilterScrollHints((prev) => (prev.left === left && prev.right === right ? prev : { left, right }));
  }, []);

  useEffect(() => {
    const el = filterStripRef.current;
    if (!el) return undefined;
    updateFilterScrollHints();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(updateFilterScrollHints) : null;
    ro?.observe(el);
    return () => ro?.disconnect();
  }, [
    questions.length,
    stats,
    presentTypes.length,
    presentTags.length,
    hasActiveFilters,
    filteredQuestions.length,
    isLoading,
    updateFilterScrollHints,
  ]);

  const filterMaskImage = filterScrollHints.left && filterScrollHints.right
    ? 'linear-gradient(to right, transparent, black 16px, black calc(100% - 26px), transparent)'
    : filterScrollHints.right
      ? 'linear-gradient(to right, black calc(100% - 26px), transparent)'
      : filterScrollHints.left
        ? 'linear-gradient(to right, transparent, black 16px)'
        : undefined;

  if (isLoading && questions.length === 0) {
    // 加载骨架：模拟工具行 + 列表行结构，与管理视图同款，避免整屏转圈闪切
    return (
      <div className={cn('h-full overflow-hidden px-3 sm:px-4 py-3', className)} role="status" aria-busy>
        <div className="flex items-center gap-2">
          <Skeleton className="h-8 flex-1 rounded-md" />
          <Skeleton className="h-8 w-16 rounded-md" />
          <Skeleton className="h-7 w-7 rounded-md" />
        </div>
        <div className="mt-3 space-y-2">
          {[0, 1, 2, 3, 4, 5].map((i) => (
            <div key={i} className="rounded-lg border border-border/40 px-3 py-3">
              <Skeleton className="h-4" style={{ width: `${[72, 58, 84, 64, 76, 52][i]}%` }} />
              <div className="mt-2.5 flex items-center gap-2">
                <Skeleton className="h-3 w-12" />
                <Skeleton className="h-3 w-16" />
              </div>
            </div>
          ))}
        </div>
      </div>
    );
  }

  // 空状态：启动台 —— 手动新建 / 识别导入 / CSV 导入，整页可拖入文件
  if (questions.length === 0) {
    const canCreate = Boolean(examId && onCreateQuestion);
    const canImport = Boolean(onUploadQuestions);
    const canCsvImport = Boolean(onCsvImport);
    const canAiGenerate = Boolean(onAiGenerate);
    const hasLauncherActions = canCreate || canImport || canCsvImport || canAiGenerate;
    const showCreateEditor = expandedEditId === '__new__' && canCreate;

    const hasPendingDrafts = pendingDrafts.length > 0;
    const hasActiveGenTask = Boolean(
      activeGenerationTask
      && (activeGenerationTask.status === 'queued' || activeGenerationTask.status === 'running'),
    );
    const primaryDraft = hasPendingDrafts ? pendingDrafts[0] : null;
    const activeGenAttribution = hasActiveGenTask && activeGenerationTask
      ? extractGenerationTaskAttribution(activeGenerationTask)
      : null;

    const launcher = showCreateEditor ? (
      // 编辑器打开：隐藏启动台头部；容器收敛高度，滚动交给编辑器内容区（页脚钉底）
      <div className={cn('flex h-full flex-col px-3 py-4 sm:px-4', className)}>
        <div className="mx-auto flex w-full max-w-2xl min-h-0 flex-1 flex-col">
          <QuestionInlineEditor
            question={null}
            mode="create"
            examId={examId!}
            onCreate={async (question) => {
              await onCreateQuestion?.(question);
              closeInlineEditor();
            }}
            onCancel={closeInlineEditor}
            onDirtyChange={setInlineEditorDirty}
          />
        </div>
      </div>
    ) : (
      <ScrollArea
        applyDefaultViewportClassName={false}
        className={cn('h-full', className)}
        viewportClassName="flex min-h-full flex-col px-4 py-10"
      >
        <div className="my-auto flex w-full flex-col items-center">
        {(hasPendingDrafts || hasActiveGenTask) ? (
          <div className="mb-8 flex w-full max-w-2xl flex-col gap-3">
            {hasActiveGenTask && (
              <div
                data-testid="qbank-active-generation-card"
                role="status"
                className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-primary/30 bg-primary/[0.06] px-4 py-3.5 text-left"
              >
                <div className="flex min-w-0 flex-1 items-start gap-2.5">
                  <CircleNotch size={18} className="mt-0.5 shrink-0 animate-spin text-primary" aria-hidden="true" />
                  <div className="min-w-0 space-y-0.5">
                    <div className="text-sm font-medium text-foreground">
                      {t('exam_sheet:aiGeneration.backgroundRunningTitle', {
                        defaultValue: 'AI 正在后台生成题目…',
                      })}
                    </div>
                    <p className="text-xs text-muted-foreground">
                      {activeGenAttribution?.sourceLabel
                        ? t('exam_sheet:aiGeneration.backgroundRunningSource', {
                            source: activeGenAttribution.sourceLabel,
                            defaultValue: `来源：${activeGenAttribution.sourceLabel} · 完成后可直接在此确认并导入题库`,
                          })
                        : t('exam_sheet:aiGeneration.backgroundHint')}
                    </p>
                  </div>
                </div>
                {onOpenGenerationProgress && (
                  <DsButton
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={onOpenGenerationProgress}
                    className="shrink-0 gap-1.5 text-xs"
                  >
                    <Sparkle size={14} />
                    {t('exam_sheet:aiGeneration.viewProgress', { defaultValue: '查看进度' })}
                  </DsButton>
                )}
              </div>
            )}

            {primaryDraft && (
              <div
                data-testid="qbank-pending-drafts-card"
                role="region"
                aria-label={t('exam_sheet:aiGeneration.pendingDraftsRegion', { defaultValue: '待确认题目草稿' })}
                className="rounded-xl border border-primary/35 bg-primary/[0.06] p-4 sm:p-5 text-left"
              >
                <div className="flex items-start gap-3">
                  {primaryDraft.origin === 'ai_generation' ? (
                    <ListChecks size={20} className="mt-0.5 shrink-0 text-primary" aria-hidden="true" />
                  ) : (
                    <Scan size={20} className="mt-0.5 shrink-0 text-primary" aria-hidden="true" />
                  )}
                  <div className="min-w-0 flex-1 space-y-1">
                    <h3 className="text-base font-medium text-foreground tabular-nums">
                      {primaryDraft.origin === 'ai_generation'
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
                    </h3>
                    <p className="text-xs leading-relaxed text-muted-foreground">
                      {primaryDraft.origin === 'ai_generation'
                        ? t('exam_sheet:aiGeneration.pendingDraftDesc', {
                            defaultValue: 'AI 已完成出题并保存为待确认草稿，点击下方按钮即可一键导入当前题库或逐题审阅。',
                          })
                        : t('exam_sheet:uploader.pendingDraftDesc', {
                            defaultValue: '已解析出待确认题目，确认后即可正式加入当前题库用于练习与组卷。',
                          })}
                    </p>
                  </div>
                </div>

                <div className="mt-4 flex flex-wrap items-center gap-2">
                  {onConfirmPendingDraft && (
                    <DsButton
                      type="button"
                      variant="primary"
                      size="sm"
                      data-testid="qbank-confirm-pending-draft"
                      disabled={confirmingDraftJobId !== null}
                      onClick={() => void onConfirmPendingDraft(primaryDraft)}
                      className="gap-1.5 text-xs"
                    >
                      {confirmingDraftJobId === primaryDraft.job_id ? (
                        <CircleNotch size={14} className="animate-spin" />
                      ) : (
                        <CheckCircle size={14} />
                      )}
                      <span className="tabular-nums">
                        {t('exam_sheet:aiGeneration.confirmImportToQbank', {
                          count: primaryDraft.question_count,
                          defaultValue: `确认并导入题库 (${primaryDraft.question_count})`,
                        })}
                      </span>
                    </DsButton>
                  )}
                  {onReviewPendingDraft && (
                    <DsButton
                      type="button"
                      variant="outline"
                      size="sm"
                      data-testid="qbank-review-pending-draft"
                      disabled={confirmingDraftJobId === primaryDraft.job_id}
                      onClick={() => onReviewPendingDraft(primaryDraft)}
                      className="gap-1.5 text-xs"
                    >
                      <span>{t('exam_sheet:uploader.review_pending_draft', { defaultValue: '逐题审阅' })}</span>
                    </DsButton>
                  )}
                </div>

                {pendingDrafts.length > 1 && (
                  <div className="mt-3 space-y-1.5 border-t border-border/40 pt-3">
                    {pendingDrafts.slice(1).map((draft) => (
                      <div
                        key={draft.job_id}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-background/60 px-3 py-2 text-xs"
                      >
                        <span className="min-w-0 flex-1 truncate text-foreground/85 tabular-nums">
                          {draft.origin === 'ai_generation'
                            ? `有 ${draft.question_count} 道 AI 生成待确认题目（来源：${draft.sourceLabel}）`
                            : `有 ${draft.question_count} 道待确认题目（来源：${draft.sourceLabel}）`}
                        </span>
                        <div className="flex items-center gap-1.5">
                          {onConfirmPendingDraft && (
                            <DsButton
                              type="button"
                              variant="ghost"
                              size="sm"
                              disabled={confirmingDraftJobId !== null}
                              onClick={() => void onConfirmPendingDraft(draft)}
                              className="!h-7 px-2 text-xs text-primary"
                            >
                              {t('exam_sheet:aiGeneration.confirmImportShort', { defaultValue: '确认入库' })}
                            </DsButton>
                          )}
                          {onReviewPendingDraft && (
                            <DsButton
                              type="button"
                              variant="ghost"
                              size="sm"
                              disabled={confirmingDraftJobId === draft.job_id}
                              onClick={() => onReviewPendingDraft(draft)}
                              className="!h-7 px-2 text-xs"
                            >
                              {t('exam_sheet:uploader.reviewShort', { defaultValue: '审阅' })}
                            </DsButton>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {hasLauncherActions && (
              <p className="mt-1 text-center text-xs text-muted-foreground">
                {t('practice:questionBank.orAddMoreQuestions', { defaultValue: '或通过以下方式继续添加题目' })}
              </p>
            )}
          </div>
        ) : (
          <div className="mb-8 flex flex-col items-center text-center">
            <ExamIcon size={28} className="mb-3 opacity-80" />
            <h3 className="mb-1.5 text-base font-medium">{t('practice:questionBank.emptyTitle')}</h3>
            <p className="text-sm text-muted-foreground">
              {hasLauncherActions
                ? t('practice:questionBank.emptyChoosePath')
                : t('practice:questionBank.emptyReadOnlyDesc')}
            </p>
          </div>
        )}

        {hasLauncherActions && (
          <div className="@container w-full max-w-2xl">
            <div className="grid w-full grid-cols-1 gap-3 @[420px]:grid-cols-2 @[640px]:grid-cols-3 @[820px]:grid-cols-4">
              {canCreate && (
                <LauncherCard
                  icon={<Plus size={18} />}
                  title={t('exam_sheet:questionBank.create.title')}
                  desc={t('practice:questionBank.emptyCreateDesc')}
                  onClick={() => requestInlineEditorTarget('__new__')}
                />
              )}
              {canAiGenerate && (
                <LauncherCard
                  icon={<Sparkle size={18} />}
                  title={t('exam_sheet:aiGeneration.title')}
                  desc={t('exam_sheet:aiGeneration.launcherCardDesc')}
                  onClick={() => onAiGenerate?.()}
                />
              )}
              {canImport && (
                <LauncherCard
                  icon={<Scan size={18} />}
                  title={t('exam_sheet:questionBank.import')}
                  desc={t('practice:questionBank.emptyImportDesc')}
                  onClick={() => onUploadQuestions?.()}
                />
              )}
              {canCsvImport && (
                <LauncherCard
                  icon={<TableIcon size={18} />}
                  title={t('exam_sheet:csv.import_title')}
                  desc={t('practice:questionBank.emptyCsvDesc')}
                  onClick={() => onCsvImport?.()}
                />
              )}
            </div>
            {canImport && onUploadFiles && (
              <p className="mt-6 text-center text-xs text-muted-foreground/80">
                {t('practice:questionBank.emptyDropHint')}
              </p>
            )}
          </div>
        )}
        </div>
      </ScrollArea>
    );

    // 整个启动台都是拖放目标：拖入文件直接进入识别导入流程
    if (canImport && onUploadFiles) {
      return (
        <UnifiedDragDropZone
          zoneId={`qbank-launcher-${examId ?? 'default'}`}
          onFilesDropped={onUploadFiles}
          acceptedFileTypes={[EXAM_IMAGE_TYPE, EXAM_DOCUMENT_TYPE]}
          maxFiles={20}
          maxFileSize={50 * 1024 * 1024}
          showOverlay
          className="h-full"
        >
          {launcher}
        </UnifiedDragDropZone>
      );
    }
    return launcher;
  }
  
  const activeDimensionFilterCount =
    (statusFilter !== 'all' ? 1 : 0) +
    (difficultyFilter !== 'all' ? 1 : 0) +
    (typeFilter !== 'all' ? 1 : 0) +
    (tagFilter !== 'all' ? 1 : 0);

  return (
    <div className={cn('flex h-full w-full min-w-0 max-w-full flex-col', className)} aria-busy={isLoading}>
      {/* 窄分栏为搜索留出整行，筛选和操作可独立换行。 */}
      <div className="@container/qbank-toolbar w-full min-w-0 max-w-full flex-shrink-0 border-b border-border/35 bg-background px-3 @[560px]/qbank-toolbar:px-4 py-1.5">
        <div className="flex w-full min-w-0 max-w-full flex-wrap items-center gap-1.5">
          <div className="relative min-w-0 basis-full @[560px]/qbank-toolbar:flex-1 @[780px]/qbank-toolbar:flex-initial @[780px]/qbank-toolbar:w-52 @[960px]/qbank-toolbar:w-60">
            <MagnifyingGlass size={15} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground/60" />
            <Input
              type="search"
              aria-label={t('practice:questionBank.searchPlaceholder')}
              value={searchQuery}
              onChange={(e) => handleSearchChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape' && searchQuery) {
                  e.preventDefault();
                  e.stopPropagation();
                  handleSearchClear();
                }
              }}
              placeholder={t('practice:questionBank.searchPlaceholder')}
              className={cn(
                'pl-8 h-8 bg-muted/30 border-transparent focus:border-border focus:bg-muted/20 focus-visible:ring-0 focus-visible:ring-offset-0 transition-colors text-base sm:text-xs',
                '[&::-webkit-search-cancel-button]:hidden',
                (searchQuery || isLoading) && 'pr-7'
              )}
            />
            {isLoading ? (
              <CircleNotch
                size={13}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 animate-spin text-muted-foreground"
                aria-label={t('common:loading')}
              />
            ) : searchQuery ? (
              <DsButton
                variant="ghost"
                size="icon"
                iconOnly
                onClick={handleSearchClear}
                className={cn('!absolute !right-1 !top-1/2 !-translate-y-1/2 !h-5 !w-5 !min-h-0 !min-w-0 !p-0 text-muted-foreground hover:text-foreground hover:bg-[var(--interactive-hover)]', coarseHitClassFor24)}
                aria-label={t('learningHub:exam.library.clearSearch')}
                title={t('learningHub:exam.library.clearSearch')}
              >
                <X size={12} />
              </DsButton>
            ) : null}
          </div>

          {/* 窄屏/窄分栏：筛选自动收纳进 Popover */}
          <div className="flex @[780px]/qbank-toolbar:hidden flex-shrink-0 items-center">
            <Popover>
              <PopoverTrigger asChild>
                <DsButton
                  variant="ghost"
                  size="sm"
                  data-testid="qbank-filter-popover-trigger"
                  aria-label={t('common:actions.filter', { defaultValue: '筛选' })}
                  title={t('common:actions.filter', { defaultValue: '筛选' })}
                  className={cn(
                    '!h-7 !min-h-0 !px-2 !py-0 gap-1 rounded-md text-xs flex-shrink-0',
                    coarseHitClassFor28,
                    activeDimensionFilterCount > 0
                      ? 'bg-primary/10 font-medium text-primary hover:bg-primary/15'
                      : 'text-muted-foreground hover:text-foreground hover:bg-[var(--interactive-hover)]',
                  )}
                >
                  <Funnel size={14} />
                  {activeDimensionFilterCount > 0 && (
                    <span className="font-mono text-2xs tabular-nums">{activeDimensionFilterCount}</span>
                  )}
                </DsButton>
              </PopoverTrigger>
              <PopoverContent align="end" className="w-72 max-w-[calc(100vw-1.5rem)] space-y-3 p-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-foreground">
                    {t('common:actions.filter', { defaultValue: '筛选' })}
                  </span>
                  {hasActiveFilters && (
                    <DsButton
                      variant="ghost"
                      size="sm"
                      onClick={clearFilters}
                      className="!h-6 !min-h-0 !px-1.5 text-xs text-primary hover:bg-primary/10"
                    >
                      {t('learningHub:exam.library.clearAllFilters')}
                    </DsButton>
                  )}
                </div>
                <div className="flex flex-wrap gap-1">
                  <DsButton variant="ghost" size="sm" onClick={() => handleStatusToggle('all')} className={cn('!h-7 !min-h-0 !px-2 !py-0 !rounded-md text-xs tabular-nums', statusFilter === 'all' ? 'bg-foreground/[0.08] font-medium text-foreground' : 'text-muted-foreground hover:text-foreground')}>
                    {t('practice:questionBank.all')} <span className="font-mono ml-0.5">{questions.length}</span>
                  </DsButton>
                  {stats && (stats.newCount > 0 || statusFilter === 'new') && (
                    <DsButton variant="ghost" size="sm" onClick={() => handleStatusToggle('new')} className={cn('!h-7 !min-h-0 !px-2 !py-0 !rounded-md text-xs tabular-nums', statusFilter === 'new' ? 'bg-foreground/[0.08] font-medium text-foreground' : 'text-muted-foreground hover:text-foreground')}>
                      {t('practice:questionBank.newQuestions')} <span className="font-mono ml-0.5">{stats.newCount}</span>
                    </DsButton>
                  )}
                  {stats && (stats.review > 0 || statusFilter === 'review') && (
                    <DsButton variant="ghost" size="sm" onClick={() => handleStatusToggle('review')} className={cn('!h-7 !min-h-0 !px-2 !py-0 !rounded-md text-xs tabular-nums', statusFilter === 'review' ? 'bg-foreground/[0.08] font-medium text-foreground' : 'text-muted-foreground hover:text-foreground')}>
                      {t('practice:questionBank.needsReview')} <span className="font-mono ml-0.5">{stats.review}</span>
                    </DsButton>
                  )}
                  {stats && (stats.mastered > 0 || statusFilter === 'mastered') && (
                    <DsButton variant="ghost" size="sm" onClick={() => handleStatusToggle('mastered')} className={cn('!h-7 !min-h-0 !px-2 !py-0 !rounded-md text-xs tabular-nums', statusFilter === 'mastered' ? 'bg-foreground/[0.08] font-medium text-foreground' : 'text-muted-foreground hover:text-foreground')}>
                      {t('practice:questionBank.masteredFilter')} <span className="font-mono ml-0.5">{stats.mastered}</span>
                    </DsButton>
                  )}
                </div>
                <div className="flex flex-wrap gap-1 border-t border-border/35 pt-2">
                  {(['easy', 'medium', 'hard', 'very_hard'] as const).map((diff) => {
                    const keyMap = { easy: 'easy', medium: 'medium', hard: 'hard', very_hard: 'veryHard' } as const;
                    return (
                      <DsButton key={diff} variant="ghost" size="sm" onClick={() => handleDifficultyToggle(diff)} className={cn('!h-7 !min-h-0 !px-2 !py-0 !rounded-md text-xs', difficultyFilter === diff ? 'bg-foreground/[0.08] font-medium text-foreground' : 'text-muted-foreground hover:text-foreground')}>
                        {t(`practice:questionBank.difficultyShort.${keyMap[diff]}`)}
                      </DsButton>
                    );
                  })}
                </div>
                {presentTypes.length >= 2 && (
                  <div className="flex flex-wrap gap-1 border-t border-border/35 pt-2">
                    {presentTypes.map((type) => {
                      const meta = getQuestionTypeMeta(type);
                      return (
                        <DsButton
                          key={type}
                          variant="ghost"
                          size="sm"
                          onClick={() => handleTypeToggle(type as QuestionType)}
                          aria-pressed={typeFilter === type}
                          className={cn(
                            '!h-7 !min-h-0 !px-2 !py-0 !rounded-md text-xs',
                            typeFilter === type
                              ? 'bg-foreground/[0.08] font-medium text-foreground'
                              : 'text-muted-foreground hover:text-foreground',
                          )}
                        >
                          {t(meta.labelKey)}
                        </DsButton>
                      );
                    })}
                  </div>
                )}
                {!useBackendFilter && presentTags.length > 0 && (
                  <div className="border-t border-border/35 pt-2">
                    <AppSelect
                      ariaLabel={t('practice:questionBank.tagFilter', { defaultValue: '按标签筛选' })}
                      value={tagFilter}
                      onValueChange={(nextValue) => handleTagChange(nextValue || 'all')}
                      options={tagFilterOptions}
                      size="sm"
                      variant="outline"
                      width={240}
                      align="start"
                      className="w-full text-xs"
                    />
                  </div>
                )}
              </PopoverContent>
            </Popover>
          </div>

          {/* 宽容器中间：单行横向不折行滚动的状态/难度/题型/标签微胶囊 */}
          <div className="hidden @[780px]/qbank-toolbar:flex flex-1 min-w-0 max-w-full items-center gap-1.5">
            <div className="relative flex min-w-0 max-w-full flex-1 items-center">
              <div
                ref={filterStripRef}
                data-testid="qbank-filter-pills-scroll"
                onScroll={updateFilterScrollHints}
                style={filterMaskImage ? { maskImage: filterMaskImage, WebkitMaskImage: filterMaskImage } : undefined}
                className="flex min-w-0 max-w-full flex-1 flex-nowrap items-center gap-1 overflow-x-auto overscroll-x-contain pr-5 scrollbar-none"
              >
              <DsButton variant="ghost" size="sm" onClick={() => handleStatusToggle('all')} className={cn('ui-state-colors flex-shrink-0 !h-7 !min-h-0 !px-2 !py-0 !rounded-md text-xs tabular-nums', coarseHitClassFor28, statusFilter === 'all' ? 'bg-foreground/[0.07] text-foreground font-medium' : 'text-muted-foreground hover:text-foreground hover:bg-foreground/[0.035]')}>
                {t('practice:questionBank.all')} <span className="font-mono ml-0.5">{questions.length}</span>
              </DsButton>
              {stats && (stats.newCount > 0 || statusFilter === 'new') && (
                <DsButton variant="ghost" size="sm" onClick={() => handleStatusToggle('new')} className={cn('ui-state-colors flex-shrink-0 !h-7 !min-h-0 !px-2 !py-0 !rounded-md text-xs tabular-nums', coarseHitClassFor28, statusFilter === 'new' ? 'bg-foreground/[0.07] text-foreground font-medium' : 'text-muted-foreground hover:text-foreground hover:bg-foreground/[0.035]')}>
                  {t('practice:questionBank.newQuestions')} <span className="font-mono ml-0.5">{stats.newCount}</span>
                </DsButton>
              )}
              {stats && (stats.review > 0 || statusFilter === 'review') && (
                <DsButton variant="ghost" size="sm" onClick={() => handleStatusToggle('review')} className={cn('ui-state-colors flex-shrink-0 !h-7 !min-h-0 !px-2 !py-0 !rounded-md text-xs tabular-nums', coarseHitClassFor28, statusFilter === 'review' ? 'bg-foreground/[0.07] text-foreground font-medium' : 'text-muted-foreground hover:text-foreground hover:bg-foreground/[0.035]')}>
                  {t('practice:questionBank.needsReview')} <span className="font-mono ml-0.5">{stats.review}</span>
                </DsButton>
              )}
              {stats && (stats.mastered > 0 || statusFilter === 'mastered') && (
                <DsButton variant="ghost" size="sm" onClick={() => handleStatusToggle('mastered')} className={cn('ui-state-colors flex-shrink-0 !h-7 !min-h-0 !px-2 !py-0 !rounded-md text-xs tabular-nums', coarseHitClassFor28, statusFilter === 'mastered' ? 'bg-foreground/[0.07] text-foreground font-medium' : 'text-muted-foreground hover:text-foreground hover:bg-foreground/[0.035]')}>
                  {t('practice:questionBank.masteredFilter')} <span className="font-mono ml-0.5">{stats.mastered}</span>
                </DsButton>
              )}

              <div className="w-px h-3 bg-border/45 mx-0.5 flex-shrink-0" aria-hidden="true" />

              <DsButton variant="ghost" size="sm" onClick={() => handleDifficultyToggle('easy')} className={cn('ui-state-colors flex-shrink-0 !h-7 !min-h-0 !px-2 !py-0 !rounded-md text-xs', coarseHitClassFor28, difficultyFilter === 'easy' ? 'bg-foreground/[0.07] text-foreground font-medium' : 'text-muted-foreground hover:text-foreground hover:bg-foreground/[0.035]')}>
                {t('practice:questionBank.difficultyShort.easy')}
              </DsButton>
              <DsButton variant="ghost" size="sm" onClick={() => handleDifficultyToggle('medium')} className={cn('ui-state-colors flex-shrink-0 !h-7 !min-h-0 !px-2 !py-0 !rounded-md text-xs', coarseHitClassFor28, difficultyFilter === 'medium' ? 'bg-foreground/[0.07] text-foreground font-medium' : 'text-muted-foreground hover:text-foreground hover:bg-foreground/[0.035]')}>
                {t('practice:questionBank.difficultyShort.medium')}
              </DsButton>
              <DsButton variant="ghost" size="sm" onClick={() => handleDifficultyToggle('hard')} className={cn('ui-state-colors flex-shrink-0 !h-7 !min-h-0 !px-2 !py-0 !rounded-md text-xs', coarseHitClassFor28, difficultyFilter === 'hard' ? 'bg-foreground/[0.07] text-foreground font-medium' : 'text-muted-foreground hover:text-foreground hover:bg-foreground/[0.035]')}>
                {t('practice:questionBank.difficultyShort.hard')}
              </DsButton>
              <DsButton variant="ghost" size="sm" onClick={() => handleDifficultyToggle('very_hard')} className={cn('ui-state-colors flex-shrink-0 !h-7 !min-h-0 !px-2 !py-0 !rounded-md text-xs', coarseHitClassFor28, difficultyFilter === 'very_hard' ? 'bg-foreground/[0.07] text-foreground font-medium' : 'text-muted-foreground hover:text-foreground hover:bg-foreground/[0.035]')}>
                {t('practice:questionBank.difficultyShort.veryHard')}
              </DsButton>

              {/* 题型筛选（数据驱动：仅展示当前数据集中出现过的题型，含新题型） */}
              {presentTypes.length >= 2 && (
                <>
                  <div className="w-px h-3 bg-border/45 mx-0.5 flex-shrink-0" aria-hidden="true" />
                  {presentTypes.map((type) => {
                    const meta = getQuestionTypeMeta(type);
                    return (
                      <DsButton
                        key={type}
                        variant="ghost"
                        size="sm"
                        onClick={() => handleTypeToggle(type as QuestionType)}
                        className={cn(
                          'ui-state-colors flex-shrink-0 !h-7 !min-h-0 !px-2 !py-0 !rounded-md text-xs',
                          coarseHitClassFor28,
                          typeFilter === type
                            ? 'bg-foreground/[0.07] text-foreground font-medium'
                            : 'text-muted-foreground hover:text-foreground hover:bg-foreground/[0.035]'
                        )}
                        aria-pressed={typeFilter === type}
                      >
                        {t(meta.labelKey)}
                      </DsButton>
                    );
                  })}
                </>
              )}

              {/* 标签筛选（数据驱动：存在标签时展示紧凑下拉选择） */}
              {!useBackendFilter && presentTags.length > 0 && (
                <>
                  <div className="w-px h-3 bg-border/45 mx-0.5 flex-shrink-0" aria-hidden="true" />
                  <AppSelect
                    data-testid="qbank-tag-filter-select"
                    data-active={tagFilter !== 'all' ? 'true' : undefined}
                    ariaLabel={t('practice:questionBank.tagFilter', { defaultValue: '按标签筛选' })}
                    value={tagFilter}
                    onValueChange={(nextValue) => handleTagChange(nextValue || 'all')}
                    options={tagFilterOptions}
                    size="sm"
                    variant="ghost"
                    width={180}
                    align="start"
                    rootClassName="flex-shrink-0"
                    className={cn(
                      'w-auto flex-shrink-0 !gap-1.5 !rounded-md !px-2 !py-0 text-xs transition-colors',
                      tagFilter !== 'all'
                        ? 'bg-foreground/[0.07] font-medium text-foreground'
                        : 'bg-transparent font-normal text-muted-foreground hover:bg-foreground/[0.035] hover:text-foreground',
                    )}
                  />
                </>
              )}
              </div>
              {filterScrollHints.right && (
                <span
                  data-testid="qbank-filter-scroll-hint"
                  aria-hidden="true"
                  className="pointer-events-none absolute right-0.5 top-1/2 flex h-5 w-5 -translate-y-1/2 items-center justify-center text-muted-foreground/75"
                >
                  <CaretRight size={13} weight="bold" />
                </span>
              )}
            </div>

            {/* 常驻右侧的匹配计数 + 一键清除筛选 */}
            {hasActiveFilters && filteredQuestions.length > 0 && (
              <div className="flex flex-shrink-0 items-center gap-1.5 border-l border-border/35 pl-1.5">
                {!useBackendFilter && (
                  <span className="hidden sm:inline font-mono text-2xs tabular-nums text-muted-foreground whitespace-nowrap">
                    {t('practice:questionBank.filteredCount', { count: filteredQuestions.length })}
                  </span>
                )}
                <DsButton
                  variant="ghost"
                  size="sm"
                  onClick={clearFilters}
                  className={cn('flex-shrink-0 !h-7 !min-h-0 !px-2 !py-0 text-xs text-primary hover:bg-primary/10 gap-1', coarseHitClassFor28)}
                >
                  <X size={12} />
                  {t('learningHub:exam.library.clearAllFilters')}
                </DsButton>
              </div>
            )}
          </div>

          {/* 右侧：收藏、结构管理、批量管理、列表/网格切换、开始练习 */}
          <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-1">
            <DsButton variant="ghost" size="icon" iconOnly onClick={handleFavoriteToggle} className={cn('!h-7 !w-7 !min-h-0 !min-w-0 !p-1.5 flex-shrink-0', coarseHitClassFor28, showFavoriteOnly ? 'bg-warning/20 text-warning' : 'text-muted-foreground hover:text-foreground hover:bg-[var(--interactive-hover)]')} aria-label={t('learningHub:exam.tab.favorites', { defaultValue: '收藏' })} title={t('learningHub:exam.tab.favorites', { defaultValue: '收藏' })}>
              <Star className={cn('w-4 h-4', showFavoriteOnly && 'fill-current')} />
            </DsButton>

            {/* 题组与共享材料结构管理 */}
            {examId && onUpdateQuestion && !isEditMode && (
              <DsButton
                variant="ghost"
                size="sm"
                onClick={() => {
                  const openManager = () => setStructureManagerOpen(true);
                  if (!requestInlineEditorDiscard({ kind: 'callback', run: openManager })) return;
                  openManager();
                }}
                className={cn('!h-7 !min-h-0 !px-2 !py-0 text-xs text-muted-foreground hover:text-foreground hover:bg-[var(--interactive-hover)] flex-shrink-0', coarseHitClassFor28)}
                aria-label={t('practice:questionBank.structure.trigger', { defaultValue: '题组与材料' })}
                aria-haspopup="dialog"
                aria-expanded={structureManagerOpen}
                title={t('practice:questionBank.structure.trigger', { defaultValue: '题组与材料' })}
              >
                <TreeStructure size={14} className="@[620px]/qbank-toolbar:mr-1" />
                <span className="hidden @[620px]/qbank-toolbar:inline">
                  {t('practice:questionBank.structure.trigger', { defaultValue: '题组与材料' })}
                </span>
              </DsButton>
            )}

            {/* 编辑模式按钮 */}
            {hasBatchOperations && !isEditMode && (
              <DsButton
                variant="ghost"
                size="sm"
                onClick={() => {
                  const openBatchMode = () => setIsEditMode(true);
                  if (!requestInlineEditorDiscard({ kind: 'callback', run: openBatchMode })) return;
                  openBatchMode();
                }}
                className={cn('!h-7 !min-h-0 !px-2 !py-0 text-xs text-muted-foreground hover:text-foreground hover:bg-[var(--interactive-hover)] flex-shrink-0', coarseHitClassFor28)}
                aria-label={t('exam_sheet:questionBank.manage', { defaultValue: '管理' })}
              >
                <ListChecks size={14} className="@[620px]/qbank-toolbar:mr-1" />
                <span className="hidden @[620px]/qbank-toolbar:inline">{t('exam_sheet:questionBank.manage')}</span>
              </DsButton>
            )}

            <div className="flex items-center p-0.5 rounded-md bg-muted/30 flex-shrink-0">
              <DsButton
                variant="ghost"
                size="sm"
                onClick={() => handleViewTypeChange('list')}
                className={cn('ui-state-colors !h-6 !w-6 !min-h-0 !min-w-0 !p-0', coarseHitClassFor24, viewType === 'list' && 'bg-background shadow-sm')}
                aria-label={t('learningHub:exam.library.listView')}
                title={t('learningHub:exam.library.listView')}
              >
                <List size={14} />
              </DsButton>
              <DsButton
                variant="ghost"
                size="sm"
                onClick={() => handleViewTypeChange('grid')}
                className={cn('ui-state-colors !h-6 !w-6 !min-h-0 !min-w-0 !p-0', coarseHitClassFor24, viewType === 'grid' && 'bg-background shadow-sm')}
                aria-label={t('learningHub:exam.library.gridView')}
                title={t('learningHub:exam.library.gridView')}
              >
                <GridNine size={14} />
              </DsButton>
            </div>

            {stats && (
              <DsButton
                variant="primary"
                size="sm"
                disabled={paginatedQuestions.length === 0}
                onClick={() => handleQuestionClick(0)}
                aria-label={practiceFiltered
                  ? t('practice:questionBank.practiceFiltered', { count: filteredQuestions.length })
                  : t('practice:questionBank.startPractice')}
                className={cn('!h-7 !min-h-0 !px-2.5 !py-0 max-w-full rounded-lg text-xs font-medium gap-1 flex-shrink-0', coarseHitClassFor28)}
              >
                <Play size={12} weight="fill" />
                <span className="hidden @[480px]/qbank-toolbar:inline">{practiceFiltered
                  ? t('practice:questionBank.practiceFiltered', { count: filteredQuestions.length })
                  : t('practice:questionBank.startPractice')}</span>
              </DsButton>
            )}
          </div>
        </div>

        {/* 未保存草稿的内联确认条（替代原模态确认框） */}
        {pendingEditorAction !== null && (
          <div
            role="alert"
            className="ui-drop-in mt-2 flex flex-wrap items-center gap-2 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2"
          >
            <Warning size={15} className="flex-shrink-0 text-warning" />
            <span className="min-w-0 flex-1 text-xs text-foreground">
              {t('learningHub:exam.library.unsavedDraftInline')}
            </span>
            <div className="flex items-center gap-1.5">
              <DsButton
                variant="ghost"
                size="sm"
                onClick={() => setPendingEditorAction(null)}
                className="!h-auto !px-2 !py-1 text-xs text-muted-foreground hover:text-foreground hover:bg-[var(--interactive-hover)]"
              >
                {t('learningHub:exam.library.keepEditing')}
              </DsButton>
              <DsButton
                variant="danger"
                size="sm"
                onClick={confirmPendingEditorAction}
                className="!h-auto !px-2 !py-1 text-xs"
              >
                {t('learningHub:exam.library.discardAndContinue')}
              </DsButton>
            </div>
          </div>
        )}
      </div>
      
      <ScrollArea
        applyDefaultViewportClassName={false}
        viewportRef={scrollViewportRef}
        className="flex-1"
        viewportClassName="px-3 sm:px-4 pt-1 pb-4"
      >
        {/* 新题目内联创建区域（置顶） */}
        {expandedEditId === '__new__' && examId && (
          <div className="pb-2 ui-rise-in">
            <QuestionInlineEditor
              question={null}
              mode="create"
              examId={examId}
              onCreate={async (q) => {
                await onCreateQuestion?.(q);
                showGlobalNotification('success', t('learningHub:exam.library.createSuccess'));
                closeInlineEditor();
              }}
              onCancel={closeInlineEditor}
              onDirtyChange={setInlineEditorDirty}
/>
          </div>
        )}

        {filteredQuestions.length === 0 ? (
          <div className="ui-rise-in motion-reduce:animate-none flex flex-col items-center justify-center py-16 text-center text-muted-foreground">
            <MagnifyingGlass size={28} className="mb-3 opacity-40" />
            <p className="text-sm text-foreground/80">
              {debouncedSearch
                ? t('learningHub:exam.library.noMatchFor', { query: debouncedSearch })
                : t('practice:questionBank.noMatch')}
            </p>
            <p className="mt-1 text-xs text-muted-foreground/70">{t('learningHub:exam.library.noMatchHint')}</p>
            {hasActiveFilters && (
              <DsButton variant="outline" size="sm" className="mt-3.5" onClick={clearFilters}>
                <X size={14} />
                {t('learningHub:exam.library.clearAllFilters')}
              </DsButton>
            )}
          </div>
        ) : viewType === 'grid' ? (
          // key=viewType：切换视图时整体重挂载，触发 stagger 淡入形成平滑过渡
          <div key="grid" className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,220px),1fr))] gap-2">
            {paginatedQuestions.map((q, idx) => (
              <React.Fragment key={q.id}>
                {displayGroupByStartIndex.get(idx) && (
                  <div className="col-span-full">
                    {renderGroupHeader(displayGroupByStartIndex.get(idx)!, idx)}
                  </div>
                )}
                <QuestionGridCard
                  question={q}
                  index={questionIndexMap.get(q.id) ?? 0}
                  listIndex={idx}
                  highlight={debouncedSearch}
                  onClick={() => handleQuestionClick(idx)}
                  onViewAnswer={onViewAnswer ? () => onViewAnswer(questionIndexMap.get(q.id) ?? idx) : undefined}
                  onEdit={onUpdateQuestion ? () => handleEditQuestion(q) : undefined}
                  onToggleFavorite={onToggleFavorite ? () => void handleRowToggleFavorite(q.id) : undefined}
                  favoriteLoading={rowActionLoading === `favorite:${q.id}`}
                  onDeleteAction={onDelete ? () => void handleRowDeleteAction(q.id) : undefined}
                  deleteArmed={armedDeleteId === q.id}
                  deleteLoading={rowActionLoading === `delete:${q.id}`}
                  isEditMode={isEditMode}
                  isSelected={selectedIds.has(q.id)}
                  onSelect={(selected, shiftKey) => toggleSelect(q.id, selected, shiftKey, idx)}
/>
                {expandedEditId === q.id && (
                  <div className="col-span-full ui-rise-in">
                    <QuestionInlineEditor
                      question={q}
                      onSave={handleSaveQuestion}
                      onCancel={closeInlineEditor}
                      onDirtyChange={setInlineEditorDirty}
/>
                  </div>
                )}
              </React.Fragment>
            ))}
          </div>
        ) : (
          <div key="list" className="@container/qbank-list space-y-0.5">
            {paginatedQuestions.map((q, idx) => (
              <React.Fragment key={q.id}>
                {displayGroupByStartIndex.get(idx) && renderGroupHeader(displayGroupByStartIndex.get(idx)!, idx)}
                <QuestionListRow
                  question={q}
                  index={questionIndexMap.get(q.id) ?? 0}
                  listIndex={idx}
                  highlight={debouncedSearch}
                  onClick={() => handleQuestionClick(idx)}
                  onViewAnswer={onViewAnswer ? () => onViewAnswer(questionIndexMap.get(q.id) ?? idx) : undefined}
                  onEdit={onUpdateQuestion ? () => handleEditQuestion(q) : undefined}
                  onToggleFavorite={onToggleFavorite ? () => void handleRowToggleFavorite(q.id) : undefined}
                  favoriteLoading={rowActionLoading === `favorite:${q.id}`}
                  onDeleteAction={onDelete ? () => void handleRowDeleteAction(q.id) : undefined}
                  deleteArmed={armedDeleteId === q.id}
                  deleteLoading={rowActionLoading === `delete:${q.id}`}
                  isEditMode={isEditMode}
                  isSelected={selectedIds.has(q.id)}
                  onSelect={(selected, shiftKey) => toggleSelect(q.id, selected, shiftKey, idx)}
/>
                {expandedEditId === q.id && (
                  <div className="ui-rise-in">
                    <QuestionInlineEditor
                      question={q}
                      onSave={handleSaveQuestion}
                      onCancel={closeInlineEditor}
                      onDirtyChange={setInlineEditorDirty}
/>
                  </div>
                )}
              </React.Fragment>
            ))}
          </div>
        )}
      </ScrollArea>

      {/* 大题库分页栏（>20 题或已翻页/改页容时呈现，保持小题目集清爽） */}
      {!useBackendFilter && filteredQuestions.length > 0 && (
        filteredQuestions.length > QBANK_LIST_PAGE_SIZE_OPTIONS[0] ||
        safePage > 1 ||
        effectivePageSize !== QBANK_LIST_DEFAULT_PAGE_SIZE
      ) && (
        <footer
          data-testid="qbank-pagination"
          aria-label={t('practice:questionBank.pagination.label', { defaultValue: '分页导航' })}
          className="flex flex-shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-2 border-t border-border/40 bg-background/95 px-3 py-2 text-xs text-muted-foreground sm:px-4"
        >
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <span className="whitespace-nowrap font-mono tabular-nums" data-testid="qbank-page-indicator">
              {t('practice:questionBank.pagination.page', {
                page: safePage,
                pages: pageCount,
                defaultValue: `第 ${safePage} / ${pageCount} 页`,
              })}
            </span>
            <div className="inline-flex items-center gap-1.5">
              <span className="whitespace-nowrap">
                {t('practice:questionBank.pagination.pageSizeLabel', { defaultValue: '每页' })}
              </span>
              <AppSelect
                data-testid="qbank-page-size-select"
                ariaLabel={t('practice:questionBank.pagination.pageSizeAriaLabel', { defaultValue: '每页显示题数' })}
                value={String(effectivePageSize)}
                onValueChange={(nextValue) => {
                  const nextSize = Number.parseInt(nextValue, 10);
                  if (Number.isFinite(nextSize)) {
                    handlePageSizeChange(nextSize);
                  }
                }}
                options={pageSizeOptions}
                size="sm"
                variant="outline"
                width={120}
                align="start"
                className="w-auto !gap-1.5 border-border/60 font-mono text-xs tabular-nums"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <div className="flex items-center gap-1">
              <DsButton
                type="button"
                variant="ghost"
                size="sm"
                iconOnly
                data-testid="qbank-page-first-btn"
                disabled={safePage <= 1}
                onClick={() => handlePageChange(1)}
                aria-label={t('practice:questionBank.pagination.firstPage', { defaultValue: '首页' })}
                title={t('practice:questionBank.pagination.firstPage', { defaultValue: '首页' })}
                className="min-h-7 min-w-7"
              >
                <CaretDoubleLeft size={13} aria-hidden="true" />
              </DsButton>
              <DsButton
                type="button"
                variant="ghost"
                size="sm"
                data-testid="qbank-page-prev-btn"
                disabled={safePage <= 1}
                onClick={() => handlePageChange(safePage - 1)}
                aria-label={t('common:pagination.previous', { defaultValue: '上一页' })}
                className="min-h-7"
              >
                <CaretLeft size={13} aria-hidden="true" />
                {t('common:pagination.previous', { defaultValue: '上一页' })}
              </DsButton>
              <DsButton
                type="button"
                variant="ghost"
                size="sm"
                data-testid="qbank-page-next-btn"
                disabled={safePage >= pageCount}
                onClick={() => handlePageChange(safePage + 1)}
                aria-label={t('common:pagination.next', { defaultValue: '下一页' })}
                className="min-h-7"
              >
                {t('common:pagination.next', { defaultValue: '下一页' })}
                <CaretRight size={13} aria-hidden="true" />
              </DsButton>
              <DsButton
                type="button"
                variant="ghost"
                size="sm"
                iconOnly
                data-testid="qbank-page-last-btn"
                disabled={safePage >= pageCount}
                onClick={() => handlePageChange(pageCount)}
                aria-label={t('practice:questionBank.pagination.lastPage', { defaultValue: '末页' })}
                title={t('practice:questionBank.pagination.lastPage', { defaultValue: '末页' })}
                className="min-h-7 min-w-7"
              >
                <CaretDoubleRight size={13} aria-hidden="true" />
              </DsButton>
            </div>

            <form
              noValidate
              className="flex items-center gap-1"
              onSubmit={(event) => {
                event.preventDefault();
                handlePageJumpSubmit();
              }}
            >
              <input
                type="number"
                inputMode="numeric"
                min={1}
                max={pageCount}
                step={1}
                data-testid="qbank-page-jump-input"
                aria-label={t('practice:questionBank.pagination.jumpAriaLabel', { defaultValue: '跳转到指定页码' })}
                value={pageJumpInput}
                disabled={pageCount <= 1}
                onChange={(event) => setPageJumpInput(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    if (!isComposingKeyEvent(event)) {
                      handlePageJumpSubmit();
                    }
                  }
                }}
                className="min-h-7 w-14 rounded-md border border-border/60 bg-background px-2 text-center font-mono text-base tabular-nums text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 sm:text-xs"
              />
              <DsButton
                type="submit"
                variant="default"
                size="sm"
                data-testid="qbank-page-jump-btn"
                disabled={pageCount <= 1}
                className="min-h-7 px-2 text-xs"
              >
                {t('practice:questionBank.pagination.jumpGo', { defaultValue: '跳转' })}
              </DsButton>
            </form>
          </div>
        </footer>
      )}
      
      {/* 批量管理吸底操作条：全选/反选、选中数量、内联二次确认（不用模态框） */}
      <UiPresence
        open={isEditMode}
        inClass="ui-slide-up-panel"
        outClass="ui-slide-up-panel-out"
        exitMs={260}
        className="flex-shrink-0 border-t border-border/50 bg-background/95 px-3 sm:px-4 pt-2 pb-[calc(0.5rem+var(--mobile-safe-area-bottom,0px))]"
      >
          {confirmingBatch !== null ? (
            <div
              role="alert"
              className={cn(
                'ui-drop-in flex flex-wrap items-center gap-2 rounded-lg border px-3 py-1.5',
                confirmingBatch === 'delete' ? 'border-destructive/30 bg-destructive/5' : 'border-warning/30 bg-warning/10'
              )}
            >
              <Warning size={15} className={cn('flex-shrink-0', confirmingBatch === 'delete' ? 'text-destructive' : 'text-warning')} />
              <span className="min-w-0 flex-1 text-xs text-foreground">
                {confirmingBatch === 'delete'
                  ? t('learningHub:exam.library.confirmDeleteInline', { count: selectedIds.size })
                  : t('practice:questionBank.confirmResetDesc', { count: selectedIds.size })}
              </span>
              <div className="flex items-center gap-1.5">
                <DsButton
                  variant="ghost"
                  size="sm"
                  onClick={() => setConfirmingBatch(null)}
                  className="!h-auto !px-2 !py-1 text-xs text-muted-foreground hover:text-foreground hover:bg-[var(--interactive-hover)]"
                >
                  {t('common:cancel')}
                </DsButton>
                <DsButton
                  variant={confirmingBatch === 'delete' ? 'danger' : 'warning'}
                  size="sm"
                  disabled={isOperating}
                  onClick={() => {
                    if (confirmingBatch === 'delete') {
                      void handleBatchDeleteConfirm();
                    } else {
                      void handleBatchResetConfirm();
                    }
                  }}
                  className="!h-auto !px-2.5 !py-1 text-xs"
                >
                  {isOperating && <CircleNotch size={12} className="animate-spin" />}
                  {t('learningHub:exam.library.confirm')}
                </DsButton>
              </div>
            </div>
          ) : (
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1 min-w-0">
                <DsButton variant="ghost" size="sm" onClick={toggleSelectAll} className="!h-auto !px-2 !py-1 text-xs text-muted-foreground hover:text-foreground hover:bg-[var(--interactive-hover)]">
                  <CheckSquare size={14} />
                  <span className="hidden sm:inline">{allFilteredSelected ? t('practice:questionBank.deselectAll') : t('practice:questionBank.selectAll')}</span>
                </DsButton>
                <DsButton variant="ghost" size="sm" onClick={invertSelection} className="!h-auto !px-2 !py-1 text-xs text-muted-foreground hover:text-foreground hover:bg-[var(--interactive-hover)]">
                  <SelectionInverse size={14} />
                  <span className="hidden sm:inline">{t('learningHub:exam.library.invertSelection')}</span>
                </DsButton>
                <span className="text-xs text-muted-foreground whitespace-nowrap px-1">
                  {t('practice:questionBank.selectedCount', { count: selectedIds.size })}
                </span>
                <span className="hidden lg:inline text-2xs text-muted-foreground/60 whitespace-nowrap">
                  {t('learningHub:exam.library.shiftRangeHint')}
                </span>
              </div>
              <div className="flex items-center gap-1 flex-shrink-0">
                {onResetProgress && (
                  <DsButton variant="ghost" size="sm" onClick={handleBatchResetClick} disabled={isOperating || selectedIds.size === 0} className="!h-auto !px-2 !py-1 text-xs text-primary hover:bg-primary/10">
                    <ArrowClockwise className={cn('w-3 h-3', isOperating && 'animate-spin')} />
                    <span className="hidden sm:inline">{t('practice:questionBank.reset')}</span>
                  </DsButton>
                )}
                {onDelete && (
                  <DsButton variant="ghost" size="sm" onClick={handleBatchDeleteClick} disabled={isOperating || selectedIds.size === 0} className="!h-auto !px-2 !py-1 text-xs text-destructive hover:bg-destructive/10">
                    <Trash size={12} />
                    <span className="hidden sm:inline">{t('common:delete')}</span>
                  </DsButton>
                )}
                <div className="w-px h-3 bg-border/60 mx-1" />
                <DsButton variant="ghost" size="sm" onClick={exitEditMode} className="!h-auto !px-2 !py-1 text-xs text-muted-foreground hover:text-foreground hover:bg-[var(--interactive-hover)] gap-1">
                  <X size={12} />
                  <span className="hidden sm:inline">{t('common:cancel')}</span>
                </DsButton>
              </div>
            </div>
          )}
      </UiPresence>

      {/* 题组与共享材料结构管理（写模式） */}
      {examId && onUpdateQuestion && (
        <QuestionStructureManager
          open={structureManagerOpen}
          onOpenChange={setStructureManagerOpen}
          examId={examId}
          questions={questions}
          onChanged={onStructureChanged}
        />
      )}
    </div>
  );
};

export default QuestionBankListView;
