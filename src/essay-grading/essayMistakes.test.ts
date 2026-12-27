import { beforeEach, describe, expect, it, vi } from 'vitest';

const invokeMock = vi.fn();
const ensureMock = vi.fn();
const refreshTodayLearningMock = vi.fn(async () => {});
vi.mock('@tauri-apps/api/core', () => ({ invoke: (...args: unknown[]) => invokeMock(...args) }));
vi.mock('@/utils/ensureNamedExam', () => ({ ensureNamedExam: (...args: unknown[]) => ensureMock(...args) }));
vi.mock('@/features/learning-today', () => ({ refreshTodayLearning: () => refreshTodayLearningMock() }));
vi.mock('i18next', () => ({
  default: {
    t: (_key: string, options?: Record<string, unknown>) => {
      const template = String(options?.defaultValue ?? _key);
      return template.replace(/\{\{(\w+)\}\}/g, (_m, name) => String(options?.[name] ?? ''));
    },
  },
}));

import {
  buildEssayMistakeDrafts,
  classifyEssayMistakeItems,
  saveEssayMistakes,
  saveEssayMistakesWithDetails,
} from './essayMistakes';

const GRADING = [
  '他<replace old="非常很高兴" new="非常高兴" reason="程度副词重复"/>地回家了。',
  '<err type="grammar" explanation="主谓搭配不当">我的理想被实现了</err>',
  '<good>结尾点题有力</good>',
  '<replace old="非常很高兴" new="非常高兴" reason="重复项"/>',
].join('\n');

