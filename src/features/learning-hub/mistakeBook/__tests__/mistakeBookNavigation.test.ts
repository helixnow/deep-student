import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/features/workbench/core/workbenchBus', () => ({
  workbenchBus: { isEnabled: () => false, launch: vi.fn() },
}));
import { peekPendingExamQuestionFocus } from '@/events/examQuestionFocus';
import { openQuestionInExam } from '../mistakeBookNavigation';

describe('openQuestionInExam', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('opens the question set, then re-sends the focus request until the exam view handles it', async () => {
    const navigations: unknown[] = [];
    let attempts = 0;
    vi.spyOn(window, 'dispatchEvent').mockImplementation((event: Event) => {
      const detail = (event as CustomEvent).detail;
      if (event.type === 'NAVIGATE_TO_VIEW') navigations.push(detail);
      if (event.type === 'qbank:focus-question') {
        attempts += 1;
        expect(detail).toMatchObject({ questionId: 'q1', targetResourceId: 'exam-a', browseOnly: false });
        // 前两次题目还没加载完：未命中
        detail.acknowledge({ handled: attempts >= 3, previousQuestionId: null });
      }
      return true;
    });

    const opened = openQuestionInExam('exam-a', 'q1');
    expect(navigations).toEqual([{ view: 'learning-hub', openResource: '/exam-a' }]);
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(6000);
    expect(attempts).toBe(3);
    await expect(opened).resolves.toBe(true);
  });

  it('waits for the exact question in browse mode before acknowledging a cold sprint reveal', async () => {
    const opened = openQuestionInExam('exam-a', 'q1', true);
    const pending = peekPendingExamQuestionFocus('exam-a');
    expect(pending).toMatchObject({ examId: 'exam-a', questionId: 'q1', browseOnly: true });
    expect(peekPendingExamQuestionFocus('exam-b')).toBeNull();
    pending?.acknowledge?.(true);
    await expect(opened).resolves.toBe(true);
    expect(peekPendingExamQuestionFocus('exam-a')).toBeNull();
  });

  it('does not claim to have shown the original question when no exam accepted focus', async () => {
    const opened = openQuestionInExam('exam-missing', 'q-missing');
    await vi.advanceTimersByTimeAsync(6000);
    await expect(opened).resolves.toBe(false);
  });
});
