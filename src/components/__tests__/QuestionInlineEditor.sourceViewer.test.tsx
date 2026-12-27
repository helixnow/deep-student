import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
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
  it('removes the last tag by keyboard and persists the empty array at the displayed revision', async () => {
    const user = userEvent.setup();
    const onSave = vi.fn();
    const tagged = { ...question, tags: ['错因:计算失误'], updatedAt: 'v1' };
    state.invokeMock.mockResolvedValue({ updated_at: 'v2', tags: [] });
    render(<QuestionInlineEditor question={tagged} mode="edit" examId="exam_1" onSave={onSave} onCancel={vi.fn()} />);
    screen.getByRole('button', { name: /错因:计算失误/ }).focus();
    await user.keyboard('{Enter}');
    await user.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ tags: [], updatedAt: 'v2' })));
    expect(state.invokeMock).toHaveBeenCalledWith('qbank_update_question', { request: {
      question_id: 'q1', params: expect.objectContaining({ tags: [], expected_updated_at: 'v1' }), record_history: true,
    } });
  });

  it('preserves a dirty draft and its original revision on a same-id refresh and a rejected save', async () => {
    const props = { mode: 'edit' as const, examId: 'exam_1', onSave: vi.fn(), onCancel: vi.fn() };
    const first = { ...question, updatedAt: 'v1' };
    const { rerender } = render(<QuestionInlineEditor {...props} question={first} />);
    const content = screen.getByDisplayValue('题干内容');
    fireEvent.change(content, { target: { value: 'My draft' } });
    const next = { ...first, tags: ['错因:计算失误'], updatedAt: 'v2' };
    rerender(<QuestionInlineEditor {...props} question={next} />);
    expect(content).toHaveValue('My draft');
    state.invokeMock.mockRejectedValueOnce({ message: 'QBANK_CONFLICT: private-versions' });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());
    expect(screen.getByRole('alert')).not.toHaveTextContent(/private-versions|object Object/);
    expect(state.invokeMock).toHaveBeenCalledWith('qbank_update_question', { request: {
      question_id: 'q1', params: expect.objectContaining({ expected_updated_at: 'v1', content: 'My draft' }),
      record_history: true,
    } });
    expect(content).toHaveValue('My draft');
    expect(props.onSave).not.toHaveBeenCalled();
    expect(props.onCancel).not.toHaveBeenCalled();
  });

  it('keeps material drafts separate, blocks premature closing, and advances just the saved baseline', async () => {
    const props = { onSave: vi.fn(), onDirtyChange: vi.fn(), onCancel: vi.fn() };
    const first = { id: 'mat1', version: 1, images: [], content: 'first passage' };
    const other = { ...first, id: 'mat2', content: 'other passage' };
    const original = { ...question, updatedAt: 'q-v1', materials: [first, other] };
    const { rerender } = render(<QuestionInlineEditor {...props} question={original} />);
    fireEvent.click(screen.getAllByRole('button', { name: '编辑材料' })[0]);
    fireEvent.change(screen.getByLabelText('编辑共享材料'), { target: { value: 'edited passage' } });
    expect(props.onDirtyChange).toHaveBeenLastCalledWith(true);
    fireEvent.change(screen.getByDisplayValue('题干内容'), { target: { value: 'edited question' } });
    const [saveMaterial, saveQuestion] = screen.getAllByRole('button', { name: '保存' });
    expect(saveQuestion).toBeDisabled();
    let accept!: (value: unknown) => void;
    state.invokeMock.mockReturnValueOnce(new Promise(done => { accept = done; }));
    fireEvent.click(saveMaterial);
    fireEvent.click(saveQuestion);
    expect(state.invokeMock).toHaveBeenCalledTimes(1);
    expect(props.onCancel).not.toHaveBeenCalled();
    const saved = { ...first, content: 'edited passage', version: 2 };
    await act(async () => accept({ id: 'q1', updated_at: 'q-v1', materials: [saved, other] }));
    expect(screen.getByDisplayValue('edited question')).toBeInTheDocument();
    rerender(<QuestionInlineEditor {...props} question={{
      ...original, materials: [first, { ...other, version: 3, content: 'changed elsewhere' }],
    }} />);
    expect(screen.getByText('edited passage')).toBeInTheDocument();
    state.invokeMock.mockRejectedValueOnce({ message: 'QBANK_CONFLICT: shared materials changed' });
    fireEvent.click(saveQuestion);
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(state.invokeMock).toHaveBeenLastCalledWith('qbank_update_question', { request: {
      question_id: 'q1', record_history: true,
      params: expect.objectContaining({ content: 'edited question', expected_updated_at: 'q-v1',
        expected_materials: [{ id: 'mat1', version: 2 }, { id: 'mat2', version: 1 }] }),
    } });
    expect(props.onSave).not.toHaveBeenCalled();
    expect(props.onCancel).not.toHaveBeenCalled();
  });

  it('does not close the next editor on delayed completion of a question save', async () => {
    let accept!: (value: unknown) => void;
    state.invokeMock.mockReturnValueOnce(new Promise(done => { accept = done; }));
    const props = { onSave: vi.fn(), onCancel: vi.fn() };
    const original = { ...question, updatedAt: 'rev', materials: [{ id: 'mat', version: 2, content: 'old', images: [] }] };
    const { rerender } = render(<QuestionInlineEditor {...props} question={original} />);
    fireEvent.change(screen.getByDisplayValue('题干内容'), { target: { value: 'edited' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(screen.getByRole('button', { name: '编辑材料' })).toBeDisabled();
    rerender(<QuestionInlineEditor {...props} question={{ ...original, id: 'q2', content: 'next' }} />);
    fireEvent.change(screen.getByDisplayValue('next'), { target: { value: 'second draft' } });
    await act(async () => accept({ id: 'q1', updated_at: 'rev2', materials: original.materials }));
    expect(screen.getByDisplayValue('second draft')).toBeInTheDocument();
    expect(props.onSave).not.toHaveBeenCalled();
    expect(props.onCancel).not.toHaveBeenCalled();
  });

  it('keeps an edited material on a same-question detach and rejects the stale submit', async () => {
    const props = { onSave: vi.fn(), onCancel: vi.fn() };
    const original = { ...question, updatedAt: 'rev', materials: [{ id: 'm', version: 2, content: 'old', images: [] }] };
    const { rerender } = render(<QuestionInlineEditor {...props} question={original} />);
    fireEvent.click(screen.getByRole('button', { name: '编辑材料' }));
    fireEvent.change(screen.getByLabelText('编辑共享材料'), { target: { value: 'local' } });
    rerender(<QuestionInlineEditor {...props} question={{ ...original, updatedAt: 'new', materials: [] }} />);
    state.invokeMock.mockRejectedValueOnce({ message: 'CONFLICT: detached' });
    fireEvent.click(screen.getAllByRole('button', { name: '保存' })[0]);
    expect(await screen.findByRole('alert')).toHaveTextContent(/重新载入/);
    expect(screen.getByLabelText('编辑共享材料')).toHaveValue('local');
    expect(props.onSave).not.toHaveBeenCalled();
    expect(props.onCancel).not.toHaveBeenCalled();
  });

  it('retries only the list refresh if a linked question was committed before the callback failed', async () => {
    const props = { onSave: vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(undefined), onCancel: vi.fn() };
    const original = { ...question, updatedAt: 'rev', materials: [{ id: 'm', version: 2, content: 'old', images: [] }] };
    state.invokeMock.mockResolvedValueOnce({ id: 'q1', updated_at: 'rev2', materials: original.materials });
    render(<QuestionInlineEditor {...props} question={original} />);
    fireEvent.change(screen.getByDisplayValue('题干内容'), { target: { value: 'edited' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/刷新失败/);
    expect(props.onCancel).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await waitFor(() => expect(props.onCancel).toHaveBeenCalledTimes(1));
    expect(state.invokeMock).toHaveBeenCalledTimes(1);
    expect(props.onSave).toHaveBeenCalledTimes(2);
  });

  it('does not report a question saved against a different set of passages', async () => {
    const props = { onSave: vi.fn(), onCancel: vi.fn() };
    const original = { ...question, updatedAt: 'rev', materials: [{ id: 'm', version: 2, content: 'old', images: [] }] };
    state.invokeMock.mockResolvedValueOnce({ id: question.id, updated_at: 'rev2', materials: [] });
    render(<QuestionInlineEditor {...props} question={original} />);
    fireEvent.change(screen.getByDisplayValue('题干内容'), { target: { value: 'draft' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '保存' })).toBeEnabled());
    expect(props.onCancel).not.toHaveBeenCalled();
    expect(props.onSave).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(screen.getByDisplayValue('draft')).toBeInTheDocument();
  });

  it('verifies the historical source before borrowing the current row version for a material question', async () => {
    const props = { onSave: vi.fn(), onCancel: vi.fn() };
    const material = { id: 'm', content: 'passage', images: [] };
    const original = { ...question, materials: [material] } as Question;
    const row = { id: question.id, exam_id: 'exam_1', updated_at: 'rev', question_type: question.questionType,
      content: question.content, answer: question.answer, options: question.options, difficulty: question.difficulty,
      materials: [{ ...material, version: 7 }] };
    state.invokeMock.mockResolvedValueOnce({ ...row, content: 'replacement' });
    render(<QuestionInlineEditor {...props} question={original} />);
    fireEvent.change(screen.getByDisplayValue('题干内容'), { target: { value: 'edited' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await screen.findByRole('alert');
    expect(state.invokeMock.mock.calls.map(([cmd]) => cmd)).toEqual(['qbank_get_question']);
    state.invokeMock.mockResolvedValueOnce(row).mockResolvedValueOnce({ ...row, updated_at: 'rev2', content: 'edited' });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(props.onSave).toHaveBeenCalledOnce());
    expect(state.invokeMock).toHaveBeenLastCalledWith('qbank_update_question', { request: {
      question_id: question.id, record_history: true,
      params: expect.objectContaining({ expected_updated_at: 'rev', expected_materials: [material] }),
    } });
  });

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
    const onCreate = vi.fn(async (_created: Question) => undefined);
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

it('removes only the selected crop when two versions have a shared local id', async () => {
  const first = { id: 'img_crop', name: 'a.png', hash: 'a'.repeat(64), mime: 'image/png' };
  const second = { ...first, name: 'b.png', hash: 'b'.repeat(64) };
  const onSave = vi.fn();
  state.invokeMock.mockImplementation(async (command, args) => command === 'vfs_get_attachment_content'
    ? { found: true, content: args.expectedImageHash === first.hash ? 'YQ==' : 'Yg==' }
    : undefined);
  render(<QuestionInlineEditor question={{ ...question, images: [first, second] }} mode="edit"
    examId="exam_1" onSave={onSave} onCancel={vi.fn()} />);
  expect(await screen.findByAltText(first.name)).toHaveAttribute('src', 'data:image/png;base64,YQ==');
  fireEvent.click(screen.getByRole('button', { name: '移除 a.png' }));
  expect(screen.getByAltText(second.name)).toHaveAttribute('src', 'data:image/png;base64,Yg==');
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  await waitFor(() => expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ images: [second] })));
});

it('restores a missing fingerprint on re-upload without duplicating the image or changing its role', async () => {
  const source = { id: 'att_photo', name: 'scan.png', mime: 'image/png', hash: '', role: 'source' as const };
  const hash = 'c'.repeat(64);
  const onSave = vi.fn();
  state.invokeMock.mockImplementation(async command => {
    if (command === 'vfs_upload_attachment') return { sourceId: source.id, resourceHash: hash };
    if (command === 'vfs_get_attachment_content') return { found: false };
  });
  const { container } = render(<QuestionInlineEditor question={{ ...question, images: [source] }}
    mode="edit" examId="exam_1" onSave={onSave} onCancel={vi.fn()} />);
  const photo = new File(['scan'], source.name, { type: 'image/png' });
  fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [photo] } });
  await screen.findByAltText(source.name);
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  await waitFor(() => expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ images: [{ ...source, hash }] })));
});
