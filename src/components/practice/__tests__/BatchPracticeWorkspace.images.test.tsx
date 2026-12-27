import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { PracticeAttempt, PracticeDraft } from '@/api/practiceApi';
import i18n from '@/i18n';
import BatchPracticeWorkspace from '../BatchPracticeWorkspace';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@tauri-apps/api/event', () => ({ listen: async () => () => {} }));
vi.mock('@/features/chat/components/renderers', () => ({
  MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div>,
  StreamingMarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div>,
}));

afterEach(() => {
  cleanup();
  invoke.mockReset();
});

it.each(['image/png', 'image/jpeg'])('resets images when the same question starts a new draft (%s)', async mime => {
  await i18n.changeLanguage('zh-CN');
  const stem = { id: 'img_stem', name: 'diagram', hash: 'a'.repeat(64), mime: 'image/png' };
  const question: PracticeDraft['questions'][number] = {
    id: 'q1', exam_id: 'exam', content: 'Diagram question', question_type: 'single_choice',
    options: [{ key: 'A', content: 'First' }, { key: 'B', content: 'Second' }],
    answer: 'A', status: 'review', attempt_count: 1, correct_count: 1,
    tags: [], is_favorite: false, is_bookmarked: false, source_type: 'manual', created_at: '', updated_at: '',
    images: [
      stem,
      { id: 'img_solution', name: 'solution', hash: 'b'.repeat(64), mime: 'image/png', role: 'answer' },
      { id: 'img_scan', name: 'scan', hash: 'c'.repeat(64), mime: 'image/png', role: 'source' },
    ],
    materials: [{
      id: 'm1', version: 1, content: 'Shared text',
      images: [{ id: 'img_page', name: 'page', hash: 'd'.repeat(64), mime: 'image/png', role: 'source' }],
    }],
  };
  const paper = {
    scope_id: 'exam', paper_id: null, title: 'Practice', mode: 'sequential',
    marked_ids: [], elapsed_seconds: 0, duration_seconds: null, created_at: '',
  };
  const attempt: PracticeAttempt = {
    ...paper, id: 'submitted', questions: [question], answers: { q1: 'A' },
    status: 'completed', origin_device_id: 'device', submitted_at: '2026-01-01T00:00:00Z',
    results: [{
      question_id: 'q1', status: 'correct', is_correct: true, score: 100, feedback: null,
      error: null, submission_id: 'answer', source_available: true,
    }],
  };
  // A blank draft can be reused when its image hashes and roles match, even after a MIME correction.
  const draft: PracticeDraft = {
    ...paper, id: 'blank', answers: {}, revision: 1, current_index: 0, deadline: null, updated_at: '',
    questions: [{ ...question, images: [{ ...stem, mime }, ...question.images.slice(1)] }],
  };
  let restarting = false;
  let finish!: () => void;
  const loading = new Promise<void>(resolve => { finish = resolve; });
  const requests: string[] = [];
  invoke.mockImplementation(async (command, args) => {
    if (command === 'qbank_get_practice') return attempt;
    if (command === 'qbank_get_question') return question;
    if (command === 'qbank_create_practice') {
      restarting = true;
      return draft;
    }
    if (command === 'vfs_get_attachment_content') {
      if (restarting) {
        requests.push(args.attachmentId);
        await loading;
      }
      return { found: true, content: 'aW1hZ2U=' };
    }
  });

  render(<BatchPracticeWorkspace practiceId={attempt.id} submitted onBack={vi.fn()} />);
  expect(await screen.findByAltText('diagram')).toHaveAttribute('src', 'data:image/png;base64,aW1hZ2U=');
  expect(screen.getByAltText('solution')).toBeVisible();
  const sources = () => screen.getAllByRole('button', { name: /原始试卷图片/ });
  for (const button of sources()) fireEvent.click(button);
  expect(await screen.findByAltText('scan')).toBeVisible();
  expect(await screen.findByAltText('page')).toBeVisible();

  fireEvent.click(screen.getByRole('button', { name: '重新练习' }));
  await screen.findByRole('radio', { name: 'First' });
  const visible = ['diagram', 'solution', 'scan', 'page'].filter(name => screen.queryByAltText(name));
  const expanded = sources().map(button => button.getAttribute('aria-expanded'));
  await act(async () => { finish(); });

  expect(await screen.findByAltText('diagram')).toHaveAttribute('src', `data:${mime};base64,aW1hZ2U=`);
  expect({ visible, expanded, requests }).toEqual({
    visible: [], expanded: ['false', 'false'], requests: [stem.id],
  });
  fireEvent.click(sources()[1]!);
  expect(await screen.findByAltText('scan')).toBeVisible();
  expect(screen.queryByAltText('solution')).toBeNull();
  expect(screen.queryByAltText('page')).toBeNull();
});
