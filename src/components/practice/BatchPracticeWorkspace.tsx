import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { listen } from '@tauri-apps/api/event';
import { invoke } from '@tauri-apps/api/core';
import { useTranslation } from 'react-i18next';
import {
  ArrowLeft,
  ArrowRight,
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
import { PracticeAnswerInput } from './PracticeAnswerInput';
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
import { loadQuestionImageUrls } from '@/components/questionImageLoader';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { getErrorMessage } from '@/utils/errorUtils';
import { formatTime } from '@/utils/formatUtils';
import { isImeComposing } from '@/utils/keyboard';
import { cn } from '@/utils/cn';
import { registerBackHandler, BACK_PRIORITY } from '@/app/navigation/androidBackCoordinator';
import { setPracticeRuntime } from './practiceRuntime';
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
import { useEventRegistry } from '@/hooks/useEventRegistry';
import { useMobileSubviewChrome } from '@/components/layout';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/shad/Popover';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/shad/Tooltip';

function hasAnswer(raw: string | undefined): boolean {
  if (!isAnswered(raw)) return false;
  const envelope = parseImageAnswerEnvelope(raw);
  return envelope ? envelope.images.length > 0 || isAnswered(envelope.text) : true;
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
  if (result.status === 'failed') return 'failed';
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
  const [draft, setDraft] = useState<PracticeDraft | null>(null);
  const draftRef = useRef<PracticeDraft | null>(null);
  const [attempt, setAttempt] = useState<PracticeAttempt | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [saveState, setSaveState] = useState<'saved' | 'dirty' | 'saving' | 'error'>('saved');
  const [sheetOpen, setSheetOpen] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [navigating, setNavigating] = useState(false);
  const navigatingRef = useRef(false);
  const favoriteRef = useRef(false);
  const uploadingRef = useRef(false);
  const [index, setIndex] = useState(0);
  const [filter, setFilter] = useState('all');
  const [tick, setTick] = useState(Date.now());
  const [favorites, setFavorites] = useState<Record<string, boolean>>({});
  const [aiFeedback, setAiFeedback] = useState<Record<string, string>>({});
  const [liveSourceAvailable, setLiveSourceAvailable] = useState<Record<string, boolean>>({});
  const [overrideOpen, setOverrideOpen] = useState(false);
  const [overrideScoreInput, setOverrideScoreInput] = useState('100');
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
  const submitRef = useRef(false);
  const busyRef = useRef(false);
  busyRef.current = busy;
  const attemptMutationVersionRef = useRef(0);
  const suppressCompletionToastRef = useRef(false);
  const prevGradingSnapshotRef = useRef<{
    attemptId: string;
    pendingCount: number;
    initialPendingScore: number;
    lastScore: number;
  } | null>(null);
  const mounted = useRef(true);
  const callbackRef = useRef(onChanged);
  callbackRef.current = onChanged;
  const dirtyCallbackRef = useRef(onDirtyChange);
  dirtyCallbackRef.current = onDirtyChange;
  useEffect(() => {
    onDirtyChange?.(saveState !== 'saved' || uploading);
  }, [onDirtyChange, saveState, uploading]);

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
          const saved = await practiceApi.save(snapshot);
          if (draftRef.current?.id !== snapshot.id) return;
          draftRef.current = {
            ...draftRef.current,
            revision: saved.revision,
            updated_at: saved.updated_at,
          };
          dirtyRef.current = changeRef.current !== generation;
          dirtyCallbackRef.current?.(dirtyRef.current);
          if (mounted.current) {
            setDraft(draftRef.current);
            setSaveState(dirtyRef.current ? 'dirty' : 'saved');
            setError(null);
          }
        } catch (error) {
          if (mounted.current) {
            setSaveState('error');
            setError(getErrorMessage(error));
          }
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
  }, [t]);

  useEffect(() => {
    mounted.current = true;
    onFlushReady?.(async () => {
      if (submitRef.current || busyRef.current || navigatingRef.current) throw new Error(t('batch.busy'));
      await flush();
    });
    return () => {
      mounted.current = false;
      onFlushReady?.(null);
      void flush().catch(() => {});
    };
  }, [flush, onFlushReady, t]);

  useEventRegistry([{
    target: 'document',
    type: 'visibilitychange',
    listener: () => {
      if (document.visibilityState === 'hidden') void flush().catch(() => {});
    },
  }], [flush]);

  const installDraft = useCallback((next: PracticeDraft) => {
    draftRef.current = next;
    dirtyRef.current = false;
    changeRef.current = 0;
    setDraft(next);
    setAttempt(null);
    setIndex(next.current_index);
    setSaveState('saved');
    setError(null);
  }, []);

  const id = practiceId ?? request?.id;
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    const load = async () => {
      try {
        if (readOnly && !submitted) throw new Error(t('batch.readOnly'));
        if (submitted && id) {
          const next = await practiceApi.getAttempt(id);
          if (!cancelled) {
            setAttempt(next);
            setDraft(null);
            draftRef.current = null;
            setIndex(0);
          }
        } else {
          try {
            const next = request ? await practiceApi.create(request) : await practiceApi.getDraft(id!);
            if (!cancelled) installDraft(next);
          } catch (error) {
            if (!id) throw error;
            const completed = await practiceApi.getAttempt(id).catch(() => { throw error; });
            if (!cancelled) { setAttempt(completed); setDraft(null); draftRef.current = null; setIndex(0); }
          }
        }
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
    // Identity owns this surface; request object changes must not discard local input.
  }, [id, submitted, installDraft, readOnly]);

  useEffect(() => {
    if (!attempt) return;
    let stopped = false;
    const subscription = listen<string>('qbank-practice-updated', async (event) => {
      if (event.payload !== attempt.id) return;
      const requestVersion = attemptMutationVersionRef.current;
      try {
        const updated = await practiceApi.getAttempt(attempt.id);
        if (!stopped && requestVersion === attemptMutationVersionRef.current) {
          setAttempt(updated);
          callbackRef.current?.();
        }
      } catch (error) {
        if (!stopped) setError(getErrorMessage(error));
      }
    });
    // Reconcile after subscribing: a fast objective/AI result may have arrived
    // between the submit response and the listener registration.
    const reconcileVersion = attemptMutationVersionRef.current;
    void subscription.then(async () => {
      const updated = await practiceApi.getAttempt(attempt.id);
      if (!stopped && reconcileVersion === attemptMutationVersionRef.current) {
        setAttempt(updated);
      }
    }).catch(() => {});
    return () => {
      stopped = true;
      void subscription.then((unlisten) => unlisten());
    };
  }, [attempt?.id]);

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
    if (!draft) return;
    const timer = setInterval(() => {
      setTick(Date.now());
      if (
        isActive !== false &&
        !draftRef.current?.deadline &&
        draftRef.current &&
        !submitRef.current
      ) {
        const next = { ...draftRef.current, elapsed_seconds: draftRef.current.elapsed_seconds + 1 };
        draftRef.current = next;
        dirtyRef.current = true;
        changeRef.current += 1;
        // Persist the stopwatch periodically without delaying answer saves.
        if (next.elapsed_seconds % 10 === 0) void flush().catch(() => {});
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [draft?.id, isActive, flush]);

  const submit = useCallback(async () => {
    if (!draftRef.current || submitRef.current || uploading) return;
    submitRef.current = true;
    setBusy(true);
    setConfirmOpen(false);
    try {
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
      const latest = draftRef.current!;
      const result = await practiceApi.submit(latest.id, latest.revision);
      dirtyRef.current = false;
      draftRef.current = null;
      setDraft(null);
      setAttempt(result);
      setSaveState('saved');
      dirtyCallbackRef.current?.(false);
      setIndex(0);
      setFilter('all');
      setError(null);
      callbackRef.current?.();
    } catch (error) {
      // The deadline task can commit before this surface flushes its last position.
      // Reconcile a clean draft; keep locally unsaved answers visible on conflict.
      const id = draftRef.current?.id;
      const completed = id && !dirtyRef.current
        ? await practiceApi.getAttempt(id).catch(() => null)
        : null;
      if (completed) {
        draftRef.current = null;
        setDraft(null);
        setAttempt(completed);
        setSaveState('saved');
        dirtyCallbackRef.current?.(false);
        setError(null);
      } else setError(getErrorMessage(error));
    } finally {
      submitRef.current = false;
      setBusy(false);
    }
  }, [flush, uploading, t]);
  const submitLatest = useRef(submit);
  submitLatest.current = submit;
  const expiredRef = useRef<string | null>(null);
  useEffect(() => {
    if (
      draft?.deadline &&
      Date.parse(draft.deadline) <= tick &&
      !uploading &&
      expiredRef.current !== draft.id
    ) {
      expiredRef.current = draft.id;
      void submitLatest.current();
    }
  }, [draft?.id, draft?.deadline, tick, uploading]);

  const leave = useCallback(async () => {
    if (uploading || busy) return;
    try {
      await flush();
      onBack();
    } catch {
      /* Keep the unsaved answers visible. */
    }
  }, [flush, onBack, uploading, busy]);
  useEffect(() => {
    if (isActive === false) return;
    return registerBackHandler(() => {
      if (sheetOpen) setSheetOpen(false);
      else if (confirmOpen) setConfirmOpen(false);
      else void leave();
      return true;
    }, BACK_PRIORITY.view);
  }, [isActive, sheetOpen, confirmOpen, leave]);

  const questions = attempt?.questions ?? draft?.questions ?? [];
  const current = questions[index];
  const results = attempt?.results ?? [];
  const result = results.find((r) => r.question_id === current?.id);
  const canLoadAnalysis = Boolean(attempt && result?.source_available === true && !readOnly);
  const canAnalyze = Boolean(canLoadAnalysis && current && liveSourceAvailable[current.id] === true);
  useEffect(() => {
    if (!current || readOnly || result?.source_available === false) return;
    let cancelled = false;
    void invoke<{ is_favorite: boolean; ai_feedback?: string | null } | null>('qbank_get_question', { questionId: current.id })
      .then((live) => {
        if (cancelled) return;
        if (live) setFavorites((values) => ({ ...values, [current.id]: live.is_favorite }));
        if (canLoadAnalysis) {
          setLiveSourceAvailable((values) => ({ ...values, [current.id]: Boolean(live) }));
          setAiFeedback((values) => ({ ...values, [current.id]: live?.ai_feedback ?? '' }));
        }
      }).catch(() => {
        if (!cancelled && canLoadAnalysis) {
          setLiveSourceAvailable((values) => ({ ...values, [current.id]: false }));
        }
      });
    return () => { cancelled = true; };
  }, [current?.id, readOnly, result?.source_available, canLoadAnalysis]);
  const refreshExplanation = useCallback(async (questionId: string) => {
    const live = await invoke<{ ai_feedback?: string | null } | null>('qbank_get_question', { questionId });
    if (mounted.current) {
      setLiveSourceAvailable((values) => ({ ...values, [questionId]: Boolean(live) }));
      setAiFeedback((values) => ({ ...values, [questionId]: live?.ai_feedback ?? '' }));
      callbackRef.current?.();
    }
  }, []);
  useEffect(() => {
    setOverrideOpen(false);
  }, [current?.id, attempt?.id]);
  const hasSubmittedAttempt = Boolean(attempt);
  const lastLoadedImageQuestionIdRef = useRef<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    const currentId = current?.id ?? null;
    if (lastLoadedImageQuestionIdRef.current !== currentId) {
      lastLoadedImageQuestionIdRef.current = currentId;
      setImages({});
    }
    if (!current) return;
    const targetImages = (current.images ?? []).filter((image) => {
      const role = normalizeQuestionImageRole(image.role);
      return role !== 'source' && (hasSubmittedAttempt || role !== 'answer');
    });
    if (targetImages.length === 0) return;
    void loadQuestionImageUrls(targetImages).then((next) => {
      if (!cancelled) setImages(next);
    });
    return () => {
      cancelled = true;
    };
  }, [current?.id, current?.images, hasSubmittedAttempt]);
  const answers = attempt?.answers ?? draft?.answers ?? {};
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
    if (!prev || prev.attemptId !== attempt.id) {
      prevGradingSnapshotRef.current = {
        attemptId: attempt.id,
        pendingCount,
        initialPendingScore: totalEarnedScorePercent,
        lastScore: totalEarnedScorePercent,
      };
      setGradingCompleteBanner((curr) => (curr?.attemptId === attempt.id ? curr : null));
      return;
    }
    if (prev.pendingCount > 0 && pendingCount === 0) {
      if (!suppressCompletionToastRef.current) {
        const message = t('batch.subjectiveGradingComplete', {
          from: prev.initialPendingScore,
          to: totalEarnedScorePercent,
        });
        showGlobalNotification('success', message);
        setGradingCompleteBanner({ attemptId: attempt.id, message });
      }
      suppressCompletionToastRef.current = false;
      prevGradingSnapshotRef.current = {
        attemptId: attempt.id,
        pendingCount: 0,
        initialPendingScore: totalEarnedScorePercent,
        lastScore: totalEarnedScorePercent,
      };
      return;
    }
    suppressCompletionToastRef.current = false;
    if (pendingCount > 0) {
      if (aiGradingCount > 0) {
        setGradingCompleteBanner(null);
      }
      prevGradingSnapshotRef.current = {
        attemptId: attempt.id,
        pendingCount,
        initialPendingScore: prev.pendingCount === 0 ? prev.lastScore : prev.initialPendingScore,
        lastScore: totalEarnedScorePercent,
      };
    } else {
      prevGradingSnapshotRef.current = {
        attemptId: attempt.id,
        pendingCount: 0,
        initialPendingScore: totalEarnedScorePercent,
        lastScore: totalEarnedScorePercent,
      };
    }
  }, [attempt, pendingCount, aiGradingCount, totalEarnedScorePercent, t]);

  useEffect(() => {
    if (!attempt || aiGradingCount === 0) return;
    let stopped = false;
    const pollId = setInterval(() => {
      const requestVersion = attemptMutationVersionRef.current;
      void practiceApi.getAttempt(attempt.id).then((updated) => {
        if (stopped || requestVersion !== attemptMutationVersionRef.current) return;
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
  }, [attempt?.id, aiGradingCount]);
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
      // Failed navigation must not resume at a question the user never reached.
      if (draftRef.current) change({ current_index: index });
      setSaveState('error');
      return false;
    } finally {
      navigatingRef.current = false;
      if (mounted.current) setNavigating(false);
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
  const question = useMemo(
    () =>
      current
        ? convertToApiQuestion({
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
          })
        : null,
    [current],
  );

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
    if (!current || readOnly || busy || favoriteRef.current || result?.source_available === false) return;
    favoriteRef.current = true;
    setBusy(true);
    try {
      const updated = await invoke<{ is_favorite: boolean }>('qbank_toggle_favorite', { questionId: current.id });
      setFavorites(values => ({ ...values, [current.id]: updated.is_favorite }));
      callbackRef.current?.();
    } catch (error) { setError(getErrorMessage(error)); }
    finally { favoriteRef.current = false; setBusy(false); }
  };
  const shortcutOptions: PracticeShortcutOptions = {
    enabled: !isSmallScreen && isActive !== false && !loading && hasFilteredMatch && !!current && !busy && !uploading && !navigating && !confirmOpen &&
      !(draft?.deadline && Date.parse(draft.deadline) <= tick),
    rootRef,
    optionKeys: question?.options?.map(option => option.key),
    primaryLabel: attempt ? 'editor.nextQuestion' : 'batch.shortcutSaveNext',
    actions: {
      previous: previousIndex != null ? () => { void navigate(previousIndex); } : undefined,
      next: nextIndex != null ? () => { void navigate(nextIndex); } : undefined,
      primary: !attempt || nextIndex != null ? () => { void navigate(nextIndex ?? index); } : undefined,
      favorite: !readOnly && result?.source_available !== false ? () => { void toggleFavorite(); } : undefined,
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
              onClick={() => {
                void navigate(i);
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
            onClick={() => setSheetOpen((open) => !open)}
          >
            <ListNumbers size={18} />
          </DsButton>
          {!hasAttempt && (
            <DsButton
              variant="ghost"
              size="icon"
              iconOnly
              disabled={busy || uploading}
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
    [hasCurrentQuestion, hasAttempt, busy, uploading, t],
  );

  const mobileSubviewEnabled = isSmallScreen && isActive !== false;
  const hasMobileSubviewHost = useMobileSubviewChrome(
    {
      title: attempt?.title ?? draft?.title ?? '',
      subtitle: hasCurrentQuestion ? formatTime(elapsed) : undefined,
      onBack: () => {
        if (!busy && !uploading) {
          void leave();
        }
      },
      rightActions: mobileHeaderRightActions,
    },
    mobileSubviewEnabled,
  );
  const useShellMobileHeader = Boolean(mobileSubviewEnabled && hasMobileSubviewHost);

  const handleRestartPractice = useCallback(async () => {
    if (!attempt) return;
    setBusy(true);
    try {
      const next = await practiceApi.create({
        id: newPracticeId(),
        scope_id: attempt.scope_id,
        title: attempt.title,
        mode: attempt.mode,
        question_ids: [],
        attempt_id: attempt.id,
        paper_id: attempt.paper_id ?? undefined,
        duration_seconds: attempt.duration_seconds ?? undefined,
      });
      installDraft(next);
      callbackRef.current?.();
    } catch (error) {
      setError(getErrorMessage(error));
    } finally {
      setBusy(false);
    }
  }, [attempt, installDraft]);

  if (loading)
    return (
      <div className="flex h-full items-center justify-center">
        <CircleNotch className="animate-spin motion-reduce:animate-none" size={24} />
      </div>
    );
  if (!current || !question)
    return (
      <div className="space-y-3 p-4">
        <p role="alert">{error ?? t('batch.noQuestions')}</p>
        <DsButton variant="outline" onClick={onBack}>
          <ArrowLeft size={16} />
          {t('common:back')}
        </DsButton>
      </div>
    );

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
      data-testid="batch-result-filter-select"
      ariaLabel={t('batch.filter')}
      value={filter}
      onValueChange={(next) => {
        setFilter(next);
        const first = results.findIndex((r) => matchesResultFilter(r, next));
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

  return (
    <div ref={rootRef} data-practice-shortcuts className="flex h-full min-h-0 flex-col bg-background">
      {useShellMobileHeader ? (
        attempt ? (
          <div
            data-testid="batch-mobile-result-bar"
            className="flex h-9 shrink-0 flex-nowrap items-center justify-between gap-2 border-b border-border/35 bg-background/95 px-3"
          >
            <div className="flex min-w-0 flex-1 items-center gap-2 overflow-x-auto scrollbar-none whitespace-nowrap text-xs">
              <span
                data-testid="batch-total-score-summary"
                className="font-mono font-semibold tabular-nums text-primary"
              >
                {t('batch.mobileScoreCompact', {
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
                  aria-label={t('batch.restart')}
                  onClick={() => void handleRestartPractice()}
                  className={cn(
                    '!h-7 !min-h-0 shrink-0 gap-1 rounded-md bg-foreground/[0.05] !px-2 text-xs font-medium text-foreground hover:bg-foreground/[0.09]',
                    coarseHitClassFor28,
                  )}
                >
                  <ArrowClockwise size={13} />
                  <span>{t('batch.restartShort', { defaultValue: '重练' })}</span>
                </DsButton>
              )}
            </div>
          </div>
        ) : null
      ) : (
        <div
          data-testid="batch-desktop-toolbar"
          className="@container flex h-9 shrink-0 flex-nowrap items-center gap-1.5 overflow-x-auto scrollbar-none border-b border-border/35 bg-background/95 px-2.5 backdrop-blur-sm"
        >
          {!hideBackButton && (
            <DsButton
              variant="ghost"
              size="icon"
              iconOnly
              aria-label={t('common:back')}
              title={t('common:back')}
              disabled={busy || uploading}
              onClick={() => void leave()}
              className={cn(
                '!h-7 !w-7 !min-h-0 !min-w-0 shrink-0 !p-0 text-muted-foreground hover:text-foreground',
                coarseHitClassFor28,
              )}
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
                  {hasPartialScores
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
                      })}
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
                        className={cn(
                          '!h-7 !w-7 !min-h-0 !min-w-0 shrink-0 !p-0 text-muted-foreground hover:text-foreground',
                          coarseHitClassFor28,
                        )}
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
              onClick={() => setSheetOpen(!sheetOpen)}
              className={cn(
                '!h-7 !min-h-0 shrink-0 gap-1 !px-2 text-xs text-muted-foreground hover:text-foreground',
                coarseHitClassFor28,
              )}
            >
              <ListNumbers size={15} />
              <span className="hidden @[680px]:inline">{t('batch.answerSheet')}</span>
            </DsButton>
            {!attempt && (
              <DsButton
                size="sm"
                disabled={busy || uploading}
                onClick={() => setConfirmOpen(true)}
                className={cn('!h-7 !min-h-0 shrink-0 gap-1 !px-2.5 text-xs', coarseHitClassFor28)}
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
                aria-label={t('batch.restart')}
                onClick={() => void handleRestartPractice()}
                className={cn(
                  '!h-7 !min-h-0 shrink-0 gap-1 rounded-md border border-border/50 bg-foreground/[0.03] !px-2 text-xs font-medium text-foreground hover:bg-foreground/[0.07]',
                  coarseHitClassFor28,
                )}
              >
                <ArrowClockwise size={14} />
                {t('batch.restart')}
              </DsButton>
            )}
          </div>
        </div>
      )}
      {/* 2px 顶部细进度线 */}
      <div className="h-0.5 flex-shrink-0 bg-border/40" aria-hidden="true">
        <div
          className="h-full bg-primary transition-[width] duration-300 ease-out"
          style={{ width: `${questions.length > 0 ? ((index + 1) / questions.length) * 100 : 0}%` }}
        />
      </div>
      {error && (
        <div
          className="flex flex-wrap items-center gap-2 border-b border-border/40 bg-muted/50 px-4 py-2 text-xs text-destructive"
          role="alert"
        >
          <WarningCircle size={14} className="shrink-0 text-destructive" aria-hidden="true" />
          <span className="min-w-0 flex-1 break-words">{error}</span>
          {draft && (
            <DsButton variant="outline" size="sm" onClick={() => void flush().catch(() => {})} className="!h-7 !px-2.5 text-xs">
              <ArrowClockwise size={14} />
              {t('common:actions.retry')}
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
      <div className="@container/batch-stage relative flex min-h-0 flex-1 overflow-hidden">
        <ScrollArea
          className="min-w-0 flex-1"
          viewportClassName="h-full px-4 py-6 sm:px-8 sm:py-8"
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
          <div className="mx-auto w-full max-w-[50rem] space-y-6">
            <div className="flex items-center gap-2">
              <span className="font-mono text-xs font-medium tabular-nums text-muted-foreground">
                {index + 1} / {questions.length}
              </span>
              <span className="rounded-md bg-foreground/[0.04] px-2 py-0.5 text-xs text-muted-foreground">
                {t(`questionType.${question.questionType}`)}
              </span>
              {!readOnly && result?.source_available !== false && (
                <DsButton variant="ghost" size="icon" iconOnly
                  aria-label={t('editor.favorite')} title={t('editor.favorite')}
                  aria-pressed={favorites[question.id] ?? current.is_favorite}
                  disabled={busy}
                  onClick={() => void toggleFavorite()}
                  className="!h-9 !w-9 sm:!h-7 sm:!w-7 text-muted-foreground hover:text-foreground">
                  <Star size={15} weight={(favorites[question.id] ?? current.is_favorite) ? 'fill' : 'regular'} className={(favorites[question.id] ?? current.is_favorite) ? 'text-warning' : undefined} />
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
                    '!h-9 sm:!h-7 !px-2 text-xs',
                    marked.includes(question.id) ? 'text-warning' : 'text-muted-foreground hover:text-foreground',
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
              <QuestionMaterialView materials={question.materials} canRevealAnswer={hasSubmittedAttempt} />
            )}
            <div className="w-full min-w-0 max-w-[50rem] text-base sm:text-lg leading-[1.72] text-foreground [&_.katex]:leading-normal">
              <MarkdownRenderer content={question.content} />
            </div>
            {(current.images ?? [])
              .filter((image) => {
                const role = normalizeQuestionImageRole(image.role);
                return role !== 'source' && role !== 'answer';
              })
              .map((image) =>
                images[image.id] && images[image.id] !== 'error' ? (
                  <img
                    key={image.id}
                    src={images[image.id]}
                    alt={image.name}
                    className="max-h-[600px] max-w-full rounded-lg border border-border/40 object-contain"
                  />
                ) : (
                  <p key={image.id} className="text-sm text-destructive">
                    {t('batch.imageMissing')}
                  </p>
                ),
              )}
          {attempt &&
            (question.questionType === 'single_choice' ||
              question.questionType === 'multiple_choice' ||
              question.questionType === 'indefinite_choice' ||
              (question.questionType === 'other' &&
                Boolean(question.options?.some((opt) => opt.content?.trim())))) &&
            !!question.options?.length && (
            <div className="space-y-2.5">
              {question.options.map((option) => {
                const userSelected = (answers[question.id] ?? '').includes(option.key);
                const isOptionCorrect = (question.answer ?? '').toUpperCase().includes(option.key.toUpperCase());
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
              <div className="ui-rise-in motion-reduce:animate-none space-y-4 border-t border-border/45 pt-4">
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
                        'flex flex-wrap items-center gap-2 rounded-xl border px-3.5 py-2.5 text-sm font-medium',
                        verdictClass === 'correct'
                          ? 'border-success/35 bg-success/[0.07] text-success'
                          : verdictClass === 'partial'
                            ? 'border-warning/40 bg-warning/[0.09] text-warning'
                            : verdictClass === 'wrong'
                              ? 'border-destructive/30 bg-destructive/[0.05] text-destructive'
                              : verdictClass === 'unanswered'
                                ? 'border-border/50 bg-muted/40 text-muted-foreground'
                                : 'border-warning/35 bg-warning/[0.07] text-warning',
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
                {result && (!result.source_available || liveSourceAvailable[question.id] === false) && (
                  <p className="text-xs text-muted-foreground">{t('batch.sourceUnavailable')}</p>
                )}
                <div className={cn(!imageAnswer ? 'grid gap-3 sm:grid-cols-2' : 'space-y-3')}>
                  <div className="min-w-0 rounded-xl border border-border/40 bg-card/40 p-3.5">
                    <h4 className="mb-1.5 text-xs font-medium text-muted-foreground">{t('batch.yourAnswer')}</h4>
                    {imageAnswer ? (
                      <ImageAnswerDisplay images={imageAnswer.images} text={imageAnswer.text} />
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
                <QuestionExplanation
                  key={`${attempt.id}:${question.id}`}
                  questionId={question.id}
                  explanation={question.explanation}
                  aiFeedback={aiFeedback[question.id]}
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
                      <p className="break-words text-destructive">{saved.error}</p>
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
                {result?.status === 'failed' && !readOnly && (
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
                {(result?.status === 'pending' || result?.status === 'failed') && !readOnly && (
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
                          className="h-8 w-20 rounded-md border border-border bg-background px-2 font-mono text-base sm:text-xs tabular-nums text-foreground focus:outline-none focus:ring-2 focus:ring-primary/40"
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
                          variant="primary"
                          size="sm"
                          disabled={busy}
                          data-testid="practice-manual-override-save"
                          onClick={async () => {
                            const trimmedInput = overrideScoreInput.trim();
                            const parsed = trimmedInput === '' ? 0 : Number(trimmedInput);
                            const clampedScore = Number.isFinite(parsed)
                              ? Math.max(0, Math.min(100, Math.round(parsed)))
                              : 0;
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
                                clampedScore >= 80,
                                clampedScore,
                              );
                              attemptMutationVersionRef.current += 1;
                              const key = `${attempt.id}:${question.id}`;
                              const updatedResult = updated.results.find((r) => r.question_id === question.id);
                              setLocalOverrideMeta((prev) => ({
                                ...prev,
                                [key]: {
                                  score: updatedResult?.score ?? clampedScore,
                                  status: updatedResult?.status ?? (clampedScore === 0 ? 'incorrect' : clampedScore >= 80 ? 'correct' : 'partial'),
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
                      </div>
                    )}
                  </div>
                )}
                <QuestionFollowUpBar
                  key={question.id}
                  question={question}
                  examId={current.exam_id || attempt.scope_id}
                  userAnswer={answers[question.id]}
                  isCorrect={result?.is_correct}
                  readOnly={readOnly}
                  sourceAvailable={result?.source_available !== false}
                />
              </div>
            )}
          </div>
          )}
        </ScrollArea>
        {sheetOpen && (
          <>
            <aside className="hidden w-60 shrink-0 overflow-y-auto border-l border-border/35 bg-background/60 p-3.5 @[900px]/batch-stage:block">
              {sheet}
            </aside>
            <div
              data-testid="batch-answer-sheet-drawer"
              className="absolute inset-0 z-20 flex justify-end @[900px]/batch-stage:hidden"
            >
              <div
                aria-hidden="true"
                className="flex-1 bg-background/55 backdrop-blur-[1px]"
                onClick={() => setSheetOpen(false)}
              />
              <aside
                aria-label={t('batch.answerSheet')}
                className="flex h-full w-72 max-w-[84%] flex-col border-l border-border/50 bg-background shadow-xl"
              >
                <div className="flex h-10 shrink-0 items-center justify-between border-b border-border/35 px-3.5">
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
          </>
        )}
      </div>
      <div className="flex items-center justify-between gap-2 border-t border-border/35 bg-background/95 px-4 py-2.5 pb-[max(0.625rem,var(--mobile-safe-area-bottom,0px))]">
        <div className="mx-auto flex w-full max-w-[50rem] items-center justify-between gap-3">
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
          <div className="flex flex-col items-center gap-0.5">
            <span className="px-2.5 font-mono text-xs tabular-nums text-muted-foreground">
              {hasFilteredMatch ? `${activeIndex + 1} / ${questions.length}` : `0 / ${questions.length}`}
            </span>
            {!isSmallScreen && (
              <span className="hidden lg:inline text-2xs text-muted-foreground/60">
                {attempt ? t('batch.inlineReviewNavHint') : t('batch.inlineNavHint')}
              </span>
            )}
          </div>
          <DsButton
            variant="ghost"
            size="sm"
            disabled={busy || uploading || navigating || nextIndex == null}
            onClick={() => nextIndex != null && void navigate(nextIndex)}
            className="text-foreground hover:bg-foreground/[0.04]"
          >
            {t('editor.nextQuestion')}
            <ArrowRight size={15} />
          </DsButton>
        </div>
      </div>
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
          <DsButton disabled={busy || uploading} onClick={() => void submit()}>
            <PaperPlaneRight size={16} />
            {t('batch.submit')}
          </DsButton>
        </DsDialogFooter>
      </DsDialog>
    </div>
  );
}
