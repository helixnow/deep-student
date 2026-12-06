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
import { BACK_PRIORITY, registerBackHandler } from '@/app/navigation/androidBackCoordinator';
import { DsButton } from '@/components/ui/DsButton';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/shad/Popover';
import { cn } from '@/utils/cn';
import { isMacOS } from '@/utils/platform';
import type { AIEditState, CanvasEditOperation, DiffLine } from './hooks/useAIEditState';
import type { AIEditCheckpoint } from './hooks/useCanvasAIEditHandler';
import {
  isReviewShortcut,
  type AIReviewDecision,
  type AIReviewSession,
  type PersistedHunkDecision,
} from './aiReviewModel';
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
  onHunkDecisionsChange?: (decisions: PersistedHunkDecision[]) => void;
  onViewModeChange?: (mode: 'hunks' | 'official') => void;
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
  isActive: boolean;
  disabled: boolean;
  onFocusHunk: (hunkId: number) => void;
  onDecision: (hunkId: number, decision: HunkDecisionState, tweakedText?: string) => void;
  cardRef?: (node: HTMLDivElement | null) => void;
}

function HunkReviewCard({
  hunk,
  totalHunks,
  isActive,
  disabled,
  onFocusHunk,
  onDecision,
  cardRef,
}: HunkCardProps) {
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
    onFocusHunk(hunk.id);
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
      ref={cardRef}
      data-testid={`ai-diff-hunk-card-${hunk.id}`}
      data-active={isActive ? 'true' : undefined}
      onClick={() => onFocusHunk(hunk.id)}
      className={cn('py-1 transition-colors', isActive && 'bg-background/45')}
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
            variant="ghost"
            size="sm"
            aria-pressed={hunk.status === 'accepted'}
            disabled={disabled}
            onClick={(event) => {
              event.stopPropagation();
              onFocusHunk(hunk.id);
              setIsEditing(false);
              onDecision(hunk.id, 'accepted');
            }}
            className={cn(
              'px-2 text-xs',
              hunk.status === 'accepted' && 'bg-muted font-medium text-foreground',
            )}
          >
            <Check size={13} className="mr-1" />
            {t('forms:ai_hunk_review.accept_hunk', '采纳')}
          </DsButton>
          <DsButton
            variant="ghost"
            size="sm"
            aria-pressed={hunk.status === 'rejected'}
            disabled={disabled}
            onClick={(event) => {
              event.stopPropagation();
              onFocusHunk(hunk.id);
              setIsEditing(false);
              onDecision(hunk.id, 'rejected');
            }}
            className={cn(
              'px-2 text-xs',
              hunk.status === 'rejected' && 'bg-muted font-medium text-foreground',
            )}
          >
            <X size={13} className="mr-1" />
            {t('forms:ai_hunk_review.reject_hunk', '拒绝')}
          </DsButton>
          <DsButton
            variant="ghost"
            size="sm"
            aria-pressed={hunk.status === 'tweaked' || isEditing}
            disabled={disabled}
            onClick={(event) => {
              event.stopPropagation();
              handleOpenTweak();
            }}
            className={cn(
              'px-2 text-xs',
              (hunk.status === 'tweaked' || isEditing) && 'bg-muted font-medium text-foreground',
            )}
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
        <div
          className="border-t border-border/35 bg-muted/20 p-2.5"
          onClick={(event) => event.stopPropagation()}
        >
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
            <DsButton variant="ghost" size="sm" disabled={disabled} onClick={handleCancelTweak} className="px-2 text-xs">
              {t('forms:ai_hunk_review.cancel_tweak', '取消')}
            </DsButton>
            <DsButton size="sm" disabled={disabled} onClick={handleConfirmTweak} className="px-2 text-xs">
              <Check size={13} className="mr-1" />
              {t('forms:ai_hunk_review.confirm_tweak', '确认微调')}
            </DsButton>
          </div>
        </div>
      )}
    </div>
  );
}

