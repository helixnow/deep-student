import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { listen } from '@tauri-apps/api/event';
import { invoke } from '@tauri-apps/api/core';
import { useTranslation } from 'react-i18next';
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  BookmarkSimple,
  Check,
  CircleNotch,
  Eraser,
  ListNumbers,
  PaperPlaneRight,
  ArrowClockwise,
  PencilSimple,
  NotePencil,
  Star,
  WarningCircle,
  X,
  Keyboard,
} from '@phosphor-icons/react';
import {
  practiceApi,
  newPracticeId,
  isAnswered,
  type CreatePracticeRequest,
  type PracticeDraft,
  type PracticeAttempt,
  type PracticeResult,
} from '@/api/practiceApi';
import { convertToApiQuestion } from '@/hooks/useQuestionBankSession';
import {
  isAnswerQuestionImage,
  isSubjectiveQuestionType,
  normalizeQuestionImageRole,
  parseImageAnswerEnvelope,
} from '@/api/questionBankApi';
import { isMobileHost, offerSavedPractice } from './practiceViewportHandoff';
import { PracticeAnswerInput } from './PracticeAnswerInput';
import { onLearningSync } from '@/events/learningSync';
import { matchesPracticeSource } from '@/services/practice/practiceSource';
import { saveQuestionMetadata } from '@/services/practice/questionMetadata';
import { DsButton } from '@/components/ui/DsButton';
import { AppSelect } from '@/components/ui/app-menu';
import { coarseHitClassFor28 } from '@/components/ui/coarseHit';
import {
  DsDialog,
  DsDialogHeader,
  DsDialogTitle,
  DsDialogBody,
  DsDialogFooter,
} from '@/components/ui/DsDialog';
import { ScrollArea } from '@/components/ui/shad/ScrollArea';
import { MarkdownRenderer } from '@/features/chat/components/renderers';
import { QuestionMaterialView } from '@/components/QuestionMaterialView';
import { ImageAnswerDisplay } from '@/components/question-types/AnswerImageStrip';
import { QuestionImagesSection } from '@/components/question-bank/QuestionImages';
import { loadQuestionImageUrls } from '@/components/questionImageLoader';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { copyTextToClipboard } from '@/utils/clipboardUtils';
import { getErrorMessage } from '@/utils/errorUtils';
import { useFocusTrap } from '@/hooks/useFocusTrap';
import { formatTime } from '@/utils/formatUtils';
import { isImeComposing } from '@/utils/keyboard';
import { cn } from '@/utils/cn';
import { Z_INDEX } from '@/config/zIndex';
import { isKeyEventFromOtherModal } from '@/utils/modalKeyGuard';
import { registerBackHandler, BACK_PRIORITY } from '@/app/navigation/androidBackCoordinator';
import { setPracticeRuntime } from './practiceRuntime';
import { readUngradedDraft, removeUngradedDraft, saveUngradedDraft } from './ungradedDraft';
import { formatAnswerMathMarkdown, practiceAnswerText } from './practiceAnswerText';
import {
  normalizePracticeFeedbackMarkdown,
  parsePracticeManualOverride,
} from './practiceFeedbackMarkdown';
import { paperAnswer } from './paperDocument';
import { GradingDiagnosticsView } from './GradingDiagnosticsView';
import { QuestionExplanation } from './QuestionExplanation';
import { QuestionFollowUpBar } from './QuestionFollowUpBar';
import { usePracticeShortcuts, type PracticeShortcutOptions } from './usePracticeShortcuts';
import { PracticeShortcutHints } from './PracticeShortcutHints';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { registerEventEntries, useEventRegistry } from '@/hooks/useEventRegistry';
import { useMobileSubviewChrome } from '@/components/layout';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/shad/Popover';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/shad/Tooltip';

function hasAnswer(raw: string | undefined): boolean {
  if (!isAnswered(raw)) return false;
  const envelope = parseImageAnswerEnvelope(raw);
  return envelope ? envelope.images.length > 0 || isAnswered(envelope.text) : true;
}

function matchesDraft(result: PracticeAttempt | null, draft: PracticeDraft): result is PracticeAttempt {
  return Boolean(result?.submitted_at && result.id === draft.id &&
    result.scope_id === draft.scope_id && result.created_at === draft.created_at);
}

async function openPractice(source: string | CreatePracticeRequest): Promise<PracticeDraft | PracticeAttempt> {
  const request = typeof source === 'string' ? undefined : source;
  const id = typeof source === 'string' ? source : source.id;
  try {
    return request ? await practiceApi.create(request) : await practiceApi.getDraft(id);
  } catch (error) {
    // A lost creation reply can leave a running clock, or even an already submitted paper.
    if (request) {
      const stored = await practiceApi.getDraft(id).catch(() => null);
      if (stored?.id === id && stored.scope_id === request.scope_id) return stored;
    }
    const completed = await practiceApi.getAttempt(id).catch(() => null);
    if (completed?.submitted_at && completed.id === id && (!request || completed.scope_id === request.scope_id)) {
      return completed;
    }
    throw error;
  }
}

async function savePracticeSnapshot(snapshot: PracticeDraft): Promise<PracticeDraft> {
  try {
    return await practiceApi.save(snapshot);
  } catch (error) {
    // The host may have committed this write before losing the reply. Never
    // adopt another window's revision just to make the next save succeed.
    const stored = await practiceApi.getDraft(snapshot.id).catch(() => null);
    if (stored?.id === snapshot.id && stored.scope_id === snapshot.scope_id &&
        stored.created_at === snapshot.created_at && stored.revision === snapshot.revision + 1 &&
        stored.current_index === snapshot.current_index && stored.elapsed_seconds === snapshot.elapsed_seconds &&
        stored.marked_ids.length === snapshot.marked_ids.length &&
        stored.marked_ids.every((id, index) => id === snapshot.marked_ids[index]) &&
        Object.keys(stored.answers).length === Object.keys(snapshot.answers).length &&
        Object.entries(snapshot.answers).every(([id, answer]) => stored.answers[id] === answer)) {
      return stored;
    }
    throw error;
  }
}

function asPracticeQuestion(current: PracticeDraft['questions'][number]) {
  return convertToApiQuestion({
    ...current,
    options: current.options ?? [],
    answer: current.answer ?? '',
    explanation: current.explanation ?? '',
    difficulty: current.difficulty ?? 'medium',
    user_answer: '',
    user_note: '',
    is_correct: null,
    last_attempt_at: null,
    images: current.images ?? [],
  });
}

export type ClassifiedAttemptStatus =
  | 'correct'
  | 'partial'
  | 'wrong'
  | 'unanswered'
  | 'pending'
  | 'failed';

/** 统一判题结果口径：确保顶部统计、运行态摘要、答题卡角标、筛选下拉与判定横幅 100% 一致，绝不把 partial 误标为红 × 或重复计入错题 */
export function classifyAttemptResult(
  result?: Pick<PracticeResult, 'status' | 'is_correct'>,
): ClassifiedAttemptStatus {
  if (!result) return 'pending';
  if (result.status === 'partial') return 'partial';
  if (result.status === 'unanswered') return 'unanswered';
  if (result.status === 'pending') return 'pending';
  if (result.status === 'failed' || result.status === 'needs_review') return 'failed';
  if (result.status === 'correct' || result.is_correct === true) return 'correct';
  if (result.status === 'incorrect' || result.is_correct === false) return 'wrong';
  return 'pending';
}

interface LocalOverrideMeta {
  score: number;
  status: PracticeResult['status'];
  originalScore: number | null;
  originalStatus: PracticeResult['status'] | null;
}

const FEEDBACK_TABLE_CLASSES =
  '[&_table]:w-full [&_table]:table-auto [&_table]:border-collapse [&_table]:text-xs [&_th]:whitespace-nowrap [&_th]:border [&_th]:border-border/60 [&_th]:bg-muted/40 [&_th]:px-2.5 [&_th]:py-1.5 [&_th]:text-left [&_th]:font-semibold [&_td]:border [&_td]:border-border/50 [&_td]:px-2.5 [&_td]:py-1.5 [&_td]:align-top [&_td]:break-words [&_td:first-child]:min-w-[5.5rem] [&_tr:nth-child(even)_td]:bg-muted/15';

export interface BatchPracticeWorkspaceProps {
  request?: CreatePracticeRequest;
  /** Only an active question-bank host can resume a saved draft after a viewport switch. */
  viewportScope?: string;
  resumeReady?: Promise<boolean>;
  practiceId?: string;
  submitted?: boolean;
  onBack: () => void;
  /** 外层宿主（如错题重做弹窗）已承载返回/关闭入口时隐藏重复返回键 */
  hideBackButton?: boolean;
  onChanged?: () => void;
  onFlushReady?: (flush: (() => Promise<void>) | null) => void;
  onDirtyChange?: (dirty: boolean) => void;
  onNavigateReady?: (navigate: ((target: number | string) => Promise<void>) | null) => void;
  isActive?: boolean;
  readOnly?: boolean;
}

