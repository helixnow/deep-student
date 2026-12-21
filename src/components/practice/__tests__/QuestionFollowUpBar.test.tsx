import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { dispatch, invoke } = vi.hoisted(() => ({ dispatch: vi.fn(), invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tauri-apps/api/core')>()),
  invoke,
}));
const card = vi.hoisted(() => ({ save: vi.fn(), queue: vi.fn(), notify: vi.fn() }));
vi.mock('@/services/ankiApiAdapter', () => ({ ankiApiAdapter: { saveAnkiCards: card.save } }));
vi.mock('@/components/anki/utils/queueSavedFlashcard', () => ({ queueSavedFlashcard: card.queue }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: card.notify }));
vi.mock('@/events', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/events')>()),
  dispatchAppEvent: dispatch,
}));
import { QuestionFollowUpBar, questionSourceResourceId } from '../QuestionFollowUpBar';
import { AnkiTemplateCardFace } from '@/components/anki/AnkiTemplateCardFace';

afterEach(() => {
  cleanup();
  invoke.mockReset();
  vi.clearAllMocks();
});

const prefilled = (index = 0) => {
  const [eventName, detail] = dispatch.mock.calls[index];
  expect(eventName).toBe('PREFILL_CHAT_INPUT');
  // 每道题的追问是独立话题，新开对话，不自动发送
  expect(detail).toMatchObject({ autoSend: false, newSession: true });
  return detail.content as string;
};

const question = {
  id: 'q1', questionLabel: '1', content: '1+1=?', questionType: 'single_choice',
  options: [{ key: 'A', content: '1' }, { key: 'B', content: '2' }], answer: 'B', explanation: '加法',
  sourceRef: JSON.stringify({ resourceIds: ['file_math'] }),
} as never;

