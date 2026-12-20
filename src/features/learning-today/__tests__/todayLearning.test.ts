import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { invoke, list, requestLearningHubQuickAccess } = vi.hoisted(() => ({
  invoke: vi.fn(),
  list: vi.fn(),
  requestLearningHubQuickAccess: vi.fn(),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@/dstu', () => ({ dstu: { list } }));
vi.mock('@/features/learning-hub/navigation/quickAccessRequest', () => ({ requestLearningHubQuickAccess }));
import { loadTodayLearning, openDueNotesReview } from '../todayLearning';

const note = (id: string, reviewDate?: string) => ({
  id, name: id, type: 'note', metadata: reviewDate ? { props: { study_review_date: reviewDate } } : {},
});

describe('loadTodayLearning', () => {
  it('rechecks a timed question without scanning notes or losing unrelated failures', async () => {
    invoke.mockReset().mockResolvedValueOnce({ due_today: 1, total_plans: 2, next_refresh_in_ms: 45_000 });
    list.mockClear();
    const before = Date.now();
    const next = await loadTodayLearning(new Date(), {
      cards: 2, mistakes: 0, notes: 1, dueNotes: [{ id: 'n', name: 'n', reviewDate: '2026-05-01' }],
      failed: ['notes', 'mistakes'],
    }, 'mistakes');
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith('review_plan_get_stats', { examId: null });
    expect(list).not.toHaveBeenCalled();
    expect(next).toMatchObject({ cards: 2, mistakes: 1, notes: 1, failed: ['notes'] });
    expect(next.planRefreshAt).toBeGreaterThanOrEqual(before + 45_000);
    invoke.mockRejectedValueOnce(new Error('offline'));
    const offline = await loadTodayLearning(new Date(), next, 'mistakes');
    expect(offline).toMatchObject({ mistakes: 1, failed: ['notes', 'mistakes'] });
    expect(offline.planRefreshAt).toBeUndefined();
  });

  it('sums the three review lines with one shared definition of "due"', async () => {
    // 后端 due_today = next_review_date ≤ 今天，已含 overdue_count，不能再相加
    invoke.mockImplementation(async (cmd: string) => cmd === 'fsrs_get_stats' ? { due: 7 } : { due_today: 5, overdue_count: 3 });
    list.mockResolvedValue({ ok: true, value: [note('a', '2026-09-30'), note('b', '2026-10-01'), note('c', '2026-10-05'), note('d')] });
    const today = await loadTodayLearning(new Date('2026-10-01T12:00:00'));
    expect(today).toMatchObject({ cards: 7, mistakes: 5, notes: 2 });
    expect(today.dueNotes.map((n) => n.id)).toEqual(['a', 'b']);
  });

  it('reports card and review-plan totals only when they were actually read', async () => {
    invoke.mockImplementation(async (cmd: string) => cmd === 'fsrs_get_stats' ? { due: 0, total: 0 } : { due_today: 0, total_plans: 3 });
    list.mockResolvedValue({ ok: true, value: [] });
    expect(await loadTodayLearning(new Date('2026-10-01T12:00:00'))).toMatchObject({ cardsTotal: 0, plansTotal: 3 });
    invoke.mockRejectedValue(new Error('offline'));
    const degraded = await loadTodayLearning(new Date('2026-10-01T12:00:00'));
    expect(degraded.cardsTotal).toBeUndefined();
    expect(degraded.plansTotal).toBeUndefined();
  });

  it.each([10_000, 10_001])('includes the last due note in a library of %i', async (total) => {
    invoke.mockImplementation(async (cmd: string) => cmd === 'fsrs_get_stats' ? { due: 4 } : { due_today: 7 });
    list.mockImplementation(async (_, { offset, limit }) => ({
      ok: true,
      value: Array.from({ length: Math.min(limit, total - offset) }, (_, i) =>
        note(String(offset + i), offset + i === total - 1 ? '2026-10-01' : undefined)),
    }));
    const today = await loadTodayLearning(new Date('2026-10-01T12:00:00'));
    expect(today).toMatchObject({ cards: 4, mistakes: 7, notes: 1, notesTotal: total });
    expect(today.failed).toBeUndefined();
  });

  it('keeps previous totals on partial pagination and retries only failed sources', async () => {
    invoke.mockResolvedValueOnce({ due: 0 }).mockResolvedValueOnce({ due_today: 1 });
    list.mockResolvedValueOnce({ ok: true, value: Array.from({ length: 500 }, (_, n) => note(String(n))) })
      .mockResolvedValueOnce({ ok: false }).mockResolvedValueOnce({ ok: true, value: [] });
    const now = new Date('2026-10-01T12:00:00');
    const snapshot = await loadTodayLearning(now, { cards: 2, mistakes: 0, notes: 2, dueNotes: [], notesTotal: 512 });
    expect(snapshot).toMatchObject({ cards: 0, mistakes: 1, notes: 2, notesTotal: 512, failed: ['notes'] });
    invoke.mockClear();
    const recovered = await loadTodayLearning(now, snapshot, true);
    expect(recovered).toMatchObject({ cards: 0, mistakes: 1, notes: 0, notesTotal: 0 });
    expect(recovered.failed).toBeUndefined();
    expect(invoke).not.toHaveBeenCalled();
  });

  it('degrades each line independently on failure', async () => {
    invoke.mockImplementation(async (cmd: string) => { if (cmd === 'fsrs_get_stats') throw new Error('x'); return { due_today: 1 }; });
    list.mockResolvedValue({ ok: false });
    expect(await loadTodayLearning(new Date('2026-10-01T12:00:00'))).toMatchObject({ cards: 0, mistakes: 1, notes: 0 });
  });
});

describe('openDueNotesReview', () => {
  const EVENTS = ['learningHub:notes-learning-view', 'NAVIGATE_TO_VIEW'];
  const received: unknown[] = [];
  const record = (event: Event) => received.push([event.type, event.constructor.name, (event as CustomEvent).detail]);

  beforeEach(() => {
    received.length = 0;
    requestLearningHubQuickAccess.mockClear();
    localStorage.clear();
    for (const type of EVENTS) window.addEventListener(type, record);
  });
  afterEach(() => {
    for (const type of EVENTS) window.removeEventListener(type, record);
  });

  it('selects the recent-review notes view and navigates the classic shell to the learning hub', () => {
    openDueNotesReview();
    expect(localStorage.getItem('learningHub.notesLearningView')).toBe('review');
    expect(requestLearningHubQuickAccess).toHaveBeenCalledWith('notes', { dueNotesOnly: true });
    expect(received).toEqual([
      ['learningHub:notes-learning-view', 'CustomEvent', { view: 'review' }],
      ['NAVIGATE_TO_VIEW', 'CustomEvent', { view: 'learning-hub' }],
    ]);
  });

  it('lets the caller open the learning hub its own way', () => {
    const openLearningHub = vi.fn();
    openDueNotesReview(openLearningHub);
    expect(openLearningHub).toHaveBeenCalledTimes(1);
    expect(received).toEqual([['learningHub:notes-learning-view', 'CustomEvent', { view: 'review' }]]);
  });
});
