import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { dstu } from '@/dstu';
import { threeWayMergeMarkdown, type ThreeWayMergeResult } from '../noteThreeWayMerge';
import { computeDiffLines, type DiffLine } from './useAIEditState';

/**
 * 保存冲突上下文。mineContent 在事件到达时同步快照自 contentRef
 * （事件派发早于发起方的强制远端刷新，此刻编辑器里仍是用户版本）；
 * serverContent 为发起方随事件带来的远端胜出版本（旧发起方无此字段时
 * 「对比」降级为 dstu.getContent 拉取磁盘最新内容）；
 * baseContent 为可选的共同祖先快照（存在时可自动计算无损三路合并候选）。
 */
export interface NoteConflictAction {
  restoreMine: () => void;
  mineContent: string;
  serverContent?: string;
  baseContent?: string;
  applyMerged?: (mergedContent: string) => void;
}

export type ConflictRemoteStatus = 'idle' | 'loading' | 'error';

export interface ConflictDiffStats {
  added: number;
  removed: number;
}

export interface UseNoteConflictOptions {
  noteId?: string;
  noteIdRef: React.RefObject<string | null>;
  contentRef: React.RefObject<string>;
  isUnmountedRef: React.RefObject<boolean>;
  /** 可选：共同祖先快照引用（支持直接传字符串或按 noteId 存储的 Map，如 lastSavedMapRef） */
  baseContentRef?: React.RefObject<string | ReadonlyMap<string, string> | null>;
  onConflictDetected?: () => void;
  onConflictResolved?: () => void;
  onApplyMerged?: (mergedContent: string, noteId: string) => void;
}

export interface UseNoteConflictResult {
  conflictAction: NoteConflictAction | null;
  conflictDiffOpen: boolean;
  setConflictDiffOpen: React.Dispatch<React.SetStateAction<boolean>>;
  conflictRemoteFetched: string | null;
  conflictRemoteStatus: ConflictRemoteStatus;
  conflictDiffRegionId: string;
  conflictDiffLines: DiffLine[] | null;
  conflictDiffStats: ConflictDiffStats | null;
  /** 当存在共同 base 快照且远端版本已就绪时的完整三路合并结果 */
  conflictMergeResult: ThreeWayMergeResult | null;
  /** 当三路合并无冲突（status === 'clean'）时的无损合并正文候选 */
  conflictMergedCandidate: string | null;
  /** 基于外部显式传入的共同祖先快照按需计算当前冲突的三路合并结果 */
  computeThreeWayMerge: (baseContent: string) => ThreeWayMergeResult | null;
  fetchConflictRemote: () => Promise<void>;
  resolveConflict: (
    mode: 'mine' | 'remote' | 'merged',
    action: { restoreMine: () => void; applyMerged?: (mergedContent: string) => void },
    mergedContent?: string,
  ) => void;
}

