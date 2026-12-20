import { describe, it, expect, vi, beforeEach } from 'vitest';
import { aiDashboardAgentManifest } from '@/features/workbench/apps/ai-dashboard/agentManifest';

const launchSpy = vi.fn(() => 'win-task');
const activateSpy = vi.fn(async () => ({
  delivered: true,
  result: { handled: true, acknowledged: true },
}));

vi.mock('@/features/workbench/core/workbenchBus', () => ({
  workbenchBus: {
    launch: (...args: unknown[]) => launchSpy(...args),
    activateDetailed: (...args: unknown[]) => activateSpy(...args),
  },
}));

const counters = { cards: 3 as number | null, tasks: 1 as number | null };
vi.mock('@/features/workbench/apps/system/flashcardsDueSource', () => ({
  getFlashcardsDueCount: () => 3,
  getFlashcardsDueSnapshot: () => counters.cards,
  refreshFlashcardsDueCount: vi.fn(async () => {}),
}));

const agenda = { error: null as string | null };
vi.mock('@/features/workbench/apps/system/todoAgendaSource', () => ({
  getTodoAgendaSnapshot: () => ({
    items: [{ id: 't1', dueDate: '2099-01-01', status: 'pending' }],
    lists: [],
    isLoading: false,
    error: agenda.error,
    updatedAt: 1,
  }),
  refreshTodoAgenda: vi.fn(async () => {}),
}));

const today = { cards: 3, notes: 0, mistakes: 0, failed: [] as string[] };
vi.mock('@/features/learning-today/todayLearningStore', () => ({
  getTodayLearningSnapshot: () => today,
  refreshTodayLearning: vi.fn(async () => {}),
}));

vi.mock('@/features/workbench/apps/system/ankiTaskSource', () => ({
  getActiveAnkiTaskCount: () => 1,
  getAnkiTaskSnapshot: () => counters.tasks,
  refreshAnkiTaskCount: vi.fn(async () => {}),
}));

const ctx = { windowId: 'ai-dash', typeId: 'aiDashboard', instanceKey: null };

describe('aiDashboardAgentManifest', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    today.failed = [];
    counters.cards = 3;
    counters.tasks = 1;
    agenda.error = null;
  });

  it('observes briefing metrics', () => {
    const obs = aiDashboardAgentManifest.observe?.(ctx);
    expect(obs?.state).toMatchObject({
      dueFlashcards: 3,
      pendingTodos: 1,
      activeAnkiTasks: 1,
    });
    expect(obs?.availableActions).toContain('openTaskDashboard');
  });

  it('opens task dashboard via execute', async () => {
    const result = await aiDashboardAgentManifest.execute?.(ctx, {
      name: 'openTaskDashboard',
      args: {},
    });
    expect(launchSpy).toHaveBeenCalledWith({ typeId: 'taskDashboard', reason: 'api' });
    expect(result).toMatchObject({ handled: true, acknowledged: true });
  });

  it('starts due review via execute', async () => {
    const result = await aiDashboardAgentManifest.execute?.(ctx, {
      name: 'startReview',
      args: {},
    });
    expect(activateSpy).toHaveBeenCalled();
    expect(result).toMatchObject({ handled: true, acknowledged: true });
  });

  it('reports badge refresh failures even if previous counts are present', async () => {
    counters.cards = counters.tasks = null;
    const result = await aiDashboardAgentManifest.execute?.(ctx, { name: 'refreshBriefing', args: {} });
    expect(result).toMatchObject({
      code: 'REFRESH_FAILED', acknowledged: false,
      details: { unavailableSources: expect.arrayContaining(['cards', 'ankiTasks']) },
    });
    expect(aiDashboardAgentManifest.observe?.(ctx)?.availableActions).not.toContain('openTaskDashboard');
  });

  it('reports failed briefing sources instead of acknowledging a successful refresh', async () => {
    today.failed = ['notes'];
    agenda.error = 'read failed';
    const result = await aiDashboardAgentManifest.execute?.(ctx, { name: 'refreshBriefing', args: {} });
    expect(result).toMatchObject({
      handled: false, acknowledged: false, code: 'REFRESH_FAILED',
      details: { unavailableSources: expect.arrayContaining(['notes', 'todos']) },
    });
    expect(aiDashboardAgentManifest.observe?.(ctx)?.state).toMatchObject({
      unavailableSources: expect.arrayContaining(['notes', 'todos']),
    });
    today.failed = [];
    agenda.error = null;
    expect(await aiDashboardAgentManifest.execute?.(ctx, { name: 'refreshBriefing', args: {} }))
      .toMatchObject({ handled: true, acknowledged: true });
  });
});
