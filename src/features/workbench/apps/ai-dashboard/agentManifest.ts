/**
 * AI 学习仪表盘 agentManifest（Generative UI Round 13）
 *
 * 观察闪卡到期 / 待办 / 制卡任务指标；execute 映射 workbenchBus 快捷动作。
 */
import { workbenchBus } from '../../core/workbenchBus';
import { startTodayReview } from '@/components/exam-sprint/useSprintPreview';
import { openTodayReviewTarget } from '@/features/learning-today/openTodayReview';
import { ensureTodayLearning, getTodayLearningSnapshot, refreshTodayLearning } from '@/features/learning-today/todayLearningStore';
import type {
  AgentActionResult,
  AppAgentManifest,
} from '../../core/types';
import {
  NO_ARGS_SCHEMA,
  objectSchema,
  stableAgentRef,
  stableRevision,
} from '../agentManifestUtils';
import {
  getAnkiTaskSnapshot,
  refreshAnkiTaskCount,
} from '../system/ankiTaskSource';
import {
  getFlashcardsDueSnapshot,
  refreshFlashcardsDueCount,
} from '../system/flashcardsDueSource';
import {
  getTodoAgendaSnapshot,
  refreshTodoAgenda,
} from '../system/todoAgendaSource';
import { formatLocalDateKey } from '../../components/DesktopAgendaWidget';

export const AI_DASHBOARD_TYPE_ID = 'aiDashboard';

function dashboardRef(): string {
  return stableAgentRef(AI_DASHBOARD_TYPE_ID, 'briefing');
}

function computeTodoMetrics(): { pendingTodos: number; overdueTodos: number } {
  const todayKey = formatLocalDateKey(new Date());
  const items = getTodoAgendaSnapshot().items;
  let overdueTodos = 0;
  for (const item of items) {
    if (item.dueDate && item.dueDate < todayKey) overdueTodos += 1;
  }
  return { pendingTodos: items.length, overdueTodos };
}

function observeMetrics() {
  const { pendingTodos, overdueTodos } = computeTodoMetrics();
  const today = getTodayLearningSnapshot();
  const agenda = getTodoAgendaSnapshot();
  const dueFlashcards = getFlashcardsDueSnapshot();
  const activeAnkiTasks = getAnkiTaskSnapshot();
  const unavailableSources = [
    ...(dueFlashcards == null ? ['cards'] : []),
    ...(activeAnkiTasks == null ? ['ankiTasks'] : []),
    ...(today.failed ?? []).filter((source) => source !== 'cards'),
    ...(agenda.error != null ? ['todos'] : []),
  ];
  return {
    dueFlashcards: dueFlashcards ?? null,
    pendingTodos,
    overdueTodos,
    activeAnkiTasks: activeAnkiTasks ?? null,
    dueMistakes: today.mistakes,
    dueNotes: today.notes,
    agendaLoading: agenda.isLoading,
    unavailableSources,
  };
}

function launchAck(typeId: string): AgentActionResult {
  const windowId = workbenchBus.launch({ typeId, reason: 'api' });
  if (!windowId) {
    return {
      handled: false,
      changed: false,
      code: 'DISABLED',
      hint: '学习桌面未启用，无法打开应用',
    };
  }
  return {
    handled: true,
    changed: true,
    acknowledged: true,
    details: { windowId, typeId },
  };
}

async function startReview(): Promise<AgentActionResult> {
  const decision = await startTodayReview(async () => {
    await ensureTodayLearning(true);
    return getTodayLearningSnapshot();
  });
  if (decision.kind === 'none') {
    const hints = {
      loading: '复习计划正在加载，请稍后重试',
      unavailable: '暂时无法读取复习计划，请重试',
      empty: '今天没有待复习内容',
      open: '已有进行中的冲刺',
    };
    return { handled: false, changed: false, code: 'REVIEW_UNAVAILABLE', hint: hints[decision.reason] };
  }
  if (decision.kind === 'review-notes') openTodayReviewTarget('notes');
  return { handled: true, changed: true, acknowledged: true, details: { target: decision.kind } };
}

