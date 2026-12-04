import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ArrowCounterClockwise,
  Check,
  Copy,
  DotsThree,
  PencilSimple,
  Robot,
  X,
} from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/shad/Popover';
import { cn } from '@/utils/cn';
import { isMacOS } from '@/utils/platform';
import type { AIEditState, CanvasEditOperation, DiffLine } from './hooks/useAIEditState';
import type { AIEditCheckpoint } from './hooks/useCanvasAIEditHandler';
import { isReviewShortcut, type AIReviewDecision, type AIReviewSession } from './aiReviewModel';
import {
  acceptAllPendingHunks,
  buildHunkDocumentPlan,
  composeMarkdownFromHunkPlan,
  updateHunkDecision,
  type HunkDecisionState,
  type HunkDocumentPlan,
  type ReviewableHunk,
} from './hunkReviewModel';
import { OfficialDiffReview, type OfficialDiffReviewProps } from './OfficialDiffReview';
import type { AIReviewLanding, AIReviewScope } from './officialDiffContract';

export interface AIDiffPanelProps {
  state: AIEditState;
  /** 目标笔记标题（展示于 Diff 预览顶栏，便于用户核对即将写入的笔记） */
  noteTitle?: string | null;
  onAccept: () => void;
  onReject: () => void;
  onSuspend: () => void;
  onCopy?: () => void;
  onApplySelected?: () => void;
  onApplyComposedContent?: (markdown: string) => void | Promise<void>;
  latestCheckpoint?: AIEditCheckpoint | null;
  onRollbackCheckpoint?: () => void | Promise<void>;
  review?: AIReviewSession | null;
  onDecideGroup?: (id: number, decision: AIReviewDecision) => void;
  onReviewDecision?: OfficialDiffReviewProps['onReviewDecision'];
  onReviewReady?: OfficialDiffReviewProps['onReviewReady'];
  onReviewError?: OfficialDiffReviewProps['onReviewError'];
  onScopeChange?: (kind: AIReviewScope['kind']) => void;
  onLandingChange?: (landing: AIReviewLanding) => void;
  canResolveScope?: boolean;
  canSaveAs?: boolean;
  readOnly?: boolean;
  canHandleShortcut?: () => boolean;
  isApplying?: boolean;
  className?: string;
  /**
   * 宿主可在其他面板（如查找替换）拥有 Esc 语义时暂停本面板的
   * 全局快捷键，避免两个 Esc 监听互相抢占。按钮操作不受影响。
   */
  suspendShortcuts?: boolean;
}

function DiffLineView({ line }: { line: DiffLine }) {
  const bgClass = {
    unchanged: '',
    added: 'bg-[hsl(var(--success)/0.12)]',
    removed: 'bg-[hsl(var(--destructive)/0.10)]',
  }[line.type];

  const prefixChar = {
    unchanged: ' ',
    added: '+',
    removed: '-',
  }[line.type];

  const prefixClass = {
    unchanged: 'text-muted-foreground',
    added: 'text-[hsl(var(--success))]',
    removed: 'text-[hsl(var(--destructive))]',
  }[line.type];

  return (
    <div className={cn('flex font-mono text-xs leading-5', bgClass)}>
      <span className="w-8 select-none pr-2 text-right font-mono tabular-nums text-muted-foreground/60">
        {line.lineNumber.old || line.lineNumber.new || ''}
      </span>
      <span className={cn('w-4 select-none text-center', prefixClass)}>
        {prefixChar}
      </span>
      <span className="flex-1 whitespace-pre-wrap break-words pr-2">
        {line.content || '\u00A0'}
      </span>
    </div>
  );
}

type DiffHunk = {
  kind: 'context' | 'change';
  lines: DiffLine[];
  /** diffLines 中的起始下标（渲染 key 用，行内容可能重复） */
  startIndex: number;
};