function applyPersistedHunkDecisions(
  basePlan: HunkDocumentPlan,
  persisted?: readonly PersistedHunkDecision[],
): HunkDocumentPlan {
  if (!persisted || persisted.length === 0 || basePlan.hunks.length === 0) {
    return basePlan;
  }
  let next = basePlan;
  for (const item of persisted) {
    if (item.status !== 'pending') {
      next = updateHunkDecision(next, item.id, item.status, item.tweakedText);
    }
  }
  return next;
}

function serializeHunkDecisions(plan: HunkDocumentPlan): PersistedHunkDecision[] {
  return plan.hunks
    .filter((hunk) => hunk.status !== 'pending')
    .map((hunk) => ({
      id: hunk.id,
      status: hunk.status,
      ...(hunk.status === 'tweaked' && hunk.tweakedText !== undefined
        ? { tweakedText: hunk.tweakedText }
        : {}),
    }));
}

/**
 * AI 编辑建议 diff 面板。
 *
 * 平铺无框内联审阅条带（与纸面同宽 .notes-column，单条紧凑工具栏），
 * 消除多层套娃卡片、重复按钮与隐藏第 2 个 Milkdown 编辑器实例。
 */
export function AIDiffPanel({
  state,
  noteTitle,
  onAccept,
  onReject,
  onSuspend,
  onCopy,
  onApplyComposedContent,
  onHunkDecisionsChange,
  onViewModeChange,
  latestCheckpoint,
  onRollbackCheckpoint,
  review,
  onDecideGroup,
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
  const revision = useMemo(() => ({
    requestId: request?.requestId,
    originalContent,
    proposedContent,
    generation: review?.generation,
  }), [request?.requestId, originalContent, proposedContent, review?.generation]);

  const basePlan = useMemo(() => buildHunkDocumentPlan(diffLines, {
    original: originalContent,
    proposed: proposedContent,
  }), [revision]);

  const hydratedInitialPlan = useMemo(
    () => applyPersistedHunkDecisions(basePlan, review?.hunkDecisions),
    [basePlan, review?.hunkDecisions],
  );

  const defaultModeForSession = useMemo<'hunks' | 'official'>(() => {
    if (!hasOfficialReview) return 'hunks';
    if (review?.viewMode === 'official' || review?.viewMode === 'hunks') {
      return review.viewMode;
    }
    if (
      (review?.findings?.length ?? 0) > 0
      || Boolean(review?.conflict)
      || (review?.decisions.length ?? 0) > 0
      || Boolean(review?.retryDecision)
      || basePlan.hunks.length === 0
    ) {
      return 'official';
    }
    if (!onScopeChange && !onDecideGroup && !onCopy && !noteTitle && !review?.hunkDecisions?.length) {
      return 'official';
    }
    return 'hunks';
  }, [
    hasOfficialReview,
    review?.viewMode,
    review?.findings?.length,
    review?.conflict,
    review?.decisions.length,
    review?.retryDecision,
    review?.hunkDecisions?.length,
    basePlan.hunks.length,
    onScopeChange,
    onDecideGroup,
    onCopy,
    noteTitle,
  ]);

  const [localViewMode, setLocalViewMode] = useState<'hunks' | 'official' | null>(null);
  const effectiveViewMode: 'hunks' | 'official' = !hasOfficialReview
    ? 'hunks'
    : (review?.viewMode ?? localViewMode ?? defaultModeForSession);

  const switchViewMode = useCallback((mode: 'hunks' | 'official') => {
    setLocalViewMode(mode);
    onViewModeChange?.(mode);
  }, [onViewModeChange]);

  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [hunkState, setHunkState] = useState(() => ({
    revision,
    plan: hydratedInitialPlan,
    cardRevision: 0,
  }));
  if (hunkState.revision !== revision) {
    setHunkState({
      revision,
      plan: hydratedInitialPlan,
      cardRevision: hunkState.cardRevision + 1,
    });
  }
  const hunkPlan = hunkState.revision === revision ? hunkState.plan : hydratedInitialPlan;

  const totalHunks = hunkPlan.hunks.length;
  const [activeHunkId, setActiveHunkId] = useState(0);
  const clampedActiveHunkId = totalHunks > 0
    ? Math.min(Math.max(0, activeHunkId), totalHunks - 1)
    : 0;
  const cardRefs = useRef<Map<number, HTMLDivElement>>(new Map());

  const scrollHunkIntoView = useCallback((hunkId: number) => {
    const el = cardRefs.current.get(hunkId);
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'nearest' });
    }
  }, []);

  const commitHunkPlan = useCallback((
    updater: HunkDocumentPlan | ((prev: HunkDocumentPlan) => HunkDocumentPlan),
    notifySession = true,
  ) => {
    setHunkState((prev) => {
      const currentPlan = prev.revision === revision ? prev.plan : hydratedInitialPlan;
      const nextPlan = typeof updater === 'function' ? updater(currentPlan) : updater;
      if (notifySession && nextPlan !== currentPlan) {
        onHunkDecisionsChange?.(serializeHunkDecisions(nextPlan));
      }
      return { ...prev, revision, plan: nextPlan };
    });
  }, [revision, hydratedInitialPlan, onHunkDecisionsChange]);

  const handleHunkDecision = useCallback(
    (hunkId: number, decision: HunkDecisionState, tweakedText?: string) => {
      commitHunkPlan((prev) => updateHunkDecision(prev, hunkId, decision, tweakedText));
    },
    [commitHunkPlan],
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

    if (
      total > 0
      && onApplyComposedContent
      && (effectiveViewMode === 'hunks' || hasCustomHunkDecisions || !review?.decisions.length)
    ) {
      const acceptedPlan = acceptAllPendingHunks(hunkPlan);
      commitHunkPlan(acceptedPlan);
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
    commitHunkPlan,
    effectiveViewMode,
    finalizeComposedMarkdown,
    hunkPlan,
    isApplying,
    onAccept,
    onApplyComposedContent,
    onReject,
    onReviewError,
    readOnly,
    review?.decisions.length,
    review?.retryDecision,
  ]);

  const hasActiveCheckpoint = Boolean(latestCheckpoint && !latestCheckpoint.stale);

  const handleRevertAll = useCallback(() => {
    if (isApplying || readOnly) return;
    commitHunkPlan(basePlan);
    if (hasActiveCheckpoint && onRollbackCheckpoint) {
      void (async () => {
        try { await onRollbackCheckpoint(); }
        catch (error) { onReviewError?.(error); }
      })();
      return;
    }
    onReject();
  }, [basePlan, commitHunkPlan, isApplying, readOnly, hasActiveCheckpoint, onReject, onRollbackCheckpoint, onReviewError]);

  const operationLabels: Record<CanvasEditOperation, string> = {
    append: t('aiDiff.operation_append'),
    replace: t('aiDiff.operation_replace'),
    set: t('aiDiff.operation_set'),
  };

  const acceptShortcutLabel = isMacOS() ? '⌘↵' : 'Ctrl+Enter';

  useEffect(() => {
    if (!request || suspendShortcuts) return;
    return registerBackHandler(() => {
      if (isApplying) return true;
      onSuspend();
      return true;
    }, BACK_PRIORITY.overlay);
  }, [request, suspendShortcuts, isApplying, onSuspend]);

  const handleKeyDown = useCallback(
    (e: KeyboardEvent) => {
      const activeEl = document.activeElement as HTMLElement | null;
      const activeTag = activeEl?.tagName;
      const inEditableControl =
        activeTag === 'TEXTAREA'
        || activeTag === 'INPUT'
        || activeTag === 'SELECT'
        || activeEl?.isContentEditable === true;

      if (activeTag === 'TEXTAREA' && e.key === 'Enter' && !e.metaKey && !e.ctrlKey && !e.altKey) {
        return;
      }
      if (
        e.isComposing
        || e.keyCode === 229
        || isApplying
        || !isReviewShortcut(e)
        || suspendShortcuts
        || canHandleShortcut?.() === false
      ) {
        return;
      }
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
        if (readOnly) return;
        e.preventDefault();
        handleAcceptAll();
        return;
      }
      if (effectiveViewMode === 'hunks' && totalHunks > 0) {
        const isPrevJump =
          (e.altKey && !e.metaKey && !e.ctrlKey && e.key === 'ArrowUp')
          || (!inEditableControl && !e.metaKey && !e.ctrlKey && !e.altKey && e.key === '[');
        const isNextJump =
          (e.altKey && !e.metaKey && !e.ctrlKey && e.key === 'ArrowDown')
          || (!inEditableControl && !e.metaKey && !e.ctrlKey && !e.altKey && e.key === ']');

        if (isPrevJump) {
          e.preventDefault();
          const prevId = (clampedActiveHunkId - 1 + totalHunks) % totalHunks;
          setActiveHunkId(prevId);
          scrollHunkIntoView(prevId);
          return;
        }
        if (isNextJump) {
          e.preventDefault();
          const nextId = (clampedActiveHunkId + 1) % totalHunks;
          setActiveHunkId(nextId);
          scrollHunkIntoView(nextId);
          return;
        }
        if (e.key === 'Enter' && e.altKey && !e.metaKey && !e.ctrlKey) {
          if (readOnly) return;
          e.preventDefault();
          const updated = updateHunkDecision(hunkPlan, clampedActiveHunkId, 'accepted');
          commitHunkPlan(updated);
          for (let step = 1; step <= totalHunks; step += 1) {
            const candidateIdx = (clampedActiveHunkId + step) % totalHunks;
            if (updated.hunks[candidateIdx]?.status === 'pending') {
              setActiveHunkId(candidateIdx);
              scrollHunkIntoView(candidateIdx);
              break;
            }
          }
          return;
        }
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onSuspend();
      }
    },
    [
      clampedActiveHunkId,
      commitHunkPlan,
      effectiveViewMode,
      handleAcceptAll,
      hunkPlan,
      isApplying,
      onSuspend,
      readOnly,
      scrollHunkIntoView,
      suspendShortcuts,
      totalHunks,
      canHandleShortcut,
    ],
  );

  useEffect(() => {
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [handleKeyDown]);

  const hasChanges = diffLines.some((line) => line.type !== 'unchanged');
  const addedCount = diffLines.filter((line) => line.type === 'added').length;
  const removedCount = diffLines.filter((line) => line.type === 'removed').length;
  const resolvedHunks = hunkPlan.hunks.filter((h) => h.status !== 'pending').length;
  const showRevertLabel = totalHunks > 0 || hasActiveCheckpoint;

  if (!request) return null;

  return (
    <section
      aria-label={t('aiDiff.title')}
      className={cn(
        '@container notes-ai-diff-inline relative z-20 flex max-h-[min(45vh,420px)] flex-shrink-0 flex-col',
        'border-b border-[var(--notes-hairline,hsl(var(--border)/0.6))] bg-muted/20 ui-drop-in',
        className,
      )}
    >
      {/* 单条紧凑顶栏（@container 分屏自适应，零套娃外框、零重复按钮） */}
      <div className="flex-shrink-0 border-b border-[var(--notes-hairline,hsl(var(--border)/0.5))] bg-background/65">
        <div className="notes-column flex min-h-10 items-center justify-between gap-2 py-1">
          <div className="flex min-w-0 flex-1 items-center gap-2 text-xs">
            <Robot size={15} className="flex-shrink-0 text-primary" aria-hidden="true" />
            <h3 className="shrink-0 font-medium text-foreground">{t('aiDiff.title')}</h3>
            {totalHunks > 0 && effectiveViewMode === 'hunks' && (
              <span
                data-testid="ai-diff-hunk-counter"
                className="flex-shrink-0 rounded-full bg-muted px-2 py-0.5 font-mono text-xs tabular-nums text-muted-foreground"
              >
                {resolvedHunks} / {totalHunks}
              </span>
            )}
            {noteTitle?.trim() && (
              <span
                data-testid="ai-diff-target-note"
                className="min-w-0 truncate text-muted-foreground"
                title={noteTitle.trim()}
              >
                {noteTitle.trim()}
              </span>
            )}
            <span className="hidden shrink-0 text-muted-foreground @[560px]:inline">
              {operationLabels[request.operation]}
            </span>
            {hasChanges && (
              <span className="hidden flex-shrink-0 font-mono tabular-nums @[400px]:inline">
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
                className="px-2.5 text-xs text-muted-foreground hover:text-[hsl(var(--destructive))]"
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
                className="px-2.5 text-xs text-muted-foreground hover:text-[hsl(var(--destructive))]"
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
              className="px-2.5 text-xs"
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
                  className="text-muted-foreground hover:text-foreground"
                >
                  <DotsThree size={16} weight="bold" aria-hidden="true" />
                </DsButton>
              </PopoverTrigger>
              <PopoverContent align="end" sideOffset={4} className="w-60 p-2 text-xs">
                <div className="flex flex-col gap-1">
                  {hasOfficialReview && totalHunks > 0 && (
                    <div className="mb-1 flex items-center gap-1 rounded-md bg-muted/60 p-0.5">
                      <DsButton
                        variant="ghost"
                        size="sm"
                        aria-pressed={effectiveViewMode === 'hunks'}
                        onClick={() => switchViewMode('hunks')}
                        className={cn(
                          'flex-1 text-xs',
                          effectiveViewMode === 'hunks' && 'bg-background font-medium text-foreground',
                        )}
                      >
                        {t('notes:aiDiff.mode_hunks', '逐段审阅')}
                      </DsButton>
                      <DsButton
                        variant="ghost"
                        size="sm"
                        aria-pressed={effectiveViewMode === 'official'}
                        onClick={() => switchViewMode('official')}
                        className={cn(
                          'flex-1 text-xs',
                          effectiveViewMode === 'official' && 'bg-background font-medium text-foreground',
                        )}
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
                      className="w-full justify-start gap-2 px-2 text-xs"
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
                    className="w-full justify-start gap-2 px-2 text-xs"
                  >
                    {t('aiDiff.suspend', '收起')}
                  </DsButton>
                  {hasActiveCheckpoint && (
                    <DsButton
                      variant="ghost"
                      size="sm"
                      disabled={isApplying}
                      onClick={() => {
                        setMoreMenuOpen(false);
                        onReject();
                      }}
                      className="w-full justify-start gap-2 px-2 text-xs text-[hsl(var(--destructive))]"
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
          <p role="alert" className="notes-column py-1.5 text-xs text-destructive break-words">
            {review.error}
          </p>
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        <div className="notes-column py-1.5">
          {effectiveViewMode === 'official' && hasOfficialReview && review && onReviewDecision && onReviewReady && onReviewError ? (
            <OfficialDiffReview
              review={review}
              onReviewDecision={onReviewDecision}
              onReviewReady={onReviewReady}
              onReviewError={onReviewError}
            />
          ) : totalHunks > 0 ? (
            <div className="flex flex-col divide-y divide-border/35">
              {hunkPlan.hunks.map((hunk) => (
                <HunkReviewCard
                  key={`${hunkState.cardRevision}:${hunk.id}`}
                  hunk={hunk}
                  totalHunks={totalHunks}
                  isActive={hunk.id === clampedActiveHunkId}
                  disabled={isApplying || readOnly}
                  onFocusHunk={setActiveHunkId}
                  onDecision={handleHunkDecision}
                  cardRef={(node) => {
                    if (node) cardRefs.current.set(hunk.id, node);
                    else cardRefs.current.delete(hunk.id);
                  }}
                />
              ))}
            </div>
          ) : diffLines.length === 0 ? (
            <div className="p-4 text-center text-sm text-muted-foreground">
              {t('aiDiff.no_changes')}
            </div>
          ) : (
            <DiffHunksView lines={diffLines} />
          )}
        </div>
      </div>
    </section>
  );
}

export default AIDiffPanel;
