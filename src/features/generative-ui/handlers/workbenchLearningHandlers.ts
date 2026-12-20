/**
 * Workbench 场景 learning action handlers — 走 workbenchBus 确定性路由
 */

import i18next from 'i18next';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { getTodayLearningSnapshot } from '@/features/learning-today/todayLearningStore';
import { openTodayReviewTarget } from '@/features/learning-today/openTodayReview';
import { fileManager } from '@/utils/fileManager';
import type { GenerativeActionDefinition } from '../types';

/** Fallback labels resolve on read so module-level handler maps follow language switches. */
function fallbackLabel(key: string, defaultValue: string): string {
  const text = i18next.t(`generativeUi:${key}`, { defaultValue });
  return typeof text === 'string' && text ? text : defaultValue;
}

// The public workbench entry includes app views. Load it only when an action opens one.
const loadWorkbenchBus = async () => (await import('@/features/workbench')).workbenchBus;

const FLASHCARDS_DUE_ACTIVATE = {
  typeId: 'flashcards',
  instanceKey: '',
  action: 'startReview',
  payload: { screen: 'session', mode: 'due' } as const,
  fallbackLaunch: {
    typeId: 'flashcards',
    reason: 'api' as const,
    payload: { screen: 'session', mode: 'due' } as const,
  },
};

export interface WorkbenchLearningHandlerLabels {
  startReview?: string;
  openQbank?: string;
  exportPlan?: string;
  openTaskDashboard?: string;
  reviewNotes?: string;
  reviewMistakes?: string;
}

export interface WorkbenchLearningHandlerOptions {
  getPlanMarkdown?: () => string | null | undefined;
  planTitle?: string;
}

export function createWorkbenchLearningHandlers(
  labels: WorkbenchLearningHandlerLabels = {},
  options?: WorkbenchLearningHandlerOptions,
): Record<string, GenerativeActionDefinition> {
  return {
    'start-review': {
      id: 'start-review',
      get label() { return labels.startReview ?? fallbackLabel('workbench.briefing.start_review', '开始复习'); },
      riskLevel: 'low',
      handler: async () => {
        // 没有到期卡片、只有错题 / 笔记到期时，「开始复习」进对应复习而不是空的闪卡队列
        const today = getTodayLearningSnapshot();
        if (today.cards === 0 && today.mistakes > 0) openTodayReviewTarget('mistakes');
        else if (today.cards === 0 && today.notes > 0) openTodayReviewTarget('notes');
        else await (await loadWorkbenchBus()).activateDetailed(FLASHCARDS_DUE_ACTIVATE);
      },
    },
    'review-mistakes': {
      id: 'review-mistakes',
      get label() { return labels.reviewMistakes ?? fallbackLabel('workbench.dashboard.review_mistakes', '复习错题'); },
      riskLevel: 'low',
      handler: async () => {
        openTodayReviewTarget('mistakes');
      },
    },
    'open-qbank': {
      id: 'open-qbank',
      get label() { return labels.openQbank ?? fallbackLabel('workbench.briefing.open_qbank', '打开题目集'); },
      riskLevel: 'low',
      handler: async () => {
        (await loadWorkbenchBus()).launch({ typeId: 'exam', reason: 'api' });
      },
    },
    'export-plan': {
      id: 'export-plan',
      get label() { return labels.exportPlan ?? fallbackLabel('research.actions.export_plan', '导出计划'); },
      riskLevel: 'medium',
      handler: async () => {
        const markdown = options?.getPlanMarkdown?.()?.trim();
        if (markdown) {
          const base = (options?.planTitle?.trim() || 'study-plan').replace(/[\\/:*?"<>|]+/g, '_');
          const fileName = `${base}.md`;
          const result = await fileManager.saveTextFile({
            title: fileName,
            defaultFileName: fileName,
            content: markdown,
            filters: [{ name: 'Markdown', extensions: ['md'] }],
          });
          if (result?.canceled) return;
          showGlobalNotification(
            'success',
            i18next.t('chatV2:codeBlock.saved', { defaultValue: '已保存' }),
          );
          return;
        }
        (await loadWorkbenchBus()).launch({ typeId: 'files', reason: 'api' });
      },
    },
    'review-notes': {
      id: 'review-notes',
      get label() { return labels.reviewNotes ?? fallbackLabel('workbench.dashboard.review_notes', '复习笔记'); },
      riskLevel: 'low',
      handler: async () => {
        openTodayReviewTarget('notes');
      },
    },
    'open-task-dashboard': {
      id: 'open-task-dashboard',
      get label() { return labels.openTaskDashboard ?? fallbackLabel('workbench.dashboard.open_task_dashboard', '打开制卡任务'); },
      riskLevel: 'low',
      handler: async () => {
        (await loadWorkbenchBus()).launch({ typeId: 'taskDashboard', reason: 'api' });
      },
    },
  };
}

export const workbenchLearningHandlers = createWorkbenchLearningHandlers();
