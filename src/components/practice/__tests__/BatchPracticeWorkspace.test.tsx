import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { useTranslation } from 'react-i18next';
import userEvent from '@testing-library/user-event';
import type { PracticeDraft, PracticeAttempt, PracticeResult } from '@/api/practiceApi';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  notify: vi.fn(),
  listeners: new Map<string, (event: { payload: unknown }) => void | Promise<void>>(),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (
    name: string,
    handler: (event: { payload: unknown }) => void | Promise<void>,
  ) => {
    mocks.listeners.set(name, handler);
    return () => {
      if (mocks.listeners.get(name) === handler) mocks.listeners.delete(name);
    };
  }),
}));
vi.mock('@/features/chat/components/renderers', () => ({
  MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div>,
  StreamingMarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div>,
}));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: mocks.notify }));

import BatchPracticeWorkspace from '../BatchPracticeWorkspace';
import { takeSavedPractice } from '../practiceViewportHandoff';
import PracticeRecords from '../PracticeRecords';
import PaperLibrary from '../PaperLibrary';
import { readUngradedDraft } from '../ungradedDraft';
import { ContainerSizeProvider } from '@/hooks/useBreakpoint';
import i18n from '@/i18n';

function draft(): PracticeDraft {
  const question = {
    id: 'q1',
    exam_id: 'exam1',
    content: 'First question',
    question_type: 'single_choice' as const,
    options: [
      { key: 'A', content: 'Option alpha' },
      { key: 'B', content: 'Option beta' },
    ],
    answer: 'B',
    explanation: 'SECRET EXPLANATION',
    status: 'review' as const,
    user_answer: 'B',
    is_correct: true,
    attempt_count: 5,
    correct_count: 2,
    tags: [],
    is_favorite: false,
    is_bookmarked: false,
    source_type: 'manual' as const,
    created_at: '',
    updated_at: '',
    images: [],
  };
  return {
    id: 'draft1',
    scope_id: 'exam1',
    paper_id: null,
    title: 'My practice',
    mode: 'sequential',
    questions: [question, { ...question, id: 'q2', content: 'Second question' }],
    answers: {},
    marked_ids: [],
    current_index: 0,
    elapsed_seconds: 0,
    duration_seconds: null,
    deadline: null,
    revision: 1,
    created_at: '',
    updated_at: '',
  };
}

function resultFor(status: PracticeResult['status'], questionId = 'q1'): PracticeResult {
  return {
    question_id: questionId,
    status,
    is_correct:
      status === 'correct' ? true : status === 'incorrect' || status === 'partial' ? false : null,
    score: status === 'correct' ? 100 : status === 'partial' ? 60 : status === 'incorrect' ? 0 : null,
    feedback: null,
    error: null,
    source_available: true,
    submission_id: status === 'unanswered' ? null : `submission-${questionId}`,
  };
}

function submittedAttempt(
  status?: PracticeResult['status'],
  overrides: Partial<PracticeAttempt> = {},
): PracticeAttempt {
  const base = draft();
  return {
    id: base.id,
    scope_id: base.scope_id,
    paper_id: base.paper_id,
    title: base.title,
    mode: base.mode,
    questions: base.questions,
    answers: base.answers,
    marked_ids: base.marked_ids,
    results: status ? [resultFor(status)] : [],
    elapsed_seconds: base.elapsed_seconds,
    duration_seconds: base.duration_seconds,
    status: 'completed',
    origin_device_id: 'device1',
    created_at: base.created_at,
    submitted_at: '2026-10-28T00:00:00Z',
    ...overrides,
  };
}

function manualVerdictButtonLabels(): string[] {
  return [
    i18n.t('practice:batch.markCorrect'),
    i18n.t('practice:batch.markWrong'),
  ];
}

function queryManualVerdictButtons(): HTMLElement[] {
  return manualVerdictButtonLabels().flatMap((name) =>
    screen.queryAllByRole('button', { name }),
  );
}

beforeEach(async () => {
  await i18n.changeLanguage('zh-CN');
  mocks.invoke.mockReset();
  mocks.listeners.clear();
});
afterEach(() => {
  localStorage.removeItem('qbank.ungraded.v1.draft1');
  cleanup();
  mocks.listeners.clear();
});

it('resumes drills in the inline editor and sums only completed rounds for this bank', async () => {
  const saved = { ...draft(), mode: 'immediate', elapsed_seconds: 19, immediate_results: [{ question_id: 'q1' }] };
  const open = vi.fn();
  const resume = vi.fn();
  mocks.invoke.mockImplementation(async (command, args) => {
    if (command === 'qbank_get_practice') return saved;
    if (command === 'qbank_list_practices') return args.submitted
      ? [{ ...saved, id: 'done', elapsed_seconds: 64 }, { ...saved, id: 'second', mode: 'sequential', elapsed_seconds: 29 }]
      : [saved];
  });
  render(<PracticeRecords scopeId="exam1" onOpen={open} onResumeDrill={resume} />);
  fireEvent.click(await screen.findByRole('button', { name: /继续练习/ }));
  await waitFor(() => expect(resume).toHaveBeenCalledWith(saved));
  expect(open).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: /练习记录/ }));
  expect(screen.getByText(/已交卷用时合计 01:33/)).toBeInTheDocument();
  fireEvent.click(screen.getAllByRole('button', { name: /查看结果/ })[0]!);
  expect(open).toHaveBeenCalledWith('done', true);
});

it('offers to finish a drill with no remaining live questions without discarding or resubmitting its answers', async () => {
  const saved = { ...draft(), mode: 'immediate', revision: 4, questions: draft().questions.slice(0, 1),
    answers: { q1: 'A' }, immediate_results: [resultFor('correct')] };
  const open = vi.fn();
  const resume = vi.fn();
  mocks.invoke.mockImplementation(async (command, args) => {
    if (command === 'qbank_get_practice') return saved;
    if (command === 'qbank_list_practices') return args.submitted ? [] : [saved];
    if (command === 'qbank_submit_practice') return submittedAttempt('correct');
    throw new Error(command);
  });
  render(<PracticeRecords scopeId="exam1" onOpen={open} onResumeDrill={resume} />);
  const continueButton = await screen.findByRole('button', { name: /继续练习/ });
  fireEvent.click(continueButton);
  await screen.findByText(/剩余未答题已移除/);
  fireEvent.click(screen.getByRole('button', { name: /取消/ }));
  expect(mocks.invoke.mock.calls.some(([cmd]) => cmd === 'qbank_submit_practice' || cmd === 'qbank_delete_practice')).toBe(false);
  fireEvent.click(continueButton);
  fireEvent.click(await screen.findByRole('button', { name: /确认交卷/ }));
  await waitFor(() => expect(open).toHaveBeenCalledWith('draft1', true));
  expect(mocks.invoke).toHaveBeenCalledWith('qbank_submit_practice', { id: 'draft1', revision: 4 });
  expect(resume).not.toHaveBeenCalled();
});

it('does not transfer a draft delete confirmation to a newly submitted result with the same id', async () => {
  let submitted = false;
  mocks.invoke.mockImplementation(async (command, args) => {
    if (command === 'qbank_list_practices') return args.submitted === submitted
      ? [{ ...draft(), pending_count: 0, updated_at: '2026-10-28T00:00:00Z' }] : [];
  });
  render(<PracticeRecords scopeId="exam1" onOpen={vi.fn()} />);
  const prompt = i18n.t('practice:batch.deleteRecord');
  fireEvent.click(await screen.findByRole('button', { name: i18n.t('common:delete') }));
  expect(screen.getByText(prompt)).toBeInTheDocument();
  submitted = true;
  await act(async () => {
    await mocks.listeners.get('qbank://changed')!({ payload: { exam_id: 'exam1', reason: 'practice_submitted' } });
  });
  fireEvent.click(await screen.findByRole('button', { name: /练习记录/ }));
  expect(screen.getByText('My practice')).toBeInTheDocument();
  expect(screen.queryByText(prompt)).toBeNull();
  const remove = i18n.t('common:delete');
  fireEvent.click(screen.getByRole('button', { name: remove }));
  fireEvent.click(screen.getAllByRole('button', { name: remove }).at(-1)!);
  await waitFor(() => expect(screen.queryByText(prompt)).toBeNull());
  expect(mocks.invoke).toHaveBeenCalledWith('qbank_delete_practice', { id: 'draft1', submitted: true });
});

it('clears actionable records on a paper switch even when loading the new paper fails', async () => {
  let fail = false;
  mocks.invoke.mockImplementation(async (command, args) => {
    if (command === 'qbank_list_practices') {
      if (fail) throw new Error('cannot read second paper');
      return args.submitted ? [] : [{ ...draft(), paper_id: 'first', updated_at: '2026-10-28T00:00:00Z' }];
    }
  });
  const view = render(<PracticeRecords scopeId="exam1" paperId="first" onOpen={vi.fn()} />);
  fireEvent.click(await screen.findByRole('button', { name: i18n.t('common:delete') }));
  fail = true;
  view.rerender(<PracticeRecords scopeId="exam1" paperId="second" onOpen={vi.fn()} />);
  expect(await screen.findByRole('alert')).toHaveTextContent('cannot read second paper');
  expect(screen.queryByText('My practice')).toBeNull();
  expect(screen.queryByText(i18n.t('practice:batch.deleteRecord'))).toBeNull();
});

it('saves and restores selections when changing questions without grading or revealing previous results', async () => {
  let saved = draft();
  mocks.invoke.mockImplementation(async (command, args) => {
    if (command === 'qbank_get_practice') return saved;
    if (command === 'qbank_save_practice') {
      saved = { ...saved, ...args.request, revision: saved.revision + 1 };
      return saved;
    }
    if (command === 'qbank_resume_practice_grading') return;
    throw new Error(`Unexpected command ${command}`);
  });
  render(<BatchPracticeWorkspace practiceId="draft1" onBack={vi.fn()} />);
  await screen.findByText('First question');
  expect(screen.queryByText('SECRET EXPLANATION')).toBeNull();
  expect(screen.queryByRole('button', { name: /AI 解析/ })).toBeNull();
  expect(screen.queryByText('回答正确')).toBeNull();
  fireEvent.click(screen.getByRole('radio', { name: /Option alpha/ }));
  fireEvent.click(screen.getByRole('button', { name: /下一题/ }));
  await screen.findByText('Second question');
  fireEvent.click(screen.getByRole('button', { name: /上一题/ }));
  await screen.findByText('First question');
  expect(screen.getByRole('radio', { name: /Option alpha/ })).toBeChecked();
  expect(saved.answers).toEqual({ q1: 'A' });
  expect(
    mocks.invoke.mock.calls.some(
      ([command]) => command === 'qbank_submit_answer' || command === 'qbank_ai_grade',
    ),
  ).toBe(false);
});

it('keeps unsaved answers on a failed save and submits the newest version only after retry', async () => {
  let saved = draft();
  let fail = true;
  mocks.invoke.mockImplementation(async (command, args) => {
    if (command === 'qbank_get_practice') return saved;
    if (command === 'qbank_save_practice') {
      if (fail) throw new Error('disk full');
      saved = { ...saved, ...args.request, revision: saved.revision + 1 };
      return saved;
    }
    if (command === 'qbank_resume_practice_grading') return;
    throw new Error(`Unexpected command ${command}`);
  });
  const onBack = vi.fn();
  render(<BatchPracticeWorkspace practiceId="draft1" onBack={onBack} />);
  await screen.findByText('First question');
  fireEvent.click(screen.getByRole('radio', { name: /Option beta/ }));
  fireEvent.click(screen.getByRole('button', { name: /下一题/ }));
  await screen.findByText('disk full');
  expect(screen.getByText('First question')).toBeInTheDocument();
  expect(screen.getByRole('radio', { name: /Option beta/ })).toBeChecked();
  fail = false;
  fireEvent.click(screen.getByRole('button', { name: /重试/ }));
  await waitFor(() => expect(saved.answers.q1).toBe('B'));
  expect(onBack).not.toHaveBeenCalled();
});

it.each([true, false])('recovers a lost save reply only when every stored change matches (match=%s)', async matches => {
  let saved = draft();
  const back = vi.fn();
  mocks.invoke.mockImplementation(async (command, args) => {
    if (command === 'qbank_get_practice') return args.submitted ? null : saved;
    if (command === 'qbank_save_practice') {
      if (saved.revision !== args.request.revision) throw new Error('stale revision');
      saved = { ...saved, ...args.request, revision: saved.revision + 1 };
      if (!matches) saved.answers = { q1: 'B' };
      if (saved.revision === 2) throw new Error('reply lost');
      return saved;
    }
  });
  render(<BatchPracticeWorkspace practiceId="draft1" onBack={back} />);
  fireEvent.click(await screen.findByRole('radio', { name: /Option alpha/ }));
  fireEvent.click(screen.getByRole('button', { name: /下一题/ }));
  if (!matches) {
    expect(await screen.findByText('reply lost')).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /Option alpha/ })).toBeChecked();
    expect(saved.answers).toEqual({ q1: 'B' });
    return;
  }
  await screen.findByText('Second question');
  fireEvent.click(screen.getByRole('radio', { name: /Option beta/ }));
  fireEvent.click(screen.getByRole('button', { name: '返回' }));
  await waitFor(() => expect(back).toHaveBeenCalledOnce());
  expect(saved).toMatchObject({ answers: { q1: 'A', q2: 'B' }, revision: 3 });
});

