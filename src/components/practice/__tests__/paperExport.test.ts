import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { GeneratedPaper } from '@/stores/questionBankStore';

const { invokeMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: invokeMock }));

import { buildPaperSections } from '../paperDocument';
import { buildPaperDocxSpec, buildPaperFile } from '../paperExport';

const labels = {
  material: '共享材料',
  appendix: '答案与解析',
  answer: '答案',
  explanation: '解析',
  questions: '题目',
};

const samplePaper = {
  id: 'paper-math-1',
  title: '高等数学重做卷',
  exam_id: 'exam-1',
  created_at: '',
  total_score: 10,
  config: { include_answers: false, include_explanations: false },
  questions: [
    {
      id: 'q1',
      content: '求极限 $\\lim_{x \\to 0} \\frac{\\sin x}{x}$ 的值。\n\n$$\n\\int_0^1 x^2\\,dx = \\frac{1}{3}\n$$',
      question_type: 'calculation',
      answer: '$1$',
      explanation: '利用等价无穷小。',
      images: [
        { id: 'att-q1', mime: 'image/png', name: '题干图', hash: 'h1', role: 'question' },
        { id: 'att-a1', mime: 'image/png', name: '答案图', hash: 'h2', role: 'answer' },
      ],
    },
  ],
} as unknown as GeneratedPaper;

describe('paperExport native OMML DOCX spec and fallback', () => {
  beforeEach(() => {
    invokeMock.mockReset();
  });

  it('builds a notes_export_docx spec preserving inline/display LaTeX, base64 images, and answer exclusion', async () => {
    invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'vfs_get_attachment_content') {
        return { found: true, content: `BASE64_${String(args?.attachmentId)}` };
      }
      return null;
    });

    const sections = buildPaperSections(
      samplePaper,
      { includeAnswers: false, includeExplanations: false },
      labels,
    );
    const spec = await buildPaperDocxSpec(samplePaper.title, sections, { includeAnswers: false });

    expect(spec.title).toBe('高等数学重做卷');
    // Leading title heading is not duplicated in blocks
    expect(spec.blocks[0]).toEqual({ type: 'heading', level: 4, text: '1.' });
    // Inline math kept as $...$ for backend OMML conversion
    expect(spec.blocks).toContainEqual({
      type: 'paragraph',
      text: '求极限 $\\lim_{x \\to 0} \\frac{\\sin x}{x}$ 的值。',
    });
    // Display math emitted as dedicated math block
    expect(spec.blocks).toContainEqual({
      type: 'math',
      text: '\\int_0^1 x^2\\,dx = \\frac{1}{3}',
    });
    // Stem image included as base64; answer image excluded
    const images = spec.blocks.filter((b) => b.type === 'image');
    expect(images).toEqual([
      { type: 'image', data: 'data:image/png;base64,BASE64_att-q1', alt: '题干图' },
    ]);
  });

  it('prefers notes_export_docx for Word export and includes pagebreak before appendix', async () => {
    invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'vfs_get_attachment_content') {
        return { found: true, content: 'AAAA' };
      }
      if (cmd === 'notes_export_docx') {
        const spec = (args as { spec?: { blocks?: unknown[] } })?.spec;
        expect(spec?.blocks).toContainEqual({ type: 'pagebreak' });
        return btoa('PK-DOCX-NATIVE');
      }
      throw new Error(`Unexpected command: ${cmd}`);
    });

    const bytes = await buildPaperFile(samplePaper, {
      format: 'word',
      includeAnswers: true,
      includeExplanations: false,
    });

    expect(new TextDecoder().decode(bytes)).toBe('PK-DOCX-NATIVE');
    expect(invokeMock).toHaveBeenCalledWith('notes_export_docx', expect.any(Object));
    expect(invokeMock).not.toHaveBeenCalledWith('qbank_export_paper_docx', expect.anything());
  });

  it('falls back to qbank_export_paper_docx only when notes_export_docx command is unavailable', async () => {
    const simplePaper = {
      ...samplePaper,
      questions: [
        {
          id: 'q-plain',
          content: 'Plain question without formula.',
          question_type: 'short_answer',
          answer: '42',
          images: [],
        },
      ],
    } as unknown as GeneratedPaper;

    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'notes_export_docx') {
        throw new Error('notes_export_docx not allowed. Command not found');
      }
      if (cmd === 'qbank_export_paper_docx') {
        return btoa('PK-DOCX-FALLBACK');
      }
      return null;
    });

    const bytes = await buildPaperFile(simplePaper, {
      format: 'word',
      includeAnswers: false,
      includeExplanations: false,
    });

    expect(new TextDecoder().decode(bytes)).toBe('PK-DOCX-FALLBACK');
    expect(invokeMock).toHaveBeenCalledWith('notes_export_docx', expect.any(Object));
    expect(invokeMock).toHaveBeenCalledWith('qbank_export_paper_docx', expect.any(Object));
  });
});
