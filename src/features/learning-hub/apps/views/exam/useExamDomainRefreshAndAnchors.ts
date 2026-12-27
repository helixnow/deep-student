import { useState, useEffect, useCallback, useRef, useMemo, type MutableRefObject, type RefObject } from 'react';
import { debugLog } from '@/debug-panel/debugMasterSwitch';
import { getAppKernel } from '@/ui-kernel/bootstrap';
import {
  isQbankAgentModifyPayload,
  useQbankAgentDiffStore,
} from '@/stores/qbankAgentDiffStore';
import { addTypedEventListener } from '@/events';
import { collectDomainEntityIds } from '@/events/domainEntityIds';
import { QBANK_FOCUS_EVENT } from '@/events/examQuestionFocus';
import { isQbankInlineEditorActive, QBANK_REFRESH_EVENT, type QbankFocusEventDetail } from '@/events/qbank';
import { agentFlash, agentFlashMany } from '@/shared/utils/agentFlash';
import type { PracticeMode, Question } from '@/api/questionBankApi';
import type { GradingMode } from '@/api/practiceApi';
import {
  createQuestionRevealSequencer,
  extractQuestionIdFromAnchor,
} from '../examQuestionInterop';
import type { ViewMode } from './ExamViewPrimitives';

// qbank:refresh can also come from local imports, including events with no detail.
// Keep only what the view uses instead of rebuilding a workbench domain event.
interface RefreshBatch {
  ids: Set<string>;
  latest?: { ids: string[]; runId?: string };
  agentModified: boolean;
  agentRunId?: string;
}

export interface UseExamDomainRefreshAndAnchorsOptions {
  sessionId: string;
  nodePath?: string;
  isActive?: boolean;
  focusScopeId?: string;
  viewMode: ViewMode;
  gradingMode: GradingMode;
  questions: Question[];
  questionsRef: RefObject<Question[]>;
  practiceQuestions: Question[];
  currentIndex: number;
  navigate: (index: number) => void;
  requestViewMode: (mode: ViewMode, afterViewChange?: () => void, changesPractice?: boolean) => boolean;
  setBrowseQuestionId: (questionId: string | null) => void;
  setGroupPracticeIds: (ids: string[] | null) => void;
  setStorePracticeMode: (mode: PracticeMode) => void;
  refreshQuestionsAndStats: () => Promise<void>;
  handleOpenQuestion: (questionId: string) => void;
  draftStateRef: RefObject<{ examId: string; dirty: boolean }>;
  flushPendingQbankRefreshRef: MutableRefObject<(() => void) | null>;
  batchNavigateRef: RefObject<((target: number | string) => Promise<void>) | null>;
  agentFlashRootRef: RefObject<HTMLDivElement | null>;
}

/**
 * 题库域刷新去抖、Agent diff 协调、语义锚点跳转（AppKernel anchors + DSTU_FOCUS_QBANK）
 * 与 `QBANK_FOCUS_EVENT` 处理。
 */