it('flushes the latest answer before one whole-paper submission and keeps pending separate from wrong', async () => {
  let saved = draft();
  let completed: PracticeAttempt | null = null;
  mocks.invoke.mockImplementation(async (command, args) => {
    if (command === 'qbank_get_practice') return args.submitted ? completed : saved;
    if (command === 'qbank_save_practice') {
      saved = { ...saved, ...args.request, revision: saved.revision + 1 };
      return saved;
    }
    if (command === 'qbank_submit_practice') {
      expect(args.revision).toBe(saved.revision);
      expect(saved.answers.q1).toBe('A');
      completed = {
        ...saved,
        status: 'grading',
        submitted_at: '',
        origin_device_id: 'device1',
        results: [
          {
            question_id: 'q1',
            status: 'pending',
            is_correct: null,
            score: null,
            feedback: null,
            error: null,
            source_available: true,
            submission_id: 's1',
          },
          {
            question_id: 'q2',
            status: 'unanswered',
            is_correct: null,
            score: null,
            feedback: null,
            error: null,
            source_available: true,
            submission_id: null,
          },
        ],
      } satisfies PracticeAttempt;
      return completed;
    }
    if (command === 'qbank_resume_practice_grading') return;
    throw new Error(`Unexpected command ${command}`);
  });
  render(<BatchPracticeWorkspace practiceId="draft1" onBack={vi.fn()} />);
  await screen.findByText('First question');
  fireEvent.click(screen.getByRole('radio', { name: /Option alpha/ }));
  fireEvent.click(screen.getByRole('button', { name: '交卷' }));
  await screen.findByRole('dialog');
  const buttons = screen.getAllByRole('button', { name: '交卷' });
  fireEvent.click(buttons[buttons.length - 1]);
  await screen.findByText('待批改 1 题');
  expect(screen.getByText('错误 0 题')).toBeInTheDocument();
  expect(
    mocks.invoke.mock.calls.filter(([command]) => command === 'qbank_submit_practice'),
  ).toHaveLength(1);
});

it.each([true, false])('checks for an existing attempt (%s) before retrying submission', async (alreadySubmitted) => {
  let saved = draft();
  let retry = false;
  let completed = alreadySubmitted;
  const calls: string[] = [];
  mocks.invoke.mockImplementation(async (command, args) => {
    if (command === 'qbank_get_practice') {
      if (!args.submitted) return saved;
      calls.push('check');
      if (retry && completed) return submittedAttempt('correct', { answers: saved.answers });
      throw new Error('not submitted');
    }
    if (command === 'qbank_save_practice') {
      saved = { ...saved, ...args.request, revision: saved.revision + 1 };
      return saved;
    }
    if (command === 'qbank_submit_practice') {
      calls.push('submit');
      if (!retry) throw new Error('offline');
      completed = true;
      return submittedAttempt('correct', { answers: saved.answers });
    }
  });
  render(<BatchPracticeWorkspace practiceId="draft1" onBack={vi.fn()} />);
  await screen.findByText('First question');
  fireEvent.click(screen.getByRole('radio', { name: /Option beta/ }));
  fireEvent.click(screen.getByRole('button', { name: '交卷' }));
  await screen.findByRole('dialog');
  fireEvent.click(screen.getAllByRole('button', { name: '交卷' }).at(-1)!);
  await screen.findByText('offline');
  expect(saved.answers).toEqual({ q1: 'B' });
  expect(calls).toEqual(['submit', 'check']);
  retry = true;
  fireEvent.click(screen.getByRole('button', { name: '重新交卷' }));
  await screen.findByText('正确 1 题');
  // The results view also reconciles once after subscribing to grading events.
  expect(calls).toEqual(alreadySubmitted
    ? ['submit', 'check', 'check', 'check']
    : ['submit', 'check', 'check', 'submit', 'check']);
});

it.each([true, false])('coordinates back and submit during slow save (success=%s)', async (success) => {
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => { finish = resolve; });
  const onBack = vi.fn();
  mocks.invoke.mockImplementation(async (command, args) => {
    if (command === 'qbank_get_practice') return draft();
    if (command === 'qbank_save_practice') {
      await pending;
      if (!success) throw new Error('unavailable');
      return { ...draft(), ...args.request, revision: 2 };
    }
  });
  render(<BatchPracticeWorkspace practiceId="draft1" onBack={onBack} />);
  await screen.findByText('First question');
  fireEvent.click(screen.getByRole('radio', { name: /Option alpha/ }));
  const back = screen.getByRole('button', { name: '返回' });
  const submit = screen.getByRole('button', { name: '交卷' });
  fireEvent.click(back);
  fireEvent.click(back);
  expect(submit).toBeDisabled();
  fireEvent.click(submit);
  expect(screen.queryByRole('dialog')).toBeNull();
  await act(async () => { finish(); });
  expect(onBack).toHaveBeenCalledTimes(success ? 1 : 0);
  expect(mocks.invoke.mock.calls.some(([cmd]) => cmd === 'qbank_submit_practice')).toBe(false);
  if (!success) {
    expect(submit).toBeEnabled();
    expect(back).toBeEnabled();
    expect(screen.getByRole('radio', { name: /Option alpha/ })).toBeChecked();
  }
});

it('protects a different local answer if another window submits an untimed draft during exit', async () => {
  const back = vi.fn();
  const result = submittedAttempt('correct', { answers: { q1: 'B' } });
  mocks.invoke.mockImplementation(async (command, args) => {
    if (command === 'qbank_get_practice') return args.submitted ? result : draft();
    if (command === 'qbank_save_practice') throw new Error('Practice draft not found');
  });
  const current = render(<BatchPracticeWorkspace practiceId="draft1" onBack={back} />);
  fireEvent.click(await screen.findByRole('radio', { name: /Option alpha/ }));
  fireEvent.click(screen.getByRole('button', { name: '返回' }));
  fireEvent.click(await screen.findByRole('button', { name: '查看本地答案' }));
  expect(await screen.findByRole('dialog')).toHaveTextContent('A');
  const save = screen.getByRole('button', { name: '保存本机草稿' });
  const storage = localStorage;
  const write = vi.fn((key: string, value: string) => {
    if (key === 'qbank.ungraded.v1.draft1') throw new DOMException('Storage full', 'QuotaExceededError');
    storage.setItem(key, value);
  });
  vi.stubGlobal('localStorage', {
    getItem: storage.getItem.bind(storage),
    setItem: write,
    removeItem: storage.removeItem.bind(storage),
  });
  try {
    fireEvent.click(save);
    expect(write).toHaveBeenCalledWith('qbank.ungraded.v1.draft1', expect.any(String));
    expect(screen.getByRole('dialog')).toHaveTextContent(i18n.t('practice:batch.localSaveFailed'));
    expect(readUngradedDraft(result)).toEqual([]);
  } finally {
    vi.unstubAllGlobals();
  }
  fireEvent.click(save);
  expect(readUngradedDraft(result)[0]?.answer).toBe('A');
  expect(readUngradedDraft({ ...result, scope_id: 'another' })).toEqual([]);
  expect(readUngradedDraft({ ...result, origin_device_id: 'another' })).toEqual([]);
  expect(readUngradedDraft({ ...result, created_at: '2025-03-01T00:00:00Z' })).toEqual([]);
  current.unmount();
  render(<BatchPracticeWorkspace practiceId="draft1" submitted onBack={back} />);
  fireEvent.click(await screen.findByRole('button', { name: '查看本地答案' }));
  expect(screen.getByRole('dialog')).toHaveTextContent('A');
  fireEvent.click(screen.getByRole('button', { name: i18n.t('practice:batch.removeLocal') }));
  expect(readUngradedDraft(result)).toEqual([]);
  expect(screen.queryByRole('button', { name: '查看本地答案' })).not.toBeInTheDocument();
  expect(result.answers).toEqual({ q1: 'B' });
  expect(back).not.toHaveBeenCalled();
  expect(mocks.invoke.mock.calls.some(([command]) => command === 'qbank_submit_practice')).toBe(false);
});

it('shows the committed score and protects a late local answer without retrying the missing draft', async () => {
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const onBack = vi.fn();
  const onDirtyChange = vi.fn();
  const deadline = Date.now() + 60_000;
  mocks.invoke.mockImplementation(async (command, args) => {
    if (command === 'qbank_get_practice') {
      return args.submitted
        ? submittedAttempt('unanswered')
        : { ...draft(), deadline: new Date(deadline).toISOString() };
    }
    if (command === 'qbank_save_practice') {
      await waiting;
      throw new Error('Practice draft not found');
    }
  });
  render(<BatchPracticeWorkspace practiceId="draft1" onBack={onBack} onDirtyChange={onDirtyChange} />);
  await screen.findByText('First question');
  fireEvent.click(screen.getByRole('radio', { name: /Option alpha/ }));
  fireEvent.click(screen.getByRole('button', { name: '返回' }));
  const clock = vi.spyOn(Date, 'now').mockReturnValue(deadline + 5000);
  try {
    await act(async () => { release(); });
  } finally {
    clock.mockRestore();
  }
  expect(await screen.findByRole('button', { name: '查看本地答案' })).toBeEnabled();
  expect(screen.queryByRole('button', { name: '重新交卷' })).toBeNull();
  expect(screen.queryByRole('radio')).toBeNull();
  expect(onDirtyChange).toHaveBeenLastCalledWith(true);
  expect(onBack).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '返回' }));
  const dialog = await screen.findByRole('dialog');
  expect(dialog).toHaveTextContent('第 1 题');
  expect(dialog).toHaveTextContent('A');
  fireEvent.click(screen.getByRole('button', { name: '留在此页' }));
  await waitFor(() => expect(screen.getByRole('button', { name: '返回' })).toBeEnabled());
  expect(onBack).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '返回' }));
  fireEvent.click(await screen.findByRole('button', { name: '放弃本地改动并离开' }));
  await waitFor(() => expect(onBack).toHaveBeenCalledTimes(1));
  expect(onDirtyChange).toHaveBeenLastCalledWith(false);
  expect(mocks.invoke.mock.calls.filter(([cmd]) => cmd === 'qbank_save_practice')).toHaveLength(1);
  expect(mocks.invoke.mock.calls.some(([cmd]) => cmd === 'qbank_submit_practice')).toBe(false);
});

