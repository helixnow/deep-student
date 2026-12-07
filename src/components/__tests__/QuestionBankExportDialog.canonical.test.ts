import { describe, expect, it, vi } from 'vitest';
import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Question } from '@/api/questionBankApi';

const { invokeMock, saveTextFileMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  saveTextFileMock: vi.fn(async () => ({ canceled: false, path: '/tmp/out.md' })),
}));
vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));
vi.mock('@/utils/fileManager', () => ({
  fileManager: {
    saveTextFile: (...args: unknown[]) => saveTextFileMock(...args),
    saveBinaryFile: vi.fn(async () => ({ canceled: true })),
    pickSavePath: vi.fn(async () => null),
  },
}));

import {
  QuestionBankExportDialog,
  buildCanonicalExportDocument,
  sanitizeStructuredDataWithoutAnswer,
} from '../QuestionBankExportDialog';

const canonicalDocument = {
  schema_version: 2 as const,
  mode: 'extract',
  materials: [{
    local_id: 'qmat_1',
    content: '共享材料正文',
    images: [],
    source_refs: [{ source_id: 'src_1', page: 1 }],
  }],
  groups: [{
    local_id: 'qgroup_1',
    label: '阅读理解一',
    material_ids: ['qmat_1'],
    question_ids: ['q_1'],
  }],
  questions: [{
    local_id: 'q_1',
    group_id: 'qgroup_1',
    original_label: '1',
    content: '子题',
    question_type: 'numeric' as const,
    options: null,
    answer: '3.14',
    explanation: '圆周率',
    structured_data: { answer_value: 3.14, tolerance: 0.01 },
    source_refs: [{ source_id: 'src_1', page: 2 }],
    images: [{ id: 'file_1', name: 'fig.png', mime: 'image/png', hash: 'a'.repeat(64) }],
  }],
  unmatched_answers: [],
  coverage: [],
  issues: [],
};

const progress = [{
  id: 'q_1',
  status: 'mastered',
  attemptCount: 2,
  correctCount: 1,
  isFavorite: true,
}] as unknown as Question[];

