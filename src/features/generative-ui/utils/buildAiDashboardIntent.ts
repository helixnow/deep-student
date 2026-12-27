import type { GenerativeUIIntent } from '../types';
import type { ActionBarProps } from '../schema';
import { buildChartIntent } from './buildChartIntent';
import {
  buildLearningBriefingIntent,
  type LearningBriefingInput,
  type LearningBriefingLabels,
} from './buildLearningBriefingIntent';

export interface AiDashboardReviewDay {
  date: string;
  dueCount: number;
  label?: string;
  completedCount?: number;
}

export interface AiDashboardInput extends LearningBriefingInput {
  activeAnkiTasks?: number;
  /** SM-2 错题复习到期（今日 + 逾期），与首页「今日学习」同口径 */
  dueMistakes?: number;
  /** 复习日期已到的笔记 */
  dueNotes?: number;
  reviewDays?: AiDashboardReviewDay[];
  unavailable?: { todos?: boolean; mistakes?: boolean; notes?: boolean; cards?: boolean; ankiTasks?: boolean };
}

export interface AiDashboardLabels extends LearningBriefingLabels {
  ankiTasksTitle: string;
  ankiTasksTrendActive: string;
  openTaskDashboard: string;
  ankiTasksTrendIdle?: string;
  /** 闪卡统计可练量，题目和笔记统计到期量。 */
  flashcardsEmpty?: string;
  reviewCalendarTitle?: string;
  reviewEmptyTitle?: string;
  reviewEmpty?: string;
  idleAlertTitle?: string;
  idleAlertDescription?: string;
  workloadChartTitle?: string;
  chartPending?: string;
  chartOverdue?: string;
  workloadChartSeries?: string;
  /** 提供后才显示对应卡片（旧调用方不受影响） */
  dueMistakesTitle?: string;
  dueNotesTitle?: string;
  reviewNotes?: string;
  reviewMistakes?: string;
  unavailable?: string;
}

