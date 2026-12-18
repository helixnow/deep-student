import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ invokeMock: vi.fn() }));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => state.invokeMock(...args),
}));
vi.mock('@/hooks/useBreakpoint', () => ({
  useIsMobile: () => false,
}));
vi.mock('@/hooks/useKeyboardHeight', () => ({
  useKeyboardHeight: () => 0,
  getLayoutViewportObscuredHeight: () => 0,
}));

import { QuestionInlineEditor, getQuestionSourceRefs } from '../QuestionInlineEditor';
import type { Question } from '@/api/questionBankApi';

const question = {
  id: 'q1',
  cardId: 'q1',
  questionLabel: '1',
  content: '题干内容',
  questionType: 'single_choice',
  options: [
    { key: 'A', content: '选项 A' },
    { key: 'B', content: '选项 B' },
  ],
  answer: 'A',
  explanation: '',
  difficulty: 'medium',
  tags: [],
  status: 'new',
  userAnswer: '',
  isCorrect: null,
  userNote: '',
  attemptCount: 0,
  correctCount: 0,
  lastAttemptAt: null,
  isFavorite: false,
  images: [],
  examId: 'exam_1',
  sourceRefs: [{ source_id: 'qsrc_1', page: 2, bbox: [0.1, 0.2, 0.5, 0.6] }],
  answerSourceRefs: [{ source_id: 'qsrc_1', page: 3 }],
} as unknown as Question;

