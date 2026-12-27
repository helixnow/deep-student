import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { PracticeAttempt } from '@/api/practiceApi';
import i18n from '@/i18n';
import BatchPracticeWorkspace from '../BatchPracticeWorkspace';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@tauri-apps/api/event', () => ({ listen: async () => () => {} }));
vi.mock('@/features/chat/components/renderers', () => ({
  MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div>,
  StreamingMarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div>,
}));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));

afterEach(() => {
  cleanup();
  invoke.mockReset();
});

it.each(['verdict', 'retry', 'score'] as const)('submits only the first same-frame grading action (%s)', async first => {
  const attempt: PracticeAttempt = {
    id: 'attempt', scope_id: 'exam', paper_id: null, title: 'Grading', mode: 'sequential',
    questions: [{
      id: 'q1', exam_id: 'exam', content: 'Question', question_type: 'single_choice',
      options: [{ key: 'A', content: 'First' }, { key: 'B', content: 'Second' }],
      answer: 'A', status: 'review', attempt_count: 1, correct_count: 0,
      tags: [], is_favorite: false, is_bookmarked: false, source_type: 'manual',
      created_at: '', updated_at: '', images: [],
    }],
    answers: { q1: 'B' }, marked_ids: [], elapsed_seconds: 30, duration_seconds: null,
    status: 'needs_review', origin_device_id: 'device', created_at: '', submitted_at: '',
    results: [{
      question_id: 'q1', status: 'failed', is_correct: null, score: null, feedback: null,
      error: 'Grading interrupted', submission_id: 'submission', source_available: true,
    }],
  };
  const writes: string[] = [];
  invoke.mockImplementation(async (command, args) => {
    if (command === 'qbank_get_practice') return attempt;
    if (command === 'qbank_get_question') return attempt.questions[0];
    if (command === 'qbank_retry_practice_grading') {
      writes.push('retry');
      return { ...attempt, results: [{ ...attempt.results[0], status: 'pending' }] };
    }
    if (command === 'qbank_grade_practice_manually') {
      writes.push(args.score == null ? 'verdict' : 'score');
      return {
        ...attempt,
        results: [{ ...attempt.results[0], status: args.correct ? 'correct' : 'incorrect', error: null }],
      };
    }
  });
  render(<BatchPracticeWorkspace practiceId={attempt.id} submitted onBack={vi.fn()} />);
  fireEvent.click(await screen.findByTestId('practice-manual-override-toggle'));
  const verdict = screen.getByRole('button', { name: i18n.t('practice:batch.markCorrect') });
  const retry = screen.getByRole('button', { name: i18n.t('practice:batch.retryGrading') });
  const score = screen.getByTestId('practice-manual-override-save');
  await act(async () => {
    fireEvent.click({ verdict, retry, score }[first]);
    fireEvent.click(retry);
    fireEvent.click(verdict);
    fireEvent.click(score);
  });
  expect(writes).toEqual([first]);
});