describe('QuestionFollowUpBar', () => {
  it('keeps shared material and the structured answer on separate card faces, including images', async () => {
    const image = (id: string, role: string) => ({ id, role, name: id + '.png', mime: 'image/png', hash: 'b'.repeat(64) });
    const grouped = {
      id: 'q3', content: 'Sort a < b', questionType: 'ordering', questionLabel: '3',
      materials: [{ id: 'm1', content: 'Read the chart', images: [image('file_chart', 'material')] }],
      images: [image('img_step', 'question'), image('file_key', ' Answer '), image('file_scan', 'source')],
      structured_data: { items: [{ key: 'A', content: 'April' }, { key: 'M', content: 'March' }], correct_order: ['M', 'A'] },
    } as never;
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const keyPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4/z/PAAAFggJ/1qQ2ygAAAABJRU5ErkJggg==';
    invoke.mockImplementation(async (name, args) => {
      if (name === 'vfs_get_attachment_content') return { found: true, content: args.attachmentId === 'file_key' ? keyPng : png };
      if (name === 'vfs_upload_attachment') return { sourceId: 'file_step' };
      if (name === 'vfs_get_file') return { mimeType: 'image/png' };
      if (name === 'vfs_get_file_content') return { found: true, content: args.fileId === 'file_key' ? keyPng : png };
      throw new Error(name);
    });
    card.save.mockResolvedValueOnce({ savedIds: ['saved-sort'] });
    card.queue.mockResolvedValueOnce(true);
    render(<QuestionFollowUpBar question={grouped} examId="exam_1" />);
    fireEvent.click(screen.getByRole('button', { name: '转闪卡' }));
    await waitFor(() => expect(card.queue).toHaveBeenCalledWith('saved-sort'));
    const saved = card.save.mock.calls[0][0].cards[0];
    expect(saved.front).toContain('Read the chart');
    expect(saved.front).toContain('A. April');
    expect(saved.front).toContain('M. March');
    expect(saved.front).not.toContain('file_key');
    expect(saved.back).toContain('M → A');
    expect(saved.images).toEqual(['vfs://file_chart', 'vfs://file_step', 'vfs://file_key']);
    expect(invoke).not.toHaveBeenCalledWith('vfs_get_attachment_content', expect.objectContaining({ attachmentId: 'file_scan' }));
    const view = render(<AnkiTemplateCardFace card={saved} side="front" />);
    const html = () => view.container.querySelector('iframe')?.getAttribute('srcdoc');
    await waitFor(() => expect(html()).toContain(png));
    expect(html()).not.toContain(keyPng);
    expect(view.container.querySelector('img')).toBeNull();
    view.rerender(<AnkiTemplateCardFace card={saved} side="back" />);
    await waitFor(() => expect(html()).toContain(keyPng));
    expect(html()).not.toContain(png);
  });

  it('does not save an incomplete card when an image cannot be read', async () => {
    const missing = { ...(question as object), images: [{ id: 'file_gone', role: 'question', mime: 'image/png' }] } as never;
    invoke.mockResolvedValueOnce({ found: false });
    render(<QuestionFollowUpBar question={missing} examId="exam_1" />);
    const button = screen.getByRole('button', { name: '转闪卡' });
    fireEvent.click(button);
    await waitFor(() => expect(button).toBeEnabled());
    expect(card.save).not.toHaveBeenCalled();
    expect(card.queue).not.toHaveBeenCalled();
    expect(card.notify).toHaveBeenCalledWith('error', expect.stringContaining('图片'));
  });

  it.each(['概念不清', '错因:概念不清'])('preserves the tag format and unrelated tags when replacing %s', async (reason) => {
    const tagged = { ...(question as object), tags: ['复习', reason] } as never;
    invoke.mockResolvedValueOnce({
      ...(tagged as object), question_type: 'single_choice', exam_id: 'exam_1', updated_at: 'v1',
    }).mockResolvedValueOnce({
      ...(tagged as object), question_type: 'single_choice', exam_id: 'exam_1', updated_at: 'v2',
      tags: ['复习', '错因:计算失误'],
    });
    render(<QuestionFollowUpBar question={tagged} examId="exam_1" isCorrect={false} />);
    expect(screen.getByRole('button', { name: '概念不清' })).toHaveAttribute('aria-pressed', 'true');
    const next = screen.getByRole('button', { name: '计算失误' });
    fireEvent.click(next);
    await waitFor(() => expect(next).toHaveAttribute('aria-disabled', 'false'));
    expect(invoke).toHaveBeenCalledWith('qbank_update_question', {
      request: { question_id: 'q1', params: { tags: ['复习', '错因:计算失误'], expected_updated_at: 'v1' }, record_history: false },
    });
    expect(next).toHaveAttribute('aria-pressed', 'true');
  });

  it('does not clear a different cause selected in another window, and lets the reader retry', async () => {
    const previous = { ...(question as object), tags: ['错因:概念不清'] } as never;
    const current = {
      ...(question as object), question_type: 'single_choice', exam_id: 'exam_1', updated_at: 'v2',
      tags: ['错因:自定义', 'Keep', '错因:公式记错'],
    };
    invoke.mockResolvedValueOnce(current).mockResolvedValueOnce(current)
      .mockResolvedValueOnce({ ...current, tags: ['错因:自定义', 'Keep'], updated_at: 'v3' });
    render(<QuestionFollowUpBar question={previous} examId="exam_1" isCorrect={false} />);
    fireEvent.click(screen.getByRole('button', { name: '概念不清' }));
    await waitFor(() => expect(card.notify).toHaveBeenCalledWith('error', expect.any(String)));
    expect(invoke).toHaveBeenCalledTimes(1);
    const next = screen.getByRole('button', { name: '公式记错', pressed: true });
    fireEvent.click(next);
    await waitFor(() => expect(card.notify).toHaveBeenLastCalledWith('success', expect.any(String)));
    expect(invoke).toHaveBeenLastCalledWith('qbank_update_question', { request: {
      question_id: 'q1', params: { expected_updated_at: 'v2', tags: ['错因:自定义', 'Keep'] }, record_history: false,
    } });
    expect(next).toHaveAttribute('aria-pressed', 'false');
  });

  it('reads back a lost receipt and refuses to put back a tag removed between read and write', async () => {
    const previous = { ...(question as object), tags: ['Keep', 'remove me'] } as never;
    let live = { ...(previous as object), question_type: 'single_choice', exam_id: 'exam_1',
      tags: ['Keep', 'remove me'], updated_at: 'v1' };
    let writes = 0;
    invoke.mockImplementation(async (command, args) => {
      if (command === 'qbank_get_question') return live;
      if (++writes === 1) live = { ...live, tags: ['Keep', 'added'], updated_at: 'v2' };
      if (args.request.params.expected_updated_at && args.request.params.expected_updated_at !== live.updated_at) {
        throw new Error('QBANK_CONFLICT');
      }
      live = { ...live, tags: args.request.params.tags, updated_at: 'v3' };
      throw new Error('lost receipt');
    });
    render(<QuestionFollowUpBar question={previous} examId="exam_1" isCorrect={false} />);
    const cause = screen.getByRole('button', { name: '审题遗漏' });
    fireEvent.click(cause);
    fireEvent.click(cause);
    await waitFor(() => expect(card.notify).toHaveBeenCalledWith('error', expect.any(String)));
    expect(live.tags).toEqual(['Keep', 'added']);
    expect(cause).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(cause);
    await waitFor(() => expect(card.notify).toHaveBeenLastCalledWith('success', expect.any(String)));
    expect(live.tags).toEqual(['Keep', 'added', '错因:审题遗漏']);
    expect(cause).toHaveAttribute('aria-pressed', 'true');
    expect(writes).toBe(2);
  });

  it('restores the selected cause and reports a localized failure without showing internal IDs', async () => {
    const tagged = { ...(question as object), tags: ['错因:审题遗漏'] } as never;
    invoke.mockRejectedValueOnce(new Error('question not found: private-question-id'));
    render(<QuestionFollowUpBar question={tagged} examId="exam_1" isCorrect={false} />);
    fireEvent.click(screen.getByRole('button', { name: '公式记错' }));
    await waitFor(() => expect(card.notify).toHaveBeenCalledWith('error', '错因保存失败，已恢复原选择。'));
    expect(screen.getByRole('button', { name: '审题遗漏' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: '公式记错' })).toHaveAttribute('aria-pressed', 'false');
  });

  it('does not apply a stale mistake row to a question already corrected in another window', async () => {
    const previous = { ...(question as object), isCorrect: false, status: 'review', tags: [] } as never;
    invoke.mockResolvedValueOnce({
      ...(question as object), exam_id: 'exam_1', question_type: 'single_choice', updated_at: 'v2',
      is_correct: true, status: 'mastered', tags: ['Keep'],
    });
    render(<QuestionFollowUpBar question={previous} examId="exam_1" isCorrect={false} />);
    fireEvent.click(screen.getByRole('button', { name: '公式记错' }));
    await waitFor(() => expect(card.notify).toHaveBeenCalledWith('error', expect.any(String)));
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: '公式记错' })).toHaveAttribute('aria-pressed', 'false');
  });

  it('allows an error tag after structured JSON keys are reordered but rejects changed answers', async () => {
    const original = {
      id: 'q-num', questionLabel: '1', content: 'Hundredth of one', questionType: 'numeric' as const, tags: [],
      structured_data: { answer_value: 0.01, tolerance: 0.001 },
    };
    const stored = {
      ...original, exam_id: 'exam_1', question_type: original.questionType, updated_at: 'v1',
      structured_data: { tolerance: 0.001, answer_value: 0.01 },
    };
    invoke.mockResolvedValueOnce(stored).mockResolvedValueOnce({ ...stored, tags: ['错因:计算失误'], updated_at: 'v2' })
      .mockResolvedValueOnce({ ...stored, structured_data: { ...stored.structured_data, answer_value: 1 } });
    render(<QuestionFollowUpBar question={original} examId="exam_1" isCorrect={false} />);
    const cause = screen.getByRole('button', { name: '计算失误' });
    fireEvent.click(cause);
    await waitFor(() => expect(cause).toHaveAttribute('aria-disabled', 'false'));
    expect(cause).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(cause);
    await waitFor(() => expect(cause).toHaveAttribute('aria-disabled', 'false'));
    expect(cause).toHaveAttribute('aria-pressed', 'true');
    expect(invoke.mock.calls.filter(([name]) => name === 'qbank_update_question')).toHaveLength(1);
  });

  it('keeps partial success feedback when a saved question still needs to be queued', async () => {
    card.save.mockResolvedValueOnce({ savedIds: ['saved-question'] });
    card.queue.mockResolvedValueOnce(false);
    render(<QuestionFollowUpBar question={question} examId="exam_1" />);
    const button = screen.getByRole('button', { name: /转闪卡/ });
    fireEvent.click(button);
    await waitFor(() => expect(card.queue).toHaveBeenCalledWith('saved-question'));
    await waitFor(() => expect(button).toBeEnabled());
    expect(card.notify).not.toHaveBeenCalled();
    expect(card.save).toHaveBeenCalledOnce();
  });

  it('prefills a wrong-answer explanation request with stem, options, answers and explanation', () => {
    render(<QuestionFollowUpBar question={question} examId="exam_1" userAnswer="A" isCorrect={false} />);
    fireEvent.click(screen.getByRole('button', { name: /问 AI 讲解/ }));
    const text = prefilled();
    expect(text).toContain('做错了');
    expect(text).toContain('1+1=?');
    expect(text).toContain('A. 1');
    expect(text).toContain('正确答案：B');
    expect(text).toContain('我的答案：A');
    expect(text).toContain('解析：加法');
  });

  it('asks for similar questions into the same set and shows the source only when known', () => {
    render(<QuestionFollowUpBar question={question} examId="exam_1" />);
    fireEvent.click(screen.getByRole('button', { name: /生成同类题/ }));
    expect(prefilled()).toContain('exam_1');
    expect(screen.getByRole('button', { name: /出处/ })).toBeInTheDocument();
    cleanup();
    render(<QuestionFollowUpBar question={{ ...(question as object), sourceRef: null } as never} examId="exam_1" />);
    expect(screen.queryByRole('button', { name: /出处/ })).toBeNull();
  });

  it('jumps to the lecture moment when the explanation cites a media anchor', () => {
    const opened = vi.fn();
    document.addEventListener('media-ref:open', opened);
    render(
      <QuestionFollowUpBar
        question={{ ...(question as object), explanation: '加法\n[媒体@file_lec2:03:05]' } as never}
        examId="exam_1"
      />,
    );
    expect(screen.queryByRole('button', { name: /^出处$/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /回看 03:05/ }));
    expect((opened.mock.calls[0][0] as CustomEvent).detail).toEqual({ resourceId: 'file_lec2', seconds: 185 });
    document.removeEventListener('media-ref:open', opened);
  });

  it('carries shared materials, structured data, image refs and a stable question citation', () => {
    const grouped = {
      ...(question as object),
      id: 'q_child1',
      groupId: 'qgroup_1',
      groupLabel: '阅读理解一',
      materials: [{
        id: 'qmat_1',
        content: '阅读材料：光合作用分为光反应和暗反应。',
        images: [{ id: 'file_mat_img', name: '材料图.png', mime: 'image/png', hash: 'b'.repeat(64) }],
        source_refs: [{ source_id: 'src_1', page: 1 }],
        version: 1,
      }],
      images: [{ id: 'file_q_img', name: '题干图.png', mime: 'image/png', hash: 'c'.repeat(64) }],
      structured_data: { answer_value: 3.14, tolerance: 0.01 },
    } as never;

    render(<QuestionFollowUpBar question={grouped} examId="exam_1" userAnswer="A" isCorrect={false} />);
    fireEvent.click(screen.getByRole('button', { name: /问 AI 讲解/ }));
    const text = prefilled();

    expect(text).toContain('阅读材料：光合作用分为光反应和暗反应。');
    expect(text).toContain('材料图.png');
    expect(text).toContain('题干图.png');
    expect(text).toContain('"answer_value":3.14');
    expect(text).toContain('[题目集:exam_1#q_child1:1]');
  });

  it('parses source refs defensively', () => {
    expect(questionSourceResourceId('{"resourceIds":["a","b"]}')).toBe('a');
    expect(questionSourceResourceId('not json')).toBeNull();
    expect(questionSourceResourceId(null)).toBeNull();
  });
});
