import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  listeners: new Map<string, (event: { payload: unknown }) => void>(),
}));
vi.mock('@tauri-apps/api/core', () => ({
  invoke: mocks.invoke,
  convertFileSrc: (path: string) => path,
}));
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (name: string, handler: (event: { payload: unknown }) => void) => {
    mocks.listeners.set(name, handler);
    return () => mocks.listeners.delete(name);
  }),
}));
// 富文本渲染与本用例无关：直出文本便于断言
vi.mock('@/features/chat/components/renderers', () => ({
  MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div>,
  StreamingMarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div>,
}));

import { QuestionBankEditor } from '../QuestionBankEditor';
import type { Question } from '@/api/questionBankApi';

beforeEach(() => mocks.invoke.mockResolvedValue([]));

afterEach(() => {
  cleanup();
  mocks.invoke.mockReset();
  mocks.listeners.clear();
  vi.restoreAllMocks();
});

const owner = { examId: 'exam_1', viewInstanceId: 'browse-test' };

const choice: Question = {
  id: 'q1',
  questionLabel: '1',
  content: '1 + 1 = ?',
  questionType: 'single_choice',
  options: [{ key: 'A', content: '1' }, { key: 'B', content: '2' }],
  answer: 'B',
  explanation: '加法',
  status: 'new',
};

const unanswered: Question = {
  id: 'q2',
  questionLabel: '2',
  content: '简述牛顿第二定律',
  questionType: 'short_answer',
  answer: 'F = ma',
  status: 'new',
};

function renderBrowse(questions: Question[], extra: Partial<React.ComponentProps<typeof QuestionBankEditor>> = {}) {
  return render(
    <QuestionBankEditor
      sessionId="exam_1"
      practiceSessionOwner={owner}
      questions={questions}
      currentIndex={0}
      browseMode
      showTimer={false}
      onNavigate={vi.fn()}
      {...extra}
    />,
  );
}