/** 把整份行级 diff 切成「上下文段 / 变更段」交替的 hunk 序列，供视觉分组 */
export function groupDiffHunks(lines: readonly DiffLine[]): DiffHunk[] {
  const hunks: DiffHunk[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const kind: DiffHunk['kind'] = line.type === 'unchanged' ? 'context' : 'change';
    const last = hunks[hunks.length - 1];
    if (last && last.kind === kind) {
      last.lines.push(line);
    } else {
      hunks.push({ kind, lines: [line], startIndex: index });
    }
  }
  return hunks;
}

/**
 * 只读 hunk 级 diff 渲染层。
 * AI 编辑面板与保存冲突「对比」（NotesCrepeEditor）共用，
 * 仅负责渲染，不带操作条/快捷键。
 */
export function DiffHunksView({ lines }: { lines: readonly DiffLine[] }) {
  return (
    <div className="flex flex-col px-1">
      {groupDiffHunks(lines).map((hunk) => (
        <div
          key={hunk.startIndex}
          className={cn(
            hunk.kind === 'change' &&
              'my-0.5 overflow-hidden rounded-[var(--notes-radius-row,6px)] border-l-2 border-[hsl(var(--primary)/0.35)]',
          )}
        >
          {hunk.lines.map((line, offset) => (
            <DiffLineView key={hunk.startIndex + offset} line={line} />
          ))}
        </div>
      ))}
    </div>
  );
}

interface HunkCardProps {
  hunk: ReviewableHunk;
  totalHunks: number;
  disabled: boolean;
  onDecision: (hunkId: number, decision: HunkDecisionState, tweakedText?: string) => void;
}