export function useExamDomainRefreshAndAnchors({
  sessionId,
  nodePath,
  isActive,
  focusScopeId,
  viewMode,
  gradingMode,
  questions,
  questionsRef,
  practiceQuestions,
  currentIndex,
  navigate,
  requestViewMode,
  setBrowseQuestionId,
  setGroupPracticeIds,
  setStorePracticeMode,
  refreshQuestionsAndStats,
  handleOpenQuestion,
  draftStateRef,
  flushPendingQbankRefreshRef,
  batchNavigateRef,
  agentFlashRootRef,
}: UseExamDomainRefreshAndAnchorsOptions) {
  // A domain refresh may arrive while an inline editor has focus elsewhere.
  // Keep the latest request until the editor reports that its draft is clean.
  const pendingQbankRefreshRef = useRef<RefreshBatch | null>(null);
  // 域刷新去抖队列：批量变更会连发多个 qbank:refresh，合并为一次刷新。
  // 放 ref 而非 effect 局部变量：监听 effect 依赖频繁变化会重建，队列必须存活
  const qbankRefreshDebounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const queuedRefreshRef = useRef<RefreshBatch | null>(null);
  const pendingAgentReconcileRef = useRef(false);
  const [agentRefreshTick, setAgentRefreshTick] = useState(0);
  const revealSequencerRef = useRef(createQuestionRevealSequencer());
  const pendingAnchorRevealRef = useRef<{
    questionId: string;
    pulse: boolean;
    token: number;
  } | null>(null);
  // 行内编辑聚焦时的 800ms 延迟重试 timer：同样必须跨 effect 重建存活，
  // 否则 deps（questions 等）一变就取消，被延迟的刷新会静默丢失
  const qbankDeferredEditorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Clear both queues on session change or unmount, never on listener re-registration.
  useEffect(() => () => {
    pendingQbankRefreshRef.current = null;
    queuedRefreshRef.current = null;
    pendingAgentReconcileRef.current = false;
    pendingAnchorRevealRef.current = null;
    revealSequencerRef.current.cancel();
    if (qbankRefreshDebounceTimerRef.current) {
      clearTimeout(qbankRefreshDebounceTimerRef.current);
      qbankRefreshDebounceTimerRef.current = null;
    }
    if (qbankDeferredEditorTimerRef.current) {
      clearTimeout(qbankDeferredEditorTimerRef.current);
      qbankDeferredEditorTimerRef.current = null;
    }
  }, [sessionId, flushPendingQbankRefreshRef]);

  /**
   * ACR R1-15：消费 qbankDriver 派发的域刷新 / 聚焦事件。
   * - 刷新：未保存草稿时保留最后一次刷新，避免新的 question 对象重置行内表单
   * - 聚焦：打开对应题目并 flash
   */
  useEffect(() => {
    const runLocalRefresh = (batch: RefreshBatch, afterDraft = false) => {
      const currentDraft = draftStateRef.current;
      if (currentDraft.examId === sessionId && currentDraft.dirty) {
        pendingQbankRefreshRef.current = batch;
        return;
      }

      if (isQbankInlineEditorActive()) {
        if (qbankDeferredEditorTimerRef.current) {
          clearTimeout(qbankDeferredEditorTimerRef.current);
        }
        qbankDeferredEditorTimerRef.current = setTimeout(() => {
          qbankDeferredEditorTimerRef.current = null;
          runLocalRefresh(batch, afterDraft);
        }, 800);
        return;
      }

      // A deferred local refresh keeps the latest request. Agent diffs need the whole batch.
      const ids = afterDraft && !batch.agentModified ? batch.latest?.ids ?? [] : [...batch.ids];
      if (batch.agentModified) {
        useQbankAgentDiffStore.getState().stageBeforeRefresh(
          sessionId, questionsRef.current, ids, batch.agentRunId ?? batch.latest?.runId,
        );
      }

      void refreshQuestionsAndStats()
        .then(() => {
          if (batch.agentModified) {
            pendingAgentReconcileRef.current = true;
            setAgentRefreshTick((tick) => tick + 1);
          }
          const scope = agentFlashRootRef.current;
          if (scope) agentFlashMany('exam', ids, { scope });
        })
        .catch((err: unknown) => {
          debugLog.warn('[ExamContentView] qbank://changed refresh failed:', err);
        });
    };

    const flushPendingRefresh = () => {
      const pending = pendingQbankRefreshRef.current;
      if (!pending) return;
      pendingQbankRefreshRef.current = null;
      runLocalRefresh(pending, true);
    };
    flushPendingQbankRefreshRef.current = flushPendingRefresh;

    const onRefresh = (detail: Record<string, unknown> | null) => {
      const batch: RefreshBatch = queuedRefreshRef.current ?? { ids: new Set(), agentModified: false };
      queuedRefreshRef.current = batch;
      if (detail) {
        const ids = collectDomainEntityIds(detail);
        const runId = typeof detail.runId === 'string' ? detail.runId : undefined;
        const latestIds = Array.isArray(detail.entityIds) && detail.entityIds.length ? detail.entityIds : ids;
        batch.latest = { ids: latestIds, runId };
        for (const id of ids) batch.ids.add(id);
        if (isQbankAgentModifyPayload(detail)) {
          batch.agentModified = true;
          if (runId) batch.agentRunId = runId;
          useQbankAgentDiffStore.getState().stageBeforeRefresh(sessionId, questionsRef.current, ids, runId);
        }
      }
      if (qbankRefreshDebounceTimerRef.current) {
        clearTimeout(qbankRefreshDebounceTimerRef.current);
      }
      qbankRefreshDebounceTimerRef.current = setTimeout(() => {
        qbankRefreshDebounceTimerRef.current = null;
        queuedRefreshRef.current = null;
        runLocalRefresh(batch);
      }, 200);
    };

    const onFocus = (detail: QbankFocusEventDetail & { groupId?: string; browseOnly?: boolean }) => {
      if (detail?.targetScopeId && detail.targetScopeId !== focusScopeId) return;
      if (detail?.targetResourceId && detail.targetResourceId !== sessionId) return;
      const questionId = detail?.questionId;
      if (questionId && detail.browseOnly) {
        if (!questions.some(question => question.id === questionId)) return;
        requestViewMode('browse', () => {
          setBrowseQuestionId(questionId);
          detail.acknowledge?.({ handled: true, previousQuestionId: questions[currentIndex]?.id ?? null });
        });
        return;
      }
      if (questionId && viewMode === 'practice' && gradingMode === 'on_submit' && batchNavigateRef.current) {
        void batchNavigateRef.current(questionId)
          .then(() => detail.acknowledge?.({ handled: true, previousQuestionId: questions[currentIndex]?.id ?? null }))
          .catch(() => detail.acknowledge?.({ handled: false, previousQuestionId: null }));
        return;
      }
      // issue 491：题组深链定位到组内第一题（组内顺序由后端 group_position 保证）
      const groupId = detail?.groupId;
      if (!questionId && !groupId) return;
      const index = questionId
        ? questions.findIndex((question) => question.id === questionId)
        : questions.findIndex((question) => question.groupId === groupId);
      const handled = index >= 0 && requestViewMode('practice', () => navigate(index));
      const previousQuestionId = questions[currentIndex]?.id ?? null;
      const resolvedQuestionId = index >= 0 ? questions[index].id : questionId;
      if (handled && resolvedQuestionId) {
        agentFlash('exam', resolvedQuestionId, { scope: agentFlashRootRef.current });
      }
      detail.acknowledge?.({ handled, previousQuestionId });
    };

    const stopRefresh = addTypedEventListener(QBANK_REFRESH_EVENT, onRefresh);
    const stopFocus = addTypedEventListener(QBANK_FOCUS_EVENT, onFocus);
    return () => {
      stopRefresh();
      stopFocus();
      if (flushPendingQbankRefreshRef.current === flushPendingRefresh) {
        flushPendingQbankRefreshRef.current = null;
      }
    };
  }, [
    agentFlashRootRef,
    batchNavigateRef,
    currentIndex,
    draftStateRef,
    flushPendingQbankRefreshRef,
    focusScopeId,
    gradingMode,
    navigate,
    questions,
    questionsRef,
    refreshQuestionsAndStats,
    requestViewMode,
    sessionId,
    setBrowseQuestionId,
    viewMode,
  ]);

  // Reconcile staged Agent snapshots after React commits the refreshed `questions` array.
  useEffect(() => {
    if (!pendingAgentReconcileRef.current) return;
    pendingAgentReconcileRef.current = false;
    useQbankAgentDiffStore.getState().reconcileAfterRefresh(sessionId, questions);
  }, [agentRefreshTick, questions, sessionId]);

  const interopIds = useMemo(() => {
    const raw = [sessionId, nodePath].filter(
      (val): val is string => typeof val === 'string' && val.trim().length > 0,
    );
    return Array.from(new Set(raw));
  }, [sessionId, nodePath]);
  const interopKey = interopIds.join('\u0000');

  const findQuestionEntityElement = useCallback((questionId: string): HTMLElement | null => {
    const scope = agentFlashRootRef.current;
    if (!scope || !questionId) return null;
    const targetAttr = `exam:${questionId}`;
    const candidates = scope.querySelectorAll<HTMLElement>('[data-agent-entity]');
    for (const el of candidates) {
      if (el.getAttribute('data-agent-entity') === targetAttr) {
        return el;
      }
    }
    return null;
  }, [agentFlashRootRef]);

  const revealQuestionInView = useCallback(
    (questionId: string | null, pulse: boolean, token: number): boolean => {
      if (!revealSequencerRef.current.isCurrent(token)) return false;
      if (!questionId) return true;

      const list = questionsRef.current;
      const index = list.findIndex((q) => q.id === questionId);
      if (index < 0) {
        return false;
      }

      const targetQuestion = list[index]!;
      const existingRow = findQuestionEntityElement(questionId);

      if (viewMode === 'list' || (viewMode === 'review' && targetQuestion.status === 'review')) {
        navigate(index);
        if (existingRow) {
          existingRow.scrollIntoView?.({ block: 'center', behavior: 'auto' });
        }
      } else if (viewMode === 'browse') {
        setBrowseQuestionId(questionId);
        navigate(index);
      } else if (viewMode === 'practice') {
        if (gradingMode === 'on_submit' && batchNavigateRef.current) {
          void batchNavigateRef.current(questionId).catch(() => undefined);
        } else {
          if (!practiceQuestions.some((q) => q.id === questionId)) {
            setGroupPracticeIds(null);
            setStorePracticeMode('sequential');
          }
          navigate(index);
        }
      } else {
        requestViewMode('browse', () => {
          if (!revealSequencerRef.current.isCurrent(token)) return;
          setBrowseQuestionId(questionId);
          navigate(index);
        });
      }

      if (pulse) {
        agentFlash('exam', questionId, { scope: agentFlashRootRef.current });
        if (!existingRow && typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
          window.requestAnimationFrame(() => {
            if (!revealSequencerRef.current.isCurrent(token)) return;
            const mountedRow = findQuestionEntityElement(questionId);
            if (mountedRow) {
              mountedRow.scrollIntoView?.({ block: 'center', behavior: 'auto' });
            }
            agentFlash('exam', questionId, { scope: agentFlashRootRef.current });
          });
        }
      }

      return true;
    },
    [
      agentFlashRootRef,
      batchNavigateRef,
      findQuestionEntityElement,
      gradingMode,
      navigate,
      practiceQuestions,
      questionsRef,
      requestViewMode,
      setBrowseQuestionId,
      setGroupPracticeIds,
      setStorePracticeMode,
      viewMode,
    ],
  );

  const handleFocusQuestionById = useCallback(
    (questionId: string) => {
      const token = revealSequencerRef.current.next();
      if (!revealQuestionInView(questionId, true, token)) {
        handleOpenQuestion(questionId);
      }
    },
    [handleOpenQuestion, revealQuestionInView],
  );

  useEffect(() => {
    if (interopIds.length === 0) return;
    const idSet = new Set(interopIds);
    const kernel = getAppKernel();

    const computeMatchQuality = (resourceId: string, aliasResourceId?: string) => {
      const matches =
        idSet.has(resourceId) ||
        (aliasResourceId !== undefined && idSet.has(aliasResourceId));
      if (!matches) return false as const;
      const active = typeof document !== 'undefined' ? document.activeElement : null;
      if ((active && agentFlashRootRef.current?.contains(active)) || isActive === true) {
        return 'exact-focused' as const;
      }
      return 'exact-mounted' as const;
    };

    const handleAnchorReveal = (questionId: string | null, pulse: boolean) => {
      const token = revealSequencerRef.current.next();
      if (revealQuestionInView(questionId, pulse, token)) {
        pendingAnchorRevealRef.current = null;
        return true;
      }
      if (questionId && questionsRef.current.length === 0) {
        pendingAnchorRevealRef.current = { questionId, pulse, token };
        return true;
      }
      return false;
    };

    const disposeQbank = kernel.anchors.registerAnchorRevealHandler('qbank', {
      canHandle: (anchor) => computeMatchQuality(anchor.resourceId, anchor.aliasResourceId),
      reveal: (anchor, ctx) => handleAnchorReveal(extractQuestionIdFromAnchor(anchor), ctx.pulse),
    });

    const disposeCustom = kernel.anchors.registerAnchorRevealHandler('custom', {
      canHandle: (anchor) => {
        if (anchor.namespace !== 'exam' && anchor.namespace !== 'qbank') return false;
        return computeMatchQuality(anchor.resourceId, anchor.aliasResourceId);
      },
      reveal: (anchor, ctx) => handleAnchorReveal(extractQuestionIdFromAnchor(anchor), ctx.pulse),
    });

    return () => {
      disposeQbank();
      disposeCustom();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- interopKey summarizes interopIds stably
  }, [interopKey, isActive, revealQuestionInView]);

  useEffect(() => {
    const pending = pendingAnchorRevealRef.current;
    if (!pending || questions.length === 0) return;
    pendingAnchorRevealRef.current = null;
    revealQuestionInView(pending.questionId, pending.pulse, pending.token);
  }, [questions, revealQuestionInView]);

  useEffect(() => {
    if (interopIds.length === 0) return;
    const idSet = new Set(interopIds);
    return addTypedEventListener<{ bankId?: string; questionId?: string; splitIfClosed?: boolean }>('DSTU_FOCUS_QBANK', detail => {
      if (!detail?.bankId || !idSet.has(detail.bankId)) return;
      const token = revealSequencerRef.current.next();
      const targetId = detail.questionId?.trim() || null;
      if (!revealQuestionInView(targetId, true, token) && targetId && questionsRef.current.length === 0) {
        pendingAnchorRevealRef.current = { questionId: targetId, pulse: true, token };
      }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- interopKey summarizes interopIds stably
  }, [interopKey, revealQuestionInView]);

  return {
    handleFocusQuestionById,
  };
}
