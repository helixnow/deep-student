/**
 * 题目集 AI 出题 Hook（后台任务版，2026-09-09）
 *
 * 与 MVP 版本的差异：
 * - 不再监听 SSE 流式事件（后端已后台化），改为「提交任务 → 全局 store 跟踪 → 面板读结果」
 * - 不再有 180s 前端看门狗（超时由后端 120s 空闲超时 + 任务状态收敛负责）
 * - 组件卸载不再取消任务（这是后台化的核心诉求）
 *
 * 任务状态由 `useQbankGenerationTasks`（App 壳层常驻）统一刷新；
 * 本 hook 只负责「提交 / 取消 / 恢复该题目集的任务列表」。
 */

import { useCallback, useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { nanoid } from 'nanoid';

import { debugLog } from '@/debug-panel/debugMasterSwitch';
import i18n from '@/i18n';
import { useQbankGenerationStore } from '@/stores/qbankGenerationStore';
import { getErrorMessage } from '@/utils/errorUtils';
import type {
  GeneratedQuestionDraft,
  QbankGenerationRequestPayload,
  QbankGenerationTask,
} from '@/types/qbankGeneration';

const UNCONFIGURED_MODEL_ERROR_RE =
  /(?:未|尚未)配置.*(?:模型|api|key|密钥)|(?:模型|api\s*key|api|key|密钥).*(?:未|尚未)(?:配置|设置)|未检测到可用.*(?:模型|api|key|密钥)|没有可用.*(?:模型|api|key|密钥)|找不到.*(?:模型|api|key|密钥)|(?:模型|api\s*key).*(?:不可用|已禁用)|(?:请先|先在|请前往).*(?:(?:配置|设置|添加).*(?:模型|api|key|密钥)|(?:模型|api|key|密钥).*(?:配置|设置))|no\s+(?:[\w-]+\s+){0,5}(?:model|api\s*key|provider|config)|(?:model|api\s*key|provider)\s*(?:is\s*)?(?:not\s+(?:set|configured|found|available)|missing|required|disabled)|missing\s+api\s*key|model[_\s-]*not[_\s-]*configured|no_active_model|config_not_found/i;

export function isUnconfiguredModelError(message: string | null | undefined): boolean {
  if (!message) return false;
  return UNCONFIGURED_MODEL_ERROR_RE.test(message);
}

export function formatQbankGenerationError(error: unknown): string {
  const rawMessage = getErrorMessage(error);
  if (isUnconfiguredModelError(rawMessage)) {
    return i18n.t('exam_sheet:aiGeneration.modelNotConfigured', {
      defaultValue: '未检测到可用的 AI 模型或 API Key，请先在「设置 → API 与模型」中完成配置后再试。',
    });
  }
  return rawMessage;
}

// 类型从共享定义处再导出，保持既有 import 路径兼容
export type {
  GeneratedQuestionDraft,
  GeneratedQuestionOption,
  QuestionGenerationSpec,
  QbankGenerationRequestPayload,
  QbankGenerationTask,
  QbankGenerationTaskStatus,
  SkippedReference,
} from '@/types/qbankGeneration';

/** 面板关心的任务视图（无任务时为 undefined） */
export interface UseQbankAiGenerationResult {
  /** 当前跟踪的任务（提交后由 store 更新） */
  task: QbankGenerationTask | undefined;
  /** 是否正在提交（invoke 往返） */
  submitting: boolean;
  /** 提交阶段的错误（任务运行阶段的错误在 task.error） */
  submitError: string | null;
  /** 提交出题任务；返回创建的任务视图 */
  startGeneration: (
    request: Omit<QbankGenerationRequestPayload, 'stream_session_id'>,
  ) => Promise<QbankGenerationTask>;
  /** 请求取消当前任务（后端收尾后任务状态变为 cancelled） */
  cancelGeneration: () => Promise<void>;
  /** 重置面板状态（不取消任务，任务仍在后台跑） */
  resetState: () => void;
  /** 切换到某个历史任务（面板预览用） */
  selectTask: (taskId: string | null) => void;
}

export interface UseQbankAiGenerationOptions {
  /** 指定要直接展示的任务 ID（例如从待确认草稿或完成通知点入） */
  initialTaskId?: string | null;
  /** 指定要通过草稿 jobId 定位的任务 */
  initialDraftJobId?: string | null;
}

export function useQbankAiGeneration(
  examId: string,
  options?: UseQbankAiGenerationOptions,
): UseQbankAiGenerationResult {
  const initialTaskId = options?.initialTaskId ?? null;
  const initialDraftJobId = options?.initialDraftJobId ?? null;
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [taskId, setTaskId] = useState<string | null>(initialTaskId);

  const upsertTask = useQbankGenerationStore((state) => state.upsertTask);
  const upsertTasks = useQbankGenerationStore((state) => state.upsertTasks);
  const task = useQbankGenerationStore((state) =>
    taskId ? state.tasks[taskId] : undefined,
  );

  useEffect(() => {
    if (initialTaskId) {
      setTaskId(initialTaskId);
    }
  }, [initialTaskId]);

  // 打开面板时恢复该题目集的任务列表（关闭面板/重启后仍能取回未确认的待入库结果）
  useEffect(() => {
    if (!examId) return;
    let cancelled = false;
    void Promise.all([
      invoke<QbankGenerationTask[]>('qbank_list_generation_tasks', {
        examId,
        limit: 20,
      }),
      invoke<Array<{ job_id: string }>>('qbank_list_authoring_drafts', {
        examId,
      }).catch(() => null),
    ])
      .then(([tasks, pendingDrafts]) => {
        if (cancelled) return;
        const list = Array.isArray(tasks) ? tasks : [];
        upsertTasks(list);
        if (initialTaskId) {
          setTaskId(initialTaskId);
          return;
        }
        if (initialDraftJobId) {
          const matched = list.find((item) => item.authoringResult?.job_id === initialDraftJobId);
          if (matched) {
            setTaskId(matched.id);
          }
          return;
        }
        const pendingJobIds = Array.isArray(pendingDrafts)
          ? new Set(pendingDrafts.map((d) => d.job_id))
          : null;
        // 优先跟踪活跃任务；其次跟踪仍处于待确认状态的最新已完成任务（避免重新选中已提交入库的旧任务）
        const active = list.find((item) => item.status === 'queued' || item.status === 'running');
        const pendingCompleted = list.find(
          (item) =>
            item.status === 'completed'
            && item.drafts.length > 0
            && (pendingJobIds === null
              || (item.authoringResult?.job_id != null && pendingJobIds.has(item.authoringResult.job_id))),
        );
        const candidate = active ?? pendingCompleted ?? null;
        if (candidate) {
          setTaskId((prev) => prev ?? candidate.id);
        }
      })
      .catch((error) => {
        debugLog.warn('[useQbankAiGeneration] 恢复任务列表失败:', getErrorMessage(error));
      });
    return () => {
      cancelled = true;
    };
  }, [examId, initialDraftJobId, initialTaskId, upsertTasks]);

  const startGeneration = useCallback(
    async (
      request: Omit<QbankGenerationRequestPayload, 'stream_session_id'>,
    ): Promise<QbankGenerationTask> => {
      setSubmitting(true);
      setSubmitError(null);
      try {
        const view = await invoke<QbankGenerationTask>(
          'qbank_ai_generate_questions',
          {
            request: { ...request, stream_session_id: nanoid(12) },
          },
        );
        upsertTask(view);
        setTaskId(view.id);
        debugLog.info('[useQbankAiGeneration] 出题任务已提交:', view.id);
        return view;
      } catch (error) {
        const message = formatQbankGenerationError(error);
        setSubmitError(message);
        debugLog.error('[useQbankAiGeneration] 提交出题任务失败:', getErrorMessage(error));
        throw new Error(message);
      } finally {
        setSubmitting(false);
      }
    },
    [upsertTask],
  );

  const cancelGeneration = useCallback(async () => {
    if (!taskId) return;
    try {
      const view = await invoke<QbankGenerationTask | null>(
        'qbank_cancel_generation_task',
        { taskId },
      );
      if (view) upsertTask(view);
    } catch (error) {
      debugLog.warn('[useQbankAiGeneration] 取消出题任务失败:', getErrorMessage(error));
    }
  }, [taskId, upsertTask]);

  const resetState = useCallback(() => {
    setTaskId(null);
    setSubmitError(null);
  }, []);

  const selectTask = useCallback((nextTaskId: string | null) => {
    setTaskId(nextTaskId);
  }, []);

  return {
    task,
    submitting,
    submitError,
    startGeneration,
    cancelGeneration,
    resetState,
    selectTask,
  };
}

/** 从任务草稿派生「是否还有未入库结果」 */
export function hasImportableDrafts(task: QbankGenerationTask | undefined): boolean {
  return Boolean(task && task.status === 'completed' && task.drafts.length > 0);
}

/** 便捷取草稿（面板渲染用） */
export function taskDrafts(
  task: QbankGenerationTask | undefined,
): GeneratedQuestionDraft[] {
  return task?.drafts ?? [];
}