describe('deadline and draft ownership', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-28T09:00:00Z'));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function setup(mode = 'mock_exam') {
    const timed = mode !== 'sequential';
    let saved: PracticeDraft = {
      ...draft(),
      mode,
      duration_seconds: timed ? 10 : null,
      deadline: timed ? new Date(Date.now() + 10_000).toISOString() : null,
    };
    let result: PracticeAttempt | null = null;
    const submit = vi.fn(async () => {
      result = submittedAttempt('correct', { answers: saved.answers, elapsed_seconds: 10 });
      return result;
    });
    mocks.invoke.mockImplementation(async (command, args) => {
      if (command === 'qbank_get_practice') {
        if (!args.submitted) return saved;
        if (!result) throw new Error('not submitted');
        return result;
      }
      if (command === 'qbank_save_practice') {
        saved = { ...saved, ...args.request, revision: saved.revision + 1 };
        return saved;
      }
      if (command === 'qbank_submit_practice') return submit();
    });
    return {
      submit,
      getSaved: () => saved,
      complete: (attempt: PracticeAttempt) => { result = attempt; },
    };
  }

  it('flushes on deactivation and never charges hidden time to the untimed paper', async () => {
    const { getSaved } = setup('sequential');
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    const workspace = (active: boolean) => <BatchPracticeWorkspace practiceId="draft1" onBack={vi.fn()} isActive={active} />;
    const view = render(workspace(true));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    fireEvent.click(screen.getByRole('radio', { name: 'Option beta' }));
    await act(async () => { view.rerender(workspace(false)); });
    expect(getSaved()).toMatchObject({ answers: { q1: 'B' }, elapsed_seconds: 2 });
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    view.rerender(workspace(true));
    visibility.mockReturnValue('hidden');
    fireEvent(document, new Event('visibilitychange'));
    await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
    visibility.mockReturnValue('visible');
    fireEvent(document, new Event('visibilitychange'));
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '下一题' })); });
    expect(getSaved()).toMatchObject({ answers: { q1: 'B' }, current_index: 1, elapsed_seconds: 3 });
  });

  it.each(['visibilitychange', 'pageshow'])('submits the latest answer on %s without waiting for a throttled interval', async event => {
    const { submit, getSaved } = setup();
    render(<BatchPracticeWorkspace practiceId="draft1" onBack={vi.fn()} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    fireEvent.click(screen.getByRole('radio', { name: 'Option beta' }));
    vi.setSystemTime(Date.now() + 11_000);
    await act(async () => {
      fireEvent(event === 'pageshow' ? window : document, new Event(event));
      fireEvent.click(screen.getByRole('radio', { name: 'Option alpha' }));
    });
    expect(submit).toHaveBeenCalledTimes(1);
    expect(getSaved().answers).toEqual({ q1: 'B' });
    expect(screen.getByText('正确 1 题')).toBeInTheDocument();
    expect(screen.getByText('00:10')).toBeInTheDocument();
  });

  it.each(['notification', 'resume'])('recovers a failed submission from the official result on %s', async source => {
    const { submit, complete, getSaved } = setup('timed');
    submit.mockRejectedValueOnce(new Error('interrupted'));
    render(<BatchPracticeWorkspace practiceId="draft1" onBack={vi.fn()} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    fireEvent.click(screen.getByRole('radio', { name: 'Option beta' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(screen.getByRole('alert')).toHaveTextContent('interrupted');
    expect(getSaved().answers).toEqual({ q1: 'B' });
    const result = submittedAttempt('correct', { answers: getSaved().answers, elapsed_seconds: 10 });
    complete(result);
    const notify = (id: string) => mocks.listeners.get('qbank-practice-updated')?.({ payload: id });
    await act(async () => { await notify('other-draft'); });
    expect(screen.getByRole('alert')).toHaveTextContent('interrupted');
    await act(async () => {
      if (source === 'notification') await notify('draft1');
      else fireEvent(window, new Event('pageshow'));
    });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText('正确 1 题')).toBeInTheDocument();
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it.each(['pageshow', 'visibilitychange', 'focus', 'tab'])('recovers another window’s early submission on %s', async signal => {
    const { submit, complete } = setup('timed');
    const onDirtyChange = vi.fn();
    const workspace = (active: boolean) => (
      <BatchPracticeWorkspace practiceId="draft1" onBack={vi.fn()} onDirtyChange={onDirtyChange} isActive={active} />
    );
    const view = render(workspace(true));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    if (signal === 'tab') view.rerender(workspace(false));
    complete(submittedAttempt('correct', { answers: { q1: 'B' } }));
    await act(async () => {
      if (signal === 'tab') view.rerender(workspace(true));
      else fireEvent(signal === 'visibilitychange' ? document : window, new Event(signal));
    });
    expect(screen.getByText('正确 1 题')).toBeInTheDocument();
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
    expect(submit).not.toHaveBeenCalled();
  });

  it('ignores a failed navigation write once the deadline result has replaced the draft', async () => {
    const { complete, submit } = setup();
    const onDirtyChange = vi.fn();
    render(<BatchPracticeWorkspace practiceId="draft1" onBack={vi.fn()} onDirtyChange={onDirtyChange} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    let rejectSave!: (error: Error) => void;
    mocks.invoke.mockImplementationOnce(() => new Promise((_, reject) => { rejectSave = reject; }));
    fireEvent.click(screen.getByRole('button', { name: '下一题' }));
    expect(mocks.invoke).toHaveBeenLastCalledWith('qbank_save_practice', expect.anything());
    await act(async () => { await vi.advanceTimersByTimeAsync(11_000); });
    complete(submittedAttempt('unanswered'));
    await act(async () => { await mocks.listeners.get('qbank-practice-updated')?.({ payload: 'draft1' }); });
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.getByRole('button', { name: '返回' })).toBeEnabled();
    await act(async () => { rejectSave(new Error('draft removed')); });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
    expect(submit).not.toHaveBeenCalled();
  });

  it('recovers a running timed paper when the initial create reply is lost', async () => {
    const { getSaved } = setup('timed');
    const { id, scope_id, title, mode } = getSaved();
    mocks.invoke.mockRejectedValueOnce(new Error('lost create reply'));
    render(<BatchPracticeWorkspace
      request={{ id, scope_id, title, mode, duration_seconds: 10, question_ids: ['q1', 'q2'] }}
      onBack={vi.fn()}
    />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(mocks.invoke).toHaveBeenCalledWith('qbank_get_practice', { id, submitted: false });
    expect(screen.getByRole('radio', { name: 'Option beta' })).toBeEnabled();
    expect(screen.getByText('00:10')).toBeInTheDocument();
  });

  it('keeps an unsaved choice when the parent recreates the same timed request', async () => {
    const { getSaved } = setup('timed');
    const { id, scope_id, title, mode } = getSaved();
    const workspace = () => <BatchPracticeWorkspace
      request={{ id, scope_id, title, mode, duration_seconds: 10, question_ids: ['q1', 'q2'] }}
      onBack={vi.fn()}
    />;
    mocks.invoke.mockResolvedValueOnce(getSaved());
    const view = render(workspace());
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    fireEvent.click(screen.getByRole('radio', { name: 'Option beta' }));
    await act(async () => { view.rerender(workspace()); });
    expect(screen.getByRole('radio', { name: 'Option beta' })).toBeChecked();
    expect(mocks.invoke.mock.calls.filter(([cmd]) => cmd === 'qbank_create_practice')).toHaveLength(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(350); });
    expect(getSaved().answers).toEqual({ q1: 'B' });
  });

  it('allows leaving a confirmed result while the original submit reply is still pending', async () => {
    const { submit, complete } = setup();
    let release!: (result: PracticeAttempt) => void;
    submit.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const back = vi.fn();
    render(<BatchPracticeWorkspace practiceId="draft1" onBack={back} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(submit).toHaveBeenCalledTimes(1);
    const result = submittedAttempt('unanswered');
    complete(result);
    await act(async () => { fireEvent(window, new Event('focus')); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '返回' })); });
    expect(back).toHaveBeenCalledTimes(1);
    await act(async () => { release(result); });
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it.each(['draft', 'submitted'])('keeps the restart ID after a lost reply and failed read (%s)', async phase => {
    const original = submittedAttempt('correct', { mode: 'timed', duration_seconds: 600 });
    let created: PracticeDraft | undefined;
    let offline = true;
    const ids: string[] = [];
    mocks.invoke.mockImplementation(async (command, args) => {
      if (command === 'qbank_create_practice') {
        ids.push(args.request.id);
        created ??= { ...draft(), id: args.request.id, mode: 'timed', duration_seconds: 600,
          deadline: new Date(Date.now() + 600_000).toISOString() };
        if (offline) throw new Error('restart reply lost');
        if (phase === 'submitted') throw new Error('already submitted');
        return created;
      }
      if (command !== 'qbank_get_practice') return;
      if (args.id === original.id) return original;
      if (offline || !args.submitted) throw new Error('draft unavailable');
      return submittedAttempt('unanswered', { id: args.id, mode: 'timed', duration_seconds: 600 });
    });
    render(<BatchPracticeWorkspace practiceId={original.id} submitted onBack={vi.fn()} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    const restart = () => fireEvent.click(screen.getByRole('button', { name: '重新练习' }));
    await act(async () => { restart(); });
    expect(screen.getByRole('alert')).toHaveTextContent('restart reply lost');
    offline = false;
    await act(async () => { restart(); });
    expect(ids).toEqual([created!.id, created!.id]);
    expect(screen.queryByRole('alert')).toBeNull();
    if (phase === 'draft') expect(screen.getByRole('radio', { name: 'Option beta' })).toBeEnabled();
    else {
      expect(screen.queryByRole('radio')).toBeNull();
      expect(screen.queryByText('正确 1 题')).toBeNull();
    }
  });

  it.each([true, false])('creates just one timed draft on repeated restart (lost reply: %s)', async lost => {
    const attempt = submittedAttempt('correct', { mode: 'timed', duration_seconds: 600 });
    let created: PracticeDraft | undefined;
    mocks.invoke.mockImplementation(async (command, args) => {
      if (command === 'qbank_get_practice') return args.submitted ? attempt : created;
      if (command === 'qbank_create_practice') {
        created = { ...draft(), id: args.request.id, mode: 'timed', duration_seconds: 600,
          deadline: new Date(Date.now() + 600_000).toISOString() };
        if (lost) throw new Error('reply lost');
        return created;
      }
    });
    render(<BatchPracticeWorkspace practiceId="draft1" submitted onBack={vi.fn()} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    const restart = screen.getByRole('button', { name: '重新练习' });
    await act(async () => { fireEvent.click(restart); fireEvent.click(restart); });
    expect(mocks.invoke.mock.calls.filter(([command]) => command === 'qbank_create_practice')).toHaveLength(1);
    if (lost) expect(mocks.invoke).toHaveBeenCalledWith('qbank_get_practice', { id: created?.id, submitted: false });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('radio', { name: 'Option beta' })).not.toBeChecked();
  });
});

it('moves on after a 1.3s save despite a stopwatch tick', async () => {
  const saves: PracticeDraft[] = [];
  mocks.invoke.mockImplementation(async (command, args) => {
    if (command === 'qbank_get_practice') return draft();
    if (command === 'qbank_save_practice') {
      saves.push(args.request);
      await new Promise(resolve => setTimeout(resolve, 1300));
      return { ...draft(), ...args.request, revision: 2 };
    }
  });
  render(<BatchPracticeWorkspace practiceId="draft1" onBack={vi.fn()} />);
  await screen.findByText('First question');
  fireEvent.click(screen.getByRole('radio', { name: /Option beta/ }));
  fireEvent.click(screen.getByRole('button', { name: /下一题/ }));
  await screen.findByText('Second question', {}, { timeout: 2200 });
  expect(saves).toMatchObject([{ current_index: 1, answers: { q1: 'B' } }]);
});

it('only formats question links while the answer sheet is open', async () => {
  const saved = draft();
  const first = saved.questions[0]!;
  saved.questions = Array.from({ length: 120 }, (_, i) => ({ ...first, id: `q${i + 1}` }));
  mocks.invoke.mockImplementation(async command => command === 'qbank_get_practice' ? saved : null);
  const { result } = renderHook(() => useTranslation('practice'));
  const translate = vi.spyOn(result.current, 't');
  const formattedLinks = () => translate.mock.calls.some(([key]) => key === 'answerSheet.jumpTo');
  try {
    render(<BatchPracticeWorkspace practiceId={saved.id} onBack={vi.fn()} />);
    await screen.findByText('First question');
    fireEvent.click(screen.getByRole('radio', { name: 'Option alpha' }));
    expect(formattedLinks()).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: '答题卡' }));
    expect(formattedLinks()).toBe(true);
    expect(screen.getByRole('button', { name: '跳转到第 120 题' })).toBeVisible();
    expect(screen.getByText('已答 1 / 120 题')).toBeVisible();
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    translate.mockClear();
    fireEvent.click(screen.getByRole('radio', { name: 'Option beta' }));
    expect(formattedLinks()).toBe(false);
  } finally {
    translate.mockRestore();
  }
});

it('traps narrow answer sheet focus and restores it on close or navigation', async () => {
  mocks.invoke.mockImplementation(async (command, args) => {
    if (command === 'qbank_get_practice') return draft();
    if (command === 'qbank_save_practice') return { ...draft(), ...args.request, revision: 2 };
  });
  render(<ContainerSizeProvider width={820}><BatchPracticeWorkspace practiceId="draft1" onBack={vi.fn()} /></ContainerSizeProvider>);
  await screen.findByText('First question');
  const trigger = screen.getByRole('button', { name: '答题卡' });
  fireEvent.click(trigger);
  const drawer = screen.getByRole('dialog', { name: '答题卡' });
  expect(drawer.contains(document.activeElement)).toBe(true);
  const workspace = trigger.closest('[data-practice-shortcuts]') as HTMLElement;
  expect(workspace.inert).toBe(true);
  expect(workspace.contains(drawer)).toBe(false);
  for (const key of ['b', '2', 'ArrowRight']) fireEvent.keyDown(document.activeElement!, { key });
  expect(screen.getByRole('radio', { name: /Option beta/ })).not.toBeChecked();
  expect(screen.getByText('First question')).toBeInTheDocument();
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  expect(workspace.inert).toBe(false);
  expect(trigger).toHaveFocus();
  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole('button', { name: i18n.t('practice:answerSheet.jumpTo', { index: 2 }) }));
  await screen.findByText('Second question');
  expect(document.activeElement).toHaveTextContent('Second question');
});

it('keeps answer and navigation shortcuts available with a side-by-side answer sheet', async () => {
  mocks.invoke.mockImplementation(async (command, args) => {
    if (command === 'qbank_get_practice') return draft();
    if (command === 'qbank_save_practice') return { ...draft(), ...args.request, revision: 2 };
  });
  render(<ContainerSizeProvider width={900}><BatchPracticeWorkspace practiceId="draft1" onBack={vi.fn()} /></ContainerSizeProvider>);
  await screen.findByText('First question');
  const width = vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(900);
  try {
    fireEvent.click(screen.getByRole('button', { name: '答题卡' }));
    expect(screen.getByRole('complementary', { name: '答题卡' })).toBeInTheDocument();
    fireEvent.keyDown(document.activeElement!, { key: 'b' });
    expect(screen.getByRole('radio', { name: 'Option beta' })).toBeChecked();
    expect(screen.getByRole('radio', { name: 'Option beta' })).toHaveFocus();
    expect(screen.getByText(i18n.t('practice:batch.inlineChoiceNavHint'))).toHaveTextContent('Esc');
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowRight' });
    expect(screen.getByText('First question')).toBeInTheDocument();
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(document.activeElement).toHaveTextContent('First question');
    expect(screen.getByRole('complementary', { name: '答题卡' })).toBeInTheDocument();
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowRight' });
    await screen.findByText('Second question');
    const jump = () => screen.getByRole('button', { name: i18n.t('practice:answerSheet.jumpTo', { index: 1 }) });
    jump().focus();
    fireEvent.keyDown(jump(), { key: 'Escape' });
    const opener = screen.getByRole('button', { name: '答题卡' });
    expect(opener).toHaveFocus();
    fireEvent.click(opener);
    jump().focus();
    fireEvent.click(jump());
    await screen.findByText('First question');
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement).toHaveTextContent('First question');
  } finally {
    width.mockRestore();
  }
});

