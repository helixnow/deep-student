import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { isContentDirty } from '@/shared/content/contentDirtyRegistry';
import { useExamDraftGuard, type UseExamDraftGuardOptions } from '../useExamDraftGuard';

vi.mock('@/stores/reviewPlanStore', () => ({
  useReviewPlanStore: (select: (state: unknown) => unknown) => select({ session: { isActive: false }, endSession: vi.fn() }),
}));

function setup() {
  const props: UseExamDraftGuardOptions = {
    sessionId: 'exam-1', sourceQuestionId: 'q4', viewMode: 'practice', switchViewMode: vi.fn(),
    gradingMode: 'immediate', practiceMode: 'sequential', practiceSessionOwner: null,
    activeTimedSession: null, activeMockExamSession: null, activeDailyPractice: null,
    batchFlushRef: { current: null }, csvImportingRef: { current: false }, flushPendingQbankRefreshRef: { current: null },
    onClearBatchState: vi.fn(), onResetPendingSettings: vi.fn(), onSetTimerRunning: vi.fn(),
  };
  const hook = renderHook(useExamDraftGuard, { initialProps: props });
  const first = vi.fn();
  act(() => {
    hook.result.current.handlePracticeDraftDirtyChange(true);
    hook.result.current.requestDraftNavigation(first);
  });
  expect(hook.result.current.pendingDraftNavigation?.sourceQuestionId).toBe('q4');
  return { ...hook, first, props };
}

describe('discarding an answer is scoped to the original, still dirty question', () => {
  it('registers dirty drafts only for the mounted exam and removes them on unmount', () => {
    const { props, rerender, result, unmount } = setup();
    expect(isContentDirty('exam', props.sessionId)).toBe(true);
    rerender({ ...props, sessionId: 'exam-2' });
    expect(isContentDirty('exam', props.sessionId)).toBe(false);
    expect(isContentDirty('exam', 'exam-2')).toBe(false);
    act(() => result.current.handleInlineEditorDraftDirtyChange(true));
    expect(isContentDirty('exam', 'exam-2')).toBe(true);
    unmount();
    expect(isContentDirty('exam', 'exam-2')).toBe(false);
  });

  it.each([{ sourceQuestionId: 'q5' }, { sessionId: 'exam-2' }])('ignores an old action after %o', next => {
    const { result, props, rerender, first } = setup();
    const stale = result.current.confirmDiscardDraft;
    rerender({ ...props, ...next });
    expect(result.current.pendingDraftNavigation).toBeNull();
    act(() => { result.current.handlePracticeDraftDirtyChange(true); stale(); });
    expect(first).not.toHaveBeenCalled();
    expect(result.current.isCurrentExamDraftDirty).toBe(true);
  });

  it('a newly graded answer invalidates a prior discard even after new edits', () => {
    const { result, first } = setup();
    const stale = result.current.confirmDiscardDraft;
    act(() => result.current.handlePracticeDraftDirtyChange(false));
    expect(result.current.pendingDraftNavigation).toBeNull();
    act(() => { result.current.handlePracticeDraftDirtyChange(true); stale(); });
    expect(first).not.toHaveBeenCalled();
    expect(result.current.isCurrentExamDraftDirty).toBe(true);
  });

  it('owns the request until cancel and consumes a subsequent valid confirmation exactly once', () => {
    const { result, first } = setup();
    const stale = result.current.confirmDiscardDraft;
    const second = vi.fn();
    act(() => {
      expect(result.current.requestDraftNavigation(second)).toBe(false);
      expect(result.current.requestViewMode('list')).toBe(false);
      result.current.cancelDiscardDraft();
    });
    expect(result.current.isCurrentExamDraftDirty).toBe(true);
    act(() => { result.current.requestDraftNavigation(second); });
    act(() => { stale(); });
    expect(first).not.toHaveBeenCalled();
    expect(second).not.toHaveBeenCalled();
    const confirm = result.current.confirmDiscardDraft;
    act(() => { confirm(); confirm(); });
    expect(second).toHaveBeenCalledTimes(1);
  });
});