function HunkReviewCard({ hunk, totalHunks, disabled, onDecision }: HunkCardProps) {
  const { t } = useTranslation(['notes', 'forms']);
  const [isEditing, setIsEditing] = useState(false);
  const composing = useRef(false);
  const [draftText, setDraftText] = useState<string>(() => hunk.tweakedText ?? hunk.addedLines.join('\n'));

  useEffect(() => {
    if (!isEditing) {
      setDraftText(hunk.tweakedText ?? hunk.addedLines.join('\n'));
    }
  }, [hunk.addedLines, hunk.tweakedText, isEditing]);

  const statusLabel = {
    pending: t('forms:ai_hunk_review.status_pending', '待审阅'),
    accepted: t('forms:ai_hunk_review.status_accepted', '已采纳'),
    rejected: t('forms:ai_hunk_review.status_rejected', '已拒绝'),
    tweaked: t('forms:ai_hunk_review.status_tweaked', '已微调'),
  }[hunk.status];

  const handleOpenTweak = () => {
    setDraftText(hunk.tweakedText ?? hunk.addedLines.join('\n'));
    setIsEditing(true);
  };

  const handleConfirmTweak = () => {
    if (disabled || composing.current) return;
    onDecision(hunk.id, 'tweaked', draftText);
    setIsEditing(false);
  };

  const handleCancelTweak = () => {
    setDraftText(hunk.tweakedText ?? hunk.addedLines.join('\n'));
    setIsEditing(false);
  };

  const displayedAddedLines =
    hunk.status === 'tweaked'
      ? (hunk.tweakedText === '' ? [] : (hunk.tweakedText ?? '').split('\n'))
      : hunk.addedLines;

  return (
    <div
      data-testid={`ai-diff-hunk-card-${hunk.id}`}
      className="py-1"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 px-1 py-1">
        <div className="flex items-center gap-2">
          <span className="font-mono text-xs tabular-nums text-foreground">
            {hunk.id + 1} / {totalHunks}
          </span>
          <span className="text-xs tabular-nums text-muted-foreground">
            {t('notes:aiDiff.line_number', {
              line: hunk.oldStartLine,
              defaultValue: `第 ${hunk.oldStartLine} 行`,
            })}
          </span>
          <span className="text-xs text-muted-foreground">{statusLabel}</span>
        </div>

        <div className="flex flex-wrap items-center gap-1">
          <DsButton
            variant={hunk.status === 'accepted' ? 'secondary' : 'ghost'}
            size="sm"
            disabled={disabled}
            onClick={() => {
              setIsEditing(false);
              onDecision(hunk.id, 'accepted');
            }}
            className="lg:h-6 px-2 text-xs"
          >
            <Check size={13} className="mr-1" />
            {t('forms:ai_hunk_review.accept_hunk', '采纳')}
          </DsButton>
          <DsButton
            variant={hunk.status === 'rejected' ? 'secondary' : 'ghost'}
            size="sm"
            disabled={disabled}
            onClick={() => {
              setIsEditing(false);
              onDecision(hunk.id, 'rejected');
            }}
            className="lg:h-6 px-2 text-xs"
          >
            <X size={13} className="mr-1" />
            {t('forms:ai_hunk_review.reject_hunk', '拒绝')}
          </DsButton>
          <DsButton
            variant={hunk.status === 'tweaked' || isEditing ? 'secondary' : 'ghost'}
            size="sm"
            disabled={disabled}
            onClick={handleOpenTweak}
            className="lg:h-6 px-2 text-xs"
          >
            <PencilSimple size={13} className="mr-1" />
            {t('forms:ai_hunk_review.tweak_hunk', '微调')}
          </DsButton>
        </div>
      </div>

      <div className="px-1 py-1 font-mono text-xs leading-5">
        {hunk.contextBefore.map((ctx, idx) => (
          <div key={`before-${idx}`} className="flex text-muted-foreground/70">
            <span className="w-4 select-none text-center"> </span>
            <span className="flex-1 whitespace-pre-wrap break-words">{ctx || '\u00A0'}</span>
          </div>
        ))}
        {hunk.removedLines.map((line, idx) => (
          <div
            key={`rm-${idx}`}
            className={cn(
              'flex bg-[hsl(var(--destructive)/0.10)]',
              hunk.status === 'accepted' && 'opacity-55 line-through',
            )}
          >
            <span className="w-4 select-none text-center text-[hsl(var(--destructive))]">-</span>
            <span className="flex-1 whitespace-pre-wrap break-words">{line || '\u00A0'}</span>
          </div>
        ))}
        {displayedAddedLines.map((line, idx) => (
          <div
            key={`add-${idx}`}
            className={cn(
              'flex bg-[hsl(var(--success)/0.12)]',
              hunk.status === 'rejected' && 'opacity-45 line-through',
            )}
          >
            <span className="w-4 select-none text-center text-[hsl(var(--success))]">+</span>
            <span className="flex-1 whitespace-pre-wrap break-words">{line || '\u00A0'}</span>
          </div>
        ))}
        {hunk.contextAfter.map((ctx, idx) => (
          <div key={`after-${idx}`} className="flex text-muted-foreground/70">
            <span className="w-4 select-none text-center"> </span>
            <span className="flex-1 whitespace-pre-wrap break-words">{ctx || '\u00A0'}</span>
          </div>
        ))}
      </div>

      {isEditing && (
        <div className="border-t border-border/35 bg-muted/20 p-2.5">
          <textarea
            aria-label={t('forms:ai_hunk_review.tweak_aria', {
              defaultValue: `微调变更块 ${hunk.id + 1}`,
              index: hunk.id + 1,
            })}
            value={draftText}
            disabled={disabled}
            onCompositionStart={() => { composing.current = true; }}
            onCompositionEnd={() => { composing.current = false; }}
            onChange={(e) => setDraftText(e.target.value)}
            rows={Math.min(8, Math.max(2, draftText.split('\n').length))}
            placeholder={t(
              'forms:ai_hunk_review.tweak_placeholder',
              '编辑当前变更块正文（留空即删除该段）',
            )}
            className="w-full rounded-md border border-border/35 bg-background px-2.5 py-1.5 font-mono text-base lg:text-xs leading-5 text-foreground focus:outline-none focus:ring-1 focus:ring-primary/40"
          />
          <div className="mt-2 flex items-center justify-end gap-1.5">
            <DsButton variant="ghost" size="sm" disabled={disabled} onClick={handleCancelTweak} className="lg:h-6 px-2 text-xs">
              {t('forms:ai_hunk_review.cancel_tweak', '取消')}
            </DsButton>
            <DsButton size="sm" disabled={disabled} onClick={handleConfirmTweak} className="lg:h-6 px-2 text-xs">
              <Check size={13} className="mr-1" />
              {t('forms:ai_hunk_review.confirm_tweak', '确认微调')}
            </DsButton>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * AI 编辑建议 diff 面板。
 *
 * 平铺无框内联审阅条带（与纸面同宽 .notes-column，单条 40px 工具栏），
 * 消除多层套娃卡片与三层顶栏，释放最大化上下文对照高度。
 */
export function AIDiffPanel({
  state,
  noteTitle,
  onAccept,
  onReject,
  onSuspend,
  onCopy,
  onApplyComposedContent,
  latestCheckpoint,
  onRollbackCheckpoint,
  review,
  onReviewDecision,
  onReviewReady,
  onReviewError,
  onScopeChange,
  onLandingChange,
  canResolveScope = false,
  canSaveAs = false,
  readOnly = false,
  canHandleShortcut,
  isApplying = false,
  className,
  suspendShortcuts = false,
}: AIDiffPanelProps) {
  const { t } = useTranslation(['notes', 'forms']);
  const { request, diffLines, originalContent, proposedContent } = state;

  const hasOfficialReview = Boolean(review && onReviewDecision && onReviewReady && onReviewError);
  const [viewMode, setViewMode] = useState<'hunks' | 'official'>('hunks');
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const revision = useMemo(() => ({ requestId: request?.requestId, originalContent, proposedContent,
    generation: review?.generation }), [request?.requestId, originalContent, proposedContent, review?.generation]);
  const initialPlan = useMemo(() => buildHunkDocumentPlan(diffLines, {
    original: originalContent, proposed: proposedContent,
  }), [revision]);
  const [hunkState, setHunkState] = useState(() => ({ revision, plan: initialPlan, cardRevision: 0 }));
  if (hunkState.revision !== revision) {
    setHunkState({ revision, plan: initialPlan, cardRevision: hunkState.cardRevision + 1 });
  }
  const hunkPlan = hunkState.revision === revision ? hunkState.plan : initialPlan;
  const setHunkPlan = useCallback((plan: HunkDocumentPlan | ((prev: HunkDocumentPlan) => HunkDocumentPlan)) => {
    setHunkState((prev) => ({ ...prev, revision, plan: typeof plan === 'function'
      ? plan(prev.revision === revision ? prev.plan : initialPlan) : plan }));
  }, [revision, initialPlan]);

  const handleHunkDecision = useCallback(
    (hunkId: number, decision: HunkDecisionState, tweakedText?: string) => {
      setHunkPlan((prev) => updateHunkDecision(prev, hunkId, decision, tweakedText));
    },
    [setHunkPlan],
  );

  const finalizeComposedMarkdown = useCallback(
    (plan: HunkDocumentPlan): { markdown: string; acceptedOrTweakedCount: number } => {
      const composed = composeMarkdownFromHunkPlan(plan);
      return { markdown: composed.markdown, acceptedOrTweakedCount: composed.acceptedOrTweakedCount };
    },
    [],
  );

  const handleAcceptAll = useCallback(() => {
    if (isApplying || readOnly) return;
    if (review?.retryDecision) {
      onAccept();
      return;
    }

    const total = hunkPlan.hunks.length;
    const hasCustomHunkDecisions = hunkPlan.hunks.some((h) => h.status !== 'pending');

    if (total > 0 && onApplyComposedContent && (hasCustomHunkDecisions || !review?.decisions.length)) {
      const acceptedPlan = acceptAllPendingHunks(hunkPlan);
      setHunkPlan(acceptedPlan);
      const { markdown, acceptedOrTweakedCount } = finalizeComposedMarkdown(acceptedPlan);
      if (acceptedOrTweakedCount === 0) {
        onReject();
        return;
      }
      void (async () => {
        try { await onApplyComposedContent(markdown); }
        catch (error) { onReviewError?.(error); }
      })();
      return;
    }

    onAccept();
  }, [
    finalizeComposedMarkdown,
    hunkPlan,
    isApplying,
    onAccept,
    onApplyComposedContent,
    onReject,
    onReviewError,
    setHunkPlan,
    readOnly,
    review?.decisions.length,
    review?.retryDecision,
  ]);

  const handleRevertAll = useCallback(() => {
    if (isApplying || readOnly) return;
    setHunkPlan(initialPlan);
    if (latestCheckpoint && !latestCheckpoint.stale && onRollbackCheckpoint) {
      void (async () => {
        try { await onRollbackCheckpoint(); }
        catch (error) { onReviewError?.(error); }
      })();
      return;
    }
    onReject();
  }, [initialPlan, setHunkPlan, isApplying, readOnly, latestCheckpoint, onReject, onRollbackCheckpoint, onReviewError]);

  const operationLabels: Record<CanvasEditOperation, string> = {
    append: t('aiDiff.operation_append'),
    replace: t('aiDiff.operation_replace'),
    set: t('aiDiff.operation_set'),
  };

  const acceptShortcutLabel = isMacOS() ? '⌘↵' : 'Ctrl+Enter';

  const handleKeyDown = useCallback(
    (e: KeyboardEvent) => {
      const activeTag = (document.activeElement as HTMLElement | null)?.tagName;
      if (activeTag === 'TEXTAREA' && e.key === 'Enter' && !e.metaKey && !e.ctrlKey) {
        return;
      }
      if (e.isComposing || e.keyCode === 229 || isApplying || !isReviewShortcut(e) || suspendShortcuts || canHandleShortcut?.() === false) {
        return;
      }
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
        if (readOnly) return;
        e.preventDefault();
        handleAcceptAll();
        return;
      }
      if (e.key === 'Escape') {
        if (suspendShortcuts) return;
        e.preventDefault();
        e.stopPropagation();
        onSuspend();
      }
    },
    [isApplying, suspendShortcuts, handleAcceptAll, onSuspend, readOnly, canHandleShortcut],
  );

  useEffect(() => {
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [handleKeyDown]);

  const hasChanges = diffLines.some((line) => line.type !== 'unchanged');
  const addedCount = diffLines.filter((line) => line.type === 'added').length;
  const removedCount = diffLines.filter((line) => line.type === 'removed').length;
  const totalHunks = hunkPlan.hunks.length;
  const resolvedHunks = hunkPlan.hunks.filter((h) => h.status !== 'pending').length;
  const showRevertLabel = totalHunks > 0 || Boolean(latestCheckpoint && !latestCheckpoint.stale);

  if (!request) return null;

  return (
    <section
      aria-label={t('aiDiff.title')}
      className={cn(
        'notes-ai-diff-inline relative z-20 flex max-h-[min(45vh,420px)] flex-shrink-0 flex-col',
        'border-b border-[var(--notes-hairline,hsl(var(--border)/0.6))] bg-muted/20 ui-drop-in',
        className,
      )}
    >
      {/* 单条 40px 紧凑工具栏（三栏合一，消除套娃外框与静态提示行） */}
      <div className="flex-shrink-0 border-b border-[var(--notes-hairline,hsl(var(--border)/0.5))] bg-background/65">
        <div className="notes-column flex min-h-10 items-center justify-between gap-2 py-1">
          <div className="flex min-w-0 flex-1 items-center gap-2 text-xs">
            <Robot size={15} className="flex-shrink-0 text-primary" aria-hidden="true" />
            <h3 className="truncate font-medium text-foreground">{t('aiDiff.title')}</h3>
            {totalHunks > 0 && (
              <span
                data-testid="ai-diff-hunk-counter"
                className="flex-shrink-0 rounded-full bg-muted px-2 py-0.5 font-mono text-xs tabular-nums text-muted-foreground"
              >
                {resolvedHunks} / {totalHunks}
              </span>
            )}
            {noteTitle?.trim() && (
              <span data-testid="ai-diff-target-note" className="hidden truncate text-muted-foreground sm:inline">
                {noteTitle.trim()}
              </span>
            )}
            <span className="hidden truncate text-muted-foreground md:inline">
              {operationLabels[request.operation]}
            </span>
            {hasChanges && (
              <span className="flex-shrink-0 font-mono tabular-nums">
                <span className="text-[hsl(var(--success))]">+{addedCount}</span>
                {' / '}
                <span className="text-[hsl(var(--destructive))]">-{removedCount}</span>
              </span>
            )}
          </div>

          <div className="flex flex-shrink-0 items-center gap-1.5">
            {showRevertLabel ? (
              <DsButton
                variant="ghost"
                size="sm"
                onClick={handleRevertAll}
                disabled={isApplying || readOnly}
                className="lg:h-7 px-2.5 text-xs text-muted-foreground hover:text-[hsl(var(--destructive))]"
              >
                <ArrowCounterClockwise size={13} className="mr-1" />
                {t('forms:ai_hunk_review.revert_all', '全部撤回')}
              </DsButton>
            ) : (
              <DsButton
                variant="ghost"
                size="sm"
                onClick={onReject}
                disabled={isApplying}
                className="lg:h-7 px-2.5 text-xs text-muted-foreground hover:text-[hsl(var(--destructive))]"
              >
                {t('aiDiff.discard', '丢弃建议')}
              </DsButton>
            )}

            <DsButton
              size="sm"
              onClick={handleAcceptAll}
              disabled={isApplying || readOnly}
              aria-busy={isApplying}
              title={acceptShortcutLabel}
              className="lg:h-7 px-2.5 text-xs"
            >
              <Check size={13} className="mr-1" />
              {review?.error
                ? t('aiDiff.retry', '重试应用')
                : t('forms:ai_hunk_review.accept_all', '全部采纳')}
            </DsButton>

            <Popover open={moreMenuOpen} onOpenChange={setMoreMenuOpen}>
              <PopoverTrigger asChild>
                <DsButton
                  variant="ghost"
                  size="sm"
                  iconOnly
                  aria-label={t('notes:aiDiff.more_actions', '更多审阅选项')}
                  title={t('notes:aiDiff.more_actions', '更多审阅选项')}
                  className="lg:h-7 lg:w-7 text-muted-foreground hover:text-foreground"
                >
                  <DotsThree size={16} weight="bold" aria-hidden="true" />
                </DsButton>
              </PopoverTrigger>
              <PopoverContent align="end" sideOffset={4} className="w-60 p-2 text-xs">
                <div className="flex flex-col gap-1">
                  {hasOfficialReview && totalHunks > 0 && (
                    <div className="mb-1 flex items-center gap-1 rounded-md bg-muted/60 p-0.5">
                      <DsButton
                        variant={viewMode === 'hunks' ? 'secondary' : 'ghost'}
                        size="sm"
                        aria-pressed={viewMode === 'hunks'}
                        onClick={() => setViewMode('hunks')}
                        className="lg:h-6 flex-1 text-xs"
                      >
                        {t('notes:aiDiff.mode_hunks', '逐段审阅')}
                      </DsButton>
                      <DsButton
                        variant={viewMode === 'official' ? 'secondary' : 'ghost'}
                        size="sm"
                        aria-pressed={viewMode === 'official'}
                        onClick={() => setViewMode('official')}
                        className="lg:h-6 flex-1 text-xs"
                      >
                        {t('notes:aiDiff.mode_rich', '富文本逐组')}
                      </DsButton>
                    </div>
                  )}

                  {review && onScopeChange && onLandingChange && (
                    <div className="mb-1 flex flex-col gap-1.5 border-b border-border/40 pb-2">
                      <label className="flex items-center justify-between gap-2 text-muted-foreground">
                        <span>{t('aiDiff.scope.label', '范围')}</span>
                        <select
                          className="notes-ai-diff-select"
                          aria-label={t('aiDiff.scope.aria', 'AI 编辑范围')}
                          value={review.request.scope?.kind ?? 'page'}
                          disabled={isApplying || !!review.decisions.length || !!review.retryDecision}
                          onChange={(event) => onScopeChange(event.target.value as AIReviewScope['kind'])}
                        >
                          <option value="selection" disabled={!canResolveScope}>
                            {t('aiDiff.scope.selection', '选区')}
                          </option>
                          <option value="block" disabled={!canResolveScope}>
                            {t('aiDiff.scope.block', '当前块')}
                          </option>
                          <option value="section" disabled={!canResolveScope}>
                            {t('aiDiff.scope.section', '当前章节')}
                          </option>
                          <option value="page">{t('aiDiff.scope.page', '整页')}</option>
                        </select>
                      </label>
                      <label className="flex items-center justify-between gap-2 text-muted-foreground">
                        <span>{t('aiDiff.landing.label', '落点')}</span>
                        <select
                          className="notes-ai-diff-select"
                          aria-label={t('aiDiff.landing.aria', 'AI 结果落点')}
                          value={review.request.landing ?? 'replace'}
                          disabled={isApplying || !!review.decisions.length || !!review.retryDecision}
                          onChange={(event) => onLandingChange(event.target.value as AIReviewLanding)}
                        >
                          <option value="replace">{t('aiDiff.landing.replace', '替换')}</option>
                          <option value="insert_below" hidden>
                            insert_below
                          </option>
                          <option value="insert-below">{t('aiDiff.landing.insert_below', '插入下方')}</option>
                          <option value="save-as" disabled={!canSaveAs}>
                            {t('aiDiff.landing.save_as', '另存结果')}
                          </option>
                        </select>
                      </label>
                    </div>
                  )}

                  {onCopy && (
                    <DsButton
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        setMoreMenuOpen(false);
                        onCopy();
                      }}
                      className="lg:h-7 w-full justify-start gap-2 px-2 text-xs"
                    >
                      <Copy size={13} aria-hidden="true" />
                      {t('aiDiff.copy_candidate', '复制候选')}
                    </DsButton>
                  )}
                  <DsButton
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      setMoreMenuOpen(false);
                      onSuspend();
                    }}
                    className="lg:h-7 w-full justify-start gap-2 px-2 text-xs"
                  >
                    {t('aiDiff.suspend', '收起')}
                  </DsButton>
                  {showRevertLabel && (
                    <DsButton
                      variant="ghost"
                      size="sm"
                      disabled={isApplying}
                      onClick={() => {
                        setMoreMenuOpen(false);
                        onReject();
                      }}
                      className="lg:h-7 w-full justify-start gap-2 px-2 text-xs text-[hsl(var(--destructive))]"
                    >
                      <X size={13} aria-hidden="true" />
                      {t('aiDiff.discard', '丢弃建议')}
                    </DsButton>
                  )}
                </div>
              </PopoverContent>
            </Popover>
          </div>
        </div>
      </div>

      {review?.error && (
        <div className="border-b border-border/35 bg-destructive/5">
          <p role="alert" className="notes-column py-1.5 text-xs text-destructive">
            {review.error}
          </p>
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        <div className="notes-column py-1.5">
          {hasOfficialReview && review && onReviewDecision && onReviewReady && onReviewError && (
            <div className={cn(viewMode !== 'official' && totalHunks > 0 && 'hidden')}>
              <OfficialDiffReview
                review={review}
                onReviewDecision={onReviewDecision}
                onReviewReady={onReviewReady}
                onReviewError={onReviewError}
              />
            </div>
          )}

          {(!hasOfficialReview || viewMode === 'hunks') && (
            totalHunks > 0 ? (
              <div className="flex flex-col divide-y divide-border/35">
                {hunkPlan.hunks.map((hunk) => (
                  <HunkReviewCard
                    key={`${hunkState.cardRevision}:${hunk.id}`}
                    hunk={hunk}
                    totalHunks={totalHunks}
                    disabled={isApplying || readOnly}
                    onDecision={handleHunkDecision}
                  />
                ))}
              </div>
            ) : !hasOfficialReview ? (
              diffLines.length === 0 ? (
                <div className="p-4 text-center text-sm text-muted-foreground">
                  {t('aiDiff.no_changes')}
                </div>
              ) : (
                <DiffHunksView lines={diffLines} />
              )
            ) : null
          )}
        </div>
      </div>
    </section>
  );
}

export default AIDiffPanel;