describe('buildCanonicalExportDocument', () => {
  it('uses the backend v2 export and preserves materials, structured_data, source refs and images', async () => {
    invokeMock.mockResolvedValue(canonicalDocument);

    const document = await buildCanonicalExportDocument('exam_1', {
      includeAnswer: true,
      includeExplanation: true,
      includeStatus: true,
      includeStats: true,
    }, progress);

    expect(invokeMock).toHaveBeenCalledWith('qbank_export_document', { examId: 'exam_1' });
    expect(document.materials).toEqual(canonicalDocument.materials);
    expect(document.groups).toEqual(canonicalDocument.groups);
    expect(document.questions[0].structured_data).toEqual({ answer_value: 3.14, tolerance: 0.01 });
    expect(document.questions[0].source_refs).toEqual([{ source_id: 'src_1', page: 2 }]);
    expect(document.questions[0].images).toHaveLength(1);
    expect(document.questions[0].status).toBe('mastered');
    expect(document.questions[0].attempt_count).toBe(2);
    expect(document.questions[0].is_favorite).toBe(true);
  });

  it('strips answers, structured answer payloads, answer_origin, unmatched_answers, and answer/source images across questions & materials when the user opts out', async () => {
    invokeMock.mockResolvedValue({
      ...canonicalDocument,
      materials: [
        {
          ...canonicalDocument.materials[0],
          images: [
            { id: 'mat_q', name: 'passage_chart.png', mime: 'image/png', hash: 'd'.repeat(64), role: 'material' },
            { id: 'mat_ans', name: 'material_key.png', mime: 'image/png', hash: 'e'.repeat(64), role: 'Answer' },
            { id: 'mat_src', name: 'material_src.png', mime: 'image/png', hash: 'f'.repeat(64), role: 'SOURCE' },
          ],
        },
      ],
      unmatched_answers: [{ raw_label: '1', answer: '3.14' }],
      questions: [
        {
          ...canonicalDocument.questions[0],
          answer_origin: 'matched_key',
          answer_source_refs: [{ source_id: 'src_1', page: 9 }],
          structured_data: {
            answer_value: 3.14,
            tolerance: 0.01,
            tolerance_mode: 'abs',
            answer: '3.14',
            answers: ['3.14'],
            correct_answer: '3.14',
            unit: 'rad',
          },
          materials: [
            {
              id: 'qmat_inline',
              content: '内嵌材料',
              images: [
                { id: 'inline_q', name: 'diagram.png', mime: 'image/png', hash: '1'.repeat(64), role: 'question' },
                { id: 'inline_ans', name: 'key_crop.png', mime: 'image/png', hash: '2'.repeat(64), role: 'answer' },
              ],
            },
          ],
          images: [
            { id: 'file_1', name: 'fig.png', mime: 'image/png', hash: 'a'.repeat(64), role: 'question' },
            { id: 'file_ans', name: 'secret_answer_spoiler.png', mime: 'image/png', hash: 'b'.repeat(64), role: 'Answer' },
            { id: 'file_src', name: 'answer_sheet_crop.png', mime: 'image/png', hash: 'c'.repeat(64), role: 'source' },
          ],
        },
        {
          local_id: 'q_fill',
          content: '填空题',
          question_type: 'fill_blank' as const,
          options: null,
          answer: '牛顿',
          structured_data: { blanks: [{ index: 0, placeholder: '____', answers: ['牛顿', 'Newton'] }] },
          images: [],
        },
        {
          local_id: 'q_match',
          content: '连线题',
          question_type: 'matching' as const,
          options: null,
          answer: 'L1-R2',
          structured_data: { left_items: ['L1'], right_items: ['R1', 'R2'], pairs: [{ left: 'L1', right: 'R2' }] },
          images: [],
        },
        {
          local_id: 'q_order',
          content: '排序题',
          question_type: 'ordering' as const,
          options: null,
          answer: 'B,A',
          structured_data: { items: ['A', 'B'], correct_order: ['B', 'A'] },
          images: [],
        },
      ],
    });

    const document = await buildCanonicalExportDocument('exam_1', {
      includeAnswer: false,
      includeExplanation: false,
      includeStatus: false,
      includeStats: false,
    }, progress);

    expect(document.unmatched_answers).toEqual([]);
    expect(document.materials[0].images).toEqual([
      { id: 'mat_q', name: 'passage_chart.png', mime: 'image/png', hash: 'd'.repeat(64), role: 'material' },
    ]);
    expect(document.questions[0].answer).toBeUndefined();
    expect((document.questions[0] as Record<string, unknown>).answer_origin).toBeUndefined();
    expect(document.questions[0].explanation).toBeUndefined();
    expect(document.questions[0].answer_source_refs).toBeUndefined();
    expect(document.questions[0].images).toEqual([
      { id: 'file_1', name: 'fig.png', mime: 'image/png', hash: 'a'.repeat(64), role: 'question' },
    ]);
    expect((document.questions[0] as unknown as { materials: Array<{ images: unknown[] }> }).materials[0].images).toEqual([
      { id: 'inline_q', name: 'diagram.png', mime: 'image/png', hash: '1'.repeat(64), role: 'question' },
    ]);
    expect(document.questions[0].structured_data).toEqual({ unit: 'rad' });
    expect(sanitizeStructuredDataWithoutAnswer({
      answer_value: 42,
      tolerance: 0.5,
      tolerance_mode: 'rel',
      answer: '42',
      answers: ['42'],
      correct_answer: '42',
      hint: 'keep',
    })).toEqual({ hint: 'keep' });
    expect(document.questions[1].structured_data).toEqual({
      blanks: [{ index: 0, placeholder: '____', answers: [] }],
    });
    expect(document.questions[2].structured_data).toEqual({
      left_items: ['L1'],
      right_items: ['R1', 'R2'],
      pairs: [],
    });
    expect(document.questions[3].structured_data).toEqual({
      items: ['A', 'B'],
      correct_order: [],
    });
    expect(document.questions[0].group_id).toBe('qgroup_1');
    expect(document.questions[0].status).toBeUndefined();
  });

  it('hides includeAnswer/includeExplanation toggles for ZIP format and omits answer/source material images in Markdown export', async () => {
    saveTextFileMock.mockClear();
    const uiQuestions = [{
      id: 'q_md_1',
      examId: 'exam_1',
      questionLabel: '1',
      content: '根据材料回答问题',
      questionType: 'short_answer',
      options: [],
      answer: '标准答案',
      explanation: '详细解析',
      difficulty: 'medium',
      tags: [],
      status: 'unanswered',
      attemptCount: 0,
      correctCount: 0,
      groupId: 'grp_1',
      groupLabel: '材料一',
      materials: [{
        id: 'mat_1',
        content: '共享材料正文',
        images: [
          { id: 'img_m', name: 'chart.png', mime: 'image/png', role: 'material' },
          { id: 'img_a', name: 'answer_spoiler.png', mime: 'image/png', role: 'answer' },
          { id: 'img_s', name: 'source_key.png', mime: 'image/png', role: 'source' },
        ],
      }],
    }] as unknown as Question[];

    render(
      React.createElement(QuestionBankExportDialog, {
        open: true,
        onOpenChange: vi.fn(),
        questions: uiQuestions,
        examId: 'exam_1',
        examName: '期末测试',
      }),
    );

    // Switch to ZIP: answer/explanation toggles must be hidden (no fake toggle)
    fireEvent.click(screen.getByRole('button', { name: 'ZIP' }));
    expect(screen.queryByRole('button', { name: /包含答案|Include Answers/i })).not.toBeInTheDocument();

    // Switch to Markdown, disable includeAnswer, export and verify spoiler material images are stripped
    fireEvent.click(screen.getByRole('button', { name: 'Markdown' }));
    const answerChip = screen.getByRole('button', { name: /包含答案|Include Answers/i });
    fireEvent.click(answerChip);
    fireEvent.click(screen.getByRole('button', { name: /^导出$|^Export$/i }));

    await waitFor(() => {
      expect(saveTextFileMock).toHaveBeenCalledTimes(1);
    });
    const exportedPayload = saveTextFileMock.mock.calls[0]?.[0] as { content: string };
    expect(exportedPayload.content).toContain('- chart.png');
    expect(exportedPayload.content).not.toContain('answer_spoiler.png');
    expect(exportedPayload.content).not.toContain('source_key.png');
    expect(exportedPayload.content).not.toContain('标准答案');
  });
});