it('keeps favorites independent from this round marks and answer drafts', async () => {
  let saved = draft();
  const source = { ...saved.questions[0]!, updated_at: 'v1' };
  mocks.invoke.mockImplementation(async (command, args) => {
    if (command === 'qbank_get_practice') return saved;
    if (command === 'qbank_get_question') return source;
    if (command === 'qbank_update_question') return { ...source, is_favorite: true, updated_at: 'v2' };
    if (command === 'qbank_save_practice') {
      saved = { ...saved, ...args.request, revision: saved.revision + 1 };
      return saved;
    }
  });
  render(<BatchPracticeWorkspace practiceId="draft1" onBack={vi.fn()} />);
  await screen.findByText('First question');
  fireEvent.click(await screen.findByRole('button', { name: '收藏' }));
  await waitFor(() => expect(screen.getByRole('button', { name: '收藏' })).toHaveAttribute('aria-pressed', 'true'));
  expect(mocks.invoke).toHaveBeenCalledWith('qbank_update_question', { request: {
    question_id: 'q1', params: { is_favorite: true, expected_updated_at: 'v1' }, record_history: false,
  } });
  expect(saved.marked_ids).toEqual([]);
  expect(saved.answers).toEqual({});
});

it.each(['already starred', 'lost receipt', 'replaced'] as const)('preserves the favorite intent when the source is %s', async scenario => {
  const saved = draft();
  let live = { ...saved.questions[0]!, updated_at: 'v1' };
  let writes = 0;
  mocks.invoke.mockImplementation(async (command, args) => {
    if (command === 'qbank_get_practice') return saved;
    if (command === 'qbank_get_question') return live;
    if (command === 'qbank_toggle_favorite' || command === 'qbank_update_question') {
      writes++;
      if (scenario === 'replaced') live = { ...live, content: 'Replacement question', updated_at: 'v2' };
      if (command === 'qbank_update_question' && args.request.params.expected_updated_at !== live.updated_at) {
        throw new Error('QBANK_CONFLICT');
      }
      live = { ...live, is_favorite: !live.is_favorite, updated_at: 'v3' };
      if (scenario === 'lost receipt') throw new Error('private transport details');
      return live;
    }
  });
  render(<BatchPracticeWorkspace practiceId="draft1" onBack={vi.fn()} />);
  const star = await screen.findByRole('button', { name: '收藏', pressed: false });
  if (scenario === 'already starred') live = { ...live, updated_at: 'v2', is_favorite: true };
  fireEvent.click(star);
  if (scenario === 'replaced') {
    await waitFor(() => expect(star).not.toBeInTheDocument());
    expect(live.is_favorite).toBe(false);
    expect(screen.getByText('First question')).toBeInTheDocument();
  } else {
    await waitFor(() => expect(star).toHaveAttribute('aria-pressed', 'true'));
    expect(live.is_favorite).toBe(true);
    expect(screen.queryByText('private transport details')).toBeNull();
  }
  expect(writes).toBe(scenario === 'already starred' ? 0 : 1);
});

it('keeps a resumed draft usable without favoriting a different version of the question', async () => {
  const saved = draft();
  mocks.invoke.mockImplementation(async command => {
    if (command === 'qbank_get_practice') return saved;
    if (command === 'qbank_get_question') return { ...saved.questions[0], content: 'Replacement question' };
  });
  render(<BatchPracticeWorkspace practiceId="draft1" onBack={vi.fn()} />);
  await screen.findByText('First question');
  fireEvent.click(screen.getByRole('radio', { name: /Option beta/ }));
  expect(screen.getByRole('radio', { name: /Option beta/ })).toBeChecked();
  fireEvent.keyDown(document.body, { key: 'F' });
  expect(mocks.invoke.mock.calls.some(([command]) => command === 'qbank_toggle_favorite')).toBe(false);
  expect(screen.queryByRole('button', { name: '收藏' })).toBeNull();
});

it('shows saved failed drafts and diagnostics while keeping the result awaiting grading', async () => {
  const saved = draft();
  const attempt: PracticeAttempt = {
    ...saved, status: 'needs_review', submitted_at: '', origin_device_id: 'device1',
    results: [{
      question_id: 'q1', status: 'failed', is_correct: null, score: null,
      feedback: null, error: 'Output truncated', source_available: true, submission_id: 's1',
      grading_drafts: [{
        feedback: 'Saved interrupted feedback', error: 'Output truncated', created_at: '2026-10-28T00:00:00Z',
        diagnostics: { status: 'truncated', model: 'test-reasoner', model_config_id: 'm1',
          max_output_tokens: 128000, finish_reason: 'length', usage: { completion_tokens: 128000 },
          response_chars: 25, reasoning_chars: 90000, http_status: 200 },
      }],
    }, {
      question_id: 'q2', status: 'unanswered', is_correct: null, score: null, feedback: null,
      error: null, source_available: true, submission_id: null,
    }],
  };
  mocks.invoke.mockImplementation(async (command) => command === 'qbank_get_practice' ? attempt : undefined);
  render(<BatchPracticeWorkspace practiceId="draft1" submitted onBack={vi.fn()} />);
  await screen.findByText('Saved interrupted feedback');
  expect(screen.getByText('待批改 1 题')).toBeInTheDocument();
  expect(screen.getByText('错误 0 题')).toBeInTheDocument();
  expect(screen.getByText(/批改反馈草稿（非正式成绩）/)).toBeInTheDocument();
  expect(screen.getByText('test-reasoner')).toBeInTheDocument();
  expect(screen.getByText('length')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '重新批改' })).toBeInTheDocument();
});

const definitiveStatuses: Array<[string, PracticeResult['status'] | undefined]> = [
  ['correct', 'correct'],
  ['incorrect', 'incorrect'],
  ['partial', 'partial'],
  ['unanswered', 'unanswered'],
  ['missing', undefined],
];

it.each(definitiveStatuses)(
  'hides manual grading actions for a submitted %s result',
  async (_label, status) => {
    const attempt = submittedAttempt(status);
    mocks.invoke.mockImplementation(async (command, args) => {
      if (command === 'qbank_get_practice') return attempt;
      if (command === 'qbank_get_question') {
        const question = attempt.questions.find((item) => item.id === args.questionId);
        return question ? { ...question, is_favorite: false } : null;
      }
      if (command === 'qbank_get_history') return [];
      if (command === 'qbank_resume_practice_grading') return;
      return undefined;
    });

    render(<BatchPracticeWorkspace practiceId="draft1" submitted onBack={vi.fn()} />);
    await screen.findByText('First question');

    expect(queryManualVerdictButtons()).toEqual([]);
    expect(
      mocks.invoke.mock.calls.some(([command]) => command === 'qbank_grade_practice_manually'),
    ).toBe(false);
  },
);

it.each(['pending', 'failed'] as const)(
  'keeps manual grading available for a non-read-only %s result',
  async (status) => {
    const attempt = submittedAttempt(status);
    mocks.invoke.mockImplementation(async (command, args) => {
      if (command === 'qbank_get_practice') return attempt;
      if (command === 'qbank_get_question') {
        const question = attempt.questions.find((item) => item.id === args.questionId);
        return question ? { ...question, is_favorite: false } : null;
      }
      if (command === 'qbank_get_history') return [];
      if (command === 'qbank_resume_practice_grading') return;
      return undefined;
    });

    render(<BatchPracticeWorkspace practiceId="draft1" submitted onBack={vi.fn()} />);
    await screen.findByText('First question');

    expect(queryManualVerdictButtons()).toHaveLength(2);
  },
);

it.each(['pending', 'failed'] as const)(
  'hides manual grading actions for a read-only %s result',
  async (status) => {
    const attempt = submittedAttempt(status);
    mocks.invoke.mockImplementation(async (command, args) => {
      if (command === 'qbank_get_practice') return attempt;
      if (command === 'qbank_get_question') {
        const question = attempt.questions.find((item) => item.id === args.questionId);
        return question ? { ...question, is_favorite: false } : null;
      }
      if (command === 'qbank_get_history') return [];
      if (command === 'qbank_resume_practice_grading') return;
      return undefined;
    });

    render(
      <BatchPracticeWorkspace
        practiceId="draft1"
        submitted
        readOnly
        onBack={vi.fn()}
      />,
    );
    await screen.findByText('First question');

    expect(queryManualVerdictButtons()).toEqual([]);
    expect(
      mocks.invoke.mock.calls.some(([command]) => command === 'qbank_grade_practice_manually'),
    ).toBe(false);
  },
);

it('removes manual grading fallback after a successful manual verdict', async () => {
  let attempt = submittedAttempt('pending');
  mocks.invoke.mockImplementation(async (command, args) => {
    if (command === 'qbank_get_practice') return attempt;
    if (command === 'qbank_get_question') {
      const question = attempt.questions.find((item) => item.id === args.questionId);
      return question ? { ...question, is_favorite: false } : null;
    }
    if (command === 'qbank_grade_practice_manually') {
      attempt = {
        ...attempt,
        results: attempt.results.map((result) =>
          result.question_id === args.questionId
            ? { ...result, status: 'correct', is_correct: true, score: 100 }
            : result,
        ),
      };
      return attempt;
    }
    if (command === 'qbank_get_history') return [];
    if (command === 'qbank_resume_practice_grading') return;
    return undefined;
  });

  render(<BatchPracticeWorkspace practiceId="draft1" submitted onBack={vi.fn()} />);
  await screen.findByText('First question');
  fireEvent.click(screen.getByRole('button', { name: i18n.t('practice:batch.markCorrect') }));

  await waitFor(() => expect(queryManualVerdictButtons()).toEqual([]));
  expect(mocks.invoke).toHaveBeenCalledWith('qbank_grade_practice_manually', {
    id: 'draft1',
    questionId: 'q1',
    correct: true,
  });
  expect(screen.getByText('正确 1 题')).toBeInTheDocument();
});

it('ignores a slow result read after a newer grading notification has resolved', async () => {
  const initial = submittedAttempt('failed');
  let reads = 0;
  let resolveOlder!: (attempt: PracticeAttempt) => void;
  mocks.invoke.mockImplementation(async command => {
    if (command !== 'qbank_get_practice') return;
    if (++reads === 1) return initial;
    if (reads === 2) return new Promise(resolve => { resolveOlder = resolve; });
    return submittedAttempt('correct');
  });
  render(<BatchPracticeWorkspace practiceId="draft1" submitted onBack={vi.fn()} />);
  await waitFor(() => expect(reads).toBe(2));
  await act(async () => { await mocks.listeners.get('qbank-practice-updated')!({ payload: initial.id }); });
  expect(screen.getByText('正确 1 题')).toBeInTheDocument();
  await act(async () => { resolveOlder(initial); });
  expect(queryManualVerdictButtons()).toEqual([]);
  expect(screen.getByText('正确 1 题')).toBeInTheDocument();
});

it('removes manual grading fallback after a pushed verdict refreshes the attempt', async () => {
  let attempt = submittedAttempt('failed');
  mocks.invoke.mockImplementation(async (command, args) => {
    if (command === 'qbank_get_practice') return attempt;
    if (command === 'qbank_get_question') {
      const question = attempt.questions.find((item) => item.id === args.questionId);
      return question ? { ...question, is_favorite: false } : null;
    }
    if (command === 'qbank_get_history') return [];
    if (command === 'qbank_resume_practice_grading') return;
    return undefined;
  });

  render(<BatchPracticeWorkspace practiceId="draft1" submitted onBack={vi.fn()} />);
  await screen.findByText('First question');
  expect(queryManualVerdictButtons()).toHaveLength(2);

  const getAttemptCalls = mocks.invoke.mock.calls.filter(
    ([command, args]) => command === 'qbank_get_practice' && args.submitted,
  ).length;
  attempt = {
    ...attempt,
    results: [{ ...resultFor('incorrect'), status: 'incorrect', is_correct: false, score: 0 }],
  };
  const pushed = mocks.listeners.get('qbank-practice-updated');
  expect(pushed).toBeDefined();
  await act(async () => {
    await pushed!({ payload: attempt.id });
  });

  await waitFor(() => expect(queryManualVerdictButtons()).toEqual([]));
  expect(
    mocks.invoke.mock.calls.filter(
      ([command, args]) => command === 'qbank_get_practice' && args.submitted,
    ).length,
  ).toBeGreaterThan(getAttemptCalls);
  expect(screen.getByText('错误 1 题')).toBeInTheDocument();
});