export const aiDashboardAgentManifest: AppAgentManifest = {
  version: 2,
  description:
    '观察 AI 学习仪表盘简报（到期闪卡、待办进度、制卡任务），并触发复习、打开题库或制卡任务等快捷动作。',
  capabilities: [
    {
      name: 'startReview',
      description: '继续或开始今日冲刺，仅有笔记到期时打开笔记复习。',
      inputSchema: NO_ARGS_SCHEMA,
      risk: 'low',
      mutates: true,
      reversible: false,
      idempotent: false,
    },
    {
      name: 'openQbank',
      description: '打开题库应用窗口。',
      inputSchema: NO_ARGS_SCHEMA,
      risk: 'low',
      mutates: true,
      reversible: false,
      idempotent: true,
    },
    {
      name: 'openTaskDashboard',
      description: '打开制卡任务面板。',
      inputSchema: NO_ARGS_SCHEMA,
      risk: 'low',
      mutates: true,
      reversible: false,
      idempotent: true,
    },
    {
      name: 'refreshBriefing',
      description: '刷新仪表盘数据源（闪卡到期数、待办、制卡任务）。',
      inputSchema: NO_ARGS_SCHEMA,
      risk: 'read',
      mutates: true,
      reversible: false,
      idempotent: true,
    },
    {
      name: 'launchAction',
      description: '通过 ActionBar action id 触发仪表盘快捷动作（start-review / open-qbank / open-task-dashboard）。',
      inputSchema: objectSchema({
        actionId: {
          type: 'string',
          enum: ['start-review', 'open-qbank', 'open-task-dashboard'],
        },
      }, ['actionId']),
      risk: 'low',
      mutates: true,
      reversible: false,
      idempotent: false,
    },
  ],
  observe() {
    const metrics = observeMetrics();
    const ref = dashboardRef();
    const availableActions = ['refreshBriefing', 'startReview', 'openQbank'];
    if ((metrics.activeAnkiTasks ?? 0) > 0) availableActions.push('openTaskDashboard');

    return {
      revision: stableRevision(metrics),
      route: 'ai-dashboard/briefing',
      busy: metrics.agendaLoading,
      availableActions,
      entities: [{
        ref,
        kind: 'ai-dashboard-briefing',
        label: 'AI 学习简报',
        actions: availableActions,
        state: metrics,
      }],
      affordances: [{
        ref,
        kind: 'ai-dashboard-briefing',
        label: 'AI 学习简报',
        actions: availableActions,
        selected: true,
        value: metrics,
      }],
      state: metrics,
    };
  },
  async execute(_ctx, action) {
    switch (action.name) {
      case 'startReview': {
        return startReview();
      }
      case 'openQbank':
        return launchAck('exam');
      case 'openTaskDashboard':
        return launchAck('taskDashboard');
      case 'refreshBriefing': {
        await Promise.all([
          refreshFlashcardsDueCount(),
          refreshTodoAgenda(),
          refreshAnkiTaskCount(),
          refreshTodayLearning(),
        ]);
        const details = observeMetrics();
        if (details.unavailableSources.length) {
          return {
            handled: false,
            acknowledged: false,
            code: 'REFRESH_FAILED',
            hint: '部分学习简报数据未能刷新，请重试',
            details,
          };
        }
        return {
          handled: true,
          changed: true,
          acknowledged: true,
          details,
        };
      }
      case 'launchAction': {
        const actionId = action.args && typeof action.args === 'object'
          ? (action.args as { actionId?: unknown }).actionId
          : undefined;
        if (actionId === 'start-review') {
          return startReview();
        }
        if (actionId === 'open-qbank') {
          return launchAck('exam');
        }
        if (actionId === 'open-task-dashboard') {
          return launchAck('taskDashboard');
        }
        return {
          handled: false,
          changed: false,
          code: 'INVALID_ARGS',
          hint: 'actionId 必须是 start-review / open-qbank / open-task-dashboard',
        };
      }
      default:
        return {
          handled: false,
          code: 'CAPABILITY_NOT_FOUND',
          hint: `aiDashboard 未声明动作 ${action.name}`,
        };
    }
  },
};