/** Workbench AI 仪表盘：学习简报 + 制卡任务 stat-card + 复习日历/空态 */
export function buildAiDashboardIntent(
  input: AiDashboardInput,
  labels: AiDashboardLabels,
): GenerativeUIIntent {
  const { activeAnkiTasks = 0, dueMistakes = 0, dueNotes = 0, reviewDays, unavailable = {}, ...briefingInput } = input;
  const briefing = buildLearningBriefingIntent(briefingInput, {
    ...labels,
    dueTrendNone: labels.flashcardsEmpty ?? labels.dueTrendNone,
  });
  const blocks = briefing.blocks.filter((block) => !((unavailable.todos || unavailable.cards) && block.type === 'table'));
  const missingMetric = { value: '—', trend: 'neutral', trendLabel: labels.unavailable };
  const dueFlashcards = briefingInput.dueFlashcards ?? 0;
  const pendingTodos = briefingInput.pendingTodos ?? 0;
  const overdueTodos = briefingInput.overdueTodos ?? 0;
  const reviewLines = [
    ...(unavailable.cards ? [] : [{ title: labels.dueFlashcardsTitle, count: dueFlashcards }]),
    ...(labels.dueMistakesTitle && !unavailable.mistakes ? [{ title: labels.dueMistakesTitle, count: dueMistakes }] : []),
    ...(labels.dueNotesTitle && !unavailable.notes ? [{ title: labels.dueNotesTitle, count: dueNotes }] : []),
  ];
  const totalReviewDue = reviewLines.reduce((sum, line) => sum + line.count, 0);
  const isIdle = !Object.values(unavailable).some(Boolean)
    && totalReviewDue === 0 && pendingTodos === 0 && overdueTodos === 0 && activeAnkiTasks === 0;
  const calendarDays = (unavailable.cards ? [] : reviewDays ?? [])
    .filter((day) => day.date.trim().length > 0 && day.dueCount >= 0)
    .slice(0, 14);

  // 错题 / 笔记复习卡紧跟闪卡卡：三条复习线并排，与首页「今日学习」一致
  const firstStatIdx = blocks.findIndex((block) => block.type === 'stat-card');
  if (firstStatIdx >= 0) {
    blocks[firstStatIdx] = {
      ...blocks[firstStatIdx],
      id: blocks[firstStatIdx].id ?? 'dashboard-due-flashcards',
      ...(unavailable.cards ? { props: { ...blocks[firstStatIdx].props, ...missingMetric } } : {}),
    };
  }
  const extraReviewCards = [
    ...(labels.dueMistakesTitle
      ? [{ id: 'dashboard-due-mistakes', title: labels.dueMistakesTitle, count: dueMistakes, missing: unavailable.mistakes }]
      : []),
    ...(labels.dueNotesTitle
      ? [{ id: 'dashboard-due-notes', title: labels.dueNotesTitle, count: dueNotes, missing: unavailable.notes }]
      : []),
  ];
  blocks.splice(
    firstStatIdx >= 0 ? firstStatIdx + 1 : 0,
    0,
    ...extraReviewCards.map((line) => ({
      type: 'stat-card' as const,
      id: line.id,
      props: {
        title: line.title,
        value: line.count,
        trend: line.count > 0 ? ('up' as const) : ('neutral' as const),
        trendLabel: line.count > 0 ? labels.dueTrendDue : labels.dueTrendNone,
        ...(line.missing ? missingMetric : {}),
      },
    })),
  );

  // 制卡任务卡放在待办卡之前（简报的待办已由进度条改为统计卡，按标题定位）
  const todosTitle = labels.todosTitle ?? labels.progressTitle;
  const todosIdx = blocks.findIndex(
    (block) => block.type === 'progress'
      || (block.type === 'stat-card' && (block.props as { title?: string }).title === todosTitle),
  );
  if (todosIdx >= 0) {
    blocks[todosIdx] = {
      ...blocks[todosIdx],
      id: blocks[todosIdx].id ?? 'dashboard-todos',
      ...(unavailable.todos ? { props: { ...blocks[todosIdx].props, ...missingMetric } } : {}),
    };
  }
  const insertAt = todosIdx >= 0 ? todosIdx : blocks.length;
  blocks.splice(insertAt, 0, {
    type: 'stat-card',
    id: 'dashboard-anki-tasks',
    props: {
      title: labels.ankiTasksTitle,
      value: activeAnkiTasks,
      trend: activeAnkiTasks > 0 ? 'up' : 'neutral',
      trendLabel: activeAnkiTasks > 0 ? labels.ankiTasksTrendActive : (labels.ankiTasksTrendIdle ?? labels.dueTrendNone),
      ...(unavailable.ankiTasks ? missingMetric : {}),
    },
  });

  const tableIdx = blocks.findIndex((block) => block.type === 'table');
  if (tableIdx >= 0) {
    blocks[tableIdx] = {
      ...blocks[tableIdx],
      id: blocks[tableIdx].id ?? 'dashboard-workload-table',
      span: 3,
    };
  }

  const actionBarIdx = blocks.findIndex((block) => block.type === 'action-bar');
  const extraBlocks: typeof blocks = [];

  const categoryFromCountLabel = (template: string, fallback: string) => {
    const stripped = template.replace(/\{\{count\}\}/g, '').replace(/\s+/g, ' ').trim();
    return stripped || fallback;
  };

  const workload = [
    ...reviewLines,
    ...(unavailable.todos ? [] : [
      { title: labels.chartPending ?? categoryFromCountLabel(labels.pendingLabel, labels.progressTitle), count: pendingTodos },
      { title: labels.chartOverdue ?? categoryFromCountLabel(labels.overdueLabel, labels.progressTitle), count: overdueTodos },
    ]),
    ...(unavailable.ankiTasks ? [] : [{ title: labels.ankiTasksTitle, count: activeAnkiTasks }]),
  ];
  if (workload.length) extraBlocks.push(
    ...buildChartIntent({
      id: 'dashboard-workload-chart',
      title: labels.workloadChartTitle ?? labels.progressTitle,
      kind: 'bar',
      categories: workload.map((line) => line.title),
      series: [
        {
          name: (labels.workloadChartSeries ?? labels.ankiTasksTitle).slice(0, 40),
          values: workload.map((line) => line.count),
        },
      ],
      labels: {},
    }).blocks.map((block) => ({ ...block, span: 2 as const })),
  );

  if (isIdle) {
    extraBlocks.push({
      type: 'alert',
      id: 'dashboard-idle-alert',
      span: 3,
      props: {
        variant: 'info',
        title: labels.idleAlertTitle ?? labels.dueTrendNone,
        description: labels.idleAlertDescription,
      },
    });
  }

  if (calendarDays.length > 0) {
    extraBlocks.push({
      type: 'review-calendar',
      id: 'dashboard-review-calendar',
      span: 1,
      props: {
        title: labels.reviewCalendarTitle,
        days: calendarDays,
      },
    });
  } else {
    extraBlocks.push({
      type: 'list',
      id: 'dashboard-review-list',
      span: 1,
      props: {
        title: labels.reviewEmptyTitle ?? labels.dueFlashcardsTitle,
        items: reviewLines
          .filter((line) => line.count > 0)
          .map((line) => ({ label: line.title, badge: String(line.count) })),
        emptyLabel: unavailable.cards || unavailable.notes || unavailable.mistakes
          ? labels.unavailable ?? '—'
          : labels.reviewEmpty ?? labels.dueTrendNone,
      },
    });
  }

  if (actionBarIdx >= 0) {
    blocks.splice(actionBarIdx, 0, ...extraBlocks);
  } else {
    blocks.push(...extraBlocks);
  }

  const nextActionBarIdx = blocks.findIndex((block) => block.type === 'action-bar');
  if (nextActionBarIdx >= 0) {
    const actionBar = blocks[nextActionBarIdx];
    if (actionBar.type === 'action-bar') {
      const existingActions = actionBar.props.actions;
      const actions: ActionBarProps['actions'] = Array.isArray(existingActions)
        ? [...existingActions]
        : [];
      if (!unavailable.mistakes && dueMistakes > 0 && labels.dueMistakesTitle && labels.reviewMistakes) {
        actions.push({
          id: 'review-mistakes',
          label: labels.reviewMistakes,
          variant: 'default',
          riskLevel: 'low',
        });
      }
      if (!unavailable.notes && dueNotes > 0 && labels.dueNotesTitle && labels.reviewNotes) {
        actions.push({
          id: 'review-notes',
          label: labels.reviewNotes,
          variant: 'default',
          riskLevel: 'low',
        });
      }
      if (!unavailable.ankiTasks && activeAnkiTasks > 0) {
        actions.push({
          id: 'open-task-dashboard',
          label: labels.openTaskDashboard,
          variant: 'default',
          riskLevel: 'low',
        });
      }
      blocks[nextActionBarIdx] = {
        ...actionBar,
        id: actionBar.id ?? 'dashboard-actions',
        span: 3,
        props: { ...actionBar.props, actions },
      };
    }
  }

  return {
    version: '1',
    layout: { mode: 'grid', columns: 3 },
    blocks,
  };
}
