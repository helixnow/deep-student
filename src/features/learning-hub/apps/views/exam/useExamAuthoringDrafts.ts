import { useState, useEffect, useCallback, useMemo, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { invoke } from '@tauri-apps/api/core';
import { TauriAPI, type ExamSheetSessionDetail } from '@/utils/tauriApi';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { addTypedEventListener, dispatchTypedEvent } from '@/events';
import { QBANK_REFRESH_EVENT } from '@/events/qbank';
import { debugLog } from '@/debug-panel/debugMasterSwitch';
import { getErrorMessage } from '@/utils/errorUtils';
import {
  selectActiveTaskForExam,
  selectTasksForExam,
  useQbankGenerationStore,
} from '@/stores/qbankGenerationStore';
import {
  extractAuthoringDraftAttribution,
  QBANK_OPEN_GENERATION_DRAFT_EVENT,
  type PendingAuthoringDraftView,
  type QbankGenerationTask,
  type QbankOpenGenerationDraftDetail,
} from '@/types/qbankGeneration';
import type { ImportDraftResponse } from '@/components/ExamSheetUploader';
import type { ViewMode } from './ExamViewPrimitives';

interface AuthoringDraftDetail {
  job_id: string;
  version: number;
  metadata?: ImportDraftResponse['model_route'];
  document: NonNullable<ImportDraftResponse['draft_document']>;
}

function readAuthoringDraft(jobId: string) {
  return invoke<AuthoringDraftDetail>('qbank_get_authoring_draft', { jobId });
}

// 一键确认只适用于用户看到的那一版完整批次，不能从其他修订推断要提交的 ID。
function matchingQuestionIds(
  draft: Pick<PendingAuthoringDraftView, 'job_id' | 'version' | 'question_count'>,
  source: Pick<AuthoringDraftDetail, 'job_id' | 'version'> | undefined,
  questions?: ReadonlyArray<{ local_id?: string }>,
): string[] | undefined {
  if (source?.job_id !== draft.job_id || source.version !== draft.version) return;
  if (!Array.isArray(questions) || questions.length !== draft.question_count) return;
  const ids = questions.map(question => question.local_id);
  if (ids.some(id => typeof id !== 'string' || !id.trim()) || new Set(ids).size !== ids.length) return;
  return ids;
}

export interface UseExamAuthoringDraftsOptions {
  sessionId: string;
  sessionDetail: ExamSheetSessionDetail | null;
  setSessionDetail: (detail: ExamSheetSessionDetail | null) => void;
  latestSessionIdRef: RefObject<string>;
  questionsLength: number;
  loadQuestions: () => Promise<void>;
  refreshQuestionsAndStats: () => Promise<void>;
  switchViewMode: (mode: ViewMode) => void;
}

/**
 * 题库导入断点续导、AI 生成后台任务与待确认草稿池管理：
 * - 拉取 `qbank_list_authoring_drafts` / `qbank_list_generation_tasks` 并监听 `qbank:refresh`
 * - 监听 `QBANK_OPEN_GENERATION_DRAFT_EVENT` 打开 AI 出题面板
 * - 审阅 / 一键确认入库待确认草稿、`handleResumeImport` 断点续导
 */
export function useExamAuthoringDrafts({
  sessionId,
  sessionDetail,
  setSessionDetail,
  latestSessionIdRef,
  questionsLength,
  loadQuestions,
  refreshQuestionsAndStats,
  switchViewMode,
}: UseExamAuthoringDraftsOptions) {
  const { t } = useTranslation(['exam_sheet', 'common', 'learningHub', 'review']);

  // AI 出题面板开关（MVP：ai-question-generation-feasibility-2026-09-07.md）
  const [showAiGenerationPanel, setShowAiGenerationPanel] = useState(false);
  const [aiGenerationTarget, setAiGenerationTarget] = useState<{ taskId?: string | null; jobId?: string | null } | null>(null);
  const [confirmingDraftJobId, setConfirmingDraftJobId] = useState<string | null>(null);

  const generationTasksMap = useQbankGenerationStore((state) => state.tasks);
  const activeGenerationTask = useMemo(
    () => selectActiveTaskForExam(generationTasksMap, sessionId) ?? null,
    [generationTasksMap, sessionId],
  );
  const completedGenerationTaskSignature = useMemo(
    () =>
      selectTasksForExam(generationTasksMap, sessionId)
        .filter((task) => task.status === 'completed')
        .map((task) => `${task.id}:${task.authoringResult?.job_id ?? ''}`)
        .join(','),
    [generationTasksMap, sessionId],
  );

  // 断点续导：检测 importing 状态
  const isImportingSession = sessionDetail?.summary.status === 'importing';
  const [isResuming, setIsResuming] = useState(false);
  const [resumedImportDraft, setResumedImportDraft] = useState<ImportDraftResponse | null>(null);
  const [resumeError, setResumeError] = useState<string | null>(null);
  const [showImportAudit, setShowImportAudit] = useState(false);
  const [pendingAuthoringDrafts, setPendingAuthoringDrafts] = useState<PendingAuthoringDraftView[]>([]);

  useEffect(() => {
    let cancelled = false;
    const refresh = () => {
      void Promise.all([
        invoke<Array<{ job_id: string; version: number; question_count: number; status: string; created_at?: string }>>(
          'qbank_list_authoring_drafts',
          { examId: sessionId },
        ),
        invoke<QbankGenerationTask[]>('qbank_list_generation_tasks', {
          examId: sessionId,
          limit: 10,
        }).catch(() => null),
      ])
        .then(async ([rawDrafts, listedTasks]) => {
          if (cancelled) return;
          const tasksList = Array.isArray(listedTasks) ? listedTasks : [];
          if (tasksList.length > 0) {
            useQbankGenerationStore.getState().upsertTasks(tasksList);
          }
          const storeTasks = selectTasksForExam(useQbankGenerationStore.getState().tasks, sessionId);
          const taskByJobId = new Map<string, QbankGenerationTask>();
          for (const task of [...tasksList, ...storeTasks]) {
            const jid = task.authoringResult?.job_id;
            if (jid && !taskByJobId.has(jid)) taskByJobId.set(jid, task);
          }

          // 演示/旧后端可能对未知命令返回 null；非数组一律按“没有草稿”处理
          const drafts = Array.isArray(rawDrafts) ? rawDrafts : [];
          if (drafts.length === 0) {
            if (!cancelled) setPendingAuthoringDrafts([]);
            return;
          }

          const enriched = await Promise.all(
            drafts.map(async (draft, index): Promise<PendingAuthoringDraftView> => {
              const matchedTask = taskByJobId.get(draft.job_id);
              if (matchedTask?.authoringResult) {
                const result = matchedTask.authoringResult;
                return {
                  ...draft,
                  ...extractAuthoringDraftAttribution(result.model_route, { defaultOrigin: 'ai_generation' }),
                  taskId: matchedTask.id,
                  localIds: matchingQuestionIds(draft, result, result.document?.questions ?? matchedTask.drafts),
                };
              }
              if (index < 5) {
                try {
                  const full = await readAuthoringDraft(draft.job_id);
                  return {
                    ...draft,
                    ...extractAuthoringDraftAttribution(full?.metadata),
                    taskId: null,
                    localIds: matchingQuestionIds(draft, full, full?.document?.questions),
                  };
                } catch {
                  // 详情读取失败时保留基础草稿项与默认归属
                }
              }
              return { ...draft, ...extractAuthoringDraftAttribution(null), taskId: null };
            }),
          );
          if (!cancelled) setPendingAuthoringDrafts(enriched);
        })
        .catch((error) => {
          debugLog.warn('[ExamContentView] Pending drafts unavailable:', error);
        });
    };
    setPendingAuthoringDrafts([]);
    refresh();
    const stopRefresh = addTypedEventListener(QBANK_REFRESH_EVENT, refresh);
    return () => {
      cancelled = true;
      stopRefresh();
    };
  }, [sessionId, questionsLength, completedGenerationTaskSignature]);

  useEffect(() => {
    return addTypedEventListener<QbankOpenGenerationDraftDetail>(QBANK_OPEN_GENERATION_DRAFT_EVENT, detail => {
      if (!detail || detail.examId !== sessionId) return;
      setAiGenerationTarget({
        taskId: detail.taskId ?? null,
        jobId: detail.jobId ?? null,
      });
      setShowAiGenerationPanel(true);
    });
  }, [sessionId]);

  // 会话切换时清理上一会话的恢复导入状态
  useEffect(() => {
    setIsResuming(false);
    setResumeError(null);
    setResumedImportDraft(null);
  }, [sessionId]);

  const handleReviewPendingDraft = useCallback(async (pending: PendingAuthoringDraftView, loaded?: AuthoringDraftDetail) => {
    if (latestSessionIdRef.current !== sessionId) return;
    if (pending.origin === 'ai_generation') {
      setAiGenerationTarget({ taskId: pending.taskId ?? null, jobId: pending.job_id });
      setShowAiGenerationPanel(true);
      return 'ai';
    }
    try {
      const draft = loaded ?? await readAuthoringDraft(pending.job_id);
      if (latestSessionIdRef.current !== sessionId) return;
      if (draft?.job_id !== pending.job_id || !Array.isArray(draft.document?.questions)) {
        throw new Error(t('exam_sheet:uploader.draft_unavailable'));
      }
      const detail = sessionDetail ?? await TauriAPI.getExamSheetSessionDetail(sessionId);
      if (latestSessionIdRef.current !== sessionId) return;
      if (!detail) throw new Error(t('exam_sheet:uploader.draft_unavailable'));
      setResumedImportDraft({
        ...detail,
        draft_job_id: draft.job_id,
        draft_version: draft.version,
        draft_document: draft.document,
        model_route: draft.metadata,
        committed: false,
      });
      switchViewMode('upload');
      return 'upload';
    } catch (error) {
      if (latestSessionIdRef.current === sessionId) showGlobalNotification('error', getErrorMessage(error));
    }
  }, [latestSessionIdRef, sessionId, sessionDetail, switchViewMode, t]);

  const handleConfirmPendingDraft = useCallback(async (draft: PendingAuthoringDraftView) => {
    if (confirmingDraftJobId !== null) return;
    setConfirmingDraftJobId(draft.job_id);
    let committing = false;
    try {
      const full = draft.localIds === undefined ? await readAuthoringDraft(draft.job_id) : undefined;
      if (latestSessionIdRef.current !== sessionId) return;
      const localIds = draft.localIds ?? matchingQuestionIds(draft, full, full?.document?.questions);
      if (!localIds?.length) {
        await handleReviewPendingDraft(draft, full);
        return;
      }
      committing = true;
      const created = await invoke<{ committed: boolean; imported_count: number }>(
        'qbank_commit_authoring_draft',
        {
          jobId: draft.job_id,
          expectedVersion: draft.version,
          selectedLocalIds: localIds,
        },
      );
      if (!created?.committed) {
        throw new Error(t('exam_sheet:uploader.commit_not_confirmed'));
      }
      committing = false;
      if (draft.taskId) {
        useQbankGenerationStore.getState().removeTask(draft.taskId);
      }
      setPendingAuthoringDrafts((prev) => prev.filter((item) => item.job_id !== draft.job_id));
      await refreshQuestionsAndStats();
      dispatchTypedEvent(QBANK_REFRESH_EVENT, { examId: sessionId });
      showGlobalNotification(
        'success',
        t('exam_sheet:aiGeneration.importSuccess', {
          count: created.imported_count,
          defaultValue: `已确认并导入 ${created.imported_count} 道题目到题库`,
        }),
      );
    } catch (error) {
      if (latestSessionIdRef.current !== sessionId) return;
      if (!committing) {
        showGlobalNotification('error', getErrorMessage(error));
        return;
      }
      debugLog.warn('[ExamContentView] Direct confirm pending draft failed, falling back to review:', error);
      const target = await handleReviewPendingDraft(draft);
      if (!target || latestSessionIdRef.current !== sessionId) return;
      const reason = getErrorMessage(error);
      showGlobalNotification(
        'warning',
        target === 'upload'
          ? t('exam_sheet:aiGeneration.reviewOpenedAfterError', { error: reason })
          : t('exam_sheet:uploader.import_failed_prefix', { error: reason }),
      );
    } finally {
      setConfirmingDraftJobId(null);
    }
  }, [confirmingDraftJobId, handleReviewPendingDraft, latestSessionIdRef, refreshQuestionsAndStats, sessionId, t]);

  const handleResumeImport = useCallback(async () => {
    if (!sessionId || isResuming) return;
    setIsResuming(true);
    setResumeError(null);
    try {
      const detail = await TauriAPI.resumeQuestionImport(sessionId);
      if (latestSessionIdRef.current !== sessionId) return;
      if ((detail as ImportDraftResponse).draft_job_id) {
        setResumedImportDraft(detail as ImportDraftResponse);
        switchViewMode('upload');
        return;
      }
      setSessionDetail(detail);
      await loadQuestions();
      showGlobalNotification('success', t('exam_sheet:uploader.resume_success'));
    } catch (err: unknown) {
      if (latestSessionIdRef.current !== sessionId) return;
      const msg = getErrorMessage(err);
      setResumeError(msg);
      debugLog.error('[ExamContentView] resume import failed:', err);
    } finally {
      if (latestSessionIdRef.current === sessionId) {
        setIsResuming(false);
      }
    }
  }, [latestSessionIdRef, sessionId, isResuming, setSessionDetail, loadQuestions, switchViewMode, t]);

  const handleOpenAiGeneration = useCallback(() => {
    setAiGenerationTarget(null);
    setShowAiGenerationPanel(true);
  }, []);

  const handleOpenGenerationProgress = useCallback(() => {
    if (!activeGenerationTask) return;
    setAiGenerationTarget({ taskId: activeGenerationTask.id, jobId: null });
    setShowAiGenerationPanel(true);
  }, [activeGenerationTask]);

  return {
    isImportingSession,
    isResuming,
    resumedImportDraft,
    setResumedImportDraft,
    resumeError,
    showImportAudit,
    setShowImportAudit,
    showAiGenerationPanel,
    setShowAiGenerationPanel,
    aiGenerationTarget,
    setAiGenerationTarget,
    confirmingDraftJobId,
    activeGenerationTask,
    pendingAuthoringDrafts,
    handleReviewPendingDraft,
    handleConfirmPendingDraft,
    handleResumeImport,
    handleOpenAiGeneration,
    handleOpenGenerationProgress,
  };
}