beforeEach(() => {
  state.invokeMock.mockReset();
  vi.spyOn(HTMLElement.prototype, 'offsetParent', 'get').mockImplementation(function () {
    return this.parentElement;
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('QuestionInlineEditor source trigger', () => {
  it('exposes question and answer refs from the structural Question payload', () => {
    expect(getQuestionSourceRefs(question)).toEqual({
      sourceRefs: [{ source_id: 'qsrc_1', page: 2, bbox: [0.1, 0.2, 0.5, 0.6] }],
      answerSourceRefs: [{ source_id: 'qsrc_1', page: 3 }],
    });
  });

  it('falls back to provenance carried in the serialized sourceRef field', () => {
    const legacyMapped = {
      ...question,
      sourceRefs: undefined,
      answerSourceRefs: undefined,
      sourceRef: JSON.stringify({
        source_refs: [{ source_id: 'att_chat_image', page: 1, bbox: [0, 0, 1, 1] }],
        answer_source_refs: [{ source_id: 'att_chat_image', page: 1 }],
      }),
    } as unknown as Question;

    expect(getQuestionSourceRefs(legacyMapped)).toEqual({
      sourceRefs: [{ source_id: 'att_chat_image', page: 1, bbox: [0, 0, 1, 1] }],
      answerSourceRefs: [{ source_id: 'att_chat_image', page: 1 }],
    });
  });

  it('saves a manually uploaded JPEG as a visible question image with the file hash', async () => {
    const onSave = vi.fn();
    state.invokeMock.mockImplementation(async (command: string) => {
      if (command === 'vfs_upload_attachment') {
        return { sourceId: 'att_photo', resourceHash: 'res-hash', attachment: { blobHash: 'photo-hash' } };
      }
    });
    const { container } = render(
      <QuestionInlineEditor question={question} mode="edit" examId="exam_1" onSave={onSave} onCancel={vi.fn()} />,
    );
    const photo = new File([Uint8Array.of(255, 216, 255, 217)], '原题.jpg', { type: 'image/jpeg' });
    fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [photo] } });
    expect(await screen.findByAltText('原题.jpg')).toBeInTheDocument();
    expect(screen.getByText('题干图')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith(expect.objectContaining({
      images: [{ id: 'att_photo', name: '原题.jpg', mime: 'image/jpeg', role: 'question', hash: 'photo-hash' }],
    })));
  });

  it('ignores a pending upload after switching to another question', async () => {
    let finish!: (value: unknown) => void;
    const upload = new Promise(resolve => { finish = resolve; });
    state.invokeMock.mockImplementation((command: string) => command === 'vfs_upload_attachment' ? upload : undefined);
    const props = { mode: 'edit' as const, examId: 'exam_1', onSave: vi.fn(), onCancel: vi.fn() };
    const { container, rerender } = render(<QuestionInlineEditor {...props} question={question} />);
    const photo = new File([Uint8Array.of(255, 216, 255, 217)], '前题.jpg', { type: 'image/jpeg' });
    fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [photo] } });
    await waitFor(() => expect(state.invokeMock).toHaveBeenCalledWith('vfs_upload_attachment', expect.anything()));
    expect(screen.getByRole('button', { name: '保存' })).toBeDisabled();
    const next = { ...question, id: 'q2', cardId: 'q2', content: '下一题' };
    rerender(<QuestionInlineEditor {...props} question={next} />);
    await act(async () => {
      finish({ sourceId: 'att_old', resourceHash: 'old' });
      await upload;
    });
    expect(screen.queryByAltText('前题.jpg')).toBeNull();
    expect(screen.getByRole('button', { name: '保存' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(props.onSave).toHaveBeenCalledWith(expect.objectContaining({
      images: [], content: '下一题',
    })));
  });

  it('opens the source viewer from the editor toolbar with the real page request', async () => {
    state.invokeMock.mockImplementation(async (command: string) => {
      if (command === 'qbank_get_source_page') {
        return {
          source_id: 'qsrc_1',
          page: 2,
          blob_hash: 'blob_2',
          width: 1000,
          height: 1400,
          text: 'text layer',
          source_name: 'exam.pdf',
          source_format: 'pdf',
          original_path: '/library/exam.pdf',
          page_count: 3,
          available_pages: [1, 2, 3],
        };
      }
      if (command === 'vfs_get_blob_base64') {
        return { base64: 'AAAA', mimeType: 'image/png', size: 3 };
      }
      throw new Error(`unexpected command: ${command}`);
    });

    render(
      <QuestionInlineEditor
        question={question}
        mode="edit"
        examId="exam_1"
        onCancel={() => {}}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /查看原题来源/ }));

    expect(await screen.findByTestId('question-source-viewer')).toBeInTheDocument();
    expect(await screen.findByRole('img', { name: /第 2 页/ })).toBeInTheDocument();
    await waitFor(() =>
      expect(state.invokeMock).toHaveBeenCalledWith('qbank_get_source_page', {
        examId: 'exam_1',
        sourceId: 'qsrc_1',
        page: 2,
      }),
    );
  });

  it('allows marking a newly created question as a mistake and creating its FSRS review plan', async () => {
    state.invokeMock.mockImplementation(async (command: string) => {
      if (command === 'qbank_create_question') {
        return { id: 'q_new_1', content: '新错题', question_type: 'single_choice', tags: [], status: 'new' };
      }
      return undefined;
    });
    const onCreate = vi.fn(async () => undefined);
    render(
      <QuestionInlineEditor
        mode="create"
        examId="exam_1"
        question={null}
        onCreate={onCreate}
        onCancel={vi.fn()}
      />,
    );

    fireEvent.change(screen.getByPlaceholderText(/题干|题目内容|content/i), {
      target: { value: '新错题' },
    });
    const checkbox = screen.getByTestId('inline-editor-mark-mistake').querySelector('input[type="checkbox"]')!;
    fireEvent.click(checkbox);
    fireEvent.click(screen.getByRole('button', { name: /创建题目|保存/i }));

    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
    expect(state.invokeMock).toHaveBeenCalledWith('qbank_update_question', {
      request: {
        question_id: 'q_new_1',
        params: { status: 'review' },
        record_history: false,
      },
    });
    expect(state.invokeMock).toHaveBeenCalledWith('review_plan_create', {
      questionId: 'q_new_1',
      examId: 'exam_1',
    });
    expect(onCreate.mock.calls[0][0].status).toBe('review');
  });

  it('does not show empty-content validation error merely on focus, Tab, or pointerDown + blur without typing', () => {
    render(
      <QuestionInlineEditor
        mode="create"
        examId="exam_1"
        question={null}
        onCreate={vi.fn()}
        onCancel={vi.fn()}
      />,
    );

    const textarea = screen.getByPlaceholderText(/题干|题目内容|content/i);
    fireEvent.focus(textarea);
    fireEvent.pointerDown(textarea);
    fireEvent.keyDown(textarea, { key: 'Tab' });
    fireEvent.blur(textarea);

    expect(document.getElementById('inline-edit-content-error')).toBeNull();
    expect(textarea).toHaveAttribute('aria-invalid', 'false');

    // Typing and clearing content, then blurring, DOES trigger the required validation message
    fireEvent.change(textarea, { target: { value: '临时内容' } });
    fireEvent.change(textarea, { target: { value: '' } });
    fireEvent.blur(textarea);

    expect(document.getElementById('inline-edit-content-error')).not.toBeNull();
    expect(textarea).toHaveAttribute('aria-invalid', 'true');
  });

  it('shows empty-content validation error when clicking Submit with untouched empty content', () => {
    render(
      <QuestionInlineEditor
        mode="create"
        examId="exam_1"
        question={null}
        onCreate={vi.fn()}
        onCancel={vi.fn()}
      />,
    );

    const textarea = screen.getByPlaceholderText(/题干|题目内容|content/i);
    expect(document.getElementById('inline-edit-content-error')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /创建题目|保存/i }));

    expect(document.getElementById('inline-edit-content-error')).not.toBeNull();
    expect(textarea).toHaveAttribute('aria-invalid', 'true');
  });
});