describe('QuestionBankEditor 浏览模式（#466 / #467）', () => {
  it('honors read-only practice hosts for shared material as well as the question', () => {
    const materials = [{ id: 'm', content: 'passage', version: 1, images: [] }];
    renderBrowse([{ ...choice, materials }], { browseMode: false });
    expect(screen.getByText('passage')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '编辑材料' })).toBeNull();
  });

  it('includes shared edits in draft navigation and refreshes the other linked questions', async () => {
    const material = { id: 'm', content: 'passage', version: 1, images: [] };
    const first = { ...choice, updatedAt: 'rev1', materials: [material] };
    const second = { ...unanswered, materials: [material] };
    const onDraftNavigationRequested = vi.fn();
    const onRefreshQuestion = vi.fn().mockResolvedValue(undefined);
    const onNavigate = vi.fn();
    const dispatch = vi.spyOn(window, 'dispatchEvent');
    renderBrowse([first, second, { ...choice, id: 'unrelated' }], {
      browseMode: false, onDraftNavigationRequested, onRefreshQuestion, onNavigate,
    });
    fireEvent.click(screen.getByRole('button', { name: '编辑材料' }));
    fireEvent.change(screen.getByLabelText('编辑共享材料'), { target: { value: 'new passage' } });
    fireEvent.click(screen.getByRole('button', { name: /下一题/ }));
    expect(onDraftNavigationRequested).toHaveBeenCalledWith(1);
    expect(onNavigate).not.toHaveBeenCalled();
    mocks.invoke.mockResolvedValue({ id: first.id, updated_at: 'rev1', materials: [{ ...material, content: 'new passage', version: 2 }] });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(onRefreshQuestion).toHaveBeenCalledWith(first.id));
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({
      type: 'qbank:refresh',
      detail: expect.objectContaining({ examId: 'exam_1', action: 'update_material', entityIds: [first.id, second.id] }),
    }));
    expect(onRefreshQuestion).not.toHaveBeenCalledWith('unrelated');
  });

  it('shows the saved passage on a sibling before a slow bank refresh without refreshing stats per row', async () => {
    const material = { id: 'm', content: 'old passage', version: 1, images: [] };
    const questions = Array.from({ length: 60 }, (_, index) =>
      ({ ...choice, id: 'q' + index, updatedAt: 'rev', materials: [material] }));
    const onRefreshQuestion = vi.fn().mockReturnValue(new Promise(() => {}));
    const { rerender } = renderBrowse(questions, { browseMode: false, onRefreshQuestion });
    fireEvent.click(screen.getByRole('button', { name: '编辑材料' }));
    fireEvent.change(screen.getByLabelText('编辑共享材料'), { target: { value: 'new passage' } });
    mocks.invoke.mockResolvedValue({ id: 'q0', updated_at: 'rev', materials: [{ ...material, content: 'new passage', version: 2 }] });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await screen.findByText('new passage');
    rerender(<QuestionBankEditor sessionId="exam_1" practiceSessionOwner={owner} questions={questions}
      currentIndex={1} showTimer={false} onRefreshQuestion={onRefreshQuestion} />);
    expect(screen.getByText('new passage')).toBeInTheDocument();
    expect(onRefreshQuestion).toHaveBeenCalledTimes(1);
  });

  it('shows answer and explanation read-only, without answering controls', () => {
    const onPracticeQuestion = vi.fn();
    renderBrowse([choice], { onPracticeQuestion });

    expect(screen.getByText('参考答案')).toBeInTheDocument();
    expect(screen.getByText('加法')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /提交答案/ })).toBeNull();
    expect(screen.queryByText('我的笔记')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /做这道题/ }));
    expect(onPracticeQuestion).toHaveBeenCalledWith('q1');
  });

  it('shows the empty state when a question has neither answer nor explanation', () => {
    renderBrowse([{ ...unanswered, answer: undefined }]);
    expect(screen.getByText('暂无答案和解析')).toBeInTheDocument();
  });

  it('hides AI explanation for read-only hosts', () => {
    renderBrowse([unanswered]);
    expect(screen.queryByRole('button', { name: /AI 解析/ })).toBeNull();
  });

  it('generates an explanation for an unanswered question without a submission', async () => {
    mocks.invoke.mockResolvedValue(null);
    const onRefreshQuestion = vi.fn().mockResolvedValue(undefined);
    renderBrowse([unanswered], { onRefreshQuestion });

    fireEvent.click(screen.getByRole('button', { name: /AI 解析/ }));

    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith('qbank_ai_grade', expect.anything()));
    const [, args] = mocks.invoke.mock.calls.find(([cmd]) => cmd === 'qbank_ai_grade')!;
    expect(args.request).toMatchObject({ question_id: 'q2', submission_id: null, mode: 'analyze' });

    const emit = mocks.listeners.get(`qbank_grading_stream_${args.request.stream_session_id}`)!;
    emit({ payload: { type: 'complete', feedback: '**解题思路**：F = ma', explanation_written: true } });

    await waitFor(() => expect(onRefreshQuestion).toHaveBeenCalledWith('q2'));
  });

  it('offers to write the AI explanation when the question already has one', () => {
    renderBrowse([{ ...choice, ai_feedback: 'AI 写的解析' }], { onRefreshQuestion: vi.fn() });

    expect(screen.getByText('AI 写的解析')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /写入解析/ }));
    // 已有解析：先确认，不直接覆盖
    expect(screen.getByRole('button', { name: /替换现有解析/ })).toBeInTheDocument();
    expect(mocks.invoke.mock.calls.some(([cmd]) => cmd === 'qbank_update_question')).toBe(false);
  });

  it.each([true, false])(
    'keeps AI analysis available for a question with an existing explanation (browseMode=%s)',
    async (browseMode) => {
      const onRefreshQuestion = vi.fn().mockResolvedValue(undefined);
      renderBrowse([choice], { browseMode, onRefreshQuestion });

      if (!browseMode) {
        expect(screen.queryByText('加法')).toBeNull();
        fireEvent.click(screen.getByRole('button', { name: /查看解析/ }));
      }
      expect(screen.getByText('加法')).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: /AI 解析/ }));
      await waitFor(() =>
        expect(mocks.invoke.mock.calls.some(([cmd]) => cmd === 'qbank_ai_grade')).toBe(true),
      );
      const [, args] = mocks.invoke.mock.calls.find(([cmd]) => cmd === 'qbank_ai_grade')!;
      expect(args.request).toMatchObject({
        question_id: 'q1',
        submission_id: null,
        mode: 'analyze',
      });

      act(() =>
        mocks.listeners.get(`qbank_grading_stream_${args.request.stream_session_id}`)!({
          payload: {
            type: 'complete',
            feedback: '已有解析时生成的 AI 解析',
            explanation_written: false,
          },
        }),
      );

      await screen.findByText('已有解析时生成的 AI 解析');
      await waitFor(() => expect(onRefreshQuestion).toHaveBeenCalledWith('q1'));
      expect(screen.getByText('加法')).toBeInTheDocument();
      expect(mocks.invoke.mock.calls.some(([cmd]) => cmd === 'qbank_update_question')).toBe(false);
    },
  );

  it('opens an existing explanation before answering in drill mode', () => {
    const submit = vi.fn();
    renderBrowse([choice], { browseMode: false, onSubmitAnswer: submit });
    expect(screen.queryByText('加法')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /查看解析/ }));
    expect(screen.getByText('加法')).toBeInTheDocument();
    expect(submit).not.toHaveBeenCalled();
  });

  it('loads persisted AI feedback in drill mode without a submission or another model request', () => {
    renderBrowse([{ ...unanswered, ai_feedback: '已持久化的解题思路' }], { browseMode: false });
    fireEvent.click(screen.getByRole('button', { name: /查看解析/ }));
    expect(screen.getByText('已持久化的解题思路')).toBeInTheDocument();
    expect(mocks.invoke.mock.calls.some(([cmd]) => cmd === 'qbank_ai_grade')).toBe(false);
  });

  it('reopens a saved failed grading draft without replacing the successful feedback', async () => {
    mocks.invoke.mockImplementation(async (command) => command === 'qbank_get_history' ? [{
      field_name: 'ai_grading_draft', new_value: JSON.stringify({
        feedback: 'Interrupted draft', diagnostics: { status: 'truncated', model: 'reasoner',
          model_config_id: 'm1', max_output_tokens: 128000, finish_reason: 'length', usage: null,
          response_chars: 17, reasoning_chars: 8000, http_status: 200 },
      }),
    }] : null);
    renderBrowse([{ ...unanswered, ai_feedback: 'Previous complete feedback' }], {
      onRefreshQuestion: vi.fn().mockResolvedValue(undefined),
    });
    expect(screen.getByText('Previous complete feedback')).toBeInTheDocument();
    await screen.findByText('Interrupted draft');
    expect(screen.getByText('批改反馈草稿（非正式成绩）')).toBeInTheDocument();
    expect(screen.getByText('reasoner')).toBeInTheDocument();
    expect(mocks.invoke.mock.calls.some(([cmd]) => cmd === 'qbank_ai_grade')).toBe(false);
  });

  it('saves an unanswered drill explanation on first completion and reloads it after reopening', async () => {
    mocks.invoke.mockResolvedValue(null);
    const refresh = vi.fn().mockResolvedValue(undefined);
    const view = renderBrowse([unanswered], { browseMode: false, onRefreshQuestion: refresh });
    fireEvent.click(screen.getByRole('button', { name: /AI 解析/ }));
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith('qbank_ai_grade', expect.anything()));
    const [, args] = mocks.invoke.mock.calls.find(([cmd]) => cmd === 'qbank_ai_grade')!;
    expect(args.request).toMatchObject({ submission_id: null, mode: 'analyze' });
    act(() => mocks.listeners.get(`qbank_grading_stream_${args.request.stream_session_id}`)!({
      payload: { type: 'complete', feedback: '完整解析已落库', explanation_written: true },
    }));
    await screen.findByText('完整解析已落库');
    expect(screen.queryByRole('button', { name: /写入解析/ })).toBeNull();
    view.unmount();
    renderBrowse([{ ...unanswered, explanation: '完整解析已落库' }], { browseMode: false });
    fireEvent.click(screen.getByRole('button', { name: /查看解析/ }));
    expect(screen.getByText('完整解析已落库')).toBeInTheDocument();
    expect(mocks.invoke.mock.calls.filter(([cmd]) => cmd === 'qbank_ai_grade')).toHaveLength(1);
  });

  it('keeps cancelled explanation text as a draft without offering to publish it', async () => {
    renderBrowse([unanswered], { onRefreshQuestion: vi.fn().mockResolvedValue(undefined) });
    fireEvent.click(screen.getByRole('button', { name: /AI 解析/ }));
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith('qbank_ai_grade', expect.anything()));
    const [, args] = mocks.invoke.mock.calls.find(([cmd]) => cmd === 'qbank_ai_grade')!;
    act(() => mocks.listeners.get(`qbank_grading_stream_${args.request.stream_session_id}`)!({
      payload: { type: 'data', chunk: '尚未写完的推导', accumulated: '尚未写完的推导' },
    }));

    fireEvent.click(screen.getByRole('button', { name: '取消' }));

    expect(screen.getByText('尚未写完的推导')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /写入解析/ })).toBeNull();
    expect(screen.getByText('批改反馈草稿（非正式成绩）')).toBeInTheDocument();
    expect(mocks.invoke.mock.calls.some(([cmd]) => cmd === 'qbank_update_question')).toBe(false);
  });

  it('does not prefetch answer-role images when revealing options in hideAnswerMode before submitting', async () => {
    const choiceWithAnswerImage: Question = {
      ...choice,
      id: 'q_hide_spoiler',
      images: [
        { id: 'att_stem_1', name: 'crop_stem.png', mime: 'image/png', hash: 'h1', role: 'question' },
        { id: 'att_ans_1', name: 'crop_ans.png', mime: 'image/png', hash: 'h2', role: 'Answer' as never },
      ],
    };

    renderBrowse([choiceWithAnswerImage], {
      browseMode: false,
      hideAnswerMode: true,
    });

    // Reveal masked options in memory mode without submitting
    const revealBtn = screen.getByRole('button', { name: /点击显示/ });
    fireEvent.click(revealBtn);

    await waitFor(() => expect(screen.getByText('2')).toBeInTheDocument());
    const touchedIds = JSON.stringify(mocks.invoke.mock.calls);
    expect(touchedIds).not.toContain('att_ans_1');
  });
});
