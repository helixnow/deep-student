import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Question, SubmitResult } from '@/api/questionBankApi';
import { ContainerSizeProvider } from '@/hooks/useBreakpoint';
import { useQuestionBankStore } from '@/stores/questionBankStore';
import { QuestionBankEditor } from './QuestionBankEditor';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke, convertFileSrc: (path: string) => path }));
vi.mock('@tauri-apps/api/event', () => ({ listen: async () => () => undefined }));
vi.mock('@/features/chat/components/renderers', () => ({
  MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div>,
  StreamingMarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div>,
}));

const owner = { examId: 'exam', viewInstanceId: 'submission' };
const questions: Question[] = ['first', 'second'].map(id => ({
  id, content: id, questionLabel: id, questionType: 'single_choice', status: 'new',
  options: [{ key: 'A', content: 'Alpha' }, { key: 'B', content: 'Beta' }],
  answer: 'A',
  images: [{ id, name: id + '.png', role: 'answer', hash: '', mime: 'image/png' }],
}));
const result: SubmitResult = { isCorrect: true, correctAnswer: 'A' };

beforeEach(() => {
  useQuestionBankStore.getState().ensurePracticeSession(owner, questions.map(q => q.id));
  invoke.mockImplementation(async cmd => cmd === 'vfs_get_attachment_content'
    ? { found: true, content: 'eA==' } : []);
});
afterEach(() => {
  cleanup();
  useQuestionBankStore.getState().releasePracticeSession(owner);
  invoke.mockReset();
});

function editor(index: number, width: number, submit: () => Promise<SubmitResult>, navigate = vi.fn()) {
  return (
    <ContainerSizeProvider width={width}>
      <QuestionBankEditor sessionId={owner.examId} practiceSessionOwner={owner} questions={questions}
        currentIndex={index} showTimer={false} onSubmitAnswer={submit} onNavigate={navigate} />
    </ContainerSizeProvider>
  );
}

function answer() {
  fireEvent.click(screen.getByText('Alpha'));
  fireEvent.click(screen.getByRole('button', { name: /提交答案/ }));
}

it.each([390, 1280])('only requests the next answer image after its own submission at width %i', async width => {
  const submit = vi.fn(async () => result);
  const navigate = vi.fn();
  const view = render(editor(0, width, submit, navigate));
  answer();
  await screen.findByAltText('first.png');
  fireEvent.click(screen.getByRole('button', { name: /下一题/ }));
  expect(navigate).toHaveBeenCalledWith(1);
  view.rerender(editor(1, width, submit, navigate));
  expect(screen.queryByAltText('second.png')).toBeNull();
  expect(invoke).not.toHaveBeenCalledWith('vfs_get_attachment_content', { attachmentId: 'second' });
  answer();
  expect(await screen.findByAltText('second.png')).toBeVisible();
});

it('does not apply a late submission to a replacement question', async () => {
  let resolve!: (value: SubmitResult) => void;
  const pending = new Promise<SubmitResult>(done => { resolve = done; });
  const submit = vi.fn(() => pending);
  const view = render(editor(0, 1280, submit));
  answer();
  expect(submit).toHaveBeenCalledOnce();
  view.rerender(editor(1, 1280, submit));
  await act(async () => { resolve(result); await pending; });
  expect(screen.queryByAltText('second.png')).toBeNull();
  expect(screen.getByRole('button', { name: /提交答案/ })).toBeDisabled();
  expect(invoke).not.toHaveBeenCalledWith('vfs_get_attachment_content', { attachmentId: 'second' });
});