it.each([false, true])('runs submitted-paper AI analysis without grading and reloads saved feedback after navigation (explanation_written=%s)', async (explanationWritten) => {
  const base = draft();
  const attempt = submittedAttempt(undefined, {
    questions: base.questions,
    results: [resultFor('correct', 'q1'), resultFor('correct', 'q2')],
  });
  let feedback: string | null = null;
  const questionLookups = (questionId: string) =>
    mocks.invoke.mock.calls.filter(
      ([command, args]) => command === 'qbank_get_question' && args.questionId === questionId,
    ).length;

  mocks.invoke.mockImplementation(async (command, args) => {
    if (command === 'qbank_get_practice') return attempt;
    if (command === 'qbank_get_question') {
      const question = attempt.questions.find((item) => item.id === args.questionId);
      return question
        ? {
            ...question,
            explanation:
              question.id === 'q1'
                ? 'LIVE QUESTION EXPLANATION DIFFERENT FROM SNAPSHOT'
                : question.explanation,
            ai_feedback: question.id === 'q1' ? feedback : null,
          }
        : null;
    }
    if (command === 'qbank_get_history') return [];
    if (command === 'qbank_resume_practice_grading') return;
    return undefined;
  });

  render(<BatchPracticeWorkspace practiceId="draft1" submitted onBack={vi.fn()} />);
  await screen.findByText('First question');
  expect(screen.getByText('SECRET EXPLANATION')).toBeInTheDocument();
  expect(screen.queryByText('已保存 AI 反馈')).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: /AI 解析/ }));
  await waitFor(() =>
    expect(mocks.invoke.mock.calls.some(([command]) => command === 'qbank_ai_grade')).toBe(true),
  );
  const aiCall = mocks.invoke.mock.calls.find(([command]) => command === 'qbank_ai_grade')!;
  expect(aiCall[1].request).toMatchObject({
    question_id: 'q1',
    submission_id: null,
    mode: 'analyze',
  });

  const lookupsBeforeCompletion = questionLookups('q1');
  feedback = '已保存 AI 反馈';
  const stream = mocks.listeners.get(
    `qbank_grading_stream_${aiCall[1].request.stream_session_id}`,
  );
  expect(stream).toBeDefined();
  await act(async () => {
    await stream!({
      payload: {
        type: 'complete',
        feedback,
        explanation_written: explanationWritten,
      },
    });
  });

  await screen.findByText('已保存 AI 反馈');
  await waitFor(() => expect(questionLookups('q1')).toBeGreaterThan(lookupsBeforeCompletion));
  if (explanationWritten) {
    expect(screen.queryByText('SECRET EXPLANATION')).toBeNull();
  } else {
    expect(screen.getByText('SECRET EXPLANATION')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /写入解析/ })).toBeInTheDocument();
  }
  expect(
    screen.queryByText('LIVE QUESTION EXPLANATION DIFFERENT FROM SNAPSHOT'),
  ).toBeNull();
  expect(screen.getByRole('button', { name: /问 AI 讲解/ })).toBeInTheDocument();
  expect(
    mocks.invoke.mock.calls.some(([command]) => command === 'qbank_update_question'),
  ).toBe(false);

  const lookupsBeforeNavigation = questionLookups('q1');
  fireEvent.click(screen.getByRole('button', { name: /下一题/ }));
  await screen.findByText('Second question');
  fireEvent.click(screen.getByRole('button', { name: /上一题/ }));
  await screen.findByText('First question');

  await screen.findByText('已保存 AI 反馈');
  await waitFor(() => expect(questionLookups('q1')).toBeGreaterThan(lookupsBeforeNavigation));
  expect(screen.getByText('SECRET EXPLANATION')).toBeInTheDocument();
  expect(
    screen.queryByText('LIVE QUESTION EXPLANATION DIFFERENT FROM SNAPSHOT'),
  ).toBeNull();

  const commands = mocks.invoke.mock.calls.map(([command]) => command);
  expect(commands).not.toContain('qbank_submit_answer');
  expect(commands).not.toContain('qbank_grade_practice_manually');
  expect(commands).not.toContain('qbank_submit_practice');
});

it.each([
  { label: 'read-only', readOnly: true, sourceAvailable: true },
  { label: 'deleted source', readOnly: false, sourceAvailable: false },
])(
  'does not offer AI analysis for a submitted paper with a $label',
  async ({ readOnly, sourceAvailable }) => {
    const attempt = submittedAttempt('correct', {
      results: [{ ...resultFor('correct'), source_available: sourceAvailable }],
    });
    attempt.questions[0]!.source_refs = [{ source_id: 'src_scan', page: 2 }];
    mocks.invoke.mockImplementation(async (command, args) => {
      if (command === 'qbank_get_practice') return attempt;
      if (command === 'qbank_get_question') {
        const question = attempt.questions.find((item) => item.id === args.questionId);
        return question ? { ...question, is_favorite: false } : null;
      }
      if (command === 'qbank_get_history') return [];
      if (command === 'qbank_resume_practice_grading') return;
      return undefined;
    });

    render(
      <BatchPracticeWorkspace
        practiceId="draft1"
        submitted
        readOnly={readOnly}
        onBack={vi.fn()}
      />,
    );
    await screen.findByText('First question');

    expect(screen.getByText('SECRET EXPLANATION')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /查看原题来源|查看整卷图片/ })).toBeNull();
    expect(mocks.invoke.mock.calls.some(([cmd]) => cmd === 'qbank_get_source_page')).toBe(false);
    expect(screen.queryByRole('button', { name: /AI 解析/ })).toBeNull();
    expect(
      mocks.invoke.mock.calls.some(([command]) => command === 'qbank_ai_grade'),
    ).toBe(false);
  },
);

it('uses the current error tag and preserves later bank tags when updating an older attempt', async () => {
  const attempt = submittedAttempt('incorrect');
  attempt.questions[0]!.tags = ['old', '错因:概念不清'];
  let live = { ...attempt.questions[0]!, updated_at: 'v1', tags: ['current', '错因:审题遗漏'] };
  mocks.invoke.mockImplementation(async (command, args) => {
    if (command === 'qbank_get_practice') return attempt;
    if (command === 'qbank_get_question') return live;
    if (command === 'qbank_get_history') return [];
    if (command === 'qbank_update_question') {
      live = { ...live, ...args.request.params };
      return live;
    }
  });
  render(<BatchPracticeWorkspace practiceId="draft1" submitted onBack={vi.fn()} />);
  await screen.findByRole('button', { name: '审题遗漏', pressed: true });
  live = { ...live, tags: [...live.tags, 'another edit'] };
  fireEvent.click(screen.getByRole('button', { name: '公式记错' }));
  await waitFor(() => expect(live.tags).toEqual(['current', 'another edit', '错因:公式记错']));
  expect(attempt.questions[0]!.tags).toEqual(['old', '错因:概念不清']);
});

it('keeps the frozen result but hides unrelated feedback and bank writes after a source edit', async () => {
  const attempt = submittedAttempt('incorrect');
  const live = { ...attempt.questions[0]!, answer: 'A', ai_feedback: 'Feedback about a different answer' };
  mocks.invoke.mockImplementation(async command => {
    if (command === 'qbank_get_practice') return attempt;
    if (command === 'qbank_get_question') return live;
    if (command === 'qbank_get_history') return [];
  });
  render(<BatchPracticeWorkspace practiceId="draft1" submitted onBack={vi.fn()} />);
  await screen.findByText('First question');
  expect(screen.queryByText(live.ai_feedback)).toBeNull();
  expect(screen.queryByRole('button', { name: /AI 解析/ })).toBeNull();
  expect(screen.queryByRole('group', { name: '错因归因' })).toBeNull();
  expect(screen.queryByRole('button', { name: i18n.t('practice:editor.favorite') })).toBeNull();
  expect(screen.getByText('SECRET EXPLANATION')).toBeInTheDocument();
  expect(screen.getByTestId('practice-manual-override-toggle')).toBeEnabled();
});

it('distinguishes a failed source lookup from a deleted question and retries without reloading on grade updates', async () => {
  const attempt = submittedAttempt('incorrect');
  let reads = 0;
  mocks.invoke.mockImplementation(async command => {
    if (command === 'qbank_get_practice') return structuredClone(attempt);
    if (command === 'qbank_get_question') {
      if (++reads === 1) throw new Error('unavailable');
      return attempt.questions[0];
    }
    if (command === 'qbank_get_history') return [];
  });
  render(<BatchPracticeWorkspace practiceId="draft1" submitted onBack={vi.fn()} />);
  const warning = await screen.findByText(i18n.t('exam_sheet:practiceSourceReadFailed'));
  expect(screen.queryByText(i18n.t('practice:batch.sourceUnavailable'))).toBeNull();
  expect(screen.getByText('SECRET EXPLANATION')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /AI 解析/ })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: i18n.t('common:retry') }));
  await screen.findByRole('button', { name: /AI 解析/ });
  expect(warning).not.toBeInTheDocument();
  await act(async () => {
    await mocks.listeners.get('qbank-practice-updated')!({ payload: attempt.id });
  });
  expect(reads).toBe(2);
});

it('hides AI analysis when the source was deleted after submission despite the saved availability flag', async () => {
  const attempt = submittedAttempt('correct');
  mocks.invoke.mockImplementation(async (command) => {
    if (command === 'qbank_get_practice') return attempt;
    if (command === 'qbank_get_question') return null;
    if (command === 'qbank_get_history') return [];
    return undefined;
  });

  render(<BatchPracticeWorkspace practiceId="draft1" submitted onBack={vi.fn()} />);
  await screen.findByText(i18n.t('practice:batch.sourceUnavailable'));
  expect(screen.getByText('SECRET EXPLANATION')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /AI 解析/ })).toBeNull();
  expect(mocks.invoke.mock.calls.some(([command]) => command === 'qbank_ai_grade')).toBe(false);
});

it('keeps skipped answers hidden until explicitly revealed and offers a separate untimed retry', async () => {
  const attempt = submittedAttempt(undefined, {
    mode: 'timed', duration_seconds: 600, answers: { q2: 'B' },
    results: [resultFor('unanswered', 'q1'), resultFor('correct', 'q2')],
  });
  mocks.invoke.mockImplementation(async (command, args) => {
    if (command === 'qbank_get_practice') return args.submitted ? attempt : null;
    if (command === 'qbank_create_practice') return {
      ...draft(), id: args.request.id, questions: [attempt.questions[0]],
    };
  });
  render(<BatchPracticeWorkspace practiceId={attempt.id} submitted onBack={vi.fn()} />);
  await screen.findByText('First question');
  expect(screen.getByText('按全部 2 题计分，未答不得分。')).toBeVisible();
  expect(screen.queryByText('SECRET EXPLANATION')).toBeNull();
  expect(screen.getByText('Option beta').parentElement?.parentElement?.className).not.toContain('border-success');
  expect(screen.getByRole('button', { name: '整卷重练' })).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: '查看本题答案和解析' }));
  expect(await screen.findByText('SECRET EXPLANATION')).toBeVisible();
  expect(screen.getByText('Option beta').parentElement?.parentElement?.className).toContain('border-success');
  fireEvent.click(screen.getByRole('button', { name: /下一题/ }));
  await screen.findByText('Second question');
  expect(screen.getByText('SECRET EXPLANATION')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: /上一题/ }));
  await screen.findByText('First question');
  expect(screen.queryByText('SECRET EXPLANATION')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '单练未答 1 题' }));
  expect(await screen.findByRole('radio', { name: 'Option beta' })).not.toBeChecked();
  expect(mocks.invoke).toHaveBeenCalledWith('qbank_create_practice', { request: expect.objectContaining({
    question_ids: ['q1'], attempt_id: attempt.id, duration_seconds: undefined, mode: 'group',
  }) });
  expect(screen.queryByText('SECRET EXPLANATION')).toBeNull();
});

