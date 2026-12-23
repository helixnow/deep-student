import { beforeEach, describe, expect, it, vi } from 'vitest';

const { activateDetailed, launch, openTodayReviewTarget, snapshot } = vi.hoisted(() => ({
  activateDetailed: vi.fn(async () => ({ delivered: true, result: { handled: true } })),
  launch: vi.fn(),
  openTodayReviewTarget: vi.fn(),
  snapshot: { cards: 0, mistakes: 0, notes: 0, dueNotes: [] as unknown[] },
}));

vi.mock('@/features/workbench', () => ({ workbenchBus: { activateDetailed, launch } }));
vi.mock('@/features/learning-today/openTodayReview', () => ({ openTodayReviewTarget }));
vi.mock('@/features/learning-today/todayLearningStore', () => ({
  ensureTodayLearning: async () => {}, getTodayLearningSnapshot: () => snapshot,
}));
vi.mock('@/components/exam-sprint/sprintBridge', () => ({
  fetchExamHorizonConfig: async () => null,
  fetchExamReadiness: vi.fn(),
}));

import { fetchExamReadiness } from '@/components/exam-sprint/sprintBridge';
import { getSprintLauncherSnapshot, resetSprintLauncherStoreForTest } from '@/components/exam-sprint/sprintLauncherStore';
import type { ExamReadinessSnapshot } from '@/components/exam-sprint/sprintContracts';

import { createWorkbenchLearningHandlers } from '../workbenchLearningHandlers';

describe('workbench learning handlers — today review routing', () => {
  const handlers = createWorkbenchLearningHandlers();

  beforeEach(() => {
    vi.clearAllMocks();
    resetSprintLauncherStoreForTest();
    vi.mocked(fetchExamReadiness).mockResolvedValue({ selectedSprintCount: 0 } as ExamReadinessSnapshot);
    Object.assign(snapshot, { cards: 0, mistakes: 0, notes: 0 });
  });

  it.each([{ cards: 3 }, { mistakes: 2 }])('starts a global sprint for %o with an empty active scope', async (counts) => {
    Object.assign(snapshot, counts);
    await handlers['start-review'].handler({} as never);
    expect(getSprintLauncherSnapshot().launchOptions).toMatchObject({
      spaceId: null, rootFolderId: null, defaultDeckIdOverride: null,
    });
    expect(openTodayReviewTarget).not.toHaveBeenCalled();
    expect(activateDetailed).not.toHaveBeenCalled();
  });

  it('reads active readiness without a mounted subscriber for a mindmap-only round', async () => {
    vi.mocked(fetchExamReadiness).mockResolvedValue({ selectedSprintCount: 1 } as ExamReadinessSnapshot);
    await handlers['start-review'].handler({} as never);
    expect(fetchExamReadiness).toHaveBeenCalledOnce();
    expect(getSprintLauncherSnapshot().isOpen).toBe(true);
  });

  it('falls through to notes when only notes are due', async () => {
    Object.assign(snapshot, { notes: 1 });
    await handlers['start-review'].handler({} as never);
    expect(openTodayReviewTarget).toHaveBeenCalledWith('notes');
  });

  it('routes the dedicated review actions and opens a real app for the plan export', async () => {
    await handlers['review-mistakes'].handler({} as never);
    await handlers['review-notes'].handler({} as never);
    expect(openTodayReviewTarget.mock.calls).toEqual([['mistakes'], ['notes']]);
    await handlers['export-plan'].handler({} as never);
    expect(launch).toHaveBeenCalledWith({ typeId: 'files', reason: 'api' });
  });
});
