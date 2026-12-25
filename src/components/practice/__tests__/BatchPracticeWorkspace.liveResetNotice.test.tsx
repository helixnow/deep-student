import React from 'react';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PracticeAttempt, PracticeResult } from '@/api/practiceApi';
import zhPractice from '@/locales/zh-CN/practice.json';
import enPractice from '@/locales/en-US/practice.json';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  notify: vi.fn(),
  listeners: new Map<string, Set<(event: { payload: unknown }) => void>>(),
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (eventName: string, handler: (event: { payload: unknown }) => void) => {
    let set = mocks.listeners.get(eventName);
    if (!set) {
      set = new Set();
      mocks.listeners.set(eventName, set);
    }
    set.add(handler);
    return () => {
      set?.delete(handler);
    };
  }),
}));
vi.mock('@/features/chat/components/renderers', () => ({
  MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div>,
  StreamingMarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div>,
}));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: mocks.notify }));

import { notifyLearningSync } from '@/events/learningSync';
import BatchPracticeWorkspace from '../BatchPracticeWorkspace';

function emitHostEvent(eventName: string, payload: unknown) {
  const handlers = mocks.listeners.get(eventName);
  if (!handlers) return;
  for (const handler of Array.from(handlers)) {
    handler({ payload });
  }
}

function makeAttempt(status: PracticeResult['status'], userAnswer: string): PracticeAttempt {
  const question = {
    id: 'iq1',
    exam_id: 'exam-g2',
    content: 'Synthetic immediate-practice question 1',
    question_type: 'single_choice' as const,
    options: [
      { key: 'A', content: 'Option A' },
      { key: 'B', content: 'Option B' },
    ],
    answer: 'A',
    explanation: 'A is correct',
    status: 'review' as const,
    user_answer: userAnswer || undefined,
    is_correct: status === 'correct',
    attempt_count: 1,
    correct_count: status === 'correct' ? 1 : 0,
    tags: [],
    is_favorite: false,
    is_bookmarked: false,
    source_type: 'manual' as const,
    created_at: '2026-12-25T00:00:00Z',
    updated_at: '2026-12-25T00:00:00Z',
    images: [],
  };

  return {
    id: 'attempt-g2-1',
    scope_id: 'exam-g2',
    paper_id: null,
    title: 'G2 Immediate Drill',
    mode: 'immediate',
    questions: [question],
    answers: userAnswer ? { iq1: userAnswer } : {},
    marked_ids: [],
    results: [
      {
        question_id: 'iq1',
        status,
        is_correct: status === 'correct' ? true : status === 'incorrect' ? false : null,
        score: status === 'correct' ? 100 : status === 'incorrect' ? 0 : null,
        feedback: null,
        error: null,
        source_available: true,
        submission_id: status === 'unanswered' ? null : 'sub-iq1',
      },
    ],
    elapsed_seconds: 24,
    duration_seconds: null,
    status: 'completed',
    origin_device_id: 'device-a',
    created_at: '2026-12-25T00:00:00Z',
    submitted_at: '2026-12-25T00:01:00Z',
  };
}