export function useNoteConflict({
  noteId,
  noteIdRef,
  contentRef,
  isUnmountedRef,
  baseContentRef,
  onConflictDetected,
  onConflictResolved,
  onApplyMerged,
}: UseNoteConflictOptions): UseNoteConflictResult {
  const [conflictAction, setConflictAction] = useState<NoteConflictAction | null>(null);
  /** 冲突「对比」内联 diff 区展开态（grid-rows 0fr→1fr） */
  const [conflictDiffOpen, setConflictDiffOpen] = useState(false);
  /** 降级拉取到的远端内容（payload 无 serverContent 时） */
  const [conflictRemoteFetched, setConflictRemoteFetched] = useState<string | null>(null);
  const [conflictRemoteStatus, setConflictRemoteStatus] = useState<ConflictRemoteStatus>('idle');
  const conflictDiffRegionId = useId();

  const onConflictDetectedRef = useRef(onConflictDetected);
  onConflictDetectedRef.current = onConflictDetected;
  const onConflictResolvedRef = useRef(onConflictResolved);
  onConflictResolvedRef.current = onConflictResolved;
  const onApplyMergedRef = useRef(onApplyMerged);
  onApplyMergedRef.current = onApplyMerged;

  useEffect(() => {
    const onConflict = (event: Event) => {
      const detail = (
        event as CustomEvent<{
          noteId?: string;
          restoreMine?: () => void;
          /** 可选：发起方携带的完整本地冲突草稿（长文档分窗下包含未展开尾部，避免截断） */
          mineContent?: string;
          /** 可选：发起方随事件带来的远端胜出版本（向后兼容旧发起方） */
          serverContent?: string;
          /** 可选：发起方携带的共同基线版本（用于三路合并） */
          baseContent?: string;
          /** 可选：发起方提供的合并结果写回回调 */
          applyMerged?: (mergedContent: string) => void;
        }>
      ).detail;
      const activeNoteId = noteIdRef.current;
      if (!detail?.restoreMine || !activeNoteId || detail.noteId !== activeNoteId) return;
      let fallbackBase: string | undefined;
      const rawBaseSource = baseContentRef?.current;
      if (typeof rawBaseSource === 'string') {
        fallbackBase = rawBaseSource;
      } else if (rawBaseSource instanceof Map) {
        fallbackBase = rawBaseSource.get(activeNoteId);
      }
      const resolvedBase =
        typeof detail.baseContent === 'string' ? detail.baseContent : fallbackBase;
      const resolvedMine =
        typeof detail.mineContent === 'string' ? detail.mineContent : contentRef.current;
      setConflictAction({
        restoreMine: detail.restoreMine,
        // 优先使用宿主分窗合成的全文快照；未提供时回退至当前编辑器内容。
        mineContent: resolvedMine,
        serverContent: typeof detail.serverContent === 'string' ? detail.serverContent : undefined,
        ...(typeof resolvedBase === 'string' ? { baseContent: resolvedBase } : {}),
        ...(typeof detail.applyMerged === 'function' ? { applyMerged: detail.applyMerged } : {}),
      });
      setConflictDiffOpen(false);
      setConflictRemoteFetched(null);
      setConflictRemoteStatus('idle');
      onConflictDetectedRef.current?.();
    };
    window.addEventListener('notes:content-conflict', onConflict);
    return () => window.removeEventListener('notes:content-conflict', onConflict);
  }, [noteIdRef, contentRef, baseContentRef]);

  // 切换笔记时清掉上一篇的冲突横幅/对比区，避免旧笔记的 restoreMine 挂在新笔记上。
  useEffect(() => {
    setConflictAction(null);
    setConflictDiffOpen(false);
    setConflictRemoteFetched(null);
    setConflictRemoteStatus('idle');
  }, [noteId]);

  /** 兼容旧发起方：payload 无 serverContent 时按需拉取磁盘最新版本 */
  const fetchConflictRemote = useCallback(async () => {
    const targetNoteId = noteIdRef.current;
    if (!targetNoteId) return;
    setConflictRemoteStatus('loading');
    const result = await dstu.getContent(`/${targetNoteId}`);
    if (isUnmountedRef.current || targetNoteId !== noteIdRef.current) return;
    if (result.ok && typeof result.value === 'string') {
      setConflictRemoteFetched(result.value);
      setConflictRemoteStatus('idle');
    } else {
      setConflictRemoteStatus('error');
    }
  }, [noteIdRef, isUnmountedRef]);

  // 「对比」首次展开且 payload 未携带远端内容时触发降级拉取
  useEffect(() => {
    if (!conflictDiffOpen || !conflictAction) return;
    if (conflictAction.serverContent !== undefined || conflictRemoteFetched !== null) return;
    if (conflictRemoteStatus !== 'idle') return;
    void fetchConflictRemote();
  }, [conflictDiffOpen, conflictAction, conflictRemoteFetched, conflictRemoteStatus, fetchConflictRemote]);

  const conflictRemoteContent = conflictAction
    ? (conflictAction.serverContent ?? conflictRemoteFetched)
    : null;

  // 方向：远端（当前编辑器内容）→ 我的版本。
  // + 行 = 我的版本独有、− 行 = 远端独有，与「恢复我的版本」将应用的变化一致。
  const conflictDiffLines = useMemo(() => {
    if (!conflictAction || conflictRemoteContent == null) return null;
    return computeDiffLines(conflictRemoteContent, conflictAction.mineContent);
  }, [conflictAction, conflictRemoteContent]);

  const conflictDiffStats = useMemo<ConflictDiffStats | null>(() => {
    if (!conflictDiffLines) return null;
    return {
      added: conflictDiffLines.filter((line) => line.type === 'added').length,
      removed: conflictDiffLines.filter((line) => line.type === 'removed').length,
    };
  }, [conflictDiffLines]);

  const conflictMergeResult = useMemo<ThreeWayMergeResult | null>(() => {
    if (!conflictAction || conflictRemoteContent == null) return null;
    if (typeof conflictAction.baseContent !== 'string') return null;
    return threeWayMergeMarkdown(
      conflictAction.baseContent,
      conflictAction.mineContent,
      conflictRemoteContent,
    );
  }, [conflictAction, conflictRemoteContent]);

  const conflictMergedCandidate =
    conflictMergeResult?.status === 'clean' ? conflictMergeResult.merged : null;

  const computeThreeWayMerge = useCallback(
    (baseContent: string): ThreeWayMergeResult | null => {
      if (!conflictAction || conflictRemoteContent == null) return null;
      return threeWayMergeMarkdown(baseContent, conflictAction.mineContent, conflictRemoteContent);
    },
    [conflictAction, conflictRemoteContent],
  );

  /** 冲突行动收尾：清横幅/对比区，按模式执行恢复我的版本、保留远端或应用无损三路合并 */
  const resolveConflict = useCallback(
    (
      mode: 'mine' | 'remote' | 'merged',
      action: { restoreMine: () => void; applyMerged?: (mergedContent: string) => void },
      mergedContent?: string,
    ) => {
      const resolvedMerged = mergedContent ?? conflictMergedCandidate ?? undefined;
      const targetNoteId = noteIdRef.current;
      setConflictAction(null);
      setConflictDiffOpen(false);
      setConflictRemoteFetched(null);
      setConflictRemoteStatus('idle');
      onConflictResolvedRef.current?.();
      if (mode === 'mine') {
        action.restoreMine();
        return;
      }
      if (mode === 'merged' && typeof resolvedMerged === 'string') {
        if (action.applyMerged) {
          action.applyMerged(resolvedMerged);
        } else if (targetNoteId && onApplyMergedRef.current) {
          onApplyMergedRef.current(resolvedMerged, targetNoteId);
        } else if (targetNoteId) {
          window.dispatchEvent(
            new CustomEvent('notes:external-updated', {
              detail: { noteId: targetNoteId, content: resolvedMerged, force: true },
            }),
          );
          window.dispatchEvent(
            new CustomEvent('notes:request-save', {
              detail: { noteId: targetNoteId, content: resolvedMerged },
            }),
          );
        }
      }
    },
    [conflictMergedCandidate, noteIdRef],
  );

  return {
    conflictAction,
    conflictDiffOpen,
    setConflictDiffOpen,
    conflictRemoteFetched,
    conflictRemoteStatus,
    conflictDiffRegionId,
    conflictDiffLines,
    conflictDiffStats,
    conflictMergeResult,
    conflictMergedCandidate,
    computeThreeWayMerge,
    fetchConflictRemote,
    resolveConflict,
  };
}