describe('essay mistakes', () => {
  it('keeps the submitted sentence and target without exposing the correction', () => {
    const originalText = 'I think it helps. At first I think B was better. Each group show a difference.';
    const raw = 'I think it helps. At first I <err type="grammar" explanation="thought">think</err> B was better. Each group <replace old="show" new="shows"/> a difference.';
    const drafts = buildEssayMistakeDrafts(raw, { originalText });
    expect(drafts[0].content).toContain('At first I think B was better.');
    expect(drafts[0].content).not.toContain('I think it helps.');
    expect(drafts[0].content).not.toContain('thought');
    expect(drafts[1].content).toContain('Each group show a difference.');
    expect(drafts[1].content).not.toContain('shows');
  });

  beforeEach(() => {
    invokeMock.mockReset();
    ensureMock.mockReset().mockResolvedValue('exam_essay');
    refreshTodayLearningMock.mockClear();
  });

  it('turns replace and err markers into correction questions, de-duplicated', () => {
    const drafts = buildEssayMistakeDrafts(GRADING);
    expect(drafts).toHaveLength(2);
    expect(drafts[0]).toMatchObject({ answer: '非常高兴', explanation: '程度副词重复' });
    expect(drafts[0].content).toContain('非常很高兴');
    expect(drafts[1].content).toContain('我的理想被实现了');
    expect(drafts[1].answer).toBe('grammar：主谓搭配不当');
    expect(drafts[1].explanation).toBe('主谓搭配不当');
    // 错误类型排在首位，掌握度按它归类
    expect(drafts[1].tags[0]).toBe('grammar');

    const noExplDrafts = buildEssayMistakeDrafts('<err type="spelling">recieve</err>');
    expect(noExplDrafts[0]?.answer).toBe('spelling');
    expect(noExplDrafts[0]?.explanation).toBe('spelling');
  });

  it('writes drafts into the essay mistake set and skips when nothing to save', async () => {
    await expect(saveEssayMistakes('<good>好</good>')).resolves.toEqual({ count: 0, examId: null });
    expect(invokeMock).not.toHaveBeenCalled();

    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'qbank_batch_create_questions') {
        return [{ id: 'q_essay_1' }, { id: 'q_essay_2' }];
      }
      return undefined;
    });

    await expect(saveEssayMistakes(GRADING)).resolves.toEqual({ count: 2, examId: 'exam_essay' });
    const batchCreateCall = invokeMock.mock.calls.find(([cmd]) => cmd === 'qbank_batch_create_questions');
    expect(batchCreateCall).toBeDefined();
    const [command, payload] = batchCreateCall!;
    expect(command).toBe('qbank_batch_create_questions');
    expect(payload.paramsList).toHaveLength(2);
    expect(payload.paramsList[0]).toMatchObject({
      exam_id: 'exam_essay',
      answer: '非常高兴',
      question_type: 'short_answer',
      source_type: 'manual',
    });
    expect(payload.paramsList[1]).toMatchObject({
      exam_id: 'exam_essay',
      answer: 'grammar：主谓搭配不当',
      question_type: 'short_answer',
      source_type: 'manual',
    });
    expect(invokeMock).toHaveBeenCalledWith('qbank_batch_update_questions', {
      request: {
        question_ids: ['q_essay_1', 'q_essay_2'],
        params: { status: 'review' },
      },
    });
    expect(invokeMock).toHaveBeenCalledWith('review_plan_create', {
      questionId: 'q_essay_1',
      examId: 'exam_essay',
    });
    expect(invokeMock).toHaveBeenCalledWith('review_plan_create', {
      questionId: 'q_essay_2',
      examId: 'exam_essay',
    });
    expect(refreshTodayLearningMock).toHaveBeenCalledTimes(1);
  });

  it('follows has_more across short and empty pages, then reviews only genuinely new items', async () => {
    const [known, fresh] = buildEssayMistakeDrafts(GRADING);
    const firstPage = Array.from({ length: 100 }, (_, i) => ({ content: 'Earlier ' + i }));
    const lastPage = [{ content: '  ' + known.content + '  ' }];
    const pages: number[] = [];
    invokeMock.mockImplementation(async (command: string, args) => {
      if (command === 'qbank_list_questions') {
        const { page, exam_id } = args.request;
        expect(exam_id).toBe('exam_essay');
        pages.push(page);
        if (page === 1) return { questions: firstPage, has_more: true };
        if (page === 2) return { questions: [], has_more: true };
        return { questions: lastPage, has_more: false };
      }
      if (command === 'qbank_batch_create_questions') {
        expect(args.paramsList.map((row: { content: string }) => row.content)).toEqual([fresh.content]);
        lastPage.push({ content: fresh.content });
        return [{ id: 'new-error' }];
      }
    });

    const first = await saveEssayMistakesWithDetails(GRADING);
    expect(first).toMatchObject({ count: 1, savedTitles: ['我的理想被实现了'] });
    expect(await saveEssayMistakesWithDetails(GRADING)).toMatchObject({ count: 0, savedTitles: [] });
    expect(pages).toEqual([1, 2, 3, 1, 2, 3]);
    expect(invokeMock.mock.calls.filter(([cmd]) => cmd !== 'qbank_list_questions')).toEqual([
      ['qbank_batch_create_questions', expect.anything()],
      ['qbank_batch_update_questions', { request: { question_ids: ['new-error'], params: { status: 'review' } } }],
      ['review_plan_create', { questionId: 'new-error', examId: 'exam_essay' }],
    ]);
    expect(refreshTodayLearningMock).toHaveBeenCalledTimes(1);
  });

  it('stops at a full final page, or earlier when every target has already been found', async () => {
    const known = buildEssayMistakeDrafts(GRADING);
    const firstPage = Array.from({ length: 100 }, (_, i) => ({ content: 'Earlier ' + i }));
    invokeMock.mockResolvedValueOnce({ questions: firstPage, has_more: false })
      .mockResolvedValueOnce([{ id: 'a' }, { id: 'b' }]);
    expect((await saveEssayMistakesWithDetails(GRADING)).count).toBe(2);
    expect(invokeMock.mock.calls.filter(([cmd]) => cmd === 'qbank_list_questions')).toHaveLength(1);
    invokeMock.mockClear();
    invokeMock.mockResolvedValueOnce({ questions: known, has_more: true });
    expect((await saveEssayMistakesWithDetails(GRADING)).count).toBe(0);
    expect(invokeMock).toHaveBeenCalledTimes(1);
  });

  it('does not write after a later page fails and allows the same request to retry', async () => {
    const known = buildEssayMistakeDrafts(GRADING);
    const failed = new Error('list unavailable');
    invokeMock.mockResolvedValueOnce({ questions: [known[0]], has_more: true })
      .mockImplementationOnce(async (command: string) => {
        expect(command).toBe('qbank_list_questions');
        throw failed;
      })
      .mockResolvedValueOnce({ questions: known, has_more: false });
    await expect(saveEssayMistakesWithDetails(GRADING)).rejects.toBe(failed);
    expect((await saveEssayMistakesWithDetails(GRADING)).count).toBe(0);
    expect(invokeMock.mock.calls.map(([cmd, args]) => [cmd, args.request.page])).toEqual([
      ['qbank_list_questions', 1], ['qbank_list_questions', 2], ['qbank_list_questions', 1],
    ]);
    expect(refreshTodayLearningMock).not.toHaveBeenCalled();
  });

  it('does not write when the next page is missing', async () => {
    invokeMock.mockResolvedValueOnce({ questions: [], has_more: true }).mockResolvedValueOnce(null);
    await expect(saveEssayMistakesWithDetails(GRADING)).rejects.toThrow();
    expect(invokeMock).toHaveBeenCalledTimes(2);
    expect(refreshTodayLearningMock).not.toHaveBeenCalled();
  });

  it('does not treat a truncated duplicate check as proof that a question is new', async () => {
    invokeMock.mockResolvedValue({ questions: [], has_more: true });
    await expect(saveEssayMistakesWithDetails(GRADING)).rejects.toThrow();
    expect(invokeMock).toHaveBeenCalledTimes(50);
    expect(invokeMock.mock.calls.every(([cmd]) => cmd === 'qbank_list_questions')).toBe(true);
    expect(refreshTodayLearningMock).not.toHaveBeenCalled();
  });

  it('checks beyond page 50 and still saves new questions in a large exam', async () => {
    const [known, fresh] = buildEssayMistakeDrafts(GRADING);
    const full = Array.from({ length: 100 }, (_, i) => ({ content: 'Other ' + i }));
    invokeMock.mockImplementation(async (command: string, args) => {
      if (command === 'qbank_list_questions') {
        const { page } = args.request;
        return {
          questions: page <= 50 ? full : [known],
          page, page_size: 100, total: 5001, has_more: page <= 50,
        };
      }
      if (command === 'qbank_batch_create_questions') {
        expect(args.paramsList).toEqual([expect.objectContaining({ content: fresh.content })]);
        return [{ id: 'new-error' }];
      }
    });

    expect((await saveEssayMistakesWithDetails(GRADING)).count).toBe(1);
    expect(invokeMock.mock.calls.filter(([cmd]) => cmd === 'qbank_list_questions')).toHaveLength(51);
    expect(invokeMock).toHaveBeenCalledWith('review_plan_create', {
      questionId: 'new-error', examId: 'exam_essay',
    });
  });

  it('does not chase a moving page count when the exam grows during the scan', async () => {
    invokeMock.mockResolvedValueOnce({ questions: [], total: 101, page_size: 100, has_more: true })
      .mockResolvedValueOnce({ questions: [], total: 201, page_size: 100, has_more: true });
    await expect(saveEssayMistakesWithDetails(GRADING)).rejects.toThrow();
    expect(invokeMock).toHaveBeenCalledTimes(2);
    expect(refreshTodayLearningMock).not.toHaveBeenCalled();
  });

  it('does not assume an unreadable row was unrelated to a missing target', async () => {
    const [known] = buildEssayMistakeDrafts(GRADING);
    invokeMock.mockResolvedValueOnce({ questions: [known], total: 2, page_size: 100, has_more: false });
    await expect(saveEssayMistakesWithDetails(GRADING)).rejects.toThrow();
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(refreshTodayLearningMock).not.toHaveBeenCalled();
  });

  it('skips duplicate drafts already present in the mistake exam and deduplicates concurrent saves (BUG-22)', async () => {
    const existingDrafts = buildEssayMistakeDrafts(GRADING);
    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'qbank_list_questions') {
        return {
          questions: [{ content: `  ${existingDrafts[0].content}  ` }],
          has_more: false,
        };
      }
      if (command === 'qbank_batch_create_questions') {
        return [{ id: 'q_essay_new' }];
      }
      return undefined;
    });

    const [first, second] = await Promise.all([
      saveEssayMistakes(GRADING),
      saveEssayMistakes(GRADING),
    ]);
    expect(first).toEqual({ count: 1, examId: 'exam_essay' });
    expect(second).toEqual({ count: 1, examId: 'exam_essay' });

    const createCalls = invokeMock.mock.calls.filter(([cmd]) => cmd === 'qbank_batch_create_questions');
    expect(createCalls).toHaveLength(1);
    expect(createCalls[0]![1].paramsList).toHaveLength(1);
    expect(createCalls[0]![1].paramsList[0].content).toBe(existingDrafts[1].content);

    // When all drafts already exist, return { count: 0, examId } without creating anything
    invokeMock.mockClear();
    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'qbank_list_questions') {
        return {
          questions: existingDrafts.map((d) => ({ content: d.content })),
          has_more: false,
        };
      }
      return undefined;
    });

    await expect(saveEssayMistakes(GRADING)).resolves.toEqual({ count: 0, examId: 'exam_essay' });
    expect(invokeMock.mock.calls.some(([cmd]) => cmd === 'qbank_batch_create_questions')).toBe(false);
    expect(refreshTodayLearningMock).toHaveBeenCalledTimes(1);
  });

  it('excludes suggestion-only markers when includeSuggestions is false and returns examName + savedTitles (S3-02)', async () => {
    const SUGGESTION_ONLY = [
      '表达<replace old="很有意义" new="具有深远意义" reason="提升表达"/>',
      '<err type="word_choice" explanation="换用更地道词汇">good</err>',
      '<good>立意鲜明</good>',
    ].join('\n');

    const classified = classifyEssayMistakeItems(SUGGESTION_ONLY);
    expect(classified.errors).toHaveLength(0);
    expect(classified.suggestions).toHaveLength(2);
    expect(buildEssayMistakeDrafts(SUGGESTION_ONLY, { includeSuggestions: false })).toHaveLength(0);

    await expect(
      saveEssayMistakesWithDetails(SUGGESTION_ONLY, { includeSuggestions: false }),
    ).resolves.toEqual({
      count: 0,
      examId: null,
      examName: '作文错题',
      savedTitles: [],
    });
    expect(invokeMock).not.toHaveBeenCalled();

    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'qbank_batch_create_questions') {
        return [{ id: 'q_s1' }];
      }
      return undefined;
    });
    const withErrors = '<err type="grammar" explanation="主谓不一致">he go to school</err>';
    await expect(
      saveEssayMistakesWithDetails(withErrors, { includeSuggestions: false }),
    ).resolves.toEqual({
      count: 1,
      examId: 'exam_essay',
      examName: '作文错题',
      savedTitles: ['he go to school'],
    });
  });
});