describe('BatchPracticeWorkspace live-progress-reset read-only notice', () => {
  beforeEach(() => {
    mocks.invoke.mockReset();
    mocks.notify.mockReset();
    mocks.listeners.clear();
  });

  afterEach(() => {
    cleanup();
  });

  it('shows a read-only notice when a historical attempt has an answer but live question attempt_count is 0', async () => {
    const attempt = makeAttempt('incorrect', 'B');
    const resetLiveQuestion = {
      ...attempt.questions[0],
      status: 'new',
      user_answer: null,
      is_correct: null,
      attempt_count: 0,
      correct_count: 0,
    };

    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'qbank_get_practice') return attempt;
      if (command === 'qbank_get_question') return resetLiveQuestion;
      return undefined;
    });

    render(
      <BatchPracticeWorkspace
        practiceId={attempt.id}
        submitted
        onBack={vi.fn()}
      />,
    );

    const notice = await screen.findByTestId('practice-live-progress-reset-notice');
    expect(notice).toHaveAttribute('role', 'status');
    expect(notice).toHaveTextContent(zhPractice.batch.liveProgressReset);
    expect(notice).toHaveTextContent('活进度此后已重置');
    expect(enPractice.batch.liveProgressReset).toMatch(/live progress in the question bank has since been reset/i);
  });

  it('does not show the reset notice when the live question still has attempts or when the historical item was unanswered', async () => {
    const answeredAttempt = makeAttempt('incorrect', 'B');
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'qbank_get_practice') return answeredAttempt;
      if (command === 'qbank_get_question') {
        return { ...answeredAttempt.questions[0], attempt_count: 2 };
      }
      return undefined;
    });

    const first = render(<BatchPracticeWorkspace practiceId={answeredAttempt.id} submitted onBack={vi.fn()} />);
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith('qbank_get_question', { questionId: 'iq1' }));
    expect(screen.queryByTestId('practice-live-progress-reset-notice')).toBeNull();
    first.unmount();

    const unansweredAttempt = makeAttempt('unanswered', '');
    mocks.invoke.mockReset();
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'qbank_get_practice') return unansweredAttempt;
      if (command === 'qbank_get_question') {
        return { ...unansweredAttempt.questions[0], attempt_count: 0, user_answer: null };
      }
      return undefined;
    });

    render(<BatchPracticeWorkspace practiceId={unansweredAttempt.id} submitted onBack={vi.fn()} />);
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith('qbank_get_question', { questionId: 'iq1' }));
    expect(screen.queryByTestId('practice-live-progress-reset-notice')).toBeNull();
  });

  it('updates live source on learning sync and displays the reset notice without remounting', async () => {
    const attempt = makeAttempt('incorrect', 'B');
    let liveAttemptCount = 1;

    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'qbank_get_practice') return attempt;
      if (command === 'qbank_get_question') {
        return { ...attempt.questions[0], attempt_count: liveAttemptCount };
      }
      return undefined;
    });

    render(<BatchPracticeWorkspace practiceId={attempt.id} submitted onBack={vi.fn()} />);
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith('qbank_get_question', { questionId: 'iq1' }));
    expect(screen.queryByTestId('practice-live-progress-reset-notice')).toBeNull();

    liveAttemptCount = 0;
    await act(async () => {
      notifyLearningSync('vfs');
    });

    expect(await screen.findByTestId('practice-live-progress-reset-notice')).toBeInTheDocument();
  });

  it('refreshes mounted report on local qbank:mistakes-changed reset (1->0) and re-answer (0->1) without learning sync', async () => {
    const attempt = makeAttempt('incorrect', 'B');
    let liveAttemptCount = 1;

    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'qbank_get_practice') return attempt;
      if (command === 'qbank_get_question') {
        return { ...attempt.questions[0], attempt_count: liveAttemptCount };
      }
      return undefined;
    });

    render(<BatchPracticeWorkspace practiceId={attempt.id} submitted onBack={vi.fn()} />);
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith('qbank_get_question', { questionId: 'iq1' }));
    expect(screen.queryByTestId('practice-live-progress-reset-notice')).toBeNull();

    // Unrelated exam event must be ignored (no redundant qbank_get_question lookup).
    const callsBefore = mocks.invoke.mock.calls.filter(([cmd]) => cmd === 'qbank_get_question').length;
    liveAttemptCount = 0;
    await act(async () => {
      window.dispatchEvent(new CustomEvent('qbank:mistakes-changed', { detail: { examId: 'other-exam' } }));
    });
    expect(mocks.invoke.mock.calls.filter(([cmd]) => cmd === 'qbank_get_question')).toHaveLength(callsBefore);
    expect(screen.queryByTestId('practice-live-progress-reset-notice')).toBeNull();

    // Local single-window reset in same exam immediately surfaces the reset notice.
    await act(async () => {
      window.dispatchEvent(new CustomEvent('qbank:mistakes-changed', { detail: { examId: 'exam-g2' } }));
    });
    expect(await screen.findByTestId('practice-live-progress-reset-notice')).toBeInTheDocument();

    // Local re-answer (0 -> 1) immediately clears the stale reset notice.
    liveAttemptCount = 1;
    await act(async () => {
      window.dispatchEvent(new CustomEvent('qbank:mistakes-changed', { detail: { examId: 'exam-g2' } }));
    });
    await waitFor(() => {
      expect(screen.queryByTestId('practice-live-progress-reset-notice')).toBeNull();
    });
  });

  it('refreshes on cross-window qbank://changed, coalesces same-tick signals, and skips live lookup when readOnly=true', async () => {
    const attempt = makeAttempt('incorrect', 'B');
    let liveAttemptCount = 1;

    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'qbank_get_practice') return attempt;
      if (command === 'qbank_get_question') {
        return { ...attempt.questions[0], attempt_count: liveAttemptCount };
      }
      return undefined;
    });

    const normalView = render(<BatchPracticeWorkspace practiceId={attempt.id} submitted onBack={vi.fn()} />);
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith('qbank_get_question', { questionId: 'iq1' }));
    mocks.invoke.mockClear();

    // Same-tick cross-window qbank://changed + local qbank:mistakes-changed + learning sync coalesce to 1 lookup.
    liveAttemptCount = 0;
    await act(async () => {
      emitHostEvent('qbank://changed', { exam_id: 'exam-g2', reason: 'progress_reset' });
      window.dispatchEvent(new CustomEvent('qbank:mistakes-changed', { detail: { examId: 'exam-g2' } }));
      notifyLearningSync('vfs');
    });
    expect(await screen.findByTestId('practice-live-progress-reset-notice')).toBeInTheDocument();
    expect(mocks.invoke.mock.calls.filter(([cmd]) => cmd === 'qbank_get_question')).toHaveLength(1);

    // Cross-window re-answer clears the notice.
    liveAttemptCount = 1;
    await act(async () => {
      emitHostEvent('qbank://changed', { exam_id: 'exam-g2', reason: 'answer_submitted' });
    });
    await waitFor(() => {
      expect(screen.queryByTestId('practice-live-progress-reset-notice')).toBeNull();
    });
    normalView.unmount();

    // readOnly=true never queries qbank_get_question even on local/host/sync events.
    mocks.invoke.mockClear();
    liveAttemptCount = 0;
    render(<BatchPracticeWorkspace practiceId={attempt.id} submitted readOnly onBack={vi.fn()} />);
    await screen.findByText('Synthetic immediate-practice question 1');
    await act(async () => {
      window.dispatchEvent(new CustomEvent('qbank:mistakes-changed', { detail: { examId: 'exam-g2' } }));
      emitHostEvent('qbank://changed', { exam_id: 'exam-g2', reason: 'progress_reset' });
      notifyLearningSync('vfs');
    });
    expect(mocks.invoke.mock.calls.filter(([cmd]) => cmd === 'qbank_get_question')).toHaveLength(0);
    expect(screen.queryByTestId('practice-live-progress-reset-notice')).toBeNull();
  });
});