it.each([412, 1200])('jumps between the reading position and answer controls at width %i', async width => {
  const user = userEvent.setup();
  let measure!: () => void;
  vi.stubGlobal('ResizeObserver', class {
    constructor(private readonly callback: () => void) {}
    observe(element: Element) { if (element.tagName === 'FIELDSET') measure = this.callback; }
    unobserve() {}
    disconnect() {}
  });
  const paper = { ...draft(), id: 'long-question-' + width };
  mocks.invoke.mockImplementation(async (command, args) => {
    if (command === 'qbank_get_practice') return args.submitted ? null : paper;
    if (command === 'qbank_save_practice') return { ...paper, ...args.request, revision: 2 };
  });
  try {
    render(<ContainerSizeProvider width={width}>
      <BatchPracticeWorkspace practiceId={paper.id} onBack={vi.fn()} />
    </ContainerSizeProvider>);
    const prompt = (await screen.findByText('First question')).closest<HTMLElement>('[data-practice-prompt]')!;
    const viewport = prompt.closest<HTMLElement>('[data-overlayscrollbars-viewport], [data-native-scrollbars=true] > div')!;
    const answer = screen.getByRole('group', { name: '我的作答' });
    Object.defineProperty(viewport, 'clientHeight', { value: 600 });
    Object.defineProperty(answer, 'clientHeight', { value: 350 });
    let top = 100;
    answer.getBoundingClientRect = () => new DOMRect(0, top - viewport.scrollTop, width, 350);
    act(() => measure());
    expect(screen.queryByRole('button', { name: '跳到作答区' })).toBeNull();
    top = 1200;
    viewport.scrollTop = 171;
    act(() => measure());
    screen.getByRole('button', { name: '跳到作答区' }).focus();
    await user.keyboard('{Enter}');
    fireEvent.scroll(viewport);
    expect(answer).toHaveFocus();
    expect(answer.getBoundingClientRect().top).toBe(200);
    expect(screen.getByRole('radio', { name: 'Option beta' })).not.toBeChecked();
    expect(screen.queryByText('SECRET EXPLANATION')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '回到原文' }));
    expect(viewport.scrollTop).toBe(171);
    expect(prompt).toHaveFocus();
    fireEvent.click(screen.getByRole('button', { name: /下一题/ }));
    await screen.findByText('Second question');
    expect(viewport.scrollTop).toBe(0);
    expect(screen.queryByRole('button', { name: '回到原文' })).toBeNull();
  } finally { vi.unstubAllGlobals(); }
});

it('resumes the current reading position only in the same draft and question', async () => {
  const paper = { ...draft(), id: 'reading-position' };
  mocks.invoke.mockImplementation(async (command, args) => {
    if (command === 'qbank_get_practice') return args.submitted ? null : paper;
  });
  const mount = () => render(<BatchPracticeWorkspace practiceId={paper.id} onBack={vi.fn()} />);
  const viewport = () => document.querySelector<HTMLElement>('[data-practice-prompt]')!
    .closest<HTMLElement>('[data-overlayscrollbars-viewport], [data-native-scrollbars=true] > div')!;
  const view = mount();
  await screen.findByText('First question');
  viewport().scrollTop = 318;
  view.unmount();
  expect(JSON.parse(sessionStorage.getItem('qbank.practice.scroll.reading-position')!))
    .toEqual({ questionId: 'q1', top: 318 });
  const restored = mount();
  await screen.findByText('First question');
  expect(viewport().scrollTop).toBe(318);
  restored.unmount();
  paper.current_index = 1;
  mount();
  await screen.findByText('Second question');
  expect(viewport().scrollTop).toBe(0);
});