export default function BatchPracticeWorkspace({
  request,
  viewportScope,
  resumeReady,
  practiceId,
  submitted,
  onBack,
  hideBackButton = false,
  onChanged,
  onFlushReady,
  onDirtyChange,
  onNavigateReady,
  isActive,
  readOnly = false,
}: BatchPracticeWorkspaceProps) {
  const { t } = useTranslation('practice');
  const { isSmallScreen } = useBreakpoint();
  const rootRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const [draft, setDraft] = useState<PracticeDraft | null>(null);
  const draftRef = useRef<PracticeDraft | null>(null);
  const [attempt, setAttempt] = useState<PracticeAttempt | null>(null);
  const surfaceId = useRef<string>();
  surfaceId.current = draft?.id ?? attempt?.id;
  const [ungraded, setUngraded] = useState<{ index: number; answer: string }[]>([]);
  const [locallySaved, setLocallySaved] = useState(false);
  const [localSaveError, setLocalSaveError] = useState(false);
  const hasUnsavedEdits = ungraded.length > 0 && !locallySaved;
  const [ungradedOpen, setUngradedOpen] = useState(false);
  const pendingExit = useRef<((confirmed: boolean) => void) | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [saveState, setSaveState] = useState<'saved' | 'dirty' | 'saving' | 'error'>('saved');
  const [sheetOpen, setSheetOpen] = useState(false);
  const stageRef = useRef<HTMLDivElement>(null);
  const questionRef = useRef<HTMLDivElement>(null);
  const answerRef = useRef<HTMLFieldSetElement>(null);
  const readingOffset = useRef(0);
  const [jumpTarget, setJumpTarget] = useState<'answer' | 'prompt' | null>(null);
  const [sheetInline, setSheetInline] = useState(false);
  const drawerOpen = sheetOpen && !sheetInline;
  const returnFocus = useRef<HTMLElement | null>(null);
  const drawerRef = useFocusTrap<HTMLElement>(drawerOpen && isActive !== false, { restoreFocus: false });
  useEffect(() => {
    const background = rootRef.current;
    if (!background || !drawerOpen || isActive === false) return;
    // 窄窗答题卡覆盖整个练习区。宽屏的并排答题卡则继续允许操作题目。
    background.inert = true;
    return () => { background.inert = false; };
  }, [drawerOpen, isActive]);
  useEffect(() => {
    if (!sheetOpen || isActive === false) return;
    const question = questionRef.current;
    return () => {
      const target = returnFocus.current;
      returnFocus.current = null;
      // 并排答题卡关闭时保留题目输入焦点。若焦点随题号一起消失，则还给入口。
      if (target?.isConnected && (target === question || document.activeElement === document.body)) {
        target.focus({ preventScroll: true });
      }
    };
  }, [sheetOpen, isActive]);
  const toggleSheet = useCallback((event: React.MouseEvent<HTMLButtonElement>) => {
    // Safari 不一定在点击时聚焦按钮。记录实际触发处，包括移动端外层工具栏。
    event.currentTarget.focus({ preventScroll: true });
    returnFocus.current = event.currentTarget;
    setSheetInline((stageRef.current?.clientWidth ?? 0) >= 900);
    setSheetOpen(open => !open);
  }, []);
  useEffect(() => {
    const stage = stageRef.current;
    if (!sheetOpen || !stage || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry.contentRect.width > 0) setSheetInline(entry.contentRect.width >= 900);
    });
    observer.observe(stage);
    return () => observer.disconnect();
  }, [sheetOpen]);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [navigating, setNavigating] = useState(false);
  const navigatingRef = useRef(false);
  const favoriteRef = useRef(false);
  const uploadingRef = useRef(false);
  const [index, setIndex] = useState(0);
  const [filter, setFilter] = useState('all');
  const [revealed, setRevealed] = useState<{ attempt: string; question: string } | null>(null);
  const [tick, setTick] = useState(Date.now());
  const [sourceLookup, setSourceLookup] = useState<{
    questionId: string;
    value: PracticeDraft['questions'][number] | null | 'failed';
  }>();
  const [overrideOpen, setOverrideOpen] = useState(false);
  const [overrideScoreInput, setOverrideScoreInput] = useState('100');
  const overrideScore = Number(overrideScoreInput);
  const validScore = overrideScoreInput.trim() !== '' && Number.isInteger(overrideScore)
    && overrideScore >= 0 && overrideScore <= 100;
  const scoreHintId = React.useId();
  const [localOverrideMeta, setLocalOverrideMeta] = useState<Record<string, LocalOverrideMeta>>({});
  const [gradingCompleteBanner, setGradingCompleteBanner] = useState<{
    attemptId: string;
    message: string;
  } | null>(null);
  const runtimeKey = useRef(newPracticeId());
  const [images, setImages] = useState<Record<string, string>>({});
  const dirtyRef = useRef(false);
  const changeRef = useRef(0);
  const saveRef = useRef<Promise<void> | null>(null);
  const submitRef = useRef<string | null>(null);
  const busyRef = useRef(false);
  busyRef.current = busy;
  const attemptMutationVersionRef = useRef(0);
  const suppressCompletionToastRef = useRef(false);
  const prevGradingSnapshotRef = useRef<{
    attemptId: string;
    pendingCount: number;
  } | null>(null);
  const mounted = useRef(true);
  const activeHost = useRef(isActive);
  activeHost.current = isActive;
  const callbackRef = useRef(onChanged);
  callbackRef.current = onChanged;
  const dirtyCallbackRef = useRef(onDirtyChange);
  dirtyCallbackRef.current = onDirtyChange;
  useEffect(() => {
    onDirtyChange?.(saveState !== 'saved' || uploading || hasUnsavedEdits);
  }, [onDirtyChange, saveState, uploading, hasUnsavedEdits]);

  const showAttempt = useCallback((result: PracticeAttempt) => {
    const local = draftRef.current;
    if (!mounted.current || local?.id !== result.id) return;
    // 已交卷后以实际判分为准。只保留与答卷不同的本地答案，切题或计时变更无需提示。
    const edits = dirtyRef.current ? result.questions.flatMap((item, index) => {
      const answer = local.answers[item.id] ?? '';
      const submittedAnswer = result.answers[item.id] ?? '';
      return answer !== submittedAnswer && (hasAnswer(answer) || hasAnswer(submittedAnswer))
        ? [{ index, answer }]
        : [];
    }) : [];
    const stored = readUngradedDraft(result);
    setUngraded([...edits, ...stored.filter(row => !edits.some(edit => edit.index === row.index))]);
    setLocallySaved(!edits.length && stored.length > 0);
    dirtyRef.current = false;
    draftRef.current = null;
    // A notification or a resume read can arrive before the IPC reply.
    saveRef.current = null;
    navigatingRef.current = false;
    setNavigating(false);
    if (submitRef.current === result.id) {
      submitRef.current = null;
      setBusy(false);
    }
    setDraft(null);
    setAttempt(result);
    setSaveState('saved');
    dirtyCallbackRef.current?.(edits.length > 0);
    setIndex(0);
    setFilter('all');
    setError(null);
    setSubmitError(null);
    setConfirmOpen(false);
    setSheetOpen(false);
    callbackRef.current?.();
  }, []);

  const flush = useCallback(async (): Promise<void> => {
    if (uploadingRef.current) throw new Error(t('batch.uploading'));
    if (saveRef.current) {
      await saveRef.current;
      if (dirtyRef.current) return flush();
      return;
    }
    const work = async () => {
      while (dirtyRef.current && draftRef.current) {
        const snapshot = draftRef.current;
        const generation = changeRef.current;
        if (mounted.current) setSaveState('saving');
        try {
          const saved = await savePracticeSnapshot(snapshot);
          if (draftRef.current?.id !== snapshot.id) return;
          draftRef.current = {
            ...draftRef.current,
            revision: saved.revision,
            updated_at: saved.updated_at,
          };
          dirtyRef.current = changeRef.current !== generation;
          if (mounted.current) {
            dirtyCallbackRef.current?.(dirtyRef.current);
            setDraft(draftRef.current);
            setSaveState(dirtyRef.current ? 'dirty' : 'saved');
            setError(null);
          }
        } catch (error) {
          // Another window or the deadline task may already have submitted.
          // Keep any divergent local answers alongside the official result.
          if (draftRef.current?.id !== snapshot.id || !mounted.current) throw error;
          const completed = await practiceApi.getAttempt(snapshot.id).catch(() => null);
          if (draftRef.current?.id !== snapshot.id || !mounted.current) throw error;
          if (matchesDraft(completed, snapshot)) {
            if (!uploadingRef.current) {
              showAttempt(completed);
              return;
            }
            // The timeout handler reconciles again when the last upload finishes.
            if (snapshot.deadline && Date.parse(snapshot.deadline) <= Date.now()) return;
          }
          setSaveState('error');
          setError(getErrorMessage(error));
          throw error;
        }
      }
    };
    const promise = work();
    saveRef.current = promise;
    try {
      await promise;
    } finally {
      if (saveRef.current === promise) saveRef.current = null;
    }
  }, [showAttempt, t]);

  const closeUngraded = useCallback((confirmed = false) => {
    const resolve = pendingExit.current;
    pendingExit.current = null;
    setUngradedOpen(false);
    resolve?.(confirmed);
  }, []);

  const flushForExit = useCallback(async () => {
    const draftId = draftRef.current?.id;
    await flush();
    // 刚从过期草稿切换到正式成绩，先让用户看到提交结果。
    if (draftId !== draftRef.current?.id || !mounted.current) return false;
    if (!hasUnsavedEdits) return true;
    if (pendingExit.current) return false;
    return new Promise<boolean>(resolve => {
      pendingExit.current = resolve;
      setUngradedOpen(true);
    });
  }, [flush, hasUnsavedEdits]);

  useEffect(() => {
    mounted.current = true;
    const sourceMobile = isMobileHost();
    onFlushReady?.(async () => {
      if (submitRef.current || busyRef.current || navigatingRef.current) throw new Error(t('batch.busy'));
      if (!await flushForExit()) throw new Error(t('batch.unsavedAfterSubmit'));
      dirtyCallbackRef.current?.(false);
    });
    return () => {
      mounted.current = false;
      pendingExit.current?.(false);
      pendingExit.current = null;
      onFlushReady?.(null);
      // A timer tick alone marks a draft dirty. Hand off the existing flush,
      // so the replacement host cannot read an older answer or index.
      const loaded = draftRef.current;
      const ready = flush().then(() => true, () => false);
      if (viewportScope && !readOnly && activeHost.current !== false && loaded && !uploadingRef.current
          && !navigatingRef.current && !submitRef.current && !busyRef.current) {
        offerSavedPractice(viewportScope, loaded.id, sourceMobile, ready);
      }
    };
  }, [flush, flushForExit, onFlushReady, t, viewportScope, readOnly]);

  const installPaper = useCallback((paper: PracticeDraft | PracticeAttempt) => {
    const isResult = 'submitted_at' in paper;
    const result = isResult ? paper : null;
    const next = isResult ? null : paper;
    const restored = result && !readOnly ? readUngradedDraft(result) : [];
    draftRef.current = next;
    dirtyRef.current = false;
    changeRef.current = 0;
    setDraft(next);
    setTick(Date.now());
    setAttempt(result);
    setUngraded(restored);
    setLocallySaved(restored.length > 0);
    setFilter('all');
    setSheetOpen(false);
    setIndex(next?.current_index ?? 0);
    setSaveState('saved');
    setError(null);
  }, [readOnly]);

  const id = practiceId ?? request?.id;
  // A parent can rebuild the same request on each render. Only a changed identity should reload the paper.
  const launchRef = useRef({ request, t });
  launchRef.current = { request, t };
  useEffect(() => {
    const { request: initialRequest, t: translate } = launchRef.current;
    let cancelled = false;
    setLoading(true);
    setError(null);
    setSubmitError(null);
    setUngraded([]);
    setLocalSaveError(false);
    setLocallySaved(false);
    setUngradedOpen(false);
    setSheetOpen(false);
    const load = async () => {
      try {
        if (readOnly && !submitted) throw new Error(translate('batch.readOnly'));
        if (!id) throw new Error(translate('batch.noQuestions'));
        if (resumeReady) {
          if (!await resumeReady) throw new Error(translate('batch.save.error'));
          if (cancelled) return;
        }
        const paper = submitted ? await practiceApi.getAttempt(id) : await openPractice(initialRequest ?? id);
        if (!cancelled) installPaper(paper);
        void practiceApi.resumeGrading().catch(() => {});
      } catch (error) {
        if (!cancelled) setError(getErrorMessage(error));
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [id, submitted, installPaper, readOnly, resumeReady]);

  // Polls, notifications and the initial read can finish out of order. Accept a
  // successful response until a newer one lands, even with a slow polling loop.
  const attemptReads = useRef({ issued: 0, applied: 0 });
  const readAttempt = useCallback(async (attemptId: string) => {
    const version = attemptMutationVersionRef.current;
    const serial = ++attemptReads.current.issued;
    const current = () => version === attemptMutationVersionRef.current &&
      serial > attemptReads.current.applied && surfaceId.current === attemptId;
    try {
      const updated = await practiceApi.getAttempt(attemptId);
      if (!current() || updated?.id !== attemptId) return null;
      attemptReads.current.applied = serial;
      return updated;
    } catch (error) {
      if (!current()) return null;
      throw error;
    }
  }, []);

  // A deadline or another window can commit while this surface still has the
  // draft. A missing result is normal until submission, so keep any local error.
  const reconcileDraft = useCallback(async (draftId: string) => {
    const completed = await readAttempt(draftId).catch(() => null);
    const local = draftRef.current;
    if (local && !uploadingRef.current && matchesDraft(completed, local)) showAttempt(completed);
  }, [readAttempt, showAttempt]);

  const attemptId = attempt?.id;
  const draftId = draft?.id;
  useEffect(() => {
    if (!attemptId && !draftId) return;
    let stopped = false;
    const subscription = listen<string>('qbank-practice-updated', async (event) => {
      if (stopped || event.payload !== (attemptId ?? draftId)) return;
      if (!attemptId) return reconcileDraft(event.payload);
      try {
        const updated = await readAttempt(attemptId);
        if (!stopped && updated) {
          setAttempt(updated);
          callbackRef.current?.();
        }
      } catch (error) {
        if (!stopped) setError(getErrorMessage(error));
      }
    });
    // Reconcile after subscribing: a fast objective/AI result may have arrived
    // between the submit response and the listener registration.
    void subscription.then(async () => {
      if (stopped || !attemptId) return;
      const updated = await readAttempt(attemptId);
      if (!stopped && updated) {
        setAttempt(updated);
      }
    }).catch(() => {});
    return () => {
      stopped = true;
      void subscription.then((unlisten) => unlisten(), () => {});
    };
  }, [attemptId, draftId, readAttempt, reconcileDraft]);

  const suspend = useCallback(() => {
    void flush().catch(() => {});
  }, [flush]);
  const resume = useCallback(() => {
    const local = draftRef.current;
    if (!local || isActive === false || document.visibilityState === 'hidden') return;
    if (local.deadline) setTick(Date.now());
    // The event or even our own submit reply can be lost while suspended.
    void reconcileDraft(local.id);
  }, [isActive, reconcileDraft]);
  useEventRegistry([
    { target: 'window', type: 'pagehide', listener: suspend },
    { target: 'window', type: 'pageshow', listener: resume },
    { target: 'window', type: 'focus', listener: resume },
    {
      target: 'document', type: 'visibilitychange',
      listener: () => document.visibilityState === 'hidden' ? suspend() : resume(),
    },
  ], [resume, suspend]);
  const wasActive = useRef(isActive);
  useEffect(() => {
    if (wasActive.current !== isActive) {
      if (isActive === false) suspend();
      else resume();
      wasActive.current = isActive;
    }
  }, [isActive, resume, suspend]);

  useEffect(() => {
    if (!dirtyRef.current) return;
    const timer = setTimeout(() => void flush().catch(() => {}), 300);
    return () => clearTimeout(timer);
  }, [draft, flush]);

  const change = (patch: Partial<PracticeDraft>) => {
    if (!draftRef.current || submitRef.current || readOnly ||
      (draftRef.current.deadline && Date.parse(draftRef.current.deadline) <= Date.now())) return;
    const next = { ...draftRef.current, ...patch };
    draftRef.current = next;
    changeRef.current += 1;
    dirtyRef.current = true;
    setDraft(next);
    setSaveState('dirty');
  };

  useEffect(() => {
    if (!draft?.id) return;
    const timer = setInterval(() => {
      setTick(Date.now());
      if (
        isActive !== false &&
        document.visibilityState !== 'hidden' &&
        !draftRef.current?.deadline &&
        draftRef.current &&
        !submitRef.current
      ) {
        const next = { ...draftRef.current, elapsed_seconds: draftRef.current.elapsed_seconds + 1 };
        draftRef.current = next;
        // 计时不推进答案版本。写入中的新增秒数随下一次保存带上，避免慢写永远追赶秒表。
        if (!saveRef.current && !submitError) {
          dirtyRef.current = true;
          if (next.elapsed_seconds % 10 === 0) void flush().catch(() => {});
        }
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [draft?.id, isActive, flush, submitError]);

  const submit = useCallback(async () => {
    if (!draftRef.current || submitRef.current || navigatingRef.current || uploadingRef.current) return;
    const id = draftRef.current.id;
    submitRef.current = id;
    setBusy(true);
    setConfirmOpen(false);
    setSheetOpen(false);
    try {
      if (submitError) {
        // 上次可能只是响应丢失，或到期任务已交卷。未送达的本地答案不能被旧成绩覆盖。
        const existing = await practiceApi.getAttempt(id).catch(() => null);
        if (draftRef.current?.id !== id) return;
        if (matchesDraft(existing, draftRef.current)) {
          showAttempt(existing);
          return;
        }
      }
      const cleanEntries = Object.entries(draftRef.current.answers).filter(([, raw]) => hasAnswer(raw));
      if (cleanEntries.length !== Object.keys(draftRef.current.answers).length) {
        draftRef.current = {
          ...draftRef.current,
          answers: Object.fromEntries(cleanEntries),
        };
        changeRef.current += 1;
        dirtyRef.current = true;
        setDraft(draftRef.current);
      }
      await flush();
      const latest = draftRef.current;
      if (latest?.id !== id) return;
      showAttempt(await practiceApi.submit(id, latest.revision));
    } catch (error) {
      // The deadline task can commit before this surface flushes its last position.
      // Reconcile a clean draft; keep locally unsaved answers visible on conflict.
      if (draftRef.current?.id !== id) return;
      const completed = !dirtyRef.current
        ? await practiceApi.getAttempt(id).catch(() => null)
        : null;
      if (draftRef.current && matchesDraft(completed, draftRef.current)) showAttempt(completed);
      else if (draftRef.current?.id === id) setSubmitError(getErrorMessage(error));
    } finally {
      if (submitRef.current === id) {
        submitRef.current = null;
        setBusy(false);
      }
    }
  }, [flush, showAttempt, submitError]);
  const submitLatest = useRef(submit);
  submitLatest.current = submit;
  const expiredRef = useRef<string | null>(null);
  useEffect(() => {
    if (
      draft?.deadline &&
      Date.parse(draft.deadline) <= tick &&
      !uploading && !navigating && !navigatingRef.current &&
      expiredRef.current !== draft.id
    ) {
      expiredRef.current = draft.id;
      void submitLatest.current();
    }
  }, [draft?.id, draft?.deadline, tick, uploading, navigating]);

  const leave = useCallback(async () => {
    if (uploadingRef.current || busyRef.current || submitRef.current || navigatingRef.current) return;
    // 返回也是一次导航。同步占用切题已有的入口，涵盖系统返回与同一帧的重复点击。
    const draftId = draftRef.current?.id;
    navigatingRef.current = true;
    setNavigating(true);
    try {
      if (await flushForExit() && mounted.current) {
        dirtyCallbackRef.current?.(false);
        onBack();
      }
    } catch {
      /* Keep the unsaved answers visible. */
    } finally {
      if (draftRef.current?.id === draftId) {
        navigatingRef.current = false;
        if (mounted.current) setNavigating(false);
      }
    }
  }, [flushForExit, onBack]);
  useEffect(() => {
    if (isActive === false) return;
    return registerBackHandler(() => {
      if (ungradedOpen) closeUngraded();
      else if (sheetOpen) setSheetOpen(false);
      else if (confirmOpen) setConfirmOpen(false);
      else void leave();
      return true;
    }, sheetOpen ? BACK_PRIORITY.overlay : BACK_PRIORITY.view);
  }, [isActive, sheetOpen, confirmOpen, ungradedOpen, closeUngraded, leave]);

  useEventRegistry([{
    target: 'window',
    type: 'keydown',
    options: { capture: true },
    listener: event => {
      if (!sheetOpen || confirmOpen || isActive === false || !(event instanceof KeyboardEvent)
          || event.key !== 'Escape' || event.defaultPrevented || event.isComposing
          || (event.target instanceof HTMLInputElement && event.target.hasAttribute('data-practice-option'))
          || isKeyEventFromOtherModal(event, rootRef.current)
          || document.querySelector('[role="menu"][data-state="open"]')) return;
      event.preventDefault();
      setSheetOpen(false);
    },
  }], [sheetOpen, confirmOpen, isActive]);

  const questions = attempt?.questions ?? draft?.questions ?? [];
  const current = questions[index];
  const currentQuestionId = current?.id;
  const positionKey = draftId ? `qbank.practice.scroll.${draftId}` : null;
  React.useLayoutEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport || !currentQuestionId || loading) return;
    viewport.scrollTop = 0;
    if (!positionKey) return;
    // Keep just the current reading position in this tab. The draft owns the
    // answers and question index, so a different question always starts at top.
    const remember = () => {
      try {
        sessionStorage.setItem(positionKey, JSON.stringify({ questionId: currentQuestionId, top: viewport.scrollTop }));
      } catch { /* Never block saving answers on browser storage. */ }
    };
    const unsubscribe = registerEventEntries([{ target: 'window', type: 'pagehide', listener: remember }]);
    return () => {
      unsubscribe();
      remember();
    };
  }, [currentQuestionId, attempt?.id, positionKey, loading]);
  // The scroll area transfers the host offset into its viewport on mount.
  // Restore after that transfer, but capture the offset before DOM removal.
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport || !positionKey || !currentQuestionId || loading) return;
    try {
      const saved = JSON.parse(sessionStorage.getItem(positionKey) ?? 'null');
      if (saved?.questionId === currentQuestionId && Number.isFinite(saved.top)) viewport.scrollTop = saved.top;
    } catch { /* Storage is optional. */ }
  }, [currentQuestionId, positionKey, loading]);
  // Use the rendered layout, including shared materials and images. A CSV
  // prompt can contain an entire passage with the actual question at its end.
  useEffect(() => {
    const viewport = viewportRef.current;
    const answer = answerRef.current;
    readingOffset.current = 0;
    if (!viewport || !answer || !draftId || loading) {
      setJumpTarget(null);
      return;
    }
    let answerTop = 0;
    const updateTarget = () => {
      const height = viewport.clientHeight;
      const answerVisible = viewport.scrollTop + height >= answerTop + Math.min(answer.clientHeight, height / 3);
      setJumpTarget(!height || answerTop < height ? null : answerVisible ? 'prompt' : 'answer');
    };
    const measure = () => {
      answerTop = viewport.scrollTop + answer.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
      updateTarget();
    };
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(viewport);
    observer?.observe(answer);
    if (answer.parentElement) observer?.observe(answer.parentElement);
    viewport.addEventListener('scroll', updateTarget, { passive: true });
    return () => {
      observer?.disconnect();
      viewport.removeEventListener('scroll', updateTarget);
    };
  }, [currentQuestionId, draftId, loading]);
  const jumpWithinQuestion = () => {
    const viewport = viewportRef.current;
    const answer = answerRef.current;
    if (!viewport || !answer) return;
    if (jumpTarget === 'answer') {
      readingOffset.current = viewport.scrollTop;
      // Keep the final part of the prompt above the options.
      viewport.scrollTop += answer.getBoundingClientRect().top - viewport.getBoundingClientRect().top
        - viewport.clientHeight / 3;
      answer.focus({ preventScroll: true });
    } else {
      viewport.scrollTop = readingOffset.current;
      questionRef.current?.focus({ preventScroll: true });
    }
  };
  // Android can resize the answer viewport after focus, or move to another blank
  // with the IME already open. Scroll only this pane, never the app shell.
  React.useLayoutEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport || !draft?.id || attempt?.id || !isSmallScreen) return;
    const revealInput = () => {
      const input = document.activeElement;
      if (!(input instanceof HTMLInputElement || input instanceof HTMLTextAreaElement) || !viewport.contains(input)) return;
      const bounds = viewport.getBoundingClientRect();
      const field = input.getBoundingClientRect();
      const gap = 12;
      if (field.bottom > bounds.bottom - gap) viewport.scrollTop += field.bottom - bounds.bottom + gap;
      else if (field.top < bounds.top + gap) viewport.scrollTop += field.top - bounds.top - gap;
    };
    viewport.addEventListener('focusin', revealInput);
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(revealInput);
    observer?.observe(viewport);
    return () => {
      observer?.disconnect();
      viewport.removeEventListener('focusin', revealInput);
    };
  }, [draft?.id, attempt?.id, isSmallScreen]);
  const results = attempt?.results ?? [];
  const result = results.find((r) => r.question_id === current?.id);
  const question = useMemo(() => current ? asPracticeQuestion(current) : null, [current]);
  const sourceEnabled = !readOnly && result?.source_available !== false;
  const sourceId = sourceEnabled ? current?.id : undefined;
  const liveSource = sourceId && sourceLookup?.questionId === sourceId ? sourceLookup.value : undefined;
  const live = useMemo(() => {
    if (!current || !question || liveSource === undefined || liveSource === 'failed') return undefined;
    return matchesPracticeSource(question, current.exam_id, liveSource) ? liveSource : null;
  }, [current, question, liveSource]);
  const canAnalyze = Boolean(attempt && result?.source_available && live);
  const canFavorite = Boolean(live);
  const sourceRead = useRef(0);
  const activeSource = useRef(sourceId);
  activeSource.current = sourceId;
  const loadSource = useCallback(async (questionId: string) => {
    const request = ++sourceRead.current;
    try {
      const source = await invoke<PracticeDraft['questions'][number] | null>('qbank_get_question', { questionId });
      if (request !== sourceRead.current) return;
      setSourceLookup({ questionId, value: source ?? null });
    } catch (error) {
      if (request === sourceRead.current) setSourceLookup({ questionId, value: 'failed' });
      throw error;
    }
  }, []);
  useEffect(() => {
    setSourceLookup(undefined);
    if (sourceId) void loadSource(sourceId).catch(() => {});
    return () => { sourceRead.current += 1; };
  }, [sourceId, draft?.id, attempt?.id, loadSource]);
  const currentExamId = current?.exam_id ?? attempt?.scope_id;
  useEffect(() => {
    if (!attemptId || !sourceId) return;
    let disposed = false;
    let scheduled = false;
    const refreshLiveSource = () => {
      if (disposed || scheduled) return;
      scheduled = true;
      queueMicrotask(() => {
        scheduled = false;
        if (!disposed) void loadSource(sourceId).catch(() => {});
      });
    };
    const matchesExamScope = (eventExamId?: string | null) =>
      !eventExamId || !currentExamId || eventExamId === currentExamId;

    const stopLearningSync = onLearningSync(refreshLiveSource);
    const onLocalMistakesChanged = (event: Event) => {
      const detail = (event as CustomEvent<{ examId?: string | null; exam_id?: string | null } | null>).detail;
      if (matchesExamScope(detail?.examId ?? detail?.exam_id)) refreshLiveSource();
    };
    window.addEventListener('qbank:mistakes-changed', onLocalMistakesChanged);

    const unlistenQbankChanged = listen<{ exam_id?: string | null; examId?: string | null; reason?: string } | null>(
      'qbank://changed',
      (event) => {
        if (disposed) return;
        const payload = event.payload;
        if (matchesExamScope(payload?.exam_id ?? payload?.examId)) refreshLiveSource();
      },
    ).catch(() => undefined);

    return () => {
      disposed = true;
      stopLearningSync();
      window.removeEventListener('qbank:mistakes-changed', onLocalMistakesChanged);
      void unlistenQbankChanged.then((unlisten) => unlisten?.());
    };
  }, [attemptId, sourceId, currentExamId, loadSource]);
  const refreshExplanation = useCallback(async (questionId: string) => {
    if (activeSource.current !== questionId || !mounted.current) return;
    await loadSource(questionId);
    if (mounted.current) callbackRef.current?.();
  }, [loadSource]);
  useEffect(() => {
    setOverrideOpen(false);
    setRevealed(null);
  }, [current?.id, attempt?.id]);
  const hideSolution = result?.status === 'unanswered'
    && !(revealed && revealed.attempt === attempt?.id && revealed.question === current?.id);
  const canRevealAnswer = Boolean(attempt && !hideSolution);
  const currentImages = current?.images;
  const lastLoadedImageQuestionIdRef = useRef<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    const currentId = currentQuestionId ?? null;
    if (lastLoadedImageQuestionIdRef.current !== currentId) {
      lastLoadedImageQuestionIdRef.current = currentId;
      setImages({});
    }
    if (!currentImages) return;
    const targetImages = currentImages.filter((image) => {
      const role = normalizeQuestionImageRole(image.role);
      return role !== 'source' && (canRevealAnswer || role !== 'answer');
    });
    if (targetImages.length === 0) return;
    void loadQuestionImageUrls(targetImages).then((next) => {
      if (!cancelled) setImages(next);
    });
    return () => {
      cancelled = true;
    };
  }, [currentQuestionId, currentImages, canRevealAnswer]);
  const answers = attempt?.answers ?? draft?.answers ?? {};
  const hasAttemptAnswer = Boolean(
    attempt && current && (hasAnswer(answers[current.id]) || (result && result.status !== 'unanswered')),
  );
  const liveProgressReset = Boolean(
    attempt && hasAttemptAnswer && live && typeof live.attempt_count === 'number' && live.attempt_count === 0,
  );
  const marked = attempt?.marked_ids ?? draft?.marked_ids ?? [];
  const answeredCount = questions.filter((q) => hasAnswer(answers[q.id])).length;
  const unansweredCount = questions.length - answeredCount;
  const firstUnansweredIndex = questions.findIndex((q) => !hasAnswer(answers[q.id]));
  const correctCount = results.filter((r) => classifyAttemptResult(r) === 'correct').length;
  const partialCount = results.filter((r) => classifyAttemptResult(r) === 'partial').length;
  const wrongCount = results.filter((r) => classifyAttemptResult(r) === 'wrong').length;
  const unansweredResultCount = results.filter((r) => classifyAttemptResult(r) === 'unanswered').length;
  const aiGradingCount = results.filter((r) => classifyAttemptResult(r) === 'pending').length;
  const pendingCount = results.filter((r) => {
    const cls = classifyAttemptResult(r);
    return cls === 'pending' || cls === 'failed';
  }).length;
  const gradingProgress = pendingCount > 0
    ? t('batch.gradingProgress', { graded: results.length - pendingCount, total: results.length })
    : null;
  const hasPartialScores = partialCount > 0 || results.some(
    (r) => typeof r.score === 'number' && r.score > 0 && r.score < 100,
  );
  const totalEarnedScorePercent =
    results.length > 0
      ? Math.round(
          (results.reduce(
            (sum, r) =>
              sum +
              (typeof r.score === 'number'
                ? r.score / 100
                : r.status === 'correct' || r.is_correct === true
                  ? 1
                  : 0),
            0,
          ) /
            results.length) *
            100,
        )
      : 0;
  const fullCorrectRatePercent =
    results.length > 0 ? Math.round((correctCount / results.length) * 100) : 0;

  useEffect(() => {
    if (!attempt) {
      prevGradingSnapshotRef.current = null;
      suppressCompletionToastRef.current = false;
      setGradingCompleteBanner(null);
      return;
    }
    const prev = prevGradingSnapshotRef.current;
    prevGradingSnapshotRef.current = { attemptId: attempt.id, pendingCount };
    if (!prev || prev.attemptId !== attempt.id || aiGradingCount > 0) {
      setGradingCompleteBanner(null);
    } else if (prev.pendingCount > 0 && pendingCount === 0 && !suppressCompletionToastRef.current) {
      const message = t('batch.subjectiveGradingComplete', { to: totalEarnedScorePercent });
      setGradingCompleteBanner({ attemptId: attempt.id, message });
    }
    suppressCompletionToastRef.current = false;
  }, [attempt, pendingCount, aiGradingCount, totalEarnedScorePercent, t]);

  useEffect(() => {
    if (!attemptId || aiGradingCount === 0) return;
    let stopped = false;
    const pollId = setInterval(() => {
      void readAttempt(attemptId).then((updated) => {
        if (stopped || !updated) return;
        setAttempt((prev) => {
          if (!prev || prev.id !== updated.id) return prev;
          if (prev.status === updated.status && JSON.stringify(prev.results) === JSON.stringify(updated.results)) {
            return prev;
          }
          callbackRef.current?.();
          return updated;
        });
      }).catch(() => {});
    }, 1500);
    return () => {
      stopped = true;
      clearInterval(pollId);
    };
  }, [attemptId, aiGradingCount, readAttempt]);
  const matchesResultFilter = (r: PracticeResult | undefined, activeFilter: string): boolean => {
    if (activeFilter === 'all') return true;
    const cls = classifyAttemptResult(r);
    if (activeFilter === 'wrong') return cls === 'wrong';
    if (activeFilter === 'partial') return cls === 'partial';
    if (activeFilter === 'unanswered') return cls === 'unanswered';
    if (activeFilter === 'pending') return cls === 'pending' || cls === 'failed';
    return true;
  };
  const filteredIndices = questions.flatMap((q, i) => {
    const r = results.find((item) => item.question_id === q.id);
    return matchesResultFilter(r, filter) ? [i] : [];
  });
  const hasFilteredMatch = !attempt || filteredIndices.length > 0;
  const activeIndex = attempt
    ? (filteredIndices.includes(index) ? index : (filteredIndices[0] ?? -1))
    : index;
  const position = hasFilteredMatch ? filteredIndices.indexOf(activeIndex) : -1;
  const previousIndex = position > 0 ? filteredIndices[position - 1] : undefined;
  const nextIndex = position >= 0 ? filteredIndices[position + 1] : undefined;

  useEffect(() => {
    if (!attempt) return;
    if (filteredIndices.length > 0 && !filteredIndices.includes(index)) {
      setIndex(filteredIndices[0]!);
    }
  }, [attempt, filteredIndices, index]);
  const navigate = async (next: number) => {
    if (uploadingRef.current || busy || submitRef.current || navigatingRef.current ||
      next < 0 || next >= questions.length ||
      (draftRef.current?.deadline && Date.parse(draftRef.current.deadline) <= Date.now())) return false;
    navigatingRef.current = true;
    setNavigating(true);
    const draftId = draftRef.current?.id;
    try {
      if (draftRef.current) {
        change({ current_index: next });
        await flush();
      }
      if (submitRef.current || !mounted.current || (draftId && draftRef.current?.id !== draftId)) return false;
      if (attempt && filter !== 'all' && !filteredIndices.includes(next)) {
        setFilter('all');
      }
      setIndex(next);
      return true;
    } catch {
      // A deadline notification can replace the draft while the write is in flight.
      if (!mounted.current || draftRef.current?.id !== draftId) return false;
      // Failed navigation must not resume at a question the user never reached.
      if (draftRef.current) change({ current_index: index });
      setSaveState('error');
      return false;
    } finally {
      if (draftRef.current?.id === draftId) {
        navigatingRef.current = false;
        if (mounted.current) setNavigating(false);
      }
    }
  };
  const navigationRef = useRef(navigate);
  navigationRef.current = navigate;
  const questionsRef = useRef(questions);
  questionsRef.current = questions;
  const indexRef = useRef(index);
  indexRef.current = index;
  useEffect(() => {
    onNavigateReady?.(async (target) => {
      const next =
        typeof target === 'string'
          ? questionsRef.current.findIndex((q) => q.id === target)
          : indexRef.current + target;
      if (next < 0 || !await navigationRef.current(next)) throw new Error(t('batch.navigationFailed'));
    });
    return () => {
      onNavigateReady?.(null);
    };
  }, [onNavigateReady]);
  useEffect(() => {
    const session = attempt ?? draft;
    if (!session) return;
    const key = runtimeKey.current;
    setPracticeRuntime(key, {
      id: session.id,
      examId: session.scope_id,
      mode: session.mode,
      gradingMode: 'on_submit',
      questionCount: questions.length,
      answeredCount,
      currentQuestionId: current?.id ?? null,
      isSubmitted: Boolean(attempt),
      scoreSummary: attempt
        ? {
            correctCount,
            wrongCount,
            unansweredCount: unansweredResultCount,
            pendingCount,
          }
        : null,
    });
    return () => setPracticeRuntime(key, null);
  }, [attempt, draft, questions, answers, current?.id, results, correctCount, wrongCount, unansweredResultCount, pendingCount]);
  const elapsed = draft?.deadline
    ? Math.max(0, Math.ceil((Date.parse(draft.deadline) - tick) / 1000))
    : (draftRef.current?.elapsed_seconds ?? attempt?.elapsed_seconds ?? 0);
  const imageAnswer = parseImageAnswerEnvelope(answers[current?.id] ?? '');

  const changeAnswer = (value: string) => {
    const latest = draftRef.current;
    if (!latest || !current) return;
    change({
      answers: hasAnswer(value)
        ? { ...latest.answers, [current.id]: value }
        : Object.fromEntries(Object.entries(latest.answers).filter(([id]) => id !== current.id)),
    });
  };
  const toggleFavorite = async () => {
    if (!current || !question || !live || busy || favoriteRef.current) return;
    favoriteRef.current = true;
    setBusy(true);
    try {
      const { source, saved } = await saveQuestionMetadata(question, current.exam_id, { favorite: !live.is_favorite });
      if (mounted.current && activeSource.current === current.id) {
        sourceRead.current += 1;
        setSourceLookup({ questionId: current.id, value: source });
      }
      if (saved) callbackRef.current?.();
      else showGlobalNotification('error', t('exam_sheet:errors.toggle_favorite_failed'));
    } catch {
      showGlobalNotification('error', t('exam_sheet:errors.toggle_favorite_failed'));
    }
    finally { favoriteRef.current = false; setBusy(false); }
  };
  const atEnd = !!draft && nextIndex == null;
  const missingTarget = atEnd && firstUnansweredIndex !== index && firstUnansweredIndex >= 0
    ? firstUnansweredIndex : undefined;
  const advance = () => {
    if (nextIndex != null) void navigate(nextIndex);
    else if (missingTarget != null) void navigate(missingTarget);
    else if (draft) setConfirmOpen(true);
  };
  const shortcutOptions: PracticeShortcutOptions = {
    enabled: !isSmallScreen && isActive !== false && !loading && hasFilteredMatch && !!current && !busy && !uploading && !navigating && !confirmOpen && !ungradedOpen && !drawerOpen &&
      !(draft?.deadline && Date.parse(draft.deadline) <= tick),
    rootRef,
    optionKeys: question?.options?.map(option => option.key),
    primaryLabel: atEnd
      ? (missingTarget != null ? 'mockExam.jumpToUnanswered' : 'batch.checkSubmission')
      : attempt ? 'editor.nextQuestion' : 'batch.shortcutSaveNext',
    actions: {
      previous: previousIndex != null ? () => { void navigate(previousIndex); } : undefined,
      next: nextIndex != null ? () => { void navigate(nextIndex); } : undefined,
      primary: !attempt || nextIndex != null ? advance : undefined,
      favorite: canFavorite ? () => { void toggleFavorite(); } : undefined,
      ...(!attempt && !readOnly ? {
        selectOption: question && ['single_choice', 'multiple_choice', 'indefinite_choice'].includes(question.questionType) ? (key: string) => {
          if (question.questionType === 'single_choice') changeAnswer(key);
          else {
            const selected = new Set((draftRef.current?.answers[question.id] ?? '').split(''));
            if (selected.has(key)) selected.delete(key); else selected.add(key);
            changeAnswer([...selected].sort().join(''));
          }
        } : undefined,
        selectTrueFalse: question?.questionType === 'true_false' ? changeAnswer : undefined,
      } : {}),
    },
  };
  const onAnswerPrimaryAction = usePracticeShortcuts(shortcutOptions);

  const sheet = (
    <div className="space-y-3">
      <div className="flex items-center justify-between font-mono text-xs tabular-nums text-muted-foreground">
        <span>
          {t('batch.progress', { answered: answeredCount, total: questions.length })}
        </span>
        <span>
          {t('batch.unansweredCount', { count: unansweredCount })}
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-2xs text-muted-foreground">
        {!attempt ? (
          <>
            <span className="inline-flex items-center gap-1">
              <span className="h-2 w-2 rounded-sm bg-primary/70" aria-hidden="true" />
              {t('answerSheet.answered')}
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="h-2 w-2 rounded-sm border border-border bg-muted/70" aria-hidden="true" />
              {t('answerSheet.unanswered')}
            </span>
          </>
        ) : (
          <>
            <span className="inline-flex items-center gap-1">
              <span className="h-2 w-2 rounded-sm bg-success/75" aria-hidden="true" />
              {t('editor.correct')}
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="h-2 w-2 rounded-sm bg-destructive/75" aria-hidden="true" />
              {t('editor.wrong')}
            </span>
            {results.some((r) => r.status === 'unanswered') && (
              <span className="inline-flex items-center gap-1">
                <span className="h-2 w-2 rounded-sm border border-border bg-muted/70" aria-hidden="true" />
                {t('answerSheet.unanswered')}
              </span>
            )}
          </>
        )}
        {marked.length > 0 && (
          <span className="inline-flex items-center gap-1">
            <BookmarkSimple size={11} weight="fill" className="text-warning" aria-hidden="true" />
            {t('answerSheet.marked')}
          </span>
        )}
      </div>
      <div className="grid grid-cols-[repeat(auto-fill,minmax(40px,1fr))] gap-1.5">
        {filteredIndices.map((i) => {
          const q = questions[i];
          const r = results.find((item) => item.question_id === q.id);
          const cls = r ? classifyAttemptResult(r) : null;
          return (
            <DsButton
              key={q.id}
              variant="ghost"
              size="sm"
              aria-label={t('answerSheet.jumpTo', { index: i + 1 })}
              aria-current={i === index ? 'true' : undefined}
              disabled={navigating || busy || uploading}
              onClick={async () => {
                const paper = surfaceId.current;
                const moved = await navigate(i);
                if (!mounted.current || surfaceId.current !== paper) return;
                if (moved) returnFocus.current = questionRef.current;
                setSheetOpen(false);
              }}
              className={cn(
                'ui-press relative min-h-[var(--touch-target-size)] sm:min-h-9 !min-w-9 !px-0 !rounded-lg border border-border/45 bg-foreground/[0.02] font-mono text-xs tabular-nums text-muted-foreground transition-colors motion-reduce:transition-none hover:bg-foreground/[0.05] hover:text-foreground',
                hasAnswer(answers[q.id]) && !attempt && 'border-primary/40 bg-primary/[0.08] text-primary',
                cls === 'correct' && 'border-success/40 bg-success/[0.08] text-success',
                cls === 'partial' && 'border-warning/45 bg-warning/[0.10] text-warning',
                cls === 'wrong' && 'border-destructive/35 bg-destructive/[0.06] text-destructive',
                (cls === 'pending' || cls === 'failed') &&
                  'border-warning/40 bg-warning/[0.08] text-warning',
                index === i && 'ring-2 ring-primary bg-primary/[0.10] text-foreground font-semibold',
              )}
            >
              {i + 1}
              {marked.includes(q.id) && (
                <BookmarkSimple
                  size={10}
                  weight="fill"
                  className="absolute right-0.5 top-0.5 text-warning"
                />
              )}
            </DsButton>
          );
        })}
      </div>
    </div>
  );

  const hasCurrentQuestion = Boolean(current && question);
  const hasAttempt = Boolean(attempt);
  const mobileHeaderRightActions = useMemo(
    () =>
      hasCurrentQuestion ? (
        <div className="flex items-center gap-1">
          <DsButton
            variant="ghost"
            size="icon"
            iconOnly
            aria-label={t('batch.answerSheet')}
            title={t('batch.answerSheet')}
            aria-expanded={sheetOpen}
            onClick={toggleSheet}
          >
            <ListNumbers size={18} />
          </DsButton>
          {!hasAttempt && (
            <DsButton
              variant="ghost"
              size="icon"
              iconOnly
              disabled={busy || uploading || navigating || drawerOpen}
              aria-label={t('batch.submit')}
              title={t('batch.submit')}
              onClick={() => setConfirmOpen(true)}
            >
              {busy ? (
                <CircleNotch size={18} className="animate-spin motion-reduce:animate-none" />
              ) : (
                <PaperPlaneRight size={18} />
              )}
            </DsButton>
          )}
        </div>
      ) : undefined,
    [hasCurrentQuestion, hasAttempt, busy, uploading, navigating, drawerOpen, t, sheetOpen, toggleSheet],
  );

  // 错题重做挂在 body 的对话框内，外层学习中心顶栏已被遮罩覆盖。
  const mobileSubviewEnabled = isSmallScreen && !hideBackButton && isActive !== false;
  const hasMobileSubviewHost = useMobileSubviewChrome(
    {
      title: attempt?.title ?? draft?.title ?? '',
      subtitle: hasCurrentQuestion ? formatTime(elapsed) : undefined,
      onBack: () => {
        if (sheetOpen) setSheetOpen(false);
        else if (!busy && !uploading) {
          void leave();
        }
      },
      rightActions: mobileHeaderRightActions,
    },
    mobileSubviewEnabled,
  );
  const useShellMobileHeader = Boolean(mobileSubviewEnabled && hasMobileSubviewHost);
  const useDialogHeader = isSmallScreen && hideBackButton;

  const pendingRestart = useRef<{ source: string; all?: string; unanswered?: string } | null>(null);
  const handleRestartPractice = useCallback(async (scope: 'all' | 'unanswered' = 'all') => {
    if (!attempt || busyRef.current || navigatingRef.current) return;
    // Claim the action before awaiting the unsaved-answer dialog.
    busyRef.current = true;
    setBusy(true);
    try {
      if (!await flushForExit() || !mounted.current || surfaceId.current !== attempt.id) return;
      // Retry the same ID if both the create reply and recovery reads failed.
      // The host reopens this draft with its original deadline.
      if (pendingRestart.current?.source !== attempt.id) {
        pendingRestart.current = { source: attempt.id };
      }
      const restartId = pendingRestart.current[scope] ??= newPracticeId();
      const onlyUnanswered = scope === 'unanswered';
      const ids = onlyUnanswered
        ? attempt.results.filter(r => r.status === 'unanswered').map(r => r.question_id)
        : [];
      if (onlyUnanswered && !ids.length) return;
      const next = await openPractice({
        id: restartId,
        scope_id: attempt.scope_id,
        title: onlyUnanswered ? t('batch.unansweredPracticeTitle', { title: attempt.title }) : attempt.title,
        mode: onlyUnanswered || attempt.mode === 'immediate' ? 'group' : attempt.mode,
        question_ids: ids,
        attempt_id: attempt.id,
        paper_id: attempt.paper_id ?? undefined,
        duration_seconds: onlyUnanswered ? undefined : attempt.duration_seconds ?? undefined,
      });
      if (!mounted.current || surfaceId.current !== attempt.id) return;
      pendingRestart.current = null;
      installPaper(next);
      callbackRef.current?.();
    } catch (error) {
      if (mounted.current && surfaceId.current === attempt.id) setError(getErrorMessage(error));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }, [attempt, flushForExit, installPaper, t]);

  if (loading)
    return (
      <div className="flex h-full items-center justify-center">
        <CircleNotch className="animate-spin motion-reduce:animate-none" size={24} />
      </div>
    );
  if (!current || !question)
    return (
      <div className={cn('space-y-3 p-4', hideBackButton && 'pt-14')}>
        <p role="alert">{error ?? t('batch.noQuestions')}</p>
        <DsButton variant="outline" onClick={onBack}>
          <ArrowLeft size={16} />
          {t('common:back')}
        </DsButton>
      </div>
    );

  const choiceReview = !!attempt && !!question.options?.length
    && ['single_choice', 'multiple_choice', 'indefinite_choice', 'other'].includes(question.questionType);
  const optionKeys = new Set(question.options?.map(option => option.key.toUpperCase()));
  // 只有能完整映射到选项的作答才折成一行，长答案、图片与公式继续使用完整渲染器。
  const compactAnswer = choiceReview && !!question.answer && !imageAnswer
    && !(current.images ?? []).some(isAnswerQuestionImage)
    && [...question.answer, ...(answers[question.id] ?? '')].every(key => optionKeys.has(key.toUpperCase()));

  const resultFilterOptions = [
    'all',
    ...(partialCount > 0 ? ['partial'] : []),
    'wrong',
    'unanswered',
    'pending',
  ];

  const renderResultFilterSelect = (compactWidth = false) => (
    <AppSelect
      variant="outline"
      size="sm"
      align="end"
      width={128}
      popoverStyle={hideBackButton ? { zIndex: Z_INDEX.modal + 1 } : undefined}
      data-testid="batch-result-filter-select"
      ariaLabel={t('batch.filter')}
      value={filter}
      onValueChange={(next) => {
        setFilter(next);
        const first = questions.findIndex(q => matchesResultFilter(
          results.find(r => r.question_id === q.id), next,
        ));
        if (first >= 0) setIndex(first);
      }}
      className={cn(
        coarseHitClassFor28,
        '!h-7 !min-h-0 shrink-0 rounded-md border-border/50 bg-background text-xs font-medium text-foreground',
        compactWidth ? '!w-auto !max-w-[5.75rem] !gap-1 !px-2' : '!w-auto !gap-1.5 !px-2.5',
      )}
      options={resultFilterOptions.map((f) => ({
        value: f,
        label: f === 'partial' ? t('batch.result.partial') : t(`batch.filters.${f}`),
      }))}
    />
  );

  const content = (
    <div ref={rootRef} data-practice-shortcuts className="flex h-full min-h-0 flex-col bg-background">
      {useDialogHeader && (
        <div className="flex h-12 shrink-0 items-center gap-2 border-b border-border/35 pl-12 pr-2">
          <span className="min-w-0 flex-1 truncate text-sm font-medium">{attempt?.title ?? draft?.title}</span>
          <span className={cn('text-xs tabular-nums', draft?.deadline && elapsed <= 60 ? 'text-destructive' : 'text-muted-foreground')}>
            {formatTime(elapsed)}
          </span>
          {mobileHeaderRightActions}
        </div>
      )}
      {useDialogHeader || useShellMobileHeader ? (
        attempt ? (
          <div
            data-testid="batch-mobile-result-bar"
            className="flex h-9 shrink-0 flex-nowrap items-center justify-between gap-2 [@media(pointer:coarse)]:min-h-11 border-b border-border/35 bg-background/95 px-3"
          >
            <div className="flex min-w-0 flex-1 items-center gap-2 overflow-x-auto scrollbar-none whitespace-nowrap text-xs">
              <span
                data-testid="batch-total-score-summary"
                className="font-mono font-semibold tabular-nums text-primary"
              >
                {gradingProgress ?? t('batch.mobileScoreCompact', {
                  defaultValue: '{{score}}分',
                  score: totalEarnedScorePercent,
                })}
              </span>
              <span className="text-border" aria-hidden="true">·</span>
              <span className="font-mono tabular-nums text-success">
                {t('batch.mobileCorrectCompact', {
                  defaultValue: '对{{count}}',
                  count: correctCount,
                })}
              </span>
              {partialCount > 0 && (
                <span className="font-mono tabular-nums text-warning">
                  {t('batch.mobilePartialCompact', {
                    defaultValue: '半对{{count}}',
                    count: partialCount,
                  })}
                </span>
              )}
              <span className="font-mono tabular-nums text-destructive">
                {t('batch.mobileWrongCompact', {
                  defaultValue: '错{{count}}',
                  count: wrongCount,
                })}
              </span>
              {unansweredResultCount > 0 && (
                <span className="font-mono tabular-nums text-muted-foreground">
                  {t('batch.mobileUnansweredCompact', {
                    defaultValue: '未答{{count}}',
                    count: unansweredResultCount,
                  })}
                </span>
              )}
              {pendingCount > 0 && (
                <span className="font-mono tabular-nums text-warning">
                  {t('batch.mobilePendingCompact', {
                    defaultValue: '待批{{count}}',
                    count: pendingCount,
                  })}
                </span>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              {renderResultFilterSelect(true)}
              {!readOnly && (
                <DsButton
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  aria-label={t(unansweredResultCount ? 'batch.restartAll' : 'batch.restart')}
                  onClick={() => void handleRestartPractice()}
                  className={cn(
                    '!h-7 !min-h-0 shrink-0 gap-1 rounded-md bg-foreground/[0.05] !px-2 text-xs font-medium text-foreground hover:bg-foreground/[0.09]',
                    coarseHitClassFor28,
                  )}
                >
                  <ArrowClockwise size={13} />
                  <span>{unansweredResultCount ? t('batch.restartAll') : t('batch.restartShort', { defaultValue: '重练' })}</span>
                </DsButton>
              )}
            </div>
          </div>
        ) : null
      ) : (
        <div
          data-testid="batch-desktop-toolbar"
          className={cn(
            '@container flex shrink-0 flex-nowrap items-center gap-1.5 overflow-x-auto scrollbar-none border-b border-border/35 bg-background/95 px-2.5',
            hideBackButton ? 'h-12 pl-12' : 'h-10 [@media(pointer:coarse)]:h-12',
          )}
        >
          {!hideBackButton && (
            <DsButton
              variant="ghost"
              size="icon"
              iconOnly
              aria-label={t('common:back')}
              title={t('common:back')}
              disabled={busy || uploading || navigating}
              onClick={() => void leave()}
              className="!h-7 !w-7 shrink-0 !p-0 text-muted-foreground hover:text-foreground"
            >
              <ArrowLeft size={16} />
            </DsButton>
          )}
          <span
            className="min-w-[4.5rem] max-w-[9.5rem] @[860px]:max-w-[15rem] shrink truncate text-sm font-medium text-foreground"
            title={attempt?.title ?? draft?.title}
          >
            {attempt?.title ?? draft?.title}
          </span>
          <div className="ml-auto flex shrink-0 flex-nowrap items-center gap-1.5 whitespace-nowrap">
            {attempt && (
              <div className="flex shrink-0 flex-nowrap items-center gap-2 text-xs">
                <span
                  data-testid="batch-total-score-summary"
                  className="inline-flex items-center gap-1 font-mono font-semibold tabular-nums text-primary"
                >
                  {gradingProgress ?? (hasPartialScores
                    ? t('batch.totalScoreSummaryPartial', {
                        defaultValue: '综合得分 {{score}}分 · 得分率 {{rate}}%（满分率 {{fullRate}}%）',
                        score: totalEarnedScorePercent,
                        rate: totalEarnedScorePercent,
                        fullRate: fullCorrectRatePercent,
                      })
                    : t('batch.totalScoreSummary', {
                        defaultValue: '得分 {{score}}分 · 准确率 {{rate}}%',
                        score: totalEarnedScorePercent,
                        rate: fullCorrectRatePercent,
                      }))}
                </span>
                <span className="font-mono tabular-nums text-success">
                  {t('batch.correctCount', { count: correctCount })}
                </span>
                {partialCount > 0 && (
                  <span className="font-mono tabular-nums text-warning">
                    {t('batch.partialCount', { defaultValue: '部分正确 {{count}} 题', count: partialCount })}
                  </span>
                )}
                <span className="font-mono tabular-nums text-destructive">
                  {t('batch.wrongCount', { count: wrongCount })}
                </span>
                {unansweredResultCount > 0 && (
                  <span className="font-mono tabular-nums text-muted-foreground">
                    {t('batch.unansweredCount', { count: unansweredResultCount })}
                  </span>
                )}
                {pendingCount > 0 && (
                  <span className="font-mono tabular-nums text-warning">
                    {t('batch.pendingCount', { count: pendingCount })}
                  </span>
                )}
                {renderResultFilterSelect(false)}
              </div>
            )}
            <span
              className={cn(
                'shrink-0 rounded-md bg-foreground/[0.04] px-2 py-0.5 font-mono text-xs tabular-nums',
                draft?.deadline && elapsed > 0 && elapsed <= 60
                  ? 'text-destructive'
                  : draft?.deadline && elapsed > 0 && elapsed <= 300
                    ? 'text-warning'
                    : 'text-muted-foreground',
              )}
            >
              {formatTime(elapsed)}
            </span>
            {!isSmallScreen && (
              <Popover>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <PopoverTrigger asChild>
                      <DsButton
                        variant="ghost"
                        size="icon"
                        iconOnly
                        aria-label={t('editor.shortcuts')}
                        className="!h-7 !w-7 shrink-0 !p-0 text-muted-foreground hover:text-foreground"
                      >
                        <Keyboard size={16} />
                      </DsButton>
                    </PopoverTrigger>
                  </TooltipTrigger>
                  <TooltipContent>{t('editor.shortcuts')}</TooltipContent>
                </Tooltip>
                <PopoverContent className="w-72" align="end">
                  <PracticeShortcutHints {...shortcutOptions} />
                </PopoverContent>
              </Popover>
            )}
            {!attempt && (
              <span
                role="status"
                className={cn(
                  'shrink-0 text-xs',
                  saveState === 'error' ? 'text-destructive' : 'text-muted-foreground',
                )}
              >
                {t(`batch.save.${saveState}`)}
              </span>
            )}
            <DsButton
              variant="ghost"
              size="sm"
              aria-label={t('batch.answerSheet')}
              aria-expanded={sheetOpen}
              onClick={toggleSheet}
              className="!h-7 shrink-0 gap-1 !px-2 text-xs text-muted-foreground hover:text-foreground [@media(pointer:coarse)]:min-w-[var(--touch-target-size)]"
            >
              <ListNumbers size={15} />
              <span className="hidden @[680px]:inline">{t('batch.answerSheet')}</span>
            </DsButton>
            {!attempt && (
              <DsButton
                size="sm"
                disabled={busy || uploading || navigating}
                onClick={() => setConfirmOpen(true)}
                className="!h-7 shrink-0 gap-1 !px-2.5 text-xs"
              >
                {busy ? (
                  <CircleNotch size={14} className="animate-spin motion-reduce:animate-none" />
                ) : (
                  <PaperPlaneRight size={14} />
                )}
                {t('batch.submit')}
              </DsButton>
            )}
            {attempt && !readOnly && (
              <DsButton
                variant="ghost"
                size="sm"
                disabled={busy}
                aria-label={t(unansweredResultCount ? 'batch.restartAll' : 'batch.restart')}
                onClick={() => void handleRestartPractice()}
                className="!h-7 shrink-0 gap-1 rounded-md border border-border/50 bg-foreground/[0.03] !px-2 text-xs font-medium text-foreground hover:bg-foreground/[0.07]"
              >
                <ArrowClockwise size={14} />
                {t(unansweredResultCount ? 'batch.restartAll' : 'batch.restart')}
              </DsButton>
            )}
          </div>
        </div>
      )}
      {/* 2px 顶部细进度线 */}
      <div className="h-0.5 flex-shrink-0 bg-border/40" aria-hidden="true">
        <div
          className="h-full bg-primary transition-[width] duration-300 ease-out"
          style={{ width: `${filteredIndices.length ? ((position + 1) / filteredIndices.length) * 100 : 0}%` }}
        />
      </div>
      {attempt && ungraded.length > 0 && (
        <div
          role="alert"
          className="flex shrink-0 flex-wrap items-center gap-2 border-b border-warning/30 bg-warning/[0.08] px-4 py-2 text-xs"
        >
          <WarningCircle size={15} className="shrink-0 text-warning" aria-hidden="true" />
          <span className="min-w-0 flex-1 break-words">{t(locallySaved ? 'batch.localSaved' : 'batch.unsavedAfterSubmit')}</span>
          <DsButton size="sm" variant="outline" onClick={() => setUngradedOpen(true)}>
            {t('batch.viewUngraded')}
          </DsButton>
        </div>
      )}
      {(submitError || error) && (
        <div
          className="flex flex-wrap items-center gap-2 border-b border-border/40 bg-muted/50 px-4 py-2 text-xs text-destructive"
          role="alert"
        >
          <WarningCircle size={14} className="shrink-0 text-destructive" aria-hidden="true" />
          <span className="min-w-0 flex-1 break-words">{submitError || error}</span>
          {draft && (submitError || saveState === 'error') && (
            <DsButton
              variant="outline" size="sm"
              disabled={busy || uploading || navigating}
              onClick={() => submitError ? void submit() : void flush().catch(() => {})}
              className="!h-7 !px-2.5 text-xs"
            >
              <ArrowClockwise size={14} />
              {submitError ? t('batch.retrySubmit') : t('batch.retrySave')}
            </DsButton>
          )}
        </div>
      )}
      {attempt && aiGradingCount > 0 && (
        <div
          data-testid="practice-ai-grading-banner"
          role="status"
          aria-live="polite"
          className="flex flex-wrap items-center gap-2 border-b border-warning/30 bg-warning/[0.08] px-4 py-2 text-xs text-foreground"
        >
          <CircleNotch size={14} className="shrink-0 animate-spin text-warning motion-reduce:animate-none" aria-hidden="true" />
          <span className="font-medium">
            {t('batch.aiGradingInProgress', { count: aiGradingCount })}
          </span>
        </div>
      )}
      {attempt &&
        aiGradingCount === 0 &&
        gradingCompleteBanner?.attemptId === attempt.id && (
          <div
            data-testid="practice-ai-grading-complete-banner"
            role="status"
            aria-live="polite"
            className="flex items-center justify-between gap-2 border-b border-success/30 bg-success/[0.08] px-4 py-2 text-xs text-foreground"
          >
            <div className="flex items-center gap-2">
              <Check size={14} weight="bold" className="shrink-0 text-success" aria-hidden="true" />
              <span className="font-medium">{gradingCompleteBanner.message}</span>
            </div>
            <DsButton
              type="button"
              variant="ghost"
              size="icon"
              iconOnly
              aria-label={t('common:close')}
              onClick={() => setGradingCompleteBanner(null)}
              className="!h-6 !w-6 text-muted-foreground hover:text-foreground"
            >
              <X size={13} />
            </DsButton>
          </div>
        )}
      {attempt && unansweredResultCount > 0 && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/35 px-3 py-1 text-xs text-muted-foreground">
          <span>{t('batch.scoreScope', { total: questions.length })}</span>
          {!readOnly && (
            <DsButton
              variant="outline"
              size="sm"
              disabled={busy || navigating}
              className="shrink-0 text-xs"
              onClick={() => void handleRestartPractice('unanswered')}
            >
              {t('batch.practiceUnanswered', { count: unansweredResultCount })}
            </DsButton>
          )}
        </div>
      )}
      <div ref={stageRef} className="relative flex min-h-0 flex-1 overflow-hidden">
        <ScrollArea
          className="min-w-0 flex-1"
          viewportRef={viewportRef}
          viewportClassName="h-full px-4 py-3 sm:px-8 sm:py-6"
          applyDefaultViewportClassName={false}
        >
          {attempt && !hasFilteredMatch ? (
            <div
              data-testid="batch-filter-empty-state"
              className="mx-auto flex max-w-md flex-col items-center justify-center gap-3 py-16 text-center"
            >
              <p className="text-sm font-medium text-foreground">
                {t('batch.emptyFilteredResults', { defaultValue: '当前筛选条件下没有匹配题目' })}
              </p>
              <DsButton
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  setFilter('all');
                  if (questions.length > 0) setIndex(0);
                }}
              >
                {t('batch.showAllResults', { defaultValue: '查看全部题目' })}
              </DsButton>
            </div>
          ) : (
          <div className="mx-auto w-full min-w-0 max-w-[46rem] space-y-4 [overflow-wrap:anywhere] sm:space-y-5">
            <div className="flex items-center gap-2">
              <span className="font-mono text-xs font-medium tabular-nums text-muted-foreground">
                {t('batch.originalNumber', { index: index + 1 })}
              </span>
              {current.question_label && (attempt ?? draft)?.mode === 'group' && (
                <span className="max-w-[35%] truncate text-xs text-muted-foreground" title={current.question_label}>
                  {current.question_label}
                </span>
              )}
              <span className="mr-auto text-xs text-muted-foreground">
                {t(`questionType.${question.questionType}`)}
              </span>
              {canFavorite && (
                <DsButton variant="ghost" size="icon" iconOnly
                  aria-label={t('editor.favorite')} title={t('editor.favorite')}
                  aria-pressed={live?.is_favorite}
                  disabled={busy}
                  onClick={() => void toggleFavorite()}
                  className="!h-9 !w-9 sm:!h-7 sm:!w-7 text-muted-foreground hover:text-foreground">
                  <Star size={15} weight={live?.is_favorite ? 'fill' : 'regular'} className={live?.is_favorite ? 'text-warning' : undefined} />
                </DsButton>
              )}
              {!attempt && (
                <DsButton
                  variant="ghost"
                  size="sm"
                  aria-pressed={marked.includes(question.id)}
                  onClick={() =>
                    change({
                      marked_ids: marked.includes(question.id)
                        ? marked.filter((id) => id !== question.id)
                        : [...marked, question.id],
                    })
                  }
                  className={cn(
                    'min-h-[var(--touch-target-size)] lg:min-h-8 !px-2 text-xs',
                    marked.includes(question.id) ? 'bg-warning/10 text-warning hover:bg-warning/15 hover:text-warning' : 'text-muted-foreground hover:text-foreground',
                  )}
                >
                  <BookmarkSimple
                    size={15}
                    weight={marked.includes(question.id) ? 'fill' : 'regular'}
                  />
                  {t('batch.mark')}
                </DsButton>
              )}
            </div>
            {!!question.materials?.length && (
              <QuestionMaterialView materials={question.materials} canRevealAnswer={canRevealAnswer} />
            )}
            <div ref={questionRef} data-practice-prompt tabIndex={-1} className="rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background w-full min-w-0 max-w-[50rem] text-base sm:text-lg leading-[1.72] text-foreground [&_.katex]:leading-normal">
              <MarkdownRenderer content={question.content} />
            </div>
            <QuestionImagesSection
              key={current.id}
              images={current.images ?? []}
              imageUrls={images}
              collapsedClassName="max-h-[420px]"
              placeholderClassName="h-24"
              iconSize={18}
            />
          {choiceReview && (
            <div className="space-y-2.5">
              {question.options?.map((option) => {
                const userSelected = !hideSolution && (answers[question.id] ?? '').includes(option.key);
                const isOptionCorrect = !hideSolution && (question.answer ?? '').toUpperCase().includes(option.key.toUpperCase());
                const isMulti = question.questionType === 'multiple_choice' || question.questionType === 'indefinite_choice';
                return (
                  <div
                    key={option.key}
                    className={cn(
                      'flex items-start gap-3 rounded-xl border px-4 py-3 text-sm transition-colors motion-reduce:transition-none',
                      isOptionCorrect
                        ? 'border-success/45 bg-success/[0.07]'
                        : userSelected
                          ? 'border-destructive/40 bg-destructive/[0.06]'
                          : 'border-border/45 bg-card/60',
                    )}
                  >
                    <span
                      className={cn(
                        'mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center border font-mono text-xs font-medium',
                        isMulti ? 'rounded-md' : 'rounded-full',
                        isOptionCorrect
                          ? 'border-success bg-success text-success-foreground'
                          : userSelected
                            ? 'border-destructive bg-destructive text-destructive-foreground'
                            : 'border-border/60 bg-background/80 text-muted-foreground',
                      )}
                    >
                      {option.key}
                    </span>
                    <div className="min-w-0 flex-1 pt-0.5 leading-relaxed">
                      <MarkdownRenderer content={option.content} />
                    </div>
                    <div className="mt-0.5 flex shrink-0 items-center gap-1.5">
                      {userSelected && (
                        <span
                          className={cn(
                            'rounded-pill px-2 py-0.5 text-2xs font-medium',
                            isOptionCorrect
                              ? 'bg-success/15 text-success'
                              : 'bg-destructive/15 text-destructive',
                          )}
                        >
                          {t('batch.selectedOption')}
                        </span>
                      )}
                      {isOptionCorrect ? (
                        <Check size={16} weight="bold" className="text-success" aria-hidden="true" />
                      ) : userSelected ? (
                        <X size={16} weight="bold" className="text-destructive" aria-hidden="true" />
                      ) : null}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
          {!attempt ? (
              <>
                <fieldset
                  ref={answerRef}
                  tabIndex={-1}
                  aria-label={t('batch.yourAnswer')}
                  className="w-full min-w-0"
                  disabled={busy || uploading || navigating || Boolean(draft?.deadline && Date.parse(draft.deadline) <= tick)}
                >
                  <PracticeAnswerInput
                    key={question.id}
                    question={question}
                    value={answers[question.id] ?? ''}
                    onPrimaryAction={onAnswerPrimaryAction}
                    onUploadingChange={(value) => {
                      uploadingRef.current = value;
                      setUploading(value);
                    }}
                    onChange={changeAnswer}
                  />
                </fieldset>
                <DsButton
                  variant="ghost"
                  size="sm"
                  disabled={busy || uploading || !hasAnswer(answers[question.id])}
                  onClick={() =>
                    change({
                      answers: Object.fromEntries(
                        Object.entries(answers).filter(([id]) => id !== question.id),
                      ),
                    })
                  }
                >
                  <Eraser size={16} />
                  {t('batch.clear')}
                </DsButton>
              </>
            ) : (
              <div className="ui-rise-in space-y-3 motion-reduce:animate-none">
                {(() => {
                  const persistedOverride = parsePracticeManualOverride(result?.feedback);
                  const localOverride = attempt && current ? localOverrideMeta[`${attempt.id}:${current.id}`] : undefined;
                  const isQuestionManualOverride = Boolean(persistedOverride || localOverride);
                  const verdictClass = classifyAttemptResult(result);
                  return (
                    <div
                      data-testid="practice-question-verdict-bar"
                      data-verdict={verdictClass}
                      className={cn(
                        'flex flex-wrap items-center gap-2 text-sm font-medium',
                        verdictClass === 'correct'
                          ? 'text-success'
                          : verdictClass === 'partial'
                            ? 'text-warning'
                            : verdictClass === 'wrong'
                              ? 'text-destructive'
                              : verdictClass === 'unanswered'
                                ? 'w-fit rounded-md bg-muted/40 px-2 py-1 text-muted-foreground'
                                : 'text-warning',
                      )}
                    >
                      {verdictClass === 'correct' ? (
                        <Check size={16} weight="bold" className="shrink-0" aria-hidden="true" />
                      ) : verdictClass === 'partial' ? (
                        <WarningCircle size={16} weight="bold" className="shrink-0" aria-hidden="true" />
                      ) : verdictClass === 'wrong' ? (
                        <X size={16} weight="bold" className="shrink-0" aria-hidden="true" />
                      ) : verdictClass === 'pending' ? (
                        <CircleNotch size={15} className="shrink-0 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                      ) : verdictClass === 'failed' ? (
                        <WarningCircle size={16} className="shrink-0" aria-hidden="true" />
                      ) : null}
                      <span>
                        {t(`batch.result.${result?.status ?? 'pending'}`)}
                        {result?.score != null && ` · ${result.score}/100`}
                      </span>
                      {isQuestionManualOverride && (
                        <span className="ml-auto rounded-full border border-current/25 bg-background/70 px-2 py-0.5 text-xs font-medium text-foreground">
                          {t('batch.manualOverrideShort', { score: result?.score ?? 0 })}
                        </span>
                      )}
                    </div>
                  );
                })()}
                {result && (!result.source_available || live === null) && (
                  <p className="text-xs text-muted-foreground">{t('batch.sourceUnavailable')}</p>
                )}
                {liveProgressReset && (
                  <p
                    role="status"
                    data-testid="practice-live-progress-reset-notice"
                    className="flex items-center gap-1.5 rounded-md border border-border/60 bg-muted/30 px-2.5 py-1.5 text-xs text-muted-foreground"
                  >
                    <WarningCircle size={14} className="shrink-0 text-warning" aria-hidden="true" />
                    <span>{t('batch.liveProgressReset')}</span>
                  </p>
                )}
                {result?.source_available && liveSource === 'failed' && (
                  <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                    <p role="status">{t('exam_sheet:practiceSourceReadFailed')}</p>
                    <DsButton
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        setSourceLookup(undefined);
                        void loadSource(question.id).catch(() => {});
                      }}
                    >
                      {t('common:retry')}
                    </DsButton>
                  </div>
                )}
                {hideSolution ? (
                  <DsButton
                    variant="outline"
                    size="sm"
                    onClick={() => setRevealed({ attempt: attempt.id, question: question.id })}
                  >
                    {t('batch.showSolution')}
                  </DsButton>
                ) : <>
                {compactAnswer ? (
                  <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-sm">
                    <span className="text-muted-foreground">
                      {t('batch.yourAnswer')} <strong className="text-foreground">{answers[question.id] || t('batch.result.unanswered')}</strong>
                    </span>
                    <span className="text-muted-foreground">
                      {t('paper.answer')} <strong className="text-foreground">{question.answer}</strong>
                    </span>
                  </div>
                ) : (
                <div className={cn(!imageAnswer ? 'grid gap-3 sm:grid-cols-2' : 'space-y-3')}>
                  <div className="min-w-0 rounded-xl border border-border/40 bg-card/40 p-3.5">
                    <h4 className="mb-1.5 text-xs font-medium text-muted-foreground">{t('batch.yourAnswer')}</h4>
                    {imageAnswer ? (
                      <ImageAnswerDisplay images={imageAnswer.images} text={practiceAnswerText(question, imageAnswer.text)} />
                    ) : hasAnswer(answers[question.id]) ? (
                      <div className="text-sm text-foreground">
                        <MarkdownRenderer
                          content={formatAnswerMathMarkdown(
                            practiceAnswerText(question, answers[question.id] ?? ''),
                          )}
                        />
                      </div>
                    ) : (
                      <p className="whitespace-pre-wrap break-words text-sm text-muted-foreground">
                        {t('batch.result.unanswered')}
                      </p>
                    )}
                  </div>
                  <div className="min-w-0 rounded-xl border border-border/40 bg-card/40 p-3.5">
                    <h4 className="mb-1.5 text-xs font-medium text-muted-foreground">{t('paper.answer')}</h4>
                    <div className="text-sm font-medium text-foreground">
                      <MarkdownRenderer
                        content={formatAnswerMathMarkdown(paperAnswer(current)) || t('batch.noReference')}
                      />
                    </div>
                    {(current.images ?? []).some((image) => isAnswerQuestionImage(image)) && (
                      <div className="mt-2.5 space-y-2" data-testid="practice-answer-images">
                        {(current.images ?? [])
                          .filter((image) => isAnswerQuestionImage(image))
                          .map((image) =>
                            images[image.id] && images[image.id] !== 'error' ? (
                              <img
                                key={image.id}
                                src={images[image.id]}
                                alt={image.name}
                                className="max-h-[480px] max-w-full rounded-lg border border-border/40 object-contain"
                              />
                            ) : images[image.id] === 'error' ? (
                              <p key={image.id} className="text-sm text-destructive">
                                {t('batch.imageMissing')}
                              </p>
                            ) : null,
                          )}
                      </div>
                    )}
                  </div>
                </div>
                )}
                <QuestionExplanation
                  key={`${attempt.id}:${question.id}`}
                  questionId={question.id}
                  explanation={question.explanation}
                  aiFeedback={live?.ai_feedback}
                  writeTargetExplanation={live?.explanation ?? ''}
                  updatedAt={live?.updated_at}
                  defaultExpanded
                  allowExplanationWrite={true}
                  onRefreshQuestion={canAnalyze ? refreshExplanation : undefined}
                />
                {(() => {
                  const cleanedFeedback = normalizePracticeFeedbackMarkdown(result?.feedback ?? '');
                  const persistedOverride = parsePracticeManualOverride(result?.feedback);
                  const localOverride = attempt && current ? localOverrideMeta[`${attempt.id}:${current.id}`] : undefined;
                  const isManualOverride = Boolean(persistedOverride || localOverride);
                  const originalAiScore =
                    persistedOverride?.originalScore ?? localOverride?.originalScore ?? null;
                  const isGradedResult = result && (
                    result.status === 'correct'
                    || result.status === 'partial'
                    || result.status === 'incorrect'
                  );
                  const needsFallbackRationale = Boolean(
                    isGradedResult
                    && !cleanedFeedback
                    && !isManualOverride
                    && (
                      isSubjectiveQuestionType(question.questionType)
                      || result.status === 'partial'
                      || (typeof result.score === 'number' && result.score > 0 && result.score < 100)
                    ),
                  );
                  if (!cleanedFeedback && !needsFallbackRationale && !isManualOverride) return null;
                  const refText = paperAnswer(current).trim();
                  const fallbackRationale = refText
                    ? t('batch.aiGradingRationaleFallbackWithRef', {
                        score: result?.score ?? (result?.status === 'correct' ? 100 : 0),
                        status: t(`batch.result.${result?.status ?? 'partial'}`),
                        reference: refText,
                      })
                    : t('batch.aiGradingRationaleFallback', {
                        score: result?.score ?? (result?.status === 'correct' ? 100 : 0),
                        status: t(`batch.result.${result?.status ?? 'partial'}`),
                      });
                  return (
                    <section
                      data-testid="practice-ai-grading-rationale"
                      aria-label={t('batch.aiGradingRationaleTitle')}
                      className="space-y-2 rounded-xl border border-primary/20 bg-primary/[0.04] p-3.5"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <h4 className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
                          <NotePencil size={14} className="text-primary" aria-hidden="true" />
                          {t('batch.aiGradingRationaleTitle')}
                        </h4>
                        <div className="flex items-center gap-2 font-mono text-xs tabular-nums">
                          {result?.score != null && (
                            <span className="rounded-md border border-border/50 bg-background/80 px-2 py-0.5 font-semibold text-foreground">
                              {t('batch.scorePoints', { score: result.score })}
                            </span>
                          )}
                          <span className="text-muted-foreground">
                            {t(`batch.result.${result?.status ?? 'partial'}`)}
                          </span>
                        </div>
                      </div>
                      {isManualOverride && (
                        <div
                          data-testid="practice-manual-override-banner"
                          className="rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-foreground"
                        >
                          <div className="font-medium">
                            {originalAiScore != null
                              ? t('batch.manualOverrideBadge', {
                                  score: result?.score ?? 0,
                                  originalScore: originalAiScore,
                                })
                              : t('batch.manualOverrideBadgeNoOriginal', {
                                  score: result?.score ?? 0,
                                })}
                          </div>
                          {cleanedFeedback && (
                            <p className="mt-0.5 text-2xs text-muted-foreground">
                              {t('batch.manualOverrideSupersededHint')}
                            </p>
                          )}
                        </div>
                      )}
                      {(cleanedFeedback || needsFallbackRationale) && (
                        <div
                          className={cn(
                            'text-sm text-foreground',
                            FEEDBACK_TABLE_CLASSES,
                            isManualOverride && 'rounded-md border-l-2 border-border/70 pl-3 text-muted-foreground opacity-80',
                          )}
                        >
                          <MarkdownRenderer content={cleanedFeedback || fallbackRationale} />
                        </div>
                      )}
                    </section>
                  );
                })()}
                {result?.grading_drafts?.map((saved, draftIndex, drafts) => (
                  <details key={`${saved.created_at}-${draftIndex}`} className="border-t pt-3 text-sm" open={draftIndex === drafts.length - 1 && result.status === 'failed'}>
                    <summary className="cursor-pointer font-medium text-warning">{t('batch.feedbackDraft')} · {new Date(saved.created_at).toLocaleString()}</summary>
                    <div className="mt-2 space-y-2">
                      {saved.feedback && (
                        <div className={FEEDBACK_TABLE_CLASSES}>
                          <MarkdownRenderer content={normalizePracticeFeedbackMarkdown(saved.feedback)} />
                        </div>
                      )}
                      {(draftIndex !== drafts.length - 1 || saved.error !== result.error) && (
                        <p className="break-words text-destructive">{saved.error}</p>
                      )}
                      <GradingDiagnosticsView diagnostics={saved.diagnostics} />
                    </div>
                  </details>
                ))}
                <GradingDiagnosticsView diagnostics={result?.grading_diagnostics} />
                {result?.error && (
                  <p role="alert" className="break-words text-sm text-destructive">
                    {result.error}
                  </p>
                )}
                {(result?.status === 'failed' || result?.status === 'needs_review') && !readOnly && (
                  <DsButton
                    variant="outline"
                    disabled={busy}
                    onClick={async () => {
                      attemptMutationVersionRef.current += 1;
                      suppressCompletionToastRef.current = true;
                      setBusy(true);
                      try {
                        const updated = await practiceApi.retry(attempt.id, question.id);
                        attemptMutationVersionRef.current += 1;
                        setAttempt(updated);
                        setError(null);
                      } catch (error) {
                        suppressCompletionToastRef.current = false;
                        setError(getErrorMessage(error));
                      } finally {
                        setBusy(false);
                      }
                    }}
                  >
                    <ArrowClockwise size={16} />
                    {t('batch.retryGrading')}
                  </DsButton>
                )}
                {(result?.status === 'pending' || result?.status === 'failed' || result?.status === 'needs_review') && !readOnly && (
                  <div className="flex flex-wrap gap-2">
                    {[true, false].map((correct) => (
                      <DsButton
                        key={String(correct)}
                        variant="outline"
                        disabled={busy}
                        onClick={async () => {
                          const prevScore = result?.score ?? null;
                          const prevStatus = result?.status ?? null;
                          attemptMutationVersionRef.current += 1;
                          suppressCompletionToastRef.current = true;
                          setBusy(true);
                          try {
                            const updated = await practiceApi.grade(attempt.id, question.id, correct);
                            attemptMutationVersionRef.current += 1;
                            const key = `${attempt.id}:${question.id}`;
                            const updatedResult = updated.results.find((r) => r.question_id === question.id);
                            setLocalOverrideMeta((prev) => ({
                              ...prev,
                              [key]: {
                                score: updatedResult?.score ?? (correct ? 100 : 0),
                                status: updatedResult?.status ?? (correct ? 'correct' : 'incorrect'),
                                originalScore: prev[key]?.originalScore ?? (prevStatus !== 'pending' && prevStatus !== 'failed' ? prevScore : null),
                                originalStatus: prev[key]?.originalStatus ?? prevStatus,
                              },
                            }));
                            setAttempt(updated);
                            setError(null);
                            callbackRef.current?.();
                          } catch (error) {
                            suppressCompletionToastRef.current = false;
                            setError(getErrorMessage(error));
                          } finally {
                            setBusy(false);
                          }
                        }}
                      >
                        {correct ? <Check size={16} /> : <X size={16} />}
                        {t(correct ? 'batch.markCorrect' : 'batch.markWrong')}
                      </DsButton>
                    ))}
                  </div>
                )}
                {result && result.status !== 'unanswered' && !readOnly && (
                  <div className="space-y-2 pt-1">
                    {!overrideOpen ? (
                      <DsButton
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={busy}
                        data-testid="practice-manual-override-toggle"
                        onClick={() => {
                          setOverrideScoreInput(
                            String(result.score ?? (result.is_correct === true ? 100 : 0)),
                          );
                          setOverrideOpen(true);
                        }}
                      >
                        <PencilSimple size={15} />
                        {t('batch.manualOverride', { defaultValue: '手动改判' })}
                      </DsButton>
                    ) : (
                      <div
                        data-testid="practice-manual-override-panel"
                        className="flex flex-wrap items-center gap-2 rounded-xl border border-border/60 bg-muted/20 p-3 text-xs"
                      >
                        <span className="font-medium text-foreground">
                          {t('batch.manualOverrideTitle')}
                        </span>
                        <input
                          type="number"
                          min={0}
                          max={100}
                          step={1}
                          required
                          disabled={busy}
                          aria-invalid={!validScore}
                          aria-describedby={validScore ? undefined : scoreHintId}
                          data-testid="practice-manual-override-score-input"
                          aria-label={t('batch.manualScoreInput')}
                          value={overrideScoreInput}
                          onChange={(event) => setOverrideScoreInput(event.target.value)}
                          onKeyDown={(event) => {
                            if (event.key === 'Enter') {
                              if (isImeComposing(event)) return;
                              event.preventDefault();
                              (
                                event.currentTarget.parentElement?.querySelector(
                                  '[data-testid="practice-manual-override-save"]',
                                ) as HTMLButtonElement | null
                              )?.click();
                            }
                          }}
                          className="h-8 w-20 rounded-md border border-border bg-background px-2 font-mono text-base tabular-nums text-foreground focus:outline-none focus:ring-2 focus:ring-primary/40 aria-[invalid=true]:border-destructive lg:text-xs [@media(pointer:coarse)]:min-h-[var(--touch-target-size)] [@media(pointer:coarse)]:text-base"
                        />
                        {(
                          [
                            { value: '100', labelKey: 'batch.presetFull' },
                            { value: '50', labelKey: 'batch.presetHalf' },
                            { value: '0', labelKey: 'batch.presetZero' },
                          ] as const
                        ).map((preset) => (
                          <DsButton
                            key={preset.value}
                            type="button"
                            variant={overrideScoreInput.trim() === preset.value ? 'outline' : 'ghost'}
                            size="sm"
                            disabled={busy}
                            aria-pressed={overrideScoreInput.trim() === preset.value}
                            onClick={() => setOverrideScoreInput(preset.value)}
                            className={cn(
                              overrideScoreInput.trim() === preset.value &&
                                'border-primary/50 bg-primary/10 text-primary',
                            )}
                          >
                            {t(preset.labelKey)}
                          </DsButton>
                        ))}
                        <DsButton
                          type="button"
                          variant="ghost"
                          size="sm"
                          disabled={busy || !validScore}
                          data-testid="practice-manual-override-save"
                          onClick={async () => {
                            if (!validScore) return;
                            const prevScore = result?.score ?? null;
                            const prevStatus = result?.status ?? null;
                            const existingPersisted = parsePracticeManualOverride(result?.feedback);
                            attemptMutationVersionRef.current += 1;
                            suppressCompletionToastRef.current = true;
                            setBusy(true);
                            try {
                              const updated = await practiceApi.grade(
                                attempt.id,
                                question.id,
                                overrideScore >= 80,
                                overrideScore,
                              );
                              attemptMutationVersionRef.current += 1;
                              const key = `${attempt.id}:${question.id}`;
                              const updatedResult = updated.results.find((r) => r.question_id === question.id);
                              setLocalOverrideMeta((prev) => ({
                                ...prev,
                                [key]: {
                                  score: updatedResult?.score ?? overrideScore,
                                  status: updatedResult?.status ?? (overrideScore === 0 ? 'incorrect' : overrideScore >= 80 ? 'correct' : 'partial'),
                                  originalScore:
                                    existingPersisted?.originalScore
                                    ?? prev[key]?.originalScore
                                    ?? (prevStatus !== 'pending' && prevStatus !== 'failed' ? prevScore : null),
                                  originalStatus:
                                    existingPersisted?.originalStatus
                                    ?? prev[key]?.originalStatus
                                    ?? prevStatus,
                                },
                              }));
                              setAttempt(updated);
                              setError(null);
                              setOverrideOpen(false);
                              showGlobalNotification(
                                'success',
                                t('batch.manualScoreSaved'),
                              );
                              callbackRef.current?.();
                            } catch (error) {
                              suppressCompletionToastRef.current = false;
                              setError(getErrorMessage(error));
                            } finally {
                              setBusy(false);
                            }
                          }}
                        >
                          <Check size={14} />
                          {t('batch.saveManualOverride')}
                        </DsButton>
                        <DsButton
                          type="button"
                          variant="ghost"
                          size="sm"
                          disabled={busy}
                          onClick={() => setOverrideOpen(false)}
                        >
                          {t('common:cancel')}
                        </DsButton>
                        {!validScore && (
                          <p id={scoreHintId} role="alert" className="w-full text-destructive">
                            {t('exam_sheet:manualScoreInvalid')}
                          </p>
                        )}
                      </div>
                    )}
                  </div>
                )}
                <QuestionFollowUpBar
                  key={question.id}
                  question={live ? { ...question, tags: live.tags } : question}
                  examId={current.exam_id || attempt.scope_id}
                  userAnswer={answers[question.id]}
                  isCorrect={result?.is_correct}
                  readOnly={readOnly}
                  sourceAvailable={canAnalyze}
                  onSourceChange={source => {
                    setSourceLookup(previous => previous?.value === live ? { questionId: question.id, value: source } : previous);
                  }}
                />
                </>}
              </div>
            )}
          </div>
          )}
        </ScrollArea>
        {sheetOpen && sheetInline && (
          <aside aria-label={t('batch.answerSheet')} className="w-60 shrink-0 overflow-y-auto border-l border-border/35 bg-background/60 p-3.5">
            {sheet}
          </aside>
        )}
      </div>
      <div className="flex items-center justify-between gap-2 border-t border-border/35 bg-background/95 px-2 sm:px-4 py-2.5 pb-[max(0.625rem,var(--mobile-safe-area-bottom,0px))]">
        <div className="mx-auto flex w-full max-w-[46rem] items-center justify-between gap-1.5">
          <DsButton
            variant="ghost"
            size="sm"
            disabled={busy || uploading || navigating || previousIndex == null}
            onClick={() => previousIndex != null && void navigate(previousIndex)}
            className="text-muted-foreground hover:text-foreground"
          >
            <ArrowLeft size={15} />
            {t('editor.prevQuestion')}
          </DsButton>
          <div className="flex min-w-0 flex-col items-center gap-0.5">
            <div className="flex flex-wrap items-center justify-center gap-x-1.5">
              <span aria-live="polite" aria-atomic="true" className="whitespace-nowrap font-mono text-xs tabular-nums text-muted-foreground">
                {position + 1} / {filteredIndices.length}
              </span>
              {draft && jumpTarget && (
                <DsButton variant="ghost" size="sm" disabled={busy || uploading || navigating}
                  onClick={jumpWithinQuestion}
                  className="!px-1.5 text-xs text-primary lg:!h-7 lg:!min-h-7">
                  {jumpTarget === 'answer' ? <ArrowDown size={14} /> : <ArrowUp size={14} />}
                  {t(jumpTarget === 'answer' ? 'batch.jumpToAnswer' : 'batch.backToPrompt')}
                </DsButton>
              )}
            </div>
            {!isSmallScreen && (
              <span className="hidden text-center text-xs text-muted-foreground md:inline">
                {shortcutOptions.actions.selectOption || shortcutOptions.actions.selectTrueFalse
                  ? t('batch.inlineChoiceNavHint')
                  : attempt || atEnd ? t('batch.inlineReviewNavHint') : t('batch.inlineNavHint')}
              </span>
            )}
          </div>
          {attempt && nextIndex == null && filter !== 'all' && hasFilteredMatch ? (
            <DsButton variant="ghost" size="sm" className="text-primary" onClick={() => setFilter('all')}>
              {t('batch.showAllResults')}
            </DsButton>
          ) : (
            <DsButton
              variant="primary"
              size="sm"
              disabled={busy || uploading || navigating || (!draft && nextIndex == null)}
              onClick={advance}
              className="min-h-[var(--touch-target-size)] bg-primary/10 px-4 text-primary hover:bg-primary/15 hover:text-primary lg:min-h-9"
            >
              {atEnd ? t(missingTarget != null ? 'batch.fillMissing' : 'batch.checkSubmission') : t('editor.nextQuestion')}
              <ArrowRight size={15} />
            </DsButton>
          )}
        </div>
      </div>
    </div>
  );

  return (
    <div className="relative h-full min-h-0">
      {content}
      {drawerOpen && (
        <div
          data-testid="batch-answer-sheet-drawer"
          className="absolute inset-0 z-20 flex justify-end"
        >
          <div
            aria-hidden="true"
            className="flex-1 bg-background/55 backdrop-blur-[1px]"
            onClick={() => setSheetOpen(false)}
          />
          <aside
            ref={drawerRef}
            role="dialog"
            aria-modal="true"
            tabIndex={-1}
            onKeyDown={event => {
              if (event.key !== 'Escape') return;
              event.preventDefault();
              event.stopPropagation();
              setSheetOpen(false);
            }}
            aria-label={t('batch.answerSheet')}
            className="flex h-full w-72 max-w-[84%] flex-col border-l border-border/50 bg-background shadow-xl"
          >
            <div className="flex h-10 shrink-0 items-center justify-between border-b border-border/35 px-3.5 [@media(pointer:coarse)]:h-12">
              <span className="text-xs font-semibold text-foreground">{t('batch.answerSheet')}</span>
              <DsButton
                type="button"
                variant="ghost"
                size="icon"
                iconOnly
                aria-label={t('common:close')}
                onClick={() => setSheetOpen(false)}
                className="!h-7 !w-7 text-muted-foreground hover:text-foreground"
              >
                <X size={15} />
              </DsButton>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto p-3.5">
              {sheet}
            </div>
          </aside>
        </div>
      )}
      <DsDialog open={ungradedOpen} onOpenChange={open => { if (!open) closeUngraded(); }}>
        <DsDialogHeader>
          <DsDialogTitle>{t('batch.ungradedTitle')}</DsDialogTitle>
        </DsDialogHeader>
        <DsDialogBody>
          <p className="text-sm text-muted-foreground">{t(locallySaved ? 'batch.localSaved' : 'batch.ungradedDescription')}</p>
          {localSaveError && <p role="alert" className="text-sm text-destructive">{t('batch.localSaveFailed')}</p>}
          {ungraded.map(({ index, answer }) => {
            const item = questions[index];
            if (!item) return null;
            const image = parseImageAnswerEnvelope(answer);
            const text = practiceAnswerText(asPracticeQuestion(item), image?.text ?? answer);
            return (
              <div key={item.id} className="mt-3 rounded-xl border border-border/50 p-3">
                <div className="flex items-center justify-between gap-2 text-sm font-medium">
                  {t('batch.ungradedQuestion', { index: index + 1 })}
                  {text && (
                    <DsButton
                      size="sm"
                      variant="ghost"
                      onClick={async () => {
                        try {
                          await copyTextToClipboard(text);
                          showGlobalNotification('success', t('common:copied'));
                        } catch {
                          showGlobalNotification('error', t('common:copy_failed'));
                        }
                      }}
                    >
                      {t('common:copy')}
                    </DsButton>
                  )}
                </div>
                {image ? (
                  <ImageAnswerDisplay images={image.images} text={text} />
                ) : (
                  <p className="select-text whitespace-pre-wrap break-words text-sm">
                    {text || t('batch.localAnswerCleared')}
                  </p>
                )}
              </div>
            );
          })}
        </DsDialogBody>
        <DsDialogFooter>
          {attempt && !readOnly && (
            <DsButton
              onClick={() => {
                try {
                  if (locallySaved) {
                    removeUngradedDraft(attempt.id);
                    setUngraded([]);
                  } else {
                    saveUngradedDraft(attempt, ungraded);
                  }
                  setLocallySaved(!locallySaved);
                  setLocalSaveError(false);
                  closeUngraded(true);
                } catch {
                  setLocalSaveError(true);
                }
              }}
            >
              {t(locallySaved ? 'batch.removeLocal' : pendingExit.current ? 'batch.saveLocalAndLeave' : 'batch.saveLocal')}
            </DsButton>
          )}
          <DsButton variant="outline" onClick={() => closeUngraded()}>
            {pendingExit.current ? t('batch.keepUngraded') : t('common:close')}
          </DsButton>
          {pendingExit.current && (
            <DsButton variant="danger" onClick={() => closeUngraded(true)}>
              {t('batch.discardUngraded')}
            </DsButton>
          )}
        </DsDialogFooter>
      </DsDialog>
      <DsDialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <DsDialogHeader>
          <DsDialogTitle>{t('batch.confirmSubmit')}</DsDialogTitle>
        </DsDialogHeader>
        <DsDialogBody>
          <p>
            {t('batch.progress', {
              answered: answeredCount,
              total: questions.length,
            })}
          </p>
          <p className={cn('mt-2 text-sm', firstUnansweredIndex >= 0 ? 'text-warning' : 'text-muted-foreground')}>
            {t('batch.unansweredCount', { count: unansweredCount })}
          </p>
          {unansweredCount > 0 && (
            <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
              {t('batch.scoreScope', { total: questions.length })} {t('batch.afterSubmitUnanswered')}
            </p>
          )}
          {marked.length > 0 && (
            <div className="mt-4 space-y-2">
              <p className="flex items-center gap-1.5 text-sm text-foreground">
                <BookmarkSimple aria-hidden="true" size={15} weight="fill" className="text-warning" />
                {t('batch.markedCount', { count: marked.length })}
              </p>
              <div className="flex max-h-40 flex-wrap gap-2 overflow-y-auto p-1">
                {questions.map((q, i) => marked.includes(q.id) && (
                  <DsButton
                    key={q.id}
                    variant="outline"
                    size="sm"
                    className="min-h-[var(--touch-target-size)] min-w-[var(--touch-target-size)] bg-muted/50 tabular-nums"
                    disabled={busy || uploading || navigating}
                    aria-label={t(hasAnswer(answers[q.id]) ? 'batch.revisitAnswered' : 'batch.revisitUnanswered', { index: i + 1 })}
                    onClick={() => {
                      setConfirmOpen(false);
                      void navigate(i);
                    }}
                  >
                    {i + 1}
                    {!hasAnswer(answers[q.id]) && <span className="text-warning">{t('mockExam.unanswered')}</span>}
                  </DsButton>
                ))}
              </div>
            </div>
          )}
        </DsDialogBody>
        <DsDialogFooter>
          <DsButton variant="ghost" onClick={() => setConfirmOpen(false)}>
            {t('common:cancel')}
          </DsButton>
          {firstUnansweredIndex >= 0 && (
            <DsButton
              variant="outline"
              disabled={busy || uploading || navigating}
              onClick={() => {
                setConfirmOpen(false);
                void navigate(firstUnansweredIndex);
              }}
            >
              {t('mockExam.jumpToUnanswered')}
            </DsButton>
          )}
          <DsButton disabled={busy || uploading || navigating} onClick={() => void submit()}>
            <PaperPlaneRight size={16} />
            {t('batch.submit')}
          </DsButton>
        </DsDialogFooter>
      </DsDialog>
    </div>
  );
}
