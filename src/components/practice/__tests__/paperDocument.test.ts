import { describe, expect, it } from 'vitest';
import type { GeneratedPaper } from '@/stores/questionBankStore';
import { buildPaperSections, paperAnswer, sectionsToMarkdown } from '../paperDocument';

const labels = {
  material: 'Shared material',
  appendix: 'Answers',
  answer: 'Answer',
  explanation: 'Explanation',
  questions: 'Questions',
};
const paper = {
  id: 'p1',
  title: 'Paper',
  exam_id: 'e1',
  created_at: '',
  total_score: 2,
  config: { include_answers: false, include_explanations: false },
  questions: [1, 2].map((n) => ({
    id: `q${n}`,
    content: `Question ${n}`,
    question_type: 'single_choice',
    options: [{ key: 'A', content: 'Choice' }],
    answer: 'A',
    explanation: 'Because',
    materials: [
      {
        id: 'm1',
        content: 'Read this passage',
        images: [{ id: 'img1', mime: 'image/png', name: 'Figure', hash: 'hash' }],
      },
    ],
    images: [],
  })),
} as unknown as GeneratedPaper;

describe('paper document', () => {
  it('places one shared material before its questions and moves answers to the appendix', () => {
    const sections = buildPaperSections(
      paper,
      { includeAnswers: true, includeExplanations: true },
      labels,
    );
    const markdown = sectionsToMarkdown(sections);
    expect(markdown.match(/Read this passage/g)).toHaveLength(1);
    expect(markdown).toContain('Questions 1, 2');
    expect(markdown).toContain('attachment://img1');
    expect(markdown.indexOf('Answers')).toBeGreaterThan(markdown.indexOf('Question 2'));
    expect(sections.find((s) => s.kind === 'heading' && s.text === 'Answers')).toMatchObject({
      pageBreak: true,
    });
  });
  it('honors export visibility without modifying the frozen questions', () => {
    const markdown = sectionsToMarkdown(
      buildPaperSections(paper, { includeAnswers: false, includeExplanations: false }, labels),
    );
    expect(markdown).not.toContain('Because');
    expect(markdown).not.toContain('# Answers');
    expect(paper.questions[0].answer).toBe('A');
  });
  it('includes structured reference answers when no legacy answer string exists', () => {
    expect(
      paperAnswer({
        question_type: 'ordering',
        structured_data: {
          items: [
            { key: 'A', content: 'a' },
            { key: 'B', content: 'b' },
          ],
          correct_order: ['B', 'A'],
        },
      } as never),
    ).toBe('B → A');
    expect(
      paperAnswer({
        question_type: 'numeric',
        structured_data: { answer_value: 3.14, tolerance: 0.01, unit: 'm' },
      } as never),
    ).toContain('3.14');
    expect(paperAnswer({ question_type: 'fill_blank', structured_data: { blanks: [{ answers: ['x', 'X'] }, { answers: ['2'] }] } } as never)).toBe('1. x / X\n2. 2');
  });

  it('never leaks answer or source images under question stem when answers are hidden, and moves answer images to appendix when enabled', () => {
    const paperWithImages = {
      ...paper,
      questions: [
        {
          id: 'q-img-1',
          content: 'Compute the integral $\\int_0^1 x^2 dx$.',
          question_type: 'calculation',
          answer: '$\\frac{1}{3}$',
          explanation: 'Apply the power rule.',
          images: [
            { id: 'img-question', mime: 'image/png', name: 'stem.png', hash: 'h1', role: 'question' },
            { id: 'img-option', mime: 'image/png', name: 'opt.png', hash: 'h2', role: 'option' },
            { id: 'img-answer', mime: 'image/png', name: 'ans.png', hash: 'h3', role: 'answer' },
            { id: 'img-source', mime: 'image/png', name: 'src.png', hash: 'h4', role: 'source' },
          ],
        },
      ],
    } as unknown as GeneratedPaper;

    // 1. 关闭答案与解析（重做卷）：题干仅含 question/option 图，严禁出现 answer 或 source 图
    const redoSections = buildPaperSections(
      paperWithImages,
      { includeAnswers: false, includeExplanations: false },
      labels,
    );
    const redoImageIds = redoSections
      .filter((s): s is Extract<typeof s, { kind: 'image' }> => s.kind === 'image')
      .map((s) => s.image.id);
    expect(redoImageIds).toEqual(['img-question', 'img-option']);

    // 2. 仅开启解析、关闭答案：仍绝不出现 answer 图
    const explanationOnlySections = buildPaperSections(
      paperWithImages,
      { includeAnswers: false, includeExplanations: true },
      labels,
    );
    const explanationOnlyImageIds = explanationOnlySections
      .filter((s): s is Extract<typeof s, { kind: 'image' }> => s.kind === 'image')
      .map((s) => s.image.id);
    expect(explanationOnlyImageIds).toEqual(['img-question', 'img-option']);

    // 3. 开启答案：题干仍仅含 question/option 图，answer 图紧跟答案附录渲染
    const withAnswersSections = buildPaperSections(
      paperWithImages,
      { includeAnswers: true, includeExplanations: true },
      labels,
    );
    const appendixIndex = withAnswersSections.findIndex(
      (s) => s.kind === 'heading' && s.text === labels.appendix,
    );
    expect(appendixIndex).toBeGreaterThan(0);

    const stemImageIds = withAnswersSections
      .slice(0, appendixIndex)
      .filter((s): s is Extract<typeof s, { kind: 'image' }> => s.kind === 'image')
      .map((s) => s.image.id);
    const appendixImageIds = withAnswersSections
      .slice(appendixIndex)
      .filter((s): s is Extract<typeof s, { kind: 'image' }> => s.kind === 'image')
      .map((s) => s.image.id);

    expect(stemImageIds).toEqual(['img-question', 'img-option']);
    expect(appendixImageIds).toEqual(['img-answer']);
  });
});