it('treats whitespace-only answers as unanswered, clears them before submit, and styles unanswered results neutrally (BUG-16)', async () => {
  const base = draft();
  let saved: PracticeDraft = {
    ...base,
    questions: [
      { ...base.questions[0], question_type: 'short_answer', options: [] },
      { ...base.questions[1], question_type: 'short_answer', options: [] },
    ],
    answers: { q1: '   ' },
  };
  const refreshEvents: string[] = [];
  const onRefresh = () => refreshEvents.push('learning-today:refresh');
  window.addEventListener('learning-today:refresh', onRefresh);

  let completed: PracticeAttempt | null = null;
  mocks.invoke.mockImplementation(async (command, args) => {
    if (command === 'qbank_get_practice') return args.submitted ? completed : saved;
    if (command === 'qbank_save_practice') {
      saved = { ...saved, ...args.request, revision: saved.revision + 1 };
      return saved;
    }
    if (command === 'qbank_submit_practice') {
      completed = {
        ...saved,
        status: 'completed',
        submitted_at: '2026-10-28T00:00:00Z',
        origin_device_id: 'device1',
        results: [resultFor('unanswered', 'q1'), resultFor('unanswered', 'q2')],
      } satisfies PracticeAttempt;
      return completed;
    }
    if (command === 'qbank_get_question') return null;
    if (command === 'qbank_resume_practice_grading') return;
    return undefined;
  });

  try {
    render(<BatchPracticeWorkspace practiceId="draft1" onBack={vi.fn()} />);
    await screen.findByText('First question');

    // Open answer sheet: whitespace-only answer must count as 0 answered, 2 unanswered, pill not highlighted
    fireEvent.click(screen.getAllByRole('button', { name: '答题卡' })[0]);
    expect(screen.getAllByText('已答 0 / 2 题').length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText('未答 2 题').length).toBeGreaterThanOrEqual(1);
    const jumpQ1 = screen.getAllByRole('button', { name: '跳转到第 1 题' })[0];
    expect(jumpQ1.className).not.toContain('border-primary/40');
    fireEvent.click(screen.getAllByRole('button', { name: '答题卡' })[0]);

    // Typing whitespace-only into q2 keeps answered count at 0
    fireEvent.click(screen.getByRole('button', { name: /下一题/ }));
    await screen.findByText('Second question');
    const textbox = screen.getByRole('textbox', { name: '我的作答' });
    fireEvent.change(textbox, { target: { value: '   \n\t  ' } });
    fireEvent.click(screen.getAllByRole('button', { name: '答题卡' })[0]);
    expect(screen.getAllByText('已答 0 / 2 题').length).toBeGreaterThanOrEqual(1);
    fireEvent.click(screen.getAllByRole('button', { name: '答题卡' })[0]);

    // Open submit confirmation: shows 0 answered, 2 unanswered, and jump-to-unanswered CTA
    fireEvent.click(screen.getByRole('button', { name: '交卷' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('已答 0 / 2 题');
    expect(dialog).toHaveTextContent('未答 2 题');
    expect(dialog).toHaveTextContent('按全部 2 题计分，未答不得分。');
    expect(dialog).toHaveTextContent('答案默认隐藏');
    expect(screen.getByRole('button', { name: '跳到未答题' })).toBeInTheDocument();

    // Confirm submit: blank-only entries stripped before submit and Today refresh event dispatched
    const submitButtons = screen.getAllByRole('button', { name: '交卷' });
    fireEvent.click(submitButtons[submitButtons.length - 1]);
    await screen.findByText('未作答', { selector: 'span' });

    expect(saved.answers).toEqual({});
    expect(mocks.notify).not.toHaveBeenCalledWith('success', '交卷成功');
    expect(refreshEvents).toEqual(['learning-today:refresh']);

    const statusBanner = screen.getByText('未作答', { selector: 'span' }).closest('div');
    expect(statusBanner?.className).toContain('bg-muted/40');
    expect(statusBanner?.className).not.toContain('bg-warning');

    // Post-submit answer sheet legend includes unanswered
    fireEvent.click(screen.getAllByRole('button', { name: '答题卡' })[0]);
    expect(screen.getAllByText('未答').length).toBeGreaterThanOrEqual(1);
  } finally {
    window.removeEventListener('learning-today:refresh', onRefresh);
  }
});

async function changeManualScore(score: number) {
  fireEvent.click(await screen.findByTestId('practice-manual-override-toggle'));
  fireEvent.change(screen.getByTestId('practice-manual-override-score-input'), { target: { value: String(score) } });
  fireEvent.click(screen.getByTestId('practice-manual-override-save'));
}

it.each(['__mistake_redo__', 'exam1'])('refreshes the open history after a manual grade in %s', async scopeId => {
  const paperId = scopeId === 'exam1' ? 'paper1' : undefined;
  let attempt = submittedAttempt('correct', { scope_id: scopeId, paper_id: paperId ?? null });
  const reads: string[] = [];
  mocks.invoke.mockImplementation(async (command, args) => {
    if (command === 'qbank_get_practice') return attempt;
    if (command === 'qbank_list_papers') return [{ id: paperId, title: 'Paper', questions: attempt.questions }];
    if (command === 'qbank_list_practices' && !args.submitted) return [];
    if (command === 'qbank_list_practices') {
      reads.push(args.scopeId);
      return [{ ...attempt, question_count: 1, answered_count: 1,
        correct_count: Number(attempt.results[0].is_correct), updated_at: attempt.submitted_at }];
    }
    if (command === 'qbank_grade_practice_manually') {
      attempt = { ...attempt, results: [resultFor(args.correct ? 'correct' : 'incorrect')] };
      return attempt;
    }
  });
  const history = render(<PracticeRecords scopeId={scopeId} paperId={paperId} onOpen={vi.fn()} />);
  const library = paperId && render(<PaperLibrary examId={scopeId} onStartPaper={vi.fn()} onOpenPractice={vi.fn()} />);
  render(<PracticeRecords scopeId="unrelated" onOpen={vi.fn()} />);
  render(<PracticeRecords scopeId={scopeId} paperId="different" onOpen={vi.fn()} />);
  fireEvent.click(await within(history.container).findByRole('button', { name: /练习记录/ }));
  expect(history.container).toHaveTextContent('正确 1 题');
  if (library) expect(library.container).toHaveTextContent('最近成绩 1 / 1');
  reads.length = 0;
  const workspace = render(<BatchPracticeWorkspace practiceId={attempt.id} submitted onBack={vi.fn()} />);
  await changeManualScore(0);
  await waitFor(() => expect(history.container).toHaveTextContent('正确 0 题'));
  if (library) expect(library.container).toHaveTextContent('最近成绩 0 / 1');
  await changeManualScore(89);
  await waitFor(() => expect(history.container).toHaveTextContent('正确 1 题'));
  workspace.unmount();
  if (library) expect(library.container).toHaveTextContent('最近成绩 1 / 1');
  expect(reads).toEqual(Array(library ? 4 : 2).fill(scopeId));
  expect(mocks.invoke.mock.calls.filter(([cmd]) => cmd === 'qbank_grade_practice_manually')).toHaveLength(2);
  expect(mocks.invoke.mock.calls.some(([cmd]) => cmd === 'qbank_submit_practice')).toBe(false);
});

it('refreshes on a late saved grade after closing the workspace and ignores an older list response', async () => {
  const attempt = submittedAttempt('correct');
  const row = { ...attempt, question_count: 1, answered_count: 1, correct_count: 1, updated_at: attempt.submitted_at };
  let release!: (rows: typeof row[]) => void;
  let save!: (attempt: PracticeAttempt) => void;
  let reads = 0;
  mocks.invoke.mockImplementation(async (command, args) => {
    if (command === 'qbank_get_practice') return attempt;
    if (command === 'qbank_list_practices' && !args.submitted) return [];
    if (command === 'qbank_list_practices') {
      if (++reads === 1) return new Promise(resolve => { release = resolve; });
      return [{ ...row, correct_count: 0 }];
    }
    if (command === 'qbank_grade_practice_manually') return new Promise(resolve => { save = resolve; });
  });
  const history = render(<PracticeRecords scopeId="exam1" onOpen={vi.fn()} />);
  const workspace = render(<BatchPracticeWorkspace practiceId={attempt.id} submitted onBack={vi.fn()} />);
  await changeManualScore(0);
  workspace.unmount();
  expect(reads).toBe(1);
  await act(async () => { save({ ...attempt, results: [resultFor('incorrect')] }); });
  expect(reads).toBe(2);
  fireEvent.click(await within(history.container).findByRole('button', { name: /练习记录/ }));
  expect(history.container).toHaveTextContent('正确 0 题');
  await act(async () => { release([row]); });
  expect(history.container).toHaveTextContent('正确 0 题');
});

it('does not refresh a rejected grade and retries an interrupted history read without another write', async () => {
  const initial = submittedAttempt('correct');
  let reads = 0;
  let writes = 0;
  mocks.invoke.mockImplementation(async (command, args) => {
    if (command === 'qbank_get_practice') return initial;
    if (command === 'qbank_list_practices' && !args.submitted) return [];
    if (command === 'qbank_list_practices') {
      if (++reads === 2) throw new Error('History unavailable');
      return [{ ...initial, question_count: 1, answered_count: 1,
        correct_count: writes ? 0 : 1, updated_at: initial.submitted_at }];
    }
    if (command === 'qbank_grade_practice_manually') {
      if (++writes === 1) throw new Error('Grade not saved');
      return { ...initial, results: [resultFor('incorrect')] };
    }
  });
  const history = render(<PracticeRecords scopeId="exam1" onOpen={vi.fn()} />);
  fireEvent.click(await within(history.container).findByRole('button', { name: /练习记录/ }));
  render(<BatchPracticeWorkspace practiceId={initial.id} submitted onBack={vi.fn()} />);
  await changeManualScore(0);
  await screen.findByText('Grade not saved');
  expect(reads).toBe(1);
  expect(history.container).toHaveTextContent('正确 1 题');
  fireEvent.click(screen.getByTestId('practice-manual-override-save'));
  const list = within(history.container);
  expect(await list.findByRole('alert')).toHaveTextContent('History unavailable');
  fireEvent.click(list.getByRole('button', { name: i18n.t('common:actions.retry') }));
  await waitFor(() => expect(history.container).toHaveTextContent('正确 0 题'));
  expect(list.queryByRole('alert')).toBeNull();
  expect(writes).toBe(2);
  expect(reads).toBe(3);
});

it('keeps invalid manual scores out of the grade history and clears a failed write on retry', async () => {
  const attempt = submittedAttempt('correct');
  let attempts = 0;
  mocks.invoke.mockImplementation(async command => {
    if (command === 'qbank_get_practice') return attempt;
    if (command === 'qbank_grade_practice_manually') {
      if (++attempts === 1) throw new Error('Write interrupted');
      return attempt;
    }
  });
  render(<BatchPracticeWorkspace practiceId="draft1" submitted onBack={vi.fn()} />);
  fireEvent.click(await screen.findByTestId('practice-manual-override-toggle'));
  const input = screen.getByTestId('practice-manual-override-score-input');
  const save = screen.getByTestId('practice-manual-override-save');
  for (const value of ['', '-1', '101', '45.5']) {
    fireEvent.change(input, { target: { value } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(save).toBeDisabled();
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(attempts).toBe(0);
  }
  fireEvent.change(input, { target: { value: '100' } });
  fireEvent.click(save);
  await screen.findByText('Write interrupted');
  expect(input).toHaveValue(100);
  fireEvent.click(save);
  await screen.findByTestId('practice-manual-override-toggle');
  expect(attempts).toBe(2);
  expect(screen.queryByText('Write interrupted')).toBeNull();
});

it('shows expanded AI subjective grading rationale, reconciles partial-credit metrics, and saves inline manual score override (S2-05)', async () => {
  const base = draft();
  let attempt: PracticeAttempt = submittedAttempt('partial', {
    questions: [
      { ...base.questions[0], question_type: 'short_answer', options: [] },
    ],
    answers: { q1: '学生的简要作答' },
    results: [
      {
        question_id: 'q1',
        status: 'partial',
        is_correct: false,
        score: 60,
        feedback: '要点1正确（+40分），缺少关键推导步骤（-40分）。',
        error: null,
        source_available: true,
        submission_id: 'sub-1',
      },
    ],
  });

  mocks.invoke.mockImplementation(async (command, args) => {
    if (command === 'qbank_get_practice') return attempt;
    if (command === 'qbank_get_question') return { ...base.questions[0], is_favorite: false };
    if (command === 'qbank_get_history') return [];
    if (command === 'qbank_resume_practice_grading') return;
    if (command === 'qbank_grade_practice_manually') {
      const nextScore = typeof args.score === 'number' ? args.score : args.correct ? 100 : 0;
      attempt = {
        ...attempt,
        results: [
          {
            ...attempt.results[0]!,
            score: nextScore,
            status: nextScore >= 80 ? 'correct' : nextScore === 0 ? 'incorrect' : 'partial',
            is_correct: nextScore >= 80,
          },
        ],
      };
      return attempt;
    }
    return undefined;
  });

  render(<BatchPracticeWorkspace practiceId="draft1" submitted onBack={vi.fn()} />);
  await screen.findByText('First question');

  // Reconciled metrics: score 60 matches score rate 60%, not contradictory "得分 60分 · 准确率 0%"
  const summary = screen.getByTestId('batch-total-score-summary');
  expect(summary).toHaveTextContent('综合得分 60分 · 得分率 60%');
  expect(screen.getByText('部分正确 1 题')).toBeInTheDocument();

  // Visibly expanded AI subjective grading rationale
  const rationale = screen.getByTestId('practice-ai-grading-rationale');
  expect(rationale).toHaveTextContent('AI 评分依据与批改评语');
  expect(rationale).toHaveTextContent('60 / 100 分');
  expect(rationale).toHaveTextContent('要点1正确（+40分），缺少关键推导步骤（-40分）。');

  // Open inline manual score override and adjust score to 85
  fireEvent.click(screen.getByTestId('practice-manual-override-toggle'));
  const scoreInput = screen.getByTestId('practice-manual-override-score-input') as HTMLInputElement;
  expect(scoreInput.value).toBe('60');
  fireEvent.change(scoreInput, { target: { value: '85' } });
  fireEvent.click(screen.getByTestId('practice-manual-override-save'));

  await waitFor(() => {
    expect(mocks.invoke).toHaveBeenCalledWith('qbank_grade_practice_manually', {
      id: 'draft1',
      questionId: 'q1',
      correct: true,
      score: 85,
    });
  });

  await waitFor(() => {
    expect(screen.getByTestId('batch-total-score-summary')).toHaveTextContent(
      '综合得分 85分 · 得分率 85%（满分率 100%）',
    );
    expect(screen.getByText('正确 1 题')).toBeInTheDocument();
  });
});

it('shows concrete fallback rationale instead of bare numeric score when tags-only or empty feedback arrives for 68/100 (S2-05)', async () => {
  const base = draft();
  const attempt = submittedAttempt('partial', {
    questions: [
      { ...base.questions[0], question_type: 'short_answer', options: [], answer: '关键要点A与要点B' },
    ],
    answers: { q1: '只写了要点A' },
    results: [
      {
        question_id: 'q1',
        status: 'partial',
        is_correct: false,
        score: 68,
        feedback: '<verdict>partial</verdict><score value="68" />',
        error: null,
        source_available: true,
        submission_id: 'sub-tags-only',
      },
    ],
  });

  mocks.invoke.mockImplementation(async (command) => {
    if (command === 'qbank_get_practice') return attempt;
    if (command === 'qbank_get_question') return { ...base.questions[0], is_favorite: false };
    if (command === 'qbank_get_history') return [];
    if (command === 'qbank_resume_practice_grading') return;
    return undefined;
  });

  render(<BatchPracticeWorkspace practiceId="draft1" submitted onBack={vi.fn()} />);
  await screen.findByText('First question');

  const rationale = screen.getByTestId('practice-ai-grading-rationale');
  expect(rationale).toHaveTextContent('68 / 100 分');
  expect(rationale).toHaveTextContent('关键要点A与要点B');
  expect(rationale.textContent).not.toContain('<verdict>');
});

it('shows AI grading status banner during pending_count > 0, announces the final 60 points only after grading, and persists manual 100 -> 0 / 50 regrade across reload with intact rubric table (S2-05)', async () => {
  const base = draft();
  const fiveQuestions = [
    { ...base.questions[0], id: 'q1', content: 'Obj Q1' },
    { ...base.questions[0], id: 'q2', content: 'Obj Q2' },
    { ...base.questions[0], id: 'q3', content: 'Obj Q3' },
    { ...base.questions[0], id: 'q4', content: 'Obj Q4' },
    {
      ...base.questions[0],
      id: 'q5',
      content: 'Subjective Q5',
      question_type: 'short_answer' as const,
      options: [],
      answer: '标准推导步骤',
    },
  ];

  let attempt: PracticeAttempt = submittedAttempt('pending', {
    status: 'grading',
    questions: fiveQuestions,
    answers: { q1: 'A', q2: 'A', q3: 'B', q4: 'B', q5: '学生主观题作答' },
    results: [
      { question_id: 'q1', status: 'correct', is_correct: true, score: 100, feedback: null, error: null, source_available: true, submission_id: 's1' },
      { question_id: 'q2', status: 'correct', is_correct: true, score: 100, feedback: null, error: null, source_available: true, submission_id: 's2' },
      { question_id: 'q3', status: 'incorrect', is_correct: false, score: 0, feedback: null, error: null, source_available: true, submission_id: 's3' },
      { question_id: 'q4', status: 'incorrect', is_correct: false, score: 0, feedback: null, error: null, source_available: true, submission_id: 's4' },
      { question_id: 'q5', status: 'pending', is_correct: null, score: null, feedback: null, error: null, source_available: true, submission_id: 's5' },
    ],
  });

  mocks.invoke.mockImplementation(async (command, args) => {
    if (command === 'qbank_get_practice') return attempt;
    if (command === 'qbank_get_question') return { ...fiveQuestions[0], is_favorite: false };
    if (command === 'qbank_get_history') return [];
    if (command === 'qbank_resume_practice_grading') return;
    if (command === 'qbank_grade_practice_manually') {
      const nextScore = typeof args.score === 'number' ? args.score : args.correct ? 100 : 0;
      const nextStatus: PracticeResult['status'] =
        nextScore === 0 ? 'incorrect' : nextScore >= 80 ? 'correct' : 'partial';
      attempt = {
        ...attempt,
        results: attempt.results.map((r) =>
          r.question_id === args.questionId
            ? {
                ...r,
                score: nextScore,
                status: nextStatus,
                is_correct: nextScore >= 80,
                feedback: `${(r.feedback ?? '').replace(/<manual_override\b[^>]*\/>/gi, '').trim()}\n<manual_override score="${nextScore}" status="${nextStatus}" original_score="100" original_status="correct"/>`,
              }
            : r,
        ),
      };
      return attempt;
    }
    return undefined;
  });

  const { unmount } = render(<BatchPracticeWorkspace practiceId="draft1" submitted onBack={vi.fn()} />);
  await screen.findByText('Obj Q1');

  // 1. Initial pending state: 4 of 5 graded and visible role="status" AI grading banner
  expect(screen.getByTestId('batch-total-score-summary')).toHaveTextContent('已批 4/5');
  expect(screen.getByTestId('batch-total-score-summary')).not.toHaveTextContent(/分|准确率/);
  const gradingBanner = screen.getByTestId('practice-ai-grading-banner');
  expect(gradingBanner).toHaveAttribute('role', 'status');
  expect(gradingBanner).toHaveTextContent('AI 正在批改 1 道主观题...');

  // 2. Subjective grading finishes -> transitions pending_count 1 -> 0, score 40 -> 60
  attempt = {
    ...attempt,
    status: 'completed',
    results: attempt.results.map((r) =>
      r.question_id === 'q5'
        ? {
            ...r,
            status: 'correct',
            is_correct: true,
            score: 100,
            feedback:
              '本题满分作答。\n| 评分项 | 满分 | 得分 | 说明 | | --- | --- | --- | --- | | 核心公式 | 50 | 50 | 推导正确 | | 结论完整 | 50 | 50 | 表述清晰 |\n<verdict>correct</verdict><score value="100"/>',
          }
        : r,
    ),
  };

  const onPracticeUpdated = mocks.listeners.get('qbank-practice-updated');
  expect(onPracticeUpdated).toBeDefined();
  await act(async () => {
    await onPracticeUpdated?.({ payload: 'draft1' });
  });

  await waitFor(() => {
    expect(screen.queryByTestId('practice-ai-grading-banner')).toBeNull();
    expect(screen.getByTestId('batch-total-score-summary')).toHaveTextContent('得分 60分 · 准确率 60%');
  });
  expect(mocks.notify).not.toHaveBeenCalledWith('success', expect.stringContaining('主观题批改完成'));
  const completeBanner = screen.getByTestId('practice-ai-grading-complete-banner');
  expect(completeBanner).toHaveAttribute('role', 'status');
  expect(completeBanner).toHaveTextContent('主观题批改完成，总分 60 分');

  // 3. Navigate to Q5 and inspect rendered rubric markdown table
  fireEvent.click(screen.getAllByRole('button', { name: '答题卡' })[0]!);
  fireEvent.click(screen.getAllByRole('button', { name: /第\s*5\s*题/ })[0]!);
  await screen.findByText('Subjective Q5');

  const rationale = screen.getByTestId('practice-ai-grading-rationale');
  expect(rationale.textContent).toContain('| 评分项 | 满分 | 得分 | 说明 |');
  expect(rationale.textContent).toContain('| 核心公式 | 50 | 50 | 推导正确 |');
  expect(rationale.textContent).toContain('| 结论完整 | 50 | 50 | 表述清晰 |');
  expect(rationale.textContent).not.toContain('<verdict>');
  expect(rationale.textContent).not.toContain('<score');

  // 4. Manual override 100 -> 0 updates header (60 -> 40), verdict bar, and override badge immediately
  fireEvent.click(screen.getByTestId('practice-manual-override-toggle'));
  fireEvent.click(screen.getByRole('button', { name: '0 分' }));
  fireEvent.click(screen.getByTestId('practice-manual-override-save'));

  await waitFor(() => {
    expect(screen.getByTestId('batch-total-score-summary')).toHaveTextContent('得分 40分 · 准确率 40%');
    expect(screen.getByTestId('practice-question-verdict-bar')).toHaveTextContent('回答错误 · 0/100');
    expect(screen.getByTestId('practice-question-verdict-bar')).toHaveTextContent('已人工改判为 0/100');
    expect(screen.getByTestId('practice-manual-override-banner')).toHaveTextContent(
      '已人工改判为 0/100（原 AI 评分：100/100）',
    );
  });

  // 5. Simulate full page reload (unmount + fresh mount reading persisted attempt)
  unmount();
  render(<BatchPracticeWorkspace practiceId="draft1" submitted onBack={vi.fn()} />);
  await screen.findByText('Obj Q1');
  expect(screen.getByTestId('batch-total-score-summary')).toHaveTextContent('得分 40分 · 准确率 40%');

  fireEvent.click(screen.getAllByRole('button', { name: '答题卡' })[0]!);
  fireEvent.click(screen.getAllByRole('button', { name: /第\s*5\s*题/ })[0]!);
  await screen.findByText('Subjective Q5');
  expect(screen.getByTestId('practice-question-verdict-bar')).toHaveTextContent('回答错误 · 0/100');
  expect(screen.getByTestId('practice-manual-override-banner')).toHaveTextContent(
    '已人工改判为 0/100（原 AI 评分：100/100）',
  );
});

it('normalizes mixed-case image roles and gates shared material answer images until attempt submission', async () => {
  const requestedIds: string[] = [];
  const base = draft();
  const questionWithImages: PracticeDraft['questions'][number] = {
    ...base.questions[0]!,
    images: [
      { id: 'img-q', name: 'stem.png', mime: 'image/png', hash: 'hash-stem', role: 'Question' as never },
      { id: 'img-a', name: 'solution.png', mime: 'image/png', hash: 'hash-ans', role: 'Answer' as never },
      { id: 'img-s', name: 'page-scan.png', mime: 'image/png', hash: 'hash-src', role: 'SOURCE' as never },
    ],
    materials: [
      {
        id: 'mat-1',
        version: 1,
        content: '共享背景材料',
        images: [
          { id: 'm-img-q', name: 'mat-stem.png', mime: 'image/png', hash: 'hash-mat-q', role: 'question' },
          { id: 'm-img-a', name: 'mat-ans.png', mime: 'image/png', hash: 'hash-mat-a', role: 'ANSWER' as never },
          { id: 'm-img-s', name: 'mat-src.png', mime: 'image/png', hash: 'hash-mat-s', role: 'Source' as never },
        ],
      },
    ],
  };
  const draftWithImages: PracticeDraft = {
    ...base,
    questions: [questionWithImages],
  };

  let currentPayload: PracticeDraft | PracticeAttempt = draftWithImages;
  mocks.invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
    if (command === 'qbank_get_practice') return currentPayload;
    if (command === 'vfs_get_attachment_content') {
      const attachmentId = String(args?.attachmentId ?? '');
      requestedIds.push(attachmentId);
      return { found: true, content: 'iVBORw0KGgo=' };
    }
    return undefined;
  });

  const { unmount } = render(<BatchPracticeWorkspace practiceId="draft1" onBack={vi.fn()} />);
  await screen.findByText('First question');
  await waitFor(() => {
    expect(requestedIds).toContain('img-q');
    expect(requestedIds).toContain('m-img-q');
  });
  expect(requestedIds).not.toContain('img-a');
  expect(requestedIds).not.toContain('img-s');
  expect(requestedIds).not.toContain('m-img-a');
  expect(requestedIds).not.toContain('m-img-s');
  expect(screen.queryByAltText('solution.png')).toBeNull();
  expect(screen.queryByAltText('page-scan.png')).toBeNull();
  expect(screen.queryByAltText('mat-ans.png')).toBeNull();
  expect(screen.queryByAltText('mat-src.png')).toBeNull();

  const originals = screen.getAllByRole('button', { name: /原始试卷图片/ });
  expect(originals).toHaveLength(2);
  fireEvent.click(originals[1]!);
  expect(await screen.findByAltText('page-scan.png')).toBeInTheDocument();
  expect(requestedIds).not.toContain('img-a');
  expect(requestedIds).not.toContain('m-img-s');
  fireEvent.click(originals[1]!);
  expect(screen.queryByAltText('page-scan.png')).toBeNull();
  fireEvent.click(originals[0]!);
  expect(await screen.findByAltText('mat-src.png')).toBeInTheDocument();
  expect(requestedIds).not.toContain('m-img-a');

  unmount();
  requestedIds.length = 0;
  currentPayload = submittedAttempt('correct', {
    questions: [questionWithImages],
    answers: { q1: 'B' },
    results: [resultFor('correct', 'q1')],
  });

  render(<BatchPracticeWorkspace practiceId="draft1" submitted onBack={vi.fn()} />);
  await screen.findByText('First question');
  await waitFor(() => {
    expect(requestedIds).toContain('img-a');
    expect(requestedIds).toContain('m-img-a');
  });
  expect(screen.getByTestId('practice-answer-images')).toBeInTheDocument();
  expect(screen.getByAltText('solution.png')).toBeInTheDocument();
  expect(requestedIds).not.toContain('img-s');
  expect(requestedIds).not.toContain('m-img-s');
});


it('offers missing answers at the end and confirms before submitting a completed draft', async () => {
  let saved = draft();
  mocks.invoke.mockImplementation(async (command, args) => {
    if (command === 'qbank_get_practice') return saved;
    if (command === 'qbank_save_practice') {
      saved = { ...saved, ...args.request, revision: saved.revision + 1 };
      return saved;
    }
    return null;
  });
  render(<BatchPracticeWorkspace practiceId={saved.id} onBack={vi.fn()} />);
  await screen.findByText('First question');
  fireEvent.click(screen.getByRole('button', { name: '下一题' }));
  await screen.findByText('Second question');
  fireEvent.click(screen.getByRole('radio', { name: /Option beta/ }));
  fireEvent.click(screen.getByRole('button', { name: '补答漏题' }));
  await screen.findByText('First question');
  expect(saved.answers).toEqual({ q2: 'B' });
  fireEvent.click(screen.getByRole('radio', { name: /Option alpha/ }));
  fireEvent.click(screen.getByRole('button', { name: '下一题' }));
  await screen.findByText('Second question');
  expect(screen.getByRole('radio', { name: /Option beta/ })).toBeChecked();
  fireEvent.click(screen.getByRole('button', { name: '检查并交卷' }));
  expect(await screen.findByRole('dialog')).toHaveTextContent('未答 0 题');
  expect(mocks.invoke.mock.calls.some(([command]) => command === 'qbank_submit_practice')).toBe(false);
});

it('lets a student return to a flagged question from submission without grading it', async () => {
  const saved = { ...draft(), marked_ids: ['q2'] };
  mocks.invoke.mockImplementation(async (command, args) => {
    if (command === 'qbank_get_practice') return saved;
    if (command === 'qbank_save_practice') return { ...saved, ...args.request, revision: 2 };
  });
  render(<BatchPracticeWorkspace practiceId="draft1" onBack={vi.fn()} />);
  await screen.findByText('First question');
  fireEvent.click(screen.getByRole('button', { name: '交卷' }));
  fireEvent.click(await screen.findByRole('button', { name: '回看第 2 题，未答' }));
  await screen.findByText('Second question');
  // The question can render before DsDialog finishes its exit animation.
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  expect(mocks.invoke.mock.calls.some(([command]) => command === 'qbank_submit_practice')).toBe(false);
});

it('waits for the previous host to finish saving before reading its draft', async () => {
  const updated = { ...draft(), current_index: 1, answers: { q2: 'B' }, marked_ids: ['q2'] };
  mocks.invoke.mockImplementation(async command => command === 'qbank_get_practice' ? updated : undefined);
  let resolve!: (saved: boolean) => void;
  const pending = new Promise<boolean>(done => { resolve = done; });
  render(<BatchPracticeWorkspace practiceId="draft1" onBack={vi.fn()} resumeReady={pending} />);
  expect(mocks.invoke.mock.calls.some(([command]) => command === 'qbank_get_practice')).toBe(false);
  await act(async () => resolve(true));
  await screen.findByText('Second question');
  expect(screen.getByRole('radio', { name: 'Option beta' })).toBeChecked();
  expect(screen.getByRole('button', { name: '标记待查' })).toHaveAttribute('aria-pressed', 'true');
  fireEvent.click(screen.getByRole('button', { name: '交卷' }));
  expect(await screen.findByRole('button', { name: '回看第 2 题，已答' })).toBeInTheDocument();
});

it('does not silently show an older saved answer when the previous host failed to flush', async () => {
  render(<BatchPracticeWorkspace practiceId="draft1" onBack={vi.fn()} resumeReady={Promise.resolve(false)} />);
  await screen.findByText('保存失败');
  expect(mocks.invoke.mock.calls.some(([command]) => command === 'qbank_get_practice')).toBe(false);
});

it('does not revive the last draft after a normal close or across banks', async () => {
  mocks.invoke.mockImplementation(async command => command === 'qbank_get_practice' ? draft() : undefined);
  try {
    vi.stubGlobal('innerWidth', 1280);
    const open = () => render(<BatchPracticeWorkspace viewportScope="bank-1" practiceId="draft1" onBack={vi.fn()} />);
    const original = open();
    await screen.findByText('First question');
    original.unmount();
    expect(takeSavedPractice('bank-1')).toBeNull();
    const again = open();
    await screen.findByText('First question');
    vi.stubGlobal('innerWidth', 390);
    again.unmount();
    expect(takeSavedPractice('bank-2')).toBeNull();
    expect(takeSavedPractice('bank-1')).toBeNull();
  } finally {
    vi.unstubAllGlobals();
  }
});

it.each([true, false])('uses only the matching stem source on explicit request (saved refs: %s)', async saved => {
  const practice = draft();
  const question = practice.questions[0]!;
  const savedRef = { source_id: 'src_scan', page: 4 };
  const currentRef = { source_id: 'src_current', page: 3 };
  question.source_refs = saved ? [savedRef] : [];
  question.answer_source_refs = [{ source_id: 'src_answer', page: 2 }];
  mocks.invoke.mockImplementation(async (command, args) => {
    if (command === 'qbank_get_practice') return practice;
    if (command === 'qbank_get_question') return { ...question, source_refs: [currentRef] };
    if (command === 'qbank_get_source_page') return {
      source_id: args.sourceId, page: args.page, blob_hash: 'page', available_pages: [3, 4],
    };
    if (command === 'vfs_get_blob_base64') return { base64: 'YQ==', mimeType: 'image/png' };
  });
  render(<BatchPracticeWorkspace practiceId={practice.id} onBack={vi.fn()} />);
  const show = await screen.findByRole('button', { name: '查看原题来源' });
  expect(mocks.invoke.mock.calls.some(([command]) => command === 'qbank_get_source_page')).toBe(false);
  fireEvent.click(show);
  await screen.findByAltText(/原题页面/);
  const ref = saved ? savedRef : currentRef;
  expect(mocks.invoke.mock.calls.filter(([command]) => command === 'qbank_get_source_page'))
    .toEqual([['qbank_get_source_page', { examId: question.exam_id, sourceId: ref.source_id, page: ref.page }]]);
  expect(screen.queryByText('答案来源')).toBeNull();
});

it('does not borrow source images or a whole paper when the practice snapshot no longer matches', async () => {
  const practice = draft();
  mocks.invoke.mockImplementation(async command => {
    if (command === 'qbank_get_practice') return practice;
    if (command === 'qbank_get_question') return {
      ...practice.questions[0], content: 'Changed question', source_refs: [{ source_id: 'src', page: 3 }],
    };
  });
  render(<BatchPracticeWorkspace practiceId={practice.id} onBack={vi.fn()} />);
  await screen.findByText('First question');
  await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith('qbank_get_question', { questionId: 'q1' }));
  expect(screen.queryByRole('button', { name: /查看整卷图片|查看原题来源/ })).toBeNull();
});

it('keeps a saved stem page accessible after a live source lookup failure without unlocking the paper', async () => {
  const practice = draft();
  practice.questions[0]!.source_refs = [{ source_id: 'src_scan', page: 2 }];
  practice.questions[0]!.answer_source_refs = [{ source_id: 'src_scan', page: 1 }];
  mocks.invoke.mockImplementation(async (command, args) => {
    if (command === 'qbank_get_practice') return practice;
    if (command === 'qbank_get_question') throw new Error('offline');
    if (command === 'qbank_get_source_page') return {
      source_id: 'src_scan', page: args.page, available_pages: [1, 2], blob_hash: 'page_' + args.page,
    };
    if (command === 'vfs_get_blob_base64') return { base64: 'YQ==', mimeType: 'image/png' };
  });
  render(<BatchPracticeWorkspace practiceId={practice.id} onBack={vi.fn()} />);
  fireEvent.click(await screen.findByRole('button', { name: '查看原题来源' }));
  await screen.findByAltText(/原题页面/);
  expect(screen.getByRole('button', { name: '上一页' })).toBeDisabled();
  expect(screen.queryByRole('button', { name: '1' })).toBeNull();
  expect(mocks.invoke.mock.calls.filter(([cmd]) => cmd === 'qbank_get_source_page'))
    .toEqual([['qbank_get_source_page', { examId: 'exam1', sourceId: 'src_scan', page: 2 }]]);
  expect(mocks.invoke).not.toHaveBeenCalledWith('qbank_get_source_images', expect.anything());
});
